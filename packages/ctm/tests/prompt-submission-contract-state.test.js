'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createMigrationRunner, pragmaVersionStore } = require('@memda/shared/db-migration-runner');
const { migrateToV47 } = require('../lib/migrations/v47-remote-command-receipts');
const remoteRelayStore = require('../lib/remote-relay-store');
const remoteCommandStore = require('../lib/remote-command-store');
const remoteCommandQueries = require('../lib/remote-command-queries');
const rootJobQueries = require('../lib/root-job-queries');
const { createRemoteCommandCoordinator } = require('../lib/remote-command-coordinator');
const { createRootPromptAdmission } = require('../lib/root-prompt-admission');
const { createRootDeliveryRuntime, beginRootDeliveryWrite, finishRootDeliveryWrite } = require('../lib/root-delivery-runtime');
const { ROOT_PROMPT_ACTION } = require('../lib/remote-command-purpose');
const { decideRawTerminalInput } = require('../lib/terminal-input-admission');
const { extractFunctionSource } = require('./helpers/source-slice');
const {
  buildInputDroppedPayload,
  createSubmissionCounters,
  isConfirmedSubmissionRecord,
  normalizeRecoveryAction,
  normalizeSubmissionSource,
  publicSubmissionStatus,
  runtimeResultForSubmissionStatus,
  unconfirmedRecordResult,
  validateSubmission,
} = require('../lib/prompt-submission-contract');
const { remoteCommandPayloadHash } = require('../lib/remote-command-store');
const {
  captureRootPromptIntent,
  getCapturedRootPromptIntent,
} = require('../lib/root-prompt-intent');
const {
  acquireRemoteTerminalAttempt,
  captureRemoteTerminalTarget,
  writeRemoteTerminalInput,
} = require('../lib/remote-terminal-target');
const { createRootTerminalInputGateway } = require('../lib/root-terminal-input-gateway');

test('input drop payloads retain the submission correlation id', () => {
  assert.deepEqual(buildInputDroppedPayload({
    id: 'session-1',
    clientMessageId: 'message-1',
  }, 'pty-missing'), {
    type: 'input-dropped',
    id: 'session-1',
    clientMessageId: 'message-1',
    reason: 'pty-missing',
  });
});

// A REFUSED relayed frame must echo the hub's own
// ledger ref. lib/remote-machine-link/parts/01-configure.js frees a held seq ONLY when the refusal frame
// carries `relayInput` (`frame.type === 'input-dropped' && frame.relayInput`), so without this echo the hub
// can never learn that the box dropped the bytes: `refusedKeys` never moves and the composer strip keeps
// claiming "sent N waiting keys" for a prompt that was refused. A message with no ref (a local page, an
// older hub) produces the byte-identical payload the test above pins.
test('input drop payloads echo the hub relayInput ref when the message carries one', () => {
  assert.deepEqual(buildInputDroppedPayload({
    id: 'session-1',
    clientMessageId: 'message-1',
    relayInput: { lineage: 'hub-a', seq: 7 },
  }, 'session_resume_not_ready'), {
    type: 'input-dropped',
    id: 'session-1',
    clientMessageId: 'message-1',
    reason: 'session_resume_not_ready',
    relayInput: { lineage: 'hub-a', seq: 7 },
  });
  // The echo is a normalized {lineage: string, seq: number} pair, never a passthrough of the caller's object.
  assert.deepEqual(buildInputDroppedPayload({
    id: 's', relayInput: { lineage: 12, seq: '9' },
  }).relayInput, { lineage: '12', seq: 9 });
  assert.deepEqual(buildInputDroppedPayload({ id: 's', relayInput: {} }).relayInput, { lineage: '', seq: 0 });
  // Absent / non-object refs leave the payload exactly as it was before (`relayInput` absent entirely).
  for (const relayInput of [undefined, null, '', 'lineage:1', 3]) {
    const payload = buildInputDroppedPayload({ id: 's', clientMessageId: 'm', relayInput }, 'x');
    assert.deepEqual(payload, { type: 'input-dropped', id: 's', clientMessageId: 'm', reason: 'x' });
    assert.equal(Object.prototype.hasOwnProperty.call(payload, 'relayInput'), false);
  }
});

test('submission sources use a bounded vocabulary', () => {
  assert.equal(normalizeSubmissionSource('prompts-tab'), 'prompts-tab');
  // The box-session composer bar submits with
  // {source:'box-composer'} (public/js/terminal/box-composer.js). Until it is in this vocabulary the
  // server counts every one of its prompts under `unknown` (server/parts/41-read-stored.js).
  assert.equal(normalizeSubmissionSource('box-composer'), 'box-composer');
  assert.equal(normalizeSubmissionSource('UNTRUSTED-' + 'x'.repeat(500)), 'unknown');
});

