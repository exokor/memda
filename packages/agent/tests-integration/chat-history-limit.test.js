'use strict';

// chat.js bounds the persistedAll read (brain.listChatMessages) to
// MEMDA_CHAT_HISTORY_LIMIT (default 400) instead of loading a session's
// entire chat_messages history on every turn. Covers:
//   1. bounded read returns exactly `limit` rows, newest kept, ascending
//      chronological order.
//   2. MEMDA_CHAT_HISTORY_LIMIT=0 restores the previous unbounded read.
//   3. a session under the limit is unaffected (no accidental truncation).
//   4. the compacted-blob fallback (chat.js ~4127) still triggers correctly
//      when a session has zero raw rows, regardless of the limit value.

const { before, after, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousDataDir = process.env.MEMDA_DATA_DIR;
const previousSessionDir = process.env.MEMDA_SESSION_DIR;
const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const previousHistoryLimit = process.env.MEMDA_CHAT_HISTORY_LIMIT;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-history-limit-'));
process.env.MEMDA_DATA_DIR = dataDir;
process.env.MEMDA_SESSION_DIR = path.join(dataDir, 'sessions');
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

let brain;
let chatModule;
let dbDir;

before(() => {
  dbDir = fs.mkdtempSync(path.join(dataDir, 'db-'));
  brain = require('../brain');
  brain.initDb(path.join(dbDir, 'brain.db'));
  chatModule = require('../chat');
});

after(() => {
  chatModule._setClient(null);
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = previousDataDir;
  if (previousSessionDir === undefined) delete process.env.MEMDA_SESSION_DIR; else process.env.MEMDA_SESSION_DIR = previousSessionDir;
  if (previousEmbeddedBrainOverride === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrainOverride;
  if (previousHistoryLimit === undefined) delete process.env.MEMDA_CHAT_HISTORY_LIMIT;
  else process.env.MEMDA_CHAT_HISTORY_LIMIT = previousHistoryLimit;
});

beforeEach(() => {
  if (previousHistoryLimit === undefined) delete process.env.MEMDA_CHAT_HISTORY_LIMIT;
  else process.env.MEMDA_CHAT_HISTORY_LIMIT = previousHistoryLimit;
});

function seedTurns(sessionId, count) {
  for (let i = 0; i < count; i++) {
    brain.insertChatMessage({
      id: `${sessionId}-u${i}`,
      role: 'user',
      content: `turn-${i}-user`,
      session_id: sessionId,
      channel: 'memda',
    });
    brain.insertChatMessage({
      id: `${sessionId}-a${i}`,
      role: 'assistant',
      content: `turn-${i}-assistant`,
      session_id: sessionId,
      channel: 'memda',
    });
  }
}

function spyOnListChatMessages() {
  const calls = [];
  const original = brain.listChatMessages;
  brain.listChatMessages = (filter = {}) => {
    const result = original(filter);
    calls.push({ filter, result });
    return result;
  };
  return {
    calls,
    restore() { brain.listChatMessages = original; },
  };
}

async function runChatTurn(sessionId, extraOpts = {}) {
  const captured = [];
  chatModule._setClient({
    type: 'deepseek',
    async chat({ messages }) {
      captured.push(messages);
      return {
        content: 'ack',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      };
    },
  });
  try {
    await chatModule.chat('new message', {
      session_id: sessionId,
      channel: 'memda',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      disableProviderFallback: true,
      contextTokenBudget: 100_000,
      ...extraOpts,
    });
  } finally {
    chatModule._setClient(null);
  }
  return captured;
}

// chat.js also runs an EARLIER, always-unbounded brain.listChatMessages call
// (runtimeFrameContextMessages, ~line 2695) before the persistedAll read this
// test targets (~line 4133); and chat.js persists the current user turn
// BEFORE persistedAll runs ("Save user message FIRST"). So the read we care
// about is the LAST session-scoped call, not just any call matching a given
// `limit` — and its row count includes the just-persisted current turn.
function lastSessionRead(spy, sessionId) {
  const sessionCalls = spy.calls.filter((c) => c.filter.session_id === sessionId);
  return sessionCalls[sessionCalls.length - 1];
}

test('bounded read returns the newest N rows in ascending chronological order', async () => {
  const sessionId = `history-limit-bounded-${Date.now()}`;
  seedTurns(sessionId, 10); // 20 rows: turn-0..turn-9, user+assistant each
  process.env.MEMDA_CHAT_HISTORY_LIMIT = '4';

  const spy = spyOnListChatMessages();
  try {
    await runChatTurn(sessionId);
  } finally {
    spy.restore();
  }

  const persistedAllCall = lastSessionRead(spy, sessionId);
  assert.ok(persistedAllCall, 'expected a persistedAll read for this session');
  assert.equal(persistedAllCall.filter.limit, 4, 'persistedAll must be called with the configured limit');
  assert.equal(persistedAllCall.result.length, 4, 'bounded read must return exactly `limit` rows');

  // 21 rows exist by the time persistedAll runs: 20 seeded + the current
  // turn's own user message (persisted before persistedAll, per chat.js).
  // The newest 4 by session_seq are turn-8-assistant, turn-9-user,
  // turn-9-assistant, and the current turn itself.
  const contents = persistedAllCall.result.map((r) => r.content);
  assert.deepEqual(contents, ['turn-8-assistant', 'turn-9-user', 'turn-9-assistant', 'new message']);

  // Ascending order: earliest-of-the-kept-window first, newest last.
  const seqs = persistedAllCall.result.map((r) => r.session_seq);
  const sorted = [...seqs].sort((a, b) => a - b);
  assert.deepEqual(seqs, sorted, 'rows must be in ascending session_seq order');

  // Older turns must not leak into the bounded window.
  assert.ok(!contents.includes('turn-0-user'));
  assert.ok(!contents.includes('turn-5-assistant'));
});

test('MEMDA_CHAT_HISTORY_LIMIT=0 restores the unbounded read', async () => {
  const sessionId = `history-limit-unbounded-${Date.now()}`;
  seedTurns(sessionId, 10); // 20 rows
  process.env.MEMDA_CHAT_HISTORY_LIMIT = '0';

  const spy = spyOnListChatMessages();
  try {
    await runChatTurn(sessionId);
  } finally {
    spy.restore();
  }

  const persistedAllCall = lastSessionRead(spy, sessionId);
  assert.ok(persistedAllCall, 'expected a persistedAll read for this session');
  assert.equal(persistedAllCall.filter.limit, undefined, 'expected an unbounded persistedAll read when the limit flag is 0');
  assert.equal(persistedAllCall.result.length, 21, 'unbounded read must return every row, including the just-persisted current turn');
  assert.equal(persistedAllCall.result[0].content, 'turn-0-user', 'unbounded read still starts at the oldest row');
  assert.equal(persistedAllCall.result.at(-1).content, 'new message');
});

test('a session under the default limit is returned in full (no accidental truncation)', async () => {
  const sessionId = `history-limit-small-session-${Date.now()}`;
  seedTurns(sessionId, 3); // 6 rows, well under the 400 default
  delete process.env.MEMDA_CHAT_HISTORY_LIMIT; // default 400

  const spy = spyOnListChatMessages();
  try {
    await runChatTurn(sessionId);
  } finally {
    spy.restore();
  }

  const persistedAllCall = lastSessionRead(spy, sessionId);
  assert.ok(persistedAllCall, 'expected a persistedAll read for this session');
  assert.equal(persistedAllCall.filter.limit, 400, 'expected the default 400-turn bound to be applied');
  // 6 seeded + the current turn's own user message, persisted before persistedAll runs.
  assert.equal(persistedAllCall.result.length, 7, 'a session under the limit must not be truncated');
});

// The compacted-blob fallback (chat.js ~4127) triggers only when BOTH
// persistedMessages and persistedAll are empty for the session. Since
// chat.js's "Save user message FIRST" step normally persists the current
// turn before persistedAll runs, exercising that fallback end-to-end
// requires a retry/no-persist turn path — out of scope here. What can
// break is narrower and more direct: does adding a LIMIT ever turn an
// empty result non-empty (or vice versa)? It cannot — verify that directly
// against brain.listChatMessages, which is the exact invariant the
// fallback's `!persistedAll.length` check depends on.
test('LIMIT does not change emptiness semantics for a session with zero raw rows', () => {
  const sessionId = `history-limit-empty-session-${Date.now()}`;
  const unbounded = brain.listChatMessages({ session_id: sessionId });
  const bounded2 = brain.listChatMessages({ session_id: sessionId, limit: 2 });
  const bounded400 = brain.listChatMessages({ session_id: sessionId, limit: 400 });
  assert.deepEqual(unbounded, []);
  assert.deepEqual(bounded2, []);
  assert.deepEqual(bounded400, []);
});
