'use strict';

// Fixtures extracted from tests/broadcast-serialize.test.js so the test file stays
// under the file-size cap. Moved verbatim; only require paths / __dirname depth
// were changed for this module's new location.

const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./source-slice');
const { ADMISSION_RESULTS } = require('../../lib/ws-send-admission');
const _broadcastReasonStats = require('../../lib/broadcast-reason-stats');
const { createBroadcastPayloadSerializer } = require('../../lib/broadcast-serialize');
const { buildListPayloads, encodeResult } = require('../../lib/session-list-delta');

const readRepoSource = (absPath) => require('./source-slice').readLogicalSource(
  path.relative(path.resolve(__dirname, '..', '..', '..', '..'), absPath).split(path.sep).join('/'));

// result frame `[u32 fullLen][full][u32 deltaLen][delta][rowHashes]`, which the serializer decodes.
// Every harness below therefore has to answer in that shape; `opResult` mirrors the real worker op
// (tests/session-list-delta.test.js pins the op itself) and `framedFull` is the degenerate
// full-only answer the earlier fakes used to hand back as a bare JSON string.
const opResult = (opPayload) => ({
  __resultBuffer: encodeResult(buildListPayloads(opPayload.envelope || opPayload, opPayload.base || null)),
});
const framedFull = (full) => ({ __resultBuffer: encodeResult({ full, delta: null, rowHashes: null }) });

const _wp4Breaker = () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} });

function broadcastHarness() {
  const delivered = [];
  const errors = [];
  let refuse = false;
  let admission = ADMISSION_RESULTS.SENT;
  let calls = 0;
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess, onFail }) => {
      calls += 1;
      return refuse ? onFail({ code: 'QUEUE_FULL', message: 'controlled capacity refusal' })
        : onSuccess(opResult(payload));
    },
    createBreaker: _wp4Breaker,
    runSyncProbed: () => { throw new Error('refusal must not fall back to main'); },
    wsSend: (_client, payload) => {
      if (admission === ADMISSION_RESULTS.SENT) delivered.push(JSON.parse(payload));
      return admission;
    },
    onSendError: (error) => errors.push(error),
  });
  return { serializer, delivered, errors, calls: () => calls,
    refuse: (value) => { refuse = value; }, admit: (value) => { admission = value; } };
}

function inventoryOptions(key, fresh = false) {
  return { fresh, elideNoop: true,
    sourceSessions: [{ _lightPayloadMemo: { key } }], isMemoBypass: () => false };
}

