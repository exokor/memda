'use strict';

// The pure remote-shard core. A remote result counts only when its receipt binds the exact tree, lockfile
// hashes, node, runner sha and (unless platform-neutral) platform; any refusal, lost/silent member,
// transport error or missing receipt re-runs those files locally, and with no reachable member the
// run is all-local with zero added wait. This file drives the injected transport with a fake so the
// whole offload flow runs in milliseconds -- no network, no ssh, no real timers.

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { RECEIPT_VERSION, computeBinding, buildReceipt, verifyReceipt } = require('../tools/remote-shard/receipt.js');
const { splitForRemote, runWithRemoteOffload, summarize } = require('../tools/remote-shard/dispatch.js');
const { projectDirs } = require('../tools/lib-repo-layout.js');
const {
  ledgerPath, neutralEnabled, appendVerdicts, readVerdicts, deriveNeutralSet, isNeutral,
  platformSensitiveFiles, localVerdictRows, appendLocalVerdicts, neutralNodeOptions, fileDigests,
} = require('../tools/remote-shard/platform-ledger.js');
const { digestForTest } = require('../tools/test-input-digest.js');

const TREE = 'a'.repeat(40);
const RUNNER_SHA = 'b'.repeat(40);

// The binding's lockfile keys are repo-relative project directories; take the directory from the
// tree's own layout table rather than spelling it (the OSS export renames packages/ctm/).
const CTM_DIR = projectDirs().ctm;

function binding() {
  return {
    tree: TREE,
    lockHashes: { '.': '1'.repeat(64), [CTM_DIR]: '2'.repeat(64) },
    node: process.version,
    platform: { os: process.platform, arch: process.arch },
    runnerSha: RUNNER_SHA,
  };
}

// A runLocal that records every call synchronously (so the zero-wait path is observable) and
// answers with the per-file verdicts it was given.
function makeRunLocal(verdicts = {}) {
  const calls = [];
  const fn = (subset) => {
    calls.push(subset.slice());
    return Promise.resolve({
      files: subset.map((file) => ({ file, verdict: verdicts[file] || 'pass', attempts: 1, seconds: 0.05 })),
    });
  };
  fn.calls = calls;
  return fn;
}

// A fake transport with every call recorded. `statuses` is a list; the last entry repeats.
function makeTransport({
  member = 'member-1',
  cached = true,
  statuses = [{ state: 'exited' }],
  receipt,
  startThrows = false,
  pick = member,
} = {}) {
  const calls = { pick: [], start: [], status: [], fetch: [], cancel: [] };
  let statusIndex = 0;
  return {
    calls,
    cachedAvailable: () => cached,
    pickMember: async ({ timeoutMs }) => { calls.pick.push(timeoutMs); return pick; },
    start: async (args) => {
      calls.start.push(args);
      if (startThrows) throw new Error('start boom');
      return { jobId: 'job-1' };
    },
    status: async (args) => {
      calls.status.push(args);
      const status = statuses[Math.min(statusIndex, statuses.length - 1)];
      statusIndex += 1;
      return status;
    },
    fetchReceipt: async (args) => { calls.fetch.push(args); return receipt; },
    cancel: async (args) => { calls.cancel.push(args); },
  };
}

const fastTimers = () => {
  let count = 0;
  return {
    count: () => count,
    setTimer: (fn) => { count += 1; return setImmediate(fn); },
    clearTimer: (handle) => clearImmediate(handle),
  };
};

// A logical clock: `setTimer(fn, ms)` advances `now()` by ms and runs fn on the next macrotask, so a
// hedge/deadline test observes real elapsed time while still finishing in milliseconds.
const fakeClock = () => {
  let t = 0;
  return {
    now: () => t,
    setTimer: (fn, ms) => { t += ms; return setImmediate(fn); },
    clearTimer: (handle) => clearImmediate(handle),
  };
};

// ── verifyReceipt: binding fields ────────────────────────────────────────────────────────────────
test('verifyReceipt accepts an exactly-matching receipt', () => {
  const expected = binding();
  const files = ['a.test.js', 'b.test.js'];
  const receipt = buildReceipt(expected, files.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 1 })));
  const verdict = verifyReceipt(receipt, expected, { files, platformNeutral: false });
  assert.equal(verdict.accept, true, verdict.reasons.join('; '));
  assert.deepEqual(verdict.reasons, []);
  assert.equal(receipt.v, RECEIPT_VERSION);
});

test('each binding field mismatched in turn is refused with its own reason', () => {
  const expected = binding();
  const files = ['a.test.js', 'b.test.js'];
  const rows = files.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 1 }));
  const cases = [
    ['tree-mismatch', { tree: 'c'.repeat(40) }],
    ['tree-mismatch', { tree: undefined }],
    ['version-mismatch', { v: 2 }],
    ['lock-hashes-mismatch', { lockHashes: { ...expected.lockHashes, '.': '9'.repeat(64) } }],
    ['lock-hashes-mismatch', { lockHashes: { ...expected.lockHashes, extra: '3'.repeat(64) } }],
    ['lock-hashes-mismatch', { lockHashes: { '.': '1'.repeat(64) } }],
    ['node-mismatch', { node: 'v0.0.0' }],
    ['runner-sha-mismatch', { runnerSha: 'd'.repeat(40) }],
    ['platform-mismatch', { platform: { os: 'plan9', arch: 'mips' } }],
  ];
  for (const [reason, override] of cases) {
    const receipt = { ...buildReceipt(expected, rows), ...override };
    const verdict = verifyReceipt(receipt, expected, { files, platformNeutral: false });
    assert.equal(verdict.accept, false, `${reason}: expected refusal`);
    assert.ok(verdict.reasons.some((r) => r.startsWith(reason)), `${reason}: got ${verdict.reasons.join('; ')}`);
  }
});

test('a platform mismatch is accepted when the phase is platform-neutral', () => {
  const expected = binding();
  const files = ['a.test.js'];
  const receipt = buildReceipt({ ...expected, platform: { os: 'plan9', arch: 'mips' } }, [
    { file: 'a.test.js', verdict: 'pass', attempts: 1, seconds: 1 },
  ]);
  assert.equal(verifyReceipt(receipt, expected, { files, platformNeutral: true }).accept, true);
  assert.equal(verifyReceipt(receipt, expected, { files, platformNeutral: false }).accept, false);
});

test('a receipt whose files are not exactly the request is refused', () => {
  const expected = binding();
  const files = ['a.test.js', 'b.test.js'];
  const pass = (file) => ({ file, verdict: 'pass', attempts: 1, seconds: 1 });
  const missing = buildReceipt(expected, [pass('a.test.js')]);
  const extra = buildReceipt(expected, [pass('a.test.js'), pass('b.test.js'), pass('c.test.js')]);
  const duplicate = buildReceipt(expected, [pass('a.test.js'), pass('a.test.js')]);

  assert.ok(verifyReceipt(missing, expected, { files }).reasons.some((r) => r.startsWith('files-missing')));
  assert.ok(verifyReceipt(extra, expected, { files }).reasons.some((r) => r.startsWith('files-extra')));
  assert.ok(verifyReceipt(duplicate, expected, { files }).reasons.some((r) => r.startsWith('files-duplicate')));
});

test('receipt: junk input never throws and an unknown verdict is refused', () => {
  const expected = binding();
  const files = ['a.test.js'];
  for (const junk of [null, undefined, 42, 'x', [], { v: 1 }]) {
    const verdict = verifyReceipt(junk, expected, { files });
    assert.equal(verdict.accept, false);
    assert.ok(verdict.reasons.length >= 1);
  }
  assert.equal(verifyReceipt(buildReceipt(expected, [{ file: 'a.test.js', verdict: 'pass' }]), null).accept, false);
  const badVerdict = buildReceipt(expected, [{ file: 'a.test.js', verdict: 'flaky', attempts: 1, seconds: 0 }]);
  assert.ok(verifyReceipt(badVerdict, expected, { files }).reasons.some((r) => r.startsWith('verdict-invalid')));
  const noFiles = { ...buildReceipt(expected, []) , files: undefined };
  assert.ok(verifyReceipt(noFiles, expected, { files }).reasons.some((r) => r.startsWith('files-missing')));
});

