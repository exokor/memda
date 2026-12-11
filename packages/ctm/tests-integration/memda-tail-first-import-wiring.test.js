'use strict';

// The tail-window primitives
// (lib/memda-history-migrator-v2.js's importMemdaHistoryTailWindowV2,
// lib/memda-history-cutover-v2.js's commitMemdaHistoryTailWindowV2) had no production caller —
// dead code. This covers the seam that actually fires them: api-prompts.js's
// `importConversationSources`, which is exactly what the session-open high-priority lane
// reaches (server.js's `_scheduleMemdaSessionRowsCatchUp` -> `requestTargetedConversationImport`
// -> the db-owner worker's `importConversationSources` op — see
// workers/db-owner-worker.js:1417-1419 and lib/db-owner-op-registry.js). `importConversationSources`
// now passes `sessionOpenTailWindow: priority === 'high'` into `_importMemdaSessionFile`, which
// runs `importMemdaHistoryTailWindowV2` (report-only on failure, never failing the head import)
// immediately after its ordinary head-forward step when that flag is set and the source's
// cutover has already reached 'active'.
//
// This is the wiring seam test — the read/commit/gap-marker correctness itself is already
// covered by tests/memda-tail-first-import.test.js. Here we only need: (1) a session-open-shaped
// 'high' priority call on an over-backlog enrolled source admits the tail window and the gap
// marker appears, (2) a second call does not duplicate work, (3) CTM_IMPORT_TAIL_BYTES=0 means
// no tail attempt at all (the ordinary head-forward import still runs).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

const PROJECT_ROOT = path.join(__dirname, '..');
function resetLocalModuleCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(PROJECT_ROOT) && !key.includes(`${path.sep}node_modules${path.sep}`)) {
      delete require.cache[key];
    }
  }
}

function setup() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-tail-wiring-')));
  const savedEnv = { ...process.env };
  process.env.CTM_SKIP_DOTENV = '1';
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  process.env.CTM_CONVERSATION_SOURCE_AUDIT = '0';
  resetLocalModuleCache();
  const db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp), 'test DB must be isolated');
  const api = require('../api-prompts');
  const memdaTranscript = require('../lib/memda-transcript');
  const { getMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');
  const { getConversationCursorV2 } = require('../lib/conversation-store-v2');
  return {
    db, api, memdaTranscript, tmp, getMemdaHistoryCutoverV2, getConversationCursorV2,
    teardown() {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort in tests */ }
      resetLocalModuleCache();
      // Mutate process.env's existing keys in place rather than reassigning `process.env`
      // itself: lib/env-flags.js's singleton (tools/lib-env-flags-core.js) captures a reference
      // to `process.env` once at first require and reads through that reference forever — a
      // wholesale `process.env = savedEnv` here would silently detach it from all subsequent
      // env reads for the rest of this test *file* (both tests share one process), so a later
      // test's CTM_IMPORT_TAIL_BYTES override would never be seen by intFlag().
      for (const key of Object.keys(process.env)) {
        if (!(key in savedEnv)) delete process.env[key];
      }
      for (const [k, v] of Object.entries(savedEnv)) process.env[k] = v;
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort in tests */ }
    },
  };
}

const line = (value) => `${JSON.stringify(value)}\n`;
const PAD = 'x'.repeat(150); // see tests/memda-tail-first-import.test.js for why: keeps each
// JSONL line small relative to the tail window while the whole fixture clears the 64 KiB
// fingerprint prefix cap before first activation, so later growth doesn't flip source identity.
function turn(index, parentUuid) {
  return line({
    type: 'user', provider: 'memda', content: `prompt ${index} ${PAD}`,
    timestamp: `2026-07-15T00:${String((index * 2) % 60).padStart(2, '0')}:00.000Z`,
    uuid: `user-${index}`, parentUuid: parentUuid || null,
  }) + line({
    type: 'assistant', provider: 'memda', content: `answer ${index} ${PAD}`,
    timestamp: `2026-07-15T00:${String((index * 2 + 1) % 60).padStart(2, '0')}:00.000Z`,
    uuid: `assistant-${index}`, parentUuid: `user-${index}`,
  });
}

