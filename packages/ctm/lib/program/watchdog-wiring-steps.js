'use strict';

const localMachineName = () => { try { return String(require('./local-machine-identity').localMachineIdentity().name || ''); } catch { return ''; } };

// The progress ledger's durable
// PUSH-HISTORY readers, moved out of lib/program/watchdog-wiring.js verbatim (that file main keeps at
// its file-size cap, so its own additions live in sibling modules). Nothing here decides anything: the
// window, the query and the empty-on-failure rule are the tick's contract, and this module is only the
// read of it. `readLatestLedgerPayload` is the ctx-after-compact companion — the row the
// next quiet tick compares itself against.

// `ledgerFactKeys` is `readLedgerPushes`'s own mapping (below) — the durable history's keys.
const { ledgerFactKeys, machineRestartedPayload, BOOT_LANE_STATES } = require('./progress-ledger');
const { progressLedgerIntervalMs } = require('./progress-ledger-flag');
const { isAdoptedLane } = require('./lane-close');
// `machineRestartedRowFor` needs the local rule and the ONE
// unlanded reader; `unlandedFactsFor` needs the same stage function the ledger's own per-lane fact uses.
const { isLocalLane } = require('./watchdog-lane-resume');
const { unlandedWorkFactFor } = require('./lane-landing-sweep');
const { computeLaneStage } = require('./stage');

/**
 * How far back a tick reads its own
 * program's PUSHED ledger rows — the ladder's outermost step, and the bound (≤96 rows/program/day).
 */
const LEDGER_PUSH_WINDOW_MS = 86_400_000;

/** The program's PREVIOUS `program.ledger` payload (latest by id; board.js#readLatestLedger's query),
 *  or null — ctx-after-compact, the row `quietRepeat` compares this tick against. */
function readLatestLedgerPayload(db, programId) {
  try {
    const row = db.prepare("SELECT payload_json FROM program_events WHERE program_id = ? AND kind = 'program.ledger' ORDER BY id DESC LIMIT 1").get(String(programId));
    return row ? JSON.parse(String(row.payload_json || '')) : null;
  } catch { return null; /* expected: no program_events row/table yet — a first quiet tick renders */ }
}

/**
 * This program's OWN earlier PUSHED ledger rows — the durable history the
 * ladder is computed from. A READ FAILURE REPORTS AND READS AS EMPTY HISTORY: the tick then
 * pushes every needs-EM key — the failure mode is the wake the EM already had, never silence.
 * @param {object} db the read handle · @param {string} programId · @param {number} sinceMs oldest row
 * @returns {Array<{atMs:number, keys:string[]}>} oldest first, `[]` when nothing was pushed / unreadable
 */
function readLedgerPushes(db, programId, sinceMs) {
  try {
    const rows = db.prepare(
      "SELECT created_at_ms, payload_json FROM program_events "
      + "WHERE program_id = ? AND kind = 'program.ledger' AND created_at_ms >= ? "
      + "AND json_extract(payload_json, '$.reason') = 'needs_em' ORDER BY id",
    ).all(String(programId), Number(sinceMs));
    return rows.map((row) => {
      const payload = JSON.parse(row.payload_json);
      return { atMs: Number(row.created_at_ms), keys: ledgerFactKeys(payload && payload.lanes) };
    });
  } catch (error) {
    // REPORT: an unreadable history is an EMPTY history — the tick pushes (never silences a lane)
    console.error('[program-ledger] push history unreadable; treating it as empty (a push):', (error && error.message) || error);
    return [];
  }
}

/** `<hh:mm> UTC` for an epoch-ms instant — its own spelling of the message's send time. PURE.
 *  Moved here from lib/program/watchdog.js (which is at its 1 500-line cap) verbatim; that file
 *  re-exports it, so every existing caller/tests keeps requiring it from the same place. */
function hhmmUtc(ms) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm} UTC`;
}

/**
 * is this `lane.message` payload an EM INSTRUCTION, i.e. a message the lane is expected
 * to act on — as opposed to one of the FYI/notice lines the same kind carries? Moved here from
 * lib/program/watchdog.js verbatim (that file is at its 1 500-line cap); it re-exports this name, so
 * every caller/test is unchanged.
 *
 * THE DISCRIMINATOR IS THE PAYLOAD'S `from` FIELD. There is no dedicated `notice`/`info` marker in the
 * payload: `lib/program/program-ops.js#laneMessagePayload` writes `{ text, from }` (the EM's session id)
 * for a real EM → lane instruction, and an FYI line writes `{ text }` alone — no `from` — which is
 * exactly the FYI shape. PURE.
 */
function isEmInstruction(payload, program) {
  const from = payload && typeof payload.from === 'string' ? payload.from.trim() : '';
  const em = program && program.emCtmSessionId ? String(program.emCtmSessionId) : '';
  return !!from && !!em && from === em;
}

