'use strict';

// The staging flake this file closes (packages/installer/lib/migrate/run-staging.js + index.js).
//
// THE DEFECT. `runMigrate` used to run the staging SWEEP (before the split, the sweep half of
// `prepareStaging`) BEFORE its CLI argument checks, and a DRY RUN's root was
// `mkdtemp(os.tmpdir() + '.migrate-stage-')` -- a random suffix and NO pid -- with `.owner.json`
// written only a moment LATER. So a concurrent run scanning the temp dir could catch the root in one
// of two windows -- between `mkdtemp` and the marker write, or between the marker unlink and the
// directory removal (`rmSync -r` unlinks entries before it drops the directory) -- see a markerless
// directory with no pid in its name, and refuse with exit 1 ("cannot prove ... is stale"). That
// turned another run's perfectly normal lifecycle into a false exit 1, and -- because the sweep ran
// before the argument checks -- turned an exit-2 usage refusal into that exit-1 staging refusal.
//
// THE FIX (both halves): (1) the dry run's root NAME now carries the owner pid
// (`.migrate-stage-<pid>-XXXXXX`), so a concurrent scan can tell a peer's LIVE root from a leftover one
// in BOTH windows; (2) in the system temp dir scope the trusted `.owner.json` is the ONLY proof of
// ownership: a markerless candidate -- a dead pid in the name, or no pid at all -- is LEFT where it is,
// never walked, with one warning line and `bytes: null` (a filename in a shared directory is not proof
// of ownership), while the `--home`/`--staging-dir` scopes keep the refusal and the name rule; and the
// argument checks now run before the sweep. A candidate is discovered by identity (dev+ino) and
// re-lstat'd immediately before removal, so one that changes or vanishes in between is skipped, not
// removed. These tests interleave run A and run B EXACTLY (no sleeps, no timing loops) through the
// injectable fs seam, and pin the ownership / TOCTOU / old-format / unrelated / file rules and the
// exit-2 usage contracts.
//
// SAFETY: every fixture is synthetic and under `tests/helpers.tmpDir` (`fs.mkdtempSync(os.tmpdir())`,
// asserted under the system temp dir and removed after the test). Each test points `os.tmpdir()` at
// its OWN private directory for the duration of the test, so nothing here scans the machine's shared
// temp root. No real home, service, port or network is touched.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrate } = require('../lib/migrate');
const {
  sweepStaging, sweepStaleStaging, createRunStaging, pidFromStageName,
  pathBindsToOwner, componentBindsToOwner,
  OWNER_MARKER, STAGE_DIR_PREFIX,
} = require('../lib/migrate/run-staging');
const { tmpDir } = require('./helpers');
// The current user's POSIX uid as a string, through the platform seam (never a raw primitive).
const { currentUserKeySync } = require('@memda/shared/platform/secure-fs.js');

const BIN = require.resolve('../bin/create-memda');
const MODULE = path.join(__dirname, '..', 'lib', 'migrate', 'run-staging.js');

// A private scratch root with its OWN `os.tmpdir()` for the duration of one test: `base` holds the
// fixture homes, `tmp` is what every default staging directory resolves to. The real TMPDIR is put
// back afterwards, so no other test (or file) inherits it.
function scratch(t, prefix = 'stage-interleave-') {
  const base = tmpDir(t, prefix);
  const tmp = path.join(base, 'tmp');
  // A PRIVATE temp dir this user owns with no group/other bits: the shared-temp scope reclaims a
  // directory only when its parent binds the name to us, and `mkdtemp`-shaped 0700 is what a real
  // `TMPDIR` override looks like. (The machine's own temp root is sticky; a fixture should not rely on
  // the ambient umask for that.)
  fs.mkdirSync(tmp, { mode: 0o700 });
  fs.chmodSync(tmp, 0o700);
  const saved = { TMPDIR: process.env.TMPDIR, SQLITE_TMPDIR: process.env.SQLITE_TMPDIR };
  process.env.TMPDIR = tmp;
  delete process.env.SQLITE_TMPDIR;
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  return { base, tmp };
}

