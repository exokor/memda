'use strict';

// The PURE labelling functions behind the two rule
// cells. Nothing here reads a clock, a database or a transcript — every input is an
// argument, so the whole file is unit-testable on fixtures and has no side effects.
//
// The labeller no longer counts citations out of a result body.
// The observed inputs arrive as a `facts` object produced by `factsFromPayload`, and
// `labelFromFacts(kind, facts)` derives the decision from those facts alone. `LABEL_VERSION`
// is the version of that rule; every row the hook writes carries it.
//
// `lead_usd` and `reread_rate` are deliberately NOT computed — the usage
// ledger carries no per-call tool names, so both stay null and the evaluator simply skips
// the two rules that read them.

// The citation regex moved to
// packages/shared/report-citations.js so CTM (the counter, delegate-worker.js's getWorkerStatus) and
// this file (the labeller) cannot drift. `countReportRows` below stays the export name every
// caller already uses; CTM is the only counter, so this is now the shared
// implementation CTM calls rather than something the hook runs on a result body.
const { countReportCitations } = require('@memda/shared/report-citations');

// The version of the label rule below. Bump it whenever the rule changes.
// v3 adds the
// DELEGATE rule (`delegateFactsFromPayload` / `labelDelegate` / `landedOf`) beside the untouched
// explore/wait-watch rules. Every row written from here on carries 3, and `relabel` recomputes
// the older ones from their frozen facts.
const LABEL_VERSION = 3;

// The tools that mean "the lead acted on that worker". memda_worker_wait / status are
// excluded even when they name the session: another poll on the same set is exactly the
// empty wake the rule exists to catch.
const WAIT_TOOLS = new Set(['memda_worker_wait', 'memda_worker_status']);
// Kept as the exported list of acting tools. An ACT tool counts
// only when its args name THAT worker, exactly like every other non-wait tool — `ACT_TOOLS`
// no longer short-circuits the judgement (see `_isUsefulNextCall`).
const ACT_TOOLS = new Set(['memda_stop_worker', 'memda_resume_worker']);

// The terminal statuses a payload may report and the report sources that can carry a
// report. Anything else reads as unknown (null) so a malformed body can never be a hand-off.
const TERMINAL_STATUSES = new Set(['report_ready', 'exited', 'failed']);
const REPORT_SOURCES = new Set(['report', 'last_message', 'final_result']);

function _toolOf(nextCall) {
  return nextCall && typeof nextCall.tool === 'string' ? nextCall.tool : '';
}

function _argsOf(nextCall) {
  const args = nextCall && nextCall.args;
  return args && typeof args === 'object' ? args : {};
}

/** The lead's call acts on THIS worker only when its args name that worker. */
function _namesWorker(nextCall, workerId) {
  return Boolean(workerId) && _argsOf(nextCall).ctm_session_id === workerId;
}

/** True when the lead's next Memda call actually advanced the worker rather than polling it. */
function _isUsefulNextCall(nextCall, workerId) {
  const tool = _toolOf(nextCall);
  if (!tool) return false;
  if (WAIT_TOOLS.has(tool)) return false;
  // The `ACT_TOOLS.has(tool)` short-circuit is gone -- a stop/resume
  // counts only when its args name THAT worker, the same test every other non-wait tool uses.
  return _namesWorker(nextCall, workerId);
}

/**
 * The label for a WAKE_LEAD tick: did the wake buy the lead anything?
 * @returns {'useful'|'empty'}
 */
function labelWatcherWake({ nextCall, workerId } = {}) {
  return _isUsefulNextCall(nextCall, workerId) ? 'useful' : 'empty';
}

/**
 * The label for a tick the watcher kept silent, judged by the same rule with the silent
 * prefix. A KEEP_WAITING tick draws no lead call of its own, so it is silent_empty unless
 * the lead's next call for that set was a finish/resume — the silence was right, and that
 * is the only way the evaluator's silent window can ever turn a cell back on.
 * @returns {'silent_useful'|'silent_empty'}
 */
function labelSilentTick({ nextCall, workerId } = {}) {
  return _isUsefulNextCall(nextCall, workerId) ? 'silent_useful' : 'silent_empty';
}

/**
 * The positive control for silence: a worker that only ended after the watcher last chose
 * to keep waiting was a wake the watcher missed.
 * @returns {'late'|null}
 */
function labelLateEnd({ lastDecision, terminalStatus } = {}) {
  return lastDecision === 'KEEP_WAITING' && terminalStatus === 'failed' ? 'late' : null;
}

/** Distinct `file:line` tokens cited by a report — the report's evidence count. */
const countReportRows = countReportCitations;

