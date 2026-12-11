'use strict';

// The standing-grants rule:
// perm_rules holds the user's explicit allow/deny
// rules, matched by lib/permission-match.js matchPermission. Two write-model bugs:
//
//   The per-boot "collapse to GLOBAL" migration ran while ANY
//          row had project != '__global__', DELETEd every row and re-inserted it
//          as global — silently erasing session-scoped rules (the approve-all
//          network rules are session-scoped on purpose) and every row's
//          `exceptions`. After the fix, no boot path DELETEs from perm_rules.
//   Every HTTP rule write validated the rule with
//          validatePermRule — a rule CTM's matcher can never honor (or that
//          carries a credential) is refused with 400 + a stable code, not stored.
//   Approve-all on a group whose suggestedRule is a never-matching
//          glob resolves its rows but mints no perm_rules row.
//
// Runs against a REAL schema on a temp clone (tests/helpers/temp-db.js),
// never a real/live DB. The HTTP cases drive the real router
// (api.handlePromptApi) with db-method injection, the same harness pattern as
// tests-integration/approval-learned-rule-refusal.test.js.

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const tempDb = require('../tests/helpers/temp-db');
const api = require('../api-prompts');
const db = require('../db-owner-client');

function responseCapture() {
  return {
    status: 0, headers: {}, body: '', writableEnded: false,
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    end(value = '') { this.body = String(value); this.writableEnded = true; },
  };
}

