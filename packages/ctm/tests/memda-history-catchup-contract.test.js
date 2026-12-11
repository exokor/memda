'use strict';

// A Memda history window that is merely
// LAGGING behind its source cursor is not a miss. Before this change, the fresh lane
// (_memdaRowHistoryForCtmId) treated ANY measured lag on a v2 window as a
// 'freshness_gate' miss, forcing every request through the stale lane: a SECOND
// off-thread read of the same rows, an unconditional _scheduleMemdaSessionRowsCatchUp
// import, and a 'memda-history-degraded' diagnostic -- even though the rows served
// were complete up to the last import and nothing was actually missing. This contract
// test drives the real _sendMemdaSessionHistory / _memdaRowHistoryForCtmId /
// _memdaSessionRowsFreshness bodies (extracted verbatim from server.js and run in a vm
// sandbox, same pattern as tests/main-thread-freshness-regression.test.js) with stubs
// only at the I/O boundary (_offthreadRead, rowCursorRegistry, recordSessionDiagnostic,
// _scheduleMemdaSessionRowsCatchUp) so the real catchUpKind/lag-branch logic is exercised.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { catchUpKind, isRenderableMemdaHistoryWindow, shouldCatchUpMemdaHistoryWindow } = require('../lib/memda-history-hydration');
const { projectionLagFromCursor } = require('../lib/memda-projection-lag');
const { createHistoryLaneBudget, classifyReadPoolMiss } = require('../lib/memda-history-request-contract');
const { memdaConversationCacheFreshness } = require('../lib/memda-session-cache');

const rootDir = path.join(__dirname, '..');
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + fs.readFileSync(path.join(rootDir, 'lib', 'memda-history-serve.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/").replace(/require\('\.\.\/public\//g, "require('./public/") /* shard S8: moved Memda history serve cluster */ + '\n' + fs.readFileSync(path.join(rootDir, 'lib', 'memda-row-history.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/") /* shard S16: moved Memda row-history cluster */;

function sandboxRequire(id) {
  if (id.startsWith('.')) return require(path.join(rootDir, id));
  return require(id);
}

// Builds one harness instance: extracts _sendMemdaSessionHistory, _memdaRowHistoryForCtmId,
// _memdaSessionRowsFreshness, and the new episode helpers (_noteMemdaHistoryCatchUp,
// _resetMemdaHistoryCatchUpEpisode) verbatim from server.js and runs them together in one vm
// context so the module-level episode map is shared across calls (the note/reset helpers must share it).
function createHarness({ cursor = null, now = () => Date.now(), errorSink, realPayload = false } = {}) {
  const offthreadReadCalls = [];
  const scheduleCatchUpCalls = [];
  const diagnosticCalls = [];
  const payloadExtraCalls = [];
  const errorCalls = [];
  const wireFrames = [];
  const source = {
    ctmSessionId: 'ctm-catchup-1',
    agentSessionId: 'memda-agent-catchup-1',
    jsonlPath: '/private/memda-catchup.jsonl',
  };

  const projectionReadResultCalls = [];
  const fnSources = [
    extractFunctionSource(serverSource, '_sendMemdaSessionHistory').text,
    extractFunctionSource(serverSource, '_memdaRowHistoryForCtmId').text,
    extractFunctionSource(serverSource, '_memdaSessionRowsFreshness').text,
    extractFunctionSource(serverSource, '_memdaOpenTurnActivityForNewestPage').text,
    extractFunctionSource(serverSource, '_fetchMemdaHistoryMetaOffThread').text,
    extractFunctionSource(serverSource, '_noteMemdaHistoryCatchUp').text,
    extractFunctionSource(serverSource, '_resetMemdaHistoryCatchUpEpisode').text,
    extractFunctionSource(serverSource, '_noteMemdaHistoryCursorExpired').text,
    extractFunctionSource(serverSource, '_sweepMemdaHistoryCatchUpEpisodes').text,
    // Wire-level tests need the REAL _memdaHistoryPayload -- the stub
    // below only recorded the `extra` argument it was called with, which is exactly what let
    // the earlier suite pass, while the whitelist inside memdaHistoryPageFields silently dropped
    // expiredReason/resume/epochAdvanced from the actual JSON.stringify'd frame.
    realPayload ? extractFunctionSource(serverSource, '_memdaHistoryPayload').text : '',
  ].filter(Boolean).join('\n');

  const sandbox = {
    // real, under-test logic (no stub)
    catchUpKind,
    isRenderableMemdaHistoryWindow,
    shouldCatchUpMemdaHistoryWindow,
    projectionLagFromCursor,
    createHistoryLaneBudget,
    classifyReadPoolMiss,
    memdaConversationCacheFreshness,
    // the shared episode map -- the point of sharing it is that it persists across calls
    _memdaHistoryCatchUpEpisodes: new Map(),
    _memdaHistoryCursorExpiredDiagnosticAt: new Map(),
    // I/O boundary stubs
    _offthreadRead: async ({ op, payload, onSuccess, onFail }) => {
      offthreadReadCalls.push({ op, payload });
      if (op === 'getSessionRowMetadata') {
        const metaFixture = sandbox.__fixtureMeta;
        if (metaFixture && metaFixture.__miss) {
          return onFail(Object.assign(new Error('stub meta miss'), { code: metaFixture.__missCode }));
        }
        return onSuccess(metaFixture ? { ...metaFixture } : metaFixture);
      }
      if (op !== 'getMemdaHistoryWindow') throw new Error(`unexpected offthread op ${op}`);
      const fixture = sandbox.__fixtureWindow;
      if (fixture && fixture.__miss) return onFail(Object.assign(new Error('stub miss'), { code: fixture.__missCode }));
      // A real off-thread read deserializes a fresh object per call; the fixture must not be
      // mutated in place across reads (the module sets catchingUp/.lag on the returned window), or a
      // later read would misread its own previous mutation as an already-partial window.
      const window = fixture ? { ...fixture } : fixture;
      return onSuccess(window);
    },
    rowCursorRegistry: { get: (id) => (cursor && (id === source.ctmSessionId || id === source.agentSessionId) ? cursor : null) },
    recordSessionDiagnostic: (id, kind, data) => diagnosticCalls.push({ id, kind, data }),
    _scheduleMemdaSessionRowsCatchUp: (src, reason) => { scheduleCatchUpCalls.push({ source: src, reason }); return true; },
    _resolveMemdaHistorySourceOffThread: async () => source,
    // Capture the JSON STRING _sendMemdaSessionHistory actually hands to
    // _sendMemdaHistoryReply -- that second argument is already `JSON.stringify(...)`'s output
    // (the exact bytes ws.send would transmit), so no real _sendMemdaHistoryReply/_wsSend
    // extraction is needed to get a wire-level assertion.
    _sendMemdaHistoryReply: (ws, payload) => { wireFrames.push(payload); return true; },
    _sendMemdaHistoryErrorFrame: () => {},
    _memdaHistoryCorrelationFields: () => ({}),
    // Minimal real-shape stubs for _memdaHistoryPayload's few non-extracted collaborators, used
    // only when realPayload:true. None of them affect the fields under test here (cursorStale,
    // expiredReason, resume, epochAdvanced, readiness, result) -- those all come from the REAL
    // memdaHistoryPageFields/conversationLifecycleEnvelope calls inside the extracted function.
    _resolveMemdaHistorySource: (sessionOrId) => (
      typeof sessionOrId === 'object' && sessionOrId ? sessionOrId : { ctmSessionId: String(sessionOrId || '') }
    ),
    // _memdaRowHistoryForCtmId's extracted source now references
    // _loadMemdaHistoryOffThread as a free variable, passed into detectMemdaProjectionEmptyMiss
    // only on the allowStale/stale-lane call -- stub it so the reference resolves.
    _loadMemdaHistoryOffThread: async () => null,
    _memdaHistoryForSessionUi: (history) => (Array.isArray(history) ? history : []),
    publicHistoryMessage: (message) => message,
    _publicTimelineIdentity: (identity) => identity,
    _resolveSessionTimelineIdentity: () => null,
    CTM_CONV_ORDER_AUTHORITY_ENABLED: false,
    _memdaHistoryPayload: realPayload ? undefined : (session, messages, options, extra) => {
      payloadExtraCalls.push(extra);
      return { messages, extra };
    },
    _perfTracker: { runSyncProbed: (_name, fn) => fn() },
    _memdaPromptEntriesForSessionUi: () => [],
    _memdaHistoryForReview: (rows) => (Array.isArray(rows) ? rows : []),
    _scheduleMemdaProjectionRepair: () => {},
    _reportMemdaFreshnessReadKeyMismatch: () => {},
    _noteMemdaHistoryReadMiss: () => {},
    // The inline repair manifest / forced structural rebuild live here -- a
    // structured-projection window must still invoke it (production behaviour preserved), a v2
    // window never did and still doesn't.
    _handleMemdaProjectionReadResult: async (sessionId, window) => {
      projectionReadResultCalls.push({ sessionId, window });
    },
    errorSink: errorSink || { report: () => {} },
    dbModule: { getDbPath: () => '/tmp/ctm-catchup-test.db' },
    _memdaHistoryMigrationRuntime: undefined,
    CTM_SESSION_ROWS_ENABLED: true,
    CTM_CONV_TAIL_TRUTH: true,
    MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES: 500,
    _memdaHistoryWindowBreaker: null,
    _memdaHistoryMetaBreaker: null,
    // Production (handleMemdaHistoryRequest, server.js) calls _sendMemdaSessionHistory with a
    // bare session id STRING (session?.id || id), never the session object -- the function's own
    // early `typeof session === 'object'` branches exist for exactly that reason. turnOpen must
    // be resolved by looking the live session up in this map, not by reading .abortController
    // off whatever `session` happens to be.
    sessions: new Map(),
    require: sandboxRequire,
    console: { error: (...args) => errorCalls.push(args), log: () => {}, warn: () => {} },
    process,
    Date: { now },
    Object, Array, Number, String, Boolean, Math, JSON, Map, Set, Error, Promise,
  };

  vm.createContext(sandbox);
  vm.runInContext(`${fnSources}
this.sendHistory = _sendMemdaSessionHistory;
this.rowHistory = _memdaRowHistoryForCtmId;
this.freshness = _memdaSessionRowsFreshness;
this.sweepEpisodes = _sweepMemdaHistoryCatchUpEpisodes;
`, sandbox);

  return {
    sandbox,
    source,
    sessions: sandbox.sessions,
    send: (session, options) => sandbox.sendHistory({ readyState: 1 }, session, options),
    sweepEpisodes: (now, idleMs) => sandbox.sweepEpisodes(now, idleMs),
    setFixtureWindow: (window) => { sandbox.__fixtureWindow = window; },
    setFixtureMeta: (meta) => { sandbox.__fixtureMeta = meta; },
    wireFrames,
    offthreadReadCalls,
    scheduleCatchUpCalls,
    diagnosticCalls,
    payloadExtraCalls,
    errorCalls,
    projectionReadResultCalls,
  };
}

function v2Window(overrides = {}) {
  return {
    sourceAuthority: 'v2',
    messages: Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `m${i}` })),
    total: 20,
    hasMore: false,
    offset: 0,
    projection: { valid: true },
    ...overrides,
  };
}

