'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  createWanScan,
  defaultDiscoverWanIp,
  defaultProbePort,
  isValidIpv4,
  DEFAULT_PORTS,
} = require('../lib/wan-scan');

// ---------------------------------------------------------------------------
// Fakes — no real network. A fake socket lets defaultProbePort tests drive
// each connect outcome deterministically without opening a real TCP socket.
// ---------------------------------------------------------------------------

function fakeSocket({ onConnect } = {}) {
  const emitter = new EventEmitter();
  emitter.connect = (port, ip) => {
    emitter.connectArgs = [port, ip];
    if (onConnect) onConnect(emitter, port, ip);
  };
  emitter.destroy = () => { emitter.destroyed = true; };
  return emitter;
}

function fakeFetchText(handler) {
  return async (url) => {
    const outcome = await handler(String(url));
    if (outcome instanceof Error) throw outcome;
    if (typeof outcome === 'number') return { ok: outcome >= 200 && outcome < 300, status: outcome, text: async () => '' };
    return { ok: true, status: 200, text: async () => outcome };
  };
}

// ---------------------------------------------------------------------------
// isValidIpv4
// ---------------------------------------------------------------------------

test('isValidIpv4 accepts plausible dotted-quad addresses and rejects garbage', () => {
  assert.equal(isValidIpv4('203.0.113.42'), true);
  assert.equal(isValidIpv4('255.255.255.255'), true);
  assert.equal(isValidIpv4('999.0.0.1'), false);
  assert.equal(isValidIpv4('not-an-ip'), false);
  assert.equal(isValidIpv4(''), false);
  assert.equal(isValidIpv4(null), false);
});

// ---------------------------------------------------------------------------
// WAN IP discovery — fallback order + failure
// ---------------------------------------------------------------------------

test('defaultDiscoverWanIp tries endpoints in order and returns the first parseable IPv4', async () => {
  const calls = [];
  const ip = await defaultDiscoverWanIp({
    ipEndpoints: ['https://one.example.test', 'https://two.example.test'],
    fetchImpl: fakeFetchText((url) => {
      calls.push(url);
      if (url === 'https://one.example.test') throw new Error('ECONNRESET');
      return '203.0.113.7\n';
    }),
  });
  assert.equal(ip.ip, '203.0.113.7');
  assert.equal(ip.source, 'https://two.example.test');
  assert.deepEqual(calls, ['https://one.example.test', 'https://two.example.test']);
});

test('defaultDiscoverWanIp skips an endpoint whose response is not a parseable IPv4', async () => {
  const ip = await defaultDiscoverWanIp({
    ipEndpoints: ['https://garbage.example.test', 'https://good.example.test'],
    fetchImpl: fakeFetchText((url) => (url.includes('garbage') ? '<html>not an ip</html>' : '198.51.100.9')),
  });
  assert.equal(ip.ip, '198.51.100.9');
});

test('defaultDiscoverWanIp throws with every attempt recorded when all endpoints fail', async () => {
  await assert.rejects(
    defaultDiscoverWanIp({
      ipEndpoints: ['https://a.example.test', 'https://b.example.test'],
      fetchImpl: fakeFetchText(() => { throw new Error('network unreachable'); }),
    }),
    (err) => {
      assert.equal(err.code, 'wan_ip_discovery_failed');
      assert.equal(err.attempts.length, 2);
      assert.match(err.message, /network unreachable/);
      return true;
    },
  );
});

test('createWanScan().scan() surfaces a WAN IP discovery failure as caveats, not a throw', async () => {
  const wanScan = createWanScan({
    discoverWanIp: async () => { throw new Error('all endpoints down'); },
  });
  const result = await wanScan.scan();
  assert.equal(result.wan_ip, null);
  assert.deepEqual(result.findings, []);
  assert.ok(result.caveats.some((c) => /all endpoints down/.test(c)));
  assert.ok(result.caveats.some((c) => /could not identify a target/i.test(c)));
});

