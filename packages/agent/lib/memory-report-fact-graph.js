'use strict';

// (fact-graph usage section of bin/memory-usage-report.js): what Memda's extracted knowledge
// facts COST and how much they are USED, as five counts so a later decision about extraction can rest
// on numbers instead of impressions. This is a READ-ONLY developer report; nothing here writes.
//
// This module owns the section's assembly, its text rendering and the two non-canonical-store reads
// (`knowledge_recall` and `model_usage_ledger`). The three reads on the `knowledge` table stay in
// bin/memory-usage-report.js — tests/knowledge-read-bounds.test.js confines raw SQL against that table
// to the storage layer and bin/ — and their rows are passed in through `facts`. Windows are computed
// here (`factGraphWindows`) so the bin file's WHERE-clause bound and the day series cannot drift.
//
// MISSING OR EMPTY IS ZERO, NEVER AN ERROR (the section's contract, unlike the other sections' `null` /
// `{unavailable}`): a brain with no `knowledge_recall` rows, no extraction ledger rows, or no facts
// added answers 0 / []. Only a `knowledge` table that does not exist at all is distinguished — its
// per-method list and its 14-day series are `[]` (there is no corpus to bucket), and its scalars are 0.
//
// Output contains COUNTS ONLY. No subject/predicate/object text, no session ids — the same rule the
// rest of the report follows.

// The two windows the section reports. Both are count-of-days windows ENDING WITH TODAY: a 30-day
// window is today plus the 29 days before it, a 14-day window is today plus the 13 before it.
const RECALL_WINDOW_DAYS = 30;
const EXTRACTION_WINDOW_DAYS = 30;
const ADDED_WINDOW_DAYS = 14;

// The ledger `feature` the extraction pass writes (brain/knowledge-stats.js:13, extraction/indexer.js).
const EXTRACTION_FEATURE = 'knowledge-extraction';

/** The UTC day `daysBefore` before `nowMs`, as YYYY-MM-DD. */
function utcDay(nowMs, daysBefore) {
  const day = new Date(nowMs);
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() - daysBefore);
  return day.toISOString().slice(0, 10);
}

/**
 * The section's windows, derived from ONE injectable "now" so a test can pin every day.
 * `recallSince` / `extractionSince` are SQLite `datetime()`-shaped lower bounds (the shape
 * `knowledge_recall.ts` and `model_usage_ledger.occurred_at` are written in); `addedDays` is the
 * 14-day series oldest-first, ending with today, and `addedStartDay` is its first entry — the bound the
 * bin file's `knowledge` query uses.
 */
function factGraphWindows(nowMs = Date.now()) {
  const now = Number.isFinite(nowMs) ? Number(nowMs) : Date.now();
  const addedDays = [];
  for (let offset = ADDED_WINDOW_DAYS - 1; offset >= 0; offset -= 1) addedDays.push(utcDay(now, offset));
  return {
    recallSince: `${utcDay(now, RECALL_WINDOW_DAYS - 1)} 00:00:00`,
    extractionSince: `${utcDay(now, EXTRACTION_WINDOW_DAYS - 1)} 00:00:00`,
    addedStartDay: addedDays[0],
    addedDays,
  };
}

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Build the `fact_graph` section. `deps`:
 *   tableExists  the report's own probe (passed in so this module cannot drift from it)
 *   windows      `factGraphWindows(nowMs)` — computed by the caller from the report's own "now"
 *   facts        the bin file's three `knowledge` reads: `{ available, activeByMethod, confirmedMoreThanOnce, addedByDay }`,
 *                with `available: false` when the brain has no `knowledge` table
 * `db` is the read-only handle the report already opened. Never throws for a missing table: the missing
 * piece is 0 / [].
 */
