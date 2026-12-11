'use strict';

//   The one-shot, idempotent, content-keyed migration that retires the specific
//           auto-learned rule that answered a codex network-egress prompt
//           for an unwanted network destination many times unattended.
//   The per-match volume notice (50, then every 10x) fired from the SAME
//           escalate-to-Pending channel for repeat-escalation.
//   post-migration: with the rule disabled/deleted, the same Network(host) prompt
//           no longer matches ANY rule and falls through to the heuristic egress gate,
//           which force-escalates (fail-CLOSED, never fail-open to the LLM verifier).
//
// Runs against a real temp DB built by db.js's own DDL (never a hand-rolled schema),
// isolated per test via a fresh tmpdir + dbModule.initDb()/closeDb() — never the live DBs
// under ~/.memda, and CTM_DB_DOMAIN_SPLIT='0' to keep this a single-file DB like
// tests/instance-identity-boot-order.test.js.
//
// Reuse tests/approval-durable-answer.test.js's loadIsolated()/driveOccurrence()
// mock-db + module-reload pattern so this suite drives the REAL handleApprovalCheck code
// path (not a reimplementation of the threshold/escalation logic).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

const FIXTURE_HOST = 'approval-fixture.example.test';
const FIXTURE_SIGNATURE = `network ${FIXTURE_HOST}`;
const FIXTURE_PERM_RULE = `Network(${FIXTURE_HOST})`;
const FIXTURE_RETIREMENT_OPTIONS = Object.freeze({
  commandSignature: FIXTURE_SIGNATURE,
  permRule: FIXTURE_PERM_RULE,
  autoLearnedSource: 'approve_all',
  note: ' [retired after unintended approvals]',
});

// ─── The migration, against a real-schema temp DB ──────────────────