test('endpoint evidence is the only state mapped to sent', () => {
  assert.equal(publicSubmissionStatus('received').status, 'accepted');
  assert.equal(publicSubmissionStatus('typed_to_pty').status, 'accepted');
  assert.equal(publicSubmissionStatus('observing').status, 'accepted');
  assert.deepEqual(publicSubmissionStatus('durable_user_message_seen'), {
    status: 'sent', signal: 'durable_row', reason: '', message: '', source: '', retryable: false,
    recoveryAction: 'none',
  });
  assert.equal(publicSubmissionStatus('response_started').signal, 'busy_status');
  assert.equal(publicSubmissionStatus('accepted_by_terminal').signal, 'marker');
});

test('unknown remote statuses become an actionable terminal verdict', () => {
  assert.deepEqual(publicSubmissionStatus('typoed_status'), {
    status: 'needs_attention', signal: '', reason: 'unknown_status', message: '', source: '', retryable: false,
    recoveryAction: 'none',
  });

  // A blocker that says "send this again once the agent frees up" must survive
  // the projection — every status frame carries the same verdict so arrival
  // order cannot decide whether the client offers Retry.
  assert.equal(publicSubmissionStatus('blocked', { retryable: true }).retryable, true);
  assert.equal(publicSubmissionStatus('blocked', { retryable: 'yes' }).retryable, false);
});

// The additive recovery verdict is a closed
// vocabulary with exactly one legacy bridge -- `retryable: true` has always meant
// "the same text can succeed once the condition clears" and keeps meaning that.
// Nothing invents an action from a code, a message, or an unknown string.
test('recovery actions stay inside the closed vocabulary and bridge the legacy retryable verdict', () => {
  for (const action of ['retry', 'resend', 'review', 'none']) {
    assert.equal(normalizeRecoveryAction(action, false), action);
    assert.equal(publicSubmissionStatus('blocked', { recoveryAction: action }).recoveryAction, action);
  }
  assert.equal(normalizeRecoveryAction(undefined, true), 'retry');
  assert.equal(normalizeRecoveryAction('', true), 'retry');
  assert.equal(normalizeRecoveryAction('REQUEST', true), 'retry', 'an unknown string falls back to the legacy verdict');
  assert.equal(normalizeRecoveryAction('resend-as-new-id', false), 'none');
  assert.equal(normalizeRecoveryAction(42, false), 'none');
  assert.equal(normalizeRecoveryAction({ action: 'resend' }, false), 'none');
  assert.equal(normalizeRecoveryAction('review', undefined), 'review');
  assert.equal(publicSubmissionStatus('blocked', { retryable: true }).recoveryAction, 'retry');
  assert.equal(publicSubmissionStatus('blocked', { retryable: true, recoveryAction: 'resend' }).recoveryAction,
    'resend', 'an explicit action wins over the legacy fallback');
  assert.equal(publicSubmissionStatus('accepted_by_terminal').recoveryAction, 'none');
  assert.equal(publicSubmissionStatus('needs_attention', { recoveryAction: ' review ' }).recoveryAction, 'review');
});

test('terminal submission status maps to honest runtime envelope results', () => {
  assert.equal(runtimeResultForSubmissionStatus('accepted'), '');
  assert.equal(runtimeResultForSubmissionStatus('sent'), 'delivered');
  assert.equal(runtimeResultForSubmissionStatus('needs_attention'), 'deferred');
  assert.equal(runtimeResultForSubmissionStatus('blocked'), 'rejected');
  assert.equal(runtimeResultForSubmissionStatus('failed'), 'rejected');
});

test('unconfirmed submission result is blocked, non-retryable, and fresh per call', () => {
  const first = unconfirmedRecordResult();
  const second = unconfirmedRecordResult();
  assert.deepEqual(first, {
    ok: false,
    status: 'blocked',
    code: 'submission_record_unconfirmed',
    retryable: false,
    message: 'CTM could not confirm a durable submission record. Terminal input was not started.',
  });
  assert.notStrictEqual(first, second);
});

test('record confirmation requires exact id and a conflict-free canonical payload', () => {
  const expected = { messageId: 'message-1', sessionId: 'session-1', messageType: 'web.submit_prompt', text: 'hello' };
  const row = { message_id: expected.messageId, session_id: expected.sessionId, message_type: expected.messageType };
  const noConflict = () => '';
  assert.equal(isConfirmedSubmissionRecord(row, expected, noConflict), true);
  assert.equal(isConfirmedSubmissionRecord(null, expected, noConflict), false);
  assert.equal(isConfirmedSubmissionRecord({ ...row, message_id: 'other' }, expected, noConflict), false);
  assert.equal(isConfirmedSubmissionRecord(row, expected, () => 'payload_mismatch'), false);
  assert.equal(isConfirmedSubmissionRecord(row, expected, null), false);
});

