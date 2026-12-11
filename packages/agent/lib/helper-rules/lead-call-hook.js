'use strict';

// The ONE place a lead's
// Memda tool call is remembered, and the only writer of wait-watch / explore outcomes
// outside the store.
//
// The MCP dispatch (mcp-server.js) calls recordLeadToolCall(...) once per lead-tool call --
// one line per site, because that file is at its frozen size ceiling. Everything the rules
// need is derived here:
//
//   1. a ring buffer of the lead's last CALL_RING calls, so "what did the lead do next?"
//      is answerable without ever reading the lead's transcript (the hook has no fs import);
//   2. a bounded map of the workers the lead launched (ctm_session_id → route/agent/
//      invocation/profile), which is what turns a worker id into the wait-watch cell key;
//   3. the outcome rows themselves: a watcher wake or silent tick is opened as a PENDING wait
//      outcome by the WAIT call that produced it and labelled by the lead's NEXT call
//      (label.js's pure functions); an exploration hand-off is opened by the delegate call and
//      closed by the status/wait call that reports it terminal.
//
// Every write goes through loops/brain-write (the owner-routing seam): the loop process holds
// a read-write brain, the scheduler/MCP worker routes the same call to the brain owner. It is
// required lazily, per write, for two reasons: lib/ must not hold a module-top reference into
// loops/ (the shared-memda dependency ladder), and a test can then substitute its own writer
// by seeding require.cache for loops/brain-write.
//
// Nothing here is allowed to fail a lead's tool call: every write is fire-and-forget with a
// reporter that warns at most once a minute, and the recordLeadToolCall body is guarded.

const {
  LABEL_VERSION,
  factsFromPayload,
  labelFromFacts,
  labelLateEnd,
  workerPayloadOf,
} = require('./label');
const { leadAgentFromClientInfo } = require('./cell-state');
const { delegateGradeToJson, gradeDelegate, gradeHandoff, gradeToJson, graderForWorker, readGraderModel, shouldGrade } = require('./grade');
// The one flag accessor (store.js registers the flag). Imported rather than
// re-declared so the flag has a single owner; store.js does not require this module, so no cycle.
const { programVerdictOn } = require('./store');

const ANONYMOUS_LEAD = 'anonymous';
const CALL_RING = 8;
const MAP_MAX = 256;
const WARN_THROTTLE_MS = 60000;
// The daily ceiling on graded rows whose program verdict is `abstain`. Counted from
// `model_usage_ledger` rows the grader itself writes (feature='delegate-outcome-grade',
// metadata.escalated=1) over the current UTC day, ON TOP of the unchanged 1-in-5 `seq` sample.
const GRADE_ESCALATE_MAX_PER_DAY = 20;
// The `feature` grade.js's delegate ask lands on (`task: 'delegate-outcome-grade'` is the
// `completeForRole` default feature); kept as a literal because this module holds no llm/ reference.
const DELEGATE_GRADE_FEATURE = 'delegate-outcome-grade';
// Escalation decisions this process took on the current UTC day (see _gradeDelegateIfSampled).
const escalationTally = { day: 0, n: 0 };
// A pending outcome whose lead never called back is not evidence -- 10 minutes is the
// point where "the wake bought nothing" is the honest reading (the wait it belongs to has
// long since returned).
const PENDING_TTL_MS = 10 * 60 * 1000;

// The two tools that park on a worker. Their results carry watcher_decisions / woke_on.
const WAIT_TOOLS = new Set(['memda_worker_wait', 'memda_worker_status']);
// A worker status that means the hand-off is over (report_ready is CTM's terminal-with-report).
const TERMINAL_STATUSES = new Set(['report_ready', 'failed', 'exited']);

let callsByLead = new Map(); // lead key -> [ { tool, at, args } ] (last CALL_RING)
let workerRoutes = new Map(); // ctm_session_id -> { route, agent, invocation_id, profile }
let workerLeads = new Map(); // ctm_session_id -> lead key (owner of the delegation)
let pending = []; // wait-watch outcomes waiting for the lead's next call
let lastDecisionByWorker = new Map(); // worker_id -> the last decision the watcher recorded
let openHandoffs = new Map(); // ctm_session_id -> { id, opened_at, brief_path } (best-effort cache)
// Every worker id this process already sent a close for. A close is keyed on the row's
// worker_id (the store resolves it), so a restart cannot orphan it -- this set is only what keeps
// repeated terminal reads of one worker from re-sending the same close.
let closedWorkers = new Set();
let lastWarnAt = 0;
// The three reasons watchModeFor (llm/worker-mcp-routing.js) returns null on. A null
// means CTM's default `on` -- a full-rate watcher -- so the reason a worker with an off cell still
// spent 40 watcher ticks has to be nameable, not inferred.
const WATCH_FALLBACK_REASONS = Object.freeze(['unknown_worker', 'no_lead_workers', 'hook_error']);
// Counters are per process since boot; `since` is the ISO time this module loaded (or last reset).
let watchFallbackTally = new Map(); // reason -> count
let watchFallbackSince = new Date().toISOString();

