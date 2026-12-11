'use strict';
// @test-inputs: ../../../lib/api/remote-sessions.js ../../../server.js ../../../lib/api/remote-sessions/
const S = require('../state');
const rootDelivery = require('../parts/01-root-delivery');
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');



test('actual Root flow reports only bounded row-proof diagnostics and diagnostic failure cannot grant', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  const diagnostics = [];
  let runtimeAccepts = 0;
  const fixture = rootDelivery.createActualRootPromptFlowFixture({
    diagnostics,
    returnedRecord: (row) => ({ ...row, session_id: 'forged-session' }),
    recordRuntimeAccepted: async () => { runtimeAccepts += 1; return { accepted: true }; },
  });
  try {
    const result = await fixture.flow.submitWs(fixture.client, fixture.sessionId, 'diagnostic guarded prompt', {
      clientMessageId: 'actual-root-record-diagnostic', source: 'http',
    });
    assert.equal(result.ok, false);
    assert.equal(runtimeAccepts, 0);
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(diagnostics[0], {
      category: 'root-prompt-flow', phase: 'canonical_record_proof', code: 'record_proof_mismatch',
      // Every flow diagnostic carries the normalized correlation ids, so a
      // suppressed failure can be joined to the submission the user saw.
      sessionId: fixture.sessionId, clientMessageId: 'actual-root-record-diagnostic',
      returnedRecordConfirmed: false, canonicalRecordConfirmed: true, recordFieldsMatch: false,
    });
    assert.deepEqual(Object.keys(diagnostics[0]).sort(), [
      'canonicalRecordConfirmed', 'category', 'clientMessageId', 'code', 'phase', 'recordFieldsMatch',
      'returnedRecordConfirmed', 'sessionId',
    ]);
  } finally { fixture.db.close(); }

  const unavailable = rootDelivery.createActualRootPromptFlowFixture({
    returnedRecord: (row) => ({ ...row, message_type: 'session.send_message' }),
    recordRuntimeAccepted: async () => { runtimeAccepts += 1; return { accepted: true }; },
    reportDiagnostic: () => { throw new Error('diagnostics are unavailable'); },
  });
  try {
    const denied = await unavailable.flow.submitWs(unavailable.client, unavailable.sessionId, 'no grant prompt', {
      clientMessageId: 'actual-root-record-diagnostic-unavailable', source: 'http',
    });
    assert.equal(denied.ok, false, 'a throwing diagnostic callback cannot turn proof failure into acceptance');
    assert.equal(runtimeAccepts, 0);
    assert.deepEqual(unavailable.writes, []);
  } finally { unavailable.db.close(); }
});

test('actual Root flow allowlists canonical read errors and emits only fixed callsite data', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => {
    S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  const diagnostics = [];
  let runtimeAccepts = 0;
  const fixture = rootDelivery.createActualRootPromptFlowFixture({
    diagnostics,
    recordRuntimeAccepted: async () => { runtimeAccepts += 1; return { accepted: true }; },
    onCreatedRecordRead: () => {
    const error = new Error('private sentinel text must never be reported');
    error.code = 'UNSAFE_PRIVATE_SQLITE_ERROR';
    throw error;
    },
  });
  try {
    const result = await fixture.flow.submitWs(fixture.client, fixture.sessionId, 'read diagnostic prompt', {
      clientMessageId: 'actual-root-read-error-diagnostic', source: 'http',
    });
    assert.equal(result.ok, false);
    assert.equal(runtimeAccepts, 0);
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(diagnostics[0], {
      category: 'root-prompt-flow', phase: 'canonical_record_proof', code: 'record_read_failed',
      sessionId: fixture.sessionId, clientMessageId: 'actual-root-read-error-diagnostic',
      returnedRecordConfirmed: true, canonicalRecordConfirmed: false, recordFieldsMatch: false,
      errorKind: 'Error', sourceFile: 'root-prompt-admission.js',
      nativeHandleOpen: true, nativeHandleClosed: false,
      sourceLine: diagnostics[0].sourceLine,
    });
    assert.ok(Number.isSafeInteger(diagnostics[0].sourceLine) && diagnostics[0].sourceLine > 0);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private sentinel|UNSAFE_PRIVATE_SQLITE_ERROR|\/Users\/|\/private\//u);
  } finally { fixture.db.close(); }
});

test('actual Root held created-row read stops on WS auth-reference replacement', async (t) => {
  await rootDelivery.verifyHeldCreatedRecordReadRejectsScope(t, 'auth');
});

test('actual Root held created-row read stops on database-handle replacement', async (t) => {
  await rootDelivery.verifyHeldCreatedRecordReadRejectsScope(t, 'db');
});

test('actual Root held created-row read stops on database-path replacement', async (t) => {
  await rootDelivery.verifyHeldCreatedRecordReadRejectsScope(t, 'dbPath');
});

test('actual Root held created-row read stops on instance replacement', async (t) => {
  await rootDelivery.verifyHeldCreatedRecordReadRejectsScope(t, 'instance');
});

test('actual Root flow retains a transient completed no-effect child for the next ready trigger', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  let currentInstance = 'actual-root-flow-instance';
  S.instanceIdentityAccess.getCachedInstanceId = () => currentInstance;
  let preflightCalls = 0;
  const fixture = rootDelivery.createActualRootPromptFlowFixture({
    preflight: () => {
      preflightCalls += 1;
      return preflightCalls === 1
        ? { ok: false, error: 'session_input_in_flight', retryable: true }
        : null;
    },
  });
  const publicId = 'actual-flow-transient-parent';
  const text = 'actual flow transient prompt';
  try {
    const result = await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });
    assert.equal(result.ok, true);
    const selector = rootDelivery.actualRootFlowSelector(fixture, fixture.client, publicId, text);
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 1);
    await S.waitFor(() => fixture.dirty.includes('session_input_in_flight'), {
      timeoutMs: 5_000, intervalMs: 25, label: 'Root transient certificate schedules existing ready/sweep work',
    });
    assert.deepEqual(fixture.writes, [], 'the completed preflight certificate proves sequence one had no PTY effect');

    await fixture.flow.drivePendingForSession(fixture.sessionId, 'ready');
    assert.equal(preflightCalls, 2);
    assert.deepEqual(fixture.writes, [text, '\r'],
      'the next child is admitted only after the stored finite no-effect certificate');
    const latest = S.rootJobQueries.getLatestRootJobDeliveryReceipt(fixture.db, selector).latest;
    assert.equal(latest.sequence, 2);
    assert.equal(latest.state, 'completed');
  } finally { fixture.db.close(); }
});

