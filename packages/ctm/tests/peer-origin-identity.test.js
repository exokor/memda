'use strict';

// The identity-proving probe `verifyOriginIdentity(origin, expectedId, opts)` and the self-probe that
// now uses it.
//
// a manifest naming ANOTHER instance → `{ok:false, code:'origin_foreign'}` (+ the id it
//               named); 401 → `{ok:false, code:'http_401'}`; 2xx JSON with the same id → ok.
//               The deleted "ANY HTTP response is ok (401 included)" rule is pinned here: a 401 (or
//               any non-2xx) can never leave `ownOriginVerified()` green.
//
// Tier: UNIT. No DB, no server, no network, nothing written outside os.tmpdir(): the dial is a
// counting fake injected through the module's own seam (no test replaces globalThis.fetch).
//
// @test-inputs: ../lib/peer-identity.js

const test = require('node:test');
const assert = require('node:assert/strict');

const peerIdentity = require('../lib/peer-identity');

const ORIGIN = 'https://box.example.test';
const SELF_ID = 'ctm-member-a-3456';
const FOREIGN_ID = 'ctm-member-b-3456';
const BEARER = 'fixture-bearer';

/** A JSON manifest response in the shape `GET /api/instance/manifest` answers. */
function manifestResponse(payload, status = 200) {
  return { status, text: async () => JSON.stringify(payload) };
}

/** A counting fetch fake: every dial is recorded and `handler` answers it. */
function fetchFake(handler) {
  const calls = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url, init });
      return handler(url, init);
    },
  };
}

test.afterEach(() => {
  peerIdentity._resetForTests();
  peerIdentity._setProbeFetchForTests(null);
  peerIdentity._setProbeSelfInstanceIdForTests(null);
});

// --- The verdict table -------------------------------------------------------------------

test('2xx JSON with the expected instanceId is the ONLY pass, and it carries the peer block', async () => {
  const probe = fetchFake(() => Promise.resolve(manifestResponse({
    instanceId: SELF_ID,
    peer: { memberKey: 'cGVlci1rZXk=', relayOrigins: ['https://box.example.test', 'not-a-url'] },
  })));
  const verdict = await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: probe.fetch, bearer: BEARER });

  assert.equal(verdict.ok, true);
  assert.equal(verdict.code, 'ok');
  assert.equal(verdict.instanceId, SELF_ID);
  assert.deepEqual(verdict.peer, { memberKey: 'cGVlci1rZXk=', relayOrigins: ['https://box.example.test'] });
  assert.equal(probe.calls.length, 1, 'exactly one dial');
  assert.equal(probe.calls[0].url, `${ORIGIN}${peerIdentity.PROBE_PATH}`);
  assert.equal(probe.calls[0].init.method, 'GET');
  assert.equal(probe.calls[0].init.redirect, 'error', 'a redirect leaves the origin: identity is never read from another name');
  assert.equal(probe.calls[0].init.headers.authorization, `Bearer ${BEARER}`, 'the pool bearer rides the probe');
  assert.equal(probe.calls[0].init.headers.accept, 'application/json');
});

test('a PASS carries the manifest’s lanTls pin too (additive), and omits it when absent', async () => {
  // The SSH `UpdateHostKeys` model: the proof is the trusted channel for the pin as well as the key.
  const withPin = fetchFake(() => Promise.resolve(manifestResponse({
    instanceId: SELF_ID,
    peer: { memberKey: 'cGVlci1rZXk=', relayOrigins: ['https://box.example.test'] },
    lanTls: {
      fingerprint: 'a1'.repeat(32), spki: 'b2'.repeat(32),
      urls: ['https://192.0.2.10:3466', 'not-a-url', 'http://plain.example.test'],
    },
  })));
  const verdict = await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: withPin.fetch, bearer: BEARER });
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.lanTls, { fingerprint: 'a1'.repeat(32), spki: 'b2'.repeat(32), urls: ['https://192.0.2.10:3466'] },
    'the pin is normalized by the shared gate: https urls only, a 64-hex spki kept');

  const without = fetchFake(() => Promise.resolve(manifestResponse({ instanceId: SELF_ID, peer: {} })));
  const bare = await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: without.fetch, bearer: BEARER });
  assert.equal(bare.ok, true);
  assert.equal('lanTls' in bare, false, 'a manifest with no pin omits the key entirely — the field is additive');

  const malformed = fetchFake(() => Promise.resolve(manifestResponse({ instanceId: SELF_ID, lanTls: { fingerprint: 'nope', urls: ['https://x.example.test'] } })));
  const dropped = await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: malformed.fetch, bearer: BEARER });
  assert.equal('lanTls' in dropped, false, 'an unusable pin is dropped, never half-carried');
});

