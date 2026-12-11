'use strict';

// The helper-rules record's ONLY
// writer. The four write ops are registered as CUSTOM_BRAIN_CALLS (loops/brain-custom-writes.js)
// and whitelisted (brain/owner-call-whitelist.js), so every caller reaches them through
// brainWrite(method, ...) — the loop holds a read-write brain, the scheduler worker routes the
// same call to the brain owner. This module takes the handle as its first argument and never
// requires '../../brain' at module top, so a test can hand it a temp database.
//
// The reads (readCellState / readCell / readTrailingOutcomes / listCells) are synchronous and
// pure-ish: they never create the tables and never throw — a missing table (a brain built
// before migration 100) reads as 'on', the same fail-open default lib/helper-rules/cell-state.js
// uses, so nothing that consults a cell can be broken by the record's absence.

const { LABEL_VERSION, delegateFactsFromPayload, labelDelegate, labelFromFacts, landedOf } = require('./label');
const {
  EXPLORE_OPEN_TTL_MS,
  REASONS,
  EXPLORE_DEMOTION_REASONS,
  WINDOW,
  evaluateCell,
} = require('./evaluate');
// The kv watermark migration 101 seeds (`helper_rules.relabelled_to`). lib/ -> brain/ is a
// leaf-to-leaf edge: helper-rules-schema.js requires nothing, so there is no cycle.
const { RELABELLED_TO_KEY } = require('../../brain/helper-rules-schema');
// The one harness -> agent table, shared with llm/worker-mcp-routing.js.
const { agentFilterOf } = require('../harness-agent');
// The deterministic program verdict. This module imports nothing from the
// store (dependency lint), so the edge is one-way.
const { programVerdict, PV_VERSION } = require('./program-verdict');
const { boolFlag } = require('../env-flags');

// Default ON in source; `MEMDA_HELPER_PROGRAM_VERDICT=0` turns both the verdict
// writes and the abstain escalation off. Registered here (the first reader) and read per call, so a
// test can toggle process.env between cases. Same registerFlag shape context-builder.js uses.
require('../env-flags').registerFlag('MEMDA_HELPER_PROGRAM_VERDICT', {
  kind: 'bool',
  default: true,
  desc: 'Write a deterministic program verdict_json on every delegate row and escalate its '
    + 'abstain rows to the pinned grader under a daily cap. Default ON.',
});
const programVerdictOn = () => boolFlag('MEMDA_HELPER_PROGRAM_VERDICT', true);

const CELL_STATES = Object.freeze(['on', 'off', 'probe']);
// `delegate` joins the two precedence kinds -- one row per launch, keyed
// `delegate|<task_class>|<route>:<model>`.
const KIND_BY_PREFIX = Object.freeze({ 'wait-watch': 'wait-watch', explore: 'explore', delegate: 'delegate' });
const DEFAULT_LEAD_BURST_USD = 0.46; // mirrors brain/helper-rules-schema.js's lead_burst_usd seed
const LEAD_BURST_USD_KEY = 'helper_rules.lead_burst_usd';

function kindFromCellKey(cellKey) {
  const prefix = String(cellKey || '').split('|')[0];
  return KIND_BY_PREFIX[prefix] || 'wait-watch';
}

// --- facts plumbing -------------------------------------------------------

/** The row's stored facts object, or null. Never throws: unreadable facts are "no facts". */
function _parseFacts(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // HANDLE: a row whose facts_json cannot be parsed carries no observed inputs -- it stays as
    // stored and is never re-labelled or counted as measured.
    return null;
  }
}

/** `recordOutcome` accepts the facts as an object or as the JSON string the hook sends. */
function _factsJsonOf(outcome) {
  const raw = outcome.facts_json;
  if (raw == null) return null;
  if (typeof raw === 'string') return raw === '' ? null : raw;
  if (typeof raw === 'object') return JSON.stringify(raw);
  return null;
}

