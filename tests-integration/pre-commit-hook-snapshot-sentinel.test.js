'use strict';
// @test-inputs: ../tools/pre-commit-hook.sh ../tools/lib-precommit-sentinel.sh
// The pre-commit staged snapshot: locked on creation,
// watched by a 1 s sentinel that records WHEN it vanished and WHO was alive.
//
// Context: a commit gate's staged snapshot
// vanished mid-run and nothing recorded the deleter. A lock on the snapshot
// (every git-mediated remover then fails loudly); a user-space sentinel covers
// the `rm -rf` class a lock cannot stop; the sentinel never deletes, retries
// or re-materializes anything and never touches the gate verdict.
//
// This file exercises the REAL function from tools/lib-precommit-sentinel.sh inside a
// throwaway git fixture, launched as `bash -c 'source tools/lib-precommit-sentinel.sh;
// ROOT=<tmp>; snapshot_sentinel <wt> & ...'` — never the hook itself, never a real
// commit, and never this checkout's git state.
//
// Case (a): the snapshot disappears under a live sentinel -> evidence log + stderr line.
// Case (b): the cleanup ORDER (stop the sentinel by its own pid, then remove) -> no log.
// Case (c): the lock refuses a single `--force` removal and yields to `--force --force`.
//
// Timing note (tools/test-timing-lint.js TM-1/TM-5/TM-6):
// this file contains NO timer and NO time budget. The sentinel's contract is its own
// 1 s probe interval and it writes its evidence BEFORE it returns, so "the log exists
// within 3 s of the loss" is enforced by construction and observed through a causal
// barrier: the wrapper's own exit (case a) or the reaped sentinel plus a full probe
// window inside the wrapper script (case b). Every wait in the JS test is event-driven
// (the child's stdout/exit), never a JS delay, and the only ceiling is the file's tier
// hang guard.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName, resolveBinDir } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { REQUIRED_FILES } = require('../tools/test-broker-protocol');

const REPO_ROOT = path.resolve(__dirname, '..');
// The CTM package directory, resolved through this tree's layout table, never spelled.
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
// The shared-storage package directory, for the same reason (fixtures that carry more than
// one TREE_SUBS tree, so "the linked set equals TREE_SUBS" is a real statement).
const SHARED_DIR = projectDirs(REPO_ROOT)['shared-storage'];
const REAL_HOOK = binScript('pre-commit-hook.sh', __dirname, { root: REPO_ROOT });
const SENTINEL_LIB = binScript('lib-precommit-sentinel.sh', __dirname, { root: REPO_ROOT });
const PS_HEADER_RE = /^\s*PID\s+PPID\s+PGID\s+STARTED\s+ELAPSED\s*$/m;
const SNAPSHOT_FIELDS = 'pid,ppid,pgid,lstart,etime';
const SYNTHETIC_ARGV_CREDENTIAL = 'SYNTHETIC_ARGV_CREDENTIAL';
const PS_SAMPLE_ROW = '4242 4241 4242 Fri Oct 23 10:00:00 2026 00:05';
const LOST_AT_RE = /^lost-at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/m;

const tempRoots = new Set();
const spawnedPids = new Set();

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function psShimRecord(root) {
  return path.join(root, 'ps-shim', 'fields.txt');
}

