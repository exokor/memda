'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');

const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
  getConversationCursorV2,
} = require('../lib/conversation-store-v2');
const {
  ensureMemdaHistoryCutoverV2,
  getMemdaHistoryCutoverV2,
} = require('../lib/memda-history-cutover-v2');
const {
  migrateMemdaHistorySessionV2,
} = require('../lib/memda-history-migrator-v2');
const {
  enrollConversationSource,
  getConversationSource,
} = require('../lib/conversation-source-registry');

const SOURCE_SIZE = 68 * 1024 * 1024;
const CHUNK = 2 * 1024 * 1024;

function makeItem(sessionId, index) {
  return {
    stableKey: `history-item-${String(index).padStart(3, '0')}`,
    sessionId,
    turnId: `turn-${Math.floor(index / 2)}`,
    kind: index % 2 === 0 ? 'user_prompt' : 'assistant_final',
    provenance: index % 2 === 0 ? 'human' : '',
    text: `history message ${index}`,
    provider: 'memda',
    model: 'fixture',
    createdAtMs: 1_700_000_000_000 + index,
    positionKey: `position-${String(index).padStart(6, '0')}`,
    sourceEventKey: `ctm-jsonl:provider:history-${index}`,
    providerMessageId: `history-${index}`,
  };
}

function openDb(dbPath) {
  dbModule.initDb(dbPath);
  const db = dbModule.getDb();
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  return db;
}

function closeDb() {
  dbModule.closeDb({ checkpointMode: 'NONE' });
}

function sourceParser(sessionId) {
  return async ({ checkpoint, filePath, maxBytes }) => {
    const stat = fs.statSync(filePath);
    const before = Math.max(0, Number(checkpoint?.consumedBytes || 0));
    const after = Math.min(Number(stat.size), before + maxBytes);
    const firstIndex = Math.floor(before / CHUNK) * 2;
    const lastIndex = Math.min(68, Math.ceil(after / CHUNK) * 2);
    return {
      status: 'delta',
      messages: Array.from({ length: Math.max(0, lastIndex - firstIndex) }, (_, offset) => (
        makeItem(sessionId, firstIndex + offset)
      )),
      removedMessages: [],
      checkpoint: {
        version: 1,
        consumedBytes: after,
        partialTailBase64: '',
        rowCount: lastIndex,
        promptCount: Math.ceil(lastIndex / 2),
        rebuildProjection: true,
      },
      hasMore: after < Number(stat.size),
      fileSize: Number(stat.size),
      bytesRead: after - before,
      metrics: { sourceBytesRead: after - before, rowsParsed: lastIndex - firstIndex },
    };
  };
}

