const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const ctmContextClient = require('../memory/ctm-context-client');
const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('@memda/ctm/lib/conversation-store-v2');

function seedDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ctm-client-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY,
      provider TEXT DEFAULT 'codex',
      project_path TEXT DEFAULT '',
      cwd TEXT DEFAULT '',
      title TEXT DEFAULT '',
      user_renamed INTEGER DEFAULT 0,
      starred INTEGER DEFAULT 0,
      created_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );
  `);
  db.prepare('INSERT INTO ctm_sessions (id, provider, project_path, cwd, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('fallback-ctm', 'codex', '/repo', '/repo', 'Fallback parser repair', '2026-04-30 11:00:00', '2026-04-30 11:10:00');
  ensureConversationStoreV2(db);
  commitConversationBatchV2(db, {
    items: [{
      stableKey: 'fallback-user-1',
      sessionId: 'fallback-ctm',
      turnId: 'fallback-turn-1',
      kind: 'user_prompt',
      provenance: 'human',
      text: 'Fallback parser repair',
      provider: 'codex',
      createdAtMs: Date.parse('2026-04-30T11:00:00.000Z'),
      positionKey: '00000001',
    }],
    cursor: {
      sourceId: 'codex:fallback-ctm',
      provider: 'codex',
      sourceFingerprint: 'fallback-seed-v2',
      byteOffset: 1,
      sourceSize: 1,
      parserVersion: 1,
    },
  });
  db.close();
  return { dir, dbPath };
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('CTM context client prefers explicit CTM API base URL', async (t) => {
  ctmContextClient.resetApiState();
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.url);
    assert.match(req.url, /^\/api\/ctm\/session-memory\/search\?/);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      source: 'ctm-api',
      backend_source: 'ctm-db',
      authority: 'ctm',
      results: [{ session_id: 'api-ctm', snippet: 'served by API' }],
    }));
  });
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const result = await ctmContextClient.searchSessions(
    { query: 'parser regression', limit: 3 },
    { env: { CTM_API_BASE_URL: baseUrl }, cooldownMs: 0 }
  );

  assert.equal(result.source, 'ctm-api');
  assert.equal(result.backend_source, 'ctm-db');
  assert.equal(result.api_transport.ok, true);
  assert.equal(result.results[0].session_id, 'api-ctm');
  assert.equal(calls.length, 1);
});

test('CTM context client treats a deferred 200 as retry-later rather than an empty success', async (t) => {
  ctmContextClient.resetApiState();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      source: 'ctm-api',
      authority: 'ctm',
      deferred: true,
      retry: true,
    }));
  });
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const result = await ctmContextClient.searchSessions(
    { query: 'parser regression', limit: 3 },
    { env: { CTM_API_BASE_URL: baseUrl }, cooldownMs: 0 },
  );

  assert.equal(result.ok, false);
  assert.equal(result.deferred, true);
  assert.equal(result.retry, true);
  assert.equal(result.reason, 'ctm_session_context_deferred');
  assert.equal(result.api_transport.ok, true);
});

test('CTM context client resolves authoritative live agent session ids from standup API', async (t) => {
  ctmContextClient.resetApiState();
  const server = http.createServer((req, res) => {
    assert.equal(req.url, '/api/sessions/standup');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      sessions: [
        { id: 'ctm-1', agentSessionId: 'agent-live', runtimeActive: true },
        { id: 'ctm-2', agentSessionId: 'agent-idle', runtimeActive: false },
        { id: 'ctm-3', sessionId: 'agent-live-2', terminal_live: true },
      ],
    }));
  });
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const result = await ctmContextClient.getActiveCodingSessionIds({}, {
    env: { CTM_API_BASE_URL: baseUrl }, cooldownMs: 0,
  });

  assert.equal(result.ok, true);
  assert.deepEqual([...result.sessionIds].sort(), ['agent-live', 'agent-live-2', 'ctm-1', 'ctm-3']);
  assert.equal(result.sessionIds.has('agent-idle'), false);
});

test('CTM context client sends message-index writes to CTM API', async (t) => {
  ctmContextClient.resetApiState();
  let payload = null;
  const server = http.createServer((req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/ctm/session-memory/message-index/backfill');
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      payload = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        source: 'ctm-api',
        authority: 'ctm',
        dry_run: false,
        inserted_messages: 4,
      }));
    });
  });
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const result = await ctmContextClient.backfillMessageIndex(
    { limit: 7, dry_run: false },
    { env: { CTM_API_BASE_URL: baseUrl }, cooldownMs: 0 }
  );

  assert.equal(result.source, 'ctm-api');
  assert.equal(result.authority, 'ctm');
  assert.equal(result.inserted_messages, 4);
  assert.equal(result.api_transport.ok, true);
  assert.deepEqual(payload, { limit: 7, dry_run: false });
});

test('CTM context client refuses direct SQLite writes when CTM API is unavailable', async (t) => {
  ctmContextClient.resetApiState();
  const { dir, dbPath } = seedDb();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const result = await ctmContextClient.backfillMessageIndex(
    { limit: 7, dry_run: false },
    { env: { CTM_DB_PATH: dbPath, HOME: dir, MEMDA_CTM_API: '0' }, cooldownMs: 0 }
  );

  assert.equal(result.ok, false);
  assert.equal(result.source, 'ctm-api');
  assert.equal(result.reason, 'ctm_api_required');
  assert.equal(result.api_transport.attempted, false);
  assert.equal(result.api_transport.reason, 'api_base_url_missing');
});

test('CTM context client falls back to read-only SQLite when API request fails', async (t) => {
  ctmContextClient.resetApiState();
  const { dir, dbPath } = seedDb();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const result = await ctmContextClient.searchSessions(
    { query: 'Fallback parser repair', limit: 5 },
    {
      env: { CTM_API_BASE_URL: 'http://127.0.0.1:9', CTM_DB_PATH: dbPath, HOME: dir },
      allowDirectFallback: true,
      // No timeoutMs: this port has no listener, so the transport fails at
      // connect (ECONNREFUSED) on the production 2500 ms default
      // (memory/ctm-context-client.js:6). Whichever of the two arms wins, the
      // verdict is the same api_request_failed / ctm-db fallback below.
      cooldownMs: 0,
    }
  );

  assert.equal(result.source, 'ctm-db');
  assert.equal(result.api_transport.attempted, true);
  assert.equal(result.api_transport.ok, false);
  assert.equal(result.api_transport.reason, 'api_request_failed');
  assert.ok(Array.isArray(result.results), JSON.stringify(result));
  assert.ok(result.results.some((row) => row.session_id === 'fallback-ctm'));
});

test('CTM context client uses read-only DB fallback by default when CTM API is unavailable', async (t) => {
  ctmContextClient.resetApiState();
  const { dir, dbPath } = seedDb();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const result = await ctmContextClient.searchSessions(
    { query: 'Fallback parser repair', limit: 5 },
    { env: { CTM_DB_PATH: dbPath, HOME: dir, MEMDA_CTM_API: '0' }, cooldownMs: 0 }
  );

  assert.equal(result.ok, true);
  assert.equal(result.source, 'ctm-db');
  assert.equal(result.api_transport.attempted, false);
  assert.equal(result.api_transport.skipped, true);
  assert.equal(result.api_transport.reason, 'api_base_url_missing');
  assert.ok(Array.isArray(result.results), JSON.stringify(result));
  assert.ok(result.results.some((row) => row.session_id === 'fallback-ctm'));
});

test('CTM context client allows read-only SQLite only with explicit fallback opt-in', async (t) => {
  ctmContextClient.resetApiState();
  const { dir, dbPath } = seedDb();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const result = await ctmContextClient.searchSessions(
    { query: 'Fallback parser repair', limit: 5 },
    {
      env: {
        CTM_DB_PATH: dbPath,
        HOME: dir,
        MEMDA_CTM_API: '0',
        MEMDA_CTM_DIRECT_READ_FALLBACK: '1',
      },
      cooldownMs: 0,
    }
  );

  assert.equal(result.source, 'ctm-db');
  assert.equal(result.api_transport.attempted, false);
  assert.equal(result.api_transport.skipped, true);
  assert.equal(result.api_transport.reason, 'api_base_url_missing');
  assert.ok(Array.isArray(result.results), JSON.stringify(result));
  assert.ok(result.results.some((row) => row.session_id === 'fallback-ctm'));
});

// ---------------------------------------------------------------------------
// Composed acceptance world for the connected-accounts feature.
//
// These cases compose the REAL feature modules -- provider account store, native
// credential boundary, destination auth controller, CTM session-selector service, the
// two CTM session-selector routes on a loopback server, the owned credential-helper
// protocol, the owned `gh` launcher and the Memda typed tools reading their caller
// identity through the REAL ctm-context-client HTTP transport. Only EXTERNAL authority
// (the official `gh` behaviour, the interactive login child, CTM's own settings/row
// store, the durable auth-flow store, the clock/timers and the spawn) is fixture-owned;
// see packages/agent/tests/helpers/github-connected-world.js for the composition.
//
// Scope, stated honestly: this fixture proves the CROSS-COMPONENT selection and privacy
// contract with synthetic data only. It does not execute real GitHub Git transports
// (the actual `git credential fill` path is covered by the existing integration suite),
// it does not authenticate against GitHub, and it does not register the MCP stdio
// server (packages/agent/tests-integration/mcp-server.test.js owns that surface).
const { describe } = require('node:test');
// The repository layout is DERIVED (tools/lib-repo-layout.js takes the directory names from the tree:
// the tools -> memda-oss export moves packages/ctm/ to packages/ctm/), so the three REAL CTM
// factories this composition root owns are loaded through it -- never through a literal
// cross-project module specifier.
const { REPO_ROOT, projectDirs } = require('../../../tools/lib-repo-layout');
const ctmDir = projectDirs(REPO_ROOT).ctm;
const {
  createGithubSessionService,
  captureGithubSessionContext,
} = require(path.join(REPO_ROOT, ctmDir, 'lib', 'github-session-context.js'));
const { createGithubSessionApi } = require(path.join(REPO_ROOT, ctmDir, 'lib', 'api', 'github-account-sessions.js'));
const {
  createGithubConnectedWorld: createWorldWithCtm,
  MACHINE_ID,
  OTHER_MACHINE_ID,
  RUNTIME_BEARER,
} = require('../tests/helpers/github-connected-world');

/**
 * The composition root every case below uses. The fixture receives these ACTUAL production
 * functions -- never a mock, a stub or a loader of its own -- and they always win over anything a
 * caller passes in `options.ctm`.
 */
function createGithubConnectedWorld(options = {}) {
  return createWorldWithCtm({
    ...options,
    ctm: { createGithubSessionService, captureGithubSessionContext, createGithubSessionApi },
  });
}

describe('GitHub connected accounts: composed acceptance world', () => {
  /** The protocol a session prints into; the fake world answers it without a network. */
  const getInput = (login) => `protocol=https\nhost=github.com\nusername=${login}\n\n`;

  function repoRead(world, tools, sessionId, extra = {}) {
    return tools.read(
      { resource: 'repo', owner: 'example-org', repo: 'example-repo', ...extra },
      { ctmSessionId: sessionId },
    );
  }

  /** Bind a live session's ACTIVE generation to a capture, exactly as a real spawn does. */
  function markActive(world, sessionId, capture) {
    const live = world.liveSessions.get(sessionId);
    live._githubAccountContext = capture;
    return capture;
  }

  test('connect persists a verified account, its retained binary and the machine default through the real store', async (t) => {
    const world = createGithubConnectedWorld();
    t.after(() => world.cleanup());

    const { settled } = await world.connect({ login: 'alpha' });
    assert.equal(settled.status, 'complete');
    assert.equal(settled.metadata.code, 'ok');

    const snapshot = await world.refreshSnapshot();
    assert.equal(snapshot.accounts.length, 1);
    const [account] = snapshot.accounts;
    assert.equal(account.login, 'alpha');
    assert.equal(account.enabled, true);
    assert.equal(account.githubUserId, String(world.userIds.alpha));
    assert.match(account.profileId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    // The retained reference is the qualified binary this world owns, not a PATH wrapper.
    assert.ok(snapshot.nativeGh.path === world.ghRealPath, 'the retained native reference is the qualified binary');
    assert.equal(snapshot.nativeGh.version, '2.103.3');
    // The private managed profile is registered under the app's owned profile root, 0700.
    const profile = snapshot.nativeProfiles[account.profileId];
    assert.equal(profile.source, 'managed');
    assert.equal(path.dirname(profile.configDir), world.paths.profileDir);
    assert.equal(fs.statSync(profile.configDir).mode & 0o777, 0o700);
    // The FIRST verified account becomes the machine default in the same atomic write.
    assert.equal(snapshot.bindings.machine, account.accountId);
    // The owner report settled (the controller requires it before it may claim success).
    assert.ok(world.connectionReports.length >= 1, 'the connection report was recorded');
    assert.ok(typeof world.connectionReports[0].state === 'string', 'the reported state is a fixed status word');
    // The private metadata file holds no credential material.
    assert.ok(!JSON.stringify(snapshot).includes(world.sentinels.alpha), 'the metadata file carries no credential');
    assert.equal(world.counters.loginSpawn, 1);
  });

  test('the launch path resolves explicit over project over machine with the real shared selector', async (t) => {
    const world = createGithubConnectedWorld({ logins: ['alpha', 'beta', 'gamma'] });
    t.after(() => world.cleanup());
    await world.connect({ login: 'alpha' });
    await world.connect({ login: 'beta' });
    await world.connect({ login: 'gamma' });
    let snapshot = await world.refreshSnapshot();
    const idOf = (login) => snapshot.accounts.find((a) => a.login === login).accountId;

    await world.store.setGithubBinding({ scope: 'machine', accountId: idOf('beta'), expectedRevision: snapshot.revision });
    snapshot = await world.refreshSnapshot();
    await world.store.setGithubBinding({
      scope: 'project', scopeKey: world.originRemote, accountId: idOf('gamma'), expectedRevision: snapshot.revision,
    });

    const inputs = await world.launchInputs('ctm-session-precedence');
    const resolve = (explicitAccountId) => world.service.resolveLaunchSelection({
      inputs: { ...inputs, explicitAccountId },
      cwd: '/repo',
      origin: world.originRemote,
    });

    const explicit = await resolve(idOf('alpha'));
    assert.equal(explicit.accountId, idOf('alpha'));
    assert.equal(explicit.source, 'session');
    assert.equal(explicit.login, 'alpha');

    const project = await resolve(null);
    assert.equal(project.accountId, idOf('gamma'));
    assert.equal(project.source, 'project');

    snapshot = await world.refreshSnapshot();
    await world.store.setGithubBinding({ scope: 'machine', accountId: idOf('beta'), expectedRevision: snapshot.revision });
    const machineOnly = await world.launchInputs('ctm-session-precedence-2');
    const machine = await world.service.resolveLaunchSelection({
      inputs: { ...machineOnly, world: { ...machineOnly.world, bindings: { machine: idOf('beta'), projects: {} } } },
      cwd: '/repo',
      origin: null,
    });
    assert.equal(machine.accountId, idOf('beta'));
    assert.equal(machine.source, 'machine');

    // Three enabled accounts and no binding at all is ambiguous: a refusal, never a pick.
    await assert.rejects(
      world.service.resolveLaunchSelection({
        inputs: { ...machineOnly, world: { ...machineOnly.world, bindings: { machine: null, projects: {} } } },
        cwd: '/repo',
        origin: null,
      }),
      (error) => error.code === 'account_required',
    );
  });

  test('golden path: the captured A generation keeps A for the native helper and the MCP read after the default moves to B', async (t) => {
    const world = createGithubConnectedWorld();
    t.after(() => world.cleanup());

    await world.connect({ login: 'alpha' });
    let snapshot = await world.refreshSnapshot();
    const accountA = snapshot.accounts.find((a) => a.login === 'alpha');
    const sessionId = 'ctm-session-golden';
    world.liveSessions.set(sessionId, { id: sessionId, cwd: '/repo', agentRole: 'owner' });

    const inputsA = await world.launchInputs(sessionId);
    const selectionA = await world.service.resolveLaunchSelection({ inputs: inputsA, cwd: '/repo', origin: world.originRemote });
    assert.equal(selectionA.accountId, accountA.accountId);
    assert.equal(selectionA.source, 'machine');
    assert.ok(selectionA.helperPath === world.paths.credentialHelper, 'the selection carries the owned helper path');

    const spawnEnvA = world.buildSessionEnv(selectionA);
    const captureA = markActive(world, sessionId, world.captureWith({ spawnEnv: spawnEnvA, selection: selectionA }));
    assert.equal(captureA.accountId, accountA.accountId);
    assert.equal(captureA.machineId, MACHINE_ID);
    const pinned = await world.service.pinSelection({ sessionId, selection: selectionA, inputs: inputsA });
    assert.equal(pinned.persisted, true, 'the resolved generation is persisted as the desired selector');

    // A SECOND account is connected after the running generation, and the machine default
    // is then moved to it.
    await world.connect({ login: 'beta' });
    snapshot = await world.refreshSnapshot();
    const accountB = snapshot.accounts.find((a) => a.login === 'beta');
    assert.ok(accountB.accountId !== accountA.accountId);
    await world.store.setGithubBinding({ scope: 'machine', accountId: accountB.accountId, expectedRevision: snapshot.revision });
    snapshot = await world.refreshSnapshot();
    assert.equal(snapshot.bindings.machine, accountB.accountId);

    // The RUNNING generation is still A: the active capture wins over the new default.
    const binding = await world.service.resolveBinding({ agentSessionId: sessionId });
    assert.equal(binding.accountId, accountA.accountId);
    assert.equal(binding.ctmSessionId, sessionId);

    // Native credential-helper protocol, in memory: only A's material leaves, and a foreign
    // host is answered with nothing at all.
    const protocol = await world.credentialGet({ env: spawnEnvA, input: getInput('alpha') });
    assert.ok(protocol.includes(world.sentinels.alpha), 'the helper answers with the selected account credential');
    assert.ok(!protocol.includes(world.sentinels.beta), 'no other account credential is reachable');
    const tokensBeforeForeign = world.counters.token;
    assert.equal(await world.credentialGet({ env: spawnEnvA, input: 'protocol=https\nhost=example.com\n\n' }), '');
    assert.equal(world.counters.token, tokensBeforeForeign, 'a foreign host performs no credential lookup');

    // The launcher runs the retained binary with A's token in the immediate child env only.
    const envBefore = JSON.stringify(spawnEnvA);
    const launcherBefore = world.counters.launcherSpawn;
    assert.equal(await world.runLauncher({ argv: ['repo', 'view', 'example-org/example-repo'], env: spawnEnvA }), 0);
    assert.equal(world.counters.launcherSpawn, launcherBefore + 1);
    const launched = world.private.spawns.filter((entry) => entry.kind === 'launcher').pop();
    assert.ok(launched.file === world.ghRealPath, 'the launcher runs the retained qualified binary');
    assert.ok(launched.env.GH_TOKEN === world.sentinels.alpha, 'the immediate child env carries the selected credential');
    assert.ok(!launched.args.some((arg) => arg.includes(world.sentinels.alpha)), 'no credential reaches argv');
    assert.equal(JSON.stringify(spawnEnvA), envBefore, 'the caller env is never mutated');

    // The MCP typed read goes over the REAL CTM route with the caller identity.
    const ctm = await world.startCtmApi();
    t.after(() => ctm.close());
    const tools = world.createTools(ctm.env);
    const read = await repoRead(world, tools, sessionId);
    assert.equal(read.ok, true);
    assert.equal(read.accountId, accountA.accountId);
    assert.equal(read.login, 'alpha');
    assert.equal(read.ownerMachineId, MACHINE_ID);
    assert.equal(read.data.read_by, 'alpha');
    assert.ok(world.private.ctmRequests.some((entry) => entry.pathname === '/api/sessions/github-account'), 'the read used the real CTM route');
    const readJson = JSON.stringify(read);
    assert.ok(!readJson.includes(world.sentinels.alpha) && !readJson.includes(world.sentinels.beta), 'the tool result carries no credential');
  });

  test('accounts metadata and the runtime prompt context expose no private world', async (t) => {
    const world = createGithubConnectedWorld();
    t.after(() => world.cleanup());
    await world.connect({ login: 'alpha' });
    const sessionId = 'ctm-session-privacy';
    world.liveSessions.set(sessionId, { id: sessionId, cwd: '/repo' });
    const inputs = await world.launchInputs(sessionId);
    const selection = await world.service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: null });
    markActive(world, sessionId, world.captureWith({ spawnEnv: world.buildSessionEnv(selection), selection }));

    const ctm = await world.startCtmApi();
    t.after(() => ctm.close());
    const tools = world.createTools(ctm.env);

    const listed = await tools.accounts({}, { ctmSessionId: sessionId });
    assert.equal(listed.ok, true);
    assert.equal(listed.selected.accountId, selection.accountId);
    const listedJson = JSON.stringify(listed);
    for (const forbidden of [world.sentinels.alpha, world.root, world.paths.profileDir, world.ghRealPath, 'nativeProfiles', 'configDir']) {
      assert.ok(!listedJson.includes(forbidden), 'accounts metadata carries configured facts only');
    }

    const prompt = await world.promptContext({ ctmSessionId: sessionId, tools });
    assert.equal(prompt.snapshot.state, 'selected');
    assert.equal(prompt.snapshot.selected.login, 'alpha');
    assert.ok(prompt.text.includes('alpha'), 'the rendered prompt names the selected login');
    assert.ok(!prompt.text.includes(world.sentinels.alpha), 'the rendered prompt carries no credential');
    assert.ok(!prompt.text.includes(world.root), 'the rendered prompt carries no private path');
  });

  test('two interleaved sessions hold independent tokens through a real protocol-order barrier', async (t) => {
    const world = createGithubConnectedWorld();
    t.after(() => world.cleanup());
    await world.connect({ login: 'alpha' });
    await world.connect({ login: 'beta' });
    const snapshot = await world.refreshSnapshot();
    const idOf = (login) => snapshot.accounts.find((a) => a.login === login).accountId;
    const sessions = { a: 'ctm-session-a', b: 'ctm-session-b' };
    for (const id of Object.values(sessions)) world.liveSessions.set(id, { id, cwd: '/repo' });
    await world.service.setSessionAccount({ sessionId: sessions.a, accountId: idOf('alpha'), expectedRevision: snapshot.revision });
    await world.service.setSessionAccount({ sessionId: sessions.b, accountId: idOf('beta'), expectedRevision: snapshot.revision });

    const envFor = async (sessionId) => {
      const inputs = await world.launchInputs(sessionId);
      const selection = await world.service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: null });
      assert.equal(selection.source, 'session');
      return { selection, env: world.buildSessionEnv(selection) };
    };
    const a = await envFor(sessions.a);
    const b = await envFor(sessions.b);

    const tokensBefore = world.counters.token;
    world.armCredentialBarrier(2);
    let outputs;
    try {
      outputs = await Promise.all([
        world.credentialGet({ env: a.env, input: getInput('alpha') }),
        world.credentialGet({ env: b.env, input: getInput('beta') }),
      ]);
    } finally {
      world.disarmCredentialBarrier();
    }
    assert.equal(world.counters.token, tokensBefore + 2);
    assert.ok(outputs[0].includes(world.sentinels.alpha) && !outputs[0].includes(world.sentinels.beta));
    assert.ok(outputs[1].includes(world.sentinels.beta) && !outputs[1].includes(world.sentinels.alpha));
  });

  test('a tampered spawn selector or a tampered managed helper triple fails capture before any child runs', async (t) => {
    const world = createGithubConnectedWorld();
    t.after(() => world.cleanup());
    await world.connect({ login: 'alpha' });
    await world.connect({ login: 'beta' });
    const snapshot = await world.refreshSnapshot();
    const accountA = snapshot.accounts.find((a) => a.login === 'alpha');
    const accountB = snapshot.accounts.find((a) => a.login === 'beta');
    const sessionId = 'ctm-session-tamper';
    world.liveSessions.set(sessionId, { id: sessionId, cwd: '/repo' });
    const inputs = await world.launchInputs(sessionId);
    const selection = await world.service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: null });
    const spawnEnv = world.buildSessionEnv(selection);

    const spawnsBefore = world.counters.loginSpawn + world.counters.launcherSpawn;
    // The account selector no longer names the selection.
    const retargeted = { ...spawnEnv, MEMDA_GITHUB_ACCOUNT_ID: accountB.accountId };
    assert.throws(
      () => world.captureWith({ spawnEnv: retargeted, selection }),
      (error) => error.code === 'context_unavailable',
      'a spawn whose selector disagrees with the plan is refused',
    );
    // The managed helper entry was replaced by another helper, and then removed entirely.
    const replaced = { ...spawnEnv, GIT_CONFIG_VALUE_1: "!'/usr/local/bin/other-helper'" };
    assert.throws(
      () => world.captureWith({ spawnEnv: replaced, selection }),
      (error) => error.code === 'context_unavailable',
    );
    const removed = { ...spawnEnv, GIT_CONFIG_VALUE_1: '' };
    assert.throws(
      () => world.captureWith({ spawnEnv: removed, selection }),
      (error) => error.code === 'context_unavailable',
    );
    // The valid environment still captures, and no child was ever spawned for the failures.
    assert.equal(world.captureWith({ spawnEnv, selection }).accountId, accountA.accountId);
    assert.equal(world.counters.loginSpawn + world.counters.launcherSpawn, spawnsBefore);
  });

  test('a wrong-machine selector and a wrong-machine CTM binding are both refused', async (t) => {
    const world = createGithubConnectedWorld();
    t.after(() => world.cleanup());
    await world.connect({ login: 'alpha' });
    const snapshot = await world.refreshSnapshot();
    const accountA = snapshot.accounts.find((a) => a.login === 'alpha');
    const sessionId = 'ctm-session-machine';
    world.liveSessions.set(sessionId, { id: sessionId, cwd: '/repo' });
    const inputs = await world.launchInputs(sessionId);
    const selection = await world.service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: null });
    const spawnEnv = world.buildSessionEnv(selection);

    // The env claims another machine: the owned helper refuses before any lookup.
    const tokensBefore = world.counters.token;
    const wrongMachineEnv = { ...spawnEnv, MEMDA_GITHUB_OWNER_MACHINE_ID: OTHER_MACHINE_ID };
    await assert.rejects(
      world.credentialGet({ env: wrongMachineEnv, input: getInput('alpha') }),
      (error) => error.code === 'account_machine_mismatch',
    );
    assert.equal(world.counters.token, tokensBefore, 'a wrong-machine binding performs no credential lookup');

    // A capture from another machine is refused by the CTM route and by the typed tool.
    markActive(world, sessionId, { ...world.captureWith({ spawnEnv, selection }), machineId: OTHER_MACHINE_ID });
    const ctm = await world.startCtmApi();
    t.after(() => ctm.close());
    const refusal = await world.readBinding(sessionId, ctm.env);
    assert.equal(refusal.error.code, 'account_machine_mismatch');
    const tools = world.createTools(ctm.env);
    const apiBefore = world.counters.api;
    const read = await repoRead(world, tools, sessionId);
    assert.equal(read.ok, false);
    // The CTM refusal is relayed AS ITSELF: this machine's capture belongs to another machine, and
    // the tool reports exactly that code instead of re-labelling it or substituting a local default.
    assert.equal(read.error.code, 'account_machine_mismatch');
    assert.equal(world.counters.api, apiBefore, 'a refused binding performs no GitHub API call');

    // Restoring this machine's capture proves the route green again.
    markActive(world, sessionId, world.captureWith({ spawnEnv, selection }));
    const restored = await repoRead(world, tools, sessionId);
    assert.equal(restored.ok, true);
    assert.equal(restored.accountId, accountA.accountId);
  });

  test('an unavailable, unbound or unauthenticated CTM answer never falls back to the machine default', async (t) => {
    const world = createGithubConnectedWorld();
    t.after(() => world.cleanup());
    await world.connect({ login: 'alpha' });
    await world.connect({ login: 'beta' });
    let snapshot = await world.refreshSnapshot();
    const idOf = (login) => snapshot.accounts.find((a) => a.login === login).accountId;
    // The machine default is B: every refusal below must NOT silently read as B.
    await world.store.setGithubBinding({ scope: 'machine', accountId: idOf('beta'), expectedRevision: snapshot.revision });
    const sessionId = 'ctm-session-refusal';
    world.liveSessions.set(sessionId, { id: sessionId, cwd: '/repo' });

    const unreachableTools = world.createTools({ CTM_API_BASE_URL: 'http://127.0.0.1:9', CTM_TOKEN: RUNTIME_BEARER });
    let apiBefore = world.counters.api;
    const unreachable = await repoRead(world, unreachableTools, sessionId, { account_id: idOf('beta') });
    assert.equal(unreachable.ok, false);
    assert.equal(unreachable.error.code, 'context_unavailable');
    assert.equal(world.counters.api, apiBefore, 'no fallback read happened for an unreachable CTM');

    const ctm = await world.startCtmApi();
    t.after(() => ctm.close());
    const tools = world.createTools(ctm.env);
    // An UNBOUND running launch stays unbound even though a machine default now exists.
    markActive(world, sessionId, {
      machineId: MACHINE_ID, accountId: null, revision: null, source: null, helperMode: 'none', environmentOverride: false,
    });
    apiBefore = world.counters.api;
    const unbound = await repoRead(world, tools, sessionId, { account_id: idOf('beta') });
    assert.equal(unbound.ok, false);
    assert.equal(unbound.error.code, 'account_required');
    assert.equal(world.counters.api, apiBefore, 'an unbound caller performs no GitHub API call');

    // An auth refusal from CTM is a refusal too -- never the local default.
    const refusedTools = world.createTools({ CTM_API_BASE_URL: ctm.baseUrl, CTM_TOKEN: 'not-the-runtime-bearer' });
    apiBefore = world.counters.api;
    const refused = await repoRead(world, refusedTools, sessionId, { account_id: idOf('beta') });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'context_unavailable');
    assert.equal(world.counters.api, apiBefore, 'a refused transport performs no GitHub API call');

    snapshot = await world.refreshSnapshot();
    assert.equal(snapshot.accounts.find((a) => a.login === 'beta').enabled, true, 'a refusal never disables a connection');
  });

  test('disconnecting an account refuses the next helper and launcher call and starts no login, and re-verification restores it', async (t) => {
    const world = createGithubConnectedWorld();
    t.after(() => world.cleanup());
    await world.connect({ login: 'alpha' });
    let snapshot = await world.refreshSnapshot();
    const accountA = snapshot.accounts.find((a) => a.login === 'alpha');
    const sessionId = 'ctm-session-disconnect';
    world.liveSessions.set(sessionId, { id: sessionId, cwd: '/repo' });
    const inputs = await world.launchInputs(sessionId);
    const selection = await world.service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: null });
    const spawnEnv = world.buildSessionEnv(selection);
    assert.ok((await world.credentialGet({ env: spawnEnv, input: getInput('alpha') })).length > 0);

    await world.store.disconnectGithubAccount({ accountId: accountA.accountId, expectedRevision: snapshot.revision });
    const tokensBefore = world.counters.token;
    const apiBefore = world.counters.api;
    const spawnsBefore = world.counters.loginSpawn + world.counters.launcherSpawn;
    await assert.rejects(
      world.credentialGet({ env: spawnEnv, input: getInput('alpha') }),
      (error) => error.code === 'account_disabled',
    );
    await assert.rejects(
      world.runLauncher({ argv: ['repo', 'view', 'example-org/example-repo'], env: spawnEnv }),
      (error) => error.code === 'account_disabled',
    );
    assert.equal(world.counters.token, tokensBefore, 'a tombstoned account performs no credential lookup');
    assert.equal(world.counters.api, apiBefore, 'a tombstoned account performs no API call');
    assert.equal(world.counters.loginSpawn + world.counters.launcherSpawn, spawnsBefore, 'no login is ever started implicitly');
    snapshot = await world.refreshSnapshot();
    assert.equal(snapshot.bindings.machine, null, 'the disconnect cleared the machine binding it pointed at');

    // Re-verification of the SAME profile re-enables the same account (green again).
    const reconnected = await world.store.commitVerifiedGithubAccount({
      profileId: accountA.profileId,
      identity: { login: 'alpha', githubUserId: String(world.userIds.alpha) },
      expectedAccountId: accountA.accountId,
      expectedRevision: snapshot.revision,
    });
    assert.equal(reconnected.accountId, accountA.accountId);
    assert.equal(reconnected.enabled, true);
    assert.ok((await world.credentialGet({ env: spawnEnv, input: getInput('alpha') })).includes(world.sentinels.alpha));
  });

  test('a 403 resource failure stays a resource failure and never disables the account or starts a login', async (t) => {
    const world = createGithubConnectedWorld();
    t.after(() => world.cleanup());
    await world.connect({ login: 'alpha' });
    const snapshot = await world.refreshSnapshot();
    const accountA = snapshot.accounts.find((a) => a.login === 'alpha');
    const sessionId = 'ctm-session-forbidden';
    world.liveSessions.set(sessionId, { id: sessionId, cwd: '/repo' });
    const inputs = await world.launchInputs(sessionId);
    const selection = await world.service.resolveLaunchSelection({ inputs, cwd: '/repo', origin: null });
    markActive(world, sessionId, world.captureWith({ spawnEnv: world.buildSessionEnv(selection), selection }));
    const ctm = await world.startCtmApi();
    t.after(() => ctm.close());
    const tools = world.createTools(ctm.env);

    const loginSpawnsBefore = world.counters.loginSpawn;
    world.failures.api = 'HTTP 403';
    let read;
    try {
      read = await repoRead(world, tools, sessionId);
    } finally {
      world.failures.api = null;
    }
    assert.equal(read.ok, false);
    assert.equal(read.error.code, 'repo_forbidden');
    const after = await world.refreshSnapshot();
    const stillEnabled = after.accounts.find((a) => a.accountId === accountA.accountId);
    assert.equal(stillEnabled.enabled, true, 'a scope/resource refusal never disables the connection');
    assert.equal(stillEnabled.lastApiOutcome, 'ok', 'a read never rewrites the account API state');
    assert.equal(world.counters.loginSpawn, loginSpawnsBefore, 'no login is started for a resource failure');

    const green = await repoRead(world, tools, sessionId);
    assert.equal(green.ok, true);
    assert.equal(green.data.read_by, 'alpha');
  });

  test('a connect that cannot verify its identity commits no account, and the deadline expiry kills only its own child', async (t) => {
    const world = createGithubConnectedWorld();
    t.after(() => world.cleanup());

    world.failures.api = 'HTTP 401';
    let failed;
    try {
      failed = await world.connect({ login: 'alpha' });
    } finally {
      world.failures.api = null;
    }
    assert.equal(failed.settled.status, 'error');
    assert.equal(failed.settled.metadata.code, 'reconnect_required');
    let snapshot = await world.refreshSnapshot();
    assert.equal(snapshot.accounts.length, 0, 'exit 0 without a verified matching identity commits nothing');
    assert.equal(snapshot.bindings.machine, null);

    // The same target connects cleanly once the upstream answers truthfully.
    const recovered = await world.connect({ login: 'alpha' });
    assert.equal(recovered.settled.status, 'complete');
    snapshot = await world.refreshSnapshot();
    assert.equal(snapshot.accounts.length, 1);

    // A login that never finishes is terminated by its own deadline, with no account.
    const stalled = await world.connect({ login: 'beta', behaviour: 'stall' });
    // The barrier was armed before the spawn was requested, so this is THAT login child.
    const stalledChild = await stalled.child;
    assert.equal(stalledChild.killed, false);
    world.timers.fireAll();
    const expired = await world.authFlows.waitForTerminal(stalled.flow.flowId);
    assert.equal(expired.status, 'error');
    assert.equal(expired.metadata.code, 'login_expired');
    assert.equal(stalledChild.killed, true, 'the deadline kills the flow child it owns');
    snapshot = await world.refreshSnapshot();
    assert.equal(snapshot.accounts.length, 1, 'an expired login commits no account');
  });
});

// ===========================================================================
// Transport-error section.
//
// Relocated here from packages/agent/tests/: it bound a real port, so
// tier-placement-lint classified it `-> e2e [binds-real-port-listen]`. This is
// that file's real home.
//
// Transport-error contract: a transport timeout must surface as a NAMED
// ctm_timeout error, never as the `TypeError: Cannot set property message of
// which has only a getter` that the old `_relayOrThrow` produced by writing
// `.message` on a caught DOMException AbortError.
//
// Drives the REAL programBoard/programLaneMessage through the real
// requestJson abort timer against an in-process HTTP server that accepts the
// connection and never answers. This wrapper test pins the contract on a hand-built
// DOMException. No ports 3456/3457 are touched: the server binds 127.0.0.1:0 and
// the base URL is passed through `options.env` (never process.env).
//
// Hook and helper names are prefixed (`transport*`) so they cannot collide with
// this file's own helpers (seedDb/listen/close/createGithubConnectedWorld, and its
// in-test `const server`). Hook/helper names are prefixed (`transport*`) so they cannot
// collide. The two hand-built-DOMException bodies below are verbatim; the two timer-driven bodies assert the same
// things but drive requestJson's own abort timer deterministically — a fake clock in the
// test's own scope plus a causal arrival barrier, never a real 50 ms wait.
// ===========================================================================
const { before: transportBefore, after: transportAfter } = require('node:test');
const programLanePart = require('../memory/ctm-context-client/parts/02-program-lane');

