'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');
// @test-inputs: ../lib/migrate/pinned-defaults.js ../lib/migrate/layout-source.js

// The pinned legacy defaults, read from the LEGACY SERVICE DEFINITION (plus the hub
// finding): on the hub install there is no data-dir `.env` at all — the pin lives in the service
// definition, the launchd plist's `EnvironmentVariables` (a macOS install) or the systemd unit's
// `Environment=` (a linux one) — and the probe used to read only the `.env`, so it refused the plan
// with "telemetry/feedback default could not be determined; pass --legacy-source".
//
// PRECEDENCE (the reason it is not simply "read both"): the product's own dotenv loader assigns a
// `.env` value ONLY when the name is not already in the environment --
//   packages/ctm/server/init/01.js:16   `if (match && !process.env[match[1]])`
//   packages/ctm/bin/ctm-service-entry.js:30  `if (!match || process.env[match[1]]) continue;`
// — and the service definition sets those names BEFORE the process starts. So the value the legacy
// process actually saw is the SERVICE DEFINITION's, and that is the one this probe must pin. An empty
// service-definition value is the one exception (`!''` is true), so it does not shadow the file.
//
// What this file pins: the hub shape (plist only, and the systemd twin), the precedence against a
// `.env` that disagrees, the per-item `source` field that names where each value came from
// (`explicit-unit` vs `explicit`), the UNCHANGED refusal when neither source states a setting, and
// `--legacy-source` still being the override.
//
// SAFETY: every fixture is SYNTHETIC and lives under fs.mkdtempSync(os.tmpdir()) — never ~/.memda,
// ~/.local/state/ctm-memda or any real data home; no service, no socket, no port. Every scenario runs
// under BOTH brand pairs (tools and the oss export's memda -> memda map), exactly as
// migrate-brand-read-classes.test.js:57-61 builds them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir, stoppedCheckout } = require('./helpers');

// brand.js CURRENT as the oss export leaves it (the export's own rename: Memda x5, MEMDA x3, memda
// x4), position-aligned with LEGACY.spellings.
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

// The two brand pairs every scenario runs under: the identity (tools) and the export's map, injected.
const PAIRS = [
  { label: 'tools', brand: { legacy: LEGACY, current: CURRENT } },
  { label: 'export', brand: { legacy: LEGACY, current: EXPORT_CURRENT } },
];

// The legacy install's own product directory and the flag id, taken from brand.js so they stay the
// LEGACY spellings in both trees (the tree being read is a legacy checkout in every build).
const LEGACY_PRODUCT_DIR = LEGACY.spellings[8];
const FLAG_ID = `${LEGACY.spellings[11]}_${LEGACY.spellings[11]}_telemetry`;
const LEGACY_TELEMETRY_URL = `${LEGACY.spellings[11].toUpperCase()}_TELEMETRY_URL`;

// The LEGACY service definition's own names and paths, from brand.js (both are inside its keep block,
// so they name the legacy service in both builds) under the legacy HOME the run already reads.
const PLIST_DIR_REL = path.join('Library', 'LaunchAgents');
const UNIT_DIR_REL = path.join('.config', 'systemd', 'user');

// The pin the hub install carries, and the `.env` twin it must win against. Both hosts are reserved
// (`.invalid`, RFC 2606); nothing here is ever dialled.
const UNIT_TELEMETRY_URL = 'https://unit.example.invalid/ingest';
const UNIT_FEEDBACK_URL = 'https://unit.example.invalid/submit';
const FILE_TELEMETRY_URL = 'https://file.example.invalid/ingest';
const FILE_FEEDBACK_URL = 'https://file.example.invalid/submit';
const EXPLICIT_REFUSAL = 'telemetry/feedback default could not be determined; pass --legacy-source <legacy checkout>';

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
};

