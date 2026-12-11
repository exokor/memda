'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { cursorTailGuard } = require('../lib/conversation-import/source-checkpoint');
const { decodeTranscriptHistoryCursor, getTranscriptHistoryWindow, selectMainClaudeTranscript } = require('../lib/transcript-history-window');

const SECRET = crypto.randomBytes(32);

function schema(db) {
  // Fixture-only DDL. The production history adapter is strictly read-only.
  db.exec(`
    CREATE TABLE transcript_files (
      jsonl_path TEXT PRIMARY KEY, agent_session_id TEXT NOT NULL, ctm_session_id TEXT,
      provider TEXT, dev TEXT, ino TEXT, size INTEGER DEFAULT 0, mtime_ms REAL DEFAULT 0,
      offset INTEGER DEFAULT 0, partial_line TEXT DEFAULT '', parser_version INTEGER DEFAULT 3,
      cursor_guard TEXT DEFAULT '', status TEXT DEFAULT 'ok', last_error TEXT DEFAULT ''
    );
    CREATE TABLE transcript_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT, agent_session_id TEXT NOT NULL,
      provider TEXT, jsonl_path TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL,
      timestamp TEXT, content TEXT NOT NULL, byte_start INTEGER DEFAULT 0, byte_end INTEGER DEFAULT 0,
      event_hash TEXT NOT NULL, metadata_json TEXT DEFAULT '{}'
    );
    CREATE INDEX idx_transcript_events_ctm_seq ON transcript_events(ctm_session_id, seq);
    CREATE INDEX idx_transcript_events_ctm_id ON transcript_events(ctm_session_id, id);
    CREATE INDEX idx_transcript_events_agent_seq ON transcript_events(agent_session_id, seq);
    CREATE INDEX idx_transcript_events_agent_history
      ON transcript_events(agent_session_id, COALESCE(timestamp, ''), seq, id);
    CREATE INDEX idx_transcript_events_time ON transcript_events(timestamp);
    CREATE INDEX idx_transcript_events_ctm_history
      ON transcript_events(ctm_session_id, COALESCE(timestamp, ''), agent_session_id, seq, id);
    CREATE TABLE transcript_byte_backfill_ranges (
      jsonl_path TEXT PRIMARY KEY, ctm_session_id TEXT NOT NULL,
      start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, status TEXT NOT NULL
    );
  `);
}