// fixture: jsonlSize = cursorOffset + 4096, rowMaxTimestamp 3s older than
// jsonlMtimeMs -- run through the REAL projectionLagFromCursor to derive lagBytes:4096,
// lagSeconds:3 rather than hardcoding them.
const NOW_MS = 1_800_000_000_000;
function lagCursor({ mtimeMs = NOW_MS, lagMs = 3_000 } = {}) {
  const cursorOffset = 200_000;
  return {
    jsonlSize: cursorOffset + 4096,
    jsonlMtimeMs: mtimeMs,
    cursorOffset,
    rowMaxTimestamp: mtimeMs - lagMs,
    rowCount: 20,
  };
}

test('turnOpen resolves the live session from the id string the production call site passes (open turn)', async () => {
  // handleMemdaHistoryRequest (server.js) calls _sendMemdaSessionHistory(ws, session?.id || id,
  // ...) -- a bare STRING, never the session object. turnOpen must come from resolving that id
  // against the live session map, not from reading .abortController off the string itself.
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow(v2Window());
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { limit: 20 });

  assert.equal(ok, true);
  const catchupDiag = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup');
  assert.equal(catchupDiag.length, 1);
  assert.equal(catchupDiag[0].data.turnOpen, true);
  assert.equal(harness.scheduleCatchUpCalls.length, 0,
    'an open turn resolved via the id string must not schedule a catch-up import (the treadmill exists to stop)');
});

test('turnOpen resolves the live session from the id string the production call site passes (idle)', async () => {
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow(v2Window());
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId }); // no abortController

  const ok = await harness.send(harness.source.ctmSessionId, { limit: 20 });

  assert.equal(ok, true);
  const catchupDiag = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup');
  assert.equal(catchupDiag.length, 1);
  assert.equal(catchupDiag[0].data.turnOpen, false);
  assert.equal(harness.scheduleCatchUpCalls.length, 1);
  assert.equal(harness.scheduleCatchUpCalls[0].reason, 'memda-history-catchup');
});

test('a lag-only v2 window with an open turn is served catching-up from the fresh lane in one read', async () => {
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow(v2Window());
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  // Production convention: the call site passes the session id STRING, not the object.
  const ok = await harness.send(harness.source.ctmSessionId, { limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.offthreadReadCalls.length, 1, 'exactly one getMemdaHistoryWindow read');
  assert.equal(harness.scheduleCatchUpCalls.length, 0, 'an open turn must not schedule a catch-up import');
  assert.equal(harness.payloadExtraCalls.length, 1);
  const reply = harness.payloadExtraCalls[0];
  assert.equal(reply.degraded, false);
  assert.equal(reply.catchingUp, true);
  assert.equal(reply.stale, true);
  assert.equal(reply.settled, false);
  assert.deepEqual({ ...reply.readiness }, { reason: 'rows_behind' });
  assert.equal(reply.lag.bytes, 4096);
  assert.equal(reply.lag.seconds, 3);

  const catchupDiag = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup');
  assert.equal(catchupDiag.length, 1);
  assert.equal(catchupDiag[0].data.turnOpen, true);
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded').length, 0);
});

test('a read-pool miss still falls to the stale lane as degraded', async () => {
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow({ __miss: true, __missCode: 'CTM_READ_POOL_TIMEOUT' });
  const session = { id: harness.source.ctmSessionId, abortController: {} };

  const ok = await harness.send(session, { limit: 20 });

  assert.equal(ok, true);
  // fresh lane misses, then the stale lane's second read also misses the same way
  assert.equal(harness.offthreadReadCalls.length, 2);
  const degraded = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded');
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].data.reason, 'pool_timeout');
});

test('stale append preserves the caller ordering epoch through the actual worker payload', async () => {
  // This proves transport identity on fresh miss -> allowStale, not a store ordering rewrite.
  for (const mode of ['append', 'replace']) {
    const harness = createHarness({ cursor: lagCursor() });
    harness.setFixtureWindow(v2Window({ sourceAuthority: 'v2-partial' }));
    const ok = await harness.send(harness.source.ctmSessionId, {
      mode, offset: 3, limit: 12, before: 'older-anchor',
      historyWatermark: 'tail-anchor', projectionEpoch: 8, orderingEpoch: 6,
    });

    assert.equal(ok, true);
    const windows = harness.offthreadReadCalls.filter((call) => call.op === 'getMemdaHistoryWindow');
    assert.equal(windows.length, 2, 'fresh partial window misses before the stale lane serves it');
    assert.equal(harness.payloadExtraCalls[0].degraded, true);
    for (const { payload } of windows) {
      assert.equal(payload.sessionId, harness.source.ctmSessionId);
      assert.equal(payload.offset, 3);
      assert.equal(payload.limit, 12);
      assert.equal(payload.before, 'older-anchor');
      assert.equal(payload.afterCursor, '');
      assert.equal(payload.around, '');
      assert.equal(payload.after, mode === 'append' ? 'tail-anchor' : '');
      assert.equal(payload.projectionEpoch, 8);
      assert.equal(payload.orderingEpoch, mode === 'append' ? 6 : 0,
        `${mode} keeps its ordering epoch in both fresh and stale worker reads`);
    }
  }
});

