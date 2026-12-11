'use strict';
// @test-inputs: ../tools/gate-run-record.js
// The gate run record's producer contract. tools/test-gate.sh deletes its own GATE_TMP on exit, so
// this record is the only durable place a watcher can read "the gate already failed"
// from; the rules here are what make it trustworthy -- exclusive first-failing
// wins, symlink refusal, and a retention sweep that never touches a live run.
//
// Everything runs against a private temp root; nothing here reads or
// writes this checkout's own run root.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const record = require('../tools/gate-run-record.js');
// The bin-directory resolver (packages/shared/repo-root.js), not a literal 'bin' segment: the
// tools -> memda-oss export renames tools/ to tools/, so a repo-root join spelled by hand
// names a file the exported tree does not have (tools/repo-root-join-lint.js).
const { binScript } = require('../packages/shared/repo-root');
const {
  GateRunError,
  startRun,
  markFailing,
  finishRun,
  readRun,
  listRuns,
  pruneRuns,
  maybePruneRuns,
  RUN_ID_RE,
} = record;

const CLI = binScript('gate-run-record.js', __dirname);
const DAY_MS = 24 * 60 * 60 * 1000;

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-run-record-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function mode(file) {
  return fs.statSync(file).mode & 0o777;
}

test('started -> failing -> completed round trip, with the writer rules', (t) => {
  const root = makeRoot(t);
  const startedAtMs = 1_700_000_000_000;
  const { runId, runDir } = startRun({
    root,
    mode: 'commit',
    ownerSessionId: 'session-abc',
    pid: 4242,
    startedAtMs,
    gateTmp: '/tmp/ctm-memda-gate.XXXXXX',
  });

 // runId is 32 lowercase hex; the dir is 0700 and the records are 0600.
  assert.match(runId, RUN_ID_RE);
  assert.equal(runId, runId.toLowerCase());
  assert.equal(path.dirname(runDir), root);
  assert.equal(path.basename(runDir), runId);
  assert.equal(mode(runDir), 0o700);
  assert.equal(mode(path.join(runDir, 'started.json')), 0o600);

  const started = JSON.parse(fs.readFileSync(path.join(runDir, 'started.json'), 'utf8'));
  assert.equal(started.schemaVersion, 1);
  assert.equal(started.runId, runId);
  assert.equal(started.mode, 'commit');
  assert.equal(started.ownerSessionId, 'session-abc');
  assert.equal(started.pid, 4242);
  assert.equal(started.startedAtMs, startedAtMs);
  assert.equal(started.gateTmp, '/tmp/ctm-memda-gate.XXXXXX');
 // The four fields that say WHICH tree this run measured are additive; a caller that passes
 // none stores null (and the worktree falls back to this process's cwd).
  assert.equal(started.branch, null);
  assert.equal(started.headSha, null);
  assert.equal(started.planBase, null);
  assert.equal(started.worktree, process.cwd());
  assert.deepEqual(Object.keys(started).sort(), [
    'branch', 'gateTmp', 'headSha', 'mode', 'ownerSessionId', 'pid', 'planBase', 'runId',
    'schemaVersion', 'startedAtMs', 'worktree',
  ]);

 // Nothing is failing and nothing is completed until the gate says so.
  const pending = readRun({ runDir, runId });
  assert.equal(pending.started.runId, runId);
  assert.equal(pending.failing, null);
  assert.equal(pending.completed, null);

  assert.deepEqual(markFailing({
    runDir,
    runId,
    phase: 'ctm-lint',
    rc: 1,
    atMs: startedAtMs + 60_000,
    logPath: '/tmp/ctm-memda-gate.XXXXXX/ctm-lint.log',
  }), { written: true });
  assert.equal(mode(path.join(runDir, 'failing.json')), 0o600);

  assert.deepEqual(finishRun({
    runDir,
    runId,
    exitCode: 1,
    verdict: 'FAIL',
    reasons: ['ctm-lint'],
    finishedAtMs: startedAtMs + 120_000,
  }), { published: true });

  const done = readRun({ runDir, runId });
  assert.deepEqual(done.failing, {
    schemaVersion: 1,
    runId,
    phase: 'ctm-lint',
    rc: 1,
    atMs: startedAtMs + 60_000,
    logPath: '/tmp/ctm-memda-gate.XXXXXX/ctm-lint.log',
 // The sentinel path above is deliberately not a file, so no identity is named here (the
 // advisory `[test-gate] run-record: log_unreadable` line on stderr is the visible half).
    identities: [],
    firstLines: {},
  });
  assert.deepEqual(done.completed, {
    schemaVersion: 1,
    runId,
    exitCode: 1,
    verdict: 'FAIL',
    reasons: ['ctm-lint'],
    finishedAtMs: startedAtMs + 120_000,
 // No --base-red-json / --phase-seconds-json: the tool never ran, and no phase clock was passed.
    baseRed: null,
    phaseSeconds: {},
  });

 // listRuns finds exactly this run and skips the prune stamp.
  const runs = listRuns({ root });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].runDir, runDir);
  assert.equal(runs[0].started.runId, runId);
});