/** The incoming facts fill nulls in the stored ones -- they never blank a known value. */
function _nonNullEntries(facts) {
  const out = {};
  if (!facts || typeof facts !== 'object') return out;
  for (const [key, value] of Object.entries(facts)) {
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

function _toMs(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (!text) return null;
  // SQLite's datetime('now') writes 'YYYY-MM-DD HH:MM:SS' in UTC -- Date.parse reads that as local.
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(' ', 'T')}Z` : text;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** The delegate row's wall-clock report time (label.js keeps the same arithmetic for explore rows). */
function _secondsBetween(openedAt, terminalAt) {
  return Number.isFinite(openedAt) && Number.isFinite(terminalAt) ? (terminalAt - openedAt) / 1000 : null;
}

// --- watcher spend from the usage ledger -------------------------------

// The one feature string the CTM watcher writes (worker-wait-watcher.js WATCH_FEATURE) and the
// ledger's window tail: a tick that started inside the window can be journaled a little after the
// last outcome row was written.
const WATCHER_LEDGER_FEATURE = 'lead-wait-watch';
const WATCHER_USD_TAIL_MS = 10 * 60 * 1000;

/** SQLite's `datetime('now')` text form (UTC, no milliseconds) for a comparison against occurred_at. */
function _sqliteUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * The watcher spend the cell's trailing window accrued, read from `model_usage_ledger` — the
 * table the ticks already write (`feature='lead-wait-watch'`; one column stores the watched worker's
 * ctm_session_id as `session_id`; the same id rides every outcome row as `worker_id`).
 * The window is the union of the rows' own created_at bounds plus WATCHER_USD_TAIL_MS.
 * @returns {{usd:number, rows:number}|null} null when the window names no worker, or no ledger row matched
 */
function readWatcherUsd(d, outcomes) {
  if (!d || typeof d.prepare !== 'function') return null;
  const rows = Array.isArray(outcomes) ? outcomes : [];
  const workerIds = [...new Set(rows.map((row) => (row && row.worker_id != null ? String(row.worker_id) : '')).filter(Boolean))];
  if (!workerIds.length) return null;
  const times = rows.map((row) => _toMs(row && row.created_at)).filter((ms) => ms !== null);
  if (!times.length) return null;
  try {
    const placeholders = workerIds.map(() => '?').join(', ');
    const row = d.prepare(`
      SELECT SUM(cost_usd) AS usd, COUNT(*) AS n FROM model_usage_ledger
       WHERE feature = ? AND session_id IN (${placeholders}) AND occurred_at >= ? AND occurred_at <= ?
    `).get(WATCHER_LEDGER_FEATURE, ...workerIds, _sqliteUtc(Math.min(...times)), _sqliteUtc(Math.max(...times) + WATCHER_USD_TAIL_MS));
    const matched = Number(row && row.n) || 0;
    if (matched <= 0) return null;
    return { usd: Number(row.usd) || 0, rows: matched };
  } catch {
    // expected: a brain predating model_usage_ledger has no watcher spend to read — the metric stays null
    return null;
  }
}

function _readKv(d, key) {
  try {
    const row = d.prepare('SELECT value FROM kv_store WHERE key = ?').get(String(key));
    return row ? row.value : null;
  } catch {
    // expected: kv_store is absent on a bare test handle -- no watermark means "never relabelled"
    return null;
  }
}

function _writeKv(d, key, value) {
  d.prepare(`
    INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(String(key), String(value));
}

/** The label version the one-time relabel/recovery pass has already run for; 0 when unknown. */
function readRelabelledTo(d) {
  const value = Number.parseInt(_readKv(d, RELABELLED_TO_KEY), 10);
  return Number.isFinite(value) ? value : 0;
}

/**
 * How many of one cell's explore rows carry no measurement -- rows whose facts derive
 * `unmeasured`, plus rows with no facts at all that are no longer open (a row that never
 * produced observable inputs can never be a closed hand-off or fallback).
 */
function _unmeasuredCount(d, cellKey) {
  const rows = d.prepare(`
    SELECT decision, facts_json FROM helper_outcomes WHERE cell_key = ? AND kind = 'explore'
  `).all(String(cellKey));
  let count = 0;
  for (const row of rows) {
    const facts = _parseFacts(row.facts_json);
    if (facts) {
      if (labelFromFacts('explore', facts).decision === 'unmeasured') count += 1;
    } else if (row.decision !== 'open') {
      count += 1;
    }
  }
  return count;
}

// --- reads -------------------------------------------------------------------------

/** `helper_rule_cells` row, or null. Never throws (a missing table is "no row"). */
function readCell(d, cellKey) {
  if (!d || typeof d.prepare !== 'function') return null;
  try {
    return d.prepare('SELECT * FROM helper_rule_cells WHERE cell_key = ?').get(String(cellKey)) || null;
  } catch {
    // expected: helper_rule_cells is absent until migration 100 runs — no row means 'on'
    return null;
  }
}

/**
 * The one reader callers gate on. A missing table, a missing row, an unparsable state or any
 * read error is 'on' (fail-open); a user veto is always 'off'.
 * @returns {'on'|'off'|'probe'}
 */
function readCellState(d, cellKey) {
  const row = readCell(d, cellKey);
  if (!row) return 'on';
  if (Number(row.user_veto) === 1) return 'off';
  const state = typeof row.state === 'string' ? row.state.trim() : '';
  return CELL_STATES.includes(state) ? state : 'on';
}

/** The trailing window of a cell's outcomes, most recent first. Never throws. */
function readTrailingOutcomes(d, cellKey, limit = WINDOW) {
  if (!d || typeof d.prepare !== 'function') return [];
  const count = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : WINDOW;
  try {
    return d.prepare('SELECT * FROM helper_outcomes WHERE cell_key = ? ORDER BY seq DESC LIMIT ?')
      .all(String(cellKey), count) || [];
  } catch {
    // expected: helper_outcomes is absent until migration 100 runs — an empty window changes nothing
    return [];
  }
}

/** Every cell row (the panel and the daily tick enumerate from here). Never throws. */
function listCells(d) {
  if (!d || typeof d.prepare !== 'function') return [];
  try {
    return d.prepare('SELECT * FROM helper_rule_cells ORDER BY cell_key').all() || [];
  } catch {
    // expected: helper_rule_cells is absent until migration 100 runs — no cells yet
    return [];
  }
}

/** The census measurement, falling back to the seeded value when the row is missing. */
function readLeadBurstUsd(d) {
  try {
    const row = d.prepare("SELECT value FROM kv_store WHERE key = ?").get(LEAD_BURST_USD_KEY);
    const value = Number.parseFloat(row?.value);
    return Number.isFinite(value) ? value : DEFAULT_LEAD_BURST_USD;
  } catch {
    // expected: kv_store is absent on a bare test handle — the seeded default is the contract value
    return DEFAULT_LEAD_BURST_USD;
  }
}

// --- the evaluator seam ------------------------------------------------------------

/**
 * Evaluate one cell and persist the verdict. Writes `helper_rule_cells` (state, metrics,
 * timestamps) and, ONLY when the state changed, one `helper_rule_events` row.
 * @returns {{cell_key:string, state:string, changed:boolean}}
 */
function evaluateAndApply(d, cellKey) {
  const key = String(cellKey);
  const stored = readCell(d, key);
  const cell = stored || { cell_key: key, kind: kindFromCellKey(key), state: 'on', user_veto: 0, state_changed_at: null };
  const outcomes = readTrailingOutcomes(d, key, WINDOW);
  const verdict = evaluateCell(cell, outcomes, { now: Date.now(), leadBurstUsd: readLeadBurstUsd(d), watcherUsd: readWatcherUsd(d, outcomes) });
  const previousState = stored && typeof stored.state === 'string' && stored.state ? stored.state : 'on';
  const changed = verdict.state !== previousState;
  const metricsJson = JSON.stringify(verdict.metrics);

  // One upsert for both cases: a changed state restamps state_changed_at (the probe timer's
  // zero point); an unchanged one keeps it and only refreshes metrics/updated_at.
  d.prepare(`
    INSERT INTO helper_rule_cells (cell_key, kind, state, user_veto, metrics_json, state_changed_at, updated_at)
    VALUES (@cell_key, @kind, @state, @user_veto, @metrics_json, datetime('now'), datetime('now'))
    ON CONFLICT(cell_key) DO UPDATE SET
      state = excluded.state,
      metrics_json = excluded.metrics_json,
      state_changed_at = CASE WHEN helper_rule_cells.state = excluded.state
        THEN COALESCE(helper_rule_cells.state_changed_at, excluded.state_changed_at)
        ELSE excluded.state_changed_at END,
      updated_at = excluded.updated_at
  `).run({
    cell_key: key,
    kind: cell.kind || kindFromCellKey(key),
    state: verdict.state,
    user_veto: Number(cell.user_veto) === 1 ? 1 : 0,
    metrics_json: metricsJson,
  });

  if (changed) {
    d.prepare('INSERT INTO helper_rule_events (cell_key, from_state, to_state, reason, evidence_json) VALUES (?, ?, ?, ?, ?)')
      .run(key, previousState, verdict.state, verdict.reason || 'state_change', metricsJson);
  }

  return { cell_key: key, state: verdict.state, changed };
}

// --- owner-path writes (CUSTOM_BRAIN_CALLS) ----------------------------------------

/**
 * Record one watcher wake or exploration outcome. `seq` is per cell (re-labelling the same
 * `id` replaces the row and keeps its place), then the cell is re-evaluated in the SAME
 * transaction so the panel never sees an outcome the rules have not accounted for.
 * @param {{id:string, cell_key:string, kind?:string, label?:string, decision?:string,
 *          helper_usd?:number, lead_usd?:number, seconds_to_report?:number,
 *          reread_rate?:number, report_rows?:number, grade_json?:string,
 *          worker_id?:string, facts_json?:string|object, label_version?:number}} outcome
 *          `worker_id` makes the row addressable by worker,
 *          `facts_json` keeps the observed inputs the label is re-derivable from, and
 *          `label_version` defaults to LABEL_VERSION when facts are stored, 1 when they are not.
 * @returns {{seq:number, cell:{cell_key:string, state:string, changed:boolean}}}
 */
function recordOutcome(d, outcome = {}) {
  const cellKey = String(outcome.cell_key || '');
  const id = String(outcome.id || '');
  if (!cellKey) throw new TypeError('helperRulesRecordOutcome: cell_key is required');
  if (!id) throw new TypeError('helperRulesRecordOutcome: id is required');
  const factsJson = _factsJsonOf(outcome);
  const labelVersion = Number.isInteger(outcome.label_version) ? outcome.label_version : (factsJson ? LABEL_VERSION : 1);
  const run = d.transaction(() => {
    const existing = d.prepare('SELECT seq FROM helper_outcomes WHERE id = ?').get(id);
    const row = d.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM helper_outcomes WHERE cell_key = ?').get(cellKey);
    const seq = existing ? Number(existing.seq) : Number(row?.max_seq || 0) + 1;
    d.prepare(`
      INSERT OR REPLACE INTO helper_outcomes
        (id, cell_key, kind, seq, label, decision, helper_usd, lead_usd, seconds_to_report, reread_rate, report_rows, grade_json, worker_id, facts_json, label_version, created_at,
         route, model, agent, worker_profile, task_class, task_size, task_risk, landed)
      VALUES
        (@id, @cell_key, @kind, @seq, @label, @decision, @helper_usd, @lead_usd, @seconds_to_report, @reread_rate, @report_rows, @grade_json, @worker_id, @facts_json, @label_version, datetime('now'),
         @route, @model, @agent, @worker_profile, @task_class, @task_size, @task_risk, @landed)
    `).run({
      id,
      cell_key: cellKey,
      kind: outcome.kind || kindFromCellKey(cellKey),
      seq,
      label: outcome.label ?? null,
      decision: outcome.decision ?? null,
      helper_usd: outcome.helper_usd ?? null,
      lead_usd: outcome.lead_usd ?? null,
      seconds_to_report: outcome.seconds_to_report ?? null,
      reread_rate: outcome.reread_rate ?? null,
      report_rows: outcome.report_rows ?? null,
      grade_json: outcome.grade_json ?? null,
      worker_id: outcome.worker_id ?? null,
      facts_json: factsJson,
      label_version: labelVersion,
      // The delegate row's seven task/route columns and the `landed`
      // boolean. Absent on the explore/wait-watch rows, which store NULLs -- exactly as before.
      route: outcome.route ?? null,
      model: outcome.model ?? null,
      agent: outcome.agent ?? null,
      worker_profile: outcome.worker_profile ?? null,
      task_class: outcome.task_class ?? null,
      task_size: outcome.task_size ?? null,
      task_risk: outcome.task_risk ?? null,
      landed: outcome.landed == null ? null : (outcome.landed ? 1 : 0),
    });
    return { seq, cell: evaluateAndApply(d, cellKey) };
  });
  return run.immediate();
}

/**
 * Close an exploration row (explore cells only — the wait-watch rows are labelled at insert).
 * A missing id is not an error: the dispatch can race a row it never opened.
 * `seq` is returned alongside the cell because it is the spot-check grader's sampling counter
 * (Every 5th completed hand-off per cell), and the caller cannot read it otherwise.
 * @returns {{closed:boolean, seq?:number, cell?:object}}
 */
function closeOutcome(d, id, patch = {}) {
  const key = String(id || '');
  if (!key) return { closed: false };
  const run = d.transaction(() => {
    const result = d.prepare(`
      UPDATE helper_outcomes
         SET decision = COALESCE(?, decision),
             helper_usd = COALESCE(?, helper_usd),
             seconds_to_report = COALESCE(?, seconds_to_report),
             report_rows = COALESCE(?, report_rows)
       WHERE id = ?
    `).run(
      patch.decision ?? null,
      patch.helper_usd ?? null,
      patch.seconds_to_report ?? null,
      patch.report_rows ?? null,
      key,
    );
    if (!result.changes) return { closed: false };
    const row = d.prepare('SELECT cell_key, seq FROM helper_outcomes WHERE id = ?').get(key);
    return { closed: true, seq: Number(row.seq), cell: evaluateAndApply(d, row.cell_key) };
  });
  return run.immediate();
}

/**
 * Close the open explore row for one worker, resolved here rather than by an
 * in-memory id — a Memda restart, an evicted `openHandoffs` entry or a second process cannot
 * orphan the row. The label is DERIVED: the caller hands over the terminal facts, the
 * stored open-time facts fill every null, and `labelFromFacts` decides. A worker with no open
 * row is not an error (the same race `closeOutcome` tolerates).
 * @param {string} workerId the row's `worker_id` (the delegation's ctm_session_id)
 * @param {{facts?:object, generation?:number}} [patch] the terminal facts; `generation` is
 *        the worker's resume depth and lands on the delegate row only
 * @returns {{closed:boolean, id?:string, seq?:number, cell?:object, labelled?:object, facts?:object}}
 */
function closeOutcomeByWorker(d, workerId, { facts, generation } = {}) {
  const worker = String(workerId || '');
  if (!worker) return { closed: false };
  const run = d.transaction(() => {
    // One launch may own TWO open rows — the review worker's explore row
    // AND its delegate row. Both are addressed by `worker_id`, so ONE call closes both rather
    // than making every caller issue a second write per kind (the smaller change: the return
    // shape below is still the explore row's, so the grading contract is untouched).
    const rows = d.prepare(`
      SELECT id, cell_key, kind, seq, facts_json,
             route, model, worker_profile, task_class, task_size, task_risk
        FROM helper_outcomes
       WHERE worker_id = ? AND decision = 'open'
       ORDER BY CASE kind WHEN 'explore' THEN 0 WHEN 'delegate' THEN 1 ELSE 2 END, seq DESC
    `).all(worker);
    if (!rows.length) return { closed: false };
    let exploreResult = null;
    let any = null;
    for (const row of rows) {
      // The stored facts keep opened_at / brief_path / harness; the incoming ones fill every
      // remaining field. A null in the incoming object never blanks a known stored value.
      const merged = { ...(_parseFacts(row.facts_json) || {}), ..._nonNullEntries(facts) };
      if (row.kind === 'delegate') {
        // The delegate row freezes the v3 FACTS LITERAL, then the one pure
        // rule reads that literal. The resume depth the worker reached belongs to the delegate
        // row alone, so it is passed beside `facts` and never leaks into the explore row's facts.
        const delegateFacts = delegateFactsFromPayload(merged, {
          generation: Number.isFinite(Number(generation)) ? Number(generation) : undefined,
          route: row.route,
          model: row.model,
          worker_profile: row.worker_profile,
          task: { class: row.task_class, size: row.task_size, risk: row.task_risk },
        });
        const label = labelDelegate(delegateFacts);
        const landed = landedOf(delegateFacts);
        const labelled = {
          decision: label,
          label,
          helper_usd: delegateFacts.worker_spend_usd,
          report_rows: delegateFacts.report_citation_rows,
          seconds_to_report: _secondsBetween(delegateFacts.opened_at, delegateFacts.terminal_at),
          landed,
        };
        // The deterministic verdict computed from THIS row's own facts, in the
        // same UPDATE that freezes them (reported only, no cell/route/champion reads it). With
        // the flag off the column is not touched at all.
        const on = programVerdictOn();
        const verdictObj = on
          ? programVerdict(delegateFacts, { profile: row.worker_profile, taskClass: row.task_class, classUsdP95: null })
          : null;
        const columns = ['decision = ?', 'label = ?', 'landed = ?', 'helper_usd = ?', 'seconds_to_report = ?', 'facts_json = ?', 'label_version = ?'];
        const params = [
          label,
          label,
          landed,
          labelled.helper_usd ?? null,
          labelled.seconds_to_report ?? null,
          JSON.stringify(delegateFacts),
          LABEL_VERSION,
        ];
        if (on) {
          columns.push('verdict_json = ?');
          params.push(JSON.stringify(verdictObj));
        }
        params.push(row.id);
        d.prepare(`UPDATE helper_outcomes SET ${columns.join(', ')} WHERE id = ?`).run(...params);
        const result = { closed: true, id: row.id, seq: Number(row.seq), cell: evaluateAndApply(d, row.cell_key), labelled, facts: delegateFacts, kind: 'delegate' };
        if (verdictObj) result.verdict = verdictObj;
        if (!any) any = result;
        continue;
      }
      // explore: byte-for-byte the v2 behaviour.
      const labelled = labelFromFacts('explore', merged);
      d.prepare(`
        UPDATE helper_outcomes
           SET decision = ?, helper_usd = ?, seconds_to_report = ?, report_rows = ?,
               facts_json = ?, label_version = ?
         WHERE id = ?
      `).run(
        labelled.decision,
        labelled.helper_usd ?? null,
        labelled.seconds_to_report ?? null,
        labelled.report_rows ?? null,
        JSON.stringify(merged),
        LABEL_VERSION,
        row.id,
      );
      exploreResult = {
        closed: true,
        id: row.id,
        seq: Number(row.seq),
        cell: evaluateAndApply(d, row.cell_key),
        labelled,
        facts: merged,
      };
      if (!any) any = exploreResult;
    }
    // The grader reads `labelled.decision === 'handoff'` off this result, so the explore row
    // wins when both closed; a delegate-only close returns the delegate row instead.
    return exploreResult || any;
  });
  return run.immediate();
}

// The five fact fields the daily refresh is allowed to write onto a stored row.
// They are exactly the ones CTM's `GET /api/workers/:id/outcome-facts` knows and Memda does not
// at close time, so the patch is a whitelist: a caller can never blank a fact it did not measure.
const DELEGATE_FACT_PATCH_KEYS = Object.freeze([
  'touched_paths_n', 'touched_paths_sha', 'lead_edits_after_terminal_n', 'lead_edits_overlap_n', 'landing',
]);

/** The delegate row addressed by `worker_id`, live (not 'open'), newest first, or null. */
function _delegateRowFor(d, workerId) {
  return d.prepare(`
    SELECT id, cell_key, kind, decision, label, landed, facts_json, verdict_json,
           worker_profile, task_class
      FROM helper_outcomes
     WHERE worker_id = ? AND kind = 'delegate'
     ORDER BY seq DESC LIMIT 1
  `).get(String(workerId)) || null;
}

/**
 * Merge the five CTM-only facts into one delegate row's `facts_json`,
 * recompute the v3 label + `landed`, and stamp the row at LABEL_VERSION. Facts are FROZEN —
 * this is the only honest writer, and it only ever fills fields the patch actually measured, so an
 * unchanged patch is a no-op and `changed` is false.
 *
 * @param {object} d read-write brain handle
 * @param {string} workerId the row's `worker_id` (the delegation's ctm_session_id)
 * @param {{touched_paths_n?:number, touched_paths_sha?:string, lead_edits_after_terminal_n?:number,
 *          lead_edits_overlap_n?:number, landing?:object|null}} patch
 * @returns {{changed:boolean, label:string|null, landed:0|1|null, found:boolean, verdict?:object}}
 */
function updateDelegateFacts(d, workerId, patch = {}) {
  const row = _delegateRowFor(d, workerId);
  if (!row) return { changed: false, label: null, landed: null, found: false };
  const facts = _parseFacts(row.facts_json);
  // HANDLE: a row whose facts cannot be read has no literal to merge into -- leave it as stored.
  if (!facts) return { changed: false, label: null, landed: null, found: false };
  const next = { ...facts };
  let changed = false;
  for (const key of DELEGATE_FACT_PATCH_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    if (patch[key] === undefined) continue;
    if (next[key] !== patch[key] && JSON.stringify(next[key] ?? null) !== JSON.stringify(patch[key] ?? null)) changed = true;
    next[key] = patch[key];
  }
  const label = labelDelegate(next);
  const landed = landedOf(next);
  if (row.label !== label || (row.landed ?? null) !== (landed ?? null)) changed = true;
  // A row whose stored verdict is missing, unparseable or from an older rule
  // version is `changed` too, so the daily refresh backfills verdicts for rows closed before this
  // landed. With the flag off there is nothing to backfill and the column is not touched.
  const on = programVerdictOn();
  const verdictObj = on
    ? programVerdict(next, { profile: row.worker_profile, taskClass: row.task_class, classUsdP95: null })
    : null;
  if (on) {
    let stored = null;
    try {
      stored = row.verdict_json ? JSON.parse(row.verdict_json) : null;
    } catch {
      // HANDLE: an unreadable verdict_json is "no verdict" -- it is recomputed below rather than read
      stored = null;
    }
    if (!stored || stored.version !== PV_VERSION) changed = true;
  }
  if (!changed) return { changed: false, label, landed, found: true };
  const columns = ['decision = ?', 'label = ?', 'landed = ?', 'facts_json = ?', 'label_version = ?'];
  const params = [label, label, landed, JSON.stringify(next), LABEL_VERSION];
  if (on) {
    columns.push('verdict_json = ?');
    params.push(JSON.stringify(verdictObj));
  }
  params.push(row.id);
  d.prepare(`UPDATE helper_outcomes SET ${columns.join(', ')} WHERE id = ?`).run(...params);
  evaluateAndApply(d, row.cell_key);
  const result = { changed: true, label, landed, found: true };
  if (verdictObj) result.verdict = verdictObj;
  return result;
}

/**
 * The per-(route, model) outcome stats the router reads. One indexed query
 * over the delegate rows of a task class; the bucket comes from the row's v3 `label` — the column
 * `labelDelegate` writes and `relabel`/`updateDelegateFacts` recompute — never from `decision`
 * (which stays in step at close but is not the rule's output).
 * @param {object} d read-only brain handle
 * @param {{harness?:string, agent?:string, task_class?:string, sinceDays?:number}} [options]
 * @returns {Array<{route:string, model:string, n:number, accepted:number, reworked:number,
 *                  redone:number, failed:number, usd_p50:number|null}>}
 */
function readDelegateStats(d, { harness, agent, task_class, sinceDays = 30 } = {}) {
  if (!d || typeof d.prepare !== 'function') return [];
  const days = Number.isFinite(Number(sinceDays)) ? Math.max(0, Math.trunc(Number(sinceDays))) : 30;
  // `harness` is the caller's alias ('claude-code'), `agent` the column's vocabulary ('claude') --
  // they are NOT interchangeable (using the alias as the value made every filter match zero
  // rows). lib/harness-agent.js owns the one map; an unknown value widens to "all agents".
  const agentFilter = agentFilterOf({ agent, harness });
  try {
    const params = [_sqliteUtc(Date.now() - days * 24 * 60 * 60 * 1000)];
    let where = "kind = 'delegate' AND label IS NOT NULL AND label <> 'open' AND created_at >= ?";
    if (typeof task_class === 'string' && task_class) {
      where += ' AND task_class = ?';
      params.push(task_class);
    }
    if (agentFilter) {
      where += ' AND agent = ?';
      params.push(agentFilter);
    }
    const rows = d.prepare(`SELECT route, model, label, helper_usd FROM helper_outcomes WHERE ${where} ORDER BY created_at DESC`).all(...params);
    const groups = new Map();
    for (const row of rows) {
      const bucket = _delegateLabelBucket(row);
      // An unmeasured row is not evidence -- it has no bucket and no place in the median,
      // exactly as evaluate.js's delegate metrics read the same window.
      if (bucket === null) continue;
      const key = `${row.route == null ? '' : row.route}\u0000${row.model == null ? '' : row.model}`;
      let group = groups.get(key);
      if (!group) {
        group = { route: row.route == null ? '' : String(row.route), model: row.model == null ? '' : String(row.model), n: 0, accepted: 0, reworked: 0, redone: 0, failed: 0, usd: [] };
        groups.set(key, group);
      }
      group.n += 1;
      group[bucket] += 1;
      const usd = _number(row.helper_usd);
      if (usd !== null) group.usd.push(usd);
    }
    return [...groups.values()].map((group) => ({
      route: group.route,
      model: group.model,
      n: group.n,
      accepted: group.accepted,
      reworked: group.reworked,
      redone: group.redone,
      failed: group.failed,
      usd_p50: _median(group.usd),
    }));
  } catch (err) {
    // HANDLE: a brain predating the v3 schema (helper-rules-schema.js's ensureHelperRulesSchemaV3,
    // run from brain/schema-ensures.js on every boot) has no delegate columns -- no stats, never a throw.
    // RETHROW: anything else (a ReferenceError, a corrupt handle) is a real bug and must not read
    // as "no data" -- the blanket catch here used to hide exactly that.
    if (_isMissingSchemaError(err)) return [];
    throw err;
  }
}

/** The bucket for one stored row: its v3 `label`, or null for an unmeasured row. */
function _delegateLabelBucket(row) {
  const label = row && typeof row.label === 'string' ? row.label : '';
  return label === 'failed' || label === 'redone' || label === 'reworked' || label === 'accepted' ? label : null;
}

/** True for the SQLite "the schema is older than this code" errors, false for everything else. */
function _isMissingSchemaError(err) {
  const code = err && err.code;
  if (code !== 'SQLITE_ERROR' && code !== 'SQLITE_CORRUPT') return false;
  const message = typeof (err && err.message) === 'string' ? err.message : '';
  return /no such table|no such column|has no column named/i.test(message);
}

/** A finite number, or null -- the same reader evaluate.js's metrics use. */
function _number(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** The median of the finite numbers in `values`, or null when there are none. */
function _median(values) {
  const numbers = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!numbers.length) return null;
  const middle = Math.floor(numbers.length / 2);
  return numbers.length % 2 === 1 ? numbers[middle] : (numbers[middle - 1] + numbers[middle]) / 2;
}

// The recomputed columns of one explore row — everything except the stored inputs and the
// version stamp. Compared field by field so `relabelled` counts the rows this pass actually FIXED
// rather than the rows it merely visited.
function _exploreDiffers(row, labelled) {
  return row.decision !== labelled.decision
    || (row.helper_usd ?? null) !== (labelled.helper_usd ?? null)
    || (row.seconds_to_report ?? null) !== (labelled.seconds_to_report ?? null)
    || (row.report_rows ?? null) !== (labelled.report_rows ?? null);
}

/**
 * Recompute every stored row whose facts exist and whose `label_version`
 * is behind `to`, then run the one-time recovery pass. Idempotent by construction — a second run
 * has no candidates and the kv watermark stops the recovery — so it is safe to call on every boot
 * or from the daily tick.
 *
 * A row with `facts_json IS NULL` is NEVER touched: its inputs were not kept, so there is
 * nothing to recompute from and it must not be silently rewritten.
 * @param {{to?:number}} [options]
 * @returns {{scanned:number, relabelled:number, unmeasured:number, cells_reset:string[]}}
 */
function relabel(d, { to = LABEL_VERSION } = {}) {
  const target = Number.isFinite(Number(to)) ? Math.trunc(Number(to)) : LABEL_VERSION;
  const run = d.transaction(() => {
    const rows = d.prepare(`
      SELECT id, cell_key, kind, decision, label, landed, helper_usd, seconds_to_report, report_rows, facts_json
        FROM helper_outcomes
       WHERE facts_json IS NOT NULL AND facts_json <> '' AND label_version < ?
       ORDER BY cell_key, seq
    `).all(target);
    const updateExplore = d.prepare(`
      UPDATE helper_outcomes
         SET decision = ?, helper_usd = ?, seconds_to_report = ?, report_rows = ?, label_version = ?
       WHERE id = ?
    `);
    const updateWatch = d.prepare('UPDATE helper_outcomes SET label = ?, label_version = ? WHERE id = ?');
    // A delegate row is recomputed from its FROZEN facts -- facts_json is
    // never rewritten here, so a v2 row keeps the exact inputs the v3 rule read. `decision` is
    // kept equal to `label` because evaluate.js's delegate metrics still read it.
    const updateDelegate = d.prepare('UPDATE helper_outcomes SET decision = ?, label = ?, landed = ?, label_version = ? WHERE id = ?');
    const changedByCell = new Map();
    let relabelled = 0;
    for (const row of rows) {
      const facts = _parseFacts(row.facts_json);
      if (!facts) continue; // HANDLE: unreadable facts are not inputs -- leave the row as stored
      const labelled = labelFromFacts(row.kind, facts);
      if (row.kind === 'delegate') {
        const label = labelDelegate(facts);
        const landed = landedOf(facts);
        if (row.label !== label || (row.landed ?? null) !== (landed ?? null)) {
          relabelled += 1;
          changedByCell.set(row.cell_key, (changedByCell.get(row.cell_key) || 0) + 1);
        }
        updateDelegate.run(label, label, landed, target, row.id);
      } else if (row.kind === 'explore') {
        if (_exploreDiffers(row, labelled)) {
          relabelled += 1;
          changedByCell.set(row.cell_key, (changedByCell.get(row.cell_key) || 0) + 1);
        }
        updateExplore.run(
          labelled.decision,
          labelled.helper_usd ?? null,
          labelled.seconds_to_report ?? null,
          labelled.report_rows ?? null,
          target,
          row.id,
        );
      } else {
        if (row.label !== labelled.label) {
          relabelled += 1;
          changedByCell.set(row.cell_key, (changedByCell.get(row.cell_key) || 0) + 1);
        }
        updateWatch.run(labelled.label, target, row.id);
      }
    }

    let cellsReset = [];
    if (readRelabelledTo(d) < target) {
      cellsReset = _recoverDemotedCells(d, target, changedByCell);
    }
    _writeKv(d, RELABELLED_TO_KEY, target);
    return {
      scanned: rows.length,
      relabelled,
      unmeasured: _unmeasuredTotal(d, rows),
      cells_reset: cellsReset,
    };
  });
  return run.immediate();
}

/** The global unmeasured count over every explore row (all versions) of the touched cells. */
function _unmeasuredTotal(d, rows) {
  const cells = [...new Set(rows.map((row) => row.cell_key))];
  let total = 0;
  for (const cell of cells) {
    if (String(cell).startsWith('explore|')) total += _unmeasuredCount(d, cell);
  }
  return total;
}

/**
 * The one-time recovery. A cell the EVALUATOR demoted (its last event reason is one of the
 * demotion reasons) was demoted on earlier labels; those verdicts are void, so the cell goes
 * back to `on` with one audit event and is re-evaluated once — a cell that still fails on v2
 * labels goes straight back off with a fresh, truthful reason. A vetoed cell and every wait-watch
 * cell are never touched.
 */
function _recoverDemotedCells(d, target, changedByCell) {
  const cells = d.prepare(`
    SELECT cell_key, state FROM helper_rule_cells
     WHERE cell_key LIKE 'explore|%' AND user_veto = 0 AND state IN ('off', 'probe')
     ORDER BY cell_key
  `).all();
  const reset = [];
  for (const cell of cells) {
    const lastEvent = d.prepare('SELECT reason FROM helper_rule_events WHERE cell_key = ? ORDER BY id DESC LIMIT 1')
      .get(cell.cell_key);
    const previousReason = lastEvent && typeof lastEvent.reason === 'string' ? lastEvent.reason : null;
    if (!previousReason || !EXPLORE_DEMOTION_REASONS.has(previousReason)) continue;
    d.prepare(`
      UPDATE helper_rule_cells SET state = 'on', state_changed_at = datetime('now'), updated_at = datetime('now')
       WHERE cell_key = ?
    `).run(cell.cell_key);
    d.prepare('INSERT INTO helper_rule_events (cell_key, from_state, to_state, reason, evidence_json) VALUES (?, ?, ?, ?, ?)')
      .run(cell.cell_key, cell.state, 'on', REASONS.LABEL_V2_RESET, JSON.stringify({
        relabelled: changedByCell.get(cell.cell_key) || 0,
        unmeasured: _unmeasuredCount(d, cell.cell_key),
        previous_reason: previousReason,
      }));
    evaluateAndApply(d, cell.cell_key);
    reset.push(cell.cell_key);
  }
  return reset;
}

/**
 * An explore row still open after `ttlMs` was never closed by the hook — a
 * Memda restart, a lead that stopped polling, or a worker that outlived its lead. It is closed
 * as `abandoned` (excluded from `closed`) with `facts_json.abandoned_at`, so the panel can
 * show it instead of an ever-growing "open" set.
 * @param {{nowMs?:number, ttlMs?:number}} [options]
 * @returns {{abandoned:number}}
 */
function sweepAbandoned(d, { nowMs = Date.now(), ttlMs = EXPLORE_OPEN_TTL_MS } = {}) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const ttl = Number.isFinite(Number(ttlMs)) ? Number(ttlMs) : EXPLORE_OPEN_TTL_MS;
  const run = d.transaction(() => {
    const rows = d.prepare(`
      SELECT id, cell_key, seq, facts_json, created_at FROM helper_outcomes
       WHERE kind = 'explore' AND decision = 'open'
       ORDER BY cell_key, seq
    `).all();
    const update = d.prepare('UPDATE helper_outcomes SET decision = ?, facts_json = ?, label_version = ? WHERE id = ?');
    const touched = new Set();
    let abandoned = 0;
    for (const row of rows) {
      const facts = _parseFacts(row.facts_json) || {};
      const openedAt = Number.isFinite(Number(facts.opened_at)) ? Number(facts.opened_at) : _toMs(row.created_at);
      if (openedAt == null || now - openedAt <= ttl) continue;
      update.run('abandoned', JSON.stringify({ ...facts, abandoned_at: now }), LABEL_VERSION, row.id);
      touched.add(row.cell_key);
      abandoned += 1;
    }
    for (const cellKey of touched) evaluateAndApply(d, cellKey);
    return { abandoned };
  });
  return run.immediate();
}

