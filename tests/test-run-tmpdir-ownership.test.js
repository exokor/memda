'use strict';

// The runner owns its test temp. Each runner invocation creates ONE short root (ONE alphanumeric
// prefix character plus six random characters, under ONE private per-user parent,
// `/tmp/ctmruns<uid>` -> realpath `/private/tmp/ctmruns501` -- NOT a long mkdtemp name,
// which is what made the first revision fail 24 files on macOS's 104-byte sun_path) and
// re-points TMPDIR/TMP/TEMP at it, so every child's temp file lands in the tree the
// runner already deletes.
//
// a probe child reports a root under realpath(RUN_TMP_PARENT), realpath(HOME)
// starting with it, and CTM_TEST_HOST_TMPDIR equal to the PARENT's os.tmpdir()
// (the host-wide dir the runner remembered first).
// inside that child, byteLength(realpath(os.tmpdir())) + 55 <= 103 (the
// worst in-repo socket name is 55 bytes: tests-e2e/host-registry.test.js:25).
// new HostSlotBroker() in a runner child resolves to
// <CTM_TEST_HOST_TMPDIR>/ctm-memda-test-slots -- host-shared state must not
// follow the child's disposable TMPDIR.
// the sweep reclaims a root whose owner is dead and keeps one whose owner is
// alive; real processes prove the liveness check, and no test here sleeps.
// HERMETICITY_KEYS.length === 28.
// the sweep's whole liveness check is ONE batched `ps` (never one spawn per
// root) whose answer is byte-identical to the single-pid processStart.
// the dedicated parent is PRIVATE PER USER: created 0700 and owned by this
// uid, and an existing parent that is a symlink, another uid's, or looser
// than 0700 is REFUSED (thrown, naming the path and what was found), never
// followed and never repaired -- a shared 01777 parent is the bug this fix
// removes (client-config-lock refuses a current-UID group/other-writable dir).
// a DEAD root containing read-only directories is still reclaimed (the retry
// that makes the 974-root pileup impossible).
// pre-fix roots left directly in the host tmp dir are still reaped, but at
// most once per marker interval -- never by readdir'ing the whole /tmp.
// that transition reap is SLICED (budget + removal cap): an incomplete pass
// writes no marker and the next start resumes it, so no start pays 110 s.
// MIXED VERSION: a new root's name is `N` + 6 (seven characters), which the
// legacy six-character grammar an already-running older client selects with can
// never match -- so that client cannot see, probe or delete a root this tree
// created. This tree still accepts BOTH shapes, so a comparable dead root of
// either format is reclaimable by the current sweep.
//
// Every run root this file creates is a canonical short temp root removed by t.after;
// the sweep cases run against a per-test scratch directory, never the real /tmp. The
// refusal cases inject a scratch parent too: the real `/tmp/ctr-<uid>` is never
// chmod'ed, replaced by a symlink, or otherwise touched by a test.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript } = require('../packages/shared/repo-root');
const { spawn, spawnSync } = require('node:child_process');
const test = require('node:test');

const REPO_ROOT = path.resolve(__dirname, '..');
const {
  HERMETICITY_KEYS,
  RUN_TMP_PARENT,
  RUN_TMP_PARENT_MODE,
  RUN_TMP_PARENT_UNSAFE,
  RUN_TMP_PREFIX,
  RUN_TMP_DIR_RE,
  RUN_TMP_ORPHAN_AGE_MS,
  RUN_TMP_LEGACY_PREFIX,
  RUN_TMP_LEGACY_RE,
  RUN_TMP_LEGACY_INTERVAL_MS,
  RUN_TMP_LEGACY_BUDGET_MS,
  RUN_TMP_LEGACY_MAX_REMOVALS,
  LEAKED_TEST_TMP_MIN_AGE_MS,
  buildHermeticTestEnv,
  adoptRunTmpRoot,
  createRunTmpRoot,
  ensureRunTmpParent,
  runTmpLocation,
  sweepDeadRunRoots,
  sweepLegacyRunRoots,
  isRunTmpRoot,
} = require('../tools/lib-test-env.js');
const { processStart, processStarts, pidScope, samePidScope } = require('../tools/test-broker-context.js');
const { loadOrBuildGraph, defaultCachePath, impactCacheDir } = require('../tools/test-impact-graph.js');
const { defaultImpactCacheDir, pruneStaleImpactCaches } = require('../tools/test-impact-graph-cache.js');
const { cachePathForBase } = require('../tools/test-plan.js');
const { PRUNE_STAMP_NAME } = require('../tools/impact-cache-prune.js');

function assertShortRunRoot(root, label) {
  assert.equal(path.dirname(root), fs.realpathSync(RUN_TMP_PARENT), `${label}: canonical temp parent`);
  const name = path.basename(root);
  assert.match(name, RUN_TMP_DIR_RE, `${label}: bounded run-root name`);
  assert.equal(name.length, 1 + 6, `${label}: one prefix byte + six random characters`);
  assert.equal(name.startsWith(RUN_TMP_PREFIX), true, `${label}: the mixed-version prefix`);
}