test("sourceAuthority 'v2-partial' still gates as freshness_gate into the stale lane", async () => {
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow(v2Window({ sourceAuthority: 'v2-partial', catchingUp: undefined }));
  const session = { id: harness.source.ctmSessionId, abortController: {} };

  const ok = await harness.send(session, { limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.offthreadReadCalls.length, 2);
  const degraded = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded');
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].data.reason, 'freshness_gate');
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup').length, 0);
});

test('an invalid-projection empty page over a non-empty store yields window_unrenderable (stale lane)', async () => {
  // This early v2/structured-projection branch's non-renderable miss label is now
  // 'window_unrenderable' (an honest label distinct from the generic legacy 'meta_unavailable' —
  // the row store IS reachable, the window it returned just cannot be rendered).
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow(v2Window({
    messages: [],
    total: 12,
    projection: { valid: false, status: 'invalid' },
  }));
  const session = { id: harness.source.ctmSessionId, abortController: {} };

  const ok = await harness.send(session, { limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.offthreadReadCalls.length, 2);
  const degraded = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded');
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].data.reason, 'window_unrenderable');
});

test('an invalid-projection RENDERABLE page with lag keeps the old freshness gate (not served fresh)', async () => {
  // A structural-invalid projection is not "lag" either: even when the
  // window is otherwise renderable (non-empty messages) and lag is measured, this must NOT be
  // reclassified as catchUpKind 'lag' and served as a settled/complete page. It must keep the
  // OLD behaviour -- gated to freshness_gate, same as before this change existed.
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow(v2Window({
    projection: { valid: false, status: 'invalid' },
  }));
  const session = { id: harness.source.ctmSessionId, abortController: {} };

  const ok = await harness.send(session, { limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.offthreadReadCalls.length, 2, 'today\'s behaviour: fresh lane misses, stale lane re-reads');
  assert.equal(harness.payloadExtraCalls.length, 1);
  const reply = harness.payloadExtraCalls[0];
  assert.equal(reply.degraded, true);
  const degraded = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded');
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].data.reason, 'freshness_gate');
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup').length, 0,
    'must not be classified as a servable lag-only page');
});

// Live proof gap: getSelectedMemdaHistoryWindow (memda-history-source-selection.js)
// grants sourceAuthority 'structured-projection' for an ACTIVE cutover whenever the caller passed
// preferRichProjection:true (server.js passes `rowFreshness.fresh`) AND the exact v2 cursor already
// proved coverage. That window is exactly as self-proving as a plain 'v2' window, but the early
// return only covered 'v2'/'v2-partial', so it fell through to the legacy row/file-size gate below
// -- which compares a row-store byte count against the growing jsonl and false-positives
// 'freshness_gate' during any running turn (measured live: zero 'memda-history-catchup', persistent
// 'memda-history-degraded' during a turn).
function structuredProjectionWindow(overrides = {}) {
  return {
    sourceAuthority: 'structured-projection',
    messages: Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `m${i}` })),
    total: 20,
    hasMore: false,
    offset: 0,
    projection: { valid: true },
    ...overrides,
  };
}

test("an active structured-projection window bypasses the legacy freshness gates like its v2 window", async () => {
  const jsonlSize = 204_800;
  // lagBytes 0 -- jsonlSize === cursorOffset -- so rowFreshness.fresh is true, matching the ONLY
  // condition under which getSelectedMemdaHistoryWindow ever grants 'structured-projection'.
  const cursor = {
    jsonlSize, jsonlMtimeMs: NOW_MS, cursorOffset: jsonlSize, rowMaxTimestamp: NOW_MS, rowCount: 20,
  };
  const harness = createHarness({ cursor });
  harness.setFixtureWindow(structuredProjectionWindow());
  // The legacy gate compares this against fileStat.size (= cursor.jsonlSize) -- 4096 bytes smaller,
  // which today (pre-fix) false-positives 'active-jsonl-size-mismatch' -> freshness_gate.
  harness.setFixtureMeta({ file_size: jsonlSize - 4096, import_parser_version: 11 });
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.offthreadReadCalls.filter((c) => c.op === 'getMemdaHistoryWindow').length, 1,
    'exactly one window read -- no stale-lane second read');
  assert.equal(harness.offthreadReadCalls.filter((c) => c.op === 'getSessionRowMetadata').length, 0,
    'the legacy row/file-size gate must never be consulted for an active structured-projection window');
  assert.equal(harness.payloadExtraCalls.length, 1);
  const reply = harness.payloadExtraCalls[0];
  assert.equal(reply.settled, true, 'served as a normal settled page, not degraded/catching-up');
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded').length, 0);
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup').length, 0,
    "catchUpKind returns 'none' for a non-v2/v2-partial authority -- this is not a catch-up lifecycle page");
  assert.equal(harness.projectionReadResultCalls.length, 1, '_handleMemdaProjectionReadResult must still run');
});

test('a structurally invalid structured-projection window still runs the repair path', async () => {
  const jsonlSize = 204_800;
  const cursor = {
    jsonlSize, jsonlMtimeMs: NOW_MS, cursorOffset: jsonlSize, rowMaxTimestamp: NOW_MS, rowCount: 20,
  };
  const harness = createHarness({ cursor });
  harness.setFixtureWindow(structuredProjectionWindow({
    projection: { valid: false, status: 'invalid_structural' },
  }));
  harness.setFixtureMeta({ file_size: jsonlSize - 4096, import_parser_version: 11 });
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.offthreadReadCalls.filter((c) => c.op === 'getSessionRowMetadata').length, 0);
  assert.equal(harness.projectionReadResultCalls.length, 1,
    'the inline repair manifest / forced structural rebuild path must still run for a structural-invalid window');
});

test("a true legacy (import-incomplete) window still gates as freshness_gate", async () => {
  // Regression pin: sourceAuthority 'legacy' (cutover not active / not yet caught up) must keep
  // going through the legacy row/file-size gate exactly as before this fix.
  const cursor = lagCursor(); // stale -> rowFreshness.fresh === false
  const harness = createHarness({ cursor });
  harness.setFixtureWindow({
    sourceAuthority: 'legacy',
    messages: Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `m${i}` })),
    total: 20,
    hasMore: false,
    offset: 0,
    projection: { valid: true },
  });
  // The stale-lane retry (allowStale:true) skips both legacy freshness checks and must succeed
  // cleanly on valid meta, so the FIRST freshness_gate reason (from the fresh-lane miss) is what
  // survives into the final diagnostic -- not a meta_unavailable from an unset test fixture.
  harness.setFixtureMeta({ file_size: cursor.jsonlSize, import_parser_version: 11 });
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { limit: 20 });

  assert.equal(ok, true);
  const degraded = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded');
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].data.reason, 'freshness_gate');
});

test('catch-up import is scheduled only when no turn is open', async () => {
  const openTurnHarness = createHarness({ cursor: lagCursor() });
  openTurnHarness.setFixtureWindow(v2Window());
  openTurnHarness.sessions.set(openTurnHarness.source.ctmSessionId, { id: openTurnHarness.source.ctmSessionId, abortController: {} });
  await openTurnHarness.send(openTurnHarness.source.ctmSessionId, { limit: 20 });
  assert.equal(openTurnHarness.scheduleCatchUpCalls.length, 0);

  const idleHarness = createHarness({ cursor: lagCursor() });
  idleHarness.setFixtureWindow(v2Window());
  idleHarness.sessions.set(idleHarness.source.ctmSessionId, { id: idleHarness.source.ctmSessionId });
  await idleHarness.send(idleHarness.source.ctmSessionId, { limit: 20 });
  assert.equal(idleHarness.scheduleCatchUpCalls.length, 1);
  assert.equal(idleHarness.scheduleCatchUpCalls[0].reason, 'memda-history-catchup');
});

test('the object form still resolves an open turn directly (compatibility)', async () => {
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow(v2Window());
  const session = { id: harness.source.ctmSessionId, abortController: {} };
  await harness.send(session, { limit: 20 });
  assert.equal(harness.scheduleCatchUpCalls.length, 0);
});

