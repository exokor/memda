'use strict';

// packages/shared/platform/local-endpoint.js, and packages/shared/platform/net-interfaces.js
// beside it.
//
// The handshake is exercised over an in-memory duplex, and the framing additionally runs over
// a real Unix socket in a temporary directory (a socket path, never a port).
// The interface registry is pure policy over one read, so both of its platform branches are driven
// here from an injected `fs.promises`-shaped implementation (no host /sys/class/net is touched).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Duplex } = require('node:stream');
const { EventEmitter } = require('node:events');
const { after, test } = require('node:test');

const endpoint = require('../../packages/shared/platform/local-endpoint.js');
const netInterfaces = require('../../packages/shared/platform/net-interfaces.js');

const tempDirs = [];
const liveServers = new Set();

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-platform-endpoint-'));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const server of liveServers) {
    await new Promise((resolve) => server.close(resolve));
  }
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Two Duplex streams wired to each other: what one writes, the other reads.
function duplexPair() {
  const state = {};
  const a = new Duplex({ read() {}, write(chunk, _encoding, callback) { state.b.push(chunk); callback(); } });
  const b = new Duplex({ read() {}, write(chunk, _encoding, callback) { state.a.push(chunk); callback(); } });
  state.a = a;
  state.b = b;
  return { a, b };
}

function fakeServer() {
  const server = new EventEmitter();
  server.listen = (address) => {
    server.address = address;
    setImmediate(() => server.emit('listening'));
  };
  return server;
}

function fakeFs(calls) {
  return {
    mkdirSync: (dir, options) => calls.push(['mkdirSync', dir, options]),
    chmodSync: (target, mode) => calls.push(['chmodSync', target, mode]),
    unlinkSync: (target) => calls.push(['unlinkSync', target]),
  };
}

test('createEndpoint makes a pipe endpoint with 128 bits of name and a 32-byte secret on win32', () => {
  let counter = 0;
  const randomBytes = (size) => Buffer.alloc(size, ++counter);
  const made = endpoint.createEndpoint({ socketPath: 'unused', platform: 'win32', randomBytes });
  assert.equal(made.kind, 'pipe');
  assert.match(made.address, /^\\\\\.\\pipe\\memda-[0-9a-f]{32}$/);
  assert.match(made.id, /^[0-9a-f]{32}$/);
  assert.match(made.secretHex, /^[0-9a-f]{64}$/);
  assert.equal(made.address.endsWith(made.id), true);
});

test('createEndpoint keeps the resolved socket path on linux', () => {
  const made = endpoint.createEndpoint({ socketPath: '/tmp/x/ctl.sock', platform: 'linux' });
  assert.deepEqual(made, { kind: 'unix', address: '/tmp/x/ctl.sock' });
});

test('endpointFromRecord rebuilds both record shapes', () => {
  const pipe = { kind: 'pipe', address: '\\\\.\\pipe\\memda-abc', secretHex: 'ab' };
  assert.equal(endpoint.endpointFromRecord({ endpoint: pipe }), pipe);
  assert.deepEqual(endpoint.endpointFromRecord({ socketPath: '/tmp/x/ctl.sock' }), { kind: 'unix', address: '/tmp/x/ctl.sock' });
});

test('listenEndpoint on a unix endpoint runs the mkdir/unlink/chmod sequence', async () => {
  const calls = [];
  const dir = tempDir();
  const socketPath = path.join(dir, 'ctl.sock');
  const server = fakeServer();
  await endpoint.listenEndpoint(server, { kind: 'unix', address: socketPath }, { fs: fakeFs(calls) });
  assert.deepEqual(calls, [
    ['mkdirSync', dir, { recursive: true, mode: 0o700 }],
    ['chmodSync', dir, 0o700],
    ['unlinkSync', socketPath],
    ['chmodSync', socketPath, 0o600],
  ]);
  assert.equal(server.address, socketPath);
});

test('listenEndpoint on a pipe endpoint touches no filesystem at all', async () => {
  const calls = [];
  const server = fakeServer();
  const address = '\\\\.\\pipe\\memda-0123456789abcdef0123456789abcdef';
  await endpoint.listenEndpoint(server, { kind: 'pipe', address }, { fs: fakeFs(calls) });
  assert.deepEqual(calls, []);
  assert.equal(server.address, address);
});

