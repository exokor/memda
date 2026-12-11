'use strict';

// Circuit breaker for the off-thread recent-sessions rebuild: after `degradeAfter`
// consecutive failures it OPENS for `cooldownMs` (caller skips the off-thread attempt,
// serving SWR instead of timing out into a cold main build); a success CLOSES it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
// Lib/recent-sessions-breaker.js — a back-compat alias with
// zero remaining production requirers (server.js/server/boot.js/lib/resume-admission.js all
// require the canonical lib/readpool-breaker.js directly) — was deleted; this file's coverage
// of createReadPoolBreaker's behavior stays, requiring the canonical module directly.
const { createReadPoolBreaker } = require('../lib/readpool-breaker');
const createRecentSessionsBreaker = createReadPoolBreaker;

test('opens only after degradeAfter consecutive failures, then stays open for the cooldown', () => {
  const b = createRecentSessionsBreaker({ degradeAfter: 2, cooldownMs: 30000 });
  assert.equal(b.isOpen(1000), false, 'closed initially');
  b.recordFailure(1000);
  assert.equal(b.isOpen(1000), false, 'one failure does not open it');
  b.recordFailure(2000);
  assert.equal(b.isOpen(2000), true, 'second consecutive failure opens it');
  assert.equal(b.isOpen(2000 + 29999), true, 'still open just before the cooldown elapses');
  assert.equal(b.isOpen(2000 + 30000), false, 'closed once the cooldown elapses (half-open)');
});

test('a success resets the failure streak and closes the breaker', () => {
  const b = createRecentSessionsBreaker({ degradeAfter: 2, cooldownMs: 30000 });
  b.recordFailure(1000);
  b.recordSuccess();
  assert.equal(b.getState().failures, 0, 'success clears the streak');
  // After a reset it again takes the FULL degradeAfter failures to re-open.
  b.recordFailure(2000);
  assert.equal(b.isOpen(2000), false, 'one failure post-reset does not re-open');
  b.recordFailure(3000);
  assert.equal(b.isOpen(3000), true, 're-opens after the streak rebuilds');
});

test('half-open: a failure right after the cooldown re-opens for another full cooldown', () => {
  const b = createRecentSessionsBreaker({ degradeAfter: 1, cooldownMs: 5000 });
  b.recordFailure(0);
  assert.equal(b.isOpen(0), true, 'degradeAfter=1 opens on the first failure');
  assert.equal(b.isOpen(5000), false, 'closed after cooldown');
  b.recordFailure(5000); // half-open probe fails
  assert.equal(b.isOpen(5000), true, 're-opens');
  assert.equal(b.isOpen(9999), true, 'for another full cooldown');
  assert.equal(b.isOpen(10000), false);
});

test('respects the degradeAfter / cooldownMs floors', () => {
  const b = createRecentSessionsBreaker({ degradeAfter: 0, cooldownMs: -5 });
  const s = b.getState();
  assert.equal(s.degradeAfter, 1, 'degradeAfter floors at 1');
  assert.equal(s.cooldownMs, 0, 'cooldownMs floors at 0');
});

const { mapRecentSessionRows, mapRecentSessionRowsCooperatively } = require('../lib/recent-catalog-query');
// Resolve the new pure owner inside its cases so existing-mapper and literal
// server regressions still execute against the pre-implementation source.
const hasCanonicalBacking = (...args) => require('../lib/recent-session-visibility').hasCanonicalBacking(...args);
const observeRecentCatalogBacking = (...args) => require('../lib/recent-session-visibility').observeRecentCatalogBacking(...args);
const shouldIncludeRecentSession = (...args) => require('../lib/recent-session-visibility').shouldIncludeRecentSession(...args);

test('row observation requires a fresh callback and overwrites prior backing markers', () => {
  const rows = [{ id: 'fixture', jsonl_path: '/missing-source', canonical_backing_observed: true }];
  assert.throws(() => observeRecentCatalogBacking(rows), /sourceExists callback is required/);
  assert.equal(rows[0].canonical_backing_observed, true, 'a rejected observation does not mutate its input');
  assert.equal(observeRecentCatalogBacking(rows, { sourceExists: () => false }), rows);
  assert.equal(rows[0].canonical_backing_observed, false);
  assert.equal(rows[0].id, 'fixture');
});

