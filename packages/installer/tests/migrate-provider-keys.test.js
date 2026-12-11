'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The migrator's half: the provider-key FILE and the sealed provider credentials.
//
//   * the key file lives OUTSIDE the brain (`<brain dir>/keys/provider.key`, 32 bytes, dir 0700, file
//     0600) and on a SPLIT install the brain -- and the key beside it -- is under `<home>/live-data`
//     while `<home>/data` holds a 0-byte leftover (layout-source.js). file-classes.json's `keys`
//     rule only ever looked at the root of the walked data dir, so a split home's key was never
//     carried and every migrated credential became unopenable. The carry resolves its source the SAME
//     way the brain did and writes it beside the TARGET brain.
//   * both AAD labels are BUILT from ./brand.js's own fields (stateDirId, the bare brand slug), never
//     from a literal: the export renames every brand spelling it ships, so a literal would collapse
//     the two labels into one and the migrator could no longer open what the legacy build sealed.
//
// Driven the way tests/migrate-cli.test.js drives the migrator: a real `runMigrate` over a SYNTHETIC
// home, with the NON-identity brand pair the oss export produces, so the re-seal is observable (in
// tools the pair is the identity and every row would read alreadyCurrent). The source home is built
// twice: FLAT (brain + keys under data/) and SPLIT (a 0-byte brain stub in data/, the real brain and
// the key under live-data/).
//
// Safety: the fixture is SYNTHETIC, under fs.mkdtempSync(os.tmpdir()) and asserted to be there before
// the first write. No real data home, no port, no service, no network. No test prints a key, a hash or
// a credential; the assertions only ever compare counts, modes, booleans and bytes in memory.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const {
  planProviderKeys, applyProviderKeys, repairProviderKeys, readoptKeyPath,
  sealLabel, sealValue, openValue, formatProviderKeys, parseKeyBytes, providerKeyPath, CODES,
} = require('../lib/migrate/provider-keys');
const { tmpDir } = require('./helpers');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMN_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8');
const FILE_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8');
// The product's own module, the one place the label is really used (see productWithCurrentLabel).
// Addressed as a MODULE SPECIFIER, never as a spelled-out path: the export rewrites module specifiers
// for the layout it moves (the export's own path-literal table), so this stays right in the destination
// -- and layout-literal-lint reads a `path.join` of the same segments as a layout literal.

// The NON-identity brand pair (the export's), built as tests/migrate-readopt.test.js builds it: the
// export renames CURRENT, never LEGACY.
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

// The manifest is keyed by CURRENT names, i.e. by the name the EXPORT gives the brain file.
const PROVIDER_COLUMNS = Object.keys(MANIFESTS.columns.dbs[EXPORT_CURRENT.brainDbFile].tables.model_providers);

// The scratch key every fixture is sealed with, and the invented credentials it protects. Neither is
// ever written to a report: the assertions compare them in memory only.
const KEY = crypto.randomBytes(32);
const PLAINTEXTS = ['sk-example-one', 'sk-example-two', 'sk-example-three'];

const write = (file, content, mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
};

// Every path under `root` with its sha256 and mode: the proof that the LEGACY home was not touched.
function treeState(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out.push(`${path.relative(root, full)}/ ${stat.mode & 0o777}`);
        walk(full);
      } else {
        out.push(`${path.relative(root, full)} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stat.mode & 0o777}`);
      }
    }
  };
  walk(root);
  return out.join('\n');
}