function _toMs(value) {
  if (value == null) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (!text) return null;
  // SQLite's datetime('now') is 'YYYY-MM-DD HH:MM:SS' in UTC — Date.parse reads that as local.
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(' ', 'T')}Z` : text;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function _strOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

function _boolOrNull(value) {
  return typeof value === 'boolean' ? value : null;
}

/** A citation count is a non-negative integer, or null when absent/unusable. */
function _countOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

/**
 * The one payload accessor. The recommended no-id wait nests the woken worker under
 * `worker`; every other wait/status body carries its fields at the top level.
 * @returns {object|null}
 */
function workerPayloadOf(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.worker && typeof res.worker === 'object') return res.worker;
  return res;
}

/**
 * The observed facts of one explore hand-off (all keys present; null when unknown).
 * @param {object|null} payload the wait/status body, already unwrapped by workerPayloadOf
 * @param {{opened_at?:number|string|Date|null, terminal_at?:number|string|Date|null,
 *          wait_variant?:string|null, woke_on?:string|null}} meta
 */
function factsFromPayload(payload, { opened_at, terminal_at, wait_variant, woke_on } = {}) {
  const p = payload && typeof payload === 'object' ? payload : null;
  const status = p ? _strOrNull(p.status) : null;
  const source = p ? _strOrNull(p.report_source) : null;
  const spend = p && p.spend && typeof p.spend === 'object' ? p.spend.usd : null;
  return {
    terminal_status: TERMINAL_STATUSES.has(status) ? status : null,
    report_source: REPORT_SOURCES.has(source) ? source : null,
    report_present: p ? _boolOrNull(p.report_present) : null,
    report_citation_rows: p ? _countOrNull(p.report_citation_rows) : null,
    report_chars: p ? _countOrNull(p.report_chars) : null,
    report_path: p ? _strOrNull(p.report_path) : null,
    last_message_path: p ? _strOrNull(p.last_message_path) : null,
    worker_spend_usd: typeof spend === 'number' && Number.isFinite(spend) ? spend : null,
    harness: p ? _strOrNull(p.harness) : null,
    wait_variant: _strOrNull(wait_variant),
    woke_on: _strOrNull(woke_on),
    opened_at: _toMs(opened_at),
    terminal_at: _toMs(terminal_at),
    abandoned_at: null,
  };
}

function _secondsBetween(openedAt, terminalAt) {
  return Number.isFinite(openedAt) && Number.isFinite(terminalAt) ? (terminalAt - openedAt) / 1000 : null;
}

/** The explore decision. */
function _labelExplore(facts) {
  const t = facts.terminal_status;
  const s = facts.report_source;
  const c = facts.report_citation_rows;
  let decision;
  if (facts.abandoned_at != null) decision = 'abandoned';
  else if (t == null || c == null) decision = 'unmeasured';
  else if (t === 'failed') decision = 'fallback';
  else if ((t === 'report_ready' || t === 'exited') && REPORT_SOURCES.has(s) && c >= 1) decision = 'handoff';
  else decision = 'fallback';
  return {
    decision,
    label: null,
    report_rows: decision === 'unmeasured' ? null : c,
    helper_usd: facts.worker_spend_usd,
    seconds_to_report: _secondsBetween(facts.opened_at, facts.terminal_at),
  };
}

/** The same ACT_TOOLS rule as `_isUsefulNextCall`, applied to pre-computed next-call facts. */
function _usefulFromFacts(nextCall, workerId) {
  const tool = nextCall && typeof nextCall.tool === 'string' ? nextCall.tool : '';
  if (!tool) return false;
  if (WAIT_TOOLS.has(tool)) return false;
  return Boolean(workerId) && nextCall.names_worker === true;
}

/** A wait-watch row's label — late beats dropped beats the useful/empty judgement. */
function _labelWaitWatch(facts) {
  const f = facts && typeof facts === 'object' ? facts : {};
  const silent = f.silent === true;
  let label;
  if (f.late === true) label = 'late';
  else if (f.dropped === true) label = silent ? 'silent_empty' : 'empty';
  else if (_usefulFromFacts(f.next_call, f.worker_id)) label = silent ? 'silent_useful' : 'useful';
  else label = silent ? 'silent_empty' : 'empty';
  return {
    decision: typeof f.decision === 'string' ? f.decision : null,
    label,
    report_rows: null,
    helper_usd: null,
    seconds_to_report: null,
  };
}

// --- the delegate outcome ----------------------------------------

// Exactly one of these is the label of a delegate row. Exported so a caller (the census,
// the panel, a test) names the set once instead of re-spelling it.
const DELEGATE_LABELS = Object.freeze(['accepted', 'reworked', 'redone', 'failed', 'unmeasured']);

// A worker whose failure CLASS is one of these ran out of room or was stopped — a `failed`
// outcome even when the terminal status itself is not `failed`.
const STOPPED_FAILURE_CLASSES = Object.freeze(new Set(['budget', 'stopped']));

// A landed job counts for its worker only when its tip landed within this window after the
// worker's `terminal_at` (a later, unrelated landing on the same repo does not).
const LANDING_WINDOW_MS = 48 * 60 * 60 * 1000;

/** A finite integer, or null — the delegate facts are counts the payload may spell as a string. */
function _intOrNull(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

/** The failure class of a status payload, under either spelling CTM may send. */
function _failureClassOf(value) {
  const direct = _strOrNull(value);
  if (direct) return direct;
  const nested = value && typeof value === 'object' ? value.class : null;
  return _strOrNull(nested);
}

/** `task: { class, size, risk, files_n }` — the card's four observed fields, nulls kept. */
function _taskFactsOf(task) {
  const t = task && typeof task === 'object' ? task : null;
  const files = t && Array.isArray(t.files) ? t.files : null;
  const filesN = t ? _intOrNull(t.files_n) : null;
  return {
    class: t ? _strOrNull(t.class) : null,
    size: t ? _strOrNull(t.size) : null,
    risk: t ? _strOrNull(t.risk) : null,
    files_n: filesN !== null ? filesN : (files ? files.length : null),
  };
}

/**
 * The landing record as it is frozen on the row, or null. CTM's
 * `GET /api/workers/:id/outcome-facts` is the only producer, so an absent record stays null —
 * "no landing job" and "a landing job that did not land" are different answers.
 */
function _landingFactsOf(landing) {
  const l = landing && typeof landing === 'object' ? landing : null;
  if (!l) return null;
  return {
    job_id: _strOrNull(l.job_id),
    state: _strOrNull(l.state),
    verdict: _strOrNull(l.verdict),
    tip: _strOrNull(l.tip),
    landed_at: _toMs(l.landed_at),
  };
}

/** The touched paths array a payload/extra may carry, or null. Capped at 256 rows. */
function _touchedPathsOf(...sources) {
  for (const source of sources) {
    if (Array.isArray(source)) return source.filter((p) => typeof p === 'string' && p).slice(0, 256);
  }
  return null;
}

/** The lead's own task summary is stored at most this long — text above it is dropped. */
const TASK_SUMMARY_MAX_CHARS = 120;

/** `tool_counts` keeps at most this many names, the largest by count first. */
const TOOL_COUNTS_MAX_NAMES = 16;

/** A tool name is stored at most this long. */
const TOOL_NAME_MAX_CHARS = 64;

/** A non-negative integer, or null — a count is never a string and never negative. */
function _nonNegativeIntOrNull(value) {
  const number = _intOrNull(value);
  return number !== null && number >= 0 ? number : null;
}

/**
 * The lead's own summary, truncated to its schema cap (120 chars) — or null. Only the card's
 * own words are kept: this is the one free-text field the facts literal freezes, never report or
 * brief text (the brief itself is never passed here).
 */
function _taskSummaryOrNull(value) {
  const text = _strOrNull(value);
  return text ? text.slice(0, TASK_SUMMARY_MAX_CHARS) : null;
}

/** The card's nested summary (`task.summary`), or undefined — the second spelling of the key. */
function _summaryOfTask(task) {
  return task && typeof task === 'object' ? task.summary : undefined;
}

/**
 * `tool_counts` — a plain name→count object, the 16 largest by count (ties by name
 * ascending), names truncated to 64 chars, non-integer/negative counts dropped. An object with
 * nothing usable keeps its `{}` ("tools were recorded, none of them counted"), while a value that
 * is not an object at all is null ("no tool counts arrived").
 */
function _toolCountsOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = [];
  for (const [name, count] of Object.entries(value)) {
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) continue;
    entries.push([String(name).slice(0, TOOL_NAME_MAX_CHARS), count]);
  }
  entries.sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const kept = {};
  for (const [name, count] of entries.slice(0, TOOL_COUNTS_MAX_NAMES)) kept[name] = count;
  return kept;
}

/**
 * The observed facts of one DELEGATE launch — the literal the row freezes
 * in `facts_json` and every later label is recomputed from. Pure and total: a field the payload
 * and the extra object both lack is null, never undefined.
 *
 * Adds the five launch features a bake-off over delegate outcomes joins on —
 * `task_summary` (the lead's own words, ≤120 chars), `brief_chars`, `exit_code`, `tool_counts` and
 * `lead_session_id`. All five are counts, capped names or already-bounded identifiers: no report,
 * brief or path text is ever frozen here, and no label rule reads them (`LABEL_VERSION` stays 3).
 *
 * @param {object|null} statusPayload the terminal worker-status body (or, on the close path, the
 *        facts object the store already merged) — read under both spellings (`exit_code`/`exitCode`,
 *        `brief_chars`/`briefChars`; `task_summary` also reads the card's nested `task.summary`)
 * @param {object} [extra] the facts that never ride the status body: `opened_at`, `terminal_at`,
 *        `abandoned_at`, `route`, `model`, `worker_profile`, `task`, `touched_paths`,
 *        `touched_paths_n`, `touched_paths_sha`, `lead_edits_after_terminal_n`,
 *        `lead_edits_overlap_n`, `landing`
 */
function delegateFactsFromPayload(statusPayload, extra = {}) {
  const p = statusPayload && typeof statusPayload === 'object' ? statusPayload : {};
  const x = extra && typeof extra === 'object' ? extra : {};
  // A key may be spelled two ways (CTM's `exit_code`/`exitCode`); the extra object wins, then
  // the payload, and the first spelling that is present at all is the one read.
  const pick = (...keys) => {
    for (const key of keys) if (x[key] !== undefined) return x[key];
    for (const key of keys) if (p[key] !== undefined) return p[key];
    return undefined;
  };
  const status = _strOrNull(pick('status')) || _strOrNull(pick('terminal_status'));
  const spend = x.worker_spend_usd !== undefined
    ? x.worker_spend_usd
    : (p.spend && typeof p.spend === 'object' ? p.spend.usd : p.worker_spend_usd);
  const touchedPaths = _touchedPathsOf(x.touched_paths, p.touched_paths);
  const touchedCount = _intOrNull(x.touched_paths_n !== undefined ? x.touched_paths_n : p.touched_paths_n);
  return {
    terminal_status: TERMINAL_STATUSES.has(status) ? status : null,
    failure_class: _failureClassOf(pick('failure_class')) || _failureClassOf(p.failure),
    generation: _intOrNull(pick('generation')),
    report_source: REPORT_SOURCES.has(_strOrNull(pick('report_source'))) ? _strOrNull(pick('report_source')) : null,
    report_citation_rows: _countOrNull(pick('report_citation_rows')),
    report_chars: _countOrNull(pick('report_chars')),
    worker_spend_usd: typeof spend === 'number' && Number.isFinite(spend) ? spend : null,
    harness: _strOrNull(pick('harness')),
    route: _strOrNull(pick('route')),
    model: _strOrNull(pick('model')),
    worker_profile: _strOrNull(pick('worker_profile')),
    task: _taskFactsOf(pick('task')),
    touched_paths_n: touchedCount !== null ? touchedCount : (touchedPaths ? touchedPaths.length : null),
    touched_paths_sha: _strOrNull(pick('touched_paths_sha')),
    lead_edits_after_terminal_n: _countOrNull(pick('lead_edits_after_terminal_n')),
    lead_edits_overlap_n: _countOrNull(pick('lead_edits_overlap_n')),
    landing: _landingFactsOf(pick('landing')),
    opened_at: _toMs(pick('opened_at')),
    terminal_at: _toMs(pick('terminal_at')),
    abandoned_at: _toMs(pick('abandoned_at')),
    // The five launch features a bake-off over delegate outcomes
    // joins on. Counts and the lead's own ≤120-char words only — never report text, brief text or a
    // path list. No label rule reads any of them, so LABEL_VERSION does not move.
    task_summary: _taskSummaryOrNull(pick('task_summary') ?? _summaryOfTask(pick('task'))),
    brief_chars: _nonNegativeIntOrNull(pick('brief_chars', 'briefChars')),
    exit_code: _intOrNull(pick('exit_code', 'exitCode')),
    tool_counts: _toolCountsOf(pick('tool_counts')),
    lead_session_id: _strOrNull(pick('lead_session_id')),
  };
}

/**
 * The one DELEGATE rule, as a priority chain over the frozen facts. Pure and
 * total — it returns exactly one of `DELEGATE_LABELS` and never throws.
 *
 * Precedence, and why:
 *   1. `failed`      — a failed terminal (or a `budget`/`stopped` failure class with no later
 *                      generation) is the strongest signal and is decidable without path facts;
 *   2. `unmeasured`  — a terminal outside `{report_ready, exited, failed}` is unknown to the rule;
 *   3. `redone`      — the lead edited at least one of the worker's touched paths (
 *                      `lead_edits_overlap_n >= 1`), which subsumes acceptance;
 *   4. `reworked`    — the lead resumed the worker at least once (`generation >= 2`);
 *   5. `accepted`    — a first-generation terminal whose lead-edit overlap is a KNOWN zero (a
 *                      null overlap is not a zero: it falls through to `unmeasured`) AND whose
 *                      touched-path set is known: "touched paths unavailable -> unmeasured"
 *                      clause (an incomplete path set must never read as
 *                      an accepted launch).
 *
 * @param {object} facts the literal `delegateFactsFromPayload` produced
 * @returns {'accepted'|'reworked'|'redone'|'failed'|'unmeasured'}
 */
function labelDelegate(facts) {
  try {
    const f = facts && typeof facts === 'object' ? facts : {};
    const terminal = typeof f.terminal_status === 'string' ? f.terminal_status : null;
    const generation = _intOrNull(f.generation);
    const overlap = _intOrNull(f.lead_edits_overlap_n);
    const touchedPaths = _intOrNull(f.touched_paths_n);
    if (terminal === 'failed') return 'failed';
    if (STOPPED_FAILURE_CLASSES.has(f.failure_class) && !(generation !== null && generation >= 2)) return 'failed';
    // HANDLE: an unknown terminal has no rule -- unmeasured is the honest reading, never a throw.
    if (terminal !== 'report_ready' && terminal !== 'exited') return 'unmeasured';
    if (overlap !== null && overlap >= 1) return 'redone';
    if (generation !== null && generation >= 2) return 'reworked';
    if (generation === 1 && overlap === 0 && touchedPaths !== null) return 'accepted';
    // HANDLE: generation unknown, an overlap that is neither 0 nor >= 1, or no touched-path set
    // to have checked the overlap against -- unmeasured, never an optimistic `accepted`.
    return 'unmeasured';
  } catch {
    // HANDLE: a facts object the rule cannot read is unmeasured, never a throw on the tick path.
    return 'unmeasured';
  }
}

/**
 * The row's separate `landed` bit. `1` when a landing job reports `state` landed
 * with its `tip` landing inside LANDING_WINDOW_MS after the worker's terminal; `0` when a landing
 * record exists and says otherwise; `null` when there is no landing record at all.
 * @returns {0|1|null}
 */
function landedOf(facts) {
  try {
    const f = facts && typeof facts === 'object' ? facts : {};
    const landing = f.landing && typeof f.landing === 'object' ? f.landing : null;
    if (!landing) return null;
    if (landing.state !== 'landed') return 0;
    const landedAt = _toMs(landing.landed_at);
    const terminalAt = _toMs(f.terminal_at);
    if (landedAt === null || terminalAt === null) return 0;
    const delta = landedAt - terminalAt;
    return delta >= 0 && delta <= LANDING_WINDOW_MS ? 1 : 0;
  } catch {
    // HANDLE: an unreadable landing record is "no landing evidence", never a throw.
    return null;
  }
}

/**
 * Derive the row's label from its stored facts. Pure and total — a malformed facts
 * object reads as `unmeasured`, never a throw on the lead's tool-call path.
 * @param {'explore'|'wait-watch'} kind
 * @param {object} facts
 * @returns {{decision:string|null, label:string|null, report_rows:number|null,
 *            helper_usd:number|null, seconds_to_report:number|null}}
 */
/** The one answer for "this row cannot be measured": it is excluded from `closed`. */
const UNMEASURED = Object.freeze({
  decision: 'unmeasured', label: null, report_rows: null, helper_usd: null, seconds_to_report: null,
});

function labelFromFacts(kind, facts) {
  try {
    if (kind === 'explore') return _labelExplore(facts);
    if (kind === 'wait-watch') return _labelWaitWatch(facts);
  } catch {
    // HANDLE: a facts object the rule cannot read is unmeasured, never a failed tool call.
    return UNMEASURED;
  }
  // HANDLE: an unknown kind has no rule -- unmeasured is the honest reading, never a throw.
  return UNMEASURED;
}

module.exports = {
  ACT_TOOLS,
  DELEGATE_LABELS,
  LABEL_VERSION,
  LANDING_WINDOW_MS,
  STOPPED_FAILURE_CLASSES,
  TERMINAL_STATUSES,
  WAIT_TOOLS,
  countReportRows,
  delegateFactsFromPayload,
  factsFromPayload,
  labelDelegate,
  labelFromFacts,
  labelLateEnd,
  labelSilentTick,
  labelWatcherWake,
  landedOf,
  workerPayloadOf,
};
