'use strict';

const SearchRanking = require('../session-search-ranking');
const SessionSearchUtils = require('../public/js/session-search-utils');

const FUSION_RANKING_CONSTANTS = Object.freeze({
  RRF_K: 60, // Standard reciprocal-rank damping constant shared by all sources.
  LEGACY_EXACT_TITLE_BOOST: 0.12, // Rollback-only exact-title boost.
  LEGACY_TITLE_BASE: 0.075, // Rollback-only title-field boost floor.
  LEGACY_TITLE_SCORE_CAP: 20, // Rollback-only cap shared by LIKE field score terms.
  LEGACY_TITLE_SCORE_DIVISOR: 1000, // Rollback-only title LIKE score scale.
  LEGACY_FIRST_MESSAGE_BASE: 0.045, // Rollback-only first-message boost floor.
  LEGACY_FIRST_MESSAGE_SCORE_DIVISOR: 2000, // Rollback-only first-message score scale.
  LEGACY_PATH_BASE: 0.03, // Rollback-only project/path boost floor.
  LEGACY_PATH_SCORE_DIVISOR: 3000, // Rollback-only project/path score scale.
  LEGACY_GENERIC_SCORE_THRESHOLD: 10, // Rollback-only generic metadata threshold.
  LEGACY_GENERIC_BOOST: 0.025, // Rollback-only generic metadata boost.
  LEGACY_REFERENCE_BOOST: 0.09, // Rollback-only session-reference boost.
  LEGACY_ID_SCORE_DIVISOR: 1000, // Rollback-only direct-id score scale.
});
const DEFAULT_RRF_K = FUSION_RANKING_CONSTANTS.RRF_K;

function mergeSearchResultItem(existing, incoming) {
  // Attribution and ranking share this merge. The strongest field survives for
  // display/tiering while metadata and message evidence remain available.
  if (!existing) return incoming;
  if (!incoming) return existing;
  const keepExistingMatch = SearchRanking.searchMatchFieldPriority(existing)
    >= SearchRanking.searchMatchFieldPriority(incoming);
  const merged = { ...existing, ...incoming };
  if (existing.source && !incoming.source) merged.source = existing.source;
  if (keepExistingMatch) {
    merged._matchField = existing._matchField;
    merged._matchSnippet = existing._matchSnippet;
    if (existing._isExactTitle) merged._isExactTitle = true;
    if (existing._titleMatchClass) merged._titleMatchClass = existing._titleMatchClass;
  }
  // Only the winning side's grade/relevance fields survive on the merged
  // item; the loser's must never leak in (a REFERENCE/PATH/SEMANTIC/OTHER
  // hit that beats a TITLE hit must not inherit its relevance or grade, and
  // vice versa). The plain object spread above is not enough for this on
  // its own: when the loser simply lacks these keys, spread leaves the
  // winner's own values sitting untouched in `merged` — so both branches
  // set these fields explicitly, including to `undefined` when the winner
  // doesn't carry them.
  const winner = keepExistingMatch ? existing : incoming;
  // Exception: when BOTH sides are title-attributed (e.g. an ungraded
  // analysisFts title hit merging with a graded LIKE title hit — both tier
  // at TITLE/TITLE_WORD/TITLE_EXACT and can tie on searchMatchFieldPriority),
  // the more informative grade must survive regardless of which side
  // "won" the field-priority tiebreak above; an absent grade ranks 0. Ties
  // keep the winner's own fields, matching every other case below.
  const bothTitleAttributed = existing._matchField === 'title' && incoming._matchField === 'title';
  let gradeSource = winner;
  if (bothTitleAttributed) {
    const existingRank = SessionSearchUtils.TITLE_GRADE_RANK[existing._titleGrade] || 0;
    const incomingRank = SessionSearchUtils.TITLE_GRADE_RANK[incoming._titleGrade] || 0;
    if (incomingRank !== existingRank) {
      gradeSource = incomingRank > existingRank ? incoming : existing;
    }
  }
  merged._titleGrade = gradeSource._titleGrade;
  merged._titleCoverage = gradeSource._titleCoverage;
  merged._titlePosition = gradeSource._titlePosition;
  merged._relevance = gradeSource._relevance;
  if (existing._messageSnippet && !incoming._messageSnippet) {
    merged._messageSnippet = existing._messageSnippet;
  }
  if (existing._matchField === 'message' && incoming._matchField && incoming._matchField !== 'message') {
    merged._messageSnippet = existing._messageSnippet || incoming._messageSnippet;
  }
  return merged;
}

