'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// A real legacy home holds ~100k directories WITHOUT the owner write bit (mode 0555).
// `data/agent-bundles/trees/<hash>/...` is content-addressed and `chmod -R a-w`'d by its producer; a
// program-lane worktree carries read-only module caches. A real `migrate --sync` died 24 minutes in with
//
//   EACCES: permission denied, mkdir '<target>/legacy-archive/data/agent-bundles/trees/<hash>/claude'
//
// because `copyDir` created the target directory with the SOURCE mode (`mkdirp(dst, mode)`) BEFORE copying
// its children: a directory without owner write cannot hold a child. These tests pin the rule end to end,
// through the real plan/copy/manifest/verify path and then through the incremental `--sync` path:
//
//   * the tree is carried, and every target mode equals its source mode (nothing is widened by the fix);
//   * a RESUMED run over an r-x target re-opens the directory for the write and puts the mode back --
//     both shapes a kill leaves: a missing file, and a present half-written one;
//   * a `--sync` run that adds, changes and deletes files under a 0555 directory works, and a directory
//     whose MODE changed is carried;
//   * the run's stage can be removed even when it holds 0555 directories (`rm -r` fails on a child of one);
//   * a step found `started` in the journal cleans its own partial output -- a copied tree
//     holding 0555 directories -- before it runs again.
//
// Fixtures live under os.tmpdir() only (asserted before the first write) and their cleanup restores owner
// write, so a read-only directory is never left behind for the next test or for `rm -rf` of the temp dir.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planFiles, applyFiles, actionKind } = require('../lib/migrate/files');
const { createManifestWriter, readManifest, verifyFiles } = require('../lib/migrate/files-manifest');
const { syncFiles, rebasePlan } = require('../lib/migrate/sync/files-delta');
const { createMaps } = require('../lib/migrate/maps');
const { removeTree, makeTreeOwnerWritable, copyFileHashed } = require('../lib/migrate/fs-writable');
const { makeStepRunner } = require('../lib/migrate/index');
const { newJournal, markStep, writeJournal, readJournal, stepState, journalPath } = require('../lib/migrate/journal');
const { LEGACY } = require('../lib/brand');

const CLASSES_PATH = path.join(__dirname, '..', 'lib', 'migrate', 'file-classes.json');

const IS_WINDOWS = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const VERBOSE = process.env.MIGRATE_READONLY_DEBUG === '1';

// uid 0 ignores directory modes, so none of the three rules below can be exercised (a write into a 0555
// directory simply succeeds). Say so rather than reporting a green test that proved nothing.
function skipWhenModesUnenforced(t) {
  if (!IS_ROOT) return false;
  t.skip('uid 0 ignores directory modes, so the read-only-directory rule is not exercised here');
  return true;
}

// The manifest as the export renames it: every key and pattern glob goes through mapName, exactly as the
// file step reads it (same helper migrate-files.test.js uses).
function classesFor(maps) {
  const raw = JSON.parse(fs.readFileSync(CLASSES_PATH, 'utf8'));
  const rename = (table) => Object.fromEntries(Object.entries(table).map(([key, value]) => [maps.mapName(key), value]));
  return {
    schema: raw.schema,
    home: rename(raw.home),
    data: rename(raw.data),
    patterns: raw.patterns.map((p) => ({ ...p, match: maps.mapName(p.match) })),
  };
}

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-readonly-dirs-')));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  // Owner write is restored before the rm, so a 0555 directory is never left in the shared temp dir (an
  // `rm -rf` of `os.tmpdir()` must not fail on this test's leftovers).
  t.after(() => {
    makeTreeOwnerWritable(base);
    fs.rmSync(base, { recursive: true, force: true });
  });
  return {
    base,
    fromHome: path.join(base, 'source-parent'),
    toHome: path.join(base, 'target-parent'),
    stagedRoot: path.join(base, 'stage'),
  };
}

