'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The canary meta-test.
//
//   A secret leaves a migrate run only through a DECLARED carrier. Plant a distinct, obviously
//   synthetic canary in every secret class a legacy home holds -- the provider-key FILE, a credential
//   SEALED into a `model_providers` row, a `.env` secret, a `.env` PROCESS-OWNED key, the Slack OAuth
//   token file, a per-server MCP token file, and a Codex `auth.json` / `config.toml` the migrator MUST
//   refuse -- then REHEARSE and APPLY the home into temp targets and walk EVERY regular file under the
//   target HOME, the run/staging dir and the receipt/journal/manifests (raw bytes, `.db` files included)
//   plus the captured run output.
//
//   * no canary appears outside the explicit DECLARED_CARRIERS list below, nor in any
//          receipt/journal/manifest/log/stdout. The process-owned `.env` key's canary appears NOWHERE in
//          the target (it is dropped).
//   * every declared carrier is mode 0600 under a 0700 dir; the Codex `auth.json`/`config.toml`
//          canaries appear NOWHERE in the target (codex-home.js refuses the two files outright).
//   * hermetic -- synthetic temp homes only, no network, no real data dir, no `~/.memda`, no port.
//          The whole run is driven through the migrator's own seams (`homedir`, `serviceEnvDiscovery`
//          OFF) so this process reads neither this machine's HOME nor its service definition.
//
// WHY A CANARY TEST AND NOT A SCANNER: the migrator's real risk is
// copying a KNOWN value to an undeclared place, which a pattern scanner cannot see. Planted values can
// be searched for anywhere, so a new output file is covered automatically and the test fails closed.
//
// The brand pair is the EXPORT pair (CURRENT renamed, exactly as the export produces it), the same
// one `tests/migrate-provider-keys.test.js` drives the re-seal with: in tools the pair is the IDENTITY,
// so `planAgentTokens` reports the client token files `current` and copies nothing -- the token carriers
// would never be exercised. The export pair makes the legacy name (`memda-slack-token.json`) and the
// current name (`memda-slack-token.json`) two different files, so the copy is observable.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const { sealLabel, sealValue, providerKeyPath } = require('../lib/migrate/provider-keys');
const { tmpDir } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMN_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8');
const FILE_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8');

// ---- the EXPORT brand pair, exactly as tests/migrate-provider-keys.test.js builds it -----------------

const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const exportSpelling = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const EXPORT_CURRENT = {
  ...CURRENT,
  stateDirId: exportSpelling(CURRENT.stateDirId),
  spellings: EXPORT_SPELLINGS,
  brainDbFile: exportSpelling(CURRENT.brainDbFile),
  brainIdentityFile: exportSpelling(CURRENT.brainIdentityFile),
};
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };
const CURRENT_BRAIN = EXPORT_CURRENT.brainDbFile;

// The committed manifests as the export leaves them: the TEXT renamed through the same spelling map,
// because index.js consumes the manifest exactly as read.
function exportManifests() {
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(LEGACY.spellings.map(escapeRe).join('|'), 'g');
  const map = new Map(LEGACY.spellings.map((s, i) => [s, EXPORT_SPELLINGS[i]]));
  return {
    columns: JSON.parse(COLUMN_TEXT.replace(re, (m) => map.get(m))),
    files: JSON.parse(FILE_TEXT.replace(re, (m) => map.get(m))),
  };
}
const MANIFESTS = exportManifests();
const PROVIDER_COLUMNS = Object.keys(MANIFESTS.columns.dbs[CURRENT_BRAIN].tables.model_providers);

// The committed manifests, as tools ships them (the identity pair). The `--rehearse` verb runs its
// inner apply with brand.js's OWN pair and does NOT forward an injected `brand` (rehearse.js's
// `ctx.apply({...})` has no `brand` field), so the rehearsal is driven with the tree's own pair and the
// committed manifests -- consistent, and the token carriers (which need a non-identity pair to copy) are
// covered by the `--apply` run above instead.
const COMMITTED = { columns: JSON.parse(COLUMN_TEXT), files: JSON.parse(FILE_TEXT) };

