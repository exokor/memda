'use strict';

// One "Approve all" click could mint both a
// global network permission and an auto-learned approval rule AND an
// approval_rules row hardcoded riskLevel:'low' — silent auto-approvals
// then followed. This suite proves:
//   approve-all mints a SESSION-scoped rule for a network group (not
//          global), leaves a bash group's rule global as before, and the REAL
//          matcher (lib/permission-match) honors the session boundary — same
//          session matches, a different session does NOT.
//   The learned approval_rules row for the network group carries the
//          group's real escalation risk ('medium'), not the hardcoded 'low'.
//   Flag '0': byte-identical to the pre-flag behavior (global + low, every group).
//   persistGlobal: the single-group ("whitelist") approve endpoint's explicit
//          affordance still mints global for exactly the named group.
//   Matcher unit: scope/scopeKey semantics, incl. a missing scopeKey.
//
// Handler exercised via the real HTTP router (api.handlePromptApi) with
// setRequestControlReader/db method injection — the same harness pattern as
// tests/api-route-error-regressions.test.js. matchPermission is exercised
// directly (not mocked) against the rows the handler's addPermRule calls
// produced, so the matcher assertions are real, not simulated.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const api = require('../api-prompts');
const db = require('../db-owner-client');
const { matchPermission, ruleScopeApplies } = require('../lib/permission-match');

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

// A queue with one network-escalated group (2 rows, same CTM session) and one
// bash-escalated group (1 row, same session) — mirrors the live incident's
// mixed-queue shape ("Approve all" clearing everything in one click).
function pendingQueueRows(sessionId = 'sess-A') {
  return [
    { id: 1, session_id: sessionId, tool_name: 'Network', command_signature: 'network example.com', risk_level: 'medium', decision: 'escalated', permission_context_id: 'ctx-net-1' },
    { id: 2, session_id: sessionId, tool_name: 'Network', command_signature: 'network example.com', risk_level: 'medium', decision: 'escalated', permission_context_id: 'ctx-net-2' },
    { id: 3, session_id: sessionId, tool_name: 'Bash', command_signature: 'npm install', risk_level: 'low', decision: 'escalated', permission_context_id: 'ctx-bash-1' },
  ];
}

function installHarness(rows) {
  const addPermRuleCalls = [];
  const upsertCalls = [];
  const resolveCalls = [];
  const originalAddPermRule = db.addPermRule;
  const originalUpsert = db.upsertApprovalRule;
  const originalResolve = db.resolveApprovalDecision;
  db.addPermRule = async (args) => { addPermRuleCalls.push(args); };
  db.upsertApprovalRule = (args) => { upsertCalls.push(args); };
  db.resolveApprovalDecision = async (id, decision) => { resolveCalls.push([id, decision]); };
  api.setRequestControlReader(async (action) => {
    assert.equal(action, 'pendingEscalations');
    return { rows };
  });
  // Every row carries a permission_context_id so _executeAndResolveApprovalDecisionRow
  // takes the "verify the exact provider interaction" branch (real production shape) —
  // the executor just always verifies, since this suite is about the perm-rule
  // scope/risk minting, not the provider-interaction verification lane.
  api.setApprovalDecisionExecutor(async () => ({ verified: true, status: 'resolved' }));
  return {
    addPermRuleCalls, upsertCalls, resolveCalls,
    restore() {
      db.addPermRule = originalAddPermRule;
      db.upsertApprovalRule = originalUpsert;
      db.resolveApprovalDecision = originalResolve;
      api.setRequestControlReader(null);
      api.setApprovalDecisionExecutor(null);
    },
  };
}

afterEach(() => {
  delete process.env.CTM_APPROVAL_NETWORK_SCOPED_LEARN;
  api.setRequestControlReader(null);
});

// ─── Default ON ──────────────────────────────────────────────

test('approve-all mints a SESSION-scoped network rule (medium risk); bash group stays global/low', async () => {
  const h = installHarness(pendingQueueRows('sess-A'));
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { action: 'approve-all' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.resolved, 3);

    const netRule = h.addPermRuleCalls.find((c) => /^Network\(/.test(c.rule));
    assert.ok(netRule, 'network group must mint a perm rule');
    assert.equal(netRule.rule, 'Network(example.com)');
    assert.equal(netRule.scope, 'session', 'network group must be SESSION scoped, not global');
    assert.equal(netRule.project, 'sess-A', 'session scope key is the escalation ctm_session_id');

    const bashRule = h.addPermRuleCalls.find((c) => /^Bash\(/.test(c.rule));
    assert.ok(bashRule, 'bash group must still mint a perm rule');
    assert.equal(bashRule.scope, 'global', 'non-network groups are unaffected — global as today');
    assert.equal(bashRule.project, '__global__');

    const netLearn = h.upsertCalls.find((c) => c.commandSignature === 'network example.com');
    assert.ok(netLearn, 'network signature must be learned');
    assert.equal(netLearn.riskLevel, 'medium', 'network learned rule carries the escalation\'s REAL risk, not a hardcoded low');

    const bashLearn = h.upsertCalls.find((c) => c.commandSignature === 'npm install');
    assert.ok(bashLearn);
    assert.equal(bashLearn.riskLevel, 'low', 'non-network groups keep the existing low default');
  } finally {
    h.restore();
  }
});

test('matcher: the REAL matcher honors the session boundary — same session matches, a different session does not', async () => {
  const h = installHarness(pendingQueueRows('sess-A'));
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { action: 'approve-all' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200, res.body);

    // Build the perm_rules row shape (list_type/scope/project — what db.listPermRules
    // actually returns) from exactly what the handler asked addPermRule to persist.
    const rules = h.addPermRuleCalls.map((c) => ({ rule: c.rule, list_type: c.listType, scope: c.scope, project: c.project, always_ask: 0 }));

    const sameSession = matchPermission({ toolName: 'Network', command: 'example.com', sessionId: 'sess-A' }, rules);
    assert.equal(sameSession && sameSession.action, 'allow', 'same-session context must match the session-scoped rule');

    const otherSession = matchPermission({ toolName: 'Network', command: 'example.com', sessionId: 'sess-B' }, rules);
    assert.equal(otherSession, null, 'a DIFFERENT session must NOT match a session-scoped rule');

    const noSessionContext = matchPermission({ toolName: 'Network', command: 'example.com' }, rules);
    assert.equal(noSessionContext, null, 'missing sessionId on the calling context must never match a session-scoped rule (fail closed)');

    // The bash group's global rule is unaffected by session identity.
    const bashAnywhere = matchPermission({ toolName: 'Bash', command: 'npm install' }, rules);
    assert.equal(bashAnywhere && bashAnywhere.action, 'allow', 'global-scoped rules keep matching regardless of session');
  } finally {
    h.restore();
  }
});

