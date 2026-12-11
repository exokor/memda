'use strict';

// The fleet version truth.
//
//  readFleetStatus against a REAL temp git repo: clean main -> {channel:'git', branch:'main',
//          clean:true}; a tracked edit -> clean:false; another branch -> that name; a non-git dir ->
//          channel:'unknown'.
//   the hub target is memoized (two calls inside 15 s run git ONCE) and a failing git reads '' and
//          leaves the memo unset so the next call retries.
//
// The repo lives under os.tmpdir() (nothing is written in-tree) and every git call goes through
// execFile with an explicit args array — no shell. sanitizedGitEnv() strips a leaked GIT_DIR/GIT_WORK_TREE
// (a past fixture once wiped a real GIT_DIR) and GIT_CONFIG_NOSYSTEM/HOME keep the host's
// /etc/gitconfig (and its hook chain) out of the fixture's commits.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const fleetUpdate = require('../lib/fleet-update');
// The fixture writes the landing sync state the way `land sync` does, and reads the
// git common dir the way the status route does — no production module is stubbed.
const syncLib = require('../lib/landing/sync');
const { commonDir } = require('../lib/landing/git');

const T0 = 1_700_000_000_000;
const SHA_A = 'a'.repeat(40);

let tmpRoot = '';
let repoRoot = '';
let plainRoot = '';

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: sanitizedGitEnv({
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'ctm test',
      GIT_AUTHOR_EMAIL: 'ctm-test@invalid',
      GIT_COMMITTER_NAME: 'ctm test',
      GIT_COMMITTER_EMAIL: 'ctm-test@invalid',
      HOME: tmpRoot,
    }),
  }).trim();
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fleet-status-'));
  repoRoot = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoRoot);
  git(['init'], repoRoot);
  // `git init -b` is not on every git this host may carry; pin the branch by ref instead.
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], repoRoot);
  fs.writeFileSync(path.join(repoRoot, 'tracked.txt'), 'one\n');
  git(['add', 'tracked.txt'], repoRoot);
  git(['commit', '-m', 'init'], repoRoot);
  // A directory that is NOT a git work tree, for the 'unknown' channel.
  plainRoot = path.join(tmpRoot, 'plain');
  fs.mkdirSync(plainRoot);
});

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

test('a clean clone on main reads channel git, branch main, clean true', async () => {
  const status = await fleetUpdate.readFleetStatus({ repoRoot, runningSha: 'deadbeef' });
  assert.equal(status.channel, 'git');
  assert.equal(status.branch, 'main');
  assert.equal(status.clean, true);
  assert.equal(status.head, git(['rev-parse', 'HEAD'], repoRoot), 'head is the on-disk sha');
  assert.equal(status.runningSha, 'deadbeef', 'runningSha is the INJECTED boot sha, never re-derived');
  // Has no apply path yet: the state machine reads its honest idle/never default.
  assert.equal(status.state, 'idle');
  assert.equal(status.last, null);
  assert.deepEqual(status.guard, { blockingCount: 0 });
  // No `.ctm.json#landing.publish` anywhere in this fixture ⇒ this box has no origin
  // contract, and the block is EXACTLY one key (no fabricated zeroes a card could mistake for truth).
  assert.deepEqual(status.originSync, { configured: false });
});

test('an edit to a tracked file reads clean:false, and reverting it reads true again', async () => {
  const tracked = path.join(repoRoot, 'tracked.txt');
  fs.writeFileSync(tracked, 'one\ntwo\n');
  try {
    const dirty = await fleetUpdate.readFleetStatus({ repoRoot });
    assert.equal(dirty.clean, false, 'a tracked edit makes the box ineligible (never write over local work)');
    assert.equal(dirty.branch, 'main', 'the branch is untouched by an edit');
  } finally {
    fs.writeFileSync(tracked, 'one\n');
  }
  const cleanAgain = await fleetUpdate.readFleetStatus({ repoRoot });
  assert.equal(cleanAgain.clean, true);
});

test('an untracked file does NOT make the box dirty (untracked-files=no)', async () => {
  const stray = path.join(repoRoot, 'stray.log');
  fs.writeFileSync(stray, 'noise\n');
  try {
    const status = await fleetUpdate.readFleetStatus({ repoRoot });
    assert.equal(status.clean, true, 'an untracked file is not local work an update could overwrite');
  } finally {
    fs.rmSync(stray, { force: true });
  }
});

test('a non-main branch is reported by name', async () => {
  git(['checkout', '-b', 'feature/x'], repoRoot);
  try {
    const status = await fleetUpdate.readFleetStatus({ repoRoot });
    assert.equal(status.branch, 'feature/x');
    assert.equal(status.channel, 'git', 'still a git checkout — eligibility is branch + clean, not channel alone');
  } finally {
    git(['checkout', 'main'], repoRoot);
  }
});

test('a directory that is not a work tree reads channel unknown and fails closed', async () => {
  const status = await fleetUpdate.readFleetStatus({ repoRoot: plainRoot, runningSha: 'cafe' });
  assert.equal(status.channel, 'unknown');
  assert.equal(status.head, '');
  assert.equal(status.branch, '');
  assert.equal(status.clean, false, 'a checkout we cannot inspect is never reported clean');
  assert.equal(status.runningSha, 'cafe');
});

test('the guard count comes from the session list the caller passes (same source as the update gate)', async () => {
  const idle = await fleetUpdate.readFleetStatus({ repoRoot, sessions: [] });
  assert.equal(idle.guard.blockingCount, 0);
  // The REAL default summarizeGuard: one running session blocks a restart.
  const busy = await fleetUpdate.readFleetStatus({ repoRoot, sessions: [{ id: 's-1', status: 'running' }] });
  assert.equal(busy.guard.blockingCount, 1);
  // …and an injected summarizer is used verbatim (the seam the route cluster relies on).
  const injected = await fleetUpdate.readFleetStatus({
    repoRoot,
    sessions: [{ id: 's-1' }, { id: 's-2' }],
    summarizeGuard: (sessions) => ({ blockingCount: sessions.length }),
  });
  assert.equal(injected.guard.blockingCount, 2);
});