// ---- the canaries -----------------------------------------------------------------------------------
//
// Every canary is a unique, obviously synthetic string that does NOT match a real provider pattern
// (no `sk-`/`ghp_`/`GOCSPX-`/`ya29.`/`xoxb-` prefix, no high-entropy blob the repo's privacy hook reads
// as a credential). The provider key is EXACTLY 32 bytes because the product's key reader accepts raw
// 32-byte keys, and its content is the canary so a raw-bytes search finds it where it belongs.
const CANARY = Object.freeze({
  providerKey: 'canaryProviderKey32Bytes00000001', // 32 bytes; the provider AES key file's content
  sealedCredential: 'canary-sealed-provider-credential-0001', // sealed into the row -> must appear NOWHERE in plaintext
  envSecret: 'canary-env-adopted-secret-value-0001', // adopted into the target .env (carrier)
  envProcessOwned: 'canary-env-process-owned-must-drop-0001', // CTM_PORT -> dropped, must appear NOWHERE
  slackToken: 'canary-slack-oauth-token-value-0001', // copied to the current-brand token file (carrier)
  mcpToken: 'canary-mcp-server-token-value-0001', // copied to the current-brand mcp-tokens dir (carrier)
  codexAuth: 'canary-codex-auth-json-value-0001', // never carried -> must appear NOWHERE
  codexConfig: 'canary-codex-config-toml-value-0001', // never carried -> must appear NOWHERE
});

// The canaries that must appear in NO file at all (not even a declared carrier): the sealed credential
// because it is stored ENCRYPTED, the process-owned env value because the run DROPS it, and the two
// Codex files because the migrator refuses them by name.
const NOWHERE_CANARIES = Object.freeze(['sealedCredential', 'envProcessOwned', 'codexAuth', 'codexConfig']);

// ---- the declared carriers -------------------------------------------------------
//
// Each entry: a POSIX-path pattern, a one-line reason, and the file:line of the ONE writer that is
// allowed to put a secret there. Every other file the run writes must hold no planted value.
const DECLARED_CARRIERS = Object.freeze([
  Object.freeze({
    name: 'provider-key-file',
    re: /(^|\/)data\/keys\/provider\.key$/,
    reason: 'the provider AES key file carried beside the target brain (dir 0700, file 0600)',
    writer: 'lib/migrate/provider-keys.js:305-330 carryKeyFile',
  }),
  Object.freeze({
    name: 'target-dotenv',
    re: /(^|\/)data\/\.env$/,
    reason: 'the migrated/adopted target environment file, 0600',
    writer: 'lib/migrate/files.js:1042 transformDotenv + env-adoption.js:199 applyEnvAdoption',
  }),
  Object.freeze({
    name: 'client-slack-token',
    re: /(^|\/)\.claude\/[^/]+-slack-token\.json$/,
    reason: 'the Slack OAuth token file: the legacy-named source the migrator copies FROM and the '
      + 'current-named copy it writes BESIDE it (never moves), 0600',
    writer: 'lib/migrate/integrations.js:427-455,462 applyAgentTokens/copyTokenFile',
  }),
  Object.freeze({
    name: 'client-mcp-token',
    re: /(^|\/)\.claude\/[^/]+-mcp-tokens\/[^/]+\.json$/,
    reason: 'the per-server MCP token files, legacy-named source and current-named copy, 0600',
    writer: 'lib/migrate/integrations.js:443-451,462 applyAgentTokens/copyTokenFile',
  }),
  Object.freeze({
    name: 'collision-archive',
    re: /(^|\/)legacy-archive\/collisions\/.*\.jsonl$/,
    reason: 'rows a unique-key collision (or the target build\'s own first-boot dedupe) set aside, with '
      + 'every column\'s ORIGINAL value, 0600 in a 0700 dir -- a declared carrier',
    writer: 'lib/migrate/collision-archive.js:52 writeArchive / :81 writePointers',
  }),
]);