test('the first terminal FAIL wins; a second markFailing is already_failing', (t) => {
  const root = makeRoot(t);
  const { runId, runDir } = startRun({ root, mode: 'fast', pid: process.pid });

  assert.deepEqual(markFailing({ runDir, runId, phase: 'doc-lint', rc: 1, atMs: 10, logPath: 'a.log' }), { written: true });
  assert.deepEqual(markFailing({ runDir, runId, phase: 'memda-unit', rc: 2, atMs: 20, logPath: 'b.log' }), {
    written: false,
    reason: 'already_failing',
  });

  const first = readRun({ runDir, runId }).failing;
  assert.equal(first.phase, 'doc-lint');
  assert.equal(first.rc, 1);
  assert.equal(first.atMs, 10);
});

test('a symlinked run dir throws GateRunError{code:symlink}', (t) => {
  const root = makeRoot(t);
  const { runId, runDir } = startRun({ root, mode: 'full' });
  const linked = path.join(root, 'f'.repeat(32));
  fs.symlinkSync(runDir, linked, 'dir');

  assert.throws(() => readRun({ runDir: linked }), (error) => {
    assert.ok(error instanceof GateRunError);
    assert.equal(error.code, 'symlink');
    return true;
  });
  assert.throws(() => markFailing({ runDir: linked, runId, phase: 'doc-lint', rc: 1 }), (error) => error.code === 'symlink');
  assert.throws(() => readRun({ runDir, runId: 'a'.repeat(32) }), (error) => error.code === 'run_id_mismatch');
  assert.throws(() => readRun({ runDir: path.join(root, 'b'.repeat(32)), runId }), (error) => error.code === 'missing');
});

test('an identical completion is idempotent, a conflicting one never overwrites', (t) => {
  const root = makeRoot(t);
  const { runId, runDir } = startRun({ root, mode: 'commit', pid: process.pid });
  const args = { runDir, runId, exitCode: 0, verdict: 'PASS', reasons: [], finishedAtMs: 5 };
  assert.deepEqual(finishRun(args), { published: true });
  assert.deepEqual(finishRun(args), { published: false, reason: 'already_identical' });
  assert.deepEqual(finishRun({ ...args, exitCode: 1, verdict: 'FAIL', reasons: ['ctm-lint'] }), {
    published: false,
    reason: 'already_completed',
  });
  assert.equal(readRun({ runDir, runId }).completed.verdict, 'PASS');
});

test('pruneRuns keeps a live pid and prunes an expired completion (injected clock)', (t) => {
  const root = makeRoot(t);
  const nowMs = 2_000_000_000_000;

 // (a) completed 8 days ago, but its pid is still alive -> kept, whatever its age.
  const live = startRun({ root, mode: 'commit', pid: 111, startedAtMs: nowMs - 30 * DAY_MS });
  finishRun({ runDir: live.runDir, runId: live.runId, exitCode: 1, verdict: 'FAIL', reasons: ['a'], finishedAtMs: nowMs - 8 * DAY_MS });
 // (b) completed 8 days ago, pid dead -> pruned.
  const expired = startRun({ root, mode: 'commit', pid: 222, startedAtMs: nowMs - 30 * DAY_MS });
  finishRun({ runDir: expired.runDir, runId: expired.runId, exitCode: 1, verdict: 'FAIL', reasons: ['b'], finishedAtMs: nowMs - 8 * DAY_MS });
 // (c) completed 6 days ago, pid dead -> kept (inside the 7-day window).
  const recent = startRun({ root, mode: 'commit', pid: 333, startedAtMs: nowMs - 30 * DAY_MS });
  finishRun({ runDir: recent.runDir, runId: recent.runId, exitCode: 0, verdict: 'PASS', reasons: [], finishedAtMs: nowMs - 6 * DAY_MS });
 // (d) never completed, started 2 days ago, pid dead -> pruned (orphan rule).
  const orphan = startRun({ root, mode: 'commit', pid: 444, startedAtMs: nowMs - 2 * DAY_MS });
 // (e) never completed, started 2 days ago, pid dead-but-reused-by-a-live-process -> kept.
  const liveOrphan = startRun({ root, mode: 'commit', pid: 555, startedAtMs: nowMs - 2 * DAY_MS });

  const result = pruneRuns({ root, nowMs, isPidAlive: (pid) => pid === 111 || pid === 555 });
  assert.deepEqual(result, { pruned: 2, kept: 3 });
  assert.ok(fs.existsSync(live.runDir));
  assert.ok(fs.existsSync(recent.runDir));
  assert.ok(fs.existsSync(liveOrphan.runDir));
  assert.ok(!fs.existsSync(expired.runDir));
  assert.ok(!fs.existsSync(orphan.runDir));

 // The live pid is respected even when asked to prune from a far-future clock:
 // the two runs whose pid is dead (333, 555) expire, the live one never does.
  assert.deepEqual(pruneRuns({ root, nowMs: nowMs + 365 * DAY_MS, isPidAlive: (pid) => pid === 111 }), { pruned: 2, kept: 1 });
  assert.ok(fs.existsSync(live.runDir));
});

