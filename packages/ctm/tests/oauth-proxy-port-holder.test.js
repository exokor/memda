'use strict';

// The port-holder
// probe's truth table. This is the decision that replaced "no instance.json -> spawn": the
// record was gone while a healthy proxy of the same checkout held 127.0.0.1:3459, and the fresh spawn
// overwrote its admin secret and died on EADDRINUSE 26 times.
//
// UNIT TIER: nothing binds, nothing spawns. Both effects -- the HTTP GET and the `ps` proof -- are
// injected, so every branch below is a pure function of the stub's answer.

const test = require('node:test');
const assert = require('node:assert/strict');

const { probePortHolder, PORT_HOLDER_TIMEOUT_MS } = require('../lib/oauth-proxy-supervisor/port-holder');

const PORT = 43259; // Arbitrary: nothing binds it, the injected fetch answers for it.
const PROXY_SCRIPT = '/checkout/proxy-under-test.js'; // any absolute path: probeProcess is injected
const HOLDER_PID = 53746;

/** A 200 with a JSON body, as the real proxy's /_health answers. */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** The error shape undici's fetch rejects with when nothing is listening (cause carries the errno). */
function refusedError(code) {
  const err = new TypeError('fetch failed');
  err.cause = Object.assign(new Error(`connect ${code}`), { code });
  return err;
}

/** The rejection `AbortSignal.timeout()` produces -- the holder accepted the connection and said nothing. */
function timeoutError() {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}

/** A proxy-v1 body naming `pid`, with the fields the `ours` predicate reads. */
function proxyV1Body(overrides = {}) {
  return { pid: HOLDER_PID, generation: 2, protocol: 'proxy-v1', floor_version: 0, ...overrides };
}

test('free: a refused or reset connection is the only answer that means "nothing is there"', async () => {
  for (const code of ['ECONNREFUSED', 'ECONNRESET']) {
    const holder = await probePortHolder({
      port: PORT,
      proxyScript: PROXY_SCRIPT,
      fetchImpl: async () => { throw refusedError(code); },
      probeProcess: () => assert.fail('a free port has no pid to prove'),
    });
    assert.deepEqual(holder, { state: 'free' }, code);
  }
});

test('ours: a 200 that is proxy-v1 AND ps-proves this checkout\'s script rebuilds the record', async () => {
  const proven = [];
  const holder = await probePortHolder({
    port: PORT,
    proxyScript: PROXY_SCRIPT,
    headers: { connection: 'close' },
    fetchImpl: async (url, init) => {
      assert.equal(url, `http://127.0.0.1:${PORT}/_health`, 'the probe asks the port, not the disk');
      assert.deepEqual(init.headers, { connection: 'close' }, 'the one-use control header travels with it');
      assert.ok(init.signal, 'the 1 s budget is armed');
      return jsonResponse(proxyV1Body());
    },
    probeProcess: (pid, script) => { proven.push([pid, script]); return true; },
  });
  assert.deepEqual(proven, [[HOLDER_PID, PROXY_SCRIPT]], 'the ps proof is asked about the answering pid');
  assert.deepEqual(holder, {
    state: 'ours',
    pid: HOLDER_PID,
    record: { v: 1, pid: HOLDER_PID, port: PORT, generation: 2, protocol: 'proxy-v1' },
  });
});

test('ours: the generation falls back to 1 when the body does not carry a positive integer', async () => {
  for (const generation of [undefined, 0, -1, '2', 1.5, null]) {
    const holder = await probePortHolder({
      port: PORT,
      proxyScript: PROXY_SCRIPT,
      fetchImpl: async () => jsonResponse(proxyV1Body({ generation })),
      probeProcess: () => true,
    });
    assert.equal(holder.state, 'ours', `generation=${JSON.stringify(generation)}`);
    assert.equal(holder.record.generation, 1, `generation=${JSON.stringify(generation)}`);
  }
  assert.equal(PORT_HOLDER_TIMEOUT_MS, 1000, 'the probe budget is fixed at 1000 ms');
});

test('foreign/not_checkout_proxy: another checkout\'s oauth-proxy.js is named, never adopted', async () => {
  const holder = await probePortHolder({
    port: PORT,
    proxyScript: PROXY_SCRIPT,
    fetchImpl: async () => jsonResponse(proxyV1Body()),
    // The REAL predicate answers false for a command whose script path is not this checkout's.
    probeProcess: () => false,
  });
  assert.deepEqual(holder, { state: 'foreign', pid: HOLDER_PID, reason: 'not_checkout_proxy' });
});

test('foreign/health_unparseable: a 200 that names no safe-integer pid is not an identity', async () => {
  const answers = [
    () => new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } }),
    () => jsonResponse({ protocol: 'proxy-v1' }),
    () => jsonResponse({ pid: '53746', protocol: 'proxy-v1' }),
    () => jsonResponse({ pid: -1, protocol: 'proxy-v1' }),
    () => jsonResponse({ pid: null, protocol: 'proxy-v1' }),
    () => jsonResponse({ pid: HOLDER_PID, protocol: 'proxy-v1' }, 503),
  ];
  for (const answer of answers) {
    const holder = await probePortHolder({
      port: PORT,
      proxyScript: PROXY_SCRIPT,
      fetchImpl: async () => answer(),
      probeProcess: () => assert.fail('there is no pid to prove'),
    });
    assert.equal(holder.state, 'foreign', String(holder.reason));
    assert.equal(holder.pid, null);
    assert.equal(holder.reason, 'health_unparseable');
  }
});

test('foreign/protocol_mismatch: a pid answering another protocol is never probed or adopted', async () => {
  const holder = await probePortHolder({
    port: PORT,
    proxyScript: PROXY_SCRIPT,
    fetchImpl: async () => jsonResponse(proxyV1Body({ protocol: 'proxy-v2' })),
    probeProcess: () => assert.fail('a mismatched protocol is refused before the ps proof'),
  });
  assert.deepEqual(holder, { state: 'foreign', pid: HOLDER_PID, reason: 'protocol_mismatch' });
  // A body with no protocol at all is the same refusal (an older build that never named one).
  const missing = await probePortHolder({
    port: PORT,
    proxyScript: PROXY_SCRIPT,
    fetchImpl: async () => jsonResponse({ pid: HOLDER_PID, generation: 1 }),
    probeProcess: () => assert.fail('no protocol is not proxy-v1'),
  });
  assert.deepEqual(missing, { state: 'foreign', pid: HOLDER_PID, reason: 'protocol_mismatch' });
});

test('foreign/health_timeout: a holder that accepts and says nothing is unproven, not free', async () => {
  const holder = await probePortHolder({
    port: PORT,
    proxyScript: PROXY_SCRIPT,
    fetchImpl: async () => { throw timeoutError(); },
    probeProcess: () => assert.fail('a timed-out probe proved nothing'),
  });
  assert.deepEqual(holder, { state: 'foreign', pid: null, reason: 'health_timeout' });
});

test('foreign: any other transport refusal is unproven too -- never a licence to spawn over a holder', async () => {
  const err = new TypeError('fetch failed');
  err.cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  const holder = await probePortHolder({
    port: PORT,
    proxyScript: PROXY_SCRIPT,
    fetchImpl: async () => { throw err; },
    probeProcess: () => assert.fail('a failed probe proved nothing'),
  });
  assert.deepEqual(holder, { state: 'foreign', pid: null, reason: 'health_unparseable' });
});
