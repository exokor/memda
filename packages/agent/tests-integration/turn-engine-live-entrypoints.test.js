'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousDataDir = process.env.MEMDA_DATA_DIR;
const previousSessionDir = process.env.MEMDA_SESSION_DIR;
const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-turn-engine-entrypoints-'));
let dbDir;
process.env.MEMDA_DATA_DIR = dataDir;
process.env.MEMDA_SESSION_DIR = path.join(dataDir, 'sessions');
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
process.on('exit', () => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

const brain = require('../brain');
const chatModule = require('../chat');
const { createChatRunState, MUTABLE_CHAT_RUN_FIELDS } = require('../chat/run-state');
const { runAgentLoop } = require('../coding-orchestrator');
const { TurnEngine } = require('../runtime/turn-engine');

test('chat and coding entrypoints execute multi-tool continuation through TurnEngine.runLoop', async (t) => {
  dbDir = fs.mkdtempSync(path.join(dataDir, 'db-'));
  const dbPath = path.join(dbDir, 'brain.db');
  brain.initDb(dbPath);
  brain.setOwner('name', 'Test User');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-turn-engine-coding-'));
  fs.writeFileSync(path.join(cwd, 'README.md'), 'engine test\n');
  fs.writeFileSync(path.join(cwd, 'NOTES.md'), 'second tool test\n');

  const seenModes = [];
  const originalRunLoop = TurnEngine.prototype.runLoop;
  TurnEngine.prototype.runLoop = async function tracedRunLoop(args) {
    seenModes.push(args?.context?.mode || this.policy?.mode || 'unknown');
    return originalRunLoop.call(this, args);
  };

  let chatCalls = 0;
  let codingCalls = 0;
  const chatRequests = [];
  const codingRequests = [];
  const codingProgress = [];
  chatModule._setClient({
    type: 'deepseek',
    async chat(request) {
      chatRequests.push(request);
      chatCalls += 1;
      if (chatCalls <= 2) {
        return {
          content: '',
          toolCalls: [{ id: `chat-think-${chatCalls}`, name: 'think', input: { thought: `Need tool result ${chatCalls}.` } }],
          stopReason: 'tool_use',
          usage: { input: 100, output: 1, cacheRead: chatCalls === 2 ? 80 : 0 },
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      }
      return {
        content: 'chat complete', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 100, output: 1, cacheRead: 80 }, model: 'deepseek-v4-pro', provider: 'deepseek',
      };
    },
  });
  const codingProvider = {
    type: 'fake-provider',
    async chat(request) {
      codingRequests.push(request);
      codingCalls += 1;
      if (codingCalls <= 2) {
        return {
          content: 'reading project',
          toolCalls: [{
            id: `coding-read-${codingCalls}`,
            name: 'read_file',
            input: { file_path: path.join(cwd, codingCalls === 1 ? 'README.md' : 'NOTES.md') },
          }],
          stopReason: 'tool_use', usage: { input: 100, output: 1, cacheRead: codingCalls === 2 ? 80 : 0 }, model: 'fake-model', provider: 'fake-provider',
        };
      }
      return { content: 'coding complete', toolCalls: [], stopReason: 'end_turn', usage: { input: 100, output: 1, cacheRead: 80 }, model: 'fake-model', provider: 'fake-provider' };
    },
  };

  try {
    const chatResult = await chatModule.chat('use a tool then finish', {
      session_id: 'turn-engine-chat', channel: 'memda', clientMessageId: 'chat-user',
      provider: 'deepseek', model: 'deepseek-v4-pro', disableProviderFallback: true,
    });
    const codingResult = await runAgentLoop('read README then finish', {
      cwd, provider: codingProvider, model: 'fake-model', maxTurns: 3, headless: true,
      codingIntent: { kind: 'read_only', readOnly: true, expectsChange: false, reason: 'test' },
      onProgress: (event) => codingProgress.push(event),
    });

    assert.equal(chatResult.reply, 'chat complete');
    assert.equal(codingResult.success, true);
    const chatRunState = createChatRunState();
    assert.ok(MUTABLE_CHAT_RUN_FIELDS.every((field) => {
      const descriptor = Object.getOwnPropertyDescriptor(chatRunState, field);
      return descriptor && Object.hasOwn(descriptor, 'value')
        && descriptor.get === undefined && descriptor.set === undefined;
    }), 'live chat continuation uses one plain run-state authority without accessor aliases');
    assert.ok(chatCalls >= 3, 'chat continued through two tool results before finalizing');
    assert.ok(codingCalls >= 3, 'coding continued through two tool results before finalizing');
    assert.deepEqual(seenModes.sort(), ['chat', 'coding']);
    assert.ok(chatRequests.every((request) => request.sessionId === 'turn-engine-chat'));
    assert.ok(codingRequests.every((request) => request.sessionId === codingRequests[0].sessionId));
    assert.ok(chatRequests[0].cacheStableSystem);
    assert.ok(codingRequests[0].cacheStableSystem);
    assert.ok(chatRequests[0].system.startsWith(chatRequests[0].cacheStableSystem));
    assert.ok(codingRequests[0].system.startsWith(codingRequests[0].cacheStableSystem));
    assert.equal(chatRequests[1].cacheStableSystem, chatRequests[0].cacheStableSystem);
    assert.equal(codingRequests[1].cacheStableSystem, codingRequests[0].cacheStableSystem);
    assert.equal(JSON.stringify(chatRequests[1].messages[0]), JSON.stringify(chatRequests[0].messages[0]));
    assert.equal(JSON.stringify(codingRequests[1].messages[0]), JSON.stringify(codingRequests[0].messages[0]));
    const codingCache = codingProgress.filter((event) => event.type === 'runtime.cache');
    assert.ok(codingCache.some((event) => event.detail?.cachedInputTokens === 80 && event.detail?.freshInputTokens === 20));
  } finally {
    TurnEngine.prototype.runLoop = originalRunLoop;
    chatModule._setClient(null);
    try { brain.closeDb(); } catch {}
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(dbDir, { recursive: true, force: true }); } catch {}
    if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = previousDataDir;
    if (previousSessionDir === undefined) delete process.env.MEMDA_SESSION_DIR; else process.env.MEMDA_SESSION_DIR = previousSessionDir;
    if (previousEmbeddedBrainOverride === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrainOverride;
  }
});
