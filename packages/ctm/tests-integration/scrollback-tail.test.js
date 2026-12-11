'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let db;
let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-scrollback-tail-'));
  process.env.CTM_DATA_DIR = tmpDir;
  delete require.cache[require.resolve('../db.js')];
  db = require('../db.js');
  db.initDb();
  // scrollback_log is DROPPED in the v10 migration (scrollback is now per-session
  // snapshot files), so append/loadScrollbackTail short-circuit to a safe no-op when
  // the table is absent. These tests exercise the retained ordering + byte-budget
  // algorithm, so recreate the table the functions operate on (same shape db.js used).
  db.getDb().exec(`
    CREATE TABLE IF NOT EXISTS scrollback_log (
      ctm_session_id TEXT NOT NULL,
      chunk_seq INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (ctm_session_id, chunk_seq)
    )
  `);
});

afterEach(() => {
  try { db.closeDb && db.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  delete process.env.CTM_DATA_DIR;
});

test('loadScrollbackTail returns the newest chunks in original order', () => {
  const sessionId = 'tail-session';
  db.appendScrollbackBatch(sessionId, Array.from({ length: 10 }, (_, seq) => ({
    seq,
    data: `chunk-${seq}\n`,
  })));

  const rows = db.loadScrollbackTail(sessionId, { maxChunks: 3 });

  assert.deepStrictEqual(rows.map(row => row.chunk_seq), [7, 8, 9]);
  assert.strictEqual(rows.map(row => row.data).join(''), 'chunk-7\nchunk-8\nchunk-9\n');
});

test('loadScrollbackTail applies a byte budget from the newest chunks backward', () => {
  const sessionId = 'tail-session-bytes';
  db.appendScrollbackBatch(sessionId, [
    { seq: 0, data: 'old-old\n' },
    { seq: 1, data: 'middle\n' },
    { seq: 2, data: 'newest\n' },
  ]);

  const rows = db.loadScrollbackTail(sessionId, { maxChunks: 10, maxBytes: 14 });

  assert.deepStrictEqual(rows.map(row => row.chunk_seq), [1, 2]);
  assert.strictEqual(rows.map(row => row.data).join(''), 'middle\nnewest\n');
});
