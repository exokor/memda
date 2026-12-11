'use strict';
// The load-burner / SIGSTOP
// attribution contract: `deflake.sh <file> [n] --load` starts
// one tools/cpu-burn.js per core -- now through tools/host-load.js, which holds the host-wide
// `host-load` broker token for the campaign's whole life -- ALWAYS stops them, and
// records load=on.
//
// The real runner is replaced by a stub in a throwaway copy of the tools/ scripts, so nothing is
// written to the repository and no real test runs. Every Node process the fixture's deflake.sh
// starts loads CORES_PRELOAD, so this meta-test runs on a simulated two-core host and never starts
// one busy process per REAL core of the gate host. Every campaign also gets its own TMPDIR, so its
// broker directory (`os.tmpdir()/ctm-memda-test-slots`) is private to this file: the REAL host
// broker -- and its live holders -- is never read or written by any part of this test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveBinDir, binDirName } = require('../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { copyBinClosure: copyToolBinClosure } = require('../tests/helpers/bin-closure');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const { waitFor } = require('../tools/wait-for');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { HostSlotBroker, decodeBrokerRecord } = require('../tools/test-slot-broker');
const { SYNTHETIC_DEFLAKE_RUNNER, CTM_DIR } = require('../tests/helpers/deflake-fixture');

const REAL_BIN = resolveBinDir(__dirname);
const SIMULATED_CORES = 2;
const BROKER_DIR_NAME = 'ctm-memda-test-slots';

// Fixture-owned preload (NODE_OPTIONS=--require) for every Node child of the fixture's
// deflake.sh: its own CORES probe, host-load.js's burner-count bound, the stub runner and the
// burners.
const CORES_PRELOAD = `'use strict';
const os = require('node:os');
os.availableParallelism = () => ${SIMULATED_CORES};
// Simulated-host isolation. A REAL host with a live landing verify / commit gate / nightly /
// pre-commit makes tools/host-load.js's start-refusal (tools/load-yield.js's process-table scan for
// those scripts) pause the campaign until that OTHER worktree's work finishes. That is a host-WIDE
// coupling the fixture's private TMPDIR cannot scope (unlike the broker dir), so on a busy CI host
// this meta-test wedges waiting for a campaign that will not start. The yield RULE is pinned
// separately -- tests/host-load-yield.test.js drives it with INJECTED process tables and no real
// processes -- so here the simulated host simply has no such process: the fixture's process table is
// the empty one. Only listProcesses is replaced; every other proc-info export stays the real one.
const Module = require('node:module');
const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const loaded = realLoad.apply(this, arguments);
  const isProcInfo = typeof request === 'string'
    && (request === 'proc-info' || request === 'proc-info.js'
      || request.endsWith('/proc-info') || request.endsWith('/proc-info.js'));
  if (isProcInfo && loaded && typeof loaded.listProcesses === 'function') {
    return Object.assign({}, loaded, { listProcesses: async () => [] });
  }
  return loaded;
};
`;

// Fixture-owned stand-in for tools/cpu-burn.js. This meta-test proves the COUNT and TERMINATION
// protocol, not CPU work, so the burner is an idle process at the exact path the stub counts, with
// the real script's stop contract: SIGTERM/SIGINT (default action) and exit once its parent goes
// away (the real script's 1 Hz parent check). It also publishes its own pid to $BURNER_LOG,
// which is how a campaign's OWN burner set is identified -- the stub's pgrep lock is host-path
// based, so it cannot tell two campaigns' burners apart.
const IDLE_BURNER = `'use strict';
const fs = require('node:fs');
const parent = process.ppid;
if (parent === 1) process.exit(0);
if (process.env.BURNER_LOG) { try { fs.appendFileSync(process.env.BURNER_LOG, process.pid + '\\n'); } catch { /* best effort */ } }
setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 1000);
`;

