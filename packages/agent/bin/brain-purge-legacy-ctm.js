#!/usr/bin/env node
'use strict';

// Offline brain purge rules.
//
// Removes memories matched by a list of rules (MEMORY_RULES below) and everything derived only from
// them. The matched rowids are collected in ONE temp table, m_delete(rowid, rule); a row matched by
// several rules keeps the first. Every "is this memory removed" decision reads that table.
//   legacy_ctm         source IN ('ctm','claude-desktop') -- the coding-session adapter's rows
//   skill_observed     source LIKE 'skill:%' AND memory_type IN ('observed','observation') -- old skill
//                      LLM output stored line by line; nothing writes this type any more
//   exchange_duplicate memory_type = 'exchange' rows with an EARLIER row (lower rowid) of the same
//                      source, source_channel (NULLs group together) and content; the survivor is the lowest-rowid
//                      row keyed `exchange-<24 hex>` if any, else the lowest rowid
// KNOWLEDGE rules (knowledge graph) run on the same scratch copy; matched rowids go to one temp table kn_plan(rowid, action, rule, ...) with
// action delete | merge | keep, one row per rowid; remap_category / repair are columns so a row can be merged AND remapped/repaired (the evidence classification below keeps its own k_delete/k_clear by id and runs first):
//   knowledge_heuristic        extraction_method = 'heuristic' (the deleted regex extractor), any status -> DELETE
//   knowledge_exact_duplicate  active rows with the same lower(trim()) subject/predicate/object: every row but the
//                              lowest rowid -> DELETE; the survivor gets times_confirmed = group size and the union
//                              (<= 20, rowid order) of the group's source_memory_ids
//   knowledge_off_category     active rows whose category is outside VALID_CATEGORIES -> REMAPPED, never deleted
//   knowledge_dangling_successor  any row whose superseded_by names no existing row -> REPAIRED (pointer set NULL), never deleted
// Vectors of deleted knowledge go with them (the vec rebuild keeps only rows whose entity still exists); knowledge_fts
// stays in sync through its triggers and its integrity-check is part of verify.
// NEVER on the boot ladder, NEVER mutates the original:
// copy -> rebuild in scratch -> verify -> VACUUM INTO a final file -> swap. A crash before the
// swap leaves the original byte-identical; re-running starts over.
//
// Uses raw better-sqlite3 handles on the scratch/final files (never brain.initDb()).
//
// Exit codes: 0 purged/noop/dry-run · 2 usage/unreadable/schema too old · 3 database is live
// · 4 not enough free space · 5 verification failed (original untouched) · 6 cloud-storage path.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const { strFlag } = require('../lib/env-flags');
const { defaultBrainDbPath } = require('../lib/brain-owner-env');
const { classifySqlitePathRisk } = require('@memda/shared/sqlite-storage-policy');
const { VALID_CATEGORIES, normalizeKnowledgeCategory } = require('../brain/knowledge-categories');

const SCOPE = "('ctm','claude-desktop')";
const TOOL_VERSION = 4;
// New-format exchange keys (`exchange-<24 hex>`, no `-<n>` suffix) win the survivor choice: a legacy-keyed
// survivor would be re-inserted next to its new-format twin by the next poll, forever.
const NEW_EXCHANGE_KEY_GLOB = `exchange-${'[0-9a-f]'.repeat(24)}`;
const MEMORY_RULES = [
  { rule: 'legacy_ctm', select: `SELECT rowid FROM memories WHERE source IN ${SCOPE}` },
  {
    rule: 'skill_observed',
    select: "SELECT rowid FROM memories WHERE source LIKE 'skill:%' AND memory_type IN ('observed','observation')",
  },
  {
    rule: 'exchange_duplicate',
    select: `SELECT rowid FROM (
               SELECT rowid, ROW_NUMBER() OVER (PARTITION BY source, source_channel, content ORDER BY CASE WHEN source_id GLOB '${NEW_EXCHANGE_KEY_GLOB}' THEN 0 ELSE 1 END, rowid) AS rn
                 FROM memories WHERE memory_type = 'exchange') WHERE rn > 1`,
  },
];
const RULE_NAMES = MEMORY_RULES.map((r) => r.rule);
const KNOWLEDGE_RULE_NAMES = ['knowledge_heuristic', 'knowledge_exact_duplicate', 'knowledge_off_category', 'knowledge_dangling_successor'];
const KN_DELETE_RULES = KNOWLEDGE_RULE_NAMES.slice(0, 2);
const KN_KEY = 'lower(trim(subject)), lower(trim(predicate)), lower(trim(object))';
const KN_SOURCES_CAP = 20;
const KN_DELETED = "SELECT rowid FROM kn_plan WHERE action = 'delete'";
const NOT_DELETED = 'rowid NOT IN (SELECT rowid FROM m_delete)';
const MIN_FREE_PAD = 64 * 1024 * 1024;
const LIVE_WAL_WINDOW_MS = 60 * 1000;
const PG_BATCH = 5000;
const PG_SCHEMA = 'memda';
const SIDECARS = ['-wal', '-shm', '-journal'];
// Tables the purge itself edits (everything else must keep its exact baseline row count).
const PURGE_TOUCHED_TABLES = new Set([
  'memories', 'memory_index', 'knowledge', 'embedding_map', 'kv_store', 'loop_checkpoints', 'skills', 'vec_stage',
]);
const FTS_NAMES = ['memories_fts', 'memories_recall_hints_fts'];
const INTEGRITY_FTS_NAMES = ['memories_fts', 'memories_recall_hints_fts', 'conversation_projection_fts_v2', 'knowledge_fts'];
const REQUIRED_COLUMNS = {
  memories: ['id', 'source', 'content', 'memory_type', 'source_channel', 'source_id'],
  knowledge: ['id', 'status', 'source_memory_ids', 'metadata_json', 'extraction_method', 'category', 'subject', 'predicate', 'object', 'times_confirmed'],
  embedding_map: ['rowid', 'entity_id', 'entity_type', 'model'],
  memory_index: ['memory_id'],
  kv_store: ['key', 'value'],
};

class Exit extends Error {
  constructor(code, message, extra) {
    super(message);
    this.exitCode = code;
    this.extra = extra || null;
  }
}

// ---------------------------------------------------------------- argument parsing

function parseArgs(argv) {
  const opts = {
    db: '', backupDir: '', dryRun: false, json: false, keepSuperseded: false,
    pgUrl: '', skipPg: false, forceLive: false,
  };
  const valueFlags = { '--db': 'db', '--backup-dir': 'backupDir', '--pg-url': 'pgUrl' };
  const boolFlags = {
    '--dry-run': 'dryRun', '--json': 'json', '--keep-superseded-knowledge': 'keepSuperseded',
    '--skip-pg': 'skipPg', '--force-live': 'forceLive',
  };
  for (let i = 0; i < argv.length; i += 1) {
    let arg = String(argv[i]);
    let inline = null;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) { inline = arg.slice(eq + 1); arg = arg.slice(0, eq); }
    if (Object.hasOwn(valueFlags, arg)) {
      const value = inline != null ? inline : argv[++i];
      if (value == null || value === '') throw new Exit(2, `usage: ${arg} needs a value`);
      opts[valueFlags[arg]] = String(value);
    } else if (Object.hasOwn(boolFlags, arg) && inline == null) {
      opts[boolFlags[arg]] = true;
    } else {
      throw new Exit(2, `usage: unknown argument ${argv[i]}`);
    }
  }
  if (opts.pgUrl && opts.skipPg) throw new Exit(2, 'usage: --pg-url and --skip-pg are mutually exclusive');
  return opts;
}

