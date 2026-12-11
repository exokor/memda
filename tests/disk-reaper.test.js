'use strict';

// The disk-reaper CLI core. Every fixture is a throwaway git
// world under os.tmpdir() (a bare "origin" + a clone + `git worktree add`), with
// mtimes set through fs.utimesSync, an injected holder snapshot, and temp HOME, cache
// and state dirs. No test touches the real repo, the real $HOME or ports 3456/3457.
//
// Every git spawn routes its env through tools/git-test-env.js's sanitizedGitEnv(), so this file
// is safe even run standalone.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { run, defaultStateDir } = require('../tools/disk-reaper/lib/run');
const { snapshotHolders, makeHolders, holderSource, FRESH_REUSE_MS } = require('../tools/disk-reaper/lib/holders');
const { assertRemovable, deniedRootMatch, removeTree, ReaperRefusal } = require('../tools/disk-reaper/lib/remove');
const { transcriptSlug } = require('../tools/disk-reaper/lib/classify');
const { DEFAULTS } = require('../tools/disk-reaper/lib/constants');
const { KNOWN_CACHE_ENTRIES } = require('../tools/test-cache-retention');
const { parseArgs, main: cliMain } = require('../tools/disk-reaper');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const OLD_MS = 10 * DAY_MS; // comfortably past the 72 h idle default

// ── fixture plumbing ─────────────────────────────────────────────────────────────────

function git(env, cwd, args, extra = {}) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', ...extra });
}

/** A bare origin + a clone whose origin/main exists, with an old (idle) initial commit. */
function makeWorld(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'disk-reaper-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const old = new Date(Date.now() - OLD_MS).toISOString();
  const env = {
    ...sanitizedGitEnv(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_DATE: old,
    GIT_COMMITTER_DATE: old,
    HOME: path.join(base, 'home'),
    XDG_STATE_HOME: path.join(base, 'state'),
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
  };
  fs.mkdirSync(env.HOME, { recursive: true });
  git(env, base, ['init', '--bare', '-q', 'origin.git']);
  git(env, base, ['clone', '-q', 'origin.git', 'work']);
  const work = path.join(base, 'work');
  git(env, work, ['config', 'user.email', 'fixture@example.com']);
  git(env, work, ['config', 'user.name', 'Fixture']);
  git(env, work, ['checkout', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(work, 'seed.txt'), 'seed\n');
 // .lane/ is lane scratch: it holds ignored files the idleness walk must still see.
  fs.writeFileSync(path.join(work, '.gitignore'), '.lane/\n');
  git(env, work, ['add', '-A']);
  git(env, work, ['commit', '-q', '-m', 'seed']);
  git(env, work, ['push', '-q', '-u', 'origin', 'main']);
  git(env, work, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  return {
    base,
    env,
    work,
    ns: path.join(work, '.claude', 'worktrees'),
    home: env.HOME,
    cacheDir: path.join(base, 'cache'),
    stateDir: path.join(base, 'state', 'disk-reaper'),
    ownershipFile: path.join(base, 'ownership.json'),
  };
}

/** Set every non-symlink entry's mtime (recursively, skipping .git) to `ageMs` ago. */
function ageTree(dir, ageMs) {
  const stamp = new Date(Date.now() - ageMs);
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(current, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) stack.push(full);
      fs.utimesSync(full, stamp, stamp);
    }
    fs.utimesSync(current, stamp, stamp);
  }
}

/** Create (or refresh) the transcript dir for a worktree path, with a given mtime. */
function setTranscript(home, wtPath, mtimeMs) {
  const dir = path.join(home, '.claude', 'projects', transcriptSlug(wtPath));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, '{}\n');
  const stamp = new Date(mtimeMs);
  fs.utimesSync(file, stamp, stamp);
  fs.utimesSync(dir, stamp, stamp);
}

/**
 * Create a linked worktree on branch `lane-<name>`, by default a direct child of
 * <repo>/.claude/worktrees/ with its branch merged into origin/main (so HEAD is an
 * ancestor). `opts`:
 * dir -> put it here instead (for the out-of-scope case)
 * merge:false -> leave the branch unmerged
 * detach:true -> detached worktree at HEAD
 * dirty/untracked/op/locked/indexLock/conflicts -> add the matching keep condition
 * ageMs -> age the worktree's files (default OLD_MS); null to skip
 * transcriptMs -> write a transcript dir at this mtime (default: none)
 * laneIgnoredFresh -> an ignored file under .lane/ modified 1 h ago
 */
function addLane(world, name, opts = {}) {
  const { env, work } = world;
  const branch = `lane-${name}`;
  git(env, work, ['checkout', '-q', 'main']);
  git(env, work, ['checkout', '-q', '-b', branch]);
  fs.writeFileSync(path.join(work, `${name}.txt`), `${name}\n`);
  git(env, work, ['add', '-A']);
  git(env, work, ['commit', '-q', '-m', `work ${name}`]);
  if (opts.merge !== false && !opts.detach) {
    git(env, work, ['checkout', '-q', 'main']);
    git(env, work, ['merge', '-q', '--no-ff', '-m', `merge ${name}`, branch]);
    git(env, work, ['push', '-q', 'origin', 'main']);
  } else {
    git(env, work, ['checkout', '-q', 'main']);
  }
  const wt = opts.dir || path.join(world.ns, name);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  if (opts.detach) git(env, work, ['worktree', 'add', '-q', '--detach', wt, 'HEAD']);
  else git(env, work, ['worktree', 'add', '-q', wt, branch]);

  const gitdir = () => git(env, wt, ['rev-parse', '--absolute-git-dir']).trim();
  if (opts.dirty) fs.appendFileSync(path.join(wt, `${name}.txt`), 'dirty\n');
  if (opts.untracked) fs.writeFileSync(path.join(wt, 'untracked.tmp'), 'x\n');
  if (opts.op) fs.writeFileSync(path.join(gitdir(), 'MERGE_HEAD'), 'deadbeef\n');
  if (opts.indexLock) fs.writeFileSync(path.join(gitdir(), 'index.lock'), '');
  if (opts.conflicts) {
    const blob = git(env, wt, ['hash-object', '-w', '--stdin'], { input: 'conflict\n' }).trim();
    const info = `100644 ${blob} 1\tconflict.txt\n100644 ${blob} 2\tconflict.txt\n100644 ${blob} 3\tconflict.txt\n`;
    git(env, wt, ['update-index', '--index-info'], { input: info });
  }
  if (opts.locked) git(env, work, ['worktree', 'lock', wt]);
  if (opts.tag) git(env, work, ['tag', opts.tag, branch]);

  if (opts.ageMs !== null) ageTree(wt, opts.ageMs === undefined ? OLD_MS : opts.ageMs);
  if (opts.laneIgnoredFresh) {
    const laneFile = path.join(wt, '.lane', 'notes.txt');
    fs.mkdirSync(path.dirname(laneFile), { recursive: true });
    fs.writeFileSync(laneFile, 'notes\n');
    const stamp = new Date(Date.now() - HOUR_MS);
    fs.utimesSync(laneFile, stamp, stamp);
  }
  if (typeof opts.transcriptMs === 'number') setTranscript(world.home, wt, opts.transcriptMs);
  return { path: wt, branch };
}

/** A holder snapshot that never finds a holder (the common fixture case). */
function noHolders() {
  return {
    ok: true,
    pids: 500,
    reason: undefined,
    isHeld: () => false,
    holdersFor: () => [],
    targets: [],
    entries: [],
  };
}

function runOpts(world, overrides = {}) {
  return {
    repos: [world.work],
    mode: 'dry',
    home: world.home,
    cacheDir: world.cacheDir,
    stateDir: world.stateDir,
    holders: noHolders(),
    cwd: world.base,
    stdout: () => {},
    ...overrides,
  };
}

