'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { buildSlicedPayloads } = require('../lib/session-payload-slice');
const { createBroadcastPayloadSerializer } = require('../lib/broadcast-serialize');
const { createDirtyProjectionQueue } = require('../lib/dirty-projection-queue');
const { formatCtxWindowCensus, tallyCtxWindowCensus } = require('../lib/ctx-window-census');
const { MODEL_RESULT_PAGE_SIZE, MAX_MODEL_RESULT_BYTES } = require('../lib/coding-session-model-projection');
const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');

const serverSource = readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");
const desktopSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const heartbeatStart = serverSource.indexOf('// --- Live-status heartbeat (3s) ---');
const heartbeatEnd = serverSource.indexOf('// --- Unified 30-second maintenance loop ---', heartbeatStart);
const heartbeatSource = serverSource.slice(heartbeatStart, heartbeatEnd);
// The tick now partitions its recipients through the REAL
// `_partitionSessionClients` before it retries the retained inventory. Its declaration sits earlier in
// the pre-split server.js than the heartbeat section's marker, so the slice does not carry it — the
// real helper is extracted by the same source-slice machinery and evaluated beside the block (never a
// reimplementation, and never a stubbed partition result).
const peerPartitionSource = extractFunctionSource(serverSource, '_partitionSessionClients', { kind: 'function' }).text;
const tokenSignatureStart = serverSource.indexOf('function _tokenFileSignature(');
const tokenSignatureEnd = serverSource.indexOf('function _rememberTokenSummary(', tokenSignatureStart);
const rememberSummaryStart = tokenSignatureEnd;
const rememberSummaryEnd = serverSource.indexOf('// R4-1:', rememberSummaryStart);
const tokenSummarySupportSource = serverSource.slice(tokenSignatureStart, tokenSignatureEnd)
  + serverSource.slice(rememberSummaryStart, rememberSummaryEnd);
const memdaTokenStart = serverSource.indexOf('function _memdaTokenCacheEntry(');
const memdaTokenEnd = serverSource.indexOf('// Read the persisted estimate', memdaTokenStart);
const memdaTokenSource = serverSource.slice(memdaTokenStart, memdaTokenEnd);

