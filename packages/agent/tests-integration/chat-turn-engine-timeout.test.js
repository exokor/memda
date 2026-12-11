'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousDataDir = process.env.MEMDA_DATA_DIR;
const previousSessionDir = process.env.MEMDA_SESSION_DIR;
const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-turn-timeout-'));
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

test('chat forwards the engine per-turn timeout signal to an in-flight provider request', async () => {
  let receivedSignal = false;
  let aborted = false;
  chatModule._setClient({
    type: 'deepseek',
    async chat({ signal }) {
      receivedSignal = Boolean(signal);
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(signal.reason || new Error('aborted'));
        }, { once: true });
      });
    },
  });

  await assert.rejects(
    chatModule.chat('wait for provider', {
      session_id: 'chat-turn-timeout', channel: 'memda', clientMessageId: 'timeout-user',
      provider: 'deepseek', model: 'deepseek-v4-pro', disableProviderFallback: true,
      // No timeoutMs override: the chat provider loop's own message deadline is
      // chat/phases/provider-loop.js:171 `MESSAGE_TIMEOUT_MS = ctx.opts.timeoutMs
      // || limits.timeoutMs` with limits.timeoutMs = Math.max(base, 1200000)
      // (:155) — never shorter than the 10s this used to shrink it to.
      /* timing-keep: the fake provider only settles on abort, so only the engine's own per-turn timer can end the turn */
      perTurnTimeoutMs: 10,
    }),
    /timed out|timeout/i,
  );
  assert.equal(receivedSignal, true);
  assert.equal(aborted, true);
});

test('chat preserves its deadline summary when the engine expires before a normal step', async () => {
  const requests = [];
  chatModule._setClient({
    type: 'deepseek',
    async chat(request) {
      requests.push(request);
      return {
        content: 'deadline summary', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 1, output: 1 }, model: 'deepseek-v4-pro', provider: 'deepseek',
      };
    },
  });

  const response = await chatModule.chat('summarize before deadline', {
    session_id: 'chat-deadline-summary', channel: 'memda', clientMessageId: 'deadline-user',
    provider: 'deepseek', model: 'deepseek-v4-pro', disableProviderFallback: true,
    timeoutMs: -1,
  });

  assert.equal(response.reply, 'deadline summary');
  assert.equal(requests.length, 1, 'only the final no-tools summary request runs');
  assert.deepEqual(requests[0].tools, []);
  assert.equal(requests[0].sessionId, 'chat-deadline-summary');
  assert.match(JSON.stringify(requests[0].messages), /Time limit reached/);
});
