'use strict';

// Drives the real `handleMemdaMessageWithTranscriptLease` (the
// leased half of a Memda chat turn, lib/memda/turn.js) with a fully stubbed
// dependency surface, exactly the shape server.js wires at boot
// (`turn.REQUIRED_DEPS`).
//
// At base, `turn.js:611-612` awaited `_cacheMemdaSessionConversation(session)`
// (a best-effort cache warm of the row-store projection) and a permanently
// dead `_refreshMemdaSessionIndex(session)` before "sent" was ever emitted and
// the runtime turn opened. A livelocked import can hold the
// user's prompt in limbo. This test proves the bound directly: with
// the cache stub resolving only after a (mocked) 10s, "sent" and turn-open
// must still land -- the mocked delay never elapses while they do (no
// elapsed-time bound is asserted) -- and the stub's eventual rejection must be
// reported through the error sink rather than crashing or silently blocking the
// turn.
//
// Fake timers (node:test's built-in `t.mock.timers`) stand in for the 10s
// delay so this stays a sub-second test while still proving the bound holds
// against a slow/livelocked import, not just an instantly-resolving one.
//
// RED at base: `sent` / `_markServerSessionTurnOpen` do not fire until the
// mocked clock is advanced past the 10s cache stub delay.
//
// Honesty note: the first test below stubs
// `_cacheMemdaSessionConversation` itself to reject, so its error-sink
// assertion only proves turn.js's own `.catch` fires — the synchronous-throw
// failure mode (`_cacheMemdaSessionConversation` rejecting before its
// internal try/catch even runs, e.g. `_resolveMemdaHistorySource` throwing).
// The REAL production failure mode — `requestTargetedConversationImport`
// itself rejecting (a livelocked/failed targeted import) — is caught one
// frame deeper, inside `_cacheMemdaSessionConversation`'s own try/catch in
// server.js, and used to go to a console-only `catch`. The second test below
// proves THAT path reports through the error sink
// by vm-executing the real server.js function bodies with
// `requestTargetedConversationImport` stubbed to reject.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const turn = require('../lib/memda/turn');
const { createErrorSink } = require('../lib/error-sink');
const memdaClient = require('../lib/memda-client');
const acorn = require('acorn');
const submissionAck = require('../lib/submission-ack');
const { withTranscriptMutation } = require('../lib/memda-transcript-mutation');
const { submissionTextHash } = require('../lib/remote-relay-store');