function installPsShim(root) {
  const dir = path.join(root, 'ps-shim');
  fs.mkdirSync(dir, { recursive: true });
  const quote = value => `'${String(value).split("'").join("'\\''")}'`;
  fs.writeFileSync(path.join(dir, 'ps'), [
    '#!/bin/bash',
    'set -uo pipefail',
    // Every snapshot is synthetic, including the unsafe old collector used during RED.
    // Unknown forms fail closed instead of falling through to a real host argv capture.
    'if [ "$#" -eq 2 ] && [ "$1" = "-axo" ]; then',
    `  printf '%s\\n' "$2" >> ${quote(psShimRecord(root))}`,
    "  printf '%s\\n' 'PID PPID PGID STARTED ELAPSED'",
    `  printf '%s\\n' '${PS_SAMPLE_ROW}'`,
    '  case "$2" in',
    `    *command*|*args*|*comm*) printf '%s\\n' '${SYNTHETIC_ARGV_CREDENTIAL}' ;;`,
    '  esac',
    '  exit 0',
    'fi',
    'if [ "$#" -eq 4 ] && [ "$1" = "-o" ] && [ "$2" = "pid=" ] && [ "$3" = "-p" ] && [[ "$4" =~ ^[0-9]+$ ]]; then',
    '  exec /bin/ps "$@"',
    'fi',
    "printf '%s\\n' 'fixture refused an unclassified ps invocation' >&2",
    'exit 64',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(dir, 'ps'), 0o755);
  return dir;
}

// Every fixture shadows the snapshot collector BEFORE any old-source RED can run. The actual
// sentinel/hook runs, but it cannot collect this host's argv. Per-PID probes remain read-only.
function fixtureEnv(home) {
  return {
    ...sanitizedGitEnv(),
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    PATH: `${installPsShim(home)}:${path.dirname(process.execPath)}:${process.env.PATH || ''}`,
  };
}

function git(args, cwd, env) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

// The snapshot exactly as tools/pre-commit-hook.sh creates it: detached, LOCKED,
// with the hook's reason string.
function makeLockedSnapshot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-precommit-sentinel-'));
  tempRoots.add(root);
  const env = fixtureEnv(root);
  git(['init', '-q'], root, env);
  git(['config', 'user.email', 'fixture@example.com'], root, env);
  git(['config', 'user.name', 'Fixture'], root, env);
  fs.writeFileSync(path.join(root, 'seed.txt'), 'seed\n');
  git(['add', '-A'], root, env);
  git(['commit', '-q', '-m', 'seed'], root, env);
  const commit = git(['rev-parse', 'HEAD'], root, env).trim();
  fs.mkdirSync(path.join(root, '.worktrees'), { recursive: true });
  const wt = path.join(root, '.worktrees', 'precommit-staged.SENT01');
  const reason = `pre-commit gate pid ${process.pid}`;
  git(['worktree', 'add', '--detach', '--lock', '--reason', reason, '--quiet', wt, commit], root, env);
  return { root, env, wt, reason };
}

// Case (a): the sentinel alone. `wait $!` returns as soon as the sentinel has written
// its evidence and returned, so the wrapper's exit IS the "evidence written" signal.
const SENTINEL_ONLY_WRAPPER = [
  'set -uo pipefail',
  'ROOT="$1"',
  '. "$2"',
  'snapshot_sentinel "$3" &',
  'echo "SENTINEL_PID=$!"',
  'wait $!',
].join('\n');

// Case (b): mirrors cleanup_staged_tmp's order — stop the sentinel by its own pid, wait
// for it, and only THEN remove the snapshot. The trailing sleep is two full probe
// intervals, so a sentinel that somehow survived the kill still gets its chance to write
// (the kill is the causal barrier; the sleep only keeps a failed kill from reading as a
// pass). It is a shell-side window, never a JS time budget.
const CLEANUP_ORDER_WRAPPER = [
  'set -uo pipefail',
  'ROOT="$1"',
  '. "$2"',
  'WT="$3"',
  'snapshot_sentinel "$WT" &',
  'spid=$!',
  'echo "SENTINEL_PID=$spid"',
  // Liveness is recorded HERE, in the same process that is about to kill it: a
  // Node-side `ps` probe after the wrapper reported the pid can legitimately lose
  // the race against this very kill.
  'alive=$(ps -o pid= -p "$spid" | tr -d " ")',
  'echo "SENTINEL_ALIVE_BEFORE_KILL=${alive:-none}"',
  'kill "$spid" 2>/dev/null || true',
  'wait "$spid" 2>/dev/null || true',
  'echo "SENTINEL_STOPPED"',
  'rm -rf "$WT"',
  'sleep 2',
  'echo "SETTLE_DONE"',
].join('\n');