// A pid that is certainly not running: a real `node -e 0` this test spawns and reaps.
function deadPid() {
  const child = childProcess.spawnSync(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  assert.equal(child.status, 0, 'the helper process ran to completion');
  return child.pid;
}

// A `.owner.json` naming `pid`, written by hand so the test can pick a DEAD pid (the run's own
// `writeOwnerMarker` always uses `process.pid`, which is alive).
function writeMarker(dir, pid, fsImpl = fs) {
  fsImpl.writeFileSync(path.join(dir, OWNER_MARKER), `${JSON.stringify({ pid, startedAtMs: Date.now() })}\n`, { mode: 0o600 });
}

// A staging root the way the run creates its own: owner-only. A bare `mkdir` would inherit the ambient
// umask (0755/0775 here) and read as "not owner-only" to the shared-temp scope's private-root check.
function mkRoot(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
  fs.chmodSync(dir, mode);
  return dir;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// This user's POSIX uid as a string, the way run-staging's ownerKey is spelled.
const currentUid = () => String(currentUserKeySync());

// ------------------------------------------------------------------------------------------------
// the name rule: both spellings carry a pid; a random-suffix legacy name does not
// ------------------------------------------------------------------------------------------------

test('staging names: pidFromStageName reads the <--home> form and the new pid-suffixed temp form', () => {
  assert.equal(pidFromStageName('.migrate-stage-1234'), 1234, 'the <--home> root form');
  assert.equal(pidFromStageName('.migrate-stage-1234-Ab12Cd'), 1234, 'the dry run temp root form');
  assert.equal(pidFromStageName('.migrate-stage-42-zzzzzz'), 42);
  assert.equal(pidFromStageName('.migrate-stage-not-a-pid'), null, 'an old-format temp root carries no pid');
  assert.equal(pidFromStageName('.migrate-stage-12x'), null, 'a trailing letter is not a random suffix');
  assert.equal(pidFromStageName('.migrate-stage-'), null);
  assert.equal(pidFromStageName('census-stage'), null, 'a stage child name is not a root name');
});

// ------------------------------------------------------------------------------------------------
// the two windows a concurrent scan can catch, interleaved exactly through the fs seam
// ------------------------------------------------------------------------------------------------

test('interleave: B sweeps between run A root creation and its marker write; A root is untouched', async (t) => {
  const { base, tmp } = scratch(t);
  const homeA = path.join(base, 'homeA');
  const homeB = path.join(base, 'homeB');
  fs.mkdirSync(homeA);
  fs.mkdirSync(homeB);

  const sweeps = [];
  let swept = false;
  const fsA = {
    ...fs,
    // Run B scans EXACTLY here: A's root exists, A's `.owner.json` does not yet (ensureRoot writes the
    // marker after mkdtemp returns).
    mkdtempSync: (prefix, ...rest) => {
      const dir = fs.mkdtempSync(prefix, ...rest);
      if (!swept) {
        swept = true;
        sweeps.push(sweepStaleStaging({ options: { home: homeB }, result: { dryRun: true }, fs, log: () => {} }));
      }
      return dir;
    },
  };

  const resultA = { dryRun: true, staging: null };
  const stagingA = createRunStaging({ options: { home: homeA }, result: resultA, fsImpl: fsA, log: () => {} });
  const child = stagingA.stageDir('census-stage');
  const rootA = resultA.staging.dir;

  assert.ok(swept, 'run B swept in the creation window');
  assert.equal(sweeps[0].ok, true, `B continued (${JSON.stringify(sweeps[0])})`);
  assert.deepEqual(sweeps[0].entries, [], 'B found nothing of its own to remove');
  assert.ok(fs.existsSync(rootA), 'A root survives B (its name carries A running pid)');
  assert.ok(fs.existsSync(child), 'and so does A stage child');

  stagingA.drop();
  assert.equal(fs.existsSync(rootA), false, 'A removes its own root');
  assert.deepEqual(fs.readdirSync(tmp), [], 'nothing is left in the temp dir');
});

test('interleave: B sweeps while run A is mid-removal (marker gone, dir present); B double-removes nothing', async (t) => {
  const { base, tmp } = scratch(t);
  const homeA = path.join(base, 'homeA');
  const homeB = path.join(base, 'homeB');
  fs.mkdirSync(homeA);
  fs.mkdirSync(homeB);

  const sweeps = [];
  let swept = false;
  const fsA = {
    ...fs,
    // The run root is removed by `rmSync -r`, which unlinks its entries (the marker first here) before
    // it drops the directory. Run B scans EXACTLY in that window.
    rmSync: (target, opts) => {
      const spot = String(target);
      if (!swept && path.dirname(spot) === tmp && path.basename(spot).startsWith(STAGE_DIR_PREFIX)) {
        swept = true;
        fs.rmSync(path.join(spot, OWNER_MARKER), { force: true });
        sweeps.push(sweepStaleStaging({ options: { home: homeB }, result: { dryRun: true }, fs, log: () => {} }));
      }
      return fs.rmSync(target, opts);
    },
  };

  const resultA = { dryRun: true, staging: null };
  const stagingA = createRunStaging({ options: { home: homeA }, result: resultA, fsImpl: fsA, log: () => {} });
  stagingA.stageDir('census-stage');
  const rootA = resultA.staging.dir;

  stagingA.drop(); // the removal window opens inside here

  assert.ok(swept, 'run B swept in the removal window');
  assert.equal(sweeps[0].ok, true, `B continued (${JSON.stringify(sweeps[0])})`);
  assert.deepEqual(sweeps[0].entries, [], 'B did not double-remove A root');
  assert.equal(fs.existsSync(rootA), false, 'A removed its own root');
  assert.deepEqual(fs.readdirSync(tmp), [], 'nothing is left in the temp dir');
});

// ------------------------------------------------------------------------------------------------
// a candidate that vanishes mid-scan is skipped, never an error
// ------------------------------------------------------------------------------------------------

test('interleave: a candidate that vanishes between readdir and lstat is skipped, never an error', (t) => {
  const base = tmpDir(t, 'stage-vanish-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const ghost = path.join(home, '.migrate-stage-4242'); // a candidate by name, but not on disk
  const fsImpl = {
    ...fs,
    readdirSync: (dir, ...rest) => (path.resolve(String(dir)) === path.resolve(home) ? ['.migrate-stage-4242'] : fs.readdirSync(dir, ...rest)),
    lstatSync: (p, ...rest) => {
      if (path.resolve(String(p)) === path.resolve(ghost)) {
        const error = new Error('ENOENT: vanished between readdir and lstat');
        error.code = 'ENOENT';
        throw error;
      }
      return fs.lstatSync(p, ...rest);
    },
  };

  const sweep = sweepStaleStaging({ options: { home }, result: { dryRun: false }, fsImpl, log: () => {} });
  assert.equal(sweep.ok, true, JSON.stringify(sweep));
  assert.deepEqual(sweep.entries, [], 'the vanished candidate is reported as nothing at all');
});

// ------------------------------------------------------------------------------------------------
// the stop/left rules
// ------------------------------------------------------------------------------------------------

test('stale staging: a dead-pid temp root with the NEW name and no marker is LEFT (a filename is not proof)', async (t) => {
  const { base, tmp } = scratch(t);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const pid = deadPid();
  const name = `${STAGE_DIR_PREFIX}${pid}-Ab12Cd`;
  const dir = mkRoot(path.join(tmp, name));
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(16));

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fs }), null);
  assert.equal(fs.existsSync(dir), true, 'left untouched -- a dead pid in a filename does not prove ownership');
  assert.deepEqual(fs.readdirSync(dir), ['payload.bin'], 'its contents are untouched');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'no-owner-marker' }]);
});