function writeOwnership(world, worktrees) {
  fs.writeFileSync(world.ownershipFile, JSON.stringify({ machine_id: 'fixture', repos: [world.work], worktrees }));
}

function readLedger(world) {
  const file = path.join(world.stateDir, 'ledger.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function manifest(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) stack.push(full);
      else if (stat.isFile()) out.push(`${full}:${stat.size}:${crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex')}`);
    }
  }
  return out.sort().join('\n');
}

function byPath(result) {
  const map = new Map();
  for (const item of result.classification.worktrees) map.set(item.path, item);
  return map;
}

// ── ──────────────────────────────────────────────────────────────────────────────

test('an ended+clean+merged+unheld+idle+unprotected worktree is removed and its branch survives', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 't1');
  const result = await run(runOpts(world, { mode: 'apply' }));

  assert.equal(result.totals.removedCount, 1);
  assert.equal(result.removed[0].path, lane.path);
  assert.equal(fs.existsSync(lane.path), false, 'the worktree dir is gone');
  const branches = git(world.env, world.work, ['branch', '--list', lane.branch]);
  assert.match(branches, new RegExp(lane.branch), 'the branch is never deleted');
});

// ── ──────────────────────────────────────────────────────────────────────────────

test('each single failing condition keeps a worktree (one case each)', async (t) => {
  const world = makeWorld(t);
  const cases = {
    dirty: [addLane(world, 'dirty', { dirty: true }), 'dirty'],
    untracked: [addLane(world, 'untracked', { untracked: true }), 'dirty'],
    opinprogress: [addLane(world, 'opinprogress', { op: true }), 'op-in-progress'],
    unmerged: [addLane(world, 'unmerged', { merge: false }), 'unmerged'],
    locked: [addLane(world, 'locked', { locked: true }), 'locked'],
    protected: [addLane(world, 'memda-fake'), 'protected-glob'],
    youngTranscript: [addLane(world, 'youngt', { transcriptMs: Date.now() }), 'young'],
    youngIgnoredLane: [addLane(world, 'younglane', { laneIgnoredFresh: true }), 'young'],
    indexLock: [addLane(world, 'idxlock', { indexLock: true }), 'index-lock'],
    conflicts: [addLane(world, 'conflicts', { conflicts: true }), 'conflicts'],
    outOfScope: [addLane(world, 'land-1', { dir: path.join(world.work, '.worktrees', 'land-1') }), 'out-of-scope'],
  };
  const live = addLane(world, 'live');
  const em = addLane(world, 'em');
  writeOwnership(world, [
    { path: live.path, owners: [{ kind: 'session', id: 'live', role: null, ended: false, last_activity_at: null }] },
    { path: em.path, owners: [{ kind: 'session', id: 'em', role: 'em', ended: true, last_activity_at: null }] },
  ]);
  const held = addLane(world, 'held');
  const holders = noHolders();
  holders.isHeld = (p) => p === held.path;

  const result = await run(runOpts(world, { mode: 'apply', holders, ownershipFile: world.ownershipFile }));
  const map = byPath(result);

  for (const [name, [lane, reason]] of Object.entries(cases)) {
    const item = map.get(lane.path);
    assert.notEqual(item.verdict, 'remove', `${name} is kept`);
    assert.ok(item.reasons.includes(reason), `${name}: expected ${reason}, got ${item.reasons.join(',')}`);
    assert.equal(fs.existsSync(lane.path), true, `${name} still on disk`);
  }
  assert.deepEqual(map.get(live.path).reasons, ['owner-live']);
  assert.deepEqual(map.get(em.path).reasons, ['owner-em']);
  assert.deepEqual(map.get(held.path).reasons, ['held']);
  assert.equal(result.totals.removedCount, 0);
});

test('a git status failure is status-failed, never "clean"', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'statusfail');
  const { defaultInvoke } = require('../tools/disk-reaper/lib/git');
  const invoke = (file, args, options) => {
    if (args.includes('status')) {
      const error = new Error('fatal: unable to read index');
      error.status = 128;
      throw error;
    }
    return defaultInvoke(file, args, options);
  };
  const result = await run(runOpts(world, { invoke }));
  assert.deepEqual(byPath(result).get(lane.path).reasons, ['status-failed']);
});

// ── ──────────────────────────────────────────────────────────────────────────────

test('dirty or unmerged is reported and byte-identical after --apply', async (t) => {
  const world = makeWorld(t);
  const dirty = addLane(world, 'dirty', { dirty: true });
  const unmerged = addLane(world, 'unmerged', { merge: false });
  const beforeDirty = manifest(dirty.path);
  const beforeUnmerged = manifest(unmerged.path);

  const result = await run(runOpts(world, { mode: 'apply' }));
  const reported = new Map(result.reported.map((item) => [item.path, item.reasons]));
  assert.deepEqual(reported.get(dirty.path), ['dirty']);
  assert.deepEqual(reported.get(unmerged.path), ['unmerged']);
  assert.equal(result.totals.removedCount, 0);
  assert.equal(manifest(dirty.path), beforeDirty, 'dirty worktree unchanged');
  assert.equal(manifest(unmerged.path), beforeUnmerged, 'unmerged worktree unchanged');
});

// ── ──────────────────────────────────────────────────────────────────────────────

test('a branch merged only via a salvage/* tag is removable', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'salvaged', { merge: false, tag: 'salvage/20200101/salvaged' });
  const result = await run(runOpts(world, { mode: 'apply' }));
  assert.equal(result.totals.removedCount, 1);
  assert.equal(result.removed[0].path, lane.path);
  assert.equal(fs.existsSync(lane.path), false);
  const tags = git(world.env, world.work, ['tag', '--list', 'salvage/*']);
  assert.match(tags, /salvage\/20200101\/salvaged/, 'the tag is never deleted');
});

// ── ──────────────────────────────────────────────────────────────────────────────

test('no ref changes and no network command is spawned on any removal path', async (t) => {
  const world = makeWorld(t);
  addLane(world, 't5a');
  addLane(world, 't5b', { merge: false, tag: 'salvage/20200101/t5b' });
  const refsBefore = git(world.env, world.work, ['for-each-ref']);

  const calls = [];
  const { defaultInvoke } = require('../tools/disk-reaper/lib/git');
  const invoke = (file, args, options) => {
    calls.push([file, ...args]);
    return defaultInvoke(file, args, options);
  };
  const result = await run(runOpts(world, { mode: 'apply', invoke }));
  assert.equal(result.totals.removedCount, 2);
  assert.equal(git(world.env, world.work, ['for-each-ref']), refsBefore, 'refs are identical after removal');
  const network = calls.filter((call) => ['push', 'fetch', 'remote'].includes(call[1]));
  assert.deepEqual(network, [], `no network command spawned: ${JSON.stringify(network)}`);
});

// ── ──────────────────────────────────────────────────────────────────────────────

test('a nested registered worktree inside an ignored dir keeps the parent and reports nested', async (t) => {
  const world = makeWorld(t);
  const parent = addLane(world, 'parent');
  const inner = path.join(parent.path, '.worktrees', 'inner');
  fs.mkdirSync(path.dirname(inner), { recursive: true });
  git(world.env, world.work, ['worktree', 'add', '-q', '--detach', inner, 'HEAD']);
  ageTree(inner, OLD_MS);

  const result = await run(runOpts(world));
  const map = byPath(result);
  assert.equal(map.get(parent.path).verdict, 'report');
  assert.ok(map.get(parent.path).reasons.includes('nested'));
  assert.equal(fs.existsSync(parent.path), true, 'the nested parent is kept');
});

// ── ──────────────────────────────────────────────────────────────────────────────