test('repeated lag-only requests in a 5s window record exactly one diagnostic, and a fresh page resets the episode', async () => {
  let now = NOW_MS;
  const harness = createHarness({ cursor: lagCursor({ mtimeMs: NOW_MS }), now: () => now });
  harness.setFixtureWindow(v2Window());
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId });
  const session = harness.source.ctmSessionId;

  for (let i = 0; i < 10; i += 1) {
    now = NOW_MS + i * 500; // 10 requests spread across 4.5s
    // eslint-disable-next-line no-await-in-loop
    await harness.send(session, { limit: 20 });
  }

  const catchupDiag = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup');
  assert.equal(catchupDiag.length, 1, 'only the first observation in the 30s window records a diagnostic');
  const firstSeenMs = catchupDiag[0].data.firstSeenMs;
  assert.equal(firstSeenMs, NOW_MS);

  // A fresh (non-lagging) page resets the episode.
  harness.setFixtureWindow(v2Window()); // fresh window, but freshness below reports no lag
  const freshCursor = { jsonlSize: 200_000, jsonlMtimeMs: now, cursorOffset: 200_000, rowMaxTimestamp: now, rowCount: 20 };
  harness.sandbox.rowCursorRegistry.get = (id) => (id === harness.source.ctmSessionId || id === harness.source.agentSessionId ? freshCursor : null);
  now += 1000;
  await harness.send(session, { limit: 20 });

  now += 1000;
  harness.sandbox.rowCursorRegistry.get = (id) => (id === harness.source.ctmSessionId || id === harness.source.agentSessionId ? lagCursor({ mtimeMs: now }) : null);
  await harness.send(session, { limit: 20 });

  const catchupDiagAfterReset = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup');
  assert.equal(catchupDiagAfterReset.length, 2, 'a new episode after a fresh page records again');
  assert.equal(catchupDiagAfterReset[1].data.firstSeenMs, now, 'the new episode gets a new firstSeenMs');
});

test('a stalled catch-up (>60s, no open turn) escalates once per 5 minutes', async () => {
  let now = NOW_MS;
  const harness = createHarness({ cursor: lagCursor({ mtimeMs: NOW_MS }), now: () => now });
  harness.setFixtureWindow(v2Window());
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId });
  const session = harness.source.ctmSessionId;

  await harness.send(session, { limit: 20 }); // establishes firstSeenMs
  assert.equal(harness.errorCalls.length, 0);

  now += 61_000;
  harness.sandbox.rowCursorRegistry.get = (id) => (id === harness.source.ctmSessionId || id === harness.source.agentSessionId ? lagCursor({ mtimeMs: now }) : null);
  await harness.send(session, { limit: 20 });

  assert.equal(harness.errorCalls.length, 1);
  assert.match(harness.errorCalls[0][0], /\[memda-history\] catch-up stalled/);
  assert.ok(harness.scheduleCatchUpCalls.some((c) => c.reason === 'memda-history-catchup-stalled'));

  now += 10_000;
  harness.sandbox.rowCursorRegistry.get = (id) => (id === harness.source.ctmSessionId || id === harness.source.agentSessionId ? lagCursor({ mtimeMs: now }) : null);
  await harness.send(session, { limit: 20 });

  assert.equal(harness.errorCalls.length, 1, 'a second stalled request 10s later must not log a second error line');
});

// Live proof gap #2: append-mode reads (payload.after set -- the worker routes
// these to getMemdaHistoryDelta, lib/session-messages-page.js, NOT getSelectedMemdaHistoryWindow)
// used to carry no sourceAuthority stamp at all. _memdaRowHistoryForCtmId's cutover early-return
// branch is authority-driven and does not care whether the window came from a replace-mode or
// append-mode read -- so once lib/session-messages-page.js stamps the delta reply the same way
// (fixed separately, see tests-integration/session-messages-page.test.js for the RED-first proof
// of THAT fix), this server-side branch already treats both shapes identically. This is a
// contract pin at the server boundary: given each shape the reader can produce, the branch reacts
// correctly -- exactly the causal claim the live-proof gap depended on.
test('an append-mode delta without a cutover stamp still gates (today); with the stamp it does not', async () => {
  const appendOptions = { mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20 };

  const todayCursor = lagCursor(); // lagging -> rowFreshness.fresh === false
  const todayHarness = createHarness({ cursor: todayCursor });
  todayHarness.setFixtureWindow({
    // getMemdaHistoryDelta's ACTUAL current (pre-fix) reply shape: no sourceAuthority/
    // authoritative/catchingUp at all.
    messages: [{ role: 'assistant', content: 'new tail' }],
    total: 21,
    mode: 'append',
    watermarkStale: false,
    hasMoreNewer: false,
    newerRemaining: 0,
    projection: { valid: true },
  });
  // The stale-lane retry (allowStale:true) skips both legacy freshness checks and must succeed
  // cleanly on valid meta, so the FIRST freshness_gate reason (from the fresh-lane miss) survives
  // into the final diagnostic instead of being overwritten by an unset-fixture meta_unavailable.
  todayHarness.setFixtureMeta({ file_size: todayCursor.jsonlSize, import_parser_version: 11 });
  todayHarness.sessions.set(todayHarness.source.ctmSessionId, { id: todayHarness.source.ctmSessionId, abortController: {} });
  const todayOk = await todayHarness.send(todayHarness.source.ctmSessionId, appendOptions);
  assert.equal(todayOk, true);
  const todayDegraded = todayHarness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded');
  assert.equal(todayDegraded.length, 1, "an unstamped append delta on an active/lagging session falls through to the legacy gate");
  assert.equal(todayDegraded[0].data.reason, 'freshness_gate');

  const stampedHarness = createHarness({ cursor: lagCursor() });
  stampedHarness.setFixtureWindow({
    messages: [{ role: 'assistant', content: 'new tail' }],
    total: 21,
    mode: 'append',
    watermarkStale: false,
    hasMoreNewer: false,
    newerRemaining: 0,
    projection: { valid: true },
    // The fix: lib/session-messages-page.js now mirrors createMemdaHistorySourceSelection's
    // authority stamp for an ACTIVE cutover -- which is 'v2', not
    // 'structured-projection': a delta never proves rich-projection coverage of the exact cursor.
    authoritative: true,
    sourceAuthority: 'v2',
    generation: 3,
    catchingUp: false,
    degraded: false,
    migrationReason: '',
  });
  stampedHarness.sessions.set(stampedHarness.source.ctmSessionId, { id: stampedHarness.source.ctmSessionId, abortController: {} });
  const stampedOk = await stampedHarness.send(stampedHarness.source.ctmSessionId, appendOptions);
  assert.equal(stampedOk, true);
  assert.equal(stampedHarness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded').length, 0,
    'a stamped append delta must bypass the legacy gate exactly like a stamped full window');
  assert.equal(stampedHarness.offthreadReadCalls.filter((c) => c.op === 'getMemdaHistoryWindow').length, 1,
    'exactly one read -- no stale-lane fallback');
  assert.equal(stampedHarness.payloadExtraCalls.length, 1);
  // The cursor is lagging, so a 'v2'-stamped delta is served through the catch-up lifecycle
  // rather than as a settled page -- pinned in full by the fourth case below.
  assert.equal(stampedHarness.payloadExtraCalls[0].catchingUp, true);
  assert.equal(stampedHarness.projectionReadResultCalls.length, 0,
    'a plain v2 window never invoked _handleMemdaProjectionReadResult');
});

// getMemdaHistoryDelta stamped an ACTIVE cutover as
// sourceAuthority 'structured-projection', for which catchUpKind() (memda-history-hydration.js)
// returns 'none' -- so the server's early branch served a provably LAGGING delta as fully settled
// (catchingUp:false, no lag), and the live proof showed ZERO 'memda-history-catchup' diagnostics
// during a turn that grew the jsonl. With the reader stamping 'v2' (the wrapper's active-state
// default), the same delta enters the catch-up lifecycle from the fresh lane in one read.
test("a LAGGING append-mode delta stamped 'v2' is served catching-up from the fresh lane", async () => {
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow({
    // Exactly as lib/session-messages-page.js now stamps an active-cutover delta.
    messages: [{ role: 'assistant', content: 'new tail' }],
    total: 21,
    mode: 'append',
    watermarkStale: false,
    hasMoreNewer: false,
    newerRemaining: 0,
    projection: { valid: true },
    authoritative: true,
    sourceAuthority: 'v2',
    generation: 3,
    catchingUp: false,
    degraded: false,
    migrationReason: '',
  });
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.offthreadReadCalls.filter((c) => c.op === 'getMemdaHistoryWindow').length, 1,
    'exactly one read -- no stale-lane second read');
  assert.equal(harness.payloadExtraCalls.length, 1);
  const reply = harness.payloadExtraCalls[0];
  assert.equal(reply.catchingUp, true);
  assert.equal(reply.stale, true);
  assert.equal(reply.degraded, false);
  assert.deepEqual({ ...reply.readiness }, { reason: 'rows_behind' });
  assert.ok(reply.lag.bytes > 0, 'the measured source-cursor lag must reach the client');

  const catchupDiag = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup');
  assert.equal(catchupDiag.length, 1, "a lagging delta must record a 'memda-history-catchup' diagnostic");
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded').length, 0);
});

