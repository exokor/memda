'use strict';

// The local browser proof unit tier.
//
// This file covers the POLICY that lives in packages/ctm/lib/local-browser-proof.js: the verdict
// table over fake chains, the frozen marker/browser tables, the loopback guard, the deadline and the
// CTM-owned pid set. The OS ATTRIBUTION (the /proc tcp-table scan, the fd-owner scan, the stat/exe/
// environ reads, the darwin lsof/ps calls) now lives in the platform seam
// `@memda/shared/platform/socket-peer` and is covered by packages/shared/tests/socket-peer.test.js.
// The tests below that inject an fs/exec fixture exist only to prove THIS module wires the seam
// correctly (the guard runs first, the marker table reaches the seam, a seam failure is reported).

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  attributeLoopbackPeer,
  localBrowserVerdict,
  ctmProcessPids,
  BROWSER_EXE_PATTERNS,
  AGENT_ENV_MARKERS,
} = require('../lib/local-browser-proof');

// ── request fixtures ─────────────────────────────────────────────────────────────────────────────
// Built the same way tests/phone-auth-route-callers.test.js:125 does: only the fields
// isLoopbackRequest() reads (socket peer + Host), so the loopback gate resolves without host state.
function loopbackReq({ remotePort = 49588, localPort = 3456, remoteAddress = '127.0.0.1', headers = {} } = {}) {
  return {
    method: 'GET',
    url: '/',
    headers: { host: '127.0.0.1:3456', ...headers },
    socket: { remoteAddress, remotePort, localPort },
  };
}

// ── verdict table ────────────────────────────────────────────────────────────────────────────────
test('localBrowserVerdict: a Linux Chrome path is admitted as Chrome', () => {
  const chain = [{ pid: 4200, ppid: 1, exe: '/opt/google/chrome/chrome', name: 'chrome', env: 'clean' }];
  assert.deepEqual(localBrowserVerdict(chain), { ok: true, browser: 'Chrome' });
});

test('localBrowserVerdict: a macOS "Google Chrome Helper" is admitted as Chrome', () => {
  const chain = [
    { pid: 4159, ppid: 3877, exe: 'Google Chrome Helper (Aperitif)', name: 'Google Chrome Helper (Aperitif)', env: 'unreadable' },
    { pid: 3877, ppid: 1, exe: 'Google Chrome', name: 'Google Chrome', env: 'unreadable' },
  ];
  assert.deepEqual(localBrowserVerdict(chain), { ok: true, browser: 'Chrome' });
});

test('localBrowserVerdict: Safari\'s com.apple.WebKit.Networking is admitted as Safari', () => {
  const chain = [{ pid: 900, ppid: 1, exe: '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking', name: 'com.apple.WebKit.Networking', env: 'unreadable' }];
  assert.deepEqual(localBrowserVerdict(chain), { ok: true, browser: 'Safari' });
});

test('localBrowserVerdict: Firefox is admitted as Firefox', () => {
  const chain = [{ pid: 7, ppid: 1, exe: '/usr/lib/firefox/firefox', name: 'firefox', env: 'clean' }];
  assert.deepEqual(localBrowserVerdict(chain), { ok: true, browser: 'Firefox' });
});

test('localBrowserVerdict: Chromium, Edge, Brave and Arc are admitted', () => {
  const cases = [
    ['/usr/lib/chromium/chromium', 'chromium', 'Chromium'],
    ['/opt/microsoft/msedge/msedge', 'msedge', 'Microsoft Edge'],
    ['/opt/brave.com/brave/brave', 'brave', 'Brave'],
    ['/Applications/Arc.app/Contents/MacOS/Arc', 'Arc', 'Arc'],
  ];
  for (const [exe, name, browser] of cases) {
    assert.deepEqual(localBrowserVerdict([{ pid: 10, ppid: 1, exe, name, env: 'clean' }]), { ok: true, browser }, `expected ${browser} for ${exe}`);
  }
});