test('round dirs keep the newest K, a named round, a fresh round; remove the rest', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'rounds');
  const laneDir = path.join(lane.path, '.lane');
  for (const name of ['r1', 'r2', 'r3', 'r4', 'r5']) {
    fs.mkdirSync(path.join(laneDir, name), { recursive: true });
    fs.writeFileSync(path.join(laneDir, name, 'out.txt'), name);
    ageTree(path.join(laneDir, name), OLD_MS);
  }
  fs.writeFileSync(path.join(laneDir, 'keep-rounds'), '# pin\nr2\n');
  fs.mkdirSync(path.join(laneDir, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(laneDir, 'evidence', 'proof.txt'), 'proof');
 // r3 top-level old, but a direct child is fresh (<24h).
  fs.writeFileSync(path.join(laneDir, 'r3', 'fresh.txt'), 'fresh');

  const result = await run(runOpts(world, { mode: 'apply', only: ['rounds'] }));
  const map = new Map(result.classification.rounds.map((item) => [path.basename(item.path), item]));
  assert.deepEqual(map.get('r5').reasons, ['round-kept-newest']);
  assert.deepEqual(map.get('r4').reasons, ['round-kept-newest']);
  assert.deepEqual(map.get('r2').reasons, ['round-kept-named']);
  assert.ok(map.get('r3').reasons.includes('young'));
  assert.equal(map.get('r1').verdict, 'remove');
  assert.equal(fs.existsSync(path.join(laneDir, 'r1')), false, 'r1 removed');
  assert.equal(fs.existsSync(path.join(laneDir, 'evidence', 'proof.txt')), true, '.lane/evidence untouched');
});

test('a round dir holding an unpushed branch is reported, not removed', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'unpushed');
  const laneDir = path.join(lane.path, '.lane');
 // r2 and r3 are the newest two (kept by number), so r1 falls through to the
 // unpushed-branch rule rather than being kept as round-kept-newest.
  for (const name of ['r2', 'r3']) {
    fs.mkdirSync(path.join(laneDir, name), { recursive: true });
    fs.writeFileSync(path.join(laneDir, name, 'out.txt'), name);
    ageTree(path.join(laneDir, name), OLD_MS);
  }
  const round = path.join(laneDir, 'r1');
  const nested = path.join(round, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  git(world.env, nested, ['init', '-q', '-b', 'feature']);
  git(world.env, nested, ['config', 'user.email', 'x@example.com']);
  git(world.env, nested, ['config', 'user.name', 'X']);
  fs.writeFileSync(path.join(nested, 'wip.txt'), 'wip\n');
  git(world.env, nested, ['add', '-A']);
  git(world.env, nested, ['commit', '-q', '-m', 'wip']);
  ageTree(round, OLD_MS); // older than 24 h so `young` is not the reason

  const result = await run(runOpts(world, { mode: 'apply', only: ['rounds'] }));
  const item = result.classification.rounds.find((r) => r.path === round);
  assert.equal(item.verdict, 'report');
  assert.ok(item.reasons.includes('round-unpushed'));
  assert.equal(fs.existsSync(round), true, 'the round is kept');
});

// ── ──────────────────────────────────────────────────────────────────────────────

test('scratch: an unknown old DIR is reported (never removed), an unknown old FILE is removed, young/known/held kept', async (t) => {
  const world = makeWorld(t);
  fs.mkdirSync(world.cacheDir, { recursive: true });
 // The repo's own test-cache-retention rule is "warn about unknown dirs,
 // never remove them" (tools/test-cache-retention.js#warnOrphanCacheDirs). An unknown
 // top-level DIRECTORY is therefore REPORTED with its bytes; an unknown top-level FILE
 // (an agent log such as `wpNNN-commit.log`) keeps the remove path.
  const oldDir = path.join(world.cacheDir, 'qemu'); // unknown dir -> report, kept
  const oldFile = path.join(world.cacheDir, 'wp123-commit.log'); // unknown file -> remove
  const youngFile = path.join(world.cacheDir, 'flake-check-young.txt'); // young file -> skip
  const knownDir = path.join(world.cacheDir, 'nightly');
  const heldFile = path.join(world.cacheDir, 'held-scratch.log');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'disk.qcow2'), 'vm-image\n');
  for (const file of [oldFile, youngFile, heldFile]) fs.writeFileSync(file, 'log\n');
  fs.mkdirSync(knownDir, { recursive: true });
  fs.writeFileSync(path.join(knownDir, 'f'), 'x');

  const oldStamp = new Date(Date.now() - 8 * DAY_MS);
  const youngStamp = new Date(Date.now() - 6 * DAY_MS);
  ageTree(oldDir, 8 * DAY_MS);
  ageTree(knownDir, 30 * DAY_MS);
  for (const file of [oldFile, heldFile]) fs.utimesSync(file, oldStamp, oldStamp);
  fs.utimesSync(youngFile, youngStamp, youngStamp);

  const holders = noHolders();
  holders.isHeld = (p) => p === heldFile;
  const result = await run(runOpts(world, { mode: 'apply', only: ['scratch'], holders }));
  const map = new Map(result.classification.scratch.map((item) => [item.path, item]));

 // An unknown top-level directory is reported (with its bytes) and never removed.
  assert.equal(map.get(oldDir).verdict, 'report');
  assert.deepEqual(map.get(oldDir).reasons, ['scratch-unknown-dir']);
  assert.equal(typeof map.get(oldDir).bytes, 'number', 'the report carries the dir size');
  assert.equal(fs.existsSync(oldDir), true, 'the unknown dir survives --apply');

 // An unknown top-level file older than the cap is still removed.
  assert.equal(map.get(oldFile).verdict, 'remove');
  assert.deepEqual(map.get(oldFile).reasons, []);
  assert.equal(fs.existsSync(oldFile), false, 'the old unknown file is gone');

 // A young file, a known cache entry and a held entry are all unchanged.
  assert.deepEqual(map.get(youngFile).reasons, ['scratch-young']);
  assert.deepEqual(map.get(knownDir).reasons, ['scratch-known']);
  assert.deepEqual(map.get(heldFile).reasons, ['held']);
  assert.equal(fs.existsSync(youngFile), true, 'a young scratch file is skipped');
  assert.equal(fs.existsSync(knownDir), true, 'nightly is kept');
  assert.ok(KNOWN_CACHE_ENTRIES.has('nightly'), 'nightly is a known cache entry');
});

// ── ──────────────────────────────────────────────────────────────────────────────

test('assertRemovable refuses a symlink into a permanent denied root; the target survives', async (t) => {
  const world = makeWorld(t);
  const cache = path.join(world.base, 'cache');
  fs.mkdirSync(cache, { recursive: true });

  for (const [name, target] of [
    ['memda-link', path.join(world.home, '.memda', 'keep')],
    ['memda-stage-link', path.join(world.home, 'memda-stage')],
    ['memda-file-link', path.join(world.home, '.memda-x')],
  ]) {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'valuable.txt'), 'do not delete\n');
    const link = path.join(cache, name);
    fs.symlinkSync(target, link);
    assert.throws(
      () => assertRemovable(link, 'scratch', { cacheDir: cache, home: world.home }),
      (error) => error instanceof ReaperRefusal && error.reason === 'denied-root',
      `${name} is refused as a denied root`,
    );
    assert.equal(fs.existsSync(path.join(target, 'valuable.txt')), true, `${name} target survives`);
  }

 // A normal direct child of the cache dir is allowed; a worktree outside the CTM
 // namespace is refused by the allowed-root rule.
  const ok = path.join(cache, 'plain');
  fs.mkdirSync(ok, { recursive: true });
  assert.doesNotThrow(() => assertRemovable(ok, 'scratch', { cacheDir: cache, home: world.home }));
  const outOfNamespace = path.join(world.work, '.worktrees', 'land-1');
  fs.mkdirSync(outOfNamespace, { recursive: true });
  assert.throws(
    () => assertRemovable(outOfNamespace, 'worktree', { repoRoot: world.work, home: world.home }),
    (error) => error instanceof ReaperRefusal && error.reason === 'outside-allowed-root',
  );
});

// ── ─────────────────────────────────────────────────────────────────────────────

