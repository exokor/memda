'use strict';

// The memory-usage report's `effectiveness` section — what the sampled offline judge
// (memory/memory-judge.js) said about the notes memory injection actually showed.
//
// It lives in this SIBLING module rather than in bin/memory-usage-report.js so that file stays far
// below the 1,500-line cap, exactly like lib/memory-report-health.js; the report only
// registers, calls and prints it.
//
// READ-ONLY. The handle is the one the report already opened `{readonly:true}` and this module issues
// plain SELECTs through it. The verdict table is machine-local, so a missing `memory_judgments`
// table (a brain that has not run migration 115, or a fresh fixture) degrades the WHOLE section to
// `{unavailable: 'table_missing'}` — never to zeros, which would read as "the judge found nothing
// wrong" (applied to this section). An EMPTY table is a real reading and returns the
// metric object with `null` ratios, never 0, for the same reason.
//
// Every metric is a SHARE OF WHAT WAS SHOWN, computed over `judge='model'` rows whose
// `injected_at_ms` falls in the report window:
//   precision@shown      = (relevant + ½·partial) / shown_notes
//   precision by rank    = the same, per rank 1..5
//   abstention violation = judged injections where NO shown note was relevant/partial
//   needed=no share      = per-injection rows whose `needed` is 'no'
//   utilization          = used / (relevant + partial)
//   misled               = notes labelled stale_or_wrong AND used
// plus the owner-agreement check: Cohen's κ on `relevance` over the (receipt_id,
// note_id) pairs that carry BOTH a `model` and an `owner` verdict, computed PER judge model id —
// one rater per model, so a drift on one model cannot hide inside a pooled number. Below 30 pairs
// the report prints `uncalibrated: n<30`; below κ = 0.6 it prints `uncalibrated: κ=<value>`.

const MODEL = 'model';
const OWNER = 'owner';
const JUDGE_TABLE = 'memory_judgments';
// The closed relevance vocabulary, in the order the DDL's CHECK lists it (brain/mcp-usage-schema.js).
const RELEVANCE_LABELS = Object.freeze(['relevant', 'partial', 'irrelevant', 'stale_or_wrong']);
// ½·partial: "partial credit for a related-but-not-needed note" (the precision numerator).
const PARTIAL_WEIGHT = 0.5;
// Ranks the report breaks precision out by.
const RANKS = Object.freeze([1, 2, 3, 4, 5]);
// The calibration floor. Fewer than this many owner/model pairs and κ is not evidence yet.
const CALIBRATION_MIN_PAIRS = 30;
const CALIBRATION_MIN_KAPPA = 0.6;
const UNCALIBRATED_SMALL_N = 'uncalibrated: n<30';
// The low-κ banner carries the VALUE, so a reader sees how far from 0.6 the judge is
// rather than a bare threshold.
const UNCALIBRATED_LOW_KAPPA_PREFIX = 'uncalibrated: κ=';

/** A finite number or null — never a falsy 0 standing in for "no data". */
function ratio(numerator, denominator) {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  return numerator / denominator;
}

/** The report's own `tableExists` (bin/memory-usage-report.js) is injected; this is the fallback. */
function defaultTableExists(db, name) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return Boolean(row);
}

/**
 * The precision: the share of shown notes that were relevant, with a partial note counting half.
 * `null` for "nothing was shown", never 0.
 */
function precisionOf(notes) {
  if (notes.length === 0) return null;
  let relevant = 0;
  let partial = 0;
  for (const note of notes) {
    if (note.relevance === 'relevant') relevant += 1;
    else if (note.relevance === 'partial') partial += 1;
  }
  return (relevant + PARTIAL_WEIGHT * partial) / notes.length;
}

/** Utilization: of the notes that bore on the prompt at all, how many did the reply use. */
function utilizationOf(notes) {
  let bearing = 0;
  let used = 0;
  for (const note of notes) {
    if (note.relevance === 'relevant' || note.relevance === 'partial') bearing += 1;
    if (note.usage === 'used') used += 1;
  }
  return ratio(used, bearing);
}

/** Misled: a note the judge called outdated/wrong that the reply STILL acted on. */
function misledOf(notes) {
  let misled = 0;
  for (const note of notes) {
    if (note.relevance === 'stale_or_wrong' && note.usage === 'used') misled += 1;
  }
  return misled;
}

/**
 * The per-injection abstention reading: an injection where NO shown note was relevant or partial is
 * memory spending budget on nothing. `null` when no injection was judged in the window.
 */
function abstentionOf(injections, notesByReceipt) {
  if (injections.length === 0) return null;
  let violations = 0;
  for (const injection of injections) {
    const notes = notesByReceipt.get(injection.receipt_id) || [];
    const anyBearing = notes.some((note) => note.relevance === 'relevant' || note.relevance === 'partial');
    if (!anyBearing) violations += 1;
  }
  return violations / injections.length;
}

