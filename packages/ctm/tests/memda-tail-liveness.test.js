'use strict';

// After a backend restart rebuilds the durable-row projection, a
// client's watermark/cursor can point at a row the new projection doesn't index. The server
// already had two DIFFERENT ways of saying "stale" (cursorStale/error:'cursor_stale' for
// prepend/around/newer pages, watermarkStale/error:'watermark_stale' for the append/delta page —
// see lib/session-messages-page.js getMemdaHistoryDelta), but the client only ever listened for
// the first, and the append path didn't even check that. Combined with three durable-floor guards
// that settle straight to 'loaded' on ANY regression with no retry, a legitimate post-restart
// smaller/empty page could latch the view on stale cached rows forever.
//
// Client-side functions are closure-bound inside the window.MemdaSession IIFE with no DOM test
// harness, so — following the precedent in tests/memda-conv-tail-truth.test.js and
// tests/memda-history-older-pagination.test.js — we slice the named function bodies out of the
// real source by textual bounds and instantiate them with `new Function` in a sandbox. This runs
// the ACTUAL production source, not a re-implementation.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { extractFunctionSource } = require('./helpers/source-slice');
const HistoryOperationController = require('../public/js/memda-history-operation-controller');

const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `${JSON.stringify(startMarker)} must exist`);
  const end = source.indexOf(endMarker, start + 1);
  assert.notEqual(end, -1, `${JSON.stringify(endMarker)} must follow the start marker`);
  return source.slice(start, end);
}

// Slices HISTORY_APPEND_STALE_LATCH_MS/handleHistoryAppendStale, markHistoryTailStale, and the
// three floor-retry helpers (historyFloorGeneration/scheduleHistoryFloorRetry/
// resetHistoryFloorRetry) — the self-contained bounded-retry machinery the fix added ahead of
// handleHistoryAppend. Stubs out requestHistory/refreshHistoryPresentation/ensureHistoryLifecycle
// so the test can observe exactly what the bounding logic decides to do, without needing a real
// DOM/session-state sandbox.
function buildRetrySandbox() {
  const body = sliceBetween(
    '  var HISTORY_APPEND_STALE_LATCH_MS = 30000;',
    '  function handleHistoryAppend(id, ws, msg, newerRaw, liveTurn) {'
  );
  // The floor-retry scheduler now defers through the real ownership helper before doing anything on the
  // fired timer (scheduleHistoryFloorRetry reads ws.historyOperationController at arm time and
  // calls ownsHistorySessionOwner(id, ws, controller) inside the timer). Extract those exact
  // production bytes too and run them in the same closure, given the same session-owner map
  // shape the real MemdaSession IIFE keeps (state.sessions: Map<id, {memdaState}>).
  const ownerSource = extractFunctionSource(source, 'ownsHistorySessionOwner').text;
  const state = { sessions: new Map() };
  const factory = new Function(
    'requestHistory', 'refreshHistoryPresentation', 'ensureHistoryLifecycle', 'console', 'setTimeout', 'clearTimeout', 'state',
    `${ownerSource}\n${body}\nreturn {
      handleHistoryAppendStale: handleHistoryAppendStale,
      markHistoryTailStale: markHistoryTailStale,
      historyFloorGeneration: historyFloorGeneration,
      scheduleHistoryFloorRetry: scheduleHistoryFloorRetry,
      resetHistoryFloorRetry: resetHistoryFloorRetry,
    };`
  );
  const calls = { requestHistory: [], markStale: [], timers: [] };
  const historyByWs = new Map();
  const timerRegistry = new Map();
  let nextTimerId = 1;
  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++;
    timerRegistry.set(id, { fn, delay });
    calls.timers.push({ id, delay });
    return id;
  };
  const fakeClearTimeout = (id) => { timerRegistry.delete(id); };
  const api = factory(
    (id, reason, opts) => { calls.requestHistory.push({ id, reason, opts }); },
    (id) => { calls.markStale.push(id); },
    // ensureHistoryLifecycle(id, ws): the production closure calls this positionally with both
    // args; the id is unused by this test double (only ws keys the fixture), and can't be
    // dropped from the parameter list without breaking that positional call.
    (_id, ws) => {
      if (!historyByWs.has(ws)) historyByWs.set(ws, { lastError: null, freshness: { state: 'fresh' } });
      return historyByWs.get(ws);
    },
    { debug: () => {} },
    fakeSetTimeout,
    fakeClearTimeout,
    state,
  );
  // Fixture-only session-owner wiring: attachOwner creates a REAL history operation controller on
  // ws (only if absent) and installs the {memdaState: ws} session record under the exact id, so the
  // extracted ownsHistorySessionOwner sees a legitimately-owned session. The controller schedules
  // no work until dispatch, and these floor-retry sandboxes never dispatch.
  function attachOwner(id, ws) {
    if (!ws.historyOperationController) {
      ws.historyOperationController = HistoryOperationController.createHistoryOperationController({
        sessionId: String(id),
      });
    }
    const session = { memdaState: ws };
    state.sessions.set(id, session);
    return session;
  }
  return {
    api,
    calls,
    historyByWs,
    state,
    attachOwner,
    fireTimer(id) {
      const entry = timerRegistry.get(id);
      assert.ok(entry, `timer ${id} must still be pending`);
      timerRegistry.delete(id);
      entry.fn();
    },
    pendingTimerCount() { return timerRegistry.size; },
  };
}

