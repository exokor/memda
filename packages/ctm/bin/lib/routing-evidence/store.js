'use strict';

// The measurement STORE — one observation row per (study, item, role, candidate,
// condition), its append-only identity, its truth and its label quality.
//
// The table names, columns and CHECK sets are this schema version's DDL; this file owns the WRITES and the
// tolerant reads. It names no model, route or provider: a candidate's model/route/harness are
// opaque strings the caller supplies.
//
// The fresh-install case: every read on a handle WITHOUT the routing tables returns empty and
// never throws, so `report`/`rules` on a fresh install print "no studies recorded" instead of failing.
// The WRITE path is the CTM norm for an ensure-only store ("created by …-store.js
// on first write"): `openStore(path)` applies the `CREATE TABLE IF NOT EXISTS` DDL before returning, so
// an import into a fresh db creates the tables. A read-only handle never creates anything.
//
// Identity ("ids per the schema"): `rs_` + the first 12 hex of sha256 over the study's identity tuple,
// `rm_` + the first 16 hex over the row's identity tuple. Both are pure functions of the imported data,
// which is what makes a second import of the same study idempotent: the same observation
// computes the same id, so it is SKIPPED rather than duplicated.

const fs = require('node:fs');
const path = require('node:path');

const Database = require('better-sqlite3');

const { ensureRoutingMeasurementsSchema } = require('../../../lib/migrations/v93-routing-measurements');
const { canonicalConditionKey, LABEL_QUALITIES, sha256Hex } = require('./study-format');

/** Every handle this store opens waits 5 s on a locked db before giving up (exit 3 at the CLI). */
const BUSY_TIMEOUT_MS = 5000;

/** The study id: `rs_` + 12 hex. */
const STUDY_ID_HEX = 12;
/** The measurement id: `rm_` + 16 hex. */
const MEASUREMENT_ID_HEX = 16;

/** The three routing tables v93 owns; a read is empty when any of them is absent. */
const ROUTING_TABLES = Object.freeze(['routing_studies', 'routing_item_labels', 'routing_measurements']);

/**
 * The adjudicator recorded by the `label` verb. A ROLE token, never a user or session id:
 * nothing about who ran the CLI is stored.
 */
const ADJUDICATOR = 'owner';

