'use strict';
// @test-inputs: ../lib/root-prompt-flow.js ../lib/prompt-submission-contract.js ../lib/root-prompt-admission.js

// The replayed-prompt review path this file pins.
//
// The reconcile sweep (`lib/root-prompt-flow.js#reconcileRows`) escalates every non-terminal
// web-prompt row with no live write job to `needs_attention` / `root_job_unresolved` /
// `recoveryAction: 'review'`. But a SUCCESSFUL drive retires its write job the moment the text and
// Enter reach the PTY (`driveJob` -> `retire()`), while the delivery observer keeps confirming that
// prompt for up to the observation horizon (the ladder in lib/submission-ack.js -- 250+750+1500+3000
// +6000+10000+16000 = 37 500 ms of passes -- plus a 30 s margin = 67 500 ms). So any sweep inside
// that window -- the GET /api/remote/submissions heal, the queue drain's `reconcileMissingMarkers`,
// the boot sweep -- used to flag a prompt that had already been delivered for human review.
//
// ("a read never demotes"): before escalating a candidate row the sweep must find that
//   * no observer lifetime this process registered for this very row is still current, and
//   * the row is no longer inside its observation window, or is not in a pre-acknowledgement state.
//
// Past the window with no current lifetime the escalation is UNCHANGED: a bare durable row proves
// nothing about the prompt, and no read-pool op can resolve a parent/latest receipt or the full text
// from a row's receipt id alone -- `getLatestRootJobDeliveryReceipt`'s selector needs
// namespaceHash/commandId/instanceId/intentHash (lib/root-job-queries.js:22 validateSelector, :141),
// none of which a submission row carries. No evidence op was invented, so no row is ever promoted
// here; this file pins exactly that boundary.
//
// An `observing` row with a CURRENT observer lifetime is never swept.
// An `observing` row with no lifetime: age < horizon => not swept; age >= horizon =>
//        escalated exactly as today.
// A non-in-progress status (or an in-progress row whose age cannot be established) keeps
//        today's escalation.
// A lifetime that IS registered but NOT current does not prevent escalation past the horizon.
//
// The flow is driven through its REAL admission -> committed handle -> real delivery runtime against
// stubbed read/write seams (no sqlite, no port, no data home; invented ids only), so the observer
// lifetime under test is the one production registers (`rootJobDriver` -> `rememberObserverLifetime`).

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { createRootPromptFlow } = require('../lib/root-prompt-flow');
const remoteCommandStore = require('../lib/remote-command-store');
const { selectRootDeliveryAttempt } = require('../lib/root-delivery-selection');
const { ROOT_PROMPT_ACTION, ROOT_DELIVERY_ACTION } = require('../lib/remote-command-purpose');
const { REMOTE_SUBMISSION_OBSERVE_DELAYS_MS } = require('../lib/submission-ack');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

const NOW = 1_700_000_000_000;
const CREATED_AT = NOW - 1_000;
const EXPIRES_AT = CREATED_AT + 24 * 60 * 60 * 1000;
const SESSION_ID = 'b7d20000-0000-4000-8000-0000000000d2';
const INSTANCE_ID = 'reconcile-delivering-instance';
const NAMESPACE_HASH = 'c'.repeat(64);
const DB_PATH = '/fixture/root-prompt-reconcile-delivering.db';
const TEXT = 'a prompt already typed and being confirmed';
const PUBLIC_ID = 'reconcile-delivering-1';
const SOURCE = 'http';
const REVIEW_MESSAGE =
  'CTM could not safely confirm this desktop delivery. Review the submission before resending.';

// The observation horizon the sweep must honour, computed the same way the implementation computes
// it (never a literal): the observer ladder's own total plus its 30 s margin.
const LADDER_MS = REMOTE_SUBMISSION_OBSERVE_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
const HORIZON_MS = LADDER_MS + 30_000;
const PARENT_RECEIPT_ID = remoteCommandStore.remoteCommandReceiptId(NAMESPACE_HASH, PUBLIC_ID);