test('stale staging: an OLD-FORMAT temp root (no pid in the name, no marker) is LEFT, warned once, run continues', async (t) => {
  const { base, tmp } = scratch(t);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = '.migrate-stage-EXA999';
  const dir = mkRoot(path.join(tmp, name));
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(8));
  const lines = [];

  const result = { dryRun: true };
  assert.equal(sweepStaging({ options: { home, verb: null }, result, fs, log: (line) => lines.push(line) }), null);
  assert.equal(fs.existsSync(dir), true, 'left untouched -- the run may not prove it stale');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'no-owner-marker' }]);
  const warnings = lines.filter((line) => /not removing/.test(line));
  assert.equal(warnings.length, 1, `exactly one warning line: ${JSON.stringify(lines)}`);
  assert.match(warnings[0], new RegExp(escapeRe(name)), 'the warning names the directory');
  assert.match(warnings[0], /left for manual cleanup/, 'and says it was left for manual cleanup');
});

// ------------------------------------------------------------------------------------------------
// shared system temp dir: reclaiming needs identity + a private root + a binding parent + a trusted
// marker; a gap in any of them leaves the directory for manual cleanup, never a guess
// ------------------------------------------------------------------------------------------------

test('stale staging: markerless temp roots (dead-pid name and no pid) are LEFT, never walked, bytes null', (t) => {
  const { base, tmp } = scratch(t, 'stage-temp-left-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const deadName = `${STAGE_DIR_PREFIX}${deadPid()}-Za9Bc8`;
  const oldName = '.migrate-stage-EXA777';
  const deadDir = mkRoot(path.join(tmp, deadName));
  const oldDir = mkRoot(path.join(tmp, oldName));
  fs.writeFileSync(path.join(deadDir, 'payload.bin'), Buffer.alloc(16));
  fs.writeFileSync(path.join(oldDir, 'payload.bin'), Buffer.alloc(32));

  // The spy: every read/removal INSIDE a candidate goes through the fsImpl seam, so an untouched
  // directory shows ZERO reads of its own path. The temp dir LISTING itself uses the real fs by design.
  const touched = [];
  const fsImpl = {
    ...fs,
    readdirSync: (dir, ...rest) => { touched.push(path.resolve(String(dir))); return fs.readdirSync(dir, ...rest); },
    unlinkSync: (p, ...rest) => { touched.push(path.resolve(String(p))); return fs.unlinkSync(p, ...rest); },
    rmdirSync: (p, ...rest) => { touched.push(path.resolve(String(p))); return fs.rmdirSync(p, ...rest); },
  };
  const lines = [];

  const sweep = sweepStaleStaging({ options: { home, verb: 'apply' }, fsImpl, log: (line) => lines.push(line) });
  assert.equal(sweep.ok, true, JSON.stringify(sweep));
  assert.deepEqual(
    sweep.entries.map((entry) => `${entry.name} ${entry.action} ${entry.bytes} ${entry.reason}`).sort(),
    [`${deadName} left null no-owner-marker`, `${oldName} left null no-owner-marker`],
    'each markerless root is recorded once, left, with no size guessed',
  );
  assert.equal(fs.existsSync(deadDir), true, 'the dead-pid-name root is left in place');
  assert.equal(fs.existsSync(oldDir), true, 'the old-format root is left in place');
  assert.deepEqual(fs.readdirSync(deadDir), ['payload.bin'], 'its contents are untouched');
  assert.deepEqual(fs.readdirSync(oldDir), ['payload.bin'], 'its contents are untouched');
  assert.equal(touched.includes(path.resolve(deadDir)), false, 'the seam never walked the dead-pid-name root');
  assert.equal(touched.includes(path.resolve(oldDir)), false, 'the seam never walked the old-format root');
  const warnings = lines.filter((line) => /not removing/.test(line));
  assert.equal(warnings.length, 2, `one warning per left directory: ${JSON.stringify(lines)}`);
  for (const [dir, warning] of [[deadDir, warnings.find((l) => l.includes(deadDir))], [oldDir, warnings.find((l) => l.includes(oldDir))]]) {
    assert.ok(warning, `a warning names ${dir}`);
    assert.doesNotMatch(warning, /payload\.bin/, 'the warning names only the directory, never its contents');
    assert.match(warning, /left for manual cleanup/);
  }
});

test('stale staging: a temp root whose OWNER MARKER names a dead pid is removed', (t) => {
  const { base, tmp } = scratch(t, 'stage-temp-marker-dead-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-Dead111`;
  const dir = mkRoot(path.join(tmp, name));
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(16));
  writeMarker(dir, deadPid()); // a trusted, regular-file marker whose pid is gone

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fs }), null);
  assert.equal(fs.existsSync(dir), false, 'removed: the marker proved this run owned it and its owner is gone');
  assert.deepEqual(result.staleStaging.map((entry) => `${entry.name} ${entry.action}`), [`${name} removed`]);
});

test('stale staging: a temp root whose OWNER MARKER names a LIVE pid is skipped, untouched', (t) => {
  const { base, tmp } = scratch(t, 'stage-temp-marker-live-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${process.pid}-Live222`;
  const dir = mkRoot(path.join(tmp, name));
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(16));
  writeMarker(dir, process.pid); // this very process: alive

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fs }), null);
  assert.equal(fs.existsSync(dir), true, 'a live peer is never touched');
  assert.deepEqual(fs.readdirSync(dir).sort(), [OWNER_MARKER, 'payload.bin'], 'untouched');
  assert.deepEqual(result.staleStaging, [], 'a live root is skipped, not reported');
});