class StoreError extends Error {
  constructor(message, code = 'store_error') {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

/** A study that failed validation: carries the refusals so the CLI can print them (exit 2). */
class RefusalError extends StoreError {
  constructor(refusals) {
    super(`study refused: ${(refusals || []).length} validation error(s)`, 'study_refused');
    this.name = 'RefusalError';
    this.refusals = refusals || [];
  }
}

/** The study's row id — a pure function of its (name, revision) identity. */
function studyIdFor(study) {
  return `rs_${sha256Hex(`${study.name}\u0000${study.revision}`).slice(0, STUDY_ID_HEX)}`;
}

/**
 * The observation's row id — a pure function of its identity tuple (study, item, role, candidate,
 * condition), so a re-import of the same observation is a no-op.
 */
function measurementIdFor({ studyId, item, role, model, route, harness, effort, conditionKey }) {
  const tuple = [studyId, item, role, model, route || '', harness || '', effort || '', conditionKey || ''].join('\u0000');
  return `rm_${sha256Hex(tuple).slice(0, MEASUREMENT_ID_HEX)}`;
}

/** True for a handle that must never be written (a read-only file, or the absent-file memory stand-in). */
function isReadonly(db) {
  return Boolean(db && (db.readonly || db.routingEvidenceAbsent));
}

function assertHandle(db, what) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError(`${what}: a better-sqlite3 handle is required`);
}

/**
 * Open the store.
 *
 * `readonly` never creates a file or a table: an ABSENT db opens as an empty in-memory handle, so every
 * read below answers empty rather than throwing. A WRITABLE open creates the parent directory, applies
 * v93's idempotent DDL (the CTM ensure-only norm) and sets the 5 s busy timeout.
 *
 * @param {string} dbPath
 * @param {{readonly?: boolean}} [opts]
 * @returns {import('better-sqlite3').Database}
 */
function openStore(dbPath, { readonly = false } = {}) {
  if (typeof dbPath !== 'string' || dbPath === '') throw new TypeError('openStore: dbPath is required');
  if (readonly) {
    if (!fs.existsSync(dbPath)) {
      const db = new Database(':memory:');
      db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
      Object.defineProperty(db, 'routingEvidenceAbsent', { value: true, enumerable: false });
      return db;
    }
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    return db;
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  ensureRoutingMeasurementsSchema({ getDb: () => db });
  return db;
}

/** True when the handle holds `name`; false for a missing table or an unreadable handle. */
function hasTable(db, name) {
  if (!db || typeof db.prepare !== 'function') return false;
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    // expected: a handle that cannot read sqlite_master (a torn or absent file) reads as empty
    return false;
  }
}

/** True when every routing table exists on this handle. */
function hasRoutingTables(db) {
  return ROUTING_TABLES.every((name) => hasTable(db, name));
}

/* ------------------------------------------------------------------ *
 * label screen
 * ------------------------------------------------------------------ */

/**
 * Does one observation AGREE with its item's truth? The truth names the item's kind and the oracle,
 * so the correct call is fixed by the truth, not by what the candidate said:
 *   - `control` (a packet/task that is genuinely fine) → approve / resolved;
 *   - `defect` (a packet that is genuinely wrong)      → request_changes / not resolved;
 *   - `task` carries no oracle at all, so it can never be "unanimously wrong" — it is never screened.
 */
function agreesWithTruth(role, truth, row) {
  if (truth === 'task') return true;
  const expectApprove = truth === 'control';
  if (role === 'reviewer') return expectApprove ? row.verdict === 'approve' : row.verdict === 'request_changes';
  return expectApprove ? row.resolved === 1 : row.resolved === 0;
}

/** Every measurement for one role, in a stable order. Empty when the table is absent. */
function roleRows(db, role) {
  if (!hasTable(db, 'routing_measurements')) return [];
  return db.prepare(
    'SELECT study_id, item_id, job, role, verdict, resolved, condition_key FROM routing_measurements WHERE role = ? ORDER BY item_id, condition_key, id',
  ).all(role);
}

/**
 * The conditions in which an item is UNANIMOUSLY WRONG — one entry per (job, condition) group in
 * which every observation disagrees with the truth. The group is (role, job, condition), so the screen
 * reaches across every study that shares the item.
 *
 * @returns {Map<string, string[]>} itemId → the condition keys that fired, sorted
 */
function unanimousWrongByItem(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.item_id}\u0000${row.job}\u0000${row.condition_key}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const out = new Map();
  for (const group of groups.values()) {
    const first = group[0];
    const wrong = group.every((row) => !agreesWithTruth(first.role, first.truth === undefined ? 'task' : first.truth, row));
    if (!wrong || group.length === 0) continue;
    if (!out.has(first.item_id)) out.set(first.item_id, []);
    out.get(first.item_id).push(first.condition_key);
  }
  for (const list of out.values()) list.sort();
  return out;
}

/**
 * The label row to store for one (study, item): the screen wins over a study-file label, and an
 * ADJUDICATED row is never touched ("only an adjudication moves an item out of suspect").
 */
function resolveLabel({ explicit, screenedReason, existing }) {
  if (existing && existing.adjudicated_by) return null;
  if (screenedReason) return { quality: 'suspect', reason: screenedReason };
  if (explicit) return { quality: explicit.labelQuality, reason: explicit.reason || '' };
  return { quality: 'ok', reason: '' };
}

/* ------------------------------------------------------------------ *
 * import
 * ------------------------------------------------------------------ */

/** The study header row's column values. */
function studyRow(study, studyId) {
  return {
    id: studyId,
    name: study.name,
    revision: study.revision,
    role: study.role,
    condition_key: canonicalConditionKey(study.condition),
    incumbent_model: study.incumbent.model,
    incumbent_route: study.incumbent.route || '',
    stage: study.stage,
    grader_json: JSON.stringify({
      graders: study.graders || [],
      rubric_sha256: study.rubricSha256 === undefined ? null : study.rubricSha256,
      kappa: null,
      kappa_n: 0,
    }),
    source_root: study.sourceRoot,
  };
}