// deflake.sh snapshots the origin repo through tools/deflake-source-snapshot.js, which needs a real
// git repository holding the helper's transitive local requires. Copy that closure -- host-load.js
// and its broker require graph included, since --load now runs through it.
//
// The walk is rooted at the REPO ROOT, not at tools/, because host-load.js -> tools/load-yield.js
// requires `../packages/ctm/lib/landing/verifier-claim`, `.../state` and
// `../packages/shared/platform/proc-info` -- files OUTSIDE tools. bin-closure.js only follows requires that
// stay inside its source dir, so rooting at tools/ silently dropped that whole non-bin closure and the
// copied runner died with `Cannot find module '../packages/ctm/lib/landing/verifier-claim'`.
// From the repo root every escape resolves inside it and is copied at its same relative path beside
// the fixture's bin dir, so the runner loads unchanged. load-yield.js itself is untouched.
const REPO_ROOT = path.resolve(__dirname, '..');
const FIXTURE_ENTRIES = ['tools/deflake-log-sanitize.js', 'tools/deflake-source-snapshot.js', 'tools/host-load.js'];
function copyBinClosure(destRoot) {
  return copyToolBinClosure(FIXTURE_ENTRIES, destRoot, REPO_ROOT);
}

let base;
let coresPreload;

// pgrep -f takes an extended regex; the burn path is a literal (it holds `.` and maybe more).
const pgrepPatternFor = (literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const STUB_RUNNER = `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const burnPattern = ${JSON.stringify('PLACEHOLDER')};
// Ask the OS only for the burners: a host-wide ps listing overflows maxBuffer (ENOBUFS) on a busy
// host. pgrep exits 1 when nothing matches, 0 on a match; anything else is an error.
function burners() {
  const probe = spawnSync('pgrep', ['-f', burnPattern], { encoding: 'utf8' });
  if (probe.error) throw probe.error;
  if (probe.status === 1) return [];
  if (probe.status !== 0) throw new Error('pgrep failed (status ' + probe.status + ', signal ' + probe.signal + '): ' + probe.stderr);
  return probe.stdout.split('\\n').filter(Boolean).map(Number);
}
let pids = burners();
// deflake runs this stub detached (its own process group), so a signal to the deflake group never
// reaches it: the test ends the stub by creating STUB_RELEASE instead.
const released = () => fs.existsSync(process.env.STUB_RELEASE);
while (pids.length < os.availableParallelism() && !released()) pids = burners();
fs.writeFileSync(process.env.STUB_PIDS, JSON.stringify(pids));
// The strict-pass receipt comes from the shared synthetic producer, so this stub's
// evidence has exactly the shape (and the real facts) the other owned runners emit.
${SYNTHETIC_DEFLAKE_RUNNER}
if (process.env.STUB_HANG && !released()) {
  const timer = setInterval(() => { if (released()) { clearInterval(timer); process.exit(0); } }, 50);
}
`;

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};

// The stub publishes its PIDs with ONE truncating writeFileSync, so the file exists (empty)
// before its bytes land. Readiness is therefore a completely parsed PID array: a torn,
// half-written or malformed read is "not ready", never a JSON.parse SyntaxError.
function readPidFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Every campaign's OWN burner pids, in start order. Appends are small and O_APPEND, so a torn
// read at worst loses the last line; a partial line never parses as a pid.
function readBurnerLog(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

const brokerDirFor = (tmpDir) => path.join(tmpDir, BROKER_DIR_NAME);
const tokenDirFor = (tmpDir) => path.join(brokerDirFor(tmpDir), 'tokens', 'host-load');

// The host-load token record the producer writes is the versioned
// 'owner' ENVELOPE (no top-level pid), so the physical wire is decoded before it is read as
// an owner; the causal waits and every assertion below stay exactly as they were.
function readTokenOwner(tmpDir) {
  try {
    return decodeBrokerRecord(JSON.parse(fs.readFileSync(path.join(tokenDirFor(tmpDir), 'owner.json'), 'utf8')), 'owner');
  } catch {
    return null;
  }
}

const commandOf = (pid) => execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
const ppidOf = (pid) => Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim());

