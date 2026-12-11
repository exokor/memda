'use strict';

// lib/memda-history-migrator-v2.js used to re-fingerprint the source JSONL AFTER parsing and bail
// WITHOUT COMMITTING when that fingerprint changed. Because the old fingerprint's prefix window
// was derived from the LIVE file size at re-check time (min(64 KiB, live stat.size)), a file that
// merely grew past the 64 KiB threshold between the pre-parse capture and the post-parse re-check
// flipped the digest even though byte 0..capturedSize-1 never changed — so an append-only Memda
// session log could discard a fully-parsed window on (almost) every pass and its byte cursor
// would never advance.
//
// The fix: capture `capturedSize` at open time and re-check PREFIX STABILITY against that captured
// size, not the live size — bailing only on real truncation or a rewrite of the captured prefix
// bytes. Growth beyond capturedSize is normal and must commit.
//
// Every test here uses the REAL parser (readMemdaIncrementalDelta -> foldMemdaIncrementalDelta),
// not a stub, because the bug lived in the fingerprint helper's own prefix-window derivation.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  ensureConversationStoreV2,
  getConversationCursorV2,
} = require('../lib/conversation-store-v2');
const {
  ensureMemdaHistoryCutoverV2,
  getMemdaHistoryCutoverV2,
} = require('../lib/memda-history-cutover-v2');
const { migrateMemdaHistorySessionV2 } = require('../lib/memda-history-migrator-v2');
const { readMemdaIncrementalDelta } = require('../lib/memda-incremental-import');

const MAX_FINGERPRINT_PREFIX_BYTES = 64 * 1024;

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

// Mirrors tests/wp5-memda-import-liveness.test.js's fixture shape: one user prompt, then an open
// (never-closed) turn made of many small text-part deltas. Real, parseable memda jsonl whose byte
// size we can size precisely via deltaCount.
function buildOpenTurnFixture(deltaCount, textPadding = '0123456789 ') {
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
      data: { messageId: 'msg-open-turn', text: textPadding },
    });
  }
  return jsonl(lines);
}

function appendTurnDelta(filePath, uuid, textPadding = '0123456789 ') {
  fs.appendFileSync(filePath, `${JSON.stringify({
    type: 'memda_part',
    partType: 'text',
    timestamp: Date.now(),
    uuid,
    parentUuid: 'u1',
    data: { messageId: 'msg-open-turn', text: textPadding },
  })}\n`);
}

function tempFixtureFile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-migrator-growth-race-'));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, content);
  return { dir, filePath };
}

// Wraps the REAL reader so the file mutates (grows, shrinks, or gets rewritten) exactly between
// the parse read and the migrator's own post-parse re-check — the seam that exercises the
// checkMemdaHistorySourcePrefixStabilityV2 guard this WP fixes.
function readDeltaThenMutate(filePath, mutate) {
  return async (options) => {
    const delta = await readMemdaIncrementalDelta(options);
    mutate();
    return delta;
  };
}

test('growth between parse and post-parse re-check still commits (byte cursor advances)', async (t) => {
  // 380 deltas keeps the initial file just under the 64 KiB fingerprint-prefix window (~60 KB);
  // this is the exact size regime where the pre-fix bug always triggered on the NEXT byte written.
  const initialContent = buildOpenTurnFixture(380);
  assert.ok(Buffer.byteLength(initialContent, 'utf8') < MAX_FINGERPRINT_PREFIX_BYTES,
    'fixture must start under the 64 KiB prefix window for this to be a meaningful regression test');
  const { dir, filePath } = tempFixtureFile(initialContent);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(path.join(dir, 'db.sqlite'));
  t.after(() => db.close());
  const sessionId = 'growth-race-session';
  const sourceId = `memda:${sessionId}`;

  const grownReadDelta = readDeltaThenMutate(filePath, () => {
    // Grow the file past the 64 KiB threshold DURING this pass, after the real parse has already
    // read the pre-growth bytes but before the migrator re-checks prefix stability.
    for (let i = 0; i < 60; i += 1) appendTurnDelta(filePath, `grow-${i}`);
  });
  assert.ok(fs.statSync(filePath).size < MAX_FINGERPRINT_PREFIX_BYTES);

  const result = await migrateMemdaHistorySessionV2({
    db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'growth-race-worker',
    maxBytes: 2 * 1024 * 1024, nowMs: 1_700_000_500_000, readDelta: grownReadDelta,
  });

  assert.ok(fs.statSync(filePath).size >= MAX_FINGERPRINT_PREFIX_BYTES,
    'the file must actually have crossed the 64 KiB prefix window for this test to be meaningful');
  // THE guard assertion: the pass must commit, not discard the parsed window as
  // source_changed. With the fix reverted, this assertion fails: action === 'source_changed' and
  // import_byte_offset stays 0.
  assert.notEqual(result.action, 'source_changed',
    'growth beyond capturedSize must not be treated as a changed source');
  const cutover = getMemdaHistoryCutoverV2(db, sessionId);
  assert.ok(cutover.importByteOffset > 0,
    `byte cursor must advance past the parsed window; got importByteOffset=${cutover.importByteOffset}`);
  assert.equal(cutover.lastErrorCode, '');
});

