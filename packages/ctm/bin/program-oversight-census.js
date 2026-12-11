#!/usr/bin/env node
'use strict';

// the read-only program-oversight census: the EM/TL oversight numbers in are reproducible
// by anyone instead of living in a throwaway script.
//
//   node packages/ctm/bin/program-oversight-census.js --data-dir <dir> [--pretty] [--json]
//   node packages/ctm/bin/program-oversight-census.js --data-dir <dir> --check [--json] \
//        [--thresholds <json-file>] [--unacked-max n] [--unverified-completed-max n] [--stall-response-min n]
//
// EXIT CODES. 0 = the document printed (with or without --check, when every gate passes);
//             2 = bad input (no <dir>/core.db, an unreadable/invalid --thresholds file, an unknown
//             flag) — the reason is a `db_not_found` / `thresholds_invalid` / `usage` error object;
//             1 = --check failed, or --check refused because a gated metric could not be computed
//             (`check_unsupported`). A metric that cannot be evaluated is NEVER a pass.
//
// READ-ONLY, PROVABLY. The store is opened `{ readOnly: true }` and this file has no write path of
// its own: every statement it prepares is a SELECT or a read-only `PRAGMA table_info`, and it never
// executes a statement it did not prepare — tests/program-oversight-census.test.js asserts both
// and a `CREATE TABLE` on the handle this file opens throws
// `attempt to write a readonly database`. No write to a real store, ever; no network; no repo require.
//
// ROBUSTNESS RULES (it is copied to and run on other machines, incl. Linux boxes, with no install):
//   * node builtins only (`node:sqlite`, `node:fs`, `node:os`, `node:path`);
//   * every metric is computed inside `shaped()`, so a missing table/column yields `null` for that
//     metric instead of a throw, and the reason lands in `errors[]`;
//   * a metric whose source table/column is absent is BLANKED to `null` (never 0) and named in
// `unavailable[]` together with the metrics it blanks — contract, so a schema drift
// reads as missing, not as an improvement;
//   * `--check` refuses (`check_unsupported`, exit 1) rather than passing vacuously on such metrics.
//
// The metric definitions this census actually measures are on each group's `note`; `sources` names
// the table/column behind every metric group; `unsupported[]` lists the metrics the schema cannot
// support at all, with why.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---------------------------------------------------------------------------------------------
// thresholds. Ratios in 0..1, fleet-level.

const DEFAULT_THRESHOLDS = Object.freeze({
  unacked_max: 0.6,
  unverified_completed_max: 0.1,
  stall_response_min: 0.6,
});

const THRESHOLD_KEYS = Object.freeze(Object.keys(DEFAULT_THRESHOLDS));
const FLAG_TO_KEY = Object.freeze({
  '--unacked-max': 'unacked_max',
  '--unverified-completed-max': 'unverified_completed_max',
  '--stall-response-min': 'stall_response_min',
  '--unchanged-max': 'unchanged_max',
});

// The gated metrics, one row per row that is gated. `sources` is what the metric is computed
// from: if any of those is unavailable the metric is null and the gate refuses instead of passing.
const GATES = Object.freeze([
  {
    id: 'unacked_report_fraction',
    path: 'latency.unacknowledged_fraction',
    op: 'max',
    key: 'unacked_max',
    sources: ['program_reports.at', 'program_events.created_at_ms', 'program_events.kind', 'program_lanes.ctm_session_id', 'program_lanes.ended_json'],
  },
  {
    id: 'unverified_completed_fraction',
    path: 'verification_completed_lanes.without_any_evidence_fraction',
    op: 'max',
    key: 'unverified_completed_max',
    sources: ['program_lanes.ended_json', 'program_reports.push_json', 'program_reports.landing_job_id', 'program_reports.decision_json', 'program_reports.waiting_on_json', 'program_reports.summary'],
  },
  {
    id: 'stall_response_fraction',
    path: 'stalls.answered_fraction',
    op: 'min',
    key: 'stall_response_min',
    sources: ['program_events.payload_json', 'program_events.created_at_ms', 'program_lanes.ctm_session_id', 'program_lanes.slug', 'program_lanes.stall_count'],
  },
]);

// Which metric paths each source table/column feeds, so a drift in the schema names the metrics it
// blanks rather than silently answering 0. Paths are relative to `totals` and, where the
// same path exists on a per-program row, to that row as well. A source with no metric here is not a
// census input and gets no `unavailable[]` row.
const METRIC_SOURCES = Object.freeze({
  programs: ['programs', 'programs.created_at'],
  program_lanes: [
    'lanes', 'lanes.open', 'lanes.ended', 'lanes.by_class', 'lanes.by_outcome', 'lanes.by_end_actor',
    'lanes.lifetime_sec', 'lanes.by_model_tier', 'verification_completed_lanes',
  ],
  'program_lanes.ended_json': [
    'lanes.open', 'lanes.ended', 'lanes.by_outcome', 'lanes.by_end_actor', 'lanes.lifetime_sec',
    'verification_completed_lanes.ended_completed', 'verification_completed_lanes.zero_reports',
    'verification_completed_lanes.without_any_evidence',
    'verification_completed_lanes.without_any_evidence_fraction',
    'verification_completed_lanes.evidence_fraction',
  ],
  'program_lanes.lane_class': ['lanes.by_class'],
  'program_lanes.model_choice_json': ['lanes.by_model_tier', 'lanes.by_model', 'lanes.by_model_source'],
  'program_lanes.stall_count': ['lanes.stall_count_sum', 'stalls.lanes_ever_stalled', 'stalls.lanes_ever_stalled_fraction'],
  'program_lanes.ctm_session_id': [
    'em_actions.lane_messages', 'em_actions.lanes_messaged', 'em_actions.distinct_em_sessions',
    'em_actions.lane_messages_per_report_ratio', 'latency', 'stalls.answered_by_em_within_30min',
    'stalls.answered_fraction',
  ],
  'program_lanes.slug': ['stalls.lanes_ever_stalled', 'stalls.lanes_ever_stalled_fraction'],
  'program_lanes.created_at': ['lanes.lifetime_sec'],
  program_reports: ['reports', 'reports.count', 'reports.per_lane', 'reports.by_state', 'latency'],
  'program_reports.at': ['latency', 'latency.reports', 'latency.unacknowledged_fraction', 'latency.acknowledged_fraction'],
  'program_reports.state': ['reports.by_state'],
  'program_reports.summary': ['reports.claims_done'],
  'program_reports.question': ['reports.with_question'],
  'program_reports.waiting_on_json': ['reports.with_waiting_on', 'reports.structured_evidence'],
  'program_reports.landing_job_id': ['reports.with_landing_job_id', 'reports.structured_evidence', 'verification_completed_lanes.without_any_evidence', 'verification_completed_lanes.without_any_evidence_fraction'],
  'program_reports.push_json': [
    'reports.with_push_target', 'reports.structured_evidence',
    'verification_completed_lanes.with_push_target',
    'verification_completed_lanes.without_any_evidence',
    'verification_completed_lanes.without_any_evidence_fraction',
    'verification_completed_lanes.evidence_fraction',
  ],
  'program_reports.decision_json': ['reports.with_tl_decision', 'reports.structured_evidence', 'verification_completed_lanes.without_any_evidence', 'verification_completed_lanes.without_any_evidence_fraction'],
  program_events: ['wake', 'wake.events_total', 'em_actions.lane_messages', 'stalls.watchdog_alerts', 'latency'],
  'program_events.kind': ['wake.by_kind', 'wake.events_total', 'em_actions.lane_messages', 'stalls.watchdog_alerts', 'latency.reports'],
  'program_events.payload_json': ['stalls.watchdog_by_type', 'em_actions.lane_messages.by_notice', 'em_actions.lane_messages.by_text_proxy'],
  'program_events.state': ['wake.by_state', 'em_actions.lane_messages.delivered'],
  'program_events.last_error': ['wake.by_last_error', 'wake.ride_rows_by_verdict'],
  'program_events.created_at_ms': ['wake.events_total', 'latency', 'stalls.answered_by_em_within_30min', 'stalls.answered_fraction'],
  'program_events.next_retry_at_ms': ['wake.ride_rows_by_hold_24h', 'wake.ride_rows_union'],
  'program_events.delivered_at_ms': ['em_actions.lane_messages.delivered'],
  program_rulings: ['owner.rulings', 'owner.rulings_global', 'em_actions.rulings'],
  program_grants: ['owner.grants', 'em_actions.grants', 'em_actions.grants.count'],
  program_questions: ['owner.questions', 'owner.questions_open', 'owner.questions_answered', 'em_actions.questions'],
  program_members: ['members', 'em_actions.distinct_em_sessions'],
  program_batches: ['em_actions.batches'],
  program_batch_members: ['verification_completed_lanes.with_batch_membership'],
});