/**
 * Store the spot-check grader's verdict on one hand-off row, then re-evaluate its cell in
 * the SAME transaction — the explore rule reads `grade_json.sufficient`, so the sufficient rate
 * may never be a write behind the row it belongs to. A missing id is not an error (the grade
 * arrives fire-and-forget and may race a purge).
 * @param {string} id the `helper_outcomes` row (the delegation invocation id)
 * @param {object} gradeJson `{sufficient, coverage, inaccuracies, why}` or `{unavailable:true, error}`
 * @returns {{updated:boolean, cell?:object}}
 */
function setGrade(d, id, gradeJson) {
  const key = String(id || '');
  if (!key) return { updated: false };
  const run = d.transaction(() => {
    const result = d.prepare('UPDATE helper_outcomes SET grade_json = ? WHERE id = ?')
      .run(JSON.stringify(gradeJson || {}), key);
    if (!result.changes) return { updated: false };
    const row = d.prepare('SELECT cell_key FROM helper_outcomes WHERE id = ?').get(key);
    return { updated: true, cell: evaluateAndApply(d, row.cell_key) };
  });
  return run.immediate();
}

/**
 * An owner write of one row's `verdict_json` — and NOTHING else.
 * Deliberately does not call `evaluateAndApply`: a program verdict is telemetry, so writing
 * one can never move a delegate cell's state. Registered as `helperRulesSetProgramVerdict` beside
 * `setGrade` (loops/brain-custom-writes.js, brain/owner-call-whitelist.js, workers/brain-owner-worker.js).
 * @param {object} d read-write brain handle
 * @param {string} rowId the `helper_outcomes` row
 * @param {object} verdictObj the `programVerdict(...)` literal
 * @returns {{updated:boolean}}
 */
