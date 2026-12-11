'use strict';

//
// "a finished worker always reaches its idle lead."
//
// The class of bug this closes: a lead delegates workers, is told
// `lead_wake:"hook"` and ends its turn; the agent-bundle-drift relaunch then parks the
// idle lead and respawns its Claude CLI, which SIGTERMs the lead's process group and with it both
// in-process worker-watch asyncRewake watchers. The workers finish later and nothing
// can wake the lead: CTM holds the "Delegated worker … stopped" notices in
// lib/session-create/worker-notices.js, and those are only drained from the PostToolUse /
// hooks (lib/api/ingress.js#workerNoticeBody) -- an idle lead fires none.
//
// The rule is level-triggered, not "protect leads from the relaunch" and not "re-arm the watcher"
// (both keep the wake inside a process any park, crash or relaunch can kill). The watcher stays the
// path; this sweep is the GUARANTEE: CTM owns the undelivered terminal fact, and a live
// idle, non-parked lead that still has one after a short grace is told by CTM itself through the
// same delivery sink worker attention already uses. Because the predicate is state, not an event, a
// CTM restart (queue rebuilt by rebuildFromDb), a park, or a dead watcher all converge on the next
// tick.
//
// This module never types into the terminal itself: delivery is the injected `submitToLead`
// (createLocalSubmit, lib/program/events-wiring.js) -- inbox-watch when live, else the lead's PTY --
// exactly the sink lib/session-create/worker-attention.js uses (no new watcher).
//
// Non-goals: interrupting a lead whose provider turn is open (it drains the queue on its next
// turn).
//
// This replaces the old non-goal with the wake the program drain already owns: a PARKED lead is ASLEEP, not
// gone, so the sweep classifies the lead with the ONE classifier
// (lib/program/lane-liveness.js#laneLiveness: live/parked/deferred/blocked/absent) and, for
// parked/deferred, asks the ONE wake primitive (`wakeSession`, wired to recordLifecycle.
// _wakeLifecycleSessionDetailed) to reactivate it, bounded at 3 wakes per hour per lead. The notices
// STAY QUEUED -- nothing is typed into a session that is not running yet, so the
// next tick delivers them through the ordinary path once the lead is live. A `blocked` (quarantined
// resume) or `absent` lead is never woken, and a resume-blocked answer stops the wakes for the window
// instead of burning the budget on a session that cannot start.

const crypto = require('node:crypto');

const { boolFlag } = require('../env-flags');

/** How long a terminal fact may sit undelivered before CTM delivers it itself. The live
 *  watcher polls every DEFAULT_POLL_MS = 5000 (worker-watch.js), so 30 s = 6 of its polls: the
 *  watcher wins every race it is alive for, and a dead watcher costs the lead at most this much. */
const TERMINAL_BACKSTOP_GRACE_MS = 30000;

/** The sweep period. Idle cost is one pass over the queue's parents every 15 s. */
const TERMINAL_BACKSTOP_TICK_MS = 15000;

/** The wake bound -- the same 3-per-hour a program lane lives with (lib/program/lane-wake.js).
 *  Counted IN MEMORY per lead, per backstop instance: no column, no migration, and a restart
 *  forgets the count, which is the safe direction (the notice is still queued, so the worst case is one
 *  extra wake). Past the bound the notices stay queued for the next hook or human prompt. */
const TERMINAL_BACKSTOP_WAKE_MAX = 3;
const TERMINAL_BACKSTOP_WAKE_WINDOW_MS = 3_600_000;

/** ON unless `CTM_WORKER_TERMINAL_BACKSTOP` is a falsy token ('0'/'false'/'no'/'off'), read at
 *  CALL time through the shared parser (lib/env-flags.js), so a flip needs no restart. */
function backstopEnabled() { return boolFlag('CTM_WORKER_TERMINAL_BACKSTOP', true); }

/** dbModule/stateDir are resolved at CALL time: at wiring time in server/init/14.js `S.dbModule` is
 *  not published yet, so the wiring passes a getter. A plain value
 *  (the tests') is returned unchanged. */
function _resolve(value) { return typeof value === 'function' ? value() : value; }

/** How many worker lines a batch spells out before it summarises the rest as `… and K more`. */
const BATCH_LIST_MAX = 10;

