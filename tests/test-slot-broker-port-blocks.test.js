'use strict';
// Host-wide port-block reservation for the test slot broker.
//
// A port-bearing slot claim used to be a directory claim inside the broker dir
// ALONE. Because the broker dir follows the environment (CTM_TEST_BROKER_DIR ->
// CTM_TEST_HOST_TMPDIR -> os.tmpdir()), two brokers with different dirs -- two
// concurrent gates, each with its own private TMPDIR -- both granted slot n and
// therefore the same ports 30000+64n..30000+64n+63; a second CTM server then
// bound a port the first one already had (observed: "server-fixture readiness
// identity mismatch").
//
// The fix is at the grant layer: a port-bearing slot claim must ALSO claim its
// 64-port block in ONE host-wide registry directory that is independent of the
// broker dir (`hostPortBlockDir()`, /tmp/ctm-memda-test-port-blocks-<uid>).
//
// Unit tier: no real processes (kill is an injected double), every directory is
// a private temp dir.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { resolveBinDir } = require('../packages/shared/repo-root');

const {
  HostSlotBroker, hostPortBlockDir, PORT_BASE, PORT_BLOCK_SIZE,
} = require('../tools/test-slot-broker');
const logical = require('../tools/logical-source.js');

const tmpDirs = [];
function tmpDir(label) {
  // A worker's per-session TMPDIR can be reaped while it is idle, so `recursive`
  // mkdir keeps the root present (a no-op when it already is) instead of making
  // every case fail on a missing parent.
  fs.mkdirSync(os.tmpdir(), { recursive: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `port-blocks-${label}-`));
  tmpDirs.push(dir);
  return dir;
}
test.after(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

// A kill() double: every pid is alive except the ones in `dead`.
function killFor(dead = new Set()) {
  return (pid) => {
    if (dead.has(pid)) {
      const error = new Error('no such process');
      error.code = 'ESRCH';
      throw error;
    }
    return true;
  };
}

// Two brokers built on DIFFERENT dirs sharing ONE port-block registry, with
// distinct owner pids -- exactly the production split this regression is about.
function makeBroker({ dir, portBlockDir, capacity = 1, pid, kill = killFor() }) {
  return new HostSlotBroker({
    dir,
    portBlockDir,
    capacity,
    kill,
    owner: { pid, ppid: 1, worktree: `/worktree-${pid}` },
  });
}

function acquire(broker, phase, resource = { cpuSlots: 1 }) {
  return broker._tryAcquireVector(phase, broker._resourceRequest(resource));
}

function numericEntries(dir) {
  return fs.readdirSync(dir).filter((entry) => /^\d+$/.test(entry)).sort();
}

test('two brokers with different dirs and one shared portBlockDir cannot both hold the same port block', () => {
  const dirA = tmpDir('a1');
  const dirB = tmpDir('b1');
  const portBlockDir = tmpDir('registry1');
  const a = makeBroker({ dir: dirA, portBlockDir, capacity: 1, pid: 41001 });
  const b = makeBroker({ dir: dirB, portBlockDir, capacity: 1, pid: 41002 });

  const leaseA = acquire(a, 'a');
  assert.ok(leaseA, 'A is granted slot 0');
  assert.equal(leaseA.slot, 0);
  assert.deepEqual(leaseA.ports, { start: PORT_BASE, end: PORT_BASE + PORT_BLOCK_SIZE - 1 });

  assert.equal(acquire(b, 'b'), null, 'B is refused while A holds port block 0, although B has its own broker dir');
  assert.equal(fs.existsSync(path.join(portBlockDir, '0', 'owner.json')), true, 'the port block is claimed in the shared registry');

  assert.equal(leaseA.release(), true);
  assert.equal(fs.existsSync(path.join(portBlockDir, '0')), false, 'A gives its port block back');

  const leaseB = acquire(b, 'b');
  assert.ok(leaseB, 'B is granted slot 0 once A released it');
  assert.equal(leaseB.slot, 0);
  assert.deepEqual(leaseB.ports, leaseA.ports);
  assert.equal(leaseB.release(), true);
});

test('with capacity 2 the second broker is granted the OTHER slot and a disjoint port range', () => {
  const dirA = tmpDir('a2');
  const dirB = tmpDir('b2');
  const portBlockDir = tmpDir('registry2');
  const a = makeBroker({ dir: dirA, portBlockDir, capacity: 2, pid: 42001 });
  const b = makeBroker({ dir: dirB, portBlockDir, capacity: 2, pid: 42002 });

  const leaseA = acquire(a, 'a');
  const leaseB = acquire(b, 'b');
  assert.ok(leaseA, 'A is granted a slot');
  assert.ok(leaseB, 'B is still granted the other slot -- capacity 2 is not exhausted by A');
  assert.notEqual(leaseA.slot, leaseB.slot);
  assert.ok(leaseA.ports.end < leaseB.ports.start || leaseB.ports.end < leaseA.ports.start, `port ranges must not overlap: ${JSON.stringify([leaseA.ports, leaseB.ports])}`);
  assert.deepEqual(numericEntries(portBlockDir), [String(Math.min(leaseA.slot, leaseB.slot)), String(Math.max(leaseA.slot, leaseB.slot))]);

  assert.equal(leaseA.release(), true);
  assert.equal(leaseB.release(), true);
  assert.deepEqual(numericEntries(portBlockDir), []);
});

test('a port-less request is granted while the only port block is held, and writes nothing to the registry', () => {
  const dirA = tmpDir('a3');
  const dirB = tmpDir('b3');
  const portBlockDir = tmpDir('registry3');
  const a = makeBroker({ dir: dirA, portBlockDir, capacity: 1, pid: 43001 });
  const b = makeBroker({ dir: dirB, portBlockDir, capacity: 1, pid: 43002 });

  const leaseA = acquire(a, 'a');
  assert.ok(leaseA, 'A holds the only port block');
  const leaseB = acquire(b, 'b', { cpuSlots: 1, ports: false });
  assert.ok(leaseB, 'a port-less lease is never blocked by a held port block');
  // A port-less lease still reports a slot-derived `ports` value (unchanged here) -- the point is that it reserves NO block: the registry holds
  // exactly A's one entry, so nothing named after B's slot was ever claimed.
  assert.deepEqual(numericEntries(portBlockDir), ['0'], 'the port-less lease created no registry entry');

  assert.equal(leaseB.release(), true);
  assert.equal(leaseA.release(), true);
});

test('a port block held by a DEAD owner is reaped by the failed claim, so the NEXT try is granted', () => {
  const dirA = tmpDir('a4');
  const dirB = tmpDir('b4');
  const portBlockDir = tmpDir('registry4');
  const a = makeBroker({ dir: dirA, portBlockDir, capacity: 1, pid: 44001 });
  const leaseA = acquire(a, 'a');
  assert.ok(leaseA, 'A holds port block 0');

  // A is gone; only B's observer knows it (its own record is untouched).
  const b = makeBroker({ dir: dirB, portBlockDir, capacity: 1, pid: 44002, kill: killFor(new Set([44001])) });

  // The protocol reaps the dead block on the FAILED claim of this attempt, but
  // the attempt itself never returns a grant (the rename that failed is the only
  // reaping trigger), so the first try is refused and the second is granted.
  assert.equal(acquire(b, 'b'), null, 'the first try only reaps the dead owner');
  assert.equal(fs.existsSync(path.join(portBlockDir, '0')), false, 'the dead owner\'s port block was reaped');

  const leaseB = acquire(b, 'b');
  assert.ok(leaseB, 'the next try is granted');
  assert.equal(leaseB.slot, 0);
  assert.deepEqual(leaseB.ports, leaseA.ports);
  assert.equal(leaseB.release(), true);
});

test('a port block held by a STALE (still alive) owner is reclaimed by the refused claim, then granted', () => {
  const dirA = tmpDir('a4b');
  const dirB = tmpDir('b4b');
  const portBlockDir = tmpDir('registry4b');
  let clock = 0;
  const now = () => clock;
  const a = new HostSlotBroker({ dir: dirA, portBlockDir, capacity: 1, kill: killFor(), now, owner: { pid: 44011, ppid: 1, worktree: '/a' } });
  assert.ok(acquire(a, 'a'), 'A holds port block 0');

  clock += 1000;
  // Only the STAMP is stale -- the pid reads as alive (the pid-reuse backstop). The
  // periodic reap sweep walks this.dir's numbered entries only, so without the
  // refused claim's own reap this block would be unreclaimable for the whole lease age.
  const b = new HostSlotBroker({ dir: dirB, portBlockDir, capacity: 1, kill: killFor(), now, maxLeaseAgeMs: 100, owner: { pid: 44012, ppid: 1, worktree: '/b' } });
  assert.equal(acquire(b, 'b'), null, 'the first try only reaps the stale block');
  assert.equal(fs.existsSync(path.join(portBlockDir, '0')), false, 'the stale block was reaped');

  const leaseB = acquire(b, 'b');
  assert.ok(leaseB, 'the next try is granted');
  assert.equal(leaseB.slot, 0);
  assert.equal(leaseB.release(), true);
});

test('a failed port-block claim rolls its slot claim back, leaving no orphan slot dir', () => {
  const dirA = tmpDir('a5');
  const dirB = tmpDir('b5');
  const portBlockDir = tmpDir('registry5');
  const a = makeBroker({ dir: dirA, portBlockDir, capacity: 1, pid: 45001 });
  const b = makeBroker({ dir: dirB, portBlockDir, capacity: 1, pid: 45002 });

  const leaseA = acquire(a, 'a');
  assert.ok(leaseA, 'A holds port block 0');

  assert.equal(acquire(b, 'b'), null, 'B cannot claim the held port block');
  assert.equal(fs.existsSync(path.join(dirB, '0')), false, 'B\'s rolled-back slot dir must not survive');
  assert.deepEqual(numericEntries(dirB), [], 'no numbered slot dir is left behind in B\'s dir');
  assert.deepEqual(fs.readdirSync(dirB).filter((name) => name.startsWith('.claim-') || name.startsWith('.dead-')), [], 'no staging/tombstone dir is left behind');
  assert.equal(fs.existsSync(path.join(dirA, '0', 'owner.json')), true, 'A\'s own claim is untouched');
  assert.equal(fs.existsSync(path.join(portBlockDir, '0', 'owner.json')), true, 'A\'s port block is untouched');

  assert.equal(leaseA.release(), true);
});

test('a registry removed while a broker lives (temp cleaner) is recreated private before the next claim', () => {
  const dirA = tmpDir('a8');
  const dirB = tmpDir('b8');
  const portBlockDir = path.join(tmpDir('registry8'), 'blocks');
  const a = makeBroker({ dir: dirA, portBlockDir, capacity: 1, pid: 48001 });
  const b = makeBroker({ dir: dirB, portBlockDir, capacity: 1, pid: 48002 });

  const first = acquire(a, 'a');
  assert.ok(first);
  assert.equal(first.release(), true);
  fs.rmSync(portBlockDir, { recursive: true, force: true });

  const again = acquire(a, 'a');
  assert.ok(again, 'the same broker claims again after the registry vanished');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(portBlockDir).mode & 0o777, 0o700, 'the recreated registry is private, not umask-default');
  }
  assert.equal(acquire(b, 'b'), null, 'exclusion still holds in the recreated registry');
  assert.equal(again.release(), true);
});

