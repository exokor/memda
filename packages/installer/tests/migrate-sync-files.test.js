'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The incremental NON-DB file sync (packages/installer/lib/migrate/sync/files-delta.js).
//
// A synthetic legacy home carries every shape the sync must handle. Each round builds the from-scratch
// reference tree F with `applyFiles` and the incremental tree I with `syncFiles`, then compares them
// with the acceptance comparator (`checkEqual`): the two MUST be equal. Everything runs under
// os.tmpdir(); no real home is read and no port is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { planFiles, applyFiles, runTransformer } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { createManifestWriter, readManifest, verifyFiles, runVerifyFilesStep } = require('../lib/migrate/files-manifest');
const { syncFiles, rebasePlan, makeManifest } = require('../lib/migrate/sync/files-delta');
const { syncApplied } = require('../lib/migrate/sync/file-step');
const { checkEqual } = require('../lib/migrate/sync/check-equal');
const { appendFileCheckpoint, readFileCheckpoint } = require('../lib/migrate/sync/state');
const { tmpDir, sha256Hex } = require('./helpers');
// The LEGACY spellings sit in brand.js's keep block, so the oss export leaves them as they are; a
// literal here would be renamed to the destination brand and leave no legacy home to migrate.
const { LEGACY } = require('../lib/brand');
const L = LEGACY.stateDirId;
const L_ENV = LEGACY.spellings[7];

const MANIFEST_PATH = path.join(__dirname, '..', 'lib', 'migrate', 'file-classes.json');
const EXCLUDE = ['migrate/**', 'migrated-from.json'];

// brand.js CURRENT as the oss export rewrites it (positionally aligned with LEGACY.spellings). Used by
// the brand-directory case, whose child name depends on the staged tree (the whole-redo path).
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

// The manifest as the export would rename it: every key and pattern glob goes through mapName; in tools
// that rename is the identity. Both brand pairs are exercised, so the fixture's classes are always
// derived from the maps the run uses.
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

// The synthetic legacy home: a copied dir with nested files and a nested name that matches a skip
// pattern (a nested name is NOT classed -- it rides its parent's copy, and this pins that), a top-level
// skip dir, an archived dir, two transform files (mcp-gateway-json and dotenv), a symlink whose text
// names the legacy home, and a 0600 file.
function seedLegacyHome(fromHome, homeDirName, legacyDataDir) {
  const root = path.join(fromHome, homeDirName);
  const write = (rel, content, mode = 0o644) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
    return file;
  };
  write('gws-helpers/run', '#!/bin/sh\n', 0o755);
  write('gws-helpers/nested/deep.txt', 'deep\n');
  // A nested name that matches a TOP-LEVEL skip pattern (`*.log`). It is not classed: the copied dir
  // carries it exactly as it carries every other child, in both trees.
  write('gws-helpers/logs/ctm.log', 'nested, not classed\n');
  write('logs/ctm.log', 'top-level skip class\n');
  write('models/blob.bin', 'archive-bytes\n');
  write('mcp-gateway.json', `${JSON.stringify({
    mcpServers: { [LEGACY.mcpServerName]: { type: 'http', url: 'http://127.0.0.1:3457/mcp', cwd: path.join(root, 'gws-helpers') } },
  }, null, 2)}\n`);
  write('secrets/token', 'sekret\n', 0o600);
  write('data/.env', `${L_ENV}_PORT=3456\nFOO=${path.join(root, 'data')}\n`, 0o600);
  fs.symlinkSync(path.join(root, 'data', 'scrollback'), path.join(root, 'gws-helpers', 'current'));
  return { root, write, legacyDataDir };
}

