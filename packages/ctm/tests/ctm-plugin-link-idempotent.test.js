'use strict';

// The Codex marketplace entry `plugins/ctm` must be a REAL DIRECTORY
// copy of the tree on win32, never a junction. Windows refuses to traverse a directory junction a
// standard user created -- it is an "untrusted mount point" (ERROR_UNTRUSTED_MOUNT_POINT) -- and Codex
// reports the refusal as
//   `Codex: CTM skills plugin ctm skipped: codex_failed`
//   `plugin add exit 1: Error: plugin source path is not a directory: …\ctm-plugin\marketplace\plugins\ctm`
// A real directory is traversable by any process, so on win32 the entry is a recursive COPY of the
// tree. The copy is idempotent -- a `.ctm-tree` marker records the tree it holds, so the SAME tree is
// a no-op and a NEW tree is replaced -- and it is swapped in rename-safely (an existing target is moved
// aside first, so no rename ever meets an existing directory entry, the EPERM the earlier junction fix had
// to dodge). POSIX keeps its symlink, unchanged.
//
// This file replaces the earlier junction pin, whose win32 premise ("`plugins/ctm` is a JUNCTION") this change
// supersedes, and keeps its guarantees in their new form: a second run renames and copies nothing, a
// wrong/stale entry is replaced without touching the tree it named, and a fresh install materialises
// the entry on both platforms.
//
// Everything lives under one mkdtemp'd root: nothing here reads or writes the real ~/.codex.
// win32 is simulated (this host is Linux) by injecting `platform: 'win32'` plus a `node:fs`-shaped
// object whose `rename` (MoveFileEx) refuses an existing destination with EPERM -- the measured
// behaviour -- and whose counts make the idempotence and the seam observable.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ctmPlugin = require('../lib/ctm-plugin');

let tmpRoot; // every path this file touches lives under here

before(async () => {
  // CANONICALIZE (as tests/ctm-plugin.test.js does): macOS `os.tmpdir()` is a symlink, and a
  // non-canonical root would make the realpath comparison in the fix disagree with the link text.
  tmpRoot = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-link-')));
});

