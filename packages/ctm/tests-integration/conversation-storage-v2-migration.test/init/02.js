'use strict';
const S = require('../state');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');



// rebuildMemdaFromCtm threads
// `shouldCancel` into its batch loop -- workers/db-owner-worker.js's rebuildMemdaProjection
// op wires this to the db-owner task's cancellation so a redrive request from
// bin/conversation-storage-reconcile.js can be stopped cooperatively mid-batch, leaving the
// journal's pendingReconcile untouched (the caller must not clear/note an attempt on a
// cancelled run).
test('rebuildMemdaFromCtm stops cooperatively when shouldCancel fires mid-batch', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctm = new Database(path.join(dir, 'ctm.db'));
  const memda = new Database(path.join(dir, 'memda.db'));
  t.after(() => { try { ctm.close(); } catch {} try { memda.close(); } catch {} });
  S.ctmStore.ensureConversationStoreV2(ctm);
  S.ctmStore.commitConversationBatchV2(ctm, {
    items: [
      { stableKey: 'k1', sessionId: 's1', turnId: 't1', kind: 'user_prompt', provenance: 'human', text: 'one', provider: 'openai', createdAtMs: 1, positionKey: '0001' },
      { stableKey: 'k2', sessionId: 's1', turnId: 't2', kind: 'assistant_final', text: 'two', provider: 'openai', createdAtMs: 2, positionKey: '0002' },
    ],
    cursor: { sourceId: 'test', provider: 'openai', sourceFingerprint: 'x', byteOffset: 1, sourceSize: 1, parserVersion: 2 },
  });
  S.memdaProjection.ensureConversationProjectionV2(memda);

  let batches = 0;
  const result = S.migration.rebuildMemdaFromCtm(ctm, memda, {
    batchLimit: 1,
    onBatch() { batches += 1; },
    shouldCancel: () => batches >= 1,
  });
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(batches, 1, 'must stop after the first batch, not run to completion');
  assert.equal(memda.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2').get().n, 1,
    'the first batch it did commit stays -- cancellation stops future work, it does not roll back past work');
});

test('compact verification failure restores the original database and preserves the root error', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-compact-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'ctm.db');
  const db = new Database(dbPath);
  db.exec('CREATE TABLE durable_marker (value TEXT NOT NULL); INSERT INTO durable_marker VALUES (\'original\');');
  db.close();

  assert.throws(
    () => S.migration.compactDatabaseFile(dbPath, {
      kind: 'ctm',
      canaries: ['POST_SWAP_CANARY'],
      scanFile: () => ['POST_SWAP_CANARY'],
    }),
    /compact replacement verification failed/,
  );

  const restored = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(restored.prepare('SELECT value FROM durable_marker').get().value, 'original');
    assert.deepEqual(restored.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
  } finally { restored.close(); }
});

test('compact and backup files preserve private database permissions', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-mode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'ctm.db');
  const db = new Database(dbPath);
  S.ctmStore.ensureConversationStoreV2(db);
  db.close();
  fs.chmodSync(dbPath, 0o600);

  const compact = S.migration.compactDatabaseFile(dbPath, { kind: 'ctm' });
  assert.equal(compact.verification.ok, true);
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);

  const reopened = new Database(dbPath, { readonly: true });
  const cleanPath = path.join(dir, 'clean.db');
  const rollbackPath = path.join(dir, 'rollback.db');
  try {
    S.migration.createCleanDatabaseCopy(reopened, cleanPath, { kind: 'ctm' });
    S.migration.createLegacyRollbackCopy(reopened, rollbackPath);
  } finally {
    reopened.close();
  }
  assert.equal(fs.statSync(cleanPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(rollbackPath).mode & 0o777, 0o600);
});

