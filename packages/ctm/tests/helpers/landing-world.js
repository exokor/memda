'use strict';
// @test-inputs: ../../bin/process-birth-reader.py
// Shared scratch-world helpers for the landing integration tests.
//
// Everything here runs on SCRATCH repositories under os.tmpdir() with their own identity and with the
// host's global/system git config switched off; the gate is `fixtures/landing/gate-sentinel.sh`, never
// this repository's own suite. The cases that need real lease/process semantics drive `node bin/land.js`
// as CHILD PROCESSES and coordinate through files in a sentinel directory.
//
// Temp dirs and spawned children are tracked by `createWorldRegistry()`, and NOT at module scope, so
// each test file cleans up exactly what IT created from its own `after()`/`afterEach()` hooks.

const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('node:worker_threads');
const { spawn, spawnSync } = require('child_process');
const { once } = require('node:events');
const { waitFor: waitForCondition } = require('../../../../tools/wait-for');
const { sampleProcessBirth } = require('../../lib/process-birth');

const { sanitizedGitEnv } = require('../../../../tools/git-test-env');
const queue = require('../../lib/landing/queue');
const proof = require('../../lib/landing/proof');
const state = require('../../lib/landing/state');
const { gatesHash, loadTargetLandingConfig } = require('../../lib/landing/config');
const trustedRepos = require('../../lib/trusted-repos');
const { detachedFixtureNodeOptions } = require('./detached-fixture-env');

const CTM_ROOT = path.join(__dirname, '..', '..');
const LAND = path.join(CTM_ROOT, 'bin', 'land.js');
const SENTINEL = path.join(__dirname, '..', '..', 'tests-integration', 'fixtures', 'landing', 'gate-sentinel.sh');

// --- the trust read every `bin/land.js` child performs --------------------------
//
// `bin/land.js` is a separate process with no CTM beside it, so it reads the repo-config trust list
// (`trusted_repo_roots`) from the machine's own CTM over loopback — `GET /api/settings?key=…`, the
// base URL from `CTM_API_BASE_URL` (lib/landing/config.js#wireTrustFromCtm → the same resolver `land
// forward` uses). A scratch world has no CTM, so the fixture runs ONE fake for the whole test process
// and hands its address to every child through that env var.
//
// The fake is an `http.createServer` on an ephemeral loopback port (never 3456/3457) hosted in a
// `worker_threads.Worker`, NOT on this thread, and its list lives in a file this fixture writes
// synchronously. Both choices are load-bearing: several landing cases drive `bin/land.js` through
// `spawnSync`, which blocks THIS process's event loop for the child's whole life — a server on this
// thread could never answer such a child, and an in-memory list could never reach it.
//
// The port is handed over synchronously (a `SharedArrayBuffer` + `Atomics.wait`), so `landEnv` can
// build a child's env without an await. Nothing here is a trust BYPASS: the child still performs the
// production read, over the production resolver, and a case that wants an untrusted directory simply
// does not list it.
const TRUST_SETTING_KEY = 'trusted_repo_roots';
// The enforcement flag this fixture answers for: `{ key }` with `value` omitted, i.e. never written.
const TRUST_ENFORCE_KEY = 'repo_trust_enforce';
const TRUST_LIST_FILE = path.join(os.tmpdir(), `landing-world-trust-${process.pid}.json`);
const TRUST_PORT_SIGNAL = new Int32Array(new SharedArrayBuffer(4));
const TRUST_FIXTURE_SOURCE = `
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const { workerData } = require('node:worker_threads');
const signal = new Int32Array(workerData.signal);
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const key = url.searchParams.get('key');
  const known = key === workerData.key || key === workerData.enforceKey;
  if (url.pathname !== '/api/settings' || !known) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  // The ENFORCEMENT flag was never written on this fake machine — the OLD
  // BUILD's own answer for a key it does not know: a body of just the key, with value omitted. Read as
  // ABSENT (lib/trusted-repos.js#_parseListValue), so enforcement is OFF and nothing is gated here.
  if (key === workerData.enforceKey) {
    res.end(JSON.stringify({ key }));
    return;
  }
  let value = [];
  try { value = JSON.parse(fs.readFileSync(workerData.listFile, 'utf8')); } catch (error) { value = []; /* no list yet ⇒ nothing is trusted */ }
  res.end(JSON.stringify({ key, value }));
});
server.listen(0, '127.0.0.1', () => {
  Atomics.store(signal, 0, server.address().port);
  Atomics.notify(signal, 0);
});
`;
const TRUST_FIXTURE_TIMEOUT_MS = 5000;
// How deep the expansion below walks: `<tmp>/repo/.worktrees/land-<id>/<sub>` is depth 4.
const TRUST_SCAN_DEPTH = 5;
// The scratch roots this process handed out, and the running fixture's port.
const trustedWorldDirs = new Set();
let trustPort = null;

