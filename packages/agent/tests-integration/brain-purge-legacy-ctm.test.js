'use strict';

// Offline brain purge CLI.
// Every test builds its own synthetic brain in a temp dir (sqlite-vec) and passes an explicit --db;
// nothing here resolves or touches the user's real brain.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
const sqliteVec = require('sqlite-vec');

const { buildFixture, BUCKET_ROWS } = require('../tests/helpers/brain-purge-fixture');
const purgeCli = require('../bin/brain-purge-legacy-ctm');

const CLI = path.join(__dirname, '..', 'bin', 'brain-purge-legacy-ctm.js');
const SCOPE_SQL = "('ctm','claude-desktop')";

let root;
const templates = {};
const runs = {};
let seq = 0;

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function listAll(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else out.push(path.relative(dir, full));
    }
  };
  walk(dir);
  return out;
}

function freshCopy(template, name = 'copy') {
  seq += 1;
  const dir = path.join(root, `${name}-${seq}`);
  fs.mkdirSync(path.join(dir, 'adapter-cursors'), { recursive: true });
  fs.copyFileSync(template.dbPath, path.join(dir, 'memda-brain.db'));
  for (const f of fs.readdirSync(template.cursorDir)) fs.copyFileSync(path.join(template.cursorDir, f), path.join(dir, 'adapter-cursors', f));
  return { ...template, dir, dbPath: path.join(dir, 'memda-brain.db'), backupDir: path.join(dir, 'backups'), cursorDir: path.join(dir, 'adapter-cursors') };
}

function cli(args, { env = {}, timeout = 120000 } = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout, env: { ...process.env, NODE_ENV: 'test', ...env },
  });
  let json = null;
  try { json = JSON.parse(res.stdout.trim().split('\n').pop()); } catch { /* expected: usage errors print no JSON */ }
  return { status: res.status, signal: res.signal, stdout: res.stdout, stderr: res.stderr, json };
}

function openRo(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  sqliteVec.load(db);
  return db;
}

function withDb(file, fn) {
  const db = openRo(file);
  try { return fn(db); } finally { db.close(); }
}

const one = (db, sql, ...args) => Object.values(db.prepare(sql).get(...args))[0];

// rowid -> hex of the stored vector bytes, read straight from the chunk shadow table.
function storedVectors(file, table, bytes) {
  return withDb(file, (db) => {
    const m = new Map();
    const rows = db.prepare(`SELECT r.rowid AS rid, hex(substr(c.vectors, r.chunk_offset * ? + 1, ?)) AS h
                               FROM ${table}_rowids r JOIN ${table}_vector_chunks00 c ON c.rowid = r.chunk_id`).all(bytes, bytes);
    for (const r of rows) m.set(Number(r.rid), r.h);
    return m;
  });
}

function chunkCount(file, table) {
  return withDb(file, (db) => one(db, `SELECT COUNT(*) FROM ${table}_chunks`));
}

function tableCounts(file, tables) {
  return withDb(file, (db) => Object.fromEntries(tables.map((t) => [t, one(db, `SELECT COUNT(*) FROM ${t}`)])));
}

const NON_SCOPE_TABLES = ['entities', 'activity_log', 'origins_v2', 'conversation_projection_v2'];