// Tables the census reads, and the columns whose absence changes a metric (not merely the view).
const READ_TABLES = Object.freeze([
  'programs', 'program_lanes', 'program_reports', 'program_events', 'program_rulings',
  'program_grants', 'program_questions', 'program_members', 'program_batches',
  'program_batch_members', 'program_inbox',
]);
const REQUIRED_COLUMNS = Object.freeze({
  program_lanes: ['ended_json', 'lane_class', 'model_choice_json', 'stall_count', 'ctm_session_id', 'created_at'],
  program_reports: ['state', 'summary', 'question', 'waiting_on_json', 'landing_job_id', 'push_json', 'decision_json', 'at'],
  program_events: ['kind', 'payload_json', 'state', 'created_at_ms', 'next_retry_at_ms', 'delivered_at_ms', 'last_error'],
});

// ---------------------------------------------------------------------------------------------
// stats helpers

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Nearest-rank p90 (ceil(0.9*n)-th value, 1-indexed) — the simple, explainable reading. */
function p90(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.max(1, Math.ceil(0.9 * s.length)) - 1;
  return s[idx];
}

function dist(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!nums.length) return { n: 0, median: null, p90: null, max: null, min: null };
  return {
    n: nums.length,
    median: Math.round(median(nums) * 1000) / 1000,
    p90: Math.round(p90(nums) * 1000) / 1000,
    max: Math.max(...nums),
    min: Math.min(...nums),
  };
}

function countBy(items, keyFn) {
  const out = {};
  for (const item of items) {
    const k = keyFn(item);
    const name = k === null || k === undefined || k === '' ? '(none)' : String(k);
    out[name] = (out[name] || 0) + 1;
  }
  return out;
}

function ratio(part, whole) {
  if (!whole) return null;
  return Math.round((part / whole) * 10000) / 10000;
}

/** for every TL report, the EM's next action on that lane, and whether one came BEFORE the
 * lane's next TL report (an unacknowledged report). `reportsByLane` maps ticket -> reports sorted by
 * `at`; `emActionMsByLane` maps ticket -> sorted epoch-ms EM actions (lane.message to the lane, or an
 * EM end). PURE over its inputs.
 */
function computeLatency(reportsByLane, emActionMsByLane) {
  const latenciesSec = [];
  let acknowledged = 0;
  let unacknowledged = 0;
  let lastReportNeverActed = 0;
  let reports = 0;
  for (const [ticketId, arr] of reportsByLane) {
    const actions = emActionMsByLane.get(ticketId) || [];
    for (let i = 0; i < arr.length; i += 1) {
      const r = arr[i];
      if (r.atMs === null) continue;
      reports += 1;
      const nextReport = i + 1 < arr.length ? arr[i + 1].atMs : null;
      const next = actions.find((t) => t > r.atMs);
      const inWindow = next !== undefined && (nextReport === null || next <= nextReport);
      if (inWindow) {
        acknowledged += 1;
        latenciesSec.push((next - r.atMs) / 1000);
      } else {
        unacknowledged += 1;
        if (next === undefined) lastReportNeverActed += 1;
      }
    }
  }
  return {
    reports,
    acknowledged_before_next_report: acknowledged,
    acknowledged_fraction: ratio(acknowledged, reports),
    unacknowledged_before_next_report: unacknowledged,
    unacknowledged_fraction: ratio(unacknowledged, reports),
    never_acted_on_at_all: lastReportNeverActed,
    seconds_to_next_action: dist(latenciesSec),
  };
}

function msOf(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? t : null;
}

function safeJson(text) {
  if (text === null || text === undefined) return null;
  if (typeof text === 'object') return text;
  try {
    return JSON.parse(String(text));
  } catch {
    return null; // expected: a hand-edited / torn JSON column is not a record, never a crash
  }
}

