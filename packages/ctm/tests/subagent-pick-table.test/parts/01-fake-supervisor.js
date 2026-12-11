'use strict';
const S = require('../state');



// A supervisor stub: records every pushed table and every registration/revoke.
function fakeSupervisor(opts) {
  const o = opts || {};
  const calls = { pushed: [], registered: [], adopted: [], revoked: [], started: 0 };
  return {
    calls,
    supervisor: {
      DEFAULT_PORT: 3459,
      isRunning: () => (o.running === undefined ? true : o.running),
      start: () => { calls.started += 1; return o.startOk === undefined ? { ok: true } : o.startOk; },
      pushLeadWorkerPicks: async (picks) => { calls.pushed.push(picks.map((p) => Object.assign({}, p))); return { ok: true }; },
      registerLeadToken: async (arg) => {
        if (o.registerOk === false) return { ok: false, reason: 'admin_rejected' };
        S.FAKE_TOKEN_SEQUENCE += 1;
        const token = 'ctml_' + String(S.FAKE_TOKEN_SEQUENCE) + '_' + 'a'.repeat(24);
        calls.registered.push({ ...arg, token });
        return { ok: true, token: token };
      },
      revokeLeadToken: async (token) => {
        calls.revoked.push(token);
        if (typeof o.revokeLeadToken === 'function') return o.revokeLeadToken(token);
        return { ok: true };
      },
      adoptLeadToken: async (arg) => {
        calls.adopted.push(arg);
        if (typeof o.adoptLeadToken === 'function') return o.adoptLeadToken(arg);
        return o.adoptOk === false ? { ok: false, reason: 'nope' } : { ok: true, arg };
      },
    },
  };
}

function fakeReadiness(opts) {
  const o = opts || {};
  const calls = { pushed: [], health: 0 };
  return {
    calls,
    readiness: {
      waitForProxyHealth: async () => { calls.health += 1; if (o.healthThrows) throw new Error('proxy not healthy'); return true; },
      pushRoutesIfNeeded: async (alias) => { calls.pushed.push(alias); },
    },
  };
}

// A settings-client stub: records every preparation/abandonment the launcher performs, and returns a
// lease shaped exactly like lib/native-lead-settings-client.js publishes (public metadata + the four
// operations). Nothing here touches the filesystem, the pool or a child process.
function fakeLease(opts) {
  const o = opts || {};
  const state = { commits: 0, releases: 0, applied: [] };
  return {
    state,
    kind: 'native-lead-settings',
    fingerprint: o.fingerprint || 'b'.repeat(64),
    settingsRef: o.settingsRef || 'c'.repeat(32),
    endpoint: o.endpoint || S.NATIVE_ENDPOINT,
    launchArgs: null,
    applyToArgs(args) {
      state.applied.push(args.slice());
      if (o.applyFails) return { ok: false, code: 'native_settings_argv_ambiguous' };
      return { ok: true, args: [...args, '--settings', '/private/attempt/settings.json'], inserted: true };
    },
    commit() { state.commits += 1; return true; },
    isCommitted: () => state.commits > 0,
    isReleased: () => state.releases > 0,
    async release(options) {
      state.releases += 1;
      state.removeFilesArgs = (state.removeFilesArgs || []).concat([options ? options.removeFiles === true : null]);
      return { ok: true, filesRemoved: options ? options.removeFiles === true : true };
    },
  };
}

function fakeSettingsClient(opts) {
  const o = opts || {};
  const calls = { prepared: [], adopted: [], closed: 0 };
  const leases = [];
  return {
    calls,
    leases,
    client: {
      async prepare(input) {
        calls.prepared.push({ ...input, env: { ...(input.env || {}) }, launchArgs: (input.launchArgs || []).slice() });
        if (o.prepareThrows) throw new Error('client exploded');
        if (o.prepareResult) return o.prepareResult(input);
        const lease = fakeLease(o.lease);
        leases.push(lease);
        return { ok: true, lease };
      },
      async adopt(input) { calls.adopted.push(input); return o.adoptResult || { ok: false, code: 'native_settings_adopt_failed' }; },
      async close() { calls.closed += 1; return { ok: true, obligations: [] }; },
      async drain() { return { ok: true, obligations: [] }; },
    },
  };
}

function routed(model, alias) {
  return { kind: 'routed', agent: 'claude', model: model || 'deepseek-x', routeId: alias || 'r1', alias: alias || 'r1', effort: '', source: 'session', metadataRevision: 'a'.repeat(64) };
}

function owner(sessionId, processGeneration = 1, harness = 'claude-code', providerThreadId = `thread-${sessionId}-${processGeneration}`) {
  return { processGeneration, harness, providerThreadId };
}
function noteLaunch(sessionId, pick, processGeneration = 1, harness = 'claude-code') {
  return S.pickTable.noteLaunch(sessionId, pick, owner(sessionId, processGeneration, harness));
}
function live(sessionId, agent = 'claude', leadRoute = null, processGeneration = 1, providerThreadId = `thread-${sessionId}-${processGeneration}`) {
  return { id: sessionId, agent, leadRoute, ...owner(sessionId, processGeneration, agent === 'codex' ? 'codex-cli' : 'claude-code', providerThreadId) };
}

function currentHostFixture(sessionId, processGeneration, harness, providerThreadId, routeId = null, model = null,
  profileFingerprint = null, factsRevision = null, transitionId = null) {
  const recipe = { version: 1, ctmSessionId: sessionId, processGeneration, harness, providerThreadId,
    routeId, wireModelId: model, profileFingerprint, factsRevision, transitionId };
  const adapter = { modelExecutionRecipe: recipe };
  const session = { id: sessionId, _modelProcessGeneration: processGeneration, _modelExecutionRecipe: recipe, ptyProcess: adapter };
  const lifecycle = { routeOwned: true, adapterMatches: true, started: true, closed: false,
    ptyClosed: false, exitSeen: false, exitRetained: false };
  const sessionHostManager = { get: () => adapter, lifecycleStatus: () => ({ ...lifecycle }) };
  const startupReservation = { status: () => ({ earlyExit: false }) };
  const current = S.currentHostedLeadOwnerValidator({ sessionId, expectedRecipe: recipe, session, adapter,
    getCurrentSession: () => session, sessionHostManager, startupReservation });
  return { recipe, adapter, session, lifecycle, sessionHostManager, startupReservation, current };
}

function legacyHostLivenessFixture(sessionId) {
  const adapter = {};
  const session = { id: sessionId, ptyProcess: adapter };
  const lifecycle = { routeOwned: true, adapterMatches: true, started: true, closed: false,
    ptyClosed: false, exitSeen: false, exitRetained: false };
  const sessionHostManager = { get: () => adapter, lifecycleStatus: () => ({ ...lifecycle }) };
  const startupReservation = { status: () => ({ earlyExit: false }) };
  return { session, adapter, lifecycle, startupReservation,
    current: S.currentHostedLeadOwnerValidator({ sessionId, expectedRecipe: null, session, adapter,
      getCurrentSession: () => session, sessionHostManager, startupReservation }) };
}
exports.fakeSupervisor = fakeSupervisor;
exports.fakeReadiness = fakeReadiness;
exports.fakeLease = fakeLease;
exports.fakeSettingsClient = fakeSettingsClient;
exports.routed = routed;
exports.owner = owner;
exports.noteLaunch = noteLaunch;
exports.live = live;
exports.currentHostFixture = currentHostFixture;
exports.legacyHostLivenessFixture = legacyHostLivenessFixture;
