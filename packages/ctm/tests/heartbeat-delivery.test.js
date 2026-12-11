'use strict';

// The heartbeat-delivery contract.
// The 3 s live-status heartbeat must be independent of
//   (1) the saturable read-pool service lane — `_refreshHeartbeatTokenFileInfo` used to AWAIT the
//       service-class `resolveHeartbeatTokenPaths` op (10 s timeout) before it would build anything,
//       and
//   (2) any single client's stalled send callback — `_deliverHeartbeat` used to throw an
//       AggregateError if ANY client failed, so one client whose main thread was inside a long wake
//       tick discarded the tick for every other client (repeated timeouts).
//
// Reaches the private functions exactly the way tests/heartbeat-dirty-projection.test.js and
// tests/main-loop-attribution.test.js do: the "Live-status heartbeat (3s)" block is sliced out of
// the REAL server.js and evaluated in a vm context whose free identifiers are injected stubs.
// Nothing is reimplemented, interpolated or copied — the code under test is the shipped code.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { buildSlicedPayloads } = require('../lib/session-payload-slice');
const { createDirtyProjectionQueue } = require('../lib/dirty-projection-queue');
const { formatCtxWindowCensus, tallyCtxWindowCensus } = require('../lib/ctx-window-census');

const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');

const serverSource = readLogicalSource('packages/ctm/server.js');
const HEARTBEAT_START = '// --- Live-status heartbeat (3s) ---';
const HEARTBEAT_END = '// --- Unified 30-second maintenance loop ---';

function slice(startAnchor, endAnchor) {
  const start = serverSource.indexOf(startAnchor);
  const end = serverSource.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return serverSource.slice(start, end);
}

const heartbeatSource = slice(HEARTBEAT_START, HEARTBEAT_END);
// _tokenFileSignature / _rememberTokenSummary sit outside the heartbeat block but are reached by the
// memoized token summary; main-loop-attribution.test.js loads the same pair alongside the block.
const tokenSupportSource = slice('function _tokenFileSignature(', '\n// never compute a cold/unseeded token-usage read');
// The tick now partitions its recipients through the REAL
// `_partitionSessionClients` before it retries the retained inventory. Its declaration sits earlier in
// the pre-split server.js than the heartbeat section's marker, so the slice does not carry it — the
// real helper is extracted by the same source-slice machinery and evaluated beside the block (never a
// reimplementation, and never a stubbed partition result).
const peerPartitionSource = extractFunctionSource(serverSource, '_partitionSessionClients', { kind: 'function' }).text;
const HEARTBEAT_INTERVAL_MS = 3_000; // _perfTracker.namedInterval('timer:live-status-heartbeat', …, 3000)
const SEND_TIMEOUT_MS = 2_500; // _HEARTBEAT_SEND_TIMEOUT_MS
const DISCOVERY_TIMEOUT_MS = 10_000; // CTM_HEARTBEAT_TOKEN_DISCOVERY_TIMEOUT_MS default

// Virtual clock: `setTimeout`/`clearTimeout`/`Date.now` inside the slice are these, so a test can
// state exactly how much virtual time the tick consumed and which timers were still outstanding
// when a frame went out. Nothing here can be satisfied by a real 10 s wait.
function createClock(start = 1_000_000) {
  let current = start;
  let seq = 0;
  const timers = new Map();
  return {
    get now() { return current; },
    setTimeout(fn, ms) {
      seq += 1;
      timers.set(seq, { fn, at: current + Math.max(0, Number(ms) || 0) });
      return seq;
    },
    clearTimeout(id) { timers.delete(id); },
    pendingDelays() { return [...timers.values()].map(t => t.at - current).sort((a, b) => a - b); },
    advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        current = due[1].at;
        due[1].fn();
      }
      current = target;
    },
  };
}

