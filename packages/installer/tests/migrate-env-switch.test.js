// @test-inputs: ../lib/migrate/env-adoption.js ../lib/migrate/files.js ../lib/migrate/layout-source.js ../lib/brand.js ../lib/migrate/pinned-defaults.js
'use strict';

// What happens to the legacy install's env on a real switch (the review's section (b)(i)).
//
// The migrated target `<dataDir>/.env` is written by TWO layers, in this order (files-manifest.js
// runFileStep): files.js's `dotenv` transform renames the KEYS of `<source data>/.env` (and DROPS the
// process-owned ones), then env-adoption.js merges the legacy SERVICE's effective env (the systemd
// unit's `EnvironmentFile=`, the unit's `Environment=`, the repo `.env`, then `<data>/.env` —
// layout-source.js readEffectiveEnv) into the same file.
//
// The rules this file pins, item by item:
//   * the PROCESS-OWNED names never ride: the ports (CTM_PORT / <brand>_PORT), the data-dir overrides
//     (CTM_DATA_DIR / <brand>_DATA_DIR), the sessions dir (<brand>_SESSIONS_DIR) and the gateway
//     admin token FILE (whose name embeds the port, packages/installer/lib/service.js:40). A pinned port or
//     token-file name makes the new install collide with the still-running legacy one during the
//     14-day overlap; a pinned instance id (CTM_INSTANCE_ID / CTM_INSTANCE_TAG) makes it claim the old
//     identity to its peers. They are dropped, always — never carried, never re-spelled — from BOTH
//     carried env files: the adoption layer's effective env AND `<source data>/.env`, which the dotenv
//     transform drops the same class from (one class, one rule). A name in the class is
//     dropped under EVERY spelling: the legacy one, the current-brand one and each retired one.
//   * the brand-spelled SETTINGS do ride, renamed: the telemetry switch (<brand>_TELEMETRY) and the
//     owner name (<brand>_OWNER_NAME), VALUES UNCHANGED.
//   * the credentials ride byte-for-byte and are never brand-renamed: the provider API keys,
//     CTM_SYNC_PEER_TOKEN[S] and SLACK_OWNER_USER_ID.
//
// Every name is DERIVED from brand.js (LEGACY/CURRENT plus the positional spelling map), so no brand
// literal appears here; the run is driven with the export pair, which is the only way to observe the
// rename without an export run.
//
// Safety: every fixture is SYNTHETIC, under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home, no real service definition, no real `.env`, no env
// variable set at module top level, and no secret value is ever printed — the assertions compare them
// in memory (and the ones that must not appear are checked by equality, never echoed).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { resolveSourceLayout } = require('../lib/migrate/layout-source');
const { transformers, dotenvProcessOwnedClass, formatDotenvProcessOwned } = require('../lib/migrate/files');
const { planEnvAdoption, applyEnvAdoption, ownsProcessKeySet, dataDirKeySet, OWNED_PROCESS_REASON, DATA_DIR_REASON } = require('../lib/migrate/env-adoption');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMN_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8');
const FILE_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8');

const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const cur = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS, ownsProcessEnvKeys: LEGACY.ownsProcessEnvKeys.map((name) => renameSpelling(name, LEGACY.spellings, EXPORT_SPELLINGS)) };
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };

// The committed manifests as the export leaves them (the TEXT renamed), because index.js consumes the
// manifest exactly as read.
function exportManifests() {
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(LEGACY.spellings.map(escapeRe).join('|'), 'g');
  const map = new Map(LEGACY.spellings.map((s, i) => [s, EXPORT_SPELLINGS[i]]));
  return {
    columns: JSON.parse(COLUMN_TEXT.replace(re, (m) => map.get(m))),
    files: JSON.parse(FILE_TEXT.replace(re, (m) => map.get(m))),
  };
}

