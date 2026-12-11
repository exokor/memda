'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The migrator used to carry only `<source data>/.env` into the target. On the real installs the
// owner's settings (provider, model, auth method, owner name, storage policy) live in the REPO `.env`,
// which the systemd unit loads with `EnvironmentFile=`, or in the launchd plist's
// `EnvironmentVariables` — so they were silently lost after cut-over.
//
// These tests cover: the adoption itself, a secret copied verbatim and never printed
// the precedence the legacy server really ran with (unit `EnvironmentFile=` over `Environment=`, later
// files over earlier ones, the service definition over the repo `.env`, the repo `.env` over
// `<data>/.env`), the data-dir keys NOT carried, and the process-environment names skipped and
// reported by name.
//
// Every fixture is SYNTHETIC and built under fs.mkdtempSync(os.tmpdir()): no real data home
// (~/.memda, ~/.memda, ~/.local/state/ctm-*, ~/.cache/ctm-*), no real service definition and no real
// `.env` is opened, listed or written, and no env var is set at module top level. The secret in these
// fixtures is an obviously fake value.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const { resolveSourceLayout } = require('../lib/migrate/layout-source');
const {
  planEnvAdoption, applyEnvAdoption, dataDirKeySet, isProcessEnvKey, PROCESS_ENV_KEYS,
} = require('../lib/migrate/env-adoption');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../lib/brand');
// The legacy install's env-name prefix and brain-dir key, read from brand.js's export-kept LEGACY block
// (so in the export the fixtures still write the OLD install's names, which is what is being migrated).
const LEGACY_ENV = LEGACY.spellings.find((s) => /^[A-Z]+$/.test(s));
// The underscore spelling (`MEMDA` in tools), for keys like `<it>_API_TOKEN`.
const LEGACY_ENV_US = LEGACY.spellings.find((s) => /^[A-Z]+_[A-Z]+$/.test(s));
// The name a legacy key is WRITTEN under: the migrator's own rename (retired spelling -> canonical,
// then the brand map). In tools the map is the identity; in the export it is the new brand.
const adoptedKey = (maps, key) => maps.mapName((LEGACY.retiredEnvNames && LEGACY.retiredEnvNames[key]) || key);

const DATA_DIR_NAME = 'data';
// The manifest's own simple brain table (two `plain` columns, in column-classes.json), so a fixture
// brain is census-clean: no unclassified table, no column, no brand cell.
const FIXTURE_TABLE = 'brain_local_seq';
const FIXTURE_ROWS = [{ id: 'brain', next_seq: 7 }, { id: 'other', next_seq: 9 }];
// Obviously fake, and never printed by the migrator.
const FAKE_SECRET = 'sk-test-0000-not-a-real-token';
const SECRET_KEY = `${LEGACY_ENV_US}_API_TOKEN`;

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
};

const mkTmp = (t, prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(dir.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${dir}`);
  return dir;
};

function writeBrain(file, rows = FIXTURE_ROWS) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE "${FIXTURE_TABLE}" (id TEXT, next_seq INTEGER)`);
  const insert = db.prepare(`INSERT INTO "${FIXTURE_TABLE}" (id, next_seq) VALUES (?, ?)`);
  for (const row of rows) insert.run(row.id, row.next_seq);
  db.close();
}