/** The ledger's own interval, unref'd so it never holds the process open, one pass at
 * a time (a store slower than the beat is skipped, never stacked), stopped by the returned function.
 * The period is read ONCE, at start, through lib/program/progress-ledger-flag.js#progressLedgerIntervalMs
 * — the clamp is that reader's, never re-spelled here.
 *
 * Moved here verbatim from lib/program/watchdog-wiring.js (which is at its 1 500-line file cap);
 * that file re-exports it, so every existing caller/tests keeps requiring it from the same place.
 * @param {{tickOnce:Function}} tick
 * @param {(error:Error) => void} onError the last-resort report (each program already reports its own)
 * @returns {Function} stop
 */
function startProgressLedgerLoop(tick, onError) {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    tick.tickOnce()
      .catch((error) => { if (typeof onError === 'function') onError(error); })
      .finally(() => { running = false; });
  }, progressLedgerIntervalMs());
  if (timer && typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}

// The ONE-SHOT boot ledger pass runs `delayMs` after the
// boot's restore head settles, independent of CTM_PROGRAM_LEDGER_MS. The promise is that "next tick"
// after a restart is never the 15-minute cadence — so this is its own timer, and it fires once.
const BOOT_LEDGER_PASS_DELAY_MS = 60_000;
/** How often the pass checks whether the boot's restore has settled (the settle ceiling is 120 s). */
const BOOT_LEDGER_POLL_MS = 5_000;
/** How long after a lane ends its unlanded work still reaches the EM — "ended in the
 *  last 7 days" — so work a lane left behind is not silently buried by the lane's own end. */
const UNLANDED_ENDED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Run `runOnce` exactly once, `delayMs` after `bootRestoreSettled()` first reads true (or
 * `delayMs` from the start when no settle reader is wired — a bootless caller). PURE timing: the clock
 * and the timers are injectable, so a unit test drives the whole window without sleeping.
 * @param {{runOnce:Function, bootRestoreSettled?:Function, delayMs?:number, pollMs?:number,
 *   now?:Function, setTimer?:Function, clearTimer?:Function, log?:Function}} deps
 * @returns {{stop:Function}}
 */
function startBootLedgerPass(deps = {}) {
  const runOnce = typeof deps.runOnce === 'function' ? deps.runOnce : null;
  if (!runOnce) return { stop() {} };
  const settled = typeof deps.bootRestoreSettled === 'function' ? deps.bootRestoreSettled : () => true;
  const delayMs = Number.isFinite(Number(deps.delayMs)) ? Number(deps.delayMs) : BOOT_LEDGER_PASS_DELAY_MS;
  const pollMs = Number.isFinite(Number(deps.pollMs)) ? Number(deps.pollMs) : BOOT_LEDGER_POLL_MS;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setTimer = typeof deps.setTimer === 'function' ? deps.setTimer : setTimeout;
  const clearTimer = typeof deps.clearTimer === 'function' ? deps.clearTimer : clearTimeout;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  let handle = null;
  let stopped = false;
  let ran = false;
  let settledSince = null;

  function step() {
    if (stopped || ran) return;
    if (!settled()) { handle = setTimer(step, pollMs); return; }
    if (settledSince === null) settledSince = now();
    const waited = now() - settledSince;
    if (waited >= delayMs) {
      ran = true;
      Promise.resolve().then(runOnce).catch((error) => log(`[program-ledger] boot pass failed: ${(error && error.message) || error}`));
      return;
    }
    handle = setTimer(step, Math.max(1, delayMs - waited));
  }

  handle = setTimer(step, pollMs);
  return {
    stop() {
      stopped = true;
      if (handle && typeof clearTimer === 'function') clearTimer(handle);
    },
  };
}

/**
 * The per-lane state word on the one-shot `machine_restarted` row —
 * `gone` (CTM's resume was capped for this lane, lib/program/watchdog-lane-resume.js#cappedLanes),
 * `adopted` (the lane's session survived the restart itself) or `resumed` (CTM woke it). PURE.
 * @param {object} lane
 * @param {{capped?:Iterable<string>}} [f] the lanes currently past the resume cap
 * @returns {'resumed'|'adopted'|'gone'}
 */
function bootLaneState(lane, { capped } = {}) {
  const ticketId = lane && lane.ticketId !== undefined && lane.ticketId !== null ? String(lane.ticketId) : '';
  const cappedSet = capped instanceof Set ? capped : new Set(Array.isArray(capped) ? capped.map(String) : []);
  if (ticketId && cappedSet.has(ticketId)) return 'gone';
  if (isAdoptedLane(lane)) return 'adopted';
  return 'resumed';
}

// ── The two per-program reads the ledger tick needs but
// that would grow lib/program/watchdog-wiring.js past its 1,500-line cap. Both are PURE over injected
// surfaces; each is called once per program per tick. ─────────────────────────────────────────────────

