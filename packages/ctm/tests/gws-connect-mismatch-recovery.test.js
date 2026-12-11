'use strict';
// @test-inputs: ../public/js/setup.js
// Account-mismatch recovery keeps the original owner context through its synchronous
// confirmation and reconnect POST; all identity and response values here are fixtures.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const SetupPrivateServicesLifetime = require('../public/js/setup-private-services-lifetime');

// The Memda bridge path prefix is stable HTTP protocol, not a spelling of this repository's
// layout: keep it in one place and compose the route suffixes, which stay byte-identical to the
// wire paths the browser client calls.
const MEMDA_API = '/api/memda';

function ownerAuth(ownerSessionId, ownerGeneration) {
  return {
    authenticated: true,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId,
    ownerGeneration,
    isLoopback: false,
  };
}

function createFixture(initialAuth, options = {}) {
  const { webcrypto } = require('node:crypto');
  const location = { origin: 'https://gws-mismatch-fixture.test' };
  const storage = new Map();
  const window = {
    crypto: webcrypto,
    location,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
  };
  let auth = initialAuth;
  const identityFetch = async url => {
    const pathname = new URL(url, location.origin).pathname;
    if (pathname === '/api/auth/identity') {
      const identity = { instanceId: 'gws-mismatch-fixture-instance' };
      return new Response(JSON.stringify({
        ok: true, auth, manifest: { ok: true, instanceId: identity.instanceId, identity },
      }), { status: 200 });
    }
    throw new Error(`unexpected private-scope fixture request: ${pathname}`);
  };
  const scope = PrivateStateScope.createPrivateStateScope({ fetch: identityFetch, location, crypto: webcrypto, storage: window.localStorage });
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window,
    scopeApi: { createPrivateStateScope: () => scope },
    desktopAccess: { getRawFetch: () => identityFetch },
  });
  const access = runtime.createAccessFacade();
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimer = 0;
  const toasts = [];
  const confirms = [];
  const requests = [];
  const document = options.document || { getElementById: () => null };
  const lifetime = SetupPrivateServicesLifetime.create({
    getAccess: () => access,
    getToken: () => 'fixture-gws-token',
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (options.fetch) return options.fetch(url, init);
      throw new Error(`unexpected fixture GWS action request: ${url}`);
    },
    getEventSource: () => null,
    AbortController,
    window,
    document,
    isSetupVisible: () => true,
    setTimeout: callback => { const id = ++nextTimer; timeouts.set(id, callback); return id; },
    clearTimeout: id => { timeouts.delete(id); },
    setInterval: (callback, ms) => { const id = ++nextTimer; intervals.set(id, { callback, ms }); return id; },
    clearInterval: id => { intervals.delete(id); },
    renderConnectedServices: () => true,
    renderLoadError() {},
    clearView() {},
    setupToast: (...args) => { toasts.push(args); options.setupToast?.(...args); },
    toastOAuthNotice() {},
    confirm: message => { confirms.push(message); return options.confirm ? options.confirm(message) : false; },
    reportPollError: (_scope, error) => error?.message || String(error || ''),
    pollTimeoutText: message => message,
    pollTimedOut: () => false,
    findGoogleAccount: (data, email, profileId) => (data?.accounts || []).find(account => account.email === email
      && (!profileId || account.profileId === profileId)) || null,
  });
  return {
    runtime, access, lifetime, requests, toasts, confirms, intervals, timeouts,
    setAuth: value => { auth = value; },
    getAuth: () => auth,
  };
}

async function preparedContext(fixture) {
  const lease = await fixture.runtime.prepare();
  assert.ok(lease && fixture.access.capture() === lease, 'the real Root runtime prepared the fixture owner');
  const context = fixture.lifetime.begin('mismatch-test');
  assert.ok(context && await fixture.access.verifyCurrent(lease), 'the actual facade and lease are current');
  return context;
}

test('account_mismatch confirmation reconnects the expected fixture account under its captured lease', async () => {
  const fixture = createFixture(ownerAuth('fixture-gws-mismatch-owner-A', 61), {
    confirm: () => true,
    fetch: async (_url, _init) => new Response(JSON.stringify({ ok: true, flowId: 'fixture-mismatch-flow' }), { status: 200 }),
  });

  try {
    const context = await preparedContext(fixture);
    const handled = await fixture.lifetime.handleGoogleAuthError(context, {
      status: 'error',
      email: 'fixture-work@example.test',
      metadata: {
        code: 'account_mismatch',
        expectedEmail: 'fixture-work@example.test',
        actualEmail: 'fixture-personal@example.test',
        profileId: 'fixture-work-profile',
      },
    }, 'fallback-profile');
    assert.equal(handled, true);
    assert.equal(fixture.requests[0].url, MEMDA_API + '/gws/accounts/reauth');
    assert.deepEqual(JSON.parse(fixture.requests[0].init.body), {
      email: 'fixture-work@example.test', profileId: 'fixture-work-profile',
    });
    assert.match(fixture.confirms[0], /fixture-personal@example\.test/);
    assert.equal(fixture.intervals.size, 1, 'the returned fixture flow is polled through its owned timer');
  } finally {
    fixture.runtime.invalidate();
  }
  assert.equal(fixture.intervals.size, 0, 'retirement clears the original owner poll');
});

test('account_mismatch cancellation handles the error without reconnecting', async () => {
  const fixture = createFixture(ownerAuth('fixture-gws-mismatch-cancel-owner', 62), { confirm: () => false });
  try {
    const context = await preparedContext(fixture);
    const handled = await fixture.lifetime.handleGoogleAuthError(context, {
      status: 'error',
      email: 'fixture-work@example.test',
      metadata: { code: 'account_mismatch', expectedEmail: 'fixture-work@example.test', actualEmail: 'fixture-personal@example.test' },
    }, null);
    assert.equal(handled, true, 'the caller does not show the raw OAuth error toast');
    assert.equal(fixture.requests.length, 0, 'Cancel sends no fixture reconnect request');
    assert.deepEqual(fixture.toasts, []);
  } finally {
    fixture.runtime.invalidate();
  }
});

// ── Settings → Connected Services → GitHub lifetime ────────────────────
// The GitHub card's protocol/lease lives in public/js/setup-github-lifetime.js and its DOM glue in
// public/js/setup-github-accounts.js. These cases drive the LIFETIME directly with a fake renderer,
// a fake fetch router and a fake timer queue: no child process, no network, no filesystem.

const SetupGitHubLifetime = require('../public/js/setup-github-lifetime');
const SetupGitHubAccounts = require('../public/js/setup-github-accounts');

const GH_ORIGIN = 'https://setup-github-fixture.test';
const GH_SELF = 'fixture-gh-machine-A';
const GH_PEER = 'fixture-gh-machine-B';

// A microtask/macrotask barrier: never a sleep, always a causal flush of already-queued work.
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// Wait on a CONDITION (never a delay): flush queued work until the predicate holds.
async function flushUntil(predicate, attempts = 100) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return true;
    await flush();
  }
  return predicate();
}

function ghResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function ghListBody(machineId, extra = {}) {
  return {
    machineId,
    revision: 7,
    nativeGh: { version: '2.103.3', qualified: true },
    accounts: [],
    bindings: { machine: null, projects: {} },
    candidates: [],
    checkedAt: '2026-11-09T00:00:00.000Z',
    ...extra,
  };
}

function createGithubFixture(options = {}) {
  const { webcrypto } = require('node:crypto');
  const location = { origin: GH_ORIGIN };
  const storage = new Map();
  const window = {
    crypto: webcrypto,
    location,
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
  };
  const authRef = { value: options.auth || ownerAuth('fixture-gh-owner-A', 71) };
  const identityFetch = async (url) => {
    const pathname = new URL(url, location.origin).pathname;
    if (pathname === '/api/auth/identity') {
      return new Response(JSON.stringify({
        ok: true,
        auth: authRef.value,
        manifest: { ok: true, instanceId: GH_SELF, identity: { instanceId: GH_SELF } },
      }), { status: 200 });
    }
    throw new Error(`unexpected private-scope fixture request: ${pathname}`);
  };
  function buildOwner() {
    const scope = PrivateStateScope.createPrivateStateScope({
      fetch: identityFetch, location, crypto: webcrypto, storage: window.localStorage,
    });
    const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
      window,
      scopeApi: { createPrivateStateScope: () => scope },
      desktopAccess: { getRawFetch: () => identityFetch },
    });
    return { runtime, access: runtime.createAccessFacade() };
  }

  const owner = buildOwner();
  let access = owner.access;
  const timers = new Map();
  let nextTimer = 0;
  const calls = [];
  const signals = [];
  const renders = [];
  const cleared = [];
  const toasts = [];
  const routes = (options.routes || []).slice();
  let lifetime = null;

  const fetchImpl = async (url, init) => {
    const parsed = new URL(url, GH_ORIGIN);
    const method = (init && init.method) || 'GET';
    calls.push({ url, path: parsed.pathname, method, search: parsed.searchParams, init: init || {} });
    if (init && init.signal) signals.push(init.signal);
    for (const route of routes) {
      if (route.method === method && route.path === parsed.pathname) {
        return route.respond({ url, path: parsed.pathname, method, search: parsed.searchParams, init: init || {} });
      }
    }
    throw new Error(`unexpected github fixture request: ${method} ${parsed.pathname}`);
  };

  lifetime = SetupGitHubLifetime.create({
    getAccess: () => access,
    getToken: () => 'fixture-gh-token',
    fetch: fetchImpl,
    AbortController,
    setTimeout: (callback, ms) => { const id = ++nextTimer; timers.set(id, { callback, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    now: () => (typeof options.now === 'function' ? options.now() : 1_000),
    confirm: () => (typeof options.confirm === 'function' ? options.confirm() === true : true),
    setupToast: (...args) => { toasts.push(args); },
    renderAccounts: (context, payload) => {
      renders.push({ context, payload });
      const container = { nodes: new Set(), contains(node) { return this.nodes.has(node); } };
      if (typeof options.onRender === 'function') options.onRender(context, payload, container, lifetime);
      return {
        container,
        promptEl: { replaceChildren() {} },
        errorEl: { replaceChildren() {} },
        projectInput: { value: '' },
        projectAccount: { value: '' },
      };
    },
    clearView: (view) => { cleared.push(view); },
    onAccessLost: () => { options.onAccessLost?.(); },
  });

  return {
    lifetime, calls, signals, renders, cleared, toasts, routes, timers, authRef,
    getAccess: () => access,
    switchOwner(authValue) {
      authRef.value = authValue;
      owner.runtime.invalidate();
      const next = buildOwner();
      access = next.access;
      this.access = next.access;
      this.runtime = next.runtime;
      return next;
    },
    runtime: owner.runtime,
    access: owner.access,
  };
}

const GH_DEFAULT_ROUTES = [
  {
    method: 'GET',
    path: '/api/instance/manifest',
    respond: () => ghResponse(200, { ok: true, identity: { instanceId: GH_SELF, displayName: 'Fixture A' } }),
  },
  {
    method: 'GET',
    path: '/api/machines',
    respond: () => ghResponse(200, { machines: [
      { instanceId: GH_SELF, displayName: 'Fixture A', health: 'ok' },
      { instanceId: GH_PEER, displayName: 'Fixture B', health: 'ok' },
    ] }),
  },
  {
    method: 'GET',
    path: MEMDA_API + '/github/accounts',
    respond: (req) => ghResponse(200, ghListBody(req.search.get('machine'))),
  },
  {
    method: 'POST',
    path: MEMDA_API + '/github/accounts/adopt',
    respond: () => ghResponse(200, { account: { accountId: 'fixture-account-1', login: 'fixture-login' }, machineId: GH_SELF }),
  },
];

test('github card: a missing or unregisterable facade causes zero IO', async () => {
  let fetchCalls = 0;
  const countingFetch = async () => { fetchCalls += 1; throw new Error('no IO expected'); };
  const deps = {
    getToken: () => 'fixture-gh-token',
    fetch: countingFetch,
    AbortController,
    setTimeout: () => 0,
    clearTimeout: () => {},
    renderAccounts: () => null,
    clearView: () => true,
  };
  const noAccess = SetupGitHubLifetime.create({ ...deps, getAccess: () => null });
  assert.equal(await noAccess.load(null), null);
  assert.equal(await noAccess.selectMachine(null, GH_PEER), null);
  const failingDisposer = SetupGitHubLifetime.create({
    ...deps,
    getAccess: () => ({
      capture: () => 'fixture-lease',
      isCurrent: () => true,
      verifyCurrent: async () => true,
      registerDisposer: () => false,
    }),
  });
  assert.equal(await failingDisposer.load(null), null);
  assert.equal(fetchCalls, 0, 'no manifest, machine or list read happens without a registered owner');
});

test('github card: first load reads manifest, machines and the selected machine list no-store', async () => {
  const fixture = createGithubFixture({ routes: GH_DEFAULT_ROUTES });
  try {
    const lease = await fixture.runtime.prepare();
    assert.ok(lease && fixture.getAccess().capture() === lease, 'the real runtime prepared the fixture owner');

    const data = await fixture.lifetime.load(null);
    assert.equal(data.machineId, GH_SELF);

    const manifestRead = fixture.calls.find((call) => call.path === '/api/instance/manifest');
    const machinesRead = fixture.calls.find((call) => call.path === '/api/machines');
    const listRead = fixture.calls.find((call) => call.path === MEMDA_API + '/github/accounts');
    assert.equal(fixture.calls.length, 3, 'the first load is exactly manifest + machines + list');
    assert.equal(manifestRead.init.cache, 'no-store');
    assert.equal(machinesRead.init.cache, 'no-store');
    assert.equal(listRead.init.cache, 'no-store');
    assert.equal(listRead.search.get('machine'), GH_SELF, 'the list read names the selected machine');
    assert.equal(fixture.renders.at(-1).payload.machineOptions.length, 2);
    assert.equal(fixture.renders.at(-1).payload.machineOptions[0].local, true, 'the local option is labelled first');

    await fixture.lifetime.adopt(null, { nativeProfileId: 'fixture-native-profile', login: 'fixture-login' });
    const post = fixture.calls.find((call) => call.method === 'POST');
    assert.equal(post.path, MEMDA_API + '/github/accounts/adopt');
    assert.equal(post.search.get('machine'), GH_SELF, 'every POST carries the selected machine');
    assert.equal(post.init.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(post.init.body), {
      nativeProfileId: 'fixture-native-profile', login: 'fixture-login', expectedRevision: 7,
    });
  } finally {
    fixture.runtime.invalidate();
  }
});

test('github card: a machine switch retires the held previous-machine response', async () => {
  let releaseA = null;
  const heldA = new Promise((resolve) => { releaseA = resolve; });
  const fixture = createGithubFixture({
    routes: GH_DEFAULT_ROUTES.map((route) => (route.path === MEMDA_API + '/github/accounts'
      ? {
        ...route,
        respond: async (req) => {
          if (req.search.get('machine') === GH_SELF) await heldA;
          return ghResponse(200, ghListBody(req.search.get('machine')));
        },
      }
      : route)),
  });
  try {
    const lease = await fixture.runtime.prepare();
    assert.ok(lease);
    const loadA = fixture.lifetime.load(null);
    assert.equal(await flushUntil(() => fixture.calls.some((call) => call.path === MEMDA_API + '/github/accounts')), true,
      'A reached its list read');

    const loadB = fixture.lifetime.selectMachine(null, GH_PEER);
    await loadB;
    assert.equal(fixture.renders.at(-1).payload.machineId, GH_PEER, 'B rendered its own list');
    releaseA();
    assert.equal(await loadA, null, 'A never published into B');
    assert.equal(fixture.renders.at(-1).payload.machineId, GH_PEER, 'A\'s late response changed nothing');
    assert.ok(fixture.signals.some((signal) => signal.aborted === true), 'A\'s in-flight request was aborted');
  } finally {
    fixture.runtime.invalidate();
  }
});

test('github card: a retired owner cannot publish, toast or re-request after its lease ends', async () => {
  let releasePost = null;
  const heldPost = new Promise((resolve) => { releasePost = resolve; });
  const routes = GH_DEFAULT_ROUTES.map((route) => (route.path === MEMDA_API + '/github/accounts/adopt'
    ? {
      ...route,
      respond: async () => {
        await heldPost;
        return ghResponse(200, { account: { accountId: 'fixture-account-1', login: 'fixture-login' }, machineId: GH_SELF });
      },
    }
    : route));
  const fixture = createGithubFixture({ routes });
  try {
    const lease = await fixture.runtime.prepare();
    assert.ok(lease);
    await fixture.lifetime.load(null);
    const pending = fixture.lifetime.adopt(null, { nativeProfileId: 'fixture-native-profile', login: 'fixture-login' });
    // Causal barrier on the ACTUAL first POST, not an assumed request count.
    assert.equal(await flushUntil(() => fixture.calls.some((call) => call.method === 'POST')), true,
      'the mutation reached its POST before the owner was retired');
    const rendersAtPost = fixture.renders.length;
    const callsAtPost = fixture.calls.length;

    fixture.switchOwner(ownerAuth('fixture-gh-owner-B', 72));
    await fixture.runtime.prepare();
    releasePost();
    assert.equal(await pending, null, 'the retired owner\'s mutation does not resolve into a publication');
    assert.equal(fixture.renders.length, rendersAtPost, 'no render happens after retirement');
    assert.equal(fixture.calls.length, callsAtPost, 'no follow-up request was made after retirement');
    assert.deepEqual(fixture.toasts, [], 'a retired owner never toasts');
    assert.ok(fixture.cleared.length >= 1, 'retirement cleared the private view');
    assert.equal(fixture.renders.at(-1).payload.pending, true, 'a retired owner cannot clear the busy latch');
  } finally {
    fixture.runtime.invalidate();
  }
});

test('github card: detached old controls and a revision conflict never replay the mutation', async () => {
  const nodes = [];
  let conflict = false;
  const routes = GH_DEFAULT_ROUTES.map((route) => (route.path === MEMDA_API + '/github/accounts/adopt'
    ? {
      ...route,
      respond: () => (conflict
        ? ghResponse(409, { error: { code: 'revision_conflict', message: 'stale' }, machineId: GH_SELF, revision: 9 })
        : ghResponse(200, { account: { accountId: 'fixture-account-1', login: 'fixture-login' }, machineId: GH_SELF })),
    }
    : route));
  const fixture = createGithubFixture({
    routes,
    onRender: (context, payload, container, lifetime) => {
      const node = { id: 'control-' + nodes.length };
      nodes.push({ node, context });
      container.nodes.add(node);
      lifetime.bindControl(context, node);
    },
  });
  try {
    const lease = await fixture.runtime.prepare();
    assert.ok(lease);
    await fixture.lifetime.load(null);
    const first = nodes.at(-1);
    assert.equal(fixture.lifetime.controlCurrent(first.context, first.node), true, 'a fresh control is current');

    // A newer render replaces the view: the previously captured control is detached.
    await fixture.lifetime.refresh(null);
    assert.equal(fixture.lifetime.controlCurrent(first.context, first.node), false, 'a detached old control is rejected');
    const postsBefore = fixture.calls.filter((call) => call.method === 'POST').length;
    // The card dispatches only through the guard; a detached control therefore issues nothing.
    if (fixture.lifetime.controlCurrent(first.context, first.node)) {
      await fixture.lifetime.adopt(first.context, { nativeProfileId: 'p', login: 'l' });
    }
    assert.equal(fixture.calls.filter((call) => call.method === 'POST').length, postsBefore,
      'a detached control sends no request');

    // One mutation at a time per owner: the second concurrent call is refused without a request —
    // and, the regression this guards, without invalidating the FIRST call's own context (the
    // refusal must not bump the mutation generation), so the first mutation still reaches its POST.
    const current = nodes.at(-1);
    const postsBeforePair = fixture.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/adopt')).length;
    const [firstResult, secondResult] = await Promise.all([
      fixture.lifetime.adopt(current.context, { nativeProfileId: 'p', login: 'l' }),
      fixture.lifetime.adopt(current.context, { nativeProfileId: 'p', login: 'l' }),
    ]);
    assert.ok(firstResult, 'the first mutation ran');
    assert.equal(secondResult, null, 'the concurrent second mutation is refused');
    assert.equal(
      fixture.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/adopt')).length,
      postsBeforePair + 1,
      'exactly one adopt POST: the refused call neither aborted the first nor sent its own',
    );

    conflict = true;
    const postsBeforeConflict = fixture.calls.filter((call) => call.method === 'POST').length;
    // The first mutation re-rendered the card (reload + busy release), so re-acquire the CURRENT
    // control/context instead of reusing the pre-mutation capture.
    const latest = nodes.at(-1);
    assert.equal(await fixture.lifetime.adopt(latest.context, { nativeProfileId: 'p', login: 'l' }), null);
    const posts = fixture.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/adopt'));
    assert.equal(posts.length, postsBeforeConflict + 1,
      'a revision conflict reloads the correct machine and never replays the POST');
    const listReads = fixture.calls.filter((call) => call.method === 'GET' && call.path === MEMDA_API + '/github/accounts');
    assert.equal(listReads.at(-1).search.get('machine'), GH_SELF, 'the reload targets the same selected machine');
  } finally {
    fixture.runtime.invalidate();
  }
});

test('github card: a pending login prompt polls on the fake clock and clears on the terminal state', async () => {
  const flowId = 'provider-abc123';
  let terminal = false;
  const routes = GH_DEFAULT_ROUTES.concat([
    {
      method: 'POST',
      path: MEMDA_API + '/github/accounts/connect',
      respond: () => ghResponse(200, {
        flowId, machineId: GH_SELF, status: 'pending', terminal: false, revision: 3,
        presentationAvailable: true,
        presentation: { text: 'Enter code FIXTURE-CODE at the device page', links: ['https://github.com/login/device'], truncated: false },
      }),
    },
    {
      method: 'GET',
      path: MEMDA_API + '/github/flows/' + flowId,
      respond: () => ghResponse(200, terminal
        ? { flowId, machineId: GH_SELF, status: 'complete', terminal: true, revision: 4, accountId: 'fixture-account-1' }
        : {
          flowId, machineId: GH_SELF, status: 'pending', terminal: false, revision: 3,
          presentationAvailable: true,
          presentation: { text: 'Enter code FIXTURE-CODE at the device page', links: ['https://github.com/login/device'], truncated: false },
        }),
    },
  ]);
  const fixture = createGithubFixture({ routes });
  try {
    const lease = await fixture.runtime.prepare();
    assert.ok(lease);
    await fixture.lifetime.load(null);

    await fixture.lifetime.connect(null);
    const withPrompt = fixture.renders.at(-1).payload;
    assert.ok(withPrompt.prompt, 'the pending flow publishes its device prompt');
    assert.match(withPrompt.prompt.text, /FIXTURE-CODE/);
    assert.deepEqual(withPrompt.prompt.links, ['https://github.com/login/device']);
    assert.equal(fixture.timers.size, 1, 'exactly one poll timer is queued — never overlapping');

    terminal = true;
    const [timerId, entry] = [...fixture.timers.entries()][0];
    fixture.timers.delete(timerId);
    entry.callback();
    await flushUntil(() => fixture.timers.size === 0 && fixture.toasts.length > 0);

    const settled = fixture.renders.at(-1).payload;
    assert.equal(settled.prompt, null, 'the terminal flow clears the visible prompt immediately');
    assert.equal(settled.status, 'ready');
    assert.equal(settled.revision, 7, 'a successful completion refreshed the same machine list');
    assert.equal(fixture.timers.size, 0, 'no poll timer survives the terminal state');
    assert.deepEqual(fixture.toasts.at(-1), ['GitHub connected', 'success']);
    assert.equal(fixture.lifetime.currentFlow(null), null, 'the local poll is dropped without a secret POST');
  } finally {
    fixture.runtime.invalidate();
  }
});

function ghFlow(flowId, extra = {}) {
  return {
    flowId, machineId: GH_SELF, status: 'pending', terminal: false, revision: 3,
    presentationAvailable: true,
    presentation: { text: 'Enter code ABCD-1234', links: ['https://github.com/login/device'], truncated: false },
    ...extra,
  };
}

function ghAccount(accountId, login) {
  return {
    accountId, provider: 'github', host: 'github.com', login, enabled: true, connected: true,
    configured: true, machineId: GH_SELF, profileId: 'fixture-profile', verifiedAt: '2026-11-09T00:05:00.000Z',
    checkedAt: '2026-11-09T00:05:00.000Z', lastApiOutcome: 'ok', storage: 'keyring',
    status: { api: 'ok', cli: 'configured', mcp: 'unknown' },
  };
}

function fireNextPoll(fixture) {
  const entry = [...fixture.timers.entries()][0];
  assert.ok(entry, 'a poll timer is queued');
  fixture.timers.delete(entry[0]);
  entry[1].callback();
}

// 401 and 403 are handled by HTTP STATUS: the body may be a bare string (no `error.code`), and the
// card must still stop, drop the private prompt and never retry.
for (const authStatus of [401, 403]) {
  test(`github card: a ${authStatus} poll answer drops the private prompt and never retries`, async () => {
    const flowId = 'provider-auth-lost-' + authStatus;
    let answer = 0;
    const routes = GH_DEFAULT_ROUTES.concat([
      { method: 'POST', path: MEMDA_API + '/github/accounts/connect', respond: () => ghResponse(200, ghFlow(flowId)) },
      {
        method: 'GET',
        path: MEMDA_API + '/github/flows/' + flowId,
        respond: () => (answer ? ghResponse(answer, 'Unauthorized') : ghResponse(200, ghFlow(flowId))),
      },
    ]);
    const fixture = createGithubFixture({ routes });
    try {
      await fixture.runtime.prepare();
      await fixture.lifetime.load(null);
      await fixture.lifetime.connect(null);
      assert.ok(fixture.renders.at(-1).payload.prompt, 'the device prompt is visible while pending');
      const readsAtPrompt = fixture.calls.length;

      answer = authStatus;
      fireNextPoll(fixture);
      assert.equal(await flushUntil(() => fixture.calls.length > readsAtPrompt), true, 'the poll was answered');
      assert.equal(await flushUntil(() => fixture.timers.size === 0), true, 'no poll timer survives an access loss');
      const settled = fixture.renders.at(-1).payload;
      assert.equal(settled.prompt, null, 'the private prompt is dropped immediately');
      assert.equal(settled.accounts.length, 0);
      assert.equal(settled.status, 'error');
      assert.equal(settled.code, 'access_denied');
      const readsAfterLoss = fixture.calls.length;
      await flush();
      assert.equal(fixture.calls.length, readsAfterLoss, 'an access loss is never retried');
      assert.deepEqual(fixture.toasts, [], 'an access loss never toasts success');
    } finally {
      fixture.runtime.invalidate();
    }
  });
}

test('github card: cancel posts the LATEST polled revision on the polled machine and clears every volatile trace', async () => {
  const flowId = 'provider-cancel-fixture';
  const routes = GH_DEFAULT_ROUTES.concat([
    { method: 'POST', path: MEMDA_API + '/github/accounts/connect', respond: () => ghResponse(200, ghFlow(flowId, { revision: 3 })) },
    { method: 'GET', path: MEMDA_API + '/github/flows/' + flowId, respond: () => ghResponse(200, ghFlow(flowId, { revision: 5 })) },
    {
      method: 'POST',
      path: MEMDA_API + '/github/flows/' + flowId + '/cancel',
      respond: () => ghResponse(200, {
        flowId, machineId: GH_SELF, provider: 'github', status: 'canceled', terminal: true, revision: 6,
      }),
    },
  ]);
  const fixture = createGithubFixture({ routes });
  try {
    await fixture.runtime.prepare();
    await fixture.lifetime.load(null);
    await fixture.lifetime.connect(null);
    assert.ok(fixture.renders.at(-1).payload.prompt, 'the device prompt is visible while pending');
    assert.equal(fixture.lifetime.currentFlow(null).revision, 3, 'the flow starts at the connect revision');
    assert.equal(fixture.timers.size, 1, 'exactly one poll is scheduled');

    fireNextPoll(fixture);
    assert.equal(await flushUntil(() => fixture.lifetime.currentFlow(null)?.revision === 5), true,
      'the poll moved the owned flow to the polled revision');

    // A control/turn that already ENDED carries a stale context: it cannot cancel, and it must not
    // stop or re-post the still-pending flow. (The public begin/finish pair is the fixture's own
    // atomic context, so no render generation is disturbed.)
    const detached = fixture.lifetime.begin('fixture-detached-control', null, {});
    assert.equal(fixture.lifetime.finish(detached), true);
    assert.equal(fixture.lifetime.isCurrent(detached), false, 'the old control context is stale');
    const callsBeforeDetached = fixture.calls.length;
    assert.equal(await fixture.lifetime.cancelOwnedFlow(detached), null, 'a detached control cannot cancel');
    await flush();
    assert.equal(fixture.calls.length, callsBeforeDetached, 'a detached control sends no cancel');
    assert.equal(fixture.lifetime.currentFlow(null).revision, 5, 'its refusal left the pending flow untouched');
    assert.equal(fixture.timers.size, 1, 'and left the poll timer in place');

    const connects = () => fixture.calls.filter((call) => call.path === MEMDA_API + '/github/accounts/connect').length;
    const cancels = () => fixture.calls.filter((call) => call.path === MEMDA_API + '/github/flows/' + flowId + '/cancel');
    const connectsBefore = connects();
    const flow = await fixture.lifetime.cancelOwnedFlow(null);   // the CURRENT facade
    assert.equal(flow.status, 'canceled');

    assert.equal(cancels().length, 1, 'exactly one cancel POST');
    assert.equal(cancels()[0].method, 'POST');
    assert.equal(cancels()[0].search.get('machine'), GH_SELF, 'the cancel carries the POLLED machine');
    assert.deepEqual(JSON.parse(cancels()[0].init.body), { expectedRevision: 5 },
      'the latest polled revision, never the start revision');
    assert.equal(cancels()[0].init.headers['Content-Type'], 'application/json');

    const settled = fixture.renders.at(-1).payload;
    assert.equal(settled.prompt, null, 'the volatile device prompt is dropped on cancel');
    assert.equal(settled.promptUnavailable, false, 'and is not replaced by a stale-instructions notice');
    assert.equal(settled.polling, false);
    assert.equal(fixture.timers.size, 0, 'no poll timer survives the cancel');
    assert.equal(fixture.lifetime.currentFlow(null), null, 'no owned flow remains');

    const callsAfterCancel = fixture.calls.length;
    await flush();
    assert.equal(fixture.calls.length, callsAfterCancel, 'a cancel never retries or re-requests');
    assert.equal(connects(), connectsBefore, 'a cancel never starts a second Connect');
    assert.deepEqual(fixture.toasts, [], 'a canceled login never toasts success');
  } finally {
    fixture.runtime.invalidate();
  }
});

test('github card: a terminal completion cannot toast after the machine changed during its refresh', async () => {
  const flowId = 'provider-terminal-race';
  let terminal = false;
  let releaseReload = null;
  const heldReload = new Promise((resolve) => { releaseReload = resolve; });
  let selfReads = 0;
  const routes = GH_DEFAULT_ROUTES.map((route) => (route.path === MEMDA_API + '/github/accounts'
    ? {
      ...route,
      respond: async (req) => {
        if (req.search.get('machine') === GH_SELF) {
          selfReads += 1;
          if (terminal && selfReads > 1) await heldReload;
        }
        return ghResponse(200, ghListBody(req.search.get('machine'), { revision: 7 }));
      },
    }
    : route)).concat([
    { method: 'POST', path: MEMDA_API + '/github/accounts/connect', respond: () => ghResponse(200, ghFlow(flowId)) },
    {
      method: 'GET',
      path: MEMDA_API + '/github/flows/' + flowId,
      respond: () => ghResponse(200, terminal
        ? ghFlow(flowId, { status: 'complete', terminal: true, revision: 4 })
        : ghFlow(flowId)),
    },
  ]);
  const fixture = createGithubFixture({ routes });
  try {
    await fixture.runtime.prepare();
    await fixture.lifetime.load(null);
    await fixture.lifetime.connect(null);

    terminal = true;
    fireNextPoll(fixture);
    // Causal barrier: the completion reached its post-terminal refresh and is held inside it.
    assert.equal(await flushUntil(() => selfReads >= 2), true, 'the completion started its refresh');

    await fixture.lifetime.selectMachine(null, GH_PEER);
    releaseReload();
    await flushUntil(() => fixture.renders.at(-1).payload.machineId === GH_PEER);
    await flush();

    assert.deepEqual(fixture.toasts, [], 'a completion whose machine moved on never toasts');
    assert.equal(fixture.timers.size, 0, 'no timer survives the abandoned completion');
    const settled = fixture.renders.at(-1).payload;
    assert.equal(settled.machineId, GH_PEER, 'the view belongs to the newly selected machine');
    assert.equal(settled.accounts.length, 0, 'no machine-A account data leaks into machine B');
    assert.equal(settled.prompt, null);
  } finally {
    fixture.runtime.invalidate();
  }
});

test('github card: a detached machine select cannot switch and only registered machines are selectable', async () => {
  const nodes = [];
  const fixture = createGithubFixture({
    routes: GH_DEFAULT_ROUTES,
    onRender: (context, payload, container, lifetime) => {
      const node = { value: payload.machineId || '' };
      nodes.push({ node, context });
      container.nodes.add(node);
      lifetime.bindControl(context, node);
    },
  });
  try {
    await fixture.runtime.prepare();
    await fixture.lifetime.load(null);
    await fixture.lifetime.refresh(null);
    const detached = nodes[0];
    const callsBefore = fixture.calls.length;
    assert.equal(fixture.lifetime.controlCurrent(detached.context, detached.node), false, 'the old select is detached');
    if (fixture.lifetime.controlCurrent(detached.context, detached.node)) {
      await fixture.lifetime.selectMachine(detached.context, GH_PEER);
    }
    assert.equal(fixture.calls.length, callsBefore, 'a detached select issues no request');

    assert.equal(await fixture.lifetime.selectMachine(null, 'fixture-unregistered-machine'), null,
      'an unregistered machine id is refused');
    assert.equal(fixture.calls.length, callsBefore, 'the refusal happens before any request');

    const current = nodes.at(-1);
    assert.equal(fixture.lifetime.controlCurrent(current.context, current.node), true, 'the live select is current');
    await fixture.lifetime.selectMachine(current.context, GH_PEER);
    assert.equal(fixture.renders.at(-1).payload.machineId, GH_PEER, 'a registered peer still switches');
  } finally {
    fixture.runtime.invalidate();
  }
});

test('github card: the busy latch is released and republished after a mutation completes', async () => {
  let releaseAdopt = null;
  const held = new Promise((resolve) => { releaseAdopt = resolve; });
  const routes = GH_DEFAULT_ROUTES.map((route) => (route.path === MEMDA_API + '/github/accounts/adopt'
    ? { ...route, respond: async () => { await held; return ghResponse(200, { account: { accountId: 'a1', login: 'l' }, machineId: GH_SELF }); } }
    : route));
  const fixture = createGithubFixture({ routes });
  try {
    await fixture.runtime.prepare();
    await fixture.lifetime.load(null);
    const first = fixture.lifetime.adopt(null, { nativeProfileId: 'p', login: 'l' });
    assert.equal(await flushUntil(() => fixture.calls.some((call) => call.method === 'POST')), true);
    assert.equal(fixture.renders.at(-1).payload.pending, true, 'controls are disabled while the request is in flight');
    assert.equal(await fixture.lifetime.adopt(null, { nativeProfileId: 'p', login: 'l' }), null,
      'only one mutation runs at a time');
    releaseAdopt();
    await first;
    assert.equal(await flushUntil(() => fixture.renders.at(-1).payload.pending === false), true,
      'the latch is released and republished');
  } finally {
    fixture.runtime.invalidate();
  }
});

test('github card: a failed reload clears the previous machine green evidence but keeps its selection', async () => {
  let failing = false;
  const routes = GH_DEFAULT_ROUTES.map((route) => (route.path === MEMDA_API + '/github/accounts'
    ? {
      ...route,
      respond: (req) => (failing
        ? ghResponse(503, { error: { code: 'network_unavailable' }, machineId: req.search.get('machine'), revision: null })
        : ghResponse(200, ghListBody(req.search.get('machine'), {
          revision: 5, accounts: [ghAccount('fixture-a1', 'fixture-login')], bindings: { machine: 'fixture-a1', projects: {} },
        }))),
    }
    : route));
  const fixture = createGithubFixture({ routes });
  try {
    await fixture.runtime.prepare();
    await fixture.lifetime.load(null);
    assert.equal(fixture.renders.at(-1).payload.accounts.length, 1, 'the successful load shows the account');
    assert.ok(fixture.renders.at(-1).payload.nativeGh, 'and its CLI qualification');

    failing = true;
    await fixture.lifetime.refresh(null);
    const settled = fixture.renders.at(-1).payload;
    assert.equal(settled.status, 'error');
    assert.equal(settled.accounts.length, 0, 'the unverified roster is cleared');
    assert.equal(settled.nativeGh, null, 'the unverified CLI qualification is cleared');
    assert.equal(settled.revision, null);
    assert.equal(settled.bindings.machine, null, 'the unverified default binding is cleared');
    assert.equal(settled.machineId, GH_SELF, 'the selected machine survives the failure');
    assert.equal(settled.machineOptions.length, 2, 'its options survive too');
  } finally {
    fixture.runtime.invalidate();
  }
});

test('github card: the DOM glue renders honest partial facts and no hidden fallback', () => {
  const controller = SetupGitHubAccounts.create({ document: null });
  assert.equal(controller.load(null) instanceof Promise, true);
  assert.equal(SetupGitHubLifetime.normalizeProjectKey('owner/repo'), 'owner/repo');
  assert.equal(SetupGitHubLifetime.normalizeProjectKey('https://github.com/owner/repo.git'), 'https://github.com/owner/repo.git');
  assert.equal(SetupGitHubLifetime.normalizeProjectKey('/tmp/github-fixture/private-path'), null);
  assert.equal(SetupGitHubLifetime.normalizeProjectKey('~/repo'), null);
  assert.equal(SetupGitHubLifetime.PRESENTATION_MAX_BYTES, 16 * 1024);
  assert.equal(SetupGitHubLifetime.DEVICE_LOGIN_URL, 'https://github.com/login/device');
});

test('confirmation re-verifies raw owner identity before reconnecting', async () => {
  const fixture = createFixture(ownerAuth('fixture-gws-mismatch-switch-A', 63), {
    confirm: () => {
      fixture.setAuth(ownerAuth('fixture-gws-mismatch-switch-B', 64));
      return true;
    },
  });
  try {
    const context = await preparedContext(fixture);
    const handled = await fixture.lifetime.handleGoogleAuthError(context, {
      email: 'fixture-work@example.test',
      metadata: { code: 'account_mismatch', expectedEmail: 'fixture-work@example.test', actualEmail: 'fixture-personal@example.test' },
    }, null);
    assert.equal(handled, true);
    assert.equal(fixture.requests.length, 0, 'the changed raw identity prevents reconnect under B');
    assert.deepEqual(fixture.toasts, []);
  } finally {
    fixture.runtime.invalidate();
  }
});

test('a non-mismatch error remains available to the caller fallback', async () => {
  const fixture = createFixture(ownerAuth('fixture-gws-non-mismatch-owner', 65), { confirm: () => true });
  try {
    const context = await preparedContext(fixture);
    const handled = await fixture.lifetime.handleGoogleAuthError(context, {
      status: 'error', error: 'fixture_oauth_failed', metadata: { email: 'fixture-work@example.test' },
    }, null);
    assert.equal(handled, false);
  } finally {
    fixture.runtime.invalidate();
  }
});

test('policy recovery presents the supplied fixture guidance only under the current lease', async () => {
  let focused = false;
  let scrolled = false;
  const form = { open: false, scrollIntoView: () => { scrolled = true; } };
  const label = { focus: () => { focused = true; } };
  const fixture = createFixture(ownerAuth('fixture-gws-policy-owner', 66), {
    document: { getElementById: id => id === 'setup-gws-oauth-client-form' ? form : label },
  });
  try {
    const context = await preparedContext(fixture);
    const handled = await fixture.lifetime.handleGoogleAuthError(context, {
      metadata: {
        code: 'org_policy_blocked',
        recovery: 'suggest_helper_or_byo',
        userMessage: 'Use a fixture-approved OAuth client.',
      },
    }, null);
    assert.equal(handled, true);
    assert.deepEqual(fixture.toasts, [['Use a fixture-approved OAuth client.', 'error']]);
    assert.equal(form.open, true);
    assert.equal(scrolled, true);
    assert.equal(focused, true);
  } finally {
    fixture.runtime.invalidate();
  }
});

// ── The Settings page's OWN GitHub card loader (public/js/setup.js) ─────────────────────
// These cases run the REAL loader: the whole public/js/setup.js script is evaluated in a vm with a
// minimal window/document, and the loader is reached through a TEST-ONLY observability hook injected
// into the test's own copy of the source at setup.js's single `window.SETUP = SETUP;` line — never a
// new production test API. The DOM stub completes each classic <script> through its OWN onload/onerror
// event, so there is no clock and no sleep. Only the DOM, the asset completion and the external
// GitHub-accounts bootstrap API are stubbed; the owner facade is the real one.

const SETUP_SOURCE_PATH = path.join(__dirname, '..', 'public', 'js', 'setup.js');
const SETUP_HOOK_ANCHOR = 'window.SETUP = SETUP;';
const SETUP_PAGE_SCRIPT_SRC = '/js/setup.js?v=fixture-epoch';
const GITHUB_CARD_ASSET_SRCS = [
  '/js/setup-github-lifetime.js?v=fixture-epoch',
  '/js/setup-github-accounts.js?v=fixture-epoch',
];

let setupSourceText = null;
function setupSource() {
  if (setupSourceText === null) setupSourceText = fs.readFileSync(SETUP_SOURCE_PATH, 'utf8');
  return setupSourceText;
}

function instrumentedSetupSource() {
  const source = setupSource();
  const at = source.indexOf(SETUP_HOOK_ANCHOR);
  assert.notEqual(at, -1, 'setup.js still assigns window.SETUP at its page tail');
  assert.equal(source.indexOf(SETUP_HOOK_ANCHOR, at + SETUP_HOOK_ANCHOR.length), -1,
    'the window.SETUP assignment is unique');
  const hook = '\nwindow.__setupGitHubCardLoader = { loadConnectedServices: loadConnectedServices };';
  return source.slice(0, at + SETUP_HOOK_ANCHOR.length) + hook + source.slice(at + SETUP_HOOK_ANCHOR.length);
}

function loaderProbe(world) {
  const probe = world.pageWindow.__setupGitHubCardLoader;
  assert.ok(probe && typeof probe.loadConnectedServices === 'function',
    'setup.js exposed its loader through the test-only observability hook');
  return probe.loadConnectedServices;
}

async function createPrivateRuntimeFixture(ownerSessionId, ownerGeneration) {
  const { webcrypto } = require('node:crypto');
  const location = { origin: 'https://setup-github-loader-fixture.test', hash: '' };
  const storage = new Map();
  const pageWindow = {
    crypto: webcrypto,
    location,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
  };
  let auth = ownerAuth(ownerSessionId, ownerGeneration);
  const identityFetch = async url => {
    const pathname = new URL(url, location.origin).pathname;
    if (pathname === '/api/auth/identity') {
      const identity = { instanceId: 'setup-github-loader-fixture' };
      return new Response(JSON.stringify({
        ok: true, auth, manifest: { ok: true, instanceId: identity.instanceId, identity },
      }), { status: 200 });
    }
    throw new Error(`unexpected private-scope fixture request: ${pathname}`);
  };
  const scope = PrivateStateScope.createPrivateStateScope({
    fetch: identityFetch, location, crypto: webcrypto, storage: pageWindow.localStorage,
  });
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: pageWindow,
    scopeApi: { createPrivateStateScope: () => scope },
    desktopAccess: { getRawFetch: () => identityFetch },
  });
  return {
    runtime,
    access: runtime.createAccessFacade(),
    pageWindow,
    setAuth: value => { auth = value; },
    prepare: () => runtime.prepare(),
  };
}

