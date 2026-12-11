'use strict';

// The start-time reader of tools/test-broker-context.js is the ONE authority for "which process is
// this pid", so it must be bounded (a `ps` that never answers must not hang a wrapper), must not
// spawn at all on Linux, and must say WHY a read failed -- "unavailable" cannot distinguish a
// timed-out probe from a departed process. The strings it returns are persisted in broker and
// registry records and compared with what other processes read from `ps`, so the format is pinned
// here byte for byte, with T3 checking the Linux path against `ps` itself.
//
// T1/T2/T4 exercise the injected ps and /proc paths; T3 is the live Linux equivalence check and
// skips elsewhere, where /proc is not the start-time source.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { processStart, processStartDetailed, processStarts, registerBrokerContext, parentPidOf: brokerParentPidOf } = require('../tools/test-broker-context.js');
// The ancestor-chain reader of the delegation entry, which shares the /proc seam (T5) but keeps its
// own failure contract: its `ps` fallback THROWS where the broker's returns null.
const { parentPidOf: delegationParentPidOf } = require('../tools/test-slot-delegation/parts/01-validate-descriptor.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-process-start-'));
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* disposable scratch */ } });

function timeoutError() { return Object.assign(new Error('spawnSync ps ETIMEDOUT'), { code: 'ETIMEDOUT' }); }

// An INDEPENDENT rendering of the LC_ALL=C TZ=UTC `lstart` line, derived from toUTCString rather
// than from the module's own formatter, so the format is checked against something other than the
// code under test.
function psShaped(epochSeconds) {
  const [weekday, rest] = new Date(epochSeconds * 1000).toUTCString().split(', ');
  const [day, month, year, clock] = rest.split(' ');
  return `${weekday} ${month} ${day.padStart(2, ' ')} ${clock} ${year}`;
}

test('T1: a timed-out ps reports ps-timeout and is retried exactly once', () => {
  let calls = 0;
  const result = processStartDetailed(4242, {
    platform: 'darwin',
    execFileSync: () => { calls += 1; throw timeoutError(); },
  });
  assert.deepEqual(result, { start: null, reason: 'ps-timeout' });
  assert.equal(calls, 2, 'one attempt plus exactly one retry');
});

test('T1: any other spawn failure is ps-failed, and empty output is ps-empty', () => {
  let failedCalls = 0;
  const failed = processStartDetailed(4242, {
    platform: 'darwin',
    execFileSync: () => { failedCalls += 1; throw new Error('spawnSync ps ENOENT'); },
  });
  assert.deepEqual(failed, { start: null, reason: 'ps-failed' });
  assert.equal(failedCalls, 2, 'a plain failure is retried once too');

  let emptyCalls = 0;
  const empty = processStartDetailed(4242, {
    platform: 'darwin',
    execFileSync: () => { emptyCalls += 1; return '   \n'; },
  });
  assert.deepEqual(empty, { start: null, reason: 'ps-empty' });
  assert.equal(emptyCalls, 1, 'a departed pid prints nothing -- that is an answer, not a transient failure');
});

test('T1: the ps path runs under an explicit timeout in the pinned locale, and success is not retried', () => {
  const seen = [];
  const start = processStartDetailed(process.pid, {
    platform: 'darwin',
    execFileSync: (file, args, options) => { seen.push({ file, args, options }); return 'Sun Nov  9 03:12:45 2026\n'; },
  });
  assert.deepEqual(start, { start: 'Sun Nov  9 03:12:45 2026', reason: null });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].file, 'ps');
  assert.deepEqual(seen[0].args, ['-o', 'lstart=', '-p', String(process.pid)]);
  assert.ok(Number.isFinite(seen[0].options.timeout) && seen[0].options.timeout > 0, 'ps must never run unbounded');
  assert.equal(seen[0].options.env.LC_ALL, 'C');
  assert.equal(seen[0].options.env.TZ, 'UTC');
  assert.equal(seen[0].options.encoding, 'utf8');
});

test('T1: the public contract survives -- processStart still answers a string or null', () => {
  assert.equal(processStart(process.pid, () => 'Sun Nov  9 03:12:45 2026'), 'Sun Nov  9 03:12:45 2026');
  assert.equal(processStart(process.pid, () => { throw timeoutError(); }), null);
});

test('T1: the batch form is one bounded ps with one retry, and fails closed to an empty map', () => {
  let calls = 0;
  const options = [];
  const starts = processStarts([1, 2], (file, args, opts) => { calls += 1; options.push(opts); throw timeoutError(); }, { platform: 'darwin' });
  assert.equal(starts.size, 0, 'an unanswerable ps is an empty map');
  assert.equal(calls, 2, 'one attempt plus exactly one retry');
  assert.ok(options.every((opts) => Number.isFinite(opts.timeout) && opts.timeout > 0), 'the batch ps is bounded too');
});