// ── splitForRemote ──────────────────────────────────────────────────────────────────────────────
test('splitForRemote takes every other file and preserves order in both halves', () => {
  const files = ['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'];
  const { local, remote } = splitForRemote(files);
  assert.deepEqual(remote, ['f1', 'f3', 'f5', 'f7']);
  assert.deepEqual(local, ['f0', 'f2', 'f4', 'f6']);
  assert.deepEqual([...local, ...remote].sort(), files.slice().sort());
});

test('splitForRemote keeps fewer than minRemoteFiles*2 files entirely local', () => {
  for (let n = 0; n < 8; n += 1) {
    const files = Array.from({ length: n }, (_, i) => `f${i}`);
    const { local, remote } = splitForRemote(files);
    assert.deepEqual(remote, []);
    assert.deepEqual(local, files);
  }
});

test('splitForRemote is a permutation for odd totals and honours remoteShare', () => {
  const files = Array.from({ length: 9 }, (_, i) => `f${i}`);
  const { local, remote } = splitForRemote(files, { remoteShare: 0.25, minRemoteFiles: 4 });
  assert.equal(remote.length, 4);
  assert.deepEqual([...local, ...remote].sort(), files.slice().sort());
  const twenty = Array.from({ length: 20 }, (_, i) => `g${i}`);
  const split = splitForRemote(twenty, { remoteShare: 0.3 });
  assert.equal(split.remote.length, 6);
  assert.deepEqual([...split.local, ...split.remote].sort(), twenty.slice().sort());
});

// ── runWithRemoteOffload: no member reachable ────────────────────────────────────────────────────
test('no transport runs everything locally, synchronously, with no timers', async () => {
  const files = ['f0', 'f1', 'f2'];
  const runLocal = makeRunLocal();
  const timers = fastTimers();
  const promise = runWithRemoteOffload({
    files, runLocal, transport: undefined, expected: binding(),
    setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  });
 // Not awaited yet: the call must already have happened, and no timer may exist.
  assert.equal(runLocal.calls.length, 1, 'runLocal called synchronously');
  assert.deepEqual(runLocal.calls[0], files);
  assert.equal(timers.count(), 0, 'no timers on the zero-wait path');
  const result = await promise;
  assert.equal(result.remote.outcome, 'none');
  assert.equal(result.files.length, files.length);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a transport whose cachedAvailable() is false is the same zero-wait all-local run', async () => {
  const files = ['f0', 'f1', 'f2'];
  const runLocal = makeRunLocal();
  const timers = fastTimers();
  const transport = makeTransport({ cached: false });
  const promise = runWithRemoteOffload({
    files, runLocal, transport, expected: binding(),
    setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  });
  assert.equal(runLocal.calls.length, 1);
  assert.deepEqual(runLocal.calls[0], files);
  assert.equal(timers.count(), 0);
  const result = await promise;
  assert.equal(result.remote.outcome, 'none');
  assert.equal(transport.calls.pick.length, 0, 'cache says no member, so pick is never awaited');
});

test('pickMember returning null runs both halves locally with outcome none', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const runLocal = makeRunLocal();
  const transport = makeTransport({ pick: null });
  const result = await runWithRemoteOffload({
    files, runLocal, transport, expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'none');
  assert.equal(result.remote.member, null);
  assert.deepEqual(result.files.map((row) => row.file), files);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
  assert.equal(transport.calls.start.length, 0);
  const allLocal = files.map((row) => ({ file: row, verdict: 'pass' }));
  assert.deepEqual(
    result.files.map((row) => ({ file: row.file, verdict: row.verdict })),
    allLocal,
  );
});

// ── runWithRemoteOffload: a rejected receipt re-runs those files locally ──────────────────────────
function rejectedCase(mutate) {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const { remote } = splitForRemote(files);
  const expected = binding();
  const rows = remote.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 1 }));
  const receipt = { ...buildReceipt(expected, rows), ...mutate({ ...expected }, rows) };
  const runLocal = makeRunLocal();
  const transport = makeTransport({ receipt });
  return { files, remote, expected, transport, runLocal };
}

test('a mismatched binding re-runs the remote half locally', async () => {
  const { files, expected, transport, runLocal } = rejectedCase((b) => ({ tree: 'e'.repeat(40) }));
  const result = await runWithRemoteOffload({
    files, runLocal, transport, expected, platformNeutral: false,
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'rejected');
  assert.ok(result.remote.reasons.some((r) => r.startsWith('tree-mismatch')));
  assert.deepEqual(result.files.map((row) => row.file), files);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
  assert.equal(transport.calls.cancel.length, 1, 'a refused job is cancelled once');
});

test('a mismatched lockfile hash re-runs locally', async () => {
  const { files, expected, transport, runLocal } = rejectedCase((b) => ({ lockHashes: { ...b.lockHashes, '.': '8'.repeat(64) } }));
  const result = await runWithRemoteOffload({
    files, runLocal, transport, expected, platformNeutral: false,
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'rejected');
  assert.ok(result.remote.reasons.some((r) => r.startsWith('lock-hashes-mismatch')));
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a platform mismatch re-runs locally unless the phase is platform-neutral', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const { remote } = splitForRemote(files);
  const expected = binding();
  const rows = remote.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 1 }));
  const receipt = buildReceipt({ ...expected, platform: { os: 'plan9', arch: 'mips' } }, rows);

  const refusedTransport = makeTransport({ receipt });
  const refused = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport: refusedTransport, expected, platformNeutral: false,
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(refused.remote.outcome, 'rejected');
  assert.ok(refused.files.every((row) => row.ranOn === 'local'));
  assert.equal(refusedTransport.calls.cancel.length, 1);

  const accepted = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport: makeTransport({ receipt }), expected, platformNeutral: true,
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(accepted.remote.outcome, 'accepted');
  assert.equal(summarize(accepted).remotePass, remote.length);
});

test('a receipt missing a file re-runs the whole remote half locally', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const { remote } = splitForRemote(files);
  const expected = binding();
  const rows = remote.slice(0, -1).map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 1 }));
  const receipt = buildReceipt(expected, rows);
  const transport = makeTransport({ receipt });
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected, platformNeutral: false,
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'rejected');
  assert.ok(result.remote.reasons.some((r) => r.startsWith('files-missing')));
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
  assert.equal(transport.calls.cancel.length, 1);
});

// ── runWithRemoteOffload: silent / lost / error paths ─────────────────────────────────────────────
test('a silent member is cancelled once after 3 beats and its files re-run locally', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const runLocal = makeRunLocal();
  const timers = fastTimers();
 // Heartbeat never changes: the member is running but silent.
  const transport = makeTransport({ statuses: [{ state: 'running', heartbeatAt: 1000 }], receipt: null });
  const result = await runWithRemoteOffload({
    files, runLocal, transport, expected: binding(), silentBeats: 3,
    setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  });
  assert.equal(result.remote.outcome, 'lost');
  assert.match(result.remote.reasons.join('; '), /silent/);
  assert.equal(transport.calls.cancel.length, 1, 'cancel called exactly once');
  assert.equal(transport.calls.fetch.length, 0, 'no receipt fetched after a silent member');
  assert.equal(timers.count(), 4, '3 silent beats after the first fresh heartbeat = 4 polls');
  assert.deepEqual(result.files.map((row) => row.file), files);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a fresh heartbeat keeps the member alive across beats', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const { remote } = splitForRemote(files);
  const expected = binding();
  const rows = remote.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 1 }));
  const statuses = [
    { state: 'running', heartbeatAt: 1 },
    { state: 'running', heartbeatAt: 2 },
    { state: 'running', heartbeatAt: 3 },
    { state: 'exited' },
  ];
  const transport = makeTransport({ statuses, receipt: buildReceipt(expected, rows) });
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected, silentBeats: 2,
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'accepted');
  assert.equal(transport.calls.cancel.length, 0);
});

