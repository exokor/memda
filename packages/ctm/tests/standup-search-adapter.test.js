'use strict';

// Pure-logic coverage for
// lib/standup-search-adapter.js — the module GET /api/sessions/standup/search wraps. Exercises
// active-vs-history partitioning (including alias resolution via agentSessionId/provisionalId),
// operator/phrase post-filtering, the degraded contract on an injected engine error, and the
// flag-off contract. No DB, no server.js, no process.env mutation at module scope (env is
// passed as a plain object into isStandupDeepSearchEnabled).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  isStandupDeepSearchEnabled,
  buildSnapshotIdentityIndex,
  partitionSearchResults,
  matchesOperatorFilters,
  standupCardFilterFields,
  historyResultFilterFields,
  matchesPhraseFilters,
  applyStandupSearchFilters,
  buildStandupSearchResponse,
} = require('../lib/standup-search-adapter');

function card(overrides = {}) {
  return {
    id: 'ctm-1',
    agentSessionId: null,
    title: 'Fix the widget',
    provider: 'anthropic',
    branch: 'main',
    project: '/repo/widget',
    lane: 'running',
    status: 'running',
    terminalLive: true,
    restoreDeferred: false,
    searchText: 'widget postgres fix',
    evidence: [],
    ...overrides,
  };
}

function snapshotOf(cards) {
  return { revision: 'rev-1', sessions: cards };
}

function searchResult(overrides = {}) {
  return {
    id: 'sess-a',
    sessionId: 'sess-a',
    title: 'Old closed session',
    aiTitle: 'Old closed session',
    project: '/repo/old',
    projectEntry: '-Users-example-ws-tools',
    gitBranch: 'main',
    agent: 'codex',
    firstMessage: 'fix the widget',
    fileSize: 1234,
    _matchField: 'message',
    _matchSnippet: 'talked about postgres serialization here',
    _score: 0.42,
    ...overrides,
  };
}

describe('isStandupDeepSearchEnabled', () => {
  it('defaults ON when the flag is unset', () => {
    assert.equal(isStandupDeepSearchEnabled({}), true);
  });
  it('is ON for any value other than the literal string "0"', () => {
    assert.equal(isStandupDeepSearchEnabled({ CTM_OVERVIEW_DEEP_SEARCH: '1' }), true);
    assert.equal(isStandupDeepSearchEnabled({ CTM_OVERVIEW_DEEP_SEARCH: 'true' }), true);
  });
  it('is OFF only for the literal string "0" (kill switch)', () => {
    assert.equal(isStandupDeepSearchEnabled({ CTM_OVERVIEW_DEEP_SEARCH: '0' }), false);
  });
});

describe('buildSnapshotIdentityIndex + partitionSearchResults', () => {
  it('partitions a result matching by primary sessionId into active', () => {
    const snapshot = snapshotOf([card({ id: 'ctm-1' })]);
    const index = buildSnapshotIdentityIndex(snapshot);
    const { activeMatches, historyResults } = partitionSearchResults(
      [searchResult({ sessionId: 'ctm-1' })], index,
    );
    assert.equal(activeMatches.length, 1);
    assert.equal(historyResults.length, 0);
    assert.equal(activeMatches[0].card.id, 'ctm-1');
  });

  it('resolves an alias match via agentSessionId (result carries the agent id, card carries the ctm id)', () => {
    const snapshot = snapshotOf([card({ id: 'ctm-1', agentSessionId: 'claude-abc' })]);
    const index = buildSnapshotIdentityIndex(snapshot);
    const { activeMatches, historyResults } = partitionSearchResults(
      [searchResult({ sessionId: 'claude-abc', id: 'claude-abc' })], index,
    );
    assert.equal(activeMatches.length, 1, 'expected the agentSessionId alias to resolve to the ctm card');
    assert.equal(activeMatches[0].card.id, 'ctm-1');
    assert.equal(historyResults.length, 0);
  });

  it('resolves via the result agentSessionIds array against the card id', () => {
    const snapshot = snapshotOf([card({ id: 'ctm-2' })]);
    const index = buildSnapshotIdentityIndex(snapshot);
    const { activeMatches } = partitionSearchResults(
      [searchResult({ sessionId: 'unrelated-row-id', agentSessionIds: ['ctm-2'] })], index,
    );
    assert.equal(activeMatches.length, 1);
    assert.equal(activeMatches[0].card.id, 'ctm-2');
  });

  it('resolves via provisionalId when the canonical sessionId differs from the CTM tab id', () => {
    const snapshot = snapshotOf([card({ id: 'tab-9' })]);
    const index = buildSnapshotIdentityIndex(snapshot);
    const { activeMatches } = partitionSearchResults(
      [searchResult({ sessionId: 'canonical-db-id', provisionalId: 'tab-9' })], index,
    );
    assert.equal(activeMatches.length, 1);
    assert.equal(activeMatches[0].card.id, 'tab-9');
  });

  it('puts a result with no matching card/alias into history', () => {
    const snapshot = snapshotOf([card({ id: 'ctm-1' })]);
    const index = buildSnapshotIdentityIndex(snapshot);
    const { activeMatches, historyResults } = partitionSearchResults(
      [searchResult({ sessionId: 'closed-session-9' })], index,
    );
    assert.equal(activeMatches.length, 0);
    assert.equal(historyResults.length, 1);
    assert.equal(historyResults[0].sessionId, 'closed-session-9');
  });

  it('preserves engine tiered relevance order within each partition (no re-sorting)', () => {
    const snapshot = snapshotOf([card({ id: 'ctm-1' }), card({ id: 'ctm-2' })]);
    const index = buildSnapshotIdentityIndex(snapshot);
    const results = [
      searchResult({ sessionId: 'closed-b', _tier: 95, _score: 0.2 }),
      searchResult({ sessionId: 'ctm-2', _tier: 92, _score: 0.9 }),
      searchResult({ sessionId: 'closed-a', _tier: 90, _score: 0.8 }),
      searchResult({ sessionId: 'ctm-1', _tier: 80, _score: 0.7 }),
    ];
    const { activeMatches, historyResults } = partitionSearchResults(results, index);
    assert.deepEqual(activeMatches.map((m) => m.card.id), ['ctm-2', 'ctm-1']);
    assert.deepEqual(historyResults.map((r) => r.sessionId), ['closed-b', 'closed-a']);
  });

  it('handles an empty/null snapshot without throwing', () => {
    const index = buildSnapshotIdentityIndex(null);
    const { activeMatches, historyResults } = partitionSearchResults([searchResult()], index);
    assert.equal(activeMatches.length, 0);
    assert.equal(historyResults.length, 1);
  });
});

