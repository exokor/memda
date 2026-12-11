'use strict';

// Composed acceptance fixture.
//
// ONE synthetic world that composes the REAL modules of the GitHub connected-account
// feature end to end: the provider-owned account metadata store, the native credential
// boundary, the destination auth controller on top of an in-memory flow manager, the CTM
// session-selector service, the two CTM session-selector routes served over a real
// loopback HTTP server, and the Memda typed tools reading through the real
// ctm-context-client transport.
//
// What is INJECTED is only EXTERNAL authority (the module's "dependency injections for
// external authority only"): the official `gh` executable (a real compiled binary this
// fixture COPIES into its own temp dir; only its behaviour is an injected execFile), the
// interactive login child, the CTM settings/row store, the durable auth-flow store, the
// clock/timers and the subprocess spawn. The feature's own selection, store, service,
// route, credential-helper and tool behaviour are the production modules -- never stubs.
//
// PRIVATE BY CONSTRUCTION. Every absolute path, child argv and child env this fixture
// observes is captured on `world.private` for assertions that genuinely need it. It is
// NEVER a value to serialize into an assertion message, a report or a log: use
// `world.publicFacts()` for anything a failure message may print. Nothing here touches
// the real HOME, a real credential profile, a keychain, an owner GitHub account, a
// browser, the public GitHub API, or ports 3456/3457; nothing mutates `process.env`.
//
// No real child process runs for the feature itself: the copied binary is only ever
// stat'ed/opened for its executable magic, and every `gh` invocation is answered by the
// injected executors below.

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { resolveGithubPaths } = require('@memda/shared/github-paths');
const { buildGithubSessionEnv } = require('@memda/shared/github-session-env');
const { createGithubAccountStore } = require('../../github/accounts');
const { createGithubNative } = require('../../github/native');
const { createGithubAuthController } = require('../../github/auth-flow');
const { createGithubPresentationStore } = require('../../github/presentation');
const { runCredentialHelper } = require('../../github/credential-helper');
const { runGithubLauncher } = require('../../github/gh-launcher');
const { createGithubTools } = require('../../github/tools');
const { readGithubPromptContext, buildGithubAccountContext } = require('../../github/prompt-context');
// The three CTM factories this world composes are NEVER imported here: the test composition root
// hands over the ACTUAL production functions in `options.ctm` (see createGithubConnectedWorld), so
// this fixture spells no cross-project module specifier at all and has no ambient fallback loader.
// A missing dependency is one fixed TypeError, never a stubbed or silently loaded module.
const ctmContextClient = require('../../memory/ctm-context-client');

// A synthetic machine identity. Never a hostname, never the host's minted CTM identity.
const MACHINE_ID = 'machine-composed-owner';
const OTHER_MACHINE_ID = 'machine-composed-other';
// The CTM runtime bearer every session-selector route call must present.
const RUNTIME_BEARER = 'runtime-bearer-composed-fixture';
// The vendor CLI banner qualification must recognise: the version line plus the cli/cli
// releases URL that proves this is the official executable.
const VERSION_STDOUT = 'gh version 2.103.3 (2026-10-26)\n'
  + 'https://github.com/cli/cli/releases/tag/v2.103.3\n';
// The synthetic repository this world's normalized origin names.
const ORIGIN_REMOTE = 'https://github.com/example-org/example-repo.git';
const ORIGIN_KEY = 'github.com/example-org/example-repo';

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * A fake credential built from short pieces at run time. The pieces are joined here on
 * purpose: the literal token never appears in source, so a secret scanner has nothing to
 * match and no assertion message can quote one.
 */
function tokenMark(login) {
  return `${['g', 'h', 'p', '_'].join('')}fixture_${login}_mark`;
}

/** A child failure shaped the way the native boundary classifies one (an HTTP status line). */
function childFailure(statusLine) {
  return Object.assign(new Error('fixture child refused'), { stdout: '', stderr: `${statusLine}\n` });
}

/** The synthetic private hosts file a completed interactive login leaves behind. */
function loginHostsYaml(login) {
  return [
    'github.com:',
    `    user: ${login}`,
    '    users:',
    `        ${login}:`,
    `            oauth_token: ${tokenMark(login)}`,
    '',
  ].join('\n');
}