// A synthetic legacy home in one of the two real layouts, plus the HOME the migration writes into.
//
//   flat   <src home>/data/<brain>, <src home>/data/keys/provider.key
//   split  <src home>/data/<brain> is a 0-BYTE leftover and <src home>/live-data/<brain> is the real
//          brain, with <src home>/live-data/keys/provider.key beside it (the shape: the legacy
//          service pins MEMDA_DATA_DIR=<home>/live-data, and the walked data dir holds only the
//          leftover)
function fixture(t, { layout = 'flat', sealedRows = true, keyFile = true, brainRows = true } = {}) {
  const base = tmpDir(t, 'migrate-provider-keys-');
  // SAFETY (assertion-level): a fixture root is always under os.tmpdir().
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'bob');
  const sourceRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const brainDir = layout === 'split' ? path.join(sourceRoot, 'live-data') : dataDir;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  // The legacy .env's two default-changed settings: a run reads them rather than assuming.
  fs.writeFileSync(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  const brainPath = path.join(brainDir, LEGACY.brainDbFile);
  if (layout === 'split') fs.writeFileSync(path.join(dataDir, LEGACY.brainDbFile), '');
  if (brainRows) {
    const brain = new DatabaseSync(brainPath);
    brain.exec(`CREATE TABLE model_providers (${PROVIDER_COLUMNS.map((name) => (name === 'id' ? 'id TEXT PRIMARY KEY' : `"${name}" TEXT`)).join(', ')})`);
    const insert = brain.prepare(`INSERT INTO model_providers (${PROVIDER_COLUMNS.map((c) => `"${c}"`).join(',')}) VALUES (${PROVIDER_COLUMNS.map(() => '?').join(',')})`);
    const row = (id, apiKey) => {
      const values = Object.fromEntries(PROVIDER_COLUMNS.map((name) => [name, null]));
      Object.assign(values, { id, name: `provider-${id}`, type: 'anthropic', api_key_encrypted: apiKey });
      insert.run(...PROVIDER_COLUMNS.map((name) => values[name]));
    };
    // Two rows sealed the LEGACY way (what a legacy build wrote), one legacy plaintext row (the
    // dual-read shape), and one corrupted `v1:` row that opens under neither label.
    if (sealedRows) {
      row('p1', sealValue(sealLabel(BRAND, 'legacy'), PLAINTEXTS[0], KEY));
      row('p2', sealValue(sealLabel(BRAND, 'legacy'), PLAINTEXTS[1], KEY));
      row('p4', `${'v1:'}${Buffer.alloc(12, 7).toString('base64')}:${crypto.randomBytes(16).toString('base64')}:${crypto.randomBytes(24).toString('base64')}`);
    }
    row('p3', PLAINTEXTS[2]);
    brain.close();
  }
  if (keyFile) write(providerKeyPath(brainDir), KEY, 0o600);
  if (fs.existsSync(path.dirname(providerKeyPath(brainDir)))) fs.chmodSync(path.dirname(providerKeyPath(brainDir)), 0o700);
  write(path.join(sourceRoot, 'live-data', 'state.json'), '{ "ok": true }\n');
  return { base, fromHome, toHome, sourceRoot, dataDir, brainDir, brainPath, from: sourceRoot, home: toHome };
}

const targetBrain = (f) => path.join(f.toHome, EXPORT_CURRENT.homeDirName, 'data', EXPORT_CURRENT.brainDbFile);
const targetKey = (f) => path.join(f.toHome, EXPORT_CURRENT.homeDirName, 'data', 'keys', 'provider.key');

function storedRows(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return new Map(db.prepare('SELECT id, api_key_encrypted FROM model_providers ORDER BY id').all()
      .map((row) => [row.id, row.api_key_encrypted]));
  } finally {
    db.close();
  }
}

// The PRODUCT's own opener, running under the CURRENT brand's label: the migrator's claim is that a row
// re-sealed here opens under the label the CURRENT brand computes, so the check runs the product's code
// with its AAD literal equal to that label. Which label the tree's own build spells is a property of the
// LAYOUT, not of this test: tools ships the legacy spelling (so the literal is REWRITTEN to the current
// one), while the export has already renamed it (so the source is used AS IS). The source is read and
// matched either way; a source that spells NEITHER label is a real drift and fails loudly here rather
// than silently falling back to this module's own openValue. The file is absent in a tree that does not
// ship it -- then the same claim is checked through this module's own openValue, and the test says so.
function productSourcePath() {
  try {
    return require.resolve('@memda/shared/provider-key-at-rest.js');
  } catch {
    return null; // HANDLE: a tree that does not ship the product module (the installer publishes alone)
  }
}