// The legacy spellings of the names under test, all derived -- the brand spelling itself is never
// written here. The export renames a test's own TEXT, so a spelled literal would read as the CURRENT
// brand in the export (and a property access through one would read as `undefined`), which is exactly
// the mismatch this file must exercise on genuine legacy names. `LEGACY.spellings` is safe to name
// because the list sits inside brand.js's keep block, so its MEMDA entry is the same in both trees.
const LEGACY_PORT = `${LEGACY.spellings.find((s) => /^[A-Z]+_[A-Z]+$/.test(s))}_PORT`;      // MEMDA_PORT
// brand.js's `retiredEnvNames` is [the spelling a legacy install wrote] -> [the canonical spelling the
// effective env rewrites it onto]. Both spellings of the sessions dir must be dropped, so the entry is
// found by its own TAIL, never by a spelled brand.
const retiredEntry = (tail) => Object.entries(LEGACY.retiredEnvNames).find(([key]) => key.endsWith(tail));
const LEGACY_SESSIONS = retiredEntry('_SESSIONS_DIR')[1];                                       // MEMDA_SESSIONS_DIR
const LEGACY_SESSIONS_ALT = retiredEntry('_SESSIONS_DIR')[0];                                   // MEMDA_SESSIONS_DIR
// The retired spelling of the port: MEMDA_PORT, the other name brand.js's table maps onto MEMDA_PORT.
// Found by its tail for the same reason as the sessions entry — never by a spelled brand.
const LEGACY_PORT_ALT = retiredEntry('_PORT')[0];
const LEGACY_TELEMETRY = retiredEntry('_TELEMETRY')[1];                                         // MEMDA_TELEMETRY
// A brand-spelled SETTING whose value is a path (a config file), in both spellings the retired table
// records: not process-owned, so it is RENAMED (with its value path-mapped) whatever the transition.
const SKILL_CONFIG_LEGACY = retiredEntry('_SKILL_CONFIG')[0];                                   // MEMDA_SKILL_CONFIG
const SKILL_CONFIG_CANONICAL = LEGACY.retiredEnvNames[SKILL_CONFIG_LEGACY];                     // MEMDA_SKILL_CONFIG
const TILDE_DATA = `~/${LEGACY.homeDirName}/data`;
const LEGACY_OWNER = `${LEGACY.spellings.find((s) => /^[A-Z]+_[A-Z]+$/.test(s))}_OWNER_NAME`;  // MEMDA_OWNER_NAME
const LEGACY_GATEWAY_TOKEN = `${LEGACY.spellings.find((s) => /^[A-Z]+_[A-Z]+$/.test(s))}_MCP_GATEWAY_ADMIN_TOKEN_FILE`;
const PROVIDER_KEY = 'ANTHROPIC_API_KEY';
const PEER_TOKEN = 'CTM_SYNC_PEER_TOKEN';
const PEER_TOKENS = 'CTM_SYNC_PEER_TOKENS';
const SLACK_OWNER = 'SLACK_OWNER_USER_ID';
const FAKE_PROVIDER_KEY = 'sk-test-0000-not-a-real-provider-key';
const FAKE_PEER_TOKEN = 'peer-test-0000-not-a-real-token';
const FAKE_SLACK = 'U0000000000';