function startWrapper(script, args, { env }) {
  const child = spawn('bash', ['-c', script, 'sentinel-wrapper', ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stdout = '';
  let stderr = '';
  let sawPidLine = false;
  let resolvePidLine;
  const pidLine = new Promise((resolve) => { resolvePidLine = resolve; });
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (sawPidLine) return;
    const match = /SENTINEL_PID=(\d+)/.exec(stdout);
    if (match) {
      sawPidLine = true;
      resolvePidLine(Number(match[1]));
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  // 'close' (not 'exit'): 'exit' may fire while stdout/stderr data is still queued,
  // which would make the stderr assertions below read a truncated stream. It also
  // resolves the pid line as null when the wrapper died before printing it.
  const exited = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      if (!sawPidLine) resolvePidLine(null);
      resolve({ code, signal });
    });
  });
  return { child, exited, pidLine, out: () => stdout, err: () => stderr };
}

async function awaitSentinelPid(state) {
  const pid = await state.pidLine;
  assert.ok(
    pid !== null,
    `the wrapper never printed SENTINEL_PID; stdout=${JSON.stringify(state.out())} stderr=${JSON.stringify(state.err())}`,
  );
  spawnedPids.add(pid);
  return pid;
}

function pidAlive(pid) {
  const probe = spawnSync('ps', ['-o', 'pid=', '-p', String(pid)], { encoding: 'utf8' });
  if (probe.error) throw probe.error;
  if (probe.status === 0 && probe.stdout.trim() === String(pid)) return true;
  if (probe.status === 1 && !probe.stdout.trim() && !probe.stderr.trim()) return false;
  throw new Error('cleanup UNCONFIRMED: the read-only PID probe did not establish presence or absence');
}

function releaseOwnedWorlds({ pids = spawnedPids, roots = tempRoots, isAlive = pidAlive } = {}) {
  // A reused numeric PID never authorizes a signal. Only positive absence permits removal;
  // a present/unknown result or a failed probe retains the worlds and fails verification.
  const unresolved = [...pids].filter(pid => isAlive(pid) !== false);
  if (unresolved.length) {
    throw new Error(`cleanup UNCONFIRMED: retaining owned worlds ${[...roots].join(', ')} for tracked PID(s) ${unresolved.join(', ')}`);
  }
  pids.clear();
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
  roots.clear();
}

function lostLogs(root) {
  const dir = path.join(root, '.worktrees');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith('precommit-staged-lost.') && name.endsWith('.log'));
}

test('a snapshot that vanishes under a live sentinel leaves the evidence log and the stderr line', async () => {
  const { root, env, wt } = makeLockedSnapshot();
  const state = startWrapper(SENTINEL_ONLY_WRAPPER, [root, SENTINEL_LIB, wt], { env });
  const pid = await awaitSentinelPid(state);
  assert.ok(pidAlive(pid), `the sentinel must be running before the snapshot is removed (pid ${pid})`);

  fs.rmSync(wt, { recursive: true, force: true });
  // Causal barrier: the wrapper's `wait` returns only when the sentinel has returned,
  // and the sentinel returns only after writing its evidence — so a green assertion
  // below cannot be an artefact of waiting longer.
  const { code, signal } = await state.exited;

  assert.strictEqual(signal, null, `the sentinel must return on its own: signal=${signal} stdout=${JSON.stringify(state.out())}`);
  assert.strictEqual(code, 0, `the sentinel returns 0 after writing evidence: code=${code}`);

  const logs = lostLogs(root);
  assert.strictEqual(logs.length, 1, `expected exactly one evidence log, saw ${JSON.stringify(logs)} stderr=${JSON.stringify(state.err())}`);
  const logPath = path.join(root, '.worktrees', logs[0]);
  const log = fs.readFileSync(logPath, 'utf8');

  assert.match(log, LOST_AT_RE, `evidence log is missing its UTC lost-at line:\n${log.slice(0, 400)}`);
  assert.match(log, new RegExp(`^path: ${escapeRe(wt)}$`, 'm'));
  assert.match(log, PS_HEADER_RE, 'evidence log must carry the ps process-table header');
  assert.match(log, new RegExp(`^${escapeRe(PS_SAMPLE_ROW)}$`, 'm'), 'the collector retains positive metadata evidence');
  assert.doesNotMatch(log + state.out() + state.err(), new RegExp(SYNTHETIC_ARGV_CREDENTIAL));
  assert.deepEqual(fs.readFileSync(psShimRecord(root), 'utf8').trim().split('\n'), [SNAPSHOT_FIELDS]);
  assert.match(log, /^--- worktrees$/m);
  assert.match(log, new RegExp(`^worktree .*${escapeRe(path.basename(wt))}$`, 'm'));
  assert.match(
    state.err(),
    new RegExp(`\\[pre-commit\\] snapshot root vanished at \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z; evidence: ${escapeRe(logPath)}`),
  );

  assert.ok(!pidAlive(pid), `no sentinel process may survive the test (pid ${pid})`);
});

