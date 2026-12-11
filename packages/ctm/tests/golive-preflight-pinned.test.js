'use strict';

// @test-inputs: ../server/parts/12-golive-preflight.js ../server/state.js

// The go-live preflight's sync-peer
// summary dials through the ONE row-PINNED fetch.
//
// The defect: `_fetchGolivePeerSummary` dialled `${peer.url}/api/sync/manifest` with the bare global
// `fetch`, so an env-configured sync peer that IS a registry row (a self-signed LAN row) failed
// certificate verification even though the box already knows that row's pin.
//
// The fix, pinned here: an env peer that maps to a registry row — by instance id, or by the url's
// origin against the row's own `url`/`urls` — is dialled through `S.peerRowFetch`
// (lib/peer-row-fetch.js, wired at server/init/01.js:299). Only an env peer with NO row keeps the
// direct fetch, and that result is marked `unpinned: true` so the caller can tell the two apart.
//
// Tier: unit. No sockets, no clocks — `S.dbModule.listMachineRows` and `S.peerRowFetch` are injected
// seams and `globalThis.fetch` is a literal stub, so nothing leaves the process.

const test = require('node:test');
const assert = require('node:assert/strict');

const S = require('../server/state');
const golive = require('../server/parts/12-golive-preflight');

const PEER_ID = 'ctm-row-target-3456';
const PEER_URL = 'https://192.0.2.20:3556';
const PIN = 'c'.repeat(64);
const TOKEN = 'test-peer-token';

/** The registry row the env peer maps to: a pinned LAN row whose stored `url` IS the peer url. */
const ROW = {
  instanceId: PEER_ID,
  url: PEER_URL,
  urls: [PEER_URL],
  lanTls: { fingerprint: PIN, urls: ['https://192.0.2.21:3656'] },
  peer: { memberKey: 'k', relayOrigins: ['https://box.r.example.test'] },
};

const MANIFEST = {
  manifest: { instanceId: PEER_ID, executionHost: { displayName: 'box-b' }, golive: { steps: [] } },
};

const saved = {};
let rowFetchCalls = [];
let directFetchCalls = [];

function okResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

test.before(() => {
  saved.token = process.env.CTM_SYNC_PEER_TOKEN;
  saved.fetch = globalThis.fetch;
  process.env.CTM_SYNC_PEER_TOKEN = TOKEN;
  globalThis.fetch = async (url, init) => {
    directFetchCalls.push({ url, init });
    return okResponse(MANIFEST);
  };
});

test.after(() => {
  if (saved.token === undefined) delete process.env.CTM_SYNC_PEER_TOKEN;
  else process.env.CTM_SYNC_PEER_TOKEN = saved.token;
  globalThis.fetch = saved.fetch;
  delete S.dbModule;
  delete S.peerRowFetch;
});

/** Wire the injected seams for one case; every call is recorded. */
function withSeams({ rows = [ROW], rowFetch = true } = {}) {
  rowFetchCalls = [];
  directFetchCalls = [];
  S.dbModule = { listMachineRows: () => rows };
  if (rowFetch) {
    S.peerRowFetch = async (url, init) => {
      rowFetchCalls.push({ url, init });
      return okResponse(MANIFEST);
    };
  } else {
    delete S.peerRowFetch;
  }
}

test('an env peer matching a registry row by instance id dials through S.peerRowFetch', async () => {
  withSeams();
  const entry = await golive._fetchGolivePeerSummary({ instanceId: PEER_ID, url: PEER_URL });

  assert.equal(rowFetchCalls.length, 1, 'the row-pinned fetch is the one that dialled');
  assert.equal(rowFetchCalls[0].url, `${PEER_URL}/api/sync/manifest`, 'the peer manifest url is unchanged');
  assert.equal(rowFetchCalls[0].init.method, 'GET');
  assert.match(rowFetchCalls[0].init.headers.Authorization, /^Bearer /, 'the sync-peer auth header rides along');
  assert.equal(directFetchCalls.length, 0, 'the bare global fetch is never reached for a known row');
  assert.equal(entry.unpinned, undefined, 'a row-pinned dial is not marked unpinned');
  assert.equal(entry.available, true);
  assert.equal(entry.display_name, 'box-b', 'the manifest is still parsed into the summary entry');
});