const DATA_DIR_NAME = 'data';
const mkTmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-env-switch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // SAFETY (assertion-level): the fixture root is under os.tmpdir() before the first write.
  assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${dir}`);
  return dir;
};

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

// A synthetic legacy install whose unit loads a repo `.env`, plus a `<data>/.env`.
function fixture(t, { repoEnv = '', dataEnv = '' } = {}) {
  const base = mkTmp(t);
  const machineHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, DATA_DIR_NAME);
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  if (dataEnv !== '') write(path.join(dataDir, '.env'), dataEnv);
  const repoEnvPath = path.join(base, 'legacy-checkout', '.env');
  write(repoEnvPath, repoEnv);
  const unitPath = path.join(machineHome, '.config', 'systemd', 'user', LEGACY.serviceUnit);
  write(unitPath, [
    '[Unit]', 'Description=legacy ctm', '', '[Service]',
    `EnvironmentFile=${repoEnvPath}`,
    'Restart=on-failure', '', '[Install]', 'WantedBy=default.target', '',
  ].join('\n'));
  const maps = createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome: machineHome, toHome });
  return { base, machineHome, toHome, sourceRoot, dataDir, unitPath, repoEnvPath, maps };
}

const envKeys = (text) => text.split(/\r\n|\n|\r/)
  .map((line) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=/.exec(line))
  .filter(Boolean)
  .map((m) => m[1]);
const envValue = (text, key) => {
  const line = text.split(/\r\n|\n|\r/).find((row) => new RegExp(`^\\s*${key}\\s*=`).test(row));
  return line === undefined ? null : line.slice(line.indexOf('=') + 1);
};

// The target `<dataDir>/.env` exactly as the file step composes it: the dotenv transform over
// `<source data>/.env`, then the adopted effective env merged in.
function composeTargetEnv(f, { toDataDir }) {
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, home: f.machineHome });
  const sourceEnv = fs.existsSync(path.join(f.dataDir, '.env')) ? fs.readFileSync(path.join(f.dataDir, '.env'), 'utf8') : '';
  const transformed = transformers.dotenv(sourceEnv, f.maps);
  const dotenvText = typeof transformed === 'string' ? transformed : transformed.text;
  const plan = planEnvAdoption({ layout, maps: f.maps, brand: BRAND });
  if (dotenvText !== '') {
    fs.mkdirSync(toDataDir, { recursive: true });
    fs.writeFileSync(path.join(toDataDir, '.env'), dotenvText, { mode: 0o600 });
  } else {
    fs.mkdirSync(toDataDir, { recursive: true });
  }
  applyEnvAdoption(plan, { targetDataDir: toDataDir });
  return { text: fs.readFileSync(path.join(toDataDir, '.env'), 'utf8'), plan, layout };
}

test('the process-owned names are dropped by the adoption step, with a reason each', (t) => {
  const f = fixture(t, {
    repoEnv: [
      `CTM_PORT=3456`,
      `${LEGACY_PORT}=3457`,
      `${cur(LEGACY_PORT)}=3458`,
      `CTM_DATA_DIR=/legacy/data`,
      `${LEGACY.brainDataDirEnv}=/legacy/live-data`,
      `${LEGACY_SESSIONS}=/legacy/sessions`,
      `${cur(LEGACY_SESSIONS)}=/legacy/sessions-two`,
      `CTM_INSTANCE_ID=example-host:4242:1`,
      `CTM_INSTANCE_TAG=example-tag`,
      `${LEGACY_GATEWAY_TOKEN}=/legacy/live-data/mcp-gateway-admin-3460.token`,
      `${LEGACY_TELEMETRY}=1`,
      '',
    ].join('\n'),
  });
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, home: f.machineHome });
  const plan = planEnvAdoption({ layout, maps: f.maps, brand: BRAND });
  const dropped = new Set(plan.skipped.map((item) => item.key));

  // Every process-owned name, in the legacy spelling, the retired spelling and the current twin.
  for (const name of ['CTM_PORT', LEGACY_PORT, cur(LEGACY_PORT), 'CTM_DATA_DIR', LEGACY.brainDataDirEnv, LEGACY_SESSIONS, cur(LEGACY_SESSIONS), 'CTM_INSTANCE_ID', 'CTM_INSTANCE_TAG', LEGACY_GATEWAY_TOKEN]) {
    assert.equal(dropped.has(name), true, `${name} must be skipped: ${JSON.stringify(plan.skipped)}`);
  }
  // Both spellings of the sessions dir are in the drop set (the entry is reported under ONE canonical
  // name, because the effective env canonicalizes a retired spelling onto it).
  const owned = ownsProcessKeySet(BRAND);
  assert.equal(owned.has(LEGACY_SESSIONS), true);
  assert.equal(owned.has(LEGACY_SESSIONS_ALT), true);
  // The reason says what it is, and the data-dir names keep their own reason.
  assert.equal(plan.skipped.find((item) => item.key === 'CTM_PORT').reason, OWNED_PROCESS_REASON);
  assert.match(plan.skipped.find((item) => item.key === LEGACY.brainDataDirEnv).reason, /data-dir/);
  // The brand-spelled SETTINGS are adopted, not skipped.
  assert.equal(plan.skipped.some((item) => item.key === LEGACY_TELEMETRY), false);
  assert.equal(plan.writes.find((item) => item.key === cur(LEGACY_TELEMETRY)).value, '1');
});

test('the migrated target .env: process-owned names gone, settings renamed, credentials verbatim', (t) => {
  const f = fixture(t, {
    repoEnv: [
      `CTM_PORT=3456`,
      `${LEGACY_PORT}=3457`,
      `CTM_DATA_DIR=/legacy/data`,
      `${LEGACY.brainDataDirEnv}=/legacy/live-data`,
      `${LEGACY_SESSIONS}=/legacy/sessions`,
      `CTM_INSTANCE_ID=example-host:4242:1`,
      `${LEGACY_GATEWAY_TOKEN}=/legacy/live-data/mcp-gateway-admin-3460.token`,
      `${LEGACY_TELEMETRY}=1`,
      `${LEGACY_OWNER}=Example Owner`,
      `${PROVIDER_KEY}=${FAKE_PROVIDER_KEY}`,
      `${PEER_TOKEN}=${FAKE_PEER_TOKEN}`,
      `${PEER_TOKENS}=example-peer=${FAKE_PEER_TOKEN}`,
      `${SLACK_OWNER}=${FAKE_SLACK}`,
      '',
    ].join('\n'),
    // `<source data>/.env` holds a credential and one process-owned name: the credential rides
    // byte-for-byte, and the process-owned name is DROPPED by the dotenv transform -- the same class
    // the adoption layer drops, so a carried `.env` under the data dir cannot reintroduce what the
    // effective env refused to carry.
    dataEnv: `${PROVIDER_KEY}=${FAKE_PROVIDER_KEY}\n${LEGACY_PORT}=9999\n`,
  });
  const toDataDir = path.join(f.toHome, EXPORT_CURRENT.homeDirName, DATA_DIR_NAME);
  const { text } = composeTargetEnv(f, { toDataDir });
  const keys = envKeys(text);

  // (1) process-owned: the legacy SERVICE's values are never carried, under any spelling.
  for (const name of ['CTM_PORT', LEGACY_PORT, 'CTM_DATA_DIR', LEGACY.brainDataDirEnv, LEGACY_SESSIONS, 'CTM_INSTANCE_ID', 'CTM_INSTANCE_TAG', LEGACY_GATEWAY_TOKEN]) {
    assert.equal(keys.includes(name), false, `${name} must not be carried: ${keys.join(', ')}`);
    assert.equal(envValue(text, name), null);
  }
  // The line `<source data>/.env` itself declared is DROPPED by the dotenv transform, under every
  // spelling of the name: the transformed key is gone, the line is a comment carrying no value, and
  // the adoption layer neither renames nor re-adds it.
  assert.equal(keys.filter((key) => key === cur(LEGACY_PORT)).length, 0, `the data/.env port line is dropped: ${keys.join(', ')}`);
  assert.equal(keys.filter((key) => key === LEGACY_PORT).length, 0);
  assert.equal(text.includes(`# migrated: process-owned dropped: ${LEGACY_PORT}=`), true, 'the dropped line is commented out, name only');
  assert.equal(text.includes('9999'), false, 'the dropped port value is not carried');
  assert.equal(text.includes('3456'), false, 'the legacy port value is not carried');
  assert.equal(text.includes('mcp-gateway-admin'), false, 'the legacy gateway token file name is not carried');

  // (2) settings: renamed to the current-brand name, value unchanged.
  assert.equal(envValue(text, cur(LEGACY_TELEMETRY)), '1');
  assert.equal(keys.includes(LEGACY_TELEMETRY), false, 'the legacy switch name is not left behind');
  assert.equal(envValue(text, cur(LEGACY_OWNER)), 'Example Owner');
  assert.equal(keys.includes(LEGACY_OWNER), false);

  // (3) credentials: byte-for-byte, under a brand-free name.
  assert.equal(envValue(text, PROVIDER_KEY), FAKE_PROVIDER_KEY);
  assert.equal(envValue(text, PEER_TOKEN), FAKE_PEER_TOKEN);
  assert.equal(envValue(text, PEER_TOKENS), `example-peer=${FAKE_PEER_TOKEN}`);
  assert.equal(envValue(text, SLACK_OWNER), FAKE_SLACK);
  // ... and only once: the adopted value wins over the transformed one, in the first position.
  assert.equal(keys.filter((key) => key === PROVIDER_KEY).length, 1);

  // No secret is brand-renamed: the value is compared by equality only, never printed.
  assert.equal(text.includes(FAKE_PROVIDER_KEY), true, 'the key itself rides (this assertion is in-memory)');
  assert.equal(fs.statSync(path.join(toDataDir, '.env')).mode & 0o777, 0o600, 'the target .env is 0600');
});

