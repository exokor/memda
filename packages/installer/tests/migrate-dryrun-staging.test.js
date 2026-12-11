'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// A DRY RUN owns ONE private staging root too (lib/migrate/run-staging.js).
//
// The defect this file pins: `--dry-run` writes nothing under `--home`, so its staged copies kept their
// long-standing placement -- a `mkdtemp` per site under the SYSTEM TEMP folder (`os.tmpdir()`,
// run-staging.js's `ensureRoot` returned null for a dry run). On a real home that is a full private
// copy of every source database -- many GB, with sealed provider-key rows inside -- in a
// world-traversable directory outside the run's control. What is pinned here:
//
//   (a) a dry run creates NO directory under the system temp dir except the ONE private root it owns
//       (0700), every staged copy is made under that root, every staged file is 0600, and the root is
//       gone again when the run ends -- with the temp dir byte-identical to how the run found it;
//   (b) the same run with `--staging-dir`: the run's root is a private child of the directory the
//       operator named, and it goes away with the run -- the given directory itself survives, with its
//       mode and its contents untouched;
//   (c) `--staging-dir` is refused (exit 2, nothing written) when it does not exist, is not a
//       directory, or is inside `--from`;
//   (d) a dry run that REFUSES at the plan stage still removes its root;
//   (e) the interrupt path is the shared one: the handler is installed exactly while the run owns the
//       root, and a real SIGTERM removes a DRY RUN's root and re-raises the signal;
//   (f) the pre-switch pending-work count: `pending_approvals=` and the undelivered-input count, 0 and
//       non-zero, and the WARNING (never a refusal) on `--apply`.
//
// Safety: every fixture is SYNTHETIC and under `fs.mkdtempSync(os.tmpdir())` (tests/fixtures/synthetic-home.js
// refuses to build anywhere else), asserted to be under the system temp dir before the first write; the
// synthetic `core.db` is built in the test's own temp dir. Nothing here opens, lists or writes a real
// data home, state dir or cache dir; no port is bound, no service is started, no network call is made
// (the run's own service/exec/integration seams are injected). Fixture names are invented, and every
// brand-spelled expectation comes from ../lib/brand.js -- never a literal -- because this file is
// published and the export renames the CURRENT brand.

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate, formatMigrate } = require('../lib/migrate');
const {
  createRunStaging, checkStagingDir, stagingDirOption, STAGE_DIR_PREFIX, SIGNALS,
  checkStagingOption, sweepStaging, sweepStaleStaging, writeOwnerMarker, readOwnerMarker, pidRunning, pidFromStageName,
  OWNER_MARKER, STAGE_CHILD_NAMES,
} = require('../lib/migrate/run-staging');
const { countPendingWork, planPendingWork, formatPendingWork, countTranscriptTwins } = require('../lib/migrate/pending-work');
const { CURRENT, LEGACY } = require('../lib/brand');
const { stoppedCheckout, tmpDir } = require('./helpers');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');

const DATA_DIR_NAME = 'data';
const ENV_PINS = 'CTM_TELEMETRY=0\nCTM_FEEDBACK_URL=https://feedback.example.invalid/submit\n';

// ------------------------------------------------------------------------------------------------
// fixture + seams (the same real-shape home and the same stubs migrate-run-staging.test.js drives)
// ------------------------------------------------------------------------------------------------

function fixture(t, options = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dryrun-stage-')));
  assert.equal(path.dirname(base), fs.realpathSync(os.tmpdir()), 'the fixture root is under os.tmpdir()');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const home = buildRealShapedHome({ base, ...options });
  fs.writeFileSync(path.join(home.dataDir, '.env'), ENV_PINS);
  const productDir = path.join(home.legacySource, LEGACY.spellings[8]);
  fs.mkdirSync(productDir, { recursive: true });
  fs.writeFileSync(path.join(productDir, 'package.json'), '{ "name": "legacy" }\n');
  return home;
}

function runOptions(f, extra = {}) {
  return {
    from: f.srcRoot,
    home: f.toHome,
    homedir: f.toHome,
    platform: 'linux',
    port: 4599,
    legacySource: f.legacySource,
    integrations: {
      planIntegrations: () => ({ items: [], refusals: [] }),
      applyIntegrations: () => ({ applied: [], backedUp: [] }),
      finalizeIntegrations: () => ({ removed: [] }),
      rollbackIntegrations: () => ({ restored: [] }),
    },
    service: { startService: async () => ({ running: true, pid: 4242 }), stopService: async () => ({ stopped: true }) },
    exec: (file, args = []) => (args.includes('is-active') ? { status: 0, stdout: 'inactive\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }),
    log: () => {},
    ...stoppedCheckout(f.base),
    ...extra,
  };
}

// `os.tmpdir()` (and so the run's own default staging root) resolves to a fresh watched directory for
// the duration of one test; the real one is put back afterwards.
function watchTmp(t) {
  const watched = tmpDir(t, 'dryrun-stage-watch-');
  const saved = { TMPDIR: process.env.TMPDIR, SQLITE_TMPDIR: process.env.SQLITE_TMPDIR };
  process.env.TMPDIR = watched;
  delete process.env.SQLITE_TMPDIR;
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  return watched;
}

// An fs seam that RECORDS what the run creates and chmods: the only way to see a staged FILE's mode
// (the copy is removed again inside the same call) and the run's own root's mode.
function recordingFs(calls) {
  const record = (kind, target) => { calls.push({ kind, target: typeof target === 'string' ? path.resolve(target) : target }); };
  return {
    ...fs,
    mkdtempSync: (prefix, ...rest) => {
      const dir = fs.mkdtempSync(prefix, ...rest);
      record('mkdtemp', dir);
      return dir;
    },
    mkdirSync: (dir, ...rest) => {
      const made = fs.mkdirSync(dir, ...rest);
      record('mkdir', dir);
      return made;
    },
    copyFileSync: (src, dst, ...rest) => {
      const out = fs.copyFileSync(src, dst, ...rest);
      record('copy', dst);
      return out;
    },
    chmodSync: (file, mode) => {
      calls.push({ kind: 'chmod', target: path.resolve(file), mode });
      return fs.chmodSync(file, mode);
    },
  };
}

const under = (parent, child) => child === parent || child.startsWith(`${parent}${path.sep}`);

// The 0700/0600 assertions are POSIX-only: win32 has no mode bits to read back (`chmod` there is a
// no-op on the mode), so they are skipped there -- the rule migrate-rehearse-readonly-source.test.js
// already follows.
const POSIX = process.platform !== 'win32';
// Every name at or under `dir`, sorted: the "byte-identical to before" reading of a directory tree.
function treeNames(dir) {
  const out = [];
  const walk = (current, prefix) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      out.push(`${prefix}${name}${fs.statSync(full).isDirectory() ? '/' : ''}`);
      if (fs.statSync(full).isDirectory()) walk(full, `${prefix}${name}/`);
    }
  };
  walk(dir, '');
  return out.sort();
}

const stageRootIn = (dir) => {
  const name = fs.readdirSync(dir).find((entry) => entry.startsWith(STAGE_DIR_PREFIX));
  return name ? path.join(dir, name) : null;
};

// ------------------------------------------------------------------------------------------------
// (a) a dry run: ONE private root under the system temp dir, 0700/0600, gone with the run
// ------------------------------------------------------------------------------------------------