// An expired delta reply is a THIRD lane, distinct from both catch-up and
// complete -- settled:false, readiness 'cursor_expired', no catchingUp/lag, and it must record
// exactly one 'memda-history-cursor-expired' diagnostic and ZERO 'memda-history-degraded' (this
// is not a miss -- the reader answered honestly that the fence expired). The catch-up episode
// map must not be touched by an expiry.
function expiredDelta(overrides = {}) {
  return {
    messages: [],
    total: 20,
    mode: 'replace',
    cursorStale: true,
    error: 'cursor_expired',
    expiredReason: 'anchor_missing',
    resume: { mode: 'replace', projectionEpoch: 5, orderingEpoch: 2, newestKey: 'row-19', total: 20 },
    watermarkStale: true,
    projection: { valid: true, epoch: 5, orderingEpoch: 2 },
    authoritative: true,
    sourceAuthority: 'v2',
    generation: 3,
    catchingUp: false,
    degraded: false,
    migrationReason: '',
    ...overrides,
  };
}

test('an expired delta reply ships settled:false/readiness cursor_expired with no catch-up markers', async () => {
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow(expiredDelta());
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.payloadExtraCalls.length, 1);
  const reply = harness.payloadExtraCalls[0];
  assert.equal(reply.settled, false);
  assert.deepEqual({ ...reply.readiness }, { reason: 'cursor_expired' });
  assert.equal(reply.catchingUp, false);
  assert.equal(reply.degraded, false);
  assert.equal('lag' in reply, false);
  assert.equal(reply.cursorStale, true);
  assert.equal(reply.expiredReason, 'anchor_missing');
  assert.deepEqual(reply.resume, expiredDelta().resume);

  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-cursor-expired').length, 1);
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded').length, 0);
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup').length, 0,
    'an expiry is not a catch-up lifecycle event');
  assert.equal(harness.sandbox._memdaHistoryCatchUpEpisodes.size, 0,
    '_memdaHistoryCatchUpEpisodes must not be touched by an expiry');
});

test('repeated expired replies in a 30s window record exactly one diagnostic', async () => {
  let now = NOW_MS;
  const harness = createHarness({ cursor: lagCursor(), now: () => now });
  harness.setFixtureWindow(expiredDelta());
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  for (let i = 0; i < 5; i += 1) {
    now = NOW_MS + i * 1000;
    // eslint-disable-next-line no-await-in-loop
    await harness.send(harness.source.ctmSessionId, { mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20 });
  }

  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-cursor-expired').length, 1);
});

// Source pin: the double-read block is gone from server.js, and the harness performs
// exactly ONE off-thread window read for a stale-watermark append request (it used to be 2).
test('the double-read block is deleted, and a stale-watermark append performs exactly one read', async () => {
  const start = serverSource.indexOf('async function _sendMemdaSessionHistory(');
  assert.ok(start >= 0, '_sendMemdaSessionHistory must be found first');
  // shard S8: _sendMemdaSessionHistory moved to lib/memda-history-serve.js, whose next
  // top-level declaration is handleMemdaHistoryRequest (the old `_memdaHistoryForReview`
  // neighbour stayed in server.js above the appended module).
  const end = serverSource.indexOf('\nfunction handleMemdaHistoryRequest(', start);
  assert.ok(end > start);
  const body = serverSource.slice(start, end);
  assert.doesNotMatch(body, /rowHistory\?\.watermarkStale === true/,
    'the byte-identical retry must be deleted');

  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow(expiredDelta({ error: 'cursor_expired', expiredReason: 'anchor_missing' }));
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.offthreadReadCalls.filter((c) => c.op === 'getMemdaHistoryWindow').length, 1,
    'exactly one getMemdaHistoryWindow read for a stale-watermark append (was 2 before)');
});

// orderingEpoch threads end-to-end -- _sendMemdaSessionHistory reads options.orderingEpoch
// and the worker payload for an append request carries it.
test('the worker payload for an append request carries orderingEpoch', async () => {
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow({
    messages: [{ role: 'assistant', content: 'new tail' }],
    total: 21,
    mode: 'append',
    watermarkStale: false,
    hasMoreNewer: false,
    newerRemaining: 0,
    projection: { valid: true },
    authoritative: true,
    sourceAuthority: 'v2',
    generation: 3,
    catchingUp: false,
    degraded: false,
    migrationReason: '',
  });
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, {
    mode: 'append', after: 'row-3', projectionEpoch: 1, orderingEpoch: 7, limit: 20,
  });

  assert.equal(ok, true);
  const windowRead = harness.offthreadReadCalls.find((c) => c.op === 'getMemdaHistoryWindow');
  assert.ok(windowRead);
  assert.equal(windowRead.payload.orderingEpoch, 7);
});

test('a non-append request never threads orderingEpoch through (clamped to 0)', async () => {
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow(v2Window());
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { limit: 20, orderingEpoch: 7 });

  assert.equal(ok, true);
  const windowRead = harness.offthreadReadCalls.find((c) => c.op === 'getMemdaHistoryWindow');
  assert.ok(windowRead);
  assert.equal(windowRead.payload.orderingEpoch, 0);
});

// An expiry can ALSO be served from the STALE lane
// allowStale:true does not bypass its own refusal reasons, it only bypasses the legacy
// row/file-size freshness gate. A zero-row expiry there is exactly as much "not a lag frame"
// as it is in the fresh lane: it must carry resume/expiredReason and must NEVER be
// stamped catchingUp:true. Force the fresh-lane read to miss via the legacy freshness gate
// (sourceAuthority absent/'legacy', lagging cursor, allowStale:false), so the SAME fixture
// window is then served un-gated by the stale-lane's allowStale:true retry.
test('a stale-lane expiry reply carries resume and is never catchingUp', async () => {
  const harness = createHarness({ cursor: lagCursor() });
  harness.setFixtureWindow({
    // no sourceAuthority -- takes the legacy row/file-size gate path, which fails on the
    // fresh-lane call (allowStale:false, lagging cursor) and is skipped on the stale-lane
    // retry (allowStale:true), serving this SAME window both times.
    messages: [],
    total: 20,
    cursorStale: true,
    error: 'cursor_expired',
    expiredReason: 'anchor_missing',
    resume: { mode: 'replace', projectionEpoch: 5, orderingEpoch: 2, newestKey: 'row-19', total: 20 },
    watermarkStale: true,
    projection: { valid: true, epoch: 5, orderingEpoch: 2 },
  });
  harness.setFixtureMeta({ file_size: 200_000, import_parser_version: 11 });
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.offthreadReadCalls.filter((c) => c.op === 'getMemdaHistoryWindow').length, 2,
    'the fresh-lane read misses (legacy freshness gate); the stale lane retries with allowStale:true');
  assert.equal(harness.payloadExtraCalls.length, 1);
  const reply = harness.payloadExtraCalls[0];
  assert.equal(reply.cursorStale, true);
  assert.equal(reply.expiredReason, 'anchor_missing');
  assert.deepEqual(reply.resume, {
    mode: 'replace', projectionEpoch: 5, orderingEpoch: 2, newestKey: 'row-19', total: 20,
  });
  assert.equal(reply.catchingUp, false, 'a stale-lane expiry must never be stamped catchingUp:true');
  assert.deepEqual({ ...reply.readiness }, { reason: 'cursor_expired' });
  assert.equal('lag' in reply, false, 'an expiry carries no lag');
  // An honest expiry is not a fault -- degraded:false, no
  // degradedReason, no 'memda-history-degraded' diagnostic, exactly one
  // 'memda-history-cursor-expired' diagnostic instead (these observables
  // gate the live rate on).
  assert.equal(reply.degraded, false, 'a stale-lane expiry must not be stamped degraded:true');
  assert.equal('degradedReason' in reply, false, 'a stale-lane expiry carries no degradedReason');
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded').length, 0);
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-cursor-expired').length, 1);
});

