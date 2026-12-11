'use strict';

// Every main-thread stall record written on Linux carries the
// main thread's blocking wait channel (`wchan`) and the command lines of its live children,
// so the next spawn-shaped stall is diagnosable from one log line. The native stack sample
// is macOS-only, and the spawn census cannot see spawnSync.
//
// The watchdog runs on a worker thread -- it is NOT the main thread -- so it may read /proc
// synchronously while the main thread is wedged. These tests drive that read through
// `createWatchdogTicker()`'s injected `readFile`/`platform` seams (the same pattern as
// watchdog-worker-measured-suspension.test.js: a fake clock, no real stall, nothing spawned),
// plus a direct contract test of `linuxMainEvidence()`'s omit-on-error behaviour.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Worker } = require('node:worker_threads');

const { createWatchdogTicker, linuxMainEvidence, resolveWaitPeers } = require('../workers/watchdog-worker');
const { waitFor } = require('../../../tools/wait-for');

const T0 = 1_800_000_000_000; // fixed fake epoch: no wall clock, no flake

// A stand-in for `fs.readFileSync` over a fixed path -> contents map. Any unlisted path
// throws ENOENT, exactly like the real thing on a kernel without that file.
function fakeProc(files) {
  const calls = [];
  const readFile = (file) => {
    calls.push(file);
    if (Object.prototype.hasOwnProperty.call(files, file)) return files[file];
    const err = new Error(`ENOENT: no such file or directory, open '${file}'`);
    err.code = 'ENOENT';
    throw err;
  };
  return { readFile, calls };
}

function makeTicker(overrides = {}) {
  const state = { t: T0, wallMs: T0, cpuMs: 0, messages: [], records: [] };
  const ticker = createWatchdogTicker({
    now: () => state.t,
    readHeartbeat: () => ({ wallMs: state.wallMs, cpuMs: state.cpuMs }),
    readOpStamp: () => ({ op: 'none', sessionId8: 'none', opStartedAtMs: 0 }),
    cpuMs: () => state.cpuMs,
    post: (msg) => state.messages.push(msg),
    // writeRecord now receives the whole stall ROW, at stall END (it used to receive
    // the gap in ms at the moment the stall crossed recordMs).
    writeRecord: (row) => state.records.push(row),
    logPath: '/tmp/ctm-watchdog-linux-evidence/stalls.jsonl',
    platform: 'linux',
    pid: 4242,
    intervalMs: 50,
    thresholdMs: 500,
    recordMs: 2000,
    ...overrides,
  });
  return { state, ticker };
}

// One healthy tick to establish lastTickAt, then a stall past recordMs, then the recovery tick
// that closes the row window and writes the row. The clock advances in sub-`SUSPEND_SELF_LATE_MS`
// steps: a single 2000 ms jump would be read as a measured suspension of the worker
// itself, and `resumedAt` would zero the main gap.
function tickToRecord(h) {
  h.ticker.tick();
  h.state.t = T0 + 1000;
  h.ticker.tick(); // stall opens, below recordMs — nothing captured yet
  h.state.t = T0 + 2000;
  h.ticker.tick(); // crosses recordMs — the /proc snapshot is captured here
  h.state.wallMs = T0 + 2000; // the main thread came back
  h.state.t = T0 + 2050;
  h.ticker.tick(); // the heartbeat caught up — the row is written here
}