test('stopping the sentinel by its own pid before removal produces no evidence log', async () => {
  const { root, env, wt } = makeLockedSnapshot();
  const state = startWrapper(CLEANUP_ORDER_WRAPPER, [root, SENTINEL_LIB, wt], { env });
  const pid = await awaitSentinelPid(state);

  const { code } = await state.exited;

  assert.strictEqual(code, 0, `the cleanup-order wrapper must reach its end: code=${code} stderr=${JSON.stringify(state.err())}`);
  assert.match(state.out(), new RegExp(`^SENTINEL_ALIVE_BEFORE_KILL=${pid}$`, 'm'), 'the sentinel was really running when the cleanup-order kill arrived');
  assert.match(state.out(), /SENTINEL_STOPPED/);
  assert.match(state.out(), /SETTLE_DONE/);
  assert.deepEqual(lostLogs(root), [], "the hook's own teardown must never be reported as a loss");
  assert.doesNotMatch(state.err(), /snapshot root vanished/);
  assert.ok(!fs.existsSync(wt), 'the snapshot directory is removed by the cleanup order');
  assert.ok(!pidAlive(pid), `no sentinel process may survive the test (pid ${pid})`);
});

test('the lock refuses a single-force removal and yields to --force --force', () => {
  const { root, env, wt, reason } = makeLockedSnapshot();

  const listed = git(['worktree', 'list', '--porcelain'], root, env);
  assert.match(listed, new RegExp(`^locked ${escapeRe(reason)}$`, 'm'), "the snapshot is listed with the hook's lock reason");

  const single = spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root, env, encoding: 'utf8' });
  assert.notStrictEqual(single.status, 0, 'a locked worktree must refuse a single-force removal');
  assert.match(single.stderr, /locked/i);
  assert.ok(fs.existsSync(wt), 'the refused removal leaves the locked snapshot in place');

  const double = spawnSync('git', ['worktree', 'remove', '--force', '--force', wt], { cwd: root, env, encoding: 'utf8' });
  assert.strictEqual(double.status, 0, `--force --force must remove it: ${double.stderr}`);
  assert.ok(!fs.existsSync(wt), 'the double force removed the snapshot');
});

test('uncertain fixture cleanup retains owned worlds; positive absence permits removal', () => {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sentinel-retained-'));
  tempRoots.add(world);
  const pids = new Set([4242]);
  const roots = new Set([world]);
  for (const isAlive of [() => true, () => null, () => { throw new Error('probe unavailable'); }]) {
    assert.throws(() => releaseOwnedWorlds({ pids, roots, isAlive }), /UNCONFIRMED|probe unavailable/);
    assert.equal(fs.existsSync(world), true);
    assert.deepEqual([...pids], [4242]);
    assert.deepEqual([...roots], [world]);
  }
  releaseOwnedWorlds({ pids, roots, isAlive: () => false });
  assert.equal(fs.existsSync(world), false);
  assert.equal(pids.size, 0);
  assert.equal(roots.size, 0);
  tempRoots.delete(world);
});