test('stale staging: a symlink at .owner.json is not trusted, so the temp root is LEFT', (t) => {
  const { base, tmp } = scratch(t, 'stage-temp-symlink-marker-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  // A page the attacker controls: a marker file naming a dead pid, OUTSIDE the candidate. A symlink at
  // the candidate's `.owner.json` points at it -- `lstat` sees a symlink, not a regular file, so the
  // marker is not trusted and the candidate is left untouched.
  const sentinel = path.join(base, 'sentinel-marker.json');
  fs.writeFileSync(sentinel, `${JSON.stringify({ pid: deadPid(), startedAtMs: 1 })}\n`);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-Sym333`;
  const dir = mkRoot(path.join(tmp, name));
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(8));
  fs.symlinkSync(sentinel, path.join(dir, OWNER_MARKER));

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fs }), null);
  assert.equal(fs.existsSync(dir), true, 'the symlinked marker is not proof: the root is left');
  assert.equal(fs.lstatSync(path.join(dir, OWNER_MARKER)).isSymbolicLink(), true, 'the symlink is untouched');
  assert.equal(fs.existsSync(sentinel), true, 'and the sentinel is untouched');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'no-owner-marker' }]);
});

// ------------------------------------------------------------------------------------------------
// TOCTOU: the directory decided about is re-checked by identity (dev+ino) immediately before removal
// ------------------------------------------------------------------------------------------------

test('stale staging: a temp root swapped for a DIFFERENT directory before removal is not removed', (t) => {
  const { base, tmp } = scratch(t, 'stage-temp-swap-dir-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-Swap444`;
  const dir = mkRoot(path.join(tmp, name));
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(16));
  writeMarker(dir, deadPid()); // provably stale, so it reaches the removal list
  // The stranger's replacement, created while `dir` still exists so it is guaranteed a DISTINCT inode
  // (a `rmdir` + `mkdir` at the same path can reuse the freed inode, and the identity check would miss it).
  const replacement = path.join(base, 'replacement-dir');
  fs.mkdirSync(replacement);
  fs.writeFileSync(path.join(replacement, 'stranger.txt'), 'not ours\n');

  let seen = 0;
  const fsImpl = {
    ...fs,
    lstatSync: (p, ...rest) => {
      if (path.resolve(String(p)) === path.resolve(dir)) {
        seen += 1;
        // Call 1 is discovery, call 2 is the private-root verify (all of which still sees OUR 0700
        // directory); call 3 is the identity re-check immediately before removal. Swap there.
        if (seen === 3) {
          fs.rmSync(dir, { recursive: true, force: true });
          fs.renameSync(replacement, dir);
        }
      }
      return fs.lstatSync(p, ...rest);
    },
  };

  const sweep = sweepStaleStaging({ options: { home, verb: 'apply' }, fsImpl, log: () => {} });
  assert.equal(sweep.ok, true, JSON.stringify(sweep));
  assert.deepEqual(sweep.entries, [{ name, bytes: null, action: 'changed' }]);
  assert.equal(seen, 3, 'the directory was lstat-ed at discovery, at the ownership verify, and again before removal');
  assert.deepEqual(fs.readdirSync(dir), ['stranger.txt'], 'the swapped-in directory is left exactly as found');
});

