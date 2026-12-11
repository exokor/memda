'use strict';

// The defect this guards — a session with TWO transcript files (a legacy `<id>.jsonl` and a
// provider `memda-<id>.jsonl`) both resolving to the SAME sourceId (`memda:<id>`) via
// `_resolveMemdaImportIdentity`'s agent-row lookup — can stall the v2 migrator:
// the checkpoint never activates because the two files keep re-arming each other's generation.
//
// exactly one file is importable per session (the authority resolver server.js wires in);
// a different file is skipped (`source_superseded`) before it ever touches the cutover row.
// a cutover row that already recorded which file it is importing throws instead of
// silently swapping if a different file's bytes are handed to it.
// growth on a STUCK source (an append, not a truncation/rewrite) must never re-arm the
// failed generation — only a real content change (checked via the SAME prefix-stability rule
// staging already trusts) does.
// a parser that keeps "successfully" staging the SAME byte offset (no exception, just no
// progress) is a livelock the checkpoint_too_large breaker cannot see; more than
// RESTAGE_STORM_MAX such stages within RESTAGE_STORM_WINDOW_MS trips a bounded retry instead of
// spinning forever.
//
// Never touches ~/.memda/data or ports 3456/3457 — every fixture here is a fresh temp dir.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const memdaTranscript = require('../lib/memda-transcript');
const tempDb = require('../tests/helpers/temp-db');
const { getMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');
const {
  migrateMemdaHistorySessionV2,
  checkMemdaHistorySourcePrefixStabilityV2,
  RESTAGE_STORM_MAX,
  RESTAGE_STORM_WINDOW_MS,
} = require('../lib/memda-history-migrator-v2');

function jsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

function freshModules() {
  delete require.cache[require.resolve('../db')];
  delete require.cache[require.resolve('../db-owner-client')];
  delete require.cache[require.resolve('../api-prompts')];
  const db = require('../db');
  const apiPrompts = require('../api-prompts');
  return { db, apiPrompts };
}

function openTempDb(dbPath) {
  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  require('../lib/conversation-store-v2').ensureConversationStoreV2(db);
  require('../lib/memda-history-cutover-v2').ensureMemdaHistoryCutoverV2(db);
  return db;
}

// ---------------------------------------------------------------------------------------------
// one importable source per session.
// ---------------------------------------------------------------------------------------------

test('two growing files sharing one owner — only the authority file ever advances the generation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-source-identity-'));
  const ctmSessionId = 'aaaaaaa1-1111-4111-8111-111111111111';
  const legacyPath = path.join(dir, `${ctmSessionId}.jsonl`);
  const providerPath = path.join(dir, `memda-${ctmSessionId}.jsonl`);
  const previousDataDir = process.env.CTM_DATA_DIR;
  const originalConsoleLog = console.log;
  const originalDateNow = Date.now;
  try {
    process.env.CTM_DATA_DIR = dir;
    const { db, apiPrompts } = freshModules();
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });

    fs.writeFileSync(legacyPath, jsonl([
      { type: 'session_meta', provider: 'memda', sessionId: ctmSessionId, chatSessionId: ctmSessionId, cwd: dir },
    ]));
    fs.writeFileSync(providerPath, jsonl([
      { type: 'session_meta', provider: 'memda', sessionId: ctmSessionId, chatSessionId: `memda-${ctmSessionId}`, cwd: dir },
    ]));

    // server.js would normally wire this via setMemdaImportAuthorityResolver — the live
    // provider file always wins (same precedence _resolveMemdaHistorySource uses).
    apiPrompts.setMemdaImportAuthorityResolver((sessionId) => (
      sessionId === ctmSessionId ? { jsonlPath: providerPath } : null
    ));

    let fakeNowMs = 1_800_000_000_000;
    Date.now = () => fakeNowMs;
    const stepLogLines = [];
    console.log = (...args) => {
      const line = args.map(String).join(' ');
      if (line.includes('memda-history-v2-migration-step')) stepLogLines.push(line);
      // deliberately swallow everything else — this test only cares about step-log volume
    };

    const legacyPad = 'L'.repeat(20 * 1024);
    const providerPad = 'P'.repeat(40 * 1024);
    const providerGenerations = [];
    const providerByteOffsets = [];
    let legacySupersededCount = 0;
    let legacyCallCount = 0;
    let providerCallCount = 0;

    for (let i = 0; i < 200; i += 1) {
      fakeNowMs += 250;
      const useLegacy = i % 2 === 0;
      const filePath = useLegacy ? legacyPath : providerPath;
      fs.appendFileSync(filePath, jsonl([
        { type: 'user', provider: 'memda', uuid: `u-${i}`, content: useLegacy ? legacyPad : providerPad },
      ]));
      // eslint-disable-next-line no-await-in-loop
      const result = await apiPrompts._importMemdaSessionFile(
        { sessionId: ctmSessionId, logicalSessionKey: ctmSessionId },
        filePath,
        { returnDetails: true },
      );
      if (useLegacy) {
        legacyCallCount += 1;
        assert.equal(result.errorCode, 'source_superseded',
          `legacy pass ${i} must be skipped as superseded, got errorCode=${result.errorCode}`);
        assert.equal(result.changed, false, `legacy pass ${i} must never report a change`);
        if (result.errorCode === 'source_superseded') legacySupersededCount += 1;
      } else {
        providerCallCount += 1;
        providerGenerations.push(Number(result.generation || 0));
        // _importMemdaSessionFile's returned detail carries bytesRead (this pass only), not a
        // cumulative byteOffset — read the cutover row itself for import_byte_offset (or, once
        // active, verified_source_size — the cutover's own byteOffset getter tracks whichever
        // applies, see lib/memda-history-cutover-v2.js's _cutoverRow: importByteOffset).
        const cutoverAfter = getMemdaHistoryCutoverV2(db.getDomainDb('firehose'), ctmSessionId);
        const cumulativeOffset = cutoverAfter.state === 'active'
          ? cutoverAfter.verifiedSourceSize : cutoverAfter.importByteOffset;
        providerByteOffsets.push(Number(cumulativeOffset || 0));
      }
    }

    assert.equal(legacyCallCount, 100);
    assert.equal(providerCallCount, 100);
    assert.equal(legacySupersededCount, 100, 'every legacy import must be superseded — none may ever reach the migrator');

    // import_generation increments at most once across the whole run.
    const distinctGenerations = [...new Set(providerGenerations)];
    assert.ok(
      Math.max(...providerGenerations) - Math.min(...providerGenerations) <= 1,
      `provider generation must increment at most once, observed ${JSON.stringify(distinctGenerations)}`,
    );

    // import_byte_offset is monotonic non-decreasing.
    for (let i = 1; i < providerByteOffsets.length; i += 1) {
      assert.ok(
        providerByteOffsets[i] >= providerByteOffsets[i - 1],
        `byte offset regressed at provider call ${i}: ${providerByteOffsets[i - 1]} -> ${providerByteOffsets[i]}`,
      );
    }
    assert.ok(providerByteOffsets.at(-1) > providerByteOffsets[0],
      'the authority file must actually make progress across 100 passes');

    // Step-log volume: legacy passes never reach the migrator, so they can never log a step —
    // simulated time advanced 250ms/call (50s total for 200 calls), well over the ≤2 lines/s
    // budget the migrator specifies, so a healthy run stays far under it too.
    const elapsedSeconds = (fakeNowMs - 1_800_000_000_000) / 1000;
    assert.ok(
      stepLogLines.length <= Math.ceil(elapsedSeconds * 2),
      `expected <= 2 step-log lines/s (${elapsedSeconds}s budget = ${Math.ceil(elapsedSeconds * 2)} lines), got ${stepLogLines.length}`,
    );

    const finalCutover = getMemdaHistoryCutoverV2(db.getDomainDb('firehose'), ctmSessionId);
    assert.equal(finalCutover.sourceId, `memda:${ctmSessionId}`);
    assert.equal(finalCutover.state, 'active');
    assert.ok(finalCutover.verifiedSourceSize > 0);
  } finally {
    console.log = originalConsoleLog;
    Date.now = originalDateNow;
    try {
      const apiPrompts = require('../api-prompts');
      apiPrompts.setMemdaImportAuthorityResolver(null);
    } catch { /* expected: module may already be evicted */ }
    try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The db-owner WORKER process never calls setMemdaImportAuthorityResolver /
// setSessionDiagnosticRecorder (only server.js's main-process boot code does), so must not
// be a no-op there. This drives _importMemdaSessionFile with NO resolver injected at all —
// simulating exactly the worker's process state — and proves the DB-derived default resolver
// (agent_sessions row -> jsonl_path, mirroring server.js's _resolveMemdaHistorySource DB branch)
// still supersedes a different file.
// ---------------------------------------------------------------------------------------------

test('default resolver: with no injected resolver, the DB-derived authority still supersedes a different file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-default-authority-'));
  const ctmSessionId = 'bbbbbbb2-2222-4222-8222-222222222222';
  const legacyPath = path.join(dir, `${ctmSessionId}.jsonl`);
  const providerPath = path.join(dir, `memda-${ctmSessionId}.jsonl`);
  const previousDataDir = process.env.CTM_DATA_DIR;
  try {
    process.env.CTM_DATA_DIR = dir;
    const { db, apiPrompts } = freshModules();
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });

    fs.writeFileSync(legacyPath, jsonl([
      { type: 'session_meta', provider: 'memda', sessionId: ctmSessionId, chatSessionId: ctmSessionId, cwd: dir },
    ]));
    fs.writeFileSync(providerPath, jsonl([
      { type: 'session_meta', provider: 'memda', sessionId: ctmSessionId, chatSessionId: `memda-${ctmSessionId}`, cwd: dir },
    ]));

    // Populate the DB the way a real boot/import would — an agent_sessions row pointing at the
    // LIVE provider file. Deliberately never call apiPrompts.setMemdaImportAuthorityResolver
    // (or setSessionDiagnosticRecorder): this is the worker's actual process state.
    const coreDb = db.getDomainDb('core');
    coreDb.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run(ctmSessionId, 'default-authority-test');
    coreDb.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, provider)
      VALUES (?, ?, ?, 'memda')`).run(`memda-${ctmSessionId}`, ctmSessionId, providerPath);

    const legacyResult = await apiPrompts._importMemdaSessionFile(
      { sessionId: ctmSessionId, logicalSessionKey: ctmSessionId }, legacyPath, { returnDetails: true },
    );
    assert.equal(legacyResult.errorCode, 'source_superseded',
      'the legacy file must be superseded even with no resolver injected (worker process shape)');
    assert.equal(legacyResult.changed, false);

    const providerResult = await apiPrompts._importMemdaSessionFile(
      { sessionId: ctmSessionId, logicalSessionKey: ctmSessionId }, providerPath, { returnDetails: true },
    );
    assert.notEqual(providerResult.errorCode, 'source_superseded',
      'the DB-recorded authority (provider) file must import normally');
  } finally {
    try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// growth on a stuck source must never re-arm it; a real rewrite must.
// ---------------------------------------------------------------------------------------------

test('appending to a checkpoint_too_large_stuck source does not re-arm it; rewriting the captured prefix does', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-source-growth-'));
  const filePath = path.join(dir, 'checkpoint.jsonl');
  fs.writeFileSync(filePath, '{"type":"session"}\n');
  const db = openTempDb(path.join(dir, 'db.sqlite'));
  try {
    const sessionId = 'growth-session';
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

    let nowMs = 1_700_100_000_000;
    let lastResult = null;
    for (let call = 1; call <= 10 && (!lastResult || lastResult.action !== 'stuck'); call += 1) {
      // eslint-disable-next-line no-await-in-loop
      lastResult = await migrateMemdaHistorySessionV2({
        db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'growth-worker',
        nowMs, readDelta: oversizedReadDelta,
      });
      const state = getMemdaHistoryCutoverV2(db, sessionId);
      nowMs = Math.max(nowMs + 1000, Number(state.nextRetryAtMs || 0) + 1);
    }
    assert.equal(lastResult.action, 'stuck');
    const stuckAttemptCount = getMemdaHistoryCutoverV2(db, sessionId).attemptCount;

    // The loop's own `nowMs` is not reusable past this point: on the iteration that trips
    // 'stuck' it was pushed to state.nextRetryAtMs+1 == Number.MAX_SAFE_INTEGER+1, which
    // overflows Number.isSafeInteger (a known gotcha elsewhere in this suite) — use a fresh,
    // ordinary far-future timestamp instead.
    const farFutureBaseMs = 1_700_100_300_000 + 10_000_000_000;

    // Append 1 MiB (the captured [0, capturedSize) prefix is untouched) and run three passes.
    fs.appendFileSync(filePath, 'x'.repeat(1024 * 1024));
    for (let pass = 0; pass < 3; pass += 1) {
      const farFutureMs = farFutureBaseMs + pass;
      // eslint-disable-next-line no-await-in-loop
      const result = await migrateMemdaHistorySessionV2({
        db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'growth-worker',
        nowMs: farFutureMs,
        readDelta: async () => assert.fail('growth alone must not re-enter the parser while stuck'),
      });
      assert.equal(result.action, 'wait_for_source_change', `pass ${pass} must stay parked`);
      assert.equal(result.disposition, 'wait_for_source_change');
    }
    const afterGrowth = getMemdaHistoryCutoverV2(db, sessionId);
    assert.equal(afterGrowth.state, 'failed', 'growth alone must not clear the stuck state');
    assert.equal(afterGrowth.lastErrorCode, 'checkpoint_too_large_stuck');
    assert.equal(afterGrowth.attemptCount, stuckAttemptCount,
      'attempt_count must be untouched by growth-only passes');

    // Sanity: the prefix-stability primitive itself agrees growth alone is "stable".
    const stability = await checkMemdaHistorySourcePrefixStabilityV2(filePath, {
      size: afterGrowth.importSourceSize,
      fingerprint: afterGrowth.importSourceFingerprint,
    });
    assert.equal(stability.stable, true);

    // Now rewrite the FIRST 64 KiB (the captured prefix) — this must re-arm.
    const rewritten = Buffer.alloc(fs.statSync(filePath).size);
    fs.readFileSync(filePath).copy(rewritten);
    rewritten.fill(0x79 /* 'y' */, 0, 64 * 1024);
    fs.writeFileSync(filePath, rewritten);

    const rearmedResult = await migrateMemdaHistorySessionV2({
      db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'growth-worker',
      nowMs: farFutureBaseMs + 10,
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
    assert.notEqual(rearmedResult.action, 'wait_for_source_change',
      'a rewrite of the captured prefix must re-arm the generation');
    const rearmedState = getMemdaHistoryCutoverV2(db, sessionId);
    assert.notEqual(rearmedState.lastErrorCode, 'checkpoint_too_large_stuck');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// restage-storm ceiling.
// ---------------------------------------------------------------------------------------------

test('more than RESTAGE_STORM_MAX consecutive no-progress stages within RESTAGE_STORM_WINDOW_MS trips checkpoint_restage_storm', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-restage-storm-'));
  const filePath = path.join(dir, 'restage.jsonl');
  fs.writeFileSync(filePath, '{"type":"session"}\n'.repeat(5));
  const db = openTempDb(path.join(dir, 'db.sqlite'));
  try {
    const sessionId = 'restage-storm-session';
    const sourceId = `memda:${sessionId}`;
    // A parser that always "successfully" stages a small item but pins consumedBytes at a
    // fixed offset — hasMore:true forever, so the caller keeps re-entering with the SAME
    // checkpoint. No exception is ever thrown (checkpoint_too_large_stuck's LIVELOCK_FAILURE_
    // THRESHOLD guard cannot see this class of livelock).
    const fixedOffset = 5;
    let itemCounter = 0;
    const pinnedReadDelta = async () => {
      itemCounter += 1;
      return {
        status: 'delta',
        messages: [{
          stableKey: `restage-item-${itemCounter}`,
          sessionId,
          turnId: `restage-turn-${itemCounter}`,
          kind: 'user_prompt',
          provenance: 'human',
          text: `restage message ${itemCounter}`,
          provider: 'memda',
          model: 'fixture',
          createdAtMs: 1_700_200_000_000 + itemCounter,
          positionKey: `position-${String(itemCounter).padStart(6, '0')}`,
        }],
        removedMessages: [],
        checkpoint: { version: 1, consumedBytes: fixedOffset, fold: {} },
        hasMore: true,
        fileSize: fs.statSync(filePath).size,
        bytesRead: 0,
      };
    };

    let nowMs = 1_700_200_000_000;
    let lastResult = null;
    let stageCount = 0;
    // 25 passes within a simulated 60 s window (well inside RESTAGE_STORM_WINDOW_MS), one
    // second apart — the ceiling (RESTAGE_STORM_MAX=20) must trip before the loop's own bound.
    for (let call = 0; call < 25 && (!lastResult || lastResult.action !== 'retry_scheduled' || lastResult.errorCode !== 'checkpoint_restage_storm'); call += 1) {
      nowMs += 1000;
      // eslint-disable-next-line no-await-in-loop
      lastResult = await migrateMemdaHistorySessionV2({
        db, sessionId, sourceId, filePath, parserVersion: 1, owner: 'restage-worker',
        nowMs, readDelta: pinnedReadDelta, mapMessages: (messages) => messages,
      });
      if (lastResult.action === 'stage') stageCount += 1;
    }

    assert.ok(stageCount <= RESTAGE_STORM_MAX + 1,
      `expected the storm to trip at or before RESTAGE_STORM_MAX (${RESTAGE_STORM_MAX}) stages, got ${stageCount} plain 'stage' results`);
    assert.equal(lastResult.action, 'retry_scheduled');
    assert.equal(lastResult.errorCode, 'checkpoint_restage_storm');
    assert.ok(Number.isSafeInteger(lastResult.retryAtMs));
    assert.ok(lastResult.retryAtMs >= nowMs + 5 * 60_000,
      `expected next_retry_at_ms >= now + 5min, got retryAtMs=${lastResult.retryAtMs} now=${nowMs}`);
    const state = getMemdaHistoryCutoverV2(db, sessionId);
    assert.equal(state.lastErrorCode, 'checkpoint_restage_storm');
    assert.equal(state.nextRetryAtMs, lastResult.retryAtMs);
    assert.ok(RESTAGE_STORM_WINDOW_MS <= 60_000, 'window constant must be the documented 60s');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Exercised in ISOLATION — no authority resolved at all — proving the
// cutover row's OWN recorded source_path is a real, independent guard, not just something
// that also trips while the resolved authority is always injected.
// ---------------------------------------------------------------------------------------------

test('in isolation: migrateMemdaHistorySessionV2 throws source_path_mismatch for a different file, and the row is untouched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-src-isolation-'));
  const fileA = path.join(dir, 'source-a.jsonl');
  const fileB = path.join(dir, 'source-b.jsonl');
  fs.writeFileSync(fileA, jsonl([{ type: 'session_meta', provider: 'memda', sessionId: 'src-iso', cwd: dir }]));
  // sourceSwitchAllowed
  // only refuses a GENUINELY lesser candidate (fewer rows, or a tie on rows with fewer bytes) --
  // fileB must be smaller than fileA (not merely different) for this "still refused" case to
  // still exercise the refusal path under the new, non-unconditional guard.
  fs.writeFileSync(fileB, jsonl([{ type: 'session_meta', provider: 'memda', sessionId: '', cwd: '' }]));
  const db = openTempDb(path.join(dir, 'db.sqlite'));
  try {
    const sessionId = 'src-isolation-session';
    const sourceId = `memda:${sessionId}`;
    let result = null;
    for (let pass = 0; pass < 5 && (!result || result.state !== 'active'); pass += 1) {
      // eslint-disable-next-line no-await-in-loop
      result = await migrateMemdaHistorySessionV2({
        db, sessionId, sourceId, filePath: fileA, parserVersion: 1, owner: 'src-worker',
        nowMs: 1_800_800_000_000 + pass,
      });
    }
    assert.equal(result.state, 'active', 'the first file must migrate to active before the mismatch check applies');
    const before = getMemdaHistoryCutoverV2(db, sessionId);
    assert.ok(before.sourcePath, 'source_path must be recorded after the first successful import');

    await assert.rejects(
      () => migrateMemdaHistorySessionV2({
        db, sessionId, sourceId, filePath: fileB, parserVersion: 1, owner: 'src-worker',
        nowMs: 1_800_800_100_000,
      }),
      (error) => error.code === 'source_path_mismatch',
      'a different file for the SAME sessionId/sourceId must throw source_path_mismatch',
    );

    const after = getMemdaHistoryCutoverV2(db, sessionId);
    assert.equal(after.importGeneration, before.importGeneration, 'generation must be untouched by a rejected mismatch');
    assert.equal(after.verifiedSourceSize, before.verifiedSourceSize, 'verified proof must be untouched');
    assert.equal(after.verifiedSourceFingerprint, before.verifiedSourceFingerprint, 'verified proof must be untouched');
    assert.equal(after.sourcePath, before.sourcePath, 'the recorded source_path must be untouched');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('in isolation (api layer): with no authority resolvable at all, a recorded source_path still supersedes a different file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-src-api-isolation-'));
  // Deliberately named so neither matches _defaultTranscriptPathForSession's provider
  // (memda-<id>.jsonl) or legacy (<id>.jsonl) naming convention for ANY sessionId — combined
  // with no ctm_sessions/agent_sessions/startup_tasks rows and no injected resolver, the
  // authority resolves to nothing here. This isolates the cutover-row guard.
  const fileA = path.join(dir, 'legacy-source.jsonl');
  const fileB = path.join(dir, 'other-source.jsonl');
  const previousDataDir = process.env.CTM_DATA_DIR;
  try {
    process.env.CTM_DATA_DIR = dir;
    const { db, apiPrompts } = freshModules();
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });
    const sessionId = 'ddddddd4-4444-4444-8444-444444444444';
    fs.writeFileSync(fileA, jsonl([{ type: 'session_meta', provider: 'memda', sessionId, cwd: dir }]));
    // fileB must be a GENUINELY lesser candidate (fewer bytes, tied at 0 rows) for
    // its non-unconditional guard to still refuse it -- see the isolation test above.
    fs.writeFileSync(fileB, jsonl([{ type: 'session_meta', provider: 'memda', sessionId, cwd: '' }]));

    const first = await apiPrompts._importMemdaSessionFile(
      { sessionId, logicalSessionKey: sessionId }, fileA, { returnDetails: true },
    );
    assert.notEqual(first.errorCode, 'source_superseded', 'must not fire — there is no authority to resolve here');
    assert.notEqual(first.action, 'skipped');

    const before = getMemdaHistoryCutoverV2(db.getDomainDb('firehose'), sessionId);
    assert.ok(before.sourcePath, 'source_path must be recorded after the first successful import');

    const second = await apiPrompts._importMemdaSessionFile(
      { sessionId, logicalSessionKey: sessionId }, fileB, { returnDetails: true },
    );
    assert.equal(second.errorCode, 'source_superseded', 'alone must map the migrator\'s source_path_mismatch to the superseded skip');
    assert.equal(second.changed, false);

    const after = getMemdaHistoryCutoverV2(db.getDomainDb('firehose'), sessionId);
    assert.equal(after.importGeneration, before.importGeneration);
    assert.equal(after.verifiedSourceSize, before.verifiedSourceSize);
    assert.equal(after.verifiedSourceFingerprint, before.verifiedSourceFingerprint);
  } finally {
    try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The source identity is device-free.
test('fingerprint digest is the pinned v3 formula and ignores stat.dev', async () => {
  const crypto = require('node:crypto');
  const fp = require('../lib/memda-history-source-fingerprint');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-dev-free-'));
  try {
    const file = path.join(dir, 'memda-known.jsonl');
    const bytes = Buffer.from('{"known":"bytes"}\n');
    fs.writeFileSync(file, bytes);
    const resolved = fs.realpathSync(file);
    const stat = fs.statSync(resolved);
    const expected = crypto.createHash('sha256')
      .update('memda-history-source-v3\0')
      .update(String(stat.ino)).update('\0')
      .update(String(Math.floor(stat.birthtimeMs))).update('\0')
      .update(path.basename(resolved)).update('\0')
      .update(bytes)
      .digest('hex');
    assert.equal(fp.FINGERPRINT_SCHEME, 'memda-history-source-v3');
    assert.equal(fp._digestSourcePrefixV2(bytes, resolved, stat), expected);
    assert.equal(fp._digestSourcePrefixV2(bytes, resolved, { ...stat, dev: stat.dev + 1 }), expected);
    assert.notEqual(fp._digestSourcePrefixV2(bytes, resolved, { ...stat, ino: stat.ino + 1 }), expected);
    assert.notEqual(fp._digestSourcePrefixV2(bytes, resolved, { ...stat, birthtimeMs: stat.birthtimeMs + 1000 }), expected);
    const asyncResult = await fp.fingerprintMemdaHistorySourceV2(file);
    const syncResult = fp.fingerprintMemdaHistorySourceV2Sync(file);
    assert.equal(asyncResult.fingerprint, expected);
    assert.equal(syncResult.fingerprint, expected);
    assert.equal(syncResult.fileIdentity, `${stat.ino}:${Math.floor(stat.birthtimeMs)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('incremental checkpoint identity is ino:birthtime; old dev:ino and a different ino reset', async () => {
  const { readMemdaIncrementalDelta } = require('../lib/memda-incremental-import');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-dev-free-ckpt-'));
  try {
    const file = path.join(dir, 'memda-ckpt.jsonl');
    fs.writeFileSync(file, jsonl([{ type: 'session_meta', provider: 'memda', sessionId: 's', cwd: '' }]));
    const stat = fs.statSync(file);
    const first = await readMemdaIncrementalDelta({ filePath: file });
    assert.equal(first.checkpoint.fileIdentity, `${stat.ino}:${Math.floor(stat.birthtimeMs)}`);
    assert.ok(first.checkpoint.consumedBytes > 0);
    const again = await readMemdaIncrementalDelta({ filePath: file, checkpoint: first.checkpoint });
    assert.notEqual(again.resetReason, 'source-identity-changed');
    const oldShape = await readMemdaIncrementalDelta({
      filePath: file, checkpoint: { ...first.checkpoint, fileIdentity: `${stat.dev}:${stat.ino}` },
    });
    assert.equal(oldShape.status, 'reset-required');
    assert.equal(oldShape.resetReason, 'source-identity-changed');
    const otherIno = await readMemdaIncrementalDelta({
      filePath: file, checkpoint: { ...first.checkpoint, fileIdentity: `${stat.ino + 1}:${Math.floor(stat.birthtimeMs)}` },
    });
    assert.equal(otherIno.resetReason, 'source-identity-changed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
