'use strict';
// The ADVISORY pairwise conflict radar: the landing-queue multi-session integration tier.
//
// Everything here runs on SCRATCH repositories under os.tmpdir(), each with its own identity and with
// the host's global/system git config switched off (tools/git-test-env.js), and every test-side `git`
// child passes that sanitized env inline — an ambient GIT_DIR must never be able to redirect a
// fixture commit into a real repository.
//
// No case asserts wall-clock time and none shrinks a timeout: the incremental-recompute criteria
// are asserted as SPAWN COUNTS (`stats.mergeTreeSpawns`), and claim expiry injects
// `claimsNow` rather than sleeping, so no case waits on the clock.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
// The trust fixture — the loopback CTM fake the `bin/land.js` children read
// `trusted_repo_roots` from, plus the in-process reader pin for this file's own loads.
const { trustEnv, trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');
const radar = require('../lib/landing/radar');
const { landingDir } = require('../lib/landing/state');

const CTM_ROOT = path.join(__dirname, '..');
const LAND = path.join(CTM_ROOT, 'bin', 'land.js');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Radar Test',
  GIT_AUTHOR_EMAIL: 'landing-radar-test@example.com',
  GIT_COMMITTER_NAME: 'Landing Radar Test',
  GIT_COMMITTER_EMAIL: 'landing-radar-test@example.com',
};

const tmpDirs = [];

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  // Every scratch root this file hands out is trusted, so a world built under it may
  // run the gate its committed `.ctm.json` names.
  trustRepos(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  // Drop this file's trust reader pin (the scratch roots it trusted no longer exist).
  trustedRepos._reset();
});

// Fixture git: no leaked GIT_*, no system config, no user global config.
function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runGit(cwd, args, extraEnv) {
  return spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv(extraEnv)), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function runOk(cwd, args, extraEnv) {
  const res = runGit(cwd, args, extraEnv);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// --- fixture worlds ------------------------------------------------------------------------------

// The level fixtures are driven through `radar.pairLevel` directly, so they need no worktrees — only
// branches and the two file shapes that make git's own hunk headers meaningful.
const CTX_JS = [
  'function alpha() {',
  '  var a = 1;',
  '  var b = 2;',
  '  var c = 3;',
  '  var d = 4;',
  '  var e = 5;',
  '  var f = 6;',
  '  var g = 7;',
  '  return a + b + c + d + e + f + g;',
  '}',
  '',
  'function beta() {',
  '  var z = 9;',
  '  return z;',
  '}',
  '',
].join('\n');

// No line of this file matches git's default funcname pattern (`identifier(` ... `)` ... `{`), so its
// hunks carry NO context — which is what makes the registry case a registry case and not an L2.
const TABLE_JS = [
  'module.exports = [',
  "  'alpha',",
  "  'beta',",
  "  'gamma',",
  "  'delta',",
  '];',
  '',
].join('\n');

const HARD_TXT = 'one\n';
const LEDGER_TXT = 'base\n';
// A file with no line git's default funcname could match, so its hunks carry no context: the
// "same file, different hunks, no context" shape is the L1 fixture.
const MULTI_TXT = ['one', 'two', 'three', 'four', 'five', 'six', ''].join('\n');

// `MULTI_TXT` with one 1-based line replaced — the fixture shape for "both sides touched this file,
// but in different places".
function multiWith(line, value) {
  const lines = MULTI_TXT.split('\n');
  lines[line - 1] = value;
  return lines.join('\n');
}
const GEN_INDEX = 'gen-base\n';
const SOLO_A = 'solo-a\n';
const SOLO_B = 'solo-b\n';

const RADAR_CONFIG = Object.freeze({
  target: 'main',
  registries: ['routes/**'],
  regenerate: [{ paths: ['gen/**'], run: 'true' }],
});

function mkRepo(prefix) {
  const dir = mkTmp(prefix);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  runOk(repo, ['init', '-q', '-b', 'main', '.']);
  runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  return { dir, repo };
}

function writeBaseFiles(repo) {
  writeFile(path.join(repo, 'ctx.js'), CTX_JS);
  writeFile(path.join(repo, 'hard.txt'), HARD_TXT);
  writeFile(path.join(repo, 'multi.txt'), MULTI_TXT);
  writeFile(path.join(repo, 'ledger.txt'), LEDGER_TXT);
  writeFile(path.join(repo, 'routes/table.js'), TABLE_JS);
  writeFile(path.join(repo, 'gen/INDEX.txt'), GEN_INDEX);
  writeFile(path.join(repo, 'solo-a.txt'), SOLO_A);
  writeFile(path.join(repo, 'solo-b.txt'), SOLO_B);
  writeFile(path.join(repo, '.gitattributes'), 'ledger.txt merge=ledger\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
}

// A branch off `main` with `files` written into it; `main` is left checked out.
function branchCommit(repo, branch, files, message) {
  runOk(repo, ['checkout', '-q', 'main']);
  runOk(repo, ['checkout', '-qb', branch]);
  for (const [rel, content] of Object.entries(files)) writeFile(path.join(repo, rel), content);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', message || branch]);
  runOk(repo, ['checkout', '-q', 'main']);
  return runOk(repo, ['rev-parse', branch]).trim();
}

function tipOf(repo, rev) {
  return runOk(repo, ['rev-parse', rev]).trim();
}

// --- filesystem probes --------------------------------------------------------------------

function hashTree(root) {
  const out = new Map();
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      /* expected: the directory does not exist (a landing/ state dir before the first sweep) — an
         absent tree is the empty tree, which is exactly what the caller compares against */
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      out.set(path.relative(root, full), crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  walk(root);
  return out;
}

function diffTrees(before, after) {
  const changed = [];
  for (const [rel, hash] of after) {
    if (!before.has(rel)) changed.push(`+ ${rel}`);
    else if (before.get(rel) !== hash) changed.push(`~ ${rel}`);
  }
  for (const rel of before.keys()) if (!after.has(rel)) changed.push(`- ${rel}`);
  return changed;
}

function indexFileFor(worktree) {
  return runOk(worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim();
}

function findIndexLocks(root) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      /* expected: a git dir that is a file (a linked worktree's `.git`) has no children — nothing to
         walk and therefore no lock file inside it */
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'index.lock') found.push(full);
    }
  };
  walk(root);
  return found;
}

