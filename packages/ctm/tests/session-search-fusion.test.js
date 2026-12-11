'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  fuseSessionSearchSources,
  groupMessageResults,
  mergeSearchResultItem,
} = require('../lib/session-search-fusion');
const SessionSearchUtils = require('../public/js/session-search-utils');
const corpus = require('./fixtures/session-search-payload.json');

function source(name, items, synthesize) {
  return { name, items, ...(synthesize ? { synthesize } : {}) };
}

test('legacy fusion captures the memda main known-item regression', () => {
  const bodyHit = {
    sessionId: 'memda-coding',
    title: 'memda coding',
    _matchField: 'message',
    _matchSnippet: 'merged the memda branch to main',
    _messageStrong: true,
    _messageSnippet: {
      role: 'user',
      rank: 0,
      snippet: 'merged the memda branch to main',
      termHits: 2,
      _messageStrong: true,
    },
  };
  const titleHit = {
    sessionId: 'memda-main',
    title: 'memda main',
    _matchField: 'title',
    _matchSnippet: 'memda main',
    _isExactTitle: true,
    _likeScore: 20,
  };

  const { results } = fuseSessionSearchSources({
    sources: [
      source('analysisFts', []),
      source('vector', []),
      source('message', [bodyHit], () => ({
        sessionId: bodyHit.sessionId,
        title: bodyHit.title,
      })),
      source('events', []),
      source('reference', []),
      source('id', []),
      source('like', [titleHit]),
    ],
    plan: { terms: ['memda', 'main'] },
    opts: { limit: 10, tiered: false },
  });

  assert.deepEqual(results.map((item) => item.sessionId), ['memda-coding', 'memda-main']);
});

test('legacy fusion preserves message-only synthesis and diagnostics', () => {
  const message = {
    sessionId: 'message-only',
    _matchField: 'message',
    _matchSnippet: 'find this prompt',
    _messageSnippet: {
      role: 'user',
      rank: 0,
      snippet: 'find this prompt',
      termHits: 3,
      _messageStrong: true,
    },
  };

  const { results, diagnostics } = fuseSessionSearchSources({
    sources: [
      source('message', [message], (id) => ({
        sessionId: id,
        title: 'Recovered from metadata',
      })),
    ],
    plan: { terms: ['find', 'this', 'prompt'] },
    opts: { limit: 10, tiered: false },
  });

  assert.equal(results[0].title, 'Recovered from metadata');
  assert.equal(results[0]._matchField, 'message');
  assert.equal(results[0]._messageSnippet.snippet, 'find this prompt');
  assert.deepEqual(diagnostics.perSource, { message: 1 });
});

test('mergeSearchResultItem preserves the strongest attribution and message snippet', () => {
  const exactTitle = {
    sessionId: 'same',
    source: 'like',
    _matchField: 'title',
    _matchSnippet: 'memda main',
    _isExactTitle: true,
  };
  const analysis = {
    sessionId: 'same',
    title: 'Analysis title',
    _matchField: 'summary',
    _matchSnippet: 'mentioned memda main',
  };
  const message = {
    sessionId: 'same',
    _matchField: 'message',
    _matchSnippet: 'message match',
    _messageStrong: true,
    _messageSnippet: { snippet: 'message match' },
  };

  const withAnalysis = mergeSearchResultItem(exactTitle, analysis);
  const merged = mergeSearchResultItem(withAnalysis, message);

  assert.equal(merged._matchField, 'title');
  assert.equal(merged._matchSnippet, 'memda main');
  assert.equal(merged._isExactTitle, true);
  assert.equal(merged.source, 'like');
  assert.deepEqual(merged._messageSnippet, { snippet: 'message match' });
});

