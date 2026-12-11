'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The INCREMENTAL side: `sync/files-delta.js` over an overlay layer that is a SYMLINK.
//
// The from-scratch `applyFiles` path translates an overlay layer (`lib/migrate/files/parts/03-translate-overlay.js`):
// it reads the layer THROUGH its link and writes a REAL directory tree with the run's own key map, never
// recreating the link. The incremental `--sync` path must do the SAME: a `translate-overlay` plan entry is
// walked through its link (files-delta `visit`), each file is written through the SAME primitive
// (`writeOverlayFile`) the from-scratch path uses, adoption is disabled for it (its staged bytes are the
// TRANSLATED bytes, never the source's), and the sweep owns it like a copy entry. This file pins that:
//
//   (a) a sync run over a symlinked layer gives a REAL dir with the mapped keys -- equal to a from-scratch
//       `applyFiles` tree, and with no link anywhere under the target;
//   (b) an edit to the OUTSIDE file propagates on the next sync (the change is read through the link);
//   (c) the outside checkout is byte-identical throughout (the pass never writes through the link);
//   (d) a layer link that resolves INSIDE this run's own output is refused, never recursed;
//   (e) the staging estimate counts the translated layer's target-tree bytes (size only, read through the
//       link), so the capacity check is not blind to an overlays entry.
//
// Safety: every path is synthetic and under `os.tmpdir()`; the checkout the layer links into is a second
// temp dir. No service, port, launchctl or real HOME is read or written.
// Privacy: exported to a public repo -- no machine name, host name, person name or session id appears here.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planFiles, applyFiles, runTransformer } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { createManifestWriter, readManifest, verifyFiles } = require('../lib/migrate/files-manifest');
const { syncFiles, rebasePlan, expandPlan } = require('../lib/migrate/sync/files-delta');
const { checkEqual } = require('../lib/migrate/sync/check-equal');
const { estimateRunBytes } = require('../lib/migrate/run-staging');
const { proveFiles } = require('../lib/migrate/sync/file-proof');
const { tmpDir } = require('./helpers');
const { LEGACY, CURRENT } = require('../lib/brand');

const MANIFEST_PATH = path.join(__dirname, '..', 'lib', 'migrate', 'file-classes.json');
const EXCLUDE = ['migrate/**', 'migrated-from.json'];
const HOME_DIR = LEGACY.homeDirName;

const LEGACY_TOKEN = LEGACY.spellings[11];
const LEGACY_KEY = `${LEGACY_TOKEN}_${LEGACY_TOKEN}_telemetry`;
const CURRENT_KEY = `${CURRENT.spellings[11]}_${CURRENT.spellings[11]}_telemetry`;

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// The manifest as the export would rename it: every key and pattern glob goes through mapName. The real
// file-classes.json already classes `overlays` as `translate-overlay`, so the same fixture exercises the
// production class list.
function manifestFor(maps) {
  const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const rename = (table) => Object.fromEntries(Object.entries(table).map(([key, value]) => [maps.mapName(key), value]));
  return {
    schema: raw.schema,
    home: rename(raw.home),
    data: rename(raw.data),
    nested: rename(raw.nested),
    patterns: raw.patterns.map((pattern) => ({ ...pattern, match: maps.mapName(pattern.match) })),
  };
}

/**
 * The scratch world:
 *
 *   <base>/home               a scratch home (H); both the legacy and the migrated home live here
 *   <H>/.memda                the legacy home (srcRoot)
 *   <H>/.memda/overlays/personal  a SYMLINK to <base>/outside (a second temp dir, outside H)
 *   <H>/.memda/overlays/default   a REAL layer directory
 *   <H>/.memda/gws-helpers/run    an ordinary copied file (so the sync also copies something plain)
 *
 * The layer JSON carries the legacy brand key plus a structural `_comment`; a non-JSON file rides as bytes.
 */
function fixture(t) {
  const base = tmpDir(t, 'migrate-sync-overlay-');
  const H = path.join(base, 'home');
  const sourceRoot = path.join(H, HOME_DIR);
  fs.mkdirSync(path.join(sourceRoot, 'data'), { recursive: true });

  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-sync-overlay-outside-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  assert.notEqual(path.dirname(outside), H, 'the overlay target is outside the scratch home');

  const OVERLAY_JSON = `{"_comment":"x","${LEGACY_KEY}":true}\n`;
  const NOTES = 'plain notes, not JSON\n';
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'feature-defaults.json'), OVERLAY_JSON, { mode: 0o644 });
  fs.writeFileSync(path.join(outside, 'notes.txt'), NOTES, { mode: 0o640 });

  fs.mkdirSync(path.join(sourceRoot, 'overlays'), { recursive: true });
  fs.symlinkSync(outside, path.join(sourceRoot, 'overlays', 'personal'));
  const write = (rel, content, mode = 0o644) => {
    const file = path.join(sourceRoot, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
  };
  write(path.join('overlays', 'default', 'feature-defaults.json'), `{"${LEGACY_KEY}":false}\n`);
  write('gws-helpers/run', '#!/bin/sh\n', 0o755);

  return { base, H, sourceRoot, outside, OVERLAY_JSON, NOTES };
}