// The source home: an archive-class tree (`data/agent-bundles`, carried to `<target>/legacy-archive/...`)
// with a 0555 directory inside a 0555 directory and 0444 files inside them, plus a copy-class tree
// (`data/handoff`) whose nested cache directory is 0555 too. Directory modes are applied LAST, deepest
// first, because a child cannot be created in a directory that is already r-x.
function buildSource(fromHome) {
  const root = path.join(fromHome, LEGACY.homeDirName);
  const dirs = [];
  const dir = (rel, mode = 0o755) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(abs, { recursive: true, mode: 0o755 });
    dirs.push({ abs, mode });
    return abs;
  };
  const file = (rel, content, mode = 0o644) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o755 });
    fs.writeFileSync(abs, content, { mode });
    // writeFileSync's `mode` is masked by the process umask (0444 -> 0400 under the nightly's
    // `umask 077`), so pin the fixture's mode; the run under test then carries it exactly.
    fs.chmodSync(abs, mode);
    return abs;
  };

  const HASH = 'a1b2c3d4e5f60718';
  // the real failure: `trees/<hash>` is 0555, so creating `<hash>/claude` in the target was EACCES
  dir('data/agent-bundles');
  dir('data/agent-bundles/trees');
  dir(`data/agent-bundles/trees/${HASH}`, 0o555);
  file(`data/agent-bundles/trees/${HASH}/index.json`, '{"bundle":1}\n', 0o444);
  dir(`data/agent-bundles/trees/${HASH}/claude`, 0o555);
  file(`data/agent-bundles/trees/${HASH}/claude/agents.json`, '{"agents":[]}\n', 0o444);
  dir(`data/agent-bundles/trees/${HASH}/claude/nested`, 0o555); // 0555 inside 0555 inside 0555
  file(`data/agent-bundles/trees/${HASH}/claude/nested/deep.txt`, 'deep\n', 0o444);

  // a copy-class tree: a read-only module cache inside a lane directory
  dir('data/handoff');
  dir('data/handoff/lane-7');
  dir('data/handoff/lane-7/cache', 0o555);
  file('data/handoff/lane-7/cache/pkg.json', '{"pkg":true}\n', 0o444);
  dir('data/handoff/lane-7/cache/dist', 0o555);
  file('data/handoff/lane-7/cache/dist/bundle.js', 'export {};\n', 0o444);
  dir('data/handoff/lane-7/plain'); // a writable sibling, so the tree is not uniformly read-only
  file('data/handoff/lane-7/plain/notes.txt', 'notes\n');

  for (const { abs, mode } of dirs.sort((a, b) => b.abs.length - a.abs.length)) fs.chmodSync(abs, mode);
  return root;
}

function planFor(f) {
  const maps = createMaps({ fromHome: f.fromHome, toHome: f.toHome });
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: classesFor(maps), maps });
  assert.equal(plan.ok, true, `the fixture must classify: ${JSON.stringify((plan.unclassified || []).slice(0, 5))}`);
  return { maps, plan };
}

function walkTree(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      out.push(abs);
      if (fs.lstatSync(abs).isDirectory()) stack.push(abs);
    }
  }
  return out;
}

// Every (source, target) pair the plan says it writes: the entries it carries, and -- for a directory
// entry -- everything under it, which the recursive copy reproduces at the same relative path.
function planPairs(plan) {
  const pairs = [];
  for (const entry of plan.entries) {
    if (typeof entry.dst !== 'string') continue;
    if (!['copy', 'rename', 'archive', 'transform'].includes(actionKind(entry.action))) continue;
    let stat;
    try {
      stat = fs.lstatSync(entry.src);
    } catch {
      continue; // expected: a source that vanished between the plan and this walk
    }
    pairs.push([entry.src, entry.dst]);
    if (stat.isDirectory()) {
      for (const child of walkTree(entry.src)) pairs.push([child, path.join(entry.dst, path.relative(entry.src, child))]);
    }
  }
  return pairs;
}

function modeOf(abs) {
  return fs.lstatSync(abs).mode & 0o7777;
}