// --- small helpers -----------------------------------------------------------------

function _leadKey(agentSessionId) {
  const value = typeof agentSessionId === 'string' ? agentSessionId.trim() : '';
  return value || ANONYMOUS_LEAD;
}

function _atMs(at) {
  const value = at == null ? Date.now() : at;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : Date.now();
  if (typeof value === 'number') return Number.isFinite(value) ? value : Date.now();
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function _stamp(ms) {
  return new Date(ms).toISOString();
}

function _string(value) {
  return typeof value === 'string' ? value : '';
}

function _evict(map, extraMap) {
  while (map.size > MAP_MAX) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
    if (extraMap) extraMap.delete(oldest);
  }
}

// The owner-routing write seam (see the header). Never throws: a missing/unreachable brain is
// a warning, not a failed tool call.
function _warn(message) {
  const now = Date.now();
  if (now - lastWarnAt < WARN_THROTTLE_MS) return;
  lastWarnAt = now;
  console.warn(`[helper-rules] ${message}`);
}

// One fail-open fallback of the wait-watch decision, counted and named. A reason outside the
// list is not a fallback this module knows about, so it is ignored (never silently added as a key).
function noteWatchFallback(reason, workerId = null) {
  if (!WATCH_FALLBACK_REASONS.includes(reason)) return;
  watchFallbackTally.set(reason, (watchFallbackTally.get(reason) || 0) + 1);
  _warn(`watch_mode_fallback reason=${reason} worker=${workerId || '-'}`);
}

/** A fresh copy of the per-reason fallback counts plus the window's start time. */
function watchFallbackCounts() {
  const counts = {};
  for (const reason of WATCH_FALLBACK_REASONS) counts[reason] = watchFallbackTally.get(reason) || 0;
  counts.since = watchFallbackSince;
  return counts;
}

function _write(method, ...args) {
  const fail = (err) => _warn(`${method} failed: ${err && err.message ? err.message : err}`);
  try {
    Promise.resolve(require('../../loops/brain-write').brainWrite(method, ...args)).catch(fail);
  } catch (err) {
    fail(err); // REPORT: the write seam itself is unavailable -- the tool call still succeeds
  }
}

// Same seam and the same never-throw contract as _write, but the resolved result is handed to
// `onResult` (the close write is what returns the row's `seq`, the grader's sampling
// counter). A throw from `onResult` is reported like any other failure -- never propagated.
function _writeThen(method, args, onResult) {
  const fail = (err) => _warn(`${method} failed: ${err && err.message ? err.message : err}`);
  try {
    Promise.resolve(require('../../loops/brain-write').brainWrite(method, ...args))
      .then((result) => onResult(result))
      .catch(fail);
  } catch (err) {
    fail(err); // REPORT: the write seam itself is unavailable -- the tool call still succeeds
  }
}

// --- reads the wait path and the panel use ------------------------------------------

/** The delegation record of one worker, or null. Never throws. */
function workerRouteOf(ctmSessionId) {
  const entry = workerRoutes.get(_string(ctmSessionId));
  return entry ? { ...entry } : null;
}

/** Every worker this lead launched, oldest first (the whole-set wait's mode is over these). */
function leadWorkersOf(agentSessionId) {
  const lead = _leadKey(agentSessionId);
  const out = [];
  for (const [ctmSessionId, entry] of workerRoutes) {
    if (workerLeads.get(ctmSessionId) === lead) out.push({ ctm_session_id: ctmSessionId, ...entry });
  }
  return out;
}

/** Test seam: empties every buffer this module keeps (no clock, no db, no other side effect). */
function _resetForTests() {
  callsByLead = new Map();
  workerRoutes = new Map();
  workerLeads = new Map();
  pending = [];
  lastDecisionByWorker = new Map();
  openHandoffs = new Map();
  closedWorkers = new Set();
  lastWarnAt = 0;
  watchFallbackTally = new Map();
  watchFallbackSince = new Date().toISOString();
  escalationTally.day = 0;
  escalationTally.n = 0;
}

// --- the classification of one watcher decision --------------------------------------