// ---- handleHistoryAppendStale bounding ----

test('first stale/empty append issues exactly one watermark-free refetch', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  sandbox.api.handleHistoryAppendStale(1, ws, { projection: { orderingEpoch: 7 } }, 'cursor_stale');
  assert.equal(sandbox.calls.requestHistory.length, 1);
  assert.equal(sandbox.calls.requestHistory[0].opts.force, true);
  assert.equal(sandbox.calls.requestHistory[0].opts.watermark, false);
  assert.equal(sandbox.calls.markStale.length, 0, 'no affordance shown on the first stale page');
});

test('a second stale/empty append in the SAME generation shows the affordance instead of retrying again (no storm)', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  sandbox.api.handleHistoryAppendStale(1, ws, { projection: { orderingEpoch: 7 } }, 'server_ahead');
  sandbox.api.handleHistoryAppendStale(1, ws, { projection: { orderingEpoch: 7 } }, 'server_ahead');
  assert.equal(sandbox.calls.requestHistory.length, 1, 'exactly one refetch total, no storm');
  assert.equal(sandbox.calls.markStale.length, 1, 'second stale page settles for the affordance');
});

test('a stale/empty append in a NEW generation gets its own single refetch', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  sandbox.api.handleHistoryAppendStale(1, ws, { projection: { orderingEpoch: 7 } }, 'cursor_stale');
  sandbox.api.handleHistoryAppendStale(1, ws, { projection: { orderingEpoch: 8 } }, 'cursor_stale');
  assert.equal(sandbox.calls.requestHistory.length, 2, 'a genuinely new generation is not the same failure loop');
});

test('with no generation in the reply, bounding falls back to a 30s per-session window', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  const realNow = Date.now;
  try {
    Date.now = () => 1_000_000;
    sandbox.api.handleHistoryAppendStale(1, ws, {}, 'cursor_stale');
    Date.now = () => 1_000_000 + 5_000; // well inside the 30s window
    sandbox.api.handleHistoryAppendStale(1, ws, {}, 'cursor_stale');
    assert.equal(sandbox.calls.requestHistory.length, 1, 'still inside the bound: no second refetch');
    assert.equal(sandbox.calls.markStale.length, 1);
    Date.now = () => 1_000_000 + 31_000; // outside the 30s window
    sandbox.api.handleHistoryAppendStale(1, ws, {}, 'cursor_stale');
    assert.equal(sandbox.calls.requestHistory.length, 2, 'outside the bound: a fresh single refetch is allowed');
  } finally {
    Date.now = realNow;
  }
});

// ---- Bounded floor-guard retry ----

test('first floor rejection schedules a delayed watermark-free refetch (1500ms), not a permanent settle', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  sandbox.attachOwner(1, ws);
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'durable_floor_preserved');
  assert.equal(sandbox.calls.timers.length, 1);
  assert.equal(sandbox.calls.timers[0].delay, 1500);
  assert.equal(sandbox.calls.requestHistory.length, 0, 'no refetch fires until the timer does');
  sandbox.fireTimer(sandbox.calls.timers[0].id);
  assert.equal(sandbox.calls.requestHistory.length, 1);
  assert.equal(sandbox.calls.requestHistory[0].opts.force, true);
  assert.equal(sandbox.calls.requestHistory[0].opts.watermark, false);
});