test('a lost member and a start throw both fall back to local', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);

  const lostTransport = makeTransport({ statuses: [{ state: 'lost' }] });
  const lost = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport: lostTransport, expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(lost.remote.outcome, 'lost');
  assert.equal(lostTransport.calls.cancel.length, 1);
  assert.ok(lost.files.every((row) => row.ranOn === 'local'));

  const throwing = makeTransport({ startThrows: true });
  const errored = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport: throwing, expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(errored.remote.outcome, 'error');
  assert.ok(errored.remote.reasons.some((r) => r.startsWith('start-failed')));
  assert.ok(errored.files.every((row) => row.ranOn === 'local'));
});

test('a start failure carries the child stderr tail, on one line, in the reason (unlisted shape)', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const transport = makeTransport();
  transport.start = async () => {
    const err = new Error('Command failed: git bundle create x.bundle refs/remote-shard/abc --not abc');
 // Long, multi-line stderr: only the last ~300 chars survive and the reason stays a single line.
    err.stderr = `${'x'.repeat(400)}\nfatal: Refusing to create empty bundle.\n`;
    throw err;
  };
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  const reason = result.remote.reasons.find((r) => r.startsWith('start-failed'));
  assert.ok(reason, `a start-failed reason is present: ${result.remote.reasons.join('; ')}`);
  assert.ok(reason.includes('Refusing to create empty bundle'), `the stderr text rides the reason: ${reason}`);
  assert.ok(!reason.includes('\n'), `the reason is one line: ${JSON.stringify(reason)}`);
  assert.ok(!reason.includes('x'.repeat(301)), `only the ~300-char tail is kept: ${reason.length} chars`);
  assert.equal(result.remote.outcome, 'error');
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a start failure with no stderr (or a Buffer stderr) keeps the diagnostic honest (unlisted shape)', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
 // No stderr at all -> the reason is the bare message, exactly as before this change.
  const bare = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport: makeTransport({ startThrows: true }), expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.deepEqual(bare.remote.reasons, ['start-failed: start boom']);

 // A Buffer stderr (execFileSync without `encoding`) is still surfaced.
  const buffered = makeTransport();
  buffered.start = async () => {
    const err = new Error('Command failed: git bundle create x.bundle');
    err.stderr = Buffer.from('fatal: Refusing to create empty bundle.\n');
    throw err;
  };
  const withBuffer = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport: buffered, expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.ok(
    withBuffer.remote.reasons.some((r) => r === 'start-failed: Command failed: git bundle create x.bundle stderr="fatal: Refusing to create empty bundle."'),
    `buffer stderr surfaced: ${withBuffer.remote.reasons.join('; ')}`,
  );
});

test('fetchReceipt returning null re-runs locally', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const runLocal = makeRunLocal();
  const transport = makeTransport({ statuses: [{ state: 'exited' }], receipt: null });
  const result = await runWithRemoteOffload({
    files, runLocal, transport, expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'error');
  assert.ok(result.remote.reasons.includes('receipt-missing'));
  assert.equal(transport.calls.cancel.length, 1);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a transport status throw falls back to local', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const transport = makeTransport();
  transport.status = async () => { throw new Error('status boom'); };
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'error');
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

// ── runWithRemoteOffload: a missing receipt names its cause ───────────────────────────────────────
test('a missing receipt names the job exit code and last log line when the transport can describe it', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const transport = makeTransport({ statuses: [{ state: 'exited' }], receipt: null });
  transport.describeJob = async () => ({ rc: 3, lastLine: 'member-run: runner wrote no usable result' });
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'error');
  assert.deepEqual(result.remote.reasons, ['receipt-missing: rc=3 last="member-run: runner wrote no usable result"']);
  assert.equal(transport.calls.cancel.length, 1);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a describeJob that throws degrades to the bare receipt-missing and still runs local', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const logs = [];
  const transport = makeTransport({ statuses: [{ state: 'exited' }], receipt: null });
  transport.describeJob = async () => { throw new Error('describe boom'); };
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected: binding(),
    log: (line) => logs.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'error');
  assert.deepEqual(result.remote.reasons, ['receipt-missing']);
  assert.ok(logs.some((line) => /describeJob failed on member-1: describe boom/.test(line)), `cause logged: ${logs.join(' | ')}`);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a transport with no describeJob keeps the bare receipt-missing reason (unlisted shape)', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const transport = makeTransport({ statuses: [{ state: 'exited' }], receipt: null });
  assert.equal(typeof transport.describeJob, 'undefined');
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.deepEqual(result.remote.reasons, ['receipt-missing']);
});

test('a describeJob with nothing to say (null rc, blank line) keeps the bare reason (unlisted shape)', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const transport = makeTransport({ statuses: [{ state: 'exited' }], receipt: null });
  transport.describeJob = async () => ({ rc: null, lastLine: '   ' });
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected: binding(),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.deepEqual(result.remote.reasons, ['receipt-missing']);
});

// ── runWithRemoteOffload: accepted receipt, FAIL re-runs locally ─────────────────────────────────
test('an accepted receipt keeps passes remote and re-runs FAILs locally', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const { remote } = splitForRemote(files);
  const expected = binding();
  const failedRemote = remote[0];
  const rows = remote.map((file) => ({ file, verdict: file === failedRemote ? 'fail' : 'pass', attempts: 1, seconds: 1 }));
  const runLocal = makeRunLocal({ [failedRemote]: 'pass' });
  const transport = makeTransport({ statuses: [{ state: 'exited' }], receipt: buildReceipt(expected, rows) });
  const result = await runWithRemoteOffload({
    files, runLocal, transport, expected,
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'accepted');
  assert.deepEqual(runLocal.calls.at(-1), [failedRemote], 'only the failed remote file re-runs locally');
  const failedRow = result.files.find((row) => row.file === failedRemote);
  assert.equal(failedRow.ranOn, 'local');
  assert.equal(failedRow.verdict, 'pass');
  const summary = summarize(result);
  assert.equal(summary.rc, 0);
  assert.equal(summary.remotePass, remote.length - 1);
  assert.equal(summary.pass, files.length);
});

test('a remote FAIL whose local re-run fails decides FAIL (local verdict wins)', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const { remote } = splitForRemote(files);
  const expected = binding();
  const failedLocal = remote[1];
  const rows = remote.map((file) => ({ file, verdict: file === failedLocal ? 'fail' : 'pass', attempts: 1, seconds: 1 }));
  const runLocal = makeRunLocal({ [failedLocal]: 'fail' });
  const result = await runWithRemoteOffload({
    files, runLocal, transport: makeTransport({ receipt: buildReceipt(expected, rows) }), expected,
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'accepted');
  assert.equal(result.files.find((row) => row.file === failedLocal).verdict, 'fail');
  assert.equal(summarize(result).rc, 1);
});

// ── summarize ───────────────────────────────────────────────────────────────────────────────────
test('summarize counts pass, fail and remotePass and sets rc', () => {
  const result = {
    files: [
      { file: 'a', verdict: 'pass', ranOn: 'remote' },
      { file: 'b', verdict: 'pass', ranOn: 'local' },
      { file: 'c', verdict: 'fail', ranOn: 'local' },
    ],
  };
  assert.deepEqual(summarize(result), { rc: 1, pass: 2, fail: 1, remotePass: 1 });
  assert.deepEqual(summarize({ files: [] }), { rc: 0, pass: 0, fail: 0, remotePass: 0 });
  assert.deepEqual(summarize(undefined), { rc: 0, pass: 0, fail: 0, remotePass: 0 });
});

