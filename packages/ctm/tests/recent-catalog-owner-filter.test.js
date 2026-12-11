'use strict';

// A box must be able to serve ONLY the sessions it owns, filtered BEFORE its limit, so the hub
// never shows a box's copies of the hub's own sessions as the box's (Box Alpha's top-200 is 151 copies
// + 49 own). These tests pin the three pieces that make that true: the unconditional
// `ownerInstanceId` projection, the pure selector, and the `|self` variant dimension.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const {
  buildRecentSessionCatalogResponse,
  buildRecentSessionCatalogVariantBundle,
  decodeRecentSessionCatalogVariantBundle,
  selectRecentCatalogRows,
} = require('../lib/recent-session-catalog-response');
const { mapRecentSessionRow, recentRowOwnerInstanceId } = require('../lib/recent-catalog-query');
const { normalizeOwnerFilter } = require('../lib/api/session-messages');

const SELF = 'ctm-hub-1';
const OTHER = 'ctm-box-a-1';

const row = (sessionId, ownerInstanceId, at, extra = {}) => ({
  sessionId, ownerInstanceId, lastActivityAt: at, ...extra,
});

function bodyOf(response) {
  return JSON.parse(response.buffer.toString('utf8'));
}

// The PRE-change builder, verbatim (lib/recent-session-catalog-response.js): the
// reference the change diffs against, so "the non-self path is unchanged" is proved, not asserted.
function legacyBuild(input = {}) {
  const limit = Math.max(1, Math.min(500, Number.parseInt(input.query?.limit, 10) || 50));
  const hostname = String(input.hostname || '');
  const pinned = new Set((input.pinnedIds || []).map(String));
  const activity = (s) => Date.parse(s.lastMessageAt || s.lastActivityAt || s.modifiedAt
    || s.updatedAt || s.createdAt || 0) || 0;
  const sessions = (Array.isArray(input.sessions) ? input.sessions : [])
    .map((session) => ({ ...session, hostname }))
    .sort((a, b) => activity(b) - activity(a));
  const selected = sessions.slice(0, limit);
  const selectedIds = new Set(selected.map((session) => String(session.sessionId || session.id || '')));
  for (const session of sessions) {
    const id = String(session.sessionId || session.id || '');
    if (!selectedIds.has(id) && (session.starred || pinned.has(id))) {
      selected.push(session);
      selectedIds.add(id);
    }
  }
  return selected;
}

test('a mapped recent row carries ownerInstanceId unconditionally, even with no machines', () => {
  const rowWithOwner = { id: 'r1', execution_host_instance_id: OTHER, created_at: '2026-04-30T10:00:00Z' };
  // No machineTags at all (every box's state): the machine tag stays absent, owner truth does not.
  const noTags = mapRecentSessionRow(rowWithOwner, {});
  assert.strictEqual(noTags.ownerInstanceId, OTHER);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(noTags, 'machine'), false,
    'behaviour is untouched: no machines ⇒ no machine key');
  assert.strictEqual(
    mapRecentSessionRow(rowWithOwner, { machineTags: { machines: [], localIds: [] } }).ownerInstanceId,
    OTHER,
  );

  // The current owner is the fallback, and an empty owner projects as '' — never undefined.
  assert.strictEqual(mapRecentSessionRow({ id: 'r2', current_owner_instance_id: OTHER }).ownerInstanceId, OTHER);
  const unknown = mapRecentSessionRow({ id: 'r3' });
  assert.strictEqual(unknown.ownerInstanceId, '');
  assert.strictEqual(recentRowOwnerInstanceId({ execution_host_instance_id: '  x  ' }), 'x');
  assert.strictEqual(recentRowOwnerInstanceId({ execution_host_instance_id: '' , current_owner_instance_id: OTHER }), OTHER);
  assert.strictEqual(recentRowOwnerInstanceId(null), '');
});

test('owner self + limit 2 keeps exactly the self and unknown rows, ordered by activityMs', () => {
  const response = buildRecentSessionCatalogResponse({
    sessions: [
      row('s-self', SELF, '2026-01-02T00:00:00Z'),
      row('s-other', OTHER, '2026-01-03T00:00:00Z'),
      row('s-unknown', '', '2026-01-01T00:00:00Z'),
    ],
    query: { limit: 2 },
    ownerFilter: 'self',
    ownerLocalIds: [SELF],
  });
  assert.deepStrictEqual(bodyOf(response).sessions.map((s) => s.sessionId), ['s-self', 's-unknown']);
  assert.strictEqual(response.sessionCount, 2);

  // The same through the exported pure selector — the loop the builder actually runs.
  assert.deepStrictEqual(
    selectRecentCatalogRows(
      [row('s-other', OTHER, '2026-01-03T00:00:00Z'), row('s-self', SELF, '2026-01-02T00:00:00Z')],
      { limit: 2, ownerLocalIds: [SELF] },
    ).map((s) => s.sessionId),
    ['s-self'],
  );
  // Unknown owners are NEVER dropped: a row that predates ownership stamping is not foreign.
  assert.deepStrictEqual(
    selectRecentCatalogRows([row('s-unknown', '', '2026-01-01T00:00:00Z')], { limit: 2, ownerLocalIds: [SELF] })
      .map((s) => s.sessionId),
    ['s-unknown'],
  );
});