function productWithCurrentLabel() {
  const file = productSourcePath();
  if (!file) return null;
  const source = fs.readFileSync(file, 'utf8');
  const labelLiteral = (side) => `'${sealLabel(BRAND, side)}'`;
  const current = labelLiteral('current');
  const legacy = labelLiteral('legacy');
  // A tree already spelling the current label (the export renamed it) is used UNSWAPPED; only a source
  // spelling the legacy label is rewritten. A source spelling neither is drift and fails loudly here,
  // never a silent fall back to this module's own opener.
  const compiled = source.includes(current)
    ? source
    : source.includes(legacy)
      ? source.split(legacy).join(current)
      : null;
  if (compiled === null) {
    throw new Error(`the product module spells neither the legacy nor the current provider-key label (${path.relative(__dirname, file)})`);
  }
  const mod = new Module(file, null);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(compiled, file);
  return mod.exports;
}

// One row's plaintext, through the product module when it is there, else through this module.
function openRow(product, stored, key) {
  if (product) return product.openProviderKey(stored, { keySource: { read: () => key } });
  return openValue(sealLabel(BRAND, 'current'), stored, key);
}

// ---- the label ------------------------------------------------------------------------------------

test('the two AAD labels are built from brand.js fields, differ under the export pair, and no literal is pinned', () => {
  assert.equal(sealLabel(BRAND, 'legacy'), `${LEGACY.stateDirId}${'-provider-key-v1'}`);
  assert.equal(sealLabel(BRAND, 'current'), `${EXPORT_CURRENT.stateDirId}${'-provider-key-v1'}`);
  assert.notEqual(sealLabel(BRAND, 'legacy'), sealLabel(BRAND, 'current'), 'the export pair must not collapse the two labels');
  // The pair that SHIPS in this tree (brand.js's own two sides) -- whichever layout this is. Each side
  // is built from that side's own field, so the two labels coincide exactly when the two brands share a
  // stateDirId: true in tools (the shipped pair is the identity, which is why a tools-tree run reads
  // alreadyCurrent) and false in the export, where CURRENT is the real rename of LEGACY.
  const shipped = { legacy: LEGACY, current: CURRENT };
  assert.equal(sealLabel(shipped, 'legacy'), `${LEGACY.stateDirId}${'-provider-key-v1'}`);
  assert.equal(sealLabel(shipped, 'current'), `${CURRENT.stateDirId}${'-provider-key-v1'}`);
  assert.equal(
    sealLabel(shipped, 'legacy') === sealLabel(shipped, 'current'),
    LEGACY.stateDirId === CURRENT.stateDirId,
    'the shipped pair collapses to one label exactly when the two brands share a stateDirId',
  );

  // No brand-spelled label literal in the module: a literal would be renamed by the export and the
  // legacy label would stop matching what the legacy build sealed.
  const source = fs.readFileSync(path.join(MIGRATE_DIR, 'provider-keys.js'), 'utf8');
  for (const slug of [LEGACY.stateDirId, EXPORT_CURRENT.stateDirId]) {
    assert.equal(source.includes(`${slug}-provider-key-v1`), false, `provider-keys.js pins the literal label of "${slug}"`);
  }
  // ... and the labels really are different labels: a value sealed under one does not open under the
  // other, with the same key.
  const sealed = sealValue(sealLabel(BRAND, 'current'), PLAINTEXTS[0], KEY);
  assert.equal(openValue(sealLabel(BRAND, 'current'), sealed, KEY), PLAINTEXTS[0]);
  assert.throws(() => openValue(sealLabel(BRAND, 'legacy'), sealed, KEY), (error) => error.code === CODES.unreadable);
});

test('the key file reader accepts the three shapes the product accepts', () => {
  assert.deepEqual(parseKeyBytes(KEY), KEY);
  assert.deepEqual(parseKeyBytes(KEY.toString('hex')), KEY);
  assert.deepEqual(parseKeyBytes(Buffer.from(KEY.toString('base64'))), KEY);
  assert.throws(() => parseKeyBytes(Buffer.from('too short')), (error) => error.code === CODES.unreadable);
});

