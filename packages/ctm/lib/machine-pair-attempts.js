'use strict';

// The pairing ATTEMPT
// registry. POST /api/machines/pair blocks for up to `5 s x M + 25 s` and, until this module, said
// nothing while it worked. An attempt is a tiny in-memory record of the FIVE fixed phases
// (read -> reach -> join -> save -> announce) that a browser poller reads through
// GET /api/machines/pair/attempt (lib/api/machines/parts/02-handle-machine.js), so the add-machine
// dialog can name the step it is on instead of showing an opaque spinner.
//
// PURE, NO I/O. The clock is injected (`now`), nothing is persisted, `get()` never mutates, and the
// snapshot carries NO secret: the `reach` step names the candidate's `URL.host` and nothing else — no
// path, query, pairing code, pin or `ctmpool1_` token can reach it. An added `lines` field carries
// the box's own install output: it is REDACTED AT THE PRODUCER (lib/cloud-add.js drops the pairing
// string, the join code and every `ctmpair1:`/`ctmrelay1:` token BEFORE the line is ever stored), so
// this module only keeps the last PROGRESS_MAX_LINES of an already-safe stream — it never sees a
// secret to drop.
//
// Bounds: at most MAX_ATTEMPTS live entries, and an ENDED entry is dropped
// ATTEMPT_TTL_MS after it ends — the same lifetime a pairing offer has (lib/machine-pairing.js:26).
// Eviction runs on `begin()` only, so `get()` stays a pure read.

const PHASES = Object.freeze(['read', 'reach', 'join', 'save', 'announce']);

// The honest worst-case bound of each phase, mirroring the constants the handler dials under
// (PAIR_PROBE_TIMEOUT_MS 5000 per candidate, PAIR_PUSH_TIMEOUT_MS 10000 for the join,
// ANNOUNCEMENT_DEADLINE_MS 15000 for the directory announcement). `read` and `save` are local store
// work with no dial of their own.
const PHASE_BOUND_MS = Object.freeze({ read: 0, reach: 5000, join: 10000, save: 0, announce: 15000 });

// The attempt id is a client-minted opaque token. An id that is not this shape is IGNORED (the
// request proceeds untracked) — never a refusal.
const ATTEMPT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_ATTEMPTS = 32;
const ATTEMPT_TTL_MS = 600000;
const MAX_OUTCOME_CHARS = 48;
// The install-progress ring. The last N producer-redacted lines are kept per record; a poller
// never sees an older line fall off the front unnoticed — it just shows the freshest N.
const PROGRESS_MAX_LINES = 40;

/** The status of one step, given where the attempt is and how it ended. */
function _stepStatus({ ended, failed, index, currentIndex }) {
  if (!ended) {
    if (index < currentIndex) return 'done';
    return index === currentIndex ? 'active' : 'pending';
  }
  if (!failed) return 'done';
  if (index < currentIndex) return 'done';
  return index === currentIndex ? 'failed' : 'pending';
}

/**
 * The bound still ahead of the attempt: the active phase's own bound plus every pending phase after
 * it. `reach` is PER CANDIDATE, so its bound counts the candidates not yet tried (the one being
 * dialled included) — `index` is 1-based, and 0 means no probe has started yet.
 */
function _remainingBoundMs(phase, reach, currentIndex) {
  let remaining = 0;
  if (phase === 'reach') {
    const total = reach ? Math.max(0, Number(reach.total) || 0) : 0;
    const index = reach ? Math.max(0, Number(reach.index) || 0) : 0;
    const notYetTried = Math.max(0, total - Math.max(index, 1) + 1);
    remaining = PHASE_BOUND_MS.reach * notYetTried;
  } else {
    remaining = Number(PHASE_BOUND_MS[phase]) || 0;
  }
  for (let i = currentIndex + 1; i < PHASES.length; i += 1) remaining += PHASE_BOUND_MS[PHASES[i]];
  return remaining;
}

/** A pure read of one record — never closes the live phase, never writes. */
function _snapshot(record, nowMs) {
  const ended = record.endedAt !== null;
  const failed = ended && record.outcome !== 'done';
  const currentIndex = Math.max(0, PHASES.indexOf(record.phase));
  const steps = PHASES.map((id, index) => {
    const step = { id, status: _stepStatus({ ended, failed, index, currentIndex }) };
    // The reach step names the candidate being dialled by HOST only — never its path or query.
    if (id === 'reach' && record.reach) {
      step.index = record.reach.index;
      step.total = record.reach.total;
      step.host = record.reach.host;
    }
    return step;
  });
  const at = ended ? record.endedAt : nowMs;
  return {
    ok: true,
    attemptId: record.id,
    phase: record.phase,
    state: !ended ? 'running' : (record.outcome === 'done' ? 'done' : 'failed'),
    steps,
    startedAt: record.startedAt,
    elapsedMs: Math.max(0, at - record.startedAt),
    remainingBoundMs: ended ? 0 : _remainingBoundMs(record.phase, record.reach, currentIndex),
    outcome: record.outcome,
    directory: record.directory,
    // The box's install lines, already redacted at the producer. A COPY, so `get()` stays pure
    // and a caller that mutates the array cannot change what the next read returns.
    lines: record.lines.slice(),
  };
}

/** The six per-phase durations, the live phase included. */
function _timings(record, nowMs) {
  const at = record.endedAt !== null ? record.endedAt : nowMs;
  const out = { totalMs: Math.max(0, at - record.startedAt) };
  for (const id of PHASES) {
    let ms = Number(record.phaseMs[id]) || 0;
    if (record.endedAt === null && record.phase === id) ms += Math.max(0, nowMs - record.phaseStartedAt);
    out[`${id}Ms`] = ms;
  }
  return out;
}