// One round: refresh F from scratch (applyFiles, real maps, physical root re-based the same way), then
// run syncFiles incrementally into I. Returns both the sync result and the F/I equality report.
function round({ t, fromHome, toHome, classesFor, F, I, prev }) {
  fs.rmSync(F, { recursive: true, force: true });
  fs.mkdirSync(F, { recursive: true });
  const maps = classesFor.maps();
  const plan = planFiles({ fromHome, toHome, classes: classesFor.classes(maps), maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)} ${JSON.stringify(plan.oversize)}`);
  const fManifest = createManifestWriter({ targetRoot: F, at: null });
  applyFiles(rebasePlan(plan, F), { maps, manifest: fManifest });
  fManifest.flush({ force: true });

  // `prev` is JSON round-tripped, exactly as state.json would be.
  const result = syncFiles({
    plan,
    realTargetRoot: plan.dstRoot,
    stagedRoot: I,
    prev: prev ? JSON.parse(JSON.stringify(prev)) : null,
    maps,
  });
  const equal = checkEqual({ a: F, b: I, excludeRel: EXCLUDE });
  // The manifest written for the staged tree must satisfy the existing verify-files step unchanged.
  const verify = verifyFiles({ targetRoot: I, srcRoot: plan.srcRoot, manifest: readManifest(I), maps, transform: runTransformer });
  return { plan, result, equal, verify };
}

// ------------------------------------------------------------------------------------------------

test('syncFiles is byte-equal to applyFiles over three incremental rounds (identity brand)', (t) => {
  const base = tmpDir(t, 'migrate-sync-files-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const homeDirName = `.${L}`;
  const { root } = seedLegacyHome(fromHome, homeDirName, path.join(fromHome, homeDirName, 'data'));

  const classesFor = {
    maps: () => createMaps({ fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', homeDirName);
  const I = path.join(base, 'i', homeDirName);
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });

  // ---- everything is new; the result must equal a fresh applyFiles.
  let prev = null;
  {
    const { result, equal, verify } = round({ t, fromHome, toHome, classesFor, F, I, prev });
    assert.equal(equal.equal, true, `pass 0 differs: ${JSON.stringify(equal.files)} ${JSON.stringify(equal.dbs)}`);
    assert.equal(verify.ok, true, `pass 0 verify-files: ${JSON.stringify(verify.mismatches)}`);
    assert.deepEqual(result.counts, { copied: 5, transformed: 2, deleted: 0, unchanged: 0, linksRecreated: 1, bytesCopied: result.counts.bytesCopied, adopted: 0, adoptedBytes: 0, swept: 0, vanished: 0 });
    assert.ok(result.counts.bytesCopied > 0);
    assert.deepEqual(result.fullEntries, []);
    assert.equal(result.state.schema, 1);
    assert.equal(Array.isArray(result.manifest.entries), true);
    prev = result.state;
  }

  // An unchanged file whose inode and mtime must survive every later round.
  const survivor = path.join(I, 'gws-helpers', 'run');
  const before = fs.statSync(survivor);

  // ---- same-size same-mtime rewrite (ctime catches it), a deleted file, a deleted whole
  // entry, and a new entry.
  {
    const secret = path.join(root, 'secrets', 'token');
    const stat = fs.statSync(secret);
    fs.writeFileSync(secret, 'ABCDEF\n'); // same 7 bytes as 'sekret\n'
    fs.utimesSync(secret, stat.atime, stat.mtime); // mtime reset -- only ctime moves
    fs.rmSync(path.join(root, 'gws-helpers', 'nested'), { recursive: true }); // delete a file (and its dir)
    fs.writeFileSync(path.join(root, 'gws-helpers', 'new-1.txt'), 'new 1\n'); // a new file
    fs.rmSync(path.join(root, 'models'), { recursive: true }); // delete a whole entry (the archive dir)

    const { result, equal, verify } = round({ t, fromHome, toHome, classesFor, F, I, prev });
    assert.equal(equal.equal, true, `pass 1 differs: ${JSON.stringify(equal.files)}`);
    assert.equal(verify.ok, true, `pass 1 verify-files: ${JSON.stringify(verify.mismatches)}`);
    // secrets/token (rewritten) and gws-helpers/new-1.txt (new) are copied; the deletion removed the
    // file, its directory, the archived blob, its archive directory and the empty legacy-archive root.
    assert.equal(result.counts.copied, 2);
    assert.equal(result.counts.transformed, 0);
    assert.equal(result.counts.linksRecreated, 0);
    assert.ok(result.counts.deleted >= 3, `deleted=${result.counts.deleted}`);
    // run, gws-helpers/logs/ctm.log, mcp-gateway.json, data/.env and the symlink were all left in place.
    assert.equal(result.counts.unchanged, 5);
    assert.deepEqual(result.fullEntries, []);
    prev = result.state;
  }

  // The file no mutation touched was never rewritten: same inode, same mtime.
  const after = fs.statSync(survivor);
  assert.equal(after.ino, before.ino, 'an unchanged file was rewritten (inode changed)');
  assert.equal(after.mtimeMs, before.mtimeMs, 'an unchanged file was rewritten (mtime changed)');

  // ---- a re-created entry, a changed transform file, a changed mode.
  {
    fs.mkdirSync(path.join(root, 'models'), { recursive: true });
    fs.writeFileSync(path.join(root, 'models', 'blob.bin'), 'archive-bytes-2\n');
    fs.writeFileSync(path.join(root, 'data', '.env'), `${L_ENV}_PORT=9999\nFOO=${path.join(root, 'data')}\nBAR=1\n`, { mode: 0o600 });
    fs.chmodSync(path.join(root, 'gws-helpers', 'run'), 0o700);

    const { result, equal, verify } = round({ t, fromHome, toHome, classesFor, F, I, prev });
    assert.equal(equal.equal, true, `pass 2 differs: ${JSON.stringify(equal.files)}`);
    assert.equal(verify.ok, true, `pass 2 verify-files: ${JSON.stringify(verify.mismatches)}`);
    // models/blob.bin (new archive) and gws-helpers/run (mode change) are copied; .env is transformed.
    assert.equal(result.counts.copied, 2);
    assert.equal(result.counts.transformed, 1);
    assert.equal(result.counts.linksRecreated, 0);
    assert.equal(result.counts.deleted, 0);
    prev = result.state;
  }

  // ---- nothing changed -> nothing written at all.
  {
    const { result, equal } = round({ t, fromHome, toHome, classesFor, F, I, prev });
    assert.equal(equal.equal, true, `pass 3 differs: ${JSON.stringify(equal.files)}`);
    assert.equal(result.counts.copied, 0);
    assert.equal(result.counts.transformed, 0);
    assert.equal(result.counts.linksRecreated, 0);
    assert.equal(result.counts.deleted, 0);
    assert.ok(result.counts.unchanged > 0);
  }
});

test('a brand-directory entry goes per file (its child name comes from the source)', (t) => {
  const base = tmpDir(t, 'migrate-sync-branddir-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const root = path.join(fromHome, `.${L}`);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  // `imports/memda` -> `imports/memda` under the export pair. The child's TARGET NAME is chosen from the
  // SOURCE tree (no `imports/memda` there), so the entry is an ordinary per-file entry.
  write(`imports/${L}/keep.txt`, 'brand dir content\n');
  write('imports/other.txt', 'other\n');
  write('gws-helpers/run', '#!/bin/sh\n');

  const classesFor = {
    maps: () => createMaps({ current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', '.memda');
  const I = path.join(base, 'i', '.memda');
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });

  let prev = null;
  {
    const { result, equal, verify } = round({ t, fromHome, toHome, classesFor, F, I, prev });
    assert.equal(equal.equal, true, `pass 0 differs: ${JSON.stringify(equal.files)}`);
    assert.equal(verify.ok, true, `pass 0 verify-files: ${JSON.stringify(verify.mismatches)}`);
    assert.deepEqual(result.fullEntries, [], 'a brand-directory entry is no longer redone whole');
    assert.equal(result.counts.copied, 3); // keep.txt, other.txt, gws-helpers/run
    prev = result.state;
  }

  // Mutate INSIDE the brand-dir subtree: only the two files that changed are touched, the rest of the
  // entry is left in place, and the renamed directory is not duplicated beside its source name.
  write(`imports/${L}/keep.txt`, 'brand dir content CHANGED\n');
  write(`imports/${L}/second.txt`, 'second\n');
  {
    const { result, equal, verify } = round({ t, fromHome, toHome, classesFor, F, I, prev });
    assert.equal(equal.equal, true, `pass 1 differs: ${JSON.stringify(equal.files)}`);
    assert.equal(verify.ok, true, `pass 1 verify-files: ${JSON.stringify(verify.mismatches)}`);
    assert.deepEqual(result.fullEntries, []);
    assert.equal(result.counts.copied, 2, `only the changed and the new file are copied: ${JSON.stringify(result.counts)}`);
    assert.equal(result.counts.deleted, 0);
    const names = fs.readdirSync(path.join(I, 'imports')).sort();
    assert.deepEqual(names, ['memda', 'other.txt'], `imports holds ${JSON.stringify(names)}`);
    assert.equal(fs.readFileSync(path.join(I, 'imports', 'memda', 'keep.txt'), 'utf8'), 'brand dir content CHANGED\n');
    assert.equal(fs.readFileSync(path.join(I, 'imports', 'other.txt'), 'utf8'), 'other\n');
    assert.equal(fs.existsSync(path.join(I, 'imports', L)), false, 'the source name was left beside the renamed dir');
  }
});

// (a) A staged tree an earlier FULL copy left (the brand dir already renamed in the staged tree) is
// ADOPTED whole on a fresh no-prev run: nothing is copied or removed, and the result is byte-identical.
test('a brand-dir entry over a staged tree from a full copy is adopted, not recopied', (t) => {
  const base = tmpDir(t, 'migrate-sync-branddir-adopt-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const root = path.join(fromHome, `.${L}`);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  write(`imports/${L}/keep.txt`, 'keep\n');
  write(`imports/${L}/second.txt`, 'second\n');
  write('imports/other.txt', 'other\n');

  const classesFor = {
    maps: () => createMaps({ current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', '.memda');
  const I = path.join(base, 'i', '.memda');
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });

  // Run 1 (no prev) stages the whole tree: the brand dir is renamed in the staged tree.
  const first = round({ t, fromHome, toHome, classesFor, F, I, prev: null });
  assert.equal(first.equal.equal, true, `run 1 differs: ${JSON.stringify(first.equal.files)}`);
  assert.equal(fs.existsSync(path.join(I, 'imports', 'memda', 'keep.txt')), true);

  // Run 2, still no prev: every staged file proves byte-identical to its source (size, mode, mtime, sha),
  // so all of them are adopted -- none is copied or removed.
  const second = round({ t, fromHome, toHome, classesFor, F, I, prev: null });
  assert.equal(second.equal.equal, true, `run 2 differs: ${JSON.stringify(second.equal.files)}`);
  assert.equal(second.result.counts.copied, 0, `nothing may be copied: ${JSON.stringify(second.result.counts)}`);
  assert.equal(second.result.counts.removed, undefined);
  assert.equal(second.result.counts.deleted, 0, `nothing may be removed: ${JSON.stringify(second.result.counts)}`);
  assert.equal(second.result.counts.swept, 0, `the sweep must find no stray: ${JSON.stringify(second.result.counts)}`);
  assert.equal(second.result.counts.adopted, 3, `every file is adopted: ${JSON.stringify(second.result.counts)}`);
  assert.deepEqual(fs.readdirSync(path.join(I, 'imports')).sort(), ['memda', 'other.txt']);
});

// (b) With a prev record, a single changed file under the brand-dir entry is copied; the rest stand.
test('a changed file under a brand-dir entry is the only one copied', (t) => {
  const base = tmpDir(t, 'migrate-sync-branddir-delta-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const root = path.join(fromHome, `.${L}`);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  write(`imports/${L}/keep.txt`, 'keep\n');
  write(`imports/${L}/second.txt`, 'second\n');
  write('imports/other.txt', 'other\n');

  const classesFor = {
    maps: () => createMaps({ current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', '.memda');
  const I = path.join(base, 'i', '.memda');
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });

  const first = round({ t, fromHome, toHome, classesFor, F, I, prev: null });
  assert.equal(first.equal.equal, true);
  const survivor = path.join(I, 'imports', 'memda', 'second.txt');
  const before = fs.statSync(survivor);

  write(`imports/${L}/keep.txt`, 'keep CHANGED\n');
  const second = round({ t, fromHome, toHome, classesFor, F, I, prev: first.result.state });
  assert.equal(second.equal.equal, true, `pass 1 differs: ${JSON.stringify(second.equal.files)}`);
  assert.equal(second.result.counts.copied, 1, `exactly one file is copied: ${JSON.stringify(second.result.counts)}`);
  assert.equal(second.result.counts.deleted, 0, `the entry must not be removed: ${JSON.stringify(second.result.counts)}`);
  assert.equal(fs.readFileSync(path.join(I, 'imports', 'memda', 'keep.txt'), 'utf8'), 'keep CHANGED\n');
  const after = fs.statSync(survivor);
  assert.equal(after.ino, before.ino, 'an untouched sibling was rewritten');
  assert.equal(after.mtimeMs, before.mtimeMs, 'an untouched sibling was rewritten');
});

// (c) A source parent that holds BOTH the legacy and the mapped name: copyDir keeps both (the legacy one
// verbatim, never merged); the sync must lay the staged tree out the same way.
test('a source holding both the legacy and the mapped brand dir keeps both', (t) => {
  const base = tmpDir(t, 'migrate-sync-branddir-both-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const root = path.join(fromHome, `.${L}`);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  write(`imports/${L}/legacy.txt`, 'legacy\n'); // the legacy slug, renamed to `memda` alone...
  write('imports/memda/current.txt', 'current\n'); // ...unless this exists: then both survive verbatim
  write('imports/other.txt', 'other\n');

  const classesFor = {
    maps: () => createMaps({ current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', '.memda');
  const I = path.join(base, 'i', '.memda');
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });

  const { result, equal, verify } = round({ t, fromHome, toHome, classesFor, F, I, prev: null });
  assert.equal(equal.equal, true, `differs: ${JSON.stringify(equal.files)}`);
  assert.equal(verify.ok, true, `verify-files: ${JSON.stringify(verify.mismatches)}`);
  assert.deepEqual(result.fullEntries, []);
  const names = fs.readdirSync(path.join(I, 'imports')).sort();
  assert.deepEqual(names, ['memda', 'other.txt', L], `imports holds ${JSON.stringify(names)}`);
  assert.equal(fs.readFileSync(path.join(I, 'imports', L, 'legacy.txt'), 'utf8'), 'legacy\n');
  assert.equal(fs.readFileSync(path.join(I, 'imports', 'memda', 'current.txt'), 'utf8'), 'current\n');
});

// (d) A state written by a run over a brand-dir entry (whole-redo then, per-file now) followed by another
// run with no source change: nothing is copied or deleted and the layout is unchanged.
test('a state from a brand-dir run is a no-op for the next run', (t) => {
  const base = tmpDir(t, 'migrate-sync-branddir-state-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const root = path.join(fromHome, `.${L}`);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  write(`imports/${L}/keep.txt`, 'keep\n');
  write(`imports/${L}/second.txt`, 'second\n');
  write('imports/other.txt', 'other\n');

  const classesFor = {
    maps: () => createMaps({ current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', '.memda');
  const I = path.join(base, 'i', '.memda');
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });

  const first = round({ t, fromHome, toHome, classesFor, F, I, prev: null });
  assert.equal(first.equal.equal, true);
  // The state as JSON round-trips through state.json, exactly as the next run would read it.
  const second = round({ t, fromHome, toHome, classesFor, F, I, prev: JSON.parse(JSON.stringify(first.result.state)) });
  assert.equal(second.equal.equal, true, `pass 1 differs: ${JSON.stringify(second.equal.files)}`);
  assert.equal(second.result.counts.copied, 0, `nothing may be copied: ${JSON.stringify(second.result.counts)}`);
  assert.equal(second.result.counts.deleted, 0, `nothing may be deleted: ${JSON.stringify(second.result.counts)}`);
  assert.deepEqual(fs.readdirSync(path.join(I, 'imports')).sort(), ['memda', 'other.txt']);
});

// (e) The brand-dir rename decision is a function of the SOURCE tree, so it FLIPS when the source GAINS a
// directory with the mapped name: the entry that was staged as `imports/memda` is now `imports/memda`. The
// stale copy at the old name must be removed, and the result must equal a from-scratch copy of the new
// source (the regression: without the relocation pass the old node survives).
test('a source that GAINS the mapped brand dir moves the entry, leaving no stale copy', (t) => {
  const base = tmpDir(t, 'migrate-sync-branddir-flip-gain-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const root = path.join(fromHome, `.${L}`);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  write(`imports/${L}/keep.txt`, 'keep\n');
  write('imports/other.txt', 'other\n');

  const classesFor = {
    maps: () => createMaps({ current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', '.memda');
  const I = path.join(base, 'i', '.memda');
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });

  // Run 0: NO mapped dir in the source, so `imports/memda` is staged as `imports/memda`.
  const first = round({ t, fromHome, toHome, classesFor, F, I, prev: null });
  assert.equal(first.equal.equal, true, `run 0 differs: ${JSON.stringify(first.equal.files)}`);
  assert.equal(fs.existsSync(path.join(I, 'imports', 'memda', 'keep.txt')), true);

  // The source gains `imports/memda`: now `imports/memda` keeps its legacy name, so keep.txt MOVES to
  // `imports/memda/keep.txt` and the staged `imports/memda/keep.txt` is a stale node.
  write('imports/memda/current.txt', 'current\n');
  const second = round({ t, fromHome, toHome, classesFor, F, I, prev: first.result.state });
  assert.equal(second.equal.equal, true, `run 1 differs: ${JSON.stringify(second.equal.files)}`);
  assert.equal(fs.existsSync(path.join(I, 'imports', 'memda', 'keep.txt')), false, 'the stale copy at the old name survived the flip');
  assert.deepEqual(fs.readdirSync(path.join(I, 'imports')).sort(), ['memda', 'other.txt', L], `imports holds ${JSON.stringify(fs.readdirSync(path.join(I, 'imports')).sort())}`);
  assert.deepEqual(fs.readdirSync(path.join(I, 'imports', 'memda')).sort(), ['current.txt']);
  assert.equal(fs.readFileSync(path.join(I, 'imports', L, 'keep.txt'), 'utf8'), 'keep\n');
});

// (f) The other direction: the source LOSES the mapped-name directory, so the entry that was staged as
// `imports/memda` is now `imports/memda`. The stale `imports/memda` tree must be removed (and pruned), and
// the result must equal a from-scratch copy of the new source.
test('a source that LOSES the mapped brand dir moves the entry, pruning the old directory', (t) => {
  const base = tmpDir(t, 'migrate-sync-branddir-flip-lose-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const root = path.join(fromHome, `.${L}`);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  write(`imports/${L}/keep.txt`, 'keep\n');
  write('imports/memda/current.txt', 'current\n');
  write('imports/other.txt', 'other\n');

  const classesFor = {
    maps: () => createMaps({ current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', '.memda');
  const I = path.join(base, 'i', '.memda');
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });

  // Run 0: the mapped dir is present, so `imports/memda` keeps its name and current.txt rides `imports/memda`.
  const first = round({ t, fromHome, toHome, classesFor, F, I, prev: null });
  assert.equal(first.equal.equal, true, `run 0 differs: ${JSON.stringify(first.equal.files)}`);
  assert.equal(fs.existsSync(path.join(I, 'imports', L, 'keep.txt')), true);

  // The source loses `imports/memda`: `imports/memda` is renamed to `imports/memda`, so keep.txt MOVES to
  // `imports/memda/keep.txt`, current.txt is deleted, and the old `imports/memda` tree is stale.
  fs.rmSync(path.join(root, 'imports', 'memda'), { recursive: true });
  const second = round({ t, fromHome, toHome, classesFor, F, I, prev: first.result.state });
  assert.equal(second.equal.equal, true, `run 1 differs: ${JSON.stringify(second.equal.files)}`);
  assert.equal(fs.existsSync(path.join(I, 'imports', L)), false, 'the stale legacy directory survived the flip');
  assert.deepEqual(fs.readdirSync(path.join(I, 'imports')).sort(), ['memda', 'other.txt'], `imports holds ${JSON.stringify(fs.readdirSync(path.join(I, 'imports')).sort())}`);
  assert.equal(fs.readFileSync(path.join(I, 'imports', 'memda', 'keep.txt'), 'utf8'), 'keep\n');
  assert.equal(fs.existsSync(path.join(I, 'imports', 'memda', 'current.txt')), false, 'the deleted source file was left behind');
});

// (g) A long run in which the brand dir never flips: many incremental rounds must leave the staged tree
// byte-equal to a SINGLE uninterrupted run (prev null) over the same final source.
test('a long brand-dir run with no flip stays byte-equal to an uninterrupted run', (t) => {
  const base = tmpDir(t, 'migrate-sync-branddir-longrun-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const root = path.join(fromHome, `.${L}`);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  write(`imports/${L}/seed.txt`, 'seed\n');
  write('imports/other.txt', 'other\n');
  write('gws-helpers/run', '#!/bin/sh\n');

  const classesFor = {
    maps: () => createMaps({ current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', '.memda');
  const I = path.join(base, 'i', '.memda');
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });

  // Five rounds of small changes UNDER the brand dir (no mapped-name sibling ever appears), each compared
  // to a fresh applyFiles.
  let prev = null;
  for (let i = 0; i < 5; i += 1) {
    write(`imports/${L}/file-${i}.txt`, `v${i}\n`);
    if (i > 0) write(`imports/${L}/file-${i - 1}.txt`, `updated-${i}\n`);
    const { result, equal } = round({ t, fromHome, toHome, classesFor, F, I, prev });
    assert.equal(equal.equal, true, `round ${i} differs: ${JSON.stringify(equal.files)}`);
    prev = result.state;
  }

  // A single uninterrupted run (prev null) over the same final source must produce the same tree.
  const I2 = path.join(base, 'i2', '.memda');
  fs.rmSync(I2, { recursive: true, force: true });
  fs.mkdirSync(I2, { recursive: true });
  const maps = classesFor.maps();
  const plan = planFiles({ fromHome, toHome, classes: classesFor.classes(maps), maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  syncFiles({ plan, stagedRoot: I2, prev: null, maps });
  const eq = checkEqual({ a: I2, b: I, excludeRel: EXCLUDE });
  assert.equal(eq.equal, true, `the incremental tree differs from an uninterrupted run: ${JSON.stringify(eq.files)}`);
});

test('syncFiles refuses a destination that escapes the staged root', (t) => {
  const base = tmpDir(t, 'migrate-sync-escape-');
  const stagedRoot = path.join(base, 'stage');
  const fakePlan = {
    ok: true,
    srcRoot: path.join(base, 'src'),
    dstRoot: path.join(base, 'real'),
    excludes: new Set(),
    entries: [
      { area: 'home', name: 'escape.txt', src: path.join(base, 'src', 'escape.txt'), dst: path.join(base, 'outside.txt'), action: 'copy' },
    ],
  };
  fs.mkdirSync(fakePlan.srcRoot, { recursive: true });
  fs.writeFileSync(path.join(base, 'src', 'escape.txt'), 'x\n');
  assert.throws(
    () => syncFiles({ plan: fakePlan, stagedRoot, prev: null, maps: createMaps({ fromHome: base, toHome: base }) }),
    /escapes the target root/,
  );
});

// ================================================================================================
// Resuming a `--sync` run killed in the middle of its FILE step.
// ================================================================================================
//
// The initial conditions these cases reproduce: a run killed mid-file-step, leaving the staged
// target populated but no `state.json` (written only on a clean finish) and no manifest (flushed once, at
// the end). The next run must not re-copy what is already there (adoption) and must
// not leave behind what the source has since lost (the sweep).

const { DatabaseSync } = require('node:sqlite');

const PINNED_MTIME = new Date('2026-01-02T03:04:05.678Z');

// Pin every mtime in a tree to one value: the tests compare the staged mtime to the source's at ms
// precision, so a fixture whose mtimes are "now" could accidentally match a half-written file. Pinning
// makes the kill and adoption cases deterministic.
function pinMtimes(root) {
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { pinMtimes(p); fs.utimesSync(p, PINNED_MTIME, PINNED_MTIME); continue; }
      if (e.isFile()) fs.utimesSync(p, PINNED_MTIME, PINNED_MTIME);
    }
  };
  walk(root);
}

// The reference tree F (applyFiles, from scratch) for a plan: what an UNINTERRUPTED run would produce.
function buildF({ base, homeDirName, plan, maps, tag = 'f' }) {
  const F = path.join(base, tag, homeDirName);
  fs.rmSync(F, { recursive: true, force: true });
  fs.mkdirSync(F, { recursive: true });
  const manifest = createManifestWriter({ targetRoot: F, at: null });
  applyFiles(rebasePlan(plan, F), { maps, manifest });
  manifest.flush({ force: true });
  return F;
}

// The plan/maps for a source home, plus its from-scratch reference tree F.
function reference({ base, fromHome, toHome, homeDirName, classesFor, tag = 'f' }) {
  const maps = classesFor.maps();
  const plan = planFiles({ fromHome, toHome, classes: classesFor.classes(maps), maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  const F = buildF({ base, homeDirName, plan, maps, tag });
  return { F, maps, plan };
}

test('the checkpoint round-trips, drops a torn last line and untrustworthy records', (t) => {
  const dir = tmpDir(t, 'migrate-sync-checkpoint-');
  const stagedRoot = path.join(dir, 'target');
  fs.mkdirSync(path.join(stagedRoot, 'data'), { recursive: true });
  fs.writeFileSync(path.join(stagedRoot, 'data', 'a.txt'), 'aaa');
  const file = path.join(dir, 'files-checkpoint.jsonl');
  const rec = (srcRel, dstRel, type, size) => ({ srcRel, record: { type, mode: 0o644, size, mtimeNs: '1', ctimeNs: '2', ino: '3', dstRel } });

  appendFileCheckpoint(file, [rec('data/a.txt', 'data/a.txt', 'file', 3), rec('data/missing.txt', 'data/missing.txt', 'file', 1)]);
  appendFileCheckpoint(file, [rec('data/short.txt', 'data/a.txt', 'file', 99)]); // staged exists, size disagrees -> not trusted
  appendFileCheckpoint(file, [rec('data/wrongtype.txt', 'data/a.txt', 'dir', 3)]); // staged is a file, record says dir
  fs.appendFileSync(file, '{"srcRel":"data/torn.txt","record"'); // a torn final line

  const read = readFileCheckpoint(file, { stagedRoot });
  assert.deepEqual(Object.keys(read.records), ['data/a.txt'], JSON.stringify(read.records));
  assert.equal(read.lines, 5, 'four records and one torn line were seen');
  assert.equal(read.torn, 1, 'the unparseable final line is counted, never trusted');
  assert.equal(read.invalid, 3, 'a missing staged node, a short file and a wrong type are dropped');

  // No file at all reads as an empty checkpoint.
  assert.deepEqual(readFileCheckpoint(path.join(dir, 'nope.jsonl'), { stagedRoot }), { records: {}, torn: 0, invalid: 0, lines: 0 });
});

test('a run killed mid-file-step resumes to the same tree, manifest and state.files', (t) => {
  const base = tmpDir(t, 'migrate-sync-resume-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const homeDirName = `.${L}`;
  seedLegacyHome(fromHome, homeDirName, path.join(fromHome, homeDirName, 'data'));
  pinMtimes(fromHome);
  const classesFor = { maps: () => createMaps({ fromHome, toHome }), classes: (maps) => manifestFor(maps) };

  const { F, maps, plan } = reference({ base, fromHome, toHome, homeDirName, classesFor, tag: 'f' });
  const I = path.join(base, 'i', homeDirName);
  fs.rmSync(I, { recursive: true, force: true });

  // The kill: `copyEntry` calls `fs.utimesSync` once per file it finishes, so patching it to throw on the
  // 4th call leaves the first three files byte-complete in the staged tree and then dies -- with no
  // manifest (`syncFiles` flushes it once, at the end) and no state.json: exactly a kill mid-file-step.
  const realUtimes = fs.utimesSync;
  let calls = 0;
  fs.utimesSync = (p, a, m) => {
    calls += 1;
    if (calls > 3) { const error = new Error('simulated kill'); error.code = 'SIMKILL'; throw error; }
    return realUtimes(p, a, m);
  };
  try {
    assert.throws(() => syncFiles({ plan, stagedRoot: I, prev: null, maps }), /simulated kill/);
  } finally {
    fs.utimesSync = realUtimes;
  }
  assert.equal(fs.existsSync(path.join(I, 'migrate', 'files-manifest.json')), false, 'a killed run left no manifest');

  // Count the file writes a pass makes: `copyEntry`/`writeTransformed` call `fs.utimesSync` once per file
  // they finish, so this is the write count (a resumed run must make strictly fewer).
  const countWrites = (fn) => {
    const real = fs.utimesSync;
    let n = 0;
    fs.utimesSync = (p, a, m) => { n += 1; return real(p, a, m); };
    try { return { n: (fn(), n) }; } finally { fs.utimesSync = real; }
  };

  // The resume: no state, no checkpoint -- adoption must take the files a killed run left complete.
  let resumed;
  const resumeWrites = countWrites(() => { resumed = syncFiles({ plan, stagedRoot: I, prev: null, maps }); }).n;
  const equal = checkEqual({ a: F, b: I, excludeRel: EXCLUDE });
  assert.equal(equal.equal, true, `resumed run differs: ${JSON.stringify(equal.files)}`);
  const verify = verifyFiles({ targetRoot: I, srcRoot: plan.srcRoot, manifest: readManifest(I), maps, transform: runTransformer });
  assert.equal(verify.ok, true, `resumed verify-files: ${JSON.stringify(verify.mismatches)}`);
  assert.ok(resumed.counts.adopted > 0, `nothing was adopted: ${JSON.stringify(resumed.counts)}`);

  // The resumed run's manifest + state.files equal an UNINTERRUPTED sync run over the same source, and no
  // path is written twice: each is ADOPTED or (re)copied/transformed, never both.
  const I2 = path.join(base, 'i2', homeDirName);
  fs.rmSync(I2, { recursive: true, force: true });
  let clean;
  const cleanWrites = countWrites(() => { clean = syncFiles({ plan, stagedRoot: I2, prev: null, maps }); }).n;
  assert.deepEqual(resumed.state.files, clean.state.files, 'state.files differs from an uninterrupted run');
  assert.deepEqual(resumed.manifest.entries, clean.manifest.entries, 'the manifest differs from an uninterrupted run');
  assert.equal(
    resumed.counts.adopted + resumed.counts.copied + resumed.counts.transformed,
    clean.counts.copied + clean.counts.transformed,
    'the resumed run wrote a different number of paths than an uninterrupted one',
  );
  assert.ok(resumeWrites < cleanWrites, `the resume rewrote as much as a from-scratch run: ${resumeWrites} vs ${cleanWrites}`);
});

test('a truncated or wrong-bytes staged file is redone, not adopted', (t) => {
  const base = tmpDir(t, 'migrate-sync-halfwritten-');
  const srcRoot = path.join(base, 'src');
  const dstRoot = path.join(base, 'real');
  const stagedRoot = path.join(base, 'stage');
  fs.mkdirSync(srcRoot, { recursive: true });
  const src = path.join(srcRoot, 'note.txt');
  fs.writeFileSync(src, 'deep\n');
  fs.utimesSync(src, PINNED_MTIME, PINNED_MTIME);
  const plan = {
    ok: true, srcRoot, dstRoot, excludes: new Set(),
    entries: [{ area: 'home', name: 'note.txt', src, dst: path.join(dstRoot, 'note.txt'), action: 'copy' }],
  };
  const maps = createMaps({ fromHome: base, toHome: base });
  assert.equal(syncFiles({ plan, stagedRoot, prev: null, maps }).counts.copied, 1);
  const staged = path.join(stagedRoot, 'note.txt');

  // A stage cut SHORT: same mtime, wrong size -- the size check alone rejects it.
  fs.truncateSync(staged, 2);
  fs.utimesSync(staged, PINNED_MTIME, PINNED_MTIME);
  const short = syncFiles({ plan, stagedRoot, prev: null, maps });
  assert.equal(fs.readFileSync(staged, 'utf8'), 'deep\n', 'the truncated file was not restored');
  assert.equal(short.counts.adopted, 0, 'a truncated staged file was adopted');
  assert.equal(short.counts.copied, 1, 'the truncated file must be re-copied');

  // Right SIZE, wrong BYTES, same mode and mtime: only the byte hash catches it.
  fs.writeFileSync(staged, 'XXXX\n'); // same 5 bytes as 'deep\n'
  fs.chmodSync(staged, fs.lstatSync(src).mode & 0o7777);
  fs.utimesSync(staged, PINNED_MTIME, PINNED_MTIME);
  const wrong = syncFiles({ plan, stagedRoot, prev: null, maps });
  assert.equal(fs.readFileSync(staged, 'utf8'), 'deep\n', 'the wrong-bytes file was not restored');
  assert.equal(wrong.counts.adopted, 0, 'a wrong-bytes staged file was adopted (the hash was not compared)');
  assert.equal(wrong.counts.copied, 1, 'the wrong-bytes file must be re-copied');
});

test('a source changed after the kill is redone (new mtime, and mtime-restored)', (t) => {
  const base = tmpDir(t, 'migrate-sync-srcchanged-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const homeDirName = `.${L}`;
  const { root } = seedLegacyHome(fromHome, homeDirName, path.join(fromHome, homeDirName, 'data'));
  pinMtimes(fromHome);
  const classesFor = { maps: () => createMaps({ fromHome, toHome }), classes: (maps) => manifestFor(maps) };

  // Case 1: the source changes to the same size with a NEW mtime -- the mtime compare alone catches it.
  {
    const maps = classesFor.maps();
    const plan = planFiles({ fromHome, toHome, classes: classesFor.classes(maps), maps });
    assert.equal(plan.ok, true);
    const I = path.join(base, 'i1', homeDirName);
    fs.rmSync(I, { recursive: true, force: true });
    syncFiles({ plan, stagedRoot: I, prev: null, maps }); // stage the ORIGINAL source
    const secret = path.join(root, 'secrets', 'token');
    fs.writeFileSync(secret, 'ZZZRET\n'); // same 7 bytes as 'sekret\n', fresh mtime
    const maps2 = classesFor.maps();
    const plan2 = planFiles({ fromHome, toHome, classes: classesFor.classes(maps2), maps: maps2 });
    assert.equal(plan2.ok, true);
    const resumed = syncFiles({ plan: plan2, stagedRoot: I, prev: null, maps: maps2 });
    assert.equal(fs.readFileSync(path.join(I, 'secrets', 'token'), 'utf8'), 'ZZZRET\n', 'a same-size source change was not carried');
    const F = buildF({ base, homeDirName, plan: plan2, maps: maps2, tag: 'f1' });
    assert.equal(checkEqual({ a: F, b: I, excludeRel: EXCLUDE }).equal, true, 'new-mtime resume differs');
  }

  // Case 2: the source changes to the same size and its mtime is RESTORED -- only the byte hash catches
  // it. The staged copy still holds the OLD bytes, so the hash differs and the file is re-copied.
  {
    const maps = classesFor.maps();
    const plan = planFiles({ fromHome, toHome, classes: classesFor.classes(maps), maps });
    assert.equal(plan.ok, true);
    const I = path.join(base, 'i2', homeDirName);
    fs.rmSync(I, { recursive: true, force: true });
    syncFiles({ plan, stagedRoot: I, prev: null, maps });
    const secret = path.join(root, 'secrets', 'token');
    const stat = fs.statSync(secret);
    fs.writeFileSync(secret, 'QQQQQQ\n'); // same 7 bytes as 'sekret\n'
    fs.utimesSync(secret, stat.atime, stat.mtime); // mtime restored to the source's own recorded value
    const maps2 = classesFor.maps();
    const plan2 = planFiles({ fromHome, toHome, classes: classesFor.classes(maps2), maps: maps2 });
    assert.equal(plan2.ok, true);
    const resumed = syncFiles({ plan: plan2, stagedRoot: I, prev: null, maps: maps2 });
    assert.equal(fs.readFileSync(path.join(I, 'secrets', 'token'), 'utf8'), 'QQQQQQ\n', 'a hash-only source change was not carried');
    const F = buildF({ base, homeDirName, plan: plan2, maps: maps2, tag: 'f2' });
    assert.equal(checkEqual({ a: F, b: I, excludeRel: EXCLUDE }).equal, true, 'mtime-restored resume differs');
  }
});

test('a copy-class SQLite file is never adopted', (t) => {
  const base = tmpDir(t, 'migrate-sync-sqlite-');
  const srcRoot = path.join(base, 'src');
  const dstRoot = path.join(base, 'real');
  const stagedRoot = path.join(base, 'stage');
  fs.mkdirSync(srcRoot, { recursive: true });
  fs.mkdirSync(stagedRoot, { recursive: true });
  // A REAL SQLite database, copy-class (not an `archive` entry): `copyEntry` snapshots it.
  const dbPath = path.join(srcRoot, 'app.db');
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'one')");
  db.close();

  const plan = {
    ok: true, srcRoot, dstRoot, excludes: new Set(),
    entries: [{ area: 'home', name: 'app.db', src: dbPath, dst: path.join(dstRoot, 'app.db'), action: 'copy' }],
  };
  const maps = createMaps({ fromHome: base, toHome: base });
  const first = syncFiles({ plan, stagedRoot, prev: null, maps });
  assert.equal(first.counts.copied, 1);
  // Stage a BYTE-IDENTICAL copy of the source over the snapshot, with the same mode and mtime: if the
  // SQLite guard were missing, adoption would take it (size, mode, mtime and hash all match).
  const staged = path.join(stagedRoot, 'app.db');
  const srcStat = fs.lstatSync(dbPath);
  fs.unlinkSync(staged);
  const bytes = fs.readFileSync(dbPath);
  fs.writeFileSync(staged, bytes);
  fs.chmodSync(staged, srcStat.mode & 0o7777);
  fs.utimesSync(staged, srcStat.atime, srcStat.mtime);

  const second = syncFiles({ plan, stagedRoot, prev: null, maps });
  assert.equal(second.counts.adopted, 0, 'a copy-class SQLite file was adopted -- its staged bytes are not the source bytes');
  assert.equal(second.counts.copied, 1, 'the SQLite file must go back through the snapshot path');
});

test('a source file deleted after the kill is swept from inside its directory entry', (t) => {
  const base = tmpDir(t, 'migrate-sync-sweep-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const homeDirName = `.${L}`;
  const { root } = seedLegacyHome(fromHome, homeDirName, path.join(fromHome, homeDirName, 'data'));
  pinMtimes(fromHome);
  const classesFor = { maps: () => createMaps({ fromHome, toHome }), classes: (maps) => manifestFor(maps) };
  const maps = classesFor.maps();
  const plan = planFiles({ fromHome, toHome, classes: classesFor.classes(maps), maps });
  assert.equal(plan.ok, true);
  const I = path.join(base, 'i', homeDirName);
  fs.rmSync(I, { recursive: true, force: true });
  // The killed run staged the whole tree.
  syncFiles({ plan, stagedRoot: I, prev: null, maps });
  const stray = path.join(I, 'gws-helpers', 'nested', 'deep.txt');
  assert.equal(fs.existsSync(stray), true);

  // The source loses that file after the kill; the resume must not leave its staged copy behind.
  fs.rmSync(path.join(root, 'gws-helpers', 'nested', 'deep.txt'));
  const maps2 = classesFor.maps();
  const plan2 = planFiles({ fromHome, toHome, classes: classesFor.classes(maps2), maps: maps2 });
  assert.equal(plan2.ok, true, JSON.stringify(plan2.unclassified));
  const resumed = syncFiles({ plan: plan2, stagedRoot: I, prev: null, maps: maps2 });
  assert.equal(fs.existsSync(stray), false, 'the deleted source file was left behind in the staged tree');
  assert.ok(resumed.counts.swept >= 1, `nothing was swept: ${JSON.stringify(resumed.counts)}`);

  // And the result equals an uninterrupted run over the modified source.
  const F = path.join(base, 'f', homeDirName);
  fs.rmSync(F, { recursive: true, force: true });
  fs.mkdirSync(F, { recursive: true });
  const fManifest = createManifestWriter({ targetRoot: F, at: null });
  applyFiles(rebasePlan(plan2, F), { maps: maps2, manifest: fManifest });
  fManifest.flush({ force: true });
  const equal = checkEqual({ a: F, b: I, excludeRel: EXCLUDE });
  assert.equal(equal.equal, true, `swept resume differs: ${JSON.stringify(equal.files)}`);
});

test('top-level leftovers no plan entry names are reported, never removed', (t) => {
  const base = tmpDir(t, 'migrate-sync-leftover-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const homeDirName = `.${L}`;
  seedLegacyHome(fromHome, homeDirName, path.join(fromHome, homeDirName, 'data'));
  pinMtimes(fromHome);
  const classesFor = { maps: () => createMaps({ fromHome, toHome }), classes: (maps) => manifestFor(maps) };
  const maps = classesFor.maps();
  const plan = planFiles({ fromHome, toHome, classes: classesFor.classes(maps), maps });
  const I = path.join(base, 'i', homeDirName);
  fs.rmSync(I, { recursive: true, force: true });
  // A top-level node the killed run left that no plan entry names.
  fs.mkdirSync(path.join(I, 'ghost-dir'), { recursive: true });
  fs.writeFileSync(path.join(I, 'ghost-dir', 'x'), 'x');

  const resumed = syncFiles({ plan, stagedRoot: I, prev: null, maps });
  assert.equal(fs.existsSync(path.join(I, 'ghost-dir')), true, 'a top-level leftover must NOT be removed');
  assert.ok(resumed.leftovers.count >= 1, `leftovers not reported: ${JSON.stringify(resumed.leftovers)}`);
  assert.ok(resumed.leftovers.names.includes('ghost-dir'), JSON.stringify(resumed.leftovers));
});

// ================================================================================================
// The overlay fix, on the INCREMENTAL path. A legacy home's `overlays/<layer>` may be a SYMLINK into
// a shared overlay directory outside the home. A `--sync` delta pass must MATERIALISE it: write a
// private real directory in the staged target, transform only the staged copy, and never write through
// the link -- writing through it can unlink the source file, destroying the overlay while writing
// nothing.
// ================================================================================================

const OVERLAY_LEGACY_ID = `${LEGACY.spellings[11]}_${LEGACY.spellings[11]}_telemetry`;
const OVERLAY_CURRENT_ID = `${EXPORT_CURRENT.spellings[11]}_${EXPORT_CURRENT.spellings[11]}_telemetry`;

// A legacy home whose `overlays/personal` is a symlink to a readable directory OUTSIDE the home (the
// shared overlay directory the link points at). The SOURCE home is the legacy `.memda`;
// the target home's `.memda` name is the maps'. Returns the shared dir and its file.
function seedSymlinkedOverlay(fromHome, base) {
  const root = path.join(fromHome, `.${L}`);
  const shared = path.join(base, 'profile-checkout', 'personal');
  fs.mkdirSync(path.join(shared, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'feature-defaults.json'), `{\n  "_comment": "owner overlay",\n  "${OVERLAY_LEGACY_ID}": true\n}\n`);
  fs.writeFileSync(path.join(shared, 'nested', 'deep.txt'), 'deep\n');
  fs.mkdirSync(path.join(root, 'overlays'), { recursive: true });
  fs.symlinkSync(shared, path.join(root, 'overlays', 'personal'));
  return { root, shared, sharedFile: path.join(shared, 'feature-defaults.json') };
}

test('a symlinked overlay layer is materialised by a sync pass, and the shared file is never written', (t) => {
  const base = tmpDir(t, 'migrate-sync-overlay-link-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const homeDirName = '.memda';
  const { root, sharedFile } = seedSymlinkedOverlay(fromHome, base);
  assert.notEqual(OVERLAY_CURRENT_ID, OVERLAY_LEGACY_ID, 'the export pair must move the id, or this proof is vacuous');

  const classesFor = {
    maps: () => createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', homeDirName);
  const I = path.join(base, 'i', homeDirName);
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });

  const dstLayer = path.join(I, 'overlays', 'personal');
  const readTarget = () => JSON.parse(fs.readFileSync(path.join(dstLayer, 'feature-defaults.json'), 'utf8'));

  // ---- the layer link is materialised as a REAL directory; the shared file is only read.
  const first = round({ t, fromHome, toHome, classesFor, F, I, prev: null });
  assert.equal(first.equal.equal, true, `pass 0 differs: ${JSON.stringify(first.equal.files)}`);
  const layerStat = fs.lstatSync(dstLayer);
  assert.equal(layerStat.isSymbolicLink(), false, 'the staged layer is a link');
  assert.equal(layerStat.isDirectory(), true, 'the staged layer is a real directory');
  assert.deepEqual(Object.keys(readTarget()), ['_comment', OVERLAY_CURRENT_ID], 'the staged copy holds the current-brand id');
  assert.equal(fs.readFileSync(path.join(dstLayer, 'nested', 'deep.txt'), 'utf8'), 'deep\n', 'a nested file is materialised');
  assert.equal(fs.lstatSync(path.join(root, 'overlays', 'personal')).isSymbolicLink(), true, 'the source link is intact');
  const sharedHash0 = sha256Hex(fs.readFileSync(sharedFile));
  assert.equal(sharedHash0, sha256Hex(Buffer.from(`{\n  "_comment": "owner overlay",\n  "${OVERLAY_LEGACY_ID}": true\n}\n`)), 'the shared file was written');

  // ---- the shared file changes (the operator edits the legacy overlay): the delta pass must notice.
  fs.writeFileSync(sharedFile, `{\n  "_comment": "owner overlay",\n  "${OVERLAY_LEGACY_ID}": false\n}\n`);
  const sharedHash1 = sha256Hex(fs.readFileSync(sharedFile));
  const second = round({ t, fromHome, toHome, classesFor, F, I, prev: first.result.state });
  assert.equal(second.equal.equal, true, `differs: ${JSON.stringify(second.equal.files)}`);
  assert.equal(second.result.counts.copied, 1, `the changed shared file must be re-translated: ${JSON.stringify(second.result.counts)}`);
  assert.equal(readTarget()[OVERLAY_CURRENT_ID], false, 'the staged copy carries the new value, under the current id');
  assert.equal(fs.lstatSync(path.join(root, 'overlays', 'personal')).isSymbolicLink(), true, 'the source link is intact');
  assert.equal(sha256Hex(fs.readFileSync(sharedFile)), sharedHash1, 'the shared file was written through the link');

  // ---- nothing changed -> the materialised copy is a no-op.
  const third = round({ t, fromHome, toHome, classesFor, F, I, prev: second.result.state });
  assert.equal(third.equal.equal, true, `pass 2 differs: ${JSON.stringify(third.equal.files)}`);
  assert.equal(third.result.counts.transformed, 0, `nothing changed, nothing transformed: ${JSON.stringify(third.result.counts)}`);
  assert.equal(third.result.counts.copied, 0, `nothing changed, nothing copied: ${JSON.stringify(third.result.counts)}`);
  assert.equal(sha256Hex(fs.readFileSync(sharedFile)), sharedHash1, 'the shared file was written');
});

test('a pre-fix staged target holding an overlay LINK is replaced by a real directory, never written through', (t) => {
  const base = tmpDir(t, 'migrate-sync-overlay-prefix-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const homeDirName = '.memda';
  const { root, shared, sharedFile } = seedSymlinkedOverlay(fromHome, base);
  const sharedHash = sha256Hex(fs.readFileSync(sharedFile));

  const classesFor = {
    maps: () => createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', homeDirName);
  const I = path.join(base, 'i', homeDirName);
  fs.mkdirSync(F, { recursive: true });
  // The pre-fix artifact: the staged tree already holds the LINK the old pass created, at the layer path.
  fs.mkdirSync(path.join(I, 'overlays'), { recursive: true });
  fs.symlinkSync(shared, path.join(I, 'overlays', 'personal'));

  const { result, equal } = round({ t, fromHome, toHome, classesFor, F, I, prev: null });
  assert.equal(equal.equal, true, `differs: ${JSON.stringify(equal.files)}`);
  const dstLayer = path.join(I, 'overlays', 'personal');
  const stat = fs.lstatSync(dstLayer);
  assert.equal(stat.isSymbolicLink(), false, 'the pre-fix link was not replaced');
  assert.equal(stat.isDirectory(), true, 'the overlay layer must be a real directory');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dstLayer, 'feature-defaults.json'), 'utf8'))[OVERLAY_CURRENT_ID], true);
  assert.equal(sha256Hex(fs.readFileSync(sharedFile)), sharedHash, 'the link destination was written through');
  assert.equal(fs.lstatSync(path.join(root, 'overlays', 'personal')).isSymbolicLink(), true, 'the source link is intact');
  assert.equal(result.vanished.count, 0, JSON.stringify(result.vanished));
});

// The narrower shape: `overlays/personal` is a REAL directory, but the FILE inside it (`feature-defaults.json`,
// which has its OWN nested transform entry) is a symlink to a shared file. The nested transform entry is not
// under the materializeLinks walk, so the file's own link must still be materialised (a real file in the
// target) and transformed there; `applyFiles` already does this, so the --sync pass must agree.
test('a symlinked feature-defaults.json under a real overlay layer is materialised and transformed in the target', (t) => {
  const base = tmpDir(t, 'migrate-sync-overlay-file-link-');
  const fromHome = path.join(base, 'alice');
  const toHome = path.join(base, 'realhome');
  const homeDirName = '.memda';
  const root = path.join(fromHome, `.${L}`);
  const sharedDir = path.join(base, 'profile-checkout', 'profile-src');
  fs.mkdirSync(sharedDir, { recursive: true });
  const sharedFile = path.join(sharedDir, 'personal-feature-defaults.json');
  fs.writeFileSync(sharedFile, `{\n  "_comment": "owner overlay",\n  "${OVERLAY_LEGACY_ID}": true\n}\n`);
  fs.mkdirSync(path.join(root, 'overlays', 'personal'), { recursive: true });
  fs.symlinkSync(sharedFile, path.join(root, 'overlays', 'personal', 'feature-defaults.json'));

  const classesFor = {
    maps: () => createMaps({ legacy: LEGACY, current: EXPORT_CURRENT, fromHome, toHome }),
    classes: (maps) => manifestFor(maps),
  };
  const F = path.join(base, 'f', homeDirName);
  const I = path.join(base, 'i', homeDirName);
  fs.mkdirSync(F, { recursive: true });
  fs.mkdirSync(I, { recursive: true });
  assert.notEqual(OVERLAY_CURRENT_ID, OVERLAY_LEGACY_ID, 'the export pair must move the id, or this proof is vacuous');
  const srcLink = path.join(root, 'overlays', 'personal', 'feature-defaults.json');
  const dstFile = path.join(I, 'overlays', 'personal', 'feature-defaults.json');
  const sharedHash0 = sha256Hex(fs.readFileSync(sharedFile));

  // ---- the file link is materialised as a REAL file; the shared file is only read.
  const first = round({ t, fromHome, toHome, classesFor, F, I, prev: null });
  assert.equal(first.equal.equal, true, `pass 0 differs: ${JSON.stringify(first.equal.files)}`);
  assert.equal(fs.lstatSync(dstFile).isSymbolicLink(), false, 'the staged file is a link');
  assert.equal(JSON.parse(fs.readFileSync(dstFile, 'utf8'))[OVERLAY_CURRENT_ID], true, 'the staged copy holds the current-brand id');
  assert.equal(sha256Hex(fs.readFileSync(sharedFile)), sharedHash0, 'the shared file was written through the link');
  assert.equal(fs.lstatSync(srcLink).isSymbolicLink(), true, 'the source file link is intact');

  // ---- the shared file changes: the delta pass must re-transform the TARGET copy.
  fs.writeFileSync(sharedFile, `{\n  "_comment": "owner overlay",\n  "${OVERLAY_LEGACY_ID}": false\n}\n`);
  const sharedHash1 = sha256Hex(fs.readFileSync(sharedFile));
  const second = round({ t, fromHome, toHome, classesFor, F, I, prev: first.result.state });
  assert.equal(second.equal.equal, true, `differs: ${JSON.stringify(second.equal.files)}`);
  assert.equal(second.result.counts.copied, 1, `the changed shared file must be re-translated: ${JSON.stringify(second.result.counts)}`);
  assert.equal(JSON.parse(fs.readFileSync(dstFile, 'utf8'))[OVERLAY_CURRENT_ID], false, 'the staged copy carries the new value, under the current id');
  assert.equal(sha256Hex(fs.readFileSync(sharedFile)), sharedHash1, 'the shared file was written through the link');
  assert.equal(fs.lstatSync(srcLink).isSymbolicLink(), true, 'the source file link is intact');
});

// ------------------------------------------------------------------------------------------------
// A sync pass must not refuse a file the LIVE source deleted while the pass ran.
//
// The race: a non-final `migrate --sync` pass runs against a live source whose file vanishes mid-pass,
// so the file is missing from BOTH the source and the target and verify-files refuses it with
// `verify-files: <rel>: missing from the target` once per vanished file. Two rules make that a
// non-event:
//
//   * a sync COPY/ARCHIVE/ADOPT manifest entry records its SOURCE rel (`src`, POSIX, relative to the
//     source root -- the same field a transform entry carries), so `verifyFiles`' existing
//     vanished-source tolerance (`entrySourceVanished`) covers it; and
//   * a target node the pass itself DELETES or SWEEPS has its manifest entry (and every entry under a
//     deleted directory) dropped, so verify-files never expects a file the pass just removed.
//
// The rule is NOT weakened for the honest case: a source still present whose target is missing stays a
// real mismatch. `src` is additive -- an older manifest (a copy entry without it) verifies unchanged.

// A two-file source (`a/x.jsonl`, `b/y.jsonl`), both plain COPY entries, with a staged tree and maps
// rooted at the fixture base. No real home or port is touched; everything is under os.tmpdir().
function twoFileFixture(t, tag) {
  const base = tmpDir(t, tag);
  const srcRoot = path.join(base, 'src');
  const dstRoot = path.join(base, 'real');
  const stagedRoot = path.join(base, 'stage');
  fs.mkdirSync(path.join(srcRoot, 'a'), { recursive: true });
  fs.mkdirSync(path.join(srcRoot, 'b'), { recursive: true });
  fs.writeFileSync(path.join(srcRoot, 'a', 'x.jsonl'), '{"n":1}\n');
  fs.writeFileSync(path.join(srcRoot, 'b', 'y.jsonl'), '{"n":2}\n');
  const entry = (rel) => ({
    area: 'home',
    name: rel,
    src: path.join(srcRoot, ...rel.split('/')),
    dst: path.join(dstRoot, ...rel.split('/')),
    action: 'copy',
  });
  return {
    base,
    srcRoot,
    dstRoot,
    stagedRoot,
    maps: createMaps({ fromHome: base, toHome: base }),
    plan: { ok: true, srcRoot, dstRoot, excludes: new Set(), entries: [entry('a/x.jsonl'), entry('b/y.jsonl')] },
  };
}

// The `[rel, src]` pair of every manifest entry, order-independent.
const srcByRel = (manifest) => Object.fromEntries(manifest.entries.map((entry) => [entry.rel, entry.src]));

test('a sync copy records its source, so a file the live source deletes under the pass is TOLERATED, not refused', (t) => {
  const f = twoFileFixture(t, 'migrate-sync-vanished-');
  const first = syncFiles({ plan: f.plan, stagedRoot: f.stagedRoot, prev: null, maps: f.maps });
  assert.equal(first.counts.copied, 2, JSON.stringify(first.counts));
  // Every copy entry names its source rel (POSIX, relative to the source root).
  assert.deepEqual(srcByRel(readManifest(f.stagedRoot)), { 'a/x.jsonl': 'a/x.jsonl', 'b/y.jsonl': 'b/y.jsonl' });

  // The race, played deterministically (no timing): after the file step copied `a/x.jsonl`, the live
  // source deletes it, and its staged copy goes too -- the "missing from BOTH" state.
  fs.rmSync(path.join(f.srcRoot, 'a', 'x.jsonl'));
  fs.rmSync(path.join(f.stagedRoot, 'a', 'x.jsonl'));

  // verify-files passes: the vanished source is tolerated, never a refusal.
  const verify = verifyFiles({ targetRoot: f.stagedRoot, srcRoot: f.srcRoot, manifest: readManifest(f.stagedRoot), maps: f.maps, transform: runTransformer });
  assert.equal(verify.ok, true, JSON.stringify(verify.mismatches));
  assert.deepEqual(verify.mismatches, []);

  // ...and the verify-files STEP names it in a COUNT (`vanished`), not a refusal.
  const step = runVerifyFilesStep({ targetRoot: f.stagedRoot, srcRoot: f.srcRoot, maps: f.maps });
  assert.equal(step.ok, true, JSON.stringify(step.mismatches));
  assert.deepEqual(step.mismatches, []);
  assert.equal(step.vanished.count, 1, JSON.stringify(step.vanished));
  assert.deepEqual(step.vanished.sample, ['a/x.jsonl']);
});

test('a sync ADOPTION records its source too, so a later vanish is tolerated the same way', (t) => {
  const f = twoFileFixture(t, 'migrate-sync-adopt-src-');
  syncFiles({ plan: f.plan, stagedRoot: f.stagedRoot, prev: null, maps: f.maps });
  // A resume over the already-complete staged tree ADOPTS the byte-identical files instead of re-copying.
  const resumed = syncFiles({ plan: f.plan, stagedRoot: f.stagedRoot, prev: null, maps: f.maps });
  assert.ok(resumed.counts.adopted >= 1, `nothing was adopted: ${JSON.stringify(resumed.counts)}`);
  assert.deepEqual(srcByRel(readManifest(f.stagedRoot)), { 'a/x.jsonl': 'a/x.jsonl', 'b/y.jsonl': 'b/y.jsonl' });

  fs.rmSync(path.join(f.srcRoot, 'a', 'x.jsonl'));
  fs.rmSync(path.join(f.stagedRoot, 'a', 'x.jsonl'));
  const step = runVerifyFilesStep({ targetRoot: f.stagedRoot, srcRoot: f.srcRoot, maps: f.maps });
  assert.equal(step.ok, true, JSON.stringify(step.mismatches));
  assert.equal(step.vanished.count, 1, JSON.stringify(step.vanished));
});

test('a file still present in the SOURCE but missing from the target stays a real mismatch', (t) => {
  const f = twoFileFixture(t, 'migrate-sync-stillpresent-');
  syncFiles({ plan: f.plan, stagedRoot: f.stagedRoot, prev: null, maps: f.maps });
  // The SOURCE keeps `a/x.jsonl`; only the target copy is removed.
  fs.rmSync(path.join(f.stagedRoot, 'a', 'x.jsonl'));

  const verify = verifyFiles({ targetRoot: f.stagedRoot, srcRoot: f.srcRoot, manifest: readManifest(f.stagedRoot), maps: f.maps, transform: runTransformer });
  assert.equal(verify.ok, false);
  assert.deepEqual(verify.mismatches, ['a/x.jsonl: missing from the target']);

  const step = runVerifyFilesStep({ targetRoot: f.stagedRoot, srcRoot: f.srcRoot, maps: f.maps });
  assert.equal(step.ok, false);
  assert.equal(step.vanished.count, 0, 'a source that is still there is never counted vanished');
});

test('a second pass drops the entry of a source file it deletes, so verify-files never expects it', (t) => {
  const f = twoFileFixture(t, 'migrate-sync-dropped-');
  const p1 = syncFiles({ plan: f.plan, stagedRoot: f.stagedRoot, prev: null, maps: f.maps });
  assert.equal(p1.counts.copied, 2, JSON.stringify(p1.counts));

  // The source loses `b/y.jsonl` between passes; the previous state (as state.json would carry it) still
  // names it, so the pass must remove both its staged copy AND its manifest entry.
  fs.rmSync(path.join(f.srcRoot, 'b', 'y.jsonl'));
  const plan2 = { ...f.plan, entries: f.plan.entries.filter((entry) => entry.name !== 'b/y.jsonl') };
  const p2 = syncFiles({ plan: plan2, stagedRoot: f.stagedRoot, prev: JSON.parse(JSON.stringify(p1.state)), maps: f.maps });

  assert.equal(fs.existsSync(path.join(f.stagedRoot, 'b', 'y.jsonl')), false, 'the pass deleted the staged copy');
  assert.ok(p2.counts.deleted >= 1, JSON.stringify(p2.counts));
  // The manifest the pass WROTE no longer lists it -- so verify-files never expects it.
  assert.deepEqual(readManifest(f.stagedRoot).entries.map((entry) => entry.rel), ['a/x.jsonl']);

  const step = runVerifyFilesStep({ targetRoot: f.stagedRoot, srcRoot: f.srcRoot, maps: f.maps });
  assert.equal(step.ok, true, JSON.stringify(step.mismatches));
  assert.equal(step.vanished.count, 0, 'the dropped entry was not merely tolerated: it is gone from the manifest');
});

test('an old-shape manifest (copy entries without src) still verifies as before', (t) => {
  const f = twoFileFixture(t, 'migrate-sync-oldschema-');
  // A manifest an OLDER version wrote: a copy entry with no `src` field at all.
  fs.mkdirSync(path.join(f.stagedRoot, 'a'), { recursive: true });
  const bytes = fs.readFileSync(path.join(f.srcRoot, 'a', 'x.jsonl'));
  fs.writeFileSync(path.join(f.stagedRoot, 'a', 'x.jsonl'), bytes);
  const writer = createManifestWriter({ targetRoot: f.stagedRoot });
  writer.record({ rel: 'a/x.jsonl', action: 'copy', bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), mode: 0o644 });
  writer.flush({ force: true });

  // Target present: ok, exactly as before -- the verifier never REQUIRES `src`.
  const ok = verifyFiles({ targetRoot: f.stagedRoot, srcRoot: f.srcRoot, manifest: readManifest(f.stagedRoot), maps: f.maps, transform: runTransformer });
  assert.equal(ok.ok, true, JSON.stringify(ok.mismatches));
  assert.equal(ok.checked, 1);

  // Target AND source both gone: with no recorded `src` nothing can be told from a real loss, so it stays
  // a refusal -- the pre-existing rule, unchanged by this fix.
  fs.rmSync(path.join(f.stagedRoot, 'a', 'x.jsonl'));
  fs.rmSync(path.join(f.srcRoot, 'a', 'x.jsonl'));
  const refused = verifyFiles({ targetRoot: f.stagedRoot, srcRoot: f.srcRoot, manifest: readManifest(f.stagedRoot), maps: f.maps, transform: runTransformer });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.mismatches, ['a/x.jsonl: missing from the target']);
});

// ── a stage an OLDER sync wrote (its carried entries name no src) ────────────────────────────────────
//
// `state.json`'s records are keyed by the SOURCE rel, so that key IS the missing `src`. Seeding (and the
// unchanged carry) fills it with `withSrc`, so a stage first written before this fix still gets the
// vanished-source tolerance on the next pass -- no migration of the state file is needed.

test('an existing stage whose carried entries name no src is tagged by the next pass, so a later vanish is tolerated', (t) => {
  const f = twoFileFixture(t, 'migrate-sync-oldsrc-');
  const p1 = syncFiles({ plan: f.plan, stagedRoot: f.stagedRoot, prev: null, maps: f.maps });
  assert.equal(p1.counts.copied, 2, JSON.stringify(p1.counts));

  // Rewrite the state exactly as an OLDER sync left it: a copy record with no `src` field at all.
  const oldShape = JSON.parse(JSON.stringify(p1.state));
  for (const record of Object.values(oldShape.files)) {
    if (record && record.manifest) delete record.manifest.src;
  }
  assert.equal(
    Object.values(oldShape.files).every((record) => !record.manifest || record.manifest.src === undefined),
    true,
    'the seeded state names no source',
  );

  // The source is unchanged, so the next pass carries both entries from `prev` untouched; `withSrc` fills
  // the missing source from the state key, so the manifest it WRITES names both sources.
  const p2 = syncFiles({ plan: f.plan, stagedRoot: f.stagedRoot, prev: oldShape, maps: f.maps });
  assert.equal(p2.counts.unchanged, 2, JSON.stringify(p2.counts));
  assert.deepEqual(srcByRel(readManifest(f.stagedRoot)), { 'a/x.jsonl': 'a/x.jsonl', 'b/y.jsonl': 'b/y.jsonl' });

  // The source then deletes `a/x.jsonl` and its staged copy goes with it: the carried entry (tagged by
  // this pass, not by the old writer) is TOLERATED, exactly as one this version wrote would be.
  fs.rmSync(path.join(f.srcRoot, 'a', 'x.jsonl'));
  fs.rmSync(path.join(f.stagedRoot, 'a', 'x.jsonl'));
  const step = runVerifyFilesStep({ targetRoot: f.stagedRoot, srcRoot: f.srcRoot, maps: f.maps });
  assert.equal(step.ok, true, JSON.stringify(step.mismatches));
  assert.equal(step.vanished.count, 1, JSON.stringify(step.vanished));
  assert.deepEqual(step.vanished.sample, ['a/x.jsonl']);
});

// ── the run-level `vanished` count (the receipt field) ───────────────────────────────────────────────

test('a clean sync pass reports `vanished: {count: 0, sample: []}`, the field the receipt reads', (t) => {
  const f = twoFileFixture(t, 'migrate-sync-vanished-none-');
  const pass = syncFiles({ plan: f.plan, stagedRoot: f.stagedRoot, prev: null, maps: f.maps });
  assert.equal(pass.counts.copied, 2, JSON.stringify(pass.counts));
  assert.deepEqual(pass.vanished, { count: 0, sample: [] });
});

test('syncApplied carries a vanished count into `applied` (and defaults it to empty)', (t) => {
  const counts = { copied: 2, transformed: 0, unchanged: 0, deleted: 0, linksRecreated: 0, adopted: 0, adoptedBytes: 0, swept: 0 };
  const withVanished = syncApplied({ counts, manifest: { count: () => 1 }, vanished: { count: 2, sample: ['a/x.jsonl', 'b/y.jsonl'] } });
  assert.deepEqual(withVanished.vanished, { count: 2, sample: ['a/x.jsonl', 'b/y.jsonl'] });
  // No `vanished` supplied (a caller that predates the field): the receipt still reads a well-shaped zero.
  const none = syncApplied({ counts, manifest: { count: () => 0 } });
  assert.deepEqual(none.vanished, { count: 0, sample: [] });
});

// ── the drop is O(1) amortized ──────────────────────────────────────────────────────────────────────
//
// A pass deleted many thousands of target nodes against a large manifest. A drop that SCANNED
// `entries` per call would be quadratic comparisons and thousands of whole-file rewrites; `drop`/`dropUnder` only
// remember the rel (or a directory prefix) in a Set, and the ONE compaction in `build()` filters the
// array a single time. Trap: the old shape must still yield the right survivors.

test('the manifest drop is O(1): 20k drops over 200k entries finish fast and keep exactly the right survivors', (t) => {
  const base = tmpDir(t, 'migrate-sync-drop-scale-');
  const manifest = makeManifest({ stagedRoot: base, seeded: [], at: null, fsImpl: fs });
  const TOTAL = 200000;
  const relOf = (i) => `sessions/g${Math.floor(i / 1000)}/f-${i}.jsonl`;
  for (let i = 0; i < TOTAL; i += 1) {
    manifest.record({ rel: relOf(i), action: 'copy', bytes: 1, sha256: 'ff', mode: 0o644, src: relOf(i) });
  }

  const started = Date.now();
  // 20k EXACT drops spread through the whole set...
  for (let i = 0; i < TOTAL; i += 10) manifest.drop(relOf(i));
  // ...and one whole directory subtree (`sessions/g0`, 1000 nodes, 100 of them already dropped above).
  manifest.dropUnder('sessions/g0');
  const dropMs = Date.now() - started;
  // `get` reads a dropped rel back AT ONCE -- no scan of the 200k entries (an exact drop via the index,
  // a directory member via the prefix test).
  assert.equal(manifest.get(relOf(0)), null, 'an exactly dropped rel reads back null');
  assert.equal(manifest.get(relOf(5)), null, 'a rel under a dropped directory reads back null');
  assert.equal(manifest.get(relOf(1001)).src, relOf(1001), 'a survivor is untouched');

  const built = manifest.manifest(); // the ONE compaction
  const buildMs = Date.now() - started - dropMs;

  const expected = [];
  for (let i = 0; i < TOTAL; i += 1) {
    if (i % 10 !== 0 && Math.floor(i / 1000) !== 0) expected.push(relOf(i));
  }
  const rels = built.entries.map((entry) => entry.rel);
  assert.equal(rels.length, expected.length, 'exactly the right number of survivors');
  assert.deepEqual(rels, expected, 'the survivors are the original order minus every dropped node');
  assert.equal(manifest.count(), expected.length, 'count() reflects the compacted set too');

  assert.ok(dropMs < 2000, `20k drops took ${dropMs}ms (a scan per drop would be ~9e9 comparisons)`);
  assert.ok(buildMs < 2000, `the single compaction took ${buildMs}ms`);
  t.diagnostic(`drop 20k of 200k: ${dropMs}ms; compact: ${buildMs}ms`);
});