/** The measurement row's column values, from one parsed row. */
function measurementRow(parsedRow, study, studyId) {
  const conditionKey = canonicalConditionKey(study.condition);
  const id = measurementIdFor({
    studyId,
    item: parsedRow.item,
    role: study.role,
    model: parsedRow.model,
    route: parsedRow.route,
    harness: parsedRow.harness,
    effort: parsedRow.effort,
    conditionKey,
  });
  const grades = (parsedRow.findings || []).map((f) => f.grade).filter((g) => g !== null && g !== undefined);
  return {
    id,
    study_id: studyId,
    item_id: parsedRow.item,
    job: parsedRow.job,
    role: study.role,
    model: parsedRow.model,
    route: parsedRow.route || '',
    harness: parsedRow.harness || '',
    effort: parsedRow.effort || '',
    condition_key: conditionKey,
    verdict: parsedRow.verdict === undefined ? null : parsedRow.verdict,
    resolved: parsedRow.resolved === undefined || parsedRow.resolved === null ? null : parsedRow.resolved,
    findings_json: JSON.stringify(parsedRow.findings || []),
    best_grade: bestGrade(grades),
    cost_usd: parsedRow.costUsd === undefined ? null : parsedRow.costUsd,
    cost_source: parsedRow.costSource,
    provenance_json: JSON.stringify(parsedRow.provenance),
  };
}

/** The single grade a row is scored on: the BEST finding grade, or 'none' when nothing was graded. */
function bestGrade(grades) {
  const rank = { right: 4, partly: 3, wrong: 2, harmful: 1 };
  let best = null;
  for (const grade of grades) {
    if (best === null || rank[grade] > rank[best]) best = grade;
  }
  return best === null ? 'none' : best;
}

/**
 * Import one parsed study.
 *
 * @param {import('better-sqlite3').Database} db a writable handle from `openStore`
 * @param {{study:object|null, rows:object[], labels:object[], refusals:object[]}} parsed
 * @param {{dryRun?: boolean}} [opts] `dryRun` computes the same answer and writes nothing
 * @returns {{added:number, skipped:number, suspect:string[]}}
 */