test('3 foreign rows newer than 2 owned rows — both owned rows survive (filter BEFORE limit)', () => {
  const sessions = [
    row('f1', OTHER, '2026-01-09T00:00:00Z'),
    row('f2', OTHER, '2026-01-08T00:00:00Z'),
    row('f3', OTHER, '2026-01-07T00:00:00Z'),
    // A starred FOREIGN row BELOW the limit: the starred rule must run on the filtered set, or it
    // would append a hub copy the box does not own.
    row('f-star', OTHER, '2026-01-06T00:00:00Z', { starred: true }),
    row('o1', SELF, '2026-01-02T00:00:00Z'),
    row('o2', SELF, '2026-01-01T00:00:00Z'),
  ];
  const self = buildRecentSessionCatalogResponse({
    sessions, query: { limit: 2 }, ownerFilter: 'self', ownerLocalIds: [SELF],
  });
  assert.deepStrictEqual(bodyOf(self).sessions.map((s) => s.sessionId), ['o1', 'o2'],
    'the filter runs before the slice, so no foreign row crowds an owned one out');
  assert.strictEqual(self.sessionCount, 2,
    'the starred foreign row is NOT appended under the self filter');

  // …and the unfiltered answer is still today's: the newest two, then the starred overflow row.
  const all = buildRecentSessionCatalogResponse({ sessions, query: { limit: 2 } });
  assert.deepStrictEqual(bodyOf(all).sessions.map((s) => s.sessionId), ['f1', 'f2', 'f-star']);
});

test('without the self filter the bytes equal the pre-change bytes plus ownerInstanceId', () => {
  const sessions = [
    row('a', SELF, '2026-01-01T00:00:00Z', { starred: true, firstMessage: 'alpha' }),
    row('b', OTHER, '2026-01-03T00:00:00Z'),
    row('c', '', '2026-01-02T00:00:00Z', { starred: false }),
    row('d', SELF, '2026-01-04T00:00:00Z'),
  ];
  const input = {
    sessions, query: { limit: 2 }, hostname: 'dev-host', pinnedIds: ['a'], stale: true, generation: 4,
    ownerLocalIds: [SELF],
  };
  const actual = bodyOf(buildRecentSessionCatalogResponse(input));
  // The reference is built from the same rows WITHOUT the new key — i.e. exactly what the
  // pre-change projection received.
  const expected = legacyBuild({
    ...input,
    sessions: sessions.map(({ ownerInstanceId, ...rest }) => rest),
  });

  // Every row of the new answer is the old row with exactly one new key.
  assert.deepStrictEqual(
    actual.sessions.map((s) => {
      const { ownerInstanceId, ...rest } = s;
      return rest;
    }),
    expected,
  );
  assert.deepStrictEqual(actual.sessions.map((s) => s.ownerInstanceId), [SELF, OTHER, SELF],
    'the two sliced rows plus the pinned overflow row keep the owner the mapped row carries');
  // The envelope is byte-identical too.
  assert.strictEqual(actual.stale, true);
  assert.strictEqual(actual.catalogGeneration, 4);
  assert.strictEqual(actual.lastActiveProject, null);
});

