'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  activeSessionMatchesQuery,
  createSessionIdentityIndex,
  dedupeSessionCandidates,
  extractSessionIdsFromSearchValue,
  getSearchableSessionIds,
  filterRecentSessionsForSidebar,
  findSessionIdentityMatch,
  getRecentSessionAgentType,
  getRecentSessionAgentTypes,
  mergeRecentSessionMetadata,
  normalizeSearchValue,
  normalizeTitleForCompare,
  normalizeRecentAgentType,
  parseSessionIdentityQuery,
  recentAgentFilterLabel,
  classifyLocalSearchMatch,
  sessionMatchesRecentSearchQuery,
  sessionPassesRecentSidebarFilters,
  scoreSessionIdMatch,
  sessionIdMatchGrade,
  isIdShapedQuery,
  ID_GRADE,
  sessionIdentitySearchNeedles,
  sessionSearchTier,
  buildIdMatchResults,
  compareSearchHits,
  compareRecentSearchHits,
  rankLocalSessionHits,
  compositeRecentSearchScore,
  searchRelevance,
  stripWorktreePath,
  titleMatchClass,
  titleMatchGrade,
  TITLE_GRADE,
  TITLE_GRADE_RANK,
  TITLE_GRADE_BASE,
  TITLE_SCORE_WEIGHTS,
} = require('../public/js/session-search-utils.js');
const { fuseSessionSearchSources } = require('../lib/session-search-fusion');
// The separator case table moved to its own module so this file stays under
// the file-size cap; it is byte-identical to the block that used to sit here.
const { SEPARATOR_CASES } = require('./helpers/session-search-utils-fixtures');

describe('title match classification and tier ordering', () => {
  it('normalizes slash commands, punctuation, quotes, unicode, and whitespace symmetrically', () => {
    assert.strictEqual(titleMatchClass('/publish', 'publish'), 'exact');
    assert.strictEqual(titleMatchClass('Fix login?', 'fix login'), 'exact');
    assert.strictEqual(titleMatchClass('“Release Notes”', '"release notes"'), 'exact');
    assert.strictEqual(titleMatchClass('Cafe\u0301 plan', 'café plan'), 'exact');
    assert.strictEqual(titleMatchClass('Model   training', 'model training'), 'exact');
    assert.strictEqual(normalizeTitleForCompare('Ｆｉｘ　Ｌｏｇｉｎ？'), 'fix login');
  });

  it('classifies exact, near, contains, and unrelated title queries', () => {
    assert.strictEqual(titleMatchClass('memda main', 'memda main'), 'exact');
    assert.strictEqual(titleMatchClass('main memda', 'memda main'), 'near');
    assert.strictEqual(titleMatchClass('/publish CTM', 'publish'), 'near');
    assert.strictEqual(titleMatchClass('memda main coding', 'memda main'), 'contains');
    assert.strictEqual(titleMatchClass('unrelated', 'memda main'), 'none');
    assert.strictEqual(
      titleMatchClass('Release notes', '"release notes"', { phrases: ['release notes'] }),
      'exact'
    );
  });

  it('uses one tier ladder for every match field', () => {
    assert.strictEqual(sessionSearchTier({ _matchField: 'session_id' }), 100);
    assert.strictEqual(sessionSearchTier({ _matchField: 'title', _titleMatchClass: 'near' }), 95);
    assert.strictEqual(sessionSearchTier({ _matchField: 'reference' }), 93);
    assert.strictEqual(sessionSearchTier({ _matchField: 'message', _messageStrong: true }), 92);
    assert.strictEqual(sessionSearchTier({ _matchField: 'title' }), 90);
    assert.strictEqual(sessionSearchTier({ _matchField: 'message' }), 80);
    assert.strictEqual(sessionSearchTier({ _matchField: 'firstMessage' }), 70);
    assert.strictEqual(sessionSearchTier({ _matchField: 'project' }), 60);
    assert.strictEqual(sessionSearchTier({ _matchField: 'semantic' }), 40);
  });

  it('attributes live tab label matches as titles without inventing message matches', () => {
    assert.deepStrictEqual(
      classifyLocalSearchMatch(
        { title: 'Saved title', firstMessage: 'unrelated prompt' },
        'live branch',
        'Live branch',
      ),
      {
        _matchField: 'title',
        _matchSnippet: 'Live branch',
        _titleMatchClass: 'exact',
        _isExactTitle: true,
        _titleGrade: 'exact',
        _titleCoverage: 1,
        _titlePosition: 1,
        _relevance: 1.19,
      },
    );
    assert.deepStrictEqual(
      classifyLocalSearchMatch(
        { title: 'Saved title', firstMessage: 'unrelated prompt' },
        'missing',
        'Live branch',
      ),
      {
        _matchField: '',
        _matchSnippet: '',
        _titleMatchClass: 'none',
        _isExactTitle: false,
        _titleGrade: 'none',
        _relevance: 0,
      },
    );
  });

  it('equal tier and relevance: the live hit sorts first even when older', () => {
    const live = { sessionId: 'live-old', _tier: 90, _relevance: 0.5, updatedAtMs: 100, _live: true };
    const idle = { sessionId: 'idle-new', _tier: 90, _relevance: 0.5, updatedAtMs: 200 };
    assert.deepStrictEqual([idle, live].sort(compareSearchHits).map(r => r.sessionId), ['live-old', 'idle-new']);
    assert.ok(compareSearchHits(live, idle) < 0);
  });

  it('a live hit in a lower tier does not pass a non-live hit in a higher tier', () => {
    const liveLow = { sessionId: 'live-low', _tier: 80, _relevance: 0.9, updatedAtMs: 300, _live: true };
    const idleHigh = { sessionId: 'idle-high', _tier: 90, _relevance: 0.1, updatedAtMs: 1 };
    assert.deepStrictEqual([liveLow, idleHigh].sort(compareSearchHits).map(r => r.sessionId), ['idle-high', 'live-low']);
  });

  it('compares tier before score and uses recency then id as deterministic tiebreakers', () => {
    const rows = [
      { sessionId: 'tier-92', _tier: 92, _score: 99, modifiedAt: '2026-01-03T00:00:00Z' },
      { sessionId: 'z-tier-95', _tier: 95, _score: 0.001, modifiedAt: '2026-01-01T00:00:00Z' },
      { sessionId: 'a-tier-95', _tier: 95, _score: 0.001, modifiedAt: '2026-01-01T00:00:00Z' },
    ];
    assert.deepStrictEqual(
      [...rows].sort(compareSearchHits).map(row => row.sessionId),
      ['a-tier-95', 'z-tier-95', 'tier-92']
    );
    assert.notStrictEqual(compareSearchHits(rows[1], rows[2]), 0);
  });

  it('equal tier and relevance order newest first, whatever the RRF _score', () => {
    const rows = [
      { sessionId: 'oldest', _tier: 90, _relevance: 0.5, _score: 0.03, modifiedAt: '2026-01-01T00:00:00Z' },
      { sessionId: 'newest', _tier: 90, _relevance: 0.5, _score: 0.02, modifiedAt: '2026-01-03T00:00:00Z' },
      { sessionId: 'middle', _tier: 90, _relevance: 0.5, _score: 0.01, modifiedAt: '2026-01-02T00:00:00Z' },
    ];
    assert.deepStrictEqual(
      [...rows].sort(compareSearchHits).map(row => row.sessionId),
      ['newest', 'middle', 'oldest']
    );
  });

  it('equal tier, relevance and timestamp order by higher RRF _score first', () => {
    const rows = [
      { sessionId: 'a-low', _tier: 90, _relevance: 0.5, _score: 0.01, modifiedAt: '2026-01-01T00:00:00Z' },
      { sessionId: 'z-high', _tier: 90, _relevance: 0.5, _score: 0.03, modifiedAt: '2026-01-01T00:00:00Z' },
    ];
    assert.deepStrictEqual(
      [...rows].sort(compareSearchHits).map(row => row.sessionId),
      ['z-high', 'a-low']
    );
  });

  it('compareRecentSearchHits: equal tier, grade and _rankScore order newest first, then _score, then id', () => {
    const base = { _tier: 90, _titleGrade: 'word', _rankScore: 1 };
    const rows = [
      { ...base, sessionId: 'oldest', _score: 0.03, modifiedAt: '2026-01-01T00:00:00Z' },
      { ...base, sessionId: 'newest', _score: 0.01, modifiedAt: '2026-01-03T00:00:00Z' },
      { ...base, sessionId: 'tie-low', _score: 0.01, modifiedAt: '2026-01-02T00:00:00Z' },
      { ...base, sessionId: 'tie-high', _score: 0.02, modifiedAt: '2026-01-02T00:00:00Z' },
    ];
    assert.deepStrictEqual(
      [...rows].sort(compareRecentSearchHits).map(row => row.sessionId),
      ['newest', 'tie-high', 'tie-low', 'oldest']
    );
  });

  it('searchRelevance: explicit finite _relevance wins, title-grade derives, non-title tiers and empty hits are 0', () => {
    // (i) an explicit finite _relevance is returned as-is, regardless of tier/grade.
    assert.strictEqual(searchRelevance({ _relevance: 0.42, _tier: 90, _titleGrade: 'exact' }), 0.42);

    // (ii) a title-tier hit with a grade but no _relevance derives from TITLE_GRADE_BASE + weights.
    const derived = searchRelevance({
      _matchField: 'title',
      _tier: 90,
      _titleGrade: 'word',
      _titleCoverage: 0.5,
      _titlePosition: 1,
    });
    assert.ok(Math.abs(derived - (TITLE_GRADE_BASE.word + TITLE_SCORE_WEIGHTS.COVERAGE * 0.5 + TITLE_SCORE_WEIGHTS.POSITION * 1)) < 1e-9);
    assert.ok(Math.abs(derived - 0.715) < 1e-9);

    // (iii) a grade present but the tier isn't a title tier ⇒ 0 (never derives from a non-title tier).
    assert.strictEqual(
      searchRelevance({ _matchField: 'project', _tier: 60, _titleGrade: 'word', _titleCoverage: 0.5, _titlePosition: 1 }),
      0
    );

    // (iv) a hit with nothing ⇒ 0.
    assert.strictEqual(searchRelevance({}), 0);
  });

  it('keeps desktop recency and active bonuses inside the server tier', () => {
    const rows = [
      { sessionId: 'strong-message', _tier: 92, _rankScore: 100, _updatedAtMs: 200 },
      { sessionId: 'exact-title', _tier: 95, _rankScore: 0.001, _updatedAtMs: 100 },
    ];
    assert.deepStrictEqual(
      [...rows].sort(compareRecentSearchHits).map(row => row.sessionId),
      ['exact-title', 'strong-message']
    );
  });
});

