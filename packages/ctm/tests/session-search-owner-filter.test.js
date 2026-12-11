'use strict';

//
// The search half of owner truth at the box: /api/sessions/search?owner=self must drop the hits
// whose catalog row names another instance, BEFORE the final slice to `limit`, and every result
// row must carry `ownerInstanceId` ('' when unknown) so the hub can tell whose row it holds.
//
// Driven through the real buildSessionSearchResponse with the module's own configure() seam: every
// corpus/fusion dependency is stubbed to the smallest thing that reaches the owner filter, so the
// test exercises the production function rather than a copy of its logic.

const assert = require('assert');
const test = require('node:test');

const sessionMessages = require('../lib/api/session-messages');

const SELF = 'ctm-hub-1';
const FOREIGN = 'ctm-box-a-1';

// Three hits, newest first, exactly as the fusion would rank them. `hit-foreign` ranks FIRST, so a
// filter applied after the slice would starve the answer — that is the ordering this file pins.
const HITS = [
  { sessionId: 'hit-foreign', title: 'foreign', _score: 3 },
  { sessionId: 'hit-owned', title: 'owned', _score: 2 },
  { sessionId: 'hit-unknown', title: 'unknown', _score: 1 },
];

// The catalog rows the search corpus is built from. `hit-owned` names this host, `hit-foreign` a
// box, and `hit-unknown` names NO owner at all (a legacy row) — it must never be dropped.
const CATALOG_ROWS = [
  { id: 'hit-foreign', execution_host_instance_id: FOREIGN },
  { id: 'hit-owned', execution_host_instance_id: SELF },
  { id: 'hit-unknown' },
];

let lastMergeLimit = null;

// The fusion stand-in: it does the one thing fuseSessionSearchSources does with opts.limit —
// `.slice(0, limit)` — so "filter before the slice" is observable from the outside.
function mergeSources(_fts, _vector, _msg, _events, _refs, _ids, _like, limit) {
  lastMergeLimit = limit;
  return HITS.slice(0, Number(limit) || HITS.length);
}

// Only the deps buildSessionSearchResponse touches on this corpus. getInstanceIdentity is the
// accessor the server's recent-catalog call site uses, injected here exactly as the seam does.
function deps(overrides = {}) {
  return {
    SessionSearchUtils: {
      normalizeSearchValue: (value) => String(value || '').trim().toLowerCase(),
      buildIdMatchResults: () => [],
    },
    CTM_SEARCH_SEMANTIC_MIN_LEXICAL_RESULTS: 3,
    _analysisFtsSearchRows: () => [],
    _buildSearchSessionMap: () => new Map(),
    _dedupeSearchRows: () => [],
    _emptySessionSearchResponse: (query, limit) => ({ results: [], total: 0, query, limit }),
    _groupMessageResults: () => [],
    _likeSearchMetadata: () => [],
    _loadSearchCorpusSessions: () => ({ allSessions: [], allSessionIds: new Set() }),
    _mergeSearchSources: mergeSources,
    _scoreTranscriptEventFtsRows: () => [],
    _searchSessionFtsCorpusOffThread: async () => ({
      analysisRows: [], analysisFtsRows: [], messageRows: [], eventRows: [], referenceRows: [],
      conversationRows: [], degraded: null, ftsLagRows: 0,
    }),
    _semanticSessionSearch: async () => {
      throw new Error('semantic search must not run for a non-descriptive plan');
    },
    _sessionCatalogForSearch: async () => ({
      rows: CATALOG_ROWS,
      map: Object.fromEntries(CATALOG_ROWS.map((row) => [row.id, row])),
    }),
    _sessionReferenceSearch: () => [],
    _sessionSearchPlan: () => ({ terms: ['parser'], descriptive: false, phrases: [] }),
    _skippedSessionSearchSemanticStatus: () => ({ attempted: false }),
    getInstanceIdentity: () => ({ lineage: new Set([SELF]) }),
    requestConversationImport: () => {},
    ...overrides,
  };
}