test('mergeSearchResultItem never leaks a losing title hit\'s relevance/grade onto the winner', () => {
  // A 'contains'/'prefix'/'partial' grade title sits at tier TITLE (90),
  // below REFERENCE (93) — this is the real case where a title hit loses a
  // merge, unlike 'word' (TITLE_WORD 94) which always outranks REFERENCE.
  const titleHit = {
    sessionId: 'same',
    _matchField: 'title',
    _matchSnippet: 'contains hit',
    _titleGrade: 'contains',
    _titleCoverage: 0.5,
    _titlePosition: 1,
    _relevance: 0.34,
  };
  const referenceHit = {
    sessionId: 'same',
    _matchField: 'reference',
    _matchSnippet: 'https://ctm/review?session=same',
  };

  const winsAsExisting = mergeSearchResultItem(referenceHit, titleHit);
  assert.equal(winsAsExisting._matchField, 'reference');
  assert.equal(winsAsExisting._relevance, undefined);
  assert.equal(winsAsExisting._titleGrade, undefined);
  assert.equal(winsAsExisting._titleCoverage, undefined);
  assert.equal(winsAsExisting._titlePosition, undefined);

  const winsAsIncoming = mergeSearchResultItem(titleHit, referenceHit);
  assert.equal(winsAsIncoming._matchField, 'reference');
  assert.equal(winsAsIncoming._relevance, undefined);
  assert.equal(winsAsIncoming._titleGrade, undefined);
});

test('mergeSearchResultItem keeps a winning title hit\'s relevance/grade over a lower-tier field', () => {
  const titleHit = {
    sessionId: 'same',
    _matchField: 'title',
    _matchSnippet: 'contains hit',
    _titleGrade: 'contains',
    _titleCoverage: 0.5,
    _titlePosition: 1,
    _relevance: 0.34,
  };
  const pathHit = {
    sessionId: 'same',
    _matchField: 'project',
    _matchSnippet: 'ctm-ux-2',
  };

  const merged = mergeSearchResultItem(titleHit, pathHit);
  assert.equal(merged._matchField, 'title');
  assert.equal(merged._relevance, 0.34);
  assert.equal(merged._titleGrade, 'contains');
  assert.equal(merged._titleCoverage, 0.5);
  assert.equal(merged._titlePosition, 1);
});

test('an ungraded analysisFts title hit never outranks a graded LIKE title hit on the same session', () => {
  // Regression: analysisFts is the first fusion source and builds title hits
  // with _matchField:'title' but no grade. When a graded LIKE title hit for
  // the same session ties it on searchMatchFieldPriority (both TITLE tier),
  // the old winner-only merge kept the ungraded side's (absent) grade,
  // zeroing _relevance and sinking a session with MORE evidence below a
  // single-source competitor in the same tier.
  const s1Ungraded = {
    sessionId: 's1',
    title: 'auth flow',
    _matchField: 'title',
    _matchSnippet: 'auth flow',
  };
  const s1Graded = {
    sessionId: 's1',
    title: 'auth flow',
    _matchField: 'title',
    _matchSnippet: 'auth flow',
    _titleGrade: 'contains',
    _titleCoverage: 0.5,
    _titlePosition: 1,
    _relevance: 0.237,
  };
  const s2Graded = {
    sessionId: 's2',
    title: 'other auth thing',
    _matchField: 'title',
    _matchSnippet: 'other auth thing',
    _titleGrade: 'contains',
    _titleCoverage: 0.5,
    _titlePosition: 1,
    _relevance: 0.237,
  };

  const { results } = fuseSessionSearchSources({
    sources: [
      source('analysisFts', [s1Ungraded]),
      source('like', [s1Graded, s2Graded]),
    ],
    plan: { terms: ['auth'] },
    opts: { limit: 10 },
  });

  assert.deepEqual(results.map(item => item.sessionId), ['s1', 's2']);
  assert.equal(results[0]._titleGrade, 'contains');
  assert.ok(Math.abs(results[0]._relevance - 0.237) < 1e-9);
});

test('tiered fusion fixes the memda main known-item regression while rollback stays legacy', () => {
  const bodyHit = {
    sessionId: 'memda-coding',
    _matchField: 'message',
    _matchSnippet: 'merged the memda branch to main',
    _messageStrong: true,
    _messageSnippet: { role: 'user', rank: 0, snippet: 'memda main', termHits: 2, _messageStrong: true },
  };
  const titleHit = {
    sessionId: 'memda-main',
    _matchField: 'title',
    _matchSnippet: 'memda main',
    _isExactTitle: true,
    _titleMatchClass: 'exact',
    _likeScore: 20,
  };
  const sources = [
    source('analysisFts', []),
    source('vector', []),
    source('message', [bodyHit], id => ({ sessionId: id, title: 'memda coding' })),
    source('events', []),
    source('reference', []),
    source('id', []),
    source('like', [titleHit]),
  ];

  const tiered = fuseSessionSearchSources({
    sources,
    plan: { terms: ['memda', 'main'] },
    opts: { limit: 10, tiered: true },
  });
  const rollback = fuseSessionSearchSources({
    sources,
    plan: { terms: ['memda', 'main'] },
    opts: { limit: 10, tiered: false },
  });

  assert.deepEqual(tiered.results.map(item => item.sessionId), ['memda-main', 'memda-coding']);
  assert.deepEqual(tiered.results.map(item => item._tier), [95, 92]);
  assert.deepEqual(rollback.results.map(item => item.sessionId), ['memda-coding', 'memda-main']);
});

