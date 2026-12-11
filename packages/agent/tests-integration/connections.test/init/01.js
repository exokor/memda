'use strict';
const S = require('../state');
const pcount = require('../parts/01-count');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');



// Surface-redesign: brain/connection-store.js is the
// ONLY writer of `connections` (migration 93), connections/probe.js is the thing
// that keeps it true, and http/connections-api.js is the route surface over both.
//
// The record gained its FIFTH kind, `github`, so this file also covers the
// four→five rebuild (migration 109, brain/github-connection-schema.js) and the
// metadata-only inspector (github/connection-inspector.js + github/runtime.js) the
// scheduled probe uses for it.
//
// The fixture is the prepared schema from tests/helpers/temp-brain-db.js
// (createTables + the full migration ladder, including 93's DDL) byte-copied into
// this file's own tmpdir and opened raw — the template itself is never opened
// writable, and brain.initDb() is never called bare here.
//
// Everything provider-shaped is injected: no token file, no Google account file and
// no gateway process is touched, and every identifier is a fixture
// (T0FIXTURE/U0FIXTURE/user@example.com).

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.before = __split_t.before; S.after = __split_t.after; S.beforeEach = __split_t.beforeEach; }




{ const __split_t = require('node:stream'); S.Readable = __split_t.Readable; }


{ const __split_t = require('../../../tests/helpers/temp-brain-db'); S.ensureTemplate = __split_t.ensureTemplate; }
S.createConnectionStoreModule = require('../../../brain/connection-store');
{ const __split_t = require('../../../connections/probe'); S.probeConnections = __split_t.probeConnections; S.KIND_LIST = __split_t.KIND_LIST; }
{ const __split_t = require('../../../http/connections-api'); S.handleConnectionsApi = __split_t.handleConnectionsApi; }
{ const __split_t = require('../../../brain/github-connection-schema'); S.ensureGithubConnectionSchema = __split_t.ensureGithubConnectionSchema; S.GITHUB_CONNECTIONS_DDL = __split_t.GITHUB_CONNECTIONS_DDL; }
{ const __split_t = require('../../../github/connection-inspector'); S.summarizeGithubSnapshot = __split_t.summarizeGithubSnapshot; S.createGithubConnectionInspector = __split_t.createGithubConnectionInspector; S.canonicalStamp = __split_t.canonicalStamp; }
{ const __split_t = require('../../../github/runtime'); S.getGithubProvider = __split_t.getGithubProvider; S.createGithubProvider = __split_t.createGithubProvider; S.inspectGithubConnection = __split_t.inspectGithubConnection; }
{ const __split_t = require('@memda/shared/github-paths'); S.resolveGithubPaths = __split_t.resolveGithubPaths; }

S.FRESH = () => Date.parse('2026-10-17T09:00:00Z');

S.dir = undefined;
S.db = undefined;
S.store = undefined;

S.before(() => {
  S.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-connections-'));
  const dbPath = path.join(S.dir, 'brain.db');
  fs.copyFileSync(S.ensureTemplate(), dbPath);
  // The published template is immutable (0444) and copyFileSync copies the mode.
  fs.chmodSync(dbPath, 0o600);
  S.db = new Database(dbPath);
  S.store = S.createConnectionStoreModule({ getDb: () => S.db });
});

S.after(() => {
  try {
    if (S.db.open) S.db.close();
  } finally {
    fs.rmSync(S.dir, { recursive: true, force: true });
  }
});

S.beforeEach(() => {
  S.db.exec('DELETE FROM connections');
  S.db.exec('DELETE FROM inbox_items');
});

