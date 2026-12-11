'use strict';

// The PURE aggregation
// behind `bin/final-review-report.js --by-cell`. One row per (`pair_key`, `cell`) over the lane-outcome
// ledger, plus a totals row; a row whose `pair_key` or `cell` is NULL falls into ONE `(unrecorded)`
// bucket, so the per-row counts always reconcile to the totals.
//
// PURE. No I/O, no clock, no environment, no database: the caller hands in plain ledger rows and
// receives `{rows, totals}` back. The thin read-only reader lives in `bin/final-review-report.js`.
//
// AGGREGATES ONLY. Nothing here returns a ticket id, a model id or a session id — a lane's identity
// never leaves the ledger read. `pair_key` is a one-way hash (`lib/lane-policy/role-pair.js`) and
// `cell` is `<work_type>/<nature>/<risk>`, so both are safe to print.
//
// NAMING. Like every module under lib/lane-policy/, this file names no model, vendor or product.

const { clopperPearson, BREAKEVEN_DEFAULT } = require('./lead-policy');

/** The takeover triggers that make an economy-led lane a BAD outcome for its lead. CTM must not require
 *  the Memda routing-rules module across projects, so the predicate below is a copy. The two
 *  copies exist to be the SAME list; if one moves, move both. */
const TAKEOVER_TRIGGERS = Object.freeze(['T4', 'T7', 'T8']);
/** A drop the model did NOT cause — a copy of the Memda routing-rules constant. */
const NON_MODEL_DROP_CAUSES = Object.freeze(['owner_cancelled']);
/** The `program_lane_outcomes.label` that means the lane did not deliver. */
const LABEL_NOT_DELIVERED = 'not_delivered';
/** The two lead roles the ledger records on `lead_role`. */
const ROLE_ECONOMY = 'economy';
const ROLE_STRONG = 'strong';
/** The ONE bucket a row with no `pair_key`/`cell` falls into, so totals still reconcile. */
const UNRECORDED = '(unrecorded)';
/** The totals row's own label (never a real pair/cell value). */
const TOTAL = 'TOTAL';

/** A trimmed non-empty string, or ''. Tolerant of a non-string column. */
function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/** True when the ledger row is SETTLED (its landing story is finished). `settled` is 0/1. */
function isSettled(row) {
  return Number(row && row.settled) === 1;
}

/** A finite number, or null (an explicit NULL column is NOT 0 — it is unobserved). */
function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * A bad outcome for a lane's FIRST (economy) lead — a takeover trigger in
 * `TAKEOVER_TRIGGERS`, or a `not_delivered` label whose cause is model-attributed (i.e. not one of the
 * non-model causes). EXACTLY the predicate `packages/agent/memory/routing-rules.js#_isBadOutcome` applies; see
 * the constants above for why it is ported rather than required.
 * @param {object} row a `program_lane_outcomes` row
 * @returns {boolean}
 */
function isBadOutcome(row) {
  const trigger = text(row && row.takeover_trigger);
  if (trigger && TAKEOVER_TRIGGERS.includes(trigger)) return true;
  if (text(row && row.label) === LABEL_NOT_DELIVERED) {
    return !NON_MODEL_DROP_CAUSES.includes(text(row && row.drop_cause));
  }
  return false;
}