// ── property test ───────────────────────────────────────────────────────────────────────────────
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('property: 200 random runs stay a permutation and never turn a local FAIL into remote PASS', async () => {
  const rand = mulberry32(0x9a9a);
  const int = (n) => Math.floor(rand() * n);
  for (let iter = 0; iter < 200; iter += 1) {
    const n = int(21);
    const files = Array.from({ length: n }, (_, i) => `p${iter}-f${i}.test.js`);
    const verdicts = {};
    for (const file of files) verdicts[file] = rand() < 0.25 ? 'fail' : 'pass';
    const runLocal = makeRunLocal(verdicts);
    const expected = binding();
    const mode = int(8);

    let transport;
    let platformNeutral = false;
    if (mode === 0) {
      transport = undefined;
    } else if (mode === 1) {
      transport = makeTransport({ cached: false });
    } else if (mode === 2) {
      transport = makeTransport({ pick: null });
    } else if (mode === 3 || mode === 4) {
      const { remote } = splitForRemote(files);
      const rows = remote.map((file) => ({ file, verdict: (mode === 3 && rand() < 0.3) ? 'fail' : 'pass', attempts: 1, seconds: 1 }));
      const receipt = mode === 3
        ? buildReceipt(expected, rows)
        : { ...buildReceipt(expected, rows), tree: 'f'.repeat(40) };
      transport = makeTransport({ receipt });
    } else if (mode === 5) {
      transport = makeTransport({ statuses: [{ state: 'lost' }] });
    } else if (mode === 6) {
      transport = makeTransport({ statuses: [{ state: 'running', heartbeatAt: 7 }], receipt: null });
    } else {
      transport = makeTransport({ startThrows: true });
    }

    const inputs = { files, runLocal, transport, expected, platformNeutral, silentBeats: 3 };
    const result = transport === undefined
      ? await runWithRemoteOffload({ ...inputs })
      : await runWithRemoteOffload({ ...inputs, setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate });

 // Permutation of the input.
    assert.deepEqual(result.files.map((row) => row.file), files, `mode ${mode} n ${n}: order/content preserved`);
    assert.equal(new Set(result.files.map((row) => row.file)).size, files.length, 'no duplicates');

 // A remote row is only ever a PASS.
    for (const row of result.files) {
      if (row.ranOn === 'remote') assert.equal(row.verdict, 'pass', 'remote rows are pass');
    }

 // Whenever remote results are not accepted, the verdicts equal an all-local run exactly.
    if (result.remote.outcome !== 'accepted') {
      for (const row of result.files) {
        assert.equal(row.ranOn, 'local', `mode ${mode}: rejected/lost/error ran local`);
        assert.equal(row.verdict, verdicts[row.file], `mode ${mode}: verdict equals all-local`);
      }
    }
  }
});

// ── extra shapes ────────────────────────────────────────────────────────────────────────────────
test('verifyReceipt compares lockHashes by key set, not object order', () => {
  const expected = binding();
  const files = ['a.test.js'];
  const reordered = Object.fromEntries(Object.entries(expected.lockHashes).reverse());
  const receipt = buildReceipt({ ...expected, lockHashes: reordered }, [{ file: 'a.test.js', verdict: 'pass', attempts: 1, seconds: 1 }]);
  assert.equal(verifyReceipt(receipt, expected, { files }).accept, true);
});

test('verifyReceipt with no requested files refuses any extra entry', () => {
  const expected = binding();
  const receipt = buildReceipt(expected, [{ file: 'a.test.js', verdict: 'pass', attempts: 1, seconds: 1 }]);
  const verdict = verifyReceipt(receipt, expected, {});
  assert.equal(verdict.accept, false);
  assert.ok(verdict.reasons.some((r) => r.startsWith('files-extra')));
});

test('a transport with no cachedAvailable cache proceeds to pick (no false zero-wait)', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const { remote } = splitForRemote(files);
  const expected = binding();
  const rows = remote.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 1 }));
  const transport = makeTransport({ receipt: buildReceipt(expected, rows) });
  delete transport.cachedAvailable;
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected,
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'accepted');
  assert.equal(transport.calls.pick.length, 1);
});

test('splitForRemote preserves duplicate file names as a multiset', () => {
  const files = ['a', 'a', 'b', 'b', 'c', 'c', 'd', 'd'];
  const { local, remote } = splitForRemote(files);
  assert.deepEqual([...local, ...remote].sort(), files.slice().sort());
  assert.equal(local.length + remote.length, files.length);
});

test('runWithRemoteOffload throws if the local runner drops a file (merge assertion)', async () => {
  const files = ['f0', 'f1', 'f2'];
  const runLocal = (subset) => Promise.resolve({ files: subset.slice(1).map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 0 })) });
  await assert.rejects(
    runWithRemoteOffload({ files, runLocal, transport: undefined, expected: binding() }),
    /no verdict for f0/,
  );
});

test('a cancel that throws is swallowed with a log line and the local fallback still happens', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const logs = [];
  const transport = makeTransport({ statuses: [{ state: 'lost' }] });
  transport.cancel = async () => { throw new Error('cancel boom'); };
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected: binding(), log: (line) => logs.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'lost');
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
  assert.ok(logs.some((line) => /cancel failed/.test(line)), `expected a cancel log, got ${JSON.stringify(logs)}`);
});

// ── hedge: a live-but-slow remote cannot push the wall past the local run ────────────────────────
test('a slow-but-heartbeating remote is cancelled after the local half plus the hedge grace', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const clock = fakeClock();
  let beat = 0;
  const transport = {
    calls: { start: [], cancel: [], fetch: [] },
    cachedAvailable: () => true,
    pickMember: async () => 'member-1',
    start: async (args) => { transport.calls.start.push(args); return { jobId: 'job-1' }; },
 // Always running with a fresh heartbeat: never silent, never lost, never exits.
    status: async () => { beat += 1; return { state: 'running', heartbeatAt: beat }; },
    fetchReceipt: async (args) => { transport.calls.fetch.push(args); return null; },
    cancel: async (args) => { transport.calls.cancel.push(args); },
  };
 // The local half resolves immediately (elapsed 0), so the grace is exactly minHedgeMs.
  const runLocal = makeRunLocal();
  const result = await runWithRemoteOffload({
    files, runLocal, transport, expected: binding(), platformNeutral: false,
    minHedgeMs: 500, hedgeFraction: 0.25, heartbeatMs: 100, silentBeats: 1000,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  assert.equal(result.remote.outcome, 'lost');
  assert.ok(result.remote.reasons.includes('remote-slower-than-local'), `reasons: ${result.remote.reasons}`);
  assert.equal(transport.calls.cancel.length, 1, 'cancelled exactly once');
  assert.equal(transport.calls.fetch.length, 0, 'no receipt fetched after the hedge');
  assert.equal(transport.calls.start.length, 1);
  assert.deepEqual(result.files.map((row) => row.file), files);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
 // The grace is 25% of the local duration (0), floored at minHedgeMs: cancelled at ~500ms, not before.
  assert.ok(clock.now() >= 500, `cancelled at ${clock.now()}ms, expected >= 500`);
});

test('the hedge grace scales with a slow local half (max of minHedgeMs and hedgeFraction x elapsed)', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const clock = fakeClock();
  let beat = 0;
  const transport = {
    calls: { cancel: [] },
    cachedAvailable: () => true,
    pickMember: async () => 'member-1',
    start: async () => ({ jobId: 'job-1' }),
    status: async () => { beat += 1; return { state: 'running', heartbeatAt: beat }; },
    fetchReceipt: async () => null,
    cancel: async (args) => { transport.calls.cancel.push(args); },
  };
 // The local half takes 4000ms of clock; grace = max(100, 0.25 * 4000) = 1000ms.
  const runLocal = (subset) => new Promise((resolve) => {
    clock.setTimer(() => resolve({ files: subset.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 0 })) }), 4000);
  });
  const result = await runWithRemoteOffload({
    files, runLocal, transport, expected: binding(), platformNeutral: false,
    minHedgeMs: 100, hedgeFraction: 0.25, heartbeatMs: 50, silentBeats: 1000,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  assert.equal(result.remote.outcome, 'lost');
  assert.ok(result.remote.reasons.includes('remote-slower-than-local'));
  assert.ok(clock.now() >= 4000 + 1000, `cancelled at ${clock.now()}ms, expected >= 5000`);
});

