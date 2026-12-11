#!/usr/bin/env node
'use strict';

// The READ-ONLY episode-recurrence census.
//
// WHAT IT MEASURES. How much of what the coding agents write to memory is the SAME EPISODE
// TOLD AGAIN. It takes the ACTIVE imported file notes of type `project` (knowledge rows with
// extraction_method = 'memory-file', status = 'active', metadata_json.type = 'project'), reads
// the vector each note ALREADY has stored (embedding_map → the per-model `embedding_vec_<key>`
// vec0 table — never a call to an embedding model), and groups the notes whose stored vectors
// are within cosine >= 0.85 of one another (single-link union-find; the threshold TIMG reports,
// arXiv 2603.10600). The number decides later whether recurring episodes should be induced into
// claims — nothing here induces, writes, scores or judges anything.
//
//   node packages/agent/bin/episode-recurrence-census.js [--brain <path>] [--limit N] [--json]
//
// READ-ONLY, ALWAYS. The brain is opened through bin/memory-usage-report.js's exported
// `openReadonly` ({readonly:true, fileMustExist:true, timeout:0}, no PRAGMA — the
// bin/agent-memory-audit.js pattern), sqlite-vec is loaded onto that handle exactly the way
// embeddings.js's ensureVecLoaded loads it (require('sqlite-vec').load(db)), and nothing here
// writes a row, a byte or a schema object. The REPORTED state is one of:
//
//   ok                   grouping ran; `model` names the model most of the notes are under
//   no_vectors           no embedding_map at all, no knowledge vectors in it, or no scanned note
//                        carries one — nothing to group (exit 0)
//   vectors_unavailable  sqlite-vec could not be loaded on this process's handle, so no stored
//                        vector can be read (exit 0)
//
// CONVENTIONS REUSED, NEVER RE-DERIVED. The vector read is brain/embedding-candidates.js's
// `readLegacyVector` — the per-entity legacy read the embeddings backfill's adoption path
// already performs — and the decode (int8 vs float32 by declared width) is memory/route-knn.js's
// `decodeVector`, the very call the router's kNN makes, so "the same episode" cannot come to mean
// two different things. The pairwise score is the same definition memory/route-knn.js's
// `cosineSimilarity` computes (dot / |a||b|, clamped into [0,1]); it is written inline here only
// because the O(n^2) scan cannot afford that function's two extra norm passes per pair — the
// clamp is a no-op at a 0.85 threshold, since a negative cosine never reaches it. The vec table name is
// embeddings.js's own `embedding_vec_<EMBEDDING_MODELS[model].key>` (route-knn.js:142 spells the
// same one), taken from the model registry rather than from a literal here.
//
// DETERMINISTIC. Two runs over the same brain print byte-identical output: there is no wall
// clock in the report, notes are ordered the way the cap takes them (first_seen DESC, id ASC),
// a group is identified by its LOWEST note id (union always keeps the smaller index as root),
// and groups are ordered by size DESC then by that id. Ties anywhere break by id.
//
// WORKS FOR EVERY USER. No install-specific value, no owner name, no hard-coded path: the note
// type, the extraction method, the threshold and the cap are constants in this file, and the
// brain path is discovered the way every other packages/agent/bin read-only report discovers it.
//
// Output: text by default, the whole report as JSON with `--json`.

const fs = require('node:fs');
const path = require('node:path');

const { defaultLiveDataDir } = require('../lib/boot-preflight');
const { resolveCtmDataDir } = require('../lib/ctm-data-dir');
const { BRAIN_DB_FILENAME } = require('../lib/live-data-role-guard');
// The ONE read-only opener every packages/agent/bin report shares (bin/note-merge-report.js does the same).
const { openReadonly } = require('./memory-usage-report');
// The ONE per-entity legacy vector read (the embeddings backfill's own adoption read).
const { readLegacyVector } = require('../brain/embedding-candidates');
// The ONE decode convention (the router's kNN calls this too).
const { decodeVector } = require('../memory/route-knn');

const EXIT = { ok: 0, usage: 2 };