// 'wake' = a non-silent WAKE_LEAD the wait result reports as the reason it returned;
// 'silent' = a silent WAKE_LEAD (mode 'silent' keeps collecting); null = nothing to
// store. A KEEP_WAITING tick, silent or not, is never an outcome row: precision (and silent
// precision) is the share of WAKES the lead's next call confirmed, and the missed wakes are
// caught by the late-end positive control below -- lead review.
function _pendingClass(decision, wokeOn) {
  if (decision.decision !== 'WAKE_LEAD') return null;
  if (decision.silent === true) return 'silent';
  return wokeOn === 'watcher' ? 'wake' : null;
}

function _argsOf(call) {
  return call && call.args && typeof call.args === 'object' ? call.args : {};
}

/** The wait-watch facts of one outcome row (labelFromFacts('wait-watch', …) reads these). */
function _waitWatchFacts(item, nextCall) {
  const namesWorker = Boolean(item.workerId) && _argsOf(nextCall).ctm_session_id === item.workerId;
  return {
    decision: item.decision,
    silent: item.silent === true,
    woke_on: item.wokeOn == null ? null : item.wokeOn,
    worker_id: item.workerId,
    next_call: nextCall ? { tool: typeof nextCall.tool === 'string' ? nextCall.tool : '', names_worker: namesWorker } : null,
    terminal_status: item.terminalStatus == null ? null : item.terminalStatus,
    dropped: item.dropped === true,
    late: item.late === true,
  };
}

// Every wait-watch row stores its facts and its label_version; the label is derived here
// by the one pure rule, never passed in by a caller.
function _reportOutcome(item, nextCall) {
  const facts = _waitWatchFacts(item, nextCall);
  _write('helperRulesRecordOutcome', {
    id: item.id,
    cell_key: item.cellKey,
    kind: 'wait-watch',
    label: labelFromFacts('wait-watch', facts).label,
    decision: item.decision,
    worker_id: item.workerId,
    facts_json: JSON.stringify(facts),
    label_version: LABEL_VERSION,
  });
}

// Both reads go through the one payload accessor; a `worker`-nested result is the
// no-id wait's shape, and an id-less wait still falls back to the call's own args.
function _workerIdOf(call, res) {
  const payload = workerPayloadOf(res);
  const direct = payload ? _string(payload.ctm_session_id) : '';
  if (direct) return direct;
  return _string(call.args.ctm_session_id);
}

function _statusOf(res) {
  const payload = workerPayloadOf(res);
  return payload ? _string(payload.status) : '';
}

/**
 * The worker's failure class as the status payload spells it — `failure.class` on
 * CTM's worker-status body, or a flat `failure_class` when a caller has already normalised it.
 * Anything else is '', which the facts builder stores as null.
 */
function _payloadFailureClass(payload) {
  const direct = _string(payload && payload.failure_class);
  if (direct) return direct;
  const failure = payload && payload.failure;
  return failure && typeof failure === 'object' ? _string(failure.class) : '';
}

// A `report_ready` whose report_provisional is true
// is a live worker's interim report, not its final one -- it must not close or grade the hand-off.
function _provisionalOf(res) {
  const payload = workerPayloadOf(res);
  return !!(payload && payload.report_provisional === true);
}

// --- the three pending/labelling steps ------------------------------------------------

// A pending outcome with no next call is labelled empty / silent_empty by the NEXT hook
// invocation, whatever lead it belongs to.
function _expirePending(nowMs) {
  if (!pending.length) return;
  const open = [];
  for (const item of pending) {
    if (nowMs - item.at >= PENDING_TTL_MS) _reportOutcome(item, null);
    else open.push(item);
  }
  pending = open;
}

// The lead's next call IS the label for every wake it was left holding: a silent wake is
// judged by the same rule with the silent prefix (would the lead have wanted it?).
function _labelPendingForLead(lead, nextCall) {
  if (!pending.length) return;
  const open = [];
  for (const item of pending) {
    if (item.lead !== lead) {
      open.push(item);
      continue;
    }
    _reportOutcome(item, nextCall);
  }
  pending = open;
}

function _openWatcherOutcomes(lead, call, res, nowMs) {
  if (!WAIT_TOOLS.has(call.tool) || !res || !Array.isArray(res.watcher_decisions)) return;
  const wokeOn = _string(res.woke_on);
  const stamp = _stamp(nowMs);
  res.watcher_decisions.forEach((decision, index) => {
    if (!decision || typeof decision !== 'object') return;
    const workerId = _string(decision.worker_id);
    if (workerId) {
      lastDecisionByWorker.set(workerId, _string(decision.decision));
      _evict(lastDecisionByWorker, null);
    }
    const kind = _pendingClass(decision, wokeOn);
    if (!kind) return;
    const entry = workerRoutes.get(workerId);
    if (!workerId || !entry || !entry.route) return; // unknown route -> no cell to write
    // A wake the bounded buffer pushes out is still recorded -- as a dropped
    // (empty) row -- instead of vanishing silently.
    if (pending.length >= MAP_MAX) {
      const dropped = pending.shift();
      _reportOutcome({ ...dropped, dropped: true }, null);
    }
    pending.push({
      id: `${stamp}:${workerId}:${index}`,
      lead,
      cellKey: `wait-watch|default|${entry.route}`,
      workerId,
      decision: _string(decision.decision),
      silent: kind === 'silent',
      wokeOn: wokeOn || null,
      at: nowMs,
    });
  });
}

