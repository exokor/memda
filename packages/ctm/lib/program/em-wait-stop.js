'use strict';

// The EM's Stop notice. On every Stop of a session that is the EM of
// an active program, CTM lists each lane whose newest report is an UNADDRESSED EM-owed wait — an
// `external` check nobody evaluates, a `worker` the lane does not own, or a question it filed
// (lib/program/em-owed-wait.js, the ONE reading the push, the ledger and this hook share). The notice is
// the THIRD surface of the same fact: the report producer pushes the transition, the ledger names
// it `em_owed_wait`, and this lists it on every Stop until the EM acts.
//
// Adds a FOURTH item kind: a lane whose newest report is `ready` and that the EM has not
// ended is owed a review (kind `ready`, aged from the ready report). It flows through the SAME
// `collectItems`/`emOwedWaitFact` reading and the SAME loop guard; only its line differs (`itemLine`
// renders the age with no `Next:` tail, since the review itself is the ask). The header and the ordering
// (oldest `since` first, EM items before unread reminders) are unchanged.
//
// INDEPENDENT OF THE WORKER-NOTICE DRAIN. `stopNotices` composes two notices that share nothing: the EM
// lane list here (computed from program rows, never from `drainNotices`/`unreadResults`, and never marked
// reminded) and `workerNotices.stopUnreadNotice` (unchanged). The EM one is returned FIRST so the caller
// can put it at the head of the response; a worker notice below it is byte-for-byte what it was.
//
// LOOP GUARD. The EM cannot end a turn with an item unaddressed unless it makes NO tool call for 3
// Stops in a row; that case is held back until the next tool call or 10 minutes, and one
// `em-wait-stop-loop` diagnostic records it (the same "the agent is re-stopping without acting" reading
// the unread-results nudge makes, with its own epoch). The tool epoch is fed from the SAME
// PostToolUse call ingress already makes for the worker notices (`noteToolEpoch`), so no second counter
// exists; a caller that injects `toolEpochOf` overrides it (a test).
//
// SWITCH. `CTM_PROGRAM_EM_OWED_WAIT=0` makes this return null/[] — the hook is byte-for-byte
// today's. Never throws: a database without the program tables answers "no lanes".

const { emOwedWaitFact, emOwedWaitEnabled } = require('./em-owed-wait');
const { listLanes, latestReports, getProgramLabel } = require('./store-read');
const { resolveProgramDb } = require('./membership');
const { listLaneQuestions } = require('../storage/program-store');
const workerNotices = require('../session-create/worker-notices');

const HEADER = '[CTM] Lanes waiting on you (their EM). Act on each before ending your turn:';
const TEXT_MAX = 160;
const HOLD_MS = 10 * 60e3;
// Like the worker-notice maps, bounded so a long-lived CTM never keeps one entry per session it has seen.
const LOOP_MAX_PARENTS = 512;

// emSessionId -> { setKey, count, lastToolEpoch, heldUntil }
const _loop = new Map();
// emSessionId -> tool epoch, fed by ingress's own PostToolUse counter (`noteToolEpoch`).
const _epochs = new Map();

/** The tool epoch the loop guard compares. An injected reader wins (a test); else the fed counter. */
function _toolEpochOf(emSessionId, injected) {
  if (typeof injected === 'function') {
    try {
      const value = Number(injected(emSessionId));
      return Number.isFinite(value) ? value : 0;
    } catch {
      // expected: a throwing epoch reader proves no tool call — the guard degrades to the fed counter
      return 0;
    }
  }
  return Number(_epochs.get(String(emSessionId)) || 0);
}

/**
 * Record that this EM made a tool call, so the loop guard re-arms. Called from ingress's existing
 * PostToolUse line with the epoch `workerNotices.noteLeadToolUse` already returns — no second counter.
 * @returns {number|null} the stored epoch
 */
function noteToolEpoch(emSessionId, epoch) {
  const id = String(emSessionId || '');
  const value = Number(epoch);
  if (!id || !Number.isFinite(value) || value <= 0) return null;
  _epochs.set(id, value);
  while (_epochs.size > LOOP_MAX_PARENTS) {
    const oldest = _epochs.keys().next().value;
    if (oldest === undefined) break;
    _epochs.delete(oldest);
  }
  return value;
}