test('a large history file repairs once from a 2 MiB cursor to EOF and survives restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'task-manager.db');
  const sourcePath = path.join(dir, 'history.jsonl');
  fs.writeFileSync(sourcePath, '{"type":"session"}\n');
  fs.truncateSync(sourcePath, SOURCE_SIZE);

  const sessionId = 'history-session';
  const sourceId = `memda:${sessionId}`;
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  let db = openDb(dbPath);
  const items = Array.from({ length: 68 }, (_, index) => makeItem(sessionId, index));
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId,
      provider: 'memda',
      sourceFingerprint: 'broken-prefix-fingerprint',
      byteOffset: CHUNK,
      sourceSize: CHUNK,
      parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: sessionId,
    nowMs: 1_700_000_000_000,
  });
  enrollConversationSource(db, {
    sourceId,
    provider: 'memda',
    adapterKind: 'structured-projection',
    canonicalSessionId: sessionId,
    logicalSessionKey: sessionId,
    lineageGroup: `memda:${sessionId}`,
    generation: 129,
    parserVersion: 1,
  });

  const parser = sourceParser(sessionId);
  let firstGeneration = null;
  let operations = 0;
  while (operations < 100) {
    const result = await migrateMemdaHistorySessionV2({
      db,
      sessionId,
      sourceId,
      filePath: sourcePath,
      parserVersion: 2,
      owner: 'migration-worker',
      maxBytes: CHUNK,
      readDelta: parser,
      mapMessages: (messages) => messages,
      nowMs: 1_700_000_100_000 + operations,
    });
    operations += 1;
    const state = getMemdaHistoryCutoverV2(db, sessionId);
    firstGeneration ??= state.importGeneration;
    assert.equal(state.importGeneration, firstGeneration, 'scheduler ticks must resume one generation');
    if (operations === 11) {
      closeDb();
      db = openDb(dbPath);
    }
    if (result.state === 'active') break;
  }

  const state = getMemdaHistoryCutoverV2(db, sessionId);
  assert.equal(state.state, 'active');
  assert.equal(state.importGeneration, firstGeneration);
  assert.equal(state.verifiedSourceSize, SOURCE_SIZE);
  assert.equal(state.verifiedParserVersion, 2);
  assert.equal(state.verifiedVisibleCount, 68);
  const cursor = getConversationCursorV2(db, { sourceId, provider: 'memda' });
  assert.equal(cursor.byteOffset, SOURCE_SIZE);
  assert.equal(cursor.sourceSize, SOURCE_SIZE);
  assert.equal(cursor.parserVersion, 2);
  assert.equal(Number(db.prepare(
    'SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id=?',
  ).get(sessionId).n), 68);
  assert.deepEqual(db.prepare(`SELECT length(source_event_digest) AS source_digest_length,
      length(provider_message_digest) AS message_digest_length
    FROM conversation_text_items_v2 i JOIN conversation_item_placement_v2 p
      ON p.session_id=i.session_id AND p.stable_key=i.stable_key
    WHERE i.session_id=? ORDER BY p.position_key LIMIT 1`).get(sessionId), {
    source_digest_length: 64,
    message_digest_length: 64,
  });
  const legacySource = getConversationSource(db, sourceId);
  assert.equal(legacySource.generation, 129);
  assert.equal(legacySource.parserVersion, 1);
  assert.equal(legacySource.continuation, '',
    'v2 activation must not update the retired rich-row projection source');
  assert.equal(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name LIKE 'session_message_rows%' LIMIT 1",
  ).get(), undefined);
  assert.ok(operations > 20 && operations < 100);
  closeDb();
});

test('source growth during verification cannot activate stale EOF facts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-v2-growth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  const db = openDb(path.join(dir, 'task-manager.db'));
  t.after(closeDb);
  const sourcePath = path.join(dir, 'growth.jsonl');
  fs.writeFileSync(sourcePath, 'initial\n');
  const sessionId = 'growth-session';
  let appended = false;
  const result = await migrateMemdaHistorySessionV2({
    db,
    sessionId,
    sourceId: `memda:${sessionId}`,
    filePath: sourcePath,
    parserVersion: 2,
    owner: 'growth-worker',
    maxBytes: CHUNK,
    readDelta: async ({ filePath }) => ({
      status: 'delta',
      messages: [makeItem(sessionId, 0)],
      removedMessages: [],
      checkpoint: { version: 1, consumedBytes: fs.statSync(filePath).size },
      hasMore: false,
      fileSize: fs.statSync(filePath).size,
      bytesRead: fs.statSync(filePath).size,
    }),
    mapMessages: (messages) => messages,
    beforeVerify: () => {
      fs.appendFileSync(sourcePath, 'grew\n');
      appended = true;
    },
    nowMs: 1_700_000_200_000,
  });
  assert.equal(appended, true);
  assert.notEqual(result.state, 'active');
  assert.equal(getMemdaHistoryCutoverV2(db, sessionId).state, 'migrating');
});