// ---------------------------------------------------------------------------------------------
// A flow driven through the real admission + real delivery runtime, with every read/write seam
// stubbed. `driveDeliveredPrompt()` performs one successful delivery, which is what registers the
// observer lifetime under test.
// ---------------------------------------------------------------------------------------------
function createFixture() {
  const statuses = [];
  const delivered = [];
  const escalated = [];
  const readOps = [];
  const databaseHandle = { prepare: () => ({}) };
  const replacementDb = { prepare: () => ({}) };
  let currentDb = databaseHandle;
  const session = { id: SESSION_ID, type: 'claude' };
  const fullTextHash = crypto.createHash('sha256').update(TEXT, 'utf8').digest('hex');
  const textBytes = Buffer.byteLength(TEXT, 'utf8');
  let parentMetadata = null;
  const submissionRecord = (sessionId, messageId) => ({
    message_id: messageId, session_id: sessionId, message_type: ROOT_PROMPT_ACTION,
    text_hash: fullTextHash.slice(0, 32), created_at: CREATED_AT, expires_at: EXPIRES_AT,
  });
  const runReadPoolOp = async (op, payload) => {
    readOps.push(op);
    if (op === 'listRemoteSubmissions') {
      return [submissionRecord(payload.options.sessionId, payload.options.messageIds[0])];
    }
    if (op === 'getAcceptedRootJobMetadata') {
      const selector = payload.selector;
      parentMetadata = {
        receiptId: PARENT_RECEIPT_ID, namespaceHash: selector.namespaceHash, commandId: selector.commandId,
        instanceId: selector.instanceId, sessionId: selector.sessionId, intentHash: selector.intentHash,
        textHash: fullTextHash, textBytes, source: SOURCE,
        createdAt: CREATED_AT, expiresAt: EXPIRES_AT, attempts: 0, status: 'accepted',
      };
      return parentMetadata;
    }
    // No completed delivery child exists for this parent: the runtime selects sequence 1 and the
    // drive proceeds to the terminal write (which is what mints the lifetime).
    if (op === 'getLatestRootJobDeliveryReceipt') return { ok: true, parent: parentMetadata, latest: null };
    if (op === 'getAcceptedRootJobText') {
      return { __resultBuffer: Buffer.from(TEXT, 'utf8'), __resultMetadata: parentMetadata };
    }
    throw new Error(`unexpected Root read operation: ${op}`);
  };
  // The real coordinator maps a message id to its receipt id before dispatching; mirror that.
  const dispatchThroughCoordinator = (request) => request.dispatch({
    ...request.message,
    id: remoteCommandStore.remoteCommandReceiptId(request.namespace.namespaceHash, request.message.id),
  });
  const scope = {
    databaseHandle, dbPath: DB_PATH, instanceId: INSTANCE_ID,
    isCurrent: () => true,
    parent: { execute: (request) => dispatchThroughCoordinator(request) },
    deliveryFor: () => ({ execute: async (request) => dispatchThroughCoordinator(request) }),
  };
  const flow = createRootPromptFlow({
    commandRuntime: {
      captureRootPromptCoordinator: () => scope,
      freshRootPromptContext: async () => ({
        ok: true, namespace: { instanceId: INSTANCE_ID, namespaceHash: NAMESPACE_HASH },
        actualInstanceId: INSTANCE_ID,
      }),
    },
    getDb: () => currentDb,
    getInstanceId: () => INSTANCE_ID,
    runReadPoolOp,
    captureTerminalTarget: () => ({ session, isCurrent: () => true }),
    createSubmissionRecord: async (sessionId, _text, options) => submissionRecord(sessionId, options.messageId),
    runtimeInputBase: (_sessionId, _session, input) => input,
    recordRuntimeAccepted: async () => ({ accepted: true }),
    preflight: () => null,
    buildWritePayload: (_session, text) => text,
    deliverTerminal: async ({ text }) => { delivered.push(text); return { ok: true }; },
    storeStatus: async (sessionId, receiptId, status, details) => {
      statuses.push({ sessionId, receiptId, status, details });
    },
    markUnresolved: async (_db, row, details) => { escalated.push({ row, details }); },
    sendWsJson: () => {},
    maxPromptBytes: 4096,
    now: () => NOW,
  });
  const ws = { readyState: 1, auth: { accountId: 'local', deviceId: 'device-1' } };
  return {
    flow, scope, statuses, delivered, escalated, readOps,
    // A process-lifetime change (restart, replaced database): the registered lifetime goes
    // non-current while the registry entry itself stays where it is.
    replaceCurrentDb: () => { currentDb = replacementDb; },
    async driveDeliveredPrompt() {
      await flow.submitWs(ws, SESSION_ID, TEXT, { clientMessageId: PUBLIC_ID, source: SOURCE });
      await waitFor(() => delivered.length > 0, {
        timeoutMs: hangGuardMsFor(__filename), intervalMs: 5,
        label: 'the delivered prompt reaches the terminal write',
      });
    },
  };
}

