'use strict';

// Pure adapter logic for
// GET /api/sessions/standup/search. This module intentionally has ZERO dependency on
// server.js/db.js — the server route (apiStandupSearch, near apiSessionStandup) is a thin
// wrapper that supplies the real buildSessionSearchResponse (as `searchFn`) and the live
// standup snapshot; everything else (partitioning active-vs-history, operator/phrase
// post-filtering, the degraded/flag-off contracts) lives here so it's testable without
// booting the server or touching a DB (see tests/standup-search-adapter.test.js).
//
// "Engine untouched" note: buildSessionSearchResponse itself is not modified by this module.
// True FTS5 phrase-adjacency queries and per-token prefix widening would require changes to
// the shared fuzzy-expansion tokenizer (fuzzy-utils.expandQueryFuzzy), which ANDs single-word
// tokens rather than matching phrase adjacency and has no per-token prefix option. Rather than
// touch that shared, sidebar-critical code path, phrases are enforced here as an exact
// substring post-filter over whatever text the engine result already carries, and last-token
// prefix widening (`prefixTerm`) is parsed but deliberately NOT wired into the engine call
// — a fallback clause ("drop to exact-token if p95 regresses"). This is
// a deliberate scope reduction.

const SessionSearchGrammar = require('./session-search-grammar');

function isStandupDeepSearchEnabled(env) {
  const source = env || process.env;
  return source?.CTM_OVERVIEW_DEEP_SEARCH !== '0';
}

function _addId(ids, value) {
  const clean = String(value == null ? '' : value).trim();
  if (clean && !ids.includes(clean)) ids.push(clean);
}

// Every id/alias a standup CARD can be found under: ctm session id, agentSessionId (the
// classifier only keeps one today), plus a defensive check for a plural agentSessionIds array
// in case a future card shape adds one — keeps this forward-compatible at zero cost.
function cardIdentityIds(card) {
  const ids = [];
  _addId(ids, card?.id);
  _addId(ids, card?.sessionId);
  _addId(ids, card?.agentSessionId);
  if (Array.isArray(card?.agentSessionIds)) {
    for (const id of card.agentSessionIds) _addId(ids, id);
  }
  return ids;
}

// Every id/alias a buildSessionSearchResponse() result row can carry (see the ftsScored /
// idScored / likeScored shapes in server.js ~27041-27674): sessionId, provisionalId (the raw
// CTM tab id when it differs from the canonical id), agentSessionId, and agentSessionIds.
function resultIdentityIds(result) {
  const ids = [];
  _addId(ids, result?.sessionId);
  _addId(ids, result?.id);
  _addId(ids, result?.provisionalId);
  _addId(ids, result?.agentSessionId);
  if (Array.isArray(result?.agentSessionIds)) {
    for (const id of result.agentSessionIds) _addId(ids, id);
  }
  return ids;
}

// Flattens the standup snapshot's cards into an id -> card lookup covering every alias, so a
// search result matching ANY of a card's ids/agentSessionIds resolves to that same card
// ("match by sessionId AND agentSessionIds so aliases resolve").
function buildSnapshotIdentityIndex(snapshot) {
  const index = new Map();
  const cards = Array.isArray(snapshot?.sessions)
    ? snapshot.sessions
    : (Array.isArray(snapshot?.lanes) ? snapshot.lanes.flatMap((lane) => lane?.sessions || []) : []);
  for (const card of cards) {
    for (const id of cardIdentityIds(card)) {
      if (!index.has(id)) index.set(id, card);
    }
  }
  return index;
}

// Splits engine results into { activeMatches, historyResults } against a snapshot identity
// index, preserving the engine's RRF-ranked order in both output arrays (callers must not
// re-sort — order IS the relevance ranking).
function partitionSearchResults(results, snapshotIndex) {
  const activeMatches = [];
  const historyResults = [];
  const index = snapshotIndex instanceof Map ? snapshotIndex : new Map();
  for (const result of results || []) {
    let card = null;
    for (const id of resultIdentityIds(result)) {
      if (index.has(id)) { card = index.get(id); break; }
    }
    if (card) activeMatches.push({ card, result });
    else historyResults.push(result);
  }
  return { activeMatches, historyResults };
}

function _matchField(result) {
  return String(result?._matchField || result?.matchField || '');
}
function _matchSnippet(result) {
  return String(result?._matchSnippet || result?.matchSnippet || '');
}