test('dry run writes nothing and prints one line per action plus totals', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'dry');
  const lines = [];
  const result = await run(runOpts(world, { mode: 'dry', stdout: (chunk) => lines.push(chunk) }));
  assert.equal(result.mode, 'dry');
  assert.equal(fs.existsSync(world.stateDir), false, 'no state dir written');
  assert.equal(fs.existsSync(lane.path), true, 'nothing removed');
  const text = lines.join('');
  assert.match(text, /REMOVE worktree /);
  assert.match(text, /TOTALS removed=/);
  assert.match(text, /bytes=/);
});

// ── ─────────────────────────────────────────────────────────────────────────────

test('apply writes begin/done pairs; a git refusal is phase:refused and never retried', async (t) => {
  const world = makeWorld(t);
  const good = addLane(world, 'good');
  const refused = addLane(world, 'refused');

  let removeCalls = 0;
  const { defaultInvoke } = require('../tools/disk-reaper/lib/git');
  const invoke = (file, args, options) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      removeCalls += 1;
      if (args[2] === refused.path) {
        const error = new Error('fatal: cannot remove');
        error.status = 1;
        error.stderr = 'fatal: cannot remove';
        throw error;
      }
    }
    return defaultInvoke(file, args, options);
  };

  const result = await run(runOpts(world, { mode: 'apply', invoke }));
  const ledger = readLedger(world);
  assert.equal(ledger[0].type, 'run_start');
  const goodLines = ledger.filter((line) => line.type === 'removed' && line.path === good.path);
  assert.deepEqual(goodLines.map((line) => line.phase), ['begin', 'done']);
  const refusedLines = ledger.filter((line) => line.type === 'removed' && line.path === refused.path);
  assert.deepEqual(refusedLines.map((line) => line.phase), ['begin', 'refused']);
  assert.equal(removeCalls, 2, 'the refused worktree is attempted exactly once');
  assert.equal(fs.existsSync(good.path), false);
  assert.equal(fs.existsSync(refused.path), true);
  assert.deepEqual(result.reported.find((item) => item.path === refused.path).reasons, ['git-refused']);
  assert.equal(ledger.at(-1).type, 'run_end');
  assert.equal(fs.existsSync(path.join(world.stateDir, 'last-report.json')), true);
});

// ── ─────────────────────────────────────────────────────────────────────────────

test('holder scan unavailable refuses the whole --apply and removes nothing', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 't12');
  const result = await run(runOpts(world, {
    mode: 'apply',
    holders: { ok: false, pids: 5, reason: 'too-few-pids', isHeld: () => false, targets: [] },
  }));
  assert.equal(result.exitCode, 3);
  assert.equal(result.stopped, 'holders-unavailable');
  assert.equal(result.totals.removedCount, 0);
  assert.equal(fs.existsSync(lane.path), true, 'nothing removed');
});

// ── ─────────────────────────────────────────────────────────────────────────────

test('a worktree that becomes dirty between snapshot and act is kept by the re-check', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'churn');
  const result = await run(runOpts(world, {
    mode: 'apply',
    onBeforeRemove: (item) => {
      if (item.path === lane.path) fs.writeFileSync(path.join(lane.path, 'raced.txt'), 'raced\n');
    },
  }));
  assert.equal(result.totals.removedCount, 0);
  const reported = result.reported.find((item) => item.path === lane.path);
  assert.ok(reported && reported.reasons.includes('dirty'), 'act-time re-check reports dirty');
  assert.equal(fs.existsSync(lane.path), true);
});

test('a worktree that becomes held between snapshot and act is kept', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'heldrace');
  const result = await run(runOpts(world, {
    mode: 'apply',
    onBeforeRemove: (item, ctx) => {
      if (item.path === lane.path) ctx.holders.isHeld = (p) => p === lane.path;
    },
  }));
  assert.equal(result.totals.removedCount, 0);
  assert.equal(fs.existsSync(lane.path), true);
});

// ── ─────────────────────────────────────────────────────────────────────────────

test('--max-removals caps removals; an injected clock stops at the deadline', async (t) => {
  const world = makeWorld(t);
 // One merged commit, then many detached worktrees at it (cheap: no per-lane merge).
  git(world.env, world.work, ['checkout', '-q', 'main']);
  fs.mkdirSync(world.ns, { recursive: true });
  const paths = [];
  for (let i = 0; i < 50; i += 1) {
    const wt = path.join(world.ns, `bulk-${i}`);
    git(world.env, world.work, ['worktree', 'add', '-q', '--detach', wt, 'HEAD']);
    ageTree(wt, OLD_MS);
    paths.push(wt);
  }

  const capped = await run(runOpts(world, { mode: 'apply', maxRemovals: 10 }));
  assert.equal(capped.totals.removedCount, 10);
  assert.equal(capped.stopped, 'max-removals');
  assert.equal(paths.filter((p) => fs.existsSync(p)).length, 40, 'exactly 10 removed');

 // Deadline: flip the clock the instant the first removal is about to happen.
  const world2 = makeWorld(t);
  git(world2.env, world2.work, ['checkout', '-q', 'main']);
  fs.mkdirSync(world2.ns, { recursive: true });
  for (let i = 0; i < 5; i += 1) {
    const wt = path.join(world2.ns, `bulk-${i}`);
    git(world2.env, world2.work, ['worktree', 'add', '-q', '--detach', wt, 'HEAD']);
    ageTree(wt, OLD_MS);
  }
  let expired = false;
  const T = Date.now(); // a real epoch base, so the aged files still read as idle
  const now = () => (expired ? T + DEFAULTS.deadlineMs + 1 : T);
  const stopped = await run(runOpts(world2, {
    mode: 'apply',
    now,
    onBeforeRemove: () => { expired = true; },
  }));
  assert.equal(stopped.stopped, 'deadline');
  assert.equal(stopped.totals.removedCount, 1, 'stops before the next action');
});

// ── a holder that appears only after the snapshot ───────────────────────

test('a holder that appears only after the snapshot keeps the worktree (fresh act-time read)', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'freshhold');
  let calls = 0;
  const holdersFactory = () => {
    calls += 1;
    const held = calls >= 2; // the run-start snapshot is clean; the act-time reading is not
    return {
      ok: true,
      pids: 500,
      isHeld: (p) => held && p === lane.path,
      holdersFor: () => (held ? [{ pid: 4242, comm: 'tail' }] : []),
      targets: [],
    };
  };
  const result = await run(runOpts(world, { mode: 'apply', holders: undefined, holdersFactory }));

  assert.equal(calls, 2, 'the run-start snapshot plus exactly one fresh act-time reading');
  assert.equal(result.totals.removedCount, 0);
  const reported = result.reported.find((item) => item.path === lane.path);
  assert.deepEqual(reported.reasons, ['held']);
  assert.deepEqual(reported.holders, [{ pid: 4242, comm: 'tail' }], 'the holder is named in the report');
  assert.equal(fs.existsSync(lane.path), true, 'the worktree survives');
});

test('a fresh holder scan that is not ok stops the apply phase and removes nothing', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'blinded');
  let calls = 0;
  const holdersFactory = () => {
    calls += 1;
    if (calls === 1) return noHolders();
    return { ok: false, pids: 3, reason: 'too-few-pids', isHeld: () => false, holdersFor: () => [], targets: [] };
  };
  const result = await run(runOpts(world, { mode: 'apply', holders: undefined, holdersFactory }));

  assert.equal(result.exitCode, 3);
  assert.equal(result.stopped, 'holders-unavailable');
  assert.equal(result.totals.removedCount, 0);
  assert.deepEqual(result.reported.find((item) => item.path === lane.path).reasons, ['held']);
  assert.equal(fs.existsSync(lane.path), true, 'nothing removed');
});