function mapsFor(f) {
  return createMaps({ fromHome: f.H, toHome: f.H });
}

function planFor(f) {
  const maps = mapsFor(f);
  const plan = planFiles({ fromHome: f.H, toHome: f.H, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)} ${JSON.stringify(plan.oversize)}`);
  return { maps, plan };
}

// A from-scratch reference tree F (what an uninterrupted applyFiles would write).
function buildF(f, plan, maps, tag = 'f') {
  const F = path.join(f.base, tag, HOME_DIR);
  fs.rmSync(F, { recursive: true, force: true });
  fs.mkdirSync(F, { recursive: true });
  const manifest = createManifestWriter({ targetRoot: F, at: null });
  applyFiles(rebasePlan(plan, F), { maps, manifest });
  manifest.flush({ force: true });
  return F;
}

// One sync round into I, compared with a from-scratch F of the same plan.
function round({ f, I, prev }) {
  const { maps, plan } = planFor(f);
  const F = buildF(f, plan, maps);
  const result = syncFiles({ plan, realTargetRoot: plan.dstRoot, stagedRoot: I, prev: prev ? JSON.parse(JSON.stringify(prev)) : null, maps });
  const equal = checkEqual({ a: F, b: I, excludeRel: EXCLUDE });
  const verify = verifyFiles({ targetRoot: I, srcRoot: plan.srcRoot, manifest: readManifest(I), maps, transform: runTransformer });
  return { maps, plan, F, result, equal, verify };
}

// ------------------------------------------------------------------------------------------------

test('sync: a symlinked overlay layer becomes a real dir with mapped keys, equal to a from-scratch apply', (t) => {
  const f = fixture(t);
  const outsideBefore = {
    'feature-defaults.json': sha256File(path.join(f.outside, 'feature-defaults.json')),
    'notes.txt': sha256File(path.join(f.outside, 'notes.txt')),
  };
  const linkBefore = fs.readlinkSync(path.join(f.sourceRoot, 'overlays', 'personal'));

  const I = path.join(f.base, 'i', HOME_DIR);
  fs.mkdirSync(I, { recursive: true });
  const { result, equal, verify } = round({ f, I, prev: null });

  assert.equal(equal.equal, true, `the sync tree differs from a from-scratch apply: ${JSON.stringify(equal.files)} ${JSON.stringify(equal.dbs)}`);
  assert.equal(verify.ok, true, `verify-files: ${JSON.stringify(verify.mismatches)}`);

  // The staged layer is a REAL directory (the link was NOT recreated), holding the translated key.
  const layer = path.join(I, 'overlays', 'personal');
  assert.equal(fs.lstatSync(layer).isSymbolicLink(), false, 'the sync recreated the layer as a link');
  assert.equal(fs.lstatSync(layer).isDirectory(), true, 'the staged layer is not a real directory');
  const translated = JSON.parse(fs.readFileSync(path.join(layer, 'feature-defaults.json'), 'utf8'));
  assert.deepEqual(translated, { _comment: 'x', [CURRENT_KEY]: true }, 'the brand key moved, `_comment` kept');
  assert.equal(fs.readFileSync(path.join(layer, 'notes.txt'), 'utf8'), f.NOTES, 'notes.txt rides byte-identically');
  assert.equal(fs.statSync(path.join(layer, 'notes.txt')).mode & 0o777, 0o640, 'notes.txt mode preserved');

  // No link anywhere under the overlays container.
  const walkLinks = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) return [p];
    if (e.isDirectory()) return walkLinks(p);
    return [];
  });
  assert.deepEqual(walkLinks(path.join(I, 'overlays')), [], 'a link survived under the staged overlays tree');
  assert.ok(result.counts.copied >= 3, `expected the layer files and the plain file to be copied: ${JSON.stringify(result.counts)}`);

  // The manifest records the translated action, with the translated bytes' sha256.
  const manifest = readManifest(I);
  const entry = manifest.entries.find((e) => e.rel === 'overlays/personal/feature-defaults.json');
  assert.ok(entry, `no manifest entry for the translated overlay JSON: ${manifest.entries.map((e) => e.rel).join(', ')}`);
  assert.equal(entry.action, 'translate-overlay');
  assert.equal(entry.sha256, sha256File(path.join(layer, 'feature-defaults.json')));

  // The outside checkout and the legacy link are untouched.
  assert.equal(sha256File(path.join(f.outside, 'feature-defaults.json')), outsideBefore['feature-defaults.json'], 'the outside JSON changed');
  assert.equal(sha256File(path.join(f.outside, 'notes.txt')), outsideBefore['notes.txt'], 'the outside notes changed');
  assert.equal(fs.lstatSync(path.join(f.sourceRoot, 'overlays', 'personal')).isSymbolicLink(), true, 'the legacy link is still a link');
  assert.equal(fs.readlinkSync(path.join(f.sourceRoot, 'overlays', 'personal')), linkBefore, 'the legacy link text changed');
});

test('sync: an edit to the OUTSIDE layer file propagates on the next sync (read through the link)', (t) => {
  const f = fixture(t);
  const I = path.join(f.base, 'i', HOME_DIR);
  fs.mkdirSync(I, { recursive: true });

  const first = round({ f, I, prev: null });
  assert.equal(first.equal.equal, true, `run 0 differs: ${JSON.stringify(first.equal.files)}`);

  // Edit the file the layer LINKS to (outside both homes): the next sync must read the new bytes through
  // the link and re-translate them.
  const editedOutside = `{"_comment":"y","${LEGACY_KEY}":false}\n`;
  fs.writeFileSync(path.join(f.outside, 'feature-defaults.json'), editedOutside);

  const second = round({ f, I, prev: first.result.state });
  assert.equal(second.equal.equal, true, `run 1 differs: ${JSON.stringify(second.equal.files)}`);
  const translated = JSON.parse(fs.readFileSync(path.join(I, 'overlays', 'personal', 'feature-defaults.json'), 'utf8'));
  assert.deepEqual(translated, { _comment: 'y', [CURRENT_KEY]: false }, 'the edit through the link did not propagate');
  assert.equal(fs.readFileSync(path.join(f.outside, 'feature-defaults.json'), 'utf8'), editedOutside, 'the outside file was mutated by the sync');
});

test('sync: a second sync over an unchanged layer writes nothing and leaves the outside checkout byte-identical', (t) => {
  const f = fixture(t);
  const I = path.join(f.base, 'i', HOME_DIR);
  fs.mkdirSync(I, { recursive: true });

  const first = round({ f, I, prev: null });
  assert.equal(first.equal.equal, true);
  const outsideDigest = sha256File(path.join(f.outside, 'feature-defaults.json'));
  const layerFile = path.join(I, 'overlays', 'personal', 'feature-defaults.json');
  const before = fs.statSync(layerFile);

  const second = round({ f, I, prev: first.result.state });
  assert.equal(second.equal.equal, true, `run 1 differs: ${JSON.stringify(second.equal.files)}`);
  const after = fs.statSync(layerFile);
  assert.equal(after.ino, before.ino, 'an unchanged translated overlay file was rewritten (inode changed)');
  assert.equal(after.mtimeMs, before.mtimeMs, 'an unchanged translated overlay file was rewritten (mtime changed)');
  assert.equal(sha256File(path.join(f.outside, 'feature-defaults.json')), outsideDigest, 'the outside checkout changed on a no-op sync');
});

test('sync: the translated overlay tree proves out against the current source (proveFiles re-derives it)', (t) => {
  const f = fixture(t);
  const I = path.join(f.base, 'i', HOME_DIR);
  fs.mkdirSync(I, { recursive: true });
  const { maps, plan, result } = round({ f, I, prev: null });

  // A state object as the run hands it to the proof (its inner `files` map).
  const state = { files: result.state };
  const proof = proveFiles({ plan: rebasePlan(plan, I), stagedRoot: I, maps, state, fsImpl: fs });
  assert.equal(proof.equal, true, `proof differs: ${JSON.stringify(proof.differ)} ${JSON.stringify(proof.missing)} ${JSON.stringify(proof.extra)}`);
  assert.equal(proof.differ.length, 0);
});

test('sync: a layer link that resolves inside the staged root is refused, never recursed', (t) => {
  const base = tmpDir(t, 'migrate-sync-overlay-loop-');
  const srcRoot = path.join(base, 'src');
  const stagedRoot = path.join(base, 'stage');
  fs.mkdirSync(path.join(srcRoot, 'overlays'), { recursive: true });
  fs.mkdirSync(stagedRoot, { recursive: true });
  // The staged tree already holds this run's own output; the source layer link points at it.
  fs.mkdirSync(path.join(stagedRoot, 'overlays', 'out'), { recursive: true });
  fs.symlinkSync(path.join(stagedRoot, 'overlays', 'out'), path.join(srcRoot, 'overlays', 'loop'));

  const maps = createMaps({ fromHome: base, toHome: base });
  const plan = {
    ok: true,
    srcRoot,
    dstRoot: path.join(base, 'real'),
    excludes: new Set(),
    entries: [{ area: 'home', name: 'overlays', src: path.join(srcRoot, 'overlays'), dst: path.join(base, 'real', 'overlays'), action: 'translate-overlay' }],
  };
  assert.throws(
    () => expandPlan({ plan, stagedRoot, maps, fsImpl: fs }),
    /inside the target root/,
    'a self-referential overlay layer was recursed into instead of refused',
  );
});

test('run-staging: the capacity estimate counts a translated layer’s target-tree bytes (read through the link)', (t) => {
  const f = fixture(t);
  const { plan } = planFor(f);

  const estimate = estimateRunBytes({ filePlan: plan, fsImpl: fs });
  const overlay = estimate.byClass['translate-overlay'];
  assert.ok(overlay, `no translate-overlay class in the estimate: ${JSON.stringify(estimate.byClass)}`);

  // The bytes under the outside checkout: both files, read through the layer link. This is the size the
  // estimate must see (the entry's own `src` is the CONTAINER `<...>/overlays`, which holds the link and
  // the `default` layer).
  const layerBytes = fs.statSync(path.join(f.outside, 'feature-defaults.json')).size
    + fs.statSync(path.join(f.outside, 'notes.txt')).size
    + fs.statSync(path.join(f.sourceRoot, 'overlays', 'default', 'feature-defaults.json')).size;
  assert.equal(overlay.bytes, layerBytes, `the estimate missed the linked layer's bytes: ${JSON.stringify(overlay)}`);
  assert.ok(estimate.targetBytes >= layerBytes, `targetBytes ${estimate.targetBytes} < the layer's ${layerBytes}`);
});

