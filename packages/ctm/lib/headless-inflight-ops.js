'use strict';

// The ONE
// shared op-stamp slot pair in headless-term-service.js could only ever name
// whichever op had stamped last, and any op finishing zeroed it unconditionally.
// This module keeps a PER-SESSION in-flight op table instead, so a wedged op
// names its own session (and the depth of work queued behind it) even while
// another session is happily churning.
//
// Report-only by construction: nothing here can reject, time out, retry or
// reorder an op. Every entry is a plain value; `now` is injected so
// tests can grow an age without a wall clock.

// An op that has been in flight this long is worth a one-shot
// `headless-op-overdue` diagnostic: long enough that a healthy host
// never trips it, short enough to name the wedge inside the watchdog's own
// minute-scale reporting.
const HEADLESS_OP_OVERDUE_MS = 30_000;
// How many entries a threadpool frame may carry (the five oldest).
const HEADLESS_OP_FRAME_MAX = 5;

function _sidOf(value) {
  return value == null ? '' : String(value);
}

// createInFlightOps({ now }) -> { begin, end, noteQueued, list, oldest }.
//
// `queued` is the number of ops enqueued for that session and not yet started,
// i.e. the depth waiting behind the running one. It is tracked in `waiting` (a
// session -> count map) rather than on the entry, so two ops enqueued
// synchronously -- before the chain's first microtask stamps either of them --
// still count correctly: enqueue bumps `waiting`, a start decrements it, and
// list()/begin() report the remainder.
function createInFlightOps({ now = Date.now } = {}) {
  const entries = new Map(); // sessionId -> { sessionId, opType, startedAt, seq, queued }
  const waiting = new Map(); // sessionId -> ops enqueued but not yet started
  let seqCounter = 0;

  const waitingFor = (sid) => waiting.get(sid) || 0;

  function _setWaiting(sid, count) {
    if (count > 0) waiting.set(sid, count);
    else waiting.delete(sid);
  }

  // Called when an op actually starts (the stamp site of the per-session chain,
  // and ONLY that chain -- an op dispatched outside it, e.g. a direct
  // getViewportText, must not register here: `entries` holds one row per session,
  // so it would overwrite a wedged chain op and its end() would then delete the
  // wedge). Returns its seq, which the caller passes back to end() so a stale
  // finisher cannot delete a newer op.
  function begin(sessionId, opType) {
    const sid = _sidOf(sessionId);
    const behind = Math.max(0, waitingFor(sid) - 1);
    _setWaiting(sid, behind);
    const seq = (seqCounter += 1);
    entries.set(sid, {
      sessionId: sid,
      opType: opType == null || opType === '' ? 'none' : String(opType),
      startedAt: now(),
      seq,
      queued: behind,
    });
    return seq;
  }

  // Compare-and-clear: deletes the entry only if this seq is still the current
  // one for the session. A late finisher from an earlier op is a no-op.
  function end(sessionId, seq) {
    const sid = _sidOf(sessionId);
    const current = entries.get(sid);
    if (!current || current.seq !== seq) return false;
    entries.delete(sid);
    return true;
  }

  // Called at enqueue time, before the op starts.
  function noteQueued(sessionId, delta = 1) {
    const sid = _sidOf(sessionId);
    const next = Math.max(0, waitingFor(sid) + (Number(delta) || 0));
    _setWaiting(sid, next);
    const current = entries.get(sid);
    if (current) current.queued = next;
    return next;
  }

  function list() {
    const out = [];
    for (const entry of entries.values()) {
      out.push({ ...entry, queued: waitingFor(entry.sessionId) });
    }
    return out;
  }

  // The n oldest in-flight ops, oldest first: { sid8, op, ageMs, queued, seq }.
  // `at` defaults to now() so a test can assert a growing age on a frozen clock.
  function oldest(n, at = now()) {
    const limit = Number.isFinite(Number(n)) ? Math.max(0, Math.trunc(Number(n))) : 0;
    const rows = [];
    for (const entry of list()) {
      rows.push({
        sid8: entry.sessionId.slice(0, 8),
        op: entry.opType,
        startedAt: entry.startedAt,
        seq: entry.seq,
        ageMs: Math.max(0, at - entry.startedAt),
        queued: entry.queued,
      });
    }
    rows.sort((a, b) => (a.startedAt - b.startedAt) || (a.seq - b.seq));
    return rows.slice(0, limit);
  }

  return { begin, end, noteQueued, list, oldest };
}