test('tiered fusion merges every source without losing exact-title attribution', () => {
  const title = {
    sessionId: 'same',
    _matchField: 'title',
    _matchSnippet: 'exact title',
    _isExactTitle: true,
    _titleMatchClass: 'exact',
  };
  const analysis = {
    sessionId: 'same',
    source: 'analysisFts',
    _matchField: 'summary',
    _matchSnippet: 'analysis text',
  };
  const id = {
    sessionId: 'same',
    _score: 120,
    _matchField: 'session_id',
    _matchSnippet: 'same',
  };
  const { results } = fuseSessionSearchSources({
    sources: [
      source('like', [title]),
      source('analysisFts', [analysis]),
      source('id', [id]),
    ],
    opts: { limit: 10, tiered: true },
  });

  assert.equal(results[0]._tier, 100);
  assert.equal(results[0]._matchField, 'session_id');
  assert.equal(results[0]._isExactTitle, true);
  assert.equal(results[0]._titleMatchClass, 'exact');
});

test('groupMessageResults uses full-content term hits and does not consume rank for duplicates', () => {
  const canonicalize = value => value.startsWith('alias-') ? 'canonical' : value;
  const grouped = groupMessageResults([
    { session_id: 'alias-one', role: 'assistant', h_content: 'alpha', term_hits: 2 },
    { session_id: 'alias-two', role: 'assistant', h_content: 'alpha', term_hits: 2 },
    { session_id: 'second', role: 'user', h_content: 'alpha beta', term_hits: 2 },
  ], {
    canonicalize,
    plan: { terms: ['alpha', 'beta'] },
  });

  assert.equal(grouped.get('canonical').termHits, 2);
  assert.equal(grouped.get('canonical')._messageStrong, true);
  assert.equal(grouped.get('second').rank, 1);
});

test('the 100-row q=test corpus ranks the known-item target at 3 or better', () => {
  const query = 'test';
  const items = corpus.results.map((row) => {
    const grade = SessionSearchUtils.titleMatchGrade(row.title, query);
    const likeScore = 10
      + (row.firstMessageHasTerm ? 5 : 0)
      + (row.projectHasTerm ? 2 : 0)
      + (row.branchHasTerm ? 2 : 0);
    return {
      sessionId: row.sessionId,
      title: row.title,
      modifiedAt: row.modifiedAt,
      _matchField: 'title',
      _matchSnippet: row.title,
      _likeScore: likeScore,
      _titleGrade: grade.grade,
      _titleCoverage: grade.coverage,
      _titlePosition: grade.position,
      _relevance: grade.score,
      _titleMatchClass: SessionSearchUtils.titleMatchClass(row.title, query),
      _isExactTitle: grade.grade === 'exact' || grade.grade === 'stem-exact',
    };
  });

  const { results } = fuseSessionSearchSources({
    sources: [{ name: 'like', items }],
    plan: { terms: ['test'] },
    opts: { limit: 100 },
  });

  const targetRank = results.findIndex(item => item.sessionId === corpus.targetSessionId) + 1;
  assert.ok(targetRank > 0 && targetRank <= 3, `target ranked ${targetRank}`);

  const topTwoTitles = results.slice(0, 2).map(item => item.title.trim().toLowerCase());
  assert.deepEqual(topTwoTitles, ['test', 'test']);
});