test('the default Linux holder source reuses a reading under 5 s and rescans past it', (t) => {
  const procDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  t.after(() => fs.rmSync(procDir, { recursive: true, force: true }));
  for (let pid = 1; pid <= 25; pid += 1) fs.mkdirSync(path.join(procDir, String(pid), 'fd'), { recursive: true });

  let clock = 1_000_000;
  const source = holderSource({ platform: 'linux', procDir, now: () => clock });
  const first = source.initial();
  assert.equal(first.pids, 25);

 // A holder appears, but the reading is younger than FRESH_REUSE_MS: it is reused.
  fs.symlinkSync('/tmp/late-holder', path.join(procDir, '7', 'cwd'));
  assert.equal(source.next().isHeld('/tmp/late-holder'), false, 'a reading under 5 s old is reused');
  clock += FRESH_REUSE_MS;
  assert.equal(source.next().isHeld('/tmp/late-holder'), true, 'past 5 s the scan is fresh');
});

test('the darwin holder source takes one fresh lsof per reading (never a stale one)', () => {
  let calls = 0;
  const exec = () => {
    calls += 1;
    return `p${calls}\nctail\nn/tmp/wt-${calls}\n`;
  };
  const source = holderSource({ platform: 'darwin', exec });
  assert.equal(source.initial().isHeld('/tmp/wt-1'), true, 'the run-start reading');
  const fresh = source.next();
  assert.equal(calls, 2, 'the act-time reading is a second lsof, not the snapshot');
  assert.equal(fresh.isHeld('/tmp/wt-2'), true);
  assert.equal(fresh.isHeld('/tmp/wt-1'), false, 'a since-closed holder is not reported');
});

test('a scratch-phase fresh scan that is not ok stops the phase too', async (t) => {
  const world = makeWorld(t);
  fs.mkdirSync(world.cacheDir, { recursive: true });
 // A scratch REMOVAL candidate is an unknown top-level FILE (an unknown
 // DIRECTORY is report-only), so the phase-stop fixture is a stale agent log.
  const oldFile = path.join(world.cacheDir, 'wp999-commit.log');
  fs.writeFileSync(oldFile, 'log\n');
  const stamp = new Date(Date.now() - 8 * DAY_MS);
  fs.utimesSync(oldFile, stamp, stamp);

  let calls = 0;
  const holdersFactory = () => {
    calls += 1;
    if (calls === 1) return noHolders();
    return { ok: false, pids: 2, reason: 'too-few-pids', isHeld: () => false, holdersFor: () => [], targets: [] };
  };
  const result = await run(runOpts(world, { mode: 'apply', only: ['scratch'], holders: undefined, holdersFactory }));

  assert.equal(result.stopped, 'holders-unavailable');
  assert.equal(result.totals.removedCount, 0);
  assert.deepEqual(result.reported.find((item) => item.path === oldFile).reasons, ['held']);
  assert.equal(fs.existsSync(oldFile), true, 'nothing removed');
});

test('a file touched after the snapshot keeps the worktree as young (act-time idle re-check)', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'idlerace');
  const result = await run(runOpts(world, {
    mode: 'apply',
    onBeforeRemove: (item) => {
      if (item.path !== lane.path) return;
 // An existing tracked file: touching it changes only the mtime, so the tree stays
 // clean and `young` is the only reason the re-check can produce.
      const file = path.join(lane.path, 'idlerace.txt');
      const now = new Date();
      fs.utimesSync(file, now, now);
    },
  }));

  assert.equal(result.totals.removedCount, 0);
  assert.deepEqual(result.reported.find((item) => item.path === lane.path).reasons, ['young']);
  assert.equal(fs.existsSync(lane.path), true);
});

test('a held item names its holders in the JSON and on the dry-run line (first 5)', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'named');
  const holders = noHolders();
  holders.isHeld = (p) => p === lane.path;
  holders.holdersFor = (p) => (p === lane.path ? [{ pid: 101, comm: 'tail' }, { pid: 102, comm: 'sleep' }] : []);

  const lines = [];
  const result = await run(runOpts(world, { mode: 'dry', holders, stdout: (chunk) => lines.push(chunk) }));
  const item = result.classification.worktrees.find((entry) => entry.path === lane.path);
  assert.equal(item.verdict, 'skip', 'held is a keep, and `held` is not an alert-worthy reason');
  assert.deepEqual(item.reasons, ['held']);
  assert.deepEqual(item.holders, [{ pid: 101, comm: 'tail' }, { pid: 102, comm: 'sleep' }]);
  assert.match(lines.join(''), /SKIP worktree .* held holders=101:tail,102:sleep/);

 // The cap lives in makeHolders: seven holders under one path report the first five.
  const many = makeHolders(Array.from({ length: 7 }, (_, i) => ({ target: `${lane.path}/f${i}`, pid: 900 + i, comm: `p${i}` })));
  assert.equal(many.holdersFor(lane.path).length, 5);
  assert.deepEqual(many.holdersFor(lane.path)[0], { pid: 900, comm: 'p0' });

 // A snapshot with no holdersFor (an older injected fixture) still reports the field.
  const bare = noHolders();
  delete bare.holdersFor;
  bare.isHeld = (p) => p === lane.path;
  const second = await run(runOpts(world, { mode: 'dry', holders: bare }));
  const secondItem = second.classification.worktrees.find((entry) => entry.path === lane.path);
  assert.deepEqual(secondItem.holders, []);
});

test('denied roots still match when HOME is reached through a symlink', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'home-link-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const realHome = path.join(base, 'real-home');
  const linkHome = path.join(base, 'link-home');
  fs.mkdirSync(path.join(realHome, '.memda'), { recursive: true });
  fs.symlinkSync(realHome, linkHome, 'dir');

 // The target realpaths to the REAL home while `home` is the symlink: without resolving
 // `home` too, no denied-root pattern would ever match and the removal would proceed.
  const denied = deniedRootMatch(path.join(realHome, '.memda', 'data'), linkHome);
  assert.ok(denied && denied.endsWith(`${path.sep}.memda*`), `expected a denied-root match, got ${denied}`);
  assert.equal(deniedRootMatch(path.join(realHome, 'projects'), linkHome), null, 'an unrelated path is not denied');

  assert.throws(
    () => removeTree(path.join(realHome, '.memda'), 'scratch', { cacheDir: realHome, home: linkHome }),
    (error) => error instanceof ReaperRefusal && error.reason === 'denied-root',
    'the guard fires end to end',
  );
  assert.equal(fs.existsSync(path.join(realHome, '.memda')), true, 'the denied dir survives');
});

test('an unreachable ownership endpoint degrades to unavailable (never dials 3456/3457)', async (t) => {
  const world = makeWorld(t);
  addLane(world, 'own');
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    const error = new Error('connect ECONNREFUSED 127.0.0.1:1');
    error.code = 'ECONNREFUSED';
    throw error;
  };
 // An unreachable port, never the CTM primary: a read-only GET to 3456/3457 is still a
 // request against the user's live workbench. Port 1 is never bound without root.
  const result = await run(runOpts(world, { mode: 'dry', ctmUrl: 'http://127.0.0.1:1', fetchImpl }));

  assert.equal(result.ownership, 'unavailable');
  assert.equal(seen.length, 1);
  assert.equal(seen[0], 'http://127.0.0.1:1/api/disk-reaper/ownership');
  assert.ok(!/:(3456|3457)\b/.test(seen.join(' ')), 'the CTM primary is never contacted');
});

// ── Holder snapshot ───────────────────────────────────────────────────

test('a Linux scan with fewer than 20 visible pids is not ok', (t) => {
  const procDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  t.after(() => fs.rmSync(procDir, { recursive: true, force: true }));
  for (const pid of ['1', '2', '3']) fs.mkdirSync(path.join(procDir, pid));
  const holders = snapshotHolders({ platform: 'linux', procDir });
  assert.equal(holders.ok, false);
  assert.equal(holders.pids, 3);
  assert.equal(holders.reason, 'too-few-pids');
});

