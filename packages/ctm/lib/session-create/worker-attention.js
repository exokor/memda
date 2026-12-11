'use strict';

//
// "a denial is an event that reaches the lead".
//
// The class of bug this closes: a worker is auto-refused its first Edit
// ("this session has no approval surface"), CTM records the denial at the same
// millisecond and tells nobody, and the lead learns of it only when the process exits
// later. The worker observer already parses Claude Code's `permission_denied` stream event
// (lib/worker-turn-counter.js#_recordDenied); this module is the delivery half.
//
// One fact per (worker, generation, kind) -- never one per denial: the first denial of a
// generation is the actionable one, and the wake-budget design
// caps repeats. The fact is PERSISTED before it
// is delivered, so a CTM restart between the two cannot double-send; the read path
// (delegate-worker/parts/01-read-worker.js) surfaces the same fact in `memda_worker_status`, so
// "the wake is one line; the truth is in status" holds.
//
// Attention is never terminal: nothing here writes a sentinel, a receipt or a `.delivered`
// marker, and the terminal wake still arrives on exit. Hook-mode leads are reached through the
// existing per-session inbox watcher / PTY (`createLocalSubmit`, lib/program/events-wiring.js:240)
// and wait-mode leads through the existing waiter registry
// (`_wakeWaiters`, lib/session-create/worker-observability.js) -- no new watcher, no new preset
// row.
//
// A submit the lead
// REFUSED (it is parked, e.g. `session_not_live`) is not a delivery. The fact goes into the lead's
// worker-notice queue (`queueForLead` -> worker-notices#enqueueAttention), which the terminal backstop
// already drains every 15 s and already wakes a parked lead for -- so a denial reaches a parked lead
// without a new timer or watcher. An attention entry still writes no `.delivered` marker.

const { boolFlag } = require('../env-flags');
// The ONE rule for
// "inside cwd", shared with the brief parser and the resume's `normalizeOwnedPathList`, so
// "the lead can fix it" and "the resume accepts it" can never disagree.
const { resolveOwnedDeclaration } = require('./worker-brief');

/** The attention kinds this module may deliver. `report_waiting` is declared here but its TRIGGER
 *  is not wired up yet: a producer that fires it does not exist. */
const ATTENTION_KINDS = Object.freeze(['permission_denied', 'report_waiting']);

/** ON unless `CTM_WORKER_ATTENTION_WAKE` is a falsy token ('0'/'false'/'no'/'off'), read at
 *  CALL time through the shared parser (lib/env-flags.js), so a flip needs no restart. */
function attentionWakeEnabled() { return boolFlag('CTM_WORKER_ATTENTION_WAKE', true); }

/**
 * Is this fact one a lead can ACT
 * on? A `report_waiting` fact always is. A `permission_denied` fact is actionable only when it names
 * a file -- those are exactly the Write/Edit refusals this class of bug is about. A refusal of a
 * tool with no file (a bare Bash/Monitor/WebSearch refusal) tells
 * the lead nothing it can resume with, so it is still persisted and shown by `memda_worker_status`,
 * but it never wakes a lead. PURE: an unreadable fact reads as not actionable.
 *
 * A named file is not enough
 * -- the lead can only resume with a path INSIDE the worker's cwd, so an optional `fact.cwd` makes a
 * `permission_denied` fact actionable only when `resolveOwnedDeclaration(path, cwd)` keeps it in
 * scope. A missing/unknown cwd keeps today's wake (a lost actionable wake costs more than one
 * extra wake); a fact with no readable cwd therefore still wakes.
 * @param {{kind?: string, path?: string|null, cwd?: string|null}|null|undefined} fact
 * @returns {boolean}
 */
function attentionIsActionable(fact) {
  if (!fact || typeof fact !== 'object' || Array.isArray(fact)) return false;
  if (fact.kind === 'report_waiting') return true;
  if (fact.kind === 'permission_denied') {
    if (typeof fact.path !== 'string' || fact.path.length === 0) return false;
    if (typeof fact.cwd !== 'string' || fact.cwd.length === 0) return true;
    return !resolveOwnedDeclaration(fact.path, fact.cwd).outside;
  }
  return false;
}

