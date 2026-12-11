'use strict';

// @test-inputs: ../lib/peer-transport/parts/01-note-socket.js ../lib/revalidating-cache.js

// `peerFetch(url, init, options)` honours
// `init.revalidate === true` — the dial asks with the validator it last saw for `(peer, method,
// path+query)` and a 304 is folded back into the held 200. Absent, the dial is
// byte-for-byte as before: no `If-None-Match`, and nothing is remembered.
//
// Everything is injected and behavioural: a `.invalid` host is never a LAN dial, so the transport
// falls to the caller's `fetchImpl`; the cache is observed only through what the NEXT dial sends, so
// the test needs no private handle on it. Each test uses its own path so two tests never share a key.
// No socket is opened, no port bound, and no real machine name appears.

const test = require('node:test');
const assert = require('node:assert/strict');

const transport = require('../lib/peer-transport');

const URL_A = 'http://box-a.invalid:3456/api/sync/manifest?case=a';
const URL_B = 'http://box-a.invalid:3456/api/sync/manifest?case=b';
const URL_MIXED = 'http://box-a.invalid:3456/api/sync/manifest?case=mixed';
const ROW_A = { instanceId: 'box-a', instance_id: 'box-a' };

function fetchLike({ status = 200, text = '', etag = '' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: {
      get(name) {
        const key = String(name || '').toLowerCase();
        if (key === 'etag') return etag || null;
        if (key === 'content-type') return 'application/json';
        return null;
      },
    },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

/** The `If-None-Match` a dial sent, or undefined (a dial with no caller headers has no `headers`). */
function ifNoneMatchOf(call) {
  return ((call && call.init && call.init.headers) || {})['If-None-Match'];
}

/** A capturing fetch impl: records every `(url, init)` and answers from `respond(callIndex, init)`. */
function recorder(respond) {
  const calls = [];
  const impl = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(respond(calls.length - 1, init));
  };
  impl.calls = calls;
  return impl;
}

test('a revalidate dial asks with the held tag and folds the 304 into the held 200', async () => {
  const body = '{"rev":7,"skills":[]}';
  const impl = recorder((index) => (index === 0
    ? fetchLike({ status: 200, text: body, etag: '"m7"' })
    : fetchLike({ status: 304, etag: '"m7"' })));

  const first = await transport.peerFetch(URL_A, { revalidate: true }, { row: ROW_A, fetchImpl: impl });
  assert.equal(first.status, 200);
  assert.equal(await first.text(), body);
  assert.equal(ifNoneMatchOf(impl.calls[0]), undefined, 'the first dial has no validator yet');

  const second = await transport.peerFetch(URL_A, { revalidate: true }, { row: ROW_A, fetchImpl: impl });
  assert.equal(ifNoneMatchOf(impl.calls[1]), '"m7"', 'the second dial asks with the held tag');
  assert.equal(second.status, 200, 'the caller never sees a body-less 304');
  assert.equal(await second.text(), body, 'the held body is returned');
});

test('without `revalidate`, nothing is remembered — a later revalidate dial still has no validator', async () => {
  const impl = recorder(() => fetchLike({ status: 200, text: '{"rev":9}', etag: '"m9"' }));

  await transport.peerFetch(URL_B, {}, { row: ROW_A, fetchImpl: impl });
  await transport.peerFetch(URL_B, {}, { row: ROW_A, fetchImpl: impl });
  // Both plain dials are byte-for-byte as before: no validator is added and the flag is not forwarded.
  for (const call of impl.calls) {
    assert.equal(ifNoneMatchOf(call), undefined, 'no validator on a plain dial');
    assert.equal(call.init.revalidate, undefined, 'the revalidate flag is never forwarded to fetch');
  }
  // A THIRD dial that opts in still has nothing to ask with — the plain dials stored no body.
  await transport.peerFetch(URL_B, { revalidate: true }, { row: ROW_A, fetchImpl: impl });
  assert.equal(ifNoneMatchOf(impl.calls[2]), undefined);
});

test('the `revalidate` flag is stripped from the dial init and caller headers survive', async () => {
  const impl = recorder(() => fetchLike({ status: 200, text: '{}', etag: '"x"' }));
  await transport.peerFetch(URL_MIXED, { revalidate: true, method: 'GET', headers: { 'X-Custom': '1' } }, { row: ROW_A, fetchImpl: impl });
  const init = impl.calls[0].init;
  assert.equal(init.revalidate, undefined);
  assert.equal(init.method, 'GET');
  assert.equal(init.headers['X-Custom'], '1', 'caller headers survive');
});

test('a changed manifest answers 200 with a new tag; the next dial asks with the newest', async () => {
  const impl = recorder((index) => {
    if (index === 0) return fetchLike({ status: 200, text: '{"rev":1}', etag: '"r1"' });
    if (index === 1) return fetchLike({ status: 200, text: '{"rev":2}', etag: '"r2"' });
    return fetchLike({ status: 304, etag: '"r2"' });
  });

  await transport.peerFetch(URL_MIXED, { revalidate: true }, { row: ROW_A, fetchImpl: impl });
  const changed = await transport.peerFetch(URL_MIXED, { revalidate: true }, { row: ROW_A, fetchImpl: impl });
  assert.equal(await changed.text(), '{"rev":2}');

  const third = await transport.peerFetch(URL_MIXED, { revalidate: true }, { row: ROW_A, fetchImpl: impl });
  assert.equal(ifNoneMatchOf(impl.calls[2]), '"r2"', 'the newest tag is what the dial asks with');
  assert.equal(await third.text(), '{"rev":2}');
});

test('two different rows never share a cache entry', async () => {
  const url = 'http://box-a.invalid:3456/api/sync/manifest?case=rows';
  const implA = recorder(() => fetchLike({ status: 200, text: '{"who":"a"}', etag: '"a1"' }));
  const implB = recorder(() => fetchLike({ status: 200, text: '{"who":"b"}', etag: '"b1"' }));

  await transport.peerFetch(url, { revalidate: true }, { row: { instanceId: 'box-a' }, fetchImpl: implA });
  await transport.peerFetch(url, { revalidate: true }, { row: { instanceId: 'box-b' }, fetchImpl: implB });

  assert.equal(ifNoneMatchOf(implB.calls[0]), undefined, 'box-b has its own empty cache');
  // …and box-b's own second dial asks with box-b's tag, never box-a's.
  await transport.peerFetch(url, { revalidate: true }, { row: { instanceId: 'box-b' }, fetchImpl: implB });
  assert.equal(ifNoneMatchOf(implB.calls[1]), '"b1"');
});

test('a fetch that rejects propagates and stores nothing', async () => {
  const url = 'http://box-a.invalid:3456/api/sync/manifest?case=reject';
  const impl = () => Promise.reject(new Error('dial refused'));
  await assert.rejects(
    () => transport.peerFetch(url, { revalidate: true }, { row: ROW_A, fetchImpl: impl }),
    /dial refused/,
  );
  const after = recorder(() => fetchLike({ status: 200, text: '{}', etag: '"z"' }));
  await transport.peerFetch(url, { revalidate: true }, { row: ROW_A, fetchImpl: after });
  assert.equal(ifNoneMatchOf(after.calls[0]), undefined, 'the failed dial stored nothing');
});