function loadHeartbeat(overrides = {}) {
  const clock = overrides.clock || createClock();
  const sessions = overrides.sessions || new Map();
  const wss = overrides.wss || { clients: new Set() };
  const logged = [];
  const intervals = [];

  class SliceDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(clock.now);
      else super(...args);
    }
    static now() { return clock.now; }
  }

  const context = {
    Map, Set, WeakMap, Array, Number, JSON, Promise, Buffer, encodeURIComponent, String, Error,
    console: {
      error: (...args) => logged.push(args.map(a => (a && a.stack) || String(a)).join(' ')),
      warn: (...args) => logged.push(args.map(String).join(' ')),
      log() {},
    },
    Date: SliceDate,
    setImmediate,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: () => 0,
    sessions,
    wss,
    // The heartbeat's only other outbound path; the tick's own chain is what this file tests.
    _broadcastPayload: { reset() {}, retryRetained() {} },
    // This fixture is a hub with NO peer catalog stream wired — the optional
    // peer payload/stream are explicitly absent, so the real partition classifies every socket
    // through the existing `wantsSessionList` predicate exactly as the earlier fan-out did.
    wantsSessionList: require('../lib/tunnel-ws-compression').wantsSessionList,
    _peerCatalogStream: undefined,
    _peerCatalogPayload: undefined,
    rowCursorRegistry: { get: () => null },
    _cachedActiveSessionFileInfo: () => ({ fileSize: 0, modifiedAt: '' }),
    _statFilesOffThread: async paths => new Map(paths.map(filePath => [filePath, { exists: true, size: 0, mtimeMs: 1 }])),
    _sessionTokenSummary: () => null,
    _sameTokenSummarySignature: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    _standupLiveStatusWithReasonForSession: () => ({ status: 'running', reason: 'active' }),
    _isServerWaitingForInput: () => false,
    _serverObservedTimeMs: value => value || 0,
    _sessionHasOpenTurn: () => false,
    _activeTurnObservedMs: value => value || 0,
    _isRestoreInterruptedSession: () => false,
    waitProjection: require('../lib/session-wait-projection').waitProjection,
    _approvalAttentionFrame: () => ({ seq: 0, state: null }),
    _sessionPhaseProjection: () => null,
    _statusBindings: { timeDrivenTick: () => {} },
    statusRuntime: require('../lib/session-status-runtime'), // Keepalive frame is built on main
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
      namedInterval: (_label, fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    },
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
    // Default: no pool at all (discovery short-circuits); the tests that need the service lane
    // override both of these.
    _getReadPoolClient: undefined,
    _offthreadRead: async ({ onFail }) => onFail(),
    _runReadPoolOp: async (op, payload) => {
      assert.equal(op, 'serializeHeartbeatDelta', `unexpected read-pool op: ${op}`);
      const body = payload.metadataOnly
        ? { type: 'session-activity', sessions: [], keepalive: true, statusTimestamp: Number(payload.now) || 0, serverNow: Number(payload.now) || 0 }
        : { type: 'session-activity', sessions: Array.isArray(payload.rows) ? payload.rows : [], serverNow: Number(payload.now) || 0 };
      return { __resultBuffer: Buffer.from(JSON.stringify(body), 'utf8') };
    },
    _wsSend: (client, payload, options = {}) => {
      const callback = typeof options === 'function' ? options : options.callback;
      const result = client.send(payload, callback);
      // Mirrors the real _wsSend contract: a callback-shaped client.send owns the callback.
      if (callback && client.send.length < 2) callback(null);
      return result;
    },
    _refreshMemdaPendingPermissionsOffThread: async () => {},
    dbModule: { getDbPath: () => '/tmp/heartbeat-delivery-fake.db' },
    _shapeRuntimeContextTruth: truth => truth,
    formatCtxWindowCensus,
    tallyCtxWindowCensus,
    getSession: id => sessions.get(id),
    MEMDA_SESSIONS_DIR: '/tmp/heartbeat-delivery-memda-sessions',
    memdaTranscript: { MEMDA_PROJECT_ENTRY: {} },
    ...overrides,
  };
  context.clock = clock;

  vm.runInNewContext(`${tokenSupportSource}\n${peerPartitionSource}\n${heartbeatSource}\n;globalThis.__heartbeat = {
    run: _runLiveStatusHeartbeat,
    tokenDiscoveryInFlight: () => _heartbeatTokenDiscoveryInFlight,
    tokenDiscoveryRetryAt: _heartbeatTokenDiscoveryRetryAt,
    dirtyQueue: _heartbeatDirtyQueue,
    projectionMemo: _heartbeatProjectionMemo,
    fileInfo: _heartbeatTokenFileInfo,
    markDirty: _markHeartbeatDirty,
  };`, context);

  return { ...context.__heartbeat, context, clock, sessions, wss, logged, intervals };
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

function makeClient(onSend) {
  const client = {
    readyState: 1,
    frames: [],
    send(payload, callback) {
      client.frames.push(payload);
      return onSend ? onSend(payload, callback, client) : undefined;
    },
  };
  return client;
}