// ---- the apply path, both layouts ------------------------------------------------------------------

for (const layout of ['flat', 'split']) {
  test(`${layout} layout: the key is carried beside the target brain and the sealed rows are re-sealed`, async (t) => {
    const f = fixture(t, { layout });
    const before = treeState(f.sourceRoot);
    const logs = [];
    const result = await runMigrate({ from: f.from, home: f.home, brand: BRAND, manifests: MANIFESTS, log: (line) => logs.push(line) });

    assert.equal(result.exitCode, 0, result.refusals.join('\n'));
    assert.equal(result.ok, true);
    assert.equal(result.verify.ok, true, 'verify-dbs still passes: the re-seal runs after it');

    // (a) the key file: beside the TARGET brain, 0600 in a 0700 dir, byte-identical to the source.
    const keyPath = targetKey(f);
    assert.equal(fs.readFileSync(keyPath).equals(KEY), true, 'the carried key is the source key');
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(keyPath)).mode & 0o777, 0o700);
    // ... and nowhere else under the target: the walk skips it, so there is exactly one copy.
    assert.equal(fs.existsSync(path.join(f.toHome, EXPORT_CURRENT.homeDirName, 'live-data', 'keys', 'provider.key')), false);

    // (b) the counts, on the result and in the journal.
    const counts = result.providerKeys;
    assert.deepEqual(counts, {
      carried: 1, verified: true, sealed: 3, resealed: 2, alreadyCurrent: 0, failed: 1, plaintext: 1,
    });
    assert.deepEqual(result.journal.providerKeys, counts);
    assert.equal(logs.join('\n').includes(formatProviderKeys(counts)), true, 'the count line is printed');

    // (c) every sealed row that could be opened now opens under the CURRENT label, with the product's
    // own module (its AAD carrying the current brand's label, swapped there only if this tree's build
    // still spells the legacy one), and its stored bytes really changed.
    const product = productWithCurrentLabel();
    // In a tree that ships the product module it MUST have loaded: the rows below are then opened by the
    // product's own code, whose AAD is the label the current brand gives it.
    if (productSourcePath()) assert.notEqual(product, null, 'the product module must load under the current label');
    const target = storedRows(targetBrain(f));
    const source = storedRows(f.brainPath);
    assert.equal(openRow(product, target.get('p1'), KEY), PLAINTEXTS[0]);
    assert.equal(openRow(product, target.get('p2'), KEY), PLAINTEXTS[1]);
    for (const id of ['p1', 'p2']) {
      assert.notEqual(target.get(id), source.get(id), `${id} was re-sealed, not copied verbatim`);
      assert.equal(target.get(id).startsWith('v1:'), true);
    }
    // The corrupted row is left EXACTLY as it was (counted failed, never half-rewritten).
    assert.equal(target.get('p4'), source.get('p4'));
    // The legacy plaintext row rides through untouched: the product's dual-read handles it.
    assert.equal(target.get('p3'), PLAINTEXTS[2]);

    // (d) the legacy home is not written at all.
    assert.equal(treeState(f.sourceRoot), before, 'the legacy home is byte-identical');

    // (e) nothing that reports carries a key byte or a credential.
    const journalText = fs.readFileSync(path.join(f.toHome, EXPORT_CURRENT.homeDirName, 'migrate', 'journal.json'), 'utf8');
    const reported = `${logs.join('\n')}\n${journalText}\n${JSON.stringify(result)}`;
    for (const secret of [KEY.toString('hex'), KEY.toString('base64'), ...PLAINTEXTS]) {
      assert.equal(reported.includes(secret), false, 'a report must never carry a key byte or a credential');
    }
  });
}