// Hermetic TMPDIR (the same hardening migrate-sessions-index-fold.test.js:162-178 and
// migrate-identity-report.test.js:70-89 carry). The migrator run's stale-staging sweep PROBES THE
// SYSTEM TEMP DIR with the real fs (`run-staging.js` `staleCandidates()`: "The system temp dir is
// PROBED with the real fs, not the caller's seam") and REFUSES a `.migrate-stage-*` candidate it
// cannot prove stale. Under the runner every test file in the run shares ONE TMPDIR (the run root
// the test runner's env helper points TMPDIR/TMP/TEMP at), so a sibling file's DRY RUN -- whose `mkdtemp`
// root is brief and whose owner marker lands only just after it, leaving no pid in the name either --
// is a candidate here and fails a run that has nothing to do with it. Pointing TMPDIR at a dir inside
// this fixture's own `base` (set here, restored in `t.after`, never at module top level) makes every
// candidate the sweep can find this run's own. It also stops this file leaking stage roots for others.
//
// Saved ONCE per test context: a test builds more than one fixture (test (d) builds two), and each
// fixture removes its own `base` in its `t.after` -- so a per-CALL restore would put TMPDIR back to
// the PREVIOUS fixture's already-deleted private dir (node:test runs `after` hooks in registration
// order, so the last restore wins). The next fixture's `mkdtemp(os.tmpdir())` would then throw ENOENT.
// The WeakMap keeps the runner's own TMPDIR as the single value every fixture in the test restores to.
const TMPDIR_RESTORE = new WeakMap();
function privateTmpdir(t, base) {
  const dir = path.join(base, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  if (!TMPDIR_RESTORE.has(t)) {
    TMPDIR_RESTORE.set(t, process.env.TMPDIR);
    t.after(() => {
      const saved = TMPDIR_RESTORE.get(t);
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    });
  }
  process.env.TMPDIR = dir;
  return dir;
}

// Every assignment of a `.env`, in file order: `{ key: value }` with the value unquoted.
function readDotenv(file) {
  const out = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r\n|\n|\r/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const quote = m[2][0];
    const value = m[2].length >= 2 && (quote === '"' || quote === "'") && m[2].endsWith(quote) ? m[2].slice(1, -1) : m[2];
    if (!out.has(m[1])) out.set(m[1], value);
  }
  return out;
}

// A launchd plist carrying `EnvironmentVariables`, the shape the legacy install's own service
// definition has on macOS.
function writePlist(home, pairs) {
  const dict = pairs.map(([key, value]) => `<key>${key}</key><string>${value}</string>`).join('');
  write(path.join(home.fromHome, PLIST_DIR_REL, `${LEGACY.serviceLabel}.plist`),
    `<?xml version="1.0" encoding="UTF-8"?>\n<dict>\n<key>Label</key><string>${LEGACY.serviceLabel}</string>\n`
    + `<key>EnvironmentVariables</key>\n<dict>${dict}</dict>\n</dict>\n`);
}

// The systemd twin: a user unit holding `Environment=` assignments.
function writeUnit(home, pairs) {
  write(path.join(home.fromHome, UNIT_DIR_REL, LEGACY.serviceUnit),
    ['[Service]', ...pairs.map(([key, value]) => `Environment=${key}=${value}`), ''].join('\n'));
}

// A fake legacy install: <base>/alice/.memda (the legacy HOME `fromHome` + its data/) and <base>/bob
// as the run's own HOME. `env` is the legacy data dir's `.env` (null: the hub install has none).
function fixture(t, { env = null } = {}) {
  const base = tmpDir(t, 'migrate-pins-unit-env-');
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir() before the first write');
  // AFTER the assertion above (which reads os.tmpdir() and must still see the real one) and BEFORE the
  // migrator runs, so the run's stale-staging sweep only ever finds this fixture's own candidates.
  privateTmpdir(t, base);
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(toHome, { recursive: true });
  write(path.join(dataDir, 'vapid.json'), '{ "publicKey": "PUB", "privateKey": "PRIV" }\n');
  write(path.join(dataDir, 'config.json'), '{\n  "port": 3456\n}\n');
  write(path.join(dataDir, 'usage-journals', '2026.jsonl'), '{"t":1}\n');
  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  if (env !== null) write(path.join(dataDir, '.env'), env);
  return { base, from: sourceRoot, fromHome, home: toHome, dataDir, sourceRoot };
}

// The legacy install's own checkout, as `--legacy-source` takes it (the product directory, a
// package.json, and an owner overlay that turns the telemetry flag on).
function legacyTree(base, { overlay = { [FLAG_ID]: true } } = {}) {
  const dir = path.join(base, 'legacy-repo');
  write(path.join(dir, LEGACY_PRODUCT_DIR, 'package.json'), '{ "name": "legacy" }\n');
  if (overlay) write(path.join(dir, LEGACY_PRODUCT_DIR, 'lib', 'feature-defaults.owner.json'), `${JSON.stringify(overlay, null, 2)}\n`);
  return dir;
}

const setting = (result, name) => result.pinnedDefaults.find((item) => item.setting === name);
const targetEnv = (home, current) => path.join(home, current.homeDirName, 'data', '.env');
const targetRoot = (home, current) => path.join(home, current.homeDirName);

