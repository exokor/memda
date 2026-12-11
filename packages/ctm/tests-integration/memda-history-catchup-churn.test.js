'use strict';

// The contract test proved the
// lag-only catch-up mechanism holds for individual, hand-built fixtures. This meta-test
// proves it holds under a REALISTIC APPENDING WRITER: a session whose JSONL keeps
// growing while the importer only lands in periodic (coalesced) sweeps, driven through
// hundreds of requests, some with `force:true` (the fresh lane) and some with
// `noCache:true` (the deliberate stale-lane skip a client's auto-retry uses). The
// concern under test is the "no treadmill" property this whole mechanism exists for:
// a running turn must not flood 'memda-history-degraded' diagnostics, must not double-read
// the same window, and must not re-trigger a catch-up import on every single request once
// the turn closes.
//
// Per the controller's ledger pre-flight (row 8), this drives the reply builder
// in-process through the same vm-extracted harness built
// (tests/memda-history-catchup-contract.test.js) -- no real WebSocket. The harness is
// duplicated (not imported) here deliberately: the contract test file is not a module
// and this file makes no production-code changes, so the safest, most isolated way to
// reuse the seam is to copy the same extraction/stub pattern into this new file rather
// than refactor the existing test file's internals.
//
// No real timers are used anywhere in this file. Every "second" of simulated writer/
// importer/turn activity is driven by an explicit `now` variable this test controls
// directly (the same pattern tests/memda-history-catchup-contract.test.js already uses)
// -- so the whole file, despite simulating 20s and 70s of session
// activity, finishes in a fraction of a real second.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { catchUpKind, isRenderableMemdaHistoryWindow, shouldCatchUpMemdaHistoryWindow } = require('../lib/memda-history-hydration');
const { projectionLagFromCursor } = require('../lib/memda-projection-lag');
const { createHistoryLaneBudget, classifyReadPoolMiss } = require('../lib/memda-history-request-contract');

