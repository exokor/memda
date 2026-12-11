'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SEARCH_TIER,
  TITLE_GRADE,
  TITLE_GRADE_BASE,
  buildIdMatchResults,
  compareSearchHits,
  getSearchableSessionIds,
  isIdShapedQuery,
  normalizeSearchValue,
  searchRelevance,
  sessionSearchTier,
  titleMatchGrade,
} = require('../public/js/session-search-utils');

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffle(values, random) {
  const out = [...values];
  for (let index = out.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [out[index], out[swap]] = [out[swap], out[index]];
  }
  return out;
}

const TITLE_GRADES = Object.values(TITLE_GRADE);

function randomTitleFields(random) {
  const grade = TITLE_GRADES[Math.floor(random() * TITLE_GRADES.length)];
  const coverage = random();
  const position = random();
  return {
    _titleGrade: grade,
    _titleCoverage: coverage,
    _titlePosition: position,
    _relevance: grade === 'none' ? 0 : TITLE_GRADE_BASE[grade] + 0.15 * coverage + 0.04 * position,
  };
}

function randomHit(iteration, index, random, tiers) {
  return {
    sessionId: `case-${iteration}-${index}`,
    _tier: tiers[Math.floor(random() * tiers.length)],
    _score: random() < 0.2 ? 0 : random() < 0.4 ? Number.MAX_VALUE : random(),
    updatedAtMs: Math.floor(random() * 10_000),
    _live: random() < 0.3,
    ...randomTitleFields(random),
  };
}

test('tier ordering is monotonic across 1000 adversarial score assignments', () => {
  const random = seededRandom(0x5ea2c4);
  const tiers = Object.values(SEARCH_TIER);
  for (let iteration = 0; iteration < 1000; iteration++) {
    const rows = Array.from({ length: 12 }, (_, index) => randomHit(iteration, index, random, tiers));
    const sorted = rows.sort(compareSearchHits);
    for (let index = 1; index < sorted.length; index++) {
      assert.ok(sorted[index - 1]._tier >= sorted[index]._tier);
    }
  }
});

test('a live hit never passes a higher-tier non-live hit, across 1000 random pairs', () => {
  const random = seededRandom(0x11fe77);
  const tiers = Object.values(SEARCH_TIER);
  for (let iteration = 0; iteration < 1000; iteration++) {
    const a = { ...randomHit(iteration, 0, random, tiers), _live: false };
    const b = { ...randomHit(iteration, 1, random, tiers), _live: true };
    if (a._tier === b._tier) continue;
    const high = a._tier > b._tier ? a : b;
    assert.equal([a, b].sort(compareSearchHits)[0], high, `iteration ${iteration}`);
  }
});

test('same-tier ordering is driven by relevance, not RRF score or date, across 1000 random pairs', () => {
  const random = seededRandom(0x9c11f2);
  const tiers = Object.values(SEARCH_TIER);
  for (let iteration = 0; iteration < 1000; iteration++) {
    const tier = tiers[Math.floor(random() * tiers.length)];
    const a = { ...randomHit(iteration, 0, random, tiers), _tier: tier };
    const b = { ...randomHit(iteration, 1, random, tiers), _tier: tier };
    const relevanceA = searchRelevance(a);
    const relevanceB = searchRelevance(b);
    const result = compareSearchHits(a, b);
    if (relevanceA !== relevanceB) {
      const expected = relevanceB - relevanceA;
      assert.equal(Math.sign(result), Math.sign(expected), `iteration ${iteration}`);
    }
  }
});

test('equal tier and relevance falls back to newer-first, then id asc', () => {
  const a = { sessionId: 'a', _tier: 90, _relevance: 0.5, updatedAtMs: 200 };
  const b = { sessionId: 'b', _tier: 90, _relevance: 0.5, updatedAtMs: 100 };
  assert.ok(compareSearchHits(a, b) < 0);
  assert.ok(compareSearchHits(b, a) > 0);

  const c = { sessionId: 'a', _tier: 90, _relevance: 0.5, updatedAtMs: 100 };
  const d = { sessionId: 'b', _tier: 90, _relevance: 0.5, updatedAtMs: 100 };
  assert.ok(compareSearchHits(c, d) < 0);
  assert.ok(compareSearchHits(d, c) > 0);

  // Recency outranks the RRF score at equal tier and relevance.
  const newerLowScore = { sessionId: 'z', _tier: 90, _relevance: 0.5, updatedAtMs: 200, _score: 0.01 };
  const olderHighScore = { sessionId: 'a', _tier: 90, _relevance: 0.5, updatedAtMs: 100, _score: 0.03 };
  assert.ok(compareSearchHits(newerLowScore, olderHighScore) < 0);
});

