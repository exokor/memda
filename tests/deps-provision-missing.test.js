'use strict';
// `deps-doctor.js --provision-missing <root>` — the frozen install for a package dir
// that carries a `package-lock.json` and NO `node_modules` entry at all — and its two call sites on
// a move of main (tools/fleet-apply.js step 4, lib/landing/sync-cli.js afterTrainLanded).
//
// EVERY test here drives a FAKE npm (a `/bin/sh` stub on PATH that appends `$PWD\t$*` to a log and
// exits with `$FAKE_NPM_EXIT`): no test in this file ever runs a real install, and none may — the
// whole point of the mode is that a dir which already has ANY `node_modules` entry is never touched
// (`npm ci` deletes `node_modules` first), which P1/P2 assert as the negative.
//
// Paths are DERIVED (`projectDirs` / `depsDoctor.TREE_SUBS` / `binScript`), never a spelled-out
// layout directory: this file must pass tools/layout-literal-lint.js in the tools tree and in the OSS
// export, where the package directories are renamed and moved.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const depsDoctor = require('../tools/deps-doctor.js');
const fleet = require('../tools/fleet-apply.js');
const { binScript, binDirName } = require('../packages/shared/repo-root.js');

const TEMP_DIRS = [];

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

after(() => {
  for (const dir of TEMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
 /* expected: the runner removed a fixture first, or the OS already reaped it */
    }
  }
});

// Hermeticity: this file drives tools/fleet-apply.js, whose local apply path reads three pieces of
// AMBIENT state that belong to no fixture here. (1) repo-root.js's core-root fallback
// (`MEMDA_CORE_DIR`): with it set, its per-file check answers `binScript('deps-doctor.js', …)` with the
// CORE checkout's file rather than the fixture root's, so the launch assertion below sees a foreign
// path (its own coverage lives in packages/shared/tests/repo-root.test.js). (2) the coalescing policy's
// "last restart" ledger (packages/ctm/lib/restart-ledger.js#restartLedgerPath) falls back to the
// operator's real HOME, so a host that restarted CTM inside the policy window makes the idle wait HOLD
// until it times out (`busy_timeout`, code 3) — the fixture's own state, not this test's. (3) the
// no-swap drop-in (tools/fleet-apply.js#ensureCtmNoSwapDropIn) writes under `$HOME/.config/systemd/user`
// on Linux; its own doc says a test drives a TEMP HOME and never touches the real one. All three are
// redirected to one scratch dir for the whole file and restored afterwards.
const ENV_SCRATCH = mkTmp('deps-provision-env-');
const SAVED_ENV = {
  MEMDA_CORE_DIR: process.env.MEMDA_CORE_DIR,
  CTM_RESTART_LEDGER_PATH: process.env.CTM_RESTART_LEDGER_PATH,
  HOME: process.env.HOME,
};
delete process.env.MEMDA_CORE_DIR;
process.env.CTM_RESTART_LEDGER_PATH = path.join(ENV_SCRATCH, 'restart-ledger.jsonl');
process.env.HOME = path.join(ENV_SCRATCH, 'home');