function factGraphSection(db, deps = {}) {
  const { tableExists, windows, facts } = deps;
  const hasTable = typeof tableExists === 'function';
  const hasFacts = Boolean(facts && facts.available);

  const activeByMethod = hasFacts
    ? (facts.activeByMethod || []).map((row) => ({
      extraction_method: row.extraction_method === null || row.extraction_method === undefined
        ? null
        : String(row.extraction_method),
      count: count(row.n),
    }))
    : [];

  const recall30d = { events: 0, distinct_facts: 0, used_sum: 0, by_surface: [] };
  if (hasTable && tableExists(db, 'knowledge_recall')) {
    const totals = db.prepare(`
      SELECT COUNT(*) AS events,
             COUNT(DISTINCT knowledge_id) AS distinct_facts,
             COALESCE(SUM(used = 1), 0) AS used_sum
        FROM knowledge_recall
       WHERE ts >= ?
    `).get(windows.recallSince);
    recall30d.events = count(totals && totals.events);
    recall30d.distinct_facts = count(totals && totals.distinct_facts);
    recall30d.used_sum = count(totals && totals.used_sum);
    recall30d.by_surface = db.prepare(`
      SELECT surface AS surface, COUNT(*) AS events, COALESCE(SUM(used = 1), 0) AS used_sum
        FROM knowledge_recall
       WHERE ts >= ?
       GROUP BY 1
       ORDER BY events DESC, surface
    `).all(windows.recallSince).map((row) => ({
      surface: row.surface === null || row.surface === undefined ? '' : String(row.surface),
      events: count(row.events),
      used_sum: count(row.used_sum),
    }));
  }

  const extraction30d = { calls: 0, input_tokens: 0, output_tokens: 0 };
  if (hasTable && tableExists(db, 'model_usage_ledger')) {
    const row = db.prepare(`
      SELECT COUNT(*) AS calls,
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens
        FROM model_usage_ledger
       WHERE feature = ? AND occurred_at >= ?
    `).get(EXTRACTION_FEATURE, windows.extractionSince);
    extraction30d.calls = count(row && row.calls);
    extraction30d.input_tokens = count(row && row.input_tokens);
    extraction30d.output_tokens = count(row && row.output_tokens);
  }

  const perDay = new Map((hasFacts ? facts.addedByDay || [] : [])
    .map((row) => [String(row.day), count(row.added)]));
  const addedPerDay14d = hasFacts
    ? windows.addedDays.map((day) => ({ day, added: perDay.get(day) || 0 }))
    : [];

  return {
    active_by_method: activeByMethod,
    confirmed_more_than_once: hasFacts ? count(facts.confirmedMoreThanOnce) : 0,
    recall_30d: recall30d,
    extraction_30d: extraction30d,
    added_per_day_14d: addedPerDay14d,
  };
}

// The section's text printer, kept beside the section (and out of the ratcheted renderText) the same
// way lib/memory-report-effectiveness.js's printer is. Returns the lines renderText pushes — including
// the `unavailable` line, so the report's own render block is a single dispatch.
function renderFactGraph(section, deps = {}) {
  const { formatTable } = deps;
  if (section.unavailable) return [`  unavailable: ${section.unavailable}`];
  const out = [];
  out.push('  active by method:');
  out.push(...(section.active_by_method.length
    ? formatTable(['extraction_method', 'count'],
      section.active_by_method.map((row) => [row.extraction_method, row.count])).split('\n')
      .map((line) => `    ${line}`)
    : ['    (none)']));
  out.push(`  confirmed more than once: ${section.confirmed_more_than_once}`);
  out.push(`  recall 30d: events=${section.recall_30d.events} `
    + `distinct_facts=${section.recall_30d.distinct_facts} used_sum=${section.recall_30d.used_sum}`);
  out.push('  recall 30d by surface:');
  out.push(...(section.recall_30d.by_surface.length
    ? formatTable(['surface', 'events', 'used_sum'],
      section.recall_30d.by_surface.map((row) => [row.surface, row.events, row.used_sum])).split('\n')
      .map((line) => `    ${line}`)
    : ['    (none)']));
  out.push(`  extraction 30d: calls=${section.extraction_30d.calls} `
    + `input_tokens=${section.extraction_30d.input_tokens} output_tokens=${section.extraction_30d.output_tokens}`);
  out.push(`  added per day (14d): ${section.added_per_day_14d.length
    ? section.added_per_day_14d.map((row) => `${row.day}=${row.added}`).join(' ')
    : '(none)'}`);
  return out;
}

module.exports = {
  factGraphSection,
  renderFactGraph,
  factGraphWindows,
  RECALL_WINDOW_DAYS,
  EXTRACTION_WINDOW_DAYS,
  ADDED_WINDOW_DAYS,
};
