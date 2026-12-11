'use strict';

// The
// `plan_telemetry` section of `bin/memory-usage-report.js` — how the retrieval planner's turns
// came out, and how the 10% holdout compares with them.
//
// WHY ITS OWN MODULE. `renderText` in `bin/memory-usage-report.js` is a BUDGETED function
// (tools/file-size-lint.js's oss function-size export view: 200 own-lines, and the report file is close
// to its own ceilings), so the query, the aggregation and the printer live here beside the other
// satellite sections (`lib/memory-report-health.js`, `lib/memory-report-effectiveness.js`,
// `lib/memory-report-fact-graph.js`). The report registers, calls and prints it; nothing else changes.
//
// WHAT IT READS. CTM's injection LEDGER — `memory_injections` in CTM's task-manager.db (the firehose
// domain; written by packages/ctm/lib/storage/memory-injections-store.js) — strictly read-only,
// through the handle the report already opened `{readonly: true}`. It selects the closed plan-outcome
// code, `planner_ms` and `arm`, and nothing else: the ledger is text-free by design and this module
// adds no text of its own (no query, prompt, note id, session id or path is read or printed).
//
// HOLDout vs non-holdout. A holdout turn delivers today's LEXICAL notes in its `arm='inject'`
// row, and records the planner's own R ids (ids only) in a SIBLING `arm='shadow'` row — the store
// writes both from the one admitted recall payload, so a `arm='shadow'` row IS a holdout turn and
// `inject_rows - shadow_rows` is the non-holdout turn count.
//
// MISSING IS NOT ZERO. A CTM that has not run v85 has no `plan_outcome` column at all, so the section
// degrades to `{unavailable: 'plan_columns_missing'}` rather than printing zeros; a ledger file that is
// absent or unreadable is `{unavailable: 'missing'}` / `{unavailable: 'open_failed'}`, exactly like
// every other section with no source.

// The report's own nearest-rank percentile pair, reused so this section's p50/p95 cannot drift from the
// `injection_cost` numbers printed beside it.
const { percentiles } = require('../lib/memory-report-health');

const LEDGER_TABLE = 'memory_injections';
const PLAN_OUTCOME_COLUMN = 'plan_outcome';
const PLANNER_MS_COLUMN = 'planner_ms';
const ARM_INJECT = 'inject';
const ARM_SHADOW = 'shadow';
// The bucket a NULL plan_outcome falls in. A row written before v85 — or by a caller that sent no plan
// telemetry — has no outcome, and that is a reading: it is counted under this literal, never dropped
// and never mistaken for a real code.
const NO_PLAN_OUTCOME = '(none)';
// A ceiling on the read. The ledger prunes rows older than its own 90-day retention window on every
// write, so this is far above a real window; the NEWEST rows are the ones kept (`ORDER BY at_ms DESC`),
// and the section says `truncated` when the cap bites.
const MAX_ROWS = 50000;