describe('operator filters', () => {
  it('projects standup card fields for filtering', () => {
    const fields = standupCardFilterFields(card({ provider: 'anthropic', branch: 'main', lane: 'needs_user', status: 'waiting_input', terminalLive: false, restoreDeferred: true }));
    assert.deepEqual(fields, {
      provider: 'anthropic', branch: 'main', project: '/repo/widget',
      lane: 'needs_user', status: 'waiting_input', is: 'deferred',
    });
  });

  it('classifies a live card as is:live and an ordinary idle card as is:live too (not deferred/closed)', () => {
    assert.equal(standupCardFilterFields(card({ terminalLive: true })).is, 'live');
    assert.equal(standupCardFilterFields(card({ terminalLive: false, restoreDeferred: false })).is, 'live');
  });

  it('history rows always classify as is:closed and never match a lane/status filter', () => {
    const fields = historyResultFilterFields(searchResult());
    assert.equal(fields.is, 'closed');
    assert.equal(matchesOperatorFilters(fields, { lane: 'running' }), false);
    assert.equal(matchesOperatorFilters(fields, { status: 'running' }), false);
    assert.equal(matchesOperatorFilters(fields, { is: 'closed' }), true);
    assert.equal(matchesOperatorFilters(fields, { is: 'live' }), false);
  });

  it('project filter is substring, others are exact', () => {
    const fields = { provider: 'codex', branch: 'main', project: '/repo/tools-app', lane: '', status: '', is: 'closed' };
    assert.equal(matchesOperatorFilters(fields, { project: 'tools' }), true);
    assert.equal(matchesOperatorFilters(fields, { provider: 'cod' }), false);
    assert.equal(matchesOperatorFilters(fields, { branch: 'main' }), true);
  });

  it('an item with no filters always matches', () => {
    assert.equal(matchesOperatorFilters(standupCardFilterFields(card()), {}), true);
  });
});

describe('matchesPhraseFilters', () => {
  it('matches when every phrase is a substring', () => {
    assert.equal(matchesPhraseFilters('talked about the image upload flow', ['image upload']), true);
  });
  it('fails when a phrase is missing', () => {
    assert.equal(matchesPhraseFilters('talked about the export flow', ['image upload']), false);
  });
  it('is case-insensitive', () => {
    assert.equal(matchesPhraseFilters('Image Upload happened', ['image upload']), true);
  });
  it('passes through with no phrases', () => {
    assert.equal(matchesPhraseFilters('anything', []), true);
  });
});