const carrierFor = (posixPath) => DECLARED_CARRIERS.find((carrier) => carrier.re.test(posixPath)) || null;

// ---- the fixture ------------------------------------------------------------------------------------

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  fs.chmodSync(file, mode);
  return file;
};

// Build a synthetic legacy home with a planted canary in every secret class, plus the client HOME the
// integrations step reads (`<toHome>/.claude`). A FLAT layout: brain + `keys/provider.key` under
// `<srcRoot>/data`. Nothing here is real: no real host, person, session id or machine name appears.
function buildCanaryHome(t) {
  const base = tmpDir(t, 'migrate-canary-');
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'owner');
  const toHome = path.join(base, 'machine');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });

  // The brain, with the sealed provider credential row (the canary is the PLAINTEXT; it must never
  // appear in plaintext anywhere, the .db's raw bytes included).
  const brainPath = path.join(dataDir, LEGACY.brainDbFile);
  const brain = new DatabaseSync(brainPath);
  try {
    brain.exec(`CREATE TABLE model_providers (${PROVIDER_COLUMNS.map((name) => (name === 'id' ? 'id TEXT PRIMARY KEY' : `"${name}" TEXT`)).join(', ')})`);
    const insert = brain.prepare(`INSERT INTO model_providers (${PROVIDER_COLUMNS.map((c) => `"${c}"`).join(',')}) VALUES (${PROVIDER_COLUMNS.map(() => '?').join(',')})`);
    const values = Object.fromEntries(PROVIDER_COLUMNS.map((name) => [name, null]));
    Object.assign(values, {
      id: 'p1',
      name: 'provider-p1',
      type: 'anthropic',
      api_key_encrypted: sealValue(sealLabel(BRAND, 'legacy'), CANARY.sealedCredential, Buffer.from(CANARY.providerKey, 'utf8')),
    });
    insert.run(...PROVIDER_COLUMNS.map((name) => values[name]));
  } finally {
    brain.close();
  }

  // The provider KEY file (32 raw bytes, the canary): a declared carrier.
  write(providerKeyPath(dataDir), CANARY.providerKey, 0o600);
  fs.chmodSync(path.dirname(providerKeyPath(dataDir)), 0o700);

  // The legacy .env: one normal secret (adopted -> a declared carrier) and one process-owned key
  // (CTM_PORT -> dropped, must appear nowhere).
  write(path.join(dataDir, '.env'),
    `CANARY_ENV_ADOPTED_SECRET=${CANARY.envSecret}\nCTM_PORT=${CANARY.envProcessOwned}\n`);

  // The Codex home: the two files the migrator MUST refuse (codex-home.js SECRET_FILE_NAMES). Their
  // canaries must appear nowhere in the target.
  write(path.join(dataDir, 'codex', 'auth.json'), `${JSON.stringify({ OPENAI_API_KEY: CANARY.codexAuth }, null, 2)}\n`, 0o600);
  write(path.join(dataDir, 'codex', 'config.toml'), `[mcp_servers.example]\napi_key = "${CANARY.codexConfig}"\n`, 0o600);

  // The client HOME the integrations step reads: the legacy-named Slack token and a per-server MCP
  // token file (the migrator copies each to its current-brand name BESIDE it).
  fs.mkdirSync(path.join(toHome, '.claude'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(toHome, '.claude'), 0o700);
  write(path.join(toHome, '.claude', LEGACY.slackTokenFileName), `${JSON.stringify({ access_token: CANARY.slackToken }, null, 2)}\n`, 0o600);
  write(path.join(toHome, '.claude', LEGACY.mcpTokensDirName, 'server-one.json'), `${JSON.stringify({ token: CANARY.mcpToken }, null, 2)}\n`, 0o600);
  fs.chmodSync(path.join(toHome, '.claude', LEGACY.mcpTokensDirName), 0o700);

  return {
    base,
    fromHome,
    toHome,
    sourceRoot,
    dataDir,
    toDataDir: path.join(toHome, CURRENT.homeDirName, 'data'),
    legacySlack: path.join(toHome, '.claude', LEGACY.slackTokenFileName),
    currentSlack: path.join(toHome, '.claude', exportSpelling(LEGACY.slackTokenFileName)),
    legacyMcpDir: path.join(toHome, '.claude', LEGACY.mcpTokensDirName),
    currentMcp: path.join(toHome, '.claude', exportSpelling(LEGACY.mcpTokensDirName), 'server-one.json'),
  };
}

