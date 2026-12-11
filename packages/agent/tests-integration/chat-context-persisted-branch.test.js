'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousDataDir = process.env.MEMDA_DATA_DIR;
const previousSessionDir = process.env.MEMDA_SESSION_DIR;
const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-branch-context-'));
process.env.MEMDA_DATA_DIR = dataDir;
process.env.MEMDA_SESSION_DIR = path.join(dataDir, 'sessions');
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
process.on('exit', () => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

const brain = require('../brain');
const chatModule = require('../chat');

let dbDir;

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

function insert(id, parent_uuid, role, content, session_id) {
  brain.insertChatMessage({ id, parent_uuid, role, content, session_id, channel: 'memda' });
}

test('chat falls back to raw persisted parent ancestry when client context does not match this turn', async () => {
  const sessionId = 'persisted-branch-context';
  insert('root', null, 'user', 'start', sessionId);
  insert('root-answer', 'root', 'assistant', 'root answer', sessionId);
  insert('old-user', 'root-answer', 'user', 'deprecated branch request', sessionId);
  insert('old-answer', 'old-user', 'assistant', 'deprecated branch answer', sessionId);
  insert('active-user', 'root-answer', 'user', 'active branch request', sessionId);
  insert('active-answer', 'active-user', 'assistant', 'active branch answer', sessionId);

  const captured = [];
  const reads = [];
  const originalList = brain.listChatMessages;
  brain.listChatMessages = (filter = {}) => {
    reads.push(filter);
    return originalList(filter);
  };
  chatModule._setClient({
    type: 'deepseek',
    async chat({ messages }) {
      captured.push(messages);
      return {
        content: 'continued active branch',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      };
    },
  });

  try {
    await chatModule.chat('continue active branch', {
      session_id: sessionId,
      channel: 'memda',
      clientMessageId: 'current-user',
      parentUuid: 'active-answer',
      contextMessages: [
        { id: 'root', parent_uuid: null, role: 'user', content: 'start' },
        { id: 'root-answer', parent_uuid: 'root', role: 'assistant', content: 'root answer' },
        { id: 'stale-current', parent_uuid: 'old-answer', role: 'user', content: 'continue active branch' },
      ],
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      disableProviderFallback: true,
      contextTokenBudget: 1_000,
    });
  } finally {
    brain.listChatMessages = originalList;
    chatModule._setClient(null);
  }

  const request = captured[0];
  const serialized = JSON.stringify(request);
  assert.match(serialized, /active branch answer/);
  assert.doesNotMatch(serialized, /deprecated branch answer/);
  assert.equal(request.filter((message) => message.role === 'user' && message.content === 'continue active branch').length, 1);
  assert.equal(request.at(-1).role, 'user');
  assert.equal(request.at(-1).content, 'continue active branch');
  // This bounds the persistedAll read to MEMDA_CHAT_HISTORY_LIMIT (default
  // 400, well above this fixture's 6 messages) instead of reading the table
  // unbounded. Branch reconstruction (TurnContextBuilder) still gets the
  // full ancestry it needs here because the fixture's history fits inside
  // the window; token bounding of the *provider* payload still happens
  // after branch projection via contextTokenBudget, unrelated to this SQL
  // LIMIT. A session whose branch ancestry runs deeper than the configured
  // history limit would need MEMDA_CHAT_HISTORY_LIMIT raised (or set to 0)
  // to guarantee the same fallback coverage.
  const sessionReads = reads.filter((filter) => filter.session_id === sessionId);
  assert.ok(sessionReads.length > 0, 'expected at least one persisted read for this session');
  assert.ok(
    sessionReads.every((filter) => filter.limit === undefined || filter.limit === 400),
    `expected each session read to be unbounded or bounded to the default 400-turn window, got: ${JSON.stringify(sessionReads)}`,
  );
});