// The v2-stable_key resolution itself lives inside
// getMemdaHistoryDelta, below this harness's mocked _offthreadRead boundary -- this contract
// pin instead proves the SERVER-SIDE plumbing treats a resolved v2-anchor delta exactly like
// any other served append page: one read, settled, no cursor-expired diagnostic. (The real
// stable_key -> v2 placement resolution is proven directly in
// tests-integration/session-messages-page.test.js.)
test('an append watermark resolved via the v2 stable_key path serves in one read with no expiry diagnostic', async () => {
  // No measured lag (jsonlSize === cursorOffset) so catchUpKind reads 'none' and this is a
  // plain settled page, not a catch-up lifecycle frame -- the point of this test is the
  // absence of an expiry, not the lag lifecycle (already covered by the append-mode delta test above).
  const freshCursor = { jsonlSize: 200_000, jsonlMtimeMs: NOW_MS, cursorOffset: 200_000, rowMaxTimestamp: NOW_MS, rowCount: 4 };
  const harness = createHarness({ cursor: freshCursor });
  harness.setFixtureWindow({
    // Exactly what _memdaHistoryDeltaFromV2Anchor now produces for a resolved v2 stable_key.
    messages: [{ role: 'user', content: 'q1', historyRowUuid: 'v2-anchor-2' },
      { role: 'assistant', content: 'a1', historyRowUuid: 'v2-anchor-3' }],
    total: 4,
    mode: 'append',
    watermarkStale: false,
    epochAdvanced: false,
    hasMoreNewer: false,
    newerRemaining: 0,
    promptEntries: [],
    promptCountDelta: 1,
    firstMessageIndex: 2,
    lastMessageIndex: 3,
    projection: { valid: true },
    authoritative: true,
    sourceAuthority: 'v2',
    generation: 7,
    catchingUp: false,
    degraded: false,
    migrationReason: '',
  });
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, {
    mode: 'append', after: 'v2-anchor-1', projectionEpoch: 8101, limit: 60,
  });

  assert.equal(ok, true);
  assert.equal(harness.offthreadReadCalls.filter((c) => c.op === 'getMemdaHistoryWindow').length, 1,
    'exactly one read -- the v2 stable_key path resolves inside the same read, no stale-lane fallback');
  assert.equal(harness.payloadExtraCalls.length, 1);
  const reply = harness.payloadExtraCalls[0];
  assert.equal(reply.settled, true);
  assert.equal(reply.cursorStale, false);
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-cursor-expired').length, 0);
  assert.equal(harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded').length, 0);
});

// _sendMemdaSessionHistory puts
// expiredReason/resume/epochAdvanced into the `extra` it hands _memdaHistoryPayload, but that
// builder copies `extra` through memdaHistoryPageFields's whitelist, which forwarded only
// cursorStale/projection/error/importProgress/window fields -- the resume contract never
// reached the wire. The old suite only asserted on `payloadExtraCalls[0]` (the `extra` object handed
// TO _memdaHistoryPayload), which always had the fields; these tests use realPayload:true so
// they assert on what _sendMemdaHistoryReply actually receives -- JSON.stringify's output, the
// exact bytes ws.send would transmit.
// NOTE: _memdaHistoryPayload never places top-level `settled`/`readiness`/`catchingUp` fields
// on the wire payload at all (for ANY reply, expiry or otherwise) -- verified by printing the
// full parsed frame during development. Those extra fields feed conversationPageCoverage /
// conversationLifecycleEnvelope as INPUTS only; the actual wire-visible OUTPUT the client keys
// on for the expiry signal is `cursorStale`/`error`/`expiredReason`/`resume` (confirmed against
// public/js/memda-session.js:17313/17419/17597/17677/17904, all of which read msg.cursorStale/
// msg.resume directly) plus the derived `result.transient`/`result.reason` (the OR-fallback at
// memda-session.js:17751 -- `msg.catchingUp === true || msg.result.reason === 'rows_behind'` --
// shows the client already treats msg.catchingUp as possibly absent and result.reason as the
// reliable signal). This is pre-existing production behavior, unrelated to the whitelist bug
// this change fixes -- widening `_memdaHistoryPayload` to also emit raw settled/readiness/
// catchingUp is out of scope here (this change touches nothing else in the builder), and the
// gap is noted as a possible follow-up rather than fixed here.
function assertExpiryWireFrame(frame) {
  assert.equal(frame.cursorStale, true);
  assert.equal(frame.error, 'cursor_expired');
  assert.equal(frame.expiredReason, 'anchor_missing');
  assert.deepEqual(frame.resume, {
    mode: 'replace', projectionEpoch: 5, orderingEpoch: 2, newestKey: 'row-19', total: 20,
  });
  assert.deepEqual(Object.keys(frame.resume).sort(), ['mode', 'newestKey', 'orderingEpoch', 'projectionEpoch', 'total'].sort());
  assert.equal(frame.result?.transient, true);
  assert.equal(frame.result?.reason, 'cursor_expired');
}

test('an append expiry reaches the WIRE with resume/expiredReason/epochAdvanced', async () => {
  const harness = createHarness({ cursor: lagCursor(), realPayload: true });
  harness.setFixtureWindow(expiredDelta());
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.wireFrames.length, 1);
  const frame = JSON.parse(harness.wireFrames[0]);
  assertExpiryWireFrame(frame);
});

test('a prepend expiry through the window lane reaches the WIRE with resume/expiredReason', async () => {
  const harness = createHarness({ cursor: lagCursor(), realPayload: true });
  harness.setFixtureWindow(expiredDelta());
  harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId, abortController: {} });

  const ok = await harness.send(harness.source.ctmSessionId, { mode: 'prepend', before: 'row-19', limit: 20 });

  assert.equal(ok, true);
  assert.equal(harness.wireFrames.length, 1);
  const frame = JSON.parse(harness.wireFrames[0]);
  assertExpiryWireFrame(frame);
});

// The _memdaHistoryCatchUpEpisodes map only ever
// grew before this change -- a session that disconnects mid-lag, or is deleted, leaked its
// entry for the process lifetime. These tests drive the extracted _resetMemdaHistoryCatchUpEpisode
// (the same function server.js's session-delete path and ws-close "last reader" hook call) and
// the new _sweepMemdaHistoryCatchUpEpisodes idle-TTL sweep directly against the shared sandbox map.

test('eviction on delete/detach bounds the episode map to live sessions', async () => {
  const harness = createHarness();
  const ids = Array.from({ length: 50 }, (_, i) => `ctm-wp3-${i}`);
  for (const id of ids) {
    harness.sandbox._noteMemdaHistoryCatchUp({ ctmSessionId: id }, { bytes: 10, seconds: 1 }, true);
  }
  assert.equal(harness.sandbox._memdaHistoryCatchUpEpisodes.size, 50);

  // 49 sessions "disconnect" -- drive the same reset hook the ws-close/session-delete
  // call sites invoke.
  for (const id of ids.slice(0, 49)) {
    harness.sandbox._resetMemdaHistoryCatchUpEpisode(id);
  }
  assert.equal(harness.sandbox._memdaHistoryCatchUpEpisodes.size, 1);

  harness.sandbox._resetMemdaHistoryCatchUpEpisode(ids[49]);
  assert.equal(harness.sandbox._memdaHistoryCatchUpEpisodes.size, 0);
});