function worktreeRoots(repo) {
  return runOk(repo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

function runLand(cwd, args, extraEnv) {
  // The loopback CTM this child reads `trusted_repo_roots` from. Spread BEFORE
  // `extraEnv`, so a case that deliberately points a child elsewhere still wins.
  const env = gitEnv({ ...trustEnv(), ...(extraEnv || {}) });
  // The claim cases turn on the session source, so the child never inherits this process's.
  delete env.CTM_SESSION_ID;
  return spawnSync(process.execPath, [LAND, ...args], { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function pairFor(sweepResult, a, b) {
  return sweepResult.pairs.find((pair) => (pair.a === a && pair.b === b) || (pair.a === b && pair.b === a));
}

// --- exact levels ---------------------------------------------------------------------------

describe('radar levels', () => {
  test('L0 / L1 / L2 / L3, the ledger flag and the registry class are exact', () => {
    const { repo } = mkRepo('radar-levels-');
    writeBaseFiles(repo);

    branchCommit(repo, 'br-ctx-a', { 'ctx.js': CTX_JS.replace('  var b = 2;', '  var b = 22;') });
    branchCommit(repo, 'br-ctx-b', { 'ctx.js': CTX_JS.replace('  var f = 6;', '  var f = 66;') });
    branchCommit(repo, 'br-ctx-c', { 'ctx.js': CTX_JS.replace('  var z = 9;', '  var z = 99;') });
    branchCommit(repo, 'br-hard-a', { 'hard.txt': 'aaa\n' });
    branchCommit(repo, 'br-hard-b', { 'hard.txt': 'bbb\n' });
    branchCommit(repo, 'br-led-a', { 'ledger.txt': 'aaa\n' });
    branchCommit(repo, 'br-led-b', { 'ledger.txt': 'bbb\n' });
    branchCommit(repo, 'br-regen-a', { 'gen/INDEX.txt': 'aaa\n' });
    branchCommit(repo, 'br-regen-b', { 'gen/INDEX.txt': 'bbb\n' });
    branchCommit(repo, 'br-reg-a', { 'routes/table.js': TABLE_JS.replace("  'alpha',", "  'alpha-v2',") });
    branchCommit(repo, 'br-reg-b', { 'routes/table.js': TABLE_JS.replace("  'gamma',", "  'gamma-v2',") });
    // Regression fixture: the pair shares TWO files, one of them a registry path. The registry
    // check must be applied PER FILE — matching the whole array as one string misses `routes/table.js`
    // as soon as a second common file is present.
    branchCommit(repo, 'br-reg2-a', {
      'routes/table.js': TABLE_JS.replace("  'alpha',", "  'alpha-v2',"),
      'multi.txt': multiWith(1, 'one-a'),
    });
    branchCommit(repo, 'br-reg2-b', {
      'routes/table.js': TABLE_JS.replace("  'delta',", "  'delta-v2',"),
      'multi.txt': multiWith(6, 'six-b'),
    });
    branchCommit(repo, 'br-l0-a', { 'solo-a.txt': 'a changed\n' });
    branchCommit(repo, 'br-l0-b', { 'solo-b.txt': 'b changed\n' });

    const level = (a, b) => radar.pairLevel(repo, tipOf(repo, a), tipOf(repo, b), { config: RADAR_CONFIG });

    // The hunk header parser itself: "the text after the second @@" and nothing else.
    assert.strictEqual(radar.hunkContext('@@ -3 +3 @@ function alpha() {'), 'function alpha() {');
    assert.strictEqual(radar.hunkContext('@@ -1 +1 @@'), null);

    // L0 — nothing changed in common.
    assert.deepStrictEqual(level('br-l0-a', 'br-l0-b'), {
      level: 'L0', files: [], conflicts: [], ledger: false, registry: false,
    });

    // L1 — the same file, different function context on the two sides.
    const l1 = level('br-ctx-a', 'br-ctx-c');
    assert.strictEqual(l1.level, 'L1');
    assert.deepStrictEqual(l1.files, ['ctx.js']);
    assert.deepStrictEqual(l1.conflicts, []);
    assert.strictEqual(l1.ledger, false);
    assert.strictEqual(l1.registry, false);

    // L2 — both sides moved a hunk inside the SAME git funcname context (`function alpha() {`).
    const l2 = level('br-ctx-a', 'br-ctx-b');
    assert.strictEqual(l2.level, 'L2');
    assert.deepStrictEqual(l2.files, ['ctx.js']);
    assert.deepStrictEqual(l2.conflicts, []);

    // L3 — a textual conflict in a hand-written file: not ledger-backed.
    const l3 = level('br-hard-a', 'br-hard-b');
    assert.strictEqual(l3.level, 'L3');
    assert.deepStrictEqual(l3.conflicts, ['hard.txt']);
    assert.strictEqual(l3.ledger, false);

    // L3 — a conflict confined to a `.gitattributes merge=<driver>` path. The attribute names a
    // driver but `merge.ledger.driver` is NOT configured, so merge-tree still conflicts: exactly the
    // case the `ledger` flag exists for.
    const led = level('br-led-a', 'br-led-b');
    assert.strictEqual(led.level, 'L3');
    assert.deepStrictEqual(led.conflicts, ['ledger.txt']);
    assert.strictEqual(led.ledger, true);

    // L3 — a conflict confined to a `landing.regenerate[]` path: the queue can rebuild it.
    const regenerated = level('br-regen-a', 'br-regen-b');
    assert.strictEqual(regenerated.level, 'L3');
    assert.deepStrictEqual(regenerated.conflicts, ['gen/INDEX.txt']);
    assert.strictEqual(regenerated.ledger, true);

    // Registry — a shared `landing.registries` path is at least L2 even when the hunks
    // carry no context at all.
    const registry = level('br-reg-a', 'br-reg-b');
    assert.strictEqual(registry.registry, true);
    assert.strictEqual(registry.level, 'L2');
    assert.deepStrictEqual(registry.files, ['routes/table.js']);
    assert.deepStrictEqual(registry.conflicts, []);

    // The same class when the pair shares TWO files (`multi.txt` + `routes/table.js`). Both files
    // have context-free hunks, so without the registry the pair would be L1; the registry path lifts
    // it to L2 and sets `registry: true`.
    const registryTwo = level('br-reg2-a', 'br-reg2-b');
    assert.deepStrictEqual(registryTwo.files, ['multi.txt', 'routes/table.js']);
    assert.strictEqual(registryTwo.registry, true);
    assert.strictEqual(registryTwo.level, 'L2');
    assert.deepStrictEqual(registryTwo.conflicts, []);
  });
});

// --- Incremental recompute, asserted as spawn counts -----------------------------------------

describe('radar sweep counts', () => {
  test('20 branch worktrees: 210 pairs computed once, zero on a repeat, and only the moved tip after', () => {
    const { dir, repo } = mkRepo('radar-many-');
    writeFile(path.join(repo, 'seed.txt'), 'seed\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'seed']);

    const worktrees = [];
    for (let index = 0; index < 20; index += 1) {
      const branch = `br-${String(index).padStart(2, '0')}`;
      const worktree = path.join(dir, 'wt', branch);
      runOk(repo, ['worktree', 'add', '-q', '-b', branch, worktree, 'main']);
      writeFile(path.join(worktree, `f-${index}.txt`), `${index}\n`);
      runOk(worktree, ['add', '-A']);
      runOk(worktree, ['commit', '-qm', `${branch} adds f-${index}.txt`]);
      worktrees.push(worktree);
    }

    const first = radar.sweep(repo, { config: RADAR_CONFIG });
    assert.strictEqual(first.branches.length, 20);
    assert.strictEqual(first.stats.pairs, 210);
    assert.strictEqual(first.stats.computed, 210);
    assert.strictEqual(first.stats.cached, 0);
    assert.strictEqual(first.stats.mergeTreeSpawns, 210);
    assert.strictEqual(first.stats.mergeBaseSpawns, 210);
    assert.strictEqual(first.stats.truncated, 0);
    assert.strictEqual(first.contract, 1);
    assert.strictEqual(first.target, 'main');
    assert.strictEqual(first.targetTip, tipOf(repo, 'main'));

    // Nothing changed: every pair is answered from the cache, so no merge-tree is spawned — and, with
    // no live claim to judge, no merge-base is spawned either (the incrementality promise).
    const repeat = radar.sweep(repo, { config: RADAR_CONFIG });
    assert.strictEqual(repeat.stats.computed, 0);
    assert.strictEqual(repeat.stats.cached, 210);
    assert.strictEqual(repeat.stats.mergeTreeSpawns, 0);
    assert.strictEqual(repeat.stats.mergeBaseSpawns, 0);
    assert.deepStrictEqual(
      repeat.pairs.map((pair) => [pair.a, pair.b, pair.level]),
      first.pairs.map((pair) => [pair.a, pair.b, pair.level]),
    );

    // One tip moves: only the pairs that mention it are recomputed — 19 branch pairs + the pair
    // against the target. (Counts, never seconds.)
    writeFile(path.join(worktrees[0], 'f-0.txt'), '0 moved\n');
    runOk(worktrees[0], ['add', '-A']);
    runOk(worktrees[0], ['commit', '-qm', 'br-00 tip moves']);

    const after = radar.sweep(repo, { config: RADAR_CONFIG });
    assert.ok(after.stats.computed > 0 && after.stats.computed <= 20, `computed=${after.stats.computed}`);
    assert.strictEqual(after.stats.mergeTreeSpawns, after.stats.computed);
    assert.strictEqual(after.stats.mergeBaseSpawns, after.stats.computed);
    assert.strictEqual(after.stats.cached, 210 - after.stats.computed);
    assert.strictEqual(after.stats.pairs, 210);
    assert.strictEqual(after.stats.truncated, 0);
  });

  test('withBranch restricts the sweep to the pairs that mention it', () => {
    const { dir, repo } = mkRepo('radar-with-');
    writeFile(path.join(repo, 'seed.txt'), 'seed\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'seed']);
    for (const branch of ['one', 'two', 'three']) {
      const worktree = path.join(dir, `wt-${branch}`);
      runOk(repo, ['worktree', 'add', '-q', '-b', branch, worktree, 'main']);
      writeFile(path.join(worktree, `${branch}.txt`), `${branch}\n`);
      runOk(worktree, ['add', '-A']);
      runOk(worktree, ['commit', '-qm', branch]);
    }
    const all = radar.sweep(repo, { config: RADAR_CONFIG });
    assert.strictEqual(all.stats.pairs, 6);
    const scoped = radar.sweep(repo, { config: RADAR_CONFIG, withBranch: 'two' });
    assert.strictEqual(scoped.stats.pairs, 3);
    assert.deepStrictEqual(
      scoped.pairs.map((pair) => `${pair.a}×${pair.b}`).sort(),
      ['one×two', 'three×two', 'two×main'],
    );
  });
});

// --- Dirty worktrees are snapshotted, deterministically and read-only ------------------------

describe('radar dirty snapshots', () => {
  test('an uncommitted edit is probed through a deterministic snapshot and changes nothing', () => {
    const { dir, repo } = mkRepo('radar-dirty-');
    writeBaseFiles(repo);
    const worktree = path.join(dir, 'wt');
    runOk(repo, ['worktree', 'add', '-q', '-b', 'feat', worktree, 'main']);
    const indexFile = indexFileFor(worktree);
    // The target moves after the branch was cut, so the pair has a file in common to be warned about
    // as soon as the branch's UNCOMMITTED work touches it too.
    writeFile(path.join(repo, 'multi.txt'), multiWith(1, 'one-main'));
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'main moves multi.txt']);

    // Committed tip == the branch point: nothing changed on the branch side, L0.
    const clean = radar.sweep(repo, { config: RADAR_CONFIG });
    assert.strictEqual(clean.branches.length, 1);
    assert.strictEqual(clean.branches[0].dirty, false);
    assert.strictEqual(clean.branches[0].snapshot, false);
    assert.strictEqual(pairFor(clean, 'feat', 'main').level, 'L0');

    // Uncommitted work: the branch is probed as a snapshot commit, so its level moves.
    writeFile(path.join(worktree, 'multi.txt'), multiWith(6, 'six-dirty'));
    const statusBefore = runOk(worktree, ['status', '--porcelain']);
    const indexBefore = fs.readFileSync(indexFile);
    const treeBefore = hashTree(worktree);

    const dirty = radar.sweep(repo, { config: RADAR_CONFIG });
    assert.strictEqual(dirty.branches[0].dirty, true);
    assert.strictEqual(dirty.branches[0].snapshot, true);
    const pair = pairFor(dirty, 'feat', 'main');
    assert.strictEqual(pair.level, 'L1');
    assert.deepStrictEqual(pair.files, ['multi.txt']);

    // The snapshot is deterministic: the same HEAD and the same content always give the same sha, so
    // the pair cache keeps hitting while the worktree stays dirty.
    const again = radar.sweep(repo, { config: RADAR_CONFIG });
    assert.strictEqual(again.branches[0].tip, dirty.branches[0].tip);
    assert.strictEqual(again.stats.computed, 0);
    assert.strictEqual(again.stats.mergeTreeSpawns, 0);

    // Nothing in the worktree moved — not the index (temp index by construction), not the file
    // contents, not what a reader sees.
    assert.strictEqual(runOk(worktree, ['status', '--porcelain']), statusBefore);
    assert.ok(fs.readFileSync(indexFile).equals(indexBefore));
    assert.deepStrictEqual(diffTrees(treeBefore, hashTree(worktree)), []);

    // Nothing references the snapshot: it is an unreachable object, left behind by design.
    const fsck = runOk(repo, ['fsck', '--unreachable', '--no-reflogs']);
    assert.ok(fsck.includes(dirty.branches[0].tip), `fsck did not list ${dirty.branches[0].tip}:\n${fsck}`);
  });
});

// --- The radar is read-only outside landing/radar/ -------------------------------------------

describe('radar is read-only outside landing/radar/', () => {
  test('a sweep writes only under landing/radar/ and touches no worktree index', () => {
    const { dir, repo } = mkRepo('radar-readonly-');
    writeBaseFiles(repo);
    const worktree = path.join(dir, 'wt');
    runOk(repo, ['worktree', 'add', '-q', '-b', 'feat', worktree, 'main']);
    // One dirty worktree and one clean: the snapshot path is the only one that could write.
    writeFile(path.join(worktree, 'ctx.js'), CTX_JS.replace('  var a = 1;', '  var a = 111;'));
    runOk(repo, ['worktree', 'add', '-q', '-b', 'clean', path.join(dir, 'wt-clean'), 'main']);

    const landing = landingDir(repo);
    const landingBefore = hashTree(landing);
    assert.deepStrictEqual([...landingBefore.keys()], [], 'the landing dir should not exist before the first sweep');

    const roots = worktreeRoots(repo);
    const treesBefore = new Map(roots.map((root) => [root, hashTree(root)]));
    const indexesBefore = new Map(roots.map((root) => [root, fs.readFileSync(indexFileFor(root))]));

    const result = radar.sweep(repo, { config: RADAR_CONFIG });
    assert.ok(result.stats.mergeTreeSpawns > 0);

    const landingAfter = hashTree(landing);
    const changed = diffTrees(landingBefore, landingAfter);
    assert.ok(changed.length > 0, 'the sweep should have written pair records');
    assert.deepStrictEqual(changed.filter((line) => !line.startsWith('+ radar/') && !line.startsWith('~ radar/')), []);

    for (const root of roots) {
      assert.deepStrictEqual(diffTrees(treesBefore.get(root), hashTree(root)), [], `${root} changed during a sweep`);
      assert.ok(fs.readFileSync(indexFileFor(root)).equals(indexesBefore.get(root)), `${root} index changed`);
    }
    assert.deepStrictEqual(findIndexLocks(path.join(repo, '.git')), []);
    assert.deepStrictEqual(
      fs.readdirSync(radar.radarDir(repo)).filter((name) => !name.endsWith('.json')),
      [],
      'radar/ should contain nothing but pair records',
    );
  });
});

// --- soft claims --------------------------------------------------------------------

describe('soft claims', () => {
  test('a live claim lifts a clean pair to L1* without ever being cached', () => {
    const { dir, repo } = mkRepo('radar-claims-');
    writeBaseFiles(repo);
    const branchFiles = {
      'feat-a': { file: 'multi.txt', content: multiWith(1, 'feat-a') },
      'feat-b': { file: 'solo-b.txt', content: 'feat-b\n' },
      'feat-d': { file: 'multi.txt', content: multiWith(6, 'feat-d') },
    };
    for (const [branch, { file, content }] of Object.entries(branchFiles)) {
      const worktree = path.join(dir, `wt-${branch}`);
      runOk(repo, ['worktree', 'add', '-q', '-b', branch, worktree, 'main']);
      writeFile(path.join(worktree, file), content);
      runOk(worktree, ['add', '-A']);
      runOk(worktree, ['commit', '-qm', branch]);
    }

    const clean = radar.sweep(repo, { config: RADAR_CONFIG });
    assert.strictEqual(pairFor(clean, 'feat-a', 'feat-b').level, 'L0');
    assert.deepStrictEqual(pairFor(clean, 'feat-a', 'feat-b').claims, []);
    assert.strictEqual(pairFor(clean, 'feat-a', 'feat-d').level, 'L1');

    const until = new Date(Date.now() + 3600 * 1000).toISOString();
    const claimsDir = path.join(landingDir(repo), 'claims');
    fs.mkdirSync(claimsDir, { recursive: true });
    fs.writeFileSync(path.join(claimsDir, 'sess-a.json'), `${JSON.stringify({
      contract: 1, session: 'sess-a', branch: 'feat-a', paths: ['multi.txt', 'solo-b.txt'], until,
    })}\n`);

    const live = radar.sweep(repo, { config: RADAR_CONFIG });
    const warned = pairFor(live, 'feat-a', 'feat-b');
    assert.strictEqual(warned.level, 'L1*');
    assert.deepStrictEqual(warned.claims, [{ session: 'sess-a', paths: ['solo-b.txt'] }]);
    assert.strictEqual(warned.cached, true, 'the claim is applied on top of the cache, not instead of it');
    // Only the three pairs that mention `feat-a` need a merge base to judge the claim; the other three
    // cached pairs spawn none.
    assert.strictEqual(live.stats.mergeBaseSpawns, 3);
    assert.strictEqual(live.stats.mergeTreeSpawns, 0, 'every pair was already cached');

    // A pair that already has a common file stays L1 — it is
    // neither lifted to L1* nor to L2 — while still carrying the claim it matched.
    const already = pairFor(live, 'feat-a', 'feat-d');
    assert.strictEqual(already.level, 'L1');
    assert.deepStrictEqual(already.claims, [{ session: 'sess-a', paths: ['multi.txt'] }]);

    // Claims are never written into the pair cache: the cached record stays at the computed level.
    const cachedRecord = JSON.parse(fs.readFileSync(
      radar.cacheFileFor(repo, tipOf(repo, 'feat-a'), tipOf(repo, 'feat-b')),
      'utf8',
    ));
    assert.strictEqual(cachedRecord.level, 'L0');
    assert.strictEqual(cachedRecord.claims, undefined);

    // Expiry is decided by the caller's clock, so no case here has to wait.
    const expired = radar.sweep(repo, {
      config: RADAR_CONFIG,
      claimsNow: new Date(Date.parse(until) + 1000).toISOString(),
    });
    const after = pairFor(expired, 'feat-a', 'feat-b');
    assert.strictEqual(after.level, 'L0');
    assert.deepStrictEqual(after.claims, []);
  });

  test('cacheOnly answers uncached pairs with `unknown` and spawns no merge-tree', () => {
    const { dir, repo } = mkRepo('radar-cacheonly-');
    writeBaseFiles(repo);
    const worktree = path.join(dir, 'wt');
    runOk(repo, ['worktree', 'add', '-q', '-b', 'feat', worktree, 'main']);
    writeFile(path.join(worktree, 'solo-a.txt'), 'x\n');
    runOk(worktree, ['add', '-A']);
    runOk(worktree, ['commit', '-qm', 'feat']);

    const cold = radar.sweep(repo, { config: RADAR_CONFIG, cacheOnly: true });
    assert.strictEqual(cold.stats.pairs, 1);
    assert.strictEqual(cold.stats.mergeTreeSpawns, 0);
    assert.strictEqual(cold.stats.mergeBaseSpawns, 0);
    assert.strictEqual(cold.stats.computed, 0);
    assert.strictEqual(cold.pairs[0].level, 'unknown');
    assert.deepStrictEqual(radar.summarize(cold.pairs), { max: 'unknown', atLeastL2: 0, unknown: 1 });

    // Nothing was computed, so nothing was cached.
    assert.strictEqual(fs.existsSync(radar.radarDir(repo)), false);
  });
});

// --- CLI --------------------------------------------------------------------------------------

describe('land conflicts / claim / unclaim / status', () => {
  function mkCliRepo(prefix) {
    const { dir, repo } = mkRepo(prefix);
    writeBaseFiles(repo);
    writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({
      landing: {
        target: 'main',
        mode: 'serial',
        registries: ['routes/**'],
        regenerate: [{ paths: ['gen/**'], run: 'true' }],
      },
    }, null, 2)}\n`);
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', '.ctm.json']);
    for (const branch of ['feat-a', 'feat-b']) {
      const worktree = path.join(dir, `wt-${branch}`);
      runOk(repo, ['worktree', 'add', '-q', '-b', branch, worktree, 'main']);
      writeFile(path.join(worktree, 'hard.txt'), `${branch}\n`);
      runOk(worktree, ['add', '-A']);
      runOk(worktree, ['commit', '-qm', branch]);
    }
    // The target moves on the same file, so every pair is a textual conflict.
    writeFile(path.join(repo, 'hard.txt'), 'main-side\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'main moves hard.txt']);
    return { dir, repo };
  }

  test('plain land status carries no radar: queue only, no worktree swept, no pair computed', () => {
    const { repo } = mkCliRepo('radar-cli-status-');

    const plain = runLand(repo, ['status', '--json']);
    assert.strictEqual(plain.status, 0, plain.stderr);
    const payload = JSON.parse(plain.stdout);
    assert.strictEqual(payload.contract, 1);
    assert.strictEqual(payload.target, 'main');
    assert.strictEqual(payload.radar, null);
    assert.strictEqual(fs.existsSync(radar.radarDir(repo)), false, 'status must not write pair records');

    // Even with a warm cache, the repo-wide radar is `land conflicts`, never `status`.
    const warm = runLand(repo, ['conflicts', '--json']);
    assert.strictEqual(warm.status, 0, warm.stderr);
    const after = runLand(repo, ['status', '--json']);
    assert.strictEqual(JSON.parse(after.stdout).radar, null);

    const text = runLand(repo, ['status']);
    assert.strictEqual(text.status, 0, text.stderr);
    // The queue line names the runnable count first; the radar never rides on status.
    assert.match(text.stdout, /^queue: 0 runnable of 0 job\(s\)$/m);
    assert.doesNotMatch(text.stdout, /^radar:/m);
  });

  test('land conflicts prints the sweep and exits 0 even with an L3 pair', () => {
    const { repo } = mkCliRepo('radar-cli-conflicts-');

    const json = runLand(repo, ['conflicts', '--json']);
    assert.strictEqual(json.status, 0, json.stderr);
    const payload = JSON.parse(json.stdout);
    assert.strictEqual(payload.contract, 1);
    assert.strictEqual(payload.target, 'main');
    assert.strictEqual(payload.pairs.length, 3);
    for (const pair of payload.pairs) {
      assert.strictEqual(pair.level, 'L3');
      assert.deepStrictEqual(pair.conflicts, ['hard.txt']);
      assert.strictEqual(pair.ledger, false);
    }
    assert.strictEqual(payload.stats.mergeTreeSpawns, 3);

    const text = runLand(repo, ['conflicts']);
    assert.strictEqual(text.status, 0, text.stderr);
    const lines = text.stdout.split('\n').filter(Boolean);
    assert.deepStrictEqual(lines, [
      'L3 feat-a × feat-b  conflicts: hard.txt',
      'L3 feat-a × main  conflicts: hard.txt',
      'L3 feat-b × main  conflicts: hard.txt',
      'radar: 3 pairs, max L3',
    ]);

    const scoped = runLand(repo, ['conflicts', '--with', 'feat-b', '--json']);
    assert.strictEqual(scoped.status, 0, scoped.stderr);
    const scopedPayload = JSON.parse(scoped.stdout);
    assert.strictEqual(scopedPayload.pairs.length, 2);
    assert.strictEqual(scopedPayload.stats.mergeTreeSpawns, 0, 'the first run cached every pair');
  });

  test('claim / unclaim are per session and claim without a session refuses', () => {
    const { repo } = mkCliRepo('radar-cli-claim-');
    const claimsDir = path.join(landingDir(repo), 'claims');

    const claimed = runLand(repo, ['claim', 'ctx.js', 'solo-a.txt', '--session', 'sess-1', '--json']);
    assert.strictEqual(claimed.status, 0, claimed.stderr);
    const record = JSON.parse(claimed.stdout);
    assert.strictEqual(record.contract, 1);
    assert.strictEqual(record.session, 'sess-1');
    assert.strictEqual(record.branch, 'main');
    assert.deepStrictEqual(record.paths, ['ctx.js', 'solo-a.txt']);
    assert.ok(Date.parse(record.until) > Date.now(), `until should be in the future: ${record.until}`);
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(path.join(claimsDir, 'sess-1.json'), 'utf8')),
      record,
    );

    const second = runLand(repo, ['claim', 'solo-b.txt', '--session', 'sess-2']);
    assert.strictEqual(second.status, 0, second.stderr);

    // A TTL is honoured: the 1-hour claim must expire before the 4-hour default written for the other
    // session. Both `until`s are `Date#toISOString()`, so comparing the two records' own strings is
    // chronological and needs no clock read of its own.
    const ttl = runLand(repo, ['claim', 'solo-b.txt', '--session', 'sess-2', '--ttl-h', '1', '--json']);
    assert.strictEqual(ttl.status, 0, ttl.stderr);
    const ttlRecord = JSON.parse(ttl.stdout);
    const defaultRecord = JSON.parse(fs.readFileSync(path.join(claimsDir, 'sess-1.json'), 'utf8'));
    assert.ok(
      ttlRecord.until < defaultRecord.until,
      `a 1h claim (${ttlRecord.until}) should expire before a 4h claim (${defaultRecord.until})`,
    );

    // `unclaim` removes only the caller's own file.
    const unclaimed = runLand(repo, ['unclaim', '--session', 'sess-1', '--json']);
    assert.strictEqual(unclaimed.status, 0, unclaimed.stderr);
    assert.strictEqual(JSON.parse(unclaimed.stdout).removed, true);
    assert.strictEqual(fs.existsSync(path.join(claimsDir, 'sess-1.json')), false);
    assert.strictEqual(fs.existsSync(path.join(claimsDir, 'sess-2.json')), true);

    // Nothing to remove is not an error.
    const again = runLand(repo, ['unclaim', '--session', 'sess-1', '--json']);
    assert.strictEqual(again.status, 0, again.stderr);
    assert.strictEqual(JSON.parse(again.stdout).removed, false);

    // A claim with no session at all is a typed refusal (exit 1), never a guess.
    const noSession = runLand(repo, ['claim', 'ctx.js']);
    assert.strictEqual(noSession.status, 1);
    assert.match(noSession.stderr, /session_required/);

    const noSessionJson = runLand(repo, ['claim', 'ctx.js', '--json']);
    assert.strictEqual(noSessionJson.status, 1);
    assert.strictEqual(JSON.parse(noSessionJson.stdout).error.code, 'session_required');
  });

  // A claim typed from a subdirectory must be recorded REPOSITORY-ROOT relative, because that is
  // what the radar diffs against (`git diff --name-only`). Stored verbatim, the claim could never
  // match a file the other branch changed.
  test('a claim typed in a subdirectory is stored repo-root relative', () => {
    const { repo } = mkCliRepo('radar-cli-claim-prefix-');
    const claimsDir = path.join(landingDir(repo), 'claims');
    const pkg = path.join(repo, 'pkg');
    fs.mkdirSync(pkg, { recursive: true });

    const claimed = runLand(pkg, ['claim', 'lib/x.js', './lib/y.js', '--session', 'sess-sub', '--json']);
    assert.strictEqual(claimed.status, 0, claimed.stderr);
    const record = JSON.parse(claimed.stdout);
    assert.deepStrictEqual(record.paths, ['pkg/lib/x.js', 'pkg/lib/y.js']);
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(path.join(claimsDir, 'sess-sub.json'), 'utf8')).paths,
      ['pkg/lib/x.js', 'pkg/lib/y.js'],
    );

    // A path that climbs out of the repository is refused, not stored as text the radar can never use.
    // (`../outside.js` from `pkg/` is still inside the repo — `outside.js` at the root — so escaping
    // takes `../..`, which normalizes to `../outside.js`.)
    const escaped = runLand(pkg, ['claim', '../../outside.js', '--session', 'sess-sub', '--json']);
    assert.strictEqual(escaped.status, 1);
    assert.strictEqual(JSON.parse(escaped.stdout).error.code, 'claim_path_invalid');
    // The refusal left the previous claim untouched.
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(path.join(claimsDir, 'sess-sub.json'), 'utf8')).paths,
      ['pkg/lib/x.js', 'pkg/lib/y.js'],
    );
  });
});