/** Close the phase that was running into `phaseMs`; every state change goes through here. */
function _closePhase(record, at) {
  const spent = Math.max(0, at - record.phaseStartedAt);
  record.phaseMs[record.phase] = (Number(record.phaseMs[record.phase]) || 0) + spent;
}

/** The reach step's detail — index/total plus the candidate's HOST, and nothing else. */
function _reachDetail(detail) {
  if (!detail || typeof detail !== 'object') return null;
  return {
    index: Math.max(0, Number(detail.index) || 0),
    total: Math.max(0, Number(detail.total) || 0),
    host: String(detail.host === undefined || detail.host === null ? '' : detail.host),
  };
}

function createPairAttempts({ now = Date.now } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const entries = new Map();

  function _newRecord(id) {
    const startedAt = Number(clock()) || 0;
    return {
      id,
      phase: PHASES[0],
      phaseStartedAt: startedAt,
      phaseMs: { read: 0, reach: 0, join: 0, save: 0, announce: 0 },
      reach: null,
      lines: [],
      startedAt,
      endedAt: null,
      outcome: null,
      directory: null,
    };
  }

  /** A handle over one record. Every method is a NO-OP once `end()` has run. */
  function _handle(record) {
    return {
      id: record.id,
      /** The closed outcome code once `end()` has run, else null. The log line reads this. */
      get outcome() {
        return record.outcome;
      },
      phase(id, detail) {
        if (record.endedAt !== null) return;
        if (!PHASES.includes(id)) return;
        if (id === record.phase) {
          // Re-entering the SAME phase is not a new phase: `reach` re-asserts itself per candidate,
          // and its detail must follow without splitting the reach duration.
          if (id === 'reach' && detail) record.reach = _reachDetail(detail);
          return;
        }
        _closePhase(record, Number(clock()) || 0);
        record.phase = id;
        record.phaseStartedAt = Number(clock()) || 0;
        if (id === 'reach' && detail) record.reach = _reachDetail(detail);
      },
      /**
       * One producer-REDACTED install line (lib/cloud-add.js has already dropped the
       * pairing string, the join code value and every credential token). Appends to the record's ring,
       * keeping only the last PROGRESS_MAX_LINES. A no-op once `end()` has run and for an untracked
       * handle — `untracked()`'s record is never registered, so its lines are simply discarded.
       */
      progress(line) {
        if (record.endedAt !== null) return;
        const text = String(line === undefined || line === null ? '' : line);
        if (!text) return;
        record.lines.push(text);
        const overflow = record.lines.length - PROGRESS_MAX_LINES;
        if (overflow > 0) record.lines.splice(0, overflow);
      },
      end(outcome, extra) {
        if (record.endedAt !== null) return;
        const at = Number(clock()) || 0;
        _closePhase(record, at);
        record.endedAt = at;
        // The caller's outcome is already a closed code, but it is quoted into the log
        // line, so it is narrowed here too — a code can never smuggle a URL or a token into a log.
        const code = String(outcome === undefined || outcome === null ? '' : outcome)
          .replace(/[^A-Za-z0-9_-]+/g, '_')
          .slice(0, MAX_OUTCOME_CHARS);
        record.outcome = code || 'machine_pair_failed';
        const wanted = extra && extra.directory;
        record.directory = wanted === 'ok' || wanted === 'pending' ? wanted : null;
      },
      timings() {
        return _timings(record, Number(clock()) || 0);
      },
    };
  }

  /** Drop expired ENDED entries, then the oldest ended, then the oldest live one. */
  function _evict(at) {
    for (const [id, record] of entries) {
      if (record.endedAt !== null && at - record.endedAt >= ATTEMPT_TTL_MS) entries.delete(id);
    }
    while (entries.size >= MAX_ATTEMPTS) {
      let victim = null;
      for (const [id, record] of entries) {
        if (record.endedAt === null) continue;
        if (!victim || record.endedAt < victim.at) victim = { id, at: record.endedAt };
      }
      if (!victim) {
        for (const [id, record] of entries) {
          if (!victim || record.startedAt < victim.at) victim = { id, at: record.startedAt };
        }
      }
      if (!victim) break;
      entries.delete(victim.id);
    }
  }

  return {
    /**
     * Register one attempt. Returns null — never throws — for an id that fails ATTEMPT_ID_RE or
     * is already present (no takeover). The caller falls back to `untracked()` and proceeds.
     */
    begin(attemptId) {
      const id = typeof attemptId === 'string' ? attemptId : '';
      if (!ATTEMPT_ID_RE.test(id) || entries.has(id)) return null;
      _evict(Number(clock()) || 0);
      const record = _newRecord(id);
      entries.set(id, record);
      return _handle(record);
    },
    /** The snapshot for one id, or null when unknown/evicted. NEVER mutates. */
    get(attemptId) {
      const id = typeof attemptId === 'string' ? attemptId : '';
      if (!ATTEMPT_ID_RE.test(id)) return null;
      const record = entries.get(id);
      if (!record) return null;
      return _snapshot(record, Number(clock()) || 0);
    },
    size() {
      return entries.size;
    },
    /**
     * The handle the handler holds when the request carried no usable attemptId. Same methods,
     * never registered — so a caller can always compute timings for the log line.
     */
    untracked() {
      return _handle(_newRecord(''));
    },
  };
}

module.exports = {
  PHASES,
  PHASE_BOUND_MS,
  ATTEMPT_ID_RE,
  MAX_ATTEMPTS,
  ATTEMPT_TTL_MS,
  PROGRESS_MAX_LINES,
  createPairAttempts,
};