// --- End-to-end: the REAL hook, with the real sentinel lib beside it ----------------
// Same fixture pattern as tests-integration/pre-commit-index-state.test.js: the hook
// runs byte-for-byte, everything it shells out to (the clean-scan check, the gate) is a stub,
// and every git operation stays inside the throwaway repo — never a real commit and
// never this checkout's git state.
function writeHookGateStub(fixtureRoot, { deleteSnapshot, depsProbe = false }) {
  const lines = [
    '#!/bin/bash',
    '# MODE_COMMIT fixture marker',
    '# MODE_STAGED_SNAPSHOT fixture marker',
    'set -uo pipefail',
    'WT="$(cd "$(dirname "$0")/.." && pwd)"',
    // What a concurrent observer sees for the whole gate run.
    'git -C "$WT" worktree list --porcelain',
    // Record the snapshot's dependency links through the ONE tree list
    // (the copied lib-tree-subs.sh reads deps-doctor's TREE_SUBS). The snapshot is removed before the
    // caller can look at it, so the run carries its own evidence: per tree, link/mirror and the
    // resolved source. A mirror records its own path, which lives inside the snapshot.
    // The lib is sourced from REPO_BIN_DIR, not a spelled `bin`: the oss export carries the same
    // fixture under `tools/`, where a literal `tools/` path does not exist and the probe would
    // silently record nothing (observed in the export-layout gate phase).
    ...(depsProbe
      ? [
          'if [ -n "${CTM_DEP_PROBE_FILE:-}" ]; then',
          '  : > "$CTM_DEP_PROBE_FILE"',
          `  if . "$WT/${REPO_BIN_DIR}/lib-tree-subs.sh" && ctm_load_tree_subs "$WT"; then`,
          '    for SUB in "${CTM_TREE_SUBS[@]}"; do',
          '      NM="$WT${SUB:+/$SUB}/node_modules"',
          '      if [ -L "$NM" ]; then printf "%s\\tlink\\t%s\\n" "${SUB:-.}" "$(readlink "$NM")" >> "$CTM_DEP_PROBE_FILE"',
          '      elif [ -d "$NM" ]; then printf "%s\\tmirror\\t%s\\n" "${SUB:-.}" "$NM" >> "$CTM_DEP_PROBE_FILE"',
          '      fi',
          '    done',
          '  fi',
          'fi',
        ]
      : []),
    // Wait for the sentinel's evidence log to exist, not a fixed sleep: from then on
    // the sentinel ignores the teardown's TERM, so the hook's wait sees it complete.
    ...(deleteSnapshot
      ? [
          'R="$(dirname "$(dirname "$WT")")"',
          'rm -rf "$WT"',
          'for _ in $(seq 1 600); do ls "$R"/.worktrees/precommit-staged-lost.*.log >/dev/null 2>&1 && break; sleep 0.1; done',
        ]
      : []),
    'echo "[test-gate] VERDICT: PASS"',
    'exit 0',
    '',
  ];
  const gate = path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh');
  fs.writeFileSync(gate, lines.join('\n'));
  fs.chmodSync(gate, 0o755);
}