test('inode replacement during migration starts the new generation from a fresh checkpoint', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-v2-replaced-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  const db = openDb(path.join(dir, 'task-manager.db'));
  t.after(closeDb);
  const sourcePath = path.join(dir, 'replaced.jsonl');
  const replacementPath = path.join(dir, 'replacement.jsonl');
  const sessionId = 'replaced-session';
  const sourceId = `memda:${sessionId}`;
  const source = Array.from({ length: 12 }, (_, index) => JSON.stringify({
    type: 'user',
    provider: 'memda',
    version: 'memda-jsonl-v1',
    sessionId,
    uuid: `message-${index}`,
    timestamp: new Date(1_700_000_000_000 + index).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: `prompt ${index}` }] },
  })).join('\n') + '\n';
  fs.writeFileSync(sourcePath, source);

  const first = await migrateMemdaHistorySessionV2({
    db, sessionId, sourceId, filePath: sourcePath, parserVersion: 2,
    owner: 'replacement-worker', maxBytes: 256, nowMs: 1_700_000_225_000,
  });
  const firstState = getMemdaHistoryCutoverV2(db, sessionId);
  assert.equal(first.state, 'migrating');
  assert.equal(firstState.importByteOffset, 256);
  const firstGeneration = firstState.importGeneration;

  fs.writeFileSync(replacementPath, source + JSON.stringify({
    type: 'user',
    provider: 'memda',
    version: 'memda-jsonl-v1',
    sessionId,
    uuid: 'message-after-replacement',
    timestamp: new Date(1_700_000_000_100).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: 'prompt after replacement' }] },
  }) + '\n');
  fs.renameSync(replacementPath, sourcePath);

  const second = await migrateMemdaHistorySessionV2({
    db, sessionId, sourceId, filePath: sourcePath, parserVersion: 2,
    owner: 'replacement-worker', maxBytes: 256, nowMs: 1_700_000_225_001,
  });
  const secondState = getMemdaHistoryCutoverV2(db, sessionId);
  assert.equal(second.state, 'migrating');
  assert.equal(secondState.importGeneration, firstGeneration + 1);
  assert.equal(secondState.importByteOffset, 256,
    'the replacement source must be read from byte zero with its own file identity');
});

test('active cursor-only noop chunk is explicit progress and continues immediately', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-v2-cursor-only-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  const db = openDb(path.join(dir, 'task-manager.db'));
  t.after(closeDb);
  const sourcePath = path.join(dir, 'cursor-only.jsonl');
  fs.writeFileSync(sourcePath, Buffer.alloc(70 * 1024, 0x61));
  const sessionId = 'cursor-only-session';
  const sourceId = `memda:${sessionId}`;

  const activated = await migrateMemdaHistorySessionV2({
    db, sessionId, sourceId, filePath: sourcePath, parserVersion: 2,
    owner: 'cursor-only-worker', nowMs: 1_700_000_250_000,
    readDelta: async ({ filePath }) => ({
      status: 'delta',
      messages: [makeItem(sessionId, 0)],
      removedMessages: [],
      checkpoint: { version: 1, consumedBytes: fs.statSync(filePath).size, fold: {} },
      hasMore: false,
      fileSize: fs.statSync(filePath).size,
      bytesRead: fs.statSync(filePath).size,
    }),
    mapMessages: (messages) => messages,
  });
  assert.equal(activated.state, 'active');

  const previousOffset = getConversationCursorV2(db, { sourceId, provider: 'memda' }).byteOffset;
  fs.appendFileSync(sourcePath, 'cursor-only-tail\n');
  const cursorOnly = await migrateMemdaHistorySessionV2({
    db, sessionId, sourceId, filePath: sourcePath, parserVersion: 2,
    owner: 'cursor-only-worker', nowMs: 1_700_000_250_001,
    readDelta: async ({ filePath, checkpoint }) => ({
      status: 'delta',
      messages: [],
      removedMessages: [],
      checkpoint: { ...checkpoint, version: 1, consumedBytes: previousOffset + 1 },
      hasMore: true,
      fileSize: fs.statSync(filePath).size,
      bytesRead: 1,
    }),
    mapMessages: (messages) => messages,
  });
  assert.equal(cursorOnly.action, 'noop');
  assert.equal(cursorOnly.hasMore, true);
  assert.equal(cursorOnly.bytesRead, 1);
  assert.equal(cursorOnly.disposition, 'continue_now');
  assert.equal(cursorOnly.errorCode, '');
  assert.equal(getConversationCursorV2(db, { sourceId, provider: 'memda' }).byteOffset,
    previousOffset + 1, 'cursor progress is durably committed even without visible rows');
});