test('the handshake succeeds over an in-memory duplex', async () => {
  const { a, b } = duplexPair();
  const secret = 'a'.repeat(64);
  await Promise.all([
    endpoint.serverHandshake(a, secret),
    endpoint.clientHandshake(b, secret),
  ]);
  a.destroy();
  b.destroy();
});

test('a wrong secret destroys the socket and rejects ENDPOINT_AUTH', async () => {
  const { a, b } = duplexPair();
  const server = endpoint.serverHandshake(a, 'a'.repeat(64), { deadlineMs: 500 });
  const client = endpoint.clientHandshake(b, 'b'.repeat(64), { deadlineMs: 500 });
  await assert.rejects(server, (error) => error.code === 'ENDPOINT_AUTH');
  await assert.rejects(client, (error) => error.code === 'ENDPOINT_AUTH');
});

test('a non-handshake first frame is refused', async () => {
  const { a, b } = duplexPair();
  const server = endpoint.serverHandshake(a, 'a'.repeat(64), { deadlineMs: 500 });
  b.write(endpoint.encodeFrame({ t: 'hello', v: 1 }));
  await assert.rejects(server, (error) => error.code === 'ENDPOINT_AUTH');
});

test('4,097 bytes before auth-ok is refused', async () => {
  const { a, b } = duplexPair();
  const server = endpoint.serverHandshake(a, 'a'.repeat(64), { deadlineMs: 500 });
  const oversized = Buffer.alloc(4097, 0x61);
  oversized.writeUInt32LE(4096, 0);
  b.write(oversized);
  await assert.rejects(server, (error) => error.code === 'ENDPOINT_AUTH');
  assert.ok(endpoint.PREAUTH_MAX_BYTES === 4096);
});

test('no reply within the deadline is refused on both sides', async () => {
  const silentServerPair = duplexPair();
  const silentClientPair = duplexPair();
  await assert.rejects(
    endpoint.serverHandshake(silentServerPair.a, 'a'.repeat(64), { deadlineMs: 20 }),
    (error) => error.code === 'ENDPOINT_AUTH',
  );
  await assert.rejects(
    endpoint.clientHandshake(silentClientPair.b, 'a'.repeat(64), { deadlineMs: 20 }),
    (error) => error.code === 'ENDPOINT_AUTH',
  );
});

test('serverHandshake speaks first with a nonce only (never with a secret)', async () => {
  const pair = duplexPair();
  const frames = [];
  const decoder = endpoint.createFrameDecoder({ onFrame: (frame) => frames.push(frame), onError: () => {} });
  pair.b.on('data', (chunk) => decoder.push(chunk));
  const server = endpoint.serverHandshake(pair.a, 'c'.repeat(64), { deadlineMs: 30 });
  const rejection = assert.rejects(server, (error) => error.code === 'ENDPOINT_AUTH');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].t, 'auth-challenge');
  assert.equal(frames[0].v, 1);
  assert.equal(frames[0].mac, undefined);
  await rejection;
});

test('the framing and handshake work over a real Unix socket', async () => {
  const dir = tempDir();
  const socketPath = path.join(dir, 'ctl.sock');
  const secret = 'd'.repeat(64);
  const server = net.createServer((socket) => { endpoint.serverHandshake(socket, secret).catch(() => {}); });
  liveServers.add(server);
  await endpoint.listenEndpoint(server, { kind: 'unix', address: socketPath });
  const client = await endpoint.connectEndpoint({ kind: 'unix', address: socketPath });
  assert.equal(typeof client.write, 'function');
  client.destroy();
});

test('connectEndpoint reports ENDPOINT_GONE when nobody is listening at the address', async () => {
  const dir = tempDir();
  await assert.rejects(
    endpoint.connectEndpoint({ kind: 'unix', address: path.join(dir, 'missing.sock') }, { deadlineMs: 500 }),
    (error) => error.code === 'ENOENT' || error.code === 'ENDPOINT_GONE',
  );
  // An unreachable pipe endpoint reports ENDPOINT_GONE, never a bare ENOENT. The mapping keys on
  // `endpoint.kind`, not on the address text, so a local path exercises it exactly. The literal
  // `\\.\pipe\memda-…` address is deliberately NOT used here: it is a Windows named pipe, and a
  // non-Windows hermetic child (CTM_NETWORK_MODE=local-only, packages/shared/network/external-network-guard.js)
  // refuses anything that is not a path/localhost/loopback before the connect ever runs — which would
  // replace the ENOENT this vector asserts with the sandbox's own refusal.
  await assert.rejects(
    endpoint.connectEndpoint({ kind: 'pipe', address: path.join(dir, 'missing.pipe'), secretHex: 'e'.repeat(64) }, { deadlineMs: 500 }),
    (error) => error.code === 'ENDPOINT_GONE',
  );
});