/** Copy THIS process's own executable so the fixture owns a real compiled binary to qualify. */
function copyFakeNativeGh(dir) {
  const target = path.join(dir, 'gh');
  fs.copyFileSync(process.execPath, target);
  fs.chmodSync(target, 0o755);
  return target;
}

/**
 * A fake child process: EventEmitter for close/error, EventEmitter streams for
 * stdout/stderr, plus kill. The 'close' event is emitted only AFTER a 'close' listener is
 * attached (a condition barrier, never a delay), so the real caller always observes it.
 */
function makeFakeChild({ emitClose = true, closeCode = 0 } = {}) {
  const events = new EventEmitter();
  let scheduled = false;
  const child = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    killed: false,
    killSignals: [],
    kill(signal) {
      this.killed = true;
      this.killSignals.push(signal == null ? 'SIGTERM' : String(signal));
      return true;
    },
    on(event, listener) {
      events.on(event, listener);
      if (event === 'close') child._requestClose();
      return child;
    },
    once(event, listener) {
      events.once(event, listener);
      return child;
    },
    off(event, listener) {
      events.off(event, listener);
      return child;
    },
    _requestClose() {
      if (scheduled || !emitClose) return;
      scheduled = true;
      setImmediate(() => events.emit('close', closeCode));
    },
  };
  return child;
}

/** Fake timers: the deadline callback is recorded, never armed on the real clock. */
function createFakeTimers() {
  const pending = new Map();
  let seq = 0;
  return {
    setTimeout(callback, delayMs) {
      seq += 1;
      pending.set(seq, { callback, delayMs });
      return seq;
    },
    clearTimeout(handle) {
      pending.delete(handle);
    },
    pendingCount() {
      return pending.size;
    },
    /** Run every recorded deadline callback once. Synchronous, deterministic, no delay. */
    fireAll() {
      const entries = [...pending.values()];
      pending.clear();
      for (const entry of entries) entry.callback();
    },
  };
}

/**
 * The in-memory auth-flow store. It mirrors the durable manager's own contract exactly --
 * create/update/complete/fail, the pending/complete/error status vocabulary, the derived
 * terminal flag, the metadata revision field and the user-message fallback the controller
 * reads -- without reading or writing the host's real flow store.
 */
