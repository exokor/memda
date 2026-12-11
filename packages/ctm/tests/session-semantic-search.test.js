'use strict';

// CTM session semantic search was reading entity_type='session_analysis'
// embeddings that NOTHING wrote (read-pool-worker.js's
// searchSimilarEntities(..., 'session_analysis') and search-status-query.js's
// embeddedSessions count were permanently 0/no-op). This test covers the two
// halves of the fix:
//   (a) truthful status — search-status-query.js's snapshot now says WHY
//       semantic search is unavailable instead of silently implying capability
//       it doesn't have.
//   (b) writer — lib/session-analysis-embedding-writer.js's
//       pushSessionAnalysisEmbedding() fire-and-forget pushes analysis text to
//       Memda, and never blocks/fails the caller even when the upstream call
//       rejects.

const test = require('node:test');
const assert = require('node:assert/strict');
const { querySessionSearchStatus } = require('../lib/search-status-query');
const {
  pushSessionAnalysisEmbedding,
  _resetWarnedForTests,
} = require('../lib/session-analysis-embedding-writer');

function emptyFakeDb() {
  return {
    pragma: () => 1,
    prepare(sql) {
      if (/GROUP BY model/.test(sql)) return { get: () => undefined };
      return {
        get: () => ({ total_sessions: 0, has_analysis_fts: 0, has_message_fts: 0, embedded_sessions: 0 }),
      };
    },
  };
}

function populatedFakeDb() {
  return {
    pragma: () => 1,
    prepare(sql) {
      if (/GROUP BY model/.test(sql)) return { get: () => ({ model: 'text-embedding-3-small' }) };
      return {
        get: () => ({ total_sessions: 12, has_analysis_fts: 1, has_message_fts: 1, embedded_sessions: 5 }),
      };
    },
  };
}

test('search-status snapshot: empty DB reports semantic.available=false with a reason', () => {
  const status = querySessionSearchStatus(emptyFakeDb());
  assert.equal(status.embeddedSessions, 0);
  assert.deepEqual(status.semantic, {
    available: false,
    embeddedSessions: 0,
    reason: 'no_embedded_sessions',
  });
});

test('search-status snapshot: populated DB reports semantic.available=true with no reason', () => {
  const status = querySessionSearchStatus(populatedFakeDb());
  assert.equal(status.embeddedSessions, 5);
  assert.deepEqual(status.semantic, {
    available: true,
    embeddedSessions: 5,
    reason: null,
  });
});

test('search-status snapshot field is additive: existing consumers keep working', () => {
  const status = querySessionSearchStatus(populatedFakeDb());
  // Pre-existing fields untouched.
  assert.equal(status.totalSessions, 12);
  assert.equal(status.fts5, true);
  assert.equal(status.messageFts, true);
  assert.equal(status.embeddingModel, 'text-embedding-3-small');
  // New field present alongside them.
  assert.ok('semantic' in status);
});

test('pushSessionAnalysisEmbedding: sends one upsert with entityType session_analysis and the session id', async () => {
  const calls = [];
  const requestJson = async (pathname, opts) => {
    calls.push({ pathname, opts });
    return { status: 200, json: { ok: true, stored: true } };
  };
  const result = await pushSessionAnalysisEmbedding('sess-abc123', 'summary text here', { requestJson });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/memda/embeddings/upsert');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.body.entityId, 'sess-abc123');
  assert.equal(calls[0].opts.body.entityType, 'session_analysis');
  assert.equal(calls[0].opts.body.text, 'summary text here');
  assert.equal(result.json.ok, true);
});

test('pushSessionAnalysisEmbedding: never throws/rejects even when the upstream call rejects', async () => {
  _resetWarnedForTests();
  const requestJson = async () => { throw new Error('memda unreachable'); };
  // Simulates the analysis-save path: the writer call must resolve, not
  // reject, so a caller that doesn't await it (fire-and-forget) never gets an
  // unhandled rejection, and a caller that does await it never sees the save
  // path fail because Memda was down.
  const result = await pushSessionAnalysisEmbedding('sess-xyz', 'text', { requestJson });
  assert.equal(result.ok, false);
  assert.match(result.error, /memda unreachable/);
});

test('pushSessionAnalysisEmbedding: no-ops on missing sessionId/text without calling memda', async () => {
  let called = false;
  const requestJson = async () => { called = true; return {}; };
  const result = await pushSessionAnalysisEmbedding('', 'text', { requestJson });
  assert.equal(called, false);
  assert.equal(result.skipped, true);
});