// ---------------------------------------------------------------- small helpers

const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;
const qs = (value) => `'${String(value).replace(/'/g, "''")}'`;

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH'; // EPERM => the pid exists
  }
}

function utcStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function safeUnlink(file) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err; // RETHROW: only "already gone" is fine
  }
}

function removeWithSidecars(file) {
  safeUnlink(file);
  for (const s of SIDECARS) safeUnlink(file + s);
}

function snapSidecars(file) {
  return SIDECARS.filter((s) => fs.existsSync(file + s));
}

// Remove -wal/-shm files a handle of ours created on a database nobody else has open.
function dropNewSidecars(file, before) {
  const walFile = `${file}-wal`;
  const walRemaining = fs.existsSync(walFile) && fs.statSync(walFile).size > 0;
  if (walRemaining) return;
  for (const s of SIDECARS) {
    if (!before.includes(s)) safeUnlink(file + s);
  }
}

function openDb(file, options) {
  const Database = require('better-sqlite3');
  const db = new Database(file, options);
  let vecError = null;
  try {
    require('sqlite-vec').load(db);
  } catch (err) {
    vecError = err; // HANDLE: reported by the caller only when a vec0 table needs it
  }
  db.vecError = vecError;
  return db;
}

function fsyncPath(file) {
  const fd = fs.openSync(file, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function existingAncestor(p) {
  let cur = path.resolve(p);
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return cur;
}

function freeBytes(p, deps) {
  const s = (deps.statfs || fs.statfsSync)(p);
  return Number(s.bavail) * Number(s.bsize);
}

function makeKillHook() {
  // Test-only crash injection. A raw process.env read: the name is not a MEMDA_/CTM_ flag and
  // env-flags.js is not used for it; it is honoured only when NODE_ENV === 'test'.
  const at = process.env.NODE_ENV === 'test' ? Number(process.env.PURGE_TEST_KILL_AT) : Number.NaN;
  return (step) => { if (step === at) process.kill(process.pid, 'SIGKILL'); };
}

// ---------------------------------------------------------------- preconditions

function probeHealthz(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false)); // expected: nothing listening is the not-live answer
  });
}

function isConfiguredBrain(dbPath) {
  try {
    const configured = defaultBrainDbPath(process.env);
    const real = (p) => path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
    return real(configured) === real(dbPath);
  } catch {
    return false; // expected: an unresolvable configured path cannot be this db
  }
}

// Returns '' when the db is not live, otherwise the reason. The write-lock owner check is the one
// check --force-live does not skip. The protocol-2 record persists after release, so a live
// pid here means "the last write-lock holder is still alive", not "a write is in flight".
async function liveReason(dbPath, { forceLive, deps }) {
  try {
    const info = JSON.parse(fs.readFileSync(`${dbPath}.write-lock`, 'utf8'));
    if (info && info.pid !== process.pid && pidAlive(info.pid)) return `last write-lock holder pid ${info.pid} is alive`;
  } catch {
    /* expected: no lock file, or an unparseable stale one, is "no alive owner" */
  }
  if (forceLive) return '';
  const wal = `${dbPath}-wal`;
  try {
    const st = fs.statSync(wal);
    if (st.size > 0 && Date.now() - st.mtimeMs < LIVE_WAL_WINDOW_MS) return 'a non-empty -wal was written in the last 60 s';
  } catch {
    /* expected: no -wal file */
  }
  const before = snapSidecars(dbPath);
  let probe = null;
  try {
    probe = new (require('better-sqlite3'))(dbPath, { fileMustExist: true, timeout: 0 });
    probe.exec('BEGIN IMMEDIATE');
    probe.exec('ROLLBACK');
  } catch (err) {
    if (err && /^SQLITE_(BUSY|LOCKED)/.test(String(err.code))) return 'another process holds the write lock';
    throw new Exit(2, `cannot open ${dbPath}: ${err.message}`);
  } finally {
    if (probe) probe.close();
    dropNewSidecars(dbPath, before);
  }
  if (!deps.skipHealthz && isConfiguredBrain(dbPath)) {
    const port = Number(strFlag('MEMDA_PORT', '')) || 3457;
    if (await probeHealthz(port)) return `daemon answered on 127.0.0.1:${port}/healthz`;
  }
  return '';
}