function createLoaderSandbox(options = {}) {
  const calls = { assets: [], removed: [], cards: [], toasts: [], contexts: [], animationFrames: 0 };
  const held = [];
  const state = { token: options.token === undefined ? 'fixture-setup-token' : options.token };
  const gwsPromise = options.gwsPromise || Promise.resolve({ fixture: 'gws-load-result' });
  const lifetimeApi = { create: () => null };
  const accountsApi = {
    loadConnectedAccounts: deps => { calls.cards.push(deps); return { fixture: 'github-card-controller' }; },
  };
  const pageWindow = options.window || { location: { hash: '' } };
  if (!pageWindow.location) pageWindow.location = { hash: '' };
  pageWindow.CTMSetupPrivateServicesLifetime = {
    ...SetupPrivateServicesLifetime,
    create: () => ({ loadConnectedServices: context => { calls.contexts.push(context); return gwsPromise; } }),
  };
  if (options.facade) pageWindow.CTMRootPrivateAccess = options.facade;

  const complete = node => {
    if (node.src.indexOf('setup-github-lifetime.js') !== -1) pageWindow.CTMSetupGitHubLifetime = lifetimeApi;
    else if (node.src.indexOf('setup-github-accounts.js') !== -1) pageWindow.CTMSetupGitHubAccounts = accountsApi;
    node.onload();
  };
  const head = {
    appendChild(node) {
      node.parentNode = head;
      calls.assets.push(node.src);
      if (options.holdAssets) held.push({ src: node.src, complete: () => complete(node), fail: () => node.onerror() });
      else complete(node);
      return node;
    },
    removeChild(node) { node.parentNode = null; calls.removed.push(node.src); return node; },
  };
  const scriptTags = [{ getAttribute: name => (name === 'src' ? SETUP_PAGE_SCRIPT_SRC : null) }];
  const document = {
    head,
    getElementById: () => null,
    getElementsByTagName: name => (name === 'script' ? scriptTags : []),
    createElement: tag => ({ tagName: tag, src: '', async: true, parentNode: null }),
  };
  const sandbox = {
    window: pageWindow,
    document,
    state,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    requestAnimationFrame: () => { calls.animationFrames += 1; return 0; },
    showToast: (text, color) => { calls.toasts.push({ text, color }); },
  };
  vm.runInNewContext(instrumentedSetupSource(), sandbox, { filename: SETUP_SOURCE_PATH });
  return { sandbox, pageWindow, document, calls, held, state, gwsPromise };
}