test('a dry run reports the plan counts and writes nothing', async (t) => {
  const f = fixture(t, { layout: 'split' });
  const logs = [];
  const result = await runMigrate({ from: f.from, home: f.home, brand: BRAND, manifests: MANIFESTS, dryRun: true, log: (line) => logs.push(line) });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.deepEqual(result.providerKeys, { carried: 0, verified: false, sealed: 3, resealed: 0, alreadyCurrent: 0, failed: 0, plaintext: 1 });
  assert.equal(fs.existsSync(targetKey(f)), false, 'a dry run writes no key file');
  assert.equal(logs.join('\n').includes('provider_keys carried=0 verified=false sealed=3'), true);
});

test('sealed rows with no key file at the resolved source refuse (exit 1) before anything is written', async (t) => {
  for (const layout of ['flat', 'split']) {
    const f = fixture(t, { layout, keyFile: false });
    const before = treeState(f.sourceRoot);
    const result = await runMigrate({ from: f.from, home: f.home, brand: BRAND, manifests: MANIFESTS, log: () => {} });
    assert.equal(result.exitCode, 1, `${layout}: expected a refusal`);
    assert.equal(result.ok, false);
    assert.equal(result.refusals.some((line) => line.startsWith('provider_key_missing:')), true, result.refusals.join('\n'));
    assert.equal(result.refusals.some((line) => line.includes(providerKeyPath(f.brainDir))), true, 'the refusal names the key path it looked for');
    assert.equal(result.partial, false, `${layout}: nothing was written`);
    assert.equal(fs.existsSync(path.join(f.toHome, EXPORT_CURRENT.homeDirName)), false, `${layout}: nothing was created under --home`);
    assert.equal(treeState(f.sourceRoot), before, `${layout}: the legacy home is byte-identical`);
  }
});

test('no key file and no sealed row is nothing to do, not a refusal', async (t) => {
  const f = fixture(t, { layout: 'split', sealedRows: false, keyFile: false });
  const result = await runMigrate({ from: f.from, home: f.home, brand: BRAND, manifests: MANIFESTS, log: () => {} });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  assert.deepEqual(result.providerKeys, { carried: 0, verified: false, sealed: 0, resealed: 0, alreadyCurrent: 0, failed: 0, plaintext: 1 });
  assert.equal(fs.existsSync(targetKey(f)), false);
});

test('a home with no brain at all plans nothing and refuses nothing', async (t) => {
  const f = fixture(t, { layout: 'flat', brainRows: false, keyFile: false });
  const result = await runMigrate({ from: f.from, home: f.home, brand: BRAND, manifests: MANIFESTS, log: () => {} });
  assert.equal(result.providerKeys.sealed, 0);
  assert.equal(result.refusals.some((line) => line.startsWith('provider_key_missing:')), false);
});

// ---- the module's own contract (the plan/apply split the step uses) ---------------------------------

test('planProviderKeys refuses in a split home whose key sits under data/ rather than beside the brain', (t) => {
  const f = fixture(t, { layout: 'split', keyFile: false });
  // The legacy home holds a key -- but in the walked data dir, not beside the real brain.
  write(providerKeyPath(f.dataDir), KEY, 0o600);
  const plan = planProviderKeys({ brainPath: f.brainPath, brand: BRAND, fs });
  assert.equal(plan.ok, false);
  assert.equal(plan.refusals[0].startsWith('provider_key_missing:'), true, plan.refusals.join('\n'));
  assert.equal(plan.sealed, 3);
});

test('applyProviderKeys refuses when the carried key does not verify, and writes nothing else', (t) => {
  const f = fixture(t, { layout: 'flat' });
  const plan = planProviderKeys({ brainPath: f.brainPath, brand: BRAND, fs });
  assert.equal(plan.ok, true);
  const badPlan = { ...plan, key: Buffer.alloc(32, 9) };
  // A source that cannot be read makes the read-back comparison fail: the refusal is the named code.
  const fsImpl = { ...fs, readFileSync: (file, ...rest) => (String(file).endsWith('provider.key') ? Buffer.alloc(32, 1) : fs.readFileSync(file, ...rest)) };
  assert.throws(() => applyProviderKeys({ plan: badPlan, targetDataDir: path.join(f.toHome, 'target-data'), brainFile: null, brand: BRAND, fs: fsImpl }),
    (error) => error.code === CODES.unverified);
});

