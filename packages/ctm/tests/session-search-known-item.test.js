'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const fixtures = require('./fixtures/known-item-queries.json');
const SearchRanking = require('../session-search-ranking');
const SessionSearchUtils = require('../public/js/session-search-utils');
const {
  fuseSessionSearchSources,
  groupMessageResults,
} = require('../lib/session-search-fusion');
const { queryMessageFtsRows } = require('../lib/session-search-query');

function termsFor(query) {
  return String(query || '').split(/\s+/)
    .map(term => SearchRanking.normalizeTerm(term))
    .filter(term => term.length >= 2);
}

function titleHit(sessionId, title, query) {
  const grade = SessionSearchUtils.titleMatchGrade(title, query);
  if (grade.grade === 'none') return null;
  const titleClass = SessionSearchUtils.titleMatchClass(title, query);
  return {
    sessionId,
    title,
    _matchField: 'title',
    _matchSnippet: title,
    _titleMatchClass: titleClass,
    _isExactTitle: titleClass === 'exact' || titleClass === 'near',
    _likeScore: titleClass === 'contains' ? 10 : 20,
    _titleGrade: grade.grade,
    _titleCoverage: grade.coverage,
    _titlePosition: grade.position,
    _relevance: grade.score,
  };
}

function rankFixture(entry) {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE session_message_rows (
        id INTEGER PRIMARY KEY,
        ctm_session_id TEXT,
        message_index INTEGER,
        role TEXT,
        text TEXT
      );
      CREATE VIRTUAL TABLE session_message_rows_fts USING fts5(text);
    `);
    const targetId = `${entry.id}-target`;
    const decoyId = `${entry.id}-decoy`;
    const targetBody = entry.kind !== 'positive' ? entry.targetBody : 'unrelated target body';
    const decoyBody = entry.kind === 'positive' ? entry.decoyBody : 'unrelated decoy body';
    const insertRow = db.prepare('INSERT INTO session_message_rows VALUES (?, ?, ?, ?, ?)');
    const insertFts = db.prepare('INSERT INTO session_message_rows_fts(rowid, text) VALUES (?, ?)');
    insertRow.run(1, targetId, 0, 'user', targetBody);
    insertFts.run(1, targetBody);
    insertRow.run(2, decoyId, 0, 'user', decoyBody);
    insertFts.run(2, decoyBody);

    const plan = { terms: termsFor(entry.query) };
    const messageRows = queryMessageFtsRows(db, entry.query, 10, { terms: plan.terms });
    const grouped = groupMessageResults(messageRows, { plan });
    const titles = entry.kind === 'positive'
      ? [[targetId, entry.title], [decoyId, entry.decoyTitle]]
      : [[targetId, 'body evidence'], [decoyId, entry.title]];
    const metadata = titles.map(([id, title]) => titleHit(id, title, entry.query)).filter(Boolean);
    const sessionTitles = new Map(titles);
    const messages = [...grouped].map(([sessionId, match]) => ({
      sessionId,
      _matchField: 'message',
      _matchSnippet: match.snippet,
      _messageStrong: match._messageStrong,
      _messageSnippet: match,
    }));

    return fuseSessionSearchSources({
      sources: [
        {
          name: 'message',
          items: messages,
          synthesize: id => ({ sessionId: id, title: sessionTitles.get(id) || '' }),
        },
        { name: 'like', items: metadata },
      ],
      plan,
      opts: { limit: 10, tiered: true },
    }).results;
  } finally {
    db.close();
  }
}

test('known-item queries have MRR@10 1.0 and negative body queries stay first', () => {
  const positives = fixtures.filter(entry => entry.kind === 'positive');
  const negatives = fixtures.filter(entry => entry.kind === 'negative');
  const titleWordBeatsStrongBody = fixtures.filter(entry => entry.kind === 'negative-title-word');
  assert.equal(positives.length, 21);
  assert.equal(negatives.length, 6);
  assert.equal(titleWordBeatsStrongBody.length, 1);

  let reciprocalRank = 0;
  for (const entry of positives) {
    const results = rankFixture(entry);
    const rank = results.findIndex(result => result.sessionId === `${entry.id}-target`) + 1;
    assert.equal(rank, 1, `${entry.id}: ${entry.note}`);
    reciprocalRank += rank > 0 && rank <= 10 ? 1 / rank : 0;
  }
  assert.equal(reciprocalRank / positives.length, 1);

  for (const entry of negatives) {
    const results = rankFixture(entry);
    assert.equal(results[0]?.sessionId, `${entry.id}-target`, `${entry.id}: ${entry.note}`);
    assert.equal(results[0]?._tier, SessionSearchUtils.SEARCH_TIER.MESSAGE_STRONG);
  }

  for (const entry of titleWordBeatsStrongBody) {
    const results = rankFixture(entry);
    assert.equal(results[0]?.sessionId, `${entry.id}-decoy`, `${entry.id}: ${entry.note}`);
    assert.equal(results[0]?._tier, SessionSearchUtils.SEARCH_TIER.TITLE_WORD);
  }
});

// Name-first ranking: a title-word match outranks an id or keyword-field match.
// These pass. Deliberately NOT folded into the MRR@10 = 1.0
// aggregate above.

function hex(n, width) {
  return n.toString(16).padStart(width, '0');
}

function fakeUuid(n) {
  return `${hex(0xa0000000 + n, 8)}-${hex(n, 4)}-4000-8000-${hex(n, 12)}`;
}

// Runs the same fusion path the server uses (id + title [+ message/reference] sources).
function rankCatalog({ query, sessions, messages = [], references = [], isLive, limit = 10 }) {
  const plan = { terms: termsFor(query) };
  const byId = new Map(sessions.map(session => [session.sessionId, session]));
  const withMeta = hit => ({ ...hit, modifiedAt: byId.get(hit.sessionId)?.modifiedAt });
  const idItems = SessionSearchUtils.buildIdMatchResults(sessions, query);
  const likeItems = sessions
    .map(session => titleHit(session.sessionId, session.title, query))
    .filter(Boolean)
    .map(withMeta);
  const messageItems = messages.map(({ sessionId, snippet }) => withMeta({
    sessionId,
    _matchField: 'message',
    _matchSnippet: snippet,
    _messageStrong: false,
    _messageSnippet: { role: 'user', rank: 0, snippet, termHits: 1, _messageStrong: false },
  }));
  const referenceItems = references.map(sessionId => withMeta({
    sessionId,
    _score: 93,
    _matchField: 'session_reference',
    _matchSnippet: `session=${query}`,
  }));
  const opts = { limit, tiered: true };
  if (isLive) opts.isLive = isLive;
  return fuseSessionSearchSources({
    sources: [
      { name: 'message', items: messageItems, synthesize: id => ({ sessionId: id, title: byId.get(id)?.title || '', modifiedAt: byId.get(id)?.modifiedAt }) },
      { name: 'reference', items: referenceItems },
      { name: 'id', items: idItems },
      { name: 'like', items: likeItems },
    ],
    plan,
    opts,
  }).results;
}

function floodSessions(count, makeId, makeTitle, extra = {}) {
  return Array.from({ length: count }, (_, n) => ({
    sessionId: makeId(n),
    title: makeTitle(n),
    modifiedAt: '2026-08-01T00:00:00Z',
    ...extra,
  }));
}

function assertNamedFirst(results, targetId, label) {
  const rank = results.findIndex(result => result.sessionId === targetId) + 1;
  assert.equal(rank, 1, `${label}: observed rank ${rank} (top: ${results.slice(0, 3).map(r => `${r.sessionId}@${r._tier}`).join(', ')})`);
}

test('memda: the session named "memda" ranks 1 above 32 memda-<uuid> alias siblings', () => {
  const siblings = floodSessions(32, n => fakeUuid(n + 1), n => `task ${n}`)
    .map(session => ({ ...session, agentSessionId: `memda-${session.sessionId}` }));
  const named = { sessionId: 'k27-named', title: 'memda', modifiedAt: '2026-01-01T00:00:00Z' };
  assertNamedFirst(rankCatalog({ query: 'memda', sessions: [...siblings, named] }), 'k27-named', 'memda');
});

test('2026: the session named "2026 planning" ranks 1 above 60 id-substring hits', () => {
  const flood = floodSessions(60, n => `s-2026-${n}`, n => `task ${n}`);
  const named = { sessionId: 'k28-named', title: '2026 planning', modifiedAt: '2026-01-01T00:00:00Z' };
  assertNamedFirst(rankCatalog({ query: '2026', sessions: [...flood, named] }), 'k28-named', '2026');
});

test('e2e: the session named "e2e" ranks 1 above 11 id-substring hits', () => {
  const flood = floodSessions(11, n => `run-e2e-${n}`, n => `task ${n}`);
  const named = { sessionId: 'k29-named', title: 'e2e', modifiedAt: '2026-01-01T00:00:00Z' };
  assertNamedFirst(rankCatalog({ query: 'e2e', sessions: [...flood, named] }), 'k29-named', 'e2e');
});

test('be: the session named "be careful" ranks 1 above 250 id-substring hits', () => {
  const flood = floodSessions(250, n => `x-be-${n}`, n => `task ${n}`);
  const named = { sessionId: 'k30-named', title: 'be careful', modifiedAt: '2026-01-01T00:00:00Z' };
  assertNamedFirst(rankCatalog({ query: 'be', sessions: [...flood, named] }), 'k30-named', 'be');
});

test('5e553417: the id-prefix session ranks 1 above a session whose body mentions it', () => {
  const target = { sessionId: '5e553417-5e55-447b-8d1b-5c2e524d6d99', title: 'unrelated work', modifiedAt: '2026-01-01T00:00:00Z' };
  const mention = { sessionId: 'k31-mention', title: 'notes', modifiedAt: '2026-09-01T00:00:00Z' };
  const results = rankCatalog({
    query: '5e553417',
    sessions: [mention, target],
    messages: [{ sessionId: 'k31-mention', snippet: 'see session 5e553417 for details' }],
  });
  assertNamedFirst(results, target.sessionId, '5e553417');
});

test('full UUID: the id owner is rank 1 (tier 100), a referencing session rank 2 (tier 93)', () => {
  const uuid = '5e553417-5e55-447b-8d1b-5c2e524d6d99';
  const owner = { sessionId: uuid, title: 'owner', modifiedAt: '2026-01-01T00:00:00Z' };
  const referrer = { sessionId: 'k32-referrer', title: 'links', modifiedAt: '2026-09-01T00:00:00Z' };
  const results = rankCatalog({ query: uuid, sessions: [referrer, owner], references: ['k32-referrer'] });
  assertNamedFirst(results, uuid, 'full uuid');
  assert.equal(results[0]._tier, 100, `owner tier ${results[0]._tier}`);
  assert.equal(results[1]?.sessionId, 'k32-referrer', 'referrer is rank 2');
  assert.equal(results[1]?._tier, 93, `referrer tier ${results[1]?._tier}`);
});

test('three sessions named "memda" order by recency even when the oldest has two sources', () => {
  const newest = { sessionId: 'k33-newest', title: 'memda', modifiedAt: '2026-10-03T00:00:00Z' };
  const middle = { sessionId: 'k33-middle', title: 'memda', modifiedAt: '2026-09-14T00:00:00Z' };
  const oldest = { sessionId: 'k33-oldest', title: 'memda', modifiedAt: '2026-09-02T00:00:00Z' };
  const results = rankCatalog({
    query: 'memda',
    sessions: [oldest, middle, newest],
    messages: [{ sessionId: 'k33-oldest', snippet: 'memda memda' }],
  });
  assert.deepEqual(
    results.map(result => result.sessionId),
    ['k33-newest', 'k33-middle', 'k33-oldest'],
    'observed order',
  );
});

test('two sessions named "memda", the older one live: the live one is first (opts.isLive)', () => {
  const newer = { sessionId: 'k34-newer', title: 'memda', modifiedAt: '2026-10-03T00:00:00Z' };
  const older = { sessionId: 'k34-older', title: 'memda', modifiedAt: '2026-09-02T00:00:00Z' };
  const results = rankCatalog({
    query: 'memda',
    sessions: [newer, older],
    isLive: id => id === 'k34-older',
  });
  assertNamedFirst(results, 'k34-older', 'live');
  assert.equal(results[0]._live, true, '_live stamped on the live hit');
});

// Synthetic IDs and fixed timestamps, through the same id + title + message
// fusion path the server uses. Membership, grade and tier are asserted
// independently of rank and of the desktop active/recency bonus order: the
// server path must classify the slash-delimited name as whole-word evidence
// (tier 94) instead of demoting it to the tier-90 substring tier.
test('separator fixture: the live "idle resume/hung" row is admitted at word/tier 94', () => {
  const targetId = 'ac0c-api-0002';
  const sessions = [
    { sessionId: 'ac0c-api-0001', title: 'resume', modifiedAt: '2026-10-01T00:00:00Z' },
    { sessionId: targetId, title: 'idle resume/hung', modifiedAt: '2026-10-23T00:00:00Z' },
    { sessionId: 'ac0c-api-0003', title: 'resume - providers', modifiedAt: '2026-09-12T00:00:00Z' },
    { sessionId: 'ac0c-api-0004', title: 'resume authority', modifiedAt: '2026-09-15T00:00:00Z' },
    { sessionId: 'ac0c-api-0005', title: 'unrelated notes', modifiedAt: '2026-10-22T00:00:00Z' },
  ];
  const results = rankCatalog({
    query: 'resume',
    sessions,
    messages: [{ sessionId: 'ac0c-api-0005', snippet: 'resume the pipeline after the outage' }],
    isLive: id => id === targetId,
  });

  // Membership first, rank afterwards.
  assert.deepEqual(
    [...results.map(result => result.sessionId)].sort(),
    sessions.map(session => session.sessionId).sort(),
    'every fixture row is admitted (the body-only decoy included)',
  );

  const target = results.find(result => result.sessionId === targetId);
  assert.ok(target, 'the slash-delimited target is present in the fused output');
  assert.equal(target._titleGrade, 'word', 'target grade');
  assert.equal(target._tier, SessionSearchUtils.SEARCH_TIER.TITLE_WORD, 'target tier');
  assert.equal(target._matchField, 'title', 'target match field');
  assert.equal(target._live, true, 'target was stamped live');

  const staleProviders = results.find(result => result.sessionId === 'ac0c-api-0003');
  const staleSameWord = results.find(result => result.sessionId === 'ac0c-api-0004');
  for (const stale of [staleProviders, staleSameWord]) {
    assert.ok(stale, 'stale same-word fixture row is present');
    assert.equal(stale._titleGrade, 'word', 'stale same-word grade');
    assert.equal(stale._tier, SessionSearchUtils.SEARCH_TIER.TITLE_WORD, 'stale same-word tier');
  }

  // The server path has no desktop active/recency bonus, so it is not
  // required to reproduce the desktop order -- only the exact name above
  // every word-tier row, and word-tier rows above body evidence.
  assert.equal(results[0].sessionId, 'ac0c-api-0001', 'exact name stays first');
  assert.equal(results[0]._tier, SessionSearchUtils.SEARCH_TIER.TITLE_EXACT, 'exact name tier');
  const decoy = results.find(result => result.sessionId === 'ac0c-api-0005');
  assert.equal(decoy._tier, SessionSearchUtils.SEARCH_TIER.MESSAGE, 'body-only decoy stays at the message tier');
  assert.ok(
    results.indexOf(decoy) > results.indexOf(staleSameWord),
    'every word-tier row precedes the body-only decoy',
  );
});

// Flood (a separator-ranking abuse row). Deterministic synthetic rows reuse the rankCatalog harness: 500
// slash/backslash-delimited titles plus 4,499 body-noise rows, run forward and
// reversed. Only ranks/grades/membership are asserted -- no elapsed-time bound.
test('separator flood: 500 slash titles plus 4,499 body-noise rows rank deterministically with the exact name first', () => {
  const query = 'resume';
  const sessions = [{ sessionId: 'flood-exact', title: 'resume', modifiedAt: '2026-01-01T00:00:00Z' }];
  const messages = [];
  for (let n = 0; n < 500; n++) {
    sessions.push({
      sessionId: `flood-slash-${String(n).padStart(4, '0')}`,
      title: n % 3 === 0 ? `idle resume/hung ${n}` : n % 3 === 1 ? `deploy//resume ${n}` : `resume\\hung ${n}`,
      modifiedAt: '2026-08-01T00:00:00Z',
    });
  }
  for (let n = 0; n < 4499; n++) {
    const sessionId = `flood-noise-${String(n).padStart(4, '0')}`;
    sessions.push({ sessionId, title: `task ${n}`, modifiedAt: '2026-08-01T00:00:00Z' });
    messages.push({ sessionId, snippet: `resume the pipeline after the outage ${n}` });
  }

  const forward = rankCatalog({ query, sessions, messages, limit: 6000 });
  const reversed = rankCatalog({
    query,
    sessions: [...sessions].reverse(),
    messages: [...messages].reverse(),
    limit: 6000,
  });

  assert.equal(forward.length, 5000, 'every fixture row is admitted');
  assert.deepEqual(
    forward.map(result => result.sessionId),
    reversed.map(result => result.sessionId),
    'reversing the input order must not change the ranking',
  );

  assert.equal(forward[0].sessionId, 'flood-exact', 'the exact title stays first');
  assert.equal(forward[0]._tier, SessionSearchUtils.SEARCH_TIER.TITLE_EXACT, 'exact title tier');

  const wordRows = forward.filter(result => result._tier === SessionSearchUtils.SEARCH_TIER.TITLE_WORD);
  assert.equal(wordRows.length, 500, 'all 500 separator titles are admitted at the word tier');
  assert.ok(
    wordRows.every(result => result._titleGrade === 'word' && result._matchField === 'title'),
    'every word-tier row carries the whole-word grade on the title field',
  );
  assert.equal(
    forward.map(result => result._tier).lastIndexOf(SessionSearchUtils.SEARCH_TIER.TITLE_WORD),
    500,
    'every word-tier row precedes every body-only row',
  );
});