test('(a) a saturated service lane cannot hold the heartbeat tick', async () => {
  const clock = createClock();
  const session = { id: 'codex-1', agentType: 'codex', cmd: 'codex', cwd: '/tmp/proj' };
  const sessions = new Map([[session.id, session]]);
  const client = makeClient((_payload, callback) => callback(null));
  let discoveryStarts = 0;
  let discoverySettled = false;
  const discoveryCalls = [];

  const heartbeat = loadHeartbeat({
    clock,
    sessions,
    wss: { clients: new Set([client]) },
    _getReadPoolClient: () => ({}), // an enabled pool — the op is genuinely attempted
    _offthreadRead: (request) => {
      if (request?.op !== 'resolveHeartbeatTokenPaths') return Promise.resolve(request.onFail());
      discoveryCalls.push({ op: request.op, timeoutMs: request.timeoutMs, sessions: request.payload?.sessions?.length });
      discoveryStarts += 1;
      // The lane is saturated: the op spends its whole 10 s timeout and then fails. On BASE the
      // tick awaited this promise inside _refreshHeartbeatTokenFileInfo, so nothing was built or
      // sent for 10 s (and the whole tick was then discarded).
      return new Promise((resolve) => {
        clock.setTimeout(() => {
          discoverySettled = true;
          resolve(request.onFail());
        }, request.timeoutMs);
      });
    },
  });

  heartbeat.markDirty(session.id);
  const startedAt = clock.now;
  heartbeat.run();
  await flush();

  assert.equal(client.frames.length, 1, 'the tick still delivers a frame while the service lane is saturated');
  const frame = JSON.parse(client.frames[0]);
  assert.equal(frame.type, 'session-activity');
  assert.deepEqual(frame.sessions.map(row => row.id), ['codex-1']);
  // Measured on the VIRTUAL clock (wall-clock upper bounds are rejected in tests):
  // the frame went out while the 10 s op was still outstanding, so the tick waited for none of it —
  // let alone the 2 × 3 s interval the old await chain needed before it would build anything.
  assert.equal(clock.now - startedAt, 0, 'the tick consumed no virtual time at all — it never waited on the op');
  assert.ok(clock.now - startedAt < 2 * HEARTBEAT_INTERVAL_MS,
    'the tick stayed far inside 2 × the 3 s heartbeat interval');
  assert.equal(discoverySettled, false, 'the 10 s discovery op had not even failed yet');
  assert.equal(heartbeat.tokenDiscoveryInFlight(), true, 'at most one discovery is outstanding');
  assert.equal(discoveryCalls.length, 1);
  assert.equal(discoveryCalls[0].timeoutMs, DISCOVERY_TIMEOUT_MS,
    'the op that used to gate the tick is exactly the 10 s service-class read');
  assert.equal(discoveryCalls[0].sessions, 1);
  assert.deepEqual(clock.pendingDelays(), [DISCOVERY_TIMEOUT_MS],
    'the only outstanding timer is the discovery op the tick refused to wait for');

  // The guard: a second tick while the first discovery is still in flight starts no second op.
  heartbeat.run();
  await flush();
  assert.equal(discoveryStarts, 1, 'one discovery in flight blocks another from starting');
  heartbeat.run();
  await flush();
  assert.equal(discoveryStarts, 1);

  // When the op finally fails, the guard is released and the UNCHANGED per-session retry map
  // (30/60 s), not the 3 s tick, paces the next attempt.
  clock.advance(DISCOVERY_TIMEOUT_MS);
  await flush();
  assert.equal(discoverySettled, true, 'the detached op settled on its own 10 s timer, alone');
  assert.equal(heartbeat.tokenDiscoveryInFlight(), false, 'the in-flight guard is released');
  const retryAt = Number(heartbeat.tokenDiscoveryRetryAt.get(session.id));
  assert.ok(retryAt > clock.now && retryAt - clock.now <= 60_000,
    `the per-session retry map delays the next attempt (${retryAt - clock.now} ms) past the next tick`);
  heartbeat.run();
  await flush();
  assert.equal(discoveryStarts, 1, 'no new discovery while the per-session retry is pending');
});

