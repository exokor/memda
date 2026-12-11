'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { expandQueryFuzzy } = require('../fuzzy-utils');

// buildSessionSearchResponse and its siblings moved to lib/api/session-messages.js. Read
// server.js plus that module (deps prefix stripped) so source-slices that straddle the move stay
// locatable. The module is appended after server.js, so a slice must end at a name that still
// follows the moved function in that combined text.
function readServerSource() {
  return require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved session-messages API */;
}

// Extract _searchSessionFtsCorpusOffThread (plus its sibling _classifySessionSearchFtsCorpusError and
// the module-scope FTS cache it shares) straight out of server.js and run it in a sandboxed
// vm context with a stubbed _runReadPoolOp -- the same source-slice + vm.Script seam
// tests/conversation-read-contract.test.js uses for apiSessionMessages, since server.js
// always boots a real listener on require() and has no test-only exports.
function loadSearchCorpusOffThread({ runReadPoolOp } = {}) {
  const source = readServerSource();
  const start = source.indexOf('function _classifySessionSearchFtsCorpusError(');
  const end = source.indexOf('function _conversationSearchSessionFromRow(', start);
  assert.ok(start > 0, '_classifySessionSearchFtsCorpusError should exist');
  assert.ok(end > start, '_searchSessionFtsCorpusOffThread block should be locatable');
  const block = source.slice(start, end);

  const sandbox = {
    require,
    process,
    console,
    Math,
    Date,
    JSON,
    Array,
    Number,
    String,
    Boolean,
    _runReadPoolOp: runReadPoolOp,
    dbModule: { getDbPath: () => '/tmp/fake.db' },
    SessionSearchUtils: { parseSessionIdentityQuery: () => ({}) },
    _sessionReferenceSqlTerms: () => [],
    exports: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(`${block}\nexports._searchSessionFtsCorpusOffThread = _searchSessionFtsCorpusOffThread;`, sandbox);
  const fn = sandbox.exports._searchSessionFtsCorpusOffThread;
  // The vm context is a separate V8 realm, so objects/arrays it produces have foreign
  // Array/Object prototypes -- assert.deepEqual's reference-equality check on intrinsics
  // then spuriously fails even when the structure matches. Round-trip through JSON to
  // rehydrate plain values in THIS realm before the caller asserts on them.
  return async (...args) => JSON.parse(JSON.stringify(await fn(...args)));
}

test('a rejected corpus op degrades to an empty, uncached result with the typed marker', async () => {
  const rejection = new Error('read-pool output exceeds declared byte bound: searchSessionFtsCorpus');
  rejection.code = 'CTM_READ_POOL_OUTPUT_TOO_LARGE';
  let calls = 0;
  const searchOffThread = loadSearchCorpusOffThread({
    runReadPoolOp: async () => { calls += 1; throw rejection; },
  });

  const value = await searchOffThread('needle', { terms: ['needle'], descriptive: false }, 50);
  assert.deepEqual(value.messageRows, []);
  assert.deepEqual(value.conversationRows, []);
  assert.equal(value.ftsLagRows, 0);
  assert.equal(value.degraded.ftsCorpus, 'output-too-large');
  assert.match(value.degraded.message, /exceeds declared byte bound/);

  // A failure must not be cached: an immediate second call re-invokes the read-pool op
  // instead of replaying the degraded result for the cache TTL.
  await searchOffThread('needle', { terms: ['needle'], descriptive: false }, 50);
  assert.equal(calls, 2, 'a rejected corpus op is never served from cache');
});

test('a successful corpus op carries an ok degraded marker', async () => {
  const searchOffThread = loadSearchCorpusOffThread({
    runReadPoolOp: async () => ({
      messageRows: [{ session_id: 'a' }],
      eventRows: [],
      analysisFtsRows: [],
      analysisRows: [],
      conversationRows: [],
      referenceRows: [],
      ftsLagRows: 0,
    }),
  });

  const value = await searchOffThread('found', { terms: ['found'], descriptive: false }, 50);
  assert.equal(value.degraded.ftsCorpus, 'ok');
  assert.equal(value.degraded.message, null);
  assert.equal(value.messageRows.length, 1);
});

test('buildSessionSearchResponse threads ftsCorpus.degraded into the response, and the empty response defaults to ok', () => {
  const src = readServerSource();
  const start = src.indexOf('async function buildSessionSearchResponse');
  // Bound the block at the next function that still follows buildSessionSearchResponse
  // in the combined source (apiGenerateTitles, moved alongside it) instead of apiSessionSearch.
  const end = src.indexOf('function apiGenerateTitles', start);
  assert.ok(start > 0, 'buildSessionSearchResponse should exist');
  assert.ok(end > start, 'session search block should be locatable');
  const block = src.slice(start, end);

  assert.match(block, /degraded:\s*ftsCorpus\.degraded\s*\|\|\s*\{\s*ftsCorpus:\s*'ok',\s*message:\s*null\s*\}/);
  assert.match(src, /function _emptySessionSearchResponse[\s\S]{0,400}degraded:\s*\{\s*ftsCorpus:\s*'ok',\s*message:\s*null\s*\}/);
  assert.match(src, /function _classifySessionSearchFtsCorpusError/);
  assert.match(src, /CTM_READ_POOL_OUTPUT_TOO_LARGE/);
  // sources.messageFts is msgResults.length, and msgResults is built by de-duping
  // ftsCorpus.messageRows -- an off-thread rejection returns messageRows: [], so
  // sources.messageFts is 0 by construction whenever degraded.ftsCorpus !== 'ok'.
  assert.match(block, /const msgResults = _dedupeSearchRows\(ftsCorpus\.messageRows, 'session_id'\)/);
  assert.match(block, /messageFts:\s*msgResults\.length/);
});

test('fuzzy FTS expansion supports OR joins for descriptive search', () => {
  const expanded = expandQueryFuzzy('rendering broke switching tabs', { joiner: 'OR' });
  assert.match(expanded.ftsQuery, /\bOR\b/);
  assert.match(expanded.ftsQuery, /"rendering"/);
  assert.match(expanded.ftsQuery, /"switching"/);
});

test('fuzzy FTS expansion uses explicit AND between grouped terms', () => {
  const expanded = expandQueryFuzzy('session rendering tabs');
  assert.match(expanded.ftsQuery, /\)\s+AND\s+\(/);
  assert.doesNotMatch(expanded.ftsQuery, /\)\s+\(/);
});

test('legacy AI search route delegates to unified search instead of spawning provider CLI', () => {
  const src = readServerSource();
  const start = src.indexOf('function apiAiSearch');
  const end = src.indexOf('// --- Migrate analysis cache', start);
  assert.ok(start > 0, 'apiAiSearch should exist as compatibility route');
  assert.ok(end > start, 'apiAiSearch block should be locatable');
  const block = src.slice(start, end);
  assert.match(block, /buildSessionSearchResponse/);
  assert.doesNotMatch(block, /spawnSync\(['"]claude['"]/);
  assert.doesNotMatch(block, /You are searching through Claude Code session history/);
});

test('semantic search is gated to avoid piling up slow embedding work', () => {
  const src = readServerSource();
  assert.match(src, /_skippedSessionSearchSemanticStatus/);
  assert.match(src, /_ctmSemanticSearchInFlight/);
  assert.match(src, /CTM_SEARCH_SEMANTIC_MIN_LEXICAL_RESULTS/);
  assert.match(src, /cheapCandidateCount >= CTM_SEARCH_SEMANTIC_MIN_LEXICAL_RESULTS/);
  assert.match(src, /semantic search cooling down after timeout/);
  assert.match(src, /options\.includeSemantic === false \|\| !plan\.descriptive/);
});

test('/api/sessions/search uses durable DB corpus and does not scan JSONL logs', () => {
  const src = readServerSource();
  const start = src.indexOf('async function buildSessionSearchResponse');
  // Bound the block at the next function that still follows buildSessionSearchResponse
  // in the combined source (apiGenerateTitles, moved alongside it) instead of apiSessionSearch.
  const end = src.indexOf('function apiGenerateTitles', start);
  assert.ok(start > 0, 'buildSessionSearchResponse should exist');
  assert.ok(end > start, 'session search block should be locatable');
  const block = src.slice(start, end);

  assert.match(block, /requestConversationImport\('session-search'\)/);
  assert.match(block, /_sessionCatalogForSearch/);
  assert.doesNotMatch(block, /dbModule\.getAllSessionsData/);
  assert.match(block, /_loadSearchCorpusSessions/);
  assert.match(block, /_searchSessionFtsCorpusOffThread/);
  assert.match(block, /_scoreTranscriptEventFtsRows/);
  assert.doesNotMatch(block, /dbModule\.ftsSearchMessages|ftsSearchTranscriptEvents|dbModule\.getDb\(\)/);
  assert.match(src, /_sessionSearchFtsInFlight/);
  assert.match(src, /_SESSION_SEARCH_FTS_CACHE_TTL_MS/);
  assert.doesNotMatch(block, /getAllSessionFiles\s*\(/);
  assert.doesNotMatch(block, /parseSessionFile\s*\(/);
  assert.doesNotMatch(block, /searchCodexRolloutMessages/);
  assert.doesNotMatch(block, /CTM_SEARCH_CODEX_ROLLOUT_FILE_FALLBACK/);
});

test('/api/sessions/search enriches analysis title hits by ctm_session_id', () => {
  const src = readServerSource();
  const start = src.indexOf('async function buildSessionSearchResponse');
  // Bound the block at the next function that still follows buildSessionSearchResponse
  // in the combined source (apiGenerateTitles, moved alongside it) instead of apiSessionSearch.
  const end = src.indexOf('function apiGenerateTitles', start);
  assert.ok(start > 0, 'buildSessionSearchResponse should exist');
  assert.ok(end > start, 'session search block should be locatable');
  const block = src.slice(start, end);

  assert.match(block, /const rowId = a\.ctm_session_id \|\| a\.session_id/);
  assert.match(block, /analysisMap\.set\(rowId, a\)/);
  assert.doesNotMatch(block, /analysisMap\.set\(a\.session_id, a\)/);
  assert.match(block, /source:\s*['"]analysisFts['"]/);
});

test('/api/sessions/search canonicalizes Codex child transcripts to the owner session', () => {
  const src = readServerSource();
  const start = src.indexOf('function buildSessionRowLookup');
  const end = src.indexOf('function _buildSearchSessionMap', start);
  assert.ok(start > 0, 'buildSessionRowLookup should exist');
  assert.ok(end > start, 'buildSessionRowLookup block should be locatable');
  const block = src.slice(start, end);

  assert.match(block, /providerChildMappings/);
  assert.match(block, /sessionsMap\[childAgentSessionId\] = ownerRow/);
  assert.doesNotMatch(block, /dbModule\.|listProviderChildAgentOwnerMappings/);
});

test('/api/sessions/search keeps analysis titles out of canonical identity fields', () => {
  const src = readServerSource();
  const helperStart = src.indexOf('function _searchResultTitleFields');
  const helperEnd = src.indexOf('function _sessionSearchSemanticStatus', helperStart);
  assert.ok(helperStart > 0, '_searchResultTitleFields should exist');
  assert.ok(helperEnd > helperStart, '_searchResultTitleFields block should be locatable');
  const helper = src.slice(helperStart, helperEnd);

  // The ONE title-view resolver names the hit; `title`/`displayTitle` may fall back to the
  // analysis title, but `aiTitle` is the resolver text only — an analysis title is never canonical.
  assert.match(helper, /const shown = text \|\| analysisTitle;/);
  assert.match(helper, /aiTitle: text,/);
  assert.match(helper, /analysisTitle,/);
  assert.doesNotMatch(src, /title:\s*rawUserTitle \|\| analysisTitle \|\| rawTitle/);
  assert.doesNotMatch(src, /aiTitle:\s*rawUserTitle \|\| analysisTitle/);
  assert.doesNotMatch(src, /title:\s*stripTags\(a\.title \|\| raw\?\.title/);
  assert.doesNotMatch(src, /displayTitle:\s*vUserTitle \|\| stripTags\(a\.title/);
});
