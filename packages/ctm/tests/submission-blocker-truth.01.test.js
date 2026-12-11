'use strict';
// Two truths a blocked prompt submission owes the user.
//
// 1. WHAT CTM DID. The busy/not-ready blockers claimed "CTM kept this phone reply
//    queued instead of typing into a busy terminal". Nothing was queued: the row
//    lands 'blocked' with attempts=0, no retry ever runs, and on the desktop the
//    queue item was marked permanently 'failed'. "phone" was wrong too — the same
//    string was served to a desktop queue-panel send as well. The server states the verdict; each
//    surface describes its own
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
 // the remote handlers live in that module
const submissionClient = require('../public/js/prompt-submission-client');
const dashboard = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const submissionReconcile = require('../public/js/queue-panel-submission-reconcile');
const { createRemoteCommandRuntime } = require('../lib/remote-command-runtime');
const { createRootPromptFlow } = require('../lib/root-prompt-flow');
const { createRemoteSubmissionStatusWriter } = require('../lib/remote-submission-status');
const rootDeliveryRuntime = require('../lib/root-delivery-runtime');
const instanceIdentityAccess = require('../lib/instance-identity-access');
const {
  cloneAuthContextForWsTicket,
  parseScopedTokenEnv,
  revalidateResolvedEnvAuth,
  resolveAuthContext,
} = require('../lib/auth-context');
const { deriveRemoteCommandNamespace } = require('../lib/remote-command-context');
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
function createEnvStatusBroadcastRuntime(options = {}) {
  return createRemoteCommandRuntime({
    getDb: () => { throw new Error('status reads must not use the synchronous DB'); },
    runReadPoolOp: async () => [],
    getDbPath: () => '/fixture/status-read.db',
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
    ...options,
  });
}
function envStatusIdentity(auth, instanceId) {
  const namespace = deriveRemoteCommandNamespace(auth, instanceId);
  return {
    namespaceHash: namespace.namespaceHash,
    instanceId,
    action: 'session.send_message',
    sessionId: 'env-status-session',
    commandId: 'env-status-public-id',
    receiptId: `remote-v2:${'c'.repeat(64)}`,
  };
}
function broadcastEnvStatus(runtime, client, identity, sent) {
  return runtime.broadcastSubmissionStatus({
    identity,
    sessionId: identity.sessionId,
    status: 'queued',
    result: { ok: true, submission_id: identity.commandId },
    row: { message_type: 'session.send_message', session_id: identity.sessionId },
    clients: [client],
    send: (_client, encoded) => sent.push(JSON.parse(encoded)),
    redact: payload => payload,
  });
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
function blockerSource() {
  const start = server.indexOf('function _remoteTerminalSubmissionBlocker(');
  assert.ok(start >= 0, '_remoteTerminalSubmissionBlocker must exist');
  const end = server.indexOf('\nfunction ', start + 1);
  return server.slice(start, end);
}
// Brace-matched (not the loose indexOf-to-next-`function` slice `blockerSource()`
// uses above) so no trailing dead code can hide past the real closing brace.
function blockerBody() {
  return extractFunctionSource(server, '_remoteTerminalSubmissionBlocker', { kind: 'function' }).text;
}
// A top-level function of the composed logical server source, by name.
function fn(name) {
  return extractFunctionSource(server, name, { kind: 'function' }).text;
}
// The provider-waiting half of the blocker's gate, sliced from the SHIPPED logical
// source (the four small functions of server/parts/29-provider-waiting.js) rather than
// re-implemented here, so the launch-stamp / ready-composer generation semantics under test
// are the production ones. A session literal that must reach a later check therefore carries
// no launch stamp (the gate is not armed) or a ready-composer fact (the gate is satisfied).
function loadProviderWaitingSeam() {
  // The seam also carries `_providerComposerDrawnNow` -- the gate's live-PTY-tail
  // producer of the same fact -- so the sandbox supplies what ITS body really references (the idle-
  // notify tail map, the provider registry, the provider-id resolver, the diagnostic sink, and the
  // real startup-dialog guard `_markProviderComposerReady` reads). The tail map starts EMPTY, which
  // is the honest default for these literals: no session here has produced live PTY bytes.
  const ctx = {
    console, Number, Date,
    idleNotifyState: new Map(),
    getStateDetector: () => null,
    _providerIdFromCmd: () => '',
    recordSessionDiagnostic: () => {},
    inputReadiness: require('../lib/input-readiness'),
  };
  vm.createContext(ctx);
  vm.runInContext(
    `${fn('_providerComposerReadyGeneration')}\n${fn('_providerComposerReadyAt')}\n`
    + `${fn('_providerLaunchPendingGeneration')}\n${fn('_markProviderComposerReady')}\n`
    + `${fn('_providerComposerDrawnNow')}\n`
    + 'this.seam = { _providerLaunchPendingGeneration, _providerComposerDrawnNow };',
    ctx,
  );
  return ctx.seam;
}
// Sandbox carries only the identifiers the CURRENT blocker body actually
// references (after the busy-refusal removal: no statusHooks, no busy/screen-truth machinery) --
// an inert global here would silently stop proving anything the moment the
// source it was covering for gets deleted.
function loadBlocker(sandboxOverrides) {
  const ctx = Object.assign({
    _ownerRecovery: { assertAdmission() {}, admissionResult: () => null, rejectRequest: () => null },
    console,
    String,
    _isLiveTerminalSession: () => true,
    resumePolicyForAttempt: () => ({ inputChannel: 'composer' }),
    INPUT_READY_GATE_ENABLED: true,
    _remoteTerminalRequiresReadyPrompt: () => true,
    _isServerWaitingForInput: () => false,
    _standupWaitingReason: () => null,
    _standupIsBlockingWaitingReason: () => false,
    // The slash-command-mid-turn seam.
    // Real server.js reads ONLY the already-maintained
    // `session._lastActivelyGeneratingAt` timestamp via
    // `_sessionRecentlyGenerating` -- no raw-buffer parsing, no detector
    // invocation with side effects. Tests stub that seam directly.
    _sessionRecentlyGenerating: () => false,
    // The two module names the blocker body reads by their require-local
    // names (server/parts/14-record-runtime.js requires `./29-provider-waiting`
    // and `../../../tools/lib/input-readiness`). The gate is real here -- a session
    // literal that must reach a later check carries no launch stamp, or carries
    // the ready-composer fact for its own process generation.
    inputReadiness: { providerReadyGateEnabled: () => true },
    providerWaiting: loadProviderWaitingSeam(),
  }, sandboxOverrides || {});
  vm.runInNewContext(
    `${blockerBody()}\nthis._fn = _remoteTerminalSubmissionBlocker;`,
    ctx,
  );
  return ctx._fn;
}
// A live gap found on a dev instance: the REAL
// _sessionRecentlyGenerating seam, unstubbed. `/compact` submitted into an
// always-working fake Codex was typed instead of deferred because
// _lastActivelyGeneratingAt is only stamped by viewport-read callers (the
// idle-detect scan, the pre-submit read) that had not run yet for the
// session, while _lastBusyStatusAt (live-PTY-bytes busy evidence, refreshed
// ~every 5s) was already fresh. Fix: take the max of the two. Extracts the
// real function (not the blocker, which stubs this seam away) so a
// regression here cannot hide behind the blocker's own stub.
function loadSessionRecentlyGenerating(sandboxOverrides) {
  const { text: fnSource } = extractFunctionSource(server, '_sessionRecentlyGenerating', { kind: 'function' });
  const ctx = Object.assign({
    _ownerRecovery: { assertAdmission() {}, admissionResult: () => null, rejectRequest: () => null },
    console, Number, Math,
    _providerRunningHoldMsForSession: () => 15000,
  }, sandboxOverrides || {});
  vm.runInNewContext(`${fnSource}\nthis._fn = _sessionRecentlyGenerating;`, ctx);
  return ctx._fn;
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
test('status identity continuation stays pinned to original DB and session after native replacement', async (t) => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  instanceIdentityAccess.getCachedInstanceId = () => 'status-instance';
  const dbA = { name: 'A' };
  const dbB = { name: 'B' };
  const sessionA = { id: 'status-session-A' };
  const sessionB = { id: 'status-session-B' };
  let currentDb = dbA;
  let currentPath = '/A.db';
  const sessions = new Map([['status-session', sessionA]]);
  const identityEntered = deferred();
  const identityRelease = deferred();
  const identityPaths = [];
  const updates = [];
  const broadcasts = [];
  const counters = [];
  const runtimeResults = [];
  const diagnostics = [];
  const row = { message_id: `remote-v2:${'a'.repeat(64)}`, session_id: 'status-session',
    message_type: 'web.submit_prompt', status: 'queued_by_agent' };
  const identity = { instanceId: 'status-instance', sessionId: 'status-session', action: 'web.submit_prompt',
    commandId: 'status-public-id', receiptId: row.message_id };
  const identityRuntime = createRemoteCommandRuntime({
    getDb: () => { throw new Error('status identity must stay off the sync DB'); },
    getDbPath: () => currentPath,
    runReadPoolOp: async (_operation, payload) => {
      identityPaths.push(payload.dbPath);
      identityEntered.resolve();
      await identityRelease.promise;
      return identity;
    },
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
  });
  const writer = createRemoteSubmissionStatusWriter({
    getDb: () => currentDb,
    getDbPath: () => currentPath,
    getInstanceId: () => 'status-instance',
    getSession: id => sessions.get(id),
    updateRemoteSubmission: async (db, messageId, update) => {
      updates.push({ db, messageId, update });
      return { ...row, message_id: messageId, status: update.status, result: update.result };
    },
    publicSubmission: value => value,
    remoteSubmissionIdentity: (...args) => identityRuntime.remoteSubmissionIdentity(...args),
    broadcastSubmissionStatus: async () => broadcasts.push('private'),
    broadcastLegacyLoopbackStatus: () => broadcasts.push('legacy'),
    isWebPromptSubmission: value => value?.message_type === 'web.submit_prompt',
    submitterMap: new Map(),
    redact: value => value,
    buildPromptStatus: () => ({ status: 'queued' }),
    broadcastPromptStatus: () => ({ status: 'queued' }),
    counters: { increment: (...args) => counters.push(args) },
    runtimeResultForStatus: () => 'delivered',
    recordRuntimeInputResult: (...args) => runtimeResults.push(args),
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    send() {},
    clients: () => [],
    broadcastAll: () => broadcasts.push('all'),
    errorSink: { report() {} },
    isRootDeliveryJobLifetimeCurrent: rootDeliveryRuntime.isRootDeliveryJobLifetimeCurrent,
  });
  const pending = writer('status-session', row.message_id, 'queued_by_agent', { source: 'test' });
  await identityEntered.promise;
  currentDb = dbB;
  currentPath = '/B.db';
  sessions.set('status-session', sessionB);
  identityRelease.resolve();
  const result = await pending;
  assert.equal(result, null);
  assert.deepEqual(identityPaths, ['/A.db'], 'the identity read uses the captured A path');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].db, dbA, 'initial A update is the only write');
  assert.deepEqual(broadcasts, [], 'stale identity continuation sends no frames or bookkeeping');
  assert.deepEqual(counters, [], 'stale identity continuation does not increment status counters');
  assert.deepEqual(runtimeResults, [], 'stale identity continuation does not record a runtime result');
  assert.deepEqual(diagnostics, [], 'stale identity continuation does not record diagnostics');
  currentDb = dbA;
  currentPath = '/A.db';
  sessions.set('status-session', sessionA);
  await writer('status-session', row.message_id, 'queued_by_agent', { source: 'test' });
  assert.equal(broadcasts.includes('private'), true, 'current identity positive control broadcasts');
  assert.equal(counters.length, 1, 'current status increments its counter');
  assert.equal(runtimeResults.length, 1, 'current status records its runtime result');
  assert.equal(diagnostics.length, 1, 'current status records its diagnostic');
});
test('status writer denies explicit null, false, and zero lifetime values before effects', async () => {
  const db = {};
  const session = {};
  const effects = [];
  const writer = createRemoteSubmissionStatusWriter({
    getDb: () => db, getDbPath: () => '/explicit-lifetime.db', getInstanceId: () => 'explicit-lifetime-instance',
    getSession: () => session,
    updateRemoteSubmission: async () => { effects.push('update'); return null; },
    publicSubmission: value => value, remoteSubmissionIdentity: async () => null,
    broadcastSubmissionStatus: async () => effects.push('private'),
    broadcastLegacyLoopbackStatus: () => effects.push('legacy'),
    isWebPromptSubmission: () => false, submitterMap: new Map(), redact: value => value,
    buildPromptStatus: () => ({}), broadcastPromptStatus: () => ({}), counters: { increment() {} },
    runtimeResultForStatus: () => null, recordRuntimeInputResult() {}, recordSessionDiagnostic() {},
    send() {}, clients: () => [], broadcastAll() {}, errorSink: { report() {} },
    isRootDeliveryJobLifetimeCurrent: rootDeliveryRuntime.isRootDeliveryJobLifetimeCurrent,
  });
  for (const invalidLifetime of [null, false, 0]) {
    assert.equal(await writer('explicit-session', 'legacy-id', 'blocked', {}, invalidLifetime), null);
  }
  assert.deepEqual(effects, [], 'explicit invalid values do not fall back to the legacy status lane');
});
test('status writer keeps a held multi-client auth continuation stale after A is restored', async (t) => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  t.after(() => { instanceIdentityAccess.getCachedInstanceId = originalGetInstance; });
  const instanceId = 'status-multi-client-instance';
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const token = 'status-multi-client-token';
  const auth = cloneAuthContextForWsTicket(genuineEnvTicketAuth(token, 'status viewer', ['read']));
  const namespace = deriveRemoteCommandNamespace(auth, instanceId);
  const sessionId = 'status-multi-client-session';
  const receiptId = `remote-v2:${'e'.repeat(64)}`;
  const identity = { ...namespace, instanceId, action: 'web.submit_prompt', sessionId,
    commandId: 'status-multi-client-public-id', receiptId };
  const scopedTokens = parseScopedTokenEnv(JSON.stringify({ [token]: { label: 'status viewer', scopes: ['read'] } }));
  const dbA = {};
  const dbB = {};
  const sessionA = {};
  const sessionB = {};
  let currentDb = dbA;
  let currentPath = '/status-A.db';
  const sessions = new Map([[sessionId, sessionA]]);
  const entered = deferred();
  const release = deferred();
  t.after(() => { release.resolve(); });
  let validationCount = 0;
  let writerCurrent;
  const staleObservations = [];
  const sent = [];
  const counters = [];
  const runtimeResults = [];
  const diagnostics = [];
  const first = { readyState: 1, auth };
  const second = { readyState: 1, auth };
  const row = { message_id: receiptId, session_id: sessionId, message_type: 'web.submit_prompt', status: 'observing' };
  const runtime = createRemoteCommandRuntime({
    getDb: () => { throw new Error('status broadcast may not use the sync DB'); },
    getDbPath: () => currentPath,
    runReadPoolOp: async () => identity,
    resolveAuthContext: async () => null,
    readDeviceToken: async () => null,
    revalidateEnvAuth: async value => {
      validationCount += 1;
      if (validationCount === 3) {
        entered.resolve();
        await release.promise;
        currentDb = dbB;
        currentPath = '/status-B.db';
        sessions.set(sessionId, sessionB);
        staleObservations.push(writerCurrent());
        currentDb = dbA;
        currentPath = '/status-A.db';
        sessions.set(sessionId, sessionA);
        staleObservations.push(writerCurrent());
      }
      return revalidateResolvedEnvAuth(value, { scopedTokens });
    },
  });
  const writer = createRemoteSubmissionStatusWriter({
    getDb: () => currentDb, getDbPath: () => currentPath, getInstanceId: () => instanceId,
    getSession: id => sessions.get(id),
    updateRemoteSubmission: async (_db, id, update) => ({ ...row, message_id: id, status: update.status, result: update.result }),
    publicSubmission: value => runtime.publicSubmission(value),
    remoteSubmissionIdentity: (...args) => runtime.remoteSubmissionIdentity(...args),
    broadcastSubmissionStatus: args => {
      writerCurrent = args.isCurrent;
      return runtime.broadcastSubmissionStatus({ ...args,
        buildRootPromptStatus: () => ({ type: 'submit-prompt-status' }) });
    },
    broadcastLegacyLoopbackStatus() {}, isWebPromptSubmission: value => value?.message_type === 'web.submit_prompt',
    submitterMap: new Map(), redact: value => value, buildPromptStatus: () => ({ status: 'queued' }),
    broadcastPromptStatus: () => ({ status: 'queued' }), counters: { increment: (...args) => counters.push(args) },
    runtimeResultForStatus: () => 'delivered',
    recordRuntimeInputResult: (...args) => runtimeResults.push(args),
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    send: (client, encoded) => sent.push(`${client === first ? 'A' : 'B'}:${JSON.parse(encoded).type}`),
    clients: () => [first, second], broadcastAll() {}, errorSink: { report() {} },
    isRootDeliveryJobLifetimeCurrent: rootDeliveryRuntime.isRootDeliveryJobLifetimeCurrent,
  });
  const pending = writer(sessionId, receiptId, 'queued_by_agent', { source: 'http' });
  await entered.promise;
  assert.deepEqual(sent, ['A:remote-submission-status', 'A:submit-prompt-status'],
    'the first client finishes both authorized frames before second-client auth is held');
  release.resolve();
  assert.equal(await pending, null);
  assert.deepEqual(staleObservations, [false, false], 'first identity loss is sticky after exact A restoration');
  assert.deepEqual(sent, ['A:remote-submission-status', 'A:submit-prompt-status'],
    'restored A does not authorize frames to the later client');
  assert.deepEqual(counters, [], 'stale auth continuation does not increment status counters');
  assert.deepEqual(runtimeResults, [], 'stale auth continuation does not record a runtime result');
  assert.deepEqual(diagnostics, [], 'stale auth continuation does not record diagnostics');
  currentDb = dbA;
  currentPath = '/status-A.db';
  sessions.set(sessionId, sessionA);
  await writer(sessionId, receiptId, 'queued_by_agent', { source: 'http' });
  assert.equal(counters.length, 1, 'current auth continuation increments its status counter');
  assert.equal(runtimeResults.length, 1, 'current auth continuation records a runtime result');
  assert.equal(diagnostics.length, 1, 'current auth continuation records its diagnostic');
});
// Red fixture: the busy/ready status bus is not ownership evidence. The Claude Code TUI
// (and codex, opencode, ...) queue mid-turn input themselves -- a stale or even a
// live 'busy' status bus reading must never make the server refuse to type. Today
// (pre-fix) this fails with `session_busy` / `status_bus_busy`; after the fix deletes
// the busy block, the blocker returns null (ownership-only verdicts survive).
test('bus busy + Claude compaction spinner is not a refusal', () => {
  const blocker = loadBlocker();
  // A real busy session still carries these stamps; the blocker must not read
  // them at all anymore (that's what the source gate below pins).
  const session = {
    _providerId: 'claude',
    _lastBusyStatusAt: Date.now(),
    _lastActivelyGeneratingAt: Date.now(),
    // This session is long-running enough to have drawn its composer, so
    // the provider-ready gate is not what this test is about.
    _providerComposerReadyAt: 1,
  };
  const result = blocker('sess-1', session, Date.now());
  assert.strictEqual(result, null);
});
// Source gate, extended for the slash-command deferral: the blocker body must
// carry NO evidence of the deleted busy-refusal machinery, and every error code
// it can still return must be an ownership verdict OR the new
// command_deferred_until_idle deferral (a slash command ALONE waits for
// idle; it is not a busy refusal, since it is auto-retried, same as the other
// ownership-transient reasons).
test('the blocker body contains no busy-refusal machinery and only ownership error codes', () => {
  const body = blockerBody();
  for (const banned of [
    'session_busy',
    'getState(',
    '_lastBusyStatusAt',
    '_lastSuppressedBusyStatusAt',
    '_lastReadyComposerAt',
    'readyComposerOutranksBusyEvidence',
  ]) {
    assert.ok(!body.includes(banned), `blocker body must not contain "${banned}"`);
  }
  const allowedErrors = new Set([
    'session_not_live',
    'session_input_in_flight',
    'session_resume_not_ready',
    'session_waiting_for_approval',
    'session_waiting_on_notice',
    'command_deferred_until_idle',
    // The provider-not-ready deferral (a session whose agent TUI has not
    // drawn its composer yet) -- retryable, nothing written to the PTY.
    'provider_not_ready',
    // the lead-model-switch deferral: retryable, nothing written; the switch's in-flight
    // request record is the settle signal (lib/root-prompt-flow.js PREFLIGHT_RETRYABLE).
    'lead_model_switching',
  ]);
  const errorLiteralRe = /error:\s*'([^']*)'/g;
  let match;
  let found = 0;
  while ((match = errorLiteralRe.exec(body)) !== null) {
    found += 1;
    assert.ok(allowedErrors.has(match[1]), `unexpected error literal "${match[1]}" in blocker body`);
  }
  assert.ok(found > 0, 'expected at least one error literal in the blocker body');
});
test('no blocker copy claims CTM queued something it did not queue', () => {
  assert.doesNotMatch(server, /kept this phone reply queued/,
    'the server must not tell any surface its reply was queued — nothing queues a blocked submission');
  assert.doesNotMatch(server, /CTM kept the reply queued/);
});
// Claude Code mishandles a `/compact` queued mid-turn
// (anthropic issue #92478) -- a slash command ALONE (never plain text) must
// wait for idle. Ownership checks (session_not_live/in_flight/resume/approval)
// all pass here; only the generating-detector seam decides.
test('a slash command mid-turn is deferred until idle', () => {
  const blocker = loadBlocker({ _sessionRecentlyGenerating: () => true });
  // The composer is up, so the provider-ready gate passes and the
  // slash-command deferral is the verdict under test.
  const session = { _providerId: 'claude', _providerComposerReadyAt: 1 };
  const result = blocker('sess-1', session, Date.now(), { text: '/compact' });
  // Not deepStrictEqual: `result` is a plain object literal built inside the
  // vm sandbox, so it carries that realm's Object.prototype -- structurally
  // identical but never reference-equal to a main-realm literal.
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'command_deferred_until_idle');
  assert.strictEqual(result.reason, 'slash_command_mid_turn');
  assert.strictEqual(result.retryable, true);
  assert.strictEqual(result.message, 'The agent is mid-turn; CTM will send this command when it goes idle.');
});
test('plain text mid-turn is never deferred', () => {
  const blocker = loadBlocker({ _sessionRecentlyGenerating: () => true });
  const session = { _providerId: 'claude', _providerComposerReadyAt: 1 };
  const result = blocker('sess-1', session, Date.now(), { text: 'hello' });
  assert.strictEqual(result, null);
});
test('a slash command on an idle session is never deferred', () => {
  const blocker = loadBlocker({ _sessionRecentlyGenerating: () => false });
  const session = { _providerId: 'claude', _providerComposerReadyAt: 1 };
  const result = blocker('sess-1', session, Date.now(), { text: '/compact' });
  assert.strictEqual(result, null);
});
// The new provider-ready gate itself. A session THIS CTM process just launched whose agent
// TUI has not drawn its composer -- the launch stamp from the committed-PTY spawn
// boundary is present, no `_providerComposerReadyAt` stamp, no live-composer
// evidence from a restore (`_resumeLiveComposerSeenAt`) -- must be refused, and the
// refusal must be retryable: nothing was written to the PTY, so the existing
// re-drive loops may re-run this exact submission once the ready transition fires.
// (The gate is keyed on the LAUNCH, not on the absence of the
// ready-composer fact, so a PTY that merely survived a CTM restart is not refused
// forever -- see tests/provider-ready-gate.test.js.)
test('a session CTM just launched with no ready-composer fact is refused provider_not_ready (retryable)', () => {
  const blocker = loadBlocker();
  const result = blocker('sess-1', {
    _providerId: 'claude',
    _launchPlanGeneration: 7,
    _providerLaunchPendingGeneration: 7,
  }, Date.now(), { text: 'hello' });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'provider_not_ready');
  assert.strictEqual(result.reason, 'provider_not_ready');
  assert.strictEqual(result.retryable, true);
  assert.strictEqual(result.message, 'The agent is still starting; CTM will send this when its prompt is ready.');
});
// A PTY CTM never launched -- one that survived a CTM
// restart and was reattached, so no launch stamp from this process exists and its
// in-memory ready-composer fact is gone -- is NOT refused. Its gate window is over.
test('a reattached survivor session with no launch stamp is never refused', () => {
  const blocker = loadBlocker();
  const result = blocker('sess-1', {
    _providerId: 'claude',
    _launchPlanGeneration: 7,
    status: 'idle',
  }, Date.now(), { text: 'hello' });
  assert.strictEqual(result, null);
});
test('a fresh _lastBusyStatusAt alone counts as recently generating (real seam)', () => {
  const isRecentlyGenerating = loadSessionRecentlyGenerating();
  const now = 1_000_000;
  const session = { _lastActivelyGeneratingAt: 0, _lastBusyStatusAt: now - 2000 };
  assert.strictEqual(isRecentlyGenerating(session, now), true,
    'a fresh live-PTY busy stamp must count even when the viewport-read stamp never fired');
});
test('a stale _lastBusyStatusAt (and no _lastActivelyGeneratingAt) does not count', () => {
  const isRecentlyGenerating = loadSessionRecentlyGenerating();
  const now = 1_000_000;
  const session = { _lastActivelyGeneratingAt: 0, _lastBusyStatusAt: now - 20000 };
  assert.strictEqual(isRecentlyGenerating(session, now), false);
});
test('the max of both stamps is used, not either one alone', () => {
  const isRecentlyGenerating = loadSessionRecentlyGenerating();
  const now = 1_000_000;
  // _lastActivelyGeneratingAt is stale, _lastBusyStatusAt is fresh -> still generating.
  assert.strictEqual(
    isRecentlyGenerating({ _lastActivelyGeneratingAt: now - 20000, _lastBusyStatusAt: now - 2000 }, now),
    true,
  );
  // _lastActivelyGeneratingAt is fresh, _lastBusyStatusAt is stale -> still generating.
  assert.strictEqual(
    isRecentlyGenerating({ _lastActivelyGeneratingAt: now - 2000, _lastBusyStatusAt: now - 20000 }, now),
    true,
  );
  // Both stale -> not generating.
  assert.strictEqual(
    isRecentlyGenerating({ _lastActivelyGeneratingAt: now - 20000, _lastBusyStatusAt: now - 30000 }, now),
    false,
  );
});
// End-to-end through the real blocker (no stub on _sessionRecentlyGenerating
// this time): a fresh busy-status stamp alone must defer a slash command.
test('a slash command mid-turn is deferred by a fresh busy-status stamp alone, through the real blocker', () => {
  const start = server.indexOf('function _remoteTerminalSubmissionBlocker(');
  const end = server.indexOf('\nfunction ', start + 1);
  const blockerSrc = server.slice(start, end);
  const sessionRecentlyGeneratingSrc = extractFunctionSource(server, '_sessionRecentlyGenerating', { kind: 'function' }).text;
  const ctx = Object.assign({
    _ownerRecovery: { assertAdmission() {}, admissionResult: () => null, rejectRequest: () => null },
    console, String, Number, Math,
    _isLiveTerminalSession: () => true,
    resumePolicyForAttempt: () => ({ inputChannel: 'composer' }),
    INPUT_READY_GATE_ENABLED: true,
    _remoteTerminalRequiresReadyPrompt: () => true,
    _isServerWaitingForInput: () => false,
    _standupWaitingReason: () => null,
    _standupIsBlockingWaitingReason: () => false,
    _providerRunningHoldMsForSession: () => 15000,
    // The blocker's two module names (see loadBlocker).
    inputReadiness: { providerReadyGateEnabled: () => true },
    providerWaiting: loadProviderWaitingSeam(),
  });
  vm.runInNewContext(
    `${sessionRecentlyGeneratingSrc}\n${blockerSrc}\nthis._fn = _remoteTerminalSubmissionBlocker;`,
    ctx,
  );
  const now = Date.now();
  const session = { _providerId: 'claude', _lastActivelyGeneratingAt: 0, _lastBusyStatusAt: now - 2000,
    _providerComposerReadyAt: 1 };
  const result = ctx._fn('sess-1', session, now, { text: '/compact' });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'command_deferred_until_idle');
  assert.strictEqual(result.reason, 'slash_command_mid_turn');
});
test('the not-ready blocker says what CTM actually did', () => {
  const blocker = blockerSource();
  assert.match(blocker, /This session is still restoring, so CTM did not type into it yet\./);
});
test('transient blockers are retryable; blockers needing user action are not', () => {
  const blocker = blockerSource();
  const clause = (reason) => {
    const at = blocker.indexOf(reason);
    assert.ok(at >= 0, `blocker for ${reason} must exist`);
    // The enclosing return object: back up to its opening brace.
    return blocker.slice(blocker.lastIndexOf('return {', at), at);
  };
  assert.match(clause('resumePolicy.inputChannel'), /retryable: true/);
  assert.match(clause("'Another prompt is already being delivered"), /retryable: true/);
  // An approval/choice needs the user to answer the prompt first — re-sending the
  // same text cannot succeed, so it must not advertise itself as retryable.
  assert.doesNotMatch(clause("'session_waiting_for_approval'"), /retryable: true/);
  assert.doesNotMatch(clause("'session_not_live'"), /retryable: true/);
});
test('retryable reaches the client over the wire and onto the record', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rootFlowSource = fs.readFileSync(path.join(ROOT, 'lib', 'root-prompt-flow.js'), 'utf8');
  const safeResultSource = extractFunctionSource(rootFlowSource, 'safeResult', { kind: 'function' }).text;
  const context = { promptSubmissionContract: require('../lib/prompt-submission-contract') };
  context._deps = context; // moved bodies read their server.js deps as `_deps.<name>`
  vm.createContext(context);
  vm.runInContext(`${safeResultSource}\nthis.map = safeResult;`, context);
  const result = context.map({ ok: false, status: 'blocked', code: 'session_input_in_flight',
    reason: 'session_input_in_flight', retryable: true, source: 'http' }, 'public-id', 'session-id', 'http');
  assert.equal(result.retryable, true, 'the actual Root response mapper preserves the preflight verdict');
  assert.equal(result.status, 'blocked');
  assert.equal(result.clientMessageId, 'public-id');
  const mappedRecord = require('../lib/prompt-submission-contract').publicSubmissionStatus('blocked', result);
  assert.equal(mappedRecord.retryable, true, 'the shared status projection carries the same verdict');
  const manager = submissionClient.createManager({
    createId: () => 'public-id',
    getSessionType: () => 'claude',
    transport: () => true,
  });
  t.after(() => manager.dispose());
  const pending = manager.submit('session-id', 'retry flag proof');
  manager.handleStatus(result);
  await pending;
  assert.equal(manager.records.get('public-id').retryable, true,
    'the client record exposes the actual mapped verdict');
  manager.handleStatus({ clientMessageId: 'public-id', status: 'blocked' });
  assert.equal(manager.records.get('public-id').retryable, true,
    'a duplicate reply lacking the field preserves the earlier verdict');
  manager.handleStatus({ ...result, retryable: false, recoveryAction: 'review' });
  assert.equal(manager.records.get('public-id').retryable, false,
    'an explicit false is authoritative even when the reason code is unchanged');
});
test('a retryable queue-panel send is never retired as failed', () => {
  // The no-busy-refusal fix went further than
  // the old silent-revert-to-pending fix: a failed send is NEVER a terminal
  // state a user has to notice and manually retry, retryable or not -- it
  // always lands back on 'pending' (Send Next scans it again with the same
  // submission identity) with `lastAttempt` recording what happened, for
  // display only.
  const retryableItem = {
    id: 'item-1',
    status: 'confirming',
    _submissionClientMessageId: 'submission-1',
  };
  const retryable = submissionReconcile.reconcileSubmissionStatus([retryableItem], {
    itemId: 'item-1',
    clientMessageId: 'submission-1',
    status: 'failed',
    retryable: true,
  });
  assert.equal(retryable.changed, true);
  assert.equal(retryableItem.status, 'pending');
  assert.equal(retryableItem.lastAttempt.outcome, 'failed');
  assert.equal(retryableItem.lastAttempt.retryable, true);

  const failedItem = {
    id: 'item-2',
    status: 'confirming',
    _submissionClientMessageId: 'submission-2',
  };
  submissionReconcile.reconcileSubmissionStatus([failedItem], {
    itemId: 'item-2',
    clientMessageId: 'submission-2',
    status: 'failed',
    retryable: false,
  });
  assert.equal(failedItem.status, 'pending');
  assert.equal(failedItem.lastAttempt.outcome, 'failed');
  assert.equal(failedItem.lastAttempt.retryable, false);

  const reconcileAt = dashboard.indexOf('function qpReconcileSubmissionMessage(');
  assert.ok(reconcileAt >= 0, 'queue-panel reconciliation wiring must exist');
  assert.match(
    dashboard.slice(reconcileAt, reconcileAt + 700),
    /retryable: message\.retryable === true/,
    'the dashboard must forward the server verdict into the shared behavioral contract',
  );
});
test('GET runtime lists scoped submissions through its current namespace and route revalidation', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  instanceIdentityAccess.getCachedInstanceId = () => 'truth-runtime-instance';
  const nativeDb = {};
  const publicId = 'truth-carried-public-id';
  const receiptId = `remote-v2:${'a'.repeat(64)}`;
  const sourceRows = [{
    message_id: receiptId, session_id: 'truth-session', device_id: 'truth-device',
    message_type: 'session.send_message', text_hash: 'truth-hash', status: 'queued',
    result: { submission_id: publicId },
    _remoteCommand: {
      receiptId, namespaceHash: '1'.repeat(64), commandId: publicId,
      instanceId: 'truth-runtime-instance', action: 'session.activate.carried_input', sessionId: 'truth-session',
    },
  }];
  const auth = { authenticated: true, source: 'loopback', isLoopback: true, scopes: new Set(['read']) };
  let reads = 0;
  let authResolutions = 0;
  let sent;
  let healed;
  const runtime = createRemoteCommandRuntime({
    getDb: () => nativeDb,
    runReadPoolOp: async (operation, payload) => {
      assert.equal(operation, 'listScopedRemoteSubmissions');
      reads += 1;
      assert.equal(payload.instanceId, 'truth-runtime-instance');
      assert.equal(payload.sessionId, 'truth-session');
      assert.match(payload.namespaceHash, /^[a-f0-9]{64}$/u);
      return sourceRows;
    },
    getDbPath: () => '/fixture/readonly.db',
    resolveAuthContext: async () => { authResolutions += 1; return auth; },
    readDeviceToken: async () => null,
  });
  const order = [];
  let failedHealSent;
  try {
    await runtime.handleSubmissionsGet({
      req: { method: 'GET' },
      url: new URL('http://localhost/api/remote/submissions'),
      sessionId: 'truth-session', sinceMs: 0, limit: 20,
      sendJson: (status, payload) => { order.push('reply'); sent = { status, payload }; },
      formatSubmission: runtime.publicSubmission,
      healBeforeReply: async (rows) => {
        healed = rows;
        order.push('heal-start');
        await new Promise(resolve => setImmediate(resolve));
        order.push('heal-done');
        // The store returns the rewritten row without the read's scoped identity.
        return rows.map(({ _remoteCommand, ...row }) => ({ ...row, status: 'durable_user_message_seen' }));
      },
    });
    await runtime.handleSubmissionsGet({
      req: { method: 'GET' },
      url: new URL('http://localhost/api/remote/submissions'),
      sessionId: 'truth-session', sinceMs: 0, limit: 20,
      sendJson: (status, payload) => { failedHealSent = { status, payload }; },
      formatSubmission: runtime.publicSubmission,
      healBeforeReply: async () => { throw new Error('heal exploded'); },
    });
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
  assert.equal(reads, 2);
  assert.equal(authResolutions, 4, 'the HTTP context is revalidated after each read-pool await');
  assert.deepEqual(order, ['heal-start', 'heal-done', 'reply'], 'no pre-heal row is ever replied');
  assert.equal(sent.status, 200);
  assert.equal(sent.payload.submissions.length, 1);
  assert.equal(sent.payload.submissions[0].message_id, publicId);
  assert.equal(sent.payload.submissions[0].message_type, 'session.send_message');
  assert.equal(sent.payload.submissions[0].status, 'durable_user_message_seen', 'the answer carries the healed row');
  assert.doesNotMatch(JSON.stringify(sent.payload), /remote-v2:/u);
  assert.equal(healed, sourceRows, 'the heal receives the original internal rows');
  assert.equal(failedHealSent.status, 200, 'a heal failure is non-fatal');
  assert.equal(failedHealSent.payload.submissions[0].message_id, publicId);
  assert.equal(failedHealSent.payload.submissions[0].status, 'queued', 'a failed heal answers the unhealed rows');

  const start = server.indexOf("if (url.pathname === '/api/remote/submissions'");
  assert.ok(start >= 0, 'the submissions route must exist');
  const handler = server.slice(start, server.indexOf("if (url.pathname === '/api/remote/pairing-claims'", start));
  assert.match(handler, /_remoteCommandRuntime\.handleSubmissionsGet\(/);
  assert.match(handler, /formatSubmission:\s*(?:_deps\.)?_remoteSubmissionPublic/u); // the route body lives in lib/api/remote-sessions.js
  assert.doesNotMatch(handler, /remoteRelayStore\.listRemoteSubmissions\(db/);
  // The heal WRITES rows, so it runs outside the zone; it is handed to the scoped runtime as the
  // pre-reply hook (awaited BEFORE the answer, proven above), never a deferred second path.
  assert.match(handler, /healBeforeReply:\s*async \(submissions, originalScope\) =>/);
  assert.match(handler, /await (?:_deps\.)?_mainDbCensus\.runOutsideRequestZone\(\(\) => (?:_deps\.)?_healRemoteSubmissionRows\(submissions, healingScope\)\)/);
  assert.doesNotMatch(handler, /afterSend|setImmediate/);
  assert.match(handler, /\[remote-submissions\] heal failed:/);
});
test('ENV STATUS recipients use the exact current credential and current read scope', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'env-status-current-instance';
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const token = 'runtime-status-env-credential';
  const otherToken = 'runtime-status-other-credential';
  const originalAuth = genuineEnvTicketAuth(token, 'same display', ['read']);
  const socketAuth = cloneAuthContextForWsTicket(originalAuth);
  const identity = envStatusIdentity(socketAuth, instanceId);
  let scopedTokens = parseScopedTokenEnv(JSON.stringify({
    [token]: { label: 'same display', scopes: ['read'] },
  }));
  const refreshed = [];
  const auditActions = [];
  const runtime = createEnvStatusBroadcastRuntime({
    revalidateEnvAuth: auth => {
      const result = revalidateResolvedEnvAuth(auth, { scopedTokens });
      refreshed.push(result);
      return result;
    },
    reportAuditFailure: (_error, action) => auditActions.push(action),
  });
  const client = { readyState: 1, auth: socketAuth };
  const sent = [];
  try {
    await broadcastEnvStatus(runtime, client, identity, sent);
    assert.equal(sent.length, 1, 'current configured ENV credential with read scope receives STATUS');
    assert.equal(refreshed[0].tokenLabel, 'same display');
    assert.equal(refreshed[0].scopes.has('read'), true);
    assert.doesNotMatch(JSON.stringify(sent[0]), /runtime-status-env-credential|remote-v2:|namespaceHash/u);

    socketAuth.scopes.add('admin');
    scopedTokens = parseScopedTokenEnv(JSON.stringify({
      [token]: { label: 'current label', scopes: ['respond'] },
    }));
    await broadcastEnvStatus(runtime, client, identity, sent);
    assert.equal(sent.length, 1, 'removed read scope denies STATUS despite cached or caller-added admin');
    assert.equal(refreshed[1].tokenLabel, 'current label');
    assert.deepEqual(refreshed[1].scopes, new Set(['respond']));

    scopedTokens = parseScopedTokenEnv(JSON.stringify({
      [otherToken]: { label: 'current label', scopes: ['read'] },
    }));
    await broadcastEnvStatus(runtime, client, identity, sent);
    assert.equal(sent.length, 1, 'matching display metadata with a different configured secret cannot receive STATUS');
    assert.equal(refreshed[2], null);

    const missingCallback = createEnvStatusBroadcastRuntime();
    await broadcastEnvStatus(missingCallback, client, identity, sent);
    assert.equal(sent.length, 1, 'missing ENV revalidator fails closed');

    const failedCallback = createEnvStatusBroadcastRuntime({
      revalidateEnvAuth: async () => { throw new Error('private token detail'); },
      reportAuditFailure: (_error, action) => auditActions.push(action),
    });
    await broadcastEnvStatus(failedCallback, client, identity, sent);
    assert.equal(sent.length, 1, 'revalidation errors fail closed');
    assert.ok(auditActions.includes('remote-command-env-socket-auth'));
    assert.equal(JSON.stringify(auditActions).includes('private token detail'), false);
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('held ENV STATUS revalidation cannot follow a changed socket actor or instance', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  let actualInstance = 'env-status-held-instance';
  instanceIdentityAccess.getCachedInstanceId = () => actualInstance;
  const token = 'runtime-held-status-env-credential';
  const otherToken = 'runtime-held-status-other-credential';
  const originalAuth = genuineEnvTicketAuth(token, 'same display', ['read']);
  const socketAuth = cloneAuthContextForWsTicket(originalAuth);
  const otherAuth = cloneAuthContextForWsTicket(genuineEnvTicketAuth(otherToken, 'other display', ['read']));
  const identity = envStatusIdentity(socketAuth, actualInstance);
  const scopedTokens = parseScopedTokenEnv(JSON.stringify({ [token]: { label: 'same display', scopes: ['read'] } }));
  const gates = [deferred(), deferred()];
  const started = [deferred(), deferred()];
  let validationIndex = 0;
  const runtime = createEnvStatusBroadcastRuntime({
    revalidateEnvAuth: async auth => {
      const index = validationIndex;
      validationIndex += 1;
      started[index].resolve();
      await gates[index].promise;
      return revalidateResolvedEnvAuth(auth, { scopedTokens });
    },
  });
  const client = { readyState: 1, auth: socketAuth };
  const sent = [];
  try {
    const actorHeld = broadcastEnvStatus(runtime, client, identity, sent);
    await started[0].promise;
    client.auth = otherAuth;
    gates[0].resolve();
    await actorHeld;
    assert.equal(sent.length, 0, 'held old auth cannot be retargeted to a new socket actor');

    client.auth = socketAuth;
    const instanceHeld = broadcastEnvStatus(runtime, client, identity, sent);
    await started[1].promise;
    actualInstance = 'env-status-replaced-instance';
    gates[1].resolve();
    await instanceHeld;
    assert.equal(sent.length, 0, 'a changed actual instance after the auth await suppresses STATUS');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('ENV STATUS delivery rechecks the actual instance after the auth helper await', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const expectedInstance = 'env-status-pre-send-instance';
  let actualInstance = expectedInstance;
  const token = 'runtime-pre-send-env-credential';
  const originalAuth = genuineEnvTicketAuth(token, 'display', ['read']);
  const socketAuth = cloneAuthContextForWsTicket(originalAuth);
  const identity = envStatusIdentity(socketAuth, expectedInstance);
  const scopedTokens = parseScopedTokenEnv(JSON.stringify({ [token]: { label: 'display', scopes: ['read'] } }));
  const runtime = createEnvStatusBroadcastRuntime({
    revalidateEnvAuth: auth => revalidateResolvedEnvAuth(auth, { scopedTokens }),
  });
  const client = { readyState: 1, auth: socketAuth };
  const sent = [];
  try {
    instanceIdentityAccess.getCachedInstanceId = () => actualInstance;
    await broadcastEnvStatus(runtime, client, identity, sent);
    assert.equal(sent.length, 1, 'a current ENV recipient provides the positive delivery control');

    sent.length = 0;
    let transitionOccurred = false;
    instanceIdentityAccess.getCachedInstanceId = () => actualInstance;
    const pendingBroadcast = broadcastEnvStatus(runtime, client, identity, sent);
    queueMicrotask(() => {
      actualInstance = 'env-status-replaced-after-helper';
      transitionOccurred = true;
    });
    await pendingBroadcast;
    assert.equal(transitionOccurred, true, 'the instance changes between helper approval and outer delivery');
    assert.equal(actualInstance, 'env-status-replaced-after-helper');
    assert.equal(sent.length, 0, 'a STATUS frame for the old instance must not be emitted');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('Root private submission STATUS projects identity and sends both scoped frames to the current local socket', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'root-status-instance';
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const { auth, identity } = localRootStatusFixture(instanceId);
  const runtime = createFreshRootAuthorizationRuntime({
    validateLoopbackSocket: client => client._ctmRequest?.socket?.remoteAddress === '127.0.0.1',
  });
  const client = { readyState: 1, auth, _ctmRequest: { socket: { remoteAddress: '127.0.0.1' } } };
  const sent = [];
  try {
    await broadcastRootStatus(runtime, client, identity, sent);
    assert.deepEqual(sent.map(frame => frame.type), ['remote-submission-status', 'submit-prompt-status']);
    for (const frame of sent) {
      assert.doesNotMatch(JSON.stringify(frame), /remote-v2:/u);
      if (frame.type === 'submit-prompt-status') assert.equal(frame.clientMessageId, identity.commandId);
      const payload = frame.result || frame.details;
      assert.equal(payload.clientMessageId, identity.commandId);
      assert.equal(payload.inputId, `web:${identity.commandId}`);
      assert.equal(payload.text, 'root prompt text stays byte equal');
    }
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});
test('Root status companion frame uses the current read-only ENV credential without submit-prompt write scope', async () => {
  const originalGetInstance = instanceIdentityAccess.getCachedInstanceId;
  const instanceId = 'root-status-read-env-instance';
  instanceIdentityAccess.getCachedInstanceId = () => instanceId;
  const token = 'root-status-read-env-token';
  const auth = cloneAuthContextForWsTicket(genuineEnvTicketAuth(token, 'read-only viewer', ['read']));
  const namespace = deriveRemoteCommandNamespace(auth, instanceId);
  const identity = {
    ...namespace, instanceId, action: 'web.submit_prompt', sessionId: 'root-status-read-env-session',
    commandId: 'root-status-read-env-public-id', receiptId: `remote-v2:${'c'.repeat(64)}`,
  };
  const scopedTokens = parseScopedTokenEnv(JSON.stringify({
    [token]: { label: 'read-only viewer', scopes: ['read'] },
  }));
  const runtime = createFreshRootAuthorizationRuntime({
    revalidateEnvAuth: value => revalidateResolvedEnvAuth(value, { scopedTokens }),
  });
  const client = { readyState: 1, auth };
  const sent = [];
  try {
    await broadcastRootStatus(runtime, client, identity, sent);
    assert.deepEqual(sent.map(frame => frame.type), ['remote-submission-status', 'submit-prompt-status'],
      'fresh read authorization is sufficient for both private status frames');
  } finally {
    instanceIdentityAccess.getCachedInstanceId = originalGetInstance;
  }
});

// ---------------------------------------------------------------------------
// A refused WS submit-prompt ALWAYS answers its sender.
//
// The reply guard ran the SAME context check that had just refused the admission,
// so a refused prompt produced NO submit-prompt-status frame at all: the browser
// sits at "Sending prompt..." and only resolves at the 600 s attention cap, the
// toast stuck at "Sending prompt..." with the refusal logged once on the server.
//
// The harness stubs every seam a refused admission must never reach, so a frame
// can only come from the reply path under test.
function refusedRootFlowHarness({ freshContext, captureTerminalTarget, readyState = 1,
  authenticated = true } = {}) {
  const frames = [];
  const scope = {
    databaseHandle: { prepare() {} },
    dbPath: '/fixture/refused-root-prompt.db',
    instanceId: 'refused-root-prompt-instance',
    isCurrent: () => true,
    parent: { execute: async () => { throw new Error('a refused admission never reaches the parent'); } },
    deliveryFor: () => null,
  };
  const never = (what) => () => { throw new Error(`a refused admission never ${what}`); };
  const flow = createRootPromptFlow({
    commandRuntime: { captureRootPromptCoordinator: () => scope, freshRootPromptContext: freshContext },
    getDb: () => scope.databaseHandle,
    getInstanceId: () => scope.instanceId,
    runReadPoolOp: async () => [],
    captureTerminalTarget,
    createSubmissionRecord: never('records a submission'),
    runtimeInputBase: (_sid, _session, input) => input,
    recordRuntimeAccepted: never('accepts runtime input'),
    preflight: () => null,
    buildWritePayload: (_session, text) => text,
    deliverTerminal: never('delivers to a terminal'),
    storeStatus: async () => {},
    markUnresolved: async () => {},
    sendWsJson: (_ws, frame) => frames.push(frame),
    maxPromptBytes: 4096,
  });
  return { flow, frames, client: { readyState, auth: { authenticated } } };
}

// The refusal the admission logs: its auth step refuses the relaying
// hub with the same code the reply guard then re-checks (and fails).
function refusingHarness(options = {}) {
  return refusedRootFlowHarness({
    freshContext: async () => ({ ok: false, code: 'unauthorized', status: 401 }),
    captureTerminalTarget: () => { throw new Error('a refused admission never captures a terminal'); },
    ...options,
  });
}

test('a refused WS submit on an open authenticated socket emits exactly one blocked frame', async () => {
  const { flow, frames, client } = refusingHarness();
  const result = await flow.submitWs(client, 'refused-session', 'hello', {
    clientMessageId: 'refused-public-id', source: 'queue-panel',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unauthorized');
  assert.equal(result.status, 'blocked');
  assert.equal(frames.length, 1, 'the refusal answers its sender exactly once');
  assert.deepEqual(frames[0], {
    type: 'submit-prompt-status', id: 'refused-session', clientMessageId: 'refused-public-id',
    status: 'blocked', signal: '', reason: '', source: 'queue-panel', code: 'unauthorized',
    retryable: false, recoveryAction: 'none',
    message: "The session's machine refused this sender (unauthorized). Nothing was sent.",
  });
  assert.doesNotMatch(JSON.stringify(frames), /remote-v2:/u, 'no session/receipt data rides the refusal frame');
});

test('an unmapped refusal code falls back to the one fixed sentence', async () => {
  const { flow, frames, client } = refusedRootFlowHarness({
    freshContext: async () => ({ ok: false, code: 'session_not_live', status: 403 }),
    captureTerminalTarget: () => { throw new Error('a refused admission never captures a terminal'); },
  });
  const result = await flow.submitWs(client, 'refused-session', 'hello', {
    clientMessageId: 'refused-unmapped-id', source: 'queue-panel',
  });
  assert.equal(result.code, 'session_not_live');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].code, 'session_not_live');
  assert.equal(frames[0].message,
    "The session's machine refused this prompt (session_not_live). Nothing was sent.");
});

test('the same refusal on a socket that is not open emits nothing', async () => {
  for (const readyState of [0, 2, 3]) {
    const { flow, frames, client } = refusingHarness({ readyState });
    const result = await flow.submitWs(client, 'refused-session', 'hello', {
      clientMessageId: 'refused-closed-id', source: 'queue-panel',
    });
    assert.equal(result.ok, false, `readyState ${readyState}: still a refusal`);
    assert.deepEqual(frames, [], `readyState ${readyState}: a non-open socket is never written to`);
  }
});

test('the same refusal on an unauthenticated socket emits nothing', async () => {
  const { flow, frames, client } = refusingHarness({ authenticated: false });
  const result = await flow.submitWs(client, 'refused-session', 'hello', {
    clientMessageId: 'refused-unauthenticated-id', source: 'queue-panel',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unauthorized');
  assert.deepEqual(frames, [], 'an unauthenticated socket is told nothing');
});

test('the authorized reply path keeps its existing single frame', async () => {
  const instanceId = 'authorized-root-prompt-instance';
  const namespace = { instanceId, namespaceHash: 'a'.repeat(64) };
  const frames = [];
  const scope = {
    databaseHandle: { prepare() {} }, dbPath: '/fixture/authorized-root-prompt.db', instanceId,
    isCurrent: () => true,
    parent: { execute: async () => { throw new Error('wrong_transport stops before Root dispatch'); } },
    deliveryFor: () => null,
  };
  const flow = createRootPromptFlow({
    commandRuntime: {
      captureRootPromptCoordinator: () => scope,
      freshRootPromptContext: async (_client, expected) => ({
        ok: true, namespace: expected || namespace, actualInstanceId: instanceId,
      }),
    },
    getDb: () => scope.databaseHandle,
    getInstanceId: () => instanceId,
    runReadPoolOp: async () => [],
    captureTerminalTarget: () => ({ session: { type: 'memda' }, isCurrent: () => true }),
    createSubmissionRecord: async () => { throw new Error('wrong_transport stops before recording'); },
    runtimeInputBase: (_sid, _session, input) => input,
    recordRuntimeAccepted: async () => { throw new Error('wrong_transport stops before acceptance'); },
    preflight: () => null, buildWritePayload: (_session, text) => text,
    deliverTerminal: async () => { throw new Error('wrong_transport stops before delivery'); },
    storeStatus: async () => {}, markUnresolved: async () => {},
    sendWsJson: (_ws, frame) => frames.push(frame), maxPromptBytes: 4096,
  });
  const result = await flow.submitWs({ readyState: 1, auth: { authenticated: true } }, 'authorized-session',
    'hello', { clientMessageId: 'authorized-public-id', source: 'prompts-tab' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'wrong_transport');
  assert.deepEqual(frames, [{
    type: 'submit-prompt-status', id: 'authorized-session', clientMessageId: 'authorized-public-id',
    status: 'blocked', signal: '', reason: '', source: 'prompts-tab', code: 'wrong_transport',
    retryable: false, recoveryAction: 'none',
  }], 'the authorized branch keeps exactly its old frame (no message key, never a second frame)');
});

test('the invalid-id early reply answers an open authenticated socket once', async () => {
  const missingId = refusingHarness();
  const missingResult = await missingId.flow.submitWs(missingId.client, 'refused-session', 'hello', {
    source: 'queue-panel',
  });
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.code, 'client_message_id_required');
  assert.equal(missingId.frames.length, 1, 'the missing-id refusal answers its sender exactly once');
  assert.equal(missingId.frames[0].code, 'client_message_id_required');
  assert.equal(missingId.frames[0].status, 'blocked');
  assert.equal(missingId.frames[0].clientMessageId, '');
  assert.equal(missingId.frames[0].retryable, false);
  assert.equal(missingId.frames[0].recoveryAction, 'none');
  assert.equal(missingId.frames[0].message,
    "The session's machine refused this prompt (client_message_id_required). Nothing was sent.");

  const privateId = refusingHarness();
  const privateResult = await privateId.flow.submitWs(privateId.client, 'refused-session', 'hello', {
    clientMessageId: `remote-v2:${'a'.repeat(64)}`, source: 'queue-panel',
  });
  assert.equal(privateResult.code, 'invalid_client_message_id');
  assert.equal(privateId.frames.length, 1);
  assert.equal(privateId.frames[0].code, 'invalid_client_message_id');

  const anonymous = refusingHarness({ authenticated: false });
  const anonymousResult = await anonymous.flow.submitWs(anonymous.client, 'refused-session', 'hello', {
    source: 'queue-panel',
  });
  assert.equal(anonymousResult.code, 'client_message_id_required');
  assert.deepEqual(anonymous.frames, [], 'an unauthenticated socket gets no verdict frame');
});