describe('applyStandupSearchFilters', () => {
  it('provider:codex "image upload" returns only codex sessions containing the phrase, in both tiers', () => {
    const activeMatches = [
      { card: card({ id: 'a1', provider: 'codex', searchText: 'we shipped the image upload flow' }), result: searchResult() },
      { card: card({ id: 'a2', provider: 'anthropic', searchText: 'image upload flow here too' }), result: searchResult() },
      { card: card({ id: 'a3', provider: 'codex', searchText: 'unrelated postgres work' }), result: searchResult() },
    ];
    const historyResults = [
      searchResult({ sessionId: 'h1', agent: 'codex', title: 'image upload retry', _matchSnippet: 'the image upload retried three times' }),
      searchResult({ sessionId: 'h2', agent: 'openai', title: 'image upload elsewhere', _matchSnippet: 'the image upload happened there' }),
      searchResult({ sessionId: 'h3', agent: 'codex', title: 'unrelated', _matchSnippet: 'nothing about that phrase' }),
    ];
    const filtered = applyStandupSearchFilters({ activeMatches, historyResults }, {
      filters: { provider: 'codex' },
      phrases: ['image upload'],
    });
    assert.deepEqual(filtered.activeMatches.map((m) => m.card.id), ['a1']);
    assert.deepEqual(filtered.historyResults.map((r) => r.sessionId), ['h1']);
  });

  it('is a no-op copy when there are no filters and no phrases', () => {
    const activeMatches = [{ card: card(), result: searchResult() }];
    const historyResults = [searchResult()];
    const filtered = applyStandupSearchFilters({ activeMatches, historyResults }, { filters: {}, phrases: [] });
    assert.equal(filtered.activeMatches.length, 1);
    assert.equal(filtered.historyResults.length, 1);
    assert.notEqual(filtered.activeMatches, activeMatches, 'should return a new array, not the same reference');
  });
});

describe('buildStandupSearchResponse', () => {
  it('a term found only in a closed session returns it under history with a snippet', async () => {
    const snapshot = snapshotOf([card({ id: 'ctm-live-1' })]);
    const searchFn = async () => ({
      results: [searchResult({ sessionId: 'closed-9', _matchSnippet: 'the <mark>postgres</mark> migration ran fine' })],
      sources: { messageFts: 1 },
      ftsLagAlert: false,
    });
    const response = await buildStandupSearchResponse({ query: 'postgres', snapshot, searchFn });
    assert.equal(response.degraded, false);
    assert.equal(response.active.length, 0);
    assert.equal(response.history.length, 1);
    assert.equal(response.history[0].sessionId, 'closed-9');
    assert.match(response.history[0].matchSnippet, /postgres/);
    assert.equal(response.revision, 'rev-1');
  });

  it('degraded contract: an engine error yields degraded:true with no throw', async () => {
    const snapshot = snapshotOf([]);
    const searchFn = async () => { throw new Error('request-zone boom'); };
    const response = await buildStandupSearchResponse({ query: 'postgres', snapshot, searchFn });
    assert.equal(response.degraded, true);
    assert.equal(response.error, 'request-zone boom');
    assert.deepEqual(response.active, []);
    assert.deepEqual(response.history, []);
  });

  it('an empty query (or operators-only with no plain terms/phrases) short-circuits without calling the engine', async () => {
    let called = false;
    const searchFn = async () => { called = true; return { results: [] }; };
    const response = await buildStandupSearchResponse({ query: '  ', snapshot: snapshotOf([]), searchFn });
    assert.equal(called, false);
    assert.equal(response.degraded, false);
    assert.deepEqual(response.active, []);
    assert.deepEqual(response.history, []);
  });

  it('passes the parsed core query (operators/phrase-quotes intact) into the engine call', async () => {
    let seenQuery = null;
    let seenOptions = null;
    const searchFn = async (q, options) => { seenQuery = q; seenOptions = options; return { results: [] }; };
    await buildStandupSearchResponse({
      query: 'provider:codex "image upload"',
      snapshot: snapshotOf([]),
      searchFn,
      limit: 60,
      includeSemantic: false,
    });
    assert.equal(seenQuery, '"image upload"');
    assert.deepEqual(seenOptions, { limit: 60, includeSemantic: false });
  });

  it('surfaces ftsLagAlert and sources from the engine response through unchanged', async () => {
    const searchFn = async () => ({ results: [], sources: { messageFts: 3 }, ftsLagAlert: true });
    const response = await buildStandupSearchResponse({ query: 'postgres', snapshot: snapshotOf([]), searchFn });
    assert.equal(response.ftsLagAlert, true);
    assert.deepEqual(response.sources, { messageFts: 3 });
  });

  it('history rows carry projectEntry/firstMessage/fileSize — the sidebar review-action' +
    'renderer (renderReviewActions, public/index.html) reads these with no null-guard and throws ' +
    'on undefined (a history row missing them crashes Review)', async () => {
    const searchFn = async () => ({ results: [searchResult({ sessionId: 'closed-1' })] });
    const response = await buildStandupSearchResponse({ query: 'postgres', snapshot: snapshotOf([]), searchFn });
    assert.equal(response.history.length, 1);
    const row = response.history[0];
    assert.equal(row.projectEntry, '-Users-example-ws-tools');
    assert.equal(row.firstMessage, 'fix the widget');
    assert.equal(row.fileSize, 1234);
    // Every field must be a defined, escAttr()-safe value (string/number), never undefined —
    // escAttr() calls .replace() with no type guard.
    for (const key of ['id', 'sessionId', 'title', 'aiTitle', 'displayTitle', 'firstMessage', 'project', 'projectEntry', 'cwd', 'gitBranch', 'agent', 'matchField', 'matchSnippet']) {
      assert.notEqual(row[key], undefined, `${key} must not be undefined`);
    }
  });
});
