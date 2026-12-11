'use strict';
const S = require('../state');
const assert = require('node:assert');
const Database = require('better-sqlite3');



function migrateRemoteCommandTestDb(db) {
  const versionStore = S.pragmaVersionStore();
  const runner = S.createMigrationRunner({
    name: 'ctm-remote-command-test',
    migrations: {
      47: {
        label: 'remote-command-receipts',
        ownTransaction: true,
        up: () => S.migrateToV47({
          getDb: () => db,
          setSchemaVersion: (version) => versionStore.set(db, version),
          log: S.migrationLog,
        }),
      },
    },
    baseline() {},
    versionStore,
    log: S.migrationLog,
  });
  return { result: runner.apply(db, { isFresh: false }), versionStore };
}
function commandEntry(overrides = {}) {
  return {
    namespaceHash: S.namespaceHash,
    commandId: 'command-1',
    instanceId: 'instance-1',
    action: 'session.read',
    sessionId: '',
    payloadHash: S.payloadHash,
    claimNonce: 'claim-1',
    ...overrides,
  };
}

function guardedSharedDag() {
  let leafVisits = 0;
  const leaf = new Proxy({ payload: 'x'.repeat(64 * 1024) }, {
    getOwnPropertyDescriptor(target, key) {
      leafVisits += 1;
      if (leafVisits > 16) throw Object.assign(new Error('bounded DAG test sentinel'), { code: 'TEST_DAG_SENTINEL' });
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  let value = leaf;
  for (let i = 0; i < 12; i += 1) value = { a: value, b: value };
  return { value, leafVisits: () => leafVisits };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function coordinatorFixture(options = {}) {
  const receipts = new Map();
  const calls = { reserve: 0, complete: 0, markUnknown: 0, legacy: 0, dispatch: 0, report: [] };
  const coordinator = S.createRemoteCommandCoordinator({
    reserve: async (entry) => {
      calls.reserve += 1;
      if (options.reserveGate) { options.reserveEntered?.resolve(); await options.reserveGate.promise; }
      const key = S.remoteCommandStore.remoteCommandReceiptId(entry.namespaceHash, entry.commandId);
      const found = receipts.get(key);
      if (found && (found.namespaceHash !== entry.namespaceHash || found.commandId !== entry.commandId
          || found.instanceId !== entry.instanceId || found.action !== entry.action
          || found.sessionId !== entry.sessionId || found.payloadHash !== entry.payloadHash)) {
        return { acquired: false, state: 'conflict', error: 'remote_command_conflict' };
      }
      if (found) return { acquired: false, state: found.state, receipt: found, ...(found.state === 'completed' ? { result: found.result } : {}) };
      const receipt = { receiptId: key, ...entry, state: options.initialState || 'reserved', result: null, reason: options.initialReason || '' };
      receipts.set(key, receipt);
      return options.initialState ? { acquired: false, state: options.initialState, receipt } : { acquired: true, state: 'reserved', receipt };
    },
    complete: async (entry, candidate) => {
      calls.complete += 1;
      if (options.completeEntered) options.completeEntered.resolve();
      if (options.completeGate) await options.completeGate.promise;
      if (options.completeFailure) throw new Error('private completion detail');
      const key = S.remoteCommandStore.remoteCommandReceiptId(entry.namespaceHash, entry.commandId);
      let receipt = receipts.get(key);
      let response;
      if (!receipt || receipt.state === 'completed') response = { state: 'completed', acquired: false, receipt, result: receipt?.result };
      else {
        receipt = { ...receipt, state: 'completed', result: candidate };
        receipts.set(key, receipt);
        response = { state: 'completed', acquired: false, receipt, result: receipt.result };
      }
      return options.completeTransform ? options.completeTransform(response, entry, candidate) : response;
    },
    markUnknown: async (entry, reason) => {
      calls.markUnknown += 1;
      calls.lastReason = reason;
      if (options.markFailure) throw new Error('private marker detail');
      if (entry) {
        const key = S.remoteCommandStore.remoteCommandReceiptId(entry.namespaceHash, entry.commandId);
        const receipt = receipts.get(key);
        if (receipt && receipt.state !== 'completed') receipts.set(key, { ...receipt, state: 'unknown' });
      }
    },
    lookupLegacyPresence: async (id) => {
      calls.legacy += 1;
      if (options.legacyFailure) throw new Error('private lookup detail');
      return options.legacy === undefined ? false : options.legacy;
    },
    report: async (event) => { calls.report.push(event); if (options.reportFailure) throw new Error('private report detail'); },
  });
  return { coordinator, calls, receipts };
}

function commandRequest(overrides = {}) {
  return {
    namespace: { instanceId: 'instance-1', namespaceHash: S.namespaceHash },
    message: { id: 'coordinator-command', type: 'session.submit_input', version: 1, body: { session_id: 'session-1', text: 'hello' } },
    authorize: async () => ({ ok: true }),
    dispatch: async () => ({ ok: true, message_id: 'x', text: 'x' }),
    ...overrides,
  };
}

function rootDeliverySnapshot({ latest = null, parent = {}, ok = true, code } = {}) {
  const namespace = 'c'.repeat(64);
  const commandId = 'root-command-1';
  const parentReceiptId = S.remoteCommandStore.remoteCommandReceiptId(namespace, commandId);
  const baseParent = {
    receiptId: parentReceiptId, namespaceHash: namespace, commandId, instanceId: 'instance-1',
    sessionId: 'session-1', intentHash: 'd'.repeat(64), textHash: 'e'.repeat(64),
    textBytes: 10, source: 'http', createdAt: 1_000, expiresAt: 86_401_000, attempts: 0,
  };
  return { ok, ...(code ? { code } : {}), parent: { ...baseParent, ...parent }, latest };
}

function rootDeliveryCertificate(snapshot, sequence, overrides = {}) {
  const parent = snapshot.parent;
  const commandId = `${parent.receiptId}:delivery:${String(sequence).padStart(16, '0')}`;
  const base = {
    version: 1, kind: 'preflight_no_effect', parent_receipt_id: parent.receiptId,
    intent_hash: parent.intentHash, text_hash: parent.textHash, session_id: parent.sessionId,
    delivery_sequence: sequence, blocker: 'session_input_in_flight',
  };
  const deliveryEvidence = { ...base, ...overrides };
  return {
    receiptId: S.remoteCommandStore.remoteCommandReceiptId(parent.namespaceHash, commandId),
    namespaceHash: parent.namespaceHash, commandId, instanceId: parent.instanceId,
    action: S.ROOT_DELIVERY_ACTION, sessionId: parent.sessionId, payloadHash: S.remoteCommandStore.remoteCommandPayloadHash({
      parent_receipt_id: parent.receiptId, intent_hash: parent.intentHash, text_hash: parent.textHash,
      session_id: parent.sessionId, delivery_sequence: sequence,
    }),
    claimNonce: 'claim-1', state: 'completed', sequence,
    result: { ok: false, type: S.ROOT_DELIVERY_ACTION, result: { ok: false, error: deliveryEvidence.blocker, delivery_evidence: deliveryEvidence } },
  };
}

// freshContext is a controlled callback seam for this unit fixture, not Microsoft or WS authorization.
function createRootAdmissionFixture({ db = new Database(':memory:'), namespaceHash = 'f'.repeat(64),
  freshContext, coordinatorWrap, getDb, getInstanceId, createSubmissionRecord,
  recordRuntimeAccepted, readAcceptedMetadata, captureTerminalTarget, reportDiagnostic,
  maxPromptBytes = 2 * 1024 * 1024 } = {}) {
  S.remoteRelayStore.ensureRemoteRelaySchema(db);
  migrateRemoteCommandTestDb(db);
  const instanceId = 'admission-instance';
  const namespace = { instanceId, namespaceHash };
  const session = { type: 'claude', agentSessionId: 'agent-admission' };
  const calls = { record: 0, runtime: 0, complete: 0, proof: 0, target: 0 };
  const rawCoordinator = S.createRemoteCommandCoordinator({
    reserve: (entry) => S.remoteCommandStore.reserveRemoteCommand(db, entry, 10),
    complete: (entry, result) => { calls.complete += 1; return S.remoteCommandStore.completeRemoteCommand(db, entry, result, 11); },
    markUnknown: (entry, reason) => S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 12),
    lookupLegacyPresence: (commandId) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
  });
  const base = {
    execute: (request) => rawCoordinator.execute(request),
  };
  const coordinator = coordinatorWrap ? coordinatorWrap(base) : base;
  const recordSubmission = async (sessionId, text, options) => S.remoteRelayStore.upsertRemoteSubmission(db, {
    messageId: options.messageId, sessionId, messageType: options.messageType,
          text, source: options.source, status: 'received', createdAt: 20, expiresAt: 86_400_020,
  }, 20);
  const acceptRuntimeInput = async (sessionId, originalSession, input) => {
    assert.equal(originalSession, session);
    assert.equal(sessionId, 'session-admission');
    assert.match(input.inputId, /^web:remote-v2:[a-f0-9]{64}$/u);
    return { accepted: true };
  };
  const readMetadata = (selector) => S.rootJobQueries.getAcceptedRootJobMetadata(db, selector);
  const admission = S.createRootPromptAdmission({
    coordinator,
    freshRootPromptContext: async (client, expectedNamespace) => freshContext
      ? freshContext(client, expectedNamespace, { namespace, instanceId })
      : ({ ok: true, namespace: expectedNamespace || namespace, actualInstanceId: instanceId }),
    getDb: getDb || (() => db),
    getInstanceId: getInstanceId || (() => instanceId),
    captureTerminalTarget: (sessionId) => {
      calls.target += 1;
      return captureTerminalTarget ? captureTerminalTarget(sessionId, session) : { session, isCurrent: () => true };
    },
    createSubmissionRecord: async (...args) => {
      calls.record += 1;
      assert.equal(args[2].messageType, S.ROOT_PROMPT_ACTION);
      return createSubmissionRecord ? createSubmissionRecord(...args) : recordSubmission(...args);
    },
    recordRuntimeAccepted: async (...args) => {
      calls.runtime += 1;
      return recordRuntimeAccepted ? recordRuntimeAccepted(...args) : acceptRuntimeInput(...args);
    },
    readAcceptedMetadata: (...args) => {
      calls.proof += 1;
      return readAcceptedMetadata ? readAcceptedMetadata(...args) : readMetadata(...args);
    },
    reportDiagnostic: reportDiagnostic || (() => {}),
    maxPromptBytes,
  });
  return { db, namespace, session, calls, admission, recordSubmission, acceptRuntimeInput, readMetadata };
}

function createRealRootDeliveryHarness(db, options = {}) {
  const fixture = options.admissionFixture || createRootAdmissionFixture({ db,
    getDb: options.getDb, getInstanceId: options.getInstanceId,
    captureTerminalTarget: options.captureTerminalTarget });
  const calls = { reserve: 0, complete: 0, unknown: 0, latest: 0, text: 0, preflight: 0, build: 0, deliver: 0 };
  const realCoordinator = S.createRemoteCommandCoordinator({
    reserve: (entry) => { calls.reserve += 1; return S.remoteCommandStore.reserveRemoteCommand(db, entry, 130); },
    complete: (entry, result) => {
      calls.complete += 1;
      if (options.completeThrows) throw new Error('controlled completion failure');
      return S.remoteCommandStore.completeRemoteCommand(db, entry, result, 131);
    },
    markUnknown: (entry, reason) => { calls.unknown += 1; return S.remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 132); },
    lookupLegacyPresence: (commandId) => S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
  });
  // Fault injection for the runtime's own `coordinator.execute` catch: the real
  // coordinator turns every failure it sees into a typed result and never rejects.
  const coordinator = options.coordinatorExecute
    ? { execute: options.coordinatorExecute } : realCoordinator;
  const runtime = S.createRootDeliveryRuntime({ coordinator,
    readLatestDelivery: async (selector) => {
      calls.latest += 1;
      const actual = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, selector);
      return options.readLatestDelivery ? options.readLatestDelivery(actual, selector, calls) : actual;
    },
    readJobText: async (selector, expectedTextBytes) => {
      calls.text += 1;
      const actual = S.rootJobQueries.getAcceptedRootJobText(db, { ...selector, expectedTextBytes });
      const shape = actual && { __resultBuffer: actual.buffer, __resultMetadata: actual.metadata };
      return options.readJobText ? options.readJobText(shape, selector, expectedTextBytes, calls) : shape;
    },
    preflight: (...args) => { calls.preflight += 1; return options.preflight ? options.preflight(...args) : null; },
    buildWritePayload: (...args) => { calls.build += 1; return options.buildWritePayload ? options.buildWritePayload(...args) : args[1]; },
    deliverTerminal: async (...args) => { calls.deliver += 1; return options.deliverTerminal ? options.deliverTerminal(...args) : { ok: true }; },
    isDeliveryCurrent: options.isDeliveryCurrent,
    now: options.now,
    reportDiagnostic: options.reportDiagnostic,
  });
  return { fixture, calls, coordinator, runtime };
}

function createActualRootPromptFlowFixture({ db = new Database(':memory:'), onMetadata, preflight,
  returnedRecord, recordRuntimeAccepted, reportDiagnostic, diagnostics = [], onCreatedRecordRead,
  onLatestDeliveryRead } = {}) {
  S.remoteRelayStore.ensureRemoteRelaySchema(db);
  migrateRemoteCommandTestDb(db);
  const instanceId = 'actual-root-flow-instance';
  const dbPath = '/fixture/actual-root-flow.db';
  let currentDb = db;
  let currentDbPath = dbPath;
  let currentInstanceId = instanceId;
  const sessionId = 'actual-root-flow-session';
  const sessions = new Map();
  const writes = [];
  const statuses = [];
  const dirty = [];
  const readOps = [];
  const session = { id: sessionId, type: 'claude', _launchPlanGeneration: 1, ptyProcess: { write() {} } };
  sessions.set(sessionId, session);
  const request = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
  const localAuth = S.resolveAuthContext(request, new URL('http://127.0.0.1/api/sessions/actual/submit-prompt'), {
    isLocalhost: () => true, config: {},
  });
  const client = { readyState: 1, auth: localAuth, _ctmRequest: request };
  const runReadPoolOp = async (op, payload) => {
    readOps.push({ op, dbPath: payload.dbPath });
    assert.equal(payload.dbPath, dbPath, 'Root proof and text reads stay pinned to the captured DB path');
    if (op === 'hasLegacyRemoteCommandPresence') {
      return S.remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId: payload.commandId });
    }
    if (op === 'listRemoteSubmissions') {
      const options = payload.options || payload;
      const rows = S.remoteRelayStore.listRemoteSubmissionsReadonly(db, options);
      return onCreatedRecordRead ? onCreatedRecordRead({ options, rows }) : rows;
    }
    if (op === 'getAcceptedRootJobMetadata') {
      const metadata = S.rootJobQueries.getAcceptedRootJobMetadata(db, payload.selector);
      if (metadata) onMetadata?.(metadata, client);
      return metadata;
    }
    if (op === 'getLatestRootJobDeliveryReceipt') {
      onLatestDeliveryRead?.(payload.selector);
      return S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, payload.selector);
    }
    if (op === 'getAcceptedRootJobText') {
      const accepted = S.rootJobQueries.getAcceptedRootJobText(db, {
        ...payload.selector, expectedTextBytes: payload.expectedTextBytes,
      });
      return accepted && { __resultBuffer: accepted.buffer, __resultMetadata: accepted.metadata };
    }
    throw new Error(`unexpected Root read operation: ${op}`);
  };
  const runtime = S.createRemoteCommandRuntime({
    getDb: () => currentDb,
    getDbPath: () => currentDbPath,
    remoteRelayStore: S.remoteRelayStore,
    runReadPoolOp,
    resolveAuthContext: async (req, url) => S.resolveAuthContext(req, url, {
      isLocalhost: () => true, config: {},
    }),
    readDeviceToken: async () => null,
    validateLoopbackSocket: (ws) => ws?._ctmRequest === request,
  });
  const flow = S.createRootPromptFlow({
    commandRuntime: runtime,
    getDb: () => currentDb,
    getInstanceId: () => currentInstanceId,
    runReadPoolOp,
    captureTerminalTarget: (sid) => {
      const original = sessions.get(sid);
      return original ? S.captureRemoteTerminalTarget(sid, original, sessions, () => original._launchPlanGeneration) : null;
    },
    createSubmissionRecord: async (sid, text, options) => {
      const createdAt = Date.now();
      const row = S.remoteRelayStore.upsertRemoteSubmission(db, {
        messageId: options.messageId, sessionId: sid, messageType: options.messageType,
        text, source: options.source, status: 'received', createdAt,
        expiresAt: createdAt + 24 * 60 * 60 * 1000,
      }, createdAt);
      return returnedRecord ? returnedRecord(row) : row;
    },
    runtimeInputBase: (_sid, _session, input) => input,
    recordRuntimeAccepted: async (...args) => recordRuntimeAccepted
      ? recordRuntimeAccepted(...args) : ({ accepted: true }),
    reportDiagnostic: reportDiagnostic || ((event) => diagnostics.push(event)),
    preflight: (sid, target, text) => preflight ? preflight(sid, target, text) : null,
    buildWritePayload: (_target, text) => text,
    deliverTerminal: async ({ permit, sessionId: sid, text }) => {
      const textHandle = S.beginRootDeliveryWrite(permit, text);
      if (!textHandle || !S.isRootDeliveryWriteCurrent(textHandle, sid, session, text)) {
        return { ok: false, error: 'root_write_refused' };
      }
      writes.push(text);
      S.finishRootDeliveryWrite(textHandle, true);
      const enterHandle = S.beginRootDeliveryWrite(permit, '\r');
      if (!enterHandle || !S.isRootDeliveryWriteCurrent(enterHandle, sid, session, '\r')) {
        return { ok: false, error: 'root_enter_refused' };
      }
      writes.push('\r');
      S.finishRootDeliveryWrite(enterHandle, true);
      return { ok: true };
    },
    storeStatus: async (...args) => statuses.push(args),
    markUnresolved: async (_db, row, details) => statuses.push([row.session_id, row.message_id, 'needs_attention', details]),
    sendWsJson: (_ws, frame) => statuses.push(['ws', frame]),
    markDirty: (_sid, reason) => dirty.push(reason),
    maxPromptBytes: 2 * 1024 * 1024,
  });
  return { db, flow, runtime, client, sessions, instanceId, sessionId, writes, statuses, dirty, readOps, diagnostics,
    replaceCurrentDb: (value) => { currentDb = value; },
    replaceCurrentDbPath: (value) => { currentDbPath = value; },
    replaceCurrentInstanceId: (value) => { currentInstanceId = value; } };
}

