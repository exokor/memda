'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  queryAnalysisFtsRows,
  querySessionSearchFtsCorpus,
} = require('../lib/session-search-query');

test('session search FTS corpus reads message and transcript indexes without a main DB handle', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY,
      ctm_session_id TEXT,
      message_index INTEGER,
      role TEXT,
      text TEXT,
      timestamp TEXT
    );
    CREATE VIRTUAL TABLE session_message_rows_fts USING fts5(text);
    CREATE TABLE session_messages (
      id INTEGER PRIMARY KEY,
      ctm_session_id TEXT,
      message_index INTEGER,
      role TEXT,
      content TEXT,
      created_at TEXT
    );
    CREATE TABLE session_analyses (
      ctm_session_id TEXT PRIMARY KEY,
      title TEXT,
      summary TEXT,
      analyzed_at TEXT
    );
    CREATE VIRTUAL TABLE session_analyses_fts USING fts5(
      title, summary, topics, category, skills_used, first_message, project,
      content='', contentless_delete=1
    );
    CREATE TABLE transcript_files (jsonl_path TEXT PRIMARY KEY, size INTEGER);
    CREATE TABLE transcript_events (
      id INTEGER PRIMARY KEY,
      ctm_session_id TEXT,
      agent_session_id TEXT,
      provider TEXT,
      role TEXT,
      seq INTEGER,
      timestamp TEXT,
      created_at TEXT,
      content TEXT,
      jsonl_path TEXT
    );
    CREATE VIRTUAL TABLE transcript_events_fts USING fts5(content);
    CREATE TABLE fts_index_debt (
      ctm_session_id TEXT PRIMARY KEY,
      min_event_id INTEGER,
      max_event_id INTEGER,
      remaining_rows INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.prepare('INSERT INTO session_message_rows VALUES (?, ?, ?, ?, ?, ?)')
    .run(1, 'ctm-message', 0, 'user', 'main loop freeze in message history', '2026-01-01');
  db.prepare('INSERT INTO session_message_rows_fts(rowid, text) VALUES (?, ?)')
    .run(1, 'main loop freeze in message history');
  db.prepare('INSERT INTO session_messages VALUES (?, ?, ?, ?, ?, ?)')
    .run(1, 'ctm-reference', 0, 'user', 'open exact-reference-needle from the prior session', '2026-01-01');
  db.prepare('INSERT INTO session_analyses VALUES (?, ?, ?, ?)')
    .run('ctm-analysis', 'Main loop freeze analysis', 'Ownership lookup blocked image upload', '2026-01-02');
  db.prepare(`INSERT INTO session_analyses_fts(
    rowid, title, summary, topics, category, skills_used, first_message, project
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    1, 'Main loop freeze analysis', 'Ownership lookup blocked image upload', '', '', '', '', '',
  );
  db.prepare('INSERT INTO transcript_files VALUES (?, ?)').run('/tmp/event.jsonl', 1234);
  db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(1, 'ctm-event', 'agent-event', 'codex', 'assistant', 0, '2026-01-01', '2026-01-01', 'main loop freeze in transcript event', '/tmp/event.jsonl');
  db.prepare('INSERT INTO transcript_events_fts(rowid, content) VALUES (?, ?)')
    .run(1, 'main loop freeze in transcript event');
  const insertEvent = db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insertEvent.run(10, 'ctm-lagged', 'agent-lagged', 'codex', 'user', 0, '', '', 'lagged one', '/tmp/event.jsonl');
  insertEvent.run(11, 'ctm-other', 'agent-other', 'codex', 'user', 0, '', '', 'interleaved', '/tmp/event.jsonl');
  insertEvent.run(12, 'ctm-lagged', 'agent-lagged', 'codex', 'assistant', 1, '', '', 'lagged two', '/tmp/event.jsonl');
  db.prepare('INSERT INTO fts_index_debt VALUES (?, ?, ?, ?)').run('ctm-lagged', 10, 12, 2);

  const result = querySessionSearchFtsCorpus(db, {
    query: 'main loop freeze',
    terms: ['main', 'loop', 'freeze'],
    descriptive: true,
    messageLimit: 50,
    eventLimit: 50,
    referenceTerms: ['exact-reference-needle'],
    referenceLimit: 50,
  });
  db.close();

  assert.equal(result.messageRows[0].session_id, 'ctm-message');
  assert.match(result.messageRows[0].h_content, /<mark>/);
  assert.equal(result.messageRows[0].term_hits, 3);
  assert.equal(result.eventRows[0].session_id, 'ctm-event');
  assert.equal(result.eventRows[0].file_size, 1234);
  assert.match(result.eventRows[0].h_content, /<mark>/);
  assert.equal(result.analysisFtsRows[0].session_id, 'ctm-analysis');
  assert.equal(result.analysisRows[0].ctm_session_id, 'ctm-analysis');
  assert.equal(result.referenceRows[0].session_id, 'ctm-reference');
  assert.equal(result.ftsLagRows, 2);
});

test('message FTS reports full-content term coverage even when the display snippet omits a term', () => {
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
    const spacer = ' filler'.repeat(80);
    const content = `alpha${spacer} beta`;
    db.prepare('INSERT INTO session_message_rows VALUES (?, ?, ?, ?, ?)')
      .run(1, 'coverage-session', 0, 'user', content);
    db.prepare('INSERT INTO session_message_rows_fts(rowid, text) VALUES (?, ?)')
      .run(1, content);

    const result = querySessionSearchFtsCorpus(db, {
      query: 'alpha beta',
      terms: ['alpha', 'beta'],
      messageLimit: 10,
    });

    assert.equal(result.messageRows[0].term_hits, 2);
    assert.doesNotMatch(result.messageRows[0].h_content, /beta/i);
  } finally {
    db.close();
  }
});

test('analysis FTS rowids remain mapped to their own sessions after a middle deletion and reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-fts-rowids-'));
  const dbPath = path.join(dir, 'search.db');
  let db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_analyses (
        ctm_session_id TEXT PRIMARY KEY,
        title TEXT,
        summary TEXT,
        analyzed_at TEXT
      );
      CREATE VIRTUAL TABLE session_analyses_fts USING fts5(
        title, summary, topics, category, skills_used, first_message, project,
        content='', contentless_delete=1
      );
    `);
    const insertAnalysis = db.prepare(
      'INSERT INTO session_analyses(ctm_session_id, title, summary, analyzed_at) VALUES (?, ?, ?, ?)'
    );
    const insertFts = db.prepare(`
      INSERT INTO session_analyses_fts(
        rowid, title, summary, topics, category, skills_used, first_message, project
      ) VALUES (?, ?, ?, '', '', '', '', '')
    `);
    for (const [id, title] of [
      ['ctm-alpha', 'alpha image'],
      ['ctm-beta', 'beta image'],
      ['ctm-gamma', 'gamma image'],
    ]) {
      const rowid = insertAnalysis.run(id, title, '', '2026-01-01').lastInsertRowid;
      insertFts.run(rowid, title, '');
    }
    const betaRowid = db.prepare(
      'SELECT rowid FROM session_analyses WHERE ctm_session_id = ?'
    ).get('ctm-beta').rowid;
    db.prepare('DELETE FROM session_analyses_fts WHERE rowid = ?').run(betaRowid);
    db.prepare('DELETE FROM session_analyses WHERE ctm_session_id = ?').run('ctm-beta');
    const deltaRowid = insertAnalysis.run('ctm-delta', 'delta image', '', '2026-01-02').lastInsertRowid;
    insertFts.run(deltaRowid, 'delta image', '');

    db.close();
    db = new Database(dbPath);

    assert.equal(queryAnalysisFtsRows(db, 'gamma', 10)[0]?.session_id, 'ctm-gamma');
    assert.equal(queryAnalysisFtsRows(db, 'delta', 10)[0]?.session_id, 'ctm-delta');
  } finally {
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
