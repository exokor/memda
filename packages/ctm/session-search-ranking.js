'use strict';

const SessionSearchUtils = require('./public/js/session-search-utils');

// Ranking is two-phase: the shared semantic tier is absolute. These constants
// only order evidence within a tier or reproduce the explicit rollback path.
const MESSAGE_RANKING_CONSTANTS = Object.freeze({
  INTRA_TIER_CAP: 1 / 61, // One rank-zero RRF contribution; active signals cannot exceed it.
  COVERAGE_WEIGHT: 0.70, // Coverage is the primary same-tier message ordering signal.
  USER_ROLE_WEIGHT: 0.15, // User prompts are more useful recovery evidence than responses.
  RANK_WEIGHT: 0.15, // Earlier FTS rows break otherwise-equal message evidence.
  RANK_WINDOW: 5, // Rank quality saturates after the first five rows.
  MIN_TERM_LENGTH: 2, // One-character tokens do not count toward coverage.
  STRONG_MIN_TERMS: 2, // A strong message requires a multi-term query.
  STRONG_MIN_HITS: 2, // A strong message must contain at least two query terms.
  STRONG_MIN_COVERAGE: 0.5, // Half of a multi-term query is the minimum strong coverage.
  STRONG_MAX_EARLY_RANK: 2, // Early full-hit rows remain strong despite low ratio on long queries.
  LEGACY_USER_PROMPT_BONUS: 0.035, // Rollback-only user-role additive boost.
  LEGACY_RANK_STEP: 0.012, // Rollback-only bonus per position inside the rank window.
  LEGACY_FULL_COVERAGE: 0.8, // Rollback-only high-coverage threshold.
  LEGACY_FULL_COVERAGE_BOOST: 0.18, // Rollback-only high-coverage additive boost.
  LEGACY_PARTIAL_COVERAGE: 0.5, // Rollback-only partial-coverage threshold.
  LEGACY_PARTIAL_COVERAGE_BOOST: 0.10, // Rollback-only partial-coverage boost.
  LEGACY_EARLY_MULTI_TERM_BOOST: 0.035, // Rollback-only early multi-term consolation.
  LEGACY_SINGLE_TERM_BOOST: 0.025, // Rollback-only early single-term consolation.
  LEGACY_TERM_HIT_CAP: 4, // Rollback-only saturation point for raw hit count.
  LEGACY_TERM_HIT_STEP: 0.012, // Rollback-only additive value per term hit.
  LEGACY_TOTAL_CAP: 0.30, // Rollback-only ceiling retained for exact pre-change ordering.
});

