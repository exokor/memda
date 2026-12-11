'use strict';

// Two guarantees are locked in here:
//   1. Row counts are opt-in — the search/context callers, which only need the `ok` gate, must
//      not pay for any counting. COUNT(*) over an FTS5 virtual table decodes the whole inverted
//      index, so counting every session table on each poll is prohibitively expensive.
//   2. When counts ARE requested, the fts5 table is never scanned; the count comes from a cheap
//      source with the same cardinality, resolved from the fts5 declaration (content table for an
//      external-content index, `%_docsize` for a contentless one).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const {
  getCtmDbHealth,
  inspectSessionTables,
  rowCountSourceTable,
  searchCtmSessions,
} = require('../memory/ctm-session-context');

const USER_ROWS = 3;
const ASSISTANT_ROWS = 2;

// CTM_SESSION_TABLES (memory/ctm-session-context.js) is now exclusively the v2 conversation
// store (packages/ctm/lib/conversation-store-v2.js) — conversation_text_items_v2 /
// conversation_item_placement_v2 / conversation_text_fts_v2. CTM's own session storage moved
// there the same way Memda's brain moved to memory/conversation-projection-v2.js. The
// legacy session_message_rows(+_fts) table this fixture used to mirror is no longer what
// inspectSessionTables()/getCtmDbHealth() count at all. Use the real
// ensureConversationStoreV2() schema (not a hand-copied guess) and its external-content fts5
// index over conversation_text_items_v2, which is what makes conversation_text_fts_v2's cheap
// count source conversation_text_items_v2 itself.
const { ensureConversationStoreV2 } = require('@memda/ctm/lib/conversation-store-v2');
const { contentHash } = require('@memda/shared/conversation-admission');

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ctm-counts-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  ensureConversationStoreV2(db);
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '');
    CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT);
    CREATE TABLE transcript_files (id INTEGER PRIMARY KEY, jsonl_path TEXT);
  `);

  db.prepare("INSERT INTO ctm_sessions (id, title) VALUES ('ctm-1', 'oauth')").run();
  const ins = db.prepare(`
    INSERT INTO conversation_text_items_v2
      (stable_key, session_id, turn_id, kind, text, content_hash, provider, created_at_ms)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  let i = 0;
  const seed = (kind, text) => {
    const stableKey = `item-${i}`;
    ins.run(
      stableKey, 'ctm-1', `turn-${i}`, kind, text,
      Buffer.from(contentHash(kind, text), 'hex'), 'claude', 1_000 + i,
    );
    i += 1;
  };
  for (let n = 0; n < USER_ROWS; n++) seed('user_prompt', `question ${n} about oauth`);
  for (let n = 0; n < ASSISTANT_ROWS; n++) seed('assistant_final', `answer ${n} about oauth`);

  return { db, dbPath, dir };
}

// Record every SQL string the module prepares, so we can assert what it did and did NOT scan.
function spyPrepare(db) {
  const seen = [];
  const original = db.prepare.bind(db);
  db.prepare = (sql) => {
    seen.push(String(sql));
    return original(sql);
  };
  return seen;
}

const countsOf = (sql) => sql.filter((s) => /COUNT\(\*\)/i.test(s));

test('inspectSessionTables does not count rows by default', (t) => {
  const { db, dir } = makeDb();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const sql = spyPrepare(db);
  const status = inspectSessionTables(db);

  assert.equal(status.ok, true);
  assert.deepEqual(status.table_counts, {}, 'counts must be opt-in');
  assert.deepEqual(countsOf(sql), [], 'default path must issue zero COUNT(*) queries');
});

test('withCounts returns exact counts and never scans the FTS virtual table', (t) => {
  const { db, dir } = makeDb();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const sql = spyPrepare(db);
  const status = inspectSessionTables(db, { withCounts: true });
  const total = USER_ROWS + ASSISTANT_ROWS;

  assert.equal(status.table_counts.conversation_text_items_v2, total);
  assert.equal(status.table_counts.conversation_text_fts_v2, total, 'FTS count must still be exact');

  assert.ok(
    !countsOf(sql).some((s) => /conversation_text_fts_v2/i.test(s)),
    'must never COUNT(*) the FTS virtual table — that decodes the whole inverted index',
  );
});

// The cheap source is read out of the fts5 declaration rather than hard-coded to one table name,
// so adding another FTS index later cannot silently reintroduce the full-index scan.
test('the cheap count source is derived from the fts5 declaration, not a hard-coded name', (t) => {
  const { db, dir } = makeDb();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  // external-content fts5 -> counted via its content table; contentless fts5 -> via _docsize.
  db.exec(`
    CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
    CREATE VIRTUAL TABLE notes_fts USING fts5(body, content='notes', content_rowid='id');
    CREATE VIRTUAL TABLE loose_fts USING fts5(body);
  `);
  db.prepare("INSERT INTO notes (body) VALUES ('alpha')").run();
  db.prepare("INSERT INTO loose_fts(body) VALUES ('beta')").run();

  const sql = spyPrepare(db);
  assert.equal(rowCountSourceTable(db, 'notes_fts'), 'notes');
  assert.equal(rowCountSourceTable(db, 'loose_fts'), 'loose_fts_docsize');
  assert.equal(rowCountSourceTable(db, 'session_message_rows'), 'session_message_rows',
    'a plain table is counted directly');
  assert.deepEqual(countsOf(sql), [], 'resolving the source never counts anything');
});

test('getCtmDbHealth still reports counts; searchCtmSessions counts nothing', (t) => {
  const { db, dir } = makeDb();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const health = getCtmDbHealth({ db });
  assert.equal(health.ok, true);
  assert.equal(health.table_counts.conversation_text_items_v2, USER_ROWS + ASSISTANT_ROWS);

  const sql = spyPrepare(db);
  const found = searchCtmSessions({ query: 'oauth', db });
  assert.equal(found.ok, true);
  assert.deepEqual(countsOf(sql), [], 'search must not count table rows — it only needs the ok gate');
});