function runFull(fx, extra = []) {
  const before = { sha: sha256(fx.dbPath), counts: tableCounts(fx.dbPath, NON_SCOPE_TABLES) };
  const res = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json', ...extra]);
  // sidecars straight after the CLI exits, before any handle of ours opens the files
  const sidecars = listAll(fx.dir).filter((f) => /-(wal|shm|journal)$/.test(f));
  return { fx, before, res, sidecars };
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-purge-'));
  templates.int8 = buildFixture(path.join(root, 'tpl-int8'), { variant: 'int8' });
  templates.float = buildFixture(path.join(root, 'tpl-float'), { variant: 'float' });
  runs.int8 = runFull(freshCopy(templates.int8, 'int8'));
  runs.float = runFull(freshCopy(templates.float, 'float'));
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function assertPurgedD12(run) {
  const { fx, before: pre, res } = run;
  const e = fx.expect;
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.result, 'purged');
  withDb(fx.dbPath, (db) => {
    // (a) memories
    assert.equal(one(db, `SELECT COUNT(*) FROM memories WHERE source IN ${SCOPE_SQL}`), 0);
    assert.equal(one(db, 'SELECT COUNT(*) FROM memories'), e.memoriesKept);
    assert.equal(one(db, "SELECT COUNT(*) FROM memories WHERE source='slack'"), e.memIds.slack.length);
    assert.equal(one(db, "SELECT COUNT(*) FROM memories WHERE source='imessage'"), e.memIds.imessage.length + e.memIds.exchangeKept.length);
    // rowids preserved for kept rows: the rowid of every kept memory is unchanged vs the backup
    const orig = openRo(res.json.backup_path);
    try {
      const was = new Map(orig.prepare('SELECT id, rowid AS r FROM memories').all().map((r) => [r.id, r.r]));
      for (const r of db.prepare('SELECT id, rowid AS r FROM memories').all()) assert.equal(r.r, was.get(r.id), `rowid of ${r.id}`);
    } finally { orig.close(); }
    // (b) memory_index
    assert.equal(one(db, 'SELECT COUNT(*) FROM memory_index'), e.memoryIndexKept);
    assert.equal(one(db, 'SELECT COUNT(*) FROM memory_index WHERE memory_id NOT IN (SELECT id FROM memories)'), 0);
    // (c) knowledge: A, C, D-superseded, E-superseded deleted; B untouched
    const ids = new Set(db.prepare('SELECT id FROM knowledge').all().map((r) => r.id));
    for (const key of ['A-active', 'A-superseded', 'C-active', 'C-superseded', 'D-superseded', 'E-superseded']) {
      for (const id of e.kIds[key]) assert.equal(ids.has(id), false, `${id} must be deleted`);
    }
    for (const key of ['B-active', 'B-superseded']) {
      for (const id of e.kIds[key]) {
        assert.equal(ids.has(id), true, `${id} (bucket B) must be untouched`);
        assert.notEqual(one(db, 'SELECT source_memory_ids FROM knowledge WHERE id=?', id), '[]');
      }
    }
    // (d) D-active / E-active kept with evidence cleared and tagged
    for (const key of ['D-active', 'E-active']) {
      for (const id of e.kIds[key]) {
        const row = db.prepare('SELECT source_memory_ids, metadata_json FROM knowledge WHERE id=?').get(id);
        assert.equal(row.source_memory_ids, '[]');
        assert.equal(JSON.parse(row.metadata_json).evidence_purged, 'legacy-ctm');
      }
    }
    assert.equal(JSON.parse(one(db, "SELECT metadata_json FROM knowledge WHERE id=?", e.kIds['D-active'][0])).x, 1, 'existing metadata survives');
    for (const id of ['k-nojson', 'k-empty', 'k-brokenarray']) assert.equal(ids.has(id), true, `${id} untouched`);
    // (e) embedding_map / vectors for gone entities removed; map == vec per model
    assert.equal(one(db, `SELECT COUNT(*) FROM embedding_map WHERE entity_type='memory' AND entity_id NOT IN (SELECT id FROM memories)`), 0);
    assert.equal(one(db, `SELECT COUNT(*) FROM embedding_map WHERE entity_type='knowledge' AND entity_id NOT IN (SELECT id FROM knowledge)`), 0);
    assert.equal(one(db, "SELECT COUNT(*) FROM embedding_map WHERE model=?", e.ollamaModel), e.vecKeptOllama);
    assert.equal(one(db, 'SELECT COUNT(*) FROM embedding_vec_ollama_rowids'), e.vecKeptOllama);
    assert.equal(one(db, "SELECT COUNT(*) FROM embedding_map WHERE entity_type='prompt'"), 3);
    // (f) housekeeping
    assert.equal(one(db, "SELECT COUNT(*) FROM kv_store WHERE key='coding_idle_ingest:v1'"), 0);
    assert.equal(one(db, "SELECT COUNT(*) FROM kv_store WHERE key='other_key'"), 1);
    assert.equal(JSON.parse(one(db, "SELECT value FROM kv_store WHERE key='legacy_ctm_purge:v1'")).state, 'done');
    assert.equal(one(db, "SELECT COUNT(*) FROM loop_checkpoints WHERE loop_name='ingest:ctm'"), 0);
    assert.equal(one(db, "SELECT COUNT(*) FROM loop_checkpoints WHERE loop_name='ingest:slack'"), 1);
    assert.equal(one(db, "SELECT COUNT(*) FROM skills WHERE name='scan-ctm-sessions'"), 0);
    assert.equal(one(db, "SELECT COUNT(*) FROM skills WHERE name='other-skill'"), 1);
    // Nothing outside the purge scope: the path-B and origin='memda' projection rows are still there
    assert.equal(one(db, "SELECT COUNT(*) FROM conversation_projection_v2 WHERE session_id GLOB '*-jsonl:*'"), 1);
    assert.equal(one(db, "SELECT COUNT(*) FROM origins_v2 WHERE origin='memda'"), 1);
  });
  assert.deepEqual(tableCounts(fx.dbPath, NON_SCOPE_TABLES), pre.counts, 'every non-scope table count is unchanged');
  assert.deepEqual(fs.readdirSync(fx.cursorDir).sort(), ['slack-x.json'], 'ctm cursor files removed, others kept');
  // the original is preserved byte-for-byte as the backup
  assert.equal(sha256(res.json.backup_path), pre.sha);
  assert.equal(path.dirname(res.json.backup_path), fx.backupDir);
  assert.match(path.basename(res.json.backup_path), /^memda-brain-pre-ctm-purge-\d{8}T\d{6}Z\.db$/);
}

describe('int8 vec table, external-content FTS', () => {
  it('purges exactly the legacy scope and keeps every non-scope table count', () => {
    assertPurgedD12(runs.int8);
  });

  it('reports removed/kept counts that match the fixture arithmetic', () => {
    const j = runs.int8.res.json;
    const e = runs.int8.fx.expect;
    assert.equal(j.removed.memories, e.memoriesRemoved);
    assert.equal(j.kept.memories, e.memoriesKept);
    assert.equal(j.removed.knowledge, BUCKET_ROWS * 6 + 5 + 3); // evidence buckets + heuristic + duplicate rows
    assert.equal(j.kept.knowledge_evidence_cleared, BUCKET_ROWS * 2);
    assert.equal(j.kept.vectors.ollama, e.vecKeptOllama);
    assert.equal(j.kept.vectors.gemini, 1);
    assert.ok(j.bytes_after < j.bytes_before);
    assert.equal(j.fts.memories_fts, 'rebuilt');
  });

  it('rebuilds the vec0 table (3 chunks shrink) and the FTS indexes answer queries', () => {
    const fx = runs.int8.fx;
    assert.equal(chunkCount(templates.int8.dbPath, 'embedding_vec_ollama'), 3, 'fixture really has 3 chunks');
    assert.equal(chunkCount(fx.dbPath, 'embedding_vec_ollama'), 1);
    withDb(fx.dbPath, (db) => {
      assert.ok(one(db, "SELECT COUNT(*) FROM memories_fts WHERE memories_fts MATCH 'gadget'") > 0);
      assert.equal(one(db, "SELECT COUNT(*) FROM memories_fts WHERE memories_fts MATCH 'widgets'"), 0);
      assert.ok(one(db, "SELECT COUNT(*) FROM memories_recall_hints_fts WHERE memories_recall_hints_fts MATCH 'slack'") > 0);
      assert.equal(one(db, "SELECT COUNT(*) FROM memories_recall_hints_fts WHERE memories_recall_hints_fts MATCH 'hint'"), one(db, "SELECT COUNT(*) FROM memories WHERE trigger_hint <> ''"));
    });
  });
});