function clip(text, max = 200) {
  const s = String(text === null || text === undefined ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

// ---------------------------------------------------------------------------------------------
// row-level helpers shared by the per-program pass and the totals pass, so the two can never
// disagree about what one lane's reports or one alert's answer mean. PURE over their arguments.

/** Does this `program_reports` row carry anything a machine can check? (evidence coverage) */
function hasStructuredEvidence(report) {
  return Boolean((report.push && report.push.sha) || report.landingJobId || report.decision || report.waitingOn);
}

/** The completed-lane evidence test: the structured fields, or a commit sha quoted in the prose. */
function hasEvidence(report) {
  return hasStructuredEvidence(report) || COMMIT_SHA_RE.test(report.summary);
}

/** Ended lanes -> their lifetime in seconds (`created_at` -> `ended_json.at`); unreadable ones dropped. */
function laneLifetimesSec(endedLanes) {
  return endedLanes
    .map((l) => {
      const a = msOf(l.createdAt);
      const b = msOf(l.endedAt);
      return a !== null && b !== null ? (b - a) / 1000 : null;
    })
    .filter((v) => v !== null);
}

/** Reports -> one count per lane that reported anything, as a flat list (for `dist`). */
function perLaneReportCounts(reports) {
  return [...new Set(reports.map((r) => r.ticketId))]
    .map((id) => reports.filter((r) => r.ticketId === id).length);
}

/** Reports -> `ticket_id` -> that lane's reports, oldest first. */
function reportsByLaneMap(reports) {
  const byLane = new Map();
  for (const r of reports) {
    if (!byLane.has(r.ticketId)) byLane.set(r.ticketId, []);
    byLane.get(r.ticketId).push(r);
  }
  for (const arr of byLane.values()) arr.sort((a, b) => (a.atMs || 0) - (b.atMs || 0));
  return byLane;
}

/** `ticket_id` -> sorted epoch-ms EM actions on that lane: a lane message addressed to the lane's
 * session (`emToLane`, already narrowed to the caller's population) or the lane end recorded with
 * `ended_json.by=em`. A lane_end/lane_resume/lane_model act writes no event row (`unsupported`). */
function emActionTimeline(emToLane, lanes, laneBySession) {
  const byLane = new Map();
  const add = (ticketId, at) => {
    if (!byLane.has(ticketId)) byLane.set(ticketId, []);
    byLane.get(ticketId).push(at);
  };
  for (const e of emToLane) {
    const lane = laneBySession.get(e.target);
    if (!lane || !Number.isFinite(e.createdAtMs)) continue;
    add(lane.ticketId, e.createdAtMs);
  }
  for (const l of lanes) {
    if (l.endedBy !== 'em') continue;
    const t = msOf(l.endedAt);
    if (t !== null) add(l.ticketId, t);
  }
  for (const arr of byLane.values()) arr.sort((a, b) => a - b);
  return byLane;
}

/** The completed lanes joined to their reports' evidence. `reports` may be the whole store or one
 * program's slice — the join is by ticket_id either way, so the two passes agree by construction. */
function completedLaneEvidence(completedLanes, reports) {
  return completedLanes.map((l) => {
    const rs = reports.filter((r) => r.ticketId === l.ticketId);
    return {
      ticketId: l.ticketId,
      slug: l.slug,
      reports: rs.length,
      job: rs.some((r) => r.landingJobId),
      push: rs.some((r) => r.push && r.push.sha),
      evidence: rs.some(hasEvidence),
    };
  });
}

/** Stall facts tied to a lane, and how many the EM answered inside EM_ACTION_WINDOW_MS. `resolveLane`
 * is the caller's own lookup — the per-program pass also honours a bare slug among its own lanes. */
function stallAnswerFacts(stallAlerts, resolveLane, emActionMsByLane) {
  let tied = 0;
  let answered = 0;
  for (const e of stallAlerts) {
    const lane = resolveLane(e);
    if (!lane) continue;
    tied += 1;
    const actions = emActionMsByLane.get(lane.ticketId) || [];
    if (actions.some((t) => t > e.createdAtMs && t - e.createdAtMs <= EM_ACTION_WINDOW_MS)) answered += 1;
  }
  return { tied, answered };
}

/** The `watchdog.alert` rows of an event set, and the subset worth counting as a stall signal.
 * `includeLaneSilent` adds the `lane.silent` facts the per-program pass counts and the fleet pass
 * never has — that difference is a flag here rather than a silent divergence between the two. */
function watchdogFacts(events, { includeLaneSilent = false } = {}) {
  const watchdog = events.filter((e) => e.kind === 'watchdog.alert');
  const stallAlerts = events.filter(
    (e) => (e.kind === 'watchdog.alert' && STALL_ALERT_TYPES.has(String(e.payload.type || '')))
      || (includeLaneSilent && e.kind === 'lane.silent'),
  );
  return { watchdog, stallAlerts };
}

const WAKE_NOTE = 'RIDE = next_retry_at_ms - created_at_ms >= 12 h (lib/program/events.js#RIDE_HOLD_MS is 24 h) '
  + 'or last_error=ride_expired. DROP facts are never written to program_events, so the dropped '
  + 'class is not observable here (see unsupported).';

/** The wake-budget shape of an event set: how many facts there are, how they classify, and how many
 * are parked (RIDE) rather than delivered. DROP facts are never written at all (`unsupported`). */
function wakeFacts(events) {
  const rideRows = events.filter((e) => e.rideByHold || e.rideByVerdict);
  return {
    events_total: events.length,
    by_kind: countBy(events, (e) => e.kind),
    by_state: countBy(events, (e) => e.state),
    by_last_error: countBy(events.filter((e) => e.lastError), (e) => e.lastError),
    ride_rows_by_hold_24h: events.filter((e) => e.rideByHold).length,
    ride_rows_by_verdict: events.filter((e) => e.rideByVerdict).length,
    ride_rows_union: rideRows.length,
    push_rows: events.length - rideRows.length,
    dropped_rows_recorded: events.filter((e) => e.state === 'target_gone' && /ride_expired/.test(String(e.lastError || ''))).length,
    note: WAKE_NOTE,
  };
}

// ---------------------------------------------------------------------------------------------
// db helpers (all failure-tolerant)

function tableExists(db, name) {
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
    return Boolean(row);
  } catch (error) {
    return false;
  }
}

function columnsOf(db, name) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${name})`).all();
    return new Set(rows.map((r) => String(r.name)));
  } catch (error) {
    return new Set(); // expected: no such table -> no columns
  }
}

function pick(row, names, cols) {
  for (const name of names) {
    if (cols.has(name) && row[name] !== undefined && row[name] !== null) return row[name];
  }
  return null;
}

/** Run `fn`; on throw, record the reason and answer `null`. */
function shaped(errors, label, fn) {
  try {
    return fn();
  } catch (error) {
    errors.push({ metric: label, error: String((error && error.message) || error) });
    return null;
  }
}

/** The read-only handle every metric is read through. Exported so a test can prove the readonly. */
function openStore(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(dbPath, { readOnly: true });
}

/**
 * Is this file a database at all? A missing TABLE is a drift (reported in `unavailable[]`); a file
 * that is not SQLite is a bad input, and node:sqlite defers that error to the first statement — so it
 * is asked once, here, instead of turning into ten silently-absent tables. Answers null when readable.
 */
function probeStore(db) {
  try {
    db.prepare('PRAGMA schema_version').get();
    return null;
  } catch (error) {
    return String((error && error.message) || error);
  }
}

// ---------------------------------------------------------------------------------------------
// classification (mirrors packages/ctm/lib/program/*; kept as literals so the script has no
// repo dependency)

// lib/program/delivery-class.js#PRODUCERS verdicts, as data.
const RIDE_KINDS = new Set([
  'ruling.changed',
  'attention:outcome:landed',
  'attention:outcome:canceled',
  'attention:outcome:superseded',
  'attention:released',
  'attention:background_task_lost',
  'session.reply:unanswered',
  'session.reply:expired',
]);
const DROP_REASONS = new Set([
  'working', 'ended',
  'host_overloaded', 'main_diverged',
  'program.watch', 'program.unwatch',
  'attention:landing:code_red',
]);
// lib/program/events.js#RIDE_HOLD_MS — a ride row is written 24 h out.
const RIDE_HOLD_MS = 86_400_000;
// lib/program/watchdog.js + watchdog-lane-steps.js + lane-silence.js alert types worth counting as
// stall/attention signals.
const STALL_ALERT_TYPES = new Set([
  'stall', 'lane_silent', 'wait_resolved_no_report', 'unacted_lane_message',
  'idle_done', 'lane_ready_open', 'lane_question_escalated', 'budget_exceeded',
]);
const EM_ACTION_WINDOW_MS = 30 * 60_000;

const CLAIM_DONE_RE = /\b(done|landed|complete[d]?|finished|shipped|merged|passed|green)\b/i;
const COMMIT_SHA_RE = /\b[0-9a-f]{7,40}\b/;
// A tighter net for the "this is a correction" example, where a bare `stop`/`fix` inside a long
// instruction is not what the reader is looking for.
const HARD_CORRECTION_RE = /\b(don't push|do not push|drop round|revert|incorrect|wrong|not what i|correction)\b/i;

function verdictOf(kind, payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const reason = String(p.reason || p.stage || p.type || p.state || '');
  const key = reason ? `${kind}:${reason}` : kind;
  if (p.kind) return 'push';
  if (DROP_REASONS.has(key) || DROP_REASONS.has(reason)) return 'drop';
  if (kind === 'lane.stage' && (reason === 'working' || reason === 'ended' || reason.startsWith('waiting/'))) return 'drop';
  if (RIDE_KINDS.has(key) || RIDE_KINDS.has(kind)) return 'ride';
  if (kind === 'watchdog.alert' && reason !== 'lane_question_escalated' && reason !== 'lane_silent') return 'ride';
  return 'push';
}

// ---------------------------------------------------------------------------------------------
// usage

const USAGE = `usage:
  node bin/program-oversight-census.js --data-dir <dir> [--pretty]
  node bin/program-oversight-census.js --data-dir <dir> --check [--json]
       [--thresholds <json-file>] [--unacked-max n] [--unverified-completed-max n]
       [--stall-response-min n] [--unchanged-max n]

  --data-dir <dir>            directory holding core.db (default ~/.memda/data). Opened READ-ONLY.
  --pretty                    indent the JSON document.
  --json                      print the JSON document (implicit without --check).
  --check                     compare the totals against the thresholds and print a check summary
                              instead of the document; exit 1 naming every failing metric.
  --thresholds <json-file>    JSON object overriding the defaults, e.g.
                              {"unacked_max":0.6,"unverified_completed_max":0.1,
                               "stall_response_min":0.6,"unchanged_max":0.02,
                               "baseline":{"latency.unacknowledged_fraction":0.635}}
  --unacked-max n             reports with no EM action before the lane's next report  (default 0.60)
  --unverified-completed-max n  completed lanes with no evidence record               (default 0.10)
  --stall-response-min n      lane-tied stall facts answered within 30 min            (default 0.60)
  --unchanged-max n           drift: each gated ratio may move at most n from the
                              baseline ratios in --thresholds. Needs a baseline; without
                              one the check refuses instead of passing (the repo owns the
                              checked-in ratchet).