test('active append atomically supersedes a parser-removed provisional final', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-v2-supersession-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  const db = openDb(path.join(dir, 'task-manager.db'));
  t.after(closeDb);
  const sourcePath = path.join(dir, 'supersession.jsonl');
  fs.writeFileSync(sourcePath, Buffer.alloc(70 * 1024, 0x61));
  const sessionId = 'supersession-session';
  const sourceId = `memda:${sessionId}`;
  const provisional = makeItem(sessionId, 1);
  provisional.stableKey = 'provisional-final';
  provisional.text = 'The answer is streaming.';

  const activated = await migrateMemdaHistorySessionV2({
    db, sessionId, sourceId, filePath: sourcePath, parserVersion: 2,
    owner: 'supersession-worker', nowMs: 1_700_000_260_000,
    readDelta: async ({ filePath }) => ({
      status: 'delta', messages: [provisional], removedMessages: [],
      checkpoint: { version: 1, consumedBytes: fs.statSync(filePath).size, fold: {} },
      hasMore: false, fileSize: fs.statSync(filePath).size,
      bytesRead: fs.statSync(filePath).size,
    }),
    mapMessages: (messages) => messages,
  });
  assert.equal(activated.state, 'active');

  fs.appendFileSync(sourcePath, 'canonical\n');
  const canonical = makeItem(sessionId, 3);
  canonical.stableKey = 'canonical-final';
  canonical.text = 'The answer is streaming. It is now complete.';
  const appended = await migrateMemdaHistorySessionV2({
    db, sessionId, sourceId, filePath: sourcePath, parserVersion: 2,
    owner: 'supersession-worker', nowMs: 1_700_000_260_001,
    readDelta: async ({ filePath }) => ({
      status: 'delta', messages: [canonical], removedMessages: [provisional],
      checkpoint: { version: 1, consumedBytes: fs.statSync(filePath).size, fold: {} },
      hasMore: false, fileSize: fs.statSync(filePath).size, bytesRead: 10,
    }),
    mapMessages: (messages) => messages,
  });

  assert.equal(appended.action, 'append');
  assert.deepEqual(db.prepare(`SELECT p.stable_key
      FROM conversation_item_placement_v2 p
      WHERE p.session_id=? AND p.visible=1 ORDER BY p.position_key`).all(sessionId), [
    { stable_key: 'canonical-final' },
  ]);
  assert.deepEqual(db.prepare(`SELECT stable_key,visible FROM conversation_item_placement_v2
      WHERE session_id=? ORDER BY stable_key`).all(sessionId), [
    { stable_key: 'canonical-final', visible: 1 },
    { stable_key: 'provisional-final', visible: 0 },
  ]);
});

test('an unpersistable parser checkpoint fails with bounded retry state instead of hot-looping', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-v2-checkpoint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  const db = openDb(path.join(dir, 'task-manager.db'));
  t.after(closeDb);
  const sourcePath = path.join(dir, 'checkpoint.jsonl');
  fs.writeFileSync(sourcePath, '{"type":"session"}\n');
  const sessionId = 'oversized-checkpoint-session';
  const nowMs = 1_700_000_300_000;

  const first = await migrateMemdaHistorySessionV2({
    db,
    sessionId,
    sourceId: `memda:${sessionId}`,
    filePath: sourcePath,
    parserVersion: 2,
    owner: 'checkpoint-worker',
    nowMs,
    readDelta: async () => ({
      status: 'delta',
      messages: [],
      removedMessages: [],
      checkpoint: {
        version: 1,
        consumedBytes: fs.statSync(sourcePath).size,
        fold: { pendingAssistantText: 'x'.repeat(1024 * 1024 + 1) },
      },
      hasMore: false,
      fileSize: fs.statSync(sourcePath).size,
      bytesRead: fs.statSync(sourcePath).size,
    }),
    mapMessages: (messages) => messages,
  });
  assert.equal(first.state, 'failed');
  assert.equal(first.action, 'retry_scheduled');
  assert.equal(first.errorCode, 'checkpoint_too_large');

  const failed = getMemdaHistoryCutoverV2(db, sessionId);
  assert.equal(failed.leaseOwner, '');
  assert.ok(failed.nextRetryAtMs > nowMs);
  const second = await migrateMemdaHistorySessionV2({
    db,
    sessionId,
    sourceId: `memda:${sessionId}`,
    filePath: sourcePath,
    parserVersion: 2,
    owner: 'checkpoint-worker',
    nowMs: nowMs + 1000,
    readDelta: async () => assert.fail('backoff must not parse before nextRetryAtMs'),
  });
  assert.equal(second.action, 'retry_backoff');
  assert.equal(second.state, 'failed');
  assert.equal(getMemdaHistoryCutoverV2(db, sessionId).leaseOwner, '');

  const retryNow = failed.nextRetryAtMs;
  const third = await migrateMemdaHistorySessionV2({
    db,
    sessionId,
    sourceId: `memda:${sessionId}`,
    filePath: sourcePath,
    parserVersion: 2,
    owner: 'checkpoint-worker',
    nowMs: retryNow,
    readDelta: async () => ({
      status: 'delta',
      messages: [],
      removedMessages: [],
      checkpoint: {
        version: 1,
        consumedBytes: fs.statSync(sourcePath).size,
        fold: { pendingAssistantText: 'x'.repeat(1024 * 1024 + 1) },
      },
      hasMore: false,
      fileSize: fs.statSync(sourcePath).size,
      bytesRead: 0,
    }),
    mapMessages: (messages) => messages,
  });
  assert.equal(third.action, 'retry_scheduled');
  assert.ok(third.retryAtMs - retryNow > failed.nextRetryAtMs - nowMs);
});