test('stale staging: a temp root replaced by a SYMLINK to a sentinel dir before removal is not removed', (t) => {
  const { base, tmp } = scratch(t, 'stage-temp-swap-link-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const sentinel = path.join(base, 'sentinel-dir');
  fs.mkdirSync(sentinel);
  fs.writeFileSync(path.join(sentinel, 'precious.txt'), 'do not delete me\n');
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-Swap555`;
  const dir = mkRoot(path.join(tmp, name));
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(16));
  writeMarker(dir, deadPid());

  const seen = { count: 0 };
  const fsImpl = {
    ...fs,
    lstatSync: (p, ...rest) => {
      if (path.resolve(String(p)) === path.resolve(dir)) {
        seen.count += 1;
        if (seen.count === 3) { // discovery, then the ownership verify, then the pre-removal re-check
          // Swap the directory for a SYMLINK to a directory we do not own. The re-check reads a
          // symlink (not a directory), so the removal is skipped and the target is never entered.
          fs.rmSync(dir, { recursive: true, force: true });
          fs.symlinkSync(sentinel, dir);
        }
      }
      return fs.lstatSync(p, ...rest);
    },
  };

  const sweep = sweepStaleStaging({ options: { home, verb: 'apply' }, fsImpl, log: () => {} });
  assert.equal(sweep.ok, true, JSON.stringify(sweep));
  assert.deepEqual(sweep.entries, [{ name, bytes: null, action: 'changed' }]);
  assert.equal(fs.lstatSync(dir).isSymbolicLink(), true, 'the symlink is left in place');
  assert.deepEqual(fs.readdirSync(sentinel), ['precious.txt'], 'the sentinel directory is untouched');
});

test('stale staging: a markerless child of --staging-dir (no pid in the name) is REFUSED, exit 1', (t) => {
  const base = tmpDir(t, 'stage-named-refuse-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const stagingDir = path.join(base, 'operator-staging');
  fs.mkdirSync(stagingDir);
  const child = path.join(stagingDir, 'census-stage');
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(child, 'copy.db'), Buffer.alloc(4));

  const blocked = sweepStaging({ options: { home, stagingDir }, result: { dryRun: true }, fs });
  assert.equal(blocked.exitCode, 1, JSON.stringify(blocked));
  assert.match(blocked.reason, /cannot prove .* is stale/);
  assert.ok(blocked.reason.includes(child), 'the refusal names the directory');
  assert.match(blocked.reason, /remove it by hand/);
  assert.deepEqual(fs.readdirSync(child).sort(), ['copy.db'], 'and nothing was touched');
});

test('stale staging: a --home candidate whose name carries no usable pid is REFUSED, exit 1', (t) => {
  const base = tmpDir(t, 'stage-home-refuse-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = '.migrate-stage-0'; // pid 0 is "no pid this code wrote" (never signalled)
  const dir = path.join(home, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(8));

  const blocked = sweepStaging({ options: { home, verb: 'apply' }, result: { dryRun: false }, fs });
  assert.equal(blocked.exitCode, 1, JSON.stringify(blocked));
  assert.match(blocked.reason, /cannot prove .* is stale/);
  assert.ok(blocked.reason.includes(dir), 'the refusal names the directory');
  assert.equal(fs.existsSync(dir), true, 'and nothing was touched');
});

test('stale staging: an unrelated dir and a prefix-matching FILE in the temp dir are never touched', (t) => {
  const { base, tmp } = scratch(t);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const unrelated = path.join(tmp, 'keep-me');
  fs.mkdirSync(unrelated);
  fs.writeFileSync(path.join(unrelated, 'x'), 'x\n');
  const file = path.join(tmp, '.migrate-stage-a-file');
  fs.writeFileSync(file, 'not a directory\n');

  const result = { dryRun: true };
  assert.equal(sweepStaging({ options: { home, verb: null }, result, fs }), null);
  assert.equal(fs.existsSync(unrelated), true, 'an unrelated directory is not a candidate');
  assert.equal(fs.existsSync(file), true, 'a file at one of our names is not a directory, and is left alone');
  assert.deepEqual(result.staleStaging, [], 'nothing was reported');
});

// ------------------------------------------------------------------------------------------------
// the exit-2 usage contracts, with an unprovable .migrate-stage-* sitting in TMPDIR
// ------------------------------------------------------------------------------------------------

test('usage: every exit-2 argument refusal still exits 2 with an unprovable .migrate-stage-* in TMPDIR', async (t) => {
  const { base, tmp } = scratch(t, 'stage-usage-');
  const home = path.join(base, 'home');
  const otherHome = path.join(base, 'other-home');
  fs.mkdirSync(home);
  fs.mkdirSync(otherHome);
  fs.mkdirSync(path.join(tmp, '.migrate-stage-not-a-pid')); // markerless, no pid: unprovable
  const missing = path.join(base, 'nope');

  const missingHome = await runMigrate({ from: missing });
  assert.equal(missingHome.exitCode, 2, missingHome.refusals.join('; '));
  assert.match(missingHome.refusals.join('; '), /--home is required/);

  const missingFrom = await runMigrate({ home });
  assert.equal(missingFrom.exitCode, 2, missingFrom.refusals.join('; '));
  assert.match(missingFrom.refusals.join('; '), /--from is required/);

  const unknown = await runMigrate({ home, from: missing, verb: 'bogus' });
  assert.equal(unknown.exitCode, 2, unknown.refusals.join('; '));
  assert.match(unknown.refusals.join('; '), /unknown migrate verb/);

  // the live-machine guard: `--apply` against a home that is not the operator's HOME
  const realHome = await runMigrate({ home: otherHome, from: missing, verb: 'apply', homedir: home });
  assert.equal(realHome.exitCode, 2, realHome.refusals.join('; '));
  assert.match(realHome.refusals.join('; '), /--home must be your HOME/);
});

test('usage: the CLI main also exits 2 with an unprovable .migrate-stage-* in TMPDIR', (t) => {
  const { base, tmp } = scratch(t, 'stage-usage-cli-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(tmp, '.migrate-stage-not-a-pid'));

  const run = childProcess.spawnSync(process.execPath, [BIN, 'migrate', '--from', path.join(base, 'nope'), '--json'], {
    env: { ...process.env, HOME: home, TMPDIR: tmp },
    encoding: 'utf8',
  });
  assert.equal(run.status, 2, run.stderr || run.stdout);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.exitCode, 2);
  assert.match(payload.refusals.join('; '), /--home is required/);
});

test('usage: --staging-dir is validated for EVERY mode, the staging-free verbs included', async (t) => {
  const { base, tmp } = scratch(t, 'stage-usage-status-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  // An unprovable leftover in TMPDIR: a staging-free verb must neither touch it nor sweep at all.
  fs.mkdirSync(path.join(tmp, '.migrate-stage-not-a-pid'));
  const missingStagingDir = path.join(base, 'no-such-staging-dir');

  // Before the split, `runMigrate` validated `--staging-dir` for EVERY mode (run-staging.js's old
  // `prepareStaging` ran `checkStagingDir` before its `stagesInRun` gate). The split keeps exactly
  // that: `checkStagingOption` runs at the top of `runMigrate`, for every mode, and scans nothing --
  // only the SWEEP moved later. So `--status` (which stages nothing) still refuses exit 2 here.
  for (const verb of ['status', 'rollback', 'finalize', 'backup', 'restore']) {
    const out = await runMigrate({ home, verb, stagingDir: missingStagingDir });
    assert.equal(out.exitCode, 2, `${verb}: ${out.refusals.join('; ')}`);
    assert.match(out.refusals.join('; '), /--staging-dir does not exist/, `${verb} names the missing directory`);
    assert.deepEqual(out.staleStaging, [], `${verb} swept nothing`);
  }
  assert.equal(fs.existsSync(path.join(tmp, '.migrate-stage-not-a-pid')), true, 'the leftover is untouched');
});

// ------------------------------------------------------------------------------------------------
// one bounded real-process concurrency check: churners staging in one TMPDIR, the parent scanning it
// ------------------------------------------------------------------------------------------------

// A child that owns a dry run's root in a loop: create -> stage -> drop. It inherits TMPDIR, so its
// roots land in the test's private temp dir beside the parent's scans.
const CHURN_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  'const { createRunStaging } = require(process.argv[1]);',
  'const home = process.argv[2];',
  'const iterations = Number(process.argv[3]);',
  'for (let i = 0; i < iterations; i += 1) {',
  '  const result = { dryRun: true, staging: null };',
  '  const staging = createRunStaging({ options: { home }, result, fs, log: () => {} });',
  "  const dir = staging.stageDir('census-stage');",
  "  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(4096));",
  '  staging.drop();',
  '}',
].join('');

test('concurrency: concurrent dry-run lifecycles in one TMPDIR produce zero exit-1 staging refusals', async (t) => {
  const { base, tmp } = scratch(t, 'stage-concurrency-');
  const home = path.join(base, 'home');
  const scanHome = path.join(base, 'scan-home');
  fs.mkdirSync(home);
  fs.mkdirSync(scanHome);

  const children = [];
  for (let i = 0; i < 3; i += 1) {
    children.push(childProcess.spawn(process.execPath, ['-e', CHURN_SCRIPT, MODULE, home, '60'], { stdio: ['ignore', 'ignore', 'pipe'] }));
    children[i].stderrText = '';
    children[i].stderr.on('data', (chunk) => { children[i].stderrText += chunk; });
  }
  t.after(() => { for (const child of children) child.kill('SIGKILL'); });

  // The parent scans the SAME temp dir the churners stage in: an unprovable candidate here is exactly
  // what used to make a run exit 1.
  let refusals = 0;
  let scans = 0;
  const deadline = Date.now() + 30000;
  while (children.some((child) => child.exitCode === null && child.signalCode === null) && Date.now() < deadline) {
    scans += 1;
    const sweep = sweepStaleStaging({ options: { home: scanHome }, result: { dryRun: true }, fs, log: () => {} });
    if (!sweep.ok) refusals += 1;
    await new Promise((resolve) => { setImmediate(resolve); });
  }

  const outcomes = await Promise.all(children.map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode, stderr: child.stderrText });
    else child.on('exit', (code, signal) => resolve({ code, signal, stderr: child.stderrText }));
  })));

  for (const outcome of outcomes) assert.equal(outcome.code, 0, `a churner exited cleanly: ${JSON.stringify(outcome)}`);
  assert.ok(scans > 0, 'the parent scanned the shared temp dir at least once');
  assert.equal(refusals, 0, `${refusals} of ${scans} scans refused a concurrent run's root`);
});

// ------------------------------------------------------------------------------------------------
// Fail closed wherever ownership cannot be established, and bind the removal to a directory
// no other user can replace. (Shared system temp scope only; --home/--staging-dir are unchanged.)
// ------------------------------------------------------------------------------------------------

// The identity seam: the platform cannot name the current user, so NO shared-temp directory may be
// reclaimed -- not even with a trusted marker whose pid is gone.
for (const [label, seam] of [
  ['the platform is win32', { isWindows: () => true }],
  ['the identity seam throws', { isWindows: () => false, currentUserKeySync: () => { throw new Error('no user key on this platform'); } }],
]) {
  test(`ownership unverifiable (${label}) leaves a temp root alone, never read`, (t) => {
    const { base, tmp } = scratch(t, 'stage-temp-noid-');
    const home = path.join(base, 'home');
    fs.mkdirSync(home);
    const name = `${STAGE_DIR_PREFIX}${deadPid()}-NoId01`;
    const dir = mkRoot(path.join(tmp, name));
    fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(16));
    writeMarker(dir, deadPid()); // even a trusted dead marker does not help: identity is checked first

    const read = [];
    const lines = [];
    const fsImpl = {
      ...fs,
      readdirSync: (d, ...rest) => { read.push(path.resolve(String(d))); return fs.readdirSync(d, ...rest); },
    };
    const sweep = sweepStaleStaging({ options: { home, verb: 'apply' }, fsImpl, platformSeam: seam, log: (line) => lines.push(line) });

    assert.equal(sweep.ok, true, JSON.stringify(sweep));
    assert.deepEqual(sweep.entries, [{ name, bytes: null, action: 'left', reason: 'ownership-unverifiable' }]);
    assert.equal(fs.existsSync(dir), true, 'the root is left untouched');
    assert.deepEqual(fs.readdirSync(dir).sort(), [OWNER_MARKER, 'payload.bin'], 'and its contents are untouched');
    assert.equal(read.includes(path.resolve(dir)), false, 'the seam never read the directory');
    assert.match(lines.join('\n'), /left for manual cleanup/);
  });
}