test('a process whose cwd is an ANCESTOR of the worktree does not hold it', (t) => {
  const procDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  t.after(() => fs.rmSync(procDir, { recursive: true, force: true }));
  for (let pid = 1; pid <= 25; pid += 1) fs.mkdirSync(path.join(procDir, String(pid), 'fd'), { recursive: true });
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const lane = path.join(repoRoot, '.claude', 'worktrees', 'lane-a');
  fs.mkdirSync(lane, { recursive: true });

 // A shell sitting in the repo root, a daemon in /home, and a process with an open fd on
 // the repo root. None of them is *inside* the worktree, so none of them holds it.
  fs.symlinkSync(repoRoot, path.join(procDir, '1', 'cwd'));
  fs.symlinkSync('/home', path.join(procDir, '2', 'cwd'));
  fs.symlinkSync(repoRoot, path.join(procDir, '3', 'fd', '9'));

  const holders = snapshotHolders({ platform: 'linux', procDir });
  assert.equal(holders.ok, true);
  assert.equal(holders.isHeld(lane), false, 'an ancestor cwd does not hold the worktree');
  assert.deepEqual(holders.holdersFor(lane), [], 'and no holder is named for it');

 // A process actually inside it still holds it -- and is named.
  fs.symlinkSync(path.join(lane, 'file.txt'), path.join(procDir, '4', 'fd', '7'));
  const after = snapshotHolders({ platform: 'linux', procDir });
  assert.equal(after.isHeld(lane), true, 'an open fd inside the worktree holds it');
  assert.deepEqual(after.holdersFor(lane), [{ pid: 4, comm: null }]);
});

test('a HOME- or repo-root-cwd holder no longer keeps a worktree (the fix, end to end)', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'ancestor');
 // A live process table usually has both: a shell whose cwd is $HOME and a process
 // in the repo root. Before the fix, either one marked EVERY worktree under it held.
  const holders = {
    ok: true,
    pids: 500,
    ...makeHolders([
      { target: world.home, pid: 11, comm: 'bash' },
      { target: world.work, pid: 12, comm: 'codex' },
    ]),
  };
  const result = await run(runOpts(world, { mode: 'apply', holders }));

  assert.equal(result.totals.removedCount, 1, 'neither an ancestor cwd nor an ancestor fd holds the lane');
  assert.equal(fs.existsSync(lane.path), false, 'the lane is actually removed');
  assert.equal(result.reported.length, 0, 'nothing is kept as held');
});

test('the dry-run line labels a skip-verdict item SKIP, matching the verdict names', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'skipped');
  const holders = noHolders();
  holders.isHeld = (p) => p === lane.path;
  const lines = [];
  await run(runOpts(world, { mode: 'dry', holders, stdout: (chunk) => lines.push(chunk) }));
  const text = lines.join('');
  assert.match(text, /^SKIP worktree /m, 'a held (skip) item is labelled SKIP');
  assert.doesNotMatch(text, /KEEP worktree /, 'KEEP is no longer printed for a skip verdict');
});

test('a Linux scan at or above 20 pids is ok and detects a holder', (t) => {
  const procDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  t.after(() => fs.rmSync(procDir, { recursive: true, force: true }));
  for (let pid = 1; pid <= 25; pid += 1) {
    const dir = path.join(procDir, String(pid));
    fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
  }
  fs.symlinkSync('/tmp/held-worktree', path.join(procDir, '7', 'cwd'));
  fs.symlinkSync('/tmp/held-worktree/sub/file.txt', path.join(procDir, '8', 'fd', '3'));
  const holders = snapshotHolders({ platform: 'linux', procDir });
  assert.equal(holders.ok, true);
  assert.equal(holders.pids, 25);
 // A target equals the path, or starts with `path + '/'`.
  assert.equal(holders.isHeld('/tmp/held-worktree'), true, 'a cwd equal to the path holds it');
  assert.equal(holders.isHeld('/tmp/held-worktree/sub'), true, 'an open fd inside the path holds it');
  assert.equal(holders.isHeld('/tmp/other'), false);
  assert.equal(holders.isHeld('/tmp'), true, 'a holder inside a path does hold that path');
});

test('darwin uses a single lsof and parses its field output', () => {
  const calls = [];
  const exec = (file, args, options) => {
    calls.push({ file, args, options });
    return 'p100\nctail\nn/tmp/wt-a\np200\ncnode\nn/tmp/wt-b\nfcwd\nn/tmp/wt-b/file.txt\n';
  };
  const holders = snapshotHolders({ platform: 'darwin', exec });
  assert.equal(calls.length, 1, 'lsof runs once');
  assert.deepEqual(calls[0].args, ['-nP', '-F', 'pcn']);
  assert.equal(holders.ok, true);
  assert.equal(holders.isHeld('/tmp/wt-a'), true);
  assert.equal(holders.isHeld('/tmp/wt-b/file.txt'), true);
  assert.equal(holders.isHeld('/tmp/nope'), false);
  assert.deepEqual(holders.holdersFor('/tmp/wt-b'), [{ pid: 200, comm: 'node' }], "lsof's c field names the holder");
});

test('darwin lsof failure fails closed', () => {
  const exec = () => { const error = new Error('lsof: command not found'); error.code = 'ENOENT'; throw error; };
  const holders = snapshotHolders({ platform: 'darwin', exec });
  assert.equal(holders.ok, false);
  assert.equal(holders.isHeld('/tmp/anything'), false);
});

// ── enforcement: one delete primitive ─────────────────────────────────────────────

test('the only delete primitive lives in lib/remove.js', () => {
  const dir = path.dirname(path.dirname(require.resolve('../tools/disk-reaper/lib/remove')));
  const sources = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) sources.push(full);
    }
  };
  walk(dir);
  assert.ok(sources.length > 0, 'found reaper sources');
  const offenders = [];
  for (const file of sources) {
    if (path.basename(file) === 'remove.js') continue;
    const source = fs.readFileSync(file, 'utf8');
    for (const needle of ['fs.rm', 'rmSync', "'--force'", '"-D"']) {
      if (source.includes(needle)) offenders.push(`${file}: ${needle}`);
    }
  }
  assert.deepEqual(offenders, [], 'no delete primitive outside remove.js');
});

// ── CLI surface ──────────────────────────────────────────────────────────────────────

test('parseArgs parses the CLI flags and rejects an unknown flag', () => {
  const opts = parseArgs([
    '--apply', '--json', '--repo', '/tmp/r', '--idle-hours', '1', '--keep-rounds=3',
    '--scratch-days', '2', '--protect', 'x-*', '--only', 'worktrees', '--only', 'rounds',
    '--deadline-ms', '5', '--max-removals', '7',
  ]);
  assert.equal(opts.mode, 'apply');
  assert.equal(opts.json, true);
  assert.deepEqual(opts.repos, ['/tmp/r']);
  assert.equal(opts.idleHours, 1);
  assert.equal(opts.keepRounds, 3);
  assert.equal(opts.scratchDays, 2);
  assert.deepEqual(opts.protectGlobs, ['x-*']);
  assert.deepEqual(opts.only, ['worktrees', 'rounds']);
  assert.equal(opts.deadlineMs, 5);
  assert.equal(opts.maxRemovals, 7);
  assert.throws(() => parseArgs(['--nope']), /unknown flag/);
  assert.throws(() => parseArgs(['--only', 'bogus']), /--only/);
});

test('main returns 2 on a usage error and 0 with --help', async () => {
  assert.equal(await cliMain(['--nope']), 2);
  assert.equal(await cliMain(['--help']), 0);
  assert.equal(defaultStateDir('/home/x', { XDG_STATE_HOME: '/home/x/.local/state' }), path.join('/home/x/.local/state', 'ctm-memda', 'disk-reaper'));
});

// ── --salvage ────────────────────────────────────────────────

const salvageLib = require('../tools/disk-reaper/lib/salvage');

