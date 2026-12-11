'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { ensureUsageSchema, createUsageStore } = require('@memda/shared/usage-store');
const attachmentStorage = require('../chat/attachment-storage');
const {
  getPromptMediaReadiness,
  purgePromptMedia,
  verifyPromptMediaAbsent,
} = require('../conversation/prompt-media-purge');
const {
  ensurePromptPurgeSchema,
  fencePromptFamily,
  legacyPromptPurgeInventory,
  promptPurgeReadiness,
  purgePromptFamily,
  registerArtifactProvenance,
  releasePromptFamilyFence,
  resolvePromptFamilyClosure,
  verifyPromptFamilyAbsent,
} = require('../conversation/prompt-purge');

function dbFixture() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys=ON');
  db.exec(`
    CREATE TABLE conversation_sessions (id TEXT PRIMARY KEY,title TEXT DEFAULT '',parent_session_id TEXT,
      forked_from_turn_id TEXT,fork_mode TEXT DEFAULT '',worktree_path TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE conversation_turns (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,turn_seq INTEGER NOT NULL,
      prompt TEXT,attachments_json TEXT DEFAULT '[]',deleted_at TEXT,erased_at TEXT,parent_turn_id TEXT,
      edit_of_turn_id TEXT,retry_of_turn_id TEXT,source_message_id TEXT,origin_turn_id TEXT);
    CREATE TABLE conversation_attempts (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,turn_id TEXT NOT NULL,
      attempt_no INTEGER,status TEXT,response TEXT,error TEXT,deleted_at TEXT,erased_at TEXT,
      source_message_id TEXT,origin_attempt_id TEXT);
    CREATE TABLE conversation_context_snapshots (id TEXT PRIMARY KEY,session_id TEXT,turn_id TEXT,attempt_id TEXT);
    CREATE TABLE conversation_context_generations (id TEXT PRIMARY KEY,session_id TEXT,generation INTEGER);
    CREATE TABLE conversation_events (id TEXT PRIMARY KEY,session_id TEXT,session_seq INTEGER,event_type TEXT,
      entity_type TEXT,entity_id TEXT,source_key TEXT,payload_json TEXT DEFAULT '{}');
    CREATE TABLE conversation_item_sources (session_id TEXT,source_message_id TEXT,item_type TEXT,item_id TEXT,
      source_role TEXT,source_ordinal INTEGER,payload_hash TEXT,PRIMARY KEY(session_id,source_message_id));
    CREATE TABLE conversation_materializations (session_id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY,session_id TEXT,role TEXT,content TEXT);
    CREATE TABLE chat_message_parts (id TEXT PRIMARY KEY,session_id TEXT,message_id TEXT,
      parent_message_id TEXT,turn_id TEXT,content TEXT,data_json TEXT);
    CREATE TABLE runtime_events (id TEXT PRIMARY KEY,session_id TEXT,turn_id TEXT,message_id TEXT,
      summary TEXT,payload_json TEXT);
  `);
  ensurePromptPurgeSchema(db);
  ensureUsageSchema(db);
  const session = db.prepare('INSERT INTO conversation_sessions (id,parent_session_id,forked_from_turn_id) VALUES (?,?,?)');
  session.run('s1', null, null);
  session.run('s2', 's1', 'edit-1');
  const turn = db.prepare(`INSERT INTO conversation_turns
    (id,session_id,turn_seq,prompt,parent_turn_id,edit_of_turn_id,retry_of_turn_id,source_message_id,origin_turn_id)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  turn.run('pre','s1',1,'pre',null,null,null,'src-pre',null);
  turn.run('root','s1',2,'root','pre',null,null,'src-root',null);
  turn.run('edit-1','s1',3,'secret','pre','root',null,'src-edit',null);
  turn.run('child','s1',4,'dependent','edit-1',null,null,'src-child',null);
  turn.run('fork-copy','s2',1,'copy',null,null,null,'src-fork','edit-1');
  turn.run('unrelated','s1',5,'keep','pre',null,null,'src-keep',null);
  const attempt = db.prepare(`INSERT INTO conversation_attempts
    (id,session_id,turn_id,attempt_no,status,response,source_message_id,origin_attempt_id)
    VALUES (?,?,?,?,?,?,?,?)`);
  attempt.run('a1','s1','edit-1',1,'completed','answer','src-a1',null);
  attempt.run('a2','s2','fork-copy',1,'completed','copy answer','src-a2','a1');
  const alias = db.prepare(`INSERT INTO conversation_item_sources
    (session_id,source_message_id,item_type,item_id,source_role,source_ordinal,payload_hash)
    VALUES (?,?,?,?,?,?,?)`);
  for (const [sid, source, type, id, n] of [
    ['s1','src-pre','turn','pre',0],['s1','src-root','turn','root',1],['s1','src-edit','turn','edit-1',2],
    ['s1','src-child','turn','child',2],['s2','src-fork','turn','fork-copy',0],
    ['s1','src-keep','turn','unrelated',3],['s1','src-a1','attempt','a1',4],['s2','src-a2','attempt','a2',1],
  ]) alias.run(sid,source,type,id,type,n,'');
  return db;
}

test('closure follows edit descendants, attempts, origins, and forks but not unrelated siblings', () => {
  const db = dbFixture();
  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  assert.deepEqual(closure.turns, ['child','edit-1','fork-copy','root']);
  assert.deepEqual(closure.attempts, ['a1','a2']);
  assert.ok(!closure.sourceMessageIds.includes('src-keep'));
  assert.deepEqual(closure.sessions, ['s1','s2']);
  db.close();
});

test('closure discovers legacy chat attachment paths by exact source-message identity', () => {
  const db = dbFixture();
  db.prepare("ALTER TABLE chat_messages ADD COLUMN attachments TEXT DEFAULT '[]'").run();
  db.prepare(`INSERT INTO chat_messages (id,session_id,role,content,attachments)
    VALUES (?,?,?,?,?)`).run('src-edit', 's1', 'user', 'secret', JSON.stringify([{
      path: 'chat-attachments/src-edit/evidence.png',
      name: 'evidence.png',
    }]));
  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  assert.deepEqual(closure.attachments, [{
    id: 'chat-message:src-edit:0',
    revisionId: '',
    objectId: 'chat-attachments/src-edit/evidence.png',
    ownerMessageId: 'src-edit',
  }]);
  assert.equal(closure.mediaUnqualifiedCount, 0);

  db.prepare("UPDATE chat_messages SET attachments='{' WHERE id='src-edit'").run();
  const malformed = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  assert.equal(malformed.attachments.length, 0);
  assert.equal(malformed.mediaUnqualifiedCount, 1);
  db.close();
});

test('prompt media owner removes exact message files and rejects paths outside its root', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-prompt-media-'));
  try {
    const persisted = await attachmentStorage.persistAttachments('src-edit', [{
      type: 'image',
      name: 'evidence.png',
      mediaType: 'image/png',
      byteSize: 4,
      base64: Buffer.from('safe').toString('base64'),
    }], { dataDir });
    const closure = {
      sourceMessageIds: ['src-edit'],
      attachments: [{
        id: 'chat-message:src-edit:0',
        revisionId: '',
        objectId: persisted[0].path,
        ownerMessageId: 'src-edit',
      }],
      mediaUnqualifiedCount: 0,
    };
    assert.equal(getPromptMediaReadiness(closure, { dataDir }).supported, true);
    assert.equal((await verifyPromptMediaAbsent(closure, { dataDir })).absent, false);
    assert.equal((await purgePromptMedia(closure, { dataDir })).verified, true);
    assert.equal((await verifyPromptMediaAbsent(closure, { dataDir })).absent, true);

    const traversal = {
      ...closure,
      attachments: [{
        id: 'bad', objectId: '../outside.png', ownerMessageId: 'src-edit',
      }],
    };
    assert.equal(getPromptMediaReadiness(traversal, { dataDir }).supported, false);
    await assert.rejects(purgePromptMedia(traversal, { dataDir }),
      (error) => error.code === 'media_purge_unavailable');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('legacy inventory reports exact source families and isolates ambiguous rows', () => {
  const db = dbFixture();
  db.prepare("UPDATE conversation_turns SET deleted_at=datetime('now') WHERE id='edit-1'").run();
  db.prepare("UPDATE conversation_attempts SET erased_at=datetime('now') WHERE id='a2'").run();
  db.prepare("INSERT INTO conversation_turns (id,session_id,turn_seq,prompt,deleted_at) VALUES ('ambiguous','s1',99,'old',datetime('now'))").run();
  db.prepare(`INSERT INTO conversation_events
    (id,session_id,session_seq,event_type,entity_type,entity_id,source_key)
    VALUES ('legacy-event','s1',99,'turn_deleted','turn','edit-1','legacy')`).run();
  const inventory = legacyPromptPurgeInventory(db);
  assert.deepEqual(inventory.families, [
    { sessionId: 's1', sourceMessageId: 'src-edit' },
    { sessionId: 's2', sourceMessageId: 'src-a2' },
  ]);
  assert.deepEqual(inventory.summary, {
    families: 2,
    legacyItems: 3,
    turns: 2,
    attempts: 1,
    erasePlaceholders: 0,
    deletionEvents: 1,
    ambiguousItems: 1,
  });
  assert.equal(inventory.ambiguous[0].itemId, 'ambiguous');
  assert.ok(inventory.digest);
  db.close();
});

test('purge fences generations, physically deletes the closure, and preserves unrelated sibling', () => {
  const db = dbFixture();
  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  db.prepare("INSERT INTO chat_messages VALUES ('src-edit','s1','user','secret')").run();
  db.prepare("INSERT INTO chat_messages VALUES ('src-keep','s1','user','keep')").run();
  db.prepare("INSERT INTO chat_message_parts VALUES ('part-remove','s1','src-edit',NULL,'edit-1','secret','{}')").run();
  db.prepare("INSERT INTO chat_message_parts VALUES ('part-keep','s1','src-keep',NULL,'unrelated','keep','{}')").run();
  db.prepare("INSERT INTO runtime_events VALUES ('event-remove','s1','edit-1','src-edit','secret','{}')").run();
  db.prepare("INSERT INTO runtime_events VALUES ('event-keep','s1','unrelated','src-keep','keep','{}')").run();
  const fenced = fencePromptFamily(db, closure, { expectedGenerations: closure.generations });
  assert.deepEqual(fenced.generations, { s1: 2, s2: 2 });
  const result = purgePromptFamily(db, closure, { expectedGenerations: closure.generations });
  assert.equal(result.generations.s1, 2);
  assert.equal(result.generations.s2, 2);
  assert.equal(verifyPromptFamilyAbsent(db, closure).absent, true);
  assert.equal(db.prepare("SELECT prompt FROM conversation_turns WHERE id='unrelated'").get().prompt, 'keep');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE id='src-edit'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE id='src-keep'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_message_parts WHERE id='part-remove'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_message_parts WHERE id='part-keep'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM runtime_events WHERE id='event-remove'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM runtime_events WHERE id='event-keep'").get().n, 1);
  const replay = purgePromptFamily(db, closure, { expectedGenerations: closure.generations });
  assert.equal(replay.absent, true, 'phase replay must converge after the target is already absent');
  assert.equal(releasePromptFamilyFence(db, closure).released, 2);
  db.close();
});

test('purge removes exact prompt usage and preserves neighboring usage behind a persistent fence', () => {
  const db = dbFixture();
  const usage = createUsageStore(db, { owner: 'memda' });
  const observedAt = '2026-09-27T12:00:00.000Z';
  usage.recordObservations([
    {
      source: 'fixture', source_record_id: 'purge-target', observation_type: 'attempt',
      attempt_id: 'usage-target', session_id: 's1', origin_prompt_id: 'src-edit',
      content_generation: 1, occurred_at: observedAt, observed_at: observedAt,
      usage: { input_tokens: 1, output_tokens: 1 }, usage_final: true,
    },
    {
      source: 'fixture', source_record_id: 'purge-neighbor', observation_type: 'attempt',
      attempt_id: 'usage-neighbor', session_id: 's1', origin_prompt_id: 'src-keep',
      content_generation: 1, occurred_at: observedAt, observed_at: observedAt,
      usage: { input_tokens: 1, output_tokens: 1 }, usage_final: true,
    },
  ]);
  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  fencePromptFamily(db, closure, { expectedGenerations: closure.generations });
  purgePromptFamily(db, closure, { expectedGenerations: closure.generations });
  assert.equal(verifyPromptFamilyAbsent(db, closure).absent, true);
  assert.equal(usage.listObservations({ sessionId: 's1' }).observations.length, 1);
  assert.equal(usage.listObservations({ sessionId: 's1' }).observations[0].origin_prompt_id, 'src-keep');
  const survivor = db.prepare("SELECT * FROM usage_observations WHERE source_record_id='purge-neighbor'").get();
  const columns = Object.keys(survivor);
  db.prepare(`INSERT INTO usage_observations (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(
    ...columns.map((column) => ({
      ...survivor,
      observation_id: 'usage-survivor', source_record_id: 'purge-survivor', origin_prompt_id: 'src-edit',
    })[column]),
  );
  assert.equal(verifyPromptFamilyAbsent(db, closure).absent, false);
  assert.equal(purgePromptFamily(db, closure, { expectedGenerations: closure.generations }).absent, false);
  assert.equal(verifyPromptFamilyAbsent(db, closure).absent, true);
  assert.throws(() => usage.recordObservations([{
    source: 'fixture', source_record_id: 'purge-replay', observation_type: 'attempt',
    attempt_id: 'usage-replay', session_id: 's1', origin_prompt_id: 'src-edit',
    content_generation: 2, occurred_at: observedAt, observed_at: observedAt,
    usage: { input_tokens: 1, output_tokens: 1 }, usage_final: true,
  }]), /usage observation rejected by purge fence/);
  db.close();
});

