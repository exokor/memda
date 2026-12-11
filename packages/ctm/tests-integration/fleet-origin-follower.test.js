'use strict';

// @test-inputs: ../lib/fleet-origin-follower.js ../lib/fleet-resolver.js ../lib/fleet-resolver-tick.js ../lib/fleet-resolver-effects.js ../lib/api/fleet.js ../lib/landing/config.js ../lib/landing/git.js

// the CTM
// origin follower, unit tier.
//
//   one tick per interval, the `sync --pull-only --json` argv, no overlapping ticks, and a
//          throwing/failed `runLand` logged with the timer still armed.
//   the no-op cases: a `dev-` instance tag, `follow: false`, no publish block at all, and a
//          checkout that is not on `main`.
//
// Clock-free and process-free: `setIntervalImpl`, `runLand`, `loadConfig` and `now` are all injected,
// and the cases that need a real checkout use a mkdtemp'd temp repo (nothing is written
// in-tree, no `process.env` mutation, no wall-clock sleep). The follower's own `git` children go
// through lib/landing/git.js's scrubbed env; the fixture's git calls are explicit argv arrays run
// with `sanitizedGitEnv()`.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const follower = require('../lib/fleet-origin-follower');
// the in-process trust pin for the scratch checkouts this file makes (see `before`).
const { trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');

const T0 = 1_700_000_000_000;

let tmpRoot = '';
let seq = 0;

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
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-follower-'));
  // the cases below drive the follower's REAL config loader (`loadConfig` is
  // left uninjected there), which reads the checkout's committed `.ctm.json` IN PROCESS — so the
  // scratch directories this file makes under `tmpRoot` have to be on this process's trust list.
  // `trustRepos` only pins a module-level reader (no `process.env` write, no in-tree write); the pin
  // is dropped in `after()` below.
  trustRepos(tmpRoot);
});

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  trustedRepos._reset();
});

/** A checkout on `main` with one commit — enough for `isOnMain`. */
function makeMainCheckout(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  git(['init'], dir);
  // `git init -b` is not on every git this host may carry; pin the branch by ref instead.
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], dir);
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'one\n');
  git(['add', 'tracked.txt'], dir);
  git(['commit', '-m', 'init'], dir);
  return dir;
}

/** A normalized-shaped publish block, as lib/landing/config.js would hand it over. */
function publishConfig(overrides) {
  return Object.assign({
    remote: 'origin',
    branch: 'main',
    auto: true,
    follow: true,
    followIntervalMs: 900000,
    maxRetrains: 3,
    configDir: tmpRoot,
  }, overrides || {});
}

/**
 * Arm one follower with an injected fake interval and a recording `runLand`. `overrides.runLand` /
 * `overrides.loadConfig` replace the behavior (and stay swappable through the returned `state`);
 * everything else falls back to the shared defaults.
 */
function armFollower(overrides = {}) {
  seq += 1;
  const repoRoot = overrides.repoRoot || makeMainCheckout(`follower-${seq}`);
  const calls = [];
  const lines = [];
  let tick = null;
  let intervalMs = null;
  let unrefCalled = false;
  const state = {
    impl: (args) => { calls.push(args); return Promise.resolve({ verdict: 'pulled', code: 0 }); },
    config: () => ({ target: 'main', publish: publishConfig() }),
  };
  if (typeof overrides.runLand === 'function') state.impl = overrides.runLand;
  if (typeof overrides.loadConfig === 'function') state.config = overrides.loadConfig;
  const handle = follower.start({
    repoRoot,
    dataDir: Object.prototype.hasOwnProperty.call(overrides, 'dataDir') ? overrides.dataDir : tmpRoot,
    port: Object.prototype.hasOwnProperty.call(overrides, 'port') ? overrides.port : 4321,
    env: overrides.env || {},
    loadConfig: () => state.config(),
    runLand: (args) => state.impl(args),
    resolverTick: overrides.resolverTick || null,
    setIntervalImpl: (fn, ms) => { tick = fn; intervalMs = ms; return { unref() { unrefCalled = true; } }; },
    now: overrides.now || (() => T0),
    log: (line) => lines.push(line),
  });
  return {
    handle,
    repoRoot,
    calls,
    lines,
    state,
    tickInfo: () => ({ tick, intervalMs, unrefCalled }),
  };
}

/** Let the async tick settle: the interval callback is `void tick()`, so drain a macrotask. */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('the follower arms ONE unref\'d interval at publish.followIntervalMs', () => {
  const armed = armFollower();
  const info = armed.tickInfo();
  assert.equal(armed.handle.started, true);
  assert.equal(armed.handle.reason, 'started');
  assert.equal(info.intervalMs, 900000, 'the default cadence (15 min)');
  assert.equal(typeof info.tick, 'function', 'exactly one timer, and this is its callback');
  assert.equal(info.unrefCalled, true, 'the process is never held open by the follower');
  armed.handle.stop();
});

test('publish.followIntervalMs wins over the default', () => {
  const armed = armFollower({ loadConfig: () => ({ target: 'main', publish: publishConfig({ followIntervalMs: 60000 }) }) });
  assert.equal(armed.tickInfo().intervalMs, 60000);
  assert.equal(armed.handle.intervalMs, 60000);
  armed.handle.stop();
});

test('the follower drives the repo\'s own land.js with `sync --pull-only --json`', () => {
  assert.deepEqual(follower.landArgv(), ['sync', '--pull-only', '--json']);
  assert.equal(
    follower.landScriptPath('/repos/tools'),
    path.join('/repos/tools', 'packages', 'ctm', 'bin', 'land.js'),
  );
});

test('one runLand per tick, bounded at 120 s, and the verdict is the log line', async () => {
  const armed = armFollower();
  await armed.tickInfo().tick();
  assert.equal(armed.calls.length, 1, 'one tick, one runLand');
  assert.equal(armed.calls[0].repoRoot, armed.repoRoot);
  assert.equal(armed.calls[0].timeoutMs, follower.LAND_TIMEOUT_MS);
  assert.match(armed.lines[0], /origin-follow: sync pulled$/);

  await armed.tickInfo().tick();
  assert.equal(armed.calls.length, 2, 'the next interval runs again');
  armed.handle.stop();
});

test('the land child is told which CTM it runs under, whatever the process env lacks', async () => {
  // A host whose launchd plist sets CTM_PORT but not CTM_DATA_DIR leaves a follower `pulled` tick
  // with no CTM_DATA_DIR, so land sync would refuse the restart ("no_env").
  const armed = armFollower({ env: { CTM_PORT: '9999', PATH: '/usr/bin' }, dataDir: '/data/ctm', port: 3456 });
  await armed.tickInfo().tick();
  const env = armed.calls[0].env;
  assert.equal(env.CTM_DATA_DIR, '/data/ctm', 'the server\'s data dir, not the process env');
  assert.equal(env.CTM_PORT, '3456', 'the server\'s port wins over a stale process value');
  assert.equal(env.PATH, '/usr/bin', 'the rest of the process env is inherited');
  armed.handle.stop();

  const bare = armFollower({ env: { CTM_PORT: '9999' }, dataDir: '', port: null });
  await bare.tickInfo().tick();
  assert.equal(bare.calls[0].env.CTM_DATA_DIR, undefined, 'nothing is invented when the server has no data dir');
  assert.equal(bare.calls[0].env.CTM_PORT, '9999');
  bare.handle.stop();
});

test('a tick that is still running is SKIPPED, never stacked', async () => {
  let runs = 0;
  let block = true;
  let release = null;
  const armed = armFollower({
    runLand: () => {
      runs += 1;
      if (!block) return Promise.resolve({ verdict: 'in_sync', code: 0 });
      return new Promise((resolve) => { release = resolve; });
    },
  });
  const first = armed.tickInfo().tick();
  await flush();
  assert.equal(runs, 1);

  const second = armed.tickInfo().tick();
  await flush();
  assert.equal(runs, 1, 'the slow tick is still in flight — no second runLand');
  assert.ok(armed.lines.some((line) => /skipped \(previous tick still running\)/.test(line)), 'and the skip is logged');

  block = false;
  release({ verdict: 'in_sync', code: 0 });
  await first;
  await second;
  await armed.tickInfo().tick();
  await flush();
  assert.equal(runs, 2, 'once the slow tick settles the follower runs again');
  armed.handle.stop();
});

test('a throwing or failing runLand is logged and the timer keeps its cadence', async () => {
  let impl = () => Promise.reject(new Error('boom'));
  const armed = armFollower({ runLand: (args) => impl(args) });
  await armed.tickInfo().tick();
  assert.equal(armed.lines.length, 1);
  assert.match(armed.lines[0], /origin-follow: sync unknown \(error: boom\)/);

  // A non-zero exit with no parsable payload is its own line, and never a throw either.
  impl = () => Promise.resolve({ verdict: '', code: 1, stderr: 'fatal: no such remote' });
  await armed.tickInfo().tick();
  assert.match(armed.lines[1], /origin-follow: sync unknown \(exit 1\)/);

  // Still armed: the next tick runs (and a good verdict is logged like any other).
  impl = () => { armed.calls.push('ok'); return Promise.resolve({ verdict: 'pulled', code: 0 }); };
  await armed.tickInfo().tick();
  assert.equal(armed.calls.length, 1);
  assert.match(armed.lines[2], /origin-follow: sync pulled$/);
  armed.handle.stop();
});