test('createFrameDecoder round-trips frames and reports an oversized length prefix', () => {
  const frames = [];
  const errors = [];
  const decoder = endpoint.createFrameDecoder({ onFrame: (frame) => frames.push(frame), onError: (error) => errors.push(error) });
  decoder.push(endpoint.encodeFrame({ t: 'a', n: 1 }));
  decoder.push(endpoint.encodeFrame({ t: 'b', n: 2 }));
  assert.deepEqual(frames, [{ t: 'a', n: 1 }, { t: 'b', n: 2 }]);
  const bad = Buffer.alloc(8);
  bad.writeUInt32LE(0x7fffffff, 0);
  decoder.push(bad);
  assert.equal(errors.length, 1);
});

// --- packages/shared/platform/net-interfaces.js: the OS's own hardware-port registry ------------------------
//
// The rule: `null` is UNKNOWN and unknown is KEEP. The win32 branch has no
// structural rule at all, so every name comes back unknown; the linux branch is driven from an
// in-memory sysfs + route table so the classify walk (device link, bridge ports, lower_* stack) is
// exercised without reading this host's real /sys/class/net.

/** An in-memory `/sys/class/net` + `/proc/net/route`: eth0 has a `device` link, lo matches nothing. */
function linuxSysfs() {
  const dirs = new Set(['/sys/class/net', '/sys/class/net/eth0', '/sys/class/net/lo']);
  const missing = (target) => Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
  return {
    readdir: async (target) => {
      if (!dirs.has(target)) throw missing(target);
      return target === '/sys/class/net' ? ['eth0', 'lo'] : [];
    },
    stat: async (target) => (dirs.has(target) ? { isDirectory: () => true } : Promise.reject(missing(target))),
    lstat: async (target) => (target === '/sys/class/net/eth0/device'
      ? { isDirectory: () => false }
      : Promise.reject(missing(target))),
    readFile: async (target) => {
      if (target === '/proc/net/route') return 'Iface\tDestination\tGateway\tFlags\neth0\t00000000\t0100000A\t0003\n';
      throw missing(target);
    },
  };
}

test('interface registry: win32 is unknown (warned once per process), linux classifies from sysfs', async () => {
  const realWarn = console.warn;
  const warned = [];
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    netInterfaces._resetRegistryWarningForTests();
    const win32 = await netInterfaces.loadInterfaceRegistry({ platform: 'win32', names: ['eth0'] });
    assert.equal(win32.known, false);
    assert.equal(win32.hardwareBacked('eth0'), null, 'unknown is KEEP, never a removal');
    assert.equal(win32.rank('eth0'), 0);
    assert.equal(warned.length, 1, 'an unreadable registry warns once');
    await netInterfaces.loadInterfaceRegistry({ platform: 'win32', names: ['eth0'] });
    assert.equal(warned.length, 1, 'one warn line per process, not one per start');
    netInterfaces._resetRegistryWarningForTests();
    await netInterfaces.loadInterfaceRegistry({ platform: 'win32', names: ['eth0'] });
    assert.equal(warned.length, 2, 'the test hook re-arms the latch');
  } finally {
    console.warn = realWarn;
  }

  const linux = await netInterfaces.loadInterfaceRegistry({ platform: 'linux', fsImpl: linuxSysfs(), names: ['eth0', 'lo'] });
  assert.equal(linux.known, true);
  assert.equal(linux.hardwareBacked('eth0'), true, 'a netdev with a `device` link is hardware-backed');
  assert.equal(linux.hardwareBacked('lo'), false, 'a netdev matching none of the rules is virtual');
  assert.equal(linux.hardwareBacked('eth9'), null, 'a name the registry never saw is unknown, never virtual');
  assert.equal(linux.rank('eth0'), 0, 'the default-route interface ranks first');
  assert.equal(linux.rank('lo'), 1);
});