let transportServer;
let transportEnv;
const transportOpenSockets = new Set();
// Each request the never-answering server receives resolves one queued waiter. A
// test waits on that barrier (the request has provably arrived) and only then ticks the
// mocked clock, so nothing depends on wall-clock time.
const transportArrivals = [];

function transportAwaitArrival() {
  return new Promise((resolve) => transportArrivals.push(resolve));
}

transportBefore(async () => {
  transportServer = http.createServer((_req, _res) => {
    // Deliberately never answer: the client's own abort timer is the only thing that ends the call.
    const resolve = transportArrivals.shift();
    if (resolve) resolve();
  });
  transportServer.on('connection', (socket) => {
    transportOpenSockets.add(socket);
    socket.on('close', () => transportOpenSockets.delete(socket));
  });
  await new Promise((resolve) => transportServer.listen(0, '127.0.0.1', resolve));
  const { port } = transportServer.address();
  // The exact env `S.resolveApiBaseUrl(env)` reads (parts/01-get-conversation.js).
  transportEnv = { CTM_API_BASE_URL: `http://127.0.0.1:${port}` };
});

transportAfter(async () => {
  for (const socket of transportOpenSockets) socket.destroy();
  transportOpenSockets.clear();
  transportArrivals.length = 0;
  if (transportServer) await new Promise((resolve) => transportServer.close(resolve));
});