/**
 * WHY a fact wakes
 * nobody, as a stable string the caller can count apart -- `null` when it DOES wake. Implemented in
 * terms of `attentionIsActionable`, so the two can never disagree: there is ONE decision path.
 * A pathful `permission_denied` fact whose known cwd it lies outside is `'outside_scope'` (the
 * resume the wake text promises would be refused `brief_owned_path_outside_cwd`); everything
 * else that does not wake -- a pathless refusal, another kind, junk -- is `'not_actionable'`.
 * @param {{kind?: string, path?: string|null, cwd?: string|null}|null|undefined} fact
 * @returns {null|'not_actionable'|'outside_scope'}
 */
function attentionSuppressReason(fact) {
  if (attentionIsActionable(fact)) return null;
  const outsideScope = fact && typeof fact === 'object' && !Array.isArray(fact)
    && fact.kind === 'permission_denied'
    && typeof fact.path === 'string' && fact.path.length > 0
    && typeof fact.cwd === 'string' && fact.cwd.length > 0;
  return outsideScope ? 'outside_scope' : 'not_actionable';
}

/** The one-line text a `permission_denied` wake carries. It names the file, and never
 *  the "… on a file" fallback -- a fact without a path is not actionable and never reaches here. */
function permissionDeniedText(ctmId, { generation, tool, path }) {
  return `Worker ${ctmId} (generation ${generation}) was refused ${tool} on ${path}: `
    + 'not in its owned files. It continues with what it can. '
    + 'Next: stop it and resume with owned_paths listing that file, or let it finish.';
}

/** The one-line text a `report_waiting` wake carries (the trigger ships later). */
function reportWaitingText(ctmId, { generation }) {
  return `Worker ${ctmId} (generation ${generation}) wrote its report and is waiting on its own `
    + 'background task. Read it now with memda_worker_status; the final wake still comes when it exits.';
}

/** The wake text for one attention fact, or '' for a kind with no text yet. */
function attentionText(ctmId, fact) {
  if (fact && fact.kind === 'permission_denied') return permissionDeniedText(ctmId, fact);
  if (fact && fact.kind === 'report_waiting') return reportWaitingText(ctmId, fact);
  return '';
}

/**
 * The newest persisted attention fact, flattened for a status payload. `runtime_json.attention`
 * is keyed by kind -- `{ permission_denied: { generation, at_ms, tool, path }, … }` -- and the
 * status/Wait answer names only the newest one. PURE: an unreadable value reads as `null`.
 * @param {object|null|undefined} attention the parsed `runtime_json.attention`
 * @returns {{kind: string, generation: number, at_ms: number, tool: string|null, path: string|null}|null}
 */
function newestAttentionFact(attention) {
  if (!attention || typeof attention !== 'object' || Array.isArray(attention)) return null;
  let newest = null;
  for (const [kind, fact] of Object.entries(attention)) {
    if (!fact || typeof fact !== 'object' || Array.isArray(fact)) continue;
    const at = Number(fact.at_ms);
    if (!Number.isFinite(at)) continue;
    if (!newest || at > newest.at_ms) {
      newest = {
        kind,
        generation: Number.isInteger(Number(fact.generation)) ? Number(fact.generation) : 0,
        at_ms: at,
        tool: typeof fact.tool === 'string' ? fact.tool : null,
        path: typeof fact.path === 'string' ? fact.path : null,
      };
    }
  }
  return newest;
}