/** The repo's refs as a Map<refname, objectname> (for the only-additions check). */
function refsMap(env, repo) {
  const map = new Map();
  for (const line of git(env, repo, ['for-each-ref', '--format=%(refname) %(objectname)']).split('\n')) {
    if (!line) continue;
    const [name, oid] = line.split(' ');
    map.set(name, oid);
  }
  return map;
}

/** Write an (usually ignored) file at `rel` under `wt`. */
function addIgnored(wt, rel, content) {
  const file = path.join(wt, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('a dirty fixture worktree is tagged, its ignored files copied, then removed', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'salv', { dirty: true, untracked: true });
  addIgnored(lane.path, '.lane/notes.txt', 'ignored-note\n');
  ageTree(lane.path, OLD_MS);

  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env }));
  const stamp = salvageLib.salvageDateStamp(Date.now());
  const tag = `salvage/${stamp}/salv`;

  assert.equal(result.totals.removedCount, 1, 'the dirty worktree is salvaged, not left reported');
  assert.equal(fs.existsSync(lane.path), false, 'the worktree is removed');
  assert.equal(result.reported.some((item) => item.path === lane.path), false, 'no longer reported');

 // The tag's tree IS the WIP content: the tracked edit and the previously-untracked file.
  assert.ok(git(world.env, world.work, ['show', `${tag}:salv.txt`]).includes('dirty'), 'the tracked edit is in the tag tree');
  assert.match(git(world.env, world.work, ['show', `${tag}:untracked.tmp`]), /^x/);
 // The branch (the durable record) survives; the ignored non-DROP file was copied out first.
  assert.match(git(world.env, world.work, ['branch', '--list', lane.branch]), new RegExp(lane.branch));
  assert.equal(fs.readFileSync(path.join(world.stateDir, 'salvage', 'salv', '.lane', 'notes.txt'), 'utf8'), 'ignored-note\n');

  const ledger = readLedger(world);
  const phases = ledger.filter((line) => line.type === 'salvage' && line.path === lane.path).map((line) => line.phase);
  for (const phase of ['salvage-begin', 'salvage-commit', 'salvage-tag', 'salvage-copy', 'salvage-verify']) {
    assert.ok(phases.includes(phase), `ledger records ${phase}`);
  }
  assert.deepEqual(
    ledger.filter((line) => line.type === 'removed' && line.path === lane.path).map((line) => line.phase),
    ['begin', 'done'],
  );
});

test('a SECRETISH, a DBISH or a >50 MB file is refused (reported), never salvaged', async (t) => {
  const world = makeWorld(t);
  const secret = addLane(world, 'secret');
  addIgnored(secret.path, '.env', 'SECRET=1\n');
  const db = addLane(world, 'db');
  addIgnored(db.path, 'state.sqlite', 'x');
  const big = addLane(world, 'big');
  const fd = fs.openSync(path.join(big.path, 'big.bin'), 'w');
  fs.ftruncateSync(fd, 51 * 1024 * 1024);
  fs.closeSync(fd);
  for (const lane of [secret, db, big]) ageTree(lane.path, OLD_MS);

  const refsBefore = refsMap(world.env, world.work);
  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env }));
  assert.equal(result.totals.removedCount, 0, 'none is salvaged');
  for (const lane of [secret, db, big]) {
    assert.equal(fs.existsSync(lane.path), true, `${path.basename(lane.path)} survives`);
    const reported = result.reported.find((item) => item.path === lane.path);
    assert.ok(reported && reported.reasons.some((r) => r.startsWith('salvage-refused:')), `${path.basename(lane.path)}: salvage-refused`);
  }
  assert.deepEqual(refsMap(world.env, world.work), refsBefore, 'a refusal creates no ref');
});

test('a protected-glob worktree (memda-pack-x) is skipped, never salvaged, even with --salvage --apply', async (t) => {
  const world = makeWorld(t);
 // DEFAULT_PROTECT_GLOBS carries 'memda-*', '*-pack*' and '*pack-*', so this basename is a
 // protected glob. Protected items have verdict `skip`, never `report`, so --salvage must not
 // see them at all -- the dropped never-touch lane list is covered here instead.
  const lane = addLane(world, 'memda-pack-x', { dirty: true });
  const refsBefore = refsMap(world.env, world.work);

  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env }));

  const item = byPath(result).get(lane.path);
  assert.equal(item.verdict, 'skip', 'a protected glob is skip, never report');
  assert.deepEqual(item.reasons, ['protected-glob']);
  assert.equal(result.totals.removedCount, 0, 'never salvaged');
  assert.equal(result.reported.some((entry) => entry.path === lane.path), false, 'not even reported');
  assert.equal(fs.existsSync(lane.path), true, 'the protected worktree survives');
  assert.equal(readLedger(world).some((line) => line.type === 'salvage'), false, 'no salvage step ran');
  assert.deepEqual(refsMap(world.env, world.work), refsBefore, 'no ref created');
});

test('the dropped never-touch lane list no longer blocks a dirty idle lane', async (t) => {
  const world = makeWorld(t);
 // 'oss-review' was on the former never-touch lane list; with that list dropped, an unowned +
 // idle + dirty lane is now evaluated on merit (the ownership/holder/idle rules are the real
 // protection).
  const lane = addLane(world, 'oss-review', { dirty: true });

  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env }));

  assert.equal(result.totals.removedCount, 1, 'a formerly-never lane is salvaged on merit');
  assert.equal(fs.existsSync(lane.path), false);
  const stamp = salvageLib.salvageDateStamp(Date.now());
  assert.ok(refsMap(world.env, world.work).has(`refs/tags/salvage/${stamp}/oss-review`), 'it is tagged, not deleted');
});

test('a memda-redo-pack lane (the dropped never-touch lane shape) is protected-glob, not salvaged', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'memda-redo-pack', { dirty: true });
  const refsBefore = refsMap(world.env, world.work);

  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env }));

  const item = byPath(result).get(lane.path);
  assert.equal(item.verdict, 'skip');
  assert.deepEqual(item.reasons, ['protected-glob']);
  assert.equal(result.totals.removedCount, 0);
  assert.equal(fs.existsSync(lane.path), true);
  assert.deepEqual(refsMap(world.env, world.work), refsBefore, 'no ref created');
});

test('a detached HEAD gets a salvage/<name> branch before the commit', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'det', { detach: true });
  fs.appendFileSync(path.join(lane.path, 'seed.txt'), 'detdirty\n');
  ageTree(lane.path, OLD_MS);

  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env }));
  assert.equal(result.totals.removedCount, 1);
  assert.equal(fs.existsSync(lane.path), false);
  const branchTip = git(world.env, world.work, ['rev-parse', '--verify', '-q', 'refs/heads/salvage/det']).trim();
  assert.ok(branchTip.length > 0, 'the salvage/det branch exists');
  const stamp = salvageLib.salvageDateStamp(Date.now());
  assert.equal(
    git(world.env, world.work, ['rev-parse', `refs/tags/salvage/${stamp}/det^{commit}`]).trim(),
    branchTip,
    'the tag is at the branch tip',
  );
  assert.match(git(world.env, world.work, ['show', `salvage/${stamp}/det:seed.txt`]), /detdirty/);
});

test('a verify mismatch aborts with no removal', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'verifyfail', { dirty: true });
  ageTree(lane.path, OLD_MS);
  const result = await run(runOpts(world, {
    mode: 'apply',
    salvage: true,
    gitEnv: world.env,
    salvageVerify: () => ({ ok: false, reason: 'injected' }),
  }));

  assert.equal(result.totals.removedCount, 0);
  assert.equal(fs.existsSync(lane.path), true, 'the worktree is not removed');
  const reported = result.reported.find((item) => item.path === lane.path);
  assert.deepEqual(reported.reasons, ['salvage-refused:verify-failed:injected']);
  const stamp = salvageLib.salvageDateStamp(Date.now());
  assert.ok(refsMap(world.env, world.work).has(`refs/tags/salvage/${stamp}/verifyfail`), 'the tag was written before the aborted verify');
});

