'use strict';

const { test, describe } = require('node:test');
// A placeholder consumer-domain address (not a real account): personal kind needs a consumer
// Google domain, and the pii scan rightly refuses any literal address on one.
const PERSONAL_PLACEHOLDER = ['owner', 'gmail.com'].join('@');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  getLiveCapabilities,
  maskEmail,
} = require('../runtime/live-capabilities');
const { buildGmailRemedy, attachGmailRemedy } = require('../runtime/gmail-remedy');
// The authoritative MCP surface, to prove gmail.readTools names REGISTERED MCP tools.
const { MCP_TOOLS } = require('../mcp-contract');

test('live capabilities reports Slack and Google Workspace without exposing raw email', () => {
  const capabilities = getLiveCapabilities({
    now: () => '2026-05-13T00:00:00.000Z',
    platform: 'darwin',
    hostname: 'test-host.test',
    // `connected` comes from the connection record, not the token
    // file — so a fixture that wants "connected" must publish the record too.
    getConnection: (kind) => ({ kind, state: 'ok' }),
    slackMcp: {
      loadToken: () => ({
        access_token: 'fixture-token',
        team_name: 'Example Team',
        team_id: 'T123',
        user_id: 'U123',
        expiresAt: Date.parse('2026-05-14T00:00:00.000Z'),
      }),
    },
    gwsSetup: {
      isGwsInstalled: () => true,
      getClientCredentials: () => ({ clientId: 'fixture' }),
      getGwsProfiles: () => [{
        id: 'work',
        label: 'Work',
        source: 'fixture',
        hasClientSecret: true,
      }],
      listAccounts: () => [{
        email: 'user@example.com',
        accountKind: 'work',
        accountLabel: 'Work',
        profileId: 'work',
        profileSource: 'fixture',
        active: true,
        hasAccessToken: true,
        hasRefreshToken: true,
        reauthRequired: false,
      }],
    },
  });

  assert.equal(capabilities.ok, true);
  assert.equal(capabilities.capabilities.slack.available, true);
  assert.equal(capabilities.capabilities.gmail.available, true);
  assert.equal(capabilities.capabilities.calendar.available, true);
  assert.equal(capabilities.capabilities.slack.connectionState, 'ok');
  assert.equal(capabilities.capabilities.gmail.connectionState, 'ok');
  assert.equal(capabilities.capabilities.calendar.connectionState, 'ok');
  assert.equal(capabilities.summary.gmail, 'available:1');
  assert.equal(capabilities.capabilities.googleWorkspace.accounts[0].account, 'u***r@example.com');
  assert.doesNotMatch(JSON.stringify(capabilities), /user@example\.com/);
});

// The token file is NO LONGER the truth. A Slack access_token that
// Slack has stopped accepting is exactly the case the old
// `Boolean(token?.access_token)` check called "connected" — the record says
// otherwise, and the record wins. The token is still read for display facts.
test('a present token file does not make Slack connected when the record says otherwise', () => {
  const capabilities = getLiveCapabilities({
    now: () => '2026-05-13T00:00:00.000Z',
    platform: 'darwin',
    getConnection: (kind) => (kind === 'slack' ? { kind, state: 'reconnect_required' } : null),
    slackMcp: {
      loadToken: () => ({ access_token: 'fixture-token', team_name: 'Example Team', team_id: 'T123' }),
    },
  });

  const slack = capabilities.capabilities.slack;
  assert.equal(slack.connected, false);
  assert.equal(slack.available, false);
  assert.equal(slack.connectionState, 'reconnect_required');
  assert.equal(slack.teamIdPresent, true, 'the display facts still come off the token');
  assert.match(slack.note, /reconnect_required/);
  // A kind with no row reads 'unknown' — absence of evidence, not a fake 'ok'.
  assert.equal(capabilities.capabilities.gmail.connectionState, 'unknown');
  assert.equal(capabilities.capabilities.calendar.connectionState, 'unknown');
});

test('a caller with no connection reader at all reports every kind unknown, never throws', () => {
  const capabilities = getLiveCapabilities({
    now: () => '2026-05-13T00:00:00.000Z',
    platform: 'linux',
    slackMcp: { loadToken: () => ({ access_token: 'fixture-token' }) },
  });

  assert.equal(capabilities.ok, true);
  assert.equal(capabilities.capabilities.slack.connectionState, 'unknown');
  assert.equal(capabilities.capabilities.slack.connected, false);
});

test('a throwing connection reader degrades to unknown and is reported as a warning', () => {
  const capabilities = getLiveCapabilities({
    now: () => '2026-05-13T00:00:00.000Z',
    platform: 'linux',
    getConnection: () => { throw new Error('owner is down'); },
    slackMcp: { loadToken: () => ({ access_token: 'fixture-token' }) },
  });

  assert.equal(capabilities.ok, true, 'the capability report is advisory and must never throw');
  assert.equal(capabilities.capabilities.slack.connectionState, 'unknown');
  assert.ok(capabilities.warnings.some((w) => w.code === 'connection_read_failed'));
});

