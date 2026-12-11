'use strict';

// The one
// integration-tier half of bin/worker-trial-lib.js's test coverage -- pollWorkerStatus
// driven against a REAL HTTP server on a leased port (tests/helpers/server-fixture.js
// pickPort), rather than a stubbed in-process fetchStatus. Split out
// of tests/worker-trial-runner.test.js (which covers everything else -- arg parsing,
// results rendering, the stubbed poll loop) because tools/tier-placement-lint.js classifies
// any real `.listen()` as integration-shaped (binds-real-port-listen) and its baseline is
// a ratchet that must never grow. Never delegates for real -- no network to a live
// /ctm-dev instance, no paid API usage.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFileSync, spawn } = require('node:child_process');

const { pickPort } = require('../tests/helpers/server-fixture');
const lib = require('../bin/worker-trial-lib');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { testFetch } = require('../../../tools/test-http');

// Trial runner --parallel N:
// drives bin/worker-trial.sh's own `_dispatch_combos*` functions -- real bash, real
// subprocess -- with a FAKE `_run_one_combo` (no git worktree, no delegate/poll HTTP,
// no paid API usage) so the concurrency scheduling itself (bounded by --parallel,
// failing combos never blocking siblings, serial default byte-for-byte unchanged) is
// exercised as real bash execution rather than re-implemented in JS. `source`s the
// script (the sourcing guard at its bottom skips `_main` unless BASH_SOURCE[0] == $0,
// i.e. unless it is executed directly) to get every function definition without
// running a real trial.
const WORKER_TRIAL_SH = path.join(__dirname, '..', 'bin', 'worker-trial.sh');

function _git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: sanitizedGitEnv(),
  });
}

async function _progressGit(cwd, args) {
  try {
    return _git(cwd, ...args);
  } catch (error) {
    if (args[0] === 'rev-parse') return Buffer.alloc(0); // Expected for the fixture's unborn HEAD.
    throw error;
  }
}

// a `git` shim on PATH that records each argv (one line, one write, in plain sh so no per-call process start counts against a 3 s git timeout) and execs the real git,
// so a test can assert what a read-only wrapper really spawned.
function installGitArgvShim(t, tmpPrefix) {
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  const log = path.join(dir, 'argv.log');
  fs.writeFileSync(path.join(dir, 'git'),
    '#!/bin/sh\nl=; for a in "$@"; do l="$l$a\t"; done\nprintf \'%s\\n\' "$l" >> "' + log + '"\nexec "' + realGit + '" "$@"\n',
    { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = dir + path.delimiter + savedPath;
  t.after(() => { process.env.PATH = savedPath; fs.rmSync(dir, { recursive: true, force: true }); });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.replace(/\t$/, '').split('\t')) : []);
}

function _makeGitRepo(t, { commitInitial = true } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-progress-git-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  _git(cwd, 'init', '-q');
  _git(cwd, 'config', 'user.email', 'worker-progress@example.test');
  _git(cwd, 'config', 'user.name', 'Worker Progress Test');
  if (commitInitial) {
    fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'base\n');
    fs.writeFileSync(path.join(cwd, 'rename-old.txt'), 'rename me\n');
    fs.writeFileSync(path.join(cwd, 'line\nname\tfile.txt'), 'before\n');
    fs.writeFileSync(path.join(cwd, 'image.bin'), Buffer.from([0, 1, 2]));
    _git(cwd, 'add', '--all');
    _git(cwd, 'commit', '-qm', 'initial');
  }
  return cwd;
}

