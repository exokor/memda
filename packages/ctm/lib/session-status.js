'use strict';

const RESUMING_RESUME_PHASES = new Set(['preparing', 'spawning', 'loading', 'streaming', 'awaiting_user']);

// "Session lifecycle is one explicit FSM.
// One server-owned status union per session — {phase, activeFlags[]}, codex's ThreadStatus
// shape — pushed on change; 'waiting on approval / resuming / degraded' are flags on a phase,
// not parallel booleans."
//
// This is a PROJECTION, not a rewrite: no existing session field moves.
// projectSessionStatus(session) is a pure reducer over the fields server.js already writes
// today (`_lifecycleState`, `_resumeAttemptState.phase`, `_resumeBlocked`, `_pendingApproval`,
// `_pressureShed`) — see server.js's RESUME_PHASE enum (lib/resume-attempt-state.js) and the
// `_lifecycleState` values ('live'/'parking'/'parked'/'deferred'/'waking'/'degraded'/
// 'exited') for the source vocabulary this projects from.
//
// requestTransition(sessionId, to, cause) is the ONE gate for changing the FSM's *phase*.
// No timer may assign phase directly; it must name a cause and go through the edge table.
// The table is TOTAL: every (phase, cause) pair either matches a listed edge or is rejected
// with {ok:false, reason:'no-edge'} — requestTransition never throws and never returns
// undefined, so "no edge for this cause" is a loud, typed rejection, never a silent no-op
// (see tests/session-status-fsm.test.js's exhaustiveness test).
//
// activeFlags are NOT gated by the edge table — they are booleans-on-a-phase,
// still pure derivations of session fields, just correctly scoped as flags of the
// current phase instead of freestanding parallel state.

const PHASES = Object.freeze([
  'detached', 'attaching', 'resuming', 'live', 'degraded', 'parked', 'exited',
]);

const FLAGS = Object.freeze([
  'waiting-approval', 'waiting-input', 'resume-blocked', 'pressure-shed',
]);

/**
 * @param {object|null|undefined} session
 * @returns {{phase: string, activeFlags: string[]}}
 */
function projectSessionStatus(session) {
  if (!session || typeof session !== 'object') return { phase: 'detached', activeFlags: [] };
  const source = session;
  const lifecycleState = String(source._lifecycleState || '');
  const resumePhase = String(source._resumeAttemptState?.phase || source.resumePhase || '');
  const resumeBlocked = !!(source._resumeBlocked || source.resumeBlocked);
  let phase;
  if (lifecycleState === 'exited' || resumePhase === 'exited' || source._exited) phase = 'exited';
  else if (lifecycleState === 'parked' || lifecycleState === 'parking') phase = 'parked';
  else if (lifecycleState === 'degraded' || resumePhase === 'blocked') phase = 'degraded';
  else if (resumeBlocked || RESUMING_RESUME_PHASES.has(resumePhase)) phase = 'resuming';
  else if (lifecycleState === 'waking' || lifecycleState === 'deferred') phase = 'attaching';
  else if (lifecycleState === 'live' || (lifecycleState === '' && (resumePhase === 'ready' || resumePhase === ''))) phase = 'live';
  else phase = 'detached';

  const activeFlags = [];
  if (source._pendingApproval || source.pendingApproval) activeFlags.push('waiting-approval');
  if (resumePhase === 'awaiting_user') activeFlags.push('waiting-input');
  if (resumeBlocked) activeFlags.push('resume-blocked');
  if (source._pressureShed || source.pressureShed) activeFlags.push('pressure-shed');
  return { phase, activeFlags };
}

// --- FSM edge table --------------------------------------------------------------------
// from-phase -> cause -> to-phase. Data, not code, so the exhaustiveness test can walk it
// directly. 'exit' is legal from every non-exited phase (a session can always die); it is
// listed explicitly per phase rather than as a hidden wildcard so the table stays a single
// flat source of truth with no special-cased lookup logic in requestTransition.
const EDGE_TABLE = Object.freeze({
  detached: Object.freeze({
    'attach-start': 'attaching',
    exit: 'exited',
  }),
  attaching: Object.freeze({
    'attach-complete': 'live',
    'attach-failed': 'exited',
    'resume-start': 'resuming',
    exit: 'exited',
  }),
  resuming: Object.freeze({
    'resume-complete': 'live',
    'resume-degrade': 'degraded',
    park: 'parked',
    exit: 'exited',
  }),
  live: Object.freeze({
    'resume-start': 'resuming',
    park: 'parked',
    detach: 'detached',
    exit: 'exited',
  }),
  degraded: Object.freeze({
    'degrade-recover': 'live',
    'resume-start': 'resuming',
    park: 'parked',
    detach: 'detached',
    exit: 'exited',
  }),
  parked: Object.freeze({
    wake: 'attaching',
    exit: 'exited',
  }),
  exited: Object.freeze({
    // Terminal phase: no cause moves a session out of 'exited'. Every cause here is a
    // loud, typed rejection rather than a re-arm (an exited session never resurrects
    // via a timer racing the FSM; a NEW session gets a NEW sessionId/registry entry).
  }),
});

/**
 * @param {{now?: () => number, emit?: (payload: object) => void}} [opts]
 */
function createSessionStatusRegistry(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const emit = typeof opts.emit === 'function' ? opts.emit : null;
  const phases = new Map(); // sessionId -> current phase

  function getPhase(sessionId) {
    const id = String(sessionId || '');
    return phases.get(id) || 'detached';
  }

  /**
   * @param {string} sessionId
   * @param {string} to - a phase in PHASES
   * @param {string} cause - a cause key present (or not) in EDGE_TABLE[currentPhase]
   * @param {{activeFlags?: string[]}} [transitionOpts]
   * @returns {{ok:true, phase:string, changedAt:number}|{ok:false, reason:string}}
   */
  function requestTransition(sessionId, to, cause, transitionOpts = {}) {
    const id = String(sessionId || '');
    if (!id) return { ok: false, reason: 'invalid-session-id' };
    if (!PHASES.includes(to)) return { ok: false, reason: 'invalid-target-phase' };

    const from = getPhase(id);
    const edges = EDGE_TABLE[from] || {};
    const allowedTo = edges[cause];

    if (allowedTo === undefined) {
      return { ok: false, reason: 'no-edge' };
    }
    if (allowedTo !== to) {
      return { ok: false, reason: 'edge-target-mismatch' };
    }

    phases.set(id, to);
    const changedAt = now();
    const activeFlags = Array.isArray(transitionOpts.activeFlags) ? transitionOpts.activeFlags : [];
    if (emit) {
      emit({ type: 'session-status', sessionId: id, phase: to, activeFlags, changedAt });
    }
    return { ok: true, phase: to, changedAt };
  }

  function removeSession(sessionId) {
    phases.delete(String(sessionId || ''));
  }

  return { getPhase, requestTransition, removeSession };
}

module.exports = {
  PHASES,
  FLAGS,
  EDGE_TABLE,
  projectSessionStatus,
  createSessionStatusRegistry,
};
