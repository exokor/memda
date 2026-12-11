'use strict';

// The deterministic "committee" that gives EVERY delegate row a verdict at $0.
//
// The shape: a fixed, versioned list of programs over the facts the
// row already froze decides most rows, and only the ones the committee cannot decide are escalated to
// the pinned Opus grader (lead-call-hook.js). This module is PURE and TOTAL: it imports nothing
// from the store, does no I/O, reads nothing but its two arguments, and never throws — a row whose
// facts are garbage abstains rather than taking a lead's tool call down.
//
// The verdict is TELEMETRY: nothing here changes a cell state, a route or a champion. The
// observable label (label.js) stays the primary signal.
//
//   fail    := any HARD check === false
//   pass    := no check === false AND known >= MIN_KNOWN_FOR_PASS
//   abstain := otherwise;  confidence := round(known / CHECKS.length, 2)
//
// A soft check that is false blocks `pass` but never forces `fail` — only the three hard checks
// (terminal_ok, not_failed, not_redone) can fail a row.

const PV_VERSION = 1;

// Provenance: REPORT_MIN_CHARS is the nearest-rank p10 of json_extract(facts_json,'$.report_chars')
// over kind='delegate' rows whose report_chars > 0. Zero-length rows are excluded because every one of
// them is a failed worker (all of them have terminal_status 'failed' or no report source); over
// measured labels alone the p10 is 0, which would make the check vacuous.
const REPORT_MIN_CHARS = 3467;
const SCOPE_SLACK = 2;            // touched_paths_n may exceed task.files_n by this many
const MIN_KNOWN_FOR_PASS = 5;     // Fewer known checks than this can never pass -> abstain
const CITATION_CLASSES = new Set(['review', 'census', 'explore', 'measure']);
const CHECKS = Object.freeze([
  // [id, hard, reads, fn(f, x) -> true | false | null (null = unknown)]
  ['terminal_ok',     true,  'terminal_status',              (f) => (f.terminal_status == null ? null : (f.terminal_status === 'report_ready' || f.terminal_status === 'exited'))],
  ['not_failed',      true,  'failure_class',                (f) => (f.terminal_status == null ? null : f.failure_class == null)],
  ['not_redone',      true,  'lead_edits_overlap_n',         (f) => (f.lead_edits_overlap_n == null ? null : f.lead_edits_overlap_n === 0)],
  ['first_try',       false, 'generation',                   (f) => (f.generation == null ? null : f.generation === 1)],
  ['report_present',  false, 'report_chars',                 (f) => (f.report_chars == null ? null : f.report_chars >= REPORT_MIN_CHARS)],
  ['report_evidence', false, 'report_citation_rows',         (f, x) => (x.needsCitations ? (f.report_citation_rows == null ? null : f.report_citation_rows >= 1) : true)],
  ['scope_kept',      false, 'touched_paths_n, task.files_n', (f, x) => ((x.profile !== 'implementation' || f.touched_paths_n == null || !f.task || f.task.files_n == null) ? null : f.touched_paths_n <= f.task.files_n + SCOPE_SLACK)],
  ['spend_sane',      false, 'worker_spend_usd',             (f, x) => ((f.worker_spend_usd == null || x.classUsdP95 == null) ? null : f.worker_spend_usd <= x.classUsdP95)],
]);

/** The per-check context derived from the caller's `extras` — computed once, read by every check. */
function _contextOf(extras) {
  const x = extras && typeof extras === 'object' ? extras : {};
  const taskClass = typeof x.taskClass === 'string' && x.taskClass ? x.taskClass : null;
  // `classUsdP95` is `number | null`, and NULL MEANS UNKNOWN (the caller has no p95 for this task
  // class yet — the store's own call passes it). `Number(null)` is 0, so a bare `Number(...)` would
  // read "no budget known" as "$0 budget" and make `spend_sane` false for every priced row.
  const rawP95 = x.classUsdP95;
  const p95 = rawP95 === null || rawP95 === undefined || rawP95 === '' ? NaN : Number(rawP95);
  return {
    profile: typeof x.profile === 'string' ? x.profile : undefined,
    taskClass,
    classUsdP95: Number.isFinite(p95) ? p95 : null,
    needsCitations: taskClass != null && CITATION_CLASSES.has(taskClass),
  };
}

/**
 * @param {object} facts   the row's facts_json (label.js's `delegateFactsFromPayload` literal)
 * @param {{profile?:string, taskClass?:string, classUsdP95?:number|null}} [extras]
 * @returns {{verdict:'pass'|'fail'|'abstain', confidence:number, checks:Record<string,boolean|null>, version:number}}
 *   fail    := any HARD check === false
 *   pass    := no check === false AND known >= MIN_KNOWN_FOR_PASS
 *   abstain := otherwise;  confidence := round(known / CHECKS.length, 2)
 *   needsCitations := taskClass in CITATION_CLASSES. Never throws: non-object facts -> all checks
 *   null -> abstain, confidence 0.
 */
function programVerdict(facts, extras = {}) {
  const x = _contextOf(extras);
  // HANDLE: a non-object (or array) facts literal has no observable inputs at all — every check is
  // unknown by construction, so the row abstains with confidence 0 rather than reading `{}` as facts.
  const f = facts && typeof facts === 'object' && !Array.isArray(facts) ? facts : null;
  const checks = {};
  let known = 0;
  let anyFalse = false;
  let anyHardFalse = false;
  for (const [id, hard, , fn] of CHECKS) {
    let value = null;
    if (f) {
      try {
        value = fn(f, x);
      } catch {
        // HANDLE: a check that could not be evaluated is unknown, never a false verdict — the row
        // still gets a verdict from the checks that did run.
        value = null;
      }
    }
    if (value === true || value === false) {
      known += 1;
      checks[id] = value;
      if (value === false) {
        anyFalse = true;
        if (hard) anyHardFalse = true;
      }
    } else {
      checks[id] = null;
    }
  }
  let verdict;
  if (anyHardFalse) verdict = 'fail';
  else if (!anyFalse && known >= MIN_KNOWN_FOR_PASS) verdict = 'pass';
  else verdict = 'abstain';
  const confidence = Math.round((known / CHECKS.length) * 100) / 100;
  return { verdict, confidence, checks, version: PV_VERSION };
}

module.exports = {
  programVerdict,
  PV_VERSION,
  CHECKS,
  REPORT_MIN_CHARS,
  SCOPE_SLACK,
  MIN_KNOWN_FOR_PASS,
  CITATION_CLASSES,
};