// The measured constants. `4 * 1000` is written as a product because the cap is "four thousand
// notes", not a magic literal.
const SIMILARITY_THRESHOLD = 0.85;
const DEFAULT_LIMIT = 4 * 1000;
const LARGEST_GROUPS = 20;
const NOTE_TYPE = 'project';
const EXTRACTION_METHOD = 'memory-file';
const ACTIVE_STATUS = 'active';
const KNOWLEDGE_ENTITY_TYPE = 'knowledge';

const STATUS = Object.freeze({
  ok: 'ok',
  noVectors: 'no_vectors',
  vectorsUnavailable: 'vectors_unavailable',
});

const USAGE = 'usage: node packages/agent/bin/episode-recurrence-census.js [--brain <path>] [--limit N] [--json]';

class UsageError extends Error {}

// --- paths -----------------------------------------------------------------------------------

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    let stat = null;
    try {
      stat = fs.statSync(candidate);
    } catch {
      stat = null; // expected: an absent candidate is simply skipped — the next one may exist
    }
    if (stat && stat.isFile() && stat.size > 0) return candidate;
  }
  return null;
}

/**
 * The brain this run reads: the explicit flag when given (as-is, so a caller can hand it a
 * fixture path), otherwise the standard brain path under the live data dir, otherwise the CTM
 * data dir — the same two directories and the same FILENAME constant
 * bin/memory-usage-report.js resolves (lib/boot-preflight.js, lib/ctm-data-dir.js,
 * lib/live-data-role-guard.js) rather than a literal layout.
 */
function resolveBrainPath({ brain = null, env = process.env } = {}) {
  if (brain) return brain;
  const liveDataDir = defaultLiveDataDir(env);
  const dataDir = resolveCtmDataDir(env);
  return firstExisting([
    path.join(liveDataDir, BRAIN_DB_FILENAME),
    path.join(dataDir, BRAIN_DB_FILENAME),
  ]);
}

// --- sqlite-vec ------------------------------------------------------------------------------