test('live capabilities degrades cleanly when Slack and GWS are not configured', () => {
  const capabilities = getLiveCapabilities({
    now: () => '2026-05-13T00:00:00.000Z',
    platform: 'linux',
    slackMcp: { loadToken: () => null },
    gwsSetup: {
      isGwsInstalled: () => false,
      getClientCredentials: () => null,
      getGwsProfiles: () => [],
      listAccounts: () => [],
    },
  });

  assert.equal(capabilities.ok, true);
  assert.equal(capabilities.capabilities.slack.available, false);
  assert.equal(capabilities.capabilities.gmail.available, false);
  assert.equal(capabilities.capabilities.calendar.available, false);
  assert.equal(capabilities.summary.slack, 'unavailable');
});

test('imessage capability is unavailable on linux', () => {
  const capabilities = getLiveCapabilities({
    now: () => '2026-09-26T00:00:00.000Z',
    platform: 'linux',
    slackMcp: { loadToken: () => null },
    gwsSetup: {
      isGwsInstalled: () => false,
      getClientCredentials: () => null,
      getGwsProfiles: () => [],
      listAccounts: () => [],
    },
  });
  assert.equal(capabilities.capabilities.imessage.available, false);
  assert.equal(capabilities.summary.imessage, 'unavailable');
  assert.match(capabilities.capabilities.imessage.note, /macOS-only/);
});

test('imessage capability reports available on darwin with a present db, FDA, and a prior ingest checkpoint', () => {
  const capabilities = getLiveCapabilities({
    now: () => '2026-09-26T00:00:00.000Z',
    platform: 'darwin',
    slackMcp: { loadToken: () => null },
    gwsSetup: {
      isGwsInstalled: () => false,
      getClientCredentials: () => null,
      getGwsProfiles: () => [],
      listAccounts: () => [],
    },
    imessageDbPath: '/fixture/chat.db',
    fs: {
      existsSync: () => true,
      statSync: () => ({ size: 1024 }),
      accessSync: () => undefined,
      constants: fs.constants,
    },
    brain: {
      getCheckpoint: (loopName) => {
        assert.equal(loopName, 'ingest:imessage');
        return { last_memory_at: '2026-09-26T00:00:00.000Z', max_rowid: 10807 };
      },
    },
  });
  const imessage = capabilities.capabilities.imessage;
  assert.equal(imessage.available, true);
  assert.equal(imessage.connected, true);
  assert.equal(imessage.maxRowid, 10807);
  assert.equal(capabilities.summary.imessage, 'available');
});

test('imessage capability reports Full Disk Access missing when fs access throws EPERM', () => {
  const capabilities = getLiveCapabilities({
    now: () => '2026-09-26T00:00:00.000Z',
    platform: 'darwin',
    slackMcp: { loadToken: () => null },
    gwsSetup: {
      isGwsInstalled: () => false,
      getClientCredentials: () => null,
      getGwsProfiles: () => [],
      listAccounts: () => [],
    },
    imessageDbPath: '/fixture/chat.db',
    fs: {
      existsSync: () => true,
      statSync: () => ({ size: 1024 }),
      accessSync: () => { const err = new Error('permission denied'); err.code = 'EPERM'; throw err; },
      constants: fs.constants,
    },
    brain: { getCheckpoint: () => null },
  });
  const imessage = capabilities.capabilities.imessage;
  assert.equal(imessage.fullDiskAccess, false);
  assert.equal(imessage.available, false);
  assert.match(imessage.note, /Full Disk Access/);
});

// The FDA note names the exec the grant is actually charged to. On the
// measured box Memda runs as `~/.memda/notarized-node/bin/node` — no Memda .app exists, so
// "the Memda node binary" left the user guessing between several identical "node" rows in
// System Settings. fdaDeps injects an identity realpath: no real filesystem is touched.
test('the FDA-missing note names the running exec, not a bundle or a generic "node binary"', () => {
  const execPath = '/h/.memda/notarized-node/bin/node';
  const capabilities = getLiveCapabilities({
    now: () => '2026-10-26T00:00:00.000Z',
    platform: 'darwin',
    execPath,
    fdaDeps: { realpathSync: (p) => p, existsSync: () => true },
    slackMcp: { loadToken: () => null },
    gwsSetup: {
      isGwsInstalled: () => false,
      getClientCredentials: () => null,
      getGwsProfiles: () => [],
      listAccounts: () => [],
    },
    imessageDbPath: '/fixture/chat.db',
    fs: {
      existsSync: () => true,
      statSync: () => ({ size: 1024 }),
      accessSync: () => { const err = new Error('permission denied'); err.code = 'EPERM'; throw err; },
      constants: fs.constants,
    },
    brain: { getCheckpoint: () => null },
  });

  const imessage = capabilities.capabilities.imessage;
  assert.equal(imessage.fullDiskAccess, false);
  assert.equal(imessage.fdaTarget.path, execPath);
  assert.equal(imessage.fdaTarget.kind, 'binary');
  assert.equal(imessage.fdaTarget.displayName, 'node');
  assert.ok(imessage.note.includes(execPath), `note must name ${execPath}: ${imessage.note}`);
  assert.doesNotMatch(imessage.note, /Memda node binary/);
});