test('actual accepted Root work keeps its marker when the UI auth reference changes after parent commit', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  let changed = false;
  const fixture = rootDelivery.createActualRootPromptFlowFixture({
    onMetadata: (_metadata, client) => {
      if (!changed) {
        changed = true;
        client.auth = { ...client.auth };
      }
    },
  });
  const publicId = 'actual-flow-ui-revoked-parent';
  const text = 'accepted before UI revocation';
  try {
    const result = await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });
    assert.equal(result.ok, true, 'the accepted job remains independent of its stale UI reply');
    assert.equal(changed, true, 'the fixture changed the real resolved local auth reference during proof read');
    const namespace = S.deriveRemoteCommandNamespace(S.resolveAuthContext(
      { socket: { remoteAddress: '127.0.0.1' }, headers: {} },
      new URL('http://127.0.0.1/api/sessions/actual/submit-prompt'), { isLocalhost: () => true, config: {} },
    ), fixture.instanceId);
    const intentHandle = S.rootPromptIntent.captureRootPromptIntent({
      sessionId: fixture.sessionId, text, source: 'http', attachments: [],
    }, { maxPromptBytes: 2 * 1024 * 1024 });
    const selector = { namespaceHash: namespace.namespaceHash, commandId: publicId,
      instanceId: fixture.instanceId, sessionId: fixture.sessionId, intentHash: intentHandle.body.intent_hash };
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 1);
    assert.deepEqual(fixture.writes, [text, '\r'],
      'the genuine committed native admission still reaches the scoped driver after UI replacement');
    assert.ok(fixture.readOps.some(op => op.op === 'getAcceptedRootJobMetadata'));
  } finally { fixture.db.close(); }
});

test('actual Root flow keeps approval-blocked permission for an explicit manual next-child retry', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  let preflightCalls = 0;
  const fixture = rootDelivery.createActualRootPromptFlowFixture({
    preflight: () => {
      preflightCalls += 1;
      return preflightCalls === 1
        ? { ok: false, error: 'session_waiting_for_approval', retryable: false }
        : null;
    },
  });
  const publicId = 'actual-flow-approval-parent';
  const text = 'manual after approval';
  try {
    await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, { clientMessageId: publicId, source: 'http' });
    const selector = rootDelivery.actualRootFlowSelector(fixture, fixture.client, publicId, text);
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 1);
    assert.deepEqual(fixture.writes, []);
    await fixture.flow.drivePendingForSession(fixture.sessionId, 'ready');
    assert.equal(preflightCalls, 1, 'approval waits for a manual action and is not put on auto-drive');

    const manual = await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });
    assert.equal(manual.ok, true);
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 2);
    assert.deepEqual(fixture.writes, [text, '\r']);
    assert.equal(preflightCalls, 2);
  } finally { fixture.db.close(); }
});

test('actual Root flow preserves manual permission after the five automatic no-effect attempts stop', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  let preflightCalls = 0;
  const fixture = rootDelivery.createActualRootPromptFlowFixture({
    preflight: () => {
      preflightCalls += 1;
      return preflightCalls <= 5
        ? { ok: false, error: 'session_input_in_flight', retryable: true }
        : null;
    },
  });
  const publicId = 'actual-flow-five-auto-parent';
  const text = 'manual after automatic cap';
  try {
    await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, { clientMessageId: publicId, source: 'http' });
    const selector = rootDelivery.actualRootFlowSelector(fixture, fixture.client, publicId, text);
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 1);
    for (let sequence = 2; sequence <= 5; sequence += 1) {
      await fixture.flow.drivePendingForSession(fixture.sessionId, 'ready');
      await rootDelivery.waitForActualRootDelivery(fixture.db, selector, sequence);
    }
    await fixture.flow.drivePendingForSession(fixture.sessionId, 'ready');
    assert.equal(preflightCalls, 5, 'the sixth automatic selection does not create another child');
    assert.deepEqual(fixture.writes, []);

    const manual = await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });
    assert.equal(manual.ok, true);
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 6);
    assert.equal(preflightCalls, 6);
    assert.deepEqual(fixture.writes, [text, '\r'], 'an explicit resend may select the next child while original expiry lives');
  } finally { fixture.db.close(); }
});

test('actual Root flow rejects a changed-body public-id reuse without another terminal write', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  const fixture = rootDelivery.createActualRootPromptFlowFixture();
  const publicId = 'actual-flow-conflicting-body';
  try {
    const first = await fixture.flow.submitWs(fixture.client, fixture.sessionId, 'original actual prompt', {
      clientMessageId: publicId, source: 'http',
    });
    assert.equal(first.ok, true);
    const selector = rootDelivery.actualRootFlowSelector(fixture, fixture.client, publicId, 'original actual prompt');
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 1);
    const writesBeforeConflict = fixture.writes.slice();

    const conflict = await fixture.flow.submitWs(fixture.client, fixture.sessionId, 'changed actual prompt', {
      clientMessageId: publicId, source: 'http',
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'idempotency_conflict');
    assert.deepEqual(fixture.writes, writesBeforeConflict,
      'a changed intent cannot select another child or add text/Enter');
    assert.equal(S.rootJobQueries.getLatestRootJobDeliveryReceipt(fixture.db, selector).latest.sequence, 1);
  } finally { fixture.db.close(); }
});