function createInMemoryAuthFlowManager({ clock = () => new Date() } = {}) {
  const flows = new Map();
  const waiters = new Map();
  let seq = 0;

  function stamp() {
    const value = clock();
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
  }

  function isTerminal(flow) {
    return flow.status === 'complete' || flow.status === 'error';
  }

  function responseOf(flow) {
    if (!flow) return null;
    const metadata = flow.metadata || {};
    return {
      flowId: flow.flowId,
      status: flow.status,
      terminal: isTerminal(flow),
      provider: flow.provider,
      principal: flow.principal || null,
      profileId: flow.profileId || null,
      userMessage: metadata.userMessage
        || (flow.status === 'complete'
          ? 'Authentication finished and credentials are usable.'
          : (flow.error || 'Authentication failed.')),
      retryable: metadata.retryable === undefined ? flow.status === 'error' : !!metadata.retryable,
      accountHealthy: metadata.accountHealthy === undefined
        ? (flow.status === 'complete' ? true : null)
        : !!metadata.accountHealthy,
      metadata,
      createdAt: flow.createdAt,
      updatedAt: flow.updatedAt,
    };
  }

  function updateAuthFlow(flowId, updates = {}) {
    const flow = flows.get(flowId);
    if (!flow) return null;
    const next = {
      ...flow,
      ...updates,
      metadata: { ...(flow.metadata || {}), ...(updates.metadata || {}) },
      updatedAt: stamp(),
    };
    flows.set(flowId, next);
    if (isTerminal(next)) {
      const pending = waiters.get(flowId);
      if (pending && pending.length > 0) {
        waiters.delete(flowId);
        for (const resolve of pending) resolve(responseOf(next));
      }
    }
    return { ...next, metadata: { ...next.metadata } };
  }

  return {
    DEFAULT_TTL_MS: 10 * 60 * 1000,
    createAuthFlow(opts = {}) {
      seq += 1;
      const now = stamp();
      const flow = {
        flowId: `github-flow-${seq}`,
        provider: String(opts.provider || ''),
        principal: opts.principal || null,
        profileId: opts.profileId || null,
        status: 'pending',
        error: null,
        metadata: opts.metadata || {},
        createdAt: now,
        updatedAt: now,
      };
      flows.set(flow.flowId, flow);
      return { ...flow, metadata: { ...flow.metadata } };
    },
    updateAuthFlow,
    completeAuthFlow(flowId, updates = {}) {
      return updateAuthFlow(flowId, { ...updates, status: 'complete', error: null });
    },
    failAuthFlow(flowId, error, updates = {}) {
      return updateAuthFlow(flowId, {
        ...updates,
        status: 'error',
        error: error && error.message ? error.message : String(error || 'Authentication failed'),
      });
    },
    getAuthFlow(flowId) {
      const flow = flows.get(flowId);
      return flow ? { ...flow, metadata: { ...flow.metadata } } : null;
    },
    getAuthFlowResponse(flowId) {
      return responseOf(flows.get(flowId));
    },
    listAuthFlows(provider) {
      const wanted = String(provider || '').trim();
      if (!wanted) return [];
      return [...flows.values()]
        .filter((flow) => flow.provider === wanted)
        .map((flow) => ({ ...flow, metadata: { ...flow.metadata } }));
    },
    /** Resolve when THIS flow is terminal (an already-terminal flow resolves at once). */
    waitForTerminal(flowId) {
      const flow = flows.get(flowId);
      if (flow && isTerminal(flow)) return Promise.resolve(responseOf(flow));
      return new Promise((resolve) => {
        const pending = waiters.get(flowId) || [];
        pending.push(resolve);
        waiters.set(flowId, pending);
      });
    },
    count: () => flows.size,
  };
}

/**
 * The in-memory CTM settings/session store the selector service is composed with. That is
 * the EXTERNAL authority (CTM's own persistence), so the fixture owns it; the service that
 * reads it is the production module.
 */
function createInMemoryCtmDb() {
  const settings = new Map();
  const ownerRows = new Map();
  const workers = new Map();
  const clone = (value) => (value === undefined || value === null ? value : JSON.parse(JSON.stringify(value)));
  return {
    settings,
    ownerRows,
    workers,
    getSetting(key, fallback = null) {
      return settings.has(key) ? clone(settings.get(key)) : fallback;
    },
    async setSetting(key, value) {
      if (value === null || value === undefined) settings.delete(key);
      else settings.set(key, clone(value));
      return true;
    },
    getSettingsByPrefix(prefix) {
      return [...settings.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value: clone(value) }));
    },
    getCtmSessionOwnerRow(sessionId) {
      return ownerRows.get(sessionId) || null;
    },
    getWorkerSession(sessionId) {
      return workers.get(sessionId) || null;
    },
  };
}

/** A fixture login name: a plain identifier, never empty and never carrying a control byte. */
function loginsFrom(list) {
  const out = [];
  for (const value of list) {
    const login = typeof value === 'string' ? value.trim() : '';
    if (!login || CONTROL_RE.test(login)) throw new Error('fixture login must be a plain identifier');
    out.push(login);
  }
  return out;
}

/** The synthetic API payload: it names the account that READ it and carries no credential. */
function repoPayload(login) {
  return {
    name: 'example-repo',
    full_name: 'example-org/example-repo',
    private: true,
    owner: { login: 'example-org' },
    read_by: login,
  };
}

/**
 * The injected child executors: the ONLY place the fixture stands in for the official CLI
 * and for the interactive login child. Also owns the credential-lookup barrier that lets a
 * test prove two sessions really overlap (a promise, never a timer).
 */