/** The share of judged injections the judge said needed no remembered context at all. */
function neededNoShare(injections) {
  if (injections.length === 0) return null;
  let no = 0;
  for (const injection of injections) if (injection.needed === 'no') no += 1;
  return no / injections.length;
}

/**
 * Cohen's κ over the (receipt_id, note_id) pairs that carry BOTH a model and an owner relevance.
 * `po` is the observed agreement, `pe` the agreement expected from the two raters' own marginals over
 * RELEVANCE_LABELS. The degenerate case (both raters used exactly one label, so pe = 1) has no κ —
 * returned as `null`, and the caller marks the section uncalibrated rather than inventing a value.
 */
function cohenKappa(pairs, labels = RELEVANCE_LABELS) {
  const n = pairs.length;
  if (n === 0) return null;
  const modelCounts = new Map();
  const ownerCounts = new Map();
  let agree = 0;
  for (const pair of pairs) {
    modelCounts.set(pair.model, (modelCounts.get(pair.model) || 0) + 1);
    ownerCounts.set(pair.owner, (ownerCounts.get(pair.owner) || 0) + 1);
    if (pair.model === pair.owner) agree += 1;
  }
  const observed = agree / n;
  let expected = 0;
  for (const label of labels) {
    expected += ((modelCounts.get(label) || 0) / n) * ((ownerCounts.get(label) || 0) / n);
  }
  const denominator = 1 - expected;
  if (denominator <= 0) return null;
  return (observed - expected) / denominator;
}

/** The calibration banner: `< 30 pairs`, then `κ < 0.6` (with the value), else a real κ. */
function calibrationStatus(pairs, kappa) {
  if (pairs < CALIBRATION_MIN_PAIRS) return UNCALIBRATED_SMALL_N;
  if (kappa === null || !Number.isFinite(kappa) || kappa < CALIBRATION_MIN_KAPPA) {
    return `${UNCALIBRATED_LOW_KAPPA_PREFIX}${Number.isFinite(kappa) ? kappa.toFixed(3) : 'null'}`;
  }
  return 'calibrated';
}

/**
 * Agreement is computed PER judge model id. The judge is a moving target (a model
 * update is a new rater), so a single pooled κ would mix raters and read a drift as a memory change
 * Rows with no recorded model id group under `null` and sort last.
 *
 * @param {Array<{judge_model:(string|null), model_relevance:string, owner_relevance:string}>} pairRows
 * @returns {Array<{judge_model:(string|null), pairs:number, kappa:(number|null), status:string}>}
 */
function calibrationByJudgeModel(pairRows) {
  const groups = new Map();
  for (const row of pairRows) {
    const key = row.judge_model === null || row.judge_model === undefined || row.judge_model === ''
      ? null : String(row.judge_model);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ model: row.model_relevance, owner: row.owner_relevance });
  }
  const entries = [...groups.entries()].map(([judgeModel, pairs]) => {
    const kappa = cohenKappa(pairs);
    return { judge_model: judgeModel, pairs: pairs.length, kappa, status: calibrationStatus(pairs.length, kappa) };
  });
  entries.sort((a, b) => {
    if (a.judge_model === b.judge_model) return 0;
    if (a.judge_model === null) return 1;
    if (b.judge_model === null) return -1;
    return a.judge_model < b.judge_model ? -1 : 1;
  });
  return entries;
}

/** The per-note metrics for one group of note rows (the whole window, or one job_kind). */
function noteMetrics(notes) {
  return {
    shown_notes: notes.length,
    precision_at_shown: precisionOf(notes),
    utilization: utilizationOf(notes),
    misled: misledOf(notes),
  };
}

/** Does `memory_judgments` carry the `judge_method` column (migration 122)? Never throws. */
function hasJudgeMethodColumn(db) {
  try {
    return db.prepare('PRAGMA table_info(memory_judgments)').all().some((col) => String(col.name) === 'judge_method');
  } catch {
    // REPORT: an absent table is reported by the caller's own probe — no method column here.
    return false;
  }
}

/** One row's judging method, a pre-122 NULL normalizing to the legacy single-call method. */
function methodOf(row) {
  const value = row && row.judge_method;
  return value === null || value === undefined || value === '' ? 'single' : String(value);
}

/**
 * The `effectiveness` section.
 *
 * @param {object} db the report's read-only brain handle
 * @param {string} since the window's first UTC day, `YYYY-MM-DD`
 * @param {object} [deps] `{tableExists}` — the report's own probe, so this cannot drift from it
 * @returns {object} the section, or `{unavailable: 'table_missing'}`
 */
