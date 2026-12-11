'use strict';

// Tail-first session-open import for an
// over-ceiling, already-cut-over ("active") Memda source. Enrolled memda sources normally
// import strictly head-forward, so the newest turns — the ones a session-open is FOR — arrive
// last. This covers the tail-window read+commit primitives in lib/memda-history-migrator-v2.js
// and lib/memda-history-cutover-v2.js, and the gap-marker metadata surfaced by
// lib/session-messages-page.js's getMemdaHistoryWindowV2 (via getSelectedMemdaHistoryWindow).
//
// The row-key check: the row key used everywhere here is
// stableKeyFor(provider, sessionId, turnId, sourceEventKey, kind) — a SHA-256 over fields that
// are themselves either the raw JSONL record's own embedded `uuid`/`parentUuid` (content, not
// position) or a content hash of family+timestamp+text. That is NOT a purely
// sequential/positional key, so the tail lane and the head lane independently parsing the SAME
// raw record converge on the SAME row instead of two different rows — the basis for the
// idempotent-admission assertions below.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

const line = (value) => `${JSON.stringify(value)}\n`;
// Large enough that the source clears fingerprintMemdaHistorySourceV2's 64 KiB prefix-window
// cap (lib/memda-history-migrator-v2.js MAX_FINGERPRINT_PREFIX_BYTES) BEFORE the cutover first
// activates. Once the source has already exceeded that cap at activation time, prefixSize pins
// at exactly 64 KiB forever (append-only content never rewrites those first 64 KiB), so later
// growth no longer flips the source identity fingerprint — this is the file's own stability
// invariant (see checkMemdaHistorySourcePrefixStabilityV2's header comment), not something new.
// A fixture that stayed under 64 KiB the whole time would instead force a full cold re-verify
// on every single append (still correct, just not the "over-ceiling active source" shape)
const PAD = 'x'.repeat(150);
function turn(index, parentUuid, prefix = '') {
  const userUuid = `${prefix}user-${index}`;
  const assistantUuid = `${prefix}assistant-${index}`;
  return [
    line({
      type: 'user', provider: 'memda', content: `${prefix}prompt ${index} ${PAD}`,
      timestamp: `2026-07-15T00:${String((index * 2) % 60).padStart(2, '0')}:00.000Z`,
      uuid: userUuid, parentUuid: parentUuid || null,
    }),
    line({
      type: 'assistant', provider: 'memda', content: `${prefix}answer ${index} ${PAD}`,
      timestamp: `2026-07-15T00:${String((index * 2 + 1) % 60).padStart(2, '0')}:00.000Z`,
      uuid: assistantUuid, parentUuid: userUuid,
    }),
  ].join('');
}