// ---- the walker -------------------------------------------------------------------------------------

function walkFiles(root, out = []) {
  let names;
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out; // expected: an absent root has no files
  }
  for (const entry of names) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(root, entry.name);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) walkFiles(full, out);
    else if (stat.isFile()) out.push(full);
  }
  return out;
}

// Every canary occurrence in the bytes of every file under `roots`, with the carrier (or null) its path
// matches. Reading a `.db` as raw bytes is deliberate: a sealed credential must not be in plaintext in
// any database file either.
function scanCanaries({ roots, canaries = CANARY }) {
  const hits = [];
  for (const root of roots) {
    for (const file of walkFiles(root)) {
      const bytes = fs.readFileSync(file);
      for (const [name, value] of Object.entries(canaries)) {
        if (bytes.includes(Buffer.from(value))) {
          hits.push({ name, file, carrier: carrierFor(file.split(path.sep).join('/')) });
        }
      }
    }
  }
  return hits;
}

const assertOnlyCarriers = (hits, label) => {
  const outside = hits.filter((hit) => !hit.carrier);
  assert.deepEqual(outside.map((hit) => `${hit.name} @ ${hit.file}`), [], `${label}: canary outside a declared carrier`);
};

// ---- the two runs -----------------------------------------------------------------------------------

const runOptions = (f, extra) => ({
  from: f.sourceRoot,
  home: f.toHome,
  homedir: f.fromHome,
  platform: 'linux',
  serviceEnvDiscovery: false, // never read this machine's own unit/plist (hermetic)
  brand: BRAND,
  manifests: MANIFESTS,
  ...extra,
});

// The apply path: the journaled, sandboxed `--apply` that runs every step, integrations included. The
// staging root it makes is `<--home>/.migrate-stage-<pid>` (run-staging.js), removed on every verdict.
async function applyRun(f, log = []) {
  return runMigrate(runOptions(f, { verb: 'apply', sandbox: true, log: (line) => log.push(line) }));
}

// ---- the tests --------------------------------------------------------------------------------------