describe('retirePoisonedApprovalRules — real-schema temp DB', () => {
  let dbModule;
  let dbDir;

  before(() => {
    dbModule = require('../db');
  });

  function freshTempDb() {
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-approval-retirement-'));
    const dbPath = path.join(dbDir, "task-manager.db");
    const savedSplit = process.env.CTM_DB_DOMAIN_SPLIT;
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: dbModule });
    if (savedSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = savedSplit;
    return dbModule.getDomainDb('core');
  }

  function cleanup() {
    try { dbModule.closeDb(); } catch { /* expected: best-effort teardown */ }
    try { fs.rmSync(dbDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
  }

  function retireFixtureRules() {
    return dbModule.retirePoisonedApprovalRules(FIXTURE_RETIREMENT_OPTIONS);
  }

  // Fixture values — content-keyed, not id-keyed: another DB may assign these rows different
  // ids, so the migration (and this test) must never rely on a specific row id literally.
  function seedLiveRows(d) {
    d.prepare(`
      INSERT INTO approval_rules
        (pattern, label, description, category, risk_level, enabled, times_matched,
         created_at, command_signature, auto_learned_source)
      VALUES (?, ?, ?, ?, ?, 1, 10, '2026-06-28 15:47:32', ?, ?)
    `).run(
      'network approval-fixture\\.example\\.test',
      `Network access to ${FIXTURE_HOST}`,
      `Network access to ${FIXTURE_HOST}`,
      'network', 'low',
      FIXTURE_SIGNATURE,
      'approve_all',
    );
    d.prepare(`
      INSERT INTO perm_rules (rule, list_type, scope, project, created_at, always_ask, exceptions)
      VALUES (?, 'allow', 'global', '__global__', '2026-06-28 15:47:32', 0, NULL)
    `).run(FIXTURE_PERM_RULE);
  }

  it('disables + annotates the approval_rules row (never deletes) and deletes the perm_rules allow row', () => {
    const d = freshTempDb();
    try {
      seedLiveRows(d);
      const result = retireFixtureRules();
      assert.equal(result.ok, true);
      assert.equal(result.retired.approvalRulesDisabled, 1);
      assert.equal(result.retired.permRulesDeleted, 1);

      const rule = d.prepare(
        "SELECT enabled, description FROM approval_rules WHERE command_signature = ?",
      ).get(FIXTURE_SIGNATURE);
      assert.ok(rule, 'the approval_rules row must still exist (audit trail — disable, never delete)');
      assert.equal(rule.enabled, 0);
      assert.match(rule.description, /retired/);
      assert.match(rule.description, /unintended approvals/);

      const permRow = d.prepare(
        "SELECT * FROM perm_rules WHERE rule = ? AND list_type = 'allow'",
      ).get(FIXTURE_PERM_RULE);
      assert.equal(permRow, undefined, 'the perm_rules allow row must be gone');
    } finally { cleanup(); }
  });

  it('is a no-op on a second run', () => {
    const d = freshTempDb();
    try {
      seedLiveRows(d);
      retireFixtureRules();
      const second = retireFixtureRules();
      assert.equal(second.retired.approvalRulesDisabled, 0);
      assert.equal(second.retired.permRulesDeleted, 0);
    } finally { cleanup(); }
  });

  it('is a no-op on a fresh DB that never had the rows', () => {
    const d = freshTempDb();
    try {
      const result = retireFixtureRules();
      assert.equal(result.retired.approvalRulesDisabled, 0);
      assert.equal(result.retired.permRulesDeleted, 0);
      const count = d.prepare('SELECT COUNT(*) AS n FROM approval_rules').get().n;
      assert.equal(count, 0);
    } finally { cleanup(); }
  });

  it('disables an unsafe approve-all global network rule but preserves host-specific rules', () => {
    const d = freshTempDb();
    try {
      const insert = d.prepare(`
        INSERT INTO approval_rules
          (pattern, label, description, category, risk_level, enabled, times_matched,
           created_at, command_signature, auto_learned_source)
        VALUES (?, ?, ?, 'network', 'low', 1, ?, '2026-08-17 00:00:00', ?, ?)
      `);
      insert.run('network', 'All network access', 'Unsafe legacy wildcard', 4981, 'network', 'approve_all');
      insert.run(
        'network api\\.example\\.com',
        'Network access to api.example.com',
        'Legitimate host-specific rule',
        3,
        'network api.example.com',
        'approve_row',
      );

      const result = dbModule.retirePoisonedApprovalRules({
        commandSignature: 'network',
        permRule: 'Network(*)',
        autoLearnedSource: 'approve_all',
        note: ' [retired: unsafe global network wildcard]',
      });
      assert.equal(result.ok, true);
      assert.equal(result.retired.approvalRulesDisabled, 1);

      const broad = d.prepare(
        "SELECT enabled, description FROM approval_rules WHERE command_signature = 'network'",
      ).get();
      assert.equal(broad.enabled, 0);
      assert.match(broad.description, /unsafe global network wildcard/);

      const specific = d.prepare(
        "SELECT enabled, description FROM approval_rules WHERE command_signature = 'network api.example.com'",
      ).get();
      assert.equal(specific.enabled, 1);
      assert.equal(specific.description, 'Legitimate host-specific rule');
    } finally { cleanup(); }
  });

  it('requires an explicit selector and never carries a built-in network destination', () => {
    const d = freshTempDb();
    try {
      seedLiveRows(d);
      const result = dbModule.retirePoisonedApprovalRules();
      assert.deepEqual(result, { ok: false, skipped: true, reason: 'selector_required' });
      const rule = d.prepare("SELECT enabled FROM approval_rules WHERE command_signature = ?")
        .get(FIXTURE_SIGNATURE);
      assert.equal(rule.enabled, 1);
      assert.ok(d.prepare('SELECT 1 FROM perm_rules WHERE rule = ?').get(FIXTURE_PERM_RULE));
    } finally { cleanup(); }
  });

  it('kill switch CTM_APPROVAL_RULE_RETIREMENT=0 leaves both rows untouched', () => {
    const d = freshTempDb();
    const saved = process.env.CTM_APPROVAL_RULE_RETIREMENT;
    process.env.CTM_APPROVAL_RULE_RETIREMENT = '0';
    try {
      seedLiveRows(d);
      const result = retireFixtureRules();
      assert.equal(result.skipped, true);
      const rule = d.prepare("SELECT enabled FROM approval_rules WHERE command_signature = ?")
        .get(FIXTURE_SIGNATURE);
      assert.equal(rule.enabled, 1);
      const permRow = d.prepare('SELECT * FROM perm_rules WHERE rule = ?').get(FIXTURE_PERM_RULE);
        assert.ok(permRow);
    } finally {
      if (saved === undefined) delete process.env.CTM_APPROVAL_RULE_RETIREMENT;
      else process.env.CTM_APPROVAL_RULE_RETIREMENT = saved;
      cleanup();
    }
  });
});

// ─── (volume notice) + post-migration escalation ─────────────
// Reuses approval-durable-answer.test.js's mock-db + isolated-module-graph pattern so this
// drives the real approval-agent.js code path, not a reimplementation.

const NETWORK_PROMPT = [
  `Do you want to approve network access to '${FIXTURE_HOST}'?`,
  '',
  '1. Yes, just this once (y)',
  '2. Yes, and allow this host for this conversation (a)',
  '3. Yes, and allow this host in the future (p)',
  '4. No, and tell Codex what to do differently (esc)',
  '',
  'Press enter to confirm or esc to cancel',
].join('\n');

const VERIFIED_TRANSITION = 'Codex is working\nesc to interrupt';

function makeSession(id) {
  const writes = [];
  return { id, _outputBytesCounter: 0, ptyProcess: { write: (d) => writes.push(d) }, _writes: writes };
}

// `matchedRule` is null (no rule, no perm allow row — the post-migration state) or a rule
// object; `timesMatched` is mutated in place by incrementApprovalRuleMatch, mirroring
// db.js's real UPDATE-then-SELECT return shape.
function makeMockDb({ matchedRule = null, timesMatched = 0 } = {}) {
  const state = { timesMatched };
  return {
    findApprovalRuleBySignature: () => matchedRule,
    listApprovalRules: () => (matchedRule ? [matchedRule] : []),
    listPermRules: () => [], // post-migration: the allow row is gone
    addApprovalDecision: () => 1,
    incrementApprovalRuleMatch: (_id) => {
      state.timesMatched += 1;
      return { timesMatched: state.timesMatched, label: matchedRule?.label || '', autoLearnedSource: matchedRule?.auto_learned_source || '' };
    },
    upsertApprovalRule: () => {},
    findActiveApprovalAiRefinementRules: () => [],
    listApprovalAiRefinementRules: () => [],
    getApprovalAiRefinementRule: () => null,
    saveApprovalAiRefinementRule: (row) => row,
    saveApprovalAiRefinementWarning: (row) => row,
    getApprovalRescuePattern: () => null,
    saveApprovalRescuePattern: (row) => row,
    getSetting: (_key, fallback) => fallback,
    getRepeatApprovalState: () => ({ countWindow: 0, total: 0 }),
    _state: state,
  };
}

function loadIsolated(envOverrides = {}, mockDb) {
  // NOTE: approval-agent.js requires '../db' indirectly through './db-owner-client' (a Proxy
  // wrapper that captures its own `const db = require('./db')` at db-owner-client's OWN
  // module-load time), not directly. tests/approval-durable-answer.test.js's loadIsolated
  // (the pattern this is copied from) omits db-owner-client from modulePaths — harmless there
  // because every mock in that file stubs incrementApprovalRuleMatch as a no-op and never
  // asserts on counter state, so a stale db-owner-client silently pointing at an EARLIER
  // test's mock db never surfaces. This suite's mock DOES carry real counter state (needed
  // for the threshold-crossing assertions), so db-owner-client must be reloaded every call or
  // a second loadIsolated() in the same process reuses the FIRST call's mock db underneath a
  // freshly-required approval-agent — verified by forcing this exact leak (a stray
  // 50->51 increment on test 2's mock while test 2 itself expected 4999->5000) with a
  // one-off debug script before adding db-owner-client here.
  const modulePaths = ['../approval-agent', '../lib/approval-admission', '../providers', '../providers/codex', '../db-owner-client'];
  const dbPath = require.resolve('../db');
  const savedDbCache = require.cache[dbPath];
  const savedModuleCaches = modulePaths.map((p) => [require.resolve(p), require.cache[require.resolve(p)]]);
  const savedEnv = {};
  for (const [key, value] of Object.entries(envOverrides)) {
    savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const p of modulePaths) delete require.cache[require.resolve(p)];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };

  const approvalAgent = require('../approval-agent');
  const volumeNotices = [];
  approvalAgent.setApprovalVolumeNoticeHandler((aggregate) => {
    volumeNotices.push(aggregate);
    return true;
  });

  function restore() {
    if (savedDbCache) require.cache[dbPath] = savedDbCache;
    else delete require.cache[dbPath];
    for (const [p, cache] of savedModuleCaches) {
      if (cache) require.cache[p] = cache;
      else delete require.cache[p];
    }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  return { agent: approvalAgent, volumeNotices, restore };
}

async function driveOccurrence(agent, sessionId, session) {
  agent.clearSessionDedup(sessionId);
  let broadcastMsg = null;
  // No trailing settle sleep: handleApprovalCheck is awaited, and every value this suite reads (handled,
  // broadcastMsg, the volume notices) is produced by the time it resolves, so a delay settles nothing.
  // scheduleTimeoutMs is not passed: the delivery deadline is the production default
  // (computeDeliveryBudget().deadlineMs = 7800 at lib/approval-budget.js:50, read at lib/pty-approval-scheduler.js:122).
  const { handled } = await agent.handleApprovalCheck(
    sessionId, session, NETWORK_PROMPT, (_sid, _sess, msg) => { broadcastMsg = msg; },
    'codex', null,
    {
      verifyDelayMs: 1,
      snapshotProvider: async () => NETWORK_PROMPT,
      verifySnapshotProvider: async () => VERIFIED_TRANSITION,
    },
  );
  return { handled, broadcastMsg };
}

const MATCHED_RULE = {
  id: 9001,
  pattern: 'network approval-fixture\\.example\\.test',
  label: `Network access to ${FIXTURE_HOST}`,
  description: `Network access to ${FIXTURE_HOST}`,
  category: 'network', risk_level: 'low', enabled: 1,
  command_signature: FIXTURE_SIGNATURE,
  auto_learned_source: 'approve_all',
};

describe('volume notice thresholds (50, then x10) — rule still enabled (pre-retirement)', () => {
  it('49 -> 50: exactly one notice, threshold 50', async () => {
    const mockDb = makeMockDb({ matchedRule: MATCHED_RULE, timesMatched: 49 });
    const ctx = loadIsolated({}, mockDb);
    try {
      const r = await driveOccurrence(ctx.agent, 'notice-50-' + Date.now(), makeSession('s'));
      assert.equal(r.handled, true);
      assert.equal(ctx.volumeNotices.length, 1);
      assert.equal(ctx.volumeNotices[0].threshold, 50);
      assert.equal(ctx.volumeNotices[0].count, 50);
    } finally { ctx.restore(); }
  });

  it('4999 -> 5000: exactly one notice, threshold 5000', async () => {
    const mockDb = makeMockDb({ matchedRule: MATCHED_RULE, timesMatched: 4999 });
    const ctx = loadIsolated({}, mockDb);
    try {
      const r = await driveOccurrence(ctx.agent, 'notice-5000-' + Date.now(), makeSession('s'));
      assert.equal(r.handled, true);
      assert.equal(ctx.volumeNotices.length, 1);
      assert.equal(ctx.volumeNotices[0].threshold, 5000);
      assert.equal(ctx.volumeNotices[0].count, 5000);
    } finally { ctx.restore(); }
  });

  it('51 -> 52: no notice (no threshold crossed)', async () => {
    const mockDb = makeMockDb({ matchedRule: MATCHED_RULE, timesMatched: 51 });
    const ctx = loadIsolated({}, mockDb);
    try {
      const r = await driveOccurrence(ctx.agent, 'notice-none-' + Date.now(), makeSession('s'));
      assert.equal(r.handled, true);
      assert.equal(ctx.volumeNotices.length, 0);
    } finally { ctx.restore(); }
  });

  it("flag '0': crosses 50 but fires no notice", async () => {
    const mockDb = makeMockDb({ matchedRule: MATCHED_RULE, timesMatched: 49 });
    const ctx = loadIsolated({ CTM_APPROVAL_VOLUME_NOTICE: '0' }, mockDb);
    try {
      const r = await driveOccurrence(ctx.agent, 'notice-flagoff-' + Date.now(), makeSession('s'));
      assert.equal(r.handled, true);
      assert.equal(ctx.volumeNotices.length, 0);
    } finally { ctx.restore(); }
  });
});

describe('post-migration — disabled rule + deleted perm row => no match => force-escalate', () => {
  it('the same Network(host) prompt no longer matches any rule and force-escalates', async () => {
    // Post-migration state: findApprovalRuleBySignature/listApprovalRules see nothing
    // (approval_rules row is enabled=0, so db.js's real WHERE enabled=1 excludes it) and
    // listPermRules sees nothing (perm_rules row deleted) — makeMockDb({}) already models
    // exactly this with matchedRule: null.
    const mockDb = makeMockDb({ matchedRule: null });
    const ctx = loadIsolated({}, mockDb);
    try {
      const r = await driveOccurrence(ctx.agent, 'post-migration-' + Date.now(), makeSession('s'));
      assert.equal(r.handled, true);
      assert.ok(r.broadcastMsg, 'an escalated decision must broadcast');
      assert.equal(r.broadcastMsg.decision, 'escalated');
      assert.equal(r.broadcastMsg.decidedBy, 'heuristic');
      // No volume notice either — that path only fires when a rule DID match (ruleId truthy).
      assert.equal(ctx.volumeNotices.length, 0);
    } finally { ctx.restore(); }
  });
});