// The apply-only system seams, faked: a test never reaches this machine's real service layer.
const FAKE_INTEGRATIONS = Object.freeze({
  planIntegrations: () => ({ items: [], refusals: [] }),
  applyIntegrations: () => ({ applied: [], backedUp: [] }),
});
const FAKE_SERVICE = Object.freeze({ startService: async () => ({ running: true, pid: 4242, port: 1 }) });
const FAKE_EXEC = (file, args = []) => {
  if (file === 'launchctl' && args[0] === 'print') return { status: 1, stdout: '', stderr: '' };
  if (file === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: 'inactive\n', stderr: '' };
  return { status: 0, stdout: '', stderr: '' };
};

async function migrate(t, home, brand, extra = {}) {
  const result = await runMigrate({ from: home.from, home: home.home, brand, log: () => {}, ...extra });
  assert.equal(result.exitCode, 0, `the run must succeed: ${JSON.stringify(result.refusals)}`);
  return result;
}

const applyOptions = (home, brand, extra = {}) => ({
  from: home.from,
  home: home.home,
  brand,
  verb: 'apply',
  homedir: home.home,
  integrations: FAKE_INTEGRATIONS,
  service: FAKE_SERVICE,
  serviceDeps: {},
  exec: FAKE_EXEC,
  log: () => {},
  ...stoppedCheckout(path.dirname(home.home)),
  ...extra,
});