test('comparator is antisymmetric across 1000 random pairs', () => {
  const random = seededRandom(0x1a2b3c);
  const tiers = Object.values(SEARCH_TIER);
  for (let iteration = 0; iteration < 1000; iteration++) {
    const a = randomHit(iteration, 0, random, tiers);
    const b = randomHit(iteration, 1, random, tiers);
    const forward = compareSearchHits(a, b);
    const backward = compareSearchHits(b, a);
    assert.equal(Math.sign(forward), -Math.sign(backward), `iteration ${iteration}`);
  }
});

test('the total comparator is deterministic across 100 shuffled inputs', () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    sessionId: `session-${String(index).padStart(3, '0')}`,
    _tier: index % 3 === 0 ? 95 : 92,
    _relevance: index % 4 === 0 ? 0.3 : 0.6,
    _score: index % 5 === 0 ? 0.01 : 0.02,
    updatedAtMs: index % 7,
  }));
  const expected = JSON.stringify([...rows].sort(compareSearchHits).map(row => row.sessionId));
  const random = seededRandom(0x7e12d);
  for (let iteration = 0; iteration < 100; iteration++) {
    assert.equal(
      JSON.stringify(shuffle(rows, random).sort(compareSearchHits).map(row => row.sessionId)),
      expected,
    );
  }
});

// The id is a
// keyword field (equality, or prefix for id-shaped queries), via the exported `isIdShapedQuery`.
const HEX = '0123456789abcdef';
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const LABELS = ['memda', 'codex', 'claude', 'agent', 'gemini', 'cursor'];

function randomString(random, alphabet, length) {
  let out = '';
  for (let index = 0; index < length; index++) out += alphabet[Math.floor(random() * alphabet.length)];
  return out;
}

function randomUuid(random) {
  return [8, 4, 4, 4, 12].map(width => randomString(random, HEX, width)).join('-');
}

function generateIds(random, count) {
  return Array.from({ length: count }, (_, index) => {
    const uuid = randomUuid(random);
    const label = LABELS[Math.floor(random() * LABELS.length)];
    const kind = index % 5;
    if (kind === 0) return { sessionId: uuid };
    if (kind === 1) return { sessionId: uuid, agentSessionId: `${label}-${uuid}` };
    if (kind === 2) return { sessionId: `${label}-${randomString(random, HEX, 10)}` };
    if (kind === 3) return { sessionId: `${label}-${index}` };
    return { sessionId: randomString(random, LETTERS + HEX, 6 + Math.floor(random() * 10)) };
  });
}

function searchableIds(session) {
  return getSearchableSessionIds(session).map(normalizeSearchValue).filter(Boolean);
}

function generateQueries(random, ids, wantIdShaped, count) {
  const queries = [];
  while (queries.length < count) {
    const roll = random();
    let query;
    if (wantIdShaped) {
      const source = searchableIds(ids[Math.floor(random() * ids.length)]);
      const id = source[Math.floor(random() * source.length)];
      query = roll < 0.7 ? id.slice(0, 6 + Math.floor(random() * Math.max(1, id.length - 5))) : randomString(random, HEX, 6 + Math.floor(random() * 10));
    } else if (roll < 0.25) {
      query = LABELS[Math.floor(random() * LABELS.length)].slice(0, 2 + Math.floor(random() * 4));
    } else if (roll < 0.5) {
      query = randomString(random, HEX, 1 + Math.floor(random() * 5));
    } else if (roll < 0.75) {
      const id = searchableIds(ids[Math.floor(random() * ids.length)])[0];
      const start = Math.floor(random() * id.length);
      query = id.slice(start, start + 1 + Math.floor(random() * 5));
    } else {
      query = randomString(random, LETTERS, 2 + Math.floor(random() * 8));
    }
    query = normalizeSearchValue(query);
    if (query && isIdShapedQuery(query) === wantIdShaped) queries.push(query);
  }
  return queries;
}

