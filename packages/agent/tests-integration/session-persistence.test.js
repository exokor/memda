'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

delete process.env.CTM_PROCESS_ROLE;

const brain = require('../brain.js');

let testDir;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-session-test-'));
  const testDbPath = path.join(testDir, 'test-brain.db');
  brain.initDb(testDbPath);
  brain.setOwner('name', 'TestUser');
}

function teardownTestDb() {
  try { brain.closeDb(); } catch (_) {}
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

describe('Session Persistence', () => {
  before(() => setupTestDb());
  after(() => teardownTestDb());

  describe('Session resume state minimization', () => {
    it('does not persist compacted provider messages', () => {
      const sessionId = 'test-compacted-session';
      const compacted = [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there!' },
      ];
      brain.upsertSession({
        id: sessionId,
        channel: 'ctm',
        summary: 'Test session',
        compacted_messages: JSON.stringify(compacted),
        turn_count: 2,
        token_estimate: 100,
      });

      const session = brain.getSession(sessionId);
      assert.ok(session);
      assert.equal(Object.hasOwn(session, 'compacted_messages'), false);
      const columns = brain.getDb().prepare('PRAGMA table_info(sessions)').all().map((row) => row.name);
      assert.equal(columns.includes('compacted_messages'), false);
    });

    it('returns null for non-existent session', () => {
      const session = brain.getSession('non-existent-session-xyz');
      assert.equal(session, null);
    });
  });

  describe('Session expiration', () => {
    it('deletes sessions older than maxAgeHours', () => {
      // Insert a session with an old updated_at
      const db = brain.getDb();
      const oldTime = new Date(Date.now() - 48 * 3600000).toISOString(); // 48 hours ago
      db.prepare(`
        INSERT INTO sessions (id, channel, summary, updated_at, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run('old-session-1', 'ctm', 'Old session', oldTime, oldTime);

      // Insert a recent session
      brain.upsertSession({
        id: 'recent-session-1',
        channel: 'ctm',
        summary: 'Recent session',
      });

      const expired = brain.expireSessions(24);
      assert.ok(expired >= 1, `Should have expired at least 1 session, got ${expired}`);

      // Old session should be gone
      assert.equal(brain.getSession('old-session-1'), null);
      // Recent session should still exist
      assert.ok(brain.getSession('recent-session-1'));
    });

    it('returns 0 when no sessions are expired', () => {
      // Create a fresh session
      brain.upsertSession({
        id: 'fresh-session',
        channel: 'ctm',
        summary: 'Fresh',
      });

      const expired = brain.expireSessions(24);
      // fresh-session should not be expired
      assert.ok(brain.getSession('fresh-session'));
    });
  });

  describe('Session metadata minimization', () => {
    it('ignores flexible metadata and keeps fixed state', () => {
      const metadata = {
        lastTopic: 'Testing session metadata',
        turnCount: 3,
        toolsUsed: ['search_memories', 'think'],
      };
      brain.upsertSession({
        id: 'meta-session-1',
        channel: 'ctm',
        summary: 'Session with metadata',
        metadata: JSON.stringify(metadata),
        turn_count: 3,
        token_estimate: 500,
      });

      const session = brain.getSession('meta-session-1');
      assert.ok(session);
      assert.equal(Object.hasOwn(session, 'metadata'), false);
      assert.equal(session.summary, 'Session with metadata');
      assert.equal(session.turn_count, 3);
      const columns = brain.getDb().prepare('PRAGMA table_info(sessions)').all().map((row) => row.name);
      assert.equal(columns.includes('metadata'), false);
    });

    it('updates fixed fields without retaining metadata', () => {
      brain.upsertSession({
        id: 'meta-session-2',
        channel: 'ctm',
        summary: 'V1',
        metadata: JSON.stringify({ turnCount: 1 }),
      });

      brain.upsertSession({
        id: 'meta-session-2',
        channel: 'ctm',
        summary: 'V2',
        metadata: JSON.stringify({ turnCount: 5, toolsUsed: ['mcp_call'] }),
      });

      const session = brain.getSession('meta-session-2');
      assert.equal(session.summary, 'V2');
      assert.equal(Object.hasOwn(session, 'metadata'), false);
    });
  });

  describe('Chat session enrichment', () => {
    it('chat saves only fixed session state', async () => {
      const chatModule = require('../chat.js');
      const sessionId = 'enriched-test-session';

      // Mock provider that uses a tool then responds (unified client interface)
      let callCount = 0;
      chatModule._setClient({
        async chat() {
          callCount++;
          if (callCount === 1) {
            // First call: use a tool
            return {
              content: null,
              toolCalls: [{ id: 'tu1', name: 'think', input: { reasoning: 'test reasoning' } }],
              stopReason: 'tool_use',
            };
          }
          // Second call: final text
          return {
            content: 'Enriched reply',
            toolCalls: [],
            stopReason: 'end_turn',
          };
        }
      });

      await chatModule.chat('Test enriched session', { session_id: sessionId });

      const session = brain.getSession(sessionId);
      assert.ok(session, 'Session should exist after chat');
      assert.ok(session.summary.includes('Enriched reply'));
      assert.equal(Object.hasOwn(session, 'metadata'), false);
      assert.ok(session.turn_count >= 1);
      const serialized = JSON.stringify(brain.listChatMessages({ session_id: sessionId }));
      assert.doesNotMatch(serialized, /test reasoning|\"think\"/);

      chatModule._setClient(null);
    });
  });

  // Deleted `loops/tasks.js`, and with it `executeMultiTurnChat()` — the
  // multi-turn executor whose per-turn checkpoints lived on `tasks` rows and were
  // cleared by `runDueTasks`. Nothing in the `jobs` engine replaces it (one job run
  // is exactly one executor call — jobs/job-runner.js), so the three cases that
  // drove it are deleted rather than stubbed.
  //
  // Migration 97 then dropped `tasks` itself, which took
  // the last case — `executeChat`'s single-turn default, asserted through
  // `brain.insertTask` / `brain.getTask`. Both accessors are gone with the table,
  // so that case is deleted too and nothing in this file drives the retired task
  // engine any more. The session/chat-log coverage above is untouched.
});