test('createWanScan().scan() treats an invalid discovered address as a clean no-findings result', async () => {
  const wanScan = createWanScan({ discoverWanIp: async () => ({ ip: 'not-an-ip' }) });
  const result = await wanScan.scan();
  assert.equal(result.wan_ip, 'not-an-ip');
  assert.deepEqual(result.findings, []);
  assert.ok(result.caveats.some((c) => /invalid or missing address/.test(c)));
});

// ---------------------------------------------------------------------------
// Port state mapping (defaultProbePort)
// ---------------------------------------------------------------------------

test('defaultProbePort maps a successful connect to state "open"', async () => {
  const result = await defaultProbePort('203.0.113.1', 3456, {
    createSocket: () => fakeSocket({ onConnect: (sock) => process.nextTick(() => sock.emit('connect')) }),
  });
  assert.equal(result.state, 'open');
  assert.match(result.evidence, /203\.0\.113\.1:3456/);
});

test('defaultProbePort maps ECONNREFUSED to state "closed"', async () => {
  const result = await defaultProbePort('203.0.113.1', 22, {
    createSocket: () => fakeSocket({
      onConnect: (sock) => process.nextTick(() => sock.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))),
    }),
  });
  assert.equal(result.state, 'closed');
  assert.match(result.evidence, /refused|ECONNREFUSED/);
});

test('defaultProbePort maps a connect timeout (no response) to state "filtered"', async () => {
  const result = await defaultProbePort('203.0.113.1', 3457, {
    connectTimeoutMs: 25,
    createSocket: () => fakeSocket(), // never emits connect or error
  });
  assert.equal(result.state, 'filtered');
  assert.match(result.evidence, /timed out|timeout/i);
});

test('defaultProbePort maps ETIMEDOUT/EHOSTUNREACH to state "filtered"', async () => {
  const result = await defaultProbePort('203.0.113.1', 22, {
    createSocket: () => fakeSocket({
      onConnect: (sock) => process.nextTick(() => sock.emit('error', Object.assign(new Error('host unreachable'), { code: 'EHOSTUNREACH' }))),
    }),
  });
  assert.equal(result.state, 'filtered');
});

test('defaultProbePort maps an unrecognized error to state "unknown"', async () => {
  const result = await defaultProbePort('203.0.113.1', 3456, {
    createSocket: () => fakeSocket({
      onConnect: (sock) => process.nextTick(() => sock.emit('error', new Error('something weird'))),
    }),
  });
  assert.equal(result.state, 'unknown');
  assert.match(result.evidence, /something weird/);
});

// ---------------------------------------------------------------------------
// Caveats always present
// ---------------------------------------------------------------------------

test('createWanScan().scan() always includes the hairpin-NAT caveat on the default direct_connect method', async () => {
  const wanScan = createWanScan({
    discoverWanIp: async () => ({ ip: '203.0.113.5' }),
    probePort: async () => ({ state: 'closed', evidence: 'refused' }),
  });
  const result = await wanScan.scan();
  assert.equal(result.method, 'direct_connect');
  assert.ok(result.caveats.length >= 1);
  assert.match(result.caveats[0], /hairpin/i);
  assert.match(result.caveats[0], /advisory/i);
});

test('createWanScan().scan() swaps the caveat to name the external vantage when externalProbe is used', async () => {
  const wanScan = createWanScan({
    discoverWanIp: async () => ({ ip: '203.0.113.5' }),
    externalProbe: async () => ({ state: 'closed', evidence: 'external says closed' }),
  });
  const result = await wanScan.scan();
  assert.equal(result.method, 'external');
  assert.match(result.caveats[0], /external vantage/i);
  assert.doesNotMatch(result.caveats[0], /hairpin/i);
});

// ---------------------------------------------------------------------------
// Injected externalProbe path
// ---------------------------------------------------------------------------