test('three rejections in the same generation escalate 1500ms -> 4500ms -> affordance (bounded, not infinite)', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  sandbox.attachOwner(1, ws);
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'open_turn_preserved');
  assert.equal(sandbox.calls.timers[0].delay, 1500);
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'open_turn_preserved');
  assert.equal(sandbox.calls.timers[1].delay, 4500);
  assert.equal(sandbox.calls.markStale.length, 0);
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'open_turn_preserved');
  assert.equal(sandbox.calls.timers.length, 2, 'the 3rd rejection does NOT schedule a 4th timer');
  assert.equal(sandbox.calls.markStale.length, 1, 'the 3rd rejection hands off to the affordance instead');
  assert.equal(sandbox.pendingTimerCount(), 0, 'no leaked pending timers after the cap is hit');
});

test('a successful page (reset) gives a later regression its own fresh 3 attempts', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  sandbox.attachOwner(1, ws);
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'completed_turn_preserved');
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'completed_turn_preserved');
  sandbox.api.resetHistoryFloorRetry(ws);
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'completed_turn_preserved');
  assert.equal(sandbox.calls.timers[2].delay, 1500, 'counter restarted at attempt 1 after reset');
});

test('watermark monotonicity is untouched — scheduleHistoryFloorRetry never mutates _durableHistoryWatermark', () => {
  const sandbox = buildRetrySandbox();
  const ws = { _durableHistoryWatermark: 42 };
  sandbox.attachOwner(1, ws);
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'durable_floor_preserved');
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'durable_floor_preserved');
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'durable_floor_preserved');
  assert.equal(ws._durableHistoryWatermark, 42);
});

// ---- The fired floor retry is bound to the session owner captured at arm time ----

test('a fired floor retry is abandoned when a DIFFERENT ws/controller is attached under the same id before the timer fires', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  sandbox.attachOwner(1, ws);
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'durable_floor_preserved');
  assert.equal(sandbox.calls.timers.length, 1, 'the floor retry is armed on the attached owner');
  const timerId = sandbox.calls.timers[0].id;
  const armedController = ws.historyOperationController;
  // The tab is replaced under the same id: a genuinely new ws with its own controller. The armed
  // timer still belongs to the OLD ws/controller pair, so the ownership check must abandon it.
  const replacementWs = {};
  const replacementSession = sandbox.attachOwner(1, replacementWs);
  const replacementController = replacementWs.historyOperationController;
  assert.notEqual(replacementController, armedController, 'the replacement is a distinct controller');
  sandbox.fireTimer(timerId);
  assert.equal(sandbox.calls.requestHistory.length, 0, 'a superseded owner never refetches');
  assert.equal(sandbox.calls.markStale.length, 0, 'and never surfaces an affordance either');
  assert.equal(sandbox.calls.timers.length, 1, 'the stale owner schedules no replacement timer');
  assert.equal(sandbox.state.sessions.get(1), replacementSession, 'the replacement session record stays installed');
  assert.equal(sandbox.state.sessions.get(1).memdaState, replacementWs, 'exact replacement owner retained');
  assert.equal(replacementWs.historyOperationController, replacementController, 'exact replacement controller retained');
});

test('a fired floor retry still refetches when only the presentation record is replaced for the same ws/controller', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  sandbox.attachOwner(1, ws);
  sandbox.api.scheduleHistoryFloorRetry(1, ws, 'durable_floor_preserved');
  assert.equal(sandbox.calls.timers.length, 1);
  const timerId = sandbox.calls.timers[0].id;
  const controller = ws.historyOperationController;
  // Only the presentation record is swapped; the ws (and therefore its controller) is unchanged,
  // so the armed timer is still the legitimate owner of this session.
  sandbox.state.sessions.set(1, { memdaState: ws });
  sandbox.fireTimer(timerId);
  assert.equal(sandbox.calls.requestHistory.length, 1, 'the same owner/controller still refetches');
  assert.equal(sandbox.calls.requestHistory[0].opts.force, true);
  assert.equal(sandbox.calls.requestHistory[0].opts.watermark, false);
  assert.equal(sandbox.calls.requestHistory[0].opts.noCache, true);
  assert.equal(sandbox.calls.markStale.length, 0, 'a delivered retry is not the stuck affordance');
  assert.equal(ws.historyOperationController, controller, 'the controller is retained across the record swap');
  assert.equal(ws._historyFloorRetryTimer, null, 'the fired slot is cleared after delivery');
});

