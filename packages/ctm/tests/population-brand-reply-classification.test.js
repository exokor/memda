'use strict';

// A NON-2xx reply with NO storage-brand header is NOT a storage-brand mismatch.
//
// MEASURED (pre-fix): `packages/shared/storage-brand.js` `replyStorageBrandMismatch()` (:100-107) fell through
// to `storageBrandMismatch(own, readStorageBrandHeader(headers))` (:106, :68-73) for every positive
// status, and that function returns the mismatch body whenever `peer` is falsy — so a reply with NO
// brand header was a mismatch at ANY status. The population dial sites
// (`lib/population-data-transport.js:284-285` and `lib/population-history-transport.js:246-249`) judge
// the brand BEFORE they name a non-2xx, so the peer's own refusal was reported as
// `storage_brand_mismatch`. The authorizer (`server/parts/11-authorize-ws.js:273-291`) writes
// `Content-Type` and nothing else, so an auth-layer 401/403 can never carry the brand header — the
// misnaming was guaranteed, not incidental.
//
// THE RULE THESE CASES PIN (packages/shared/storage-brand.js, the truth table in `replyStorageBrandMismatch`):
//
//   | status                             | header  | result           |
//   |------------------------------------|---------|------------------|
//   | 2xx                                | absent  | mismatch         |
//   | 2xx                                | differs | mismatch         |
//   | 2xx                                | equal   | not a mismatch   |
//   | 409 + error=storage_brand_mismatch | any     | mismatch         |
//   | non-2xx (not the 409 above)        | absent  | NOT a mismatch   |
//   | non-2xx (not the 409 above)        | differs | mismatch         |
//   | non-2xx (not the 409 above)        | equal   | not a mismatch   |
//   | 0 (transport fault)                | any     | not a mismatch   |
//
// The 2xx-with-no-header row is the guard's whole purpose and is pinned here UNCHANGED. Every case is
// driven through BOTH population transports with an injected `fetchImpl` — no DB, no server, no port,
// no child process, so this file is unit tier.
//
// The judge gained an optional
// `accepted` brand set. It may move EXACTLY the two `differs` rows of the table above — `2xx | differs`
// and `non-2xx (not the 409 above) | differs` — and nothing else: the absence rule, the peer's own 409
// refusal and the status-0 short-circuit are all decided before the comparison. The last two cases pin
// that, on the same truth table, beside the cases they must not disturb.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  STORAGE_BRAND,
  STORAGE_BRAND_HEADER,
  acceptedStorageBrands,
  replyStorageBrandMismatch,
} = require('@memda/shared/storage-brand');
const dataTransportModule = require('../lib/population-data-transport');
const historyTransportModule = require('../lib/population-history-transport');

const SELF = 'ctm-self-brandtest';
const PEER = 'ctm-peer-brandtest';
const ROW = { instanceId: PEER, url: `http://${PEER}.test`, enabled: true };
const CURSOR = { v: 1, op: 'cursor', targetInstanceId: PEER };
const OTHER_BRAND = 'otherbrand-test';

/**
 * A reply with NO brand header at all — the authorizer's exact shape: `Content-Type` and nothing else,
 * at whatever status it refused with.
 */
function brandlessReply(status, body) {
  return {
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  };
}

/** A 2xx/non-2xx reply stamped with `brand`. */
function brandedReply(status, body, brand) {
  const want = STORAGE_BRAND_HEADER.toLowerCase();
  return {
    status,
    headers: { get: (name) => (String(name).toLowerCase() === want ? brand : null) },
    text: async () => JSON.stringify(body),
  };
}

/** One dial of the DATA transport's GET vector, judging whatever `reply()` answers. */
async function dataDial(reply) {
  const transport = dataTransportModule.createTransport({
    fetchImpl: async () => reply(),
    selfInstanceId: SELF,
    storageBrand: STORAGE_BRAND,
  });
  return transport.getVector({ row: ROW, domain: 'brain', scope: 'own-origin' });
}

/**
 * One POST of the HISTORY transport inside an opened exchange. The identity probe is answered
 * brand-less at 200 and is deliberately NOT brand-judged (`judgeBrand: false`); only the
 * history POST's reply is judged, which is the reply under test.
 */
