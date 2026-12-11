'use strict';

// A second, independent
// livelock cause found by the live proof (a source-identity fix). After that fix, the
// repair reset the cutover row to a large live jsonl and the migrator advanced through several 2 MiB windows, then failed
// `checkpoint_too_large` x5 at the same byte offset and parked `checkpoint_too_large_stuck`.
//
// Offline replay of the PERSISTED checkpoint at that offset (lib/memda-incremental-import.js's
// readMemdaIncrementalDelta({maxBytes: 2 MiB})) folded through a 5.5 MB tool_result whose closing
// turn boundary lay beyond the window, producing a 5,562,602-byte next checkpoint —
// `fold.pendingToolCalls[2].output` alone was 5,527,318 bytes. `fold.recentMessages` was already
// bounded (`capCheckpointMessage`, since the db-owner OOM fix); `fold.pendingToolCalls` was not.
//
// This test drives the REAL migrator (migrateMemdaHistorySessionV2, 2 MiB windows) over a
// synthetic jsonl mimicking the incident shape: a tool_call + tool_result with a 5.5 MB result,
// followed by a turn close several hundred KB later (in a LATER 2 MiB window) — the exact
// straddling shape the write-side cap must bound.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const {
  ensureMemdaHistoryCutoverV2,
  getMemdaHistoryCutoverV2,
} = require('../lib/memda-history-cutover-v2');
const { migrateMemdaHistorySessionV2 } = require('../lib/memda-history-migrator-v2');

function openDb(dbPath) {
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  return db;
}

function line(obj) { return `${JSON.stringify(obj)}\n`; }

// ~padBytes of small rows, then a tool_call + a tool_result carrying a `resultBytes`-sized
// output (the incident shape: 5.5 MB), then ~tailBytes more small rows BEFORE the turn finally
// closes — the tool call is "pending" (open) across at least one 2 MiB window boundary the whole
// time, exactly like the live session's stuck offset.
function buildPendingToolCallFixture(padBytes, resultBytes, tailBytes) {
  let out = line({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1_700_000_000_000, content: 'read the giant file' });
  let i = 0;
  while (Buffer.byteLength(out) < padBytes) {
    out += line({
      type: 'memda_part', partType: 'text', timestamp: 1_700_000_000_100 + i,
      uuid: `tx-${i}`, parentUuid: 'u1', data: { messageId: 'msg-open', text: '0123456789 ' },
    });
    i += 1;
  }
  out += line({
    type: 'memda_part', partType: 'tool_call', uuid: 'tc-open', parentUuid: 'u1',
    timestamp: 1_700_000_001_000, data: { id: 'tc1', name: 'read_file' },
  });
  out += line({
    type: 'memda_part', partType: 'tool_result', uuid: 'tc-close', parentUuid: 'tc-open',
    timestamp: 1_700_000_001_100, data: { id: 'tc1', result: 'R'.repeat(resultBytes) },
  });
  let tail = '';
  let j = 0;
  while (Buffer.byteLength(tail) < tailBytes) {
    tail += line({
      type: 'memda_part', partType: 'text', timestamp: 1_700_000_002_000 + j,
      uuid: `ty-${j}`, parentUuid: 'tc-close', data: { messageId: 'msg-open-2', text: 'still working ' },
    });
    j += 1;
  }
  out += tail;
  out += line({
    type: 'assistant', uuid: 'a1', parentUuid: 'tc-close', timestamp: 1_700_000_003_000,
    content: 'finished reading the file',
  });
  return out;
}

test('a 5.5 MB pending tool_result straddling a 2 MiB window imports instead of dying checkpoint_too_large_stuck', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-pending-toolcall-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session.jsonl');
  // 1.5 MiB pad, then the 5.5 MB result (incident magnitude), then ~300 KB before the turn
  // finally closes — the close lands in a LATER 2 MiB window than the one that read the result.
  fs.writeFileSync(filePath, buildPendingToolCallFixture(1536 * 1024, 5.5 * 1024 * 1024, 300 * 1024));
  const db = openDb(path.join(dir, 'db.sqlite'));
  t.after(() => db.close());
  const sessionId = 'pending-toolcall-session';
  const sourceId = `memda:${sessionId}`;
  const base = {
    db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'pending-toolcall-worker',
    maxBytes: 2 * 1024 * 1024,
  };

  let result = { hasMore: true };
  for (let i = 0; i < 50 && result.hasMore; i += 1) {
    result = await migrateMemdaHistorySessionV2({ ...base, nowMs: 1_700_000_500_000 + i * 10_000 });
    assert.notEqual(result.errorCode, 'checkpoint_too_large', 'no single pass may exceed the 1 MiB checkpoint envelope');
    assert.notEqual(result.errorCode, 'checkpoint_too_large_stuck',
      'the pending giant tool result must never wedge the import');
  }
  assert.equal(result.action, 'activate', `import must finish; last action=${result.action} error=${result.errorCode}`);
  assert.equal(getMemdaHistoryCutoverV2(db, sessionId).state, 'active');
});