function importStudy(db, parsed, { dryRun = false } = {}) {
  assertHandle(db, 'importStudy');
  const refusals = (parsed && Array.isArray(parsed.refusals)) ? parsed.refusals : [];
  if (refusals.length || !parsed || !parsed.study) throw new RefusalError(refusals);
  if (isReadonly(db)) throw new StoreError('importStudy: the store handle is read-only', 'readonly');

  const { study } = parsed;
  const studyId = studyIdFor(study);
  const rows = (parsed.rows || []).map((row) => measurementRow(row, study, studyId));
  const explicitLabels = new Map();
  for (const label of parsed.labels || []) {
    if (!explicitLabels.has(label.item)) explicitLabels.set(label.item, label);
  }

  // Which of these observations are already stored? (The table may be absent on a fresh db.)
  const stored = new Set();
  if (hasTable(db, 'routing_measurements')) {
    const ids = rows.map((row) => row.id);
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const placeholders = chunk.map(() => '?').join(',');
      for (const hit of db.prepare(`SELECT id FROM routing_measurements WHERE id IN (${placeholders})`).all(...chunk)) {
        stored.add(hit.id);
      }
    }
  }
  const pending = rows.filter((row) => !stored.has(row.id));
  const skipped = rows.length - pending.length;

  // The screen reads a (role, job, condition) group across EVERY study sharing the item, so it is
  // computed over the stored rows plus the rows this import would add.
  const roleRowsBefore = roleRows(db, study.role);
  const pendingByItem = new Map();
  for (const row of rows) {
    if (!pendingByItem.has(row.item_id)) pendingByItem.set(row.item_id, []);
    pendingByItem.get(row.item_id).push({
      study_id: row.study_id,
      item_id: row.item_id,
      job: row.job,
      role: row.role,
      verdict: row.verdict,
      resolved: row.resolved,
      condition_key: row.condition_key,
      truth: truthOfItem(parsed, row.item_id),
    });
  }
  const storedWithTruth = roleRowsBefore.map((row) => ({
    ...row,
    truth: truthOfStoredItem(db, row.study_id, row.item_id),
  }));
  const screened = unanimousWrongByItem([...storedWithTruth, ...[].concat(...pendingByItem.values())]);

  const itemIds = [...new Set(rows.map((row) => row.item_id))].sort();
  const existingLabel = db.prepare('SELECT * FROM routing_item_labels WHERE study_id = ? AND item_id = ?');

  // Every item's final label, resolved once: the study file's own label, the screen, and any
  // adjudication already on the row. `suspect` is read off THIS map, so an item the adapter labelled
  // (an oracle gap) counts exactly like one the runtime screen caught.
  const plannedLabels = new Map();
  for (const item of itemIds) {
    const conditions = screened.get(item);
    const next = resolveLabel({
      explicit: explicitLabels.get(item) || null,
      screenedReason: conditions && conditions.length ? `unanimous_wrong:${conditions[0]}` : null,
      existing: existingLabel.get(studyId, item) || null,
    });
    if (next) plannedLabels.set(item, next);
  }
  const suspect = [...plannedLabels].filter(([, label]) => label.quality === 'suspect').map(([item]) => item).sort();

  if (dryRun) return { added: pending.length, skipped, suspect };

  const insertStudy = db.prepare(`INSERT INTO routing_studies
    (id, name, revision, role, condition_key, incumbent_model, incumbent_route, stage, grader_json, source_root)
    VALUES (@id, @name, @revision, @role, @condition_key, @incumbent_model, @incumbent_route, @stage, @grader_json, @source_root)
    ON CONFLICT(id) DO UPDATE SET
      role = excluded.role, condition_key = excluded.condition_key,
      incumbent_model = excluded.incumbent_model, incumbent_route = excluded.incumbent_route,
      stage = excluded.stage, grader_json = excluded.grader_json, source_root = excluded.source_root`);
  const insertRow = db.prepare(`INSERT OR IGNORE INTO routing_measurements
    (id, study_id, item_id, job, role, model, route, harness, effort, condition_key,
     verdict, resolved, findings_json, best_grade, cost_usd, cost_source, provenance_json)
    VALUES (@id, @study_id, @item_id, @job, @role, @model, @route, @harness, @effort, @condition_key,
     @verdict, @resolved, @findings_json, @best_grade, @cost_usd, @cost_source, @provenance_json)`);
  const upsertLabel = db.prepare(`INSERT INTO routing_item_labels
    (study_id, item_id, truth, label_quality, reason) VALUES (@study_id, @item_id, @truth, @label_quality, @reason)
    ON CONFLICT(study_id, item_id) DO UPDATE SET label_quality = excluded.label_quality, reason = excluded.reason`);

  const write = db.transaction(() => {
    insertStudy.run(studyRow(study, studyId));
    for (const row of pending) insertRow.run(row);
    for (const [item, next] of plannedLabels) {
      upsertLabel.run({ study_id: studyId, item_id: item, truth: truthOfItem(parsed, item), label_quality: next.quality, reason: next.reason });
    }
    // A study's earlier import may already be screened by a LATER condition; re-screen every study that
    // shares one of these items so label quality stays a property of the ITEM across conditions.
    rescreenSharingStudies(db, { role: study.role, itemIds, screened, upsertLabel, existingLabel });
  });
  write();

  return { added: pending.length, skipped, suspect };
}

/** The truth an item carries in one parsed study (its rows all carry it; the first row wins). */
function truthOfItem(parsed, itemId) {
  const row = (parsed.rows || []).find((r) => r.item === itemId);
  return (row && row.truth) || 'task';
}

