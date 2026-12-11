'use strict';
// Pre-warm the runtime-work registry OUTSIDE the
// WS /ws/message request zone for the three call sites that read memda runtime-work state
// synchronously inside it — 'attach' (handleAttach), 'view' (handleView -> _viewGainId
// replacement for the retired 'subscribe'), and 'memda-history-request'
// (handleMemdaHistoryRequest) — via runtimeWorkRegistry.snapshot/summary(id, {hydrate: true})
// (the default). RuntimeWorkRegistry._sessionMap (lib/runtime-work-registry.js, out of scope here)
// lazily hydrates ONCE per session from a synchronous main-DB `.all()`; when that first hydrate
// landed inside runInRequestZone({method:'WS', pathname:'/ws/message'}), the request-zone guard
// threw and the log line "[runtime-work] hydrate failed: Main DB all is forbidden in request
// zone: WS /ws/message" fired — the tab got the fallback/empty work-state instead of the real one.
//
// 'subscribe' has no
// sender any more (the view contract retired it) -- 'view' does the exact same synchronous
// _runtimeWorkSnapshotForSession(id) read for a memda session, from _viewGainId, so it replaces
// 'subscribe' in the prewarm set. Unlike 'attach'/'memda-history-request', a 'view' message
// carries no msg.id -- it declares a set via msg.ids/msg.activeId -- so the gate targets
// msg.activeId (the newly-focused session, the one whose work-state the user sees first).
//
// server.js has no module.exports (monolithic entry point; `grep -c module.exports server.js` is
// 0), so per this repo's established test convention (tests/coop-scheduler-wiring.test.js mirrors
// a CONTRACT rather than requiring server.js) this file mirrors the exact pure gating function
// added next to _wsMessageHandler (~line 30295):
//   _runtimeWorkPrewarmTarget(msg, { isMemdaSession, isRuntimeWorkWarm })
// which decides WHICH sessionId (if any) to pre-hydrate before the request zone is entered. It is
// intentionally pure (explicit injected predicates, no closures over `sessions` /
// `runtimeWorkRegistry`) so it can be copied verbatim here — a divergence would be caught by
// hand-diffing against server.js on review.
//
// WHAT THIS DOES vs DOES NOT PROVE (see also the report handed back with this change):
//   - DOES prove: the gating logic only targets the 3 known WS message types, only for a memda
//     session, and skips a session already warm — the exact conditions under which the real fix
//     avoids the previously-observed guard violation.
//   - Does NOT prove: that the real `runtimeWorkRegistry.snapshot(id, {hydrate:true})` call, when
//     it actually runs, never itself throws CTM_MAIN_DB_REQUEST_FORBIDDEN — that would require
//     either a live dev instance (out of scope for a "pure-function/in-memory sqlite" unit test
//     per the house rules) or reaching into lib/runtime-work-registry.js + lib/main-db-census.js
//     internals, both out of this task's edit/test scope (owned elsewhere). The existing
//     tests/request-zone-conformance.test.js (not modified here) spawns a real server.js
//     subprocess and would be the right place to add a live 'attach'/'view' assertion if the
//     owning agent wants full E2E coverage of this exact log line's disappearance.
//   - Does NOT prove: coverage for a 'view' message's other gained ids (background sessions
//     declared visible alongside the focused one) -- only msg.activeId is prewarmed, matching
//     the single-id shape this gate already had for 'attach'/'memda-history-request'. A
//     background gained id that has never hydrated can still hit the same guard violation this
//     change does not claim to close for that narrower case.
const { test } = require('node:test');
const assert = require('node:assert');

const RUNTIME_WORK_WS_PREWARM_TYPES = new Set(['attach', 'view', 'memda-history-request']);

function _runtimeWorkPrewarmTarget(msg, { isMemdaSession, isRuntimeWorkWarm } = {}) {
  if (!msg || !RUNTIME_WORK_WS_PREWARM_TYPES.has(msg.type)) return null;
  const sessionId = String(msg.id || (msg.type === 'view' ? msg.activeId : '') || '').trim();
  if (!sessionId) return null;
  if (typeof isRuntimeWorkWarm === 'function' && isRuntimeWorkWarm(sessionId)) return null;
  if (typeof isMemdaSession === 'function' && !isMemdaSession(sessionId)) return null;
  return sessionId;
}

function fakeDeps({ memdaSessions = new Set(), warmSessions = new Set() } = {}) {
  return {
    isMemdaSession: (id) => memdaSessions.has(id),
    isRuntimeWorkWarm: (id) => warmSessions.has(id),
  };
}

for (const type of ['attach', 'memda-history-request']) {
  test(`targets a cold memda session for msg.type=${type}`, () => {
    const deps = fakeDeps({ memdaSessions: new Set(['sess-1']) });
    assert.strictEqual(_runtimeWorkPrewarmTarget({ type, id: 'sess-1' }, deps), 'sess-1');
  });
}

test('targets a cold memda session for msg.type=view via msg.activeId (view carries no msg.id)', () => {
  const deps = fakeDeps({ memdaSessions: new Set(['sess-1']) });
  assert.strictEqual(_runtimeWorkPrewarmTarget({ type: 'view', ids: ['sess-1'], activeId: 'sess-1' }, deps), 'sess-1');
});

test('ignores a view message with no activeId', () => {
  const deps = fakeDeps({ memdaSessions: new Set(['sess-1']) });
  assert.strictEqual(_runtimeWorkPrewarmTarget({ type: 'view', ids: ['sess-1'], activeId: '' }, deps), null);
});

test('ignores message types that never read runtime-work state', () => {
  const deps = fakeDeps({ memdaSessions: new Set(['sess-1']) });
  for (const type of ['ping', 'input', 'resize', 'create', 'detach', 'client-visibility', 'subscribe']) {
    assert.strictEqual(_runtimeWorkPrewarmTarget({ type, id: 'sess-1' }, deps), null, `type=${type} must not be targeted`);
  }
});

test('skips a non-memda (pty) session — those never call runtimeWorkRegistry hydrate', () => {
  const deps = fakeDeps({ memdaSessions: new Set() }); // sess-1 is NOT memda
  assert.strictEqual(_runtimeWorkPrewarmTarget({ type: 'attach', id: 'sess-1' }, deps), null);
});

test('skips a session already warm in the registry cache (no-op on the hot path after the first hit)', () => {
  const deps = fakeDeps({ memdaSessions: new Set(['sess-1']), warmSessions: new Set(['sess-1']) });
  assert.strictEqual(_runtimeWorkPrewarmTarget({ type: 'attach', id: 'sess-1' }, deps), null);
});

test('skips a missing/empty session id', () => {
  const deps = fakeDeps({ memdaSessions: new Set(['sess-1']) });
  assert.strictEqual(_runtimeWorkPrewarmTarget({ type: 'attach', id: '' }, deps), null);
  assert.strictEqual(_runtimeWorkPrewarmTarget({ type: 'attach' }, deps), null);
  assert.strictEqual(_runtimeWorkPrewarmTarget(null, deps), null);
});

test('trims the session id the same way the WS message path does', () => {
  const deps = fakeDeps({ memdaSessions: new Set(['sess-1']) });
  assert.strictEqual(_runtimeWorkPrewarmTarget({ type: 'attach', id: '  sess-1  ' }, deps), 'sess-1');
});

test('works with no predicates supplied (defensive default: never filters out a candidate)', () => {
  assert.strictEqual(_runtimeWorkPrewarmTarget({ type: 'attach', id: 'sess-1' }), 'sess-1');
});