// The classifier is the only thing that
// decides between "safe to resend" and "a human must look". It must never widen
// to a permit, and anything it cannot certify stays review.
test('Root delivery recovery classifies only certified evidence and never grants a permit', () => {
  for (const status of ['sent', 'accepted_by_terminal', 'durable_user_message_seen',
    'response_started', 'queued_by_agent']) {
    assert.deepEqual(S.selectRootDeliveryRecovery(rootDelivery.rootDeliverySnapshot({ parent: { status } })),
      { recoveryAction: 'none', deliveryState: 'sent' }, status);
  }
  assert.deepEqual(S.selectRootDeliveryRecovery(rootDelivery.rootDeliverySnapshot()),
    { recoveryAction: 'resend', deliveryState: 'not_started' }, 'a parent row with no delivery child at all');
  assert.deepEqual(S.selectRootDeliveryRecovery(rootDelivery.rootDeliverySnapshot({ latest: rootDelivery.rootDeliveryCertificate(rootDelivery.rootDeliverySnapshot(), 1) })),
    { recoveryAction: 'resend', deliveryState: 'not_started' }, 'a certified preflight_no_effect child');

  // A completed ok child was typed and
  // entered, so it is `delivering` -- never review, and never sent without durable evidence.
  assert.deepEqual(S.selectRootDeliveryRecovery(rootDelivery.rootDeliverySnapshot({
    latest: { ...rootDelivery.rootDeliveryCertificate(rootDelivery.rootDeliverySnapshot(), 1), result: { ok: true, type: S.ROOT_DELIVERY_ACTION, result: { ok: true } } },
  })), { recoveryAction: 'none', deliveryState: 'delivering' }, 'a completed ok child');

  for (const [label, snapshot] of [
    ['read failed', { ok: false, code: 'root_job_unavailable' }],
    ['not an object', null],
    ['malformed parent', rootDelivery.rootDeliverySnapshot({ parent: { textBytes: 0 } })],
    ['no latest own-property', (() => { const value = rootDelivery.rootDeliverySnapshot(); delete value.latest; return value; })()],
    ['malformed latest', { ...rootDelivery.rootDeliverySnapshot(), latest: undefined }],
    ['reserved child', rootDelivery.rootDeliverySnapshot({
      latest: { ...rootDelivery.rootDeliveryCertificate(rootDelivery.rootDeliverySnapshot(), 1), state: 'reserved' },
    })],
    ['unknown child', rootDelivery.rootDeliverySnapshot({
      latest: { ...rootDelivery.rootDeliveryCertificate(rootDelivery.rootDeliverySnapshot(), 1), state: 'unknown' },
    })],
    ['completed failed child without a certificate', rootDelivery.rootDeliverySnapshot({
      latest: { ...rootDelivery.rootDeliveryCertificate(rootDelivery.rootDeliverySnapshot(), 1), result: { ok: false, type: S.ROOT_DELIVERY_ACTION, result: { ok: false, error: 'pty_write_failed' } } },
    })],
    ['certificate with a cross-parent intent hash', rootDelivery.rootDeliverySnapshot({
      latest: rootDelivery.rootDeliveryCertificate(rootDelivery.rootDeliverySnapshot({ parent: { intentHash: 'a'.repeat(64) } }), 1),
    })],
  ]) {
    const verdict = S.selectRootDeliveryRecovery(snapshot);
    assert.deepEqual(verdict, { recoveryAction: 'review', deliveryState: 'unknown' }, label);
    assert.deepEqual(Object.keys(verdict).sort(), ['deliveryState', 'recoveryAction'],
      `${label}: only the two enums, never a command id, body or permit`);
  }
  assert.equal(Object.isFrozen(S.selectRootDeliveryRecovery(rootDelivery.rootDeliverySnapshot())), true);
});

// Criterion 6: every rejected handoff stage names itself, with a static code
// and nothing else -- no prompt text, no raw exception text, no path. A sink that
// throws cannot change the refusal.
test('Root delivery runtime names the exact rejected handoff stage', async () => {
  // `reserve`/`deliver` are the handoff progress made before the stage was
  // rejected: the coordinator reserves the child row BEFORE dispatch runs, so a
  // failure inside dispatch is a reserved attempt that still wrote nothing,
  // while the snapshot and text stages never reach the coordinator at all.
  const stages = [
    ['delivery_snapshot', 'root_delivery_snapshot_unavailable', { reserve: 0, deliver: 0 },
      { readLatestDelivery: () => { throw new Error('snapshot boom'); } }],
    ['delivery_text', 'root_delivery_text_unavailable', { reserve: 0, deliver: 0 },
      { readJobText: () => { throw new Error('text boom'); } }],
    ['delivery_dispatch', 'root_delivery_dispatch_failed', { reserve: 1, deliver: 0 },
      { buildWritePayload: () => { throw new Error('payload boom'); } }],
    ['delivery_dispatch', 'root_delivery_dispatch_failed', { reserve: 1, deliver: 1 },
      { deliverTerminal: () => { throw new Error('write boom'); } }],
    ['delivery_dispatch', 'root_delivery_dispatch_failed', { reserve: 0, deliver: 0 },
      { coordinatorExecute: async () => { throw new Error('coordinator boom'); } }],
  ];
  for (const [phase, code, progress, options] of stages) {
    const db = new Database(':memory:');
    const events = [];
    const { fixture, calls, runtime } = rootDelivery.createRealRootDeliveryHarness(db, {
      ...options,
      reportDiagnostic: (event) => { events.push(event); throw new Error('diagnostic sink unavailable'); },
    });
    try {
      const accepted = await fixture.admission.submit({}, 'session-admission', 'stage probe prompt',
        { clientMessageId: `stage-${phase}`, source: 'http' });
      const outcome = await runtime.drive(accepted.admission);
      assert.equal(outcome.ok, false, phase);
      assert.deepEqual(events.map((event) => [event.phase, event.code]), [[phase, code]], phase);
      assert.equal(Object.isFrozen(events[0]), true, phase);
      assert.deepEqual(Object.keys(events[0]).sort(), ['code', 'phase'], phase);
      assert.doesNotMatch(JSON.stringify(events), /boom|stage probe|\/Users\//u, phase);
      assert.equal(calls.reserve, progress.reserve, `${phase}: child reservation happens before dispatch runs`);
      assert.equal(calls.deliver, progress.deliver, `${phase}: terminal writes stop at the rejected stage`);
    } finally { db.close(); }
  }

  // A reserved child is a live attempt, not a certified no-effect one: the
  // selection stage refuses it and no permit may be issued.
  const db = new Database(':memory:');
  const events = [];
  const { fixture, calls, runtime } = rootDelivery.createRealRootDeliveryHarness(db, {
    reportDiagnostic: (event) => { events.push(event); },
    readLatestDelivery: (actual) => {
      const parent = actual.parent;
      const commandId = `${parent.receiptId}:delivery:0000000000000001`;
      return { ...actual, latest: {
        receiptId: S.remoteCommandStore.remoteCommandReceiptId(parent.namespaceHash, commandId),
        namespaceHash: parent.namespaceHash, commandId, instanceId: parent.instanceId,
        action: S.ROOT_DELIVERY_ACTION, sessionId: parent.sessionId, claimNonce: 'reserved-claim',
        state: 'reserved', sequence: 1,
        payloadHash: S.remoteCommandStore.remoteCommandPayloadHash({
          parent_receipt_id: parent.receiptId, intent_hash: parent.intentHash,
          text_hash: parent.textHash, session_id: parent.sessionId, delivery_sequence: 1,
        }),
      } };
    },
  });
  try {
    const accepted = await fixture.admission.submit({}, 'session-admission', 'reserved child prompt',
      { clientMessageId: 'stage-reserved-child', source: 'http' });
    const outcome = await runtime.drive(accepted.admission);
    assert.equal(outcome.code, 'remote_command_unresolved');
    assert.deepEqual(events.map((event) => [event.phase, event.code]),
      [['delivery_selection', 'root_delivery_selection_refused']]);
    assert.equal(calls.reserve, 0, 'a reserved child is never replaced by a new delivery');
    assert.equal(calls.deliver, 0);
  } finally { db.close(); }
});

test('actual markerless Root row becomes visible needs_attention without replaying terminal input', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  const fixture = rootDelivery.createActualRootPromptFlowFixture();
  const publicId = 'actual-markerless-parent';
  try {
    S.remoteRelayStore.upsertRemoteSubmission(fixture.db, {
      messageId: publicId, sessionId: fixture.sessionId, messageType: S.ROOT_PROMPT_ACTION,
      text: 'already accepted before process restart', status: 'needs_attention',
      result: { reason: 'autosend_attempts_exhausted', source: 'web' },
      createdAt: 20,
    }, 20);
    const repaired = await fixture.flow.reconcileMissingMarkers({
      sessionId: fixture.sessionId, databaseHandle: fixture.db, instanceId: fixture.instanceId,
    });
    assert.equal(repaired.length, 1);
    assert.deepEqual(fixture.writes, [], 'a row without a process-local committed marker never replays');
    const visible = fixture.statuses.find((entry) => entry[1] === publicId && entry[2] === 'needs_attention');
    assert.ok(visible, 'the old unresolved row is surfaced for user review');
    assert.equal(visible[3].reason, 'root_job_unresolved');
    assert.equal(visible[3].retryable, false);
    // Criterion 7: a lost process-local marker says nothing about whether the
    // prompt reached the terminal, so the escalation asks for review instead of
    // telling the user it was never sent.
    assert.equal(visible[3].recoveryAction, 'review');
    assert.doesNotMatch(visible[3].message, /was not sent|never sent/u);
  } finally { fixture.db.close(); }
});