function fixture(count = 4, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-window-'));
  const file = path.join(dir, 'session.jsonl');
  const dbPath = options.fileBacked ? path.join(dir, 'history.db') : ':memory:';
  const db = new Database(dbPath);
  if (options.fileBacked) db.pragma('journal_mode = WAL');
  schema(db);
  const records = Array.from({ length: count }, (_, index) => `${JSON.stringify({
    type: index % 2 ? 'assistant' : 'user', message: { content: `message-${index}` },
  })}\n`);
  fs.writeFileSync(file, records.join(''));
  const stat = fs.statSync(file);
  db.prepare(`INSERT INTO transcript_files
    (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,
     parser_version,cursor_guard,status,last_error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    file, 'agent-1', 'session-1', 'codex', String(stat.dev), String(stat.ino), stat.size,
    stat.mtimeMs, stat.size, 3, cursorTailGuard(file, stat.size), 'ok', '',
  );
  const insert = db.prepare(`INSERT INTO transcript_events
    (ctm_session_id,agent_session_id,provider,jsonl_path,seq,role,timestamp,content,
     byte_start,byte_end,event_hash,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  let offset = 0;
  records.forEach((record, index) => {
    const end = offset + Buffer.byteLength(record);
    insert.run('session-1', 'agent-1', 'codex', file, index, index % 2 ? 'assistant' : 'user',
      new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(), `message-${index}`,
      offset, end, `hash-${index}`, '{}');
    offset = end;
  });
  return { db, dbPath, dir, file,
    close() { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function read(fx, options = {}) {
  return getTranscriptHistoryWindow(fx.db, {
    sessionId: 'session-1', provider: 'codex', cursorSecret: SECRET,
    maxRows: 2, maxBytes: 4096, ...options,
  });
}

test('merged key streams retain SQLite binary order for mixed-case agent identities', () => {
  const fx = fixture(2);
  try {
    fx.db.prepare('UPDATE transcript_events SET timestamp=?').run('2026-01-01T00:00:00Z');
    fx.db.prepare('UPDATE transcript_events SET agent_session_id=? WHERE seq=0').run('Z-agent');
    fx.db.prepare('UPDATE transcript_events SET agent_session_id=? WHERE seq=1').run('a-agent');
    const result = read(fx, { maxRows: 10, maxBytes: 65536 });
    assert.deepEqual(result.rows, ['message-0', 'message-1']);
  } finally { fx.close(); }
});

test('a cursor covers every supported source fence without expiring on its next page', () => {
  const fx = fixture(2);
  try {
    for (let index = 1; index < 16; index += 1) {
      const alias = path.join(fx.dir, `source-${index}.jsonl`);
      fs.linkSync(fx.file, alias);
      fx.db.prepare(`INSERT INTO transcript_files
        (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,offset,parser_version,cursor_guard,status,last_error)
        SELECT ?,agent_session_id,ctm_session_id,provider,dev,ino,size,offset,parser_version,cursor_guard,status,last_error
        FROM transcript_files WHERE jsonl_path=?`).run(alias, fx.file);
    }
    const first = read(fx, { maxRows: 1, maxBytes: 65536 });
    assert.ok(first.olderCursor);
    const second = read(fx, { maxRows: 1, maxBytes: 65536, cursor: first.olderCursor });
    assert.equal(second.state, 'ready');
    assert.deepEqual(second.rows, ['message-0']);
  } finally { fx.close(); }
});

test('an unregistered source is not reported as a verified empty transcript', () => {
  const fx = fixture(0);
  try {
    assert.equal(read(fx).state, 'empty');
    fx.db.prepare('DELETE FROM transcript_files').run();
    const missing = read(fx);
    assert.equal(missing.state, 'source-missing');
    assert.equal(missing.reachedStart, false);
    assert.equal(missing.reachedSnapshotTail, false);
  } finally { fx.close(); }
});

test('zero indexed rows with pending prefix work remains raw-readable when the Codex source is nonempty', () => {
  const fx = fixture(1);
  try {
    fx.db.prepare('DELETE FROM transcript_events').run();
    fs.writeFileSync(fx.file, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'message-0' } }) + '\n');
    fx.db.prepare('UPDATE transcript_files SET size=?, offset=?').run(fs.statSync(fx.file).size, fs.statSync(fx.file).size);
    fx.db.prepare('INSERT INTO transcript_byte_backfill_ranges VALUES (?, ?, 0, ?, ?)')
      .run(fx.file, 'session-1', fs.statSync(fx.file).size, 'pending');
    const pending = read(fx, { maxRows: 4 }); // the prompt row is followed by two blank rows
    assert.equal(pending.state, 'ready');
    assert.match(pending.rows.join('\n'), /message-0/);
  } finally { fx.close(); }
});

test('a codex source without retired transcript events pages structured tool records from its bounded file tail', () => {
  const fx = fixture(0);
  try {
    const records = [
      { timestamp: '2026-01-01T00:00:00.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'hello' } },
      { timestamp: '2026-01-01T00:00:01.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":"pwd"}', call_id: 'call-1' } },
      { timestamp: '2026-01-01T00:00:02.000Z', type: 'response_item', payload: { type: 'function_call_output', output: 'ok', call_id: 'call-1' } },
    ];
    fs.writeFileSync(fx.file, records.map((row) => JSON.stringify(row) + '\n').join(''));
    const stat = fs.statSync(fx.file);
    fx.db.prepare('UPDATE transcript_files SET size=?,offset=?,dev=?,ino=?,cursor_guard=? WHERE jsonl_path=?')
      .run(stat.size, stat.size, String(stat.dev), String(stat.ino), cursorTailGuard(fx.file, stat.size), fx.file);
    const page = read(fx, { maxRows: 20, maxBytes: 65536 });
    assert.equal(page.state, 'ready');
    assert.equal(page.source, 'transcript');
    assert.match(page.rows.join('\n'), /pwd/);
    assert.match(page.rows.join('\n'), /ok/);
  } finally { fx.close(); }
});

test('snapshot-fenced keyset pages do not drift after append', () => {
  const fx = fixture();
  try {
    const first = read(fx);
    assert.ok(Buffer.byteLength(JSON.stringify(first), 'utf8') <= 4096,
      'the complete serialized response respects maxBytes');
    assert.deepEqual(first.rows, ['message-2', 'message-3']);
    const record = `${JSON.stringify({ type: 'assistant', message: { content: 'message-4' } })}\n`;
    const start = fs.statSync(fx.file).size;
    fs.appendFileSync(fx.file, record);
    const stat = fs.statSync(fx.file);
    fx.db.prepare('UPDATE transcript_files SET size=?,mtime_ms=?,offset=?,cursor_guard=? WHERE jsonl_path=?')
      .run(stat.size, stat.mtimeMs, stat.size, cursorTailGuard(fx.file, stat.size), fx.file);
    fx.db.prepare(`INSERT INTO transcript_events
      (ctm_session_id,agent_session_id,provider,jsonl_path,seq,role,timestamp,content,
       byte_start,byte_end,event_hash,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'session-1', 'agent-1', 'codex', fx.file, 4, 'assistant',
      '2026-01-01T00:00:04.000Z', 'message-4', start, stat.size, 'hash-4', '{}');
    const second = read(fx, { cursor: first.olderCursor });
    assert.deepEqual(second.rows, ['message-0', 'message-1']);
    assert.equal(second.snapshot.highWaterMark, first.snapshot.highWaterMark);
    assert.equal(decodeTranscriptHistoryCursor(first.olderCursor, SECRET).snapshotHwm, 4);
    assert.deepEqual(
      decodeTranscriptHistoryCursor(second.newerCursor, SECRET).sourceFences,
      decodeTranscriptHistoryCursor(first.olderCursor, SECRET).sourceFences,
      'continuation cursors retain the snapshot source offset instead of advancing to the live file',
    );
  } finally { fx.close(); }
});

test('the table lane answers snapshot.mtimeMs: the newest source file\'s mtime', () => {
  const fx = fixture(3);
  try {
    const when = new Date('2026-03-04T05:06:07.000Z');
    fs.utimesSync(fx.file, when, when);
    const first = read(fx);
    assert.equal(first.snapshot.mtimeMs, Math.floor(fs.statSync(fx.file).mtimeMs));
    assert.equal(first.snapshot.mtimeMs, when.getTime());
    assert.equal(typeof first.snapshot.generation, 'string');
    assert.equal(first.snapshot.highWaterMark, 3);
  } finally { fx.close(); }
});

test('a cursor expires when its scoped boundary row is deleted and rebuilt above the HWM', () => {
  const fx = fixture(4);
  try {
    const page = read(fx, { maxRows: 2 });
    const cursor = decodeTranscriptHistoryCursor(page.olderCursor, SECRET);
    const boundaryId = Number(cursor.key.split('\0').at(-1));
    const boundary = fx.db.prepare('SELECT * FROM transcript_events WHERE id=?').get(boundaryId);
    fx.db.prepare('DELETE FROM transcript_events WHERE id=?').run(boundaryId);
    fx.db.prepare(`INSERT INTO transcript_events
      (ctm_session_id,agent_session_id,provider,jsonl_path,seq,role,timestamp,content,
       byte_start,byte_end,event_hash,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      boundary.ctm_session_id, boundary.agent_session_id, boundary.provider, boundary.jsonl_path,
      boundary.seq, boundary.role, boundary.timestamp, boundary.content,
      boundary.byte_start, boundary.byte_end, boundary.event_hash, boundary.metadata_json,
    );

    const expired = read(fx, { cursor: page.olderCursor });
    assert.equal(expired.ok, false);
    assert.equal(expired.state, 'cursor-expired');
    assert.equal(expired.coverage.reason, 'cursor-boundary-invalid');
    assert.equal(expired.reachedStart, false);
    assert.equal(expired.reachedSnapshotTail, false);
  } finally { fx.close(); }
});

test('a cursor expires when its boundary ordering key or indexed revision changes', () => {
  for (const mutate of [
    (db, id) => db.prepare('UPDATE transcript_events SET timestamp=? WHERE id=?')
      .run('2025-01-01T00:00:00.000Z', id),
    (db, id) => db.prepare('UPDATE transcript_events SET event_hash=?,content=? WHERE id=?')
      .run('reprojected-hash', 'reprojected-content', id),
  ]) {
    const fx = fixture(4);
    try {
      const page = read(fx, { maxRows: 2 });
      const cursor = decodeTranscriptHistoryCursor(page.olderCursor, SECRET);
      const boundaryId = Number(cursor.key.split('\0').at(-1));
      mutate(fx.db, boundaryId);
      const expired = read(fx, { cursor: page.olderCursor });
      assert.equal(expired.ok, false);
      assert.equal(expired.state, 'cursor-expired');
      assert.equal(expired.coverage.reason, 'cursor-boundary-invalid');
      assert.equal(expired.reachedStart, false);
      assert.equal(expired.reachedSnapshotTail, false);
    } finally { fx.close(); }
  }
});

test('a raw fragment cursor expires if the same indexed revision becomes semantic', () => {
  const fx = fixture(1);
  try {
    const raw = `${JSON.stringify({ nested: { content: `start-${'x'.repeat(9000)}-end` } })}\n`;
    fs.writeFileSync(fx.file, raw);
    const stat = fs.statSync(fx.file);
    fx.db.prepare('UPDATE transcript_files SET size=?,mtime_ms=?,offset=?,cursor_guard=?,dev=?,ino=?')
      .run(stat.size, stat.mtimeMs, stat.size, cursorTailGuard(fx.file, stat.size),
        String(stat.dev), String(stat.ino));
    fx.db.prepare('UPDATE transcript_events SET content=?,byte_start=0,byte_end=?,metadata_json=? WHERE id=1')
      .run('preview', stat.size, JSON.stringify({ ctmOverflow: { originalBytes: stat.size } }));
    const page = read(fx, { maxRows: 1, maxBytes: 4096 });
    const cursor = decodeTranscriptHistoryCursor(page.olderCursor, SECRET);
    assert.ok(cursor.fragmentOffset > 0);
    assert.match(cursor.boundaryRevision, /raw/);

    fx.db.prepare("UPDATE transcript_events SET content=?,metadata_json='{}' WHERE id=1")
      .run('full semantic projection');
    const expired = read(fx, { direction: 'older', cursor: page.olderCursor, maxRows: 1 });
    assert.equal(expired.ok, false);
    assert.equal(expired.state, 'cursor-expired');
    assert.equal(expired.coverage.reason, 'cursor-boundary-invalid');
    assert.equal(expired.reachedStart, false);
    assert.equal(expired.reachedSnapshotTail, false);
  } finally { fx.close(); }
});

test('one request observes one SQLite snapshot while the importer commits concurrently', () => {
  const fx = fixture(4, { fileBacked: true });
  const reader = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
  const writer = new Database(fx.dbPath);
  let raced = false;
  const racingDb = new Proxy(reader, {
    get(target, prop) {
      if (prop !== 'prepare') {
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (sql) => {
        const statement = target.prepare(sql);
        if (!String(sql).includes('FROM transcript_files')) return statement;
        return new Proxy(statement, {
          get(statementTarget, statementProp) {
            if (statementProp !== 'all') {
              const value = statementTarget[statementProp];
              return typeof value === 'function' ? value.bind(statementTarget) : value;
            }
            return (...args) => {
              const result = statementTarget.all(...args);
              if (!raced) {
                raced = true;
                writer.prepare('UPDATE transcript_events SET content=? WHERE id=?')
                  .run('message-3-from-new-import-snapshot', 4);
              }
              return result;
            };
          },
        });
      };
    },
  });
  try {
    const page = getTranscriptHistoryWindow(racingDb, {
      sessionId: 'session-1', provider: 'codex', cursorSecret: SECRET,
      maxRows: 2, maxBytes: 4096,
    });
    assert.equal(raced, true, 'the writer committed after descriptor selection');
    assert.deepEqual(page.rows, ['message-2', 'message-3']);
    assert.equal(writer.prepare('SELECT content FROM transcript_events WHERE id=4').get().content,
      'message-3-from-new-import-snapshot');
  } finally {
    reader.close();
    writer.close();
    fx.close();
  }
});

test('unindexed live-file append keeps already indexed older history readable', () => {
  const fx = fixture(2);
  try {
    fs.appendFileSync(fx.file, `${JSON.stringify({ message: { content: 'not indexed yet' } })}\n`);
    const page = read(fx, { maxRows: 10 });
    assert.deepEqual(page.rows, ['message-0', 'message-1']);
    assert.equal(page.state, 'indexing');
    assert.equal(page.coverage.complete, false);
    assert.equal(page.coverage.reason, 'index-pending');
  } finally { fx.close(); }
});

test('more than 100 older pages and then newer pages reach every item exactly once', () => {
  const fx = fixture(243);
  try {
    const backwards = [];
    let page = read(fx);
    while (true) {
      backwards.unshift(...page.rows);
      if (page.reachedStart) break;
      page = read(fx, { direction: 'older', cursor: page.olderCursor });
    }
    assert.deepEqual(backwards, Array.from({ length: 243 }, (_, i) => `message-${i}`));
    const forwards = [...page.rows];
    while (!page.reachedSnapshotTail) {
      page = read(fx, { direction: 'newer', cursor: page.newerCursor });
      forwards.push(...page.rows);
    }
    assert.deepEqual(forwards, Array.from({ length: 243 }, (_, i) => `message-${i}`));
  } finally { fx.close(); }
});

test('production keyset index satisfies deep order without a temporary sort', () => {
  const fx = fixture(243);
  try {
    const plan = fx.db.prepare(`EXPLAIN QUERY PLAN
      SELECT id,agent_session_id,COALESCE(timestamp,'') timestamp,seq
      FROM transcript_events INDEXED BY idx_transcript_events_ctm_history
      WHERE ctm_session_id IN (?) AND lower(provider)=? AND id<=?
      ORDER BY COALESCE(timestamp,'') DESC,agent_session_id DESC,seq DESC,id DESC LIMIT ?`)
      .all('session-1', 'codex', 243, 2).map((row) => String(row.detail || '')).join('\n');
    assert.match(plan, /idx_transcript_events_ctm_history/);
    assert.doesNotMatch(plan, /USE TEMP B-TREE/);
  } finally { fx.close(); }
});

test('oversized content is complete bounded raw-record fragments with valid UTF-8', () => {
  const fx = fixture(1);
  try {
    const raw = `${JSON.stringify({ nested: { content: `start-${'🙂漢字'.repeat(900)}-end` } })}\n`;
    fs.writeFileSync(fx.file, raw);
    const stat = fs.statSync(fx.file);
    fx.db.prepare('UPDATE transcript_files SET size=?,mtime_ms=?,offset=?,cursor_guard=?,dev=?,ino=?')
      .run(stat.size, stat.mtimeMs, stat.size, cursorTailGuard(fx.file, stat.size),
        String(stat.dev), String(stat.ino));
    fx.db.prepare('UPDATE transcript_events SET content=?,byte_start=0,byte_end=?,metadata_json=? WHERE id=1')
      .run('preview', stat.size, JSON.stringify({ ctmOverflow: { originalBytes: stat.size } }));
    const fragments = [];
    let page = read(fx, { maxRows: 1, maxBytes: 4096 });
    while (true) {
      assert.equal(page.items[0].provenance.representation, 'raw-provider-record');
      assert.equal(page.items[0].provenance.fidelity, 'raw-record');
      assert.ok(page.meta.actualBytesRead <= 4096);
      assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= 4096);
      fragments.unshift(`${page.items[0].content}${page.items[0].terminator}`);
      if (page.reachedStart) break;
      page = read(fx, { direction: 'older', cursor: page.olderCursor, maxRows: 1, maxBytes: 4096 });
    }
    assert.equal(fragments.join(''), raw);
  } finally { fx.close(); }
});

test('raw hydration rejects a replacement opened after the source probe', () => {
  const fx = fixture(1);
  try {
    const original = `${JSON.stringify({ message: { content: 'original raw record' } })}\n`;
    fs.writeFileSync(fx.file, original);
    const stat = fs.statSync(fx.file);
    fx.db.prepare('UPDATE transcript_files SET size=?,mtime_ms=?,offset=?,cursor_guard=?,dev=?,ino=?')
      .run(stat.size, stat.mtimeMs, stat.size, cursorTailGuard(fx.file, stat.size),
        String(stat.dev), String(stat.ino));
    fx.db.prepare('UPDATE transcript_events SET content=?,byte_start=0,byte_end=?,metadata_json=? WHERE id=1')
      .run('preview-must-not-leak', stat.size,
        JSON.stringify({ ctmOverflow: { originalBytes: stat.size } }));

    let opens = 0;
    const fileOps = {
      statSync: fs.statSync.bind(fs),
      fstatSync: fs.fstatSync.bind(fs),
      readSync: fs.readSync.bind(fs),
      closeSync: fs.closeSync.bind(fs),
      openSync(filePath, flags) {
        opens += 1;
        if (opens === 2) {
          const replacement = path.join(fx.dir, 'replacement.jsonl');
          fs.writeFileSync(replacement, original.replace('original', 'replaced'));
          fs.renameSync(replacement, fx.file);
        }
        return fs.openSync(filePath, flags);
      },
    };
    const page = read(fx, { maxRows: 1, fileOps });
    assert.equal(opens, 2, 'replacement happened between snapshot guard and raw open');
    assert.equal(page.state, 'retryable-error');
    assert.equal(page.coverage.reason, 'source-replaced-during-read');
    assert.deepEqual(page.rows, []);
    assert.equal(page.rows.includes('preview-must-not-leak'), false);
  } finally { fx.close(); }
});

test('rows beyond the pinned committed source offset stop the page without skipping', () => {
  const fx = fixture(2);
  try {
    const firstEnd = fx.db.prepare('SELECT byte_end FROM transcript_events WHERE id=1').get().byte_end;
    fx.db.prepare('UPDATE transcript_files SET offset=?,cursor_guard=? WHERE jsonl_path=?')
      .run(firstEnd, cursorTailGuard(fx.file, firstEnd), fx.file);
    const page = read(fx, { maxRows: 10 });
    assert.equal(page.state, 'indexing');
    assert.equal(page.coverage.complete, false);
    assert.equal(page.coverage.reason, 'row-outside-source-offset');
    assert.equal(page.reachedStart, false);
    assert.equal(page.reachedSnapshotTail, false);
    assert.deepEqual(page.rows, [], 'the reader must retry this boundary, not skip the unfenced row');
  } finally { fx.close(); }
});

test('rewritten source expires old cursor and forged cursors are refused', () => {
  const fx = fixture();
  try {
    const page = read(fx);
    const bad = `${page.olderCursor.slice(0, -1)}${page.olderCursor.endsWith('A') ? 'B' : 'A'}`;
    assert.equal(read(fx, { cursor: bad }).state, 'cursor-expired');
    const size = fs.statSync(fx.file).size;
    fs.writeFileSync(fx.file, `${JSON.stringify({ replacement: true })}\n`.padEnd(size, 'x'));
    const expired = read(fx, { cursor: page.olderCursor });
    assert.equal(expired.state, 'cursor-expired');
    assert.equal(expired.coverage.reason, 'source-rewritten');
  } finally { fx.close(); }
});

test('around uses the always-present anchor cursor inclusively in the same snapshot', () => {
  const fx = fixture();
  try {
    const page = read(fx);
    assert.ok(page.anchor.cursor);
    const restored = read(fx, {
      direction: 'around', cursor: page.anchor.cursor, maxRows: 1, maxBytes: 512, cols: 40,
    });
    assert.equal(restored.items[0].id, page.items[0].id);
    assert.equal(restored.snapshot.highWaterMark, page.snapshot.highWaterMark);
  } finally { fx.close(); }
});

test('around resolves an exact stable item outside the cursor page within the same snapshot', () => {
  const fx = fixture(6);
  try {
    const cursorPage = read(fx, { maxRows: 2 });
    const olderPage = read(fx, { maxRows: 2, cursor: cursorPage.olderCursor });
    const target = olderPage.items[0];
    assert.equal(cursorPage.items.some((item) => item.id === target.id), false);
    const restored = read(fx, {
      direction: 'around', cursor: cursorPage.anchor.cursor,
      anchorItemId: target.id, anchorFragmentOffset: target.fragmentStart,
      maxRows: 1, cols: 17,
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.items[0].id, target.id);
    assert.equal(restored.items[0].fragmentStart, target.fragmentStart);
    assert.equal(restored.snapshot.highWaterMark, cursorPage.snapshot.highWaterMark);
    assert.deepEqual(
      decodeTranscriptHistoryCursor(restored.anchor.cursor, SECRET).sourceFences,
      decodeTranscriptHistoryCursor(cursorPage.anchor.cursor, SECRET).sourceFences,
    );
  } finally { fx.close(); }
});

test('around keeps the exact fragment first and fills remaining rows from following records', () => {
  const fx = fixture(8);
  try {
    const cursorPage = read(fx, { maxRows: 2 });
    const priorPage = read(fx, { maxRows: 4, cursor: cursorPage.olderCursor });
    const target = priorPage.items[0];
    const anchorFragmentOffset = 3;
    const restored = read(fx, {
      direction: 'around', cursor: cursorPage.anchor.cursor,
      anchorItemId: target.id, anchorFragmentOffset,
      maxRows: 4, cols: 80,
    });
    assert.equal(restored.items[0].id, target.id);
    assert.equal(restored.items[0].fragmentStart, anchorFragmentOffset);
    assert.deepEqual(restored.rows, ['sage-2', 'message-3', 'message-4', 'message-5']);
  } finally { fx.close(); }
});

test('around keeps a near-end fragment exact while strongly narrowing columns', () => {
  const fx = fixture(1);
  try {
    const content = '0123456789'.repeat(120);
    fx.db.prepare('UPDATE transcript_events SET content=? WHERE id=1').run(content);
    const cursorPage = read(fx, { maxRows: 500, maxBytes: 64 * 1024, cols: 120 });
    const anchorFragmentOffset = Buffer.byteLength(content) - 17;
    const restored = read(fx, {
      direction: 'around', cursor: cursorPage.anchor.cursor,
      anchorItemId: cursorPage.items[0].id, anchorFragmentOffset,
      maxRows: 500, maxBytes: 64 * 1024, cols: 3,
    });
    assert.equal(restored.items[0].id, cursorPage.items[0].id);
    assert.equal(restored.items[0].fragmentStart, anchorFragmentOffset);
    assert.equal(restored.items.map((item) => item.content + item.terminator).join(''),
      content.slice(anchorFragmentOffset));
  } finally { fx.close(); }
});

test('around anchors an empty record inclusively at fragment zero', () => {
  const fx = fixture(1);
  try {
    fx.db.prepare("UPDATE transcript_events SET content='' WHERE id=1").run();
    const cursorPage = read(fx, { maxRows: 1 });
    const restored = read(fx, {
      direction: 'around', cursor: cursorPage.anchor.cursor,
      anchorItemId: cursorPage.items[0].id, anchorFragmentOffset: 0,
      maxRows: 1, cols: 10,
    });
    assert.equal(restored.items.length, 1);
    assert.equal(restored.items[0].id, cursorPage.items[0].id);
    assert.equal(restored.items[0].fragmentStart, 0);
    assert.equal(restored.items[0].content, '');
  } finally { fx.close(); }
});

test('exact anchors reject invalid identity, offset, scope, direction, and unsigned requests', () => {
  const fx = fixture(2);
  try {
    const cursorPage = read(fx, { maxRows: 2 });
    const target = cursorPage.items[0];
    const other = fx.db.prepare(`INSERT INTO transcript_events
      (ctm_session_id,agent_session_id,provider,jsonl_path,seq,role,timestamp,content,
       byte_start,byte_end,event_hash,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'other-session', 'other-agent', 'codex', fx.file, 99, 'user',
      '2026-01-01T00:01:39.000Z', 'other', 0, 0, 'other-hash', '{}');
    const wrongScopeId = `${cursorPage.snapshot.generation}:other-agent:other-hash:${other.lastInsertRowid}`;
    const common = {
      direction: 'around', cursor: cursorPage.anchor.cursor,
      anchorItemId: target.id, anchorFragmentOffset: target.fragmentStart,
    };
    const invalidId = read(fx, { ...common, anchorItemId: `${target.id}-forged` });
    const invalidScope = read(fx, { ...common, anchorItemId: wrongScopeId });
    const invalidOffset = read(fx, { ...common, anchorFragmentOffset: Buffer.byteLength(target.content) + 1 });
    const invalidDirection = read(fx, { ...common, direction: 'older' });
    const unsigned = read(fx, { ...common, cursor: '' });
    for (const response of [invalidId, invalidScope]) {
      assert.equal(response.ok, false);
      assert.equal(response.state, 'cursor-expired');
      assert.equal(response.coverage.reason, 'anchor-invalid');
    }
    assert.equal(invalidOffset.state, 'cursor-expired');
    assert.equal(invalidOffset.coverage.reason, 'anchor-offset-out-of-range');
    for (const response of [invalidDirection, unsigned]) {
      assert.equal(response.ok, false);
      assert.equal(response.state, 'cursor-expired');
      assert.equal(response.coverage.reason, 'anchor-invalid-request');
    }
  } finally { fx.close(); }
});

test('legacy agent-linked rows share the bounded ordered history without duplication', () => {
  const fx = fixture(1);
  try {
    fx.db.prepare(`INSERT INTO transcript_events
      (ctm_session_id,agent_session_id,provider,jsonl_path,seq,role,timestamp,content,
       byte_start,byte_end,event_hash,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      'agent-1', 'agent-1', 'codex', fx.file, -1, 'user',
      '2025-12-31T23:59:59.000Z', 'legacy-self-link', 0, 0, 'legacy-hash', '{}');
    const page = read(fx, { maxRows: 10 });
    assert.deepEqual(page.rows, ['legacy-self-link', 'message-0']);
  } finally { fx.close(); }
});

test('newline-heavy rows retain only the admitted physical-row suffix', () => {
  const fx = fixture(1);
  try {
    fx.db.prepare('UPDATE transcript_events SET content=? WHERE id=1')
      .run(Array.from({ length: 50_000 }, (_, index) => `line-${index % 10}`).join('\n'));
    const page = read(fx, { maxRows: 1, maxBytes: 256 * 1024 });
    assert.equal(page.items.length, 1);
    assert.equal(page.rows[0], 'line-9');
    assert.ok(page.olderCursor);
    const wireBounded = read(fx, { maxRows: 500, maxBytes: 4096 });
    assert.ok(Buffer.byteLength(JSON.stringify(wireBounded), 'utf8') <= 4096,
      'row metadata and duplicated rows/items content are included in the response budget');
  } finally { fx.close(); }
});

test('pending older byte backfill never claims the retained beginning', () => {
  const fx = fixture(1);
  try {
    fx.db.prepare(`INSERT INTO transcript_byte_backfill_ranges
      (jsonl_path,ctm_session_id,start_offset,end_offset,status) VALUES (?,?,?,?,?)`)
      .run(fx.file, 'session-1', 0, 50, 'pending');
    const page = read(fx);
    assert.equal(page.reachedStart, false);
    assert.equal(page.olderCursor, null, 'unindexed bytes do not get a non-progress cursor');
    assert.equal(page.state, 'indexing');
    assert.equal(page.coverage.reason, 'prefix-indexing');
  } finally { fx.close(); }
});

test('semantic terminal controls are rendered as inert visible text', () => {
  const fx = fixture(1);
  try {
    fx.db.prepare('UPDATE transcript_events SET content=? WHERE id=1')
      .run('safe\u001b[2Jmiddle\u001b]52;c;ZXZpbA==\u0007end');
    const page = read(fx, { maxRows: 10 });
    assert.equal(page.rows.join(''), 'safe�[2Jmiddle�]52;c;ZXZpbA==�end');
    assert.equal(page.rows.join('').includes('\u001b'), false);
  } finally { fx.close(); }
});

test('source errors and cancellation are not swallowed as previews or empty history', () => {
  const fx = fixture(1);
  try {
    fx.db.prepare('UPDATE transcript_events SET metadata_json=? WHERE id=1')
      .run(JSON.stringify({ ctmOverflow: { originalBytes: 999999 } }));
    assert.throws(() => read(fx, { maxRows: 1, maxBytes: 256, shouldCancel: () => true }),
      (error) => error?.code === 'CTM_READ_POOL_REQUEST_CANCELLED');
    fx.db.prepare("UPDATE transcript_files SET status='pending',offset=0").run();
    assert.equal(read(fx).state, 'indexing');
    fs.rmSync(fx.file);
    const missing = read(fx);
    assert.equal(missing.state, 'source-missing');
    assert.equal(missing.ok, false);
    fx.db.exec('DROP TABLE transcript_events');
    assert.equal(read(fx).state, 'source-missing');
    assert.throws(() => { fx.db.close(); read(fx); });
  } finally { try { fx.close(); } catch {} }
});

test('the read adapter does not create production schema', () => {
  const db = new Database(':memory:');
  try {
    assert.equal(getTranscriptHistoryWindow(db, { sessionId: 'x', cursorSecret: SECRET }).state, 'source-missing');
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(), []);
  } finally { db.close(); }
});

// `claudeFixture` builds a transcript_events-backed fixture, kept only for the codex
// byte-identity regression below (codex still goes through the transcript_events table lane;
// only the claude dispatch changed). Claude's own fixtures (the block further down)
// register just a `transcript_files` row -- no transcript_events row, no importer run.
function claudeFixture(rows, provider = 'claude') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-window-claude-'));
  const file = path.join(dir, 'session.jsonl');
  const db = new Database(':memory:');
  schema(db);
  const records = rows.map((row) => `${JSON.stringify({
    type: row.role === 'assistant' ? 'assistant' : 'user', message: { content: row.text },
  })}\n`);
  fs.writeFileSync(file, records.join(''));
  const stat = fs.statSync(file);
  db.prepare(`INSERT INTO transcript_files
    (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,
     parser_version,cursor_guard,status,last_error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    file, 'agent-1', 'session-1', provider, String(stat.dev), String(stat.ino), stat.size,
    stat.mtimeMs, stat.size, 3, cursorTailGuard(file, stat.size), 'ok', '');
  const insert = db.prepare(`INSERT INTO transcript_events
    (ctm_session_id,agent_session_id,provider,jsonl_path,seq,role,timestamp,content,
     byte_start,byte_end,event_hash,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  let offset = 0;
  records.forEach((record, index) => {
    const end = offset + Buffer.byteLength(record);
    const metaObj = { ...(rows[index].kind ? { kind: rows[index].kind } : {}), ...(rows[index].meta || {}) };
    const meta = JSON.stringify(metaObj);
    insert.run('session-1', 'agent-1', provider, file, index, rows[index].role,
      new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(), rows[index].text,
      offset, end, `hash-${index}`, meta);
    offset = end;
  });
  return { db, dir, file,
    close() { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
// `transcript_events` has
// ZERO claude rows on every real install (see lib/claude-transcript-file-window.js's header for
// the verified finding). Claude's v2 history-window route is dispatched, before any table
// query, straight to that module, which reads and renders the session's JSONL file itself. The
// fixtures below register ONLY a `transcript_files` row -- no importer run, and the fixture db
// never even creates a `transcript_events` table, so a query against it would throw rather than
// silently pass.

const { isClaudeFileCursor, getClaudeTranscriptFileWindow, encodeClaudeFileCursor, decodeClaudeFileCursor,
  isMainTranscriptPath, _internal: ClaudeFileWindowInternal } = require('../lib/claude-transcript-file-window');

function claudeFilesOnlySchema(db) {
  db.exec(`CREATE TABLE transcript_files (
    jsonl_path TEXT PRIMARY KEY, agent_session_id TEXT NOT NULL, ctm_session_id TEXT,
    provider TEXT, dev TEXT, ino TEXT, size INTEGER DEFAULT 0, mtime_ms REAL DEFAULT 0,
    offset INTEGER DEFAULT 0, partial_line TEXT DEFAULT '', parser_version INTEGER DEFAULT 3,
    cursor_guard TEXT DEFAULT '', status TEXT DEFAULT 'ok', last_error TEXT DEFAULT ''
  );`);
}

// Registers a claude JSONL fixture as ONLY a `transcript_files` row. `opts.subagent`/`opts.bak`
// place the file where `_selectSource` (lib/claude-transcript-file-window.js) must reject it as
// the main transcript.
function claudeFileFixture(records, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-window-claude-file-'));
  const relPath = opts.subagent ? 'subagents/sub.jsonl' : opts.bak ? 'session.jsonl.bak' : 'session.jsonl';
  const file = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const stat = fs.statSync(file);
  const db = new Database(':memory:');
  claudeFilesOnlySchema(db);
  db.prepare(`INSERT INTO transcript_files
    (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,status)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    file, 'agent-1', 'session-1', 'claude', String(stat.dev), String(stat.ino), stat.size, stat.mtimeMs, stat.size, 'ok');
  return { db, dir, file, stat,
    close() { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function readClaudeFile(fx, options = {}) {
  return getTranscriptHistoryWindow(fx.db, {
    sessionId: 'session-1', provider: 'claude', cursorSecret: SECRET, cols: 80, maxRows: 5, ...options,
  });
}

// Real claude JSONL record shapes (parseClaudeTranscript's own chain-ordering fields:
// uuid/parentUuid), one turn per record; `compactAfter` inserts a compact_boundary +
// isCompactSummary pair right before that turn index, same pairing the app-view spec fixture
// uses (tests/rendering/scenarios/unified-history-scroll.spec.js).
function claudeTurnRecords(count, { compactAfter } = {}) {
  const records = [];
  let parent = null;
  for (let i = 0; i < count; i++) {
    if (compactAfter != null && i === compactAfter) {
      const cUuid = `compact-${i}`;
      // A MANUAL compact ("trigger":"manual") renders NO rule
      // at the boundary's own position at all (the paired /compact command turn carries the
      // only visible trace) -- this fixture's anchor-paging test needs the rule to exist, so it
      // uses the UNVERIFIED-but-unchanged "auto" trigger rendering path instead.
      records.push({ type: 'system', subtype: 'compact_boundary', uuid: cUuid, parentUuid: parent,
        timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        compactMetadata: { trigger: 'auto', preTokens: 12345 } });
      const sUuid = `summary-${i}`;
      records.push({ type: 'user', uuid: sUuid, parentUuid: cUuid, isCompactSummary: true,
        timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:01.000Z`,
        message: { role: 'user', content: [{ type: 'text', text: 'SUMMARY_TEXT' }] } });
      parent = sUuid;
    }
    const uuid = `t${i}`;
    records.push({ type: i % 2 ? 'assistant' : 'user', uuid, parentUuid: parent,
      timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:02.000Z`,
      message: { role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `TURN_${String(i).padStart(3, '0')}` }] } });
    parent = uuid;
  }
  return records;
}

test('the newest claude window (no cursor) is the renderer tail', () => {
  const fx = claudeFileFixture(claudeTurnRecords(10));
  try {
    const res = readClaudeFile(fx, { maxRows: 3 });
    assert.equal(res.ok, true);
    assert.equal(res.reachedSnapshotTail, true);
    assert.match(res.rows.at(-1).replace(/\x1b\[[0-9;]*m/g, ''), /TURN_009/);
  } finally { fx.close(); }
});

// fold-in: a session with no registered claude main-transcript row
// dispatches straight to getClaudeTranscriptFileWindow's `_emptyResponse('source-missing',
// 'no-main-transcript')` -- the client's refusal toast reads `body.reason` at the TOP level, so
// that value must survive the pass-through unchanged, not just live under coverage/meta.
test('no-main-transcript: the refusal reason is hoisted to the top level for the client toast', () => {
  const fx = claudeFileFixture(claudeTurnRecords(3));
  try {
    fx.db.prepare('DELETE FROM transcript_files').run();
    const res = readClaudeFile(fx, { maxRows: 3 });
    assert.equal(res.state, 'source-missing');
    assert.equal(res.reason, 'no-main-transcript');
    assert.equal(res.coverage.reason, 'no-main-transcript');
    assert.equal(res.meta.reason, 'no-main-transcript');
  } finally { fx.close(); }
});

test('paging older repeatedly reaches reachedStart at row 0', () => {
  const fx = claudeFileFixture(claudeTurnRecords(10));
  try {
    let cursor;
    let last;
    for (let i = 0; i < 20; i += 1) {
      const res = readClaudeFile(fx, { maxRows: 3, direction: 'older', ...(cursor ? { cursor } : {}) });
      last = res;
      if (!res.olderCursor) break;
      cursor = res.olderCursor;
    }
    assert.equal(last.reachedStart, true);
  } finally { fx.close(); }
});

test('the anchor is the newest compact turn; paging older from it ends on the boundary rows', () => {
  const fx = claudeFileFixture(claudeTurnRecords(20, { compactAfter: 10 }));
  try {
    const res = readClaudeFile(fx, { maxRows: 1 });
    assert.ok(res.anchors && res.anchors.compactBoundary, 'anchor is present');
    assert.ok(isClaudeFileCursor(res.anchors.compactBoundary.cursor));
    const page = readClaudeFile(fx, { maxRows: 50, cursor: res.anchors.compactBoundary.cursor, direction: 'older' });
    assert.equal(page.state, 'ready');
    // The anchor sits right after the "compacted" RULE row -- the compact turn's own summary
    // body (its isCompactSummary text) is Claude's own content, the same side of the seam as
    // the app-view rows above it, and must never be fetched through this page.
    assert.match(page.rows.at(-1).replace(/\x1b\[[0-9;]*m/g, ''), /compacted/);
    assert.ok(!page.rows.some((row) => row.includes('SUMMARY_TEXT')), 'the compact summary body never leaks into the older page');
  } finally { fx.close(); }
});

test('no compact turn -> a null anchor', () => {
  const fx = claudeFileFixture(claudeTurnRecords(5));
  try {
    const res = readClaudeFile(fx, { maxRows: 1 });
    assert.deepEqual(res.anchors, { compactBoundary: null });
  } finally { fx.close(); }
});

test('a cursor is stale after the file shrinks below where it was issued', () => {
  // A claude session writes its own JSONL constantly, so staleness can no
  // longer bind to an exact size/mtime match (see the cursorStale comment in
  // lib/claude-transcript-file-window.js) -- only a shrink, an identity change, or an
  // out-of-range index is stale now.
  const fx = claudeFileFixture(claudeTurnRecords(10));
  try {
    const first = readClaudeFile(fx, { maxRows: 3, direction: 'older' });
    assert.ok(first.olderCursor);
    fs.truncateSync(fx.file, Math.floor(fs.statSync(fx.file).size / 2));
    const res = readClaudeFile(fx, { maxRows: 3, direction: 'older', cursor: first.olderCursor });
    assert.equal(res.cursorStale, true);
    assert.equal(res.reachedSnapshotTail, true);
  } finally { fx.close(); }
});

test('append-only growth keeps an older cursor valid -- same older rows, cursorStale absent', () => {
  const fx = claudeFileFixture(claudeTurnRecords(10));
  try {
    const first = readClaudeFile(fx, { maxRows: 3, direction: 'older' });
    assert.ok(first.olderCursor);
    const beforeAppend = readClaudeFile(fx, { maxRows: 3, direction: 'older', cursor: first.olderCursor });
    assert.equal(beforeAppend.cursorStale, undefined);
    fs.appendFileSync(fx.file, `${JSON.stringify({ type: 'assistant', uuid: 'extra', parentUuid: 't9',
      message: { role: 'assistant', content: [{ type: 'text', text: 'EXTRA' }] } })}\n`);
    const afterAppend = readClaudeFile(fx, { maxRows: 3, direction: 'older', cursor: first.olderCursor });
    assert.equal(afterAppend.cursorStale, undefined);
    assert.deepEqual(afterAppend.rows, beforeAppend.rows, 'the same older page, unaffected by the tail append');
  } finally { fx.close(); }
});

test('a cursor minted for one tz zone is stale when replayed under another', () => {
  const fx = claudeFileFixture(claudeTurnRecords(10));
  try {
    const first = readClaudeFile(fx, { maxRows: 3, direction: 'older', tzOffsetMinutes: -420 });
    assert.ok(first.olderCursor);
    const sameZone = readClaudeFile(fx, { maxRows: 3, direction: 'older', cursor: first.olderCursor, tzOffsetMinutes: -420 });
    assert.equal(sameZone.cursorStale, undefined, 'same zone replay is not stale');
    const otherZone = readClaudeFile(fx, { maxRows: 3, direction: 'older', cursor: first.olderCursor, tzOffsetMinutes: 60 });
    assert.equal(otherZone.cursorStale, true, 'a different zone replay is stale');
    // An older cursor minted before this fix carries no `t` at all -- craft that legacy shape
    // by decoding a real cursor and re-encoding it with `t` stripped, then replay it under the
    // SAME zone the rows were rendered at: absent must still be stale, not "any zone".
    const decoded = decodeClaudeFileCursor(first.olderCursor, SECRET);
    const { t: droppedTz, ...legacyPayload } = decoded;
    void droppedTz;
    const legacyCursor = encodeClaudeFileCursor(legacyPayload, SECRET);
    const noTz = readClaudeFile(fx, { maxRows: 3, direction: 'older', cursor: legacyCursor, tzOffsetMinutes: -420 });
    assert.equal(noTz.cursorStale, true, 'a cursor with no `t` at all is stale even under the same zone as the request');
  } finally { fx.close(); }
});

test('append-only growth re-renders only the tail chunk (one cache entry per chunk start, a repeat read is a hit)', () => {
  // The tail chunk's cache key carries its end offset, so it re-renders when the file grows
  // past it; the superseded smaller-end render of the same chunk start is dropped, not accumulated.
  const fx = claudeFileFixture(claudeTurnRecords(50));
  try {
    ClaudeFileWindowInternal._cache.clear();
    readClaudeFile(fx);
    assert.equal(ClaudeFileWindowInternal._cache.size, 1);
    const [[key0, entry0]] = [...ClaudeFileWindowInternal._cache];
    readClaudeFile(fx);
    assert.equal(ClaudeFileWindowInternal._cache.get(key0), entry0, 'an unchanged file is a cache hit (same entry)');
    fs.appendFileSync(fx.file, `${JSON.stringify({ type: 'assistant', uuid: 'extra', parentUuid: 't49',
      message: { role: 'assistant', content: [{ type: 'text', text: 'EXTRA' }] } })}\n`);
    const res = readClaudeFile(fx);
    assert.ok(res.ok);
    assert.ok(res.rows.some((r) => r.includes('EXTRA')), 'the appended record renders');
    assert.equal(ClaudeFileWindowInternal._cache.size, 1, 'the superseded tail render is replaced');
    assert.ok(!ClaudeFileWindowInternal._cache.has(key0));
    assert.ok(res.meta.actualBytesRead > 0 && res.meta.actualBytesRead <= fs.statSync(fx.file).size + 64 * 1024);
  } finally { fx.close(); }
});

test('an append without its trailing newline is not lost -- picked up whole once the newline lands', () => {
  // A JSONL append is not atomic; the writer's last chunk can land without its
  // trailing '\n' yet. `_parseLines`/`_renderFile` must not drop that record, and must not
  // render it half-formed either -- it appears only once the newline (and, here, the next
  // record) lands.
  const fx = claudeFileFixture(claudeTurnRecords(5));
  try {
    const before = readClaudeFile(fx, { maxRows: 50 });
    const partial = { type: 'assistant', uuid: 'partial', parentUuid: 't4',
      message: { role: 'assistant', content: [{ type: 'text', text: 'PARTIAL_NO_NEWLINE_YET' }] } };
    fs.appendFileSync(fx.file, JSON.stringify(partial)); // deliberately no trailing '\n'
    const midway = readClaudeFile(fx, { maxRows: 50 });
    assert.deepEqual(midway.rows, before.rows, 'the partial record is not rendered yet');
    const after1 = { type: 'assistant', uuid: 'after', parentUuid: 'partial',
      message: { role: 'assistant', content: [{ type: 'text', text: 'AFTER_NEWLINE' }] } };
    fs.appendFileSync(fx.file, `\n${JSON.stringify(after1)}\n`);
    const after = readClaudeFile(fx, { maxRows: 50 });
    assert.ok(after.rows.length > before.rows.length, 'both new records are now rendered');
    const flat = after.rows.map((r) => r.replace(/\x1b\[[0-9;]*m/g, ''));
    assert.ok(flat.some((l) => l.includes('PARTIAL_NO_NEWLINE_YET')), 'the once-partial record is present');
    assert.ok(flat.some((l) => l.includes('AFTER_NEWLINE')), 'the record after it is present');
  } finally { fx.close(); }
});

test('the chunk cache evicts oldest-first once total cached SOURCE bytes exceed CACHE_BYTES_LIMIT', () => {
  const { CACHE_BYTES_LIMIT, _cache, _cacheSet } = ClaudeFileWindowInternal;
  _cache.clear();
  const half = Math.floor(CACHE_BYTES_LIMIT / 2) + 4096;
  const entry = (o) => ({ o, e: o + half, rows: [], rowTurns: new Int32Array(0), bytes: half, compact: null });
  _cacheSet('a', entry(0));
  _cacheSet('b', entry(1));
  assert.ok(!_cache.has('a'), 'the oldest big entry is evicted once the pair exceeds CACHE_BYTES_LIMIT');
  assert.ok(_cache.has('b'));
  _cacheSet('c', entry(2));
  assert.ok(!_cache.has('b'), 'eviction keeps going oldest-first as more big entries arrive');
  assert.ok(_cache.has('c'), 'the entry just inserted is never evicted');
  _cache.clear();
});

test('a subagent transcript file is never selected as the main source', () => {
  const fx = claudeFileFixture(claudeTurnRecords(3), { subagent: true });
  try {
    const res = readClaudeFile(fx);
    assert.deepEqual(res.rows, []);
    assert.equal(res.reachedStart, true);
    assert.deepEqual(res.anchors, { compactBoundary: null });
  } finally { fx.close(); }
});

test('a .bak transcript file is never selected as the main source', () => {
  const fx = claudeFileFixture(claudeTurnRecords(3), { bak: true });
  try {
    const res = readClaudeFile(fx);
    assert.deepEqual(res.rows, []);
  } finally { fx.close(); }
});

test('the claude dispatch never queries transcript_events -- the fixture db has no such table', () => {
  const fx = claudeFileFixture(claudeTurnRecords(5));
  try {
    const tables = fx.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    assert.ok(!tables.includes('transcript_events'), 'fixture never created transcript_events at all');
    assert.doesNotThrow(() => readClaudeFile(fx));
  } finally { fx.close(); }
});

// A real Claude session registers one transcript_files row per subagent
// transcript plus a `.jsonl.bak` -- 38 subagent rows + 1 `.bak` + 1 main is the shape that used
// to throw CTM_HISTORY_TOO_MANY_SOURCES on every real install with subagent use. Each file gets
// its own distinct marker line so a wrong pick is provable, not just "didn't throw".
function manySourcesClaudeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-window-claude-many-'));
  const db = new Database(':memory:');
  claudeFilesOnlySchema(db);
  const insert = db.prepare(`INSERT INTO transcript_files
    (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,status)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const register = (file, mtimeMs) => {
    const stat = fs.statSync(file);
    insert.run(file, 'agent-1', 'session-1', 'claude', String(stat.dev), String(stat.ino),
      stat.size, mtimeMs, stat.size, 'ok');
  };
  const mainFile = path.join(dir, 'session.jsonl');
  fs.writeFileSync(mainFile, claudeTurnRecords(1).map((r) => JSON.stringify({
    ...r, message: { ...r.message, content: [{ type: 'text', text: 'MAIN_MARKER' }] },
  })).map((l) => `${l}\n`).join(''));
  register(mainFile, 2000);
  const bakFile = path.join(dir, 'session.jsonl.bak');
  fs.writeFileSync(bakFile, `${JSON.stringify({ type: 'user', uuid: 'bak0', message: { role: 'user', content: [{ type: 'text', text: 'BAK_MARKER' }] } })}\n`);
  register(bakFile, 3000); // newer mtime than main -- must still lose to the main file on NOT LIKE '%.bak'
  fs.mkdirSync(path.join(dir, 'subagents'), { recursive: true });
  for (let i = 0; i < 38; i += 1) {
    const subFile = path.join(dir, 'subagents', `agent-${i}.jsonl`);
    fs.writeFileSync(subFile, `${JSON.stringify({ type: 'user', uuid: `sub${i}`, message: { role: 'user', content: [{ type: 'text', text: 'SUBAGENT_MARKER' }] } })}\n`);
    register(subFile, 4000 + i); // newer than main too -- must still lose to the main file on NOT LIKE '%/subagents/%'
  }
  return { db, dir, mainFile,
    close() { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('the Claude lane renders the one main transcript out of 40 registered sources', () => {
  const fx = manySourcesClaudeFixture();
  try {
    const res = getTranscriptHistoryWindow(fx.db, {
      sessionId: 'session-1', provider: 'claude', cursorSecret: SECRET, cols: 80, maxRows: 50,
    });
    assert.equal(res.ok, true);
    assert.ok(res.rows.length > 0, 'rows are non-empty');
    const flat = res.rows.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
    assert.match(flat, /MAIN_MARKER/);
    // The SQL still selects ONE main row and never a .bak, but the lane itself now chains
    // that main file's own `<jsonl>.bak` in front of it (older half of the stream).
    assert.match(flat, /BAK_MARKER/);
    assert.ok(flat.indexOf('BAK_MARKER') < flat.indexOf('MAIN_MARKER'), 'the bak is the older half');
    assert.doesNotMatch(flat, /SUBAGENT_MARKER/);
  } finally { fx.close(); }
});

test('the table lane (Codex) still refuses CTM_HISTORY_TOO_MANY_SOURCES past MAX_SOURCES, now visible in error', () => {
  const fx = fixture(2);
  try {
    for (let index = 1; index < 40; index += 1) {
      const alias = path.join(fx.dir, `source-${index}.jsonl`);
      fs.linkSync(fx.file, alias);
      fx.db.prepare(`INSERT INTO transcript_files
        (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,offset,parser_version,cursor_guard,status,last_error)
        SELECT ?,agent_session_id,ctm_session_id,provider,dev,ino,size,offset,parser_version,cursor_guard,status,last_error
        FROM transcript_files WHERE jsonl_path=?`).run(alias, fx.file);
    }
    let thrown = null;
    try { read(fx, { maxRows: 1, maxBytes: 65536 }); } catch (error) { thrown = error; }
    assert.ok(thrown, 'the table lane still throws past MAX_SOURCES');
    assert.equal(thrown.code, 'CTM_HISTORY_TOO_MANY_SOURCES');
  } finally { fx.close(); }
});

// selectMainClaudeTranscript's SQL predicate (lib/transcript-history-window.js)
// and lib/claude-transcript-file-window.js's isMainTranscriptPath must agree on what "main"
// means -- a divergence here would mean the Claude lane renders a different file than the one
// The other call sites classify as main. Runs the REAL SQL (via selectMainClaudeTranscript
// itself, not a copy of its WHERE clause) against a single-row fixture db per case, so a
// "main" path must come back as THAT row and a non-main path must come back null -- exactly
// what isMainTranscriptPath says about the same path.
test('the SQL one-source predicate and isMainTranscriptPath agree on a fixture of paths', () => {
  const cases = [
    { path: '/data/claude/session-1/session.jsonl', main: true },
    { path: '/data/claude/session-1/session.jsonl.bak', main: false },
    { path: '/data/claude/session-1/subagents/agent-0.jsonl', main: false },
    { path: '/data/claude/session-1/subagents/agent-0.jsonl.bak', main: false },
    { path: 'C:\\Users\\ctm\\claude\\session-1\\session.jsonl', main: true },
  ];
  for (const { path: p, main } of cases) {
    const db = new Database(':memory:');
    claudeFilesOnlySchema(db);
    try {
      db.prepare(`INSERT INTO transcript_files
        (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,status)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(p, 'agent-1', 'session-1', 'claude', '1', '1', 0, 1000, 0, 'ok');
      const sqlRow = selectMainClaudeTranscript(db, 'session-1');
      const sqlSaysMain = !!sqlRow && sqlRow.jsonl_path === p;
      assert.equal(sqlSaysMain, main, `selectMainClaudeTranscript disagreement for ${p}`);
      assert.equal(isMainTranscriptPath(p), main, `isMainTranscriptPath disagreement for ${p}`);
      assert.equal(sqlSaysMain, isMainTranscriptPath(p), `SQL and isMainTranscriptPath disagree for ${p}`);
    } finally { db.close(); }
  }
});


// The Codex raw lane fills a
// page to maxRows across blocks, renders each display unit with the TUI-parity renderer, and tags
// every row with its turn.
const { renderCodexHistoryAnsi } = require('../lib/codex-history-terminal-renderer');
const { classifyCodexEntry } = require('../lib/raw-history-block');

const ANSI_SGR = /\u001b\[[0-9;]*m/g;
const plain = (text) => String(text).replace(ANSI_SGR, '');

function writeCodexRollout(fx, entries) {
  fs.writeFileSync(fx.file, entries.map((row) => JSON.stringify(row) + '\n').join(''));
  const stat = fs.statSync(fx.file);
  fx.db.prepare('UPDATE transcript_files SET size=?,offset=?,dev=?,ino=?,cursor_guard=? WHERE jsonl_path=?')
    .run(stat.size, stat.size, String(stat.dev), String(stat.ino), cursorTailGuard(fx.file, stat.size), fx.file);
}
const ts = (i) => new Date(Date.UTC(2026, 8, 28, 0, 0, 0) + i * 1000).toISOString();
const userEntry = (i, text) => ({ timestamp: ts(i), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
const assistantEntry = (i, text) => ({ timestamp: ts(i), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
const callEntry = (i, id, command) => ({ timestamp: ts(i), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command }), call_id: id } });
const outputEntry = (i, id, output) => ({ timestamp: ts(i), type: 'response_item', payload: { type: 'function_call_output', call_id: id, output } });

test('Codex fill + parity: a 5,000-entry rollout fills every non-final page to maxRows or maxBytes and chains to reachedStart', () => {
  const fx = fixture(0);
  try {
    const entries = [];
    for (let i = 0; i < 5000; i += 1) {
      const kind = i % 10;
      if (i % 50 === 0) entries.push({ timestamp: ts(i), type: 'session_meta', payload: { id: `s-${i}`, cwd: '/tmp' } });
      else if (kind === 1) entries.push({ timestamp: ts(i), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: i } } } });
      else if (kind === 2) entries.push(userEntry(i, `prompt ${i} ${'q'.repeat(40)}`));
      else if (kind === 3) entries.push(assistantEntry(i, `answer ${i} ${'a'.repeat(200)}`));
      else if (kind === 4) entries.push(callEntry(i, `c${i}`, ['bash', '-lc', `echo ${i}`]));
      else if (kind === 5) entries.push(outputEntry(i, `c${i - 1}`, `${'line of output\n'.repeat(300 + (i % 1200))}`.slice(0, 3000 + (i % 17) * 1000)));
      else if (kind === 6) entries.push({ timestamp: ts(i), type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: `thinking ${i}` }], encrypted_content: 'zz' } });
      else if (kind === 7) entries.push({ timestamp: ts(i), type: 'response_item', payload: { type: 'reasoning', summary: [], encrypted_content: 'zz' } });
      else entries.push(assistantEntry(i, `note ${i}`));
    }
    writeCodexRollout(fx, entries);
    const maxRows = 500; const maxBytes = 262144;
    let cursor = ''; const pages = []; const keys = new Set(); let guard = 0;
    for (;;) {
      const page = read(fx, { direction: 'older', cursor, maxRows, maxBytes, cols: 120 });
      assert.equal(page.state, 'ready');
      pages.push(page);
      for (const item of page.items) {
        const key = `${item.id}@${item.fragmentStart}`;
        assert.ok(!keys.has(key), `duplicate row at a block seam: ${key}`);
        keys.add(key);
      }
      if (!page.olderCursor) { assert.equal(page.reachedStart, true); break; }
      assert.ok(page.rows.length >= maxRows || page.meta.actualBytesRead >= maxBytes,
        `non-final page ${pages.length} has ${page.rows.length} rows after ${page.meta.actualBytesRead} bytes read`);
      cursor = page.olderCursor; guard += 1;
      assert.ok(guard < 400, 'cursor chain must terminate');
    }
    assert.ok(pages.length > 3, 'the synthetic rollout spans several pages');
    assert.ok(pages.slice(0, -1).every((page) => page.rows.length > 7), 'pages are not one-block slivers');
  } finally { fx.close(); }
});

test('Codex fill + parity: a function_call/function_call_output pair renders the renderCodexHistoryAnsi rows, never [Tool: ...] / [Tool result] text', () => {
  const fx = fixture(0);
  try {
    const entries = [
      callEntry(1, 'c1', ['bash', '-lc', 'ls -la /tmp']),
      outputEntry(2, 'c1', 'total 0\ndrwxr-xr-x  2 root  wheel  64 Sep 28 00:00 .\n'),
      { timestamp: ts(3), type: 'response_item', payload: { type: 'function_call', name: 'send_message', arguments: JSON.stringify({ to: 'alice', body: 'hello' }), call_id: 'c2' } },
      outputEntry(4, 'c2', '{"ok":true,"id":"m-1"}'),
    ];
    writeCodexRollout(fx, entries);
    const messages = entries.flatMap((entry) => classifyCodexEntry(entry).messages);
    assert.equal(messages.length, 4);
    const golden = renderCodexHistoryAnsi(messages, { cols: 120 }).ansi.split('\r\n');
    while (golden.length && golden.at(-1) === '') golden.pop();
    const page = read(fx, { maxRows: 500, maxBytes: 65536, cols: 120 });
    assert.equal(page.state, 'ready');
    assert.deepEqual(page.rows, golden);
    for (const row of page.rows) assert.doesNotMatch(plain(row), /^\[Tool( result)?[:\]]/);
    assert.ok(page.items.every((item) => item.provenance.provider === 'codex'));
  } finally { fx.close(); }
});

test('Codex fill + parity: turnStart is true exactly on the first row of each user message and turn ordinals never go backwards', () => {
  const fx = fixture(0);
  try {
    const entries = [assistantEntry(0, 'preamble before any prompt')];
    for (let n = 0; n < 6; n += 1) {
      entries.push(userEntry(10 + n * 10, `USER-MARK-${n} ${'w'.repeat(n === 2 ? 200 : 5)}`));
      entries.push(assistantEntry(11 + n * 10, `reply ${n}`));
      entries.push(callEntry(12 + n * 10, `k${n}`, ['bash', '-lc', `echo ${n}`]));
      entries.push(outputEntry(13 + n * 10, `k${n}`, `out ${n}`));
    }
    writeCodexRollout(fx, entries);
    const page = read(fx, { maxRows: 500, maxBytes: 65536, cols: 40 });
    assert.equal(page.state, 'ready');
    const starts = page.items.filter((item) => item.turnStart);
    assert.equal(starts.length, 6);
    assert.deepEqual(starts.map((item) => /USER-MARK-(\d)/.exec(plain(item.content))?.[1]), ['0', '1', '2', '3', '4', '5']);
    const longUserRows = page.items.filter((item) => /^w+$/.test(plain(item.content).trim()) || /USER-MARK-2/.test(plain(item.content)));
    assert.ok(longUserRows.length > 1 && longUserRows.filter((item) => item.turnStart).length === 1, 'a wrapped user message is one turn start');
    let prev = -1;
    for (const item of page.items) {
      assert.ok(Number.isInteger(item.turn) && item.turn >= prev, 'turn ordinals are monotonic');
      if (item.turnStart) assert.equal(item.turn, prev + 1, 'a turn start increments the ordinal by exactly one');
      prev = item.turn;
    }
    assert.equal(page.items[0].turn, 0);
    assert.equal(page.items[0].turnStart, false, 'rows before the first user message are turn 0, not a turn start');
  } finally { fx.close(); }
});

test('the request\'s tzOffsetMinutes reaches the raw Codex window (the separator clock), and the rollout\'s cwd shortens the file path', () => {
  const fx = fixture(0);
  try {
    const item = (value) => ({ timestamp: ts(1), type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item: value } });
    writeCodexRollout(fx, [
      { timestamp: ts(0), type: 'session_meta', payload: { history_mode: 'paginated', cwd: '/work/proj' } },
      item({ type: 'FileChange', id: 'f', status: 'completed', changes: { '/work/proj/a.txt': { type: 'add', content: 'x\n' } } }),
      { timestamp: ts(2), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't', completed_at: Date.UTC(2024, 0, 15, 7, 38) / 1000, duration_ms: 90_000 } },
    ]);
    const rows = (tz) => read(fx, { maxRows: 100, maxBytes: 65536, cols: 80, ...(tz === undefined ? {} : { tzOffsetMinutes: tz }) }).rows.map(plain).filter(Boolean);
    assert.deepEqual(rows(-420), ['• Added a.txt (+1 -0)', '    1 +x', '    + Show details', '  Worked for 1m 30s • 12:38 AM']);
    assert.equal(rows(330).at(-1), '  Worked for 1m 30s • 1:08 PM');
    assert.equal(rows().at(-1), '  Worked for 1m 30s • 7:38 AM', 'no offset: UTC');
  } finally { fx.close(); }
});

test('the table lane answers the prompt-mark defaults (no marks, no lead, unknown), including every non-ready answer', () => {
  const fx = fixture(3);
  try {
    const page = read(fx);
    assert.equal(page.ok, true);
    assert.equal(page.state, 'ready');
    assert.ok(page.rows.length > 0);
    assert.deepEqual(page.prompts, []);
    assert.equal(page.leadPrompt, null);
    assert.equal(page.leadPromptState, 'unknown');
    // Existing fields are unchanged: the page minus the three new keys is the pre-existing shape.
    const { prompts, leadPrompt, leadPromptState, ...rest } = page;
    assert.deepEqual(Object.keys(rest).sort(), ['anchor', 'anchors', 'coverage', 'items', 'meta', 'newerCursor', 'ok', 'olderCursor', 'reachedSnapshotTail', 'reachedStart', 'rows', 'snapshot', 'source', 'state', 'version']);
    const expired = read(fx, { cursor: `${page.olderCursor}x` });
    assert.equal(expired.state, 'cursor-expired');
    assert.deepEqual([expired.prompts, expired.leadPrompt, expired.leadPromptState], [[], null, 'unknown']);
  } finally { fx.close(); }
});