// A synthetic legacy install:
//   <base>/alice                        the machine HOME a run's `homedir` names
//   <base>/alice/.memda                 the legacy home (--from)
//   <base>/alice/.memda/data            the legacy data dir (brain + optional `.env`)
//   <base>/alice/.config/systemd/user/  the legacy service definition (the unit)
//   <base>/src/project/.env                the repo `.env` the unit loads with EnvironmentFile=
//   <base>/bob                          the new HOME (--home)
//
// `unitEnvFiles` are the unit's `EnvironmentFile=` entries (default: the fixture repo `.env`);
// `unitEnvironment` are extra `Environment=` assignments; `dataEnv` seeds `<data>/.env` (null: none,
// the real installs' shape).
function fixture(t, {
  repoEnv = '',
  unitEnvFiles = null,
  unitEnvironment = [],
  dataEnv = null,
} = {}) {
  const base = mkTmp(t, 'migrate-env-');
  const machineHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(machineHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, DATA_DIR_NAME);
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  writeBrain(path.join(dataDir, LEGACY.brainDbFile));
  if (dataEnv !== null) write(path.join(dataDir, '.env'), dataEnv);

  const repoEnvPath = path.join(base, 'legacy-checkout', '.env');
  write(repoEnvPath, repoEnv);
  const files = unitEnvFiles === null ? [repoEnvPath] : unitEnvFiles;
  // The same file name this machine's own discovery looks for (layout-source.js
  // defaultServiceEnvPaths: `<brand legacy unit name>.service`, brand.js's serviceUnit).
  const unitPath = path.join(machineHome, '.config', 'systemd', 'user', LEGACY.serviceUnit);
  write(unitPath, [
    '[Unit]',
    'Description=legacy ctm',
    '',
    '[Service]',
    ...files.map((file) => `EnvironmentFile=${file}`),
    ...unitEnvironment.map((pair) => `Environment=${pair}`),
    'Restart=on-failure',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n'));

  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: machineHome, toHome });
  return { base, machineHome, toHome, sourceRoot, dataDir, repoEnvPath, unitPath, maps };
}

// The target `.env` a run writes: the CURRENT brand's home dir under --home.
const targetEnv = (toHome) => path.join(toHome, CURRENT.homeDirName, DATA_DIR_NAME, '.env');

// The keys a `.env` text declares, in file order (comments and blank lines ignored).
const envKeys = (text) => text.split(/\r\n|\n|\r/)
  .map((line) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=/.exec(line))
  .filter(Boolean)
  .map((m) => m[1]);

// The one value a `.env` text assigns to `key`, or null.
function envValue(text, key) {
  const line = text.split(/\r\n|\n|\r/).find((row) => new RegExp(`^\\s*${key}\\s*=`).test(row));
  return line === undefined ? null : line.slice(line.indexOf('=') + 1);
}

// The layout a fixture resolves, through the same inputs a run uses.
function layoutOf(f, extra = {}) {
  return resolveSourceLayout({
    sourceRoot: f.sourceRoot,
    unitPath: f.unitPath,
    home: f.machineHome,
    ...extra,
  });
}

// -------------------------------------------------------------------------------------------------
// The fixture unit loads the fixture repo `.env`; three settings arrive in the target
// `data/.env` under their CURRENT names (derived through brand/maps, never hard-coded), and the
// data-dir override does not.
// -------------------------------------------------------------------------------------------------

test('the unit EnvironmentFile= repo .env is adopted into the target data/.env, minus the data dir', async (t) => {
  const f = fixture(t, {
    repoEnv: [
      '# the repo .env the legacy unit loads',
      `${LEGACY_ENV}_PROVIDER=anthropic`,
      `${LEGACY_ENV}_MODEL=fixture-model-1`,
      `${LEGACY_ENV}_AUTH_METHOD=oauth`,
      `${LEGACY.brainDataDirEnv}=${DATA_DIR_NAME}`,
      '',
    ].join('\n'),
  });
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: f.machineHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  const envFile = targetEnv(f.toHome);
  assert.equal(fs.existsSync(envFile), true, `no target .env at ${envFile}`);
  const text = fs.readFileSync(envFile, 'utf8');

  // The three settings, under the names THIS build's maps give them (the identity in tools).
  for (const [legacyKey, value] of [[`${LEGACY_ENV}_PROVIDER`, 'anthropic'], [`${LEGACY_ENV}_MODEL`, 'fixture-model-1'], [`${LEGACY_ENV}_AUTH_METHOD`, 'oauth']]) {
    const name = f.maps.mapName(legacyKey);
    assert.equal(envValue(text, name), value, `${name} not adopted`);
    assert.ok(result.envAdopted.some((item) => item.key === name), `envAdopted does not name ${name}`);
  }
  // The data-dir override is NOT carried (the target layout is always the default), and the run
  // says so by name.
  const dataDirName = f.maps.mapName(LEGACY.brainDataDirEnv);
  assert.equal(envKeys(text).includes(dataDirName), false, `${dataDirName} must not be carried`);
  assert.equal(envValue(text, dataDirName), null);
  assert.equal(result.envAdopted.some((item) => item.key === dataDirName), false);
  const skipped = result.envSkipped.find((item) => item.key === LEGACY.brainDataDirEnv);
  assert.ok(skipped, `envSkipped does not name MEMDA_DATA_DIR: ${JSON.stringify(result.envSkipped)}`);
  assert.match(skipped.reason, /data-dir/);
  // `from` also names where a value came from.
  assert.equal(result.envAdopted.find((item) => item.key === f.maps.mapName(`${LEGACY_ENV}_PROVIDER`)).from, 'unit-env-file');

  // The target `.env` is owner-only.
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
  // ... and the human summary names the keys, never a value.
  const summary = formatMigrate(result);
  assert.match(summary, /env adopted:/);
  assert.ok(summary.includes(`env skipped: ${LEGACY.brainDataDirEnv}`), summary);
});