test('truncation during a pass still resets (source_changed fires, no false commit)', async (t) => {
  const initialContent = buildOpenTurnFixture(50);
  const { dir, filePath } = tempFixtureFile(initialContent);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(path.join(dir, 'db.sqlite'));
  t.after(() => db.close());
  const sessionId = 'truncate-session';
  const sourceId = `memda:${sessionId}`;
  const capturedSize = fs.statSync(filePath).size;

  const truncatingReadDelta = readDeltaThenMutate(filePath, () => {
    fs.truncateSync(filePath, Math.floor(capturedSize / 2));
  });

  const result = await migrateMemdaHistorySessionV2({
    db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'truncate-worker',
    maxBytes: 2 * 1024 * 1024, nowMs: 1_700_000_500_100, readDelta: truncatingReadDelta,
  });

  assert.equal(result.action, 'source_changed',
    'a real truncation below capturedSize must still be detected and reset');
  const cutover = getMemdaHistoryCutoverV2(db, sessionId);
  assert.equal(cutover.importByteOffset, 0, 'a discarded pass must never advance the byte cursor');
});

test('a same-size rewrite of the captured prefix still resets (source_changed fires)', async (t) => {
  const initialContent = buildOpenTurnFixture(50);
  const { dir, filePath } = tempFixtureFile(initialContent);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(path.join(dir, 'db.sqlite'));
  t.after(() => db.close());
  const sessionId = 'rewrite-session';
  const sourceId = `memda:${sessionId}`;
  assert.ok(fs.statSync(filePath).size < MAX_FINGERPRINT_PREFIX_BYTES,
    'the whole file must sit inside the prefix window so a byte-0 rewrite is guaranteed to matter');

  const rewritingReadDelta = readDeltaThenMutate(filePath, () => {
    // Same length, different bytes at offset 0 (inside the captured prefix window either way).
    const fd = fs.openSync(filePath, 'r+');
    try { fs.writeSync(fd, Buffer.from('{"type":"REWRITTEN"'), 0); } finally { fs.closeSync(fd); }
  });

  const result = await migrateMemdaHistorySessionV2({
    db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'rewrite-worker',
    maxBytes: 2 * 1024 * 1024, nowMs: 1_700_000_500_200, readDelta: rewritingReadDelta,
  });

  assert.equal(result.action, 'source_changed',
    'a rewrite of the captured prefix bytes must still be detected and reset even at the same size');
  const cutover = getMemdaHistoryCutoverV2(db, sessionId);
  assert.equal(cutover.importByteOffset, 0, 'a discarded pass must never advance the byte cursor');
});

test('META (abuse): a writer appending every 50ms across 5 passes never stalls the byte cursor', async (t) => {
  // 350 deltas (~55 KB) starts comfortably under the 64 KiB threshold; the background writer's
  // large-padded lines push the file across that threshold multiple times over the run, exercising
  // the exact regime the growth-race guard test isolates, but with the writer driven by a fake
  // clock: tick(200) delivers exactly the four appends a pass would see, load-independently.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { dir, filePath } = tempFixtureFile(buildOpenTurnFixture(350));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(path.join(dir, 'db.sqlite'));
  t.after(() => db.close());
  const sessionId = 'abuse-session';
  const sourceId = `memda:${sessionId}`;

  let writerIndex = 0;
  const bigPad = '0'.repeat(2000);
  const writer = setInterval(() => {
    appendTurnDelta(filePath, `abuse-${writerIndex}`, bigPad);
    writerIndex += 1;
  }, 50);
  t.after(() => clearInterval(writer));

  const byteOffsets = [];
  for (let pass = 0; pass < 5; pass += 1) {
    t.mock.timers.tick(200);
    // eslint-disable-next-line no-await-in-loop
    const result = await migrateMemdaHistorySessionV2({
      db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'abuse-worker',
      nowMs: 1_700_000_600_000 + pass * 1000,
    });
    assert.notEqual(result.action, 'source_changed',
      `pass ${pass}: a live-appending source must never be discarded as source_changed`);
    assert.notEqual(result.state, 'failed', `pass ${pass}: must not fail`);
    byteOffsets.push(result.byteOffset);
  }
  clearInterval(writer);

  assert.ok(fs.statSync(filePath).size > MAX_FINGERPRINT_PREFIX_BYTES + 350,
    'the writer must have actually crossed the 64 KiB prefix window during the run');
  for (let i = 1; i < byteOffsets.length; i += 1) {
    assert.ok(byteOffsets[i] > byteOffsets[i - 1],
      `byte cursor must strictly increase pass over pass; got ${JSON.stringify(byteOffsets)}`);
  }
});