// The heart of the test: every path the plan carried exists at its target with EXACTLY the source mode.
// A fix that widened a directory to keep writing would be caught here.
function assertModesMirror(plan, label) {
  const pairs = planPairs(plan);
  assert.ok(pairs.length >= 12, `${label}: the fixture must carry a real tree (${pairs.length} pair(s))`);
  let dirs = 0;
  for (const [src, dst] of pairs) {
    const source = fs.lstatSync(src);
    const target = fs.lstatSync(dst);
    assert.equal(target.isDirectory(), source.isDirectory(), `${label}: ${dst} must be the same node type as ${src}`);
    assert.equal(modeOf(dst), modeOf(src), `${label}: mode of ${dst} must equal mode of ${src}`);
    if (source.isDirectory()) dirs += 1;
  }
  // The fixture would prove nothing if it held no r-x directory.
  assert.ok(dirs >= 5, `${label}: the fixture must carry r-x directories (${dirs})`);
  return pairs.length;
}

// Run the target a killed attempt leaves behind: a read-only directory with a child missing, another
// holding a half-written file. Both need owner write on the DIRECTORY for the duration of the write.
function makeTargetHalfCopied(plan, f) {
  const removed = path.join(plan.dstRoot, 'legacy-archive', 'data', 'agent-bundles', 'trees', bundleHash(), 'claude', 'nested', 'deep.txt');
  const partial = path.join(plan.dstRoot, 'data', 'handoff', 'lane-7', 'cache', 'pkg.json');
  fs.chmodSync(path.dirname(removed), 0o755);
  fs.rmSync(removed);
  fs.chmodSync(path.dirname(removed), 0o555);
  fs.chmodSync(partial, 0o600); // the killed attempt's own in-progress mode
  fs.truncateSync(partial, 3);
  assert.equal(fs.existsSync(removed), false);
  if (VERBOSE) process.stdout.write(`half-copied target under ${f.base}\n`);
  return { removed, partial };
}

function bundleHash() {
  return 'a1b2c3d4e5f60718';
}

function copyRun(f, plan, maps, manifest) {
  return applyFiles(plan, { maps, manifest, stagingDir: null });
}

test('a source tree holding read-only directories is carried, and every target mode equals its source mode', (t) => {
  if (skipWhenModesUnenforced(t)) return;
  const f = fixture(t);
  buildSource(f.fromHome);
  const { maps, plan } = planFor(f);

  const manifest = createManifestWriter({ targetRoot: plan.dstRoot });
  const stats = copyRun(f, plan, maps, manifest);
  manifest.flush({ force: true });
  assert.ok(stats.bytes > 0, 'the copy wrote bytes');

  const outcome = verifyFiles({ targetRoot: plan.dstRoot, manifest: readManifest(plan.dstRoot) });
  assert.equal(outcome.ok, true, outcome.mismatches.join('; '));
  if (!IS_WINDOWS) {
    const pairs = assertModesMirror(plan, 'run 1');
    assert.ok(pairs >= 12, `carried ${pairs} path(s)`);
  }
  // The failure's own path: the r-x directory's child was created and the directory is r-x again.
  const claude = path.join(plan.dstRoot, 'legacy-archive', 'data', 'agent-bundles', 'trees', bundleHash(), 'claude');
  if (!IS_WINDOWS) assert.equal(modeOf(claude), 0o555, 'the carried directory keeps its 0555 mode');
  assert.equal(fs.readFileSync(path.join(claude, 'agents.json'), 'utf8'), '{"agents":[]}\n');
});

test('a resumed run re-copies through an r-x target left by a kill', (t) => {
  if (skipWhenModesUnenforced(t)) return;
  const f = fixture(t);
  buildSource(f.fromHome);
  const { maps, plan } = planFor(f);

  const first = createManifestWriter({ targetRoot: plan.dstRoot });
  copyRun(f, plan, maps, first);
  first.flush({ force: true });

  const { removed, partial } = makeTargetHalfCopied(plan, f);

  // The resumed run: a fresh writer seeded from the manifest the killed attempt left, over a target whose
  // directories are r-x. The missing file is copied again and the half-written one is replaced.
  const resumed = createManifestWriter({ targetRoot: plan.dstRoot });
  copyRun(f, plan, maps, resumed);
  resumed.flush({ force: true });

  assert.equal(fs.existsSync(removed), true, 'the file the kill lost is back');
  assert.equal(fs.readFileSync(removed, 'utf8'), 'deep\n');
  assert.equal(fs.readFileSync(partial, 'utf8'), '{"pkg":true}\n', 'the half-written file is replaced');
  const outcome = verifyFiles({ targetRoot: plan.dstRoot, manifest: readManifest(plan.dstRoot) });
  assert.equal(outcome.ok, true, outcome.mismatches.join('; '));
  if (!IS_WINDOWS) assertModesMirror(plan, 'resumed run');
});