// Complete the DOM stub's held classic scripts causally (their own onload), one chained step at a
// time: the accounts asset is only appended after the lifetime asset resolves.
async function releaseHeldAssets(world) {
  for (let step = 0; step < 4 && world.held.length; step += 1) {
    world.held.shift().complete();
    await flush();
  }
}

test('setup.js loads the GitHub card as two fixed versioned classic assets once, lifetime before accounts', async () => {
  assert.equal(typeof SetupPrivateServicesLifetime.createGitHubCardBootstrap, 'function',
    'the already-loaded services module owns the reusable GitHub bootstrap');
  const owner = await createPrivateRuntimeFixture('fixture-setup-loader-owner-A', 91);
  const world = createLoaderSandbox({ window: owner.pageWindow, facade: owner.access });
  const lease = await owner.prepare();
  assert.ok(lease && owner.access.capture() === lease, 'the real runtime prepared the fixture owner');
  const load = loaderProbe(world);
  const gwsContext = { fixture: 'gws-load-context' };
  const returned = load(gwsContext);
  assert.equal(returned, world.gwsPromise, 'the GWS load promise is returned exactly, never awaited behind GitHub');
  assert.deepEqual(world.calls.contexts, [gwsContext], 'and the GWS lifetime received this context');
  // A concurrent second invocation shares the SAME in-flight module load.
  load({ fixture: 'gws-load-context-2' });
  assert.ok(await flushUntil(() => world.calls.cards.length === 2),
    'both invocations publish through their own captured owner');
  assert.deepEqual(world.calls.assets, GITHUB_CARD_ASSET_SRCS,
    'each fixed local asset is fetched exactly once, lifetime before accounts');
  assert.deepEqual(world.calls.removed, [], 'no script tag was removed');
  const deps = world.calls.cards[0];
  assert.equal(deps.window, owner.pageWindow, 'the card is wired to this page window');
  assert.equal(deps.getToken(), 'fixture-setup-token', 'the captured token reaches the card');
  assert.equal(typeof deps.setupToast, 'function');
  assert.equal(world.calls.animationFrames, 0, 'a bare hash never runs SETUP.init');
  owner.runtime.invalidate();
});