// The row shape the read pool serves (`remote-relay-store.js#submissionFromRow`).
function promptRow(overrides = {}) {
  return {
    message_id: PARENT_RECEIPT_ID, session_id: SESSION_ID, device_id: 'device-1',
    message_type: ROOT_PROMPT_ACTION, text_hash: 'a'.repeat(32), text_preview: '',
    status: 'observing', result: { reason: 'received', source: SOURCE },
    attempts: 0, created_at: CREATED_AT, updated_at: CREATED_AT,
    accepted_at: null, expires_at: EXPIRES_AT, last_error: '',
    ...overrides,
  };
}

function ageOf(ageMs) { return { created_at: NOW - ageMs }; }

// ---------------------------------------------------------------------------------------------
// The observer still owns the row.
// ---------------------------------------------------------------------------------------------
test('an observing row whose observer lifetime is current is not swept', async () => {
  const fixture = createFixture();
  await fixture.driveDeliveredPrompt();

  const inside = await fixture.flow.reconcileRows([promptRow(ageOf(1_000))], fixture.scope);
  assert.deepEqual(inside, [], 'the sweep returns no escalated row');
  assert.deepEqual(fixture.escalated, [], 'a live observer lifetime is never demoted to review');
  assert.deepEqual(fixture.statuses, [], 'nothing is written for a row the observer still owns');

  // Past the horizon the lifetime alone is what saves the row: the window rule cannot be the reason.
  const past = await fixture.flow.reconcileRows([promptRow(ageOf(HORIZON_MS))], fixture.scope);
  assert.deepEqual(past, [], 'the lifetime guard is what holds past the horizon');
  assert.deepEqual(fixture.escalated, [], 'still no review write past the horizon');

  // The check is PURE: a second sweep still sees the same current lifetime.
  const again = await fixture.flow.reconcileRows([promptRow(ageOf(HORIZON_MS))], fixture.scope);
  assert.deepEqual(again, [], 'the lifetime is read, never consumed, by the sweep');
});

// ---------------------------------------------------------------------------------------------
// No lifetime -- the observation window decides.
// ---------------------------------------------------------------------------------------------
test('an in-window observing row with no lifetime is not swept', async () => {
  const fixture = createFixture();
  for (const status of ['received', 'typed_to_pty', 'observing']) {
    const rows = await fixture.flow.reconcileRows([promptRow({ status, ...ageOf(1_000) })], fixture.scope);
    assert.deepEqual(rows, [], `${status}: still being confirmed, never swept`);
  }
  assert.deepEqual(fixture.escalated, [], 'no escalation inside the window');

  // The last millisecond inside the horizon is still inside it.
  const edge = await fixture.flow.reconcileRows([promptRow(ageOf(HORIZON_MS - 1))], fixture.scope);
  assert.deepEqual(edge, [], 'age < horizon is inside the observation window');
  assert.deepEqual(fixture.escalated, []);
});

test('an observing row at or past the horizon without a lifetime is escalated exactly as today', async () => {
  for (const ageMs of [HORIZON_MS, HORIZON_MS + 1, HORIZON_MS * 10]) {
    const fixture = createFixture();
    const rows = await fixture.flow.reconcileRows([promptRow(ageOf(ageMs))], fixture.scope);

    assert.equal(rows.length, 1, `age ${ageMs}: the row is escalated`);
    assert.equal(rows[0].status, 'needs_attention');
    assert.equal(rows[0].message_id, PARENT_RECEIPT_ID);
    assert.equal(rows[0].result.reason, 'root_job_unresolved');
    assert.equal(rows[0].result.recoveryAction, 'review');
    assert.equal(rows[0].result.retryable, false);
    assert.equal(rows[0].result.message, REVIEW_MESSAGE);
    assert.equal(rows[0].result.source, SOURCE, 'the row own source is preserved');
    assert.equal(fixture.escalated.length, 1, 'markUnresolved drove the escalation');
    assert.equal(fixture.escalated[0].details.reason, 'root_job_unresolved');
    assert.equal(fixture.statuses.length, 0, 'no status write happens outside markUnresolved');
  }
});