test('FLEET_REASONS is a frozen list of the planner verdicts', () => {
  assert.equal(Object.isFrozen(fleetUpdate.FLEET_REASONS), true);
  for (const reason of [
    'current', 'not_git', 'not_main', 'dirty', 'diverged', 'unreachable',
    'another_box_updating', 'already_attempted', 'cooldown', 'busy', 'behind',
  ]) {
    assert.ok(fleetUpdate.FLEET_REASONS.includes(reason), reason);
  }
  assert.equal(fleetUpdate.FLEET_REASONS.includes('auto_update_off'), false,
    'the lead dropped the autoUpdate setting — that reason must not exist');
});

test('readHubTarget memoizes for 15 s: two calls run git once, the third re-reads', async () => {
  let calls = 0;
  const runGit = async () => { calls += 1; return `${SHA_A}\n`; };
  assert.equal(await fleetUpdate.readHubTarget({ repoRoot, runGit, now: () => T0 }), SHA_A,
    'the sha is trimmed off stdout');
  assert.equal(calls, 1);
  assert.equal(await fleetUpdate.readHubTarget({ repoRoot, runGit, now: () => T0 + 1000 }), SHA_A,
    'inside the window the memo answers');
  assert.equal(calls, 1, 'a second call inside 15 s must not shell out again');
  assert.equal(await fleetUpdate.readHubTarget({ repoRoot, runGit, now: () => T0 + 20_000 }), SHA_A,
    'past the window it re-reads');
  assert.equal(calls, 2);
});

test('readHubTarget reads "" from a failing git and retries on the next call', async () => {
  let calls = 0;
  const failing = async () => { calls += 1; throw new Error('fatal: not a git repository'); };
  assert.equal(await fleetUpdate.readHubTarget({ repoRoot: plainRoot, runGit: failing, now: () => T0 + 60_000 }), '');
  assert.equal(calls, 1);
  // The memo was NOT stamped by the failure: the SAME clock reads git again.
  const ok = async () => { calls += 1; return 'b'.repeat(40); };
  assert.equal(await fleetUpdate.readHubTarget({ repoRoot, runGit: ok, now: () => T0 + 60_000 }), 'b'.repeat(40));
  assert.equal(calls, 2, 'a failed read leaves the memo unset, so the next call retries');
});

test('readHubTarget against this repo resolves refs/heads/main (or "" without one)', async () => {
  // The real execFile path (no injection) — the hub's own target, as /api/machines serves it.
  const target = await fleetUpdate.readHubTarget({ repoRoot, now: () => T0 + 120_000 });
  assert.equal(typeof target, 'string');
  if (target) assert.match(target, /^[0-9a-f]{40}$/);
});

// ── The git reads are BROKERED, and overlapping
//    default-runner reads for one repoRoot share a single read ─────────────────────────────────────
//
// Proved the way the test plan asks: a `require.cache` stub for lib/process-launch.js
// is installed BEFORE a fresh lib/fleet-update.js is loaded, so the module's production runner really
// binds the broker's launcher. Reverting `_execFileGit` to node:child_process fails (nothing is
// recorded), and the 5 s timeout/argv-array contract is asserted on every recorded call.

const fleetUpdatePath = require.resolve('../lib/fleet-update');
const processLaunchPath = require.resolve('../lib/process-launch');
const realProcessLaunch = require('../lib/process-launch');

/**
 * Run `fn` against a FRESH copy of lib/fleet-update.js whose `./process-launch` is `stub`; both
 * `require.cache` entries are restored afterwards (the stub is never left behind for another test).
 */
async function withProcessLaunchStub(stub, fn) {
  const savedProcessLaunch = require.cache[processLaunchPath];
  const savedFleetUpdate = require.cache[fleetUpdatePath];
  require.cache[processLaunchPath] = { id: processLaunchPath, filename: processLaunchPath, loaded: true, exports: stub };
  delete require.cache[fleetUpdatePath];
  try {
    return await fn(require('../lib/fleet-update'));
  } finally {
    if (savedProcessLaunch) require.cache[processLaunchPath] = savedProcessLaunch;
    else delete require.cache[processLaunchPath];
    if (savedFleetUpdate) require.cache[fleetUpdatePath] = savedFleetUpdate;
    else delete require.cache[fleetUpdatePath];
  }
}

/** A recording stand-in for lib/process-launch: every call answers with `stdout` and is remembered. */
function recordingLauncher(stdout = 'true\n') {
  const calls = [];
  return {
    calls,
    stub: {
      execFile: (file, args, options, callback) => {
        calls.push({ file, args, options });
        // Async on purpose: a real execFile never calls back before the caller has returned, and the
        // single-flight entry must survive that gap.
        setImmediate(() => callback(null, stdout));
        return { pid: 0, on() { return this; }, once() { return this; } };
      },
    },
  };
}

test('_execFileGit launches every status read through lib/process-launch.execFile', async () => {
  const launcher = recordingLauncher();
  await withProcessLaunchStub(launcher.stub, async (freshUpdate) => {
    const status = await freshUpdate.readFleetStatus({ repoRoot });
    assert.ok(launcher.calls.length > 0, 'the git reads went through the broker launcher, not node:child_process');
    for (const call of launcher.calls) {
      assert.equal(call.file, 'git', 'every status git read launches `git`');
      assert.ok(Array.isArray(call.args), 'the args stay an ARRAY (never a shell string)');
      assert.equal(call.options.cwd, repoRoot, 'cwd is the repo the status is about');
      assert.equal(call.options.timeout, 5000, 'GIT_TIMEOUT_MS is the explicit 5 s budget');
    }
    assert.equal(status.channel, 'git', 'the callback (error, stdout) contract is read exactly as before');
  });
  // The stub is gone: the real broker module is back in the cache for every other test.
  assert.equal(require('../lib/process-launch'), realProcessLaunch);
  assert.equal(require('../lib/fleet-update'), fleetUpdate);
});

test('overlapping default-runner reads for one repoRoot cost ONE read; a later read reads again', async () => {
  const launcher = recordingLauncher();
  await withProcessLaunchStub(launcher.stub, async (freshUpdate) => {
    const lone = await freshUpdate.readFleetStatus({ repoRoot });
    const oneRead = launcher.calls.length;
    assert.ok(oneRead >= 4, `one status read is several git calls (measured ${oneRead})`);

    launcher.calls.length = 0;
    const [first, second] = await Promise.all([
      freshUpdate.readFleetStatus({ repoRoot }),
      freshUpdate.readFleetStatus({ repoRoot }),
    ]);
    assert.equal(launcher.calls.length, oneRead, 'two OVERLAPPING reads share one read of the git fields');
    assert.equal(first.head, second.head);
    assert.equal(first.branch, second.branch);
    assert.equal(first.clean, second.clean);

    // …and it is single-flight, not a memo: the third call is issued after both settled, so it reads
    // git again (a TTL would answer from the settled value and this count would not move).
    await freshUpdate.readFleetStatus({ repoRoot });
    assert.equal(launcher.calls.length, 2 * oneRead, 'a read after the pair settled reads git again');
    assert.equal(lone.channel, 'git');
    freshUpdate._resetFleetStatusInFlightForTests();
  });
});