function setProgramVerdict(d, rowId, verdictObj) {
  const key = String(rowId || '');
  if (!key) return { updated: false };
  const result = d.prepare('UPDATE helper_outcomes SET verdict_json = ? WHERE id = ?')
    .run(JSON.stringify(verdictObj || {}), key);
  return { updated: Number(result.changes) > 0 };
}

/** SQLite's `datetime('now')` UTC text form, the shape `helper_outcomes.created_at` is stored in. */
function _createdAtFloor(nowMs, days) {
  return _sqliteUtc(nowMs - days * 24 * 60 * 60 * 1000);
}

/**
 * How the program verdict agrees with the two independent signals —
 * the observable label (label.js) and the pinned grader's `sufficient` bit (grade.js). Reported
 * only; nothing reads it back into a state, a route or a champion. Never throws: a brain
 * predating `verdict_json` reads as zeros.
 *
 * A row counts in `vs_label` only when it carries a measured label AND a parsed verdict (a row with
 * no verdict has no opinion to agree or disagree with). `vs_grade` likewise needs a parsed boolean
 * `sufficient`.
 *
 * @param {object} d read-only brain handle
 * @param {{sinceDays?:number}} [options]
 * @returns {{rows:number, with_verdict:number, pass:number, fail:number, abstain:number,
 *            vs_label:{n:number, agree:number}, vs_grade:{n:number, agree:number}}}
 */