test('hostPortBlockDir() ignores TMPDIR / CTM_TEST_HOST_TMPDIR / CTM_TEST_BROKER_DIR / HOME', () => {
  const before = hostPortBlockDir();
  if (process.platform !== 'win32') {
    assert.equal(before, path.join('/tmp', `ctm-memda-test-port-blocks-${process.getuid()}`));
  }
  const keys = ['TMPDIR', 'CTM_TEST_HOST_TMPDIR', 'CTM_TEST_BROKER_DIR', 'HOME'];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) process.env[key] = path.join(os.tmpdir(), 'port-blocks-env-swap');
    assert.equal(hostPortBlockDir(), before, 'the host registry path never follows the environment');
    assert.equal(hostPortBlockDir().includes('port-blocks-env-swap'), false);
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// A split entry (tools/split-file.js) keeps no statements of its own: its code lives in
// <name>/parts and <name>/init, rewritten onto a shared state object. Read such an entry as its
// LOGICAL source (tools/logical-source.js rebuilds the pre-split text from the split manifest), so the
// source-shape checks below see the same import and call sites the unsplit file had.
function readToolSource(toolDir, file) {
  const full = path.join(toolDir, file);
  const root = logical.repoRoot();
  const rel = path.relative(root, full).split(path.sep).join('/');
  if (!logical.manifestFor(rel, { root })) return fs.readFileSync(full, 'utf8');
  return logical.readLogicalSource(rel, { root });
}

test('every production broker site passes the host port-block registry', () => {
  // A site loads the broker either relatively or through the layout-neutral corePath('tools', ...) seam.
  const requireLine = /const \{[^}]*\bhostPortBlockDir\b[^}]*\} = require\((?:'\.\/test-slot-broker'|corePath\('tools', 'test-slot-broker'\))\);/;
  const passLine = /portBlockDir: hostPortBlockDir\(\)/;
  // The broker's own sites ship in every layout and are REQUIRED. The release-tooling sites are
  // private to this repo and absent from the public export, so they are checked where they exist.
  const toolDir = resolveBinDir(__dirname);
  const sources = {};
  for (const file of ['test-runner-adapter.js', 'with-test-slots.js', 'lint-parallel.js', 'test-browser-selection.js']) {
    sources[file] = readToolSource(toolDir, file);
  }
  for (const file of ['qualify-release.js', 'host-load.js']) {
    if (fs.existsSync(path.join(toolDir, file))) sources[file] = readToolSource(toolDir, file);
  }
  for (const [file, source] of Object.entries(sources)) {
    assert.match(source, requireLine, `${file} imports hostPortBlockDir through its EXISTING broker require`);
    assert.match(source, passLine, `${file} passes portBlockDir: hostPortBlockDir()`);
  }
  // with-test-slots.js: `--slot-dir` is an explicitly private hermetic world, so
  // only the non-`--slot-dir` branch takes the host registry.
  assert.equal((sources['with-test-slots.js'].match(/portBlockDir: hostPortBlockDir\(\)/g) || []).length, 1, 'exactly one site, so it cannot be unconditional');
  assert.match(sources['with-test-slots.js'], /opts\.slotDir \? \{\} : \{ portBlockDir: hostPortBlockDir\(\) \}/, 'the host registry is passed only when opts.slotDir is unset');
});
