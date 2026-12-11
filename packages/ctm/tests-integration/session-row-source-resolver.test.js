'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { resolveCanonicalRowSources } = require('../lib/session-row-source-resolver');
const { buildStandupTimelineSummary } = require('../lib/session-timeline-summary');
const { commitConversationBatchV2, ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-source-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  try {
    db.exec(`
      CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, provider TEXT DEFAULT '', project_path TEXT DEFAULT '', cwd TEXT DEFAULT '', title TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '');
      CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, modified_at TEXT DEFAULT '', updated_at TEXT DEFAULT '', created_at TEXT DEFAULT '');
    `);
    fn(db);
  } finally {
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Conversation-view: v23 dropped session_message_rows and db.js refuses its
// DDL, so rowStats (lib/session-row-source-resolver.js) only ever reads
// conversation_text_items_v2/conversation_item_placement_v2 now -- these two tests used to seed
// the legacy table directly; converted to the same v2 fixture shape the "v23 resolves..." test
// below already uses, since the ranking behavior under test (canonical-session-wins-by-rowCount)
// is unchanged, only the row source is.
function insertV2Message(db, sessionId, stableKey, text, timestampIso) {
  ensureConversationStoreV2(db);
  db.prepare('INSERT OR IGNORE INTO conversation_text_items_v2(stable_key,session_id,turn_id,kind,provenance,text,content_hash,provider,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(stableKey, sessionId, stableKey, 'assistant_final', '', text, Buffer.from(stableKey), 'codex', Date.parse(timestampIso));
  db.prepare('INSERT OR IGNORE INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible) VALUES (?,?,?,1)')
    .run(sessionId, stableKey, stableKey);
}

test('agent-id requests rank the canonical CTM row source first', () => withDb((db) => {
  db.prepare('INSERT INTO ctm_sessions (id, provider) VALUES (?, ?)').run('ctm-1', 'codex');
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, modified_at) VALUES (?, ?, ?)')
    .run('agent-1', 'ctm-1', '2026-07-05T10:00:00.000Z');
  insertV2Message(db, 'agent-1', 'orphan-0', 'old orphan answer', '2026-07-05T09:00:00.000Z');
  insertV2Message(db, 'ctm-1', 'canonical-0', 'canonical final answer', '2026-07-05T11:00:00.000Z');

  const resolved = resolveCanonicalRowSources(db, 'agent-1');
  assert.equal(resolved.requestedId, 'agent-1');
  assert.equal(resolved.canonicalSessionId, 'ctm-1');
  assert.equal(resolved.sources[0].id, 'ctm-1');
  assert.equal(resolved.sources[0].isCanonical, true);
  assert.equal(resolved.sources[0].rank, 1);
  assert.equal(resolved.sources[0].rowCount, 1);
  assert.equal(resolved.sources[0].rowMaxTimestamp, '2026-07-05T11:00:00.000Z');
}));

test('unlinked ids still return a debuggable requested source candidate', () => withDb((db) => {
  insertV2Message(db, 'orphan-agent', 'orphan-only-0', 'orphan only', '2026-07-05T11:00:00.000Z');
  const resolved = resolveCanonicalRowSources(db, 'orphan-agent');
  assert.equal(resolved.canonicalSessionId, 'orphan-agent');
  assert.deepEqual(resolved.sources.map((source) => source.id), ['orphan-agent']);
  assert.equal(resolved.sources[0].rowCount, 1);
}));

test('v23 resolves row counts and recency from visible v2 placements', () => withDb((db) => {
  db.exec(`
    CREATE TABLE conversation_text_items_v2 (
      item_id INTEGER PRIMARY KEY AUTOINCREMENT,
      stable_key TEXT UNIQUE,
      session_id TEXT,
      created_at_ms INTEGER
    );
    CREATE TABLE conversation_item_placement_v2 (
      session_id TEXT,
      stable_key TEXT,
      position_key TEXT,
      visible INTEGER,
      PRIMARY KEY(session_id,stable_key)
    );
  `);
  db.prepare('INSERT INTO ctm_sessions (id,provider) VALUES (?,?)').run('ctm-v2', 'codex');
  db.prepare('INSERT INTO conversation_text_items_v2(stable_key,session_id,created_at_ms) VALUES (?,?,?)')
    .run('v2-1', 'ctm-v2', Date.parse('2026-09-13T10:00:00.000Z'));
  db.prepare('INSERT INTO conversation_text_items_v2(stable_key,session_id,created_at_ms) VALUES (?,?,?)')
    .run('v2-hidden', 'ctm-v2', Date.parse('2026-09-13T11:00:00.000Z'));
  db.prepare('INSERT INTO conversation_item_placement_v2 VALUES (?,?,?,?)')
    .run('ctm-v2', 'v2-1', '0001', 1);
  db.prepare('INSERT INTO conversation_item_placement_v2 VALUES (?,?,?,?)')
    .run('ctm-v2', 'v2-hidden', '0002', 0);

  const resolved = resolveCanonicalRowSources(db, 'ctm-v2');
  assert.equal(resolved.sources[0].rowCount, 1);
  assert.equal(resolved.sources[0].rowMaxTimestamp, '2026-09-13T10:00:00.000Z');
}));


test('standup timeline reads v2 messages and derives its visible turn count', () => withDb((db) => {
  ensureConversationStoreV2(db);
  db.prepare('INSERT INTO ctm_sessions (id,provider) VALUES (?,?)').run('ctm-summary-v2', 'codex');
  const messages = [
    { role: 'user', text: 'v2 summary prompt', timestamp: '2026-09-13T12:00:00Z', uuid: 'su1' },
    { role: 'assistant', text: 'v2 summary answer', timestamp: '2026-09-13T12:00:01Z', uuid: 'sa1' },
  ];
  commitConversationBatchV2(db, {
    // Admission needs a provenance on user rows; a fixture message is
    // authored by the test, so an unstamped user row is the human's prompt.
    items: messagesToDurableItems(messages.map((message) => ({
      ...message,
      provenance: message.provenance || (message.role === 'user' ? 'human' : ''),
    })), {
      provider: 'openai',
      canonicalSessionId: 'ctm-summary-v2',
      sourceId: 'openai:ctm-summary-v2',
    }),
    cursor: {
      sourceId: 'openai:ctm-summary-v2',
      provider: 'openai',
      sourceFingerprint: 'summary-v2',
      byteOffset: 2,
      sourceSize: 2,
      parserVersion: 1,
    },
  });

  const summary = buildStandupTimelineSummary(db, { sessionId: 'ctm-summary-v2' });
  assert.ok(summary);
  assert.equal(summary.turnCount, 2);
  assert.match(JSON.stringify(summary), /v2 summary prompt|v2 summary answer/);
}));