/**
 * Load sqlite-vec onto `db` the way embeddings.js's ensureVecLoaded does — the same
 * `require('sqlite-vec').load(db)` call, no schema DDL, no PRAGMA — and answer the FIXED reason
 * when it cannot be loaded (`module_not_found`, `extension_load_failed`, `load_failed`), the
 * vocabulary embeddings.js's `_sqliteVecUnavailableReason` uses. Loading an extension is not a
 * write: a read-only handle stays read-only.
 *
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
function loadSqliteVec(db) {
  let sqliteVec = null;
  try {
    sqliteVec = require('sqlite-vec');
  } catch (err) {
    // REPORT: a fixed code only — a resolution message can carry a private path.
    return { ok: false, reason: _vecReason(err) };
  }
  try {
    sqliteVec.load(db);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: _vecReason(err) };
  }
}

function _vecReason(err) {
  const message = String((err && err.message) || err || '').toLowerCase();
  if ((err && err.code) === 'MODULE_NOT_FOUND' || message.includes('cannot find module')) return 'module_not_found';
  if (message.includes('no such module') || message.includes('not authorized') || message.includes('extension')) {
    return 'extension_load_failed';
  }
  return 'load_failed';
}

// --- reads -----------------------------------------------------------------------------------

function tableExists(db, name) {
  try {
    const row = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    return Boolean(row);
  } catch {
    return false; // expected: an unreadable schema has no such table — the caller reports it absent
  }
}

// The ONE note predicate: an ACTIVE imported file note whose declared type is `project`.
// `json_valid` guards the scan — one hand-edited, malformed metadata blob must not abort a census
// over every note in the brain — and the two reads below share the text, so they cannot drift.
const NOTE_FILTER_SQL = `
    k.extraction_method = ?
    AND k.status = ?
    AND k.metadata_json IS NOT NULL AND json_valid(k.metadata_json)
    AND json_extract(k.metadata_json, '$.type') = ?`;
const NOTE_FILTER_PARAMS = [EXTRACTION_METHOD, ACTIVE_STATUS, NOTE_TYPE];

/** How many notes match the filter — the number `--limit` is measured against, exact at any cap. */
function countCandidateNotes(db) {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM knowledge k WHERE ${NOTE_FILTER_SQL}`).get(...NOTE_FILTER_PARAMS);
  return row ? Number(row.n) || 0 : 0;
}

/**
 * The ACTIVE imported file notes of type `project`, newest first by `first_seen` (ties by id
 * ascending, so the ORDER never depends on SQLite's row order), at most `limit` of them. `capped`
 * is answered by the COUNT above, never by the row count, so a truncated scan can still report how
 * many notes it did not look at.
 */
function candidateNotes(db, limit) {
  const matched = countCandidateNotes(db);
  const rows = db.prepare(`
    SELECT k.id AS id, k.object AS summary,
           json_extract(k.metadata_json, '$.file') AS file
      FROM knowledge k
     WHERE ${NOTE_FILTER_SQL}
     ORDER BY k.first_seen DESC, k.id ASC
     LIMIT ?
  `).all(...NOTE_FILTER_PARAMS, limit);
  return {
    rows: rows.map((row) => ({
      id: String(row.id),
      summary: row.summary === null || row.summary === undefined ? '' : String(row.summary),
      file: typeof row.file === 'string' && row.file ? row.file : null,
    })),
    capped: matched > limit,
    totalMatched: matched,
  };
}

/**
 * Every stored vector ROW (model + embedding_map rowid) the scanned notes have, as
 * Map<note id, Array<{model, rowid}>>. One row per (entity_id, model) — the map table's own
 * UNIQUE constraint — so a note embedded by two models appears under both.
 *
 * The join is SQL-side (knowledge × embedding_map) so a 4000-note cap never becomes a 4000-value
 * `IN (...)` list.
 */
function vectorRowsForNotes(db) {
  const rows = db.prepare(`
    SELECT em.entity_id AS entity_id, em.model AS model, em.rowid AS rowid
      FROM embedding_map em
      JOIN knowledge k ON k.id = em.entity_id
     WHERE em.entity_type = ? AND ${NOTE_FILTER_SQL}
     ORDER BY em.entity_id ASC, em.model ASC
  `).all(KNOWLEDGE_ENTITY_TYPE, ...NOTE_FILTER_PARAMS);
  const byNote = new Map();
  for (const row of rows) {
    const id = String(row.entity_id);
    if (!byNote.has(id)) byNote.set(id, []);
    byNote.get(id).push({ model: String(row.model), rowid: row.rowid });
  }
  return byNote;
}

function countKnowledgeVectors(db) {
  const row = db.prepare('SELECT COUNT(*) AS n FROM embedding_map WHERE entity_type = ?').get(KNOWLEDGE_ENTITY_TYPE);
  return row ? Number(row.n) || 0 : 0;
}

/** The model registry (embeddings.js's EMBEDDING_MODELS), or {} when it cannot be loaded. */
function embeddingModels() {
  try {
    return require('../embeddings').EMBEDDING_MODELS || {};
  } catch (err) {
    // REPORT: without the registry no name→key mapping exists, so no note can be grouped. Say so
    // once, on stderr, and keep the census report-shaped.
    process.stderr.write(`episode-recurrence-census: embedding model registry unavailable (${_vecReason(err)})\n`);
    return {};
  }
}

/**
 * The vector a note has stored under `model`, decoded to a plain number array — or null when the
 * note has no readable vector under that model (no map row, no vec table on this box, no bytes).
 * `readLegacyVector` is the existing per-entity read; it is wrapped because it probes the brain's
 * `brain_row_clock` staleness join, and a brain that has no clock table is an absence, not a
 * failure of the census.
 */
function readNoteVector(db, { entityId, model, vecTable, dimensions }) {
  let row = null;
  try {
    row = readLegacyVector(db, { entityId, entityType: KNOWLEDGE_ENTITY_TYPE, model, vecTable });
  } catch (err) {
    // REPORT: a read that throws is "no vector on this box" for this one note — never a failed census.
    process.stderr.write(`episode-recurrence-census: vector read failed for one note (${_vecReason(err)})\n`);
    return null;
  }
  if (!row || !row.bytes) return null;
  return decodeVector(row.bytes, dimensions);
}

// --- grouping --------------------------------------------------------------------------------

/** The model most of the notes' vector rows are under; ties break by model name ascending. */
function chooseModel(counts) {
  let best = null;
  for (const [model, count] of counts) {
    if (!best || count > best.count || (count === best.count && model < best.model)) best = { model, count };
  }
  return best ? best.model : null;
}

function knownModel(config, model) {
  const entry = config[model];
  if (!entry || typeof entry.key !== 'string' || !entry.key) return null;
  if (!Number.isFinite(entry.dimensions) || entry.dimensions <= 0) return null;
  return { name: model, key: entry.key, dimensions: entry.dimensions };
}

/**
 * Single-link union-find over the pairs whose cosine is >= `threshold`. `entries` must already be
 * sorted by id and must all carry a non-zero vector; the LOWEST index in a component is kept as
 * its root, so a group's identity is its smallest note id and never depends on the union order.
 *
 * Pairwise is O(n^2) — the `--limit` cap is what bounds it, and it is reported when it bites. The
 * vectors are decoded onto Float32Array once, the norms are computed once per vector, and the dot
 * product is the only inner-loop work.
 */
function groupEntries(entries, threshold) {
  const n = entries.length;
  const vectors = new Array(n);
  const norms = new Array(n);
  for (let index = 0; index < n; index += 1) {
    const vector = Float32Array.from(entries[index].vector);
    let norm = 0;
    for (let axis = 0; axis < vector.length; axis += 1) norm += vector[axis] * vector[axis];
    vectors[index] = vector;
    norms[index] = Math.sqrt(norm);
  }

  const parent = new Array(n);
  for (let index = 0; index < n; index += 1) parent[index] = index;
  const find = (start) => {
    let root = start;
    while (parent[root] !== root) root = parent[root];
    let walk = start;
    while (parent[walk] !== root) {
      const next = parent[walk];
      parent[walk] = root;
      walk = next;
    }
    return root;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA === rootB) return;
    if (rootA < rootB) parent[rootB] = rootA;
    else parent[rootA] = rootB;
  };

  for (let i = 0; i < n; i += 1) {
    const left = vectors[i];
    for (let j = i + 1; j < n; j += 1) {
      const right = vectors[j];
      let dot = 0;
      for (let axis = 0; axis < left.length; axis += 1) dot += left[axis] * right[axis];
      // The shared cosine definition (memory/route-knn.js `cosineSimilarity`), inlined: for these
      // stored vectors it is dot / (|a| |b|), and the clamp into [0,1] cannot matter at 0.85.
      if (dot / (norms[i] * norms[j]) >= threshold) union(i, j);
    }
  }

  const components = new Map();
  for (let index = 0; index < n; index += 1) {
    const root = find(index);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(index);
  }
  return [...components.values()].map((members) => members.map((index) => entries[index]));
}

/** A group as the report prints it: size, the distinct files it spans, and its members by id. */
function groupView(members) {
  const files = [...new Set(members.map((member) => member.file).filter(Boolean))].sort();
  const ordered = [...members].sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    size: ordered.length,
    multi_file: files.length >= 2,
    files,
    ids: ordered.map((member) => member.id),
    members: ordered.map((member) => ({ id: member.id, summary: member.summary })),
  };
}

// --- the report ------------------------------------------------------------------------------

/**
 * Build the census over an ALREADY-OPEN read-only handle. Synchronous, never writes, and never
 * throws for an empty or unembeddable brain — those are `no_vectors` / `vectors_unavailable`
 * statuses with exit 0.
 *
 * @param {object} db an open better-sqlite3 handle (read-only in every production caller)
 * @param {{brainPath?: string|null, limit?: number, threshold?: number, loadVec?: Function}} options
 *   `loadVec` is the sqlite-vec loader seam (defaults to `loadSqliteVec`); a test injects a
 *   failing one to drive `vectors_unavailable` without uninstalling a native module.
 */
function buildReport(db, {
  brainPath = null, limit = DEFAULT_LIMIT, threshold = SIMILARITY_THRESHOLD, loadVec = loadSqliteVec,
} = {}) {
  const notes = candidateNotes(db, limit);
  const base = {
    brain_path: brainPath,
    threshold,
    limit,
    notes_matched: notes.totalMatched,
    scanned: notes.rows.length,
    capped: notes.capped,
  };
  // `notes` is the scan; every scanned note is then in exactly one of the three buckets below
  // (with_vector + other_model + vectorless === notes). A note whose chosen-model vector exists as
  // a map row but cannot be read here (no vec table on this box, no bytes) is VECTORLESS — the
  // honest bucket for "this box has no vector to group".
  const coverage = {
    notes: notes.rows.length,
    with_vector: 0,
    other_model: 0,
    vectorless: 0,
  };

  if (!tableExists(db, 'embedding_map')) {
    return { status: STATUS.noVectors, reason: 'no_embedding_map', ...base, model: null, models: {}, coverage, groups_total: 0, groups_by_size: {}, multi_file_groups: 0, largest_groups: [] };
  }
  if (countKnowledgeVectors(db) === 0) {
    return { status: STATUS.noVectors, reason: 'empty_embedding_map', ...base, model: null, models: {}, coverage, groups_total: 0, groups_by_size: {}, multi_file_groups: 0, largest_groups: [] };
  }

  const loaded = loadVec(db);
  if (!loaded || !loaded.ok) {
    return { status: STATUS.vectorsUnavailable, reason: (loaded && loaded.reason) || 'load_failed', ...base, model: null, models: {}, coverage, groups_total: 0, groups_by_size: {}, multi_file_groups: 0, largest_groups: [] };
  }

  const byNote = vectorRowsForNotes(db);
  const counts = new Map();
  for (const note of notes.rows) {
    for (const row of byNote.get(note.id) || []) counts.set(row.model, (counts.get(row.model) || 0) + 1);
  }
  const models = {};
  for (const model of [...counts.keys()].sort()) models[model] = counts.get(model);
  const model = chooseModel(counts);
  // The vec table name is embeddings.js's own `_vecTableName(config.key)`; the name→key and the
  // width come from the model REGISTRY, never from a literal here. A model the registry does not
  // know maps to no table, so its notes read as vectorless — reported, never guessed at.
  const modelConfig = model ? knownModel(embeddingModels(), model) : null;

  const grouped = [];
  for (const note of notes.rows) {
    const rows = byNote.get(note.id) || [];
    if (!rows.length) {
      coverage.vectorless += 1;
      continue;
    }
    if (!rows.some((row) => row.model === model)) {
      coverage.other_model += 1;
      continue;
    }
    const vector = modelConfig
      ? readNoteVector(db, {
        entityId: note.id, model, vecTable: `embedding_vec_${modelConfig.key}`, dimensions: modelConfig.dimensions,
      })
      : null;
    // A zero vector has no direction: it can never be "the same episode" as anything, so it is
    // vectorless rather than a group of its own.
    if (!Array.isArray(vector) || !vector.length || !vector.some((value) => value !== 0)) {
      coverage.vectorless += 1;
      continue;
    }
    coverage.with_vector += 1;
    grouped.push({ id: note.id, file: note.file, summary: note.summary, vector });
  }

  const views = groupEntries(grouped, threshold).map(groupView)
    .sort((a, b) => (b.size - a.size) || (a.ids[0] < b.ids[0] ? -1 : 1));
  const bySize = new Map();
  for (const view of views) bySize.set(view.size, (bySize.get(view.size) || 0) + 1);
  const groupsBySize = {};
  for (const size of [...bySize.keys()].sort((a, b) => a - b)) groupsBySize[String(size)] = bySize.get(size);

  return {
    status: STATUS.ok,
    ...base,
    model,
    models,
    coverage,
    groups_total: views.length,
    groups_by_size: groupsBySize,
    multi_file_groups: views.filter((view) => view.multi_file).length,
    largest_groups: views.slice(0, LARGEST_GROUPS),
  };
}

// --- text rendering --------------------------------------------------------------------------

/** The text report: one line per measured number, then the largest groups with their notes' text. */
function renderText(report) {
  const out = ['# episode-recurrence-census', ''];
  out.push(`brain: ${report.brain_path === null || report.brain_path === undefined ? '(none)' : report.brain_path}`);
  out.push(`threshold: ${report.threshold}  limit: ${report.limit}  status: ${report.status}`);
  if (report.status !== STATUS.ok) {
    out.push(`reason: ${report.reason}`);
    out.push('');
    out.push('no stored vectors could be grouped. the brain, the scan and the note filter were still read.');
    out.push(`notes matched: ${report.notes_matched} (scanned ${report.scanned}${report.capped ? ', capped' : ''})`);
    return `${out.join('\n')}\n`;
  }
  out.push(`model: ${report.model === null ? '(none)' : report.model}  models: ${formatCounts(report.models)}`);
  out.push(`notes matched: ${report.notes_matched} (scanned ${report.scanned}${report.capped ? ', capped' : ''})`);
  out.push(`coverage: notes=${report.coverage.notes} with_vector=${report.coverage.with_vector} `
    + `other_model=${report.coverage.other_model} vectorless=${report.coverage.vectorless}`);
  out.push(`groups: total=${report.groups_total} multi_file=${report.multi_file_groups}`);
  out.push('groups by size:');
  const sizes = Object.keys(report.groups_by_size);
  if (!sizes.length) out.push('  (none)');
  for (const size of sizes) out.push(`  ${size}: ${report.groups_by_size[size]}`);
  out.push(`largest groups (up to ${LARGEST_GROUPS}):`);
  if (!report.largest_groups.length) out.push('  (none)');
  for (const group of report.largest_groups) {
    out.push(`  size ${group.size} multi_file=${group.multi_file} files=${group.files.length ? group.files.join(', ') : '(none)'}`);
    for (const member of group.members) out.push(`    ${member.id}  ${member.summary}`);
  }
  return `${out.join('\n')}\n`;
}

function formatCounts(counts) {
  const entries = Object.entries(counts || {});
  return entries.length ? entries.map(([model, count]) => `${model}=${count}`).join(', ') : '(none)';
}

// --- CLI -------------------------------------------------------------------------------------

function parseArgv(argv) {
  const opts = { brain: null, limit: DEFAULT_LIMIT, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--brain' || arg === '--limit') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (arg === '--brain') opts.brain = value;
      else {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1) throw new UsageError(`--limit needs a positive integer (got ${value})`);
        opts.limit = parsed;
      }
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main(argv = process.argv.slice(2), io = { out: process.stdout, err: process.stderr }) {
  let opts;
  try {
    opts = parseArgv(argv);
  } catch (error) {
    // expected: a malformed flag is a usage error, never a partial run
    io.err.write(`${error.message}\n${USAGE}\n`);
    return EXIT.usage;
  }
  if (opts.help) {
    io.out.write(`${USAGE}\n`);
    return EXIT.ok;
  }
  const brainPath = resolveBrainPath({ brain: opts.brain });
  if (!brainPath) {
    // expected: no brain to read is a usage error — the report is never invented
    io.err.write(`no brain found; pass --brain <path>\n${USAGE}\n`);
    return EXIT.usage;
  }
  let db = null;
  try {
    db = openReadonly(brainPath);
  } catch (error) {
    // expected: an unreadable/missing brain is a usage error, not a half-written report
    io.err.write(`cannot open brain ${brainPath}: ${error && error.message}\n`);
    return EXIT.usage;
  }
  try {
    const report = buildReport(db, { brainPath, limit: opts.limit });
    io.out.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderText(report));
    return EXIT.ok;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  EXIT,
  USAGE,
  STATUS,
  SIMILARITY_THRESHOLD,
  DEFAULT_LIMIT,
  LARGEST_GROUPS,
  NOTE_TYPE,
  EXTRACTION_METHOD,
  UsageError,
  parseArgv,
  resolveBrainPath,
  loadSqliteVec,
  candidateNotes,
  vectorRowsForNotes,
  readNoteVector,
  chooseModel,
  groupEntries,
  buildReport,
  renderText,
  main,
};