test('the 60s sweep drops episodes idle >= 10 minutes and preserves firstSeenMs on survivors', async () => {
  const now0 = NOW_MS;
  let now = now0;
  const harness = createHarness({ now: () => now });
  // touched 9 minutes before the sweep instant -- survives
  harness.sandbox._noteMemdaHistoryCatchUp({ ctmSessionId: 'survivor' }, { bytes: 1, seconds: 1 }, true);
  // touched 11 minutes before the sweep instant -- dropped
  harness.sandbox._noteMemdaHistoryCatchUp({ ctmSessionId: 'stale' }, { bytes: 1, seconds: 1 }, true);

  const survivorFirstSeen = harness.sandbox._memdaHistoryCatchUpEpisodes.get('survivor').firstSeenMs;
  assert.equal(survivorFirstSeen, now0);

  // Three more touches on the survivor, spaced out, none of which may move firstSeenMs. Last
  // touch lands at now0 + 3 minutes.
  for (let i = 0; i < 3; i += 1) {
    now += 60_000;
    harness.sandbox._noteMemdaHistoryCatchUp({ ctmSessionId: 'survivor' }, { bytes: 1, seconds: 1 }, true);
  }
  assert.equal(harness.sandbox._memdaHistoryCatchUpEpisodes.get('survivor').firstSeenMs, now0,
    'firstSeenMs is never moved by a touch');

  // Sweep 11 minutes after now0: survivor was last touched 8 minutes before the sweep instant
  // (< 10-minute idleMs, survives); stale was touched only once, 11 minutes before the sweep
  // instant (>= idleMs, dropped).
  const sweepAt = now0 + 11 * 60_000;
  harness.sweepEpisodes(sweepAt, 600_000);

  assert.ok(harness.sandbox._memdaHistoryCatchUpEpisodes.has('survivor'),
    'an episode touched 8 minutes ago survives the sweep');
  assert.equal(harness.sandbox._memdaHistoryCatchUpEpisodes.get('survivor').firstSeenMs, now0,
    'firstSeenMs is unchanged by the sweep');
  assert.ok(!harness.sandbox._memdaHistoryCatchUpEpisodes.has('stale'),
    'an episode touched 11 minutes ago is dropped by the sweep');
});

test('the same sweep call bounds the cursor-expired sample map', async () => {
  const now0 = NOW_MS;
  const harness = createHarness({ now: () => now0 });
  harness.sandbox._noteMemdaHistoryCursorExpired('cursor-survivor', {});
  harness.sandbox._noteMemdaHistoryCursorExpired('cursor-stale', {});
  assert.equal(harness.sandbox._memdaHistoryCursorExpiredDiagnosticAt.size, 2);

  const sweepAt = now0 + 11 * 60_000;
  harness.sweepEpisodes(sweepAt, 600_000);

  assert.equal(harness.sandbox._memdaHistoryCursorExpiredDiagnosticAt.size, 0,
    'both entries are older than the idle TTL and are dropped by the same sweep call');
});

// ===========================================================================
// Namespace-observation EMITTER matrix (append-only).
//
// lib/session-messages-page.js's getMemdaHistoryPage producer puts at most ONE own conditional
// observation property on a served/expiry page; server.js's two prewindowed `sendHistory` extra
// objects forward those FOUR own properties (historyViewProof / historyViewProofError /
// resumeHistoryViewProof / resumeHistoryViewProofError) and memdaHistoryPageFields copies them
// straight onto the outgoing payload. These cases drive the REAL extraction harness
// ({ realPayload: true }) and assert the final JSON STRING handed to _sendMemdaHistoryReply --
// the exact bytes ws.send would transmit -- so a silently dropped whitelist entry fails here
// rather than only on a live client.
//
// Fresh normal, stale noCache:true and expired-target remain DISTINCT lanes; every old
// cursor/mode/lifecycle/expiry value is asserted alongside the new ones. Requester-side proof or
// boot hints alone (options, never the producer) must never author an observation. This is VM
// wiring proof, not real server/network/browser evidence.
// ===========================================================================

const H1B_V2_EMITTER_OBSERVATION_FIELDS = [
  'historyViewProof', 'historyViewProofError', 'resumeHistoryViewProof', 'resumeHistoryViewProofError',
];
const H1B_V2_EMITTER_PROOF_KEYS = [
  'version', 'serverBootId', 'storeEpoch', 'canonicalSessionId',
  'view', 'population', 'historyLifetimeId', 'orderingRevision',
];
const H1B_V2_EMITTER_BOOT = '44444444-4444-4444-8444-444444444444';
const H1B_V2_EMITTER_FORGED_BOOT = '55555555-5555-4555-8555-555555555555';

function h1bV2EmitterProof(overrides = {}) {
  return {
    version: 1,
    serverBootId: H1B_V2_EMITTER_BOOT,
    storeEpoch: 'a'.repeat(32),
    canonicalSessionId: 'ctm-catchup-1',
    view: 'memda-messages-v2',
    population: 'materialized',
    historyLifetimeId: 'b'.repeat(32),
    orderingRevision: '3',
    ...overrides,
  };
}

function h1bV2EmitterObservedFields(frame) {
  return Object.keys(frame)
    .filter((key) => H1B_V2_EMITTER_OBSERVATION_FIELDS.includes(key))
    .sort();
}

// Requester-side lookalikes: every field a buggy wiring could mistake for the producer's own
// observation. Nothing here may ever reach a frame the producer did not observe.
function h1bV2EmitterForgedOptions(extra = {}) {
  return {
    limit: 20,
    serverBootId: H1B_V2_EMITTER_FORGED_BOOT,
    historyReaderContext: { serverBootId: H1B_V2_EMITTER_FORGED_BOOT },
    requestedHistoryViewProof: { view: 'forged', population: 'absent' },
    historyViewProof: { view: 'forged', population: 'absent' },
    historyViewProofError: 'forged_error',
    resumeHistoryViewProof: { view: 'forged', population: 'absent' },
    resumeHistoryViewProofError: 'forged_error',
    ...extra,
  };
}

