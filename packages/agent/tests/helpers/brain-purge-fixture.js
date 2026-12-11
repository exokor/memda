'use strict';

// Synthetic brain for the legacy-CTM purge tests.
// Builds a small brain-shaped SQLite file in a caller-supplied temp dir; never touches ~/.memda.
//   variant 'int8'  : ollama int8[768] vec table (+ a small gemini float[768] one), external-content FTS
//   variant 'float' : ollama float[768] vec table, CONTENTFUL (pre-optimize) memories_fts

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const sqliteVec = require('sqlite-vec');
const { KNOWLEDGE_SEARCH_DDL } = require('../../brain/knowledge-search-schema');

const DIMS = 768;
const BUCKET_ROWS = 10;

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function vectorBytes(type, seed) {
  const rnd = lcg(seed * 7919 + 13);
  if (type === 'int8') {
    const v = new Int8Array(DIMS);
    for (let i = 0; i < DIMS; i += 1) v[i] = Math.floor(rnd() * 255) - 127;
    return Buffer.from(v.buffer);
  }
  const v = new Float32Array(DIMS);
  for (let i = 0; i < DIMS; i += 1) v[i] = rnd() * 2 - 1;
  return Buffer.from(v.buffer);
}

const MEMORIES_DDL = `CREATE TABLE memories (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT, source_channel TEXT, memory_type TEXT NOT NULL,
  direction TEXT, participants TEXT, subject TEXT, content TEXT NOT NULL, content_raw TEXT, metadata TEXT,
  importance REAL DEFAULT 0.5, timestamp TEXT NOT NULL, ingested_at TEXT DEFAULT (datetime('now')),
  consolidated_at TEXT, archived_at TEXT, extraction_status TEXT DEFAULT 'pending', domain TEXT, topic TEXT,
  last_accessed TEXT, access_count INTEGER DEFAULT 0, dedup_group TEXT, trigger_hint TEXT DEFAULT '',
  embed_failed_count INTEGER)`;