function legacyLikeSearchBoost(hit) {
  const score = Number(hit?._likeScore || 0);
  const field = String(hit?._matchField || '');
  if (hit?._isExactTitle) return FUSION_RANKING_CONSTANTS.LEGACY_EXACT_TITLE_BOOST;
  if (field === 'title') {
    return FUSION_RANKING_CONSTANTS.LEGACY_TITLE_BASE
      + Math.min(score, FUSION_RANKING_CONSTANTS.LEGACY_TITLE_SCORE_CAP)
        / FUSION_RANKING_CONSTANTS.LEGACY_TITLE_SCORE_DIVISOR;
  }
  if (field === 'firstMessage') {
    return FUSION_RANKING_CONSTANTS.LEGACY_FIRST_MESSAGE_BASE
      + Math.min(score, FUSION_RANKING_CONSTANTS.LEGACY_TITLE_SCORE_CAP)
        / FUSION_RANKING_CONSTANTS.LEGACY_FIRST_MESSAGE_SCORE_DIVISOR;
  }
  if (field === 'project') {
    return FUSION_RANKING_CONSTANTS.LEGACY_PATH_BASE
      + Math.min(score, FUSION_RANKING_CONSTANTS.LEGACY_TITLE_SCORE_CAP)
        / FUSION_RANKING_CONSTANTS.LEGACY_PATH_SCORE_DIVISOR;
  }
  if (score >= FUSION_RANKING_CONSTANTS.LEGACY_GENERIC_SCORE_THRESHOLD) {
    return FUSION_RANKING_CONSTANTS.LEGACY_GENERIC_BOOST;
  }
  return 0;
}

function legacySourceBoost(name, item, plan) {
  if (name === 'message') {
    return SearchRanking.messageSearchBoost(item?._messageSnippet || item, plan || {});
  }
  if (name === 'reference') return FUSION_RANKING_CONSTANTS.LEGACY_REFERENCE_BOOST;
  if (name === 'id') {
    return (Number(item?._score) || 0) / FUSION_RANKING_CONSTANTS.LEGACY_ID_SCORE_DIVISOR;
  }
  if (name === 'like') return legacyLikeSearchBoost(item);
  return 0;
}