test('programBoard surfaces a ctm_timeout Error, not a TypeError', async (t) => {
  // Fake the clock in THIS test's scope: the 50 ms below is
  // requestJson's own abort timer, fired by tick() once the request has provably arrived.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const arrived = transportAwaitArrival();
  const pending = ctmContextClient.programBoard({ timeoutMs: 50 }, { env: transportEnv }).then(
    () => null,
    (e) => e,
  );
  await arrived; // causal barrier: the request reached the server (never a delay)
  t.mock.timers.tick(50); // fire requestJson's own abort timer
  const err = await pending;
  assert.ok(err instanceof Error, 'rejects with an Error');
  assert.ok(!(err instanceof TypeError), `not a TypeError (got ${err && err.constructor && err.constructor.name})`);
  assert.match(err.message, /^program_board failed: ctm_timeout/, `message was: ${err && err.message}`);
  assert.equal(err.code, 'ctm_timeout');
  assert.ok(err.cause, 'cause is set');
});

test('programLaneMessage surfaces a ctm_timeout Error, not a TypeError', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const arrived = transportAwaitArrival();
  const pending = ctmContextClient
    .programLaneMessage({ ticketId: 'x', text: 'y', timeoutMs: 50 }, { env: transportEnv })
    .then(() => null, (e) => e);
  await arrived;
  t.mock.timers.tick(50);
  const err = await pending;
  assert.ok(err instanceof Error, 'rejects with an Error');
  assert.ok(!(err instanceof TypeError), `not a TypeError (got ${err && err.constructor && err.constructor.name})`);
  assert.match(err.message, /^program_lane_message failed: ctm_timeout/, `message was: ${err && err.message}`);
  assert.equal(err.code, 'ctm_timeout');
  assert.ok(err.cause, 'cause is set');
});

test('_relayOrThrow wraps a DOMException AbortError with cause', () => {
  const abort = new DOMException('x', 'AbortError');
  let thrown;
  try {
    programLanePart._relayOrThrow(abort, 'w');
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof Error);
  assert.ok(!(thrown instanceof TypeError));
  assert.equal(thrown.message, 'w: x');
  assert.equal(thrown.cause, abort);
});

test('_relayOrThrow returns a body-carrying error verbatim', () => {
  const body = { ok: false, reason: 'not_em' };
  const refusal = Object.assign(new Error('ctm_api_http_403:not_em'), { status: 403, body });
  assert.equal(programLanePart._relayOrThrow(refusal, 'w'), body);
});
