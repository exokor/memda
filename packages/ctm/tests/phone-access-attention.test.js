'use strict';

// @test-inputs: ../lib/phone-access-attention.js ../lib/api/phone-access.js ../lib/owner-route.js

// The ATTENTION decision: only the hub the owner is active on raises the
// pairing toast; every hub still shows the request.
//
// Two layers, both the SHIPPED code:
//   * lib/phone-access-attention.js#attentionFor — the PURE decision, driven with presence views shaped
//     exactly as lib/owner-presence.js#view() shapes them (the same fixtures tests/owner-route.test.js
//     and tests/owner-asks-outbox.test.js use);
//   * lib/api/phone-access.js#handlePlan — proves the plan the client polls actually CARRIES `attention`,
//     with the presence view injected through the module's configure()/`_resolve()` DI seam (no presence
//     runtime, no owner-presence-runtime module graph).

const test = require('node:test');
const assert = require('node:assert/strict');

const { attentionFor, ATTENTION_REASONS } = require('../lib/phone-access-attention');
const api = require('../lib/api/phone-access');
const phoneAccess = require('../lib/phone-access');

const SELF_ID = 'hub-a';
const NOW = 1_700_000_000_000;

test.afterEach(() => phoneAccess._resetForTests());

// ── fixtures: a presence view shaped as lib/owner-presence.js#view() shapes one ───────────────────
/**
 * The shape `view()` returns, carrying only the fields the attention decision reads. A LOCAL surface
 * (this machine's own row) is `confidence: 'local'`; a row heard from another machine is `'fresh'` or
 * `'stale'` (lib/owner-presence.js, "confidence: 'local'|'fresh'|'stale'").
 */
function presenceViewFor({ instanceId = SELF_ID, kind = 'web', state = 'active', confidence = 'local' } = {}) {
  return {
    at: NOW,
    self: { instanceId: SELF_ID, displayName: 'Hub A' },
    active: instanceId
      ? {
        machine: { instanceId, displayName: instanceId },
        surface: { surfaceId: 'surface-1', kind, door: 'loopback' },
        state,
        inputAgeMs: 1000,
        confidence,
      }
      : null,
    surfaces: [],
  };
}

// ── The owner is active on THIS machine ───────────────────────────────────────────────────
test('active.machine === self (fresh) gives raise:true, reason:active_here', () => {
  // The realistic case: the owner's own surface is a LOCAL row on the hub (confidence 'local').
  assert.deepStrictEqual(
    attentionFor({ presenceView: presenceViewFor({ instanceId: SELF_ID, confidence: 'local' }), selfInstanceId: SELF_ID }),
    { raise: true, reason: 'active_here' },
  );
  // A remote-confirmed row naming this machine is equally "here".
  assert.deepStrictEqual(
    attentionFor({ presenceView: presenceViewFor({ instanceId: SELF_ID, confidence: 'fresh' }), selfInstanceId: SELF_ID }),
    { raise: true, reason: 'active_here' },
  );
  // A phone surface on this machine counts too (activeSurfaceOf routes web/tablet/phone).
  assert.deepStrictEqual(
    attentionFor({ presenceView: presenceViewFor({ instanceId: SELF_ID, kind: 'phone', confidence: 'fresh' }), selfInstanceId: SELF_ID }),
    { raise: true, reason: 'active_here' },
  );
});

// ── The owner is active on ANOTHER machine ────────────────────────────────────────────────
test('a fresh active surface elsewhere gives raise:false, reason:active_elsewhere', () => {
  assert.deepStrictEqual(
    attentionFor({ presenceView: presenceViewFor({ instanceId: 'hub-b', confidence: 'fresh' }), selfInstanceId: SELF_ID }),
    { raise: false, reason: 'active_elsewhere' },
  );
  // A local row always names the hub itself, so an "elsewhere" row is normally 'fresh'; a non-stale
  // row naming another machine stays 'elsewhere' (never a spurious alert on THIS hub).
  assert.deepStrictEqual(
    attentionFor({ presenceView: presenceViewFor({ instanceId: 'hub-b', confidence: 'local' }), selfInstanceId: SELF_ID }),
    { raise: false, reason: 'active_elsewhere' },
  );
});