test('a linux stall record carries wchan and the children command lines', () => {
  const proc = fakeProc({
    '/proc/4242/task/4242/wchan': 'anon_pipe_read',
    '/proc/4242/task/4242/children': '42 43\n',
    '/proc/42/cmdline': 'git\0ls-files\0',
    '/proc/43/cmdline': 'git\0check-ignore\0-q\0',
  });
  const h = makeTicker({ readFile: proc.readFile });

  tickToRecord(h);

  assert.equal(h.state.records.length, 1, 'the stall is recorded exactly once');
  assert.equal(h.state.records[0].blockedMs, 2000, 'the row carries the stall itself, start to resume');
  assert.equal(h.state.records[0].startedAt, T0, 'the row names the last pre-stall main-thread stamp');
  assert.equal(h.state.records[0].endedAt, T0 + 2000, 'and the resume stamp');
  assert.deepEqual(h.state.records[0].linux, {
    wchan: 'anon_pipe_read',
    children: [{ pid: 42, cmd: 'git ls-files' }, { pid: 43, cmd: 'git check-ignore -q' }],
  });
  // The snapshot is taken twice — once when the window opens, once at stall end — so the
  // deltas (majflt, run-queue wait) are counts over the stall and not guesses.
  const manifest = [
    '/proc/4242/task/4242/wchan',
    '/proc/4242/task/4242/children',
    '/proc/42/cmdline',
    '/proc/43/cmdline',
    '/proc/4242/task/4242/stat',
    '/proc/4242/task/4242/schedstat',
    '/proc/4242/status',
    '/proc/pressure/cpu',
    '/proc/pressure/io',
    '/proc/pressure/memory',
  ];
  // The opening tick ALSO takes wait sample #1, which reads /proc/<pid>/task/<pid>/syscall
  // once -- so the linux manifest is followed by that one syscall read before the closing snapshot.
  assert.deepEqual(proc.calls, [...manifest, '/proc/4242/task/4242/syscall', ...manifest], 'the manifest and each child cmdline are read once per snapshot');
});

test('a fully unreadable /proc still writes the row, without linux, and the tick does not throw', () => {
  const h = makeTicker({ readFile: () => { throw new Error('EACCES: permission denied'); } });

  h.ticker.tick();
  h.state.t = T0 + 1000;
  h.ticker.tick();
  h.state.t = T0 + 2000;
  assert.doesNotThrow(() => h.ticker.tick(), 'the tick must survive a total /proc failure');
  h.state.wallMs = T0 + 2000;
  h.state.t = T0 + 2050;
  assert.doesNotThrow(() => h.ticker.tick(), 'and so must the row write');

  assert.equal(h.state.records.length, 1, 'the row is still written');
  assert.equal(h.state.records[0].blockedMs, 2000);
  assert.equal(h.state.records[0].linux, null, 'no linux field is attached when everything failed');
});

test('a darwin platform never reads /proc', () => {
  let reads = 0;
  const h = makeTicker({
    platform: 'darwin',
    readFile: () => { reads += 1; return ''; },
  });

  tickToRecord(h);

  assert.equal(reads, 0, '/proc evidence is linux-only');
  assert.equal(h.state.records.length, 1);
  assert.equal(h.state.records[0].linux, null);
});

test('a stall below recordMs reads no /proc at all', () => {
  const proc = fakeProc({});
  const h = makeTicker({ readFile: proc.readFile });
  h.ticker.tick();
  h.state.t = T0 + 1000; // past thresholdMs (500), below recordMs (2000)
  h.ticker.tick();
  h.state.wallMs = T0 + 1000;
  h.state.t = T0 + 1050;
  h.ticker.tick();

  assert.equal(h.state.records.length, 0, 'nothing is recorded below recordMs');
  assert.deepEqual(proc.calls, [], 'and nothing is read from /proc');
});

// ==========================================================================================
// The per-tick wait sampler and its budget
// ==========================================================================================

// The observation in fixture form: the main thread blocked in read(fd 21) -- arm64
// nr 63, arg0 0x15 -- on a fifo. `arch` is pinned so the decode is the same on every host.
function waitProc() {
  return fakeProc({
    '/proc/4242/task/4242/syscall': '63 0x15 0x0 0x0 0x0 0x0 0x0 0x0 0x0\n',
    '/proc/4242/task/4242/wchan': 'anon_pipe_read\n',
    '/proc/4242/task/4242/stat': '4242 (node) D 1 4242 4242 0 -1 0 0 0 0 0 0 0 20 0 1 0\n',
  });
}

const SYSCALL_PATH = '/proc/4242/task/4242/syscall';
const syscallReads = (calls) => calls.filter((file) => file === SYSCALL_PATH).length;