// A
// slash-delimited title keeps its whole-word grade when its metadata row fuses
// with its own analysis row AND its own body hit (a separate body-only decoy
// row is retained beside it), whatever order the sources arrive in -- exactly
// one canonical row per session, the message snippet survives the merge, and an
// exact title still wins.
test('separator evidence survives metadata + analysis + message fusion in every source order', () => {
  const query = 'resume';
  const slashBodySnippet = 'resume the separator flow';
  const gradedTitleItem = (sessionId, title) => {
    const grade = SessionSearchUtils.titleMatchGrade(title, query);
    return {
      sessionId,
      title,
      modifiedAt: '2026-08-01T00:00:00Z',
      _matchField: 'title',
      _matchSnippet: title,
      _titleMatchClass: SessionSearchUtils.titleMatchClass(title, query),
      _isExactTitle: grade.grade === 'exact' || grade.grade === 'stem-exact',
      _titleGrade: grade.grade,
      _titleCoverage: grade.coverage,
      _titlePosition: grade.position,
      _relevance: grade.score,
    };
  };
  const bySource = {
    like: [gradedTitleItem('perm-exact', 'resume'), gradedTitleItem('perm-slash', 'idle resume/hung')],
    analysisFts: [{
      sessionId: 'perm-slash',
      source: 'analysisFts',
      modifiedAt: '2026-08-01T00:00:00Z',
      _matchField: 'title',
      _matchSnippet: 'idle resume/hung',
    }],
    message: [
      {
        sessionId: 'perm-slash',
        modifiedAt: '2026-08-01T00:00:00Z',
        _matchField: 'message',
        _matchSnippet: slashBodySnippet,
        _messageSnippet: { role: 'user', rank: 0, snippet: slashBodySnippet, termHits: 1, _messageStrong: false },
      },
      {
        sessionId: 'perm-body',
        modifiedAt: '2026-08-01T00:00:00Z',
        _matchField: 'message',
        _matchSnippet: 'resume the pipeline',
        _messageSnippet: {
          role: 'user',
          rank: 1,
          snippet: 'resume the pipeline',
          termHits: 1,
          _messageStrong: false,
        },
      },
    ],
  };
  const orders = [
    ['like', 'analysisFts', 'message'],
    ['like', 'message', 'analysisFts'],
    ['analysisFts', 'like', 'message'],
    ['analysisFts', 'message', 'like'],
    ['message', 'like', 'analysisFts'],
    ['message', 'analysisFts', 'like'],
  ];

  for (const order of orders) {
    const { results } = fuseSessionSearchSources({
      sources: order.map(name => source(
        name,
        bySource[name],
        name === 'message' ? id => ({ sessionId: id, title: 'unrelated decoy' }) : undefined,
      )),
      plan: { terms: ['resume'] },
      opts: { limit: 10, tiered: true },
    });
    const label = `source order ${order.join(' + ')}`;
    assert.deepEqual(
      results.map(item => [item.sessionId, item._tier, item._titleGrade, item._matchField]),
      [
        ['perm-exact', SessionSearchUtils.SEARCH_TIER.TITLE_EXACT, 'exact', 'title'],
        ['perm-slash', SessionSearchUtils.SEARCH_TIER.TITLE_WORD, 'word', 'title'],
        ['perm-body', SessionSearchUtils.SEARCH_TIER.MESSAGE, undefined, 'message'],
      ],
      `${label}: one canonical row per session, separator title stays at the word tier`,
    );

    const target = results.filter(item => item.sessionId === 'perm-slash');
    assert.equal(target.length, 1, `${label}: the separator session has exactly one canonical row`);
    assert.equal(target[0]._tier, SessionSearchUtils.SEARCH_TIER.TITLE_WORD, `${label}: target tier`);
    assert.equal(target[0]._titleGrade, 'word', `${label}: target grade`);
    assert.equal(target[0]._matchField, 'title', `${label}: target match field`);
    assert.equal(
      target[0]._messageSnippet && target[0]._messageSnippet.snippet,
      slashBodySnippet,
      `${label}: target keeps its own message snippet through the merge`,
    );
  }
});

