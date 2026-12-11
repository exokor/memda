'use strict';
// Per-INVOCATION execution evidence for the train gate.
//
// The failure this exists for: a five-member batch whose every record read
// base/train/tree/gateLog `null` WHILE its shared gate was running, so a job's lifetime and the
// gate's own duration could not be told apart (a long job against a much shorter gate log
// line). One record per gate invocation — written BEFORE the train worktree exists and updated at
// every phase boundary — makes the active work readable while it runs, and one `id` per invocation
// keeps two rounds that reuse a train id from being confused with each other.
//
// Timing here is EVIDENCE, never a verdict: nothing in this module may fail, skip, reorder, admit
// or block a job, and every derived number is recomputed from the raw boundaries on each write. An
// unmeasurable interval (a missing boundary, a non-finite number, a clock that went backwards) is
// recorded as `null` — never as 0, which would read as "no time passed".
//
// This module owns `<root>/executions/<id>.json` only (`state.writeJsonAtomic`, tmp+rename). It
// writes no journal, certificate or queue state, and it never holds the state mutex across a git
// command, a gate process or an await: each record write is a synchronous, self-contained file.

const path = require('path');
const crypto = require('crypto');

const state = require('./state');

const CONTRACT = 1;
const STATES = Object.freeze(['running', 'finished', 'stopped', 'error']);
const TERMINAL_STATES = Object.freeze(['finished', 'stopped', 'error']);
// The job-level `verification` marker. Until it exists, a row reports `unknown` — the
// Inclusion reader never infers a verification from ancestry (already-included
// tips read as `blocked`, and an included tip is not a PASS).
const VERIFICATION_UNKNOWN = 'unknown';

function executionsDir(root) {
  return path.join(root, 'executions');
}

function executionFile(root, id) {
  return path.join(executionsDir(root), `${id}.json`);
}

// Injectable clock/identity (`{ nowMs, uuid }`): `nowMs` is a function or a fixed number, `uuid` an
// id source — so a test can pin both and assert exact boundaries. Absent, the process defaults are
// used (`Date.now`, `crypto.randomUUID`).
function depsOf(source = {}) {
  const nowMs = source ? source.nowMs : undefined;
  const uuid = source ? source.uuid : undefined;
  return {
    now: typeof nowMs === 'function' ? nowMs : () => (typeof nowMs === 'number' ? nowMs : Date.now()),
    id: typeof uuid === 'function' ? uuid : () => crypto.randomUUID(),
  };
}