test('a call with an injected runGit never joins the single-flight map', async () => {
  let calls = 0;
  const runGit = async () => { calls += 1; return ''; };
  const lone = await fleetUpdate.readFleetStatus({ repoRoot, runGit });
  const oneRead = calls;
  assert.ok(oneRead > 0, 'the injected runner was used');
  calls = 0;
  await Promise.all([
    fleetUpdate.readFleetStatus({ repoRoot, runGit }),
    fleetUpdate.readFleetStatus({ repoRoot, runGit }),
  ]);
  assert.equal(calls, 2 * oneRead, 'a test double is per-call state: it is never shared');
  assert.equal(lone.channel, 'unknown', 'an empty stdout reads as not-a-work-tree');
  fleetUpdate._resetFleetStatusInFlightForTests();
});

// Meta-test: the mechanism under a burst. Linux-only, because the whole point is
// libuv's fork() on the caller — off Linux the broker is a pass-through and the assertion would prove
// nothing. The broker runs FOR REAL in this process. The verdict is structural, not a clock budget
// during the burst, THIS process's own node:child_process.execFile launches zero `git`
// children -- every one is forked by the broker. The loop lag is printed as a diagnostic only.
test('meta: 40 back-to-back status reads with the broker started fork no git child from this process', {
  skip: process.platform === 'linux' ? false : 'linux only',
}, async (t) => {
  const { performance } = require('node:perf_hooks');
  const childProcess = require('node:child_process');
  const nativeExecFile = childProcess.execFile;
  let nativeGitLaunches = 0;
  let started = false;
  try {
    await realProcessLaunch.startBroker();
    started = true;
  } catch (error) {
    assert.fail(`startBroker() could not run in this test process: ${error && error.message}`);
  }
  try {
    const lags = [];
    let last = performance.now();
    const timer = setInterval(() => {
      const at = performance.now();
      lags.push(at - last - 1); // 1 ms is the interval's own period; the rest is loop lag
      last = at;
    }, 1);
    let maxLag = 0;
    // process-launch reaches node's launcher as `childProcess.execFile(...)` at call time, so a
    // broker native fallback shows up here (a revert of itself is job, above).
    childProcess.execFile = function countingExecFile(file, ...rest) {
      if (file === 'git') nativeGitLaunches += 1;
      return nativeExecFile.call(this, file, ...rest);
    };
    try {
      for (let i = 0; i < 40; i += 1) await fleetUpdate.readFleetStatus({ repoRoot });
    } finally {
      childProcess.execFile = nativeExecFile;
      maxLag = Math.max(...lags);
      clearInterval(timer);
    }
    assert.ok(lags.length > 0, 'the lag recorder observed the run');
    // The run is the one the assertion is about: every git read of those 40 calls really went through
    // the broker (a native fallback would leave this count at 0 and make the lag number meaningless).
    const brokered = realProcessLaunch.status().brokered;
    assert.ok(brokered >= 40 * 4, `the broker served the burst (brokered=${brokered})`);
    assert.equal(nativeGitLaunches, 0, 'no git child was launched by this process\'s own child_process.execFile');
    t.diagnostic(`max event-loop lag during the burst: ${maxLag.toFixed(1)} ms (diagnostic, not a verdict)`);
  } finally {
    if (started) await realProcessLaunch.closeBroker();
  }
});

// The box state machine the card renders ────────────────────────────

test('readFleetStatus reports the state machine from <dataDir>/fleet/state.json', async () => {
  const dataDir = path.join(tmpRoot, 'data-state');
  const idle = await fleetUpdate.readFleetStatus({ repoRoot, dataDir });
  assert.equal(idle.state, 'idle', 'no state file yet is the honest idle default');
  assert.equal(idle.last, null);

  await fleetUpdate.writeFleetState(dataDir, { state: 'waiting_idle', from: SHA_A, to: 'b'.repeat(40), startedAt: 1 });
  const waiting = await fleetUpdate.readFleetStatus({ repoRoot, dataDir });
  assert.equal(waiting.state, 'waiting_idle');
  assert.equal(waiting.last, null, 'an in-flight state has no terminal verdict yet');

  const terminal = { from: SHA_A, to: 'b'.repeat(40), verdict: 'updated', reason: '', at: 2 };
  await fleetUpdate.writeFleetState(dataDir, { state: 'idle', last: terminal });
  const done = await fleetUpdate.readFleetStatus({ repoRoot, dataDir });
  assert.equal(done.state, 'idle');
  assert.deepEqual(done.last, terminal, 'the last terminal verdict round-trips verbatim');
  // …and the write really went where the card looks, at 0600, with no temp file left behind.
  assert.equal(fleetUpdate.fleetStatePath(dataDir), path.join(dataDir, 'fleet', 'state.json'));
  assert.equal(fs.statSync(fleetUpdate.fleetStatePath(dataDir)).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'fleet')).filter((f) => f.endsWith('.tmp')), []);
});

test('a missing or corrupt state file reads idle/null instead of throwing', async () => {
  const missing = path.join(tmpRoot, 'data-missing');
  assert.deepEqual(await fleetUpdate.readFleetState(missing), { state: 'idle', last: null },
    'a box that never applied has no file at all');

  const corrupt = path.join(tmpRoot, 'data-corrupt');
  fs.mkdirSync(path.join(corrupt, 'fleet'), { recursive: true });
  fs.writeFileSync(path.join(corrupt, 'fleet', 'state.json'), '{ not json');
  assert.deepEqual(await fleetUpdate.readFleetState(corrupt), { state: 'idle', last: null },
    'a torn write must never 500 a read-only card');

  fs.writeFileSync(path.join(corrupt, 'fleet', 'state.json'), JSON.stringify({ state: 'exploded', last: 7 }));
  assert.deepEqual(await fleetUpdate.readFleetState(corrupt), { state: 'idle', last: null },
    'an unknown state name and a non-object last are both discarded');
  // No dataDir at all (a unit test, or a box with no configured data dir) is the same honest default.
  assert.deepEqual(await fleetUpdate.readFleetStatus({ repoRoot }).then((s) => ({ state: s.state, last: s.last })),
    { state: 'idle', last: null });
});

