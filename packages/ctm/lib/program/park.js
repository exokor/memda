'use strict';

// Keep a PARKED program lane cheap. This is COMPACT-ONLY.
//
// A lane (TL) "parks" when it ends its turn while it waits on a worker or a landing job: its next wake
// replays the whole cached prefix, so the per-call cost scales with `cache_read`. The rule, exactly:
//
//   * the lane's last provider call had `cache_read > PARK_COMPACT_TOKENS` -> submit exactly ONE
//     `/compact <focus>` per park, through the existing idle-submit path (never mid-turn);
//   * the lane is STILL above `COMPACT_INEFFECTIVE_TOKENS` on a park AFTER that compaction ->
//     `console.warn` `[program-park] compact_ineffective …` once per recorded boundary and NOTHING else;
//   * program lanes only — never the EM, never a non-program session.
//
// THE RE-SEAT WAS REMOVED: it launched a fresh session for the lane, moved the binding to it and never stopped the old
// one, so every re-seat left TWO live sessions per lane (every observed re-seat was a false
// positive: a real compaction brings the lead back under the park threshold). `onLeadParked` returns only 'none' | 'compact';
// a lane whose compaction really failed is now visible as one `compact_ineffective` log line.
//
// "AFTER THAT COMPACTION" IS RECORDED STATE, NOT A HOPE. A compaction is recognised only through the
// injected `lastCompaction(sessionId)` -> `{at, postTokens}|null`, CTM's own recorded compaction
// marker: `ctm_runtime_events` rows of type `context_compacted`/`compact_boundary` (DDL db.js:5044,
// written by lib/runtime-context-truth.js:196 `recordRuntimeCompactBoundary`, read by
// db.js:9500 `latestRuntimeEventOfTypes(sessionId, ['context_compacted','compact_boundary'])`). The
// state machine is therefore:
//
//   submitted, not yet recorded  -> 'none'
//   recorded after our submit,
//     newest call still > 200k   -> 'none' + one `compact_ineffective` log for that boundary
//   recorded after our submit,
//     newest call <= 200k        -> 'none'  (the /compact worked; a later honest growth may compact again)
//   nothing recorded since       -> 'compact' when `cache_read > 250k` (one per parkId, one per lineage)
//
// The only in-memory facts left are the one-action-per-park rule (`_parks`), the time of our LAST
// submit for the session (`_lanes[sessionId].submittedAtMs`), which is what makes "recorded AFTER our
// submit" answerable at all, and the set of boundaries already reported compact_ineffective (bounded,
// one line per boundary). A submit older than PENDING_COMPACT_MAX_MS is presumed LOST (the harness
// never compacted): it is forgotten so a later park may ask again.
//
// WHAT THIS MODULE IS NOT. It holds no db handle, opens no file, reads no clock of its own and parses
// no transcript: every fact arrives through injected deps (`readLane`, `lastCompaction`, `submitPrompt`,
// `isIdle`, `ownerHoldOf`, `now`), exactly the discipline lib/program/lane-launch.js keeps. The production reader is
// built here too (`createLaneReader`), from the program tables via lib/program/store-read.js and the
// stage table lib/program/stage.js.
//
// THE PARK IDENTITY (`parkId`). The caller supplies it — see `parkIdFor`, which prefers the lead's
// turn/generation id at the park point (the Stop hook's `prompt_id`) and, when the harness sends none,
// falls back to the transcript path plus a MONOTONIC per-session counter. It is never a constant: a
// constant id would make the first park of a session the last one that could ever act. One
// action per parkId: a repeated park signal for the same turn is a no-op (in-memory, bounded — the
// same lifecycle the arming markers of lib/session-create/worker-watch.js keep).
//
// THE `lastCacheRead` SOURCE. The lane's LAST PROVIDER CALL's `cache_read`, as CTM records it: the
// per-request usage ledger (`<dataDir>/usage.db`, `usage_calls.cache_read` — the same recorded source
// bin/lead-scorecard.js and bin/lead-wait-census.js read). It is passed IN, because this module must
// never open a db on the hook path.
// The reading is the LEAD's OWN — the
// caller scopes it to `role:'self'` provider sessions and to calls with an empty `agent_id` — so a
// delegated worker's bigger context can never be mistaken for the lane's. `lastCallAtMs` carries the
// reading's own time so "is the reading NEWER than the compaction?" is answerable.

const { boolFlag } = require('../env-flags');
const { getProgram, getLane, getMember, latestReports, activeRulings, programLabel } = require('./store-read');
const { computeLaneStage } = require('./stage');
// The caller-shape routing the other program readers keep (grants.js, rulings.js, payload-program.js):
// a ready `db` handle OR a `dbModule`, so the park point can pass the ingress dbModule it already has.
const { resolveProgramDb } = require('./membership');