test('a temp root with group/other bits is not a PRIVATE root, so it is left', (t) => {
  const { base, tmp } = scratch(t, 'stage-temp-loose-mode-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-Loose01`;
  const dir = mkRoot(path.join(tmp, name), 0o755); // owner-only is required; 0755 is not
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(8));
  writeMarker(dir, deadPid());

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fs }), null);
  assert.equal(fs.existsSync(dir), true, 'left: a world/group-readable root is not provably ours to remove');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'candidate-not-owner-only' }]);
});

test('a temp root owned by another user is left', (t) => {
  const { base, tmp } = scratch(t, 'stage-temp-other-uid-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-Other01`;
  const dir = mkRoot(path.join(tmp, name));
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(8));
  writeMarker(dir, deadPid());

  // Simulate another owner through the lstat seam: the directory reads a foreign uid (mode stays 0700,
  // so the ONLY failing condition is ownership).
  const real = fs.lstatSync(dir);
  const foreign = {
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
    uid: real.uid + 1,
    mode: 0o40700,
    dev: real.dev,
    ino: real.ino,
  };
  const fsImpl = {
    ...fs,
    lstatSync: (p, ...rest) => (path.resolve(String(p)) === path.resolve(dir) ? foreign : fs.lstatSync(p, ...rest)),
  };

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fsImpl }), null);
  assert.equal(fs.existsSync(dir), true, 'left: this run does not own the directory');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'candidate-not-owner-only' }]);
});

