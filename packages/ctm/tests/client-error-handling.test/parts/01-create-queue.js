'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



function createQueueOwnerFixture() {
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) };
  let generation = 1;
  const owner = () => ({ authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: `queue-owner-${generation}`, ownerGeneration: generation });
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner(),
      manifest: { ok: true, instanceId: 'queue-owner-test-instance', identity: { instanceId: 'queue-owner-test-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'queue-owner-test-instance', identity: { instanceId: 'queue-owner-test-instance' } }) };
  const window = { location: { origin: 'https://queue-owner-test.example' }, crypto: S.webcrypto, localStorage: storage, console, clearTimeout };
  const desktopAccess = { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch, isMutationBlocked: () => false };
  const runtime = S.RootPrivateStateRuntime.createRootPrivateStateRuntime({ window, desktopAccess, scopeApi: S.PrivateStateScope });
  window.CTMRootPrivateAccess = runtime.createAccessFacade();
  const sessions = new Map();
  return { runtime, window, sessions, async prepare() {
    if (generation > 1) runtime.invalidate();
    generation += 1;
    const lease = await runtime.prepare();
    assert.ok(lease, 'fixture prepares a genuine private owner lease');
    return lease;
  } };
}

function installQueueLifetime(context, owners) {
  const clientErrors = context.window?.ClientErrors;
  context.window = owners.window;
  if (clientErrors) context.window.ClientErrors = clientErrors;
  context.window.fetch = (...args) => context.fetch(...args);
  context.qpDraftLifetime = S.RootQueueBuilderLifetime.createRootQueueBuilderLifetime({
    window: owners.window, getAccess: () => owners.window.CTMRootPrivateAccess,
    sessions: context.state.sessions,
    getView: () => ({ sessionId: context.qpCurrentSession, seq: context.qpDraftLoadSeq }),
    getToken: () => context.state.token, AbortController, AbortSignal,
    setTimeout: context.qpLifetimeSetTimeout || setTimeout,
    clearTimeout: context.qpLifetimeClearTimeout || clearTimeout,
  });
}

function sliceFunction(source, name) {
  let start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  const paramsOpen = source.indexOf('(', start);
  let paramsDepth = 0;
  let paramsClose = -1;
  for (let index = paramsOpen; index < source.length; index += 1) {
    if (source[index] === '(') paramsDepth += 1;
    if (source[index] === ')') {
      paramsDepth -= 1;
      if (paramsDepth === 0) {
        paramsClose = index;
        break;
      }
    }
  }
  assert.notEqual(paramsClose, -1, `unterminated parameters for ${name}`);
  const brace = source.indexOf('{', paramsClose);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function sliceClass(source, name) {
  const start = source.indexOf(`class ${name} `);
  assert.notEqual(start, -1, `missing class ${name}`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated class ${name}`);
}

function between(source, startText, endText) {
  const start = source.indexOf(startText);
  const end = source.indexOf(endText, start + startText.length);
  assert.notEqual(start, -1, `missing ${startText}`);
  assert.notEqual(end, -1, `missing ${endText}`);
  return source.slice(start, end);
}

function createReadinessLeaseFixture(getAuth, instanceId) {
  const { webcrypto } = require('node:crypto');
  const { createPrivateStateScope } = require('../../../public/js/private-state-scope');
  const { createRootPrivateStateRuntime } = require('../../../public/js/root-private-state-runtime');
  const backing = new Map();
  const location = { origin: 'https://root-readiness.test' };
  const window = {
    crypto: webcrypto,
    location,
    localStorage: {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => backing.set(key, String(value)),
      removeItem: (key) => backing.delete(key),
    },
  };
  const scope = createPrivateStateScope({
    fetch: async (url) => {
      const pathname = new URL(url, location.origin).pathname;
      if (pathname === '/api/auth/identity') {
        const identity = { instanceId };
        return new Response(JSON.stringify({ ok: true, auth: getAuth(), manifest: { ok: true, instanceId, identity } }), { status: 200 });
      }
      throw new Error(`unexpected private-scope request: ${pathname}`);
    },
    location,
    crypto: webcrypto,
    storage: window.localStorage,
  });
  const runtime = createRootPrivateStateRuntime({
    window,
    scopeApi: { createPrivateStateScope: () => scope },
    desktopAccess: { getRawFetch: () => null },
  });
  return { runtime, location, webcrypto };
}

// --- one automatic private-state recovery owner ---------------------------------
// Drives the REAL Scope + Runtime + PromptOutbox/Submission modules with an injected raw
// fetch and injected window timers. Every wait is on a real operation or an explicit
// deferred, never a guessed microtask count: the scheduled timer callback returns its
// operation promise and `fireNext()` hands that back so the test can await it.

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createQueueFixture(options = {}) {
  const timers = new Map();
  let timerSeq = 0;
  const storageValues = new Map();
  const state = Object.assign({ sessions: new Map(), tabOrder: [], ws: null }, options.state);
  const counter = { connects: 0, retired: 0, health: 0, prefs: 0, reads: 0, readInFlight: 0, maxReadInFlight: 0,
    factories: 0, onPrepared: 0, prepareStarted: 0, principalStarted: 0, storageReads: 0 };
  let outage = false;
  let denyStatus = null;
  let malformed = null;
  let gate = null;
  let readEntered = deferred();
  let healthHold = null;
  let healthEntered = deferred();
  let prefsHold = null;
  let prefsEntered = deferred();
  let blockMutation = false;
  // Capture the REAL scope so tests can assert its epoch/snapshot/lease denial.
  let scopeInstance = null;
  // Opt-in barrier on the NEXT prepareDesktopAccess call (used for the fresh manual
  // preparation after a takeover). Disarmed after firing once.
  let principalHoldArmed = false;
  let principalHold = null;
  let principalEntered = deferred();
  // A settable failure for the NEXT prepareDesktopAccess call: the value thrown by
  // the principal (desktop-access) phase. `null` means the call succeeds.
  let principalError = null;
  let connectEntered = deferred();
  const ownerAuth = () => ({ authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'recovery-owner', ownerGeneration: 4 });
  const readRaw = async (url) => {
    if (outage) throw new TypeError('fixture transport disconnected');
    if (denyStatus) return { ok: false, status: denyStatus, json: async () => ({ code: 'denied' }) };
    const instanceId = malformed === 'identity' ? 'recovery-other-instance' : 'recovery-instance';
    const manifest = malformed === 'manifest'
      // A malformed manifest: the top-level instanceId and the identity's disagree,
      // which stays invalid for ANY lease (old or freshly prepared).
      ? { ok: true, instanceId: 'recovery-instance', identity: { instanceId: 'recovery-other-instance' } }
      : { ok: true, instanceId, identity: { instanceId } };
    if (url === '/api/auth/identity') {
      if (malformed === 'json') return { ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } };
      const auth = malformed === 'principal' ? { authenticated: false } : ownerAuth();
      return { ok: true, status: 200, json: async () => ({ ok: true, auth, manifest }) };
    }
    return { ok: true, status: 200, json: async () => manifest };
  };
  const rawFetch = async (url) => {
    // Count the read BEFORE the held barrier: a read that has entered is still an
    // observable private read even if the run is fenced while it waits.
    counter.reads += 1;
    counter.readInFlight += 1;
    counter.maxReadInFlight = Math.max(counter.maxReadInFlight, counter.readInFlight);
    try {
      if (gate) { readEntered.resolve(); await gate.promise; }
      return await readRaw(url);
    } finally {
      counter.readInFlight -= 1;
    }
  };
  const win = {
    location: { origin: 'https://recovery-owner.example' },
    crypto: options.crypto || S.webcrypto,
    localStorage: {
      getItem: key => { counter.storageReads += 1; return storageValues.has(key) ? storageValues.get(key) : null; },
      setItem: (key, value) => storageValues.set(key, String(value)),
      removeItem: key => storageValues.delete(key),
    },
    console,
    WebSocket: { CLOSING: 2, OPEN: 1, CLOSED: 3 },
    setTimeout(fn, ms) { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    document: { getElementById: () => null },
    CTMPromptOutboxFactory: S.PromptOutbox,
    PromptSubmissionClient: S.PromptSubmissionClient,
    CTMNetReliability: { delayFor: () => 0 },
    _ctmPromptOutboxTrayIds: new Set(),
    toast() {},
    MemdaSession: {},
  };
  win.CTMPromptOutboxFactory = {
    createPromptOutbox(...args) { counter.factories += 1; return S.PromptOutbox.createPromptOutbox(...args); },
    isDurableEvidence: S.PromptOutbox.isDurableEvidence,
    DEFAULTS: S.PromptOutbox.DEFAULTS,
    STATES: S.PromptOutbox.STATES,
    OUTBOX_PRESENTATION: S.PromptOutbox.OUTBOX_PRESENTATION,
    ACK_DEADLINE_MS: S.PromptOutbox.ACK_DEADLINE_MS,
  };
  const runtime = S.RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win,
    scopeApi: {
      createPrivateStateScope(config) {
        scopeInstance = S.PrivateStateScope.createPrivateStateScope(config);
        return scopeInstance;
      },
    },
    desktopAccess: {
      prepareDesktopAccess: async () => {
        counter.principalStarted += 1;
        if (principalError) throw principalError;
        if (principalHoldArmed) {
          principalHoldArmed = false;
          principalHold = deferred();
          principalEntered.resolve();
          await principalHold.promise;
        }
        return { mode: 'owner' };
      },
      getRawFetch: options.missingGetRawFetch === true ? null
        : options.nullGetRawFetch === true ? () => null : () => rawFetch,
      isMutationBlocked: () => blockMutation,
    },
    rootResources: {
      state,
      getTimers: () => [],
      stopReconnect: () => { counter.retired += 1; },
    },
    onPrepared: options.onPrepared === false ? undefined : () => { counter.onPrepared += 1; },
    bootstrap: options.bootstrap === null ? undefined : {
      state,
      loadPrefs: async () => { counter.prefs += 1; if (prefsHold) { prefsEntered.resolve(); await prefsHold.promise; } },
      startClientHealth: async () => { counter.health += 1; if (healthHold) { healthEntered.resolve(); await healthHold.promise; } },
      connect: () => { counter.connects += 1; connectEntered.resolve(); },
    },
  });
  return {
    runtime, win, timers, state, counter, ownerAuth,
    setOutage: value => { outage = value; },
    setDeny: value => { denyStatus = value; },
    setMalformed: value => { malformed = value; },
    setPrincipalError: value => { principalError = value; },
    setMutationBlocked: value => { blockMutation = value; },
    pending() { return Array.from(timers.values()); },
    pendingCount() { return timers.size; },
    // Run the next queued timer callback exactly once and return its value (the
    // operation promise, `undefined`, or null), so a test awaits the real work.
    // A fired browser timer is consumed: delete it before invoking its callback.
    fireNext() {
      const [id, entry] = timers.entries().next().value;
      if (!entry) return undefined;
      timers.delete(id);
      return entry.fn();
    },
    delays: () => Array.from(timers.values(), entry => entry.ms),
    holdFetch() { const held = deferred(); gate = held; readEntered = deferred(); return held; },
    releaseFetch() { const held = gate; gate = null; held?.resolve(); },
    readEntered: () => readEntered.promise,
    holdHealth() { healthHold = deferred(); healthEntered = deferred(); return healthHold; },
    releaseHealth() { const held = healthHold; healthHold = null; held?.resolve(); },
    healthEntered: () => healthEntered.promise,
    holdPrefs() { prefsHold = deferred(); prefsEntered = deferred(); return prefsHold; },
    releasePrefs() { const held = prefsHold; prefsHold = null; held?.resolve(); },
    prefsEntered: () => prefsEntered.promise,
    // Hold the NEXT prepareDesktopAccess call (the fresh preparation after takeover).
    holdPrincipal() { principalHoldArmed = true; principalEntered = deferred(); return principalHold; },
    releasePrincipal() { const held = principalHold; principalHold = null; principalHoldArmed = false; held?.resolve(); },
    principalEntered: () => principalEntered.promise,
    principalHeld: () => principalHold !== null,
    connectEntered: () => connectEntered.promise,
    resetConnectEntered: () => { connectEntered = deferred(); },
    scope: () => scopeInstance,
  };
}
exports.createQueueOwnerFixture = createQueueOwnerFixture;
exports.installQueueLifetime = installQueueLifetime;
exports.sliceFunction = sliceFunction;
exports.sliceClass = sliceClass;
exports.between = between;
exports.createReadinessLeaseFixture = createReadinessLeaseFixture;
exports.deferred = deferred;
exports.createQueueFixture = createQueueFixture;