// Criterion 4: a fresh committed admission whose delivery facade cannot be
// registered is a typed handoff failure with a diagnostic, never a silent
// acceptance. `deliveryFor` returning null is unreachable through the production
// facade today, so this closes the seam with a stub scope around the REAL
// admission/coordinator stack.
test('actual Root flow reports a typed driver-registration failure instead of a silent acceptance', async () => {
  const db = new Database(':memory:');
  S.remoteRelayStore.ensureRemoteRelaySchema(db);
  rootDelivery.migrateRemoteCommandTestDb(db);
  const instanceId = 'driver-registration-instance';
  const sessionId = 'driver-registration-session';
  const namespaceHash = 'b'.repeat(64);
  const session = { id: sessionId, type: 'claude', ptyProcess: { write() {} } };
  const writes = [];
  const statuses = [];
  const diagnostics = [];
  const coordinator = S.createRemoteCommandCoordinator({
    reserve: (entry) => S.remoteCommandStore.reserveRemoteCommand(db, entry, 20),
    complete: (entry, result) => S.remoteCommandStore.completeRemoteCommand(db, entry, result, 21),
    markUnknown: (entry, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 22),
    lookupLegacyPresence: (commandId) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
  });
  const operationScope = {
    databaseHandle: db, dbPath: '/fixture/driver-registration.db', instanceId,
    isCurrent: () => true,
    parent: { execute: (request) => coordinator.execute(request) },
    deliveryFor: () => null,
  };
  const runReadPoolOp = async (op, payload) => {
    if (op === 'listRemoteSubmissions') {
      return S.remoteRelayStore.listRemoteSubmissionsReadonly(db, payload.options || payload);
    }
    if (op === 'getAcceptedRootJobMetadata') return S.rootJobQueries.getAcceptedRootJobMetadata(db, payload.selector);
    throw new Error(`unexpected Root read operation: ${op}`);
  };
  const flow = S.createRootPromptFlow({
    commandRuntime: {
      captureRootPromptCoordinator: () => operationScope,
      freshRootPromptContext: async (_client, namespace) => ({
        ok: true, namespace: namespace || { instanceId, namespaceHash }, actualInstanceId: instanceId,
      }),
    },
    getDb: () => db, getInstanceId: () => instanceId, runReadPoolOp,
    captureTerminalTarget: () => ({ session, isCurrent: () => true }),
    createSubmissionRecord: async (sid, text, options) => {
      const createdAt = Date.now();
      return S.remoteRelayStore.upsertRemoteSubmission(db, {
        messageId: options.messageId, sessionId: sid, messageType: options.messageType,
        text, source: options.source, status: 'received', createdAt, expiresAt: createdAt + 86_400_000,
      }, createdAt);
    },
    runtimeInputBase: (_sid, _session, input) => input,
    recordRuntimeAccepted: async () => ({ accepted: true }),
    preflight: () => null, buildWritePayload: (_session, text) => text,
    deliverTerminal: async () => { writes.push('delivered'); return { ok: true }; },
    storeStatus: async (...args) => statuses.push(args),
    markUnresolved: async () => {},
    sendWsJson: (_ws, frame) => statuses.push(['ws', frame]),
    reportDiagnostic: (event) => diagnostics.push(event),
    maxPromptBytes: 2 * 1024 * 1024,
  });
  try {
    const client = { readyState: 1, auth: { accountId: 'local', deviceId: 'device-1' } };
    const result = await flow.submitWs(client, sessionId, 'driver registration prompt', {
      clientMessageId: 'driver-registration-public-id', source: 'http',
    });
    assert.equal(result.ok, false, 'a committed admission without a driver is never accepted');
    assert.equal(result.status, 'blocked');
    assert.equal(result.code, 'root_driver_registration_unavailable');
    assert.equal(result.recoveryAction, 'resend');
    assert.equal(result.clientMessageId, 'driver-registration-public-id');
    assert.deepEqual(writes, [], 'no terminal write without a registered driver');
    const event = diagnostics.find((entry) => entry.phase === 'driver_registration');
    assert.ok(event, 'the handoff failure is diagnosable');
    assert.equal(event.category, 'root-prompt-flow');
    assert.equal(event.code, 'root_driver_registration_unavailable');
    assert.equal(event.sessionId, sessionId);
    assert.equal(event.clientMessageId, 'driver-registration-public-id');
    assert.equal(diagnostics.some((entry) => entry.phase === 'delivery_dispatch'), false,
      'a missing driver never reaches the dispatch stage');
    assert.doesNotMatch(JSON.stringify(diagnostics), /driver registration prompt|\/Users\//u);
  } finally { db.close(); }
});

// The closest neighbour of the incident -- a second process resolves the SAME
// client message id over the same database after losing its in-memory registry. The
// incident itself had NO delivery child; this case is the one where the durable row
// already records the delivery. The cached acceptance cannot be returned (no
// committed handle exists here), but neither may CTM refuse work it can prove was
// delivered.
for (const recordedStatus of ['sent', 'durable_user_message_seen']) test(`actual Root replay reports recorded ${recordedStatus} delivery instead of refusing it`, async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  const fixture = rootDelivery.createActualRootPromptFlowFixture();
  const publicId = 'actual-flow-replay-recorded-sent';
  const text = 'delivered before the restart';
  try {
    const first = await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });
    assert.equal(first.ok, true);
    const selector = rootDelivery.actualRootFlowSelector(fixture, fixture.client, publicId, text);
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 1);
    assert.deepEqual(fixture.writes, [text, '\r']);
    const privateId = S.remoteCommandStore.remoteCommandReceiptId(selector.namespaceHash, publicId);
    // Model exactly what the server's terminal-confirm path durably records after
    // a real delivery (root-prompt-flow's own driver does not write this row).
    S.remoteRelayStore.updateRemoteSubmission(fixture.db, privateId, {
      status: recordedStatus, result: { reason: '', source: 'http' },
    }, Date.now());
    const before = S.remoteRelayStore.getRemoteSubmission(fixture.db, privateId);

    const restarted = rootDelivery.createActualRootPromptFlowFixture({ db: fixture.db });
    const replay = await restarted.flow.submitWs(restarted.client, restarted.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });

    assert.equal(replay.ok, true, 'a recorded delivery is never reported as a refusal');
    assert.equal(replay.status, 'sent');
    assert.equal(replay.signal, 'durable_row');
    assert.equal(replay.duplicate, true, 'the client learns this is the recorded result, not new work');
    assert.equal(replay.retryable, false);
    assert.equal(replay.recoveryAction, 'none');
    assert.deepEqual(restarted.writes, [], 'no new PTY text or Enter for an already-delivered prompt');
    const frames = restarted.statuses.filter((entry) => entry[0] === 'ws').map((entry) => entry[1]);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].status, 'sent');
    assert.equal(frames[0].recoveryAction, 'none');
    assert.deepEqual(restarted.statuses.filter((entry) => entry[2] === 'needs_attention' || entry[2] === 'blocked'), [],
      'a proven delivery never writes a refusal row');
    const after = S.remoteRelayStore.getRemoteSubmission(fixture.db, privateId);
    assert.equal(after.status, before.status, 'the recorded row is not downgraded');
    assert.equal(S.rootJobQueries.getLatestRootJobDeliveryReceipt(fixture.db, selector).latest.sequence, 1,
      'no new delivery child is created for a recorded delivery');
  } finally { fixture.db.close(); }
});

