'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The overlay destination requirement: the mirror of an overlay symlink must stay a symlink to the
// directory it names, never a recreated or written-through link.
//
// In practice an overlay layer is a SYMLINK: `<home>/overlays/personal` points at a git checkout
// OUTSIDE both homes. The migrator used to RECREATE that link inside the migrated home
// (files.js copyEntry's symlink branch), and a later rename then wrote THROUGH it into the checkout the
// still-running legacy host was reading -- which is what crash-looped it.
//
// The fix: an overlay layer is TRANSLATED into a REAL directory (manifest action `translate-overlay`),
// its JSON keys moved through the run's own brand map (`maps.mapName`, the same whole-token map every
// other name in the run goes through) -- never a regex prefix rewrite, never double-mapped. Every write
// is temp + rename, the source mode is preserved, and every destination goes through `assertWritable`
// (a destination whose realpath leaves `plan.dstRoot` is refused, link or no link).
//
// Safety: every path is synthetic and under `os.tmpdir()` (asserted before the first write). The
// "outside checkout" the overlay links into is a second temp dir, never a real one. No service, port,
// launchctl or real HOME is read or written.
//
// Privacy: this file is exported to a public repo, so no machine name, host name, person name or session
// id appears in it; the shapes are generic and the brand spellings come from lib/brand.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { applyFiles, assertWritable } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const identityCarry = require('../lib/migrate/identity-carry');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir, stoppedCheckout, sha256Hex } = require('./helpers');
const { computeHostFingerprint } = require('@memda/shared/host-identity');

const HOST = os.hostname();
const PORT = 4599;

// The legacy key the fixture's overlay files carry, built from brand.js's LEGACY spellings so this file
// spells no brand literal of its own: `<legacy>_<legacy>_telemetry`. `toCurrent` is the same rewrite
// the migrator's own map performs.
const LEGACY_TOKEN = LEGACY.spellings[11]; // the bare lowercase spelling
const LEGACY_KEY = `${LEGACY_TOKEN}_${LEGACY_TOKEN}_telemetry`;
const CURRENT_KEY = `${CURRENT.spellings[11]}_${CURRENT.spellings[11]}_telemetry`;
// A key that carries no brand token at all: kept verbatim and reported as unmapped.
const UNKNOWN_KEY = 'wibble_wibble_foo';

const sha256File = (file) => sha256Hex(fs.readFileSync(file));

