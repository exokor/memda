'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  SsrfGuardError,
  createPinnedTransport,
  createSafeFetch,
  validateSafeUrlAsync,
  _internal,
} = require('../security/ssrf');

// Fixtures are synthetic: example.com names and TEST-NET addresses that the guard
// classifies public (203.0.113.0/24 and 198.51.100.0/24). Nothing here opens a
// socket -- every resolver and transport is injected.

test('createSafeFetch resolves once and pins the connection to the first validated address', async () => {
  let lookups = 0;
  const seen = [];
  const safeFetch = createSafeFetch({
    // Stateful resolver: a public answer first, a private one on any SECOND call. A
    // second resolution between validation and connect would steer the socket to
    // 127.0.0.1 (DNS rebinding); pinning the first answer prevents it.
    resolveHostname: async () => {
      lookups += 1;
      return lookups === 1 ? [{ address: '203.0.113.7', family: 4 }] : [{ address: '127.0.0.1', family: 4 }];
    },
    transport: async (url, init) => {
      seen.push({ url, address: init.address });
      return new Response('ok', { status: 200 });
    },
  });

  const res = await safeFetch('https://public.example/feed');
  assert.equal(res.status, 200);
  assert.equal(lookups, 1, 'exactly one DNS lookup per hop');
  assert.deepEqual(seen, [{ url: 'https://public.example/feed', address: '203.0.113.7' }]);
});

test('createSafeFetch passes the original hostname as TLS servername and the pinned address to the transport', async () => {
  let seen;
  const safeFetch = createSafeFetch({
    resolveHostname: async () => [{ address: '203.0.113.5', family: 4 }],
    transport: async (url, init) => {
      seen = init;
      return new Response('ok', { status: 200 });
    },
  });

  await safeFetch('https://tls.example/');
  assert.equal(seen.servername, 'tls.example', 'TLS SNI + certificate check use the name, not the IP');
  assert.equal(seen.address, '203.0.113.5');
  assert.equal(typeof seen.lookup, 'function');
  let pinned;
  seen.lookup('tls.example', {}, (err, address, family) => { pinned = { err, address, family }; });
  assert.deepEqual(pinned, { err: null, address: '203.0.113.5', family: 4 });
});