const rootDir = path.join(__dirname, '..');
const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + fs.readFileSync(path.join(rootDir, 'lib', 'memda-history-serve.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/").replace(/require\('\.\.\/public\//g, "require('./public/") + '\n' + fs.readFileSync(path.join(rootDir, 'lib', 'memda-row-history.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/");

function sandboxRequire(id) {
  if (id.startsWith('.')) return require(path.join(rootDir, id));
  return require(id);
}

// Same extraction as tests/memda-history-catchup-contract.test.js's createHarness --
// see that file's "Harness notes" for the full rationale.
//
// `realSchedule` (default false, used only by the churn test below): instead of a
// plain call-recorder stub for `_scheduleMemdaSessionRowsCatchUp`, extracts the REAL
// function verbatim from server.js (same pattern as the other extracted functions)
// together with a real `_memdaRowsCatchUpInFlight` Set, so the actual per-SESSION
// (not per-reason) in-flight guard that gates re-entrant catch-up imports in
// production is the thing under test, not a hand-built substitute. Only its own
// dependencies are stubbed: `requestTargetedConversationImport` (records every call
// and returns a Promise the test resolves explicitly -- modeling a real import that
// takes an arbitrary, test-controlled amount of time), `_notifyConversationUpdated`,
// `telemetry.track`, and `setTimeout` (the real function's `setTimeout(fn, 0)` fire-
// and-forget wrapper collapses to a synchronous same-tick invocation of `fn` here --
// no real timer, no simulated delay, since production doesn't await this call site
// either and the real 0ms delay carries no information worth modeling).
//
// The stall meta-test deliberately keeps the OLD plain-recorder stub (realSchedule
// left false): its concern is the escalation rate limit *inside* `_noteMemdaHistoryCatchUp`
// itself (`lastStallLoggedAt >= 300_000`), which does not depend on the scheduler's own
// dedup -- mixing the real Set into that test would additionally exercise the SAME
// cross-reason interaction the churn test's dedicated scenario below covers on its own
// (the stall test's `'memda-history-catchup'` call at t=0 would occupy the real Set for
// the rest of that test, since it's never resolved there, silently changing what the
// stall test measures without adding coverage this file doesn't already have).
function createHarness({ now = () => Date.now(), realSchedule = false } = {}) {
  const offthreadReadCalls = [];
  const scheduleCatchUpCalls = [];
  const diagnosticCalls = [];
  const payloadExtraCalls = [];
  const errorCalls = [];
  const importCalls = [];
  const pendingImports = [];
  const source = {
    ctmSessionId: 'ctm-churn-1',
    agentSessionId: 'memda-agent-churn-1',
    jsonlPath: '/private/memda-churn.jsonl',
  };

  const fnSources = [
    extractFunctionSource(serverSource, '_sendMemdaSessionHistory').text,
    extractFunctionSource(serverSource, '_memdaRowHistoryForCtmId').text,
    extractFunctionSource(serverSource, '_memdaSessionRowsFreshness').text,
    extractFunctionSource(serverSource, '_memdaOpenTurnActivityForNewestPage').text,
    extractFunctionSource(serverSource, '_noteMemdaHistoryCatchUp').text,
    extractFunctionSource(serverSource, '_resetMemdaHistoryCatchUpEpisode').text,
    ...(realSchedule ? [extractFunctionSource(serverSource, '_scheduleMemdaSessionRowsCatchUp').text] : []),
  ].join('\n');

  const sandbox = {
    catchUpKind,
    isRenderableMemdaHistoryWindow,
    shouldCatchUpMemdaHistoryWindow,
    projectionLagFromCursor,
    createHistoryLaneBudget,
    classifyReadPoolMiss,
    _memdaHistoryCatchUpEpisodes: new Map(),
    _offthreadRead: async ({ op, payload, onSuccess, onFail }) => {
      offthreadReadCalls.push({ op, payload });
      if (op !== 'getMemdaHistoryWindow') throw new Error(`unexpected offthread op ${op}`);
      const fixture = sandbox.__fixtureWindow;
      if (fixture && fixture.__miss) return onFail(Object.assign(new Error('stub miss'), { code: fixture.__missCode }));
      const window = fixture ? { ...fixture } : fixture;
      return onSuccess(window);
    },
    rowCursorRegistry: { get: () => null },
    recordSessionDiagnostic: (id, kind, data) => diagnosticCalls.push({ id, kind, data }),
    // Real-schedule mode: `_memdaRowsCatchUpInFlight` is server.js's actual module-level
    // Set (a `new Set()` literal carries no logic to extract -- only the function's own
    // body, extracted above, is what's under test). `setTimeout`/`requestTargetedConversationImport`/
    // `_notifyConversationUpdated`/`telemetry` below are its only other free variables.
    ...(realSchedule
      ? {
        _memdaRowsCatchUpInFlight: new Set(),
        setTimeout: (fn) => { fn(); return {}; },
        requestTargetedConversationImport: (ctmSessionId, reason) => new Promise((resolve) => {
          const record = { ctmSessionId, reason, resolved: false };
          importCalls.push(record);
          pendingImports.push({ record, resolve });
        }),
        _notifyConversationUpdated: () => {},
        telemetry: { track: () => {} },
      }
      : { _scheduleMemdaSessionRowsCatchUp: (src, reason) => { scheduleCatchUpCalls.push({ source: src, reason }); return true; } }),
    _resolveMemdaHistorySourceOffThread: async () => source,
    // _memdaRowHistoryForCtmId
    // now also calls the SYNC _resolveMemdaHistorySource (not just the off-thread variant) to
    // check for a proven-empty-but-non-empty-transcript miss. `source.jsonlPath` here
    // ('/private/memda-churn.jsonl') never exists on disk, so inspectMemdaTranscriptFile inside
    // detectMemdaProjectionEmptyMiss returns null and this check is a no-op for every
    // scenario in this file — same as before its introduction.
    _resolveMemdaHistorySource: () => source,
    // The extracted _memdaRowHistoryForCtmId source now references
    // _loadMemdaHistoryOffThread as a free variable (passed into detectMemdaProjectionEmptyMiss
    // only on the allowStale/stale-lane call) -- every fixture in this file uses a non-empty
    // v2Window(), so detectMemdaProjectionEmptyMiss's total>0||hasRows guard always short-
    // circuits before this would ever be invoked; stub it only so the reference resolves.
    _loadMemdaHistoryOffThread: async () => null,
    _sendMemdaHistoryReply: () => true,
    _sendMemdaHistoryErrorFrame: () => {},
    _memdaHistoryCorrelationFields: () => ({}),
    _memdaHistoryPayload: (session, messages, options, extra) => {
      payloadExtraCalls.push(extra);
      return { messages, extra };
    },
    _perfTracker: { runSyncProbed: (_name, fn) => fn() },
    _memdaPromptEntriesForSessionUi: () => [],
    _memdaHistoryForReview: (rows) => (Array.isArray(rows) ? rows : []),
    _scheduleMemdaProjectionRepair: () => {},
    _reportMemdaFreshnessReadKeyMismatch: () => {},
    _noteMemdaHistoryReadMiss: () => {},
    errorSink: { report: () => {} },
    dbModule: { getDbPath: () => '/tmp/ctm-churn-test.db' },
    _memdaHistoryMigrationRuntime: undefined,
    CTM_SESSION_ROWS_ENABLED: true,
    CTM_CONV_TAIL_TRUTH: true,
    MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES: 500,
    _memdaHistoryWindowBreaker: null,
    // Production convention: handleMemdaHistoryRequest passes the session id STRING.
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
`, sandbox);

  return {
    sandbox,
    source,
    sessions: sandbox.sessions,
    send: (session, options) => sandbox.sendHistory({ readyState: 1 }, session, options),
    setFixtureWindow: (window) => { sandbox.__fixtureWindow = window; },
    offthreadReadCalls,
    scheduleCatchUpCalls,
    diagnosticCalls,
    payloadExtraCalls,
    errorCalls,
    // realSchedule-mode only: every requestTargetedConversationImport call the real
    // _scheduleMemdaSessionRowsCatchUp made it through to (i.e. NOT suppressed by the
    // real in-flight Set), and a way to resolve them (simulating the import completing).
    importCalls,
    resolveAllPendingImports: (result = { imported: 0, hasMore: false }) => {
      const toResolve = pendingImports.splice(0, pendingImports.length);
      for (const p of toResolve) { p.record.resolved = true; p.resolve(result); }
    },
  };
}

// Real Node macrotask flush -- lets every microtask hop inside the real, extracted
// `_scheduleMemdaSessionRowsCatchUp`'s fire-and-forget async body (the try/await/finally
// chain that eventually deletes the in-flight Set key) actually run before the next
// synchronous assertion, after `resolveAllPendingImports()` settles its promise. This is
// real Node scheduling in the OUTER test process, not the sandboxed fake clock.
function flushMicrotasks() {
  return new Promise((resolve) => { setImmediate(resolve); });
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

const NOW_MS = 1_800_000_000_000;

function lastOf(arr) {
  return arr.length ? arr[arr.length - 1] : undefined;
}

test('churn: an appending writer + coalescing importer under 220 mixed requests never floods degraded diagnostics, never double-reads, and stops re-scheduling once the turn closes (against the REAL in-flight guard)', async () => {
  const BASE_OFFSET = 400_000;
  const WRITE_BYTES = 512;
  const RESIDUAL_BYTES = 1024; // nonzero on purpose: keeps ONE continuous lag episode for the
  // whole run (a momentary lagBytes===0 at an import tick would reset the episode and turn
  // this into a multi-episode test, which is not what "the same appending writer" is meant to
  // exercise) -- lag still oscillates roughly between ~1KB (just after an import) and ~11KB
  // (just before the next one), which is the "0..~10KB" swing described above.
  const TICK_MS = 100;
  const TOTAL_TICKS = 200; // 200 * 100ms = 20_000ms
  const IMPORT_EVERY_TICKS = 20; // 20 * 100ms = 2_000ms
  const TURN_CLOSE_AT_MS = 15_000;

  let now = NOW_MS;
  let jsonlSize = BASE_OFFSET;
  let cursorOffset = BASE_OFFSET;
  let importedAtMs = NOW_MS;

  const harness = createHarness({ now: () => now, realSchedule: true });
  harness.setFixtureWindow(v2Window());
  const { ctmSessionId, agentSessionId } = harness.source;
  harness.sandbox.rowCursorRegistry.get = (id) => (
    (id === ctmSessionId || id === agentSessionId)
      ? { jsonlSize, jsonlMtimeMs: now, cursorOffset, rowMaxTimestamp: importedAtMs, rowCount: 20 }
      : null
  );

  const sessionId = ctmSessionId;
  let forceReads = 0;
  let noCacheCalls = 0;
  const catchupDiagTimestamps = [];

  // NoCache calls are placed entirely inside the first 10s (all while the turn is still
  // OPEN, ticks 5..100 every 5 ticks = 20 calls), each resolved immediately after it's
  // issued. This is deliberate: with the REAL per-SESSION `_memdaRowsCatchUpInFlight` Set,
  // an unresolved 'memda-history-attach' import (the noCache lane's own unconditional
  // schedule call) would occupy the SAME key the post-turn-close 'memda-history-catchup'
  // import needs -- exactly the cross-reason interaction the dedicated test below proves
  // on its own. Keeping this test's noCache traffic resolved-and-clear before the turn
  // ever closes isolates THIS test's concern (does the catch-up lifecycle itself behave
  // under churn) from that separate, real interaction (which this test does not need to
  // also exercise to prove its own claims).
  const NOCACHE_TICKS = new Set(Array.from({ length: 20 }, (_, i) => (i + 1) * 5));

  for (let tick = 1; tick <= TOTAL_TICKS; tick += 1) {
    const elapsedMs = tick * TICK_MS;
    now = NOW_MS + elapsedMs;
    jsonlSize += WRITE_BYTES;
    if (tick % IMPORT_EVERY_TICKS === 0) {
      cursorOffset = Math.max(BASE_OFFSET, jsonlSize - RESIDUAL_BYTES);
      importedAtMs = now;
    }
    const turnOpenNow = elapsedMs <= TURN_CLOSE_AT_MS;
    harness.sessions.set(sessionId, turnOpenNow ? { id: sessionId, abortController: {} } : { id: sessionId });

    // --- force:true request (fresh lane; the treadmill/"no double read" concern) ---
    const readsBefore = harness.offthreadReadCalls.length;
    const degradedBefore = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded').length;
    const catchupBefore = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup').length;
    const importCatchupBefore = harness.importCalls.filter((c) => c.reason === 'memda-history-catchup').length;

    // eslint-disable-next-line no-await-in-loop
    const ok = await harness.send(sessionId, { limit: 20, force: true });
    assert.equal(ok, true, `force request at tick ${tick} must succeed`);

    const readsDelta = harness.offthreadReadCalls.length - readsBefore;
    assert.equal(readsDelta, 1, `force request at tick ${tick} must do exactly one getMemdaHistoryWindow read (no double read)`);
    forceReads += 1;

    const degradedAfter = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded').length;
    assert.equal(degradedAfter, degradedBefore, `force request at tick ${tick} must never record memda-history-degraded`);

    const catchupAfter = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup').length;
    if (catchupAfter > catchupBefore) catchupDiagTimestamps.push(now);

    const importCatchupAfter = harness.importCalls.filter((c) => c.reason === 'memda-history-catchup').length;
    if (turnOpenNow) {
      assert.equal(importCatchupAfter, importCatchupBefore,
        `an open turn (tick ${tick}, elapsed ${elapsedMs}ms) must never trigger a memda-history-catchup import`);
    }

    // --- noCache:true request (the regression pin: still skips the fresh lane) ---
    if (NOCACHE_TICKS.has(tick)) {
      // eslint-disable-next-line no-await-in-loop
      const nOk = await harness.send(sessionId, { limit: 20, noCache: true });
      assert.equal(nOk, true, `noCache request at tick ${tick} must succeed`);
      noCacheCalls += 1;
      const nReply = lastOf(harness.payloadExtraCalls);
      assert.equal(nReply.degraded, true,
        'a noCache request must still take the stale lane (degraded:true), never the fresh lane');
      // Resolve this noCache request's 'memda-history-attach' import immediately so the
      // REAL in-flight Set is clear again before the next tick (see the comment above).
      harness.resolveAllPendingImports();
      // eslint-disable-next-line no-await-in-loop
      await flushMicrotasks();
    }
  }

  assert.equal(forceReads, 200, 'all 200 force requests were issued');
  assert.equal(noCacheCalls, 20, 'all 20 noCache requests were issued');

  // Zero memda-history-degraded diagnostics from the 200 force requests. Every
  // memda-history-degraded diagnostic recorded across the whole run must be attributable to
  // one of the 20 noCache (stale-lane) requests -- exactly 20, one per call, reason
  // 'unknown_miss' (noCache never sets rowHistory.__miss on the fresh lane, since it skips it).
  const degradedDiag = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-degraded');
  assert.equal(degradedDiag.length, 20, 'every memda-history-degraded diagnostic must come from a noCache request, none from force');
  for (const d of degradedDiag) assert.equal(d.data.reason, 'unknown_miss');

  // <= 1 memda-history-catchup diagnostic per 30s window; our whole run is 20s, so
  // the sampling window is never crossed and exactly one row is expected. Assert <= 2 (the
  // brief's stated bound if a real clock crossed a 30s boundary) and that any two consecutive
  // rows are >= 30s apart.
  const catchupDiag = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup');
  assert.ok(catchupDiag.length >= 1 && catchupDiag.length <= 2,
    `expected 1 (or 2 at a 30s boundary) memda-history-catchup diagnostics, got ${catchupDiag.length}`);
  assert.equal(catchupDiagTimestamps.length, catchupDiag.length);
  for (let i = 1; i < catchupDiagTimestamps.length; i += 1) {
    assert.ok(catchupDiagTimestamps[i] - catchupDiagTimestamps[i - 1] >= 30_000,
      'consecutive memda-history-catchup diagnostics must be >= 30s apart');
  }

  // Against the REAL `_memdaRowsCatchUpInFlight` Set (not a hand-built stub): the
  // 20 noCache-driven 'memda-history-attach' imports each ran to completion (none
  // suppressed -- the Set was always clear when they fired, per the comment above), and
  // exactly ONE 'memda-history-catchup' import fired for this one continuous lag episode,
  // strictly after the turn closed -- proving both "never while open" (already re-asserted
  // per-tick above) and "at most once per lag episode after it closes" against production's
  // real dedup, not a substitute.
  const attachImports = harness.importCalls.filter((c) => c.reason === 'memda-history-attach');
  assert.equal(attachImports.length, 20, 'every noCache-driven attach import ran (none suppressed by a stale in-flight entry)');
  const catchupImports = harness.importCalls.filter((c) => c.reason === 'memda-history-catchup');
  assert.equal(catchupImports.length, 1,
    'a lag-only catch-up import must be scheduled at most once per lag episode after the turn closes (real in-flight Set)');

  // After the writer stops and the cursor fully catches up, the next force request
  // returns settled:true with catchingUp absent/false.
  cursorOffset = jsonlSize;
  now += 1_000;
  const finalOk = await harness.send(sessionId, { limit: 20, force: true });
  assert.equal(finalOk, true);
  const finalReply = lastOf(harness.payloadExtraCalls);
  assert.equal(finalReply.settled, true, 'once the cursor fully catches up, the next reply must be settled');
  assert.ok(finalReply.catchingUp === false || finalReply.catchingUp === undefined,
    'once the cursor fully catches up, catchingUp must be absent or false');
});

test('churn: cross-reason interaction — a still-in-flight noCache attach import suppresses the catch-up schedule entirely (observed production behaviour, documented not fixed)', async () => {
  // server.js's real `_memdaRowsCatchUpInFlight` Set is keyed by
  // `source.ctmSessionId` ONLY -- it has no idea "memda-history-attach" (the noCache
  // lane's own unconditional catch-up-import trigger) and "memda-history-catchup" (the
  // lag-episode lifecycle's own trigger) are different reasons. If an attach import is
  // still running when a later request would otherwise schedule the catch-up escalation,
  // the SAME key is already occupied and the catch-up schedule call is a silent no-op --
  // no new import, no error, nothing observably different in the reply. This is real,
  // pre-existing production behaviour this change did not introduce and is not fixing (no
  // production code changes) -- it is asserted here as OBSERVED truth, not papered over
  // with a stub that would hide it. See the change's fix report "Concerns" section for what
  // this implies upstream.
  const BASE_OFFSET = 600_000;
  const LAG_BYTES = 4_096;
  let now = NOW_MS;
  const cursor = () => ({
    jsonlSize: BASE_OFFSET + LAG_BYTES,
    jsonlMtimeMs: now,
    cursorOffset: BASE_OFFSET,
    rowMaxTimestamp: now - 3_000,
    rowCount: 20,
  });

  const harness = createHarness({ now: () => now, realSchedule: true });
  harness.setFixtureWindow(v2Window());
  const { ctmSessionId, agentSessionId } = harness.source;
  harness.sessions.set(ctmSessionId, { id: ctmSessionId }); // turn closed throughout
  harness.sandbox.rowCursorRegistry.get = (id) => (
    (id === ctmSessionId || id === agentSessionId) ? cursor() : null
  );

  // A noCache request starts an 'memda-history-attach' import and it is deliberately
  // left UNRESOLVED (simulating an import that is still genuinely running).
  const attachOk = await harness.send(ctmSessionId, { limit: 20, noCache: true });
  assert.equal(attachOk, true);
  assert.equal(harness.importCalls.length, 1);
  assert.equal(harness.importCalls[0].reason, 'memda-history-attach');
  assert.equal(harness.importCalls[0].resolved, false, 'the attach import is still in flight');

  // A force request for the SAME session, same lag, turn still closed: this is exactly
  // the shape that would otherwise schedule a 'memda-history-catchup' import.
  now += 1_000;
  const forceOk = await harness.send(ctmSessionId, { limit: 20, force: true });
  assert.equal(forceOk, true);

  // OBSERVED (not asserted-as-desired) production behaviour: no new import call at all --
  // the real per-session Set is still occupied by the still-in-flight attach import, so
  // `_scheduleMemdaSessionRowsCatchUp(source, 'memda-history-catchup')` returned false
  // without enqueueing anything.
  assert.equal(harness.importCalls.length, 1, 'no NEW import call was made -- suppressed by the still-in-flight attach import sharing the same per-session key');
  assert.equal(harness.importCalls.filter((c) => c.reason === 'memda-history-catchup').length, 0,
    'the catch-up escalation never actually enqueues while a same-session attach import is still in flight');

  // The diagnostic itself is unaffected (the sampling is independent of the scheduler) --
  // the lifecycle is still visible to an operator even though the import silently no-oped.
  const catchupDiag = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup');
  assert.equal(catchupDiag.length, 1);
});

test('stall meta-test: a held importer escalates exactly once past 60s, then resets cleanly once the cursor catches up', async () => {
  const BASE_OFFSET = 500_000;
  let now = NOW_MS;
  let jsonlSize = BASE_OFFSET + 4_096; // writer appends 4KB once
  let cursorOffset = BASE_OFFSET; // importer held -- cursorOffset never advances

  const harness = createHarness({ now: () => now });
  harness.setFixtureWindow(v2Window());
  const { ctmSessionId, agentSessionId } = harness.source;
  harness.sessions.set(ctmSessionId, { id: ctmSessionId }); // turn closed throughout
  harness.sandbox.rowCursorRegistry.get = (id) => (
    (id === ctmSessionId || id === agentSessionId)
      ? { jsonlSize, jsonlMtimeMs: now, cursorOffset, rowMaxTimestamp: NOW_MS, rowCount: 20 }
      : null
  );

  for (let elapsed = 0; elapsed <= 70_000; elapsed += 10_000) {
    now = NOW_MS + elapsed;
    // eslint-disable-next-line no-await-in-loop
    await harness.send(ctmSessionId, { limit: 20 });
  }

  assert.equal(harness.errorCalls.length, 1, 'exactly one stall console.error line across the 70s / 8 requests');
  assert.match(harness.errorCalls[0][0], /\[memda-history\] catch-up stalled/);
  const stalledSchedules = harness.scheduleCatchUpCalls.filter((c) => c.reason === 'memda-history-catchup-stalled');
  assert.equal(stalledSchedules.length, 1, 'exactly one memda-history-catchup-stalled schedule call');

  const episodeDiagBeforeReset = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup');
  assert.ok(episodeDiagBeforeReset.length >= 1);
  const firstFirstSeenMs = episodeDiagBeforeReset[0].data.firstSeenMs;

  // The cursor catches up fully -- the lag closes.
  cursorOffset = jsonlSize;
  now += 5_000;
  const caughtUpOk = await harness.send(ctmSessionId, { limit: 20 });
  assert.equal(caughtUpOk, true);
  const caughtUpReply = lastOf(harness.payloadExtraCalls);
  assert.equal(caughtUpReply.settled, true);
  assert.ok(caughtUpReply.catchingUp === false || caughtUpReply.catchingUp === undefined);

  // A fresh lag episode afterwards must record its OWN diagnostic with a LATER firstSeenMs --
  // proof the per-session stall/catch-up bookkeeping was actually reset, not merely idle.
  jsonlSize += 2_048;
  now += 1_000;
  await harness.send(ctmSessionId, { limit: 20 });
  const episodeDiagAfterReset = harness.diagnosticCalls.filter((d) => d.kind === 'memda-history-catchup');
  assert.equal(episodeDiagAfterReset.length, episodeDiagBeforeReset.length + 1,
    'a new lag episode after the reset records its own new diagnostic row');
  const newFirstSeenMs = lastOf(episodeDiagAfterReset).data.firstSeenMs;
  assert.ok(newFirstSeenMs > firstFirstSeenMs, 'the new episode gets a later firstSeenMs, proving the bookkeeping reset');
});
