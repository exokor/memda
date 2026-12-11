'use strict';

// Google Workspace credential files
// are written 0600 and their dirs 0700.
//
// Before this change setup.js wrote the account credentials (saveAccountCredentials), the
// active-profile credentials (switchAccount), the refresh/reauth rewrites
// (_writeCredentials) and the end-of-flow credentials (setupGws) with
// `fs.writeFileSync(path, JSON.stringify(creds, null, 2))` and no mode, so under umask 022 they
// were world-readable and a pre-existing 0644 file was never tightened. All four credential writes
// now go through the repo's one hardened writer (packages/agent/lib/oauth-token-file.js writeTokenFile0600:
// atomic O_EXCL 0600 temp + fsync + chmod + rename), and the credential dirs are created/tightened
// 0700 by the new ensurePrivateDir.
//
// Unit tier, hermetic: temp HOME + temp config dir, env set in before() and restored in after()
// (never at module top level), synthetic values only, no network. saveAccountCredentials /
// _writeCredentials are not exported, so the account and end-of-flow writers are driven through the exported setupGws
// caller with its opts fakes (runOAuthFlow / fetchAuthenticatedEmail / testApis) and a fake local
// gws binary; the switch and refresh paths go through the exported switchAccount / getCredentials.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { maskNonCode } = require('../../../tools/lib/lint-mask');
const { handleGwsApi, GWS_ACCOUNTS_PATH } = require('../http/gws-api');

const SKIP_WIN32 = process.platform === 'win32';
const SETUP_JS = path.join(__dirname, '..', 'skills', '_bundled', 'gws-workspace', 'setup.js');

const EMAIL = 'user@example.test';
const CLIENT_ID = 'synthetic-client-id.apps.googleusercontent.com';
const CLIENT_SECRET = 'synthetic-client-secret';
const TOKENS = {
  access_token: 'synthetic-access-token',
  refresh_token: 'synthetic-refresh-token',
  token_type: 'Bearer',
  scope: 'https://www.googleapis.com/auth/drive',
  expires_in: 3600,
};

let tmpHome;
let configDir;
let fakeGws;
let setup; // required lazily inside before(): HOME / USER_PROFILES_FILE are captured at module load
let savedEnv;

function modeOf(file) {
  return fs.statSync(file).mode & 0o777;
}

// POSIX mode bits are meaningless on win32 (NTFS has no 0600/0700); the platform seam decides there,
// so the mode assertions are skipped and the content assertions still run.
function assertFile0600(file, label) { if (!SKIP_WIN32) assert.equal(modeOf(file), 0o600, label); }
function assertDir0700(dir, label) { if (!SKIP_WIN32) assert.equal(modeOf(dir), 0o700, label); }

const accountsDir = () => path.join(configDir, 'accounts');
const accountFile = () => path.join(accountsDir(), `${EMAIL}.json`);
const credsFile = () => path.join(configDir, 'credentials.json');

// A profile object in the shape setup.js consumes: _profileAccountsDir / _profileCredentialsFile
// read only .configDir, so an explicit profile keeps a save path off getGwsProfiles() discovery.
const explicitProfile = () => ({ id: 'test-profile', label: 'Test Profile', configDir });

// setupGws() with every network / child-process seam faked: a local gws stub satisfies the
// isGwsInstalled / execFileSync --version probe, and the three opts callbacks satisfy OAuth, the
// email lookup and the API test. No network, no npm install.
function runSetupGws() {
  return setup.setupGws({
    runOAuthFlow: async () => TOKENS,
    fetchAuthenticatedEmail: async () => EMAIL,
    testApis: async () => [{ name: 'Gmail API', enabled: true }],
  });
}

