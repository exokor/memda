'use strict';
// Two truths a blocked prompt submission owes the user.
//
// 1. WHAT CTM DID. The busy/not-ready blockers must not claim the reply was
//    queued instead of typing into a busy terminal: the row lands 'blocked' with
//    attempts=0, no retry ever runs, and the queue item is marked permanently
//    'failed'. The same message is served to every surface (phone and desktop
//    queue-panel send). The server states the verdict; each surface describes its
//    own next step (mobile keys its outbox copy off the CODE, not this message).
//
// 2. WHETHER RE-SENDING CAN WORK. `retryable` distinguishes "send this again once
//    the agent frees up" from "you must answer an approval / revive the session"
//    so no surface has to string-match codes to decide.
//
// 3. GET /api/remote/submissions must read off-thread. It runs inside the request
//    zone, where a synchronous main-DB read is forbidden, so the direct store call
//    answers "Main DB all is forbidden in request zone" for every request — the
//    submission lifecycle would be unreadable from the API exactly when it is needed.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const ROOT = path.join(__dirname, '..');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'api', 'remote-sessions.js')));
function loadActualWsAuthRevalidator(readDeviceToken, onClose = () => {}) {
  const revalidatorSource = extractFunctionSource(server, '_revalidateWsAuth', { kind: 'function' }).text;
  const context = {
    Date, Number, Promise, Set,
    WS_AUTH_REVALIDATE_INTERVAL_MS: 30_000,
    _readMobileAuthStore: readDeviceToken,
    mobileAuthStore: require('../lib/mobile-auth-store'),
    wsDeviceCredentialProof: require('../lib/ws-device-credential-proof'),
    _staticInputLaneResult: value => value,
    _closeWsAuthRevalidationFailure: (...args) => onClose(...args),
  };
  context._deps = context; // shard S1: moved bodies read their server.js deps as `_deps.<name>`
  vm.createContext(context);
  vm.runInContext(`${revalidatorSource}\nthis.revalidate = _revalidateWsAuth;`, context);
  return context.revalidate;
}
test('actual WS device revalidation transfers the original opaque credential proof to its refreshed clone', async () => {
  const credentialProof = require('../lib/ws-device-credential-proof');
  const auth = { authenticated: true, isLoopback: false, source: 'device-token', transport: 'remote',
    deviceId: 'ws-proof-device', scopes: new Set(['read']) };
  const captured = credentialProof.captureDeviceCredentialProof(auth, {
    token: 'opaque-device-credential', stepUpToken: 'opaque-step-up-cookie',
  });
  assert.ok(captured, 'the test begins with proof captured from the real request credential seam');
  const ws = { auth, readyState: 1, _lastAuthRevalidatedAt: 0,
    close() { assert.fail('valid credential refresh must not close'); } };
  const revalidate = loadActualWsAuthRevalidator(async () => ({
    scopes: ['read', 'respond'], expires_at: Date.now() + 60_000,
  }));

  assert.equal(await revalidate(ws, 'client-info'), true);
  assert.notEqual(ws.auth, auth, 'the actual auth refresh replaces the auth object');
  assert.deepEqual(credentialProof.getDeviceCredentialProof(ws.auth), captured,
    'only the opaque proof transferred from the original request survives object replacement');
});
test('held WS device revalidation cannot overwrite a replacement auth object or its proof', async () => {
  const credentialProof = require('../lib/ws-device-credential-proof');
  const authA = { authenticated: true, isLoopback: false, source: 'device-token', transport: 'remote',
    deviceId: 'ws-proof-device-a', scopes: new Set(['read']) };
  const authB = { authenticated: true, isLoopback: false, source: 'device-token', transport: 'remote',
    deviceId: 'ws-proof-device-b', scopes: new Set(['read', 'respond']) };
  credentialProof.captureDeviceCredentialProof(authA, { token: 'credential-a' });
  const proofB = credentialProof.captureDeviceCredentialProof(authB, { token: 'credential-b' });
  let releaseDeviceRead;
  const heldRead = new Promise(resolve => { releaseDeviceRead = resolve; });
  let closed = 0;
  const ws = { auth: authA, readyState: 1, _lastAuthRevalidatedAt: 0, close() { closed += 1; } };
  const revalidate = loadActualWsAuthRevalidator(async () => heldRead);
  const pending = revalidate(ws, 'client-info');
  ws.auth = authB;
  releaseDeviceRead({ scopes: ['read'], expires_at: Date.now() + 60_000 });

  assert.equal(await pending, false, 'the stale A continuation cannot publish refreshed authority');
  assert.strictEqual(ws.auth, authB, 'the newer B auth reference remains untouched');
  assert.deepEqual(credentialProof.getDeviceCredentialProof(ws.auth), proofB,
    'the newer B request proof remains attached to its actual auth object');
  assert.equal(closed, 0, 'a stale A lookup must not close the live B socket');
});
test('remote terminal input waits for its matching record before acceptance or any terminal effect', async () => {
  const { text: fnSource } = extractFunctionSource(server, '_sendRemoteTerminalSubmission', { kind: 'function' });
  const contract = require('../lib/prompt-submission-contract');
  const targetHelper = require('../lib/remote-terminal-target');
  const store = require('../lib/remote-relay-store');
  const sessionId = 'record-before-terminal-session';
  const messageId = 'record-before-terminal-message';
  const text = 'record before terminal';
  const valid = {
    message_id: messageId,
    session_id: sessionId,
    message_type: 'session.send_message',
    text_hash: store.submissionTextHash(text),
  };
  const invalidRows = [
    null,
    { ...valid, message_id: 'wrong-message' },
    { ...valid, session_id: 'wrong-session' },
    { ...valid, message_type: 'web.submit_prompt' },
    { ...valid, text_hash: '0'.repeat(64) },
  ];

  async function run({ row, create, message = messageId, remoteSubmissionPreRecorded = false } = {}) {
    const session = { type: 'terminal', ptyProcess: { write() {} }, _terminalProcessGeneration: 1 };
    const sessions = new Map([[sessionId, session]]);
    const events = [];
    const context = {
      _ownerRecovery: { assertAdmission() {} },
      console, Date, String, Promise, sessions,
      promptSubmissionContract: contract,
      remoteTerminalTarget: targetHelper,
      remoteRelayStore: store,
      _terminalProcessGeneration: value => Number(value?._terminalProcessGeneration || 0),
      _runtimeInputBaseForSession: (_sid, _session, input) => input,
      _recordRuntimeInputAcceptedForSession: () => events.push('runtime-accepted'),
      _recordRuntimeInputResultForSession: () => events.push('runtime-result'),
      _runtimeInputFailureResultForError: () => 'rejected',
      _snapshotOutputMarker: () => { events.push('marker'); return ''; },
      _createRemoteSubmissionRecord: async (...args) => {
        events.push('record');
        if (create) return create(...args);
        return row;
      },
      _remoteTerminalSubmissionBlocker: () => { events.push('blocker'); return { error: 'fixture-blocked' }; },
      _remoteTerminalSubmissionText: value => { events.push('text'); return value; },
      _remoteTerminalSubmissionWritePayload: (_session, value) => { events.push('payload'); return value; },
      _getHeadlessViewportRead: async () => { events.push('viewport'); return { ok: true, text: '' }; },
      _providerActivelyGenerating: () => false,
      stripAnsi: value => value,
      handleInput: async (_req, input) => { events.push(`input:${input.data}`); return {}; },
      _waitForTerminalRenderSettle: async () => {},
      _isLiveTerminalSession: () => true,
      _scheduleRemoteSubmissionObservation: () => events.push('observation'),
      REMOTE_TERMINAL_SUBMIT_DELAY_MS: 1,
      REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS: 2,
      REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS: 1,
      _storeRemoteSubmissionStatus: () => events.push('status'),
      _markQueueAutosendDirty: () => events.push('autosend-dirty'),
      // `_sendRemoteTerminalSubmission` reads this dep to answer `server_autosend` for a
      // blocked verdict (real one: server/parts/13-remote-terminal.js `_queueAutosendReasonAllowed`).
      // `fixture-blocked` is not an allowed reason, so this answers false.
      _queueAutosendReasonAllowed: () => false,
      recordSessionDiagnostic: () => events.push('diagnostic'),
      telemetry: { track() {} },
    };
    context._deps = context; // shard S1: moved bodies read their server.js deps as `_deps.<name>`
    vm.createContext(context);
    vm.runInContext(`${fnSource}\nthis.run = _sendRemoteTerminalSubmission;`, context);
    let result;
    try {
      result = await context.run({ ctmAuth: {} }, sessionId, text, {
        messageId: message,
        remoteSubmissionPreRecorded,
      });
    } catch (error) {
      error.events = events;
      throw error;
    }
    return { events, result, session };
  }

  for (const row of invalidRows) {
    const { events, result, session } = await run({ row });
    assert.deepEqual(events, ['record'], 'unconfirmed rows stop immediately after the record attempt');
    assert.equal(session._remoteTerminalSubmissionInFlight, undefined, 'the terminal attempt is never acquired');
    assert.deepEqual(result, {
      ...contract.unconfirmedRecordResult(),
      submission_id: messageId,
      submission_status: 'blocked',
    });
  }

  const thrown = new Error('owner write unavailable');
  const thrownRun = run({ create: async () => { throw thrown; } });
  await assert.rejects(thrownRun, error => {
    assert.equal(error, thrown);
    assert.deepEqual(error.events, ['record'], 'a thrown create preserves rejection with no effects after the attempt');
    return true;
  });

  const confirmed = await run({ row: valid });
  assert.deepEqual(confirmed.events.slice(0, 3), ['record', 'runtime-accepted', 'blocker']);
  assert.equal(confirmed.events.includes('diagnostic'), true, 'the ordinary blocked path runs after confirmation');

  const preRecorded = await run({ remoteSubmissionPreRecorded: true });
  assert.equal(preRecorded.events[0], 'runtime-accepted', 'trusted producer preserves its existing record-before-call contract');
  assert.equal(preRecorded.events.includes('record'), false);

  const legacy = await run({ message: '' });
  assert.equal(legacy.events[0], 'runtime-accepted', 'legacy calls without an id preserve their prior path');
  assert.equal(legacy.events.includes('record'), false);
});