// ---------------------------------------------------------------------------------------------
// The REAL import path — no
// readDelta/mapMessages override — must also give the v2 lane reasoning + terminal-notice
// parity, not just lib/jsonl-conversation-parser.js's read-time hydration. Confirmed call graph:
// migrateMemdaHistorySessionV2's default mapMessages (_defaultMapMessages) commits
// foldMemdaIncrementalDelta's (lib/memda-ctm-history.js) output through
// expandMemdaFoldMessagesForDurable (lib/memda-jsonl-reasoning-fold.js) before
// messagesToDurableItems — the fold carries reasoning in metadata.turnSegments[] and a turn's
// outcome in metadata.terminal, neither of which conversation-provider-adapters.js reads on its
// own.
test('the real (unmocked) import of the fixture gives the v2 lane one assistant_reasoning row and one failed-turn notice, each sharing its turn\'s user_prompt turn_id', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-v2-fx7-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'task-manager.db');
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  const db = openDb(dbPath);
  t.after(closeDb);

  const filePath = path.join(dir, 'session.jsonl');
  fs.copyFileSync(
    path.join(__dirname, '../tests/fixtures/memda-session-view-truth/session.jsonl'),
    filePath,
  );
  const sessionId = 'fx7-fixture-session';
  const sourceId = `memda:${sessionId}`;
  const base = {
    db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'fx7-worker', maxBytes: 2 * 1024 * 1024,
  };

  let result = { hasMore: true };
  for (let i = 0; i < 20 && result.hasMore; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    result = await migrateMemdaHistorySessionV2({ ...base, nowMs: 1_700_000_600_000 + i * 10_000 });
  }
  assert.equal(getMemdaHistoryCutoverV2(db, sessionId).state, 'active', `import must activate; last action=${result.action} error=${result.errorCode}`);

  const rows = db.prepare(`
    SELECT i.stable_key,i.turn_id,i.kind,i.text,p.position_key
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1
     ORDER BY p.position_key
  `).all(sessionId);
  assert.ok(rows.length > 0, 'expected the fixture to commit at least one row');

  const userPrompts = rows.filter((r) => r.kind === 'user_prompt');
  assert.equal(userPrompts.length, 2, 'the fixture has two user prompts (turn A, turn B)');
  const [turnAPrompt, turnBPrompt] = userPrompts;

  const reasoningRows = rows.filter((r) => r.kind === 'assistant_reasoning');
  assert.equal(reasoningRows.length, 1, 'the 6 coalesced reasoning deltas for turn B must commit as ONE row');
  assert.match(reasoningRows[0].text, /fixture reasoning delta 1.*fixture reasoning delta 6/s);
  assert.equal(reasoningRows[0].turn_id, turnBPrompt.turn_id, 'the reasoning row must share turn B\'s user_prompt turn_id');
  assert.ok(reasoningRows[0].position_key > turnBPrompt.position_key, 'reasoning must be positioned within turn B, after its prompt');

  const noticeRows = rows.filter((r) => r.kind === 'assistant_progress_summary' && r.text.startsWith('[Memda failed]'));
  assert.equal(noticeRows.length, 1, 'the non-completed (failed) turn_terminal for turn A must commit as ONE notice row; the completed one for turn B must not');
  assert.equal(noticeRows[0].turn_id, turnAPrompt.turn_id, 'the notice row must share turn A\'s user_prompt turn_id');
  assert.ok(noticeRows[0].position_key > turnAPrompt.position_key, 'the notice must be positioned within turn A, after its prompt');
  assert.ok(noticeRows[0].position_key < turnBPrompt.position_key, 'the notice must close turn A before turn B opens');
});