test('the horizon is the observer ladder plus its own margin, never a literal', () => {
  // Pins the constant this sweep honors to lib/submission-ack.js#REMOTE_SUBMISSION_OBSERVE_DELAYS_MS.
  assert.deepEqual([...REMOTE_SUBMISSION_OBSERVE_DELAYS_MS], [250, 750, 1500, 3000, 6000, 10000, 16000]);
  assert.equal(LADDER_MS, 37_500, 'the ladder pass total');
  assert.equal(HORIZON_MS, 67_500, 'ladder total + 30 s margin');
});

// ---------------------------------------------------------------------------------------------
// Today's escalation is untouched everywhere else.
// ---------------------------------------------------------------------------------------------
test('a non-in-progress non-terminal status keeps today escalation at any age', async () => {
  for (const status of ['blocked', 'failed', 'accepted', 'needs_attention', 'orphaned_restart']) {
    const fixture = createFixture();
    const rows = await fixture.flow.reconcileRows([promptRow({ status, ...ageOf(1_000) })], fixture.scope);
    assert.equal(rows.length, 1, `${status}: escalated exactly as today`);
    assert.equal(rows[0].status, 'needs_attention');
    assert.equal(rows[0].result.recoveryAction, 'review');
  }
});

test('an in-progress row whose age cannot be established keeps today escalation', async () => {
  for (const created_at of [undefined, null, 'yesterday', -1, 1.5]) {
    const fixture = createFixture();
    const rows = await fixture.flow.reconcileRows([promptRow({ status: 'observing', created_at })], fixture.scope);
    assert.equal(rows.length, 1, `created_at ${String(created_at)}: unmeasurable age is not a window`);
  }
});

test('the sweep reads no delivery snapshot: the verdict comes from the row alone', async () => {
  // A snapshot read for the verdict is NOT implementable (no read-pool op resolves parent/latest receipts or the
  // submitted text from a row's receipt id -- getLatestRootJobDeliveryReceipt needs
  // namespaceHash/commandId/intentHash, which the row does not carry). The sweep therefore promotes
  // nothing and must add no read: escalating a past-horizon row is decided from the row's own fields.
  const fixture = createFixture();
  const rows = await fixture.flow.reconcileRows([promptRow(ageOf(HORIZON_MS))], fixture.scope);
  assert.equal(rows.length, 1, 'a past-horizon row still escalates');
  assert.deepEqual(fixture.readOps, [], 'no evidence read is invented by the sweep');
});

test('terminal rows and already-unresolved rows are still skipped', async () => {
  const fixture = createFixture();
  const rows = await fixture.flow.reconcileRows([
    promptRow({ status: 'durable_user_message_seen' }),
    promptRow({ status: 'sent' }),
    promptRow({ status: 'needs_attention', result: { reason: 'root_job_unresolved' } }),
    promptRow({ status: 'needs_attention', result: { reason: 'root_delivery_expired' } }),
    promptRow({ status: 'observing', message_type: 'session.send_message' }),
  ], fixture.scope);
  assert.deepEqual(rows, []);
  assert.deepEqual(fixture.escalated, []);
});

// ---------------------------------------------------------------------------------------------
// A registered lifetime that is no longer current protects nothing.
// ---------------------------------------------------------------------------------------------
test('a registered but non-current lifetime does not prevent escalation past the horizon', async () => {
  const fixture = createFixture();
  await fixture.driveDeliveredPrompt();
  // A process-lifetime change: every later `isCurrent()` on the registered lifetime is false.
  fixture.replaceCurrentDb();

  const rows = await fixture.flow.reconcileRows([promptRow(ageOf(HORIZON_MS))], fixture.scope);
  assert.equal(rows.length, 1, 'a dead observer is not a live owner');
  assert.equal(rows[0].status, 'needs_attention');
  assert.equal(rows[0].result.reason, 'root_job_unresolved');
  assert.equal(fixture.escalated.length, 1);
});