// Seeds an ENROLLED, 'active' memda source (agent_sessions.jsonl_path/provider populated, same
// as tests/memda-checkpoint-converge-or-quarantine.test.js's seedMemdaSource — a bare
// importSessionFile() call never populates those columns, and importConversationSources bails
// with "no-jsonl-path" without them) whose backlog already exceeds a small tail window.
async function seedActiveOverBacklogSource(ctx) {
  const { db, api, memdaTranscript, tmp } = ctx;
  const sessionId = 'memda-tail-wiring-9999-8888-7777-666666666666';
  const filePath = path.join(tmp, `${sessionId}.jsonl`);
  const meta = line({
    type: 'session_meta', provider: 'memda', sessionId, chatSessionId: sessionId,
    cwd: '/tmp/memda-tail-wiring', modelId: 'claude-opus-4-8', modelProvider: 'anthropic',
    timestamp: '2026-07-15T00:00:00.000Z',
  });
  const INITIAL_TURNS = 160; // ~250-byte lines * 2/turn => comfortably over the 64 KiB cap
  let initialContent = meta;
  let parentUuid = null;
  for (let i = 0; i < INITIAL_TURNS; i += 1) {
    initialContent += turn(i, parentUuid);
    parentUuid = `assistant-${i}`;
  }
  fs.writeFileSync(filePath, initialContent);
  assert.ok(Buffer.byteLength(initialContent, 'utf8') > 64 * 1024);
  for (let i = 0; i < 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await api.importSessionFile(filePath, tmp, memdaTranscript.MEMDA_PROJECT_ENTRY);
    if (require('../lib/memda-history-cutover-v2').getMemdaHistoryCutoverV2(db.getDb(), sessionId)?.state === 'active') break;
  }
  db.dbFor('agent_sessions').prepare("UPDATE agent_sessions SET jsonl_path=?, provider='memda' WHERE agent_session_id=?")
    .run(filePath, sessionId);

  // _importMemdaSessionFile's own head-forward step floors its per-call chunk at 256 KiB
  // (`Math.max(256 * 1024, ...)` in api-prompts.js), and importConversationSources's memda
  // branch always runs that head step before the tail-window attempt — both live inside
  // one `_importMemdaSessionFile` call. So the appended backlog must exceed that 256 KiB floor
  // by a healthy margin, or a single high-priority call's own head pass would swallow the whole
  // backlog before the tail window ever gets a chance to matter (which is exactly correct
  // behavior — it just isn't the "genuinely over-ceiling" shape this test needs to exercise).
  const APPENDED_TURNS = 900;
  let appended = '';
  for (let i = INITIAL_TURNS; i < INITIAL_TURNS + APPENDED_TURNS; i += 1) {
    appended += turn(i, parentUuid);
    parentUuid = `assistant-${i}`;
  }
  fs.appendFileSync(filePath, appended);
  assert.ok(Buffer.byteLength(appended, 'utf8') > 320 * 1024, 'appended backlog must comfortably exceed the 256 KiB head-chunk floor');
  return { sessionId, filePath, INITIAL_TURNS, APPENDED_TURNS };
}