function createChildHarness({ logins, state, counters, failures }) {
  const sentinels = {};
  const userIds = {};
  const tokenOwner = new Map();
  logins.forEach((login, index) => {
    sentinels[login] = tokenMark(login);
    userIds[login] = 100 + index;
  });

  let expected = 0;
  let arrived = 0;
  let release = null;
  let promise = Promise.resolve();

  function arriveAtBarrier() {
    if (expected <= 0) return Promise.resolve();
    arrived += 1;
    if (arrived >= expected && release) {
      const resume = release;
      release = null;
      resume();
    }
    return promise;
  }

  async function execFile(file, args = [], execOptions = {}) {
    const argv = Array.isArray(args) ? [...args] : [];
    const childEnv = execOptions.env && typeof execOptions.env === 'object' ? { ...execOptions.env } : {};
    state.execs.push({ file, args: argv, env: childEnv });
    if (argv[0] === '--version') {
      counters.version += 1;
      return { stdout: VERSION_STDOUT, stderr: '' };
    }
    if (argv[0] === 'auth' && argv[1] === 'token') {
      counters.token += 1;
      const login = argv[argv.indexOf('--user') + 1];
      await arriveAtBarrier();
      if (failures.token) throw childFailure(failures.token);
      const mark = sentinels[login];
      if (!mark) throw childFailure('HTTP 404');
      tokenOwner.set(mark, login);
      return { stdout: `${mark}\n`, stderr: '' };
    }
    if (argv[0] === 'api') {
      counters.api += 1;
      const endpoint = String(argv[1] || '');
      const login = tokenOwner.get(childEnv.GH_TOKEN) || null;
      state.apiCalls.push({ endpoint, login });
      if (!login) counters.apiViolations += 1;
      if (failures.api) throw childFailure(failures.api);
      // No network, ever: an unknown token is exactly the 401 the real CLI would report.
      if (!login) throw childFailure('HTTP 401');
      if (endpoint === '/user') return { stdout: JSON.stringify({ id: userIds[login], login }), stderr: '' };
      return { stdout: JSON.stringify(repoPayload(login)), stderr: '' };
    }
    throw childFailure('HTTP 500');
  }

  function spawn(file, args = [], spawnOptions = {}) {
    const argv = Array.isArray(args) ? [...args] : [];
    const childEnv = spawnOptions.env && typeof spawnOptions.env === 'object' ? { ...spawnOptions.env } : {};
    const kind = argv[0] === 'auth' && argv[1] === 'login' ? 'login' : 'launcher';
    state.spawns.push({ kind, file, args: argv, env: childEnv });
    const child = makeFakeChild({ emitClose: kind === 'launcher' || state.loginBehaviour === 'complete' });
    state.lastChild = child;
    if (kind === 'launcher') {
      counters.launcherSpawn += 1;
    } else {
      counters.loginSpawn += 1;
      // The boundary a fake interactive login leaves behind: the private managed profile root
      // gains its hosts.yml BEFORE the verification reads it.
      const configDir = childEnv.GH_CONFIG_DIR;
      if (typeof configDir === 'string' && configDir !== '' && typeof state.pendingLogin === 'string') {
        fs.writeFileSync(path.join(configDir, 'hosts.yml'), loginHostsYaml(state.pendingLogin), 'utf8');
      }
      // Causal barrier for a test that must act on the login child really running: armed
      // BEFORE the spawn is requested, so it can never miss it.
      const waiters = state.loginChildWaiters.splice(0);
      for (const resolve of waiters) resolve(child);
    }
    return child;
  }

  return {
    sentinels,
    userIds,
    execFile,
    spawn,
    armCredentialBarrier(count) {
      expected = count;
      arrived = 0;
      promise = new Promise((resolve) => { release = resolve; });
    },
    disarmCredentialBarrier() {
      if (release) {
        const resume = release;
        release = null;
        resume();
      }
      expected = 0;
      arrived = 0;
      promise = Promise.resolve();
    },
  };
}

/**
 * The CTM side of the composition: the REAL session-selector service plus its two REAL
 * routes, served over an ephemeral loopback server (never CTM's primary ports). The two
 * factory functions are arguments (the composition root's REAL production refs), never
 * module imports this fixture owns.
 */