test('a manifest naming ANOTHER instance is origin_foreign, and names the id it found', async () => {
  const probe = fetchFake(() => Promise.resolve(manifestResponse({ instanceId: FOREIGN_ID, peer: {} })));
  const verdict = await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: probe.fetch, bearer: BEARER });

  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'origin_foreign');
  assert.equal(verdict.instanceId, FOREIGN_ID);
  assert.equal('peer' in verdict, false, 'a foreign manifest is never evidence about this machine');
});

test('a 401 is NOT a pass — it is http_401, and the old "any answer is fine" rule is gone', async () => {
  const probe = fetchFake(() => Promise.resolve({ status: 401 }));
  const verdict = await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: probe.fetch, bearer: BEARER });
  assert.deepEqual(verdict, { ok: false, code: 'http_401', cause: 'http_401' });

  for (const status of [403, 404, 500, 302]) {
    const one = fetchFake(() => Promise.resolve({ status }));
    const result = await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: one.fetch, bearer: BEARER });
    assert.deepEqual(result, { ok: false, code: `http_${status}`, cause: `http_${status}` }, `status ${status} is a named refusal`);
  }
});

test('a refused / throwing / timed-out dial, and an unreadable 2xx body, are probe_failed', async () => {
  const refused = fetchFake(() => {
    const error = new Error('connect ECONNREFUSED');
    error.code = 'ECONNREFUSED';
    return Promise.reject(error);
  });
  assert.deepEqual(
    await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: refused.fetch, bearer: BEARER }),
    { ok: false, code: 'probe_failed', cause: 'ECONNREFUSED' },
  );

  const threw = fetchFake(() => { throw new Error('fetch exploded'); });
  assert.deepEqual(
    await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: threw.fetch, bearer: BEARER }),
    { ok: false, code: 'probe_failed', cause: 'Error' },
    'a throwing fetch is a verdict, never a thrown probe',
  );

  const aborted = fetchFake(() => Promise.reject(Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' })));
  assert.deepEqual(
    await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: aborted.fetch, bearer: BEARER }),
    { ok: false, code: 'probe_failed', cause: 'TimeoutError' },
  );

  const notJson = fetchFake(() => Promise.resolve({ status: 200, text: async () => '<html>not a manifest</html>' }));
  assert.deepEqual(
    await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: notJson.fetch, bearer: BEARER }),
    { ok: false, code: 'probe_failed', cause: 'body' },
  );

  const noId = fetchFake(() => Promise.resolve(manifestResponse({ peer: { memberKey: 'x' } })));
  assert.deepEqual(
    await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: noId.fetch, bearer: BEARER }),
    { ok: false, code: 'probe_failed', cause: 'no_instance' },
    'a document naming no instance proves nothing (it is not another id either)',
  );
});

test('no dialer, no origin or no expected id is a verdict — never a dial and never a throw', async () => {
  const probe = fetchFake(() => Promise.resolve(manifestResponse({ instanceId: SELF_ID })));
  const verify = (origin, id, opts = {}) => peerIdentity.verifyOriginIdentity(origin, id, { fetchImpl: probe.fetch, bearer: BEARER, ...opts });

  assert.deepEqual(await verify(ORIGIN, ''), { ok: false, code: 'probe_failed', cause: 'no_target' }, 'no id to prove is not a pass');
  assert.deepEqual(await verify('', SELF_ID), { ok: false, code: 'probe_failed', cause: 'no_target' });
  const noDialer = await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, {});
  assert.equal(noDialer.ok, false, 'no dialer at all');
  assert.equal(noDialer.code, 'probe_failed');
  assert.equal(probe.calls.length, 0, 'none of the above dialled anything');
});

test('the deadline is bounded (AbortSignal.timeout) and the caller may shorten it', async () => {
  const probe = fetchFake(() => Promise.resolve(manifestResponse({ instanceId: SELF_ID })));
  await peerIdentity.verifyOriginIdentity(ORIGIN, SELF_ID, { fetchImpl: probe.fetch, bearer: BEARER, deadlineMs: 25 });
  if (typeof AbortSignal === 'function' && typeof AbortSignal.timeout === 'function') {
    assert.equal(probe.calls[0].init.signal instanceof AbortSignal, true, 'the dial carries a bounded deadline');
  }
});

