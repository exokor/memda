'use strict';

// Tests for the per-worker TMPDIR
// primitive in lib/worker-tmp-root.js.
//
// The real `/tmp/ctmworkers<uid>` parent and the real host TMPDIR are NEVER touched here: every
// case runs under a private `fs.mkdtempSync(path.join(os.tmpdir(), 'wtr-'))` sandbox removed in
// `t.after`, and the parent handed to the module is a fresh child of that sandbox. One
// case that spawns a shell -- it spawns it with the overlay this module RETURNS, so the blast radius
// of a `rm -rf "$TMPDIR"` is the sandbox, which is the point of the test.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const {
  WORKER_TMP_NAME_RE,
  LINUX_PIN_CLAUDE_TMPDIR,
  workerTmpParent,
  workerTmpRootName,
  workerTmpRootPath,
  workerTmpEnv,
  ensureWorkerTmpRoot,
  releaseWorkerTmpRoot,
  sweepWorkerTmpRoots,
  maybeSweepWorkerTmpRoots,
  drainWorkerTmpRemovals,
} = require('../lib/worker-tmp-root');

const SESSION_ID = '5e5595e3-5e55-44d9-8e0d-8ad969d7fc99';
// `W` + the first 12 hex digits of SESSION_ID, derived so the two can never drift.
const SESSION_NAME = `W${SESSION_ID.replace(/-/g, '').slice(0, 12).toLowerCase()}`;

// A private, self-cleaning sandbox. H-7's sanctioned shape: derived from os.tmpdir()/mkdtempSync,
// never a relative literal, never process.cwd().
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The worker parent for a case: a child of the sandbox that ensureRunTmpParent creates at 0700.
function privateParent(t) {
  return path.join(sandbox(t), 'parent');
}