describe('float[768] vec table, contentful memories_fts', () => {
  it('purges exactly the legacy scope', () => {
    assertPurgedD12(runs.float);
    const j = runs.float.res.json;
    assert.deepEqual(Object.keys(j.kept.vectors), ['ollama']);
  });

  it('keeps the contentful FTS in step with memories', () => {
    withDb(runs.float.fx.dbPath, (db) => {
      assert.equal(one(db, 'SELECT COUNT(*) FROM memories_fts'), runs.float.fx.expect.memoriesKept);
      assert.equal(one(db, "SELECT COUNT(*) FROM memories_fts WHERE memories_fts MATCH 'widgets'"), 0);
    });
  });
});

describe('vectors of kept entities are byte-identical', () => {
  for (const [variant, bytes, table] of [['int8', 768, 'embedding_vec_ollama'], ['float', 3072, 'embedding_vec_ollama']]) {
    it(`${variant}: every kept rowid has the same stored bytes before and after`, () => {
      const run = runs[variant];
      const before = storedVectors(run.res.json.backup_path, table, bytes);
      const after = storedVectors(run.fx.dbPath, table, bytes);
      assert.equal(after.size, run.fx.expect.vecKeptOllama);
      for (const [rid, hex] of after) assert.equal(hex, before.get(rid), `vector bytes of rowid ${rid}`);
    });
  }

  it('int8 run: the float gemini table survives byte-identical too', () => {
    const run = runs.int8;
    const before = storedVectors(run.res.json.backup_path, 'embedding_vec_gemini', 3072);
    const after = storedVectors(run.fx.dbPath, 'embedding_vec_gemini', 3072);
    assert.equal(after.size, 1);
    for (const [rid, hex] of after) assert.equal(hex, before.get(rid));
  });
});

describe('the final file', () => {
  for (const variant of ['int8', 'float']) {
    it(`${variant}: integrity_check ok, three FTS integrity-checks, WAL mode, no sidecars`, () => {
      const { fx } = runs[variant];
      assert.deepEqual(runs[variant].sidecars, [], 'the CLI left no -wal/-shm/-journal next to the db or the backup');
      withDb(fx.dbPath, (db) => {
        assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
        assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
      });
      const w = new Database(fx.dbPath);
      sqliteVec.load(w);
      try {
        for (const name of ['memories_fts', 'memories_recall_hints_fts', 'conversation_projection_fts_v2']) {
          w.exec(`INSERT INTO ${name}(${name}, rank) VALUES('integrity-check', 1)`);
        }
      } finally { w.close(); }
    });
  }

  it('the CLI itself leaves no sidecar, scratch or final file behind', () => {
    const fx = freshCopy(templates.int8);
    const res = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']);
    assert.equal(res.status, 0, res.stderr);
    const files = listAll(fx.dir);
    assert.deepEqual(files.filter((f) => /-(wal|shm|journal)$|scratch|\.final/.test(f)), []);
    assert.equal(files.filter((f) => f.startsWith('backups')).length, 1);
  });

  it('read-write open of a purged brain still answers vec KNN (the module accepts the rebuilt table)', () => {
    const { fx } = runs.int8;
    withDb(fx.dbPath, (db) => {
      const rid = one(db, 'SELECT MIN(rowid) FROM embedding_vec_ollama_rowids');
      const hex = storedVectors(fx.dbPath, 'embedding_vec_ollama', 768).get(Number(rid));
      const hit = db.prepare('SELECT rowid FROM embedding_vec_ollama WHERE embedding MATCH vec_int8(?) AND k = 1').get(Buffer.from(hex, 'hex'));
      assert.equal(Number(hit.rowid), Number(rid));
    });
  });
});