test('localBrowserVerdict: the Arc pattern is case-sensitive — a /arc/ path segment is not Arc', () => {
  const chain = [{ pid: 10, ppid: 1, exe: '/usr/lib/arc/arc', name: 'arc', env: 'clean' }];
  assert.deepEqual(localBrowserVerdict(chain), { ok: false, reason: 'not_browser' });
  const snap = [{ pid: 11, ppid: 1, exe: '/snap/arc/12/usr/bin/arc', name: 'arc', env: 'clean' }];
  assert.deepEqual(localBrowserVerdict(snap), { ok: false, reason: 'not_browser' });
});

test('localBrowserVerdict: an agent curl (marker in env) is refused as agent_marker', () => {
  const chain = [
    { pid: 300, ppid: 301, exe: '/usr/bin/curl', name: 'curl', env: 'marker' },
    { pid: 301, ppid: 1, exe: '/usr/bin/bash', name: 'bash', env: 'marker' },
  ];
  assert.deepEqual(localBrowserVerdict(chain), { ok: false, reason: 'agent_marker' });
});

test('localBrowserVerdict: a detached curl with a clean env and no CTM pid is not_browser', () => {
  const chain = [{ pid: 300, ppid: 1, exe: '/usr/bin/curl', name: 'curl', env: 'clean' }];
  assert.deepEqual(localBrowserVerdict(chain), { ok: false, reason: 'not_browser' });
});

test('localBrowserVerdict: a Chrome under a CTM session pid is refused as ctm_process', () => {
  const chain = [
    { pid: 4200, ppid: 500, exe: '/opt/google/chrome/chrome', name: 'chrome', env: 'clean' },
    { pid: 500, ppid: 1, exe: '/usr/bin/node', name: 'node', env: 'clean' },
  ];
  assert.deepEqual(localBrowserVerdict(chain, { ctmPids: new Set([500]) }), { ok: false, reason: 'ctm_process' });
});

test('localBrowserVerdict: a Chrome whose deepest ancestor is the Memda pid is refused as ctm_process', () => {
  const chain = [
    { pid: 4200, ppid: 600, exe: '/opt/google/chrome/chrome', name: 'chrome', env: 'clean' },
    { pid: 600, ppid: 1, exe: '/usr/bin/node', name: 'node', env: 'clean' },
  ];
  assert.deepEqual(localBrowserVerdict(chain, { ctmPids: new Set([600]) }), { ok: false, reason: 'ctm_process' });
});

test('localBrowserVerdict: a Playwright chromium cache path is refused as automation_browser', () => {
  const chain = [{ pid: 11, ppid: 1, exe: '/home/u/.cache/ms-playwright/chromium-1234/chrome-linux/chrome', name: 'chrome', env: 'clean' }];
  assert.deepEqual(localBrowserVerdict(chain), { ok: false, reason: 'automation_browser' });
});

test('localBrowserVerdict: chrome-headless-shell is refused as automation_browser', () => {
  const chain = [{ pid: 12, ppid: 1, exe: '/opt/chrome-headless-shell/chrome-headless-shell', name: 'chrome-headless-shell', env: 'clean' }];
  assert.deepEqual(localBrowserVerdict(chain), { ok: false, reason: 'automation_browser' });
});

test('localBrowserVerdict: an empty chain is chain_unresolved', () => {
  assert.deepEqual(localBrowserVerdict([]), { ok: false, reason: 'chain_unresolved' });
});

test('localBrowserVerdict: a non-array or all-invalid chain is chain_unresolved', () => {
  assert.deepEqual(localBrowserVerdict(null), { ok: false, reason: 'chain_unresolved' });
  assert.deepEqual(localBrowserVerdict([{ pid: 0 }, {}]), { ok: false, reason: 'chain_unresolved' });
});

test('localBrowserVerdict: only the socket owner may be the browser — a shell under Chrome is not_browser', () => {
  const at = (hops) => {
    const chain = [];
    for (let index = 0; index <= hops; index += 1) {
      chain.push({ pid: 100 + index, ppid: 100 + index + 1, exe: index === hops ? '/opt/google/chrome/chrome' : '/usr/bin/bash', name: index === hops ? 'chrome' : 'bash', env: 'clean' });
    }
    return chain;
  };
  assert.equal(localBrowserVerdict(at(0)).ok, true, 'the socket owner is the browser');
  assert.deepEqual(localBrowserVerdict(at(1)), { ok: false, reason: 'not_browser' }, 'a bash one hop under Chrome is not a browser');
  assert.deepEqual(localBrowserVerdict(at(3)), { ok: false, reason: 'not_browser' }, 'nor three hops under');
});