S.describe('connection-store', () => {
  S.it('five kinds read as unknown with no row, and list in surface order', () => {
    assert.deepEqual(S.KIND_LIST, ['slack', 'gmail', 'calendar', 'github', 'mcp_gateway']);
    assert.deepEqual(S.store.getConnection('slack'), {
      kind: 'slack',
      state: 'unknown',
      last_ok_at_ms: null,
      last_error: null,
      last_error_at_ms: null,
      detail: {},
      updated_at_ms: null,
    });
    assert.deepEqual(S.store.listConnections().map((row) => row.kind), ['slack', 'gmail', 'calendar', 'github', 'mcp_gateway']);
    assert.ok(S.store.listConnections().every((row) => row.state === 'unknown'));
    // The github row is a first-class kind — it reads, writes and labels like the rest.
    assert.equal(S.store.getConnection('github').kind, 'github');
    assert.equal(S.createConnectionStoreModule.LABELS.github, 'GitHub');
    assert.equal(pcount.count('SELECT COUNT(*) AS n FROM connections'), 0, 'reading never writes a row');
  });

  S.it('a github row round-trips, and its reconnect transition writes exactly one inbox item', () => {
    const wrote = S.store.reportConnection('github', {
      state: 'ok',
      // The observed stamp is a real observation (it is not in the future of the report).
      detail: { accounts: 1, usableAccounts: 1, configuredAccounts: 1, lastCheckedAt: '2026-10-17T08:00:00.000Z', machineId: 'M0FIXTURE', cliConfigured: true, mcpAvailable: false },
      now: () => S.FRESH(),
    });
    assert.equal(wrote.row.kind, 'github');
    assert.equal(wrote.row.state, 'ok');
    assert.equal(wrote.row.detail.machineId, 'M0FIXTURE');

    S.store.reportConnection('github', { state: 'reconnect_required', error: 'reconnect_required', detail: {}, now: () => S.FRESH() + 1 });
    S.store.reportConnection('github', { state: 'reconnect_required', error: 'reconnect_required', detail: {}, now: () => S.FRESH() + 2 });
    S.store.reportConnection('github', { state: 'ok', detail: {}, now: () => S.FRESH() + 3 });
    S.store.reportConnection('github', { state: 'reconnect_required', error: 'credential_unavailable', detail: {}, now: () => S.FRESH() + 4 });

    const items = pcount.inboxRows();
    assert.equal(items.length, 2, 'exactly one inbox item per ENTRY into reconnect_required');
    assert.deepEqual(items.map((row) => row.title), ['GitHub needs reconnecting', 'GitHub needs reconnecting']);
    assert.deepEqual(items.map((row) => row.source_ref), ['connection:github', 'connection:github']);
    assert.deepEqual(items.map((row) => row.body), ['reconnect_required', 'credential_unavailable']);
    assert.equal(pcount.count('SELECT COUNT(*) AS n FROM connections'), 1);
  });

  S.it('a late report from an OLDER metadata revision cannot overwrite a newer one', () => {
    const SETTLED_AT = S.FRESH() + 60_000;
    const LATE_AT = S.FRESH() + 1000; // the late report's own clock is earlier too
    const newer = {
      accounts: 1, usableAccounts: 1, configuredAccounts: 1, lastCheckedAt: '2026-10-17T08:02:00.000Z',
      machineId: 'M0FIXTURE', cliConfigured: true, mcpAvailable: false, revision: 8,
    };
    const older = { ...newer, lastCheckedAt: '2026-10-17T08:01:00.000Z', revision: 7 };

    const first = S.store.reportConnection('github', { state: 'ok', detail: newer, now: () => SETTLED_AT });
    assert.equal(first.transitioned_to, 'ok');
    const settled = S.store.getConnection('github');
    assert.equal(settled.last_ok_at_ms, Date.parse(newer.lastCheckedAt));

    // The late report would ALSO be a transition into `reconnect_required` if it were applied, so
    // both "did the row change" and "was a human told" are observable.
    const late = S.store.reportConnection('github', {
      state: 'reconnect_required', error: 'reconnect_required', detail: older, now: () => LATE_AT,
    });
    assert.equal(late.transitioned_to, null, 'an older world is not a transition');
    assert.deepEqual(late.row, settled, 'the caller is handed the row that is actually stored');
    assert.deepEqual(S.store.getConnection('github'), settled,
      'state, detail, updated_at_ms and last_ok are all unchanged by the late report');
    assert.equal(pcount.count("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'connection'"), 0,
      'and nobody was notified');

    // An equal revision still publishes: a fresh report about the SAME world is real news.
    const equal = S.store.reportConnection('github', { state: 'ok', detail: newer, now: () => SETTLED_AT + 60_000 });
    assert.equal(equal.row.updated_at_ms, SETTLED_AT + 60_000);

    // Without a usable counter nothing is compared, so the report publishes exactly as before.
    const noCounter = S.store.reportConnection('github', {
      state: 'ok', detail: { ...newer, revision: undefined }, now: () => SETTLED_AT + 120_000,
    });
    assert.equal(noCounter.row.updated_at_ms, SETTLED_AT + 120_000);
  });

  S.it('a failed check persists its own checkedAt and manufactures no fresh last-OK proof', () => {
    const OK_AT = '2026-11-09T10:00:00.000Z';
    const ATTEMPT = '2026-11-09T11:00:00.000Z';
    const world = (overrides) => pcount.githubSnapshot({ revision: 4, ...overrides });

    const ok = S.summarizeGithubSnapshot(world({ accounts: [pcount.githubAccount({ verifiedAt: OK_AT })] }));
    assert.equal(ok.state, 'ok');
    S.store.reportConnection('github', { state: ok.state, error: ok.error, detail: ok.detail, now: () => Date.parse(OK_AT) + 1000 });
    assert.equal(S.store.getConnection('github').last_ok_at_ms, Date.parse(OK_AT));

    // The account's check FAILED: the store stamped the attempt while `verifiedAt` (the proof THIS
    // report's world still carries) stayed where it was.
    const failed = S.summarizeGithubSnapshot(world({
      revision: 5,
      accounts: [pcount.githubAccount({ verifiedAt: OK_AT, checkedAt: ATTEMPT, lastApiOutcome: 'network_unavailable' })],
    }));
    assert.equal(failed.state, 'degraded');
    assert.equal(failed.detail.lastCheckedAt, ATTEMPT, 'the row reports the real last check');
    const wrote = S.store.reportConnection('github', { state: failed.state, error: failed.error, detail: failed.detail, now: () => Date.parse(ATTEMPT) + 1000 });
    assert.equal(wrote.row.detail.lastCheckedAt, ATTEMPT);
    assert.equal(wrote.row.last_ok_at_ms, Date.parse(OK_AT), 'a failure never becomes last-OK evidence');
    assert.equal(wrote.row.last_error, 'network_unavailable');

    // A report built from the OLDER world (revision 4) arriving afterwards is fenced whole, and the
    // fenced report carries no fresh proof either.
    const late = S.store.reportConnection('github', { state: 'ok', error: null, detail: ok.detail, now: () => Date.parse(ATTEMPT) + 60_000 });
    assert.equal(late.transitioned_to, null, 'an older world is not a transition');
    assert.equal(late.row.detail.lastCheckedAt, ATTEMPT);
    assert.equal(late.row.last_ok_at_ms, Date.parse(OK_AT));
  });

  S.it('a disconnect at revision N+1 survives a stale ok arriving with a LATER clock', () => {
    // The case no timestamp comparison can solve: the stale report is not late in wall-clock terms,
    // only in metadata terms — so only the counter can tell the two apart.
    const DISCONNECT_AT = S.FRESH() + 1000;
    const STALE_OK_AT = S.FRESH() + 600_000;
    const world = {
      accounts: 1, usableAccounts: 0, configuredAccounts: 1, lastCheckedAt: '2026-10-17T08:00:00.000Z',
      machineId: 'M0FIXTURE', cliConfigured: true, mcpAvailable: false, revision: 6,
    };

    S.store.reportConnection('github', { state: 'disabled', detail: world, now: () => DISCONNECT_AT });
    const settled = S.store.getConnection('github');
    assert.equal(settled.state, 'disabled');
    assert.equal(settled.last_ok_at_ms, null);

    const stale = S.store.reportConnection('github', {
      state: 'ok',
      detail: { ...world, revision: 5, lastCheckedAt: '2026-10-17T07:59:00.000Z' },
      now: () => STALE_OK_AT,
    });
    assert.equal(stale.transitioned_to, null);
    assert.deepEqual(stale.row, settled);
    assert.equal(S.store.getConnection('github').state, 'disabled',
      'a removed account is not silently re-enabled by an older snapshot');
    assert.equal(S.store.getConnection('github').last_ok_at_ms, null, 'and no fresh proof is manufactured');
    assert.equal(pcount.count("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'connection'"), 0);

    // A genuinely NEWER world (the human reconnected) still lands.
    S.store.reportConnection('github', {
      state: 'ok', detail: { ...world, revision: 7, lastCheckedAt: '2026-10-17T09:05:00.000Z' }, now: () => STALE_OK_AT + 1000,
    });
    assert.equal(S.store.getConnection('github').state, 'ok');
    assert.equal(S.store.getConnection('github').last_ok_at_ms, Date.parse('2026-10-17T09:05:00.000Z'));
  });

  S.it('unknown→ok→reconnect_required→reconnect_required→ok→reconnect_required transitions once each, with 2 inbox items', () => {
    const sequence = [
      { state: 'ok', error: null, expected: 'ok' },
      { state: 'reconnect_required', error: 'invalid_auth', expected: 'reconnect_required' },
      { state: 'reconnect_required', error: 'invalid_auth', expected: null },
      { state: 'ok', error: null, expected: 'ok' },
      { state: 'reconnect_required', error: 'token_expired', expected: 'reconnect_required' },
    ];
    const transitions = [];
    let clock = S.FRESH();
    for (const step of sequence) {
      clock += 1000;
      const result = S.store.reportConnection('slack', {
        state: step.state,
        error: step.error,
        detail: { team_id: 'T0FIXTURE', user_id: 'U0FIXTURE' },
        now: () => clock,
      });
      transitions.push(result.transitioned_to);
      assert.equal(result.row.state, step.state);
      assert.equal(result.row.detail.team_id, 'T0FIXTURE');
    }
    assert.deepEqual(transitions, ['ok', 'reconnect_required', null, 'ok', 'reconnect_required']);

    const items = pcount.inboxRows();
    assert.equal(items.length, 2, 'exactly one inbox item per ENTRY into reconnect_required');
    assert.deepEqual(items.map((row) => row.title), ['Slack needs reconnecting', 'Slack needs reconnecting']);
    assert.deepEqual(items.map((row) => row.source_ref), ['connection:slack', 'connection:slack']);
    assert.deepEqual(items.map((row) => JSON.parse(row.payload_json)), [{ kind: 'slack' }, { kind: 'slack' }]);
    assert.deepEqual(items.map((row) => row.body), ['invalid_auth', 'token_expired']);
    assert.equal(new Set(items.map((row) => row.dedupe_key)).size, 2, 'the two entries keep distinct dedupe keys');
    // A repeat of the SAME state writes no second row either.
    assert.equal(pcount.count('SELECT COUNT(*) AS n FROM connections'), 1);
  });

  S.it('last_ok_at_ms only advances on a good report, and only a non-ok report with an error stamps last_error', () => {
    S.store.reportConnection('gmail', { state: 'ok', detail: { accounts: 1 }, now: () => 1000 });
    const ok = S.store.getConnection('gmail');
    assert.equal(ok.last_ok_at_ms, 1000);
    assert.equal(ok.last_error, null);
    assert.equal(ok.last_error_at_ms, null);

    S.store.reportConnection('gmail', { state: 'degraded', error: 'timeout', detail: {}, now: () => 2000 });
    const degraded = S.store.getConnection('gmail');
    assert.equal(degraded.last_ok_at_ms, 1000, 'a failure never erases when it last worked');
    assert.equal(degraded.last_error, 'timeout');
    assert.equal(degraded.last_error_at_ms, 2000);

    S.store.reportConnection('gmail', { state: 'ok', detail: { accounts: 1 }, now: () => 3000 });
    const recovered = S.store.getConnection('gmail');
    assert.equal(recovered.last_ok_at_ms, 3000);
    assert.equal(recovered.last_error, null, 'recovery clears the stale error');
    assert.equal(recovered.last_error_at_ms, null);
    assert.equal(pcount.count('SELECT COUNT(*) AS n FROM connections'), 1);
  });

  S.it('a credential-looking detail key is refused at any depth, and nothing is written', () => {
    for (const detail of [
      { access_token: 'xoxp-fake-not-a-real-token' },
      { nested: { refresh_token: 'x' } },
      { accounts: [{ client_secret: 'x' }] },
      { password: 'x' },
    ]) {
      assert.equal(
        pcount.codeOf(() => S.store.reportConnection('mcp_gateway', { state: 'ok', detail, now: () => 1000 })),
        'connection_detail_secret',
      );
    }
    assert.equal(pcount.count('SELECT COUNT(*) AS n FROM connections'), 0);
    // The facts the surface needs are NOT credential-looking and stay allowed.
    S.store.reportConnection('mcp_gateway', { state: 'ok', detail: { port: 3457, servers: 2, unhealthy: [] }, now: () => 1000 });
    assert.deepEqual(S.store.getConnection('mcp_gateway').detail, { port: 3457, servers: 2, unhealthy: [] });
  });

  S.it('an invalid state or kind is refused', () => {
    assert.equal(pcount.codeOf(() => S.store.reportConnection('slack', { state: 'maybe', now: () => 1 })), 'invalid_connection_state');
    assert.equal(pcount.codeOf(() => S.store.reportConnection('nope', { state: 'ok', now: () => 1 })), 'invalid_connection_kind');
    assert.equal(pcount.codeOf(() => S.store.getConnection('nope')), 'invalid_connection_kind');
    assert.equal(
      pcount.codeOf(() => S.store.reportConnection('slack', { state: 'unknown', now: () => 1 })),
      'invalid_connection_state',
      "'unknown' is a read state and is never written",
    );
    assert.equal(pcount.count('SELECT COUNT(*) AS n FROM connections'), 0);
  });

  S.it('a job can read its kind back through the same record (requires_connection vocabulary)', () => {
    S.store.reportConnection('slack', { state: 'reconnect_required', error: 'token_revoked', detail: {}, now: () => 1 });
    assert.equal(S.store.getConnection('slack').state, 'reconnect_required');
    assert.equal(pcount.count('SELECT COUNT(*) AS n FROM inbox_items'), 1);
  });
});