// A deterministic, regex-valid session id per n, so a case can mint as many workers as it needs.
function uuidFor(n) {
  return `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
}

function mode(file) {
  return fs.lstatSync(file).mode & 0o7777;
}

// A directory at EXACTLY 0700 (mkdirSync's mode is umask-dimmed), for the cases that must build the
// worker parent by hand instead of letting ensureRunTmpParent create it.
function mkdirPrivate(dir) {
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

// ---------------------------------------------------------------------------
// the name is derived from the session id, and only from a UUID.
// ---------------------------------------------------------------------------

test('workerTmpRootName derives W<12 hex> and refuses anything but a UUID', () => {
  assert.equal(workerTmpRootName(SESSION_ID), SESSION_NAME);
  assert.equal(workerTmpRootName(SESSION_ID.toUpperCase()), SESSION_NAME);
  assert.ok(WORKER_TMP_NAME_RE.test(SESSION_NAME));
  for (const bad of ['abc', '', undefined, null, 42, `${SESSION_ID}-extra`, SESSION_ID.replace(/-/g, '')]) {
    assert.throws(() => workerTmpRootName(bad), TypeError, `expected TypeError for ${String(bad)}`);
  }
});

test('workerTmpParent spells /tmp/ctmworkers<uid>/I<8 hex> and says nouser without a uid', () => {
  assert.equal(workerTmpParent({ uid: 501, dataDir: '/x/data' }), '/tmp/ctmworkers501/I2b86eb16');
  assert.equal(workerTmpParent({ uid: null, dataDir: '/x/data' }), '/tmp/ctmworkersnouser/I2b86eb16');
  assert.match(workerTmpParent(), /^\/tmp\/ctmworkers(?:\d+|nouser)\/I[0-9a-f]{8}$/);
  assert.equal(workerTmpRootPath(SESSION_ID, { parent: '/x' }), path.join('/x', SESSION_NAME));
});

// ---------------------------------------------------------------------------
// the parent is per INSTANCE: `I` + the first 8 hex of sha256(dataDir).
// ---------------------------------------------------------------------------

test('workerTmpParent appends I<first 8 hex of sha256(dataDir)>, stably', () => {
  const digest = crypto.createHash('sha256').update('/x/data').digest('hex').slice(0, 8);
  assert.equal(digest, '2b86eb16', 'the derivation is pinned, not just self-consistent');
  assert.equal(workerTmpParent({ uid: 501, dataDir: '/x/data' }), `/tmp/ctmworkers501/I${digest}`);
  assert.equal(workerTmpParent({ uid: 501, dataDir: '/x/data' }), `/tmp/ctmworkers501/I${digest}`, 'stable across calls');
  assert.equal(workerTmpParent({ uid: null, dataDir: '/x/data' }), `/tmp/ctmworkersnouser/I${digest}`);
  assert.equal(workerTmpParent({ uid: 501, dataDir: '/x/data', base: '/private/zz' }), `/private/zz/ctmworkers501/I${digest}`);
  assert.notEqual(workerTmpParent({ uid: 501, dataDir: '/x/data' }), workerTmpParent({ uid: 501, dataDir: '/y/data' }), 'different data dirs are different instances');
});

// ---------------------------------------------------------------------------
// the regression: one instance's boot sweep cannot reach another instance's
// live worker root. Two CTM processes on one box share the uid and the base, and differ only by the
// data dir they resolve.
// ---------------------------------------------------------------------------

test('instance B\'s sweep leaves instance A\'s live worker root alone; A\'s own sweep removes it', (t) => {
  const base = sandbox(t);
  const uid = 501;
  const parentA = workerTmpParent({ uid, dataDir: '/data/A', base });
  const parentB = workerTmpParent({ uid, dataDir: '/data/B', base });
  // The very first assertion is what the unmodified module fails: it ignores dataDir AND base and
  // returns the shared `/tmp/ctmworkers501`, so nothing below ever runs against the real /tmp.
  assert.ok(parentA.startsWith(`${base}/`), `the injected base is honored, got ${parentA}`);
  assert.notEqual(parentA, parentB, 'two data dirs are two instances');

  // A has one worker (X). B has one of its own (Y) and NOTHING of A's -- exactly the position of a
  // render-lifecycle test server that owns no worker of the primary's.
  const otherId = uuidFor(9);
  const rootX = workerTmpRootPath(SESSION_ID, { parent: parentA });
  const rootY = workerTmpRootPath(otherId, { parent: parentB });
  ensureWorkerTmpRoot(rootX);
  ensureWorkerTmpRoot(rootY);

  // B's boot sweep really reads a directory, and really removes B's own dead root...
  assert.deepEqual(
    sweepWorkerTmpRoots({ isLiveWorker: () => false, parent: parentB }),
    { scanned: 1, removed: 1, kept: 0, trashReclaimed: 0 },
  );
  assert.equal(fs.existsSync(rootY), false, "B sweeps B's own root");
  // ... and A's live worker X is still there: the whole fix.
  assert.ok(fs.existsSync(rootX), "another instance's sweep never reaches this instance's root");

  // ... and the same sweep run by A, with X not live, still removes it: the test is not vacuous.
  assert.deepEqual(
    sweepWorkerTmpRoots({ isLiveWorker: () => false, parent: parentA }),
    { scanned: 1, removed: 1, kept: 0, trashReclaimed: 0 },
  );
  assert.equal(fs.existsSync(rootX), false);
});

// ---------------------------------------------------------------------------
// ensureWorkerTmpRoot creates a 0700 root, and refuses every unsafe shape.
// ---------------------------------------------------------------------------

test('ensureWorkerTmpRoot creates a 0700 root, returns its realpath, and is idempotent', (t) => {
  const parent = privateParent(t);
  const root = workerTmpRootPath(SESSION_ID, { parent });
  const first = ensureWorkerTmpRoot(root);
  assert.equal(first, fs.realpathSync(root));
  assert.ok(fs.lstatSync(root).isDirectory());
  assert.equal(mode(root), 0o700);
  assert.equal(mode(parent), 0o700);

  // Second call: adopts what the first made, same answer, mode still exactly 0700.
  const second = ensureWorkerTmpRoot(root);
  assert.equal(second, first);
  assert.equal(mode(root), 0o700);

  // A root someone widened is narrowed back -- the module owns this mode.
  fs.chmodSync(root, 0o755);
  assert.equal(mode(root), 0o755);
  assert.equal(ensureWorkerTmpRoot(root), first);
  assert.equal(mode(root), 0o700);
});

test('a symlinked root is refused with WORKER_TMP_UNSAFE and its target survives', (t) => {
  const parent = privateParent(t);
  const root = workerTmpRootPath(SESSION_ID, { parent });
  mkdirPrivate(parent);
  const target = path.join(parent, 'target-dir');
  mkdirPrivate(target);
  fs.writeFileSync(path.join(target, 'kept.txt'), 'kept');
  fs.symlinkSync(target, root, 'dir');

  assert.throws(() => ensureWorkerTmpRoot(root), (error) => error.code === 'WORKER_TMP_UNSAFE');
  assert.ok(fs.existsSync(path.join(target, 'kept.txt')), 'the symlink target is never followed');
});

test('a 0755 parent is refused with RUN_TMP_PARENT_UNSAFE', (t) => {
  const parent = path.join(sandbox(t), 'loose');
  fs.mkdirSync(parent, { mode: 0o755 });
  fs.chmodSync(parent, 0o755);
  assert.equal(mode(parent), 0o755);
  assert.throws(
    () => ensureWorkerTmpRoot(workerTmpRootPath(SESSION_ID, { parent })),
    (error) => error.code === 'RUN_TMP_PARENT_UNSAFE',
  );
  assert.equal(fs.existsSync(path.join(parent, SESSION_NAME)), false, 'nothing is created in a refused parent');
});

test('a basename that is not W<12 hex> is refused with WORKER_TMP_UNSAFE', (t) => {
  const parent = privateParent(t);
  for (const name of ['keep.txt', 'Wabc', 'Nabc123', `${SESSION_NAME}0`, SESSION_NAME.toLowerCase()]) {
    assert.throws(
      () => ensureWorkerTmpRoot(path.join(parent, name)),
      (error) => error.code === 'WORKER_TMP_UNSAFE',
      `expected WORKER_TMP_UNSAFE for ${name}`,
    );
    assert.equal(fs.existsSync(path.join(parent, name)), false);
  }
});

// ---------------------------------------------------------------------------
// the parent contract applies to BOTH levels: the per-user dir `/tmp/ctmworkers<uid>` and
// the per-instance dir `I<8 hex>` under it. Mirrors the single-level cases above, one level down.
// ---------------------------------------------------------------------------

test('a symlinked or too-loose dir is refused at the per-user level AND at the per-instance level', (t) => {
  const base = sandbox(t);
  const uid = 501;
  const instanceName = `I${crypto.createHash('sha256').update('/x/data').digest('hex').slice(0, 8)}`;
  const userDir = path.join(base, `ctmworkers${uid}`);
  const instanceDir = path.join(userDir, instanceName);
  const root = path.join(instanceDir, SESSION_NAME);

  // 1. a symlinked PER-USER dir is refused, and its target is never entered.
  const userTarget = path.join(base, 'user-target');
  mkdirPrivate(userTarget);
  fs.writeFileSync(path.join(userTarget, 'kept.txt'), 'kept');
  fs.symlinkSync(userTarget, userDir, 'dir');
  assert.throws(() => ensureWorkerTmpRoot(root), (error) => error.code === 'RUN_TMP_PARENT_UNSAFE');
  assert.ok(fs.existsSync(path.join(userTarget, 'kept.txt')), 'the per-user symlink target is never followed');
  assert.equal(fs.existsSync(path.join(userTarget, instanceName)), false, 'nothing is created through the per-user link');
  fs.unlinkSync(userDir);

  // 2. a PER-USER dir that is not exactly 0700 is refused, and no instance dir is made under it.
  fs.mkdirSync(userDir, { mode: 0o755 });
  fs.chmodSync(userDir, 0o755);
  assert.throws(() => ensureWorkerTmpRoot(root), (error) => error.code === 'RUN_TMP_PARENT_UNSAFE');
  assert.equal(fs.existsSync(instanceDir), false, 'a refused per-user dir never gets an instance dir');
  fs.rmSync(userDir, { recursive: true, force: true });

  // 3. a symlinked PER-INSTANCE dir is refused (the per-user level is sound).
  fs.mkdirSync(userDir, { mode: 0o700 });
  fs.chmodSync(userDir, 0o700);
  const instanceTarget = path.join(base, 'instance-target');
  mkdirPrivate(instanceTarget);
  fs.writeFileSync(path.join(instanceTarget, 'kept.txt'), 'kept');
  fs.symlinkSync(instanceTarget, instanceDir, 'dir');
  assert.throws(() => ensureWorkerTmpRoot(root), (error) => error.code === 'RUN_TMP_PARENT_UNSAFE');
  assert.ok(fs.existsSync(path.join(instanceTarget, 'kept.txt')), 'the per-instance symlink target is never followed');
  fs.unlinkSync(instanceDir);

  // 4. a PER-INSTANCE dir that is not exactly 0700 is refused, and no root is made under it.
  fs.mkdirSync(instanceDir, { mode: 0o755 });
  fs.chmodSync(instanceDir, 0o755);
  assert.throws(() => ensureWorkerTmpRoot(root), (error) => error.code === 'RUN_TMP_PARENT_UNSAFE');
  assert.equal(fs.existsSync(root), false, 'a refused per-instance dir never gets a worker root');
});

test('both levels are created at exactly 0700 on the happy path', (t) => {
  const base = sandbox(t);
  const instanceDir = workerTmpParent({ uid: 501, dataDir: '/x/data', base });
  // Guard first: the unmodified module ignores `base` and would name `/tmp/ctmworkers501`, which this
  // test must never create in. Assert the base is honored before anything touches the filesystem.
  assert.ok(instanceDir.startsWith(`${base}/`), `the injected base is honored, got ${instanceDir}`);
  const root = ensureWorkerTmpRoot(workerTmpRootPath(SESSION_ID, { parent: instanceDir }));
  assert.equal(root, fs.realpathSync(root));
  assert.equal(mode(instanceDir), 0o700);
  assert.equal(mode(path.dirname(instanceDir)), 0o700, 'the per-user dir is created 0700 too');
  assert.equal(path.basename(path.dirname(instanceDir)), 'ctmworkers501');
});

// ---------------------------------------------------------------------------
// releaseWorkerTmpRoot removes exactly its own root, and never throws.
// ---------------------------------------------------------------------------

test('release removes the root and its nested files', (t) => {
  const parent = privateParent(t);
  const root = ensureWorkerTmpRoot(workerTmpRootPath(SESSION_ID, { parent }));
  fs.mkdirSync(path.join(root, 'nested', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(root, 'nested', 'deeper', 'file.txt'), 'x');

  assert.deepEqual(releaseWorkerTmpRoot(SESSION_ID, { parent }), { removed: true, reason: 'removed' });
  assert.equal(fs.existsSync(root), false);
});

test('a missing root is absent', (t) => {
  const parent = mkdirPrivate(privateParent(t));
  assert.deepEqual(releaseWorkerTmpRoot(SESSION_ID, { parent }), { removed: false, reason: 'absent' });
});

test('a symlinked root is not-a-dir and its target survives', (t) => {
  const parent = privateParent(t);
  const root = workerTmpRootPath(SESSION_ID, { parent });
  mkdirPrivate(parent);
  const target = path.join(parent, 'target-dir');
  mkdirPrivate(target);
  fs.writeFileSync(path.join(target, 'kept.txt'), 'kept');
  fs.symlinkSync(target, root, 'dir');

  assert.deepEqual(releaseWorkerTmpRoot(SESSION_ID, { parent }), { removed: false, reason: 'not-a-dir' });
  assert.ok(fs.existsSync(path.join(target, 'kept.txt')), 'never following the symlink into its target');
  assert.ok(fs.lstatSync(root).isSymbolicLink());
});

test('a root whose realpath dirname is not the realpath parent is refused as outside-parent', (t) => {
  const parent = privateParent(t);
  const root = workerTmpRootPath(SESSION_ID, { parent });
  mkdirPrivate(parent);
  mkdirPrivate(root);
  // The last-line-of-defence guard compares realpath(parent) with realpath(dirname(rootPath)). The
  // public release path always joins the name UNDER parent, so the two agree by construction and the
  // branch is defensive; a fake makes them disagree without touching anything outside the sandbox.
  // release calls realpathSync(parent) first, then realpathSync(path.dirname(rootPath)).
  const fakeFs = Object.create(fs);
  let realpathCalls = 0;
  fakeFs.realpathSync = () => {
    realpathCalls += 1;
    return realpathCalls === 1 ? path.join(parent, 'elsewhere') : parent;
  };
  assert.deepEqual(
    releaseWorkerTmpRoot(SESSION_ID, { parent, fsImpl: fakeFs }),
    { removed: false, reason: 'outside-parent' },
  );
  assert.ok(fs.existsSync(root), 'a refused containment leaves the directory in place');
  assert.equal(fs.readdirSync(parent).filter((entry) => entry.startsWith('.trash-')).length, 0,
    'nothing is renamed when the containment refuses');
});

test('a bad id is invalid-id, and a failing rename never throws', (t) => {
  const parent = privateParent(t);
  for (const bad of ['abc', '', undefined, null]) {
    assert.deepEqual(releaseWorkerTmpRoot(bad, { parent }), { removed: false, reason: 'invalid-id' });
  }

  ensureWorkerTmpRoot(workerTmpRootPath(SESSION_ID, { parent }));
  // The release renames the root out of the
  // way first, so the unmovable-entry case is a throwing renameSync, not a throwing rmSync.
  const failingFs = Object.create(fs);
  failingFs.renameSync = () => {
    const error = new Error('denied');
    error.code = 'EACCES';
    throw error;
  };
  assert.deepEqual(
    releaseWorkerTmpRoot(SESSION_ID, { parent, fsImpl: failingFs }),
    { removed: false, reason: 'error:EACCES' },
  );
  assert.ok(fs.existsSync(workerTmpRootPath(SESSION_ID, { parent })), 'a refused rename leaves the root in place');
});

// ---------------------------------------------------------------------------
// the sweep removes dead roots only, and never touches what it does not own.
// ---------------------------------------------------------------------------

test('the sweep removes only dead worker roots', (t) => {
  const parent = privateParent(t);
  const liveId = uuidFor(1);
  const deadId = uuidFor(2);
  ensureWorkerTmpRoot(workerTmpRootPath(liveId, { parent }));
  ensureWorkerTmpRoot(workerTmpRootPath(deadId, { parent }));
  fs.writeFileSync(path.join(parent, 'keep.txt'), 'keep');
  fs.mkdirSync(path.join(parent, 'Nabc123'), { mode: 0o700 });

  const liveName = workerTmpRootName(liveId);
  const result = sweepWorkerTmpRoots({ isLiveWorker: (id12) => id12 === liveName.slice(1), parent });

  assert.deepEqual(result, { scanned: 2, removed: 1, kept: 1, trashReclaimed: 0 });
  assert.ok(fs.existsSync(workerTmpRootPath(liveId, { parent })), 'the live worker keeps its root');
  assert.equal(fs.existsSync(workerTmpRootPath(deadId, { parent })), false, 'the dead worker loses its root');
  assert.ok(fs.existsSync(path.join(parent, 'keep.txt')), 'a non-matching file is never touched');
  assert.ok(fs.existsSync(path.join(parent, 'Nabc123')), 'a non-matching directory is never touched');
});

test('an absent parent is a no-op and isLiveWorker is required', (t) => {
  const parent = path.join(sandbox(t), 'never-created');
  assert.deepEqual(sweepWorkerTmpRoots({ isLiveWorker: () => false, parent }), { scanned: 0, removed: 0, kept: 0, trashReclaimed: 0 });
  assert.throws(() => sweepWorkerTmpRoots({ parent }), TypeError);
  assert.throws(() => sweepWorkerTmpRoots(), TypeError);
});

test('a throwing predicate and a failing removal both count as kept, never as a throw', (t) => {
  const parent = privateParent(t);
  const id = uuidFor(3);
  ensureWorkerTmpRoot(workerTmpRootPath(id, { parent }));

  const throwing = sweepWorkerTmpRoots({
    isLiveWorker: () => {
      throw new Error('liveness store is down');
    },
    parent,
  });
  assert.deepEqual(throwing, { scanned: 1, removed: 0, kept: 1, trashReclaimed: 0 });
  assert.ok(fs.existsSync(workerTmpRootPath(id, { parent })));

  // The removal's synchronous step is now the rename, so a refused removal is a throwing
  // renameSync.
  const failingFs = Object.create(fs);
  failingFs.renameSync = () => {
    const error = new Error('denied');
    error.code = 'EACCES';
    throw error;
  };
  assert.deepEqual(
    sweepWorkerTmpRoots({ isLiveWorker: () => false, parent, fsImpl: failingFs }),
    { scanned: 1, removed: 0, kept: 1, trashReclaimed: 0 },
  );
  assert.ok(fs.existsSync(workerTmpRootPath(id, { parent })));
});

test('maybeSweepWorkerTmpRoots runs at most once per interval', (t) => {
  const parent = path.join(sandbox(t), 'never-created');
  const opts = { isLiveWorker: () => true, parent };
  const base = 1_700_000_000_000;
  assert.deepEqual(maybeSweepWorkerTmpRoots(opts, { now: () => base, intervalMs: 1000 }), { scanned: 0, removed: 0, kept: 0, trashReclaimed: 0 });
  assert.equal(maybeSweepWorkerTmpRoots(opts, { now: () => base + 999, intervalMs: 1000 }), null);
  assert.deepEqual(maybeSweepWorkerTmpRoots(opts, { now: () => base + 1000, intervalMs: 1000 }), { scanned: 0, removed: 0, kept: 0, trashReclaimed: 0 });
});

// ---------------------------------------------------------------------------
// the env overlay: kill switch, the four TMPDIR spellings, and the Linux/Claude pin.
// ---------------------------------------------------------------------------

test('CTM_WORKER_PRIVATE_TMPDIR=0 kills the overlay', () => {
  assert.deepEqual(workerTmpEnv(SESSION_ID, { serverEnv: { CTM_WORKER_PRIVATE_TMPDIR: '0' } }), {});
  assert.deepEqual(workerTmpEnv(SESSION_ID, { serverEnv: { CTM_WORKER_PRIVATE_TMPDIR: '1', TMPDIR: '/host/tmp', CTM_TEST_HOST_TMPDIR: '/host/tmp' } }), {
    TMPDIR: workerTmpRootPath(SESSION_ID),
    TMP: workerTmpRootPath(SESSION_ID),
    TEMP: workerTmpRootPath(SESSION_ID),
    CTM_WORKER_TMPDIR: workerTmpRootPath(SESSION_ID),
    CTM_TEST_HOST_TMPDIR: '/host/tmp',
  });
});

test('the overlay points every temp spelling at the root and carries the host tmp dir', () => {
  const parent = '/private/parent';
  const root = workerTmpRootPath(SESSION_ID, { parent });
  const withHost = workerTmpEnv(SESSION_ID, { serverEnv: { CTM_TEST_HOST_TMPDIR: '/host/tmp', TMPDIR: '/host/tmp' }, parent });
  assert.equal(withHost.TMPDIR, root);
  assert.equal(withHost.TMP, root);
  assert.equal(withHost.TEMP, root);
  assert.equal(withHost.CTM_WORKER_TMPDIR, root);
  assert.equal(withHost.CTM_TEST_HOST_TMPDIR, '/host/tmp');
  assert.equal(Object.hasOwn(withHost, 'CLAUDE_CODE_TMPDIR'), false, 'darwin never gets the pin');

  const withoutHost = workerTmpEnv(SESSION_ID, { serverEnv: {}, parent });
  assert.equal(withoutHost.CTM_TEST_HOST_TMPDIR, os.tmpdir(), 'falls back to the runtime tmp dir');
});

test('CLAUDE_CODE_TMPDIR is pinned on Linux + claude only, by Claude Code temp-base rule', () => {
  const parent = '/private/parent';
  const claudeLinux = (serverEnv) => workerTmpEnv(SESSION_ID, { serverEnv, platform: 'linux', agent: 'claude', parent });
  const codexLinux = (serverEnv) => workerTmpEnv(SESSION_ID, { serverEnv, platform: 'linux', agent: 'codex', parent });

  assert.equal(LINUX_PIN_CLAUDE_TMPDIR, true);
  assert.equal(claudeLinux({ TMPDIR: '/x/' }).CLAUDE_CODE_TMPDIR, '/x');
  assert.equal(claudeLinux({ TMP: '/y' }).CLAUDE_CODE_TMPDIR, '/y');
  assert.equal(claudeLinux({ TMPDIR: '', TMP: '', TEMP: '/z/' }).CLAUDE_CODE_TMPDIR, '/z');
  assert.equal(claudeLinux({ TMPDIR: '/' }).CLAUDE_CODE_TMPDIR, '/');
  assert.equal(claudeLinux({ TMPDIR: '/x//' }).CLAUDE_CODE_TMPDIR, '/x/', 'exactly ONE trailing slash is trimmed');
  assert.equal(claudeLinux({}).CLAUDE_CODE_TMPDIR, '/tmp');
  assert.equal(Object.hasOwn(claudeLinux({ TMPDIR: '/x/' }), 'TMPDIR'), true);
  assert.equal(claudeLinux({ TMPDIR: '/x/' }).TMPDIR, workerTmpRootPath(SESSION_ID, { parent }), 'the pin never moves TMPDIR');

  assert.equal(Object.hasOwn(workerTmpEnv(SESSION_ID, { serverEnv: { TMPDIR: '/x/' }, platform: 'darwin', agent: 'claude', parent }), 'CLAUDE_CODE_TMPDIR'), false);
  assert.equal(Object.hasOwn(codexLinux({ TMPDIR: '/x/' }), 'CLAUDE_CODE_TMPDIR'), false);
  assert.equal(Object.hasOwn(workerTmpEnv(SESSION_ID, { serverEnv: { TMPDIR: '/x/' }, platform: 'linux', agent: 'dsh', parent }), 'CLAUDE_CODE_TMPDIR'), false);
});

// ---------------------------------------------------------------------------
// a worker wipe of "$TMPDIR" must not reach the host temp dir.
// ---------------------------------------------------------------------------

test('a worker wiping "$TMPDIR" cannot reach the host temp dir', (t) => {
  const parent = privateParent(t);
  const host = path.join(sandbox(t), 'host-tmp');
  fs.mkdirSync(host, { mode: 0o700 });
  fs.writeFileSync(path.join(host, 'sentinel'), 'host data');
  fs.mkdirSync(path.join(host, 'ctm-memda-gate.live'), { mode: 0o700 });
  fs.writeFileSync(path.join(host, 'ctm-memda-gate.live', 'x'), 'shared state');

  const root = ensureWorkerTmpRoot(workerTmpRootPath(SESSION_ID, { parent }));
  assert.ok(fs.existsSync(root));

  // The pre-fix shape: `td="${TMPDIR:-/tmp}"` then `rm -rf "$td"` targets the host temp dir
  // because TMPDIR NAMED it; the overlay is what changes.
  const script = 'T="${TMPDIR:-/tmp}"; run(){ local td="$2"; rm -rf "$td"; mkdir -p "$td"; }; run x "$T"';
  const child = spawnSync('bash', ['-c', script], {
    env: { ...process.env, ...workerTmpEnv(SESSION_ID, { parent, serverEnv: { CTM_TEST_HOST_TMPDIR: host } }) },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);

  assert.ok(fs.existsSync(path.join(host, 'sentinel')), 'the host sentinel survives the worker rm -rf');
  assert.ok(fs.existsSync(path.join(host, 'ctm-memda-gate.live', 'x')), 'the host gate lock survives the worker rm -rf');
  assert.ok(fs.existsSync(root), 'the wipe landed on the worker root instead, which the child recreated');
  assert.equal(fs.readdirSync(host).sort().join(','), 'ctm-memda-gate.live,sentinel', 'the host tmp dir is otherwise untouched');
});

// ---------------------------------------------------------------------------
// release and sweep interleaved.
// ---------------------------------------------------------------------------

test('4 releases interleaved with a sweep leave exactly those 4 gone', async (t) => {
  const parent = privateParent(t);
  const ids = Array.from({ length: 8 }, (unused, index) => uuidFor(index + 1));
  for (const id of ids) ensureWorkerTmpRoot(workerTmpRootPath(id, { parent }));

  const released = ids.slice(0, 4);
  const live = ids.slice(4);
  const liveNames = new Set(live.map((id) => workerTmpRootName(id)));
  const isLiveWorker = (id12) => liveNames.has(`W${id12}`);

  const jobs = released.map((id) => new Promise((resolve) => setImmediate(() => {
    releaseWorkerTmpRoot(id, { parent });
    resolve();
  })));
  jobs.push(new Promise((resolve) => setImmediate(() => {
    sweepWorkerTmpRoots({ isLiveWorker, parent });
    resolve();
  })));
  await Promise.all(jobs);
  // The released roots are renamed to trash and deleted off the main thread, so the drain
  // must finish before the parent is read for the "exactly the live roots remain" assertion.
  await drainWorkerTmpRemovals();

  for (const id of released) {
    assert.equal(fs.existsSync(workerTmpRootPath(id, { parent })), false, `${id} was released`);
  }
  for (const id of live) {
    assert.equal(fs.existsSync(workerTmpRootPath(id, { parent })), true, `${id} is live and survives`);
  }
  assert.deepEqual(fs.readdirSync(parent).sort(), live.map((id) => workerTmpRootName(id)).sort());
});
