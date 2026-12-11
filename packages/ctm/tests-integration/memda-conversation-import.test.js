'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const memdaTranscript = require('../lib/memda-transcript');
const {
  MEMDA_SESSION_CACHE_PARSER_VERSION,
} = require('../lib/memda-session-cache');
const { getSelectedMemdaHistoryWindow } = require('../lib/session-messages-page');
const { getMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');
const {
  createMemdaHistoryMigrationSupervisor,
} = require('../lib/memda-history-migration-supervisor');

function jsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

function freshModules() {
  delete require.cache[require.resolve('../db')];
  delete require.cache[require.resolve('../db-owner-client')];
  delete require.cache[require.resolve('../api-prompts')];
  const db = require('../db');
  const apiPrompts = require('../api-prompts');
  return { db, importSessionFile: apiPrompts.importSessionFile, apiPrompts };
}

async function assertParserUpgradeIsIdempotent(db, importSessionFile, dir) {
  const sessionId = 'memda-66666666-6666-4666-8666-666666666666';
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(filePath, jsonl([
    {
      type: 'session_meta', provider: 'memda', sessionId, chatSessionId: sessionId,
      cwd: '/tmp/memda-time-repair', timestamp: '2026-08-01T22:10:00.000Z',
    },
    { type: 'assistant', uuid: 'answer-before-failure', content: 'Done.', timestamp: '2026-08-01T22:10:02.917Z' },
    {
      type: 'memda_part', seq: 8, partType: 'runtime_event',
      data: { kind: 'event', type: 'task_failed', data: { error: 'provider unavailable' } },
    },
  ]));

  assert.equal(await importSessionFile(filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY), true);
  const coreDb = db.getDomainDb('core');
  const firehoseDb = db.getDomainDb('firehose');
  const before = getSelectedMemdaHistoryWindow(firehoseDb, { sessionId, limit: 100 });
  assert.equal(before.sourceAuthority, 'v2');
  assert.deepEqual(before.messages.map(({ role, text }) => ({ role, text })), [
    { role: 'assistant', text: 'Done.' },
  ]);
  const stableKeysBefore = before.messages.map((message) => message.stableKey);

  coreDb.prepare(`UPDATE agent_sessions SET import_parser_version=? WHERE agent_session_id=?`)
    .run(MEMDA_SESSION_CACHE_PARSER_VERSION - 1, sessionId);
  firehoseDb.prepare(`UPDATE conversation_session_cutover_v2 SET verified_parser_version=?
    WHERE session_id=?`).run(MEMDA_SESSION_CACHE_PARSER_VERSION - 1, sessionId);
  firehoseDb.prepare(`UPDATE conversation_ingest_cursor_v2 SET parser_version=?
    WHERE source_id=?`).run(MEMDA_SESSION_CACHE_PARSER_VERSION - 1, `memda:${sessionId}`);

  assert.equal(await importSessionFile(filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY), true);
  const after = getSelectedMemdaHistoryWindow(firehoseDb, { sessionId, limit: 100 });
  assert.deepEqual(after.messages.map((message) => message.stableKey), stableKeysBefore);
  assert.equal(getMemdaHistoryCutoverV2(firehoseDb, sessionId).verifiedParserVersion,
    MEMDA_SESSION_CACHE_PARSER_VERSION);
  assert.equal(await importSessionFile(filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY), false);
}

test('Memda upgrade enrolls a source even when legacy cache metadata appears fresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-conversation-import-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  try {
    process.env.CTM_DATA_DIR = dir;
    const { db, importSessionFile } = freshModules();
    db.initDb(path.join(dir, 'task-manager.db'));

    const sessionId = 'memda-55555555-5555-4555-8555-555555555555';
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    fs.writeFileSync(filePath, jsonl([
      {
        type: 'session_meta',
        provider: 'memda',
        sessionId,
        chatSessionId: sessionId,
        cwd: '/tmp/memda-import-repo',
        modelId: 'claude-opus-4-8',
        modelProvider: 'anthropic',
        timestamp: '2026-05-31T06:00:00.000Z',
      },
      {
        type: 'user',
        provider: 'memda',
        content: 'latest prompt',
        timestamp: '2026-05-31T06:01:00.000Z',
      },
      {
        type: 'memda_part',
        partType: 'text',
        timestamp: '2026-05-31T06:02:00.000Z',
        data: { text: 'latest answer preserved even though the turn was cancelled' },
      },
      {
        type: 'memda_part',
        partType: 'cancelled',
        timestamp: '2026-05-31T06:03:00.000Z',
        data: {},
      },
    ]));

    db.projectSessionMetadata({
      session_id: sessionId,
      project_path: '/tmp/old',
      user_msg_count: 1,
      assistant_msg_count: 0,
      title: 'old',
      first_message: 'old prompt',
      file_size: fs.statSync(filePath).size,
      session_created_at: '2026-05-30T00:00:00.000Z',
      hostname: os.hostname(),
      model_provider: 'anthropic',
      model_id: 'claude-opus-4-8',
      import_parser_version: MEMDA_SESSION_CACHE_PARSER_VERSION,
    });

    assert.equal(await importSessionFile(filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY), true);

    const conversation = db.getSessionRowConversation(sessionId);
    assert.equal(conversation.file_size, fs.statSync(filePath).size);
    assert.equal(conversation.import_parser_version, MEMDA_SESSION_CACHE_PARSER_VERSION);
    assert.equal(conversation.project_path, '/tmp/memda-import-repo');
    const selected = getSelectedMemdaHistoryWindow(db.getDomainDb('firehose'), { sessionId, limit: 100 });
    assert.equal(selected.sourceAuthority, 'v2');
    assert.deepEqual(selected.messages.map(({ role, text }) => ({ role, text })), [
      { role: 'user', text: 'latest prompt' },
      { role: 'assistant', text: 'latest answer preserved even though the turn was cancelled' },
    ]);
    const richSource = db.getConversationSource(`memda:${sessionId}`);
    assert.equal(richSource == null, true,
      'v2 import must not enroll the retired rich-row projection source');
    assert.equal(db.getDb().prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name LIKE 'session_message_rows%' LIMIT 1",
    ).get(), undefined);
    const unchanged = await importSessionFile(
      filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY, { returnDetails: true },
    );
    assert.equal(unchanged.reason, 'noop',
      `persisted source HWM makes the next unchanged import a no-op: ${JSON.stringify(unchanged)}`);
    assert.equal(unchanged.action, 'noop', 'the bridge must retain the typed migration action');
    await assertParserUpgradeIsIdempotent(db, importSessionFile, dir);
  } finally {
    try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memda bridge preserves bounded stage, append, and cursor-only progress for immediate supervisor continuation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-conversation-bridge-progress-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  try {
    process.env.CTM_DATA_DIR = dir;
    const { db, importSessionFile } = freshModules();
    db.initDb(path.join(dir, 'task-manager.db'));
    const sessionId = 'memda-88888888-8888-4888-8888-888888888888';
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    const rows = [{
      type: 'session_meta', provider: 'memda', sessionId, chatSessionId: sessionId, cwd: dir,
    }];
    for (let index = 0; index < 1_200; index += 1) {
      rows.push({
        type: 'user', provider: 'memda', uuid: `progress-${index}`,
        content: `bounded progress ${index} ${'x'.repeat(512)}`,
      });
    }
    fs.writeFileSync(filePath, jsonl(rows));
    assert.ok(fs.statSync(filePath).size > 256 * 1024);

    const supervisor = createMemdaHistoryMigrationSupervisor({
      listJobs: async () => [{
        sessionId, sourceId: `memda:${sessionId}`, filePath,
        observedSize: fs.statSync(filePath).size,
        observedMtimeMs: fs.statSync(filePath).mtimeMs,
      }],
      runSession: () => importSessionFile(
        filePath,
        dir,
        memdaTranscript.MEMDA_PROJECT_ENTRY,
        { returnDetails: true, transcriptMaxBytes: 256 * 1024, memdaSessionId: sessionId },
      ),
      autoSchedule: false,
    });
    await supervisor.start();
    const first = await supervisor.runNow();
    assert.equal(first.action, 'continued');
    assert.equal(first.result.action, 'stage');
    assert.equal(first.result.disposition, 'continue_now');
    assert.equal(first.result.errorCode, '');
    assert.equal(supervisor.status().queued, 1);
    supervisor.close();

    const cursorSessionId = 'memda-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const cursorPath = path.join(dir, `${cursorSessionId}.jsonl`);
    fs.writeFileSync(cursorPath, jsonl([
      { type: 'session_meta', provider: 'memda', sessionId: cursorSessionId,
        chatSessionId: cursorSessionId, cwd: dir },
      { type: 'user', provider: 'memda', uuid: 'cursor-initial', content: 'initial row' },
    ]) + '{}\n'.repeat(25_000));
    const activated = await importSessionFile(
      cursorPath,
      dir,
      memdaTranscript.MEMDA_PROJECT_ENTRY,
      { returnDetails: true, memdaSessionId: cursorSessionId },
    );
    assert.equal(activated.action, 'activate');
    fs.appendFileSync(cursorPath, jsonl([{
      type: 'user', provider: 'memda', uuid: 'cursor-appended', content: 'appended row',
    }]) + '{}\n'.repeat(200_000));

    const cursorSupervisor = createMemdaHistoryMigrationSupervisor({
      listJobs: async () => [{
        sessionId: cursorSessionId, sourceId: `memda:${cursorSessionId}`, filePath: cursorPath,
        observedSize: fs.statSync(cursorPath).size,
        observedMtimeMs: fs.statSync(cursorPath).mtimeMs,
      }],
      runSession: () => importSessionFile(
        cursorPath,
        dir,
        memdaTranscript.MEMDA_PROJECT_ENTRY,
        { returnDetails: true, transcriptMaxBytes: 256 * 1024, memdaSessionId: cursorSessionId },
      ),
      autoSchedule: false,
    });
    await cursorSupervisor.start();
    const appended = await cursorSupervisor.runNow();
    assert.equal(appended.action, 'continued');
    assert.equal(appended.result.action, 'append');
    assert.equal(appended.result.disposition, 'continue_now');
    const cursorOnly = await cursorSupervisor.runNow();
    assert.equal(cursorOnly.action, 'continued');
    assert.equal(cursorOnly.result.action, 'noop');
    assert.equal(cursorOnly.result.disposition, 'continue_now');
    assert.ok(cursorOnly.result.bytesRead > 0);
    assert.equal(cursorOnly.result.hasMore, true);
    cursorSupervisor.close();
  } finally {
    try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memda bridge returns a typed quiescent result when its source disappears', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-conversation-missing-source-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  try {
    process.env.CTM_DATA_DIR = dir;
    const { db, importSessionFile } = freshModules();
    db.initDb(path.join(dir, 'task-manager.db'));
    const sessionId = 'memda-99999999-9999-4999-8999-999999999999';
    const result = await importSessionFile(
      path.join(dir, `${sessionId}.jsonl`),
      dir,
      memdaTranscript.MEMDA_PROJECT_ENTRY,
      { returnDetails: true, memdaSessionId: sessionId },
    );
    assert.deepEqual(result, {
      changed: false,
      partial: true,
      hasMore: true,
      action: 'wait_for_source_change',
      reason: 'missing-file',
      disposition: 'wait_for_source_change',
      deferred: true,
      retryAtMs: null,
      errorCode: 'source_missing',
      observedSize: 0,
      observedMtimeMs: 0,
      observationErrorCode: 'ENOENT',
    });
    const missingIdentity = await importSessionFile(
      '', dir, memdaTranscript.MEMDA_PROJECT_ENTRY, { returnDetails: true },
    );
    assert.equal(missingIdentity.action, 'failed_permanent');
    assert.equal(missingIdentity.disposition, 'failed_permanent');
    assert.equal(missingIdentity.hasMore, true);
    assert.equal(missingIdentity.errorCode, 'missing_session_id');
  } finally {
    try { require('../db').closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stuck Memda bridge preserves wait disposition without metadata writes or log floods', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-conversation-stuck-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let originalProjectSessionMetadata = null;
  const originalConsoleLog = console.log;
  try {
    process.env.CTM_DATA_DIR = dir;
    const { db, importSessionFile, apiPrompts } = freshModules();
    db.initDb(path.join(dir, 'task-manager.db'));
    const sessionId = 'memda-77777777-7777-4777-8777-777777777777';
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    fs.writeFileSync(filePath, jsonl([
      { type: 'session_meta', provider: 'memda', sessionId, chatSessionId: sessionId, cwd: dir },
      { type: 'user', provider: 'memda', uuid: 'u1', content: 'redacted fixture prompt' },
      { type: 'assistant', provider: 'memda', uuid: 'a1', parentUuid: 'u1', content: 'redacted fixture answer' },
    ]));
    assert.equal(await importSessionFile(filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY), true);

    const firehoseDb = db.getDomainDb('firehose');
    firehoseDb.prepare(`UPDATE conversation_session_cutover_v2
      SET state='failed',
          import_source_fingerprint=verified_source_fingerprint,
          import_source_size=verified_source_size,
          import_byte_offset=verified_source_size,
          import_parser_version=verified_parser_version,
          next_retry_at_ms=?,
          last_error_code='checkpoint_too_large_stuck',
          lease_owner='',
          lease_expires_at_ms=0
      WHERE session_id=?`).run(Number.MAX_SAFE_INTEGER, sessionId);

    let metadataWrites = 0;
    originalProjectSessionMetadata = db.projectSessionMetadata;
    db.projectSessionMetadata = (...args) => {
      metadataWrites += 1;
      return originalProjectSessionMetadata(...args);
    };
    const logLines = [];
    console.log = (...args) => logLines.push(args.map(String).join(' '));
    apiPrompts._resetMemdaMigrationLogStateForTest();
    assert.equal(apiPrompts._memdaMigrationMadeProgress({ action: 'noop', bytesRead: 1 }), true);
    assert.equal(apiPrompts._memdaMigrationMadeProgress({ action: 'noop', bytesRead: 0 }), false);

    const first = await importSessionFile(
      filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY, { returnDetails: true },
    );
    const second = await importSessionFile(
      filePath, dir, memdaTranscript.MEMDA_PROJECT_ENTRY, { returnDetails: true },
    );
    assert.equal(first.disposition, 'wait_for_source_change');
    assert.equal(first.deferred, true);
    assert.equal(first.retryAtMs, null);
    assert.equal(first.errorCode, 'checkpoint_too_large_stuck');
    assert.equal(second.disposition, 'wait_for_source_change');
    assert.equal(metadataWrites, 0, 'unchanged deferred results must not rewrite session metadata');
    const migrationLogs = logLines.filter((line) => line.includes('memda-history-v2-migration-step'));
    assert.equal(migrationLogs.length, 1, 'the first state transition is logged and its duplicate is suppressed');
    assert.doesNotMatch(migrationLogs[0], /redacted fixture prompt|redacted fixture answer|\.jsonl/);
  } finally {
    console.log = originalConsoleLog;
    try {
      const db = require('../db');
      if (originalProjectSessionMetadata) db.projectSessionMetadata = originalProjectSessionMetadata;
      db.closeDb({ checkpointMode: 'NONE' });
    } catch {}
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
