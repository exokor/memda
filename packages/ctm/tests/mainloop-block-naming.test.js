'use strict';

// "name the blocks":
//
//   A block during an ALS-wrapped awaited op records op=<name>, attribution:'async-op';
//          with no sync span AND no ALS store it stays op=(unknown) and keeps the signal.
//   The ladder with mainThreadCpuDeltaMs=50/500 at load 3/core returns 'off-cpu';
//          400/500 returns 'main_cpu'.
//   A serializeSessionListPayload post >=150 ms logs rows and baseFullChars.
//   3 empty deltas + 2 non-empty frames on one link -> sessionFrames=5,
//          emptyDeltaFrames=3, and every frame still reaches resolveLinkFrame.
//
// Everything is driven through the real runLagTick seam (a stubbed perfTracker/mainloop-reporting);
// through the real buildEventLoopBlockEvidence; through the exported slow-post
// logger; through the real upstream frame handler over the link fixture.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { buildEventLoopBlockEvidence } = require('../lib/mainloop-reporting');
const { createMainloopObservability } = require('../lib/mainloop-observability');
const { _logSlowSessionListPost } = require('../lib/read-pool-worker-handle');
// server.js cannot be required (it boots the server), so the diagnostics-body test extracts
// the REAL apiDiagnosticsEventLoop from the composed logical source and drives it in a vm — the
// same pattern tests/ws-outbound-counters.test.js uses.
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice.js');

// ---------------------------------------------------------------------------------------------
// runLagTick names a no-sync-span block from the async-local op store
// ---------------------------------------------------------------------------------------------

function makePerfTracker(state) {
  return {
    SLEEP_BLOCK_MS: 30000,
    eventLoopBlockMs: () => state.blockedMs,
    getAttributionState: () => ({
      activeAsyncOperation: state.activeAsyncOperation || null,
      activeSyncSegment: state.activeSyncSegment || null,
    }),
    isSuspectedSleepBlock: () => false,
    recordEventLoopLagSample: () => ({ blockedMs: state.blockedMs, recorded: true, shouldReport: true }),
    loadPerCore: () => null,
    perfLogsEnabled: () => true,
    shouldLogPerf: () => false,
    getRecentSpans: () => ({ top: [] }),
    getEventLoopStats: () => ({ recentBlocks: [] }),
    eventLoopLagProfileSuffix: () => '',
  };
}

function buildObservability(state) {
  return createMainloopObservability({
    perfTracker: makePerfTracker(state),
    mainloopReporting: {
      captureEventLoopEvidenceBaseline: () => ({ mainThreadCpuMicros: 0, processCpuMicros: 0 }),
      findRecentSynchronousBlockEvidence: () => null, // no sync span covers the block
      buildEventLoopBlockEvidence: () => ({ signal: 'off-cpu', syncIoMsDelta: 0, mainDbMsDelta: 0, offCpuMs: 0, offCpuUnexplainedMs: 0 }),
    },
    dbModule: { getWriteLockStats: () => ({ busy: 0 }) },
    getSessions: () => new Map(),
    getMainDbCensus: () => ({ getRecentOps: () => [] }),
    eventLoopIncidents: { record: (input) => { state.incidents.push(input); return { id: 'el-test' }; } },
    getServerBootId: () => 'test-boot',
    getCtmReadPool: () => null,
    getCtmWorktreeWorker: () => null,
    getCtmDbWorker: () => null,
    mainloopDiagLogger: { maybeLog: () => {} },
    onSuspectedSleep: () => {},
    watchdogWorkerPath: path.join(__dirname, '..', 'workers', 'watchdog-worker.js'),
    logDir: os.tmpdir(),
    dataDir: path.join(os.tmpdir(), 'ctm-block-naming-test'),
    env: {},
    strFlag: (name, fallback) => fallback,
    inspectorModule: { Session: class { connect() {} disconnect() {} post() {} } },
  });
}

// runLagTick console-warns on the slow path; keep the noise out of the TAP stream but restore.
function withQuietConsole(fn) {
  const warn = console.warn;
  const error = console.error;
  console.warn = () => {};
  console.error = () => {};
  try { return fn(); } finally { console.warn = warn; console.error = error; }
}

test('a block with no sync span is named from the ALS op store, attribution async-op', () => {
  const state = { blockedMs: 300, incidents: [], activeAsyncOperation: { name: 'readPool:statFiles', start: 123 }, activeSyncSegment: null };
  const observability = buildObservability(state);
  withQuietConsole(() => observability._test.runLagTick(50));

  assert.equal(state.incidents.length, 1, 'the block produced exactly one incident');
  assert.equal(state.incidents[0].op, 'readPool:statFiles', 'the block takes the async-local op name');
  assert.equal(state.incidents[0].attribution, 'async-op', 'and it is attributed as an async op');
});