// ---------------------------------------------------------------------------------------------
// The SAME fixture import
// above proves the stored row carries the raw `[Reasoning]...`/`[Memda failed]...` label text.
// This test proves the READ boundary strips it — served through the canonical
// `getMessagesArray` path — while the stored row is untouched (byte-identical before/after).
test('getMessagesArray serves stripped reasoning + terminal text; storage is byte-identical', async (t) => {
  const smp = require('../lib/session-messages-page');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-history-v2-fx0-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'task-manager.db');
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  const db = openDb(dbPath);
  t.after(closeDb);

  const filePath = path.join(dir, 'session.jsonl');
  fs.copyFileSync(
    path.join(__dirname, '../tests/fixtures/memda-session-view-truth/session.jsonl'),
    filePath,
  );
  const sessionId = 'fx0-fixture-session';
  const sourceId = `memda:${sessionId}`;
  const base = {
    db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'fx0-worker', maxBytes: 2 * 1024 * 1024,
  };

  let result = { hasMore: true };
  for (let i = 0; i < 20 && result.hasMore; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    result = await migrateMemdaHistorySessionV2({ ...base, nowMs: 1_700_000_600_000 + i * 10_000 });
  }
  assert.equal(getMemdaHistoryCutoverV2(db, sessionId).state, 'active', `import must activate; last action=${result.action} error=${result.errorCode}`);

  const storedBefore = db.prepare(`
    SELECT stable_key, text FROM conversation_text_items_v2 WHERE session_id=? ORDER BY stable_key
  `).all(sessionId);

  const messages = smp.getMessagesArray(db, { sessionId });

  const reasoningMessage = messages.find((m) => m.kind === 'assistant_reasoning');
  assert.ok(reasoningMessage, 'expected a served assistant_reasoning row');
  assert.doesNotMatch(reasoningMessage.text, /^\[Reasoning\]/, 'served text has the label stripped');
  assert.match(reasoningMessage.text, /fixture reasoning delta 1.*fixture reasoning delta 6/s);
  assert.equal(reasoningMessage.metadata.reasoning.redacted, false, 'redacted:false for a plain reasoning body');

  const noticeMessage = messages.find((m) => m.kind === 'assistant_progress_summary'
    && m.metadata && m.metadata.terminal && m.metadata.terminal.status === 'failed');
  assert.ok(noticeMessage, 'expected a served [Memda failed] terminal notice');
  assert.equal(noticeMessage.text, 'Brain query service unavailable', 'served text is the message only, label stripped');
  assert.deepEqual(noticeMessage.metadata.terminal, { status: 'failed', message: 'Brain query service unavailable' }, 'served metadata carries the terminal failure detail');

  const storedAfter = db.prepare(`
    SELECT stable_key, text FROM conversation_text_items_v2 WHERE session_id=? ORDER BY stable_key
  `).all(sessionId);
  assert.deepEqual(storedAfter, storedBefore, 'the stored row text is byte-identical before and after the read');
});

