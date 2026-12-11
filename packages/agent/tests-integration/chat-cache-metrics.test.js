'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousDataDir = process.env.MEMDA_DATA_DIR;
const previousSessionDir = process.env.MEMDA_SESSION_DIR;
const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-cache-metrics-'));
let dbDir;
process.env.MEMDA_DATA_DIR = dataDir;
process.env.MEMDA_SESSION_DIR = path.join(dataDir, 'sessions');
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
process.on('exit', () => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

const brain = require('../brain');
const chatModule = require('../chat');

before(() => {
  dbDir = fs.mkdtempSync(path.join(dataDir, 'db-'));
  brain.initDb(path.join(dbDir, 'brain.db'));
  brain.setOwner('name', 'Test User');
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

test('chat reports a second-turn cache read while keeping a stable cache prefix separate from live context', async () => {
  const requests = [];
  const progress = [];
  let call = 0;
  chatModule._setClient({
    type: 'deepseek',
    async chat(request) {
      requests.push(request);
      call += 1;
      if (call === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'cache-think', name: 'think', input: { thought: 'Need one tool result.' } }],
          stopReason: 'tool_use',
          usage: { input: 100, output: 1, cacheRead: 0 },
          model: 'deepseek-v4-pro', provider: 'deepseek',
        };
      }
      return {
        content: 'done', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 100, output: 1, cacheRead: 80 },
        model: 'deepseek-v4-pro', provider: 'deepseek',
      };
    },
  });

  const result = await chatModule.chat('use think then answer', {
    session_id: 'chat-cache-metrics', channel: 'memda', clientMessageId: 'cache-user',
    provider: 'deepseek', model: 'deepseek-v4-pro', disableProviderFallback: true,
    onProgress: (event) => progress.push(event),
  });

  assert.equal(result.reply, 'done');
  assert.equal(typeof requests[0].system, 'string', 'live provider request shape stays a string');
  assert.ok(requests[0].cacheStableSystem, 'chat supplies an explicit stable cache prefix');
  assert.ok(requests[0].system.startsWith(requests[0].cacheStableSystem));
  assert.equal(requests[1].cacheStableSystem, requests[0].cacheStableSystem);
  const cache = progress.filter((event) => event.type === 'runtime.cache');
  assert.deepEqual(cache.map(({ cachedInputTokens, freshInputTokens, hitRate }) => ({ cachedInputTokens, freshInputTokens, hitRate })), [
    { cachedInputTokens: 0, freshInputTokens: 100, hitRate: 0 },
    { cachedInputTokens: 80, freshInputTokens: 20, hitRate: 0.8 },
  ]);
});

test('ten-turn chat session reuses one system breakpoint above the 70% cache gate', async () => {
  const requests = [];
  const progress = [];
  let call = 0;
  chatModule._setClient({
    type: 'deepseek',
    async chat(request) {
      requests.push(request);
      call += 1;
      return {
        content: `done ${call}`,
        toolCalls: [],
        stopReason: 'end_turn',
        usage: {
          input: 100,
          output: 2,
          cacheRead: call === 1 ? 0 : 80,
        },
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      };
    },
  });

  for (let turn = 1; turn <= 10; turn += 1) {
    const result = await chatModule.chat(`cache turn ${turn}`, {
      session_id: 'chat-cache-ten-turns',
      channel: 'memda',
      clientMessageId: `cache-user-${turn}`,
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      disableProviderFallback: true,
      onProgress: (event) => progress.push(event),
    });
    assert.equal(result.reply, `done ${turn}`);
  }

  assert.equal(requests.length, 10);
  const stablePrefixes = new Set(requests.map((request) => request.cacheStableSystem));
  assert.equal(stablePrefixes.size, 1, 'all turns must use the same cache breakpoint bytes');
  const stable = requests[0].cacheStableSystem;
  assert.ok(stable);
  assert.ok(requests.every((request) => request.system.startsWith(stable)));
  assert.doesNotMatch(stable, /Today:|Channel:|\d+ memories/);

  const cache = progress.filter((event) => event.type === 'runtime.cache');
  assert.equal(cache.length, 10);
  const cached = cache.reduce((sum, event) => sum + event.cachedInputTokens, 0);
  const fresh = cache.reduce((sum, event) => sum + event.freshInputTokens, 0);
  const aggregateHitRate = cached / (cached + fresh);
  assert.ok(aggregateHitRate > 0.7, `expected >70% aggregate hit rate, got ${aggregateHitRate}`);
});