after(() => {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ---------------------------------------------------------------------------
// the fake npm
// ---------------------------------------------------------------------------

/** A `/bin/sh` npm on PATH: records `<cwd>\t<argv>` per call, exits with `$FAKE_NPM_EXIT`. */
function fakeNpm(logFile) {
  const dir = mkTmp('deps-provision-bin-');
  const bin = path.join(dir, 'npm');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\t%s\\n' "$PWD" "$*" >> ${JSON.stringify(logFile)}\nexit "\${FAKE_NPM_EXIT:-0}"\n`, { mode: 0o755 });
  return { dir, bin };
}

/** The recorded calls as `{ cwd, argv }[]` (empty when the fake npm never ran). */
function npmCalls(logFile) {
  let text = '';
  try {
    text = fs.readFileSync(logFile, 'utf8');
  } catch (error) {
 /* expected: no npm ran at all — the mode skipped every dir */
    return [];
  }
  return text.split('\n').filter(Boolean).map((line) => {
    const [cwd, argv] = line.split('\t');
    return { cwd, argv };
  });
}

// ---------------------------------------------------------------------------
// the provisioning CLI
// ---------------------------------------------------------------------------

/** The mode's candidate dirs, from the module itself: this file never spells a layout directory. */
const SUBS = depsDoctor.TREE_SUBS.filter((sub) => sub !== '');

function runProvision(root, { npmDir, logFile, exitCode = 0, onlyNpmDir = false } = {}) {
  const res = spawnSync(process.execPath, [binScript('deps-doctor.js', __dirname), '--provision-missing', root], {
    encoding: 'utf8',
    env: {
      ...process.env,
 // `onlyNpmDir` is the "no npm anywhere on PATH" case: the child then has no npm to run at
 // all, which is a provisioning failure and never a silent pass.
      PATH: onlyNpmDir ? npmDir : `${npmDir}${path.delimiter}${process.env.PATH || ''}`,
      FAKE_NPM_LOG: logFile,
      FAKE_NPM_EXIT: String(exitCode),
    },
  });
  const output = `${res.stdout || ''}${res.stderr || ''}`;
  return { status: res.status, output, lines: output.split('\n').map((line) => line.trim()) };
}

/** A fixture root carrying `<root>/<sub>/{package.json,package-lock.json}` for each named sub. */
function fixtureRoot(layout) {
  const root = mkTmp('deps-provision-');
  for (const entry of layout) {
    const dir = path.join(root, entry.sub);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "fixture", "version": "0.0.0" }\n');
    if (entry.lock !== false) fs.writeFileSync(path.join(dir, 'package-lock.json'), '{ "lockfileVersion": 3 }\n');
    if (entry.install === 'dir') fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    if (entry.install === 'symlink') fs.symlinkSync(mkTmp('deps-provision-borrow-'), path.join(dir, 'node_modules'), 'dir');
  }
  return root;
}

// ---------------------------------------------------------------------------
// P1–P4: what the mode touches
// ---------------------------------------------------------------------------

test('P1: the dir with a lockfile and no node_modules is installed, the dir that has one is not', () => {
  assert.ok(SUBS.length >= 3, `this tree must carry at least three package dirs (saw ${SUBS.length})`);
  const [missing, installed] = SUBS;
  const root = fixtureRoot([
    { sub: missing },
    { sub: installed, install: 'dir' },
  ]);
  const logFile = path.join(mkTmp('deps-provision-log-'), 'npm.log');
  const npm = fakeNpm(logFile);

  const { status, output, lines } = runProvision(root, { npmDir: npm.dir, logFile });

  assert.equal(status, 0, output);
  assert.ok(lines.includes(`provisioned ${missing}`), output);
  assert.ok(!output.includes(installed), `the dir that already has node_modules was reported: ${output}`);
  assert.deepEqual(npmCalls(logFile), [{
    cwd: fs.realpathSync(path.join(root, missing)),
    argv: depsDoctor.NPM_CI_ARGS.join(' '),
  }], 'exactly one frozen install, in the lockfile-only dir, with the fleet-apply argv');
});

test('P2: a dir whose node_modules is a SYMLINK counts as an install and is not touched', () => {
  const [sub] = SUBS;
  const root = fixtureRoot([{ sub, install: 'symlink' }]);
  const logFile = path.join(mkTmp('deps-provision-log-'), 'npm.log');
  const npm = fakeNpm(logFile);

  const { status, output } = runProvision(root, { npmDir: npm.dir, logFile });

  assert.equal(status, 0, output);
  assert.ok(!output.includes(`provisioned ${sub}`), output);
  assert.deepEqual(npmCalls(logFile), [], 'npm ci deletes node_modules first — a symlink is an install');
});

test('P3: a dir with node_modules but no lockfile is skipped, and one with neither is skipped too', () => {
  const [withInstall, withoutEither] = SUBS;
  const root = fixtureRoot([
    { sub: withInstall, lock: false, install: 'dir' },
    { sub: withoutEither, lock: false },
  ]);
  const logFile = path.join(mkTmp('deps-provision-log-'), 'npm.log');
  const npm = fakeNpm(logFile);

  const { status, output } = runProvision(root, { npmDir: npm.dir, logFile });

  assert.equal(status, 0, output);
  assert.ok(output.includes('provision: 0 provisioned, 0 failed'), output);
  assert.ok(!output.includes(withInstall) && !output.includes(withoutEither), output);
  assert.deepEqual(npmCalls(logFile), []);
});

test('P4: a failing install is reported as FAILED <sub> (<code>) and the mode exits 1', () => {
  const [missing] = SUBS;
  const root = fixtureRoot([{ sub: missing }]);
  const logFile = path.join(mkTmp('deps-provision-log-'), 'npm.log');
  const npm = fakeNpm(logFile);

  const { status, output, lines } = runProvision(root, { npmDir: npm.dir, logFile, exitCode: 7 });

  assert.equal(status, 1, output);
  assert.ok(lines.includes(`FAILED ${missing} (7)`), output);
  assert.ok(output.includes('provision: 0 provisioned, 1 failed'), output);
  assert.equal(npmCalls(logFile).length, 1, 'the install was attempted once');
});

test('P4: an npm that cannot start is a failure, never a silent pass', () => {
  const [missing] = SUBS;
  const root = fixtureRoot([{ sub: missing }]);

  const { status, output } = runProvision(root, {
    npmDir: mkTmp('deps-provision-empty-path-'),
    logFile: path.join(mkTmp('deps-provision-log-'), 'npm.log'),
    onlyNpmDir: true,
  });

  assert.equal(status, 1, output);
  assert.match(output, new RegExp(`FAILED ${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

// ---------------------------------------------------------------------------
// P5: the remedy line
// ---------------------------------------------------------------------------

test('P5: remedyFor names the frozen install when the install owner carries a lockfile', () => {
  const locked = mkTmp('deps-provision-remedy-');
  fs.writeFileSync(path.join(locked, 'package-lock.json'), '{}\n');
  assert.equal(depsDoctor.remedyFor(locked), `npm ci --prefix ${locked}`);

  const unlocked = mkTmp('deps-provision-remedy-');
  assert.equal(depsDoctor.remedyFor(unlocked), `npm --prefix ${unlocked} install --no-save`);
});

test('P5: a borrowed install is remedied at the checkout that really owns it', () => {
  const owner = mkTmp('deps-provision-owner-');
  fs.writeFileSync(path.join(owner, 'package-lock.json'), '{}\n');
  fs.mkdirSync(path.join(owner, 'node_modules'), { recursive: true });
  const borrower = mkTmp('deps-provision-borrower-');
  fs.symlinkSync(path.join(owner, 'node_modules'), path.join(borrower, 'node_modules'), 'dir');
  assert.equal(depsDoctor.remedyFor(borrower), `npm ci --prefix ${fs.realpathSync(owner)}`);
});

// ---------------------------------------------------------------------------
// P6: tools/fleet-apply.js step 4 provisions the tree it just moved
// ---------------------------------------------------------------------------

/** The box's `runGit` as a scripted `{ code, stdout, stderr }` runner: no real repository. */
function scriptedGit({ target, from, changed }) {
  const calls = [];
  const run = async (args) => {
    calls.push(args.slice());
    const [verb, ...rest] = args;
    if (verb === 'rev-parse' && rest[0] === '--abbrev-ref') return { code: 0, stdout: 'main\n', stderr: '' };
    if (verb === 'rev-parse') return { code: 0, stdout: `${target}\n`, stderr: '' };
    if (verb === 'status') return { code: 0, stdout: '', stderr: '' };
    if (verb === 'config') return { code: 1, stdout: '', stderr: '' }; // ctm.fleetSelfRestart unset
    if (verb === 'merge-base') return { code: 0, stdout: '', stderr: '' };
    if (verb === 'diff') {
      const pathArg = rest[rest.length - 1];
      return { code: 0, stdout: changed.includes(pathArg) ? `${pathArg}\n` : '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected git ${verb}` };
  };
  return { calls, run };
}

/** A recorder standing in for npm and for the `node <deps-doctor.js> …` calls. */
function recorder() {
  const calls = [];
  const run = async (cmd, args, { cwd } = {}) => {
    calls.push({ cmd, args: args.slice(), cwd });
    return { code: 0, stdout: '', stderr: '' };
  };
  return { calls, run };
}

/** The fake CTM surface a local apply polls: the gate is clear, the restart flips /readyz. */
function fakeCtm({ readySha, target }) {
  let sha = readySha;
  const reply = (status, body) => ({ status, json: async () => body });
  const fetchImpl = async (url) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/api/instance/update-gate') return reply(200, { ok: true, gate: 'clear', active_sessions: 0 });
    if (pathname === '/api/restart/ctm') {
      sha = target;
      return reply(200, { ok: true, message: 'restarting' });
    }
    if (pathname === '/readyz') return reply(200, { ok: true, status: 'ready', build: { sha } });
    return reply(404, { error: 'not_found' });
  };
  return { fetchImpl };
}

test('P6: a local apply provisions the moved tree through deps-doctor --provision-missing <repoRoot>', async () => {
  const root = mkTmp('deps-provision-apply-');
 // The bin-dir PROBE: tools/fleet-apply.js names deps-doctor through packages/shared/repo-root.js binScript()
 // against THIS root, so the root has to carry the probe file a bin directory is recognised by.
  fs.mkdirSync(path.join(root, binDirName(__dirname)), { recursive: true });
  fs.writeFileSync(path.join(root, binDirName(__dirname), 'bounded.js'), '');
  const from = 'a'.repeat(40);
  const target = 'b'.repeat(40);
  const git = scriptedGit({ target, from, changed: [fleet.FLEET_LOCKFILES[0]] });
  const cmd = recorder();
  const ctm = fakeCtm({ readySha: from, target });

  const outcome = await fleet.runFleetApply({
    to: target,
    local: true,
    repoRoot: root,
    dataDir: path.join(root, 'data'),
    baseUrl: 'http://127.0.0.1:1',
    runGit: git.run,
    runCmd: cmd.run,
    fetchImpl: ctm.fetchImpl,
    sleepImpl: async () => {},
    readyTimeoutMs: 0,
    readyPollMs: 1,
    idlePollMs: 1,
    idleMaxMs: 5000,
    log: () => {},
  });

  assert.equal(outcome.verdict, 'updated', JSON.stringify(outcome));
  assert.equal(outcome.code, 0);
  assert.deepEqual(
    cmd.calls.filter((call) => call.cmd === 'npm').map((call) => call.args.join(' ')),
    [fleet.INSTALL_STEPS[fleet.FLEET_LOCKFILES[0]][0].args.join(' ')],
    'step 4 still installs the lockfile that moved',
  );
  assert.deepEqual(
    cmd.calls.filter((call) => call.cmd === process.execPath).map((call) => call.args),
    [[path.join(root, binDirName(__dirname), 'deps-doctor.js'), '--provision-missing', root]],
    'step 4 provisions the moved tree before it verifies the two service projects',
  );
});

test('P6: a failed provisioning is a step-4 failure — the local apply reports manual intervention', async () => {
  const root = mkTmp('deps-provision-apply-');
  fs.mkdirSync(path.join(root, binDirName(__dirname)), { recursive: true });
  fs.writeFileSync(path.join(root, binDirName(__dirname), 'bounded.js'), '');
  const from = 'a'.repeat(40);
  const target = 'b'.repeat(40);
  const git = scriptedGit({ target, from, changed: [fleet.FLEET_LOCKFILES[0]] });
  const calls = [];
  const run = async (cmd, args, { cwd } = {}) => {
    calls.push({ cmd, args: args.slice(), cwd });
    return { code: cmd === process.execPath ? 1 : 0, stdout: '', stderr: 'install exploded' };
  };
  const ctm = fakeCtm({ readySha: from, target });

  const outcome = await fleet.runFleetApply({
    to: target,
    local: true,
    repoRoot: root,
    dataDir: path.join(root, 'data'),
    baseUrl: 'http://127.0.0.1:1',
    runGit: git.run,
    runCmd: run,
    fetchImpl: ctm.fetchImpl,
    sleepImpl: async () => {},
    readyTimeoutMs: 0,
    readyPollMs: 1,
    idlePollMs: 1,
    idleMaxMs: 5000,
    log: () => {},
  });

  assert.equal(outcome.code, 6, JSON.stringify(outcome));
  assert.equal(outcome.verdict, 'manual_intervention');
  assert.equal(outcome.reason, 'deps_provision_failed');
});