function makeHookFixture({ deleteSnapshot = false, trees = [], installs = [], depsProbe = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-precommit-hook-fixture-'));
  tempRoots.add(root);
  const env = fixtureEnv(root);
  git(['init', '-q'], root, env);
  git(['config', 'user.email', 'fixture@example.com'], root, env);
  git(['config', 'user.name', 'Fixture'], root, env);
  fs.mkdirSync(path.join(root, REPO_BIN_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, CTM_DIR, 'tests'), { recursive: true });
  fs.copyFileSync(REAL_HOOK, path.join(root, REPO_BIN_DIR, 'pre-commit-hook.sh'));
  fs.chmodSync(path.join(root, REPO_BIN_DIR, 'pre-commit-hook.sh'), 0o755);
  // The hook links node_modules for every tree tools/lib-tree-subs.sh reads from TREE_SUBS.
  for (const file of ['lib-tree-subs.sh', 'deps-doctor.js']) {
    fs.copyFileSync(path.join(resolveBinDir(__dirname, { root: REPO_ROOT }), file), path.join(root, REPO_BIN_DIR, file));
  }
  fs.copyFileSync(SENTINEL_LIB, path.join(root, REPO_BIN_DIR, 'lib-precommit-sentinel.sh'));
  fs.writeFileSync(path.join(root, REPO_BIN_DIR, 'check-isolated-commit.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  // The hook refuses a tree without its privacy CLI (fail-closed); the scan is not what this
  // fixture covers, so a clean-scan stub stands in for it, like the check-isolated-commit stub above.
  fs.mkdirSync(path.join(root, REPO_BIN_DIR, 'privacy'), { recursive: true });
  fs.writeFileSync(path.join(root, REPO_BIN_DIR, 'privacy', 'cli.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  for (const file of REQUIRED_FILES) {
    const target = path.resolve(root, REPO_BIN_DIR, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(resolveBinDir(__dirname, { root: REPO_ROOT }), file), target);
  }
  // Extra TRACKED dependency trees, so deps-doctor's TREE_SUBS is more than the bare root
  // (its filter keeps a tree only while the directory exists) and a naked `git worktree add` can be
  // shown to carry them while node_modules stays untracked and absent.
  for (const sub of trees) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
    fs.writeFileSync(path.join(root, sub, 'package.json'), `${JSON.stringify({ name: sub, version: '0.0.0', private: true }, null, 2)}\n`);
  }
  // The coherent runtime first (REQUIRED_FILES ships its own test-gate.sh), then the
  // fixture's gate contract, then the manifest that pins both.
  writeHookGateStub(root, { deleteSnapshot, depsProbe });
  execFileSync(process.execPath, ['tools/test-broker-protocol.js', '--write-manifest'], { cwd: root, env, encoding: 'utf8' });
  fs.writeFileSync(path.join(root, 'marker.txt'), 'seed\n');
  git(['add', '-A'], root, env);
  git(['commit', '-q', '-m', 'seed'], root, env);
  // UNTRACKED installs, written after the commit exactly as a real checkout leaves them ('' is the
  // root tree). `git worktree add` will not carry them, which is the whole point of the test.
  for (const sub of installs) {
    fs.mkdirSync(path.join(root, sub, 'node_modules'), { recursive: true });
  }
  return { root, env };
}

function runRealHook(root, env) {
  return spawnSync('bash', [path.join(root, REPO_BIN_DIR, 'pre-commit-hook.sh')], {
    cwd: root,
    env,
    encoding: 'utf8',
    // Bare `timeout` (a process ceiling, not a wait-helper deadline): the hook finishes
    // in ~2 s here; this only stops a hung hook from hanging the file anonymously.
    timeout: 60_000,
  });
}

// Nothing of this run may still be alive — the sentinel subshell inherits the
// hook's argv, so the fixture root appearing in any command line is a survivor.
function assertNoSurvivors(root) {
  const survivors = spawnSync('pgrep', ['-f', root], { encoding: 'utf8' });
  assert.strictEqual(survivors.status, 1, `no hook or sentinel process may survive the run: ${survivors.stdout}`);
}

test('the real hook arms the sentinel: a snapshot deleted mid-run leaves evidence, and the gate verdict is unchanged', () => {
  const { root, env } = makeHookFixture({ deleteSnapshot: true });

  const result = runRealHook(root, env);

  assert.strictEqual(result.status, 0, `a vanished snapshot does not change the verdict\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^locked pre-commit gate pid \d+$/m, 'the snapshot is locked for the whole run');
  assert.match(result.stdout, /\[test-gate\] VERDICT: PASS/);
  assert.match(result.stdout, /\[pre-commit\] ok/);

  const logs = lostLogs(root);
  assert.strictEqual(logs.length, 1, `expected exactly one evidence log, saw ${JSON.stringify(logs)}`);
  const log = fs.readFileSync(path.join(root, '.worktrees', logs[0]), 'utf8');
  assert.match(log, LOST_AT_RE);
  assert.match(log, PS_HEADER_RE);
  assert.match(log, new RegExp(`^${escapeRe(PS_SAMPLE_ROW)}$`, 'm'));
  assert.doesNotMatch(log + result.stdout + result.stderr, new RegExp(SYNTHETIC_ARGV_CREDENTIAL));
  assert.deepEqual(fs.readFileSync(psShimRecord(root), 'utf8').trim().split('\n'), [SNAPSHOT_FIELDS]);
  assert.match(log, /^--- worktrees$/m);
  assert.match(log, /^worktree /m);
  assert.match(
    result.stderr,
    /\[pre-commit\] snapshot root vanished at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z; evidence: /,
  );

  assert.deepEqual(
    fs.readdirSync(path.join(root, '.worktrees')).filter((name) => name.startsWith('precommit-staged.')),
    [],
    'the snapshot directory does not outlive the hook',
  );
  assertNoSurvivors(root);
});

test('a normal hook run leaves no evidence log, no snapshot, and shows the locked snapshot while it runs', () => {
  const { root, env } = makeHookFixture();

  const result = runRealHook(root, env);

  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^locked pre-commit gate pid \d+$/m, 'the snapshot is locked for the whole run');
  assert.match(result.stdout, /\[test-gate\] VERDICT: PASS/);
  assert.match(result.stdout, /\[pre-commit\] ok/);
  assert.doesNotMatch(result.stderr, /snapshot root vanished/);
  assert.deepEqual(lostLogs(root), [], 'a normal cleanup produces neither the log nor the stderr line');
  assert.deepEqual(fs.readdirSync(path.join(root, '.worktrees')), [], 'the disposable snapshot is removed after the hook returns');
  assertNoSurvivors(root);
});

// --- The materializer falls back to the canonical checkout -----------------
// A fresh `git worktree add` has no node_modules; the hook used to borrow installs from the
// committing tree, linked nothing, and a commit from a sync worktree was blocked until four
// node_modules trees were symlinked by hand. These run the REAL hook from the
// worktree, with the canonical checkout carrying the installs.
function readDepProbe(file) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
    const [sub, mode, target] = line.split('\t');
    return { sub, mode, target };
  });
}

function runHookFrom(pathToRun, env) {
  return spawnSync('bash', [path.join(pathToRun, REPO_BIN_DIR, 'pre-commit-hook.sh')], {
    cwd: pathToRun,
    env,
    encoding: 'utf8',
    // Bare `timeout` (a process ceiling, not a wait-helper deadline), as runRealHook above.
    timeout: 60_000,
  });
}

// The linked set a fixture run must end up with: that FIXTURE's own TREE_SUBS -- read from the
// deps-doctor it carries beside the copied lib, never a list spelled here -- intersected with the
// trees that actually carry an install in the checkout the run borrows from, and printed the way the
// probe prints it ('' -> '.').
// Two reasons the expectation cannot be a literal: the oss export routes the same trees to other
// directory names (the CTM and shared projects land under `packages/`), and
// deps-doctor itself keeps every tree whose DIRECTORY is present -- the fixture has a `memda`
// directory (REQUIRED_FILES copies run-hermetic.js into it) with no install to link, so the trees
// named by the list and the trees a run links are not the same set.
function linkedTreeSubs(root, source) {
  // Read in a child process, exactly as ctm_load_tree_subs does: the fixture's module is never
  // loaded into this test process (and needs no dynamic-require declaration).
  const printed = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(require(process.argv[1]).TREE_SUBS))',
    path.join(root, REPO_BIN_DIR, 'deps-doctor.js')], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(printed.status, 0, `fixture deps-doctor TREE_SUBS unreadable: ${printed.stderr}`);
  const TREE_SUBS = JSON.parse(printed.stdout);
  return TREE_SUBS.filter((sub) => fs.existsSync(path.join(source, sub, 'node_modules'))).map((sub) => sub || '.');
}

test('a fresh worktree with no node_modules commits through the real hook, borrowing exactly TREE_SUBS from the canonical checkout', () => {
  const trees = [CTM_DIR, SHARED_DIR];
  const { root, env } = makeHookFixture({ trees, installs: ['', ...trees], depsProbe: true });
  const worktree = `${root}-linked`;
  tempRoots.add(worktree);
  git(['worktree', 'add', '--detach', '--quiet', worktree, 'HEAD'], root, env);
  assert.ok(
    !fs.existsSync(path.join(worktree, 'node_modules')) && !fs.existsSync(path.join(worktree, CTM_DIR, 'node_modules')),
    'precondition: a fresh worktree carries no node_modules',
  );

  const probe = path.join(root, 'deps-probe.jsonl');
  const result = runHookFrom(worktree, { ...env, CTM_DEP_PROBE_FILE: probe });

  assert.strictEqual(result.status, 0, `the deps phase must pass from a worktree with no installs\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\[pre-commit\] ok/);
  assert.doesNotMatch(result.stdout + result.stderr, /dependency materialization failed|link missing or dangling/);

  const linked = readDepProbe(probe);
  const expectedLinks = linkedTreeSubs(root, root);
  // Sanity: a fixture whose installs were never created would make an EMPTY probe compare equal to an
  // EMPTY expectation -- the exact shape of the regression this test exists for, passing silently.
  assert.deepEqual(expectedLinks, ['.', ...trees], 'sanity: the canonical checkout carries one install per tree the fixture created');
  assert.deepEqual(linked.map((entry) => entry.sub), expectedLinks, 'the linked set equals TREE_SUBS exactly');
  for (const entry of linked) {
    const sub = entry.sub === '.' ? '' : entry.sub;
    const expected = fs.realpathSync(path.join(root, sub, 'node_modules'));
    assert.strictEqual(fs.realpathSync(entry.target), expected, `the ${entry.sub} install must be borrowed from the canonical checkout`);
  }
  assertNoSurvivors(worktree);
});

test('a worktree with its own installs still materializes from itself (no behaviour change)', () => {
  const trees = [CTM_DIR, SHARED_DIR];
  const { root, env } = makeHookFixture({ trees, depsProbe: true });
  const worktree = `${root}-linked-installed`;
  tempRoots.add(worktree);
  git(['worktree', 'add', '--detach', '--quiet', worktree, 'HEAD'], root, env);
  for (const sub of ['', ...trees]) {
    fs.mkdirSync(path.join(worktree, sub, 'node_modules'), { recursive: true });
  }

  const probe = path.join(root, 'deps-probe-self.jsonl');
  const result = runHookFrom(worktree, { ...env, CTM_DEP_PROBE_FILE: probe });

  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\[pre-commit\] ok/);
  const linked = readDepProbe(probe);
  const expectedLinks = linkedTreeSubs(root, worktree);
  assert.deepEqual(expectedLinks, ['.', ...trees], 'sanity: the committing worktree carries one install per tree the fixture created');
  assert.deepEqual(linked.map((entry) => entry.sub), expectedLinks, 'the linked set equals TREE_SUBS exactly');
  for (const entry of linked) {
    const sub = entry.sub === '.' ? '' : entry.sub;
    const expected = fs.realpathSync(path.join(worktree, sub, 'node_modules'));
    assert.strictEqual(fs.realpathSync(entry.target), expected, `the ${entry.sub} install must materialize from the committing worktree`);
  }
  assertNoSurvivors(worktree);
});

after(() => {
  releaseOwnedWorlds();
});