// ─── Flag '0': exact pre-flag behavior ──────────────────────────────────────

test("flag '0': approve-all mints GLOBAL + low for every group, network included — byte-identical to the pre-flag behavior", async () => {
  process.env.CTM_APPROVAL_NETWORK_SCOPED_LEARN = '0';
  const h = installHarness(pendingQueueRows('sess-A'));
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { action: 'approve-all' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200, res.body);

    const netRule = h.addPermRuleCalls.find((c) => /^Network\(/.test(c.rule));
    assert.ok(netRule);
    assert.equal(netRule.scope, 'global', "flag '0' must reproduce the incident's exact global mint");
    assert.equal(netRule.project, '__global__');

    const netLearn = h.upsertCalls.find((c) => c.commandSignature === 'network example.com');
    assert.ok(netLearn);
    assert.equal(netLearn.riskLevel, 'low', "flag '0' must keep the hardcoded low — the incident's exact learned-rule shape");
  } finally {
    h.restore();
  }
});

// ─── persistGlobal: single-group ("whitelist") approve affordance ───────

test('persistGlobal: the single-group whitelist endpoint still mints a GLOBAL rule for exactly the named group', async () => {
  const h = installHarness(pendingQueueRows('sess-A'));
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { action: 'whitelist', ids: [1, 2], rule: 'Network(example.com)', persistGlobal: true }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.persistGlobal, true);
    assert.equal(body.rule, 'Network(example.com)');
    assert.equal(h.addPermRuleCalls.length, 1, 'exactly one rule, for the one named group');
    assert.equal(h.addPermRuleCalls[0].scope, 'global');
    assert.equal(h.addPermRuleCalls[0].project, '__global__');
  } finally {
    h.restore();
  }
});

test('persistGlobal:false skips the global mint for the single-group endpoint (server half only — no client wiring yet)', async () => {
  const h = installHarness(pendingQueueRows('sess-A'));
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { action: 'whitelist', ids: [1, 2], rule: 'Network(example.com)', persistGlobal: false }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.persistGlobal, false);
    assert.equal(body.rule, null);
    assert.equal(h.addPermRuleCalls.length, 0, 'no perm rule minted when the caller declines to persist globally');
  } finally {
    h.restore();
  }
});

test('persistGlobal omitted defaults to true (today\'s unconditional whitelist behavior, unchanged)', async () => {
  const h = installHarness(pendingQueueRows('sess-A'));
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { action: 'whitelist', ids: [1, 2], rule: 'Network(example.com)' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.persistGlobal, true);
    assert.equal(h.addPermRuleCalls.length, 1);
    assert.equal(h.addPermRuleCalls[0].scope, 'global');
  } finally {
    h.restore();
  }
});

// ─── Matcher unit: scope/scopeKey semantics ─────────────────────────────────

test('ruleScopeApplies: session scope requires an exact scopeKey (project) == sessionId match; non-session scopes always apply', () => {
  assert.equal(ruleScopeApplies({ scope: 'global', project: '__global__' }, 'sess-A'), true);
  assert.equal(ruleScopeApplies({ scope: 'global', project: '__global__' }, ''), true, 'global rules are never session-gated');
  assert.equal(ruleScopeApplies({ scope: 'project', project: '/some/repo' }, 'sess-A'), true, 'this change only tightens session scope, not project scope');
  assert.equal(ruleScopeApplies({ scope: 'session', project: 'sess-A' }, 'sess-A'), true);
  assert.equal(ruleScopeApplies({ scope: 'session', project: 'sess-A' }, 'sess-B'), false);
  assert.equal(ruleScopeApplies({ scope: 'session', project: '' }, 'sess-A'), false, 'a missing scopeKey on the row never matches — fail closed');
  assert.equal(ruleScopeApplies({ scope: 'session', project: 'sess-A' }, ''), false, 'a missing sessionId on the caller never matches — fail closed');
  assert.equal(ruleScopeApplies({ scope: 'session', project: 'sess-A' }, undefined), false);
});

test('matchPermission: a session-scoped deny rule is also session-gated (deny wins only inside its own session)', () => {
  const rules = [{ rule: 'Bash(rm:*)', list_type: 'deny', scope: 'session', project: 'sess-A', always_ask: 0 }];
  const inSession = matchPermission({ toolName: 'Bash', command: 'rm -rf /tmp/x', sessionId: 'sess-A' }, rules);
  assert.equal(inSession && inSession.action, 'deny');
  const outOfSession = matchPermission({ toolName: 'Bash', command: 'rm -rf /tmp/x', sessionId: 'sess-B' }, rules);
  assert.equal(outOfSession, null, 'a session-scoped deny must not leak into a different session either');
});