// The combined proof (the ONE overlay path): the SAME symlinked-overlay source (`H/.memda/
// overlays/personal` -> a checkout OUTSIDE both homes, holding a JSON file whose keys are the legacy
// brand ids) run through BOTH writers -- the from-scratch migrate step (`applyFiles`) AND the
// incremental sync pass (`syncFiles`). Whichever path runs, the legacy checkout is byte-for-byte
// unchanged and still holds its legacy keys, while each new home holds a REAL file (never a link) with
// the run-mapped keys.
test('the migrate step and the sync pass both translate a symlinked overlay, and never write the legacy checkout', (t) => {
  const f = fixture(t);
  const legacyFile = path.join(f.outside, 'feature-defaults.json');
  const before = fs.readFileSync(legacyFile); // a Buffer; compared byte-for-byte after both writers run

  const { maps, plan } = planFor(f);

  // The MIGRATE step: a from-scratch applyFiles into its own target home M.
  const M = path.join(f.base, 'm', HOME_DIR);
  fs.mkdirSync(M, { recursive: true });
  applyFiles(rebasePlan(plan, M), { maps });

  // The SYNC pass: syncFiles into a staged home I, over the same source and plan.
  const I = path.join(f.base, 'sync-target', HOME_DIR);
  fs.mkdirSync(I, { recursive: true });
  syncFiles({ plan, realTargetRoot: plan.dstRoot, stagedRoot: I, prev: null, maps });

  // The legacy checkout the layer links into is byte-for-byte unchanged, and still holds its legacy keys.
  const after = fs.readFileSync(legacyFile);
  assert.equal(Buffer.compare(before, after), 0, 'the legacy checkout file was written by a writer');
  assert.equal(JSON.parse(after.toString('utf8'))[LEGACY_KEY], true, 'the legacy checkout lost its legacy keys');

  // Each new home holds a REAL file (never a link), with the run-mapped keys.
  for (const [label, root] of [['migrate', M], ['sync', I]]) {
    const file = path.join(root, 'overlays', 'personal', 'feature-defaults.json');
    const lstat = fs.lstatSync(file);
    assert.equal(lstat.isSymbolicLink(), false, `${label}: the new home's overlay file is a symlink`);
    assert.equal(lstat.isFile(), true, `${label}: the new home's overlay file is not a real file`);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { _comment: 'x', [CURRENT_KEY]: true }, `${label}: the translated keys are wrong`);
  }

  // No link survives anywhere under either new home's overlays tree.
  const walkLinks = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) return [p];
    return e.isDirectory() ? walkLinks(p) : [];
  });
  for (const [label, root] of [['migrate', M], ['sync', I]]) {
    assert.deepEqual(walkLinks(path.join(root, 'overlays')), [], `${label}: a link survived under the new home's overlays tree`);
  }
});
