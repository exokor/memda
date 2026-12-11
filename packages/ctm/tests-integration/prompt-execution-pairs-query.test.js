'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { queryPromptExecutionPairs } = require('../lib/prompt-executions-query');

let tmpDir;
let db;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-prompt-pairs-'));
  const Database = loadSqliteDriver({ source: 'prompt-execution-pairs-test' });
  db = new Database(path.join(tmpDir, 'pairs.db'));
  db.exec(`
    CREATE TABLE prompt_executions (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      message_text TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      tool_uses TEXT DEFAULT '[]',
      project_path TEXT DEFAULT '',
      executed_at TEXT,
      UNIQUE(session_id, message_index)
    );
    CREATE INDEX idx_pe_harvest_pairs
      ON prompt_executions(role, executed_at, session_id, message_index);
  `);
  const insert = db.prepare(`
    INSERT INTO prompt_executions
      (id, session_id, message_text, message_index, role, tool_uses, project_path, executed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const rows = [
    [1, 's-a', 'first user prompt is long enough', 0, 'user', '[]', '/a', '2026-07-14T01:00:00.000Z'],
    [2, 's-a', 'first assistant response is long enough', 1, 'assistant', '[{"name":"Read"}]', '/a', '2026-07-14T01:00:01.000Z'],
    [3, 's-b', 'second user prompt is long enough', 0, 'user', '[]', '/b', '2026-07-14T01:00:00.000Z'],
    [4, 's-b', 'second assistant response is long enough', 1, 'assistant', '[]', '/b', '2026-07-14T01:00:01.000Z'],
    [5, 's-a', 'third user prompt is long enough', 2, 'user', '[]', '/a', '2026-07-14T02:00:00.000Z'],
    [6, 's-a', 'third assistant response is long enough', 3, 'assistant', '[]', '/a', '2026-07-14T02:00:01.000Z'],
    [7, 's-c', 'short', 0, 'user', '[]', '/c', '2026-07-14T03:00:00.000Z'],
    [8, 's-c', 'short', 1, 'assistant', '[]', '/c', '2026-07-14T03:00:01.000Z'],
  ];
  for (const row of rows) insert.run(...row);
});

after(() => {
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('paired execution pages are bounded and expose a stable composite cursor', () => {
  const page = queryPromptExecutionPairs(db, { limit: 2 });

  assert.equal(page.pairs.length, 2);
  assert.deepEqual(page.pairs.map(row => row.session_id), ['s-a', 's-b']);
  // The bounded harvest/read projection deliberately strips tool payloads;
  // paired prompt pages carry prose only and expose a stable empty envelope.
  assert.equal(page.pairs[0].tool_uses, '[]');
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.nextCursor, {
    executedAt: '2026-07-14T01:00:00.000Z',
    sessionId: 's-b',
    messageIndex: 0,
  });
});

test('paired execution pages resume after equal timestamps without duplicates or gaps', () => {
  const first = queryPromptExecutionPairs(db, { limit: 2 });
  const second = queryPromptExecutionPairs(db, {
    limit: 2,
    after: first.nextCursor.executedAt,
    afterSessionId: first.nextCursor.sessionId,
    afterMessageIndex: first.nextCursor.messageIndex,
  });

  assert.deepEqual(second.pairs.map(row => row.prompt), ['third user prompt is long enough']);
  assert.equal(second.hasMore, false);
  assert.deepEqual(second.nextCursor, {
    executedAt: '2026-07-14T02:00:00.000Z',
    sessionId: 's-a',
    messageIndex: 2,
  });
});

test('timestamp-only cursors retain the legacy strict-after behavior', () => {
  const page = queryPromptExecutionPairs(db, {
    limit: 10,
    after: '2026-07-14T01:00:00.000Z',
  });
  assert.deepEqual(page.pairs.map(row => row.prompt), ['third user prompt is long enough']);
});

test('single-turn pair pages exclude sessions with multiple user messages', () => {
  const page = queryPromptExecutionPairs(db, { limit: 10, singleTurnOnly: true });
  assert.deepEqual(page.pairs.map(row => row.session_id), ['s-b']);
});

test('multi-turn session pages return bounded ordered messages without single-turn sessions', () => {
  const { queryPromptExecutionSessions } = require('../lib/prompt-executions-query');
  const page = queryPromptExecutionSessions(db, {
    limit: 3,
    maxMessages: 10,
    maxMessageChars: 12,
  });

  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].session_id, 's-a');
  assert.equal(page.sessions[0].started_at, '2026-07-14T01:00:00.000Z');
  assert.deepEqual(page.sessions[0].messages.map(row => row.message_index), [0, 1, 2, 3]);
  assert.deepEqual(
    page.sessions[0].messages.map(row => row.message_text),
    ['first user p', 'first assist', 'third user p', 'third assist'],
  );
  assert.deepEqual(page.nextCursor, {
    startedAt: '2026-07-14T01:00:00.000Z',
    sessionId: 's-a',
  });
  assert.equal(page.hasMore, false);
});

test('multi-turn session pages keep the replay watermark separate from the page cursor', () => {
  const { queryPromptExecutionSessions } = require('../lib/prompt-executions-query');
  const insert = db.prepare(`
    INSERT INTO prompt_executions
      (session_id, message_text, message_index, role, tool_uses, project_path, executed_at)
    VALUES (?, ?, ?, ?, '[]', '/cursor', ?)
  `);
  const addSession = (sessionId, times) => {
    times.forEach((executedAt, index) => insert.run(
      sessionId,
      `${sessionId} message ${index} is long enough`,
      index,
      index % 2 === 0 ? 'user' : 'assistant',
      executedAt,
    ));
  };

  db.exec('BEGIN');
  try {
    addSession('cursor-old-active', [
      '2026-07-14T03:00:00.000Z',
      '2026-07-14T03:00:01.000Z',
      '2026-07-14T04:05:00.000Z',
      '2026-07-14T04:05:01.000Z',
      '2026-07-14T05:00:00.000Z',
      '2026-07-14T05:00:01.000Z',
    ]);
    addSession('cursor-new-a', [
      '2026-07-14T04:10:00.000Z',
      '2026-07-14T04:10:01.000Z',
      '2026-07-14T04:11:00.000Z',
      '2026-07-14T04:11:01.000Z',
    ]);
    addSession('cursor-new-b', [
      '2026-07-14T04:20:00.000Z',
      '2026-07-14T04:20:01.000Z',
      '2026-07-14T04:21:00.000Z',
      '2026-07-14T04:21:01.000Z',
    ]);

    const after = '2026-07-14T04:00:00.000Z';
    const seen = [];
    let pageCursor = null;
    for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
      const page = queryPromptExecutionSessions(db, {
        after,
        afterStartedAt: pageCursor?.startedAt,
        afterSessionId: pageCursor?.sessionId,
        limit: 1,
        maxMessages: 10,
      });
      seen.push(...page.sessions.map(session => session.session_id));
      pageCursor = page.nextCursor;
      if (!page.hasMore) break;
    }

    assert.deepEqual(seen, ['cursor-old-active', 'cursor-new-a', 'cursor-new-b']);
  } finally {
    db.exec('ROLLBACK');
  }
});