test('remote terminal target binds session, PTY object, and process generation for its lifetime', () => {
  const session = { id: 'same-sid', ptyProcess: {}, _launchPlanGeneration: 3 };
  const sessions = new Map([['same-sid', session]]);
  const target = captureRemoteTerminalTarget(
    'same-sid', session, id => sessions.get(id), value => value._launchPlanGeneration,
  );
  assert.equal(target.isCurrent(), true);
  sessions.set('same-sid', { id: 'same-sid', ptyProcess: {}, _launchPlanGeneration: 3 });
  assert.equal(target.isCurrent(), false, 'same id does not make a replacement session the original target');
  sessions.set('same-sid', session);
  assert.equal(target.isCurrent(), false, 'observing replacement permanently retires the captured target');
  session.ptyProcess = {};
  assert.equal(target.isCurrent(), false, 'the same session object with a replacement PTY is stale');
  session.ptyProcess = target.ptyProcess;
  session._launchPlanGeneration += 1;
  assert.equal(target.isCurrent(), false, 'a changed launch generation is stale');
  session._launchPlanGeneration -= 1;
  sessions.delete('same-sid');
  assert.equal(target.isCurrent(), false, 'a removed session is stale');
});

test('an old remote terminal attempt cannot release a newer attempt on the same session object', () => {
  const session = { _remoteTerminalSubmissionInFlight: false };
  const first = acquireRemoteTerminalAttempt(session);
  const second = acquireRemoteTerminalAttempt(session);
  assert.equal(first.release(), false);
  assert.equal(session._remoteTerminalSubmissionInFlight, true);
  assert.equal(second.release(), true);
  assert.equal(session._remoteTerminalSubmissionInFlight, false);
});

test('Root submission resolution rejects an explicit malformed permit before legacy target capture', () => {
  const gateway = createRootTerminalInputGateway({ getSession: () => ({ id: 'sid' }) });
  let captured = false;
  const denied = gateway.resolveSubmission('sid', {
    rootDeliveryPermit: JSON.parse('{"spoof":true}'),
  }, () => { captured = true; return {}; });
  assert.equal(denied.ok, false);
  assert.equal(captured, false);
  const legacy = gateway.resolveSubmission('sid', {}, () => ({ legacy: true }));
  assert.equal(legacy.ok, true);
  assert.equal(legacy.canonical, false);
  assert.equal(legacy.target.legacy, true);
});