// The correction from the Linux run: an explicitly injected reader is the caller saying "read the
// start time THIS way", and it must win over the /proc default on every platform. The broker, the
// registry and their tests inject one; silently ignoring it turns an injected answer into a real
// /proc answer for a pid the caller never named.
test('T1: an injected reader wins over the linux /proc default, in all three entry points', () => {
  const calls = [];
  const reader = (file, args) => { calls.push([file, args]); return 'Sun Nov  9 03:12:45 2026\n'; };
  assert.deepEqual(processStartDetailed(process.pid, { platform: 'linux', execFileSync: reader }), { start: 'Sun Nov  9 03:12:45 2026', reason: null });
  assert.equal(processStart(process.pid, reader), 'Sun Nov  9 03:12:45 2026');
  assert.equal(calls.length, 2, 'the injected reader is what ran, never the /proc path');
  assert.deepEqual(calls[0], ['ps', ['-o', 'lstart=', '-p', String(process.pid)]]);
  assert.equal(processStarts([process.pid], () => `  ${process.pid} Sun Nov  9 03:12:45 2026\n`, { platform: 'linux' }).get(process.pid),
    'Sun Nov  9 03:12:45 2026', 'the batch form honours the injected reader as well');

  // A failing injected reader is a ps failure (its own reasons), not a /proc one.
  assert.deepEqual(processStartDetailed(process.pid, { platform: 'linux', execFileSync: () => { throw new Error('denied'); } }),
    { start: null, reason: 'ps-failed' });
});

function procStat({ pid = 4242, comm = 'node', starttime }) {
  const fields = [String(pid), `(${comm})`];
  for (let field = 3; field <= 21; field += 1) fields.push('0');
  fields.push(String(starttime));
  return `${fields.join(' ')}\n`;
}

function writeProcRoot(name, { btime, processes = {}, statDirs = [] }) {
  const root = fs.mkdtempSync(path.join(TMP, `${name}-`));
  fs.writeFileSync(path.join(root, 'stat'), `cpu  1 2 3\n${btime === undefined ? '' : `btime ${btime}\n`}processes 7\n`);
  for (const [pid, body] of Object.entries(processes)) {
    fs.mkdirSync(path.join(root, pid));
    fs.writeFileSync(path.join(root, pid, 'stat'), body);
  }
  for (const pid of statDirs) {
    fs.mkdirSync(path.join(root, String(pid)), { recursive: true });
    fs.mkdirSync(path.join(root, String(pid), 'stat'));
  }
  return root;
}

test('T2: /proc/<pid>/stat is parsed after the last ")" -- comm may hold spaces and parens', () => {
  const btime = 1700000000;
  const starttime = 12345678;
  const pid = 4194303; // far above this host's live process numbers: a ps answer cannot stand in for it
  const procRoot = writeProcRoot('proc', {
    btime,
    processes: { [pid]: procStat({ pid, comm: 'we ird) comm (with) parens', starttime }) },
  });
  const expected = psShaped(btime + Math.floor(starttime / 100));
  assert.match(expected, /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4}$/, 'the expectation is a ps-shaped lstart line');
  // No reader is injected: on Linux the /proc entry is the DEFAULT source. The fixture's pid is
  // far above this host's live process numbers and its answer is a fixed epoch, so a `ps`-derived
  // answer could not masquerade as this one.
  const result = processStartDetailed(pid, { platform: 'linux', procRoot });
  assert.deepEqual(result, { start: expected, reason: null });
  assert.equal(processStarts([pid], undefined, { platform: 'linux', procRoot }).get(pid), expected,
    'the batch form reads the same /proc entry to the same string');
});

test('T2: a missing pid is no-such-process, an unreadable entry is proc-unreadable', () => {
  const procRoot = writeProcRoot('proc-missing', { btime: 1700000000, processes: { 4242: procStat({ starttime: 1 }) }, statDirs: [7777] });
  assert.deepEqual(processStartDetailed(999999, { platform: 'linux', procRoot }), { start: null, reason: 'no-such-process' });
  assert.deepEqual(processStartDetailed(7777, { platform: 'linux', procRoot }), { start: null, reason: 'proc-unreadable' }, 'a directory where stat should be');
  assert.deepEqual(processStarts([999999], undefined, { platform: 'linux', procRoot }).size, 0);
});

test('T2: without btime (or without a parsable starttime) the linux read is proc-unreadable', () => {
  const noBtime = writeProcRoot('proc-nobtime', { processes: { 4242: procStat({ starttime: 1 }) } });
  assert.deepEqual(processStartDetailed(4242, { platform: 'linux', procRoot: noBtime }), { start: null, reason: 'proc-unreadable' });

  const shortStat = writeProcRoot('proc-short', { btime: 1700000000, processes: { 4242: '4242 (node) S 1 2\n' } });
  assert.deepEqual(processStartDetailed(4242, { platform: 'linux', procRoot: shortStat }), { start: null, reason: 'proc-unreadable' });
});

test('T2: an invalid pid is no-such-process, never a ps call', () => {
  for (const pid of [0, -1, 1.5, Number.NaN, 'x']) {
    assert.deepEqual(processStartDetailed(pid, { platform: 'linux', execFileSync: () => { throw new Error('no spawn'); } }), { start: null, reason: 'no-such-process' }, `pid ${String(pid)}`);
  }
});

