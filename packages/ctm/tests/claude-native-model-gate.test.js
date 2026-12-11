// @test-inputs: ../lib/session-create/claude-native-model-gate.js
'use strict';

// A Claude LEAD relaunch whose DURABLE record names a ROUTE-ONLY model — one only a provider route can
// serve — must not be spawned as a plain native `claude --resume`: neither Claude nor Codex gets a
// `--model` from lib/create/resolve-launch-params.js, so the CLI resumes that wire model against
// api.anthropic.com and answers "There's an issue with the selected model …" on every turn.
//
// Tier: unit, and ONLY the decision. An injected fake dbModule (the two rows are fixtures), no port, no
// PTY, no process.env write — the module under test requires nothing but the model vocabulary, so this
// file stays off the db.js closure (the test-reach ratchet). The LAUNCH contract of the same decision —
// the recovered route reaching the spawn as `ANTHROPIC_BASE_URL` + `--model <wireModel>`, and a refusal
// spawning NOTHING — is pinned by tests-integration/claude-native-model-gate-launch.test.js, which drives
// the REAL `prepareProviderSession` with the recovered target.

const assert = require('node:assert/strict');
const test = require('node:test');

const gate = require('../lib/session-create/claude-native-model-gate');

// Invented fixtures only: a route id, a wire model that no Anthropic catalog serves, and a session id
// that is obviously synthetic (a low-entropy UUID-shaped value).
const SESSION_ID = '00000000-0000-4000-8000-000000000001';
const ROUTE_ID = 'route-fixture-modal';
const WIRE_MODEL = 'fixture-v9-flash';
const NATIVE_MODEL = 'claude-opus-9-9';

// `session_subagent_pick_launch` projects its columns snake_case (lib/storage/delegate-pref-mirror-store).
function routedPickRow(overrides = {}) {
  return { ctm_session_id: SESSION_ID, agent: 'claude', kind: 'routed', model: WIRE_MODEL,
    source: 'default', origin: 'memda', reason: '', route_id: ROUTE_ID, ...overrides };
}

// A stateful two-row fake: writes are visible to the next read, exactly like the durable store.
function fakeDb({ leadRoute = null, pick = null } = {}) {
  const state = { row: leadRoute, writes: [] };
  return {
    writes: state.writes,
    getSessionLeadRoute: (id) => (id === SESSION_ID ? state.row : null),
    setSessionLeadRoute: (row) => {
      state.writes.push(row);
      state.row = { route_id: row.routeId, model: row.model, context_window: row.contextWindow ?? null };
      return state.row;
    },
    delegatePrefMirror: { getLaunch: (id) => (id === SESSION_ID ? pick : null) },
  };
}

function recorder() {
  const diagnostics = [];
  const blocked = [];
  const sent = [];
  return {
    diagnostics, blocked, sent,
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail }),
    markSessionResumeBlocked: (id, verdict, site) => blocked.push({ id, verdict, site }),
    ws: { id: 'ws-fixture' },
    wsSend: (_ws, payload) => sent.push(JSON.parse(payload)),
  };
}

test('AC-a: a route-only model with a routed pick row re-applies the route (the row is written; the caller runs its routed branch)', async () => {
  const db = fakeDb({ leadRoute: null, pick: routedPickRow() });
  const r = recorder();

  const gated = await gate.gateNativeClaudeLaunch({
    sessionId: SESSION_ID, model: WIRE_MODEL, dbModule: db,
    recordSessionDiagnostic: r.recordSessionDiagnostic, markSessionResumeBlocked: r.markSessionResumeBlocked,
    ws: r.ws, wsSend: r.wsSend,
  });

  // The caller's routed branch is the one taken: `target` set, no refusal, no native spawn. THE SPAWN
  // ENV that target produces is asserted end-to-end in the integration tier.
  assert.deepEqual(gated, { target: { routeId: ROUTE_ID, model: WIRE_MODEL, contextWindow: null } });
  assert.deepEqual(r.blocked, [], 'a recovered route is never a refusal');
  // writeLeadRoute: the row the NEXT relaunch reads is the pick's own route.
  assert.deepEqual(db.writes, [{ ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE_ID,
    model: WIRE_MODEL, display: WIRE_MODEL, contextWindow: null }]);
  assert.deepEqual(db.getSessionLeadRoute(SESSION_ID), { route_id: ROUTE_ID, model: WIRE_MODEL, context_window: null });
  assert.deepEqual(r.diagnostics, [{ id: SESSION_ID, event: 'lead-route-recovered-from-pick',
    detail: { route_id: ROUTE_ID, model: WIRE_MODEL } }]);
});

test('AC-a2: an existing lead-route row wins byte-for-byte (no second writer, no pick read)', async () => {
  const existing = { route_id: ROUTE_ID, model: WIRE_MODEL, context_window: 131072 };
  const db = fakeDb({ leadRoute: existing, pick: routedPickRow({ route_id: '', model: '' }) });
  const gated = await gate.gateNativeClaudeLaunch({ sessionId: SESSION_ID, model: WIRE_MODEL, dbModule: db });
  assert.deepEqual(gated, { target: { routeId: ROUTE_ID, model: WIRE_MODEL, contextWindow: 131072 } });
  assert.deepEqual(db.writes, [], 'a stored row is never rewritten on a relaunch');
});