function loadHeartbeat(overrides = {}) {
  const intervals = [];
  const heartbeatReadPoolOp = overrides._runReadPoolOp || (async (op, payload) => {
    if (op !== 'serializeHeartbeatDelta') throw new Error(`unexpected read-pool op: ${op}`);
    const jsonApi = overrides.JSON || JSON;
    const body = payload.metadataOnly
      ? { type: 'session-activity', sessions: [], keepalive: true, statusTimestamp: Number(payload.now) || 0, serverNow: Number(payload.now) || 0 }
      : { type: 'session-activity', sessions: Array.isArray(payload.rows) ? payload.rows.slice(0, 256) : [], serverNow: Number(payload.now) || 0 };
    return { __resultBuffer: Buffer.from(jsonApi.stringify(body), 'utf8') };
  });
  const context = {
    Map,
    Set,
    WeakMap,
    Array,
    Number,
    Date,
    JSON,
    Promise,
    Buffer,
    console,
    setImmediate,
    setTimeout,
    clearTimeout,
    setInterval(fn, ms) {
      intervals.push({ fn, ms });
      return intervals.length;
    },
    sessions: new Map(),
    wss: { clients: new Set() },
    _broadcastPayload: createBroadcastPayloadSerializer({
      createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
      runSyncProbed: (_name, fn) => fn(),
      offthreadRead: () => { throw new Error('unexpected full-inventory serialization in heartbeat fixture'); },
      wsSend: () => { throw new Error('unexpected full-inventory handoff in heartbeat fixture'); },
    }),
    // This fixture is a hub with NO peer catalog stream wired — the optional
    // peer payload/stream are explicitly absent, so the real partition classifies every socket
    // through the existing `wantsSessionList` predicate exactly as the earlier fan-out did.
    wantsSessionList: require('../lib/tunnel-ws-compression').wantsSessionList,
    _peerCatalogStream: undefined,
    _peerCatalogPayload: undefined,
    rowCursorRegistry: { get: () => null },
    _cachedActiveSessionFileInfo: () => ({ fileSize: 0, modifiedAt: '' }),
    _statFilesOffThread: async paths => new Map(paths.map(filePath => [filePath, {
      exists: true,
      size: 0,
      mtimeMs: 1,
    }])),
    _sessionTokenSummary: () => null,
    _sameTokenSummarySignature: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    _standupLiveStatusWithReasonForSession: () => ({ status: 'running', reason: 'active' }),
    _isServerWaitingForInput: () => false,
    _serverObservedTimeMs: (value) => value || 0,
    _sessionHasOpenTurn: () => false,
    _activeTurnObservedMs: (value) => value || 0,
    _isRestoreInterruptedSession: () => false,
    waitProjection: require('../lib/session-wait-projection').waitProjection,
    _approvalAttentionFrame: () => ({ seq: 0, state: null }),
    _sessionPhaseProjection: () => null,
    // Session status ledger wiring lives in the sliced region; its helpers are inert stubs here
    // (ledger behavior: session-status-* tests).
    _statusBindings: { timeDrivenTick: () => {} },
    statusRuntime: require('../lib/session-status-runtime'), // The keepalive frame is built on the main thread
    _statusLedgerTick: () => {},
    _recordStatusEvidence: () => null,
    _maybeObserveTranscriptBoundary: () => {},
    STATUS_EVIDENCE: { AGENT_TRANSCRIPT_GROWTH: 'agent:transcript' },
    normalizeAgentType: value => value || '',
    detectAgentType: () => 'claude',
    buildSlicedPayloads,
    createDirtyProjectionQueue,
    _BROADCAST_BUILD_SLICE_MS: 24,
    _perfTracker: {
      runSyncProbed: (_label, fn) => fn(),
      namedInterval: (_label, fn, ms) => {
        intervals.push({ fn, ms });
        return intervals.length;
      },
    },
    // The heartbeat truth batch: the extracted region now includes
    // _refreshHeartbeatRuntimeTruthBatch and its off-thread plumbing. Default stubs skip the
    // batch (pool failure path) — token parsing behavior under test is unaffected because
    // _sessionTokenSummary is stubbed anyway.
    process: { env: {} },
    // token-truth-stale plumbing referenced by the sliced server regions (no-ops here).
    runtimeContextTruth: require('../lib/runtime-context-truth'),
    recordSessionDiagnostic: () => {},
    _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; },
    indexModel: { _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; } },
    heartbeatToken: { _decorateTokenStale: (s, summary) => summary },
    _tokenStaleFlags: require('../lib/env-flags').createEnvFlags({ env: {}, warn: () => {} }),
    serverConfig: {},
    createReadPoolBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    _offthreadRead: async ({ onFail }) => onFail(),
    _runReadPoolOp: heartbeatReadPoolOp,
    _wsSend: (ws, payload, options = {}) => {
      const callback = typeof options === 'function' ? options : options.callback;
      const result = ws.send(payload, callback);
      if (callback && ws.send.length < 2) callback(null);
      return result;
    },
    _refreshMemdaPendingPermissionsOffThread: async () => {},
    dbModule: { getDbPath: () => '/tmp/fake.db' },
    _shapeRuntimeContextTruth: (t) => t,
    // _runLiveStatusHeartbeat's ctx-window census tally/print (real, pure — harmless here).
    formatCtxWindowCensus,
    tallyCtxWindowCensus,
    ...overrides,
  };
  context._perfTracker = {
    runSyncProbed: (_label, fn) => fn(),
    namedInterval: (_label, fn, ms) => {
      intervals.push({ fn, ms });
      return intervals.length;
    },
    ...(overrides._perfTracker || {}),
  };
  vm.runInNewContext(`${tokenSummarySupportSource}\n${peerPartitionSource}\n${heartbeatSource}\n;globalThis.__heartbeat = {\n    tokenSummary: _heartbeatTokenSummaryMemoized,\n    projection: _heartbeatProjection,\n    run: _runLiveStatusHeartbeat,\n    fileInfo: _heartbeatTokenFileInfo,\n  };`, context);
  return { ...context.__heartbeat, context, intervals };
}

function flushImmediate() {
  return new Promise(resolve => setImmediate(resolve));
}

function createFakeTimeouts() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    fireNext() {
      const next = pending.entries().next();
      if (next.done) return null;
      const [id, timer] = next.value;
      pending.delete(id);
      timer.fn();
      return timer.ms;
    },
    get size() {
      return pending.size;
    },
  };
}

async function flushHeartbeat() {
  await flushImmediate();
  await flushImmediate();
  await flushImmediate();
}

function loadMemdaTokenSummary(overrides = {}) {
  const context = {
    Map,
    String,
    Date,
    JSON,
    Promise,
    encodeURIComponent,
    _memdaTokenSummaryCache: new Map(),
    MEMDA_TOKEN_SUMMARY_MAX_CACHE: 500,
    MEMDA_TOKEN_SUMMARY_TTL_MS: 5_000,
    MEMDA_TOKEN_SUMMARY_TIMEOUT_MS: 1_500,
    requestMemdaData: async () => ({ summary: null }),
    _shapeMemdaTokenSummary: summary => summary,
    _sameTokenSummarySignature: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    sessions: new Map(),
    broadcastSessionList: () => {},
    _markHeartbeatDirty: () => false,
    ...overrides,
  };
  vm.runInNewContext(`${tokenSummarySupportSource}\n${memdaTokenSource}\n;globalThis.__memdaToken = {\n    summary: _memdaTokenSummary,\n    entry: _memdaTokenCacheEntry,\n  };`, context);
  return { ...context.__memdaToken, context };
}