describe('titleMatchGrade (graded title-similarity primitive)', () => {
  it('grades a plural/stem match as stem-exact with full coverage', () => {
    const result = titleMatchGrade('tests', 'test');
    assert.strictEqual(result.grade, TITLE_GRADE.STEM_EXACT);
    assert.strictEqual(result.coverage, 1);
    // base 0.90 + COVERAGE(0.15)*1 + POSITION(0.04)*1 = 1.09
    assert.strictEqual(result.score, 1.09);
  });

  it('grades an identical normalized string as exact', () => {
    const result = titleMatchGrade('test', 'test');
    assert.strictEqual(result.grade, TITLE_GRADE.EXACT);
    // base 1.00 + COVERAGE(0.15)*1 + POSITION(0.04)*1 = 1.19
    assert.strictEqual(result.score, 1.19);
  });

  it('grades a single-word hit deep inside a long title as word, with low coverage/position', () => {
    const result = titleMatchGrade('Security vulnerability review for test runner', 'test');
    assert.strictEqual(result.grade, TITLE_GRADE.WORD);
    assert.strictEqual(result.coverage, 1 / 6);
    // The "test" token is the 5th of 6 title tokens (0-based index 4):
    // security(0) vulnerability(1) review(2) for(3) test(4) runner(5).
    // position = 1 - (matched index / titleTokens) = 1 - 4/6.
    assert.strictEqual(result.position, 1 - 4 / 6);
  });

  it('grades a short prefix query as prefix', () => {
    const result = titleMatchGrade('Security review', 'sec');
    assert.strictEqual(result.grade, TITLE_GRADE.PREFIX);
    assert.strictEqual(result.coverage, 0.5);
    assert.strictEqual(result.position, 1);
    // base 0.40 + COVERAGE(0.15)*0.5 + POSITION(0.04)*1 = 0.515
    assert.strictEqual(result.score, 0.515);
  });

  it('does not stem a hyphenated token (prefix match on the raw token)', () => {
    const result = titleMatchGrade('ctm-ux-2 merge', 'ctm-ux');
    assert.strictEqual(result.grade, TITLE_GRADE.PREFIX);
  });

  it('grades reordered stems of the same multiset as stem-exact', () => {
    assert.strictEqual(titleMatchGrade('memda main', 'main memda').grade, TITLE_GRADE.STEM_EXACT);
  });

  it('preserves the legacy leading $/ command rule as stem-exact', () => {
    assert.strictEqual(titleMatchGrade('/publish CTM', 'publish').grade, TITLE_GRADE.STEM_EXACT);
  });

  it('grades unicode-normalized equal strings as exact', () => {
    assert.strictEqual(titleMatchGrade('Café plan', 'cafe plan').grade, TITLE_GRADE.EXACT);
  });

  it('stems both sides so testing/images matches test/image as stem-exact', () => {
    assert.strictEqual(titleMatchGrade('testing images', 'test image').grade, TITLE_GRADE.STEM_EXACT);
  });

  it('stems a singular query against a plural title as stem-exact', () => {
    assert.strictEqual(titleMatchGrade('gate', 'gates').grade, TITLE_GRADE.STEM_EXACT);
  });

  it('grades a single stemmed word inside a longer title as word', () => {
    assert.strictEqual(titleMatchGrade('Design implementation and testing', 'test').grade, TITLE_GRADE.WORD);
  });

  it('grades a two-token stemmed query with partial title coverage as word', () => {
    const result = titleMatchGrade('Task manager docs and test suite security review', 'test suite');
    assert.strictEqual(result.grade, TITLE_GRADE.WORD);
    assert.strictEqual(result.coverage, 2 / 8);
  });

  it('grades a stemmed plural/singular pair as word', () => {
    assert.strictEqual(titleMatchGrade('Images archive', 'image').grade, TITLE_GRADE.WORD);
  });

  it('grades a query where only one of two tokens matches as partial', () => {
    const result = titleMatchGrade('model training run', 'model evaluation');
    assert.strictEqual(result.grade, TITLE_GRADE.PARTIAL);
    // base 0.00 + COVERAGE(0.15)*(1/3) + POSITION(0.04)*1 = 0.09
    assert.strictEqual(result.score, 0.09);
  });

  it('grades a normalization-equal title with punctuation as exact', () => {
    assert.strictEqual(titleMatchGrade('Fix login?', 'fix login').grade, TITLE_GRADE.EXACT);
  });

  it('grades a quoted query matching an opts.phrases entry as exact', () => {
    const result = titleMatchGrade('release notes', '"release notes"', { phrases: ['release notes'] });
    assert.strictEqual(result.grade, TITLE_GRADE.EXACT);
  });

  it('grades an empty query as none', () => {
    assert.strictEqual(titleMatchGrade('abc', '').grade, TITLE_GRADE.NONE);
  });

  it('grades an empty title as none', () => {
    assert.strictEqual(titleMatchGrade('', 'x').grade, TITLE_GRADE.NONE);
  });

  // Slash and
  // backslash are component boundaries for non-exact title evidence, while the
  // raw whitespace tokens keep deciding the exact / stem-exact / legacy-command
  // branches. Every row is asserted through the public titleMatchGrade only --
  // no new export, no rank, and grade/tier/coverage/position/score are read
  // separately so a rank change cannot mask a classification change.
  const SEPARATOR_SCORE_TOLERANCE = 1e-9;
  it('grades slash/backslash component evidence with the raw count retained on raw-equality branches', () => {
    for (const row of SEPARATOR_CASES) {
      const result = titleMatchGrade(row.title, row.query);
      const label = `${row.name} [${JSON.stringify(row.title)} / ${JSON.stringify(row.query)}]`;
      assert.strictEqual(result.grade, row.grade, `${label} grade`);
      assert.strictEqual(result.rank, TITLE_GRADE_RANK[row.grade], `${label} rank`);
      assert.strictEqual(result.titleTokens, row.titleTokens, `${label} titleTokens`);
      assert.strictEqual(result.matchedTitleTokens, row.matchedTitleTokens, `${label} matchedTitleTokens`);
      assert.ok(Number.isFinite(result.coverage), `${label} coverage is finite`);
      assert.ok(Number.isFinite(result.position), `${label} position is finite`);
      assert.ok(Number.isFinite(result.score), `${label} score is finite`);
      assert.ok(
        Math.abs(result.coverage - row.coverage) <= SEPARATOR_SCORE_TOLERANCE,
        `${label} coverage ${result.coverage} != ${row.coverage}`
      );
      assert.ok(
        Math.abs(result.position - row.position) <= SEPARATOR_SCORE_TOLERANCE,
        `${label} position ${result.position} != ${row.position}`
      );
      assert.ok(
        Math.abs(result.score - row.score) <= SEPARATOR_SCORE_TOLERANCE,
        `${label} score ${result.score} != ${row.score}`
      );
      if (row.tier !== undefined) {
        assert.strictEqual(
          sessionSearchTier({ _matchField: 'title', _titleGrade: result.grade }),
          row.tier,
          `${label} tier`
        );
      }
    }
  });

  // TITLE_GRADE_BASE gap check: TITLE_SCORE_WEIGHTS was
  // retuned (COVERAGE 0.30->0.15, POSITION 0.05->0.04, sum 0.19) so that
  // base[g] - base[g+1] >= COVERAGE + POSITION holds for every adjacent
  // grade pair on the scored ladder -- this guarantees a lower grade can
  // never out-score a higher grade regardless of coverage/position, no
  // matter how strong the lower grade's coverage/position numbers are.
  // 'none' is excluded from the strict bound alongside exact/stem-exact:
  // titleMatchGrade returns a hardcoded score of 0 for grade 'none' (it
  // never runs the base+weighted formula), so a 'partial' match (whose
  // score is always >= its 0.00 base >= 0) can never be out-scored by
  // 'none' regardless of the raw base gap between them.
  it('keeps TITLE_GRADE_BASE monotonically non-increasing with the published rank order', () => {
    const order = ['exact', 'stem-exact', 'word', 'prefix', 'contains', 'partial', 'none'];
    for (let i = 0; i < order.length - 1; i += 1) {
      const gap = TITLE_GRADE_BASE[order[i]] - TITLE_GRADE_BASE[order[i + 1]];
      assert.ok(gap >= 0, `${order[i]} -> ${order[i + 1]} gap ${gap} should be >= 0`);
    }
  });

  it('keeps every scored adjacent TITLE_GRADE_BASE gap >= COVERAGE + POSITION', () => {
    // Scored ladder only: exact/stem-exact excluded by the ranking rule, and
    // 'none' excluded because it bypasses the scoring formula entirely.
    const scoredOrder = ['stem-exact', 'word', 'prefix', 'contains', 'partial'];
    const threshold = TITLE_SCORE_WEIGHTS.COVERAGE + TITLE_SCORE_WEIGHTS.POSITION;
    for (let i = 0; i < scoredOrder.length - 1; i += 1) {
      const gap = TITLE_GRADE_BASE[scoredOrder[i]] - TITLE_GRADE_BASE[scoredOrder[i + 1]];
      assert.ok(
        gap >= threshold,
        `${scoredOrder[i]} -> ${scoredOrder[i + 1]} gap ${gap} should be >= COVERAGE + POSITION (${threshold})`
      );
    }
  });

  it('keeps TITLE_GRADE_RANK strictly decreasing with the published order', () => {
    const order = ['exact', 'stem-exact', 'word', 'prefix', 'contains', 'partial', 'none'];
    for (let i = 0; i < order.length - 1; i += 1) {
      assert.ok(TITLE_GRADE_RANK[order[i]] > TITLE_GRADE_RANK[order[i + 1]]);
    }
  });
});