test('expandMemdaFoldMessagesForDurable is pure (no input mutation) and expands removals identically to forward messages', () => {
  const { expandMemdaFoldMessagesForDurable } = require('../lib/memda-jsonl-reasoning-fold');
  const host = {
    role: 'assistant',
    text: 'the answer',
    timestamp: 5000,
    parentUuid: 'p1',
    metadata: {
      turnId: 'turn-1',
      turnSegments: [
        { kind: 'reasoning', text: 'thought one', messageId: 'm1', sectionId: 's1', visibility: 'raw', timestamp: 4000 },
        { kind: 'reasoning_state', text: '', messageId: 'm2', sectionId: 's2', visibility: 'redacted' },
        { kind: 'narration', text: 'not reasoning, must pass through untouched' },
      ],
      terminal: { status: 'failed', message: 'boom' },
    },
  };
  const before = JSON.parse(JSON.stringify(host));
  const forward = expandMemdaFoldMessagesForDurable([host]);
  assert.deepEqual(host, before, 'the input message must never be mutated');
  assert.equal(forward.length, 4, 'raw reasoning + redacted reasoning_state + host + terminal notice');
  assert.match(forward[0].text, /thought one/);
  assert.equal(forward[0].metadata.turnId, 'turn-1');
  assert.equal(forward[0].parentUuid, 'p1');
  assert.match(forward[1].text, /Reasoning redacted/);
  assert.equal(forward[2], host, 'the host message passes through unchanged (same reference)');
  assert.equal(forward[3].text, '[Memda failed] boom');
  assert.equal(forward[3].metadata.turnId, 'turn-1');

  // Removal symmetry: the SAME function applied to a "removed" copy of the host expands to the
  // same shape/count (deterministic), so a retraction removes every row forward admission made.
  const removed = expandMemdaFoldMessagesForDurable([host]);
  assert.deepEqual(removed.map((m) => m.text), forward.map((m) => m.text));

  // Pass-through: a message with no turnSegments/terminal is untouched, same array length.
  const plain = { role: 'user', text: 'hi', metadata: { turnId: 'turn-2' } };
  assert.deepEqual(expandMemdaFoldMessagesForDurable([plain]), [plain]);
});

// ---------------------------------------------------------------------------------------------
// A chunk boundary inside
// an open Memda turn makes the fold emit an EOF-provisional completed-turn row and re-key it in
// the next chunk; both expand to the SAME synthetic reasoning item, so one batch carries that key
// as a removal AND an add. Add wins; the import result must not depend on where a chunk ends.
function _boundaryTranscript() {
  const SID = 'memda-boundary-session';
  const records = [];
  const rec = (name, value) => records.push({ name, line: `${JSON.stringify({ provider: 'memda', sessionId: SID, ...value })}\n` });
  const at = (n) => new Date(Date.UTC(2026, 9, 1, 10, 0, n)).toISOString();
  rec('user1', { type: 'user', uuid: 'u1', timestamp: at(0), content: 'first question' });
  rec('assistant1', { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: at(1), content: 'first answer', model: 'claude-opus-5' });
  rec('user2', { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: at(10), content: 'second question needing tools' });
  for (let i = 0; i < 3; i += 1) {
    rec(`text${i}`, {
      type: 'memda_part', partType: 'text', uuid: `text-${i}`, parentUuid: 'u2', timestamp: at(11 + i),
      data: { messageId: 'am-2', text: `Narration chunk ${i} that is deliberately long enough to stream. `.repeat(3) },
    });
  }
  rec('reasoning', {
    type: 'memda_part', partType: 'reasoning', uuid: 'reason-1', parentUuid: 'u2', timestamp: at(15),
    data: { messageId: 'am-2', sectionId: 's1', text: 'Reasoning that must survive any chunk alignment.', visibility: 'raw', availability: 'enabled' },
  });
  for (let i = 0; i < 3; i += 1) {
    rec(`tool${i}`, {
      type: 'memda_part', partType: 'tool', uuid: `tool-${i}`, parentUuid: 'u2', timestamp: at(16 + i),
      data: { id: 'tc-1', name: 'run_shell', state: 'input_delta', inputDelta: `{"command":"echo ${i}` },
    });
  }
  rec('assistantFinal', {
    type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: at(30),
    content: 'second answer after the tools finished', model: 'claude-opus-5',
  });
  let offset = 0;
  const offsets = {};
  for (const r of records) { offsets[r.name] = offset; offset += Buffer.byteLength(r.line); }
  return { sessionId: SID, text: records.map((r) => r.line).join(''), offsets, size: offset };
}