// Criterion 3: with no local job, a certified no-effect child is the ONLY
// shape that proves the prompt never reached the terminal -- and the specific
// earlier blocker survives into the verdict instead of the generic code.
test('actual Root replay of a certified no-effect child resends with its specific blocker', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  const fixture = rootDelivery.createActualRootPromptFlowFixture({
    preflight: () => ({ ok: false, error: 'session_input_in_flight', retryable: true }),
  });
  const publicId = 'actual-flow-replay-no-effect';
  const text = 'never reached the terminal';
  try {
    await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });
    const selector = rootDelivery.actualRootFlowSelector(fixture, fixture.client, publicId, text);
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 1);
    assert.deepEqual(fixture.writes, []);

    const restarted = rootDelivery.createActualRootPromptFlowFixture({ db: fixture.db });
    const replay = await restarted.flow.submitWs(restarted.client, restarted.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });

    assert.equal(replay.ok, false);
    assert.equal(replay.code, 'root_job_unresolved');
    assert.equal(replay.status, 'needs_attention');
    assert.equal(replay.retryable, false);
    assert.equal(replay.recoveryAction, 'resend');
    assert.equal(replay.reason, 'session_input_in_flight', 'the earliest specific blocker is preserved');
    assert.match(replay.message, /Choose Resend to try again/u);
    assert.deepEqual(restarted.writes, [], 'classification never writes to the terminal');
    assert.equal(S.rootJobQueries.getLatestRootJobDeliveryReceipt(fixture.db, selector).latest.sequence, 1,
      'no new delivery child is created by a refusal');
    const privateId = S.remoteCommandStore.remoteCommandReceiptId(selector.namespaceHash, publicId);
    const written = restarted.statuses.find((entry) => entry[1] === privateId);
    assert.ok(written, 'the refusal is persisted for the client to read back');
    assert.equal(written[2], 'needs_attention');
    assert.equal(written[3].recoveryAction, 'resend');
    assert.equal(written[3].reason, 'session_input_in_flight');
  } finally { fixture.db.close(); }
});

