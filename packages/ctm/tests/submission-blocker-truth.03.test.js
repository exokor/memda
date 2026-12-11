'use strict';
// Two truths a blocked prompt submission owes the user.
//
// 1. WHAT CTM DID. The busy/not-ready blockers claimed "CTM kept this phone reply
//    queued instead of typing into a busy terminal". Nothing was queued: the row
//    lands 'blocked' with attempts=0, no retry ever runs, and on the desktop the
//    queue item was marked permanently 'failed'. "phone" was wrong too — the same
//    string was served to a desktop queue-panel send too. The server states the
//    verdict; each surface describes its own next step (mobile keys its outbox
//    copy off the CODE, not this message).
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
const instanceIdentityAccess = require('../lib/instance-identity-access');
const remoteRelayStore = require('../lib/remote-relay-store');
const mobileAuthStore = require('../lib/mobile-auth-store');
const { authorize: authorizeAuthRule, getHttpAuthRule, getWsAuthRule } = require('../lib/auth-rules');
const {
  cloneAuthContextForWsTicket,
  parseScopedTokenEnv,
  revalidateResolvedEnvAuth,
  resolveAuthContext,
} = require('../lib/auth-context');
const { deriveRemoteCommandNamespace } = require('../lib/remote-command-context');
// 'submit-prompt' moved out of server.js's switch into
// lib/ws/input.js (handleSubmitPrompt) -- the WS status-frame forwarding of `retryable`
// now lives there, not in server.js.
const sessionsApi = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'api', 'sessions.js')));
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
// A relayed root prompt arrives on the sync peer bearer, and `freshRootPromptContext` must have a
// branch for it — otherwise a hub-relayed `submit-prompt` falls to the bare `else { return deny(); }`
// and no status frame is written.
function peerControlAuthFor({ peerId = 'hub-laptop', token = 'test-peer-token', scopes = null } = {}) {
  const env = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [peerId]: token }) };
  const auth = resolveAuthContext({
    method: 'GET',
    url: '/ws',
    headers: { host: 'box.example:3456', authorization: `Bearer ${token}`, 'x-ctm-sync-peer': peerId },
    socket: { remoteAddress: '203.0.113.9' },
  }, new URL('http://box.example:3456/ws'), {
    config: {},
    env,
    getAuthToken: (req) => (/^bearer\s+(\S+)/i.exec(String(req?.headers?.authorization || '')) || [])[1] || null,
    isLocalhost: () => false,
  });
  return scopes ? { ...auth, scopes: new Set(scopes) } : auth;
}
test('HTTP Root submit adapter passes the actual request and parsed URL to its flow', async () => {
  const handlerSource = extractFunctionSource(sessionsApi, 'handleSubmitPrompt', { kind: 'function' }).text;
  const req = { method: 'POST', url: '/api/sessions/root-http-session/submit-prompt?proof=route', ctmAuth: { source: 'actual-request' } };
  const url = new URL('http://ctm.example/api/sessions/root-http-session/submit-prompt?proof=route');
  const calls = [];
  const replies = [];
  const order = [];
  const response = {};
  const scopeHandle = Object.freeze({ scope: 'captured-before-body' });
  const context = {
    _deps: {
      captureRootPromptHttpScope: (actualReq, actualUrl, actualResponse) => {
        order.push('capture');
        assert.equal(actualReq, req);
        assert.equal(actualUrl, url);
        assert.equal(actualResponse, response);
        return scopeHandle;
      },
      readJsonRequestBody: async () => {
        order.push('body');
        return { text: 'root HTTP text', clientMessageId: 'root-http-public-id' };
      },
      getSession: () => null,
      dbModule: { getWorkerSession: () => null },
      submitRootPromptHttp: async (...args) => {
        calls.push(args);
        return { ok: false, status: 'needs_attention', code: 'root_job_unresolved' };
      },
      sendJsonResponse: (_res, status, body) => { replies.push({ status, body }); return body; },
    },
  };
  vm.createContext(context);
  vm.runInContext(`${handlerSource}\nthis.runHttpRootSubmit = handleSubmitPrompt;`, context);
  await context.runHttpRootSubmit(req, response, 'root-http-session', url);
  assert.equal(calls.length, 1, 'the actual HTTP route enters the dedicated Root flow');
  assert.equal(calls[0][0], req, 'request authority comes from the real request object');
  assert.equal(calls[0][1], url, 'the already parsed route URL is passed through unchanged');
  assert.equal(calls[0][2], 'root-http-session');
  assert.equal(calls[0][3].text, 'root HTTP text');
  assert.equal(calls[0][3].scopeHandle, scopeHandle);
  assert.deepEqual(order, ['capture', 'body'], 'native request scope is captured before the body read awaits');
  assert.deepEqual(replies.map(reply => reply.status), [409]);
});
test('_activateDeferredSession requires the matching durable row before queue and timer effects', async () => {
  const activationSource = extractFunctionSource(server, '_activateDeferredSession', { kind: 'function' }).text;
  const makeActivation = ({ live, row, events }) => {
    const context = {
      sessions: new Map([['activation-session', { _restoreDeferred: !live }]]),
      _isLiveTerminalSession: () => live,
      _createRemoteSubmissionRecord: async () => { events.push('record'); return row; },
      _queuePendingRemoteSubmission: () => { events.push('queue'); },
      _drainPendingRemoteSubmissions: async () => {},
      _kickDeferredActivation: async () => {},
      remoteRelayStore,
      setTimeout: (fn) => { events.push('timer'); return 1; },
    };
    context._deps = context; // shard S1: moved bodies read their server.js deps as `_deps.<name>`
    vm.createContext(context);
    vm.runInContext(`${activationSource}\nthis.activate = _activateDeferredSession;`, context);
    return context.activate;
  };
  const text = 'exact carried activation text';
  const privateChildId = `remote-v2:${'a'.repeat(64)}`;
  const validRow = {
    message_id: privateChildId,
    session_id: 'activation-session',
    message_type: 'session.send_message',
    text_hash: remoteRelayStore.submissionTextHash(text),
  };
  for (const live of [true, false]) {
    for (const [label, row] of [
      ['missing row', null],
      ['wrong message', { ...validRow, message_id: 'another-child' }],
      ['wrong session', { ...validRow, session_id: 'another-session' }],
      ['wrong type', { ...validRow, message_type: 'session.submit_input' }],
      ['wrong text hash', { ...validRow, text_hash: '0'.repeat(64) }],
    ]) {
      const events = [];
      const activate = makeActivation({ live, row, events });
      await assert.rejects(
        activate({ ctmAuth: { deviceId: 'activation-device' } }, 'activation-session', {
          pending_text: text, pending_message_id: privateChildId,
        }, { device_id: 'activation-device' }),
        (error) => error.code === 'activation_submission_unavailable',
        `${live ? 'live' : 'deferred'} ${label} must be rejected`,
      );
      assert.deepEqual(events, ['record'], `${live ? 'live' : 'deferred'} ${label} has no queue/timer effects`);
    }

    const events = [];
    const activate = makeActivation({ live, row: validRow, events });
    const result = await activate(
      { ctmAuth: { deviceId: 'activation-device' } }, 'activation-session',
      { pending_text: text, pending_message_id: privateChildId },
      { device_id: 'activation-device' },
    );
    assert.equal(result.ok, true);
    assert.equal(result.queued, true);
    assert.equal(result.submission_id, privateChildId,
      'the raw server helper receives and returns the runtime-private child receipt ID before runtime projection');
    assert.deepEqual(events, ['record', 'queue', 'timer'],
      `${live ? 'live drain' : 'deferred kick'} is scheduled only after the verified record and queue`);
  }
});
test('freshRootPromptContext refreshes device credential, write scope, and exact live step-up session', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'fresh-root-device-instance';
  const nowMs = 1_800_000_000_000;
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const token = 'fresh-root-device-token';
  const stepUpToken = 'fresh-root-step-up-cookie';
  const deviceId = 'fresh-root-device-id';
  const ticketAuth = makeRootAuthDeviceTicket({ token, stepUpToken, deviceId, scopes: ['read'] });
  const namespace = deriveRemoteCommandNamespace(ticketAuth, instanceId);
  const stepUpHash = rootAuthorizationTokenHash(stepUpToken);
  const currentSnapshot = {
    id: deviceId,
    token_hash: rootAuthorizationTokenHash(token),
    scopes: JSON.stringify(['respond']),
    created_at: nowMs - 1000,
    expires_at: nowMs + 60_000,
    revoked_at: null,
  };
  const currentSession = {
    id_hash: stepUpHash,
    device_token_id: deviceId,
    expires_at: nowMs + 30_000,
  };
  let snapshot = currentSnapshot;
  let session = currentSession;
  let credentialSnapshots = 0;
  let stepUpReads = 0;
  let legacyDeviceReads = 0;
  let readStepUpArgs = null;
  const runtime = createFreshRootAuthorizationRuntime({
    now: () => nowMs,
    readDeviceToken: async () => { legacyDeviceReads += 1; return null; },
    readDeviceCredentialSnapshot: async (readDeviceId) => {
      credentialSnapshots += 1;
      assert.equal(readDeviceId, deviceId);
      return snapshot;
    },
    readStepUpSessionByHash: async (...args) => {
      stepUpReads += 1;
      readStepUpArgs = args;
      return session;
    },
  });
  const client = { readyState: 1, auth: ticketAuth };
  try {
    const writeRule = getWsAuthRule('submit-prompt');
    assert.equal(writeRule.scope, 'respond');
    assert.equal(writeRule.stepUp, 'remote');
    assert.equal(authorizeAuthRule({
      authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: true,
    }, writeRule, { enforceStepUp: true }).ok, false,
      'STATUS read scope alone never authorizes a root prompt write');

    assert.equal(typeof runtime.freshRootPromptContext, 'function');
    const authorized = await runtime.freshRootPromptContext(client, namespace);
    assert.equal(authorized.ok, true);
    assert.equal(authorized.actualInstanceId, instanceId);
    assert.equal(authorized.namespace.namespaceHash, namespace.namespaceHash);
    assert.equal(authorized.auth.deviceId, deviceId);
    assert.equal(authorized.auth.stepUpFresh, true);
    assert.deepEqual(authorized.auth.scopes, new Set(['respond']));
    assert.equal(authorized.auth.scopes.has('read'), false,
      'the fresh private snapshot, not the cached socket scope Set, supplies scopes');
    assert.deepEqual(readStepUpArgs, [deviceId, stepUpHash, nowMs]);
    assert.equal(legacyDeviceReads, 0, 'root freshness uses the private token-hash snapshot, not public getDeviceToken');
    assert.equal(JSON.stringify(authorized).includes(token), false);
    assert.equal(JSON.stringify(authorized).includes(stepUpToken), false);
    assert.equal(JSON.stringify(authorized).includes(stepUpHash), false);

    const denyCases = [
      ['missing device snapshot', null, currentSession],
      ['malformed token digest', { ...currentSnapshot, token_hash: 'short' }, currentSession],
      ['rotated full credential with same device and hint', {
        ...currentSnapshot, token_hash: rootAuthorizationTokenHash('rotated-secret'),
      }, currentSession],
      ['revoked device', { ...currentSnapshot, revoked_at: nowMs - 1 }, currentSession],
      ['expired device', { ...currentSnapshot, expires_at: nowMs }, currentSession],
      ['absolute device cap', {
        ...currentSnapshot,
        created_at: nowMs - mobileAuthStore.deviceTokenAbsoluteMaxMs() - 1,
        expires_at: nowMs + 60_000,
      }, currentSession],
      ['current scopes removed respond', { ...currentSnapshot, scopes: JSON.stringify(['read']) }, currentSession],
    ];
    for (const [label, nextSnapshot, nextSession] of denyCases) {
      snapshot = nextSnapshot;
      session = nextSession;
      const denied = await runtime.freshRootPromptContext(client, namespace);
      assert.equal(denied.ok, false, label);
      assert.equal(Object.hasOwn(denied, 'namespace'), false, `${label} publishes no namespace`);
    }

    // Step-up was retired 12-01 on owner request: an absent, wrong, or EXPIRED step-up session no longer
    // refuses a device token that still holds the row's `respond` scope. The resolved auth carries
    // `stepUpFresh:false` and the write is admitted — the socket/instance freshness guards are the only
    // freshness left.
    const staleStepUpCases = [
      ['missing step-up session', currentSnapshot, null],
      ['wrong full step-up hash', currentSnapshot, { ...currentSession, id_hash: 'f'.repeat(64) }],
      ['wrong step-up device', currentSnapshot, { ...currentSession, device_token_id: 'other-device' }],
      ['expired step-up session', currentSnapshot, { ...currentSession, expires_at: nowMs }],
    ];
    for (const [label, nextSnapshot, nextSession] of staleStepUpCases) {
      snapshot = nextSnapshot;
      session = nextSession;
      const admitted = await runtime.freshRootPromptContext(client, namespace);
      assert.equal(admitted.ok, true, `${label}: admitted with no passkey ceremony`);
      assert.equal(admitted.auth.stepUpFresh, false, `${label}: step-up is not fresh, and is not required`);
      assert.equal(admitted.namespace.namespaceHash, namespace.namespaceHash, `${label}: publishes the namespace`);
    }

    snapshot = currentSnapshot;
    session = currentSession;
    // A cached `stepUpFresh` on the socket is never trusted — the runtime re-reads the credential
    // snapshot, and with no captured proof at all there is nothing to verify, so the request is denied
    // as UNAVAILABLE (this is not a step-up refusal).
    const unprovenAuth = makeRootAuthDeviceTicket({
      token, stepUpToken, deviceId, scopes: ['respond'], cachedStepUpFresh: true, captureProof: false,
    });
    const cachedStepUpOnly = await runtime.freshRootPromptContext({ readyState: 1, auth: unprovenAuth }, namespace);
    assert.equal(cachedStepUpOnly.ok, false, 'no captured credential proof ⇒ nothing to verify');
    assert.equal(cachedStepUpOnly.code, 'remote_command_auth_unavailable');
    // …but a captured proof with NO step-up cookie is fine: the row's `respond` scope alone authorizes
    // the write (step-up retired 12-01).
    const noStepUpCookieProof = makeRootAuthDeviceTicket({
      token, deviceId, scopes: ['respond'], cachedStepUpFresh: true,
    });
    const noStepUpProof = await runtime.freshRootPromptContext({ readyState: 1, auth: noStepUpCookieProof }, namespace);
    assert.equal(noStepUpProof.ok, true, 'a respond-scoped device is admitted with no step-up cookie (retired 12-01)');
    assert.equal(noStepUpProof.auth.stepUpFresh, false);

    const unavailable = createFreshRootAuthorizationRuntime({
      now: () => nowMs,
      readDeviceCredentialSnapshot: async () => currentSnapshot,
    });
    const unavailableResult = await unavailable.freshRootPromptContext(client, namespace);
    assert.equal(unavailableResult.ok, false, 'missing step-up reader denies instead of trusting cached state');
    assert.equal(unavailableResult.status, 503);
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('freshRootPromptContext preserves local authority, admits a respond-scoped ENV ticket, and denies forged loopback contexts', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'fresh-root-principal-instance';
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  try {
    const localAuth = resolveAuthContext({ socket: { remoteAddress: '127.0.0.1' }, headers: {} },
      new URL('http://localhost/api/auth/me'), {
        isLocalhost: req => req.socket.remoteAddress === '127.0.0.1',
        getAuthToken: () => null,
        config: {},
      });
    const localNamespace = deriveRemoteCommandNamespace(localAuth, instanceId);
    const localRuntime = createFreshRootAuthorizationRuntime({
      validateLoopbackSocket: client => client._ctmRequest?.socket?.remoteAddress === '127.0.0.1',
    });
    const localClient = {
      readyState: 1,
      auth: localAuth,
      _ctmRequest: { socket: { remoteAddress: '127.0.0.1' } },
    };
    assert.equal((await localRuntime.freshRootPromptContext(localClient, localNamespace)).ok, true);

    const remoteLoopbackForgery = {
      ...localClient,
      _ctmRequest: { socket: { remoteAddress: '198.51.100.9' } },
    };
    assert.equal((await localRuntime.freshRootPromptContext(remoteLoopbackForgery, localNamespace)).ok, false,
      'cached loopback auth without original-request locality is not authority');
    const missingLoopbackValidator = createFreshRootAuthorizationRuntime();
    assert.equal((await missingLoopbackValidator.freshRootPromptContext(localClient, localNamespace)).ok, false,
      'missing loopback validator fails closed');

    const envToken = 'fresh-root-env-status-only-token';
    const envAuth = genuineEnvTicketAuth(envToken, 'same display', ['respond']);
    const envTicket = cloneAuthContextForWsTicket(envAuth);
    const envNamespace = deriveRemoteCommandNamespace(envTicket, instanceId);
    const envRuntime = createFreshRootAuthorizationRuntime({
      revalidateEnvAuth: auth => revalidateResolvedEnvAuth(auth, {
        scopedTokens: parseScopedTokenEnv(JSON.stringify({
          [envToken]: { label: 'same display', scopes: ['respond'] },
        })),
      }),
    });
    const envResult = await envRuntime.freshRootPromptContext({ readyState: 1, auth: envTicket }, envNamespace);
    assert.equal(envResult.ok, true,
      'an ENV ticket holding the row’s respond scope is admitted with no passkey ceremony (step-up retired 12-01)');
    assert.equal(envResult.auth.stepUpFresh, false);

    const forgedOwner = {
      authenticated: true,
      isLoopback: false,
      source: 'microsoft-owner-session',
      principal: { kind: 'owner' },
      ownerSessionId: 'forged-owner-session',
      ownerGeneration: 1,
      scopes: new Set(['respond']),
    };
    const forgedOwnerNamespace = deriveRemoteCommandNamespace(forgedOwner, instanceId);
    const forgedOwnerResult = await localRuntime.freshRootPromptContext({
      readyState: 1,
      auth: forgedOwner,
      _ctmOwnerHandshakeVerified: true,
    }, forgedOwnerNamespace || null);
    assert.equal(forgedOwnerResult.ok, false, 'caller-shaped owner metadata is not a verified owner');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('freshRootPromptContext admits a peer-control peer, binds it to a peer namespace, and refuses a sync-only or closed peer', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'fresh-root-peer-instance';
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  try {
    const runtime = createFreshRootAuthorizationRuntime();
    const peer = peerControlAuthFor();
    const namespace = deriveRemoteCommandNamespace(peer, instanceId);
    assert.equal(namespace.principalKind, 'peer', 'the peer principal is its own kind');

    // (1) The hub's relayed prompt is admitted, and the box publishes the peer namespace.
    const admitted = await runtime.freshRootPromptContext({ readyState: 1, auth: peer }, namespace);
    assert.equal(admitted.ok, true, `a peer-control peer is admitted: ${JSON.stringify(admitted)}`);
    assert.equal(admitted.actualInstanceId, instanceId);
    assert.equal(admitted.namespace.namespaceHash, namespace.namespaceHash);
    assert.equal(admitted.namespace.principalKind, 'peer');

    // (2) `sync` alone is not the peer-control capability: same socket, same instance, no capability.
    const syncOnly = { ...peer, scopes: new Set(['sync']) };
    const syncOnlyResult = await runtime.freshRootPromptContext({ readyState: 1, auth: syncOnly }, null);
    assert.equal(syncOnlyResult.ok, false, 'a sync-only bearer never reaches the root prompt');
    assert.equal(syncOnlyResult.code, 'unauthorized');
    assert.equal(syncOnlyResult.status, 401);

    // (3) Two different peers are two different namespaces (no cross-peer receipt reuse).
    const otherNamespace = deriveRemoteCommandNamespace(peerControlAuthFor({ peerId: 'hub-phone' }), instanceId);
    assert.notEqual(otherNamespace.namespaceHash, namespace.namespaceHash);
    const wrongPeer = await runtime.freshRootPromptContext(
      { readyState: 1, auth: peer }, otherNamespace,
    );
    assert.equal(wrongPeer.ok, false, 'a peer may not publish under another peer\'s namespace');

    // (4) The socket is closed after the entry check: the branch's own freshness guard denies it.
    // The peer bearer is env-configured with no revocation store, so "fresh" IS this guard (socket
    // open, same auth object, same instance id) — the only freshness the credential has.
    let opened = true;
    const closingClient = { auth: peer };
    Object.defineProperty(closingClient, 'readyState', {
      get() { const value = opened ? 1 : 0; opened = false; return value; },
    });
    const closed = await runtime.freshRootPromptContext(closingClient, null);
    assert.equal(closed.ok, false, 'a socket that closed before the freshness check is denied');
    assert.equal(closed.code, 'unauthorized');

    // (5) Auth replaced under the call: the identity the branch captured is no longer the socket's.
    const replacedAuth = { ...peer, source: 'loopback', isLoopback: true, scopes: new Set(['read']) };
    let authReads = 0;
    const swappedClient = { readyState: 1 };
    Object.defineProperty(swappedClient, 'auth', {
      get() { authReads += 1; return authReads === 1 ? peer : replacedAuth; },
    });
    const swapped = await runtime.freshRootPromptContext(swappedClient, null);
    assert.equal(swapped.ok, false, 'a replaced auth object is never admitted');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('freshRootPromptContext authorizes owners only through the real verified WS policy without activity writes', async () => {
  const { createMicrosoftOwnerRuntime } = require('../lib/microsoft-owner-runtime');
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'fresh-root-verified-owner-instance';
  const origin = 'https://root-owner.example.test';
  const nowMs = 1_800_000_000_000;
  let ownerNow = nowMs;
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const ownerConfig = {
    issuer: 'https://login.microsoftonline.com/root-owner-tenant/v2.0',
    tenantId: 'root-owner-tenant',
    clientId: 'root-owner-client',
    canonicalOrigin: origin,
    instanceId,
    redirectUri: `${origin}/api/auth/microsoft/callback`,
    sessionAbsoluteMs: 60_000,
    sessionIdleMs: 30_000,
  };
  Object.defineProperty(ownerConfig, 'fingerprint', { value: 'b'.repeat(64), enumerable: false });
  const ownerSession = {
    ok: true,
    sessionId: 'verified-root-owner-session',
    generation: 4,
    expiresAt: nowMs + 100_000,
    idleExpiresAt: nowMs + 50_000,
    displayLabel: 'Verified Root Owner',
    csrfToken: 'csrf-private-owner-test',
    origin,
    instanceId,
  };
  const storeReads = [];
  const storeMutations = [];
  let activeOwnerSession = ownerSession;
  let holdNextOwnerRead = false;
  let ownerReadStarted = null;
  let ownerReadGate = null;
  const ownerRuntime = createMicrosoftOwnerRuntime({
    isConfigured: () => true,
    loadSettings: async () => ({ clientId: ownerConfig.clientId, clientSecretFile: '/private/test-owner-secret' }),
    resolveCanonicalOrigin: () => origin,
    getDurableInstanceId: () => instanceId,
    loadOwnerConfig: async () => ({ ok: true, config: ownerConfig }),
    readStore: async (method) => {
      storeReads.push(method);
      if (method !== 'resolveOwnerSession') return null;
      if (holdNextOwnerRead) {
        holdNextOwnerRead = false;
        ownerReadStarted.resolve();
        return ownerReadGate.promise;
      }
      return activeOwnerSession;
    },
    mutateStore: async (method) => {
      storeMutations.push(method);
      if (method === 'reconcileOwnerConfig') {
        return { binding: { active: true, generation: ownerSession.generation }, revokedSessionIds: [] };
      }
      return null;
    },
    now: () => ownerNow,
  });
  try {
    await ownerRuntime.initialize();
    const ownerAuth = await ownerRuntime.authenticateRequest({
      headers: {
        cookie: `${ownerRuntime.constants.OWNER_COOKIE}=actual-owner-session-cookie`,
        host: new URL(origin).host,
        origin,
      },
      socket: { remoteAddress: '198.51.100.81' },
    }, new URL(`${origin}/api/auth/me`));
    assert.equal(ownerAuth.authenticated, true);
    const ownerNamespace = deriveRemoteCommandNamespace(ownerAuth, instanceId);
    const wrappedOwnerMethods = [];
    const runtime = createFreshRootAuthorizationRuntime({
      now: () => nowMs,
      validateOwnerAuth: (auth, action) => ownerRuntime.runAction(auth, action, fresh => fresh),
      authorizeOwnerWs: (auth, client, type) => {
        wrappedOwnerMethods.push(type);
        return ownerRuntime.authorizeWs(auth, {
          ownerHandshakeVerified: client._ctmOwnerHandshakeVerified === true,
        }, type);
      },
    });
    const authorizedClient = { readyState: 1, auth: ownerAuth, _ctmOwnerHandshakeVerified: true };
    const mutationCountBefore = storeMutations.length;
    const authorized = await runtime.freshRootPromptContext(authorizedClient, ownerNamespace);
    assert.equal(authorized.ok, true);
    assert.equal(authorized.namespace.namespaceHash, ownerNamespace.namespaceHash);
    assert.deepEqual(wrappedOwnerMethods, ['submit-prompt']);
    assert.ok(storeReads.includes('resolveOwnerSession'),
      'the approved runAction validator performs a fresh private session lookup');
    assert.equal(storeMutations.length, mutationCountBefore,
      'read-only root auth validates the live owner but does not renew owner activity or write');

    const ownerExpiryBoundaryRuntime = createFreshRootAuthorizationRuntime({
      now: () => ownerNow,
      validateOwnerAuth: (auth, action) => ownerRuntime.runAction(auth, action, fresh => {
        queueMicrotask(() => { ownerNow = nowMs + 100_001; });
        return fresh;
      }),
      authorizeOwnerWs: (auth, client, type) => ownerRuntime.authorizeWs(auth, {
        ownerHandshakeVerified: client._ctmOwnerHandshakeVerified === true,
      }, type),
    });
    const expiredOwner = await ownerExpiryBoundaryRuntime.freshRootPromptContext(authorizedClient, ownerNamespace);
    assert.equal(expiredOwner.ok, false,
      'owner expiry after real runAction validation but before outer await continuation denies');
    ownerNow = nowMs;

    activeOwnerSession = { ok: false, code: 'owner_session_invalid', status: 401 };
    const revokedOwner = await runtime.freshRootPromptContext(authorizedClient, ownerNamespace);
    assert.equal(revokedOwner.ok, false, 'a fresh backend revocation defeats previously verified owner metadata');
    activeOwnerSession = ownerSession;

    const badHandshakeClient = {
      readyState: 1,
      auth: ownerAuth,
      _ctmRequest: { headers: { host: new URL(origin).host }, socket: { remoteAddress: '198.51.100.81' } },
      _ctmOwnerHandshakeVerified: false,
    };
    assert.equal((await runtime.freshRootPromptContext(badHandshakeClient, ownerNamespace)).ok, false,
      'the existing owner WS action still requires the verified handshake');
    assert.equal((await runtime.freshRootPromptContext({
      ...authorizedClient,
      auth: { ...ownerAuth },
    }, ownerNamespace)).ok, false, 'spread owner metadata is not a live verified owner');

    ownerReadStarted = deferred();
    ownerReadGate = deferred();
    holdNextOwnerRead = true;
    const ownerReadHeld = runtime.freshRootPromptContext(authorizedClient, ownerNamespace);
    await ownerReadStarted.promise;
    authorizedClient.readyState = 0;
    ownerReadGate.resolve(ownerSession);
    assert.equal((await ownerReadHeld).ok, false,
      'readiness loss while a verified owner lookup is held suppresses namespace publication');
    assert.equal(storeMutations.length, mutationCountBefore);
  } finally {
    ownerRuntime.dispose();
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('freshRootPromptContext rechecks device auth reference and instance after every held read', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  let actualInstance = 'fresh-root-held-instance';
  instanceIdentityAccess.getCachedInstanceId = () => actualInstance;
  const token = 'fresh-root-held-device-token';
  const stepUpToken = 'fresh-root-held-step-up-token';
  const deviceId = 'fresh-root-held-device';
  const ticketAuth = makeRootAuthDeviceTicket({ token, stepUpToken, deviceId, scopes: ['respond'] });
  const namespace = deriveRemoteCommandNamespace(ticketAuth, actualInstance);
  const nowMs = 1_800_000_000_000;
  const snapshot = {
    id: deviceId,
    token_hash: rootAuthorizationTokenHash(token),
    scopes: JSON.stringify(['respond']),
    created_at: nowMs - 1000,
    expires_at: nowMs + 60_000,
    revoked_at: null,
  };
  const session = {
    id_hash: rootAuthorizationTokenHash(stepUpToken),
    device_token_id: deviceId,
    expires_at: nowMs + 30_000,
  };
  const snapshotStarted = deferred();
  const snapshotGate = deferred();
  const snapshotHeldRuntime = createFreshRootAuthorizationRuntime({
    now: () => nowMs,
    readDeviceCredentialSnapshot: async () => { snapshotStarted.resolve(); return snapshotGate.promise; },
    readStepUpSessionByHash: async () => session,
  });
  const client = { readyState: 1, auth: ticketAuth };
  try {
    assert.equal(typeof snapshotHeldRuntime.freshRootPromptContext, 'function');
    const heldSnapshot = snapshotHeldRuntime.freshRootPromptContext(client, namespace);
    await snapshotStarted.promise;
    client.auth = makeRootAuthDeviceTicket({ token, stepUpToken, deviceId, scopes: ['respond'] });
    snapshotGate.resolve(snapshot);
    assert.equal((await heldSnapshot).ok, false, 'a new auth reference during the held snapshot read denies');

    const stepUpStarted = deferred();
    const stepUpGate = deferred();
    const stepUpHeldRuntime = createFreshRootAuthorizationRuntime({
      now: () => nowMs,
      readDeviceCredentialSnapshot: async () => snapshot,
      readStepUpSessionByHash: async () => { stepUpStarted.resolve(); return stepUpGate.promise; },
    });
    client.auth = ticketAuth;
    const heldStepUp = stepUpHeldRuntime.freshRootPromptContext(client, namespace);
    await stepUpStarted.promise;
    actualInstance = 'fresh-root-held-instance-replaced';
    stepUpGate.resolve(session);
    assert.equal((await heldStepUp).ok, false, 'instance replacement during the held step-up read denies');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('freshRootPromptContext rechecks device deadlines after held authorization reads (step-up freshness no longer gates)', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  instanceIdentityAccess.getCachedInstanceId = () => 'fresh-root-deadline-instance';
  const token = 'fresh-root-deadline-device-token';
  const stepUpToken = 'fresh-root-deadline-step-up-token';
  const deviceId = 'fresh-root-deadline-device';
  const auth = makeRootAuthDeviceTicket({ token, stepUpToken, deviceId, scopes: ['respond'] });
  const namespace = deriveRemoteCommandNamespace(auth, 'fresh-root-deadline-instance');
  let currentTime = 1_800_000_000_000;
  const initialTime = currentTime;
  const makeSnapshot = (expiresAt) => ({
    id: deviceId,
    token_hash: rootAuthorizationTokenHash(token),
    scopes: JSON.stringify(['respond']),
    created_at: initialTime - 1000,
    expires_at: expiresAt,
    revoked_at: null,
  });
  const stepUpHash = rootAuthorizationTokenHash(stepUpToken);
  const makeSession = (expiresAt) => ({
    id_hash: stepUpHash,
    device_token_id: deviceId,
    expires_at: expiresAt,
  });
  const liveSnapshot = makeSnapshot(initialTime + 3000);
  const liveSession = makeSession(initialTime + 2000);
  const client = { readyState: 1, auth };
  const positiveControl = createFreshRootAuthorizationRuntime({
    now: () => currentTime,
    readDeviceCredentialSnapshot: async () => liveSnapshot,
    readStepUpSessionByHash: async () => liveSession,
  });
  const originalTime = currentTime;
  try {
    assert.equal((await positiveControl.freshRootPromptContext(client, namespace)).ok, true,
      'the currently live device and exact step-up control authorizes');
    const invalidClockRuntime = createFreshRootAuthorizationRuntime({
      now: () => null,
      readDeviceCredentialSnapshot: async () => liveSnapshot,
      readStepUpSessionByHash: async () => liveSession,
    });
    assert.equal((await invalidClockRuntime.freshRootPromptContext(client, namespace)).ok, false,
      'a non-number clock reading is unavailable rather than coerced to epoch zero');
    let clockReads = 0;
    const publicationBoundaryRuntime = createFreshRootAuthorizationRuntime({
      now: () => {
        clockReads += 1;
        return clockReads === 4 ? liveSession.expires_at : initialTime;
      },
      readDeviceCredentialSnapshot: async () => liveSnapshot,
      readStepUpSessionByHash: async () => liveSession,
    });
    const publicationBoundary = await publicationBoundaryRuntime.freshRootPromptContext(client, namespace);
    assert.equal(publicationBoundary.ok, true,
      'a step-up expiring across namespace publication no longer denies (step-up retired 12-01)');
    assert.ok(publicationBoundary.namespace, 'the live device credential still publishes the namespace');

    // The DEVICE deadline is still re-checked across a held read — that refusal is unchanged.
    for (const boundary of [
      ['device expiry', initialTime + 1000, makeSnapshot(initialTime + 1000), makeSession(initialTime + 3000)],
    ]) {
      currentTime = originalTime;
      const readStarted = deferred();
      const heldRead = deferred();
      const runtime = createFreshRootAuthorizationRuntime({
        now: () => currentTime,
        readDeviceCredentialSnapshot: async () => boundary[2],
        readStepUpSessionByHash: async () => {
          readStarted.resolve();
          return heldRead.promise;
        },
      });
      const pending = runtime.freshRootPromptContext(client, namespace);
      await readStarted.promise;
      currentTime = boundary[1];
      heldRead.resolve(boundary[3]);
      const result = await pending;
      assert.equal(result.ok, false, `${boundary[0]} during a held read suppresses authorization`);
      assert.equal(Object.hasOwn(result, 'namespace'), false,
        `${boundary[0]} during a held read publishes no namespace`);
    }

    // A STEP-UP session expiring across the held read no longer suppresses authorization: the device
    // credential is still live, so the read is admitted and the namespace is published.
    {
      currentTime = originalTime;
      const readStarted = deferred();
      const heldRead = deferred();
      const runtime = createFreshRootAuthorizationRuntime({
        now: () => currentTime,
        readDeviceCredentialSnapshot: async () => liveSnapshot,
        readStepUpSessionByHash: async () => {
          readStarted.resolve();
          return heldRead.promise;
        },
      });
      const pending = runtime.freshRootPromptContext(client, namespace);
      await readStarted.promise;
      currentTime = initialTime + 2000;
      heldRead.resolve(makeSession(initialTime + 2000));
      const result = await pending;
      assert.equal(result.ok, true, 'a step-up expiry during a held read is admitted (step-up retired 12-01)');
      assert.equal(result.auth.stepUpFresh, false, 'the stale step-up is reported, never enforced');
      assert.ok(result.namespace, 'the live device credential still publishes the namespace');
    }
  } finally {
    currentTime = originalTime;
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('freshRootPromptContext denies malformed device deadlines and admits any step-up freshness', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  instanceIdentityAccess.getCachedInstanceId = () => 'fresh-root-atomic-deadline-instance';
  const token = 'fresh-root-atomic-deadline-device-token';
  const stepUpToken = 'fresh-root-atomic-deadline-step-up-token';
  const deviceId = 'fresh-root-atomic-deadline-device';
  const auth = makeRootAuthDeviceTicket({ token, stepUpToken, deviceId, scopes: ['respond'] });
  const namespace = deriveRemoteCommandNamespace(auth, 'fresh-root-atomic-deadline-instance');
  const nowMs = 1_800_000_000_000;
  const stepUpHash = rootAuthorizationTokenHash(stepUpToken);
  const baseDevice = {
    id: deviceId,
    token_hash: rootAuthorizationTokenHash(token),
    scopes: JSON.stringify(['respond']),
    created_at: nowMs - 1000,
    expires_at: nowMs + 60_000,
    revoked_at: null,
  };
  const baseStepUp = {
    id_hash: stepUpHash,
    device_token_id: deviceId,
    expires_at: nowMs + 30_000,
  };
  const combine = (device, stepUp) => ({
    ...device,
    step_up_id_hash: stepUp?.id_hash ?? null,
    step_up_device_token_id: stepUp?.device_token_id ?? null,
    step_up_expires_at: stepUp ? stepUp.expires_at : null,
  });
  const makeRuntime = (readSnapshot, device = baseDevice, stepUp = baseStepUp, currentNow = nowMs) => createRemoteCommandRuntime({
    getDb: () => { throw new Error('root authorization must not read the main DB'); },
    runReadPoolOp: async () => [],
    getDbPath: () => '/fixture/fresh-root-atomic-auth.db',
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
    now: () => currentNow,
    readDeviceRootPromptAuthSnapshot: readSnapshot,
    readDeviceCredentialSnapshot: async () => device,
    readStepUpSessionByHash: async () => ({
      id_hash: stepUp?.id_hash,
      device_token_id: stepUp?.device_token_id,
      expires_at: stepUp?.expires_at,
    }),
  });
  const client = { readyState: 1, auth };
  try {
    const live = makeRuntime(async () => combine(baseDevice, baseStepUp));
    assert.equal((await live.freshRootPromptContext(client, namespace)).ok, true,
      'a valid numeric device and exact step-up snapshot is a deterministic live control');
    const separateReadersOnly = createFreshRootAuthorizationRuntime({
      readDeviceRootPromptAuthSnapshot: null,
      readDeviceCredentialSnapshot: async () => baseDevice,
      readStepUpSessionByHash: async () => baseStepUp,
    });
    const unavailable = await separateReadersOnly.freshRootPromptContext(client, namespace);
    assert.equal(unavailable.ok, false, 'legacy independent read callbacks cannot grant root authority');
    assert.equal(unavailable.status, 503);
    assert.equal(Object.hasOwn(unavailable, 'namespace'), false);

    const malformedDeadlines = [null, undefined, 0, -1, NaN, Infinity, -Infinity,
      'bad', '1800000000000', 0.5, 1e300, Number.MAX_VALUE, Number.MAX_SAFE_INTEGER + 1];
    for (const invalid of malformedDeadlines) {
      for (const field of ['created_at', 'expires_at']) {
        const device = { ...baseDevice, [field]: invalid };
        const result = await makeRuntime(async () => combine(device, baseStepUp), device, baseStepUp)
          .freshRootPromptContext(client, namespace);
        assert.equal(result.ok, false, `malformed device ${field}=${String(invalid)} denies`);
        assert.equal(Object.hasOwn(result, 'namespace'), false,
          `malformed device ${field}=${String(invalid)} publishes no namespace`);
      }
      const stepUp = { ...baseStepUp, expires_at: invalid };
      const result = await makeRuntime(async () => combine(baseDevice, stepUp), baseDevice, stepUp)
        .freshRootPromptContext(client, namespace);
      assert.equal(result.ok, true,
        `a step-up expires_at=${String(invalid)} no longer denies (step-up retired 12-01)`);
      assert.equal(result.auth.stepUpFresh, false,
        `a step-up expires_at=${String(invalid)} is reported stale, never enforced`);
      assert.ok(result.namespace, `a live device with a step-up expires_at=${String(invalid)} still publishes`);
    }

    const futureDevice = { ...baseDevice, created_at: nowMs + 1 };
    const futureBirth = await makeRuntime(async () => combine(futureDevice, baseStepUp), futureDevice, baseStepUp)
      .freshRootPromptContext(client, namespace);
    assert.equal(futureBirth.ok, false, 'a future device creation stamp cannot authorize');
    assert.equal(Object.hasOwn(futureBirth, 'namespace'), false);

    const highNow = Number.MAX_SAFE_INTEGER - 1000;
    const unsafeSumDevice = {
      ...baseDevice,
      created_at: highNow,
      expires_at: Number.MAX_SAFE_INTEGER,
    };
    const unsafeSumStepUp = { ...baseStepUp, expires_at: Number.MAX_SAFE_INTEGER };
    const unsafeSum = await makeRuntime(async () => combine(unsafeSumDevice, unsafeSumStepUp),
      unsafeSumDevice, unsafeSumStepUp, highNow).freshRootPromptContext(client, namespace);
    assert.equal(unsafeSum.ok, false, 'an unsafe-integer absolute cap sum denies');
    assert.equal(Object.hasOwn(unsafeSum, 'namespace'), false);
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('freshRootPromptContext uses one held joined snapshot for device and exact step-up authority', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  instanceIdentityAccess.getCachedInstanceId = () => 'fresh-root-atomic-race-instance';
  const token = 'fresh-root-atomic-race-device-token';
  const stepUpToken = 'fresh-root-atomic-race-step-up-token';
  const deviceId = 'fresh-root-atomic-race-device';
  const auth = makeRootAuthDeviceTicket({ token, stepUpToken, deviceId, scopes: ['respond'] });
  const namespace = deriveRemoteCommandNamespace(auth, 'fresh-root-atomic-race-instance');
  const nowMs = 1_800_000_000_000;
  const stepUpHash = rootAuthorizationTokenHash(stepUpToken);
  const current = {
    id: deviceId,
    token_hash: rootAuthorizationTokenHash(token),
    scopes: JSON.stringify(['respond']),
    created_at: nowMs - 1000,
    expires_at: nowMs + 60_000,
    revoked_at: null,
    step_up_id_hash: stepUpHash,
    step_up_device_token_id: deviceId,
    step_up_expires_at: nowMs + 30_000,
  };
  const revoked = {
    ...current,
    token_hash: rootAuthorizationTokenHash('fresh-root-atomic-race-rotated-token'),
    scopes: JSON.stringify(['read']),
    revoked_at: nowMs,
  };
  const client = { readyState: 1, auth };
  let currentState = current;
  const positiveControl = createRemoteCommandRuntime({
    getDb: () => { throw new Error('root authorization must not read the main DB'); },
    runReadPoolOp: async () => [],
    getDbPath: () => '/fixture/fresh-root-atomic-auth-race.db',
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
    now: () => nowMs,
    readDeviceRootPromptAuthSnapshot: async () => currentState,
    readDeviceCredentialSnapshot: async () => currentState,
    readStepUpSessionByHash: async () => ({
      id_hash: stepUpHash,
      device_token_id: deviceId,
      expires_at: currentState.step_up_expires_at,
    }),
  });
  const readStarted = deferred();
  const releaseRead = deferred();
  let joinedCalls = 0;
  let separateDeviceCalls = 0;
  let separateStepUpCalls = 0;
  const runtime = createRemoteCommandRuntime({
    getDb: () => { throw new Error('root authorization must not read the main DB'); },
    runReadPoolOp: async () => [],
    getDbPath: () => '/fixture/fresh-root-atomic-auth-race.db',
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
    now: () => nowMs,
    readDeviceRootPromptAuthSnapshot: async () => {
      joinedCalls += 1;
      readStarted.resolve();
      await releaseRead.promise;
      return currentState;
    },
    readDeviceCredentialSnapshot: async () => {
      separateDeviceCalls += 1;
      readStarted.resolve();
      return current;
    },
    readStepUpSessionByHash: async () => {
      separateStepUpCalls += 1;
      readStarted.resolve();
      await releaseRead.promise;
      return {
        id_hash: stepUpHash,
        device_token_id: deviceId,
        expires_at: current.step_up_expires_at,
      };
    },
  });
  try {
    assert.equal((await positiveControl.freshRootPromptContext(client, namespace)).ok, true,
      'a current joined device and step-up row authorizes before the mutation');
    const pending = runtime.freshRootPromptContext(client, namespace);
    await readStarted.promise;
    currentState = revoked;
    releaseRead.resolve();
    const result = await pending;
    assert.equal(result.ok, false, 'revocation before the coherent read completes denies authorization');
    assert.equal(Object.hasOwn(result, 'namespace'), false, 'denial never publishes a namespace');
    assert.equal(joinedCalls, 1, 'the joined authorization read is used exactly once');
    assert.equal(separateDeviceCalls, 0, 'a separately sampled device row is not an authority input');
    assert.equal(separateStepUpCalls, 0, 'a separately sampled step-up row is not an authority input');
  } finally {
    releaseRead.resolve();
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
