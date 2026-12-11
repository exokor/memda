'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');

// ── db.js primitive: flushSessionMetadataUpdates ─────────────────────────
// Coalesced agent_sessions file-metadata writer used by the session-metadata-sync job. Replaces
// the per-row UPDATE loop that ran on the main handle and fought the db-owner worker for the
// SQLite write-lock. These tests pin the contract: one transaction applies every entry, only the
// named rows change, malformed input is skipped, and updated_at is refreshed.

function withDb(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-meta-batch-'));
  try {
    tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: dbModule });
    // agent_sessions is CORE — route the seed/read helpers through dbFor() so they land on
    // the same flip-aware handle flushSessionMetadataUpdates() itself writes through.
    fn(dbModule.dbFor('agent_sessions'));
  } finally {
    try { dbModule.closeDb(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function seed(db, id, { jsonl = '/old/' + id + '.jsonl', size = 0, mtime = '2000-01-01T00:00:00.000Z' } = {}) {
  db.prepare(
    "INSERT INTO agent_sessions (agent_session_id, jsonl_path, file_size, modified_at, updated_at) VALUES (?, ?, ?, ?, '2000-01-01 00:00:00')"
  ).run(id, jsonl, size, mtime);
}

function read(db, id) {
  return db.prepare('SELECT jsonl_path, file_size, modified_at, updated_at FROM agent_sessions WHERE agent_session_id = ?').get(id);
}

test('flushSessionMetadataUpdates applies a batch and updates only the named rows', () => {
  withDb((db) => {
    seed(db, 'a');
    seed(db, 'b');
    seed(db, 'c'); // not in the batch — must stay untouched
    const res = dbModule.flushSessionMetadataUpdates([
      { agentSessionId: 'a', jsonlPath: '/new/a.jsonl', fileSize: 1234, modifiedAt: '2026-06-20T10:00:00.000Z' },
      { agentSessionId: 'b', jsonlPath: '/new/b.jsonl', fileSize: 5678, modifiedAt: '2026-06-20T11:00:00.000Z' },
    ]);
    assert.strictEqual(res.updated, 2);

    const a = read(db, 'a');
    assert.strictEqual(a.jsonl_path, '/new/a.jsonl');
    assert.strictEqual(a.file_size, 1234);
    assert.strictEqual(a.modified_at, '2026-06-20T10:00:00.000Z');
    assert.notStrictEqual(a.updated_at, '2000-01-01 00:00:00'); // refreshed to datetime('now')

    const b = read(db, 'b');
    assert.strictEqual(b.file_size, 5678);

    const c = read(db, 'c'); // untouched
    assert.strictEqual(c.jsonl_path, '/old/c.jsonl');
    assert.strictEqual(c.file_size, 0);
    assert.strictEqual(c.updated_at, '2000-01-01 00:00:00');
  });
});

test('flushSessionMetadataUpdates tolerates empty / malformed input', () => {
  withDb((db) => {
    seed(db, 'a');
    assert.deepStrictEqual(dbModule.flushSessionMetadataUpdates([]), { updated: 0 });
    assert.deepStrictEqual(dbModule.flushSessionMetadataUpdates(null), { updated: 0 });
    // entries with no agentSessionId are skipped; a non-finite size coerces to 0
    const res = dbModule.flushSessionMetadataUpdates([
      { jsonlPath: '/x' },                 // no id → skip
      { agentSessionId: '  ' },            // blank id → skip
      { agentSessionId: 'a', jsonlPath: '/new/a.jsonl', fileSize: 'oops', modifiedAt: '2026-06-20T10:00:00.000Z' },
    ]);
    assert.strictEqual(res.updated, 1);
    assert.strictEqual(read(db, 'a').file_size, 0); // 'oops' → 0
    assert.strictEqual(read(db, 'a').jsonl_path, '/new/a.jsonl');
  });
});

test('flushSessionMetadataUpdates is a no-op for ids that do not exist (no throw, no insert)', () => {
  withDb((db) => {
    seed(db, 'a');
    const res = dbModule.flushSessionMetadataUpdates([
      { agentSessionId: 'ghost', jsonlPath: '/g', fileSize: 9, modifiedAt: '2026-06-20T10:00:00.000Z' },
    ]);
    // The UPDATE matches no row; the call reports the count it attempted and inserts nothing.
    assert.strictEqual(res.updated, 1);
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM agent_sessions").get().c, 1);
    assert.strictEqual(read(db, 'ghost'), undefined);
  });
});

// Regression: an entry with no jsonlPath must not ERASE the stored path.
//
// The writer bound `String(e.jsonlPath || '')` directly, so a single entry that
// carried no path blanked the pointer to a live transcript. Conversation ingest
// resolves its source through this column, so a cleared path freezes ingest at the
// cleared byte.
//
// Every other writer of this column already guards it
// (`COALESCE(NULLIF(excluded.jsonl_path, ''), agent_sessions.jsonl_path)` in the
// agent_sessions upsert and the codex canonical merge). This was the only site
// that did not.
test('flushSessionMetadataUpdates never erases a stored jsonl_path', () => {
  withDb((db) => {
    seed(db, 'a', { jsonl: '/live/a.jsonl', size: 100 });

    // size/mtime still advance — only the path is preserved.
    const res = dbModule.flushSessionMetadataUpdates([
      { agentSessionId: 'a', fileSize: 4242, modifiedAt: '2026-08-16T22:05:02.000Z' },
    ]);
    assert.strictEqual(res.updated, 1);

    const a = read(db, 'a');
    assert.strictEqual(a.jsonl_path, '/live/a.jsonl',
      'a missing path means "no path in this entry", never "erase the one on file"');
    assert.strictEqual(a.file_size, 4242);
    assert.strictEqual(a.modified_at, '2026-08-16T22:05:02.000Z');
  });
});

test('flushSessionMetadataUpdates treats an explicit empty jsonlPath the same as a missing one', () => {
  withDb((db) => {
    seed(db, 'a', { jsonl: '/live/a.jsonl' });
    dbModule.flushSessionMetadataUpdates([
      { agentSessionId: 'a', jsonlPath: '', fileSize: 7, modifiedAt: '2026-08-16T22:05:02.000Z' },
    ]);
    assert.strictEqual(read(db, 'a').jsonl_path, '/live/a.jsonl');
  });
});

test('flushSessionMetadataUpdates still writes a path onto a row that has none', () => {
  withDb((db) => {
    // The guard must not strand an already-blank row: a real path still lands.
    seed(db, 'a', { jsonl: '' });
    dbModule.flushSessionMetadataUpdates([
      { agentSessionId: 'a', jsonlPath: '/recovered/a.jsonl', fileSize: 3, modifiedAt: '2026-08-16T22:06:00.000Z' },
    ]);
    assert.strictEqual(read(db, 'a').jsonl_path, '/recovered/a.jsonl');
  });
});
