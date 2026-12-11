'use strict';
// @test-inputs: ../server.js ../server/
// A prompt submitted while a session's lead-model switch is RELAUNCHING used to be answered
// `accepted` and then silently lost.
//
// The switch (lib/lead-model-switch/parts/02-create-lead.js:640) parks the session with
// reason 'model' while the OLD CLI generation is still alive and about to be TERMed, so a
// `submit-prompt` landing in that narrow window was typed into a dying PTY: no turn
// started, no model request ever left CTM, and the caller still read a success
// (`status:'accepted'`, not retryable).
//
// These cases pin the refusal that replaces it, at the ONE seam the HTTP `submit-prompt` and
// the WS/terminal submit both reach: `_remoteTerminalSubmissionBlocker`
// (server/parts/14-record-runtime.js), which owns the state read and produces the retryable
// `lead_model_switching` verdict. The delivery runtime and the terminal/remote submit paths all
// reach it through that one function; lib/root-prompt-flow.js's PREFLIGHT_RETRYABLE then carries
// it as a retryable preflight blocker.
//
// The settle signal is the switch's OWN request record, the same store
// `GET /api/sessions/<id>/lead-model/request` serves. Only an IN-FLIGHT record blocks:
// `awaiting_turn`/`applied` are settled and `failed`/`cancelled` are terminal. A record that
// never settles cannot block a session's prompts forever -- past 120 s the prompt is admitted
// and the stale request is named once, by short session id only.
//
// In-process only: the real function bodies are sliced out of the composed logical server
// source and run in a fresh vm context over stubs. No ports, no filesystem, no data home, no
// real id: every session id here is invented and every prompt is a literal.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const CTM_DIR = projectDirs().ctm;
const logicalServer = readLogicalSource(`${CTM_DIR}/server.js`);
function slice(name) {
  return extractFunctionSource(logicalServer, name, { kind: 'function' }).text;
}

// Invented, low-entropy ids (AGENTS.md test hygiene: never a real session id).
const SESSION_ID = 'ac3d0000-0000-4000-8000-00000000000d';
const OTHER_SESSION_ID = 'ac3e0000-0000-4000-8000-00000000000e';
const PROMPT_TEXT = 'run the gate on the switch window';
const NOW = 1_700_000_000_000;

// The switch store, exactly the shape the blocker reads: `get(sessionId)` returns the request
// record `GET /api/sessions/<id>/lead-model/request` serves, or null when this session has none.
function switchStore(request, sessionId = SESSION_ID) {
  return { get: (id) => (id === sessionId ? request : null) };
}

// The blocker body, sliced from the shipped logical source, with the identifiers its body
// references supplied as flat sandbox globals -- the same sliver tests/provider-ready-gate.test.js
// and tests/stale-approval-wait-release.test.js use. `leadModelSwitch` is the composed name of
// `S.leadModelSwitch` (see server/state.js), which is why it is a global here rather than a
// property of `S`.
function loadBlocker({ leadModelSwitch = null, live = true, overrides = {} } = {}) {
  const logs = [];
  const ctx = Object.assign({
    console: { error: (...args) => { logs.push(args.map(String).join(' ')); }, log: () => {}, warn: () => {} },
    String, Number, Date, Math, Boolean, Object,
    leadModelSwitch,
    _isLiveTerminalSession: () => live,
    resumePolicyForAttempt: () => ({ inputChannel: 'composer' }),
    INPUT_READY_GATE_ENABLED: false,
    _remoteTerminalRequiresReadyPrompt: () => false,
    inputReadiness: { providerReadyGateEnabled: () => false },
    providerWaiting: {
      _providerComposerReadyAt: () => 0,
      _providerLaunchPendingGeneration: () => 0,
    },
    _isServerWaitingForInput: () => false,
    _standupWaitingReason: () => null,
    _standupIsBlockingWaitingReason: () => false,
    _sessionRecentlyGenerating: () => false,
  }, overrides);
  vm.runInNewContext(`${slice('_remoteTerminalSubmissionBlocker')}\nthis.blocker = _remoteTerminalSubmissionBlocker;`, ctx);
  return { blocker: ctx.blocker, logs };
}

function liveSession() {
  return { id: SESSION_ID, type: 'claude', ptyProcess: {}, _resumeAttemptState: null };
}

function blockerVerdict(request, options = {}) {
  const { blocker, logs } = loadBlocker({
    leadModelSwitch: request ? switchStore(request, options.storeSessionId || SESSION_ID) : null,
    ...options.loadBlockerOptions,
  });
  const session = options.session || liveSession();
  return { verdict: blocker(options.sessionId || SESSION_ID, session, NOW, { text: PROMPT_TEXT }), logs };
}

// ---------------------------------------------------------------------------------------------
// (a) an IN-FLIGHT switch request refuses the prompt, retryably, and never answers accepted
// ---------------------------------------------------------------------------------------------

