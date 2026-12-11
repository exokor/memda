'use strict';

// A learned approval rule that names no object is refused and never matched.
// Rules that name the literal tool header (`pattern: 'bash command'`) or a bare `':'`
// are the shape this pins down —
// minted by the Pending tab's
// approve-all / whitelist paths AND by the POST /api/approval-rules form, none
// of which had any specificity check.
//
//   POST /api/approval-escalations/resolve approve-all on a group whose
//          signature is 'bash command' mints NO approval_rules row and reports
//          it in `rulesSkipped`; a group with a specific signature still mints
//          its rule. The whitelist action behaves the same way.
//   POST /api/approval-rules refuses ':' (400, code 'too_unspecific',
//          no write) and accepts a naming pattern (200).
//
// Handler exercised via the real HTTP router (api.handlePromptApi) with
// setRequestControlReader/db method injection — the same harness pattern as
// tests-integration/approve-all-network-scoping.test.js.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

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

// One pending group whose signature IS the bare tool header (what an escalation
// with no parseable command normalizes to: `${toolName}`.toLowerCase()), and one
// group with a real command signature. The header group is the incident shape.
function pendingQueueRows(sessionId = 'sess-A') {
  return [
    { id: 1, session_id: sessionId, tool_name: 'Bash command', command_summary: 'bash command', command_signature: 'bash command', risk_level: 'medium', decision: 'escalated', permission_context_id: 'ctx-bare-1' },
    { id: 2, session_id: sessionId, tool_name: 'Bash', command_summary: 'git status', command_signature: 'git status', risk_level: 'low', decision: 'escalated', permission_context_id: 'ctx-bare-2' },
  ];
}

function installHarness(rows) {
  const addPermRuleCalls = [];
  const upsertCalls = [];
  const originalAddPermRule = db.addPermRule;
  const originalUpsert = db.upsertApprovalRule;
  const originalResolve = db.resolveApprovalDecision;
  db.addPermRule = async (args) => { addPermRuleCalls.push(args); };
  db.upsertApprovalRule = (args) => { upsertCalls.push(args); };
  db.resolveApprovalDecision = async () => {};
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
      api.setRequestControlReader(null);
      api.setApprovalDecisionExecutor(null);
    },
  };
}

afterEach(() => {
  api.setRequestControlReader(null);
  api.setApprovalDecisionExecutor(null);
});

// ─── approve-all ─────────────────────────────────────────────────────

test("approve-all mints no rule for the bare 'bash command' signature, and reports it in rulesSkipped", async () => {
  const h = installHarness(pendingQueueRows());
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
    assert.equal(body.resolved, 2);

    const bare = h.upsertCalls.find((c) => c.commandSignature === 'bash command');
    assert.equal(bare, undefined, 'the bare-header signature must never become an approval_rules row');
    const specific = h.upsertCalls.find((c) => c.commandSignature === 'git status');
    assert.ok(specific, 'a group with a specific signature still mints its rule');
    assert.equal(specific.pattern, 'git status');

    assert.deepEqual(body.rulesSkipped, [{ signature: 'bash command', code: 'matches_bare_header' }]);
    assert.equal(body.rulesCreated, 3, 'two perm rules + the one learned rule');
  } finally {
    h.restore();
  }
});

// ─── Whitelist (single-group) action ─────────────────────────────────

test('whitelist behaves the same — the bare signature is skipped, the specific one minted', async () => {
  const h = installHarness(pendingQueueRows());
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { action: 'whitelist', ids: [1, 2], rule: 'Bash(bash command:*)' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.rule, 'Bash(bash command:*)');

    assert.equal(h.upsertCalls.find((c) => c.commandSignature === 'bash command'), undefined);
    assert.ok(h.upsertCalls.find((c) => c.commandSignature === 'git status'), 'specific signature still learned');
    assert.deepEqual(body.rulesSkipped, [{ signature: 'bash command', code: 'matches_bare_header' }]);
  } finally {
    h.restore();
  }
});

test('rulesSkipped is an empty array when nothing was skipped', async () => {
  const h = installHarness([pendingQueueRows()[1]]);
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { action: 'approve-all' }),
      res,
      new URL('http://localhost/api/approval-escalations/resolve'),
    );
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.rulesSkipped, []);
    assert.ok(h.upsertCalls.find((c) => c.commandSignature === 'git status'));
  } finally {
    h.restore();
  }
});

// ─── POST /api/approval-rules ───────────────────────────────────────

test("POST /api/approval-rules refuses ':' with 400 code 'too_unspecific' and writes nothing", async () => {
  const h = installHarness([]);
  h.upsertCalls.length = 0;
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { pattern: ':', label: 'everything', riskLevel: 'low', enabled: true }),
      res,
      new URL('http://localhost/api/approval-rules'),
    );
    assert.equal(res.status, 400, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'too_unspecific');
    assert.equal(body.error, 'Approval rule pattern too_unspecific');
    assert.equal(h.upsertCalls.length, 0, 'nothing may be written for a refused pattern');
  } finally {
    h.restore();
  }
});

test('POST /api/approval-rules refuses a bare-header pattern and names the header', async () => {
  const h = installHarness([]);
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { pattern: 'bash command', label: 'Bash command', riskLevel: 'medium', enabled: true }),
      res,
      new URL('http://localhost/api/approval-rules'),
    );
    assert.equal(res.status, 400, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.code, 'matches_bare_header');
    assert.equal(body.error, 'Approval rule pattern matches_bare_header (matches the bare "bash command" header)');
    assert.equal(h.upsertCalls.length, 0);
  } finally {
    h.restore();
  }
});

test('POST /api/approval-rules accepts a pattern that names its object', async () => {
  const h = installHarness([]);
  try {
    const res = responseCapture();
    await api.handlePromptApi(
      jsonRequest('POST', { pattern: 'git\\s+status', label: 'git status', riskLevel: 'low', enabled: true }),
      res,
      new URL('http://localhost/api/approval-rules'),
    );
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(JSON.parse(res.body), { ok: true });
    assert.equal(h.upsertCalls.length, 1, 'the accepted pattern is written');
    assert.equal(h.upsertCalls[0].pattern, 'git\\s+status');
  } finally {
    h.restore();
  }
});