function serverBroadcastSandbox(serializer, overrides = {}) {
  const sourcePath = path.join(__dirname, '..', '..', 'server.js');
  const source = readRepoSource(sourcePath);
  const receipts = [];
  const retries = [];
  const retryCalls = [];
  const context = vm.createContext({
    // server.js builds the built-row signature via `require('./lib/broadcast-serialize')`.
    require: (id) => {
      if (id === './lib/broadcast-serialize') return require('../../lib/broadcast-serialize');
      // Rows gain `program`; the sandbox has no program store, so annotate as a no-op.
      if (id === './lib/program/payload-program') return { annotateProgramRows: (rows) => rows };
      throw new Error(`unexpected require in _finishBroadcast sandbox: ${id}`);
    },
    _broadcastReasonStats,
    _BROADCAST_ELIDE_NOOP: true,
    _lightPayloadMemo: { isMemoBypass: () => false },
    // The machine hub's merge seam as it behaves with zero registered machines (the same rows, an
    // empty remote signature): this sandbox proves the server's broadcast wiring, not the catalog.
    remoteMachineCatalog: { mergeSessionRows: (rows) => rows, lastMergeSignature: () => '' },
    // The sessions fan-out filters clients through the peer-link predicate.
    wantsSessionList: require('../../lib/tunnel-ws-compression').wantsSessionList,
    // `_finishBroadcast` spots a phone-only flush with the same
    // kind of capability predicate, and decides it through the serializer's contentless notification.
    wantsSessionPoke: require('../../lib/tunnel-ws-compression').wantsSessionPoke,
    // A hub with no peer catalog stream wired (a test that does not supply one) classifies
    // every socket as a browser, exactly like the earlier build.
    _peerCatalogStream: undefined,
    _peerCatalogPayload: undefined,
    _pokeSessionsChanged: () => {}, // the poke fan-out is proven in tests/sessions-poke-fanout.test.js
    _restoreInProgress: false,
    _CHUNKED_BROADCAST: false,
    _refreshSessionWorktreeStatusCache: () => Promise.resolve(),
    _heartbeatBuildInFlight: true, _heartbeatBuildPending: false,
    wss: { clients: new Set([{ readyState: 1 }]) },
    _broadcastPayload: {
      broadcast: (...args) => { const result = serializer.broadcast(...args); receipts.push(result); return result; },
      retryRetained: (...args) => { retryCalls.push(args[0]); const result = serializer.retryRetained(...args); retries.push(result); return result; },
      reset: () => serializer.reset(),
      // The real `S._broadcastPayload` IS this serializer, so the wrapper adds no behaviour: the
      // notification receipt is handed straight back to the caller.
      notifyChanged: (...args) => serializer.notifyChanged(...args),
    },
    // Per-test overrides (e.g. the real `isMemoBypass`) so this sandbox stays the one place the
    // server's `_finishBroadcast` wiring is exercised against the live source text.
    ...overrides,
  });
  vm.runInContext(['_finishBroadcast', '_runLiveStatusHeartbeat', '_doBroadcastSessionList',
    '_partitionSessionClients', '_broadcastPeerCatalog'].map(name =>
    extractFunctionSource(source, name, { sourcePath }).text).join('\n'), context);
  return { context, receipts, retries, retryCalls };
}


// A memo-bypassed row (type==='memda') never gets a `_lightPayloadMemo`, so a single one on
// the list used to null the whole elision signature and NOTHING ever elided (0 elided live). The
// caller can now hand back a signature of that row AS BUILT; these pin that this only ever ADDS
// elision — an absent, empty or non-string signature keeps today's always-send behaviour.
function mixedInventoryOptions(bypassRowSignature) {
  const options = {
    fresh: false,
    elideNoop: true,
    sourceSessions: [
      { id: 'memo-1', _lightPayloadMemo: { key: 'memo-1:key' } },
      { id: 'memda-1', type: 'memda' },
    ],
    isMemoBypass: (session) => session.type === 'memda',
  };
  if (bypassRowSignature !== undefined) options.bypassRowSignature = bypassRowSignature;
  return options;
}

const mixedEnvelope = () => ({
  type: 'sessions', restoring: false,
  sessions: [{ id: 'memo-1' }, { id: 'memda-1', type: 'memda' }],
});


const elisionEnvelope = () => ({ type: 'sessions', restoring: false, sessions: [{ id: 'a' }] });
const clientsOf = () => [{ readyState: 1 }];

// The two-row (memo + bypass) option builder, with the memo row's key AND the bypass row's part
// both variable, so a frame can move exactly one of them.
function mixedOptions({ memoKey = 'memo-1:key', bypass = 'w:row-1', fresh = false } = {}) {
  return {
    fresh,
    elideNoop: true,
    sourceSessions: [
      { id: 'memo-1', _lightPayloadMemo: { key: memoKey } },
      { id: 'memda-1', type: 'memda' },
    ],
    isMemoBypass: (session) => session.type === 'memda',
    bypassRowSignature: () => bypass,
  };
}

module.exports = {
  readRepoSource,
  opResult,
  framedFull,
  _wp4Breaker,
  broadcastHarness,
  inventoryOptions,
  serverBroadcastSandbox,
  mixedInventoryOptions,
  mixedEnvelope,
  elisionEnvelope,
  clientsOf,
  mixedOptions,
};