function _runTrialWithFakeCli(t, { route = 'route-safe', delegateJson, pollJson } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-trial-cleanup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  _git(source, 'init', '-q');
  _git(source, 'config', 'user.email', 'trial@example.test');
  _git(source, 'config', 'user.name', 'Trial Test');
  fs.writeFileSync(path.join(source, 'tracked.txt'), 'base\n');
  _git(source, 'add', '--all');
  _git(source, 'commit', '-qm', 'initial');
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, '# Trial brief without live test commands\n');
  const outDir = path.join(root, 'out');
  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(fakeBin);
  const fakeNode = path.join(fakeBin, 'node');
  fs.writeFileSync(fakeNode, [
    '#!/bin/sh',
    'if [ "$2" = "delegate" ]; then printf \'%s\\n\' "$TRIAL_FAKE_DELEGATE"; exit 0; fi',
    'if [ "$2" = "poll" ]; then printf \'%s\\n\' "$TRIAL_FAKE_POLL"; exit 0; fi',
    'exec "$TRIAL_REAL_NODE" "$@"',
    '',
  ].join('\n'));
  fs.chmodSync(fakeNode, 0o755);
  const stdout = execFileSync('bash', [WORKER_TRIAL_SH,
    '--brief', brief, '--routes', `${route}:model-x`, '--worktree', source,
    '--out', outDir, '--port', '9999', '--timeout', '1',
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      TRIAL_REAL_NODE: process.execPath,
      TRIAL_FAKE_DELEGATE: delegateJson,
      TRIAL_FAKE_POLL: pollJson,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const resultFile = fs.readdirSync(outDir).find((name) => /^worker-trial-.*\.json$/.test(name));
  return { source, outDir, stdout, result: JSON.parse(fs.readFileSync(path.join(outDir, resultFile), 'utf8')) };
}

function _runDispatch({ briefNames, routes, parallel, jobDurationMs = 250, failBriefName = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-trial-dispatch-'));
  const logPath = path.join(dir, 'calls.log');
  fs.writeFileSync(logPath, '');
  const briefPaths = briefNames.map((name) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, '# fake brief -- no Test: line needed, _run_one_combo is faked\n');
    return p;
  });
  const failBriefPath = failBriefName ? path.join(dir, failBriefName) : '';
  const briefsJson = JSON.stringify(briefPaths);
  const routesJson = JSON.stringify(routes);
  const sleepSec = (jobDurationMs / 1000).toFixed(3);
  const script = [
    'set -euo pipefail',
    `source "${WORKER_TRIAL_SH}"`,
    '_run_one_combo() {',
    '  local brief="$1" slug="$2" tests="$3" alias="$4" model="$5"',
    '  local start end',
    '  start="$(node -e \'process.stdout.write(String(Date.now()))\')"',
    `  printf 'start\\t%s\\t%s\\n' "$brief" "$start" >> "${logPath}"`,
    `  sleep ${sleepSec}`,
    '  end="$(node -e \'process.stdout.write(String(Date.now()))\')"',
    `  printf 'end\\t%s\\t%s\\n' "$brief" "$end" >> "${logPath}"`,
    `  if [ "$brief" = "${failBriefPath}" ]; then return 1; fi`,
    '  return 0',
    '}',
    'RUN_COUNT=0',
    `_dispatch_combos '${briefsJson}' '${routesJson}' '${parallel}'`,
    `printf 'runcount\\t%s\\n' "$RUN_COUNT" >> "${logPath}"`,
  ].join('\n');

  execFileSync('bash', ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'] });

  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
  fs.rmSync(dir, { recursive: true, force: true });
  return { lines, briefPaths };
}

describe('worker-trial-lib: pollWorkerStatus against a real stubbed HTTP server', () => {
  it('polls a leased-port HTTP server through starting -> working -> report_ready', async () => {
    const { port, server: preboundServer } = await pickPort();
    // pickPort() may hand back an already-bound probe socket (H-8: never leave a leased
    // port idle) -- close it immediately before this stub binds the same port.
    if (preboundServer) await new Promise((resolve, reject) => preboundServer.close((err) => (err ? reject(err) : resolve())));

    const sequence = ['starting', 'working', 'report_ready'];
    let call = 0;
    const server = http.createServer((req, res) => {
      const status = sequence[Math.min(call, sequence.length - 1)];
      call += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status, report_present: status === 'report_ready', report_provisional: false, exitCode: status === 'report_ready' ? 0 : null, identity: 'marked' }));
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

    try {
      const statusUrl = `http://127.0.0.1:${port}/api/sessions/fake-id/worker-status`;
      // no timeoutMs override -- pollWorkerStatus defaults to 900 s (bin/worker-trial-lib.js:293),
      // and the stub answers every fetch with no real sleep, so the deadline is never this case's subject.
      const result = await lib.pollWorkerStatus({
        fetchStatus: async () => {
          const res = await testFetch(statusUrl);
          return res.json();
        },
        intervalMs: 1,
        sleep: async () => {},
      });
      assert.equal(result.status, 'report_ready');
      assert.equal(result.timedOut, false);
      assert.equal(result.lastResult.report_present, true);
      assert.equal(call, sequence.length);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// The caller door: _cliDelegate is the operator CLI behind
// worker-trial.sh's delegate leg. Since the delegate route requires BOTH the runtime
// bearer and a live caller id, so this drive-through asserts the CLI now sends them over
// the wire exactly like the Memda stdio proxy: `Authorization: Bearer <token>` from the
// subprocess env, `parent_agent_session_id` from --parent (here) or the env fallbacks
// (unit-covered in tests/worker-trial-runner.test.js buildCallerIdentity). Drives the real
// CLI via a child process (`node bin/worker-trial-lib.js delegate ...`) so the argv
// parsing, env plumbing, header construction, and the printed JSON (including a 401's
// next_step) are all exercised end-to-end; the token never appears in the child's stdout.
// The child is spawned ASYNC (node:child_process spawn, never execFileSync): the parent
// process IS the HTTP server this test drives the CLI against, and a *sync* spawn blocks
// the parent's event loop -- the kernel would accept the child's TCP connection but the
// request handler could never run, so undici would stall in headers-timeout until the
// runner's 300 s file budget killed the whole attempt. Async spawn lets the server answer while the
// test awaits the child's exit; a kill timer (H-2: named constant, not a hardcoded
// literal) guards against any future stall.
const DELEGATE_CLI_STALL_GUARD_MS = 20 * 1000;
// The CLI child must see ONLY the runtime token a case passes in `tokenEnv`, never the ambient one of
// the shell that ran the test (server-fixture.js SESSION_CREDENTIAL_ENV_KEYS states why).
function withoutSessionCredentials(env) {
  const out = { ...env };
  for (const key of require('../tests/helpers/server-fixture').SESSION_CREDENTIAL_ENV_KEYS) delete out[key];
  return out;
}

function _spawnDelegateCli({ port, parent, tokenEnv = {} }) {
  const child = spawn(process.execPath, [
    path.join(__dirname, '..', 'bin', 'worker-trial-lib.js'),
    'delegate',
    '--port', String(port),
    '--brief-path', '/wt/brief.md',
    '--cwd', '/wt',
    '--route', 'trial-route',
    '--model', 'trial-model',
    '--parent', parent,
  ], { env: { ...withoutSessionCredentials(process.env), ...tokenEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`delegate CLI stalled for ${DELEGATE_CLI_STALL_GUARD_MS}ms -- stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`));
    }, DELEGATE_CLI_STALL_GUARD_MS);
    timer.unref();
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, done };
}

describe('worker-trial-lib: _cliDelegate sends the runtime bearer and the caller id', () => {
  it('POSTs with the Authorization header and parent_agent_session_id', async () => {
    const { port, server: preboundServer } = await pickPort();
    if (preboundServer) await new Promise((resolve, reject) => preboundServer.close((err) => (err ? reject(err) : resolve())));

    const RUNTIME_TOKEN = 'trial-runtime-token-f1a1';
    let sawAuthorization = null;
    let sawBody = null;
    let calls = 0;
    const server = http.createServer((req, res) => {
      calls += 1;
      sawAuthorization = req.headers.authorization || null;
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        sawBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ctm_session_id: 'worker-f1a1', parent_resolution: 'live' }));
      });
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

    try {
      const { done } = _spawnDelegateCli({ port, parent: 'lead-live-f1a1', tokenEnv: { CTM_TOKEN: RUNTIME_TOKEN } });
      const { code, stdout, stderr } = await done;

      assert.equal(code, 0, `delegate CLI exited ${code}: ${stderr}`);
      assert.equal(calls, 1);
      assert.equal(sawAuthorization, `Bearer ${RUNTIME_TOKEN}`);
      assert.equal(sawBody.parent_agent_session_id, 'lead-live-f1a1');
      assert.equal(sawBody.brief_path, '/wt/brief.md');
      assert.equal(sawBody.route, 'trial-route');
      const printed = JSON.parse(stdout.trim());
      assert.equal(printed.httpStatus, 201);
      assert.equal(printed.ctm_session_id, 'worker-f1a1');
      // The token is never echoed in the CLI's own output.
      assert.ok(!stdout.includes(RUNTIME_TOKEN));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('sends no Authorization header when no runtime token env exists, and prints the door\'s 401 refusal with next_step', async () => {
    const { port, server: preboundServer } = await pickPort();
    if (preboundServer) await new Promise((resolve, reject) => preboundServer.close((err) => (err ? reject(err) : resolve())));

    const NEXT_STEP = 'This route needs the CTM runtime bearer; call it through the Memda MCP tools, not directly.';
    let sawAuthorization = 'unset';
    const server = http.createServer((req, res) => {
      sawAuthorization = req.headers.authorization || null;
      // Mirrors the caller door's real 401 body (lib/api/sessions.js requireRuntimeBearer).
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'caller_unauthenticated', next_step: NEXT_STEP }));
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

    try {
      // No runtime token in the child env -> buildCallerIdentity yields '' -> the CLI
      // sends NO Authorization header (asserted below), the door refuses, and the CLI's
      // printed JSON carries the server's error + next_step so the operator sees it.
      const { done } = _spawnDelegateCli({ port, parent: 'lead-live-f1a1', tokenEnv: { CTM_TOKEN: undefined } });
      const { code, stdout, stderr } = await done;

      assert.equal(code, 0, `delegate CLI exited ${code}: ${stderr}`);
      assert.equal(sawAuthorization, null);
      const printed = JSON.parse(stdout.trim());
      assert.equal(printed.httpStatus, 401);
      assert.equal(printed.error, 'caller_unauthenticated');
      assert.equal(printed.next_step, NEXT_STEP);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('worker-trial.sh: _dispatch_combos --parallel scheduling (real bash, fake _run_one_combo)', () => {
  it('--parallel 2 with 3 briefs on one route: at most 2 run concurrently, all 3 land', () => {
    const { lines } = _runDispatch({
      briefNames: ['b1.md', 'b2.md', 'b3.md'],
      routes: [{ alias: 'r1', model: 'm1' }],
      parallel: 2,
      jobDurationMs: 250,
    });

    const starts = lines.filter((l) => l[0] === 'start');
    const ends = lines.filter((l) => l[0] === 'end');
    assert.equal(starts.length, 3, 'all 3 combos started');
    assert.equal(ends.length, 3, 'all 3 combos finished');

    // Max concurrency: at every instant, count starts that have happened minus ends
    // that have happened so far; that count must never exceed --parallel.
    const events = [
      ...starts.map((l) => ({ t: Number(l[2]), delta: 1 })),
      ...ends.map((l) => ({ t: Number(l[2]), delta: -1 })),
    ].sort((a, b) => a.t - b.t);
    let running = 0;
    let maxRunning = 0;
    for (const e of events) {
      running += e.delta;
      maxRunning = Math.max(maxRunning, running);
    }
    assert.ok(maxRunning <= 2, `expected at most 2 concurrent, saw ${maxRunning}`);
    assert.ok(maxRunning >= 2, `expected --parallel 2 to actually overlap, saw ${maxRunning}`);

    const runcount = lines.find((l) => l[0] === 'runcount');
    assert.equal(runcount[1], '3');
  });

  it('a failing combo does not block its siblings under --parallel', () => {
    const { lines, briefPaths } = _runDispatch({
      briefNames: ['ok1.md', 'fail.md', 'ok2.md'],
      routes: [{ alias: 'r1', model: 'm1' }],
      parallel: 3,
      jobDurationMs: 100,
      failBriefName: 'fail.md',
    });
    const ends = lines.filter((l) => l[0] === 'end').map((l) => l[1]);
    assert.equal(ends.length, 3, 'the failing combo still ran to completion and the other two were never blocked');
    assert.deepEqual(new Set(ends), new Set(briefPaths));
  });

  it('--parallel absent (1) runs strictly serially: each combo starts only after the previous one ends', () => {
    const { lines } = _runDispatch({
      briefNames: ['b1.md', 'b2.md', 'b3.md'],
      routes: [{ alias: 'r1', model: 'm1' }],
      parallel: 1,
      jobDurationMs: 100,
    });
    const starts = lines.filter((l) => l[0] === 'start').map((l) => Number(l[2]));
    const ends = lines.filter((l) => l[0] === 'end').map((l) => Number(l[2]));
    assert.equal(starts.length, 3);
    assert.equal(ends.length, 3);
    // Serial: brief N+1's start must be at/after brief N's end (both arrays are
    // already in dispatch order since the fake appends in call order under --parallel 1).
    for (let i = 1; i < starts.length; i += 1) {
      assert.ok(starts[i] >= ends[i - 1], `combo ${i} started before combo ${i - 1} ended`);
    }
  });
});

describe('captureWorkerProgress: real temporary git workspaces', () => {
  it('returns known zero for the first and unchanged snapshots, then observes a Bash-style tracked edit and untracked file', async (t) => {
    const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
    const cwd = _makeGitRepo(t);
    let atMs = 100;
    const first = await captureWorkerProgress(cwd, { now: () => atMs++ });
    assert.deepEqual({
      filesChanged: first.filesChanged, linesAdded: first.linesAdded, linesRemoved: first.linesRemoved,
      untrackedFiles: first.untrackedFiles,
    }, { filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0 });
    const unchanged = await captureWorkerProgress(cwd, { now: () => atMs++ });
    assert.equal(unchanged.fingerprint, first.fingerprint);
    assert.notEqual(unchanged.atMs, first.atMs);

    fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'base\nadded through shell\n');
    assert.match(_git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all').toString('utf8'), /tracked\.txt/);
    const trackedEdit = await captureWorkerProgress(cwd, { now: () => atMs++, runGit: (args) => _progressGit(cwd, args) });
    assert.match(_git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all').toString('utf8'), /tracked\.txt/);
    assert.equal(trackedEdit.filesChanged, 1, JSON.stringify(trackedEdit));
    assert.equal(trackedEdit.linesAdded, 1);
    assert.equal(trackedEdit.linesRemoved, 0);
    assert.notEqual(trackedEdit.fingerprint, first.fingerprint);

    fs.writeFileSync(path.join(cwd, 'untracked name\nwith newline.txt'), 'new file\n');
    const withUntracked = await captureWorkerProgress(cwd, { now: () => atMs++, runGit: (args) => _progressGit(cwd, args) });
    assert.equal(withUntracked.filesChanged, 2);
    assert.equal(withUntracked.untrackedFiles, 1);
    assert.equal(withUntracked.linesAdded, null, 'untracked contents are not read to invent line counts');
    assert.equal(withUntracked.linesRemoved, null);
    assert.notEqual(withUntracked.fingerprint, trackedEdit.fingerprint);
  });

  it('every git call is read-only and passes --no-optional-locks; a stale index gains no index.lock', async (t) => {
    const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
    const cwd = _makeGitRepo(t);
    const lock = path.join(cwd, '.git', 'index.lock');
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(path.join(cwd, 'tracked.txt'), old, old); // stale stat info: a plain `git status` would refresh the index
    const readArgv = installGitArgvShim(t, 'ctm-wp-shim-');
    assert.equal(fs.existsSync(lock), false);
    await captureWorkerProgress(cwd, { now: () => 1 });
    assert.equal(fs.existsSync(lock), false);
    const argvs = readArgv();
    assert.ok(argvs.length >= 3, JSON.stringify(argvs));
    for (const a of argvs) {
      const sub = a.findIndex((x) => !x.startsWith('-') && x !== cwd);
      assert.ok(a.indexOf('--no-optional-locks') >= 0 && a.indexOf('--no-optional-locks') < sub, JSON.stringify(a));
      assert.ok(['status', 'diff', 'rev-parse'].includes(a[sub]), JSON.stringify(a));
    }
  });

  it('handles an unborn repository with staged files', async (t) => {
    const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
    const cwd = _makeGitRepo(t, { commitInitial: false });
    fs.writeFileSync(path.join(cwd, 'staged.txt'), 'one\ntwo\n');
    _git(cwd, 'add', 'staged.txt');
    const result = await captureWorkerProgress(cwd, { now: () => 200, runGit: (args) => _progressGit(cwd, args) });
    assert.equal(result.filesChanged, 1);
    assert.equal(result.linesAdded, 2);
    assert.equal(result.linesRemoved, 0);
    assert.equal(result.untrackedFiles, 0);
    assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(result.error, undefined);
  });

  it('changes the fingerprint when the same tracked path receives a second same-size edit', async (t) => {
    const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
    const cwd = _makeGitRepo(t);
    fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'same\n');
    const first = await captureWorkerProgress(cwd, { runGit: (args) => _progressGit(cwd, args) });
    fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'diff\n');
    const second = await captureWorkerProgress(cwd, { runGit: (args) => _progressGit(cwd, args) });
    assert.equal(first.filesChanged, 1);
    assert.equal(second.filesChanged, 1);
    assert.notEqual(second.fingerprint, first.fingerprint, 'workspace fingerprint reflects same-path content changes');
  });

  it('parses odd path and rename records while keeping binary numstat unknown', async (t) => {
    const { captureWorkerProgress } = require('../lib/session-create/worker-progress');
    const cwd = _makeGitRepo(t);
    fs.writeFileSync(path.join(cwd, 'line\nname\tfile.txt'), 'after\nadded\n');
    fs.writeFileSync(path.join(cwd, 'image.bin'), Buffer.from([0, 1, 2, 3]));
    _git(cwd, 'mv', 'rename-old.txt', 'rename-new.txt');
    const result = await captureWorkerProgress(cwd, { now: () => 300, runGit: (args) => _progressGit(cwd, args) });
    assert.equal(result.filesChanged, 3);
    assert.equal(result.untrackedFiles, 0);
    assert.equal(result.linesAdded, null);
    assert.equal(result.linesRemoved, null);
    assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
  });
});

describe('worker-trial.sh: delegation uncertainty and scratch containment', () => {
  const timeout = JSON.stringify({
    status: 'timeout', timedOut: true, expectedGeneration: 1,
    lastResult: { status: 'working', generation: 1, exitCode: null },
    turnInfo: { turns: 0 },
  });

  it('keeps an accepted worker worktree under the scratch root even for traversal-shaped route ids', (t) => {
    const route = '../../../escaped-route';
    const delegate = JSON.stringify({ httpStatus: 201, ctm_session_id: 'worker-id', agent_session_id: 'provider-id', report_path: '/tmp/worker.md', generation: 1 });
    const run = _runTrialWithFakeCli(t, { route, delegateJson: delegate, pollJson: timeout });
    const entry = run.result.entries[0];
    const relative = path.relative(run.outDir, entry.preservedWorktreePath);
    assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    assert.ok(fs.existsSync(entry.preservedWorktreePath), 'the accepted but unexited worker checkout remains available');
  });

  it('preserves the checkout when the delegate transport outcome is unknown', (t) => {
    const run = _runTrialWithFakeCli(t, {
      delegateJson: JSON.stringify({ httpStatus: 0, error: 'delegate_cli_error', detail: 'no response' }),
      pollJson: timeout,
    });
    // A failed CLI transport has no accepted session id to poll, so this is exercised
    // through the result receipt rather than starting a fake worker status request.
    const entry = run.result.entries[0];
    assert.ok(entry.preservedWorktreePath, JSON.stringify(entry));
    assert.ok(fs.existsSync(entry.preservedWorktreePath));
    assert.equal(entry.afterTestsStatus, 'not_run_delegate_uncertain');
  });

  it('cleans the checkout after a definite 4xx delegate refusal', (t) => {
    const run = _runTrialWithFakeCli(t, {
      delegateJson: JSON.stringify({ httpStatus: 400, error: 'route_unknown', detail: 'route does not exist' }),
      pollJson: timeout,
    });
    const entry = run.result.entries[0];
    assert.equal(entry.preservedWorktreePath, null);
    assert.equal(entry.status, 'delegate_failed');
  });
});