/**
 * The client message id the
 * ledger keys a batch on.
 *
 * The id family's own contract is `^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$` -- no commas, at most 160
 * characters (lib/agent-session-kernel/parts/01-functions.js#CLIENT_MESSAGE_ID_RE, the SAME regex the
 * kernel normalises every incoming client message id with). The old
 * `…:<lead>:<receipt_id>,<receipt_id>,…` form broke it for every batch of two or more, so this
 * mints a deterministic digest instead: same notices, same id, every retry. A single notice keeps
 * the readable id it always had, but only while that id is itself contract-clean.
 */
const CLIENT_MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
function batchClientMessageId(lead, pending) {
  const single = pending.length === 1 ? `worker-terminal-backstop:${lead}:${String(pending[0].receipt_id || '')}` : '';
  if (single && CLIENT_MESSAGE_ID_RE.test(single)) return single;
  const digest = crypto.createHash('sha256')
    .update(pending.map((n) => String(n.receipt_id || '')).join('\n'))
    .digest('hex')
    .slice(0, 16);
  return `worker-terminal-backstop:${lead}:${digest}`;
}

/** The batch header's per-status counts, zero kinds omitted, in a stable order. */
function _statusCounts(workers) {
  const buckets = [['report_ready', 'reports ready', 'report ready'], ['exited', 'exited without a report', null], ['failed', 'failed', null]];
  const parts = [];
  const seen = new Set(buckets.map(([status]) => status));
  for (const [status, plural, singular] of buckets) {
    const n = workers.filter((w) => String(w.status || '') === status).length;
    if (!n) continue;
    parts.push(status === 'report_ready' ? `${n} ${n === 1 ? singular : plural}` : `${n} ${plural}`);
  }
  for (const status of [...new Set(workers.map((w) => String(w.status || 'terminal')))].filter((s) => !seen.has(s)).sort()) {
    const n = workers.filter((w) => String(w.status || 'terminal') === status).length;
    if (n) parts.push(`${n} ${status}`);
  }
  return parts;
}

/**
 * The ONE text this tick delivers to `lead`.
 *
 * A batch is ONE header, up to BATCH_LIST_MAX worker lines, `… and K more` when the rest were
 * summarised, the attention lines (they ride the same drain), and ONE tail line. No worker
 * line carries a full UUID: the id is always the first 8 characters. A lone worker notice (with or
 * without attention lines) keeps the queue's own line verbatim, so the hook path and this backstop
 * read identically and the existing single-notice tests are untouched.
 *
 * Correction: the formatter reads the STRUCTURED entry only (`title`, `line_state`) -- the title
 * was resolved from the running truth when the notice was queued (worker-notices#enqueueNotice);
 * the drain reads no DB. No db read, no guess, here.
 */
function batchText(list) {
  const workers = list.filter((n) => n.kind !== 'attention');
  if (workers.length <= 1) return '[CTM] ' + list.map((n) => n.text).join('\n');
  const lines = [
    `[CTM] ${workers.length} delegated workers stopped — ${_statusCounts(workers).join(', ')}:`,
  ];
  for (const notice of workers.slice(0, BATCH_LIST_MAX)) {
    const title = typeof notice.title === 'string' ? notice.title : '';
    const state = notice.line_state || String(notice.status || 'terminal');
    lines.push(`- ${title ? `"${title}" ` : ''}(${String(notice.worker_id || '').slice(0, 8)}) — ${state}`);
  }
  if (workers.length > BATCH_LIST_MAX) lines.push(`- … and ${workers.length - BATCH_LIST_MAX} more`);
  for (const notice of list.filter((n) => n.kind === 'attention')) lines.push(String(notice.text || ''));
  lines.push('Read memda_worker_status or memda_worker_wait for details.');
  return lines.join('\n');
}

