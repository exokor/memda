'use strict';

// packages/shared/platform/socket-peer.js — the seam's OS attribution.
//
// Every case here runs against an IN-MEMORY fixture: a fake sync fs for the Linux /proc reads and a
// fake async `run` for the darwin lsof/ps calls, so no host state is touched. The policy that
// consumes these chains (the loopback guard, the deadline, the verdict table, the browser/marker
// tables) lives in packages/ctm/lib/local-browser-proof.js and is covered by the ctm unit test.

const assert = require('node:assert/strict');
const test = require('node:test');

const { socketPeerChain, DEFAULT_MAX_HOPS } = require('../platform/socket-peer');

const MARKERS = ['CTM_SESSION_ID', 'CTM_PROCESS_ROLE', 'CLAUDECODE', 'CODEX_THREAD_ID', 'MEMDA_API_TOKEN'];
const CLIENT_PORT = 49588;
const SERVER_PORT = 3456;

// One `tcp{,6}` client row: LOCAL port = the port the peer connected FROM (the server's remotePort),
// REMOTE port = the server's own localPort (0100007F:C1B4 -> 0100007F:0D80), state 01 (ESTABLISHED),
// inode column 99887.
const TCP_ROW = '   0: 0100007F:C1B4 0100007F:0D80 01 00000000:00000000 00:00000000 00000000  1000        0 99887 1 0000000000000000 100 0 0 10 0';
const TCP_TABLE = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  TCP_ROW,
].join('\n');
const TCP6_ROW = '   0: 00000000000000000000000001000000:C1B4 00000000000000000000000001000000:0D80 01 00000000:00000000 00:00000000 00000000  1000        0 99887 1 0000000000000000 100 0 0 10 0';
const TCP6_TABLE = [
  '  sl  local_address                         rem_address                            st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  TCP6_ROW,
].join('\n');

const STAT = {
  4200: '4200 (chrome) S 1 4200 4200 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0',
  1: '1 (systemd) S 0 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 10 0 0',
};

/** A minimal in-memory /proc: net tables, per-pid stat/exe/environ, and per-pid fd links. */
function makeLinuxFs({
  netTcp = TCP_TABLE,
  netTcp6 = '',
  pids = ['1', '4200'],
  stat = STAT,
  exe = { 4200: '/opt/google/chrome/chrome', 1: '/sbin/init' },
  environ = { 4200: 'HOME=/Users/u\0PATH=/usr/bin', 1: '' },
  fds = { 4200: { 7: 'socket:[99887]' }, 1: {} },
  throwOn = null,
} = {}) {
  const missing = () => { const error = new Error('ENOENT'); error.code = 'ENOENT'; return error; };
  return {
    readFileSync(file) {
      if (throwOn && file === throwOn) { const error = new Error('EACCES'); error.code = 'EACCES'; throw error; }
      if (file === '/proc/net/tcp') { if (netTcp === '') throw missing(); return netTcp; }
      if (file === '/proc/net/tcp6') { if (netTcp6 === '') throw missing(); return netTcp6; }
      const statMatch = /^\/proc\/(\d+)\/stat$/.exec(file);
      if (statMatch) { if (stat[statMatch[1]] === undefined) throw missing(); return stat[statMatch[1]]; }
      const envMatch = /^\/proc\/(\d+)\/environ$/.exec(file);
      if (envMatch) { if (environ[envMatch[1]] === undefined) throw missing(); return environ[envMatch[1]]; }
      throw missing();
    },
    readdirSync(dir) {
      if (dir === '/proc') return pids;
      const fdMatch = /^\/proc\/(\d+)\/fd$/.exec(dir);
      if (fdMatch) { if (fds[fdMatch[1]] === undefined) throw missing(); return Object.keys(fds[fdMatch[1]]); }
      throw missing();
    },
    readlinkSync(link) {
      const exeMatch = /^\/proc\/(\d+)\/exe$/.exec(link);
      if (exeMatch) { if (exe[exeMatch[1]] === undefined) throw missing(); return exe[exeMatch[1]]; }
      const fdMatch = /^\/proc\/(\d+)\/fd\/(.+)$/.exec(link);
      if (fdMatch && fds[fdMatch[1]] && fds[fdMatch[1]][fdMatch[2]] !== undefined) return fds[fdMatch[1]][fdMatch[2]];
      throw missing();
    },
  };
}