// The positive control: a worker that only ended failed after the watcher last chose to
// keep waiting was a wake the watcher missed.
function _recordLateEnd(call, res, nowMs) {
  if (!WAIT_TOOLS.has(call.tool) || !res || _string(res.woke_on) !== 'terminal') return;
  // An error body is not evidence -- no late row, no close, nothing written for it.
  const payload = workerPayloadOf(res);
  if (!payload || payload.error) return;
  const workerId = _workerIdOf(call, res);
  if (!workerId) return;
  const entry = workerRoutes.get(workerId);
  if (!entry || !entry.route) return;
  const terminalStatus = _statusOf(res);
  const label = labelLateEnd({
    lastDecision: lastDecisionByWorker.get(workerId),
    terminalStatus,
  });
  if (!label) return;
  _reportOutcome({
    id: `${_stamp(nowMs)}:${workerId}:late`,
    cellKey: `wait-watch|default|${entry.route}`,
    workerId,
    decision: 'KEEP_WAITING',
    silent: false,
    wokeOn: _string(res.woke_on) || null,
    terminalStatus,
    late: true,
  }, null);
}

// --- the delegation record and the exploration hand-off --------------------------------

function _rememberDelegation(lead, call, res) {
  if (call.tool !== 'memda_delegate_implementation' || !res) return;
  const ctmSessionId = _string(res.ctm_session_id).trim();
  if (!ctmSessionId) return;
  workerRoutes.set(ctmSessionId, {
    route: _string(res.route),
    agent: _string(res.agent),
    invocation_id: _string(res.delegation_invocation_id),
    profile: _string(res.worker_profile),
  });
  workerLeads.set(ctmSessionId, lead);
  _evict(workerRoutes, workerLeads);
}

// The lead's own agent (the cell is `explore|default|<lead provider>`). Client info is only
// available to a caller that has it (the initialize path); the delegate's own `agent` is the
// documented fallback.
function _leadAgent(args, clientInfo) {
  if (clientInfo && typeof clientInfo === 'object') return leadAgentFromClientInfo(clientInfo);
  const agent = _string(args.agent);
  return agent === 'codex' || agent === 'claude' ? agent : 'claude';
}

/** The wait/status variant, for the row's facts: the recommended no-id wait has no id. */
function _waitVariant(call) {
  if (call.tool === 'memda_worker_status') return 'status_by_id';
  return _string(call.args.ctm_session_id) ? 'wait_by_id' : 'wait_no_id';
}

// "The paths a tool touched are not in the status payload, so the per-tool count is the honest
// stand-in for the log -- the card says how much of each tool the worker used, not where."
// A payload with no `tool_counts` object at all is a log the harness never
// delivered (CTM answers `tool_counts: null` once the worker's in-memory observer is gone --
// delegate-worker.js getWorkerStatus reads it from the live session only), and is passed to
// grade.js as null so the card names it unavailable instead of listing nothing. `{}` stays an
// empty list: a delivered log that recorded no calls.
function _toolLogOf(payload) {
  const counts = payload && payload.tool_counts;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return null;
  return Object.entries(counts).map(([tool, count]) => ({ tool, path: String(count) }));
}

// The class a card-less launch gets from the worker profile (review -> explore, else
// implement). Mirrors llm/task-card.js's `defaultTaskClass`; kept local because this module
// deliberately holds no reference into llm/.
function _defaultTaskClass(workerProfile) {
  return workerProfile === 'review' ? 'explore' : 'implement';
}

// The card's own summary the launch carried (the MCP schema already caps it at
// 120 chars) — or null when the launch had no card/words. label.js truncates again defensively.
function _cardSummary(task) {
  return task && typeof task === 'object' ? _string(task.summary) || null : null;
}

/**
 * The durable delegate row this launch opens — cell
 * `delegate|<task class>|<route>:<model>`, id `<invocation>:delegate` so a review worker's
 * explore row keeps the bare invocation id. The task columns come from the result the MCP
 * dispatch built (mcp-server.js copies the normalized card onto `res.task`); a launch that
 * carried no card falls back to the profile default.
 */