// INFERENCE thresholds: the cost is measured before and after, and the flag only
// ships flag-default-ON once the $-per-terminal-fact drop is measured.
const PARK_COMPACT_TOKENS = 250000;
// The re-seat's own RESEAT_AFTER_COMPACT_TOKENS survives
// ONLY as this log threshold: at or below it a recorded compaction counts as effective.
const COMPACT_INEFFECTIVE_TOKENS = 200000;

// The focus line is at most 400 chars — the same MAX_TEXT bound the wake text keeps.
const FOCUS_MAX_CHARS = 400;
// Both in-memory maps are bounded LRUs: a long-lived primary sees many lanes over many days, so an
// unbounded Map would leak.
const MAX_MEMORY_ENTRIES = 500;
// How many reports the stage table is allowed to read (only ever consults the newest).
const REPORT_LOOKBACK = 5;
// A submit we never saw recorded is presumed LOST after this long, so a lane can be asked again (it is
// still never re-seated from a lost submit). Long enough that a slow `/compact` is never double-asked.
const PENDING_COMPACT_MAX_MS = 30 * 60 * 1000;

const _parks = new Map(); // parkId -> { action, atMs }
// ctmSessionId -> { submittedAtMs, atMs }: `submittedAtMs` is our LAST `/compact` submit, kept until a
// recorded compaction lands after it. That single mark is what answers "recorded after our submit".
const _lanes = new Map();
// ctmSessionId -> monotonic counter, the park identity's tail when the harness sends no `prompt_id`.
const _parkSeq = new Map();
// ctmSessionId -> { at, postTokens, preTokens, trigger }: the newest compaction CTM RECORDED for the
// session, observed in-process at lib/runtime-context-truth.js#recordRuntimeCompactBoundary (the one
// main-thread writer of `context_compacted`, called from server/parts/43-index-model.js). In memory on
// purpose: our own `/compact` submit mark (`_lanes`) is in memory too, so after a restart both are empty
// together and a lane can only compact again off a stale pairing, never act on one.
const _compactions = new Map();
// `${sessionId}:${compaction.at}` -> true: the recorded boundaries already reported `compact_ineffective`.
// Bounded LRU (a long-lived primary sees many lanes over many days), so the log line appears ONCE per
// boundary however many parks land in that boundary's window.
const _ineffective = new Map();

function nonEmpty(value) {
  return typeof value === 'string' ? value.trim().length > 0 : (value !== null && value !== undefined && value !== '');
}

function remember(map, key, value) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > MAX_MEMORY_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function forget(map, key) {
  map.delete(key);
}

function laneMemory(sessionId) {
  let entry = _lanes.get(sessionId);
  if (!entry) entry = { submittedAtMs: null, atMs: 0 };
  return entry;
}

/**
 * The session's un-accounted `/compact` submit time, or null. A submit older than
 * PENDING_COMPACT_MAX_MS is presumed LOST — the harness never compacted — and is forgotten in place so
 * a later park may honestly ask again (never a licence to act: only a RECORDED compaction can).
 */
function refreshPending(memory, atMs) {
  const pending = memory.submittedAtMs;
  if (pending !== null && pending !== undefined && pending > 0 && atMs > 0 && atMs - pending > PENDING_COMPACT_MAX_MS) {
    memory.submittedAtMs = null;
  }
  return memory.submittedAtMs;
}

/**
 * The park identity. `prompt_id` (the harness's turn/generation id) is the identity when it is there;
 * otherwise the Stop payload's `transcript_path` plus a MONOTONIC per-session counter — never a
 * constant, so a session whose harness omits `prompt_id` still gets exactly one action per park
 * PURE apart from the bounded counter LRU.
 */
function parkIdFor(input = {}) {
  const sessionId = nonEmpty(input.sessionId) ? String(input.sessionId).trim() : '';
  const promptId = nonEmpty(input.promptId) ? String(input.promptId).trim() : '';
  if (sessionId && promptId) return `${sessionId}:${promptId}`;
  const seq = (Number(_parkSeq.get(sessionId)) || 0) + 1;
  remember(_parkSeq, sessionId, seq);
  const where = nonEmpty(input.transcriptPath) ? String(input.transcriptPath).trim() : '';
  return `${sessionId}:${where}:${seq}`;
}