// ---------------------------------------------------------------------------------------------
// A drive
// that ends on a CERTIFIED non-retryable preflight refusal must PUBLISH that refusal as the job's
// verdict through the flow's own status seam (`driveJob` -> `storeStatus`), so the queue item gets
// a last-attempt line instead of waiting out the confirmation ladder. The same drive over a
// retryable blocker keeps today's hold: nothing terminal, the job stays autoPending for its own
// re-drive, and no identity is spent.
//
// The flow is driven end to end (real admission -> real delivery runtime -> real certification);
// the one seam under test is the preflight verdict, exactly the shape
// `server/parts/14-record-runtime.js#_remoteTerminalSubmissionBlocker` returns.
// ---------------------------------------------------------------------------------------------
const USER_ACTION_BLOCKER = Object.freeze({
  ok: false, error: 'session_waiting_for_approval',
  reason: 'approval',
  message: 'This session is waiting for an approval or choice. Respond to that prompt before sending a new message.',
});
const RETRYABLE_BLOCKER = Object.freeze({
  ok: false, error: 'provider_not_ready', reason: 'provider_not_ready',
  message: 'The agent is still starting; CTM will send this when its prompt is ready.',
});

// Drain the detached drive's own awaits: every seam here resolves immediately, so a few macrotask
// turns reach the end of a drive that holds no timer.
async function settleDrive(turns = 8) {
  for (let index = 0; index < turns; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

function createRefusalFixture(blocker) {
  const statuses = [];
  const deliveries = [];
  const dirty = [];
  const logged = [];
  const databaseHandle = { prepare: () => ({}) };
  const session = { id: SESSION_ID, type: 'claude' };
  const fullTextHash = crypto.createHash('sha256').update(TEXT, 'utf8').digest('hex');
  const textBytes = Buffer.byteLength(TEXT, 'utf8');
  let parentMetadata = null;
  let latest = null;
  let refusing = true;
  const submissionRecord = (sessionId, messageId) => ({
    message_id: messageId, session_id: sessionId, message_type: ROOT_PROMPT_ACTION,
    text_hash: fullTextHash.slice(0, 32), created_at: CREATED_AT, expires_at: EXPIRES_AT,
  });
  const runReadPoolOp = async (op, payload) => {
    if (op === 'listRemoteSubmissions') {
      return [submissionRecord(payload.options.sessionId, payload.options.messageIds[0])];
    }
    if (op === 'getAcceptedRootJobMetadata') {
      const selector = payload.selector;
      parentMetadata = {
        receiptId: PARENT_RECEIPT_ID, namespaceHash: selector.namespaceHash, commandId: selector.commandId,
        instanceId: selector.instanceId, sessionId: selector.sessionId, intentHash: selector.intentHash,
        textHash: fullTextHash, textBytes, source: SOURCE,
        createdAt: CREATED_AT, expiresAt: EXPIRES_AT, attempts: 0, status: 'accepted',
      };
      return parentMetadata;
    }
    if (op === 'getLatestRootJobDeliveryReceipt') return { ok: true, parent: parentMetadata, latest };
    if (op === 'getAcceptedRootJobText') {
      return { __resultBuffer: Buffer.from(TEXT, 'utf8'), __resultMetadata: parentMetadata };
    }
    throw new Error(`unexpected Root read operation: ${op}`);
  };
  const dispatchThroughCoordinator = (request) => request.dispatch({
    ...request.message,
    id: remoteCommandStore.remoteCommandReceiptId(request.namespace.namespaceHash, request.message.id),
  });
  // The delivery coordinator: hand the runtime back its OWN dispatch (so the refusal is the real
  // runtime's), then record the completed child receipt the scoped store serves on the next read --
  // the same row shape remote-command-store writes, so a mis-shaped attempt cannot certify.
  const deliveryFacade = {
    execute: async (request) => {
      const result = await request.dispatch({
        ...request.message,
        id: remoteCommandStore.remoteCommandReceiptId(request.namespace.namespaceHash, request.message.id),
      });
      const sequence = request.message.body.delivery_sequence;
      latest = {
        namespaceHash: request.namespace.namespaceHash, instanceId: request.namespace.instanceId,
        action: request.message.type, sessionId: SESSION_ID, claimNonce: `claim-${sequence}`,
        state: 'completed', sequence, commandId: request.message.id,
        receiptId: remoteCommandStore.remoteCommandReceiptId(request.namespace.namespaceHash, request.message.id),
        payloadHash: remoteCommandStore.remoteCommandPayloadHash({
          parent_receipt_id: PARENT_RECEIPT_ID, intent_hash: parentMetadata.intentHash,
          text_hash: parentMetadata.textHash, session_id: parentMetadata.sessionId,
          delivery_sequence: sequence,
        }),
        result: { ok: false, type: request.message.type, result },
      };
      return result;
    },
  };
  const scope = {
    databaseHandle, dbPath: DB_PATH, instanceId: INSTANCE_ID,
    isCurrent: () => true,
    parent: { execute: dispatchThroughCoordinator },
    deliveryFor: () => deliveryFacade,
  };
  const flow = createRootPromptFlow({
    commandRuntime: {
      captureRootPromptCoordinator: () => scope,
      freshRootPromptContext: async () => ({
        ok: true, namespace: { instanceId: INSTANCE_ID, namespaceHash: NAMESPACE_HASH },
        actualInstanceId: INSTANCE_ID,
      }),
    },
    getDb: () => databaseHandle,
    getInstanceId: () => INSTANCE_ID,
    runReadPoolOp,
    captureTerminalTarget: () => ({ session, isCurrent: () => true }),
    createSubmissionRecord: async (sessionId, _text, options) => submissionRecord(sessionId, options.messageId),
    runtimeInputBase: (_sessionId, _session, input) => input,
    recordRuntimeAccepted: async () => ({ accepted: true }),
    // The ONE seam under test: the live preflight verdict for the session.
    preflight: () => (refusing ? blocker : null),
    buildWritePayload: (_session, text) => text,
    deliverTerminal: async ({ text }) => { deliveries.push(text); return { ok: true }; },
    storeStatus: async (sessionId, receiptId, status, details) => {
      statuses.push({ sessionId, receiptId, status, details });
    },
    markUnresolved: async () => {},
    sendWsJson: () => {},
    markDirty: (sessionId, reason) => { dirty.push({ sessionId, reason }); },
    maxPromptBytes: 4096,
    now: () => NOW,
  });
  const ws = { readyState: 1, auth: { accountId: 'local', deviceId: 'device-1' } };
  const originalLog = console.log;
  console.log = (...args) => { logged.push(args.map(String).join(' ')); };
  return {
    statuses, deliveries, dirty, logged, scope,
    async submitOnce() {
      await flow.submitWs(ws, SESSION_ID, TEXT, { clientMessageId: PUBLIC_ID, source: SOURCE });
      await waitFor(() => latest !== null, {
        timeoutMs: hangGuardMsFor(__filename), intervalMs: 5,
        label: 'the root prompt drive reaches the preflight',
      });
      await settleDrive();
    },
    ready() { refusing = false; },
    hasPending: () => flow.hasPendingForSession(SESSION_ID),
    blockedLines: () => logged.filter((line) => line.startsWith('[root-prompt] blocked ')),
    restoreLog() { console.log = originalLog; },
  };
}

test('a certified session_waiting_for_approval refusal publishes exactly one terminal non-sent status', async () => {
  const fixture = createRefusalFixture(USER_ACTION_BLOCKER);
  try {
    await fixture.submitOnce();

    // The runtime's own verdict: nothing was written to the PTY, and the child certified it.
    assert.equal(fixture.deliveries.length, 0, 'a refused preflight never reaches the terminal write');
    assert.equal(fixture.statuses.length, 1, 'the refusal is published exactly once, as the job verdict');
    const stored = fixture.statuses[0];
    assert.equal(stored.status, 'blocked', 'the non-sent outcome the client contract renders as a last attempt');
    assert.equal(stored.sessionId, SESSION_ID);
    assert.equal(stored.receiptId, PARENT_RECEIPT_ID, 'published for the admitted identity');
    assert.equal(stored.details.reason, 'session_waiting_for_approval', 'the runtime cause, not a flattened code');
    assert.equal(stored.details.retryable, false, 'the user owns the next step');
    assert.equal(stored.details.recoveryAction, 'retry',
      'a preserved unsent prompt keeps its identity: resend would mint a new one, review would gate Send Next');
    assert.equal(stored.details.source, SOURCE);
    assert.match(stored.details.message, /Send Next/, 'bounded wording names the action the user owns');
    assert.deepEqual(fixture.dirty, [], 'no automatic re-drive is scheduled for a user-action refusal');
    assert.equal(fixture.blockedLines().length, 1, 'the refusal is named in the log, exactly once');
    assert.match(fixture.blockedLines()[0], /reason=session_waiting_for_approval/);
    assert.equal(fixture.hasPending(), true,
      'the job stays resident: the same-id retry must re-drive THIS admission, not the replay classifier');

    // The second half: once the approval clears, Send Next re-submits the SAME identity and the
    // resident job delivers -- no second verdict, no new identity, nothing left pending.
    fixture.ready();
    await fixture.submitOnce();
    assert.equal(fixture.deliveries.length, 1, 'the retry delivers the preserved text');
    assert.equal(fixture.deliveries[0], TEXT);
    assert.equal(fixture.statuses.length, 1, 'a delivered retry publishes no second verdict');
  } finally {
    fixture.restoreLog();
  }
});

test('a retryable preflight blocker still publishes nothing terminal', async () => {
  const fixture = createRefusalFixture(RETRYABLE_BLOCKER);
  try {
    await fixture.submitOnce();
    assert.equal(fixture.deliveries.length, 0, 'nothing is written while the provider is not ready');
    assert.deepEqual(fixture.statuses, [], 'a retryable hold writes no terminal row');
    assert.deepEqual(fixture.blockedLines(), [], 'and no verdict line');
    assert.equal(fixture.dirty.length, 1, 'the job asks for its own re-drive on the ready transition');
    assert.equal(fixture.dirty[0].reason, 'provider_not_ready');
    assert.equal(fixture.hasPending(), true, 'the held job is never retired by the refusal');
  } finally {
    fixture.restoreLog();
  }
});

test('the certified no-effect child still proves the sequence the retry reuses', () => {
  // The identity half of the fix: the verdict is published for the FIRST child, and the same-id
  // retry stays on sequence 2 of the SAME parent -- `blocked` + `retry` never moves the identity.
  const parent = {
    receiptId: PARENT_RECEIPT_ID, namespaceHash: NAMESPACE_HASH, commandId: PUBLIC_ID,
    instanceId: INSTANCE_ID, sessionId: SESSION_ID,
    intentHash: 'd'.repeat(64), textHash: crypto.createHash('sha256').update(TEXT, 'utf8').digest('hex'),
    textBytes: Buffer.byteLength(TEXT, 'utf8'), source: SOURCE,
    createdAt: CREATED_AT, expiresAt: EXPIRES_AT, attempts: 0, status: 'accepted',
  };
  const childCommandId = `${PARENT_RECEIPT_ID}:delivery:${String(1).padStart(16, '0')}`;
  const snapshot = {
    ok: true, parent,
    latest: {
      namespaceHash: NAMESPACE_HASH, instanceId: INSTANCE_ID, action: ROOT_DELIVERY_ACTION,
      sessionId: SESSION_ID, claimNonce: 'claim-1', state: 'completed', sequence: 1,
      commandId: childCommandId,
      receiptId: remoteCommandStore.remoteCommandReceiptId(NAMESPACE_HASH, childCommandId),
      payloadHash: remoteCommandStore.remoteCommandPayloadHash({
        parent_receipt_id: PARENT_RECEIPT_ID, intent_hash: parent.intentHash, text_hash: parent.textHash,
        session_id: SESSION_ID, delivery_sequence: 1,
      }),
      result: { ok: false, type: ROOT_DELIVERY_ACTION, result: {
        ok: false, error: 'session_waiting_for_approval', retryable: false,
        delivery_evidence: {
          version: 1, kind: 'preflight_no_effect', parent_receipt_id: PARENT_RECEIPT_ID,
          intent_hash: parent.intentHash, text_hash: parent.textHash, session_id: SESSION_ID,
          delivery_sequence: 1, blocker: 'session_waiting_for_approval',
        },
      } },
    },
  };
  const read = selectRootDeliveryAttempt(snapshot, { automatic: false, nowMs: NOW });
  assert.equal(read.ok, true, 'the certified no-effect child keeps the admission re-drivable');
  assert.equal(read.sequence, 2);
  assert.equal(read.body.parent_receipt_id, PARENT_RECEIPT_ID);
  const automatic = selectRootDeliveryAttempt(snapshot, { automatic: true, nowMs: NOW });
  assert.equal(automatic.ok, false, 'a user-action refusal is never re-driven automatically');
  assert.equal(automatic.code, 'root_delivery_user_action_required');
});