exit 0 printed · 2 bad input (no core.db / bad --thresholds / unknown flag) · 1 --check failed or
refused (check_unsupported: a gated metric could not be computed).
`;

// ---------------------------------------------------------------------------------------------
// args

class UsageError extends Error {}

function parseArgs(argv) {
  const out = {
    dataDir: null, pretty: false, help: false, check: false, json: false,
    thresholdsPath: null, overrides: {},
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const takeValue = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new UsageError(`missing value for ${a}`);
      i += 1;
      return v;
    };
    if (a === '--data-dir' || a === '--dataDir') out.dataDir = takeValue();
    else if (a.startsWith('--data-dir=')) out.dataDir = a.slice('--data-dir='.length);
    else if (a.startsWith('--dataDir=')) out.dataDir = a.slice('--dataDir='.length);
    else if (a === '--pretty') out.pretty = true;
    else if (a === '--check') out.check = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--thresholds') out.thresholdsPath = takeValue();
    else if (a.startsWith('--thresholds=')) out.thresholdsPath = a.slice('--thresholds='.length);
    else if (FLAG_TO_KEY[a] || a.startsWith('--unacked-max=') || a.startsWith('--unverified-completed-max=')
      || a.startsWith('--stall-response-min=') || a.startsWith('--unchanged-max=')) {
      const eq = a.indexOf('=');
      const key = eq === -1 ? FLAG_TO_KEY[a] : FLAG_TO_KEY[a.slice(0, eq)];
      const raw = eq === -1 ? takeValue() : a.slice(eq + 1);
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new UsageError(`${a} expects a number, got ${JSON.stringify(raw)}`);
      out.overrides[key] = n;
    } else {
      throw new UsageError(`unknown argument: ${a}`);
    }
  }
  if (!out.dataDir) out.dataDir = path.join(os.homedir(), '.memda', 'data');
  if (out.dataDir.startsWith('~')) out.dataDir = path.join(os.homedir(), out.dataDir.slice(1));
  return out;
}

function readThresholds(thresholdsPath, overrides) {
  const thresholds = { ...DEFAULT_THRESHOLDS };
  let baseline = null;
  if (thresholdsPath) {
    let text;
    try {
      text = fs.readFileSync(thresholdsPath, 'utf8');
    } catch (error) {
      throw new UsageError(`cannot read --thresholds ${thresholdsPath}: ${(error && error.message) || error}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new UsageError(`--thresholds ${thresholdsPath} is not JSON: ${(error && error.message) || error}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new UsageError(`--thresholds ${thresholdsPath} must be a JSON object`);
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (key === 'baseline') {
        baseline = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
        continue;
      }
      if (!THRESHOLD_KEYS.includes(key) && key !== 'unchanged_max') {
        throw new UsageError(`--thresholds ${thresholdsPath}: unknown key ${key}`);
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new UsageError(`--thresholds ${thresholdsPath}: ${key} must be a number`);
      }
      thresholds[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) thresholds[key] = value;
  return { thresholds, baseline };
}

// ---------------------------------------------------------------------------------------------
// availability + blanking

function unavailableRefs(present, cols) {
  const refs = [];
  for (const table of READ_TABLES) {
    if (!present[table]) refs.push({ ref: table, kind: 'table' });
  }
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    if (!present[table]) continue; // the whole table is already named above
    for (const column of required) {
      if (!cols[table].has(column)) refs.push({ ref: `${table}.${column}`, kind: 'column' });
    }
  }
  return refs;
}

function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (cur === null || typeof cur !== 'object') return false;
    cur = cur[parts[i]];
  }
  if (cur === null || typeof cur !== 'object') return false;
  const last = parts[parts.length - 1];
  if (!(last in cur)) return false;
  cur[last] = value;
  return true;
}

/** Null every metric a missing source feeds — a metric that cannot be computed is null, never 0. */
function blankUnavailable(bucket, missing, prefix, blanked) {
  if (!bucket || typeof bucket !== 'object') return;
  for (const { ref } of missing) {
    for (const metricPath of METRIC_SOURCES[ref] || []) {
      if (setPath(bucket, metricPath, null)) blanked.add(`${prefix}${metricPath}`);
    }
  }
}

function buildUnavailable(missing) {
  return missing.map(({ ref, kind }) => {
    const metrics = (METRIC_SOURCES[ref] || []).map((p) => `totals.${p}`);
    if (kind === 'table') {
      return {
        metric_group: ref,
        metrics,
        why: metrics.length
          ? `table ${ref} does not exist in this database; the metrics it feeds are null (never 0)`
          : `table ${ref} does not exist in this database; no census metric reads it`,
      };
    }
    return {
      metric_group: ref,
      metrics,
      why: metrics.length
        ? `column ${ref} is absent in this database; the metrics it feeds are null (never 0)`
        : `column ${ref} is absent in this database; no census metric reads it`,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// the census

function collect(db) {
  const errors = [];
  const present = {};
  const cols = {};
  for (const t of READ_TABLES) {
    present[t] = tableExists(db, t);
    cols[t] = present[t] ? columnsOf(db, t) : new Set();
  }

  const all = (table, sql) => {
    if (!present[table]) return [];
    try {
      return db.prepare(sql).all();
    } catch (error) {
      errors.push({ metric: `read:${table}`, error: String((error && error.message) || error) });
      return [];
    }
  };

  // ---- raw reads --------------------------------------------------------------------------
  const programs = all('programs', 'SELECT * FROM programs');
  const lanes = all('program_lanes', 'SELECT * FROM program_lanes');
  const reports = all('program_reports', 'SELECT * FROM program_reports');
  const events = all('program_events', 'SELECT * FROM program_events');
  const rulings = all('program_rulings', 'SELECT * FROM program_rulings');
  const grants = all('program_grants', 'SELECT * FROM program_grants');
  const questions = all('program_questions', 'SELECT * FROM program_questions');
  const members = all('program_members', 'SELECT * FROM program_members');
  const batches = all('program_batches', 'SELECT * FROM program_batches');
  const batchMembers = all('program_batch_members', 'SELECT * FROM program_batch_members');

  // ---- normalised views -------------------------------------------------------------------
  const laneView = lanes.map((row) => {
    const ended = safeJson(pick(row, ['ended_json'], cols.program_lanes));
    const choice = safeJson(pick(row, ['model_choice_json'], cols.program_lanes));
    return {
      ticketId: String(row.ticket_id),
      programId: String(row.program_id),
      slug: row.slug,
      laneClass: row.lane_class,
      sessionId: row.ctm_session_id ? String(row.ctm_session_id) : null,
      model: choice && choice.model ? String(choice.model) : null,
      tier: choice && choice.tier ? String(choice.tier) : null,
      modelSource: choice && choice.source ? String(choice.source) : null,
      stallCount: Number(row.stall_count || 0),
      createdAt: pick(row, ['created_at'], cols.program_lanes),
      updatedAt: pick(row, ['updated_at'], cols.program_lanes),
      endedAt: ended && ended.at ? ended.at : null,
      endedBy: ended && ended.by ? String(ended.by) : null,
      outcome: ended && ended.outcome ? String(ended.outcome) : null,
      endedReason: ended && ended.reason ? String(ended.reason) : null,
      ended,
    };
  });
  const laneBySession = new Map();
  for (const l of laneView) if (l.sessionId) laneBySession.set(l.sessionId, l);
  const laneByTicket = new Map(laneView.map((l) => [l.ticketId, l]));

  const reportView = reports.map((row) => ({
    id: Number(row.id),
    ticketId: String(row.ticket_id),
    sessionId: row.ctm_session_id ? String(row.ctm_session_id) : null,
    state: row.state,
    summary: row.summary === null || row.summary === undefined ? '' : String(row.summary),
    question: pick(row, ['question'], cols.program_reports),
    // `waiting_on_json` is stored as the TEXT 'null' when a report has no wait (program-store.js
    // writes JSON.stringify(null)); normalise so a literal 'null' never counts as evidence.
    waitingOn: (() => {
      const parsed = safeJson(pick(row, ['waiting_on_json'], cols.program_reports));
      return parsed && typeof parsed === 'object' && Object.keys(parsed).length ? parsed : null;
    })(),
    landingJobId: pick(row, ['landing_job_id'], cols.program_reports),
    push: safeJson(pick(row, ['push_json'], cols.program_reports)),
    decision: safeJson(pick(row, ['decision_json'], cols.program_reports)),
    at: pick(row, ['at'], cols.program_reports),
    atMs: msOf(pick(row, ['at'], cols.program_reports)),
  }));

  const eventView = events.map((row) => {
    const payload = safeJson(pick(row, ['payload_json'], cols.program_events)) || {};
    const kind = String(row.kind);
    const createdAtMs = Number(pick(row, ['created_at_ms'], cols.program_events));
    const nextRetryAtMs = Number(pick(row, ['next_retry_at_ms'], cols.program_events));
    const holdMs = Number.isFinite(nextRetryAtMs) && Number.isFinite(createdAtMs)
      ? nextRetryAtMs - createdAtMs : null;
    const ticketId = payload.ticket_id ? String(payload.ticket_id) : null;
    const lane = ticketId ? laneByTicket.get(ticketId) : null;
    return {
      id: Number(row.id),
      programId: String(row.program_id),
      target: String(row.target_ctm_session_id),
      kind,
      payload,
      state: String(row.state),
      lastError: pick(row, ['last_error'], cols.program_events),
      createdAtMs,
      deliveredAtMs: Number(pick(row, ['delivered_at_ms'], cols.program_events)) || null,
      holdMs,
      rideByHold: holdMs !== null && holdMs >= RIDE_HOLD_MS / 2,
      rideByVerdict: verdictOf(kind, payload) === 'ride' || String(row.last_error || '') === 'ride_expired',
      verdict: verdictOf(kind, payload),
      ticketId,
      lane,
    };
  });

  const programIds = programs.map((p) => String(p.id));
  // A program row can be missing while its lanes exist (adopted / partial DB): keep those programs.
  for (const l of laneView) if (!programIds.includes(l.programId)) programIds.push(l.programId);

  function programFacts(programId) {
    const programRow = programs.find((p) => String(p.id) === programId) || null;
    const emSession = programRow && programRow.em_ctm_session_id ? String(programRow.em_ctm_session_id) : null;
    const pLanes = laneView.filter((l) => l.programId === programId);
    const ticketIds = new Set(pLanes.map((l) => l.ticketId));
    const sessionIds = new Set(pLanes.map((l) => l.sessionId).filter(Boolean));
    const pReports = reportView.filter((r) => ticketIds.has(r.ticketId));
    const pEvents = eventView.filter((e) => e.programId === programId);
    const pRulings = rulings.filter((r) => String(r.scope) === programId || String(r.scope) === 'global');
    const pGrants = grants.filter((g) => String(g.program_id) === programId);
    const pQuestions = questions.filter((q) => ticketIds.has(String(q.ticket_id)));
    const pMembers = members.filter((m) => String(m.program_id) === programId);
    const pBatches = batches.filter((b) => String(b.program_id) === programId);

    // ---- EM -> lane actions visible in the event log --------------------------------------
    const laneMessages = pEvents.filter((e) => e.kind === 'lane.message');
    const emToLane = laneMessages.filter((e) => sessionIds.has(e.target));
    const messagesToEm = laneMessages.filter((e) => emSession && e.target === emSession);
    const messagesToOther = laneMessages.filter((e) => !sessionIds.has(e.target) && e.target !== emSession);

    // EM action timeline per lane: a delivered/enqueued lane message is the EM's act on that lane.
    const emActionMsByLane = emActionTimeline(emToLane, pLanes, laneBySession);

    // ---- latency + acknowledgement --------------------------------------------------------
    const reportsByLane = reportsByLaneMap(pReports);

    const latencyFacts = computeLatency(reportsByLane, emActionMsByLane);

    // ---- lanes ----------------------------------------------------------------------------
    const endedLanes = pLanes.filter((l) => l.endedAt || l.endedBy);
    const openLanes = pLanes.filter((l) => !l.endedAt && !l.endedBy);
    const lifetimeSec = laneLifetimesSec(endedLanes);

    // ---- reports --------------------------------------------------------------------------
    const perLaneCounts = perLaneReportCounts(pReports);
    const withStructuredEvidence = pReports.filter(hasStructuredEvidence);
    const claimsDone = pReports.filter((r) => CLAIM_DONE_RE.test(r.summary));
    const shaInText = pReports.filter((r) => COMMIT_SHA_RE.test(r.summary));

    // ---- verification of "completed" lanes ------------------------------------------------
    const completed = pLanes.filter((l) => l.outcome === 'completed');
    const completedDetail = completedLaneEvidence(completed, pReports);
    const batchForLane = new Map();
    for (const bm of batchMembers) {
      if (bm.ticket_id) batchForLane.set(String(bm.ticket_id), String(bm.batch_id));
    }
    const completedWithBatch = completedDetail.filter((d) => batchForLane.has(d.ticketId));

    // ---- stalls / attention ---------------------------------------------------------------
    const { watchdog, stallAlerts } = watchdogFacts(pEvents, { includeLaneSilent: true });
    const { tied: stallAlertsTiedToLane, answered: answeredWithin30 } = stallAnswerFacts(
      stallAlerts,
      // This pass also honours a bare lane slug, but only among its own lanes.
      (e) => (e.ticketId ? laneByTicket.get(e.ticketId) : (e.payload.lane ? pLanes.find((l) => l.slug === e.payload.lane) : null)),
      emActionMsByLane,
    );
    const lanesEverStalled = pLanes.filter((l) => l.stallCount > 0
      || stallAlerts.some((e) => e.ticketId === l.ticketId || (e.payload.lane && e.payload.lane === l.slug)));

    // ---- wake budget ----------------------------------------------------------------------
    const wake = wakeFacts(pEvents);

    return {
      program_id: programId,
      slug: programRow ? programRow.slug : null,
      state: programRow ? programRow.state : null,
      em_ctm_session_id: emSession,
      created_at: programRow ? programRow.created_at : null,
      ended_at: programRow ? pick(programRow, ['ended_at'], cols.programs) : null,
      members: {
        em: pMembers.filter((m) => m.role === 'em').length,
        tl: pMembers.filter((m) => m.role === 'tl').length,
        distinct_sessions: new Set(pMembers.map((m) => String(m.ctm_session_id))).size,
      },
      lanes: {
        count: pLanes.length,
        open: openLanes.length,
        ended: endedLanes.length,
        by_class: countBy(pLanes, (l) => l.laneClass),
        by_outcome: countBy(endedLanes, (l) => l.outcome),
        by_end_actor: countBy(endedLanes, (l) => l.endedBy),
        lifetime_sec: dist(lifetimeSec),
        by_model_tier: countBy(pLanes, (l) => l.tier),
        by_model: countBy(pLanes, (l) => l.model),
        by_model_source: countBy(pLanes, (l) => l.modelSource),
        stall_count_sum: pLanes.reduce((n, l) => n + l.stallCount, 0),
      },
      reports: {
        count: pReports.length,
        lanes_with_reports: perLaneCounts.length,
        per_lane: dist(perLaneCounts),
        by_state: countBy(pReports, (r) => r.state),
        with_question: pReports.filter((r) => r.question).length,
        with_waiting_on: pReports.filter((r) => r.waitingOn).length,
        with_landing_job_id: pReports.filter((r) => r.landingJobId).length,
        with_push_target: pReports.filter((r) => r.push).length,
        with_tl_decision: pReports.filter((r) => r.decision).length,
        structured_evidence: { n: withStructuredEvidence.length, fraction: ratio(withStructuredEvidence.length, pReports.length) },
        claims_done: { n: claimsDone.length, fraction: ratio(claimsDone.length, pReports.length) },
        sha_in_text: { n: shaInText.length, fraction: ratio(shaInText.length, pReports.length) },
      },
      em_actions: {
        lane_messages: {
          count: emToLane.length,
          lanes_messaged: new Set(emToLane.map((e) => e.target)).size,
          per_lane: dist([...new Set(emToLane.map((e) => e.target))]
            .map((s) => emToLane.filter((e) => e.target === s).length)),
          by_notice: countBy(emToLane, (e) => e.payload.notice || '(plain)'),
          // PROXY ONLY: a lane.message carries no kind field (see unsupported), so these are text
          // heuristics over payload.text — reported so the reader can see the shape, never as a class.
          by_text_proxy: countBy(emToLane, (e) => {
            const t = String(e.payload.text || '');
            if (HARD_CORRECTION_RE.test(t)) return 'correction';
            if (/\?/.test(t)) return 'question';
            if (/\b(grant|approved|go ahead|standing go)\b/i.test(t)) return 'approval_or_go';
            if (/\b(fyi|no action|nothing for|stay idle)\b/i.test(t)) return 'fyi';
            return 'other';
          }),
          with_sender_identity: emToLane.filter((e) => e.payload.from).length,
          delivered: emToLane.filter((e) => e.state === 'delivered').length,
          target_gone: emToLane.filter((e) => e.state === 'target_gone').length,
          pending: emToLane.filter((e) => e.state === 'pending').length,
        },
        lane_messages_to_em_target: messagesToEm.length,
        lane_messages_other_target: messagesToOther.length,
        lane_ends_by_actor: countBy(endedLanes, (l) => l.endedBy),
        lane_ends_by_em_by_outcome: countBy(endedLanes.filter((l) => l.endedBy === 'em'), (l) => l.outcome),
        lane_ends_by_tl_by_outcome: countBy(endedLanes.filter((l) => l.endedBy === 'tl'), (l) => l.outcome),
        grants: {
          count: pGrants.length,
          by_state: countBy(pGrants, (g) => g.state),
          by_action: countBy(pGrants, (g) => g.action),
          requested_by_em: pGrants.filter((g) => emSession && String(g.requested_by) === emSession).length,
          granted_to_lanes: pGrants.filter((g) => sessionIds.has(String(g.grantee_session_id))).length,
        },
        rulings: {
          count: pRulings.length,
          program_scope: pRulings.filter((r) => String(r.scope) === programId).length,
          global_scope: pRulings.filter((r) => String(r.scope) === 'global').length,
          revoked: pRulings.filter((r) => r.revoked_at).length,
        },
        questions: {
          count: pQuestions.length,
          by_state: countBy(pQuestions, (q) => q.state),
          by_decided_by: countBy(pQuestions, (q) => q.decided_by),
          blocking: pQuestions.filter((q) => Number(q.blocking) === 1).length,
          overrides_default: pQuestions.filter((q) => Number(q.overrides_default) === 1).length,
        },
        batches: {
          count: pBatches.length,
          by_state: countBy(pBatches, (b) => b.state),
          with_commit_sha: pBatches.filter((b) => b.commit_sha).length,
          with_landing_job: pBatches.filter((b) => b.landing_job_id).length,
        },
        message_per_report_ratio: ratio(emToLane.length, pReports.length),
      },
      latency: {
        ...latencyFacts,
        note: 'Next EM action = the next program_events row of kind lane.message addressed to the lane '
          + 'session, or the lane end recorded with ended_json.by=em. EM lane_end/lane_resume/lane_model '
          + 'write no event row, so an EM act performed only that way is invisible here. A report is '
          + 'unacknowledged when no such action falls between it and the lane\'s next report.',
      },
      verification_completed_lanes: {
        ended_completed: completed.length,
        with_landing_job_id: completedDetail.filter((d) => d.job).length,
        with_push_target: completedDetail.filter((d) => d.push).length,
        with_batch_membership: completedWithBatch.length,
        zero_reports: completedDetail.filter((d) => d.reports === 0).length,
        without_any_evidence: completedDetail.filter((d) => !d.evidence).length,
        without_any_evidence_fraction: ratio(completedDetail.filter((d) => !d.evidence).length, completedDetail.length),
        evidence_fraction: ratio(completedDetail.filter((d) => d.evidence).length, completedDetail.length),
        detail: completedDetail,
      },
      stalls: {
        watchdog_alerts: watchdog.length,
        watchdog_by_type: countBy(watchdog, (e) => e.payload.type),
        stall_alerts: stallAlerts.length,
        stall_alerts_tied_to_lane: stallAlertsTiedToLane,
        answered_by_em_within_30min: answeredWithin30,
        answered_fraction: ratio(answeredWithin30, stallAlertsTiedToLane),
        lanes_ever_stalled: lanesEverStalled.length,
        lanes_ever_stalled_fraction: ratio(lanesEverStalled.length, pLanes.length),
      },
      owner: {
        questions_count: pQuestions.length,
        questions_open: pQuestions.filter((q) => q.state === 'open').length,
        questions_answered: pQuestions.filter((q) => q.state === 'answered').length,
        questions_defaulted: pQuestions.filter((q) => q.state === 'defaulted').length,
        questions_escalated: pQuestions.filter((q) => q.state === 'escalated').length,
        questions_withdrawn: pQuestions.filter((q) => q.state === 'withdrawn').length,
        rulings_count: pRulings.length,
        rulings_global: pRulings.filter((r) => String(r.scope) === 'global').length,
        grants_count: pGrants.length,
      },
      wake,
    };
  }

  const perProgram = shaped(errors, 'per_program', () => programIds.slice().sort().map(programFacts)) || [];

  // ---- totals (recomputed globally, not summed from rounded per-program numbers) ------------
  function totals() {
    const endedLanes = laneView.filter((l) => l.endedAt || l.endedBy);
    const lifetimeSec = endedLanes.map((l) => {
      const a = msOf(l.createdAt);
      const b = msOf(l.endedAt);
      return a !== null && b !== null ? (b - a) / 1000 : null;
    }).filter((v) => v !== null);
    const emSessions = new Set(programs.map((p) => String(p.em_ctm_session_id || '')));
    const sessionIds = new Set(laneView.map((l) => l.sessionId).filter(Boolean));
    const emToLane = eventView.filter((e) => e.kind === 'lane.message' && sessionIds.has(e.target));
    const perLaneCounts = perLaneReportCounts(reportView);
    const completed = laneView.filter((l) => l.outcome === 'completed');
    const completedDetail = completedLaneEvidence(completed, reportView);
    const emActionMsByLane = emActionTimeline(emToLane, laneView, laneBySession);
    const reportsByLane = reportsByLaneMap(reportView);
    const latencyFacts = computeLatency(reportsByLane, emActionMsByLane);
    const { watchdog, stallAlerts } = watchdogFacts(eventView);
    // A stall alert names its lane by payload.lane (slug) in most writers; payload.ticket_id only some.
    // Both are honoured here, exactly as in the per-program pass.
    const { tied, answered } = stallAnswerFacts(
      stallAlerts,
      (e) => (e.ticketId ? laneByTicket.get(e.ticketId) : null)
        || (e.payload.lane ? laneView.find((l) => l.slug === String(e.payload.lane)) : null),
      emActionMsByLane,
    );
    const wake = wakeFacts(eventView);

    return {
      programs: programIds.length,
      lanes: {
        count: laneView.length,
        open: laneView.filter((l) => !l.endedAt && !l.endedBy).length,
        ended: endedLanes.length,
        by_class: countBy(laneView, (l) => l.laneClass),
        by_outcome: countBy(endedLanes, (l) => l.outcome),
        by_end_actor: countBy(endedLanes, (l) => l.endedBy),
        lifetime_sec: dist(lifetimeSec),
        by_model_tier: countBy(laneView, (l) => l.tier),
      },
      reports: {
        count: reportView.length,
        per_lane: dist(perLaneCounts),
        by_state: countBy(reportView, (r) => r.state),
        with_push_target: reportView.filter((r) => r.push).length,
        with_landing_job_id: reportView.filter((r) => r.landingJobId).length,
        with_tl_decision: reportView.filter((r) => r.decision).length,
        structured_evidence: reportView.filter(hasStructuredEvidence).length,
        claims_done: reportView.filter((r) => CLAIM_DONE_RE.test(r.summary)).length,
      },
      em_actions: {
        lane_messages: emToLane.length,
        lane_messages_per_report_ratio: ratio(emToLane.length, reportView.length),
        lanes_messaged: new Set(emToLane.map((e) => e.target)).size,
        distinct_em_sessions: emSessions.size,
        grants: grants.length,
        rulings: rulings.length,
        questions: questions.length,
      },
      latency: latencyFacts,
      verification_completed_lanes: {
        ended_completed: completed.length,
        with_push_target: completedDetail.filter((d) => d.push).length,
        without_any_evidence: completedDetail.filter((d) => !d.evidence).length,
        without_any_evidence_fraction: ratio(completedDetail.filter((d) => !d.evidence).length, completedDetail.length),
        zero_reports: completedDetail.filter((d) => d.reports === 0).length,
      },
      stalls: {
        watchdog_alerts: watchdog.length,
        watchdog_by_type: countBy(watchdog, (e) => e.payload.type),
        stall_alerts_tied_to_lane: tied,
        answered_by_em_within_30min: answered,
        answered_fraction: ratio(answered, tied),
        lanes_ever_stalled: laneView.filter((l) => l.stallCount > 0
          || stallAlerts.some((e) => e.ticketId === l.ticketId || String(e.payload.lane || '') === l.slug)).length,
      },
      owner: {
        questions: questions.length,
        questions_open: questions.filter((q) => q.state === 'open').length,
        questions_answered: questions.filter((q) => q.state === 'answered').length,
        rulings: rulings.length,
        rulings_global: rulings.filter((r) => String(r.scope) === 'global').length,
        grants: grants.length,
      },
      wake: {
        events_total: wake.events_total,
        by_kind: wake.by_kind,
        by_state: wake.by_state,
        ride_rows_union: wake.ride_rows_union,
        by_last_error: wake.by_last_error,
      },
      members: {
        count: members.length,
        em: members.filter((m) => m.role === 'em').length,
        tl: members.filter((m) => m.role === 'tl').length,
      },
    };
  }

  const totalsJson = shaped(errors, 'totals', totals) || null;

  // ---- examples -----------------------------------------------------------------------------
  function examples() {
    const laneSessionIds = new Set(laneView.map((l) => l.sessionId).filter(Boolean));
    const emMessages = eventView
      .filter((e) => e.kind === 'lane.message' && laneSessionIds.has(e.target))
      .map((e) => ({ at: new Date(e.createdAtMs).toISOString(), slug: (laneBySession.get(e.target) || {}).slug || null, text: String(e.payload.text || '') }))
      .filter((m) => m.text);
    const pickList = [];
    const hardCorrections = emMessages.filter((m) => HARD_CORRECTION_RE.test(m.text));
    const shortest = [...emMessages].sort((a, b) => a.text.length - b.text.length);
    // One correction, one short rubber-stamp-style note, one standing-go/instruction, then recents —
    // the five that best show how the EM actually talks to a lane.
    for (const m of hardCorrections.slice(-1)) pickList.push({ kind: 'correction', ...m });
    for (const m of shortest.slice(0, 2)) {
      if (!pickList.some((p) => p.text === m.text)) pickList.push({ kind: 'shortest', ...m });
    }
    for (const m of emMessages.slice(-3).reverse()) {
      if (pickList.length >= 5) break;
      if (!pickList.some((p) => p.text === m.text)) pickList.push({ kind: 'recent', ...m });
    }
    for (const m of emMessages.slice(-4)) {
      if (pickList.length >= 5) break;
      if (!pickList.some((p) => p.text === m.text)) pickList.push({ kind: 'recent', ...m });
    }

    const reportPick = [];
    const ready = reportView.filter((r) => r.state === 'ready').slice(-2);
    for (const r of ready) reportPick.push({ kind: 'ready', ...r });
    const noEvidence = reportView.filter((r) => !r.landingJobId && !r.push).slice(-1);
    for (const r of noEvidence) reportPick.push({ kind: 'no_structured_evidence', ...r });
    const blocked = reportView.filter((r) => r.state === 'blocked' || r.state === 'waiting').slice(-1);
    for (const r of blocked) reportPick.push({ kind: r.state, ...r });
    for (const r of reportView.slice(-4)) {
      if (reportPick.length >= 5) break;
      if (!reportPick.some((p) => p.id === r.id)) reportPick.push({ kind: 'recent', ...r });
    }

    const fmtReport = (r) => ({
      kind: r.kind,
      at: r.at,
      lane_slug: (laneByTicket.get(r.ticketId) || {}).slug || null,
      state: r.state,
      has_landing_job_id: Boolean(r.landingJobId),
      has_push_target: Boolean(r.push && r.push.sha),
      summary: clip(r.summary, 200),
    });
    return {
      em_to_tl_messages: pickList.slice(0, 5).map((m) => ({ kind: m.kind, at: m.at, lane_slug: m.slug, text: clip(m.text, 200) })),
      tl_to_em_reports: reportPick.slice(0, 5).map(fmtReport),
    };
  }

  const examplesJson = shaped(errors, 'examples', examples) || { em_to_tl_messages: null, tl_to_em_reports: null };

  return { present, cols, errors, perProgram, totals: totalsJson, examples: examplesJson };
}

// ---- what the schema cannot support (structural, not a per-database drift) --------------------
const UNSUPPORTED = Object.freeze([
  {
    metric: 'em_actions.lane_model_changes',
    why: 'program_lanes.model_choice_json holds the CURRENT pick only; program_ops.js#laneModel overwrites it and no event/ledger row is written, so the number of EM model changes is unrecoverable.',
  },
  {
    metric: 'em_actions.lane_resumes',
    why: 'program_ops.js#laneResume writes no program_events row and no durable counter; only clearLaneEndedRecord/updated_at move, so resumes are not observable.',
  },
  {
    metric: 'em_actions.approvals_answered',
    why: 'lane.approval rows are the LANE->EM request (lib/program/lane-approvals.js). The EM approving a lane command is applied to the runtime session; the program tables carry no answer row.',
  },
  {
    metric: 'em_actions.lane_ends (separate from ended_json)',
    why: 'laneEnd writes only program_lanes.ended_json {at, by, outcome} — see lanes.by_end_actor. The EM-tier CLOSE verdict lives in ended_json.close, not in an event.',
  },
  {
    metric: 'em_actions.lane_messages by kind (correction/question/approval/FYI)',
    why: 'a lane.message payload is {text, from?, from_title?, from_line?} only; there is no kind field. The census therefore reports by_notice and a text regex as a proxy, which is a heuristic, not a recorded class.',
  },
  {
    metric: 'reports.by_stage_or_kind',
    why: 'program_reports has one state column (progress|waiting|ready|blocked|failed|dropped) and no stage/kind/type column; the report stage is derived (lib/program/stage.js) and only its event rendering keeps it.',
  },
  {
    metric: 'wake.dropped_rows',
    why: 'with CTM_WAKE_BUDGET on, a DROP verdict writes no program_events row at all (lib/program/events.js#enqueue), so dropped facts are unobservable in this database.',
  },
  {
    metric: 'wake.decision_per_event',
    why: 'the verdict (push/ride/drop) is not stored on the row. RIDE is inferred from next_retry_at_ms - created_at_ms >= 12 h (the 24 h hold) or last_error=ride_expired; that is a proxy that also catches long retry back-offs.',
  },
  {
    metric: 'reports.evidence_fields (commit sha / test result / file list)',
    why: 'program_reports has no committed-sha, test-result or file-list column: only push_json {remote_url, ref, sha}, landing_job_id, waiting_on_json, decision_json (TL decision). Coverage of real evidence is therefore measured by proxy (structured fields + a 7-40 hex regex over summary).',
  },
  {
    metric: 'lane -> landing job join',
    why: 'no column ties a lane to a landing job: a report may carry landing_job_id, and program_batches/program_batch_members can name one, but the batch tables may be empty and laneEnd never writes a job id. Verification of a "completed" lane is thus report-side only.',
  },
  {
    metric: 'drift (--unchanged-max)',
    why: 'a drift gate compares a ratio against a RECORDED baseline; the checked-in ratchet (lint/oversight-metrics.json) is not shipped here. Pass the baseline ratios inside --thresholds ({"baseline":{...}}) or the drift gate refuses as check_unsupported.',
  },
]);

const SOURCES = Object.freeze({
  'programs.*': 'programs.id, programs.slug, programs.state, programs.em_ctm_session_id, programs.created_at, programs.ended_at',
  'lanes.count/by_class/by_outcome/by_end_actor': 'program_lanes.ticket_id, lane_class, ended_json (.at, .by, .outcome, .reason)',
  'lanes.lifetime_sec': 'program_lanes.created_at -> ended_json.at',
  'lanes.by_model_tier/by_model/by_model_source': 'program_lanes.model_choice_json (.tier, .model, .source)',
  'lanes.stall_count_sum': 'program_lanes.stall_count',
  'lanes.open/ended': 'program_lanes.ended_json IS NULL',
  'reports.*': 'program_reports.id, ticket_id, state, summary, question, waiting_on_json, landing_job_id, push_json, decision_json, at',
  'reports.structured_evidence': 'program_reports.push_json.sha OR landing_job_id OR decision_json OR waiting_on_json',
  'reports.sha_in_text': 'regex [0-9a-f]{7,40} over program_reports.summary',
  'em_actions.lane_messages': 'program_events.kind=lane.message whose target_ctm_session_id is a lane session of the program',
  'em_actions.lane_messages.by_notice': 'program_events.payload_json.notice',
  'em_actions.lane_messages.with_sender_identity': 'program_events.payload_json.from',
  'em_actions.grants': 'program_grants.program_id, state, action, grantee_session_id, requested_by',
  'em_actions.rulings': 'program_rulings.scope, revoked_at',
  'em_actions.questions': 'program_questions.ticket_id, state, decided_by, blocking, overrides_default',
  'em_actions.batches': 'program_batches.program_id, state, commit_sha, landing_job_id; program_batch_members.ticket_id',
  'latency.seconds_to_next_em_action': 'program_reports.at -> next program_events.created_at_ms (kind=lane.message, target=lane session) or ended_json.at where ended_json.by=em',
  'latency.unacknowledged_fraction': 'program_reports rows with no later EM lane.message / EM end',
  'verification_completed_lanes.*': 'program_lanes.ended_json.outcome=completed joined to program_reports.landing_job_id / push_json / summary text',
  'verification_completed_lanes.without_any_evidence_fraction': 'completed lanes with no report carrying push_json.sha / landing_job_id / decision_json / waiting_on_json / a 7-40 hex sha in summary (the GATED unverified-completed ratio)',
  'stalls.watchdog_by_type': 'program_events.kind=watchdog.alert, payload_json.type',
  'stalls.lanes_ever_stalled': 'program_lanes.stall_count > 0 OR a watchdog alert naming the lane',
  'stalls.answered_by_em_within_30min': 'watchdog alert created_at_ms -> next lane.message created_at_ms for the same lane session within 30 min',
  'owner.*': 'program_questions.state; program_rulings.scope; program_grants.state',
  'wake.*': 'program_events.kind, state, last_error, next_retry_at_ms - created_at_ms, delivered_at_ms',
  'members.*': 'program_members.role',
});

// ---------------------------------------------------------------------------------------------
// the census document (the shape assert)

function censusDocument(args) {
  const dbPath = path.join(args.dataDir, 'core.db');
  if (!fs.existsSync(dbPath)) {
    return { code: 2, doc: { ok: false, error: 'db_not_found', db_path: dbPath } };
  }

  let db;
  try {
    db = openStore(dbPath);
  } catch (error) {
    return {
      code: 2,
      doc: {
        ok: false, error: 'db_open_failed', db_path: dbPath,
        errors: [{ metric: 'open', error: String((error && error.message) || error) }],
      },
    };
  }

  let collected = null;
  let failure = probeStore(db);
  let errorName = 'db_open_failed';
  try {
    if (failure === null) collected = collect(db);
  } catch (error) {
    // Never a throw out of main(): an unreadable/foreign file at <dir>/core.db is a bad input, and its
    // reason belongs in `errors[]` like every other failure this script reports.
    failure = String((error && error.message) || error);
    errorName = 'census_failed';
  } finally {
    db.close();
  }
  if (failure !== null) {
    return {
      code: 2,
      doc: { ok: false, error: errorName, db_path: dbPath, errors: [{ metric: 'census', error: failure }] },
    };
  }

  const { present, cols, errors, perProgram, totals, examples } = collected;
  const missing = unavailableRefs(present, cols);

  // a metric whose source is missing is null, never 0 — and `unavailable[]` names the metrics
  // it blanks, so a schema drift reads as missing rather than as an improvement.
  const blanked = new Set();
  blankUnavailable(totals, missing, 'totals.', blanked);
  for (const program of perProgram) blankUnavailable(program, missing, 'programs[].', blanked);

  const doc = {
    ok: true,
    generated_at: new Date().toISOString(),
    data_dir: args.dataDir,
    db_path: dbPath,
    node_version: process.version,
    tables_present: present,
    columns_seen: Object.fromEntries(Object.entries(cols).map(([t, s]) => [t, [...s]])),
    programs: perProgram,
    totals,
    examples,
    sources: SOURCES,
    unsupported: UNSUPPORTED,
    unavailable: buildUnavailable(missing),
    errors,
  };
  return { code: 0, doc };
}

// ---------------------------------------------------------------------------------------------
// --check

function sourceAvailable(ref, present, cols) {
  const dot = ref.indexOf('.');
  const table = dot === -1 ? ref : ref.slice(0, dot);
  const column = dot === -1 ? null : ref.slice(dot + 1);
  if (!present[table]) return false;
  if (!column) return true;
  return cols[table].has(column);
}

/** Evaluate the gates. Every gate is either evaluated (pass/fail) or refused — never silently passed. */
function evaluateThresholds(doc, thresholds, baseline) {
  const present = doc.tables_present || {};
  const cols = Object.fromEntries(Object.entries(doc.columns_seen || {}).map(([t, list]) => [t, new Set(list)]));
  const failures = [];
  const unsupported = [];
  const evaluated = [];

  if (!doc.totals) {
    return {
      ok: false, status: 'check_unsupported', thresholds, failures, evaluated,
      unsupported: [{ metric: 'totals', reason: 'the totals object could not be computed', missing: [], value: null }],
    };
  }

  for (const gate of GATES) {
    const value = getPath(doc.totals, gate.path);
    const threshold = thresholds[gate.key];
    if (typeof threshold !== 'number' || !Number.isFinite(threshold)) {
      unsupported.push({ metric: gate.id, path: gate.path, value: null, missing: [], reason: `no ${gate.key} threshold given` });
      continue;
    }
    if (value === null || value === undefined) {
      const missingSources = gate.sources.filter((ref) => !sourceAvailable(ref, present, cols));
      unsupported.push({
        metric: gate.id,
        path: gate.path,
        value: null,
        missing: missingSources,
        reason: missingSources.length ? 'schema_unsupported' : 'null_metric',
      });
      continue;
    }
    const failed = gate.op === 'max' ? value > threshold : value < threshold;
    const row = { metric: gate.id, path: gate.path, value, threshold, op: gate.op, failed };
    evaluated.push(row);
    if (failed) failures.push(row);
  }

  // Drift (unchanged-max): opt-in, and it needs the recorded ratios. Without them the gate
  // refuses instead of passing vacuously.
  if (typeof thresholds.unchanged_max === 'number' && Number.isFinite(thresholds.unchanged_max)) {
    if (!baseline || !Object.keys(baseline).length) {
      unsupported.push({
        metric: 'drift',
        path: 'totals.*',
        value: null,
        missing: [],
        reason: 'no_baseline: --unchanged-max needs baseline ratios ({"baseline":{"<metric path>":<ratio>}}), which owns',
      });
    } else {
      // Snapshot: the drift rows are appended to `evaluated` below, and a live iterator would walk
      // into them (drift of drift).
      for (const row of [...evaluated]) {
        const base = baseline[row.path];
        if (typeof base !== 'number' || !Number.isFinite(base)) {
          unsupported.push({ metric: `drift:${row.path}`, path: row.path, value: null, missing: [], reason: 'baseline_missing_for_metric' });
          continue;
        }
        const moved = Math.abs(row.value - base);
        const driftRow = { metric: `drift:${row.path}`, path: row.path, value: moved, threshold: thresholds.unchanged_max, op: 'max', baseline: base, failed: moved > thresholds.unchanged_max };
        evaluated.push(driftRow);
        if (driftRow.failed) failures.push(driftRow);
      }
    }
  }

  const status = unsupported.length ? 'check_unsupported' : (failures.length ? 'failed' : 'ok');
  return { ok: status === 'ok', status, thresholds, failures, evaluated, unsupported };
}

function getPath(obj, dotted) {
  let cur = obj;
  for (const part of dotted.split('.')) {
    if (cur === null || typeof cur !== 'object') return null;
    cur = cur[part];
  }
  return cur === undefined ? null : cur;
}

function renderCheck(check) {
  const lines = [];
  lines.push(`program-oversight-census --check: ${check.status}`);
  if (check.failures.length) {
    lines.push('failed:');
    for (const row of check.failures) {
      const cmp = row.op === 'max' ? '>' : '<';
      lines.push(`  FAIL ${row.metric} = ${row.value} ${cmp} ${row.threshold} (${row.path})`);
    }
  }
  const passed = check.evaluated.filter((r) => !r.failed);
  for (const row of passed) lines.push(`  ok   ${row.metric} = ${row.value} (${row.path})`);
  if (check.unsupported.length) {
    lines.push('check_unsupported:');
    for (const row of check.unsupported) {
      lines.push(`  UNSUPPORTED ${row.metric}: ${row.reason}${row.missing.length ? ` (missing ${row.missing.join(', ')})` : ''}`);
    }
  }
  if (check.status === 'ok') lines.push('all gated metrics pass');
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// main

function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr.write(`program-oversight-census: ${error.message}\n${USAGE}`);
    stdout.write(`${JSON.stringify({ ok: false, error: 'usage', message: error.message }, null, 2)}\n`);
    return 2;
  }
  if (args.help) {
    stdout.write(USAGE);
    return 0;
  }

  let thresholds;
  let baseline;
  try {
    ({ thresholds, baseline } = readThresholds(args.thresholdsPath, args.overrides));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr.write(`program-oversight-census: ${error.message}\n`);
    stdout.write(`${JSON.stringify({ ok: false, error: 'thresholds_invalid', message: error.message }, null, 2)}\n`);
    return 2;
  }

  const { code, doc } = censusDocument(args);
  if (code !== 0) {
    stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
    return code;
  }

  if (!args.check) {
    stdout.write(`${JSON.stringify(doc, null, args.pretty ? 2 : 0)}\n`);
    return 0;
  }

  const check = evaluateThresholds(doc, thresholds, baseline);
  doc.check = check;
  if (args.json) {
    stdout.write(`${JSON.stringify(doc, null, args.pretty ? 2 : 0)}\n`);
  } else {
    stdout.write(renderCheck(check));
  }
  if (!check.ok) {
    stderr.write(`program-oversight-census: ${check.status}`
      + `${check.failures.length ? `: ${check.failures.map((r) => r.metric).join(', ')}` : ''}`
      + `${check.unsupported.length ? ` (unsupported: ${check.unsupported.map((r) => r.metric).join(', ')})` : ''}\n`);
    return 1;
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  DEFAULT_THRESHOLDS,
  GATES,
  METRIC_SOURCES,
  REQUIRED_COLUMNS,
  READ_TABLES,
  UNSUPPORTED,
  buildUnavailable,
  censusDocument,
  collect,
  computeLatency,
  evaluateThresholds,
  getPath,
  main,
  openStore,
  parseArgs,
  probeStore,
  readThresholds,
  renderCheck,
  setPath,
  unavailableRefs,
};