function write(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

const identityJson = (id, fp) => `${JSON.stringify({ instanceId: id, createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint: fp, source: 'generated' }, null, 2)}\n`;

/**
 * The scratch world of one test:
 *
 *   <base>/home                  the scratch HOME (H) -- both the legacy and the migrated home live here
 *   <H>/.legacy                  the legacy home (srcRoot)
 *   <H>/.legacy/overlays/personal a SYMLINK to <base>/outside-overlay (a second temp dir, outside H)
 *   <H>/.legacy/overlays/default  a REAL directory (translated the same way)
 *   <H>/.memda                   where the run writes (dstRoot)
 *
 * The brain/core fixtures are the minimum a real `runMigrate apply` needs; they are the same shape
 * tests/migrate-github-profiles-carry.test.js uses.
 */
function fixture(t) {
  const base = tmpDir(t, 'migrate-overlay-symlink-');
  const H = path.join(base, 'home');
  const sourceRoot = path.join(H, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  const targetRoot = path.join(H, CURRENT.homeDirName);
  fs.mkdirSync(dataDir, { recursive: true });

  // The checkout OUTSIDE the home the overlay layer symlinks into. A second temp dir, so nothing here
  // is inside H and the loop refusal cannot be what keeps the run honest.
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-overlay-outside-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  assert.notEqual(path.dirname(outside), H, 'the overlay target is outside the scratch home');

  const OVERLAY_JSON = `{"_comment":"x","${LEGACY_KEY}":true}\n`;
  const NOTES = 'plain notes, not JSON\n';
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'feature-defaults.json'), OVERLAY_JSON, { mode: 0o644 });
  fs.writeFileSync(path.join(outside, 'notes.txt'), NOTES, { mode: 0o640 });

  // The legacy home's overlay layers: one symlinked (the incident), one real.
  fs.mkdirSync(path.join(sourceRoot, 'overlays'), { recursive: true });
  fs.symlinkSync(outside, path.join(sourceRoot, 'overlays', 'personal'));
  write(path.join(sourceRoot, 'overlays', 'default', 'feature-defaults.json'), `{"${LEGACY_KEY}":false}\n`, 0o644);
  write(path.join(sourceRoot, 'overlays', 'default', 'current.json'), `{"${CURRENT_KEY}":true}\n`, 0o644);
  write(path.join(sourceRoot, 'overlays', 'default', 'unknown.json'), `{"${UNKNOWN_KEY}":1,"_comment":"keep"}\n`, 0o644);

  // The minimum identity stores a real apply restamps.
  const brainDb = path.join(dataDir, LEGACY.brainDbFile);
  const brainFp = computeHostFingerprint({ hostname: HOST, port: '', dbPath: brainDb });
  const ctmFp = computeHostFingerprint({ hostname: HOST, port: String(PORT), dbPath: dataDir });
  const brain = new DatabaseSync(brainDb);
  brain.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  brain.prepare('INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)').run(
    identityCarry.BRAIN_IDENTITY_KV_KEY,
    JSON.stringify({ instanceId: 'memda-inst-alpha-ab12cd', createdAt: '2026-01-01T00:00:00.000Z', hostFingerprint: brainFp, identityFilePath: path.join(dataDir, LEGACY.brainIdentityFile), source: 'generated' }),
    '2026-01-01 00:00:00',
  );
  brain.close();
  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec('CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT, machine_id TEXT)');
  core.prepare('INSERT INTO instance_identity VALUES (?, ?, ?, ?, ?)').run('memda-inst-alpha-77cd21', '2026-01-01T00:00:00.000Z', ctmFp, 'generated', '');
  core.close();
  write(path.join(dataDir, LEGACY.brainIdentityFile), identityJson('memda-inst-alpha-ab12cd', brainFp));
  write(path.join(dataDir, 'instance-id.json'), identityJson('memda-inst-alpha-77cd21', ctmFp));
  write(path.join(dataDir, '.env'), 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n');

  return { base, H, sourceRoot, dataDir, targetRoot, outside, OVERLAY_JSON, NOTES };
}

// A real apply with every system seam injected (nothing is spawned or started).
const applyOptions = (f) => ({
  from: f.sourceRoot,
  home: f.H,
  verb: 'apply',
  homedir: f.H,
  platform: 'linux',
  port: PORT,
  integrations: {
    planIntegrations: () => ({ items: [], refusals: [] }),
    applyIntegrations: () => ({ applied: [], backedUp: [] }),
    finalizeIntegrations: () => ({ removed: [] }),
    rollbackIntegrations: () => ({ restored: [] }),
  },
  service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
  exec: (file, args = []) => (args.includes('is-active') ? { status: 0, stdout: 'inactive\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
  log: () => {},
  ...stoppedCheckout(path.dirname(f.H)),
});

function manifestOf(f) {
  return JSON.parse(fs.readFileSync(path.join(f.targetRoot, 'migrate', 'files-manifest.json'), 'utf8'));
}

// A digest of a tree: every relative path, its mode and the sha256 of its bytes (symlinks by their
// target text). `treeDigest` in helpers does the same walk; kept local so the intended shape is here.
function digest(dir, prefix = '') {
  const hash = crypto.createHash('sha256');
  const walk = (current) => {
    let names;
    try { names = fs.readdirSync(current); } catch { return; }
    for (const name of names.sort()) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full);
      const rel = `${prefix}${name}`;
      if (stat.isDirectory()) { hash.update(`dir\0${rel}\0${stat.mode & 0o777}\0`); walk(full); }
      else if (stat.isFile()) hash.update(`file\0${rel}\0${stat.mode & 0o777}\0${sha256File(full)}\0`);
      else if (stat.isSymbolicLink()) hash.update(`link\0${rel}\0${fs.readlinkSync(full)}\0`);
      else hash.update(`other\0${rel}\0`);
    }
  };
  walk(dir);
  return hash.digest('hex');
}

// ---------------------------------------------------------------------------------------------

test('a real apply translates a symlinked overlay layer into a real dir, leaving the outside checkout and the legacy link untouched', async (t) => {
  const f = fixture(t);
  const outsideBefore = {
    'feature-defaults.json': sha256File(path.join(f.outside, 'feature-defaults.json')),
    'notes.txt': sha256File(path.join(f.outside, 'notes.txt')),
  };
  const linkBefore = fs.readlinkSync(path.join(f.sourceRoot, 'overlays', 'personal'));

  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.filesVerify.ok, true, JSON.stringify(result.filesVerify && result.filesVerify.mismatches));

  // <H>/.memda/overlays/personal is a REAL directory (the link was NOT recreated).
  const dstLayer = path.join(f.targetRoot, 'overlays', 'personal');
  const dstStat = fs.lstatSync(dstLayer);
  assert.equal(dstStat.isSymbolicLink(), false, 'the migrated layer is not a symlink');
  assert.equal(dstStat.isDirectory(), true, 'the migrated layer is a real directory');

  // ... its feature-defaults.json has the current key and keeps `_comment` (byte order/content).
  const translated = JSON.parse(fs.readFileSync(path.join(dstLayer, 'feature-defaults.json'), 'utf8'));
  assert.deepEqual(translated, { _comment: 'x', [CURRENT_KEY]: true }, 'the brand key moved, `_comment` kept');
  assert.equal(Object.prototype.hasOwnProperty.call(translated, LEGACY_KEY), false, 'the legacy key is gone');

  // ... a non-JSON file rides byte-identically, with its mode kept.
  assert.equal(fs.readFileSync(path.join(dstLayer, 'notes.txt'), 'utf8'), f.NOTES, 'notes.txt is byte-identical');
  assert.equal(fs.statSync(path.join(dstLayer, 'notes.txt')).mode & 0o777, 0o640, 'notes.txt mode preserved');

  // The outside checkout the legacy link names is byte-identical, and the legacy link is unchanged.
  assert.equal(sha256File(path.join(f.outside, 'feature-defaults.json')), outsideBefore['feature-defaults.json'], 'the outside JSON is unchanged');
  assert.equal(sha256File(path.join(f.outside, 'notes.txt')), outsideBefore['notes.txt'], 'the outside notes are unchanged');
  assert.equal(fs.lstatSync(path.join(f.sourceRoot, 'overlays', 'personal')).isSymbolicLink(), true, 'the legacy link is still a link');
  assert.equal(fs.readlinkSync(path.join(f.sourceRoot, 'overlays', 'personal')), linkBefore, 'the legacy link text is unchanged');

  // The manifest records action `translate-overlay` with the sha256 and mode of each file.
  const manifest = manifestOf(f);
  const jsonEntry = manifest.entries.find((entry) => entry.rel === 'overlays/personal/feature-defaults.json');
  const notesEntry = manifest.entries.find((entry) => entry.rel === 'overlays/personal/notes.txt');
  assert.ok(jsonEntry, `no manifest entry for the translated overlay JSON: ${manifest.entries.map((e) => e.rel).join(', ')}`);
  assert.equal(jsonEntry.action, 'translate-overlay');
  assert.equal(jsonEntry.sha256, sha256File(path.join(dstLayer, 'feature-defaults.json')));
  assert.equal(jsonEntry.bytes, fs.statSync(path.join(dstLayer, 'feature-defaults.json')).size);
  assert.equal(jsonEntry.mode, 0o644, 'the JSON mode is recorded');
  assert.ok(notesEntry, 'no manifest entry for the carried overlay notes');
  assert.equal(notesEntry.action, 'translate-overlay');
  assert.equal(notesEntry.sha256, sha256File(path.join(dstLayer, 'notes.txt')));
  assert.equal(notesEntry.mode, 0o640, 'the notes mode is recorded');
});