/**
 * The per-lane `unlanded_work` facts for `lanes` — the ONE git read
 * (lib/program/lane-unlanded.js#laneUnlandedWork, via lib/program/lane-landing-sweep.js
 * #unlandedWorkFactFor), never a second one. A lane whose session is not live, or whose stage is
 * `ready`/`ended`, and whose branch tip is ahead of its target with no carrying job, gets a fact.
 * A `checked:false` reading (no worktree/branch/target, or an unreadable git) is "cannot check" and
 * yields NO fact — the same rule the gate keeps.
 *
 * `latestReports(ticketId, n)` is the caller's own report reader (the stage is computed from it exactly
 * as the ledger's own per-lane fact does); `deps` is `laneUnlandedWork` test seam (`{git, landingView}`).
 *
 * THE FACT'S `since` IS ALWAYS NULL, deliberately. The push ladder keys a fact by
 * `ticket_id|reason|since` (lib/program/progress-ledger.js#ledgerFactKeys), so a stamp recomputed from
 * the tick's clock would make an UNCHANGED unlanded branch a new key on every tick — one push every
 * 15 minutes for the same standing condition, which is exactly the noise the ladder exists to stop.
 * The fact names no episode start for this reason, so the honest identity is "no stamp": the EM is told
 * once and reminded on the owner-question ladder, and the fact clears the moment the tip lands.
 * @returns {Promise<Array<{lane:object, stage:object, reports:Array, fact:object}>>}
 */
async function unlandedFactsFor(lanes, { laneLiveness, latestReports, deps } = {}) {
  const out = [];
  for (const lane of Array.isArray(lanes) ? lanes : []) {
    if (!lane) continue;
    let reports = [];
    try {
      reports = typeof latestReports === 'function' ? (latestReports(lane.ticketId, 5) || []) : [];
    } catch { reports = []; /* expected: no report table yet — no stage evidence, the git read still stands */ }
    const liveness = typeof laneLiveness === 'function' ? laneLiveness(lane.ctmSessionId) : null;
    const livenessState = liveness && liveness.state ? String(liveness.state) : 'live';
    const stage = computeLaneStage(lane, reports, () => false, null, liveness, null);
    let fact = null;
    try {
      fact = await unlandedWorkFactFor(lane, { livenessState, stage, deps });
    } catch { fact = null; /* expected: an unreadable git is "cannot check" — never a row*/ }
    if (fact) out.push({ lane, stage, reports, fact: { ...fact, since: null } });
  }
  return out;
}

/**
 * Epoch ms of a lane's end (`ended_json.at`, ISO/number), or null when the lane is
 * open or the stamp is unreadable. The 7-day window the ledger's ended-lane rule measures against.
 */
function laneEndedMs(lane) {
  const at = lane && lane.ended && typeof lane.ended === 'object' ? lane.ended.at : null;
  if (at === null || at === undefined || at === '') return null;
  const ms = typeof at === 'number' ? at : Date.parse(String(at));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The ONE-SHOT `machine_restarted` row for ONE program, or null. Its own
 * gate: only a program with a NON-ENDED lane ON THIS BOX gets a row, and only an
 * active EM to address. The row carries the boot's `startedBecause` and each lane's
 * `resumed|adopted|gone`.
 * @returns {Promise<number|null>} the enqueued event id, or null when the program gets no row
 */
async function machineRestartedRowFor(program, { listLanes, machineId, bootCause, cappedLanes, router, at } = {}) {
  const target = program && program.em_ctm_session_id ? String(program.em_ctm_session_id) : '';
  const programId = String((program && program.id) || '');
  if (!programId || !target || !router || typeof router.enqueue !== 'function') return null;
  const machine = typeof machineId === 'function' ? machineId() : (machineId || '');
  const lanes = (typeof listLanes === 'function' ? listLanes(programId) : []).filter((lane) => lane && !lane.ended && isLocalLane(lane, machine));
  if (!lanes.length) return null; // not one lane of this program is on this box — no row
  const capped = new Set((typeof cappedLanes === 'function' ? cappedLanes() : []).map(String));
  const payload = machineRestartedPayload({
    startedBecause: typeof bootCause === 'function' ? bootCause() : null,
    at,
    machine: localMachineName(), // the line names the box
    lanes: lanes.map((lane) => ({ ticket_id: lane.ticketId, slug: lane.slug, state: bootLaneState(lane, { capped }) })),
  });
  payload.tick_ms = progressLedgerIntervalMs();
  return router.enqueue({ programId, target, kind: 'program.ledger', payload });
}

module.exports = {
  LEDGER_PUSH_WINDOW_MS, readLatestLedgerPayload, readLedgerPushes, hhmmUtc, isEmInstruction,
  startProgressLedgerLoop, startBootLedgerPass, bootLaneState, BOOT_LEDGER_PASS_DELAY_MS,
  machineRestartedPayload, BOOT_LANE_STATES,
  unlandedFactsFor, laneEndedMs, machineRestartedRowFor, UNLANDED_ENDED_WINDOW_MS,
};