function createSchema(db, variant) {
  db.exec(MEMORIES_DDL);
  db.exec(`
    CREATE INDEX idx_memories_source ON memories(source);
    CREATE INDEX idx_memories_time ON memories(timestamp);
    CREATE TABLE knowledge (
      id TEXT PRIMARY KEY, category TEXT NOT NULL, subject TEXT NOT NULL, predicate TEXT NOT NULL, object TEXT NOT NULL,
      confidence REAL DEFAULT 0.5, source_memory_ids TEXT, first_seen TEXT NOT NULL, last_confirmed TEXT NOT NULL,
      times_confirmed INTEGER DEFAULT 1, superseded_by TEXT REFERENCES knowledge(id), status TEXT DEFAULT 'active',
      valid_from TEXT, valid_to TEXT, updated_at TEXT DEFAULT (datetime('now')), metadata_json TEXT,
      extraction_method TEXT DEFAULT 'llm');
    CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE loop_checkpoints (loop_name TEXT PRIMARY KEY, last_run_at TEXT NOT NULL, last_memory_at TEXT, metadata TEXT);
    CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT);
    CREATE TABLE memory_index (
      id TEXT PRIMARY KEY, memory_id TEXT NOT NULL, summary TEXT NOT NULL, key_entities TEXT, key_topics TEXT,
      domain TEXT, topic TEXT, drop_pct REAL, resolved INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE embedding_map (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL, entity_type TEXT NOT NULL, model TEXT NOT NULL,
      created_at TEXT, UNIQUE(entity_id, model));
    CREATE INDEX idx_embedding_map_type ON embedding_map(entity_type);
    CREATE INDEX idx_embedding_map_model ON embedding_map(model);
    CREATE TABLE entities (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE activity_log (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT);
    CREATE TABLE origins_v2 (session_id TEXT PRIMARY KEY, origin TEXT NOT NULL);
    CREATE TABLE conversation_projection_v2 (
      projection_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, stable_key TEXT NOT NULL, text TEXT NOT NULL);
    CREATE VIRTUAL TABLE conversation_projection_fts_v2 USING fts5(
      text, content='conversation_projection_v2', content_rowid='projection_id', tokenize='unicode61');
    CREATE TRIGGER conversation_projection_ai AFTER INSERT ON conversation_projection_v2 BEGIN
      INSERT INTO conversation_projection_fts_v2(rowid,text) VALUES (new.projection_id,new.text);
    END;
    CREATE VIRTUAL TABLE memories_recall_hints_fts USING fts5(
      trigger_hint, content='memories', content_rowid='rowid', tokenize='unicode61');
    CREATE TRIGGER memories_recall_hints_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_recall_hints_fts(rowid, trigger_hint) VALUES (new.rowid, new.trigger_hint);
    END;
    CREATE TRIGGER memories_recall_hints_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_recall_hints_fts(memories_recall_hints_fts, rowid, trigger_hint)
      VALUES ('delete', old.rowid, old.trigger_hint);
    END;
    CREATE TRIGGER memories_recall_hints_au AFTER UPDATE OF trigger_hint ON memories BEGIN
      INSERT INTO memories_recall_hints_fts(memories_recall_hints_fts, rowid, trigger_hint)
      VALUES ('delete', old.rowid, old.trigger_hint);
      INSERT INTO memories_recall_hints_fts(rowid, trigger_hint) VALUES (new.rowid, new.trigger_hint);
    END;
  `);
  db.exec(KNOWLEDGE_SEARCH_DDL); // knowledge_fts + its triggers + knowledge_recall
  if (variant === 'int8') {
    db.exec(`
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        content, source, participants, source_channel, content='memories', content_rowid='rowid', tokenize='porter unicode61');
      CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content, source, participants, source_channel)
        VALUES (NEW.rowid, NEW.content, NEW.source, COALESCE(NEW.participants,''), COALESCE(NEW.source_channel,''));
      END;
      CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, source, participants, source_channel)
        VALUES('delete', OLD.rowid, OLD.content, OLD.source, COALESCE(OLD.participants,''), COALESCE(OLD.source_channel,''));
      END;`);
  } else {
    db.exec(`
      CREATE VIRTUAL TABLE memories_fts USING fts5(content, source, participants, source_channel);
      CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content, source, participants, source_channel)
        VALUES (NEW.rowid, NEW.content, NEW.source, COALESCE(NEW.participants,''), COALESCE(NEW.source_channel,''));
      END;
      CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
        DELETE FROM memories_fts WHERE rowid = OLD.rowid;
      END;`);
  }
  db.exec(`CREATE VIRTUAL TABLE embedding_vec_ollama USING vec0(embedding ${variant === 'int8' ? 'int8' : 'float'}[${DIMS}])`);
  if (variant === 'int8') db.exec(`CREATE VIRTUAL TABLE embedding_vec_gemini USING vec0(embedding float[${DIMS}])`);
}

/**
 * @param {string} dir  empty temp dir (created if missing)
 * @param {{variant?: 'int8'|'float', scale?: number}} opts  scale 1 = 2,000 memories
 * @returns {{dbPath, backupDir, cursorDir, vecType, expect}}
 */
