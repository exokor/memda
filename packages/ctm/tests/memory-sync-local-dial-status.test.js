'use strict';

// The hub's LOCAL Memda dial and the statuses it must refuse by name
// The sibling of tests/
// memory-sync-brain-dial-status.test.js, which split the member END out of tests/memory-sync.test.js
// under the 1500-line cap (lint/file-size.config.json); this file is the LOCAL end's own home.
//
// `_memdaRequest` is read at five sites in syncMemberBrainOnce (lib/memory-sync.js:346, :416, :430,
// :455, :808). Three of them (`local_apply`, `local_changes`, `local_member_vector`) already refuse a
// non-2xx by status; `:808` (prune tombstones) is best-effort and carries no state; the LOCAL VECTOR
// dial at :346 did not, so the local end's own refusal — a non-2xx whose body DOES parse (the auth
// layer answers 401/403/500 with JSON and, being the auth layer, no brand header) — fell through :348
// and was read AS a vector. The round then reported `seed_pending` (the clock-seed gate at :360), a
// transient state, instead of the refusal it is. The member dial's half of this same bug is the
// sibling file's subject.
//
// The DIAL under test is the real one; only the two ENDS it dials are stand-ins. tests/
// memory-sync.test.js drives the same dial against the sibling project's REAL v2 store over temp
// brains, but this file may not reach across projects: the path literal is a layout-literal-lint
// failure and the resolved form is a dynamic-require-lint failure whose only fix (a declaration in the
// ratchet file tests/dynamic-requires.json) is out of scope. So each end is modelled here as the wire
// surface this dial reads — `clockSeedDone`, `vector`, `entries`, `applied`, `more` — in the shape
// `lib/memda-json-request.js` resolves a reply to (`{ status, headers, body, json }`, `json` null for
// a non-JSON body) and the shapes the real routes (`/api/memda/sync/v2/*`, `/api/sync/brain/v2/*`)
// produce.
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
    // pull cursor (lib/memory-sync.js:422-423).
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
    // null = a build that sends none — the auth layer that answers a 401/403/500 sends none).
    const memberBrand = options.brands instanceof Map && options.brands.has(parsed.origin) ? options.brands.get(parsed.origin) : STORAGE_BRAND;
    const reply = (status, json) => ({ ok: status < 400, status, headers: new Headers(memberBrand ? { [STORAGE_BRAND_HEADER]: memberBrand } : {}), json: async () => json });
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

// The hub's LOCAL Memda face, in the shape lib/memda-json-request.js's requestJson resolves
// (`{ status, headers, body, json }`) — the shape lib/memory-sync.js's `_memdaRequest` reads.
//
// `options.faults`: pathname -> a reply the local Memda itself never produces. `{ status, json }` is
// that status/body as the wire would carry it (`json` null = a body that is not JSON), and
// `{ throws }` is a transport fault, which the real requestJson rejects on (`req.on('error')`) and
// `_memdaRequest` catches into `{ status: 0, json: null, error }`.
function makeMemda(brain, options = {}) {
  const calls = [];
  return {
    calls,
    async requestJson(pathname, opts = {}) {
      const parsed = new URL(pathname, 'http://127.0.0.1');
      const body = opts.body || null;
      calls.push({ path: parsed.pathname, method: opts.method || 'GET', body });
      const reply = (status, json) => ({ status, headers: {}, body: json == null ? '' : JSON.stringify(json), json: json == null ? null : json });
      const fault = options.faults && options.faults[parsed.pathname];
      if (fault) {
        if (fault.throws) throw new Error(fault.throws);
        return reply(fault.status, fault.json);
      }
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

test('the local vector dial refuses a brand-less non-2xx JSON reply by status, naming the status', async () => {
  for (const status of [401, 403, 500]) {
    const hub = makeBrain(HUB);
    const member = makeBrain(M1);

    // The refusal is the LOCAL Memda's auth layer: a non-2xx that carries a JSON body (and, being
    // the auth layer, no brand header — there is no brand judge on this dial at all).
    const memda = makeMemda(hub, { faults: { '/api/memda/sync/v2/vector': { status, json: { ok: false, error: 'unauthorized' } } } });
    const { fetchImpl, calls } = makeFetch(new Map([[MEMBER, member]]));
    const res = await syncMemberBrainOnce({ instanceId: M1, urls: [MEMBER] }, { fetchImpl, memda, env: {} });

    assert.equal(res.ok, false, `${status}: the dial is refused`);
    assert.equal(res.state, 'error', `${status}: refused by status, not a transient state`);
    assert.notEqual(res.state, 'seed_pending', `${status}: an auth refusal is not a pending clock seed`);
    assert.equal(res.error, `local_vector_http_${status}:unauthorized`);
    // The strong half: the local gate fires BEFORE the member dial, so the round makes no outbound
    // contact at all — which is exactly what a fall-through to the clock-seed gate would not do.
    assert.equal(calls.length, 0, `${status}: the member is never dialled`);
  }
});

test('the healthy local vector reply is unchanged (the feed still runs)', async () => {
  const hub = makeBrain(HUB);
  const member = makeBrain(M1, ['from-member']);

  const { fetchImpl } = makeFetch(new Map([[MEMBER, member]]));
  const res = await syncMemberBrainOnce({ instanceId: M1, urls: [MEMBER] }, { fetchImpl, memda: makeMemda(hub), env: {} });

  assert.equal(res.state, 'synced');
  assert.equal(res.pulled, 1);
  assert.deepEqual(hub.taken, ['from-member']);
});

test('a status-0 / unparseable-body local vector reply still reports today\'s unreachable, byte for byte', async () => {
  // 1. no answer at all: the transport rejects (ECONNREFUSED and friends), which `_memdaRequest`
  // catches into `{ status: 0, json: null, error }` — unreachable, carrying the transport's own text.
  const refused = makeMemda(makeBrain(HUB), { faults: { '/api/memda/sync/v2/vector': { throws: 'connect ECONNREFUSED 127.0.0.1:3457' } } });
  const noAnswer = await syncMemberBrainOnce({ instanceId: M1, urls: [MEMBER] }, { fetchImpl: makeFetch(new Map()).fetchImpl, memda: refused, env: {} });
  assert.deepEqual(noAnswer, {
    ok: false, member: M1, state: 'unreachable', pulled: 0, pushed: 0, error: 'connect ECONNREFUSED 127.0.0.1:3457',
  });

  // 2. an answered non-2xx whose body is not parseable JSON (`json: null` — lib/memda-json-request.js
  // leaves `json` null for a non-JSON body), and a bare status-0 reply with no error text: both keep
  // the literal `local_memda_unreachable`.
  for (const fault of [{ status: 401, json: null }, { status: 0, json: null }]) {
    const memda = makeMemda(makeBrain(HUB), { faults: { '/api/memda/sync/v2/vector': fault } });
    const res = await syncMemberBrainOnce({ instanceId: M1, urls: [MEMBER] }, { fetchImpl: makeFetch(new Map()).fetchImpl, memda, env: {} });
    assert.deepEqual(res, {
      ok: false, member: M1, state: 'unreachable', pulled: 0, pushed: 0, error: 'local_memda_unreachable',
    }, `status ${fault.status}: unreachable, byte for byte`);
  }
});