test('synchronous and cooperative catalog mappers exclude unbacked metadata stubs', async () => {
  const rows = [{ id: 'stub', title: 'Auto title', agent_sessions: [] }];
  assert.deepEqual(mapRecentSessionRows(rows).map((row) => row.sessionId), []);
  assert.deepEqual((await mapRecentSessionRowsCooperatively(rows)).map((row) => row.sessionId), []);
});

test('visibility preserves renamed starred and live rows while requiring strict backing evidence otherwise', () => {
  const session = { title: 'title' };
  assert.equal(shouldIncludeRecentSession({ id: 'rename', user_renamed: 1 }, session), true);
  assert.equal(shouldIncludeRecentSession({ id: 'star', starred: 1 }, { title: '' }), true);
  assert.equal(shouldIncludeRecentSession({ id: 'live' }, session, { liveSessionIds: new Set(['live']) }), true);
  assert.equal(hasCanonicalBacking({ canonical_backing_observed: 'true' }), false);
  assert.equal(hasCanonicalBacking({ canonical_backing_observed: {} }), false);
  assert.equal(hasCanonicalBacking({ jsonl_path: '/forged' }, { sourceExists: () => 'true' }), false);
  assert.equal(hasCanonicalBacking({ jsonl_path: '/real' }, { sourceExists: () => true }), true);
  assert.equal(hasCanonicalBacking({ agent_sessions: [{ agent_session_id: 'a', first_message: 'prompt' }] }), true);
});

test('canonical backing observes only declared source paths on existing rows', () => {
  const paths = [];
  const sourceExists = (value) => { paths.push(value); return true; };
  assert.equal(hasCanonicalBacking(null, { sourceExists }), false);
  assert.equal(hasCanonicalBacking({}, { sourceExists }), false);
  assert.equal(hasCanonicalBacking({ agent_sessions: [{ agent_session_id: 'a' }] }, { sourceExists }), false);
  assert.deepEqual(paths, [], 'missing paths are not existence observations');
  assert.equal(hasCanonicalBacking({ jsonl_path: '/declared-source' }, { sourceExists }), true);
  assert.deepEqual(paths, ['/declared-source']);
});

test('legacy guards settle visibility before filesystem observation', () => {
  let observations = 0;
  const sourceExists = () => { observations += 1; return true; };
  const titled = { title: 'Fixture' };
  for (const [row, session, options, expected] of [
    [{ id: 'untitled' }, {}, {}, false],
    [{ id: 'untitled-renamed', user_renamed: 1 }, {}, {}, false],
    [{ id: 'untitled-live' }, {}, { liveSessionIds: new Set(['untitled-live']) }, false],
    [{ id: 'starred', starred: 1 }, {}, {}, true],
    [{ id: 'renamed', user_renamed: 1 }, titled, {}, true],
    [{ id: 'live' }, titled, { liveSessionIds: new Map([['live', {}]]) }, true],
  ]) {
    assert.equal(shouldIncludeRecentSession(row, session, { ...options, sourceExists }), expected);
  }
  assert.equal(observations, 0);
});

test('canonical agent facts preserve exact legacy thresholds and identity requirements', () => {
  const backed = (agent) => hasCanonicalBacking({ agent_sessions: [agent] });
  assert.equal(backed({ agent_session_id: 'a', file_size: 2048 }), false);
  assert.equal(backed({ agent_session_id: 'a', file_size: 2049 }), true);
  assert.equal(backed({ agent_session_id: 'a', user_msg_count: 0 }), false);
  assert.equal(backed({ agent_session_id: 'a', user_msg_count: 1 }), true);
  assert.equal(backed({ agent_session_id: 'a', project_path: '/agent-project' }), true);
  assert.equal(backed({ project_path: '/agent-project', first_message: 'not identified', file_size: 9999 }), false);
  assert.equal(hasCanonicalBacking({ project_path: '/parent-project', cwd: '/parent-project', first_message: 'metadata only' }), false);
});

test('fresh observations override forged prior markers and require synchronous true', () => {
  const row = { jsonl_path: '/claimed-source', canonical_backing_observed: true };
  assert.equal(hasCanonicalBacking(row), true);
  assert.equal(hasCanonicalBacking(row, { sourceExists: () => false }), false);
  for (const result of ['true', {}, Promise.resolve(true)]) {
    assert.equal(hasCanonicalBacking(row, { sourceExists: () => result }), false);
  }
  const paths = [];
  assert.equal(hasCanonicalBacking({ jsonl_path: '/first', agent_sessions: [
    { agent_session_id: 'a', jsonl_path: '/second' },
  ] }, { sourceExists: (value) => { paths.push(value); return true; } }), true);
  assert.deepEqual(paths, ['/first'], 'a proved source short-circuits later observations');
});