async function _importWithFirstPassBoundary(t, boundary, label) {
  const tx = _boundaryTranscript();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memda-boundary-${label}-`));
  const dbPath = path.join(dir, 'task-manager.db');
  tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
  const db = openDb(dbPath);
  try {
    const filePath = path.join(dir, 'session.jsonl');
    fs.writeFileSync(filePath, tx.text);
    const base = { db, sessionId: tx.sessionId, sourceId: `memda:${tx.sessionId}`, filePath, parserVersion: 1, owner: 'boundary-worker' };
    const results = [];
    let result = { hasMore: true };
    for (let i = 0; i < 12 && result.hasMore; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      result = await migrateMemdaHistorySessionV2({
        ...base, nowMs: 1_700_000_600_000 + i * 10_000, ...(i === 0 ? { maxBytes: boundary } : {}),
      });
      results.push(result);
    }
    assert.equal(getMemdaHistoryCutoverV2(db, tx.sessionId).state, 'active', `import must activate; last action=${result.action} error=${result.errorCode}`);
    const rows = db.prepare(`
      SELECT i.kind,i.text,p.position_key
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=? AND p.visible=1
       ORDER BY p.position_key,i.kind,i.text
    `).all(tx.sessionId);
    return { tx, results, rows };
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The per-chunk source ordinal inside position_key (`:source:<8>:<20 digits>:`) counts messages
// emitted per fold pass, so it legitimately shifts with chunking (the fold is out of scope);
// kind, text, timestamp/hash segments and row order must not.
function _maskOrdinal(rows) {
  return rows.map((r) => ({ ...r, position_key: r.position_key.replace(/(:source:\d{8}:)\d{20}:/, '$1#:') }));
}

function _assertBoundaryRows(rows, results) {
  assert.equal(rows.filter((r) => r.kind === 'assistant_reasoning').length, 1, 'exactly one reasoning row for the tool turn');
  for (const answer of ['first answer', 'second answer after the tools finished']) {
    assert.equal(rows.filter((r) => r.kind === 'assistant_final' && r.text === answer).length, 1, `exactly one final row for "${answer}"`);
  }
  assert.equal(rows.filter((r) => r.kind === 'user_prompt').length, 2, 'both prompts present once');
  assert.ok(results.every((r) => r.state !== undefined), 'no pass threw');
}

test('a chunk boundary inside an open turn re-places the reasoning row instead of throwing add-and-remove', async (t) => {
  const probe = _boundaryTranscript();
  const boundary = probe.offsets.tool0 + 10;
  const { tx, results, rows } = await _importWithFirstPassBoundary(t, boundary, 'fa0e');
  assert.ok(results[0].byteOffset > tx.offsets.reasoning && results[0].byteOffset < tx.offsets.assistantFinal,
    `first pass must end inside the open turn (byteOffset=${results[0].byteOffset})`);
  assert.equal(results[0].action, 'stage');
  _assertBoundaryRows(rows, results);
  assert.ok(results.some((r) => r.replacedRemovals >= 1), `some step must report replacedRemovals>=1: ${JSON.stringify(results.map((r) => [r.action, r.replacedRemovals]))}`);
});

test('META: the stored rows do not depend on where the first chunk ends', async (t) => {
  const probe = _boundaryTranscript();
  const lo = Math.max(1, probe.offsets.text2 - 2048);
  const hi = Math.min(probe.size - 1, probe.offsets.assistantFinal + 2048);
  const step = Math.max(64, Math.ceil((hi - lo) / 80));
  let reference = null;
  let count = 0;
  let replaced = 0;
  for (let boundary = lo; boundary <= hi; boundary += step) {
    // eslint-disable-next-line no-await-in-loop
    const { results, rows } = await _importWithFirstPassBoundary(t, boundary, `fa0f-${boundary}`);
    _assertBoundaryRows(rows, results);
    if (results.some((r) => r.replacedRemovals >= 1)) replaced += 1;
    if (reference === null) reference = rows;
    else assert.deepEqual(_maskOrdinal(rows), _maskOrdinal(reference), `rows differ at first-chunk boundary ${boundary}`);
    count += 1;
  }
  assert.ok(count >= 2, 'the sweep covers more than one boundary');
  assert.ok(replaced >= 1, 'at least one boundary in the sweep exercises add-wins');
  console.error(`swept ${count} boundaries, step ${step}, ${replaced} exercised replacedRemovals`);
});