test('the dotenv transform DROPS a process-owned name in <data>/.env, in every spelling, with a reason and a count', (t) => {
  const f = fixture(t, {});
  // Every spelling of the class's names: the legacy one, the current-brand one (cur() is the export's
  // rename, so this differs from the legacy spelling in BOTH trees) and each retired one.
  const lines = [
    '# a comment keeps its line',
    `${LEGACY_PORT}=1111`,
    `${cur(LEGACY_PORT)}=2222`,
    `${LEGACY_PORT_ALT}=3333`,
    `${LEGACY_SESSIONS}=/legacy/sessions`,
    `${LEGACY.brainDataDirEnv}=/legacy/live-data`,
    'CTM_DATA_DIR=/legacy/data',
    '',
    `${LEGACY_TELEMETRY}=1`,
    `${LEGACY_OWNER}=Example Owner`,
    `${PROVIDER_KEY}=${FAKE_PROVIDER_KEY}`,
    `${PEER_TOKEN}=${FAKE_PEER_TOKEN}`,
    `${SLACK_OWNER}=${FAKE_SLACK}`,
    // A renamed setting in the export-prefix + quoting + `~` path shape, on one line: the class is the
    // only thing the transform DROPS, so everything else still moves exactly as it did.
    `export ${SKILL_CONFIG_LEGACY}='${TILDE_DATA}'`,
    '',
  ];
  const out = transformers.dotenv(lines.join('\n'), f.maps);
  assert.equal(typeof out, 'object', 'the transform reports what it dropped');
  const dst = out.text.split('\n');

  // (1) every process-owned line is DROPPED -- commented out, name only, its value gone -- and the
  //      transaction is recorded with a reason each, from the adoption step's own reason family.
  const dropped = new Set(out.meta.processOwnedDropped.map((item) => item.key));
  for (const name of [LEGACY_PORT, cur(LEGACY_PORT), LEGACY_PORT_ALT, LEGACY_SESSIONS, LEGACY.brainDataDirEnv, 'CTM_DATA_DIR']) {
    assert.equal(dropped.has(name), true, `${name} must be dropped: ${JSON.stringify(out.meta.processOwnedDropped)}`);
  }
  assert.equal(out.meta.processOwnedDropped.length, 6, JSON.stringify(out.meta.processOwnedDropped));
  for (const name of ['1111', '2222', '3333', '/legacy/sessions', '/legacy/live-data', '/legacy/data']) {
    assert.equal(out.text.includes(name), false, `${name} is a dropped value and is never carried`);
  }
  for (const [i, name] of [[1, LEGACY_PORT], [2, cur(LEGACY_PORT)], [3, LEGACY_PORT_ALT], [4, LEGACY_SESSIONS], [5, LEGACY.brainDataDirEnv], [6, 'CTM_DATA_DIR']]) {
    assert.equal(dst[i], `# migrated: process-owned dropped: ${name}=`, `${name} keeps its line, as a comment with no value`);
  }
  // The reason says which half of the class the name belongs to (env-adoption.js's own texts).
  assert.equal(out.meta.processOwnedDropped.find((item) => item.key === LEGACY_PORT).reason, OWNED_PROCESS_REASON);
  assert.equal(out.meta.processOwnedDropped.find((item) => item.key === LEGACY.brainDataDirEnv).reason, DATA_DIR_REASON);
  assert.match(out.meta.processOwnedDropped.find((item) => item.key === 'CTM_DATA_DIR').reason, /data-dir/);

  // (2) a non-process-owned brand-spelled SETTING is still renamed, its VALUE unchanged.
  assert.equal(dst[8], `${cur(LEGACY_TELEMETRY)}=1`);
  assert.equal(envValue(out.text, cur(LEGACY_OWNER)), 'Example Owner');
  assert.equal(out.text.includes(LEGACY_TELEMETRY), false, 'the legacy setting name is not left behind');
  assert.equal(out.meta.processOwnedDropped.some((item) => item.key === LEGACY_TELEMETRY), false, 'a setting is not in the class');
  // ... including the `export ` prefix, single quotes and a `~` path value on one line.
  assert.equal(dst[13], `export ${cur(SKILL_CONFIG_CANONICAL)}='${f.maps.mapPath(TILDE_DATA)}'`, 'the prefix, the quoting and the ~ path survive on a renamed setting');

  // (3) credentials ride byte-for-byte, under their brand-free names.
  assert.equal(envValue(out.text, PROVIDER_KEY), FAKE_PROVIDER_KEY);
  assert.equal(envValue(out.text, PEER_TOKEN), FAKE_PEER_TOKEN);
  assert.equal(envValue(out.text, SLACK_OWNER), FAKE_SLACK);

  // (4) the run summary reports the count, never a name or a value (files.js formatDotenvProcessOwned).
  assert.deepEqual(formatDotenvProcessOwned({ files: { applied: { dotenvProcessOwnedDropped: 6 } } }), ['  dotenv_process_owned dropped=6']);
  assert.deepEqual(formatDotenvProcessOwned({ files: { applied: { dotenvProcessOwnedDropped: 0 } } }), [], 'nothing dropped, nothing printed');
  assert.deepEqual(formatDotenvProcessOwned({}), []);

  // The class the transform drops is the adoption step's own two sets (both brands, every retired
  // spelling) plus the run's own spelling of each name.
  const klass = dotenvProcessOwnedClass(f.maps);
  for (const brand of [LEGACY, EXPORT_CURRENT]) {
    for (const name of brand.ownsProcessEnvKeys) assert.equal(klass.isOwned(name), true, `${name} is in the class`);
    for (const name of brand.dataDirEnvKeys) assert.equal(klass.isOwned(name), true, `${name} is in the class`);
  }
  for (const name of [LEGACY_PORT_ALT, LEGACY_SESSIONS_ALT, cur(LEGACY_GATEWAY_TOKEN), cur(LEGACY_PORT)]) {
    assert.equal(klass.isOwned(name), true, `${name} is a spelling of a class name, so it is in the class`);
  }
  assert.equal(klass.isOwned(LEGACY_TELEMETRY), false);
  assert.equal(klass.reason(LEGACY.brainDataDirEnv), DATA_DIR_REASON);
  assert.equal(klass.reason(LEGACY_PORT), OWNED_PROCESS_REASON);
});