test('emitter: a served fresh frame, a stale noCache frame and a fixed getter-fault frame each carry exactly their own observation field, while an unobserved window emits none', async () => {
  const proof = h1bV2EmitterProof();
  const lanes = [
    {
      name: 'fresh served',
      // No enrolled source cursor: the fixture window is settled, so the fresh lane serves it.
      harness: {},
      window: () => v2Window({ historyViewProof: { ...proof } }),
      options: () => h1bV2EmitterForgedOptions(),
      source: 'memda-session-rows',
      observed: ['historyViewProof'],
      assertOld: (frame) => {
        assert.equal(frame.cursorStale, undefined, 'a served page carries no cursorStale');
        assert.equal(frame.stale, undefined, 'a fresh page is not stale');
        assert.equal(frame.result.status, 'ok');
        assert.equal(frame.result.reason, 'complete');
        assert.deepEqual(frame.timeline, { identity: null, generation: 0, freshness: 'durable', observedAt: null });
      },
    },
    {
      name: 'stale noCache',
      // A measured source-cursor lag plus noCache:true keeps this the stale lane, distinct from
      // the settled fresh lane above.
      harness: { cursor: lagCursor() },
      window: () => v2Window({ sourceAuthority: 'v2-partial', historyViewProof: { ...proof } }),
      options: () => h1bV2EmitterForgedOptions({ noCache: true }),
      source: 'memda-session-rows-syncing',
      observed: ['historyViewProof'],
      assertOld: (frame) => {
        assert.equal(frame.stale, true, 'the stale noCache lane keeps its old stale marker');
        assert.equal(frame.cacheFresh, false, 'the stale noCache lane keeps its old cacheFresh marker');
        assert.equal(frame.result.status, 'degraded');
        assert.equal(frame.result.reason, 'rows_behind');
        assert.equal(frame.timeline.freshness, 'catching_up');
      },
    },
    {
      name: 'fixed getter fault',
      harness: {},
      window: () => v2Window({ historyViewProof: null, historyViewProofError: 'namespace_read_failed' }),
      options: () => h1bV2EmitterForgedOptions(),
      source: 'memda-session-rows',
      observed: ['historyViewProof', 'historyViewProofError'],
      assertOld: (frame) => {
        assert.equal(frame.result.status, 'ok', 'an absorbed observation fault still serves usable content');
        assert.equal(frame.cursorStale, undefined);
        assert.equal(frame.historyViewProof, null, 'the fixed fault marker keeps its own null');
        assert.equal(frame.historyViewProofError, 'namespace_read_failed');
      },
    },
  ];

  for (const lane of lanes) {
    const harness = createHarness({ ...lane.harness, realPayload: true });
    harness.setFixtureWindow(lane.window());
    // Deliberately no abortController: the newest-page open-turn card is an unrelated enhancement
    // that would read the fixture JSONL, so this case pins the page lane without it.
    harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId });

    // eslint-disable-next-line no-await-in-loop
    const ok = await harness.send(harness.source.ctmSessionId, lane.options());

    assert.equal(ok, true, `${lane.name}: the send is accepted`);
    assert.equal(harness.wireFrames.length, 1, `${lane.name}: exactly one wire frame`);
    const frame = JSON.parse(harness.wireFrames[0]);
    // Every old page/cursor/mode/lifecycle value is untouched ...
    assert.equal(frame.contractVersion, 2, `${lane.name}: the old contract version`);
    assert.equal(frame.type, 'memda-history');
    assert.equal(frame.id, harness.source.ctmSessionId);
    assert.equal(frame.source, lane.source, `${lane.name}: the lane's own old source label`);
    assert.equal(frame.messages.length, 20);
    assert.equal(frame.total, 20);
    assert.equal(frame.hasMore, false);
    assert.equal(frame.offset, 0);
    assert.equal(frame.mode, 'replace');
    lane.assertOld(frame);
    // ... and exactly this lane's own observation fields ride along.
    assert.deepEqual(h1bV2EmitterObservedFields(frame), [...lane.observed].sort(),
      `${lane.name}: exactly this lane's own observation fields`);
    for (const field of H1B_V2_EMITTER_OBSERVATION_FIELDS) {
      if (lane.observed.includes(field)) continue;
      assert.equal(Object.hasOwn(frame, field), false, `${lane.name}: ${field} never reaches the wire`);
    }
    if (Object.hasOwn(frame, 'historyViewProof') && frame.historyViewProof !== null) {
      assert.deepEqual(Object.keys(frame.historyViewProof), H1B_V2_EMITTER_PROOF_KEYS,
        `${lane.name}: the eight persisted scalars survive the wire in order`);
      assert.deepEqual(frame.historyViewProof, proof, `${lane.name}: the producer's own proof value`);
      assert.notEqual(frame.historyViewProof.serverBootId, H1B_V2_EMITTER_FORGED_BOOT,
        `${lane.name}: the requester's boot hint never authors the proof`);
    }
  }

  // Absent-legacy control: a window the producer never observed, asked for with the loudest
  // possible requester hints, still emits no observation field at all.
  const legacy = createHarness({ realPayload: true });
  legacy.setFixtureWindow(v2Window());
  legacy.sessions.set(legacy.source.ctmSessionId, { id: legacy.source.ctmSessionId });
  const legacyOk = await legacy.send(legacy.source.ctmSessionId, h1bV2EmitterForgedOptions());
  assert.equal(legacyOk, true);
  assert.equal(legacy.wireFrames.length, 1);
  const legacyFrame = JSON.parse(legacy.wireFrames[0]);
  assert.equal(legacyFrame.messages.length, 20, 'the real content is still served');
  assert.equal(legacyFrame.total, 20);
  assert.equal(legacyFrame.mode, 'replace');
  assert.equal(legacyFrame.source, 'memda-session-rows');
  assert.equal(legacyFrame.result.status, 'ok');
  assert.deepEqual(h1bV2EmitterObservedFields(legacyFrame), [],
    'an unobserved window emits no observation field, however loud the requester hints are');
});

test('emitter expiry target: a fresh-lane and a stale-lane cursor expiry forward resumeHistoryViewProof only, keeping every old expiry value', async () => {
  const target = h1bV2EmitterProof({ orderingRevision: '5', view: 'memda-messages-v2' });
  const lanes = [
    {
      name: 'fresh append expiry',
      options: () => ({ mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20 }),
      source: 'memda-session-rows',
    },
    {
      name: 'stale noCache append expiry',
      options: () => ({ mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20, noCache: true }),
      source: 'memda-session-rows-syncing',
    },
  ];

  for (const lane of lanes) {
    const harness = createHarness({ cursor: lagCursor(), realPayload: true });
    harness.setFixtureWindow(expiredDelta({ resumeHistoryViewProof: { ...target } }));
    // No abortController: see the served-lane case above (the open-turn card is not this claim).
    harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId });

    // eslint-disable-next-line no-await-in-loop
    const ok = await harness.send(harness.source.ctmSessionId, lane.options());

    assert.equal(ok, true, `${lane.name}: the send is accepted`);
    assert.equal(harness.wireFrames.length, 1, `${lane.name}: exactly one wire frame`);
    const frame = JSON.parse(harness.wireFrames[0]);
    // The existing expiry contract is asserted unchanged by the shared helper ...
    assertExpiryWireFrame(frame);
    // ... plus the values only the emitted frame can show.
    assert.equal(frame.messages.length, 0, `${lane.name}: an expiry serves no rows`);
    assert.equal(frame.mode, 'append', `${lane.name}: the requested append mode is retained`);
    assert.equal(frame.total, 20);
    assert.equal(frame.source, lane.source, `${lane.name}: the lane's own old source label`);
    assert.equal(frame.id, harness.source.ctmSessionId);
    assert.equal(frame.result.transient, true);
    assert.equal(frame.result.reason, 'cursor_expired');
    // An expiry is an observed TARGET: only the resume field, never a resident proof.
    assert.deepEqual(h1bV2EmitterObservedFields(frame), ['resumeHistoryViewProof'],
      `${lane.name}: exactly the resume field reaches the wire`);
    assert.deepEqual(frame.resumeHistoryViewProof, target, `${lane.name}: the target names the real namespace`);
    assert.deepEqual(Object.keys(frame.resumeHistoryViewProof), H1B_V2_EMITTER_PROOF_KEYS);
    assert.equal(Object.hasOwn(frame, 'historyViewProof'), false,
      `${lane.name}: an expiry target never claims resident proof`);
    assert.equal(Object.hasOwn(frame, 'historyViewProofError'), false);
    assert.equal(Object.hasOwn(frame, 'resumeHistoryViewProofError'), false);
  }

  // Fixed target-getter failure on BOTH lanes: the producer's already-decided target outcome
  // (own null + the fixed marker) must survive the wire unchanged, with the same old expiry
  // contract and still no served field. No new outcome/status policy is invented here.
  const faultLanes = [
    {
      name: 'fresh append expiry target-getter fault',
      options: () => ({ mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20 }),
      source: 'memda-session-rows',
    },
    {
      name: 'stale noCache append expiry target-getter fault',
      options: () => ({ mode: 'append', after: 'row-3', projectionEpoch: 1, limit: 20, noCache: true }),
      source: 'memda-session-rows-syncing',
    },
  ];

  for (const lane of faultLanes) {
    const harness = createHarness({ cursor: lagCursor(), realPayload: true });
    harness.setFixtureWindow(expiredDelta({
      resumeHistoryViewProof: null,
      resumeHistoryViewProofError: 'namespace_read_failed',
    }));
    harness.sessions.set(harness.source.ctmSessionId, { id: harness.source.ctmSessionId });

    // eslint-disable-next-line no-await-in-loop
    const ok = await harness.send(harness.source.ctmSessionId, lane.options());

    assert.equal(ok, true, `${lane.name}: the send is accepted`);
    assert.equal(harness.wireFrames.length, 1, `${lane.name}: exactly one wire frame`);
    const frame = JSON.parse(harness.wireFrames[0]);
    assertExpiryWireFrame(frame);
    assert.equal(frame.messages.length, 0, `${lane.name}: a faulted target still serves no rows`);
    assert.equal(frame.mode, 'append');
    assert.equal(frame.total, 20);
    assert.equal(frame.source, lane.source, `${lane.name}: the lane's own old source label`);
    assert.equal(frame.result.transient, true);
    assert.equal(frame.result.reason, 'cursor_expired');
    assert.deepEqual(h1bV2EmitterObservedFields(frame),
      ['resumeHistoryViewProof', 'resumeHistoryViewProofError'],
      `${lane.name}: exactly the target field plus its fixed marker reach the wire`);
    assert.equal(frame.resumeHistoryViewProof, null, `${lane.name}: the fixed target keeps its own null`);
    assert.equal(frame.resumeHistoryViewProofError, 'namespace_read_failed');
    assert.equal(Object.hasOwn(frame, 'historyViewProof'), false,
      `${lane.name}: no served proof on a faulted target`);
    assert.equal(Object.hasOwn(frame, 'historyViewProofError'), false,
      `${lane.name}: no served failure marker on a faulted target`);
  }
});