test('(b) one stalled client does not cost the healthy client its tick', async () => {
  const clock = createClock(100_000);
  const session = { id: 's-1', agentType: 'claude', jsonlPath: '/tmp/s-1.jsonl' };
  const sessions = new Map([[session.id, session]]);
  let stalledCallback = null;
  const stalled = makeClient((_payload, callback) => { stalledCallback = callback; /* never fires yet */ });
  const healthy = makeClient((_payload, callback) => callback(null));
  const heartbeat = loadHeartbeat({ clock, sessions, wss: { clients: new Set([stalled, healthy]) } });
  heartbeat.markDirty(session.id);

  // --- tick 1: both clients are planned a full row; the stalled one never acknowledges. ---
  heartbeat.run();
  await flush();
  assert.equal(healthy.frames.length, 1);
  assert.equal(stalled.frames.length, 1);
  assert.equal(heartbeat.projectionMemo.size, 0, 'nothing is committed while the tick is still open');

  clock.advance(SEND_TIMEOUT_MS);
  await flush();
  assert.equal(heartbeat.projectionMemo.size, 1,
    'the projection memo is committed for the client that acknowledged');
  assert.equal(heartbeat.dirtyQueue.status().dirtyCount, 0,
    'the batch is NOT requeued when at least one client acknowledged');
  const committedSignature = [...heartbeat.projectionMemo.values()][0].signature;
  assert.equal(typeof committedSignature, 'string');

  // --- tick 2 (a later dirty tick, past the keepalive interval): the healthy client's row is
  // CONVERGED, so its tick is the metadataOnly
  // keepalive frame, while the stuck client's row (whose ledger never advanced) is re-sent in full
  // in the SAME tick. ---
  clock.advance(11_500); // 102_500 -> 114_000, i.e. > 9 s after the healthy client's last keepalive
  heartbeat.markDirty(session.id); // new live evidence rebuilds the projection the memo already holds
  heartbeat.run();
  await flush();
  assert.equal(healthy.frames.length, 2, 'the healthy client receives every tick it is due');
  const healthyFrame = JSON.parse(healthy.frames[1]);
  assert.equal(healthyFrame.keepalive, true, 'a converged row contributes nothing; the keepalive frame is the whole tick');
  assert.deepEqual(healthyFrame.sessions, [], 'no converged row is re-sent');
  assert.equal(stalled.frames.length, 2, "the stuck client's rows are re-sent on the next rebuild");
  const stalledRow = JSON.parse(stalled.frames[1]).sessions[0];
  assert.equal(stalledRow.id, 's-1');
  assert.ok('tokens' in stalledRow,
    'the stuck client, whose ledger never advanced, is sent the full row in the same tick');
  clock.advance(SEND_TIMEOUT_MS);
  await flush();
  assert.equal(heartbeat.dirtyQueue.status().dirtyCount, 0,
    'a tick the healthy client acknowledged is still not requeued');

  // --- the stuck client's callback finally fires; the resend stops once it acknowledges. ---
  const lateCallback = stalledCallback;
  assert.equal(typeof lateCallback, 'function', 'the stalled send owns a callback that never fired');
  const stalledClient = [...heartbeat.wss.clients][0];
  assert.equal(stalledClient, stalled);
  stalled.send = function send(payload, callback) {
    stalled.frames.push(payload);
    callback(null);
  };

  clock.advance(1_000);
  heartbeat.markDirty(session.id);
  heartbeat.run();
  await flush();
  assert.equal(stalled.frames.length, 3, 'the row is delivered again and this time acknowledged');
  assert.equal(healthy.frames.length, 2, 'no duplicate delivery to the healthy client');
  clock.advance(SEND_TIMEOUT_MS);
  await flush();

  clock.advance(1_000);
  heartbeat.markDirty(session.id);
  heartbeat.run();
  await flush();
  assert.equal(stalled.frames.length, 3, 'once acknowledged, the row is not re-sent');
  assert.equal(healthy.frames.length, 2);
  const committed = [...heartbeat.projectionMemo.values()][0];
  assert.equal(committed.signature, committedSignature,
    'the projection itself never changed — only per-client delivery state differed');
  lateCallback?.();
});

test('(c) with no client acknowledging, the batch is requeued', async () => {
  const clock = createClock(200_000);
  const session = { id: 's-2', agentType: 'claude', jsonlPath: '/tmp/s-2.jsonl' };
  const sessions = new Map([[session.id, session]]);
  const first = makeClient(() => {});
  const second = makeClient(() => {});
  const heartbeat = loadHeartbeat({ clock, sessions, wss: { clients: new Set([first, second]) } });
  heartbeat.markDirty(session.id);

  heartbeat.run();
  await flush();
  assert.equal(first.frames.length, 1);
  assert.equal(second.frames.length, 1);
  assert.equal(heartbeat.dirtyQueue.status().dirtyCount, 0, 'the batch is taken while the wave is open');

  clock.advance(SEND_TIMEOUT_MS);
  await flush();
  assert.equal(heartbeat.projectionMemo.size, 0, 'nothing is committed when no client acknowledged');
  assert.equal(heartbeat.dirtyQueue.status().dirtyCount, 1, 'the whole batch is requeued for the next tick');
  assert.ok(heartbeat.logged.some(line => line.includes('[heartbeat] delivery failed for 2 client(s) (0 sent)')),
    `the failure is logged with its cause: ${JSON.stringify(heartbeat.logged)}`);

  // A second all-failing tick inside the 10 s log window must not log again (once per 10 s).
  heartbeat.run();
  await flush();
  clock.advance(SEND_TIMEOUT_MS);
  await flush();
  assert.equal(heartbeat.logged.filter(line => line.includes('[heartbeat] delivery failed')).length, 1,
    'failed clients are logged at most once per 10 s');
});

