'use strict';
const S = require('../state');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { trustEnv, trustRepos } = require('../../../tests/helpers/landing-world');
const { hangGuardMsFor } = require('../../../../../tools/wait-for');



function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  S.tmpDirs.push(dir);
  trustRepos(dir); // This file's scratch worlds may run the gate their .ctm.json names
  return dir;
}

function git(cwd, args, extra) {
  return S.spawnSync('git', args, {
    cwd,
    env: S.sanitizedGitEnv({ ...process.env, ...S.IDENTITY, GIT_CONFIG_GLOBAL: '/dev/null', ...(extra || {}) }),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function runOk(cwd, args, extra) {
  const res = git(cwd, args, extra);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} in ${cwd} failed: ${res.stderr}`);
  return res.stdout;
}

function waitUntil(predicate, timeoutMs, what) {
  return S.waitFor(predicate, { timeoutMs, label: what });
}

// The causal barrier for "nothing more will be enqueued": no live landing runner holds this clone's lease.
function runnerIdle(repo) {
  const record = S.lease.read(path.join(repo, '.git', 'landing'));
  return !record || S.lease.isDead(record);
}

// --- runner hygiene ----------------------------------------------------------------------------
// Every `land <verb>` child starts its landing runner as a DETACHED process (lib/landing/runner-launch.js
// spawns with `detached: true`), so the runner outlives the child and is re-parented away from this test
// process: killing the child does NOT kill it. A runner left alive keeps polling its (soon deleted) queue
// and competes for CPU — measured on this host, three outlived their test by 200-600 s — and while it
// still holds its clone's lease it is exactly the "live runner" every later `runnerIdle` barrier waits on.
// The child announces each runner it starts on stderr (`runner <pid> started`, runner-launch.js), which is
// how tests/helpers/landing-world.js has tracked them all along; record those pids here and reap them from
// 00-setup's `after` hook, before the scratch trees come down.
S.runnerPids = new Set();

function recordRunners(text) {
  for (const match of String(text || '').matchAll(/\brunner (\d+) started\b/g)) {
    const pid = Number(match[1]);
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) S.runnerPids.add(pid);
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* expected: ESRCH — the process is gone, which is exactly what the reaper waits for */
    return false;
  }
}

// A pid is OURS only when this file can PROVE it: its cwd is one of this file's own scratch dirs
// (Linux /proc; a world already removed under it reads back with a ` (deleted)` suffix), or a lease
// record inside one of those dirs names it as the holder. Anything else is left strictly alone — this
// reaper must never touch a live CTM, a runner of the real repository, or another worker's world.
function cwdOf(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, '');
  } catch (error) {
    /* expected: no /proc (macOS) or the pid is gone; the lease route below still names a holder */
    return null;
  }
}

function scratchOwnerPids() {
  const holders = new Set();
  for (const dir of S.tmpDirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch (error) {
      /* expected: the scratch dir is already gone; nothing inside it can name a holder */
      continue;
    }
    for (const entry of entries) {
      const record = S.lease.read(path.join(dir, entry, '.git', 'landing'));
      if (record && Number.isSafeInteger(record.pid)) holders.add(record.pid);
    }
  }
  return holders;
}

function isOwnScratchPid(pid, holders) {
  const cwd = cwdOf(pid);
  if (cwd && S.tmpDirs.some((dir) => cwd === dir || cwd.startsWith(`${dir}${path.sep}`))) return true;
  return holders.has(pid);
}

// SIGTERM (bin/land.js installs no handler, so a runner stops on it immediately and releases its lease),
// then a bounded wait that FAILS BY NAME: a runner that will not stop is a leak this file must report,
// never paper over.
async function reapScratchRunners() {
  const holders = scratchOwnerPids();
  const pids = [...S.runnerPids].filter((pid) => processAlive(pid) && isOwnScratchPid(pid, holders));
  if (!pids.length) return;
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      /* expected: the runner exited between the liveness check and the signal */
    }
  }
  await S.waitFor(() => pids.every((pid) => !processAlive(pid)), {
    timeoutMs: 15000,
    label: `every detached landing runner this file started to exit (${pids.join(', ')})`,
  });
}

function configure(repo) {
  runOk(repo, ['config', 'user.name', S.IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', S.IDENTITY.GIT_AUTHOR_EMAIL]);
}

function write(repo, file, content) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
}

function commitFile(repo, file, content, message) {
  write(repo, file, content);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', message]);
  return runOk(repo, ['rev-parse', 'HEAD']).trim();
}

// --- the scratch world -------------------------------------------------------------------------

// One bare origin + the seed commit (`.ctm.json`, `count.txt`) + N clones of it. Every clone gets
// the same committed landing policy, so the TARGET tree's `landing.publish` block is what `land sync`
// reads (read from the target, never the caller's working tree).
function mkWorld(opts = {}) {
  const dir = opts.dir || mkTmp('landing-sync-');
  const origin = path.join(dir, 'origin.git');
  runOk(dir, ['init', '-q', '--bare', '-b', 'main', origin]);
  const sentinel = path.join(dir, 'gate.log');
  fs.writeFileSync(sentinel, '');
  // The FAST gate a resolved conflict runs instead of `landing.gates`, stubbed
  // exactly like `gates` below, so no test ever runs the real tools/resolve-fast-gate.sh.
  const resolveSentinel = path.join(dir, 'resolve-fast-gate.log');
  fs.writeFileSync(resolveSentinel, '');

  const seed = path.join(dir, 'seed');
  runOk(dir, ['clone', '-q', origin, seed]);
  configure(seed);
  write(seed, 'count.txt', 'base\n');
  write(seed, '.gitignore', '.worktrees/\n');
  const landing = {
    target: 'main',
    mode: 'serial',
    guard: false,
    gates: [{ name: 'sentinel', run: `sh -c 'echo gate >> ${sentinel}'`, timeoutSeconds: 60 }],
    publish: {
      remote: 'origin',
      branch: 'main',
      resolveFastGate: { name: 'resolve-fast-gate', run: `sh -c 'echo fast >> ${resolveSentinel}'`, timeoutSeconds: 60 },
      ...(opts.publish || {}),
    },
    ...(opts.landing || {}),
  };
  write(seed, '.ctm.json', `${JSON.stringify({ landing }, null, 2)}\n`);
  runOk(seed, ['add', '-A']);
  runOk(seed, ['commit', '-qm', 'seed']);
  runOk(seed, ['push', '-q', 'origin', 'main']);

  const world = { dir, origin, sentinel, resolveSentinel, seed };
  const names = opts.clones || ['a', 'b'];
  for (const name of names) {
    const repo = path.join(dir, name);
    runOk(dir, ['clone', '-q', origin, repo]);
    configure(repo);
    world[name] = repo;
  }
  return world;
}

function originTip(world) {
  return runOk(world.origin, ['rev-parse', 'main']).trim();
}

function gateRuns(world) {
  return fs.readFileSync(world.sentinel, 'utf8').split('\n').filter(Boolean).length;
}

// How many times the FAST gate ran — its own sentinel, so "the fast gate ran and the commit
// gate did not" is one comparison of two files.
function fastGateRuns(world) {
  return fs.readFileSync(world.resolveSentinel, 'utf8').split('\n').filter(Boolean).length;
}

function jobLog(repo, jobId) {
  try {
    return fs.readFileSync(path.join(landingRoot(repo), 'logs', `${jobId}.log`), 'utf8');
  } catch (error) {
    /* expected: no gate has run for this job yet */
    return '';
  }
}

function landingRoot(repo) {
  return path.join(repo, '.git', 'landing');
}

function assertLeaseFree(root) {
  assert.strictEqual(S.lease.read(root), null, 'no owner remains after the ref move');
  assert.strictEqual(fs.existsSync(S.lease.leaseDir(root)), false, 'the lease directory was released');
}

function jobs(repo) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(landingRoot(repo), 'jobs'));
  } catch (error) {
    /* expected: nothing has been submitted in this world yet */
    return [];
  }
  return names.filter((name) => name.endsWith('.json')).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(landingRoot(repo), 'jobs', name), 'utf8')));
}

function syncJobs(repo) {
  return jobs(repo).filter((job) => job.kind === 'sync');
}

function syncState(repo) {
  try {
    return JSON.parse(fs.readFileSync(path.join(landingRoot(repo), 'sync-state.json'), 'utf8'));
  } catch (error) {
    /* expected: no sync has run in this clone yet */
    return null;
  }
}

// --- driving `land sync` -----------------------------------------------------------------------

function landEnv(extra) {
  return S.sanitizedGitEnv({
    ...process.env,
    ...S.IDENTITY,
    GIT_CONFIG_GLOBAL: '/dev/null',
    CTM_SESSION_ID: '',
    // Runner lifetime: `land sync` starts a runner through
    // lib/landing/runner-launch.js, which uses a transient `systemd-run --user --scope` unit whenever
    // INVOCATION_ID is set — and a gate run inside ctm.service exports it to every descendant. A
    // scratch world must never ask the HOST's user manager for a unit; cleared BEFORE `extra`.
    INVOCATION_ID: '',
    CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
    NODE_OPTIONS: S.detachedFixtureNodeOptions(),
    // Land-first is on in source; these fixtures assert the gate-first/proof path (land-first-test-after).
    LAND_FIRST: '0',
    // The warm plan is ON in source and moves one reusable `land-warm` checkout after
    // every landing; these worlds assert the queue's own worktrees, so it is off here (the warm
    // path is covered by tests/landing-warm.test.js). A case that wants it passes LAND_WARM: '1'.
    LAND_WARM: '0',
    ...trustEnv(), // The loopback CTM the land/land sync children read trusted_repo_roots from
    ...(extra || {}),
  });
}

function startLand(cwd, args, extra) {
  const child = S.spawn(process.execPath, [S.LAND, ...args], { cwd, env: landEnv(extra), stdio: ['ignore', 'pipe', 'pipe'] });
  S.children.add(child);
  const sink = { out: '', err: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { sink.out += chunk; });
  child.stderr.on('data', (chunk) => { sink.err += chunk; recordRunners(chunk); });
  const done = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      S.children.delete(child);
      resolve({ code, signal, out: sink.out, err: sink.err });
    });
  });
  return { child, done, sink };
}

// `land <verb> --json` is synchronous from the caller's seat: the diverged path enqueues its train and
// waits for the detached runner to settle it, so a blocking spawn is the right shape here.
function land(repo, args, extra) {
  const res = S.spawnSync(process.execPath, [S.LAND, ...args], {
    cwd: repo, env: landEnv(extra), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 180000,
  });
  // Recorded BEFORE the status assertion so even a child that had to be killed has its runners reaped.
  recordRunners(res.stderr);
  assert.notStrictEqual(res.status, null, `land ${args.join(' ')} did not finish: ${res.error && res.error.message}`);
  let payload = null;
  const line = String(res.stdout || '').trim().split('\n').filter(Boolean).pop();
  if (line) {
    try {
      payload = JSON.parse(line);
    } catch (error) {
      payload = null;
    }
  }
  return { code: res.status, payload, stdout: res.stdout, stderr: res.stderr };
}

function sync(repo, args = ['sync', '--json'], extra) {
  return land(repo, args, extra);
}

// The one un-guarded child wait in this file. `land sync` waits for the DETACHED runner it started to
// settle the job (lib/landing/sync-cli.js#waitForSyncJob: no runner at all -> the 120 s orphan grace and
// an exit-0 `gate_failed`; a lease record that still looks live -> polls on to the 4 h deadline), so an
// unbounded await here is exactly what stalls the whole file to the integration tier limit. The guard is
// the repository's own (tools/wait-for.js#hangGuardMsFor — "a test-side wait deadline is a hang guard,
// not a verdict"): 90% of min(tier budget, silent-file stall grace) = 135 s here, above the 120.9 s the
// production grace itself costs (measured) and under both ceilings, so a stalled child fails its own
// test by name instead of the runner killing the file anonymously.
const SYNC_ASYNC_TIMEOUT_MS = hangGuardMsFor(__filename) ?? 135000;

async function syncAsync(repo, args = ['sync', '--json'], extra) {
  const started = startLand(repo, args, extra);
  let timer = null;
  const stalled = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (started.child.exitCode === null && started.child.signalCode === null) started.child.kill('SIGKILL');
      resolve({
        code: null,
        signal: 'SIGKILL',
        out: started.sink.out,
        err: `${started.sink.err}\n[landing-sync] land ${args.join(' ')} did not finish within ${SYNC_ASYNC_TIMEOUT_MS} ms; killed`,
      });
    }, SYNC_ASYNC_TIMEOUT_MS);
  });
  try {
    return await Promise.race([started.done, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

// --- The push is a CAS, and a rejected push is a retrain ---------------------------

// Force the race deterministically: a `pre-push` hook in the publishing clone advances origin once,
// exactly in the window between `land sync`'s fetch and its push.
function installRaceHook(world, repo) {
  const marker = path.join(world.dir, `race-${path.basename(repo)}.done`);
  const script = [
    '#!/bin/sh',
    `[ -f ${JSON.stringify(marker)} ] && exit 0`,
    `: > ${JSON.stringify(marker)}`,
    `git -C ${JSON.stringify(world.a)} push -q origin main`,
    'exit 0',
    '',
  ].join('\n');
  write(repo, '.git/hooks/pre-push', script);
  fs.chmodSync(path.join(repo, '.git/hooks/pre-push'), 0o755);
  return marker;
}

// --- `land resolve` --
// `land resolve`: the resolver's validate-and-submit verb. The fixture worlds above are reused
// verbatim; the only addition is the stubbed FAST gate in `landing.publish.resolveFastGate`, so no
// test ever runs the real tools/resolve-fast-gate.sh.

// A real blocked conflict: both clones edit the SAME line, a publishes, b's sync cannot merge. The
// job b leaves behind is the one a resolver session is opened for.
function blockedSyncJob(world) {
  commitFile(world.a, 'count.txt', 'from a\n', 'a: edit the shared line');
  assert.strictEqual(sync(world.a).payload.verdict, 'pushed');
  commitFile(world.b, 'count.txt', 'from b\n', 'b: edit the shared line');
  const res = sync(world.b);
  assert.strictEqual(res.payload.verdict, 'conflict', `${res.stdout}\n${res.stderr}`);
  const job = jobs(world.b).find((entry) => entry.id === res.payload.jobId);
  assert.ok(job, 'the conflicted sync job is on disk');
  assert.strictEqual(job.state, 'blocked');
  assert.strictEqual(job.reason, 'conflict');
  return { jobId: res.payload.jobId, job };
}

// The resolver's own worktree: branch `sync/origin-<origin12>` off the clone's main, then the merge
// of the side that conflicted. `merged.status` is 0 for a clean merge, non-zero for the conflict the
// resolver has to decide.
function resolverWorktree(world, repo, name) {
  const originSha = originTip(world);
  // The resolver session checks out `sync/origin-<origin12>`. Several resolver worktrees
  // can share one world in these tests, so the fixture suffixes the name (`--lane-check` and the job
  // record only care about the `sync/origin-*` prefix).
  const suffix = name === 'resolver' ? '' : `-${name.replace(/^resolver-/, '')}`;
  const branch = `sync/origin-${originSha.slice(0, 12)}${suffix}`;
  const dir = path.join(world.dir, name);
  runOk(repo, ['worktree', 'add', '-q', '-b', branch, dir, 'main']);
  configure(dir);
  const merged = git(dir, ['merge', '--no-edit', originSha]);
  return { dir, branch, originSha, merged };
}

function jobCount(repo) {
  return jobs(repo).length;
}

// The process-level helpers bin/land.js injects at load. `context` is land.js's own shape, so the
// claim resolves the SAME `<common>/landing` root the follower reads.
function claimCli(events) {
  S.resolveCli.configure({
    progress: (line) => { events.progress.push(line); },
    emitJsonOrLine: (opts, payload, line) => {
      if (opts.flags.has('json')) events.json.push(payload);
      else events.lines.push(line);
    },
    context: (cwd) => {
      const top = runOk(cwd, ['rev-parse', '--show-toplevel']).trim();
      const common = path.resolve(cwd, runOk(cwd, ['rev-parse', '--git-common-dir']).trim());
      return { cwd, top, common, root: path.join(common, 'landing') };
    },
    branchRef: (name) => `refs/heads/${name}`,
    CONTRACT: 1,
    WAIT_TIMEOUT_MS: 4 * 60 * 60 * 1000,
  });
  return events;
}

/** The parsed-argv shape bin/land.js's `parseArgs` produces. */
function claimOpts(jobId, { flags = ['claim', 'json'], session } = {}) {
  return { flags: new Set(flags), values: session === undefined ? {} : { session }, positionals: [jobId] };
}

// Duplicate producers race on the queue mutex, before any gate or publish work starts.
function syncClaimWorld() {
  const queue = require('../../../lib/landing/queue');
  const common = fs.realpathSync(mkTmp('landing-sync-claim-'));
  const root = path.join(common, 'landing');
  const identity = { common, target: 'main', remote: 'origin', remoteBranch: 'main',
    tip: 'a'.repeat(40), syncAttempt: 1, policyDigest: 'b'.repeat(64) };
  const candidate = (key = identity) => ({ contract: 1, id: queue.newJobId(), kind: 'sync',
    repo: key.common, branch: 'sync-origin', tip: key.tip, syncAttempt: key.syncAttempt,
    state: 'queued', priority: 'normal', timestamps: { queued: queue.nowIso() } });
  return { queue, common, root, identity, candidate };
}

// --- publication fencing for sync.pushMain (RED until pushMain is fenced) ---

function fencedProbe(w) {
  const probe = { pushes: 0, env: null };
  probe.runGit = (args, env) => {
    if (args[0] === 'push') {
      probe.pushes += 1;
      probe.env = env || {};
    }
    return git(w.a, args, env);
  };
  return probe;
}

function fencedControl(originUrl, overrides) {
  return Object.assign({
    contract: 1, controlVersion: 1, revision: 1, installationId: 'box-a', publisherId: 'box-a',
    target: 'main', remote: 'origin', remoteUrl: originUrl, remoteBranch: 'main',
    activeEpochId: null, publication: 'open', owner: null, reason: null, promotion: null,
  }, overrides);
}
exports.mkTmp = mkTmp;
exports.git = git;
exports.runOk = runOk;
exports.waitUntil = waitUntil;
exports.runnerIdle = runnerIdle;
exports.recordRunners = recordRunners;
exports.reapScratchRunners = reapScratchRunners;
exports.configure = configure;
exports.write = write;
exports.commitFile = commitFile;
exports.mkWorld = mkWorld;
exports.originTip = originTip;
exports.gateRuns = gateRuns;
exports.fastGateRuns = fastGateRuns;
exports.jobLog = jobLog;
exports.landingRoot = landingRoot;
exports.assertLeaseFree = assertLeaseFree;
exports.jobs = jobs;
exports.syncJobs = syncJobs;
exports.syncState = syncState;
exports.landEnv = landEnv;
exports.startLand = startLand;
exports.land = land;
exports.sync = sync;
exports.syncAsync = syncAsync;
exports.installRaceHook = installRaceHook;
exports.blockedSyncJob = blockedSyncJob;
exports.resolverWorktree = resolverWorktree;
exports.jobCount = jobCount;
exports.claimCli = claimCli;
exports.claimOpts = claimOpts;
exports.syncClaimWorld = syncClaimWorld;
exports.fencedProbe = fencedProbe;
exports.fencedControl = fencedControl;