function stripSearchMarkup(value) {
  return String(value || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeTerm(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

function countSearchTermHits(text, terms) {
  const haystack = stripSearchMarkup(text).toLowerCase();
  const seen = new Set();
  for (const term of terms || []) {
    const clean = normalizeTerm(term);
    if (clean.length < MESSAGE_RANKING_CONSTANTS.MIN_TERM_LENGTH || seen.has(clean)) continue;
    if (haystack.includes(clean)) seen.add(clean);
  }
  return seen.size;
}

function messageSearchCoverage(match, terms) {
  const termCount = Math.max(0, (terms || []).filter(
    t => normalizeTerm(t).length >= MESSAGE_RANKING_CONSTANTS.MIN_TERM_LENGTH
  ).length);
  const termHits = Number(match?.termHits ?? countSearchTermHits(match?.snippet || match?.h_content || match?.content || '', terms));
  return {
    termCount,
    termHits,
    coverage: termCount > 0 ? termHits / termCount : 0,
  };
}

function messageSearchBoost(match, plan = {}) {
  // Deprecated compatibility path. Default tiered fusion never adds this value
  // to a fused score; CTM_SEARCH_TIERED_RANKING=0 retains it for rollback.
  const terms = plan.terms || [];
  const { termCount, termHits, coverage } = messageSearchCoverage(match, terms);
  const rank = Math.max(0, Number(match?.rank || 0));
  const userPromptBonus = String(match?.role || '').toLowerCase() === 'user'
    ? MESSAGE_RANKING_CONSTANTS.LEGACY_USER_PROMPT_BONUS
    : 0;
  const rankBonus = rank < MESSAGE_RANKING_CONSTANTS.RANK_WINDOW
    ? (MESSAGE_RANKING_CONSTANTS.RANK_WINDOW - rank) * MESSAGE_RANKING_CONSTANTS.LEGACY_RANK_STEP
    : 0;

  let boost = 0;
  if (termCount >= MESSAGE_RANKING_CONSTANTS.STRONG_MIN_TERMS) {
    if (coverage >= MESSAGE_RANKING_CONSTANTS.LEGACY_FULL_COVERAGE) {
      boost += MESSAGE_RANKING_CONSTANTS.LEGACY_FULL_COVERAGE_BOOST;
    } else if (
      termHits >= MESSAGE_RANKING_CONSTANTS.STRONG_MIN_HITS
      && coverage >= MESSAGE_RANKING_CONSTANTS.LEGACY_PARTIAL_COVERAGE
    ) {
      boost += MESSAGE_RANKING_CONSTANTS.LEGACY_PARTIAL_COVERAGE_BOOST;
    } else if (
      termHits >= MESSAGE_RANKING_CONSTANTS.STRONG_MIN_HITS
      && rank <= MESSAGE_RANKING_CONSTANTS.STRONG_MAX_EARLY_RANK
    ) {
      boost += MESSAGE_RANKING_CONSTANTS.LEGACY_EARLY_MULTI_TERM_BOOST;
    }
  } else if (termHits > 0 && rank <= MESSAGE_RANKING_CONSTANTS.STRONG_MAX_EARLY_RANK) {
    boost += MESSAGE_RANKING_CONSTANTS.LEGACY_SINGLE_TERM_BOOST;
  }

  boost += Math.min(termHits, MESSAGE_RANKING_CONSTANTS.LEGACY_TERM_HIT_CAP)
    * MESSAGE_RANKING_CONSTANTS.LEGACY_TERM_HIT_STEP;
  boost += rankBonus + userPromptBonus;
  return Math.min(MESSAGE_RANKING_CONSTANTS.LEGACY_TOTAL_CAP, boost);
}

function isStrongMessageMatch(match, plan = {}) {
  const { termCount, termHits, coverage } = messageSearchCoverage(match, plan.terms || []);
  return termCount >= MESSAGE_RANKING_CONSTANTS.STRONG_MIN_TERMS
    && termHits >= MESSAGE_RANKING_CONSTANTS.STRONG_MIN_HITS
    && (
      coverage >= MESSAGE_RANKING_CONSTANTS.STRONG_MIN_COVERAGE
      || Number(match?.rank || 0) <= MESSAGE_RANKING_CONSTANTS.STRONG_MAX_EARLY_RANK
    );
}

function messageSortKey(match, plan = {}) {
  // Active path: bounded pre-sort evidence. It changes a message source's RRF
  // rank but cannot cross the semantic tier partition.
  const { coverage } = messageSearchCoverage(match, plan.terms || []);
  const rank = Math.max(0, Number(match?.rank || 0));
  const rankWindow = MESSAGE_RANKING_CONSTANTS.RANK_WINDOW;
  const rankQuality = Math.max(0, (rankWindow - Math.min(rank, rankWindow)) / rankWindow);
  const userRole = String(match?.role || '').toLowerCase() === 'user' ? 1 : 0;
  const normalized = Math.min(1,
    Math.max(0, coverage) * MESSAGE_RANKING_CONSTANTS.COVERAGE_WEIGHT
      + userRole * MESSAGE_RANKING_CONSTANTS.USER_ROLE_WEIGHT
      + rankQuality * MESSAGE_RANKING_CONSTANTS.RANK_WEIGHT
  );
  return normalized * MESSAGE_RANKING_CONSTANTS.INTRA_TIER_CAP;
}

function searchMatchFieldPriority(hit) {
  return SessionSearchUtils.sessionSearchTier(hit);
}

module.exports = {
  countSearchTermHits,
  isStrongMessageMatch,
  messageSortKey,
  messageSearchBoost,
  messageSearchCoverage,
  MESSAGE_RANKING_CONSTANTS,
  normalizeTerm,
  RRF_RANK_ZERO: MESSAGE_RANKING_CONSTANTS.INTRA_TIER_CAP,
  searchMatchFieldPriority,
  stripSearchMarkup,
};