async function historyDial(reply) {
  const transport = historyTransportModule.createHistoryTransport({
    fetchImpl: async (url) => (String(url).endsWith(historyTransportModule.MANIFEST_PATH)
      ? brandlessReply(200, { ok: true, instanceId: PEER })
      : reply()),
    selfInstanceId: SELF,
    storageBrand: STORAGE_BRAND,
  });
  const exchange = await transport.openExchange({ row: ROW, scope: 'own-origin' });
  assert.equal(exchange.ok, true, `the brand-less identity probe still pins (got ${JSON.stringify(exchange)})`);
  const body = historyTransportModule.prepareBody(CURSOR);
  const sent = await transport.send(exchange, { op: 'cursor', prepared: body.prepared, bytes: body.bytes });
  exchange.close();
  return sent;
}

// Every dial of both transports, so one table covers the classification rule at both call sites.
const DIALS = [['data', dataDial], ['history', historyDial]];
// The peer's OWN closed refusal tokens, one per status — an auth-layer refusal is `{ error: <code> }`
// with no brand header (`server/parts/11-authorize-ws.js:280`).
const PEER_REFUSALS = [
  [401, 'unauthorized'],
  [403, 'insufficient_scope'],
  [404, 'not_found'],
  [413, 'payload_too_large'],
  [429, 'rate_limited'],
  [500, 'internal_error'],
];

/* ------------------------------------------------------------------------------------------------
 * a brand-less non-2xx reply is the peer's own refusal, named from its status.
 * ---------------------------------------------------------------------------------------------- */

test('a brand-less non-2xx dial refusal is the peer\'s own code with its status, never a brand mismatch', async () => {
  for (const [status, code] of PEER_REFUSALS) {
    for (const [name, dial] of DIALS) {
      const label = `${name} transport, brand-less ${status}`;
      const res = await dial(() => brandlessReply(status, { ok: false, error: code }));
      assert.equal(res.ok, false, label);
      assert.notEqual(res.code, 'storage_brand_mismatch',
        `${label}: an authorizer refusal (no brand header, status ${status}) is not a brand verdict`);
      assert.equal(res.code, code, `${label}: the peer's own refusal code is carried through`);
      assert.equal(res.status, status, `${label}: the status is carried through`);
      // The brand fact rides ONLY a real brand refusal: the fall-through names the peer's status, and
      // nothing here may pretend the peer proved (or disproved) a brand.
      assert.equal('brandHeader' in res, false, `${label}: no brand fact on a status-named refusal`);
    }
  }
});

test('the exact measured shape — a brand-less 401 with a JSON body — is `unauthorized`, status 401', async () => {
  for (const [name, dial] of DIALS) {
    const res = await dial(() => brandlessReply(401, { ok: false, error: 'unauthorized' }));
    assert.deepEqual(res, { ok: false, code: 'unauthorized', status: 401 }, `${name} transport`);
  }
});

/* ------------------------------------------------------------------------------------------------
 * the peer's own 409 brand refusal is still a brand mismatch, at both dial sites.
 * ---------------------------------------------------------------------------------------------- */

test('a brand-less 409 {error: storage_brand_mismatch} is still storage_brand_mismatch, status 409', async () => {
  for (const [name, dial] of DIALS) {
    const res = await dial(() => brandlessReply(409, { ok: false, error: 'storage_brand_mismatch', mine: OTHER_BRAND, theirs: STORAGE_BRAND }));
    assert.equal(res.ok, false, name);
    assert.equal(res.code, 'storage_brand_mismatch', `${name} transport`);
    assert.equal(res.status, 409, `${name} transport`);
  }
});

/* ------------------------------------------------------------------------------------------------
 * the guard is NOT weakened — a 2xx with no header, or with another brand, still refuses.
 * ---------------------------------------------------------------------------------------------- */

test('a 2xx with NO brand header is STILL storage_brand_mismatch, and carries brandHeader: absent', async () => {
  for (const [name, dial] of DIALS) {
    const res = await dial(() => brandlessReply(200, { ok: true, vector: {}, clockSeedDone: true }));
    assert.equal(res.ok, false, `${name} transport: a 2xx that cannot prove our storage is never read as data`);
    assert.equal(res.code, 'storage_brand_mismatch', `${name} transport`);
    assert.equal(res.status, 200, `${name} transport: the refusal names the status it judged`);
    assert.equal(res.brandHeader, 'absent', `${name} transport: the reply named no brand at all`);
  }
});