test('negative: no sync span AND no ALS store keeps (unknown) + the signal', () => {
  const state = { blockedMs: 300, incidents: [], activeAsyncOperation: null, activeSyncSegment: null };
  const observability = buildObservability(state);
  withQuietConsole(() => observability._test.runLagTick(50));

  assert.equal(state.incidents.length, 1);
  assert.equal(state.incidents[0].op, '(unknown)', 'nothing ran to name it');
  assert.equal(state.incidents[0].attribution, 'off-cpu', 'the signal is the attribution when there is no op');
});

test('a sync segment still wins over the async store (active-sync-span, not async-op)', () => {
  const state = {
    blockedMs: 300, incidents: [],
    activeAsyncOperation: { name: 'readPool:statFiles', start: 123 },
    activeSyncSegment: { name: 'scheduler:tick', start: 200 },
  };
  const observability = buildObservability(state);
  withQuietConsole(() => observability._test.runLagTick(50));

  assert.equal(state.incidents[0].op, 'scheduler:tick', 'a live sync segment is the more specific name');
  assert.equal(state.incidents[0].attribution, 'active-sync-span');
});

// ---------------------------------------------------------------------------------------------
// The ladder relabel (host-oversubscribed -> off-cpu; keep main_descheduled)
// ---------------------------------------------------------------------------------------------

const LOADED = { freeBytes: 8e9, totalBytes: 64e9, loadAvg: [3, 3, 3], cores: 1 }; // 3x/core
const MEM = { rss: 1000, heapUsed: 200, heapTotal: 300, external: 40, arrayBuffers: 20 };

test('mainThreadCpuDeltaMs=50/500 at load 3/core => off-cpu (was host-oversubscribed)', () => {
  const evidence = buildEventLoopBlockEvidence({}, {}, {
    blockedMs: 500, mainThreadCpuDeltaMs: 50, processCpuDeltaMs: 50, host: LOADED, memory: MEM,
  });
  assert.equal(evidence.mainThreadCpuPct, 10, 'under the 50% CPU bar');
  assert.equal(evidence.loadPerCore, 3, 'the run queue is still reported in evidence');
  assert.equal(evidence.signal, 'off-cpu');
});

test('mainThreadCpuDeltaMs=400/500 at load 3/core => main_cpu', () => {
  const evidence = buildEventLoopBlockEvidence({}, {}, {
    blockedMs: 500, mainThreadCpuDeltaMs: 400, processCpuDeltaMs: 400, host: LOADED, memory: MEM,
  });
  assert.equal(evidence.mainThreadCpuPct, 80, 'over the 50% CPU bar');
  assert.equal(evidence.signal, 'main_cpu');
});

// ---------------------------------------------------------------------------------------------
// A slow serializeSessionListPayload post logs its shape
// ---------------------------------------------------------------------------------------------

function payloadWith(rows, fullChars) {
  return {
    envelope: { sessions: Array.from({ length: rows }, (_, i) => ({ id: `s${i}` })) },
    base: { full: 'x'.repeat(fullChars) },
  };
}

function captureLogger() {
  const lines = [];
  return { lines, warn: (line) => lines.push(line) };
}

test('a serializeSessionListPayload post >=150ms logs rows and baseFullChars', () => {
  const logger = captureLogger();
  _logSlowSessionListPost(logger, 'serializeSessionListPayload', payloadWith(40, 12345), 150);
  assert.equal(logger.lines.length, 1, 'one line per slow post');
  assert.match(logger.lines[0], /serializeSessionListPayload post 150ms/);
  assert.match(logger.lines[0], /rows=40/);
  assert.match(logger.lines[0], /baseFullChars=12345/);
});

test('failure paths: <150ms, another op, and a malformed payload never throw', () => {
  const fast = captureLogger();
  _logSlowSessionListPost(fast, 'serializeSessionListPayload', payloadWith(40, 12345), 149);
  assert.equal(fast.lines.length, 0, 'a post under the floor is not logged');

  const otherOp = captureLogger();
  _logSlowSessionListPost(otherOp, 'statFiles', payloadWith(40, 12345), 5000);
  assert.equal(otherOp.lines.length, 0, 'only the serialize op is measured');

  const malformed = captureLogger();
  _logSlowSessionListPost(malformed, 'serializeSessionListPayload', null, 200);
  assert.equal(malformed.lines.length, 1, 'a slow post with no payload still reports once');
  assert.match(malformed.lines[0], /rows=0 baseFullChars=0/, 'absent fields log as zero, never throw');

  const noBase = captureLogger();
  _logSlowSessionListPost(noBase, 'serializeSessionListPayload', payloadWith(3, 0), 200);
  assert.match(noBase.lines[0], /rows=3 baseFullChars=0/, 'no base.full logs baseFullChars=0');
});

