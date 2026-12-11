'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const brain = require('../brain.js');
const { forceCompactChatSession } = require('../chat/force-compact');

let testDir;
function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-compact-test-'));
  brain.initDb(path.join(testDir, 'brain.db'));
}
function teardownTestDb() {
  try { brain.closeDb(true); } catch {}
  if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
}

function seedMessages(sessionId, count, channel = 'ctm') {
  for (let i = 0; i < count; i++) {
    brain.insertChatMessage({
      // Lexicographically sortable id so listChatMessages' "created_at ASC, id ASC"
      // tiebreak yields insertion order even when inserts share the same second.
      id: `m-${String(i).padStart(4, '0')}-${crypto.randomUUID().slice(0, 8)}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `message number ${i} with enough text to matter for token estimation`,
      channel,
      session_id: sessionId,
    });
  }
}

// A provider whose summarization call returns the structured contract required by the compactor.
const fakeProvider = { chat: async () => ({ content: [
  '<compaction-summary>',
  '  <session-intent>SUMMARY: preserve the active chat intent.</session-intent>',
  '  <action-sequence>Decisions, tasks, and key ids were preserved.</action-sequence>',
  '  <artifact-trail>No artifacts were created.</artifact-trail>',
  '  <breadcrumbs>Continue from the recent messages.</breadcrumbs>',
  '  <open-questions>No open questions.</open-questions>',
  '</compaction-summary>',
].join('\n') }) };

describe('forceCompactChatSession', () => {
  beforeEach(setupTestDb);
  afterEach(teardownTestDb);

  it('compacts a long conversation and persists only the summary', async () => {
    const sid = 'sess-long';
    brain.createConversationSession({ id: sid, title: 'Long session' });
    seedMessages(sid, 12);

    const res = await forceCompactChatSession({ brain, sessionId: sid, provider: fakeProvider });

    assert.equal(res.compacted, true);
    assert.equal(res.messagesBefore, 12);
    assert.ok(res.summary && res.summary.includes('SUMMARY'));

    // Durable: the session row carries only the summary and fixed counters.
    const session = brain.getSession(sid);
    assert.ok(session, 'session row created');
    assert.match(session.summary, /SUMMARY/);
    assert.equal(Object.hasOwn(session, 'compacted_messages'), false);
    assert.equal(session.channel, 'ctm');

    const generations = brain.listConversationContextGenerations(sid);
    assert.equal(generations.length, 2, 'manual compaction advances canonical context history');
    assert.equal(generations[1].reason, 'manual');
    assert.deepEqual(generations[1].messages, []);
    assert.match(generations[1].summary, /SUMMARY/);
    assert.equal(generations[1].token_count, session.token_estimate);
  });

  it('is a no-op for a short conversation (too_short)', async () => {
    const sid = 'sess-short';
    seedMessages(sid, 3);
    const res = await forceCompactChatSession({ brain, sessionId: sid, provider: fakeProvider });
    assert.equal(res.compacted, false);
    assert.equal(res.reason, 'too_short');
    assert.equal(brain.getSession(sid), null, 'no compaction persisted');
  });

  it('reports no_provider when no chat model is available', async () => {
    const sid = 'sess-np';
    seedMessages(sid, 12);
    const res = await forceCompactChatSession({ brain, sessionId: sid, provider: null });
    assert.equal(res.compacted, false);
    assert.equal(res.reason, 'no_provider');
  });

  it('preserves the session channel when re-compacting', async () => {
    const sid = 'sess-chan';
    seedMessages(sid, 12, 'slack');
    brain.upsertSession({ id: sid, channel: 'slack' });
    const res = await forceCompactChatSession({ brain, sessionId: sid, provider: fakeProvider });
    assert.equal(res.compacted, true);
    assert.equal(brain.getSession(sid).channel, 'slack');
  });

  // Full dispatch path: the same one chat.js uses (registry.execute('/compact', ctx)).
  it('dispatches via the command registry and replies with compaction stats', async () => {
    const { CommandRegistry } = require('../tools/command-registry');
    const registry = new CommandRegistry();
    registry.registerBuiltins({ getProvider: () => fakeProvider });

    const sid = 'sess-dispatch';
    seedMessages(sid, 12);
    const result = await registry.execute('/compact', { brain, session_id: sid });

    assert.equal(result.handled, true);
    assert.equal(result.command, 'compact');
    assert.match(result.reply, /Compacted 12 messages/);
    // Summary-only persistence happened through the dispatch path.
    assert.match(brain.getSession(sid).summary, /SUMMARY/);
    assert.equal(Object.hasOwn(brain.getSession(sid), 'compacted_messages'), false);
  });

  it('replies gracefully via the registry when the conversation is too short', async () => {
    const { CommandRegistry } = require('../tools/command-registry');
    const registry = new CommandRegistry();
    registry.registerBuiltins({ getProvider: () => fakeProvider });
    const sid = 'sess-dispatch-short';
    seedMessages(sid, 2);
    const result = await registry.execute('/compact', { brain, session_id: sid });
    assert.equal(result.handled, true);
    assert.match(result.reply, /Nothing to compact/);
  });
});