// The EXACT directories a `bin/land.js` child has to find in `trusted_repo_roots`: every scratch root
// this fixture handed out (`mkTmp`), plus every directory beneath it that actually holds a `.ctm.json`
// — a world's `repo`, the `.worktrees/land-*` trees a case adds, anything a case builds by hand under
// a root it took from here. Recomputed on every read (`.git` and `node_modules` are skipped, so this
// is a handful of readdirs) because a case may create a repo after the fixture started.
function trustedDirsNow() {
  const dirs = new Set();
  const walk = (dir, depth) => {
    if (depth > TRUST_SCAN_DEPTH) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      void error; /* REPORT: a scratch dir removed under us is simply not trusted */
      return;
    }
    if (entries.some((entry) => entry.isFile() && entry.name === '.ctm.json')) {
      try {
        dirs.add(fs.realpathSync(dir));
      } catch (error) {
        void error; /* REPORT: a sibling test file's cleanup removed the dir after the readdir above -- not trusted */
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git' || entry.name === 'node_modules') continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  for (const root of trustedWorldDirs) walk(root, 0);
  return [...dirs];
}

function writeTrustList() {
  fs.writeFileSync(TRUST_LIST_FILE, `${JSON.stringify(trustedDirsNow())}\n`);
}

// The sync half: start (once) and answer with the address a `bin/land.js` child must be given. Throws
// — loudly, never silently — if the fixture cannot come up, because a child that cannot read the trust
// list refuses EVERY landing work, and a fixture failure must read as one.
function trustEnv() {
  if (trustPort === null) {
    const worker = new Worker(TRUST_FIXTURE_SOURCE, {
      eval: true,
      workerData: { listFile: TRUST_LIST_FILE, key: TRUST_SETTING_KEY, enforceKey: TRUST_ENFORCE_KEY, signal: TRUST_PORT_SIGNAL.buffer },
    });
    worker.unref();
    if (Atomics.wait(TRUST_PORT_SIGNAL, 0, 0, TRUST_FIXTURE_TIMEOUT_MS) === 'timed-out') {
      throw new Error('the landing-world trust fixture did not start (Atomics.wait timed out)');
    }
    trustPort = Atomics.load(TRUST_PORT_SIGNAL, 0);
    if (!Number.isInteger(trustPort) || trustPort <= 0) throw new Error('the landing-world trust fixture reported no port');
  }
  // Written on every spawn: a world created after the fixture started is trusted by the next child.
  writeTrustList();
  return { CTM_API_BASE_URL: `http://127.0.0.1:${trustPort}`, CTM_TOKEN: '' };
}

// Register a scratch root (or a directory inside one) as trusted. `mkTmp` calls this for every
// directory it hands out, so a case that builds its own repository under one — rather than through
// `mkWorld` — is covered too.
function trustRepo(dir) {
  if (!dir) return null;
  const real = fs.realpathSync(dir);
  trustedWorldDirs.add(real);
  // The SAME answer serves this process's own loads: a case that drives `loadTargetLandingConfig` (or a
  // train) in-process never spawns a child to read the setting, and it must see what the children see.
  trustedRepos.configure({
    getSetting: (key, fallback) => {
      // This process's own reads mirror the fixture's answers exactly: the flag was never written.
      if (key === trustedRepos.ENFORCE_KEY) return undefined;
      if (key === trustedRepos.SETTING_KEY) return trustedDirsNow();
      return fallback;
    },
  });
  return real;
}


const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Queue Test',
  GIT_AUTHOR_EMAIL: 'landing-queue-test@example.com',
  GIT_COMMITTER_NAME: 'Landing Queue Test',
  GIT_COMMITTER_EMAIL: 'landing-queue-test@example.com',
};

const TERMINAL = ['landed', 'failed', 'blocked', 'canceled'];

// One registry per test file. It owns the temp-dir list, the live-child set and the scratch-branch
// counter, so `cleanup()` is scoped to the file that created the world it is tearing down.
function createWorldRegistry() {
  const tmpDirs = [];
  const children = new Set();
  // Preserve early runner announcements by owning world, including split chunks.
  // Each world probes its own runners, rather than every runner in the test file.
  const detachedRunnerPids = new Map();
  let scratchCount = 0;
  let cleanupPromise;

  function mkTmp(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    trustRepo(dir); // Everything a case builds under this root is trusted for it
    return dir;
  }

  // Fixture git: no leaked GIT_* (git-test-env), no system config, no user global config.
  //
  // MEMDA_CORE_DIR is dropped for the same reason the other host-routing knobs below are: it names a
  // DIFFERENT checkout's tool directory (packages/shared/repo-root.js#_resolveCoreDir), and a scratch
  // world has neither a bin/ nor a tools/ dir of its own. Left in place, `binScript()` on a base-replay
  // worktree falls back to the CORE checkout and resolves the real tools/test-runner-adapter.js and
  // tools/deps-doctor.js; the landing train then reads that adapter as `canonical`
  // (lib/landing/train.js#replayVerdict) and reports EVERY file `unproven` — the job reason
  // `base_unproven` — instead of the fixture's own reds. The variable is kept deliberately for
  // private-build runs (tools/test-fixture.js SAFE_BASE_ENV_KEYS), so it is only removed here, at the
  // scratch-world boundary; an explicit `extra` can still set it back.
  function gitEnv(extra) {
    const base = sanitizedGitEnv({ ...process.env, ...IDENTITY });
    delete base.MEMDA_CORE_DIR;
    return {
      ...base,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      ...(extra || {}),
    };
  }

  function runOk(cwd, args) {
    const res = spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv()), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
    return res.stdout;
  }

  function delay(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
  }

  async function waitUntil(predicate, timeoutMs, what) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = predicate();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await delay(5);
    }
  }

  function initRepo(dir) {
    runOk(dir, ['init', '-q', '-b', 'main', '.']);
    runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  }

  // --- the scratch world -------------------------------------------------------------------------

  // A repository with the sentinel gate configured, `.worktrees/` ignored (so the train worktree takes
  // the repo-root path), one committed read-modify file, and one `regenerate`-owned file.
  function mkWorld(opts = {}) {
    const dir = mkTmp('landing-queue-');
    const repo = path.join(dir, 'repo');
    const sentinelDir = path.join(dir, 'sentinel');
    fs.mkdirSync(repo);
    fs.mkdirSync(sentinelDir);
    // The world owner, file-based
    // like every other sentinel input. The gate's runner-pid walk (fixtures/landing/gate-sentinel.sh)
    // stops at this pid, so it can only ever record a `land.js` the world SPAWNED -- never a
    // `land.js` ancestor of the test process. Without it, a case that drives runTrain IN-PROCESS
    // (land-gate.test.js) records the REAL landing runner when the file runs under one, and
    // cleanup() then waits for the process that is waiting on this very gate: the "(3/0)" EXIT-HANG.
    fs.writeFileSync(path.join(sentinelDir, 'stop-pid'), `${process.pid}\n`);
    initRepo(repo);
    fs.mkdirSync(path.join(repo, 'gen'));
    fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
    fs.writeFileSync(path.join(repo, 'gen', 'INDEX.txt'), 'gen-base\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
    fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
      landing: {
        target: 'main',
        mode: 'serial',
        guard: false,
        // The gate `run` is overridable so a batch case can fail on the TRAIN's content (a member
        // whose file is present) rather than on the world-wide `exit-code` file the sentinel reads.
        gates: [{ name: 'sentinel', run: opts.gateRun || `/bin/sh ${SENTINEL}`, timeoutSeconds: opts.gateTimeoutSeconds || 60 }],
        regenerate: [{ paths: ['gen/INDEX.txt'], run: "printf 'regenerated\\n' > gen/INDEX.txt" }],
        // `landing.batch` is committed on main, so the target's policy decides the window
        // (defaults when the case does not set it: max 8, waitSeconds 0).
        ...(opts.batch ? { batch: opts.batch } : {}),
      },
    }, null, 2)}\n`);
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);
    // The scratch repo carries a `.ctm.json` with gate commands, so every `bin/land.js` child
    // this world spawns reads it only because the directory is on the trust list the fixture serves.
    trustRepo(repo);
    return { dir, repo, sentinelDir, base: runOk(repo, ['rev-parse', 'main']).trim() };
  }

  // A repository with nothing but a commit: no `.ctm.json`, no agent file, no detectable test command.
  function mkFreshRepo(prefix) {
    const dir = mkTmp(prefix || 'landing-fresh-');
    initRepo(dir);
    fs.writeFileSync(path.join(dir, 'count.txt'), 'base\n');
    runOk(dir, ['add', '-A']);
    runOk(dir, ['commit', '-qm', 'base']);
    return dir;
  }

  // A branch off the current HEAD that writes `files`, leaving HEAD where it was.
  function makeBranch(repo, name, files, message) {
    const from = runOk(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    runOk(repo, ['checkout', '-q', '-b', name]);
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), content);
    }
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', message]);
    runOk(repo, ['checkout', '-q', from]);
    return runOk(repo, ['rev-parse', name]).trim();
  }

  function commitFile(repo, file, content, message) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', message]);
    return runOk(repo, ['rev-parse', 'HEAD']).trim();
  }

  function addWorktree(repo, dir, branch) {
    runOk(repo, ['worktree', 'add', '-q', dir, branch]);
    // A linked worktree is its OWN directory realpath (the trust identity is the config file's
    // directory, never "the repo it is a worktree of"), so it is trusted on its own.
    trustRepo(dir);
    return dir;
  }

  // --- sentinel / queue-state readers ------------------------------------------------------------

  function sentinelPath(world, name) {
    return path.join(world.sentinelDir, name);
  }

  function readSentinel(world, name) {
    try {
      return fs.readFileSync(sentinelPath(world, name), 'utf8');
    } catch (error) {
      /* expected: the sentinel file is only created by a gate that has already run in this world */
      return '';
    }
  }

  function gateCount(world) {
    return Number(readSentinel(world, 'gate-count').trim()) || 0;
  }

  function gateLines(world) {
    return readSentinel(world, 'gates.log').split('\n').filter(Boolean);
  }

  function gateFields(line) {
    const fields = {};
    for (const part of line.split(' ')) {
      const equals = part.indexOf('=');
      if (equals > 0) fields[part.slice(0, equals)] = part.slice(equals + 1);
    }
    return fields;
  }

  function runnerPids(world) {
    return readSentinel(world, 'runner-pids.txt').split('\n').filter(Boolean);
  }

  // Hold the gates open until the test says so, then let every gate through: `release-count` >=
  // `gate-count` is the sentinel's release condition, so a single large write frees every round.
  function releaseGates(world, count = 999) {
    fs.writeFileSync(sentinelPath(world, 'release-count'), `${count}\n`);
  }

  function landingDir(world) {
    return path.join(world.repo, '.git', 'landing');
  }

  function jobs(world) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(landingDir(world), 'jobs'));
    } catch (error) {
      /* expected: nothing has been submitted in this world yet */
      return [];
    }
    return names.filter((name) => name.endsWith('.json')).sort()
      .map((name) => JSON.parse(fs.readFileSync(path.join(landingDir(world), 'jobs', name), 'utf8')));
  }

  function jobsByArrival(world) {
    return jobs(world).slice().sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  function jobById(world, id) {
    return jobs(world).find((job) => job.id === id) || null;
  }

  // queue.json's order, or [] when nothing has ever been enqueued — the "nothing was enqueued"
  // has to be readable on a world where the refusal happened before the landing directory existed.
  function queueOrder(world) {
    try {
      return JSON.parse(fs.readFileSync(path.join(landingDir(world), 'queue.json'), 'utf8')).order;
    } catch (error) {
      /* expected: a world with no queue.json at all is a world with an empty queue */
      return [];
    }
  }

  // A metrics file is an APPEND-ONLY JSONL log written by another process: `queue.js#appendMetric` (the
  // only writer, also reached through `rewake-watch.js`) appends ONE newline-terminated line per
  // transition, the newline being part of that same `fs.appendFileSync`. The record boundary is
  // therefore the newline, and a reader that catches the writer mid-append sees an unterminated FINAL
  // fragment — a prefix of the record being written — rather than a record. Parsing it is the bug this
  // helper used to have: `waitBatchRows` polls while the detached runner appends, so the fragment turned
  // a poll into `SyntaxError: Unterminated string in JSON at position N`.
  //
  // So: only newline-terminated segments are records, and the unterminated tail is not one YET — the
  // next read (the poll) sees it completed. The exemption stops exactly there: every COMPLETE line still
  // has to parse, so a malformed finished record is never swallowed and a green verdict is never faked.
  function metricLines(world) {
    const dir = path.join(landingDir(world), 'metrics');
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      /* expected: no transition has been recorded yet */
      return [];
    }
    const out = [];
    for (const name of names.slice().sort()) {
      const raw = fs.readFileSync(path.join(dir, name), 'utf8');
      // `slice(0, lastIndexOf('\n') + 1)` is the whole file when it ends with a newline, and everything
      // up to the last newline when it does not — i.e. it keeps every finished record and drops the
      // fragment. A file with no newline yet (`lastIndexOf` = -1) contributes nothing.
      for (const line of raw.slice(0, raw.lastIndexOf('\n') + 1).split('\n').filter(Boolean)) {
        out.push(JSON.parse(line));
      }
    }
    return out;
  }

  function metricSequence(world, to) {
    return metricLines(world).filter((line) => line.to === to).map((line) => line.jobId);
  }

  function trainDirFor(world, jobId) {
    return path.join(world.repo, '.worktrees', `land-${jobId}`);
  }

  // Basenames only: on macOS `os.tmpdir()` is /var/... while git prints the resolved /private/var/...
  // `land-warm` is left out: the warm plan keeps that ONE reusable checkout alive by design
  // (lib/landing/warm.js), so it is never a leaked train worktree.
  function worktreeNames(world) {
    return runOk(world.repo, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => path.basename(line.slice('worktree '.length).trim()))
      .filter((name) => name !== 'land-warm')
      .sort();
  }

  // --- driving the CLI ---------------------------------------------------------------------------

  function landEnv(world, extra) {
    return gitEnv({
      ...(world && world.sentinelDir ? { LAND_SENTINEL_DIR: world.sentinelDir } : {}),
      // No CTM session by default: every child is its own session, so the duplicate check never
      // fires by accident (set explicitly by the test).
      CTM_SESSION_ID: '',
      // Runner lifetime: lib/landing/runner-launch.js hands a runner to a
      // transient `systemd-run --user --scope` unit whenever INVOCATION_ID is set — systemd sets it
      // for a unit's own processes, and a gate run inside ctm.service exports it to every descendant,
      // this test process included. A scratch world must never ask the HOST's user manager for a unit,
      // so it is cleared here, BEFORE `extra`: a test that wants the scope branch sets it back
      // explicitly (and injects the launch rather than creating a real unit).
      INVOCATION_ID: '',
      // `land submit` starts its runner as a DETACHED child, so the runner is re-parented to pid
      // 1 the moment the submit process exits. `tests/env-guard.js` — the herd-preventing watchdog
      // preloaded into every test child — treats exactly that as an orphan and exits 75 within its
      // interval, which would make every job here unreachable after ~2 s. Its remote interval is the
      // documented test seam (tests/env-guard.js): push it far past the life of a test file so the
      // queue's own on-demand runner can be observed doing real work. This changes nothing the guard
      // exists for: the queue's runner is bounded by the job, not by the harness.
      CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
      // The same reason covers the guard's START-UP check (lib-test-parent-watchdog orphanedAtStart):
      // a runner whose recorded spawner (CTM_TEST_SPAWNER_PID, the submit process) has already exited
      // when it loads exits 75 before claiming the lease, and no interval reaches that. So the land
      // children get no env-guard preload at all; the network guard and exit tripwire stay. One shared
      // helper (tests/helpers/detached-fixture-env.js) so this fixture and its siblings cannot drift.
      NODE_OPTIONS: detachedFixtureNodeOptions(),
      // Land-first is ON in source, so a world that says nothing about it would never gate anything —
      // and the legacy fixtures here assert gate-first/proof behaviour. Off by default; a land-first
      // test passes `LAND_FIRST: '1'` in `extra`.
      LAND_FIRST: '0',
      // The warm plan is ON in source and moves one reusable `land-warm` checkout after
      // every landing; these worlds assert the queue's own worktrees, so it is off here (the warm
      // path is covered by tests/landing-warm.test.js). A case that wants it passes LAND_WARM: '1'.
      LAND_WARM: '0',
      // The trust read this child performs, served by the fixture's loopback CTM.
      ...trustEnv(),
      ...(extra || {}),
    });
  }

  function startLand(world, cwd, args, extra) {
    const child = spawn(process.execPath, [LAND, ...args], {
      cwd, env: landEnv(world, extra), stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    const sink = { out: '', err: '', lines: [] };
    let buffered = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      sink.out += chunk;
      buffered += chunk;
      let index = buffered.indexOf('\n');
      while (index !== -1) {
        sink.lines.push(buffered.slice(0, index));
        buffered = buffered.slice(index + 1);
        index = buffered.indexOf('\n');
      }
    });
    child.stderr.on('data', (chunk) => {
      sink.err += chunk;
      const known = detachedRunnerPids.get(world.sentinelDir) || new Set();
      for (const match of sink.err.matchAll(/\brunner (\d+) started\b/g)) {
        known.add(Number(match[1]));
      }
      detachedRunnerPids.set(world.sentinelDir, known);
    });
    const done = new Promise((resolve) => {
      child.on('exit', (code, signal) => {
        children.delete(child);
        resolve({ code, signal, out: sink.out, err: sink.err, lines: sink.lines });
      });
    });
    return { child, sink, done };
  }

  async function landAsync(world, cwd, args, extra) {
    return startLand(world, cwd, args, extra).done;
  }

  function landSync(world, cwd, args, extra) {
    return spawnSync(process.execPath, [LAND, ...args], {
      cwd, env: landEnv(world, extra), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
  }

  // The CLI writes progress to stderr and exactly one payload line to stdout.
  function payloadOf(result) {
    const text = result.out === undefined ? result.stdout : result.out;
    const line = String(text || '').split('\n').map((value) => value.trim()).filter(Boolean).pop();
    assert.ok(line, `expected a JSON payload, got stdout=${JSON.stringify(text)} stderr=${JSON.stringify(result.err)}`);
    return JSON.parse(line);
  }

  // `land submit` (without --wait) exits 0 — the submit succeeded. The JOB's outcome maps to an
  // exit code only through `land wait <jobId>`: 0 landed · 1 failed/blocked · 75 timeout.
  function waitFor(world, cwd, jobId) {
    return landSync(world, cwd, ['wait', jobId]);
  }

  // --- waiting on the queue, not on the clock -------------------------------------------------------

  function pidAlive(pid) {
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch (error) {
      /* expected: ESRCH — the process is gone, which is exactly what the caller waits for */
      return false;
    }
  }

  // Since `land submit` returns immediately (it starts a detached runner instead of draining), every
  // case waits on the job FILE, never on the submit process.
  async function waitTerminal(world, jobId, timeoutMs = 60000) {
    return waitUntil(() => {
      const job = jobs(world).find((candidate) => candidate.id === jobId);
      // A held job is settled for a waiter (see waitAllTerminal).
      return job && (TERMINAL.includes(job.state) || Boolean(job.hold)) ? job : null;
    }, timeoutMs, `job ${jobId} to reach a terminal state or a hold`);
  }

  async function waitAllTerminal(world, timeoutMs = 120000) {
    return waitUntil(() => {
      const all = jobs(world);
      // A HELD job (state 'queued' + `hold`) is settled for a waiter —
      // the queue stopped on it and told its submitter; nothing further happens until they act.
      return all.length > 0 && all.every((job) => TERMINAL.includes(job.state) || Boolean(job.hold)) ? all : null;
    }, timeoutMs, 'every job to reach a terminal state or a hold');
  }

  // The lease file is the only honest "the runner is done" signal: a live runner that has just taken
  // its last job still counts as busy. Used before a resubmit so the test never races the runner's
  // exit (and never inherits `runner: 'other'` from a runner with nothing left to do).
  function leasePathOf(world) {
    return path.join(landingDir(world), 'runner', 'lease', 'owner.json');
  }

  async function waitNoRunner(world, timeoutMs = 60000) {
    await waitUntil(() => !fs.existsSync(leasePathOf(world)), timeoutMs, 'the runner to release the lease');
  }

  // Hold the runner lease with a LIVE pid (the test process itself), so `land
  // submit` sees a live holder and reports `runner: 'other'` — it never spawns a runner, so the job it
  // writes stays `queued`. This is the only deterministic way to observe the re-tip path: a spawned
  // runner takes the job to `in_progress` (the chained path) the moment it looks.
  function holdLease(world, pid = process.pid) {
    const dir = path.join(landingDir(world), 'runner', 'lease');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'owner.json'), `${JSON.stringify({
      contract: 1,
      pid,
      token: 'test-hold',
      host: 'test',
      jobId: null,
      startedAt: queue.nowIso(),
      heartbeatAt: queue.nowIso(),
      caps: ['stop'],
    })}\n`);
  }

  // Advance `refs/heads/main` by ONE commit without checking it out: commit on a scratch branch in a
  // scratch worktree, then move the ref with `update-ref`. The queue's own world leaves the target
  // detached, so it has to land through the compare-and-swap.
  function advanceTarget(world, file, content, message) {
    scratchCount += 1;
    const branch = `park-${scratchCount}`;
    const dir = path.join(world.dir, branch);
    runOk(world.repo, ['worktree', 'add', '-q', '-b', branch, dir, 'main']);
    fs.writeFileSync(path.join(dir, file), content);
    runOk(dir, ['add', '-A']);
    runOk(dir, ['commit', '-qm', message]);
    const sha = runOk(dir, ['rev-parse', 'HEAD']).trim();
    runOk(world.repo, ['update-ref', 'refs/heads/main', sha]);
    runOk(world.repo, ['worktree', 'remove', '--force', dir]);
    return sha;
  }

  // --- Batch helpers -------------------------------

  function treeOf(repo, rev) {
    return runOk(repo, ['rev-parse', `${rev}^{tree}`]).trim();
  }

  function windowFile(world) {
    return path.join(landingDir(world), 'window.json');
  }

  // The window is persisted state. Seeding it is what makes a batch case deterministic — there is
  // no way to ask for "a window of 8" through the CLI, and the default is the serial 1.
  function seedWindow(world, size) {
    state.writeJsonAtomic(windowFile(world), { contract: state.CONTRACT, size });
  }

  function readWindowSize(world) {
    return JSON.parse(fs.readFileSync(windowFile(world), 'utf8')).size;
  }

  // Metrics rows that carry `event` — the batch telemetry, one per gated batch.
  function batchRows(world) {
    return metricLines(world).filter((line) => line.event === 'batch');
  }

  // The batch's row is written by the RUNNER, a detached process: a case that waits on the members' job
  // files can see them `landed` a moment before the row is appended (the runner does the two writes back
  // to back, and under load that gap is tens of milliseconds — a 5 ms poll finds it). A case that
  // asserts on the row waits for the row, exactly as it waits on a job file rather than on the clock.
  async function waitBatchRows(world, count, timeoutMs = 30000) {
    return waitUntil(() => {
      const rows = batchRows(world);
      return rows.length >= count ? rows : null;
    }, timeoutMs, `${count} batch metrics row(s)`);
  }

  function refusalRows(world) {
    return metricLines(world).filter((line) => line.event === 'refused');
  }

  // A runnable job, enqueued through the queue itself — the exact record `land submit` writes,
  // without starting a runner. This is the only way to have N jobs in the queue before the runner's
  // FIRST `takeNextBatch`: a runner started by the first submit takes whatever it can see at that
  // moment, and a batch of N needs all N to be there when it looks.
  //
  // `submittedBy.cwd` is the main worktree (the runner's own cwd), so `submitterWorkdir` resolves and
  // nothing has to be registered on disk.
  function seedJob(world, { id, branch, tip, session = null, title = null, atMs = Date.now() }) {
    const job = {
      contract: 1,
      id: id || queue.newJobId(atMs),
      repo: path.join(world.repo, '.git'),
      branch,
      tip,
      title: title || `${branch}: seeded`,
      submittedBy: { session, pid: process.pid, cwd: world.repo },
      state: 'queued',
      reason: null,
      priority: 'normal',
      priorityHistory: [],
      preemptions: 0,
      base: null,
      train: null,
      tree: null,
      verdict: null,
      conflictPaths: [],
      conflictPreview: null,
      overlapWithTarget: [],
      policySource: 'refs/heads/main',
      runnerPid: null,
      timestamps: { queued: queue.nowIso(atMs) },
      gateLog: null,
    };
    queue.enqueue(landingDir(world), job);
    return job;
  }

  // The proof the author's own commit gate would have written — the branch's tree against its
  // parent's tree, under the gates hash the runner computes for the same committed policy. Written
  // straight into the queue's proof store, which is what `land record-proof` does.
  function recordProofFor(world, commit, planBase) {
    const gates = loadTargetLandingConfig(world.repo).gates;
    return proof.recordProof(landingDir(world), {
      tree: treeOf(world.repo, commit),
      planBaseTree: treeOf(world.repo, planBase),
      gatesHash: gatesHash(gates),
      verdict: 'PASS',
      source: 'commit',
      commit,
      seconds: 1,
      at: new Date().toISOString(),
      logPath: path.join(world.dir, 'pass.log'),
      selection: null,
    });
  }

  // A branch off the world's base adding one file, with the commit message that becomes the job title.
  function branchWith(repo, name, file, content) {
    return makeBranch(repo, name, { [file]: content }, `${name}: add ${file}`);
  }

  function escapeRe(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // ChildProcess handles name this registry's direct children. Join their exit
  // events before allowing file-level teardown to inspect detached fixture work.
  async function killChildren() {
    const pending = [...children];
    await Promise.all(pending.map(async (child) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }));
    children.clear();
  }

  // Job terminality precedes the runner's final queue/lease writes. Release only
  // our sentinel gates, then require native death of every recorded writer before
  // removing its scratch tree. Unknown observations never authorize removal.
  function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      await killChildren();
      for (const dir of tmpDirs) {
        const world = { sentinelDir: path.join(dir, 'sentinel') };
        if (fs.existsSync(world.sentinelDir)) releaseGates(world);
      }
      for (const dir of tmpDirs) {
        const world = { sentinelDir: path.join(dir, 'sentinel') };
        await waitForCondition(async () => {
          const pids = new Set(detachedRunnerPids.get(world.sentinelDir) || []);
          for (const name of ['runner-pids.txt', 'gate-pids.txt', 'grandchild-pid']) {
            const raw = readSentinel(world, name);
            if (raw && !raw.endsWith('\n')) return false;
            for (const line of raw.split('\n').filter(Boolean)) {
              const pid = Number(line);
              if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) pids.add(pid);
            }
          }
          for (const pid of pids) {
            if ((await sampleProcessBirth(pid)).state !== 'dead') return false;
          }
          return true;
        }, { label: `recorded landing fixture processes to exit (${path.basename(dir)})` });
        fs.rmSync(dir, { recursive: true, force: true });
      }
      tmpDirs.length = 0;
    })();
    return cleanupPromise;
  }

  return {
    CTM_ROOT,
    LAND,
    SENTINEL,
    IDENTITY,
    TERMINAL,
    mkTmp,
    gitEnv,
    runOk,
    delay,
    waitUntil,
    initRepo,
    mkWorld,
    mkFreshRepo,
    makeBranch,
    commitFile,
    addWorktree,
    sentinelPath,
    readSentinel,
    gateCount,
    gateLines,
    gateFields,
    runnerPids,
    releaseGates,
    landingDir,
    jobs,
    jobsByArrival,
    jobById,
    queueOrder,
    metricLines,
    metricSequence,
    trainDirFor,
    worktreeNames,
    landEnv,
    startLand,
    landAsync,
    landSync,
    payloadOf,
    waitFor,
    pidAlive,
    waitTerminal,
    waitAllTerminal,
    leasePathOf,
    waitNoRunner,
    holdLease,
    advanceTarget,
    treeOf,
    windowFile,
    seedWindow,
    readWindowSize,
    batchRows,
    waitBatchRows,
    refusalRows,
    seedJob,
    recordProofFor,
    branchWith,
    escapeRe,
    killChildren,
    cleanup,
  };
}

// The ONE line a fixture that builds its OWN scratch repos needs before it loads the
// repo-local policy IN PROCESS — it pins this process's trust reader to the directories it made. (The
// same fixture passes `trustEnv()` to the `bin/land.js` children it spawns.) Both exist for files that
// do not go through `createWorldRegistry()`.
function trustRepos(dirs) {
  for (const dir of [].concat(dirs || [])) trustRepo(dir);
}

module.exports = {
  createWorldRegistry,
  // The loopback CTM address every `bin/land.js` child needs (`CTM_API_BASE_URL`),
  // exported so a fixture that spawns the CLI with its own env builder can add it without copying the
  // server. See the trust section at the top of this file.
  trustEnv,
  trustRepos,
};