test('purge removes provenance-linked memory, FTS, indexes, vectors, and supported knowledge', () => {
  const db = dbFixture();
  db.exec(`
    CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, source_id TEXT, content TEXT);
    CREATE TABLE memory_index (id TEXT PRIMARY KEY, memory_id TEXT);
    CREATE TABLE embedding_map (entity_id TEXT, entity_type TEXT, model TEXT);
    CREATE TABLE knowledge (id TEXT PRIMARY KEY, source_memory_ids TEXT);
    CREATE VIRTUAL TABLE memories_fts USING fts5(content);
  `);
  db.prepare("INSERT INTO memories(id,source,source_id,content) VALUES ('memory-remove','memda-coding','src-edit','secret canary')").run();
  db.prepare("INSERT INTO memories(id,source,source_id,content) VALUES ('memory-keep','manual','other','safe')").run();
  db.prepare("INSERT INTO memory_index(id,memory_id) VALUES ('index-remove','memory-remove')").run();
  db.prepare("INSERT INTO embedding_map(entity_id,entity_type,model) VALUES ('memory-remove','memory','fixture')").run();
  db.prepare("INSERT INTO knowledge(id,source_memory_ids) VALUES ('knowledge-remove',?)").run(JSON.stringify(['memory-remove']));
  const memoryRowid = db.prepare("SELECT rowid FROM memories WHERE id='memory-remove'").get().rowid;
  db.prepare('INSERT INTO memories_fts(rowid,content) VALUES (?,?)').run(memoryRowid, 'secret canary');
  registerArtifactProvenance(db, {
    artifactStore: 'memories', artifactType: 'memory', artifactId: 'memory-remove',
    sessionId: 's1', originTurnId: 'edit-1', sourceMessageId: 'src-edit', contentGeneration: 1,
  });
  registerArtifactProvenance(db, {
    artifactStore: 'memories', artifactType: 'memory', artifactId: 'memory-remove',
    sessionId: 's1', originTurnId: 'unrelated', sourceMessageId: 'src-keep', contentGeneration: 1,
  });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM conversation_artifact_provenance
    WHERE artifact_store='memories' AND artifact_id='memory-remove'`).get().n, 2);

  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  assert.deepEqual(closure.artifacts.map((item) => `${item.store}:${item.id}`).sort(), [
    'knowledge:knowledge-remove', 'memories:memory-remove',
  ]);
  fencePromptFamily(db, closure, { expectedGenerations: closure.generations });
  purgePromptFamily(db, closure, { expectedGenerations: closure.generations });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memories WHERE id='memory-remove'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memories WHERE id='memory-keep'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memory_index WHERE memory_id='memory-remove'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM embedding_map WHERE entity_id='memory-remove'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM knowledge WHERE id='knowledge-remove'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memories_fts WHERE memories_fts MATCH 'secret'").get().n, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM conversation_artifact_provenance
    WHERE artifact_store='memories' AND artifact_id='memory-remove'`).get().n, 0);
  assert.equal(verifyPromptFamilyAbsent(db, closure).absent, true);
  db.close();
});