// Criterion 3, the incident's own shape: a durable parent row exists and NO
// delivery child was ever created for it, so the scoped read proves a fresh attempt
// is available. The first metadata read is fault-injected to leave exactly that
// state behind, and a second flow over the SAME database replays the same id.
test('actual Root replay of an admitted parent with no delivery child resends without terminal input', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  const fixture = rootDelivery.createActualRootPromptFlowFixture({
    // The parent is dispatched and its durable row committed, then the bounded
    // metadata read fails: committed parent, no delivery child, no permit.
    onMetadata: () => { throw new Error('metadata read unavailable'); },
  });
  const publicId = 'actual-flow-replay-no-child';
  const text = 'admitted with no delivery child at all';
  try {
    const first = await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });
    assert.equal(first.ok, false);
    assert.equal(first.code, 'root_admission_metadata_unavailable');
    assert.deepEqual(fixture.writes, [], 'the failed handoff never wrote to the terminal');
    const selector = rootDelivery.actualRootFlowSelector(fixture, fixture.client, publicId, text);
    assert.equal(S.rootJobQueries.getLatestRootJobDeliveryReceipt(fixture.db, selector).latest, null,
      'the durable parent exists with no delivery child');

    const restarted = rootDelivery.createActualRootPromptFlowFixture({ db: fixture.db });
    const replay = await restarted.flow.submitWs(restarted.client, restarted.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });

    assert.equal(replay.ok, false);
    assert.equal(replay.code, 'root_job_unresolved');
    assert.equal(replay.status, 'needs_attention');
    assert.equal(replay.retryable, false);
    assert.equal(replay.recoveryAction, 'resend', 'a proven no-child row is a fresh attempt, not a review');
    assert.match(replay.message, /Choose Resend to try again/u);
    assert.deepEqual(restarted.writes, [], 'resend is an offer to the user, never an automatic PTY write');
    assert.equal(S.rootJobQueries.getLatestRootJobDeliveryReceipt(fixture.db, selector).latest, null,
      'a refusal never creates a delivery child');
    const privateId = S.remoteCommandStore.remoteCommandReceiptId(selector.namespaceHash, publicId);
    const written = restarted.statuses.find((entry) => entry[1] === privateId);
    assert.ok(written, 'the refusal is persisted for the client to read back');
    assert.equal(written[2], 'needs_attention');
    assert.equal(written[3].recoveryAction, 'resend');
  } finally { fixture.db.close(); }
});

// Criterion 7: an attempt whose effect cannot be certified must never be
// described as "not sent". A reserved child is exactly that case.
test('actual Root replay of a reserved child refuses with a review action, never a not-sent claim', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  const fixture = rootDelivery.createActualRootPromptFlowFixture();
  const publicId = 'actual-flow-replay-reserved';
  const text = 'possibly typed already';
  try {
    await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });
    const selector = rootDelivery.actualRootFlowSelector(fixture, fixture.client, publicId, text);
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 1);
    assert.deepEqual(fixture.writes, [text, '\r']);
    const privateId = S.remoteCommandStore.remoteCommandReceiptId(selector.namespaceHash, publicId);
    const commandId = `${privateId}:delivery:${String(2).padStart(16, '0')}`;
    const reserved = S.remoteCommandStore.reserveRemoteCommand(fixture.db, {
      namespaceHash: selector.namespaceHash, commandId, instanceId: fixture.instanceId,
      action: S.ROOT_DELIVERY_ACTION, sessionId: fixture.sessionId, claimNonce: 'reserved-child',
      payloadHash: S.remoteCommandStore.remoteCommandPayloadHash({
        parent_receipt_id: privateId, intent_hash: selector.intentHash,
        text_hash: require('node:crypto').createHash('sha256').update(text, 'utf8').digest('hex'),
        session_id: fixture.sessionId, delivery_sequence: 2,
      }),
    }, Date.now());
    assert.equal(reserved.state, 'reserved');

    const restarted = rootDelivery.createActualRootPromptFlowFixture({ db: fixture.db });
    const replay = await restarted.flow.submitWs(restarted.client, restarted.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });

    assert.equal(replay.ok, false);
    assert.equal(replay.code, 'root_job_unresolved');
    assert.equal(replay.status, 'blocked');
    assert.equal(replay.retryable, false);
    assert.equal(replay.recoveryAction, 'review');
    assert.equal(replay.reason, 'root_job_unresolved');
    assert.match(replay.message, /could not safely confirm/u);
    assert.doesNotMatch(replay.message, /was not sent|never sent|did not send/u);
    assert.deepEqual(restarted.writes, [], 'a reserved attempt is never replayed into the PTY');
    const row = fixture.db.prepare('SELECT state, result_json FROM ctm_remote_command_receipts WHERE command_id = ?')
      .get(commandId);
    assert.equal(row.state, 'reserved', 'the reserved child is left exactly as it was');
    assert.equal(row.result_json, null);
  } finally { fixture.db.close(); }
});

// Criterion 4: a reply is only truthful while the reply authority is
// current. A scope change during the scoped proof read must refuse, never fall
// back to the cached acceptance, and never write to the terminal.
test('actual Root replay refuses when the reply scope changes during the proof read', async (t) => {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  const fixture = rootDelivery.createActualRootPromptFlowFixture();
  const publicId = 'actual-flow-replay-stale-scope';
  const text = 'replayed under a replaced socket';
  try {
    await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });
    const selector = rootDelivery.actualRootFlowSelector(fixture, fixture.client, publicId, text);
    await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 1);
    const privateId = S.remoteCommandStore.remoteCommandReceiptId(selector.namespaceHash, publicId);
    S.remoteRelayStore.updateRemoteSubmission(fixture.db, privateId, {
      status: 'durable_user_message_seen', result: { reason: '', source: 'http' },
    }, Date.now());

    const restarted = rootDelivery.createActualRootPromptFlowFixture({
      db: fixture.db,
      onLatestDeliveryRead: () => { restarted.client.auth = { ...restarted.client.auth }; },
    });
    const replay = await restarted.flow.submitWs(restarted.client, restarted.sessionId, text, {
      clientMessageId: publicId, source: 'http',
    });

    assert.equal(replay.ok, false, 'a stale reply authority never receives a cached acceptance');
    assert.equal(replay.code, 'remote_command_auth_unavailable');
    assert.deepEqual(restarted.writes, [], 'no PTY write after the reply scope went stale');
    const frames = restarted.statuses.filter((entry) => entry[0] === 'ws');
    assert.deepEqual(frames, [], 'no status frame is sent to a replaced auth reference');
  } finally { fixture.db.close(); }
});