sessionMessages.configure(deps());

test('owner=self drops the foreign hit, keeps the owned and unknown ones, before the slice', async () => {
  const payload = await sessionMessages.buildSessionSearchResponse('parser', { limit: '2', owner: 'self' });
  assert.deepStrictEqual(payload.results.map((row) => row.sessionId), ['hit-owned', 'hit-unknown']);
  assert.strictEqual(payload.total, 2);
  assert.strictEqual(lastMergeLimit, Number.MAX_SAFE_INTEGER,
    'the fusion is asked for every candidate so the caller limit applies to the FILTERED set');
  // Every row carries owner truth; an unknown owner is '' — never undefined, never dropped.
  assert.deepStrictEqual(payload.results.map((row) => row.ownerInstanceId), [SELF, '']);
});

test('without owner the same hits come back, unchanged apart from the added key', async () => {
  const payload = await sessionMessages.buildSessionSearchResponse('parser', { limit: '2' });
  assert.deepStrictEqual(payload.results.map((row) => row.sessionId), ['hit-foreign', 'hit-owned'],
    "today's answer: the fusion limit is passed through untouched");
  assert.strictEqual(lastMergeLimit, 2);
  assert.deepStrictEqual(payload.results.map((row) => row.ownerInstanceId), [FOREIGN, SELF]);
  for (const [index, result] of payload.results.entries()) {
    const { ownerInstanceId, ...rest } = result;
    assert.deepStrictEqual(rest, HITS.slice(0, 2)[index], 'no other field moved');
  }

  const unbounded = await sessionMessages.buildSessionSearchResponse('parser', { limit: '50' });
  assert.deepStrictEqual(unbounded.results.map((row) => row.sessionId), HITS.map((row) => row.sessionId));
});

test('owner=self with no identity available fails open (unfiltered) and never fails the search', async () => {
  sessionMessages.configure(deps({ getInstanceIdentity: () => null }));
  try {
    const payload = await sessionMessages.buildSessionSearchResponse('parser', { limit: '50', owner: 'self' });
    assert.deepStrictEqual(payload.results.map((row) => row.sessionId), HITS.map((row) => row.sessionId),
      'without an identity the box cannot tell owned rows from copies, so nothing is hidden (the hub drops its own copies)');
  } finally {
    sessionMessages.configure(deps());
  }
});

test('catalogRowOwner prefers a projected ownerInstanceId and falls back to the raw columns', () => {
  assert.strictEqual(sessionMessages.catalogRowOwner({ ownerInstanceId: ' x ' }), 'x');
  assert.strictEqual(sessionMessages.catalogRowOwner({ ownerInstanceId: '', execution_host_instance_id: FOREIGN }), '');
  assert.strictEqual(sessionMessages.catalogRowOwner({ execution_host_instance_id: FOREIGN }), FOREIGN);
  assert.strictEqual(sessionMessages.catalogRowOwner({ current_owner_instance_id: FOREIGN }), FOREIGN);
  assert.strictEqual(sessionMessages.catalogRowOwner({}), '');
  assert.strictEqual(sessionMessages.catalogRowOwner(null), '');
});

test('applyOwnerFilterToSearchResults keeps an unknown owner and never mutates its input', () => {
  const rows = [{ sessionId: 'a' }, { sessionId: 'b' }];
  const filtered = sessionMessages.applyOwnerFilterToSearchResults(rows, {
    ownerLocalIds: new Set([SELF]),
    ownerFor: (row) => (row.sessionId === 'a' ? FOREIGN : ''),
  });
  assert.deepStrictEqual(filtered, [{ sessionId: 'b', ownerInstanceId: '' }]);
  assert.deepStrictEqual(rows, [{ sessionId: 'a' }, { sessionId: 'b' }]);
});