test('an applied migration leaks no canary outside the declared carriers', async (t) => {
  const f = buildCanaryHome(t);
  const log = [];
  const result = await applyRun(f, log);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.ok, true, result.refusals.join('\n'));
  assert.equal(result.verify.ok, true, 'the migrated databases verify');

  // Every output the run writes is covered: the target HOME (`.memda` + the client `.claude`), and any
  // staging dir the run made under `--home` (empty after the run; swept by the run's own finally).
  const hits = scanCanaries({ roots: [f.toHome] });
  assertOnlyCarriers(hits, 'apply');

  // The canaries that must appear NOWHERE do not.
  for (const name of NOWHERE_CANARIES) {
    assert.deepEqual(hits.filter((hit) => hit.name === name).map((hit) => hit.file), [], `${name} must appear nowhere in the target`);
  }

  // The four carriers are the only places their canaries are, and each really is there (so the
  // carrier list is exercised, not vacuous).
  const filesFor = (name) => hits.filter((hit) => hit.name === name).map((hit) => hit.file).sort();
  assert.deepEqual(filesFor('providerKey'), [path.join(f.toDataDir, 'keys', 'provider.key')], 'the provider key canary is only in the carried key file');
  assert.deepEqual(filesFor('envSecret'), [path.join(f.toDataDir, '.env')], 'the adopted env canary is only in the target .env');
  // The Slack/MCP canaries are in BOTH the legacy-named source file and the current-named copy.
  assert.deepEqual(filesFor('slackToken'), [f.currentSlack, f.legacySlack].sort(), 'the slack canary is in the legacy source and the current copy');
  assert.deepEqual(filesFor('mcpToken'), [f.currentMcp, path.join(f.legacyMcpDir, 'server-one.json')].sort(), 'the mcp canary is in the legacy source and the current copy');

  // ... and the copies really were made under the current brand name.
  assert.equal(fs.existsSync(f.currentSlack), true, 'the slack token was copied to the current-brand name');
  assert.equal(fs.existsSync(f.currentMcp), true, 'the mcp token was copied to the current-brand name');

  // No canary in the captured run output (the migrator logs through `log`).
  const text = log.join('\n');
  for (const [name, value] of Object.entries(CANARY)) assert.equal(text.includes(value), false, `${name} must not appear in the run output`);

  // No canary in the machine-readable outputs the run returned (receipt/journal/manifests).
  const reported = JSON.stringify(result);
  for (const [name, value] of Object.entries(CANARY)) assert.equal(reported.includes(value), false, `${name} must not appear in the run report`);

  // The run's own evidence files exist and live under the walked target root (so the walk above really
  // covered them): the receipt, the journal and the files manifest.
  const targetRoot = path.join(f.toHome, CURRENT.homeDirName);
  for (const rel of ['migrated-from.json', path.join('migrate', 'journal.json'), path.join('migrate', 'files-manifest.json')]) {
    const file = path.join(targetRoot, rel);
    assert.equal(fs.existsSync(file), true, `${rel} was written`);
    const text = fs.readFileSync(file, 'utf8');
    for (const value of Object.values(CANARY)) assert.equal(text.includes(value), false, `${rel} must carry no canary`);
  }

  // Every carrier that exists is 0600 in a 0700 dir (POSIX only).
  if (process.platform !== 'win32') {
    for (const carrier of DECLARED_CARRIERS) {
      const files = walkFiles(f.toHome).filter((file) => carrierFor(file.split(path.sep).join('/')) === carrier);
      for (const file of files) {
        assert.equal(fs.statSync(file).mode & 0o777, 0o600, `${carrier.name}: ${file} must be 0600`);
        assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, `${carrier.name}: ${path.dirname(file)} must be 0700`);
      }
    }
    // The four carriers this fixture produces all exist.
    for (const file of [path.join(f.toDataDir, 'keys', 'provider.key'), path.join(f.toDataDir, '.env'), f.currentSlack, f.currentMcp]) {
      assert.equal(fs.existsSync(file), true, `the carrier ${file} was written`);
    }
    assert.equal(fs.statSync(path.join(f.toDataDir, 'keys')).mode & 0o777, 0o700);
  }

  // The apply path never stages in the SYSTEM temp dir -- the run's own private copies live under
  // `--home` (`<--home>/.migrate-stage-<pid>`), never as a sibling of it. And the run removes its own
  // staging directory on every verdict.
  assert.deepEqual(
    fs.readdirSync(os.tmpdir()).filter((name) => /^\.migrate-stage-\d+$/.test(name)),
    [],
    'the run must not create a staging dir under os.tmpdir()',
  );
  assert.deepEqual(
    fs.readdirSync(f.toHome).filter((name) => /^\.migrate-stage-\d+$/.test(name)),
    [],
    'the run removes its own staging dir under --home',
  );
});