test('the row is also matched by the url ORIGIN (row.url / row.urls), not just the instance id', async () => {
  withSeams();
  const entry = await golive._fetchGolivePeerSummary({ url: PEER_URL });
  assert.equal(rowFetchCalls.length, 1, 'an env peer with no instance id still finds its row by origin');
  assert.equal(directFetchCalls.length, 0);
  assert.equal(entry.unpinned, undefined);

  withSeams({ rows: [{ instanceId: 'other', urls: [`${PEER_URL}/some/path`] }] });
  await golive._fetchGolivePeerSummary({ url: PEER_URL });
  assert.equal(rowFetchCalls.length, 1, 'a match anywhere in row.urls counts (origin, not the path)');
});

test('an env peer with NO row keeps the direct fetch and is marked unpinned', async () => {
  withSeams({ rows: [{ instanceId: 'ctm-someone-else-0000', url: 'https://198.51.100.30:3556' }] });
  const entry = await golive._fetchGolivePeerSummary({ instanceId: 'ctm-env-only-9999', url: PEER_URL });

  assert.equal(rowFetchCalls.length, 0, 'no row ⇒ nothing to pin against');
  assert.equal(directFetchCalls.length, 1, 'the env peer keeps the direct fetch');
  assert.equal(directFetchCalls[0].url, `${PEER_URL}/api/sync/manifest`);
  assert.equal(entry.unpinned, true, 'an unpinned dial says so — the caller can tell the two apart');
  assert.equal(entry.available, true, 'the direct dial still reports what it read');
});

test('a row with no row-pinned fetch is honestly reported unpinned, and the registry is not read bare', async () => {
  withSeams({ rowFetch: false });
  const entry = await golive._fetchGolivePeerSummary({ instanceId: PEER_ID, url: PEER_URL });
  assert.equal(directFetchCalls.length, 1, 'the direct fetch is the fallback when no row-pinned fetch is wired');
  assert.equal(entry.unpinned, true, 'an unrow-fetched dial is not pinned, whatever the registry says');

  // An unreadable registry must not throw: the dial stays unpinned and still runs.
  S.dbModule = { listMachineRows: () => { throw new Error('registry down'); } };
  rowFetchCalls = [];
  directFetchCalls = [];
  const degraded = await golive._fetchGolivePeerSummary({ instanceId: PEER_ID, url: PEER_URL });
  assert.equal(degraded.unpinned, true, 'a registry that cannot be read degrades to the direct dial');
  assert.equal(directFetchCalls.length, 1);
  // An env peer with neither an instance id nor an http(s) url names no row at all.
  S.dbModule = { listMachineRows: () => [ROW] };
  directFetchCalls = [];
  const nameless = await golive._fetchGolivePeerSummary({ url: 'not-an-http-url' });
  assert.equal(nameless.unpinned, true);
  assert.equal(directFetchCalls.length, 1);
});

test('no configured sync-peer token ⇒ no dial at all, pinned or not', async () => {
  withSeams();
  delete process.env.CTM_SYNC_PEER_TOKEN;
  try {
    const entry = await golive._fetchGolivePeerSummary({ instanceId: PEER_ID, url: PEER_URL });
    assert.equal(rowFetchCalls.length, 0, 'no token ⇒ no request');
    assert.equal(directFetchCalls.length, 0, 'no token ⇒ no request, even unpinned');
    assert.match(entry.note, /token not configured/);
    assert.equal(entry.available, false);
  } finally {
    process.env.CTM_SYNC_PEER_TOKEN = TOKEN;
  }
});