test('a remote that finishes inside the hedge grace is accepted', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const { remote } = splitForRemote(files);
  const clock = fakeClock();
  const expected = binding();
  const rows = remote.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 1 }));
  let n = 0;
  const transport = {
    calls: { cancel: [] },
    cachedAvailable: () => true,
    pickMember: async () => 'member-1',
    start: async () => ({ jobId: 'job-1' }),
    status: async () => { n += 1; return n < 3 ? { state: 'running', heartbeatAt: n } : { state: 'exited' }; },
    fetchReceipt: async () => buildReceipt(expected, rows),
    cancel: async (args) => { transport.calls.cancel.push(args); },
  };
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected, platformNeutral: false,
    minHedgeMs: 100000, hedgeFraction: 0.25, heartbeatMs: 100, silentBeats: 3,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  assert.equal(result.remote.outcome, 'accepted');
  assert.equal(transport.calls.cancel.length, 0);
  assert.equal(summarize(result).remotePass, remote.length);
});

test('a remote past its deadline is cancelled and re-run locally, and start receives deadlineMs', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const clock = fakeClock();
  let beat = 0;
  const startArgs = [];
  const transport = {
    calls: { cancel: [] },
    cachedAvailable: () => true,
    pickMember: async () => 'member-1',
    start: async (args) => { startArgs.push(args); return { jobId: 'job-1' }; },
    status: async () => { beat += 1; return { state: 'running', heartbeatAt: beat }; },
    fetchReceipt: async () => null,
    cancel: async (args) => { transport.calls.cancel.push(args); },
  };
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected: binding(), platformNeutral: false,
    remoteDeadlineMs: 5000, minHedgeMs: 60000, heartbeatMs: 100, silentBeats: 1000,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  assert.equal(result.remote.outcome, 'lost');
  assert.ok(result.remote.reasons.includes('remote-deadline'), `reasons: ${result.remote.reasons}`);
  assert.equal(transport.calls.cancel.length, 1);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
  assert.equal(startArgs.length, 1);
  assert.equal(startArgs[0].deadlineMs, 5000, 'transport.start receives the shard deadline');
});

// ── a rejecting local runner must not become an unhandled rejection ──────────────────────────────
test('a rejecting local runner rejects the call after cancelling the remote job', async () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const localError = new Error('local boom');
  const transport = makeTransport({ statuses: [{ state: 'running', heartbeatAt: 1 }], receipt: null });
  await assert.rejects(
    runWithRemoteOffload({
      files, runLocal: () => Promise.reject(localError), transport, expected: binding(),
      setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
    }),
    (err) => err === localError,
  );
  assert.equal(transport.calls.cancel.length, 1, 'the remote job is cancelled before the rejection propagates');
});

test('a rejecting local runner on the all-local path also rejects', async () => {
  const localError = new Error('local boom 2');
  await assert.rejects(
    runWithRemoteOffload({ files: ['f0', 'f1', 'f2'], runLocal: () => Promise.reject(localError), transport: undefined, expected: binding() }),
    (err) => err === localError,
  );
});

// ── duplicate input ──────────────────────────────────────────────────────────────────────────────
test('runWithRemoteOffload rejects a duplicate file list at entry', async () => {
  await assert.rejects(
    runWithRemoteOffload({ files: ['a.test.js', 'a.test.js'], runLocal: makeRunLocal(), transport: undefined, expected: binding() }),
    /duplicate file in input/,
  );
});