/** Test seam: the maps are process-local by design (the arming markers' lifecycle), so a test resets them. */
function _resetForTests() {
  _parks.clear();
  _lanes.clear();
  _parkSeq.clear();
  _compactions.clear();
  _ineffective.clear();
}

/**
 * The listener for lib/runtime-context-truth.js#onCompactBoundary: remember the newest RECORDED
 * compaction per session. Ignores a row older than the one already held (replays, out-of-order files).
 */
function noteCompaction(input) {
  const sessionId = input && typeof input.ctmSessionId === 'string' ? input.ctmSessionId : '';
  const at = Number(input && input.at);
  if (!sessionId || !Number.isFinite(at) || at <= 0) return false;
  const held = _compactions.get(sessionId);
  if (held && held.at >= at) return false;
  const num = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : null);
  remember(_compactions, sessionId, {
    at,
    postTokens: num(input.postTokens),
    preTokens: num(input.preTokens),
    trigger: typeof input.trigger === 'string' ? input.trigger : '',
  });
  return true;
}

/** The `lastCompaction` dep for onLeadParked: the newest compaction noted for the session, or null. */
function lastNotedCompaction(sessionId) {
  const held = _compactions.get(String(sessionId || ''));
  return held ? { ...held } : null;
}

/** The flag: `CTM_PROGRAM_PARK_COMPACT`, default ON in source. */
function parkCompactEnabled() {
  return boolFlag('CTM_PROGRAM_PARK_COMPACT', true);
}

function enabledFor(deps) {
  return typeof (deps && deps.enabled) === 'boolean' ? deps.enabled : parkCompactEnabled();
}

/**
 * A program LANE's state — as opposed to the EM's (no ticket) or a non-program session's (no row).
 * own definition is the program_members row; the lane identity is the ticket it carries.
 */
function isLaneProgramState(state) {
  return Boolean(state) && typeof state === 'object' && !Array.isArray(state)
    && nonEmpty(state.ticketId) && nonEmpty(state.programId);
}

/** waiting_on vocabulary rendered as one stable id per wait (never free text). */
function waitId(wait) {
  if (typeof wait === 'string') return wait.trim() || null;
  if (!wait || typeof wait !== 'object') return null;
  const kind = String(wait.kind || '');
  switch (kind) {
    case 'landing_job': return nonEmpty(wait.id) ? `landing:${wait.id}` : null;
    case 'worker': return nonEmpty(wait.ctm_session_id) ? `worker:${wait.ctm_session_id}` : null;
    case 'lane': return nonEmpty(wait.ticket_id) ? `lane:${wait.ticket_id}` : null;
    case 'owner': return 'owner';
    case 'timer': return 'timer';
    case 'external': return nonEmpty(wait.url) ? `external:${wait.url}` : null;
    default: return null;
  }
}

/**
 * Every open wait the lane has, as stable ids: the caller's `openWaits` first (the armed workers * landing jobs the park point already knows), then whatever the lane row and its newest report name.
 * Order-stable and duplicate-free, so the focus line is deterministic.
 */
function collectWaitIds(openWaits, state) {
  const out = [];
  const push = (id) => { if (id && !out.includes(id)) out.push(id); };
  for (const wait of Array.isArray(openWaits) ? openWaits : []) push(waitId(wait));
  const lane = state && state.lane ? state.lane : null;
  if (lane) push(waitId(lane.waitingOn));
  const reports = state && Array.isArray(state.reports) ? state.reports : [];
  if (reports.length) push(waitId(reports[0] && reports[0].waitingOn));
  return out;
}

/** The same wait can be named by both the lane row and its newest report; keep one per rendered id. */
function dedupeWaits(list) {
  const out = [];
  for (const wait of Array.isArray(list) ? list : []) {
    if (!wait) continue;
    const id = waitId(wait);
    if (!id) continue;
    if (out.some((existing) => waitId(existing) === id)) continue;
    out.push(wait);
  }
  return out;
}

/** One line of whitespace, so a multi-line scope can never break the focus line's structure. */
function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/**
 * The focus line: `/compact Focus: lane <slug> (<ticketId>); open waits: <ids>; next: <action>`,
 * at most 400 chars (FOCUS_MAX_CHARS). PURE.
 */
function buildCompactFocus(programState, openWaits = []) {
  const state = programState && typeof programState === 'object' ? programState : {};
  const lane = state.lane && typeof state.lane === 'object' ? state.lane : state;
  const waits = collectWaitIds(openWaits, state);
  const stage = state.stage && typeof state.stage === 'object' ? state.stage : {};
  const next = nonEmpty(stage.action) ? String(stage.action)
    : (waits.length ? `await ${waits.length} wait(s)` : 'report stage and next step');
  const slug = oneLine(lane.slug) || '(unknown lane)';
  const ticket = oneLine(lane.ticketId) || '(no ticket)';
  const line = `/compact Focus: lane ${slug} (${ticket}); open waits: ${waits.join(',') || 'none'}; next: ${next}`;
  return line.slice(0, FOCUS_MAX_CHARS);
}