test('Root gateway binds sender aliases and raw facts to a real pending driver write handle', async () => {
  const db = new Database(':memory:');
  remoteRelayStore.ensureRemoteRelaySchema(db);
  const versionStore = pragmaVersionStore();
  createMigrationRunner({ name: 'gateway-test', migrations: { 47: {
    label: 'remote-command-receipts', ownTransaction: true,
    up: () => migrateToV47({ getDb: () => db, setSchemaVersion: (version) => versionStore.set(db, version), log: { warn() {}, error() {}, log() {} } }),
  } }, baseline() {}, versionStore, log: { warn() {}, error() {}, log() {} } }).apply(db, { isFresh: false });
  const sessionId = 'gateway-session';
  const session = { id: sessionId, type: 'claude', agentSessionId: 'gateway-agent', ptyProcess: { write() {} } };
  const sessions = new Map([[sessionId, session]]);
  const target = captureRemoteTerminalTarget(sessionId, session, sessions, () => 1);
  const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'remote-sessions.js'))); // shard S1
  const rawWrapperSource = extractFunctionSource(serverSource, '_serverRawTerminalInputDecision', { kind: 'function' }).text;
  const senderSource = extractFunctionSource(serverSource, '_sendRemoteTerminalSubmission', { kind: 'function' }).text;
  assert.match(senderSource, /const messageId = resolved\.messageId/);
  assert.match(senderSource, /messageType = resolved\.messageType/);
  assert.ok(senderSource.indexOf('resolveSubmission(') < senderSource.indexOf('_runtimeInputBaseForSession('));
  assert.ok(senderSource.indexOf('resolveSubmission(') < senderSource.indexOf('_createRemoteSubmissionRecord('));
  const namespace = { instanceId: 'gateway-instance', namespaceHash: 'f'.repeat(64) };
  const coordinator = createRemoteCommandCoordinator({
    reserve: entry => remoteCommandStore.reserveRemoteCommand(db, entry, 10),
    complete: (entry, result) => remoteCommandStore.completeRemoteCommand(db, entry, result, 11),
    markUnknown: (entry, reason) => remoteCommandStore.markRemoteCommandUnknown(db, entry, reason, 12),
    lookupLegacyPresence: commandId => remoteCommandQueries.hasLegacyRemoteCommandPresence(db, { commandId }),
  });
  const admission = createRootPromptAdmission({
    coordinator,
    freshRootPromptContext: async (_client, expected) => ({ ok: true, namespace: expected || namespace, actualInstanceId: namespace.instanceId }),
    getDb: () => db,
    getInstanceId: () => namespace.instanceId,
    now: () => 30,
    captureTerminalTarget: () => target,
    createSubmissionRecord: async (id, text, options) => remoteRelayStore.upsertRemoteSubmission(db, {
      messageId: options.messageId, sessionId: id, messageType: options.messageType,
      text, source: options.source, status: 'received', createdAt: 20,
      expiresAt: 20 + (24 * 60 * 60 * 1000),
    }, 20),
    recordRuntimeAccepted: async () => ({ accepted: true }),
    readAcceptedMetadata: selector => rootJobQueries.getAcceptedRootJobMetadata(db, selector),
  });
  const gateway = createRootTerminalInputGateway({
    decideRawTerminalInput,
    isSecondaryViewer: () => false,
    sessionOwnerDecision: () => ({ ok: false, error: 'OWNER_MISMATCH' }),
    emitOwnerMismatchDiagnostic: value => diagnostics.push(value),
    isLiveTerminalSession: value => !!value?.ptyProcess,
    getSession: id => sessions.get(id),
    remoteTerminalTarget: require('../lib/remote-terminal-target'),
  });
  const writePayload = '\u001b[200~hello\u001b[201~';
  let resolutions;
  let facts;
  let wrapperDecision;
  let bodyOnlyDecision;
  let invalidOptionDecision;
  const diagnostics = [];
  let senderDenials = [];
  let senderErrors = [];
  const senderEffects = {
    runtimeBase: 0, record: 0, status: 0, nudge: 0, handleInput: 0, targetCapture: 0,
  };
  let writeHandle;
  const runtime = createRootDeliveryRuntime({
    coordinator,
    readLatestDelivery: selector => rootJobQueries.getLatestRootJobDeliveryReceipt(db, selector),
    readJobText: (selector, expectedTextBytes) => {
      const proof = rootJobQueries.getAcceptedRootJobText(db, { ...selector, expectedTextBytes });
      return proof && { __resultBuffer: proof.buffer, __resultMetadata: proof.metadata };
    },
    preflight: () => null,
    buildWritePayload: () => writePayload,
    deliverTerminal: async ({ permit, sessionId: deliveredSessionId, submissionId, source }) => {
      const validOptions = {
        rootDeliveryPermit: permit,
        message: { id: submissionId, type: ROOT_PROMPT_ACTION },
        messageId: submissionId,
        messageType: ROOT_PROMPT_ACTION,
        source,
        runtimeInputPreRecorded: true,
        remoteSubmissionPreRecorded: true,
      };
      const captureLegacyTarget = () => { throw new Error('canonical resolution must use the recorded target'); };
      resolutions = [
        gateway.resolveSubmission(deliveredSessionId, validOptions, captureLegacyTarget),
        gateway.resolveSubmission(deliveredSessionId, {
          rootDeliveryPermit: permit, messageId: submissionId, messageType: ROOT_PROMPT_ACTION,
          source, runtimeInputPreRecorded: true, remoteSubmissionPreRecorded: true,
        }, captureLegacyTarget),
        ...[
          { ...validOptions, messageId: 'shadowed-id' },
          { ...validOptions, message_id: 'shadowed-id' },
          { ...validOptions, message: { ...validOptions.message, id: 'shadowed-id' } },
          { ...validOptions, messageType: 'session.send_message' },
          { ...validOptions, message_type: 'session.send_message' },
          { ...validOptions, message: { ...validOptions.message, type: 'session.send_message' } },
          { ...validOptions, source: ' review ' },
        ].map(options => gateway.resolveSubmission(deliveredSessionId, options, captureLegacyTarget)),
      ];
      const remoteTargetDeps = {
        captureRemoteTerminalTarget(...args) {
          senderEffects.targetCapture += 1;
          return captureRemoteTerminalTarget(...args);
        },
        terminalTargetReplacedResult: (...args) => require('../lib/remote-terminal-target').terminalTargetReplacedResult(...args),
      };
      const actualSender = new Function(
        'rootTerminalInputGateway', 'remoteTerminalTarget', 'sessions', '_terminalProcessGeneration',
        '_runtimeInputBaseForSession', '_createRemoteSubmissionRecord', '_storeRemoteSubmissionStatus',
        '_markQueueAutosendDirty', 'handleInput', '_ownerRecovery',
        // The moved body reads its server.js deps as `_deps.<name>`
        `const _deps = { rootTerminalInputGateway, remoteTerminalTarget, sessions, _terminalProcessGeneration, _runtimeInputBaseForSession, _createRemoteSubmissionRecord, _storeRemoteSubmissionStatus, _markQueueAutosendDirty, handleInput, _ownerRecovery };\n${senderSource}\nreturn _sendRemoteTerminalSubmission;`,
      )(
        gateway,
        remoteTargetDeps,
        sessions,
        () => 1,
        () => { senderEffects.runtimeBase += 1; throw new Error('sender passed permit resolution'); },
        async () => { senderEffects.record += 1; },
        () => { senderEffects.status += 1; },
        () => { senderEffects.nudge += 1; },
        async () => { senderEffects.handleInput += 1; },
        { assertAdmission() {} },
      );
      const conflictingOptions = [
        { ...validOptions, messageId: 'shadowed-id' },
        { ...validOptions, message_id: 'shadowed-id' },
        { ...validOptions, message: { ...validOptions.message, id: 'shadowed-id' } },
        { ...validOptions, messageType: 'session.send_message' },
        { ...validOptions, message_type: 'session.send_message' },
        { ...validOptions, message: { ...validOptions.message, type: 'session.send_message' } },
        { ...validOptions, source: ' review ' },
      ];
      senderDenials = [];
      senderErrors = [];
      for (const options of conflictingOptions) {
        try {
          senderDenials.push(await actualSender({}, deliveredSessionId, 'hello', options));
        } catch (error) {
          senderErrors.push(error);
        }
      }
      writeHandle = beginRootDeliveryWrite(permit, writePayload);
      facts = gateway.serverRawTerminalInputFacts(session, null,
        { authenticatedRemote: true, rootWritePermit: writeHandle },
        { id: deliveredSessionId, data: writePayload, body: { rootWritePermit: {} } });
      const mainDecision = new Function('decideRawTerminalInput', 'rootTerminalInputGateway',
        `${rawWrapperSource}\nreturn _serverRawTerminalInputDecision;`)(decideRawTerminalInput, gateway);
      wrapperDecision = mainDecision(session, null, { rootWritePermit: writeHandle },
        { id: deliveredSessionId, data: writePayload, body: { rootWritePermit: {} } });
      bodyOnlyDecision = mainDecision(session, null, {},
        { id: deliveredSessionId, data: writePayload, body: { rootWritePermit: writeHandle } });
      invalidOptionDecision = mainDecision(session, null,
        { authenticatedRemote: true, rootWritePermit: undefined },
        { id: deliveredSessionId, data: writePayload });
      finishRootDeliveryWrite(writeHandle, false);
      return { ok: true };
    },
  });
  try {
    const submitted = await admission.submit({}, sessionId, 'hello', {
      clientMessageId: 'gateway-parent', source: 'http', attachments: [],
    });
    assert.ok(submitted.admission);
    const driven = await runtime.drive(submitted.admission);
    assert.equal(driven.ok, true);
    assert.equal(resolutions[0].ok, true);
    assert.equal(resolutions[0].canonical, true);
    assert.equal(resolutions[0].messageId, resolutions[0].permit.parentReceiptId);
    assert.equal(resolutions[0].messageType, ROOT_PROMPT_ACTION);
    assert.strictEqual(resolutions[0].target, target);
    assert.ok(resolutions[1].ok, 'top-level canonical aliases work without options.message');
    assert.ok(resolutions.slice(2).every(result => result.ok === false), 'conflicting aliases deny');
    assert.deepEqual(senderErrors, [], 'sender denials return before any production catch boundary');
    assert.equal(senderDenials.length, 7);
    assert.ok(senderDenials.every(result => result?.error === 'root_permit_invalid' && result.retryable === false));
    assert.deepEqual(senderEffects, {
      runtimeBase: 0, record: 0, status: 0, nudge: 0, handleInput: 0, targetCapture: 0,
    });
    assert.deepEqual(facts, {
      socketOpen: true, helloAccepted: true, routeAttached: true, ptyAlive: true, readOnly: false,
    });
    assert.deepEqual(wrapperDecision, { allowed: true, reason: null });
    assert.deepEqual(bodyOnlyDecision, { allowed: false, reason: 'transport-unavailable' });
    assert.deepEqual(invalidOptionDecision, { allowed: false, reason: 'transport-unavailable' });
    assert.equal(diagnostics.length, 2, 'both facts inspection and the real wrapper report mismatch without gating the write');
  } finally { db.close(); }
});