test('a guardSnapshot (server.js _restartGuardSnapshot) wins over the bare summarizer, so status and update-gate agree', async () => {
  const status = await fleetUpdate.readFleetStatus({
    repoRoot,
    sessions: [{ status: 'running' }],
    guardSnapshot: () => ({ blockingCount: 0, blockers: [] }),
  });
  assert.equal(status.guard.blockingCount, 0, 'a hosted running session the real guard excludes must not block');
});

// The origin half of the status ──────────────────────────────────

/** A checkout whose committed main carries `landing.publish`, with a bare `origin` ahead of it. */
function makePublishCheckout(name) {
  const bare = path.join(tmpRoot, `${name}-origin.git`);
  git(['init', '--bare', bare], tmpRoot);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], bare);
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir);
  git(['init'], dir);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], dir);
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({
    landing: { publish: { remote: 'origin', branch: 'main' } },
  }, null, 2));
  git(['add', 'tracked.txt', '.ctm.json'], dir);
  git(['commit', '-m', 'init'], dir);
  git(['remote', 'add', 'origin', bare], dir);
  git(['push', 'origin', 'main'], dir);
  // A second checkout moves origin/main one commit past this box…
  const pub = path.join(tmpRoot, `${name}-pub`);
  git(['clone', bare, pub], tmpRoot);
  fs.writeFileSync(path.join(pub, 'upstream.txt'), 'from elsewhere\n');
  git(['add', 'upstream.txt'], pub);
  git(['commit', '-m', 'upstream'], pub);
  git(['push', 'origin', 'main'], pub);
  // …which this box learns about with a fetch (the follower's own pull leg) and then passes with a
  // local commit, so main is exactly 1 ahead and 1 behind refs/remotes/origin/main.
  git(['fetch', 'origin'], dir);
  fs.writeFileSync(path.join(dir, 'local.txt'), 'local work\n');
  git(['add', 'local.txt'], dir);
  git(['commit', '-m', 'local'], dir);
  return { dir, bare };
}

test('a checkout with landing.publish reports the configured block and its ahead/behind', async () => {
  const { dir } = makePublishCheckout('publish-ahead-behind');
  const status = await fleetUpdate.readFleetStatus({ repoRoot: dir, runningSha: '' });
  assert.equal(status.originSync.configured, true);
  assert.equal(status.originSync.follow, true, 'the default is follow ON');
  assert.equal(status.originSync.ahead, 1, 'one local commit origin does not have');
  assert.equal(status.originSync.behind, 1, 'one origin commit this box has not pulled');
  // No sync-state file yet ⇒ the honest nulls, never a fabricated timestamp.
  assert.equal(status.originSync.fetchedAt, null);
  assert.equal(status.originSync.lastSync, null);
});

test('the sync-state file (what `land sync` writes) is carried through verbatim', async () => {
  const { dir } = makePublishCheckout('publish-state');
  syncLib.writeSyncState(commonDir(dir), {
    fetchedAt: '2026-10-31T00:00:00.000Z',
    lastSync: { verdict: 'pulled', at: '2026-10-30T23:59:00.000Z', attempts: 1 },
  });
  const status = await fleetUpdate.readFleetStatus({ repoRoot: dir });
  assert.equal(status.originSync.configured, true);
  assert.equal(status.originSync.fetchedAt, '2026-10-31T00:00:00.000Z');
  assert.deepEqual(status.originSync.lastSync,
    { verdict: 'pulled', at: '2026-10-30T23:59:00.000Z', attempts: 1 });
});

test('follow:false is reported, not hidden — the card decides from the flag', async () => {
  const { dir } = makePublishCheckout('publish-follow-off');
  fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({
    landing: { publish: { remote: 'origin', branch: 'main', follow: false } },
  }, null, 2));
  git(['add', '.ctm.json'], dir);
  git(['commit', '-m', 'follow off'], dir);
  const status = await fleetUpdate.readFleetStatus({ repoRoot: dir });
  assert.equal(status.originSync.configured, true);
  assert.equal(status.originSync.follow, false);
});

test('a directory that is not a repo reports originSync configured false', async () => {
  const status = await fleetUpdate.readFleetStatus({ repoRoot: plainRoot });
  assert.deepEqual(status.originSync, { configured: false });
});

// The fleet ROUTE cluster's target-owned update authority ────────────────────

const fleetApi = require('../lib/api/fleet');

const BUNDLE_SHA = 'c'.repeat(40);
const COORD_ROW = (assignee, revision) => ({ name: 'fleet-updates', assigneeInstanceId: assignee, revision, updatedAt: 0 });
const coordinator = (assignee, revision) => () => ({ 'memory-home': null, 'fleet-updates': assignee ? COORD_ROW(assignee, revision) : null });
const peerAuth = (peerInstanceId) => ({ authenticated: true, source: 'machine-pool', peerInstanceId, scopes: new Set(['sync', 'peer-control']) });

/** A response double the route cluster writes through its injected sendJsonResponse. */
function captureRes() {
  const res = { status: 0, body: null };
  return {
    res,
    send: (target, status, payload) => { target.status = status; target.body = payload; },
  };
}

test('fleet status carries the cached fleet-updates row (safe fields only), or null', async () => {
  const dataDir = path.join(tmpRoot, 'data-coordinator-status');
  const { res, send } = captureRes();
  fleetApi.configure({ repoRoot, dataDir, sendJsonResponse: send, responsibilities: coordinator('hub-1', 4) });
  await fleetApi.handleFleetStatus({}, res);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.coordinator, { name: 'fleet-updates', assigneeInstanceId: 'hub-1', revision: 4, updatedAt: 0 });
  assert.deepEqual(Object.keys(res.body.coordinator).sort(), ['assigneeInstanceId', 'name', 'revision', 'updatedAt'], 'safe fields only');

  // No injection ⇒ the production lazy default (the hub-role cache): unconfigured reads null.
  fleetApi.configure({ repoRoot, dataDir, sendJsonResponse: send });
  await fleetApi.handleFleetStatus({}, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.coordinator, null);
});