/** The column names of `table`, as a Set. */
function _columnSet(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

/**
 * The `plan_telemetry` section. `db` is the report's own open read-only handle (or null), `tableExists`
 * the report's own probe. Never throws on a missing ledger or a pre-v85 schema — those are the closed
 * `{unavailable}` shapes; a genuine SQL failure propagates to the report's `withSource`, which reports
 * the ONE section degraded and never loses the report.
 *
 * `planner_ms` percentiles are per ROW, like the `rows` count beside them: a holdout turn therefore
 * contributes its timing on both its delivered row and its shadow sibling. The distribution and the
 * count describe the same rows on purpose, so neither can be read against the other's set.
 */
function planSection(db, { tableExists } = {}) {
  if (!db || typeof db.prepare !== 'function') return { unavailable: 'missing' };
  if (typeof tableExists !== 'function' || !tableExists(db, LEDGER_TABLE)) return { unavailable: 'table_missing' };
  if (!_columnSet(db, LEDGER_TABLE).has(PLAN_OUTCOME_COLUMN)) return { unavailable: 'plan_columns_missing' };
  const rows = db.prepare(
    `SELECT ${PLAN_OUTCOME_COLUMN} AS outcome, arm AS arm, ${PLANNER_MS_COLUMN} AS planner_ms
       FROM ${LEDGER_TABLE}
      ORDER BY at_ms DESC
      LIMIT ?`,
  ).all(MAX_ROWS + 1);
  const truncated = rows.length > MAX_ROWS;
  const kept = truncated ? rows.slice(0, MAX_ROWS) : rows;
  const arms = { [ARM_INJECT]: 0, [ARM_SHADOW]: 0 };
  const byOutcome = new Map();
  let planRows = 0;
  for (const row of kept) {
    const named = typeof row.outcome === 'string' && row.outcome;
    const outcome = named || NO_PLAN_OUTCOME;
    arms[row.arm === ARM_SHADOW ? ARM_SHADOW : ARM_INJECT] += 1;
    if (named) planRows += 1;
    let entry = byOutcome.get(outcome);
    if (!entry) {
      entry = { outcome, rows: 0, ms: [] };
      byOutcome.set(outcome, entry);
    }
    entry.rows += 1;
    if (Number.isFinite(row.planner_ms)) entry.ms.push(row.planner_ms);
  }
  return {
    table: LEDGER_TABLE,
    truncated,
    counts: {
      rows_total: kept.length,
      inject_rows: arms[ARM_INJECT],
      shadow_rows: arms[ARM_SHADOW],
      holdout_turns: arms[ARM_SHADOW],
      non_holdout_turns: arms[ARM_INJECT] - arms[ARM_SHADOW],
      plan_rows: planRows,
      no_plan_rows: kept.length - planRows,
    },
    by_outcome: [...byOutcome.values()]
      .sort((a, b) => (b.rows - a.rows) || a.outcome.localeCompare(b.outcome))
      .map((entry) => ({ outcome: entry.outcome, rows: entry.rows, planner_ms: percentiles(entry.ms) })),
  };
}

/**
 * The section's printer. The report's `renderText` calls it through ONE `out.push(...)`, so renderText
 * stays inside its own-line budget. Output: the row/plan summary, the holdout split, then one table row
 * per plan outcome with its count and p50/p95 `planner_ms`.
 */
function renderPlanSection(section, { NOT_RECORDED, formatTable } = {}) {
  if (!section || section.unavailable) return [`  unavailable: ${section ? section.unavailable : 'missing'}`];
  const out = [];
  const counts = section.counts;
  // `ms` is a `{p50, p95}` pair (both null for an empty set, from the report's own `percentiles`) —
  // never 0, which would read as "the planner took no time" instead of "nothing was measured".
  const pair = (ms) => (ms === null || ms === undefined || ms.p50 === null || ms.p50 === undefined
    ? NOT_RECORDED
    : `${ms.p50}/${ms.p95}`);
  out.push(`  rows ${counts.rows_total}${section.truncated ? ' (truncated)' : ''}: `
    + `with_plan=${counts.plan_rows} no_plan=${counts.no_plan_rows}`);
  out.push(`  holdout: shadow_rows=${counts.holdout_turns} non_holdout_rows=${counts.non_holdout_turns}`);
  out.push('  by plan_outcome:');
  out.push(formatTable(['plan_outcome', 'rows', 'planner_ms p50/p95'],
    section.by_outcome.map((row) => [row.outcome, row.rows, pair(row.planner_ms)])));
  return out;
}

module.exports = {
  LEDGER_TABLE,
  PLAN_OUTCOME_COLUMN,
  PLANNER_MS_COLUMN,
  ARM_INJECT,
  ARM_SHADOW,
  NO_PLAN_OUTCOME,
  MAX_ROWS,
  planSection,
  renderPlanSection,
};