test('remote terminal target propagates only an out-of-band Root write permit option', async () => {
  const permit = Object.freeze({});
  const received = [];
  const invoke = options => writeRemoteTerminalInput({
    handleInput: async (...args) => { received.push(args); return {}; },
    request: null,
    message: { id: 'sid', data: 'bytes' },
    isTerminalTargetCurrent: () => true,
    isTerminalAttemptCurrent: () => true,
    ...options,
  });
  assert.deepEqual(await invoke({ rootWritePermit: permit }), { ok: true });
  assert.equal(received[0][0], null);
  assert.equal(received[0][2].rootWritePermit, permit);
  assert.equal(Object.hasOwn(received[0][2], 'body'), false);
  assert.deepEqual(await invoke({}), { ok: true });
  assert.equal(Object.hasOwn(received[1][2], 'rootWritePermit'), false);
});

test('submission counters stay partitioned by source', () => {
  const counters = createSubmissionCounters();
  counters.increment('prompts-tab', 'accepted');
  counters.increment('prompts-tab', 'sent');
  counters.increment('review', 'blocked');
  counters.increment('arbitrary-source', 'failed');
  assert.deepEqual(counters.snapshot(), {
    'prompts-tab': { accepted: 1, sent: 1, needs_attention: 0, blocked: 0, failed: 0 },
    review: { accepted: 0, sent: 0, needs_attention: 0, blocked: 1, failed: 0 },
    unknown: { accepted: 0, sent: 0, needs_attention: 0, blocked: 0, failed: 1 },
  });
});