test('AC-b: a natively servable model keeps its native launch — no route row, no proxy env', async () => {
  for (const model of [NATIVE_MODEL, 'opus', 'OPUS', `${NATIVE_MODEL}[1m]`, '']) {
    const db = fakeDb({ leadRoute: null, pick: routedPickRow() });
    const gated = await gate.gateNativeClaudeLaunch({ sessionId: SESSION_ID, model, dbModule: db });
    assert.deepEqual(gated, { native: true }, `${model} runs natively`);
    assert.deepEqual(db.writes, [], `${model} writes no route row`);
  }
});

test('AC-c: a proven routed lead whose route is unrecoverable is refused with the typed code, never spawned natively', async () => {
  const cases = [
    ['a routed pick row naming this lead with no route id', routedPickRow({ route_id: '' }), 'no_pick_route'],
    ['a routed pick row naming this lead with an over-long route id', routedPickRow({ route_id: 'r'.repeat(gate.MAX_ROUTE_FIELD_LENGTH + 1) }), 'no_pick_route'],
  ];
  for (const [label, pick, reason] of cases) {
    const db = fakeDb({ leadRoute: null, pick });
    const r = recorder();
    const gated = await gate.gateNativeClaudeLaunch({
      sessionId: SESSION_ID, model: WIRE_MODEL, dbModule: db,
      recordSessionDiagnostic: r.recordSessionDiagnostic, markSessionResumeBlocked: r.markSessionResumeBlocked,
      ws: r.ws, wsSend: r.wsSend,
    });
    assert.deepEqual(gated, { refused: true }, label);
    assert.equal(r.blocked.length, 1, label);
    assert.equal(r.blocked[0].verdict.code, gate.CLAUDE_MODEL_UNSERVABLE, label);
    assert.equal(r.blocked[0].verdict.model, WIRE_MODEL, label);
    assert.match(r.blocked[0].verdict.message, new RegExp(SESSION_ID), 'the refusal names the session');
    assert.match(r.blocked[0].verdict.message, new RegExp(WIRE_MODEL), 'the refusal names the model');
    assert.deepEqual(r.sent, [{ type: 'error', code: gate.CLAUDE_MODEL_UNSERVABLE, message: r.blocked[0].verdict.message }], label);
    assert.deepEqual(r.diagnostics, [{ id: SESSION_ID, event: 'claude-model-unservable',
      detail: { model: WIRE_MODEL, reason } }], label);
    assert.deepEqual(db.writes, [], label);
  }
});

test('AC-c3: with NO proof this lead ever rode a route, the native launch is left byte-for-byte alone', async () => {
  // Each of these is the "native Claude lead + routed SUBAGENT pick" shape (or no pick at all): the
  // pick names a CHILD model, so it says nothing about the lead's own route and must not hijack it.
  const cases = [
    ['no pick row at all', null],
    ['a native pick row', routedPickRow({ kind: 'native' })],
    ['a routed pick row naming a CHILD model', routedPickRow({ model: 'fixture-child-model' })],
    ['a routed pick row naming no model', routedPickRow({ model: '' })],
  ];
  for (const [label, pick] of cases) {
    const db = fakeDb({ leadRoute: null, pick });
    const r = recorder();
    const gated = await gate.gateNativeClaudeLaunch({
      sessionId: SESSION_ID, model: WIRE_MODEL, dbModule: db,
      recordSessionDiagnostic: r.recordSessionDiagnostic, markSessionResumeBlocked: r.markSessionResumeBlocked,
      ws: r.ws, wsSend: r.wsSend,
    });
    assert.deepEqual(gated, { native: true }, `${label}: launched natively`);
    assert.deepEqual(r.blocked, [], `${label}: never a refusal`);
    assert.deepEqual(r.sent, [], label);
    assert.deepEqual(db.writes, [], label);
    assert.equal(r.diagnostics.length, 1, label);
    assert.equal(r.diagnostics[0].event, 'claude-model-unservable-unproven', `${label}: logged, not blocking`);
    assert.equal(r.diagnostics[0].detail.model, WIRE_MODEL);
  }
});

test('AC-c2: a failed route write is a refusal (a live lead is never claimed without one)', async () => {
  const db = fakeDb({ leadRoute: null, pick: routedPickRow() });
  db.setSessionLeadRoute = () => null;
  const r = recorder();
  const gated = await gate.gateNativeClaudeLaunch({
    sessionId: SESSION_ID, model: WIRE_MODEL, dbModule: db,
    recordSessionDiagnostic: r.recordSessionDiagnostic, markSessionResumeBlocked: r.markSessionResumeBlocked,
  });
  assert.deepEqual(gated, { refused: true });
  assert.equal(r.blocked[0].verdict.code, gate.CLAUDE_MODEL_UNSERVABLE);
  assert.equal(r.diagnostics[0].detail.reason, 'route_write_failed');
});

test('the classifier: only Anthropic\'s own vocabulary is natively servable', () => {
  assert.deepEqual(gate.classifyNativeClaudeModel({ model: ' deepseek-v4p1-flash ' }), { native: false, model: 'deepseek-v4p1-flash' });
  assert.equal(gate.classifyNativeClaudeModel({ model: 'claude-opus-9-9' }).native, true);
  assert.equal(gate.classifyNativeClaudeModel({ model: 'haiku' }).native, true);
  assert.equal(gate.classifyNativeClaudeModel({ model: null }).native, true, 'no recorded model = the CLI default, which is native');
  assert.equal(gate.classifyNativeClaudeModel({}).model, '');
});