test("the tree's own brand pair (the identity in tools) drops the same names", (t) => {
  const f = fixture(t, { repoEnv: `CTM_PORT=3456\n${LEGACY_PORT}=3457\n${LEGACY_TELEMETRY}=1\n` });
  const layout = resolveSourceLayout({ sourceRoot: f.sourceRoot, unitPath: f.unitPath, home: f.machineHome });
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: f.machineHome, toHome: f.toHome });
  const plan = planEnvAdoption({ layout, maps, brand: { legacy: LEGACY, current: CURRENT } });
  // The setting rides under the pair's OWN spelling of the name -- the map's rename of the legacy
  // name, which is the identity in tools (`MEMDA_TELEMETRY`) and the export's rename in the export
  // (`MEMDA_TELEMETRY`). Deriving it from the pair this test injects is what keeps the assertion true
  // of both layouts; a spelled literal would pin it to one of them.
  const rides = renameSpelling(LEGACY_TELEMETRY, LEGACY.spellings, CURRENT.spellings);
  assert.deepEqual(plan.writes.map((item) => item.key), [rides]);
  assert.deepEqual(plan.skipped.map((item) => item.key).sort(), ['CTM_PORT', LEGACY_PORT].sort());
});

test('ownsProcessKeySet covers both brands and every retired spelling', () => {
  const set = new Set([...ownsProcessKeySet(BRAND), ...dataDirKeySet(BRAND)]);
  for (const name of ['CTM_PORT', LEGACY_PORT, cur(LEGACY_PORT), 'CTM_DATA_DIR', LEGACY.brainDataDirEnv, LEGACY_SESSIONS, LEGACY_SESSIONS_ALT, cur(LEGACY_SESSIONS), 'CTM_INSTANCE_ID', 'CTM_INSTANCE_TAG', LEGACY_GATEWAY_TOKEN, cur(LEGACY_GATEWAY_TOKEN)]) {
    assert.equal(set.has(name), true, name);
  }
  // A setting is not in it.
  assert.equal(set.has(LEGACY_TELEMETRY), false);
  assert.equal(set.has(PROVIDER_KEY), false);
});