test('a 2xx with a DIFFERENT brand header is STILL storage_brand_mismatch, and carries brandHeader: differs', async () => {
  for (const [name, dial] of DIALS) {
    const res = await dial(() => brandedReply(200, { ok: true, vector: {}, clockSeedDone: true }, OTHER_BRAND));
    assert.equal(res.ok, false, `${name} transport`);
    assert.equal(res.code, 'storage_brand_mismatch', `${name} transport`);
    assert.equal(res.status, 200, `${name} transport`);
    assert.equal(res.brandHeader, 'differs', `${name} transport: the reply named another brand`);
  }
});

/* ------------------------------------------------------------------------------------------------
 * the truth table's remaining rows: the brand header decides; an absent one decides
 * only a 2xx.
 * ---------------------------------------------------------------------------------------------- */

test('a 2xx with OUR brand header is not a mismatch', async () => {
  for (const [name, dial] of DIALS) {
    const res = await dial(() => brandedReply(200, { ok: true, vector: {}, clockSeedDone: true }, STORAGE_BRAND));
    assert.equal(res.ok, true, `${name} transport (got ${JSON.stringify(res)})`);
    assert.equal(res.status, 200, `${name} transport`);
  }
});

test('a non-2xx reply that DOES carry a brand header is judged by that header, as before', async () => {
  for (const [name, dial] of DIALS) {
    const differing = await dial(() => brandedReply(500, { ok: false, error: 'internal_error' }, OTHER_BRAND));
    assert.equal(differing.code, 'storage_brand_mismatch', `${name} transport: a peer on another brand is refused`);
    assert.equal(differing.brandHeader, 'differs', `${name} transport`);

    const agreeing = await dial(() => brandedReply(500, { ok: false, error: 'internal_error' }, STORAGE_BRAND));
    assert.equal(agreeing.ok, false, `${name} transport`);
    assert.notEqual(agreeing.code, 'storage_brand_mismatch',
      `${name} transport: a peer that proved our brand and then failed is not a brand verdict`);
    assert.equal(agreeing.code, 'internal_error', `${name} transport`);
    assert.equal(agreeing.status, 500, `${name} transport`);
  }
});

test('status 0 (a transport fault) is not a brand verdict, and a throwing dial is a transport failure', async () => {
  // The pure seam, exactly as `memory-sync.test.js:1149` pins it.
  assert.equal(replyStorageBrandMismatch(STORAGE_BRAND, { status: 0 }), null);
  assert.equal(replyStorageBrandMismatch(STORAGE_BRAND, { status: 0, json: { error: 'storage_brand_mismatch' } }), null,
    'a transport fault is judged before any brand field');
  assert.equal(replyStorageBrandMismatch(STORAGE_BRAND, {}), null, 'a missing status is a fault, not a 2xx');

  // And at the dial sites: a fetch that throws is the caller's own transport failure.
  for (const [name, dial] of DIALS) {
    const res = await dial(() => { throw new Error('connection refused'); });
    assert.equal(res.ok, false, name);
    assert.equal(res.code, 'population_transport_failed', `${name} transport`);
  }
});

test('the whole truth table, one row per line, on the pure judge', () => {
  const ours = { get: (name) => (String(name).toLowerCase() === STORAGE_BRAND_HEADER.toLowerCase() ? STORAGE_BRAND : null) };
  const theirs = { get: (name) => (String(name).toLowerCase() === STORAGE_BRAND_HEADER.toLowerCase() ? OTHER_BRAND : null) };
  const none = { get: () => null };
  const rows = [
    [200, none, true], [204, none, true], // 2xx, absent -> mismatch
    [200, theirs, true], // 2xx, differs -> mismatch
    [200, ours, false], // 2xx, equal -> not a mismatch
    [409, none, true], [409, theirs, true], // the peer's own refusal, any header
    [500, none, false], [401, none, false], [404, none, false], [429, none, false], // non-2xx, absent -> NOT
    [500, theirs, true], [403, theirs, true], // non-2xx, differs -> mismatch
    [500, ours, false], [403, ours, false], // non-2xx, equal -> not a mismatch
    [0, none, false], [0, theirs, false], // transport fault -> not a mismatch
  ];
  for (const [status, headers, expectMismatch] of rows) {
    const json = status === 409 ? { error: 'storage_brand_mismatch', mine: OTHER_BRAND } : { ok: status < 400 };
    const verdict = replyStorageBrandMismatch(STORAGE_BRAND, { status, json, headers });
    const header = headers.get('x-ctm-storage-brand');
    assert.equal(!!verdict, expectMismatch,
      `status ${status}, header ${header === null ? 'absent' : header}: expected ${expectMismatch ? 'a mismatch' : 'no mismatch'}, got ${JSON.stringify(verdict)}`);
  }
});