test('root prompt capture preserves the full one MiB validated prompt and emits a bounded descriptor', () => {
  const text = ` ${'x'.repeat(1024 * 1024 - 1)}`;
  assert.equal(validateSubmission(text).ok, true);
  assert.throws(() => remoteCommandPayloadHash({ text }), { code: 'CTM_REMOTE_COMMAND_INVALID' });
  const handle = captureRootPromptIntent({ sessionId: ' session-1 ', text, attachments: [], source: ' HTTP ' });
  const captured = getCapturedRootPromptIntent(handle);
  assert.equal(captured.text, text);
  assert.equal(captured.textBytes, Buffer.byteLength(text));
  assert.equal(captured.sessionId, 'session-1');
  assert.equal(captured.source, 'http');
  assert.deepEqual(handle.body, {
    session_id: 'session-1',
    intent_version: 1,
    intent_hash: handle.body.intent_hash,
  });
  assert.match(handle.body.intent_hash, /^[a-f0-9]{64}$/u);
  assert.doesNotThrow(() => remoteCommandPayloadHash(handle.body));
  assert.equal(remoteCommandPayloadHash(handle.body),
    remoteCommandPayloadHash(JSON.parse(JSON.stringify(handle.body))));
  assert.ok(Object.isFrozen(handle));
  assert.ok(Object.isFrozen(handle.body));
});

test('root prompt fingerprints cover text tails beyond canonical desktop body limits', () => {
  const prefix = 'x'.repeat(300 * 1024);
  const one = captureRootPromptIntent({ sessionId: 's', text: `${prefix}a` });
  const two = captureRootPromptIntent({ sessionId: 's', text: `${prefix}b` });
  assert.notEqual(one.body.intent_hash, two.body.intent_hash);
});

test('root prompt fingerprints cover large attachments without applying desktop payload caps', () => {
  const attachment = { content: 'a'.repeat(300 * 1024) };
  const one = captureRootPromptIntent({ sessionId: 's', text: 'prompt', attachments: [attachment] });
  const two = captureRootPromptIntent({ sessionId: 's', text: 'prompt', attachments: [{ content: `${attachment.content}b` }] });
  assert.notEqual(one.body.intent_hash, two.body.intent_hash);
  assert.equal(getCapturedRootPromptIntent(one).attachments[0].content, attachment.content);
});

test('root prompt fingerprints sort object keys but preserve array order and values', () => {
  const one = captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: [{ z: 1, a: { y: true, x: null } }] });
  const reordered = captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: [{ a: { x: null, y: true }, z: 1 }] });
  const arrayReordered = captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: [{ a: { x: null, y: true }, z: 1 }, 2] });
  assert.equal(one.body.intent_hash, reordered.body.intent_hash);
  assert.notEqual(one.body.intent_hash, arrayReordered.body.intent_hash);
  assert.notEqual(one.body.intent_hash,
    captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: [{ a: { x: null, y: false }, z: 1 }] }).body.intent_hash);
});

test('root prompt capture normalizes CRLF and source using current submission rules', () => {
  const handle = captureRootPromptIntent({ sessionId: ' s ', text: 'one\r\ntwo\rthree', source: 'PROMPTS-TAB', attachments: 'ignored' });
  assert.deepEqual(getCapturedRootPromptIntent(handle), {
    sessionId: 's', text: 'one\ntwo\nthree', attachments: [], source: 'prompts-tab', textBytes: 13,
  });
});

test('root prompt capture preserves legacy JSON coercions for session, text, and source', () => {
  const cases = [
    { sessionId: [' session-array '], text: ['hello'], source: ['http'] },
    { sessionId: { id: 1 }, text: {}, source: { name: 'http' } },
    { sessionId: 42, text: true, source: ' PROMPTS-TAB ' },
  ];
  for (const input of cases) {
    const expectedSessionId = String(input.sessionId || '').trim();
    const expectedText = validateSubmission(input.text).data;
    const expectedSource = normalizeSubmissionSource(input.source);
    const captured = getCapturedRootPromptIntent(captureRootPromptIntent(input));
    assert.equal(captured.sessionId, expectedSessionId);
    assert.equal(captured.text, expectedText);
    assert.equal(captured.source, expectedSource);
  }

  let getterCalled = false;
  const accessorText = {};
  Object.defineProperty(accessorText, 'value', {
    enumerable: true,
    get() { getterCalled = true; return 'unsafe'; },
  });
  assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: accessorText }),
    { code: 'root_prompt_intent_invalid' });
  let proxyTrapCalled = false;
  const proxySource = new Proxy(['http'], {
    ownKeys() { proxyTrapCalled = true; return ['0', 'length']; },
  });
  assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: 'p', source: proxySource }),
    { code: 'root_prompt_intent_invalid' });
  assert.equal(getterCalled, false);
  assert.equal(proxyTrapCalled, false);
  for (const unsafe of [new Date(), () => 'not JSON']) {
    assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: unsafe }),
      { code: 'root_prompt_intent_invalid' });
  }
});

test('root prompt capture preserves legacy Infinity scalar coercion from parsed JSON', () => {
  const parsedNumber = JSON.parse('1e400');
  assert.equal(parsedNumber, Number.POSITIVE_INFINITY);
  const expectedSessionId = String(parsedNumber || '').trim();
  const expectedText = validateSubmission(parsedNumber).data;
  const expectedSource = normalizeSubmissionSource(parsedNumber);
  const captured = getCapturedRootPromptIntent(captureRootPromptIntent({
    sessionId: parsedNumber,
    text: parsedNumber,
    source: parsedNumber,
  }));
  assert.equal(captured.sessionId, expectedSessionId);
  assert.equal(captured.text, expectedText);
  assert.equal(captured.source, expectedSource);
  assert.equal(captured.text, 'Infinity');
});