// The steady state. `sentAny` is false both when a client FAILED and when no
// client needed anything — only the first is a reason to requeue. A tick whose every plan
// resolved `{ sent: false }` (nothing changed since the last delivery, keepalive not due
// yet) must commit the projection memo and leave the dirty queue empty. Requeueing there
// would rebuild the same batch every 3 s forever and never commit the memo. Built without
// contriving a private-state poke: the client's socket drops (the zero-client tick clears
// the memo) and the same client object reconnects with its per-client delivery ledger —
// a WeakMap entry that no clearing path touches — still holding every row.
test('(d) a tick where no client needs rows commits the memo and does not requeue', async () => {
  const clock = createClock(300_000);
  const session = { id: 's-3', agentType: 'claude', jsonlPath: '/tmp/s-3.jsonl' };
  const sessions = new Map([[session.id, session]]);
  const client = makeClient((_payload, callback) => callback(null));
  const wss = { clients: new Set([client]) };
  const heartbeat = loadHeartbeat({ clock, sessions, wss });
  heartbeat.markDirty(session.id);

  // tick 1: delivered and acknowledged — the client's ledger now holds the row.
  heartbeat.run();
  await flush();
  assert.equal(client.frames.length, 1);
  assert.equal(heartbeat.projectionMemo.size, 1, 'the acknowledged tick committed the memo');

  // The socket drops: the zero-client branch clears the memo and forces a full reconcile.
  wss.clients.delete(client);
  heartbeat.run();
  await flush();
  assert.equal(heartbeat.projectionMemo.size, 0, 'the zero-client tick clears the memo');
  assert.equal(client.frames.length, 1, 'and stages nothing for a client that is gone');

  // The same client rejoins. Its ledger still covers every row, so the next tick has
  // nothing to send — and nothing failed.
  wss.clients.add(client);
  clock.advance(1_000); // still inside the 9 s keepalive window, so no keepalive is due
  heartbeat.run();
  await flush();
  assert.equal(client.frames.length, 1, 'no client needed rows, so no frame went out');
  assert.equal(heartbeat.projectionMemo.size, 1,
    'a tick with nothing to send commits the memo — requeueing here would rebuild it forever');
  assert.equal(heartbeat.dirtyQueue.status().dirtyCount, 0, 'the batch is not requeued');

  // And it stays settled: the next tick rebuilds nothing.
  clock.advance(1_000);
  heartbeat.run();
  await flush();
  assert.equal(heartbeat.dirtyQueue.status().dirtyCount, 0);
  assert.equal(heartbeat.projectionMemo.size, 1);
});

test('the settle contract is structural: the tick neither awaits the discovery nor throws on a failed client', () => {
  const refresh = slice('async function _refreshHeartbeatTokenFileInfo(snapshot) {', '\nasync function _latestContextTruthBatchOffThread');
  assert.match(refresh, /_startHeartbeatTokenDiscovery\(snapshot\)/);
  assert.doesNotMatch(refresh, /await _discoverHeartbeatCodexTokenPaths/,
    'the 10 s service-class op is no longer on the tick critical path');

  const delivery = slice('async function _deliverHeartbeat(stagedMemo, snapshotIds, now) {', '\n// A boot-time census');
  assert.doesNotMatch(delivery, /AggregateError/,
    'per-client failures are settled, not thrown — one slow socket cannot discard the tick');
  assert.match(delivery, /if \(clients\.length === 0\) return null;/,
    'with no open client the verdict is null: nothing was staged, committed or requeued');
  assert.match(delivery, /return \{ sentAny: sentCount > 0, sentCount, failed \}/);

  const tick = slice('function _runLiveStatusHeartbeat() {', "\n_perfTracker.namedInterval('timer:live-status-heartbeat'");
  assert.match(tick, /if \(!delivery\) return;/);
  assert.match(tick, /if \(delivery\.failed\.length > 0 && !delivery\.sentAny\) \{\s*_heartbeatDirtyQueue\.requeue\(batch\.ids\);/,
    'the batch is requeued only when a client failed and none acknowledged');
  assert.doesNotMatch(tick, /if \(!delivery\?\.sentAny\)/,
    'a tick where no client needed rows is a success, never a requeue');
  assert.match(tick, /_commitHeartbeatProjectionMemo\(stagedMemo, snapshotIds\)/);
});
