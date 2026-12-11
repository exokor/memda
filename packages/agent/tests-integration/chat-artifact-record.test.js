'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousDataDir = process.env.MEMDA_DATA_DIR;
const previousSessionDir = process.env.MEMDA_SESSION_DIR;
const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-artifact-record-'));
let dbDir;
process.env.MEMDA_DATA_DIR = dataDir;
process.env.MEMDA_SESSION_DIR = path.join(dataDir, 'sessions');
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
process.on('exit', () => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

const brain = require('../brain');
const chatModule = require('../chat');
const requests = [];

before(() => {
  dbDir = fs.mkdtempSync(path.join(dataDir, 'db-'));
  brain.initDb(path.join(dbDir, 'brain.db'));
  brain.setOwner('name', 'Test User');
  chatModule._setClient({
    type: 'deepseek',
    async chat(request) {
      requests.push(request);
      return {
        content: 'Hi Jordan,\n\nThanks for the thoughtful note. I can make Thursday work.\n\nBest,\nAlex',
        toolCalls: [], stopReason: 'end_turn', usage: { input: 1, output: 1 },
        model: 'deepseek-v4-pro', provider: 'deepseek',
      };
    },
  });
});

after(() => {
  chatModule._setClient(null);
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(dbDir, { recursive: true, force: true }); } catch {}
  if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = previousDataDir;
  if (previousSessionDir === undefined) delete process.env.MEMDA_SESSION_DIR; else process.env.MEMDA_SESSION_DIR = previousSessionDir;
  if (previousEmbeddedBrainOverride === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrainOverride;
});

test('artifact-like replies persist only as assistant text', async () => {
  const result = await chatModule.chat('draft a reply', {
    session_id: 'artifact-record', channel: 'memda', clientMessageId: 'artifact-user',
    provider: 'deepseek', model: 'deepseek-v4-pro', disableProviderFallback: true,
  });
  const parts = brain.listChatMessageParts({ session_id: 'artifact-record', message_id: result.messageId });
  assert.equal(parts.some((part) => part.part_type === 'artifact_context'), false);
  const messages = brain.listChatMessages({ session_id: 'artifact-record' });
  assert.equal(messages.find((item) => item.id === result.messageId).content, result.reply);
  const sessionColumns = brain.getDb().prepare('PRAGMA table_info(sessions)').all().map((row) => row.name);
  assert.equal(sessionColumns.includes('metadata'), false);

  await chatModule.chat('same draft but warmer', {
    session_id: 'artifact-record', channel: 'memda', clientMessageId: 'artifact-style-user',
    parentUuid: result.messageId,
    provider: 'deepseek', model: 'deepseek-v4-pro', disableProviderFallback: true,
  });
  assert.match(requests[1].system, /Artifact Edit Contract/);
  assert.match(requests[1].system, /tone or style adjustment/i);

  chatModule._setClient({
    type: 'deepseek',
    async chat() {
      return {
        content: 'The local server is running on port 3000 and the smoke test passed without any browser errors.',
        toolCalls: [], stopReason: 'end_turn', usage: { input: 1, output: 1 },
        model: 'deepseek-v4-pro', provider: 'deepseek',
      };
    },
  });
  const ordinary = await chatModule.chat('what is the local server status?', {
    session_id: 'ordinary-answer', channel: 'memda', clientMessageId: 'ordinary-user',
    provider: 'deepseek', model: 'deepseek-v4-pro', disableProviderFallback: true,
  });
  const ordinaryParts = brain.listChatMessageParts({ session_id: 'ordinary-answer', message_id: ordinary.messageId });
  assert.equal(ordinaryParts.some((part) => part.part_type === 'artifact_context'), false);
  assert.equal(brain.getSession('ordinary-answer').summary, ordinary.reply.slice(0, 500));
});