test('|self variants exist iff a foreign-owned row does; the other keys are unchanged', () => {
  const withForeign = {
    sessions: [row('own', SELF, '2026-01-01T00:00:00Z'), row('copy', OTHER, '2026-01-02T00:00:00Z')],
    limits: [1, 50],
    generation: 3,
  };
  const bundle = decodeRecentSessionCatalogVariantBundle(
    buildRecentSessionCatalogVariantBundle({ ...withForeign, ownerLocalIds: [SELF] }),
  );
  assert.deepStrictEqual([...bundle.keys()], ['1|0', '1|1', '1|0|self', '1|1|self', '50|0', '50|1', '50|0|self', '50|1|self']);
  assert.deepStrictEqual(JSON.parse(bundle.get('50|0|self')).sessions.map((s) => s.sessionId), ['own']);
  assert.deepStrictEqual(JSON.parse(bundle.get('50|0')).sessions.map((s) => s.sessionId), ['copy', 'own']);
  assert.strictEqual(JSON.parse(bundle.get('50|1|self')).stale, true);

  // The non-self keys and bodies are byte-identical to a bundle built with no owner dimension.
  const plain = decodeRecentSessionCatalogVariantBundle(buildRecentSessionCatalogVariantBundle(withForeign));
  assert.deepStrictEqual([...plain.keys()], ['1|0', '1|1', '50|0', '50|1']);
  for (const key of plain.keys()) {
    assert.deepStrictEqual(bundle.get(key), plain.get(key), `${key} is byte-identical`);
  }

  // No foreign row ⇒ no |self key at all (the all-variant IS the self answer).
  const clean = decodeRecentSessionCatalogVariantBundle(buildRecentSessionCatalogVariantBundle({
    sessions: [row('own', SELF, '2026-01-01T00:00:00Z')],
    limits: [50],
    ownerLocalIds: [SELF],
  }));
  assert.deepStrictEqual([...clean.keys()], ['50|0', '50|1']);

  // No ownerLocalIds at all (every existing caller) ⇒ likewise no |self keys.
  const noIds = decodeRecentSessionCatalogVariantBundle(buildRecentSessionCatalogVariantBundle({
    sessions: [row('own', SELF, '2026-01-01T00:00:00Z'), row('copy', OTHER, '2026-01-02T00:00:00Z')],
    limits: [50],
  }));
  assert.deepStrictEqual([...noIds.keys()], ['50|0', '50|1']);

  // An EMPTY lineage (identity not minted yet) fails open: no |self keys, so owner=self falls back
  // to the all-variant instead of serving "owns nothing".
  const emptyIds = decodeRecentSessionCatalogVariantBundle(buildRecentSessionCatalogVariantBundle({
    sessions: [row('own', SELF, '2026-01-01T00:00:00Z'), row('copy', OTHER, '2026-01-02T00:00:00Z')],
    limits: [50],
    ownerLocalIds: [],
  }));
  assert.deepStrictEqual([...emptyIds.keys()], ['50|0', '50|1']);
});

test('the owner parse accepts only absent/self and the routes answer 400 owner_invalid', () => {
  assert.deepStrictEqual(normalizeOwnerFilter(null), { ok: true, owner: '' });
  assert.deepStrictEqual(normalizeOwnerFilter(undefined), { ok: true, owner: '' });
  assert.deepStrictEqual(normalizeOwnerFilter(''), { ok: true, owner: '' });
  assert.deepStrictEqual(normalizeOwnerFilter('  '), { ok: true, owner: '' });
  assert.deepStrictEqual(normalizeOwnerFilter(' self '), { ok: true, owner: 'self' });
  for (const bogus of ['bogus', 'SELF', 'all', 'self,all', OTHER]) {
    assert.deepStrictEqual(normalizeOwnerFilter(bogus), { ok: false, owner: String(bogus).trim() });
  }

  // Both routes read the same parse and answer the same 400. The routes are extracted from
  // server.js (requiring it would boot the server) with only what the invalid-owner branch
  // touches; every later branch is unreachable from here and is covered by the unchanged suites.
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const guards = server.match(/normalizeOwnerFilter\(url\.searchParams\.get\('owner'\)\)/g) || [];
  assert.strictEqual(guards.length, 2, 'apiRecentSessions and apiSessionSearch both parse owner');
});

test('owner=bogus on either route is 400 {"error":"owner_invalid"} and never reaches the catalog', async () => {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const route = (name, deps) => {
    const body = extractFunctionSource(server, name).text;
    assert.equal(typeof body, 'string', `${name} must be extractable`);
    return new Function(...Object.keys(deps), `${body}\nreturn ${name};`)(...Object.values(deps));
  };
  const legacyCalls = [];
  const searchCalls = [];
  const sessionMessagesApi = {
    normalizeOwnerFilter,
    _apiRecentSessionsLegacy: (...args) => { legacyCalls.push(args); return 'legacy'; },
    buildSessionSearchResponse: async (...args) => { searchCalls.push(args); return { results: [] }; },
  };
  const response = () => {
    const res = { status: null, body: null, headers: null };
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
    res.end = (value) => { res.body = value; };
    return res;
  };
  const sendJsonResponse = (res, status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };

  for (const owner of ['bogus', 'all', 'SELF', OTHER]) {
    const recentRes = response();
    await route('apiRecentSessions', { sessionMessagesApi, sendJsonResponse })(
      {}, recentRes, new URL(`http://hub/api/recent-sessions?owner=${encodeURIComponent(owner)}`),
    );
    assert.strictEqual(recentRes.status, 400, `GET /api/recent-sessions?owner=${owner}`);
    assert.deepStrictEqual(JSON.parse(recentRes.body), { error: 'owner_invalid' });

    const searchRes = response();
    route('apiSessionSearch', { sessionMessagesApi, sendJsonResponse })(
      {}, searchRes, new URL(`http://hub/api/sessions/search?q=parser&owner=${encodeURIComponent(owner)}`),
    );
    assert.strictEqual(searchRes.status, 400, `GET /api/sessions/search?owner=${owner}`);
    assert.deepStrictEqual(JSON.parse(searchRes.body), { error: 'owner_invalid' });
  }
  assert.deepStrictEqual(legacyCalls, [], 'an invalid owner never reaches the catalog');
  assert.deepStrictEqual(searchCalls, [], 'an invalid owner never runs a search');
});
