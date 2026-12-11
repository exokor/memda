'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const {
  acquireMemdaHistoryMigrationLock,
} = require('../lib/memda-history-migration-lock');
const {
  runMemdaHistoryMigrationCommand,
} = require('../lib/memda-history-migration-command');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-history-cli-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const sourcePath = path.join(dir, 'memda-session.jsonl');
  const sessionId = 'cli-session';
  const Database = loadSqliteDriver({ source: 'memda-history-cli-test' });
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY,
    ctm_session_id TEXT,
    provider TEXT,
    model_provider TEXT,
    project_path TEXT,
    jsonl_path TEXT,
    modified_at INTEGER
  )`);
  fs.writeFileSync(sourcePath, [
    { type: 'session_meta', provider: 'memda', sessionId, chatSessionId: sessionId, cwd: dir },
    { type: 'user', provider: 'memda', uuid: 'u1', content: 'private prompt', timestamp: '2026-08-12T01:00:00.000Z' },
    { type: 'assistant', provider: 'memda', uuid: 'a1', parentUuid: 'u1', content: 'private answer', timestamp: '2026-08-12T01:00:01.000Z' },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
  db.prepare(`INSERT INTO agent_sessions
    (agent_session_id,ctm_session_id,provider,model_provider,project_path,jsonl_path,modified_at)
    VALUES (?,?,?,?,?,?,?)`).run(sessionId, sessionId, 'memda', 'memda', dir, sourcePath, 1);
  db.close();
  return {
    dir, dbPath, sourcePath, sessionId,
    close() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('dry-run is read-only and write mode migrates, resumes, verifies, and redacts transcript text', async () => {
  const f = fixture();
  try {
    const before = fs.statSync(f.dbPath).size;
    const dry = await runMemdaHistoryMigrationCommand({ dbPath: f.dbPath, mode: 'dry-run' });
    assert.equal(dry.exitCode, 2);
    assert.equal(dry.sessions[0].sessionId, f.sessionId);
    assert.equal(JSON.stringify(dry).includes('private prompt'), false);
    const Database = loadSqliteDriver({ source: 'memda-history-cli-readonly-assert' });
    const readonly = new Database(f.dbPath, { readonly: true, fileMustExist: true });
    assert.equal(readonly.prepare(`SELECT COUNT(*) AS n FROM sqlite_master
      WHERE type='table' AND name='conversation_session_cutover_v2'`).get().n, 0);
    readonly.close();
    assert.equal(fs.statSync(f.dbPath).size, before);

    const migrated = await runMemdaHistoryMigrationCommand({
      dbPath: f.dbPath, mode: 'resume', sessionId: f.sessionId, maxSteps: 20,
    });
    assert.equal(migrated.exitCode, 0);
    assert.equal(migrated.sessions[0].state, 'active');
    assert.equal(JSON.stringify(migrated).includes('private answer'), false);

    const status = await runMemdaHistoryMigrationCommand({ dbPath: f.dbPath, mode: 'status' });
    assert.equal(status.exitCode, 0);
    assert.equal(status.sessions[0].state, 'active');
    const verified = await runMemdaHistoryMigrationCommand({
      dbPath: f.dbPath, mode: 'verify', sessionId: f.sessionId,
    });
    assert.equal(verified.exitCode, 0);
    assert.equal(verified.sessions[0].verified, true);
  } finally {
    f.close();
  }
});

test('actual migration command resumes native v43 history while status, verify and dry-run leave old schema untouched', async t => {
  const f = fixture();
  t.after(() => f.close());
  const Database = loadSqliteDriver({ source: 'memda-history-cli-v43-fixture' });
  const store = require('../lib/conversation-store-v2');
  const { ensureMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');
  const seed = new Database(f.dbPath);
  let generationBefore, contentBefore, cursorBefore, outboxBefore;
  try {
    store.ensureConversationStoreV2(seed);
    ensureMemdaHistoryCutoverV2(seed);
    store.commitConversationBatchV2(seed, { items: [{ stableKey: 'memda-cli-existing-item', sessionId: 'memda-cli-existing',
      turnId: 'existing-turn', kind: 'user_prompt', provenance: 'human', text: 'Existing CLI canonical text.',
      provider: 'claude', model: null, createdAtMs: 1000, positionKey: '0001' }],
    cursor: { sourceId: 'claude:memda-cli-existing', provider: 'claude', sourceFingerprint: 'existing-source',
      byteOffset: 10, sourceSize: 10, parserVersion: 2 }, nowMs: 2000 });
    seed.exec(`ALTER TABLE conversation_session_generation_v2 DROP COLUMN history_lifetime_id;
      CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT);
      INSERT INTO settings VALUES ('schema_version','43');`);
    generationBefore = seed.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('memda-cli-existing');
    contentBefore = store.readConversationItemsV2(seed, { sessionId: 'memda-cli-existing' });
    cursorBefore = store.getConversationCursorV2(seed, { sourceId: 'claude:memda-cli-existing', provider: 'claude' });
    outboxBefore = seed.prepare('SELECT * FROM conversation_projection_outbox_v2 WHERE session_id=?').all('memda-cli-existing');
  } finally { seed.close(); }
  for (const mode of ['status', 'verify', 'dry-run']) {
    await runMemdaHistoryMigrationCommand({ dbPath: f.dbPath, sessionId: f.sessionId, mode });
    const read = new Database(f.dbPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(read.prepare('PRAGMA table_info(conversation_session_generation_v2)').all().some(row => row.name === 'history_lifetime_id'), false, mode);
      assert.deepEqual(read.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('memda-cli-existing'), generationBefore);
      assert.deepEqual(store.readConversationItemsV2(read, { sessionId: 'memda-cli-existing' }), contentBefore);
      assert.deepEqual(store.getConversationCursorV2(read, { sourceId: 'claude:memda-cli-existing', provider: 'claude' }), cursorBefore);
      assert.deepEqual(read.prepare('SELECT * FROM conversation_projection_outbox_v2 WHERE session_id=?').all('memda-cli-existing'), outboxBefore);
      assert.equal(read.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, '43');
    } finally { read.close(); }
  }
  const resumed = await runMemdaHistoryMigrationCommand({ dbPath: f.dbPath, sessionId: f.sessionId, mode: 'resume', maxSteps: 20 });
  assert.equal(resumed.exitCode, 0, JSON.stringify(resumed));
  assert.equal(resumed.sessions[0].state, 'active');
  const verified = await runMemdaHistoryMigrationCommand({ dbPath: f.dbPath, sessionId: f.sessionId, mode: 'verify' });
  assert.equal(verified.exitCode, 0);
  assert.equal(verified.sessions[0].verified, true);
  const read = new Database(f.dbPath, { readonly: true, fileMustExist: true });
  try {
    const { history_lifetime_id, ...generation } = read.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('memda-cli-existing');
    assert.match(history_lifetime_id, /^[0-9a-f]{32}$/);
    assert.deepEqual(generation, generationBefore);
    assert.deepEqual(store.readConversationItemsV2(read, { sessionId: 'memda-cli-existing' }), contentBefore);
    assert.deepEqual(store.getConversationCursorV2(read, { sourceId: 'claude:memda-cli-existing', provider: 'claude' }), cursorBefore);
    assert.deepEqual(read.prepare('SELECT * FROM conversation_projection_outbox_v2 WHERE session_id=?').all('memda-cli-existing'), outboxBefore);
    assert.deepEqual(store.readConversationItemsV2(read, { sessionId: f.sessionId }).map(row => row.text), ['private prompt', 'private answer']);
    const born = read.prepare('SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?').get(f.sessionId).history_lifetime_id;
    assert.match(born, /^[0-9a-f]{32}$/);
    assert.notEqual(born, history_lifetime_id);
    assert.equal(read.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, '43');
  } finally { read.close(); }
});

test('write mode refuses a live server lock while status remains available', async () => {
  const f = fixture();
  const lock = await acquireMemdaHistoryMigrationLock(f.dbPath, { owner: 'server-test' });
  try {
    const refused = await runMemdaHistoryMigrationCommand({ dbPath: f.dbPath, mode: 'resume' });
    assert.equal(refused.exitCode, 5);
    assert.equal(refused.errorCode, 'migration_process_active');
    const status = await runMemdaHistoryMigrationCommand({ dbPath: f.dbPath, mode: 'status' });
    assert.notEqual(status.exitCode, 5);
  } finally {
    await lock.release();
    f.close();
  }
});

test('migration lock is private, exclusive, and stale-owner recoverable', async () => {
  const f = fixture();
  try {
    const first = await acquireMemdaHistoryMigrationLock(f.dbPath, { owner: 'one' });
    assert.equal(fs.statSync(first.path).mode & 0o777, 0o600);
    await assert.rejects(
      acquireMemdaHistoryMigrationLock(f.dbPath, { owner: 'two' }),
      (error) => error.code === 'migration_process_active',
    );
    await first.release();
    const second = await acquireMemdaHistoryMigrationLock(f.dbPath, { owner: 'two' });
    await second.release();
    fs.writeFileSync(`${f.dbPath}.memda-history-v2.lock`, JSON.stringify({ pid: 99999999, token: 'stale' }), { mode: 0o600 });
    const recovered = await acquireMemdaHistoryMigrationLock(f.dbPath, { owner: 'three' });
    await recovered.release();
  } finally {
    f.close();
  }
});

test('migration lock never steals an incomplete live reservation', async () => {
  const f = fixture();
  const lockPath = `${f.dbPath}.memda-history-v2.lock`;
  try {
    fs.writeFileSync(lockPath, '', { mode: 0o600, flag: 'wx' });
    await assert.rejects(
      acquireMemdaHistoryMigrationLock(f.dbPath, { owner: 'contender' }),
      (error) => error.code === 'migration_process_active',
    );
    assert.equal(fs.existsSync(lockPath), true);
  } finally {
    fs.rmSync(lockPath, { force: true });
    f.close();
  }
});

test('installed CLI defaults to the npx user data path and reports work without exposing transcript text', () => {
  const f = fixture();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-history-cli-home-'));
  try {
    const dataDir = path.join(home, '.memda', 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.copyFileSync(f.dbPath, path.join(dataDir, 'task-manager.db'));
    const env = { ...process.env, HOME: home };
    delete env.CTM_DATA_DIR;
    // tests/env-guard.js rides NODE_OPTIONS into this spawned child too, and would
    // otherwise strip CTM_DATA_DIR and hand the child a fresh empty tmpdir instead of
    // the npx-style HOME-relative path this test is proving -- CTM_TEST_CHILD_DATA_DIR
    // is the documented opt-out that keeps the exact intended path.
    env.CTM_TEST_CHILD_DATA_DIR = dataDir;
    const result = spawnSync(process.execPath, [
      path.resolve(__dirname, '..', 'bin', 'migrate-memda-coding-history-v2.js'),
      '--status',
    ], { env, encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.sessions[0].sessionId, f.sessionId);
    assert.equal(output.sessions[0].state, 'legacy');
    assert.doesNotMatch(result.stdout + result.stderr, /private prompt|private answer/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    f.close();
  }
});

test('manual migration discovers authoritative agent sessions in core.db after domain split', async () => {
  const f = fixture();
  try {
    const Database = loadSqliteDriver({ source: 'memda-history-cli-core-fixture' });
    const base = new Database(f.dbPath);
    const row = base.prepare('SELECT * FROM agent_sessions').get();
    base.prepare('DELETE FROM agent_sessions').run();
    base.exec('CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT)');
    base.prepare('INSERT INTO settings(key,value) VALUES (?,?)')
      .run('domain_routing_flip:core', JSON.stringify('flipped'));
    base.close();
    const core = new Database(path.join(f.dir, 'core.db'));
    core.exec(`CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      provider TEXT,
      model_provider TEXT,
      project_path TEXT,
      jsonl_path TEXT,
      modified_at INTEGER
    )`);
    core.prepare(`INSERT INTO agent_sessions
      (agent_session_id,ctm_session_id,provider,model_provider,project_path,jsonl_path,modified_at)
      VALUES (?,?,?,?,?,?,?)`).run(
      row.agent_session_id, row.ctm_session_id, row.provider, row.model_provider,
      row.project_path, row.jsonl_path, row.modified_at,
    );
    core.close();

    const result = await runMemdaHistoryMigrationCommand({ dbPath: f.dbPath, mode: 'status' });
    assert.equal(result.exitCode, 2);
    assert.equal(result.sessions[0].sessionId, f.sessionId);
  } finally {
    f.close();
  }
});

test('resume reports a persisted stuck checkpoint once instead of spinning to maxSteps', async () => {
  const f = fixture();
  try {
    const activated = await runMemdaHistoryMigrationCommand({
      dbPath: f.dbPath, mode: 'resume', sessionId: f.sessionId, maxSteps: 20,
    });
    assert.equal(activated.exitCode, 0);

    const Database = loadSqliteDriver({ source: 'memda-history-cli-stuck-fixture' });
    const db = new Database(f.dbPath);
    db.prepare(`UPDATE conversation_session_cutover_v2
      SET state='failed',
          import_source_fingerprint=verified_source_fingerprint,
          import_source_size=verified_source_size,
          import_byte_offset=verified_source_size,
          import_parser_version=verified_parser_version,
          next_retry_at_ms=?,
          last_error_code='checkpoint_too_large_stuck',
          lease_owner='',
          lease_expires_at_ms=0
      WHERE session_id=?`).run(Number.MAX_SAFE_INTEGER, f.sessionId);
    db.close();

    const result = await runMemdaHistoryMigrationCommand({
      dbPath: f.dbPath, mode: 'resume', sessionId: f.sessionId, maxSteps: 7,
    });
    assert.equal(result.exitCode, 2);
    assert.equal(result.steps, 1, 'deferred work must stop after one non-progress observation');
    assert.equal(result.sessions[0].disposition, 'wait_for_source_change');
    assert.equal(result.sessions[0].errorCode, 'checkpoint_too_large_stuck');
    assert.equal(JSON.stringify(result).includes(f.sourcePath), false, 'summary must redact source paths');

    // Pure append growth deliberately does NOT re-arm a checkpoint_too_large_stuck
    // session anymore (see
    // lib/memda-history-source-fingerprint.js's checkMemdaHistorySourcePrefixStabilityV2
    // doc comment): re-fingerprinting only the CAPTURED [0, capturedSize) prefix window
    // means growth past that point is normal and stays "stable". Only truncation or a
    // rewrite of that existing prefix counts as a real source change, so this test
    // rewrites (truncates + overwrites) the source instead of appending to it.
    fs.writeFileSync(f.sourcePath, [
      { type: 'session_meta', provider: 'memda', sessionId: f.sessionId, chatSessionId: f.sessionId, cwd: f.dir },
      { type: 'user', provider: 'memda', uuid: 'u1', content: 'private prompt (rewritten)', timestamp: '2026-08-12T01:00:00.000Z' },
      { type: 'assistant', provider: 'memda', uuid: 'a1', parentUuid: 'u1', content: 'private answer', timestamp: '2026-08-12T01:00:01.000Z' },
      { type: 'user', provider: 'memda', uuid: 'u2', parentUuid: 'a1', content: 'new observation', timestamp: '2026-08-12T01:00:02.000Z' },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
    const rearmed = await runMemdaHistoryMigrationCommand({
      dbPath: f.dbPath, mode: 'resume', sessionId: f.sessionId, maxSteps: 7,
    });
    assert.equal(rearmed.exitCode, 0, JSON.stringify(rearmed));
    assert.equal(rearmed.sessions[0].state, 'active');
    assert.ok(rearmed.steps < 7, 'a genuine source rewrite should re-arm without exhausting the step budget');
    const verifiedDb = new Database(f.dbPath, { readonly: true, fileMustExist: true });
    assert.equal(verifiedDb.prepare(`SELECT attempt_count AS attempts
      FROM conversation_session_cutover_v2 WHERE session_id=?`).get(f.sessionId).attempts, 0,
    'a changed source observation resets the old deterministic-failure counter');
    verifiedDb.close();
  } finally {
    f.close();
  }
});

test('resume all returns immediately after the first deferred session', async () => {
  const f = fixture();
  try {
    const secondSessionId = 'cli-session-second';
    const secondSourcePath = path.join(f.dir, 'memda-session-second.jsonl');
    fs.writeFileSync(secondSourcePath, [
      { type: 'session_meta', provider: 'memda', sessionId: secondSessionId,
        chatSessionId: secondSessionId, cwd: f.dir },
      { type: 'user', provider: 'memda', uuid: 'u-second', content: 'second private prompt',
        timestamp: '2026-08-12T02:00:00.000Z' },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
    const Database = loadSqliteDriver({ source: 'memda-history-cli-multi-stuck-fixture' });
    let db = new Database(f.dbPath);
    db.prepare(`INSERT INTO agent_sessions
      (agent_session_id,ctm_session_id,provider,model_provider,project_path,jsonl_path,modified_at)
      VALUES (?,?,?,?,?,?,?)`).run(
      secondSessionId, secondSessionId, 'memda', 'memda', f.dir, secondSourcePath, 0,
    );
    db.close();

    const activated = await runMemdaHistoryMigrationCommand({
      dbPath: f.dbPath, mode: 'resume', maxSteps: 40,
    });
    assert.equal(activated.exitCode, 0, JSON.stringify(activated));
    assert.equal(activated.sessions.length, 2);

    db = new Database(f.dbPath);
    const stuck = db.prepare(`UPDATE conversation_session_cutover_v2
      SET state='failed',
          import_source_fingerprint=verified_source_fingerprint,
          import_source_size=verified_source_size,
          import_byte_offset=verified_source_size,
          import_parser_version=verified_parser_version,
          next_retry_at_ms=?,
          last_error_code='checkpoint_too_large_stuck',
          lease_owner='',
          lease_expires_at_ms=0`)
      .run(Number.MAX_SAFE_INTEGER);
    assert.equal(stuck.changes, 2);
    db.close();

    const result = await runMemdaHistoryMigrationCommand({
      dbPath: f.dbPath, mode: 'resume', maxSteps: 10_000,
    });
    assert.equal(result.exitCode, 2);
    assert.equal(result.steps, 1, 'resume all must stop after the first deferred invocation');
    assert.equal(result.sessions.length, 1, 'only the first deferred summary is returned');
    assert.equal(result.sessions[0].disposition, 'wait_for_source_change');
    assert.equal(result.sessions[0].sessionId, f.sessionId, 'inventory order remains deterministic');
    assert.doesNotMatch(JSON.stringify(result), /second private prompt|\.jsonl/);
  } finally {
    f.close();
  }
});

test('global maxSteps never emits a phantom summary for an unattempted later session', async () => {
  const f = fixture();
  try {
    const secondSessionId = 'cli-session-unattempted';
    const secondSourcePath = path.join(f.dir, 'memda-session-unattempted.jsonl');
    fs.writeFileSync(secondSourcePath, [
      { type: 'session_meta', provider: 'memda', sessionId: secondSessionId,
        chatSessionId: secondSessionId, cwd: f.dir },
      { type: 'user', provider: 'memda', uuid: 'u-unattempted', content: 'not attempted',
        timestamp: '2026-08-12T03:00:00.000Z' },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
    const Database = loadSqliteDriver({ source: 'memda-history-cli-step-budget-fixture' });
    const db = new Database(f.dbPath);
    db.prepare(`INSERT INTO agent_sessions
      (agent_session_id,ctm_session_id,provider,model_provider,project_path,jsonl_path,modified_at)
      VALUES (?,?,?,?,?,?,?)`).run(
      secondSessionId, secondSessionId, 'memda', 'memda', f.dir, secondSourcePath, 0,
    );
    db.close();

    const result = await runMemdaHistoryMigrationCommand({
      dbPath: f.dbPath, mode: 'resume', maxSteps: 1,
    });
    assert.equal(result.exitCode, 2);
    assert.equal(result.steps, 1);
    assert.equal(result.sessions.length, 1,
      'a globally exhausted budget must not summarize an unattempted source');
    assert.equal(result.sessions[0].sessionId, f.sessionId);
    assert.notEqual(result.sessions[0].errorCode, 'migration_result_contract_violation');
  } finally {
    f.close();
  }
});

// The live incident was a fully caught-up session
// (source unchanged, byte-parity with what was already imported) getting re-polled every 2s and
// exiting 2 ("workRemaining") on every pass forever. Re-resuming an already-active, unchanged
// session must exit 0, not 2 — this is the exact re-poll the supervisor performs on a caught-up
// session, driven straight through the public CLI surface (no internal mocking).
test('re-resuming an already-active, unchanged session is caught up and exits 0', async () => {
  const f = fixture();
  try {
    const first = await runMemdaHistoryMigrationCommand({
      dbPath: f.dbPath, mode: 'resume', sessionId: f.sessionId, maxSteps: 20,
    });
    assert.equal(first.exitCode, 0);
    assert.equal(first.sessions[0].state, 'active');

    // Re-poll the same, unchanged source — this is what the supervisor does on every pass of a
    // caught-up session. It must not be reported as work remaining.
    const rePolled = await runMemdaHistoryMigrationCommand({
      dbPath: f.dbPath, mode: 'resume', sessionId: f.sessionId, maxSteps: 20,
    });
    assert.equal(rePolled.exitCode, 0, JSON.stringify(rePolled));
    assert.equal(rePolled.sessions[0].state, 'active');
    assert.equal(rePolled.sessions[0].hasMore, false);
    assert.notEqual(rePolled.sessions[0].errorCode, 'migration_result_contract_violation');
  } finally {
    f.close();
  }
});
