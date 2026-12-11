'use strict';
// Every terminal FAIL of a
// gate run is STREAMED to <runDir>/failures.jsonl as it happens, beside the first-writer-wins
// failing.json, so a mid-verify fixer starts per failure instead of at the end of the run.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

// The bin-directory resolver (packages/shared/repo-root.js), not a literal 'bin' segment: the tools ->
// memda-oss export renames tools/ to tools/ (tools/repo-root-join-lint.js).
const { binScript } = require('../packages/shared/repo-root');
const { startRun, markFailing, readFailures, FAILURES_NAME, FAILURE_FIELD_CHARS } = require('../tools/gate-run-record.js');

const CLI = binScript('gate-run-record.js', __dirname);

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-run-record-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('two failing calls stream two rows in call order; failing.json still names the first', (t) => {
  const root = makeRoot(t);
  const { runId, runDir } = startRun({ root, mode: 'commit', pid: process.pid });

  assert.deepEqual(markFailing({ runDir, runId, phase: 'ctm-lint', rc: 1, atMs: 1_700_000_000_000, logPath: '/tmp/gate/ctm-lint.log' }), { written: true });
  // The LOSER of the first-writer-wins race still returns exactly today's answer ...
  assert.deepEqual(markFailing({ runDir, runId, phase: 'memda-unit', rc: 2, atMs: 1_700_000_060_000, logPath: '/tmp/gate/memda-unit.log' }), {
    written: false,
    reason: 'already_failing',
  });

  // ... and that is what makes it visible: both rows, in call order, one full line each.
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, 'failing.json'), 'utf8')).phase, 'ctm-lint');
  const raw = fs.readFileSync(path.join(runDir, FAILURES_NAME), 'utf8');
  assert.ok(raw.endsWith('\n'));
  const lines = raw.split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  for (const line of lines) assert.ok(Buffer.byteLength(line) < 4096, 'a row stays under the atomic-write bound');

  assert.deepEqual(readFailures(runDir), [
    { v: 1, runId, phase: 'ctm-lint', rc: 1, at: new Date(1_700_000_000_000).toISOString(), logPath: '/tmp/gate/ctm-lint.log' },
    { v: 1, runId, phase: 'memda-unit', rc: 2, at: new Date(1_700_000_060_000).toISOString(), logPath: '/tmp/gate/memda-unit.log' },
  ]);
  assert.equal(readFailures({ runDir }).length, 2, 'the module { runDir } shape is accepted too');
  assert.deepEqual(readFailures(path.join(root, 'f'.repeat(32))), [], 'no stream yet is []');
});

test('a long phase or log path is truncated, never a multi-KiB line', (t) => {
  const root = makeRoot(t);
  const { runId, runDir } = startRun({ root, mode: 'commit', pid: process.pid });
  markFailing({ runDir, runId, phase: 'p'.repeat(FAILURE_FIELD_CHARS + 100), rc: 0, atMs: 1, logPath: '/'.concat('l'.repeat(FAILURE_FIELD_CHARS + 100)) });
  const [row] = readFailures(runDir);
  assert.equal(row.phase.length, FAILURE_FIELD_CHARS);
  assert.equal(row.logPath.length, FAILURE_FIELD_CHARS);
  assert.ok(Buffer.byteLength(JSON.stringify(row)) < 4096);
});

test('a torn tail line is skipped; a symlinked or non-file stream is refused', (t) => {
  const root = makeRoot(t);
  const { runId, runDir } = startRun({ root, mode: 'commit', pid: process.pid });
  markFailing({ runDir, runId, phase: 'doc-lint', rc: 1, atMs: 2 });
  fs.appendFileSync(path.join(runDir, FAILURES_NAME), '{"v":1,"runId":"torn');
  assert.deepEqual(readFailures(runDir).map((row) => row.phase), ['doc-lint']);

  const symlinked = fs.mkdtempSync(path.join(root, 'symlink-'));
  fs.symlinkSync(path.join(runDir, FAILURES_NAME), path.join(symlinked, FAILURES_NAME));
  assert.throws(() => readFailures(symlinked), (error) => error.code === 'symlink');

  const dirAsStream = fs.mkdtempSync(path.join(root, 'dir-'));
  fs.mkdirSync(path.join(dirAsStream, FAILURES_NAME));
  assert.throws(() => readFailures(dirAsStream), (error) => error.code === 'malformed');
});

test('ten concurrent failing calls append ten intact lines', async (t) => {
  const root = makeRoot(t);
  const { runId, runDir } = startRun({ root, mode: 'commit', pid: process.pid });
  const env = { ...process.env, XDG_STATE_HOME: root };
  const phases = Array.from({ length: 10 }, (unused, index) => `phase-${index}`);

  const results = await Promise.all(phases.map((phase) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'failing', '--run-dir', runDir, '--run-id', runId, '--phase', phase, '--rc', '1'], { env });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stderr }));
  })));
  for (const result of results) assert.equal(result.code, 0, result.stderr);

  const raw = fs.readFileSync(path.join(runDir, FAILURES_NAME), 'utf8');
  const lines = raw.split('\n').filter(Boolean);
  assert.equal(lines.length, 10, raw);
  const seen = [];
  for (const line of lines) seen.push(JSON.parse(line).phase); // throws if a line interleaved
  assert.deepEqual([...seen].sort(), [...phases].sort());
  assert.equal(new Set(seen).size, 10);
  assert.equal(readFailures(runDir).length, 10);

  // The CLI read-back (`failures --run-dir DIR`) is byte-identical to the file, one row per line.
  const cliRead = spawnSync(process.execPath, [CLI, 'failures', '--run-dir', runDir], { encoding: 'utf8', env });
  assert.equal(cliRead.status, 0, cliRead.stderr);
  assert.equal(cliRead.stdout, raw);
});

test('a failures.jsonl write failure is one advisory line and no exit-code change', (t) => {
  const root = makeRoot(t);
  const { runId, runDir } = startRun({ root, mode: 'commit', pid: process.pid });
  const env = { ...process.env, XDG_STATE_HOME: root };
  const args = [CLI, 'failing', '--run-dir', runDir, '--run-id', runId, '--phase', 'ctm-unit', '--rc', '1'];
  // The stream target is a DIRECTORY, so open('a') fails (EISDIR) while failing.json is untouched:
  // the append failure is one stderr line and the exit code is exactly the success path's 0.
  fs.mkdirSync(path.join(runDir, FAILURES_NAME));
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { written: true });
  assert.equal(result.stderr, '[test-gate] run-record: failures_append_failed\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, 'failing.json'), 'utf8')).phase, 'ctm-unit');

  // A run dir that cannot be written at all keeps the module's existing io exit (1, one advisory
  // line) -- no new status is introduced. (An existing test pins this for a missing --run-dir.)
  fs.rmSync(path.join(runDir, FAILURES_NAME), { recursive: true, force: true });
  fs.chmodSync(runDir, 0o500);
  const readOnly = spawnSync(process.execPath, args, { encoding: 'utf8', env });
  fs.chmodSync(runDir, 0o700); // restore before the fixture's own teardown can remove it
  assert.equal(readOnly.status, 1);
  assert.equal(readOnly.stdout, '');
  assert.match(readOnly.stderr, /^\[test-gate] run-record: /m);
});