test('the card publishes nothing when the owner retires in flight, and the next owner reuses the warm modules', async () => {
  const owner = await createPrivateRuntimeFixture('fixture-setup-loader-owner-B', 92);
  const world = createLoaderSandbox({ window: owner.pageWindow, facade: owner.access, holdAssets: true });
  const lease = await owner.prepare();
  assert.ok(lease && owner.access.capture() === lease);
  const load = loaderProbe(world);
  load(null);
  assert.deepEqual(world.calls.assets, [GITHUB_CARD_ASSET_SRCS[0]],
    'the lifetime asset loads only while the captured owner is current');
  owner.setAuth(ownerAuth('fixture-setup-loader-owner-B2', 93));
  assert.equal(await owner.access.verifyCurrent(lease), false, 'the real facade rejects the retired raw identity');
  assert.equal(owner.access.capture(), null, 'and captures no lease');
  await releaseHeldAssets(world);
  await flush();
  assert.deepEqual(world.calls.cards, [], 'a retired owner never publishes a card');
  assert.deepEqual(world.calls.toasts, [], 'and never reports');
  const nextLease = await owner.prepare();
  assert.ok(nextLease && nextLease !== lease, 'the next owner receives a fresh genuine lease');
  load(null);
  assert.ok(await flushUntil(() => world.calls.cards.length === 1), 'the new owner publishes through the warm modules');
  assert.deepEqual(world.calls.assets, GITHUB_CARD_ASSET_SRCS, 'no asset is fetched twice');
  assert.equal(world.calls.cards[0].getToken(), 'fixture-setup-token');
  owner.runtime.invalidate();
});