test('the on-start sweep is stamped, so it runs at most once an hour', (t) => {
  const root = makeRoot(t);
  const nowMs = 1_900_000_000_000;
  const expired = startRun({ root, mode: 'commit', pid: 8, startedAtMs: nowMs - 30 * DAY_MS });
  finishRun({ runDir: expired.runDir, runId: expired.runId, exitCode: 1, verdict: 'FAIL', reasons: [], finishedAtMs: nowMs - 8 * DAY_MS });
 // startRun itself performs one sweep and stamps the window; drop the stamp so
 // the next call is the one under test.
  fs.rmSync(path.join(root, '.prune-stamp'), { force: true });

  const swept = maybePruneRuns({ root, nowMs, isPidAlive: () => false });
  assert.equal(swept.skipped, false);
  assert.equal(swept.pruned, 1);

  const again = maybePruneRuns({ root, nowMs: nowMs + 2000, isPidAlive: () => false });
  assert.equal(again.skipped, true);
  assert.equal(mode(path.join(root, '.prune-stamp')), 0o600);

  const later = maybePruneRuns({ root, nowMs: nowMs + 2 * 60 * 60 * 1000, isPidAlive: () => false });
  assert.equal(later.skipped, false);
});

test('an unwritable run root fails the CLI with one advisory line and an io exit', (t) => {
  const root = makeRoot(t);
  const notADir = path.join(root, 'state-is-a-file');
  fs.writeFileSync(notADir, 'not a directory\n');

  const result = spawnSync(process.execPath, [CLI, 'start', '--mode', 'commit', '--pid', String(process.pid)], {
    encoding: 'utf8',
    env: { ...process.env, XDG_STATE_HOME: notADir },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /^\[test-gate\] run-record: [A-Z_]+$/m);
  assert.equal(result.stdout, '');
});

test('the CLI is the shape tools/test-gate.sh calls (start / failing / finish)', (t) => {
  const root = makeRoot(t);
  const env = { ...process.env, XDG_STATE_HOME: root, CLAUDE_CODE_SESSION_ID: 'cli-session' };

  const started = spawnSync(process.execPath, [CLI, 'start', '--mode', 'fast', '--gate-tmp', '/tmp/gate-x', '--pid', '77'], { encoding: 'utf8', env });
  assert.equal(started.status, 0, started.stderr);
  const { runId, runDir } = JSON.parse(started.stdout);
  assert.match(runId, RUN_ID_RE);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, 'started.json'), 'utf8')).ownerSessionId, 'cli-session');

  const failing = spawnSync(process.execPath, [CLI, 'failing', '--run-dir', runDir, '--run-id', runId, '--phase', 'ctm-unit', '--rc', '1', '--log', '/tmp/gate-x/ctm-unit.log'], { encoding: 'utf8', env });
  assert.equal(failing.status, 0, failing.stderr);
  assert.deepEqual(JSON.parse(failing.stdout), { written: true });

  const second = spawnSync(process.execPath, [CLI, 'failing', '--run-dir', runDir, '--run-id', runId, '--phase', 'memda-unit', '--rc', '1'], { encoding: 'utf8', env });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), { written: false, reason: 'already_failing' });

  const finished = spawnSync(process.execPath, [CLI, 'finish', '--run-dir', runDir, '--run-id', runId, '--exit', '1', '--verdict', 'FAIL', '--reason', 'ctm-unit'], { encoding: 'utf8', env });
  assert.equal(finished.status, 0, finished.stderr);
  assert.deepEqual(JSON.parse(finished.stdout), { published: true });
  assert.deepEqual(readRun({ runDir, runId }).completed.reasons, ['ctm-unit']);

 // Usage errors exit 2; a missing run dir exits 1 -- both with the advisory line.
  const usage = spawnSync(process.execPath, [CLI, 'nonsense'], { encoding: 'utf8', env });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^\[test-gate\] run-record: usage$/m);
  const missing = spawnSync(process.execPath, [CLI, 'failing', '--run-dir', path.join(root, 'nope'), '--phase', 'x', '--rc', '1'], { encoding: 'utf8', env });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^\[test-gate\] run-record: /m);
});