/** A report/`waiting_on` stamp as epoch ms, or null. Accepts a number or an ISO string. */
function msOf(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/** The `question` text of the lane question a wait names, or '' when it cannot be read. */
function questionTextFor(db, ticketId, questionId) {
  if (!questionId) return '';
  try {
    const row = listLaneQuestions(db, { ticketId }).find((q) => String(q.id) === String(questionId));
    return row && row.question ? String(row.question) : '';
  } catch {
    // expected: no program_questions table yet — the line falls back to the question id
    return '';
  }
}

/** One line's quoted body: at most TEXT_MAX characters of the wait's own check/question text. */
function waiterText(db, wait, item) {
  const w = wait && typeof wait === 'object' ? wait : {};
  let raw = '';
  if (w.kind === 'external') raw = w.check || w.url || '';
  else if (w.kind === 'em') raw = questionTextFor(db, item.ticket_id, w.question_id) || w.question_id || '';
  else if (w.kind === 'worker') raw = String(w.ctm_session_id || '');
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  return text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text;
}

/** The one action sentence per wait kind. */
function actionFor(wait) {
  const w = wait && typeof wait === 'object' ? wait : {};
  if (w.kind === 'worker') return `memda_resume_worker ${String(w.ctm_session_id || '').slice(0, 8)}, or memda_program_lane_message`;
  if (w.kind === 'em') return `memda_program_lane_answer ${w.question_id || ''}`;
  return 'do it, or answer with memda_program_lane_message';
}

/** One rendered line for one item, in the exact shape the brief pins. */
function itemLine(db, item) {
  const minutes = Math.max(0, Math.floor((Number(item.age_ms) || 0) / 60e3));
  const label = item.label ? ` (${item.label})` : '';
  // A `ready` lane is not "waiting on" a named thing — the review itself is the ask, so its
  // line carries the age and no `Next:` tail. `waiting_on` is null for it.
  if (item.kind === 'ready') return `- ${item.slug}${label} — ready for your review, ${minutes}m.`;
  const body = waiterText(db, item.waiting_on, item);
  return `- ${item.slug}${label} waiting ${minutes}m on ${item.kind}: "${body}". Next: ${actionFor(item.waiting_on)}.`;
}

/**
 * Every unaddressed EM-owed wait for one EM session, oldest first. Read-only; never throws.
 * @returns {Array<object>} items {ticket_id, slug, kind, since, age_ms, label, waiting_on}
 */
function collectItems(db, emSessionId, now) {
  let programs = [];
  try {
    programs = db.prepare("SELECT * FROM programs WHERE em_ctm_session_id = ? AND state = 'active'").all(String(emSessionId));
  } catch {
    // expected: a database that never ran a program has no programs table — no lanes, no notice
    return [];
  }
  const items = [];
  for (const program of programs) {
    let label = '';
    try { label = String(getProgramLabel(db, program.id) || ''); } catch { label = ''; /* expected: an unreadable label leaves the line label-less */ }
    let lanes = [];
    try { lanes = listLanes(db, program.id); } catch { lanes = []; /* expected: an unreadable lane list carries no waits */ }
    for (const lane of lanes) {
      if (!lane || lane.ended || !lane.ctmSessionId) continue;
      let reports = [];
      try { reports = latestReports(db, lane.ticketId, 20); } catch { reports = []; /* expected: no readable reports means no owed wait */ }
      const fact = emOwedWaitFact({ db, lane, reports });
      if (!fact || fact.addressed === true) continue;
      const sinceMs = msOf(fact.wait.since);
      items.push({
        ticket_id: lane.ticketId,
        slug: String(lane.slug || lane.ticketId || ''),
        kind: fact.wait.kind,
        since: fact.wait.since,
        age_ms: sinceMs === null ? 0 : Math.max(0, now - sinceMs),
        label,
        waiting_on: fact.wait.waiting_on || lane.waitingOn || null,
      });
    }
  }
  items.sort((a, b) => (msOf(a.since) ?? 0) - (msOf(b.since) ?? 0) || String(a.slug).localeCompare(String(b.slug)));
  return items;
}

/**
 * The loop guard. Returns `{allowed, startedHold}`: `allowed:false` when the notice must be held back
 * (the same item set shown on 3 consecutive Stops with no tool call between them, within the 10-minute
 * hold); `startedHold:true` on the ONE Stop that begins the hold, so the caller writes its
 * `em-wait-stop-loop` diagnostic exactly once rather than on every held Stop.
 */
function loopGuardAllows(emSessionId, items, now, toolEpoch) {
  const setKey = items.map((item) => `${item.ticket_id}@${item.since}`).sort().join('|');
  const prev = _loop.get(emSessionId);
  // Still inside a hold this epoch began: hold back, but do NOT re-report (the hold already did).
  if (prev && prev.heldUntil && now < prev.heldUntil && toolEpoch === prev.lastToolEpoch) {
    return { allowed: false, startedHold: false };
  }
  const repeating = Boolean(prev) && prev.setKey === setKey && toolEpoch === prev.lastToolEpoch;
  const count = repeating ? prev.count + 1 : 1;
  const held = count >= 3;
  _loop.delete(emSessionId);
  _loop.set(emSessionId, { setKey, count: held ? 0 : count, lastToolEpoch: toolEpoch, heldUntil: held ? now + HOLD_MS : null });
  while (_loop.size > LOOP_MAX_PARENTS) {
    const oldest = _loop.keys().next().value;
    if (oldest === undefined) break;
    _loop.delete(oldest);
  }
  return { allowed: !held, startedHold: held };
}

/**
 * The EM's Stop notice, or null. PURE but for the injected readers. `deps.db` is a ready core
 * handle; `deps.dbModule` is accepted too and routed the one way every program reader routes it
 * (lib/program/membership.js#resolveProgramDb), so the ingress call site passes what it already holds.
 * @param {string} emSessionId
 * @param {{db?:object, dbModule?:object, now?:number, env?:object, recordSessionDiagnostic?:Function,
 *   toolEpochOf?:Function}} deps
 * @returns {{receipt_id:null, em_wait:true, text:string, items:Array<object>}|null}
 */
function emWaitStopNotice(emSessionId, deps = {}) {
  const id = String(emSessionId || '');
  if (!id) return null;
  if (!emOwedWaitEnabled(deps.env)) return null;
  const db = deps.db && typeof deps.db.prepare === 'function' ? deps.db : resolveProgramDb(deps);
  if (!db) return null;
  const now = Number.isFinite(Number(deps.now)) ? Number(deps.now) : Date.now();
  const items = collectItems(db, id, now);
  if (!items.length) return null;
  const toolEpoch = _toolEpochOf(id, deps.toolEpochOf);
  const guard = loopGuardAllows(id, items, now, toolEpoch);
  if (!guard.allowed) {
    // The diagnostic is written ONLY on the Stop where the hold STARTS (`startedHold`), so a run of
    // tool-less Stops inside the hold leaves one census row, not one per Stop.
    if (guard.startedHold && typeof deps.recordSessionDiagnostic === 'function') {
      try {
        deps.recordSessionDiagnostic(id, 'em-wait-stop-loop', {
          set_key: items.map((item) => `${item.ticket_id}@${item.since}`).sort().join('|'),
          tickets: items.map((item) => item.ticket_id),
        });
      } catch (error) {
        // REPORT: the census row is best-effort — a throwing diagnostic must never fail the Stop.
        console.error('[em-wait-stop] loop diagnostic failed:', (error && error.message) || error);
      }
    }
    return null;
  }
  const text = [HEADER, ...items.map((item) => itemLine(db, item))].join('\n');
  return { receipt_id: null, em_wait: true, text, items };
}

/**
 * The Stop notice LIST for `leadId` — the EM-wait notice FIRST (if any), then the worker-notice
 * reconcile's own result (if any). `opts` is passed to both readers unchanged (each ignores the keys it
 * does not know), so this adds no coupling between the two. Never throws; `[]` when both are silent.
 * @returns {Array<{receipt_id:null, text:string, em_wait?:true}>}
 */
function stopNotices(leadId, opts = {}) {
  const out = [];
  const emNotice = emWaitStopNotice(leadId, opts);
  if (emNotice) out.push(emNotice);
  const unread = workerNotices.stopUnreadNotice(leadId, opts);
  if (unread) out.push(unread);
  return out;
}

/** Test-only: clear the in-memory guard state (mirrors worker-notices#_resetForTest). */
function _resetForTest() {
  _loop.clear();
  _epochs.clear();
}

module.exports = { emWaitStopNotice, stopNotices, noteToolEpoch, HEADER, HOLD_MS, _resetForTest };
