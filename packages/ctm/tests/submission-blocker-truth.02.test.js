'use strict';
// Two truths a blocked prompt submission owes the user.
//
// 1. WHAT CTM DID. The busy/not-ready blockers claimed "CTM kept this phone reply
//    queued instead of typing into a busy terminal". Nothing was queued: the row
//    lands 'blocked' with attempts=0, no retry ever runs, and on the desktop the
//    queue item was marked permanently 'failed'. "phone" was wrong too — the same
//    string was served to a desktop queue-panel send too. The server states the verdict;
//    each surface describes its own
//    next step (mobile keys its outbox copy off the CODE, not this message).
//
// 2. WHETHER RE-SENDING CAN WORK. `retryable` distinguishes "send this again once
//    the agent frees up" from "you must answer an approval / revive the session"
//    so no surface has to string-match codes to decide.
//
// 3. GET /api/remote/submissions must read off-thread. It runs inside the request
//    zone, where a synchronous main-DB read is forbidden, so the direct store call
//    answered "Main DB all is forbidden in request zone" for every request — the
//    submission lifecycle was unreadable from the API exactly when it was needed.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const ROOT = path.join(__dirname, '..');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'api', 'remote-sessions.js')));
const { createRemoteCommandRuntime } = require('../lib/remote-command-runtime');
const { createRemoteSubmissionStatusWriter } = require('../lib/remote-submission-status');
const rootDeliveryRuntime = require('../lib/root-delivery-runtime');
const instanceIdentityAccess = require('../lib/instance-identity-access');
const remoteRelayStore = require('../lib/remote-relay-store');
const {
  cloneAuthContextForWsTicket,
  parseScopedTokenEnv,
  revalidateResolvedEnvAuth,
  resolveAuthContext,
} = require('../lib/auth-context');
const { deriveRemoteCommandNamespace } = require('../lib/remote-command-context');
const { AUTOMATED_SOURCES } = require('../lib/automated-submission-index');
function genuineEnvTicketAuth(token, label = 'env-display', scopes = ['read']) {
  const previous = process.env.CTM_AUTH_TEST_TOKENS;
  process.env.CTM_AUTH_TEST_TOKENS = JSON.stringify({ [token]: { label, scopes } });
  try {
    return resolveAuthContext({ socket: { remoteAddress: '198.51.100.71' }, headers: {} },
      new URL('https://ctm.example.test/api/auth/me'), {
        isLocalhost: () => false,
        getAuthToken: () => token,
        config: {},
      });
  } finally {
    if (previous === undefined) delete process.env.CTM_AUTH_TEST_TOKENS;
    else process.env.CTM_AUTH_TEST_TOKENS = previous;
  }
}
function broadcastRootStatus(runtime, client, identity, sent, overrides = {}) {
  return runtime.broadcastSubmissionStatus({
    identity,
    sessionId: identity.sessionId,
    status: 'queued_by_agent',
    result: {
      clientMessageId: identity.receiptId,
      inputId: `web:${identity.receiptId}`,
      text: 'root prompt text stays byte equal',
    },
    row: { message_type: 'web.submit_prompt', session_id: identity.sessionId },
    clients: [client],
    send: (_client, encoded) => sent.push(JSON.parse(encoded)),
    redact: payload => payload,
    buildRootPromptStatus: (sessionId, publicId, status, details, row) => ({
      type: 'submit-prompt-status',
      id: sessionId,
      clientMessageId: publicId,
      status,
      details,
      submission: runtime.publicSubmission({ ...row, status, result: details }),
    }),
    ...overrides,
  });
}
function localRootStatusFixture(instanceId = 'root-status-instance') {
  const auth = resolveAuthContext({ socket: { remoteAddress: '127.0.0.1' }, headers: {} },
    new URL('http://localhost/api/auth/me'), {
      isLocalhost: req => req.socket.remoteAddress === '127.0.0.1',
      getAuthToken: () => null,
      config: {},
    });
  const namespace = deriveRemoteCommandNamespace(auth, instanceId);
  const identity = {
    ...namespace,
    instanceId,
    action: 'web.submit_prompt',
    sessionId: 'root-status-session',
    commandId: 'root-status-public-id',
    receiptId: `remote-v2:${'c'.repeat(64)}`,
  };
  return { auth, namespace, identity };
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
// Fresh socket authorization qualification. These cases are intentionally
// appended so the unknown inherited test blocks above remain byte-for-byte intact.
function makeRootAuthDeviceTicket({
  token,
  stepUpToken = '',
  deviceId = 'root-device-1',
  scopes = ['read'],
  cachedStepUpFresh = false,
  captureProof = true,
} = {}) {
  const auth = resolveAuthContext({ socket: { remoteAddress: '198.51.100.74' }, headers: {} },
    new URL('https://ctm.example.test/api/auth/me'), {
      isLocalhost: () => false,
      getAuthToken: () => token,
      config: {},
      resolveDeviceToken: () => ({
        authenticated: true,
        deviceId,
        scopes: new Set(scopes),
        stepUpFresh: cachedStepUpFresh,
        tokenLabel: 'Device auth fixture',
        transport: 'remote',
        source: 'device-token',
        tokenHashPrefix: 'shared-12hex-hint',
      }),
    });
  const proofApi = require('../lib/ws-device-credential-proof');
  if (captureProof) proofApi.captureDeviceCredentialProof(auth, { token, stepUpToken });
  const ticketAuth = { ...auth, scopes: new Set(auth.scopes) };
  if (captureProof) proofApi.transferDeviceCredentialProof(auth, ticketAuth);
  return ticketAuth;
}
function createFreshRootAuthorizationRuntime(options = {}) {
  const runtimeOptions = {
    getDb: () => { throw new Error('fresh root socket authorization must not access the main DB'); },
    runReadPoolOp: async () => [],
    getDbPath: () => '/fixture/fresh-root-authorization.db',
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
    now: () => 1000,
  };
  for (const key of [
    'readDeviceCredentialSnapshot', 'readStepUpSessionByHash', 'readDeviceRootPromptAuthSnapshot', 'validateOwnerAuth',
    'authorizeOwnerWs', 'validateLoopbackSocket', 'revalidateEnvAuth', 'now',
  ]) {
    if (Object.prototype.hasOwnProperty.call(options, key)) runtimeOptions[key] = options[key];
  }
  if (Object.prototype.hasOwnProperty.call(options, 'readDeviceToken')) runtimeOptions.readDeviceToken = options.readDeviceToken;
  if (!Object.prototype.hasOwnProperty.call(options, 'readDeviceRootPromptAuthSnapshot')
      && typeof options.readDeviceCredentialSnapshot === 'function'
      && typeof options.readStepUpSessionByHash === 'function') {
    runtimeOptions.readDeviceRootPromptAuthSnapshot = async (deviceId, stepUpHash) => {
      const device = await options.readDeviceCredentialSnapshot(deviceId);
      const stepUp = stepUpHash
        ? await options.readStepUpSessionByHash(deviceId, stepUpHash, options.now?.() ?? runtimeOptions.now())
        : null;
      return {
        ...device,
        step_up_id_hash: stepUp?.id_hash ?? null,
        step_up_device_token_id: stepUp?.device_token_id ?? null,
        step_up_expires_at: stepUp?.expires_at ?? null,
      };
    };
  }
  return createRemoteCommandRuntime(runtimeOptions);
}
function rootAuthorizationTokenHash(token) {
  return require('node:crypto').createHash('sha256').update(token, 'utf8').digest('hex');
}
test('Root status companion frame remains readable for a current device whose step-up has expired', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'root-status-read-device-instance';
  const nowMs = 1_800_000_000_000;
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const token = 'root-status-read-device-token';
  const stepUpToken = 'root-status-expired-step-up';
  const deviceId = 'root-status-read-device';
  const auth = makeRootAuthDeviceTicket({ token, stepUpToken, deviceId, scopes: ['read', 'respond'] });
  const namespace = deriveRemoteCommandNamespace(auth, instanceId);
  const identity = {
    ...namespace, instanceId, action: 'web.submit_prompt', sessionId: 'root-status-read-device-session',
    commandId: 'root-status-read-device-public-id', receiptId: `remote-v2:${'c'.repeat(64)}`,
  };
  const stepUpHash = rootAuthorizationTokenHash(stepUpToken);
  const runtime = createFreshRootAuthorizationRuntime({
    now: () => nowMs,
    readDeviceToken: async () => ({
      created_at: nowMs - 1000, expires_at: nowMs + 60_000, scopes: ['read', 'respond'], revoked_at: null,
    }),
    readDeviceRootPromptAuthSnapshot: async () => ({
      id: deviceId,
      token_hash: rootAuthorizationTokenHash(token),
      scopes: JSON.stringify(['read', 'respond']),
      created_at: nowMs - 1000,
      expires_at: nowMs + 60_000,
      revoked_at: null,
      step_up_id_hash: stepUpHash,
      step_up_device_token_id: deviceId,
      step_up_expires_at: nowMs - 1,
    }),
  });
  const client = { readyState: 1, auth };
  const sent = [];
  try {
    const writeControl = await runtime.freshRootPromptContext(client, namespace);
    assert.equal(writeControl.ok, true,
      'the same current respond-capable device is admitted with no passkey ceremony (step-up retired 12-01)');
    assert.equal(writeControl.auth.stepUpFresh, false,
      'the expired step-up no longer refuses; it only reads as not-fresh on the resolved auth');
    await broadcastRootStatus(runtime, client, identity, sent);
    assert.deepEqual(sent.map(frame => frame.type), ['remote-submission-status', 'submit-prompt-status'],
      'the status read remains authorized independently of expired submit-prompt step-up');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('Root private submission STATUS rechecks socket and auth after the first frame send', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'root-status-send-boundary-instance';
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const { auth, identity } = localRootStatusFixture(instanceId);
  const runtime = createFreshRootAuthorizationRuntime({
    validateLoopbackSocket: client => client._ctmRequest?.socket?.remoteAddress === '127.0.0.1',
  });
  const client = { readyState: 1, auth, _ctmRequest: { socket: { remoteAddress: '127.0.0.1' } } };
  const sent = [];
  try {
    await runtime.broadcastSubmissionStatus({
      identity, sessionId: identity.sessionId, status: 'queued_by_agent', result: {},
      row: { message_type: 'web.submit_prompt', session_id: identity.sessionId },
      clients: [client], redact: value => value,
      send: (target, encoded) => {
        sent.push(JSON.parse(encoded));
        target.auth = { ...auth };
      },
      buildRootPromptStatus: () => ({ type: 'submit-prompt-status' }),
    });
    assert.deepEqual(sent.map(frame => frame.type), ['remote-submission-status'],
      'auth replacement by a controlled first send prevents the second Root frame');

    sent.length = 0;
    client.auth = auth;
    client.readyState = 1;
    await runtime.broadcastSubmissionStatus({
      identity, sessionId: identity.sessionId, status: 'queued_by_agent', result: {},
      row: { message_type: 'web.submit_prompt', session_id: identity.sessionId },
      clients: [client], redact: value => value,
      send: (target, encoded) => {
        sent.push(JSON.parse(encoded));
        target.readyState = 3;
      },
      buildRootPromptStatus: () => ({ type: 'submit-prompt-status' }),
    });
    assert.deepEqual(sent.map(frame => frame.type), ['remote-submission-status'],
      'socket close by a controlled first send prevents the second Root frame');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('Root private submission STATUS denies wrong namespace and closed clients before either frame', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'root-status-recipient-instance';
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const { auth, identity } = localRootStatusFixture(instanceId);
  const wrongToken = 'root-status-wrong-namespace-token';
  const wrongAuth = cloneAuthContextForWsTicket(genuineEnvTicketAuth(wrongToken, 'same-looking-principal', ['read']));
  const revokedToken = 'root-status-revoked-token';
  const revokedAuth = cloneAuthContextForWsTicket(genuineEnvTicketAuth(revokedToken, 'revoked-principal', ['read']));
  const scopedTokens = parseScopedTokenEnv(JSON.stringify({
    [wrongToken]: { label: 'same-looking-principal', scopes: ['read'] },
  }));
  const runtime = createFreshRootAuthorizationRuntime({
    validateLoopbackSocket: client => client._ctmRequest?.socket?.remoteAddress === '127.0.0.1',
    revalidateEnvAuth: value => revalidateResolvedEnvAuth(value, { scopedTokens }),
  });
  const good = { readyState: 1, auth, _ctmRequest: { socket: { remoteAddress: '127.0.0.1' } } };
  const wrongNamespace = { readyState: 1, auth: wrongAuth };
  const closed = { readyState: 3, auth };
  const sent = [];
  try {
    await runtime.broadcastSubmissionStatus({
      identity, sessionId: identity.sessionId, status: 'queued_by_agent', result: {},
      row: { message_type: 'web.submit_prompt', session_id: identity.sessionId },
      clients: [wrongNamespace, { readyState: 1, auth: revokedAuth }, closed],
      send: (_client, encoded) => sent.push(JSON.parse(encoded)),
      redact: value => value, buildRootPromptStatus: () => ({ type: 'submit-prompt-status' }),
    });
    assert.deepEqual(sent, [], 'wrong namespace and closed sockets receive neither scoped nor Root status');
    assert.equal(deriveRemoteCommandNamespace(wrongAuth, instanceId).namespaceHash === identity.namespaceHash, false,
      'the negative-control principal has a distinct cryptographic namespace');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('Root STATUS held credential validation suppresses both frames after auth, socket, or instance replacement', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'root-status-held-instance';
  let actualInstance = instanceId;
  instanceIdentityAccess.getCachedInstanceId = () => actualInstance;
  const token = 'root-status-held-token';
  const otherToken = 'root-status-held-other-token';
  const auth = cloneAuthContextForWsTicket(genuineEnvTicketAuth(token, 'same label', ['read']));
  const otherAuth = cloneAuthContextForWsTicket(genuineEnvTicketAuth(otherToken, 'same label', ['read']));
  const namespace = deriveRemoteCommandNamespace(auth, instanceId);
  const identity = {
    ...namespace, instanceId, action: 'web.submit_prompt', sessionId: 'root-status-held-session',
    commandId: 'root-status-held-public-id', receiptId: `remote-v2:${'c'.repeat(64)}`,
  };
  const scopedTokens = parseScopedTokenEnv(JSON.stringify({
    [token]: { label: 'same label', scopes: ['read'] },
    [otherToken]: { label: 'same label', scopes: ['read'] },
  }));
  const gates = [deferred(), deferred(), deferred()];
  const entered = [deferred(), deferred(), deferred()];
  let index = 0;
  const runtime = createFreshRootAuthorizationRuntime({
    revalidateEnvAuth: async value => {
      const current = index++;
      entered[current].resolve();
      await gates[current].promise;
      return revalidateResolvedEnvAuth(value, { scopedTokens });
    },
  });
  const client = { readyState: 1, auth };
  const sent = [];
  try {
    const actorHeld = broadcastRootStatus(runtime, client, identity, sent);
    await entered[0].promise;
    client.auth = otherAuth;
    gates[0].resolve();
    await actorHeld;
    assert.deepEqual(sent, [], 'auth replacement during actual freshness validation suppresses both frames');

    client.auth = auth;
    const socketHeld = broadcastRootStatus(runtime, client, identity, sent);
    await entered[1].promise;
    client.readyState = 3;
    gates[1].resolve();
    await socketHeld;
    assert.deepEqual(sent, [], 'socket close during actual freshness validation suppresses both frames');

    client.readyState = 1;
    const instanceHeld = broadcastRootStatus(runtime, client, identity, sent);
    await entered[2].promise;
    actualInstance = 'root-status-held-replacement-instance';
    gates[2].resolve();
    await instanceHeld;
    assert.deepEqual(sent, [], 'actual instance replacement during freshness validation suppresses both frames');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('Root STATUS held auth continuation suppresses frames when the accepted job lifetime retires', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'root-status-job-lifetime-instance';
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const token = 'root-status-job-lifetime-token';
  const auth = cloneAuthContextForWsTicket(genuineEnvTicketAuth(token, 'lifetime viewer', ['read']));
  const namespace = deriveRemoteCommandNamespace(auth, instanceId);
  const identity = { ...namespace, instanceId, action: 'web.submit_prompt', sessionId: 'root-status-job-session',
    commandId: 'root-status-job-public-id', receiptId: `remote-v2:${'d'.repeat(64)}` };
  const scopedTokens = parseScopedTokenEnv(JSON.stringify({ [token]: { label: 'lifetime viewer', scopes: ['read'] } }));
  const entered = deferred();
  const release = deferred();
  let current = true;
  let held = false;
  const runtime = createFreshRootAuthorizationRuntime({
    revalidateEnvAuth: async value => {
      if (!held) { held = true; entered.resolve(); await release.promise; }
      return revalidateResolvedEnvAuth(value, { scopedTokens });
    },
  });
  const client = { readyState: 1, auth };
  const sent = [];
  try {
    const pending = broadcastRootStatus(runtime, client, identity, sent, { isCurrent: () => current });
    await entered.promise;
    current = false;
    release.resolve();
    await pending;
    assert.deepEqual(sent, [], 'retired original job suppresses the actual held auth continuation');
  } finally {
    release.resolve();
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('actual _storeRemoteSubmissionStatus keeps reserved private Root IDs off the legacy broadcaster', async () => {
  const fnSource = extractFunctionSource(server, '_storeRemoteSubmissionStatus', { kind: 'function' }).text;
  const payloadSource = extractFunctionSource(server, '_promptSubmissionStatusPayload', { kind: 'function' }).text;
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'root-status-store-instance';
  const receiptId = `remote-v2:${'c'.repeat(64)}`;
  const sessionId = 'root-status-store-session';
  let actualInstance = instanceId;
  instanceIdentityAccess.getCachedInstanceId = () => actualInstance;
  const token = 'root-status-store-read-token';
  const otherToken = 'root-status-store-other-read-token';
  const auth = cloneAuthContextForWsTicket(genuineEnvTicketAuth(token, 'status reader', ['read']));
  const otherAuth = cloneAuthContextForWsTicket(genuineEnvTicketAuth(otherToken, 'status reader', ['read']));
  const namespace = deriveRemoteCommandNamespace(auth, instanceId);
  const identity = {
    ...namespace, instanceId, action: 'web.submit_prompt', sessionId,
    commandId: 'root-status-store-public-id', receiptId,
  };
  let scopedTokens = parseScopedTokenEnv(JSON.stringify({ [token]: { label: 'status reader', scopes: ['read'] } }));
  const row = { message_id: receiptId, session_id: sessionId, message_type: 'web.submit_prompt', status: 'queued_by_agent' };
  const sent = [];
  const legacySent = [];
  const diagnostics = [];
  const runtimeResults = [];
  const statusDb = {};
  let identityAvailable = true;
  let statusValidationCount = 0;
  let holdValidationAt = 0;
  let statusValidationEntered = null;
  let statusValidationGate = null;
  const runtime = createRemoteCommandRuntime({
    getDb: () => { throw new Error('status identity may not use the sync DB'); },
    runReadPoolOp: async operation => {
      assert.equal(operation, 'getRemoteCommandPublicIdentity');
      return identityAvailable ? identity : null;
    },
    getDbPath: () => '/fixture/root-status.db',
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
    revalidateEnvAuth: async value => {
      statusValidationCount += 1;
      if (statusValidationCount === holdValidationAt) {
        statusValidationEntered.resolve();
        await statusValidationGate.promise;
      }
      return revalidateResolvedEnvAuth(value, { scopedTokens });
    },
  });
  const client = { readyState: 1, auth };
  const context = {
    String, Date, Promise,
    remoteRelayStore: { updateRemoteSubmission: async (_db, id, update) => {
      return { ...row, message_id: id, status: update.status, result: update.result };
    } },
    dbModule: { getDb: () => statusDb },
    submissionAck: require('../lib/submission-ack'),
    _remoteSubmissionPublic: value => runtime.publicSubmission(JSON.parse(JSON.stringify(value))),
    _remoteCommandRuntime: runtime,
    wss: { clients: [client] },
    _wsSend: (_client, encoded) => sent.push(JSON.parse(encoded)),
    _isWebPromptSubmission: value => value?.message_type === 'web.submit_prompt',
    promptSubmissionSubmitters: new Map(),
    broadcastToAll: value => legacySent.push(value),
    errorSink: { report() {} },
    sessions: new Map([[sessionId, {}]]),
    _recordRuntimeInputResultForSession: (...args) => runtimeResults.push(args),
    promptSubmissionContract: require('../lib/prompt-submission-contract'),
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    promptSubmissionCounters: { increment() {} },
    _scheduleQueuedFollowup: () => {},
  };
  try {
    context._deps = context; // moved bodies read their server.js deps as `_deps.<name>`
    vm.createContext(context);
    vm.runInContext(`${payloadSource}\nthis.buildPayload = _promptSubmissionStatusPayload;\n${fnSource}\nthis.runStore = _storeRemoteSubmissionStatus;`, context);
    const statusFn = context.buildPayload;
    context._remoteCommandRuntime = {
      ...runtime,
      broadcastSubmissionStatus: args => runtime.broadcastSubmissionStatus({
        ...args,
        result: JSON.parse(JSON.stringify(args.result)),
        row: JSON.parse(JSON.stringify(args.row)),
        buildRootPromptStatus: (...builderArgs) => JSON.parse(JSON.stringify(statusFn(...builderArgs))),
      }),
    };
    context._promptSubmissionStatusPayload = statusFn;
    context._broadcastPromptSubmissionStatus = () => {
      legacySent.push({ type: 'submit-prompt-status' });
      return { status: 'queued' };
    };
    context._remoteSubmissionStatusWriter = createRemoteSubmissionStatusWriter({
      getDb: () => context.dbModule.getDb(),
      getDbPath: () => '/fixture/root-status.db',
      getInstanceId: () => actualInstance,
      getSession: id => context.sessions.get(id),
      updateRemoteSubmission: (...args) => context.remoteRelayStore.updateRemoteSubmission(...args),
      publicSubmission: value => context._remoteSubmissionPublic(value),
      remoteSubmissionIdentity: (...args) => context._remoteCommandRuntime.remoteSubmissionIdentity(...args),
      broadcastSubmissionStatus: args => context._remoteCommandRuntime.broadcastSubmissionStatus(args),
      broadcastLegacyLoopbackStatus: (...args) => context._remoteCommandRuntime.broadcastLegacyLoopbackStatus(...args),
      isWebPromptSubmission: value => context._isWebPromptSubmission(value),
      submitterMap: context.promptSubmissionSubmitters,
      redact: value => context.submissionAck.redactSubmissionPreview(value),
      buildPromptStatus: (...args) => context._promptSubmissionStatusPayload(...args),
      broadcastPromptStatus: (...args) => context._broadcastPromptSubmissionStatus(...args),
      counters: context.promptSubmissionCounters,
      runtimeResultForStatus: value => context.promptSubmissionContract.runtimeResultForSubmissionStatus(value),
      recordRuntimeInputResult: (...args) => context._recordRuntimeInputResultForSession(...args),
      recordSessionDiagnostic: (...args) => context.recordSessionDiagnostic(...args),
      send: (...args) => context._wsSend(...args),
      clients: () => context.wss.clients,
      broadcastAll: payload => context.broadcastToAll(payload),
      errorSink: context.errorSink,
      isRootDeliveryJobLifetimeCurrent: rootDeliveryRuntime.isRootDeliveryJobLifetimeCurrent,
    });

    assert.deepEqual(await runtime.remoteSubmissionIdentity(receiptId, sessionId, row), identity);
    await context.runStore(sessionId, receiptId, 'queued_by_agent', { source: 'remote-api' });
    assert.deepEqual(sent.map(frame => frame.type), ['remote-submission-status', 'submit-prompt-status']);
    assert.deepEqual(legacySent, []);
    assert.equal(JSON.stringify(sent).includes(receiptId), false);
    assert.equal(runtimeResults.length, 1, 'internal runtime result bookkeeping still runs');

    const heldSecondValidation = async (mutate, label) => {
      sent.length = 0;
      statusValidationEntered = deferred();
      statusValidationGate = deferred();
      holdValidationAt = statusValidationCount + 2;
      const pendingProducer = context.runStore(sessionId, receiptId, 'queued_by_agent', { source: 'remote-api' });
      await statusValidationEntered.promise;
      assert.deepEqual(sent.map(frame => frame.type), ['remote-submission-status'], `${label}: producer sent the first frame before the held second check`);
      mutate();
      holdValidationAt = 0;
      statusValidationGate.resolve();
      await pendingProducer;
      assert.deepEqual(sent.map(frame => frame.type), ['remote-submission-status'], `${label}: only the second frame is suppressed`);
      actualInstance = instanceId;
      client.auth = auth;
      client.readyState = 1;
      scopedTokens = parseScopedTokenEnv(JSON.stringify({ [token]: { label: 'status reader', scopes: ['read'] } }));
    };
    await heldSecondValidation(() => {
      scopedTokens = parseScopedTokenEnv('{}');
    }, 'revocation');
    await heldSecondValidation(() => {
      actualInstance = 'root-status-store-replacement-instance';
    }, 'instance replacement');
    await heldSecondValidation(() => {
      client.auth = otherAuth;
    }, 'auth replacement');

    sent.length = 0;
    identityAvailable = false;
    await context.runStore(sessionId, receiptId, 'queued_by_agent', { source: 'remote-api' });
    assert.deepEqual(sent, [], 'failed private identity proof suppresses all socket output');
    assert.deepEqual(legacySent, [], 'failed proof cannot fall back to a raw Root broadcast');

    sent.length = 0;
    await context.runStore(sessionId, 'remote-v2:malformed', 'queued_by_agent', { source: 'remote-api' });
    assert.deepEqual(sent, [], 'malformed reserved private prefixes stay private');
    assert.deepEqual(legacySent, [], 'malformed reserved private prefixes cannot reach legacy output');

    const legacyId = 'legacy-web-submit-id';
    row.message_id = legacyId;
    await context.runStore(sessionId, legacyId, 'queued_by_agent', { source: 'remote-api' });
    assert.equal(legacySent.length, 2, 'noncanonical Root bookkeeping keeps both established legacy broadcasts');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
// Durable-row and no-effect checks now run through the actual Root flow in
// tests/remote-relay-store.test.js; the removed legacy body is not a routing contract.

// The former extracted-body tests asserted cached-row replay and are replaced
// by actual-flow finite-certificate/manual-continuation tests in
// tests/remote-relay-store.test.js.

// ---------------------------------------------------------------------------
// A re-drive must not blindly re-paste text that
// is already durable, already echoed, or still sitting unsubmitted in the
// composer. Runs the REAL submitPromptToSession body against each tri-state
// outcome against the REAL executeTerminalWriteSequence to prove no text byte
// is ever written for a composer-state re-drive.
// ---------------------------------------------------------------------------

// The former transcript/echo/composer continuation tests depended on legacy
// cached-row re-drive. Actual Root delivery instead requires a resident native
// marker and persisted no-effect child certificate; no composer-only Enter is
// authorized by an observer result.

test('remote terminal submission never redirects held text or Enter to a replacement same-SID session', async () => {
  const { text: fnSource } = extractFunctionSource(server, '_sendRemoteTerminalSubmission', { kind: 'function' });
  const contract = require('../lib/prompt-submission-contract');
  const remoteTerminalTarget = require('../lib/remote-terminal-target');
  const sessionId = 'same-sid-target-replacement';
  const sessionA = { id: sessionId, ptyProcess: { name: 'A' }, _terminalProcessGeneration: 4 };
  const sessionB = { id: sessionId, ptyProcess: { name: 'B' }, _terminalProcessGeneration: 4, _remoteTerminalSubmissionInFlight: true };
  const sessions = new Map([[sessionId, sessionA]]);
  let releaseViewport;
  let viewportStarted;
  const heldViewport = new Promise(resolve => { releaseViewport = resolve; });
  const started = new Promise(resolve => { viewportStarted = resolve; });
  const writes = [];
  const statuses = [];
  const context = {
    _ownerRecovery: { assertAdmission() {} },
    console, Date, String, Promise, AUTOMATED_SOURCES, sessions, promptSubmissionContract: contract, remoteTerminalTarget,
    _terminalProcessGeneration: value => Number(value?._terminalProcessGeneration || 0),
    _snapshotOutputMarker: () => 'marker',
    _runtimeInputBaseForSession: (_id, _session, input) => input,
    _remoteTerminalSubmissionBlocker: () => null,
    _remoteTerminalSubmissionText: value => value,
    _remoteTerminalSubmissionWritePayload: (_session, value) => value,
    _recordRuntimeInputAcceptedForSession() {},
    _createRemoteSubmissionRecord: async () => null,
    _getHeadlessViewportRead: async () => { viewportStarted(); return heldViewport; },
    _providerActivelyGenerating: () => false, stripAnsi: value => value,
    handleInput: async (_req, msg) => { writes.push({ target: sessions.get(msg.id)?.ptyProcess?.name, data: msg.data }); return {}; },
    _waitForTerminalRenderSettle: async () => {}, _isLiveTerminalSession: () => true,
    _storeRemoteSubmissionStatus: (_sid, _mid, status, result) => statuses.push({ status, result }),
    _recordRuntimeInputResultForSession() {}, _scheduleRemoteSubmissionObservation() {},
    _markQueueAutosendDirty() {}, recordSessionDiagnostic() {}, telemetry: { track() {} },
    REMOTE_TERMINAL_SUBMIT_DELAY_MS: 1, REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS: 2, REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS: 1,
  };
  context._deps = context; // moved bodies read their server.js deps as `_deps.<name>`
  vm.createContext(context);
  vm.runInContext(`${fnSource}\nthis.run = _sendRemoteTerminalSubmission;`, context);
  const original = context.run({ ctmAuth: {} }, sessionId, 'private-A-prompt', {
    messageId: 'original-submission', runtimeInputPreRecorded: true, remoteSubmissionPreRecorded: true,
  });
  await started;
  sessions.set(sessionId, sessionB);
  releaseViewport({ ok: true, text: '' });
  const result = await original;

  assert.deepStrictEqual(writes, [], 'the promise settles without text or Enter reaching replacement B');
  assert.equal(result.error, 'terminal_target_replaced');
  assert.equal(result.submission_status, 'needs_attention');
  assert.equal(result.retryable, false);
  assert.equal(sessionA._remoteTerminalSubmissionInFlight, false, 'only the initial attempt flag is released');
  assert.equal(sessionB._remoteTerminalSubmissionInFlight, true, 'replacement B is not mutated');
  assert.ok(statuses.some(entry => entry.status === 'needs_attention' && entry.result.retryable === false));
});
test('full-send held viewport rejects same-object PTY replacement and removed sessions', async () => {
  const { text: fnSource } = extractFunctionSource(server, '_sendRemoteTerminalSubmission', { kind: 'function' });
  const remoteTerminalTarget = require('../lib/remote-terminal-target');
  for (const change of ['pty', 'removed']) {
    const sessionId = `same-sid-${change}-replacement`;
    const session = { id: sessionId, ptyProcess: { name: 'A' }, _terminalProcessGeneration: 4 };
    const sessions = new Map([[sessionId, session]]);
    let release;
    let startedSignal;
    const held = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { startedSignal = resolve; });
    const writes = [];
    const context = {
      _ownerRecovery: { assertAdmission() {} },
      console, Date, String, Promise, AUTOMATED_SOURCES, sessions, remoteTerminalTarget,
      promptSubmissionContract: require('../lib/prompt-submission-contract'),
      _terminalProcessGeneration: value => Number(value?._terminalProcessGeneration || 0),
      _snapshotOutputMarker: () => '', _runtimeInputBaseForSession: (_id, _session, input) => input,
      _remoteTerminalSubmissionBlocker: () => null, _remoteTerminalSubmissionText: value => value,
      _remoteTerminalSubmissionWritePayload: (_target, value) => value,
      _recordRuntimeInputAcceptedForSession() {}, _recordRuntimeInputResultForSession() {},
      _getHeadlessViewportRead: async () => { startedSignal(); return held; },
      _providerActivelyGenerating: () => false, stripAnsi: value => value,
      handleInput: async (_req, msg) => { writes.push({ target: sessions.get(msg.id)?.ptyProcess?.name, data: msg.data }); return {}; },
      _waitForTerminalRenderSettle: async () => {}, _isLiveTerminalSession: () => true,
      _storeRemoteSubmissionStatus() {}, _scheduleRemoteSubmissionObservation() {},
      _markQueueAutosendDirty() {}, recordSessionDiagnostic() {}, telemetry: { track() {} },
      REMOTE_TERMINAL_SUBMIT_DELAY_MS: 1, REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS: 2, REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS: 1,
    };
    context._deps = context; // moved bodies read their server.js deps as `_deps.<name>`
    vm.createContext(context);
    vm.runInContext(`${fnSource}\nthis.run = _sendRemoteTerminalSubmission;`, context);
    const original = context.run({ ctmAuth: {} }, sessionId, 'bound-prompt', {
      runtimeInputPreRecorded: true, remoteSubmissionPreRecorded: true,
    });
    await started;
    if (change === 'pty') session.ptyProcess = { name: 'A2' };
    else sessions.delete(sessionId);
    release({ ok: true, text: '' });
    const result = await original;
    assert.equal(result.error, 'terminal_target_replaced');
    assert.deepStrictEqual(writes, []);
    assert.equal(session._remoteTerminalSubmissionInFlight, false);
  }
});
test('an older full-send continuation cannot write or clear a newer attempt owner', async () => {
  const { text: fnSource } = extractFunctionSource(server, '_sendRemoteTerminalSubmission', { kind: 'function' });
  const remoteTerminalTarget = require('../lib/remote-terminal-target');
  const sessionId = 'same-sid-overlapping-owner';
  const session = { id: sessionId, ptyProcess: { name: 'A' }, _terminalProcessGeneration: 4 };
  const sessions = new Map([[sessionId, session]]);
  let release;
  let startedSignal;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { startedSignal = resolve; });
  const writes = [];
  const context = {
    _ownerRecovery: { assertAdmission() {} },
    console, Date, String, Promise, AUTOMATED_SOURCES, sessions, remoteTerminalTarget,
    promptSubmissionContract: require('../lib/prompt-submission-contract'),
    _terminalProcessGeneration: value => Number(value?._terminalProcessGeneration || 0),
    _snapshotOutputMarker: () => '', _runtimeInputBaseForSession: (_id, _session, input) => input,
    _remoteTerminalSubmissionBlocker: () => null, _remoteTerminalSubmissionText: value => value,
    _remoteTerminalSubmissionWritePayload: (_target, value) => value,
    _recordRuntimeInputAcceptedForSession() {}, _recordRuntimeInputResultForSession() {},
    _getHeadlessViewportRead: async () => { startedSignal(); return held; },
    _providerActivelyGenerating: () => false, stripAnsi: value => value,
    handleInput: async (_req, msg) => { writes.push(msg.data); return {}; },
    _waitForTerminalRenderSettle: async () => {}, _isLiveTerminalSession: () => true,
    _storeRemoteSubmissionStatus() {}, _scheduleRemoteSubmissionObservation() {},
    _markQueueAutosendDirty() {}, recordSessionDiagnostic() {}, telemetry: { track() {} },
    REMOTE_TERMINAL_SUBMIT_DELAY_MS: 1, REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS: 2, REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS: 1,
  };
  context._deps = context; // moved bodies read their server.js deps as `_deps.<name>`
  vm.createContext(context);
  vm.runInContext(`${fnSource}\nthis.run = _sendRemoteTerminalSubmission;`, context);
  const original = context.run({ ctmAuth: {} }, sessionId, 'older-prompt', {
    messageId: 'older-id', runtimeInputPreRecorded: true, remoteSubmissionPreRecorded: true,
  });
  await started;
  const newerAttempt = remoteTerminalTarget.acquireRemoteTerminalAttempt(session);
  release({ ok: true, text: '' });
  const result = await original;

  assert.equal(result.error, 'terminal_target_replaced');
  assert.deepStrictEqual(writes, []);
  assert.equal(session._remoteTerminalSubmissionInFlight, true, 'the older finally cannot release a newer attempt token');
  assert.equal(newerAttempt.release(), true);
});
test('remote submission releases its owned flag when marker or payload setup throws', async () => {
  const remoteTerminalTarget = require('../lib/remote-terminal-target');
  const promptSubmissionContract = require('../lib/prompt-submission-contract');
  const cases = [
    { functionName: '_sendRemoteTerminalSubmission', throwsAt: 'marker' },
    { functionName: '_sendRemoteTerminalSubmission', throwsAt: 'payload' },
  ];
  for (const scenario of cases) {
    const { text: fnSource } = extractFunctionSource(server, scenario.functionName, { kind: 'function' });
    const sessionId = `throws-${scenario.functionName}-${scenario.throwsAt}`;
    const session = { id: sessionId, ptyProcess: { name: 'A' }, _terminalProcessGeneration: 4 };
    const sessions = new Map([[sessionId, session]]);
    const setupError = new Error(`${scenario.throwsAt} setup failed`);
    const context = {
      _ownerRecovery: { assertAdmission() {} },
      console, Date, String, Promise, AUTOMATED_SOURCES, sessions, remoteTerminalTarget, promptSubmissionContract,
      _terminalProcessGeneration: value => Number(value?._terminalProcessGeneration || 0),
      _snapshotOutputMarker: () => {
        if (scenario.throwsAt === 'marker') throw setupError;
        return '';
      },
      _runtimeInputBaseForSession: (_id, _session, input) => input,
      _recordRuntimeInputAcceptedForSession() {}, _recordRuntimeInputResultForSession() {},
      _remoteTerminalSubmissionBlocker: () => null,
      _remoteTerminalSubmissionText: value => value,
      _remoteTerminalSubmissionWritePayload: (_target, value) => {
        if (scenario.throwsAt === 'payload') throw setupError;
        return value;
      },
      _markQueueAutosendDirty() {}, _storeRemoteSubmissionStatus() {}, recordSessionDiagnostic() {},
      telemetry: { track() {} },
    };
    context._deps = context; // moved bodies read their server.js deps as `_deps.<name>`
    vm.createContext(context);
    if (scenario.functionName === '_sendRemoteTerminalSubmission') {
      vm.runInContext(`${fnSource}\nthis.run = _sendRemoteTerminalSubmission;`, context);
    } else {
      vm.runInContext(`${fnSource}\nthis.run = _retryComposerEnterOnlyDelivery;`, context);
    }
    const original = scenario.functionName === '_sendRemoteTerminalSubmission'
      ? context.run({ ctmAuth: {} }, sessionId, 'prompt', {
        runtimeInputPreRecorded: true, remoteSubmissionPreRecorded: true,
      })
      : context.run(sessionId, {}, 'message-id', 'already typed', 'queue-panel');
    await assert.rejects(original, setupError);
    assert.equal(session._remoteTerminalSubmissionInFlight, false, `${scenario.functionName}/${scenario.throwsAt}`);
  }
});
test('full remote terminal submission retains the same-target text then Enter sequence', async () => {
  const { text: fnSource } = extractFunctionSource(server, '_sendRemoteTerminalSubmission', { kind: 'function' });
  const remoteTerminalTarget = require('../lib/remote-terminal-target');
  const sessionId = 'same-sid-target-stable';
  const session = { id: sessionId, ptyProcess: { name: 'A' }, _terminalProcessGeneration: 4 };
  const sessions = new Map([[sessionId, session]]);
  const writes = [];
  const context = {
    _ownerRecovery: { assertAdmission() {} },
    console, Date, String, Promise, AUTOMATED_SOURCES, sessions, remoteTerminalTarget,
    promptSubmissionContract: require('../lib/prompt-submission-contract'),
    _terminalProcessGeneration: value => Number(value?._terminalProcessGeneration || 0),
    _snapshotOutputMarker: () => 'marker', _runtimeInputBaseForSession: (_id, _session, input) => input,
    _remoteTerminalSubmissionBlocker: () => null, _remoteTerminalSubmissionText: value => value,
    _remoteTerminalSubmissionWritePayload: (_target, value) => value,
    _recordRuntimeInputAcceptedForSession() {}, _recordRuntimeInputResultForSession() {},
    _getHeadlessViewportRead: async () => ({ ok: true, text: '' }),
    _providerActivelyGenerating: () => false, stripAnsi: value => value,
    handleInput: async (_req, msg) => { writes.push({ target: sessions.get(msg.id).ptyProcess.name, data: msg.data }); return {}; },
    _waitForTerminalRenderSettle: async () => {}, _isLiveTerminalSession: () => true,
    _storeRemoteSubmissionStatus() {}, _scheduleRemoteSubmissionObservation() {},
    _markQueueAutosendDirty() {}, recordSessionDiagnostic() {}, telemetry: { track() {} },
    REMOTE_TERMINAL_SUBMIT_DELAY_MS: 1, REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS: 2, REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS: 1,
  };
  context._deps = context; // moved bodies read their server.js deps as `_deps.<name>`
  vm.createContext(context);
  vm.runInContext(`${fnSource}\nthis.run = _sendRemoteTerminalSubmission;`, context);
  const result = await context.run({ ctmAuth: {} }, sessionId, 'same-target-prompt', {
    runtimeInputPreRecorded: true, remoteSubmissionPreRecorded: true,
  });
  assert.equal(result.ok, true);
  assert.deepStrictEqual(writes, [
    { target: 'A', data: 'same-target-prompt' },
    { target: 'A', data: '\r' },
  ]);
  assert.equal(session._remoteTerminalSubmissionInFlight, false);
});
test('full-send held text and settle results cannot advance into a replaced process generation', async () => {
  const { text: fnSource } = extractFunctionSource(server, '_sendRemoteTerminalSubmission', { kind: 'function' });
  const remoteTerminalTarget = require('../lib/remote-terminal-target');
  for (const heldStage of ['text', 'settle']) {
    const sessionId = `same-sid-${heldStage}-generation`;
    const session = { id: sessionId, ptyProcess: { name: 'A' }, _terminalProcessGeneration: 4 };
    const sessions = new Map([[sessionId, session]]);
    let release;
    let startedSignal;
    const held = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { startedSignal = resolve; });
    const writes = [];
    const context = {
      _ownerRecovery: { assertAdmission() {} },
      console, Date, String, Promise, AUTOMATED_SOURCES, sessions, remoteTerminalTarget,
      promptSubmissionContract: require('../lib/prompt-submission-contract'),
      _terminalProcessGeneration: value => Number(value?._terminalProcessGeneration || 0),
      _snapshotOutputMarker: () => 'marker', _runtimeInputBaseForSession: (_id, _session, input) => input,
      _remoteTerminalSubmissionBlocker: () => null, _remoteTerminalSubmissionText: value => value,
      _remoteTerminalSubmissionWritePayload: (_target, value) => value,
      _recordRuntimeInputAcceptedForSession() {}, _recordRuntimeInputResultForSession() {},
      _getHeadlessViewportRead: async () => ({ ok: true, text: '' }),
      _providerActivelyGenerating: () => false, stripAnsi: value => value,
      handleInput: async (_req, msg) => {
        writes.push({ target: sessions.get(msg.id)?.ptyProcess?.name, data: msg.data });
        if (heldStage === 'text' && msg.data !== '\r') { startedSignal(); await held; }
        return {};
      },
      _waitForTerminalRenderSettle: async () => {
        if (heldStage === 'settle') { startedSignal(); await held; }
      },
      _isLiveTerminalSession: () => true,
      _storeRemoteSubmissionStatus() {}, _scheduleRemoteSubmissionObservation() {},
      _markQueueAutosendDirty() {}, recordSessionDiagnostic() {}, telemetry: { track() {} },
      REMOTE_TERMINAL_SUBMIT_DELAY_MS: 1, REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS: 2, REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS: 1,
    };
    context._deps = context; // moved bodies read their server.js deps as `_deps.<name>`
    vm.createContext(context);
    vm.runInContext(`${fnSource}\nthis.run = _sendRemoteTerminalSubmission;`, context);
    const original = context.run({ ctmAuth: {} }, sessionId, 'generation-bound-prompt', {
      runtimeInputPreRecorded: true, remoteSubmissionPreRecorded: true, confirmDelivery: true,
    });
    await started;
    session._terminalProcessGeneration += 1;
    release();
    const result = await original;
    assert.equal(result.error, 'terminal_target_replaced', `${heldStage} completion is stale`);
    assert.equal(result.retryable, false);
    assert.deepStrictEqual(writes, heldStage === 'text'
      ? [{ target: 'A', data: 'generation-bound-prompt' }]
      : [{ target: 'A', data: 'generation-bound-prompt' }]);
    assert.equal(session._remoteTerminalSubmissionInFlight, false);
  }
});
test('actual readonly submission query is named-column, parameterized, and bounded', () => {
  const statements = [];
  let boundArguments = null;
  const readonlyDb = {
    prepare(sql) {
      statements.push(sql);
      return { all(...args) { boundArguments = args; return []; } };
    },
  };
  assert.deepEqual(remoteRelayStore.listRemoteSubmissionsReadonly(readonlyDb, {
    sessionId: 'read-session', messageIds: ['private-receipt-id'], limit: 1,
  }), []);
  assert.equal(statements.length, 1, 'the actual readonly store API issues one bounded statement');
  assert.doesNotMatch(statements[0], /SELECT \*/u);
  assert.match(statements[0], /LIMIT \?/u);
  assert.match(statements[0], /message_id IN \(\?\)/u);
  assert.deepEqual(boundArguments, [0, 'private-receipt-id', 'read-session', 1],
    'session, exact private receipt, since bound, and limit are bound parameters');
  assert.doesNotMatch(statements[0], /text_full|ctm_remote_submission_text|JOIN/u,
    'the exact ID proof does not read full text');
});
test('Root WS adapter propagates an unhandled flow exception without publishing an unfenced status frame', async () => {
  const { WsRouter } = require('../lib/ws-router');
  const router = new WsRouter();
  const wsSource = fs.readFileSync(path.join(ROOT, 'lib', 'ws', 'input.js'), 'utf8');
  const isolatedModule = { exports: {} };
  const isolatedContext = {
    module: isolatedModule,
    exports: isolatedModule.exports,
    require: (specifier) => {
      if (specifier === '../session-create/human-input-events') return { emitHumanSubmit() {} };
      assert.equal(specifier, '../ws-router');
      return { registerWsHandlers: (group, handlers) => router.registerMany(group, handlers) };
    },
  };
  vm.createContext(isolatedContext);
  vm.runInContext(wsSource, isolatedContext, { filename: 'lib/ws/input.js' });
  const wsInputMod = isolatedModule.exports;
  const sent = [];
  const boom = new Error('read pool timeout');
  wsInputMod.configure({
    submitPromptToSession: async () => { throw boom; },
    _sendWsJsonBounded: (ws, frame) => { sent.push(frame); },
  });
  wsInputMod.register();
  const ctx = { ws: { readyState: 1 }, send() {}, getSession() { return null; } };
  await assert.rejects(
    router.dispatch(ctx, { type: 'submit-prompt', id: 's1', data: 'hi', clientMessageId: 'c1' }),
    (err) => err === boom,
  );
  assert.deepEqual(sent, [], 'only the scoped Root flow may publish a submit status');
});
test('Root WS submit adapter leaves status publication with the scoped flow and emits no duplicate frame', async () => {
  const { WsRouter } = require('../lib/ws-router');
  const router = new WsRouter();
  const humanSubmits = [];
  const wsSource = fs.readFileSync(path.join(ROOT, 'lib', 'ws', 'input.js'), 'utf8');
  const isolatedModule = { exports: {} };
  const isolatedContext = {
    module: isolatedModule,
    exports: isolatedModule.exports,
    require: (specifier) => {
      if (specifier === '../session-create/human-input-events') {
        return { emitHumanSubmit: (sessionId) => humanSubmits.push(sessionId) };
      }
      assert.equal(specifier, '../ws-router', 'the adapter has only its router and human-input dependencies');
      return { registerWsHandlers: (group, handlers) => router.registerMany(group, handlers) };
    },
  };
  vm.createContext(isolatedContext);
  vm.runInContext(wsSource, isolatedContext, { filename: 'lib/ws/input.js' });
  const wsInputMod = isolatedModule.exports;
  const frames = [];
  const ws = { readyState: 1 };
  wsInputMod.configure({
    submitPromptToSession: async (actualWs, sessionId, text, options) => {
      assert.equal(actualWs, ws);
      assert.equal(sessionId, 'root-ws-session');
      assert.equal(text, 'root WS text');
      assert.equal(options.clientMessageId, 'root-ws-public-id');
      frames.push({ type: 'submit-prompt-status', status: 'needs_attention', code: 'root_job_unresolved' });
      return { ok: false, status: 'needs_attention', code: 'root_job_unresolved' };
    },
    _sendWsJsonBounded: (_ws, frame) => frames.push(frame),
  });
  wsInputMod.register();
  await router.dispatch({ ws, send() {}, getSession() { return null; } }, {
    type: 'submit-prompt', id: 'root-ws-session', data: 'root WS text',
    clientMessageId: 'root-ws-public-id',
  });
  assert.equal(frames.length, 1, 'the adapter must not append a second unfenced failure frame');
  assert.equal(frames[0].code, 'root_job_unresolved');
  assert.deepEqual(humanSubmits, [], 'a submission that was not accepted is not human input');
});