// -------------------------------------------------------------------------------------------------
// A secret-looking value is copied VERBATIM (it never passes mapValue) and appears nowhere in
// the result JSON or the human summary.
// -------------------------------------------------------------------------------------------------

test('a secret value is copied byte-identical and never printed', async (t) => {
  const f = fixture(t, {
    repoEnv: [
      `${LEGACY_ENV}_PROVIDER=anthropic`,
      `${SECRET_KEY}=${FAKE_SECRET}`,
      '',
    ].join('\n'),
  });
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: f.machineHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  const text = fs.readFileSync(targetEnv(f.toHome), 'utf8');
  const name = f.maps.mapName(SECRET_KEY);
  assert.equal(envValue(text, name), FAKE_SECRET, 'the secret value must arrive byte-identical');

  const json = JSON.stringify(result);
  assert.equal(json.includes(FAKE_SECRET), false, 'the secret value must not appear in the result JSON');
  assert.equal(formatMigrate(result).includes(FAKE_SECRET), false, 'the secret value must not appear in the summary');
  // The KEY is reported (names only), so the operator can see what was carried.
  assert.ok(result.envAdopted.some((item) => item.key === name));
});

test('(export brand pair): the KEY is brand-renamed while a secret VALUE keeps every byte', (t) => {
  // The value below spells the LEGACY brand on purpose: mapValue would rewrite it, so this pins that a
  // `.env` VALUE never goes through mapValue (files.js's dotenv rule, kept for the adopted env).
  const brandSpelledSecret = 'sk-test-0000-memda-token';
  const f = fixture(t, { repoEnv: `${SECRET_KEY}=${brandSpelledSecret}\n${LEGACY_ENV}_PROVIDER=anthropic\n` });
  // The brand pair the oss export produces (Memda x5, MEMDA x3, memda x4): the only way to exercise
  // the memda -> memda rename without an export run.
  const exportCurrent = { ...CURRENT, spellings: ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'] };
  const maps = createMaps({ legacy: LEGACY, current: exportCurrent, fromHome: f.machineHome, toHome: f.toHome });
  const plan = planEnvAdoption({ layout: layoutOf(f), maps });

  const secretName = maps.mapName(SECRET_KEY);
  assert.notEqual(secretName, SECRET_KEY, 'the key is brand-renamed');
  assert.equal(plan.writes.find((item) => item.key === secretName).value, brandSpelledSecret, 'the value never passes mapValue');
  // A path value, by contrast, DOES go through mapPath (the brand home pair).
  const provider = plan.adopted.find((item) => item.key === maps.mapName(`${LEGACY_ENV}_PROVIDER`));
  assert.equal(provider.renamedFrom, `${LEGACY_ENV}_PROVIDER`);
});

// -------------------------------------------------------------------------------------------------
// Precedence: the values the legacy server really ran with.
// -------------------------------------------------------------------------------------------------

test('the unit EnvironmentFile= beats the unit Environment= for the same key (systemd order)', (t) => {
  const f = fixture(t, {
    repoEnv: `${LEGACY_ENV}_MODEL=from-file\n`,
    unitEnvironment: [`${LEGACY_ENV}_MODEL=from-inline`, `${LEGACY_ENV}_PROVIDER=from-inline`],
  });
  const plan = planEnvAdoption({ layout: layoutOf(f), maps: f.maps });
  const value = (key) => plan.writes.find((item) => item.key === adoptedKey(f.maps, key));
  assert.equal(value(`${LEGACY_ENV}_MODEL`).value, 'from-file', 'EnvironmentFile= overrides Environment=');
  assert.equal(value(`${LEGACY_ENV}_PROVIDER`).value, 'from-inline', 'an Environment= key with no file wins on its own');
});

test('a later EnvironmentFile= overrides an earlier one', (t) => {
  const f = fixture(t, { repoEnv: `${LEGACY_ENV}_MODEL=from-first\n` });
  const second = path.join(f.base, 'second.env');
  write(second, `${LEGACY_ENV}_MODEL=from-second\n`);
  // The fixture unit names one file; a unit naming both, in order, is the systemd case.
  write(f.unitPath, ['[Service]', `EnvironmentFile=${f.repoEnvPath}`, `EnvironmentFile=${second}`, ''].join('\n'));
  const plan = planEnvAdoption({ layout: layoutOf(f), maps: f.maps });
  assert.equal(plan.writes.find((item) => item.key === adoptedKey(f.maps, `${LEGACY_ENV}_MODEL`)).value, 'from-second');
});

test('the unit Environment= beats <legacy-source>/.env for the same key', (t) => {
  const f = fixture(t, { repoEnv: '', unitEnvFiles: [], unitEnvironment: [`${LEGACY_ENV}_MODEL=from-unit`] });
  write(path.join(f.base, '.env'), `${LEGACY_ENV}_MODEL=from-checkout\n`);
  const plan = planEnvAdoption({ layout: layoutOf(f, { legacySource: f.base }), maps: f.maps });
  assert.equal(plan.writes.find((item) => item.key === adoptedKey(f.maps, `${LEGACY_ENV}_MODEL`)).value, 'from-unit');
});

test('the service definition beats <legacy-source>/.env, which beats <source>/.memda/data/.env', (t) => {
  const f = fixture(t, { repoEnv: `${LEGACY_ENV}_AUTH_METHOD=admin\n` });
  // The two later sources: the legacy checkout's own `.env`, then the legacy home's data `.env`.
  write(path.join(f.base, '.env'), `${LEGACY_ENV}_AUTH_METHOD=from-checkout\n${LEGACY_ENV}_MODEL=from-checkout\n`);
  write(path.join(f.dataDir, '.env'), `${LEGACY_ENV}_MODEL=from-data\n`);
  const plan = planEnvAdoption({ layout: layoutOf(f, { legacySource: f.base }), maps: f.maps });
  const value = (key) => plan.writes.find((item) => item.key === adoptedKey(f.maps, key)).value;
  // The unit's EnvironmentFile= names the fixture repo .env; it is the service definition, so it wins.
  assert.equal(value(`${LEGACY_ENV}_AUTH_METHOD`), 'admin');
  // Nothing earlier sets MEMDA_MODEL but the checkout `.env` and `<data>/.env`: the checkout wins.
  assert.equal(value(`${LEGACY_ENV}_MODEL`), 'from-checkout');
  assert.equal(plan.writes.find((item) => item.key === adoptedKey(f.maps, `${LEGACY_ENV}_MODEL`)).value !== 'from-data', true);
  assert.equal(plan.adopted.find((item) => item.key === adoptedKey(f.maps, `${LEGACY_ENV}_MODEL`)).from, 'repo-env');
});

test('a key already declared in the transformed <data>/.env takes the effective value', async (t) => {
  const f = fixture(t, {
    repoEnv: `${LEGACY_ENV}_MODEL=from-repo\n`,
    dataEnv: `# the legacy data .env\n${LEGACY_ENV}_MODEL=stale\n${LEGACY_ENV}_PROVIDER=anthropic\n`,
  });
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: f.machineHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const text = fs.readFileSync(targetEnv(f.toHome), 'utf8');
  assert.equal(envValue(text, adoptedKey(f.maps, `${LEGACY_ENV}_MODEL`)), 'from-repo');
  assert.equal(envValue(text, adoptedKey(f.maps, `${LEGACY_ENV}_PROVIDER`)), 'anthropic');
  // The comment the source `.env` carried is still there: the merge rewrites entries, nothing else.
  assert.match(text, /# the legacy data \.env/);
});

test('a retired spelling is skipped as the data dir it renames to', (t) => {
  const f = fixture(t, { repoEnv: `${LEGACY_ENV}_DATA_DIR=/nowhere\n` });
  const plan = planEnvAdoption({ layout: layoutOf(f), maps: f.maps });
  // MEMDA_DATA_DIR reaches MEMDA_DATA_DIR through brand.js's own table, so it is a data-dir key.
  assert.equal(plan.writes.length, 0);
  assert.equal(plan.skipped.length, 1);
  assert.equal(plan.skipped[0].key, `${LEGACY_ENV}_DATA_DIR`);
  assert.match(plan.skipped[0].reason, /data-dir/);
});

test('dataDirKeySet covers both canonical names and the retired spellings brand.js declares', () => {
  const names = dataDirKeySet({ legacy: LEGACY });
  assert.ok(names.has(LEGACY.brainDataDirEnv));
  assert.ok(names.has('CTM_DATA_DIR'));
  for (const [from, to] of Object.entries(LEGACY.retiredEnvNames)) {
    if (names.has(to)) assert.ok(names.has(from), `${from} should reach ${to}`);
  }
});

// -------------------------------------------------------------------------------------------------
// The process environment is not a setting.
// -------------------------------------------------------------------------------------------------

test('a PATH= in the unit is skipped and reported, never written', async (t) => {
  const f = fixture(t, {
    repoEnv: `${LEGACY_ENV}_MODEL=fixture-model-1\n`,
    unitEnvironment: ['PATH=/usr/bin:/bin', 'LANG=en_US.UTF-8', 'LC_ALL=en_US.UTF-8', 'HOME=/root', 'XDG_RUNTIME_DIR=/run/user/0'],
  });
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: f.machineHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const text = fs.readFileSync(targetEnv(f.toHome), 'utf8');
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'HOME', 'XDG_RUNTIME_DIR']) {
    assert.equal(envKeys(text).includes(key), false, `${key} must not be carried`);
    const skipped = result.envSkipped.find((item) => item.key === key);
    assert.ok(skipped, `envSkipped does not name ${key}`);
    assert.match(skipped.reason, /process environment/);
  }
  assert.ok(result.envAdopted.some((item) => item.key === adoptedKey(f.maps, `${LEGACY_ENV}_MODEL`)));
  assert.equal(result.envAdopted.some((item) => PROCESS_ENV_KEYS.includes(item.key)), false);
  assert.equal(isProcessEnvKey('LC_MESSAGES'), true);
  assert.equal(isProcessEnvKey(`${LEGACY_ENV}_MODEL`), false);
});