/** The truth already stored for one (study, item). */
function truthOfStoredItem(db, studyId, itemId) {
  if (!hasTable(db, 'routing_item_labels')) return 'task';
  const hit = db.prepare('SELECT truth FROM routing_item_labels WHERE study_id = ? AND item_id = ?').get(studyId, itemId);
  return (hit && hit.truth) || 'task';
}

/**
 * Re-apply the screen to every OTHER study that shares these items and the same role, so an item marked
 * suspect by one condition is excluded in every condition ("label quality belongs to the item, not
 * to the arm"). An adjudicated row is never touched.
 */
function rescreenSharingStudies(db, { role, itemIds, screened, upsertLabel, existingLabel }) {
  if (!itemIds.length || !hasTable(db, 'routing_studies')) return;
  const placeholders = itemIds.map(() => '?').join(',');
  const studies = db.prepare("SELECT id FROM routing_studies WHERE role = ?").all(role);
  for (const study of studies) {
    const items = db.prepare(
      `SELECT DISTINCT item_id FROM routing_measurements WHERE study_id = ? AND item_id IN (${placeholders})`,
    ).all(study.id, ...itemIds);
    for (const { item_id: item } of items) {
      const conditions = screened.get(item);
      // This pass only ever MARKS suspect; it never rewrites an item the screen does not fire on, so a
      // study's own label (explicit, gap, or a later adjudication) survives a neighbour's import.
      if (!conditions || !conditions.length) continue;
      const next = resolveLabel({
        explicit: null,
        screenedReason: `unanimous_wrong:${conditions[0]}`,
        existing: existingLabel.get(study.id, item) || null,
      });
      if (!next) continue;
      upsertLabel.run({
        study_id: study.id,
        item_id: item,
        truth: truthOfStoredItem(db, study.id, item),
        label_quality: next.quality,
        reason: next.reason,
      });
    }
  }
}

/* ------------------------------------------------------------------ *
 * reads (empty, never a throw)
 * ------------------------------------------------------------------ */

/** Every study, oldest id first. */
function listStudies(db) {
  if (!hasTable(db, 'routing_studies')) return [];
  return db.prepare('SELECT * FROM routing_studies ORDER BY name, revision, id').all();
}

/** One study by row id, then by name (its highest revision). null when unknown. */
function getStudy(db, ref) {
  if (!hasTable(db, 'routing_studies')) return null;
  return db.prepare('SELECT * FROM routing_studies WHERE id = ?').get(ref)
    || db.prepare('SELECT * FROM routing_studies WHERE name = ? ORDER BY revision DESC LIMIT 1').get(ref)
    || null;
}

/** Measurements matching the given axes, in insertion order. */
function listMeasurements(db, { role, job, conditionKey } = {}) {
  if (!hasTable(db, 'routing_measurements')) return [];
  const where = [];
  const params = [];
  if (role !== undefined && role !== null) { where.push('role = ?'); params.push(role); }
  if (job !== undefined && job !== null) { where.push('job = ?'); params.push(job); }
  if (conditionKey !== undefined && conditionKey !== null) { where.push('condition_key = ?'); params.push(conditionKey); }
  const sql = `SELECT * FROM routing_measurements${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY item_id, model, id`;
  return db.prepare(sql).all(...params);
}

/** The item labels of one study. */
function listLabels(db, studyId) {
  if (!hasTable(db, 'routing_item_labels')) return [];
  return db.prepare('SELECT * FROM routing_item_labels WHERE study_id = ? ORDER BY item_id').all(studyId);
}

/** Every measurement row ONE study owns, in a stable order. Empty when the table is absent. */
function listStudyMeasurements(db, studyId) {
  if (!hasTable(db, 'routing_measurements')) return [];
  return db.prepare('SELECT * FROM routing_measurements WHERE study_id = ? ORDER BY item_id, model, route, id').all(studyId);
}