// --- `land status --json --radar-for a,b` -------------------------------------------

describe('land status --radar-for', () => {
  // feat-a and feat-b are COMMITTED, and feat-c is left dirty with an uncommitted edit. Only a dirty
  // worktree produces a snapshot object, so "was c snapshotted?" is answerable by counting the
  // repository's unreachable commits (`git fsck --unreachable --no-reflogs`) either side of a sweep.
  function mkScopedRepo(prefix) {
    const { dir, repo } = mkRepo(prefix);
    writeFile(path.join(repo, 'multi.txt'), MULTI_TXT);
    writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({
      landing: { target: 'main', gates: [{ name: 'g', run: 'true' }] },
    }, null, 2)}\n`);
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);
    const worktrees = {};
    for (const branch of ['feat-a', 'feat-b', 'feat-c']) {
      const worktree = path.join(dir, `wt-${branch}`);
      runOk(repo, ['worktree', 'add', '-q', '-b', branch, worktree, 'main']);
      writeFile(path.join(worktree, 'multi.txt'), multiWith(branch === 'feat-a' ? 1 : 6, branch));
      worktrees[branch] = worktree;
    }
    for (const branch of ['feat-a', 'feat-b']) {
      runOk(worktrees[branch], ['add', '-A']);
      runOk(worktrees[branch], ['commit', '-qm', branch]);
    }
    // feat-c stays UNCOMMITTED and untracked-dirty.
    writeFile(path.join(worktrees['feat-c'], 'extra-c.txt'), 'untracked-c\n');
    return { dir, repo, worktrees };
  }

  function unreachableCommits(cwd) {
    const found = new Set();
    for (const line of runOk(cwd, ['fsck', '--unreachable', '--no-reflogs']).split('\n')) {
      const match = /^unreachable commit ([0-9a-f]{40})$/.exec(line.trim());
      if (match) found.add(match[1]);
    }
    return found;
  }

  test('--radar-for scopes the sweep to the named branches and snapshots no one else', () => {
    const { repo, worktrees } = mkScopedRepo('radar-for-');
    assert.notStrictEqual(
      runOk(worktrees['feat-c'], ['status', '--porcelain']),
      '',
      'feat-c must be dirty, or its exclusion proves nothing',
    );
    const before = unreachableCommits(repo);

    const scoped = runLand(repo, ['status', '--json', '--radar-for', 'feat-a,feat-b']);
    assert.strictEqual(scoped.status, 0, scoped.stderr);
    const payload = JSON.parse(scoped.stdout);
    assert.strictEqual(payload.contract, 1);
    assert.strictEqual(payload.target, 'main');
    assert.deepStrictEqual(
      payload.radar.pairs.map((pair) => `${pair.a}×${pair.b}`).sort(),
      ['feat-a×feat-b', 'feat-a×main', 'feat-b×main'],
      'exactly a×b, a×target and b×target',
    );
    assert.deepStrictEqual(payload.radar.branches.map((entry) => entry.branch).sort(), ['feat-a', 'feat-b']);
    assert.strictEqual(payload.radar.pairs.some((pair) => pair.b === 'feat-c' || pair.a === 'feat-c'), false);
    // The flag is the FULL sweep, not the cache-only summary: every pair carries a computed level.
    assert.deepStrictEqual(payload.radar.pairs.filter((pair) => pair.level === 'unknown'), []);
    assert.ok(payload.radar.pairs.some((pair) => pair.level !== 'L0'), 'a shared changed file was judged, not skipped');
    assert.strictEqual(payload.radar.unknown, 0);
    assert.deepStrictEqual([...unreachableCommits(repo)], [...before], 'the un-listed dirty worktree was never snapshotted');

    // A FULL sweep of the same repository does snapshot feat-c, so the exclusion above is the flag's
    // doing and not the worktree being clean.
    const full = runLand(repo, ['conflicts', '--json']);
    assert.strictEqual(full.status, 0, full.stderr);
    assert.strictEqual(JSON.parse(full.stdout).pairs.length, 6, 'three branches: 3 pairs among them + 3 against main');
    const added = [...unreachableCommits(repo)].filter((sha) => !before.has(sha));
    assert.strictEqual(added.length, 1, `expected exactly one new snapshot commit, got ${added.length}`);
  });

  test('an empty --radar-for sweeps nothing, and omitting the flag has no radar at all', () => {
    const { repo } = mkScopedRepo('radar-for-empty-');

    const none = runLand(repo, ['status', '--json', '--radar-for', '']);
    assert.strictEqual(none.status, 0, none.stderr);
    assert.deepStrictEqual(JSON.parse(none.stdout).radar, { max: 'L0', atLeastL2: 0, unknown: 0, pairs: [], branches: [] });
    assert.strictEqual(fs.existsSync(radar.radarDir(repo)), false, 'nothing was computed, so nothing was cached');

    const text = runLand(repo, ['status', '--radar-for', '']);
    assert.strictEqual(text.status, 0, text.stderr);
    assert.match(text.stdout, /^radar: max L0 · 0 pairs ≥ L2 · 0 unknown \(scope: \(none\)\)$/m);

    // Without the flag `status` has no radar: nothing is listed, snapshotted or computed.
    const plain = runLand(repo, ['status', '--json']);
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.strictEqual(JSON.parse(plain.stdout).radar, null);
    assert.strictEqual(fs.existsSync(radar.radarDir(repo)), false);
  });

  test('--radar-for caches each pair once and a repeat answers from the cache', () => {
    const { repo } = mkScopedRepo('radar-for-cache-');
    const first = runLand(repo, ['status', '--json', '--radar-for', 'feat-a,feat-b']);
    assert.strictEqual(first.status, 0, first.stderr);
    const warmed = JSON.parse(first.stdout).radar.pairs;
    assert.deepStrictEqual(warmed.map((pair) => pair.cached), [false, false, false]);
    const records = fs.readdirSync(radar.radarDir(repo)).sort();

    const second = runLand(repo, ['status', '--json', '--radar-for', 'feat-a,feat-b']);
    assert.strictEqual(second.status, 0, second.stderr);
    const repeated = JSON.parse(second.stdout).radar.pairs;
    assert.deepStrictEqual(repeated.map((pair) => [pair.a, pair.b, pair.level]), warmed.map((pair) => [pair.a, pair.b, pair.level]));
    assert.deepStrictEqual(repeated.map((pair) => pair.cached), [true, true, true]);
    assert.deepStrictEqual(fs.readdirSync(radar.radarDir(repo)).sort(), records, 'no new pair record was written');

    // A single named branch is still a valid restriction.
    const one = runLand(repo, ['status', '--json', '--radar-for', 'feat-a']);
    assert.strictEqual(one.status, 0, one.stderr);
    const onePayload = JSON.parse(one.stdout);
    assert.deepStrictEqual(onePayload.radar.branches.map((entry) => entry.branch), ['feat-a']);
    assert.deepStrictEqual(onePayload.radar.pairs.map((pair) => `${pair.a}×${pair.b}`), ['feat-a×main']);
  });
});

// --- a driver-backed pair leaves no git temp files in a worktree -----------------------------
//
// `pairLevel` spawns exactly one merge-tree per pair; git's external merge driver writes %O/%A/%B as
// relative `.merge_file_XXXXXX` files in ITS cwd (the worktree top level) and unlinks them only after
// the driver returns, so a radar sweep running in a worktree is what littered the train worktree in
// landing job 01m0job000000000000 (`gate_dirtied_tree`).
describe('radar driver temp files', () => {
  const leakFiles = (dir) => {
    try {
      return fs.readdirSync(dir).filter((name) => name.startsWith('.merge_file_')).sort();
    } catch (error) {
      return [`<unreadable: ${error.code}>`];
    }
  };

  test('pairLevel over a configured ledger driver leaves the repo worktree root clean', () => {
    const { dir, repo } = mkRepo('radar-driver-');
    writeBaseFiles(repo);
    const driverDir = mkTmp('radar-driver-bin-');
    const driver = path.join(driverDir, 'driver.js');
    // The driver records the cwd git handed it: that cwd IS where git writes `.merge_file_*`, so it
    // is the assertion that the radar's merge-tree ran outside a worktree.
    const cwdLog = path.join(driverDir, 'driver-cwd.txt');
    fs.writeFileSync(driver, [
      "'use strict';",
      "const fs = require('fs');",
      `fs.appendFileSync(${JSON.stringify(cwdLog)}, process.cwd() + '\\n');`,
      // Compose from %A (ours) the way a real ledger driver rewrites the path it is handed.
      "fs.writeFileSync(process.argv[3], fs.readFileSync(process.argv[2], 'utf8') + fs.readFileSync(process.argv[4], 'utf8'));",
      '',
    ].join('\n'));
    runOk(repo, ['config', 'merge.ledger.name', 'ledger (test)']);
    runOk(repo, ['config', 'merge.ledger.driver', `node "${driver}" %O %A %B`]);
    branchCommit(repo, 'br-led-a', { 'ledger.txt': 'aaa\n' });
    branchCommit(repo, 'br-led-b', { 'ledger.txt': 'bbb\n' });

    const merged = radar.pairLevel(repo, tipOf(repo, 'br-led-a'), tipOf(repo, 'br-led-b'), { config: RADAR_CONFIG });
    // No conflict means the driver ran -- without the attributes the pair would be a textual L3.
    assert.deepStrictEqual(merged.conflicts, []);
    assert.deepStrictEqual(merged.files, ['ledger.txt']);
    const real = fs.realpathSync(repo);
    const seen = fs.readFileSync(cwdLog, 'utf8').split('\n').filter(Boolean);
    assert.ok(seen.length > 0, 'the pairLevel merge-tree should have run the driver');
    for (const cwd of seen) {
      assert.ok(!(cwd === real || cwd.startsWith(`${real}${path.sep}`)), `the radar ran its merge-tree inside the worktree: ${cwd}`);
    }
    assert.deepStrictEqual(leakFiles(repo), []);
    assert.deepStrictEqual(leakFiles(dir), []);
  });
});