function readVerdictAgreement(d, { sinceDays = 30 } = {}) {
  const zeros = { rows: 0, with_verdict: 0, pass: 0, fail: 0, abstain: 0, vs_label: { n: 0, agree: 0 }, vs_grade: { n: 0, agree: 0 } };
  if (!d || typeof d.prepare !== 'function') return zeros;
  const days = Number.isFinite(Number(sinceDays)) ? Math.max(0, Math.trunc(Number(sinceDays))) : 30;
  let rows;
  try {
    rows = d.prepare(`
      SELECT verdict_json, label, landed, grade_json FROM helper_outcomes
       WHERE kind = 'delegate' AND created_at >= ?
    `).all(_createdAtFloor(Date.now(), days));
  } catch {
    // HANDLE: a brain predating the verdict_json / grade_json columns has no agreement to report.
    return zeros;
  }
  const out = { rows: 0, with_verdict: 0, pass: 0, fail: 0, abstain: 0, vs_label: { n: 0, agree: 0 }, vs_grade: { n: 0, agree: 0 } };
  for (const row of rows || []) {
    out.rows += 1;
    let verdict = null;
    try {
      const parsed = row.verdict_json ? JSON.parse(row.verdict_json) : null;
      verdict = parsed && typeof parsed.verdict === 'string' ? parsed.verdict : null;
    } catch {
      // HANDLE: an unreadable verdict_json is not a verdict -- the row is counted but has no opinion
      verdict = null;
    }
    if (verdict === 'pass' || verdict === 'fail' || verdict === 'abstain') out.with_verdict += 1;
    if (verdict === 'pass') out.pass += 1;
    else if (verdict === 'fail') out.fail += 1;
    else if (verdict === 'abstain') out.abstain += 1;
    if (verdict) {
      const label = typeof row.label === 'string' ? row.label : null;
      if (label === 'accepted' || label === 'reworked' || label === 'redone' || label === 'failed') {
        out.vs_label.n += 1;
        if ((verdict === 'pass') === (label === 'accepted' || Number(row.landed) === 1)) out.vs_label.agree += 1;
      }
      let sufficient = null;
      try {
        const grade = row.grade_json ? JSON.parse(row.grade_json) : null;
        if (grade && typeof grade.sufficient === 'boolean') sufficient = grade.sufficient;
      } catch {
        // HANDLE: an unreadable grade_json is not a parsed grade -- it stays out of vs_grade
        sufficient = null;
      }
      if (sufficient !== null) {
        out.vs_grade.n += 1;
        if ((verdict === 'pass') === sufficient) out.vs_grade.agree += 1;
      }
    }
  }
  return out;
}