function standupCardFilterFields(card) {
  const terminalLive = card?.terminalLive === true || card?.terminal_live === true;
  const restoreDeferred = card?.restoreDeferred === true || card?.restore_deferred === true;
  return {
    provider: String(card?.provider || card?.modelProvider || '').toLowerCase(),
    branch: String(card?.branch || '').toLowerCase(),
    project: String(card?.project || card?.cwd || '').toLowerCase(),
    lane: String(card?.lane || '').toLowerCase(),
    status: String(card?.status || '').toLowerCase(),
    is: terminalLive ? 'live' : (restoreDeferred ? 'deferred' : 'live'),
  };
}

// History results never belong to a lane and are, by definition, not in the live snapshot —
// lane:/status: filters therefore exclude every history row (those operators only make sense
// against a card that HAS a lane/status), and is: only ever matches 'closed' for this side.
function historyResultFilterFields(result) {
  return {
    provider: String(result?.agent || result?.provider || '').toLowerCase(),
    branch: String(result?.gitBranch || result?.branch || '').toLowerCase(),
    project: String(result?.project || result?.cwd || '').toLowerCase(),
    lane: '',
    status: '',
    is: 'closed',
  };
}

function matchesOperatorFilters(fields, filters) {
  if (!filters) return true;
  if (filters.provider && fields.provider !== filters.provider) return false;
  if (filters.branch && fields.branch !== filters.branch) return false;
  if (filters.project && !fields.project.includes(filters.project)) return false;
  if (filters.lane && fields.lane !== filters.lane) return false;
  if (filters.status && fields.status !== filters.status) return false;
  if (filters.is && fields.is !== filters.is) return false;
  return true;
}

function _cardPhraseText(card) {
  return [
    card?.title, card?.searchText, card?.goal, card?.intent,
    card?.progressSummary, card?.progress, card?.recommendation,
    ...(Array.isArray(card?.evidence) ? card.evidence : []),
  ].filter(Boolean).join(' ').toLowerCase();
}

function _resultPhraseText(result) {
  return [
    result?.title, result?.aiTitle, result?.displayTitle, result?.analysisTitle,
    result?.firstMessage, result?.project, _matchSnippet(result),
  ].filter(Boolean).join(' ').toLowerCase();
}

// Best-effort exact-substring phrase filter (see the module header note on why this isn't a
// true FTS5 phrase MATCH). History rows only carry a short snippet around the engine's match,
// not the full turn text, so a phrase that's present in the turn but outside the snippet
// window can still be filtered out here — an accepted limitation, not a silent-zero: the
// engine already found the session via its lexical/message sources before we ever see it.
function matchesPhraseFilters(text, phrases) {
  if (!phrases || !phrases.length) return true;
  const haystack = String(text || '').toLowerCase();
  return phrases.every((phrase) => haystack.includes(String(phrase || '').toLowerCase()));
}

function applyStandupSearchFilters({ activeMatches, historyResults }, parsed) {
  const filters = parsed?.filters || {};
  const phrases = parsed?.phrases || [];
  const hasFilters = Object.keys(filters).length > 0;
  const hasPhrases = phrases.length > 0;
  const filteredActive = (!hasFilters && !hasPhrases) ? activeMatches.slice() : activeMatches.filter(({ card }) => (
    matchesOperatorFilters(standupCardFilterFields(card), filters)
    && matchesPhraseFilters(_cardPhraseText(card), phrases)
  ));
  const filteredHistory = (!hasFilters && !hasPhrases) ? historyResults.slice() : historyResults.filter((result) => (
    matchesOperatorFilters(historyResultFilterFields(result), filters)
    && matchesPhraseFilters(_resultPhraseText(result), phrases)
  ));
  return { activeMatches: filteredActive, historyResults: filteredHistory };
}

function shapeActiveResult({ card, result }, rank) {
  return {
    id: card?.id || result?.sessionId || '',
    sessionId: card?.id || result?.sessionId || '',
    rank: rank || 0,
    matchField: _matchField(result),
    matchSnippet: _matchSnippet(result),
    score: Number(result?._score) || 0,
  };
}