after(async () => {
  ctmPlugin._resetForTests();
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

/** A distinct plugin SOURCE (the tree's `codexPluginDir`) per label, with a marker file so a test can
 *  prove the copy holds the tree's bytes (or that a link still resolves to the tree it names). */
async function pluginSource(dir, label) {
  const codexPluginDir = path.join(dir, 'trees', label, 'codex');
  await fsp.mkdir(codexPluginDir, { recursive: true });
  await fsp.writeFile(path.join(codexPluginDir, 'SKILL.md'), `# ${label}\n`);
  return codexPluginDir;
}

/** writeCodexMarketplace only needs `tree.codexPluginDir` (the manifest path is a constant); a tree
 *  with no `sha12` exercises the content-hash marker path. */
const treeFor = (codexPluginDir) => ({ codexPluginDir });

const pluginEntry = (marketplaceDir) => path.join(marketplaceDir, 'plugins', 'ctm');

/** Every entry under `dir` (relative paths), so a test can prove exactly what a copy holds. */
async function entriesUnder(dir) {
  const found = [];
  const walk = async (current, prefix) => {
    for (const entry of await fsp.readdir(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(current, entry.name), rel);
      else found.push(rel);
    }
  };
  await walk(dir, '');
  return found.sort();
}

/**
 * A `node:fs`-shaped stand-in for the win32 quirks this bug lives in: (1) `rename` (MoveFileEx)
 * refuses an existing destination with EPERM; (2) a directory junction is removed with rmdir, not
 * unlink. On this Linux host the link `links.linkDir` creates under platform 'win32' is a plain
 * symlink, so rmdir is modelled as unlinking the LINK ITSELF -- which is the point: the fix must never
 * rm -rf the target. Every method not named here delegates to the real `node:fs`.
 */
function win32StyleFs() {
  const calls = { rename: [], symlink: 0, unlinkDir: 0, lstat: 0, realpath: 0, readFile: 0 };
  const fsImpl = {
    ...fs,
    // The idempotence check reads the entry's marker through the ASYNC seam (`fs.promises.readFile`),
    // counted here so a no-op run is observable as "read the marker, copied nothing".
    promises: {
      ...fsp,
      readFile(...args) {
        calls.readFile += 1;
        return fsp.readFile(...args);
      },
      lstat(...args) {
        calls.lstat += 1;
        return fsp.lstat(...args);
      },
      realpath(...args) {
        calls.realpath += 1;
        return fsp.realpath(...args);
      },
    },
    symlinkSync(target, linkPath, type) {
      calls.symlink += 1;
      return fs.symlinkSync(target, linkPath, type);
    },
    rmdirSync(linkPath) {
      calls.unlinkDir += 1;
      fs.unlinkSync(linkPath);
    },
    rename(src, dst, cb) {
      const dstExisted = fs.existsSync(dst);
      calls.rename.push({ src, dst, dstExisted });
      if (dstExisted) {
        const error = new Error(`EPERM: operation not permitted, rename '${src}' -> '${dst}'`);
        error.code = 'EPERM';
        process.nextTick(cb, error);
        return;
      }
      fs.rename(src, dst, cb);
    },
  };
  return { fs: fsImpl, calls };
}

/**
 * A win32-style `fs` seam for an entry a previous release left as a JUNCTION. Windows `stat`
 * FOLLOWS the junction and then refuses to traverse it -- `UNKNOWN: unknown error, stat`, errno -4094
 * (ERROR_UNTRUSTED_MOUNT_POINT) -- while `lstat` answers the link itself (`isSymbolicLink() === true`).
 *
 * The seam reports both, AND the real module-level `fs/promises` gets the same `stat` failure for the
 * duration: the code this regression guards read the entry through the module-level `fs/promises`, so
 * the injected seam alone would be invisible to it. `restore()` must be called in a `finally`.
 */
function win32JunctionFs(entryPath) {
  const calls = { rename: [], symlink: 0, unlinkDir: 0, lstat: 0, stat: 0 };
  const realStat = fsp.stat;
  // `calls.stat` counts only reads of the ENTRY (the junction): any other path delegates to the real
  // `stat`, so an unrelated stat elsewhere in the process cannot make the "never stat'd" assertion lie.
  const junctionStat = (p, ...rest) => {
    if (p === entryPath) {
      calls.stat += 1;
      const error = new Error(`UNKNOWN: unknown error, stat '${entryPath}'`);
      error.code = 'UNKNOWN';
      error.errno = -4094;
      throw error;
    }
    return realStat(p, ...rest);
  };
  const fsImpl = {
    ...fs,
    promises: {
      ...fsp,
      stat: junctionStat,
      lstat(...args) { calls.lstat += 1; return fsp.lstat(...args); },
    },
    rmdirSync(linkPath) { calls.unlinkDir += 1; fs.unlinkSync(linkPath); },
    rename(src, dst, cb) {
      const dstExisted = fs.existsSync(dst);
      calls.rename.push({ src, dst, dstExisted });
      if (dstExisted) {
        const error = new Error(`EPERM: operation not permitted, rename '${src}' -> '${dst}'`);
        error.code = 'EPERM';
        process.nextTick(cb, error);
        return;
      }
      fs.rename(src, dst, cb);
    },
  };
  fsp.stat = junctionStat; // the win32 `stat` failure, on the module fs the older code used
  return { fs: fsImpl, calls, restore: () => { fsp.stat = realStat; } };
}

test('a fresh install materialises the entry -- a REAL directory on win32, a symlink on POSIX', async () => {
  // POSIX: unchanged -- the entry is a symlink to the tree.
  const posixDir = path.join(tmpRoot, 'ac3-linux');
  await fsp.mkdir(posixDir, { recursive: true });
  const posixTree = await pluginSource(posixDir, 'a');
  const posix = await ctmPlugin.writeCodexMarketplace({ dataDir: posixDir, tree: treeFor(posixTree), platform: 'linux' });
  const posixEntry = pluginEntry(posix.marketplaceDir);
  assert.equal((await fsp.lstat(posixEntry)).isSymbolicLink(), true, 'POSIX: the entry is a symlink');
  assert.equal(await fsp.readlink(posixEntry), posixTree, 'POSIX: and points at the tree');

  // win32: the entry is a real directory holding the tree's files, never a junction.
  const winDir = path.join(tmpRoot, 'ac3-win32');
  await fsp.mkdir(winDir, { recursive: true });
  const winTree = await pluginSource(winDir, 'a');
  const { fs: fsImpl, calls } = win32StyleFs();
  const win = await ctmPlugin.writeCodexMarketplace({ dataDir: winDir, tree: treeFor(winTree), platform: 'win32', fs: fsImpl });
  const winEntry = pluginEntry(win.marketplaceDir);
  const stat = await fsp.lstat(winEntry);
  assert.equal(stat.isSymbolicLink(), false, 'win32: the entry is NOT a link (no junction to be refused)');
  assert.equal(stat.isDirectory(), true, 'win32: it is a real directory an agent CLI can traverse');
  assert.equal(await fsp.readFile(path.join(winEntry, 'SKILL.md'), 'utf8'), '# a\n', 'win32: holding the tree files');
  assert.ok((await entriesUnder(winEntry)).includes('.ctm-tree'), 'win32: and a marker naming the tree it holds');
  assert.equal(calls.symlink, 0, 'win32: no junction/symlink was ever created for the entry');
});

test('a second run for the SAME tree copies and renames nothing (idempotent)', async () => {
  const dir = path.join(tmpRoot, 'ac1');
  await fsp.mkdir(dir, { recursive: true });
  const tree = await pluginSource(dir, 'a');
  const { fs: fsImpl, calls } = win32StyleFs();

  const first = await ctmPlugin.writeCodexMarketplace({ dataDir: dir, tree: treeFor(tree), platform: 'win32', fs: fsImpl });
  const entry = pluginEntry(first.marketplaceDir);
  const before = await fsp.lstat(entry);
  const markerBefore = await fsp.readFile(path.join(entry, '.ctm-tree'), 'utf8');
  // Reset the counters so only the SECOND call is measured.
  calls.rename.length = 0;
  calls.symlink = 0;
  calls.unlinkDir = 0;
  calls.readFile = 0;

  await ctmPlugin.writeCodexMarketplace({ dataDir: dir, tree: treeFor(tree), platform: 'win32', fs: fsImpl });

  const after = await fsp.lstat(entry);
  assert.ok(calls.readFile >= 1, 'the marker was read through the async fs seam -- the idempotence check ran');
  assert.equal(calls.rename.length, 0, 'no rename (no copy was staged, nothing was swapped)');
  assert.equal(calls.symlink, 0, 'no link was created');
  assert.equal(calls.unlinkDir, 0, 'nothing was removed');
  assert.equal(after.ino, before.ino, 'the same directory inode -- left as it is, not recopied');
  assert.equal(after.mtimeMs, before.mtimeMs, 'and not touched');
  assert.equal(await fsp.readFile(path.join(entry, '.ctm-tree'), 'utf8'), markerBefore, 'the marker is unchanged');
  assert.deepEqual(
    (await fsp.readdir(path.join(first.marketplaceDir, 'plugins'))).filter((n) => n.startsWith('.')),
    [],
    'no staging dir or aside dir was left behind',
  );
});

test('a NEW tree replaces the copy (its content hash changed)', async () => {
  const dir = path.join(tmpRoot, 'ac2');
  await fsp.mkdir(dir, { recursive: true });
  const tree = await pluginSource(dir, 'a');
  const { fs: fsImpl, calls } = win32StyleFs();

  const first = await ctmPlugin.writeCodexMarketplace({ dataDir: dir, tree: treeFor(tree), platform: 'win32', fs: fsImpl });
  const entry = pluginEntry(first.marketplaceDir);
  assert.equal(await fsp.readFile(path.join(entry, 'SKILL.md'), 'utf8'), '# a\n');

  // A NEW tree: the content changed, so its content hash (and thus the marker) changes.
  await fsp.writeFile(path.join(tree, 'SKILL.md'), '# a-v2\n');
  await fsp.writeFile(path.join(tree, 'EXTRA.md'), '# extra\n');
  calls.rename.length = 0;

  await ctmPlugin.writeCodexMarketplace({ dataDir: dir, tree: treeFor(tree), platform: 'win32', fs: fsImpl });

  assert.equal(await fsp.readFile(path.join(entry, 'SKILL.md'), 'utf8'), '# a-v2\n', 'the copy was replaced with the new tree');
  assert.equal(await fsp.readFile(path.join(entry, 'EXTRA.md'), 'utf8'), '# extra\n', 'a newly-added tree file landed too');
  assert.ok(calls.rename.length >= 1, 'the new copy was swapped in through the win32-aware rename seam');
  assert.equal((await fsp.lstat(entry)).isSymbolicLink(), false, 'still a real directory');
  assert.deepEqual(
    (await fsp.readdir(path.join(first.marketplaceDir, 'plugins'))).filter((n) => n.startsWith('.')),
    [],
    'the renamed-aside old copy was cleaned up',
  );
});

test('a stale JUNCTION left by the older code is replaced by a real directory, its target untouched', async () => {
  const dir = path.join(tmpRoot, 'ac2-junction');
  await fsp.mkdir(dir, { recursive: true });
  const oldTarget = await pluginSource(dir, 'old');
  const newTarget = await pluginSource(dir, 'new');

  // The stale junction a previous tree left behind, plus a file in the OLD tree that an over-eager
  // `rm -rf` through the junction would take out.
  const marketplaceDir = path.join(dir, 'ctm-plugin', 'marketplace');
  const pluginsDir = path.join(marketplaceDir, 'plugins');
  await fsp.mkdir(pluginsDir, { recursive: true });
  const entry = path.join(pluginsDir, 'ctm');
  await fsp.symlink(oldTarget, entry, 'dir');
  await fsp.writeFile(path.join(oldTarget, 'keep.txt'), 'must survive\n');

  const { fs: fsImpl, calls } = win32StyleFs();
  await ctmPlugin.writeCodexMarketplace({ dataDir: dir, tree: treeFor(newTarget), platform: 'win32', fs: fsImpl });

  const stat = await fsp.lstat(entry);
  assert.equal(stat.isSymbolicLink(), false, 'the junction is gone -- replaced by a real directory');
  assert.equal(stat.isDirectory(), true);
  assert.equal(await fsp.readFile(path.join(entry, 'SKILL.md'), 'utf8'), '# new\n', 'and it holds the current tree');
  assert.equal(calls.unlinkDir, 1, 'the stale junction was removed through the seam (rmdir), not rm -rf');
  assert.deepEqual(
    calls.rename.map((call) => call.dstExisted), calls.rename.map(() => false),
    'the stale link was removed BEFORE the rename, so no rename ever met an existing destination (the EPERM)',
  );
  // The LINK was removed, not the tree it pointed at.
  assert.equal(await fsp.readFile(path.join(oldTarget, 'keep.txt'), 'utf8'), 'must survive\n', 'the old target was not deleted');
  assert.equal(await fsp.readFile(path.join(oldTarget, 'SKILL.md'), 'utf8'), '# old\n', 'nor emptied');
});

test('a pre-existing JUNCTION whose `stat` throws UNKNOWN is replaced by the real copy, and a second run is a no-op', async () => {
  const dir = path.join(tmpRoot, 'n25-junction');
  await fsp.mkdir(dir, { recursive: true });
  const oldTarget = await pluginSource(dir, 'old');
  const newTarget = await pluginSource(dir, 'new');

  // The junction a previous release left at the marketplace entry, plus a file in its OLD tree that an
  // over-eager `rm -rf` through the link would take out. On win32 `stat` on this entry throws UNKNOWN;
  // only `lstat` reports the link (the locals of `win32JunctionFs` model exactly that, on the injected
  // seam AND on the module-level fs/promises the older code read the entry through).
  const marketplaceDir = path.join(dir, 'ctm-plugin', 'marketplace');
  const pluginsDir = path.join(marketplaceDir, 'plugins');
  await fsp.mkdir(pluginsDir, { recursive: true });
  const entry = path.join(pluginsDir, 'ctm');
  await fsp.symlink(oldTarget, entry, 'dir');
  await fsp.writeFile(path.join(oldTarget, 'keep.txt'), 'must survive\n');

  const { fs: fsImpl, calls, restore } = win32JunctionFs(entry);
  try {
    // The fix: no throw, the junction is replaced by the real copy (it was the `stat` on this entry
    // that raised UNKNOWN and killed the whole boot step before).
    const written = await ctmPlugin.writeCodexMarketplace({ dataDir: dir, tree: treeFor(newTarget), platform: 'win32', fs: fsImpl });
    assert.equal(written.marketplaceDir, marketplaceDir);

    const stat = await fsp.lstat(entry);
    assert.equal(stat.isSymbolicLink(), false, 'the junction is gone -- replaced by a real directory');
    assert.equal(stat.isDirectory(), true, 'a real directory an agent CLI can traverse');
    assert.equal(await fsp.readFile(path.join(entry, 'SKILL.md'), 'utf8'), '# new\n', 'holding the current tree');
    assert.ok((await entriesUnder(entry)).includes('.ctm-tree'), 'and a marker naming the tree it holds');
    assert.equal(calls.unlinkDir, 1, 'the stale junction was removed through the seam (rmdir), not rm -rf');
    assert.equal(calls.stat, 0, 'the entry was never `stat`ed -- lstat is what the copy layout uses');
    assert.ok(calls.lstat >= 1, 'the entry was inspected through `lstat` on the injected seam');
    assert.deepEqual(
      calls.rename.map((call) => call.dstExisted), calls.rename.map(() => false),
      'the stale link was removed BEFORE the rename, so no rename ever met an existing destination',
    );
    // The LINK was removed, not the tree it pointed at.
    assert.equal(await fsp.readFile(path.join(oldTarget, 'keep.txt'), 'utf8'), 'must survive\n', 'the old target was not deleted');

    // A second run for the SAME tree is a no-op: the marker matches, so nothing is copied or renamed.
    calls.rename.length = 0;
    calls.unlinkDir = 0;
    calls.stat = 0;
    await ctmPlugin.writeCodexMarketplace({ dataDir: dir, tree: treeFor(newTarget), platform: 'win32', fs: fsImpl });
    assert.equal(calls.rename.length, 0, 'no rename (the current copy was left as it is)');
    assert.equal(calls.unlinkDir, 0, 'nothing was removed');
    assert.equal(calls.stat, 0, 'the entry is still read with lstat, never stat');
    assert.equal((await fsp.lstat(entry)).isSymbolicLink(), false, 'still a real directory');
  } finally {
    restore();
  }
});

test('a non-ENOENT lstat error on the entry is real and propagates (only ENOENT is "nothing here yet")', async () => {
  // The entry inspector the copy layout now uses must keep `pathExists`'s ENOENT-only rule: a genuine
  // I/O error (here EACCES) is NOT silently swallowed as "no copy yet", it reaches the caller -- which
  // for the boot step is its own reported lane row, never a silent skip.
  const dir = path.join(tmpRoot, 'n25-lstat-error');
  await fsp.mkdir(dir, { recursive: true });
  const tree = await pluginSource(dir, 'a');

  const marketplaceDir = path.join(dir, 'ctm-plugin', 'marketplace');
  const pluginsDir = path.join(marketplaceDir, 'plugins');
  await fsp.mkdir(pluginsDir, { recursive: true });
  const entry = path.join(pluginsDir, 'ctm');
  await fsp.mkdir(entry, { recursive: true }); // a real directory the refused `lstat` below never inspects

  const fsImpl = {
    ...fs,
    promises: {
      ...fsp,
      lstat(p, ...rest) {
        if (p === entry) {
          const error = new Error(`EACCES: permission denied, lstat '${entry}'`);
          error.code = 'EACCES';
          return Promise.reject(error);
        }
        return fsp.lstat(p, ...rest);
      },
    },
  };

  await assert.rejects(
    ctmPlugin.writeCodexMarketplace({ dataDir: dir, tree: treeFor(tree), platform: 'win32', fs: fsImpl }),
    (error) => error.code === 'EACCES',
    'a non-ENOENT lstat error propagates; only ENOENT reads as "no copy yet"',
  );
});
