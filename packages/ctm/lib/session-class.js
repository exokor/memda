'use strict';
// One declared class per session, read by every lifecycle policy. A delegated worker is a headless
// `claude -p` / `codex exec` process whose liveness belongs to worker-progress-guard.js (deadline,
// repetition stops), the proxy request budget and the CLI's own stream watchdogs; an interactive
// session is a TUI a human drives. Policies read a named capability, never an inline role check.
const CLASS_POLICY = Object.freeze({
  interactive: Object.freeze({
    resumeReadiness: true,      // resume lifecycle coordinator, hard ceiling, legacy resume watchdogs
    parkable: true,             // idle/pressure/cap/manual park, freeze tier
    relaunchFromRestore: true,  // boot eager restore, auto-resume drain, deferred wake, prewarm, crash auto-restart
    deferOnAbnormalExit: true,  // exit persistence may keep a deferred placeholder
    humanAttention: true,       // idle-notify / needs-you / mobile push, screen-scrape auto-approver
    approvalPark: true,         // the PreToolUse hook may park a tool call for a human
  }),
  worker: Object.freeze({
    resumeReadiness: false, parkable: false, relaunchFromRestore: false,
    deferOnAbnormalExit: false, humanAttention: false, approvalPark: false,
  }),
});
function isWorkerSession(session) { return !!session && session.agentRole === 'worker'; }
function sessionClassOf(session) { return isWorkerSession(session) ? 'worker' : 'interactive'; }
function sessionPolicy(session) { return CLASS_POLICY[sessionClassOf(session)]; }

// owner = who decides; classes = which session classes that owner may end. Closed set: a source
// test (tests/session-class.test.js) fails on any unregistered literal reason.
const KILL_REASONS = Object.freeze({
  user_close:                  Object.freeze({ owner: 'user',              classes: Object.freeze(['interactive', 'worker']) }),
  ctm_shutdown:                Object.freeze({ owner: 'ctm',               classes: Object.freeze(['interactive', 'worker']) }),
  ctm_restarted:               Object.freeze({ owner: 'worker-supervisor', classes: Object.freeze(['worker']) }),
  worker_deadline_exceeded:    Object.freeze({ owner: 'worker-supervisor', classes: Object.freeze(['worker']) }),
  // The proxyless guard's two new stop reasons -- the awake-clock deadline's absolute
  // 24 h lifetime, and a host whose OS awake clock cannot be read at all.
  worker_absolute_deadline_exceeded: Object.freeze({ owner: 'worker-supervisor', classes: Object.freeze(['worker']) }),
  worker_clock_unavailable:    Object.freeze({ owner: 'worker-supervisor', classes: Object.freeze(['worker']) }),
  worker_repeated_action:      Object.freeze({ owner: 'worker-supervisor', classes: Object.freeze(['worker']) }),
  worker_repeated_error:       Object.freeze({ owner: 'worker-supervisor', classes: Object.freeze(['worker']) }),
  worker_budget_stop:          Object.freeze({ owner: 'worker-supervisor', classes: Object.freeze(['worker']) }),
  worker_lead_stop:            Object.freeze({ owner: 'lead',              classes: Object.freeze(['worker']) }),
  resume_lifecycle_terminated: Object.freeze({ owner: 'resume-readiness',  classes: Object.freeze(['interactive']) }),
  resume_loading_timeout:      Object.freeze({ owner: 'resume-readiness',  classes: Object.freeze(['interactive']) }),
  resume_no_output:            Object.freeze({ owner: 'resume-readiness',  classes: Object.freeze(['interactive']) }),
  resume_no_frame:             Object.freeze({ owner: 'resume-readiness',  classes: Object.freeze(['interactive']) }),
  spawn_rollback:              Object.freeze({ owner: 'session-create',    classes: Object.freeze(['interactive', 'worker']) }),
});

/** The single place a session PTY is killed. '' = signal sent; 'kill_refused' = this reason's owner
 * may not end this class of session (nothing sent); 'kill_failed' = kill() threw. */
function killSessionProcess(session, reason, { signal } = {}) {
  const id = String((session && session.id) || '').slice(0, 8);
  const why = String(reason).slice(0, 64);
  const cls = sessionClassOf(session);
  const entry = Object.prototype.hasOwnProperty.call(KILL_REASONS, reason) ? KILL_REASONS[reason] : null;
  if (cls === 'worker' && (!entry || !entry.classes.includes('worker'))) {
    console.warn(`[kill-refused] session=${id} class=worker reason=${why}`);
    return 'kill_refused';
  }
  if (!entry) console.warn(`[kill-unregistered] session=${id} reason=${why}`);
  if (session) session._killReason = why;
  if (cls === 'worker') console.warn(`[worker-kill] session=${id} reason=${why}`);
  try { if (session && session.ptyProcess) { if (typeof signal === 'string' && signal) session.ptyProcess.kill(signal); else session.ptyProcess.kill(); } }
  catch (error) {
    console.warn(`[session-kill] kill failed (${String((error && error.code) || 'kill_failed').slice(0, 48)})`);
    return 'kill_failed';
  }
  return '';
}

module.exports = { CLASS_POLICY, KILL_REASONS, isWorkerSession, sessionClassOf, sessionPolicy, killSessionProcess };