// Shaped to be a drop-in for the SAME sidebar review/resume code the client already
// reuses (openSessionReview -> reviewSession -> renderReviewInfo/renderReviewActions —
// public/index.html ~60261/60836/60856). That existing code reads several fields
// (`projectEntry`, `firstMessage`, `fileSize`, ...) straight off the row with no null-guard on
// some of them (escAttr(s.projectEntry) throws on undefined) when they are unset. Carry every
// field that code touches, not just the ones this route's own rendering needs, so "reuse the
// sidebar's wiring" doesn't crash on a field this route didn't think it needed.
function shapeHistoryResult(result, rank) {
  const shaped = {
    id: result?.sessionId || result?.id || '',
    sessionId: result?.sessionId || result?.id || '',
    provisionalId: result?.provisionalId || undefined,
    agentSessionId: result?.agentSessionId || undefined,
    agentSessionIds: Array.isArray(result?.agentSessionIds) ? result.agentSessionIds : [],
    rank: rank || 0,
    title: result?.title || '',
    aiTitle: result?.aiTitle || result?.title || '',
    displayTitle: result?.displayTitle || result?.aiTitle || result?.title || '',
    firstMessage: result?.firstMessage || '',
    project: result?.project || '',
    projectEntry: result?.projectEntry || '',
    cwd: result?.cwd || result?.project || '',
    gitBranch: result?.gitBranch || '',
    agent: result?.agent || '',
    fileSize: Number(result?.fileSize) || 0,
    userMsgCount: Number(result?.userMsgCount) || 0,
    modifiedAt: result?.modifiedAt || result?.timestamp || '',
    matchField: _matchField(result),
    matchSnippet: _matchSnippet(result),
    score: Number(result?._score) || 0,
  };
  // A FLEET search (lib/fleet-session-lists.js `searchFleet`) stamps every box-owned row
  // with its provenance, so the client can open the row on ITS machine (the history→review fold
  // reads `machine`). Carried through only when the engine row actually has it, so a non-fleet
  // response stays byte-identical to today's.
  if (result?.machine !== undefined) shaped.machine = result.machine;
  if (result?.machineName !== undefined) shaped.machineName = result.machineName;
  return shaped;
}

const EMPTY_RESPONSE_FIELDS = { active: [], history: [], sources: {}, ftsLagAlert: false, degraded: false };

// Orchestrates the full flow: parse -> engine call (injected as `searchFn` so this stays
// unit-testable without a DB) -> partition against the standup snapshot -> operator/phrase
// post-filter -> shape. `searchFn` errors (including the known intermittent request-zone 500)
// are caught here and turned into the degraded
// contract; this function never throws.
async function buildStandupSearchResponse({ query, snapshot, searchFn, limit = 60, includeSemantic = false } = {}) {
  const q = String(query == null ? '' : query);
  const parsed = SessionSearchGrammar.parseSearchQuery(q);
  const revision = String(snapshot?.revision || '');

  if (!parsed.core && Object.keys(parsed.filters).length === 0) {
    return { query: q, revision, ...EMPTY_RESPONSE_FIELDS };
  }
  if (typeof searchFn !== 'function') {
    return { query: q, revision, ...EMPTY_RESPONSE_FIELDS, degraded: true, error: 'search_unavailable' };
  }

  let engineResult;
  try {
    engineResult = await searchFn(parsed.core || q, { limit, includeSemantic });
  } catch (e) {
    return {
      query: q,
      revision,
      active: [],
      history: [],
      degraded: true,
      error: (e && e.message) ? e.message : String(e || 'search failed'),
    };
  }

  const results = Array.isArray(engineResult?.results) ? engineResult.results : [];
  const snapshotIndex = buildSnapshotIdentityIndex(snapshot);
  const partitioned = partitionSearchResults(results, snapshotIndex);
  const filtered = applyStandupSearchFilters(partitioned, parsed);

  const response = {
    query: q,
    revision,
    active: filtered.activeMatches.map((entry, i) => shapeActiveResult(entry, i)),
    history: filtered.historyResults.map((entry, i) => shapeHistoryResult(entry, i)),
    sources: engineResult?.sources || {},
    ftsLagAlert: !!engineResult?.ftsLagAlert,
    degraded: false,
  };
  // A FLEET engine result (lib/fleet-session-lists.js `searchFleet`) carries the
  // per-machine status map and its `partial` flag; pass them through unread so the client can name
  // a box that did not answer instead of showing it as "no matches". Omitted entirely —
  // never `undefined`-valued — when the engine result has no fleet fields.
  if (engineResult?.machines !== undefined) response.machines = engineResult.machines;
  if (engineResult?.partial !== undefined) response.partial = engineResult.partial;
  return response;
}

module.exports = {
  isStandupDeepSearchEnabled,
  cardIdentityIds,
  resultIdentityIds,
  buildSnapshotIdentityIndex,
  partitionSearchResults,
  standupCardFilterFields,
  historyResultFilterFields,
  matchesOperatorFilters,
  matchesPhraseFilters,
  applyStandupSearchFilters,
  shapeActiveResult,
  shapeHistoryResult,
  buildStandupSearchResponse,
};