test('verified clean backup clones the already-compacted database without a second vacuum', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-clone-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'ctm.db');
  const backupPath = path.join(dir, 'ctm.clean.db');
  const db = new Database(dbPath);
  S.ctmStore.ensureConversationStoreV2(db);
  db.close();
  fs.chmodSync(dbPath, 0o600);
  S.migration.compactDatabaseFile(dbPath, { kind: 'ctm' });

  const backup = S.migration.createVerifiedCleanBackupFromFile(dbPath, backupPath, {
    kind: 'ctm',
  });

  assert.equal(backup.verification.ok, true);
  assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(backupPath), fs.readFileSync(dbPath));
  const changed = new Database(dbPath);
  changed.pragma('user_version = 7');
  changed.close();
  const preserved = new Database(backupPath, { readonly: true, fileMustExist: true });
  try { assert.equal(preserved.pragma('user_version', { simple: true }), 0); }
  finally { preserved.close(); }
});

test('verified clean backup removes an unaccepted clone', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-clone-reject-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'ctm.db');
  const backupPath = path.join(dir, 'ctm.clean.db');
  const db = new Database(dbPath);
  S.ctmStore.ensureConversationStoreV2(db);
  db.close();

  assert.throws(() => S.migration.createVerifiedCleanBackupFromFile(dbPath, backupPath, {
    kind: 'ctm',
    scanFile: () => ['POST_COPY_CANARY'],
  }), /binary canary verification failed/);
  assert.equal(fs.existsSync(backupPath), false);
});

test('interrupted compaction recovery restores the retired database before boot', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-recover-swap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'ctm.db');
  const retiredPath = `${dbPath}.retired-test-swap`;
  const db = new Database(retiredPath);
  db.exec("CREATE TABLE durable_marker(value TEXT); INSERT INTO durable_marker VALUES ('retired');");
  db.close();
  fs.chmodSync(retiredPath, 0o600);

  const recovered = S.migration.recoverInterruptedCompaction(dbPath);
  assert.equal(recovered.result, 'restored_retired');
  assert.equal(recovered.restoredFrom, retiredPath);
  const restored = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(restored.prepare('SELECT value FROM durable_marker').get().value, 'retired');
  } finally { restored.close(); }
  assert.equal(fs.existsSync(retiredPath), false);
});

test('large-file verification streams database bytes instead of reading the whole file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-stream-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sourcePath = path.join(dir, 'source.db');
  const backupPath = path.join(dir, 'rollback.db');
  const db = new Database(sourcePath);
  t.after(() => { try { db.close(); } catch {} });
  db.exec('CREATE TABLE durable_marker (value TEXT NOT NULL); INSERT INTO durable_marker VALUES (\'STREAM_CANARY\');');

  const originalReadFile = fs.readFileSync;
  fs.readFileSync = function rejectWholeDatabaseRead(filePath, ...args) {
    if (String(filePath).endsWith('.db') && args.length === 0) {
      const error = new Error('whole-file reads are forbidden');
      error.code = 'ERR_FS_FILE_TOO_LARGE';
      throw error;
    }
    return originalReadFile.call(this, filePath, ...args);
  };
  try {
    assert.deepEqual(S.migration.scanFileForCanaries(sourcePath, ['STREAM_CANARY']), ['STREAM_CANARY']);
    const backup = S.migration.createLegacyRollbackCopy(db, backupPath);
    assert.equal(backup.verified, true);
    assert.match(backup.sha256, /^[a-f0-9]{64}$/);
  } finally {
    fs.readFileSync = originalReadFile;
  }
});