const linuxOptions = (overrides = {}) => ({
  clientPort: CLIENT_PORT,
  serverPort: SERVER_PORT,
  platform: 'linux',
  selfPid: 99,
  markers: MARKERS,
  ...overrides,
});

/** An async `run` over a fixture map keyed by `command arg arg ...`; an unknown key rejects. */
function makeRun(map) {
  return (command, args) => {
    const key = [command, ...args].join(' ');
    if (Object.prototype.hasOwnProperty.call(map, key)) return Promise.resolve({ stdout: map[key], stderr: '' });
    return Promise.reject(new Error(`unexpected exec: ${key}`));
  };
}

const darwinOptions = (overrides = {}) => ({
  clientPort: CLIENT_PORT,
  platform: 'darwin',
  selfPid: 99,
  markers: MARKERS,
  ...overrides,
});

// ── Linux: /proc ─────────────────────────────────────────────────────────────────────────────────
test('linux: resolves the client socket owner and walks its parent chain', async () => {
  const result = await socketPeerChain(linuxOptions({ fs: makeLinuxFs() }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.pid, 4200);
  assert.equal(result.chain.length, 2);
  assert.deepEqual(result.chain[0], { pid: 4200, ppid: 1, exe: '/opt/google/chrome/chrome', name: 'chrome', env: 'clean' });
  assert.equal(result.chain[1].pid, 1);
  assert.equal(result.chain[1].ppid, 0);
});

test('linux: an env carrying a marker key reads as "marker"', async () => {
  const fs = makeLinuxFs({ environ: { 4200: 'CTM_SESSION_ID=abc\0PATH=/usr/bin', 1: '' } });
  const result = await socketPeerChain(linuxOptions({ fs }));
  assert.equal(result.ok, true);
  assert.equal(result.chain[0].env, 'marker');
});

test('linux: an unreadable environ reads as "unreadable", never "clean"', async () => {
  const fs = makeLinuxFs({ environ: { 1: '' } }); // 4200 has no environ entry -> ENOENT
  const result = await socketPeerChain(linuxOptions({ fs }));
  assert.equal(result.ok, true);
  assert.equal(result.chain[0].env, 'unreadable');
});

test('linux: selfPid is never the owner', async () => {
  const fs = makeLinuxFs({
    pids: ['1', '4200', '4300'],
    stat: { ...STAT, 4300: '4300 (curl) S 1 4300 4300 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0' },
    exe: { 4200: '/opt/google/chrome/chrome', 4300: '/usr/bin/curl', 1: '/sbin/init' },
    fds: { 4200: { 7: 'socket:[99887]' }, 4300: { 3: 'socket:[99887]' }, 1: {} },
  });
  const result = await socketPeerChain(linuxOptions({ fs, selfPid: 4200 }));
  assert.equal(result.ok, true);
  assert.equal(result.pid, 4300, 'the CTM server holding the same inode is skipped');
});

test('linux: an IPv6-only host resolves from the tcp6 table', async () => {
  const fs = makeLinuxFs({ netTcp: '', netTcp6: TCP6_TABLE });
  const result = await socketPeerChain(linuxOptions({ fs }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.pid, 4200);
});

test('linux: no matching socket row is socket_not_found', async () => {
  const result = await socketPeerChain(linuxOptions({ fs: makeLinuxFs(), clientPort: 1234 }));
  assert.deepEqual(result, { ok: false, reason: 'socket_not_found' });
});

test('linux: a row whose inode no process holds is socket_not_found', async () => {
  const fs = makeLinuxFs({ pids: ['1'], fds: { 1: {} } });
  const result = await socketPeerChain(linuxOptions({ fs }));
  assert.deepEqual(result, { ok: false, reason: 'socket_not_found' });
});

test('linux: a real (non-ENOENT) table read failure is lookup_failed', async () => {
  const result = await socketPeerChain(linuxOptions({ fs: makeLinuxFs({ throwOn: '/proc/net/tcp' }) }));
  assert.deepEqual(result, { ok: false, reason: 'lookup_failed' });
});

test('linux: maxHops bounds the ancestry walk', async () => {
  const stat = { 1: STAT[1], 4200: '4200 (chrome) S 4300 4200 4200 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0', 4300: '4300 (bash) S 4400 4300 4300 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0', 4400: '4400 (bash) S 1 4400 4400 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0' };
  const fs = makeLinuxFs({ pids: ['1', '4200'], stat, fds: { 4200: { 7: 'socket:[99887]' } } });
  const result = await socketPeerChain(linuxOptions({ fs, maxHops: 2 }));
  assert.equal(result.ok, true);
  assert.equal(result.chain.length, 2, 'the walk stops at maxHops');
  assert.equal(result.chain[1].pid, 4300);
});

// ── guards ───────────────────────────────────────────────────────────────────────────────────────
test('an unsupported platform is refused before any read', async () => {
  let touched = false;
  const fs = { readFileSync() { touched = true; throw new Error('should not read'); } };
  const result = await socketPeerChain(linuxOptions({ platform: 'win32', fs }));
  assert.deepEqual(result, { ok: false, reason: 'unsupported_platform' });
  assert.equal(touched, false);
});

test('a missing/invalid client port is socket_not_found', async () => {
  assert.deepEqual(await socketPeerChain(linuxOptions({ clientPort: 0 })), { ok: false, reason: 'socket_not_found' });
  assert.deepEqual(await socketPeerChain(linuxOptions({ clientPort: undefined })), { ok: false, reason: 'socket_not_found' });
});

test('a missing marker table is lookup_failed (fail-closed), never an empty-marker "clean"', async () => {
  const result = await socketPeerChain(linuxOptions({ fs: makeLinuxFs(), markers: undefined }));
  assert.deepEqual(result, { ok: false, reason: 'lookup_failed' });
});

test('DEFAULT_MAX_HOPS is a positive bound', () => {
  assert.ok(Number.isInteger(DEFAULT_MAX_HOPS) && DEFAULT_MAX_HOPS > 0);
});

// ── darwin: lsof + ps ────────────────────────────────────────────────────────────────────────────
test('darwin: resolves the lsof pid and the ps chain', async () => {
  const run = makeRun({
    'lsof -nP -iTCP@127.0.0.1:49588 -sTCP:ESTABLISHED -Fpc': 'p4159\ncGoogle Chrome Helper (Aperitif)\nf28\n',
    'ps -o pid=,ppid=,comm= -p 4159': '4159 3877 Google Chrome Helper (Aperitif)',
    'ps -E -o command= -p 4159': 'Google Chrome Helper (Aperitif)',
    'ps -o pid=,ppid=,comm= -p 3877': '3877 1 Google Chrome',
    'ps -E -o command= -p 3877': 'Google Chrome',
  });
  const result = await socketPeerChain(darwinOptions({ run }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.pid, 4159);
  assert.equal(result.chain.length, 2);
  assert.equal(result.chain[0].name, 'Google Chrome Helper (Aperitif)');
  assert.equal(result.chain[0].ppid, 3877);
  assert.equal(result.chain[0].env, 'unreadable', 'ps -E output with no NAME= token is unreadable');
});

test('darwin: a marker token in `ps -E` reads as "marker"', async () => {
  const run = makeRun({
    'lsof -nP -iTCP@127.0.0.1:49588 -sTCP:ESTABLISHED -Fpc': 'p300\nccurl\nf4\n',
    'ps -o pid=,ppid=,comm= -p 300': '300 1 curl',
    'ps -E -o command= -p 300': 'curl http://127.0.0.1:3456 CTM_SESSION_ID=abc',
  });
  const result = await socketPeerChain(darwinOptions({ run }));
  assert.equal(result.ok, true);
  assert.equal(result.chain[0].env, 'marker');
});

test('darwin: a clean readable environment reads as "clean"', async () => {
  const run = makeRun({
    'lsof -nP -iTCP@127.0.0.1:49588 -sTCP:ESTABLISHED -Fpc': 'p300\nccurl\nf4\n',
    'ps -o pid=,ppid=,comm= -p 300': '300 1 curl',
    'ps -E -o command= -p 300': 'curl HOME=/Users/u PATH=/usr/bin',
  });
  const result = await socketPeerChain(darwinOptions({ run }));
  assert.equal(result.chain[0].env, 'clean');
});

test('darwin: selfPid is skipped and the next lsof row is taken', async () => {
  const run = makeRun({
    'lsof -nP -iTCP@127.0.0.1:49588 -sTCP:ESTABLISHED -Fpc': 'p99\ncnode\nf9\np300\nccurl\nf4\n',
    'ps -o pid=,ppid=,comm= -p 300': '300 1 curl',
    'ps -E -o command= -p 300': 'curl HOME=/Users/u',
  });
  const result = await socketPeerChain(darwinOptions({ run, selfPid: 99 }));
  assert.equal(result.ok, true);
  assert.equal(result.pid, 300);
});

test('darwin: an IPv6 peer falls through to the [::1] lsof query', async () => {
  const run = makeRun({
    'lsof -nP -iTCP@127.0.0.1:49588 -sTCP:ESTABLISHED -Fpc': '',
    'lsof -nP -iTCP@[::1]:49588 -sTCP:ESTABLISHED -Fpc': 'p300\nccurl\nf4\n',
    'ps -o pid=,ppid=,comm= -p 300': '300 1 curl',
    'ps -E -o command= -p 300': 'curl HOME=/Users/u',
  });
  const result = await socketPeerChain(darwinOptions({ run, remoteAddress: '::1' }));
  assert.equal(result.ok, true);
  assert.equal(result.pid, 300);
});

test('darwin: no lsof row is socket_not_found', async () => {
  const run = makeRun({ 'lsof -nP -iTCP@127.0.0.1:49588 -sTCP:ESTABLISHED -Fpc': '' });
  const result = await socketPeerChain(darwinOptions({ run }));
  assert.deepEqual(result, { ok: false, reason: 'socket_not_found' });
});

test('darwin: a rejecting run (lsof missing) is lookup_failed', async () => {
  const run = () => Promise.reject(new Error('spawn lsof ENOENT'));
  const result = await socketPeerChain(darwinOptions({ run }));
  assert.deepEqual(result, { ok: false, reason: 'lookup_failed' });
});

test('darwin: a ps call that fails mid-walk is lookup_failed (fail-closed, never a short chain)', async () => {
  const run = makeRun({
    'lsof -nP -iTCP@127.0.0.1:49588 -sTCP:ESTABLISHED -Fpc': 'p300\nccurl\nf4\n',
    'ps -o pid=,ppid=,comm= -p 300': '300 3877 curl',
    'ps -E -o command= -p 300': 'curl HOME=/Users/u',
    // 3877 has no ps row: `ps -p 3877` exits 1, so the injected run rejects -> lookup_failed
  });
  const result = await socketPeerChain(darwinOptions({ run }));
  assert.deepEqual(result, { ok: false, reason: 'lookup_failed' });
});

test('darwin: an empty ps row stops the walk cleanly (the ancestor is already accounted for)', async () => {
  const run = (command, args) => {
    const key = [command, ...args].join(' ');
    if (key === 'lsof -nP -iTCP@127.0.0.1:49588 -sTCP:ESTABLISHED -Fpc') return Promise.resolve({ stdout: 'p300\nccurl\nf4\n', stderr: '' });
    if (key === 'ps -o pid=,ppid=,comm= -p 300') return Promise.resolve({ stdout: '300 3877 curl', stderr: '' });
    if (key === 'ps -E -o command= -p 300') return Promise.resolve({ stdout: 'curl HOME=/Users/u', stderr: '' });
    return Promise.resolve({ stdout: '', stderr: '' }); // 3877 printed no row
  };
  const result = await socketPeerChain(darwinOptions({ run }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.chain.length, 1);
});