before(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gws-cred-mode-'));
  configDir = path.join(tmpHome, 'gws-config');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  // A synthetic client_secret.json so getGwsProfiles() reports hasClientSecret for the env profile.
  fs.writeFileSync(path.join(configDir, 'client_secret.json'), JSON.stringify({
    installed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, project_id: 'synthetic-project' },
  }), { mode: 0o600 });
  // A local stub for the gws CLI: isGwsInstalled() execs `<binary> --version`; a non-'gws' binary
  // also makes installGws() a no-op, so setupGws never reaches npm.
  const binDir = path.join(tmpHome, 'stub-bin');
  fs.mkdirSync(binDir, { recursive: true });
  fakeGws = path.join(binDir, 'gws-stub');
  fs.writeFileSync(fakeGws, '#!/bin/sh\necho "gws 0.0.0-stub"\n');
  fs.chmodSync(fakeGws, 0o755);

  savedEnv = {
    HOME: process.env.HOME,
    MEMDA_GWS_PROFILES: process.env.MEMDA_GWS_PROFILES,
    MEMDA_GWS_PROFILES_FILE: process.env.MEMDA_GWS_PROFILES_FILE,
  };
  process.env.HOME = tmpHome;
  process.env.MEMDA_GWS_PROFILES_FILE = path.join(tmpHome, '.memda', 'gws-profiles.json');
  process.env.MEMDA_GWS_PROFILES = JSON.stringify([{ label: 'Test Profile', configDir, binary: fakeGws }]);

  // Require AFTER the temp HOME / profile env is in place: setup.js captures HOME and
  // USER_PROFILES_FILE at module load, so an earlier require would read the real HOME.
  setup = require('../skills/_bundled/gws-workspace/setup.js');
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('GWS credential files are 0600 (dir 0700)', () => {
  it('setupGws writes account + profile credentials 0600 in 0700 dirs', async () => {
    const result = await runSetupGws();

    assert.equal(result.success, true, 'the faked flow completed');
    assert.equal(result.email, EMAIL);

    assert.equal(fs.existsSync(accountFile()), true, 'the account file was written');
    assertFile0600(accountFile(), 'account file is 0600');
    assertDir0700(accountsDir(), 'accounts dir is 0700');

    assert.equal(fs.existsSync(credsFile()), true, 'the active-profile credentials were written');
    assertFile0600(credsFile(), 'credentials file is 0600');
    assertDir0700(configDir, 'config dir is 0700');

    // Byte-identical to JSON.stringify(creds, null, 2) — the file reparses to itself at 2-space indent.
    for (const file of [accountFile(), credsFile()]) {
      const raw = fs.readFileSync(file, 'utf8');
      assert.equal(raw, JSON.stringify(JSON.parse(raw), null, 2));
      assert.equal(JSON.parse(raw).access_token, TOKENS.access_token);
    }
  });

  it('setupGws tightens a pre-existing 0644 file and 0755 dir', async () => {
    fs.mkdirSync(accountsDir(), { recursive: true });
    fs.writeFileSync(accountFile(), JSON.stringify({ stale: true }));
    fs.chmodSync(accountFile(), 0o644);
    fs.chmodSync(accountsDir(), 0o755);
    fs.writeFileSync(credsFile(), JSON.stringify({ stale: true }));
    fs.chmodSync(credsFile(), 0o644);
    fs.chmodSync(configDir, 0o755);
    if (!SKIP_WIN32) {
      assert.equal(modeOf(accountFile()), 0o644, 'fixture really is world-readable');
      assert.equal(modeOf(accountsDir()), 0o755, 'fixture dir really is group/other-traversable');
    }

    await runSetupGws();

    assertFile0600(accountFile(), 'legacy 0644 account file repaired to 0600');
    assertDir0700(accountsDir(), 'legacy 0755 accounts dir tightened to 0700');
    assertFile0600(credsFile(), 'legacy 0644 credentials file repaired to 0600');
    assertDir0700(configDir, 'legacy 0755 config dir tightened to 0700');
  });

  it('switchAccount writes the active-profile credentials 0600 and tightens a 0755 config dir', async () => {
    await runSetupGws(); // seed the account file that switchAccount looks up
    fs.chmodSync(configDir, 0o755);

    const switched = setup.switchAccount(EMAIL);

    assert.equal(fs.existsSync(credsFile()), true, 'the credentials file was written');
    assertFile0600(credsFile(), 'credentials file is 0600');
    assertDir0700(configDir, 'config dir tightened to 0700');
    assert.equal(fs.readFileSync(credsFile(), 'utf8'), JSON.stringify(switched, null, 2));
  });

  it('getCredentials refresh rewrites through the hardened writer (_writeCredentials)', async () => {
    fs.mkdirSync(accountsDir(), { recursive: true });
    // An expired credential on disk at 0644 in a 0755 dir — the refresh path must repair both.
    // expires_at must be present AND in the past (it is a truthy timestamps test, so 0 is skipped).
    const expired = {
      type: 'authorized_user',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      access_token: 'synthetic-stale-token',
      refresh_token: 'synthetic-refresh-token',
      token_type: 'Bearer',
      scope: TOKENS.scope,
      expires_at: 1,
      _account: EMAIL,
    };
    fs.writeFileSync(accountFile(), JSON.stringify(expired, null, 2));
    fs.chmodSync(accountFile(), 0o644);
    fs.chmodSync(accountsDir(), 0o755);
    // The active-profile credentials file makes isActiveAccount() true, so _writeCredentials
    // rewrites BOTH the account file and credentials.json.
    fs.writeFileSync(credsFile(), JSON.stringify(expired, null, 2));
    fs.chmodSync(credsFile(), 0o644);

    const refreshed = await setup.getCredentials(EMAIL, {
      refreshAccessToken: async () => ({ access_token: 'synthetic-refreshed-token', expires_in: 3600 }),
    });

    assert.equal(refreshed.access_token, 'synthetic-refreshed-token', 'the refresh was applied');
    assertFile0600(accountFile(), 'account file rewritten 0600');
    assertDir0700(accountsDir(), 'accounts dir tightened 0700');
    assertFile0600(credsFile(), 'active credentials file rewritten 0600');
    assert.equal(fs.readFileSync(accountFile(), 'utf8'), JSON.stringify(refreshed, null, 2));
  });

  it('setup.js has no bare credential fs.writeFileSync left (source scan)', () => {
    const source = fs.readFileSync(SETUP_JS, 'utf8');
    const masked = maskNonCode(source, { maskComments: true, maskStrings: true, maskRegex: true, maskTemplateRaw: true });

    const offenders = [];
    const callRe = /fs\.writeFileSync\s*\(/g;
    let m;
    while ((m = callRe.exec(masked))) {
      const args = extractBalancedArgs(masked, m.index + m[0].length - 1);
      if (/JSON\.stringify\(\s*(?:creds|found\.creds)\b/.test(args)) offenders.push(source.slice(m.index, m.index + 120).split('\n')[0]);
    }
    assert.deepEqual(offenders, [], 'no fs.writeFileSync whose argument serializes creds/found.creds remains');

    // Positive pin: the four credential writes now route through the one hardened writer.
    const uses = (masked.match(/writeTokenFile0600\s*\(/g) || []).length;
    assert.ok(uses >= 4, `expected >=4 writeTokenFile0600(...) calls in setup.js, found ${uses}`);

    // The four old shapes, verbatim, are gone from comment-stripped source.
    for (const oldShape of [
      'fs.writeFileSync(_accountFile(email, targetProfile), JSON.stringify(creds, null, 2))',
      'fs.writeFileSync(_profileCredentialsFile(found.profile), JSON.stringify(found.creds, null, 2))',
      'fs.writeFileSync(savePath, JSON.stringify(creds, null, 2))',
      'fs.writeFileSync(_profileCredentialsFile(finalProfile), JSON.stringify(creds, null, 2))',
    ]) {
      assert.equal(masked.includes(oldShape), false, `old credential write shape still present: ${oldShape}`);
    }
  });
});

// ── source-scan helpers ───────────────────────────────────────────────

// Text between the '(' at openParen and its matching ')' (exclusive), over already-masked source.
function extractBalancedArgs(masked, openParen) {
  let depth = 0;
  for (let i = openParen; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return masked.slice(openParen + 1, i);
    }
  }
  return masked.slice(openParen + 1);
}

// ────────── Pool-import provenance ──────────
//
// Folded here from the former tests/gws-accounts-provenance.test.js (test-file-count ceiling): an
// account file written by a pool import carries the NON-SECRET marker `provenance: 'pool'`
// (packages/agent/http/pool-credentials-api.js `_googleImport`), and `GET /api/memda/gws/accounts` echoes it
// per account. That echo is what lets CTM's own-account counter (lib/pool-credential-adapters.js)
// exclude a shared copy, so a machine using a shared credential never reports `own_account`.
//
// Unit tier, hermetic: a temp HOME + temp profile config dir, env set in this describe's own before()
// and restored in its after() (never at module top level), synthetic values only, `?summary=1` so the
// per-account API health probe (real network) is never reached, and every other seam faked. The env
// handling is scoped to this describe so it cannot leak into the credential-file-mode suite above.
describe('the gws accounts route echoes a pool import provenance', () => {
  const OWN_EMAIL = 'own@example.test';
  const POOL_EMAIL = 'shared@example.test';
  const OWN_REFRESH = 'synthetic-own-refresh-token';
  const POOL_REFRESH = 'synthetic-pool-refresh-token';

  let tmpHome;
  let configDir;
  let savedEnv;

  function makeReq(method) {
    const r = new Readable({ read() {} });
    r.method = method;
    process.nextTick(() => r.push(null));
    return r;
  }

  function makeRes() {
    const res = {
      statusCode: null,
      headers: {},
      body: '',
      ended: false,
      setHeader(k, v) { res.headers[k] = v; },
      writeHead(status, headers) { res.statusCode = status; Object.assign(res.headers, headers || {}); },
      end(chunk) { res.body = chunk || ''; res.ended = true; },
    };
    res.done = new Promise((resolve) => {
      const origEnd = res.end;
      res.end = (chunk) => { origEnd(chunk); resolve(); };
    });
    res.json = () => JSON.parse(res.body || '{}');
    return res;
  }

  // One account file in the shape setup.js reads (`configDir/accounts/<email>.json`).
  function writeAccount(email, refreshToken, extra = {}) {
    const dir = path.join(configDir, 'accounts');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `${email}.json`), JSON.stringify({
      type: 'authorized_user',
      client_id: 'synthetic-client-id.apps.googleusercontent.com',
      client_secret: 'synthetic-client-secret',
      access_token: 'synthetic-access-token',
      refresh_token: refreshToken,
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/gmail.readonly',
      // Future expiry → getCredentials() never reaches the refresh path (no network).
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      _account: email,
      ...extra,
    }), { mode: 0o600 });
  }

  async function fetchAccounts() {
    const url = new URL(`http://localhost${GWS_ACCOUNTS_PATH}?summary=1`);
    const res = makeRes();
    const handled = handleGwsApi(makeReq('GET'), res, url, {
      apiRead: async () => ({}),
      authFlows: {},
      brain: { getDb() { return { prepare() { return { get() { return { c: 0 }; } }; } }; } },
      completeGoogleAuthFlow: () => {},
      errorSink: { report() {} },
      execFileAsync: async () => ({ stdout: 'gws 0.0.0-stub\n' }),
      GOOGLE_OAUTH_FLOW_TTL_MS: 0,
      imessageCapabilitiesOverride: { dbPresent: false, fullDiskAccess: false, lastIngestAt: null, maxRowid: null, note: 'n/a' },
      saveGwsProfileRequest: () => {},
      setupReturnUrl: () => '',
    });
    assert.equal(handled, true, `GET ${GWS_ACCOUNTS_PATH} must be handled`);
    await res.done;
    assert.equal(res.statusCode, 200, `expected 200, got ${res.statusCode}: ${res.body}`);
    return res;
  }

  before(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gws-provenance-'));
    configDir = path.join(tmpHome, 'gws-config');
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(configDir, 'client_secret.json'), JSON.stringify({
      installed: { client_id: 'synthetic-client-id.apps.googleusercontent.com', client_secret: 'synthetic-client-secret' },
    }), { mode: 0o600 });

    savedEnv = {
      HOME: process.env.HOME,
      MEMDA_GWS_PROFILES: process.env.MEMDA_GWS_PROFILES,
      MEMDA_GWS_PROFILES_FILE: process.env.MEMDA_GWS_PROFILES_FILE,
    };
    process.env.HOME = tmpHome;
    process.env.MEMDA_GWS_PROFILES_FILE = path.join(tmpHome, '.memda', 'gws-profiles.json');
    process.env.MEMDA_GWS_PROFILES = JSON.stringify([{ label: 'Test Profile', configDir }]);

    // setup.js captures HOME at module load, so the profile env goes in first.
    writeAccount(OWN_EMAIL, OWN_REFRESH);
    writeAccount(POOL_EMAIL, POOL_REFRESH, { provenance: 'pool' });
  });

  after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('lists a pool-imported account with provenance "pool" and an own account with null', async () => {
    const res = await fetchAccounts();
    const data = res.json();
    const byEmail = new Map((data.accounts || []).map((a) => [a.email, a]));

    const own = byEmail.get(OWN_EMAIL);
    const pooled = byEmail.get(POOL_EMAIL);
    assert.ok(own, `expected ${OWN_EMAIL} in ${JSON.stringify(data.accounts)}`);
    assert.ok(pooled, `expected ${POOL_EMAIL} in ${JSON.stringify(data.accounts)}`);

    assert.equal(pooled.provenance, 'pool', 'a file written by a pool import is marked');
    assert.equal(own.provenance, null, 'an account this machine connected itself is not marked');

    // Both files carry a usable token, so the route's own tokenValid/reauthRequired facts still hold.
    assert.equal(pooled.tokenValid, true);
    assert.equal(pooled.reauthRequired, false);
    assert.equal(own.tokenValid, true);
  });

  it('never echoes a token or client secret in the body', async () => {
    const res = await fetchAccounts();
    assert.equal(res.body.includes(OWN_REFRESH), false, 'no own refresh token in the body');
    assert.equal(res.body.includes(POOL_REFRESH), false, 'no pool refresh token in the body');
    assert.equal(res.body.includes('synthetic-access-token'), false, 'no access token in the body');
    assert.equal(res.body.includes('synthetic-client-secret'), false, 'no client secret in the body');
  });

  it('a file with an unrelated provenance value reads null (only the pool word is a marker)', async () => {
    // The failure path of the reader: a hand-edited / future value must not become a marker the CTM
    // counter would honour. Rewrite the pool file with a bogus value and re-read.
    const file = path.join(configDir, 'accounts', `${POOL_EMAIL}.json`);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...raw, provenance: 'hand-edited' }), { mode: 0o600 });
    try {
      const data = (await fetchAccounts()).json();
      const pooled = (data.accounts || []).find((a) => a.email === POOL_EMAIL);
      assert.ok(pooled, 'the account is still listed');
      assert.equal(pooled.provenance, null, 'only the literal pool marker is echoed');
    } finally {
      fs.writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
    }
  });
});