test('a NON-symlinked overlay layer is translated the same way, and a second apply is a byte no-op', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));

  // The real `default` layer is translated identically: real dir, current key, `_comment` kept.
  const defaultDir = path.join(f.targetRoot, 'overlays', 'default');
  assert.equal(fs.lstatSync(defaultDir).isDirectory(), true, 'a non-symlinked layer is translated too');
  assert.equal(fs.lstatSync(defaultDir).isSymbolicLink(), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(defaultDir, 'feature-defaults.json'), 'utf8')), { [CURRENT_KEY]: false });
  // A key already in the current spelling is kept exactly as written (never double-mapped).
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(defaultDir, 'current.json'), 'utf8')), { [CURRENT_KEY]: true });
  // An unknown-brand key is kept as written (the mapping is additive, never a filter).
  assert.equal(JSON.parse(fs.readFileSync(path.join(defaultDir, 'unknown.json'), 'utf8'))[UNKNOWN_KEY], 1);

  const overlaysDigest = digest(path.join(f.targetRoot, 'overlays'));
  const mtimes = ['personal/feature-defaults.json', 'personal/notes.txt', 'default/feature-defaults.json']
    .map((rel) => fs.statSync(path.join(f.targetRoot, 'overlays', ...rel.split('/'))).mtimeMs);

  // The second apply is a byte no-op over the translated tree.
  const second = await runMigrate(applyOptions(f));
  assert.equal(second.exitCode, 0, JSON.stringify(second.refusals));
  assert.equal(digest(path.join(f.targetRoot, 'overlays')), overlaysDigest, 'the second apply changed no byte of the overlay tree');
  mtimes.forEach((mtime, index) => {
    const rel = ['personal/feature-defaults.json', 'personal/notes.txt', 'default/feature-defaults.json'][index];
    assert.equal(fs.statSync(path.join(f.targetRoot, 'overlays', ...rel.split('/'))).mtimeMs, mtime, `${rel} was not rewritten`);
  });
});