test('a 3 s stall at 50 ms ticks samples 40 + floor(20/4) times and the row carries linux.waits', () => {
  const proc = waitProc();
  const h = makeTicker({
    readFile: proc.readFile,
    readlink: () => '/home/u/x/f',
    arch: 'arm64',
    home: '/home/u',
    recordMs: 100,
  });
  // The main thread was last alive 100 ms before the first tick, so the very first tick opens the
  // window and takes sample #1 -- exactly the 60-tick (3 s / 50 ms) window the AC counts.
  h.state.wallMs = T0 - 100;

  for (let k = 0; k < 60; k += 1) {
    h.state.t = T0 + k * 50;
    h.ticker.tick();
  }
  h.state.wallMs = T0 + 59 * 50; // the main thread resumed on the last stall tick
  h.state.t = T0 + 60 * 50;
  h.ticker.tick(); // heartbeat caught up -> the window closes and the row is written

  assert.equal(h.state.records.length, 1, 'one row for the stall');
  const row = h.state.records[0];
  assert.ok(row.linux, 'the row carries linux evidence');
  assert.equal(row.linux.waitSamples, 45, '40 samples for the first 40 ticks, then every 4th of the last 20');
  assert.equal(row.linux.otherSamples, 0);
  assert.equal(syscallReads(proc.calls), 45, 'exactly one syscall read per sample');
  assert.deepEqual(row.linux.waits, [{
    syscall: 'read', target: '~/x/f', state: 'D', wchan: 'anon_pipe_read', samples: 45,
  }]);
});

test('waitSamples:false writes no waits and never reads the syscall file', () => {
  const proc = waitProc();
  const h = makeTicker({
    readFile: proc.readFile,
    arch: 'arm64',
    home: '/home/u',
    recordMs: 100,
    waitSamples: false,
  });
  h.state.wallMs = T0 - 100;
  for (let k = 0; k < 60; k += 1) {
    h.state.t = T0 + k * 50;
    h.ticker.tick();
  }
  h.state.wallMs = T0 + 59 * 50;
  h.state.t = T0 + 60 * 50;
  h.ticker.tick();

  assert.equal(h.state.records.length, 1);
  assert.equal(syscallReads(proc.calls), 0, 'the flag off means no syscall read at all');
  assert.ok(!('waits' in h.state.records[0].linux), 'and the row carries no waits');
});

test('a non-Linux platform never reads the syscall file', () => {
  for (const platform of ['darwin', 'win32']) {
    const proc = waitProc();
    const h = makeTicker({ platform, readFile: proc.readFile, recordMs: 100 });
    h.state.wallMs = T0 - 100;
    for (let k = 0; k < 10; k += 1) {
      h.state.t = T0 + k * 50;
      h.ticker.tick();
    }
    h.state.wallMs = T0 + 9 * 50;
    h.state.t = T0 + 10 * 50;
    h.ticker.tick();

    assert.equal(syscallReads(proc.calls), 0, `no syscall read on ${platform}`);
    assert.equal(h.state.records.length, 1);
    assert.equal(h.state.records[0].linux, null, `linux is null off Linux (${platform})`);
  }
});

test('linuxMainEvidence: a failed wchan read omits only that field', () => {
  const proc = fakeProc({ '/proc/7/task/7/children': '42', '/proc/42/cmdline': 'node\0x.js\0' });
  assert.deepEqual(linuxMainEvidence(7, proc.readFile), {
    children: [{ pid: 42, cmd: 'node x.js' }],
  });
});

test('linuxMainEvidence: a failed child cmdline read omits only that child', () => {
  const proc = fakeProc({ '/proc/7/task/7/wchan': 'do_wait', '/proc/7/task/7/children': '1 2' });
  assert.deepEqual(linuxMainEvidence(7, proc.readFile), { wchan: 'do_wait' });
});

test('linuxMainEvidence: everything failing returns null and never throws', () => {
  assert.equal(linuxMainEvidence(7, () => { throw new Error('ENOENT'); }), null);
  assert.equal(linuxMainEvidence(7, () => { throw 'not an Error'; }), null);
  assert.equal(linuxMainEvidence(7, null), null, 'a non-function readFile degrades to null');
});

test('linuxMainEvidence: takes the first 8 children and clips cmd to 200 chars', () => {
  const kids = Array.from({ length: 10 }, (_, i) => String(100 + i));
  const files = { '/proc/7/task/7/children': `${kids.join(' ')}\n` };
  for (const kid of kids) files[`/proc/${kid}/cmdline`] = `${'x'.repeat(300)}\0`;
  const evidence = linuxMainEvidence(7, fakeProc(files).readFile);

  assert.equal(evidence.children.length, 8, 'children are capped at 8');
  assert.deepEqual(evidence.children.map((child) => child.pid), [100, 101, 102, 103, 104, 105, 106, 107]);
  assert.equal(evidence.children[0].cmd.length, 200, 'the command line is sliced to 200 chars');
});