test('imessage capability in the coding lane with reads disabled reports empty readTools and unavailable', () => {
  const capabilities = getLiveCapabilities({
    now: () => '2026-09-26T00:00:00.000Z',
    platform: 'darwin',
    lane: 'coding',
    env: { MEMDA_MCP_IMESSAGE_READ: '0' },
    slackMcp: { loadToken: () => null },
    gwsSetup: {
      isGwsInstalled: () => false,
      getClientCredentials: () => null,
      getGwsProfiles: () => [],
      listAccounts: () => [],
    },
    imessageDbPath: '/fixture/chat.db',
    fs: {
      existsSync: () => true,
      statSync: () => ({ size: 1024 }),
      accessSync: () => undefined,
      constants: fs.constants,
    },
    brain: { getCheckpoint: () => ({ last_memory_at: '2026-09-26T00:00:00.000Z', max_rowid: 1 }) },
  });
  const imessage = capabilities.capabilities.imessage;
  assert.deepEqual(imessage.readTools, []);
  assert.equal(imessage.available, false);
  assert.equal(imessage.connected, true);
});

test('inspectIMessage never opens the raw Messages database', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'runtime', 'live-capabilities.js'), 'utf8');
  assert.doesNotMatch(source, /openChatDb/);
  assert.doesNotMatch(source, /better-sqlite3/);
});

test('maskEmail handles short and missing addresses', () => {
  assert.equal(maskEmail('a@example.com'), 'a***@example.com');
  assert.equal(maskEmail('ab@example.com'), 'a***@example.com');
  assert.equal(maskEmail('abc@example.com'), 'a***c@example.com');
  assert.equal(maskEmail('not-an-email'), '');
});

test('gws summary messages carry the FDA target the CTM banner names', async () => {
  const { buildIMessageStatus } = require('../http/gws-api');
  const fdaTarget = { kind: 'binary', path: '/h/.memda/notarized-node/bin/node', displayName: 'node', exists: true };
  const brain = { getDb() { throw new Error('no brain in this test'); } };
  const status = await buildIMessageStatus(brain, { dbPresent: true, fullDiskAccess: false, fdaTarget, note: 'n' });
  assert.deepEqual(status.fdaTarget, fdaTarget);
  assert.equal(status.fullDiskAccess, false);
  const legacy = await buildIMessageStatus(brain, { dbPresent: true, fullDiskAccess: false });
  assert.equal(legacy.fdaTarget, null);
});

// ── the GitHub aggregate ───────────────────────────────────────────────────────────────
//
// One test per independent fact. The aggregate is a SYNCHRONOUS, METADATA-ONLY projection of the
// `github` connections row: it never resolves the provider, never qualifies a binary and never
// calls the API, so these fixtures inject the row and nothing else.

function baseOpts(getConnection) {
  return {
    now: () => '2026-11-09T00:00:00.000Z',
    platform: 'linux',
    getConnection,
    slackMcp: { loadToken: () => null },
    gwsSetup: { isGwsInstalled: () => false, getClientCredentials: () => null, getGwsProfiles: () => [], listAccounts: () => [] },
  };
}

test('a degraded github row is readable metadata but NOT usable, and the facts stay independent', () => {
  const capabilities = getLiveCapabilities(baseOpts((kind) => (kind === 'github' ? {
    kind,
    state: 'degraded',
    detail: {
      accounts: 2,
      usableAccounts: 0,
      configuredAccounts: 2,
      lastCheckedAt: '2026-11-09T00:00:00.000Z',
      machineId: 'M0FIXTURE',
      cliConfigured: true,
      mcpAvailable: false,
      revision: 4,
    },
  } : null)));

  const github = capabilities.capabilities.github;
  assert.equal(github.available, true, 'a readable record is available metadata');
  assert.equal(github.usableNow, false, 'no verified account means NOT usable, whatever the record says');
  assert.equal(github.connectionState, 'degraded');
  assert.equal(github.accounts, 2);
  assert.equal(github.usable, 0);
  assert.equal(github.configured, 2, 'wiring is a separate fact from usability');
  assert.equal(github.cliConfigured, true, 'a qualified CLI is reported, and never implies API access');
  assert.equal(github.mcpAvailable, false, 'registration is its own fact');
  assert.equal(github.machineId, 'M0FIXTURE');
  assert.equal(github.lastCheckedAt, '2026-11-09T00:00:00.000Z');
  assert.deepEqual(github.mcpTools, ['memda_github_accounts', 'memda_github_read', 'memda_github_search']);
  assert.deepEqual(github.localTools, ['github_accounts', 'github_read', 'github_search']);
  assert.equal(capabilities.summary.github, 'degraded');
});

test('a DEGRADED row is never promoted to usable by a leftover positive count', () => {
  const capabilities = getLiveCapabilities(baseOpts((kind) => (kind === 'github' ? {
    kind,
    state: 'degraded',
    detail: { accounts: 2, usableAccounts: 1, configuredAccounts: 2, cliConfigured: true, mcpAvailable: true },
  } : null)));

  const github = capabilities.capabilities.github;
  assert.equal(github.available, true, 'a readable record is still available metadata');
  assert.equal(github.usable, 1, 'the metadata count is preserved as a count');
  assert.equal(github.usableNow, false, 'a mixed-health row is NOT usable now, however many once were');
  assert.equal(capabilities.summary.github, 'degraded');
});

