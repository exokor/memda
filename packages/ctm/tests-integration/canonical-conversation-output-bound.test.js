'use strict';

// Read-pool-worker OOM fix: `getCanonicalConversation` (the getCanonicalConversationResponse op
// backing /api/conversations/:id) used to call getMessagesArray WITHOUT threading the op's
// declared byte bound (8MB DEFAULT_MAX_OUTPUT_BYTES). For a giant session that materialized ALL
// rows + JSON.stringify'd them unbounded, FATAL-ing the 192MB read-pool worker (whole-process
// abort) during the cold-boot restore-storm. This suite proves the fix: with maxOutputBytes
// threaded, an oversized read throws CTM_READ_POOL_OUTPUT_TOO_LARGE (so the worker caller falls
// back to the main thread) INSTEAD of building the whole thing and OOMing — exactly like the
// sibling getSessionMessagesArray op already does.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const smp = require('../lib/session-messages-page');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');

const BOUND = 8 * 1024 * 1024;              // DEFAULT_MAX_OUTPUT_BYTES the read-pool op declares
const ROW_BYTES = 300 * 1024;               // per row
const GIANT_ROWS = 48;                      // 48 * ~300KB ≈ 14MB serialized > 8MB bound
const GIANT = 'sess-canon-giant';
const SMALL = 'sess-canon-small';

let tmpDir = '';
let db = null;

// Conversation view: the legacy `session_message_rows` table this fixture
// used to seed is retired (v23 dropped it; db.js refuses its DDL) -- getMessagesArray (which
// getCanonicalConversation reads through) is v2-only now. v2 has no per-row inline-bytes cap
// (see tests-integration/session-messages-page-row-text-bound.test.js's retirement note), so
// the old CTM_TRANSCRIPT_MAX_INLINE_ROW_BYTES isolation trick this fixture needed is gone too
// -- a v2 row's text is never truncated on the way into this array, which is exactly what
// makes it possible for the TOTAL-output bound below to be the only thing standing between a
// giant session and an unbounded JSON.stringify.
function schema(d) {
  ensureConversationStoreV2(d);
  d.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, project_path TEXT, cwd TEXT, title TEXT, created_at TEXT);
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, project_path TEXT, title TEXT,
      first_message TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT,
      git_branch TEXT, user_msg_count INTEGER, file_size INTEGER, modified_at TEXT,
      updated_at TEXT, created_at TEXT, hostname TEXT, provider TEXT, model_provider TEXT,
      model TEXT, import_parser_version INTEGER, compact_bak_size INTEGER, tokens_total INTEGER,
      tokens_ctx INTEGER, tokens_window INTEGER, tokens_exact INTEGER, tokens_breakdown TEXT,
      tokens_updated_at TEXT
    );
  `);
}

function seedSession(d, sid, rowCount, rowText) {
  d.prepare('INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at) VALUES (?,?,?,?,?)')
    .run(sid, '/tmp/c', '/tmp/c', 'Canon', '2026-01-01T00:00:00Z');
  d.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, project_path,
    first_message, last_user_content, user_msg_count, modified_at, provider)
    VALUES (?,?,?,?,?,?,?,?)`).run(`agent-${sid}`, sid, '/tmp/c', 'hi', 'hi', 1, '2026-01-01T00:00:05Z', 'memda');
  const items = Array.from({ length: rowCount }, (_, i) => ({
    stableKey: `${sid}-row-${i}`,
    sessionId: sid,
    turnId: `turn-${i}`,
    kind: i % 2 ? 'assistant_final' : 'user_prompt',
    provenance: i % 2 ? '' : 'human',
    text: rowText,
    provider: 'memda',
    model: null,
    createdAtMs: 1_767_225_600_000 + i,
    positionKey: `pos-${String(i).padStart(8, '0')}`,
  }));
  commitConversationBatchV2(d, {
    items,
    cursor: {
      sourceId: `memda:${sid}`, provider: 'memda', sourceFingerprint: `fp-${sid}`,
      byteOffset: rowCount, sourceSize: rowCount, parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: sid,
    nowMs: 1_767_225_600_000 + rowCount,
  });
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-canon-bound-'));
  db = new Database(path.join(tmpDir, 'task-manager.db'));
  schema(db);
  seedSession(db, GIANT, GIANT_ROWS, 'Z'.repeat(ROW_BYTES));
  seedSession(db, SMALL, 3, 'a small message');
});

after(() => {
  try { db.close(); } catch {}
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

test('getCanonicalConversation with maxOutputBytes THROWS CTM_READ_POOL_OUTPUT_TOO_LARGE on an oversized session (was: worker OOM)', () => {
  // sanity: total genuinely exceeds the bound
  assert.ok(GIANT_ROWS * ROW_BYTES > BOUND, 'fixture must exceed the 8MB bound');
  assert.throws(
    () => smp.getCanonicalConversation(db, { sessionId: GIANT, maxOutputBytes: BOUND }),
    (err) => err && err.code === 'CTM_READ_POOL_OUTPUT_TOO_LARGE',
    'bounded read must throw the typed too-large error, not OOM',
  );
});

test('getCanonicalConversation WITHOUT maxOutputBytes returns the full conversation (backwards-compatible main-thread fallback path)', () => {
  const conversation = smp.getCanonicalConversation(db, { sessionId: GIANT });
  assert.ok(conversation, 'conversation returned');
  const messages = JSON.parse(conversation.messages);
  assert.equal(messages.length, GIANT_ROWS, 'unbounded call returns every row');
});

test('getCanonicalConversation with maxOutputBytes returns normally for a session under the bound', () => {
  const conversation = smp.getCanonicalConversation(db, { sessionId: SMALL, maxOutputBytes: BOUND });
  assert.ok(conversation, 'conversation returned');
  const messages = JSON.parse(conversation.messages);
  assert.equal(messages.length, 3);
});