test('wiring: session-open high-priority lane fires the tail-first import', async () => {
  const ctx = setup();
  const savedTailBytes = process.env.CTM_IMPORT_TAIL_BYTES;
  try {
    const { db, api, getMemdaHistoryCutoverV2, getConversationCursorV2 } = ctx;
    const { sessionId, filePath } = await seedActiveOverBacklogSource(ctx);
    const sourceId = `memda:${sessionId}`;
    const cutoverBefore = getMemdaHistoryCutoverV2(db.getDb(), sessionId);
    assert.equal(cutoverBefore.state, 'active', 'fixture must be active before exercising the wiring');

    process.env.CTM_IMPORT_TAIL_BYTES = '3000';

    // --- session-open-shaped high-lane call on an over-backlog source: tail rows committed
    // + gap marker present. ---
    const firstCall = await api.importConversationSources({
      sourceIds: [sessionId], cursorOnly: false, priority: 'high', reason: 'session-open-test',
      maxBytesPerFile: 256 * 1024,
    });
    const firstResult = firstCall.results.find((r) => r.sourceId === sessionId);
    assert.ok(firstResult, 'importConversationSources must report a result for the seeded source');
    assert.equal(firstResult.tailWindow?.action, 'tail-append', 'high-priority call must admit the tail window');
    assert.ok(firstResult.tailWindow.tailStartByte > 0);

    const cursorAfterFirst = getConversationCursorV2(db.getDb(), { sourceId, provider: 'memda' });
    assert.ok(cursorAfterFirst.byteOffset < firstResult.tailWindow.tailStartByte, 'the head cursor must not have been moved by the tail commit');
    const cutoverAfterFirst = getMemdaHistoryCutoverV2(db.getDb(), sessionId);
    assert.equal(cutoverAfterFirst.tailStartByte, firstResult.tailWindow.tailStartByte, 'gap marker (tail_start_byte) must be persisted');

    const rowsAfterFirst = db.getDb().prepare(
      "SELECT COUNT(*) AS n FROM conversation_item_placement_v2 WHERE session_id=? AND visible=1",
    ).get(sessionId).n;

    // --- second call: no duplicate work. --- Note: the ORDINARY head lane keeps making bounded
    // forward progress on every call (that's correct, unrelated behavior — maxBytesPerFile
    // caps it well below the full backlog on purpose, see seedActiveOverBacklogSource), so total
    // row count legitimately keeps growing across calls. The tail-window-specific invariant is
    // (a) the tail lane itself must not re-admit while the gap it already opened is still open,
    // and (b) no row is EVER duplicated under a second stable_key regardless of how much the
    // head lane independently progresses.
    const secondCall = await api.importConversationSources({
      sourceIds: [sessionId], cursorOnly: false, priority: 'high', reason: 'session-open-test-2',
      maxBytesPerFile: 256 * 1024,
    });
    const secondResult = secondCall.results.find((r) => r.sourceId === sessionId);
    assert.notEqual(secondResult.tailWindow?.action, 'tail-append', 'a second session-open while the gap is open must not re-admit the tail window');
    assert.ok(rowsAfterFirst > 0);
    const rowsAfterSecond = db.getDb().prepare(
      "SELECT COUNT(*) AS n FROM conversation_item_placement_v2 WHERE session_id=? AND visible=1",
    ).get(sessionId).n;
    const distinctKeysAfterSecond = db.getDb().prepare(
      "SELECT COUNT(DISTINCT stable_key) AS n FROM conversation_item_placement_v2 WHERE session_id=? AND visible=1",
    ).get(sessionId).n;
    assert.equal(distinctKeysAfterSecond, rowsAfterSecond, 'no row is ever duplicated under a second stable key, regardless of ongoing head-lane progress');
  } finally {
    if (savedTailBytes === undefined) delete process.env.CTM_IMPORT_TAIL_BYTES;
    else process.env.CTM_IMPORT_TAIL_BYTES = savedTailBytes;
    ctx.teardown();
  }
});

test('wiring: CTM_IMPORT_TAIL_BYTES=0 disables the tail attempt but not the head import', async () => {
  const ctx = setup();
  const savedTailBytes = process.env.CTM_IMPORT_TAIL_BYTES;
  try {
    const { db, api, getMemdaHistoryCutoverV2 } = ctx;
    const { sessionId } = await seedActiveOverBacklogSource(ctx);
    process.env.CTM_IMPORT_TAIL_BYTES = '0';

    const call = await api.importConversationSources({
      sourceIds: [sessionId], cursorOnly: false, priority: 'high', reason: 'session-open-test-disabled',
      maxBytesPerFile: 256 * 1024,
    });
    const result = call.results.find((r) => r.sourceId === sessionId);
    assert.ok(result, 'importConversationSources must still report a result for the source');
    assert.equal(result.tailWindow?.action, 'disabled', 'CTM_IMPORT_TAIL_BYTES=0 must suppress the tail attempt entirely');
    const cutover = getMemdaHistoryCutoverV2(db.getDb(), sessionId);
    assert.equal(cutover.tailStartByte, 0, 'no gap marker must be created while the flag is off');
    // The head import itself still ran (it is independent of the tail flag) — the source stays
    // enrolled and active, just without a tail-window shortcut.
    assert.equal(cutover.state, 'active');
  } finally {
    if (savedTailBytes === undefined) delete process.env.CTM_IMPORT_TAIL_BYTES;
    else process.env.CTM_IMPORT_TAIL_BYTES = savedTailBytes;
    ctx.teardown();
  }
});