test('dry-run staging: a dry run owns one 0700 root in the temp dir, stages 0600 files, and removes it', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const before = treeNames(watched);
  const calls = [];
  const seen = [];

  const result = await runMigrate(runOptions(f, {
    dryRun: true,
    fs: recordingFs(calls),
    // Sampled at the census boundary: the provider-key read, the census and the pending-work read have
    // all staged by then, and the run root is still there (a dry run returns just after this point).
    crash: (name) => {
      if (name !== 'census') return;
      const root = stageRootIn(watched);
      seen.push({
        dir: root,
        exists: Boolean(root),
        mode: root ? fs.statSync(root).mode & 0o777 : null,
        top: fs.readdirSync(watched),
        underHome: fs.readdirSync(f.toHome),
      });
    },
  }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);

  // The run owns a root, it is the run's own (not a caller's), and it is ONE directory directly inside
  // the watched temp dir -- not one `mkdtemp` per staging site.
  assert.equal(result.staging.owner, 'run');
  assert.equal(result.staging.dryRun, true);
  const root = result.staging.dir;
  assert.ok(root && under(watched, root), `the dry run's root is inside the system temp dir: ${root}`);
  assert.ok(path.basename(root).startsWith(STAGE_DIR_PREFIX), path.basename(root));
  assert.deepEqual(seen.map((sample) => sample.exists), [true], JSON.stringify(seen));
  if (POSIX) assert.deepEqual(seen.map((sample) => sample.mode), [0o700], JSON.stringify(seen));
  assert.deepEqual(seen[0].underHome, [], 'nothing at all was created under --home');
  assert.ok(seen[0].top.includes(path.basename(root)), JSON.stringify(seen[0].top));

  // Every directory the run made and every copy it wrote is inside the run's own root: nothing in the
  // temp dir beside it, and nothing under the target.
  const outside = calls.filter((call) => call.kind !== 'chmod').filter((call) => !under(root, call.target));
  assert.deepEqual(outside, [], 'every directory and copy the run made is under its own root');
  assert.ok(calls.some((call) => call.kind === 'mkdtemp' && under(root, call.target)), 'the staged copies are made under the run root');
  assert.ok(calls.some((call) => call.kind === 'copy' && under(root, call.target)), 'a staged copy of a source database lives under the run root');
  // The run root is chmodded 0700 (mkdir's mode is trimmed by umask), and every staged file is 0600.
  if (POSIX) {
    assert.ok(calls.some((call) => call.kind === 'chmod' && call.mode === 0o700 && call.target === root), 'the root is owner-only');
    const stagedFiles = calls.filter((call) => call.kind === 'chmod' && call.mode === 0o600);
    assert.ok(stagedFiles.length > 0, 'at least one staged file was made owner-only');
    assert.ok(stagedFiles.every((call) => under(root, call.target)), JSON.stringify(stagedFiles));
  }

  // The run's directory goes with the run, and the temp dir is exactly as it was found.
  assert.equal(fs.existsSync(root), false, 'the staging root is removed with the run');
  assert.deepEqual(treeNames(watched), before, 'the system temp dir is byte-identical to before the run');
  assert.deepEqual(fs.readdirSync(f.toHome), [], 'nothing at all is left under --home');
});

// ------------------------------------------------------------------------------------------------
// (a') the count line the dry run prints about where its copies went
// ------------------------------------------------------------------------------------------------

test('dry-run staging: the dry-run summary names the private root it staged in', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const lines = [];

  const result = await runMigrate(runOptions(f, { dryRun: true, log: (line) => lines.push(line) }));
  const text = lines.join('\n');

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.match(text, /staging: dry run -- private copies under .* \(mode 0700, removed with the run\); nothing is written under --home/);
  assert.ok(text.includes(result.staging.dir), text);
  assert.ok(under(watched, result.staging.dir), result.staging.dir);
  assert.equal(fs.existsSync(result.staging.dir), false, 'and it is gone by the time the summary is read');
  // The pending-work count line rides on the same summary (pending-work.js): a fixture with no core.db
  // reports the count as UNKNOWN, never as a confident 0.
  assert.match(text, /pending_approvals=unknown pending_input_envelopes=unknown/);
});

// ------------------------------------------------------------------------------------------------
// (b) `--staging-dir`: the run's root is a private child of the directory the operator named
// ------------------------------------------------------------------------------------------------

test('dry-run staging: --staging-dir holds the run root, and survives the run untouched', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const stagingDir = path.join(f.base, 'operator-staging');
  const inner = path.join(stagingDir, 'keep-me');
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(inner, 'keep.txt'), 'mine\n');
  fs.chmodSync(stagingDir, 0o755);
  const before = treeNames(stagingDir);
  const calls = [];
  const seen = [];

  const result = await runMigrate(runOptions(f, {
    dryRun: true,
    stagingDir,
    fs: recordingFs(calls),
    crash: (name) => {
      if (name !== 'census') return;
      seen.push({
        children: fs.readdirSync(stagingDir).sort(),
        childrenModes: fs.readdirSync(stagingDir).map((name) => fs.statSync(path.join(stagingDir, name)).mode & 0o777),
        modes: [fs.statSync(stagingDir).mode & 0o777],
      });
    },
  }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.staging.owner, 'caller');
  assert.equal(result.staging.dir, stagingDir);
  assert.equal(result.staging.dryRun, true);

  // While the run held it: the operator's own directory, plus the run's private 0700 children (the
  // staged copies and the SQLite temp dir the run pinned there) and its own owner marker (0600).
  assert.equal(seen.length, 1, JSON.stringify(seen));
  assert.ok(seen[0].children.includes('keep-me'), JSON.stringify(seen[0].children));
  assert.ok(seen[0].children.includes(OWNER_MARKER), `the run marks the directory it stages in: ${JSON.stringify(seen[0].children)}`);
  const runChildren = seen[0].children.filter((name) => name !== 'keep-me' && name !== OWNER_MARKER);
  assert.ok(runChildren.length > 0, `the run created its own children there: ${JSON.stringify(seen[0].children)}`);
  if (POSIX) {
    assert.equal(seen[0].modes[0], 0o755, 'the run never chmods the directory it was given');
    const modeOf = (name) => seen[0].childrenModes[seen[0].children.indexOf(name)];
    assert.ok(runChildren.every((name) => modeOf(name) === 0o700), JSON.stringify(seen[0]));
    assert.equal(modeOf(OWNER_MARKER), 0o600, 'and its marker is owner-only');
  }

  // Everything the run made is inside it, and the run removed exactly what it created.
  const outside = calls.filter((call) => call.kind !== 'chmod').filter((call) => !under(stagingDir, call.target));
  assert.deepEqual(outside, [], 'every directory and copy the run made is inside --staging-dir');
  assert.deepEqual(treeNames(stagingDir), before, 'the operator directory survives the run untouched');
  if (POSIX) assert.equal(fs.statSync(stagingDir).mode & 0o777, 0o755, 'and with its mode');
  assert.deepEqual(fs.readdirSync(f.toHome), [], 'nothing is written under --home');
  assert.deepEqual(fs.readdirSync(watched), [], 'and nothing in the system temp dir');
});

// ------------------------------------------------------------------------------------------------
// (b') the disk pre-check: a dry run measures the STAGING filesystem alone; a real run with
// `--staging-dir` on another filesystem measures both
// ------------------------------------------------------------------------------------------------

// A stubbed `statfsSync`: `available` bytes on every filesystem, and the dirs it was asked about.
function fixedFreeSpace(available, asked = []) {
  return (dir) => {
    asked.push(dir);
    return { bsize: 4096, blocks: 0, bfree: 0, bavail: Math.floor(available / 4096), files: 0, ffree: 0 };
  };
}

// An fs seam that reports a DIFFERENT device for paths under `dir` (a second filesystem), which is what
// the pre-check's `sameFilesystem` reads.
function otherDeviceFs(dir, dev) {
  return {
    ...fs,
    statSync: (target, ...rest) => {
      const stat = fs.statSync(target, ...rest);
      if (!under(dir, path.resolve(target))) return stat;
      return new Proxy(stat, { get: (stats, key) => (key === 'dev' ? dev : stats[key]) });
    },
  };
}