for (const { label, brand } of PAIRS) {
  const maps = createMaps({ legacy: brand.legacy, current: brand.current });
  const NAME = (current) => maps.mapName(current);

  // (a) the hub shape: the pin is in the launchd plist's EnvironmentVariables and there is no `.env`.
  test(`[${label}] the hub shape: a pin that lives only in the launchd plist resolves, with no --legacy-source`, async (t) => {
    const home = fixture(t);
    writePlist(home, [
      ['MEMDA_TELEMETRY', '1'],
      ['MEMDA_TELEMETRY_URL', UNIT_TELEMETRY_URL],
      ['MEMDA_FEEDBACK_URL', UNIT_FEEDBACK_URL],
    ]);
    const result = await runMigrate(applyOptions(home, brand));

    assert.equal(result.exitCode, 0, result.refusals.join(' | '));
    assert.deepEqual(result.refusals, []);
    const env = readDotenv(targetEnv(home.home, brand.current));
    assert.equal(env.get(NAME('MEMDA_TELEMETRY')), '1');
    assert.equal(env.get(NAME('MEMDA_TELEMETRY_URL')), UNIT_TELEMETRY_URL);
    assert.equal(env.get(NAME('MEMDA_FEEDBACK_URL')), UNIT_FEEDBACK_URL);
    // The per-item `source` names the service definition, not the tree and not an assumption.
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'explicit-unit');
    assert.equal(setting(result, 'MEMDA_FEEDBACK_URL').source, 'explicit-unit');
    assert.equal(setting(result, 'MEMDA_TELEMETRY').wroteTo, targetEnv(home.home, brand.current));
    // A URL the service definition states verbatim needs no --host-map: nothing was refused.
    assert.equal(result.telemetryEndpoint, UNIT_TELEMETRY_URL);
    assert.ok(!result.pinnedDefaultNotes.some((note) => /assuming/.test(note)), result.pinnedDefaultNotes.join(' | '));
  });

  // (b) the same pin in a systemd unit's Environment=.
  test(`[${label}] the same pin in a systemd unit's Environment= is read too`, async (t) => {
    const home = fixture(t);
    writeUnit(home, [
      ['MEMDA_TELEMETRY', 'true'],
      ['MEMDA_TELEMETRY_URL', UNIT_TELEMETRY_URL],
      ['CTM_FEEDBACK_URL', UNIT_FEEDBACK_URL],
    ]);
    const result = await runMigrate(applyOptions(home, brand));

    assert.equal(result.exitCode, 0, result.refusals.join(' | '));
    const env = readDotenv(targetEnv(home.home, brand.current));
    // The canonical `1` is pinned whatever truthy spelling the unit used (the existing flag rule).
    assert.equal(env.get(NAME('MEMDA_TELEMETRY')), '1');
    assert.equal(env.get(NAME('MEMDA_TELEMETRY_URL')), UNIT_TELEMETRY_URL);
    assert.equal(env.get('CTM_FEEDBACK_URL'), UNIT_FEEDBACK_URL);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'explicit-unit');
    assert.equal(setting(result, 'CTM_FEEDBACK_URL').source, 'explicit-unit');
  });

  // (c) both present and disagreeing: the service definition wins, per key, and the source says so.
  test(`[${label}] a value in BOTH the .env and the service definition resolves to the service definition's`, async (t) => {
    const home = fixture(t, { env: `MEMDA_TELEMETRY=0\nMEMDA_TELEMETRY_URL=${FILE_TELEMETRY_URL}\nMEMDA_FEEDBACK_URL=${FILE_FEEDBACK_URL}\n` });
    writePlist(home, [['MEMDA_TELEMETRY', '1'], ['MEMDA_TELEMETRY_URL', UNIT_TELEMETRY_URL]]);
    const result = await runMigrate(applyOptions(home, brand));

    assert.equal(result.exitCode, 0, result.refusals.join(' | '));
    const env = readDotenv(targetEnv(home.home, brand.current));
    // The flag and the telemetry endpoint come from the plist; the plist says nothing about feedback,
    // so that one comes from the `.env` — per key, never per file.
    assert.equal(env.get(NAME('MEMDA_TELEMETRY')), '1');
    assert.equal(env.get(NAME('MEMDA_TELEMETRY_URL')), UNIT_TELEMETRY_URL);
    assert.equal(env.get(NAME('MEMDA_FEEDBACK_URL')), FILE_FEEDBACK_URL);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'explicit-unit');
    assert.equal(setting(result, 'MEMDA_FEEDBACK_URL').source, 'explicit');
    // The telemetry endpoint is not an `items` row: it is reported as `telemetryEndpoint`.
    assert.equal(result.telemetryEndpoint, UNIT_TELEMETRY_URL);
  });

  test(`[${label}] a .env-only pin still reads as 'explicit' (the service definition is silent)`, async (t) => {
    const home = fixture(t, { env: `MEMDA_TELEMETRY=1\nMEMDA_TELEMETRY_URL=${FILE_TELEMETRY_URL}\nCTM_FEEDBACK_URL=${FILE_FEEDBACK_URL}\n` });
    writePlist(home, [['UNRELATED_SETTING', 'x']]);
    const result = await runMigrate(applyOptions(home, brand));

    assert.equal(result.exitCode, 0, result.refusals.join(' | '));
    assert.equal(readDotenv(targetEnv(home.home, brand.current)).get(NAME('MEMDA_TELEMETRY_URL')), FILE_TELEMETRY_URL);
    assert.equal(result.telemetryEndpoint, FILE_TELEMETRY_URL);
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'explicit');
  });

  // (d) neither source states the settings: the refusal is the existing one, unchanged.
  test(`[${label}] neither a .env nor a service definition: the refusal text is unchanged`, async (t) => {
    const home = fixture(t);
    const result = await runMigrate(applyOptions(home, brand));

    assert.equal(result.exitCode, 1);
    assert.ok(result.refusals.includes(EXPLICIT_REFUSAL), result.refusals.join(' | '));
    assert.equal(fs.existsSync(targetRoot(home.home, brand.current)), false, 'nothing was written');
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'assumed-default');
    assert.equal(setting(result, 'MEMDA_FEEDBACK_URL').source, 'assumed-default');
    // The same run with an empty service definition present refuses identically.
    const home2 = fixture(t);
    writeUnit(home2, [['UNRELATED_SETTING', 'x']]);
    const result2 = await runMigrate(applyOptions(home2, brand));
    assert.equal(result2.exitCode, 1);
    assert.ok(result2.refusals.includes(EXPLICIT_REFUSAL), result2.refusals.join(' | '));
  });

  // (e) --legacy-source is still the override: it answers what neither the .env nor the unit does,
  // and it never displaces a value the service definition states.
  test(`[${label}] --legacy-source is still the override for the tree's defaults`, async (t) => {
    const home = fixture(t);
    const source = legacyTree(home.base);
    const result = await migrate(t, home, brand, { legacySource: source });

    assert.equal(setting(result, 'MEMDA_TELEMETRY').value, '1');
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'legacy-overlay');
    assert.equal(result.legacySource.via, 'flag');
  });

  test(`[${label}] --legacy-source never displaces a value the service definition states`, async (t) => {
    const home = fixture(t);
    // A tree whose manifest declares the flag OFF: the unit's explicit value is still what won.
    const source = legacyTree(home.base, { overlay: null });
    write(path.join(source, LEGACY_PRODUCT_DIR, 'lib', 'feature-manifest.js'),
      `'use strict';\nmodule.exports = [\n  { id: "${FLAG_ID}", env: "MEMDA_TELEMETRY", defaultOn: false },\n];\n`);
    writeUnit(home, [['MEMDA_TELEMETRY', '1'], ['MEMDA_TELEMETRY_URL', UNIT_TELEMETRY_URL]]);
    const result = await migrate(t, home, brand, { legacySource: source });

    assert.equal(setting(result, 'MEMDA_TELEMETRY').value, '1');
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'explicit-unit');
    assert.equal(result.telemetryEndpoint, UNIT_TELEMETRY_URL);
  });

  // The systemd EnvironmentFile= rule reaches the probe too: a unit whose EnvironmentFile= names a
  // file wins over its own inline Environment= (systemd applies the file last).
  test(`[${label}] a unit EnvironmentFile= value beats the unit's own Environment= for the same name`, async (t) => {
    const home = fixture(t);
    const envFile = path.join(home.base, 'unit-env-file');
    write(envFile, `MEMDA_TELEMETRY=1\nMEMDA_TELEMETRY_URL=${UNIT_TELEMETRY_URL}\nMEMDA_FEEDBACK_URL=${UNIT_FEEDBACK_URL}\n`);
    write(path.join(home.fromHome, UNIT_DIR_REL, LEGACY.serviceUnit),
      ['[Service]', `EnvironmentFile=${envFile}`, 'Environment=MEMDA_TELEMETRY=0', ''].join('\n'));
    const result = await runMigrate(applyOptions(home, brand));

    assert.equal(result.exitCode, 0, result.refusals.join(' | '));
    assert.equal(readDotenv(targetEnv(home.home, brand.current)).get(NAME('MEMDA_TELEMETRY')), '1');
    assert.equal(setting(result, 'MEMDA_TELEMETRY').source, 'explicit-unit');
  });
}

