'use strict';

// A cutover row can sit in state=migrating with a
// resumable checkpoint whose fileIdentity carries a STALE st_dev (the device inode changed, as
// macOS does not keep st_dev stable across reboots). Every scheduler pass resumes that checkpoint
// (the source fingerprint still matched), readMemdaIncrementalDelta refused it with
// reset-required/source-identity-changed, and migrateMemdaHistorySessionV2 THREW
// parser_reset_required — recording nothing on the
// cutover row. The attempt_count never moved, the livelock breaker never fired, and the source
// stayed unimported forever ("Some messages are unavailable" in the CTM conversation tab).
//
// The invariant this file pins: when the parser proves a RESUMED checkpoint can no longer
// describe the live source, the migrator must discard that checkpoint and start a fresh import
// generation from byte 0 — never re-trust it on the next pass.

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

function jsonl(lines) {
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

function buildFixture(deltaCount) {
  const lines = [
    { type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1_700_000_000_000, content: 'go' },
  ];
  for (let i = 0; i < deltaCount; i += 1) {
    lines.push({
      type: 'memda_part',
      partType: 'text',
      timestamp: 1_700_000_000_000 + i,
      uuid: `tx-${i}`,
      parentUuid: 'u1',
      data: { messageId: 'msg-open-turn', text: '0123456789 ' },
    });
  }
  return jsonl(lines);
}

test('a resumed checkpoint the parser refuses is discarded, not re-thrown forever', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-migrator-poisoned-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, buildFixture(400));
  const db = openDb(path.join(dir, 'db.sqlite'));
  t.after(() => db.close());
  const sessionId = 'poisoned-checkpoint-session';
  const sourceId = `memda:${sessionId}`;
  const base = {
    db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'poisoned-worker',
    maxBytes: 4096,
  };

  // Pass 1: a normal partial pass — stages a chunk, leaves state=migrating with a real
  // resumable checkpoint (consumedBytes > 0).
  const first = await migrateMemdaHistorySessionV2({ ...base, nowMs: 1_700_000_500_000 });
  assert.equal(first.state, 'migrating');
  let cutover = getMemdaHistoryCutoverV2(db, sessionId);
  const checkpoint = JSON.parse(JSON.stringify(cutover.importCheckpoint));
  assert.ok(Number(checkpoint.consumedBytes) > 0, 'pass 1 must leave a resumable checkpoint');
  const generationBefore = cutover.importGeneration;

  // Poison the checkpoint: same file, same bytes, but the
  // recorded file identity no longer matches (st_dev drifted across a reboot).
  checkpoint.fileIdentity = '999999999:123456789';
  db.prepare('UPDATE conversation_session_cutover_v2 SET import_checkpoint_json=? WHERE session_id=?')
    .run(JSON.stringify(checkpoint), sessionId);

  // Pass 2: pre-fix this THREW parser_reset_required without touching the cutover row, so every
  // later pass resumed the same poisoned checkpoint — the permanent livelock. Post-fix it must
  // return (not throw), discard the checkpoint, and arm a fresh generation at byte 0.
  const second = await migrateMemdaHistorySessionV2({ ...base, nowMs: 1_700_000_500_100 });
  assert.equal(second.action, 'checkpoint_reset',
    'the parser-refused resumed checkpoint must be discarded, not re-trusted or thrown');
  assert.equal(second.hasMore, true);
  cutover = getMemdaHistoryCutoverV2(db, sessionId);
  assert.ok(cutover.importGeneration > generationBefore,
    'a fresh import generation must supersede the poisoned checkpoint');
  assert.equal(cutover.importByteOffset, 0);
  assert.ok(!Number(cutover.importCheckpoint?.consumedBytes),
    'the poisoned checkpoint must be gone');

  // Drain: the re-import from byte 0 must actually complete — the whole point of the reset.
  let result = second;
  for (let i = 0; i < 200 && result.hasMore; i += 1) {
    result = await migrateMemdaHistorySessionV2({ ...base, nowMs: 1_700_000_500_200 + i });
  }
  assert.equal(result.action, 'activate', `import must finish; last action=${result.action}`);
  assert.equal(getMemdaHistoryCutoverV2(db, sessionId).state, 'active');
});

test('a fresh (byte-0) pass that still cannot parse keeps the loud parser_reset_required failure', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-migrator-poisoned-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, buildFixture(10));
  const db = openDb(path.join(dir, 'db.sqlite'));
  t.after(() => db.close());
  const sessionId = 'fresh-reset-session';
  const sourceId = `memda:${sessionId}`;

  // A reader that refuses even a fresh checkpoint (nothing to discard → resetting cannot help).
  const alwaysReset = async () => ({
    status: 'reset-required', resetReason: 'unit-forced', bytesRead: 0,
    messages: [], removedMessages: [], checkpoint: null, hasMore: true,
  });

  await assert.rejects(
    migrateMemdaHistorySessionV2({
      db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'fresh-reset-worker',
      maxBytes: 4096, nowMs: 1_700_000_600_000, readDelta: alwaysReset,
    }),
    /parser requested a reset/,
    'with no resumed checkpoint to discard, the failure must stay loud',
  );
});