/**
 * The veto/enable switch. Upserts the cell and always writes one event row
 * (`from_state` = whatever was stored, null on the first write).
 * @returns {object|null} the cell row as stored
 */
function setCellState(d, cellKey, { state, user_veto, reason, evidence } = {}) {
  const key = String(cellKey || '');
  if (!key) throw new TypeError('helperRulesSetCellState: cell_key is required');
  const nextState = CELL_STATES.includes(state) ? state : 'on';
  const veto = user_veto ? 1 : 0;
  const run = d.transaction(() => {
    const previous = readCell(d, key);
    d.prepare(`
      INSERT INTO helper_rule_cells (cell_key, kind, state, user_veto, state_changed_at, updated_at)
      VALUES (@cell_key, @kind, @state, @user_veto, datetime('now'), datetime('now'))
      ON CONFLICT(cell_key) DO UPDATE SET
        state = excluded.state,
        user_veto = excluded.user_veto,
        state_changed_at = CASE WHEN helper_rule_cells.state = excluded.state
          THEN COALESCE(helper_rule_cells.state_changed_at, excluded.state_changed_at)
          ELSE excluded.state_changed_at END,
        updated_at = excluded.updated_at
    `).run({ cell_key: key, kind: kindFromCellKey(key), state: nextState, user_veto: veto });
    d.prepare('INSERT INTO helper_rule_events (cell_key, from_state, to_state, reason, evidence_json) VALUES (?, ?, ?, ?, ?)')
      .run(key, previous ? previous.state : null, nextState, String(reason || 'manual'), JSON.stringify(evidence || {}));
    return readCell(d, key);
  });
  return run.immediate();
}

