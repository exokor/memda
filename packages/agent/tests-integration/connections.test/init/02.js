'use strict';
const S = require('../state');
const pcount = require('../parts/01-count');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');



S.describe('github runtime: the local identity is the only I/O', () => {
  let runtimeDir;
  let env;

  const identityPath = () => path.join(runtimeDir, 'instance-id.json');
  const accountFilePath = () => path.join(runtimeDir, '.memda', 'data', 'github-accounts.json');
  // The store accepts only the two sanctioned profile-id shapes: an adopted opaque hash of an
  // enumerated native root, or a server-generated UUID. The managed/native profile ROOT itself
  // stays a reference (never a token), and this fixture's is a private absolute path.
  const PROFILE_ID = 'ghp_0123456789abcdef0123456789abcdef';

  function writeIdentity(instanceId) {
    fs.writeFileSync(identityPath(), JSON.stringify({
      instanceId, createdAt: '2026-11-09T00:00:00.000Z', hostFingerprint: '0f0f', source: 'generated',
    }));
  }

  function writeWorld(world) {
    fs.mkdirSync(path.dirname(accountFilePath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(accountFilePath(), typeof world === 'string' ? world : `${JSON.stringify(world, null, 2)}\n`);
  }

  S.before(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-github-runtime-'));
    // A private world: HOME and the CTM data dir both point at the tmpdir, so the identity file
    // and the owned metadata root are this test's own — never the host's.
    env = { HOME: runtimeDir, CTM_DATA_DIR: runtimeDir };
  });

  S.beforeEach(() => {
    fs.rmSync(identityPath(), { force: true });
    fs.rmSync(path.join(runtimeDir, '.memda'), { recursive: true, force: true });
  });

  S.after(() => {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  });

  S.it('no identity file and no supplied id is a context failure, not a machine guess', async () => {
    const result = await S.inspectGithubConnection({ env });
    assert.equal(result.state, 'degraded');
    assert.equal(result.error, 'context_unavailable');
    assert.equal(result.detail.machineId, null);
    assert.equal(fs.existsSync(accountFilePath()), false, 'nothing is created or read in the host world');
  });

  S.it('a supplied trusted id works without an identity file, and an empty install is disabled', async () => {
    const provider = await S.getGithubProvider({ env, machineId: 'M0SUPPLIED' });
    assert.equal(provider.machineId, 'M0SUPPLIED');
    const result = await provider.inspectGithub();
    assert.equal(result.state, 'disabled');
    assert.equal(result.detail.machineId, 'M0SUPPLIED');
    assert.equal(result.detail.accounts, 0);
    assert.equal(fs.existsSync(accountFilePath()), false, 'inspection is read-only');
  });

  S.it('a supplied id that disagrees with the minted identity is refused', async () => {
    writeIdentity('CTM0MINTED');
    const result = await S.inspectGithubConnection({ env, machineId: 'M0WRONG' });
    assert.equal(result.state, 'degraded');
    assert.equal(result.error, 'context_unavailable');
    assert.equal(fs.existsSync(accountFilePath()), false, 'a mismatched caller never reaches the metadata file');
  });

  S.it('the minted identity is read from <ctm data dir>/instance-id.json', async () => {
    writeIdentity('CTM0MINTED');
    const provider = await S.getGithubProvider({ env });
    assert.equal(provider.machineId, 'CTM0MINTED');
    assert.equal(provider.paths.accountFile, accountFilePath());
    const result = await provider.inspectGithub();
    assert.equal(result.state, 'disabled', 'an install with no account is disabled');
    // The production inspector reads the real MCP registry, so the three registered GitHub tools
    // make this honest registration fact `true`.
    assert.equal(result.detail.mcpAvailable, true);
  });

  S.it('a malformed or foreign-machine metadata file degrades safely', async () => {
    writeIdentity('CTM0MINTED');
    writeWorld('{ not json at all');
    const malformed = await S.inspectGithubConnection({ env });
    assert.equal(malformed.state, 'degraded');
    assert.equal(malformed.error, 'github_config_conflict');

    writeWorld({
      version: 1, revision: 1, ownerMachineId: 'M0OTHERMACHINE', nativeGh: null,
      nativeProfiles: {}, accounts: [], bindings: { machine: null, projects: {} },
    });
    const foreign = await S.inspectGithubConnection({ env });
    assert.equal(foreign.state, 'degraded');
    assert.equal(foreign.error, 'account_machine_mismatch');
  });

  S.it('a real metadata world reports ok with the observed stamp, and never touches the native boundary', async () => {
    writeWorld({
      version: 1,
      revision: 4,
      ownerMachineId: 'CTM0MINTED',
      nativeGh: { path: '/opt/native/gh', version: '2.103.3' },
      nativeProfiles: { [PROFILE_ID]: { configDir: '/private/profiles/p1', source: 'native' } },
      accounts: [pcount.githubAccount({ profileId: PROFILE_ID, verifiedAt: '2026-11-09T07:30:00.000Z' })],
      bindings: { machine: null, projects: {} },
    });
    const nativeCalls = [];
    const spyNative = new Proxy({}, {
      get(_target, property) {
        return () => { nativeCalls.push(String(property)); throw new Error('native boundary used'); };
      },
    });
    const provider = S.createGithubProvider({
      machineId: 'CTM0MINTED', paths: S.resolveGithubPaths({ env }), env, native: spyNative,
    });
    const result = await provider.inspectGithub();
    assert.equal(result.state, 'ok');
    assert.equal(result.detail.lastCheckedAt, '2026-11-09T07:30:00.000Z', 'the observed API age is preserved');
    assert.equal(result.detail.machineId, 'CTM0MINTED');
    assert.deepEqual(nativeCalls, [], 'inspection spawns no CLI, no credential lookup, no login');
  });

  S.it('the native boundary is wired to the store by closure, and an unknown account spawns nothing', async () => {
    writeIdentity('CTM0MINTED');
    const provider = await S.getGithubProvider({ env });
    // The native boundary asks the STORE for the account (no module cycle, one metadata writer).
    // An account the store does not know is refused before any child process or credential
    // lookup — which is exactly what makes this closure, and not a second code path, the seam.
    await assert.rejects(
      () => provider.native.withGithubCredential({ accountId: 'A0FIXTURE' }, () => { throw new Error('unreachable'); }),
      (error) => error.code === 'account_unknown',
    );
  });

  S.it('the provider wires BOTH directions — the store discovers and adopts through its native', async () => {
    // The other direction of the same seam. Discovery and adoption are the NATIVE boundary's job, so
    // a provider whose store was built without it silently reports no candidates and refuses every
    // adopt as `cli_missing` — which is exactly what this case pins. Everything here is the injected
    // fake: no child process, no network and no real config root is read.
    const configDir = '/fixture/native/gh-config';
    const calls = [];
    const fakeNative = {
      discoverNativeProfiles: async () => {
        calls.push('discoverNativeProfiles');
        return { configDir, host: 'github.com', logins: ['fixture-user'], source: 'native' };
      },
      resolveNativeGh: async (options = {}) => {
        calls.push(`resolveNativeGh:${options.configuredPath === undefined ? 'discovery' : 'configured'}`);
        return { path: '/fixture/native/gh', version: '2.103.3', dev: 1, ino: 2, size: 3, mtimeMs: 4 };
      },
      verifyGithubLogin: async ({ configDir: used, login }) => {
        calls.push(`verifyGithubLogin:${login}`);
        assert.equal(used, configDir);
        return { githubUserId: '1', login };
      },
      withGithubCredential: async () => { throw new Error('the metadata path must not look up a credential'); },
    };
    const provider = S.createGithubProvider({
      machineId: 'CTM0MINTED', paths: S.resolveGithubPaths({ env }), env, native: fakeNative,
    });
    assert.equal(provider.native, fakeNative, 'the injected native is the provider native, unchanged');

    const listed = await provider.store.listGithubAccounts();
    const nativeProfileId = provider.store._profileIdForConfigDir(configDir);
    assert.deepEqual(listed.candidates, [
      { nativeProfileId, login: 'fixture-user', host: 'github.com', source: 'native' },
    ], 'discovery reaches the STORE — built without its native it would report no candidates at all');

    const adopted = await provider.store.adoptGithubAccount({
      nativeProfileId, login: 'fixture-user', expectedRevision: listed.revision,
    });
    assert.equal(adopted.enabled, true, 'adoption creates a real enabled account through the store');
    assert.equal(adopted.githubUserId, '1');
    assert.equal(adopted.machineId, 'CTM0MINTED');

    const snapshot = await provider.store.getSnapshot();
    assert.equal(snapshot.revision, 1);
    assert.deepEqual(snapshot.accounts.map((account) => account.accountId), [adopted.accountId]);
    assert.equal(snapshot.nativeGh.version, '2.103.3', 'the qualified native receipt is persisted');
    assert.equal(snapshot.nativeProfiles[nativeProfileId].configDir, configDir);

    // ... and the native -> store direction still resolves that same account for a managed child.
    const viaStore = await provider.store.getAccount(adopted.accountId);
    assert.equal(viaStore.configDir, configDir);
    assert.equal(viaStore.machineId, 'CTM0MINTED');
    assert.deepEqual(calls, [
      'discoverNativeProfiles',
      'discoverNativeProfiles',
      'resolveNativeGh:discovery',
      'verifyGithubLogin:fixture-user',
    ], 'the store asked its native for exactly discovery, qualification and identity — nothing else');
  });
});

S.describe('connections API', () => {
  function routeDeps(overrides = {}) {
    return {
      readBrain: (method, args) => S.store[method](...(args || [])),
      writeBrain: (method, args) => S.store[method](...(args || [])),
      fetchGatewayStatus: async () => ({ port: 3457, uptimeMs: 9, servers: {} }),
      ...overrides,
    };
  }

  S.it('GET /api/memda/connections returns all five rows plus the gateway status', async () => {
    S.store.reportConnection('slack', { state: 'ok', detail: { team_id: 'T0FIXTURE' }, now: () => S.FRESH() });
    const response = await pcount.callApi('GET', '/api/memda/connections', undefined, routeDeps());
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.connections.map((row) => row.kind), ['slack', 'gmail', 'calendar', 'github', 'mcp_gateway']);
    assert.deepEqual(response.body.connections.map((row) => row.state), ['ok', 'unknown', 'unknown', 'unknown', 'unknown']);
    assert.equal(response.body.mcp_gateway.port, 3457);
  });

  S.it('GET /api/memda/connections survives a gateway lookup that fails', async () => {
    const response = await pcount.callApi('GET', '/api/memda/connections', undefined, routeDeps({
      fetchGatewayStatus: async () => { throw new Error('gateway down'); },
    }));
    assert.equal(response.status, 200);
    assert.equal(response.body.mcp_gateway, null);
    assert.equal(response.body.connections.length, 5);
  });

  S.it('POST /api/memda/connections/gmail/reconnect is 400 reconnect_unsupported pointing at /setup', async () => {
    const response = await pcount.callApi('POST', '/api/memda/connections/gmail/reconnect', undefined, routeDeps());
    assert.equal(response.status, 400);
    assert.equal(response.body.error, 'reconnect_unsupported');
    assert.equal(response.body.setup, '/setup');

    const calendar = await pcount.callApi('POST', '/api/memda/connections/calendar/reconnect', undefined, routeDeps());
    assert.equal(calendar.status, 400);
    assert.equal(calendar.body.error, 'reconnect_unsupported');
  });

  S.it('POST /api/memda/connections/nope/probe is 404', async () => {
    const response = await pcount.callApi('POST', '/api/memda/connections/nope/probe', undefined, routeDeps());
    assert.equal(response.status, 404);
    assert.equal(response.body.error, 'not_found');

    const reconnect = await pcount.callApi('POST', '/api/memda/connections/nope/reconnect', undefined, routeDeps());
    assert.equal(reconnect.status, 404);
  });

  S.it('POST /api/memda/connections/slack/reconnect starts the shared OAuth flow', async () => {
    const started = [];
    const response = await pcount.callApi('POST', '/api/memda/connections/slack/reconnect', undefined, routeDeps({
      startSlackReconnect: (options) => { started.push(options); return { flowId: 'flow-1', started: true }; },
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { started: true });
    assert.deepEqual(started, [{ force: true }], 'reconnect always starts the flow, even with a token on disk');
  });

  S.it('POST /api/memda/connections/:kind/probe refreshes just that kind and returns its row', async () => {
    const probed = [];
    const response = await pcount.callApi('POST', '/api/memda/connections/calendar/probe', undefined, routeDeps({
      probe: (options) => {
        probed.push(options.kinds);
        return [{ kind: 'calendar', state: 'ok', detail: { source: 'macos' } }];
      },
    }));
    assert.equal(response.status, 200);
    assert.equal(response.body.kind, 'calendar');
    assert.equal(response.body.state, 'ok');
    assert.deepEqual(probed, [['calendar']]);
  });

  S.it('the handler disowns every path that is not its own', () => {
    const res = { writeHead() {}, end() {} };
    assert.equal(S.handleConnectionsApi(pcount.fakeReq('GET'), res, new URL('http://x/api/memda/connections'), {}), true);
    assert.equal(S.handleConnectionsApi(pcount.fakeReq('GET'), res, new URL('http://x/api/memda/connectionsx'), {}), false);
    assert.equal(S.handleConnectionsApi(pcount.fakeReq('GET'), res, new URL('http://x/api/memda/jobs'), {}), false);
    assert.equal(S.handleConnectionsApi(pcount.fakeReq('GET'), res, new URL('http://x/api/memda/approvals'), {}), false);
  });
});

// ── Migration 109 — `connections.kind` admits github ─────────
// A database that already walked migration 93 carries the FOUR-kind CHECK, so the ladder needs a
// rebuild: rename the old table away, create the new one under its FINAL name, copy every row,
// drop the old one. Renaming a replacement INTO place would store a quoted table name and
// break the whitespace-normalized sqlite_master parity the repository
// compares — which is why the assertion below is text equality, not "it works".

S.describe('migration 109', () => {
  const COLUMNS = ['kind', 'state', 'last_ok_at_ms', 'last_error', 'last_error_at_ms', 'detail_json', 'updated_at_ms'];
  const normalized = (sql) => String(sql).replace(/\s+/g, ' ').trim();
  const tableSql = (migrationDb) => migrationDb.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connections'").get()?.sql || '';
  const allRows = (migrationDb) => migrationDb.prepare(`SELECT ${COLUMNS.join(', ')} FROM connections ORDER BY kind`).all();

  // SQLite stores a CREATE TABLE statement WITHOUT its `IF NOT EXISTS` clause (and quotes the name
  // of a RENAMED table), so the module's source literal is not literally what sqlite_master holds.
  // Deriving the stored text from a scratch database is what makes "the exact fresh DDL" checkable.
  function storedConnectionsDdl() {
    const scratch = new Database(':memory:');
    try {
      scratch.exec(S.GITHUB_CONNECTIONS_DDL);
      return tableSql(scratch);
    } finally {
      scratch.close();
    }
  }

  // The shipped four-kind text (migration 93 as this repository actually had it), re-typed here
  // on purpose: a fixture that read the live DDL could not detect a regression in it.
  const LEGACY_DDL = `CREATE TABLE IF NOT EXISTS connections (
      kind TEXT PRIMARY KEY CHECK (kind IN ('slack','gmail','calendar','mcp_gateway')),
      state TEXT NOT NULL CHECK (state IN ('ok','degraded','reconnect_required','disabled','unknown')),
      last_ok_at_ms INTEGER,
      last_error TEXT,
      last_error_at_ms INTEGER,
      detail_json TEXT NOT NULL DEFAULT '{}',
      updated_at_ms INTEGER NOT NULL
    )`;

  // One row per legacy kind, covering every state the store writes and both NULL and non-NULL
  // stamps — plus non-trivial JSON, so a copy that mangled `detail_json` would be visible.
  const SEED = [
    ['slack', 'ok', 1000, null, null, '{"team_id":"T0FIXTURE","scopes":["chat:write","im:read"]}', 1000],
    ['gmail', 'degraded', null, 'invalid_grant', 2000, '{"accounts":0,"nested":{"empty":true}}', 2000],
    ['calendar', 'reconnect_required', 500, 'reauth required', 2001, '{"accounts":1,"unicode":"\\u00e9\\u4e2d"}', 2001],
    ['mcp_gateway', 'disabled', null, null, null, '{"reason":"gateway_disabled"}', 2002],
  ];

  function legacyDb() {
    const migrationDb = new Database(':memory:');
    migrationDb.exec(LEGACY_DDL);
    const insert = migrationDb.prepare(
      `INSERT INTO connections (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`
    );
    for (const row of SEED) insert.run(...row);
    return migrationDb;
  }

  S.it('rebuilds a four-kind table, preserves every row byte-for-byte, and is idempotent', () => {
    const migrationDb = legacyDb();
    try {
      const before = allRows(migrationDb);
      assert.equal(S.ensureGithubConnectionSchema(migrationDb), 1, 'a four-kind table is rebuilt');
      assert.deepEqual(allRows(migrationDb), before, 'every column of every row survives unchanged');
      assert.equal(before.length, SEED.length);

      // The fifth kind is now accepted — including by the CHECK, not just by the store.
      migrationDb.prepare(`INSERT INTO connections (${COLUMNS.join(', ')}) VALUES (?,?,?,?,?,?,?)`)
        .run('github', 'ok', 3000, null, null, '{"accounts":1}', 3000);
      assert.equal(migrationDb.prepare("SELECT state FROM connections WHERE kind = 'github'").get().state, 'ok');
      assert.throws(
        () => migrationDb.prepare(`INSERT INTO connections (${COLUMNS.join(', ')}) VALUES (?,?,?,?,?,?,?)`)
          .run('telegram', 'ok', null, null, null, '{}', 1),
        /CHECK constraint failed/,
        'the widened vocabulary is still a closed vocabulary',
      );

      const text = tableSql(migrationDb);
      assert.equal(S.ensureGithubConnectionSchema(migrationDb), 0, 'a rerun is a no-op');
      assert.equal(tableSql(migrationDb), text, 'a rerun changes no DDL text');
      assert.equal(
        migrationDb.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'connections_github_old'").get().n,
        0,
        'the staging table never survives',
      );
      assert.deepEqual(allRows(migrationDb).map((row) => row.kind), ['calendar', 'github', 'gmail', 'mcp_gateway', 'slack']);
    } finally {
      migrationDb.close();
    }
  });

  S.it('the upgraded table text equals the fresh-install text (whitespace-normalized)', () => {
    // `db` (this file's fixture) is the real fresh path: a template built by brain.initDb() on an
    // empty dir, i.e. createTables() -> brain/schema.js#ensureConnectionTables.
    assert.equal(normalized(tableSql(S.db)), normalized(storedConnectionsDdl()));
    assert.match(tableSql(S.db), /'github'/);

    const upgraded = legacyDb();
    try {
      S.ensureGithubConnectionSchema(upgraded);
      assert.equal(normalized(tableSql(upgraded)), normalized(tableSql(S.db)),
        'fresh and upgraded `connections` must be one identical shape');
    } finally {
      upgraded.close();
    }
  });

  S.it('an index or trigger on `connections` survives the rebuild', () => {
    const migrationDb = legacyDb();
    try {
      migrationDb.exec('CREATE INDEX idx_connections_state ON connections(state)');
      migrationDb.exec('CREATE TRIGGER connections_after_update AFTER UPDATE ON connections BEGIN SELECT 1; END');
      S.ensureGithubConnectionSchema(migrationDb);
      // `sql IS NOT NULL` skips the implicit PRIMARY KEY autoindex (sqlite_master stores it with
      // a NULL sql), which is not a dependent object anyone created.
      const names = migrationDb.prepare(
        "SELECT type, name FROM sqlite_master WHERE type IN ('index','trigger') AND name LIKE '%connections%' AND sql IS NOT NULL ORDER BY name"
      ).all();
      assert.deepEqual(names, [
        { type: 'trigger', name: 'connections_after_update' },
        { type: 'index', name: 'idx_connections_state' },
      ]);
      migrationDb.prepare("UPDATE connections SET state = 'ok' WHERE kind = 'slack'").run();
      assert.equal(migrationDb.prepare("SELECT state FROM connections WHERE kind = 'slack'").get().state, 'ok');
    } finally {
      migrationDb.close();
    }
  });

  S.it('refuses an unrecognized kind vocabulary instead of guessing', () => {
    const migrationDb = new Database(':memory:');
    try {
      migrationDb.exec(LEGACY_DDL.replace("'mcp_gateway')", "'mcp_gateway','telegram')"));
      assert.throws(() => S.ensureGithubConnectionSchema(migrationDb), /unrecognized CHECK vocabulary/);
      assert.match(tableSql(migrationDb), /'telegram'/, 'the refused table is left exactly as it was');
    } finally {
      migrationDb.close();
    }
  });
});