test('actual Root confirmation mutates runtime phase only for the exact original session/native lifetime', async (t) => {
  const serverSource = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'lib', 'api', 'remote-sessions.js'))); // shard S1
  const confirmationSource = S.extractFunctionSource(serverSource,
    '_completeAgentWebInputConfirmation', { kind: 'function' }).text;
  const runtimeInputPhaseCache = require('../../../lib/runtime-input-phase-cache');
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });

  async function runConfirmation(replacement) {
    let currentInstanceId = 'actual-root-flow-instance';
    S.instanceIdentityAccess.getCachedInstanceId = () => currentInstanceId;
    const fixture = rootDelivery.createActualRootPromptFlowFixture();
    const replacementDb = replacement === 'database' ? new Database(':memory:') : null;
    const sessionA = fixture.sessions.get(fixture.sessionId);
    let sessionB = null;
    const runtimeResults = [];
    const statusWrites = [];
    const canonicalEvents = [];
    try {
      const publicId = `actual-confirmation-${replacement}`;
      const text = 'confirmation lifetime prompt';
      const submitted = await fixture.flow.submitWs(fixture.client, fixture.sessionId, text, {
        clientMessageId: publicId, source: 'http',
      });
      assert.equal(submitted.ok, true);
      const selector = rootDelivery.actualRootFlowSelector(fixture, fixture.client, publicId, text);
      await rootDelivery.waitForActualRootDelivery(fixture.db, selector, 1);
      const parent = S.rootJobQueries.getLatestRootJobDeliveryReceipt(fixture.db, selector).parent;

      if (replacement === 'session') {
        sessionB = { id: fixture.sessionId, type: 'claude', _launchPlanGeneration: 2, ptyProcess: { write() {} } };
        fixture.sessions.set(fixture.sessionId, sessionB);
      } else if (replacement === 'database') {
        fixture.replaceCurrentDb(replacementDb);
      } else if (replacement === 'instance') {
        currentInstanceId = 'replacement-root-flow-instance';
        fixture.replaceCurrentInstanceId(currentInstanceId);
      }

      const context = {
        Promise, String, sessions: fixture.sessions, runtimeInputPhaseCache,
        rootDeliveryRuntime: S.rootDeliveryRuntime,
        _remoteCommandRuntime: fixture.runtime,
        rootPromptFlow: fixture.flow,
        _recordRuntimeInputResultForSession: (...args) => { runtimeResults.push(args); },
        _storeRemoteSubmissionStatus: (...args) => { statusWrites.push(args); return Promise.resolve(); },
        _runtimeAdapterForSession: () => 'claude',
        agentSessionKernel: {
          recordCanonicalEvent: (...args) => { canonicalEvents.push(args); return null; },
        },
      };
      context._deps = context; // shard S1: moved bodies read their server.js deps as `_deps.<name>`
      vm.createContext(context);
      vm.runInContext(`${confirmationSource}\nthis.confirm = _completeAgentWebInputConfirmation;`, context);
      context.confirm({ ctmSessionId: fixture.sessionId, text, id: 'provider-confirm-event' }, {
        inputId: `web:${parent.receiptId}`, text,
      });
      await Promise.resolve();

      const phaseOnA = runtimeInputPhaseCache.findRecentDurableInputPhase(sessionA, parent.receiptId);
      const phaseOnB = sessionB
        ? runtimeInputPhaseCache.findRecentDurableInputPhase(sessionB, parent.receiptId) : null;
      return {
        replacement, phaseOnA: phaseOnA?.result || '', phaseOnB: phaseOnB?.result || '',
        runtimeResults: runtimeResults.length, statusWrites: statusWrites.length,
        canonicalEvents: canonicalEvents.length,
      };
    } finally {
      fixture.db.close();
      replacementDb?.close();
    }
  }

  for (const replacement of ['current', 'session', 'database', 'instance']) {
    await t.test(`confirmation scope: ${replacement}`, async () => {
      const result = await runConfirmation(replacement === 'current' ? 'none' : replacement);
      if (replacement === 'current') {
        assert.deepEqual(result, {
          replacement: 'none', phaseOnA: 'confirmed', phaseOnB: '',
          runtimeResults: 1, statusWrites: 1, canonicalEvents: 0,
        });
      } else {
        assert.deepEqual(result, {
          replacement, phaseOnA: '', phaseOnB: '',
          runtimeResults: 0, statusWrites: 0, canonicalEvents: 0,
        }, 'stale Root confirmation has no phase-cache/runtime/status/event effects');
      }
    });
  }
});

test('ordinary non-Root web confirmation keeps its existing phase/runtime/event behavior', () => {
  const serverSource = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'lib', 'api', 'remote-sessions.js'))); // shard S1
  const confirmationSource = S.extractFunctionSource(serverSource,
    '_completeAgentWebInputConfirmation', { kind: 'function' }).text;
  const runtimeInputPhaseCache = require('../../../lib/runtime-input-phase-cache');
  const session = { id: 'ordinary-confirmation-session' };
  const runtimeResults = [];
  const canonicalEvents = [];
  const context = {
    Promise, String, sessions: new Map([[session.id, session]]), runtimeInputPhaseCache,
    dbModule: {},
    rootDeliveryRuntime: S.rootDeliveryRuntime,
    _remoteCommandRuntime: { captureRootPromptCoordinator: () => assert.fail('non-Root confirmation captures no Root scope') },
    rootPromptFlow: { takeReadOnlyLifetime: () => assert.fail('non-Root confirmation requests no Root lifetime') },
    _recordRuntimeInputResultForSession: (...args) => { runtimeResults.push(args); },
    _storeRemoteSubmissionStatus: () => assert.fail('non-Root confirmation does not write Root status'),
    _runtimeAdapterForSession: () => 'claude',
    agentSessionKernel: { recordCanonicalEvent: (...args) => { canonicalEvents.push(args); return null; } },
  };
  context._deps = context; // shard S1: moved bodies read their server.js deps as `_deps.<name>`
  vm.createContext(context);
  vm.runInContext(`${confirmationSource}\nthis.confirm = _completeAgentWebInputConfirmation;`, context);
  context.confirm({ ctmSessionId: session.id, text: 'ordinary web input', id: 'ordinary-provider-event' }, {
    inputId: 'web:ordinary-public-id', text: 'ordinary web input',
  });
  assert.equal(runtimeInputPhaseCache.findRecentDurableInputPhase(session, 'ordinary-public-id')?.result, 'confirmed');
  assert.equal(runtimeResults.length, 1);
  assert.equal(canonicalEvents.length, 1);
  assert.equal(canonicalEvents[0][2].id, 'input:ordinary-public-id:confirmed');
});

