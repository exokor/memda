'use strict';

// The brain leg's member VECTOR dial and the refusals it must report
// Split out of tests/memory-sync.test.js, which sat at
// the 1500-line cap (lint/file-size.config.json), so these cases get their own file.
//
// The conversation leg's member dial refuses a non-2xx by STATUS (lib/memory-sync.js:470-475). The
// brain leg's dial only refused `status === 0` / a missing body, so an auth-layer refusal — a
// non-2xx that DOES carry a parseable JSON body and, being the auth layer, no brand header — fell
// through to the clock-seed gate and was reported `seed_pending`, a transient state, not the
// authorization failure it is. `member_vector` is that dial's own prefix (lib/memory-sync.js:471).
//
// The DIAL under test is the real one; only the two ENDS it dials are stand-ins. tests/
// memory-sync.test.js drives the same dial against the sibling project's REAL v2 store over temp
// brains, but this file may not reach across projects: the path literal is a layout-literal-lint
// failure and the resolved form is a dynamic-require-lint failure whose only fix (a declaration in
// the ratchet file tests/dynamic-requires.json) is out of scope. So each end is modelled here as the
// wire surface this dial reads — `clockSeedDone`, `vector`, `entries`, `applied`, `more` — and the
// shapes are taken from the real routes (`/api/sync/brain/v2/*`, `/api/memda/sync/v2/*`).
//
// No filesystem, no port, no child process, no clock: process.env is left untouched and H-4 holds by
// construction, and the file classifies as unit tier.

const test = require('node:test');
const assert = require('node:assert/strict');

const { syncMemberBrainOnce } = require('../lib/memory-sync');
const { STORAGE_BRAND, STORAGE_BRAND_HEADER } = require('@memda/shared/storage-brand');

const HUB = 'hub-inst';
const M1 = 'member-1';
const MEMBER = 'http://member-1.test';

/**
 * One end's brain, reduced to what the dial reads off the wire: the version vector it reports, the
 * rows it still owes a peer, and the rows it has taken from one.
 *
 * `vector` is EMPTY until the end owns a row — a fresh hub therefore reports `{}`, which is what
 * keeps the dial out of lib/memory-join.js's join branch (a hub with no origin in the member's
 * vector would otherwise ship a join snapshot instead of feeding).
 */
function makeBrain(instanceId, rowIds = []) {
  return {
    instanceId,
    rows: rowIds.map((id) => ({ id })),
    taken: [],
    vector: rowIds.length ? { [instanceId]: 1 } : {},
    memberVector: null,
    readVector() {
      return { ok: true, instanceId: this.instanceId, vector: { ...this.vector }, clockSeedDone: true };
    },
    // One page, then empty: the dial's own loop stops on `more !== true`.
    page() {
      const entries = this.rows;
      this.rows = [];
      return { ok: true, entries, more: false };
    },
    // The routes' own reply: `applied` is the count the caller adds to `pulled`, `vector` the new
    // pull cursor (lib/memory-sync.js:358-359).
    apply(body) {
      const entries = Array.isArray(body && body.entries) ? body.entries : [];
      const ids = entries.map((entry) => String(entry && entry.id));
      this.taken.push(...ids);
      this.rows = this.rows.filter((row) => !ids.includes(String(row.id)));
      this.vector = { ...this.vector, ...(body && body.sourceInstanceId ? { [body.sourceInstanceId]: ids.length } : {}) };
      return { ok: true, applied: ids.length, vector: { ...this.vector } };
    },
  };
}

// The member's HTTP face: every `<memberUrl>/api/sync/brain/v2/*` request is served by that
// member's brain. An origin with no brain is a transport fault (`unreachable`, status 0), exactly
// as the real dial's own catch reports it.
function makeFetch(brainsByOrigin, options = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const parsed = new URL(url);
    const brain = brainsByOrigin.get(parsed.origin);
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ origin: parsed.origin, path: parsed.pathname, method: opts.method || 'GET', body, headers: opts.headers || {} });
    // A member stamps its storage brand on every reply (`options.brands`: origin -> brand,
    // null = a build that sends none — the auth layer that answers a 401/403/500 sends none, which
    // is exactly why the status, not a brand check, has to refuse it).
    const memberBrand = options.brands instanceof Map && options.brands.has(parsed.origin) ? options.brands.get(parsed.origin) : STORAGE_BRAND;
    const reply = (status, json) => ({ ok: status < 400, status, headers: new Headers(memberBrand ? { [STORAGE_BRAND_HEADER]: memberBrand } : {}), json: async () => json });
    // Force one named route to answer a chosen status/body, so a reply the brain itself never
    // produces (a 401/403/500, and a body that is not JSON at all — `json: undefined`) can be
    // exercised.
    const fault = options.faults && options.faults[parsed.pathname];
    if (fault) {
      const f = typeof fault === 'function' ? fault({ origin: parsed.origin, pathname: parsed.pathname, method: opts.method || 'GET', body }) : fault;
      return reply(f.status, f.json);
    }
    if (!brain) throw new Error(`unreachable: ${parsed.origin}`);
    switch (parsed.pathname) {
      case '/api/sync/brain/v2/vector':
        return reply(200, brain.readVector());
      case '/api/sync/brain/v2/changes':
        return reply(200, brain.page());
      case '/api/sync/brain/v2/apply':
        return reply(200, brain.apply(body));
      default:
        return reply(404, { ok: false, error: 'not_found' });
    }
  };
  return { fetchImpl, calls };
}