test('legacy (tiered:false) LIKE ordering is byte-identical to the earlier path: relevance/date never break _likeScore ties', () => {
  // Three items tied on _likeScore (10) but with different _relevance and
  // modifiedAt — under the earlier code the only tiebreak was ascending
  // session id; relevance/date must not perturb that in rollback mode.
  const items = [
    {
      sessionId: 'c-session',
      _matchField: 'title',
      _matchSnippet: 'c',
      _likeScore: 10,
      _relevance: 0.9,
      modifiedAt: '2026-01-01T00:00:00Z',
    },
    {
      sessionId: 'a-session',
      _matchField: 'title',
      _matchSnippet: 'a',
      _likeScore: 10,
      _relevance: 0.1,
      modifiedAt: '2026-03-01T00:00:00Z',
    },
    {
      sessionId: 'b-session',
      _matchField: 'title',
      _matchSnippet: 'b',
      _likeScore: 10,
      _relevance: 0.5,
      modifiedAt: '2026-02-01T00:00:00Z',
    },
  ];

  const legacy = fuseSessionSearchSources({
    sources: [source('like', items)],
    plan: { terms: ['x'] },
    opts: { limit: 10, tiered: false },
  });
  assert.deepEqual(
    legacy.results.map(item => item.sessionId),
    ['a-session', 'b-session', 'c-session'],
  );

  const tiered = fuseSessionSearchSources({
    sources: [source('like', items)],
    plan: { terms: ['x'] },
    opts: { limit: 10, tiered: true },
  });
  assert.deepEqual(
    tiered.results.map(item => item.sessionId),
    ['c-session', 'b-session', 'a-session'],
  );
});

// Abuse meta-test (passing since removed id substring retrieval).
test('abuse: a 5,000-session catalog where every id contains the query still ranks the named session first with no id hits', () => {
  const query = 'orbit';
  const sessions = Array.from({ length: 5000 }, (_, n) => ({
    sessionId: n === 0 ? 'meta-orbit-named' : `meta-orbit-${n}`,
    title: n === 0 ? query : `task ${n}`,
    modifiedAt: '2026-08-01T00:00:00Z',
  }));
  const idItems = SessionSearchUtils.buildIdMatchResults(sessions, query);
  const likeItems = sessions.map((session) => {
    const grade = SessionSearchUtils.titleMatchGrade(session.title, query);
    if (grade.grade === 'none') return null;
    const titleClass = SessionSearchUtils.titleMatchClass(session.title, query);
    return {
      ...session,
      _matchField: 'title',
      _matchSnippet: session.title,
      _titleMatchClass: titleClass,
      _isExactTitle: titleClass === 'exact' || titleClass === 'near',
      _likeScore: 20,
      _titleGrade: grade.grade,
      _titleCoverage: grade.coverage,
      _titlePosition: grade.position,
      _relevance: grade.score,
    };
  }).filter(Boolean);

  const { results } = fuseSessionSearchSources({
    sources: [source('id', idItems), source('like', likeItems)],
    plan: { terms: [query] },
    opts: { limit: 10, tiered: true },
  });
  const rank = results.findIndex(item => item.sessionId === 'meta-orbit-named') + 1;
  assert.equal(rank, 1, `named session observed rank ${rank} (${idItems.length} id hits)`);
  assert.equal(results.filter(item => item._matchField === 'session_id').length, 0, 'no id hits in the response');
  assert.deepEqual(SessionSearchUtils.buildIdMatchResults(sessions, query), []);
});

test('opts.isLive stamps _live on fused results; a throwing isLive yields _live:false and search still returns', () => {
  const items = [
    { sessionId: 'fz-a', title: 'fuzz alpha', _matchField: 'title', _matchSnippet: 'fuzz alpha', _likeScore: 20 },
    { sessionId: 'fz-b', title: 'fuzz beta', _matchField: 'title', _matchSnippet: 'fuzz beta', _likeScore: 20 },
  ];
  const run = isLive => fuseSessionSearchSources({
    sources: [source('like', items)],
    plan: { terms: ['fuzz'] },
    opts: { limit: 10, tiered: true, ...(isLive ? { isLive } : {}) },
  });
  const stamped = run(id => id === 'fz-b');
  assert.equal(stamped.results.find(r => r.sessionId === 'fz-b')._live, true);
  assert.equal(stamped.results.find(r => r.sessionId === 'fz-a')._live, false);
  assert.equal(run().results.every(r => r._live === false), true);
  const thrown = run(() => { throw new Error('probe boom'); });
  assert.equal(thrown.results.length, 2);
  assert.equal(thrown.results.every(r => r._live === false), true);
  assert.equal(thrown.diagnostics.isLiveErrors, 2);
  assert.equal(thrown.diagnostics.isLiveFirstError, 'probe boom');
});