test('the run reports the overlay keys it mapped and the ones it could not classify (kept, never dropped)', async (t) => {
  const f = fixture(t);
  const result = await runMigrate(applyOptions(f));
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.ok(result.overlays, 'the run reports its overlay translation');
  assert.ok(result.overlays.mappedKeys >= 2, `expected the two brand keys to be counted as mapped: ${JSON.stringify(result.overlays)}`);
  const unmappedKeys = result.overlays.unmapped.map((item) => item.key);
  assert.ok(unmappedKeys.includes(UNKNOWN_KEY), `the unknown-brand key is listed: ${JSON.stringify(result.overlays.unmapped)}`);
  assert.equal(unmappedKeys.includes(CURRENT_KEY), false, 'an already-current key is not reported as unmapped');
  assert.equal(unmappedKeys.includes('_comment'), false, 'a structural `_`-prefixed key is not reported as unmapped');
});


test('a destination whose realpath leaves plan.dstRoot is refused, whatever the link', (t) => {
  const base = tmpDir(t, 'migrate-overlay-escape-');
  const dstRoot = path.join(base, 'target');
  const srcRoot = path.join(base, 'source');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(dstRoot, { recursive: true });
  fs.mkdirSync(srcRoot, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const plan = { srcRoot, dstRoot };

  // A link UNDER the target root, pointing out of it: the lexical check passes, the realpath check must not.
  fs.symlinkSync(outside, path.join(dstRoot, 'overlays'));
  assert.throws(
    () => assertWritable(plan, path.join(dstRoot, 'overlays', 'feature-defaults.json')),
    /outside the target root/,
    'a write reached through a link out of the target root is refused',
  );
  // The positive control: the same shape with a real directory is allowed.
  fs.mkdirSync(path.join(dstRoot, 'plain'), { recursive: true });
  assert.doesNotThrow(() => assertWritable(plan, path.join(dstRoot, 'plain', 'feature-defaults.json')));
});

test('an overlay layer link that resolves INSIDE the target root is refused, never recursed', (t) => {
  const base = tmpDir(t, 'migrate-overlay-loop-');
  const srcRoot = path.join(base, 'source');
  const dstRoot = path.join(base, 'target');
  fs.mkdirSync(path.join(srcRoot, 'overlays'), { recursive: true });
  // The target already holds a directory (a re-run, or a crafted link): the layer link points at it, so
  // translating would read the run's own output back into itself.
  fs.mkdirSync(path.join(dstRoot, 'overlays', 'already'), { recursive: true });
  fs.symlinkSync(path.join(dstRoot, 'overlays', 'already'), path.join(srcRoot, 'overlays', 'loop'));
  const maps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome: base, toHome: base });
  const plan = {
    ok: true,
    srcRoot,
    dstRoot,
    excludes: new Set(),
    entries: [{ area: 'home', name: 'overlays', src: path.join(srcRoot, 'overlays'), dst: path.join(dstRoot, 'overlays'), action: 'translate-overlay' }],
  };
  assert.throws(() => applyFiles(plan, { maps }), /inside the target root/, 'a self-referential overlay layer is a refusal');
});