test('shadow accepts pre-existing v2 rows and any admitted legacy variant for a duplicated source key', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-shadow-variants-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'ctm.db'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
  )`);
  const insert = db.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)');
  insert.run(1, 's1', 'assistant', 'Earlier render', '2026-08-11T00:00:00Z', '{"kind":"assistant_final"}', '/tmp/.claude/a.jsonl', 0, 'same-source', '0001');
  insert.run(2, 's1', 'assistant', 'Corrected render', '2026-08-11T00:00:01Z', '{"kind":"assistant_final"}', '/tmp/.claude/a.jsonl', 1, 'same-source', '0002');
  S.migration.backfillCtmLegacy(db, { afterId: 0, limit: 1 });
  S.migration.backfillCtmLegacy(db, { afterId: 1, limit: 1 });
  S.ctmStore.commitConversationBatchV2(db, { items: [{
    stableKey: 'preexisting-v2-extra', sessionId: 's2', turnId: 't2', kind: 'user_prompt',
    provenance: 'human',
    text: 'Already admitted by the live writer', provider: 'openai', createdAtMs: 1, positionKey: '0001',
  }], cursor: { sourceId: 'live-writer', provider: 'openai', sourceFingerprint: 'x', byteOffset: 1, sourceSize: 1, parserVersion: 2 } });

  const shadow = S.migration.shadowDatabase(db, { kind: 'ctm' });
  assert.equal(shadow.ok, true);
  assert.equal(shadow.comparison.missing, 0);
  assert.equal(shadow.comparison.changed, 0);
  assert.equal(shadow.comparison.extra, 1);
});

test('CTM shadow accepts every durable kind (v25 widened the store); only retired kinds are forbidden', (t) => {
  // A --refresh boot failure: the CTM-side forbidden-kind count still used the
  // pre-v25 four-kind list, so legitimate reasoning / progress / context_note rows
  // failed conversation_migration_shadow_failed on every fresh migration run.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-shadow-durable-kinds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'ctm.db'));
  t.after(() => db.close());
  S.ctmStore.ensureConversationStoreV2(db);
  const base = { sessionId: 's-kinds', turnId: 't1', provider: 'anthropic', createdAtMs: 1 };
  S.ctmStore.commitConversationBatchV2(db, { items: [
    { ...base, stableKey: 'k-prompt', kind: 'user_prompt', provenance: 'human', text: 'do the thing', positionKey: '0001' },
    { ...base, stableKey: 'k-note', kind: 'context_note', provenance: 'task_notification', text: 'background task done', positionKey: '0002' },
    { ...base, stableKey: 'k-progress', kind: 'assistant_progress', text: 'Reading the file.', positionKey: '0003' },
    { ...base, stableKey: 'k-reasoning', kind: 'assistant_reasoning', text: 'Thinking it over.', positionKey: '0004' },
    { ...base, stableKey: 'k-final', kind: 'assistant_final', text: 'Done.', positionKey: '0005' },
  ], cursor: { sourceId: 'live-writer', provider: 'anthropic', sourceFingerprint: 'x', byteOffset: 1, sourceSize: 1, parserVersion: 2 } });

  const clean = S.migration.shadowDatabase(db, { kind: 'ctm' });
  assert.equal(clean.forbiddenKinds, 0);
  assert.equal(clean.ok, true);

  // A retired kind (activity_summary, purged by v27) is still forbidden.
  db.prepare("UPDATE conversation_text_items_v2 SET kind='activity_summary' WHERE stable_key='k-progress'").run();
  const retired = S.migration.shadowDatabase(db, { kind: 'ctm' });
  assert.equal(retired.forbiddenKinds, 1);
  assert.equal(retired.ok, false);
});

test('a harness-envelope Memda chat row is rejected, not committed as a kind the projection has no room for', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-memda-context-note-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, 'memda.db'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY,role TEXT,content TEXT,session_id TEXT,model_id TEXT,created_at TEXT
  )`);
  const insert = db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?)');
  // a user row whose text is a harness envelope becomes a `context_note`,
  // and Memda's conversation_projection CHECK has no such kind. Before the guard this
  // whole batch threw `not admissible: invalid_kind` out of commitConversationProjectionV2.
  insert.run('m1', 'user', '<agent-message from="peer">status ping</agent-message>', 's1', null, '2026-08-12T00:00:00Z');
  insert.run('m2', 'user', 'A real human prompt', 's1', null, '2026-08-12T00:00:01Z');

  const result = S.migration.backfillMemdaChat(db, { limit: 100, nowMs: 10_000 });

  assert.equal(result.scanned, 2);
  assert.equal(result.accepted, 1, 'only the human prompt is projectable');
  assert.equal(result.rejected, 1);
  const kinds = db.prepare('SELECT kind, text FROM conversation_projection_v2 ORDER BY text').all();
  assert.deepEqual(kinds.map((row) => row.kind), ['user_prompt']);
  assert.equal(kinds[0].text, 'A real human prompt');
});