test('--sync adds, changes and deletes under a read-only directory, and carries a changed dir mode', (t) => {
  if (skipWhenModesUnenforced(t)) return;
  const f = fixture(t);
  const sourceRoot = buildSource(f.fromHome);

  // Run 0 through the real incremental path (`prev: null` == what `applyFiles` writes from scratch).
  const first = planFor(f);
  const run0 = syncFiles({ plan: first.plan, stagedRoot: f.stagedRoot, prev: null, maps: first.maps, at: '2026-01-01T00:00:00.000Z' });
  assert.equal(run0.counts.copied > 0, true, 'run 0 copied the tree');
  if (!IS_WINDOWS) assertModesMirror(rebasePlan(first.plan, f.stagedRoot), 'sync run 0');

  // The source moves: a NEW file under the 0555 bundle directory, a CHANGED file inside another 0555
  // directory, a DELETED file from one, and a directory whose MODE changed.
  const hash = bundleHash();
  const writable = (dir, fn) => {
    const before = modeOf(dir);
    fs.chmodSync(dir, 0o755);
    try {
      fn();
    } finally {
      fs.chmodSync(dir, before);
    }
  };
  // Overwriting a 0444 file needs owner write on the FILE, and its directory needs owner write for the
  // file to be unlinked: both are restored, so the source keeps the modes the run is being tested on.
  const replace = (file, content) => {
    const before = modeOf(file);
    fs.chmodSync(file, 0o644);
    fs.writeFileSync(file, content);
    fs.chmodSync(file, before);
  };
  const added = path.join(sourceRoot, 'data', 'agent-bundles', 'trees', hash, 'claude', 'added.json');
  const changed = path.join(sourceRoot, 'data', 'handoff', 'lane-7', 'cache', 'dist', 'bundle.js');
  const deleted = path.join(sourceRoot, 'data', 'agent-bundles', 'trees', hash, 'index.json');
  // chmod after the write: writeFileSync's `mode` is masked by the umask, and this 0444 fixture
  // must be exactly 0444 so the "an added file keeps its read-only mode" assertion holds under any umask.
  writable(path.dirname(added), () => {
    fs.writeFileSync(added, '{"added":true}\n', { mode: 0o444 });
    fs.chmodSync(added, 0o444);
  });
  writable(path.dirname(changed), () => replace(changed, 'export const v = 2;\n'));
  writable(path.dirname(deleted), () => fs.rmSync(deleted));
  const movedDir = path.join(sourceRoot, 'data', 'handoff', 'lane-7', 'cache', 'dist');
  fs.chmodSync(movedDir, 0o500); // r-x for the owner: the mode the run must carry

  const second = planFor(f);
  const run1 = syncFiles({ plan: second.plan, stagedRoot: f.stagedRoot, prev: run0.state, maps: second.maps, at: '2026-01-02T00:00:00.000Z' });
  assert.equal(run1.counts.deleted, 1, 'the deleted source file is deleted from the stage');
  assert.ok(run1.counts.copied + run1.counts.transformed >= 2, 'the added and the changed file are carried');

  const stagedAdded = path.join(f.stagedRoot, 'legacy-archive', 'data', 'agent-bundles', 'trees', hash, 'claude', 'added.json');
  const stagedChanged = path.join(f.stagedRoot, 'data', 'handoff', 'lane-7', 'cache', 'dist', 'bundle.js');
  const stagedDeleted = path.join(f.stagedRoot, 'legacy-archive', 'data', 'agent-bundles', 'trees', hash, 'index.json');
  assert.equal(fs.readFileSync(stagedAdded, 'utf8'), '{"added":true}\n');
  assert.equal(fs.readFileSync(stagedChanged, 'utf8'), 'export const v = 2;\n');
  assert.equal(fs.existsSync(stagedDeleted), false, 'the file the source lost is gone from the stage');

  const outcome = verifyFiles({ targetRoot: f.stagedRoot, manifest: readManifest(f.stagedRoot) });
  assert.equal(outcome.ok, true, outcome.mismatches.join('; '));
  if (!IS_WINDOWS) {
    assertModesMirror(rebasePlan(second.plan, f.stagedRoot), 'sync run 1');
    assert.equal(modeOf(path.join(f.stagedRoot, 'data', 'handoff', 'lane-7', 'cache', 'dist')), 0o500, 'a changed directory MODE is carried');
    assert.equal(modeOf(stagedAdded), 0o444, 'an added file keeps its read-only mode');
  }
});