test('dry-run staging: the disk pre-check measures the staging filesystem alone', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const asked = [];
  const lines = [];

  const result = await runMigrate(runOptions(f, { dryRun: true, statfs: fixedFreeSpace(2 ** 50, asked), log: (line) => lines.push(line) }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(result.disk.checks.length, 1, JSON.stringify(result.disk.checks));
  assert.equal(result.disk.checks[0].name, 'staging', 'a dry run writes nothing under the target');
  assert.ok(under(watched, result.disk.checks[0].path), result.disk.checks[0].path);
  assert.equal(result.disk.need, result.disk.stagingPeak + result.disk.margin, 'the staging peak plus the margin');
  assert.deepEqual(asked, [result.disk.checks[0].path], 'only the staging filesystem is read');
  assert.match(lines.join('\n'), /disk \(staging\): need=\d+ available=/);

  // The same dry run on a filesystem that cannot hold the staging peak refuses -- with nothing written.
  const tight = await runMigrate(runOptions(f, { dryRun: true, statfs: fixedFreeSpace(4096) }));
  assert.equal(tight.exitCode, 1, tight.refusals.join('; '));
  assert.match(tight.refusals.join('; '), /not enough disk space/);
  assert.equal(fs.existsSync(path.join(f.toHome, CURRENT.homeDirName)), false, 'nothing was written under the target');
});

test('dry-run staging: a real run with --staging-dir on another filesystem checks both', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const stagingDir = path.join(f.base, 'operator-staging');
  fs.mkdirSync(stagingDir);
  const asked = [];

  const result = await runMigrate(runOptions(f, {
    verb: 'apply',
    stagingDir,
    fs: otherDeviceFs(stagingDir, 987654),
    statfs: fixedFreeSpace(2 ** 50, asked),
  }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.deepEqual(result.disk.checks.map((check) => check.name), ['target', 'staging'], JSON.stringify(result.disk.checks));
  assert.equal(result.disk.checks[0].path, f.toHome, 'the target side is measured where the run writes');
  assert.equal(result.disk.checks[1].path, stagingDir);
  assert.equal(result.disk.checks[0].need, result.disk.targetBytes + result.disk.margin, 'the filesystems are separate: neither carries the other');
  assert.equal(result.disk.checks[1].need, result.disk.stagingPeak + result.disk.margin);
  assert.deepEqual(asked.slice().sort(), [f.toHome, stagingDir].sort());
  assert.deepEqual(fs.readdirSync(watched), [], 'the run never fell back to the system temp dir');
  assert.deepEqual(fs.readdirSync(stagingDir), [], 'and removed its own children from --staging-dir');
});

// ------------------------------------------------------------------------------------------------
// (c) `--staging-dir` refusals: exit 2, nothing written
// ------------------------------------------------------------------------------------------------

test('dry-run staging: a --staging-dir that does not exist, is a file, or is inside --from is exit 2', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const filePath = path.join(f.base, 'not-a-dir');
  fs.writeFileSync(filePath, 'a file\n');
  // Existing, writable, and inside the home being read: the one refusal a naive run would accept and
  // then stage the owner's databases next to the originals.
  const insideFrom = path.join(f.srcRoot, 'staging-here');
  fs.mkdirSync(insideFrom, { recursive: true });

  const cases = [
    { dir: path.join(f.base, 'missing-staging'), pattern: /--staging-dir does not exist/, created: false },
    { dir: filePath, pattern: /--staging-dir is not a directory/, created: true },
    { dir: insideFrom, pattern: /--staging-dir is inside the install being read \(--from\)/, created: true },
  ];
  for (const { dir, pattern, created } of cases) {
    const result = await runMigrate(runOptions(f, { dryRun: true, stagingDir: dir }));
    assert.equal(result.exitCode, 2, `${dir}: ${result.refusals.join('; ')}`);
    assert.equal(result.ok, false);
    assert.match(result.refusals.join('; '), pattern);
    assert.ok(result.refusals.join('; ').includes(dir), `the refusal names the directory: ${result.refusals.join('; ')}`);
    assert.equal(fs.existsSync(dir), created, `${dir}: the run created nothing`);
    assert.deepEqual(fs.readdirSync(f.toHome), [], 'nothing is written under --home');
    assert.deepEqual(fs.readdirSync(watched), [], 'and nothing in the system temp dir');
  }
  // The same three refusals for a REAL run: the check is not dry-run-only.
  const real = await runMigrate(runOptions(f, { verb: 'apply', stagingDir: path.join(f.base, 'missing-staging') }));
  assert.equal(real.exitCode, 2, real.refusals.join('; '));
  assert.match(real.refusals.join('; '), /--staging-dir does not exist/);
  assert.equal(fs.existsSync(path.join(f.toHome, CURRENT.homeDirName)), false, 'nothing was written under the target');

  // And the seam-level reading of the same rule, with the source home as the operand.
  assert.equal(checkStagingDir({ dir: insideFrom, from: f.srcRoot }).ok, false);
  assert.equal(checkStagingDir({ dir: f.base, from: f.srcRoot }).ok, true, 'a sibling of the source home is fine');
  assert.equal(stagingDirOption({ stagingDir: '/a' }), path.resolve('/a'));
  assert.equal(stagingDirOption({ stagingRoot: '/b' }), path.resolve('/b'), 'the rehearsal spelling is the same concept');
  assert.equal(stagingDirOption({}), null);
});

// ------------------------------------------------------------------------------------------------
// (d) a dry run that REFUSES at the plan stage still removes its root
// ------------------------------------------------------------------------------------------------

test('dry-run staging: a refusing dry run still removes the root it staged in', async (t) => {
  const f = fixture(t, { extraUnclassified: true });
  const watched = watchTmp(t);
  const calls = [];

  const result = await runMigrate(runOptions(f, { dryRun: true, fs: recordingFs(calls) }));

  assert.equal(result.exitCode, 1, result.refusals.join('; '));
  assert.equal(result.partial, false, 'nothing was written under the target');
  const roots = calls.filter((call) => call.kind === 'mkdtemp' && path.dirname(call.target) === watched);
  assert.equal(roots.length, 1, `the run made exactly one private root in the temp dir: ${JSON.stringify(calls)}`);
  assert.ok(path.basename(roots[0].target).startsWith(STAGE_DIR_PREFIX), path.basename(roots[0].target));
  assert.ok(calls.some((call) => call.kind === 'mkdir' && under(roots[0].target, call.target)), 'and staged inside it');
  assert.deepEqual(fs.readdirSync(watched), [], 'and removed it again');
  assert.deepEqual(fs.readdirSync(f.toHome), [], 'nothing at all is left under --home');
});

// ------------------------------------------------------------------------------------------------
// (e) the interrupt path: the shared handler, for a dry run's root too
// ------------------------------------------------------------------------------------------------

test('dry-run staging: the run installs the shared handler exactly while it owns the root', (t) => {
  const base = tmpDir(t, 'dryrun-stage-handler-');
  const watched = watchTmp(t);
  const before = { SIGINT: process.listenerCount('SIGINT'), SIGTERM: process.listenerCount('SIGTERM') };
  const result = { dryRun: true, staging: null };
  const staging = createRunStaging({ options: { home: path.join(base, 'home') }, result, fs, log: () => {} });

  assert.equal(staging.runRoot(), null, 'no directory before the first stageDir() call');
  assert.equal(process.listenerCount('SIGTERM'), before.SIGTERM, 'and no handler either');

  const dir = staging.stageDir('census-stage');
  assert.ok(dir.startsWith(result.staging.dir));
  assert.ok(under(watched, result.staging.dir), result.staging.dir);
  if (POSIX) assert.equal(fs.statSync(result.staging.dir).mode & 0o777, 0o700);
  for (const signal of SIGNALS) assert.equal(process.listenerCount(signal), before[signal] + 1, `${signal}: one handler`);

  staging.drop();
  staging.drop(); // idempotent: the run's own `finally` and a refusal path can both call it
  assert.equal(fs.existsSync(result.staging.dir), false);
  for (const signal of SIGNALS) assert.equal(process.listenerCount(signal), before[signal], `${signal}: uninstalled`);
  assert.equal(staging.runRoot(), null);
  assert.equal(fs.existsSync(path.join(base, 'home')), false, 'nothing was created under --home');
});

// A child process that owns a DRY RUN's root (the real module, the real handler) under its own TMPDIR
// and then waits, so the parent's real SIGTERM is delivered while the root exists.
const SIGNAL_SCRIPT = [
  "const fs = require('node:fs');",
  'const { createRunStaging } = require(process.argv[1]);',
  'const tmp = process.argv[2];',
  'const ready = process.argv[3];',
  "process.env.TMPDIR = tmp;",
  'const result = { dryRun: true, staging: null };',
  'const staging = createRunStaging({ options: { home: process.argv[4] }, result, fs, log: () => {} });',
  "staging.stageDir('census-stage');",
  // Announce atomically (write a sibling, then rename): the parent polls for `ready` to EXIST, and a
  // plain write is visible as an empty file before its bytes land, which the parent would read as root ''.
  "fs.writeFileSync(ready + '.tmp', result.staging.dir + '\\n'); fs.renameSync(ready + '.tmp', ready);",
  // A parent that never signals is a failure, not a hang: die with a distinctive status.
  'setTimeout(() => process.exit(9), 60000);',
].join('');

const settle = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('dry-run staging: a real SIGTERM removes a dry run root and re-raises the signal', async (t) => {
  const base = tmpDir(t, 'dryrun-stage-signal-');
  const tmp = path.join(base, 'tmp');
  const home = path.join(base, 'home');
  fs.mkdirSync(tmp);
  fs.mkdirSync(home);
  const ready = path.join(base, 'ready');
  const child = childProcess.spawn(process.execPath,
    ['-e', SIGNAL_SCRIPT, path.join(__dirname, '..', 'lib', 'migrate', 'run-staging.js'), tmp, ready, home],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));

  const deadline = Date.now() + 20000;
  while (!fs.existsSync(ready) && child.exitCode === null && child.signalCode === null && Date.now() < deadline) await settle(20);
  assert.ok(fs.existsSync(ready), 'the child announced its staging root');
  const root = fs.readFileSync(ready, 'utf8').trim();
  assert.ok(under(tmp, root), `${root} is inside the child's own temp dir`);
  assert.ok(fs.existsSync(root), 'the dry run root exists while the child is alive');

  // Listen for the exit BEFORE signalling, so the outcome can never be emitted ahead of the listener.
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGTERM');
  const outcome = await exited;

  assert.equal(outcome.signal, 'SIGTERM', `the child dies by the signal it was sent (exit ${outcome.code})`);
  assert.equal(fs.existsSync(root), false, 'the dry run root went with the signal');
  assert.deepEqual(fs.readdirSync(tmp), [], 'nothing is left in the temp dir');
  assert.deepEqual(fs.readdirSync(home), [], 'and nothing under --home');
});

