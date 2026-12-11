'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SearchRanking = require('../session-search-ranking');
const {
  collectSearchRankingConstants,
} = require('../lib/session-search-fusion');
const {
  TITLE_GRADE_RANK,
} = require('../public/js/session-search-utils');

const EXPECTED_LEDGER = {
  fusion: {
    RRF_K: 60,
    LEGACY_EXACT_TITLE_BOOST: 0.12,
    LEGACY_TITLE_BASE: 0.075,
    LEGACY_TITLE_SCORE_CAP: 20,
    LEGACY_TITLE_SCORE_DIVISOR: 1000,
    LEGACY_FIRST_MESSAGE_BASE: 0.045,
    LEGACY_FIRST_MESSAGE_SCORE_DIVISOR: 2000,
    LEGACY_PATH_BASE: 0.03,
    LEGACY_PATH_SCORE_DIVISOR: 3000,
    LEGACY_GENERIC_SCORE_THRESHOLD: 10,
    LEGACY_GENERIC_BOOST: 0.025,
    LEGACY_REFERENCE_BOOST: 0.09,
    LEGACY_ID_SCORE_DIVISOR: 1000,
  },
  idMatch: {
    EXACT: 120,
    PREFIX: 90,
  },
  likeFieldWeights: {
    TITLE: 10,
    FIRST_MESSAGE: 5,
    PATH: 2,
  },
  message: {
    INTRA_TIER_CAP: 1 / 61,
    COVERAGE_WEIGHT: 0.70,
    USER_ROLE_WEIGHT: 0.15,
    RANK_WEIGHT: 0.15,
    RANK_WINDOW: 5,
    MIN_TERM_LENGTH: 2,
    STRONG_MIN_TERMS: 2,
    STRONG_MIN_HITS: 2,
    STRONG_MIN_COVERAGE: 0.5,
    STRONG_MAX_EARLY_RANK: 2,
    LEGACY_USER_PROMPT_BONUS: 0.035,
    LEGACY_RANK_STEP: 0.012,
    LEGACY_FULL_COVERAGE: 0.8,
    LEGACY_FULL_COVERAGE_BOOST: 0.18,
    LEGACY_PARTIAL_COVERAGE: 0.5,
    LEGACY_PARTIAL_COVERAGE_BOOST: 0.10,
    LEGACY_EARLY_MULTI_TERM_BOOST: 0.035,
    LEGACY_SINGLE_TERM_BOOST: 0.025,
    LEGACY_TERM_HIT_CAP: 4,
    LEGACY_TERM_HIT_STEP: 0.012,
    LEGACY_TOTAL_CAP: 0.30,
  },
  recent: {
    ACTIVE_BONUS: 0.03,
    RECENCY_BUCKETS: [
      [5 * 60 * 1000, 0.05],
      [60 * 60 * 1000, 0.03],
      [24 * 60 * 60 * 1000, 0.015],
      [7 * 24 * 60 * 60 * 1000, 0.005],
    ],
  },
  tiers: {
    ID: 100,
    ID_PREFIX: 93,
    TITLE_EXACT: 95,
    TITLE_WORD: 94,
    REFERENCE: 93,
    MESSAGE_STRONG: 92,
    TITLE: 90,
    MESSAGE: 80,
    FIRST_MESSAGE: 70,
    PATH: 60,
    SEMANTIC: 40,
    OTHER: 30,
    NONE: 0,
  },
  titleGrade: {
    base: {
      exact: 1.00,
      'stem-exact': 0.90,
      word: 0.60,
      prefix: 0.40,
      contains: 0.20,
      partial: 0.00,
      none: 0,
    },
    rank: {
      exact: 6,
      'stem-exact': 5,
      word: 4,
      prefix: 3,
      contains: 2,
      partial: 1,
      none: 0,
    },
    weights: {
      COVERAGE: 0.15,
      POSITION: 0.04,
      MIN_PREFIX_LEN: 2,
      STEM_MIN_LEN: 4,
    },
  },
};