test('wiring: send() times postMessage and hands it to the slow-post logger', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'read-pool-worker-handle.js'), 'utf8');
  assert.match(source, /const postStart = Date\.now\(\);\s*\n\s*this\.worker\.postMessage\(message, transferred\?\.transferList \|\| \[\]\);\s*\n\s*_logSlowSessionListPost\(this\.logger, op, payload, Date\.now\(\) - postStart\);/,
    'postMessage is timed and the measured duration reaches the logger with the file logger');
});

// ---------------------------------------------------------------------------------------------
// Per-link session frame counters, driven through the real frame handler
// ---------------------------------------------------------------------------------------------

const linkModule = require('../lib/remote-machine-link');
const { FakeBoxSocket, makeDeps, readyLink } = require('./helpers/remote-machine-link-fixtures');

test('5 session frames (3 empty deltas) on one link -> sessionFrames=5, emptyDeltaFrames=3', () => {
  FakeBoxSocket.reset();
  linkModule._resetForTests();
  const seen = [];
  const h = makeDeps({ onSessionList: (l, rows) => seen.push({ link: l, rows }) });
  const { link, socket } = readyLink(h);

  const one = { id: 's1', title: 'One' };
  socket.frame({ type: 'sessions', restoring: false, listSeq: 1, sessions: [one] });
  socket.frame({ type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1, upsert: [{ ...one, title: 'One v2' }], remove: [], order: ['s1'] });
  socket.frame({ type: 'sessions-delta', restoring: false, listSeq: 3, baseSeq: 2, upsert: [], remove: [], order: ['s1'] });
  socket.frame({ type: 'sessions-delta', restoring: false, listSeq: 4, baseSeq: 3, upsert: [], remove: [], order: ['s1'] });
  socket.frame({ type: 'sessions-delta', restoring: false, listSeq: 5, baseSeq: 4, upsert: [], remove: [], order: ['s1'] });

  assert.equal(link.sessionFrames, 5, 'every inbound session frame is counted');
  assert.equal(link.emptyDeltaFrames, 3, 'only the three all-empty deltas are counted');
  assert.equal(seen.length, 5, 'every frame still reached resolveLinkFrame and was delivered');

  linkModule._resetForTests();
});