// Every deflake child this fixture starts is owned here with its own release marker: the stub
// runner is detached (its own process group), so a signal to the deflake group never reaches it
// and that marker is its only stop handshake. `state.done` is created once, so a test that throws
// on readiness or on an assertion still has a single close() promise to await.
const ownedRuns = new Set();

function runDeflake(root, tmpDir, args, env = {}) {
  const child = spawn('bash', [path.join(root, REPO_BIN_DIR, 'deflake.sh'), ...args], {
    cwd: root,
    env: { ...process.env, TMPDIR: tmpDir, CTM_TEST_HOST_TMPDIR: tmpDir, ...env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${coresPreload}`.trim() },
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const run = { root, tmpDir, child, release: env.STUB_RELEASE, state: capture(child) };
  ownedRuns.add(run);
  return run;
}

// The run's output must be readable WHILE it is blocked (the assertions read lines printed
// before the run settles), so the accumulator is exposed next to the close promise.
function capture(child) {
  const state = { out: '' };
  child.stdout.on('data', (chunk) => { state.out += chunk; });
  child.stderr.on('data', (chunk) => { state.out += chunk; });
  state.done = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, out: state.out })));
  return state;
}

// Readiness (a burner count, a token) is waited for, never slept for. The wait is bound to the
// campaign's own lifetime: the moment the shell exits, the poll is aborted and the failure reports
// the campaign's real output (a blocked admission, a crash) instead of a hang-guard timeout.
// `runs` may be one run or several -- either the wait is about that campaign, or about whichever of
// the named campaigns becomes ready first.
async function ready(runs, predicate, label) {
  const list = Array.isArray(runs) ? runs : [runs];
  const controller = new AbortController();
  const settled = new Map();
  for (const run of list) run.state.done.then((result) => { settled.set(run, result); controller.abort(); });
  try {
    return await waitFor(predicate, { label, signal: controller.signal });
  } catch (error) {
    if (!settled.size) throw error;
    const report = [...settled.values()].map((result) => `exit ${result.code}:\n${result.out}`).join('\n---\n');
    throw new assert.AssertionError({ message: `${label}: a campaign exited before it was ready:\n${report}` });
  }
}

// Publish the run's own release marker and wait for its shell -- and with it every runner, burner
// and host-load.js it started -- to exit. Idempotent: the marker is a file and `done` is shared.
function drainRun(run) {
  if (run.release && !fs.existsSync(run.release)) fs.writeFileSync(run.release, '');
  return run.state.done;
}

// One throwaway origin: the tools/ closure deflake.sh runs plus a real git repo it can snapshot.
function makeRoot(name) {
  const root = path.join(base, name);
  fs.mkdirSync(path.join(root, REPO_BIN_DIR), { recursive: true });
  fs.copyFileSync(path.join(REAL_BIN, 'deflake.sh'), path.join(root, REPO_BIN_DIR, 'deflake.sh'));
  copyBinClosure(root);
  // deflake.sh runs `node "$ROOT/<bin>/host-load.js"` from the ORIGIN root, and the copied closure
  // reaches a BARE workspace specifier the relative walk cannot copy: host-load.js -> load-yield.js ->
  // packages/ctm/lib/landing/verifier-claim.js -> state.js -> git.js requires
  // `@memda/shared/repo-root.js`. That resolves through node_modules, so the fixture must carry this
  // checkout's hoisted install (where the @memda/* workspace links live) or the --load child dies with
  // MODULE_NOT_FOUND and the campaign is never admitted. The snapshot borrows the same link through its
  // own installationSubs() step; gitignored below so `git add -A` never records it.
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  // The campaign's burners are the fixture's stand-ins, reached through the fixture's own copy of
  // host-load.js.
  fs.writeFileSync(path.join(root, REPO_BIN_DIR, 'cpu-burn.js'), IDLE_BURNER);
  fs.mkdirSync(path.join(root, CTM_DIR, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, CTM_DIR, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, CTM_DIR, 'tests', 'x.test.js'), "require('node:test')('ok', () => {});\n");
  fs.writeFileSync(path.join(root, CTM_DIR, 'bin', 'run-test-suite.js'),
    STUB_RUNNER.replace('"PLACEHOLDER"', () => JSON.stringify(pgrepPatternFor(path.join(root, REPO_BIN_DIR, 'cpu-burn.js')))));
  fs.writeFileSync(path.join(root, '.gitignore'), `.worktrees/\n${CTM_DIR}/tests/.deflake/\nnode_modules\n`);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', root, ...args], { stdio: 'pipe', env: sanitizedGitEnv() });
  git('init', '--quiet');
  git('add', '-A');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', 'commit', '--quiet', '-m', 'fixture origin');
  return root;
}

const mkTmp = (name) => fs.mkdtempSync(path.join(base, `tmp-${name}-`));

// A campaign: its own repo, its own private TMPDIR (so its broker dir is its own), its own release
// marker and its own burner log. Every campaign runs `--load`; the stub blocks until released once
// it has seen this campaign's own SIMULATED_CORES burners.
function campaign(name, tmpDir, extraEnv = {}) {
  const root = makeRoot(`repo-${name}`);
  const files = {
    root,
    pids: path.join(base, `${name}-pids.json`),
    burners: path.join(base, `${name}-burners.log`),
    release: path.join(base, `${name}-release`),
  };
  const run = runDeflake(root, tmpDir, [path.join(CTM_DIR, 'tests/x.test.js'), '1', '--load'], {
    STUB_PIDS: files.pids, STUB_RELEASE: files.release, STUB_HANG: '1', BURNER_LOG: files.burners, ...extraEnv,
  });
  return { name, tmpDir, run, ...files };
}

// A campaign is UP once run 1 is executing with its full load: the stub only writes its pid file
// after it has seen SIMULATED_CORES burners, through the OS, at this campaign's burn path.
const waitLoadUp = (c) => ready(c.run, () => {
  const pids = readPidFile(c.pids);
  return pids && pids.length === SIMULATED_CORES ? pids : false;
}, `${c.name}: run 1 executing with ${SIMULATED_CORES} burners`);

const waitHostLoad = (c) => ready(c.run, () => {
  const owner = readTokenOwner(c.tmpDir);
  return owner && Number.isInteger(owner.pid) ? owner : false;
}, `${c.name}: host-load token recorded`);

// The pid of THIS campaign's own host-load.js, found as the campaign shell's direct child. The
// broker's `tokens/host-load/owner.json` cannot answer this once campaigns share a broker dir: the
// record names only the CURRENT holder, and after a SIGKILL it names a dead pid until the next
// acquire reaps it. Resolved once per campaign (one pgrep -P, then a signal-0 test per sample).
const ownHostLoad = new Map();

function ownHostLoadAlive(c) {
  if (!ownHostLoad.has(c)) {
    const probe = spawnSync('pgrep', ['-P', String(c.run.child.pid)], { encoding: 'utf8' });
    const own = String(probe.stdout || '').split('\n').filter(Boolean).map(Number)
      .find((pid) => { try { return /host-load\.js/.test(commandOf(pid)); } catch { return false; } });
    if (own === undefined) return false;
    ownHostLoad.set(c, own);
  }
  return alive(ownHostLoad.get(c));
}

const liveBurners = (c) => readBurnerLog(c.burners).filter(alive);

// A campaign HOLDS a load while it has a live burner AND its own host-load.js is alive. The gate is
// deliberate: a killed host-load.js's orphaned burners may live out their own 1 Hz parent
// check, and that teardown transient is not a campaign holding a load.
const loadHeldBy = (c) => liveBurners(c).length > 0 && ownHostLoadAlive(c);

test.before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-load-'));
  coresPreload = path.join(base, 'fixture-cores-preload.cjs');
  fs.writeFileSync(coresPreload, CORES_PRELOAD);
});

test.after(async () => {
  // Never remove the fixture directory while a child of this fixture is still alive: release
  // every owned run through its own handshake and await its close first.
  await Promise.all([...ownedRuns].map((run) => drainRun(run)));
  fs.rmSync(base, { recursive: true, force: true });
});

test('--load runs burners through host-load.js, which holds the host-load token', async () => {
  const tmpDir = mkTmp('a');
  const c = campaign('a', tmpDir);
  try {
    const pids = await waitLoadUp(c);
    assert.match(c.run.state.out, new RegExp(`--load: starting ${SIMULATED_CORES} busy-loop burners`));

    // The token is held, names the phase, and the count it declares is the campaign's.
    const owner = await waitHostLoad(c);
    assert.equal(owner.phase, 'deflake-load', JSON.stringify(owner));
    assert.equal(owner.burners, SIMULATED_CORES, JSON.stringify(owner));
    assert.equal(owner.worktree, fs.realpathSync(c.root));
    assert.ok(alive(owner.pid), 'the token owner is a live process');
    assert.match(commandOf(owner.pid), /tools\/host-load\.js/);

    // The burners are host-load.js's children -- never the shell's, never bare.
    const burners = readBurnerLog(c.burners);
    assert.equal(burners.length, SIMULATED_CORES, `burner log: ${burners}`);
    for (const pid of burners) assert.equal(ppidOf(pid), owner.pid, `burner ${pid} is a child of host-load.js`);
    assert.deepEqual([...burners].sort((a, b) => a - b), [...pids].sort((a, b) => a - b), 'the stub counted exactly this campaign\'s burners');

    // The broker's own read-only view names the same holder.
    const status = HostSlotBroker.status(brokerDirFor(tmpDir));
    assert.ok(status.tokenHolders.some((h) => h.name === 'host-load' && h.state === 'HELD' && h.owner?.phase === 'deflake-load'), JSON.stringify(status.tokenHolders));
    assert.ok(status.holders.some((h) => h.phase === 'deflake-load' && h.pid === owner.pid), JSON.stringify(status.holders));

    fs.writeFileSync(c.release, '');
    const result = await c.run.state.done;
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /evidence string[\s\S]*pass load=on/);
    const logDir = path.join(c.root, CTM_DIR, 'tests', '.deflake');
    const log = fs.readFileSync(path.join(logDir, fs.readdirSync(logDir)[0]), 'utf8');
    assert.match(log, /^META: .*load=on$/m);

    // Normal exit: every burner is gone and the token was released.
    await waitFor(() => burners.every((pid) => !alive(pid)), { label: 'burners gone after normal exit' });
    await waitFor(() => !fs.existsSync(tokenDirFor(tmpDir)), { label: 'host-load token released' });
  } finally {
    await drainRun(c.run);
  }
});

test('without --load no host-load.js starts, no token is taken, and the evidence says load=off', async () => {
  const tmpDir = mkTmp('off');
  const root = makeRoot('repo-off');
  const run = runDeflake(root, tmpDir, [path.join(CTM_DIR, 'tests/x.test.js'), '1'], {
    STUB_PIDS: path.join(base, 'off-pids.json'), STUB_RELEASE: path.join(base, 'off-release'),
  });
  const logDir = path.join(root, CTM_DIR, 'tests', '.deflake');
  try {
    await ready(run, () => {
      try {
        return fs.readdirSync(logDir).some((name) => /load=off/.test(fs.readFileSync(path.join(logDir, name), 'utf8')));
      } catch { return false; }
    }, 'load=off META written');
    fs.writeFileSync(run.release, '');
    const result = await run.state.done;
    assert.equal(result.code, 0, result.out);
    assert.doesNotMatch(result.out, /burners/);
    assert.doesNotMatch(result.out, /host-load/);
    assert.equal(fs.existsSync(path.join(tokenDirFor(tmpDir), 'owner.json')), false, 'no host-load token without --load');
  } finally {
    await drainRun(run);
  }
});

test('two campaigns sharing one broker dir serialize their loads', async () => {
  const tmpDir = mkTmp('b');
  const first = campaign('b1', tmpDir);
  let second = null;
  try {
    const firstPids = await waitLoadUp(first);
    const firstOwner = await waitHostLoad(first);
    // Start order is not admission order: under load the later-started campaign can win the
    // token and (its stub holding run 1 until released) starve the one the test waits on. So the
    // second campaign starts only once the first holds the load, and is observed queued.
    second = campaign('b2', tmpDir);
    await ready(second.run, () => ownHostLoadAlive(second), 'b2: host-load.js queued behind the token');
    assert.equal(second.run.state.out.includes('busy-loop burners'), false, 'the second campaign has not been admitted yet');
    assert.equal(fs.existsSync(second.pids), false, 'the second campaign\'s run 1 has not started');
    assert.deepEqual(readBurnerLog(second.burners), [], 'the second campaign starts no burner while the first holds the token');

    // Event order, not elapsed time: campaign 2 is admitted only after campaign 1's host-load.js has
    // exited and released the token, and it then runs its own burners.
    fs.writeFileSync(first.release, '');
    const firstResult = await first.run.state.done;
    assert.equal(firstResult.code, 0, firstResult.out);
    const secondRun = await waitLoadUp(second);
    assert.equal(alive(firstOwner.pid), false, 'the first campaign host-load.js had exited before the second admitted');
    assert.ok(firstPids.every((pid) => !alive(pid)), 'the first campaign burners were stopped before the second admitted');
    assert.equal(secondRun.length, SIMULATED_CORES);
    const secondBurners = readBurnerLog(second.burners);
    assert.equal(secondBurners.length, SIMULATED_CORES, `burner log: ${secondBurners}`);
    assert.equal(secondBurners.some((pid) => firstPids.includes(pid)), false, 'no burner pid is shared between campaigns');
    assert.deepEqual([...secondBurners].sort((a, b) => a - b), [...secondRun].sort((a, b) => a - b), 'the second campaign runs its own burners');
    const secondOwner = await waitHostLoad(second);
    assert.notEqual(secondOwner.pid, firstOwner.pid, 'the token was handed to a new holder');
  } finally {
    await Promise.all([first, second].filter(Boolean).map((c) => drainRun(c.run)));
  }
});

test('SIGINT to the whole group stops every burner and releases the token', async () => {
  const tmpDir = mkTmp('int');
  const c = campaign('int', tmpDir);
  try {
    const pids = await waitLoadUp(c);
    const owner = await waitHostLoad(c);
    assert.ok(pids.every(alive), `every burner is live before the controlled signal: ${pids}`);
    process.kill(-c.run.child.pid, 'SIGINT');
    fs.writeFileSync(c.release, ''); // the interrupted campaign waits for its detached runner to settle
    const result = await c.run.state.done;
    assert.notEqual(result.code, 0);
    assert.equal(alive(owner.pid), false, 'host-load.js is stopped too');
    await waitFor(() => pids.every((pid) => !alive(pid)), { label: 'burners gone after SIGINT' });
    await waitFor(() => !fs.existsSync(tokenDirFor(tmpDir)), { label: 'host-load token released after SIGINT' });
  } finally {
    await drainRun(c.run);
  }
});

// Regression (gate EXIT-HANG): a group-wide Ctrl-C kills the burners and signals
// host-load.js together, so host-load.js may see a burner's 'exit' BEFORE its own SIGINT handler
// runs. Forced here in that order: the burners are gone (reaped by host-load.js, so their 'exit'
// was already delivered) before host-load.js is signalled; it must still stop and release.
test('host-load.js stops even when every burner exited before its signal arrived', async () => {
  const tmpDir = mkTmp('order');
  const c = campaign('order', tmpDir);
  try {
    const pids = await waitLoadUp(c);
    const owner = await waitHostLoad(c);
    for (const pid of pids) process.kill(pid, 'SIGKILL');
    // ESRCH only after host-load.js reaps the child -- the same libuv step that emits 'exit'.
    await waitFor(() => pids.every((pid) => !alive(pid)), { label: 'burners reaped by host-load.js' });
    process.kill(owner.pid, 'SIGTERM');
    await waitFor(() => !alive(owner.pid), { label: 'host-load.js exits after its burners already exited' });
    await waitFor(() => !fs.existsSync(tokenDirFor(tmpDir)), { label: 'host-load token released' });
  } finally {
    await drainRun(c.run);
  }
});

test('SIGKILL of host-load.js leaves no burner behind, and its token is reaped by the next acquire', async () => {
  const tmpDir = mkTmp('kill');
  const killed = campaign('kill1', tmpDir);
  let next = null;
  try {
    const killedPids = await waitLoadUp(killed);
    const killedOwner = await waitHostLoad(killed);
    // Start order is not admission order: under load the later-started campaign can win the
    // token and (its stub holding run 1 until released) starve the one the test waits on. So the
    // second campaign starts only once the first holds the load, and is observed queued.
    next = campaign('kill2', tmpDir);
    await ready(next.run, () => ownHostLoadAlive(next), 'kill2: host-load.js queued behind the token');
    assert.match(commandOf(killedOwner.pid), /tools\/host-load\.js/);
    process.kill(killedOwner.pid, 'SIGKILL');
    await waitFor(() => !alive(killedOwner.pid), { label: 'killed host-load.js is gone' });
    // Orphaned burners exit through their own parent check (the real script's 1 Hz one).
    await waitFor(() => killedPids.every((pid) => !alive(pid)), { label: 'orphaned burners exit by themselves' });
    // The token directory outlives a killed owner only until the next acquire reaps it, which is
    // exactly what this campaign does -- so it is admitted, and it owns the token now.
    const nextRun = await waitLoadUp(next);
    assert.equal(nextRun.length, SIMULATED_CORES);
    const nextOwner = await waitHostLoad(next);
    assert.notEqual(nextOwner.pid, killedOwner.pid, 'the reaped token was re-claimed by a new holder');
    assert.match(commandOf(nextOwner.pid), /tools\/host-load\.js/);
    assert.equal(nextOwner.burners, SIMULATED_CORES);
    assert.equal(nextOwner.phase, 'deflake-load');
  } finally {
    await Promise.all([killed, next].filter(Boolean).map((c) => drainRun(c.run)));
  }
});

test('SIGTERM to the deflake shell pid alone stops that campaign\'s load', async () => {
  const tmpDir = mkTmp('d');
  const c = campaign('d', tmpDir);
  try {
    const pids = await waitLoadUp(c);
    const owner = await waitHostLoad(c);
    // The signal reaches the shell and nothing else -- not the process group, not the runner, not
    // host-load.js. Only the shell's own trap can stop this campaign's load.
    process.kill(c.run.child.pid, 'SIGTERM');
    // bash(1) SIGNALS: while the shell waits for a foreground command, a trapped signal is handled
    // after that command completes -- which is why the blocked run is settled by its own release
    // marker here. The trap still runs before the shell exits, so the campaign's load is stopped by
    // the shell itself, not by a later EXIT-only path.
    fs.writeFileSync(c.release, '');
    const result = await c.run.state.done;
    assert.notEqual(result.code, 0, result.out);
    assert.match(result.out, /interrupted/);
    assert.equal(alive(owner.pid), false, 'the shell trap stopped host-load.js');
    await waitFor(() => pids.every((pid) => !alive(pid)), { label: 'burners gone after SIGTERM to the shell' });
    await waitFor(() => !fs.existsSync(tokenDirFor(tmpDir)), { label: 'host-load token released after SIGTERM' });
  } finally {
    await drainRun(c.run);
  }
});

test('three campaigns on one broker dir never stack their loads, and all three finish', async () => {
  const tmpDir = mkTmp('m1');
  const campaigns = [campaign('m1a', tmpDir), campaign('m1b', tmpDir), campaign('m1c', tmpDir)];
  // Observation, not inference: sample the load ownership continuously while the three campaigns
  // contend for the one host-wide token on one broker dir. `held` is the admitted-load census;
  // `burnt` records every observation where two campaigns' burner processes coexisted at all, with
  // how many of them had a live host-load.js (the bounded orphan transient, not stacking).
  const held = [];
  const burnt = [];
  const sampler = setInterval(() => {
    const burning = campaigns.filter((c) => liveBurners(c).length > 0);
    held.push(campaigns.filter(loadHeldBy).map((c) => c.name).sort());
    if (burning.length > 1) burnt.push({ names: burning.map((c) => c.name).sort(), admitted: burning.filter(ownHostLoadAlive).map((c) => c.name).sort() });
  }, 25);
  const up = (c) => (readPidFile(c.pids) || []).length === SIMULATED_CORES;
  try {
    // Exactly one campaign is admitted; the token is host-wide, so the other two cannot start.
    const first = await ready(campaigns.map((c) => c.run), () => campaigns.find(up) || false, 'the first campaign holds the load');
    const firstPids = readPidFile(first.pids);
    const firstOwner = await waitHostLoad(first);
    const others = campaigns.filter((c) => c !== first);
    assert.ok(others.every((c) => !fs.existsSync(c.pids)), 'no other campaign started a run while the token was held');

    // Mid-run: SIGKILL the holder's host-load.js (the reaper path, not the happy path). Its
    // orphaned burners exit through their own parent check, and its run finishes on its own.
    process.kill(firstOwner.pid, 'SIGKILL');
    await waitFor(() => !alive(firstOwner.pid), { label: 'the killed host-load.js is gone' });
    await waitFor(() => firstPids.every((pid) => !alive(pid)), { label: 'the first campaign orphaned burners exit' });
    fs.writeFileSync(first.release, '');

    // One survivor wins the reaped token; the third waits for it.
    const winner = await ready(others.map((c) => c.run), () => others.find(up) || false, 'a survivor is admitted');
    const loser = others.find((c) => c !== winner);
    const winnerOwner = await waitHostLoad(winner);
    assert.notEqual(winnerOwner.pid, firstOwner.pid, 'the reaped token was re-claimed');
    assert.equal(fs.existsSync(loser.pids), false, 'the third campaign is still queued behind the token');

    fs.writeFileSync(winner.release, '');
    const thirdRun = await waitLoadUp(loser);
    assert.equal(thirdRun.length, SIMULATED_CORES);
    fs.writeFileSync(loser.release, '');
    const results = await Promise.all(campaigns.map((c) => c.run.state.done));

    assert.ok(results.every((result) => result.code === 0), results.map((r) => `${r.code}: ${r.out}`).join('\n---\n'));
    // Every campaign really did start, and stop, its own burners.
    for (const c of campaigns) {
      assert.equal(readBurnerLog(c.burners).length, SIMULATED_CORES, `${c.name} started its own burners`);
      await waitFor(() => readBurnerLog(c.burners).every((pid) => !alive(pid)), { label: `${c.name} burners gone` });
    }
    // At no observation did two admitted campaigns hold a load at once.
    assert.ok(held.length > 0, 'the census observed the campaigns');
    assert.deepEqual(held.filter((names) => names.length > 1), [], 'two campaigns never held a load at the same observation');
    assert.ok(held.some((names) => names.length === 1), 'the census did observe exactly one load at least once');
    // And no observation ever showed two campaigns with a live host-load.js running burners: the
    // only burner coexistence allowed is a SIGKILLed campaign's orphans finishing their parent
    // check while the next campaign runs.
    assert.deepEqual(burnt.filter((sample) => sample.admitted.length > 1), [], 'two admitted campaigns never ran burners at once');
    assert.ok(burnt.every((sample) => sample.names.length <= 2), `at most one orphan transient at a time: ${JSON.stringify(burnt)}`);
  } finally {
    clearInterval(sampler);
    await Promise.all(campaigns.map((c) => drainRun(c.run)));
  }
});