// Real setImmediate (not mocked by t.mock.timers.enable({ apis: ['setTimeout'] }))
// flushes pending microtasks/macrotasks without advancing the fake clock.
function flush(times = 3) {
  return (async () => {
    for (let i = 0; i < times; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
}

function buildStubDeps({ getSession, cacheDelayMs, cacheRejects, errorSink, diagnostics, sentStatuses, turnOpenCalls }) {
  const deps = {};
  for (const name of turn.REQUIRED_DEPS) deps[name] = () => {};

  Object.assign(deps, {
    _acceptMemdaSubmissionEnvelope: async () => true,
    _appendMemdaPart: () => {},
    _appendMemdaTransportNotice: () => {},
    _appendMemdaTurnTerminal: () => {},
    _appendMemdaUserRowAtSubmit: () => {},
    _broadcastRuntimeWorkState: () => {},
    _broadcastMemdaSubmissionStatus: () => {},
    _cacheMemdaSessionConversation: () => new Promise((resolve, reject) => {
      setTimeout(() => (cacheRejects ? reject(new Error('cache import livelocked')) : resolve()), cacheDelayMs);
    }),
    _clearMemdaSessionWaiting: () => {},
    _confirmMemdaSubmissionDelivery: async () => true,
    _createMemdaCancelledError: () => Object.assign(new Error('cancelled'), { code: 'CANCELLED' }),
    _detachOwnerMutation: () => {},
    _friendlyMemdaReadyFailure: (err) => String((err && err.message) || 'Memda chat failed'),
    _handleMemdaSmartRoutingManagerTurn: async () => true,
    _hydrateMemdaSessionModelPreference: () => {},
    _isMemdaTransportFailure: () => false,
    _isMemdaTurnCancelled: () => false,
    _loadMemdaTurnContextOffThread: async () => ({ history: [], lastTurnTerminal: null, llmContext: null }),
    _markMeaningfulActivity: () => {},
    _markServerSessionTurnClosed: () => {},
    _markServerSessionTurnOpen: (session, ts) => { turnOpenCalls.push({ session, ts }); },
    _normalizeMemdaClientContextMessages: (msgs) => (Array.isArray(msgs) ? msgs : []),
    _persistMemdaSessionOffThread: () => {},
    _recordRuntimeInputResultForSession: () => {},
    _recordMemdaTranscriptAppend: () => {},
    _recordMemdaUsageSnapshotRuntimeTruth: () => {},
    _refreshRuntimeGoalProjectionForSession: async () => null,
    _rejectMemdaSubmission: async () => {},
    _resolveMemdaTurnAttachments: async () => [],
    _runtimeInputBaseForSession: (id, session, base) => ({ ...base }),
    _sendMemdaSubmissionStatus: (ws, id, clientMessageId, status, extra) => {
      sentStatuses.push({ status, extra });
    },
    _setMemdaSessionWaiting: () => {},
    _shortMemdaReadyError: (err) => String((err && err.message) || ''),
    _smartRoutingIntentForMessage: () => null,
    _syncMemdaDurableRowsAfterTurn: () => {},
    _wakeMemdaQueueSoon: () => {},
    _memdaLiveFrameOrderStamp: () => ({}),
    _memdaModelPayload: () => ({}),
    _memdaProgressTranscriptPart: () => null,
    _wsSend: () => {},
    broadcastSessionList: () => {},
    errorSink,
    normalizeMemdaClientModelSelection: () => ({ model: 'test-model', provider: 'anthropic', note: {} }),
    recordSessionDiagnostic: (sessionId, event, details) => { diagnostics.push({ sessionId, event, details }); },
    setupQueueForSession: () => {},
    CTM_HISTORY_DEFERRED_QUEUE: true,
    CTM_SUBMIT_ACK_TRUTH: false,
    MEMDA_ACTIVITY_RECENCY_ENABLED: false,
    MEMDA_CHAT_READY_RETRY_DELAYS_MS: '0',
    MEMDA_TRANSPORT_LOST_SUMMARY: 'Lost connection',
    _clearMemdaParkedPermissions: () => {},
    _memdaClearOnCloseEnabled: () => false,
    _memdaPermissionExpiryPushEnabled: () => false,
    runtimeWorkRegistry: {
      snapshot: () => ({ goal: null }),
      completeTurn: () => {},
      startTurn: () => {},
      applyMemdaProgress: () => {},
    },
    dbModule: {
      getPendingEscalations: async () => [],
    },
    queueEngine: { appendItems: () => {} },
    getSession,
  });

  return deps;
}

test('turn opens and "sent" is emitted while the cache import is stuck, its 10s delay never elapsing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const errorSinkCalls = [];
  const errorSink = createErrorSink({ persist: () => {} });
  const originalReport = errorSink.report;
  errorSink.report = (...args) => { errorSinkCalls.push(args); return originalReport.apply(errorSink, args); };

  const diagnostics = [];
  const sentStatuses = [];
  const turnOpenCalls = [];

  const session = {
    id: 'ctm-test-session',
    type: 'memda',
    chatSessionId: 'chat-test-session',
    jsonlPath: '/tmp/does-not-matter.jsonl',
    cwd: '/tmp',
    model_id: 'test-model',
    model_provider: 'anthropic',
    clients: [],
  };

  const deps = buildStubDeps({
    getSession: () => session,
    cacheDelayMs: 10_000,
    cacheRejects: true,
    errorSink,
    diagnostics,
    sentStatuses,
    turnOpenCalls,
  });
  turn.configure(deps);

  const originalRequestSse = memdaClient.requestSse;
  memdaClient.requestSse = async () => {
    throw new Error('stubbed: no live Memda in this test');
  };

  const msg = {
    id: session.id,
    text: 'continue',
    source: 'composer',
    clientMessageId: 'client-msg-1',
  };
  const permissionContinuation = { turnId: 'orig-turn-uuid' };

  let runError = null;
  const runPromise = turn.handleMemdaMessageWithTranscriptLease({}, msg, { permissionContinuation })
    .catch((e) => { runError = e; });

  try {
    // Real macrotask flush only — does NOT advance the mocked clock the 10s
    // cache stub is waiting on. If turn-open were still gated behind that
    // await (the base bug), none of this would have happened yet.
    await flush(6);

    assert.ok(sentStatuses.some((s) => s.status === 'sent'),
      `expected a 'sent' submission status without waiting on the cache import, got: ${JSON.stringify(sentStatuses)}`);
    assert.equal(turnOpenCalls.length, 1, 'expected _markServerSessionTurnOpen to be called exactly once');

    // The diagnostic's `ms < 1000` bound is deleted -- it compared a real Date.now()
    // delta (production measures it; the mocked clock here only fakes setTimeout) to a
    // wall-clock number. The verdict is the state: the two assertions above land after
    // real macrotask flushes with the mocked 10 s cache timer still un-advanced, so
    // turn-open provably did not wait on the cache import.
    const latencyDiag = diagnostics.find((d) => d.event === 'memda-turn-open-latency');
    assert.ok(latencyDiag, `expected a memda-turn-open-latency diagnostic, got events: ${JSON.stringify(diagnostics.map((d) => d.event))}`);
    assert.ok(latencyDiag.details.waits && typeof latencyDiag.details.waits === 'object', 'expected a waits breakdown on the diagnostic');

    // No error-sink report yet — the cache stub has not rejected because the
    // mocked clock has not been advanced.
    assert.equal(errorSinkCalls.length, 0, `expected no error-sink report before the cache stub's delay elapses, got: ${JSON.stringify(errorSinkCalls.map((a) => a[0]))}`);

    // Now advance the mocked clock past the 10s cache-import delay and let the
    // rejection's .catch handler run.
    t.mock.timers.tick(10_000);
    await flush(6);

    assert.ok(errorSinkCalls.some((args) => args[0] === 'memda-submit:cache'),
      `expected the cache import rejection to be reported through the error sink, got scopes: ${JSON.stringify(errorSinkCalls.map((a) => a[0]))}`);

    await runPromise;
    assert.equal(runError, null, `the turn must not throw/fail because the cache import rejected: ${runError}`);
  } finally {
    memdaClient.requestSse = originalRequestSse;
  }
});

// `_cacheMemdaSessionConversation` (server.js) has its OWN
// try/catch around `requestTargetedConversationImport` — the real livelocked-
// import failure mode surfaces THERE, one frame below turn.js's `.catch`, and
// used to go to a console-only `console.error(...)`, never reaching the error
// sink at all. Extracts and vm-executes the real `_resolveMemdaHistorySource`
// + `_cacheMemdaSessionConversation` function bodies from server.js (not a
// hand-written re-description of them) with `requestTargetedConversationImport`
// stubbed to reject, so the RED/GREEN proof is against the actual source text.
const SERVER_PATH = path.join(__dirname, '..', 'server.js');

function extractFunction(source, signature, name) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `could not find ${name} in server.js`);
  const nextFnMatch = /\n(?:async )?function /g;
  nextFnMatch.lastIndex = start + signature.length;
  const next = nextFnMatch.exec(source);
  assert.ok(next, `could not find the end of ${name} in server.js`);
  return source.slice(start, next.index);
}

