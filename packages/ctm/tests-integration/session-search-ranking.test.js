'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SearchRanking = require('../session-search-ranking');
const tempDb = require('../tests/helpers/temp-db');

function plan(query) {
  return {
    terms: query.toLowerCase()
      .split(/\s+/)
      .map(t => t.replace(/[^a-z0-9_-]/g, ''))
      .filter(t => t.length >= 2),
  };
}

function rrf(rank) {
  return 1 / (60 + rank + 1);
}

test('message hits beat weak generic metadata titles during fusion', () => {
  const query = 'model selector flash close disappear';
  const match = {
    role: 'user',
    rank: 0,
    snippet: 'When I click the <mark>model</mark> selector it will flash briefly and then close and disappear.',
    termHits: 5,
  };
  const weakMetadataTitleScore = 0.075 + 0.010 + rrf(0); // Current title LIKE boost for a one-token title hit.
  const messageScore = SearchRanking.messageSearchBoost(match, plan(query)) + rrf(0);

  assert.ok(messageScore > weakMetadataTitleScore, 'exact prompt/message hit should outrank generic title metadata');
  assert.equal(SearchRanking.isStrongMessageMatch(match, plan(query)), true);
  assert.ok(
    SearchRanking.searchMatchFieldPriority({ _matchField: 'message', _messageStrong: true })
      > SearchRanking.searchMatchFieldPriority({ _matchField: 'title' }),
    'strong message snippets should stay visible instead of being overwritten by generic title snippets'
  );
  assert.ok(
    SearchRanking.searchMatchFieldPriority({ _matchField: 'title', _isExactTitle: true })
      > SearchRanking.searchMatchFieldPriority({ _matchField: 'message', _messageStrong: true }),
    'explicit exact titles still win display priority'
  );
});

test('weak one-term message hits do not swamp metadata', () => {
  const query = 'phone restart';
  const weakMatch = {
    role: 'assistant',
    rank: 8,
    snippet: 'The phone detail view rendered successfully.',
    termHits: 1,
  };
  assert.ok(SearchRanking.messageSearchBoost(weakMatch, plan(query)) < 0.05);
  assert.equal(SearchRanking.isStrongMessageMatch(weakMatch, plan(query)), false);
});

test('messageSortKey is bounded to one rank-zero RRF term and orders same-tier evidence', () => {
  const queryPlan = plan('alpha beta');
  const user = { role: 'user', rank: 0, snippet: 'alpha beta', termHits: 2 };
  const assistant = { role: 'assistant', rank: 0, snippet: 'alpha beta', termHits: 2 };
  const partial = { role: 'assistant', rank: 0, snippet: 'alpha', termHits: 1 };
  const cap = 1 / 61;

  assert.ok(SearchRanking.messageSortKey(user, queryPlan) > SearchRanking.messageSortKey(assistant, queryPlan));
  assert.ok(SearchRanking.messageSortKey(assistant, queryPlan) > SearchRanking.messageSortKey(partial, queryPlan));
  for (const match of [user, assistant, partial]) {
    const score = SearchRanking.messageSortKey(match, queryPlan);
    assert.ok(score >= 0 && score <= cap);
  }
});

test('synthetic CTM prompts are retrievable and get strong message scores', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-search-ranking-'));
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.CTM_DATA_DIR;
  process.env.HOME = dir;
  process.env.CTM_DATA_DIR = dir;

  try {
    const db = require('../db');
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });

    const fixtures = [
      {
        sessionId: 'ranking-model-selector',
        query: 'model selector flash close disappear',
        text: 'When I click the model selector it will flash briefly and then close and disappear.',
      },
      {
        sessionId: 'ranking-codex-summary',
        query: 'codex summary message hang middle',
        text: '$ctm-render-test when a codex session finishes it sometimes will not show the summary message; it can hang in the middle.',
      },
      {
        sessionId: 'ranking-phone-retry',
        query: 'phone send reply cache browser retries',
        text: 'On the phone, send a reply and cache it in the browser; retry it with retries until it succeeds.',
      },
    ];

    for (const [index, item] of fixtures.entries()) {
      db.commitConversationBatchV2({
        items: [{
          stableKey: `${item.sessionId}:prompt`, sessionId: item.sessionId,
          turnId: `${item.sessionId}:turn`, kind: 'user_prompt', provenance: 'human', text: item.text,
          provider: 'memda', model: null, createdAtMs: 1_000 + index,
          positionKey: '00000001',
        }],
        cursor: {
          sourceId: `test-ranking:${item.sessionId}`, provider: 'memda',
          sourceFingerprint: `fixture:${index}`, byteOffset: 1, sourceSize: 1,
          parserVersion: 1,
        },
        nowMs: 2_000 + index,
      });
      const rows = db.ftsSearchMessages(item.query, 5, { joiner: 'OR' });
      assert.ok(rows.length > 0, `${item.query} should return an FTS hit`);
      assert.equal(rows[0].session_id, item.sessionId, `${item.query} should rank its exact prompt first`);
      const match = {
        role: rows[0].role,
        rank: 0,
        snippet: rows[0].h_content,
        termHits: SearchRanking.countSearchTermHits(rows[0].h_content, plan(item.query).terms),
      };
      assert.ok(SearchRanking.isStrongMessageMatch(match, plan(item.query)), `${item.query} should be a strong message match`);
      assert.ok(SearchRanking.messageSearchBoost(match, plan(item.query)) > 0.15, `${item.query} should receive a material message boost`);
    }
  } finally {
    try {
      const db = require('../db');
      db.closeDb({ checkpointMode: 'NONE' });
    } catch {}
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