test('the run: a real runMigrate drops the process-owned names from the target .env', async (t) => {
  const f = fixture(t, {
    repoEnv: [
      `CTM_PORT=3456`,
      `${LEGACY_SESSIONS}=/legacy/sessions`,
      `${LEGACY_TELEMETRY}=1`,
      `${PROVIDER_KEY}=${FAKE_PROVIDER_KEY}`,
      '',
    ].join('\n'),
    // One process-owned line in `<source data>/.env` too, so the file step itself has to drop it and
    // report the count (the run summary's `dotenv_process_owned dropped=` line).
    dataEnv: `${LEGACY_PORT}=9999\n`,
  });
  const result = await runMigrate({
    from: f.sourceRoot,
    home: f.toHome,
    homedir: f.machineHome,
    platform: 'linux',
    brand: BRAND,
    manifests: exportManifests(),
    log: () => {},
  });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.equal(result.files.applied.dotenvProcessOwnedDropped, 1, 'the file step counted the drop');
  assert.match(formatMigrate(result), /dotenv_process_owned dropped=1/, 'the run summary reports the count');

  const envFile = path.join(f.toHome, EXPORT_CURRENT.homeDirName, DATA_DIR_NAME, '.env');
  assert.equal(fs.existsSync(envFile), true, `no target .env at ${envFile}`);
  const text = fs.readFileSync(envFile, 'utf8');
  const keys = envKeys(text);
  assert.equal(keys.includes('CTM_PORT'), false, keys.join(', '));
  assert.equal(text.includes('9999'), false, 'the data-dir port value is not carried either');
  assert.equal(keys.includes(LEGACY_SESSIONS), false, keys.join(', '));
  assert.equal(envValue(text, cur(LEGACY_TELEMETRY)), '1', 'the telemetry switch rides, renamed');
  assert.equal(envValue(text, PROVIDER_KEY), FAKE_PROVIDER_KEY);
  assert.equal(JSON.stringify(result).includes(FAKE_PROVIDER_KEY), false, 'a credential never reaches the result JSON');
});