// A migrated home is an upgrade, never a fresh install: the fresh-install
// marker the first-.env writers add turns repo trust on at a never-booted home's first boot, so it is
// neither adopted from the service env nor carried in the transformed data `.env`.
test('the fresh-install marker is never carried: skipped from the service env, dropped from the data .env', async (t) => {
  const f = fixture(t, {
    repoEnv: `${LEGACY_ENV}_MODEL=fixture-model-1\nCTM_REPO_TRUST_FIRST_RUN=1\n`,
    dataEnv: `# the legacy data .env\nCTM_REPO_TRUST_FIRST_RUN=1\n${LEGACY_ENV}_PROVIDER=anthropic\n`,
  });
  const plan = planEnvAdoption({ layout: layoutOf(f), maps: f.maps });
  assert.equal(plan.writes.some((item) => item.key === 'CTM_REPO_TRUST_FIRST_RUN'), false);
  assert.match(plan.skipped.find((item) => item.key === 'CTM_REPO_TRUST_FIRST_RUN').reason, /fresh-install marker/);

  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: f.machineHome, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const text = fs.readFileSync(targetEnv(f.toHome), 'utf8');
  assert.equal(envKeys(text).includes('CTM_REPO_TRUST_FIRST_RUN'), false, text);
  assert.match(text, /# migrated: fresh-install marker dropped: CTM_REPO_TRUST_FIRST_RUN=\r?\n/, 'the dropped line keeps its name, never its value');
  assert.ok(result.envSkipped.some((item) => item.key === 'CTM_REPO_TRUST_FIRST_RUN'));
  assert.equal(result.envAdopted.some((item) => item.key === 'CTM_REPO_TRUST_FIRST_RUN'), false);
  assert.equal(envValue(text, adoptedKey(f.maps, `${LEGACY_ENV}_PROVIDER`)), 'anthropic', 'the rest of the data .env is carried');
});

// -------------------------------------------------------------------------------------------------
// The module-level contract: a pure plan plus a pure merge.
// -------------------------------------------------------------------------------------------------

test('planEnvAdoption is a pure function of (layout env, maps)', (t) => {
  const f = fixture(t, { repoEnv: `${LEGACY_ENV}_PROVIDER=anthropic\n` });
  const layout = layoutOf(f);
  const first = planEnvAdoption({ layout, maps: f.maps });
  const second = planEnvAdoption({ layout, maps: f.maps });
  assert.deepEqual(second, first);
  assert.deepEqual(first.writes.map((item) => item.key), [adoptedKey(f.maps, `${LEGACY_ENV}_PROVIDER`)]);
});

test('the adopted env is written with the run mapPath: a path value is path-mapped, a secret is not', (t) => {
  const f = fixture(t, {});
  // <legacy home>/data/skills.json is the home-pair input: the path value must map to the target.
  // (The fixture is built first because the path it maps FROM is the fixture's own source root.)
  const skills = path.join(f.sourceRoot, DATA_DIR_NAME, 'skills.json');
  write(f.repoEnvPath, [`${LEGACY_ENV}_SKILL_CONFIG=${skills}`, `${SECRET_KEY}=${FAKE_SECRET}`, ''].join('\n'));
  const plan = planEnvAdoption({ layout: layoutOf(f), maps: f.maps });
  const canonical = LEGACY.retiredEnvNames[`${LEGACY_ENV}_SKILL_CONFIG`]; // brand.js retiredEnvNames maps the old spelling
  assert.ok(canonical, 'the brand maps the retired spelling to a canonical name');
  const name = f.maps.mapName(canonical);
  assert.equal(plan.writes.find((item) => item.key === name).value, f.maps.mapPath(skills));
  assert.notEqual(f.maps.mapPath(skills), skills, 'the fixture path is under the legacy home, so it maps');
  assert.equal(plan.adopted.find((item) => item.key === name).renamedFrom, `${LEGACY_ENV}_SKILL_CONFIG`);
  assert.equal(plan.writes.find((item) => item.key === adoptedKey(f.maps, SECRET_KEY)).value, FAKE_SECRET);
  // And applyEnvAdoption writes exactly what the plan says, with the file owner-only.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-env-apply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const written = applyEnvAdoption(plan, { targetDataDir: dir, fs });
  assert.equal(written.file, path.join(dir, '.env'));
  assert.equal(fs.readFileSync(written.file, 'utf8'), `${plan.writes.map((item) => `${item.key}=${item.value}`).join('\n')}\n`);
  assert.equal(fs.statSync(written.file).mode & 0o777, 0o600);
});

test('applyEnvAdoption is a no-op with nothing to write, and creates the file otherwise', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-env-apply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(applyEnvAdoption({ writes: [] }, { targetDataDir: dir, fs }), { file: null, written: [] });
  assert.equal(fs.existsSync(path.join(dir, '.env')), false);
  const written = applyEnvAdoption({ writes: [{ key: `${LEGACY_ENV}_MODEL`, value: 'm' }] }, { targetDataDir: dir, fs });
  assert.deepEqual(written.written, [{ key: `${LEGACY_ENV}_MODEL`, action: 'appended' }]);
  assert.equal(fs.readFileSync(written.file, 'utf8'), `${LEGACY_ENV}_MODEL=m\n`);
});

test('a run against a home that is not this machine\'s reads no service definition at all', async (t) => {
  const f = fixture(t, { repoEnv: `${LEGACY_ENV}_MODEL=fixture-model-1\n` });
  // `homedir` names a DIFFERENT machine home, so the fixture unit is not discovered: nothing is
  // adopted, and above all nothing of the operator's own `.env` is read.
  const elsewhere = path.join(f.base, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  const result = await runMigrate({ from: f.sourceRoot, home: f.toHome, homedir: elsewhere, platform: 'linux', log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.deepEqual(result.source.envSources, []);
  assert.deepEqual(result.envAdopted, []);
  assert.deepEqual(result.envSkipped, []);
  assert.equal(fs.existsSync(targetEnv(f.toHome)), false, 'nothing was written');
});
