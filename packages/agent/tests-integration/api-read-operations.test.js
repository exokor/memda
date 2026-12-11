'use strict';

// Knowledge evidence resolves both memory ids and
// `conversation-v2:<stable_key>` projection ids. In-memory SQLite, no brain.js.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { runApiReadOperation, fetchEvidenceMemories } = require('../lib/api-read-operations');
const { ensureConversationProjectionV2, commitConversationProjectionV2 } = require('../memory/conversation-projection-v2');

let db;

describe('knowledge evidence resolution', () => {
  before(() => {
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE knowledge (id TEXT PRIMARY KEY, category TEXT, subject TEXT, predicate TEXT, object TEXT,
        confidence REAL, status TEXT DEFAULT 'active', source_memory_ids TEXT, first_seen TEXT, last_confirmed TEXT);
      CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, source_id TEXT, source_channel TEXT,
        memory_type TEXT, subject TEXT, timestamp TEXT, importance REAL, content TEXT);
    `);
    ensureConversationProjectionV2(db);
    commitConversationProjectionV2(db, [{
      stableKey: 'evidence-key-1', sessionId: 'codex:evidence-session', turnId: 'turn-1', kind: 'assistant_final',
      provenance: '', text: 'The allocator regression came from a stale zebra-quartz cache.',
      provider: 'openai', model: null, createdAtMs: Date.parse('2026-04-29T10:00:00.000Z'), positionKey: '00000001',
    }]);
    db.prepare("INSERT INTO memories VALUES ('mem-1','slack','s1','chan','message','subj','2026-01-01T00:00:00Z',0.5,'plain memory text')").run();
    db.prepare("INSERT INTO knowledge(id,category,subject,predicate,object,confidence,source_memory_ids,first_seen,last_confirmed) VALUES (?,?,?,?,?,?,?,?,?)")
      .run('k1', 'technical', 'Owner', 'found', 'a stale cache', 0.8, JSON.stringify(['conversation-v2:evidence-key-1', 'mem-1', 'conversation-v2:missing']), '2026-04-29', '2026-04-29');
  });

  after(() => { db.close(); });

  it('include_evidence returns the projection text for a conversation-v2: id and still resolves memory ids', () => {
    const rows = runApiReadOperation(db, 'knowledge', { includeEvidence: true });
    assert.equal(rows.length, 1);
    const evidence = rows[0].evidence;
    assert.equal(evidence.length, 2, 'the missing projection key is dropped');
    const conv = evidence.find((e) => e.id === 'conversation-v2:evidence-key-1');
    assert.ok(conv);
    assert.match(conv.snippet, /stale zebra-quartz cache/);
    assert.equal(conv.source_id, 'evidence-key-1');
    assert.equal(conv.source_channel, 'codex:evidence-session');
    assert.equal(conv.memory_type, 'assistant_final');
    assert.equal(conv.timestamp, '2026-04-29T10:00:00.000Z');
    assert.equal(evidence.find((e) => e.id === 'mem-1').snippet, 'plain memory text');
  });

  it('fetchEvidenceMemories returns memory-shaped rows for both id kinds', () => {
    const rows = fetchEvidenceMemories(db, ['mem-1', 'conversation-v2:evidence-key-1']);
    assert.deepEqual(rows.map((r) => r.id).sort(), ['conversation-v2:evidence-key-1', 'mem-1']);
    for (const key of ['id', 'source', 'source_id', 'source_channel', 'memory_type', 'subject', 'timestamp', 'importance', 'content']) {
      assert.ok(key in rows[0] && key in rows[1], `${key} present on both shapes`);
    }
  });
});