describe('titleMatchClass delegates to titleMatchGrade with identical outputs', () => {
  it('still returns near for a title starting with $/ whose first token equals the query', () => {
    assert.strictEqual(titleMatchClass('/publish CTM', 'publish'), 'near');
  });

  it('still returns contains for word/prefix/contains/partial grades', () => {
    assert.strictEqual(titleMatchClass('memda main coding', 'memda main'), 'contains');
  });
});

describe('classifyLocalSearchMatch attributes more local rows to title (accepted behaviour change)', () => {
  // titleMatchClass now maps word/prefix/partial grades to 'contains' (not
  // just whole-string substring), so classifyLocalSearchMatch attributes
  // more rows to _matchField: 'title' than the old rule did. This is the
  // intended behaviour change -- these tests pin it.
  it('grades a stemmed single-word title as near/exact-attributed', () => {
    const result = classifyLocalSearchMatch({ aiTitle: 'tests', firstMessage: 'unrelated' }, 'test');
    assert.strictEqual(result._matchField, 'title');
    assert.strictEqual(result._titleMatchClass, 'near');
    assert.strictEqual(result._isExactTitle, true);
  });

  it('attributes a deep single-word hit in a long title to title/contains', () => {
    const result = classifyLocalSearchMatch({ title: 'Security review for test runner' }, 'test');
    assert.strictEqual(result._matchField, 'title');
    assert.strictEqual(result._titleMatchClass, 'contains');
  });

  it('attributes a non-contiguous word-grade multi-token query to title/contains', () => {
    const result = classifyLocalSearchMatch(
      { title: 'coding memda main', firstMessage: 'memda coding' },
      'memda coding'
    );
    assert.strictEqual(result._matchField, 'title');
    assert.strictEqual(result._titleMatchClass, 'contains');
  });

  it('falls through to firstMessage (class none) when the title does not match at all', () => {
    const result = classifyLocalSearchMatch({ title: 'zzz', firstMessage: 'the test run' }, 'test');
    assert.strictEqual(result._matchField, 'firstMessage');
    assert.strictEqual(result._titleMatchClass, 'none');
  });
});

describe('session search helpers', () => {
  const sample = {
    sessionId: 'agent-abcdef-123456',
    provisionalId: 'ctm-xyz-0001',
    agentSessionId: 'agent-abcdef-123456',
    firstMessage: 'hello world',
    aiTitle: 'update codex',
    project: '/tmp/repo',
    gitBranch: 'main',
  };

  it('returns all unique searchable session ids', () => {
    assert.deepStrictEqual(
      getSearchableSessionIds(sample),
      ['agent-abcdef-123456', 'ctm-xyz-0001']
    );
  });

  it('includes every linked agent session id in searchable identities', () => {
    assert.deepStrictEqual(
      getSearchableSessionIds({
        sessionId: 'ctm-tab-0001',
        agentSessionIds: ['codex-thread-0000'],
        agentSessions: [
          { agentSessionId: 'codex-thread-1111' },
          { agent_session_id: 'codex-thread-2222' },
        ],
      }),
      ['ctm-tab-0001', 'codex-thread-0000', 'codex-thread-1111', 'codex-thread-2222']
    );
  });

  it('matches recent-search queries against the exact ctm_session_id', () => {
    assert.strictEqual(sessionMatchesRecentSearchQuery(sample, 'ctm-xyz-0001'), true);
  });

  it('matches recent-search queries against id-shaped agent_session_id prefixes, not fragments', () => {
    assert.strictEqual(sessionMatchesRecentSearchQuery(sample, 'agent-abcdef'), true);
    assert.strictEqual(sessionMatchesRecentSearchQuery(sample, 'bcdef-123'), false);
  });

  it('still matches ordinary metadata when no id matches', () => {
    assert.strictEqual(sessionMatchesRecentSearchQuery(sample, 'update codex'), true);
    assert.strictEqual(sessionMatchesRecentSearchQuery(sample, 'missing-value'), false);
  });

  it('treats command and skill prefixes as search sugar', () => {
    assert.strictEqual(normalizeSearchValue('$publish'), 'publish');
    assert.strictEqual(normalizeSearchValue('/publish'), 'publish');
    assert.strictEqual(sessionMatchesRecentSearchQuery({
      sessionId: 'publish-session',
      firstMessage: '/publish CTM',
      aiTitle: 'Publish CTM',
    }, '$publish'), true);
  });

  it('normalizes wrapping quotes without losing ordinary search text', () => {
    assert.strictEqual(normalizeSearchValue('"publish"'), 'publish');
    assert.strictEqual(normalizeSearchValue('“$publish”'), 'publish');
  });

  it('extracts session ids from CTM session and review URLs', () => {
    const id = '5e551477-5e55-4b42-8416-61676dc09cec';
    assert.deepStrictEqual(
      extractSessionIdsFromSearchValue(`"http://localhost:3456/#session=${id}"`),
      [id]
    );
    assert.deepStrictEqual(
      extractSessionIdsFromSearchValue(`https://example.test/index.html#review=${id}&x=1`),
      [id]
    );
  });

  it('builds identity needles for URL references', () => {
    const id = '5e551477-5e55-4b42-8416-61676dc09cec';
    const parsed = parseSessionIdentityQuery(`http://localhost:3456/#session=${id}`);
    assert.strictEqual(parsed.looksLikeSessionIdentity, true);
    assert.deepStrictEqual(parsed.sessionIds, [id]);
    assert.ok(parsed.referenceNeedles.includes(id));
    assert.ok(parsed.referenceNeedles.includes(`session=${id}`));
    assert.ok(sessionIdentitySearchNeedles(`http://localhost:3456/#session=${id}`).includes(id));
  });

  it('scores exact id hits above prefix hits and gives a mid-id fragment nothing', () => {
    assert.ok(scoreSessionIdMatch(sample, 'agent-abcdef-123456') > scoreSessionIdMatch(sample, 'agent-abcdef'));
    assert.ok(scoreSessionIdMatch(sample, 'agent-abcdef') > 0);
    assert.strictEqual(scoreSessionIdMatch(sample, 'bcdef-123'), 0);
  });

  it('matches one conversation when server and active-tab rows use different primary ids', () => {
    const serverResult = {
      sessionId: 'agent-opencode-1111',
      provisionalId: 'ctm-tab-9999',
      agentSessionId: 'agent-opencode-1111',
      aiTitle: 'opencode',
      _score: 0.04,
    };
    const activeTabResult = {
      sessionId: 'ctm-tab-9999',
      provisionalId: 'ctm-tab-9999',
      agentSessionId: 'agent-opencode-1111',
      title: 'opencode',
      model: 'opus 4-7',
    };

    const identityIndex = createSessionIdentityIndex([serverResult]);
    const existing = findSessionIdentityMatch(identityIndex, activeTabResult);

    assert.strictEqual(existing, serverResult);
    mergeRecentSessionMetadata(existing, activeTabResult);
    assert.strictEqual(serverResult.model, 'opus 4-7');
  });

  it('dedupes server batches that include both CTM-tab and agent-session ids', () => {
    const deduped = dedupeSessionCandidates([
      {
        sessionId: 'agent-opencode-1111',
        provisionalId: 'ctm-tab-9999',
        agentSessionId: 'agent-opencode-1111',
        aiTitle: 'opencode',
        _score: 0.04,
      },
      {
        sessionId: 'ctm-tab-9999',
        provisionalId: 'ctm-tab-9999',
        agentSessionId: 'agent-opencode-1111',
        title: 'opencode',
        model: 'opus 4-7',
        _score: 0.02,
      },
    ]);

    assert.strictEqual(deduped.length, 1);
    assert.strictEqual(deduped[0].sessionId, 'agent-opencode-1111');
    assert.strictEqual(deduped[0].model, 'opus 4-7');
  });

  // Deliberate change: the merge works on the ONE display field, `titleView`, by rank then
  // recency — it no longer copies the renamed text into the legacy aiTitle/title/displayTitle fields.
  it('preserves local user-renamed titles when merging server search results (titleView by rank)', () => {
    const serverResult = {
      sessionId: 'agent-renamed-1111',
      aiTitle: 'Auto Analysis Title',
      title: 'Auto Analysis Title',
      titleView: { text: 'Auto Analysis Title', base: 'Auto Analysis Title', prefix: '', source: 'ai_title', rank: 20, fallback: '' },
      _score: 0.04,
    };
    const localRecentRow = {
      sessionId: 'agent-renamed-1111',
      aiTitle: 'My Search Rename',
      title: 'My Search Rename',
      userRenamed: true,
      titleView: { text: 'My Search Rename', base: 'My Search Rename', prefix: '', source: 'user', rank: 50, fallback: '' },
    };

    mergeRecentSessionMetadata(serverResult, localRecentRow);

    assert.strictEqual(serverResult.userRenamed, true);
    assert.deepStrictEqual(serverResult.titleView, localRecentRow.titleView);
  });
});

