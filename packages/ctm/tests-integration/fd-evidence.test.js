'use strict';
// @test-inputs: ../lib/fd-evidence.js

// Fd evidence primitive.
//
// WHY THESE FOUR CHECKS. Empirically, at EMFILE the process (a) resets inbound LAN TLS
// connections invisibly, (b) cannot open a socket to probe itself, (c) cannot spawn anything —
// and that readdir('/proc/self/fd')/appendFileSync throw EMFILE until ONE reserved fd is freed,
// while process.report.getReport() and fstatSync keep working. So the module must be provable
// under a REAL ulimit -n 64 exhaustion, must survive an fs that throws on every call,
// must not itself require a child process or read the environment, and must
// bound its own on-disk footprint.
//
// Hermetic: every temp path is under os.tmpdir()/mkdtempSync(); nothing is written in-tree
// and no process.env is set at module top level.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createFdEvidence, FD_RESERVE, EVIDENCE_MAX_BYTES } = require('../lib/fd-evidence');

const MODULE_PATH = path.resolve(__dirname, '../lib/fd-evidence.js');

// The child runs as a separate Node process under `ulimit -n 64`. It exhausts the fd table with
// a REGULAR-file leak, not /dev/null: a /dev/null fd is a character device, so the fstat
// breakdown files it under `chardev`, and `kinds.file >= 40` could then never hold. The reserve
// proves its own mechanism (openReserve/releaseReserve) around the same exhaustion.
const CHILD_SCRIPT = `'use strict';
const fs = require('fs');
const path = require('path');
const { createFdEvidence } = require(process.argv[2]);
const dataDir = process.argv[3];

const fdev = createFdEvidence();
const reserved = fdev.openReserve();

const blob = path.join(dataDir, 'blob.bin');
fs.writeFileSync(blob, 'x');

const leaked = [];
for (;;) { try { leaked.push(fs.openSync(blob, 'r')); } catch (err) { break; } }

const limit = fdev.limit();
const released = fdev.releaseReserve();

// Re-fill what the reserve freed, then leave a little slack for capture()'s own fds.
for (;;) { try { leaked.push(fs.openSync(blob, 'r')); } catch (err) { break; } }
for (let i = 0; i < 3 && leaked.length; i += 1) fs.closeSync(leaked.pop());

const count = fdev.count();
const breakdown = fdev.breakdown();
const capture = fdev.capture({
  dataDir,
  verdict: { cause: 'fd_exhausted', streak: 6, firstAt: Date.now() - 150000, ticks: [] },
});
const evidence = capture.path ? JSON.parse(fs.readFileSync(capture.path, 'utf8')) : null;

process.stdout.write(JSON.stringify({
  reserved, released, limit, count,
  kinds: breakdown.kinds,
  linuxTargets: breakdown.linuxTargets,
  handles: breakdown.handles,
  capture,
  evidence,
}) + '\\n');
`;

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Flush microtasks + one macrotask so an async construction probe (`execLimits`) has settled. */
function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('a child under ulimit -n 64 reports the limit, count, kinds and a captured file', () => {
  const dir = makeTmpDir('fd-evidence-child-');
  try {
    const childPath = path.join(dir, 'child.js');
    fs.writeFileSync(childPath, CHILD_SCRIPT);

    const res = spawnSync(
      'bash',
      ['-c', 'ulimit -n 64; exec "$NODE" "$1" "$2" "$3"', 'fd-evidence-child', childPath, MODULE_PATH, dir],
      { env: { ...process.env, NODE: process.execPath }, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 60_000 },
    );
    assert.equal(res.status, 0, `child exited ${res.status}\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`);

    const line = res.stdout.trim().split('\n').pop();
    const out = JSON.parse(line);

    assert.equal(out.reserved, FD_RESERVE, 'openReserve opens the full FD_RESERVE');
    assert.deepEqual(out.limit, { soft: 64, hard: 64 }, 'limit() reads the ulimit -n 64 soft/hard');
    assert.ok(out.released >= 1, 'releaseReserve returns the number it closed');

    if (process.platform === 'linux') assert.equal(out.count.method, 'procfs-stat'); // Linux >= 6.2: st_size of the fd dir is the open-fd count (O(1)); count() falls back to readdir ('proc') on older kernels
    else assert.ok(['devfd', 'fstat-scan'].includes(out.count.method), `unexpected method ${out.count.method}`);
    assert.ok(out.count.count >= 60, `count ${out.count.count} should be >= 60`);
    assert.ok(out.kinds.file >= 40, `kinds.file ${out.kinds.file} should be >= 40`);

    assert.equal(out.capture.error, null);
    assert.ok(out.capture.bytes > 0, 'capture wrote bytes');
    assert.ok(out.capture.bytes <= EVIDENCE_MAX_BYTES, `capture bytes ${out.capture.bytes} <= 64 KiB`);
    assert.ok(fs.existsSync(out.capture.path), 'capture path exists');
    assert.ok(fs.statSync(out.capture.path).size <= EVIDENCE_MAX_BYTES, 'evidence file on disk <= 64 KiB');

    assert.equal(out.evidence.v, 1);
    assert.equal(out.evidence.fd.limit.soft, 64);
    assert.ok(typeof out.evidence.at === 'string');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a broken fs and resource source never escape count/breakdown/capture', () => {
  const boom = () => {
    const err = new Error('boom');
    err.code = 'EIO';
    throw err;
  };
  const fsThrower = new Proxy({}, { get: () => boom });
  const fdev = createFdEvidence({
    fs: fsThrower,
    platform: 'linux',
    // The libuv resource census is its own seam now (process.getActiveResourcesInfo); with it also
    // throwing, every breakdown source is broken, so `handles` must degrade to null like the rest.
    activeResources: () => {
      throw new Error('no resources');
    },
  });

  const count = fdev.count();
  assert.equal(count.count, null);
  assert.equal(typeof count.error, 'string');

  const breakdown = fdev.breakdown();
  assert.equal(breakdown.kinds, null);
  assert.equal(typeof breakdown.errors.kinds, 'string');
  assert.equal(breakdown.linuxTargets, null);
  assert.equal(breakdown.handles, null);
  assert.equal(breakdown.tcpByRemotePort, null);
  assert.equal(typeof breakdown.errors.handles, 'string');

  const dataDir = makeTmpDir('fd-evidence-throw-');
  try {
    const capture = fdev.capture({ dataDir, verdict: { cause: 'fd_exhausted' } });
    assert.equal(capture.path, null);
    assert.equal(capture.bytes, null);
    assert.equal(typeof capture.error, 'string');
    assert.ok(typeof capture.evidenceId === 'string' && capture.evidenceId.startsWith('evidence-'));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the module source requires no child process and reads no environment', () => {
  const src = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.ok(!src.includes('child_process'), 'fd-evidence.js must not mention child_process');
  assert.ok(!src.includes('process.env'), 'fd-evidence.js must not read process.env');
});

test('retention keeps the newest 10 evidence files and every journal row', () => {
  const dataDir = makeTmpDir('fd-evidence-retain-');
  try {
    let t = Date.parse('2026-11-23T00:00:00.000Z');
    const fdev = createFdEvidence({ now: () => (t += 1000) });
    for (let i = 0; i < 12; i += 1) {
      const res = fdev.capture({ dataDir, verdict: { cause: 'fd_exhausted', streak: i + 1 } });
      assert.equal(res.error, null);
    }

    const dir = path.join(dataDir, 'self-restart');
    const files = fs.readdirSync(dir).filter((name) => /^evidence-.+\.json$/.test(name));
    assert.equal(files.length, 10, 'exactly the newest 10 evidence files remain');

    const rows = fs.readFileSync(path.join(dir, 'self-restart.jsonl'), 'utf8').trim().split('\n');
    assert.equal(rows.length, 12, 'one journal row per capture');
    for (const row of rows) assert.doesNotThrow(() => JSON.parse(row));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('limit() parses the async ulimit probe on non-linux (numbers and "unlimited")', async () => {
  // procfs is the source on linux and limit() never probes there. darwin has no procfs, so the ONE
  // async `ulimit` read started at construction is the source — unknown until it resolves.
  const mac = createFdEvidence({
    platform: 'darwin',
    execLimits: async () => '128\nunlimited\n',
  });
  assert.deepEqual(mac.limit(), { soft: null, hard: null }, 'unknown before the probe resolves');
  await settle();
  assert.deepEqual(mac.limit(), { soft: 128, hard: null }, 'the parsed soft/hard limit is cached');
});

test('limit() stays {soft:null,hard:null} on non-linux when the probe fails or is absent', async () => {
  const failing = createFdEvidence({
    platform: 'darwin',
    execLimits: async () => {
      throw new Error('no ulimit');
    },
  });
  await settle();
  assert.deepEqual(failing.limit(), { soft: null, hard: null });

  const absent = createFdEvidence({ platform: 'darwin' });
  await settle();
  assert.deepEqual(absent.limit(), { soft: null, hard: null });
});

test('limit() is memoised: linux reads procfs and never probes; non-linux probes exactly once', async () => {
  let linuxCalls = 0;
  const linuxDev = createFdEvidence({
    execLimits: async () => {
      linuxCalls += 1;
      return '1\n1\n';
    },
  });
  const first = linuxDev.limit();
  const second = linuxDev.limit();
  assert.equal(first, second, 'limit() returns the memoised value');
  if (process.platform === 'linux') {
    assert.equal(linuxCalls, 0, 'linux reads the limit from procfs, never the async probe');
    assert.ok(typeof first.soft === 'number' && first.soft > 0, `soft limit ${first.soft} is a real number`);
  }

  let macCalls = 0;
  const mac = createFdEvidence({
    platform: 'darwin',
    execLimits: async () => {
      macCalls += 1;
      return '256\n4096\n';
    },
  });
  await settle();
  const a = mac.limit();
  const b = mac.limit();
  assert.deepEqual(a, { soft: 256, hard: 4096 });
  assert.equal(a, b, 'the resolved probe is memoised');
  assert.equal(macCalls, 1, 'the probe runs exactly once');
});

test('noteError keeps only local errnos, caps the ring at 50 and recentErrors() copies', () => {
  let t = 0;
  const fdev = createFdEvidence({ now: () => (t += 1) });
  fdev.noteError('ECONNREFUSED', 'nope'); // not a local errno
  for (let i = 0; i < 60; i += 1) fdev.noteError('EMFILE', `site-${i}`);
  const ring = fdev.recentErrors();
  assert.equal(ring.length, 50);
  assert.equal(ring[0].site, 'site-10');
  assert.equal(ring[49].site, 'site-59');
  assert.ok(fdev.isLocalErrno('ENFILE') && fdev.isLocalErrno('ENOBUFS') && fdev.isLocalErrno('ENOMEM'));
  assert.ok(!fdev.isLocalErrno('EIO'));
  ring.push({ at: 0, code: 'EMFILE', site: 'tamper' });
  assert.equal(fdev.recentErrors().length, 50, 'recentErrors() returns a copy');
});

test('openReserve/releaseReserve are balanced and count()/breakdown() shape real fds', () => {
  const fdev = createFdEvidence();
  const opened = fdev.openReserve();
  assert.equal(opened, FD_RESERVE);
  assert.equal(fdev.releaseReserve(), FD_RESERVE);
  assert.equal(fdev.releaseReserve(), 0, 'a second release closes nothing');

  const count = fdev.count();
  assert.ok(count.count === null || count.count > 0);
  const breakdown = fdev.breakdown();
  if (breakdown.kinds) {
    const sum = Object.values(breakdown.kinds).reduce((a, b) => a + b, 0);
    assert.ok(sum > 0, 'kinds sum over the process fds');
  }
});