// The purge verification's
// FK gate is scoped to the tables the purge itself mutates, and violations outside
// that scope are reported (preexistingForeignKeys) without ever gating the boot.
// A live brain can carry historical knowledge.superseded_by pointers
// at hard-deleted rows -- the exact shape these tests pin.
test('verifyDatabase scopes the FK check to the purge-mutated tables and reports the rest as preexisting', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-migration-fk-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memda = new Database(path.join(dir, 'memda.db'));
  t.after(() => { try { memda.close(); } catch {} });
  memda.pragma('foreign_keys = ON');
  // A memda-purge-shaped database whose knowledge table carries the brain's real
  // self-referencing FK, plus three rows whose superseded_by names deleted ids.
  // memory_index (a table purgeMemdaLegacy mutates) carries the in-scope FK; the
  // other purge-mutated tables are absent so verifyDatabase's table-exists guards
  // skip them (the scoped FK check is defined only over present tables).
  memda.exec(`
    CREATE TABLE memories (id TEXT PRIMARY KEY,source TEXT,memory_type TEXT);
    CREATE TABLE memory_index (id TEXT PRIMARY KEY,memory_id TEXT REFERENCES memories(id));
    CREATE TABLE knowledge (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      valid_to TEXT,
      superseded_by TEXT REFERENCES knowledge(id)
    );
  `);
  memda.prepare('INSERT INTO knowledge (id) VALUES (?)').run('k-live');
  // Dangling pointers are only insertable with FK enforcement off -- the same way
  // the historical brain rows got in (FKs were OFF when they were written).
  memda.pragma('foreign_keys = OFF');
  const insertDangling = memda.prepare('INSERT INTO knowledge (id, superseded_by) VALUES (?, ?)');
  insertDangling.run('k-1', 'deleted-1');
  insertDangling.run('k-2', 'deleted-2');
  insertDangling.run('k-3', 'deleted-3');
  memda.pragma('foreign_keys = ON');

  // A violation on a purge-mutated table (memory_index -> memories) is the gate.
  memda.pragma('foreign_keys = OFF');
  memda.prepare('INSERT INTO memory_index VALUES (?, ?)').run('mi-orphan', 'no-such-memory');
  memda.pragma('foreign_keys = ON');

  // Pre-fix behavior: the bare
  // db.pragma('foreign_key_check') in verifyDatabase made ok=false here -- the
  // knowledge violation is OUTSIDE the purge's mutation surface and must not gate.
  const scoped = S.migration.verifyDatabase(memda, { kind: 'memda', canaries: [] });
  assert.equal(scoped.ok, false, 'the memory_index -> memories violation is inside the purge scope');
  assert.deepEqual(scoped.foreignKeys.map((row) => ({ table: row.table, parent: row.parent })), [
    { table: 'memory_index', parent: 'memories' },
  ]);
  // The knowledge rows are outside the scope: reported as preexisting, not gating.
  assert.deepEqual(scoped.preexistingForeignKeys, [{ table: 'knowledge', parent: 'knowledge', count: 3 }]);

  // Repair the in-scope violation: ok flips true with the preexisting list unchanged.
  memda.prepare('DELETE FROM memory_index WHERE memory_id = ?').run('no-such-memory');
  const clean = S.migration.verifyDatabase(memda, { kind: 'memda', canaries: [] });
  assert.equal(clean.ok, true, 'the scoped check no longer sees the brain-only knowledge violation');
  assert.deepEqual(clean.preexistingForeignKeys, [{ table: 'knowledge', parent: 'knowledge', count: 3 }]);
  assert.deepEqual(clean.foreignKeys, []);

  // An empty preexisting list on a violation-free database, not undefined/null.
  const quiet = new Database(':memory:');
  try {
    const result = S.migration.verifyDatabase(quiet, { kind: 'memda', canaries: [] });
    assert.equal(result.ok, true);
    assert.deepEqual(result.preexistingForeignKeys, []);
  } finally { quiet.close(); }
});