describe('removal rules: skill_observed and exchange_duplicate', () => {
  it('a real run removes every skill observed row and keeps exactly one exchange per group (lowest rowid, or the new-format key)', () => {
    const { fx, res } = runs.int8;
    const e = fx.expect;
    assert.equal(res.status, 0, res.stderr);
    withDb(fx.dbPath, (db) => {
      assert.equal(one(db, "SELECT COUNT(*) FROM memories WHERE source LIKE 'skill:%'"), 0);
      const groups = db.prepare(`SELECT source_channel AS ch, content, COUNT(*) AS n, MIN(id) AS id, MIN(rowid) AS r
                                   FROM memories WHERE memory_type='exchange' AND source='imessage'
                                  GROUP BY source_channel, content`).all();
      assert.equal(groups.length, 4, 'x, y, the other-channel decoy and z');
      for (const g of groups) assert.equal(g.n, 1, `${g.content} / ${g.ch}`);
      assert.deepEqual(groups.map((g) => g.id).sort(), [...e.memIds.exchangeKept].sort());
      const orig = openRo(res.json.backup_path);
      try {
        for (const id of e.memIds.exchangeKept) {
          const was = orig.prepare('SELECT rowid AS r FROM memories WHERE id=?').get(id).r;
          const now = db.prepare('SELECT rowid AS r FROM memories WHERE id=?').get(id).r;
          assert.equal(now, was, `${id} keeps its rowid`);
        }
        const x0 = orig.prepare("SELECT rowid AS r FROM memories WHERE id='m-ex-x0'").get().r;
        for (const id of ['m-ex-x1', 'm-ex-x2']) {
          assert.ok(orig.prepare('SELECT rowid AS r FROM memories WHERE id=?').get(id).r > x0, `${id} is a later duplicate`);
        }
      } finally { orig.close(); }
      // vectors and memory_index rows of the removed memories are gone
      const removed = [...e.memIds.skill, ...e.memIds.exchangeDup];
      for (const id of removed) {
        assert.equal(one(db, 'SELECT COUNT(*) FROM memory_index WHERE memory_id=?', id), 0, `${id} index row`);
        assert.equal(one(db, 'SELECT COUNT(*) FROM embedding_map WHERE entity_id=?', id), 0, `${id} vector map`);
      }
      assert.equal(one(db, 'SELECT COUNT(*) FROM memory_index WHERE memory_id NOT IN (SELECT id FROM memories)'), 0);
      assert.equal(one(db, "SELECT COUNT(*) FROM embedding_map WHERE entity_type='memory' AND entity_id NOT IN (SELECT id FROM memories)"), 0);
    });
  });

  it('--dry-run --json reports the per-rule counts, and the real run reports the same', () => {
    const fx = freshCopy(templates.int8, 'rules');
    const dry = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--dry-run', '--json']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.deepEqual(dry.json.removed.memories_by_rule, fx.expect.removedByRule);
    assert.equal(dry.json.removed.memories, fx.expect.memoriesRemoved);
    assert.equal(dry.json.removed.memories, Object.values(dry.json.removed.memories_by_rule).reduce((a, b) => a + b, 0));
    const real = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']);
    assert.deepEqual(real.json.removed.memories_by_rule, fx.expect.removedByRule);
    assert.equal(runs.int8.res.json.removed.memories_by_rule.skill_observed, fx.expect.removedByRule.skill_observed);
  });

  it('the marker is tool_version 4 and lists the rules', () => {
    withDb(runs.int8.fx.dbPath, (db) => {
      const marker = JSON.parse(one(db, "SELECT value FROM kv_store WHERE key='legacy_ctm_purge:v1'"));
      assert.equal(marker.state, 'done');
      assert.equal(marker.tool_version, 4);
      assert.deepEqual(marker.rules, ['legacy_ctm', 'skill_observed', 'exchange_duplicate', 'knowledge_heuristic', 'knowledge_exact_duplicate', 'knowledge_off_category', 'knowledge_dangling_successor']);
    });
  });

  it('a second run is a noop (all three rules find nothing)', () => {
    const res = cli(['--db', runs.int8.fx.dbPath, '--backup-dir', runs.int8.fx.backupDir, '--json']);
    assert.equal(res.json.result, 'noop');
    assert.deepEqual(res.json.removed.memories_by_rule, { legacy_ctm: 0, skill_observed: 0, exchange_duplicate: 0 });
  });

  it('a brain with ONLY exchange duplicates (no CTM rows) is not a noop and is purged', () => {
    const fx = freshCopy(templates.int8, 'only-dups');
    const first = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']);
    assert.equal(first.status, 0, first.stderr);
    const w = new Database(fx.dbPath);
    sqliteVec.load(w);
    try {
      const ins = w.prepare(`INSERT INTO memories(id, source, source_id, source_channel, memory_type, content, timestamp)
                              VALUES (?, 'imessage', ?, NULL, 'exchange', 'only dup text', '2026-09-06T00:00:00Z')`);
      for (const n of ['a', 'b', 'c']) ins.run(`m-only-${n}`, `only-${n}`);
    } finally { w.close(); }
    const sha = sha256(fx.dbPath);
    const dry = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--dry-run', '--json']);
    assert.equal(dry.json.result, 'dry-run');
    assert.deepEqual(dry.json.removed.memories_by_rule, { legacy_ctm: 0, skill_observed: 0, exchange_duplicate: 2 });
    assert.equal(sha256(fx.dbPath), sha);
    const real = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']);
    assert.equal(real.status, 0, real.stderr);
    assert.equal(real.json.result, 'purged');
    withDb(fx.dbPath, (db) => {
      assert.deepEqual(db.prepare("SELECT id FROM memories WHERE content='only dup text'").all().map((r) => r.id), ['m-only-a']);
    });
    assert.equal(cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']).json.result, 'noop');
  });
});

describe('knowledge rules (heuristic, exact duplicate, off category)', () => {
  it('a real run removes heuristic rows, merges duplicates, remaps categories, and keeps FTS and vectors in step', () => {
    const { fx } = runs.int8;
    const e = fx.expect;
    withDb(fx.dbPath, (db) => {
      assert.equal(one(db, "SELECT COUNT(*) FROM knowledge WHERE extraction_method = 'heuristic'"), 0);
      for (const id of e.kIds.heuristic) assert.equal(db.prepare('SELECT 1 FROM knowledge WHERE id=?').get(id), undefined);
      assert.equal(one(db, "SELECT COUNT(*) FROM knowledge WHERE status='active' AND category NOT IN ('technical','preference','relationship','work','personal','world','decision')"), 0);
      const cat = (id) => one(db, 'SELECT category FROM knowledge WHERE id=?', id);
      assert.deepEqual(['k-off-rule', 'k-off-fact', 'k-off-observation'].map(cat), ['preference', 'work', 'work']);
      for (const [group, n] of [[e.kIds.dupX, 3], [e.kIds.dupY, 2]]) {
        const row = db.prepare('SELECT times_confirmed, source_memory_ids FROM knowledge WHERE id=?').get(group[0]);
        assert.equal(row.times_confirmed, n);
        assert.equal(JSON.parse(row.source_memory_ids).length, n, 'merged source_memory_ids');
        for (const id of group.slice(1)) assert.equal(db.prepare('SELECT 1 FROM knowledge WHERE id=?').get(id), undefined);
      }
      const gone = [...e.kIds.heuristic, ...e.kIds.dupX.slice(1), ...e.kIds.dupY.slice(1)];
      for (const id of gone) {
        assert.equal(db.prepare('SELECT 1 FROM embedding_map WHERE entity_id=?').get(id), undefined, `${id} embedding_map row`);
      }
      assert.equal(one(db, 'SELECT COUNT(*) FROM embedding_vec_ollama_rowids'), e.vecKeptOllama);
      assert.equal(one(db, "SELECT COUNT(*) FROM knowledge_fts WHERE knowledge_fts MATCH '\"heur\"'"), 0);
    });
  });

  it('knowledge_fts passes its integrity-check after the deletes', () => {
    const w = new Database(runs.int8.fx.dbPath);
    try {
      w.exec("INSERT INTO knowledge_fts(knowledge_fts, rank) VALUES('integrity-check', 1)"); // throws on a mismatch
      w.pragma('wal_checkpoint(TRUNCATE)');
    } finally { w.close(); }
  });

  it('dangling superseded_by pointers are repaired to NULL, rows kept, and no dangling pointer remains', () => {
    withDb(runs.int8.fx.dbPath, (db) => {
      for (const id of runs.int8.fx.expect.kIds.dangling) {
        assert.deepEqual(db.prepare('SELECT superseded_by AS s FROM knowledge WHERE id=?').get(id), { s: null });
      }
      assert.equal(one(db, 'SELECT COUNT(*) FROM knowledge WHERE superseded_by IS NOT NULL AND superseded_by NOT IN (SELECT id FROM knowledge)'), 0);
    });
  });

  it('--dry-run --json reports the knowledge counts and writes nothing', () => {
    const fx = freshCopy(templates.int8, 'k-dry');
    const sha = sha256(fx.dbPath);
    const dry = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--dry-run', '--json']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.deepEqual(dry.json.removed.knowledge_by_rule, fx.expect.knowledgeRuleRemoved);
    assert.equal(dry.json.remapped.knowledge_off_category, 3);
    assert.equal(dry.json.repaired.knowledge_dangling_successor, 2);
    assert.equal(sha256(fx.dbPath), sha);
  });

  it('a second run is a noop with zero knowledge counts', () => {
    const res = cli(['--db', runs.int8.fx.dbPath, '--backup-dir', runs.int8.fx.backupDir, '--json']);
    assert.equal(res.json.result, 'noop');
    assert.deepEqual(res.json.removed.knowledge_by_rule, { knowledge_heuristic: 0, knowledge_exact_duplicate: 0 });
    assert.equal(res.json.remapped.knowledge_off_category, 0);
    assert.equal(res.json.repaired.knowledge_dangling_successor, 0);
  });

  it('a brain with ONLY knowledge duplicates (no memory rule hits) is not a noop and is purged', () => {
    const fx = freshCopy(templates.int8, 'k-only-dups');
    assert.equal(cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']).status, 0);
    const w = new Database(fx.dbPath);
    sqliteVec.load(w);
    try {
      const ins = w.prepare(`INSERT INTO knowledge(id, category, subject, predicate, object, source_memory_ids, first_seen, last_confirmed, status)
                              VALUES (?, 'work', 'only dup', 'is', 'only dup obj', '[]', '2026-09-06', '2026-09-06', 'active')`);
      for (const n of ['a', 'b']) ins.run(`k-only-${n}`);
    } finally { w.close(); }
    const dry = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--dry-run', '--json']);
    assert.equal(dry.json.result, 'dry-run');
    assert.deepEqual(dry.json.removed.memories_by_rule, { legacy_ctm: 0, skill_observed: 0, exchange_duplicate: 0 });
    assert.equal(dry.json.removed.knowledge_by_rule.knowledge_exact_duplicate, 1);
    const real = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']);
    assert.equal(real.status, 0, real.stderr);
    assert.equal(real.json.result, 'purged');
    withDb(fx.dbPath, (db) => {
      assert.deepEqual(db.prepare("SELECT id, times_confirmed FROM knowledge WHERE subject='only dup'").all(), [{ id: 'k-only-a', times_confirmed: 2 }]);
    });
    assert.equal(cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']).json.result, 'noop');
  });
});

describe('one row matching two knowledge rules', () => {
  it('an off-category duplicate-group survivor and an off-category row with a dangling successor purge cleanly, then noop', () => {
    const fx = freshCopy(templates.int8, 'k-two-rules');
    assert.equal(cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']).status, 0);
    const w = new Database(fx.dbPath);
    sqliteVec.load(w);
    try {
      w.pragma('foreign_keys = OFF');
      const ins = w.prepare(`INSERT INTO knowledge(id, category, subject, predicate, object, source_memory_ids, first_seen, last_confirmed, status, superseded_by)
                              VALUES (?, ?, ?, 'is', ?, '[]', '2026-09-06', '2026-09-06', 'active', ?)`);
      ins.run('k2-dup-a', 'fact', 'two rules', 'same obj', null);
      ins.run('k2-dup-b', 'work', 'two rules', 'same obj', null);
      ins.run('k2-dangle', 'observation', 'two rules dangling', 'other obj', 'k2-no-such-row');
    } finally { w.close(); }
    const dry = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--dry-run', '--json']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(dry.json.removed.knowledge_by_rule.knowledge_exact_duplicate, 1);
    assert.equal(dry.json.remapped.knowledge_off_category, 2);
    assert.equal(dry.json.repaired.knowledge_dangling_successor, 1);
    const real = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']);
    assert.equal(real.status, 0, real.stderr);
    assert.equal(real.json.result, 'purged');
    withDb(fx.dbPath, (db) => {
      assert.deepEqual(db.prepare("SELECT id, category, times_confirmed FROM knowledge WHERE subject='two rules'").all(), [{ id: 'k2-dup-a', category: 'work', times_confirmed: 2 }]);
      assert.deepEqual(db.prepare("SELECT category, superseded_by AS s FROM knowledge WHERE id='k2-dangle'").get(), { category: 'work', s: null });
    });
    assert.equal(cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']).json.result, 'noop');
  });
});

describe('duplicate survivor evidence', () => {
  it('exact-duplicate survivor never inherits evidence the same purge removes; verification passes', () => {
    const fx = freshCopy(templates.int8, 'k-merge-removed');
    assert.equal(cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']).status, 0);
    const w = new Database(fx.dbPath);
    sqliteVec.load(w);
    try {
      w.prepare(`INSERT INTO memories(id, source, memory_type, content, timestamp)
                 VALUES ('m-merge-removed', 'skill:memory-search', 'observed', 'observed by a skill', '2026-09-06T00:00:00Z')`).run();
      const ins = w.prepare(`INSERT INTO knowledge(id, category, subject, predicate, object, source_memory_ids, extraction_method, first_seen, last_confirmed, status)
                              VALUES (?, 'work', 'Merge Removed', 'is', 'Same Obj', ?, 'llm', '2026-09-06', '2026-09-06', 'active')`);
      ins.run('k-mr-a', '[]');
      ins.run('k-mr-b', JSON.stringify(['m-merge-removed']));
    } finally { w.close(); }
    const real = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']);
    assert.equal(real.status, 0, real.stderr);
    assert.ok(!/verification failed/.test(real.stdout + real.stderr), 'no verification failure');
    assert.equal(real.json.ok, true);
    assert.equal(real.json.removed.knowledge_by_rule.knowledge_exact_duplicate, 1);
    withDb(fx.dbPath, (db) => {
      assert.deepEqual(db.prepare("SELECT id, source_memory_ids AS s FROM knowledge WHERE subject='Merge Removed'").all(), [{ id: 'k-mr-a', s: '[]' }]);
      assert.equal(db.prepare("SELECT 1 FROM memories WHERE id='m-merge-removed'").get(), undefined);
    });
  });
});

describe('second run on a purged brain', () => {
  it('is a noop that does not touch the file and finishes in under 2 s', () => {
    const { fx } = runs.int8;
    const st = fs.statSync(fx.dbPath);
    const shaBefore = sha256(fx.dbPath);
    const noSidecars = (dir) => listAll(dir).filter((f) => !/-(wal|shm)$/.test(f));
    const filesBefore = noSidecars(fx.dir);
    const res = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.result, 'noop');
    assert.ok(res.json.ms.total < 2000, `noop took ${res.json.ms.total} ms`);
    assert.equal(fs.statSync(fx.dbPath).mtimeMs, st.mtimeMs);
    assert.equal(sha256(fx.dbPath), shaBefore);
    assert.deepEqual(noSidecars(fx.dir), filesBefore);
  });
});

describe('--dry-run', () => {
  for (const [variant, extra] of [['int8', []], ['int8', ['--keep-superseded-knowledge']], ['float', []]]) {
    it(`${variant} ${extra.join(' ') || '(default)'}: reports the counts the real run later reports and writes nothing`, () => {
      const fx = freshCopy(templates[variant], 'dry');
      const shaBefore = sha256(fx.dbPath);
      const filesBefore = listAll(fx.dir);
      const dry = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--dry-run', '--json', ...extra]);
      assert.equal(dry.status, 0, dry.stderr);
      assert.equal(dry.json.result, 'dry-run');
      assert.equal(sha256(fx.dbPath), shaBefore);
      assert.deepEqual(listAll(fx.dir), filesBefore, 'no file written, no backup dir created');
      assert.ok(dry.json.estimate.disk_needed_bytes > 0);

      const real = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json', ...extra]);
      assert.equal(real.status, 0, real.stderr);
      assert.deepEqual(real.json.removed, dry.json.removed);
      assert.deepEqual(real.json.kept, dry.json.kept);
    });
  }
});

describe('--keep-superseded-knowledge', () => {
  it('keeps bucket E-superseded rows with their evidence cleared, still deletes D-superseded', () => {
    const fx = freshCopy(templates.int8, 'keep');
    const res = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json', '--keep-superseded-knowledge']);
    assert.equal(res.status, 0, res.stderr);
    withDb(fx.dbPath, (db) => {
      for (const id of fx.expect.kIds['E-superseded']) {
        const row = db.prepare('SELECT source_memory_ids, metadata_json FROM knowledge WHERE id=?').get(id);
        assert.equal(row.source_memory_ids, '[]');
        assert.equal(JSON.parse(row.metadata_json).evidence_purged, 'legacy-ctm');
      }
      for (const id of fx.expect.kIds['D-superseded']) assert.equal(db.prepare('SELECT 1 FROM knowledge WHERE id=?').get(id), undefined);
      assert.equal(one(db, "SELECT COUNT(*) FROM embedding_map WHERE model='nomic-embed-text'"), fx.expect.vecKeptOllama + BUCKET_ROWS);
    });
    // and a second run must not delete them as "dangling" (bucket A)
    const again = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json', '--keep-superseded-knowledge']);
    assert.equal(again.json.result, 'noop');
  });
});

describe('liveness', () => {
  it('exits 3 and writes nothing while another process holds BEGIN IMMEDIATE', async () => {
    const fx = freshCopy(templates.int8, 'live');
    const holderScript = `
      const D = require(${JSON.stringify(require.resolve('better-sqlite3'))});
      const db = new D(${JSON.stringify(fx.dbPath)});
      db.pragma('journal_mode=WAL');
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('ready\\n');
      process.stdin.on('data', () => {}); process.stdin.on('end', () => { db.exec('ROLLBACK'); db.close(); });
    `;
    const holder = spawn(process.execPath, ['-e', holderScript], { stdio: ['pipe', 'pipe', 'inherit'] });
    try {
      await new Promise((resolve, reject) => {
        holder.stdout.once('data', resolve);
        holder.once('error', reject);
        holder.once('exit', () => reject(new Error('holder exited early')));
      });
      const shaBefore = sha256(fx.dbPath);
      const filesBefore = listAll(fx.dir);
      const live = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']);
      assert.equal(live.status, 3, live.stderr);
      assert.equal(sha256(fx.dbPath), shaBefore, 'the live db main file was not rewritten');
      assert.deepEqual(listAll(fx.dir), filesBefore, 'nothing was created by the refused run');
    } finally {
      // The holder exits on stdin EOF. Its 'exit' may already have fired (and been
      // consumed by the early-exit listener above), so wait only while it is still
      // running, and release every pipe: a leftover pipe or child handle kept this
      // file's process alive after its last test. The wait is on the exit event
      // alone; the file's hang guard bounds it.
      holder.stdin.end();
      if (holder.exitCode === null && holder.signalCode === null) {
        await new Promise((resolve) => { holder.once('exit', resolve); });
      }
      holder.removeAllListeners();
      holder.stdout.destroy();
      holder.stdin.destroy();
    }
  });

  it('exits 3 even with --force-live when the write-lock file names an alive pid', () => {
    const fx = freshCopy(templates.int8, 'lockpid');
    fs.writeFileSync(`${fx.dbPath}.write-lock`, JSON.stringify({ pid: process.pid, token: 'test', label: 'fake' }));
    const shaBefore = sha256(fx.dbPath);
    const filesBefore = listAll(fx.dir);
    const res = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json', '--force-live']);
    assert.equal(res.status, 3, res.stderr);
    assert.equal(res.json.ok, false);
    assert.equal(sha256(fx.dbPath), shaBefore);
    assert.deepEqual(listAll(fx.dir), filesBefore);
  });

  it('a write-lock file naming a dead pid does not block the purge', () => {
    const fx = freshCopy(templates.int8, 'deadlock');
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    fs.writeFileSync(`${fx.dbPath}.write-lock`, JSON.stringify({ pid: dead, token: 'old' }));
    const res = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.result, 'purged');
  });
});

describe('swap guard (step 12)', () => {
  for (const sidecar of ['-wal', '-journal']) {
    it(`a non-empty ${sidecar} planted after the purge started: exit 3, original untouched, no stray files`, async () => {
      const fx = freshCopy(templates.int8, 'swapguard');
      const shaBefore = sha256(fx.dbPath);
      const filesBefore = listAll(fx.dir);
      const out = await purgeCli.run(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json'], {
        log: () => {},
        beforeSwap: () => fs.writeFileSync(fx.dbPath + sidecar, 'stale frames'),
      });
      assert.equal(out.code, 3, JSON.stringify(out.out));
      assert.match(out.out.error, /nothing swapped/);
      assert.equal(sha256(fx.dbPath), shaBefore);
      fs.unlinkSync(fx.dbPath + sidecar);
      assert.deepEqual(listAll(fx.dir), filesBefore, 'scratch, final and backup are all absent');
    });
  }
});

describe('free space', () => {
  it('exits 4 when free space is below 2 x size + 64 MiB, writing nothing', async () => {
    const fx = freshCopy(templates.int8, 'space');
    const shaBefore = sha256(fx.dbPath);
    const filesBefore = listAll(fx.dir);
    const size = fs.statSync(fx.dbPath).size;
    const out = await purgeCli.run(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json'], {
      log: () => {},
      statfs: () => ({ bsize: 1, bavail: 2 * size + 64 * 1024 * 1024 - 1 }),
    });
    assert.equal(out.code, 4);
    assert.equal(sha256(fx.dbPath), shaBefore);
    assert.deepEqual(listAll(fx.dir), filesBefore);
    const ok = await purgeCli.run(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json', '--dry-run'], {
      log: () => {},
      statfs: () => ({ bsize: 1, bavail: 2 * size + 64 * 1024 * 1024 }),
    });
    assert.equal(ok.code, 0, JSON.stringify(ok.out));
  });
});

describe('preconditions and usage', () => {
  it('exit 6 for a db under a cloud-storage root', () => {
    const dir = path.join(root, 'cloud', 'Dropbox', 'brain');
    fs.mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, 'memda-brain.db');
    fs.copyFileSync(templates.int8.dbPath, dbPath);
    const res = cli(['--db', dbPath, '--json']);
    assert.equal(res.status, 6);
    assert.equal(res.json.ok, false);
  });

  it('exit 2 for a missing file, an unknown flag, and a brain too old to purge', () => {
    assert.equal(cli(['--db', path.join(root, 'nope.db'), '--json']).status, 2);
    assert.equal(cli(['--db', templates.int8.dbPath, '--bogus']).status, 2);
    assert.equal(cli(['--db']).status, 2);
    const dir = path.join(root, 'old');
    fs.mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, 'memda-brain.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, content TEXT)');
    db.close();
    const shaBefore = sha256(dbPath);
    const res = cli(['--db', dbPath, '--json']);
    assert.equal(res.status, 2);
    assert.match(res.json.error, /start the app once so it migrates/);
    assert.equal(sha256(dbPath), shaBefore);
  });

  it('exit 2 for a file that is not a database', () => {
    const dbPath = path.join(root, 'garbage.db');
    fs.writeFileSync(dbPath, 'this is not sqlite '.repeat(300));
    assert.equal(cli(['--db', dbPath, '--json']).status, 2);
  });
});