function makeScratch(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// The probe children run with the real hermetic child env, whose NODE_OPTIONS
// preload the env/tripwire guards; those guards write their own lines to stdout
// (e.g. `[test-env-guard] ...`), so the probe value is emitted on stderr behind a
// marker and parsed out, never taken as "the whole stream".
function runProbe(source, env, { cwd = REPO_ROOT } = {}) {
  const result = spawnSync(process.execPath, ['-e', source], { env, cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `probe child exited ${result.status}: ${result.stderr || result.error}`);
  return result;
}

function probeStderrValue(result, marker) {
  const line = String(result.stderr || '').split('\n').find((row) => row.startsWith(`${marker}=`));
  assert.ok(line, `probe child printed no ${marker}= line; stderr was:\n${result.stderr}`);
  return line.slice(marker.length + 1).trim();
}

// A run root this process owns and the test removes: the same call the runners make.
function makeOwnedRunRoot(t) {
  const root = createRunTmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('createRunTmpRoot() is a canonical short temp root, mode 0700, owned on disk', (t) => {
  const root = makeOwnedRunRoot(t);

  assertShortRunRoot(root, 'run root');
  assert.equal(root, fs.realpathSync(root), 'the run root handed to callers must be the realpath form');
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  const stamp = JSON.parse(fs.readFileSync(path.join(root, 'owner.json'), 'utf8'));
  assert.deepEqual(Object.keys(stamp).sort(), ['owner', 'runRootOwnerVersion']);
  assert.equal(stamp.runRootOwnerVersion, 1);
  const owner = stamp.owner;
  assert.deepEqual(Object.keys(owner).sort(), ['pid', 'pidScope', 'start']);
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.start, processStart(process.pid), 'owner.json must carry THIS process as its owner');
  // The record names the DOMAIN the pid was observed in, from the canonical helper --
  // a bare pid is not identity across PID namespaces, so a sweeper in another namespace
  // must be able to tell that this record is not its own.
  assert.equal(owner.pidScope, pidScope(), 'owner.json must carry THIS process\'s PID-namespace domain');
});

test('buildHermeticTestEnv points TMPDIR/TMP/TEMP inside the runner\'s run root and keeps the HOST tmpdir (parent-computed) beside it', (t) => {
  const root = makeOwnedRunRoot(t);
  const baseEnv = { ...process.env, TMPDIR: root, TMP: root, TEMP: root };
  delete baseEnv.CTM_TEST_HOST_TMPDIR;
  const env = buildHermeticTestEnv({ project: 'ctm', tmpRoot: root, baseEnv });

 // Row-3-class fix: TMPDIR/TMP/TEMP are now a PER-FILE directory one
 // level INSIDE the run root, never the run root itself -- so a test file's temp
 // sweep can only see what its own file created. The run root still owns the tree.
  assert.equal(path.dirname(env.TMPDIR), root);
  assert.notEqual(env.TMPDIR, root);
  assert.equal(env.TMP, env.TMPDIR);
  assert.equal(env.TEMP, env.TMPDIR);
  assert.equal(fs.statSync(env.TMPDIR).isDirectory(), true, 'the per-file TMPDIR is created');
  assert.equal(isRunTmpRoot(env.TMPDIR), true, 'a per-file TMPDIR is still inside an adopted run root');
 // Computed from the PARENT, before the override: a parent with no CTM_TEST_HOST_TMPDIR
 // of its own gets this process's os.tmpdir(), never the run root just set.
  assert.equal(env.CTM_TEST_HOST_TMPDIR, os.tmpdir());
  assert.notEqual(path.resolve(env.CTM_TEST_HOST_TMPDIR), path.resolve(root));
  assert.equal(env.CTM_TEST_TMP_ROOT, root);
 // HOME is a DESCENDANT of the run root now (Bazel's TEST_TMPDIR model).
  assert.ok(fs.realpathSync(env.HOME).startsWith(root), `HOME ${env.HOME} is not under TMPDIR ${root}`);
});

test('CTM_TEST_HOST_TMPDIR is inherited from the caller, never re-derived from the run root', (t) => {
  const root = makeOwnedRunRoot(t);
  const hostTmp = makeScratch('runroot-host-tmp-');
  t.after(() => fs.rmSync(hostTmp, { recursive: true, force: true }));
  const env = buildHermeticTestEnv({
    project: 'ctm',
    tmpRoot: root,
    baseEnv: { ...process.env, CTM_TEST_HOST_TMPDIR: hostTmp, TMPDIR: root },
  });

  assert.equal(env.CTM_TEST_HOST_TMPDIR, hostTmp);
  assert.equal(path.dirname(env.TMPDIR), root);
});

// Row 3 class fix. The installer suite failed ~1 run in 10 because every
// file of a run shared the run root as its TMPDIR: a sibling file's brief
// `mkdtempSync(path.join(os.tmpdir(), '.migrate-stage-'))` was a candidate for THIS
// file's stale-staging sweep, and the refusal (`cannot prove ... is stale`) named a
// directory the sibling was still using. One TMPDIR per test file, inside the same run
// root, removes the class without moving where temp files land.
test('row-3-class fix: two test files of one run get DIFFERENT TMPDIRs, both inside the one run root', (t) => {
  const root = makeOwnedRunRoot(t);
  const baseEnv = { ...process.env, TMPDIR: root, TMP: root, TEMP: root };
  delete baseEnv.CTM_TEST_HOST_TMPDIR;
  const fileA = path.join(root, 'fixture-ctm-aaaaaaaaaaaaaaaa-a1');
  const fileB = path.join(root, 'fixture-ctm-bbbbbbbbbbbbbbbb-a1');

  const envA = buildHermeticTestEnv({ project: 'ctm', tmpRoot: fileA, baseEnv });
  const envB = buildHermeticTestEnv({ project: 'ctm', tmpRoot: fileB, baseEnv });

  assert.notEqual(envA.TMPDIR, envB.TMPDIR, 'a sibling file must not share this file\'s TMPDIR');
  for (const [label, dir] of [['A', envA.TMPDIR], ['B', envB.TMPDIR]]) {
    assert.equal(path.dirname(dir), root, `${label}: the per-file TMPDIR stays inside the run root`);
    assert.equal(isRunTmpRoot(dir), true, `${label}: still recognised as inside a run root (no nested root)`);
 // The one observable a stale-staging sweep uses: a directory this file creates is
 // invisible to the other file's os.tmpdir().
    assert.deepEqual(fs.readdirSync(dir), [], `${label}: a fresh per-file TMPDIR is empty`);
  }
  assert.deepEqual(fs.readdirSync(envA.TMPDIR), [], 'A sees nothing B created');
  fs.mkdirSync(path.join(envB.TMPDIR, '.migrate-stage-abcdef'));
  assert.deepEqual(fs.readdirSync(envA.TMPDIR), [], 'B\'s staging dir is invisible from A');
  assert.deepEqual(fs.readdirSync(envB.TMPDIR), ['.migrate-stage-abcdef']);

 // The run root is still ONE tree, removed whole: the per-file directories go with it.
  assert.equal(fs.existsSync(envA.TMPDIR), true);
  assert.equal(fs.existsSync(envB.TMPDIR), true);
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(fs.existsSync(envA.TMPDIR), false, 'removing the run root removes the per-file TMPDIR');
  assert.equal(fs.existsSync(envB.TMPDIR), false, 'removing the run root removes the per-file TMPDIR');
});

test('a probe child launched with the built env reports a per-file TMPDIR inside the run root, a HOME under it, the parent host tmpdir, and headroom for the 55-byte socket', (t) => {
  const root = makeOwnedRunRoot(t);
  const baseEnv = { ...process.env, TMPDIR: root, TMP: root, TEMP: root };
  delete baseEnv.CTM_TEST_HOST_TMPDIR;
  const env = buildHermeticTestEnv({ project: 'ctm', tmpRoot: root, baseEnv });

  const result = runProbe(
    'const os = require("node:os"); const fs = require("node:fs");'
    + 'process.stderr.write("PROBE_TMPDIR=" + fs.realpathSync(os.tmpdir()) + "\\n");'
    + 'process.stderr.write("PROBE_HOME=" + fs.realpathSync(os.homedir()) + "\\n");'
    + 'process.stderr.write("PROBE_HOST_TMPDIR=" + process.env.CTM_TEST_HOST_TMPDIR + "\\n");',
    env,
  );

  const childTmp = probeStderrValue(result, 'PROBE_TMPDIR');
  const childHome = probeStderrValue(result, 'PROBE_HOME');
 // The child's os.tmpdir() is the PER-FILE directory one level inside the run root
 // (row-3-class fix) and it is real on disk.
  assert.equal(path.dirname(childTmp), fs.realpathSync(root));
  assert.notEqual(childTmp, fs.realpathSync(root));
  assert.equal(fs.statSync(childTmp).isDirectory(), true, 'the child\'s TMPDIR exists');
  assert.equal(isRunTmpRoot(childTmp), true, 'the child\'s TMPDIR is inside an adopted run root');
 // HOME is a descendant of the run root, and the run root is what the parent removes.
  assert.ok(childHome.startsWith(root), `child HOME ${childHome} is not under the run root ${root}`);
  assert.equal(probeStderrValue(result, 'PROBE_HOST_TMPDIR'), os.tmpdir());
 // The whole reason the run root is short and dash-free (one byte of prefix,
 // no separator added anywhere else) -- and the per-file directory is a short digest
 // appended to it, never the fixture directory's name.
  assert.ok(
    Buffer.byteLength(childTmp) + 55 <= 103,
    `${Buffer.byteLength(childTmp)} + 55 leaves no sun_path headroom`,
  );
});

test('the parity key contract carries 28 keys and the four temp keys are set', () => {
  assert.equal(HERMETICITY_KEYS.length, 28);
  for (const key of ['TMPDIR', 'TMP', 'TEMP', 'CTM_TEST_HOST_TMPDIR']) {
    assert.ok(HERMETICITY_KEYS.includes(key), `HERMETICITY_KEYS is missing ${key}`);
  }
});

// The slot broker is host-wide -- one directory shared by every
// runner process on the host. Under a hermetic child os.tmpdir() is the disposable run
// root, so a broker that still used it would stop coordinating across runs. The probe
// asserts the COMPUTED path only; it never touches the real host broker dir
// (CTM_TEST_HOST_TMPDIR is a scratch dir here).
test('a hermetic child constructing HostSlotBroker() with no dir resolves it under CTM_TEST_HOST_TMPDIR', (t) => {
  const root = makeOwnedRunRoot(t);
  const hostTmp = makeScratch('runroot-broker-host-');
  t.after(() => fs.rmSync(hostTmp, { recursive: true, force: true }));
  const env = buildHermeticTestEnv({
    project: 'ctm',
    tmpRoot: root,
    baseEnv: { ...process.env, CTM_TEST_HOST_TMPDIR: hostTmp, TMPDIR: root },
  });

  const brokerPath = binScript('test-slot-broker.js', __dirname);
  const result = runProbe(
    `const { HostSlotBroker } = require(${JSON.stringify(brokerPath)});\n`
    + 'process.stderr.write("PROBE_BROKER_DIR=" + new HostSlotBroker().dir + "\\n");\n'
    + 'process.exit(0);',
    env,
  );

  assert.equal(
    probeStderrValue(result, 'PROBE_BROKER_DIR'),
    path.join(hostTmp, 'ctm-memda-test-slots'),
  );
 // The child's own os.tmpdir() is the run root -- which is exactly why the broker
 // must not use it.
  assert.equal(path.join(hostTmp, 'ctm-memda-test-slots').startsWith(root), false);
});

// (meta): a SIGKILLed runner runs no exit hook, so the sweep is the ONLY thing
// that reclaims its root. Proved against real processes and real filesystem state: the
// dead owner is a child this test really spawned and really SIGKILLed (never a sleep --
// the test waits on 'exit'), the live owner is this process itself.
test('sweepDeadRunRoots reclaims a dead owner\'s root and keeps a live owner\'s', async (t) => {
  const scratch = makeScratch('runroot-sweep-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

 // A child that reports its OWN (pid, start, scope), then blocks until we kill it.
  const probe = spawn(
    process.execPath,
    ['-e', `const { processStart, pidScope } = require(${JSON.stringify(binScript('test-broker-context.js', __dirname))});`
      + 'process.stdout.write(JSON.stringify({ pid: process.pid, start: processStart(process.pid), pidScope: pidScope() }) + "\\n");'
      + 'setInterval(() => {}, 1000);'],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  t.after(() => { try { probe.kill('SIGKILL'); } catch { /* expected: already exited */ } });
  const deadOwner = await new Promise((resolve, reject) => {
    let buffer = '';
    probe.stdout.on('data', (chunk) => {
      buffer += chunk;
      const line = buffer.split('\n')[0];
      if (buffer.includes('\n')) resolve(JSON.parse(line));
    });
    probe.on('error', reject);
  });
  assert.ok(deadOwner.start, 'the probe child reported no process start -- ps is unavailable in this environment');
  probe.kill('SIGKILL');
  await new Promise((resolve) => {
    if (probe.exitCode !== null || probe.signalCode !== null) resolve();
    else probe.once('exit', resolve);
  });

  const writeRoot = (name, owner) => {
    const dir = path.join(scratch, name);
    fs.mkdirSync(path.join(dir, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'inner', 'fixture.txt'), 'leaked\n');
    if (owner) fs.writeFileSync(path.join(dir, 'owner.json'), `${JSON.stringify(runOwnerEnvelope({ pidScope: pidScope(), ...owner }))}\n`);
    return dir;
  };
 // Both records name THIS process's domain (D1): the sweep probes a pid only when
 // samePidScope proves the record is ours, so a fixture meant to be authoritative says so.
  const deadRoot = writeRoot('DEAD01', { ...deadOwner, pidScope: pidScope() });
  const liveRoot = writeRoot('LIVE01', { pid: process.pid, start: processStart(process.pid), pidScope: pidScope() });
 // No owner.json at all and younger than the 24 h floor: a run merely mid-startup survives.
  const youngRoot = writeRoot('YONG01', null);
 // A directory in the same parent that is not a run root at all.
  const unrelated = path.join(scratch, 'not-a-run-root');
  fs.mkdirSync(unrelated, { recursive: true });

  const { removed, kept } = sweepDeadRunRoots({ parent: scratch });

  assert.deepEqual(removed, [deadRoot], `exactly the dead owner's root should be reclaimed, removed=${removed}`);
  assert.equal(fs.existsSync(deadRoot), false, 'the dead owner\'s root should be gone, nested tree and all');
  assert.ok(fs.existsSync(liveRoot), 'a live owner\'s root must be kept');
  assert.ok(fs.existsSync(youngRoot), 'an owner-less root younger than 24 h must be kept');
  assert.ok(fs.existsSync(unrelated), 'a non-run-root directory must never be touched');
  assert.deepEqual([...kept].sort(), [liveRoot, youngRoot].sort());
});

test('a root with NO owner.json is reclaimed only after the 24 h floor, and a missing parent is a no-op', (t) => {
  const scratch = makeScratch('runroot-sweep-old-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const staleRoot = path.join(scratch, 'STAL01');
  fs.mkdirSync(staleRoot, { recursive: true });
  const old = (Date.now() - (RUN_TMP_ORPHAN_AGE_MS + (60 * 60 * 1000))) / 1000;
  fs.utimesSync(staleRoot, old, old);

  const freshRoot = path.join(scratch, 'FRSH01');
  fs.mkdirSync(freshRoot, { recursive: true });

  const { removed, kept } = sweepDeadRunRoots({ parent: scratch });
  assert.deepEqual(removed, [staleRoot]);
  assert.equal(fs.existsSync(staleRoot), false);
  assert.deepEqual(kept, [freshRoot]);
  assert.ok(fs.existsSync(freshRoot), 'a fresh owner-less root must survive');

  assert.deepEqual(sweepDeadRunRoots({ parent: path.join(scratch, 'does-not-exist') }), { removed: [], kept: [], complete: true });
});

test('the sweep\'s candidate grammar accepts the new `N`+6 name AND the legacy 6, and nothing else', (t) => {
  const scratch = makeScratch('runroot-sweep-names-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

 // Seven characters with no `N` prefix: no version of this code ever created that name.
  const tooLong = path.join(scratch, 'ABCDEFG');
  fs.mkdirSync(tooLong, { recursive: true });
 // A file (not a directory) with a matching name.
  const file = path.join(scratch, 'FILE01');
  fs.writeFileSync(file, '');
 // Another project's long mkdtemp name -- what the first revision shipped and what the current approach retires.
  const legacyName = path.join(scratch, 'ctm-test-run-AbCdEf');
  fs.mkdirSync(legacyName, { recursive: true });
 // The PRE-fix root shape: it belongs to the host tmp dir, not inside this parent.
  const legacyShape = path.join(scratch, 'ctrABCDEF');
  fs.mkdirSync(legacyShape, { recursive: true });

 // PRIVATE PER USER: the default parent carries this uid in its name, and the mode the
 // parent must have is the user-only one (the parent-mode checks are asserted separately below).
  assert.equal(RUN_TMP_PARENT, `/tmp/ctmruns${process.getuid()}`);
  assert.match(path.basename(RUN_TMP_PARENT), /^[A-Za-z0-9]+$/, 'alphanumeric: a project-entry decoder splits on every other character');
  assert.doesNotMatch(path.basename(RUN_TMP_PARENT), RUN_TMP_LEGACY_RE, 'the transition sweep must never match the run-root parent');
  assert.equal(RUN_TMP_PARENT_MODE, 0o700);
 // The ONE-byte mixed-version prefix, and the grammar that reads both eras.
  assert.equal(RUN_TMP_PREFIX, 'N');
  assert.match(RUN_TMP_PREFIX, /^[A-Za-z0-9]$/, 'alphanumeric only, and exactly one byte: the sun_path budget has no room for more');
  assert.equal(RUN_TMP_DIR_RE.test(`${RUN_TMP_PREFIX}ABC123`), true, 'the new `N`+6 name is a candidate');
  assert.equal(RUN_TMP_DIR_RE.test('NABC12'), true, 'a six-character name beginning with N is a legacy candidate');
  assert.equal(RUN_TMP_DIR_RE.test('abcdef'), true, 'the legacy bare-six name is still a candidate');
  assert.equal(RUN_TMP_DIR_RE.test('ABCDEFG'), false, 'seven characters with no `N` prefix are never a candidate');
  assert.equal(RUN_TMP_DIR_RE.test('NABC12-'), false, 'a non-alphanumeric byte is never a candidate');
  assert.equal(RUN_TMP_DIR_RE.test('ctrABCDEF'), false);
  assert.equal(RUN_TMP_ORPHAN_AGE_MS, 24 * 60 * 60 * 1000);
  assert.equal(RUN_TMP_LEGACY_PREFIX, 'ctr');
  assert.ok(RUN_TMP_LEGACY_RE.test('ctrABCDEF'));
  assert.equal(RUN_TMP_LEGACY_RE.test('ABCDEF'), false);
 // The dedicated parent realpaths to /private/tmp/ctmruns501 on macOS: the same directory,
 // and the one the 31-byte argument in this file's header depends on.
  assert.equal(path.dirname(makeOwnedRunRoot(t)), fs.realpathSync(RUN_TMP_PARENT));

 // Nothing above is selectable: the sweep walks the directory and keeps every entry.
  assert.deepEqual(sweepDeadRunRoots({ parent: scratch }), { removed: [], kept: [], complete: true });
  assert.ok(fs.existsSync(tooLong) && fs.existsSync(file) && fs.existsSync(legacyName) && fs.existsSync(legacyShape));

 // ... and the two names that ARE selectable really are: a fresh candidate of either
 // format is kept (an owner-less root is only reaped past the 24 h floor), never removed.
  const newShape = path.join(scratch, `${RUN_TMP_PREFIX}NW0001`);
  fs.mkdirSync(newShape, { recursive: true });
  const legacySix = path.join(scratch, 'LGCY01');
  fs.mkdirSync(legacySix, { recursive: true });
  const second = sweepDeadRunRoots({ parent: scratch });
  assert.deepEqual(second.removed, []);
  assert.deepEqual([...second.kept].sort(), [legacySix, newShape].sort(), 'both formats are candidates; neither is stale');
});

// One process-table snapshot for the whole candidate set. The pre-fix sweep
// spawned one `ps` per kept root (314 candidates = 6 202 ms measured on the shared Linux
// CI box), so this pins BOTH halves: exactly one spawn, and an answer that is
// byte-identical to the single-pid authority (a batch that silently formatted `lstart`
// differently would call every live owner stale).
test('liveness is ONE batched probe, and the batch agrees with processStart byte for byte', (t) => {
  const scratch = makeScratch('runroot-batch-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

 // The batch and the single-pid call must be the SAME answer on this host, or the sweep's
 // `current !== owner.start` comparison would reap live roots.
  assert.equal(processStarts([process.pid]).get(process.pid), processStart(process.pid));
  assert.equal(processStarts([]).size, 0, 'no candidates must not spawn anything');

  const deadPid = 2147483646; // beyond any Linux pid_max (2^22): can never be live
  const writeRoot = (name, owner) => {
    const dir = path.join(scratch, name);
    fs.mkdirSync(dir, { recursive: true });
    if (owner) fs.writeFileSync(path.join(dir, 'owner.json'), `${JSON.stringify(runOwnerEnvelope({ pidScope: pidScope(), ...owner }))}\n`);
    return dir;
  };
  const liveRoot = writeRoot('LIVE02', { pid: process.pid, start: processStart(process.pid), pidScope: pidScope() });
  const deadRoot = writeRoot('DEAD02', { pid: deadPid, start: 'Thu Jan  1 00:00:00 1970', pidScope: pidScope() });

  let spawns = 0;
  let lastPids = null;
  const counting = (pids) => { spawns += 1; lastPids = [...pids]; return processStarts(pids); };
  const { removed, kept } = sweepDeadRunRoots({ parent: scratch, processStarts: counting });

  assert.equal(spawns, 1, 'the whole sweep must cost exactly one liveness probe');
  assert.deepEqual(lastPids.sort(), [process.pid, deadPid].sort(), 'and it must name every owner-bearing candidate');
  assert.deepEqual(removed, [deadRoot]);
  assert.deepEqual(kept, [liveRoot]);
});

// ---------------------------------------------------------------------------
// D1/D2/D3: the run-root
// sweep is the second reader of a bare numeric pid, and it had the same hole the broker
// once had. A sandbox that shares the host tmp dir but NOT the host PID namespace read
// the recorded owner pid as absent (or as a REUSED pid with a different start time) and
// DELETED the live host run root.
//
// EVIDENCE BOUNDARY (no attribution claim): a private scratch repro showed this deletion
// MECHANISM end to end -- a VICTIM root whose owner was observed in a DIFFERENT pid namespace
// was removed by a sweep observing its own namespace. The two test roots that were wiped
// disappeared at the same instant, but the exact actor was never captured in a log, so this
// repro demonstrates the same mechanism without attributing those roots' removal to any
// particular process.
//
// So the owner record now names the DOMAIN its pid was observed in, and the sweep both
// PROBES and REMOVES only records it can prove are its own.
//
// Everything below runs against a per-test scratch directory, and the "current" domain is
// injected where the host's own platform would make the case trivially true: the
// three-way decision (mine / foreign / unknown) is asserted identically on macOS (no
// /proc, platform domain) and on Linux.
// ---------------------------------------------------------------------------

// A domain no Linux host can produce for this process: another boot id and another
// namespace inode. On a non-Linux host any `linux:` scope is foreign by construction.
const FOREIGN_SCOPE = 'linux:00000000-0000-0000-0000-000000000000:pid:[4026531836]';
// An INJECTED observer domain, so "mine" is provable without depending on the host's own
// /proc, boot id or platform.
const INJECTED_SCOPE = 'linux:11111111-1111-1111-1111-111111111111:pid:[4026533999]';

// A run root in the scratch parent carrying an explicit owner record.
function writeOwnedRoot(scratch, name, owner) {
  const dir = path.join(scratch, name);
  fs.mkdirSync(path.join(dir, 'inner'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'inner', 'fixture.txt'), 'run fixture\n');
  if (owner) fs.writeFileSync(path.join(dir, 'owner.json'), `${JSON.stringify(owner)}\n`);
  return dir;
}

// A probe that records every pid it was asked about, so "was this record even probed?"
// is a counted observation rather than an inference from what survived.
function recordingProbe(named) {
  return (pids) => { named.push(...pids); return processStarts(pids); };
}

// ---------------------------------------------------------------------------
// (mixed version): the scope check above protects this tree against ANOTHER
// process's namespace, but it cannot protect a NEW root from an OLDER client that is
// already running -- that client ignores `pidScope` entirely and decides deletion from a
// bare numeric pid. The name is what still separates the two eras: an older client
// selects candidates with the legacy six-character grammar, and a seven-character `N`+6
// name does not match it, so an old client cannot select, probe or delete a new root.
// Reproduced in a PRIVATE parent: an OLD client's sweep deleted a LIVE current
// root whose six-character name still matched its grammar (it ignores the newer field).
// That reproduction proves the CAPABILITY; the landing incident's own actor was never
// logged, so no specific process is blamed here. Everything below uses a PRIVATE scratch
// parent -- never the shared parent, and never a real foreign root.
// ---------------------------------------------------------------------------

// The grammar an OLDER, already-running client selects candidates with (`RUN_TMP_DIR_RE`
// before the `N` prefix existed). Pinned here as a literal on purpose: this is the other
// process's model, not something this tree may redefine.
const OLD_SIX_NAME_RE = /^[A-Za-z0-9]{6}$/;

test('a new `N`+6 root is invisible to the legacy grammar, and this tree still reclaims both formats', (t) => {
  const scratch = makeScratch('runroot-compat-mixed-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

 // A REAL root this tree just created: `N` + six random characters, mode 0700, and the
 // scope-stamped owner record (this process is alive, so it is a "live" root).
  const newRoot = createRunTmpRoot({ parent: scratch });
  t.after(() => fs.rmSync(newRoot, { recursive: true, force: true }));
  const newName = path.basename(newRoot);
  assert.equal(newName.length, 7, 'the new name is one byte longer than the legacy one');
  assert.equal(newName.startsWith(RUN_TMP_PREFIX), true);
  assert.equal(RUN_TMP_DIR_RE.test(newName), true, 'this tree can still see its own new root');
  assert.equal(OLD_SIX_NAME_RE.test(newName), false, 'the legacy grammar cannot see a new root');
  const stamp = JSON.parse(fs.readFileSync(path.join(newRoot, 'owner.json'), 'utf8'));
  assert.equal(stamp.runRootOwnerVersion, 1);
  const owner = stamp.owner;
  assert.equal(owner.pidScope, pidScope(), 'the new record is scope-stamped inside its opaque envelope');

 // Two legacy-shaped (six-character) fixtures, in the same private parent: one dead in
 // THIS domain (ours to reap) and a sentinel that is alive (never reapable).
  const legacyDead = writeOwnedRoot(scratch, 'LGCY01', { pid: DEAD_PID, start: DEAD_START, pidScope: pidScope() });
  const legacyLive = writeOwnedRoot(scratch, 'LGCY02', { pid: process.pid, start: processStart(process.pid), pidScope: pidScope() });

 // 1. Simulate the OLD client: its own candidate grammar over this private parent. It
 // selects the six-character fixtures and cannot even see the new root.
  const legacyClient = sweepDeadRunRoots({ parent: scratch, nameRe: OLD_SIX_NAME_RE });
  assert.deepEqual(legacyClient.removed, [legacyDead], 'the old grammar reaps exactly what it can name');
  assert.equal(legacyClient.kept.includes(newRoot), false, 'a new root is not a candidate for the old grammar at all');
  assert.ok(fs.existsSync(newRoot), 'so the new root survives an old client untouched');
  assert.ok(fs.existsSync(legacyLive), 'and a live legacy root is kept by it too');

 // 2. ... while THIS tree reclaims a comparable dead root in EITHER format: the current
 // sweep accepts both shapes, so a dead same-domain `N`+6 root is collected and live
 // roots of both formats stay.
  const deadNew = writeOwnedRoot(scratch, `${RUN_TMP_PREFIX}DEAD01`, { pid: DEAD_PID, start: DEAD_START, pidScope: pidScope() });
  const liveNew = createRunTmpRoot({ parent: scratch });
  t.after(() => fs.rmSync(liveNew, { recursive: true, force: true }));
  const current = sweepDeadRunRoots({ parent: scratch });
  assert.deepEqual(current.removed, [deadNew], 'a dead same-domain new-format root is reclaimed');
  assert.ok(fs.existsSync(newRoot) && fs.existsSync(liveNew), 'live new-format roots are kept');
  assert.ok(fs.existsSync(legacyLive), 'and the live legacy root is still kept');
});

test('PID scope: an owner record from another PID namespace survives the sweep with ZERO probes', (t) => {
  const scratch = makeScratch('runroot-scope-foreign-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

 // The three shapes the incident produced, all in one foreign domain:
 // 1. the SAME numeric pid as this process, observed in another namespace (a host pid);
  const samePid = writeOwnedRoot(scratch, 'FRGN01', { pid: process.pid, start: 'Sat Aug  8 00:00:00 2026', pidScope: FOREIGN_SCOPE });
 // 2. a pid that is INVISIBLE in this namespace -- the sandbox's ESRCH. The pre-fix
 // `!processIsAlive(pid)` fallback deleted exactly this one;
  const invisible = writeOwnedRoot(scratch, 'FRGN02', { pid: DEAD_PID, start: DEAD_START, pidScope: FOREIGN_SCOPE });
 // 3. the same numeric pid with a DIFFERENT start time (the pid-reuse branch).
  const reused = writeOwnedRoot(scratch, 'FRGN03', { pid: process.pid, start: DEAD_START, pidScope: FOREIGN_SCOPE });
 // ... and 4. a DEAD owner in THIS domain in the same pass, so "nothing was probed" can
 // never be satisfied by a sweep that simply stopped working.
  const ours = writeOwnedRoot(scratch, 'OURS01', { pid: DEAD_PID, start: DEAD_START, pidScope: pidScope() });

  const named = [];
  const { removed, kept } = sweepDeadRunRoots({ parent: scratch, processStarts: recordingProbe(named) });

  assert.deepEqual(removed, [ours], 'only the dead owner in THIS domain is reclaimed');
  assert.deepEqual(named, [DEAD_PID], 'a foreign record is never even named to the probe');
  for (const dir of [samePid, invisible, reused]) {
    assert.ok(fs.existsSync(dir), `${path.basename(dir)} must survive: another namespace's ESRCH is not death`);
  }
  assert.deepEqual([...kept].sort(), [samePid, invisible, reused].sort());
});

test('PID scope: the injected observer domain decides, and only in-domain records are probed', (t) => {
  const scratch = makeScratch('runroot-scope-injected-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const dead = writeOwnedRoot(scratch, 'INJS01', { pid: DEAD_PID, start: DEAD_START, pidScope: INJECTED_SCOPE });
  const live = writeOwnedRoot(scratch, 'INJS02', { pid: process.pid, start: processStart(process.pid), pidScope: INJECTED_SCOPE });
  const foreign = writeOwnedRoot(scratch, 'INJS03', { pid: DEAD_PID, start: DEAD_START, pidScope: FOREIGN_SCOPE });

  const named = [];
  const { removed, kept } = sweepDeadRunRoots({
    parent: scratch,
    processStarts: recordingProbe(named),
    pidScope: () => INJECTED_SCOPE,
  });

  assert.deepEqual(removed, [dead], 'a dead owner in the injected domain is reclaimed');
  assert.ok(fs.existsSync(live), 'a live owner in the injected domain is kept');
  assert.ok(fs.existsSync(foreign), 'a record outside it is kept');
  assert.deepEqual([...named].sort((a, b) => a - b), [DEAD_PID, process.pid].sort((a, b) => a - b),
    'the batch names exactly the two in-domain owners, never the foreign one');
  assert.deepEqual([...kept].sort(), [live, foreign].sort());
});

test('PID scope: an unreadable or unusable observer scope authorizes no owner-bearing deletion', (t) => {
  const scratch = makeScratch('runroot-scope-unknown-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

 // Both would be reclaimed by a sweep with a known domain: one names this process's own
 // scope, the other is a Linux legacy record with no scope at all.
  const dead = writeOwnedRoot(scratch, 'UNKN01', { pid: DEAD_PID, start: DEAD_START, pidScope: pidScope() });
  const legacy = writeOwnedRoot(scratch, 'UNKN02', { pid: DEAD_PID, start: DEAD_START });

  const readers = [
    ['a throwing reader', () => { throw new Error('scope read exploded'); }],
    ['a null reader', () => null],
    ['an empty-string reader', () => ''],
    ['a non-string reader', () => 42],
  ];
  for (const [label, reader] of readers) {
    const named = [];
    const { removed, kept } = sweepDeadRunRoots({ parent: scratch, processStarts: recordingProbe(named), pidScope: reader });
    assert.deepEqual(removed, [], `${label}: nothing may be deleted on an unknown observer domain`);
    assert.deepEqual(named, [], `${label}: no pid may even be probed`);
    assert.deepEqual([...kept].sort(), [dead, legacy].sort(), `${label}: both roots are retained`);
  }
  assert.ok(fs.existsSync(dead) && fs.existsSync(legacy), 'both roots survive every unknown observer');

 // ... and the rule does not spread to the paths it does not concern: an owner-LESS root
 // past the 24 h floor is still reclaimed, because its rule never mentions a pid (the
 // "unowned 24 h" behavior is unchanged).
  const orphan = path.join(scratch, 'UNKN03');
  fs.mkdirSync(path.join(orphan, 'inner'), { recursive: true });
  const old = (Date.now() - (RUN_TMP_ORPHAN_AGE_MS + (60 * 60 * 1000))) / 1000;
  fs.utimesSync(orphan, old, old);
  assert.deepEqual(sweepDeadRunRoots({ parent: scratch, processStarts: () => new Map(), pidScope: () => { throw new Error('scope read exploded'); } }).removed, [orphan]);
});

test('PID scope: a malformed or missing owner scope is never downgraded to a 24 h orphan', (t) => {
  const scratch = makeScratch('runroot-scope-malformed-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

 // Every one of these is a REAL owner record with an unusable scope. readRunRootOwner
 // must hand the whole record to the sweep (it never returns null for a bad scope), and
 // the sweep must keep it: "no comparable scope" is uncertainty, not "no owner at all".
  const records = [
    ['MALF01', { pid: DEAD_PID, start: DEAD_START, pidScope: 42 }],
    ['MALF02', { pid: DEAD_PID, start: DEAD_START, pidScope: { ns: 'pid:[1]' } }],
    ['MALF03', { pid: DEAD_PID, start: DEAD_START, pidScope: null }],
    ['MALF04', { pid: DEAD_PID, start: DEAD_START, pidScope: '' }],
    ['MALF05', { pid: DEAD_PID, start: DEAD_START }],
  ];
  const roots = records.map(([name, owner]) => writeOwnedRoot(scratch, name, owner));
 // Older than RUN_TMP_ORPHAN_AGE_MS: the owner-LESS rule would reap every one of these.
  const old = (Date.now() - (RUN_TMP_ORPHAN_AGE_MS + (60 * 60 * 1000))) / 1000;
  for (const dir of roots) fs.utimesSync(dir, old, old);

  const { removed, kept } = sweepDeadRunRoots({ parent: scratch, processStarts: () => new Map(), pidScope: () => INJECTED_SCOPE });

  assert.deepEqual(removed, [], 'an unusable scope must never become "ownerless" and reap on the 24 h clock');
  assert.deepEqual([...kept].sort(), [...roots].sort());
  for (const dir of roots) assert.ok(fs.existsSync(dir), `${path.basename(dir)} survives with its record intact`);
});

test('PID scope: the canonical helper keeps non-Linux legacy comparable and Linux legacy uncertain', () => {
 // The sweep leans on exactly this contract, so it is pinned here rather than assumed.
  assert.equal(samePidScope('platform:darwin', undefined), true, 'a non-Linux legacy record lives in the platform domain');
  assert.equal(samePidScope('platform:darwin', null), true);
  assert.equal(samePidScope('platform:darwin', ''), true);
  assert.equal(samePidScope('platform:darwin', 'platform:darwin'), true);
  assert.equal(samePidScope('platform:linux', 'platform:linux'), true);
  assert.equal(samePidScope('linux:1111:pid:[1]', undefined), false, 'Linux legacy with no scope stays uncertain');
  assert.equal(samePidScope('linux:1111:pid:[1]', null), false);
  assert.equal(samePidScope('linux:1111:pid:[1]', ''), false);
  assert.equal(samePidScope('linux:1111:pid:[1]', 'linux:1111:pid:[2]'), false, 'another namespace is never ours');
  assert.equal(samePidScope('linux:1111:pid:[1]', 'linux:2222:pid:[1]'), false, 'another boot is never ours');
  assert.equal(samePidScope('linux:1111:pid:[1]', 'linux:1111:pid:[1]'), true);
  assert.equal(samePidScope('linux:1111:pid:[1]', 42), false, 'a malformed scope is never comparable');
  assert.equal(samePidScope(null, 'linux:1111:pid:[1]'), false, 'an unknown observer domain is never comparable');
  assert.equal(samePidScope('', undefined), false);
});

// Hermeticity leak found: a CTM session shell exports CTM_SYNC_PEER_TOKEN
// (that session's live peer bearer). Passed through, it beat the CTM_SYNC_PEER_TOKENS
// map a test sets (packages/ctm/lib/remote-machine-create.js _envPeerToken()),
// so remote-machine-create.test.js's before hook failed 502 http_401 from a CTM session.
test('buildHermeticTestEnv never passes the session\'s CTM_SYNC_PEER_TOKEN into a child', (t) => {
  const root = makeOwnedRunRoot(t);
  const env = buildHermeticTestEnv({
    project: 'ctm',
    tmpRoot: root,
    baseEnv: { ...process.env, CTM_SYNC_PEER_TOKEN: 'x' },
  });

  assert.equal(Object.hasOwn(env, 'CTM_SYNC_PEER_TOKEN'), false);
});

// A pid beyond any kernel's pid_max (Linux caps at 2^22): kill(pid, 0) is ESRCH, so it
// proves the fail-closed fallback without spawning and killing a child per case.
const DEAD_PID = 2147483646;
const DEAD_START = 'Thu Jan  1 00:00:00 1970';

// Numeric PIDs belong to an observer domain. All namespace regressions below use
// private scratch parents and injected scopes, never actual /tmp/ctmruns* roots.
const HOST_PID_SCOPE = 'linux:11111111-1111-4111-8111-111111111111:pid:[4026531836]';
const SANDBOX_PID_SCOPE = 'linux:11111111-1111-4111-8111-111111111111:pid:[4026533016]';
const OTHER_BOOT_PID_SCOPE = 'linux:22222222-2222-4222-8222-222222222222:pid:[4026531836]';

function runOwnerEnvelope(owner) {
  return { runRootOwnerVersion: 1, owner };
}

function scopeScratch(t) {
  const parent = makeScratch('run-root-scope-');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return parent;
}

function writeScopeRoot(parent, name, record, { old = true } = {}) {
  const root = path.join(parent, name);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'owner.json'), `${JSON.stringify(record)}\n`);
  if (old) {
    const stale = new Date(Date.now() - RUN_TMP_ORPHAN_AGE_MS - 3600000);
    fs.utimesSync(root, stale, stale);
  }
  return root;
}

test('PID scope: new owner stamps are opaque to flat readers and carry their observed domain', (t) => {
  const parent = scopeScratch(t);
  let scopeReads = 0;
  const root = createRunTmpRoot({
    parent,
    processStart: () => DEAD_START,
    pidScope: () => { scopeReads += 1; return HOST_PID_SCOPE; },
  });
  const stamp = JSON.parse(fs.readFileSync(path.join(root, 'owner.json'), 'utf8'));
  assert.equal(Object.hasOwn(stamp, 'pid'), false, 'an old flat reader must not see a foreign numeric PID');
  assert.equal(Object.hasOwn(stamp, 'start'), false, 'the identity must be inside the envelope');
  assert.deepEqual(stamp, runOwnerEnvelope({ pid: process.pid, start: DEAD_START, pidScope: HOST_PID_SCOPE }));
  assert.equal(scopeReads, 1, 'the writer observes its own scope once');
 // Without the top-level identity, old readers enter their existing fresh-orphan
 // startup guard instead of probing a numeric PID from a foreign namespace.
});

test('PID scope: foreign namespace or boot is retained despite ESRCH or a mismatching process start', (t) => {
  for (const scope of [SANDBOX_PID_SCOPE, OTHER_BOOT_PID_SCOPE]) {
    for (const starts of [new Map(), new Map([[DEAD_PID, 'a different local process']])]) {
      const parent = scopeScratch(t);
      const root = writeScopeRoot(parent, 'FORE01', { pid: DEAD_PID, start: DEAD_START, pidScope: scope });
      const probed = [];
      const result = sweepDeadRunRoots({
        parent,
        pidScope: () => HOST_PID_SCOPE,
        processStarts: (pids) => { probed.push(...pids); return starts; },
      });
      assert.deepEqual(result, { removed: [], kept: [root], complete: true }, scope);
      assert.ok(fs.existsSync(root), 'a foreign owner cannot become a stale orphan either');
      assert.deepEqual(probed, [], 'a foreign PID is excluded before the process-table probe');
    }
  }
});

test('PID scope: Linux legacy owners and unknown recorded scopes are retained beyond the orphan age', (t) => {
  const unknownOwners = [
    { pid: DEAD_PID, start: DEAD_START },
    ...[undefined, null, '', 7, {}].map((pidScope) => runOwnerEnvelope({ pid: DEAD_PID, start: DEAD_START, pidScope })),
  ];
  for (const record of unknownOwners) {
    const parent = scopeScratch(t);
    const root = writeScopeRoot(parent, 'UNKN01', record);
    const probed = [];
    const result = sweepDeadRunRoots({
      parent,
      pidScope: () => HOST_PID_SCOPE,
      processStarts: (pids) => { probed.push(...pids); return new Map(); },
    });
    assert.deepEqual(result, { removed: [], kept: [root], complete: true }, JSON.stringify(record));
    assert.ok(fs.existsSync(root));
    assert.deepEqual(probed, [], 'an unscoped Linux owner supplies no comparable PID');
  }
});

test('PID scope: an unavailable observer scope never authorizes PID probes or reclamation', (t) => {
  const unavailable = [() => null, () => undefined, () => '', () => 3, () => { throw new Error('scope unreadable'); }];
  for (const pidScope of unavailable) {
    const parent = scopeScratch(t);
    const root = writeScopeRoot(parent, 'UNKN02', { pid: DEAD_PID, start: DEAD_START, pidScope: HOST_PID_SCOPE });
    const probed = [];
    const result = sweepDeadRunRoots({
      parent,
      pidScope,
      processStarts: (pids) => { probed.push(...pids); return new Map(); },
    });
    assert.deepEqual(result, { removed: [], kept: [root], complete: true });
    assert.ok(fs.existsSync(root));
    assert.deepEqual(probed, [], 'unknown observation is not permission to inspect another PID domain');
  }
});

test('PID scope: supported same-domain owners retain live roots and reclaim dead or reused identities', (t) => {
  for (const { pid, start, starts, remove } of [
    { pid: DEAD_PID, start: DEAD_START, starts: new Map(), remove: true },
    { pid: process.pid, start: DEAD_START, starts: new Map([[process.pid, 'current start']]), remove: true },
    { pid: process.pid, start: 'current start', starts: new Map([[process.pid, 'current start']]), remove: false },
    { pid: process.pid, start: 'current start', starts: new Map(), remove: false },
  ]) {
    const parent = scopeScratch(t);
    const root = writeScopeRoot(parent, 'SAME01', runOwnerEnvelope({ pid, start, pidScope: HOST_PID_SCOPE }));
    const probed = [];
    const result = sweepDeadRunRoots({
      parent,
      pidScope: () => HOST_PID_SCOPE,
      processStarts: (pids) => { probed.push(...pids); return starts; },
    });
    assert.deepEqual(result, { removed: remove ? [root] : [], kept: remove ? [] : [root], complete: true });
    assert.equal(fs.existsSync(root), !remove);
    assert.deepEqual(probed, [pid], 'a supported same-domain identity participates in the batched probe');
  }
});

test('PID scope: off-Linux flat legacy owners preserve start matching and bare liveness fallback', (t) => {
  for (const starts of [new Map(), new Map([[process.pid, 'current start']])]) {
    const parent = scopeScratch(t);
    const dead = writeScopeRoot(parent, 'DEAD03', { pid: DEAD_PID, start: DEAD_START });
    const live = writeScopeRoot(parent, 'LIVE03', { pid: process.pid, start: 'current start' });
    const result = sweepDeadRunRoots({ parent, pidScope: () => 'platform:darwin', processStarts: () => starts });
    assert.deepEqual(result, { removed: [dead], kept: [live], complete: true });
    assert.equal(fs.existsSync(dead), false);
    assert.ok(fs.existsSync(live));
  }
  const parent = scopeScratch(t);
  const reused = writeScopeRoot(parent, 'REUS03', { pid: process.pid, start: DEAD_START });
  assert.deepEqual(sweepDeadRunRoots({
    parent, pidScope: () => 'platform:darwin', processStarts: () => new Map([[process.pid, 'current start']]),
  }), { removed: [reused], kept: [], complete: true });
});

test('PID scope: an opaque owner with an unknown domain stays uncertain even off Linux', (t) => {
  const parent = scopeScratch(t);
  const root = writeScopeRoot(parent, 'UNKN03', runOwnerEnvelope({ pid: DEAD_PID, start: DEAD_START, pidScope: null }));
  const result = sweepDeadRunRoots({ parent, pidScope: () => 'platform:darwin', processStarts: () => new Map() });
  assert.deepEqual(result, { removed: [], kept: [root], complete: true });
  assert.ok(fs.existsSync(root), 'the unscoped compatibility exception is for flat legacy owners only');
});

test('PID scope: unsupported ownership envelopes never age into ownerless deletion', (t) => {
  const owner = { pid: DEAD_PID, start: DEAD_START, pidScope: HOST_PID_SCOPE };
  for (const record of [
    { owner },
    { owner: null },
    { runRootOwnerVersion: 2, owner },
    { runRootOwnerVersion: 2, owner, pid: DEAD_PID, start: DEAD_START },
    { runRootOwnerVersion: 'future', owner },
    { runRootOwnerVersion: 1, owner: null },
    { runRootOwnerVersion: 1, owner: runOwnerEnvelope(owner) },
  ]) {
    const parent = scopeScratch(t);
    const root = writeScopeRoot(parent, 'FUTR01', record);
    const probed = [];
    const result = sweepDeadRunRoots({
      parent, pidScope: () => HOST_PID_SCOPE,
      processStarts: (pids) => { probed.push(...pids); return new Map(); },
    });
    assert.deepEqual(result, { removed: [], kept: [root], complete: true }, JSON.stringify(record));
    assert.ok(fs.existsSync(root), 'only a true orphan may be reclaimed by age');
    assert.deepEqual(probed, []);
  }
});

test('PID scope: legacy-location sweep forwards its observer scope before reclaiming roots', (t) => {
  const host = scopeScratch(t);
  const foreign = writeScopeRoot(host, 'ctrFORE01', { pid: DEAD_PID, start: DEAD_START, pidScope: SANDBOX_PID_SCOPE });
  const same = writeScopeRoot(host, 'ctrSAME01', runOwnerEnvelope({ pid: DEAD_PID, start: DEAD_START, pidScope: HOST_PID_SCOPE }));
  const probed = [];
  const result = sweepLegacyRunRoots({
    hostTmpdir: host, markerPath: path.join(host, '.scope-marker'), budgetMs: Infinity,
    pidScope: () => HOST_PID_SCOPE,
    processStarts: (pids) => { probed.push(...pids); return new Map(); },
  });
  assert.deepEqual(result, { removed: [same], kept: [foreign], complete: true, skipped: false });
  assert.ok(fs.existsSync(foreign));
  assert.equal(fs.existsSync(same), false);
  assert.deepEqual(probed, [DEAD_PID], 'only the comparable owner is probed');
});

// The run-root parent is PRIVATE PER USER. The first revision shared ONE 01777 `/tmp/ctr`
// between every local user; packages/agent/lib/client-config-lock.js `_admitDirectoryComponent`
// admits a sticky world-writable directory only when ROOT owns it and refuses a
// current-UID directory with group/other write bits, so every hermetic HOME under it
// failed lock admission (memda-unit: client-config-error-attribution
// mcp-integration-tombstone, stdio-proxy-env). The parent is now `/tmp/ctr-<uid>` at
// 0700, lstat-verified (real directory, this uid, exactly 0700) on every use, and
// anything else is REFUSED -- never chmod'ed, never fallen back from.
// Every case below runs against an INJECTED scratch parent: the real /tmp/ctr-<uid> is
// never chmod'ed, never replaced by a symlink, never removed by a test.
test('the parent is created 0700 and owned by this user, and re-ensuring is idempotent', (t) => {
  const scratch = makeScratch('runroot-parent-private-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const parent = path.join(scratch, 'ctr-1001');

  const ensured = ensureRunTmpParent({ parent });
  assert.equal(ensured, fs.realpathSync(parent), 'the realpath of the parent is what callers get');
  const stat = fs.lstatSync(parent);
  assert.ok(stat.isDirectory(), 'the parent must be a real directory');
  assert.equal(stat.isSymbolicLink(), false);
  assert.equal(stat.mode & 0o7777, RUN_TMP_PARENT_MODE, 'private per user: no group or other bits');
  assert.equal(stat.uid, process.getuid(), 'the parent must be owned by this user');
  assert.equal(ensureRunTmpParent({ parent }), ensured, 're-ensuring an existing good parent is idempotent');

 // ... and it is the parent the run root actually lands in.
  const location = runTmpLocation({ parent });
  assert.equal(location.parent, ensured);
  assert.equal(location.prefix, RUN_TMP_PREFIX);
  const root = createRunTmpRoot({ parent });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(path.dirname(root), ensured, 'the run root is a direct child of the private parent');
  assert.match(path.basename(root), RUN_TMP_DIR_RE);
  assert.equal(path.basename(root).length, RUN_TMP_PREFIX.length + 6, 'prefix + six random characters, one byte more than the legacy name');
  assert.equal(fs.statSync(root).mode & 0o7777, 0o700);
});

// A refusal is a THROW that names the path and what was found: the caller on a runner's
// startup path needs to know which directory is wrong and why, and must not be handed a
// downgraded parent instead.
function assertRefused(fn, label) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, RUN_TMP_PARENT_UNSAFE, `${label}: the refusal carries the typed code`);
    assert.match(error.message, /ctr-/, `${label}: the refusal names the path`);
    assert.match(error.message, /found mode 0[0-7]{3}, uid \d+/, `${label}: the refusal names the found owner/mode`);
    return true;
  }, `${label}: must refuse`);
}

test('a pre-existing parent with looser mode than 0700 is refused and never chmod\'ed', (t) => {
  const scratch = makeScratch('runroot-parent-loose-');
  const loose = path.join(scratch, 'ctr-1002');
 // The loop below leaves this directory at whatever mode the last case set, so restore
 // it before the tree is removed (the test itself never chmods it).
  t.after(() => {
    try { fs.chmodSync(loose, 0o700); } catch { /* expected: never created, or already gone */ }
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  fs.mkdirSync(loose);
  fs.chmodSync(loose, 0o777);

  assertRefused(() => ensureRunTmpParent({ parent: loose }), 'world-writable 0777');
  assert.match(
    (() => { try { ensureRunTmpParent({ parent: loose }); return ''; } catch (error) { return error.message; } })(),
    /0777/,
    'the refusal names the mode it found (0777)',
  );
  assert.equal(fs.lstatSync(loose).mode & 0o7777, 0o777, 'a directory we did not create is never chmod\'ed');
  assert.equal(fs.readdirSync(loose).length, 0, 'and nothing is created inside it');

 // 0700 is the ONLY admitted mode: group-only, group+other, and even a narrower mode
 // (which the lock would also refuse as "not ours to vouch for") are all refused.
  for (const mode of [0o770, 0o750, 0o707, 0o702, 0o777, 0o705, 0o755, 0o601, 0o500]) {
    fs.chmodSync(loose, mode);
    assertRefused(() => ensureRunTmpParent({ parent: loose }), `mode 0${mode.toString(8)}`);
    assert.equal(fs.lstatSync(loose).mode & 0o7777, mode, `mode 0${mode.toString(8)} is left exactly as found`);
  }

 // The refusal also reaches the run root: a runner cannot quietly create in a parent it
 // just refused, and there is no fallback to the world-writable host tmp dir.
  fs.chmodSync(loose, 0o777);
  assertRefused(() => createRunTmpRoot({ parent: loose }), 'createRunTmpRoot through a refused parent');
  assertRefused(() => runTmpLocation({ parent: loose }), 'runTmpLocation through a refused parent');
});

test('a symlink planted at the parent path is refused, never followed, and neither target nor link is touched', (t) => {
  const scratch = makeScratch('runroot-parent-link-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const victim = path.join(scratch, 'victim');
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, 'keep.txt'), 'keep\n');
  fs.chmodSync(victim, 0o750);
  const victimMode = fs.lstatSync(victim).mode & 0o7777;
  const planted = path.join(scratch, 'ctr-1003');
  fs.symlinkSync(victim, planted);

  assert.throws(() => ensureRunTmpParent({ parent: planted }), (error) => {
    assert.equal(error.code, RUN_TMP_PARENT_UNSAFE);
    assert.match(error.message, /symlink/, 'the refusal says it is a symlink');
    assert.match(error.message, /ctr-1003/, 'and names the path');
    return true;
  });
  assert.deepEqual(fs.readdirSync(victim), ['keep.txt'], 'nothing may be created through the planted symlink');
  assert.equal(fs.lstatSync(victim).mode & 0o7777, victimMode, 'the victim is never chmod\'ed');
  assert.ok(fs.lstatSync(planted).isSymbolicLink(), 'the link itself is left in place, not replaced by a directory');
 // The runner's whole startup sequence refuses it too, and refuses it BEFORE the sweep:
 // the sweep rmSync's what it finds under its parent, so a planted link must never be
 // walked -- secure first, remove second.
  assertRefused(() => adoptRunTmpRoot({ parent: planted }), 'adoptRunTmpRoot through a planted symlink');
  assert.deepEqual(fs.readdirSync(victim), ['keep.txt'], 'nothing may be removed inside the link target');

 // A plain FILE at the parent path is refused too (mkdir sees EEXIST, lstat sees no dir).
  const asFile = path.join(scratch, 'ctr-1004');
  fs.writeFileSync(asFile, '');
  assert.throws(() => ensureRunTmpParent({ parent: asFile }), (error) => {
    assert.equal(error.code, RUN_TMP_PARENT_UNSAFE);
    assert.match(error.message, /not a directory/);
    return true;
  });
  assert.equal(fs.readFileSync(asFile, 'utf8'), '', 'the file is left exactly as it was');

 // The positive adoption path must forward its observer to BOTH sweeps and the new stamp.
  const runParent = ensureRunTmpParent({ parent: path.join(scratch, 'adopt-parent') });
  const host = path.join(scratch, 'adopt-host');
  fs.mkdirSync(host);
  const stampFor = pidScope => runOwnerEnvelope({ pid: DEAD_PID, start: DEAD_START, pidScope });
  const same = writeScopeRoot(runParent, 'ADPS01', stampFor(HOST_PID_SCOPE));
  const foreign = writeScopeRoot(runParent, 'ADPF01', stampFor(FOREIGN_SCOPE));
  const legacySame = writeScopeRoot(host, 'ctrADPS01', stampFor(HOST_PID_SCOPE));
  const legacyForeign = writeScopeRoot(host, 'ctrADPF01', stampFor(FOREIGN_SCOPE));
  const probes = [];
  const env = { CTM_TEST_HOST_TMPDIR: host };
  const adopted = adoptRunTmpRoot({
    parent: runParent, env, pidScope: () => HOST_PID_SCOPE,
    markerPath: path.join(scratch, 'adopt-sweep-marker'),
    processStarts: pids => {
      probes.push([...pids]);
      return new Map(pids.map(pid => [pid, 'reused-process-start']));
    },
  });
  assert.deepEqual(adopted.swept.removed, [same], 'the dedicated sweep receives the injected domain');
  assert.deepEqual(adopted.legacySwept.removed, [legacySame], 'the legacy sweep receives the same domain');
  assert.deepEqual(probes, [[DEAD_PID], [DEAD_PID]], 'both batches exclude foreign owners before probing');
  assert.ok(fs.existsSync(foreign) && fs.existsSync(legacyForeign), 'both foreign-owned roots survive');
  const stamp = JSON.parse(fs.readFileSync(path.join(adopted.root, 'owner.json'), 'utf8'));
  assert.equal(stamp.runRootOwnerVersion, 1);
  assert.equal(stamp.owner.pidScope, HOST_PID_SCOPE, 'the new opaque stamp receives the injected observer');
  assert.equal(env.TMPDIR, adopted.root);
  assert.equal(env.TMP, adopted.root);
  assert.equal(env.TEMP, adopted.root);
});

// A pileup of dead roots. `fs.rmSync({recursive:true})` cannot unlink inside a
// read-only (0555) directory, so a dead root holding a fixture tree that chmod'ed itself
// read-only stayed in /tmp FOREVER and was re-probed by `ps` on every later start
//. One widening retry reclaims it.
test('a dead root holding read-only directories is still reclaimed', (t) => {
  const scratch = makeScratch('runroot-readonly-');
  t.after(() => {
 // The retry must have left the tree removable; force it anyway so a failure here
 // cannot leak the scratch dir.
    try { fs.chmodSync(path.join(scratch, 'RODEAD', 'inner', 'ro'), 0o700); } catch { /* already gone or never made */ }
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const deadRoot = path.join(scratch, 'RODEAD');
  const readOnly = path.join(deadRoot, 'inner', 'ro');
  fs.mkdirSync(readOnly, { recursive: true });
  fs.writeFileSync(path.join(readOnly, 'SKILL.md'), 'read-only fixture\n');
  fs.writeFileSync(path.join(deadRoot, 'owner.json'), `${JSON.stringify(runOwnerEnvelope({ pid: DEAD_PID, start: DEAD_START, pidScope: pidScope() }))}\n`);
  fs.chmodSync(readOnly, 0o555);

  const { removed, kept } = sweepDeadRunRoots({ parent: scratch, processStarts: () => new Map() });

  assert.deepEqual(removed, [deadRoot], 'a read-only subtree must not pin a dead root in place');
  assert.deepEqual(kept, []);
  assert.equal(fs.existsSync(deadRoot), false);
});

// The transition. Roots the pre-fix shape left directly in the host tmp dir
// (/tmp/ctrXXXXXX) must still be reaped -- but that parent is the host's whole /tmp
// (415 049 entries, 302 ms per readdir), so the transition sweep is gated by a marker
// file instead of running on every start.
test('pre-fix roots in the host tmp dir are reaped, but only once per marker interval', (t) => {
  const host = makeScratch('runroot-legacy-host-');
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  const marker = path.join(host, '.legacy-sweep-marker');

  const writeLegacyRoot = (name, owner) => {
    const dir = path.join(host, name);
    fs.mkdirSync(path.join(dir, 'inner'), { recursive: true });
    if (owner) fs.writeFileSync(path.join(dir, 'owner.json'), `${JSON.stringify(runOwnerEnvelope({ pidScope: pidScope(), ...owner }))}\n`);
    return dir;
  };
  const deadRoot = writeLegacyRoot('ctrLEGA01', { pid: DEAD_PID, start: DEAD_START, pidScope: pidScope() });
  const liveRoot = writeLegacyRoot('ctrLIVE09', { pid: process.pid, start: processStart(process.pid), pidScope: pidScope() });

  const realReaddir = fs.readdirSync;
  let readdirs = 0;
  const fsImpl = { ...fs, readdirSync: (...args) => { readdirs += 1; return realReaddir(...args); } };
  const batch = (pids) => processStarts(pids);
  const now = Date.now();

  const first = sweepLegacyRunRoots({ hostTmpdir: host, markerPath: marker, now, processStarts: batch, fsImpl });
  assert.equal(first.skipped, false);
  assert.equal(first.complete, true);
  assert.deepEqual(first.removed, [deadRoot], 'a dead pre-fix root is reclaimed');
  assert.deepEqual(first.kept, [liveRoot], 'a live one is kept');
  assert.equal(fs.existsSync(deadRoot), false);
  assert.ok(fs.existsSync(marker), 'the marker records that this host has been swept');

 // Same interval: skipped outright, with NO directory listing at all.
  const before = readdirs;
  const second = sweepLegacyRunRoots({ hostTmpdir: host, markerPath: marker, now, processStarts: batch, fsImpl });
  assert.deepEqual(second, { removed: [], kept: [], complete: true, skipped: true });
  assert.equal(readdirs, before, 'a fresh marker must not readdir the host tmp dir');

 // Past the interval the host is swept again (a box still running a pre-fix runner
 // alongside this one keeps getting its leftovers reclaimed). The margin is a minute,
 // not a millisecond: the marker's mtime comes from the real clock, a little after the
 // injected `now`.
  const later = now + RUN_TMP_LEGACY_INTERVAL_MS + (60 * 1000);
  const third = sweepLegacyRunRoots({ hostTmpdir: host, markerPath: marker, now: later, processStarts: batch, fsImpl });
  assert.equal(third.skipped, false);
  assert.equal(third.complete, true);
  assert.deepEqual(third.kept, [liveRoot]);
  assert.ok(readdirs > before, 'a stale marker sweeps again');
});

// The transition pass is SLICED, and only a COMPLETE pass writes the marker.
// An unbounded pass over many pre-fix roots (the read-only fixture trees described above) can take
// far longer than a spawn budget on a host still holding an old pile. Sliced, each start pays at
// most RUN_TMP_LEGACY_BUDGET_MS
// (or RUN_TMP_LEGACY_MAX_REMOVALS roots), leaves the marker unmwritten, and the NEXT
// start resumes; the pass that reaches the end of the list writes the marker, after which
// starts skip even the host /tmp readdir.
test('the legacy reap stops at the budget, keeps the marker unwritten, and finishes on a later call', (t) => {
  const host = makeScratch('runroot-legacy-sliced-');
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  const marker = path.join(host, '.legacy-sweep-marker');

  const deadRoots = ['ctrSLIC01', 'ctrSLIC02', 'ctrSLIC03'].map((name) => {
    const dir = path.join(host, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'owner.json'), `${JSON.stringify(runOwnerEnvelope({ pid: DEAD_PID, start: DEAD_START, pidScope: pidScope() }))}\n`);
    return dir;
  });

  const batch = (pids) => processStarts(pids);
  const call = (extra) => sweepLegacyRunRoots({ hostTmpdir: host, markerPath: marker, processStarts: batch, ...extra });

 // The defaults really are bounded: a startup path must not carry an unbounded reap.
  assert.ok(Number.isFinite(RUN_TMP_LEGACY_BUDGET_MS) && RUN_TMP_LEGACY_BUDGET_MS > 0 && RUN_TMP_LEGACY_BUDGET_MS <= 2000,
    `the legacy pass needs a small time budget, got ${RUN_TMP_LEGACY_BUDGET_MS}`);
  assert.ok(Number.isInteger(RUN_TMP_LEGACY_MAX_REMOVALS) && RUN_TMP_LEGACY_MAX_REMOVALS > 0,
    `the legacy pass needs a positive removal cap, got ${RUN_TMP_LEGACY_MAX_REMOVALS}`);

 // An exhausted budget stops the pass before its first removal, and claims nothing.
  const zero = call({ budgetMs: 0 });
  assert.equal(zero.complete, false);
  assert.deepEqual(zero.removed, []);
  assert.equal(fs.existsSync(marker), false, 'an incomplete pass must not write the marker');
  assert.ok(deadRoots.every((dir) => fs.existsSync(dir)), 'and it must not remove past the budget');

 // The removal cap slices too, and the slice is real, resumable work: one root per pass.
 // The wall budget is disabled for this case and the resuming one: the count slice is what is
 // under test, and the shared `ps` probe's duration on a loaded host is not part of the contract.
  const capped = call({ maxRemovals: 1, budgetMs: Infinity });
  assert.equal(capped.complete, false);
  assert.equal(capped.removed.length, 1);
  assert.equal(fs.existsSync(marker), false, 'still incomplete: the marker stays unwritten');
  assert.equal(deadRoots.filter((dir) => fs.existsSync(dir)).length, 2);

 // A later start resumes where that one stopped and finishes the pile.
  const rest = call({ budgetMs: Infinity });
  assert.equal(rest.complete, true);
  assert.equal(rest.removed.length, 2);
  assert.ok(deadRoots.every((dir) => !fs.existsSync(dir)), 'the pile is gone after the resuming pass');
  assert.ok(fs.existsSync(marker), 'the completing pass writes the marker');

 // After that marker, the host tmp dir is not even listed until the interval is out.
  const realReaddir = fs.readdirSync;
  let readdirs = 0;
  const fsImpl = { ...fs, readdirSync: (...args) => { readdirs += 1; return realReaddir(...args); } };
  const settled = call({ fsImpl });
  assert.deepEqual(settled, { removed: [], kept: [], complete: true, skipped: true });
  assert.equal(readdirs, 0, 'a written marker skips the host /tmp readdir entirely');
});

// ---------------------------------------------------------------------------
// The follow-up: BOTH graph caches -- the impact graph
// (tools/test-impact-graph.js) and the base graph (tools/test-plan.js) -- live in ONE dedicated
// directory under the host tmp dir, so the write-time prune walks cache files instead of the
// whole host $TMPDIR (walking cache files instead), and the SAME transition pass above drains the
// leaked test prefixes that had piled up there. No sleeps and no elapsed-time verdicts here:
// ages are set with utimes/lutimes, and "the prune walked nothing" is a counted observation.
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const IMPACT_CACHE_NAME_RE = /^ctm-memda-impact-graph-[0-9a-f]{16}\.json$/;
const BASE_CACHE_NAME_RE = /^ctm-memda-impact-base-[0-9a-f]{20}\.json$/;

// A tiny synthetic repository root the graph builder can parse. It is deliberately NOT a Git
// repo: gitCommonDir then falls back to keying by path, which is exactly the temp-fixture case
// this cache exists to bound.
function cacheFixture(host) {
  const root = path.join(host, 'repo');
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lib', 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(root, 'tests', 'a.test.js'), "require('../lib/a.js');\n");
  return root;
}

// The dedicated cache directory is a HOST-shared path (CTM_TEST_HOST_TMPDIR), so these cases
// point it at a scratch dir for their duration: the real host tmp dir is never written or swept.
function scratchHostTmp(t, prefix) {
  const host = makeScratch(prefix);
  const saved = process.env.CTM_TEST_HOST_TMPDIR;
  process.env.CTM_TEST_HOST_TMPDIR = host;
  t.after(() => {
    if (saved === undefined) delete process.env.CTM_TEST_HOST_TMPDIR;
    else process.env.CTM_TEST_HOST_TMPDIR = saved;
    fs.rmSync(host, { recursive: true, force: true });
  });
  return host;
}

test('the impact-graph prune never walks an explicit cachePath outside the dedicated directory', (t) => {
  const host = scratchHostTmp(t, 'impact-cache-explicit-');
  const root = cacheFixture(host);
  const decoyDir = path.join(host, 'decoy-caches');
  fs.mkdirSync(decoyDir, { recursive: true });
  const decoys = [];
  for (let i = 0; i < 2000; i += 1) {
    const file = path.join(decoyDir, `ctm-memda-impact-graph-${i.toString(16).padStart(16, '0')}.json`);
    fs.writeFileSync(file, '{}\n');
    decoys.push(file);
  }
 // Older than the 7-day rule: the UNPATCHED prune, which walked path.dirname(cachePath),
 // deleted every one of these on every write (2000 statSync calls per write, ~70 writes a run).
  const old = new Date(Date.now() - 30 * DAY_MS);
  for (const file of decoys) fs.utimesSync(file, old, old);

 // A wrapped fs: every stat/readdir the prune makes is recorded by path, so "zero on the
 // decoy directory" is a counted observation rather than an inference from the files' survival.
  const realStat = fs.statSync;
  const realReaddir = fs.readdirSync;
  const touched = [];
  fs.statSync = function statSync(...args) { touched.push(`stat(${String(args[0])})`); return realStat.apply(this, args); };
  fs.readdirSync = function readdirSync(...args) { touched.push(`readdir(${String(args[0])})`); return realReaddir.apply(this, args); };
  let result;
  try {
    result = loadOrBuildGraph(root, { roots: ['lib', 'tests'], cachePath: path.join(decoyDir, `explicit-cache-${process.pid}.json`) });
  } finally {
    fs.statSync = realStat;
    fs.readdirSync = realReaddir;
  }

  assert.equal(result.cacheHit, false);
  const walkedDecoys = touched.filter((entry) => entry.includes(decoyDir) && entry.startsWith('readdir('));
  const stattedDecoys = touched.filter((entry) => entry.includes(decoyDir) && entry.startsWith('stat('));
  assert.deepEqual(walkedDecoys, [], `the prune readdir'd an explicit cachePath directory: ${walkedDecoys.slice(0, 3).join(', ')}`);
  assert.deepEqual(stattedDecoys, [], `the prune stat'ed decoy files: ${stattedDecoys.slice(0, 3).join(', ')}`);
  assert.equal(decoys.filter((file) => fs.existsSync(file)).length, decoys.length, 'no decoy cache file is removed');
});

test('the default impact-graph cache lands in the private per-uid directory, and prune covers cache files only', (t) => {
  const host = scratchHostTmp(t, 'impact-cache-default-');
  const root = cacheFixture(host);
  const cacheDir = impactCacheDir();
  assert.equal(cacheDir, defaultImpactCacheDir(), 'the cache lives in this user\'s own directory');
  assert.equal(path.dirname(cacheDir), host, 'a private child of the host tmp dir, never the shared root itself');
  assert.match(path.basename(cacheDir), /^ctm-memda-impact-graphs(?:-\d+)?$/, 'the namespace names the owner');

  const cacheFile = defaultCachePath(root, ['lib', 'tests']);
  assert.equal(path.dirname(cacheFile), cacheDir, 'the default cache path is inside the dedicated directory');
  assert.match(path.basename(cacheFile), IMPACT_CACHE_NAME_RE, 'the cache file keeps its name shape');

 // The sweep is bounded AND runs at most ONCE per process per directory, so an entry it is asked
 // about must be in place before the first write: a file planted after that sweep is the next
 // process's business (that is the bound, not a miss).
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const stale = path.join(cacheDir, `ctm-memda-impact-graph-${'a'.repeat(16)}.json`);
  const staleBase = path.join(cacheDir, `ctm-memda-impact-base-${'d'.repeat(20)}.json`);
  const fresh = path.join(cacheDir, `ctm-memda-impact-graph-${'b'.repeat(16)}.json`);
  const nonCache = path.join(cacheDir, 'not-a-cache.json');
  for (const file of [stale, staleBase, fresh, nonCache]) fs.writeFileSync(file, '{}\n');
  const olderThanTheRule = new Date(Date.now() - 8 * DAY_MS);
  for (const file of [stale, staleBase, nonCache]) fs.utimesSync(file, olderThanTheRule, olderThanTheRule);

 // The write runs the prune (this fixture is not a Git repo, so its records are never a cache hit
 // -- the prune is the contract under test here).
  assert.equal(loadOrBuildGraph(root, { roots: ['lib', 'tests'] }).cacheHit, false);
  assert.ok(fs.existsSync(cacheFile), 'the write lands in the dedicated directory');
  assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700, 'the dedicated directory is 0700');

 // The SECOND bound on that same write is main's capacity pass (tools/impact-cache-prune.js),
 // throttled hourly by a stamp the first build just wrote; drop it so a later write runs that pass
 // too and neither policy is left unreached on the production path.
  fs.rmSync(path.join(cacheDir, PRUNE_STAMP_NAME), { force: true });
  loadOrBuildGraph(root, { roots: ['lib', 'tests'] });
  assert.equal(fs.existsSync(stale), false, 'a cache file older than 7 days in the dedicated directory is pruned');
  assert.equal(fs.existsSync(staleBase), false, 'the base-graph family is pruned by the same pass');
  assert.ok(fs.existsSync(fresh), 'a fresh cache file is kept');
  assert.ok(fs.existsSync(nonCache), 'a non-cache file in the directory is never touched (the sentinel)');
});

test('cachePathForBase targets the dedicated directory, and a stale base-graph cache there is pruned', (t) => {
  const host = scratchHostTmp(t, 'impact-cache-base-');
  const tree = 'a'.repeat(40);
  const basePath = cachePathForBase(tree, ['lib', 'tests']);
  assert.equal(path.dirname(basePath), impactCacheDir(), 'the base-graph cache lives with the impact-graph cache');
  assert.match(path.basename(basePath), BASE_CACHE_NAME_RE, 'the base-graph cache keeps its name shape');
  assert.equal(basePath, cachePathForBase(tree, ['lib', 'tests']), 'the same tree and roots name the same file');
  assert.equal(basePath, cachePathForBase(tree, ['tests', 'lib']), 'root order does not mint a second cache');
  assert.notEqual(basePath, cachePathForBase('b'.repeat(40), ['lib', 'tests']));

  const root = cacheFixture(host);
 // Planted BEFORE the first write: the sweep is once per process per directory (see above).
  fs.mkdirSync(impactCacheDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(basePath, '{}\n');
  const old = new Date(Date.now() - 30 * DAY_MS);
  fs.utimesSync(basePath, old, old);

  fs.rmSync(path.join(impactCacheDir(), PRUNE_STAMP_NAME), { force: true }); // the first build's hourly prune stamp
  loadOrBuildGraph(root, { roots: ['lib', 'tests'] });
  assert.equal(fs.existsSync(basePath), false, 'a base-graph cache older than 7 days is pruned by the same pass');
});

test('the prune refuses the shared host temp root itself, so no write ever walks $TMPDIR', (t) => {
  const host = scratchHostTmp(t, 'impact-cache-hostroot-');
  const decoy = path.join(host, `ctm-memda-impact-graph-${'f'.repeat(16)}.json`);
  fs.mkdirSync(path.join(host, 'unrelated-entry'), { recursive: true });
  fs.writeFileSync(decoy, '{}\n');
  const old = new Date(Date.now() - 30 * DAY_MS);
  fs.utimesSync(decoy, old, old);
  fs.utimesSync(path.join(host, 'unrelated-entry'), old, old);

  const worked = pruneStaleImpactCaches(host, { swept: new Set() });
  assert.deepEqual(worked, { inspected: 0, statted: 0, removed: 0, skipped: false, refused: true },
    'the shared host temp root is refused, never walked');
  assert.ok(fs.existsSync(decoy), 'nothing the shared host tmp dir holds is removed by the prune');
  assert.ok(fs.existsSync(path.join(host, 'unrelated-entry')), 'and nothing else in it is touched either');
});

test('the transition sweep drains leaked test prefixes (age-gated, uid-checked) and nothing else', (t) => {
  const host = makeScratch('leaked-prefix-host-');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'leaked-prefix-outside-'));
  t.after(() => {
    fs.rmSync(host, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const marker = path.join(host, '.legacy-sweep-marker');
  assert.equal(LEAKED_TEST_TMP_MIN_AGE_MS, DAY_MS, 'the leaked sweep is age-gated at 24 h');

  const OLD = 3 * DAY_MS;
  const mk = (name, { dir = false, ageMs = 0 } = {}) => {
    const full = path.join(host, name);
    if (dir) fs.mkdirSync(full, { recursive: true });
    else fs.writeFileSync(full, '{}\n');
    if (ageMs) { const when = new Date(Date.now() - ageMs); fs.utimesSync(full, when, when); }
    return full;
  };
  const oldEntries = [
    mk('slot-broker-test-abc123', { dir: true, ageMs: OLD }),
    mk('privacy-scan-home-xyz', { dir: true, ageMs: OLD }),
    mk('impact-graph-test-old', { dir: true, ageMs: OLD }),
    mk('impact-graph-legacy', { dir: true, ageMs: OLD }),
    mk(`ctm-memda-impact-graph-${'c'.repeat(16)}.json`, { ageMs: OLD }),
    mk(`ctm-memda-impact-base-${'d'.repeat(20)}.json`, { ageMs: OLD }),
  ];
  const freshEntries = [
    mk('slot-broker-test-fresh', { dir: true }),
    mk('privacy-scan-home-fresh', { dir: true }),
    mk('impact-graph-test-fresh', { dir: true }),
    mk(`ctm-memda-impact-graph-${'e'.repeat(16)}.json`),
  ];
  const untouched = ['ctm-memda-gate.12345', 'ctm-memda-scoped-smoke-release', 'ctm-memda-test-slots', 'foo-123']
    .map((name) => mk(name, { dir: true }));
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep me\n');
  const link = path.join(host, 'slot-broker-test-link');
  fs.symlinkSync(outside, link);
  fs.lutimesSync(link, new Date(Date.now() - OLD), new Date(Date.now() - OLD));

  const realReaddir = fs.readdirSync;
  let readdirs = 0;
  const fsImpl = { ...fs, readdirSync: (...args) => { readdirs += 1; return realReaddir(...args); } };
  const result = sweepLegacyRunRoots({ hostTmpdir: host, markerPath: marker, now: Date.now(), processStarts: () => new Map(), fsImpl });

  assert.equal(result.complete, true);
  assert.equal(result.skipped, false);
  assert.equal(readdirs, 1, 'ONE readdir serves both candidate sets');
  assert.deepEqual([...result.removed].sort(), [...oldEntries].sort(), 'exactly the old test-owned entries are reclaimed');
  assert.deepEqual([...result.kept].sort(), [...freshEntries].sort(), 'a fresh test-owned entry is kept');
  for (const entry of oldEntries) assert.equal(fs.existsSync(entry), false, `${path.basename(entry)} is gone`);
  for (const entry of [...freshEntries, ...untouched]) assert.ok(fs.existsSync(entry), `${path.basename(entry)} is untouched`);
  assert.ok(fs.existsSync(link), 'a planted symlink is skipped, never unlinked');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep me\n', 'the link is never followed into its target');
  assert.ok(fs.existsSync(marker), 'a complete pass writes the marker');

 // The uid check: with the sweep's own seam pointed at another uid, every entry is foreign
 // and nothing is ours to remove (a second marker keeps the interval gate out of the way).
  const foreign = sweepLegacyRunRoots({ hostTmpdir: host, markerPath: path.join(host, '.other-uid-marker'), now: Date.now(), processStarts: () => new Map(), uid: 987654321 });
  assert.deepEqual(foreign.removed, [], "another uid's entries are never removed");
  assert.deepEqual(foreign.kept, []);
  for (const entry of freshEntries) assert.ok(fs.existsSync(entry), `${path.basename(entry)} survives a foreign-uid pass`);
});

test('the leaked-prefix sweep respects the shared budget, removal cap and marker interval', (t) => {
  const host = makeScratch('leaked-prefix-budget-');
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  const marker = path.join(host, '.legacy-sweep-marker');
  const old = new Date(Date.now() - 3 * DAY_MS);
  const dirs = ['slot-broker-test-b01', 'slot-broker-test-b02', 'slot-broker-test-b03'].map((name) => {
    const dir = path.join(host, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.utimesSync(dir, old, old);
    return dir;
  });
  const call = (extra) => sweepLegacyRunRoots({ hostTmpdir: host, markerPath: marker, processStarts: () => new Map(), ...extra });

  const zero = call({ budgetMs: 0 });
  assert.equal(zero.complete, false);
  assert.deepEqual(zero.removed, []);
  assert.equal(fs.existsSync(marker), false, 'an incomplete pass writes no marker');
  assert.ok(dirs.every((dir) => fs.existsSync(dir)), 'and removes nothing past its budget');

 // Leaked entries have their own cap; the run-root cap does not throttle them, the time box does.
  assert.equal(call({ maxRemovals: 0, budgetMs: 0 }).removed.length, 0, 'the time box still bounds them');
  const capped = call({ leakedMaxRemovals: 1, maxRemovals: 0 });
  assert.equal(capped.complete, false);
  assert.equal(capped.removed.length, 1);

  const realReaddir = fs.readdirSync;
  let readdirs = 0;
  const fsImpl = { ...fs, readdirSync: (...args) => { readdirs += 1; return realReaddir(...args); } };
  const rest = call({ fsImpl });
  assert.equal(rest.complete, true);
  assert.equal(rest.removed.length, 2);
  assert.equal(readdirs, 1);
  assert.ok(dirs.every((dir) => !fs.existsSync(dir)), 'the resuming pass finishes the pile');
  assert.ok(fs.existsSync(marker));

  const settled = call({ fsImpl, budgetMs: 0 });
  assert.deepEqual(settled, { removed: [], kept: [], complete: true, skipped: true });
  assert.equal(readdirs, 1, 'a written marker skips the pass and its readdir entirely');
});