function actualRootFlowSelector(fixture, client, clientMessageId, text, source = 'http') {
  const intentHandle = S.rootPromptIntent.captureRootPromptIntent({
    sessionId: fixture.sessionId, text, source, attachments: [],
  }, { maxPromptBytes: 2 * 1024 * 1024 });
  const namespace = S.deriveRemoteCommandNamespace(client.auth, fixture.instanceId);
  return {
    namespaceHash: namespace.namespaceHash,
    commandId: clientMessageId,
    instanceId: fixture.instanceId,
    sessionId: fixture.sessionId,
    intentHash: intentHandle.body.intent_hash,
  };
}

async function waitForActualRootDelivery(db, selector, sequence) {
  return S.waitFor(() => {
    const snapshot = S.rootJobQueries.getLatestRootJobDeliveryReceipt(db, selector);
    return snapshot?.latest?.sequence === sequence && snapshot.latest.state === 'completed' ? snapshot : false;
  }, { timeoutMs: 10_000, intervalMs: 25, label: `actual Root delivery sequence ${sequence}` });
}

async function verifyHeldCreatedRecordReadRejectsScope(t, replacedScope) {
  const originalGetInstance = S.instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { S.instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  S.instanceIdentityAccess.getCachedInstanceId = () => 'actual-root-flow-instance';
  let releaseRead;
  let readStarted;
  const started = new Promise(resolve => { readStarted = resolve; });
  const heldRead = new Promise(resolve => { releaseRead = resolve; });
  let runtimeAccepts = 0;
  const fixture = createActualRootPromptFlowFixture({
    recordRuntimeAccepted: async () => { runtimeAccepts += 1; return { accepted: true }; },
    onCreatedRecordRead: async ({ options, rows }) => {
      readStarted({ options, rows });
      return heldRead;
    },
  });
  const replacementDb = replacedScope === 'db' ? new Database(':memory:') : null;
  try {
    const submit = fixture.flow.submitWs(fixture.client, fixture.sessionId, 'held proof prompt', {
      clientMessageId: `held-proof-${replacedScope}`, source: 'http',
    });
    const first = await Promise.race([
      started.then((details) => ({ kind: 'read', details })),
      submit.then((result) => ({ kind: 'finished', result })),
    ]);
    assert.equal(first.kind, 'read', `${replacedScope}: creation proof must use the read pool before acceptance`);
    assert.equal(first.details.options.sessionId, fixture.sessionId);
    assert.equal(first.details.options.limit, 1);
    assert.equal(first.details.options.messageIds.length, 1);
    assert.equal(first.details.rows.length, 1);
    assert.equal(first.details.options.messageIds[0], first.details.rows[0].message_id,
      'the bounded read is keyed by the exact opaque receipt created by the current parent');

    if (replacedScope === 'auth') fixture.client.auth = { ...fixture.client.auth };
    if (replacedScope === 'db') fixture.replaceCurrentDb(replacementDb);
    if (replacedScope === 'dbPath') fixture.replaceCurrentDbPath('/fixture/replacement-root-flow.db');
    if (replacedScope === 'instance') {
      fixture.replaceCurrentInstanceId('replacement-root-flow-instance');
      S.instanceIdentityAccess.getCachedInstanceId = () => 'replacement-root-flow-instance';
    }
    releaseRead(first.details.rows);
    const denied = await submit;
    assert.equal(denied.ok, false, `${replacedScope}: stale read result cannot proceed to runtime acceptance`);
    assert.equal(runtimeAccepts, 0, `${replacedScope}: no runtime input accepted after the held scope changed`);
    assert.deepEqual(fixture.writes, [], `${replacedScope}: no PTY text or Enter`);
  } finally {
    releaseRead?.([]);
    fixture.db.close();
    replacementDb?.close();
  }
}
exports.migrateRemoteCommandTestDb = migrateRemoteCommandTestDb;
exports.commandEntry = commandEntry;
exports.guardedSharedDag = guardedSharedDag;
exports.deferred = deferred;
exports.coordinatorFixture = coordinatorFixture;
exports.commandRequest = commandRequest;
exports.rootDeliverySnapshot = rootDeliverySnapshot;
exports.rootDeliveryCertificate = rootDeliveryCertificate;
exports.createRootAdmissionFixture = createRootAdmissionFixture;
exports.createRealRootDeliveryHarness = createRealRootDeliveryHarness;
exports.createActualRootPromptFlowFixture = createActualRootPromptFlowFixture;
exports.actualRootFlowSelector = actualRootFlowSelector;
exports.waitForActualRootDelivery = waitForActualRootDelivery;
exports.verifyHeldCreatedRecordReadRejectsScope = verifyHeldCreatedRecordReadRejectsScope;
