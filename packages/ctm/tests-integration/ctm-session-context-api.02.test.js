const assert = require('node:assert/strict');
const test = require('node:test');
// =============================================================================================
// The CTM
// session selector -- lib/github-session-context.js (the DI service + pure capture helper) and
// lib/api/github-account-sessions.js (the two routes). Everything below drives the REAL modules
// through injected maps and synthetic JSON: the provider store is never loaded, no real HOME is
// read, no child process is spawned and no database is initialised.
// =============================================================================================
const {
  createGithubSessionService,
  captureGithubSessionContext,
  githubRoleBlocked,
  readSessionSelector,
  sessionSelectorKey,
  SESSION_SELECTOR_KEY_PREFIX,
} = require('../lib/github-session-context');
const { createGithubSessionApi } = require('../lib/api/github-account-sessions');
const { listRegisteredRoutes } = require('../lib/api-router');
const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_C = '33333333-3333-4333-8333-333333333333';
const MACHINE_1 = 'minted-machine-one';
const MACHINE_2 = 'minted-machine-two';
const PROFILE_ID = `ghp_${'a'.repeat(32)}`;
const TOKEN_SENTINEL = 'ghp_sentinel_value_must_never_be_public';
function settingsStore(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getSetting(key, fallback = null) { return values.has(key) ? values.get(key) : fallback; },
    getSettingsByPrefix(prefix) {
      return [...values.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value }));
    },
    async setSetting(key, value) { values.set(key, value === null ? null : JSON.parse(JSON.stringify(value))); },
  };
}
function providerAccount(accountId, login, extra = {}) {
  return {
    accountId, profileId: PROFILE_ID, provider: 'github', host: 'github.com',
    githubUserId: '42', login, enabled: true, ...extra,
  };
}
/** A realistic provider snapshot: the SELECTION projection must drop nativeGh/nativeProfiles. */
function worldFixture({ revision = 5, machineId = MACHINE_1, accounts = [], bindings = {} } = {}) {
  return {
    version: 1,
    revision,
    ownerMachineId: machineId,
    nativeGh: { path: '/private/native/gh', version: '2.103.3' },
    nativeProfiles: { [PROFILE_ID]: { configDir: '/private/native/profiles/one', source: 'managed' } },
    accounts,
    bindings: { machine: null, projects: {}, ...bindings },
  };
}
// The service under test, wired entirely through DI. readWorld counts its calls and the settings
// store counts reads, so a role-blocked path can prove it touched nothing.
function sessionService({
  settings = {}, world = null, sessions = new Map(), ownerRows = new Map(), workerRows = new Set(),
  machine = () => MACHINE_1, instanceRole = 'primary', resolveParent = null, getOrigin = null,
  getSessionCwd = null, env = { HOME: '/nonexistent-home-for-test' },
} = {}) {
  const store = settingsStore(settings);
  const calls = { world: 0, settings: 0 };
  const dbModule = {
    getSetting(key, fallback) { calls.settings += 1; return store.getSetting(key, fallback); },
    getSettingsByPrefix(prefix) { return store.getSettingsByPrefix(prefix); },
    setSetting(key, value) { return store.setSetting(key, value); },
    // The REAL reader answers `exists:false` for an id this ledger does not know; only the ids a
    // test explicitly seeds are canonical rows.
    getCtmSessionOwnerRow: (id) => ownerRows.get(id) || { exists: false, currentOwner: '' },
    getWorkerSession: (id) => (workerRows.has(id) ? { ctm_session_id: id } : null),
  };
  const service = createGithubSessionService({
    dbModule,
    getSession: (id) => sessions.get(id) || null,
    resolveParentCtmSessionId: resolveParent || (() => ({ parent_ctm_session_id: '', parent_resolution: 'unresolved' })),
    getMachineId: machine,
    env,
    instanceRole,
    // Never spawn a child: the origin is injected per call or resolves to "no remote".
    getOrigin: getOrigin || (async () => null),
    getSessionCwd: getSessionCwd || undefined,
    readWorld: world ? async ({ machineId }) => { calls.world += 1; return { ...world, ownerMachineId: machineId }; } : undefined,
  });
  return { service, store, calls, dbModule };
}
function fakeRequest({ bearer = null } = {}) {
  return { method: 'POST', headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` } };
}
function fakeResponse() {
  return {
    status: 0, headers: {}, body: null, headersSent: false,
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status, headers) { this.status = status; this.headers = { ...this.headers, ...headers }; },
    end(data) { this.body = data ? JSON.parse(data) : null; },
  };
}
test('service: pinSelection is a compare-and-set that a later POST wins', async () => {
  const world = worldFixture({
    accounts: [providerAccount(ACCOUNT_A, 'octocat'), providerAccount(ACCOUNT_B, 'hubber')],
    bindings: { machine: ACCOUNT_A },
  });
  const { service, store } = sessionService({ world, sessions: new Map([['s-1', { cwd: '/repo' }]]) });
  const key = sessionSelectorKey('s-1');

  const inputs = await service.readLaunchInputs({ sessionId: 's-1' });
  const selection = await service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: null });
  assert.equal(selection.accountId, ACCOUNT_A);

  // A concurrent POST selects B while plan A is still in flight.
  const posted = await service.setSessionAccount({ sessionId: 's-1', accountId: ACCOUNT_B, expectedRevision: 5 });
  assert.equal(posted.appliesOn, 'next_spawn');

  // Plan A finishes late: its compare-and-set loses and the store keeps B.
  const pinned = await service.pinSelection({ sessionId: 's-1', selection, inputs });
  assert.equal(pinned.persisted, false);
  assert.equal(pinned.reason, 'superseded');
  assert.deepEqual(store.values.get(key), { version: 1, machineId: MACHINE_1, accountId: ACCOUNT_B });

  // A fresh plan that captured B does pin -- and only B.
  const freshInputs = await service.readLaunchInputs({ sessionId: 's-1' });
  const freshSelection = await service.resolveLaunchSelection({ inputs: freshInputs, cwd: '/repo', origin: null });
  assert.equal(freshSelection.accountId, ACCOUNT_B);
  const freshPin = await service.pinSelection({ sessionId: 's-1', selection: freshSelection, inputs: freshInputs });
  assert.equal(freshPin.persisted, true);
  assert.deepEqual(store.values.get(key), { version: 1, machineId: MACHINE_1, accountId: ACCOUNT_B });

  // A null selection invents nothing.
  const before = JSON.stringify(store.values.get(key));
  assert.deepEqual(await service.pinSelection({ sessionId: 's-1', selection: null, inputs: freshInputs }),
    { persisted: false, reason: 'no_selection', ctmSessionId: 's-1' });
  assert.equal(JSON.stringify(store.values.get(key)), before);

  // A permanently deleted session cannot resurrect a selector.
  const gone = sessionService({
    world,
    sessions: new Map(),
    ownerRows: new Map([['s-2', { exists: false, currentOwner: '' }]]),
  });
  const goneInputs = await gone.service.readLaunchInputs({ sessionId: 's-2' });
  await assert.rejects(
    gone.service.pinSelection({ sessionId: 's-2', selection, inputs: goneInputs }),
    (error) => error.code === 'context_unavailable',
  );
  assert.equal(gone.store.values.has(sessionSelectorKey('s-2')), false);
});
test('service: setSessionAccount validates account, machine, row and revision before writing', async () => {
  const world = worldFixture({
    revision: 4,
    accounts: [
      providerAccount(ACCOUNT_A, 'octocat'),
      providerAccount(ACCOUNT_B, 'hubber', { enabled: false }),
      providerAccount(ACCOUNT_C, 'other', { machineId: MACHINE_2 }),
    ],
  });
  const sessions = new Map([['ctm-live', { cwd: '/repo' }], ['ctm-worker', { cwd: '/repo', agentRole: 'worker' }]]);
  const ownerRows = new Map([['ctm-deleted', { exists: false, currentOwner: '' }]]);
  const { service, store } = sessionService({ world, sessions, ownerRows });
  const key = sessionSelectorKey('ctm-live');

  const ok = await service.setSessionAccount({ sessionId: 'ctm-live', accountId: ACCOUNT_A, expectedRevision: 4 });
  assert.deepEqual(ok, {
    ctmSessionId: 'ctm-live', machineId: MACHINE_1, accountId: ACCOUNT_A, revision: 4, appliesOn: 'next_spawn',
  });
  assert.deepEqual(store.values.get(key), { version: 1, machineId: MACHINE_1, accountId: ACCOUNT_A });

  const rejects = [
    [{ sessionId: 'ctm-live', accountId: ACCOUNT_A, expectedRevision: 3 }, 'revision_conflict'],
    [{ sessionId: 'ctm-live', accountId: 'nope', expectedRevision: 4 }, 'invalid_argument'],
    [{ sessionId: 'ctm-live', accountId: ACCOUNT_A, expectedRevision: -1 }, 'invalid_argument'],
    [{ sessionId: 'ctm-live', accountId: ACCOUNT_A, expectedRevision: 1.5 }, 'invalid_argument'],
    [{ sessionId: 'ctm-live', accountId: ACCOUNT_A, expectedRevision: '4' }, 'invalid_argument'],
    [{ sessionId: 'ctm-live', accountId: '44444444-4444-4444-8444-444444444444', expectedRevision: 4 }, 'account_unknown'],
    [{ sessionId: 'ctm-live', accountId: ACCOUNT_B, expectedRevision: 4 }, 'account_disabled'],
    [{ sessionId: 'ctm-live', accountId: ACCOUNT_C, expectedRevision: 4 }, 'account_machine_mismatch'],
    [{ sessionId: 'ctm-worker', accountId: ACCOUNT_A, expectedRevision: 4 }, 'account_required'],
    [{ sessionId: 'ctm-deleted', accountId: ACCOUNT_A, expectedRevision: 4 }, 'context_unavailable'],
    [{ sessionId: '', accountId: ACCOUNT_A, expectedRevision: 4 }, 'invalid_argument'],
  ];
  for (const [body, code] of rejects) {
    await assert.rejects(service.setSessionAccount(body), (error) => error.code === code, JSON.stringify(body));
  }
  // The one successful write above is still the ONLY state: no failed call invented a selection.
  assert.equal(store.values.size, 1);
  await assert.rejects(
    service.setSessionAccount({ sessionId: 'ctm-live', accountId: ACCOUNT_A, expectedRevision: 3 }),
    (error) => error.code === 'revision_conflict' && error.revision === 4 && error.machineId === MACHINE_1,
  );
});
test('service: clearing and orphan reconciliation keep every live canonical row', async () => {
  const selector = (accountId) => ({ version: 1, machineId: MACHINE_1, accountId });
  const settings = {
    [sessionSelectorKey('ctm-live')]: selector(ACCOUNT_A),
    [sessionSelectorKey('ctm-orphan')]: selector(ACCOUNT_A),
    [sessionSelectorKey('ctm-raced')]: selector(ACCOUNT_B),
    [sessionSelectorKey('ctm-already-clear')]: null,
  };
  // The settings snapshot lists `ctm-raced`, whose canonical row does not exist yet: it appears at
  // the first session-row read of the scan (the `ctm-live` check), before `ctm-raced`'s own queued
  // re-check runs, so the race is real rather than an extra read modelled by the fixture.
  const ownerRows = new Map([['ctm-orphan', { exists: false, currentOwner: '' }]]);
  const sessions = {
    get(id) {
      if (id !== 'ctm-raced') ownerRows.set('ctm-raced', { exists: true, currentOwner: MACHINE_1 });
      return id === 'ctm-live' ? { cwd: '/repo' } : null;
    },
  };
  const { service, store } = sessionService({ world: null, sessions, ownerRows, settings });

  const report = await service.reconcileOrphanedSelections();
  assert.deepEqual(report.cleared, ['ctm-orphan']);
  assert.deepEqual(report.retained, ['ctm-live', 'ctm-raced']);
  assert.equal(report.scanned, 4);
  assert.equal(store.values.get(sessionSelectorKey('ctm-orphan')), null);
  assert.deepEqual(store.values.get(sessionSelectorKey('ctm-raced')), selector(ACCOUNT_B));
  assert.deepEqual(store.values.get(sessionSelectorKey('ctm-live')), selector(ACCOUNT_A));
  assert.equal([...store.values.keys()].every((key) => key.startsWith(SESSION_SELECTOR_KEY_PREFIX)), true);

  // Clearing is idempotent and reports what it actually changed.
  assert.deepEqual(await service.clearSessionSelection('ctm-live'), { ctmSessionId: 'ctm-live', cleared: true });
  assert.deepEqual(await service.clearSessionSelection('ctm-live'), { ctmSessionId: 'ctm-live', cleared: false });
  const second = await service.reconcileOrphanedSelections();
  assert.deepEqual(second.cleared, []);
  assert.deepEqual(second.retained, ['ctm-raced']);
});
test('capture: the receipt is bounded, token-free and must match the actual spawn environment', () => {
  const baseEnv = {
    PATH: '/usr/bin',
    MEMDA_GITHUB_ACCOUNT_ID: ACCOUNT_A,
    MEMDA_GITHUB_OWNER_MACHINE_ID: MACHINE_1,
    MEMDA_GITHUB_BINDING_REVISION: '7',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_1: "!'/nonexistent-home-for-test/.memda/bin/ctm-gh-credential'",
    GIT_CONFIG_KEY_2: 'credential.https://github.com.username',
    GIT_CONFIG_VALUE_2: 'octocat',
  };
  const helperPath = '/nonexistent-home-for-test/.memda/bin/ctm-gh-credential';
  const selection = {
    accountId: ACCOUNT_A, machineId: MACHINE_1, revision: 7, source: 'machine', login: 'octocat', helperPath,
  };
  const receipt = captureGithubSessionContext({ spawnEnv: baseEnv, selection, machineId: MACHINE_1 });
  assert.deepEqual(receipt, {
    machineId: MACHINE_1,
    accountId: ACCOUNT_A,
    revision: 7,
    source: 'machine',
    helperMode: 'https',
    environmentOverride: false,
  });
  assert.deepEqual(Object.keys(receipt).sort(),
    ['accountId', 'environmentOverride', 'helperMode', 'machineId', 'revision', 'source']);
  assert.doesNotMatch(JSON.stringify(receipt), /MEMDA_GITHUB|GIT_CONFIG|\/nonexistent|\/usr\/bin/);

  const withoutGit = { ...baseEnv };
  for (const name of Object.keys(withoutGit)) if (name.startsWith('GIT_CONFIG_')) delete withoutGit[name];
  const helperOnly = { ...withoutGit, GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: "!'/h'",
    GIT_CONFIG_KEY_1: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_1: '' };
  // A `!` helper at somebody else's path is not this app's binding, and an extra scoped entry
  // appended after the owned triple is a foreign injection.
  const foreignHelper = { ...baseEnv, GIT_CONFIG_VALUE_1: "!'/somewhere/else/gh-helper'" };
  const rejects = [
    [withoutGit, 'context_unavailable'],
    [helperOnly, 'context_unavailable'],
    [foreignHelper, 'context_unavailable'],
    [{ ...baseEnv, MEMDA_GITHUB_OWNER_MACHINE_ID: MACHINE_2 }, 'context_unavailable'],
    [{ ...baseEnv, MEMDA_GITHUB_ACCOUNT_ID: ACCOUNT_B }, 'context_unavailable'],
    [{ ...baseEnv, MEMDA_GITHUB_BINDING_REVISION: '8' }, 'context_unavailable'],
    [{ ...baseEnv, GIT_CONFIG_VALUE_2: 'someone-else' }, 'context_unavailable'],
    [{ ...baseEnv, GIT_CONFIG_COUNT: '01' }, 'github_config_conflict'],
  ];
  for (const [spawnEnv, code] of rejects) {
    assert.throws(() => captureGithubSessionContext({ spawnEnv, selection, machineId: MACHINE_1 }),
      (error) => error.code === code, `${code} expected for ${JSON.stringify(spawnEnv).slice(0, 140)}`);
  }
  const unbound = { machineId: MACHINE_1, accountId: null, revision: null,
    source: null, helperMode: 'none', environmentOverride: false };
  assert.deepEqual(captureGithubSessionContext({ spawnEnv: withoutGit, selection: null, machineId: MACHINE_1 }), unbound);
  assert.deepEqual(captureGithubSessionContext({ spawnEnv: baseEnv, selection, machineId: MACHINE_1, ownerEnabled: false }), unbound);
  // environmentOverride is a PRESENCE flag only -- never the value, never a second private field.
  const overridden = captureGithubSessionContext({ spawnEnv: { ...baseEnv, GH_TOKEN: TOKEN_SENTINEL }, selection, machineId: MACHINE_1 });
  assert.equal(overridden.environmentOverride, true);
  assert.doesNotMatch(JSON.stringify(overridden), new RegExp(TOKEN_SENTINEL));
});
test('API: the GET route requires the runtime bearer and answers only the token-free binding', async () => {
  const service = {
    resolveBinding: async ({ agentSessionId }) => {
      if (agentSessionId === 'boom') throw new Error(`exploded ${TOKEN_SENTINEL}`);
      if (agentSessionId === 'none') throw Object.assign(new Error('no account'), { code: 'account_required' });
      return { ctmSessionId: 'ctm-1', machineId: MACHINE_1, accountId: ACCOUNT_A, source: 'machine', revision: 7 };
    },
  };
  const api = createGithubSessionApi({
    service,
    runtimeEnv: { CTM_TOKEN: 'runtime-token' },
    sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
  });
  const url = new URL('/api/sessions/github-account?agent_session_id=thread-1', 'http://localhost');
  assert.equal(await api.handleGet(fakeRequest(), fakeResponse(), new URL('/api/other', 'http://localhost')), false,
    'an unknown route is unhandled');
  const anonymous = fakeResponse();
  assert.equal(await api.handleGet(fakeRequest(), anonymous, url), true);
  assert.equal(anonymous.status, 401);
  assert.deepEqual(anonymous.body, { error: { code: 'caller_unauthenticated', message: 'Authentication required.' } });
  assert.equal(anonymous.headers['Cache-Control'], 'no-store');
  const spoofed = fakeResponse();
  await api.handleGet(fakeRequest({ bearer: 'not-the-token' }), spoofed, url);
  assert.equal(spoofed.status, 401);
  const ok = fakeResponse();
  assert.equal(await api.handleGet(fakeRequest({ bearer: 'runtime-token' }), ok, url), true);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body,
    { ctmSessionId: 'ctm-1', machineId: MACHINE_1, accountId: ACCOUNT_A, source: 'machine', revision: 7 });
  assert.equal(ok.headers['Cache-Control'], 'no-store');
  // Missing and over-long query values are a fixed 400, never a guess.
  const missing = fakeResponse();
  await api.handleGet(fakeRequest({ bearer: 'runtime-token' }), missing, new URL('/api/sessions/github-account', 'http://localhost'));
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.body, { error: { code: 'invalid_argument', message: 'The request is malformed.' } });
  const overlong = fakeResponse();
  await api.handleGet(fakeRequest({ bearer: 'runtime-token' }), overlong,
    new URL(`/api/sessions/github-account?agent_session_id=${'a'.repeat(200)}`, 'http://localhost'));
  assert.equal(overlong.status, 400);
  // A structured service code maps through; an UNEXPECTED error never echoes its message.
  const known = fakeResponse();
  await api.handleGet(fakeRequest({ bearer: 'runtime-token' }), known,
    new URL('/api/sessions/github-account?agent_session_id=none', 'http://localhost'));
  assert.equal(known.status, 409);
  assert.deepEqual(known.body, { error: { code: 'account_required', message: 'No GitHub account is selected.' } });
  const boom = fakeResponse();
  await api.handleGet(fakeRequest({ bearer: 'runtime-token' }), boom,
    new URL('/api/sessions/github-account?agent_session_id=boom', 'http://localhost'));
  assert.equal(boom.status, 503);
  assert.deepEqual(boom.body, { error: { code: 'context_unavailable', message: 'Session context is unavailable.' } });
  assert.doesNotMatch(JSON.stringify(boom.body), new RegExp(TOKEN_SENTINEL));
  // An installation with NO configured runtime token never authenticates an empty/expected token.
  const noToken = createGithubSessionApi({
    service,
    runtimeEnv: {},
    sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
  });
  const zero = fakeResponse();
  await noToken.handleGet(fakeRequest({ bearer: 'runtime-token' }), zero, url);
  assert.equal(zero.status, 401);
});
test('API: the POST route validates its exact body, forwards before reading, and redacts errors', async () => {
  const calls = [];
  const service = {
    setSessionAccount: async (args) => {
      calls.push(args);
      if (args.accountId === ACCOUNT_C) {
        const error = new Error(`metadata moved ${TOKEN_SENTINEL}`);
        error.code = 'revision_conflict';
        error.machineId = MACHINE_1;
        error.revision = 9;
        throw error;
      }
      return { ctmSessionId: args.sessionId, machineId: MACHINE_1, accountId: args.accountId,
        revision: args.expectedRevision, appliesOn: 'next_spawn' };
    },
  };
  let readCount = 0;
  let body = null;
  const api = createGithubSessionApi({
    service,
    runtimeEnv: { CTM_TOKEN: 'runtime-token' },
    readJsonRequestBody: async () => { readCount += 1; return body; },
    sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
  });
  const url = new URL('/api/sessions/ctm-1/github-account', 'http://localhost');

  assert.equal(await api.handlePost(fakeRequest(), fakeResponse(),
    new URL('/api/sessions/ctm-1/other', 'http://localhost'), {}), false, 'an unknown route is unhandled');

  // forwardSession answers first: the local read never runs and nothing is written locally.
  let forwarded = 0;
  const forwarding = createGithubSessionApi({
    service,
    runtimeEnv: {},
    forwardSession: async () => { forwarded += 1; return true; },
    readJsonRequestBody: async () => { throw new Error('the body must not be read before forwarding'); },
    sendJsonResponse: () => { throw new Error('a forwarded request is answered downstream'); },
  });
  assert.equal(await forwarding.handlePost(fakeRequest(), fakeResponse(), url, {}), true);
  assert.equal(forwarded, 1);

  const badBodies = [
    { accountId: ACCOUNT_A, expectedRevision: 0, extra: true },
    { accountId: ACCOUNT_A },
    { expectedRevision: 0 },
    { accountId: ACCOUNT_A, expectedRevision: -1 },
    { accountId: ACCOUNT_A, expectedRevision: 1.5 },
    { accountId: 'nope', expectedRevision: 0 },
  ];
  for (const candidate of badBodies) {
    body = candidate;
    const res = fakeResponse();
    assert.equal(await api.handlePost(fakeRequest(), res, url, {}), true);
    assert.equal(res.status, 400, JSON.stringify(candidate));
    assert.equal(res.body.error.code, 'invalid_argument');
  }
  assert.equal(calls.length, 0, 'a malformed body never reaches the service');

  // expectedRevision 0 IS valid and reaches the service verbatim.
  body = { accountId: ACCOUNT_A, expectedRevision: 0 };
  const ok = fakeResponse();
  assert.equal(await api.handlePost(fakeRequest(), ok, url, {}), true);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body,
    { ctmSessionId: 'ctm-1', machineId: MACHINE_1, accountId: ACCOUNT_A, revision: 0, appliesOn: 'next_spawn' });
  assert.equal(ok.headers['Cache-Control'], 'no-store');
  assert.deepEqual(calls.at(-1), { sessionId: 'ctm-1', accountId: ACCOUNT_A, expectedRevision: 0 });

  // A structured failure maps through, carries machineId/revision, and never echoes its message.
  body = { accountId: ACCOUNT_C, expectedRevision: 9 };
  const conflict = fakeResponse();
  await api.handlePost(fakeRequest(), conflict, url, {});
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.body, {
    error: { code: 'revision_conflict', message: 'The GitHub metadata changed; reload and retry.' },
    machineId: MACHINE_1,
    revision: 9,
  });
  assert.doesNotMatch(JSON.stringify(conflict.body), new RegExp(TOKEN_SENTINEL));

  // The default writer path sets no-store too, and the local read really ran.
  const defaultWriter = createGithubSessionApi({
    service,
    runtimeEnv: {},
    readJsonRequestBody: async () => ({ accountId: ACCOUNT_A, expectedRevision: 0 }),
  });
  const res = fakeResponse();
  await defaultWriter.handlePost(fakeRequest(), res, url, {});
  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(readCount > 0, true);
});
test('API: register() adds exactly the two selector routes to its own group', () => {
  const api = createGithubSessionApi({ service: {}, runtimeEnv: {} });
  api.register();
  const rows = listRegisteredRoutes().filter((route) => route.group === 'github-account-sessions');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((route) => route.method).sort(), ['GET', 'POST']);
  const get = rows.find((route) => route.method === 'GET');
  assert.equal(get.kind, 'exact');
  assert.equal(get.spec, '/api/sessions/github-account');
  const post = rows.find((route) => route.method === 'POST');
  assert.equal(post.kind, 'regex');
  assert.match('/api/sessions/ctm-1/github-account', new RegExp(post.spec));
  assert.doesNotMatch('/api/sessions/ctm-1/github-account/extra', new RegExp(post.spec));
});