test('T3: on Linux the /proc answer equals ps -o lstart= byte for byte', (t) => {
  if (process.platform !== 'linux') {
    t.skip(`linux-only: on ${process.platform} the start-time source is ps, not /proc`);
    return;
  }
  let ps = null;
  try {
    ps = String(execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    })).trim();
  } catch { /* ps is denied here; the injected-path tests above still pin the format */ }
  if (!ps) {
    t.skip('ps is unavailable on this host, so the live equivalence cannot be checked');
    return;
  }
  assert.equal(processStartDetailed(process.pid).start, ps, 'the /proc reader and ps must agree byte for byte');
  assert.equal(processStart(process.pid), ps);
  assert.equal(processStarts([process.pid]).get(process.pid), ps, 'the batch form agrees with both');
});

// T5: the PARENT-pid reader, which both bin modules share. The /proc seam is only tried on Linux and
// only when no `execFileSync` was injected; a null seam answer falls through to the ps call, and each
// module keeps its own failure contract there (broker null, delegation THROW). Everything is injected
// -- no case below reads the real host's procfs or spawns a real ps.
test('T5: parentPidOf reads the Linux /proc seam, falls back to ps on null, and gates on platform', () => {
  const readers = [
    ['tools/test-broker-context.js', brokerParentPidOf],
    ['tools/test-slot-delegation/parts/01-validate-descriptor.js', delegationParentPidOf],
  ];
  for (const [name, parentPidOf] of readers) {
    let psCalls = 0;
    const ps = () => { psCalls += 1; return '77\n'; };

    let seamCalls = 0;
    const seam = () => { seamCalls += 1; return 4242; };
    assert.equal(parentPidOf(4242, undefined, { platform: 'linux', procParentPid: seam }), 4242,
      `${name}: the Linux seam answers the parent`);
    assert.equal(seamCalls, 1, `${name}: the seam is consulted once`);
    assert.equal(psCalls, 0, `${name}: a seam answer never spawns ps`);

    let nullSeamCalls = 0;
    const nullSeam = () => { nullSeamCalls += 1; return null; };
    assert.equal(parentPidOf(4242, ps, { platform: 'linux', procParentPid: nullSeam }), 77,
      `${name}: a null seam answer falls back to ps`);
    assert.equal(nullSeamCalls, 1);
    assert.equal(psCalls, 1, `${name}: the fallback spawned ps exactly once`);

    let darwinSeamCalls = 0;
    const darwinSeam = () => { darwinSeamCalls += 1; return 4242; };
    assert.equal(parentPidOf(4242, ps, { platform: 'darwin', procParentPid: darwinSeam }), 77,
      `${name}: another platform uses ps`);
    assert.equal(darwinSeamCalls, 0, `${name}: the seam is never consulted off Linux`);

    // A legacy caller that injects only execFileSync keeps the ps-only path: no platform was named,
    // and the injected reader said how to read the parent.
    assert.equal(parentPidOf(4242, ps), 77, `${name}: execFileSync-only callers keep the ps path`);
  }

  // Each module's own failure contract survives the seam: the broker answers null, delegation throws.
  assert.equal(brokerParentPidOf(4242, () => { throw new Error('ps failed'); }, { platform: 'darwin' }), null);
  assert.throws(() => delegationParentPidOf(4242, () => { throw new Error('ps failed'); }, { platform: 'darwin' }),
    /ps failed/);

  // With NO injection at all, Linux must answer from the seam without spawning ps.
  if (process.platform === 'linux') {
    const childProcess = require('node:child_process');
    const original = childProcess.execFileSync;
    childProcess.execFileSync = () => { throw new Error('ps must not be spawned on Linux'); };
    try {
      assert.equal(brokerParentPidOf(process.pid), process.ppid, 'the broker default source is the Linux seam');
      assert.equal(delegationParentPidOf(process.pid), process.ppid, 'the delegation default source is the Linux seam');
      assert.equal(brokerParentPidOf(1), 0, 'pid 1 has ppid 0');
    } finally {
      childProcess.execFileSync = original;
    }
  }
});

test('T4: registerBrokerContext names the reason the owner start could not be read', () => {
  assert.throws(
    () => registerBrokerContext({
      env: {},
      owner: { pid: process.pid, ppid: process.ppid },
      processStart: () => null,
      processStartDetailed: (pid) => processStartDetailed(pid, { platform: 'darwin', execFileSync: () => { throw timeoutError(); } }),
    }),
    (error) => {
      assert.match(error.message, /live self-or-ancestor owner pid and ppid/);
      assert.match(error.message, /start time unreadable: ps-timeout/);
      return true;
    },
  );

  // A start that WAS readable needs no reason, and the detailed reader is not consulted for it.
  assert.throws(
    () => registerBrokerContext({
      env: {},
      owner: { pid: process.pid, ppid: process.ppid },
      processStart: () => 'Sun Nov  9 03:12:45 2026',
      processStartDetailed: () => { throw new Error('must not be consulted when the start was read'); },
      isDescendantOf: () => false,
    }),
    /live self-or-ancestor owner pid and ppid$/,
  );
});