test('ranking constant ledger is a closed set', () => {
  assert.deepStrictEqual(collectSearchRankingConstants(), EXPECTED_LEDGER);
});

test('adjacent TITLE_GRADE_BASE gaps stay at least COVERAGE+POSITION apart, except exact/stem-exact', () => {
  const { base, weights } = EXPECTED_LEDGER.titleGrade;
  const minGap = weights.COVERAGE + weights.POSITION;
  const order = ['exact', 'stem-exact', 'word', 'prefix', 'contains', 'partial'];
  for (let index = 1; index < order.length; index++) {
    const higher = order[index - 1];
    const lower = order[index];
    const gap = base[higher] - base[lower];
    if (higher === 'exact' && lower === 'stem-exact') continue;
    assert.ok(gap >= minGap, `${higher}(${base[higher]}) - ${lower}(${base[lower]}) = ${gap} < ${minGap}`);
  }
  assert.ok(TITLE_GRADE_RANK.exact > TITLE_GRADE_RANK['stem-exact']);
});

test('desktop recency+active bonus sum stays inside the smallest adjacent TITLE_GRADE_BASE gap', () => {
  // compositeRecentSearchScore's recency (max bucket) + active bonus must
  // never be large enough to cross a title-grade boundary on its own — only the
  // server's tier + grade ordering can do that. The smallest adjacent gap among
  // the scored grades (word/prefix/contains/partial, excluding the untouched
  // exact/stem-exact pair) is 0.20 (word 0.60 -> prefix 0.40).
  const { recent, titleGrade } = EXPECTED_LEDGER;
  const maxRecencyBonus = Math.max(...recent.RECENCY_BUCKETS.map(([, bonus]) => bonus));
  const bonusSum = maxRecencyBonus + recent.ACTIVE_BONUS;
  const order = ['word', 'prefix', 'contains', 'partial'];
  let smallestGap = Infinity;
  for (let index = 1; index < order.length; index++) {
    const gap = titleGrade.base[order[index - 1]] - titleGrade.base[order[index]];
    smallestGap = Math.min(smallestGap, gap);
  }
  assert.ok(
    bonusSum < smallestGap,
    `recency+active bonus sum ${bonusSum} must stay inside the smallest adjacent grade gap ${smallestGap}`
  );
});

test('active message pre-sort scores stay inside one rank-zero RRF term', () => {
  const cap = EXPECTED_LEDGER.message.INTRA_TIER_CAP;
  const plan = { terms: ['alpha', 'beta', 'gamma'] };
  for (const role of ['user', 'assistant']) {
    for (let rank = 0; rank <= 20; rank++) {
      for (let termHits = 0; termHits <= 3; termHits++) {
        const value = SearchRanking.messageSortKey({ role, rank, termHits }, plan);
        assert.ok(value >= 0 && value <= cap);
      }
    }
  }
});

test('server comparator remains clock-free and tiered ranking is default-on', () => {
  const fusion = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-search-fusion.js'), 'utf8');
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.doesNotMatch(fusion, /Date\.now|new Date\s*\(/);
  assert.match(server, /CTM_SEARCH_TIERED_RANKING\s*=\s*process\.env\.CTM_SEARCH_TIERED_RANKING\s*!==\s*'0'/);
});

test('ID_PREFIX tier sits below every title grade and at or above strong message evidence', () => {
  const { tiers } = EXPECTED_LEDGER;
  assert.ok(tiers.ID_PREFIX < tiers.TITLE_WORD);
  assert.ok(tiers.ID_PREFIX < tiers.TITLE_EXACT);
  assert.ok(tiers.ID_PREFIX >= tiers.MESSAGE_STRONG);
  assert.strictEqual(tiers.ID_PREFIX, tiers.REFERENCE);
});