test('the rehearsal (copy + apply + verify) leaks no canary into its scratch tree or receipt', async (t) => {
  const f = buildCanaryHome(t);
  const log = [];
  const scratch = path.join(f.base, 'scratch');
  const result = await runMigrate({
    from: f.sourceRoot,
    scratch,
    keep: true,
    homedir: f.fromHome,
    platform: 'linux',
    serviceEnvDiscovery: false,
    // The tree's own brand pair and committed manifests (see COMMITTED above): the rehearsal's inner
    // apply does not forward an injected brand, so an injected non-identity pair would refuse here.
    manifests: COMMITTED,
    verb: 'rehearse',
    log: (line) => log.push(line),
  });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.ok, true, result.refusals.join('\n'));

  // The rehearsal's OWN target is `<scratch>/home`; the SOURCE COPY `<scratch>/source` is an input (a
  // byte copy of the legacy home), not a migration output, so it is out of scope for "did the run leak".
  const targetHome = path.join(scratch, 'home');
  const roots = [targetHome];
  // Plus the outputs the verb writes beside the copy: its receipt and the source-change lists (names
  // only, but walked all the same).
  for (const name of fs.readdirSync(scratch)) {
    const full = path.join(scratch, name);
    if (fs.lstatSync(full).isFile()) roots.push(full);
  }
  const hits = scanCanaries({ roots });
  assertOnlyCarriers(hits, 'rehearse');
  for (const name of NOWHERE_CANARIES) {
    assert.deepEqual(hits.filter((hit) => hit.name === name).map((hit) => hit.file), [], `${name} must appear nowhere in the rehearsal target`);
  }
  // The rehearsal carries the provider key and the adopted .env, and refuses the Codex files.
  assert.deepEqual(hits.filter((hit) => hit.name === 'providerKey').map((hit) => hit.file), [path.join(targetHome, CURRENT.homeDirName, 'data', 'keys', 'provider.key')]);
  assert.equal(fs.existsSync(path.join(targetHome, CURRENT.homeDirName, 'data', 'codex', 'auth.json')), false, 'the Codex auth.json is never carried');

  // The receipt and its summary carry no canary.
  const receipt = fs.readFileSync(path.join(scratch, 'receipt.json'), 'utf8');
  for (const value of Object.values(CANARY)) assert.equal(receipt.includes(value), false, 'the rehearsal receipt must carry no canary');
  const text = log.join('\n');
  for (const value of Object.values(CANARY)) assert.equal(text.includes(value), false, 'the rehearsal output must carry no canary');

  // The carriers the rehearsal wrote are 0600 in a 0700 dir too (POSIX only).
  if (process.platform !== 'win32') {
    const carriers = walkFiles(targetHome).filter((file) => carrierFor(file.split(path.sep).join('/')));
    assert.ok(carriers.length > 0, 'the rehearsal wrote at least one carrier');
    for (const file of carriers) {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, `${file} must be 0600`);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, `${path.dirname(file)} must be 0700`);
    }
  }
});

test('the walker fails on a planted canary in a non-carrier file (the adversarial sanity check)', async (t) => {
  const f = buildCanaryHome(t);
  const result = await applyRun(f);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  // Clean first: nothing outside a carrier.
  assertOnlyCarriers(scanCanaries({ roots: [f.toHome] }), 'clean target');

  // A scratch copy of the target with ONE canary written into a NON-carrier file: the walker must
  // report it, proving it can fail (a walker that never reports anything proves nothing).
  const scratch = tmpDir(t, 'canary-sanity-');
  fs.cpSync(f.toHome, path.join(scratch, 'home'), { recursive: true });
  const planted = write(path.join(scratch, 'home', 'NOT-A-CARRIER.txt'), `leaked ${CANARY.envSecret}\n`);
  const hits = scanCanaries({ roots: [path.join(scratch, 'home')] });
  const violations = hits.filter((hit) => !hit.carrier);
  assert.deepEqual(violations.map((hit) => hit.file), [planted], 'the walker reports the planted canary in the non-carrier file');
  assert.equal(violations[0].name, 'envSecret');
});