describe('recent sidebar filter helpers', () => {
  const sessions = [
    { sessionId: 'non-empty', isEmpty: false, project: '/repo', agent: 'codex', model: 'gpt-5.5', firstMessage: 'bug2' },
    { sessionId: 'empty', isEmpty: true, project: '/repo', agent: 'codex', model: 'gpt-5.5', firstMessage: 'bug2' },
    { sessionId: 'other-project', isEmpty: false, project: '/other', agent: 'codex', model: 'gpt-5.5', firstMessage: 'bug2' },
    { sessionId: 'other-agent', isEmpty: false, project: '/repo', agent: 'claude', model: 'claude-sonnet-4-5', firstMessage: 'bug2' },
    { sessionId: 'ctm', isEmpty: false, project: '/repo', agent: 'codex', model: 'gpt-5.5', firstMessage: 'Batch session title' },
  ];

  it('normalizes worktree project paths', () => {
    assert.strictEqual(stripWorktreePath('/repo/.claude/worktrees/fix-a'), '/repo');
    assert.strictEqual(stripWorktreePath('/repo/.memda/worktrees/memda-fix'), '/repo');
  });

  it('applies empty, project, and agent filters consistently', () => {
    const filtered = filterRecentSessionsForSidebar(sessions, {
      emptyMode: 'exclude',
      project: '/repo/.claude/worktrees/fix-a',
      agent: 'codex',
    });

    assert.deepStrictEqual(filtered.map(s => s.sessionId), ['non-empty', 'ctm']);
  });

  it('matches Memda worktree paths back to the repo project', () => {
    const filtered = filterRecentSessionsForSidebar(sessions, {
      emptyMode: 'exclude',
      project: '/repo/.memda/worktrees/memda-fix',
      agent: 'codex',
    });

    assert.deepStrictEqual(filtered.map(s => s.sessionId), ['non-empty', 'ctm']);
  });

  // The default 'exclude' mode hides UNstarred empty rows only — a starred row
  // stays visible even when empty, matching lib/recent-session-visibility.js (a starred row is
  // always included). 'only' mode is unchanged (emptiness, starred or not).
  it('exclude mode drops empty rows but keeps starred empty rows', () => {
    assert.strictEqual(sessionPassesRecentSidebarFilters({ isEmpty: true }, { emptyMode: 'exclude' }), false);
    assert.strictEqual(sessionPassesRecentSidebarFilters({ isEmpty: true, starred: true }, { emptyMode: 'exclude' }), true);
    assert.strictEqual(sessionPassesRecentSidebarFilters({ isEmpty: false }, { emptyMode: 'exclude' }), true);
    // 'only' mode still keeps exactly the empty rows, starred or not.
    assert.strictEqual(sessionPassesRecentSidebarFilters({ isEmpty: true }, { emptyMode: 'only' }), true);
    assert.strictEqual(sessionPassesRecentSidebarFilters({ isEmpty: true, starred: true }, { emptyMode: 'only' }), true);
    assert.strictEqual(sessionPassesRecentSidebarFilters({ isEmpty: false, starred: true }, { emptyMode: 'only' }), false);
  });

  it('returns no visible sessions when only non-empty search hits exist under Empty filter', () => {
    const filtered = filterRecentSessionsForSidebar(sessions, {
      emptyMode: 'only',
      project: '/repo',
      agent: 'claude',
    });

    assert.deepStrictEqual(filtered.map(s => s.sessionId), []);
    assert.strictEqual(sessionPassesRecentSidebarFilters(sessions[0], { emptyMode: 'only' }), false);
  });

  it('keeps named active-tab search candidates visible under the default empty filter', () => {
    const activeCandidate = {
      sessionId: 'ctm-live-tab',
      isEmpty: false,
      title: 'bug3',
      aiTitle: 'bug3',
      project: '/repo',
    };

    assert.strictEqual(sessionPassesRecentSidebarFilters(activeCandidate, { emptyMode: 'exclude' }), true);
    assert.strictEqual(sessionMatchesRecentSearchQuery(activeCandidate, 'bug3'), true);
  });

  it('classifies recent sessions by agent instead of raw model id', () => {
    assert.strictEqual(getRecentSessionAgentType({ agent: 'codex', model: 'fake-model' }), 'codex');
    assert.strictEqual(getRecentSessionAgentType({ model: 'gpt-4o-mini' }), 'shell');
    assert.strictEqual(getRecentSessionAgentType({ cmd: 'opencode run .' }), 'opencode');
    assert.strictEqual(normalizeRecentAgentType('claude-code'), 'claude');
    assert.strictEqual(getRecentSessionAgentType({ agent: 'cursor' }), 'cursor');
    assert.strictEqual(normalizeRecentAgentType('cursor-agent'), 'cursor');
    assert.strictEqual(recentAgentFilterLabel('memda'), 'Memda');
  });

  it('ignores the legacy model filter when applying sidebar filters', () => {
    const filtered = filterRecentSessionsForSidebar(sessions, {
      emptyMode: 'exclude',
      project: '/repo',
      model: 'gpt-5.5',
    });

    assert.deepStrictEqual(filtered.map(s => s.sessionId), ['non-empty', 'other-agent', 'ctm']);
  });

  it('uses linked agent_sessions for agent classification and filtering', () => {
    const row = {
      sessionId: 'ctm-owner',
      isEmpty: false,
      project: '/repo',
      agentSessions: [
        { agentSessionId: 'codex-thread-1', provider: 'codex' },
        { agentSessionId: 'claude-thread-1', provider: 'claude' },
      ],
    };

    assert.deepStrictEqual(getRecentSessionAgentTypes(row), ['codex', 'claude']);
    assert.strictEqual(getRecentSessionAgentType(row), 'codex');
    assert.deepStrictEqual(
      filterRecentSessionsForSidebar([row], { emptyMode: 'exclude', agent: 'claude' }).map(s => s.sessionId),
      ['ctm-owner']
    );
  });

  it('keeps Claude Desktop transcripts out of the Claude Code filter', () => {
    const row = {
      sessionId: 'desktop-transcript',
      isEmpty: false,
      projectEntry: 'claude-desktop',
      agent: 'claude-desktop',
      agentSessions: [
        { agentSessionId: 'desktop-thread', provider: 'claude' },
      ],
    };

    assert.deepStrictEqual(getRecentSessionAgentTypes(row), ['claude-desktop']);
    assert.deepStrictEqual(
      filterRecentSessionsForSidebar([row], { emptyMode: 'exclude', agent: 'claude' }).map(s => s.sessionId),
      []
    );
    assert.deepStrictEqual(
      filterRecentSessionsForSidebar([row], { emptyMode: 'exclude', agent: 'claude-desktop' }).map(s => s.sessionId),
      ['desktop-transcript']
    );
  });
});