/** One `/compact` per park: the client message id is derived from the park id, so a retry cannot double-submit. */
function compactClientMessageId(parkId) {
  return `park-compact-${String(parkId).replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 160)}`;
}

/** A read that never throws: an unreadable lane read is "not a program lane", never a hook failure. */
async function readLaneSafely(readLane, sessionId) {
  try {
    const state = await readLane(sessionId);
    return state && typeof state === 'object' ? state : null;
  } catch {
    return null; // expected: a non-program session, a CTM with no program tables, or an unreadable row
  }
}

/** The idle gate: the event router's own rule (a busy target is never interrupted; the row waits). */
async function isIdleFor(deps, sessionId) {
  // A session the owner STOPPED, or
  // is typing in, is never "idle" here either. The park path is another automated turn-starter
  // (the /compact), so it reads the SAME hold the program event drain reads — an interrupt
  // must not be indistinguishable from a finished turn on this path any more than on that one.
  if (typeof deps.ownerHoldOf === 'function' && deps.ownerHoldOf(sessionId)) return false;
  if (typeof deps.isIdle !== 'function') return true; // no gate injected: the submit path itself is idle-only
  try {
    return (await deps.isIdle(sessionId)) !== false;
  } catch {
    return false; // expected: an unreadable status verdict must never be read as "idle" and interrupt a turn
  }
}

/** The recorded compaction of a session, read safely: an unreadable record is "no record". */
async function readCompactionSafely(lastCompaction, sessionId) {
  if (typeof lastCompaction !== 'function') return null;
  try {
    const value = await lastCompaction(sessionId);
    if (!value || typeof value !== 'object') return null;
    const at = Number(value.at);
    if (!Number.isFinite(at) || at <= 0) return null;
    return { at, postTokens: Math.max(0, Math.round(Number(value.postTokens) || 0)) };
  } catch {
    return null; // expected: a failed marker read is "nothing recorded", never a hook failure
  }
}

/**
 * The decision, performed through injected deps.
 * @param {{sessionId:string, lastCacheRead:number|null, lastCallAtMs?:number|null, openWaits?:Array,
 *          parkId?:string, promptId?:string, transcriptPath?:string}} input
 * @param {{readLane?:Function, lastCompaction?:Function, submitPrompt?:Function, isIdle?:Function,
 *          ownerHoldOf?:Function, now?:Function, enabled?:boolean}} deps
 * @returns {Promise<'none'|'compact'>}
 */