function effectivenessSection(db, since, deps = {}) {
  const tableExists = typeof deps.tableExists === 'function' ? deps.tableExists : defaultTableExists;
  if (!tableExists(db, JUDGE_TABLE)) return { unavailable: 'table_missing' };
  const sinceMs = Date.parse(`${since}T00:00:00Z`);
  const from = Number.isFinite(sinceMs) ? sinceMs : 0;
  // Read the judging method too (a pre-122 brain simply has no column), so the section can split
  // the agentic judge from the single-call judge instead of pooling them.
  const methodCol = hasJudgeMethodColumn(db) ? ', judge_method' : '';

  const noteRows = db.prepare(`
    SELECT receipt_id, note_id, relevance, usage, rank, job_kind${methodCol}
      FROM memory_judgments
     WHERE judge = ? AND note_id != '' AND injected_at_ms >= ?
  `).all(MODEL, from);
  const injectionRows = db.prepare(`
    SELECT receipt_id, needed, job_kind
      FROM memory_judgments
     WHERE judge = ? AND note_id = '' AND injected_at_ms >= ?
  `).all(MODEL, from);
  const modelRows = db.prepare(`
    SELECT DISTINCT judge_model, rubric_version
      FROM memory_judgments
     WHERE judge = ? AND injected_at_ms >= ?
  `).all(MODEL, from);
  // The calibration join: one row per (receipt, note) carrying BOTH verdicts, plus the MODEL row's
  // judge model id so agreement is grouped per rater. Restricted to the window on the
  // MODEL side, so "calibrated" always describes judgments the metrics above also counted.
  const pairRows = db.prepare(`
    SELECT m.judge_model AS judge_model,
           m.relevance AS model_relevance, o.relevance AS owner_relevance
      FROM memory_judgments m
      JOIN memory_judgments o
        ON o.receipt_id = m.receipt_id AND o.note_id = m.note_id AND o.judge = ?
     WHERE m.judge = ? AND m.note_id != '' AND m.injected_at_ms >= ?
       AND m.relevance IS NOT NULL AND o.relevance IS NOT NULL
  `).all(OWNER, MODEL, from);

  const notesByReceipt = new Map();
  for (const row of noteRows) {
    const key = String(row.receipt_id);
    if (!notesByReceipt.has(key)) notesByReceipt.set(key, []);
    notesByReceipt.get(key).push({ relevance: row.relevance, usage: row.usage, rank: row.rank });
  }

  const byRank = RANKS.map((rank) => {
    const notes = noteRows.filter((row) => Number(row.rank) === rank);
    return { rank, notes: notes.length, precision: precisionOf(notes) };
  });

  const kinds = new Map();
  for (const row of noteRows) {
    const kind = row.job_kind === null || row.job_kind === undefined || row.job_kind === ''
      ? 'unspecified' : String(row.job_kind);
    if (!kinds.has(kind)) kinds.set(kind, { kind, notes: [], injections: 0, misled: 0 });
    kinds.get(kind).notes.push({ relevance: row.relevance, usage: row.usage, rank: row.rank });
  }
  for (const row of injectionRows) {
    const kind = row.job_kind === null || row.job_kind === undefined || row.job_kind === ''
      ? 'unspecified' : String(row.job_kind);
    if (!kinds.has(kind)) kinds.set(kind, { kind, notes: [], injections: 0, misled: 0 });
    kinds.get(kind).injections += 1;
  }

  const misled = misledOf(noteRows);

  // The per-method breakdown — one row per judging method, so the agentic judge's numbers are read
  // on their own and never pooled with the single-call judge's.
  const byMethod = new Map();
  for (const row of noteRows) {
    const method = methodOf(row);
    if (!byMethod.has(method)) byMethod.set(method, []);
    byMethod.get(method).push(row);
  }
  const byJudgeMethod = [...byMethod.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([method, notes]) => ({ judge_method: method, ...noteMetrics(notes) }));

  return {
    source: 'brain',
    since,
    judged_injections: injectionRows.length,
    shown_notes: noteRows.length,
    precision_at_shown: precisionOf(noteRows),
    precision_by_rank: byRank,
    // per-method rows (agentic vs single), never pooled.
    by_judge_method: byJudgeMethod,
    abstention_violation: abstentionOf(injectionRows, notesByReceipt),
    needed_no_share: neededNoShare(injectionRows),
    utilization: utilizationOf(noteRows),
    misled,
    misled_share: ratio(misled, noteRows.length),
    by_job_kind: [...kinds.values()].sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)).map((group) => ({
      job_kind: group.kind,
      judged_injections: group.injections,
      ...noteMetrics(group.notes),
    })),
    judge_models: [...new Set(modelRows.map((row) => row.judge_model).filter((value) => value !== null && value !== undefined))].sort(),
    rubric_versions: [...new Set(modelRows.map((row) => Number(row.rubric_version)).filter((value) => Number.isFinite(value)))].sort((a, b) => a - b),
    // Owner agreement, PER judge model id — n pairs, κ and the calibration banner for each.
    calibration: {
      by_judge_model: calibrationByJudgeModel(pairRows),
    },
  };
}