// ------------------------------------------------------------------------------------------------
// (f) the pre-switch pending-work count
// ------------------------------------------------------------------------------------------------

// The product's own DDL for the two tables, cut down to the columns the column manifest classifies
// (`column-classes.json`'s core.db tables), so a fixture database plans cleanly. Citations for the
// real DDL are in pending-work.js's header (packages/ctm/db/parts/04-runtime-kernel.js:196-247).
const manifestColumns = (table) => Object.keys(
  require('../lib/migrate/column-classes.json').dbs['core.db'].tables[table],
);

function buildCoreDb(dbPath, { approvals = 0, resolved = 0, undelivered = 0, delivered = 0 } = {}) {
  const db = new DatabaseSync(dbPath);
  const integer = (name) => /_ms$|^sequence$|^max_attempts$|^preflight_attempts$|^process_generation$/.test(name);
  try {
    for (const table of ['ctm_runtime_approvals', 'ctm_runtime_input_envelopes']) {
      const columns = manifestColumns(table).map((name) => `"${name}" ${integer(name) ? 'INTEGER' : 'TEXT'}`).join(', ');
      db.exec(`CREATE TABLE "${table}" (${columns});`);
    }
    const sessions = 'example-session-0001';
    for (let i = 0; i < approvals + resolved; i += 1) {
      const status = i < approvals ? 'pending' : 'approved';
      db.prepare(`INSERT INTO ctm_runtime_approvals (approval_id, ctm_session_id, status, requested_at_ms, resolved_at_ms, terminal_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(`approval-${i}`, sessions, status, 1000 + i, status === 'pending' ? 0 : 2000, status === 'pending' ? 0 : 2000, 3000);
    }
    for (let i = 0; i < undelivered + delivered; i += 1) {
      const isDelivered = i >= undelivered;
      db.prepare(`INSERT INTO ctm_runtime_input_envelopes (input_id, ctm_session_id, mode, source, created_at_ms, accepted_at_ms, delivered_at_ms, result, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(`input-${i}`, sessions, 'mailbox', 'runtime', 1000 + i, isDelivered ? 1500 : 0, isDelivered ? 1500 : 0, isDelivered ? 'delivered' : 'pending', 2000);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

test('pending work: the count is the product\'s own pending vocabulary, and 0 when nothing is open', (t) => {
  const base = tmpDir(t, 'dryrun-pending-');
  const home = tmpDir(t, 'dryrun-pending-home-');
  const noTwins = { bakWithoutPlain: 0, plainShorterThanBak: 0, measured: true, reason: null };
  const empty = buildCoreDb(path.join(base, 'empty.db'), {});
  assert.deepEqual(countPendingWork({ coreDbPath: empty, home }),
    { approvals: 0, envelopes: 0, measured: true, reason: null, transcripts: noTwins });
  assert.deepEqual(formatPendingWork({ verb: 'dry-run', pendingWork: countPendingWork({ coreDbPath: empty, home }) }),
    ['  pending_approvals=0 pending_input_envelopes=0 bak_without_plain=0 plain_shorter_than_bak=0']);

  // Two open approval rows and one envelope never delivered: resolved approvals and delivered
  // envelopes are not outstanding work, so neither of them is counted.
  const open = buildCoreDb(path.join(base, 'open.db'), { approvals: 2, resolved: 3, undelivered: 1, delivered: 4 });
  const work = countPendingWork({ coreDbPath: open, home });
  assert.deepEqual(work, { approvals: 2, envelopes: 1, measured: true, reason: null, transcripts: noTwins });
  assert.deepEqual(formatPendingWork({ verb: 'dry-run', pendingWork: work }),
    ['  pending_approvals=2 pending_input_envelopes=1 bak_without_plain=0 plain_shorter_than_bak=0']);

  // A dry run reports the numbers and nothing else; a real `--apply` adds ONE warning line -- never a
  // refusal (`refusals` is untouched by formatting).
  const applied = formatPendingWork({ verb: 'apply', pendingWork: work });
  assert.equal(applied.length, 2, JSON.stringify(applied));
  assert.match(applied[1], /^ {2}! pending work at the switch: 2 approval\(s\) still open, 1 input envelope\(s\) never delivered/);
  assert.deepEqual(formatPendingWork({ verb: 'apply', pendingWork: countPendingWork({ coreDbPath: empty, home }) }),
    ['  pending_approvals=0 pending_input_envelopes=0 bak_without_plain=0 plain_shorter_than_bak=0'],
    'a clean source prints no warning');

  // A count this run could not take is UNKNOWN, never 0: no file, an empty file, and a file that is
  // not a database at all.
  assert.equal(countPendingWork({ coreDbPath: path.join(base, 'nope.db') }).measured, false);
  fs.writeFileSync(path.join(base, 'empty-file.db'), '');
  assert.equal(countPendingWork({ coreDbPath: path.join(base, 'empty-file.db') }).measured, false);
  fs.writeFileSync(path.join(base, 'not-a-db.db'), 'not a database\n');
  const unreadable = countPendingWork({ coreDbPath: path.join(base, 'not-a-db.db') });
  assert.equal(unreadable.measured, false);
  assert.match(formatPendingWork({ verb: 'apply', pendingWork: unreadable }).join('\n'),
    /pending_approvals=unknown[\s\S]*! pending work: not measured \(.*file is not a database.*\); the count is not zero, it is unknown/);
});

test('pending work: a run reports the source count line, and `--apply` warns without refusing', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  // The source home grows a synthetic `core.db` the manifest already classifies: two approval rows are
  // still open and one input envelope was never delivered.
  buildCoreDb(path.join(f.dataDir, 'core.db'), { approvals: 2, resolved: 1, undelivered: 1, delivered: 1 });
  const lines = [];

  const dry = await runMigrate(runOptions(f, { dryRun: true, log: (line) => lines.push(line) }));
  assert.equal(dry.exitCode, 0, dry.refusals.join('; '));
  assert.deepEqual(dry.pendingWork, {
    approvals: 2, envelopes: 1, measured: true, reason: null,
    transcripts: { bakWithoutPlain: 0, plainShorterThanBak: 0, measured: true, reason: null },
  });
  const text = lines.join('\n');
  assert.match(text, /pending_approvals=2 pending_input_envelopes=1/, text);
  assert.doesNotMatch(text, /! pending work at the switch/, 'a dry run reports, it does not warn');

  // The count line is in the `--json` payload too (the result object is the payload).
  assert.equal(JSON.parse(JSON.stringify(dry)).pendingWork.approvals, 2);

  // And a real `--apply` over the same source prints the WARNING and does not refuse for it: the exit
  // code is the run's own business, the warning is not a refusal.
  const applied = await runMigrate(runOptions(f, { verb: 'apply', log: () => {} }));
  const warning = formatPendingWork(applied).join('\n');
  assert.match(warning, /! pending work at the switch: 2 approval\(s\) still open, 1 input envelope\(s\) never delivered/);
  assert.ok(!applied.refusals.some((line) => /pending work/.test(line)), applied.refusals.join('; '));
  assert.match(formatMigrate(applied), /pending_approvals=2 pending_input_envelopes=1/);

  // The plan-time half is what records it on the result; a caller with no result object still gets the
  // counts back.
  const plan = planPendingWork({ dataDir: f.dataDir, stagingDir: f.base, fs });
  assert.equal(plan.approvals, 2);
  assert.equal(plan.envelopes, 1);
  assert.deepEqual(fs.readdirSync(watched), [], 'the dry run staged nothing in the system temp dir outside its own root');
});

// ------------------------------------------------------------------------------------------------
// (g) The transcript-TWIN counts (`bak_without_plain`, `plain_shorter_than_bak`). A plain
// transcript that survives only as its `.jsonl.bak` twin -- or a plain file SHORTER than its twin --
// is the shape a boot must not answer with a fresh transcript, so the run reports it BEFORE the
// switch. Read-only (a `readdir` per directory, a `lstat` per twin pair), counts only, never a name.
// ------------------------------------------------------------------------------------------------

// A synthetic SOURCE home with the three session stores a real hub machine has, plus the shapes:
// a twin with no plain, a plain shorter than its twin, a plain longer than its twin (not a finding),
// and one pair nested three directories deep.
function buildTwinHome(t, name) {
  const home = tmpDir(t, `dryrun-twins-${name}-`);
  const write = (relative, content) => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  write('sessions/bak-only.jsonl.bak', 'b'.repeat(48));
  write('sessions/shorter.jsonl', 'p'.repeat(8));
  write('sessions/shorter.jsonl.bak', 'b'.repeat(48));
  write('sessions/longer.jsonl', 'p'.repeat(64));
  write('sessions/longer.jsonl.bak', 'b'.repeat(8));
  write('data/sessions/plain-only.jsonl', 'p'.repeat(16));
  write('live-data/sessions/project/slug/deep.jsonl.bak', 'b'.repeat(24)); // three directories below the store
  write('live-data/sessions/a/b/c/d/too-deep.jsonl.bak', 'b'.repeat(24)); // one directory deeper than a hub home nests
  return home;
}

test('R5-1: the twin counts are counts-only, over every session store, nested, and never a repair', (t) => {
  const home = buildTwinHome(t, 'counts');
  assert.deepEqual(countTranscriptTwins({ home }), {
    bakWithoutPlain: 2, plainShorterThanBak: 1, measured: true, reason: null,
  }, 'both nested stores were walked (three directories deep); a plain-longer pair is not a finding');

  // Nothing was created, moved or repaired by counting: every file is still where the fixture put it.
  assert.equal(fs.readFileSync(path.join(home, 'sessions/bak-only.jsonl.bak'), 'utf8'), 'b'.repeat(48));
  assert.equal(fs.existsSync(path.join(home, 'sessions/bak-only.jsonl')), false, 'a twin with no plain is REPORTED, never restored by the run');
  assert.equal(fs.readFileSync(path.join(home, 'sessions/shorter.jsonl'), 'utf8'), 'p'.repeat(8), 'a plain shorter than its twin is left alone');

  // Absent stores count 0 (a home that keeps no transcripts anywhere).
  const bare = tmpDir(t, 'dryrun-twins-bare-');
  assert.deepEqual(countTranscriptTwins({ home: bare }), {
    bakWithoutPlain: 0, plainShorterThanBak: 0, measured: true, reason: null,
  });

  // A store this run cannot read is UNKNOWN, never 0: a plain file where a directory is expected.
  const blocked = tmpDir(t, 'dryrun-twins-blocked-');
  fs.mkdirSync(path.join(blocked, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(blocked, 'live-data'), 'not a directory\n');
  const unmeasured = countTranscriptTwins({ home: blocked });
  assert.equal(unmeasured.measured, false);
  assert.equal(unmeasured.bakWithoutPlain, null);
  assert.match(unmeasured.reason, /live-data[/\\]sessions/);
  assert.match(formatPendingWork({ verb: 'dry-run', pendingWork: { approvals: 0, envelopes: 0, measured: true, reason: null, transcripts: unmeasured } }).join('\n'),
    /bak_without_plain=unknown plain_shorter_than_bak=unknown[\s\S]*! transcript twins: not measured \(.*\); the count is not zero, it is unknown/);

  // And no home at all is unmeasured too, never a silent 0.
  assert.equal(countTranscriptTwins({}).measured, false);
});

test('R5-1: a run reports the twin counts for its source home, on the count line and in the JSON result', async (t) => {
  const f = fixture(t);
  const write = (relative, content) => {
    const file = path.join(f.srcRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('sessions/bak-only.jsonl.bak', 'b'.repeat(48));
  write('data/sessions/shorter.jsonl', 'p'.repeat(8));
  write('data/sessions/shorter.jsonl.bak', 'b'.repeat(48));
  const lines = [];

  const dry = await runMigrate(runOptions(f, { dryRun: true, log: (line) => lines.push(line) }));
  assert.equal(dry.exitCode, 0, dry.refusals.join('; '));
  assert.deepEqual(dry.pendingWork.transcripts, {
    bakWithoutPlain: 1, plainShorterThanBak: 1, measured: true, reason: null,
  });
  const text = lines.join('\n');
  assert.match(text, /bak_without_plain=1 plain_shorter_than_bak=1/, text);
  assert.doesNotMatch(text, /! transcript twins/, 'a dry run reports the counts, it does not warn');
  assert.ok(!dry.refusals.some((line) => /twin/i.test(line)), dry.refusals.join('; '));
  // Counts only, never a name: no transcript file name reaches the report or the payload.
  assert.doesNotMatch(text, /bak-only\.jsonl|shorter\.jsonl/, text);
  assert.doesNotMatch(JSON.stringify(JSON.parse(JSON.stringify(dry)).pendingWork), /bak-only|shorter/, 'the JSON result carries counts, not names');
  // And nothing was repaired by reporting: the twin is still a twin with no plain file beside it.
  assert.equal(fs.existsSync(path.join(f.srcRoot, 'sessions/bak-only.jsonl')), false);

  const plan = planPendingWork({ dataDir: f.dataDir, home: f.srcRoot, stagingDir: f.base, fs });
  assert.deepEqual(plan.transcripts, { bakWithoutPlain: 1, plainShorterThanBak: 1, measured: true, reason: null });
});

// ------------------------------------------------------------------------------------------------
// (h) A STALE staging root -- a run that died without its cleanup (SIGKILL, power loss, OOM) -- is
// found and removed by the NEXT run, and only when it can be PROVEN stale (run-staging.js: the owner
// marker, `sweepStaging` / `sweepStaleStaging`).
//
//   (h1) a dead run's root in the system temp dir goes with the next dry run, with its byte count and
//        its report line;
//   (h2) a `<--home>/.migrate-stage-<pid>` root goes with the next real run, marker or no marker (the
//        name's own pid is the fallback proof);
//   (h3) a SYSTEM-TEMP-DIR root with no marker AND no pid in its name (an old-format leftover) cannot
//        be proven stale: the run LEAVES it, warns once, records it (`action: 'left'`) and carries on
//        (a run that does not stage into it cannot collide with it); the `--home`/`--staging-dir`
//        scopes keep the refusal -- an unprovable directory there could be in the run's way;
//   (h4) a root whose owner is ALIVE refuses the run (`another migrate run is in progress`) and is never
//        touched -- a live one in the temp dir is simply another run's, and neither stops nor moves it;
//   (h5) removal never follows a symlink out of the directory it removes;
//   (h6) a dry run REPORTS a stale `--home` root and leaves it alone (it writes nothing under --home);
//   (h7) the marker is on disk before the first staged copy, in every directory the run creates.
// ------------------------------------------------------------------------------------------------

// A pid that is certainly not running: a real `node -e 0` this test spawns and reaps.
function deadPid() {
  const child = childProcess.spawnSync(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  assert.equal(child.status, 0, 'the helper process ran to completion');
  return child.pid;
}

// The marker a run writes into every directory it creates, as a test writes it by hand.
function markerOf(pid) {
  return `${JSON.stringify({ pid, startedAtMs: 1 })}\n`;
}

function staleRoot(dir, { pid = null, payloadBytes = 0, payloadName = 'payload.bin' } = {}) {
  // Owner-only, the way the run creates its own root: a shared-temp candidate is reclaimed only when it
  // is a PRIVATE root this user owns, and a bare `mkdir` would inherit the ambient umask.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  if (pid !== null) fs.writeFileSync(path.join(dir, OWNER_MARKER), markerOf(pid), { mode: 0o600 });
  if (payloadBytes) fs.writeFileSync(path.join(dir, payloadName), Buffer.alloc(payloadBytes));
  return dir;
}

// The bytes the marker itself occupies for a given pid (the report counts the whole tree).
const markerBytes = (pid) => Buffer.byteLength(markerOf(pid));
const escaped = (text) => text.replace(/\./g, '\\.');

test('stale staging: a dry run removes a dead run root left in the system temp dir', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const pid = deadPid();
  const name = '.migrate-stage-EXA111';
  const stale = staleRoot(path.join(watched, name), { pid, payloadBytes: 1234 });
  const lines = [];

  const result = await runMigrate(runOptions(f, { dryRun: true, log: (line) => lines.push(line) }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(fs.existsSync(stale), false, 'the dead run root is gone');
  assert.deepEqual(result.staleStaging, [{ name, bytes: 1234 + markerBytes(pid), action: 'removed' }]);
  assert.match(lines.join('\n'), new RegExp(`^ {2}staging: removed stale ${escaped(name)} \\(owner pid ${pid} not running, ${1234 + markerBytes(pid)} bytes\\)$`, 'm'));
  // The run's own root went with the run, so the watched temp dir is empty again.
  assert.deepEqual(fs.readdirSync(watched), [], 'nothing is left in the system temp dir');
  assert.deepEqual(fs.readdirSync(f.toHome), [], 'and nothing was written under --home');
});

test('stale staging: a real run removes a dead run root under --home, marker or no marker', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const marked = deadPid();
  const named = deadPid();
  const withMarker = staleRoot(path.join(f.toHome, `.migrate-stage-${marked}`), { pid: marked, payloadBytes: 64 });
  // No marker at all: the `-<pid>` suffix of the home form stands in as the proof (a root left by a
  // build older than the marker).
  const nameOnly = staleRoot(path.join(f.toHome, `.migrate-stage-${named}`), { payloadBytes: 32 });
  const lines = [];

  const result = await runMigrate(runOptions(f, { verb: 'apply', log: (line) => lines.push(line) }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(fs.existsSync(withMarker), false, 'the marked root is gone');
  assert.equal(fs.existsSync(nameOnly), false, 'the unmarked root is gone (its name carried the pid)');
  assert.deepEqual(result.staleStaging.map((entry) => `${entry.name} ${entry.action}`).sort(),
    [`.migrate-stage-${marked} removed`, `.migrate-stage-${named} removed`].sort());
  assert.match(lines.join('\n'), new RegExp(`staging: removed stale \\.migrate-stage-${named} \\(owner pid ${named} not running, 32 bytes\\)`));
  assert.deepEqual(fs.readdirSync(f.toHome), [CURRENT.homeDirName], 'only the migrated install is left under --home');
  assert.deepEqual(fs.readdirSync(watched), [], 'and nothing in the system temp dir');
});

test('stale staging: a TEMP-dir root with no marker and no pid is left (not refused), and the run continues', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const name = '.migrate-stage-not-a-pid';
  const dir = staleRoot(path.join(watched, name), { payloadBytes: 8 });
  const lines = [];

  const result = await runMigrate(runOptions(f, { dryRun: true, log: (line) => lines.push(line) }));

  // The run CONTINUES (exit 0): a temp-dir root this run does not stage into cannot collide with its
  // own `mkdtemp` root, so an unprovable one is left, warned about once, and recorded -- never a
  // refusal (that refusal is what turned a concurrent run's lifecycle into a false exit 1).
  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.ok(!result.refusals.some((line) => /cannot prove/.test(line)), result.refusals.join('; '));
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'no-owner-marker' }]);
  assert.match(lines.join('\n'), new RegExp(`warning: not removing .*${escaped(name)}.*left for manual cleanup`));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['payload.bin'], 'and nothing was touched');
  assert.deepEqual(fs.readdirSync(f.toHome), [], 'nothing is written under --home either');
});

test('stale staging: a root whose owner is alive refuses the run and is left untouched', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const name = `.migrate-stage-${process.pid}`;
  const live = staleRoot(path.join(f.toHome, name), { pid: process.pid, payloadBytes: 16 });

  const result = await runMigrate(runOptions(f, { verb: 'apply' }));

  assert.equal(result.exitCode, 1, result.refusals.join('; '));
  assert.equal(result.refusals.join('; '), `another migrate run is in progress (${name})`);
  assert.deepEqual(fs.readdirSync(live).sort(), [OWNER_MARKER, 'payload.bin'], 'the live run root is untouched');
  assert.equal(fs.existsSync(path.join(f.toHome, CURRENT.homeDirName)), false, 'nothing was staged under the target');
  assert.deepEqual(fs.readdirSync(watched), [], 'and the system temp dir was not written either');

  // A LIVE run root in the system temp dir is another run's business: never touched, and never a
  // refusal either -- the names there are unique per run, so the two cannot interfere.
  fs.rmSync(live, { recursive: true, force: true }); // the same-home refusal moved out of the way
  const other = staleRoot(path.join(watched, '.migrate-stage-EXA222'), { pid: process.pid, payloadBytes: 16 });
  const second = await runMigrate(runOptions(f, { dryRun: true }));
  assert.equal(second.exitCode, 0, second.refusals.join('; '));
  assert.equal(fs.existsSync(other), true, 'the live run root in the temp dir survives');
  assert.deepEqual(second.staleStaging, []);
  fs.rmSync(other, { recursive: true, force: true });
});

test('stale staging: a symlink inside a stale root is unlinked, its target survives', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const pid = deadPid();
  const outside = path.join(f.base, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'do not delete me\n');
  const stale = staleRoot(path.join(watched, '.migrate-stage-EXA333'), { pid, payloadBytes: 10 });
  fs.symlinkSync(outside, path.join(stale, 'escape'), 'dir');
  fs.symlinkSync(path.join(outside, 'keep.txt'), path.join(stale, 'escape-file'), 'file');

  const result = await runMigrate(runOptions(f, { dryRun: true }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(fs.existsSync(stale), false, 'the stale root and the links inside it are gone');
  assert.equal(fs.existsSync(outside), true, 'the directory the link pointed at survives');
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'do not delete me\n');
});

test('stale staging: a dry run reports a stale --home root and leaves it alone', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const pid = deadPid();
  const name = `.migrate-stage-${pid}`;
  const stale = staleRoot(path.join(f.toHome, name), { pid, payloadBytes: 2048 });
  const before = fs.readdirSync(stale).sort();
  const lines = [];

  const result = await runMigrate(runOptions(f, { dryRun: true, log: (line) => lines.push(line) }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(fs.existsSync(stale), true, 'a dry run never writes under --home');
  assert.deepEqual(fs.readdirSync(stale).sort(), before, 'and does not touch what is there');
  assert.deepEqual(result.staleStaging, [{ name, bytes: 2048 + markerBytes(pid), action: 'would-remove' }]);
  assert.match(lines.join('\n'), new RegExp(`^ {2}staging: stale ${escaped(name)} under --home would be removed by a real run$`, 'm'));
  assert.deepEqual(fs.readdirSync(watched), [], 'the dry run own root is gone from the temp dir');
});

test('stale staging: every directory the run creates carries its marker, before the first copy', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const calls = [];
  let sampled = null;
  const recording = {
    ...fs,
    writeFileSync: (file, data, ...rest) => {
      calls.push({ kind: 'write', target: path.resolve(String(file)) });
      return fs.writeFileSync(file, data, ...rest);
    },
    copyFileSync: (src, dst, ...rest) => {
      calls.push({ kind: 'copy', target: path.resolve(String(dst)) });
      return fs.copyFileSync(src, dst, ...rest);
    },
  };

  const result = await runMigrate(runOptions(f, {
    dryRun: true,
    fs: recording,
    // Sampled at the census boundary, while the run still owns its root: the provider-key read, the
    // census, the pending-work read and the plan stage have all staged by then.
    crash: (step) => {
      if (step !== 'census') return;
      const root = stageRootIn(watched);
      if (!root) return;
      sampled = {
        root,
        marker: readOwnerMarker(root),
        children: fs.readdirSync(root).map((entry) => ({ name: entry, marker: readOwnerMarker(path.join(root, entry)) })),
        mode: fs.statSync(path.join(root, OWNER_MARKER)).mode & 0o777,
      };
    },
  }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.ok(result.staging && result.staging.dir, 'the dry run owned a root');
  assert.ok(sampled, 'the census boundary saw the run root');
  assert.equal(sampled.marker.pid, process.pid, 'the root carries this run as its owner');
  assert.ok(Number.isInteger(sampled.marker.startedAtMs), JSON.stringify(sampled.marker));
  if (process.platform !== 'win32') assert.equal(sampled.mode, 0o600, 'the marker is owner-only');
  for (const child of sampled.children) {
    // Each child carries its own marker; the two sites that RE-CREATE the directory they are handed
    // (census.js's `stageSource`, the engine's plan stage) take that child's marker with it, and the
    // run's own marker in the base directory is the proof for those. Either way the sweep always has
    // one -- never a directory that cannot be accounted for.
    assert.equal((child.marker || sampled.marker).pid, process.pid, `${child.name} is provably this run's (own marker or the base's)`);
  }
  assert.ok(sampled.children.length >= 3, `the run staged into several children: ${JSON.stringify(sampled.children.map((child) => child.name))}`);

  const firstMarker = calls.findIndex((call) => call.kind === 'write' && path.basename(call.target) === OWNER_MARKER);
  const firstCopy = calls.findIndex((call) => call.kind === 'copy');
  assert.ok(firstMarker >= 0, 'the run wrote its marker through the fs seam');
  assert.ok(firstCopy > firstMarker, `the marker precedes the first staged copy (${firstMarker} < ${firstCopy})`);
});

test('stale staging: the pid proof never reads a name it may not signal as dead', () => {
  assert.equal(pidFromStageName('.migrate-stage-1234'), 1234);
  assert.equal(pidFromStageName('.migrate-stage-abc'), null);
  assert.equal(pidFromStageName('.migrate-stage-12x'), null);
  assert.equal(pidFromStageName('census-stage'), null);
  assert.equal(pidRunning(process.pid), true, 'this process is running');
  assert.equal(pidRunning(0), true, 'pid 0 addresses a process GROUP: never read as dead');
  assert.equal(pidRunning(-1), true);
  assert.equal(pidRunning(deadPid()), false, 'a reaped child is gone');

  // The sweep names are exactly the stage directories index.js creates: a new call site cannot drift
  // out of the sweep (or into it) unnoticed.
  // index.js was split into index/{init,parts}/*.js: read the entry and every split part.
  const migrateDir = path.join(__dirname, '..', 'lib', 'migrate');
  const splitDir = path.join(migrateDir, 'index');
  const splitFiles = fs.readdirSync(splitDir, { recursive: true }).filter((name) => String(name).endsWith('.js')).sort();
  const source = [path.join(migrateDir, 'index.js'), ...splitFiles.map((name) => path.join(splitDir, String(name)))]
    .map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  const created = [...source.matchAll(/stageDir\('([^']+)'\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(created, [...STAGE_CHILD_NAMES].sort());
});

test('stale staging: the gated sweep leaves a read-only verb alone and records what it swept', (t) => {
  const base = tmpDir(t, 'stale-stage-prepare-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const pid = deadPid();
  const stale = staleRoot(path.join(home, `.migrate-stage-${pid}`), { pid, payloadBytes: 4 });
  const result = { dryRun: false };

  // `--status` stages nothing: it must not remove anything, and says nothing about staging roots.
  assert.equal(sweepStaging({ options: { home, verb: 'status' }, result, fs }), null);
  assert.equal(fs.existsSync(stale), true, 'a read-only verb removed nothing');
  assert.deepEqual(result.staleStaging, []);

  // `--apply` sweeps, and reports what it did on the result.
  assert.equal(sweepStaging({ options: { home, verb: 'apply' }, result, fs }), null);
  assert.equal(fs.existsSync(stale), false);
  assert.deepEqual(result.staleStaging, [{ name: path.basename(stale), bytes: 4 + markerBytes(pid), action: 'removed' }]);

  // The caller-named staging directory is a SEPARATE, earlier check (index.js runs it for every mode,
  // before the sweep): a missing one is exit 2 here, before anything is staged.
  const missing = checkStagingOption({ options: { home, verb: 'apply', stagingDir: path.join(base, 'nope') }, result: { dryRun: false }, fs });
  assert.equal(missing.exitCode, 2);
  assert.match(missing.reason, /--staging-dir does not exist/);

  // And the raw sweep seam: no candidates, nothing to say.
  assert.deepEqual(sweepStaleStaging({ options: { home }, result: { dryRun: false }, fs }), { ok: true, entries: [] });
});

test('stale staging: a stale child of --staging-dir is removed, and a live one refuses', (t) => {
  const base = tmpDir(t, 'stale-stage-named-');
  const stagingDir = path.join(base, 'operator-staging');
  fs.mkdirSync(stagingDir);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);

  const dead = deadPid();
  const child = path.join(stagingDir, 'census-stage');
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(child, 'copy.db'), Buffer.alloc(256));
  fs.writeFileSync(path.join(child, OWNER_MARKER), markerOf(dead), { mode: 0o600 });

  const result = { dryRun: true };
  assert.equal(sweepStaging({ options: { home, stagingDir }, result, fs }), null);
  assert.equal(fs.existsSync(child), false, 'a dead run child inside --staging-dir is removed');
  assert.equal(fs.existsSync(stagingDir), true, 'the directory the operator named survives');
  assert.deepEqual(result.staleStaging, [{ name: 'census-stage', bytes: 256 + markerBytes(dead), action: 'removed' }]);

  // A child whose owner is alive: the run refuses -- it is about to stage in that very directory.
  const live = path.join(stagingDir, 'plan-stage');
  fs.mkdirSync(live);
  fs.writeFileSync(path.join(live, OWNER_MARKER), markerOf(process.pid), { mode: 0o600 });
  const blocked = sweepStaging({ options: { home, stagingDir }, result: { dryRun: true }, fs });
  assert.equal(blocked.exitCode, 1);
  assert.match(blocked.reason, /another migrate run is in progress \(plan-stage\)/);
  assert.deepEqual(fs.readdirSync(live), [OWNER_MARKER], 'the live child is untouched');
});

test('stale staging: the run writes its own marker through the real fs, 0600', (t) => {
  const base = tmpDir(t, 'stale-stage-marker-');
  const dir = path.join(base, 'root');
  fs.mkdirSync(dir);
  assert.equal(writeOwnerMarker(dir, { fsImpl: fs, now: () => 4242 }), true);
  const marker = readOwnerMarker(dir, fs);
  assert.equal(marker.pid, process.pid);
  assert.equal(marker.startedAtMs, 4242);
  assert.equal(fs.readFileSync(path.join(dir, OWNER_MARKER), 'utf8'), `${JSON.stringify({ ...marker })}\n`);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, OWNER_MARKER)).mode & 0o777, 0o600);
});

// ------------------------------------------------------------------------------------------------
// entry points: the shared-temp scope reclaims ONLY a private root this user owns, under a
// parent that binds the name to them, with a trusted dead marker -- and FAILS CLOSED otherwise. Driven
// through the real `runMigrate` and the real CLI, with a private TMPDIR.
// ------------------------------------------------------------------------------------------------

const MIGRATE_BIN = require.resolve('../bin/create-memda');

test('R4 entry point: runMigrate leaves a temp root that is not a PRIVATE root (mode 0755)', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const name = '.migrate-stage-EXA0755';
  const dir = path.join(watched, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  fs.chmodSync(dir, 0o755); // group/other bits: not owner-only, so not provably this user's to remove
  fs.writeFileSync(path.join(dir, OWNER_MARKER), markerOf(deadPid()), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'payload.bin'), Buffer.alloc(8, 7));
  const lines = [];

  const result = await runMigrate(runOptions(f, { dryRun: true, log: (line) => lines.push(line) }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(fs.existsSync(dir), true, 'left untouched');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'candidate-not-owner-only' }]);
  assert.match(lines.join('\n'), /left for manual cleanup/);
  assert.deepEqual(fs.readdirSync(watched), [name], 'the run removed its own root and left only the foreign one');
});

test('R4 entry point: runMigrate leaves a temp root when the platform cannot establish ownership', async (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const name = '.migrate-stage-NOIDENT';
  const dir = path.join(watched, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, OWNER_MARKER), markerOf(deadPid()), { mode: 0o600 });

  // A platform that cannot name the current user: even a private root with a trusted dead marker is
  // left, because reclamation is refused outright (never on a guess).
  const result = await runMigrate(runOptions(f, { dryRun: true, platformSeam: { isWindows: () => true } }));

  assert.equal(result.exitCode, 0, result.refusals.join('; '));
  assert.equal(fs.existsSync(dir), true, 'left untouched');
  assert.deepEqual(result.staleStaging, [{ name, bytes: null, action: 'left', reason: 'ownership-unverifiable' }]);
  assert.deepEqual(fs.readdirSync(watched), [name], 'its own root was still cleaned up');
});

