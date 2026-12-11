'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createReadPoolClient } = require('../lib/read-pool-client');

test('read pool hydrates overflow content by session and row index without a client path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overflow-read-pool-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const sourcePath = path.join(dir, 'session.jsonl');
  const text = `full-head-${'x'.repeat(384 * 1024)}-full-tail`;
  const timestamp = '2026-07-16T18:00:00.000Z';
  const line = `${JSON.stringify({
    type: 'assistant', timestamp,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  })}\n`;
  fs.writeFileSync(sourcePath, line);
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE session_message_rows (
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      message_uuid TEXT DEFAULT '',
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT,
      meta TEXT,
      source_path TEXT,
      byte_start INTEGER,
      byte_end INTEGER,
      content_overflow INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.prepare(`INSERT INTO session_message_rows
    (ctm_session_id, message_index, role, text, timestamp, meta,
     source_path, byte_start, byte_end, content_overflow)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(
    'ctm-session-a', 42, 'assistant', 'bounded preview', timestamp,
    JSON.stringify({ tcol: 1, metadata: { ctmOverflow: { originalBytes: Buffer.byteLength(text) } } }),
    sourcePath, 0, Buffer.byteLength(line),
  );
  db.close();

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 5000, closeTimeoutMs: 1000 });
  await pool.start();
  try {
    const result = await pool.request('getSessionMessageFullContent', {
      dbPath,
      sessionId: 'ctm-session-a',
      messageIndex: 42,
    });
    assert.equal(result.found, true);
    assert.equal(result.message.text, text);
    assert.equal(result.message.role, 'assistant');

    const missing = await pool.request('getSessionMessageFullContent', {
      dbPath,
      sessionId: 'ctm-session-a',
      messageIndex: 43,
      sourcePath: '/tmp/client-must-not-control-this.jsonl',
    });
    assert.deepEqual(missing, { found: false });
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