// End to end: the real worker wiring spreads `linux` into the JSONL row. The ticker
// seam above pins what is passed to writeRecord; this pins that writeRecord puts it in the row.
// Linux-only because the evidence is (the run skips elsewhere).
//
// The row is written when the stall ENDS, so this test resumes the main heartbeat before
// it waits for the row — waiting on `stall-record` alone would wait forever.
test('the real worker appends linux evidence to ctm-main-stalls.jsonl on linux', { skip: process.platform !== 'linux' }, async () => {
  const shared = new SharedArrayBuffer(16);
  const heartbeat = new BigInt64Array(shared);
  Atomics.store(heartbeat, 0, BigInt(Date.now() - 1000));
  Atomics.store(heartbeat, 1, BigInt(-1000));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-watchdog-linux-evidence-'));
  const logPath = path.join(dir, 'stalls.jsonl');
  const worker = new Worker(path.join(__dirname, '..', 'workers', 'watchdog-worker.js'), {
    workerData: {
      shared,
      pid: process.pid,
      intervalMs: 25,
      thresholdMs: 50,
      recordMs: 75,
      logPath,
    },
  });
  try {
    const seen = { messages: [], exited: false, exitCode: undefined };
    worker.on('message', (msg) => seen.messages.push(msg));
    worker.on('exit', (code) => { seen.exited = true; seen.exitCode = code; });
    await waitFor(() => {
      if (seen.messages.some((msg) => msg && msg.type === 'stall-record')) return true;
      if (seen.exited) throw new Error(`watchdog worker exited (code ${seen.exitCode}) before 'stall-record'`);
      return false;
    }, { label: "watchdog worker 'stall-record'" });

    // The main thread comes back: the window closes and the row is appended.
    Atomics.store(heartbeat, 0, BigInt(Date.now()));
    await waitFor(() => {
      if (seen.messages.some((msg) => msg && msg.type === 'stall-row')) return true;
      if (seen.exited) throw new Error(`watchdog worker exited (code ${seen.exitCode}) before 'stall-row'`);
      return false;
    }, { label: "watchdog worker 'stall-row'" });

    const line = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n')[0]);
    assert.equal(line.schema, 1, 'the row has the expected shape');
    assert.ok(line.blockedMs > 0, 'the row carries the stall length');
    assert.ok(line.linux && typeof line.linux === 'object', 'the row carries linux evidence');
    assert.equal(typeof line.linux.wchan, 'string', 'the main thread wait channel is named');
    if ('children' in line.linux) {
      assert.ok(Array.isArray(line.linux.children));
      for (const child of line.linux.children) {
        assert.equal(typeof child.pid, 'number');
        assert.equal(typeof child.cmd, 'string');
      }
    }
  } finally {
    await worker.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ==========================================================================================
// A pipe/socket wait resolves the process on the other end
// ==========================================================================================

// An fs seam over fixed path -> entries maps, mirroring `fakeProc` above. Any unlisted path throws
// ENOENT, exactly like a kernel/process without that entry.
function fakeDirs(entries) {
  const calls = [];
  const readdirSync = (file) => {
    calls.push(file);
    if (Object.prototype.hasOwnProperty.call(entries, file)) return entries[file]();
    const err = new Error(`ENOENT: no such file or directory, scandir '${file}'`);
    err.code = 'ENOENT';
    throw err;
  };
  return { readdirSync, calls };
}

function fakeLinks(links) {
  const readlinkSync = (file) => {
    if (Object.prototype.hasOwnProperty.call(links, file)) return links[file];
    const err = new Error(`ENOENT: no such file or directory, readlink '${file}'`);
    err.code = 'ENOENT';
    throw err;
  };
  return readlinkSync;
}

// The resolver names the peer fd of a GENUINE kernel pipe, read through real procfs (not a
// fixture). The test runner gives this process a real `pipe:[inode]` among its own fds; opening
// `/proc/self/fd/<n>` yields a SECOND fd on the SAME pipe object, and the resolver is told that
// second fd is "the blocked one" — it must still find the process's own fd on the same inode. It
// spawns nothing, so it stays unit-tier (a child-process variant of the same AC belongs to the
// integration tier).
test('the resolver names the peer fd of a genuine kernel pipe this process holds', { skip: process.platform !== 'linux' ? 'procfs fd links are Linux-only' : false }, (t) => {
  // fd numbers are not fixed: find a real pipe fd, then reopen it for a second fd on the same object.
  let pipeFd = null;
  let target = null;
  let ownFd = null;
  for (let fd = 0; fd < 64 && ownFd === null; fd += 1) {
    let link;
    try { link = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { continue; }
    if (!/^pipe:\[\d+\]$/.test(link)) continue;
    try { ownFd = fs.openSync(`/proc/self/fd/${fd}`, 'w'); } catch { continue; } // a pipe reopens; anything else is skipped
    pipeFd = fd;
    target = link;
  }
  if (ownFd === null) { t.skip('this process holds no reopenable pipe fd (a runner without an IPC pipe)'); return; }
  try {
    assert.notEqual(ownFd, pipeFd, 'the reopened descriptor is a distinct fd on the same object');
    assert.equal(fs.readlinkSync(`/proc/self/fd/${ownFd}`), target, 'both descriptors point at one pipe object');
    const peers = resolveWaitPeers({
      target,
      ownPid: process.pid,
      ownFd,
      pids: [],
      readDir: fs.readdirSync,
      readLink: fs.readlinkSync,
      readFile: fs.readFileSync,
      home: os.homedir(),
      procRoot: '/proc',
    });
    assert.ok(Array.isArray(peers), 'the peer fd is found on the real pipe inode');
    assert.deepEqual(peers.map((peer) => peer.pid), [process.pid], 'the holder is named once, not once per fd');
    assert.match(peers[0].cmd, /\bnode\b/, "the peer's cmdline names the process");
  } finally {
    fs.closeSync(ownFd);
  }
});

// A target that is not a pipe/socket names no peer, and a resolver missing its io seam or
// its procfs root degrades to null rather than throwing.
test('a non-pipe target, a missing seam and a missing procRoot resolve to no peer, never throw', () => {
  const base = {
    ownPid: process.pid, ownFd: 3, pids: [1],
    readDir: fs.readdirSync, readLink: fs.readlinkSync, readFile: fs.readFileSync,
    home: '/home/u', procRoot: '/proc',
  };
  assert.equal(resolveWaitPeers({ ...base, target: '/home/u/x.db' }), null, 'a regular file');
  assert.equal(resolveWaitPeers({ ...base, target: 'anon_inode:[eventpoll]' }), null, 'an anon inode');
  assert.equal(resolveWaitPeers({ ...base, target: 'running' }), null, 'a running thread');
  assert.equal(resolveWaitPeers({ ...base, target: undefined }), null, 'no target');
  assert.equal(resolveWaitPeers({}), null, 'no input at all');
  assert.equal(resolveWaitPeers({ ...base, target: 'pipe:[7]', readDir: null }), null, 'no readdir seam');
  assert.equal(resolveWaitPeers({ ...base, target: 'pipe:[7]', procRoot: '' }), null, 'no procfs root');
});

// An unreadable /proc contributes no peer (and never throws), so the caller's row is written
// with the wait and without `peer`.
test('an unreadable /proc resolves to no peer and never throws', () => {
  const boom = () => { throw new Error('EACCES: permission denied'); };
  assert.equal(resolveWaitPeers({
    target: 'pipe:[7]', ownPid: 4242, ownFd: 3, pids: [77],
    readDir: boom, readLink: boom, readFile: boom, home: '/root', procRoot: '/proc',
  }), null);
  // A throwing readlink (the fd closed between readdir and readlink) omits just that fd.
  assert.equal(resolveWaitPeers({
    target: 'pipe:[7]', ownPid: 4242, ownFd: 3, pids: [77],
    readDir: () => ['1'], readLink: boom, readFile: boom, home: '/root', procRoot: '/proc',
  }), null);
});

// The scan is bounded (64 child pids, 4096 fds) and the main thread's own fd is excluded.
test('the child-pid and fd bounds hold, and the reader\'s own fd is never its own peer', () => {
  const target = 'pipe:[7]';
  // 100 children; every fd table lists one matching fd, but only the first 64 pids are scanned.
  const manyKids = Array.from({ length: 100 }, (_, i) => 1000 + i);
  const readdirAll = () => ['1'];
  const readlinkAll = () => target;
  const beyondCap = resolveWaitPeers({
    target, ownPid: 1, ownFd: null, pids: manyKids,
    readDir: readdirAll, readLink: readlinkAll, readFile: () => '',
    home: '/root', procRoot: '/proc',
  });
  assert.equal(beyondCap.length, 64, 'at most 64 child pids are scanned');

  // One pid with 5000 fds; the only match sits past the 4096-fd cap.
  const fds = Array.from({ length: 5000 }, (_, i) => String(100 + i));
  const capFds = resolveWaitPeers({
    target, ownPid: 3, ownFd: null, pids: [77],
    readDir: () => fds,
    readLink: (file) => (file.endsWith('/5099') ? target : 'anon_inode:[eventpoll]'),
    readFile: () => '', home: '/root', procRoot: '/proc',
  });
  assert.equal(capFds, null, 'a match past 4096 scanned fds is not found');

  // The main thread's own fd is excluded: its fd points at the same pipe but is not a peer.
  const peers = resolveWaitPeers({
    target, ownPid: 4242, ownFd: 21, pids: [77],
    readDir: (file) => (file === '/proc/4242/fd' ? ['21', '9'] : ['1']),
    readLink: (file) => (file === '/proc/4242/fd/21' ? target : file === '/proc/77/fd/1' ? target : '/dev/null'),
    readFile: () => '/home/u/peer\0--flag\0',
    home: '/home/u', procRoot: '/proc',
  });
  assert.deepEqual(peers, [{ pid: 77, cmd: '~/peer --flag' }], 'only the child is a peer; the cmdline is home-folded');
});

// A cmdline longer than 160 chars is clipped, NUL-separated args become spaces.
test('a long peer cmdline is NUL-joined and clipped to 160 chars', () => {
  const peers = resolveWaitPeers({
    target: 'socket:[9]', ownPid: 1, ownFd: null, pids: [50],
    readDir: () => ['3'],
    readLink: () => 'socket:[9]',
    readFile: () => `${'x'.repeat(300)}\0`,
    home: '/root', procRoot: '/proc',
  });
  assert.equal(peers.length, 1);
  assert.equal(peers[0].cmd.length, 160, 'the cmdline is clipped to 160 chars');
});

// The row carries `peer` on the matching wait entry, resolved once for the whole window.
test('the stall row carries the pipe peer, resolved once per window', () => {
  const proc = fakeProc({
    '/proc/4242/task/4242/syscall': '63 0x15 0x0 0x0 0x0 0x0 0x0 0x0 0x0\n', // arm64 read(fd = 0x15 = 21)
    '/proc/4242/task/4242/wchan': 'anon_pipe_read\n',
    '/proc/4242/task/4242/stat': '4242 (node) D 1 4242 4242 0 -1 0 0 0 0 0 0 0 20 0 1 0\n',
    '/proc/4242/task/4242/children': '77\n',
    '/proc/77/cmdline': 'node\0peer.js\0',
  });
  const dirs = fakeDirs({
    '/proc/4242/fd': () => ['0', '1', '2', '21'],
    '/proc/77/fd': () => ['0', '1', '2'],
  });
  const readlink = fakeLinks({
    '/proc/4242/fd/21': 'pipe:[555]',
    '/proc/4242/fd/1': 'pipe:[999]',
    '/proc/77/fd/1': 'pipe:[555]',
  });
  const h = makeTicker({
    readFile: proc.readFile, readdirSync: dirs.readdirSync, readlink, procRoot: '/proc',
    arch: 'arm64', home: '/home/u', recordMs: 100,
  });
  h.state.wallMs = T0 - 100;
  for (let k = 0; k < 20; k += 1) {
    h.state.t = T0 + k * 50;
    h.ticker.tick();
  }
  h.state.wallMs = T0 + 19 * 50;
  h.state.t = T0 + 20 * 50;
  h.ticker.tick();

  assert.equal(h.state.records.length, 1, 'one row for the stall');
  assert.deepEqual(h.state.records[0].linux.waits, [{
    syscall: 'read', target: 'pipe:[555]', state: 'D', wchan: 'anon_pipe_read', samples: 20,
    peer: [{ pid: 77, cmd: 'node peer.js' }],
  }]);
  assert.deepEqual(dirs.calls.filter((file) => file === '/proc/4242/fd'), ['/proc/4242/fd'],
    'the fd table is scanned once per distinct inode per window');
});