// ---- readopt ---------------------------------------------------------------------------------------

test('repairProviderKeys carries the key and re-seals in place, then does nothing on a second run', (t) => {
  const f = fixture(t, { layout: 'split' });
  const dataDir = path.join(f.toHome, 'migrated', 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  // An already-migrated copy: the rows are still sealed the LEGACY way and no key was ever carried.
  const copy = new DatabaseSync(path.join(dataDir, EXPORT_CURRENT.brainDbFile));
  copy.exec(`CREATE TABLE model_providers (${PROVIDER_COLUMNS.map((name) => (name === 'id' ? 'id TEXT PRIMARY KEY' : `"${name}" TEXT`)).join(', ')})`);
  copy.prepare('INSERT INTO model_providers (id, api_key_encrypted) VALUES (?,?)').run('p1', sealValue(sealLabel(BRAND, 'legacy'), PLAINTEXTS[0], KEY));
  copy.prepare('INSERT INTO model_providers (id, api_key_encrypted) VALUES (?,?)').run('p2', PLAINTEXTS[2]);
  copy.close();

  // The key is found through the journal's `from` -- the split home's live-data dir.
  const journal = path.join(f.toHome, 'migrated', 'migrate', 'journal.json');
  write(journal, JSON.stringify({ from: f.sourceRoot }));
  assert.equal(readoptKeyPath({ dataDir }), providerKeyPath(path.join(f.sourceRoot, 'live-data')));

  const first = repairProviderKeys({ dataDir, keyPath: readoptKeyPath({ dataDir }), brainFile: EXPORT_CURRENT.brainDbFile, brand: BRAND });
  assert.deepEqual(first, {
    ok: true, refusal: null, carried: 1, verified: true, sealed: 1, resealed: 1, alreadyCurrent: 0, failed: 0, plaintext: 1,
  });
  assert.equal(fs.readFileSync(providerKeyPath(dataDir)).equals(KEY), true);
  assert.equal(fs.statSync(providerKeyPath(dataDir)).mode & 0o777, 0o600);
  assert.equal(openRow(productWithCurrentLabel(), storedRows(path.join(dataDir, EXPORT_CURRENT.brainDbFile)).get('p1'), KEY), PLAINTEXTS[0]);

  const second = repairProviderKeys({ dataDir, keyPath: readoptKeyPath({ dataDir }), brainFile: EXPORT_CURRENT.brainDbFile, brand: BRAND });
  assert.deepEqual(second, {
    ok: true, refusal: null, carried: 0, verified: true, sealed: 1, resealed: 0, alreadyCurrent: 1, failed: 0, plaintext: 1,
  });
});

test('repairProviderKeys refuses a sealed copy with no key anywhere, and passes over an empty one', (t) => {
  const f = fixture(t, { layout: 'flat', keyFile: false });
  const dataDir = path.join(f.toHome, 'migrated', 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const copy = new DatabaseSync(path.join(dataDir, EXPORT_CURRENT.brainDbFile));
  copy.exec('CREATE TABLE model_providers (id TEXT PRIMARY KEY, api_key_encrypted TEXT)');
  copy.prepare('INSERT INTO model_providers (id, api_key_encrypted) VALUES (?,?)').run('p1', sealValue(sealLabel(BRAND, 'legacy'), PLAINTEXTS[0], KEY));
  copy.close();

  const refused = repairProviderKeys({ dataDir, keyPath: null, brainFile: EXPORT_CURRENT.brainDbFile, brand: BRAND });
  assert.equal(refused.ok, false);
  assert.equal(refused.refusal.startsWith('provider_key_missing:'), true, refused.refusal);
  assert.equal(fs.existsSync(providerKeyPath(dataDir)), false, 'a refusal writes no key file');

  // The same copy with an EMPTY table: no sealed row, so there is nothing to open and nothing to do.
  const db = new DatabaseSync(path.join(dataDir, EXPORT_CURRENT.brainDbFile));
  db.prepare('DELETE FROM model_providers').run();
  db.close();
  const empty = repairProviderKeys({ dataDir, keyPath: null, brainFile: EXPORT_CURRENT.brainDbFile, brand: BRAND });
  assert.equal(empty.ok, true);
  assert.equal(empty.carried, 0);
  assert.equal(fs.existsSync(providerKeyPath(dataDir)), false);
});

// a sync run hands the plan its OWN snapshot of the brain (`countFrom`, the resolver's
// `base.next` copy, the same file the census reads). The count must come from that file -- a live brain
// is never copied whole -- while the KEY is still discovered beside the real brain, where it lives.
test('planProviderKeys counts through countFrom, and never copies the source brain', (t) => {
  const f = fixture(t, { layout: 'flat', sealedRows: true, keyFile: true });
  // A snapshot holding ONE sealed row; the source brain holds three (two sealed + one damaged `v1:`), so
  // the numbers say which file was read.
  const snapshot = path.join(f.base, 'snapshot', EXPORT_CURRENT.brainDbFile);
  fs.mkdirSync(path.dirname(snapshot), { recursive: true });
  fs.mkdirSync(path.join(f.base, 'stage'), { recursive: true }); // the run's staging root exists before a reader copies into it
  const snap = new DatabaseSync(snapshot);
  snap.exec('CREATE TABLE model_providers (id TEXT PRIMARY KEY, api_key_encrypted TEXT)');
  snap.prepare('INSERT INTO model_providers (id, api_key_encrypted) VALUES (?,?)').run('p1', sealValue(sealLabel(BRAND, 'legacy'), PLAINTEXTS[0], KEY));
  snap.close();

  const copy = t.mock.method(fs, 'copyFileSync');
  const plan = planProviderKeys({
    brainPath: f.brainPath, countFrom: snapshot, brand: BRAND, stagingDir: path.join(f.base, 'stage'),
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.refusals));
  assert.equal(plan.readPath, snapshot);
  assert.equal(plan.sealed, 1, 'the count came from the snapshot, not the live brain (3 sealed rows)');
  assert.equal(plan.plaintext, 0, 'the snapshot has no plaintext row (the live brain has one)');
  assert.equal(plan.keyPath, providerKeyPath(f.brainDir), 'the KEY is still read beside the real brain');
  assert.deepEqual(copy.mock.calls.map((call) => String(call.arguments[0])), [snapshot], 'the live brain is never copied');

  // With no `countFrom` -- every non-sync verb -- the source itself is counted, exactly as before.
  assert.equal(planProviderKeys({ brainPath: f.brainPath, brand: BRAND }).sealed, 3, 'no countFrom: the source is counted (unchanged)');
});

// the run made that snapshot a moment ago, so a read failure there is a real error. It must be a
// refusal naming the file -- never `readable: false`, which reads as `sealed: 0` and would skip the
// sealed-credentials-without-key refusal below it (a brain carried with credentials nothing can open).
test('a snapshot that will not read is a refusal naming it, never a silent sealed: 0', (t) => {
  const f = fixture(t, { layout: 'flat', keyFile: true });
  const broken = path.join(f.base, 'snapshot', EXPORT_CURRENT.brainDbFile);
  write(broken, 'this is not a database\n');

  const plan = planProviderKeys({ brainPath: f.brainPath, countFrom: broken, brand: BRAND });
  assert.equal(plan.ok, false);
  assert.equal(plan.refusals.length, 1, JSON.stringify(plan.refusals));
  assert.equal(plan.refusals[0].startsWith(`${CODES.unreadable}: ${broken}:`), true, plan.refusals[0]);
  assert.equal(plan.sealed, 0);
  assert.equal(plan.counts.sealed, 0);
  assert.equal(fs.existsSync(providerKeyPath(f.brainDir)), true, 'the refusal touched nothing in the source home');
});
