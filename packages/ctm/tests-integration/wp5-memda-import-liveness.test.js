'use strict';

// The defect —
// a very large memda jsonl can wedge the v2 cutover in state='failed' at an import_byte_offset
// that was an exact multiple of the chunk size, with a high attempt_count and
// last_error_code='checkpoint_too_large', while its committed
// conversation_text_items_v2 rows sat unreachable behind a reader
// that only trusted a non-active cutover's LEGACY store (one stale row).
//
// Step 1 finding (identified accumulation mechanism): `ctx.pendingAssistantText` in
// lib/memda-ctm-history.js — the open-turn streamed-text accumulator — has NO upper bound while
// a turn stays open, unlike every other fold field (recentMessages/parentLinks/
// projectionSourceOrdinals are capped by `_compactMemdaCheckpoint`; pendingTurnSegments caps
// per-segment via TURN_SEGMENT_TEXT_CAP with same-message coalescing). A turn that streams many
// small text deltas without a closing terminal event accumulates pendingAssistantText linearly
// with every chunk — reproduced below with the REAL parser (readMemdaIncrementalDelta ->
// foldMemdaIncrementalDelta), not a stub. This is NOT one giant line (a single jsonl line is far
// smaller than the stuck offset) — it is many small deltas that never close.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('../lib/conversation-store-v2');
const {
  ensureMemdaHistoryCutoverV2,
  getMemdaHistoryCutoverV2,
} = require('../lib/memda-history-cutover-v2');
const {
  getSelectedMemdaHistoryWindow,
} = require('../lib/session-messages-page');

const MIGRATOR_PATH = require.resolve('../lib/memda-history-migrator-v2');
const HISTORY_PATH = require.resolve('../lib/memda-ctm-history');
const INCREMENTAL_IMPORT_PATH = require.resolve('../lib/memda-incremental-import');
const RELOAD_PATHS = [MIGRATOR_PATH, HISTORY_PATH, INCREMENTAL_IMPORT_PATH];

function _clearReloadCache() {
  for (const p of RELOAD_PATHS) delete require.cache[p];
}