function buildFixture(dir, { variant = 'int8', scale = 1 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'memda-brain.db');
  const backupDir = path.join(dir, 'backups');
  const cursorDir = path.join(dir, 'adapter-cursors');
  fs.mkdirSync(cursorDir, { recursive: true });
  fs.writeFileSync(path.join(cursorDir, 'ctm-a.json'), '{}');
  fs.writeFileSync(path.join(cursorDir, 'ctm-b.json.bak'), '{}');
  fs.writeFileSync(path.join(cursorDir, 'slack-x.json'), '{}');

  const db = new Database(dbPath);
  sqliteVec.load(db);
  db.pragma('foreign_keys=OFF'); // the dangling-successor seeds name rows that do not exist
  db.pragma('journal_mode=WAL');
  createSchema(db, variant);
  const vecType = variant === 'int8' ? 'int8' : 'float';

  const nCtm = Math.round(1000 * scale);
  const nStub = Math.round(300 * scale);
  const nDesktop = Math.round(100 * scale);
  const nSlack = Math.round(450 * scale);
  const nImessage = Math.round(450 * scale);
  const insMem = db.prepare(`INSERT INTO memories(id, source, source_id, memory_type, participants, content, timestamp, trigger_hint, extraction_status)
                              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`);
  const memIds = {
    stub: [], prose: [], desktop: [], slack: [], imessage: [], skill: [], exchangeKept: [], exchangeDup: [],
  };
  db.exec('BEGIN');
  for (let i = 0; i < nCtm; i += 1) {
    const stub = i < nStub;
    const id = `m-ctm-${i}`;
    insMem.run(id, 'ctm', `s${i}`, 'assistant_response', 'ctm', stub ? `[Tool: Bash] run ${i}` : `prose answer number ${i} about widgets`, '2026-09-01T00:00:00Z', `hint ${i}`);
    (stub ? memIds.stub : memIds.prose).push(id);
  }
  for (let i = 0; i < nDesktop; i += 1) {
    const id = `m-desk-${i}`;
    insMem.run(id, 'claude-desktop', `d${i}`, 'exchange', 'desk', `desktop exchange ${i}`, '2026-09-02T00:00:00Z', '');
    memIds.desktop.push(id);
  }
  for (let i = 0; i < nSlack; i += 1) {
    const id = `m-slack-${i}`;
    insMem.run(id, 'slack', `sl${i}`, 'message', 'slack', `slack message ${i} gadget`, '2026-09-03T00:00:00Z', `slack hint ${i}`);
    memIds.slack.push(id);
  }
  for (let i = 0; i < nImessage; i += 1) {
    const id = `m-imsg-${i}`;
    insMem.run(id, 'imessage', `im${i}`, 'message', 'imessage', `imessage text ${i} gizmo`, '2026-09-04T00:00:00Z', '');
    memIds.imessage.push(id);
  }
  // skill_observed rule: old skill LLM output stored line by line.
  const nSkill = 6;
  for (let i = 0; i < nSkill; i += 1) {
    const id = `m-skill-${i}`;
    insMem.run(id, 'skill:weekly-reflection', `sk${i}`, 'observed', 'skill', `observed fragment ${i}`, '2026-04-10T00:00:00Z', '');
    memIds.skill.push(id);
  }
  // exchange_duplicate rule: originals first so duplicates get the higher rowids and distinct source_ids.
  // Group X has source_channel 'chan-x', group Y has NULL; the decoy repeats X's content in another channel (kept).
  const insEx = db.prepare(`INSERT INTO memories(id, source, source_id, source_channel, memory_type, participants, content, timestamp, extraction_status)
                             VALUES (?, 'imessage', ?, ?, 'exchange', 'imessage', ?, '2026-09-05T00:00:00Z', 'pending')`);
  const exchange = (id, channel, content, kept) => {
    insEx.run(id, `src-${id}`, channel, content);
    (kept ? memIds.exchangeKept : memIds.exchangeDup).push(id);
  };
  exchange('m-ex-x0', 'chan-x', 'exchange group x original text', true);
  exchange('m-ex-y0', null, 'exchange group y original text', true);
  exchange('m-ex-x1', 'chan-x', 'exchange group x original text', false);
  exchange('m-ex-x2', 'chan-x', 'exchange group x original text', false);
  exchange('m-ex-y1', null, 'exchange group y original text', false);
  // Group Z: the legacy-keyed row has the LOWER rowid, the new-format key the higher one; the new-format row survives.
  insEx.run('m-ex-z0', 'exchange-0123456789abcdef01234567-3', 'chan-z2', 'exchange group z text');
  memIds.exchangeDup.push('m-ex-z0');
  insEx.run('m-ex-z1', 'exchange-0123456789abcdef01234567', 'chan-z2', 'exchange group z text');
  memIds.exchangeKept.push('m-ex-z1');
  exchange('m-ex-decoy', 'chan-z', 'exchange group x original text', true);
  db.exec('COMMIT');

  // memory_index: every 5th ctm/desktop/slack memory.
  const insIdx = db.prepare('INSERT INTO memory_index(id, memory_id, summary) VALUES (?, ?, ?)');
  let idxN = 0;
  let idxKept = 0;
  db.exec('BEGIN');
  for (const group of ['stub', 'prose', 'desktop', 'slack', 'imessage']) {
    const ids = memIds[group];
    for (let i = 0; i < ids.length; i += 5) {
      insIdx.run(`mi-${idxN += 1}`, ids[i], `summary ${ids[i]}`);
      if (group === 'slack' || group === 'imessage') idxKept += 1;
    }
  }
  // The new groups are indexed row for row, so removed rows must take their index rows with them.
  for (const id of [...memIds.skill, ...memIds.exchangeKept, ...memIds.exchangeDup]) {
    insIdx.run(`mi-${idxN += 1}`, id, `summary ${id}`);
    if (memIds.exchangeKept.includes(id)) idxKept += 1;
  }
  db.exec('COMMIT');

  // knowledge buckets A-E, both statuses; D-active rows carry metadata that must survive.
  const insK = db.prepare(`INSERT INTO knowledge(id, category, subject, predicate, object, source_memory_ids, first_seen, last_confirmed, status, metadata_json)
                            VALUES (?, 'work', ?, 'is', ?, ?, '2026-09-01', '2026-09-01', ?, ?)`);
  const buckets = {
    A: (i) => [`gone-${i}`, `gone-${i + 1}`],
    B: (i) => [memIds.slack[i], memIds.stub[i]],
    C: (i) => [memIds.stub[i], memIds.stub[i + 1]],
    D: (i) => [memIds.stub[i + 2], memIds.prose[i]],
    E: (i) => [memIds.prose[i + 1], memIds.prose[i + 2]],
  };
  const kIds = {};
  db.exec('BEGIN');
  for (const [b, mk] of Object.entries(buckets)) {
    for (const status of ['active', 'superseded']) {
      kIds[`${b}-${status}`] = [];
      for (let i = 0; i < BUCKET_ROWS; i += 1) {
        const id = `k-${b}-${status}-${i}`;
        const meta = b === 'D' && status === 'active' ? '{"x":1}' : null;
        insK.run(id, `subj ${id}`, `obj ${id}`, JSON.stringify(mk(i)), status, meta);
        kIds[`${b}-${status}`].push(id);
      }
    }
  }
  insK.run('k-nojson', 'subj nojson', 'obj', 'not json at all', 'active', null);
  insK.run('k-empty', 'subj empty', 'obj', '[]', 'active', null);
  insK.run('k-brokenarray', 'subj broken', 'obj', '[oops', 'active', null);
  // Knowledge rules. Every row cites a kept slack memory, so the evidence classification leaves them alone.
  const insR = db.prepare(`INSERT INTO knowledge(id, category, subject, predicate, object, source_memory_ids, first_seen, last_confirmed, status, extraction_method)
                            VALUES (?, ?, ?, 'is', ?, ?, '2026-09-01', '2026-09-01', ?, ?)`);
  const cite = (i) => JSON.stringify([memIds.slack[i]]);
  kIds.heuristic = [];
  for (let i = 0; i < 5; i += 1) { // 2 superseded: the rule matches any status
    const id = `k-heur-${i}`;
    insR.run(id, 'work', `heur subj ${i}`, `heur obj ${i}`, cite(10 + i), i < 2 ? 'superseded' : 'active', 'heuristic');
    kIds.heuristic.push(id);
  }
  kIds.offCategory = [];
  for (const [id, category] of [['k-off-rule', 'rule'], ['k-off-fact', 'fact'], ['k-off-observation', 'observation']]) {
    insR.run(id, category, `off subj ${id}`, `off obj ${id}`, cite(15), 'active', 'llm');
    kIds.offCategory.push(id);
  }
  // Two duplicate groups of active rows (case and padding differ; the lowest rowid survives).
  kIds.dupX = ['k-dup-x-0', 'k-dup-x-1', 'k-dup-x-2'];
  ['Dup X', ' dup x ', 'DUP X'].forEach((subj, i) => insR.run(kIds.dupX[i], 'work', subj, 'dup obj x', cite(20 + i), 'active', 'llm'));
  kIds.dupY = ['k-dup-y-0', 'k-dup-y-1'];
  ['dup y', 'Dup Y'].forEach((subj, i) => insR.run(kIds.dupY[i], 'work', subj, 'dup obj y', cite(30 + i), 'active', 'llm'));
  // Dangling successors: superseded_by names no row (FK off while seeding).
  kIds.dangling = ['k-dangling-0', 'k-dangling-1'];
  kIds.dangling.forEach((id, i) => {
    insR.run(id, 'work', `dangling subj ${i}`, `dangling obj ${i}`, cite(40 + i), 'superseded', 'llm');
    db.prepare('UPDATE knowledge SET superseded_by = ? WHERE id = ?').run(`k-nowhere-${i}`, id);
  });
  db.exec('COMMIT');

  // embeddings: every memory and knowledge row gets an ollama vector; 3 prompt vectors; a few gemini ones.
  const insMap = db.prepare('INSERT INTO embedding_map(entity_id, entity_type, model, created_at) VALUES (?, ?, ?, ?)');
  const ollama = variant === 'int8' ? 'nomic-embed-text' : 'nomic-embed-text';
  const insVec = db.prepare(`INSERT INTO embedding_vec_ollama(rowid, embedding) VALUES (?, ${vecType === 'int8' ? 'vec_int8(?)' : 'vec_f32(?)'})`);
  const insGem = variant === 'int8' ? db.prepare('INSERT INTO embedding_vec_gemini(rowid, embedding) VALUES (?, vec_f32(?))') : null;
  const allMem = [
    ...memIds.stub, ...memIds.prose, ...memIds.desktop, ...memIds.slack, ...memIds.imessage,
    ...memIds.skill, ...memIds.exchangeKept, ...memIds.exchangeDup,
  ];
  const allK = Object.values(kIds).flat();
  let seed = 0;
  db.exec('BEGIN');
  const addVec = (entityId, type) => {
    seed += 1;
    const rid = Number(insMap.run(entityId, type, ollama, '2026-09-01').lastInsertRowid);
    insVec.run(BigInt(rid), vectorBytes(vecType, seed));
  };
  for (const id of allMem) addVec(id, 'memory');
  for (const id of allK) addVec(id, 'knowledge');
  for (let i = 0; i < 3; i += 1) addVec(`prompt-${i}`, 'prompt');
  if (insGem) {
    for (const id of [memIds.slack[0], memIds.stub[0], memIds.prose[0], allK[0]]) {
      seed += 1;
      const type = id.startsWith('k-') ? 'knowledge' : 'memory';
      const rid = Number(insMap.run(id, type, 'text-embedding-004', '2026-09-01').lastInsertRowid);
      insGem.run(BigInt(rid), vectorBytes('float', seed));
    }
  }
  db.exec('COMMIT');

  // housekeeping rows + non-scope tables + projection rows
  db.exec(`
    INSERT INTO kv_store(key, value) VALUES ('coding_idle_ingest:v1', '{}'), ('other_key', 'keep');
    INSERT INTO loop_checkpoints(loop_name, last_run_at) VALUES ('ingest:ctm', 'x'), ('ingest:slack', 'y');
    INSERT INTO skills(id, name) VALUES ('s1', 'scan-ctm-sessions'), ('s2', 'other-skill');
    WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 25) INSERT INTO entities(id, name) SELECT 'e' || v, 'entity ' || v FROM n;
    WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < 30) INSERT INTO activity_log(note) SELECT 'n' || v FROM n;
    INSERT INTO origins_v2(session_id, origin) VALUES ('sess-memda', 'memda'), ('sess-ctm', 'ctm');
    INSERT INTO conversation_projection_v2(session_id, stable_key, text) VALUES
      ('sess-memda', 'k1', 'memda native row'), ('sess-ctm', 'k2', 'mirror row'),
      ('claude-jsonl:abc', 'k3', 'path B reparse row');
  `);
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  for (const s of ['-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + s); } catch { /* expected: sqlite already removed the sidecar on close */ }
  }

  const ctmMem = nCtm + nDesktop;
  const keptNew = memIds.exchangeKept.length;
  const removedByRule = { legacy_ctm: ctmMem, skill_observed: nSkill, exchange_duplicate: memIds.exchangeDup.length };
  const expect = {
    memoriesTotal: allMem.length,
    memoriesRemoved: ctmMem + nSkill + memIds.exchangeDup.length,
    removedByRule,
    memoriesKept: nSlack + nImessage + keptNew,
    knowledgeRuleRemoved: { knowledge_heuristic: 5, knowledge_exact_duplicate: 3 }, // dupX 3 -> 1 survivor, dupY 2 -> 1
    knowledgeRemapped: 3,
    knowledgeRepaired: 2,
    memoryIndexKept: idxKept,
    kIds,
    memIds,
    vecType,
    ollamaModel: ollama,
    vecKeptOllama: nSlack + nImessage + keptNew // memory vectors of kept memories
      + 3 // prompt vectors
      + BUCKET_ROWS * 2 // bucket B (both statuses)
      + BUCKET_ROWS * 2 // bucket D-active + E-active (superseded deleted)
      + 3 + 2 + 2, // off-category rows (remapped, kept) + the two duplicate-group survivors + the two dangling-successor rows (repaired, kept)
  };
  return { dbPath, backupDir, cursorDir, vecType, variant, expect };
}

module.exports = { buildFixture, vectorBytes, DIMS, BUCKET_ROWS };