describe('buildIdMatchResults', () => {
  const sessions = [
    {
      sessionId: 'agent-1111',
      provisionalId: 'ctm-aaaa',
      agentSessionId: 'agent-1111',
      modifiedAt: '2026-04-25T12:00:00.000Z',
      firstMessage: 'first',
      project: '/tmp/a',
    },
    {
      sessionId: 'agent-2222',
      provisionalId: 'ctm-bbbb',
      agentSessionId: 'agent-2222',
      modifiedAt: '2026-04-25T11:00:00.000Z',
      firstMessage: 'second',
      project: '/tmp/b',
    },
  ];

  it('returns ctm id matches for exact queries', () => {
    const results = buildIdMatchResults(sessions, 'ctm-aaaa');
    assert.strictEqual(results[0].sessionId, 'agent-1111');
    assert.strictEqual(results[0]._matchField, 'session_id');
  });

  it('returns agent id matches for exact queries and nothing for a fragment', () => {
    const results = buildIdMatchResults(sessions, 'agent-2222');
    assert.strictEqual(results[0].sessionId, 'agent-2222');
    assert.strictEqual(results[0]._idGrade, 'exact');
    assert.deepStrictEqual(buildIdMatchResults(sessions, '22'), []);
  });

  it('returns direct id matches for quoted CTM session URLs', () => {
    const id = '5e551477-5e55-4b42-8416-61676dc09cec';
    const results = buildIdMatchResults([
      {
        sessionId: id,
        provisionalId: id,
        modifiedAt: '2026-04-25T12:00:00.000Z',
        firstMessage: 'target',
        project: '/tmp/a',
      },
    ], `"http://localhost:3456/#session=${id}"`);
    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].sessionId, id);
    assert.strictEqual(results[0]._matchField, 'session_id');
  });

  it('sorts stronger matches ahead of weaker ones', () => {
    // Score sorts before recency: A is newer, yet B's exact hit on '111111'
    // outranks A's prefix hit on '111111-aaaa'.
    const results = buildIdMatchResults([
      { sessionId: '111111-aaaa', modifiedAt: '2026-04-26T12:00:00.000Z' },
      { sessionId: 'agent-2222', agentSessionId: '111111', modifiedAt: '2026-04-25T12:00:00.000Z' },
    ], '111111');
    assert.strictEqual(results.length, 2);
    assert.strictEqual(results[0].sessionId, 'agent-2222');
    assert.strictEqual(results[0]._idGrade, 'exact');
    assert.strictEqual(results[1].sessionId, '111111-aaaa');
    assert.strictEqual(results[1]._idGrade, 'prefix');
  });
});

describe('activeSessionMatchesQuery', () => {
  const row = {
    label: 'Refactor auth module',
    branch: 'ctm/fix-login',
    agentType: 'codex',
    agentLabel: 'Codex',
    statusText: 'Needs You',
    statusLabel: 'Needs You',
  };

  it('matches every row for an empty / whitespace / nullish query', () => {
    for (const q of ['', '   ', null, undefined]) {
      assert.strictEqual(activeSessionMatchesQuery(row, q), true, `empty-ish: ${JSON.stringify(q)}`);
    }
  });

  it('matches on the title substring, case-insensitively', () => {
    assert.strictEqual(activeSessionMatchesQuery(row, 'auth'), true);
    assert.strictEqual(activeSessionMatchesQuery(row, 'AUTH'), true);
    assert.strictEqual(activeSessionMatchesQuery(row, 'refactor auth'), true);
  });

  it('matches on a branch fragment', () => {
    assert.strictEqual(activeSessionMatchesQuery(row, 'fix-login'), true);
    assert.strictEqual(activeSessionMatchesQuery(row, 'ctm/'), true);
  });

  it('matches on agent type and on the friendly agent label', () => {
    assert.strictEqual(activeSessionMatchesQuery(row, 'codex'), true);
    // The friendly label is the ONE brand-bearing literal here, so the query is derived from it
    // rather than written out: a bare literal query could stop being a prefix of the label it is
    // meant to match. Same behaviour either way -- a prefix of the friendly label matches.
    const label = 'Memda';
    const internalType = label.replace(/-/g, '').toLowerCase();
    assert.strictEqual(
      activeSessionMatchesQuery({ ...row, agentType: internalType, agentLabel: label }, label.slice(0, 4).toLowerCase()),
      true
    );
  });

  it('matches on the status word', () => {
    assert.strictEqual(activeSessionMatchesQuery(row, 'needs'), true);
    assert.strictEqual(activeSessionMatchesQuery({ ...row, statusText: 'Idle', statusLabel: 'Idle' }, 'idle'), true);
  });

  it('returns false when nothing matches', () => {
    assert.strictEqual(activeSessionMatchesQuery(row, 'zzzznope'), false);
  });

  it('tolerates missing / partial fields without throwing', () => {
    assert.strictEqual(activeSessionMatchesQuery({ label: 'wall' }, 'wall'), true);
    assert.strictEqual(activeSessionMatchesQuery({}, 'wall'), false);
    assert.strictEqual(activeSessionMatchesQuery(null, 'wall'), false);
    assert.strictEqual(activeSessionMatchesQuery(null, ''), true);
  });
});

// Client subordination: compositeRecentSearchScore no longer takes
// query/title/baseScore — it consumes the server- (or searchRelevance()-)
// computed `relevance` directly, and only adds recency + active bonuses that
// stay inside one title grade. recentRankTitleBonus is deleted entirely.
describe('compositeRecentSearchScore', () => {
  const NOW = 1_700_000_000_000; // fixed clock for deterministic recency math
  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;

  it('(a) sums relevance + recency bucket + active bonus exactly', () => {
    const score = compositeRecentSearchScore({
      relevance: 0.9,
      updatedAtMs: NOW - 1000,
      isActive: true,
      nowMs: NOW,
    });
    assert.strictEqual(score, 0.9 + 0.05 + 0.03);
  });

  it('decays the recency bonus monotonically as a session ages', () => {
    const base = { relevance: 0.5, isActive: false, nowMs: NOW };
    const fresh = compositeRecentSearchScore({ ...base, updatedAtMs: NOW - 1 * MIN });
    const hour = compositeRecentSearchScore({ ...base, updatedAtMs: NOW - 1 * HOUR });
    const day = compositeRecentSearchScore({ ...base, updatedAtMs: NOW - 2 * DAY });
    const ancient = compositeRecentSearchScore({ ...base, updatedAtMs: NOW - 60 * DAY });
    assert.ok(fresh > hour && hour > day && day > ancient);
  });

  it('adds an active bonus for live tabs', () => {
    const common = { relevance: 0.5, updatedAtMs: NOW - HOUR, nowMs: NOW };
    const active = compositeRecentSearchScore({ ...common, isActive: true });
    const inactive = compositeRecentSearchScore({ ...common, isActive: false });
    assert.ok(active > inactive);
  });

  it('is safe with missing / non-numeric fields', () => {
    assert.strictEqual(typeof compositeRecentSearchScore({ relevance: 0.5, nowMs: NOW }), 'number');
    assert.strictEqual(typeof compositeRecentSearchScore({}), 'number');
    assert.ok(compositeRecentSearchScore({ relevance: 0.05 }) >= 0.05);
  });

  it('(d) recentRankTitleBonus is deleted — no longer exported', () => {
    const utils = require('../public/js/session-search-utils.js');
    assert.strictEqual(typeof utils.recentRankTitleBonus, 'undefined');
  });
});

describe('compareRecentSearchHits — grade rank dominates rankScore within a tier', () => {
  it('(b) a same-tier stem-exact row sorts before a word row even with a lower _rankScore', () => {
    const rows = [
      { sessionId: 'word-row', _tier: 90, _titleGrade: 'word', _rankScore: 5 },
      { sessionId: 'stem-exact-row', _tier: 90, _titleGrade: 'stem-exact', _rankScore: 0.01 },
    ];
    assert.deepStrictEqual(
      [...rows].sort(compareRecentSearchHits).map(row => row.sessionId),
      ['stem-exact-row', 'word-row'],
    );
  });

  it('(c) inside the same grade, a newer/active row sorts first', () => {
    const rows = [
      { sessionId: 'stale-inactive', _tier: 90, _titleGrade: 'word', _rankScore: 0.6 },
      { sessionId: 'fresh-active', _tier: 90, _titleGrade: 'word', _rankScore: 0.6 + 0.05 + 0.03 },
    ];
    assert.deepStrictEqual(
      [...rows].sort(compareRecentSearchHits).map(row => row.sessionId),
      ['fresh-active', 'stale-inactive'],
    );
  });

  it('a local-only open tab exact-title match (tier 95, grade exact) sorts above a server tier-94 row', () => {
    const rows = [
      { sessionId: 'server-title-word', _tier: 94, _titleGrade: 'word', _rankScore: 0.79 },
      { sessionId: 'local-open-tab-exact', _tier: 95, _titleGrade: 'exact', _rankScore: 1.19 },
    ];
    assert.deepStrictEqual(
      [...rows].sort(compareRecentSearchHits).map(row => row.sessionId),
      ['local-open-tab-exact', 'server-title-word'],
    );
  });
});

