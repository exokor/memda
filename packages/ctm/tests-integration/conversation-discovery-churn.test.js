'use strict';

// The DB-owner worker's conversation-import discovery lane must not re-step
// unchanged sources on every pass: its scan watermark
// (`conversation_import_last_scan_at`) advances only when a full LAP completes.
//
// A memda session with a stale `import_parser_version` but a
// byte-complete v2 cutover candidates with reason 'stale_parser'; the noop step
// `_importMemdaSessionFile` takes now records the CURRENT parser version (guarded so a steady
// state writes nothing), so the session does not re-qualify on the next generation.
//
// A corpus spanning multiple bounded discovery pages (1,200 files /
// 500-per-pass = 3 pages) advances `conversation_import_last_scan_at` exactly ONCE — when the
// LAP (tracked across however many pages it took, not a single page's own conjunction)
// completes — and to the LAP's FIRST page's scan start, not the completing (3rd) page's own
// scanStart.
//
// The per-generation instrumentation log line
// (`conversation-discovery-generation`) carries the expected `byReason` counts.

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

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

// Tear an env override down IN PLACE: drop the keys the test added, then reassign the saved values
// (the same fix tests-integration/memda-tail-first-import-wiring.test.js carries for lib/env-flags.js).
// `process.env = savedEnv` would not do: the discovery walk resolves the Claude
// projects dir and the Codex roots through packages/shared/platform/fs-path.js's homeDir(), i.e. os.homedir(),
// and on this Node os.homedir() reads the process's ORIGINAL env object. Replacing process.env makes
// every later `process.env.HOME = tmp` invisible to it, so the walk kept resolving the home the FIRST
// test installed — the first test in each file passed and every later one saw an empty corpus.
function restoreEnvInPlace(saved) {
  for (const key of Object.keys(process.env)) {
    if (!Object.prototype.hasOwnProperty.call(saved, key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(saved)) process.env[key] = value;
}

function setup(envOverrides = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fx6-discovery-')));
  const savedEnv = { ...process.env };
  process.env.CTM_SKIP_DOTENV = '1';
  process.env.HOME = tmp;
  process.env.CTM_DATA_DIR = tmp;
  process.env.MEMDA_DATA_DIR = tmp;
  process.env.CTM_CONVERSATION_SOURCE_AUDIT = '0';
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetLocalModuleCache();
  const db = require('../db');
  tempDb.cloneDb(tmp, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(tmp), 'test DB must be isolated');
  const api = require('../api-prompts');
  const memdaTranscript = require('../lib/memda-transcript');
  const { MEMDA_SESSION_CACHE_PARSER_VERSION } = require('../lib/memda-session-cache');
  return {
    db, api, memdaTranscript, MEMDA_SESSION_CACHE_PARSER_VERSION, tmp,
    teardown() {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort in tests */ }
      resetLocalModuleCache();
      restoreEnvInPlace(savedEnv);
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort in tests */ }
    },
  };
}