// ── No fresh surface — fall back to alerting everywhere ───────────────────────────────────
test('no fresh active surface gives raise:true, reason:no_fresh_presence', () => {
  const cases = {
    'presence not wired (null view)': null,
    'presence not wired (undefined view)': undefined,
    'presence disabled': { disabled: true, active: null, surfaces: [] },
    'no active row': { active: null, surfaces: [] },
    'active row stale': presenceViewFor({ instanceId: 'hub-b', confidence: 'stale' }),
    'active row stale on self': presenceViewFor({ instanceId: SELF_ID, confidence: 'stale' }),
    'unroutable surface kind': presenceViewFor({ instanceId: SELF_ID, kind: 'watch' }),
    'active row missing machine': { active: { surface: { kind: 'web' }, state: 'active', confidence: 'fresh' } },
    'no self identity to compare against': presenceViewFor({ instanceId: SELF_ID, confidence: 'fresh' }),
  };
  for (const [name, presenceView] of Object.entries(cases)) {
    const selfInstanceId = name === 'no self identity to compare against' ? '' : SELF_ID;
    assert.deepStrictEqual(
      attentionFor({ presenceView, selfInstanceId }),
      { raise: true, reason: 'no_fresh_presence' },
      name,
    );
  }
});

// ── Presence is advisory — a read that throws fails toward alerting ───────────────────────
test('a presence read that THROWS gives raise:true (never an exception out of the plan)', () => {
  const throwing = () => { throw new Error('presence runtime blew up'); };
  assert.deepStrictEqual(
    attentionFor({ presenceView: throwing, selfInstanceId: SELF_ID }),
    { raise: true, reason: 'no_fresh_presence' },
  );
  // A thunk is the shape the route injects; a good thunk is simply called.
  assert.deepStrictEqual(
    attentionFor({ presenceView: () => presenceViewFor({ instanceId: 'hub-b', confidence: 'fresh' }), selfInstanceId: SELF_ID }),
    { raise: false, reason: 'active_elsewhere' },
  );
  // No arguments at all is the unwired hub: today's behaviour, alert everywhere.
  assert.deepStrictEqual(attentionFor(), { raise: true, reason: 'no_fresh_presence' });
});

test('the reason vocabulary is the closed set the plan documents', () => {
  assert.deepStrictEqual(
    Object.values(ATTENTION_REASONS).sort(),
    ['active_elsewhere', 'active_here', 'no_fresh_presence'],
  );
});

// ── the route: GET /api/phone-access/plan carries `attention` ─────────────────────────────────────
/** A fake node:http response capturing the status and the JSON body `_send` writes. */
function fakeRes() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; return this; },
    end(body) { this.body = String(body == null ? '' : body); return this; },
  };
}

/** The seams lib/api/phone-access.js#_resolve() supplies, with an injected presence view. */
function routeDeps({ presenceView, machines = [] } = {}) {
  return {
    listMachines: () => ({ machines, hubNetworkSuspect: false }),
    selfIdentity: () => ({ instanceId: SELF_ID, displayName: 'Hub A' }),
    selfPort: () => 4000,
    publicUrls: () => [],
    probeMemdaHealth: async () => ({ pairable: false }),
    freshAnswer: () => null,
    httpRequest: async () => ({ status: 404, json: null }),
    now: () => NOW,
    logger: { warn() {} },
    presenceView,
  };
}

test('the plan JSON carries attention, decided from the injected presence view', async () => {
  api.configure(routeDeps({ presenceView: () => presenceViewFor({ instanceId: SELF_ID, confidence: 'fresh' }) }));
  const res = fakeRes();
  await api.handlePlan({}, res);

  assert.strictEqual(res.status, 200, 'the plan answered 200');
  const plan = JSON.parse(res.body);
  assert.strictEqual(plan.ok, true);
  // Through the real response body.
  assert.deepStrictEqual(plan.attention, { raise: true, reason: 'active_here' });
  // The rest of the plan is untouched: attention is additive.
  assert.ok(Array.isArray(plan.machines), 'machines is still present');
  assert.ok(Array.isArray(plan.pendingRequests), 'pendingRequests is still present');
});

test('the plan carries attention:no_fresh_presence when the injected presence view throws', async () => {
  api.configure(routeDeps({ presenceView: () => { throw new Error('presence blew up'); } }));
  const res = fakeRes();
  await api.handlePlan({}, res);

  assert.strictEqual(res.status, 200, 'a throwing presence read does not fail the plan');
  const plan = JSON.parse(res.body);
  assert.deepStrictEqual(plan.attention, { raise: true, reason: 'no_fresh_presence' });
});