function jsonRequest(method, body) {
  const req = Readable.from([JSON.stringify(body)]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

// ─── No boot path DELETEs from perm_rules ────────────────────────────

describe('a boot migration re-run leaves every perm_rules row untouched', () => {
  const dbModule = require('../db');
  const SESSION_ID = 'sess-scoped-abc';
  const SESSION_RULE = 'Network(scoped-fixture.example.test)';
  const GLOBAL_RULE = 'Bash(git status:*)';
  const EXCEPTIONS = JSON.stringify([{ type: 'path', value: '/tmp' }]);
  let dir;
  let savedSplit;
  let rowsBefore;
  let rowsAfter;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-perm-write-'));
    savedSplit = process.env.CTM_DB_DOMAIN_SPLIT;
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const d = dbModule.getDomainDb('core');
    d.prepare(
      "INSERT INTO perm_rules (rule, list_type, scope, project, always_ask, exceptions) VALUES (?, 'allow', 'session', ?, 0, ?)"
    ).run(SESSION_RULE, SESSION_ID, EXCEPTIONS);
    d.prepare(
      "INSERT INTO perm_rules (rule, list_type, scope, project) VALUES (?, 'allow', 'global', '__global__')"
    ).run(GLOBAL_RULE);
    rowsBefore = d.prepare('SELECT * FROM perm_rules ORDER BY id').all();
    // Re-run the boot migration path on the SAME clone: close, then initDb again
    // (initDb → createTables + runMigrations — the per-boot ladder). H-4: initDb
    // runs here in before(), never inside an it() callback.
    dbModule.closeDb({ checkpointMode: 'NONE' });
    dbModule.initDb(path.join(dir, 'task-manager.db'));
    rowsAfter = dbModule.getDomainDb('core').prepare('SELECT * FROM perm_rules ORDER BY id').all();
  });

  after(() => {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    if (savedSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = savedSplit;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
  });

  it('a session-scoped row (with exceptions) and a global row survive a migration re-run unchanged', () => {
    assert.equal(rowsBefore.length, 2, 'both seeded rows are present before the boot re-run');
    assert.deepEqual(rowsAfter, rowsBefore, 'no boot path may rewrite or drop a perm_rules row');
  });
});

// ─── POST /api/tool-permissions/rules validates every add ─────

function installAddHarness() {
  const addPermRuleCalls = [];
  const originalAddPermRule = db.addPermRule;
  db.addPermRule = async (args) => { addPermRuleCalls.push(args); };
  return {
    addPermRuleCalls,
    restore() { db.addPermRule = originalAddPermRule; },
  };
}

async function postRule(body) {
  const res = responseCapture();
  await api.handlePromptApi(
    jsonRequest('POST', body),
    res,
    new URL('http://localhost/api/tool-permissions/rules'),
  );
  return res;
}

describe('POST /api/tool-permissions/rules refuses a never-matching rule and accepts a valid one', () => {
  let h;
  before(() => { h = installAddHarness(); });
  afterEach(() => { h.addPermRuleCalls.length = 0; });
  after(() => { h.restore(); });

  it("refuses Read(//tmp/**) with 400 code 'glob_never_matches' and writes no row", async () => {
    const res = await postRule({ action: 'add', rule: 'Read(//tmp/**)' });
    assert.equal(res.status, 400, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'glob_never_matches');
    assert.equal(body.error, 'Permission rule refused: glob_never_matches');
    assert.equal(h.addPermRuleCalls.length, 0, 'a refused rule must never reach db.addPermRule');
  });

  it('accepts Bash(git status:*) with 200 and stores the trimmed rule', async () => {
    const res = await postRule({ action: 'add', rule: '  Bash(git status:*)  ' });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(JSON.parse(res.body), { ok: true });
    assert.equal(h.addPermRuleCalls.length, 1, 'a valid rule is written');
    assert.equal(h.addPermRuleCalls[0].rule, 'Bash(git status:*)');
    assert.equal(h.addPermRuleCalls[0].scope, 'global');
    assert.equal(h.addPermRuleCalls[0].project, '__global__');
  });
});

describe('POST /api/tool-permissions/rules refuses each unshippable shape with its code', () => {
  let h;
  before(() => { h = installAddHarness(); });
  afterEach(() => { h.addPermRuleCalls.length = 0; });
  after(() => { h.restore(); });

  const CASES = [
    ['multiline', 'Read\nBash(rm -rf /)'],
    ['secret_like', 'CLIENT_ID="1234567-abcdefghijklmnopqrstuvwx.apps.googleusercontent.com"'],
    ['domain_never_matches', 'WebFetch(domain:example.com)'],
    ['bash_glob_never_matches', 'Bash(rm *)'],
  ];

  for (const [code, rule] of CASES) {
    it(`refuses ${JSON.stringify(rule)} with 400 code '${code}'`, async () => {
      const res = await postRule({ action: 'add', rule });
      assert.equal(res.status, 400, res.body);
      const body = JSON.parse(res.body);
      assert.equal(body.ok, false);
      assert.equal(body.code, code);
      assert.equal(body.error, `Permission rule refused: ${code}`);
      assert.equal(h.addPermRuleCalls.length, 0);
    });
  }
});

// ─── approve-all skips a never-matching suggested rule ────────────────

function installResolveHarness({ rows, groups }) {
  const addPermRuleCalls = [];
  const upsertCalls = [];
  const escalationReview = require('../lib/escalation-review');
  const originalAddPermRule = db.addPermRule;
  const originalUpsert = db.upsertApprovalRule;
  const originalResolve = db.resolveApprovalDecision;
  const originalGroup = escalationReview.groupEscalations;
  db.addPermRule = async (args) => { addPermRuleCalls.push(args); };
  db.upsertApprovalRule = (args) => { upsertCalls.push(args); };
  db.resolveApprovalDecision = async () => {};
  // The real grouping (suggestAllowRule) can only emit Bash()/MCP()/Network()
  // shapes — never the Read(…**) form CTM's matcher cannot honor. Pin the group
  // shape this case names so the approve-all mint path is exercised directly.
  escalationReview.groupEscalations = () => groups;
  api.setRequestControlReader(async (action) => {
    assert.equal(action, 'pendingEscalations');
    return { rows };
  });
  api.setApprovalDecisionExecutor(async () => ({ verified: true, status: 'resolved' }));
  return {
    addPermRuleCalls, upsertCalls,
    restore() {
      db.addPermRule = originalAddPermRule;
      db.upsertApprovalRule = originalUpsert;
      db.resolveApprovalDecision = originalResolve;
      escalationReview.groupEscalations = originalGroup;
      api.setRequestControlReader(null);
      api.setApprovalDecisionExecutor(null);
    },
  };
}

describe('approve-all on a group whose suggestedRule is a glob CTM cannot match mints no perm_rules row', () => {
  afterEach(() => {
    api.setRequestControlReader(null);
    api.setApprovalDecisionExecutor(null);
  });

  it('resolves the group rows and calls db.addPermRule zero times', async () => {
    const rows = [{
      id: 1, session_id: 'sess-read', tool_name: 'Read', command_summary: 'Read(//x/**)',
      command_signature: 'read //x', risk_level: 'low', decision: 'escalated',
      permission_context_id: 'ctx-read-1',
    }];
    const groups = [{
      key: 'read //x', title: 'Read(//x/**)', toolName: 'Read', riskLevel: 'low',
      count: 1, ids: [1], suggestedRule: 'Read(//x/**)', signatures: ['read //x'],
    }];
    const h = installResolveHarness({ rows, groups });
    try {
      const res = responseCapture();
      await api.handlePromptApi(
        jsonRequest('POST', { action: 'approve-all' }),
        res,
        new URL('http://localhost/api/approval-escalations/resolve'),
      );
      assert.equal(res.status, 200, res.body);
      const body = JSON.parse(res.body);
      assert.equal(body.resolved, 1, 'the rows still resolve');
      assert.equal(h.addPermRuleCalls.length, 0, 'a never-matching suggested rule must not become a perm_rules row');
    } finally {
      h.restore();
    }
  });
});