test('a byte-complete memda noop records the parser version it verified; the session stops re-qualifying', async () => {
  const ctx = setup();
  try {
    const { db, api, memdaTranscript, MEMDA_SESSION_CACHE_PARSER_VERSION, tmp } = ctx;
    const sessionId = 'aaaaaaaa-1111-2222-3333-444444444444';
    // MEMDA_DATA_DIR=tmp (and != the real default), so lib/memda-transcript's
    // defaultSessionsDir() resolves to <tmp>/sessions — see session-utils.js's
    // pushMemdaSessionFilesAsync, which is what the discovery walk actually reads.
    const sessionsDir = path.join(tmp, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const file = path.join(sessionsDir, `${sessionId}.jsonl`);
    fs.writeFileSync(file, jsonl([
      { type: 'session_meta', provider: 'memda', sessionId, chatSessionId: sessionId, cwd: sessionsDir },
      { type: 'user', provider: 'memda', uuid: 'u-0', content: 'hello' },
      { type: 'assistant', provider: 'memda', uuid: 'a-0', content: 'hi' },
    ]));

    // Real cold import through the actual v2 migrator: activates, byte-complete, and (the
    // madeProgress path) stamps agent_sessions.import_parser_version to the current version.
    const first = await api._importMemdaSessionFile(
      { sessionId, logicalSessionKey: sessionId, modelProvider: 'anthropic' }, file, { returnDetails: true },
    );
    assert.equal(first.action, 'activate');
    assert.equal(first.disposition, 'complete');

    // Simulate a session cached from before a parser-version bump: the v2 cutover state
    // (what migrateMemdaHistorySessionV2 actually reads to decide noop-vs-append) is untouched
    // on disk/DB — only the DISPLAY-CACHE row's import_parser_version is stale, the
    // staleParser-never-clears scenario.
    db.getDomainDb('core').prepare(
      'UPDATE agent_sessions SET import_parser_version = 10 WHERE agent_session_id = ?',
    ).run(sessionId);

    const allFiles = [{
      filePath: file, projectPath: sessionsDir, projectEntry: memdaTranscript.MEMDA_PROJECT_ENTRY, sessionId,
    }];
    const candidatesBefore = await api._conversationImportCandidates(allFiles, 0);
    assert.equal(candidatesBefore.length, 1, 'the stale-parser memda session must be a discovery candidate');
    assert.equal(candidatesBefore[0].reason, 'stale_parser');

    // The noop step: the v2 cutover is already byte-complete, so migrateMemdaHistorySessionV2
    // reports action:'noop'/disposition:'complete'.
    const second = await api._importMemdaSessionFile(
      { sessionId, logicalSessionKey: sessionId, modelProvider: 'anthropic' }, file, { returnDetails: true },
    );
    assert.equal(second.action, 'noop');
    assert.equal(second.disposition, 'complete');

    const row = db.getDomainDb('core').prepare(
      'SELECT import_parser_version, file_size FROM agent_sessions WHERE agent_session_id = ?',
    ).get(sessionId);
    assert.equal(row.import_parser_version, MEMDA_SESSION_CACHE_PARSER_VERSION,
      'the noop step must record the parser version it verified');
    assert.equal(row.file_size, fs.statSync(file).size, 'the noop step must record the observed byte size');

    const candidatesAfter = await api._conversationImportCandidates(allFiles, 0);
    assert.equal(candidatesAfter.length, 0, 'the session must NOT re-qualify on the next generation');

    // Steady state: a THIRD noop step (nothing changed) must not write again — the guard in
    // _importMemdaSessionFile skips the db.projectSessionMetadata call once stored
    // version/size already agree. Assert via updated_at staying put (ctm_sessions.updated_at is
    // stamped on every real upsertSession call).
    const before = db.getDomainDb('core').prepare(
      'SELECT updated_at FROM ctm_sessions WHERE id = ?',
    ).get(sessionId);
    const third = await api._importMemdaSessionFile(
      { sessionId, logicalSessionKey: sessionId, modelProvider: 'anthropic' }, file, { returnDetails: true },
    );
    assert.equal(third.action, 'noop');
    const after = db.getDomainDb('core').prepare(
      'SELECT updated_at FROM ctm_sessions WHERE id = ?',
    ).get(sessionId);
    assert.equal(after.updated_at, before.updated_at, 'a steady-state noop must write nothing');
  } finally {
    ctx.teardown();
  }
});

test('the per-generation log line carries the expected byReason counts', async () => {
  const ctx = setup();
  try {
    const { db, api, memdaTranscript, tmp } = ctx;
    const sessionId = 'cccccccc-1111-2222-3333-444444444444';
    const sessionsDir = path.join(tmp, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const file = path.join(sessionsDir, `${sessionId}.jsonl`);
    fs.writeFileSync(file, jsonl([
      { type: 'session_meta', provider: 'memda', sessionId, chatSessionId: sessionId, cwd: sessionsDir },
      { type: 'user', provider: 'memda', uuid: 'u-0', content: 'hello' },
    ]));
    const first = await api._importMemdaSessionFile(
      { sessionId, logicalSessionKey: sessionId, modelProvider: 'anthropic' }, file, { returnDetails: true },
    );
    assert.equal(first.disposition, 'complete');
    db.getDomainDb('core').prepare(
      'UPDATE agent_sessions SET import_parser_version = 10 WHERE agent_session_id = ?',
    ).run(sessionId);

    api._resetDiscoveryGenerationLogStateForTest();
    const logLines = [];
    const originalConsoleLog = console.log;
    console.log = (...args) => {
      const line = args.map(String).join(' ');
      if (line.includes('conversation-discovery-generation')) logLines.push(line);
    };
    let disc;
    try {
      disc = await api._ensureConversationDiscovery({ now: Date.now, budgetMs: 0, forceRebuild: false });
    } finally {
      console.log = originalConsoleLog;
    }
    assert.equal(logLines.length, 1, 'exactly one generation log line must be emitted (throttle allows it — first ever)');
    const parsed = JSON.parse(logLines[0]);
    assert.equal(parsed.event, 'conversation-discovery-generation');
    assert.equal(parsed.byReason.stale_parser, 1, 'the stale-parser memda session must be counted under its reason');
    assert.equal(parsed.total, 1);
    assert.equal(parsed.generation, disc.generation);
    assert.deepEqual(parsed.byReason, disc.discoveryGeneration.byReason);
    assert.deepEqual(parsed.byProvider, disc.discoveryGeneration.byProvider);

    // Throttle: a second generation within 30s must NOT log again.
    logLines.length = 0;
    console.log = (...args) => {
      const line = args.map(String).join(' ');
      if (line.includes('conversation-discovery-generation')) logLines.push(line);
    };
    try {
      await api._ensureConversationDiscovery({ now: Date.now, budgetMs: 0, forceRebuild: true });
    } finally {
      console.log = originalConsoleLog;
    }
    assert.equal(logLines.length, 0, 'the generation log line is throttled to at most once per 30s');
  } finally {
    ctx.teardown();
  }
});

test('the scan watermark advances exactly once per lap, to the lap\'s first-page scan start', async () => {
  const ctx = setup();
  try {
    const { db, api, tmp } = ctx;
    const FILE_COUNT = 1001; // smallest N > 2*500 so 3 pages are still required (ceil(1001/500)=3)
    const MAX_FILES_PER_PASS = 500;
    const claudeDir = path.join(tmp, '.claude', 'projects', '-tmp-fx6-watermark');
    fs.mkdirSync(claudeDir, { recursive: true });

    for (let i = 0; i < FILE_COUNT; i++) {
      const sessionId = `s${String(i).padStart(6, '0')}-1111-2222-3333-444444444444`;
      const file = path.join(claudeDir, `${sessionId}.jsonl`);
      fs.writeFileSync(file, jsonl([
        { type: 'user', message: { role: 'user', content: `u${i}` }, timestamp: '2026-01-01T00:00:00.000Z' },
      ]));
      const size = fs.statSync(file).size;
      // Pre-seed agent_sessions with a MATCHING file_size and a non-empty model_provider so no
      // predicate in _conversationImportCandidates fires for a claude entry (staleParser never
      // applies to claude — only codex/memda) -- every one of the 1,200 files is a zero-candidate
      // page, so _drainImportLanes never needs to actually import any of them; this test is
      // purely about the watermark bookkeeping, not the import lane itself.
      db.projectSessionMetadata({
        session_id: sessionId,
        project_path: '/tmp/fx6-watermark',
        title: `t${i}`,
        file_size: size,
        model_provider: 'anthropic',
        import_parser_version: 1,
      });
    }

    const watermarksAfterEachPage = [];
    let pages = 0;
    let result;
    do {
      pages += 1;
      assert.ok(pages <= 6, 'runaway pass count — the lap must complete in exactly 3 pages for 1,200 files at 500/pass');
      // eslint-disable-next-line no-await-in-loop
      result = await api.runIncrementalConversationImport({
        now: Date.now, budgetMs: 0, maxFilesPerPass: MAX_FILES_PER_PASS,
      });
      watermarksAfterEachPage.push(Number(db.getSetting('conversation_import_last_scan_at', 0)));
    } while (!result.discoveryGeneration || !result.discoveryGeneration.lapComplete);

    assert.equal(pages, 3, `expected exactly 3 pages for 1,200 files at 500/pass, got ${pages}`);
    assert.equal(watermarksAfterEachPage[0], 0, 'watermark must not advance after page 1 (lap not complete)');
    assert.equal(watermarksAfterEachPage[1], 0, 'watermark must not advance after page 2 (lap not complete)');
    assert.ok(watermarksAfterEachPage[2] > 0, 'watermark must advance once the lap completes on page 3');
    assert.equal(
      watermarksAfterEachPage[2],
      result.discoveryGeneration.lapStartScanAt,
      "the watermark commits to the LAP's first-page scan start, not the completing (3rd) page's own scanStart",
    );
  } finally {
    ctx.teardown();
  }
});

// With discovery NOT forced, a paged lap keeps
// walking at slice cadence (the 60 s CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS spaces whole laps only).
test('discovery keeps paging while a lap is incomplete, then rests for the interval', async () => {
  const ctx = setup();
  try {
    const { db, api, tmp } = ctx;
    const FILE_COUNT = 1001; // > 2*500 so the walk needs 3 pages
    const MAX_FILES_PER_PASS = 500;
    const claudeDir = path.join(tmp, '.claude', 'projects', '-tmp-fx4-lap');
    fs.mkdirSync(claudeDir, { recursive: true });

    for (let i = 0; i < FILE_COUNT; i++) {
      const sessionId = `l${String(i).padStart(6, '0')}-1111-2222-3333-444444444444`;
      const file = path.join(claudeDir, `${sessionId}.jsonl`);
      fs.writeFileSync(file, jsonl([
        { type: 'user', message: { role: 'user', content: `u${i}` }, timestamp: '2026-01-01T00:00:00.000Z' },
      ]));
      const size = fs.statSync(file).size;
      db.projectSessionMetadata({
        session_id: sessionId,
        project_path: '/tmp/fx4-lap',
        title: `t${i}`,
        file_size: size,
        model_provider: 'anthropic',
        import_parser_version: 1,
      });
    }

    // Discovery is NOT forced: the one-time backfill is done, and the watermark is later than every
    // file's mtime (so nothing reads as changedColdFile either).
    db.setSetting('conversation_model_backfill_done', true);
    const start = Date.now();
    db.setSetting('conversation_import_last_scan_at', start + 600_000);

    let now = start;
    const call = async () => {
      const res = await api.runIncrementalConversationImport({
        now: () => now,
        budgetMs: 25,
        maxFilesPerPass: MAX_FILES_PER_PASS,
      });
      now += 1_000; // one slice per second — three pages land ~2 s apart, far inside the 60 s interval
      return res;
    };

    // Three consecutive pages, each < 60 s apart; the third completes the lap. The
    // generation counter must advance on every call — a re-used discovery snapshot would repeat it,
    // i.e. no new page was walked.
    const r1 = await call();
    assert.ok(r1.discoveryGeneration, 'call 1 must run discovery');
    assert.equal(r1.discoveryGeneration.lapComplete, false, 'page 1 of 3 cannot complete the lap');
    assert.equal(r1.hasMore, true, 'an incomplete lap must keep hasMore true');

    const r2 = await call();
    assert.ok(r2.discoveryGeneration,
      'call 2 (1 s later, lap incomplete) must CONTINUE the walk instead of waiting the 60 s audit interval');
    assert.equal(r2.discoveryGeneration.lapComplete, false, 'page 2 of 3 cannot complete the lap');
    assert.equal(r2.hasMore, true, 'an incomplete lap must keep hasMore true');

    const r3 = await call();
    assert.ok(r3.discoveryGeneration, 'call 3 must run the completing page');
    assert.equal(r3.discoveryGeneration.lapComplete, true, 'page 3 of 3 must complete the lap');
    assert.deepEqual(
      [r1.discoveryGeneration.generation, r2.discoveryGeneration.generation, r3.discoveryGeneration.generation],
      [1, 2, 3],
      'each call must walk a NEW page (a re-used snapshot would repeat the generation number)',
    );

    // Call 4 is still < 60 s after call 1 — a completed lap rests for the audit interval.
    const r4 = await call();
    assert.equal(r4.discoveryGeneration, undefined, 'a completed lap must not re-discover before the interval');
    assert.equal(r4.hasMore, false, 'nothing left: hasMore must be false');

    // Once the interval has elapsed, discovery runs again.
    now += 60_000;
    const r5 = await call();
    assert.ok(r5.discoveryGeneration, 'a new lap must start once the audit interval has elapsed');
  } finally {
    ctx.teardown();
  }
});