test('root prompt capture preserves legacy coercion of parsed arrays and objects containing overflow numbers', () => {
  const cases = [
    JSON.parse('[1e400]'),
    JSON.parse('{"n":1e400}'),
  ];
  for (const value of cases) {
    const expectedSessionId = String(value || '').trim();
    const expectedText = validateSubmission(value).data;
    const expectedSource = normalizeSubmissionSource(value);
    const captured = getCapturedRootPromptIntent(captureRootPromptIntent({
      sessionId: value,
      text: value,
      source: value,
    }));
    assert.equal(captured.sessionId, expectedSessionId);
    assert.equal(captured.text, expectedText);
    assert.equal(captured.source, expectedSource);
  }
});

test('root prompt attachment cloning rejects repeated identities even when they are not cyclic', () => {
  const repeated = { leaf: 'same node' };
  const sharedDag = [{ left: repeated, right: repeated }];
  assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: sharedDag }),
    { code: 'root_prompt_intent_invalid' });
});

test('root prompt capture accepts only ordinary dense arrays and never runs array accessors or proxy traps', () => {
  class ArraySubclass extends Array {}
  const subclass = new ArraySubclass('value');
  const customPrototype = ['value'];
  Object.setPrototypeOf(customPrototype, Object.create(Array.prototype));
  const extraKey = ['value'];
  extraKey.extra = true;
  let accessorCalled = false;
  const accessor = ['value'];
  Object.defineProperty(accessor, '0', { enumerable: true, configurable: true, get() { accessorCalled = true; return 'value'; } });
  let proxyTrapCalled = false;
  const proxied = new Proxy(['value'], {
    ownKeys() { proxyTrapCalled = true; return ['0', 'length']; },
    getOwnPropertyDescriptor() { proxyTrapCalled = true; return undefined; },
  });
  for (const invalidArray of [subclass, customPrototype, extraKey, accessor, proxied]) {
    assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: [invalidArray] }),
      { code: 'root_prompt_intent_invalid' });
  }
  assert.equal(accessorCalled, false);
  assert.equal(proxyTrapCalled, false);
  const ordinary = ['value', { count: 2 }];
  assert.deepEqual(getCapturedRootPromptIntent(captureRootPromptIntent({
    sessionId: 's', text: 'p', attachments: ordinary,
  })).attachments, ordinary);
});

test('root prompt fingerprint matches the fixed canonical v1 preimage', () => {
  const expectedCanonical = '[1,"s","http","p",[{"a":1,"b":2}]]';
  const expectedDigest = crypto.createHash('sha256')
    .update('ctm-root-prompt-intent\u0000v1\u0000', 'utf8')
    .update(expectedCanonical, 'utf8')
    .digest('hex');
  const handle = captureRootPromptIntent({ sessionId: 's', text: 'p', source: 'http', attachments: [{ b: 2, a: 1 }] });
  assert.equal(handle.body.intent_hash, expectedDigest);
});

test('root prompt capture fingerprints wide ordinary attachment arrays', () => {
  const attachments = Array.from({ length: 2048 }, (_, index) => index);
  const canonical = JSON.stringify([1, 's', 'unknown', 'p', attachments]);
  const expectedDigest = crypto.createHash('sha256')
    .update('ctm-root-prompt-intent\u0000v1\u0000', 'utf8')
    .update(canonical, 'utf8')
    .digest('hex');
  const captured = getCapturedRootPromptIntent(captureRootPromptIntent({ sessionId: 's', text: 'p', attachments }));
  assert.equal(captured.attachments.length, 2048);
  assert.equal(captureRootPromptIntent({ sessionId: 's', text: 'p', attachments }).body.intent_hash, expectedDigest);
});

test('root prompt capture preserves configured two MiB text limit and static validation errors', () => {
  const text = 'x'.repeat(2 * 1024 * 1024);
  const handle = captureRootPromptIntent({ sessionId: 's', text }, { maxPromptBytes: 2 * 1024 * 1024 });
  assert.equal(getCapturedRootPromptIntent(handle).text, text);
  const oversized = `${'x'.repeat(1024)} private prompt that exceeds its configured limit`;
  assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: oversized }, { maxPromptBytes: 1024 }), (error) => {
    assert.equal(error.code, 'prompt_too_large');
    assert.equal(error.message.includes(oversized), false);
    return true;
  });
  assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: '   ' }), { code: 'message_required' });
});