// ---- LOAD meta-test: 50 rapid generation bumps stay bounded ----

test('LOAD: 50 rapid distinct-generation stale appends each get <=1 refetch and leave no unbounded state', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  for (let generation = 1; generation <= 50; generation++) {
    sandbox.api.handleHistoryAppendStale(1, ws, { projection: { orderingEpoch: generation } }, 'cursor_stale');
  }
  assert.equal(sandbox.calls.requestHistory.length, 50, 'each distinct generation is a genuinely new failure, one refetch each');
  assert.equal(sandbox.calls.markStale.length, 0, 'none of these were repeats within a generation');
  // Bounded per-ws state: exactly one latch object, not a growing array/map.
  assert.equal(typeof ws._historyAppendStaleLatch, 'object');
  assert.equal(Object.keys(ws._historyAppendStaleLatch).length, 2, '{epoch, at} only — no accumulation across 50 calls');
});

test('LOAD: 50 rapid SAME-generation stale appends produce exactly 1 refetch total (no storm)', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  for (let i = 0; i < 50; i++) {
    sandbox.api.handleHistoryAppendStale(1, ws, { projection: { orderingEpoch: 3 } }, 'cursor_stale');
  }
  assert.equal(sandbox.calls.requestHistory.length, 1);
  assert.equal(sandbox.calls.markStale.length, 49, 'every repeat past the first settles for the affordance, not a retry');
});

test('LOAD: 50 rapid floor-guard rejections across independent generations never exceed 3 live timers per generation', () => {
  const sandbox = buildRetrySandbox();
  const ws = {};
  sandbox.attachOwner(1, ws);
  let liveTimers = 0;
  for (let generation = 1; generation <= 50; generation++) {
    ws._historyOrderingEpoch = generation;
    sandbox.api.scheduleHistoryFloorRetry(1, ws, 'durable_floor_preserved');
    liveTimers = sandbox.pendingTimerCount();
    assert.ok(liveTimers <= 1, 'at most one pending timer per ws at any time (old one is cleared before a new one is set)');
  }
});

// ---- Server: watermark-miss -> cursorStale fold (lib/session-messages-page.js memdaReplyCursorStale) ----

const smp = require('../lib/session-messages-page');

// The fold used to be gated behind a second (CTM_CONV_TAIL_TRUTH) argument, so a
// watermark miss reached the client as a silent empty "complete" page whenever the flag read
// off. There is no longer a legacy gated path — the fold is unconditional; any second argument
// callers still pass is accepted (existing call sites) but ignored.
test('memdaReplyCursorStale folds watermarkStale/error:cursor_expired into cursorStale unconditionally', () => {
  assert.equal(smp.memdaReplyCursorStale({ watermarkStale: true, error: 'cursor_expired' }), true);
  assert.equal(smp.memdaReplyCursorStale({ cursorStale: true, error: 'cursor_stale' }), true);
  assert.equal(smp.memdaReplyCursorStale({ cursorStale: true, error: 'cursor_stale' }, false), true,
    'cursor_stale is always honored regardless of any second argument');
  assert.equal(smp.memdaReplyCursorStale({ watermarkStale: true }, false), true,
    'no more gated lane — watermarkStale is always folded in');
  assert.equal(smp.memdaReplyCursorStale({ error: 'cursor_expired' }), true);
  assert.equal(smp.memdaReplyCursorStale({ watermarkStale: false, cursorStale: false }), false);
  assert.equal(smp.memdaReplyCursorStale(null), false);
});

// ---- Server: getMemdaHistoryDelta watermark-miss really does set watermarkStale (real-schema DB) ----
// This is the exact defect behind the stale-append bug: a watermark row that no longer resolves in the
// current projection returns an EMPTY page. Before the fix, that empty page's watermarkStale flag was
// silently dropped on the floor by server.js's cursorStale mapping (see git history of this change).