test('visibility still hides provider children and claimed aliases without losing their owner', async () => {
  const rows = [
    { id: 'owner', title: 'Owner', agent_session_id: 'provider-owner', agent_session_ids: 'provider-owner', agent_sessions: [
      { agent_session_id: 'provider-owner', project_path: '/fixture' },
    ] },
    { id: 'provider-owner', title: 'Stale alias', user_renamed: 1, agent_sessions: [] },
    { id: 'child', title: 'Child', starred: 1, agent_sessions: [
      { agent_session_id: 'provider-child', thread_source: 'subagent', parent_agent_session_id: 'provider-owner', project_path: '/fixture' },
    ] },
  ];
  const sync = mapRecentSessionRows(rows);
  const cooperative = await mapRecentSessionRowsCooperatively(rows);
  assert.deepEqual(sync.map((row) => row.sessionId), ['owner']);
  assert.deepEqual(cooperative, sync);
  assert.equal(sync[0].agentSessionId, 'provider-owner');
});

// Regression: an observed read-pool projection is authoritative even when it is
// empty. These are deliberately the literal server functions, evaluated in a tiny
// VM rather than requiring server.js (which has boot/DB side effects).

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

function titlePublicationHarness(responseFor) {
  const source = fs.readFileSync(path.join(__dirname, 'rendering/scenarios/codex-title-preservation.spec.js'), 'utf8');
  const helper = extractFunctionSource(source, 'waitForRecentSessionRow').text;
  const requests = [];
  let rescans = 0;
  const context = vm.createContext({
    window: { _ctmState: { token: 'synthetic-token' } },
    fetch: async url => {
      const rescan = new URL(url, 'http://fixture.invalid').searchParams.get('rescan') === '1';
      requests.push(rescan);
      if (rescan) rescans += 1;
      const response = responseFor({ rescan, rescans });
      return { status: response.status ?? 200, json: async () => response.body,
        headers: { get: name => name === 'X-Recent-Catalog-Generation' ? String(response.generation ?? 1) : 'published' } };
    },
    expect: Object.assign(value => ({
      toBe: expected => assert.equal(value, expected),
      toContain: expected => assert.ok(value.includes(expected)),
    }), { poll: (callback, options) => ({ toBe: async expected => {
      assert.deepEqual(Array.from(options.intervals), [100, 250, 500]);
      let lastError;
      for (let i = 0; i < 4; i += 1) {
        try { if (await callback() === expected) return; } catch (error) { lastError = error; }
      }
      if (lastError) throw lastError;
      assert.fail('current linked publication was not observed');
    } }) }),
  });
  const page = { evaluate: (fn, argument) => {
    context.argument = argument;
    return vm.runInContext(`(${fn.toString()})(argument)`, context);
  } };
  const wait = vm.runInContext(`(${helper})`, context);
  return { requests, run: options => wait(page, ['ctm-current', 'agent-current'], options) };
}

test('actual title fixture requests one rescan, then polls the current linked publication', async () => {
  const harness = titlePublicationHarness(({ rescan }) => ({ body: { sessions: rescan
    ? [{ sessionId: 'previous-fixture' }]
    : [{ sessionId: 'agent-current', provisionalId: 'ctm-current' }] } }));
  const rows = await harness.run();
  assert.equal(rows[0].sessionId, 'agent-current');
  assert.deepEqual(harness.requests, [true, false]);
});

test('actual title publication wait never accepts pending partial or unrelated identities', async () => {
  for (const response of [
    { status: 202, body: { pending: true, sessions: [] } },
    { body: { sessions: [{ sessionId: 'ctm-current' }] } },
    { body: { sessions: [{ sessionId: 'previous-fixture', provisionalId: 'other-agent' }] } },
  ]) await assert.rejects(titlePublicationHarness(() => response).run());
});

test('actual title publication wait preserves GET-only rescan false', async () => {
  const harness = titlePublicationHarness(() => ({ body: { sessions: [{ sessionId: 'ctm-current', agentSessionId: 'agent-current' }] } }));
  await harness.run({ rescan: false });
  assert.deepEqual(harness.requests, [false]);
});