test('R4 entry point: the real binary reclaims a private dead root and leaves a non-private one', (t) => {
  const f = fixture(t);
  const watched = watchTmp(t);
  const dead = deadPid();
  const privateName = '.migrate-stage-EXA0700';
  const privateRoot = path.join(watched, privateName);
  fs.mkdirSync(privateRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(privateRoot, 0o700);
  fs.writeFileSync(path.join(privateRoot, OWNER_MARKER), markerOf(dead), { mode: 0o600 });
  fs.writeFileSync(path.join(privateRoot, 'payload.bin'), Buffer.alloc(16));
  const openName = '.migrate-stage-EXA0777';
  const openRoot = path.join(watched, openName);
  fs.mkdirSync(openRoot, { recursive: true, mode: 0o777 });
  fs.chmodSync(openRoot, 0o777);
  fs.writeFileSync(path.join(openRoot, OWNER_MARKER), markerOf(dead), { mode: 0o600 });

  const run = childProcess.spawnSync(process.execPath, [MIGRATE_BIN, 'migrate', '--from', f.srcRoot, '--home', f.toHome, '--dry-run', '--json'], {
    env: { ...process.env, HOME: f.toHome, TMPDIR: watched },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.exitCode, 0, JSON.stringify(payload.refusals));
  const byName = Object.fromEntries((payload.staleStaging || []).map((entry) => [entry.name, entry]));
  assert.equal(fs.existsSync(privateRoot), false, 'the private dead root is reclaimed');
  assert.equal(byName[privateName].action, 'removed');
  assert.equal(fs.existsSync(openRoot), true, 'the non-private root is left');
  assert.equal(byName[openName].action, 'left');
  assert.equal(byName[openName].reason, 'candidate-not-owner-only');
  assert.deepEqual(fs.readdirSync(watched).sort(), [openName], 'nothing else is left in the temp dir');
});

// Page-delta: the run's OWN snapshot is counted read-only in place, never staged as a
// second whole copy (a large core.db snapshot was being copied again by the pending-work count).
test('pending work: countFrom (the run\'s own snapshot) is read in place, the source is still staged', (t) => {
  const dir = tmpDir(t, 'cw-pending-countfrom-');
  const make = (file, pending) => {
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE ctm_runtime_approvals (id TEXT, status TEXT); CREATE TABLE ctm_runtime_input_envelopes (id TEXT, delivered_at_ms INTEGER, result TEXT)');
    for (let i = 0; i < pending; i += 1) db.prepare("INSERT INTO ctm_runtime_approvals VALUES (?, 'pending')").run(`a${i}`);
    db.close();
  };
  const source = path.join(dir, 'core.db');
  const snap = path.join(dir, 'snap', 'core.db');
  fs.mkdirSync(path.dirname(snap));
  make(source, 3);
  make(snap, 1);
  const stagingDir = path.join(dir, 'stage');
  fs.mkdirSync(stagingDir);
  const copies = t.mock.method(fs, 'copyFileSync');
  assert.equal(countPendingWork({ coreDbPath: source, countFrom: snap, stagingDir, home: dir }).approvals, 1, 'the snapshot was counted');
  assert.equal(copies.mock.calls.length, 0, 'the snapshot is not copied again');
  assert.equal(countPendingWork({ coreDbPath: source, stagingDir, home: dir }).approvals, 3, 'no snapshot: the source is counted');
});