test('no ref is deleted and nothing is pushed on the salvage path (additions only)', async (t) => {
  const world = makeWorld(t);
 // A clean-but-unmerged worktree needs no WIP commit, so the only ref change is the new
 // tag -- the literal "additions only" case.
  addLane(world, 'e2', { merge: false });
  const before = refsMap(world.env, world.work);

  const calls = [];
  const { defaultInvoke } = require('../tools/disk-reaper/lib/git');
  const invoke = (file, args, options) => { calls.push([file, ...args]); return defaultInvoke(file, args, options); };
  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env, invoke }));

  assert.equal(result.totals.removedCount, 1);
  const after = refsMap(world.env, world.work);
  for (const [name, oid] of before) assert.equal(after.get(name), oid, `ref preserved: ${name}`);
  const added = [...after.keys()].filter((name) => !before.has(name));
  assert.ok(added.length > 0 && added.every((name) => name.startsWith('refs/tags/salvage/')), `only the salvage tag is added: ${added}`);
  const network = calls.filter((call) => call.includes('push') || call.includes('fetch') || call.includes('remote'));
  assert.deepEqual(network, [], `no network command spawned: ${JSON.stringify(network)}`);
});

test('a dirty worktree salvages onto its checked-out branch by fast-forward (no ref deleted)', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'ff', { dirty: true });
  const before = refsMap(world.env, world.work);
  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env }));

  assert.equal(result.totals.removedCount, 1);
  const after = refsMap(world.env, world.work);
 // No ref name disappears (the WIP commit advances the checked-out lane branch, which is
 // the durable record -- the tag is the only new name).
  for (const name of before.keys()) assert.ok(after.has(name), `ref name preserved: ${name}`);
  assert.equal(git(world.env, world.work, ['merge-base', '--is-ancestor', before.get(`refs/heads/${lane.branch}`), after.get(`refs/heads/${lane.branch}`)]).trim(), '', 'the branch fast-forwards, never rewinds');
});

test('a clean-but-unmerged worktree is salvaged by tagging HEAD (no WIP commit)', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'unmerged', { merge: false });
  const head = git(world.env, lane.path, ['rev-parse', 'HEAD']).trim();
  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env }));

  assert.equal(result.totals.removedCount, 1);
  assert.equal(fs.existsSync(lane.path), false);
  const stamp = salvageLib.salvageDateStamp(Date.now());
  assert.equal(git(world.env, world.work, ['rev-parse', `refs/tags/salvage/${stamp}/unmerged^{commit}`]).trim(), head, 'the tag is at the unmerged HEAD');
  assert.equal(readLedger(world).some((line) => line.type === 'salvage' && line.phase === 'salvage-commit'), false, 'nothing to commit');
});

test('--salvage without --apply prints SALVAGE lines and touches nothing', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'drysal', { dirty: true });
  const refsBefore = refsMap(world.env, world.work);
  const lines = [];
  const result = await run(runOpts(world, { mode: 'dry', salvage: true, gitEnv: world.env, stdout: (chunk) => lines.push(chunk) }));

  assert.equal(result.salvage, true);
  assert.match(lines.join(''), /SALVAGE worktree /);
  assert.equal(fs.existsSync(lane.path), true, 'nothing is removed');
  assert.equal(fs.existsSync(world.stateDir), false, 'no state dir written');
  assert.deepEqual(refsMap(world.env, world.work), refsBefore, 'no ref created');
});

test('an act-time-young dirty worktree is kept (never salvaged while young)', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'youngdirty', { dirty: true });
  const now = new Date();
  fs.utimesSync(path.join(lane.path, 'youngdirty.txt'), now, now); // touched just now -> young
  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env }));

  assert.equal(result.totals.removedCount, 0);
  assert.equal(fs.existsSync(lane.path), true);
  assert.deepEqual(result.reported.find((item) => item.path === lane.path).reasons, ['young']);
});

test('a held dirty worktree is kept (the act-time holder re-check still applies)', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'helddirty', { dirty: true });
  const holders = noHolders();
  holders.isHeld = (p) => p === lane.path;
  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env, holders }));

  assert.equal(result.totals.removedCount, 0);
  assert.equal(fs.existsSync(lane.path), true);
  assert.ok(result.reported.find((item) => item.path === lane.path).reasons.includes('held'));
});

test('a git commit failure refuses the salvage and keeps the worktree (failure path)', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'commitfail', { dirty: true });
  const refsBefore = refsMap(world.env, world.work);
  const { defaultInvoke } = require('../tools/disk-reaper/lib/git');
  const invoke = (file, args, options) => {
    if (args.includes('commit')) { const error = new Error('commit refused'); error.status = 1; throw error; }
    return defaultInvoke(file, args, options);
  };
  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env, invoke }));

  assert.equal(result.totals.removedCount, 0);
  assert.equal(fs.existsSync(lane.path), true, 'the worktree survives a failed commit');
  const reasons = result.reported.find((item) => item.path === lane.path).reasons;
  assert.ok(reasons.some((r) => r.startsWith('salvage-refused:commit-failed')), `got ${reasons.join(',')}`);
  assert.deepEqual(refsMap(world.env, world.work), refsBefore, 'no ref created on a failed commit');
});

test('ignored files under a DROP_DIRS subtree are not copied out', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'drop', { dirty: true });
  addIgnored(lane.path, '.lane/keep.txt', 'keep\n');
  addIgnored(lane.path, '.lane/.cache/dropped.txt', 'drop\n');
  ageTree(lane.path, OLD_MS);
  const result = await run(runOpts(world, { mode: 'apply', salvage: true, gitEnv: world.env }));

  assert.equal(result.totals.removedCount, 1);
  const dest = path.join(world.stateDir, 'salvage', 'drop', '.lane');
  assert.equal(fs.existsSync(path.join(dest, 'keep.txt')), true, 'the valuable ignored file is copied');
  assert.equal(fs.existsSync(path.join(dest, '.cache')), false, 'the DROP_DIRS subtree is skipped');
});

test('without --salvage a dirty worktree stays report-only (no tag, no commit)', async (t) => {
  const world = makeWorld(t);
  const lane = addLane(world, 'nosal', { dirty: true });
  const refsBefore = refsMap(world.env, world.work);
  const before = manifest(lane.path);
  const result = await run(runOpts(world, { mode: 'apply', gitEnv: world.env }));

  assert.equal(result.salvage, false);
  assert.equal(result.totals.removedCount, 0);
  assert.equal(fs.existsSync(lane.path), true);
  assert.equal(manifest(lane.path), before, 'the worktree is byte-identical');
  assert.deepEqual(refsMap(world.env, world.work), refsBefore, 'no ref created');
});

test('isSalvageCandidate accepts only dirty/unmerged; parseStatusZ handles renames', () => {
  assert.equal(salvageLib.isSalvageCandidate(['dirty']), true);
  assert.equal(salvageLib.isSalvageCandidate(['unmerged']), true);
  assert.equal(salvageLib.isSalvageCandidate(['dirty', 'unmerged']), true);
  assert.equal(salvageLib.isSalvageCandidate(['held']), false);
  assert.equal(salvageLib.isSalvageCandidate(['dirty', 'held']), false);
  assert.equal(salvageLib.isSalvageCandidate(['op-in-progress', 'dirty']), false);
  assert.equal(salvageLib.isSalvageCandidate([]), false);
  assert.equal(salvageLib.isSalvageCandidate(undefined), false);

  const entries = salvageLib.parseStatusZ('R  new.txt\0old.txt\0?? untracked.txt\0 M mod.txt\0');
  assert.deepEqual(entries.map((entry) => entry.file), ['new.txt', 'untracked.txt', 'mod.txt']);
  assert.deepEqual(entries.map((entry) => entry.code), ['R ', '??', ' M']);
});