test('a temp root under a NON-sticky, group/other-writable parent is left (parent-not-safe)', (t) => {
  const { base, tmp } = scratch(t, 'stage-parent-open-');
  fs.chmodSync(tmp, 0o777); // a shared parent with no sticky bit: another user could swap the name
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-Open01`;
  const dir = mkRoot(path.join(tmp, name));
  writeMarker(dir, deadPid());

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fs }), null);
  assert.equal(fs.existsSync(dir), true, 'left: the parent does not bind the name to this user');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'parent-not-safe' }]);
});

test('the SAME root under a STICKY parent is reclaimed', (t) => {
  const { base, tmp } = scratch(t, 'stage-parent-sticky-');
  fs.chmodSync(tmp, 0o1777); // the classic shared temp dir: sticky, so only the owner may swap the entry
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-Sticky01`;
  const dir = mkRoot(path.join(tmp, name));
  writeMarker(dir, deadPid());

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fs }), null);
  assert.equal(fs.existsSync(dir), false, 'reclaimed: private root + sticky parent + dead marker');
  assert.deepEqual(result.staleStaging.map((entry) => `${entry.name} ${entry.action}`), [`${name} removed`]);
});

test('a run always cleans up its OWN private staging root (create, stage, drop)', (t) => {
  const { base, tmp } = scratch(t, 'stage-own-drop-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);

  const result = { dryRun: true, staging: null };
  const staging = createRunStaging({ options: { home }, result, fsImpl: fs, log: () => {} });
  const child = staging.stageDir('census-stage');
  const root = result.staging.dir;
  assert.ok(root && fs.existsSync(root), 'the run owns a private root');
  assert.match(path.basename(root), new RegExp(`^${escapeRe(STAGE_DIR_PREFIX)}${process.pid}-`), 'named for this run');
  fs.writeFileSync(path.join(child, 'payload.bin'), 'staged\n');

  staging.drop();
  assert.equal(fs.existsSync(root), false, 'the run removes its own root');
  assert.deepEqual(fs.readdirSync(tmp), [], 'and leaves nothing behind');
});

// ------------------------------------------------------------------------------------------------
// The whole PATH TO THE ROOT must bind the name to us. A sticky directory's OWNER may still
// rename its entries (inode(7)), so a sticky parent/ancestor owned by ANY other account is refused.
// Every fixture is metadata-only or a real private dir the test created; no live user is touched.
// ------------------------------------------------------------------------------------------------

// A synthetic directory STAT, shaped like `lstatSync` output: only the fields run-staging reads.
function fakeStat({ uid, mode, link = false }) {
  return {
    isDirectory: () => !link,
    isFile: () => false,
    isSymbolicLink: () => link,
    uid,
    mode: (0o40000 | mode) >>> 0,
    dev: 0,
    ino: 0,
  };
}

// An lstat seam that answers the given absolute paths with synthetic stats (a value of `null` means
// "lstat throws here") and delegates every other path to the real fs, so the walk still ends at the real
// `/`. `spec` is a list of `[absPath, statOrNull]`.
function metaSeam(spec = []) {
  const byPath = new Map(spec.map(([p, s]) => [path.resolve(p), s]));
  return {
    ...fs,
    lstatSync: (p, ...rest) => {
      const key = path.resolve(String(p));
      if (byPath.has(key)) {
        const s = byPath.get(key);
        if (s === null) {
          const err = new Error(`EACCES: permission denied, lstat '${key}'`);
          err.code = 'EACCES';
          throw err;
        }
        return s;
      }
      return fs.lstatSync(p, ...rest);
    },
  };
}

// A private `TMPDIR` fixture with an EXTRA ancestor directory between the run's temp dir and the scratch
// base, so a test can make the ancestor (not the immediate parent) unsafe. `outer` is 0700/ours by
// default; the caller mutates it (chmod) or shadows it through a seam.
function ancestorScratch(t, prefix) {
  const { base } = scratch(t, prefix);
  const outer = path.join(base, 'outer');
  fs.mkdirSync(outer, { mode: 0o700 });
  fs.chmodSync(outer, 0o700);
  const tmp = path.join(outer, 'tmp');
  fs.mkdirSync(tmp, { mode: 0o700 });
  fs.chmodSync(tmp, 0o700);
  process.env.TMPDIR = tmp;
  return { base, outer, tmp };
}

test('a sticky parent owned by a FOREIGN account is not safe -- left, parent-not-safe, candidate unread', (t) => {
  const { base, tmp } = scratch(t, 'stage-sticky-foreign-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-SF01`;
  const dir = mkRoot(path.join(tmp, name));
  const payload = path.join(dir, 'payload.bin');
  fs.writeFileSync(payload, Buffer.alloc(8));
  writeMarker(dir, deadPid());

  // Sticky 01777, but the OWNER is another account: inode(7) still lets that owner rename entries, so
  // the sticky bit alone is not proof. The candidate root itself is a real 0700 dir we own.
  const fsImpl = metaSeam([[tmp, fakeStat({ uid: Number(currentUid()) + 1, mode: 0o1777 })]]);

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fsImpl }), null);
  assert.equal(fs.existsSync(dir), true, 'left: a foreign-owned sticky parent does not bind the name to us');
  assert.equal(fs.existsSync(payload), true, 'the candidate was never read or sized');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'parent-not-safe' }]);
});

