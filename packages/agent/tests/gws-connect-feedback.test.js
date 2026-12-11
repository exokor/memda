'use strict';
// Connect-feedback loop for Google accounts: the OAuth flow now (1) pushes status over
// the event-bus so the UI updates instantly, (2) fires a one-off account sync on connect,
// and (3) persists the flow store so a poll/SSE after a Memda restart still resolves.
// These pin the new behavior so it can't silently regress.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bus = require('../events/event-bus');
const flows = require('../auth/flow-manager');
const { completeGoogleAuthFlow } = require('../auth/provider-flows');

beforeEach(() => {
  flows.resetAuthFlowsForTests();
});
afterEach(() => {
  bus.removeAllListeners('auth_flow');
});

// ── event-bus ──────────────────────────────────────────────────────────

test('event-bus.emitAuthFlow emits on the auth_flow channel with a timestamp', () => {
  let got = null;
  bus.on('auth_flow', (p) => { got = p; });
  bus.emitAuthFlow({ flowId: 'f1', status: 'complete', email: 'a@b.com' });
  assert.ok(got, 'listener fired');
  assert.strictEqual(got.flowId, 'f1');
  assert.strictEqual(got.status, 'complete');
  assert.strictEqual(got.email, 'a@b.com');
  assert.strictEqual(typeof got.ts, 'number');
});

// ── flow-manager push ──────────────────────────────────────────────────

test('createAuthFlow and updateAuthFlow push the flow response over the event-bus', () => {
  const seen = [];
  bus.on('auth_flow', (p) => seen.push(p));
  const flow = flows.createAuthFlow({ provider: 'google', principal: 'a@b.com', metadata: { email: 'a@b.com' } });
  flows.completeAuthFlow(flow.flowId, { principal: 'a@b.com', metadata: { email: 'a@b.com' } });
  const statuses = seen.map((s) => s.status);
  assert.ok(statuses.includes('pending'), 'pending pushed on create');
  assert.ok(statuses.includes('complete'), 'complete pushed on update');
  assert.strictEqual(seen[0].terminal, false);
  const last = seen[seen.length - 1];
  assert.strictEqual(last.email, 'a@b.com');
  assert.strictEqual(last.terminal, true);
  assert.strictEqual(last.accountHealthy, true);
});

// ── flow-manager persistence ───────────────────────────────────────────

test('flows persist to disk and reload after a simulated restart (honoring TTL)', () => {
  const tmp = path.join(os.tmpdir(), `memda-auth-flows-${process.pid}-${Date.now()}.json`);
  try {
    flows.setPersistPathForTests(tmp);
    const flow = flows.createAuthFlow({ provider: 'google', principal: 'a@b.com', metadata: { email: 'a@b.com' } });
    assert.ok(fs.existsSync(tmp), 'persisted file written');

    // Simulate a process restart: drop the in-memory store, then reload from disk.
    delete global._memdaAuthFlows;
    flows.loadPersistedFlows();
    const reloaded = flows.getAuthFlowResponse(flow.flowId);
    assert.ok(reloaded, 'flow recovered from disk');
    assert.strictEqual(reloaded.flowId, flow.flowId);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
    flows.resetAuthFlowsForTests();
  }
});

test('expired persisted flows are dropped on load', () => {
  const tmp = path.join(os.tmpdir(), `memda-auth-flows-exp-${process.pid}-${Date.now()}.json`);
  try {
    const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1h ago > flow TTL
    fs.writeFileSync(tmp, JSON.stringify({
      'google-old': { flowId: 'google-old', provider: 'google', status: 'pending', createdAt: stale, updatedAt: stale },
    }));
    flows.setPersistPathForTests(tmp);
    delete global._memdaAuthFlows;
    flows.loadPersistedFlows();
    assert.strictEqual(flows.getAuthFlowResponse('google-old'), null, 'stale flow not loaded');
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
    flows.resetAuthFlowsForTests();
  }
});

// ── immediate sync on connect ──────────────────────────────────────────

test('a successful Google connect triggers an account-scoped sync', async () => {
  const flow = flows.createAuthFlow({ provider: 'google', principal: 'a@b.com', profileId: 'system', metadata: { email: 'a@b.com' } });
  let synced = null;
  await completeGoogleAuthFlow(flow.flowId, {
    getCredentials: async () => ({ access_token: 'tok' }),
  }, { success: true, email: 'a@b.com', profileId: 'system' }, {
    email: 'a@b.com',
    profileId: 'system',
    triggerAccountSync: (arg) => { synced = arg; },
  });
  assert.ok(synced, 'sync was triggered');
  assert.strictEqual(synced.email, 'a@b.com');
  assert.strictEqual(synced.profileId, 'system');
  assert.strictEqual(synced.flowId, flow.flowId);
});

test('a failed / unusable Google connect does NOT trigger a sync', async () => {
  const flow = flows.createAuthFlow({ provider: 'google', principal: 'a@b.com', profileId: 'system', metadata: { email: 'a@b.com' } });
  let triggered = false;
  await completeGoogleAuthFlow(flow.flowId, {
    getCredentials: async () => null, // token not usable
  }, { success: true, email: 'a@b.com', profileId: 'system' }, {
    email: 'a@b.com',
    profileId: 'system',
    triggerAccountSync: () => { triggered = true; },
  });
  assert.strictEqual(triggered, false, 'no sync for an unusable connect');
  assert.strictEqual(flows.getAuthFlowResponse(flow.flowId).status, 'error');
});

test('classified OAuth failure reaches the flow response with prescribed recovery', async () => {
  const flow = flows.createAuthFlow({ provider: 'google', profileId: 'work' });
  await completeGoogleAuthFlow(flow.flowId, {}, {
    success: false,
    code: 'org_policy_blocked',
    error: 'OAuth client blocked',
    userMessage: 'Your administrator restricts this OAuth client.',
    recovery: 'suggest_helper_or_byo',
    rawError: 'admin_policy_enforced: blocked',
  }, { profileId: 'work' });
  const result = flows.getAuthFlowResponse(flow.flowId);
  assert.equal(result.status, 'error');
  assert.equal(result.metadata.code, 'org_policy_blocked');
  assert.equal(result.metadata.recovery, 'suggest_helper_or_byo');
  assert.equal(result.metadata.userMessage, 'Your administrator restricts this OAuth client.');
  assert.equal(result.metadata.rawError, 'admin_policy_enforced: blocked');
});

test('account mismatch recovery contract remains unchanged', async () => {
  const flow = flows.createAuthFlow({ provider: 'google', principal: 'expected@example.com', profileId: 'work' });
  await completeGoogleAuthFlow(flow.flowId, {}, {
    success: false,
    code: 'account_mismatch',
    error: 'wrong account',
    email: 'actual@example.com',
    expectedEmail: 'expected@example.com',
    profileId: 'work',
  }, { email: 'expected@example.com', profileId: 'work' });
  const result = flows.getAuthFlowResponse(flow.flowId);
  assert.equal(result.metadata.code, 'account_mismatch');
  assert.equal(result.metadata.expectedEmail, 'expected@example.com');
  assert.equal(result.metadata.actualEmail, 'actual@example.com');
});