// --- the self-probe ---------------------------------------------------------------

/**
 * Run `fn` with machine-access-status answering one method (`origin`) and the probe dialing
 * `probe.fetch` as instance `SELF_ID`. Require-cache stubbing only: no store, no socket, no sweep.
 */
async function withProbe(methods, probe, fn) {
  const accessPath = require.resolve('../lib/machine-access-status');
  const saved = require.cache[accessPath];
  require.cache[accessPath] = {
    id: accessPath,
    filename: accessPath,
    loaded: true,
    exports: { collectStatus: async () => ({ schema: 3, instanceId: SELF_ID, checkedAt: 1, revision: 1, methods }) },
  };
  peerIdentity._resetForTests();
  peerIdentity._setProbeFetchForTests(probe.fetch);
  peerIdentity._setProbeSelfInstanceIdForTests(() => SELF_ID);
  try {
    await fn();
  } finally {
    if (saved) require.cache[accessPath] = saved;
    else delete require.cache[accessPath];
    peerIdentity._setProbeFetchForTests(null);
    peerIdentity._setProbeSelfInstanceIdForTests(null);
    peerIdentity._resetForTests();
  }
}

function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** The origin lands on the read AFTER the first one (the boot window), so the probe has something to dial. */
async function warmOrigins() {
  peerIdentity.ownRelayOrigins();
  await flushAsync();
  return peerIdentity.ownRelayOrigins();
}

test('the self-probe passes ONLY on this machine\'s own manifest', async () => {
  const own = fetchFake(() => Promise.resolve(manifestResponse({ instanceId: SELF_ID, peer: { memberKey: 'k', relayOrigins: [] } })));
  await withProbe([{ origin: ORIGIN }], own, async () => {
    await warmOrigins();
    peerIdentity.ownOriginVerified();
    await flushAsync();
    const verdict = peerIdentity.ownOriginVerified();
    assert.equal(verdict.ok, true);
    assert.equal(verdict.code, 'ok');
    assert.equal(own.calls[0].url, `${ORIGIN}${peerIdentity.PROBE_PATH}`);
  });
});

test('a 401 or a foreign manifest leaves the self-probe NOT verified', async () => {
  const unauthorized = fetchFake(() => Promise.resolve({ status: 401 }));
  await withProbe([{ origin: ORIGIN }], unauthorized, async () => {
    await warmOrigins();
    peerIdentity.ownOriginVerified();
    await flushAsync();
    const verdict = peerIdentity.ownOriginVerified();
    assert.equal(verdict.ok, false, 'a 401 is NOT proof the relay reached a CTM at this box\'s own name');
    assert.equal(verdict.code, 'http_401');
  });

  const foreign = fetchFake(() => Promise.resolve(manifestResponse({ instanceId: FOREIGN_ID })));
  await withProbe([{ origin: ORIGIN }], foreign, async () => {
    await warmOrigins();
    peerIdentity.ownOriginVerified();
    await flushAsync();
    const verdict = peerIdentity.ownOriginVerified();
    assert.equal(verdict.ok, false, 'the alias answering with another instance\'s manifest is a refusal');
    assert.equal(verdict.code, 'origin_foreign');
  });
});

test('with no minted identity the probe fires nothing and reports probe_failed', async () => {
  const probe = fetchFake(() => Promise.resolve(manifestResponse({ instanceId: SELF_ID })));
  const accessPath = require.resolve('../lib/machine-access-status');
  const saved = require.cache[accessPath];
  require.cache[accessPath] = {
    id: accessPath,
    filename: accessPath,
    loaded: true,
    exports: { collectStatus: async () => ({ schema: 3, instanceId: '', checkedAt: 1, revision: 1, methods: [{ origin: ORIGIN }] }) },
  };
  peerIdentity._resetForTests();
  peerIdentity._setProbeFetchForTests(probe.fetch);
  try {
    await warmOrigins();
    peerIdentity.ownOriginVerified();
    await flushAsync();
    const verdict = peerIdentity.ownOriginVerified();
    assert.equal(verdict.ok, false, 'nothing can be proven about an unminted identity');
    assert.equal(verdict.code, 'probe_failed');
    assert.equal(probe.calls.length, 0, 'no identity ⇒ no dial at all');
  } finally {
    if (saved) require.cache[accessPath] = saved;
    else delete require.cache[accessPath];
    peerIdentity._setProbeFetchForTests(null);
    peerIdentity._resetForTests();
  }
});