test('localBrowserVerdict: ctm_process outranks a browser two hops down', () => {
  const chain = [
    { pid: 4200, ppid: 500, exe: '/opt/google/chrome/chrome', name: 'chrome', env: 'clean' },
    { pid: 500, ppid: 1, exe: '/usr/bin/node', name: 'node', env: 'clean' },
  ];
  assert.deepEqual(localBrowserVerdict(chain, { ctmPids: new Set([500]) }), { ok: false, reason: 'ctm_process' });
});

test('BROWSER_EXE_PATTERNS / AGENT_ENV_MARKERS are frozen and well-formed', () => {
  assert.equal(Object.isFrozen(BROWSER_EXE_PATTERNS), true);
  assert.equal(Object.isFrozen(AGENT_ENV_MARKERS), true);
  for (const entry of BROWSER_EXE_PATTERNS) {
    assert.equal(typeof entry.name, 'string');
    assert.ok(entry.re instanceof RegExp);
    assert.equal(entry.re.flags.includes('i'), false, `${entry.name} must match case-sensitively`);
  }
  for (const marker of ['CTM_SESSION_ID', 'CTM_PROCESS_ROLE', 'CLAUDECODE', 'CODEX_THREAD_ID', 'MEMDA_API_TOKEN']) {
    assert.ok(AGENT_ENV_MARKERS.includes(marker), `${marker} is a marker`);
  }
});

// ── attributeLoopbackPeer: guards, deadline, seam wiring ─────────────────────────────────────────
// A minimal in-memory /proc for the ONE wiring test below: the seam reads the tcp table, the fd owner,
// the stat row, and the environ. The full attribution matrix lives in the shared seam test.
const TCP_TABLE = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 0100007F:C1B4 0100007F:0D80 01 00000000:00000000 00:00000000 00000000  1000        0 99887 1 0000000000000000 100 0 0 10 0',
].join('\n');

function makeLinuxFs({ environ = {} } = {}) {
  return {
    readFileSync(file) {
      if (file === '/proc/net/tcp') return TCP_TABLE;
      if (file === '/proc/net/tcp6') { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; }
      if (file === '/proc/4200/stat') return '4200 (chrome) S 1 4200 4200 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0';
      if (file === '/proc/4200/environ') return environ[4200] ?? 'HOME=/Users/u\0PATH=/usr/bin';
      if (file === '/proc/1/stat') return '1 (systemd) S 0 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 10 0 0';
      if (file === '/proc/1/environ') return '';
      const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error;
    },
    readdirSync(dir) {
      if (dir === '/proc') return ['1', '4200'];
      if (dir === '/proc/4200/fd') return ['7'];
      if (dir === '/proc/1/fd') return [];
      const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error;
    },
    readlinkSync(link) {
      if (link === '/proc/4200/exe') return '/opt/google/chrome/chrome';
      if (link === '/proc/1/exe') return '/sbin/init';
      if (link === '/proc/4200/fd/7') return 'socket:[99887]';
      const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error;
    },
  };
}

test('attributeLoopbackPeer: the marker table reaches the seam (a marker env becomes agent_marker)', async () => {
  const result = await attributeLoopbackPeer(loopbackReq(), { platform: 'linux', fsImpl: makeLinuxFs() });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.pid, 4200);
  assert.equal(result.chain[0].name, 'chrome');
  assert.equal(result.chain[0].env, 'clean');
  assert.deepEqual(localBrowserVerdict(result.chain), { ok: true, browser: 'Chrome' });

  const marked = await attributeLoopbackPeer(loopbackReq(), { platform: 'linux', fsImpl: makeLinuxFs({ environ: { 4200: 'CTM_SESSION_ID=abc\0PATH=/usr/bin' } }) });
  assert.equal(marked.chain[0].env, 'marker');
  assert.deepEqual(localBrowserVerdict(marked.chain), { ok: false, reason: 'agent_marker' });
});