// The brain opens
// with foreign_keys ON and knowledge.superseded_by self-references knowledge(id),
// so purging a knowledge row that another row's superseded_by still names used to
// throw SQLITE_CONSTRAINT_FOREIGNKEY (measured on the pre-fix code). The purge must
// null the successor pointer first and then succeed, leaving
// the surviving pointer row's pointer NULL -- never a crash, never a dangling pointer.
test('purging a knowledge row another row supersedes succeeds and nulls the successor pointer', () => {
  const db = dbFixture();
  db.exec(`
    CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, source_id TEXT, content TEXT);
    CREATE TABLE memory_index (id TEXT PRIMARY KEY, memory_id TEXT);
    CREATE TABLE embedding_map (entity_id TEXT, entity_type TEXT, model TEXT);
    CREATE TABLE knowledge (
      id TEXT PRIMARY KEY, source_memory_ids TEXT,
      superseded_by TEXT REFERENCES knowledge(id)
    );
  `);
  db.prepare("INSERT INTO knowledge(id,source_memory_ids,superseded_by) VALUES ('k-old','[]',NULL)").run();
  // k-new is NOT provenance-registered and has no memory link, so it is not in the
  // purged family -- it survives the purge pointing at the row being deleted.
  db.prepare("INSERT INTO knowledge(id,source_memory_ids,superseded_by) VALUES ('k-new','[]','k-old')").run();
  registerArtifactProvenance(db, {
    artifactStore: 'knowledge', artifactType: 'knowledge', artifactId: 'k-old',
    sessionId: 's1', originTurnId: 'edit-1', sourceMessageId: 'src-edit', contentGeneration: 1,
  });
  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  assert.deepEqual(closure.artifacts.map((item) => `${item.store}:${item.id}`).sort(),
    ['knowledge:k-old'], 'only the provenance-registered row is in the family');

  fencePromptFamily(db, closure, { expectedGenerations: closure.generations });
  // Pre-fix: this threw "FOREIGN KEY constraint failed" (SQLITE_CONSTRAINT_FOREIGNKEY)
  // and left the whole family purge transaction to roll back.
  assert.doesNotThrow(() => purgePromptFamily(db, closure, { expectedGenerations: closure.generations }));

  assert.equal(db.prepare("SELECT COUNT(*) n FROM knowledge WHERE id='k-old'").get().n, 0,
    'the superseded row is deleted');
  // The survivor keeps its row and its pointer reads NULL -- the observable.
  assert.deepEqual(db.prepare("SELECT superseded_by FROM knowledge WHERE id='k-new'").get(),
    { superseded_by: null }, 'the surviving successor pointer is nulled, not dangling');
  db.close();
});