test('the run stage is removable even when it holds read-only directories', (t) => {
  if (skipWhenModesUnenforced(t)) return;
  const f = fixture(t);
  buildSource(f.fromHome);
  const { maps, plan } = planFor(f);
  const run0 = syncFiles({ plan, stagedRoot: f.stagedRoot, prev: null, maps });
  assert.ok(run0.counts.copied > 0);

  // `rm -r` on this tree is EACCES: a child of a 0555 directory cannot be unlinked. removeTree walks it
  // adding owner write to directories first -- which is what the run's own cleanup does.
  assert.throws(() => fs.rmSync(f.stagedRoot, { recursive: true, force: true }), /EACCES|EPERM/, 'plain rm -r must fail here (the rule under test)');
  removeTree(f.stagedRoot);
  assert.equal(fs.existsSync(f.stagedRoot), false, 'the stage is gone');

  // And on the TARGET root, whose copied tree holds the same modes.
  removeTree(plan.dstRoot);
  assert.equal(fs.existsSync(plan.dstRoot), false, 'the target tree is gone');
});

// A step found `started` but not `done` in the journal (a kill mid-step, or a failed run) cleans its own
// partial output before it runs again (`makeStepRunner`'s `cleanups`). Both cleaned trees are COPIES
// the run made -- `data/` may hold a copied r-x tree, and the top-level children include `legacy-archive/`,
// whose content-addressed bundle trees are 0555 -- so a plain `rm -r` is EACCES on a child of one. These
// two tests drive the real exported step runner (the smallest entry point that reaches the cleanup) with a
// journal whose step is `started`, and pin that the redo succeeds, the partial output is gone, and both the
// private `migrate/` dir (the journal being read) and, for transform-files, `data/` survive.