test('an okay github row with a verified account is available; MCP registration never promotes it', () => {
  const capabilities = getLiveCapabilities(baseOpts((kind) => (kind === 'github' ? {
    kind,
    state: 'ok',
    detail: { accounts: 1, usableAccounts: 1, configuredAccounts: 1, cliConfigured: false, mcpAvailable: false },
  } : null)));
  assert.equal(capabilities.capabilities.github.usableNow, true);
  assert.equal(capabilities.capabilities.github.mcpAvailable, false);
  assert.equal(capabilities.summary.github, 'available:1');
});

test('a missing or unreadable github row reports unknown, never green and never a raw error', () => {
  const missing = getLiveCapabilities(baseOpts(() => null)).capabilities.github;
  assert.equal(missing.connectionState, 'unknown');
  assert.equal(missing.available, false);
  assert.equal(missing.usable, null, 'no record is not "0 accounts"');
  assert.equal(missing.mcpAvailable, false);

  // Scope the throw to the GITHUB row: `readConnectionRow` is the reader whose warning text is
  // fixed, while the pre-existing `readConnectionState` (slack/gmail/calendar) still republishes a
  // caught reader's own message — deliberately out of scope for this feature.
  const throwing = getLiveCapabilities(baseOpts((kind) => {
    if (kind === 'github') throw new Error('owner is down: /private/path');
    return null;
  }));
  assert.equal(throwing.ok, true, 'the capability report is advisory and must never throw');
  assert.equal(throwing.capabilities.github.connectionState, 'unknown');
  assert.ok(throwing.warnings.some((w) => w.code === 'connection_read_failed'));
  assert.doesNotMatch(JSON.stringify(throwing.capabilities.github), /owner is down|\/private\/path/);
  assert.doesNotMatch(JSON.stringify(throwing.warnings), /owner is down|\/private\/path/,
    'a caught reader message never reaches warnings — only the fixed code and message do');
});

test('a wrong-machine github row is unknown and no roster, login or private field is republished', () => {
  const capabilities = getLiveCapabilities(baseOpts((kind) => (kind === 'github' ? {
    kind,
    state: 'ok',
    detail: {
      accounts: 1,
      usableAccounts: 1,
      configuredAccounts: 1,
      machineId: 'M0FIXTURE',
      cliConfigured: true,
      mcpAvailable: true,
      // A private world a future store version might carry: none of it may be republished here.
      login: 'SENTINEL-LOGIN',
      profileId: 'SENTINEL-PROFILE',
      configDir: '/private/SENTINEL-CONFIG',
      nativeGhPath: '/private/SENTINEL-BIN',
      credential: 'SENTINEL-CREDENTIAL',
    },
  } : null)));

  const serialized = JSON.stringify(capabilities.capabilities.github);
  for (const sentinel of ['SENTINEL-LOGIN', 'SENTINEL-PROFILE', 'SENTINEL-CONFIG', 'SENTINEL-BIN', 'SENTINEL-CREDENTIAL']) {
    assert.doesNotMatch(serialized, new RegExp(sentinel), `${sentinel} must never be republished`);
  }
  // The aggregate is an allowlist: exactly these keys, no more.
  assert.deepEqual(Object.keys(capabilities.capabilities.github).sort(), [
    'accounts', 'available', 'cliConfigured', 'configured', 'connectionState', 'lastCheckedAt',
    'localTools', 'machineId', 'mcpAvailable', 'mcpTools', 'note', 'usable', 'usableNow',
  ].sort());
});

// The owner-sent freshness summary is
// read off the brain handle the caller already holds (opts.brain) -- never opened here.
test('owner_sent carries the per-source freshness of the caller’s brain, and null without one', (t) => {
  const DAY = 86400000;
  const now = Date.parse('2026-11-15T12:00:00.000Z');
  const rowsFor = (count, stepMs, newestMs) => Array.from({ length: count }, (unused, i) => (
    new Date(newestMs - i * stepMs).toISOString()
  ));
  // A REAL in-memory brain slice, never a hand-rolled `{ timestamp }` double: lib/source-freshness.js's
  // own `SELECT timestamp AS at FROM memories …` runs against this table unchanged, so a
  // renamed select or a moved column can no longer pass here on a stale fake.
  const db = new Database(':memory:');
  t.after(() => { try { db.close(); } catch { /* expected: the in-memory handle may already be closed */ } });
  db.exec('CREATE TABLE memories (source TEXT, memory_type TEXT, timestamp TEXT, ingested_at TEXT)');
  const insertRow = db.prepare(
    'INSERT INTO memories (source, memory_type, timestamp, ingested_at) VALUES (?, ?, ?, ?)',
  );
  for (const [source, memoryType, rows] of [
    ['slack', 'message_sent', rowsFor(25, DAY, now - 10 * DAY)], // 2 * p99(1d) = 2d threshold, newest 10d old -> stale
    ['imessage', 'message_sent', rowsFor(25, 60000, now - 60000)],
  ]) {
    for (const at of rows) insertRow.run(source, memoryType, at, at);
  }

  const capabilities = getLiveCapabilities({
    now: () => '2026-11-15T12:00:00.000Z',
    platform: 'linux',
    hostname: 'test-host.test',
    brain: { getDb: () => db },
  });
  const slack = capabilities.owner_sent.find((entry) => entry.source === 'slack');
  assert.equal(slack.state, 'stale');
  assert.equal(slack.threshold_ms, 2 * DAY);
  assert.equal(capabilities.owner_sent.find((entry) => entry.source).source, 'slack');
  assert.equal(capabilities.owner_sent.length, 3);
  assert.equal(capabilities.owner_sent.find((entry) => entry.source === 'email').state, 'unknown');

  // No brain handle, a double that cannot answer, and a throwing one all report "not measured".
  assert.equal(getLiveCapabilities({ platform: 'linux' }).owner_sent, null);
  assert.equal(getLiveCapabilities({ platform: 'linux', brain: { getCheckpoint: () => null } }).owner_sent, null);
  assert.equal(getLiveCapabilities({
    platform: 'linux',
    brain: { getDb: () => { throw new Error('no brain in this test'); } },
  }).owner_sent, null);
});