test('a real requestTargetedConversationImport rejection is reported through the error sink, not console-only', async () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const resolveSourceFn = extractFunction(serverSource, 'function _resolveMemdaHistorySource(sessionOrId) {', '_resolveMemdaHistorySource');
  const cacheFn = extractFunction(serverSource, 'async function _cacheMemdaSessionConversation(sessionOrId, history = null) {', '_cacheMemdaSessionConversation');

  // Sanity: the fix must be present in the extracted source (this is the RED
  // proof's other half — reverting server.js makes this assertion itself the
  // failing one, since the base source has no errorSink.report call here).
  assert.match(cacheFn, /errorSink\.report\('memda-session-cache'/,
    "sanity: _cacheMemdaSessionConversation's catch must report through the error sink");

  const errorSinkCalls = [];
  const sandbox = {
    HOSTNAME: 'test-host',
    // Sibling helper of the vm-executed functions in the composed server source (31-resolve-memda):
    // the vm context gets only the globals named here, so the `agentSessionId` mint
    // `_resolveMemdaHistorySource` reaches for must be supplied. In tools the pair is the identity,
    // so this is exactly the old `memda-<id>` literal (packages/shared/session-id.js).
    _memdaAgentSessionId: (id) => `memda-${id}`,
    requestTargetedConversationImport: async () => {
      throw new Error('targeted import rejected (simulated livelock)');
    },
    errorSink: {
      report: (...args) => { errorSinkCalls.push(args); },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${resolveSourceFn}\n${cacheFn}`, sandbox);

  const result = await sandbox._cacheMemdaSessionConversation({ type: 'memda', id: 'ctm-cache-test', jsonlPath: '/tmp/does-not-matter.jsonl' });

  assert.equal(result, 0, '_cacheMemdaSessionConversation must resolve 0 on a rejected import, never throw');
  assert.equal(errorSinkCalls.length, 1, `expected exactly one error-sink report, got: ${JSON.stringify(errorSinkCalls)}`);
  assert.equal(errorSinkCalls[0][0], 'memda-session-cache');
  assert.equal(errorSinkCalls[0][2].sessionId, 'ctm-cache-test');
  assert.equal(errorSinkCalls[0][2].reason, 'memda-cache-requested');
});

// The outbound Memda chat body carries the session's
// model_registry_id/model_provider_id chip pin (lib/memda/turn.js) when the
// session has them, and omits both fields (undefined, never '') otherwise.
test('the outbound Memda body carries the session chip pin, and omits it when unset', async () => {
  const errorSink = createErrorSink({ persist: () => {} });
  const capturedBodies = [];
  const originalRequestSse = memdaClient.requestSse;
  memdaClient.requestSse = async (endpoint, options) => {
    capturedBodies.push(options.body);
    throw new Error('stubbed: no live Memda in this test');
  };

  async function runOnce(session) {
    const deps = buildStubDeps({
      getSession: () => session,
      cacheDelayMs: 0,
      cacheRejects: false,
      errorSink,
      diagnostics: [],
      sentStatuses: [],
      turnOpenCalls: [],
    });
    turn.configure(deps);
    const msg = { id: session.id, text: 'continue', source: 'composer', clientMessageId: `client-${session.id}` };
    await turn.handleMemdaMessageWithTranscriptLease({}, msg, {}).catch(() => {});
  }

  try {
    await runOnce({
      id: 'ctm-pin-session', type: 'memda', chatSessionId: 'chat-pin-session',
      jsonlPath: '/tmp/does-not-matter.jsonl', cwd: '/tmp',
      model_id: 'test-model', model_provider: 'anthropic',
      model_registry_id: 'B:claude-opus-5', model_provider_id: 'B',
      clients: [],
    });
    const pinnedBody = capturedBodies[0];
    capturedBodies.length = 0;

    await runOnce({
      id: 'ctm-nopin-session', type: 'memda', chatSessionId: 'chat-nopin-session',
      jsonlPath: '/tmp/does-not-matter.jsonl', cwd: '/tmp',
      model_id: 'test-model', model_provider: 'anthropic',
      clients: [],
    });
    const unpinnedBody = capturedBodies[0];

    assert.ok(pinnedBody, 'expected a captured request body for the pinned session');
    assert.equal(pinnedBody.model_registry_id, 'B:claude-opus-5');
    assert.equal(pinnedBody.model_provider_id, 'B');

    assert.ok(unpinnedBody, 'expected a captured request body for the unpinned session');
    assert.equal(unpinnedBody.model_registry_id, undefined);
    assert.equal(unpinnedBody.model_provider_id, undefined);
  } finally {
    memdaClient.requestSse = originalRequestSse;
  }
});

// ---------------------------------------------------------------------------
// In-flight admission reconciliation — the real caller protocol (TESTS ONLY).
//
// Joined ready callers reconcile the recorded phase without recursively
// receiving or executing again. Only released_unready allows ordinary retry
// arbitration. The original defect resolved both checkpoints to undefined and
// recursed on accepted_retry while the original claim was still held.
// owner_ready proves only that the process reached its readiness checkpoint;
// released_unready proves only that the claim was given up beforehand. Neither
// outcome proves durable acceptance, process death or a provider no-post boundary.
//
// This harness compiles the REAL caller, acceptance routine and stored-response
// formatter FunctionDeclaration bodies out of server.js
// by Acorn range and runs ONLY those bodies in a vm context whose globals are
// the explicit dependency surface built below: the real
// `createInFlightSubmissionRegistry`, the real `classifyDuplicateSubmission`,
// the real `withTranscriptMutation` lease owner, the real sha-256 submission
// text hash, an explicitly IN-MEMORY (NOT durable) row adapter, and stubs for
// everything else that throw on touch. No server boot, no sqlite, no network, no
// timers, no provider.
//
// The regression is causal, not a timing guess: the injected receive counts its
// calls and, on a SECOND receive while the original registry claim is still held,
// records the re-entry and fails an assertion reading
// `duplicate_reentered_while_owner_held`. That sentinel is a test-only anti-hang
// observation — never a production request cap.
// ---------------------------------------------------------------------------

const A2_IN_FLIGHT = Object.freeze({
  sessionId: 'ctm-a2-in-flight-session',
  clientMessageId: 'client-a2-in-flight-1',
  text: 'A2 in-flight duplicate reconciliation',
  source: 'composer',
});

// The REAL functions this file drives, extracted by Acorn range and parsed
// lazily ONCE per process. server.js is ~2 MB and contains a NUL byte, so it is
// read with fs.readFileSync — never discovered by a text search — and only the
// named declarations are compiled.
let cachedServerFunctions = null;
function serverFunctionSource(name) {
  if (!cachedServerFunctions) {
    const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    const ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      allowHashBang: true,
    });
    const found = new Map();
    const seen = new Set();
    (function walk(node) {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const child of node) walk(child);
        return;
      }
      if (typeof node.type !== 'string') return;
      if (node.type === 'FunctionDeclaration' && node.id && node.id.type === 'Identifier') {
        found.set(node.id.name, source.slice(node.start, node.end));
      }
      for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'start' || key === 'end') continue;
        walk(node[key]);
      }
    })(ast);
    cachedServerFunctions = found;
  }
  const body = cachedServerFunctions.get(name);
  assert.ok(body, `server.js must still declare function ${name}`);
  return body;
}

// Any branch this mechanism test does not exercise (queue deferral, rejection,
// owner-mismatch diagnostics, console output) fails loudly instead of silently
// satisfying an assertion.
function unsupportedInjectedBranch(name) {
  return () => { throw new Error(`unsupported_injected_branch:${name}`); };
}

function buildInFlightHarness(options = {}) {
  const sessionId = options.sessionId || A2_IN_FLIGHT.sessionId;
  const clientMessageId = options.clientMessageId || A2_IN_FLIGHT.clientMessageId;
  const text = options.text || A2_IN_FLIGHT.text;
  const source = options.source || A2_IN_FLIGHT.source;

  const session = { id: sessionId, type: 'memda', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const registry = submissionAck.createInFlightSubmissionRegistry();
  const runtimeInput = { inputId: `memda:${clientMessageId}`, action: 'memda-message', text, source };
  const ws = { readyState: 1 };

  // Test-only IN-MEMORY row adapter: `rows` stands in for the
  // ctm_runtime_input_envelopes row keyed by this submission's fixed input id.
  // This is NOT a durability proof — nothing here persists, crashes, or survives
  // a process boundary. The acceptance writer below writes the same accepted
  // shape the durable writer returns, and every classification of a row is the
  // REAL submission-ack classifier, never a hand-rolled expectation.
  const rows = new Map();

  let receiveCount = 0;
  let readCount = 0;
  let reenteredWhileHeld = 0;
  const statuses = [];
  const storedDecisions = [];
  const acceptedWrites = [];
  const executorCalls = [];
  const submissionDiagnostics = [];
  const submissionEvents = [];
  let storedSenderFromServer = null;

  async function _receiveMemdaSubmissionEnvelope(receiveSession, receiveMsg) {
    receiveCount += 1;
    // TEST-ONLY anti-hang observation, never a production request cap: this
    // harness holds at most one claim key, so a non-empty registry on a SECOND
    // receive means the ORIGINAL claim is still held — exactly the recursive
    // re-entry this regression exists to prove.
    if (receiveCount > 1 && registry.size() > 0) {
      reenteredWhileHeld += 1;
      assert.fail(`duplicate_reentered_while_owner_held: receive #${receiveCount} with ${registry.size()} claim(s) still held`);
    }
    const existing = rows.get(clientMessageId);
    if (!existing) {
      rows.set(clientMessageId, {
        input_id: `memda:${clientMessageId}`,
        result: 'received',
        result_reason: 'lane_received',
        metadata: { clientMessageId, source },
      });
    }
    const storedDecision = existing
      ? submissionAck.classifyDuplicateSubmission(existing, submissionTextHash(receiveMsg?.text || ''))
      : { action: 'proceed' };
    // Race seam for the delivered-row control: a controlled adapter may advance
    // the stored row after this read and before the post-ready read.
    if (typeof options.advanceRowAfterReceive === 'function') options.advanceRowAfterReceive(rows);
    return { storedDecision, runtimeInput: existing ? null : runtimeInput, persisted: true };
  }

  async function _readStoredMemdaSubmissionDecision(readSessionId, readClientMessageId) {
    readCount += 1;
    if (options.readDecisionError) return { action: 'error', reason: 'dedup_unavailable' };
    return submissionAck.classifyDuplicateSubmission(
      rows.get(readClientMessageId) || null, submissionTextHash(text),
    );
  }

  function _sendStoredMemdaSubmissionDecision(sendWs, sendSessionId, sendClientMessageId, decision, decisionSource) {
    storedDecisions.push({
      sessionId: sendSessionId, clientMessageId: sendClientMessageId, decision, source: decisionSource,
    });
    assert.equal(typeof storedSenderFromServer, 'function', 'forward to the actual server formatter');
    return storedSenderFromServer(sendWs, sendSessionId, sendClientMessageId, decision, decisionSource);
  }

  function _sendMemdaSubmissionStatus(statusWs, statusSessionId, statusClientMessageId, status, details = {}) {
    submissionEvents.push(`status:${status}`);
    const frame = submissionAck.memdaSubmissionStatusFrame(statusSessionId, statusClientMessageId, status, details);
    statuses.push({ sessionId: statusSessionId, clientMessageId: statusClientMessageId, status, details, frame });
    return true;
  }

  function _recordRuntimeInputAcceptedForSession(writeSessionId, writeSession, writeRuntimeInput) {
    const acceptedRow = {
      input_id: `memda:${clientMessageId}`,
      result: 'accepted',
      result_reason: 'lane_accepted',
      metadata: { clientMessageId, source, text_hash: submissionTextHash(text) },
    };
    rows.set(clientMessageId, acceptedRow);
    acceptedWrites.push({ sessionId: writeSessionId, runtimeInput: writeRuntimeInput, row: acceptedRow });
    // Match the production recorder's wrapper without pretending this adapter persists.
    return { inputId: writeRuntimeInput.inputId, envelope: acceptedRow, event: null };
  }

  const memdaTurnApi = {
    handleMemdaMessageWithTranscriptLease(runWs, runMsg, runInternal) {
      executorCalls.push({ ws: runWs, msg: runMsg, internal: runInternal });
      return { executed: true, clientMessageId: String(runMsg?.clientMessageId || '') };
    },
  };

  const sandbox = {
    sessions,
    // The REAL module object: the fix's caller-side wrapper reaches its helper
    // through `submissionAck.` exactly as server.js does, so a missing binding
    // here would fail the harness with a false VM ReferenceError instead of
    // measuring the protocol.
    submissionAck,
    CTM_SUBMIT_JOURNAL_FIRST: true,
    CTM_SUBMIT_ACK_TRUTH: true,
    _receiveMemdaSubmissionEnvelope,
    _sessionOwnerDecisionAsync: async () => ({ ok: true }),
    _ownerDecisionInvalidRequest: unsupportedInjectedBranch('_ownerDecisionInvalidRequest'),
    _emitOwnerMismatchDiagnostic: unsupportedInjectedBranch('_emitOwnerMismatchDiagnostic'),
    _readStoredMemdaSubmissionDecision,
    _sendStoredMemdaSubmissionDecision,
    memdaSubmissionInFlight: registry,
    remoteRelayStore: { submissionTextHash },
    withTranscriptMutation,
    memdaTurnApi,
    _rejectMemdaSubmission: unsupportedInjectedBranch('_rejectMemdaSubmission'),
    _sendMemdaSubmissionStatus,
    deferQueueSend: unsupportedInjectedBranch('deferQueueSend'),
    _recordRuntimeInputAcceptedForSession,
    recordSessionDiagnostic: (sessionId, event, details) => {
      submissionEvents.push(`diagnostic:${event}`);
      submissionDiagnostics.push({ sessionId, event, details });
    },
    console: {
      log: unsupportedInjectedBranch('console.log'),
      warn: unsupportedInjectedBranch('console.warn'),
      error: unsupportedInjectedBranch('console.error'),
    },
  };

  vm.createContext(sandbox);
  vm.runInContext([
    serverFunctionSource('handleMemdaMessage'),
    serverFunctionSource('_acceptMemdaSubmissionEnvelope'),
    serverFunctionSource('_sendStoredMemdaSubmissionDecision'),
  ].join('\n'), sandbox, { filename: 'server.js#a2-in-flight' });
  storedSenderFromServer = sandbox._sendStoredMemdaSubmissionDecision;
  sandbox._sendStoredMemdaSubmissionDecision = _sendStoredMemdaSubmissionDecision;

  return {
    sandbox,
    session,
    sessions,
    registry,
    rows,
    ws,
    runtimeInput,
    clientMessageId,
    claimKey: `${session.id}:${clientMessageId}`,
    textHash: submissionTextHash(text),
    ownerMsg: { id: session.id, text, source, clientMessageId },
    duplicateMsg: { id: session.id, text, source, clientMessageId },
    receiveCount: () => receiveCount,
    readCount: () => readCount,
    reenteredWhileHeld: () => reenteredWhileHeld,
    statuses: () => statuses,
    storedDecisions: () => storedDecisions,
    acceptedWrites: () => acceptedWrites,
    executorCount: () => executorCalls.length,
    executorCalls: () => executorCalls,
    submissionDiagnostics: () => submissionDiagnostics,
    submissionEvents: () => submissionEvents,
  };
}

// The owner's side of the protocol: hold the real registry claim, then run the
// REAL `_acceptMemdaSubmissionEnvelope` with its actual claim key/token, which
// marks the claim ready and emits the first accepted status.
async function acceptAsInFlightOwner(harness, claim) {
  const accepted = await harness.sandbox._acceptMemdaSubmissionEnvelope(
    harness.ws,
    harness.session,
    harness.ownerMsg,
    {
      submissionEnvelope: { runtimeInput: harness.runtimeInput },
      submissionClaimKey: harness.claimKey,
      submissionClaimToken: claim.token,
    },
    harness.runtimeInput,
  );
  assert.equal(accepted, true, 'the real acceptance must succeed');
  const [firstStatus] = harness.statuses();
  assert.ok(firstStatus, 'acceptance must emit a submission status');
  assert.equal(firstStatus.status, 'accepted');
  assert.equal(firstStatus.details.reason, 'envelope_accepted');
  assert.equal(harness.acceptedWrites().length, 1, 'the accepted writer must have recorded exactly one accepted row');
  assert.equal(harness.rows.get(harness.clientMessageId).result, 'accepted');
  return accepted;
}

test('in-flight acceptance replays without re-entering the live owner', async (t) => {
  const harness = buildInFlightHarness();
  const owner = harness.registry.begin(harness.claimKey, harness.textHash);
  assert.equal(owner.owner, true, 'the original submission must own the in-flight claim');
  t.after(() => { harness.registry.finish(harness.claimKey, owner.token); });

  await acceptAsInFlightOwner(harness, owner);
  assert.equal(harness.registry.size(), 1, 'the original owner still holds the claim after acceptance');

  // The duplicate arrives while the original owner still holds the claim: its
  // receipt carries the real classifier's verdict on the accepted row.
  await harness.sandbox.handleMemdaMessage(harness.ws, harness.duplicateMsg, {});

  assert.equal(harness.receiveCount(), 1, 'the duplicate must be received exactly once');
  assert.equal(harness.reenteredWhileHeld(), 0, 'the duplicate must not re-enter while the original claim is held');
  assert.deepEqual(harness.storedDecisions().map((entry) => entry.decision), [
    { action: 'replay', replayStatus: 'accepted', reason: 'duplicate_replay' },
  ], 'the duplicate must be answered with one accepted replay decision');
  assert.equal(harness.executorCount(), 0, 'no new turn execution');
  assert.equal(harness.registry.size(), 1, 'the original claim is still held');
  assert.deepEqual(harness.submissionDiagnostics(), [], 'accepted replay earns no durable-delivery counter');
});

test('ready waiters do not invent acceptance for an advanced or unavailable recorded phase', async (t) => {
  const unsuccessful = 'The original submission has a recorded unsuccessful outcome. This replay did not start another attempt.';
  const deferred = 'The original submission is recorded as deferred. This replay did not start another attempt.';
  const unavailable = 'CTM cannot yet reconcile the original request. This replay has not started an additional attempt.';
  const cases = [
    ['rejected', 'failed', false, unsuccessful],
    ['cancelled', 'failed', false, unsuccessful],
    ['deferred', 'blocked', true, deferred],
    ['pending', 'blocked', true, unavailable],
    ['received', 'blocked', true, unavailable],
    ['orphaned', 'blocked', true, unavailable],
    [null, 'blocked', true, unavailable],
  ];
  for (const [phase, status, retryable, message] of cases) {
    await t.test(phase === null ? 'missing row' : phase, async (child) => {
      const harness = buildInFlightHarness({
        advanceRowAfterReceive: rows => {
          if (phase === null) rows.delete(harness.clientMessageId);
          else rows.set(harness.clientMessageId, { input_id: harness.runtimeInput.inputId, result: phase });
        },
      });
      const owner = harness.registry.begin(harness.claimKey, harness.textHash);
      child.after(() => { harness.registry.finish(harness.claimKey, owner.token); });
      await acceptAsInFlightOwner(harness, owner);
      await harness.sandbox.handleMemdaMessage(harness.ws, harness.duplicateMsg, {});
      assert.equal(harness.receiveCount(), 1);
      assert.equal(harness.reenteredWhileHeld(), 0);
      assert.equal(harness.executorCount(), 0);
      assert.equal(harness.registry.size(), 1, 'replying must not release the original claim');
      const frame = harness.statuses().at(-1).frame;
      assert.equal(frame.status, status);
      assert.equal(frame.retryable, retryable);
      assert.equal(frame.message, message);
      assert.equal(frame.signal, '', 'no delivery proof may be invented');
      assert.deepEqual(harness.submissionDiagnostics(), [], 'negative or unavailable replay earns no durable-delivery counter');
      assert.doesNotMatch(frame.message, /Already accepted|not submitted|safe to retry/i);
    });
  }
});

test('a failed post-ready read returns a reconciliation reply without re-entry', async (t) => {
  const harness = buildInFlightHarness({ readDecisionError: true });
  const owner = harness.registry.begin(harness.claimKey, harness.textHash);
  t.after(() => { harness.registry.finish(harness.claimKey, owner.token); });
  await acceptAsInFlightOwner(harness, owner);
  await harness.sandbox.handleMemdaMessage(harness.ws, harness.duplicateMsg, {});
  assert.equal(harness.receiveCount(), 1);
  assert.equal(harness.reenteredWhileHeld(), 0);
  assert.equal(harness.executorCount(), 0);
  assert.equal(harness.registry.size(), 1);
  const frame = harness.statuses().at(-1).frame;
  assert.equal(frame.status, 'blocked');
  assert.equal(frame.reason, 'dedup_unavailable');
  assert.equal(frame.retryable, true);
  assert.equal(frame.message, 'CTM cannot yet reconcile the original request. This replay has not started an additional attempt.');
  assert.equal(frame.signal, '');
  assert.deepEqual(harness.submissionDiagnostics(), [], 'a read error earns no durable-delivery counter');
});

test('control: a duplicate becomes the sole executor once an unready owner releases', async (t) => {
  const harness = buildInFlightHarness();
  const owner = harness.registry.begin(harness.claimKey, harness.textHash);
  assert.equal(owner.owner, true);
  t.after(() => { harness.registry.finish(harness.claimKey, owner.token); });

  // A forwarding facade over the real registry, with an explicit Promise barrier
  // naming the moment the duplicate reached the real non-owner branch.
  const beginResults = [];
  let releaseNonOwnerBegin;
  const nonOwnerBeginReached = new Promise((resolve) => { releaseNonOwnerBegin = resolve; });
  harness.sandbox.memdaSubmissionInFlight = {
    begin(key, hash) {
      const claim = harness.registry.begin(key, hash);
      beginResults.push(claim);
      if (!claim.owner) releaseNonOwnerBegin(claim);
      return claim;
    },
    markReady: (...args) => harness.registry.markReady(...args),
    finish: (...args) => harness.registry.finish(...args),
    size: () => harness.registry.size(),
  };

  // No markReady for the original: it never reached its readiness checkpoint.
  const duplicateRun = harness.sandbox.handleMemdaMessage(harness.ws, harness.duplicateMsg, {});
  const nonOwnerClaim = await nonOwnerBeginReached;
  assert.equal(nonOwnerClaim.owner, false, 'the duplicate must reach the real non-owner branch');
  assert.equal(nonOwnerClaim.conflict, false);
  assert.equal(harness.registry.size(), 1);
  assert.equal(harness.executorCount(), 0, 'the duplicate must not execute while the unready owner holds the claim');

  // Real release with the owner's own token; the retry then becomes the sole executor.
  assert.equal(harness.registry.finish(harness.claimKey, owner.token), true);
  await duplicateRun;

  assert.equal(harness.receiveCount(), 2, 'the released retry re-enters the live handler once');
  assert.equal(harness.reenteredWhileHeld(), 0, 'the re-entry happens only after the real release');
  assert.equal(harness.executorCount(), 1, 'exactly one new executor run');
  const acquired = beginResults.filter((claim) => claim.owner);
  assert.equal(acquired.length, 1, 'exactly one begin acquired ownership');
  assert.notEqual(acquired[0].token, owner.token, 'the retry must acquire a fresh claim token');
  assert.equal(harness.registry.size(), 0, 'the retry releases the claim when its turn finishes');
});

test('control: a row that becomes delivered before the post-ready read replays sent', async (t) => {
  // Controlled row-returning adapter (NOT a durability proof): the duplicate's
  // receipt reads the accepted row, then the row transitions to delivered before
  // the post-ready read.
  const harness = buildInFlightHarness({
    advanceRowAfterReceive: (rows) => {
      rows.set(harness.clientMessageId, {
        input_id: `memda:${harness.clientMessageId}`,
        result: 'delivered',
        result_reason: 'durable_user_message_appended',
      });
    },
  });
  const owner = harness.registry.begin(harness.claimKey, harness.textHash);
  assert.equal(owner.owner, true);
  t.after(() => { harness.registry.finish(harness.claimKey, owner.token); });

  await acceptAsInFlightOwner(harness, owner);
  await harness.sandbox.handleMemdaMessage(harness.ws, harness.duplicateMsg, {});

  assert.equal(harness.receiveCount(), 1);
  assert.equal(harness.reenteredWhileHeld(), 0);
  assert.equal(harness.storedDecisions().length, 1);
  assert.equal(harness.storedDecisions()[0].decision.action, 'replay');
  assert.equal(harness.storedDecisions()[0].decision.replayStatus, 'sent',
    'a delivered replay must never be downgraded to an accepted replay by claim readiness');
  assert.deepEqual(harness.submissionEvents(), [
    'status:accepted', 'diagnostic:memda-submission-durable-replay', 'status:sent',
  ], 'the real server wrapper records durable replay before sending its frame');
  assert.equal(harness.submissionDiagnostics().length, 1);
  assert.equal(harness.submissionDiagnostics()[0].details.count, 1);
  assert.equal(harness.submissionDiagnostics()[0].details.source, 'composer');
  assert.equal(harness.executorCount(), 0, 'no new turn execution');
  assert.equal(harness.registry.size(), 1, 'the original claim is still held');
});

test('canonical notices never hide a later model answer, while terminal no-answer truth stays authoritative', async () => {
  const os = require('node:os');
  const transcript = require('../lib/memda-transcript');
  const cases = [
    { name: 'notice before answer', events: ['notice', 'answer', 'completed'], response: true, answers: 1 },
    { name: 'notice after answer', events: ['answer', 'notice', 'completed'], response: true, answers: 1 },
    { name: 'notice only', events: ['notice', 'failed'], response: false, answers: 0 },
    { name: 'failed with delivered answer', events: ['notice', 'answer', 'failedWithAnswer'], response: true, answers: 1 },
    { name: 'final no-answer terminal', events: ['answer', 'failed'], response: false, answers: 1 },
  ];
  for (const scenario of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-notice-answer-'));
    const session = {
      id: 'notice-answer-session', type: 'memda', chatSessionId: 'chat-notice-answer',
      jsonlPath: path.join(dir, 'session.jsonl'), cwd: dir,
      model_id: 'test-model', model_provider: 'anthropic', clients: [{ readyState: 1 }],
    };
    const frames = [];
    const deps = buildStubDeps({
      getSession: () => session, cacheDelayMs: 0, cacheRejects: false,
      errorSink: createErrorSink({ persist() {} }), diagnostics: [], sentStatuses: [], turnOpenCalls: [],
    });
    deps._cacheMemdaSessionConversation = async () => 0;
    deps._wsSend = (_client, frame) => frames.push(typeof frame === 'string' ? JSON.parse(frame) : frame);
    turn.configure(deps);
    const original = memdaClient.requestSse;
    const answer = 'The implementation is correct and its tests passed.';
    memdaClient.requestSse = async (_endpoint, options) => {
      const event = (type, payload) => options.onEvent({ type: 'turn_event', event: { type, turnId: 'notice-turn', payload } });
      for (const kind of scenario.events) {
        if (kind === 'notice') event('system.notice', {
          messageId: 'notice-1', author: 'harness', text: 'Workspace snapshot unavailable (not_git_worktree).',
        });
        else if (kind === 'answer') event('message.assistant.completed', {
          messageId: 'answer-1', author: 'model', text: answer, model: 'test-model', provider: 'anthropic',
        });
        else if (kind === 'completed') event('turn.completed', {
          answerMessageId: 'answer-1', hasAnswer: true, finalAnswerAuthor: 'model',
        });
        else event('turn.failed', kind === 'failedWithAnswer' ? {
          reason: 'provider_network', answerMessageId: 'answer-1', hasAnswer: true, finalAnswerAuthor: 'model',
        } : { reason: 'agent_finished_without_answer', hasAnswer: false, finalAnswerAuthor: null });
      }
      options.onEvent({ type: 'done', data: {
        reply: scenario.response ? answer : 'Harness notice only.', model: 'test-model',
        completion: { status: scenario.response ? 'read_only_answer' : 'failed' },
      } });
      return { status: 200 };
    };
    try {
      await turn.handleMemdaMessageWithTranscriptLease({}, {
        id: session.id, text: 'review this project', clientMessageId: 'prompt-1',
      }, {});
      const responses = frames.filter(frame => frame.type === 'memda-response');
      assert.equal(responses.length, scenario.response ? 1 : 0, scenario.name);
      if (scenario.response) {
        assert.equal(responses[0].content, answer, scenario.name);
        assert.equal(responses[0].messageUuid, 'answer-1', scenario.name);
      }
      await transcript.flushAll();
      const rows = fs.readFileSync(session.jsonlPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.equal(rows.filter(row => row.type === 'assistant').length, scenario.answers,
        `${scenario.name}: model answers persist once; notices never become answers`);
    } finally {
      memdaClient.requestSse = original;
      await transcript.flushAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