describe('the Postgres shadow', () => {
  it('builds set-based statements: scoped memory deletes first, knowledge ids in batches of 5,000', () => {
    const del = Array.from({ length: 12001 }, (_, i) => `kd-${i}`);
    const clr = Array.from({ length: 5001 }, (_, i) => `kc-${i}`);
    const stmts = purgeCli.buildPgPurgeStatements({ deleteIds: del, clearIds: clr });
    assert.match(stmts[0].text, /DELETE FROM memda\.embedding_vectors WHERE rowid IN/);
    assert.match(stmts[1].text, /DELETE FROM memda\.embedding_map WHERE entity_type = 'memory'/);
    assert.match(stmts[2].text, /DELETE FROM memda\.memory_index/);
    assert.match(stmts[3].text, /DELETE FROM memda\.memories WHERE source IN \('ctm','claude-desktop'\)/);
    const kDeletes = stmts.filter((s) => /^DELETE FROM memda\.knowledge /.test(s.text));
    assert.equal(kDeletes.length, 3);
    assert.deepEqual(kDeletes.map((s) => s.values[0].length), [5000, 5000, 2001]);
    assert.ok(kDeletes.every((s) => /= ANY\(\$1::text\[\]\)/.test(s.text)));
    // Each knowledge DELETE batch is preceded by its own
    // superseded_by-nulling UPDATE on the same id batch -- the pg shadow of the
    // SQLite path's "null the successor pointer before the delete".
    const nulls = stmts.filter((s) => /^UPDATE memda\.knowledge SET superseded_by = NULL/.test(s.text));
    assert.deepEqual(nulls.map((s) => s.values[0].length), [5000, 5000, 2001]);
    assert.ok(nulls.every((s, i) => stmts.indexOf(s) < stmts.indexOf(kDeletes[i])),
      'each nulling UPDATE precedes its knowledge DELETE');
    const kUpdates = stmts.filter((s) => /^UPDATE memda\.knowledge /.test(s.text) && !s.text.includes('superseded_by'));
    assert.deepEqual(kUpdates.map((s) => s.values[0].length), [5000, 1]);
    // The embedding_map DELETEs name no alias -- `e` exists only inside the
    // embedding_vectors subquery, so `e.entity_id` here is invalid SQL that
    // Postgres would reject at prepare time.
    const mapDeletes = stmts.filter((s) => /^DELETE FROM memda\.embedding_map /.test(s.text));
    assert.ok(mapDeletes.length > 0, 'expected embedding_map DELETE statements');
    for (const s of mapDeletes) {
      assert.ok(!s.text.includes('e.entity_id'), `embedding_map DELETE must not use the subquery-only e alias: ${s.text}`);
      assert.ok(s.text.includes(' entity_id = ANY(') || s.text.includes(' entity_id IN ('),
        `embedding_map DELETE must filter on its own entity_id column: ${s.text}`);
    }
    for (const s of stmts) assert.ok(!/\bLOOP\b/i.test(s.text), 'set-based SQL only');
  });

  it('refuses (exit 2) in a shadow mode without --pg-url/--skip-pg, and proceeds with --skip-pg', () => {
    const fx = freshCopy(templates.int8, 'pg');
    const shaBefore = sha256(fx.dbPath);
    const refused = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json'], { env: { MEMDA_DB_BACKEND: 'shadow-pg' } });
    assert.equal(refused.status, 2);
    assert.match(refused.json.error, /--pg-url/);
    assert.equal(sha256(fx.dbPath), shaBefore);
    const skipped = cli(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json', '--skip-pg'], { env: { MEMDA_DB_BACKEND: 'shadow-pg' } });
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.equal(skipped.json.result, 'purged');
  });

  it('runs the statements in one transaction before the swap, and a PG failure aborts with the original untouched', async () => {
    const fx = freshCopy(templates.int8, 'pgtx');
    const shaBefore = sha256(fx.dbPath);
    const calls = [];
    const factory = (failAt) => () => ({
      connect: async () => {},
      end: async () => { calls.push('END'); },
      query: async (text) => {
        calls.push(text.split(/\s+/).slice(0, 2).join(' '));
        if (failAt && calls.filter((c) => c.startsWith('DELETE')).length === failAt) throw new Error('boom');
      },
    });
    const failed = await purgeCli.run(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json', '--pg-url', 'postgres://x/y'], { log: () => {}, pgClientFactory: factory(2) });
    assert.equal(failed.code, 5);
    assert.ok(calls.includes('ROLLBACK') && !calls.includes('COMMIT'));
    assert.equal(sha256(fx.dbPath), shaBefore, 'original untouched');
    assert.deepEqual(listAll(fx.dir).filter((f) => /scratch|\.final/.test(f)), []);

    calls.length = 0;
    const done = await purgeCli.run(['--db', fx.dbPath, '--backup-dir', fx.backupDir, '--json', '--pg-url', 'postgres://x/y'], { log: () => {}, pgClientFactory: factory(0) });
    assert.equal(done.code, 0, JSON.stringify(done.out));
    assert.equal(calls[0], 'BEGIN');
    assert.equal(calls.filter((c) => c === 'COMMIT').length, 1);
    assert.ok(calls.indexOf('COMMIT') > calls.findIndex((c) => c === 'DELETE FROM'));
    assert.notEqual(sha256(fx.dbPath), shaBefore, 'swapped after the PG commit');
  });
});

describe('parseVecDdl', () => {
  it('reads the element type and dimensions of a vec0 column', () => {
    assert.deepEqual(purgeCli.parseVecDdl('CREATE VIRTUAL TABLE "e" USING vec0(embedding int8[768])'), { type: 'int8', dims: 768, bytes: 768 });
    assert.deepEqual(purgeCli.parseVecDdl('CREATE VIRTUAL TABLE e using vec0(embedding float[1024])'), { type: 'float', dims: 1024, bytes: 4096 });
    assert.equal(purgeCli.parseVecDdl('CREATE VIRTUAL TABLE e USING vec0(embedding bit[64])'), null);
  });
});