function isTime(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// `finishedAt - startedAt`, or `null` when either end is not a finite number or the clock went
// backwards. Never 0-fabrication: an unmeasurable interval is unknown, and a negative one is not a
// duration at all.
function interval(startedAt, finishedAt) {
  if (!isTime(startedAt) || !isTime(finishedAt)) return null;
  const delta = finishedAt - startedAt;
  return delta < 0 ? null : delta;
}

function normalizeSegment(segment) {
  const startedAt = isTime(segment.startedAt) ? segment.startedAt : null;
  const finishedAt = isTime(segment.finishedAt) ? segment.finishedAt : null;
  return { phase: String(segment.phase), startedAt, finishedAt, durationMs: interval(startedAt, finishedAt) };
}

// The persisted contract: exactly these keys, with every derived number recomputed from the raw
// boundaries, so a record can never carry a stale or invented duration.
//
// `unknownMs` is the part of the invocation no phase accounts for (the gap before the first phase,
// and any interval a phase boundary could not measure). It is `null` — never 0 — unless the whole
// interval is measurable, every segment has a measurable duration, every segment lies INSIDE
// [startedAt, finishedAt], and the segments are ordered and non-overlapping: only then is
// "total = closed segments + unknown" a claim this record is entitled to make. A segment that
// reaches outside the invocation (a malformed record, or a clock that moved under a caller's feet)
// makes the accounting unknown rather than silently absorbing the difference into a zero gap.
function snapshot(record) {
  const segments = (Array.isArray(record.segments) ? record.segments : []).map(normalizeSegment);
  const total = interval(record.startedAt, record.finishedAt);
  const startedAt = isTime(record.startedAt) ? record.startedAt : null;
  const finishedAt = isTime(record.finishedAt) ? record.finishedAt : null;
  let sum = 0;
  let measured = total !== null;
  let previousEnd = null;
  for (const segment of segments) {
    if (segment.durationMs === null) { measured = false; break; }
    if (segment.startedAt < startedAt || segment.finishedAt > finishedAt) { measured = false; break; }
    if (previousEnd !== null && segment.startedAt < previousEnd) { measured = false; break; }
    previousEnd = segment.finishedAt;
    sum += segment.durationMs;
  }
  return {
    contract: CONTRACT,
    id: record.id,
    trainId: record.trainId === undefined ? null : record.trainId,
    memberIds: Array.isArray(record.memberIds) ? record.memberIds.slice() : [],
    base: record.base === undefined ? null : record.base,
    train: record.train === undefined ? null : record.train,
    tree: record.tree === undefined ? null : record.tree,
    logPath: record.logPath === undefined ? null : record.logPath,
    startedAt,
    finishedAt,
    state: STATES.includes(record.state) ? record.state : 'running',
    segments,
    unknownMs: measured && total >= sum ? total - sum : null,
    errorCode: record.errorCode === undefined ? null : record.errorCode,
    // The run
    // FINISHED but its result is not what landed — `lib/landing/queue` marks it when it records the
    // `gate_discarded` row, so a superseded run is distinguishable from a productive one ON THE
    // RECORD ITSELF, beside the wall it already writes, not only in the metrics stream.
    //
    // ADDITIVE, and only when it is TRUE — the codebase's own rule for a new flag on a persisted
    // record (`requeueHalf`'s `ejectUsed`, `batch.culpritUsed`): a productive run's record stays
    // byte-for-byte what it was, so no existing reader, cache key or exact-shape assertion moves.
    // ABSENCE means "no discard was recorded", and the flag is never inferred from the timing fields.
    ...(record.discarded === true
      ? {
        discarded: true,
        // The reason (`superseded | train_replaced | canceled_during_gate | retip`, the closed list
        // the queue owns), or `null` when the writer recorded the discard without naming one.
        discardReason: typeof record.discardReason === 'string' && record.discardReason ? record.discardReason : null,
      }
      : {}),
  };
}

function persist(record, deps) {
  const value = snapshot(record);
  state.writeJsonAtomic(executionFile(record.root, value.id), value);
  return value;
}

// Begin one invocation. `startedAt` is taken before the caller does anything else, and the record is
// on disk before the train worktree exists (the whole point: the active work is visible
// while it runs).
function createExecution(input, deps = depsOf()) {
  const startedAt = deps.now();
  const record = {
    root: input.root,
    id: deps.id(),
    trainId: input.trainId === undefined ? null : input.trainId,
    memberIds: Array.isArray(input.memberIds) ? input.memberIds.map(String) : [],
    base: input.base === undefined ? null : input.base,
    train: input.train === undefined ? null : input.train,
    tree: input.tree === undefined ? null : input.tree,
    logPath: input.logPath === undefined ? null : input.logPath,
    startedAt: isTime(startedAt) ? startedAt : null,
    finishedAt: null,
    state: 'running',
    errorCode: null,
    segments: [],
  };
  persist(record, deps);
  return record;
}

// A phase boundary. `beginPhase` closes any segment still open (a phase that threw before its
// `endPhase`) at the same instant, so the persisted segments are sequential and non-overlapping by
// construction. Both calls are synchronous writes of this record's own file.
function beginPhase(record, phase, deps = depsOf()) {
  const at = deps.now();
  for (const segment of record.segments) {
    if (segment.finishedAt === null) segment.finishedAt = isTime(at) ? at : null;
  }
  record.segments.push({ phase: String(phase), startedAt: isTime(at) ? at : null, finishedAt: null });
  persist(record, deps);
  return record;
}

function endPhase(record, phase, deps = depsOf()) {
  const at = deps.now();
  const wanted = String(phase);
  let closed = null;
  for (let index = record.segments.length - 1; index >= 0; index -= 1) {
    const segment = record.segments[index];
    if (segment.phase === wanted && segment.finishedAt === null) {
      segment.finishedAt = isTime(at) ? at : null;
      closed = segment;
      break;
    }
  }
  persist(record, deps);
  return closed ? normalizeSegment(closed) : null;
}

// The terminal write, on every exit — a stop, a throw, a timeout, an INCONCLUSIVE or a dirtied tree.
// `state` is one of `finished | stopped | error`; `errorCode` carries the gate's own reason (or the
// thrown error's code) so the record explains itself without the log.
function finalizeExecution(record, outcome = {}, deps = depsOf()) {
  const at = deps.now();
  const next = outcome.state;
  record.state = TERMINAL_STATES.includes(next) ? next : record.state;
  record.errorCode = outcome.errorCode === undefined ? record.errorCode : outcome.errorCode;
  record.finishedAt = isTime(at) ? at : null;
  persist(record, deps);
  return record;
}

// The additive `gateExecution` field an EXISTING job record carries: a small summary
// that names the invocation and its state, so `land status` and the CTM view can show active work
// without loading the execution record.
//
// This adds `discarded`: the job's own copy of the execution record's discard flag, so the
// `gate_discarded` row the queue appends and the run it names are readable from the job alone. Like
// the record's, it is emitted only when TRUE (see `snapshot`), so a productive run's summary is
// byte-for-byte what it always was.
function summaryOf(record) {
  return {
    id: record.id,
    state: record.state,
    startedAt: isTime(record.startedAt) ? record.startedAt : null,
    finishedAt: isTime(record.finishedAt) ? record.finishedAt : null,
    logPath: record.logPath === undefined ? null : record.logPath,
    trainId: record.trainId === undefined ? null : record.trainId,
    ...(record.discarded === true ? { discarded: true } : {}),
  };
}

// Mark a run whose RESULT was
// discarded. One synchronous write of this record's own file, exactly like every other writer here —
// no mutex, no journal, no queue state. The execution's own `state` is untouched: the run did finish
// (or stop, or error); what changed is that its result is not what landed.
//
// Returns the persisted snapshot, or `null` when there is no record for `id` — a discard is EVIDENCE,
// and an unreadable or absent record is never turned into an exception on a terminal transition. A
// caller that needs the discard recorded regardless writes its own metrics row (the queue does).
function markDiscarded(root, id, { reason = null, deps = depsOf() } = {}) {
  const record = readExecution(root, id);
  if (!record) return null;
  return persist({ ...record, root, discarded: true, discardReason: reason === null ? null : String(reason) }, deps);
}

// One `[landing-execution] <json>` line per invocation: the id is unique, so two rounds that reuse a
// train id (a re-gate, a retrained batch) are distinguishable in one shared log file.
function headerOf(record) {
  return {
    id: record.id,
    trainId: record.trainId === undefined ? null : record.trainId,
    memberIds: Array.isArray(record.memberIds) ? record.memberIds.slice() : [],
    state: record.state,
    startedAt: isTime(record.startedAt) ? record.startedAt : null,
  };
}

function readExecution(root, id) {
  return state.readJsonSafe(executionFile(root, id));
}

// `true` when a job's `gateExecution` summary names an invocation that has NOT finished — the one
// state a new claim must not silently take over. A summary with no recognised state counts as
// active, because "unknown" must never be read as "finished, safe to overwrite".
function isActiveExecution(summary) {
  if (!summary || typeof summary !== 'object') return false;
  return !TERMINAL_STATES.includes(summary.state);
}

// The job's own verification marker, if the record already carries one (a top-level `verification`, or a
// nested `progress.verification`), else `unknown`. Never derived here.
function verificationOf(job) {
  const direct = job && typeof job.verification === 'string' && job.verification ? job.verification : null;
  if (direct) return direct;
  const nested = job && job.progress && typeof job.progress.verification === 'string' && job.progress.verification
    ? job.progress.verification
    : null;
  return nested || VERIFICATION_UNKNOWN;
}

function describe(value) {
  try {
    return JSON.stringify(value) === undefined ? String(value) : JSON.stringify(value);
  } catch (error) {
    /* expected: a circular probe result — String() is the only safe rendering */
    return String(value);
  }
}

// READ-ONLY inclusion evidence. A job's outcome and
// its inclusion in the target are different dimensions, so a `blocked` record whose tip is already
// an ancestor of the target must be visible as included WITHOUT becoming a PASS: `verification`
// reports the record's own marker (or `unknown`) and is never touched by this reading.
//
// `isAncestor(tip, targetOid)` is the caller's own SYNCHRONOUS probe (`git merge-base --is-ancestor`
// returns 0/1/other, so "not a boolean" is a real outcome). A probe that throws, or answers anything
// but a boolean, yields `included: null` with its own reason — never `false` (which would claim the
// work is absent) and never `true` (which would claim a verification nobody made). Nothing here
// writes, mutates a job, or runs a gate, so repeated calls return identical rows.
function inspectInclusion(jobs, targetOid, isAncestor) {
  const target = typeof targetOid === 'string' && targetOid ? targetOid : null;
  const list = Array.isArray(jobs) ? jobs : [];
  return list.map((job) => {
    const row = {
      jobId: job && job.id !== undefined ? job.id : null,
      tip: job && typeof job.tip === 'string' && job.tip ? job.tip : null,
      targetOid: target,
      included: null,
      verification: verificationOf(job),
      reason: null,
    };
    if (!row.tip) return { ...row, reason: 'no_tip' };
    if (!target) return { ...row, reason: 'no_target' };
    if (typeof isAncestor !== 'function') return { ...row, reason: 'no_probe' };
    let verdict;
    try {
      verdict = isAncestor(row.tip, target);
    } catch (error) {
      const code = error && error.code ? error.code : null;
      const message = error && error.message ? error.message : String(error);
      return { ...row, reason: `probe_error:${code || message}` };
    }
    if (verdict === true) return { ...row, included: true, reason: 'ancestor-proven' };
    if (verdict === false) return { ...row, included: false, reason: 'not-an-ancestor' };
    return { ...row, reason: `probe_unavailable:${describe(verdict)}` };
  });
}

module.exports = {
  CONTRACT,
  STATES,
  TERMINAL_STATES,
  VERIFICATION_UNKNOWN,
  executionsDir,
  executionFile,
  depsOf,
  createExecution,
  beginPhase,
  endPhase,
  finalizeExecution,
  summaryOf,
  markDiscarded,
  headerOf,
  readExecution,
  isActiveExecution,
  verificationOf,
  inspectInclusion,
};
