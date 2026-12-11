'use strict';

// A window that ends MID-LINE carries the incomplete line in checkpoint.partialTailBase64,
// and a single line larger than memda-history-cutover-v2's hard checkpoint envelope can
// therefore NEVER be persisted as a partial tail — a by-construction dead end no retry or
// compaction ladder can escape: the import dies checkpoint_too_large, then
// checkpoint_too_large_stuck.
//
// The invariant this file pins: when a read window ends inside a LARGE partial line and more
// source bytes exist, the reader extends the window through that line's newline so the line is
// folded now instead of being carried as checkpoint state.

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
const { readMemdaIncrementalDelta } = require('../lib/memda-incremental-import');

function openDb(dbPath) {
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  return db;
}

function line(obj) { return `${JSON.stringify(obj)}\n`; }

// ~padBytes of small, real memda rows, then one giant context_snapshot-shaped line, then a tail row.
function buildGiantLineFixture(padBytes, giantBytes) {
  let out = line({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1_700_000_000_000, content: 'go' });
  let i = 0;
  while (Buffer.byteLength(out) < padBytes) {
    out += line({
      type: 'memda_part', partType: 'text', timestamp: 1_700_000_000_100 + i,
      uuid: `tx-${i}`, parentUuid: 'u1', data: { messageId: 'msg-open', text: '0123456789 ' },
    });
    i += 1;
  }
  const filler = 'x'.repeat(Math.max(1, giantBytes - 200));
  out += line({
    type: 'memda_part', partType: 'context_snapshot', timestamp: 1_700_000_001_000,
    uuid: 'giant-1', parentUuid: 'u1', data: { blob: filler },
  });
  out += line({
    type: 'memda_part', partType: 'text', timestamp: 1_700_000_002_000,
    uuid: 'after-giant', parentUuid: 'u1', data: { messageId: 'msg-open', text: 'after the giant line' },
  });
  return out;
}

test('a window ending inside a large partial line extends through its newline (reader level)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-giant-line-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session.jsonl');
  // ~32 KiB of small lines, then a 300 KiB line; a 192 KiB window ends deep inside the giant
  // with a ~160 KiB partial tail — comfortably above the 128 KiB extension threshold.
  fs.writeFileSync(filePath, buildGiantLineFixture(32 * 1024, 300 * 1024));
  const size = fs.statSync(filePath).size;

  const first = await readMemdaIncrementalDelta({
    filePath, checkpoint: null, maxBytes: 192 * 1024, capturedSize: size,
  });
  assert.equal(first.status, 'delta');
  assert.equal(String(first.checkpoint.partialTailBase64 || ''), '',
    'the large straddling line must be completed within the pass, not carried as a partial tail');
  assert.ok(Number(first.checkpoint.consumedBytes) > 32 * 1024 + 300 * 1024,
    'the committed window must cover the whole giant line');
});

test('a small partial tail keeps the bounded-window behavior (no extension)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-giant-line-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, buildGiantLineFixture(256 * 1024, 1024));
  const size = fs.statSync(filePath).size;

  const first = await readMemdaIncrementalDelta({
    filePath, checkpoint: null, maxBytes: 64 * 1024, capturedSize: size,
  });
  assert.equal(first.status, 'delta');
  assert.ok(Number(first.checkpoint.consumedBytes) <= 64 * 1024 + 4096,
    'ordinary windows must stay bounded near maxBytes — extension is only for large partial lines');
});

test('end-to-end: a 1.2 MiB line straddling a 2 MiB window imports instead of dying checkpoint_too_large_stuck', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-giant-line-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session.jsonl');
  // Many small lines, then a line that starts before and ends after the first window
  // boundary — an oversized context_snapshot that straddles the boundary.
  fs.writeFileSync(filePath, buildGiantLineFixture(1536 * 1024, 1228 * 1024));
  const db = openDb(path.join(dir, 'db.sqlite'));
  t.after(() => db.close());
  const sessionId = 'giant-line-session';
  const sourceId = `memda:${sessionId}`;
  const base = {
    db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'giant-line-worker',
    maxBytes: 2 * 1024 * 1024,
  };

  let result = { hasMore: true };
  for (let i = 0; i < 50 && result.hasMore; i += 1) {
    result = await migrateMemdaHistorySessionV2({ ...base, nowMs: 1_700_000_500_000 + i * 10_000 });
    assert.notEqual(result.errorCode, 'checkpoint_too_large_stuck',
      'the giant straddling line must never wedge the import');
  }
  assert.equal(result.action, 'activate', `import must finish; last action=${result.action} error=${result.errorCode}`);
  assert.equal(getMemdaHistoryCutoverV2(db, sessionId).state, 'active');
});