test('id-field property: non-id-shaped queries match ids by equality only, id-shaped by prefix', () => {
  const random = seededRandom(0x1d5eed);
  const ids = generateIds(random, 500);
  const nonIdShaped = generateQueries(random, ids, false, 1000);
  const idShaped = generateQueries(random, ids, true, 1000);
  assert.equal(nonIdShaped.length, 1000);
  assert.equal(idShaped.length, 1000);

  for (const query of nonIdShaped) {
    for (const row of buildIdMatchResults(ids, query)) {
      assert.ok(
        searchableIds(row).includes(query),
        `non-id-shaped query ${JSON.stringify(query)} matched id(s) ${JSON.stringify(searchableIds(row))} by non-equality`,
      );
    }
  }
  for (const query of idShaped) {
    for (const row of buildIdMatchResults(ids, query)) {
      assert.ok(
        searchableIds(row).some(id => id.startsWith(query)),
        `id-shaped query ${JSON.stringify(query)} matched id(s) ${JSON.stringify(searchableIds(row))} without a prefix`,
      );
    }
  }
});

// The separator-ranking contract this file pins.
// The separator profile is a pure function of the title and query: repeated
// calls, permuted corpora and comparator direction must not change the grade,
// and separator evidence never outranks an exact identity. Deterministic
// synthetic input only -- no wall-clock or randomness, no elapsed-time bound.
test('separator corpus property: word grade is deterministic, permutation-invariant, and never precedes an exact id', () => {
  const query = 'resume';
  const separators = ['/', '\\', '//', ' / '];
  const corpus = Array.from({ length: 200 }, (_, n) => ({
    sessionId: `prop-${String(n).padStart(3, '0')}`,
    title: `idle resume${separators[n % separators.length]}hung ${n}`,
    modifiedAt: `2026-08-${String((n % 28) + 1).padStart(2, '0')}T00:00:00Z`,
  }));

  const rows = corpus.map((session) => {
    const grade = titleMatchGrade(session.title, query);
    return {
      ...session,
      _matchField: 'title',
      _titleGrade: grade.grade,
      _relevance: grade.score,
      _tier: sessionSearchTier({ _matchField: 'title', _titleGrade: grade.grade }),
    };
  });

  for (const [index, row] of rows.entries()) {
    const title = corpus[index].title;
    assert.equal(row._titleGrade, TITLE_GRADE.WORD, `${title} is whole-word evidence`);
    assert.equal(row._tier, SEARCH_TIER.TITLE_WORD, `${title} tier`);
    assert.ok(Number.isFinite(row._relevance), `${title} relevance is finite`);
  }

  const expected = JSON.stringify([...rows].sort(compareSearchHits).map(row => row.sessionId));
  const random = seededRandom(0x5e9a1);
  for (let iteration = 0; iteration < 50; iteration++) {
    assert.equal(
      JSON.stringify(shuffle(rows, random).sort(compareSearchHits).map(row => row.sessionId)),
      expected,
      `iteration ${iteration}`,
    );
  }

  const sorted = [...rows].sort(compareSearchHits);
  for (let index = 1; index < sorted.length; index++) {
    assert.ok(sorted[index - 1]._tier >= sorted[index]._tier, `tier monotone at ${index}`);
    assert.equal(
      Math.sign(compareSearchHits(sorted[index - 1], sorted[index])),
      -Math.sign(compareSearchHits(sorted[index], sorted[index - 1])),
      `antisymmetric at ${index}`,
    );
  }

  const exactIdRow = {
    sessionId: 'prop-id-owner',
    _matchField: 'session_id',
    _idGrade: 'exact',
    _tier: sessionSearchTier({ _matchField: 'session_id', _idGrade: 'exact' }),
    updatedAtMs: 0,
  };
  assert.equal(exactIdRow._tier, SEARCH_TIER.ID, 'an exact id is the strongest tier');
  assert.equal(
    [...rows, exactIdRow].sort(compareSearchHits)[0].sessionId,
    exactIdRow.sessionId,
    'the exact id owner still precedes every separator word row',
  );
});