/** The mean of a numeric list, or null when it is empty. */
function mean(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * One aggregate row over a group of ledger rows. All counts are computed here, once, so the
 * group rows and the totals row can never drift.
 *
 * `bad` is the definition (`isBadOutcome`) over SETTLED economy-led rows — the population the
 * Memda cell fold calibrates — while `n_economy_led`/`n_strong_led` count every in-scope row by its
 * `lead_role`. `bad_rate` and the exact Clopper–Pearson bounds share the `n_economy_led` denominator.
 *
 * @param {string} pairKey the group's `pair_key` (or `UNRECORDED`)
 * @param {string} cell the group's `cell` (or `UNRECORDED`)
 * @param {object[]} rows
 * @returns {object}
 */
function aggregate(pairKey, cell, rows) {
  const list = Array.isArray(rows) ? rows : [];
  const economyLed = list.filter((row) => text(row && row.lead_role) === ROLE_ECONOMY);
  const strongLed = list.filter((row) => text(row && row.lead_role) === ROLE_STRONG);
  const bad = economyLed.filter((row) => isSettled(row) && isBadOutcome(row)).length;
  const bounds = clopperPearson(bad, economyLed.length);
  const rounds = list.map((row) => finiteOrNull(row && row.review_rounds)).filter((value) => value !== null);
  const escapes = list.reduce((sum, row) => sum + (finiteOrNull(row && row.escapes_7d) || 0), 0);
  return {
    pair_key: pairKey,
    cell,
    n: list.length,
    n_economy_led: economyLed.length,
    n_strong_led: strongLed.length,
    bad,
    bad_rate: economyLed.length ? bad / economyLed.length : null,
    lower95: bounds.lower,
    upper95: bounds.upper,
    breakeven: BREAKEVEN_DEFAULT,
    mean_rounds: mean(rounds),
    escapes,
  };
}

/** Deterministic group order: by (`pair_key`, `cell`), with the `(unrecorded)` bucket LAST. */
function compareGroups(a, b) {
  const aUnrecorded = a.pairKey === UNRECORDED && a.cell === UNRECORDED;
  const bUnrecorded = b.pairKey === UNRECORDED && b.cell === UNRECORDED;
  if (aUnrecorded !== bUnrecorded) return aUnrecorded ? 1 : -1;
  if (a.pairKey !== b.pairKey) return a.pairKey < b.pairKey ? -1 : 1;
  if (a.cell !== b.cell) return a.cell < b.cell ? -1 : 1;
  return 0;
}

/**
 * Fold the in-scope ledger rows into one aggregate row per (`pair_key`, `cell`) plus a
 * totals row. A row with a NULL/blank `pair_key` OR `cell` lands in the single `(unrecorded)` bucket.
 * @param {object[]} rows `program_lane_outcomes` rows
 * @returns {{rows:object[], totals:object}}
 */
function buildCellReport(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const buckets = new Map();
  const bucketFor = (pairKey, cell) => {
    const key = `${pairKey}\u0000${cell}`;
    if (!buckets.has(key)) buckets.set(key, { pairKey, cell, rows: [] });
    return buckets.get(key);
  };
  for (const row of list) {
    const pairKey = text(row && row.pair_key);
    const cell = text(row && row.cell);
    if (pairKey && cell) bucketFor(pairKey, cell).rows.push(row);
    else bucketFor(UNRECORDED, UNRECORDED).rows.push(row);
  }
  const outRows = [...buckets.values()]
    .sort(compareGroups)
    .map((group) => aggregate(group.pairKey, group.cell, group.rows));
  return { rows: outRows, totals: aggregate(TOTAL, TOTAL, list) };
}

/** Fixed-width padding, exactly like `lib/lane-review/report.js#pad`. */
function pad(value, width) {
  const str = String(value);
  return str.length >= width ? `${str} ` : str.padEnd(width);
}

/** A number rendered at 4 decimals, or `n/a` for null/undefined. */
function show(value) {
  if (value === null || value === undefined) return 'n/a';
  return typeof value === 'number' ? value.toFixed(4) : String(value);
}

/**
 * The human table: one line per (pair, cell) then the totals row. Aggregates only — never a ticket
 * id, a model id or a session id.
 * @param {object} report `buildCellReport`'s answer
 * @returns {string}
 */
function renderCellText(report) {
  const source = report && typeof report === 'object' ? report : { rows: [], totals: null };
  const columns = [
    ['pair_key', 16], ['cell', 28], ['n', 5], ['econ', 5], ['strong', 7], ['bad', 5],
    ['badrate', 9], ['lo95', 8], ['up95', 8], ['b', 7], ['rounds', 8], ['escapes', 8],
  ];
  const lines = ['cell report (pair_key x cell)'];
  lines.push(columns.map(([name, width]) => pad(name, width)).join('').trimEnd());
  const rowLine = (row) => [
    pad(row.pair_key, 16), pad(row.cell, 28), pad(row.n, 5), pad(row.n_economy_led, 5),
    pad(row.n_strong_led, 7), pad(row.bad, 5), pad(show(row.bad_rate), 9), pad(show(row.lower95), 8),
    pad(show(row.upper95), 8), pad(row.breakeven.toFixed(2), 7), pad(show(row.mean_rounds), 8), pad(row.escapes, 8),
  ].join('').trimEnd();
  for (const row of source.rows) lines.push(rowLine(row));
  if (source.totals) lines.push(rowLine(source.totals));
  lines.push('aggregates only — no ticket id, model id or session id is printed.');
  return lines.join('\n');
}

module.exports = {
  TAKEOVER_TRIGGERS,
  NON_MODEL_DROP_CAUSES,
  UNRECORDED,
  TOTAL,
  isBadOutcome,
  aggregate,
  buildCellReport,
  renderCellText,
};