/**
 * Write the second-grader agreement onto a study's `grader_json`, keeping
 * the study's own `graders` / `rubric_sha256`. `kappa` is the right-vs-not value (the one
 * `findingGateOf` gates on), `kappa4way` the four-way value, `kappaN` the paired finding count
 * the coverage check reads as `kappa_n`. One transaction on the caller's own handle, so it inherits
 * the store's 5 s busy timeout.
 *
 * @param {import('better-sqlite3').Database} db a writable handle from `openStore`
 * @param {{studyId:string, kappa:number|null, kappa4way:number|null, kappaN:number}} args
 * @returns {object} the updated study row
 */
function setGraderKappa(db, { studyId, kappa, kappa4way, kappaN } = {}) {
  assertHandle(db, 'setGraderKappa');
  if (isReadonly(db)) throw new StoreError('setGraderKappa: the store handle is read-only', 'readonly');
  if (!hasTable(db, 'routing_studies')) throw new StoreError('setGraderKappa: no routing_studies table', 'no_store');
  const existing = db.prepare('SELECT * FROM routing_studies WHERE id = ?').get(studyId);
  if (!existing) throw new StoreError(`setGraderKappa: no study ${studyId}`, 'unknown_study');
  let prior = {};
  try {
    prior = JSON.parse(existing.grader_json) || {};
  } catch {
    // expected: an unreadable grader_json is rebuilt from empty rather than crashing the write
    prior = {};
  }
  const next = {
    graders: Array.isArray(prior.graders) ? prior.graders : [],
    rubric_sha256: prior.rubric_sha256 === undefined ? null : prior.rubric_sha256,
    kappa: kappa === undefined ? null : kappa,
    kappa_4way: kappa4way === undefined ? null : kappa4way,
    kappa_n: Number.isInteger(kappaN) ? kappaN : 0,
  };
  db.transaction(() => {
    db.prepare('UPDATE routing_studies SET grader_json = ? WHERE id = ?').run(JSON.stringify(next), studyId);
  })();
  return db.prepare('SELECT * FROM routing_studies WHERE id = ?').get(studyId);
}

/**
 * Adjudicate one item (`label --quality ok|gap`): the ONLY thing that moves an item out of
 * `suspect`. The item must already exist in the study, so a typo cannot invent a label.
 *
 * @returns {object} the updated label row
 */
function setLabel(db, { studyId, itemId, quality, note = '', by = ADJUDICATOR } = {}) {
  assertHandle(db, 'setLabel');
  if (isReadonly(db)) throw new StoreError('setLabel: the store handle is read-only', 'readonly');
  if (!LABEL_QUALITIES.includes(quality)) {
    throw new StoreError(`setLabel: quality must be one of ${LABEL_QUALITIES.join('|')}`, 'quality_invalid');
  }
  if (!hasTable(db, 'routing_item_labels')) throw new StoreError('setLabel: no routing_item_labels table', 'no_store');
  const existing = db.prepare('SELECT * FROM routing_item_labels WHERE study_id = ? AND item_id = ?').get(studyId, itemId);
  if (!existing) throw new StoreError(`setLabel: no item ${itemId} in study ${studyId}`, 'unknown_item');
  db.prepare(`UPDATE routing_item_labels
    SET label_quality = ?, reason = ?, adjudicated_by = ?, adjudicated_at = datetime('now')
    WHERE study_id = ? AND item_id = ?`).run(quality, note, by, studyId, itemId);
  return db.prepare('SELECT * FROM routing_item_labels WHERE study_id = ? AND item_id = ?').get(studyId, itemId);
}

module.exports = {
  BUSY_TIMEOUT_MS,
  STUDY_ID_HEX,
  MEASUREMENT_ID_HEX,
  ROUTING_TABLES,
  ADJUDICATOR,
  StoreError,
  RefusalError,
  sha256Hex,
  studyIdFor,
  measurementIdFor,
  openStore,
  hasTable,
  hasRoutingTables,
  importStudy,
  getStudy,
  listStudies,
  listMeasurements,
  listLabels,
  listStudyMeasurements,
  setLabel,
  setGraderKappa,
  agreesWithTruth,
  unanimousWrongByItem,
};