// getMemdaHistoryDelta is v2-only now (the legacy
// session_message_rows anchor lookup it used to try first is gone) — build a real v2
// store via ensureConversationStoreV2/commitConversationBatchV2 instead of a hand-rolled
// legacy schema. 'row-0'/'row-1' are the items' stable_key (their v2 identity), taking
// the place of the old message_uuid values so the watermark values below are unchanged.
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const {
  ensureConversationStoreV2,
  commitConversationBatchV2,
} = require('../lib/conversation-store-v2');

function buildDeltaTestDb() {
  const Database = loadSqliteDriver({ source: 'tail-liveness-test' });
  const db = new Database(':memory:');
  ensureConversationStoreV2(db);
  const sid = 'tail-delta-sid';
  commitConversationBatchV2(db, {
    items: [
      {
        stableKey: 'row-0', sessionId: sid, turnId: 'row-0', kind: 'user_prompt',
        provenance: 'human', text: 'first', provider: 'memda', model: null,
        createdAtMs: 1_723_507_200_000, positionKey: '000001',
      },
      {
        stableKey: 'row-1', sessionId: sid, turnId: 'row-0', kind: 'assistant_final',
        provenance: '', text: 'reply', provider: 'memda', model: null,
        createdAtMs: 1_723_507_201_000, positionKey: '000002',
      },
    ],
    cursor: {
      sourceId: 'memda:tail-delta-test', provider: 'memda', sourceFingerprint: 'fp-tail',
      byteOffset: 1, sourceSize: 1000, parserVersion: 1,
    },
    nowMs: 1_723_507_200_000,
  });
  return { db, sid };
}

// A differing projectionEpoch alone is no longer a refusal — the delta lane
// resolves the anchor first and only refuses on projection_invalid/anchor_missing/
// ordering_changed. A watermark row that genuinely does not resolve is the real anchor_missing
// case this test now pins.
test('server: a watermark that no longer resolves sets watermarkStale/error cursor_expired on an empty page', () => {
  const { db, sid } = buildDeltaTestDb();
  try {
    const result = smp.getMemdaHistoryDelta(db, { sessionId: sid, after: 'missing-row', projectionEpoch: 1, limit: 60 });
    assert.equal(result.watermarkStale, true);
    assert.equal(result.error, 'cursor_expired');
    assert.equal(result.expiredReason, 'anchor_missing');
    assert.deepEqual(result.messages, []);
    assert.equal(smp.memdaReplyCursorStale(result), true, 'and the fold now surfaces it as cursorStale to the client');
  } finally {
    db.close();
  }
});

test('server: a differing projectionEpoch alone is served, not refused — epochAdvanced tells the caller', () => {
  const { db, sid } = buildDeltaTestDb();
  try {
    // v2's projection epoch is always 0 (no manifest/generation concept left to resolve) —
    // the client sends a stale remembered epoch (99), which still counts as "advanced".
    const result = smp.getMemdaHistoryDelta(db, { sessionId: sid, after: 'row-0', projectionEpoch: 99, limit: 60 });
    assert.equal(result.watermarkStale, false);
    assert.equal(result.mode, 'append');
    assert.equal(result.epochAdvanced, true);
    assert.deepEqual(result.messages.map((m) => m.historyRowUuid), ['row-1']);
  } finally {
    db.close();
  }
});

test('server: a healthy watermark append is untouched (watermarkStale stays false, real rows delivered)', () => {
  const { db, sid } = buildDeltaTestDb();
  try {
    const result = smp.getMemdaHistoryDelta(db, { sessionId: sid, after: 'row-0', projectionEpoch: 1, limit: 60 });
    assert.equal(result.watermarkStale, false);
    assert.deepEqual(result.messages.map((m) => m.historyRowUuid), ['row-1']);
    assert.equal(smp.memdaReplyCursorStale(result, true), false);
  } finally {
    db.close();
  }
});

// ---- Server: messageUuid extraction from session_message_rows.order_key (a carried-over finding) ----
// Fixture shapes (the columns a task-manager.db row carries):
//   conversation_source_manifest.semantic_message_key = 'user:provider:umsg-a1b2c3d4-1111-4222-8333-444455556666|...'
//   conversation_source_manifest.row_uuid              = a session_message_rows.message_uuid (sha256 hash) for the
//     same role='user' row.
//   session_message_rows.order_key (same row)          =
//     '0:2026-01-01T00:00:00.000Z:000000:0000000000000001:ctm-jsonl:provider:umsg-a1b2c3d4-1111-4222-8333-444455556666'
// session_message_rows has NO semantic_message_key column at all — only order_key, which carries
// the identical `...:provider:umsg-<uuid4>` tail. That's what the extraction reads from (the documented
// fallback path), since the primary path doesn't exist in this table.