// ── computeBinding on a real temp git repo ──────────────────────────────────────────────────────
test('computeBinding hashes lockfiles and resolves the runner blob sha', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-shard-binding-'));
  try {
    const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git(['init', '-q']);
    fs.writeFileSync(path.join(root, 'runner.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{"name":"root"}\n');
    fs.mkdirSync(path.join(root, 'proj'));
    fs.writeFileSync(path.join(root, 'proj', 'package-lock.json'), '{"name":"proj"}\n');
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '-A']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'fixture']);
    const tree = git(['rev-parse', 'HEAD']);

    const expectedRootHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'package-lock.json'))).digest('hex');
    const expectedProjHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'proj', 'package-lock.json'))).digest('hex');
    const expectedRunnerSha = git(['rev-parse', 'HEAD:runner.js']);

    const computed = computeBinding({ repoRoot: root, tree, runnerPath: 'runner.js', projects: ['.', 'proj', 'missing'] });
    assert.equal(computed.tree, tree);
    assert.equal(computed.node, process.version);
    assert.deepEqual(computed.platform, { os: process.platform, arch: process.arch });
    assert.equal(computed.runnerSha, expectedRunnerSha);
    assert.equal(computed.lockHashes['.'], expectedRootHash);
    assert.equal(computed.lockHashes.proj, expectedProjHash);
    assert.equal(computed.lockHashes.missing, null, 'a missing lockfile binds to null');

 // The injected execFileSync seam is honoured.
    const calls = [];
    computeBinding({
      repoRoot: root, tree, runnerPath: 'runner.js', projects: [],
      execFileSync: (cmd, args, opts) => {
        calls.push({ cmd, args, cwd: opts && opts.cwd });
        return `${expectedRunnerSha}\n`;
      },
    });
    assert.deepEqual(calls, [{ cmd: 'git', args: ['rev-parse', `${tree}:runner.js`], cwd: root }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('computeBinding rejects a non-hex tree', () => {
  assert.throws(() => computeBinding({ repoRoot: '/tmp', tree: 'nope', runnerPath: 'r.js', projects: [] }), /40-character hex/);
});

// ── per-file platform neutrality ────────────────────────────────────────────────────────
//
// A remote receipt refused ONLY for `platform-mismatch` may still count, PER FILE, when the ledger
// proves that file's outcome is platform-independent at the run's exact input digest. These drive
// runWithRemoteOffload with an injected `neutral` fake built over the REAL ledger module (deriveNeutral
// Set / isNeutral) plus a constant digest map, so no graph build is needed.

const DIGEST_A = 'a1'.repeat(32);
const DIGEST_B = 'b2'.repeat(32);
const runOpts = { setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate };

// A darwin (arch arm64 by default) receipt for the REMOTE half of an 8-file split, every row
// carrying `inputDigest`.
function platformCase({ os = 'darwin', arch = 'arm64', digest = DIGEST_A, verdicts = {}, tree } = {}) {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}`);
  const { remote } = splitForRemote(files);
  const expected = binding();
  const rows = remote.map((file) => ({ file, verdict: verdicts[file] || 'pass', attempts: 1, seconds: 1, inputDigest: digest }));
  const bound = tree ? { ...expected, tree } : expected;
  const receipt = buildReceipt({ ...expected, platform: { os, arch } }, rows);
  return { files, remote, expected: bound, transport: makeTransport({ receipt }) };
}

// A `neutral` object over the REAL ledger derivations: `ledgerRows` become the neutral map, `digests`
// the coordinator's per-file digest, `exclude` the never-neutral set. `record` captures and (when a
// ledger path is given) persists.
function makeNeutral({ ledgerRows = [], digests = {}, exclude = [], enabled = true, ledgerPath: ledger } = {}) {
  const map = deriveNeutralSet(ledgerRows, { exclude: new Set(exclude) });
  const recorded = [];
  return {
    recorded,
    enabled,
    isNeutral: (file, digest) => isNeutral(map, file, digest),
    localDigest: (file) => (Object.hasOwn(digests, file) ? digests[file] : null),
    record: (rows) => {
      recorded.push(...rows);
      if (ledger) appendVerdicts(rows, { ledgerPath: ledger });
    },
  };
}

const digestMapFor = (files, digest) => Object.fromEntries(files.map((file) => [file, digest]));
const proofRows = (files, digest, os) => files.map((file) => ({ file, os, arch: os === 'darwin' ? 'arm64' : 'x64', inputDigest: digest, verdict: 'pass' }));

test('a refused darwin receipt is persisted per file, tagged darwin and accepted:false', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ledger-'));
  try {
    const ledger = path.join(dir, 'platform-verdicts.jsonl');
    const { files, remote, expected, transport } = platformCase({ digest: DIGEST_A });
    const result = await runWithRemoteOffload({ files, runLocal: makeRunLocal(), transport, expected, neutral: makeNeutral({ ledgerPath: ledger }), ...runOpts });
    assert.equal(result.remote.outcome, 'rejected');
    const rows = readVerdicts({ ledgerPath: ledger });
    assert.equal(rows.length, remote.length);
    for (const row of rows) {
      assert.equal(row.os, 'darwin');
      assert.equal(row.arch, 'arm64');
      assert.equal(row.inputDigest, DIGEST_A);
      assert.equal(row.verdict, 'pass');
      assert.equal(row.source, 'remote');
      assert.equal(row.accepted, false);
      assert.ok(typeof row.reason === 'string' && row.reason.startsWith('platform-mismatch'), row.reason);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unproven file re-runs locally and is counted as refused-not-proven', async () => {
  const { files, remote, expected, transport } = platformCase({ digest: DIGEST_A });
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected,
    neutral: makeNeutral({ digests: digestMapFor(remote, DIGEST_A) }), ...runOpts,
  });
  assert.equal(result.remote.outcome, 'rejected');
  assert.equal(result.remote.acceptedNeutral, 0);
  assert.equal(result.remote.refusedNotProven, remote.length);
  assert.equal(result.remote.refusedOther, 0);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a file proven neutral at the run digest is accepted as ranOn:remote', async () => {
  const { files, remote, expected, transport } = platformCase({ digest: DIGEST_A });
  const ledgerRows = [...proofRows(remote, DIGEST_A, 'linux'), ...proofRows(remote, DIGEST_A, 'darwin')];
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected,
    neutral: makeNeutral({ ledgerRows, digests: digestMapFor(remote, DIGEST_A) }), ...runOpts,
  });
  assert.equal(result.remote.outcome, 'accepted-neutral');
  assert.equal(result.remote.acceptedNeutral, remote.length);
  assert.equal(result.remote.refusedNotProven, 0);
  assert.equal(result.remote.refusedOther, 0);
  assert.equal(summarize(result).remotePass, remote.length);
  assert.ok(result.files.filter((row) => row.ranOn === 'remote').every((row) => row.verdict === 'pass'));
});

test('a FAIL on either platform at the digest revokes neutrality for that file only', async () => {
  for (const failOs of ['linux', 'darwin']) {
    const { files, remote, expected, transport } = platformCase({ digest: DIGEST_A });
    const ledgerRows = [
      ...proofRows(remote, DIGEST_A, 'linux'),
      ...proofRows(remote, DIGEST_A, 'darwin'),
      { file: remote[0], os: failOs, arch: 'x', inputDigest: DIGEST_A, verdict: 'fail' },
    ];
    const result = await runWithRemoteOffload({
      files, runLocal: makeRunLocal(), transport, expected,
      neutral: makeNeutral({ ledgerRows, digests: digestMapFor(remote, DIGEST_A) }), ...runOpts,
    });
    assert.equal(result.remote.outcome, 'accepted-neutral', failOs);
    assert.equal(result.remote.acceptedNeutral, remote.length - 1);
    assert.equal(result.remote.refusedNotProven, 1);
    assert.equal(result.remote.refusedOther, 0);
    const first = result.files.find((row) => row.file === remote[0]);
    assert.equal(first.ranOn, 'local', `${remote[0]} must re-run locally after a ${failOs} FAIL`);
  }
});

test('a changed run digest revokes a neutral proof', async () => {
  const { files, remote, expected, transport } = platformCase({ digest: DIGEST_B });
  const ledgerRows = [...proofRows(remote, DIGEST_A, 'linux'), ...proofRows(remote, DIGEST_A, 'darwin')];
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected,
    neutral: makeNeutral({ ledgerRows, digests: digestMapFor(remote, DIGEST_B) }), ...runOpts,
  });
  assert.equal(result.remote.outcome, 'rejected');
  assert.equal(result.remote.acceptedNeutral, 0);
  assert.equal(result.remote.refusedNotProven, remote.length);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a pinned / platform-sensitive file is never neutral even with both platform passes', async () => {
  const { files, remote, expected, transport } = platformCase({ digest: DIGEST_A });
  const ledgerRows = [...proofRows(remote, DIGEST_A, 'linux'), ...proofRows(remote, DIGEST_A, 'darwin')];
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected,
    neutral: makeNeutral({ ledgerRows, digests: digestMapFor(remote, DIGEST_A), exclude: [remote[0]] }), ...runOpts,
  });
  assert.equal(result.remote.acceptedNeutral, remote.length - 1);
  assert.equal(result.remote.refusedNotProven, 1);
  assert.equal(result.files.find((row) => row.file === remote[0]).ranOn, 'local');
});

test('platformSensitiveFiles flags each source-text reach for the running platform', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-platformsrc-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.test.js'), "if (process.platform === 'darwin') {}\n");
    fs.writeFileSync(path.join(dir, 'b.test.js'), "const os = require('node:os');\nos.type();\n");
    fs.writeFileSync(path.join(dir, 'c.test.js'), "const os = require('node:os');\nos.release();\n");
    fs.writeFileSync(path.join(dir, 'd.test.js'), "const os = require('node:os');\nos.platform();\n");
    fs.writeFileSync(path.join(dir, 'plain.test.js'), 'const x = 1;\n');
    const sensitive = platformSensitiveFiles(['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js', 'plain.test.js', 'missing.test.js'], { projectRoot: dir });
    assert.deepEqual([...sensitive].sort(), ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a non-platform refusal never accepts anything, even a proven-neutral file', async () => {
  const { files, remote, expected, transport } = platformCase({ digest: DIGEST_A, tree: 'e'.repeat(40) });
  const ledgerRows = [...proofRows(remote, DIGEST_A, 'linux'), ...proofRows(remote, DIGEST_A, 'darwin')];
  const result = await runWithRemoteOffload({
    files, runLocal: makeRunLocal(), transport, expected,
    neutral: makeNeutral({ ledgerRows, digests: digestMapFor(remote, DIGEST_A) }), ...runOpts,
  });
  assert.equal(result.remote.outcome, 'rejected');
  assert.ok(result.remote.reasons.some((reason) => reason.startsWith('tree-mismatch')));
  assert.equal(result.remote.acceptedNeutral, 0);
  assert.equal(result.remote.refusedOther, remote.length);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a platform-only refusal with no ledger wired re-runs everything locally and counts it', async () => {
  const { files, remote, expected, transport } = platformCase({ digest: DIGEST_A });
  const result = await runWithRemoteOffload({ files, runLocal: makeRunLocal(), transport, expected, ...runOpts });
  assert.equal(result.remote.outcome, 'rejected');
  assert.equal(result.remote.acceptedNeutral, 0);
  assert.equal(result.remote.refusedNotProven, remote.length);
  assert.equal(result.remote.refusedOther, 0);
});

test('enabled:false persists the rows but accepts nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ledger-off-'));
  try {
    const ledger = path.join(dir, 'platform-verdicts.jsonl');
    const { files, remote, expected, transport } = platformCase({ digest: DIGEST_A });
    const ledgerRows = [...proofRows(remote, DIGEST_A, 'linux'), ...proofRows(remote, DIGEST_A, 'darwin')];
    const result = await runWithRemoteOffload({
      files, runLocal: makeRunLocal(), transport, expected,
      neutral: makeNeutral({ ledgerRows, digests: digestMapFor(remote, DIGEST_A), enabled: false, ledgerPath: ledger }),
      ...runOpts,
    });
    assert.equal(result.remote.outcome, 'rejected');
    assert.equal(result.remote.acceptedNeutral, 0);
    assert.equal(result.remote.refusedNotProven, remote.length);
    assert.equal(readVerdicts({ ledgerPath: ledger }).length, remote.length, 'rows are persisted even when disabled');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('neutralEnabled is ON by default and only "0" turns it off', () => {
  assert.equal(neutralEnabled({}), true);
  assert.equal(neutralEnabled(undefined), true);
  assert.equal(neutralEnabled({ CTM_REMOTE_SHARD_NEUTRAL: '1' }), true);
  assert.equal(neutralEnabled({ CTM_REMOTE_SHARD_NEUTRAL: '0' }), false);
});

test('ledgerPath honours XDG_CACHE_HOME', () => {
  assert.equal(ledgerPath({ XDG_CACHE_HOME: '/var/tmp/xdg-neutrality-test' }), path.join('/var/tmp/xdg-neutrality-test', 'ctm-memda-test-results', 'platform-verdicts.jsonl'));
});

test('deriveNeutralSet needs a linux AND a darwin pass at the same digest, with no fail', () => {
  const linuxOnly = deriveNeutralSet([{ file: 'a', os: 'linux', inputDigest: DIGEST_A, verdict: 'pass' }]);
  assert.equal(linuxOnly.size, 0, 'a single platform proves nothing');
  const both = deriveNeutralSet([
    { file: 'a', os: 'linux', inputDigest: DIGEST_A, verdict: 'pass' },
    { file: 'a', os: 'darwin', inputDigest: DIGEST_A, verdict: 'pass' },
  ]);
  assert.equal(isNeutral(both, 'a', DIGEST_A), true);
  assert.equal(isNeutral(both, 'a', DIGEST_B), false, 'a different digest is not proven');
  assert.equal(isNeutral(both, 'b', DIGEST_A), false, 'an unknown file is not proven');
  assert.equal(isNeutral(both, 'a', 'not-a-digest'), false);
  const withFail = deriveNeutralSet([
    { file: 'a', os: 'linux', inputDigest: DIGEST_A, verdict: 'pass' },
    { file: 'a', os: 'darwin', inputDigest: DIGEST_A, verdict: 'pass' },
    { file: 'a', os: 'darwin', inputDigest: DIGEST_A, verdict: 'fail' },
  ]);
  assert.equal(withFail.size, 0, 'any FAIL row revokes neutrality');
  const excluded = deriveNeutralSet([
    { file: 'a', os: 'linux', inputDigest: DIGEST_A, verdict: 'pass' },
    { file: 'a', os: 'darwin', inputDigest: DIGEST_A, verdict: 'pass' },
  ], { exclude: new Set(['a']) });
  assert.equal(excluded.size, 0, 'the exclude set wins over proof');
});

test('appendVerdicts writes only rows with a 64-hex digest and reports the skipped count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ledger-append-'));
  try {
    const ledger = path.join(dir, 'platform-verdicts.jsonl');
    const res = appendVerdicts([
      { file: 'a', inputDigest: 'too-short', verdict: 'pass' },
      { file: 'b', inputDigest: DIGEST_A, verdict: 'pass', os: 'linux', arch: 'x64' },
    ], { ledgerPath: ledger });
    assert.deepEqual(res, { written: 1, skipped: 1 });
    const rows = readVerdicts({ ledgerPath: ledger });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].file, 'b');
    assert.equal(rows[0].v, 1);
    assert.equal(fs.statSync(ledger).mode & 0o777, 0o600, 'the ledger is owner-only');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readVerdicts skips a malformed line and a missing ledger is empty evidence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ledger-read-'));
  try {
    const ledger = path.join(dir, 'platform-verdicts.jsonl');
    fs.writeFileSync(ledger, `${JSON.stringify({ file: 'a', inputDigest: DIGEST_A, verdict: 'pass' })}\nnot json at all\n\n`);
    assert.equal(readVerdicts({ ledgerPath: ledger }).length, 1);
    assert.deepEqual(readVerdicts({ ledgerPath: path.join(dir, 'nope.jsonl') }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('localVerdictRows maps PASS/FAIL and always leaves inputDigest null (filled later, normalized)', () => {
  const out = localVerdictRows([
    { file: 'a', verdict: 'PASS' },
    { file: 'b', verdict: 'FAIL' },
    { file: 'c', verdict: 'CACHED' },
    { file: 'd', verdict: 'INCONCLUSIVE' },
    { file: 'e', verdict: 'PASS', ranOn: 'remote' },
    { file: 'f', verdict: 'PASS', digest: DIGEST_A },
  ], { os: 'linux', arch: 'x64' });
 // `f` carries a 64-hex runner digest, but that is the RAW-ambient result-cache digest -- a
 // different quantity from the platform-neutral one -- so it is NOT adopted here.
  assert.deepEqual(out.map((row) => [row.file, row.verdict, row.inputDigest, row.os, row.source]), [
    ['a', 'pass', null, 'linux', 'local'],
    ['b', 'fail', null, 'linux', 'local'],
    ['f', 'pass', null, 'linux', 'local'],
  ]);
});

test('appendLocalVerdicts ignores a 64-hex row.digest and writes the fileDigests value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ledger-local-'));
  try {
    const ledger = path.join(dir, 'platform-verdicts.jsonl');
    const calls = [];
    const fakeDigests = (files) => {
      calls.push([...files]);
      return new Map([['a', DIGEST_B], ['b', null]]);
    };
    const res = appendLocalVerdicts([
      { file: 'a', verdict: 'PASS', digest: DIGEST_A },
      { file: 'b', verdict: 'PASS' },
    ], { ledgerPath: ledger, repoRoot: '/repo', projectRoot: '/repo/proj', fileDigests: fakeDigests });
    assert.equal(res.written, 1);
    assert.equal(res.skipped, 1, 'a file whose normalized digest cannot be established is dropped');
    assert.equal(calls.length, 1, 'ONE fileDigests call for the whole batch (graph + blob map built once)');
    assert.deepEqual(calls[0], ['a', 'b']);
    const rows = readVerdicts({ ledgerPath: ledger });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].file, 'a');
    assert.equal(rows[0].inputDigest, DIGEST_B, 'the fileDigests value wins over the runner row digest');
    assert.notEqual(rows[0].inputDigest, DIGEST_A, 'the runner row digest is never reused');
    assert.equal(rows[0].source, 'local');
    assert.equal(rows[0].accepted, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('appendLocalVerdicts with no repo/project root cannot compute a digest and writes nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ledger-noroot-'));
  try {
    const ledger = path.join(dir, 'platform-verdicts.jsonl');
    const res = appendLocalVerdicts([{ file: 'a', verdict: 'PASS', digest: DIGEST_A }], { ledgerPath: ledger });
    assert.deepEqual(res, { written: 0, skipped: 1 });
    assert.equal(readVerdicts({ ledgerPath: ledger }).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildNeutral reads the ledger once and folds the pinned set into the exclude set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-buildneutral-'));
  try {
    const ledger = path.join(dir, 'platform-verdicts.jsonl');
    appendVerdicts([
      { file: 'tests/x.test.js', os: 'linux', arch: 'x64', inputDigest: DIGEST_A, verdict: 'pass' },
      { file: 'tests/x.test.js', os: 'darwin', arch: 'arm64', inputDigest: DIGEST_A, verdict: 'pass' },
    ], { ledgerPath: ledger });
    const { buildNeutral } = require('../tools/remote-shard/index.js');
    const base = { files: ['tests/x.test.js'], repoRoot: dir, projectRoot: dir, project: 'ctm', env: {}, log: () => {}, ledgerPath: ledger };
    const open = buildNeutral({ ...base, pinned: new Set() });
    assert.equal(open.size, 1);
    assert.equal(open.enabled, true);
    assert.equal(open.isNeutral('tests/x.test.js', DIGEST_A), true);
    const pinned = buildNeutral({ ...base, pinned: new Set(['tests/x.test.js']) });
    assert.equal(pinned.size, 0, 'a pinned file is never neutral');
    assert.equal(pinned.isNeutral('tests/x.test.js', DIGEST_A), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── NODE_OPTIONS normalization (the cross-platform digest fix) ───────────────────────────────────
//
// The coordinator's ambient NODE_OPTIONS carries the live-data-shield preload; a remote member's
// does not. Left raw, that single difference makes every digest differ across platforms. The
// platform ledger therefore digests the NORMALIZED NODE_OPTIONS (neutralNodeOptions), which drops the
// preloads tools/lib-test-env.js adds to every child anyway while keeping every real flag.

test('neutralNodeOptions strips only the lib-test-env preloads and keeps real flags in order', () => {
 // The brief's cases.
  assert.equal(neutralNodeOptions('--require=/home/x/.memda/bin/live-data-shield/live-data-shield.cjs'), '');
  assert.equal(neutralNodeOptions('--max-old-space-size=4096 --require=/a/b/live-data-shield.cjs'), '--max-old-space-size=4096');
  assert.equal(neutralNodeOptions('-r /x/live-data-shield.cjs'), '');
  assert.equal(neutralNodeOptions('--require "/p q/live-data-shield.cjs"'), '');
  assert.equal(neutralNodeOptions('--require=/x/other.js'), '--require=/x/other.js');
  assert.equal(neutralNodeOptions(''), '');
 // Unlisted shapes (probed): the `-r=` form, a non-guard value with a space kept verbatim, a
 // trailing valueless `--require`, several requires with order preserved, and the other guards.
  assert.equal(neutralNodeOptions('-r=/x/env-guard.js --trace-warnings'), '--trace-warnings');
  assert.equal(neutralNodeOptions('--require=/x/test-exit-tripwire.js -r /y/hermetic-agent-child-process-preload.js'), '');
  assert.equal(neutralNodeOptions('--require /z/external-network-guard.js --stack-size=2048'), '--stack-size=2048');
  assert.equal(neutralNodeOptions('--require'), '--require');
  assert.equal(neutralNodeOptions('-r /x/other.js -r /y/live-data-shield.cjs'), '-r /x/other.js');
  assert.equal(neutralNodeOptions('  --max-old-space-size=4096  '), '--max-old-space-size=4096');
 // A non-guard quoted value keeps its (dequoted) text; the join is by single spaces, per the
 // documented contract -- the result is only ever a digest string, never re-parsed by node.
  assert.equal(neutralNodeOptions('--require="/p q/other.js"'), '--require=/p q/other.js');
});

test('neutralNodeOptions defaults to the ambient process.env.NODE_OPTIONS (undefined reads it)', () => {
  const original = process.env.NODE_OPTIONS;
  try {
    delete process.env.NODE_OPTIONS;
    assert.equal(neutralNodeOptions(undefined), '', 'no ambient value normalizes to the empty string');
    assert.equal(neutralNodeOptions(), '');
    process.env.NODE_OPTIONS = '--max-old-space-size=4096 --require=/x/live-data-shield.cjs';
    assert.equal(neutralNodeOptions(), '--max-old-space-size=4096');
  } finally {
    if (original === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = original;
  }
});

// A digestForTest graph/blobShaOf small enough to need no repo, git or acorn-walk: one file with no
// requires, rooted at os.tmpdir() (a non-git root, so the asset row falls back to the caller's map).
const DIGEST_FILE = 'tests/neutral-options-fixture.test.js';
function digestOptions(extra) {
  return {
    graph: { edges: new Map([[DIGEST_FILE, new Set()]]), readEdges: new Map() },
    rootDir: os.tmpdir(),
    tier: 'unit',
    fileTimeoutMs: 1000,
    resourceClass: ['pure'],
    component: 'ctm',
    blobShaOf: new Map([[DIGEST_FILE, 'c'.repeat(40)]]),
    ...extra,
  };
}

test('digestForTest: a shield-normalized nodeOptions makes two ambient values equal; a real flag differs', () => {
  const withShield = digestForTest(DIGEST_FILE, digestOptions({
    nodeOptions: neutralNodeOptions('--require=/home/x/.memda/bin/live-data-shield/live-data-shield.cjs'),
  }));
  const without = digestForTest(DIGEST_FILE, digestOptions({ nodeOptions: neutralNodeOptions('') }));
  assert.equal(withShield.digest, without.digest, 'the shield preload must not move the platform-ledger digest');
 // The manifest row carries the normalized value, not the raw shield token.
  assert.ok(withShield.manifest.some(([k, n, v]) => k === 'toolchain' && n === 'NODE_OPTIONS' && v === ''));
  const flagged = digestForTest(DIGEST_FILE, digestOptions({ nodeOptions: neutralNodeOptions('--max-old-space-size=4096') }));
  assert.notEqual(flagged.digest, without.digest, 'a real node flag still moves the digest');
  assert.ok(flagged.manifest.some(([k, n, v]) => k === 'toolchain' && n === 'NODE_OPTIONS' && v === '--max-old-space-size=4096'));
});

test('digestForTest with no nodeOptions still reads process.env.NODE_OPTIONS (result-cache digest unchanged)', () => {
  const original = process.env.NODE_OPTIONS;
  try {
    process.env.NODE_OPTIONS = '--max-old-space-size=4096 --require=/x/live-data-shield.cjs';
    const raw = digestForTest(DIGEST_FILE, digestOptions()).digest; // no nodeOptions -> ambient
    assert.ok(digestForTest(DIGEST_FILE, digestOptions()).manifest
      .some(([k, n, v]) => k === 'toolchain' && n === 'NODE_OPTIONS' && v === process.env.NODE_OPTIONS));
    process.env.NODE_OPTIONS = '--another-flag';
    const raw2 = digestForTest(DIGEST_FILE, digestOptions()).digest;
    assert.notEqual(raw, raw2, 'the raw ambient value still moves the result-cache digest');
 // An explicit nodeOptions reproduces exactly the digest the ambient value used to give: the
 // override is the only difference, so no other row changed.
    const injected = digestForTest(DIGEST_FILE, digestOptions({ nodeOptions: '--another-flag' })).digest;
    assert.equal(injected, raw2);
  } finally {
    if (original === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = original;
  }
});

test('fileDigests resolves the same digests with and without the ambient shield preload', () => {
  const repoRoot = path.resolve(__dirname, '..');
 // tests/remote-shard-core.test.js lives at the REPO ROOT, so its project is `root` and its
 // project root IS the repo root. Handed to fileDigests as a project-relative key under the ctm
 // project (`packages/ctm/tests...`) it names a path that does not exist: the descriptor
 // then refuses it as `unknown-blob`, so EVERY digest comes back null and the run lands in the
 // acorn-walk-absent branch below for the WRONG reason -- with no `digest runtime unavailable`
 // line to match, which is exactly the assertion that failed on a checkout that HAS acorn-walk
 // (a symlinked node_modules, as the post-merge verifier has). Resolve it where it really is.
  const projectRoot = repoRoot;
  const project = 'root';
  const files = ['tests/remote-shard-core.test.js'];
  const original = process.env.NODE_OPTIONS;
  try {
    const logs = [];
 // The coordinator's ambient: the live-data-shield preload PLUS a real flag. fileDigests must
 // digest the NORMALIZED value -- shield stripped, every real flag kept in order.
    process.env.NODE_OPTIONS = '--max-old-space-size=4096 --require=/home/x/.memda/bin/live-data-shield/live-data-shield.cjs';
    const fromAmbient = fileDigests(files, { repoRoot, projectRoot, project, log: (l) => logs.push(l) });
 // The SAME run with the normalized value injected explicitly. Nothing else about the run
 // differs, so a digest of the RAW ambient above would not match this one; neither would an
 // empty NODE_OPTIONS row (the real flag survives).
    const fromExplicit = fileDigests(files, { repoRoot, projectRoot, project, nodeOptions: '--max-old-space-size=4096' });
    assert.deepEqual([...fromAmbient], [...fromExplicit],
      'fileDigests must digest the shield-normalized NODE_OPTIONS, not the raw ambient');
    if (typeof fromExplicit.get(files[0]) === 'string') {
 // The impact-graph parser is installed: the ambient produced the SAME NON-NULL digest as the
 // explicit override, so the real digest path ran with the flag kept. (That a real flag still
 // MOVES the digest is pinned one layer down by the digestForTest cases above; a third real
 // fileDigests call here would rebuild the whole impact graph again and push this unit file
 // past its 60 s budget on a loaded verifier.)
      assert.notEqual(fromExplicit.get(files[0]), null);
    } else {
 // acorn-walk is not installed in this checkout, so fileDigests returns null for every file
 // (its documented disabled path). The normalization is proven one layer down by the
 // digestForTest tests above; assert the documented fallback is what we saw.
      assert.equal(fromExplicit.get(files[0]), null);
      assert.ok(logs.some((l) => l.includes('digest runtime unavailable')), 'the acorn-walk-absent path is reported');
    }
  } finally {
    if (original === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = original;
  }
});