S.describe('probeConnections', () => {
  // A deps object that never touches a provider: the four probes are handed
  // functions whose outcomes each test decides.
  function probeDeps(overrides = {}) {
    return {
      slackMcp: overrides.slackMcp || { loadToken: () => null, ensureValidToken: async () => false },
      slackAuthTest: overrides.slackAuthTest || (async () => ({ ok: true, team_id: 'T0FIXTURE', user_id: 'U0FIXTURE' })),
      listGoogleAccounts: overrides.listGoogleAccounts || (() => []),
      // The github probe is metadata-only, and a WHOLE-default probe must never reach the
      // host's identity file or account store — so the fixture always supplies its own inspector.
      inspectGithub: overrides.inspectGithub || (async () => ({ state: 'disabled', error: null, detail: { reason: 'no_accounts' } })),
      fetchGatewayStatus: overrides.fetchGatewayStatus || (async () => ({ port: 3457, uptimeMs: 1, servers: {} })),
      isGatewayDisabled: overrides.isGatewayDisabled || (() => false),
      platform: overrides.platform || 'linux',
      env: {},
    };
  }

  function runProbe(overrides = {}, options = {}) {
    return S.probeConnections({
      read: () => null,
      write: (method, args) => S.store[method](...args),
      now: () => S.FRESH(),
      deps: probeDeps(overrides),
      ...options,
    });
  }

  S.it('slack — no token is disabled, a good auth.test is ok, a permanent failure is reconnect_required', async () => {
    const disabled = await runProbe({ slackMcp: { loadToken: () => null, ensureValidToken: async () => false } });
    assert.equal(disabled[0].state, 'disabled');
    assert.deepEqual(disabled[0].detail, { reason: 'no_token' });

    const ok = await runProbe({
      slackMcp: {
        loadToken: () => ({ access_token: 'xoxp-fake-fixture', team_id: 'T0FIXTURE', user_id: 'U0FIXTURE', expiresAt: S.FRESH() + 3600e3 }),
        ensureValidToken: async () => true,
      },
    });
    assert.equal(ok[0].state, 'ok');
    assert.deepEqual(ok[0].detail, { team_id: 'T0FIXTURE', user_id: 'U0FIXTURE', expires_at_ms: S.FRESH() + 3600e3 });

    const bad = await runProbe({
      slackMcp: { loadToken: () => ({ access_token: 'xoxp-fake-fixture' }), ensureValidToken: async () => false },
      slackAuthTest: async () => { const error = new Error('invalid_auth'); error.slackError = 'invalid_auth'; throw error; },
    });
    assert.equal(bad[0].state, 'reconnect_required');
    assert.equal(bad[0].last_error, 'invalid_auth');
    assert.equal(pcount.count("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'connection'"), 1);
  });

  S.it('slack — a token that cannot be refreshed still uses the stored token, and a network error is degraded', async () => {
    const calls = [];
    const rows = await runProbe({
      slackMcp: { loadToken: () => ({ access_token: 'xoxp-fake-fixture' }), ensureValidToken: async () => false },
      slackAuthTest: async (token) => { calls.push(token); throw new Error('fetch failed'); },
    });
    assert.deepEqual(calls, ['xoxp-fake-fixture'], 'the loaded token is what auth.test is asked about');
    assert.equal(rows[0].state, 'degraded');
    assert.equal(rows[0].last_error, 'fetch failed');
    assert.equal(pcount.count("SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'connection'"), 0, 'degraded is advisory, not a reconnect');
  });

  S.it('google — no accounts is disabled, a usable account is ok, reauth-only is reconnect_required', async () => {
    const none = await runProbe({ listGoogleAccounts: () => [] });
    assert.equal(none[1].state, 'disabled');
    assert.deepEqual(none[1].detail, { reason: 'no_accounts' });
    assert.equal(none[2].state, 'disabled');

    const usable = await runProbe({
      listGoogleAccounts: () => [
        { email: 'user@example.com', hasAccessToken: true, hasRefreshToken: true, reauthRequired: false },
        { email: 'second@example.com', hasAccessToken: false, hasRefreshToken: false, reauthRequired: true },
      ],
    });
    assert.equal(usable[1].state, 'ok');
    assert.deepEqual(usable[1].detail, { accounts: 1 }, 'only usable accounts are counted');
    assert.ok(!JSON.stringify(usable[1]).includes('example.com'), 'no address reaches the record');

    const reauth = await runProbe({
      listGoogleAccounts: () => [
        { email: 'user@example.com', hasAccessToken: true, reauthRequired: true, lastRefreshError: 'invalid_grant' },
      ],
    });
    assert.equal(reauth[1].state, 'reconnect_required');
    assert.equal(reauth[1].last_error, 'invalid_grant');
    assert.equal(reauth[2].state, 'reconnect_required');
  });

  S.it('calendar falls back to the native macOS source when no Google account is usable', async () => {
    const macos = await runProbe({ platform: 'darwin', listGoogleAccounts: () => [] });
    assert.equal(macos[2].state, 'ok');
    assert.deepEqual(macos[2].detail, { source: 'macos' });
    assert.equal(macos[1].state, 'disabled', 'gmail has no native fallback');

    const linux = await runProbe({ platform: 'linux', listGoogleAccounts: () => [] });
    assert.equal(linux[2].state, 'disabled');
  });

  S.it('gateway — an unreachable /_status is degraded, a healthy one is ok, an unhealthy server is degraded', async () => {
    const unreachable = await runProbe({ fetchGatewayStatus: async () => null });
    assert.equal(unreachable[4].state, 'degraded');
    assert.equal(unreachable[4].last_error, 'gateway /_status unreachable');

    const healthy = await runProbe({
      fetchGatewayStatus: async () => ({
        port: 3457,
        uptimeMs: 12,
        servers: { slack: { state: 'warm' }, remote: { downstream: { state: 'external' } }, idle: { state: 'cold' } },
      }),
    });
    assert.equal(healthy[4].state, 'ok', "an idle-reaped 'cold' server is the resting state, not a fault");
    assert.deepEqual(healthy[4].detail, { port: 3457, servers: 3, unhealthy: [] });

    const unhealthy = await runProbe({
      fetchGatewayStatus: async () => ({ port: 3457, servers: { slack: { state: 'warm' }, gws: { downstream: { state: 'backoff' } } } }),
    });
    assert.equal(unhealthy[4].state, 'degraded');
    assert.deepEqual(unhealthy[4].detail.unhealthy, ['gws']);

    const disabled = await runProbe({ isGatewayDisabled: () => true });
    assert.equal(disabled[4].state, 'disabled');
    assert.deepEqual(disabled[4].detail, { reason: 'gateway_disabled' });
  });

  S.it('the github probe is the injected metadata inspector and writes the record', async () => {
    const seenOptions = [];
    const rows = await runProbe({
      inspectGithub: async (options) => {
        seenOptions.push(options);
        return {
          state: 'ok',
          error: null,
          detail: {
            accounts: 1,
            usableAccounts: 1,
            configuredAccounts: 1,
            lastCheckedAt: '2026-10-17T08:00:00.000Z',
            machineId: 'M0FIXTURE',
            cliConfigured: true,
            mcpAvailable: false,
          },
        };
      },
    });
    assert.deepEqual(rows.map((row) => row.kind), ['slack', 'gmail', 'calendar', 'github', 'mcp_gateway']);
    assert.equal(rows[3].state, 'ok');
    assert.equal(rows[3].detail.machineId, 'M0FIXTURE');
    assert.equal(pcount.count("SELECT COUNT(*) AS n FROM connections WHERE kind = 'github'"), 1);
    assert.deepEqual(seenOptions, [{ env: {} }], "the inspector receives the probe's own env");

    // GitHub's own failure is github's `degraded` — never an abort of the other four kinds.
    const failed = await runProbe({ inspectGithub: async () => { throw new Error('metadata unreadable'); } });
    assert.equal(failed[3].state, 'degraded');
    assert.match(failed[3].last_error, /metadata unreadable/);
    assert.equal(failed[0].state, 'disabled');
    assert.equal(failed[4].state, 'ok');
  });

  S.it('a github ok report keeps the OBSERVED stamp — the scheduler clock is not evidence', async () => {
    const OBSERVED = '2026-11-09T07:30:00.000Z';
    const OBSERVED_MS = Date.parse(OBSERVED);
    const T1 = Date.parse('2026-11-09T08:00:00.000Z');
    const T2 = T1 + 5 * 60 * 1000; // the next five-minute tick
    const githubProbeAt = (at, lastCheckedAt) => S.probeConnections({
      read: () => null,
      write: (method, args) => S.store[method](...args),
      now: () => at,
      kinds: ['github'],
      deps: probeDeps({
        inspectGithub: async () => ({
          state: 'ok',
          error: null,
          detail: {
            accounts: 1,
            usableAccounts: 1,
            configuredAccounts: 1,
            lastCheckedAt,
            machineId: 'M0FIXTURE',
            cliConfigured: true,
            mcpAvailable: false,
          },
        }),
      }),
    });

    const [first] = await githubProbeAt(T1, OBSERVED);
    assert.equal(first.state, 'ok');
    assert.equal(first.last_ok_at_ms, OBSERVED_MS, 'the API verification the report OBSERVED is the proof');
    assert.equal(first.updated_at_ms, T1, 'and the row still records when the report landed');
    assert.equal(first.detail.lastCheckedAt, OBSERVED);

    const [second] = await githubProbeAt(T2, OBSERVED);
    assert.equal(second.last_ok_at_ms, OBSERVED_MS, 'five minutes later the proof has not moved');
    assert.equal(second.updated_at_ms, T2, 'only the landing time moved');
    assert.equal(second.detail.lastCheckedAt, OBSERVED, 'the observed stamp is not rewritten');

    // A valid but STALE observation must not drag the proof backwards either.
    const [stale] = await githubProbeAt(T2 + 1000, '2026-11-09T06:00:00.000Z');
    assert.equal(stale.last_ok_at_ms, OBSERVED_MS);
  });

  S.it('a missing, malformed or future stamp manufactures no last-OK evidence', async () => {
    const OBSERVED = '2026-11-09T07:30:00.000Z';
    const OBSERVED_MS = Date.parse(OBSERVED);
    const T1 = Date.parse('2026-11-09T08:00:00.000Z');
    const githubProbeAt = (at, lastCheckedAt) => S.probeConnections({
      read: () => null,
      write: (method, args) => S.store[method](...args),
      now: () => at,
      kinds: ['github'],
      deps: probeDeps({
        inspectGithub: async () => ({
          state: 'ok',
          error: null,
          detail: {
            accounts: 1,
            usableAccounts: 1,
            configuredAccounts: 1,
            ...(lastCheckedAt === undefined ? {} : { lastCheckedAt }),
            machineId: 'M0FIXTURE',
            cliConfigured: true,
            mcpAvailable: false,
          },
        }),
      }),
    });

    // One real observation, so "no new evidence" is distinguishable from "no evidence at all".
    const [established] = await githubProbeAt(T1, OBSERVED);
    assert.equal(established.last_ok_at_ms, OBSERVED_MS);

    const bad = [['missing', undefined], ['empty', ''], ['unparseable', 'not a date'],
      ['future', '2999-01-01T00:00:00.000Z'], ['non-string', 1_700_000_000_000]];
    let at = T1;
    for (const [label, stamp] of bad) {
      at += 1000;
      const [row] = await githubProbeAt(at, stamp);
      assert.equal(row.last_ok_at_ms, OBSERVED_MS, `${label}: no new last-OK proof may be manufactured`);
      assert.equal(row.updated_at_ms, at, `${label}: the report still lands`);
    }

    // And a non-ok github report keeps the prior proof exactly as every other kind does.
    const [degraded] = await S.probeConnections({
      read: () => null,
      write: (method, args) => S.store[method](...args),
      now: () => at + 1000,
      kinds: ['github'],
      deps: probeDeps({ inspectGithub: async () => ({ state: 'degraded', error: 'cli_unqualified', detail: {} }) }),
    });
    assert.equal(degraded.state, 'degraded');
    assert.equal(degraded.last_ok_at_ms, OBSERVED_MS, 'a failure never erases when it last worked');
  });

  S.it('github reports with the clock sampled at INSPECTION COMPLETION; other kinds keep the tick clock', async () => {
    const TICK_START = Date.parse('2026-11-09T07:00:00.000Z');
    const VERIFIED_AT = TICK_START + 30_000; // an explicit check completed mid-probe
    const INSPECTION_FINISH = TICK_START + 60_000;
    let clock = TICK_START;

    const rows = await S.probeConnections({
      read: () => null,
      write: (method, args) => S.store[method](...args),
      now: () => clock,
      kinds: ['slack', 'github'],
      deps: probeDeps({
        slackMcp: { loadToken: () => null, ensureValidToken: async () => false },
        inspectGithub: async () => {
          // A causal barrier, not a sleep: the clock moves because the verification finished.
          clock = INSPECTION_FINISH;
          return {
            state: 'ok',
            error: null,
            detail: {
              accounts: 1,
              usableAccounts: 1,
              configuredAccounts: 1,
              lastCheckedAt: new Date(VERIFIED_AT).toISOString(),
              machineId: 'M0FIXTURE',
              cliConfigured: true,
              mcpAvailable: false,
              revision: 4,
            },
          };
        },
      }),
    });

    assert.ok(VERIFIED_AT > TICK_START, 'the verification completed after the tick began');
    assert.ok(INSPECTION_FINISH > VERIFIED_AT, 'and before the inspection finished');
    assert.equal(rows[0].kind, 'slack');
    assert.equal(rows[0].updated_at_ms, TICK_START, 'every other kind keeps the tick clock');
    assert.equal(rows[1].kind, 'github');
    assert.equal(rows[1].state, 'ok');
    assert.equal(rows[1].last_ok_at_ms, VERIFIED_AT,
      'evidence observed DURING the probe is accepted, not rejected as coming from the future');
    assert.equal(rows[1].updated_at_ms, INSPECTION_FINISH, 'and the report carries the completion clock');
    assert.equal(rows[1].detail.revision, 4, 'the observed world is reported with its counter');
  });

  S.it('with nothing injected the probe uses the PRODUCTION inspector, over `deps.env` only', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-github-probe-env-'));
    const isolated = { HOME: dir, CTM_DATA_DIR: dir };
    try {
      const probeOnly = async () => (await S.probeConnections({
        read: () => null,
        write: (method, args) => S.store[method](...args),
        now: () => S.FRESH(),
        kinds: ['github'],
        deps: { env: isolated },
      }))[0];

      // No instance-id.json in the isolated root: a context failure, and NOTHING from the host.
      const unknown = await probeOnly();
      assert.equal(unknown.state, 'degraded');
      assert.equal(unknown.last_error, 'context_unavailable');
      assert.equal(unknown.detail.machineId, null);

      // With the minted identity present, the same default path reads ITS metadata world: an
      // install with no account is `disabled`, and the record is never written for a foreign one.
      fs.writeFileSync(path.join(dir, 'instance-id.json'), JSON.stringify({ instanceId: 'CTM0MINTED' }));
      const empty = await probeOnly();
      assert.equal(empty.state, 'disabled');
      assert.equal(empty.last_error, null);
      assert.equal(empty.detail.machineId, 'CTM0MINTED');
      // The PRODUCTION inspector reads the real in-process MCP registry: the three typed GitHub
      // tools are registered now, so the honest registration fact is `true` even with no account.
      assert.equal(empty.detail.mcpAvailable, true);
      assert.equal(fs.existsSync(path.join(dir, '.memda', 'data', 'github-accounts.json')), false,
        'the isolated env never reaches the host metadata file (and inspection is read-only)');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  S.it('the github detail is subject to the same recursive no-secret guard', () => {
    for (const detail of [
      { accounts: [{ access_token: 'xoxp-fake-not-a-real-token' }] },
      { tokenSource: 'keyring' },
      { native: { client_secret: 'x' } },
    ]) {
      assert.equal(
        pcount.codeOf(() => S.store.reportConnection('github', { state: 'ok', detail, now: () => 1 })),
        'connection_detail_secret',
      );
    }
    // The facts the surface needs are NOT credential-looking and stay allowed.
    S.store.reportConnection('github', { state: 'ok', detail: { accounts: 1, mcpAvailable: false }, now: () => 1 });
    assert.deepEqual(S.store.getConnection('github').detail, { accounts: 1, mcpAvailable: false });
  });

  S.it('one kind throwing leaves the other four probed and reported', async () => {
    const rows = await runProbe({ fetchGatewayStatus: async () => { throw new Error('ECONNREFUSED 127.0.0.1:3457'); } });
    assert.deepEqual(rows.map((row) => row.kind), ['slack', 'gmail', 'calendar', 'github', 'mcp_gateway']);
    assert.equal(rows[4].state, 'degraded', 'the throwing kind is degraded, never an abort');
    assert.match(rows[4].last_error, /ECONNREFUSED/);
    assert.equal(rows[0].state, 'disabled');
    assert.equal(rows[1].state, 'disabled');
    assert.equal(pcount.count('SELECT COUNT(*) AS n FROM connections'), 5, 'every kind still lands in the record');
  });

  S.it('a single kind can be probed on its own (the view’s “Check now”)', async () => {
    const rows = await runProbe({
      slackMcp: { loadToken: () => ({ access_token: 'xoxp-fake-fixture' }), ensureValidToken: async () => false },
    }, { kinds: ['slack'] });
    assert.deepEqual(rows.map((row) => row.kind), ['slack']);
    assert.equal(rows[0].state, 'ok');
    assert.equal(pcount.count('SELECT COUNT(*) AS n FROM connections'), 1);

    await assert.rejects(
      () => runProbe({}, { kinds: ['nope'] }),
      (error) => error.code === 'invalid_connection_kind',
    );
  });

  // The production transport, `connections/probe.js#defaultSlackAuthTest` — every
  // other test above injects `deps.slackAuthTest`, so without this the ONE call
  // that actually talks to Slack would be the only untested line in the probe.
  // `globalThis.fetch` is stubbed rather than passed in: the transport is what is
  // under test, and nothing here leaves the process.
  S.describe('the default Slack transport', () => {
    const SLACK_TOKEN = 'xoxp-fake-fixture-secret';

    async function probeWithFetch(fetchImpl) {
      const real = globalThis.fetch;
      globalThis.fetch = fetchImpl;
      try {
        return await S.probeConnections({
          read: () => null,
          write: (method, args) => S.store[method](...args),
          now: () => S.FRESH(),
          kinds: ['slack'],
          // No `slackAuthTest` at all — that is the point: resolveDeps falls back
          // to the production transport, which is what this block exercises.
          deps: {
            slackMcp: { loadToken: () => ({ access_token: SLACK_TOKEN }), ensureValidToken: async () => false },
            listGoogleAccounts: () => [],
            fetchGatewayStatus: async () => null,
            isGatewayDisabled: () => true,
            platform: 'linux',
            env: {},
          },
        });
      } finally {
        globalThis.fetch = real;
      }
    }

    S.it('asks auth.test with a Bearer header and reports ok from the payload', async () => {
      const seen = [];
      const [row] = await probeWithFetch(async (url, init) => {
        seen.push({ url, init });
        return { json: async () => ({ ok: true, team_id: 'T0FIXTURE', user_id: 'U0FIXTURE' }) };
      });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, 'https://slack.com/api/auth.test');
      assert.equal(seen[0].init.headers.Authorization, `Bearer ${SLACK_TOKEN}`);
      assert.ok(seen[0].init.signal, 'the call is bounded by a timeout signal');
      assert.equal(row.state, 'ok');
      assert.deepEqual(row.detail, { team_id: 'T0FIXTURE', user_id: 'U0FIXTURE', expires_at_ms: null });
    });

    S.it('maps Slack’s own error vocabulary onto reconnect_required', async () => {
      const [row] = await probeWithFetch(async () => ({ json: async () => ({ ok: false, error: 'token_revoked' }) }));
      assert.equal(row.state, 'reconnect_required');
      assert.equal(row.last_error, 'token_revoked');
    });

    S.it('a transport failure degrades without ever printing the token', async () => {
      const [row] = await probeWithFetch(async () => {
        throw new Error(`request failed for Bearer ${SLACK_TOKEN}`);
      });
      assert.equal(row.state, 'degraded');
      assert.doesNotMatch(row.last_error, /xoxp-fake-fixture-secret/);
      assert.match(row.last_error, /REDACTED/);
    });
  });
});

// ── The github row ───────────────────────────────────────────────────────
// The inspector is pure over a metadata SNAPSHOT, so most of its state machine is
// exercised without a filesystem at all; the runtime block below then proves the one I/O path it
// has — the minted local identity — and the three failures that must degrade safely.

S.GITHUB_DETAIL_KEYS = ['accounts', 'cliConfigured', 'configuredAccounts', 'lastCheckedAt',
  'machineId', 'mcpAvailable', 'revision', 'usableAccounts'];

S.describe('github connection inspector', () => {
  S.it('an empty install is disabled — zero accounts, no CLI fact, no MCP claim', () => {
    const result = S.summarizeGithubSnapshot(pcount.githubSnapshot({ nativeGh: null, nativeProfiles: {}, revision: 0 }));
    assert.equal(result.state, 'disabled');
    assert.equal(result.error, null);
    assert.deepEqual(result.detail, {
      accounts: 0,
      usableAccounts: 0,
      configuredAccounts: 0,
      lastCheckedAt: null,
      machineId: 'M0FIXTURE',
      cliConfigured: false,
      mcpAvailable: false,
      revision: 0, // an EMPTY but readable world is revision 0, not null
    });
  });

  S.it('the detail carries the metadata revision counter — 0 when empty, null when unreadable', async () => {
    assert.equal(S.summarizeGithubSnapshot(pcount.githubSnapshot({ revision: 0 })).detail.revision, 0);
    assert.equal(S.summarizeGithubSnapshot(pcount.githubSnapshot({ revision: 12 })).detail.revision, 12);
    // A world that does not carry a usable counter publishes null rather than a guess.
    for (const bad of [undefined, null, -1, 1.5, '3', {}]) {
      assert.equal(S.summarizeGithubSnapshot(pcount.githubSnapshot({ revision: bad })).detail.revision, null);
    }
    // A world we could not READ at all is null too — and never 0, which means "read, and empty".
    const error = Object.assign(new Error('fixture'), { code: 'github_config_conflict' });
    const unreadable = await S.createGithubConnectionInspector({ store: { getSnapshot: async () => { throw error; } } })();
    assert.equal(unreadable.detail.revision, null);
  });

  S.it('the detail is exactly the allowlist — never a token, a profile root or a native path', () => {
    const result = S.summarizeGithubSnapshot(pcount.githubSnapshot({ accounts: [pcount.githubAccount(), pcount.githubAccount({ accountId: 'A1FIXTURE' })] }));
    assert.deepEqual(Object.keys(result.detail).sort(), S.GITHUB_DETAIL_KEYS);
    const serialized = JSON.stringify(result);
    assert.doesNotMatch(serialized, /token|secret|password/i);
    assert.doesNotMatch(serialized, /configDir|\/private\/profiles|\/opt\/native/);
  });

  S.it('every account last observed usable is ok, and lastCheckedAt is the OBSERVED verification', () => {
    const result = S.summarizeGithubSnapshot(pcount.githubSnapshot({
      accounts: [pcount.githubAccount({ verifiedAt: '2026-11-09T09:00:00.000Z' }), pcount.githubAccount({ accountId: 'A1FIXTURE' })],
    }));
    assert.equal(result.state, 'ok');
    assert.equal(result.error, null);
    assert.equal(result.detail.accounts, 2);
    assert.equal(result.detail.usableAccounts, 2);
    assert.equal(result.detail.configuredAccounts, 2);
    assert.equal(result.detail.lastCheckedAt, '2026-11-09T10:00:00.000Z');
    assert.equal(result.detail.cliConfigured, true);
    // This is a DIRECT summarizeGithubSnapshot() call: the pure function is handed no registration
    // fact and reads no registry, so it keeps the deterministic `false` default. (The production
    // INSPECTOR, which does read the registry, reports the observed `true` — see the probe tests.)
    assert.equal(result.detail.mcpAvailable, false);
  });

  S.it('configured is not API-usable, and a scheduled look never advances the observed age', () => {
    const stale = pcount.githubSnapshot({
      // The CLI is qualified (metadata fact) but the API was never verified for this account.
      accounts: [pcount.githubAccount({ lastApiOutcome: 'unknown', verifiedAt: null })],
    });
    const first = S.summarizeGithubSnapshot(stale);
    assert.equal(first.state, 'degraded');
    assert.equal(first.error, 'never_verified');
    assert.equal(first.detail.usableAccounts, 0);
    assert.equal(first.detail.configuredAccounts, 1, 'configured is a metadata fact, not an API claim');
    assert.equal(first.detail.cliConfigured, true);
    assert.equal(first.detail.lastCheckedAt, null, 'no API verification was ever observed');

    const verified = pcount.githubSnapshot({ accounts: [pcount.githubAccount()] });
    assert.equal(S.summarizeGithubSnapshot(verified).detail.lastCheckedAt, '2026-11-09T10:00:00.000Z');
    const later = S.summarizeGithubSnapshot({ ...verified, revision: verified.revision + 1 });
    assert.equal(later.detail.lastCheckedAt, '2026-11-09T10:00:00.000Z',
      'a later read preserves the observed API age instead of inventing a fresh one');
  });

  S.it('lastCheckedAt is the last ATTEMPT (checkedAt), canonical, with verifiedAt as the legacy fallback', () => {
    const OK_AT = '2026-11-09T10:00:00.000Z';
    const ATTEMPT = '2026-11-09T11:00:00.000Z';
    const report = (account) => S.summarizeGithubSnapshot(pcount.githubSnapshot({ accounts: [pcount.githubAccount(account)] }));

    // A check that FAILED after an older success: not green, but the row reports the instant the
    // human actually looked rather than the older green one, and it is not API-usable.
    for (const [outcome, state] of [['reconnect_required', 'reconnect_required'], ['network_unavailable', 'degraded']]) {
      const result = report({ verifiedAt: OK_AT, checkedAt: ATTEMPT, lastApiOutcome: outcome });
      assert.equal(result.state, state, `${outcome}: a failed attempt is not a green connection`);
      assert.equal(result.detail.lastCheckedAt, ATTEMPT, `${outcome}: the last ATTEMPT is the last check`);
      assert.equal(result.detail.usableAccounts, 0, `${outcome}: a failed attempt is never usable`);
    }

    // A world written before `checkedAt` existed (or with an absent/null/empty/unusable one) falls
    // back to the success-only proof; neither usable is "never observed", never a fabrication.
    for (const checkedAt of [undefined, null, '', 'not a date']) {
      assert.equal(report({ verifiedAt: OK_AT, checkedAt }).detail.lastCheckedAt, OK_AT,
        `checkedAt=${JSON.stringify(checkedAt)} falls back to verifiedAt`);
    }
    assert.equal(report({ verifiedAt: 'also not a date', checkedAt: 'not a date' }).detail.lastCheckedAt, null);

    // Whatever the metadata file spells, the published stamp is the canonical ISO instant — a
    // consumer re-parsing it sees the same moment the store wrote.
    assert.equal(S.canonicalStamp('2026-11-09T10:00:00Z'), OK_AT);
    assert.equal(report({ verifiedAt: '2026-11-09T10:00:00Z' }).detail.lastCheckedAt, OK_AT);

    // Across ENABLED accounts the most recent valid observation wins, and a disconnected account's
    // newer attempt is not part of "is this connected?".
    const mixed = S.summarizeGithubSnapshot(pcount.githubSnapshot({
      accounts: [
        pcount.githubAccount({ accountId: 'A0FIXTURE', verifiedAt: OK_AT, checkedAt: ATTEMPT }),
        pcount.githubAccount({ accountId: 'A1FIXTURE', verifiedAt: '2026-11-09T12:00:00.000Z' }),
        pcount.githubAccount({ accountId: 'A2FIXTURE', verifiedAt: OK_AT, checkedAt: '2026-11-09T13:00:00.000Z', enabled: false }),
      ],
    }));
    assert.equal(mixed.detail.lastCheckedAt, '2026-11-09T12:00:00.000Z', 'the newest enabled observation wins');
  });

  S.it('all permanently invalid is reconnect_required; mixed or never-verified is degraded', () => {
    const invalid = S.summarizeGithubSnapshot(pcount.githubSnapshot({
      accounts: [
        pcount.githubAccount({ lastApiOutcome: 'reconnect_required' }),
        pcount.githubAccount({ accountId: 'A1FIXTURE', lastApiOutcome: 'credential_unavailable' }),
      ],
    }));
    assert.equal(invalid.state, 'reconnect_required');
    assert.equal(invalid.error, 'reconnect_required');
    assert.equal(invalid.detail.usableAccounts, 0);

    const mixed = S.summarizeGithubSnapshot(pcount.githubSnapshot({
      accounts: [pcount.githubAccount(), pcount.githubAccount({ accountId: 'A1FIXTURE', lastApiOutcome: 'reconnect_required' })],
    }));
    assert.equal(mixed.state, 'degraded', 'one failed account is not a green connection');
    assert.equal(mixed.error, 'reconnect_required');
    assert.equal(mixed.detail.usableAccounts, 1);

    const transport = S.summarizeGithubSnapshot(pcount.githubSnapshot({
      accounts: [pcount.githubAccount({ lastApiOutcome: 'cli_unqualified' })],
    }));
    assert.equal(transport.state, 'degraded', 'a transport/CLI failure is advisory, not a reconnect');
    assert.equal(transport.error, 'cli_unqualified');

    const tombstoned = S.summarizeGithubSnapshot(pcount.githubSnapshot({
      accounts: [pcount.githubAccount({ enabled: false }), pcount.githubAccount({ accountId: 'A1FIXTURE' })],
    }));
    assert.equal(tombstoned.state, 'ok', 'a disconnected account is not part of "is this connected?"');
    assert.equal(tombstoned.detail.accounts, 1, 'only the enabled account is counted');
    assert.equal(tombstoned.detail.usableAccounts, 1);

    const allTombstoned = S.summarizeGithubSnapshot(pcount.githubSnapshot({ accounts: [pcount.githubAccount({ enabled: false })] }));
    assert.equal(allTombstoned.state, 'disabled');
    assert.equal(allTombstoned.detail.accounts, 0);
  });

  S.it('a store that cannot be read is a safe degraded, never a throw and never green', async () => {
    for (const code of ['github_config_conflict', 'account_machine_mismatch']) {
      const error = Object.assign(new Error('fixture'), { code });
      const inspector = S.createGithubConnectionInspector({ store: { getSnapshot: async () => { throw error; } } });
      const result = await inspector();
      assert.equal(result.state, 'degraded');
      assert.equal(result.error, code);
      assert.deepEqual(Object.keys(result.detail).sort(), S.GITHUB_DETAIL_KEYS);
    }
  });

  S.it('a raw store error text or secret-shaped code never leaves the inspector', async () => {
    const secret = pcount.credentialShapedFixture();
    for (const thrown of [
      Object.assign(new Error(`lookup failed: ${secret}`), { code: `code-${secret}` }),
      Object.assign(new Error(secret), { code: 'not_a_github_code' }),
      secret, // not even an Error: a store that throws a bare string must not leak it either
    ]) {
      const inspector = S.createGithubConnectionInspector({ store: { getSnapshot: async () => { throw thrown; } } });
      const result = await inspector();
      assert.equal(result.state, 'degraded');
      assert.equal(result.error, 'github_config_conflict', 'an unknown code collapses to the static one');
      assert.doesNotMatch(JSON.stringify(result), /FAKE0SECRET0VALUE|lookup failed|not_a_github_code/);
    }
    // A code this feature owns is published unchanged, not rewritten.
    const known = Object.assign(new Error('fixture'), { code: 'account_machine_mismatch' });
    const result = await S.createGithubConnectionInspector({ store: { getSnapshot: async () => { throw known; } } })();
    assert.equal(result.error, 'account_machine_mismatch');
  });

  S.it('a stored lastApiOutcome is published only when it is one of our fixed codes', () => {
    const outcomeError = (value) => S.summarizeGithubSnapshot(pcount.githubSnapshot({
      accounts: [pcount.githubAccount({ lastApiOutcome: value })],
    })).error;

    // Codes this feature owns survive both branches.
    for (const code of ['reconnect_required', 'credential_unavailable', 'account_mismatch',
      'cli_unqualified', 'network_unavailable', 'repo_forbidden']) {
      assert.equal(outcomeError(code), code);
    }
    // "Nobody has verified this yet" is its own static string, never a stored echo.
    assert.equal(outcomeError('unknown'), 'never_verified');
    assert.equal(outcomeError(null), 'never_verified');

    // Anything else — a raw message, a secret- or code-shaped string, another provider's vocabulary —
    // is replaced by a static code and never echoed into the row.
    for (const raw of [pcount.credentialShapedFixture(), 'code-xoxb-1234', 'degraded', 'raw text from a file']) {
      const result = S.summarizeGithubSnapshot(pcount.githubSnapshot({ accounts: [pcount.githubAccount({ lastApiOutcome: raw })] }));
      assert.equal(result.state, 'degraded');
      assert.equal(result.error, 'network_unavailable');
      assert.doesNotMatch(JSON.stringify(result), /FAKE0SECRET0VALUE|xoxb-1234|raw text from a file/);
    }

    // The all-permanently-invalid branch keeps its own static code rather than echoing a foreign one.
    const allInvalid = S.summarizeGithubSnapshot(pcount.githubSnapshot({
      accounts: [pcount.githubAccount({ lastApiOutcome: 'token_revoked' })],
    }));
    assert.equal(allInvalid.state, 'reconnect_required');
    assert.equal(allInvalid.error, 'reconnect_required');
  });

  S.it('the inspector reads the snapshot and NOTHING else — no discovery, no CLI, no API', async () => {
    const calls = [];
    const store = new Proxy({ getSnapshot: async () => pcount.githubSnapshot({ accounts: [pcount.githubAccount()] }) }, {
      get(target, property) {
        if (typeof property === 'string' && property !== 'getSnapshot' && !property.startsWith('_')) {
          return () => { calls.push(property); throw new Error(`the inspector must not call ${property}`); };
        }
        return target[property];
      },
    });
    const result = await S.createGithubConnectionInspector({ store })();
    assert.equal(result.state, 'ok');
    assert.deepEqual(calls, [], 'getSnapshot is the only store method the scheduler path may use');
  });
});