function checkCapabilities(db) {
  const missing = [];
  for (const [table, cols] of Object.entries(REQUIRED_COLUMNS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${qi(table)})`).all().map((c) => c.name));
    if (table === 'embedding_map') have.add('rowid');
    for (const c of cols) if (!have.has(c)) missing.push(`${table}.${c}`);
  }
  if (missing.length) {
    throw new Exit(2, `schema too old (missing ${missing.join(', ')}): start the app once so it migrates, then re-run`);
  }
}

// ---------------------------------------------------------------- vec0

function parseVecDdl(sql) {
  const m = /\bembedding\s+(int8|float)\s*\[\s*(\d+)\s*\]/i.exec(String(sql || ''));
  if (!m) return null;
  const type = m[1].toLowerCase();
  const dims = Number(m[2]);
  return { type, dims, bytes: dims * (type === 'int8' ? 1 : 4) };
}

function listVecTables(db) {
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND sql IS NOT NULL").all();
  const out = [];
  for (const row of rows) {
    if (!/^\s*CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*?\bUSING\s+vec0\s*\(/i.test(row.sql)) continue;
    const parsed = parseVecDdl(row.sql);
    if (!parsed) throw new Exit(2, `unsupported vec0 layout for ${row.name}: ${row.sql}`);
    const models = db.prepare(
      `SELECT DISTINCT model FROM embedding_map WHERE rowid IN (SELECT rowid FROM ${qi(`${row.name}_rowids`)})`,
    ).all().map((r) => r.model);
    out.push({
      name: row.name, sql: row.sql, key: row.name.replace(/^embedding_vec_/, ''), models, ...parsed,
    });
  }
  return out;
}

function modelList(models) {
  return models.map(qs).join(',');
}

// keep-predicate for embedding_map rows (alias e). post=true after memories/knowledge were rebuilt;
// post=false evaluates the same decision against the pre-purge state (dry-run).
function keepPredicate(post) {
  const mem = post
    ? 'EXISTS (SELECT 1 FROM memories m WHERE m.id = e.entity_id)'
    : `EXISTS (SELECT 1 FROM memories m WHERE m.id = e.entity_id AND m.${NOT_DELETED})`;
  const kn = post
    ? 'EXISTS (SELECT 1 FROM knowledge k WHERE k.id = e.entity_id)'
    : 'EXISTS (SELECT 1 FROM knowledge k WHERE k.id = e.entity_id AND k.id NOT IN (SELECT id FROM k_delete) AND k.rowid NOT IN (' + KN_DELETED + '))';
  return `(e.entity_type NOT IN ('memory','knowledge') OR ${mem} OR ${kn})`;
}

// ---------------------------------------------------------------- removal set (step 2)

// Builds temp.m_delete on the given connection. Called on BOTH the read-only analysis connection
// (plan / dry-run) and the scratch copy that is rebuilt, so each reads rowids of its own file.
function buildMemoryDelete(db) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS m_delete (rowid INTEGER PRIMARY KEY, rule TEXT NOT NULL)');
  db.exec('DELETE FROM m_delete');
  for (const { rule, select } of MEMORY_RULES) {
    db.exec(`INSERT OR IGNORE INTO m_delete(rowid, rule) SELECT rowid, ${qs(rule)} FROM (${select})`);
  }
}

// ---------------------------------------------------------------- knowledge classification (step 3)

function classifyKnowledge(db, keepSuperseded) {
  db.exec('DROP TABLE IF EXISTS temp.k_class; DROP TABLE IF EXISTS temp.k_delete; DROP TABLE IF EXISTS temp.k_clear;');
  db.exec(`
    CREATE TEMP TABLE k_class AS
    SELECT k.id AS id, k.status AS status,
           SUM(m.id IS NOT NULL)                                                   AS resolved,
           SUM(m.id IS NOT NULL AND m.${NOT_DELETED})                             AS other_n,
           SUM(m.source IN ${SCOPE})                                               AS ctm_n,
           SUM(m.source IN ${SCOPE} AND m.content LIKE '[Tool: %')                 AS stub_n
      FROM knowledge k
      JOIN json_each(CASE WHEN json_valid(k.source_memory_ids) AND k.source_memory_ids LIKE '[%'
                          THEN k.source_memory_ids ELSE '[]' END) j
      LEFT JOIN memories m ON m.id = j.value
     GROUP BY k.id;
    CREATE INDEX temp.k_class_id ON k_class(id);
  `);
  // Buckets: A resolved=0 · C all stubs · D superseded (stubs+prose) · E superseded (prose only; kept under flag).
  // Any other knowledge whose resolved evidence is all removed (prose, or removed by a non-CTM rule) is cleared.
  const supersededClause = keepSuperseded
    ? "(other_n = 0 AND COALESCE(status,'active') <> 'active' AND stub_n > 0)"
    : "(other_n = 0 AND COALESCE(status,'active') <> 'active')";
  db.exec(`
    CREATE TEMP TABLE k_delete (id TEXT PRIMARY KEY);
    INSERT INTO k_delete SELECT id FROM k_class
     WHERE resolved = 0 OR (other_n = 0 AND ctm_n > 0 AND stub_n = ctm_n) OR ${supersededClause};
    CREATE TEMP TABLE k_clear (id TEXT PRIMARY KEY);
    INSERT INTO k_clear SELECT id FROM k_class
     WHERE resolved > 0 AND other_n = 0 AND id NOT IN (SELECT id FROM k_delete);
  `);
}

// Builds temp.kn_plan from the knowledge rules, in rule order (a row already planned for deletion
// or in the evidence k_delete is excluded from the later rules). Needs classifyKnowledge() to have run on this
// connection; reads only, so it is safe on the read-only analysis connection and on the scratch copy.
function buildKnowledgeRules(db) {
  db.exec(`DROP TABLE IF EXISTS temp.kn_plan;
    CREATE TEMP TABLE kn_plan (rowid INTEGER PRIMARY KEY, action TEXT NOT NULL, rule TEXT NOT NULL,
                               times_confirmed INTEGER, source_memory_ids TEXT,
                               remap_category TEXT, repair INTEGER NOT NULL DEFAULT 0)`);
  const free = `id NOT IN (SELECT id FROM k_delete) AND rowid NOT IN (${KN_DELETED})`;
  db.exec(`INSERT INTO kn_plan(rowid, action, rule) SELECT rowid, 'delete', 'knowledge_heuristic' FROM knowledge WHERE extraction_method = 'heuristic' AND ${free}`);
  const groups = db.prepare(`
    SELECT rid, ids, n, a, b, c FROM (
      SELECT rowid AS rid, source_memory_ids AS ids, COUNT(*) OVER w AS n, ${KN_KEY.split(', ').map((x, i) => `${x} AS ${'abc'[i]}`).join(', ')}
        FROM knowledge WHERE status = 'active' AND ${free}
      WINDOW w AS (PARTITION BY ${KN_KEY})) WHERE n > 1 ORDER BY a, b, c, rid`);
  const insDelete = db.prepare("INSERT INTO kn_plan(rowid, action, rule) VALUES (?, 'delete', 'knowledge_exact_duplicate')");
  const insMerge = db.prepare("INSERT INTO kn_plan(rowid, action, rule, times_confirmed, source_memory_ids) VALUES (?, 'merge', 'knowledge_exact_duplicate', ?, ?)");
  const flush = (g) => { if (g) insMerge.run(g.rid, g.n, JSON.stringify(g.ids)); };
  // A survivor must not inherit evidence this same purge removes (it would cite only missing memories afterwards).
  const removed = db.prepare('SELECT 1 FROM memories WHERE id = ? AND rowid IN (SELECT rowid FROM m_delete)');
  db.exec('BEGIN');
  try {
    let g = null;
    for (const r of groups.all()) {
      if (!g || g.a !== r.a || g.b !== r.b || g.c !== r.c) {
        flush(g);
        g = { rid: r.rid, n: r.n, a: r.a, b: r.b, c: r.c, ids: [] };
      } else {
        insDelete.run(r.rid);
      }
      let parsed = [];
      try { parsed = JSON.parse(r.ids); } catch { /* expected: unparseable source_memory_ids contributes no evidence to the merged union */ }
      for (const id of Array.isArray(parsed) ? parsed : []) if (g.ids.length < KN_SOURCES_CAP && !g.ids.includes(id) && !removed.get(id)) g.ids.push(id);
    }
    flush(g);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  const off = db.prepare(`SELECT rowid AS rid, category FROM knowledge
                           WHERE status = 'active' AND COALESCE(category, '') NOT IN (${VALID_CATEGORIES.map(qs).join(',')}) AND ${free}`).all();
  // Last: pointers that already named no row before this run (a pointer at a row this plan deletes is cleared by the purge UPDATE).
  db.exec(`INSERT INTO kn_plan(rowid, action, rule, repair) SELECT rowid, 'keep', 'knowledge_dangling_successor', 1 FROM knowledge
            WHERE superseded_by IS NOT NULL AND superseded_by NOT IN (SELECT id FROM knowledge) AND ${free}
            ON CONFLICT(rowid) DO UPDATE SET repair = 1`);
  const insRemap = db.prepare(`INSERT INTO kn_plan(rowid, action, rule, remap_category) VALUES (?, 'keep', 'knowledge_off_category', ?)
                               ON CONFLICT(rowid) DO UPDATE SET remap_category = excluded.remap_category`);
  db.exec('BEGIN');
  try {
    for (const r of off) insRemap.run(r.rid, normalizeKnowledgeCategory(r.category));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const scalar = (db, sql, ...args) => Object.values(db.prepare(sql).get(...args))[0];

// ---------------------------------------------------------------- plan (counts, also the dry-run report)

function buildPlan(db, vecs) {
  const memTotal = scalar(db, 'SELECT COUNT(*) FROM memories');
  const byRule = Object.fromEntries(RULE_NAMES.map((r) => [r, 0]));
  for (const row of db.prepare('SELECT rule, COUNT(*) AS n FROM m_delete GROUP BY rule').all()) byRule[row.rule] = row.n;
  const memRemoved = RULE_NAMES.reduce((sum, r) => sum + byRule[r], 0);
  const miRemoved = scalar(db, `
    SELECT COUNT(*) FROM memory_index mi
     WHERE NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = mi.memory_id AND m.${NOT_DELETED})`);
  const kTotal = scalar(db, 'SELECT COUNT(*) FROM knowledge');
  const kEvidenceDelete = scalar(db, 'SELECT COUNT(*) FROM k_delete');
  const kByRule = Object.fromEntries(KN_DELETE_RULES.map((r) => [r, 0]));
  for (const row of db.prepare("SELECT rule, COUNT(*) AS n FROM kn_plan WHERE action = 'delete' GROUP BY rule").all()) kByRule[row.rule] = row.n;
  const kRuleDelete = KN_DELETE_RULES.reduce((sum, r) => sum + kByRule[r], 0);
  const kRepair = scalar(db, "SELECT COUNT(*) FROM kn_plan WHERE repair = 1");
  const kRemap = scalar(db, "SELECT COUNT(*) FROM kn_plan WHERE remap_category IS NOT NULL");
  const kDelete = kEvidenceDelete + kRuleDelete;
  const kClear = scalar(db, 'SELECT COUNT(*) FROM k_clear');
  const mapTotal = scalar(db, 'SELECT COUNT(*) FROM embedding_map');
  const mapRemoved = scalar(db, `SELECT COUNT(*) FROM embedding_map e WHERE NOT ${keepPredicate(false)}`);
  const vecRemoved = {};
  const vecKept = {};
  for (const v of vecs) {
    const total = scalar(db, `SELECT COUNT(*) FROM ${qi(`${v.name}_rowids`)}`);
    const kept = scalar(db, `
      SELECT COUNT(*) FROM embedding_map e
       WHERE e.model IN (${modelList(v.models)}) AND ${keepPredicate(false)}`);
    vecKept[v.key] = kept;
    vecRemoved[v.key] = total - kept;
  }
  return {
    memRemoved,
    kDelete,
    kRemap,
    kRepair,
    kClear,
    remapped: { knowledge_off_category: kRemap },
    repaired: { knowledge_dangling_successor: kRepair },
    removed: {
      memories: memRemoved, memories_by_rule: byRule, memory_index: miRemoved, knowledge: kDelete, knowledge_by_rule: kByRule, embedding_map: mapRemoved, vectors: vecRemoved,
    },
    kept: {
      memories: memTotal - memRemoved, knowledge: kTotal - kDelete, knowledge_evidence_cleared: kClear, vectors: vecKept,
    },
    mapTotal,
  };
}

// ---------------------------------------------------------------- table baselines

function countableTables(db) {
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table'").all();
  const virtual = rows.filter((r) => /^\s*CREATE\s+VIRTUAL/i.test(r.sql || '')).map((r) => r.name);
  return rows
    .map((r) => r.name)
    .filter((n) => !n.startsWith('sqlite_') && !PURGE_TOUCHED_TABLES.has(n)
      && !virtual.includes(n) && !virtual.some((v) => n.startsWith(`${v}_`)));
}

function tableCounts(db) {
  const out = {};
  for (const name of countableTables(db)) out[name] = scalar(db, `SELECT COUNT(*) FROM ${qi(name)}`);
  return out;
}

const tableExists = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

// ---------------------------------------------------------------- the rebuild steps

function rebuildMemories(db, killAt) {
  const tableSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memories'").get().sql;
  const aux = db.prepare(`SELECT type, sql FROM sqlite_master
                           WHERE tbl_name='memories' AND type IN ('index','trigger') AND sql IS NOT NULL
                           ORDER BY CASE type WHEN 'index' THEN 0 ELSE 1 END, rowid`).all();
  const cols = db.prepare('PRAGMA table_info(memories)').all().map((c) => qi(c.name)).join(', ');
  const newSql = tableSql.replace(/^(\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?:"memories"|memories\b)/i, '$1memories_new');
  if (newSql === tableSql) throw new Error('could not derive memories_new DDL from sqlite_master');
  db.pragma('legacy_alter_table=ON'); // rename must not rewrite/validate unrelated schema objects
  db.exec('BEGIN');
  try {
    db.exec(newSql);
    db.exec(`INSERT INTO memories_new(rowid, ${cols}) SELECT rowid, ${cols} FROM memories WHERE ${NOT_DELETED}`);
    killAt(3);
    db.exec('DROP TABLE memories');
    db.exec('ALTER TABLE memories_new RENAME TO memories');
    for (const a of aux) db.exec(a.sql);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.pragma('legacy_alter_table=OFF');
  }
}

function rebuildFts(db) {
  const status = {};
  for (const name of FTS_NAMES) {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name);
    if (!row) continue;
    if (/\bcontent\s*=\s*'\s*\w/i.test(row.sql)) {
      db.exec(`INSERT INTO ${qi(name)}(${qi(name)}) VALUES('rebuild')`);
      status[name] = 'rebuilt';
    } else {
      db.exec(`DELETE FROM ${qi(name)} WHERE rowid NOT IN (SELECT rowid FROM memories)`);
      status[name] = 'rebuilt';
    }
  }
  return status;
}

// Rebuild one vec0 table from byte-exact staged vectors (never ALTER TABLE .. RENAME on vec0).
function rebuildVec(db, v, killAt) {
  const conv = v.type === 'int8' ? 'vec_int8' : 'vec_f32';
  db.exec('DROP TABLE IF EXISTS temp.keepmap; DROP TABLE IF EXISTS main.vec_stage;');
  db.exec('CREATE TEMP TABLE keepmap (rid INTEGER PRIMARY KEY)');
  db.exec(`INSERT INTO keepmap SELECT e.rowid FROM embedding_map e
            WHERE e.model IN (${modelList(v.models)}) AND ${keepPredicate(true)}`);
  const keepCount = scalar(db, 'SELECT COUNT(*) FROM keepmap');
  db.exec('CREATE TABLE vec_stage (rid INTEGER PRIMARY KEY, embedding BLOB NOT NULL)');
  db.prepare(`
    INSERT INTO vec_stage
    SELECT r.rowid, substr(c.vectors, r.chunk_offset * ? + 1, ?)
      FROM ${qi(`${v.name}_rowids`)} r
      JOIN ${qi(`${v.name}_vector_chunks00`)} c ON c.rowid = r.chunk_id
      JOIN keepmap k ON k.rid = r.rowid`).run(v.bytes, v.bytes);
  const staged = scalar(db, 'SELECT COUNT(*) FROM vec_stage');
  const badLen = scalar(db, 'SELECT COUNT(*) FROM vec_stage WHERE length(embedding) <> ?', v.bytes);
  if (staged !== keepCount || badLen !== 0) {
    throw new Exit(5, `vector staging mismatch for ${v.name}: staged ${staged} of ${keepCount} kept map rows, ${badLen} wrong-length`);
  }
  const probe = db.prepare('SELECT rid, embedding FROM vec_stage ORDER BY rid LIMIT 1').get() || null;
  db.exec('BEGIN');
  try {
    db.exec(`DROP TABLE ${qi(v.name)}`);
    db.exec(v.sql);
    killAt(7);
    db.exec(`INSERT INTO ${qi(v.name)}(rowid, embedding) SELECT rid, ${conv}(embedding) FROM vec_stage`);
    db.exec('DROP TABLE vec_stage');
    db.exec(`DELETE FROM embedding_map WHERE model IN (${modelList(v.models)}) AND rowid NOT IN (SELECT rid FROM keepmap)`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  db.exec('DROP TABLE temp.keepmap');
  return { keepCount, probe };
}

function sweepUnhandledMap(db, handledModels) {
  db.exec(`DELETE FROM embedding_map WHERE rowid IN (
             SELECT e.rowid FROM embedding_map e
              WHERE e.model NOT IN (${modelList(handledModels)}) AND NOT ${keepPredicate(true)})`);
}

function housekeeping(db) {
  if (tableExists(db, 'loop_checkpoints')) db.exec("DELETE FROM loop_checkpoints WHERE loop_name = 'ingest:ctm'");
  db.exec("DELETE FROM kv_store WHERE key = 'coding_idle_ingest:v1'");
  if (tableExists(db, 'skills')) db.exec("DELETE FROM skills WHERE name = 'scan-ctm-sessions'");
  const marker = JSON.stringify({ state: 'done', at: new Date().toISOString(), tool_version: TOOL_VERSION, rules: [...RULE_NAMES, ...KNOWLEDGE_RULE_NAMES] });
  db.prepare("INSERT OR REPLACE INTO kv_store(key, value) VALUES ('legacy_ctm_purge:v1', ?)").run(marker);
}

// ---------------------------------------------------------------- verification

function ftsIntegrity(db) {
  const failures = [];
  for (const name of INTEGRITY_FTS_NAMES) {
    if (!tableExists(db, name)) continue;
    try {
      db.exec(`INSERT INTO ${qi(name)}(${qi(name)}, rank) VALUES('integrity-check', 1)`);
    } catch (err) {
      failures.push(`fts integrity-check ${name}: ${err.message}`);
    }
  }
  return failures;
}

function verifyScratch(db, ctx) {
  const failures = [];
  const integrity = db.pragma('integrity_check');
  if (!(integrity.length === 1 && integrity[0].integrity_check === 'ok')) {
    failures.push(`integrity_check: ${JSON.stringify(integrity).slice(0, 300)}`); // a
  }
  failures.push(...ftsIntegrity(db)); // b
  // c: zero rows match ANY rule (the rules are re-evaluated on the rebuilt table).
  for (const { rule, select } of MEMORY_RULES) {
    const left = scalar(db, `SELECT COUNT(*) FROM (${select})`);
    if (left) failures.push(`${left} memories matching rule ${rule} remain`);
  }
  const orphanIndex = scalar(db, 'SELECT COUNT(*) FROM memory_index WHERE memory_id NOT IN (SELECT id FROM memories)');
  if (orphanIndex) failures.push(`${orphanIndex} memory_index rows reference removed memories`);
  const kLeft = scalar(db, 'SELECT COUNT(*) FROM knowledge WHERE id IN (SELECT id FROM k_delete)');
  if (kLeft) failures.push(`${kLeft} knowledge rows scheduled for deletion remain`);
  const kUncleared = scalar(db, "SELECT COUNT(*) FROM knowledge WHERE id IN (SELECT id FROM k_clear) AND source_memory_ids <> '[]'");
  if (kUncleared) failures.push(`${kUncleared} knowledge rows still cite purged evidence`);
  const deadMap = scalar(db, `SELECT COUNT(*) FROM embedding_map e WHERE NOT ${keepPredicate(true)}`);
  if (deadMap) failures.push(`${deadMap} embedding_map rows reference missing entities`);
  const kvLeft = scalar(db, "SELECT COUNT(*) FROM kv_store WHERE key = 'coding_idle_ingest:v1'");
  if (kvLeft) failures.push('kv coding_idle_ingest:v1 remains');
  if (tableExists(db, 'loop_checkpoints') && scalar(db, "SELECT COUNT(*) FROM loop_checkpoints WHERE loop_name='ingest:ctm'")) {
    failures.push('checkpoint ingest:ctm remains');
  }
  if (tableExists(db, 'skills') && scalar(db, "SELECT COUNT(*) FROM skills WHERE name='scan-ctm-sessions'")) {
    failures.push('skill scan-ctm-sessions remains');
  }
  // Every duplicate group kept its survivor with the merged counts (kn_plan still holds the pre-delete plan).
  const survivors = scalar(db, `SELECT COUNT(*) FROM kn_plan m JOIN knowledge k ON k.rowid = m.rowid
                                 WHERE m.action = 'merge' AND k.times_confirmed = m.times_confirmed
                                   AND (k.id IN (SELECT id FROM k_clear) OR k.source_memory_ids = m.source_memory_ids)`);
  const wanted = scalar(db, "SELECT COUNT(*) FROM kn_plan WHERE action = 'merge'");
  if (survivors !== wanted) failures.push(`${wanted - survivors} of ${wanted} duplicate-group survivors missing or not merged`);
  const dangling = scalar(db, 'SELECT COUNT(*) FROM knowledge WHERE superseded_by IS NOT NULL AND superseded_by NOT IN (SELECT id FROM knowledge)');
  if (dangling) failures.push(`${dangling} knowledge rows still have a superseded_by pointing at no row`);
  // Re-classifying must now find nothing to do (the purge is idempotent).
  classifyKnowledge(db, ctx.keepSuperseded);
  buildKnowledgeRules(db);
  const again = scalar(db, 'SELECT COUNT(*) FROM k_delete') + scalar(db, 'SELECT COUNT(*) FROM k_clear')
    + scalar(db, "SELECT COUNT(*) FROM kn_plan WHERE action = 'delete' OR remap_category IS NOT NULL OR repair = 1");
  if (again) failures.push(`re-classification still finds ${again} knowledge rows in scope`);
  // d: every table the purge does not own keeps its baseline count.
  const now = tableCounts(db);
  for (const [name, count] of Object.entries(ctx.baseline)) {
    if (now[name] !== count) failures.push(`table ${name}: ${count} -> ${now[name]}`);
  }
  if (scalar(db, 'SELECT COUNT(*) FROM memories') !== ctx.expect.memoriesKept) failures.push('memories kept count mismatch');
  // e: map/vec parity per vec table.
  for (const v of ctx.vecs) {
    const mapN = scalar(db, `SELECT COUNT(*) FROM embedding_map WHERE model IN (${modelList(v.models)})`);
    const vecN = scalar(db, `SELECT COUNT(*) FROM ${qi(`${v.name}_rowids`)}`);
    const kept = ctx.keepCounts[v.key];
    if (!(mapN === vecN && vecN === kept)) failures.push(`vector parity ${v.name}: map=${mapN} vec=${vecN} keepmap=${kept}`);
    // f: a KNN probe returns the probe's own rowid first.
    const probe = ctx.probes[v.key];
    if (probe) {
      const conv = v.type === 'int8' ? 'vec_int8' : 'vec_f32';
      const hit = db.prepare(`SELECT rowid FROM ${qi(v.name)} WHERE embedding MATCH ${conv}(?) AND k = 1`).get(probe.embedding);
      if (!hit || Number(hit.rowid) !== Number(probe.rid)) failures.push(`KNN probe for ${v.name} did not return rowid ${probe.rid}`);
    }
  }
  return failures;
}

// ---------------------------------------------------------------- postgres shadow

function buildPgPurgeStatements({ deleteIds = [], clearIds = [], memoryIds = [], schema = PG_SCHEMA, batch = PG_BATCH } = {}) {
  const s = schema;
  const scopedIds = `SELECT id FROM ${s}.memories WHERE source IN ('ctm','claude-desktop')`;
  const stmts = [
    { text: `DELETE FROM ${s}.embedding_vectors WHERE rowid IN (SELECT e.rowid FROM ${s}.embedding_map e WHERE e.entity_type = 'memory' AND e.entity_id IN (${scopedIds}))`, values: [] },
    { text: `DELETE FROM ${s}.embedding_map WHERE entity_type = 'memory' AND entity_id IN (${scopedIds})`, values: [] },
    { text: `DELETE FROM ${s}.memory_index WHERE memory_id IN (${scopedIds})`, values: [] },
    { text: `DELETE FROM ${s}.memories WHERE source IN ('ctm','claude-desktop')`, values: [] },
  ];
  for (let i = 0; i < memoryIds.length; i += batch) { // rows removed by the non-legacy rules
    const ids = memoryIds.slice(i, i + batch);
    stmts.push(
      { text: `DELETE FROM ${s}.embedding_vectors WHERE rowid IN (SELECT e.rowid FROM ${s}.embedding_map e WHERE e.entity_type = 'memory' AND e.entity_id = ANY($1::text[]))`, values: [ids] },
      { text: `DELETE FROM ${s}.embedding_map WHERE entity_type = 'memory' AND entity_id = ANY($1::text[])`, values: [ids] },
      { text: `DELETE FROM ${s}.memory_index WHERE memory_id = ANY($1::text[])`, values: [ids] },
      { text: `DELETE FROM ${s}.memories WHERE id = ANY($1::text[])`, values: [ids] },
    );
  }
  for (let i = 0; i < deleteIds.length; i += batch) {
    const ids = deleteIds.slice(i, i + batch);
    stmts.push(
      { text: `DELETE FROM ${s}.embedding_vectors WHERE rowid IN (SELECT e.rowid FROM ${s}.embedding_map e WHERE e.entity_type = 'knowledge' AND e.entity_id = ANY($1::text[]))`, values: [ids] },
      { text: `DELETE FROM ${s}.embedding_map WHERE entity_type = 'knowledge' AND entity_id = ANY($1::text[])`, values: [ids] },
      // A successor pointer must not outlive the row it names: the SQLite path
      // nulls superseded_by before the delete (below), and Postgres enforces the
      // same self-referencing FK, so the shadow must null first too.
      { text: `UPDATE ${s}.knowledge SET superseded_by = NULL WHERE superseded_by = ANY($1::text[])`, values: [ids] },
      { text: `DELETE FROM ${s}.knowledge WHERE id = ANY($1::text[])`, values: [ids] },
    );
  }
  for (let i = 0; i < clearIds.length; i += batch) {
    stmts.push({ text: `UPDATE ${s}.knowledge SET source_memory_ids = '[]' WHERE id = ANY($1::text[])`, values: [clearIds.slice(i, i + batch)] });
  }
  return stmts;
}

async function runPgPurge({ pgUrl, deleteIds, clearIds, memoryIds, deps }) {
  const stmts = buildPgPurgeStatements({ deleteIds, clearIds, memoryIds });
  const factory = deps.pgClientFactory || ((url) => {
    const { Client } = require('pg');
    return new Client({ connectionString: url });
  });
  const client = factory(pgUrl);
  await client.connect();
  try {
    await client.query('BEGIN');
    for (const stmt of stmts) await client.query(stmt.text, stmt.values);
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* expected: the connection may be gone; the original error is rethrown below */
    }
    throw err;
  } finally {
    await client.end();
  }
  return stmts.length;
}

// ---------------------------------------------------------------- stale artefacts of crashed runs

function sweepStaleArtifacts(dbPath, backupDir, log) {
  const targets = [
    { dir: backupDir, re: /^\.memda-brain-ctm-purge\.(\d+)\.scratch\.db(?:-wal|-shm|-journal)?$/ },
    { dir: path.dirname(dbPath), re: new RegExp(`^${path.basename(dbPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.ctm-purge\\.(\\d+)\\.final(?:-wal|-shm|-journal)?$`) },
  ];
  for (const { dir, re } of targets) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue; // expected: the backup dir does not exist yet
    }
    for (const name of names) {
      const m = re.exec(name);
      if (m && !pidAlive(Number(m[1]))) {
        log(`removing stale artifact of a dead run: ${name}`);
        safeUnlink(path.join(dir, name));
      }
    }
  }
}

// ---------------------------------------------------------------- orchestration

async function execute(opts, deps, log) {
  const t0 = Date.now();
  const killAt = deps.killAt || makeKillHook();
  const dbPath = path.resolve(opts.db || defaultBrainDbPath(process.env));
  const backupDir = path.resolve(opts.backupDir || path.join(path.dirname(dbPath), 'backups'));

  // (1) exists, not under a cloud-storage root.
  let st;
  try {
    st = fs.statSync(dbPath);
  } catch (err) {
    throw new Exit(2, `database not readable: ${dbPath} (${err.code || err.message})`);
  }
  if (!st.isFile()) throw new Exit(2, `not a file: ${dbPath}`);
  const risk = classifySqlitePathRisk(dbPath);
  if (risk.risky) throw new Exit(6, `${dbPath} is under ${risk.providerLabel}: ${risk.message}`);

  const backend = strFlag('MEMDA_DB_BACKEND', '') || 'sqlite';
  if (backend !== 'sqlite' && !opts.pgUrl && !opts.skipPg) {
    throw new Exit(2, `MEMDA_DB_BACKEND=${backend}: pass --pg-url <dsn> to purge the Postgres shadow too, or --skip-pg to proceed knowing it diverges`);
  }

  // (2) not live.
  const reason = await liveReason(dbPath, { forceLive: opts.forceLive, deps });
  if (reason) throw new Exit(3, `database is live: ${reason}`);

  // (3) capability, (5) sqlite-vec.
  const sidecarsBefore = snapSidecars(dbPath);
  let ro;
  try {
    ro = openDb(dbPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    throw new Exit(2, `database not readable: ${err.message}`);
  }
  let vecs;
  let plan;
  let sizeBefore = st.size;
  try {
    checkCapabilities(ro);
    vecs = listVecTables(ro);
    if (vecs.length && ro.vecError) throw new Exit(2, `sqlite-vec failed to load: ${ro.vecError.message}`);
    ro.pragma('temp_store=MEMORY');
    buildMemoryDelete(ro);
    classifyKnowledge(ro, opts.keepSuperseded);
    buildKnowledgeRules(ro);
    plan = buildPlan(ro, vecs);
  } catch (err) {
    if (err instanceof Exit) throw err;
    throw new Exit(2, `cannot analyse ${dbPath}: ${err.message}`);
  } finally {
    ro.close();
    dropNewSidecars(dbPath, sidecarsBefore);
  }
  sizeBefore = fs.statSync(dbPath).size;
  const base = {
    ok: true, bytes_before: sizeBefore, removed: plan.removed, remapped: plan.remapped, repaired: plan.repaired, kept: plan.kept,
    fts: Object.fromEntries(FTS_NAMES.map((n) => [n, 'rebuilt'])),
  };
  const nothing = plan.memRemoved === 0 && plan.kDelete === 0 && plan.kRemap === 0 && plan.kRepair === 0 && plan.kClear === 0;
  if (nothing) {
    return { ...base, result: 'noop', bytes_after: sizeBefore, backup_path: null, ms: { total: Date.now() - t0 } };
  }

  // (4) free space on the db's filesystem (and the backup dir's, when it is a different one).
  const need = 2 * sizeBefore + MIN_FREE_PAD;
  const dbFree = freeBytes(path.dirname(dbPath), deps);
  if (dbFree < need) throw new Exit(4, `not enough free space: ${dbFree} bytes free, ${need} needed`);
  const backupProbe = existingAncestor(backupDir);
  if (fs.statSync(backupProbe).dev !== fs.statSync(path.dirname(dbPath)).dev) {
    const bFree = freeBytes(backupProbe, deps);
    if (bFree < need) throw new Exit(4, `not enough free space for the backup directory: ${bFree} bytes free, ${need} needed`);
  }

  const stamp = utcStamp();
  const backupPath = path.join(backupDir, `memda-brain-pre-ctm-purge-${stamp}.db`);
  if (opts.dryRun) {
    return {
      ...base,
      result: 'dry-run',
      bytes_after: null,
      backup_path: backupPath,
      estimate: { disk_needed_bytes: need, seconds: Math.max(1, Math.ceil((sizeBefore / 4.4e9) * 60)) },
      ms: { total: Date.now() - t0 },
    };
  }
  return purge({ opts, deps, log, killAt, dbPath, backupDir, backupPath, vecs, plan, sizeBefore, t0, base });
}

async function purge(ctx) {
  const { opts, deps, log, killAt, dbPath, backupDir, backupPath, vecs, plan, sizeBefore, t0, base } = ctx;
  const pid = process.pid;
  const scratch = path.join(backupDir, `.memda-brain-ctm-purge.${pid}.scratch.db`);
  const finalPath = `${dbPath}.ctm-purge.${pid}.final`;
  const ms = { copy: 0, rebuild: 0, vectors: 0, verify: 0, vacuum: 0, total: 0 };
  let db = null;
  const cleanup = () => {
    try { if (db) db.close(); } catch { /* expected: already closed or never opened */ }
    db = null;
    removeWithSidecars(scratch);
    removeWithSidecars(finalPath);
  };
  fs.mkdirSync(backupDir, { recursive: true });
  sweepStaleArtifacts(dbPath, backupDir, log);
  try {
    // 0  fold the original's WAL (only when there is one), via a short read-write handle.
    const wal = `${dbPath}-wal`;
    if (fs.existsSync(wal) && fs.statSync(wal).size > 0) {
      log('step 0: checkpoint original WAL');
      const before = snapSidecars(dbPath);
      const h = new (require('better-sqlite3'))(dbPath, { fileMustExist: true, timeout: 0 });
      try { h.pragma('wal_checkpoint(TRUNCATE)'); } finally { h.close(); }
      dropNewSidecars(dbPath, before.filter((s) => s !== '-wal'));
    }
    const origStat = fs.statSync(dbPath);

    // 1  copy, open scratch, baseline.
    let t = Date.now();
    log('step 1: copy to scratch');
    fs.copyFileSync(dbPath, scratch, fs.constants.COPYFILE_FICLONE);
    killAt(1);
    db = openDb(scratch, { fileMustExist: true });
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=OFF');
    db.pragma('cache_size=-524288');
    db.pragma('temp_store=MEMORY');
    db.pragma('foreign_keys=OFF');
    const baseline = tableCounts(db);
    const kvBefore = scalar(db, 'SELECT COUNT(*) FROM kv_store');
    ms.copy = Date.now() - t;

    // 2  knowledge classification BEFORE any memory is removed.
    t = Date.now();
    log('step 2: select memories to remove, classify knowledge');
    buildMemoryDelete(db);
    classifyKnowledge(db, opts.keepSuperseded);
    buildKnowledgeRules(db);
    const deleteIds = opts.pgUrl
      ? [...db.prepare('SELECT id FROM k_delete').pluck().all(), ...db.prepare(`SELECT id FROM knowledge WHERE rowid IN (${KN_DELETED})`).pluck().all()]
      : [];
    const clearIds = opts.pgUrl ? db.prepare('SELECT id FROM k_clear').pluck().all() : [];
    // Postgres has no rowids: the ids of rows removed by the non-legacy rules are passed explicitly.
    const memoryIds = opts.pgUrl
      ? db.prepare("SELECT m.id FROM memories m WHERE m.rowid IN (SELECT rowid FROM m_delete WHERE rule <> 'legacy_ctm')").pluck().all()
      : [];
    const memTotal = scalar(db, 'SELECT COUNT(*) FROM memories');
    killAt(2);

    // 3  memories: rebuild.
    log('step 3: rebuild memories');
    rebuildMemories(db, killAt);

    // 4/5  memory_index and knowledge.
    log('step 4-5: memory_index, knowledge');
    db.exec('BEGIN');
    try {
      killAt(4);
      db.exec('DELETE FROM memory_index WHERE memory_id NOT IN (SELECT id FROM memories)');
      killAt(5);
      // A successor pointer must not outlive the row it names (the brain opens with foreign keys ON).
      db.exec("UPDATE knowledge SET superseded_by = NULL WHERE rowid IN (SELECT rowid FROM kn_plan WHERE repair = 1 AND action != 'delete')");
      db.exec(`UPDATE knowledge SET superseded_by = NULL WHERE superseded_by IN (
                 SELECT id FROM k_delete UNION SELECT id FROM knowledge WHERE rowid IN (${KN_DELETED}))`);
      db.exec('DELETE FROM knowledge WHERE id IN (SELECT id FROM k_delete)');
      const knRowids = db.prepare(`${KN_DELETED} ORDER BY rowid`).pluck().all();
      for (let i = 0; i < knRowids.length; i += PG_BATCH) {
        const chunk = knRowids.slice(i, i + PG_BATCH);
        db.prepare(`DELETE FROM knowledge WHERE rowid IN (${chunk.map(() => '?').join(',')})`).run(...chunk);
      }
      db.exec(`UPDATE knowledge SET source_memory_ids = '[]',
        metadata_json = CASE
          WHEN json_valid(COALESCE(NULLIF(metadata_json,''),'{}')) AND json_type(COALESCE(NULLIF(metadata_json,''),'{}')) = 'object'
            THEN json_set(COALESCE(NULLIF(metadata_json,''),'{}'), '$.evidence_purged', 'legacy-ctm')
          ELSE json_object('evidence_purged', 'legacy-ctm') END
        WHERE id IN (SELECT id FROM k_clear)`);
      // After the evidence clear: a survivor whose evidence was just cleared keeps its empty array.
      const merge = db.prepare(`UPDATE knowledge SET times_confirmed = ?,
        source_memory_ids = CASE WHEN id IN (SELECT id FROM k_clear) THEN source_memory_ids ELSE ? END WHERE rowid = ?`);
      for (const m of db.prepare("SELECT rowid AS rid, times_confirmed AS n, source_memory_ids AS ids FROM kn_plan WHERE action = 'merge'").all()) merge.run(m.n, m.ids, m.rid);
      const remap = db.prepare('UPDATE knowledge SET category = ? WHERE rowid = ?');
      for (const m of db.prepare("SELECT rowid AS rid, remap_category AS category FROM kn_plan WHERE remap_category IS NOT NULL AND action != 'delete'").all()) remap.run(m.category, m.rid);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    // 6  FTS.
    log('step 6: rebuild FTS');
    killAt(6);
    const fts = rebuildFts(db);
    ms.rebuild = Date.now() - t;

    // 7  vectors.
    t = Date.now();
    log('step 7: rebuild vectors');
    const keepCounts = {};
    const probes = {};
    const vecBefore = {};
    for (const v of vecs) vecBefore[v.key] = scalar(db, `SELECT COUNT(*) FROM ${qi(`${v.name}_rowids`)}`);
    const mapBefore = scalar(db, 'SELECT COUNT(*) FROM embedding_map');
    for (const v of vecs) {
      const r = rebuildVec(db, v, killAt);
      keepCounts[v.key] = r.keepCount;
      probes[v.key] = r.probe;
    }
    if (!vecs.length) killAt(7);
    sweepUnhandledMap(db, vecs.flatMap((v) => v.models));
    ms.vectors = Date.now() - t;

    // 8  housekeeping.
    log('step 8: housekeeping rows');
    killAt(8);
    housekeeping(db);

    // 9  verify in scratch.
    t = Date.now();
    log('step 9: verify scratch');
    killAt(9);
    const failures = verifyScratch(db, {
      baseline, vecs, keepCounts, probes, keepSuperseded: opts.keepSuperseded,
      expect: { memoriesKept: memTotal - plan.memRemoved },
    });
    const kvAfter = scalar(db, 'SELECT COUNT(*) FROM kv_store');
    if (kvAfter < 1 || kvAfter > kvBefore + 1) failures.push(`kv_store count ${kvBefore} -> ${kvAfter}`);
    const removedVec = {};
    const keptVec = {};
    for (const v of vecs) {
      keptVec[v.key] = keepCounts[v.key];
      removedVec[v.key] = vecBefore[v.key] - keepCounts[v.key];
    }
    const result = {
      ...base,
      removed: { ...base.removed, embedding_map: mapBefore - scalar(db, 'SELECT COUNT(*) FROM embedding_map'), vectors: removedVec },
      kept: { ...base.kept, vectors: keptVec },
      fts,
    };
    if (JSON.stringify(result.removed) !== JSON.stringify(plan.removed) || JSON.stringify(result.kept) !== JSON.stringify(plan.kept)) {
      failures.push(`dry-run plan and executed counts differ: ${JSON.stringify(plan.removed)} vs ${JSON.stringify(result.removed)}`);
    }
    ms.verify = Date.now() - t;
    if (failures.length) throw new Exit(5, `verification failed: ${failures.join('; ')}`);

    // 10  checkpoint, VACUUM INTO final, verify final.
    t = Date.now();
    log('step 10: vacuum into final');
    db.pragma('wal_checkpoint(TRUNCATE)');
    removeWithSidecars(finalPath);
    db.exec(`VACUUM INTO ${qs(finalPath)}`);
    killAt(10);
    db.close();
    db = null;
    removeWithSidecars(scratch);
    const fin = openDb(finalPath, { fileMustExist: true });
    try {
      fin.pragma('journal_mode=WAL');
      const finFailures = [];
      const ic = fin.pragma('integrity_check');
      if (!(ic.length === 1 && ic[0].integrity_check === 'ok')) finFailures.push('final integrity_check failed');
      finFailures.push(...ftsIntegrity(fin));
      if (scalar(fin, 'SELECT COUNT(*) FROM memories') !== memTotal - plan.memRemoved) finFailures.push('final memories count mismatch');
      fin.pragma('wal_checkpoint(TRUNCATE)');
      if (finFailures.length) throw new Exit(5, `final file verification failed: ${finFailures.join('; ')}`);
    } finally {
      fin.close();
    }
    for (const s of SIDECARS) safeUnlink(finalPath + s);
    fsyncPath(finalPath);
    ms.vacuum = Date.now() - t;

    // 11  Postgres shadow.
    log('step 11: postgres shadow');
    killAt(11);
    if (opts.pgUrl) {
      try {
        await runPgPurge({ pgUrl: opts.pgUrl, deleteIds, clearIds, memoryIds, deps });
      } catch (err) {
        throw new Exit(5, `postgres shadow purge failed (rolled back): ${err.message}`);
      }
    } else if (!opts.skipPg && strFlag('MEMDA_DB_BACKEND', '') && strFlag('MEMDA_DB_BACKEND', '') !== 'sqlite') {
      throw new Exit(2, 'postgres shadow purge required but not requested');
    }

    // 12  swap.
    log('step 12: swap');
    const again = await liveReason(dbPath, { forceLive: opts.forceLive, deps });
    if (again) throw new Exit(3, `database became live before the swap: ${again}`);
    const cur = fs.statSync(dbPath);
    if (cur.size !== origStat.size || cur.mtimeMs !== origStat.mtimeMs) throw new Exit(3, 'database changed during the purge; nothing swapped');
    if (deps.beforeSwap) await deps.beforeSwap({ dbPath, finalPath, scratch }); // test seam
    for (const s of ['-wal', '-journal']) {
      const f = dbPath + s;
      if (fs.existsSync(f) && fs.statSync(f).size > 0) throw new Exit(3, 'database changed during the purge; nothing swapped');
    }
    killAt(12);
    let backupFile = backupPath;
    if (fs.existsSync(backupFile)) backupFile = backupPath.replace(/\.db$/, `-${pid}.db`);
    try {
      fs.linkSync(dbPath, backupFile); // same inode as the original: the replace below leaves no window without a db
    } catch {
      fs.copyFileSync(dbPath, backupFile); // expected: cross-device backup dir cannot hard-link
    }
    for (const s of ['-wal', '-shm', '-journal']) {
      const f = dbPath + s;
      if (fs.existsSync(f) && fs.statSync(f).size === 0) safeUnlink(f);
    }
    fs.renameSync(finalPath, dbPath);
    const cursorDir = path.join(path.dirname(dbPath), 'adapter-cursors');
    try {
      for (const name of fs.readdirSync(cursorDir)) {
        if (/^ctm-.*\.json/.test(name)) safeUnlink(path.join(cursorDir, name));
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err; // RETHROW: only a missing cursor dir is fine
    }
    ms.total = Date.now() - t0;
    return { ...result, result: 'purged', bytes_after: fs.statSync(dbPath).size, backup_path: backupFile, ms };
  } catch (err) {
    cleanup();
    if (err instanceof Exit) throw err;
    throw new Exit(5, `purge failed, original untouched: ${err.message}`);
  } finally {
    cleanup();
  }
}

async function run(argv, deps = {}) {
  const log = deps.log || ((m) => process.stderr.write(`[brain-purge] ${m}\n`));
  let opts = { json: argv.includes('--json') };
  try {
    opts = parseArgs(argv);
    const out = await execute(opts, deps, log);
    return { code: 0, out };
  } catch (err) {
    if (err instanceof Exit) return { code: err.exitCode, out: { ok: false, error: err.message, code: err.exitCode }, json: opts.json };
    return { code: 2, out: { ok: false, error: `unexpected: ${err && err.stack || err}`, code: 2 }, json: opts.json };
  }
}

function main() {
  const argv = process.argv.slice(2);
  run(argv).then(({ code, out }) => {
    if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(out)}\n`);
    else if (out.ok) process.stdout.write(`${out.result}: removed ${JSON.stringify(out.removed)} remapped ${JSON.stringify(out.remapped)} repaired ${JSON.stringify(out.repaired)} kept ${JSON.stringify(out.kept)}\n`);
    else process.stderr.write(`[brain-purge] ${out.error}\n`);
    process.exitCode = code;
  });
}

if (require.main === module) main();

module.exports = { run, parseArgs, parseVecDdl, buildPgPurgeStatements, runPgPurge, utcStamp };