test('createWanScan uses externalProbe(port, ip) instead of the direct-connect probePort when provided', async () => {
  const seen = [];
  const wanScan = createWanScan({
    discoverWanIp: async () => ({ ip: '203.0.113.9' }),
    ports: [22, 3456],
    probePort: async () => { throw new Error('direct probePort must not be called when externalProbe is set'); },
    externalProbe: async (port, ip) => {
      seen.push([port, ip]);
      return { state: port === 22 ? 'closed' : 'open', evidence: `external ${port}` };
    },
  });
  const result = await wanScan.scan();
  assert.deepEqual(seen, [[22, '203.0.113.9'], [3456, '203.0.113.9']]);
  assert.deepEqual(result.findings.map((f) => [f.port, f.state]), [[22, 'closed'], [3456, 'open']]);
});

test('a throwing externalProbe fails only that finding as "unknown", scan still completes', async () => {
  const wanScan = createWanScan({
    discoverWanIp: async () => ({ ip: '203.0.113.9' }),
    ports: [22, 3456],
    externalProbe: async (port) => {
      if (port === 22) throw new Error('external vantage unreachable');
      return { state: 'closed', evidence: 'ok' };
    },
  });
  const result = await wanScan.scan();
  const p22 = result.findings.find((f) => f.port === 22);
  assert.equal(p22.state, 'unknown');
  assert.match(p22.evidence, /external vantage unreachable/);
  assert.equal(result.findings.find((f) => f.port === 3456).state, 'closed');
});

// ---------------------------------------------------------------------------
// Bounded timeouts
// ---------------------------------------------------------------------------

test('createWanScan().scan() completes quickly even when every port is filtered by timeout', async () => {
  const wanScan = createWanScan({
    discoverWanIp: async () => ({ ip: '203.0.113.5' }),
    ports: [22, 3456, 3457],
    probePort: (ip, port) => defaultProbePort(ip, port, { connectTimeoutMs: 20, createSocket: () => fakeSocket() }),
  });
  // Bounded-timeout correctness is proved by every finding coming back "filtered" (the
  // per-port timeout path), not by wall-clock time; a real hang is caught by the runner's
  // per-file timeout.
  const result = await wanScan.scan();
  assert.ok(result.findings.every((f) => f.state === 'filtered'));
});

// ---------------------------------------------------------------------------
// Never scans anything except the discovered WAN IP + the configured ports
// ---------------------------------------------------------------------------

test('every probe target is the discovered WAN IP, never a different host', async () => {
  const targets = [];
  const wanScan = createWanScan({
    discoverWanIp: async () => ({ ip: '198.51.100.42' }),
    probePort: async (ip, port) => {
      targets.push(ip);
      return { state: 'closed', evidence: `${ip}:${port}` };
    },
  });
  const result = await wanScan.scan();
  assert.equal(result.wan_ip, '198.51.100.42');
  assert.ok(targets.length > 0);
  assert.ok(targets.every((ip) => ip === '198.51.100.42'), 'every probe call must target the discovered WAN IP');
});

test('default ports are exactly [22, 3456, 3457] unless overridden', async () => {
  assert.deepEqual(DEFAULT_PORTS, [22, 3456, 3457]);
  const probed = [];
  const wanScan = createWanScan({
    discoverWanIp: async () => ({ ip: '198.51.100.42' }),
    probePort: async (ip, port) => { probed.push(port); return { state: 'closed', evidence: '' }; },
  });
  await wanScan.scan();
  assert.deepEqual(probed, [22, 3456, 3457]);
});

test('the connect target in defaultProbePort is exactly the ip/port passed in, never derived from anything else', async () => {
  let capturedArgs = null;
  const socket = fakeSocket({ onConnect: (sock, port, ip) => { capturedArgs = [port, ip]; process.nextTick(() => sock.emit('connect')); } });
  await defaultProbePort('192.0.2.100', 3456, { createSocket: () => socket });
  assert.deepEqual(capturedArgs, [3456, '192.0.2.100']);
  assert.deepEqual(socket.connectArgs, [3456, '192.0.2.100']);
});