test('a token change while the assets are in flight publishes no card under the stale token', async () => {
  const owner = await createPrivateRuntimeFixture('fixture-setup-loader-owner-C', 94);
  const world = createLoaderSandbox({ window: owner.pageWindow, facade: owner.access, holdAssets: true });
  const lease = await owner.prepare();
  assert.ok(lease);
  loaderProbe(world)(null);
  assert.deepEqual(world.calls.assets, [GITHUB_CARD_ASSET_SRCS[0]]);
  world.state.token = 'fixture-other-token';
  await releaseHeldAssets(world);
  await flush();
  assert.deepEqual(world.calls.cards, [], 'the changed token never publishes a card');
  assert.deepEqual(world.calls.toasts, [], 'and never reports');
  assert.deepEqual(world.calls.assets, GITHUB_CARD_ASSET_SRCS, 'the assets themselves still loaded');
  assert.equal(owner.access.capture(), lease, 'the facade lease itself is untouched');
  owner.runtime.invalidate();
});

test('a failed asset load removes the tag, reports the fixed error to the current owner, and permits a retry', async () => {
  const owner = await createPrivateRuntimeFixture('fixture-setup-loader-owner-D', 95);
  const world = createLoaderSandbox({ window: owner.pageWindow, facade: owner.access, holdAssets: true });
  const lease = await owner.prepare();
  assert.ok(lease);
  const load = loaderProbe(world);
  const returned = load(null);
  assert.equal(returned, world.gwsPromise, 'the GWS load is returned unchanged even when the asset fails');
  world.held.shift().fail();
  assert.ok(await flushUntil(() => world.calls.toasts.length === 1), 'the current owner is told once');
  assert.deepEqual(world.calls.toasts, [{ text: '\u2715 GitHub support could not be loaded.', color: 'var(--red, #f7768e)' }],
    'the report is the FIXED sentence, never the raw script error, a URL or the token');
  assert.deepEqual(world.calls.cards, [], 'a failed load publishes no card');
  assert.deepEqual(world.calls.removed, [GITHUB_CARD_ASSET_SRCS[0]], 'the failed script tag is removed');
  // The cached promise was cleared: a later invocation retries BOTH fixed assets and publishes.
  load(null);
  await releaseHeldAssets(world);
  assert.ok(await flushUntil(() => world.calls.cards.length === 1), 'the retry publishes the card');
  assert.deepEqual(world.calls.assets, [GITHUB_CARD_ASSET_SRCS[0], GITHUB_CARD_ASSET_SRCS[0], GITHUB_CARD_ASSET_SRCS[1]],
    'the retry refetches lifetime then accounts, and nothing else');
  owner.runtime.invalidate();
});