// Frame-side sanitizer: the manager keeps only strings/numbers it can trust in
// the stored snapshot, capped at `max` entries, oldest first. Sorting by age
// here (not just at the producer) is what makes "≤5, oldest first" a property
// of the stored snapshot rather than of the transport. Anything unparseable is
// normalised rather than thrown away.
function sanitizeSessionOps(entries, max = HEADLESS_OP_FRAME_MAX) {
  const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.trunc(Number(max))) : HEADLESS_OP_FRAME_MAX;
  const rows = [];
  for (const raw of Array.isArray(entries) ? entries : []) {
    const sid8 = _sidOf(raw?.sid8).slice(0, 8);
    if (!sid8) continue;
    const ageMs = Number(raw?.ageMs);
    const queued = Number(raw?.queued);
    const seq = Number(raw?.seq);
    rows.push({
      sid8,
      op: raw?.op == null || raw.op === '' ? 'none' : String(raw.op),
      ageMs: Number.isFinite(ageMs) ? ageMs : 0,
      queued: Number.isFinite(queued) ? queued : 0,
      seq: Number.isFinite(seq) ? seq : 0,
    });
  }
  rows.sort((a, b) => b.ageMs - a.ageMs); // stable: equal ages keep producer order
  return rows.slice(0, limit);
}

// Edge trigger for the report-only `headless-op-overdue` row: at most
// one hit per (hostId, sid8, seq) at or above thresholdMs. Each host's dedupe
// set is re-derived from ITS OWN latest frame, so it can never grow past the ops
// actually present in that frame -- and a seq that leaves the frame and later
// returns is a NEW seq, so it reports again.
function createOverdueEdgeTrigger({ thresholdMs = HEADLESS_OP_OVERDUE_MS } = {}) {
  // hostId -> Set<'sid8|seq'>. The set is PER HOST: one shared set pruned against
  // whichever host framed last would drop another host's keys, and that host's
  // next frame would then re-report an op it had already reported.
  const reportedByHost = new Map();
  const keyOf = (entry) => `${entry.sid8}|${entry.seq}`;

  function next(frameEntries, hostId, resolveSessionId) {
    const entries = Array.isArray(frameEntries) ? frameEntries : [];
    const host = String(hostId);
    const present = new Set();
    for (const entry of entries) present.add(keyOf(entry));
    if (!reportedByHost.has(host)) reportedByHost.set(host, new Set());
    const reported = reportedByHost.get(host);
    for (const key of reported) {
      if (!present.has(key)) reported.delete(key);
    }
    if (reported.size === 0) reportedByHost.delete(host);
    const hits = [];
    for (const entry of entries) {
      if (!(Number(entry.ageMs) >= thresholdMs)) continue;
      const key = keyOf(entry);
      let seen = reportedByHost.get(host);
      if (!seen) { seen = new Set(); reportedByHost.set(host, seen); }
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        sessionId: typeof resolveSessionId === 'function' ? resolveSessionId(entry.sid8) : entry.sid8,
        details: {
          hostId: host,
          op: String(entry.op),
          ageMs: Number(entry.ageMs),
          queued: Number(entry.queued) || 0,
          seq: Number(entry.seq) || 0,
        },
      });
    }
    return hits;
  }

  function size() {
    let total = 0;
    for (const set of reportedByHost.values()) total += set.size;
    return total;
  }

  return { next, size };
}

module.exports = {
  createInFlightOps,
  createOverdueEdgeTrigger,
  sanitizeSessionOps,
  HEADLESS_OP_OVERDUE_MS,
  HEADLESS_OP_FRAME_MAX,
};