test('Root expiry prevents Enter admission after a held terminal settle while preserving read-only lifetime', async () => {
  const db = new Database(':memory:');
  let clock = 20;
  let permit;
  let lifetime;
  let textWrite;
  let enterWrite;
  const harness = rootDelivery.createRealRootDeliveryHarness(db, {
    now: () => clock,
    isDeliveryCurrent: (_handle, metadata) => clock < metadata.expiresAt,
    deliverTerminal: async (delivery) => {
      permit = delivery.permit;
      lifetime = S.getRootDeliveryJobLifetime(permit);
      textWrite = S.beginRootDeliveryWrite(permit, delivery.text);
      assert.ok(textWrite, 'the text phase was admitted before original expiry');
      assert.equal(S.finishRootDeliveryWrite(textWrite, true), true);
      clock = delivery && S.getCommittedRootAdmission(accepted.admission).metadata.expiresAt;
      enterWrite = S.beginRootDeliveryWrite(permit, '\r');
      return { ok: true };
    },
  });
  let accepted;
  try {
    accepted = await harness.fixture.admission.submit({}, 'session-admission', 'expiry settle prompt', {
      clientMessageId: 'expiry-held-settle', source: 'http',
    });
    const outcome = await harness.runtime.drive(accepted.admission, { nowMs: 20 });
    assert.equal(outcome.code, 'root_delivery_expired');
    assert.equal(enterWrite, null, 'a delayed settle cannot admit Enter after the stored expiry');
    assert.equal(S.isRootDeliveryJobLifetimeCurrent(lifetime, 'session-admission',
      S.getCommittedRootAdmission(accepted.admission).metadata.receiptId), true,
    'expiry removes delivery permission but keeps the original read-only observer lifetime');
    assert.equal(harness.calls.deliver, 1);
  } finally { db.close(); }
});

test('Root delivery exposes only a genuine read-only original-job lifetime after permit retirement', async () => {
  const db = new Database(':memory:');
  const dbReplacement = new Database(':memory:');
  let currentDb = db;
  let currentInstance = 'admission-instance';
  let permit;
  const writeEvidence = [];
  let callbackError;
  const harness = rootDelivery.createRealRootDeliveryHarness(db, {
    getDb: () => currentDb,
    getInstanceId: () => currentInstance,
    deliverTerminal: async (delivery) => {
      permit = delivery.permit;
      try {
        const textWrite = S.beginRootDeliveryWrite(permit, 'lifetime proof');
        writeEvidence.push({ phase: 'text', started: !!textWrite,
          current: S.isRootDeliveryWriteCurrent(textWrite, delivery.sessionId, delivery.target.session, 'lifetime proof'),
          finished: S.finishRootDeliveryWrite(textWrite, true) });
        const enterWrite = S.beginRootDeliveryWrite(permit, '\r');
        writeEvidence.push({ phase: 'enter', started: !!enterWrite,
          current: S.isRootDeliveryWriteCurrent(enterWrite, delivery.sessionId, delivery.target.session, '\r'),
          finished: S.finishRootDeliveryWrite(enterWrite, true) });
        return { ok: true };
      } catch (error) { callbackError = error; throw error; }
    },
  });
  try {
    const accepted = await harness.fixture.admission.submit({}, 'session-admission', 'lifetime proof',
      { clientMessageId: 'lifetime-proof', source: 'http' });
    const outcome = await harness.runtime.drive(accepted.admission);
    const lifetime = S.getRootDeliveryJobLifetime(permit);
    assert.equal(outcome.ok, true, 'the actual driver reported successful delivery');
    assert.equal(callbackError, undefined, 'driver did not swallow a callback assertion/error');
    assert.deepEqual(writeEvidence, [
      { phase: 'text', started: true, current: true, finished: true },
      { phase: 'enter', started: true, current: true, finished: true },
    ]);
    assert.equal(S.beginRootDeliveryWrite(permit, 'lifetime proof'), null, 'successful Enter leaves no write authority');
    assert.ok(lifetime);
    assert.equal(Object.isFrozen(lifetime), true);
    assert.equal(lifetime.databaseHandle, db);
    assert.equal(lifetime.instanceId, 'admission-instance');
    assert.equal(lifetime.session, harness.fixture.session);
    assert.equal(lifetime.sessionId, 'session-admission');
    assert.equal(lifetime.parentReceiptId, S.getCommittedRootAdmission(accepted.admission).metadata.receiptId);
    assert.equal(lifetime.isCurrent(), true, 'read-only lifetime survives successful driver retirement');
    assert.equal(S.isRootDeliveryJobLifetimeCurrent(lifetime, lifetime.sessionId, lifetime.parentReceiptId), true);
    assert.equal(S.isRootDeliveryJobLifetimeCurrent({ ...lifetime }, lifetime.sessionId, lifetime.parentReceiptId), false);
    assert.equal(S.isRootDeliveryJobLifetimeCurrent(lifetime, 'other-session', lifetime.parentReceiptId), false);
    assert.equal(S.isRootDeliveryJobLifetimeCurrent(lifetime, lifetime.sessionId, 'other-receipt'), false);
    assert.equal(S.getRootDeliveryJobLifetime({ ...permit }), null);
    currentDb = dbReplacement;
    assert.equal(lifetime.isCurrent(), false, 'replacement database permanently retires the read-only lifetime');
    currentDb = db;
    assert.equal(lifetime.isCurrent(), false, 'database restoration cannot revive a retired lifetime');
  } finally { db.close(); dbReplacement.close(); }
});