test('an asset failure that lands after the owner retired reports nothing', async () => {
  const owner = await createPrivateRuntimeFixture('fixture-setup-loader-owner-E', 96);
  const world = createLoaderSandbox({ window: owner.pageWindow, facade: owner.access, holdAssets: true });
  const lease = await owner.prepare();
  assert.ok(lease);
  loaderProbe(world)(null);
  assert.deepEqual(world.calls.assets, [GITHUB_CARD_ASSET_SRCS[0]]);
  owner.runtime.invalidate();
  assert.equal(owner.access.capture(), null, 'the real facade no longer holds the lease');
  world.held.shift().fail();
  await flush();
  await flush();
  assert.deepEqual(world.calls.toasts, [], 'a retired owner is never told about a failure it no longer owns');
  assert.deepEqual(world.calls.cards, []);
  assert.deepEqual(world.calls.removed, [GITHUB_CARD_ASSET_SRCS[0]],
    'the failed tag is still removed for the next owner');
});

test('no current owner means no asset load, no card, and the GWS load is unaffected', async () => {
  const bare = createLoaderSandbox({});
  assert.equal(loaderProbe(bare)(null), bare.gwsPromise, 'the GWS load is returned regardless');
  await flush();
  assert.deepEqual(bare.calls.assets, [], 'a page with no private facade fetches no asset');
  assert.deepEqual(bare.calls.cards, [], 'and publishes no card');

  const owner = await createPrivateRuntimeFixture('fixture-setup-loader-owner-F', 97);
  const lease = await owner.prepare();
  assert.ok(lease, 'the fixture owner is genuinely prepared');
  owner.runtime.invalidate();
  assert.equal(owner.access.capture(), null, 'the real facade holds no lease after retirement');
  const world = createLoaderSandbox({ window: owner.pageWindow, facade: owner.access });
  assert.equal(loaderProbe(world)(null), world.gwsPromise);
  await flush();
  assert.deepEqual(world.calls.assets, [], 'no asset is fetched without a current lease');
  assert.deepEqual(world.calls.cards, [], 'and no card is published');
});