function _delegateRow(res, workerId, invocationId, nowMs, lead) {
  const workerProfile = _string(res.worker_profile);
  const card = res.task && typeof res.task === 'object' ? res.task : null;
  const taskClass = card && typeof card.class === 'string' && card.class ? card.class : _defaultTaskClass(workerProfile);
  return {
    id: `${invocationId}:delegate`,
    cell_key: `delegate|${taskClass}|${_string(res.route)}:${_string(res.model)}`,
    kind: 'delegate',
    decision: 'open',
    worker_id: workerId,
    // The row — not the process map — is the durable source of these facts.
    route: _string(res.route),
    model: _string(res.model),
    agent: _string(res.agent),
    worker_profile: workerProfile,
    task_class: taskClass,
    task_size: card && typeof card.size === 'string' ? card.size : null,
    task_risk: card && typeof card.risk === 'string' ? card.risk : null,
    facts_json: JSON.stringify({
      opened_at: nowMs,
      harness: res.harness == null ? null : res.harness,
      brief_path: res.rendered_brief_path || null,
      lead_session_id: lead || null,
    }),
    label_version: LABEL_VERSION,
  };
}

function _trackHandoff(call, res, clientInfo, nowMs, lead) {
  if (!res) return;
  if (call.tool === 'memda_delegate_implementation') {
    const ctmSessionId = _string(res.ctm_session_id).trim();
    const id = _string(res.delegation_invocation_id);
    // The `res.worker_profile !== 'review'` filter is GONE -- every launch opens a row. The
    // openHandoffs cache is still per worker, so a repeated terminal read of one launch writes once.
    if (!ctmSessionId || !id || openHandoffs.has(ctmSessionId)) return;
    // Grades the card from the brief the helper was given. This module has no fs access (see
    // source check), so it parks the delegation's `rendered_brief_path`; grade.js reads the
    // text, bounded, when the sample is drawn. The report and the tool log arrive with the
    // terminal read.
    // The card's own ≤120-char summary is CARRIED from launch to close here,
    // because the terminal status payload does not re-emit the card. It is the lead's own words and
    // the only free text the facts literal freezes -- never report or brief text.
    openHandoffs.set(ctmSessionId, { id, opened_at: nowMs, brief_path: _string(res.rendered_brief_path), task_summary: _cardSummary(res.task) });
    _evict(openHandoffs, null);
    // A review worker's explore row is byte-for-byte what the earlier round wrote.
    if (res.worker_profile === 'review') {
      // The open row is addressable by worker_id and carries its facts + version, so
      // the close path can resolve it after a restart.
      _write('helperRulesRecordOutcome', {
        id,
        cell_key: `explore|default|${_leadAgent(call.args, clientInfo)}`,
        kind: 'explore',
        decision: 'open',
        worker_id: ctmSessionId,
        facts_json: JSON.stringify({
          opened_at: nowMs,
          harness: res.harness == null ? null : res.harness,
          brief_path: res.rendered_brief_path || null,
          // The lead that owns this explore row, so a later lead-cost measurement can join the
          // cell on it (helper_outcomes.lead_usd stays NULL).
          lead_session_id: lead || null,
        }),
        label_version: LABEL_VERSION,
      });
    }
    // EVERY launch also opens the delegate row (implementation and legacy launches write
    // this one only -- today they wrote nothing at all).
    _write('helperRulesRecordOutcome', _delegateRow(res, ctmSessionId, id, nowMs, lead));
    return;
  }
  if (!WAIT_TOOLS.has(call.tool)) return;
  // A payload with an `error` key is not terminal evidence -- it closes nothing. The route
  // wait (no worker payload at all) has no status, so it falls through here too.
  const payload = workerPayloadOf(res);
  if (!payload || payload.error) return;
  const status = _string(payload.status);
  // A provisional report_ready is a live worker's
  // interim report, not its final one -- it closes and grades nothing.
  if (!TERMINAL_STATUSES.has(status) || _provisionalOf(res)) return;
  const workerId = _string(payload.ctm_session_id) || _string(call.args.ctm_session_id);
  if (!workerId || closedWorkers.has(workerId)) return;
  // The cache is a best-effort source of opened_at/brief_path; the close itself is keyed on
  // worker_id, so a cache miss (a restart, or eviction) still closes the row.
  const handoff = openHandoffs.get(workerId) || null;
  if (handoff) openHandoffs.delete(workerId);
  closedWorkers.add(workerId);
  _evict(closedWorkers, null);
  const facts = factsFromPayload(payload, {
    opened_at: handoff ? handoff.opened_at : null,
    terminal_at: nowMs,
    wait_variant: _waitVariant(call),
    woke_on: _string(res.woke_on) || null,
  });
  // The DELEGATE facts literal needs two fields the explore payload does not carry —
  // the failure class (the `budget`/`stopped` rule) and the worker's touched paths. The hook only
  // FORWARDS what the status payload reports; label.js's `delegateFactsFromPayload` is what reads
  // them, and a payload that lacks either simply leaves the fact null.
  facts.failure_class = _payloadFailureClass(payload);
  if (Array.isArray(payload.touched_paths)) facts.touched_paths = payload.touched_paths;
  // The four launch features the terminal payload carries are
  // FORWARDED here (label.js normalises them); the lead's own card summary is carried from the
  // launch cache, because the status payload does not re-emit the card. Counts and the lead's
  // ≤120-char words only -- never report text, brief text or a path list.
  const exitCode = payload.exit_code !== undefined ? payload.exit_code : payload.exitCode;
  if (exitCode !== undefined) facts.exit_code = exitCode;
  const briefChars = payload.brief_chars !== undefined ? payload.brief_chars : payload.briefChars;
  if (briefChars !== undefined) facts.brief_chars = briefChars;
  if (payload.tool_counts !== undefined) facts.tool_counts = payload.tool_counts;
  if (handoff && handoff.task_summary) facts.task_summary = handoff.task_summary;
  // The grade card is built HERE, while the terminal payload is in scope; the grade itself waits
  // for the row's seq, which only the close write can return.
  const toolLog = _toolLogOf(payload);
  // ONE close call closes BOTH of the worker's open rows (the review worker's
  // explore row and every launch's delegate row) -- the store resolves them by worker_id. The
  // payload's `generation` rides beside the facts because it belongs to the delegate row's label,
  // never to the explore row's stored facts.
  const generation = Number(payload.generation);
  _writeThen(
    'helperRulesCloseOutcomeByWorker',
    [workerId, { facts, generation: Number.isFinite(generation) ? generation : undefined }],
    (result) => _gradeIfSampled(result, facts, toolLog, workerId, handoff),
  );
}