test('purge on a trigger-equipped external-content FTS leaves memories_fts integrity-check clean', () => {
  const db = dbFixture();
  db.exec(`
    CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, source_id TEXT, content TEXT);
    CREATE TABLE memory_index (id TEXT PRIMARY KEY, memory_id TEXT);
    CREATE TABLE embedding_map (entity_id TEXT, entity_type TEXT, model TEXT);
    CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='rowid');
    CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content) VALUES (NEW.rowid, NEW.content);
    END;
    CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', OLD.rowid, OLD.content);
    END;
  `);
  db.prepare("INSERT INTO memories(id,source,source_id,content) VALUES ('memory-remove','memda-coding','src-edit','secret canary')").run();
  db.prepare("INSERT INTO memories(id,source,source_id,content) VALUES ('memory-keep','manual','other','safe words')").run();
  registerArtifactProvenance(db, {
    artifactStore: 'memories', artifactType: 'memory', artifactId: 'memory-remove',
    sessionId: 's1', originTurnId: 'edit-1', sourceMessageId: 'src-edit', contentGeneration: 1,
  });
  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  fencePromptFamily(db, closure, { expectedGenerations: closure.generations });
  purgePromptFamily(db, closure, { expectedGenerations: closure.generations });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memories WHERE id='memory-remove'").get().n, 0);
  assert.doesNotThrow(() => db.exec("INSERT INTO memories_fts(memories_fts, rank) VALUES('integrity-check', 1)"));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memories_fts WHERE memories_fts MATCH 'secret'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memories_fts WHERE memories_fts MATCH 'safe'").get().n, 1);
  db.close();
});
test('a generation fence is idempotent and rejects prompt-derived writes until release', () => {
  const db = dbFixture();
  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  const first = fencePromptFamily(db, closure, { expectedGenerations: closure.generations });
  const replay = fencePromptFamily(db, closure, { expectedGenerations: closure.generations });
  assert.deepEqual(replay, first);
  assert.throws(() => registerArtifactProvenance(db, {
    artifactStore: 'memories', artifactType: 'memory', artifactId: 'blocked',
    sessionId: 's1', sourceMessageId: 'src-edit', contentGeneration: 2,
  }), (error) => error.code === 'conversation_purge_fenced');
  releasePromptFamilyFence(db, closure);
  assert.equal(db.prepare("SELECT purge_fenced FROM conversation_sessions WHERE id='s1'").get().purge_fenced, 0);
  db.close();
});

