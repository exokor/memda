'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { querySessionSearchStatus } = require('../lib/search-status-query');

function fakeDb() {
  let dataVersion = 1;
  let queryCount = 0;
  return {
    pragma(name, options) {
      assert.equal(name, 'data_version');
      assert.deepEqual(options, { simple: true });
      return dataVersion;
    },
    prepare(sql) {
      assert.match(sql, /COUNT\(\*\) FROM session_analyses/);
      return {
        get(model) {
          queryCount += 1;
          return {
            total_sessions: 9,
            has_analysis_fts: 1,
            has_message_fts: 1,
            embedded_sessions: model === 'model-a' ? 7 : 0,
          };
        },
      };
    },
    advance() { dataVersion += 1; },
    queryCount() { return queryCount; },
  };
}

test('search-status counts are cached by SQLite data_version and model', () => {
  const db = fakeDb();
  const first = querySessionSearchStatus(db, 'model-a');
  const second = querySessionSearchStatus(db, 'model-a');
  assert.equal(first.cacheHit, false);
  assert.equal(second.cacheHit, true);
  assert.equal(second.totalSessions, 9);
  assert.equal(second.embeddedSessions, 7);
  assert.equal(db.queryCount(), 1, 'unchanged watermark avoids rerunning count queries');

  querySessionSearchStatus(db, 'model-b');
  assert.equal(db.queryCount(), 2, 'model changes invalidate the embedding count');
  db.advance();
  querySessionSearchStatus(db, 'model-b');
  assert.equal(db.queryCount(), 3, 'database writes invalidate the count projection');
});

test('search-status discovers the populated session-analysis model off-thread', () => {
  let countQueryModel = null;
  const db = {
    pragma: () => 1,
    prepare(sql) {
      if (/GROUP BY model/.test(sql)) return { get: () => ({ model: 'indexed-model' }) };
      return { get: (model) => {
        countQueryModel = model;
        return { total_sessions: 4, has_analysis_fts: 1, has_message_fts: 1, embedded_sessions: 3 };
      } };
    },
  };
  const status = querySessionSearchStatus(db);
  assert.equal(countQueryModel, 'indexed-model');
  assert.equal(status.embeddingModel, 'indexed-model');
  assert.equal(status.embeddedSessions, 3);
});

test('search-status HTTP path degrades to stale data without opening the main DB', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // The /api/sessions/search-status dispatch wiring
  // moved from server.js's legacy chain to lib/api/sessions.js (registry
  // seam, lib/api-router.js) -- the route's own body is still just
  // `apiSessionSearchStatus(res)` there, so re-pin the slice to that module.
  const sessionsApiSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'sessions.js')));
  const route = sessionsApiSource.slice(
    sessionsApiSource.indexOf("path: '/api/sessions/search-status'"),
    sessionsApiSource.indexOf("path: '/api/sessions/ai-search'"),
  );
  assert.match(route, /apiSessionSearchStatus\(res\)/);
  assert.doesNotMatch(route, /getDb\(\)|prepare\(/);
  assert.match(source, /_runReadPoolOp\('sessionSearchStatus'/);
  assert.match(source, /degradeInsteadOfMain\('sessionSearchStatus'/);
});
