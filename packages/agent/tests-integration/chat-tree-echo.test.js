'use strict';

// The default chat's streaming pipeline threads the client-minted message id + parent into
// the durable chat_messages tree and ECHOES the ids back in the chat() result (→ the SSE
// 'done' event), so the client can stamp its optimistic bubbles and engage the tree
// without a full reload.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const previousDataDir = process.env.MEMDA_DATA_DIR;
const previousSessionDir = process.env.MEMDA_SESSION_DIR;
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-tree-echo-'));
process.env.MEMDA_DATA_DIR = testDataDir;
process.env.MEMDA_SESSION_DIR = path.join(testDataDir, 'sessions');

const brain = require('../brain.js');
const chatModule = require('../chat.js');

let testDir;

before(() => {
  testDir = fs.mkdtempSync(path.join(testDataDir, 'db-'));
  brain.initDb(path.join(testDir, 'test-brain.db'));
  brain.setOwner('name', 'TestUser');
  // A plain text reply that runs no tools → the main user→assistant persistence path.
  chatModule._setClient({
    async chat() { return { content: 'reply text', toolCalls: [], stopReason: 'end_turn' }; },
  });
});

after(() => {
  chatModule._setClient(null);
  try { brain.closeDb(); } catch (_) {}
  if (testDir) { try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {} }
  try { fs.rmSync(testDataDir, { recursive: true, force: true }); } catch {}
  if (previousDataDir == null) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = previousDataDir;
  if (previousSessionDir == null) delete process.env.MEMDA_SESSION_DIR; else process.env.MEMDA_SESSION_DIR = previousSessionDir;
});

describe('chat() echoes durable branch-tree ids', () => {
  it('a client-minted id becomes the user message uuid; first prompt is a root', async () => {
    const sessionId = 'echo-root';
    const res = await chatModule.chat('hello', { session_id: sessionId, channel: 'memda', clientMessageId: 'echo-root-u1' });
    assert.equal(res.userMessageId, 'echo-root-u1', 'the client id is used as the user message id');
    assert.equal(res.userParentUuid, null, 'the first prompt has no parent (root)');
    assert.ok(res.messageId, 'the assistant message id is echoed');

    const rows = brain.listChatMessages({ session_id: sessionId, channel: 'memda' });
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.parent_uuid]));
    assert.equal(byId['echo-root-u1'], null, 'user is a root in the durable tree');
    assert.equal(byId[res.messageId], 'echo-root-u1', 'assistant parents to the user message');
  });

  it('a follow-up parents to the prior assistant (the head)', async () => {
    const sessionId = 'echo-linear';
    const first = await chatModule.chat('one', { session_id: sessionId, channel: 'memda', clientMessageId: 'echo-linear-u1' });
    const second = await chatModule.chat('two', { session_id: sessionId, channel: 'memda', clientMessageId: 'echo-linear-u2' });
    assert.equal(second.userParentUuid, first.messageId, 'the next prompt parents to the prior assistant');
    const byId = Object.fromEntries(brain.listChatMessages({ session_id: sessionId, channel: 'memda' }).map((r) => [r.id, r.parent_uuid]));
    assert.equal(byId['echo-linear-u2'], first.messageId);
    assert.equal(byId[second.messageId], 'echo-linear-u2', 'second assistant parents to the second user message');
  });

  it('an edit-resend parents the new prompt to the explicit sibling anchor', async () => {
    const sessionId = 'echo-edit';
    const first = await chatModule.chat('one', { session_id: sessionId, channel: 'memda', clientMessageId: 'echo-edit-u1' });
    const second = await chatModule.chat('two', { session_id: sessionId, channel: 'memda', clientMessageId: 'echo-edit-u2' });
    assert.equal(second.userParentUuid, first.messageId,
      'the original second prompt is linearly parented to the first assistant before editing');
    // Edit u2: the new prompt is a SIBLING of u2 under the same parent (first assistant).
    const edited = await chatModule.chat('two edited', {
      session_id: sessionId, channel: 'memda', clientMessageId: 'echo-edit-u2b', parentUuid: first.messageId,
    });
    assert.equal(edited.userParentUuid, first.messageId, 'the edited prompt parents to the sibling anchor, not the head');
    const byId = Object.fromEntries(brain.listChatMessages({ session_id: sessionId, channel: 'memda' }).map((r) => [r.id, r.parent_uuid]));
    assert.equal(byId['echo-edit-u2'], first.messageId,
      `original sibling parent changed after edit; second assistant=${second.messageId}`);
    assert.equal(byId['echo-edit-u2b'], first.messageId, 'the original and edited prompts are siblings under the first assistant');
  });
});