test('a generation fence rejects an unrelated content-generation advance', () => {
  const db = dbFixture();
  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  db.prepare(`UPDATE conversation_sessions
    SET content_generation=content_generation+1,purge_fenced=0 WHERE id='s1'`).run();
  assert.throws(() => fencePromptFamily(db, closure, {
    expectedGenerations: closure.generations,
  }), (error) => error.code === 'generation_changed');
  assert.equal(db.prepare("SELECT purge_fenced FROM conversation_sessions WHERE id='s1'").get().purge_fenced, 0);
  db.close();
});

test('provenance registration rejects incomplete identities and readiness reports uncovered stores', () => {
  const db = dbFixture();
  db.exec(`CREATE TABLE shadow_results (id TEXT PRIMARY KEY,session_id TEXT,prompt TEXT)`);
  db.prepare("INSERT INTO shadow_results(id,session_id,prompt) VALUES ('shadow-1','s1','derived')").run();
  assert.throws(() => registerArtifactProvenance(db, {
    artifactStore: 'shadow_results', artifactType: 'shadow', artifactId: 'shadow-1',
    sessionId: 's1', contentGeneration: 1,
  }), (error) => error.code === 'prompt_provenance_required');
  const readiness = promptPurgeReadiness(db);
  assert.equal(readiness.ready, false);
  assert.equal(readiness.provenanceIncomplete, 1);
  assert.deepEqual(readiness.uncoveredStores, [{ store: 'shadow_results', count: 1 }]);

  registerArtifactProvenance(db, {
    artifactStore: 'shadow_results', artifactType: 'shadow', artifactId: 'shadow-1',
    sessionId: 's1', originTurnId: 'edit-1', sourceMessageId: 'src-edit', contentGeneration: 1,
  });
  const ready = promptPurgeReadiness(db);
  assert.equal(ready.provenanceIncomplete, 0);
  assert.equal(ready.unsupportedArtifactStores, 0);
  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  fencePromptFamily(db, closure, { expectedGenerations: closure.generations });
  purgePromptFamily(db, closure, { expectedGenerations: closure.generations });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM shadow_results WHERE id='shadow-1'").get().n, 0);
  assert.equal(verifyPromptFamilyAbsent(db, closure).absent, true);
  db.close();
});