function createCtmHarness({
  createGithubSessionService, createGithubSessionApi,
  store, ctmDb, liveSessions, env, state, getOriginRemote,
}) {
  const service = createGithubSessionService({
    dbModule: ctmDb,
    getSession: (sessionId) => liveSessions.get(sessionId) || null,
    resolveParentCtmSessionId: (_deps, raw) => {
      const id = String(raw || '');
      if (!id) return {};
      if (liveSessions.has(id) || ctmDb.getCtmSessionOwnerRow(id)) return { parent_ctm_session_id: id };
      return {};
    },
    getMachineId: () => MACHINE_ID,
    getSessionCwd: (sessionId) => {
      const live = liveSessions.get(sessionId);
      return live && typeof live.cwd === 'string' ? live.cwd : '';
    },
    env,
    // The explicit host role. A test seam, never a change to the hermetic guard: this
    // fixture never unsets CTM_TEST_HERMETIC and never touches process.env.
    instanceRole: 'installed',
    readWorld: async () => store.getSnapshot(),
    getOrigin: async () => getOriginRemote(),
  });
  const api = createGithubSessionApi({ service, runtimeEnv: { CTM_TOKEN: RUNTIME_BEARER } });

  function startCtmApi() {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${server.address().port}`);
      state.ctmRequests.push({ method: req.method, pathname: url.pathname });
      Promise.resolve(api.handleGet(req, res, url)).then((handled) => {
        if (handled) return;
        res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: { code: 'not_found' } }));
      }, () => {
        if (res.headersSent) return;
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: { code: 'context_unavailable' } }));
      });
    });
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve({
          server,
          baseUrl,
          env: { CTM_API_BASE_URL: baseUrl, CTM_TOKEN: RUNTIME_BEARER },
          close: () => new Promise((done) => server.close(done)),
        });
      });
    });
  }

  return { service, api, startCtmApi };
}

/** Only these facts are safe to interpolate into an assertion message. */
function publicWorldFacts(counters, logins) {
  return { machineId: MACHINE_ID, counters: { ...counters }, logins: [...logins], originKey: ORIGIN_KEY };
}

/**
 * The provider half of the composition: the REAL account store and native boundary (wired to
 * each other, exactly as github/runtime.js wires them) plus the REAL destination controller
 * over the fixture's in-memory flow store and fake timers.
 */
function createProviderHarness({
  env, paths, harness, clock, timers, presentationStore, authFlows, connectionReports,
}) {
  let store = null;
  const native = createGithubNative({
    env,
    paths,
    execFile: harness.execFile,
    spawn: harness.spawn,
    machineId: MACHINE_ID,
    lookupAccount: (accountId) => store.getAccount(accountId),
  });
  store = createGithubAccountStore({ paths, machineId: MACHINE_ID, native, clock });
  const provider = { machineId: MACHINE_ID, paths, store, native };
  const controller = createGithubAuthController({
    accounts: store,
    native,
    authFlows,
    clock,
    timers,
    presentationStore,
    machineId: MACHINE_ID,
    paths,
    writeConnection: async (providerName, payload) => {
      // The owner report, reduced to its SAFE projection: a state and a fixed code, never a
      // path, a profile, a config dir or a credential.
      connectionReports.push({
        provider: providerName,
        state: payload.state,
        error: payload.error == null ? null : payload.error,
      });
      return { ok: true };
    },
  });
  return { store, native, provider, controller };
}

/**
 * The temp tree, the synthetic identity and the private capture state for ONE world. Everything
 * lives under os.tmpdir(): never the host's HOME, credential profile, keychain or config root.
 */
function createWorldSkeleton(options = {}) {
  const logins = Array.isArray(options.logins) && options.logins.length > 0
    ? loginsFrom(options.logins)
    : ['alpha', 'beta'];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gh-world-'));
  const home = path.join(root, 'home');
  const nativeDir = path.join(root, 'native-cli');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(nativeDir, { recursive: true });

  const env = { HOME: home, PATH: nativeDir, LANG: 'C' };
  const paths = resolveGithubPaths({ env });
  const ghPath = copyFakeNativeGh(nativeDir);
  // The native boundary realpaths the binary it qualifies, and the temp root may itself be an
  // alias (macOS /var -> /private/var): expose the realpath the child must be run with.
  const ghRealPath = fs.realpathSync(ghPath);

  const counters = {
    version: 0, token: 0, api: 0, loginSpawn: 0, launcherSpawn: 0, apiViolations: 0,
  };
  return {
    logins,
    root,
    home,
    nativeDir,
    env,
    paths,
    ghPath,
    ghRealPath,
    counters,
    failures: { token: null, api: null },
    state: {
      // PRIVATE: child argv/env captures. Never print these; assert on one field instead.
      execs: [],
      spawns: [],
      apiCalls: [],
      ctmRequests: [],
      loginChildWaiters: [],
      pendingLogin: null,
      loginBehaviour: 'complete',
      lastChild: null,
    },
  };
}

/**
 * Build ONE composed GitHub connected-account world. Everything the caller needs is on the
 * returned object; nothing in it mutates process state, and cleanup() removes the temp tree.
 * `options.ctm` is REQUIRED and must carry the three REAL CTM factories
 * (createGithubSessionService, captureGithubSessionContext, createGithubSessionApi); it is the
 * only source of those refs, and a missing one throws before any temp file exists.
 */
function createGithubConnectedWorld(options = {}) {
  // The composition root owns the REAL CTM refs: validate all three BEFORE createWorldSkeleton
  // makes a single temp file, so a missing dependency is one fixed TypeError and leaves nothing
  // behind (and there is deliberately no fallback loader and no mock).
  const { createGithubSessionService, captureGithubSessionContext, createGithubSessionApi } = options.ctm || {};
  for (const [name, factory] of Object.entries({ createGithubSessionService, captureGithubSessionContext, createGithubSessionApi })) {
    if (typeof factory !== 'function') throw new TypeError(`github-connected-world: options.ctm.${name} must be a function (the composition root supplies the real production ref)`);
  }
  const {
    logins, root, home, nativeDir, env, paths, ghPath, ghRealPath, counters, state, failures,
  } = createWorldSkeleton(options);
  const harness = createChildHarness({ logins, state, counters, failures });

  const timers = createFakeTimers();
  const clock = () => new Date('2026-11-09T12:00:00.000Z');
  const authFlows = createInMemoryAuthFlowManager({ clock });
  const presentationStore = createGithubPresentationStore({ clock: () => clock().getTime() });
  const connectionReports = [];
  const ctmDb = createInMemoryCtmDb();
  const liveSessions = new Map();

  const {
    store, native, provider, controller,
  } = createProviderHarness({
    env, paths, harness, clock, timers, presentationStore, authFlows, connectionReports,
  });

  const ctm = createCtmHarness({
    createGithubSessionService, createGithubSessionApi,
    store, ctmDb, liveSessions, env, state, getOriginRemote: () => world.originRemote,
  });

  const world = {
    machineId: MACHINE_ID,
    otherMachineId: OTHER_MACHINE_ID,
    runtimeBearer: RUNTIME_BEARER,
    root,
    home,
    env,
    paths,
    ghPath,
    ghRealPath,
    originRemote: ORIGIN_REMOTE,
    originKey: ORIGIN_KEY,
    sentinels: harness.sentinels,
    userIds: harness.userIds,
    counters,
    private: state,
    failures,
    timers,
    authFlows,
    presentationStore,
    connectionReports,
    ctmDb,
    liveSessions,
    store,
    native,
    provider,
    controller,
    service: ctm.service,
    api: ctm.api,
    lastSnapshot: null,
    defaultBindingEnv: { CTM_API_BASE_URL: 'http://127.0.0.1:9', CTM_TOKEN: RUNTIME_BEARER },

    publicFacts() {
      return publicWorldFacts(counters, logins);
    },

    /** The base env a composed session starts from: no selector, no owned helper. */
    sessionBaseEnv() {
      return { HOME: home, PATH: nativeDir, LANG: 'C', GIT_TERMINAL_PROMPT: '0' };
    },

    async refreshSnapshot() {
      world.lastSnapshot = await store.getSnapshot();
      return world.lastSnapshot;
    },

    snapshot() {
      return world.lastSnapshot;
    },

    accounts() {
      const snapshot = world.lastSnapshot;
      return snapshot && Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
    },

    accountIdFor(login) {
      const account = world.accounts().find((entry) => entry.login === login);
      return account ? account.accountId : null;
    },

    armCredentialBarrier: (count) => harness.armCredentialBarrier(count),
    disarmCredentialBarrier: () => harness.disarmCredentialBarrier(),

    /** A promise for the NEXT interactive login child (armed before the spawn is requested). */
    nextLoginChild() {
      return new Promise((resolve) => { state.loginChildWaiters.push(resolve); });
    },

    /**
     * Connect (or reconnect) ONE account through the REAL destination controller: a real
     * managed-profile registration, a real injected login child, a real /user verification
     * and a real verified-metadata commit.
     */
    async connect({ login, behaviour = 'complete', expectedAccountId = null } = {}) {
      state.pendingLogin = login;
      state.loginBehaviour = behaviour;
      const child = behaviour === 'complete' ? null : world.nextLoginChild();
      const before = await store.getSnapshot();
      const flow = await controller.startConnect({ expectedAccountId, expectedRevision: before.revision });
      if (behaviour !== 'complete') return { flow, settled: null, snapshot: before, child };
      const settled = await authFlows.waitForTerminal(flow.flowId);
      world.lastSnapshot = await store.getSnapshot();
      return { flow, settled, snapshot: world.lastSnapshot };
    },

    /** The launch inputs the CTM service captures for one canonical session. */
    launchInputs(sessionId, input = {}) {
      return ctm.service.readLaunchInputs({ sessionId, ...input });
    },

    /**
     * The launch path's env for one resolved selection, built by the REAL shared builder with
     * the owned helper path this machine's metadata root names.
     */
    buildSessionEnv(selection, baseEnv = null) {
      return buildGithubSessionEnv({
        baseEnv: baseEnv || world.sessionBaseEnv(),
        selection,
        helperPath: paths.credentialHelper,
      });
    },

    captureWith({ spawnEnv, selection, machineId = MACHINE_ID, ownerEnabled = true }) {
      return captureGithubSessionContext({
        spawnEnv, selection, machineId, ownerEnabled,
      });
    },

    credentialGet({ env: sessionEnv, input }) {
      return runCredentialHelper({
        verb: 'get',
        input,
        env: sessionEnv,
        provider,
        readLocalMachineId: async () => MACHINE_ID,
      });
    },

    runLauncher({ argv, env: sessionEnv }) {
      return runGithubLauncher({
        argv,
        env: sessionEnv,
        provider,
        spawn: harness.spawn,
        readLocalMachineId: async () => MACHINE_ID,
      });
    },

    startCtmApi: () => ctm.startCtmApi(),

    /** A typed-tools instance whose identity transport is `bindingEnv` (a real CTM HTTP read). */
    createTools(bindingEnv) {
      return createGithubTools({
        getProvider: async () => provider,
        getGithubSessionBinding: (args) => ctmContextClient.getGithubSessionBinding(args, { env: bindingEnv }),
        env,
      });
    },

    readBinding(agentSessionId, bindingEnv) {
      // No timeout override: the client's own production default (6 s) is the bound.
      return ctmContextClient.getGithubSessionBinding(
        { agentSessionId },
        { env: bindingEnv || world.defaultBindingEnv },
      );
    },

    /** The selected-account prompt context, rendered by the REAL renderer. */
    async promptContext({ ctmSessionId, tools }) {
      const snapshot = await readGithubPromptContext({
        ctmSessionId,
        readAccounts: (args, context) => tools.accounts(args, context),
        getMcpAvailability: async () => 'unknown',
      });
      return { snapshot, text: buildGithubAccountContext(snapshot) };
    },

    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };

  return world;
}

module.exports = {
  MACHINE_ID,
  OTHER_MACHINE_ID,
  RUNTIME_BEARER,
  VERSION_STDOUT,
  ORIGIN_REMOTE,
  ORIGIN_KEY,
  tokenMark,
  createGithubConnectedWorld,
  createInMemoryAuthFlowManager,
  createInMemoryCtmDb,
  createFakeTimers,
  makeFakeChild,
};