// --- the 1-in-5 spot check and the abstain escalation ----

/** SQLite's `datetime('now')` text form (UTC, no milliseconds) — the ledger's own stored shape. */
function _sqliteUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/** Midnight UTC of the day `nowMs` falls in, as ms. The ledger counts escalations per UTC day. */
function _utcMidnight(nowMs) {
  const at = new Date(nowMs);
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
}

/**
 * How many escalation grades this UTC day has already spent. The grader's
 * own ledger row is the counter — no separate state to drift from it.
 *
 * HANDLE: a missing/unreadable ledger is counted as `Infinity`, NOT 0 — a broken counter must never
 * let the escalation over-spend past the cap (the whole point of the cap is the worst-case cost).
 * @param {object} db a brain handle (or null)
 * @param {number} [nowMs] the clock, so a test can place the call on a chosen UTC day
 * @returns {number|typeof Infinity}
 */
function escalationsToday(db, nowMs = Date.now()) {
  if (!db || typeof db.prepare !== 'function') return Infinity;
  try {
    const row = db.prepare(`
      SELECT COUNT(*) AS n FROM model_usage_ledger
       WHERE feature = ? AND json_extract(metadata, '$.escalated') = 1 AND created_at >= ?
    `).get(DELEGATE_GRADE_FEATURE, _sqliteUtc(_utcMidnight(nowMs)));
    return Number(row && row.n) || 0;
  } catch {
    // HANDLE: no ledger table (or no metadata column) is a counter that cannot be trusted -- Infinity
    // blocks escalation rather than opening the cap.
    return Infinity;
  }
}

// --- the 1-in-5 spot check -------------------------------------------

// llm/ and brain.js are reached lazily and only from here, for the same reason the write seam
// is: lib/ must not hold a module-top reference into llm/ or brain.js, and a test substitutes
// them by seeding require.cache. No brain (a bare call) reads as "no pin", never as "grade
// with whatever is cheap".
function _gradeDeps() {
  const { completeForRole } = require('../../llm/model-roles');
  let db = null;
  let brain = null;
  try {
    const events = require('../brain-events');
    db = events.getDb();
    brain = events.getBrainCapabilities();
  } catch {
    // expected: no brain in this process -- readGraderModel(null) is '' -> the sample is unavailable
    db = null;
    brain = null;
  }
  return { completeForRole, db, brain };
}

/**
 * The worker's identity family, from the repo's model-identity grammar —
 * llm/model-id-grammar.js `parseModelId`, the same pure parser the identity map is built from
 * (imported, never re-implemented). Lazy like every other llm/ reach from this module: lib/ holds
 * no load-time reference into llm/, and a parse failure reads as "no family", which falls back to
 * the primary judge rather than silently skipping.
 */