// A partial `transform-files` output: `<target>/legacy-archive/...` holding a 0555 tree with a 0444 file.
function partialTransformFilesOutput(f) {
  const targetRoot = path.join(f.toHome, LEGACY.homeDirName);
  const rx = path.join(targetRoot, 'legacy-archive', 'data', 'agent-bundles', 'trees', bundleHash());
  fs.mkdirSync(path.join(rx, 'claude'), { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(rx, 'claude', 'agents.json'), '{"agents":[]}\n', { mode: 0o444 });
  fs.chmodSync(path.join(rx, 'claude'), 0o555); // deepest first: a child cannot be created in an r-x dir
  fs.chmodSync(rx, 0o555);
  // data/ is the OTHER top-level tree, and the transform-files cleanup must leave it alone.
  fs.mkdirSync(path.join(targetRoot, 'data', 'kept'), { recursive: true });
  fs.writeFileSync(path.join(targetRoot, 'data', 'kept', 'marker.txt'), 'keep\n');
  return { targetRoot, targetDataDir: path.join(targetRoot, 'data'), rx };
}

function runnerFor(f, targetRoot, targetDataDir, startedStep) {
  const journal = newJournal({ from: f.fromHome, home: targetRoot, at: '2026-01-01T00:00:00.000Z' });
  markStep(journal, startedStep, 'started', { at: '2026-01-01T00:00:00.000Z' });
  writeJournal(targetRoot, journal, fs);
  const result = { steps: [] };
  const step = makeStepRunner({
    journal: readJournal(targetRoot, fs),
    targetRoot: () => targetRoot,
    targetDataDir: () => targetDataDir,
    fsImpl: fs,
    now: () => '2026-01-02T00:00:00.000Z',
    result,
    crash: null,
  });
  return { step, result };
}

test('a transform-files redo removes the partial legacy-archive even when it holds read-only trees', async (t) => {
  if (skipWhenModesUnenforced(t)) return;
  const f = fixture(t);
  const { targetRoot, targetDataDir, rx } = partialTransformFilesOutput(f);
  // `rm -r` on this tree is EACCES (the rule under test), and the tree really is there to be removed.
  assert.throws(() => fs.rmSync(path.join(targetRoot, 'legacy-archive'), { recursive: true, force: true }), /EACCES|EPERM/);
  assert.equal(modeOf(rx), 0o555, 'the fixture left a 0555 directory for the cleanup to walk');

  const { step, result } = runnerFor(f, targetRoot, targetDataDir, 'transform-files');
  const outcome = await step('transform-files', async () => ({ postcondition: 'files transformed' }));

  assert.equal(outcome.postcondition, 'files transformed', 'the redo ran the step body');
  assert.equal(fs.existsSync(path.join(targetRoot, 'legacy-archive')), false, 'the partial legacy-archive is gone');
  assert.equal(fs.existsSync(path.join(targetDataDir, 'kept', 'marker.txt')), true, 'data/ survives the transform-files redo');
  assert.equal(fs.existsSync(journalPath(targetRoot)), true, 'the migrate/ journal survives');
  assert.equal(stepState(readJournal(targetRoot, fs), 'transform-files'), 'done', 'the redone step is marked done');
  assert.deepEqual(result.steps.map((s) => [s.name, s.state]), [['transform-files', 'done']]);
});

test('a transform-dbs redo removes the partial data dir even when it holds read-only trees', async (t) => {
  if (skipWhenModesUnenforced(t)) return;
  const f = fixture(t);
  const targetRoot = path.join(f.toHome, LEGACY.homeDirName);
  const targetDataDir = path.join(targetRoot, 'data');
  const rx = path.join(targetDataDir, 'agent-bundles', 'trees', bundleHash());
  fs.mkdirSync(path.join(rx, 'claude'), { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(rx, 'claude', 'agents.json'), '{}\n', { mode: 0o444 });
  fs.chmodSync(path.join(rx, 'claude'), 0o555);
  fs.chmodSync(rx, 0o555);
  assert.throws(() => fs.rmSync(targetDataDir, { recursive: true, force: true }), /EACCES|EPERM/);

  const { step, result } = runnerFor(f, targetRoot, targetDataDir, 'transform-dbs');
  await step('transform-dbs', async () => ({ postcondition: 'dbs transformed' }));

  assert.equal(fs.existsSync(targetDataDir), false, 'the partial data dir is gone');
  assert.equal(fs.existsSync(journalPath(targetRoot)), true, 'the migrate/ journal survives');
  assert.equal(stepState(readJournal(targetRoot, fs), 'transform-dbs'), 'done');
  assert.deepEqual(result.steps.map((s) => [s.name, s.state]), [['transform-dbs', 'done']]);
});

// `copyFileHashed` copies one file through a hash, replacing a stale read-only target first (a resumed
// run's own 0444, or a re-recorded path). Two things must hold: the stale 0444 target is replaced, and a
// stale name that CANNOT be unlinked (a directory at the destination -- EISDIR) throws BEFORE the source
// is opened, so a failed copy never leaves the source descriptor behind.
test('copyFileHashed replaces a read-only target, and a throwing unlink never opens the source', (t) => {
  if (skipWhenModesUnenforced(t)) return;
  const f = fixture(t);
  const src = path.join(f.base, 'src.txt');
  fs.writeFileSync(src, 'hello\n');
  const nested = path.join(f.base, 'nested');
  fs.mkdirSync(nested);

  // The normal case: a stale 0444 target is replaced.
  const stale = path.join(nested, 'dst.txt');
  fs.writeFileSync(stale, 'old\n', { mode: 0o444 });
  const written = copyFileHashed(src, stale, 0o444);
  assert.equal(fs.readFileSync(stale, 'utf8'), 'hello\n');
  assert.equal(modeOf(stale), 0o444, 'the copied file keeps the requested mode');
  assert.equal(written.bytes, 6);
  assert.equal(written.sha256, crypto.createHash('sha256').update('hello\n').digest('hex'));

  // The failure path: a DIRECTORY at the destination is EISDIR, and the source is never opened.
  const opened = [];
  const spy = new Proxy(fs, {
    get(target, prop) {
      if (prop === 'openSync') return (p, ...rest) => { opened.push(p); return fs.openSync(p, ...rest); };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const dstDir = path.join(nested, 'dst-dir');
  fs.mkdirSync(dstDir);
  assert.throws(() => copyFileHashed(src, dstDir, 0o444, spy), /EISDIR/, 'a directory at the destination is EISDIR');
  assert.deepEqual(opened, [], 'the source descriptor is never opened when the stale name cannot be removed');
});

// A `copyFileSync` seam that clones (or refuses to) for the COPYFILE_FICLONE_FORCE flag, so the clone
// path can be driven without a real APFS/btrfs volume. Every other call forwards to the real fs.
function cloneFileSyncFs({ cloneWorks = true, calls = [] } = {}) {
  const copyFileSync = (src, dst, flags) => {
    if (flags === fs.constants.COPYFILE_FICLONE_FORCE) {
      calls.push({ src, dst, flags });
      if (cloneWorks) {
        fs.copyFileSync(src, dst);
        return;
      }
      const error = new Error('clone not supported');
      error.code = 'ENOTSUP';
      throw error;
    }
    fs.copyFileSync(src, dst, flags);
  };
  return {
    ...fs,
    copyFileSync,
  };
}

test('copyFileHashed clones when the filesystem supports it, hashing the clone and setting the mode', (t) => {
  if (skipWhenModesUnenforced(t)) return;
  const f = fixture(t);
  const src = path.join(f.base, 'clone-src.bin');
  const body = Buffer.from('the bytes a clonefile carries\n');
  fs.writeFileSync(src, body);
  const dst = path.join(f.base, 'clone-dst.bin');
  fs.writeFileSync(dst, 'stale\n', { mode: 0o444 });
  const calls = [];

  const written = copyFileHashed(src, dst, 0o640, cloneFileSyncFs({ calls }));

  assert.equal(written.cloned, true, 'the clone path was taken');
  assert.equal(calls.length, 1, 'exactly one FICLONE_FORCE copy was attempted');
  assert.equal(calls[0].flags, fs.constants.COPYFILE_FICLONE_FORCE);
  assert.equal(written.bytes, body.length);
  // The hash covers the CLONE's bytes, and equals what a stream copy would have produced.
  assert.equal(written.sha256, crypto.createHash('sha256').update(body).digest('hex'));
  assert.equal(fs.readFileSync(dst, 'utf8'), body.toString());
  assert.equal(modeOf(dst), 0o640, 'the caller mode is set after the clone, as the stream path does');
});

test('copyFileHashed falls back to the stream copy when the clone throws', (t) => {
  if (skipWhenModesUnenforced(t)) return;
  const f = fixture(t);
  const src = path.join(f.base, 'fallback-src.bin');
  const body = Buffer.from('streamed when no clone\n');
  fs.writeFileSync(src, body);
  const dst = path.join(f.base, 'fallback-dst.bin');
  const calls = [];

  const written = copyFileHashed(src, dst, 0o600, cloneFileSyncFs({ cloneWorks: false, calls }));

  assert.equal(written.cloned, false, 'the stream fallback ran');
  assert.equal(calls.length, 1, 'the clone was attempted once before falling back');
  assert.equal(written.bytes, body.length);
  assert.equal(written.sha256, crypto.createHash('sha256').update(body).digest('hex'));
  assert.equal(fs.readFileSync(dst, 'utf8'), body.toString());
  assert.equal(modeOf(dst), 0o600);
});
