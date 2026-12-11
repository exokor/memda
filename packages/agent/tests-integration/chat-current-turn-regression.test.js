'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const brain = require('../brain');
const chatModule = require('../chat');

let testDir;

before(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-current-turn-'));
  brain.initDb(path.join(testDir, 'brain.db'));
  brain.setOwner('name', 'Test User');
});

after(() => {
  chatModule._setClient(null);
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  if (previousEmbeddedBrainOverride === undefined) {
    delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  } else {
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrainOverride;
  }
});

test('chat sends the accepted current turn even when the immediate history reread is stale', async () => {
  const originalListChatMessages = brain.listChatMessages;
  const captured = [];
  brain.listChatMessages = () => [];
  chatModule._setClient({
    type: 'deepseek',
    async chat({ messages }) {
      captured.push(messages);
      return {
        content: 'I can see the current turn.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      };
    },
  });

  try {
    const response = await chatModule.chat('why can I not resume this session?', {
      session_id: 'stale-history-current-turn',
      channel: 'ctm-session',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      disableProviderFallback: true,
    });

    assert.equal(response.reply, 'I can see the current turn.');
    assert.deepEqual(captured[0], [
      { role: 'user', content: 'why can I not resume this session?' },
    ]);
  } finally {
    brain.listChatMessages = originalListChatMessages;
    chatModule._setClient(null);
  }
});

test('HTTP chat edit appends a same-session sibling version in the canonical ledger', async () => {
  chatModule._setClient({
    type: 'deepseek',
    async chat() {
      return {
        content: 'ok',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      };
    },
  });

  try {
    const sessionId = 'http-edit-version-session';
    await chatModule.chat('Original prompt', {
      session_id: sessionId,
      channel: 'ctm-session',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      disableProviderFallback: true,
      clientMessageId: 'http-edit-original',
      parentUuid: null,
    });
    await chatModule.chat('Edited prompt', {
      session_id: sessionId,
      channel: 'ctm-session',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      disableProviderFallback: true,
      clientMessageId: 'http-edit-new',
      parentUuid: null,
      editOfMessageId: 'http-edit-original',
      branchEdit: true,
    });

    const projection = brain.getConversationProjection(sessionId);
    assert.equal(projection.turns.length, 2);
    assert.equal(projection.turns[1].edit_of_turn_id, projection.turns[0].id);
    assert.equal(projection.turns[1].parent_turn_id, projection.turns[0].parent_turn_id);
    assert.deepEqual(projection.turns[0].versions.map((turn) => turn.id),
      projection.turns[1].versions.map((turn) => turn.id));
  } finally {
    chatModule._setClient(null);
  }
});