function _identityFamilyOf(modelId) {
  try {
    return require('../../llm/model-id-grammar').parseModelId(modelId).identity.family || '';
  } catch (err) {
    // REPORT: an unparsable model id costs the same-family guard, not the sample.
    _warn(`identity family read failed: ${err && err.message ? err.message : err}`);
    return '';
  }
}

/**
 * Grade a closed DELEGATE row — the 1-in-5 sample applied to delegate rows, with the
 * delegate card and rubric. The verdict is CALIBRATION ONLY: it is stored on the row and
 * read back by the panel as agreement with the observable label; no state and no router input ever
 * reads it, and a same-family sample is skipped rather than graded by the worker's own family.
 */
function _gradeDelegateIfSampled(result, facts, toolLog, workerId, handoff) {
  const sampled = shouldGrade(result.seq); // Every EXPLORE_GRADE_EVERY-th closed row, per cell
  // A row the program committee could not decide is escalated to the same pinned
  // grader, on top of the sample -- but only while this UTC day's cap allows it, and only when the
  // flag is on. A sampled row is NEVER capped: the sample is the unbiased agreement estimate.
  const abstained = programVerdictOn() && !!(result.verdict && result.verdict.verdict === 'abstain');
  if (!sampled && !abstained) return;
  const merged = result.facts && typeof result.facts === 'object' ? result.facts : (facts || {});
  // The card's three paths come from the SAME two sources the explore card reads: the close's facts
  // literal keeps report_path/last_message_path, and the launch cache keeps the rendered brief
  // (label.js's delegate facts literal carries no path keys of its own).
  const closeFacts = facts && typeof facts === 'object' ? facts : {};
  const firstPath = (...values) => values.find((value) => value != null && value !== '') ?? null;
  const label = result.labelled ? _string(result.labelled.decision) : '';
  const landed = result.labelled && result.labelled.landed != null ? Number(result.labelled.landed) : null;
  const card = {
    brief_path: firstPath(merged.brief_path, closeFacts.brief_path, handoff && handoff.brief_path) || '',
    report_path: firstPath(merged.report_path, closeFacts.report_path),
    last_message_path: firstPath(merged.last_message_path, closeFacts.last_message_path),
    touched_paths_n: merged.touched_paths_n == null ? null : merged.touched_paths_n,
    label,
    facts: {
      terminal_status: merged.terminal_status == null ? null : merged.terminal_status,
      generation: merged.generation == null ? null : merged.generation,
      lead_edits_overlap_n: merged.lead_edits_overlap_n == null ? null : merged.lead_edits_overlap_n,
      landing: merged.landing == null ? null : merged.landing,
    },
    toolLog,
  };
  const id = result.id;
  let deps;
  try {
    deps = _gradeDeps();
  } catch (err) {
    // REPORT: the grade is advisory -- a missing dependency costs a sample, never the tool call.
    _warn(`grade deps failed: ${err && err.message ? err.message : err}`);
    return;
  }
  // The escalation decision needs the counter (the ledger), so it is taken here, after deps.
  let escalated = false;
  if (!sampled) {
    // The ledger only counts grades that have COMPLETED; a burst of closes would all read the same
    // count before any grade lands. The in-process tally counts decisions (in flight included), so
    // the cap is max(ledger, this process's decisions) -- the ledger still wins across restarts.
    const nowMs = Date.now();
    const day = _utcMidnight(nowMs);
    if (escalationTally.day !== day) { escalationTally.day = day; escalationTally.n = 0; }
    if (Math.max(escalationsToday(deps.db, nowMs), escalationTally.n) >= GRADE_ESCALATE_MAX_PER_DAY) return;
    escalationTally.n += 1;
    escalated = true;
  }
  // The worker's own family never judges itself. The ALT pin takes over; with no alt pin the
  // sample is SKIPPED and recorded as a value (never a throw, never a silent hole).
  const choice = graderForWorker({
    db: deps.db,
    workerModel: merged.model,
    identityFamilyOf: _identityFamilyOf,
  });
  // `escalated` rides the stored sample and the grader call, so the ledger separates the
  // sample from the escalation and the next tick's counter can read it back.
  const meta = { label, landed, graderModel: choice.model, skipped: choice.skipped, escalated: escalated ? 1 : 0 };
  if (!choice.model) {
    _write('helperRulesSetGrade', id, delegateGradeToJson({ ok: false, error: choice.skipped }, meta));
    return;
  }
  // REPORT: gradeDelegate turns a failed call into an unavailable sample, so the tail below only
  // covers a throw from the write itself -- both are fire-and-forget by contract. The
  // closing worker's id rides the call as `sessionId`, so grader spend is charged like today's.
  gradeDelegate(card, { completeForRole: deps.completeForRole, graderModel: choice.model, brain: deps.brain, sessionId: workerId, escalated })
    .then((grade) => _write('helperRulesSetGrade', id, delegateGradeToJson(grade, meta)))
    .catch((err) => _warn(`helperRulesSetGrade failed: ${err && err.message ? err.message : err}`));
}