test('root prompt capture distinguishes escaped lone surrogates from replacement characters', () => {
  const lone = captureRootPromptIntent({ sessionId: 's', text: '\ud800' });
  const replacement = captureRootPromptIntent({ sessionId: 's', text: '\ufffd' });
  assert.notEqual(lone.body.intent_hash, replacement.body.intent_hash);
  assert.equal(getCapturedRootPromptIntent(lone).text, '\ud800');
  const astral = getCapturedRootPromptIntent(captureRootPromptIntent({
    sessionId: 's', text: '🌌', attachments: [{ text: '🧪' }],
  }));
  assert.equal(JSON.parse(JSON.stringify(astral)).text, '🌌');
});

test('root prompt capture clones and freezes caller attachments before exposing the intent', () => {
  const attachments = [{ nested: [{ value: 'before' }] }];
  const handle = captureRootPromptIntent({ sessionId: 's', text: 'p', attachments });
  const hash = handle.body.intent_hash;
  attachments[0].nested[0].value = 'after';
  attachments.push({ later: true });
  const captured = getCapturedRootPromptIntent(handle);
  assert.equal(captured.attachments[0].nested[0].value, 'before');
  assert.equal(captured.attachments.length, 1);
  assert.equal(handle.body.intent_hash, hash);
  assert.ok(Object.isFrozen(captured));
  assert.ok(Object.isFrozen(captured.attachments[0].nested[0]));
});

test('serialized, copied, and caller-forged capture handles cannot recover captured intent', () => {
  const handle = captureRootPromptIntent({ sessionId: 's', text: 'secret text', attachments: [{ secret: true }] });
  assert.deepEqual(Object.keys(handle), ['body']);
  assert.deepEqual(Object.keys(handle.body).sort(), ['intent_hash', 'intent_version', 'session_id']);
  assert.equal(getCapturedRootPromptIntent(JSON.parse(JSON.stringify(handle))), null);
  assert.equal(getCapturedRootPromptIntent({ ...handle }), null);
  assert.equal(getCapturedRootPromptIntent({ body: handle.body, text: 'forged', auth: true }), null);
  const forged = captureRootPromptIntent({
    sessionId: 's', text: 'caller', hash: handle.body.intent_hash, namespace: 'n', auth: true,
    descriptor: handle.body,
  });
  assert.notEqual(forged.body.intent_hash, handle.body.intent_hash);
});

test('root prompt capture rejects getters without invoking them and rejects unsafe JSON shapes', () => {
  let getterCalled = false;
  const accessor = {};
  Object.defineProperty(accessor, 'secret', { enumerable: true, get() { getterCalled = true; return 'x'; } });
  for (const attachment of [accessor, { bad: undefined }, { bad: Number.POSITIVE_INFINITY }, { bad: Symbol('x') }, { bad() {} }, new Date()]) {
    const attachments = [attachment];
    assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: 'p', attachments }),
      { code: 'root_prompt_intent_invalid' });
  }
  assert.equal(getterCalled, false);
  const inputAccessor = {};
  Object.defineProperty(inputAccessor, 'text', { enumerable: true, get() { getterCalled = true; return 'x'; } });
  assert.throws(() => captureRootPromptIntent(inputAccessor), { code: 'root_prompt_intent_invalid' });
  assert.equal(getterCalled, false);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: [cyclic] }),
    { code: 'root_prompt_intent_invalid' });
  const sparse = [];
  sparse[1] = 'hole';
  assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: [sparse] }),
    { code: 'root_prompt_intent_invalid' });
  const symbolKey = { [Symbol('x')]: true };
  assert.throws(() => captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: [symbolKey] }),
    { code: 'root_prompt_intent_invalid' });
});

test('root prompt capture preserves dangerous own property names without prototype pollution', () => {
  const attachment = {};
  Object.defineProperty(attachment, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true, writable: true });
  Object.defineProperty(attachment, 'constructor', { value: 'safe-own-key', enumerable: true, configurable: true, writable: true });
  const captured = getCapturedRootPromptIntent(captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: [attachment] }));
  const copy = captured.attachments[0];
  assert.equal(Object.getPrototypeOf(copy), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(copy, '__proto__'), true);
  assert.deepEqual(copy.__proto__, { polluted: true });
  assert.equal(copy.constructor, 'safe-own-key');
  assert.equal({}.polluted, undefined);
});

test('root prompt capture handles legitimate JSON deeper than the desktop payload depth bound', () => {
  const deep = {};
  let cursor = deep;
  for (let index = 0; index < 100; index += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  cursor.value = 'bottom';
  const captured = getCapturedRootPromptIntent(captureRootPromptIntent({ sessionId: 's', text: 'p', attachments: [deep] }));
  let result = captured.attachments[0];
  for (let index = 0; index < 100; index += 1) result = result.next;
  assert.equal(result.value, 'bottom');
});

test('root prompt fingerprint changes for every normalized intent field', () => {
  const base = { sessionId: 's', text: 'p', source: 'http', attachments: [{ value: 1 }] };
  const digest = captureRootPromptIntent(base).body.intent_hash;
  for (const change of [
    { sessionId: 'other' }, { text: 'other' }, { source: 'review' }, { attachments: [{ value: 2 }] },
  ]) {
    assert.notEqual(captureRootPromptIntent({ ...base, ...change }).body.intent_hash, digest);
  }
});