/**
 * The terminal backstop. `sweep()` is the whole surface.
 *
 * @param {object} deps
 * @param {object} deps.notices        the worker-notices module (pendingParents/drainNotices/noticeText)
 * @param {Function} deps.getSession   (id) => live session object or null
 * @param {Function} deps.submitToLead (args) => Promise<{ok?, deliveredVia?}> -- createLocalSubmit(S)
 * @param {Function} deps.markDelivered (lead, workerId, generation) => Promise -- markDeliveredByRead
 * @param {object|Function} [deps.dbModule]     passed through to drainNotices (call-time resolved)
 * @param {object|Function} [deps.delegateWorker] passed through to drainNotices (call-time resolved)
 * @param {string|Function} [deps.stateDir]     the worker-watch root (call-time resolved)
 * @param {Function} [deps.recordDiagnostic]    (sessionId, event, details), best-effort
 * @param {Function} [deps.now] => ms, injected for the tests
 * @param {number}   [deps.graceMs]    TERMINAL_BACKSTOP_GRACE_MS
 * @param {Function} [deps.enabled] => boolean, backstopEnabled
 * @param {Function} [deps.livenessOf] (session) => {state, ...} -- lib/program/lane-liveness.js
 *   #laneLiveness bound with the resume-block reader. ABSENT -> today's `_lifecycleState` check, so a
 *   deps-free backstop behaves exactly as it does on main.
 * @param {Function} [deps.wakeSession] (id, opts) => Promise<{ok, state?, reason?, block?}> -- the ONE
 *   wake primitive (recordLifecycle._wakeLifecycleSessionDetailed). ABSENT -> a parked/deferred lead is
 *   skipped, as on main (the notice waits for a human prompt).
 * @param {number}   [deps.wakeMax]        TERMINAL_BACKSTOP_WAKE_MAX
 * @param {number}   [deps.wakeWindowMs]   TERMINAL_BACKSTOP_WAKE_WINDOW_MS
 * @returns {{ sweep(): Promise<{delivered: string[], skipped: Array<{lead: string, reason: string}>,
 *   woken: string[]}> }} `woken` lists the leads a wake was ACCEPTED for in this tick; a wake
 *   that failed, was refused, was exhausted or was skipped by a resume block is reported in `skipped`
 *   only. It is present only when a wake path is wired (`wakeSession`): the deps-free backstop keeps
 *   today's exact result shape, which is what the tests pin.
 */