// ── the TEXT renderer ─────────────────────────────────────────────────────────────────────────────
// The `## effectiveness` block used to be spelled inline in bin/memory-usage-report.js's renderText,
// which is a ratcheted function (lint:file-size) whose own-line budget the inline block pushed over.
// It is a self-contained printer, so it moves here with the section it prints; renderText now calls
// this and pushes the returned lines. The two primitives it needs from the report — the
// `not recorded` label and `formatTable` — are passed in, so the module stays free of bin internals
// and the output is byte-identical to the inline block it replaces.
//
// Ratios render through `notRecorded` so "the judge has not run / nothing was shown" is never printed
// as a 0 that reads like a perfect score. An `{unavailable}` section degrades to a single line.
function renderEffectiveness(section, { NOT_RECORDED, formatTable } = {}) {
  const notRecorded = (value) => (value === null || value === undefined ? NOT_RECORDED : value);
  const pct = (value) => (value === null || value === undefined ? NOT_RECORDED : `${(value * 100).toFixed(1)}%`);
  if (section.unavailable) return [`  unavailable: ${section.unavailable}`];
  const out = [];
  out.push(`  since ${section.since}`);
  out.push(`  judged injections: ${section.judged_injections} shown notes: ${section.shown_notes}`);
  out.push(`  precision@shown: ${pct(section.precision_at_shown)}`);
  out.push(`  precision by rank: ${section.precision_by_rank.map((row) => `r${row.rank}=${row.notes ? pct(row.precision) : NOT_RECORDED}`).join(' ')}`);
  out.push(`  abstention violation: ${pct(section.abstention_violation)}`);
  out.push(`  needed=no share: ${pct(section.needed_no_share)}`);
  out.push(`  utilization: ${pct(section.utilization)}`);
  out.push(`  misled (stale_or_wrong + used): ${section.misled} (${pct(section.misled_share)})`);
  // One line per judging method, so the agentic judge's precision is never pooled with single-call.
  for (const row of section.by_judge_method || []) {
    out.push(`  method ${row.judge_method}: precision@shown ${row.shown_notes ? pct(row.precision_at_shown) : NOT_RECORDED} over ${row.shown_notes} shown notes`);
  }
  out.push(`  judge models: ${section.judge_models.length ? section.judge_models.join(', ') : NOT_RECORDED}`);
  out.push(`  rubric versions: ${section.rubric_versions.length ? section.rubric_versions.join(', ') : NOT_RECORDED}`);
  // One line per judge model id, so a judge drift is visible on the model that drifted.
  if (!section.calibration.by_judge_model.length) {
    out.push(`  owner agreement: ${NOT_RECORDED}`);
  } else {
    for (const entry of section.calibration.by_judge_model) {
      const label = entry.judge_model === null ? 'unknown' : entry.judge_model;
      const kappa = entry.kappa === null || entry.kappa === undefined ? NOT_RECORDED : entry.kappa.toFixed(3);
      out.push(`  owner agreement [${label}]: ${kappa} over ${entry.pairs} pairs — ${entry.status}`);
    }
  }
  if (section.by_job_kind.length) {
    out.push('  by job_kind:');
    out.push(formatTable(['job_kind', 'injections', 'shown_notes', 'precision@shown', 'utilization', 'misled'],
      section.by_job_kind.map((row) => [
        row.job_kind, row.judged_injections, row.shown_notes,
        row.precision_at_shown === null ? NOT_RECORDED : pct(row.precision_at_shown),
        row.utilization === null ? NOT_RECORDED : pct(row.utilization),
        row.misled,
      ])));
  }
  return out;
}

module.exports = {
  MODEL,
  OWNER,
  JUDGE_TABLE,
  RELEVANCE_LABELS,
  PARTIAL_WEIGHT,
  RANKS,
  CALIBRATION_MIN_PAIRS,
  CALIBRATION_MIN_KAPPA,
  UNCALIBRATED_SMALL_N,
  UNCALIBRATED_LOW_KAPPA_PREFIX,
  ratio,
  precisionOf,
  utilizationOf,
  misledOf,
  cohenKappa,
  calibrationStatus,
  calibrationByJudgeModel,
  effectivenessSection,
  renderEffectiveness,
};