/**
 * The daily timer the outcome stream cannot provide: `off → probe` needs elapsed time, not a
 * new row. The scheduler registration calls this through brainWrite; the rules are unchanged
 * either way. The daily reconcile runs in this order:
 *   1. `sweepAbandoned` — the 4 h TTL, so a row no lead ever closed stops occupying the window;
 *   2. `relabel` — the recompute + the one-time recovery (a no-op once the kv watermark is
 *      current, which is why it can ride the daily tick at all);
 *   3. the evaluator over every explore and wait-watch cell — this is what advances `off → probe`
 *      for both kinds (the wait-watch cell's probe timer needs the same daily clock the
 *      explore cell's already had);
 *   4. the CTM half's CANDIDATES — the rows whose CTM-only facts (touched paths,
 *      lead edits after terminal, the landing job) still have to be pulled, plus the still-open
 *      delegate rows CTM may know are terminal (reconcile). This function does NOT fetch them:
 *      it runs inside the brain owner, which has no CTM credential and must not hold its write
 *      queue through `limit` HTTP calls. Its caller fetches, then writes the batch back with
 *      `applyDelegateFacts`.
 * @param {{sinceDays?:number, limit?:number, nowMs?:number}} [options] the same window the CTM
 *        caller passes on to `applyDelegateFacts`, so the rows read and the rows written match.
 * @returns {Promise<{cells: Array<{cell_key:string, state:string, changed:boolean}>, abandoned:number,
 *            relabelled:number, delegate_candidates:{closed:string[],
 *            open:Array<{worker_id:string, opened_at:number|null}>}}>}
 */
/** The daily delegate-facts window, in days back from `now`. */
const DEFAULT_DELEGATE_FACT_SINCE_DAYS = 7;
/** One pass visits at most this many rows per bucket — a bounded, resumable page. */
const DEFAULT_DELEGATE_FACT_LIMIT = 200;

/** The window arguments every delegate-facts entry point shares (one parser, so a caller cannot
 *  reach the query with a different reading of `sinceDays`/`limit` than the tick used). */
function _delegateFactWindow({ nowMs, sinceDays, limit } = {}) {
  const days = Number.isFinite(Number(sinceDays)) ? Math.max(0, Math.trunc(Number(sinceDays))) : DEFAULT_DELEGATE_FACT_SINCE_DAYS;
  const page = Number.isFinite(Number(limit)) ? Math.max(1, Math.trunc(Number(limit))) : DEFAULT_DELEGATE_FACT_LIMIT;
  const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return { at, days, page, floor: at - days * 24 * 60 * 60 * 1000 };
}