// ── gmail remedy ───────────────────────────────────────────────────────────────────────
//
// Folded here from the former tests/gmail-remedy.test.js (test-file-count ceiling): `gmail.remedy`
// names exactly ONE owner action when live Gmail is off on this machine, and says how fresh Memda's
// email copy is. The module is pure over the pool-status JSON and the `owner_sent` email row; the
// async `attachGmailRemedy` helper owns the bounded pool fetch.
//
// Fixtures carry counts and machine states only — never an email, token or client secret.
describe('gmail remedy', () => {
  // One google group's `machines` array, self first (pool-credentials.js status() always puts this
  // machine's row first, with displayName ''). `shared` is the group's Share switch.
  function pool({ shared = false, machines = [], items = [] } = {}) {
    return {
      groups: [{ groupId: 'google', label: 'Google accounts', shared, items, machines }],
      machineOnly: [],
    };
  }

  function selfRow(state, ownAccounts) {
    return { instanceId: 'member-b', displayName: '', state, code: '', detail: '', ownAccounts };
  }

  function machineRow(displayName, state, ownAccounts, extra = {}) {
    return { instanceId: displayName.toLowerCase().replace(/\s+/g, '-'), displayName, state, code: '', detail: '', ownAccounts, ...extra };
  }

  // The gmail capability block as live-capabilities.js publishes it.
  function localGmail(connectionState = 'disabled') {
    return {
      available: false,
      connectionState,
      usableAccounts: 0,
      note: `Gmail connection is ${connectionState}. No usable Google Workspace mail account is available.`,
    };
  }

  const EMAIL_COPY = { source: 'email', memory_type: 'email_sent', newest_at: '2026-12-01T01:56:00.000Z', rows_sampled: 40 };

  // ── One case per code ──────────────────────────────────────────────────────────

  test('share_off: switch off, a holder exists → turn on Share, naming the holder', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: false,
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          machineRow('Holder Mac', 'own_account', { google: 2, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'share_off');
    assert.equal(r.owner_action, 'turn_on_google_share');
    assert.equal(r.holder, 'Holder Mac');
    // This holder row carries no group `items`, so the kind falls back to the count — still
    // address-free, and never the bare singular when the count is known to be more than one.
    assert.match(r.text, /Live Gmail isn't on this machine\. Holder Mac has 2 of your Google accounts\./);
    assert.match(r.text, /turn on Share for Google accounts on the Machines page/);
    assert.equal(r.fallback.source, 'memda-email-copy');
  });

  // ── The holder's account KINDS, never an address ──────────────────────────────────

  test('share_off: a holder with personal + work labels names both kinds and prints no address', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: false,
        items: [
          { itemKey: 'google', label: PERSONAL_PLACEHOLDER },
          { itemKey: 'google', label: 'owner@example.com' },
        ],
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          machineRow('Holder Mac', 'own_account', { google: 2, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'share_off');
    assert.equal(r.holder, 'Holder Mac');
    assert.match(r.text, /Holder Mac has your personal and work Google accounts\./);
    // An address must never appear in any remedy text.
    assert.doesNotMatch(r.text, /@/);
  });

  test('share_off: a holder with only a consumer-domain label names the personal account', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: false,
        items: [{ itemKey: 'google', label: PERSONAL_PLACEHOLDER }],
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          machineRow('Holder Mac', 'own_account', { google: 1, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'share_off');
    assert.match(r.text, /Holder Mac has your personal Google account\./);
    assert.doesNotMatch(r.text, /work Google account/);
    assert.doesNotMatch(r.text, /@/);
  });

  test('share_off: a holder with only a Workspace-domain label names the work account', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: false,
        items: [{ itemKey: 'google', label: 'owner@example.com' }],
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          machineRow('Holder Mac', 'own_account', { google: 1, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'share_off');
    assert.match(r.text, /Holder Mac has your work Google account\./);
    assert.doesNotMatch(r.text, /personal Google account/);
    assert.doesNotMatch(r.text, /@/);
  });

  test('share_off: labels belong to the holder only when exactly one machine is own_account (count fallback)', () => {
    // Two holders (Holder Mac + Other Mac): the group labels cannot be attributed, so the text falls
    // back to the count from the named holder, still address-free.
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: false,
        items: [{ itemKey: 'google', label: PERSONAL_PLACEHOLDER }],
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          machineRow('Holder Mac', 'own_account', { google: 2, googleReauth: 0 }),
          machineRow('Other Mac', 'own_account', { google: 1, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'share_off');
    assert.equal(r.holder, 'Holder Mac');
    assert.match(r.text, /Holder Mac has 2 of your Google accounts\./);
    assert.doesNotMatch(r.text, /@/);
  });

  test('holder_reauth: no own_account machine, a non-self machine needs reconnecting', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: false,
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          machineRow('Holder Mac', 'no_account', { google: 0, googleReauth: 1 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'holder_reauth');
    assert.equal(r.owner_action, 'reconnect_on_holder');
    assert.equal(r.holder, 'Holder Mac');
    assert.match(r.text, /Your Google account on Holder Mac needs reconnecting\./);
    assert.match(r.text, /Reconnect it in Setup on Holder Mac/);
  });

  test('share_refused: self state cant_use → the refusal code is in the text', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: true,
        machines: [
          { instanceId: 'member-b', displayName: '', state: 'cant_use', code: 'member_too_old', detail: '', ownAccounts: { google: 0, googleReauth: 0 } },
          machineRow('Holder Mac', 'own_account', { google: 2, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'share_refused');
    assert.equal(r.owner_action, 'see_machines_page');
    assert.equal(r.holder, null);
    assert.match(r.text, /was refused \(member_too_old\)/);
    assert.match(r.text, /Open the Machines page for details\./);
  });

  test('share_pending: switch on, self has not received the account yet', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: true,
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          machineRow('Holder Mac', 'own_account', { google: 2, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'share_pending');
    assert.equal(r.owner_action, 'none');
    assert.equal(r.holder, null);
    assert.match(r.text, /Google sharing is on; this machine has not received the account yet \(no_account\)\./);
  });

  test('no_account_anywhere: no machine holds an account', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: false,
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          machineRow('Holder Mac', 'no_account', { google: 0, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'no_account_anywhere');
    assert.equal(r.owner_action, 'connect_google');
    assert.equal(r.holder, null);
    assert.match(r.text, /No machine has a Google account\. Connect Google in Setup → Integrations on one machine, then turn on Share\./);
  });

  test('pool_unknown: a null pool keeps today\'s local note as the text', () => {
    const local = localGmail('disabled');
    const r = buildGmailRemedy({ local, pool: null, emailCopy: EMAIL_COPY });
    assert.equal(r.code, 'pool_unknown');
    assert.equal(r.owner_action, 'connect_google');
    assert.equal(r.holder, null);
    assert.match(r.text, /^Live Gmail isn't on this machine, and I couldn't read which machine has your Google account\. Open the Machines page, Google accounts: .* Until then /);
  });

  // ── The observed 12-01 member-b state ────────────────────────────────────────────────────

  test('the 12-01 member-b fixture (switch off, member-b 0, Holder Mac 2) → share_off naming Holder Mac', () => {
    const r = buildGmailRemedy({
      local: localGmail('disabled'),
      pool: pool({
        shared: false,
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          machineRow('Holder Mac', 'own_account', { google: 2, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'share_off');
    assert.equal(r.holder, 'Holder Mac');
    assert.match(r.text, /Machines page/);
  });

  // ── The bounded pool lookup ─────────────────────────────────────────────────────────────

  function capsFixture({ available = false, connectionState = 'disabled', ownerSent = null } = {}) {
    return {
      capabilities: { gmail: { available, connectionState, usableAccounts: 0, note: `Gmail connection is ${connectionState}. No usable Google Workspace mail account is available.` } },
      owner_sent: ownerSent,
    };
  }

  test('a fetchStatus that never resolves returns as pool_unknown once the fake deadline fires, no throw', async (t) => {
    // The 1500 ms pool deadline is a `setTimeout` inside readPoolStatus (runtime/gmail-remedy.js), so
    // a fake clock owns it: tick past the deadline and the race rejects deterministically, with no
    // wall-clock measurement and no real wait on a slow host.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const caps = capsFixture({ available: false });
    const pending = attachGmailRemedy(caps, { fetchStatus: () => new Promise(() => {}) });
    t.mock.timers.tick(1500);
    await pending;
    assert.equal(caps.capabilities.gmail.remedy.code, 'pool_unknown');
    assert.equal(caps.capabilities.gmail.note, caps.capabilities.gmail.remedy.text);
  });

  test('failure path: a fetchStatus that rejects is caught → pool_unknown, no throw', async () => {
    const caps = capsFixture({ available: false });
    await attachGmailRemedy(caps, { fetchStatus: () => Promise.reject(new Error('ECONNREFUSED')) });
    assert.equal(caps.capabilities.gmail.remedy.code, 'pool_unknown');
  });

  test('a pool with no google group is unreadable → pool_unknown', () => {
    const r = buildGmailRemedy({ local: localGmail(), pool: { groups: [{ groupId: 'ai_keys', machines: [] }] }, emailCopy: EMAIL_COPY });
    assert.equal(r.code, 'pool_unknown');
  });

  // ── The fallback freshness ──────────────────────────────────────────────────────────────

  test('fallback.newest_at equals the owner_sent email newest_at, and the text quotes it', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({ shared: false, machines: [selfRow('no_account', { google: 0, googleReauth: 0 })] }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.fallback.newest_at, EMAIL_COPY.newest_at);
    assert.match(r.text, /Until then I can search Memda's copy of your email \(newest message 2026-12-01T01:56:00\.000Z\)\.$/);
  });

  test('an unmeasured copy (emailCopy null) names the copy without a date; a null newest_at reads "no messages copied yet"', () => {
    const noCopy = buildGmailRemedy({
      local: localGmail(),
      pool: pool({ shared: false, machines: [selfRow('no_account', { google: 0, googleReauth: 0 })] }),
      emailCopy: null,
    });
    assert.equal(noCopy.fallback.newest_at, null);
    assert.match(noCopy.text, /Until then I can search Memda's copy of your email\.$/);
    const nullCopy = buildGmailRemedy({
      local: localGmail(),
      pool: pool({ shared: false, machines: [selfRow('no_account', { google: 0, googleReauth: 0 })] }),
      emailCopy: { source: 'email', newest_at: null },
    });
    assert.equal(nullCopy.fallback.newest_at, null);
    assert.match(nullCopy.text, /\(no messages copied yet\)\.$/);
  });

  // ── No remedy when Gmail is available ───────────────────────────────────────────────────

  test('available true → no remedy key and fetchStatus is never called', async () => {
    const caps = capsFixture({ available: true, connectionState: 'ok' });
    let called = 0;
    await attachGmailRemedy(caps, { fetchStatus: () => { called += 1; return Promise.resolve(null); } });
    assert.equal(called, 0);
    assert.equal(Object.prototype.hasOwnProperty.call(caps.capabilities.gmail, 'remedy'), false);
  });

  // ── Extra shapes (precedence + malformed input) ────────────────────────────────────────────────

  test('precedence: an own_account holder outranks a reauth machine (share_off, not holder_reauth)', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: false,
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          machineRow('Holder Mac', 'no_account', { google: 0, googleReauth: 1 }),
          machineRow('Other Mac', 'own_account', { google: 1, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'share_off');
    assert.equal(r.holder, 'Other Mac');
  });

  test('precedence: cant_use outranks share_pending even with the switch on', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: true,
        machines: [
          { instanceId: 'member-b', displayName: '', state: 'cant_use', code: 'decrypt_failed', detail: '', ownAccounts: { google: 0, googleReauth: 0 } },
          machineRow('Holder Mac', 'own_account', { google: 2, googleReauth: 0 }),
        ],
      }),
      emailCopy: EMAIL_COPY,
    });
    assert.equal(r.code, 'share_refused');
    assert.match(r.text, /decrypt_failed/);
  });

  test('malformed pool: null machines / non-array groups do not throw', () => {
    assert.equal(buildGmailRemedy({ local: localGmail(), pool: { groups: 'nope' }, emailCopy: null }).code, 'pool_unknown');
    assert.equal(buildGmailRemedy({ local: localGmail(), pool: { groups: [{ groupId: 'google', shared: false, machines: null }] }, emailCopy: null }).code, 'pool_unknown');
  });

  test('holder falls back to instanceId when a member carries no displayName', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({
        shared: false,
        machines: [
          selfRow('no_account', { google: 0, googleReauth: 0 }),
          { instanceId: 'holder-mac', displayName: '', state: 'own_account', code: '', detail: '', ownAccounts: { google: 1, googleReauth: 0 } },
        ],
      }),
      emailCopy: null,
    });
    assert.equal(r.code, 'share_off');
    assert.equal(r.holder, 'holder-mac');
  });
  test('holder_reauth on self: this machine holds the only account and it needs reconnecting', () => {
    const r = buildGmailRemedy({
      local: localGmail('error'),
      pool: pool({ shared: false, machines: [
        selfRow('no_account', { google: 0, googleReauth: 1 }),
        machineRow('Other Mac', 'no_account', { google: 0, googleReauth: 0 }),
      ] }),
      emailCopy: null,
    });
    assert.equal(r.code, 'holder_reauth');
    assert.equal(r.holder, 'this machine');
    assert.doesNotMatch(r.text, /No machine has a Google account/);
  });

  test('self holds a live account but local Gmail is unavailable: reconnect here, never "no machine"', () => {
    const r = buildGmailRemedy({
      local: localGmail('error'),
      pool: pool({ shared: false, machines: [selfRow('own_account', { google: 1, googleReauth: 0 })] }),
      emailCopy: null,
    });
    assert.equal(r.code, 'holder_reauth');
    assert.equal(r.holder, 'this machine');
  });

  test('needs google === 0: an unknown count with a reauth flag is not a dead holder', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({ shared: false, machines: [
        selfRow('no_account', { google: 0, googleReauth: 0 }),
        machineRow('Holder Mac', 'unknown', { google: null, googleReauth: 1 }),
      ] }),
      emailCopy: null,
    });
    assert.equal(r.code, 'pool_unknown');
  });

  test('switch on with an unknown (older) peer reads share_pending, not "no machine"', () => {
    const r = buildGmailRemedy({
      local: localGmail(),
      pool: pool({ shared: true, machines: [
        selfRow('no_account', { google: 0, googleReauth: 0 }),
        machineRow('Holder Mac', 'unknown', { google: null, googleReauth: null }),
      ] }),
      emailCopy: null,
    });
    assert.equal(r.code, 'share_pending');
  });
  test('self using_shared while local Gmail is still unavailable makes no "no machine" claim', () => {
    const r = buildGmailRemedy({
      local: localGmail('error'),
      pool: pool({ shared: true, machines: [
        selfRow('using_shared', { google: 0, googleReauth: 0 }),
        machineRow('Holder Mac', 'own_account', { google: 1, googleReauth: 0 }),
      ] }),
      emailCopy: null,
    });
    assert.equal(r.code, 'pool_unknown');
    assert.doesNotMatch(r.text, /No machine has a Google account/);
  });

  // ── The MCP-facing read tool names are REGISTERED MCP tools ──────────────────────────────

  test('gmail.readTools names only MCP-callable tools', () => {
    const caps = getLiveCapabilities({
      now: () => '2026-12-02T00:00:00.000Z',
      platform: 'linux',
      gwsSetup: { isGwsInstalled: () => false, getClientCredentials: () => null, getGwsProfiles: () => [], listAccounts: () => [] },
    });
    assert.deepEqual(caps.capabilities.gmail.readTools, ['memda_mail_search', 'memda_mail_read']);
    // Every advertised name is served on the MCP surface: an MCP caller can call exactly these.
    const served = new Set(MCP_TOOLS.map((tool) => tool.name));
    for (const name of caps.capabilities.gmail.readTools) assert.ok(served.has(name), `${name} is a registered MCP tool`);
    // The chat lane's own local tool names are untouched in googleWorkspace.readTools.
    assert.ok(caps.capabilities.googleWorkspace.readTools.includes('mail_search'));
  });

  // ── The capability report names a paused sync ────────────────────────────────

  function noGwsSetup() {
    return { isGwsInstalled: () => false, getClientCredentials: () => null, getGwsProfiles: () => [], listAccounts: () => [] };
  }

  test('a local paused system-gws-workspace populates gmail.sync and the remedy tail names it', async () => {
    // A brain handle that answers ONLY the local jobs read (getJob + listJobRuns); the report never
    // opens a handle of its own and reads no peer's state.
    const brain = {
      getJob: (id) => (id === 'system-gws-workspace'
        ? { id, enabled: 0, paused_reason: 'auto_disabled_exhausted', paused_at_ms: Date.parse('2026-11-21T00:00:00.000Z'), last_ok_at_ms: null }
        : null),
      listJobRuns: (id) => (id === 'system-gws-workspace' ? [{ error_class: 'readonly_db' }] : []),
    };
    const caps = getLiveCapabilities({
      now: () => '2026-12-02T00:00:00.000Z',
      platform: 'linux',
      brain,
      getConnection: () => ({ state: 'disabled' }),
      gwsSetup: noGwsSetup(),
    });
    const sync = caps.capabilities.gmail.sync;
    assert.equal(sync.job, 'system-gws-workspace');
    assert.equal(sync.machine, 'this machine');
    assert.equal(sync.enabled, 0);
    assert.equal(sync.paused_reason, 'auto_disabled_exhausted');
    assert.equal(sync.paused_at, '2026-11-21T00:00:00.000Z');
    assert.equal(sync.last_ok_at, null);
    assert.equal(sync.error_class, 'readonly_db');

    // The remedy tail becomes the paused-sync sentence (with the email copy instant and error class).
    caps.owner_sent = [{ source: 'email', newest_at: '2026-12-01T01:56:00.000Z' }];
    await attachGmailRemedy(caps, { fetchStatus: async () => pool({ shared: false, machines: [
      selfRow('no_account', { google: 0, googleReauth: 0 }),
      machineRow('Holder Mac', 'own_account', { google: 2, googleReauth: 0 }),
    ] }) });
    assert.equal(caps.capabilities.gmail.remedy.code, 'share_off');
    assert.match(
      caps.capabilities.gmail.note,
      / Memda's copy of your email stops at 2026-12-01T01:56:00\.000Z because Gmail sync on this machine is paused \(readonly_db\)\.$/,
    );
  });

  test('a healthy job (and no row at all) leaves the ordinary freshness tail in place', async () => {
    const healthyBrain = {
      getJob: (id) => (id === 'system-gws-workspace' ? { id, enabled: 1, paused_reason: null, paused_at_ms: null, last_ok_at_ms: Date.now() } : null),
      listJobRuns: () => [],
    };
    const caps = getLiveCapabilities({
      now: () => '2026-12-02T00:00:00.000Z',
      platform: 'linux',
      brain: healthyBrain,
      getConnection: () => ({ state: 'disabled' }),
      gwsSetup: noGwsSetup(),
    });
    assert.equal(caps.capabilities.gmail.sync.enabled, 1);
    caps.owner_sent = [{ source: 'email', newest_at: '2026-12-01T01:56:00.000Z' }];
    await attachGmailRemedy(caps, { fetchStatus: async () => pool({ shared: false, machines: [
      selfRow('no_account', { google: 0, googleReauth: 0 }),
      machineRow('Holder Mac', 'own_account', { google: 2, googleReauth: 0 }),
    ] }) });
    assert.doesNotMatch(caps.capabilities.gmail.note, /Gmail sync on this machine is paused/);
    assert.match(caps.capabilities.gmail.note, /Until then I can search Memda's copy of your email \(newest message 2026-12-01T01:56:00\.000Z\)\.$/);

    // No brain handle at all: gmail.sync is null and no sync sentence is produced.
    const noBrain = getLiveCapabilities({ now: () => '2026-12-02T00:00:00.000Z', platform: 'linux', gwsSetup: noGwsSetup() });
    assert.equal(noBrain.capabilities.gmail.sync, null);
  });
});