test('(a) every in-flight lead-model request state refuses the prompt with retryable lead_model_switching', () => {
  // The states 02-create-lead.js writes before it settles the record: preparing (:197),
  // queued (:483), relaunching/handing_off (:550). Anything else is unknown but not settled,
  // so it blocks too -- the gate treats the terminal set as closed on purpose.
  for (const state of ['preparing', 'queued', 'relaunching', 'handing_off', 'some_new_state']) {
    const { verdict } = blockerVerdict({ state, phase: 'handing_off', requested_at: NOW - 1_000 });
    assert.ok(verdict, `state '${state}' must be refused`);
    assert.equal(verdict.ok, false, `state '${state}' is never an ok verdict`);
    assert.equal(verdict.error, 'lead_model_switching');
    assert.equal(verdict.reason, 'lead_model_switching');
    assert.equal(verdict.retryable, true);
    // The one thing that must never come back out of this seam for a switch window.
    assert.notEqual(verdict.error, 'accepted');
    assert.match(verdict.message, /lead model/i);
  }
});

test('(a) the refusal is the blocker\'s own verdict, not a second flag: no request record, no refusal', () => {
  const settled = blockerVerdict(null);
  assert.equal(settled.verdict, null, 'a session with no switch request is admitted unchanged');
});

test('(a) another session\'s in-flight switch never blocks this one', () => {
  const foreign = { state: 'relaunching', requested_at: NOW - 1_000 };
  const own = blockerVerdict(foreign, { storeSessionId: OTHER_SESSION_ID, sessionId: OTHER_SESSION_ID });
  assert.equal(own.verdict?.error, 'lead_model_switching', 'its own session is refused');
  const other = blockerVerdict(foreign, { storeSessionId: OTHER_SESSION_ID, sessionId: SESSION_ID });
  assert.equal(other.verdict, null, 'the store is read by session id, so a foreign record is invisible here');
});

// ---------------------------------------------------------------------------------------------
// (b) a settled switch is admitted: awaiting_turn (the target is armed) and applied (done)
// ---------------------------------------------------------------------------------------------

test('(b) awaiting_turn and applied are admitted', () => {
  for (const state of ['awaiting_turn', 'applied']) {
    const { verdict, logs } = blockerVerdict({ state, phase: 'settled', requested_at: NOW - 1_000 });
    assert.equal(verdict, null, `state '${state}' is settled and must not block`);
    assert.deepEqual(logs, [], 'a settled record is not stale and logs nothing');
  }
});

// ---------------------------------------------------------------------------------------------
// (c) a terminal switch is admitted: failed / cancelled must never block prompts forever
// ---------------------------------------------------------------------------------------------

test('(c) failed and cancelled are admitted', () => {
  for (const state of ['failed', 'cancelled']) {
    const { verdict, logs } = blockerVerdict({ state, phase: 'settled', requested_at: NOW - 1_000 });
    assert.equal(verdict, null, `state '${state}' is terminal and must not block`);
    assert.deepEqual(logs, [], 'a terminal record is not stale and logs nothing');
  }
});

// ---------------------------------------------------------------------------------------------
// (d) the gate is time-bounded: a record that never settles is admitted after 120 s, logged once
// ---------------------------------------------------------------------------------------------

test('(d) an in-flight record older than 120 s is admitted, and the stale request is named once', () => {
  const { verdict, logs } = blockerVerdict({ state: 'relaunching', requested_at: NOW - 121_000 });
  assert.equal(verdict, null, 'a wedged relaunch must not block this session forever');
  assert.equal(logs.length, 1, 'exactly one line, not one per submission');
  assert.match(logs[0], /lead-model-switch/);
  assert.match(logs[0], /relaunching/);
  // The session's short id only -- no request id, no revision, no token.
  assert.ok(logs[0].includes(SESSION_ID.slice(0, 8)), 'names the session short id');
  assert.ok(!logs[0].includes(SESSION_ID), 'never the full session id');
});

test('(d) the bound is exclusive at 120 s and never fires early', () => {
  const justInside = blockerVerdict({ state: 'relaunching', requested_at: NOW - 119_000 });
  assert.equal(justInside.verdict?.error, 'lead_model_switching', '119 s in flight still refuses');
  const exactly = blockerVerdict({ state: 'relaunching', requested_at: NOW - 120_000 });
  assert.equal(exactly.verdict?.error, 'lead_model_switching', 'exactly at the bound still refuses');
  const past = blockerVerdict({ state: 'relaunching', requested_at: NOW - 120_001 });
  assert.equal(past.verdict, null, 'one millisecond past the bound admits');
});

test('(d) a record with no usable timestamp is admitted rather than blocking forever', () => {
  const { verdict } = blockerVerdict({ state: 'relaunching' });
  assert.ok(verdict, 'a missing timestamp cannot be aged, so the switch is still in flight');
  assert.equal(verdict.error, 'lead_model_switching');
  const { verdict: bad } = blockerVerdict({ state: 'relaunching', requested_at: 'not-a-number' });
  assert.equal(bad?.error, 'lead_model_switching');
});