test('messageUuid: a user row with an observed order_key tail yields messageUuid', () => {
  const row = {
    role: 'user',
    text: 'hi',
    timestamp: '2026-01-01T00:00:00.000Z',
    message_uuid: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    order_key: '0:2026-01-01T00:00:00.000Z:000000:0000000000000001:ctm-jsonl:provider:umsg-a1b2c3d4-1111-4222-8333-444455556666',
  };
  const out = smp.messageRowToObject(row, { includeRowMetadata: true });
  assert.equal(out.messageUuid, 'umsg-a1b2c3d4-1111-4222-8333-444455556666');
  assert.equal(out.historyRowUuid, row.message_uuid, 'the content-hash identity is untouched');
});

test('messageUuid: a non-user (assistant) row never gets a messageUuid, even with a matching-shaped order_key', () => {
  const row = {
    role: 'assistant',
    text: 'reply',
    timestamp: '2026-01-01T00:00:01.000Z',
    message_uuid: 'assistant-hash',
    order_key: '0:2026-01-01T00:00:01.000Z:000000:0000000000000002:ctm-jsonl:provider:umsg-11111111-1111-1111-1111-111111111111',
  };
  const out = smp.messageRowToObject(row, { includeRowMetadata: true });
  assert.equal(out.messageUuid, undefined);
});

test('messageUuid: a user row without the umsg tail (legacy import) yields no messageUuid', () => {
  const row = {
    role: 'user',
    text: 'legacy row',
    timestamp: '2026-01-01T00:00:00.000Z',
    message_uuid: 'legacy-hash',
    order_key: '0:2026-01-01T00:00:00.000Z:000000:0000000000000001:ctm-jsonl',
  };
  const out = smp.messageRowToObject(row, { includeRowMetadata: true });
  assert.equal(out.messageUuid, undefined);
});

// getMemdaHistoryWindow (the legacy session_message_rows window
// reader this end-to-end case exercised) is retired along with the table it read. The
// CTM_CONV_TAIL_TRUTH messageUuid tail-extraction this proved end-to-end was ONLY ever
// wired into messageRowToObject's legacy row shape (_v2RowToMessage/_v2HistoryMessage
// never call it) — v2 messages carry no messageUuid field today. That gap is out of
// this change's scope and is left as-is here rather than silently dropped.

// ---- Flag-off: CTM_CONV_TAIL_TRUTH='0' reproduces old behavior (module reload required — the
// flag is a module-load-time const) ----

test('messageUuid: under CTM_CONV_TAIL_TRUTH=0, no messageUuid is ever attached (old behavior)', () => {
  const modPath = require.resolve('../lib/session-messages-page');
  delete require.cache[modPath];
  const prev = process.env.CTM_CONV_TAIL_TRUTH;
  process.env.CTM_CONV_TAIL_TRUTH = '0';
  try {
    const smpFlagOff = require('../lib/session-messages-page');
    const row = {
      role: 'user',
      text: 'hi',
      timestamp: '2026-01-01T00:00:00.000Z',
      message_uuid: 'hash',
      order_key: '0:2026-01-01T00:00:00.000Z:000000:0000000000000001:ctm-jsonl:provider:umsg-a1b2c3d4-1111-4222-8333-444455556666',
    };
    const out = smpFlagOff.messageRowToObject(row, { includeRowMetadata: true });
    assert.equal(out.messageUuid, undefined, 'flag off: old behavior, no messageUuid field at all');
    // CTM_CONV_TAIL_TRUTH gated messageUuid attachment only — memdaReplyCursorStale's
    // fold is unconditional regardless of this flag (there is no more gated lane for it).
    assert.equal(smpFlagOff.memdaReplyCursorStale({ watermarkStale: true }, false), true);
  } finally {
    if (prev === undefined) delete process.env.CTM_CONV_TAIL_TRUTH;
    else process.env.CTM_CONV_TAIL_TRUTH = prev;
    delete require.cache[modPath];
    require('../lib/session-messages-page'); // restore the default-on module for any later test file reuse
  }
});