/* ------------------------------------------------------------------------------------------------
 * The accepted set, on the same truth table. The expected column below IS the moved
 * table — the two `differs` rows flip to "not a mismatch" and every other row keeps its base verdict.
 * ---------------------------------------------------------------------------------------------- */

test('with the peer family brand accepted, exactly the two `differs` rows stop being mismatches', () => {
  const ours = { get: (name) => (String(name).toLowerCase() === STORAGE_BRAND_HEADER.toLowerCase() ? STORAGE_BRAND : null) };
  const theirs = { get: (name) => (String(name).toLowerCase() === STORAGE_BRAND_HEADER.toLowerCase() ? OTHER_BRAND : null) };
  const none = { get: () => null };
  const accepted = acceptedStorageBrands(STORAGE_BRAND, [OTHER_BRAND]);
  assert.deepEqual(accepted, [STORAGE_BRAND, OTHER_BRAND], 'the set is ours first, then the accepted peer brand');

  const rows = [
    [200, none, true], [204, none, true], // 2xx, absent -> mismatch (the guard's whole purpose; NOT moved)
    [200, theirs, false], // 2xx, differs -> MOVED by the accepted set
    [200, ours, false], // 2xx, equal -> not a mismatch
    [409, none, true], [409, theirs, true], // the peer's own refusal, any header -> NOT moved
    [500, none, false], [401, none, false], [404, none, false], [429, none, false], // non-2xx, absent -> NOT
    [500, theirs, false], [403, theirs, false], // non-2xx, differs -> MOVED by the accepted set
    [500, ours, false], [403, ours, false], // non-2xx, equal -> not a mismatch
    [0, none, false], [0, theirs, false], // transport fault -> not a mismatch (NOT moved)
  ];
  for (const [status, headers, expectMismatch] of rows) {
    const json = status === 409 ? { error: 'storage_brand_mismatch', mine: OTHER_BRAND } : { ok: status < 400 };
    const verdict = replyStorageBrandMismatch(STORAGE_BRAND, { status, json, headers, accepted });
    const header = headers.get('x-ctm-storage-brand');
    assert.equal(!!verdict, expectMismatch,
      `status ${status}, header ${header === null ? 'absent' : header}: with the peer family brand accepted, expected ${expectMismatch ? 'a mismatch' : 'no mismatch'}, got ${JSON.stringify(verdict)}`);
  }

  // The same table one brand further out: a brand NOBODY accepted is refused exactly as at base.
  const third = { get: (name) => (String(name).toLowerCase() === STORAGE_BRAND_HEADER.toLowerCase() ? 'thirdbrand-test' : null) };
  for (const status of [200, 500]) {
    const json = { ok: status < 400 };
    assert.equal(
      !!replyStorageBrandMismatch(STORAGE_BRAND, { status, json, headers: third, accepted }),
      true,
      `status ${status}, an unaccepted brand is still a mismatch`,
    );
  }
});

test('the acceptance does not open the absence rule — a brand-less non-2xx is still the peer\'s own status', async () => {
  const accepted = acceptedStorageBrands(STORAGE_BRAND, [OTHER_BRAND]);
  for (const status of [401, 403, 404, 413, 429, 500]) {
    assert.equal(
      replyStorageBrandMismatch(STORAGE_BRAND, { status, json: { ok: false, error: 'unauthorized' }, headers: { get: () => null }, accepted }),
      null,
      `status ${status}: a brand-less non-2xx with an open accepted set is the peer's own refusal, not a brand verdict`,
    );
  }
  // And at both dial sites: the transports carry no accepted set, so
  // their verdicts stay byte-identical to base — re-asserted here so a future caller cannot open the
  // absence rule silently.
  for (const [name, dial] of DIALS) {
    const res = await dial(() => brandlessReply(401, { ok: false, error: 'unauthorized' }));
    assert.deepEqual(res, { ok: false, code: 'unauthorized', status: 401 }, `${name} transport`);
  }
});