// ---------------------------------------------------------------------------------------------
// The verdict has to reach the client as RETRYABLE, so the re-drive path holds the text
// ---------------------------------------------------------------------------------------------

test('the verdict is registered as retryable for the root prompt flow (PREFLIGHT_RETRYABLE)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'root-prompt-flow.js'), 'utf8');
  const declared = source.match(/const PREFLIGHT_RETRYABLE = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(declared, 'lib/root-prompt-flow.js declares PREFLIGHT_RETRYABLE');
  assert.match(declared[1], /'lead_model_switching'/,
    'the switch verdict must be in the retryable set, or the job is retired to needs_attention');
  const userAction = source.match(/const PREFLIGHT_USER_ACTION = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(userAction);
  assert.doesNotMatch(userAction[1], /lead_model_switching/,
    'a switch needs no user action: the re-drive sends the prompt once the switch settles');
});

test('the verdict the client receives is retryable in the shared public vocabulary', () => {
  const contract = require('../lib/prompt-submission-contract');
  const { verdict } = blockerVerdict({ state: 'relaunching', phase: 'handing_off', requested_at: NOW - 1_000 });
  // What the WS frame / HTTP body carries for a blocker verdict: the code, and the server's
  // own retryable/recovery verdict (safeResult -> publicSubmissionStatus in root-prompt-flow.js).
  const publicStatus = contract.publicSubmissionStatus('blocked', {
    code: verdict.error, reason: verdict.reason, retryable: verdict.retryable, message: verdict.message,
  });
  assert.equal(publicStatus.status, 'blocked');
  assert.equal(publicStatus.retryable, true);
  assert.equal(publicStatus.recoveryAction, 'retry');
  assert.match(publicStatus.message, /switch/i);
});

// ---------------------------------------------------------------------------------------------
// An unresolved drive keeps the runtime's own refusal code (lib/root-prompt-flow.js#driveJob)
// ---------------------------------------------------------------------------------------------
//
// `driveJob`'s not-certified branch flattens every runtime refusal into
// `reason: 'root_job_unresolved'` (a client contract the queue panel and the
// submission client both key on), so the code that explains WHY this prompt never
// reached a delivery certificate -- `terminal_target_replaced`,
// `root_delivery_preflight_unavailable`, `root_permit_invalid`, ... -- used to
// survive only in memory: the durable row said `root_job_unresolved` and the log
// said nothing at all (the incident this pins).
//
// The drive is reached exactly as production reaches it: real admission -> committed
// handle -> the real delivery runtime -> the not-certified branch. Every read/write
// seam is stubbed (no sqlite, no port, no data home; invented ids only). The ONE
// injected value is the runtime coordinator result, which is the seam the runtime
// itself returns to `driveJob` -- so the branch under test classifies exactly the
// code production would hand it.

const { createRootPromptFlow } = require('../lib/root-prompt-flow');
const remoteCommandStore = require('../lib/remote-command-store');
const { selectRootDeliveryAttempt } = require('../lib/root-delivery-selection');
const { ROOT_DELIVERY_ACTION } = require('../lib/remote-command-purpose');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

const DRIVE_NOW = 1_700_000_000_000;
const DRIVE_CREATED_AT = DRIVE_NOW - 1_000;
const DRIVE_EXPIRES_AT = DRIVE_NOW + 24 * 60 * 60 * 1000;
const DRIVE_SESSION_ID = 'b7c10000-0000-4000-8000-0000000000a1';
const DRIVE_INSTANCE_ID = 'root-unresolved-instance';
const DRIVE_NAMESPACE_HASH = 'a'.repeat(64);
const DRIVE_DB_PATH = '/fixture/root-prompt-unresolved.db';
const DRIVE_TEXT = 'drive the unresolved refusal branch';
const DRIVE_PUBLIC_ID = 'unresolved-refusal-drive';
const DRIVE_REVIEW_MESSAGE =
  'CTM could not safely confirm this desktop delivery. Review the submission before resending.';
const DRIVE_EXPIRED_MESSAGE =
  'The desktop delivery permission expired before CTM could confirm this delivery. Review the submission before resending.';

async function driveUnresolved(runtimeResult) {
  const logged = [];
  const statuses = [];
  // Any non-null object works as the registry key; nothing here reads the DB.
  const databaseHandle = { prepare: () => ({}) };
  const session = { id: DRIVE_SESSION_ID, type: 'claude' };
  const fullTextHash = crypto.createHash('sha256').update(DRIVE_TEXT, 'utf8').digest('hex');
  const textBytes = Buffer.byteLength(DRIVE_TEXT, 'utf8');
  // The durable-record proof compares against the relay store's own 32-char text hash.
  const recordTextHash = fullTextHash.slice(0, 32);
  const submissionRecord = (sessionId, messageId) => ({
    message_id: messageId, session_id: sessionId, message_type: 'web.submit_prompt',
    text_hash: recordTextHash, created_at: DRIVE_CREATED_AT, expires_at: DRIVE_EXPIRES_AT,
  });
  let parentMetadata = null;
  const runReadPoolOp = async (op, payload) => {
    if (op === 'listRemoteSubmissions') {
      const { sessionId, messageIds } = payload.options;
      return [submissionRecord(sessionId, messageIds[0])];
    }
    if (op === 'getAcceptedRootJobMetadata') {
      const selector = payload.selector;
      parentMetadata = {
        receiptId: remoteCommandStore.remoteCommandReceiptId(selector.namespaceHash, selector.commandId),
        namespaceHash: selector.namespaceHash, commandId: selector.commandId,
        instanceId: selector.instanceId, sessionId: selector.sessionId,
        intentHash: selector.intentHash, textHash: fullTextHash, textBytes,
        source: 'http', createdAt: DRIVE_CREATED_AT, expiresAt: DRIVE_EXPIRES_AT,
        attempts: 0, status: 'accepted',
      };
      return parentMetadata;
    }
    // No completed delivery child exists for this parent: the runtime refuses and
    // `driveJob` lands in the not-certified branch.
    if (op === 'getLatestRootJobDeliveryReceipt') return { ok: true, parent: parentMetadata, latest: null };
    if (op === 'getAcceptedRootJobText') {
      return { __resultBuffer: Buffer.from(DRIVE_TEXT, 'utf8'), __resultMetadata: parentMetadata };
    }
    throw new Error(`unexpected Root read operation: ${op}`);
  };
  // The admitted parent's own command id is the coordinator's business (the real
  // coordinator hashes it into the receipt id); mirror that for the admission dispatch.
  const dispatchThroughCoordinator = (request) => request.dispatch({
    ...request.message,
    id: remoteCommandStore.remoteCommandReceiptId(request.namespace.namespaceHash, request.message.id),
  });
  const scope = {
    databaseHandle, dbPath: DRIVE_DB_PATH, instanceId: DRIVE_INSTANCE_ID,
    isCurrent: () => true,
    parent: { execute: (request) => dispatchThroughCoordinator(request) },
    // The one injected value: the child-delivery result the runtime would return.
    deliveryFor: () => ({ execute: async () => runtimeResult }),
  };
  const flow = createRootPromptFlow({
    commandRuntime: {
      captureRootPromptCoordinator: () => scope,
      freshRootPromptContext: async () => ({
        ok: true, namespace: { instanceId: DRIVE_INSTANCE_ID, namespaceHash: DRIVE_NAMESPACE_HASH },
        actualInstanceId: DRIVE_INSTANCE_ID,
      }),
    },
    getDb: () => databaseHandle,
    getInstanceId: () => DRIVE_INSTANCE_ID,
    runReadPoolOp,
    captureTerminalTarget: () => ({ session, isCurrent: () => true }),
    createSubmissionRecord: async (sessionId, _text, options) => submissionRecord(sessionId, options.messageId),
    runtimeInputBase: (_sessionId, _session, input) => input,
    recordRuntimeAccepted: async () => ({ accepted: true }),
    preflight: () => null,
    buildWritePayload: (_session, text) => text,
    deliverTerminal: async () => ({ ok: true }),
    storeStatus: async (sessionId, receiptId, status, details) => {
      statuses.push({ sessionId, receiptId, status, details });
    },
    markUnresolved: async () => {},
    sendWsJson: () => {},
    maxPromptBytes: 4096,
    now: () => DRIVE_NOW,
  });
  const ws = { readyState: 1, auth: { accountId: 'local', deviceId: 'device-1' } };
  const originalLog = console.log;
  console.log = (...args) => { logged.push(args.map(String).join(' ')); };
  try {
    await flow.submitWs(ws, DRIVE_SESSION_ID, DRIVE_TEXT, {
      clientMessageId: DRIVE_PUBLIC_ID, source: 'http',
    });
    // The drive runs off the submit reply, so wait on its stored status, not the reply.
    await waitFor(() => statuses.length > 0, {
      timeoutMs: hangGuardMsFor(__filename), intervalMs: 5,
      label: 'the unresolved root prompt stores its status',
    });
  } finally {
    console.log = originalLog;
  }
  const unresolvedLines = logged.filter((line) => line.startsWith('[root-prompt] unresolved '));
  return { statuses, unresolvedLines, logged };
}

test('an unresolved drive keeps the runtime code beside the unchanged client reason', async () => {
  const { statuses, unresolvedLines, logged } = await driveUnresolved({
    ok: false, code: 'terminal_target_replaced', retryable: false,
  });
  assert.equal(statuses.length, 1, 'exactly one stored status for one drive');
  const stored = statuses[0];
  assert.equal(stored.status, 'needs_attention');
  assert.equal(stored.details.reason, 'root_job_unresolved', 'the client contract reason is unchanged');
  assert.equal(stored.details.runtime_code, 'terminal_target_replaced', 'the stored row names why');
  assert.equal(stored.details.retryable, false);
  assert.equal(stored.details.recoveryAction, 'review');
  assert.equal(stored.details.message, DRIVE_REVIEW_MESSAGE);
  assert.equal(stored.sessionId, DRIVE_SESSION_ID);
  assert.equal(stored.receiptId, remoteCommandStore.remoteCommandReceiptId(DRIVE_NAMESPACE_HASH, DRIVE_PUBLIC_ID));
  assert.equal(unresolvedLines.length, 1, 'exactly one refusal line');
  assert.equal(unresolvedLines[0], `[root-prompt] unresolved session=${DRIVE_SESSION_ID.slice(0, 8)}`
    + ' runtime_code=terminal_target_replaced automatic=false');
  assert.ok(!logged.join('\n').includes(DRIVE_SESSION_ID), 'never the full session id');
  assert.ok(!logged.join('\n').includes(DRIVE_TEXT), 'never the prompt text');
});

test('a runtime code outside the bounded pattern is stored and logged as unknown', async () => {
  const { statuses, unresolvedLines } = await driveUnresolved({ ok: false, code: 'Terminal Target Replaced' });
  assert.equal(statuses[0].details.reason, 'root_job_unresolved', 'the reason is still the client contract');
  assert.equal(statuses[0].details.runtime_code, 'unknown');
  assert.equal(unresolvedLines.length, 1);
  assert.match(unresolvedLines[0], /runtime_code=unknown/);
  assert.doesNotMatch(unresolvedLines[0], /Terminal/, 'the raw unbounded code never reaches the log');
});

test('root_delivery_expired keeps its own reason, action and wording', async () => {
  const { statuses, unresolvedLines } = await driveUnresolved({ ok: false, code: 'root_delivery_expired' });
  const stored = statuses[0];
  assert.equal(stored.details.reason, 'root_delivery_expired', 'the expired reason is not flattened');
  assert.equal(stored.details.retryable, false);
  assert.equal(stored.details.recoveryAction, 'review');
  assert.equal(stored.details.message, DRIVE_EXPIRED_MESSAGE);
  assert.equal(stored.details.runtime_code, 'root_delivery_expired');
  assert.equal(unresolvedLines.length, 1);
  assert.match(unresolvedLines[0], /runtime_code=root_delivery_expired/);
});

// ---------------------------------------------------------------------------------------------
// A prompt submitted while a freshly (re)launched CLI has not drawn its composer yet is HELD
// and re-driven on the ready transition -- never retired to needs_attention.
// ---------------------------------------------------------------------------------------------
//
// `_remoteTerminalSubmissionBlocker` (server/parts/14-record-runtime.js) returns the SAME
// retryable `provider_not_ready` verdict the sibling `lead_model_switching` verdict uses, in
// exactly one window: between CTM spawning (or respawning) an agent process and that process
// first drawing its composer. Nothing is written to the PTY in that window, so the text must
// survive in the process-local job and be re-driven -- the same "the job stays autoPending and
// is re-driven (drivePendingForSession) on the ready transition" contract the reason's own
// comment states.
//
// For that to hold, EVERY vocabulary that classifies a retryable preflight blocker must carry
// the reason, or the verdict is silently re-classified somewhere along the way:
//   * PREFLIGHT_RETRYABLE            lib/root-prompt-flow.js     (keeps the job autoPending)
//   * PREFLIGHT / TRANSIENT          lib/root-delivery-runtime.js (the runtime's own verdict)
//   * PREFLIGHT_BLOCKERS / AUTOMATIC_BLOCKERS
//                                    lib/root-delivery-selection.js (certifies the no-effect
//                                    child and admits the automatic re-drive)
//   * CTM_QUEUE_AUTOSEND_ALLOWED_REASONS server/init/06.js        (the drain's row filter)
//
// This drives the REAL flow and the REAL delivery runtime -- admission, committed handle,
// runtime dispatch, preflight, certification -- against an in-memory stand-in for the scoped
// receipt store, exactly as tests/remote-relay-store.test does the same store on sqlite. Every
// id here is invented; no data home, no port, no sqlite.

const NOT_READY_SESSION_ID = 'b7c20000-0000-4000-8000-0000000000b2';
const NOT_READY_INSTANCE_ID = 'provider-not-ready-instance';
const NOT_READY_NAMESPACE_HASH = 'b'.repeat(64);
const NOT_READY_DB_PATH = '/fixture/provider-not-ready.db';
const NOT_READY_TEXT = 'send this the moment the composer is drawn';
const NOT_READY_PUBLIC_ID = 'provider-not-ready-hold';

// The EXACT object server/parts/14-record-runtime.js returns, field for field (its `message`
// is what the client is shown, so a re-classified verdict is a different client answer).
const providerNotReadyVerdict = () => Object.freeze({
  ok: false,
  error: 'provider_not_ready',
  reason: 'provider_not_ready',
  retryable: true,
  message: 'The agent is still starting; CTM will send this when its prompt is ready.',
});

// Drain the drive's own awaits (it is detached from the submit reply) before asserting that
// nothing was stored: every seam here resolves immediately, so a few macrotask turns are
// enough to reach the end of a drive with no timer in it.
async function settle(turns = 8) {
  for (let index = 0; index < turns; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

// One submission into a session whose provider is not ready yet, driven end to end. `blocker`
// is the live preflight verdict for the SESSION (the test flips it to `null` for the ready
// transition), and `ready` flips it from outside.
async function driveWhileProviderNotReady({ blocker = providerNotReadyVerdict } = {}) {
  const logged = [];
  const statuses = [];
  const deliveries = [];
  const snapshotReads = [];
  let providerReady = false;
  // Any non-null object works as the registry key; nothing here reads a DB.
  const databaseHandle = { prepare: () => ({}) };
  const session = { id: NOT_READY_SESSION_ID, type: 'claude' };
  const fullTextHash = crypto.createHash('sha256').update(NOT_READY_TEXT, 'utf8').digest('hex');
  const textBytes = Buffer.byteLength(NOT_READY_TEXT, 'utf8');
  // The durable-record proof compares against the relay store's own 32-char text hash.
  const recordTextHash = fullTextHash.slice(0, 32);
  const submissionRecord = (sessionId, messageId) => ({
    message_id: messageId, session_id: sessionId, message_type: 'web.submit_prompt',
    text_hash: recordTextHash, created_at: DRIVE_CREATED_AT, expires_at: DRIVE_EXPIRES_AT,
  });
  let parentMetadata = null;
  // The scoped delivery store, as the runtime reads it back: `latest` is the last COMPLETED
  // child receipt for this parent (null before any attempt).
  let latest = null;
  const runReadPoolOp = async (op, payload) => {
    if (op === 'listRemoteSubmissions') {
      const { sessionId, messageIds } = payload.options;
      return [submissionRecord(sessionId, messageIds[0])];
    }
    if (op === 'getAcceptedRootJobMetadata') {
      const selector = payload.selector;
      parentMetadata = {
        receiptId: remoteCommandStore.remoteCommandReceiptId(selector.namespaceHash, selector.commandId),
        namespaceHash: selector.namespaceHash, commandId: selector.commandId,
        instanceId: selector.instanceId, sessionId: selector.sessionId,
        intentHash: selector.intentHash, textHash: fullTextHash, textBytes,
        source: 'http', createdAt: DRIVE_CREATED_AT, expiresAt: DRIVE_EXPIRES_AT,
        attempts: 0, status: 'accepted',
      };
      return parentMetadata;
    }
    if (op === 'getLatestRootJobDeliveryReceipt') {
      snapshotReads.push(Date.now());
      return { ok: true, parent: parentMetadata, latest };
    }
    if (op === 'getAcceptedRootJobText') {
      return { __resultBuffer: Buffer.from(NOT_READY_TEXT, 'utf8'), __resultMetadata: parentMetadata };
    }
    throw new Error(`unexpected Root read operation: ${op}`);
  };
  // The parent-command coordinator the admission dispatches through (the real coordinator
  // hashes the command id into the receipt id).
  const dispatchThroughParent = (request) => request.dispatch({
    ...request.message,
    id: remoteCommandStore.remoteCommandReceiptId(request.namespace.namespaceHash, request.message.id),
  });
  // The delivery coordinator: hand the runtime back its OWN dispatch, then record the completed
  // child receipt the scoped store would serve to the next `getLatestRootJobDeliveryReceipt` --
  // the same row shape remote-command-store writes (receiptId + payloadHash are recomputed by
  // the reader, so a mis-shaped attempt cannot certify).
  const deliveryFacade = {
    execute: async (request) => {
      const result = await request.dispatch({
        ...request.message,
        id: remoteCommandStore.remoteCommandReceiptId(request.namespace.namespaceHash, request.message.id),
      });
      const sequence = request.message.body.delivery_sequence;
      latest = {
        namespaceHash: request.namespace.namespaceHash, instanceId: request.namespace.instanceId,
        action: request.message.type, sessionId: NOT_READY_SESSION_ID, claimNonce: `claim-${sequence}`,
        state: 'completed', sequence, commandId: request.message.id,
        receiptId: remoteCommandStore.remoteCommandReceiptId(request.namespace.namespaceHash, request.message.id),
        payloadHash: remoteCommandStore.remoteCommandPayloadHash({
          parent_receipt_id: parentMetadata.receiptId, intent_hash: parentMetadata.intentHash,
          text_hash: parentMetadata.textHash, session_id: parentMetadata.sessionId,
          delivery_sequence: sequence,
        }),
        result: { ok: false, type: request.message.type, result },
      };
      return result;
    },
  };
  const scope = {
    databaseHandle, dbPath: NOT_READY_DB_PATH, instanceId: NOT_READY_INSTANCE_ID,
    isCurrent: () => true,
    parent: { execute: dispatchThroughParent },
    deliveryFor: () => deliveryFacade,
  };
  const flow = createRootPromptFlow({
    commandRuntime: {
      captureRootPromptCoordinator: () => scope,
      freshRootPromptContext: async () => ({
        ok: true,
        namespace: { instanceId: NOT_READY_INSTANCE_ID, namespaceHash: NOT_READY_NAMESPACE_HASH },
        actualInstanceId: NOT_READY_INSTANCE_ID,
      }),
    },
    getDb: () => databaseHandle,
    getInstanceId: () => NOT_READY_INSTANCE_ID,
    runReadPoolOp,
    captureTerminalTarget: () => ({ session, isCurrent: () => true }),
    createSubmissionRecord: async (sessionId, _text, options) => submissionRecord(sessionId, options.messageId),
    runtimeInputBase: (_sessionId, _session, input) => input,
    recordRuntimeAccepted: async () => ({ accepted: true }),
    // The ONE seam under test: the same preflight verdict the production blocker returns.
    preflight: () => (providerReady ? null : blocker()),
    buildWritePayload: (_session, text) => text,
    deliverTerminal: async (delivery) => { deliveries.push({ text: delivery.text, parentReceiptId: delivery.parentReceiptId }); return { ok: true }; },
    storeStatus: async (sessionId, receiptId, status, details) => { statuses.push({ sessionId, receiptId, status, details }); },
    markUnresolved: async () => {},
    sendWsJson: () => {},
    maxPromptBytes: 4096,
    now: () => DRIVE_NOW,
  });
  const ws = { readyState: 1, auth: { accountId: 'local', deviceId: 'device-1' } };
  const originalLog = console.log;
  console.log = (...args) => { logged.push(args.map(String).join(' ')); };
  const ready = () => { providerReady = true; };
  try {
    await flow.submitWs(ws, NOT_READY_SESSION_ID, NOT_READY_TEXT, {
      clientMessageId: NOT_READY_PUBLIC_ID, source: 'http',
    });
    // Wait for the detached drive to reach its dispatch (a held job writes no status), then
    // let its own remaining awaits run out.
    await waitFor(() => latest !== null, {
      timeoutMs: hangGuardMsFor(__filename), intervalMs: 5,
      label: 'the root prompt drive reaches the preflight',
    });
    await settle();
    const unresolvedLines = () => logged.filter((line) => line.startsWith('[root-prompt] unresolved '));
    return {
      statuses, deliveries, snapshotReads,
      unresolvedLines, logged,
      // The runtime's OWN return value, as the delivery coordinator completed the child with it.
      lastDelivery: () => latest,
      ready,
      drivePending: () => flow.drivePendingForSession(NOT_READY_SESSION_ID, 'ready'),
      hasPending: () => flow.hasPendingForSession(NOT_READY_SESSION_ID),
    };
  } finally {
    console.log = originalLog;
  }
}

test('a prompt submitted while the provider is not ready is HELD, and written exactly once after the ready transition', async () => {
  const held = await driveWhileProviderNotReady();

  // What the delivery runtime returned for the preflight verdict, verbatim: the reason, still
  // retryable, with the certified no-effect evidence -- not the flattened
  // `root_delivery_preflight_unavailable` an unrecognised blocker produces.
  const verdict = held.lastDelivery().result.result;
  assert.equal(verdict.error, 'provider_not_ready');
  assert.equal(verdict.retryable, true);
  assert.equal(verdict.delivery_evidence.kind, 'preflight_no_effect');
  assert.equal(verdict.delivery_evidence.blocker, 'provider_not_ready');
  assert.equal(verdict.delivery_evidence.session_id, NOT_READY_SESSION_ID);
  assert.equal(verdict.delivery_evidence.delivery_sequence, 1);

  // Step 0 evidence: nothing was written and nothing was retired while the provider is not
  // ready -- no needs_attention row and no `[root-prompt] unresolved` refusal line.
  assert.deepEqual(held.statuses, [], 'a held job stores no needs_attention row');
  assert.deepEqual(held.deliveries, [], 'nothing is written to the PTY before the composer');
  assert.deepEqual(held.unresolvedLines(), [], 'the runtime verdict is never flattened into an unresolved refusal');
  assert.equal(held.hasPending(), true, 'the job is still held, not retired');

  // The ready transition: the composer is drawn, so the SAME job is re-driven (this is the
  // call site server/init/08.js fires on the SessionStateBus idle/waiting_input statechange).
  held.ready();
  const driven = await held.drivePending();
  assert.equal(driven.driven, 1, 'the held job is re-driven exactly once on the ready transition');

  assert.equal(held.deliveries.length, 1, 'written exactly once, after the composer');
  assert.equal(held.deliveries[0].text, NOT_READY_TEXT, 'the preserved text is delivered byte for byte');
  assert.equal(held.deliveries[0].parentReceiptId,
    remoteCommandStore.remoteCommandReceiptId(NOT_READY_NAMESPACE_HASH, NOT_READY_PUBLIC_ID));
  assert.deepEqual(held.statuses, [], 'a delivered job writes no refusal row');
  assert.deepEqual(held.unresolvedLines(), []);
  assert.equal(held.hasPending(), false, 'the job retires only once its delivery certificate exists');
});

// The certification seam the flow's hold decision reads: `driveJob` keeps the job autoPending
// only when the completed child receipt CERTIFIES no effect (lib/root-delivery-selection.js
// #certifiedNoEffect), and the automatic re-drive is admitted only when the certified blocker is
// in AUTOMATIC_BLOCKERS. A blocker the runtime hands through but the selection set does not carry
// is therefore certified as "unknown effect" and the job is retired -- exactly the pending gap.
test('a certified provider_not_ready no-effect child keeps the job re-drivable', () => {
  const namespaceHash = NOT_READY_NAMESPACE_HASH;
  const intentHash = 'c'.repeat(64);
  const textHash = crypto.createHash('sha256').update(NOT_READY_TEXT, 'utf8').digest('hex');
  const receiptId = remoteCommandStore.remoteCommandReceiptId(namespaceHash, NOT_READY_PUBLIC_ID);
  const parent = {
    receiptId, namespaceHash, commandId: NOT_READY_PUBLIC_ID, instanceId: NOT_READY_INSTANCE_ID,
    sessionId: NOT_READY_SESSION_ID, intentHash, textHash,
    textBytes: Buffer.byteLength(NOT_READY_TEXT, 'utf8'), source: 'http',
    createdAt: DRIVE_CREATED_AT, expiresAt: DRIVE_EXPIRES_AT, attempts: 0, status: 'accepted',
  };
  // The child receipt the runtime's own dispatch produces for the verdict under test.
  const childCommandId = `${receiptId}:delivery:${String(1).padStart(16, '0')}`;
  const snapshot = {
    ok: true, parent,
    latest: {
      namespaceHash, instanceId: NOT_READY_INSTANCE_ID, action: ROOT_DELIVERY_ACTION,
      sessionId: NOT_READY_SESSION_ID, claimNonce: 'claim-1', state: 'completed', sequence: 1,
      commandId: childCommandId,
      receiptId: remoteCommandStore.remoteCommandReceiptId(namespaceHash, childCommandId),
      payloadHash: remoteCommandStore.remoteCommandPayloadHash({
        parent_receipt_id: receiptId, intent_hash: intentHash, text_hash: textHash,
        session_id: NOT_READY_SESSION_ID, delivery_sequence: 1,
      }),
      result: { ok: false, type: ROOT_DELIVERY_ACTION, result: {
        ok: false, error: 'provider_not_ready', retryable: true,
        delivery_evidence: {
          version: 1, kind: 'preflight_no_effect', parent_receipt_id: receiptId,
          intent_hash: intentHash, text_hash: textHash, session_id: NOT_READY_SESSION_ID,
          delivery_sequence: 1, blocker: 'provider_not_ready',
        },
      } },
    },
  };

  // The child proves NOTHING was written, so the job stays re-drivable…
  const read = selectRootDeliveryAttempt(snapshot, { automatic: false, nowMs: DRIVE_NOW });
  assert.equal(read.ok, true, 'a certified no-effect child must keep the job re-drivable '
    + '(lib/root-delivery-selection.js PREFLIGHT_BLOCKERS)');
  // …and the ready transition must be allowed to re-drive it automatically.
  const automatic = selectRootDeliveryAttempt(snapshot, { automatic: true, nowMs: DRIVE_NOW });
  assert.equal(automatic.ok, true, 'the ready-transition re-drive must be admitted for provider_not_ready '
    + '(lib/root-delivery-selection.js AUTOMATIC_BLOCKERS)');
  assert.equal(automatic.sequence, 2, 'the re-drive is the next delivery sequence');
  assert.equal(automatic.body.delivery_sequence, 2);
});

test('a preflight blocker outside the vocabulary is still refused as root_delivery_preflight_unavailable', async () => {
  // A verdict the runtime does not know is not a delivery, and not retryable: it keeps the
  // conservative `root_job_unresolved` / review row with the runtime's own code beside it.
  const unknown = await driveWhileProviderNotReady({
    blocker: () => ({ ok: false, error: 'some_unknown_blocker', retryable: true }),
  });
  assert.equal(unknown.statuses.length, 1, 'an unrecognised blocker retires the job');
  const stored = unknown.statuses[0];
  assert.equal(stored.status, 'needs_attention');
  assert.equal(stored.details.reason, 'root_job_unresolved', 'the client contract reason is unchanged');
  assert.equal(stored.details.runtime_code, 'root_delivery_preflight_unavailable');
  assert.equal(stored.details.retryable, false);
  assert.equal(unknown.unresolvedLines().length, 1);
  assert.match(unknown.unresolvedLines()[0], /runtime_code=root_delivery_preflight_unavailable/);
  assert.deepEqual(unknown.deliveries, [], 'nothing is written for an unrecognised blocker');
});