function sourceItemsForMode(source, tiered) {
  const items = Array.isArray(source?.items) ? [...source.items] : [];
  const stableId = item => String(item?.sessionId || item?.id || '');
  const updatedAtMs = item => {
    const parsed = Date.parse(String(item?.modifiedAt || item?.timestamp || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  if (source?.name === 'like' && tiered) {
    // Tiered: relevance (title grade score) is the primary pre-sort key,
    // since it now feeds each item's RRF rank contribution.
    items.sort((a, b) =>
      (Number(b?._relevance) || 0) - (Number(a?._relevance) || 0)
      || (Number(b?._likeScore) || 0) - (Number(a?._likeScore) || 0)
      || updatedAtMs(b) - updatedAtMs(a)
      || (stableId(a) < stableId(b) ? -1 : stableId(a) > stableId(b) ? 1 : 0)
    );
  } else if (source?.name === 'like') {
    // Legacy (tiered:false): the earlier ordering, byte-identical. _relevance
    // must never affect rollback ordering.
    items.sort((a, b) =>
      (Number(b?._likeScore) || 0) - (Number(a?._likeScore) || 0)
      || (stableId(a) < stableId(b) ? -1 : stableId(a) > stableId(b) ? 1 : 0)
    );
  } else if (tiered && source?.name === 'id') {
    items.sort((a, b) =>
      (Number(b?._score) || 0) - (Number(a?._score) || 0)
      || updatedAtMs(b) - updatedAtMs(a)
      || (stableId(a) < stableId(b) ? -1 : stableId(a) > stableId(b) ? 1 : 0)
    );
  } else if (tiered && source?.name === 'message') {
    items.sort((a, b) =>
      SearchRanking.messageSortKey(b?._messageSnippet || b, source.plan || {})
        - SearchRanking.messageSortKey(a?._messageSnippet || a, source.plan || {})
      || (stableId(a) < stableId(b) ? -1 : stableId(a) > stableId(b) ? 1 : 0)
    );
  }
  return items;
}

function mergeLegacyItem(items, source, item) {
  const id = item?.sessionId || item?.id;
  if (!id) return;
  const existing = items.get(id);

  if (source.name === 'analysisFts' || source.name === 'id') {
    items.set(id, item);
    return;
  }
  if (source.name === 'vector') {
    if (!existing) items.set(id, item);
    return;
  }
  if (source.name === 'message') {
    if (!existing) {
      const synthesized = typeof source.synthesize === 'function' ? source.synthesize(id) : null;
      if (synthesized) items.set(id, mergeSearchResultItem(synthesized, item));
    } else if (item?._messageStrong || item?._messageSnippet?._messageStrong) {
      items.set(id, mergeSearchResultItem(existing, item));
    }
    return;
  }
  items.set(id, mergeSearchResultItem(existing, item));
}

function mergeTieredItem(items, source, item) {
  const id = item?.sessionId || item?.id;
  if (!id) return;
  let incoming = item;
  if (!items.has(id) && source.name === 'message' && typeof source.synthesize === 'function') {
    const synthesized = source.synthesize(id);
    if (!synthesized) return;
    incoming = mergeSearchResultItem(synthesized, item);
  }
  items.set(id, mergeSearchResultItem(items.get(id), incoming));
}

function groupMessageResults(rows, { canonicalize, plan } = {}) {
  const bySession = new Map();
  let rank = 0;
  for (const row of rows || []) {
    const sourceId = row?.session_id;
    const sessionId = typeof canonicalize === 'function' ? canonicalize(sourceId) : sourceId;
    if (!sessionId || bySession.has(sessionId)) continue;
    const displaySnippet = String(row?.h_content || '').slice(0, 300);
    const match = {
      role: row?.role,
      rank,
      snippet: displaySnippet.slice(0, 180),
      sourceSessionId: sourceId,
      termHits: Number.isFinite(Number(row?.term_hits))
        ? Number(row.term_hits)
        : SearchRanking.countSearchTermHits(row?.content || row?.h_content || '', plan?.terms || []),
    };
    match._messageStrong = SearchRanking.isStrongMessageMatch(match, plan || {});
    bySession.set(sessionId, match);
    rank++;
  }
  return bySession;
}

function likeSearchFieldTier(hit) {
  return SessionSearchUtils.sessionSearchTier(hit);
}

function collectSearchRankingConstants() {
  return {
    fusion: FUSION_RANKING_CONSTANTS,
    idMatch: SessionSearchUtils.ID_MATCH_SCORES,
    likeFieldWeights: SessionSearchUtils.SEARCH_LIKE_FIELD_WEIGHTS,
    message: SearchRanking.MESSAGE_RANKING_CONSTANTS,
    recent: SessionSearchUtils.RECENT_RANK_CONSTANTS,
    tiers: SessionSearchUtils.SEARCH_TIER,
    titleGrade: {
      base: SessionSearchUtils.TITLE_GRADE_BASE,
      rank: SessionSearchUtils.TITLE_GRADE_RANK,
      weights: SessionSearchUtils.TITLE_SCORE_WEIGHTS,
    },
  };
}

function fuseSessionSearchSources({ sources = [], plan = null, opts = {} } = {}) {
  // Pure ordering kernel: source arrays are already retrieved, and this module
  // performs only source pre-sort, RRF, attribution merge, tier assignment, and
  // a deterministic final sort.
  const limit = Math.max(0, Number(opts.limit) || 0);
  const K = Number.isFinite(Number(opts.K)) ? Number(opts.K) : DEFAULT_RRF_K;
  const tiered = opts.tiered !== false;
  const isLive = typeof opts.isLive === 'function' ? opts.isLive : () => false;
  let isLiveErrors = 0;
  let isLiveFirstError = '';
  const scores = new Map();
  const items = new Map();
  const memberships = new Map();
  const perSource = {};

  for (const source of sources) {
    const ranked = sourceItemsForMode({ ...source, plan }, tiered);
    perSource[source.name] = ranked.length;
    for (let rank = 0; rank < ranked.length; rank++) {
      const item = ranked[rank];
      const id = item?.sessionId || item?.id;
      if (!id) continue;
      const score = (tiered ? 0 : legacySourceBoost(source.name, item, plan)) + 1 / (K + rank + 1);
      scores.set(id, (scores.get(id) || 0) + score);
      if (!memberships.has(id)) memberships.set(id, []);
      memberships.get(id).push(source.name);
      if (tiered) mergeTieredItem(items, source, item);
      else mergeLegacyItem(items, source, item);
    }
  }

  const hydrated = [...scores.entries()].map(([id, score]) => {
    const item = items.get(id);
    if (!item) return null;
    const result = { ...item, _score: score };
    // A throwing probe is HANDLED as "not live" and REPORTED via diagnostics.
    let live = false;
    try {
      live = Boolean(isLive(id));
    } catch (err) {
      isLiveErrors++;
      if (!isLiveFirstError) isLiveFirstError = String(err && err.message || err);
    }
    result._live = live;
    if (tiered) {
      result._tier = SessionSearchUtils.sessionSearchTier(result);
      result._searchSources = memberships.get(id) || [];
      if (SessionSearchUtils.TITLE_RELEVANCE_TIERS.has(result._tier)) {
        result._relevance = SessionSearchUtils.searchRelevance(result, plan);
      } else if (SessionSearchUtils.MESSAGE_RELEVANCE_TIERS.has(result._tier)) {
        result._relevance = SearchRanking.messageSortKey(result._messageSnippet || result, plan || {});
      } else {
        result._relevance = Number(result._relevance) || 0;
      }
    }
    return result;
  }).filter(Boolean);
  const results = hydrated
    .sort(tiered
      ? SessionSearchUtils.compareSearchHits
      : (left, right) => right._score - left._score)
    .slice(0, limit || hydrated.length);
  const tierHistogram = {};
  let ties = 0;
  for (let index = 0; index < results.length; index++) {
    const tier = Number(results[index]._tier) || 0;
    tierHistogram[tier] = (tierHistogram[tier] || 0) + 1;
    if (
      index > 0
      && results[index - 1]._tier === results[index]._tier
      && results[index - 1]._score === results[index]._score
    ) ties++;
  }

  return {
    results,
    diagnostics: {
      perSource,
      tierHistogram,
      ties,
      ...(isLiveErrors ? { isLiveErrors, isLiveFirstError } : {}),
    },
  };
}

module.exports = {
  DEFAULT_RRF_K,
  FUSION_RANKING_CONSTANTS,
  collectSearchRankingConstants,
  fuseSessionSearchSources,
  groupMessageResults,
  likeSearchFieldTier,
  mergeSearchResultItem,
};