// Brand-free unit checks for the reader this change added to layout-source.js.
test('readServiceUnitEnv returns the unit/plist assignments in service-application order', (t) => {
  const { readServiceUnitEnv } = require('../lib/migrate/layout-source');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pins-unit-reader-'));
  // This reader never runs the migrator, so it cannot itself hit the sweep -- hardened anyway so the
  // file has NO fixture left on the shared run TMPDIR, and a future migrator call added here is covered.
  privateTmpdir(t, base);
  const home = path.join(base, 'home');
  const unit = path.join(home, UNIT_DIR_REL, LEGACY.serviceUnit);
  const plist = path.join(home, PLIST_DIR_REL, `${LEGACY.serviceLabel}.plist`);
  const envFile = path.join(home, 'unit.env');
  write(envFile, 'FROM_FILE=2\nSHARED=file\n');
  write(unit, ['[Service]', `EnvironmentFile=${envFile}`, 'Environment=SHARED=inline', 'Environment=FROM_INLINE=3', ''].join('\n'));
  write(plist, ['<?xml version="1.0"?>', '<dict><key>EnvironmentVariables</key>',
    `<dict><key>SHARED</key><string>plist</string><key>FROM_PLIST</key><string>4</string></dict>`, '</dict>'].join('\n'));

  const { pairs, envSources } = readServiceUnitEnv({ home, unitPath: unit, plistPath: plist, fsImpl: fs });
  // Highest precedence first: the EnvironmentFile= files (each read last-assignment-first, systemd's
  // own rule — so a name the file repeats keeps its LAST line), then the plist dict, then Environment=.
  const first = (key) => (pairs.find((pair) => pair.key === key) || {}).value;
  assert.equal(first('SHARED'), 'file');
  assert.equal(first('FROM_FILE'), '2');
  assert.equal(first('FROM_PLIST'), '4');
  assert.equal(first('FROM_INLINE'), '3');
  assert.deepEqual(pairs.map((pair) => pair.key), ['SHARED', 'FROM_FILE', 'SHARED', 'FROM_PLIST', 'SHARED', 'FROM_INLINE']);
  assert.deepEqual(envSources.map((entry) => entry.kind), ['unit', 'plist', 'unit-env-file']);
  // A home with neither file answers nothing at all (never an error).
  assert.deepEqual(readServiceUnitEnv({ home, unitPath: null, plistPath: null, fsImpl: fs }), { pairs: [], envSources: [] });
  fs.rmSync(base, { recursive: true, force: true });
});