test('a sticky parent owned by ROOT under safe ancestors is reclaimed', (t) => {
  const { base, tmp } = scratch(t, 'stage-sticky-root-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-SR01`;
  const dir = mkRoot(path.join(tmp, name));
  writeMarker(dir, deadPid());

  // A root-owned sticky parent (the conventional shared temp shape) with the real, private ancestors
  // above it: every component binds, so the dead-marker root is reclaimed.
  const fsImpl = metaSeam([[tmp, fakeStat({ uid: 0, mode: 0o1777 })]]);

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fsImpl }), null);
  assert.equal(fs.existsSync(dir), false, 'reclaimed: private root + root-owned sticky parent + dead marker');
  assert.deepEqual(result.staleStaging.map((entry) => `${entry.name} ${entry.action}`), [`${name} removed`]);
});

test('a sticky parent owned by THIS user is reclaimed', (t) => {
  const { base, tmp } = scratch(t, 'stage-sticky-self-');
  fs.chmodSync(tmp, 0o1777);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-SS01`;
  const dir = mkRoot(path.join(tmp, name));
  writeMarker(dir, deadPid());

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fs }), null);
  assert.equal(fs.existsSync(dir), false, 'reclaimed: our own sticky temp dir binds the name to us');
  assert.deepEqual(result.staleStaging.map((entry) => `${entry.name} ${entry.action}`), [`${name} removed`]);
});

test('a safe parent whose ANCESTOR is group/other-writable without sticky is left', (t) => {
  const { base, outer, tmp } = ancestorScratch(t, 'stage-anc-open-');
  fs.chmodSync(outer, 0o777); // non-sticky world-writable ancestor: another user could swap the chain
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-AO01`;
  const dir = mkRoot(path.join(tmp, name));
  writeMarker(dir, deadPid());

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fs }), null);
  assert.equal(fs.existsSync(dir), true, 'left: a writable non-sticky ANCESTOR does not bind the chain');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'parent-not-safe' }]);
});

test('an ancestor that is sticky but owned by a foreign account is left', (t) => {
  const { base, outer, tmp } = ancestorScratch(t, 'stage-anc-sticky-foreign-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-AS01`;
  const dir = mkRoot(path.join(tmp, name));
  writeMarker(dir, deadPid());

  const fsImpl = metaSeam([[outer, fakeStat({ uid: Number(currentUid()) + 1, mode: 0o1777 })]]);

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fsImpl }), null);
  assert.equal(fs.existsSync(dir), true, 'left: a foreign sticky ancestor can rename our entry');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'parent-not-safe' }]);
});

test('an ancestor that cannot be lstat-ed is left', (t) => {
  const { base, outer, tmp } = ancestorScratch(t, 'stage-anc-unreadable-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const name = `${STAGE_DIR_PREFIX}${deadPid()}-AU01`;
  const dir = mkRoot(path.join(tmp, name));
  writeMarker(dir, deadPid());

  const fsImpl = metaSeam([[outer, null]]); // lstat throws here

  const result = { dryRun: false };
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fsImpl }), null);
  assert.equal(fs.existsSync(dir), true, 'left: an unreadable ancestor is ambiguous, never trusted');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'parent-not-safe' }]);
});

test('the conventional system-temp shape (root 01777 under root 0755 /) passes the safe-path rule', () => {
  const ownerKey = currentUid();
  // A pure-metadata `/tmp`-shaped path: a root-owned sticky dir directly under the real root.
  const fakeTmp = path.join(path.parse(process.cwd()).root, `meta-${process.pid}`);
  const seam = metaSeam([[fakeTmp, fakeStat({ uid: 0, mode: 0o1777 })]]);
  const verdict = pathBindsToOwner(fakeTmp, ownerKey, seam);
  assert.equal(verdict.ok, true, `root-owned sticky under a root-owned / must bind (${JSON.stringify(verdict)})`);
  // And the component rule directly: root 0755 is safe, root 0777 without sticky is not.
  assert.equal(componentBindsToOwner(fakeStat({ uid: 0, mode: 0o755 }), ownerKey), true);
  assert.equal(componentBindsToOwner(fakeStat({ uid: 0, mode: 0o777 }), ownerKey), false);
  assert.equal(componentBindsToOwner(fakeStat({ uid: 0, mode: 0o1777 }), ownerKey), true);
  assert.equal(componentBindsToOwner(fakeStat({ uid: Number(ownerKey) + 1, mode: 0o1777 }), ownerKey), false);
});

test('the real system temp path passes the safe-path rule (metadata only, no writes)', (t) => {
  if (process.platform === 'win32') {
    t.skip('win32: no POSIX uid to read');
    return;
  }
  const tmpPath = os.tmpdir();
  let st;
  try {
    st = fs.lstatSync(tmpPath);
  } catch {
    t.skip(`os.tmpdir() ${tmpPath} is unreadable`);
    return;
  }
  if (!(String(st.uid) === '0' && (st.mode & 0o1000) !== 0)) {
    t.skip(`os.tmpdir() ${tmpPath} is not the conventional root-owned sticky temp (uid ${st.uid})`);
    return;
  }
  const verdict = pathBindsToOwner(tmpPath, currentUid(), fs);
  assert.equal(verdict.ok, true, `the conventional system temp chain must bind (${JSON.stringify(verdict)})`);
});