describe('id is a keyword field (name-first ranking)', () => {
  const UUID = '5e553417-5e55-447b-8d1b-5c2e524d6d99';
  const owner = { sessionId: UUID, agentSessionId: `memda-${UUID}` };

  it('non-id-shaped queries and mid-id fragments score 0', () => {
    for (const q of ['memda', 'wall', '2026', 'be', 'add', 'e2e', '447b-8d1b']) {
      assert.strictEqual(scoreSessionIdMatch(owner, q), 0, q);
      assert.strictEqual(sessionMatchesRecentSearchQuery(owner, q, ''), false, `recent-search admits ${q}`);
    }
  });

  it('id-shaped prefixes of >= 6 hex chars score 90; 5 chars score 0', () => {
    for (const q of ['5e5534', '5e553417-5e55', 'memda-5e553417']) {
      assert.strictEqual(scoreSessionIdMatch(owner, q), 90, q);
      assert.strictEqual(sessionIdMatchGrade(owner, q), ID_GRADE.PREFIX, q);
    }
    assert.strictEqual(scoreSessionIdMatch(owner, '5e553'), 0);
  });

  it('full ids, labelled ids, URLs and typed-in non-hex ids score 120', () => {
    assert.strictEqual(scoreSessionIdMatch(owner, UUID), 120);
    assert.strictEqual(scoreSessionIdMatch(owner, `memda-${UUID}`), 120);
    assert.strictEqual(scoreSessionIdMatch(owner, `http://localhost:3456/#session=${UUID}`), 120);
    assert.strictEqual(scoreSessionIdMatch({ sessionId: 'agent-1111' }, 'agent-1111'), 120);
  });

  it('every query carrying a full UUID grades exact, never prefix, for that id', () => {
    const queries = [
      UUID,
      UUID.toUpperCase(),
      `memda-${UUID}`,
      `session=${UUID}`,
      `#session=${UUID}`,
      `review=${UUID}`,
      `http://localhost:3456/#session=${UUID}`,
      `"http://localhost:3456/?review=${UUID}"`,
    ];
    for (const q of queries) {
      assert.ok(parseSessionIdentityQuery(q).sessionIds.length > 0, `no id extracted from ${q}`);
      assert.strictEqual(sessionIdMatchGrade({ sessionId: UUID }, q), ID_GRADE.EXACT, q);
      assert.notStrictEqual(sessionIdMatchGrade({ sessionId: UUID }, q), ID_GRADE.PREFIX, q);
    }
    assert.strictEqual(isIdShapedQuery(`http://localhost:3456/#session=${UUID}`), false);
  });

  it('an exact-name hit beats an id-prefix hit through fusion (tier 95, field title)', () => {
    const title = {
      sessionId: UUID,
      _matchField: 'title',
      _matchSnippet: '5e5534',
      _isExactTitle: true,
      _titleMatchClass: 'exact',
    };
    const [idHit] = buildIdMatchResults([owner], '5e5534');
    assert.strictEqual(idHit._idGrade, 'prefix');
    assert.strictEqual(sessionSearchTier(idHit), 93);
    for (const sources of [
      [{ name: 'like', items: [title] }, { name: 'id', items: [idHit] }],
      [{ name: 'id', items: [idHit] }, { name: 'like', items: [title] }],
    ]) {
      const { results } = fuseSessionSearchSources({ sources, opts: { limit: 10, tiered: true } });
      assert.strictEqual(results.length, 1);
      assert.strictEqual(results[0]._matchField, 'title');
      assert.strictEqual(results[0]._tier, 95);
    }
  });
});