test('stop() disarms the follower — no further ticks', async () => {
  const armed = armFollower();
  const tick = armed.tickInfo().tick;
  await tick();
  assert.equal(armed.calls.length, 1);
  armed.handle.stop();
  await tick();
  await flush();
  assert.equal(armed.calls.length, 1, 'a stopped follower never runs land sync again');
});

test('verdictOf reads the payload and refuses to guess', () => {
  assert.equal(follower.verdictOf('{"contract":1,"verdict":"pulled"}\n'), 'pulled');
  assert.equal(follower.verdictOf(''), '');
  assert.equal(follower.verdictOf('land: fetching…'), '');
  assert.equal(follower.verdictOf('{"contract":1}'), '');
});

test('a dev- instance tag never arms the follower (and never even reads the config)', () => {
  let readConfig = 0;
  const handle = follower.start({
    repoRoot: '/repos/tools',
    env: { CTM_INSTANCE_TAG: 'dev-3458' },
    loadConfig: () => { readConfig += 1; return { target: 'main', publish: publishConfig() }; },
  });
  assert.equal(handle.started, false);
  assert.equal(handle.reason, 'dev_instance');
  assert.equal(readConfig, 0, 'a dev instance does not touch the repository at all');
  handle.stop();
});

// The follower runs `land sync`, which writes refs/landing and
// sync-state, so it is a landing writer too — a NON-writer instance role (the fixture server resolves
// `test`) must no-op before it reads anything. `fleet.js` resolves the role once and passes it in.
test('a non-writer instance role never arms the follower (and never even reads the config)', () => {
  for (const instanceRole of ['test', 'dev', 'unknown']) {
    let readConfig = 0;
    const handle = follower.start({
      repoRoot: '/repos/tools',
      env: {},
      instanceRole,
      loadConfig: () => { readConfig += 1; return { target: 'main', publish: publishConfig() }; },
    });
    assert.equal(handle.started, false, `${instanceRole} never arms`);
    assert.equal(handle.reason, 'not_landing_writer', `${instanceRole} names the writer gate`);
    assert.equal(readConfig, 0, `a ${instanceRole} instance does not touch the repository at all`);
    handle.stop();
  }
});

// The other half of the same contract: a WRITER role is not what this module refuses — the role is the
// caller's answer, resolved once per boot (`lib/api/fleet.js`'s `resolveInstanceRole({ configDir })`,
// which owns the fail-closed default). A caller that passes none keeps the earlier behaviour, so
// a module-level `start()` can never silently change what a sibling caller does.
test('b: a writer role (or no role at all) gets past the gate; only the role the caller passes is judged', () => {
  for (const instanceRole of ['primary', 'installed', undefined]) {
    const handle = follower.start({
      repoRoot: '/repos/tools',
      env: {},
      instanceRole,
      loadConfig: () => { throw new Error('not a repository'); },
    });
    assert.equal(handle.reason, 'config_unreadable', `${instanceRole} reached the config read`);
    handle.stop();
  }
});

test('lib/api/fleet.js hands the resolved instance role to the follower', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'fleet.js'), 'utf8');
  assert.ok(
    source.includes('originFollower.start({ repoRoot, dataDir, port, resolverTick, instanceRole: resolvedInstanceRole })'),
    'the follower is started WITH the instance role configure resolved',
  );
});

test('follow:false, no publish block, and an unreadable config are all no-ops', () => {
  const followOff = follower.start({
    repoRoot: '/repos/tools',
    env: {},
    loadConfig: () => ({ target: 'main', publish: publishConfig({ follow: false }) }),
  });
  assert.equal(followOff.started, false);
  assert.equal(followOff.reason, 'follow_disabled');

  const noPublish = follower.start({
    repoRoot: '/repos/tools',
    env: {},
    loadConfig: () => ({ target: 'main', publish: null }),
  });
  assert.equal(noPublish.started, false);
  assert.equal(noPublish.reason, 'not_configured');

  const unreadable = follower.start({
    repoRoot: '/definitely/not/a/repo',
    env: {},
    loadConfig: () => { throw new Error('not_a_repo'); },
  });
  assert.equal(unreadable.started, false);
  assert.equal(unreadable.reason, 'config_unreadable', 'a boot must not die over an optional timer');
});

test('a checkout that is not on main (or not a checkout) never arms the follower', () => {
  const offMain = makeMainCheckout('follower-feature');
  git(['checkout', '-b', 'feature/x'], offMain);
  const onFeature = follower.start({
    repoRoot: offMain,
    env: {},
    loadConfig: () => ({ target: 'main', publish: publishConfig() }),
  });
  assert.equal(onFeature.started, false);
  assert.equal(onFeature.reason, 'not_main');

  const plain = path.join(tmpRoot, 'follower-plain');
  fs.mkdirSync(plain, { recursive: true });
  const notARepo = follower.start({
    repoRoot: plain,
    env: {},
    loadConfig: () => ({ target: 'main', publish: publishConfig() }),
  });
  assert.equal(notARepo.started, false);
  assert.equal(notARepo.reason, 'not_main');
});

test('the real config loader is what decides — a main checkout without landing.publish is a no-op', () => {
  const bare = makeMainCheckout('follower-nopublish');
  const handle = follower.start({
    repoRoot: bare,
    dataDir: tmpRoot,
    env: {},
    setIntervalImpl: () => assert.fail('no timer may be armed'),
  });
  assert.equal(handle.started, false);
  assert.equal(handle.reason, 'not_configured', 'no .ctm.json#landing.publish ⇒ this box is not self-syncing');
});

test('the real config loader arms the follower when the target tree carries landing.publish', () => {
  const repo = makeMainCheckout('follower-publish');
  fs.writeFileSync(path.join(repo, '.ctm.json'), JSON.stringify({
    landing: { publish: { remote: 'origin', branch: 'main', followIntervalMs: 120000 } },
  }, null, 2));
  git(['add', '.ctm.json'], repo);
  git(['commit', '-m', 'publish policy'], repo);

  let intervalMs = null;
  const handle = follower.start({
    repoRoot: repo,
    dataDir: tmpRoot,
    env: {},
    setIntervalImpl: (_fn, ms) => { intervalMs = ms; return { unref() {} }; },
    log: () => {},
  });
  assert.equal(handle.started, true);
  assert.equal(handle.reason, 'started');
  assert.equal(intervalMs, 120000, 'the committed landing.publish.followIntervalMs is the cadence');
  handle.stop();
});

// ==================================================================================================
// lib/fleet-resolver.js — the resolver's decisions, start sequence, brief text and state file.
//
//   decide(): the whole rule table (resolve off; non-candidates; start; live same key;
//          handled key; live + new key → keep; finish; session closed → give_up; deadline → give_up).
//   briefFor(): the job id, both 12-char tips, the paths / gate log, the `land resolve`
//          line and the Never line; `git push` exactly once, on the Never line; no step 5 for a
//          gate_failed job.
//   start(): exact call order, the brief on the createSession argv, resolver.json
//          written `resolving` with the hook's branch field, and a throwing createSession →
//          `failed` + one notify + no throw.
//   writeState atomic + history ≤ 20; readState of a corrupt file = empty state + warning.
//   apply(): give_up notifies once and files the record in history; a `keep` writes nothing.
// ==================================================================================================

const fleetResolver = require('../lib/fleet-resolver');

const BASE40 = 'a'.repeat(40);
const TIP40 = 'b'.repeat(40);
const OTHER40 = 'c'.repeat(40);
const NOW_MS = 1_700_000_000_000;
// A stand-in for briefFor()'s output, used where only "the brief is the launcher's prompt operand"
// matters; the exact text is pinned by the tests.
const BRIEF = "You are this box's fleet-sync resolver. Job job-8d: local main aaaa and origin/main bbbb\n";

/** The normalized `config.publish` shape (lib/landing/config.js) the follower hands over. */
function resolvePublish(overrides = {}) {
  return Object.assign({ resolve: 'session', resolveAgent: 'claude', resolveMaxMinutes: 120 }, overrides);
}

/** A `kind:"sync"` job record — the fields says the resolver reads.*/
function syncJob(overrides = {}) {
  return Object.assign({
    id: 'job-abc',
    kind: 'sync',
    state: 'blocked',
    reason: null,
    base: BASE40,
    tip: TIP40,
    conflictPaths: ['packages/ctm/server.js'],
    gateLog: null,
  }, overrides);
}