test('actual title publication wait does not retry invalid responses', async () => {
  for (const response of [
    { status: 503, body: { sessions: [] } },
    { body: { sessions: null } },
    { body: { sessions: [], pending: 'false' } },
  ]) {
    const harness = titlePublicationHarness(() => response);
    await assert.rejects(harness.run());
    assert.equal(harness.requests.length, 1, 'invalid responses are not treated as an empty healthy catalog');
  }
});
const { measureFunction } = require('../../../tools/file-size-lint');
const { offthreadFallback } = require('../lib/resume-admission');
const {
  buildRecentSessionCatalogVariantBundle,
  decodeRecentSessionCatalogVariantBundle,
} = require('../lib/recent-session-catalog-response');

const serverPath = path.join(__dirname, '..', 'server.js');
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function exactFunctionSource(startPattern) {
  const { startLine, endLine } = measureFunction(serverSource, startPattern);
  return serverSource.split('\n').slice(startLine - 1, endLine).join('\n');
}

const buildSource = exactFunctionSource('async function _buildRecentSessionsOffThread');
const scheduleSource = exactFunctionSource('function _scheduleRecentSessionsRebuild');
const fullRescanSource = exactFunctionSource('function _scheduleRecentSessionsFullRescan');

function createFullRescanHarness() {
  let capacity = false;
  let publications = 0;
  const scans = [];
  const timers = [];
  const context = {
    console: { error(error) { assert.fail(`unexpected rescan error: ${error}`); } },
    Date,
    process: { env: {} },
    serverConfig: { HOME: '/isolated-home' },
    HOSTNAME: 'fixture-host',
    _getReadPoolClient: () => ({ poolHasCapacity: () => capacity }),
    _runReadPoolOp: async (op, args) => {
      assert.equal(op, 'scanRecentSessions');
      scans.push(args.limit);
      return { recentSessions: [], childSessions: [] };
    },
    _runCtmDbWorkerOp: async () => ({ removedCursorIds: [] }),
    rowCursorRegistry: { remove() { assert.fail('empty scan removed a cursor'); } },
    _persistRecentSessionsCache() {},
    _advanceRecentCatalogGeneration() { publications += 1; },
    _scheduleRecentSessionsRebuild() {},
    setTimeout(fn, delay) {
      const timer = { fn, delay, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { timer.cleared = true; },
  };
  vm.runInNewContext(`let _recentSessionsFullRescanInFlight = null;
let _recentSessionsFullRescanPendingLimit = 0;
let _recentSessionsFullRescanRetryTimer = null;
const _RECENT_CATALOG_RETRY_MS = 5000;
${fullRescanSource}
this.schedule = _scheduleRecentSessionsFullRescan;`, context, { filename: serverPath });
  return {
    context,
    scans,
    timers,
    get publications() { return publications; },
    setCapacity(value) { capacity = value; },
    async fireRetry() {
      const active = timers.filter((timer) => !timer.cleared);
      assert.equal(active.length, 1, 'exactly one deferred retry owns the request');
      active[0].cleared = true;
      await active[0].fn();
      await new Promise(setImmediate);
    },
  };
}

test('full rescan pressure retains the largest request and retries once capacity returns', async () => {
  const harness = createFullRescanHarness();
  assert.equal((await harness.context.schedule(100)).skipped, 'read_pool_pressure');
  assert.equal((await harness.context.schedule(500)).skipped, 'read_pool_pressure');
  assert.deepEqual(harness.scans, [], 'pressure never bypasses batch admission');
  assert.equal(harness.timers.filter((timer) => !timer.cleared).length, 1);
  harness.setCapacity(true);
  await harness.fireRetry();
  assert.deepEqual(harness.scans, [500]);
  assert.equal(harness.publications, 1);
  assert.equal(harness.timers.filter((timer) => !timer.cleared).length, 0);
});

test('full rescan retries remain bounded under continuing pressure and coalesce a fresh request', async () => {
  const harness = createFullRescanHarness();
  await harness.context.schedule(500);
  await harness.fireRetry();
  assert.deepEqual(harness.scans, []);
  assert.equal(harness.timers.filter((timer) => !timer.cleared).length, 1);
  harness.setCapacity(true);
  await harness.context.schedule(100);
  assert.deepEqual(harness.scans, [500], 'the admitted request includes the earlier larger demand');
  assert.equal(harness.timers.filter((timer) => !timer.cleared).length, 0);
});

function catalogIds(bundle) {
  const variants = decodeRecentSessionCatalogVariantBundle(bundle);
  return JSON.parse(variants.get('50|0').toString('utf8')).sessions.map((session) => session.sessionId);
}

function row(id, observed) {
  return {
    id,
    title: `Title ${id}`,
    canonical_backing_observed: observed,
    agent_sessions: [],
  };
}

function cachedSession(id) {
  return { sessionId: id, title: `Title ${id}`, displayTitle: `Title ${id}` };
}

function createHarness({ response, cachedRows, liveIds = [] }) {
  const queued = [];
  const persisted = [];
  const state = {
    response,
    cache: cachedRows,
    cacheTime: 7,
    generation: 1,
    publishedBytes: buildRecentSessionCatalogVariantBundle({ sessions: cachedRows, generation: 1, limits: [50] }),
    pending: false,
    inFlight: false,
    lastBuildAt: 0,
    rowsMapCacheCalls: [],
    errors: [],
  };
  const context = {
    Buffer,
    console: { error(...args) { state.errors.push(args); } },
    Date: { now: () => 100 },
    setImmediate(callback) { queued.push(callback); },
    setTimeout() { throw new Error('rebuild should not need a timer'); },
    _RECENT_SESSIONS_MIN_REBUILD_MS: 0,
    _recentReadPoolBreaker: { isOpen: () => false },
    _recentSessionsRebuildPending: false,
    _recentSessionsRebuildInFlight: false,
    _recentSessionsLastBuildAt: 0,
    _recentSessionsCache: cachedRows,
    _recentSessionsCacheTime: 7,
    _recentCatalogGeneration: 1,
    _degradedOperations: { degradeInsteadOfMain() {} },
    _inRestoreStorm: () => false,
    // _buildRecentSessionsOffThread passes this as `_offthreadRead`'s `run`; this harness
    // stubs `_offthreadRead` itself, so the paged run is a value it never calls.
    _readAllSessionsPagedRun() {
      throw new Error('the stubbed _offthreadRead must not invoke the paged run');
    },
    offthreadFallback,
    dbModule: { getDbPath: () => '/fake/ctm.sqlite' },
    _offthreadRead({ onSuccess, onFail }) {
      return Promise.resolve(state.response === null ? onFail() : onSuccess(state.response));
    },
    async _setRecentSessionRowsMapCache(rows, now, providerChildMappings) {
      state.rowsMapCacheCalls.push({ rows, now, providerChildMappings });
    },
    _mapRecentSessionRows(rows) {
      return mapRecentSessionRowsCooperatively(rows, { liveSessionIds: new Set(liveIds) });
    },
    _persistRecentSessionsCache(rows) { persisted.push(rows.map((item) => item.sessionId)); },
    _advanceRecentCatalogGeneration() {
      context._recentCatalogGeneration += 1;
      state.publishedBytes = buildRecentSessionCatalogVariantBundle({
        sessions: context._recentSessionsCache,
        generation: context._recentCatalogGeneration,
        limits: [50],
      });
      decodeRecentSessionCatalogVariantBundle(state.publishedBytes);
    },
  };
  vm.runInNewContext(`${buildSource}\n${scheduleSource}\nthis.api = { _buildRecentSessionsOffThread, _scheduleRecentSessionsRebuild };`, context, { filename: serverPath });
  return {
    context,
    persisted,
    state,
    async rebuild() {
      context.api._scheduleRecentSessionsRebuild();
      assert.equal(queued.length, 1, 'the rebuild is scheduled once');
      await queued.shift()();
      assert.deepEqual(state.errors, [], 'the regression reaches publication assertions without an unexpected scheduler exception');
      assert.equal(context._recentSessionsRebuildPending, false, 'pending flag settles');
      assert.equal(context._recentSessionsRebuildInFlight, false, 'in-flight flag settles');
    },
  };
}

test('observed source-only row losing fresh backing publishes the empty projection', async () => {
  const harness = createHarness({ response: { rows: [row('source-only', true)] }, cachedRows: [] });

  await harness.rebuild();
  assert.deepEqual(harness.context._recentSessionsCache.map((item) => item.sessionId), ['source-only']);
  harness.state.response = { rows: [row('source-only', false)] };

  await harness.rebuild();

  assert.deepEqual(harness.context._recentSessionsCache, []);
  assert.equal(harness.context._recentSessionsCacheTime, 100);
  assert.deepEqual(harness.persisted, [['source-only'], []]);
  assert.equal(harness.state.rowsMapCacheCalls.length, 2, 'each valid read-pool response is observed by the row-map cache');
  assert.equal(harness.context._recentCatalogGeneration, 3);
  assert.deepEqual(catalogIds(harness.state.publishedBytes), []);
});

test('observed projection removes the last live-only registry row', async () => {
  const liveIds = ['live-only'];
  const harness = createHarness({
    response: { rows: [row('live-only', false)] },
    cachedRows: [],
    liveIds,
  });

  await harness.rebuild();
  assert.deepEqual(harness.context._recentSessionsCache.map((item) => item.sessionId), ['live-only']);
  liveIds.length = 0;
  await harness.rebuild();

  assert.deepEqual(harness.context._recentSessionsCache, []);
  assert.equal(harness.context._recentCatalogGeneration, 3);
  assert.deepEqual(catalogIds(harness.state.publishedBytes), []);
});

test('successful raw empty SQL response clears a prior published catalog', async () => {
  const previous = cachedSession('old');
  const harness = createHarness({ response: { rows: [] }, cachedRows: [previous] });

  await harness.rebuild();

  assert.deepEqual(harness.context._recentSessionsCache, []);
  assert.equal(harness.context._recentSessionsCacheTime, 100);
  assert.equal(harness.context._recentCatalogGeneration, 2);
  assert.deepEqual(catalogIds(harness.state.publishedBytes), []);
});

for (const [label, response] of [
  ['unavailable read-pool response', null],
  ['malformed read-pool response', { rows: 'not-an-array' }],
]) {
  test(`${label} retains the last-good cache, bytes, observation time, and generation`, async () => {
    const previous = cachedSession('old');
    const harness = createHarness({ response, cachedRows: [previous] });
    const beforeBytes = Buffer.from(harness.state.publishedBytes);

    await harness.rebuild();

    assert.deepEqual(harness.context._recentSessionsCache.map((item) => item.sessionId), ['old']);
    assert.equal(harness.context._recentSessionsCacheTime, 7);
    assert.equal(harness.context._recentCatalogGeneration, 1);
    assert.deepEqual(harness.state.publishedBytes, beforeBytes);
    assert.deepEqual(harness.persisted, []);
    assert.equal(harness.state.rowsMapCacheCalls.length, 0, 'unavailable data is not mistaken for an observed row projection');
  });
}

// A successful rename publishes the catalog (advances the generation) without
// waiting for the off-thread rebuild — GET /api/recent-sessions serves only the published catalog.
test('a successful session rename advances the catalog generation immediately; a failed one does not', async () => {
  const persistSource = exactFunctionSource('function _persistSessionRenameOnDbOwner');
  const events = [];
  const context = {
    console: { error() {} },
    String, Promise,
    _runCtmDbWorkerOp: async () => ({ renamed: context.renamed }),
    _patchRecentSessionTitleCaches() { events.push('patch'); },
    _invalidateRecentSessionsCache() { events.push('invalidate'); },
    _advanceRecentCatalogGeneration() { events.push('advance'); },
    mirrorSessionTitle: async () => {},
    dbModule: {},
    _emitTitleMirrorUpdate() {},
    recordSessionDiagnostic() {},
    renamed: true,
  };
  vm.runInNewContext(`${persistSource}\nthis.persist = _persistSessionRenameOnDbOwner;`, context, { filename: serverPath });

  await context.persist('s1', 's1', 'New title');
  assert.deepEqual(events, ['patch', 'invalidate', 'advance'], 'rename patches the cache, then publishes the catalog');

  events.length = 0;
  context.renamed = false;
  await context.persist('s1', 's1', 'New title');
  assert.deepEqual(events, [], 'a rename the DB owner refused publishes nothing');
});

// ---------------------------------------------------------------------------
// The paged catalog
// assembler's guard rails, and proof that the server's `_offthreadRead` boundary turns a typed
// CTM_ALL_SESSIONS_TOO_LARGE refusal into the caller's onFail path (never a main-thread throw).
// ---------------------------------------------------------------------------
const { readAllSessionsPaged, ALL_SESSIONS_TOTAL_MAX_BYTES } = require('../lib/all-sessions-paged');

function pageResponse(overrides = {}) {
  return { rows: [], providerChildMappings: [], nextAfterRowid: 0, hasMore: false, pageBytes: 0, ...overrides };
}

test('an assembled catalog over the total byte bound is a typed refusal', async () => {
  const cursors = [];
  const run = async (_op, payload) => {
    cursors.push(payload.afterRowid);
    return pageResponse({
      rows: [{ id: 'only' }],
      nextAfterRowid: 1,
      hasMore: false,
      pageBytes: ALL_SESSIONS_TOTAL_MAX_BYTES + 1,
    });
  };
  await assert.rejects(
    readAllSessionsPaged(run, {}, { timeoutMs: 5000 }),
    (error) => {
      assert.equal(error.code, 'CTM_ALL_SESSIONS_TOO_LARGE');
      assert.ok(error.totalBytes > ALL_SESSIONS_TOTAL_MAX_BYTES);
      assert.equal(error.limitBytes, ALL_SESSIONS_TOTAL_MAX_BYTES);
      return true;
    }
  );
  assert.deepEqual(cursors, [0], 'the refusal happens on the page that breached the cap');
});

test('a page that claims hasMore without advancing the cursor is refused', async () => {
  const run = async (_op, payload) => pageResponse({
    rows: [{ id: 'a' }],
    nextAfterRowid: payload.afterRowid,
    hasMore: true,
    pageBytes: 10,
  });
  await assert.rejects(
    readAllSessionsPaged(run, {}, { timeoutMs: 5000 }),
    (error) => {
      assert.equal(error.code, 'CTM_ALL_SESSIONS_NO_PROGRESS');
      return true;
    }
  );
});

test('one overall deadline spans the whole page loop', async (t) => {
  // A mock Date clock: each page "takes" 40 ms of a 30 ms overall budget, with no real sleep.
  t.mock.timers.enable({ apis: ['Date'] });
  let calls = 0;
  const run = async () => {
    calls += 1;
    t.mock.timers.tick(40);
    return pageResponse({ rows: [{ id: `r${calls}` }], nextAfterRowid: calls, hasMore: true, pageBytes: 10 });
  };
  await assert.rejects(
    readAllSessionsPaged(run, {}, { timeoutMs: 30 }),
    (error) => {
      assert.equal(error.code, 'CTM_READ_POOL_REQUEST_EXPIRED');
      return true;
    }
  );
  assert.equal(calls, 1, 'the loop stops as soon as the overall deadline has passed');
});

test('_offthreadRead routes a CTM_ALL_SESSIONS_TOO_LARGE rejection into the caller onFail', async () => {
  const source = exactFunctionSource('async function _offthreadRead');
  // server.js's logical source strips the `runCtm.`/`S.` receivers, so every dependency is a
  // bare global in the extracted function's scope.
  const context = {
    console: { error() {} },
    Date,
    Promise,
    _RECENT_READPOOL_TIMEOUT_MS: 1000,
    _RESTORE_READPOOL_TIMEOUT_MS: 2000,
    errorSink: { report() {} },
    _perfTracker: { runSyncProbed: (_name, fn) => fn() },
    _effectiveOffthreadTimeoutMs: (base) => base,
    _inRestoreStorm: () => false,
    _getReadPoolClient: () => ({
      request: async () => { throw new Error('the single-call path must not run when `run` is supplied'); },
    }),
    _domainRouteReadPayload: (_op, payload) => payload,
  };
  vm.runInNewContext(`${source}\nthis.api = { _offthreadRead };`, context, { filename: serverPath });

  const failure = Object.assign(new Error('session catalog exceeds total byte bound'), {
    code: 'CTM_ALL_SESSIONS_TOO_LARGE',
  });
  let observed = null;
  let successes = 0;
  const result = await context.api._offthreadRead({
    breaker: { isOpen: () => false, recordFailure() {}, recordSuccess() {} },
    op: 'getAllSessionsData',
    payload: { dbPath: '/fixture' },
    run: async () => { throw failure; },
    onSuccess: () => { successes += 1; return 'unexpected-success'; },
    onFail: (error) => { observed = error; return 'fallback'; },
  });

  assert.equal(result, 'fallback', 'onFail serves the fallback instead of throwing');
  assert.equal(successes, 0);
  assert.equal(observed, failure);
  assert.equal(observed.code, 'CTM_ALL_SESSIONS_TOO_LARGE');
});