describe('rankLocalSessionHits', () => {
  const NOW = Date.parse('2026-10-03T12:00:00Z');
  const hoursAgo = (h) => new Date(NOW - h * 3600 * 1000).toISOString();
  const row = (sessionId, extra = {}) => ({
    sessionId, title: '', aiTitle: '', firstMessage: '', project: '', gitBranch: '', modifiedAt: hoursAgo(1), ...extra,
  });
  const ids = (rows) => rows.map((r) => r.sessionId);
  const mixed = [
    row('aaaaaaaa-0000-4000-8000-000000000001', { aiTitle: 'memda main' }),
    row('aaaaaaaa-0000-4000-8000-000000000002', { firstMessage: 'fix the memda bug' }),
    row('aaaaaaaa-0000-4000-8000-000000000003', { project: '/Users/example-x/memda' }),
    row('aaaaaaaa-0000-4000-8000-000000000004', { aiTitle: 'unrelated work' }),
    row('9dbe3500-0000-4000-8000-000000000005', { aiTitle: 'other' }),
    row('aaaaaaaa-0000-4000-8000-000000000006', { gitBranch: 'feature/memda-x' }),
  ];

  it('an empty or whitespace query returns a shallow copy in input order with the same row objects', () => {
    for (const q of ['', '   ', null, undefined]) {
      const out = rankLocalSessionHits(mixed, q);
      assert.notStrictEqual(out, mixed);
      assert.strictEqual(out.length, mixed.length);
      out.forEach((r, i) => assert.strictEqual(r, mixed[i]));
    }
  });

  it('membership equals the sessionMatchesRecentSearchQuery filter', () => {
    for (const q of ['memda', 'unrelated', '9dbe35', 'zzzzzz', 'feature']) {
      const expected = mixed.filter((r) => sessionMatchesRecentSearchQuery(r, q, '')).map((r) => r.sessionId).sort();
      assert.deepStrictEqual(ids(rankLocalSessionHits(mixed, q, { nowMs: NOW })).sort(), expected, q);
    }
    const label = (r) => (r.sessionId.endsWith('4') ? 'memda tab' : '');
    const withLabel = ids(rankLocalSessionHits(mixed, 'memda', { activeLabel: label, nowMs: NOW }));
    assert.ok(withLabel.includes('aaaaaaaa-0000-4000-8000-000000000004'));
  });

  it('does not mutate input rows', () => {
    const rows = mixed.map((r) => ({ ...r }));
    const snapshot = JSON.stringify(rows);
    const out = rankLocalSessionHits(rows, 'memda', { nowMs: NOW });
    assert.strictEqual(JSON.stringify(rows), snapshot);
    out.forEach((r) => assert.ok(!rows.includes(r)));
    assert.ok(out.every((r) => Number.isFinite(r._tier) && Number.isFinite(r._rankScore)));
  });

  it('a named older session ranks above ten newer sessions that merely contain the word', () => {
    const catalog = [];
    for (let i = 0; i < 5; i++) catalog.push(row(`bbbbbbbb-0000-4000-8000-00000000000${i}`, { firstMessage: 'look at memda logs', modifiedAt: hoursAgo(i) }));
    for (let i = 5; i < 10; i++) catalog.push(row(`bbbbbbbb-0000-4000-8000-00000000000${i}`, { project: '/Users/example-x/memda-tools', modifiedAt: hoursAgo(i - 5) }));
    const named = row('cccccccc-0000-4000-8000-000000000000', { aiTitle: 'memda', modifiedAt: hoursAgo(24 * 30) });
    const out = rankLocalSessionHits([...catalog, named], 'memda', { nowMs: NOW });
    assert.strictEqual(out.length, 11);
    assert.strictEqual(out[0].sessionId, named.sessionId);
  });

  it('orders exact name > word > substring > firstMessage > path', () => {
    const catalog = [
      row('d0000000-0000-4000-8000-000000000005', { project: '/Users/example-x/memda' }),
      row('d0000000-0000-4000-8000-000000000004', { firstMessage: 'about memda' }),
      row('d0000000-0000-4000-8000-000000000003', { aiTitle: 'rewallet notes memdaish' }),
      row('d0000000-0000-4000-8000-000000000002', { aiTitle: 'fix the memda loop' }),
      row('d0000000-0000-4000-8000-000000000001', { aiTitle: 'memda' }),
    ];
    const out = ids(rankLocalSessionHits(catalog, 'memda', { nowMs: NOW }));
    assert.deepStrictEqual(out.slice(0, 2), ['d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000002']);
    assert.strictEqual(out[2], 'd0000000-0000-4000-8000-000000000003');
    assert.deepStrictEqual(out.slice(3), ['d0000000-0000-4000-8000-000000000004', 'd0000000-0000-4000-8000-000000000005']);
  });

  it('a live session wins ties among equal names', () => {
    const a = row('e0000000-0000-4000-8000-00000000000a', { aiTitle: 'memda', modifiedAt: hoursAgo(1) });
    const b = row('e0000000-0000-4000-8000-00000000000b', { aiTitle: 'memda', modifiedAt: hoursAgo(1) });
    const live = (r) => r.sessionId === b.sessionId;
    assert.deepStrictEqual(ids(rankLocalSessionHits([a, b], 'memda', { nowMs: NOW, isLive: live })), [b.sessionId, a.sessionId]);
    assert.deepStrictEqual(ids(rankLocalSessionHits([b, a], 'memda', { nowMs: NOW })), [a.sessionId, b.sessionId]);
  });

  it('a 6+ hex id prefix ranks the id owner at tier 93, below an exact name', () => {
    const owner = row('9dbe3500-0000-4000-8000-000000000005', { aiTitle: 'other' });
    const exactName = row('f0000000-0000-4000-8000-000000000001', { aiTitle: '9dbe35' });
    const out = rankLocalSessionHits([owner, exactName], '9dbe35', { nowMs: NOW });
    assert.deepStrictEqual(ids(out), [exactName.sessionId, owner.sessionId]);
    assert.strictEqual(out[1]._tier, 93);
    assert.strictEqual(out[1]._matchField, 'session_id');
    assert.strictEqual(out[1]._idGrade, 'prefix');
    assert.ok(out[1]._matchSnippet.includes('9dbe3500'));
  });

  it('local order equals the order the same catalog gets as server rows scored like performServerSearch', () => {
    // Catalog restricted to title / id / path matches: server message-source
    // relevance is invisible to the local path by design.
    const catalog = [
      row('11111111-aaaa-4000-8000-000000000001', { aiTitle: 'memda', modifiedAt: hoursAgo(500) }),
      row('11111111-aaaa-4000-8000-000000000002', { aiTitle: 'memda', modifiedAt: hoursAgo(2) }),
      row('11111111-aaaa-4000-8000-000000000003', { aiTitle: 'memda main loop', modifiedAt: hoursAgo(30) }),
      row('11111111-aaaa-4000-8000-000000000004', { aiTitle: 'fix memda', modifiedAt: hoursAgo(1) }),
      row('11111111-aaaa-4000-8000-000000000005', { aiTitle: 'rememda', modifiedAt: hoursAgo(3) }),
      row('11111111-aaaa-4000-8000-000000000006', { firstMessage: 'memda please', modifiedAt: hoursAgo(1) }),
      row('11111111-aaaa-4000-8000-000000000007', { project: '/Users/example-x/memda', modifiedAt: hoursAgo(0.5) }),
      row('11111111-aaaa-4000-8000-000000000008', { gitBranch: 'memda/x', modifiedAt: hoursAgo(5) }),
      row('9dbe3500-aaaa-4000-8000-000000000009', { aiTitle: 'zzz', modifiedAt: hoursAgo(4) }),
      row('9dbe3501-aaaa-4000-8000-00000000000a', { aiTitle: 'zzz', modifiedAt: hoursAgo(6) }),
      row('22222222-aaaa-4000-8000-00000000000b', { aiTitle: 'main branch', project: '/Users/example-x/main', modifiedAt: hoursAgo(9) }),
      row('22222222-aaaa-4000-8000-00000000000c', { aiTitle: 'Main', modifiedAt: hoursAgo(90) }),
    ];
    const live = new Set(['11111111-aaaa-4000-8000-000000000003', '22222222-aaaa-4000-8000-00000000000b']);
    const isLive = (r) => live.has(r.sessionId);
    for (const query of ['memda', 'main', '9dbe35', 'memda main', 'zzz', 'branch']) {
      const local = rankLocalSessionHits(catalog, query, { nowMs: NOW, isLive });
      const idRows = buildIdMatchResults(catalog, query);
      const idSet = new Set(idRows.map((r) => r.sessionId));
      const likeRows = [];
      for (const r of catalog) {
        if (idSet.has(r.sessionId) || !sessionMatchesRecentSearchQuery(r, query, '')) continue;
        likeRows.push({ ...r, id: r.sessionId, ...classifyLocalSearchMatch(r, query, '', {}) });
      }
      const { results } = fuseSessionSearchSources({
        sources: [{ name: 'like', items: likeRows }, { name: 'id', items: idRows }],
        opts: { limit: 50, tiered: true, isLive: (id) => live.has(id) },
      });
      for (const item of results) {
        item._updatedAtMs = Date.parse(item.modifiedAt);
        item._rankScore = compositeRecentSearchScore({
          relevance: searchRelevance(item, null),
          updatedAtMs: item._updatedAtMs,
          isActive: live.has(item.sessionId),
          nowMs: NOW,
        });
      }
      results.sort(compareRecentSearchHits);
      assert.deepStrictEqual(ids(local), ids(results), `surface parity for "${query}"`);
      assert.ok(local.length > 0, query);
    }
  });

  it('the sidebar filter, palette and server-merge paths all call rankLocalSessionHits', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const body = (name) => {
      const m = new RegExp(`\\n(?:async )?function ${name}\\(`).exec(html);
      assert.ok(m, `${name} not found`);
      const rest = html.slice(m.index + 1);
      const end = rest.slice(1).search(/\n(?:async )?function \w+\(/);
      return end < 0 ? rest : rest.slice(0, end + 1);
    };
    for (const name of ['renderFilteredSessions', 'searchSessionPalette', 'performServerSearch']) {
      assert.match(body(name), /rankLocalSessionHits\(/, `${name} must rank through rankLocalSessionHits`);
    }
    // The degraded fallback reaches the ranked sidebar branch via renderFilteredSessions.
    assert.match(body('showSearchDegradedFallback'), /renderFilteredSessions\(\)/);
  });

  // Deterministic synthetic IDs and a fixed clock: the live slash-delimited
  // name must be admitted and classified as whole-word evidence so it ranks
  // second behind the exact name, and membership is asserted separately from
  // rank so a rank-only fix cannot hide a missing candidate.
  it('the live "idle resume/hung" name is admitted at word/tier 94 and ranks second', () => {
    const catalog = [
      row('5e5e0001-0000-4000-8000-000000000001', { aiTitle: 'resume', modifiedAt: hoursAgo(24 * 20) }),
      row('5e5e0002-0000-4000-8000-000000000002', { aiTitle: 'idle resume/hung', modifiedAt: hoursAgo(1) }),
      row('5e5e0003-0000-4000-8000-000000000003', { aiTitle: 'resume - providers', modifiedAt: hoursAgo(24 * 9) }),
      row('5e5e0004-0000-4000-8000-000000000004', { aiTitle: 'v2 resume authority', modifiedAt: hoursAgo(24 * 12) }),
      row('5e5e0005-0000-4000-8000-000000000005', {
        aiTitle: 'unrelated notes',
        firstMessage: 'resume the pipeline after the outage',
        modifiedAt: hoursAgo(2),
      }),
    ];
    const targetId = '5e5e0002-0000-4000-8000-000000000002';
    const out = rankLocalSessionHits(catalog, 'resume', {
      nowMs: NOW,
      isLive: (session) => session.sessionId === targetId,
    });

    // Membership is asserted on its own, before any rank claim.
    assert.deepStrictEqual(
      [...ids(out)].sort(),
      catalog.map((session) => session.sessionId).sort(),
      'every fixture row is admitted (the body-only decoy included)'
    );

    const target = out.find((hit) => hit.sessionId === targetId);
    assert.ok(target, 'the slash-delimited target is present in the ranked output');
    assert.strictEqual(target._titleGrade, TITLE_GRADE.WORD, 'target grade');
    assert.strictEqual(target._tier, 94, 'target tier');
    assert.strictEqual(target._matchField, 'title', 'target match field');

    const staleProviders = out.find((hit) => hit.sessionId === '5e5e0003-0000-4000-8000-000000000003');
    const staleV2 = out.find((hit) => hit.sessionId === '5e5e0004-0000-4000-8000-000000000004');
    for (const stale of [staleProviders, staleV2]) {
      assert.ok(stale, 'stale same-word fixture row is present');
      assert.strictEqual(stale._titleGrade, TITLE_GRADE.WORD, 'stale same-word grade');
      assert.strictEqual(stale._tier, 94, 'stale same-word tier');
    }
    assert.strictEqual(
      out.find((hit) => hit.sessionId === '5e5e0005-0000-4000-8000-000000000005')._tier,
      70,
      'body-only decoy stays below every title row'
    );

    assert.deepStrictEqual(ids(out), [
      '5e5e0001-0000-4000-8000-000000000001',
      targetId,
      '5e5e0003-0000-4000-8000-000000000003',
      '5e5e0004-0000-4000-8000-000000000004',
      '5e5e0005-0000-4000-8000-000000000005',
    ], 'desktop order: exact name, live slash name, stale same-word rows, body-only decoy');
  });
});

describe('computer filter on the Recent predicate', () => {
  it('sessionPassesRecentSidebarFilters honors the machine filter', () => {
  const rows = [{ id: 'l' }, { id: 'e', machine: '' }, { id: 'm', machine: 'm-laptop' }, { id: 's', machine: 'm-box-a' }];
  const ids = (f) => rows.filter((r) => sessionPassesRecentSidebarFilters(r, f)).map((r) => r.id);
  assert.deepStrictEqual(ids({ machine: 'm-laptop' }), ['m']);
  assert.deepStrictEqual(ids({ machine: '' }), ['l', 'e']);
  assert.deepStrictEqual(ids({ machine: null }), ['l', 'e', 'm', 's']);
  assert.deepStrictEqual(ids({}), ['l', 'e', 'm', 's']);
  assert.deepStrictEqual(ids({ machine: 'm-laptop', emptyMode: 'only' }), []);
});
});

// ---------------------------------------------------------------------------------------------
// The ONE desktop title renderer + the legacy fallback, loaded for real from
// public/js/core/session-selectors.js in a vm (a classic script with no module exports).
const vm = require('node:vm');
const SESSION_SELECTORS_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'session-selectors.js'), 'utf8');
function loadTitleHelpers() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SESSION_SELECTORS_SRC, sandbox, { filename: 'session-selectors.js' });
  // A top-level `const` (TITLE_SOURCE_LABEL) is a lexical binding, not a sandbox property, so read it
  // back through the same context.
  return {
    titleViewText: sandbox.titleViewText,
    legacyTitleView: sandbox.legacyTitleView,
    TITLE_SOURCE_LABEL: vm.runInContext('TITLE_SOURCE_LABEL', sandbox),
  };
}