test('purging a shadow result rebuilds model scores from surviving samples', () => {
  const db = dbFixture();
  db.exec(`
    CREATE TABLE shadow_results (
      id TEXT PRIMARY KEY, session_id TEXT, task_type TEXT NOT NULL, prompt TEXT NOT NULL,
      primary_response TEXT, primary_model TEXT, primary_latency_ms INTEGER,
      shadow_response TEXT, shadow_model TEXT, shadow_latency_ms INTEGER,
      primary_score REAL, shadow_score REAL, eval_method TEXT, judge_model TEXT,
      judge_reasoning TEXT, error TEXT, evaluated_at TEXT, input_tokens INTEGER,
      output_tokens INTEGER, gen_tok_per_sec REAL, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE model_task_scores (
      id TEXT PRIMARY KEY, model TEXT NOT NULL, provider TEXT NOT NULL, task_type TEXT NOT NULL,
      total_evals INTEGER DEFAULT 0, avg_score REAL DEFAULT 0, win_count INTEGER DEFAULT 0,
      strong_win_count INTEGER DEFAULT 0, avg_latency_ms REAL DEFAULT 0, score_7d REAL,
      score_30d REAL, trend TEXT, rollout_pct REAL DEFAULT 0, last_eval_at TEXT,
      last_promotion_alert TEXT, updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(model, task_type)
    );
  `);
  const insert = db.prepare(`INSERT INTO shadow_results (
    id,session_id,task_type,prompt,shadow_model,shadow_latency_ms,
    primary_score,shadow_score,evaluated_at
  ) VALUES (?,?,?,?,?,?,?,?,datetime('now'))`);
  insert.run('shadow-remove', 's1', 'coding', 'secret', 'candidate', 100, 0.2, 1.0);
  insert.run('shadow-keep', 'other-session', 'coding', 'safe', 'candidate', 300, 0.8, 0.4);
  db.prepare(`INSERT INTO model_task_scores (
    id,model,provider,task_type,total_evals,avg_score,win_count,strong_win_count,avg_latency_ms
  ) VALUES ('stale','candidate','fixture','coding',2,0.7,1,1,200)`).run();
  registerArtifactProvenance(db, {
    artifactStore: 'shadow_results', artifactType: 'shadow', artifactId: 'shadow-remove',
    sessionId: 's1', originTurnId: 'edit-1', sourceMessageId: 'src-edit', contentGeneration: 1,
  });

  const closure = resolvePromptFamilyClosure(db, { sessionId: 's1', sourceMessageId: 'src-edit' });
  fencePromptFamily(db, closure, { expectedGenerations: closure.generations });
  purgePromptFamily(db, closure, { expectedGenerations: closure.generations });

  const score = db.prepare("SELECT * FROM model_task_scores WHERE model='candidate' AND task_type='coding'").get();
  assert.equal(score.total_evals, 1);
  assert.equal(score.avg_score, 0.4);
  assert.equal(score.win_count, 0);
  assert.equal(score.strong_win_count, 0);
  assert.equal(score.avg_latency_ms, 300);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM shadow_results WHERE id='shadow-remove'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM shadow_results WHERE id='shadow-keep'").get().n, 1);
  db.close();
});