// Both the flag on lib/memda-ctm-history.js AND lib/memda-history-migrator-v2.js are read once
// at module load, and lib/memda-incremental-import.js binds foldMemdaIncrementalDelta from
// memda-ctm-history at ITS load time too (a middle link in the require chain) — so all three
// must be evicted from node's require cache together, or a "fresh" migrator require would still
// close over a stale, previously-loaded memda-ctm-history singleton.
function withEnv(envOverrides, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(envOverrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  _clearReloadCache();
  try {
    const migrator = require(MIGRATOR_PATH);
    const history = require(HISTORY_PATH);
    return fn(migrator, history);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    _clearReloadCache();
  }
}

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

// One user prompt, then a long OPEN turn (no terminal/closing event) made of many tiny
// same-messageId text-part deltas. This is the class of event Step 1 identified as the
// accumulation driver.
function buildOpenTurnFixture(deltaCount) {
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

function tempFixtureFile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-liveness-'));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, content);
  return { dir, filePath };
}

// ---------------------------------------------------------------------------------------------
// Reproduction — pre-fix livelock, and the fix crossing the same boundary to EOF.
// ---------------------------------------------------------------------------------------------

test('flag OFF (pre-fix): the real parser reproduces a deterministic checkpoint_too_large livelock at a fixed byte offset', async () => {
  await withEnv({ CTM_MEMDA_IMPORT_LIVENESS: '0' }, async (migrator) => {
    const { dir, filePath } = tempFixtureFile(buildOpenTurnFixture(150_000));
    try {
      const db = openDb(path.join(dir, 'db.sqlite'));
      try {
        const sessionId = 'wedge-session';
        const sourceId = `memda:${sessionId}`;
        let lastState = null;
        let failureOffset = null;
        let failureCount = 0;
        for (let i = 0; i < 12; i += 1) {
          const nowMs = 1_700_000_000_000 + i * 400_000; // step past each scheduled backoff
          // eslint-disable-next-line no-await-in-loop
          await migrator.migrateMemdaHistorySessionV2({
            db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'wedge-worker',
            maxBytes: 2 * 1024 * 1024, nowMs,
          });
          lastState = getMemdaHistoryCutoverV2(db, sessionId);
          if (lastState.lastErrorCode === 'checkpoint_too_large') {
            failureCount += 1;
            if (failureOffset === null) failureOffset = lastState.importByteOffset;
            else assert.equal(lastState.importByteOffset, failureOffset, 'livelock must fail at the SAME offset every time');
          }
          if (lastState.state === 'active') break;
        }
        assert.notEqual(lastState.state, 'active', 'pre-fix must never reach EOF on this fixture');
        assert.ok(failureCount >= 2, `expected at least 2 identical checkpoint_too_large failures, got ${failureCount}`);
        assert.equal(lastState.lastErrorCode, 'checkpoint_too_large');
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('flag ON (fixed): the same fixture that livelocks pre-fix crosses the wedging boundary and reaches EOF', async () => {
  await withEnv({ CTM_MEMDA_IMPORT_LIVENESS: undefined }, async (migrator) => {
    const { dir, filePath } = tempFixtureFile(buildOpenTurnFixture(150_000));
    try {
      const db = openDb(path.join(dir, 'db.sqlite'));
      try {
        const sessionId = 'wedge-session-fixed';
        const sourceId = `memda:${sessionId}`;
        let lastState = null;
        for (let i = 0; i < 20; i += 1) {
          const nowMs = 1_700_000_000_000 + i * 400_000;
          // eslint-disable-next-line no-await-in-loop
          await migrator.migrateMemdaHistorySessionV2({
            db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'wedge-worker',
            maxBytes: 2 * 1024 * 1024, nowMs,
          });
          lastState = getMemdaHistoryCutoverV2(db, sessionId);
          assert.notEqual(lastState.lastErrorCode, 'checkpoint_too_large', 'fix must never hit checkpoint_too_large on this fixture');
          if (lastState.state === 'active') break;
        }
        assert.equal(lastState.state, 'active', 'fixed import must reach EOF on the exact fixture that livelocked pre-fix');
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Checkpoint-bound invariant.
// ---------------------------------------------------------------------------------------------

test('invariant: the persisted checkpoint stays bounded across a pathological never-closing open turn (flag ON)', () => {
  withEnv({ CTM_MEMDA_IMPORT_LIVENESS: undefined }, () => {
    const historyMod = require(HISTORY_PATH);
    let checkpoint = historyMod.createMemdaDeltaCheckpoint();
    let consumed = 0;
    const userChunk = Buffer.from(jsonl([
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1_700_000_000_000, content: 'go' },
    ]));
    consumed += userChunk.length;
    checkpoint = historyMod.foldMemdaIncrementalDelta(checkpoint, userChunk, { consumedBytes: consumed }).checkpoint;

    let maxBytes = 0;
    for (let round = 0; round < 12; round += 1) {
      const lines = [];
      for (let i = 0; i < 50_000; i += 1) {
        lines.push({
          type: 'memda_part', partType: 'text', timestamp: 1_700_000_000_000 + round * 50_000 + i,
          uuid: `tx-${round}-${i}`, parentUuid: 'u1',
          data: { messageId: 'msg-open-turn', text: '0123456789 ' },
        });
      }
      const chunk = Buffer.from(jsonl(lines));
      consumed += chunk.length;
      const folded = historyMod.foldMemdaIncrementalDelta(checkpoint, chunk, { consumedBytes: consumed });
      checkpoint = folded.checkpoint;
      const bytes = Buffer.byteLength(JSON.stringify(checkpoint), 'utf8');
      maxBytes = Math.max(maxBytes, bytes);
      assert.ok(bytes < 1024 * 1024, `round ${round}: checkpoint must stay under the 1 MiB durable envelope, got ${bytes}`);
    }
    assert.ok(maxBytes > 0);
  });
});

test('control: the SAME pathological fixture reproduces unbounded checkpoint growth with the flag OFF (proves the spill is what bounds it)', () => {
  withEnv({ CTM_MEMDA_IMPORT_LIVENESS: '0' }, () => {
    const historyMod = require(HISTORY_PATH);
    let checkpoint = historyMod.createMemdaDeltaCheckpoint();
    let consumed = 0;
    const userChunk = Buffer.from(jsonl([
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1_700_000_000_000, content: 'go' },
    ]));
    consumed += userChunk.length;
    checkpoint = historyMod.foldMemdaIncrementalDelta(checkpoint, userChunk, { consumedBytes: consumed }).checkpoint;

    let exceededOneMiB = false;
    for (let round = 0; round < 6 && !exceededOneMiB; round += 1) {
      const lines = [];
      for (let i = 0; i < 50_000; i += 1) {
        lines.push({
          type: 'memda_part', partType: 'text', timestamp: 1_700_000_000_000 + round * 50_000 + i,
          uuid: `tx-${round}-${i}`, parentUuid: 'u1',
          data: { messageId: 'msg-open-turn', text: '0123456789 ' },
        });
      }
      const chunk = Buffer.from(jsonl(lines));
      consumed += chunk.length;
      const folded = historyMod.foldMemdaIncrementalDelta(checkpoint, chunk, { consumedBytes: consumed });
      checkpoint = folded.checkpoint;
      const bytes = Buffer.byteLength(JSON.stringify(checkpoint), 'utf8');
      if (bytes > 1024 * 1024) exceededOneMiB = true;
    }
    assert.ok(exceededOneMiB, 'flag-off checkpoint should reproduce the >1MiB bloat this fix bounds');
  });
});

// ---------------------------------------------------------------------------------------------
// Livelock breaker.
// ---------------------------------------------------------------------------------------------

test('consecutive identical checkpoint_too_large failures halt retries (stuck, no further parse, one error log); parser bump re-arms', async () => {
  await withEnv({ CTM_MEMDA_IMPORT_LIVENESS: undefined }, async (migrator) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-livelock-'));
    const filePath = path.join(dir, 'checkpoint.jsonl');
    fs.writeFileSync(filePath, '{"type":"session"}\n');
    const db = openDb(path.join(dir, 'db.sqlite'));
    try {
      const sessionId = 'stuck-session';
      const sourceId = `memda:${sessionId}`;
      const oversizedReadDelta = async () => ({
        status: 'delta',
        messages: [],
        removedMessages: [],
        checkpoint: {
          version: 1,
          consumedBytes: fs.statSync(filePath).size,
          fold: { pendingAssistantText: 'x'.repeat(1024 * 1024 + 1) },
        },
        hasMore: false,
        fileSize: fs.statSync(filePath).size,
        bytesRead: fs.statSync(filePath).size,
      });

      const originalConsoleError = console.error;
      let errorLogCount = 0;
      console.error = (...args) => { errorLogCount += 1; originalConsoleError(...args); };
      let nowMs = 1_700_000_300_000;
      let lastResult = null;
      let scheduledAttempts = 0;
      try {
        // attempt_count also counts the ONE-TIME generation-open increment (a fresh session's
        // first begin), so the loop bound is generous — the assertion that matters is the
        // ordered sequence: some 'retry_scheduled' calls, each at the SAME offset with the SAME
        // error code, followed by exactly one 'stuck' transition.
        for (let call = 1; call <= 10 && (!lastResult || lastResult.action !== 'stuck'); call += 1) {
          // eslint-disable-next-line no-await-in-loop
          lastResult = await migrator.migrateMemdaHistorySessionV2({
            db, sessionId, sourceId, filePath, parserVersion: 2, owner: 'stuck-worker',
            nowMs, readDelta: oversizedReadDelta,
          });
          const state = getMemdaHistoryCutoverV2(db, sessionId);
          nowMs = Math.max(nowMs + 1000, Number(state.nextRetryAtMs || 0) + 1);
          if (lastResult.action === 'retry_scheduled') {
            scheduledAttempts += 1;
            assert.equal(state.lastErrorCode, 'checkpoint_too_large');
            assert.equal(state.importByteOffset, 0, 'offset never advances across the livelock');
          }
        }
      } finally {
        console.error = originalConsoleError;
      }

      const stuck = getMemdaHistoryCutoverV2(db, sessionId);
      assert.equal(lastResult.action, 'stuck');
      assert.ok(scheduledAttempts >= 2, `expected at least 2 scheduled retries before halting, got ${scheduledAttempts}`);
      assert.equal(stuck.state, 'failed');
      assert.equal(stuck.lastErrorCode, 'checkpoint_too_large_stuck');
      assert.equal(stuck.nextRetryAtMs, Number.MAX_SAFE_INTEGER);
      assert.equal(errorLogCount, 1, 'exactly one console.error for the stuck transition');

      // A 6th call, even far in the future, must NOT re-enter the parser: the top-of-function
      // backoff short-circuit stops it before readDelta is ever invoked again. (nowMs is
      // deliberately a fresh, ordinary "far future" timestamp — the mutated loop `nowMs` is not
      // reusable here since it was pushed to nextRetryAtMs+1 == MAX_SAFE_INTEGER+1 by the stuck
      // transition, which overflows Number.isSafeInteger.)
      const farFutureMs = 1_700_000_300_000 + 10_000_000_000;
      const sixth = await migrator.migrateMemdaHistorySessionV2({
        db, sessionId, sourceId, filePath, parserVersion: 2, owner: 'stuck-worker',
        nowMs: farFutureMs,
        readDelta: async () => assert.fail('the 6th attempt must never re-enter the parser once stuck'),
      });
      assert.equal(sixth.action, 'wait_for_source_change');
      assert.equal(sixth.disposition, 'wait_for_source_change');
      assert.equal(sixth.hasMore, true, 'logical work remains even though timer retries are blocked');
      assert.equal(sixth.retryAtMs, null, 'a blocked result must never expose MAX_SAFE_INTEGER as a timer');
      assert.equal(getMemdaHistoryCutoverV2(db, sessionId).lastErrorCode, 'checkpoint_too_large_stuck');

      // Bumping parserVersion re-arms with a clean failure budget. If the new parser still emits
      // one oversized checkpoint, it receives an ordinary bounded retry instead of inheriting
      // the old generation's stuck counter and immediately re-sticking.
      const bumpedOversized = await migrator.migrateMemdaHistorySessionV2({
        db, sessionId, sourceId, filePath, parserVersion: 3, owner: 'stuck-worker',
        nowMs: farFutureMs, readDelta: oversizedReadDelta,
      });
      assert.equal(bumpedOversized.action, 'retry_scheduled');
      assert.equal(bumpedOversized.disposition, 'retry_at');
      const bumpedState = getMemdaHistoryCutoverV2(db, sessionId);
      assert.equal(bumpedState.importParserVersion, 3);
      assert.equal(bumpedState.attemptCount, 1,
        'parser-version rearm must not inherit the prior stuck attempt counter');
      assert.equal(bumpedState.lastErrorCode, 'checkpoint_too_large');

      const rearmed = await migrator.migrateMemdaHistorySessionV2({
        db, sessionId, sourceId, filePath, parserVersion: 3, owner: 'stuck-worker',
        nowMs: bumpedState.nextRetryAtMs + 1,
        readDelta: async () => ({
          status: 'delta',
          messages: [],
          removedMessages: [],
          checkpoint: { version: 1, consumedBytes: fs.statSync(filePath).size, fold: {} },
          hasMore: false,
          fileSize: fs.statSync(filePath).size,
          bytesRead: fs.statSync(filePath).size,
        }),
      });
      assert.notEqual(rearmed.action, 'retry_backoff');
      const rearmedState = getMemdaHistoryCutoverV2(db, sessionId);
      assert.notEqual(rearmedState.lastErrorCode, 'checkpoint_too_large_stuck');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Honest reader fallback.
// ---------------------------------------------------------------------------------------------

function v2Items(sessionId, count, prefix = 'v2') {
  return Array.from({ length: count }, (_, index) => ({
    stableKey: `${prefix}-${String(index).padStart(3, '0')}`,
    sessionId,
    turnId: `turn-${Math.floor(index / 2)}`,
    kind: index % 2 === 0 ? 'user_prompt' : 'assistant_final',
    provenance: index % 2 === 0 ? 'human' : '',
    text: `${prefix} message ${index}`,
    provider: 'memda',
    model: 'fixture',
    createdAtMs: 1_700_000_000_000 + index,
    positionKey: `pos-${String(index).padStart(6, '0')}`,
  }));
}

function seedV2(db, sessionId, items) {
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: `memda:${sessionId}`,
      provider: 'memda',
      sourceFingerprint: `fingerprint:${sessionId}`,
      byteOffset: 100,
      sourceSize: 100,
      parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: sessionId,
    nowMs: 1_700_000_100_000,
  });
}

function seedCutover(db, sessionId, state, options = {}) {
  db.prepare(`
    INSERT INTO conversation_session_cutover_v2 (
      session_id,source_id,state,import_generation,
      verified_source_fingerprint,verified_source_size,verified_parser_version,
      verified_visible_count,verified_visible_digest,
      import_byte_offset,import_source_size,last_error_code,
      attempt_count,updated_at_ms,activated_at_ms
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    sessionId,
    `memda:${sessionId}`,
    state,
    options.generation ?? 1,
    options.verified === false ? '' : `fingerprint:${sessionId}`,
    options.verified === false ? 0 : (options.sourceSize ?? 100),
    options.verified === false ? 0 : 2,
    options.verified === false ? 0 : (options.visibleCount ?? 0),
    options.verified === false ? '' : (options.visibleDigest ?? 'proof'),
    options.importByteOffset ?? 0,
    options.importSourceSize ?? 0,
    options.lastErrorCode ?? '',
    options.attemptCount ?? 0,
    1_700_000_100_000,
    state === 'active' ? 1_700_000_100_000 : null,
  );
}

function readerFixture() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  return db;
}

test('cutover failed — reader serves v2 with honest importProgress', () => {
  const db = readerFixture();
  try {
    const sessionId = 'example-session-0001';
    seedV2(db, sessionId, v2Items(sessionId, 68, 'incident'));
    seedCutover(db, sessionId, 'failed', {
      verified: false,
      generation: 5,
      importByteOffset: 41_943_040,
      importSourceSize: 76_215_108,
      lastErrorCode: 'checkpoint_too_large',
      attemptCount: 52,
    });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 20 });
    assert.equal(page.sourceAuthority, 'v2-partial', 'the v2 store must be served as v2-partial for a non-active cutover');
    assert.equal(page.total, 68);
    assert.ok(page.importProgress, 'importProgress must be attached for a non-active cutover');
    assert.deepEqual(page.importProgress, {
      state: 'failed',
      ingestedBytes: 41_943_040,
      totalBytes: 76_215_108,
      error: 'checkpoint_too_large',
    });
  } finally {
    db.close();
  }
});

// Conversation-view: the legacy row store is retired -- v23 dropped
// session_message_rows and db.js refuses its DDL, so there is no legacy table left to build even
// as a fixture, and v2 is the only candidate source (_legacyMemdaTotal always reports 0). This
// used to seed a legacy table richer than v2 to prove v2 still won; that fixture had zero bearing
// on the outcome once _legacyMemdaTotal was pinned at 0, so it is gone -- the assertion (a
// non-active cutover still serves v2-partial with importProgress attached) is unchanged.
test('a non-active cutover serves v2-partial with importProgress attached', () => {
  const db = readerFixture();
  try {
    const sessionId = 'legacy-richer';
    seedV2(db, sessionId, v2Items(sessionId, 1));
    seedCutover(db, sessionId, 'migrating', {
      verified: false,
      importByteOffset: 4096,
      importSourceSize: 200_000,
    });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 20 });
    assert.equal(page.sourceAuthority, 'v2-partial');
    assert.equal(page.total, 1);
    assert.ok(page.importProgress, 'importProgress must be attached for a non-active cutover');
    assert.equal(page.importProgress.state, 'migrating');
    assert.equal(page.importProgress.ingestedBytes, 4096);
    assert.equal(page.importProgress.totalBytes, 200_000);
  } finally {
    db.close();
  }
});

test('active cutover never attaches importProgress (fully imported, nothing to disclose)', () => {
  const db = readerFixture();
  try {
    const sessionId = 'fully-active';
    seedV2(db, sessionId, v2Items(sessionId, 4));
    seedCutover(db, sessionId, 'active', { visibleCount: 4, generation: 3 });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 20 });
    assert.equal(page.sourceAuthority, 'v2');
    assert.equal(page.importProgress, undefined, 'active state is spread from {...page, importProgress: undefined-not-set}');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Every stage/commit failure
// that is not an ownership race is recorded on the cutover row; ownership races still propagate.
// ---------------------------------------------------------------------------------------------

function _stageFixture(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, '{"type":"session"}\n');
  const size = fs.statSync(filePath).size;
  const db = openDb(path.join(dir, 'db.sqlite'));
  const calls = { readDelta: 0 };
  // One message whose mapped item is inadmissible: stageMemdaHistoryImportBatch/_admitted throws a
  // bare TypeError (the production shape).
  const readDelta = async () => {
    calls.readDelta += 1;
    return {
      status: 'delta', messages: [{ bad: true }], removedMessages: [],
      checkpoint: { version: 1, consumedBytes: size, fold: {} },
      hasMore: false, fileSize: size, bytesRead: size,
    };
  };
  const mapMessages = (messages, ctx) => (messages.length ? [{
    sessionId: ctx.sessionId, stableKey: 'bad-1', kind: 'not-a-real-kind', text: '',
  }] : []);
  return {
    dir, filePath, size, db, calls, readDelta, mapMessages,
    cleanup() { db.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

async function _captureConsoleError(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  try { return { value: await fn(), lines }; } finally { console.error = original; }
}

test('a bare TypeError from the stage is recorded on the row (stage_rejected, backoff, attempt+1) and logged once', async () => {
  await withEnv({ CTM_MEMDA_IMPORT_LIVENESS: undefined }, async (migrator) => {
    const fx = _stageFixture('stage-reject-a-');
    try {
      const sessionId = 's-ac1a';
      const nowMs = 1_700_000_400_000;
      const run = (ms) => migrator.migrateMemdaHistorySessionV2({
        db: fx.db, sessionId, sourceId: `memda:${sessionId}`, filePath: fx.filePath,
        parserVersion: 2, owner: 'w', nowMs: ms, readDelta: fx.readDelta, mapMessages: fx.mapMessages,
      });
      const { value: result, lines } = await _captureConsoleError(() => run(nowMs));
      const row = getMemdaHistoryCutoverV2(fx.db, sessionId);
      assert.equal(row.state, 'failed');
      assert.ok(row.lastErrorCode.startsWith('stage_rejected'), row.lastErrorCode);
      assert.ok(row.nextRetryAtMs >= nowMs + 5000 && row.nextRetryAtMs <= nowMs + 300_000, String(row.nextRetryAtMs));
      assert.equal(row.attemptCount, 2, 'generation open (1) + this failure (1)');
      assert.equal(result.action, 'retry_scheduled');
      assert.ok(Number.isFinite(result.retryAtMs));
      assert.equal(lines.length, 1);
      assert.ok(lines[0].includes('stage_rejected') && lines[0].includes('not admissible'), lines[0]);
    } finally { fx.cleanup(); }
  });
});

test('five consecutive identical stage failures stick as import_step_stuck; a sixth never re-parses; a rewritten prefix re-arms', async () => {
  await withEnv({ CTM_MEMDA_IMPORT_LIVENESS: undefined }, async (migrator) => {
    const fx = _stageFixture('stage-reject-b-');
    try {
      const sessionId = 's-ac1b';
      const run = (ms, readDelta = fx.readDelta) => migrator.migrateMemdaHistorySessionV2({
        db: fx.db, sessionId, sourceId: `memda:${sessionId}`, filePath: fx.filePath,
        parserVersion: 2, owner: 'w', nowMs: ms, readDelta, mapMessages: fx.mapMessages,
      });
      let nowMs = 1_700_000_500_000;
      let last = null;
      const { lines } = await _captureConsoleError(async () => {
        for (let i = 0; i < 10 && (!last || last.action !== 'stuck'); i += 1) {
          last = await run(nowMs);
          nowMs = Math.max(nowMs + 1000, Number(getMemdaHistoryCutoverV2(fx.db, sessionId).nextRetryAtMs) + 1);
          if (nowMs > Number.MAX_SAFE_INTEGER - 10) nowMs = 1_700_000_900_000;
        }
      });
      assert.equal(last.action, 'stuck');
      assert.equal(last.disposition, 'wait_for_source_change');
      assert.equal(last.retryAtMs, null);
      const row = getMemdaHistoryCutoverV2(fx.db, sessionId);
      assert.equal(row.lastErrorCode, 'import_step_stuck');
      assert.equal(row.nextRetryAtMs, Number.MAX_SAFE_INTEGER);
      assert.ok(lines.some((l) => l.includes('import_step_stuck') || l.includes('stage_rejected repeated')), lines.join('\n'));

      const before = fx.calls.readDelta;
      const sixth = await run(1_700_000_300_000 + 10_000_000_000,
        async () => assert.fail('a stuck import must not re-enter the parser'));
      assert.equal(sixth.action, 'wait_for_source_change');
      assert.equal(fx.calls.readDelta, before);

      // Rewriting the captured prefix (different bytes, same length) re-arms.
      fs.writeFileSync(fx.filePath, '{"type":"sessio2"}\n');
      const rearmed = await _captureConsoleError(() => run(1_700_000_300_000 + 10_000_000_000));
      assert.notEqual(rearmed.value.action, 'wait_for_source_change');
      assert.ok(fx.calls.readDelta > before, 'a changed source re-enters the parser');
    } finally { fx.cleanup(); }
  });
});

test('an ownership race (import_generation_conflict) from the stage still rejects and records no failure', async () => {
  await withEnv({ CTM_MEMDA_IMPORT_LIVENESS: undefined }, async (migrator) => {
    const fx = _stageFixture('stage-reject-c-');
    try {
      const sessionId = 's-ac1c';
      const { MemdaHistoryCutoverError } = require('../lib/memda-history-cutover-v2');
      // A getter on the item throws inside stageMemdaHistoryImportBatch's _admitted spread.
      const poisoned = { sessionId, stableKey: 'k' };
      Object.defineProperty(poisoned, 'text', {
        enumerable: true,
        get() { throw new MemdaHistoryCutoverError('import_generation_conflict', 'x'); },
      });
      const { lines } = await _captureConsoleError(async () => {
        await assert.rejects(
          migrator.migrateMemdaHistorySessionV2({
            db: fx.db, sessionId, sourceId: `memda:${sessionId}`, filePath: fx.filePath,
            parserVersion: 2, owner: 'w', nowMs: 1_700_000_600_000, readDelta: fx.readDelta,
            mapMessages: (messages) => (messages.length ? [poisoned] : []),
          }),
          (e) => e.code === 'import_generation_conflict',
        );
      });
      const row = getMemdaHistoryCutoverV2(fx.db, sessionId);
      assert.equal(row.lastErrorCode, '', 'an ownership race is never recorded as a step failure');
      assert.equal(row.nextRetryAtMs, 0);
      assert.notEqual(row.state, 'failed');
      assert.equal(lines.length, 0);
    } finally { fx.cleanup(); }
  });
});

test('an active-lane commit failure returns retry_scheduled with the error code, leaves the active row unchanged, logs once', async () => {
  await withEnv({ CTM_MEMDA_IMPORT_LIVENESS: undefined }, async (migrator) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-reject-d-'));
    const filePath = path.join(dir, 'session.jsonl');
    fs.writeFileSync(filePath, '{"type":"session"}\n');
    const size = fs.statSync(filePath).size;
    const db = openDb(path.join(dir, 'db.sqlite'));
    try {
      const sessionId = 's-ac1d';
      const base = {
        db, sessionId, sourceId: `memda:${sessionId}`, filePath, parserVersion: 2, owner: 'w',
      };
      const goodDelta = async () => ({
        status: 'delta', messages: [], removedMessages: [],
        checkpoint: { version: 1, consumedBytes: size, fold: {} },
        hasMore: false, fileSize: size, bytesRead: size,
      });
      let state = null;
      for (let i = 0; i < 20 && state?.state !== 'active'; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await migrator.migrateMemdaHistorySessionV2({
          ...base, nowMs: 1_700_000_700_000 + i, readDelta: goodDelta, mapMessages: (m) => m,
        });
        state = getMemdaHistoryCutoverV2(db, sessionId);
      }
      assert.equal(state.state, 'active');
      const before = getMemdaHistoryCutoverV2(db, sessionId);

      const badDelta = async () => ({
        status: 'delta', messages: [{ bad: true }], removedMessages: [],
        checkpoint: { version: 1, consumedBytes: size, fold: {} },
        hasMore: false, fileSize: size, bytesRead: 5,
      });
      const { value: result, lines } = await _captureConsoleError(() => migrator.migrateMemdaHistorySessionV2({
        ...base, nowMs: 1_700_000_800_000, readDelta: badDelta,
        mapMessages: (messages, ctx) => (messages.length ? [{
          sessionId: ctx.sessionId, stableKey: 'bad-1', kind: 'not-a-real-kind', text: '',
        }] : []),
      }));
      assert.equal(result.action, 'retry_scheduled');
      assert.equal(result.errorCode, 'stage_rejected');
      assert.ok(Number.isFinite(result.retryAtMs));
      // Lease/updated bookkeeping is the acquire path's, not the failure's; everything else is untouched.
      const strip = ({ leaseOwner, leaseExpiresAtMs, updatedAtMs, ...rest }) => rest;
      assert.deepEqual(strip(getMemdaHistoryCutoverV2(db, sessionId)), strip(before));
      assert.equal(lines.length, 1);
      assert.ok(lines[0].includes('stage_rejected'), lines[0]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