async function onLeadParked(input = {}, deps = {}) {
  if (!enabledFor(deps)) return 'none';
  const sessionId = nonEmpty(input.sessionId) ? String(input.sessionId).trim() : '';
  if (!sessionId) return 'none';
  const cacheRead = Number(input.lastCacheRead);
  if (!Number.isFinite(cacheRead) || cacheRead <= 0) return 'none';
  const readLane = typeof deps.readLane === 'function' ? deps.readLane : null;
  if (!readLane) return 'none';
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const parkId = nonEmpty(input.parkId)
    ? String(input.parkId)
    : parkIdFor({ sessionId, promptId: input.promptId, transcriptPath: input.transcriptPath });
  // Exactly one action per park: a repeat signal for the same turn/ parkId is a no-op.
  if (_parks.has(parkId)) return 'none';

  const state = await readLaneSafely(readLane, sessionId);
  // Program LANES only: the EM's context carries no ticket, and a non-program session reads null.
  if (!isLaneProgramState(state)) return 'none';

  const memory = laneMemory(sessionId);
  const idle = await isIdleFor(deps, sessionId);
  if (!idle) return 'none'; // a busy lane is never interrupted; the next park after it lands still qualifies

  const atMs = Number(now()) || 0;
  // The marker: only a RECORDED compaction can move a lane past "wait".
  const compaction = await readCompactionSafely(deps.lastCompaction, sessionId);
  const recordedAtMs = compaction ? compaction.at : 0;
  const submittedAtMs = refreshPending(memory, atMs);
  const recordedSinceSubmit = submittedAtMs !== null && submittedAtMs !== undefined && recordedAtMs > submittedAtMs;

  // A submitted-but-unrecorded compaction WAITS (never a second /compact).
  if (submittedAtMs !== null && submittedAtMs !== undefined && !recordedSinceSubmit) return 'none';

  // The boundary landed: the lineage is accounted for. Still above COMPACT_INEFFECTIVE_TOKENS on a
  // reading NEWER than the boundary -> say so, ONCE per boundary, and do nothing else (never a
  // re-seat). At or below (or a reading not ordered after the boundary) -> the /compact did its job.
  if (recordedSinceSubmit) {
    memory.submittedAtMs = null;
    memory.atMs = atMs;
    remember(_lanes, sessionId, memory);
    const lastCallAtMs = Number(input.lastCallAtMs);
    const readingIsNewer = Number.isFinite(lastCallAtMs) && lastCallAtMs > compaction.at;
    if (cacheRead > COMPACT_INEFFECTIVE_TOKENS && readingIsNewer) {
      const boundaryKey = `${sessionId}:${compaction.at}`;
      if (!_ineffective.has(boundaryKey)) {
        remember(_ineffective, boundaryKey, true);
        console.warn(`[program-park] compact_ineffective lane=${sessionId} post_tokens=${compaction.postTokens} cache_read=${cacheRead}`);
      }
    } else if (cacheRead <= COMPACT_INEFFECTIVE_TOKENS) {
      console.warn(`[program-park] lane ${sessionId} compacted (post_tokens=${compaction.postTokens}); context back under ${COMPACT_INEFFECTIVE_TOKENS}`);
    }
    return 'none';
  }

  // No compaction recorded since our last submit: the one legitimate reason to ask for one.
  if (cacheRead > PARK_COMPACT_TOKENS) {
    if (typeof deps.submitPrompt !== 'function') throw new TypeError('program/park: deps.submitPrompt is required');
    const text = buildCompactFocus(state, input.openWaits);
    remember(_parks, parkId, { action: 'compact', atMs });
    memory.submittedAtMs = atMs || null;
    memory.atMs = atMs;
    remember(_lanes, sessionId, memory);
    try {
      await deps.submitPrompt({ sessionId, text, clientMessageId: compactClientMessageId(parkId) });
    } catch (error) {
      // A refused submit performed nothing: forget the park and the submit mark so a later park can
      // retry honestly rather than believing a compaction happened.
      forget(_parks, parkId);
      memory.submittedAtMs = null;
      throw error;
    }
    return 'compact';
  }

  return 'none';
}

/**
 * The production `readLane`: one session -> its lane program state, or null when the session is the EM
 * or no program member at all. Reads only, off the caller's core handle. The handle is resolved the
 * program way (`{ db }` or `{ dbModule }`), so the park point can hand over the dbModule it already has.
 * @param {{db?:object, dbModule?:object}} deps
 * @returns {(sessionId:string) => object|null}
 */
function createLaneReader(deps = {}) {
  const db = resolveProgramDb(deps);
  return function readLane(sessionId) {
    const id = nonEmpty(sessionId) ? String(sessionId).trim() : '';
    if (!id) return null;
    const member = db ? getMember(db, id) : null;
    if (!member || String(member.role || '') !== 'tl' || !nonEmpty(member.ticketId)) return null;
    const lane = getLane(db, member.ticketId);
    if (!lane) return null;
    const program = getProgram(db, member.programId);
    const reports = latestReports(db, lane.ticketId, REPORT_LOOKBACK);
    return {
      programId: member.programId,
      programLabel: program ? (program.label || programLabel(program)) : '',
      ticketId: lane.ticketId,
      lane: {
        ticketId: lane.ticketId,
        slug: lane.slug,
        title: lane.title,
        laneClass: lane.laneClass,
        scopeMd: lane.scopeMd,
        sourceMd: lane.sourceMd,
        ctmSessionId: lane.ctmSessionId,
        waitingOn: lane.waitingOn,
      },
      reports,
      stage: computeLaneStage(lane, reports, () => false, null),
      rulings: activeRulings(db, ['global', member.programId]),
      openWaits: dedupeWaits([lane.waitingOn, reports.length ? reports[0].waitingOn : null]),
    };
  };
}

module.exports = {
  onLeadParked,
  buildCompactFocus,
  createLaneReader,
  isLaneProgramState,
  parkCompactEnabled,
  parkIdFor,
  compactClientMessageId,
  PARK_COMPACT_TOKENS,
  COMPACT_INEFFECTIVE_TOKENS,
  FOCUS_MAX_CHARS,
  MAX_MEMORY_ENTRIES,
  PENDING_COMPACT_MAX_MS,
  noteCompaction,
  lastNotedCompaction,
  _resetForTests,
};