test('a delta carrying only a non-empty patch is NOT an empty delta', () => {
  FakeBoxSocket.reset();
  linkModule._resetForTests();
  const h = makeDeps({ onSessionList: () => {} });
  const { link, socket } = readyLink(h);

  socket.frame({ type: 'sessions', restoring: false, listSeq: 1, sessions: [{ id: 's1', title: 'One' }] });
  socket.frame({
    type: 'sessions-delta', restoring: false, listSeq: 2, baseSeq: 1,
    patch: [{ id: 's1', set: [['title', 'One v2']], unset: [] }], upsert: [], remove: [], order: ['s1'],
  });

  assert.equal(link.sessionFrames, 2);
  assert.equal(link.emptyDeltaFrames, 0, 'a patch-bearing delta changes state, so it is not empty');

  linkModule._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Diagnostics body — apiDiagnosticsEventLoop carries per-link peerSessionFrames
//
// The body is built in server/parts/59-api-diagnostics-2.js, which server.js cannot be required
// for (it boots). So the REAL handler is extracted from the composed logical source and driven in
// a vm; the sandbox stubs only the bare names the composition unaliases (S._perfTracker ->
// _perfTracker, wsOutbound._wsOutboundDiagnostics -> _wsOutboundDiagnostics, ...). Nothing here
// requires server.js or opens a DB.
// ---------------------------------------------------------------------------------------------

const _eventLoopHandlerSource = extractFunctionSource(
  readLogicalSource(path.resolve(__dirname, '..', 'server.js')), 'apiDiagnosticsEventLoop', { kind: 'function' }).text;

async function runEventLoopHandler({ links, listThrows, moduleMissing } = {}) {
  const response = { status: 0, body: '' };
  const sandbox = {
    JSON, Date,
    process: { _getActiveHandles: () => [] },
    _perfTracker: { getEventLoopStats: () => ({ blockedMs: 0 }) },
    _ctmReadPool: null, _ctmWorktreeWorker: null, _ctmFileResolverWorker: null, _ctmDbWorker: null,
    _eventLoopIncidents: { list: () => [] },
    _wsAdmissionCounters: {}, _wsAdmissionByClass: {}, _memdaAdmissionBySession: new Map(),
    _wsSolicitedReplyCounters: {},
    _wsOutbound: {}, _wsOutboundDiagnostics: () => ({ byLink: {}, byType: [] }),
    _memdaHistoryReadMissCounters: {},
    phoneSocketLedger: { counts: () => ({}), recent: () => [] },
    httpCompression: { compressionStats: () => ({ compressed: 0 }) },
    // The handler requires the link module from the composed root; the sandbox decides whether
    // that resolves. Any other require is a fixture bug, not a fallback.
    require: (id) => {
      if (id === './lib/remote-machine-catalog-watch') return { counters: () => ({}) };
      if (id === './lib/remote-machine-link') {
        if (moduleMissing) {
          const error = new Error("Cannot find module './lib/remote-machine-link'");
          error.code = 'MODULE_NOT_FOUND';
          throw error;
        }
        return { listLinks: () => { if (listThrows) throw new Error('link table unavailable'); return links || []; } };
      }
      throw new Error(`unexpected require(${id})`);
    },
  };
  const responseShim = {
    writeHead: (status) => { response.status = status; },
    end: (body) => { response.body = String(body); },
  };
  vm.runInNewContext(`${_eventLoopHandlerSource}\nthis.apiDiagnosticsEventLoop = apiDiagnosticsEventLoop;`, sandbox);
  await sandbox.apiDiagnosticsEventLoop({}, responseShim, new URL('http://127.0.0.1/api/diagnostics/event-loop'));
  return { status: response.status, body: JSON.parse(response.body) };
}

test('the event-loop diagnostics body carries per-link peerSessionFrames', async () => {
  const { status, body } = await runEventLoopHandler({
    links: [
      { machineInstanceId: 'box-a', kind: 'control', sessionFrames: 5, emptyDeltaFrames: 3 },
      { machineInstanceId: 'box-b', kind: 'viewer', sessionFrames: 2, emptyDeltaFrames: 0 },
    ],
  });
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(body.peerSessionFrames, [
    { machineId: 'box-a', kind: 'control', sessionFrames: 5, emptyDeltaFrames: 3 },
    { machineId: 'box-b', kind: 'viewer', sessionFrames: 2, emptyDeltaFrames: 0 },
  ]);
});

test('a listLinks() that throws omits the key, and the response still succeeds', async () => {
  const { status, body } = await runEventLoopHandler({ listThrows: true });
  assert.equal(status, 200, 'a link-table failure must never fail the diagnostics response');
  assert.equal(body.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'peerSessionFrames'), false,
    'the key is omitted, never a bare peerSessionFrames: null');
});

test('a missing link module omits the key rather than failing the response', async () => {
  const { status, body } = await runEventLoopHandler({ moduleMissing: true });
  assert.equal(status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'peerSessionFrames'), false);
});

test('the peerSessionFrames list is bounded to 64 entries', async () => {
  const links = Array.from({ length: 100 }, (_, i) => (
    { machineInstanceId: `box-${i}`, kind: 'control', sessionFrames: i, emptyDeltaFrames: 0 }));
  const { body } = await runEventLoopHandler({ links });
  assert.equal(body.peerSessionFrames.length, 64, 'a pathological link table cannot bloat the body');
  assert.equal(body.peerSessionFrames[63].machineId, 'box-63');
});

test('a link missing its counter fields reports zeros and an empty kind, never undefined', async () => {
  const { body } = await runEventLoopHandler({ links: [{ machineInstanceId: 'box-x' }] });
  assert.deepEqual(body.peerSessionFrames, [{ machineId: 'box-x', kind: '', sessionFrames: 0, emptyDeltaFrames: 0 }]);
});

test('an empty link table is an empty array (distinct from an unreadable one)', async () => {
  const { status, body } = await runEventLoopHandler({ links: [] });
  assert.equal(status, 200);
  assert.deepEqual(body.peerSessionFrames, [], 'zero links is a known-empty list, present as []');
});

test('a listLinks() that returns a non-array omits the key', async () => {
  const { status, body } = await runEventLoopHandler({ links: 'not-a-list' });
  assert.equal(status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'peerSessionFrames'), false,
    'a non-array result is unreadable, so the key is omitted like a throw');
});