/** A live `current` record for the (BASE40, TIP40) pair.*/
function liveRecord(overrides = {}) {
  return Object.assign({
    key: `${BASE40}..${TIP40}`,
    trigger: 'conflict',
    jobId: 'job-abc',
    conflictPaths: ['packages/ctm/server.js'],
    gateLog: null,
    base: BASE40,
    tip: TIP40,
    sessionId: 'sess-live',
    branch: fleetResolver.branchFor(TIP40),
    worktree: '/wt/sync-origin-bbbbbbbbbbbb',
    agent: 'claude',
    model: '',
    modelSource: '',
    state: 'resolving',
    startedAt: new Date(NOW_MS - 60000).toISOString(),
    deadlineAt: new Date(NOW_MS + 3600000).toISOString(),
    updatedAt: new Date(NOW_MS - 60000).toISOString(),
    reason: '',
  }, overrides);
}

function resolverDir(name) {
  seq += 1;
  const dir = path.join(tmpRoot, `${name}-${seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('decide() is off — publish null and publish.resolve:"off" both refuse (resolve_off)', () => {
  const job = syncJob();
  assert.deepEqual(fleetResolver.decide({ syncState: settled('conflict'), job, publish: null, now: NOW_MS }), {
    action: 'none', reason: 'resolve_off', record: null,
  });
  const off = fleetResolver.decide({ syncState: settled('conflict'), job, publish: resolvePublish({ resolve: 'off' }), now: NOW_MS });
  assert.equal(off.action, 'none');
  assert.equal(off.reason, 'resolve_off');
});

test('decide() has no candidate — the non-triggering verdicts and non-sync jobs are `none`', () => {
  const cases = [
    ['no sync state at all', { syncState: null, job: syncJob() }],
    ['no lastSync block', { syncState: {}, job: syncJob() }],
    ['a settled verdict (in_sync)', { syncState: settled('in_sync'), job: syncJob() }],
    ['a contended verdict (publish_contended)', { syncState: settled('publish_contended'), job: syncJob() }],
    ['a conflict with no job record', { syncState: settled('conflict'), job: null }],
    ['a non-sync job (kind train)', { syncState: settled('conflict'), job: syncJob({ kind: 'train' }) }],
    ['a job that is neither blocked nor failed', { syncState: settled('conflict'), job: syncJob({ state: 'queued' }) }],
    ['a job with no base', { syncState: settled('conflict'), job: syncJob({ base: null }) }],
    ['a job with no tip', { syncState: settled('gate_failed'), job: syncJob({ tip: null }) }],
  ];
  for (const [label, args] of cases) {
    const decision = fleetResolver.decide({ ...args, publish: resolvePublish(), now: NOW_MS });
    assert.equal(decision.action, 'none', `${label}: action`);
    assert.equal(decision.reason, 'no_candidate', `${label}: reason`);
  }
});

function settled(verdict, at = NOW_MS - 1000, jobId = 'job-abc') {
  return { lastSync: { verdict, at: new Date(at).toISOString(), jobId } };
}

test('decide() starts on a candidate — key, branch, trigger, agent and deadline', () => {
  const decision = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: null, history: [] },
    job: syncJob(),
    publish: resolvePublish({ resolveAgent: 'codex', resolveMaxMinutes: 30 }),
    now: NOW_MS,
  });
  assert.equal(decision.action, 'start');
  assert.equal(decision.reason, 'candidate');
  const r = decision.record;
  assert.equal(r.key, `${BASE40}..${TIP40}`, 'key = base..tip');
  assert.equal(r.branch, `sync/origin-${TIP40.slice(0, 12)}`, 'branch name');
  assert.equal(r.worktree, null, 'the worktree is only known once start() prepared it');
  assert.equal(r.trigger, 'conflict');
  assert.equal(r.jobId, 'job-abc');
  assert.deepEqual(r.conflictPaths, ['packages/ctm/server.js']);
  assert.equal(r.state, 'starting');
  assert.equal(r.agent, 'codex', 'resolveAgent wins');
  assert.equal(r.startedAt, new Date(NOW_MS).toISOString());
  assert.equal(r.deadlineAt, new Date(NOW_MS + 30 * 60000).toISOString(), 'resolveMaxMinutes deadline');
  assert.equal(r.sessionId, null);

  // Defaults: a publish block that names neither agent nor deadline.
  const bare = fleetResolver.decide({ syncState: settled('gate_failed'), job: syncJob({ state: 'failed' }), publish: { resolve: 'session' }, now: NOW_MS });
  assert.equal(bare.action, 'start', 'a missing resolve value is "session"');
  assert.equal(bare.record.agent, 'claude');
  assert.equal(bare.record.trigger, 'gate_failed');
  assert.equal(bare.record.deadlineAt, new Date(NOW_MS + 120 * 60000).toISOString(), 'missing max is 120 minutes');
});

test('decide() leaves a live record alone for the same key, and never restarts an ended key', () => {
  const record = liveRecord();
  const alive = () => true;
  const same = fleetResolver.decide({
    syncState: settled('conflict'), resolverState: { contract: 1, current: record, history: [] },
    job: syncJob(), publish: resolvePublish(), now: NOW_MS, sessionAlive: alive,
  });
  assert.equal(same.action, 'none');
  assert.equal(same.reason, 'resolving');

  const saw = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: null, history: [{ ...record, state: 'gave_up' }] },
    job: syncJob(), publish: resolvePublish(), now: NOW_MS, sessionAlive: alive,
  });
  assert.equal(saw.action, 'none');
  assert.equal(saw.reason, 'already_handled', 'a gave_up key never restarts itself');

  const done = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: { ...record, state: 'done' }, history: [] },
    job: syncJob(), publish: resolvePublish(), now: NOW_MS, sessionAlive: alive,
  });
  assert.equal(done.reason, 'already_handled', 'an ended current record is still "handled"');
  assert.equal(done.action, 'none');
});

test('decide() finishes a live record when a settled verdict is newer than startedAt', () => {
  const record = liveRecord();
  const finished = fleetResolver.decide({
    syncState: { lastSync: { verdict: 'published', at: new Date(NOW_MS).toISOString(), jobId: 'job-abc' } },
    resolverState: { contract: 1, current: record, history: [] },
    job: syncJob(), publish: resolvePublish(), now: NOW_MS, sessionAlive: () => true,
  });
  assert.equal(finished.action, 'finish');
  assert.equal(finished.record.state, 'done');
  assert.equal(finished.record.key, record.key, 'the same record, ended');

  // The same settled verdict, recorded BEFORE the resolver started, is not a finish.
  const stale = fleetResolver.decide({
    syncState: { lastSync: { verdict: 'in_sync', at: record.startedAt, jobId: null } },
    resolverState: { contract: 1, current: record, history: [] },
    job: null, publish: resolvePublish(), now: NOW_MS, sessionAlive: () => true,
  });
  assert.equal(stale.action, 'none');
  assert.equal(stale.reason, 'resolving');
});

test('decide() gives up when the session is closed, and when the deadline passed', () => {
  const closed = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: liveRecord(), history: [] },
    job: syncJob(), publish: resolvePublish(), now: NOW_MS, sessionAlive: () => false,
  });
  assert.equal(closed.action, 'give_up');
  assert.equal(closed.reason, 'session_closed');
  assert.equal(closed.record.state, 'gave_up');

  const expired = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: liveRecord({ deadlineAt: new Date(NOW_MS).toISOString() }), history: [] },
    job: syncJob(), publish: resolvePublish(), now: NOW_MS, sessionAlive: () => true,
  });
  assert.equal(expired.action, 'give_up');
  assert.equal(expired.reason, 'deadline');
  assert.equal(expired.record.state, 'gave_up');
});

test('decide() KEEPS a live record when origin moved to a new key — no nudge is queued', () => {
  const record = liveRecord();
  const moved = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: record, history: [] },
    job: syncJob({ base: OTHER40 }),
    publish: resolvePublish(),
    now: NOW_MS,
    sessionAlive: () => true,
  });
  assert.equal(moved.action, 'keep', 'the rev-3 nudge action is gone');
  assert.equal(moved.reason, 'origin_moved');
  assert.deepEqual(moved.record, record, 'the live record is handed back unchanged');
  assert.equal(moved.key, undefined, 'nothing is remembered on the record any more');
});

test('decide() is pure — the same inputs give the same answer twice', () => {
  const args = {
    syncState: settled('conflict'), resolverState: { contract: 1, current: null, history: [] },
    job: syncJob(), publish: resolvePublish(), now: NOW_MS,
  };
  assert.deepEqual(fleetResolver.decide(args), fleetResolver.decide(args));
});

test('briefFor() names the job, both tips, the paths, the land resolve line and the Never line', () => {
  const text = fleetResolver.briefFor(liveRecord({ jobId: 'job-xyz' }));
  assert.match(text, /Job job-xyz/);
  assert.ok(text.includes(BASE40.slice(0, 12)), 'local main 12-char tip');
  assert.ok(text.includes(TIP40.slice(0, 12)), 'origin 12-char tip');
  assert.ok(text.includes('packages/ctm/server.js'), 'the conflict paths');
  assert.ok(text.includes(`node packages/ctm/bin/land.js resolve job-xyz --worktree "$PWD" --wait --json`));
  assert.ok(text.includes('node packages/ctm/bin/land.js sync --wait --json'));
  assert.ok(text.includes('5. After it is published'), 'a conflict job verifies what landed');
  assert.match(text, /^Never: /m);
  assert.match(text, /Report each verdict in one line\./);
});

test('briefFor() names `git push` exactly once, and only on the Never line', () => {
  for (const record of [liveRecord(), liveRecord({ trigger: 'gate_failed', gateLog: '/tmp/gate.log' })]) {
    const lines = fleetResolver.briefFor(record).split('\n');
    const hits = lines.filter((line) => line.includes('git push'));
    assert.equal(hits.length, 1, 'exactly one line names git push');
    assert.match(hits[0], /^Never: /);
  }
});

test('briefFor() of a gate_failed job shows the gate log and drops step 5', () => {
  const text = fleetResolver.briefFor(liveRecord({ trigger: 'gate_failed', gateLog: '/landing/logs/train-7.log' }));
  assert.ok(text.includes('merge is clean but the gate failed; log: /landing/logs/train-7.log'));
  assert.ok(!text.includes('conflict in:'));
  assert.ok(!text.includes('5. After it is published'), 'no verify step when the merge was clean');
  assert.ok(text.includes('1. In this worktree run `git merge --no-ff ' + TIP40 + '`'));
});

test('start() runs prepareWorkspace → resolvePick → createSession with the brief on argv', async () => {
  const dir = resolverDir('resolver-start');
  const calls = [];
  const deps = {
    prepareWorkspace: async (args) => { calls.push(['prepareWorkspace', args]); return { cwd: '/wt/sync-origin-bbbbbbbbbbbb', branch: fleetResolver.branchFor(TIP40) }; },
    resolvePick: async (args) => { calls.push(['resolvePick', args]); return { model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] }; },
    createSession: async (args) => { calls.push(['createSession', args]); return { sessionId: 'sess-new' }; },
    notify: async (n) => { calls.push(['notify', n]); },
  };
  const { record } = fleetResolver.decide({
    syncState: settled('conflict'), resolverState: { contract: 1, current: null, history: [] },
    job: syncJob({ id: 'job-1' }), publish: resolvePublish(), now: NOW_MS,
  });

  const out = await fleetResolver.start({ record, repoRoot: '/repos/tools', commonDir: dir, deps });

  assert.deepEqual(calls.map((c) => c[0]), ['prepareWorkspace', 'resolvePick', 'createSession'], 'exact order — no prompt-queue call');
  // The spawn door (lib/oneoff/spawn.js) also hands every workspace effect the work item `key` and
  // the `attempt` ordinal, for effects that derive their own worktree/branch names (the self-restart debugger's
  // `fix-self-restart-<hash16>-a<n>`). The resolver's own prepareWorkspace names its workspace from
  // worktreeName/branchName and ignores both, so `key` is this job's `<base>..<tip>` and `attempt`
  // arrives undefined (the resolver passes no ordinal; the door forwards `source.attempt` verbatim).
  assert.deepEqual(calls[0][1], {
    repoRoot: '/repos/tools',
    baseRef: BASE40,
    worktreeName: 'sync-origin-bbbbbbbbbbbb',
    branchName: fleetResolver.branchFor(TIP40),
    key: `${BASE40}..${TIP40}`,
    attempt: undefined,
  });
  assert.deepEqual(calls[1][1], { agent: 'claude' });
  assert.equal(calls[2][1].cwd, '/wt/sync-origin-bbbbbbbbbbbb');
  assert.equal(calls[2][1].title, 'fleet-sync: resolve bbbbbbbbbbbb');
  assert.equal(calls[2][1].model, 'claude-opus-5-5');
  assert.deepEqual(calls[2][1].argv, ['--model', 'claude-opus-5-5'], 'the queue-policy pick rides argv');
  assert.equal(calls[2][1].prompt, fleetResolver.briefFor(out), 'the brief is the launch prompt');
  assert.match(calls[2][1].prompt, /Policy \(read before acting\):/, 'injected launch prompt carries the resolver policy');
  assert.match(calls[2][1].prompt, /design-doc/, 'injected prompt names the design-doc skill');
  assert.match(calls[2][1].prompt, /memda_delegate_implementation/, 'injected prompt names the delegate tool');
  assert.match(calls[2][1].prompt, /You are the LEAD/, 'injected prompt states lead ownership');
  assert.match(calls[2][1].prompt, /final aggregate gate/, 'lead owns the final aggregate gate');
  assert.ok(
    calls[2][1].prompt.indexOf('Policy (read before acting):') < calls[2][1].prompt.indexOf('1. In this worktree'),
    'policy precedes step 1 in the injected prompt',
  );
  assert.match(calls[2][1].prompt, /^You are this box's fleet-sync resolver\. Job job-1:/);

  assert.equal(out.state, 'resolving');
  assert.equal(out.sessionId, 'sess-new');
  assert.equal(out.modelSource, 'queue_policy');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'));
  assert.equal(onDisk.contract, 1);
  assert.equal(onDisk.current.state, 'resolving', 'the state file says resolving');
  assert.equal(onDisk.current.branch, `sync/origin-${TIP40.slice(0, 12)}`, 'the pre-commit hook reads this field');
  assert.deepEqual(onDisk.history, []);
});

test('start() tolerates a pick with no argv (the prompt is then the only argument)', async () => {
  const dir = resolverDir('resolver-start-noargv');
  const calls = [];
  const deps = {
    prepareWorkspace: async () => ({ cwd: '/wt/x', branch: 'sync/origin-bbbbbbbbbbbb' }),
    resolvePick: async () => ({ model: '', source: 'agent_default' }),
    createSession: async (args) => { calls.push(args); return { sessionId: 'sess-new' }; },
  };
  const { record } = fleetResolver.decide({
    syncState: settled('conflict'), resolverState: { contract: 1, current: null, history: [] },
    job: syncJob({ id: 'job-3' }), publish: resolvePublish({ resolveAgent: 'codex' }), now: NOW_MS,
  });

  await fleetResolver.start({ record, repoRoot: '/repos/tools', commonDir: dir, deps });
  assert.deepEqual(calls[0].argv, []);
});

test('a throwing createSession ends the record `failed` with ONE notify and no throw', async () => {
  const dir = resolverDir('resolver-start-fail');
  const notifies = [];
  const creates = [];
  const deps = {
    prepareWorkspace: async () => ({ cwd: '/wt/x', branch: 'sync/origin-bbbbbbbbbbbb' }),
    resolvePick: async () => ({ model: '', source: 'vendor', argv: [] }),
    createSession: async (args) => { creates.push(args); const err = new Error('no slots available'); err.code = 'no_slot'; throw err; },
    notify: async (n) => { notifies.push(n); },
  };
  const { record } = fleetResolver.decide({
    syncState: settled('gate_failed'), resolverState: { contract: 1, current: null, history: [] },
    job: syncJob({ id: 'job-2', state: 'failed' }), publish: resolvePublish(), now: NOW_MS,
  });

  const out = await fleetResolver.start({ record, repoRoot: '/repos/tools', commonDir: dir, deps });

  assert.equal(out.state, 'failed');
  assert.equal(out.reason, 'no_slot', 'the error code is the reason');
  assert.equal(notifies.length, 1, 'notified exactly once');
  assert.equal(creates.length, 1, 'the create was attempted once — the failure is the create, not a later prompt');
  assert.equal(creates[0].prompt, fleetResolver.briefFor(record), 'the brief went in with the create call');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'));
  assert.equal(onDisk.current.state, 'failed');
  assert.equal(onDisk.current.reason, 'no_slot');
});

test('writeState is atomic (tmp + rename, no tmp left) and trims history to 20', async () => {
  const dir = resolverDir('resolver-write');
  const history = Array.from({ length: 25 }, (_, i) => ({ key: `k${i}`, state: 'gave_up' }));
  await fleetResolver.writeState(dir, { contract: 1, current: null, history });

  const entries = fs.readdirSync(path.join(dir, 'landing'));
  assert.deepEqual(entries, ['resolver.json'], 'the tmp file was renamed into place, never left behind');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'));
  assert.equal(onDisk.history.length, 20, 'at most 20 history rows');
  assert.equal(onDisk.history[0].key, 'k0', 'newest first, oldest dropped');
  assert.equal(onDisk.contract, 1);
});

test('readState tolerates a missing file, and reports a corrupt one as a warning', async () => {
  const missing = resolverDir('resolver-missing');
  assert.deepEqual(await fleetResolver.readState(missing), { contract: 1, current: null, history: [] }, 'missing file: empty state, no warning');

  const corrupt = resolverDir('resolver-corrupt');
  fs.mkdirSync(path.join(corrupt, 'landing'), { recursive: true });
  fs.writeFileSync(path.join(corrupt, 'landing', 'resolver.json'), '{ "contract": 1, "current": ');
  const state = await fleetResolver.readState(corrupt);
  assert.equal(state.contract, 1);
  assert.equal(state.current, null);
  assert.deepEqual(state.history, []);
  assert.match(state.warning, /corrupt/, 'the torn file is reported, never thrown');

  const notAnObject = resolverDir('resolver-notobject');
  fs.mkdirSync(path.join(notAnObject, 'landing'), { recursive: true });
  fs.writeFileSync(path.join(notAnObject, 'landing', 'resolver.json'), '[1,2,3]');
  assert.match((await fleetResolver.readState(notAnObject)).warning, /corrupt/);
});

test('apply() files a give_up in history and notifies the box once', async () => {
  const dir = resolverDir('resolver-giveup');
  const record = liveRecord({ conflictPaths: ['packages/ctm/server.js', 'packages/agent/lib/brain.js'] });
  await fleetResolver.writeState(dir, { contract: 1, current: record, history: [] });
  const notifies = [];

  const ended = await fleetResolver.apply({
    decision: { action: 'give_up', reason: 'deadline', record },
    repoRoot: '/repos/tools',
    commonDir: dir,
    deps: { notify: async (n) => { notifies.push(n); } },
  });

  assert.equal(ended.state, 'gave_up');
  assert.equal(notifies.length, 1, 'one notification per give-up');
  assert.equal(notifies[0].title, 'fleet sync needs you');
  assert.equal(notifies[0].sessionId, 'sess-live');
  assert.ok(notifies[0].body.includes('conflict in packages/ctm/server.js, packages/agent/lib/brain.js'));
  assert.ok(notifies[0].body.includes(TIP40.slice(0, 12)));
  assert.ok(notifies[0].body.includes('deadline'));

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'));
  assert.equal(onDisk.current, null, 'the slot is free again');
  assert.equal(onDisk.history[0].state, 'gave_up');
  assert.equal(onDisk.history[0].key, record.key);
});

test('apply() of a `keep` writes nothing — the live record is left byte-identical', async () => {
  const dir = resolverDir('resolver-keep');
  const record = liveRecord();
  await fleetResolver.writeState(dir, { contract: 1, current: record, history: [] });
  const before = fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8');

  const out = await fleetResolver.apply({
    decision: { action: 'keep', reason: 'origin_moved', record },
    commonDir: dir,
    deps: { notify: () => assert.fail('a keep never notifies') },
  });

  assert.equal(out, null);
  assert.equal(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'), before, 'no prompt, no state write');
});

test('a live record whose origin moved still gives up on the deadline (the existing path)', async () => {
  const dir = resolverDir('resolver-keep-deadline');
  const record = liveRecord({ deadlineAt: new Date(NOW_MS).toISOString() });
  await fleetResolver.writeState(dir, { contract: 1, current: record, history: [] });
  const notifies = [];

  const decision = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: record, history: [] },
    job: syncJob({ base: OTHER40 }),
    publish: resolvePublish(),
    now: NOW_MS,
    sessionAlive: () => true,
  });
  assert.equal(decision.action, 'give_up', 'the deadline still wins over origin_moved');
  assert.equal(decision.reason, 'deadline');

  const ended = await fleetResolver.apply({ decision, repoRoot: '/repos/tools', commonDir: dir, deps: { notify: async (n) => { notifies.push(n); } } });
  assert.equal(ended.state, 'gave_up');
  assert.equal(notifies.length, 1);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'));
  assert.equal(onDisk.current, null);
  assert.equal(onDisk.history[0].reason, 'deadline');
});

// ==================================================================================================
//  the claim — a record whose `owner` is `session:<id>` was written by the USER's own
// `/fleet-sync` session (`land resolve <job> --claim`), so `decide()` must never start a resolver for
// it and must never end it on session liveness.
//
//   decide() → `keep`/`claimed` for a claimed live record, and apply() writes nothing.
//   a claim past its deadline reaches the existing give-up path.
// ==================================================================================================

/** A live record claimed by a user session — `owner` is the only thing that makes it a claim. */
function claimedRecord(overrides = {}) {
  return liveRecord(Object.assign({
    owner: 'session:sess-user',
    sessionId: null,
    state: 'resolving',
    claimedAt: new Date(NOW_MS - 60000).toISOString(),
  }, overrides));
}

test('decide() keeps a claimed key with reason `claimed`, and apply() starts nothing', async () => {
  const claim = claimedRecord();
  const decision = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: claim, history: [] },
    job: syncJob(),
    publish: resolvePublish(),
    now: NOW_MS,
    // The claiming session is NOT in CTM's map here: a claim is never ended by session liveness
    // (its `sessionId` is null — the claim belongs to a shell/other-provider session).
    sessionAlive: () => false,
  });
  assert.equal(decision.action, 'keep', 'the existing no-op action — decide() starts nothing');
  assert.equal(decision.reason, 'claimed');
  assert.deepEqual(decision.record, claim, 'the claim is handed back unchanged');

  // apply(): no state write, no effect call — a claimed key can never spawn a second resolver.
  const dir = resolverDir('resolver-claimed');
  await fleetResolver.writeState(dir, { contract: 1, current: claim, history: [] });
  const before = fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8');
  const out = await fleetResolver.apply({
    decision,
    repoRoot: '/repos/tools',
    commonDir: dir,
    deps: {
      notify: () => assert.fail('a claim never notifies'),
      createSession: () => assert.fail('a claimed key never starts a session'),
      prepareWorkspace: () => assert.fail('a claimed key never prepares a worktree'),
    },
  });
  assert.equal(out, null);
  assert.equal(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'), before, 'no prompt, no state write');
});

test('an `owner` that is not a `session:` claim leaves the existing rules in charge', () => {
  // A CTM-started record carries no owner at all…
  const plain = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: liveRecord({ sessionId: 'sess-ctm' }), history: [] },
    job: syncJob(), publish: resolvePublish(), now: NOW_MS, sessionAlive: () => true,
  });
  assert.equal(plain.action, 'none');
  assert.equal(plain.reason, 'resolving');

  // …and a record owned by anything else is not a claim either.
  const other = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: liveRecord({ owner: 'ctm:follower', sessionId: 'sess-ctm' }), history: [] },
    job: syncJob(), publish: resolvePublish(), now: NOW_MS, sessionAlive: () => false,
  });
  assert.equal(other.action, 'give_up', 'a non-claim record keeps the session_closed rule');
  assert.equal(other.reason, 'session_closed');
});

test('a claim past its deadline takes the existing give-up path', async () => {
  const dir = resolverDir('resolver-claim-deadline');
  const stale = claimedRecord({
    claimedAt: new Date(NOW_MS - 120 * 60000).toISOString(),
    startedAt: new Date(NOW_MS - 120 * 60000).toISOString(),
    deadlineAt: new Date(NOW_MS).toISOString(),
  });
  await fleetResolver.writeState(dir, { contract: 1, current: stale, history: [] });
  const notifies = [];

  const decision = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: stale, history: [] },
    job: syncJob(),
    publish: resolvePublish(),
    now: NOW_MS,
    sessionAlive: () => false,
  });
  assert.equal(decision.action, 'give_up', 'no new timer — the claim rides the existing deadline');
  assert.equal(decision.reason, 'deadline');
  assert.equal(decision.record.state, 'gave_up');

  const ended = await fleetResolver.apply({ decision, repoRoot: '/repos/tools', commonDir: dir, deps: { notify: async (n) => { notifies.push(n); } } });
  assert.equal(ended.state, 'gave_up');
  assert.equal(notifies.length, 1, 'the box is told once');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'));
  assert.equal(onDisk.current, null, 'the slot is free again');
  assert.equal(onDisk.history[0].key, stale.key);
  assert.equal(onDisk.history[0].reason, 'deadline');
});

test('a claimed key that already ended never restarts itself', () => {
  const claim = claimedRecord();
  const saw = fleetResolver.decide({
    syncState: settled('conflict'),
    resolverState: { contract: 1, current: null, history: [{ ...claim, state: 'gave_up' }] },
    job: syncJob(), publish: resolvePublish(), now: NOW_MS, sessionAlive: () => false,
  });
  assert.equal(saw.action, 'none');
  assert.equal(saw.reason, 'already_handled', 'still holds for a claimed key');
});

test('apply() does nothing for `none`', async () => {
  const dir = resolverDir('resolver-none');
  const out = await fleetResolver.apply({ decision: { action: 'none', reason: 'resolving', record: null }, commonDir: dir, deps: {} });
  assert.equal(out, null);
  assert.ok(!fs.existsSync(path.join(dir, 'landing', 'resolver.json')), 'a none never writes state');
});

// ==================================================================================================
//  the follower runs a FULL `land sync` when `publish.resolve === 'session'` and
// drives the resolver; lib/fleet-resolver-tick.js turns a tick verdict into a `start`/`give_up`; and
// lib/fleet-resolver-effects.js is the thin adapter over the server functions best-of already uses.
//
//   resolve:"session" → `sync --json` + the gate-derived timeout; off/undefined → the
//          unchanged `sync --pull-only --json` + 120 s.
//   a busy resolver skips the land child but still gets `after()`; a throwing `after()` is
//          logged and never kills the timer.
//   the tick: blocked sync → ONE start (order + title); a second pass dedupes; past the
//          deadline → one notify + a history row.
//   the effects: the prepared-create payload (brief on argv), the branch rename,
//          and the pick fallback → argv.
// ==================================================================================================

const resolverTick = require('../lib/fleet-resolver-tick');
const resolverEffects = require('../lib/fleet-resolver-effects');

/** Write a JSON state file, mkdir -p the parent (temp dirs only — never in-tree). */
function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/** A temp `<common>` shaped like the landing dir (`landing/jobs/`), with no repo behind it. */
function tempCommonDir(name) {
  seq += 1;
  const dir = path.join(tmpRoot, `${name}-${seq}`);
  fs.mkdirSync(path.join(dir, 'landing', 'jobs'), { recursive: true });
  return dir;
}

/** Recording resolver deps (the lib/fleet-resolver.js effect contract), all async. */
function recordingDeps(overrides = {}) {
  const calls = [];
  const deps = {
    prepareWorkspace: async (args) => { calls.push(['prepareWorkspace', args]); return { cwd: '/wt/sync-origin-bbbbbbbbbbbb', branch: fleetResolver.branchFor(TIP40) }; },
    resolvePick: async (args) => { calls.push(['resolvePick', args]); return { model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] }; },
    createSession: async (args) => { calls.push(['createSession', args]); return { sessionId: 'sess-new' }; },
    notify: async (n) => { calls.push(['notify', n]); },
    sessionAlive: () => true,
  };
  Object.assign(deps, overrides);
  return { deps, calls };
}

test('resolve:"session" runs a full `sync --json` under the gate-derived timeout', async () => {
  assert.deepEqual(follower.landArgv({ pullOnly: false }), ['sync', '--json'], 'the full form has no --pull-only');
  assert.deepEqual(follower.landArgv({ pullOnly: true }), ['sync', '--pull-only', '--json']);
  assert.deepEqual(follower.landArgv(), ['sync', '--pull-only', '--json'], 'the default is unchanged');

  const armed = armFollower({
    loadConfig: () => ({ target: 'main', gates: [{ name: 'g', run: 'true', timeoutSeconds: 100 }], publish: publishConfig({ resolve: 'session' }) }),
  });
  await armed.tickInfo().tick();
  assert.equal(armed.calls.length, 1);
  assert.equal(armed.calls[0].pullOnly, false, 'the follower merges + pushes a clean divergence itself');
  assert.equal(armed.calls[0].timeoutMs, 700000, 'gates[0].timeoutSeconds * 1000 + 600000');
  armed.handle.stop();

  // No gates block at all: the 3 h default gate budget + 10 min slack.
  const bare = armFollower({ loadConfig: () => ({ target: 'main', publish: publishConfig({ resolve: 'session' }) }) });
  await bare.tickInfo().tick();
  assert.equal(bare.calls[0].timeoutMs, 10800 * 1000 + 600000, 'the default gate budget when gates[] is empty');
  assert.equal(bare.calls[0].pullOnly, false);
  bare.handle.stop();
});

test('resolve:"off" (and a missing resolve) keeps `--pull-only` at 120 s', async () => {
  for (const publish of [publishConfig({ resolve: 'off' }), publishConfig()]) {
    const armed = armFollower({ loadConfig: () => ({ target: 'main', gates: [{ name: 'g', run: 'true', timeoutSeconds: 100 }], publish }) });
    await armed.tickInfo().tick();
    assert.equal(armed.calls.length, 1);
    assert.equal(armed.calls[0].pullOnly, true, 'rev-2 behaviour: never merges, never pushes');
    assert.equal(armed.calls[0].timeoutMs, follower.LAND_TIMEOUT_MS);
    armed.handle.stop();
  }
});

test('a busy resolver skips the land child but still gets its after() pass', async () => {
  let busyCalls = 0;
  let afterCalls = 0;
  const armed = armFollower({
    loadConfig: () => ({ target: 'main', publish: publishConfig({ resolve: 'session' }) }),
    resolverTick: { busy: async () => { busyCalls += 1; return true; }, after: async () => { afterCalls += 1; } },
  });
  await armed.tickInfo().tick();
  await flush();
  assert.equal(busyCalls, 1);
  assert.equal(armed.calls.length, 0, 'no land child while a resolver holds the slot');
  assert.equal(afterCalls, 1, 'the resolver still advances');
  assert.ok(armed.lines.some((line) => /skipped land sync \(resolver active\)/.test(line)), 'and says so');
  armed.handle.stop();

  // Not busy: the ordinary path runs land AND then the resolver hooks.
  const free = armFollower({
    loadConfig: () => ({ target: 'main', publish: publishConfig({ resolve: 'session' }) }),
    resolverTick: { busy: async () => false, after: async () => { afterCalls += 1; } },
  });
  await free.tickInfo().tick();
  await flush();
  assert.equal(free.calls.length, 1);
  assert.equal(afterCalls, 2);
  free.handle.stop();
});

test('a throwing after() is logged and the timer keeps its cadence', async () => {
  let impl = () => Promise.reject(new Error('resolver boom'));
  const armed = armFollower({
    loadConfig: () => ({ target: 'main', publish: publishConfig({ resolve: 'session' }) }),
    resolverTick: { busy: async () => false, after: async () => impl() },
  });
  await armed.tickInfo().tick();
  await flush();
  assert.match(armed.lines[0], /origin-follow: sync pulled$/, 'the land verdict is still logged first');
  assert.match(armed.lines[1], /origin-follow: sync unknown \(error: resolver boom\)/, 'the resolver throw is reported');

  impl = () => Promise.resolve();
  await armed.tickInfo().tick();
  await flush();
  assert.equal(armed.calls.length, 2, 'the next tick runs land sync again');
  armed.handle.stop();
});

test('the resolver tick starts ONE session for a blocked sync, then dedupes, then gives up', async () => {
  const dir = tempCommonDir('resolver-tick');
  writeJsonFile(path.join(dir, 'landing', 'sync-state.json'), {
    contract: 1,
    lastSync: { verdict: 'conflict', at: new Date(NOW_MS - 1000).toISOString(), jobId: 'job-tick' },
  });
  writeJsonFile(path.join(dir, 'landing', 'jobs', 'job-tick.json'), syncJob({ id: 'job-tick' }));
  let clock = NOW_MS;
  const { deps, calls } = recordingDeps();
  const lines = [];
  const tick = resolverTick.createResolverTick({
    repoRoot: '/repos/tools',
    publish: resolvePublish(),
    deps,
    now: () => clock,
    log: (line) => lines.push(line),
    runGit: async () => dir,
  });

  assert.equal(await tick.busy(), false, 'no resolver.json yet → not busy');
  await tick.after();
  assert.deepEqual(calls.map((c) => c[0]), ['prepareWorkspace', 'resolvePick', 'createSession'], 'one start, in order');
  assert.equal(calls[2][1].title, `fleet-sync: resolve ${TIP40.slice(0, 12)}`, 'title');
  assert.deepEqual(calls[2][1].argv, ['--model', 'claude-opus-5-5'], 'the queue-policy pick rides the create argv');
  assert.match(calls[2][1].prompt, /^You are this box's fleet-sync resolver\. Job job-tick:/, 'the brief is the launch prompt');
  assert.match(calls[2][1].prompt, /Policy \(read before acting\):/, 'the follower tick delivers the repair policy');
  assert.match(calls[2][1].prompt, /Report each verdict in one line\.\n$/);
  assert.match(lines[0], /origin-follow: resolver start \(candidate\)$/);

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'));
  assert.equal(onDisk.current.state, 'resolving');
  assert.equal(onDisk.current.sessionId, 'sess-new');
  assert.equal(await tick.busy(), true, 'a live record with a live session is busy');

  await tick.after();
  assert.equal(calls.length, 3, 'the same key never starts a second session (dedupe)');
  assert.equal(lines.length, 1, 'and logs nothing new');

  // Past the deadline: one give-up ping, and the record files into history.
  clock = NOW_MS + 121 * 60 * 1000;
  await tick.after();
  const notifies = calls.filter((c) => c[0] === 'notify');
  assert.equal(notifies.length, 1, 'exactly one give-up notification');
  assert.match(notifies[0][1].body, /conflict in packages\/ctm\/server\.js/);
  assert.match(lines[1], /origin-follow: resolver give_up \(deadline\)$/);
  const ended = JSON.parse(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'));
  assert.equal(ended.current, null);
  assert.equal(ended.history[0].state, 'gave_up');
  assert.equal(ended.history[0].reason, 'deadline');
  assert.equal(await tick.busy(), false, 'a gave_up record is not busy');
});

test('the resolver tick no-ops with no sync-state file, and skips a non-candidate verdict', async () => {
  const empty = tempCommonDir('resolver-tick-empty');
  const { deps, calls } = recordingDeps();
  const noState = resolverTick.createResolverTick({ repoRoot: '/repos/tools', publish: resolvePublish(), deps, now: () => NOW_MS, log: () => {}, runGit: async () => empty });
  await noState.after();
  assert.equal(calls.length, 0, 'nothing has synced yet → nothing to decide');

  const settledDir = tempCommonDir('resolver-tick-settled');
  writeJsonFile(path.join(settledDir, 'landing', 'sync-state.json'), { contract: 1, lastSync: { verdict: 'in_sync', at: new Date(NOW_MS).toISOString(), jobId: null } });
  const settledTick = resolverTick.createResolverTick({ repoRoot: '/repos/tools', publish: resolvePublish(), deps, now: () => NOW_MS, log: () => {}, runGit: async () => settledDir });
  await settledTick.after();
  assert.equal(calls.length, 0, 'in_sync is not a resolver candidate');
});

test('createSession sends the prepared-create payload, then asserts the session exists', async () => {
  const created = [];
  const effects = resolverEffects.createResolverEffects({
    randomUUID: () => 'sess-uuid-1',
    handleCreatePrepared: async (ws, msg) => { created.push([ws, msg]); },
    getSession: (id) => (id === 'sess-uuid-1' ? { id } : null),
  });
  const out = await effects.createSession({
    cwd: '/wt/sync-origin-bbbbbbbbbbbb',
    agent: 'claude',
    model: 'claude-opus-5-5',
    title: 'fleet-sync: resolve bbbbbbbbbbbb',
    argv: ['--model', 'claude-opus-5-5'],
    prompt: BRIEF,
  });
  assert.deepEqual(out, { sessionId: 'sess-uuid-1' });
  assert.equal(created.length, 1);
  assert.equal(created[0][0], null, 'the same `handleCreatePrepared(null, …)` best-of uses');
  assert.deepEqual(created[0][1], {
    id: 'sess-uuid-1',
    title: 'fleet-sync: resolve bbbbbbbbbbbb',
    label: 'fleet-sync: resolve bbbbbbbbbbbb',
    titleIntent: 'default',
    cmd: 'claude',
    args: ['--model', 'claude-opus-5-5', BRIEF],
    cwd: '/wt/sync-origin-bbbbbbbbbbbb',
    agentType: 'claude',
    model_id: 'claude-opus-5-5',
  });
  assert.ok(!created[0][1].args.includes('--'), 'never a bare `--` before the brief');

  const missing = resolverEffects.createResolverEffects({ randomUUID: () => 'x', handleCreatePrepared: async () => {}, getSession: () => null });
  await assert.rejects(
    () => missing.createSession({ cwd: '/wt', agent: 'claude', model: 'claude-opus-5-5', title: 't', argv: ['--model', 'claude-opus-5-5'], prompt: BRIEF }),
    (error) => error.code === 'session_start_failed',
  );
});

test('prepareWorkspace renames a mismatched branch to exactly sync/origin-<tip12>', async () => {
  const gitCalls = [];
  const prepared = [];
  const branch = fleetResolver.branchFor(TIP40);
  const effects = resolverEffects.createResolverEffects({
    randomUUID: () => 'sess-uuid-2',
    prepareCreatedSessionWorkspace: async (session, payload) => { prepared.push([session, payload]); return { cwd: '/wt/sync-origin-bbbbbbbbbbbb', branch: 'worktree-name' }; },
  }, {
    runGit: async (args, opts) => { gitCalls.push([args, opts]); return args[0] === 'rev-parse' ? 'worktree-name\n' : ''; },
  });

  const out = await effects.prepareWorkspace({ repoRoot: '/repos/tools', baseRef: BASE40, worktreeName: 'sync-origin-bbbbbbbbbbbb', branchName: branch });
  assert.deepEqual(out, { cwd: '/wt/sync-origin-bbbbbbbbbbbb', branch });
  assert.deepEqual(prepared[0][0], { id: 'sess-uuid-2', cwd: '/repos/tools', title: 'sync-origin-bbbbbbbbbbbb' });
  assert.deepEqual(prepared[0][1], { cwd: '/repos/tools', baseRef: BASE40, worktreeName: 'sync-origin-bbbbbbbbbbbb', branchName: branch, namespace: 'claude' });
  assert.deepEqual(gitCalls.map((c) => c[0]), [['rev-parse', '--abbrev-ref', 'HEAD'], ['branch', '-m', branch]], 'the branch is renamed in place');
  assert.equal(gitCalls[1][1].cwd, '/wt/sync-origin-bbbbbbbbbbbb');

  // Already on the right branch: no rename.
  const okCalls = [];
  const ok = resolverEffects.createResolverEffects({
    randomUUID: () => 's',
    prepareCreatedSessionWorkspace: async () => ({ cwd: '/wt/x', branch }),
  }, { runGit: async (args) => { okCalls.push(args); return branch; } });
  await ok.prepareWorkspace({ repoRoot: '/r', baseRef: BASE40, worktreeName: 'w', branchName: branch });
  assert.deepEqual(okCalls, [['rev-parse', '--abbrev-ref', 'HEAD']], 'an exact match is left alone');
});

test('resolvePick returns the queue policy model, never the delegate/default pick', async () => {
  // Repo policy: an automatically created queue session is opus (claude) or sol (codex) —
  // a stored Sonnet preference, a routed pick and a missing pick are all the same, and the
  // preference is not even read (no Memda latency, no outage dependence on the launch path).
  const reads = [];
  const shapes = [
    ['a Sonnet native pick', async () => ({ kind: 'native', model: 'claude-sonnet-4-5', source: 'session' }), 'claude-opus-5-5'],
    ['a routed pick', async () => ({ kind: 'routed', model: 'gpt-5', routeId: 'r', alias: 'a', source: 'session' }), 'claude-opus-5-5'],
    ['a native pick with no model', async () => ({ kind: 'native', model: '', source: 'session' }), 'claude-opus-5-5'],
    ['a preference read that would throw', async () => { throw new Error('Memda read failed'); }, 'claude-opus-5-5'],
  ];
  for (const [label, preference, model] of shapes) {
    const effects = resolverEffects.createResolverEffects({
      resolveSubagentPick: async (...args) => { reads.push([label, ...args]); return preference(); },
    });
    assert.deepEqual(
      await effects.resolvePick({ agent: 'claude' }),
      { model, source: 'queue_policy', argv: ['--model', model] },
      label,
    );
  }

  const codex = resolverEffects.createResolverEffects({
    resolveSubagentPick: async (...args) => { reads.push(['codex', ...args]); return { kind: 'none', reason: 'vendor' }; },
  });
  assert.deepEqual(
    await codex.resolvePick({ agent: 'codex' }),
    { model: 'gpt-6.1-sol', source: 'queue_policy', argv: ['--model', 'gpt-6.1-sol'] },
    'codex queues launch sol',
  );

  assert.deepEqual(reads, [], 'the delegate preference is never read — only the queue policy decides');

  // And the launch path needs no Memda surface at all.
  const bare = resolverEffects.createResolverEffects({});
  assert.deepEqual(await bare.resolvePick({ agent: 'claude' }), { model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] });
});

// The defect this rule fixes, end to end through the REAL adapter: the queue starts a session, the
// session's launch argv is what CTM will spawn, and a Sonnet delegate preference cannot reach it.
test('start() through the real effects adapter launches opus, not the stored Sonnet pick', async () => {
  const dir = resolverDir('resolver-real-adapter');
  const created = [];
  let pickReads = 0;
  const effects = resolverEffects.createResolverEffects({
    randomUUID: () => 'sess-real-1',
    prepareCreatedSessionWorkspace: async () => ({ cwd: '/wt/sync-origin-bbbbbbbbbbbb', branch: fleetResolver.branchFor(TIP40) }),
    resolveSubagentPick: async () => { pickReads += 1; return { kind: 'native', model: 'claude-sonnet-4-5', source: 'session' }; },
    handleCreatePrepared: async (ws, msg) => { created.push([ws, msg]); },
    getSession: (id) => (id === 'sess-real-1' ? { id } : null),
  }, { runGit: async () => fleetResolver.branchFor(TIP40) });

  const { record } = fleetResolver.decide({
    syncState: settled('conflict'), resolverState: { contract: 1, current: null, history: [] },
    job: syncJob({ id: 'job-real' }), publish: resolvePublish(), now: NOW_MS,
  });
  const out = await fleetResolver.start({ record, repoRoot: '/repos/tools', commonDir: dir, deps: effects });

  assert.equal(out.state, 'resolving');
  assert.equal(created.length, 1, 'exactly one session was started');
  assert.equal(created[0][0], null);
  assert.equal(created[0][1].cmd, 'claude', 'the launch command is the normalized agent');
  assert.equal(created[0][1].agentType, 'claude');
  assert.equal(pickReads, 0, 'the stored Sonnet preference was never read');
  assert.equal(created[0][1].model_id, 'claude-opus-5-5', 'the metadata model is opus');
  assert.deepEqual(created[0][1].args, ['--model', 'claude-opus-5-5', fleetResolver.briefFor(out)], 'argv carries opus and the brief LAST');
  assert.ok(!created[0][1].args.some((a) => String(a).includes('sonnet')), 'no Sonnet anywhere in the launch argv');

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'landing', 'resolver.json'), 'utf8'));
  assert.equal(onDisk.current.model, 'claude-opus-5-5', 'the record on disk says which model was launched');
  assert.equal(onDisk.current.modelSource, 'queue_policy', 'and why');
});

test('notify pings mobile once, and the effects expose no prompt-queue helper', async () => {
  const dispatched = [];
  const effects = resolverEffects.createResolverEffects({
    getSession: () => ({ id: 'sess' }),
    mobileNotifications: { notifyWaitingInput: (event) => ({ event }) },
    dispatchMobileNotification: (promise) => { dispatched.push(promise); },
  });

  await effects.notify({ title: 'fleet sync needs you', body: 'conflict in x', sessionId: 'sess-live' });
  assert.equal(dispatched.length, 1, 'one waiting-input ping');
  assert.equal(dispatched[0].event.source, 'fleet-resolver');
  assert.equal(dispatched[0].event.sessionId, 'sess-live');
  assert.equal(dispatched[0].event.stateKey, 'fleet-resolver:sess-live');

  assert.deepEqual(
    Object.keys(effects).sort(),
    // the queue lane is gone — the brief rides createSession's argv. The set is the
    // REAL contract: the three red-fixer facts (sessionIdle/sessionSpend/closeSession)
    // and the three resource mutations the one-off reaper releases an ended attempt with
    // (removeWorktree/writeArchiveRef/deleteBranch), plus the idle-fixer nudge
    // (nudgeSession) and the tri-state liveness fact (sessionLiveness). The point
    // of the assertion is unchanged: no prompt-queue helper is exposed.
    ['closeSession', 'createSession', 'deleteBranch', 'notify', 'notifyCodeRed', 'nudgeSession', 'prepareWorkspace', 'removeWorktree', 'resolvePick', 'sessionAlive', 'sessionIdle', 'sessionLiveness', 'sessionSpend', 'writeArchiveRef'],
    'the queue lane is gone — the brief rides createSession\'s argv, and no prompt-queue helper exists',
  );
});

// the resolver brief always carries the lead/delegation policy, ahead of step 1.
test('the resolver brief carries the lead/delegation policy before step 1', () => {
  const records = [
    liveRecord({ jobId: 'job-policy-conflict' }),
    liveRecord({ jobId: 'job-policy-gate', trigger: 'gate_failed', gateLog: '/tmp/gate.log' }),
  ];

  const contracts = [
    ['policy header', /Policy \(read before acting\):/],
    ['skill use: design-doc + delegate skills', /read the available design-doc and delegate skills/i],
    ['evidence-based diagnosis: phase log, timeout not proof', /actual phase log[\s\S]*timeout alone is not evidence of a code failure/i],
    ['design-doc gate before systemic or unsupported repair', /design-doc skill BEFORE any systemic or unsupported repair/],
    ['lead ownership: aggregate gate, TL commit, land resolve/sync', /You are the LEAD[\s\S]*final aggregate gate[\s\S]*TL commit[\s\S]*land resolve\/sync/],
    ['self-execution: resolve, wait, sync and post-land verification run in this session; the owner gets verdicts, never commands', /EXECUTE the resolve, the wait, the sync and the post-land verification yourself, in THIS session[\s\S]*never a command list to run on your behalf/],
    ['a wait timeout while queued/in_progress is PENDING, not completion: durable watcher or re-arm the wait, continue on the terminal wake', /`--wait` that returns `timeout` with the job still queued or in_progress is PENDING, not completion[\s\S]*durable watcher is armed[\s\S]*re-arm the wait[\s\S]*continue on the terminal wake/],
    ['an exact permission/auth/sandbox refusal is reported, never handed back as the owner\'s command; no new authority', /report that EXACT refusal \(the command, its code, its error text\)[\s\S]*do not turn it into "run this yourself" for the owner[\s\S]*the Never line below is unchanged/],
    ['delegation: tool + stored pick, no model, no route', /memda_delegate_implementation[\s\S]*stored pick[\s\S]*no model and no route/],
    ['scoped briefs: exclusive files, criteria, commands, evidence', /exclusive files, acceptance criteria, exact commands, required evidence/],
    ['no overlapping writers, no nested delegation', /overlapping files[\s\S]*no nested delegation/],
    ['terminal proof, resume for correction, not process start', /terminal state[\s\S]*resume it for any needed correction[\s\S]*process start is never completion/],
    ['ratchet stop-and-report, lead authorizes scope/split, no cap raise or ledger edits', /ratchet stops and reports[\s\S]*mechanical split[\s\S]*no cap raise, no compaction, no dropped tests, no hand-edited ledger/],
    ['split: plan --layout shared-entry, zero refusals, apply --ledgers, verify --tree ., before/after tests + titles + cleanup evidence', /node tools\/split-file\.js plan <file> --layout shared-entry[\s\S]*zero refusals[\s\S]*node tools\/split-file\.js apply --plan <plan> --ledgers[\s\S]*node tools\/split-file\.js verify --plan <plan> --tree \.[\s\S]*before\/after test results, test titles and cleanup/],
    ['size warning: own or join the split before more growth, no duplicate worker, no compaction/limit raise, no blocking unrelated work', /file-size-lint\.js` at 70%[\s\S]*check whether a split is already owned and join it, or take the focused split yourself[\s\S]*never spawn a duplicate split worker, compact to fit, raise a limit, or block an unrelated integration/],
    ['no repeat without verified progress; preserve artifacts, report blocker', /verified progress[\s\S]*preserve artifacts and report the blocker/],
    ['startup probes stop after one failure; refusal explicit, no silent substitute', /stop repeating startup probes[\s\S]*report the limitation[\s\S]*diagnostic reads[\s\S]*sandbox failure is reported explicitly[\s\S]*no silent model substitute/],
    ['guarded fast-forward: HEAD/index/worktree, land sync, keep user edits', /fast-forward aborted by a hook can leave the incoming index staged[\s\S]*Diagnose HEAD, index and worktree[\s\S]*retry `land sync`[\s\S]*do not `reset`\/`stash` genuine user edits/],
  ];

  for (const record of records) {
    const brief = fleetResolver.briefFor(record);
    for (const [name, re] of contracts) {
      assert.match(brief, re, `${record.jobId}: ${name}`);
    }

    const policyAt = brief.indexOf('Policy (read before acting):');
    const step1At = brief.indexOf('1. In this worktree run');
    const neverAt = brief.indexOf('Never: ');
    const reportAt = brief.indexOf('Report each verdict in one line.');
    assert.ok(brief.indexOf('fleet-sync resolver') < policyAt, `${record.jobId}: policy follows the header`);
    assert.ok(policyAt < step1At, `${record.jobId}: policy precedes step 1`);
    assert.ok(step1At < neverAt && neverAt < reportAt, `${record.jobId}: step 1, Never, Report order kept`);
    assert.ok(!/Policy only/.test(brief), `${record.jobId}: no package/session status in the runtime prompt`);

    // The added policy says WHO runs the steps the brief already defines: it authorizes nothing new,
    // so no push or restart authority may appear on it (the Never line stays the one place for both).
    const policyBlock = brief.slice(policyAt, step1At);
    assert.ok(!/push/.test(policyBlock), `${record.jobId}: the policy block grants no push authority`);
    assert.ok(!/restart/i.test(policyBlock), `${record.jobId}: the policy block grants no restart authority`);

    // Existing steps and the single-push / single-Never invariants: unchanged.
    assert.match(brief, /2\. Resolve keeping BOTH sides' intent/);
    assert.match(brief, /3\. `git commit`/);
    assert.equal((brief.match(/git push/g) || []).length, 1, `${record.jobId}: one git push, Never line only`);
    assert.equal((brief.match(/^Never: /gm) || []).length, 1, `${record.jobId}: exactly one Never line`);
    assert.ok(brief.endsWith('Report each verdict in one line.\n'), `${record.jobId}: final Report line unchanged`);
  }
});