test('tail-first session-open import for an active over-ceiling Memda source', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-tail-first-'));
  const savedDataDir = process.env.CTM_DATA_DIR;
  const savedTailBytes = process.env.CTM_IMPORT_TAIL_BYTES;
  let db;
  try {
    process.env.CTM_DATA_DIR = dir;
    delete require.cache[require.resolve('../db')];
    delete require.cache[require.resolve('../db-owner-client')];
    delete require.cache[require.resolve('../api-prompts')];
    db = require('../db');
    const { importSessionFile } = require('../api-prompts');
    const memdaTranscript = require('../lib/memda-transcript');
    const { MEMDA_SESSION_CACHE_PARSER_VERSION } = require('../lib/memda-session-cache');
    const {
      importMemdaHistoryTailWindowV2,
      readMemdaHistoryTailWindowV2,
      migrateMemdaHistorySessionV2,
    } = require('../lib/memda-history-migrator-v2');
    const { getMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');
    const { getConversationCursorV2 } = require('../lib/conversation-store-v2');
    const { getSelectedMemdaHistoryWindow } = require('../lib/session-messages-page');

    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });

    const sessionId = 'memda-tail-first-1111-2222-3333-444444444444';
    const sourceId = `memda:${sessionId}`;
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    const meta = line({
      type: 'session_meta', provider: 'memda', sessionId, chatSessionId: sessionId,
      cwd: '/tmp/memda-tail-first', modelId: 'claude-opus-4-8', modelProvider: 'anthropic',
      timestamp: '2026-07-15T00:00:00.000Z',
    });

    // Phase 0: an initial transcript that already clears the 64 KiB fingerprint prefix window
    // (see the PAD comment above), imported to completion so the cutover reaches 'active' (the
    // state the tail-first lane operates on) with a source identity that later growth will not
    // spuriously flip.
    const INITIAL_TURNS = 160; // ~250-byte lines * 2 lines/turn => comfortably over 64 KiB total
    let initialContent = meta;
    let initialParent = null;
    for (let i = 0; i < INITIAL_TURNS; i += 1) {
      initialContent += turn(i, initialParent);
      initialParent = `assistant-${i}`;
    }
    fs.writeFileSync(filePath, initialContent);
    assert.ok(Buffer.byteLength(initialContent, 'utf8') > 64 * 1024, 'initial fixture must exceed the 64 KiB fingerprint prefix window');
    // Driven directly through migrateMemdaHistorySessionV2 (not the importSessionFile
    // wrapper, which does not forward every field of the migrator's own result) so
    // we can see the 'activate' action's own rederivedOwners field.
    const phase0Owner = `ctm-memda-history:${process.pid}`;
    let cutover = null;
    let activateDetail = null;
    for (let i = 0; i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const detail = await migrateMemdaHistorySessionV2({
        db: db.getDb(),
        sessionId,
        sourceId,
        filePath,
        owner: phase0Owner,
        parserVersion: MEMDA_SESSION_CACHE_PARSER_VERSION,
        nowMs: Date.now(),
      });
      if (detail?.action === 'activate') activateDetail = detail;
      cutover = getMemdaHistoryCutoverV2(db.getDb(), sessionId);
      if (cutover.state === 'active') break;
    }
    assert.equal(cutover.state, 'active', 'fixture must reach active cutover before the tail lane applies');
    // Activation re-derives turn ownership scoped to this session
    // and reports how many rows it touched — a number, even when it is 0.
    assert.ok(activateDetail, 'the head-forward import must reach an activate action within the retry budget');
    assert.equal(typeof activateDetail.rederivedOwners, 'number', 'activate must report rederivedOwners as a number');

    // Phase 1: grow the file a LOT without ever calling the head-forward importer again — this
    // is exactly "the newest turns arrive last" (the head lane's byte_cursor stays parked at the
    // small initial size while real backlog accumulates behind it).
    const APPENDED_TURNS = 30;
    let parentUuid = `assistant-${INITIAL_TURNS - 1}`;
    let appended = '';
    for (let i = INITIAL_TURNS; i < INITIAL_TURNS + APPENDED_TURNS; i += 1) {
      appended += turn(i, parentUuid);
      parentUuid = `assistant-${i}`;
    }
    fs.appendFileSync(filePath, appended);
    assert.ok(Buffer.byteLength(appended, 'utf8') > 4000, 'fixture backlog must be large enough to exceed a small tail window');

    // Shrink the tail window via the same env-flag idiom used (intFlag), so a modest
    // synthetic fixture — not a real 100MB file — is legitimately "over one window". Large
    // enough to hold several complete ~250-byte JSONL lines (never smaller than one line, or
    // the whole window would be "the first partial line" with nothing left to fold).
    process.env.CTM_IMPORT_TAIL_BYTES = '3000';

    const headCursorBefore = getConversationCursorV2(db.getDb(), { sourceId, provider: 'memda' });
    assert.ok(headCursorBefore.byteOffset < fs.statSync(filePath).size, 'head cursor must be behind the grown file');

    // Same owner string api-prompts.js's _importMemdaSessionFile uses (`ctm-memda-history:${pid}`)
    // so the tail-window lane and the head-forward lane driven via importSessionFile() below
    // share one migration lease instead of fighting over it — exactly as they would in the real
    // process, where both run on the same db-owner worker.
    const owner = `ctm-memda-history:${process.pid}`;
    const importOpts = {
      db: db.getDb(),
      sessionId,
      sourceId,
      filePath,
      owner,
      parserVersion: MEMDA_SESSION_CACHE_PARSER_VERSION,
    };

    // --- session-open lane imports the tail window; the newest turn is
    // queryable via the history window path. ---
    const firstAdmission = await importMemdaHistoryTailWindowV2(importOpts);
    assert.equal(firstAdmission.action, 'tail-append', 'first session-open must admit the tail window');
    assert.ok(firstAdmission.tailStartByte > headCursorBefore.byteOffset);
    assert.ok(firstAdmission.tailStartByte < fs.statSync(filePath).size);

    const firehoseDb = db.getDomainDb ? db.getDomainDb('firehose') : db.getDb();
    const windowAfterTail = getSelectedMemdaHistoryWindow(firehoseDb, { sessionId, limit: 500 });
    const newestTurnIndex = INITIAL_TURNS + APPENDED_TURNS - 1;
    const newestText = windowAfterTail.messages.some((m) => (
      String(m.text || m.content || '').includes(`answer ${newestTurnIndex} `)
    ));
    assert.ok(newestText, 'the newest (last-appended) turn must be present after the tail-window import');

    // --- idempotent admission: a second session-open while the gap is still
    // open must not re-import. ---
    const totalAfterFirst = firehoseDb.prepare(
      "SELECT COUNT(*) AS n FROM conversation_item_placement_v2 WHERE session_id=? AND visible=1",
    ).get(sessionId).n;
    const secondAdmission = await importMemdaHistoryTailWindowV2(importOpts);
    assert.equal(secondAdmission.action, 'noop');
    assert.equal(secondAdmission.reason, 'tail_window_already_open');
    const totalAfterSecond = firehoseDb.prepare(
      "SELECT COUNT(*) AS n FROM conversation_item_placement_v2 WHERE session_id=? AND visible=1",
    ).get(sessionId).n;
    assert.equal(totalAfterSecond, totalAfterFirst, 'idempotent admission must not add rows');

    // --- Gap marker present between head and tail; head lane advancing past it removes
    // it. ---
    const gapOpen = getSelectedMemdaHistoryWindow(firehoseDb, { sessionId, limit: 500 }).importGap;
    assert.ok(gapOpen, 'a gap marker must be present while the head cursor has not reached the tail window');
    assert.equal(gapOpen.kind, 'import-gap');
    assert.equal(gapOpen.startByte, headCursorBefore.byteOffset);
    assert.equal(gapOpen.endByte, firstAdmission.tailStartByte);

    // Drive the head lane forward (ordinary head-forward catch-up) until it crosses into the
    // tail window's range — the overlap case.
    let guard = 0;
    let headCursor = headCursorBefore;
    while (headCursor.byteOffset < firstAdmission.tailStartByte && guard < 100) {
      // eslint-disable-next-line no-await-in-loop
      await importSessionFile(filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY);
      headCursor = getConversationCursorV2(db.getDb(), { sourceId, provider: 'memda' });
      guard += 1;
    }
    assert.ok(headCursor.byteOffset >= firstAdmission.tailStartByte, 'head lane must catch up past the tail window start within a bounded number of passes');
    assert.equal(headCursor.byteOffset, fs.statSync(filePath).size, 'head lane must fully catch up to EOF');

    const gapClosed = getSelectedMemdaHistoryWindow(firehoseDb, { sessionId, limit: 500 }).importGap;
    assert.equal(gapClosed, null, 'the gap marker must disappear once the head cursor reaches the tail window start');

    const cutoverAfterCatchup = getMemdaHistoryCutoverV2(db.getDb(), sessionId);
    assert.equal(cutoverAfterCatchup.tailStartByte, 0, 'tail_start_byte must be cleared once the cursors meet');

    // --- Zero duplicate rows on lane overlap. ---
    const expectedRows = (INITIAL_TURNS + APPENDED_TURNS) * 2; // one user + one assistant row per turn
    const finalRows = firehoseDb.prepare(
      "SELECT COUNT(*) AS n FROM conversation_item_placement_v2 WHERE session_id=? AND visible=1",
    ).get(sessionId).n;
    assert.equal(finalRows, expectedRows, 'head lane catching up over the tail-imported range must not create duplicate rows');
    const distinctStableKeys = firehoseDb.prepare(
      "SELECT COUNT(DISTINCT stable_key) AS n FROM conversation_item_placement_v2 WHERE session_id=? AND visible=1",
    ).get(sessionId).n;
    assert.equal(distinctStableKeys, expectedRows, 'every visible row must have a unique stable key — no content duplicated under a second key');

    // --- readMemdaHistoryTailWindowV2 unit behavior: no window when backlog fits in one pass. ---
    const noWindow = await readMemdaHistoryTailWindowV2({
      filePath,
      capturedSize: fs.statSync(filePath).size,
      headByteCursor: fs.statSync(filePath).size - 10,
      tailBytes: 3000,
    });
    assert.equal(noWindow, null, 'a backlog smaller than one tail window must not open a window');
  } finally {
    try { db?.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort teardown */ }
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    if (savedTailBytes === undefined) delete process.env.CTM_IMPORT_TAIL_BYTES;
    else process.env.CTM_IMPORT_TAIL_BYTES = savedTailBytes;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