test('the bundle route refuses before acceptFleetBundle/body/spawn unless the source is the assigned coordinator at the exact revision', async () => {
  const original = fleetUpdate.acceptFleetBundle;
  let accepted = 0;
  fleetUpdate.acceptFleetBundle = async () => { accepted += 1; return { status: 202, body: { accepted: true, to: BUNDLE_SHA } }; };
  try {
    const dataDir = path.join(tmpRoot, 'data-bundle-gate');
    const { res, send } = captureRes();
    const bundleReq = ({ revision, ctmAuth }) => ({
      url: `/api/fleet/bundle?to=${BUNDLE_SHA}`,
      method: 'POST',
      headers: revision === undefined ? {} : { 'x-ctm-fleet-coordinator-revision': revision },
      ctmAuth,
      on: () => { throw new Error('the bundle body was read before the authority check'); },
    });
    const cases = [
      ['no assignment', coordinator(null, 0), '7', peerAuth('hub-1'), 409, 'coordinator_assignment_required'],
      ['another source', coordinator('other-hub', 7), '7', peerAuth('hub-1'), 403, 'coordinator_mismatch'],
      ['owner loopback', coordinator('hub-1', 7), '7', { authenticated: true, isLoopback: true, source: 'local', owner: true }, 403, 'coordinator_mismatch'],
      ['missing revision', coordinator('hub-1', 7), undefined, peerAuth('hub-1'), 409, 'coordinator_revision_conflict'],
      ['empty revision', coordinator('hub-1', 7), '', peerAuth('hub-1'), 409, 'coordinator_revision_conflict'],
      ['non-decimal revision', coordinator('hub-1', 7), 'abc', peerAuth('hub-1'), 409, 'coordinator_revision_conflict'],
      ['padded revision', coordinator('hub-1', 7), ' 7', peerAuth('hub-1'), 409, 'coordinator_revision_conflict'],
      ['leading-zero revision', coordinator('hub-1', 7), '07', peerAuth('hub-1'), 409, 'coordinator_revision_conflict'],
      ['unauthenticated caller', coordinator('hub-1', 7), '7', { authenticated: false, peerInstanceId: 'hub-1' }, 403, 'coordinator_mismatch'],
      ['negative revision', coordinator('hub-1', 7), '-1', peerAuth('hub-1'), 409, 'coordinator_revision_conflict'],
      ['zero revision', coordinator('hub-1', 7), '0', peerAuth('hub-1'), 409, 'coordinator_revision_conflict'],
      ['stale revision', coordinator('hub-1', 7), '6', peerAuth('hub-1'), 409, 'coordinator_revision_conflict'],
    ];
    for (const [name, responsibilities, revision, ctmAuth, status, error] of cases) {
      fleetApi.configure({ repoRoot, dataDir, sendJsonResponse: send, responsibilities });
      await fleetApi.handleFleetBundle(bundleReq({ revision, ctmAuth }), res);
      assert.equal(res.status, status, `${name}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, error, name);
      assert.equal(accepted, 0, `${name}: acceptFleetBundle was never reached`);
    }

    // The valid check is not vacuous: the exact assigned revision reaches the normal bundle path.
    fleetApi.configure({ repoRoot, dataDir, sendJsonResponse: send, responsibilities: coordinator('hub-1', 7) });
    await fleetApi.handleFleetBundle(bundleReq({ revision: '7', ctmAuth: peerAuth('hub-1') }), res);
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal(accepted, 1);
  } finally {
    fleetUpdate.acceptFleetBundle = original;
  }
});

// Memory capability evidence on the box's own fleet truth ─────────────────────────────────
// The status route reports WHAT CODE THIS BOX LOADED. It is evidence, never a verdict: nothing here
// infers a capability from `head`, from `runningSha`, or from disk.
const agentMemoryRuntime = require('../lib/agent-memory-runtime');

test('readFleetStatus reports memory_runtime — own snapshot, honest null backend', async () => {
  const status = await fleetUpdate.readFleetStatus({ repoRoot });
  // The required-versus-observed verdict is APPENDED, so the two
  // existing evidence objects keep their positions and meanings.
  assert.deepEqual(Object.keys(status.memory_runtime), ['ctm', 'memda', 'compatibility'],
    'the contract is exactly {ctm, memda, compatibility}');
  assert.equal(status.memory_runtime.memda, null,
    'no observed Memda report in this process ⇒ the backend half is null, never guessed');
  assert.equal(status.memory_runtime.compatibility.state, 'unknown',
    'nothing is configured in this process yet ⇒ unknown, never active');
  // The CTM half is always THIS process's own runtime snapshot — null until something configures it
  // (production: server/init/13.js via lib/agent-memory-bootstrap.js's configureForServer), never a
  // report synthesized by the status read itself.
  assert.equal(status.memory_runtime.ctm, agentMemoryRuntime.snapshot());
});

test('an explicitly injected memoryRuntime is carried through verbatim', async () => {
  const injected = { ctm: { schema: 1, pid: 1, started_at: null, boot_sha: null, capabilities: {} }, memda: null };
  const status = await fleetUpdate.readFleetStatus({ repoRoot, memoryRuntime: injected });
  assert.equal(status.memory_runtime, injected, 'the same object, never copied or re-derived');
  // The box's own head/runningSha keep their existing meanings (live disk vs injected boot value).
  assert.equal(status.runningSha, '');
  assert.equal(status.head, git(['rev-parse', 'HEAD'], repoRoot));
});

test('the observed Memda report is normalized only from what Memda explicitly reported', () => {
  const report = {
    schema: 1,
    pid: 4242,
    started_at: '2026-11-08T00:00:00.000Z',
    boot_sha: SHA_A,
    capabilities: {
      capture_policy: 2, recall_policy: 2, usage_schema: null, context_state_policy: null,
      query_context_policy: null,
    },
  };
  const normalized = agentMemoryRuntime.observedMemdaMemory({
    running: true, pid: 4242, mcpMonitor: { code: { memory: report } },
  });
  assert.deepEqual(normalized, report);
  assert.ok(Object.isFrozen(normalized) && Object.isFrozen(normalized.capabilities));

  // A report from a PREVIOUS child is never current evidence for the new one.
  assert.equal(agentMemoryRuntime.observedMemdaMemory({
    running: true, pid: 9999, mcpMonitor: { code: { memory: report } },
  }), null, 'the report pid must match the RUNNING child pid');
  // Not running / no pid / no report / an old build that reports no memory at all.
  assert.equal(agentMemoryRuntime.observedMemdaMemory({ running: false, pid: 4242, mcpMonitor: { code: { memory: report } } }), null);
  assert.equal(agentMemoryRuntime.observedMemdaMemory({ running: true, pid: null, mcpMonitor: { code: { memory: report } } }), null);
  assert.equal(agentMemoryRuntime.observedMemdaMemory({ running: true, pid: 4242 }), null);
  assert.equal(agentMemoryRuntime.observedMemdaMemory({ running: true, pid: 4242, mcpMonitor: { code: { bootSha: SHA_A } } }), null);
  // An unreported capability stays unknown — it is never inferred from disk or from a sha.
  const partial = agentMemoryRuntime.observedMemdaMemory({
    running: true, pid: 4242, mcpMonitor: { code: { memory: { schema: 1, pid: 4242, capabilities: { capture_policy: 2 } } } },
  });
  assert.deepEqual(partial.capabilities, {
    capture_policy: 2, recall_policy: null, usage_schema: null, context_state_policy: null,
    query_context_policy: null,
  });
  assert.equal(partial.boot_sha, null);
  assert.equal(partial.started_at, null);

  // The CONTAINER SCHEMA is part of the evidence. An absent, malformed or FUTURE schema is
  // "unknown" (null) — this reader understands schema 1 and must never parse another version as if
  // it were compatible, and it must never report a schema it did not actually receive.
  const withSchema = (schema) => agentMemoryRuntime.observedMemdaMemory({
    running: true, pid: 4242, mcpMonitor: { code: { memory: { ...report, schema } } },
  });
  assert.equal(withSchema(undefined), null, 'no schema ⇒ unknown ⇒ null');
  assert.equal(withSchema(0), null, 'schema 0 is not this reader\'s contract');
  assert.equal(withSchema('1'), null, 'a string is not the integer schema');
  assert.equal(withSchema(2), null, 'a FUTURE schema is never claimed as understood');
  assert.deepEqual(withSchema(1), report, 'the schema this reader implements still normalizes');
});

test('the memory report does not move when the checkout does', async () => {
  // Configure the runtime ONCE, the way production does — with the ACTUAL broker/API exports and the
  // fixture checkout's proved boot sha — so this case proves something about a real report rather
  // than comparing two nulls.
  const bootSha = git(['rev-parse', 'HEAD'], repoRoot);
  const configured = agentMemoryRuntime.configure({
    boot_sha: bootSha,
    capabilities: {
      broker_policy: require('../lib/agent-memory-broker').BROKER_POLICY_VERSION,
      attempt_schema: require('../lib/api/agent-memory').ATTEMPT_SCHEMA_VERSION,
      origin_schema: require('@memda/shared/agent-memory-contract').ORIGIN_SCHEMA_VERSION,
      repository_scope: require('../lib/agent-memory-repository-scope').REPOSITORY_SCOPE_POLICY_VERSION,
      query_context_policy: require('@memda/shared/agent-memory-query').QUERY_CONTEXT_POLICY_VERSION,
    },
  });
  assert.ok(configured, 'a configured runtime reports a snapshot, not null');
  assert.equal(configured.boot_sha, bootSha, 'the proved fixture boot sha, never a disk re-derivation');
  assert.deepEqual(configured.capabilities, {
    broker_policy: require('../lib/agent-memory-broker').BROKER_POLICY_VERSION,
    attempt_schema: require('../lib/api/agent-memory').ATTEMPT_SCHEMA_VERSION,
    origin_schema: require('@memda/shared/agent-memory-contract').ORIGIN_SCHEMA_VERSION,
    repository_scope: require('../lib/agent-memory-repository-scope').REPOSITORY_SCOPE_POLICY_VERSION,
    query_context_policy: require('@memda/shared/agent-memory-query').QUERY_CONTEXT_POLICY_VERSION,
  }, 'the versions are the ACTUAL loaded exports, never a hardcoded literal');
  assert.equal(configured.pid, process.pid);
  assert.ok(Object.isFrozen(configured) && Object.isFrozen(configured.capabilities));

  // A later configure — even with a DIFFERENT boot sha and different versions — never replaces it.
  const again = agentMemoryRuntime.configure({
    boot_sha: 'b'.repeat(40),
    capabilities: { broker_policy: 9, attempt_schema: 9 },
  });
  assert.equal(again, configured, 'first configure wins; a re-configure cannot rewrite the report');
  assert.equal(again.boot_sha, bootSha);

  // A NEW COMMIT in the fixture repo moves `head` (the live on-disk sha) and nothing else: the
  // resolved memory report is identity evidence about LOADED code, so it must be the same object
  // across the edit — no re-derivation, no upgrade from what is on disk now.
  const first = await fleetUpdate.readFleetStatus({ repoRoot });
  assert.equal(first.memory_runtime.ctm, configured, 'the route reports the configured snapshot');
  fs.writeFileSync(path.join(repoRoot, 'moved.txt'), 'moved\n');
  git(['add', 'moved.txt'], repoRoot);
  git(['commit', '-m', 'move head'], repoRoot);
  const second = await fleetUpdate.readFleetStatus({ repoRoot });
  try {
    assert.notEqual(second.head, first.head, 'the fixture HEAD really moved');
    assert.equal(second.memory_runtime.ctm, first.memory_runtime.ctm, 'same (frozen) CTM report');
    assert.deepEqual(second.memory_runtime, first.memory_runtime);
  } finally {
    git(['reset', '--hard', 'HEAD~1'], repoRoot);
    fs.rmSync(path.join(repoRoot, 'moved.txt'), { force: true });
  }
});

// The ROUTE handler must AWAIT an async getMemdaStatus callback ───────────────────────────
// Host verification caught the real bug this covers: `S.memdaSupervisor.getStatusSnapshot()` is
// async, so a synchronous read handed the route a pending Promise and `memory_runtime.memda` came
// back null on every real request. The callback is exercised here exactly as server/init/13.js
// wires it — through the route handler, not through readFleetStatus.
// (`fleetApi` is required ONCE, in the section above — the route handle is shared by both.)

function routeRes() {
  return {
    statusCode: null,
    body: '',
    writeHead(code) { this.statusCode = code; return this; },
    end(body) { this.body = body; return this; },
  };
}

test('GET /api/fleet/status awaits an ASYNC getMemdaStatus and reports the observed report', async () => {
  const observed = {
    schema: 1,
    pid: 987654,
    started_at: '2026-11-08T00:00:00.000Z',
    boot_sha: SHA_A,
    capabilities: {
      capture_policy: 2, recall_policy: 2, usage_schema: null, context_state_policy: null,
      query_context_policy: null,
    },
  };
  const order = [];
  fleetApi.configure({
    repoRoot,
    dataDir: '',
    runningSha: SHA_A,
    responsibilities: coordinator('hub-1', 7),
    getMemdaStatus: async () => {
      order.push('called');
      await Promise.resolve(); // a real await boundary: a non-awaited caller sees a pending Promise
      order.push('resolved');
      return { running: true, pid: 987654, mcpMonitor: { code: { bootSha: SHA_A, memory: observed } } };
    },
  });

  const res = routeRes();
  // The handler's return value is NOT asserted: _send() delegates to res.end(), which is undefined
  // here (and in production). The response the client reads is the contract, asserted below.
  await fleetApi.handleFleetStatus({ method: 'GET', url: '/api/fleet/status', headers: {} }, res);
  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.deepEqual(order, ['called', 'resolved'], 'the async callback was awaited, never read as a pending Promise');
  assert.deepEqual(payload.memory_runtime.memda, observed,
    'the resolved daemon report is normalized into the route answer');
  // The payload crossed JSON.stringify/parse, so identity cannot survive: compare by value.
  assert.deepEqual(payload.memory_runtime.ctm, agentMemoryRuntime.snapshot(),
    'the CTM half is this process\'s own snapshot, serialized');
  // The SAME configure/read carries both branches' fields: the authority row is still answered
  // alongside the memory evidence — neither side's field is dropped by the other's code path.
  assert.deepEqual(payload.coordinator, COORD_ROW('hub-1', 7),
    'the coordinator row is answered by the same status read');
  assert.equal(payload.runningSha, SHA_A, 'runningSha stays the injected boot value');
  assert.equal(payload.head, git(['rev-parse', 'HEAD'], repoRoot), 'head stays the live on-disk sha');
});

test('the route reports a null backend when the async callback yields no status', async () => {
  fleetApi.configure({ repoRoot, dataDir: '', runningSha: '', getMemdaStatus: async () => null });
  const res = routeRes();
  await fleetApi.handleFleetStatus({ method: 'GET', url: '/api/fleet/status', headers: {} }, res);
  const payload = JSON.parse(res.body);
  assert.equal(payload.memory_runtime.memda, null, 'absent backend ⇒ null, never a guessed one');
  assert.deepEqual(payload.memory_runtime.ctm, agentMemoryRuntime.snapshot());
});

test('a REJECTING getMemdaStatus degrades only memory_runtime.memda — the route still answers', async () => {
  fleetApi.configure({
    repoRoot,
    dataDir: '',
    runningSha: SHA_A,
    getMemdaStatus: async () => {
      throw Object.assign(new Error('supervisor exploded: /private/secret/path'), { code: 'EMEMDA' });
    },
  });
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  let res;
  try {
    res = routeRes();
    await fleetApi.handleFleetStatus({ method: 'GET', url: '/api/fleet/status', headers: {} }, res);
  } finally {
    console.warn = realWarn;
  }
  assert.equal(res.statusCode, 200, 'a failing optional backend never turns the box status into an error');
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.memory_runtime.memda, null,
    'only the optional backend half degrades — the box still reports its own truth');
  assert.deepEqual(payload.memory_runtime.ctm, agentMemoryRuntime.snapshot());
  assert.equal(payload.runningSha, SHA_A, 'the rest of the status is untouched');
  assert.equal(payload.head, git(['rev-parse', 'HEAD'], repoRoot));
  assert.equal(payload.channel, 'git');
  assert.ok(warnings.length >= 1, 'the degradation is reported');
  assert.ok(!warnings.join(' ').includes('/private/secret/path'), 'the raw error text is never logged');
});

// Required-versus-observed loaded compatibility ─────────
// The comparison is PURE and DIAGNOSTIC. It reads the two reports the fleet snapshot already holds;
// it performs no disk read, no probe, no refresh, and it never turns a missing or incompatible report
// into readiness failure, restart authority or an exception.
const memoryCompatibility = require('@memda/shared/agent-memory-compatibility');
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const { resolveRepoRoot } = require('@memda/shared/repo-root');
const agentRoot = path.join(resolveRepoRoot(__dirname), projectDirs()[NAME_TO_PROJECT.get('@memda/agent')]);

test('a fully matching loaded report is active; a known mismatch is incompatible; a missing value is unknown', () => {
  // The required side is the frozen shared declaration; the observed side is built from the ACTUAL
  // loaded exports, so this case fails the moment the two drift apart.
  const loadedCtmCapabilities = {
    broker_policy: require('../lib/agent-memory-broker').BROKER_POLICY_VERSION,
    attempt_schema: require('../lib/api/agent-memory').ATTEMPT_SCHEMA_VERSION,
    origin_schema: require('@memda/shared/agent-memory-contract').ORIGIN_SCHEMA_VERSION,
    repository_scope: require('../lib/agent-memory-repository-scope').REPOSITORY_SCOPE_POLICY_VERSION,
    query_context_policy: require('@memda/shared/agent-memory-query').QUERY_CONTEXT_POLICY_VERSION,
  };
  const loadedMemdaCapabilities = {
    capture_policy: require(path.join(agentRoot, 'brain/agent-memory')).CAPTURE_POLICY_VERSION,
    recall_policy: require(path.join(agentRoot, 'brain/agent-memory-recall')).RECALL_POLICY_VERSION,
    usage_schema: require(path.join(agentRoot, 'lib/mcp-usage')).USAGE_SCHEMA_VERSION,
    context_state_policy: require(path.join(agentRoot, 'brain/current-state-memory')).CURRENT_STATE_POLICY_VERSION,
    query_context_policy: require('@memda/shared/agent-memory-query').QUERY_CONTEXT_POLICY_VERSION,
  };
  const side = (capabilities) => ({
    schema: 1, pid: 4242, started_at: '2026-11-08T00:00:00.000Z', boot_sha: SHA_A, capabilities,
  });

  const active = memoryCompatibility.compareMemoryCompatibility({
    ctm: side(loadedCtmCapabilities),
    memda: side(loadedMemdaCapabilities),
  });
  assert.equal(active.state, 'active');
  assert.deepEqual(active.ctm.missing, []);
  assert.deepEqual(active.ctm.mismatched, []);
  assert.deepEqual(active.ctm.keys, ['broker_policy', 'attempt_schema', 'origin_schema', 'repository_scope', 'query_context_policy']);
  assert.deepEqual(active.memda.keys, ['capture_policy', 'recall_policy', 'usage_schema', 'context_state_policy', 'query_context_policy']);

  // One KNOWN unequal required value ⇒ incompatible, and the offending key is exposed.
  const incompatible = memoryCompatibility.compareMemoryCompatibility({
    ctm: side({ ...loadedCtmCapabilities, repository_scope: 99 }),
    memda: side(loadedMemdaCapabilities),
  });
  assert.equal(incompatible.state, 'incompatible');
  assert.deepEqual(incompatible.ctm.mismatched, ['repository_scope']);
  assert.deepEqual(incompatible.ctm.missing, []);

  // A missing / non-positive value ⇒ unknown, never a mismatch verdict.
  const unknown = memoryCompatibility.compareMemoryCompatibility({
    ctm: side({ ...loadedCtmCapabilities, query_context_policy: null }),
    memda: side(loadedMemdaCapabilities),
  });
  assert.equal(unknown.state, 'unknown');
  assert.deepEqual(unknown.ctm.missing, ['query_context_policy']);
  assert.deepEqual(unknown.ctm.mismatched, []);

  // A known mismatch ALONGSIDE a missing value is still unknown — but the mismatch stays exposed.
  const mixed = memoryCompatibility.compareMemoryCompatibility({
    ctm: side({ ...loadedCtmCapabilities, repository_scope: 99, attempt_schema: null }),
    memda: side(loadedMemdaCapabilities),
  });
  assert.equal(mixed.state, 'unknown');
  assert.deepEqual(mixed.ctm.missing, ['attempt_schema']);
  assert.deepEqual(mixed.ctm.mismatched, ['repository_scope']);
});

test('no report, an unknown container or a bad identity is unknown — never active, never a throw', () => {
  const loaded = {
    schema: 1,
    pid: 7,
    started_at: '2026-11-08T00:00:00.000Z',
    boot_sha: SHA_A,
    capabilities: {
      // This fixture is meant to be a fully-matching CTM report, so `attempt_schema` is DERIVED from the
      // loaded writer rather than pinned to a literal that can drift again.
      broker_policy: 2, attempt_schema: require('../lib/api/agent-memory').ATTEMPT_SCHEMA_VERSION,
      origin_schema: 1, repository_scope: 1, query_context_policy: 1,
    },
  };
  const none = memoryCompatibility.compareMemoryCompatibility({ ctm: loaded, memda: null });
  assert.equal(none.state, 'unknown');
  assert.deepEqual(none.memda.missing, ['capture_policy', 'recall_policy', 'usage_schema', 'context_state_policy', 'query_context_policy']);
  assert.deepEqual(none.memda.observed, {
    capture_policy: null, recall_policy: null, usage_schema: null, context_state_policy: null,
    query_context_policy: null,
  });
  for (const bad of [undefined, {}, { ...loaded, schema: 2 }, { ...loaded, schema: '1' }, { ...loaded, pid: 0 }, { ...loaded, pid: 1.5 }, 'nope']) {
    assert.equal(memoryCompatibility.compareMemoryCompatibility({ ctm: bad }).ctm.state, 'unknown',
      `malformed identity/container must be unknown: ${JSON.stringify(bad)}`);
  }
  // An over-long / control-character identity value is bounded to null instead of being forwarded.
  const normalized = memoryCompatibility.normalizeObservedReport({ ...loaded, boot_sha: 'x'.repeat(4096) }, 'ctm');
  assert.equal(normalized.boot_sha, null);
});

test('fleetSnapshot appends the compatibility verdict and keeps ctm/memda untouched', () => {
  const ctm = agentMemoryRuntime.snapshot();
  const observed = {
    schema: 1,
    pid: 5150,
    started_at: '2026-11-08T00:00:00.000Z',
    boot_sha: SHA_A,
    capabilities: { capture_policy: 1, recall_policy: 1, usage_schema: 1, context_state_policy: 1, query_context_policy: 1 },
  };
  const snapshot = agentMemoryRuntime.fleetSnapshot({
    running: true, pid: 5150, mcpMonitor: { code: { bootSha: SHA_A, memory: observed } },
  });
  assert.deepEqual(Object.keys(snapshot), ['ctm', 'memda', 'compatibility']);
  assert.equal(snapshot.ctm, ctm, 'the CTM half is still this process\'s own snapshot object');
  assert.deepEqual(snapshot.memda, observed, 'the observed half is still the normalized daemon report');
  // This fixture plays an OLD daemon that reports 1 for every capability, so the boxes disagree on the
  // four required values that differ (query_context_policy is required 1 and matches). The comparison is
  // the whole CLOSED declared key set — keys, required map, observed map and both fixed arrays — never a
  // subset of it — and the daemon was never restarted, probed or re-read to produce the verdict.
  assert.equal(snapshot.compatibility.state, 'incompatible');
  assert.deepEqual([...snapshot.compatibility.memda.keys],
    ['capture_policy', 'recall_policy', 'usage_schema', 'context_state_policy', 'query_context_policy']);
  assert.deepEqual(snapshot.compatibility.memda.required, {
    capture_policy: 3, recall_policy: 3, usage_schema: 2, context_state_policy: 2, query_context_policy: 1,
  });
  assert.deepEqual(snapshot.compatibility.memda.observed, {
    capture_policy: 1, recall_policy: 1, usage_schema: 1, context_state_policy: 1, query_context_policy: 1,
  });
  assert.deepEqual(snapshot.compatibility.memda.mismatched,
    ['capture_policy', 'recall_policy', 'usage_schema', 'context_state_policy']);
  assert.deepEqual(snapshot.compatibility.memda.missing, []);
  assert.ok(Object.isFrozen(snapshot.compatibility));

  // A daemon that reports nothing (an older build) is unknown — and the snapshot is still produced.
  const absent = agentMemoryRuntime.fleetSnapshot({ running: true, pid: 5150, mcpMonitor: { code: {} } });
  assert.equal(absent.memda, null);
  assert.equal(absent.compatibility.state, 'unknown');
  assert.equal(agentMemoryRuntime.fleetSnapshot(null).compatibility.state, 'unknown');
});