describe('titleViewText — the one client title renderer', () => {
  const { titleViewText, legacyTitleView, TITLE_SOURCE_LABEL } = loadTitleHelpers();

  it('renders view.text, and view.base when grouped', () => {
    const view = { text: 'oss: fix pin test', base: 'fix pin test', prefix: 'oss: ', source: 'program', rank: 40, fallback: 'first prompt' };
    assert.strictEqual(titleViewText(view), 'oss: fix pin test');
    assert.strictEqual(titleViewText(view, { grouped: true }), 'fix pin test');
  });

  it('with titles off at rank <= 20 shows the first human message, not the AI name', () => {
    const view = { text: 'AI title', base: 'AI title', prefix: '', source: 'ai_title', rank: 20, fallback: 'the first prompt' };
    assert.strictEqual(titleViewText(view, { showTitles: false }), 'the first prompt');
    assert.strictEqual(titleViewText(view, { showTitles: true }), 'AI title');
  });

  it('a user name (rank 50) is never replaced by the fallback', () => {
    const view = { text: 'My rename', base: 'My rename', prefix: '', source: 'user', rank: 50, fallback: 'the first prompt' };
    assert.strictEqual(titleViewText(view, { showTitles: false }), 'My rename');
  });

  it('a missing view renders empty; a view with only a fallback renders the fallback', () => {
    assert.strictEqual(titleViewText(null), '');
    assert.strictEqual(titleViewText(undefined, { showTitles: false }), '');
    assert.strictEqual(titleViewText({ text: '', base: '', prefix: '', source: 'default', rank: 10, fallback: 'first prompt' }), 'first prompt');
  });

  it('legacyTitleView builds a view from displayTitle/title/aiTitle/userRenamed', () => {
    const v = legacyTitleView({ aiTitle: 'AI name', firstMessage: 'first prompt' });
    assert.strictEqual(v.source, 'ai_title');
    assert.strictEqual(v.rank, 20);
    assert.strictEqual(titleViewText(v), 'AI name');
    const u = legacyTitleView({ userRenamed: true, title: 'Mine', firstMessage: 'first prompt' });
    assert.strictEqual(u.source, 'user');
    assert.strictEqual(u.rank, 50);
    assert.strictEqual(titleViewText(u, { showTitles: false }), 'Mine');
    assert.strictEqual(legacyTitleView(null), null);
  });

  it('exposes a TITLE_SOURCE_LABEL for every rank source', () => {
    for (const source of ['user', 'program', 'provider_title', 'ai_title', 'default', '']) {
      assert.ok(TITLE_SOURCE_LABEL[source], `label for ${source}`);
    }
  });

  it('mergeRecentSessionMetadata keeps the higher-rank titleView, then the newer', () => {
    const ai = { sessionId: 'x', titleView: { text: 'AI', base: 'AI', prefix: '', source: 'ai_title', rank: 20, fallback: '' }, titleUpdatedAt: '2026-01-02T00:00:00Z' };
    const user = { sessionId: 'x', titleView: { text: 'Mine', base: 'Mine', prefix: '', source: 'user', rank: 50, fallback: '' }, titleUpdatedAt: '2026-01-01T00:00:00Z' };
    mergeRecentSessionMetadata(ai, user);
    assert.strictEqual(ai.titleView.text, 'Mine', 'rank 50 beats rank 20 even when older');
    const a = { sessionId: 'x', titleView: { text: 'old AI', base: 'old AI', prefix: '', source: 'ai_title', rank: 20, fallback: '' }, titleUpdatedAt: '2026-01-01T00:00:00Z' };
    const b = { sessionId: 'x', titleView: { text: 'new AI', base: 'new AI', prefix: '', source: 'ai_title', rank: 20, fallback: '' }, titleUpdatedAt: '2026-01-02T00:00:00Z' };
    mergeRecentSessionMetadata(a, b);
    assert.strictEqual(a.titleView.text, 'new AI', 'same rank: newer wins');
  });
});

// ---------------------------------------------------------------------------------------------
// The PHONE shows the same text for the same session. Its renderer is loaded for
// real (the titleView block of public/m/session-row.js — it used to be its own module) and the
// real row template is executed against it — not grepped — so the two renderers cannot drift apart.
const phoneRow = require('../public/m/session-row.js');
const PHONE_TITLE_VIEW = phoneRow.titleView;

/** The phone row's dependency surface, reduced to the contract the title line needs. */
function phoneRowDeps() {
  const esc = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return {
    state: { activeSession: null },
    cardBucket: (card) => card.bucket,
    cardDisplayBucket: (card) => card.bucket,
    verdictChipForCard: () => '',
    projectLeaf: () => '',
    relativeAgeText: () => '',
    esc,
    RAIL_FOR_BUCKET: { running: 'running', needs_you: 'needs_user', recent: 'continue_later', inactive: 'exited' },
    pinButton: () => '',
    cardModelChip: () => '',
    phoneMachineChip: () => '',
    sessionDiffMark: () => '',
    sessionLandingMark: () => '',
    renderHomeSearchMatch: () => '',
  };
}

describe('phone parity — one session, one rendered title', () => {
  const { titleViewText: phoneTitleViewText } = PHONE_TITLE_VIEW;
  const { titleViewText } = loadTitleHelpers();

  it('the phone renderer is the desktop renderer: same text for the same view, every option', () => {
    const views = [
      { text: 'oss: fix pin test', base: 'fix pin test', prefix: 'oss: ', source: 'program', rank: 40, fallback: 'do the pin thing' },
      { text: 'Named by me', base: 'Named by me', prefix: '', source: 'user', rank: 50, fallback: 'first prompt' },
      { text: 'AI name', base: 'AI name', prefix: '', source: 'ai_title', rank: 20, fallback: 'first prompt' },
      { text: '', base: '', prefix: '', source: 'default', rank: 10, fallback: 'first prompt' },
      null,
    ];
    for (const view of views) {
      for (const opts of [undefined, { showTitles: true }, { showTitles: false }, { grouped: true }]) {
        assert.strictEqual(phoneTitleViewText(view, opts), titleViewText(view, opts),
          `phone and desktop must agree for ${JSON.stringify(view)} / ${JSON.stringify(opts)}`);
      }
    }
    // The program-prefixed session: program prefix in the row, base in the grouped row.
    const view = views[0];
    assert.strictEqual(phoneTitleViewText(view), 'oss: fix pin test');
    assert.strictEqual(phoneTitleViewText(view, { grouped: true }), 'fix pin test');
  });

  it('the real phone row draws the titleView text, and the cached legacy shape for an old payload', () => {
    const row = phoneRow.createSessionRow(phoneRowDeps());
    const card = {
      id: 'parity-1', sessionId: 'parity-1', bucket: 'recent',
      titleView: { text: 'oss: fix pin test', base: 'fix pin test', prefix: 'oss: ', source: 'program', rank: 40, fallback: 'do the pin thing' },
    };
    assert.ok(row(card, {}).includes('>oss: fix pin test</span>'),
      'the phone row renders exactly what the desktop renderer returns');
    // An old cached card (no titleView) still renders through the ONE legacy reader.
    const legacy = row({ id: 'parity-2', sessionId: 'parity-2', bucket: 'recent', title: 'Old name', userRenamed: true }, {});
    assert.ok(legacy.includes('>Old name</span>'), 'a titleView-less card renders its legacy user title');
  });

  it('the phone group sheet names a member through the same renderer', () => {
    const groups = require('../public/m/session-groups.js');
    const card = {
      id: 'parity-3', sessionId: 'parity-3', bucket: 'recent',
      titleView: { text: 'oss: fix pin test', base: 'fix pin test', prefix: 'oss: ', source: 'program', rank: 40, fallback: 'do the pin thing' },
    };
    assert.strictEqual(groups.defaultGroupName(card), 'oss: fix pin test',
      'the created group is named from titleViewText, not a title/aiTitle chain');
  });
});