// The non-default case (the review's item 4): a legacy service that pinned a CUSTOM data dir and a
// custom instance id/tag is migrated NORMALLY -- the values are dropped from the target `.env`, never
// refused. brand.js's `dataDirEnvKeys`/`ownsProcessEnvKeys` comments say exactly this, and the code
// agrees: a non-default value has already done its job in the run's own SOURCE resolution (the layout
// reader takes the source data dir from this env before anything is opened), and neither name is
// persisted state the new install must keep -- `CTM_INSTANCE_ID` names the producing process, and
// `CTM_INSTANCE_TAG` is a launcher label the fleet-hub reads per boot. The custom dir lives UNDER
// `--from` here, which is the only condition the run cares about (the next test pins the containment
// refusal that fires when it does not).
test('a NON-DEFAULT port and instance id/tag are dropped, never refused', async (t) => {
  const f = fixture(t, {});
  write(f.repoEnvPath, [
    'CTM_PORT=4999',
    'CTM_INSTANCE_ID=example-host:4999:7',
    'CTM_INSTANCE_TAG=example-custom-tag',
    `${LEGACY_TELEMETRY}=1`,
    '',
  ].join('\n'));
  const result = await runMigrate({
    from: f.sourceRoot,
    home: f.toHome,
    homedir: f.machineHome,
    platform: 'linux',
    brand: BRAND,
    manifests: exportManifests(),
    log: () => {},
  });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.deepEqual(result.refusals, [], 'a non-default process-owned value is not itself a refusal');

  const envFile = path.join(f.toHome, EXPORT_CURRENT.homeDirName, DATA_DIR_NAME, '.env');
  const text = fs.readFileSync(envFile, 'utf8');
  const keys = envKeys(text);
  for (const name of ['CTM_PORT', 'CTM_INSTANCE_ID', 'CTM_INSTANCE_TAG']) {
    assert.equal(keys.includes(name), false, `${name} must not be carried: ${keys.join(', ')}`);
  }
  assert.equal(text.includes('4999'), false, 'the custom port value is not carried');
  // No fragment of the custom values rides either, and the setting beside them still does.
  assert.equal(text.includes('example-host:4999:7'), false, 'the custom instance id is not carried');
  assert.equal(text.includes('example-custom-tag'), false, 'the custom instance tag is not carried');
  assert.equal(envValue(text, cur(LEGACY_TELEMETRY)), '1', 'the setting beside them still rides, renamed');
});

// The ONE refusal that does exist is about WHERE the resolved dir is, not about the setting being
// non-default: a data/brain dir the legacy env resolves OUTSIDE the migration source refuses by name
// (layout-source.js:472). Pinned here so the two rules are never confused for one another.
test('a resolved data dir outside --from refuses by name (containment, not the value)', async (t) => {
  const f = fixture(t, { repoEnv: `CTM_DATA_DIR=${path.join(os.tmpdir(), 'example-outside-data')}\n` });
  const result = await runMigrate({
    from: f.sourceRoot,
    home: f.toHome,
    homedir: f.machineHome,
    platform: 'linux',
    brand: BRAND,
    manifests: exportManifests(),
    log: () => {},
  });
  assert.equal(result.exitCode, 1, `expected a refusal, got ${result.exitCode}`);
  assert.equal(result.refusals.some((line) => /outside --from/.test(line)), true, result.refusals.join('\n'));
});