test('attributeLoopbackPeer: an unsupported platform is refused before any lookup', async () => {
  let touched = false;
  const fsImpl = { readFileSync() { touched = true; throw new Error('should not read'); } };
  const result = await attributeLoopbackPeer(loopbackReq(), { platform: 'win32', fsImpl });
  assert.deepEqual(result, { ok: false, reason: 'unsupported_platform' });
  assert.equal(touched, false, 'no fs call on an unsupported platform');
});

test('attributeLoopbackPeer: a never-resolving run yields timeout within timeoutMs', async () => {
  const result = await attributeLoopbackPeer(loopbackReq(), {
    platform: 'darwin',
    execFileImpl: () => new Promise(() => {}), // never settles
    timeoutMs: 30,
  });
  assert.deepEqual(result, { ok: false, reason: 'timeout' });
});

test('attributeLoopbackPeer: a throwing fs yields lookup_failed', async () => {
  const fsImpl = { readFileSync() { throw new Error('procfs exploded'); } };
  const result = await attributeLoopbackPeer(loopbackReq(), { platform: 'linux', fsImpl });
  assert.deepEqual(result, { ok: false, reason: 'lookup_failed' });
});

test('attributeLoopbackPeer: a missing client port is socket_not_found and makes NO lookup', async () => {
  let touched = false;
  const fsImpl = { readFileSync() { touched = true; throw new Error('should not read'); } };
  const result = await attributeLoopbackPeer({ headers: { host: '127.0.0.1:3456' }, socket: { remoteAddress: '127.0.0.1', localPort: 3456 } }, { platform: 'linux', fsImpl });
  assert.deepEqual(result, { ok: false, reason: 'socket_not_found' });
  assert.equal(touched, false);
});

test('attributeLoopbackPeer: a proxy forwarding marker is not_loopback and makes NO lookup', async () => {
  let touched = false;
  const fsImpl = { readFileSync() { touched = true; throw new Error('should not read'); } };
  const execFileImpl = () => { touched = true; throw new Error('should not exec'); };
  const result = await attributeLoopbackPeer(loopbackReq({ headers: { 'x-forwarded-for': '8.8.8.8' } }), { platform: 'linux', fsImpl, execFileImpl });
  assert.deepEqual(result, { ok: false, reason: 'not_loopback' });
  assert.equal(touched, false, 'the loopback refusal happens before any fs/exec lookup');
});

test('attributeLoopbackPeer: an ingress socket mark is not_loopback', async () => {
  const req = loopbackReq();
  req.socket[Symbol.for('ctm.ingress.reach')] = { linkId: 'x' };
  const result = await attributeLoopbackPeer(req, { platform: 'linux', fsImpl: makeLinuxFs() });
  assert.deepEqual(result, { ok: false, reason: 'not_loopback' });
});

test('attributeLoopbackPeer: a non-loopback socket peer is not_loopback', async () => {
  const result = await attributeLoopbackPeer(loopbackReq({ remoteAddress: '10.0.0.5' }), { platform: 'linux', fsImpl: makeLinuxFs() });
  assert.deepEqual(result, { ok: false, reason: 'not_loopback' });
});

// ── ctmProcessPids ───────────────────────────────────────────────────────────────────────────────
test('ctmProcessPids: includes the server, session and Memda pids from injected getters', async () => {
  const pids = await ctmProcessPids({ selfPid: 111, getSessionPids: () => [222, 333], getMemdaPid: () => 444 });
  assert.deepEqual([...pids].sort((a, b) => a - b), [111, 222, 333, 444]);
});

test('ctmProcessPids: tolerates async getters, {pid} rows and junk entries', async () => {
  const pids = await ctmProcessPids({
    selfPid: 111,
    getSessionPids: async () => [{ pid: 222 }, 0, null, '333'],
    getMemdaPid: async () => '444',
  });
  assert.deepEqual([...pids].sort((a, b) => a - b), [111, 222, 333, 444]);
});

test('ctmProcessPids: a throwing getter is reported, not fatal, and the server pid survives', async () => {
  const pids = await ctmProcessPids({ selfPid: 111, getSessionPids: () => { throw new Error('boom'); }, getMemdaPid: () => { throw new Error('boom'); } });
  assert.deepEqual([...pids], [111]);
});