function createTerminalBackstop({
  notices, getSession, submitToLead, markDelivered,
  dbModule = null, delegateWorker = null, stateDir = null, recordDiagnostic = null,
  now = Date.now, graceMs = TERMINAL_BACKSTOP_GRACE_MS, enabled = backstopEnabled,
  livenessOf = null, wakeSession = null,
  wakeMax = TERMINAL_BACKSTOP_WAKE_MAX, wakeWindowMs = TERMINAL_BACKSTOP_WAKE_WINDOW_MS,
} = {}) {
  // One sweep at a time: a tick that fires while the previous sweep is still awaiting a delivery
  // must not drain the same notices a second time (the drain already took them off the queue, so an
  // overlapping sweep would simply find nothing -- but the explicit guard keeps the invariant local).
  let inFlight = false;

  // The wake budget and the quarantine marks, IN MEMORY, keyed by lead id. `wakeStamps`
  // holds the timestamps of the wakes spent inside the window (pruned on every read, so it cannot grow
  // past the leads woken in the hour); `wakeBlockedUntil` holds the instant a `resume_blocked` answer
  // lifts (no further wake for the window); `exhaustedReported` remembers which leads already had
  // their ONE `wake-exhausted` diagnostic for the current episode, and is cleared the moment a wake is
  // allowed again, so a later episode reports too.
  const wakeStamps = new Map();
  const wakeBlockedUntil = new Map();
  const exhaustionReported = new Set();

  function _report(stage, error, lead) {
    // REPORT: a backstop fault is a missing wake, never a dead timer -- sweep() never throws out.
    console.warn(`[worker-terminal-backstop] ${stage} failed${lead ? ` for ${lead}` : ''}:`, (error && error.message) || error);
  }

  /** Today's classifier, verbatim: the raw `_lifecycleState` word, or 'live'. */
  function _legacyState(session) {
    const lifecycle = String(session._lifecycleState || '');
    return lifecycle === 'parked' || lifecycle === 'parking' ? lifecycle : 'live';
  }

  /** The lead's state word, from the ONE classifier when one is wired. A classifier that THROWS
   *  is read as the legacy verdict -- the direction that keeps today's skip, never an accidental "live". */
  function _stateOf(session) {
    if (typeof livenessOf !== 'function') return _legacyState(session);
    try {
      const verdict = livenessOf(session);
      return String((verdict && verdict.state) || '');
    } catch (error) {
      _report('livenessOf', error, session && session.id);
      return _legacyState(session);
    }
  }

  function _wakesLeft(lead, at) {
    const key = String(lead);
    const stamps = (wakeStamps.get(key) || []).filter((stamp) => at - stamp < wakeWindowMs);
    wakeStamps.set(key, stamps);
    return wakeMax - stamps.length;
  }

  function _spendWake(lead, at) {
    const key = String(lead);
    const stamps = wakeStamps.get(key) || [];
    stamps.push(at);
    wakeStamps.set(key, stamps);
  }

  /** One diagnostic row per wake refusal -- best-effort, like every other report here. */
  function _diagnose(lead, event, details) {
    try { recordDiagnostic(lead, event, details); }
    catch (error) { _report('diagnostic', error, lead); }
  }

  async function sweep() {
    const result = { delivered: [], skipped: [] };
    // `woken` exists exactly when a wake path is wired. The deps-free backstop is main's, key
    // for key (the tests pin that shape); production wires `wakeSession` in server/init/14.js.
    if (typeof wakeSession === 'function') result.woken = [];
    if (inFlight) return result;
    inFlight = true;
    try {
      // The switch is read at CALL time. Guarded like everything else -- this runs on a timer,
      // and sweep()'s contract is that it never rejects.
      try { if (!enabled()) return result; }
      catch (error) { _report('enabled', error); return result; }

      let leads = [];
      try { leads = notices.pendingParents({ now: now(), olderThanMs: graceMs }) || []; }
      catch (error) { _report('pendingParents', error); return result; }

      for (const lead of leads) {
        let session = null;
        try { session = getSession(lead); }
        catch (error) { _report('getSession', error, lead); result.skipped.push({ lead, reason: 'get-session-failed' }); continue; }
        // A lead mid-turn drains the queue on its own next Stop/PostToolUse, so typing into a busy
        // turn would be a stray prompt; every skip below keeps its notices queued (pendingParents() and
        // the classification are pure reads -- the queue is only ever touched in the delivery block).
        if (!session) { result.skipped.push({ lead, reason: 'no-session' }); continue; }
        // The classifier's word decides which of the three doors this lead takes. On main this is
        // `_lifecycleState` alone, which is why a DEFERRED placeholder (no PTY, any other lifecycle
        // word) used to fall through to the delivery path and be typed into.
        const state = _stateOf(session);
        if (state === 'parked' || state === 'deferred') {
          // A parked lead is ASLEEP. Ask the wake primitive and keep the notices queued --
          // the next tick (or the next hook) delivers them through the ordinary path once it is live.
          // Nothing is drained here, so a wake that never lands costs a notice nothing.
          if (typeof wakeSession !== 'function') { result.skipped.push({ lead, reason: 'parked' }); continue; }
          const at = now();
          // A quarantined resume cannot be started by asking again -- the window ends the silence.
          if ((wakeBlockedUntil.get(String(lead)) || 0) > at) { result.skipped.push({ lead, reason: 'wake-blocked' }); continue; }
          if (_wakesLeft(lead, at) <= 0) {
            // The bound is spent. The notices stay queued for the next hook / human prompt; the
            // operator is told ONCE per episode (the marker clears as soon as a wake is allowed again).
            if (!exhaustionReported.has(String(lead))) {
              exhaustionReported.add(String(lead));
              _diagnose(lead, 'worker-terminal-backstop-wake-exhausted', { wakeMax, wakeWindowMs });
            }
            result.skipped.push({ lead, reason: 'wake-exhausted' });
            continue;
          }
          exhaustionReported.delete(String(lead));
          _spendWake(lead, at);
          let verdict = null;
          try {
            verdict = await wakeSession(String(lead), { source: 'worker-terminal-backstop' });
          } catch (error) {
            // REPORT: a wake that threw is a refusal, not a dead sweep -- the notice stays queued and
            // the next tick may still wake the lead.
            _report('wakeSession', error, lead);
            verdict = { ok: false, reason: 'threw' };
          }
          if (verdict && verdict.ok === false && verdict.reason === 'resume_blocked') {
            // Stop asking for the window, and name the block so the operator reads WHY.
            wakeBlockedUntil.set(String(lead), at + wakeWindowMs);
            _diagnose(lead, 'worker-terminal-backstop-wake-blocked', { code: (verdict.block && verdict.block.code) || '' });
            result.skipped.push({ lead, reason: 'wake-blocked' });
            continue;
          }
          if (verdict && verdict.ok === true) result.woken.push(lead);
          result.skipped.push({ lead, reason: verdict && verdict.ok === true ? 'waking' : 'wake-failed' });
          continue;
        }
        // `blocked` (a quarantined resume) and `absent` are never woken -- and neither is any word
        // a future classifier adds: this door only skips, it never types and never spends a wake.
        if (state !== 'live') { result.skipped.push({ lead, reason: state || 'unknown-liveness' }); continue; }
        if (session.providerTurnOpen === true) { result.skipped.push({ lead, reason: 'provider-turn-open' }); continue; }

        let drained = null;
        try {
          drained = notices.drainNotices(lead, { now: now(), dbModule: _resolve(dbModule), delegateWorker: _resolve(delegateWorker), stateDir: _resolve(stateDir) });
          if (!drained || !Array.isArray(drained.notices) || !drained.notices.length) continue;
          // ALL notices pending for this lead are ONE submission (one wake per lead per tick).
          // One notice keeps the queue's own `text` verbatim; two or more are summarised into ONE
          // header + up to 10 short lines + one tail (no full UUID ever reaches the lead).
          const text = batchText(drained.notices);
          // The ledger's client message id -- a deterministic sha256 digest of the receipt ids for
          // a batch (the id family forbids commas and caps at 160 chars), the readable single id
          // otherwise. Never the raw comma-joined list, which is what silently failed to reach the ledger.
          const clientMessageId = batchClientMessageId(lead, drained.notices);
          const answer = await submitToLead({ sessionId: lead, text, clientMessageId });
          if (!answer || answer.ok === false) {
            // The delivery never reached the socket: put the notices back for the next tick.
            drained.abandon();
            _report('delivery refused', new Error(String(answer && answer.error || 'ok:false')), lead);
            result.skipped.push({ lead, reason: 'delivery-refused' });
            continue;
          }
          drained.commit();
          // The shared .delivered marker, so a late watcher (or the next hook) stays silent.
          // Each write is its own best-effort step -- one failure must not skip the others.
          // A delivered ATTENTION entry writes no marker at all -- the marker belongs to
          // the terminal fact alone, or the later terminal wake would be silenced by an advisory one.
          for (const n of drained.notices) {
            if (n.kind === 'attention') continue; // No .delivered marker for an attention entry
            try { await markDelivered(lead, n.worker_id, n.generation); }
            catch (error) { _report('delivered marker', error, lead); }
          }
          // One census row per delivery -- any non-zero rate in the field means a watcher died.
          // The row also counts the attention facts that needed custody (`attention:n`).
          try { recordDiagnostic(lead, 'worker-terminal-backstop', { workers: drained.notices.map((n) => n.worker_id), via: (answer && answer.deliveredVia) || 'pty', attention: drained.notices.filter((n) => n.kind === 'attention').length }); }
          catch (error) { _report('diagnostic', error, lead); }
          result.delivered.push(lead);
        } catch (error) {
          // REPORT: a thrown submit (or drain) is the next tick's job; settle the drain and move on.
          try { if (drained && typeof drained.abandon === 'function') drained.abandon(); }
          catch { /* expected: abandon is best-effort; the notice stays in memory either way */ }
          _report('sweep', error, lead);
          result.skipped.push({ lead, reason: 'error' });
        }
      }
    } finally {
      inFlight = false;
    }
    return result;
  }

  return { sweep };
}

module.exports = {
  createTerminalBackstop,
  backstopEnabled,
  // The batch renderer and the ledger-id mint, read directly by the tests.
  batchText,
  batchClientMessageId,
  CLIENT_MESSAGE_ID_RE,
  BATCH_LIST_MAX,
  TERMINAL_BACKSTOP_GRACE_MS,
  TERMINAL_BACKSTOP_TICK_MS,
  TERMINAL_BACKSTOP_WAKE_MAX,
  TERMINAL_BACKSTOP_WAKE_WINDOW_MS,
};