/**
 * The delegate rows the daily refresh must visit, in two buckets,
 * read-only. The CTM half of the refresh is NOT run here (see `dailyTick`), so this is the read the
 * CTM-holding caller starts from.
 *
 *   - `closed` — rows that already carry terminal facts and still need CTM's five fields (the exact
 *     predicate `runDelegateFactsRefresh` starts from), newest first;
 *   - `open`   — rows with `decision = 'open'` whose `opened_at` is inside the same window. The
 *     close path is observation-triggered (`lead-call-hook.js#_trackHandoff`), so a delegation the
 *     lead never polled to terminal keeps only its opening facts forever; CTM knows whether the
 *     worker is terminal, and this bucket is how it gets asked.
 *
 * A row in neither bucket is not visited. A brain predating the v3 columns answers empty, never a
 * throw — the same fail-open reading the rest of this module uses.
 * @param {object} d read-only brain handle
 * @param {{nowMs?:number, sinceDays?:number, limit?:number}} [options]
 * @returns {{closed: string[], open: Array<{worker_id:string, opened_at:number|null}>}}
 */
function delegateFactCandidates(d, options = {}) {
  const empty = { closed: [], open: [] };
  if (!d || typeof d.prepare !== 'function') return empty;
  const { days, page, floor } = _delegateFactWindow(options);
  try {
    const closed = d.prepare(`
      SELECT o.worker_id
        FROM helper_outcomes o
       WHERE o.kind = 'delegate'
         AND o.worker_id IS NOT NULL
         AND (o.label_version < ? OR o.label_version IS NULL
              OR json_extract(o.facts_json, '$.lead_edits_overlap_n') IS NULL
              OR json_extract(o.facts_json, '$.landing') IS NULL
              OR o.verdict_json IS NULL)
         AND COALESCE(json_extract(o.facts_json, '$.terminal_at'), 0) >= ?
       ORDER BY o.seq DESC
       LIMIT ?
    `).all(LABEL_VERSION, floor, page);
    // The still-open rows, addressed by their OPEN time -- a row with no terminal is exactly
    // the one the close path never reached, so `terminal_at` cannot be the filter here.
    const open = d.prepare(`
      SELECT o.worker_id, json_extract(o.facts_json, '$.opened_at') AS opened_at
        FROM helper_outcomes o
       WHERE o.kind = 'delegate'
         AND o.worker_id IS NOT NULL
         AND o.decision = 'open'
         AND COALESCE(json_extract(o.facts_json, '$.opened_at'), 0) >= ?
       ORDER BY o.seq DESC
       LIMIT ?
    `).all(floor, page);
    return {
      closed: closed.map((row) => String(row.worker_id)),
      open: open.map((row) => ({ worker_id: String(row.worker_id), opened_at: _toMs(row.opened_at) })),
    };
  } catch {
    // HANDLE: a brain predating the v3 columns (or without helper_outcomes) has no delegate rows.
    return empty;
  }
}

/**
 * The ONE writer for a batch of CTM answers, run where the brain is
 * writable. Per plan:
 *   - `facts`: the terminal facts CTM reported for a row that is still OPEN here. They go
 *     through `closeOutcomeByWorker` — the SAME close the lead's terminal-read path uses — so a
 *     delegate row the observation-triggered close missed becomes a normal closed row. A plan
 *     without `facts`, or one whose row is already closed, is not an error: the close is idempotent
 *     and returns `closed: false`.
 *   - `patch`: the five CTM-only facts, merged by `updateDelegateFacts` (which recomputes the label
 *     and `landed`) — run after the close, so the finished row carries both the terminal facts and
 *     the measured ones.
 * @param {object} d read-write brain handle
 * @param {{patches?: Array<{worker_id:string, facts?:object, generation?:number, patch?:object}>}} batch
 * @returns {{rows:number, closed:number, changed:number, labels:Object<string,number>}}
 */
function applyDelegateFacts(d, { patches = [] } = {}) {
  const summary = { rows: 0, closed: 0, changed: 0, labels: {} };
  if (!d || typeof d.prepare !== 'function' || !Array.isArray(patches)) return summary;
  for (const plan of patches) {
    const workerId = String((plan && plan.worker_id) || '');
    if (!workerId) continue;
    summary.rows += 1;
    if (plan.facts && typeof plan.facts === 'object') {
      const closed = closeOutcomeByWorker(d, workerId, { facts: plan.facts, generation: plan.generation });
      if (closed.closed) summary.closed += 1;
    }
    const applied = updateDelegateFacts(d, workerId, plan.patch || {});
    if (applied.changed) summary.changed += 1;
    if (applied.label) summary.labels[applied.label] = (summary.labels[applied.label] || 0) + 1;
  }
  return summary;
}

async function dailyTick(d, { sinceDays, limit, nowMs } = {}) {
  const abandoned = sweepAbandoned(d, {});
  const relabelled = relabel(d, {});
  const keys = d.prepare("SELECT cell_key FROM helper_rule_cells WHERE kind IN ('explore','wait-watch','delegate') OR cell_key LIKE 'explore|%' OR cell_key LIKE 'wait-watch|%' OR cell_key LIKE 'delegate|%'")
    .all()
    .map((row) => row.cell_key);
  const run = d.transaction(() => keys.map((key) => evaluateAndApply(d, key)));
  const cells = run.immediate();
  // Review fix: the CTM fetch does NOT run here. This function runs INSIDE the brain
  // owner worker (workers/brain-owner-custom-calls.js -> loops/brain-custom-writes.js), whose env
  // carries no CTM credential, and whose work queue executes ONE op at a time
  // (workers/brain-owner-worker.js#_pump holds `active` for the whole op) — so an in-owner fetch of
  // up to `limit` workers at 5 s each would hold every other brain write for minutes and then fail
  // 401 anyway. The tick therefore RETURNS the rows the caller must visit
  // (`delegateFactCandidates`, same window arguments), and the CTM-holding caller fetches and calls
  // `applyDelegateFacts` back through the owner in ONE write.
  return {
    cells,
    abandoned: abandoned.abandoned,
    relabelled: relabelled.relabelled,
    delegate_candidates: delegateFactCandidates(d, { sinceDays, limit, nowMs }),
  };
}

module.exports = {
  CELL_STATES,
  DEFAULT_DELEGATE_FACT_LIMIT,
  DEFAULT_DELEGATE_FACT_SINCE_DAYS,
  DEFAULT_LEAD_BURST_USD,
  LEAD_BURST_USD_KEY,
  applyDelegateFacts,
  delegateFactCandidates,
  closeOutcome,
  closeOutcomeByWorker,
  dailyTick,
  evaluateAndApply,
  kindFromCellKey,
  listCells,
  readCell,
  readCellState,
  readDelegateStats,
  readLeadBurstUsd,
  readRelabelledTo,
  readTrailingOutcomes,
  readVerdictAgreement,
  readWatcherUsd,
  recordOutcome,
  relabel,
  setCellState,
  setGrade,
  setProgramVerdict,
  sweepAbandoned,
  updateDelegateFacts,
  programVerdictOn,
};