test('the 3s live-status heartbeat is wrapped in a named synchronous probe', () => {
  const start = serverSource.indexOf('// --- Live-status heartbeat (3s) ---');
  const end = serverSource.indexOf('// --- Unified 30-second maintenance loop ---', start);
  assert.ok(start >= 0 && end > start, 'heartbeat source block exists');
  const heartbeat = serverSource.slice(start, end);
  assert.match(heartbeat, /runSyncProbed\(\s*['"]heartbeat:live-status['"]/);
  assert.match(heartbeat, /context:\s*\(\)\s*=>\s*\(\{\s*sessions:\s*sessions\.size\s*\}\)/);
});

test('canonical full-row consumers use the read pool and never fall back on main', () => {
  const helperStart = serverSource.indexOf('async function _fetchSessionMessagesArrayOffThread');
  // apiSessionMessages moved to lib/api/session-messages.js, so the
  // next declaration in server.js is now the slice boundary.
  const helperEnd = serverSource.indexOf('\nasync function _fetchSessionConversationMetaOffThread', helperStart);
  const helper = serverSource.slice(helperStart, helperEnd);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'off-thread full-row helper exists');
  assert.match(helper, /allowMainFallback\s*=\s*false/,
    'disabled pool fails soft instead of running a cold SQLite read on main');
  assert.match(helper, /if \(!_getReadPoolClient\(\)\) return null/,
    'a missing pool returns control to the stale-or-retry response path');
  assert.doesNotMatch(helper, /mainFallback|dbModule\.getSessionMessagesArray/,
    'canonical row materialization is unreachable on main');
  assert.match(helper, /onFail:\s*\(\)\s*=>\s*null/,
    'an enabled but failed pool returns null instead of reading on main');
  assert.doesNotMatch(helper, /shouldDefer/, 'failure behavior is strict, not storm-dependent');
  assert.doesNotMatch(helper, /JSON\.parse/, 'canonical row helper receives an already framed-decoded array');

  const memdaStart = serverSource.indexOf('async function _loadMemdaHistoryOffThread');
  const memdaEnd = serverSource.indexOf('\nasync function _loadMemdaTurnContextOffThread', memdaStart);
  const memdaHelper = serverSource.slice(memdaStart, memdaEnd);
  assert.ok(memdaStart >= 0 && memdaEnd > memdaStart, 'Memda off-thread helper exists');
  assert.doesNotMatch(memdaHelper, /JSON\.parse|readMemdaCtmHistory/,
    'Memda helper receives a framed-decoded array and has no synchronous parse fallback');
  assert.match(memdaHelper, /onFail:\s*\(\)\s*=>\s*null/,
    'Memda saturation is distinct from a valid empty history');

  const detailedStart = serverSource.indexOf('async function _loadMessagesFromCacheDetailed');
  const detailedEnd = serverSource.indexOf('\nasync function _resolveAllSessionFilesOffThread(', detailedStart);
  const detailed = serverSource.slice(detailedStart, detailedEnd);
  assert.ok(detailedStart >= 0 && detailedEnd > detailedStart, 'async detailed cache loader exists');
  assert.match(detailed, /await _fetchSessionMessagesArrayOffThread\(/);
  assert.doesNotMatch(detailed, /dbModule\.getSessionMessagesArray/);

  const streamSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-stream.js'), 'utf8');
  assert.doesNotMatch(streamSource, /this\._dbModule\.getSessionMessagesArray/,
    'SessionStream never materializes the complete row store on main');
  assert.doesNotMatch(streamSource, /this\._dbModule\.getSessionMessagesPage/,
    'SessionStream never runs the bounded page COUNT on main');
  assert.match(streamSource, /summaryPageLoader/,
    'SessionStream receives its bounded recent page from an async loader');

  assert.doesNotMatch(serverSource, /readMemdaCtmHistory\(/,
    'server has no direct Memda history parse call sites');
  assert.doesNotMatch(serverSource, /_loadMergedMemdaSessionHistory/,
    'canonical rows are never rebuilt by merging whole Memda history arrays');
  assert.match(serverSource, /requestTargetedConversationImport\([\s\S]{0,220}cursorOnly:\s*false/,
    'Memda cache requests advance the durable source cursor');
  // The turn construction moved verbatim from server.js to
  // lib/memda/turn.js; the contract is unchanged, only its home.
  const memdaTurnSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'memda', 'turn.js')));
  assert.match(memdaTurnSource, /persistedTurnContext === null[\s\S]{0,500}CTM_HISTORY_DEFERRED_QUEUE[\s\S]{0,500}history_deferred/,
    'turn construction distinguishes deferred history from an empty transcript');
});

test('the live-status heartbeat is registry-memoized, sliced, and elides unchanged sessions', () => {
  const start = serverSource.indexOf('// --- Live-status heartbeat (3s) ---');
  const end = serverSource.indexOf('// --- Unified 30-second maintenance loop ---', start);
  assert.ok(start >= 0 && end > start, 'heartbeat source block exists');
  const heartbeat = serverSource.slice(start, end);
  assert.match(heartbeat, /_statFilesOffThread\(/,
    'token metadata is refreshed for exact file paths off the main thread');
  assert.match(heartbeat, /_heartbeatTokenSummaryMemoized\(/,
    'token parsing is behind a per-session file-identity memo');
  assert.match(heartbeat, /_sessionTokenSummary\([\s\S]*offThreadOnly:\s*true/,
    'heartbeat token refreshes never parse transcript bytes on the main loop');
  assert.match(heartbeat, /buildSlicedPayloads\([\s\S]*sliceMs:\s*_BROADCAST_BUILD_SLICE_MS/,
    'payload construction uses the established 24ms slice budget');
  assert.match(heartbeat, /signature\s*===\s*previous\?\.signature[\s\S]*return null/,
    'byte-identical session projections are omitted');
  assert.match(heartbeat, /statusTimestamp:\s*now/,
    'the send timestamp is attached only after no-op comparison');
});

test('heartbeat token parsing is memoized by published file size and mtime', () => {
  let parses = 0;
  const heartbeat = loadHeartbeat({
    _sessionTokenSummary(session, _agentType, filePath, options) {
      parses += 1;
      const summary = { totalTokens: parses };
      session._lastTokenSummary = summary;
      session._lastTokenSummaryFileSig = `${filePath}|${Math.round(options.stat.size)}|${Math.round(options.stat.mtimeMs)}`;
      return summary;
    },
  });
  const session = { id: 'ctm-1', agentSessionId: 'agent-1', model_id: 'model-1' };
  heartbeat.fileInfo.set('/tmp/session.jsonl', { exists: true, size: 100, mtimeMs: 1_000 });

  const first = heartbeat.tokenSummary(session, 'claude', '/tmp/session.jsonl');
  assert.strictEqual(heartbeat.tokenSummary(session, 'claude', '/tmp/session.jsonl'), first);
  assert.equal(parses, 1, 'an unchanged published cursor does not reparse');

  heartbeat.fileInfo.set('/tmp/session.jsonl', { exists: true, size: 120, mtimeMs: 1_000 });
  heartbeat.tokenSummary(session, 'claude', '/tmp/session.jsonl');
  assert.equal(parses, 2, 'size growth invalidates the memo');

  heartbeat.fileInfo.set('/tmp/session.jsonl', { exists: true, size: 120, mtimeMs: 2_000 });
  heartbeat.tokenSummary(session, 'claude', '/tmp/session.jsonl');
  assert.equal(parses, 3, 'mtime changes invalidate the memo even at the same size');
});

test('heartbeat token parsing waits for exact off-thread metadata and never cold-reads', () => {
  let parses = 0;
  let coldReadRequested = false;
  const heartbeat = loadHeartbeat({
    _cachedActiveSessionFileInfo(_session, options) {
      coldReadRequested ||= options?.allowColdRead !== false;
      return { fileSize: 999, modifiedAt: '2026-07-10T00:00:00.000Z' };
    },
    _sessionTokenSummary() {
      parses += 1;
      return { totalTokens: parses };
    },
  });
  const session = { id: 'ctm-2', model_id: 'model-1' };

  assert.equal(heartbeat.tokenSummary(session, 'claude', '/tmp/fallback.jsonl'), null);
  assert.equal(parses, 0, 'no parser call occurs before exact path metadata arrives');
  assert.equal(coldReadRequested, false, 'heartbeat never falls back to synchronous DB/file reads');

  heartbeat.fileInfo.set('/tmp/fallback.jsonl', { exists: true, size: 20, mtimeMs: 1_000 });
  heartbeat.tokenSummary(session, 'claude', '/tmp/fallback.jsonl');
  assert.equal(parses, 1);
});

test('lightweight session-list payloads never perform synchronous cold reads', () => {
  const start = serverSource.indexOf('function _sessionPayload(');
  const end = serverSource.indexOf('\nfunction ', start + 1);
  assert.ok(start >= 0 && end > start, 'session payload helper exists');
  const payload = serverSource.slice(start, end);

  assert.match(payload, /const allowColdRead = !lightweight && !stormSafe;/,
    'lightweight broadcasts stay cache/runtime-only even outside the coarse restore storm');
  assert.match(payload, /_cachedActiveSessionFileInfo\(s, \{ allowColdRead \}\)/,
    'file projection receives the no-cold-read contract');
  assert.match(payload, /_activeSessionTitlePayload\(s, \{ allowColdRead \}\)/,
    'title projection receives the no-cold-read contract');
  assert.match(payload, /_sessionOwnershipProjection\(s\.id, \{ allowColdRead \}\)/,
    'ownership projection receives the no-cold-read contract');
});

test('restore broadcasts retain memoized idle payloads until the heartbeat convergence window', () => {
  const memoStart = serverSource.indexOf('function _lightweightSessionPayloadMemoized(');
  const memoEnd = serverSource.indexOf('\nfunction ', memoStart + 1);
  const memoized = serverSource.slice(memoStart, memoEnd);
  const broadcastStart = serverSource.indexOf('function _doBroadcastSessionList(');
  const broadcastEnd = serverSource.indexOf('\nfunction ', broadcastStart + 1);
  const broadcast = serverSource.slice(broadcastStart, broadcastEnd);

  assert.match(memoized, /options\.stormSafe[\s\S]*_RESTORE_LIGHT_PAYLOAD_MEMO_TTL_MS/,
    'restore storms use the heartbeat-aligned memo TTL');
  assert.match(memoized, /bucketMs: memoTtlMs/,
    'stream activity buckets use the same restore-aware TTL');
  assert.match(broadcast, /arr\.some\(s => !!s\?\._restoreDeferred \|\| restoreRuntime\.restoreStartingActive\(s, now\)\)/,
    'an unfinished background drain keeps storm behavior active after the fixed boot grace');
  assert.match(broadcast, /if \(!stormSafe\) \{\s*_prewarmBroadcastPayloadCaches\(/,
    'synchronous SQLite cache prewarm is deferred until restore activity has drained');
});

test('heartbeat parser stat matches the live file, never the live plus compact-backup aggregate', async () => {
  const filePath = '/tmp/compact-session.jsonl';
  const session = { id: 'ctm-compact', agentSessionId: 'agent-compact', agentType: 'claude', jsonlPath: filePath };
  const sessions = new Map([[session.id, session]]);
  let aggregateSize = 1_025;
  const parserStats = [];
  const heartbeat = loadHeartbeat({
    sessions,
    wss: { clients: new Set([{ readyState: 1, send() {} }]) },
    rowCursorRegistry: { get: () => ({ jsonlSize: aggregateSize, jsonlMtimeMs: 2_000 }) },
    _statFilesOffThread: async paths => new Map(paths.map(pathName => [pathName, {
      exists: true,
      size: 25,
      mtimeMs: 3_000,
    }])),
    _sessionTokenSummary(liveSession, _agentType, livePath, options) {
      parserStats.push(options.stat);
      const summary = { totalTokens: 1 };
      liveSession._lastTokenSummary = summary;
      liveSession._lastTokenSummaryFileSig = `${livePath}|${Math.round(options.stat.size)}|${Math.round(options.stat.mtimeMs)}`;
      return summary;
    },
  });

  heartbeat.run();
  await flushHeartbeat();
  assert.deepEqual(parserStats.map(stat => ({ size: stat.size, mtimeMs: stat.mtimeMs })),
    [{ size: 25, mtimeMs: 3_000 }],
    'the parser receives metadata for exactly the file path it reads');

  aggregateSize = 2_025;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(parserStats.length, 1, 'backup-only growth does not invalidate the live-file parser memo');
});

test('heartbeat rejects a deleted-file sentinel even when it carries a stale mtime', async () => {
  const filePath = '/tmp/deleted-session.jsonl';
  const session = {
    id: 'ctm-deleted',
    agentSessionId: 'agent-deleted',
    agentType: 'claude',
    jsonlPath: filePath,
    _lastTokenSummary: { totalTokens: 9 },
  };
  let exists = true;
  let parses = 0;
  const parserStats = [];
  const heartbeat = loadHeartbeat({
    sessions: new Map([[session.id, session]]),
    wss: { clients: new Set([{ readyState: 1, send() {} }]) },
    rowCursorRegistry: { get: () => ({ jsonlSize: -1, jsonlMtimeMs: 9_999 }) },
    _statFilesOffThread: async paths => new Map(paths.map(pathName => [pathName, {
      exists,
      size: exists ? 10 : 0,
      mtimeMs: 9_999,
    }])),
    _sessionTokenSummary(_session, _agentType, _path, options) {
      parses += 1;
      parserStats.push(options.stat);
      return { totalTokens: parses };
    },
  });

  heartbeat.run();
  await flushHeartbeat();
  assert.equal(parses, 1);
  assert.deepEqual(parserStats.map(stat => ({ size: stat.size, mtimeMs: stat.mtimeMs })),
    [{ size: 10, mtimeMs: 9_999 }]);

  exists = false;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(parses, 1, 'a missing file never reaches the parser with stale metadata');
});

test('Memda heartbeat memo preserves TTL scheduling and transcript revision invalidation', () => {
  let schedulerCalls = 0;
  let summaryVersion = 1;
  const session = {
    id: 'memda-1',
    type: 'memda',
    _memdaTranscriptFileSize: 10,
    _memdaTranscriptRevision: 1,
  };
  const heartbeat = loadHeartbeat({
    _sessionTokenSummary() {
      schedulerCalls += 1;
      return { totalTokens: summaryVersion };
    },
  });

  const first = heartbeat.tokenSummary(session, 'memda', '');
  assert.strictEqual(heartbeat.tokenSummary(session, 'memda', ''), first);
  assert.equal(schedulerCalls, 2, 'every Memda heartbeat reaches its TTL refresh scheduler');

  session._memdaTranscriptFileSize = 20;
  session._memdaTranscriptRevision = 2;
  summaryVersion = 2;
  assert.equal(heartbeat.tokenSummary(session, 'memda', '').totalTokens, 2);
  assert.equal(schedulerCalls, 3);
});

test('Memda token summary refreshes after TTL and publishes the updated summary', async () => {
  let now = 100_000;
  let requests = 0;
  const session = { id: 'memda-ttl' };
  const sessions = new Map([[session.id, session]]);
  const memda = loadMemdaTokenSummary({
    Date: { now: () => now },
    sessions,
    requestMemdaData: async () => ({ summary: { total: ++requests, ctx: requests } }),
  });

  assert.equal(memda.summary(session), null);
  await flushHeartbeat();
  assert.equal(memda.summary(session).total, 1);
  assert.equal(requests, 1);

  now += 4_999;
  assert.equal(memda.summary(session).total, 1);
  assert.equal(requests, 1, 'the cached summary is reused inside the TTL');

  now += 2;
  assert.equal(memda.summary(session).total, 1, 'stale value remains visible while refresh runs');
  assert.equal(requests, 2);
  await flushHeartbeat();
  assert.equal(memda.summary(session).total, 2);
});

test('heartbeat builds in 24ms slices and sends only changed session projections', async () => {
  const sessions = new Map(Array.from({ length: 30 }, (_, index) => {
    const id = `session-${index}`;
    return [id, { id, agentType: 'claude', jsonlPath: `/tmp/${id}.jsonl`, lastActivity: 1 }];
  }));
  const sent = [];
  const probeLabels = [];
  // The injected clock advances a fixed 10ms per read, so the number of reads a slice makes IS
  // the work it did — count reads (a work counter) rather than bounding a duration.
  const buildSliceClockReads = [];
  let yielded = 0;
  let sliceMs = null;
  let clock = 0;
  let clockReads = 0;
  let wallClock = 1_000;
  const heartbeat = loadHeartbeat({
    Date: { now: () => wallClock, parse: Date.parse },
    sessions,
    wss: { clients: new Set([{ readyState: 1, send: payload => sent.push(JSON.parse(payload)) }]) },
    buildSlicedPayloads(items, buildOne, options) {
      sliceMs = options.sliceMs;
      return buildSlicedPayloads(items, buildOne, {
        ...options,
        now: () => { clockReads += 1; return (clock += 10); },
        yieldTick: async () => { yielded += 1; },
      });
    },
    _perfTracker: {
      runSyncProbed(label, fn) {
        probeLabels.push(label);
        const readsAtStart = clockReads;
        const result = fn();
        if (label === 'heartbeat:live-status') buildSliceClockReads.push(clockReads - readsAtStart);
        return result;
      },
    },
  });

  heartbeat.run();
  await flushHeartbeat();
  assert.equal(sliceMs, 24);
  assert.ok(yielded > 0, 'a 30-session build yields between bounded slices');
  assert.ok(probeLabels.filter(label => label === 'heartbeat:live-status').length > 1,
    'each build slice retains heartbeat attribution');
  assert.ok(Math.max(...buildSliceClockReads) <= 5,
    `each heartbeat build slice reads the injected clock at most 5 times: ${buildSliceClockReads.join(',')}`);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessions.length, 30);
  assert.ok(sent[0].serverNow > 0);

  wallClock += 3_000;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(sent.length, 1, 'a timestamp-only tick emits no redundant heartbeat');

  wallClock += 3_000;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(sent.length, 1, 'unchanged projections remain elided before the liveness deadline');

  wallClock += 3_000;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(sent.length, 2, 'a protocol keepalive is sent before desktop status expiry');
  assert.equal(sent[1].type, 'session-activity');
  assert.equal(sent[1].sessions.length, 0, 'idle keepalive performs no session projections');
  assert.equal(sent[1].keepalive, true);
  assert.equal(sent[1].statusTimestamp, wallClock);
  assert.equal(sent[1].serverNow, wallClock, 'every session-activity frame carries serverNow');

  sessions.get('session-0').lastActivity = 2;
  heartbeat.context._markHeartbeatDirty('session-0');
  wallClock += 3_000;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].sessions.map(session => session.id), ['session-0']);
});

test('desktop client refreshes live-status receipt time from session-activity keepalives', () => {
  const start = desktopSource.indexOf('function onSessionActivity(msg)');
  const end = desktopSource.indexOf('// Server signals that a previously-idle session', start);
  const handler = desktopSource.slice(start, end);
  assert.match(handler, /const receivedAt = Date\.now\(\)/);
  assert.match(handler, /s\._serverLiveStatusAt = receivedAt/);
});

test('heartbeat retries unchanged projections after aggregate build failure', async () => {
  const session = { id: 'build-failure', agentType: 'claude', jsonlPath: '/tmp/build.jsonl' };
  const sent = [];
  let fail = true;
  const heartbeat = loadHeartbeat({
    sessions: new Map([[session.id, session]]),
    wss: { clients: new Set([{ readyState: 1, send: payload => sent.push(payload) }]) },
    console: { error() {} },
    buildSlicedPayloads(items, buildOne) {
      const rows = items.map(buildOne);
      if (fail) return Promise.reject(new Error('build failed'));
      return Promise.resolve(rows);
    },
  });

  heartbeat.run();
  await flushHeartbeat();
  assert.equal(sent.length, 0);
  fail = false;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(sent.length, 1, 'the projection is retried because the failed build was not committed');
});

test('heartbeat retries unchanged projections after aggregate stringify failure', async () => {
  const session = { id: 'stringify-failure', agentType: 'claude', jsonlPath: '/tmp/stringify.jsonl' };
  const sent = [];
  let fail = true;
  const json = {
    parse: JSON.parse,
    stringify(value) {
      if (fail && value?.type === 'session-activity') throw new Error('stringify failed');
      return JSON.stringify(value);
    },
  };
  const heartbeat = loadHeartbeat({
    JSON: json,
    sessions: new Map([[session.id, session]]),
    wss: { clients: new Set([{ readyState: 1, send: payload => sent.push(payload) }]) },
    console: { error() {} },
  });

  heartbeat.run();
  await flushHeartbeat();
  assert.equal(sent.length, 0);
  fail = false;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(sent.length, 1, 'the projection is retried because stringify failure was not committed');
});

test('heartbeat retries unchanged projections after asynchronous send failure', async () => {
  const session = { id: 'send-failure', agentType: 'claude', jsonlPath: '/tmp/send.jsonl' };
  let fail = true;
  let attempts = 0;
  const client = {
    readyState: 1,
    send(_payload, callback) {
      attempts += 1;
      setImmediate(() => callback(fail ? new Error('send failed') : null));
    },
  };
  const heartbeat = loadHeartbeat({
    sessions: new Map([[session.id, session]]),
    wss: { clients: new Set([client]) },
    console: { error() {} },
  });

  heartbeat.run();
  await flushHeartbeat();
  assert.equal(attempts, 1);
  fail = false;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(attempts, 2, 'the same projection is retried after the send callback reports failure');
});

test('heartbeat waits for delayed sends after a fast failure before unlocking and retrying', async () => {
  const session = { id: 'fanout-wait', agentType: 'claude', jsonlPath: '/tmp/fanout-wait.jsonl' };
  let fastShouldFail = true;
  let fastAttempts = 0;
  let delayedAttempts = 0;
  const delayedCallbacks = [];
  const fastClient = {
    readyState: 1,
    send(_payload, callback) {
      fastAttempts += 1;
      setImmediate(() => callback(fastShouldFail ? new Error('fast failure') : null));
    },
  };
  const delayedClient = {
    readyState: 1,
    send(_payload, callback) {
      delayedAttempts += 1;
      delayedCallbacks.push(callback);
    },
  };
  const heartbeat = loadHeartbeat({
    sessions: new Map([[session.id, session]]),
    wss: { clients: new Set([fastClient, delayedClient]) },
    console: { error() {} },
  });

  heartbeat.run();
  await flushHeartbeat();
  assert.equal(fastAttempts, 1);
  assert.equal(delayedAttempts, 1);

  heartbeat.run();
  await flushHeartbeat();
  assert.equal(fastAttempts, 1, 'the in-flight guard remains locked while delayed delivery is outstanding');
  assert.equal(delayedAttempts, 1, 'the delayed client is not sent a duplicate while its first send is outstanding');

  fastShouldFail = false;
  delayedCallbacks.shift()(null);
  await flushHeartbeat();
  await flushHeartbeat();
  assert.equal(fastAttempts, 2, 'the failed client retries after every first-wave send settles');
  assert.equal(delayedAttempts, 1, 'the successfully delivered client is excluded from the retry');
});

test('heartbeat partial retry targets only clients whose prior delivery failed', async () => {
  const session = { id: 'partial-retry', agentType: 'claude', jsonlPath: '/tmp/partial-retry.jsonl' };
  let failSecond = true;
  let firstAttempts = 0;
  let secondAttempts = 0;
  const firstClient = {
    readyState: 1,
    send(_payload, callback) {
      firstAttempts += 1;
      setImmediate(() => callback(null));
    },
  };
  const secondClient = {
    readyState: 1,
    send(_payload, callback) {
      secondAttempts += 1;
      setImmediate(() => callback(failSecond ? new Error('partial failure') : null));
    },
  };
  const heartbeat = loadHeartbeat({
    sessions: new Map([[session.id, session]]),
    wss: { clients: new Set([firstClient, secondClient]) },
    console: { error() {} },
  });

  heartbeat.run();
  await flushHeartbeat();
  assert.equal(firstAttempts, 1);
  assert.equal(secondAttempts, 1);

  failSecond = false;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(firstAttempts, 1, 'a client with a successful ledger entry is not resent the projection');
  assert.equal(secondAttempts, 2, 'only the failed client receives the retry');
});

test('heartbeat times out a never-callback client and preserves healthy-client liveness next tick', async () => {
  const session = { id: 'send-timeout', agentType: 'claude', jsonlPath: '/tmp/send-timeout.jsonl' };
  const timers = createFakeTimeouts();
  let now = 100_000;
  let stalledAttempts = 0;
  let healthyAttempts = 0;
  const stalledClient = {
    readyState: 1,
    send() {
      stalledAttempts += 1;
    },
  };
  // Keep a callback-shaped signature while intentionally never invoking it.
  stalledClient.send = function send(_payload, _callback) {
    stalledAttempts += 1;
  };
  const healthyClient = {
    readyState: 1,
    send(_payload, callback) {
      healthyAttempts += 1;
      setImmediate(() => callback(null));
    },
  };
  const heartbeat = loadHeartbeat({
    Date: { now: () => now, parse: Date.parse },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    sessions: new Map([[session.id, session]]),
    wss: { clients: new Set([stalledClient, healthyClient]) },
    console: { error() {} },
  });

  heartbeat.run();
  await flushHeartbeat();
  assert.equal(stalledAttempts, 1);
  assert.equal(healthyAttempts, 1);
  const timeoutMs = timers.fireNext();
  assert.ok(timeoutMs > 0 && timeoutMs <= 3_000, `send timeout stays below liveness deadline: ${timeoutMs}`);
  await flushHeartbeat();

  now += 9_000;
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(stalledAttempts, 2, 'the stalled client is retried after timeout unlocks the wave');
  assert.equal(healthyAttempts, 2, 'the healthy client receives its due keepalive on the subsequent tick');
  timers.fireNext();
  await flushHeartbeat();
});

test('heartbeat ignores a successful callback that arrives after send timeout', async () => {
  const session = { id: 'late-callback', agentType: 'claude', jsonlPath: '/tmp/late-callback.jsonl' };
  const timers = createFakeTimeouts();
  const callbacks = [];
  let attempts = 0;
  const client = {
    readyState: 1,
    send(_payload, callback) {
      attempts += 1;
      callbacks.push(callback);
    },
  };
  const heartbeat = loadHeartbeat({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    sessions: new Map([[session.id, session]]),
    wss: { clients: new Set([client]) },
    console: { error() {} },
  });

  heartbeat.run();
  await flushHeartbeat();
  assert.equal(attempts, 1);
  assert.ok(timers.fireNext() <= 3_000);
  await flushHeartbeat();

  callbacks[0](null);
  await flushHeartbeat();
  heartbeat.run();
  await flushHeartbeat();
  assert.equal(attempts, 2, 'late success is ignored, so the timed-out delivery still retries');
  timers.fireNext();
  await flushHeartbeat();
});


test('model-sync read-pool results are transferred and parsed only in bounded pages', () => {
  assert.match(serverSource, /const _MODEL_SYNC_TRANSFER_PAGE_SIZE\s*=\s*MODEL_RESULT_PAGE_SIZE/);
  assert.match(serverSource, /__resultBuffer[\s\S]*byteLength\s*>\s*MAX_MODEL_RESULT_BYTES[\s\S]*JSON\.parse/,
    'main rejects oversized pages before parsing transferred JSON');
});

test('model-sync wrapper aggregates bounded pages in order and fails atomically', async () => {
  const start = serverSource.indexOf('async function _resolveAgentModelsOffThread');
  const end = serverSource.indexOf('\nconst _ctmSessionMemoryBreaker', start);
  const fnSource = serverSource.slice(start, end);
  assert.ok(start >= 0 && end > start, 'model wrapper source exists');
  const calls = [];
  let failPage = -1;
  let oversize = false;
  let parseCalls = 0;
  const context = {
    Buffer,
    JSON: { parse(text) { parseCalls += 1; return JSON.parse(text); }, stringify: JSON.stringify },
    process: { env: {} },
    // token-truth-stale plumbing referenced by the sliced server regions (no-ops here).
    runtimeContextTruth: require('../lib/runtime-context-truth'),
    recordSessionDiagnostic: () => {},
    _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; },
    indexModel: { _markTokenNoRecordReason: (s, reason) => { if (s) s._tokenNoRecordReason = reason; } },
    heartbeatToken: { _decorateTokenStale: (s, summary) => summary },
    _tokenStaleFlags: require('../lib/env-flags').createEnvFlags({ env: {}, warn: () => {} }),
    serverConfig: {},
    _MODEL_SYNC_TRANSFER_PAGE_SIZE: MODEL_RESULT_PAGE_SIZE,
    MAX_MODEL_RESULT_BYTES,
    _modelSyncBreaker: {},
    async _offthreadRead(options) {
      calls.push(options.payload.items.map(item => item.id));
      const page = calls.length - 1;
      if (page === failPage) return options.onFail(new Error('fixture failure'));
      return options.onSuccess({
        __resultBuffer: oversize ? Buffer.alloc(MAX_MODEL_RESULT_BYTES + 1) : Buffer.from(JSON.stringify({
          results: options.payload.items.map(item => ({ id: item.id, modelName: `model-${item.id}` })),
        })),
      });
    },
  };
  vm.runInNewContext(`${fnSource}\nthis.wrapper = _resolveAgentModelsOffThread;`, context);
  const items = Array.from({ length: MODEL_RESULT_PAGE_SIZE * 2 + 1 }, (_, index) => ({ id: `id-${index}` }));
  const result = await context.wrapper(items);
  assert.deepEqual(calls.map(page => page.length), [MODEL_RESULT_PAGE_SIZE, MODEL_RESULT_PAGE_SIZE, 1]);
  assert.deepEqual(Array.from(result, row => row.id), items.map(item => item.id));

  calls.length = 0;
  failPage = 1;
  assert.equal(await context.wrapper(items), null, 'one page failure rejects the aggregate');
  assert.deepEqual(calls.map(page => page.length), [MODEL_RESULT_PAGE_SIZE, MODEL_RESULT_PAGE_SIZE], 'later pages are not requested after failure');
  calls.length = 0; failPage = -1; oversize = true; parseCalls = 0;
  assert.equal(await context.wrapper(items), null, 'a page above the shared byte ceiling is rejected');
  assert.equal(parseCalls, 0, 'oversized data is rejected before JSON.parse');
});