// The hub's LOCAL Memda face, in the shape lib/memda-client.js's requestJson resolves.
function makeMemda(brain) {
  const calls = [];
  return {
    calls,
    async requestJson(pathname, opts = {}) {
      const parsed = new URL(pathname, 'http://127.0.0.1');
      const body = opts.body || null;
      calls.push({ path: parsed.pathname, method: opts.method || 'GET', body });
      const reply = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
      switch (parsed.pathname) {
        case '/api/memda/sync/v2/vector':
          return reply(200, brain.readVector());
        case '/api/memda/sync/v2/changes':
          return reply(200, brain.page());
        case '/api/memda/sync/v2/apply':
          return reply(200, brain.apply(body));
        // The round's last step tells the hub's own Memda what the member reported.
        case '/api/memda/sync/v2/member-vector':
          brain.memberVector = body;
          return reply(200, { ok: true });
        default:
          return reply(404, { ok: false, error: 'not_found' });
      }
    },
  };
}

test('the brain member dial refuses a brand-less non-2xx JSON reply by status, naming the status', async () => {
  for (const status of [401, 403, 500]) {
    const hub = makeBrain(HUB);
    const member = makeBrain(M1);

    // `brands: null` — the refusal comes from the member's auth layer, which never stamps a brand.
    const { fetchImpl } = makeFetch(new Map([[MEMBER, member]]), {
      brands: new Map([[MEMBER, null]]),
      faults: { '/api/sync/brain/v2/vector': { status, json: { ok: false, error: 'unauthorized' } } },
    });
    const res = await syncMemberBrainOnce({ instanceId: M1, urls: [MEMBER] }, {
      fetchImpl, memda: makeMemda(hub), env: {},
    });

    assert.equal(res.ok, false, `${status}: the dial is refused`);
    assert.equal(res.state, 'error', `${status}: refused by status, not a transient state`);
    assert.notEqual(res.state, 'seed_pending', `${status}: an auth refusal is not a pending clock seed`);
    assert.equal(res.error, `member_vector_http_${status}:unauthorized`);
  }
});

test('a 2xx member vector reply with a valid body is unchanged (the feed still runs)', async () => {
  const hub = makeBrain(HUB);
  const member = makeBrain(M1, ['from-member']);

  const { fetchImpl } = makeFetch(new Map([[MEMBER, member]]));
  const res = await syncMemberBrainOnce({ instanceId: M1, urls: [MEMBER] }, {
    fetchImpl, memda: makeMemda(hub), env: {},
  });

  assert.equal(res.state, 'synced');
  assert.equal(res.pulled, 1);
  assert.deepEqual(hub.taken, ['from-member']);
});

test('a status-0 / unparseable-body member vector reply still reports today\'s unreachable, byte for byte', async () => {
  const hub = makeBrain(HUB);

  // 1. no answer at all: the member origin has no brain, so every dial throws (status 0).
  const noAnswer = makeFetch(new Map());
  const unreachable = await syncMemberBrainOnce({ instanceId: M1, urls: [MEMBER] }, {
    fetchImpl: noAnswer.fetchImpl, memda: makeMemda(hub), env: {},
  });
  assert.deepEqual(unreachable, {
    ok: false, member: M1, state: 'unreachable', pulled: 0, pushed: 0, error: `unreachable: ${MEMBER}`,
  });

  // 2. an answered non-2xx whose body is not parseable JSON (`json: undefined` — a non-JSON answer
  // degrades the same way in lib/memory-sync.js's `_memberRequestRaw`).
  const badBody = makeFetch(new Map([[MEMBER, makeBrain(M1)]]), {
    faults: { '/api/sync/brain/v2/vector': { status: 500, json: undefined } },
  });
  const noJson = await syncMemberBrainOnce({ instanceId: M1, urls: [MEMBER] }, {
    fetchImpl: badBody.fetchImpl, memda: makeMemda(hub), env: {},
  });
  assert.deepEqual(noJson, {
    ok: false, member: M1, state: 'unreachable', pulled: 0, pushed: 0, error: 'member_unreachable',
  });
});
