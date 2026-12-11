'use strict';

// A reentrancy crash loop: `RangeError: Maximum call stack size exceeded`. The crash stack ran
// _peerBlock (instance-manifest) -> ownPeerAdvertisement ->
// ownOriginVerified -> ...; an earlier occurrence surfaced in machine-access-status _boundedInvoke.
// The cycle: the sync manifest build reads ownRelayOrigins(), whose cache miss kicked
// machine-access-status.collectStatus() SYNCHRONOUSLY and BEFORE setting its in-flight flag; a status
// producer that builds the manifest re-entered the same kick, unbounded.
//
// These tests stand a collectStatus in for that producer: it synchronously re-enters the
// advertisement, exactly as a manifest build would. Before the fix it recursed until the stack
// overflowed; after it, collectStatus runs once, on a fresh stack.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const peerIdentity = require('../lib/peer-identity');

const ORIGIN = 'https://box-a-box.relay.example';

function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function withReentrantStatus(fn) {
  const accessPath = require.resolve('../lib/machine-access-status');
  const saved = require.cache[accessPath];
  const calls = { collect: 0, maxReentry: 0 };
  let depth = 0;
  require.cache[accessPath] = {
    id: accessPath,
    filename: accessPath,
    loaded: true,
    exports: {
      // An async producer whose synchronous prefix builds the manifest — i.e. re-enters the
      // advertisement — before its first await.
      collectStatus: async () => {
        calls.collect += 1;
        depth += 1;
        calls.maxReentry = Math.max(calls.maxReentry, depth);
        try {
          peerIdentity.ownPeerAdvertisement();
        } finally {
          depth -= 1;
        }
        return { schema: 3, instanceId: '', checkedAt: 1, revision: 1, methods: [{ origin: ORIGIN }] };
      },
      policyForbiddenRelayInstances: () => [],
    },
  };
  peerIdentity._resetForTests();
  peerIdentity._setProbeFetchForTests(() => Promise.reject(new Error('no network in this test')));
  try {
    await fn(calls);
  } finally {
    if (saved) require.cache[accessPath] = saved;
    else delete require.cache[accessPath];
    peerIdentity._setProbeFetchForTests(null);
    peerIdentity._resetForTests();
  }
}

test('a manifest build inside the status producer does not re-enter the relay-origin refresh', async () => {
  await withReentrantStatus(async (calls) => {
    let block = null;
    assert.doesNotThrow(() => { block = peerIdentity.ownPeerAdvertisement(); });
    assert.deepEqual(block.relayOrigins, [], 'the first read serves the empty cache');
    assert.equal(calls.collect, 0, 'the status read never starts on the caller\'s stack');
    await flushAsync();
    await flushAsync();
    assert.equal(calls.collect, 1, 'exactly one status read per refresh window, however the producer re-enters');
    assert.equal(calls.maxReentry, 1);
    assert.deepEqual(peerIdentity.ownPeerAdvertisement().relayOrigins, [ORIGIN], 'the refresh landed');
  });
});

test('ownPeerAdvertisement re-entered synchronously answers from the caches without kicking', async () => {
  await withReentrantStatus(async (calls) => {
    peerIdentity.ownPeerAdvertisement();
    await flushAsync();
    await flushAsync();
    const before = calls.collect;
    // Many builds in a row inside one window stay single-flight.
    for (let i = 0; i < 50; i += 1) peerIdentity.ownPeerAdvertisement();
    await flushAsync();
    assert.equal(calls.collect, before, 'no extra status reads inside the cache window');
  });
});