test('validateSafeUrlAsync returns the single address the caller must pin', async () => {
  const result = await validateSafeUrlAsync('https://pin.example/', {
    resolveHostname: async () => [{ address: '203.0.113.20', family: 4 }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.address, '203.0.113.20');
  assert.equal(result.family, 4);
});

test('createSafeFetch refuses a hostname whose resolver throws or returns no address', async () => {
  const thrown = createSafeFetch({
    resolveHostname: async () => { throw new Error('ENOTFOUND'); },
    transport: async () => new Response('ok', { status: 200 }),
  });
  await assert.rejects(() => thrown('https://missing.example/'), SsrfGuardError);

  const empty = createSafeFetch({
    resolveHostname: async () => [],
    transport: async () => new Response('ok', { status: 200 }),
  });
  await assert.rejects(() => empty('https://empty.example/'), SsrfGuardError);
});

test('createSafeFetch pins a public IP-literal target to itself', async () => {
  let seen;
  const safeFetch = createSafeFetch({
    resolveHostname: async () => { throw new Error('an IP literal must not be resolved'); },
    transport: async (url, init) => {
      seen = init;
      return new Response('ok', { status: 200 });
    },
  });

  await safeFetch('http://203.0.113.10/');
  assert.equal(seen.address, '203.0.113.10');
});

test('createSafeFetch refuses a redirect whose host resolves to loopback', async () => {
  const calls = [];
  const safeFetch = createSafeFetch({
    resolveHostname: async (host) => {
      if (host === 'public.example') return [{ address: '203.0.113.9', family: 4 }];
      if (host === 'loop.example') return [{ address: '127.0.0.1', family: 4 }];
      throw new Error(`unexpected host ${host}`);
    },
    transport: async (url) => {
      calls.push(url);
      return new Response('', { status: 302, headers: { location: 'http://loop.example/steal' } });
    },
  });

  await assert.rejects(() => safeFetch('http://public.example/start'), SsrfGuardError);
  assert.deepEqual(calls, ['http://public.example/start'], 'the redirect hop is refused before it is fetched');
});

test('createSafeFetch refuses a redirect whose host resolves to the cloud metadata address', async () => {
  const calls = [];
  const safeFetch = createSafeFetch({
    resolveHostname: async (host) => {
      if (host === 'public.example') return [{ address: '203.0.113.9', family: 4 }];
      if (host === 'metadata.example') return [{ address: '169.254.169.254', family: 4 }];
      throw new Error(`unexpected host ${host}`);
    },
    transport: async (url) => {
      calls.push(url);
      return new Response('', { status: 302, headers: { location: 'http://metadata.example/latest' } });
    },
  });

  await assert.rejects(() => safeFetch('http://public.example/start'), SsrfGuardError);
  assert.deepEqual(calls, ['http://public.example/start']);
});

test('createSafeFetch refuses a redirect to a loopback literal', async () => {
  const calls = [];
  const safeFetch = createSafeFetch({
    resolveHostname: async () => [{ address: '203.0.113.9', family: 4 }],
    transport: async (url) => {
      calls.push(url);
      return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/admin' } });
    },
  });

  await assert.rejects(() => safeFetch('http://public.example/start'), SsrfGuardError);
  assert.deepEqual(calls, ['http://public.example/start']);
});

test('createSafeFetch refuses a redirect that changes the URL scheme', async () => {
  const safeFetch = createSafeFetch({
    resolveHostname: async () => [{ address: '203.0.113.9', family: 4 }],
    transport: async () => new Response('', { status: 301, headers: { location: 'https://public.example/other' } }),
  });

  await assert.rejects(
    () => safeFetch('http://public.example/start'),
    (err) => err instanceof SsrfGuardError && /scheme/i.test(err.message),
  );
});

test('the default pinned transport binds the socket to the validated address and keeps servername = hostname', async () => {
  const record = {};
  const transport = createPinnedTransport((parsed, options, callback) => {
    record.parsed = parsed;
    record.options = options;
    const res = new EventEmitter();
    res.statusCode = 200;
    res.statusMessage = 'OK';
    res.headers = { 'content-type': 'text/plain' };
    process.nextTick(() => {
      res.emit('data', Buffer.from('hi'));
      res.emit('end');
    });
    callback(res);
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {};
    return req;
  });

  const res = await transport('https://tls.example/path', {
    address: '203.0.113.5',
    family: 4,
    servername: 'tls.example',
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'hi');
  assert.equal(record.options.servername, 'tls.example');
  assert.equal(typeof record.options.lookup, 'function');
  let pinned;
  record.options.lookup('tls.example', {}, (err, address, family) => { pinned = { err, address, family }; });
  assert.deepEqual(pinned, { err: null, address: '203.0.113.5', family: 4 });
});

test('createPinnedLookup answers every hostname with the pinned address and honours all:true', () => {
  const lookup = _internal.createPinnedLookup('198.51.100.5', 4);
  let single;
  lookup('anything.example', {}, (err, address, family) => { single = { err, address, family }; });
  assert.deepEqual(single, { err: null, address: '198.51.100.5', family: 4 });

  let many;
  lookup('anything.example', { all: true }, (err, addresses) => { many = { err, addresses }; });
  assert.deepEqual(many, { err: null, addresses: [{ address: '198.51.100.5', family: 4 }] });
});

test('pinnedRequestOptions omits lookup when no validated address is supplied', () => {
  const options = _internal.pinnedRequestOptions('http://example.com/', {});
  assert.equal(options.lookup, undefined);
  assert.equal(options.servername, 'example.com');
});