function parseRuntime(row) {
  if (!row || typeof row.runtime_json !== 'string' || !row.runtime_json) return {};
  try {
    const parsed = JSON.parse(row.runtime_json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // expected: a malformed runtime row reads as empty, never a delivery failure
  }
}

/**
 * The `report_waiting` gate. The event fires off a turn-end `result`, which
 * a worker can also reach while EXITING normally -- so the fact is only actionable when (a) the
 * terminal sentinel does not already exist (a worker that exited gets only its terminal wake) and
 * (b) the report was written after this generation started. Consulted BEFORE anything is persisted
 * (Ordering is unchanged); a missing `reportState` dep fails CLOSED to `no_report`.
 * @param {((ctmId: string) => Promise<{reportMtimeMs: number|null, terminalExists: boolean}>|{reportMtimeMs: number|null, terminalExists: boolean})|undefined} reportState
 * @param {string} ctmId
 * @param {number|null} generationStartedAtMs
 * @returns {Promise<{delivered: false, via: null, reason: 'terminal'|'no_report'}|null>}
 */
async function reportWaitingBlocked(reportState, ctmId, generationStartedAtMs) {
  const noReport = { delivered: false, via: null, reason: 'no_report' };
  if (typeof reportState !== 'function') return noReport; // fail closed: nothing can be proven without it
  const state = (await reportState(ctmId)) || {};
  if (state.terminalExists === true) return { delivered: false, via: null, reason: 'terminal' };
  const mtime = Number(state.reportMtimeMs);
  const started = Number(generationStartedAtMs);
  if (!Number.isFinite(mtime) || !Number.isFinite(started) || !(mtime > started)) return noReport;
  return null;
}

/**
 * Every dependency is a CALL-TIME getter: the server builds this once at init, and
 * `S.dbModule` / `S.getSession` / `createLocalSubmit(S)` must be resolved when a note actually
 * fires, never captured at configure time.
 *
 * @param {object} deps
 * @param {(ctmId: string) => object|null} deps.getWorkerRow  the `worker_sessions` row
 * @param {(ctmId: string, patch: object) => void} deps.updateWorkerRow
 * @param {(parentCtmId: string) => 'hook'|'wait'|null} deps.leadWakeMode
 * @param {(args: {sessionId: string, text: string, clientMessageId: string}) => Promise<object>} deps.submitToLead
 * @param {(ctmId: string, why: string) => void} deps.wakeWaiters
 * @param {(ctmId: string) => {reportMtimeMs: number|null, terminalExists: boolean}} [deps.reportState]  consulted only for `report_waiting`
 * @param {(fact: {parent: string, worker_id: string, generation: number, kind: string, text: string, at_ms: number}) => object|null} [deps.queueForLead]
 * the lead's worker-notice
 *   queue. A REFUSED (or thrown) hook-mode submit hands the fact here so the terminal backstop's own
 *   custody wakes the lead; production wires it to
 *   `require('./worker-notices').enqueueAttention`.
 * @param {() => number} [deps.now]
 * @param {() => boolean} [deps.enabled]
 * @returns {{ note(ctmId: string, fact: {generation: number, kind: string, tool?: string|null, path?: string|null, generation_started_at_ms?: number|null}): Promise<{delivered: boolean, via: 'inbox-watch'|'pty'|'waiter'|'queued'|null, reason?: string}> }}
 */
function createWorkerAttention({
  getWorkerRow,
  updateWorkerRow,
  leadWakeMode,
  submitToLead,
  wakeWaiters,
  reportState,
  queueForLead,
  now = Date.now,
  enabled = attentionWakeEnabled,
} = {}) {
  /**
   * Deliver one attention fact. NEVER throws and never rejects (REPORT only): it is called from the
   * worker observer's event listener, where a throw would be swallowed and a rejection unhandled.
   */
  async function note(ctmId, { generation, kind, tool = null, path = null, generation_started_at_ms = null } = {}) {
    const id = String(ctmId || '');
    const gen = Number.isInteger(Number(generation)) ? Number(generation) : 0;
    // Hoisted out of the try so BOTH refusal paths (an `ok:false` answer and a THROWN
    // submit) can hand the same fact to the lead's notice queue. `submitted` marks a failure that
    // happened AT OR AFTER the submit -- an earlier throw (a bad row, a bad sink) is not a refusal.
    let row = null;
    let runtime = {};
    let attention = {};
    let parent = '';
    let at = 0;
    let text = '';
    let submitted = false;
    /** Queue the fact for the lead and re-persist the mark with `queued_at_ms` when it landed. */
    function queueRefused() {
      const queued = typeof queueForLead === 'function'
        ? queueForLead({ parent, worker_id: id, generation: gen, kind, text, at_ms: at })
        : null;
      if (queued && row && typeof updateWorkerRow === 'function') {
        updateWorkerRow(id, { runtime_json: JSON.stringify({ ...runtime, attention: { ...attention, [kind]: { generation: gen, at_ms: at, tool, path, queued_at_ms: at } } }) });
      }
      return queued;
    }
    try {
      if (!id || !ATTENTION_KINDS.includes(kind)) return { delivered: false, via: null, reason: 'invalid' };
      if (!enabled()) return { delivered: false, via: null, reason: 'disabled' };
      // Only `report_waiting` is gated on report freshness / the terminal sentinel;
      // `permission_denied` is unchanged. The gate runs before the `already` check and before any
      // persistence, so a skip writes nothing.
      if (kind === 'report_waiting') {
        const blocked = await reportWaitingBlocked(reportState, id, generation_started_at_ms);
        if (blocked) return blocked;
      }
      row = typeof getWorkerRow === 'function' ? getWorkerRow(id) : null;
      runtime = parseRuntime(row);
      attention = runtime.attention && typeof runtime.attention === 'object' && !Array.isArray(runtime.attention)
        ? runtime.attention : {};
      const prior = attention[kind];
      // One fact per (worker, generation, kind). A stored mark from THIS generation or a
      // later one means this fact was already delivered (or superseded) -- a restart cannot resend.
      if (prior && Number(prior.generation) >= gen) return { delivered: false, via: null, reason: 'already' };
      at = (() => { const v = now(); return Number.isFinite(v) ? v : Date.now(); })();
      // Persisted BEFORE delivery, so a crash between the two can only lose the wake, never
      // duplicate it.
      if (row && typeof updateWorkerRow === 'function') {
        updateWorkerRow(id, { runtime_json: JSON.stringify({ ...runtime, attention: { ...attention, [kind]: { generation: gen, at_ms: at, tool, path } } }) });
      }
      // The fact is persisted (above)
      // and shown by `memda_worker_status`, but a permission_denied fact wakes nobody unless it
      // names a file. This sits AFTER the persist and BEFORE any wake, so the record survives and
      // neither a waiter wake nor a hook submit/queue ever runs for an unactionable fact.
      //
      // A named file
      // is not enough either -- a refusal outside the worker's cwd cannot be resumed (the
      // resume is refused `brief_owned_path_outside_cwd`), so it wakes the lead only when the
      // worker row's `launch_json.cwd` puts it in scope. The persist above is untouched, so the
      // suppressed fact is still recorded and still shown by `memda_worker_status`;
      // `attentionSuppressReason` labels the two suppressions apart.
      let cwd = null;
      try { cwd = JSON.parse(row?.launch_json || '{}').cwd ?? null; } catch { /* expected: unparseable launch_json -> unknown cwd -> wake */ }
      const why = attentionSuppressReason({ kind, path, cwd });
      if (why) return { delivered: false, via: null, reason: why };
      // Wait-mode leads first -- 'attention' is an event like 'advisory' (no generation
      // comparison), and it is harmless when no waiter is parked.
      if (typeof wakeWaiters === 'function') wakeWaiters(id, 'attention');
      parent = row ? String(row.parent_ctm_session_id || '') : '';
      const mode = typeof leadWakeMode === 'function' && parent ? leadWakeMode(parent) : null;
      if (mode !== 'hook') return { delivered: true, via: 'waiter' };
      text = attentionText(id, { kind, generation: gen, tool, path });
      submitted = true;
      const answer = await submitToLead({
        sessionId: parent,
        text,
        clientMessageId: `worker-attention:${id}:${gen}:${kind}`,
      });
      submitted = false;
      if (!answer || answer.ok === false) {
        // A refused submit (e.g. session_not_live: the lead is parked) is NOT delivered. Hand
        // the fact to the queue the terminal backstop already wakes for; `queued_at_ms` is recorded.
        const queued = queueRefused();
        return { delivered: false, via: queued ? 'queued' : null, reason: String((answer && answer.error) || 'refused') };
      }
      return { delivered: true, via: (answer && answer.deliveredVia) || 'pty' };
    } catch (error) {
      // REPORT: the observer's listener must never see this throw, and a lost wake is not a reason
      // to lose the denial record the observer already wrote.
      console.error(`[worker-attention] ${kind || 'attention'} note failed for ${id}:`, (error && error.message) || error);
      // Only a submit that threw AT OR AFTER the call is a refusal to queue; an earlier fault is
      // not, and the queue itself must never turn a lost wake into a rejected promise.
      if (submitted) {
        let queued = null;
        try { queued = queueRefused(); } catch { /* expected: a failed queue loses the wake, never rejects */ }
        return { delivered: false, via: queued ? 'queued' : null, reason: 'error' };
      }
      return { delivered: false, via: null, reason: 'error' };
    }
  }

  return { note };
}

module.exports = { createWorkerAttention, newestAttentionFact, attentionText, attentionIsActionable, attentionSuppressReason, ATTENTION_KINDS };