// each PURGE_FK_TABLES list equals the transitive set of tables named in
// DELETE/UPDATE statements reachable from the matching purge function's source --
// a purge that starts deleting from a new table without listing it breaks this test.
test('PURGE_FK_TABLES equals the transitive DELETE/UPDATE table scan of each purge function', () => {
  const source = fs.readFileSync(S.__require.resolve('../../../tools/conversation-storage-v2-migration'), 'utf8');

  // Extract a top-level function's source text by brace matching on the raw text.
  // The parameter list is skipped by paren depth first -- purgeCtmLegacy's
  // destructured `{ retainSafeHistoryRows = false }` default would otherwise read
  // as the body's opening brace.
  function functionSource(name) {
    const match = new RegExp(`^function ${name}\\(`, 'm').exec(source);
    assert.ok(match, `function ${name} not found in the migration script`);
    let index = match.index + match[0].length;
    let parenDepth = 1;
    for (; index < source.length && parenDepth > 0; index += 1) {
      if (source[index] === '(') parenDepth += 1;
      else if (source[index] === ')') parenDepth -= 1;
    }
    index = source.indexOf('{', index);
    assert.ok(index > 0, `function ${name} has no body`);
    let depth = 0;
    for (; index < source.length; index += 1) {
      if (source[index] === '{') depth += 1;
      else if (source[index] === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(match.index, index + 1);
      }
    }
    throw new Error(`unbalanced braces in ${name}`);
  }

  // All identifiers the function body passes as the `table` argument to a helper
  // (_deleteAll/_dropColumns/_convert*) plus the tables named in its inline SQL
  // literals. Template holes like ${CTM_RETAINED_HISTORY_GUARD} resolve via a
  // constant-name -> literal map below, matching how the SQL executes.
  function mutatedTables(bodyText, constants, helperTables) {
    const tables = new Set();
    // Inline DELETE FROM <table> / UPDATE <table> SET, including template-qualified
    // tables resolved through the constants map.
    for (const match of bodyText.matchAll(/(?:DELETE FROM|UPDATE)\s+(\$\{[A-Z_]+\}|[A-Za-z_][\w]*)/g)) {
      let table = match[1];
      if (table.startsWith('${')) {
        table = constants[table.slice(2, -2)];
        assert.ok(table, `unresolved template constant ${match[1]}`);
      }
      tables.add(table);
    }
    for (const table of helperTables || []) tables.add(table);
    return tables;
  }

  // purgeMemdaLegacy: helper-mediated row mutations -- _deleteAll literals and
  // _convertMemdaConversationEventPayload's UPDATE conversation_events.
  const memdaBody = functionSource('purgeMemdaLegacy');
  const memdaHelpers = [
    /_deleteAll\(db,\s*'([^']+)'\)/g,
    /_convertMemdaConversationEventPayload\(db\)/g,
  ];
  const memdaMutated = new Set();
  for (const match of memdaBody.matchAll(/_deleteAll\(db,\s*'([^']+)'\)/g)) memdaMutated.add(match[1]);
  // _convertMemdaConversationEventPayload is called from purgeMemdaLegacy; its
  // UPDATE names conversation_events.
  assert.match(memdaBody, /_convertMemdaConversationEventPayload\(db\)/,
    'purgeMemdaLegacy must keep delegating the conversation_events payload rewrite');
  memdaMutated.add('conversation_events');
  const memdaInline = mutatedTables(memdaBody, {});
  for (const table of memdaInline) memdaMutated.add(table);
  assert.deepEqual([...memdaMutated].sort(),
    [...S.migration.PURGE_FK_TABLES.memda].sort(),
    `PURGE_FK_TABLES.memda must equal purgeMemdaLegacy's transitive DELETE/UPDATE set: got ${[...memdaMutated].sort()}`);

  // purgeCtmLegacy: PURGE_ROW_TABLES via _deleteAll loops, session_message_rows both
  // ways, ctm_runtime_events, and the guard table (template constant).
  const ctmBody = functionSource('purgeCtmLegacy');
  const ctmMutated = new Set();
  for (const match of ctmBody.matchAll(/_deleteAll\(db,\s*'([^']+)'\)/g)) ctmMutated.add(match[1]);
  for (const table of S.migration.PURGE_ROW_TABLES) ctmMutated.add(table);
  // _retainSafeCtmHistoryRows (called when retainSafeHistoryRows) DELETEs
  // session_message_rows per-row and UPDATEs the retained-history guard singleton.
  assert.match(ctmBody, /_retainSafeCtmHistoryRows\(db\)/,
    'purgeCtmLegacy must keep delegating the retained-history path');
  ctmMutated.add('session_message_rows');
  ctmMutated.add('conversation_retained_history_guard_v2');
  const ctmInline = mutatedTables(ctmBody, { CTM_RETAINED_HISTORY_GUARD: 'conversation_retained_history_guard_v2' });
  for (const table of ctmInline) ctmMutated.add(table);
  // _convertCtmRuntimeEventPayload (called from purgeCtmLegacy) UPDATEs ctm_runtime_events.
  assert.match(ctmBody, /_convertCtmRuntimeEventPayload\(db\)/);
  ctmMutated.add('ctm_runtime_events');
  assert.deepEqual([...ctmMutated].sort(),
    [...S.migration.PURGE_FK_TABLES.ctm].sort(),
    `PURGE_FK_TABLES.ctm must equal purgeCtmLegacy's transitive DELETE/UPDATE set: got ${[...ctmMutated].sort()}`);

  // The memda list started as the four row tables; the true set (this
  // scan) also carries runtime_events/coding_events (_deleteAll) and
  // conversation_events (payload rewrite) -- none of which declares a FK in the
  // real brain schema, so the live behavior is unchanged by their inclusion.
  assert.deepEqual([...S.migration.PURGE_FK_TABLES.memda], [
    'memory_index', 'memories', 'chat_message_parts', 'chat_messages',
    'runtime_events', 'coding_events', 'conversation_events',
  ]);
});

test('verifyDatabase accepts a populated v41 usage turn-change outbox as a known conversation table', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  require('../../../lib/migrations/v41-conversation-usage-turn-changes').migrateToV41({
    getDb: () => db, setSchemaVersion: () => {},
  });
  db.prepare(`INSERT INTO conversation_usage_turn_changes_v1
    (session_id, turn_id, change_kind, conversation_epoch, committed_at_ms)
    VALUES ('s1', 't1', 'insert', 'epoch-1', 1)`).run();
  const result = S.migration.verifyDatabase(db, { kind: 'ctm', allowRetainedCtmHistoryRows: false });
  const named = (result.prohibitedRows || []).filter((r) => r.table === 'conversation_usage_turn_changes_v1');
  assert.deepEqual(named, []);
});

test('every conversation_* table created by a CTM migration is a known conversation table', () => {
  const { CTM_KNOWN_CONVERSATION_TABLES } = require('@memda/shared/conversation-storage-v2-contract');
  const dir = path.join(S.__dirname, '..', 'lib', 'migrations');
  const created = new Set();
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(conversation_\w+)/gi)) created.add(m[1]);
  }
  // v25 rebuild temp tables (`*__v25`) are renamed away within the migration.
  const unknown = [...created].filter((n) => !/__v\d+$/.test(n) && !CTM_KNOWN_CONVERSATION_TABLES.has(n));
  assert.deepEqual(unknown, []);
});