// Fire-and-forget: the close already landed, so a grader outage costs a sample, never the write.
// The store derives the label and returns it, so "was this a hand-off?" is read
// from `result.labelled`, and the card carries the report/log PATHS (grade.js reads them).
function _gradeIfSampled(result, facts, toolLog, workerId, handoff) {
  if (!result || result.closed !== true) return;
  // A DELEGATE close is graded with the delegate card and rubric. One launch closes
  // both of its rows; store.js returns the explore result when a review worker had one and the
  // delegate result otherwise, so the kind on the result decides which card is drawn.
  if (result.kind === 'delegate') {
    _gradeDelegateIfSampled(result, facts, toolLog, workerId, handoff);
    return;
  }
  if (!result.labelled || result.labelled.decision !== 'handoff') return; // only an accepted hand-off
  if (!shouldGrade(result.seq)) return; // Every EXPLORE_GRADE_EVERY-th, in every cell state
  const merged = result.facts && typeof result.facts === 'object' ? result.facts : (facts || {});
  const card = {
    brief_path: merged.brief_path || '',
    report_path: merged.report_path == null ? null : merged.report_path,
    last_message_path: merged.last_message_path == null ? null : merged.last_message_path,
    toolLog,
  };
  const id = result.id;
  let deps;
  try {
    deps = _gradeDeps();
  } catch (err) {
    // REPORT: the grade is advisory -- a missing dependency costs a sample, never the tool call.
    _warn(`grade deps failed: ${err && err.message ? err.message : err}`);
    return;
  }
  // REPORT: gradeHandoff turns a failed call into an unavailable sample, so the tail below only
  // covers a throw from the write itself -- both are fire-and-forget by contract.
  // The closing worker's id rides the grader call as `sessionId`, so the grader's ledger row
  // joins the same cell the watcher spend is keyed by.
  gradeHandoff(card, { completeForRole: deps.completeForRole, graderModel: readGraderModel(deps.db), brain: deps.brain, sessionId: workerId })
    .then((grade) => _write('helperRulesSetGrade', id, gradeToJson(grade)))
    .catch((err) => _warn(`helperRulesSetGrade failed: ${err && err.message ? err.message : err}`));
}

// --- the entry point ------------------------------------------------------------------

function _record(options) {
  const { agentSessionId, tool, args, result, at, clientInfo } = options;
  const lead = _leadKey(agentSessionId);
  const nowMs = _atMs(at);
  const call = {
    tool: _string(tool),
    args: args && typeof args === 'object' ? args : {},
    at: nowMs,
  };
  const res = result && typeof result === 'object' ? result : null;

  _expirePending(nowMs);
  _labelPendingForLead(lead, call);
  _rememberDelegation(lead, call, res);
  _openWatcherOutcomes(lead, call, res, nowMs);
  _recordLateEnd(call, res, nowMs);
  _trackHandoff(call, res, clientInfo, nowMs, lead);

  const ring = callsByLead.get(lead) || [];
  ring.push(call);
  while (ring.length > CALL_RING) ring.shift();
  callsByLead.set(lead, ring);
  _evict(callsByLead, null);
  return call;
}

/**
 * Remember one lead tool call and label whatever the previous one left pending.
 * @param {{agentSessionId?:string, tool:string, args?:object, result?:object, at?:number|string|Date,
 *          clientInfo?:object}} options agentSessionId is the injected parent_agent_session_id;
 *          clientInfo is optional (the initialize path) and only decides the explore cell's agent.
 * @returns {void} never throws -- a labelling side path may not fail the lead's tool call.
 */
function recordLeadToolCall(options = {}) {
  try {
    _record(options);
  } catch (err) {
    // REPORT: see above -- the call itself already succeeded by the time this runs.
    _warn(`recordLeadToolCall failed: ${err && err.message ? err.message : err}`);
  }
}

module.exports = {
  ANONYMOUS_LEAD,
  CALL_RING,
  GRADE_ESCALATE_MAX_PER_DAY,
  PENDING_TTL_MS,
  TERMINAL_STATUSES,
  WAIT_TOOLS,
  WARN_THROTTLE_MS,
  WATCH_FALLBACK_REASONS,
  _resetForTests,
  escalationsToday,
  leadWorkersOf,
  noteWatchFallback,
  recordLeadToolCall,
  watchFallbackCounts,
  workerRouteOf,
};
