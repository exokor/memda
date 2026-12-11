'use strict';

// `program_board`'s core.
//
// The EM's context is REBUILDABLE from here — the whole point (the Temporal "replay the store"
// idea without a workflow engine): one SQL read of the program's rows plus lib/program/stage.js's
// pure verdict per lane reproduces what the EM needs to know without any in-memory history.
//
// Shape (the compact fields included):
//   { program, lanes:[{ ticket_id, slug, title, lane_class, ctm_session_id, machine, harness,
//                       model_choice, stage, waiting_on, last_report:{state,summary,at}|null,
//                       question, stall_count,
//                       reports:[{state,summary,at}],                 // ≤ 5, newest first
//                       needs_em, needs_em_reason,                    // the latest tick's fact
//                       evidence, criteria, criteria_acked }],
//     watched:[{ ctm_session_id, title, status, last_activity_at, open_asks, last_reply }],   //
//     rulings:[{ id, scope, version, text_verbatim, said_at }],       // {id,version,hash} once seen
//     staffing, ledger:{last_tick_at, next_tick_at, needs_em_count, suppressed_count}|null,   //
//     alerts:[{ kind:'lane_duplicate', ticket_id, slug, bound_ctm_session_id, orphans:[{ctm_session_id,
//               liveness, last_report_at}], next }],
//     em_lane_work:{ delegations, landings, last_at }|null, messages_flagged_24h:{[title]:count}|null,
//     em_edits_today,
//     spend:{ window:'24h', as_of, program_usd, lanes:[{ticket_id, slug, usd_24h, calls_24h,
//             mean_ctx_k, peak_ctx_k}], daily_usd, stale } }                                   //
//
// The five compact keys (`reports[]`, `needs_em`, `needs_em_reason`, `ledger`, the ruling hashes) are
// present only with CTM_PROGRAM_BOARD_COMPACT on, and `{compact:true}` returns the same board with
// `lanes` carrying one line per quiet lane and the full row for every lane that needs the EM
// (lib/program/board-compact.js).
//
// `stage` is lib/program/stage.js's pure verdict, plus ONE extra key — `badge` — on a lane the board
// can say something about the MACHINE of: `'machine_unreachable'` when the catalog knows the lane's
// machine but it is not answering, or `'machine_unknown'` when the catalog knows of the machine
// not at all (the two are mutually exclusive — see `machineEvidenceFor`/`laneMachineUnknown`).
// The key is PRESENT ONLY in those cases, so every other lane's stage is byte-for-byte the shape it was.
//
// routed-lead-token-replay (stranded-credential leads): a lane whose LEAD lost its proxy credential at restore
// (session._leadRouteAdoptFailed, lib/session-create/lead-route-adopt-failure.js) reads `stage:
// {stage:'credential_lost', reason, at}` — never `working`/`idle` and never `live` — with the flag's
// bounded reason (e.g. `admin_rejected`) and when it was seen, so the EM's ONE fix is the same
// memda_program_lane_resume the relaunch runs. Both readers the board holds carry it (the liveness
// verdict and the status word); a caller that wires neither gets the pre-change stage exactly.
//
// A lane whose session the resume ladder quarantined reads `stage:
// {stage:'blocked', block_code, dialog}` and `liveness.state:'blocked'` — never `parked` — so the EM
// sees WHY its lane is not answering and calls memda_program_lane_resume. Both come from the reader the
// caller injects (`deps.laneLiveness`, parts/04-board-deps.js#boardLaneLiveness, which hands
// lane-liveness the block store); a caller that wires no reader gets the earlier verdicts.
//
// `staffing` comes from lib/program/staffing.js when the caller injects a settings reader (the hub
// route does; a bare SQL caller does not) and is null otherwise. `alerts` carries the
// `lane_duplicate` rows — one per lane that has an orphaned live TL session — and is `[]`
// whenever no lane has one, so a board with no duplicate is unchanged. `em_edits_today` is the
// surface this package deliberately leaves empty rather than faking a value.

const { computeLaneStage } = require('./stage');
// The ONE reach rule —
// a machine a live hub control link reaches is REACHABLE, whatever its row's `health` (the board's
// reachability badge for a lane on that machine). Lazy internally, so no module cycle.
const { isReachableMember } = require('../live-member-reach');
// Launch failure: the board names a lane whose LEAD never produced a turn — an exited session, an
// unconfirmed brief, or no report 20 min after delivery — as a launch failure, so `stage.js` reads
// `blocked`/`launch_failed` instead of `working` (the row also carries the reason, below).
const { laneLaunchFailure } = require('./lane-launch-failure');
// routed-lead-token-replay: the ONE status word a stranded lead reads as (lib/program/lane-silence.js#sessionStatusWord),
// so the board keys its `credential_lost` stage off the same spelling the status reader publishes.
const { CREDENTIAL_LOST } = require('./lane-silence');
// The ONE predicate for "this lane was LAUNCHED on another machine" — the board's
// `remote` block is built from the same `placement_json.remote` the remote lifecycle writes, so the
// row and the lifecycle can never disagree about which lanes are remote. Pure, require-free leaf.
const { isLaunchedRemote } = require('./lane-remote-lifecycle');
const { getProgram, listLanes, latestReports, activeRulings, getMember, getLane, listFollowups, safeJsonParse } = require('./store-read');
// The caller-CTM lane hub-ask
// registry — the process singleton this board reads one lane row from (null until boot wired it).
const { getLaneHubAsks } = require('./lane-hub-asks');
// The lane-trial
// readers the board's `trial` block and per-lane `trial_arm` are built from. They sit beside the other
// program readers (lib/program/store-read.js) — a read-only module, so the board still holds no write
// handle — and each guards a missing table, so a database this change never touched shows `trial: null`.
const { readLiveTrial, readEnrollment, countEnrollments } = require('../lane-trial/store');
// the derived evidence record on every lane row, its flag, and the ONE EM gate the read routes through.
// `pushTargetOfRow` is report.js's own parser for the report row's `push_json` — imported rather than
// re-implemented, so "is this lane's target a push target" has a single answer in this process.
const { laneEvidence, finalReviewLine } = require('./lane-evidence');
const { laneEvidenceEnabled } = require('./lane-evidence-flag');
// The lane's final-review rows
// (lib/lane-review/store.js's READ half — plain SELECTs on the caller's handle, tolerant of a missing
// table), so the board row can say "this lane is under the enforced final-review policy" from data CTM
// already wrote. The marker half is an INJECTED reader (`deps.readReviewPolicy`), because the marker is
// a per-worktree FILE and the board is synchronous.
const { listFinalReviews } = require('../lane-review/store');
// The
// lane row's `criteria[]` + `criteria_acked`. `mergeCriteria` is pure (lib/program/lane-criteria.js) and
// the two reads are plain SELECTs on the caller's handle (lib/storage/program-criteria-store.js), so the
// board stays synchronous and a database that predates the columns shows a lane with no criteria.
const { mergeCriteria } = require('./lane-criteria');
const { readLaneCriteria, readLaneCriteriaReports } = require('../storage/program-criteria-store');
const { doneCriteriaEnabled } = require('./lane-criteria-flag');
const { pushTargetOfRow } = require('./report');
const { ProgramError } = require('./staffing');
// The EM-drift counter the board header carries beside `alerts`.
// `emEditsTodayFor`
// is the honest EDIT meter for the same EM — the count the PostToolUse classifier bumps, read here.
const { emLaneWorkFor, emEditsTodayFor } = require('./em-lane-work');
// The advisory readability
// tally — the same in-memory, never-refusing signal `em_lane_work` is, for message WORDING.
const { flaggedMessagesFor } = require('./message-readability');
// NOTE: this file deliberately imports only the READ half of the program store
// (`listOpenQuestions`). It must NOT call `ensureProgramStore` — that runs schema DDL
// through `db.exec`, which takes the cooperative cross-process core write lock; on the
// serving thread that lock's timeout is 0, so any contention there would turn a plain
// board read into a bare 500. The schema this reader needs is ensured by the writer at
// boot (workers/db-owner-worker) and lazily on the write path (program-store#handle).
const { listOpenQuestions } = require('../storage/program-store');
const { programPoolEnabled } = require('./pool-flag');
// the machine-id canonical resolve and the `machine_unknown` verdict, so a re-minted box's own lanes
// read local and a genuinely unknown id is flagged instead of silently reading as a peer.
const { canonicalLaneMachineId, laneMachineUnknown } = require('./lane-machine');
const { tlDecisionsEnabled } = require('./tl-decisions-flag');
// The lane-approval chip reader (lib/program/lane-approvals.js).
const laneApprovals = require('./lane-approvals');
// The lane-denial chip reader
// (lib/program/lane-denials.js) — the open auto-mode denial the EM answers with memda_program_lane_denial.
const laneDenials = require('./lane-denials');
// The ONE lane-suggestion resolver — the board publishes it beside the live
// lane count so the EM reads "12 of 16 suggested" without asking, and never a second copy of the rule.
const { laneSuggestionOf, readLaneSuggestionSetting } = require('./lane-create');
// The orphan
// reader behind the board's `lane_duplicate` alert — the lanes CTM duplicated before the re-seat was
// retired, so the EM sees the repair work on the board instead of by accident.
const { laneOrphans } = require('./lane-orphans');
// The board's
// `spend` block — WHERE the money comes from lives in lib/program/program-spend.js (the read, the
// aggregation and the failure shape), because that module is the one the watchdog's daily check also
// reads. This file only arranges the awaited reading beside the lanes it belongs to.
const { spendBlockFor } = require('./program-spend');
// The lane brief's
// delivery-state vocabulary, so the board never grows a second copy of it.
const { LANE_BRIEF_STATES } = require('./lane-brief-ack');
// The compact projection, the one-line lane format, the ruling hash and this
// feature's flag — all PURE, so this file stays a reader and the ratio/hash rules stay testable without a
// database. The three reads that feed them (`reports[]`, the latest `program.ledger` fact, the
// reader's ruling watermark) are plain SELECTs below, beside the reads they belong to.
const { boardCompactEnabled, compactBoard, rulingHash } = require('./board-compact');
// The program's publication hold, published so the EM/owner see it on the board.
const { readPublicationHold } = require('./publication-hold');

const REPORTS_PER_LANE = 5;
// The board carries the lane's last few DECISIONS beside its open questions, so a
// TL that decided something contentious is visible to the EM without opening the lane's transcript.
const DECISIONS_PER_LANE = 3;

/** The health values that mean the machine is ANSWERING. `restarting` counts — a box that
 *  announced a planned restart is coming back on its own, so its catalog is still the truth
 *  (lib/remote-machine-catalog.js#remoteRows judges a machine the same way). */
const MACHINE_ANSWERS = new Set(['reachable', 'restarting']);

/** The reading for a lane this machine cannot see: no session, no machine, no freshness. */
const NO_EVIDENCE = Object.freeze({ known: false, reachable: false, updatedAtMs: null });

/** A catalog row's freshness stamp as epoch ms (rows carry ISO strings; a number is taken as-is). */
function stampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * An injected `lastActivityAt`
 * reading (epoch ms, or an ISO string, or nothing) as the ISO stamp the lane row publishes. `null`
 * stays `null` — a lane with no reading is not stamped with "now".
 * @returns {string|null}
 */
function isoOrNull(value) {
  const ms = stampMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * `idle_since` for one lane — the injected activity reader, never a guess. A reader
 * that throws (a session map mid-teardown, a platform reader that refuses) is "no reading", so the row
 * renders `null` exactly as it does for a caller that wired no reader at all.
 * @param {{lastActivityAt?:Function}} deps
 * @param {string|null} ctmSessionId
 * @returns {string|null}
 */
function readIdleSince(deps, ctmSessionId) {
  if (typeof deps.lastActivityAt !== 'function') return null;
  try {
    return isoOrNull(deps.lastActivityAt(ctmSessionId));
  } catch {
    /* expected: a reader that refuses is "no activity reading" — never a failed board */
    return null;
  }
}

/**
 * The ONE catalog handle the machine readers share — the pool module when the build
 * has it AND the pool feature is on, else `null` ("no catalog, no claim" — today's single-machine world,
 * byte-for-byte). Kept in one place so `machineEvidenceFor` and the `machine_unknown` verdict can never
 * disagree about which catalog they are reading.
 * @returns {object|null}
 */
function boardCatalog() {
  try {
    if (programPoolEnabled() !== true) return null;
  } catch {
    return null; // expected: no flag reader -> today's local-only reading
  }
  try {
    return require('../remote-machine-catalog');
  } catch {
    return null; // expected: a build without the catalog module -> today's local reading
  }
}

/**
 * What THIS machine can know about a
 * lane whose `machine_id ≠ ''` — a lane that lives on another machine, where `S.getSession` can never
 * answer for it. Two readings exist, one per question:
 *
 *   * is the machine ANSWERING — the machine registry row behind `catalog.findMachine` (`health`);
 *   * how FRESH is the lane — the box's own LIVE catalog row (lib/remote-machine-catalog.js
 *     #catalogFor(...).byId, maintained from the box's session list by #recordSessionList). A
 *     reachable box that does not list the session has NO reading (`updatedAtMs: null`), which is not
 *     the same fact as a stale one.
 *
 * The return value is shaped for the rule "unreachable = unknown, never gone". A machine
 * that is not answering yields `reachable:false` — the caller must NOT read that as "the lane ended",
 * and must not count it as staleness (the box will say so itself once it is back).
 *
 * `known:false` is the THIRD case and deliberately not a badge: this machine has no fleet knowledge of
 * that lane at all (a local lane, an unregistered machine id, a single-machine install,
 * `CTM_PROGRAM_POOL=0`). That is today's world, and every reader below stays exactly as it was.
 *
 * @param {string} machineId the lane's `program_lanes.machine_id` ('' = this machine)
 * @param {string} ctmSessionId the lane's session — how the catalog row is keyed
 * @returns {{known:boolean, reachable:boolean, updatedAtMs:number|null}}
 */
function machineEvidenceFor(machineId, ctmSessionId) {
  // Resolve through the proven alias graph FIRST, so a lane still carrying a pre-re-mint id
  // reads as this box rather than as a remote peer. A no-op while the process has recorded no alias.
  const machine = canonicalLaneMachineId(machineId);
  if (!machine) return NO_EVIDENCE; // a lane on THIS machine: no catalog, no badge, no change
  const catalog = boardCatalog();
  if (!catalog) return NO_EVIDENCE; // no pool flag / no catalog module -> today's local-only reading
  // The peer's own configured readers (server.js wires them); a pure unit harness has no machines, so
  // this answers null there and the caller stays on today's path.
  let row = null;
  try {
    row = typeof catalog.findMachine === 'function' ? catalog.findMachine(machine) : null;
  } catch {
    return NO_EVIDENCE; // expected: a catalog fault must degrade a reader, never fail it (REPORT: value)
  }
  if (!row) return NO_EVIDENCE; // a machine this process does not know: not a claim we can make
  // `MACHINE_ANSWERS` is the row's own health vocabulary; `isReachableMember` adds the
  // live-link case (a connected member counts as reachable whatever its row says), so a re-keyed box
  // whose row reads `unreachable` still draws the lane's reachability badge.
  if (!MACHINE_ANSWERS.has(String(row.health || '')) && !isReachableMember(row)) {
    return { known: true, reachable: false, updatedAtMs: null };
  }
  let entry = null;
  try {
    entry = typeof catalog.catalogFor === 'function' ? catalog.catalogFor(machine) : null;
  } catch {
    entry = null; // expected: same — a missing catalog entry is "no freshness reading", not a fault
  }
  const live = entry && entry.byId && typeof entry.byId.get === 'function' ? entry.byId.get(String(ctmSessionId || '')) : null;
  return { known: true, reachable: true, updatedAtMs: live ? stampMs(live.updatedAt) : null };
}

/**
 * The lane's durable REMOTE placement, as the board row publishes it, or null.
 *
 * `remote` is `placement_json.remote` — the block lib/program/lane-create-remote.js writes at create
 * and lib/program/lane-remote-lifecycle.js patches on every resume/end/liveness — reduced to the four
 * keys a reader needs: the `origin` gate, the `state`, the box's own display NAME (`machine_name`,
 * never an id) and `last_contact_at`. Present ONLY for a lane LAUNCHED on another machine
 * (`origin:'launched'`): an ADOPTED remote lane and every local lane keep today's row byte-for-byte.
 *
 * @param {object} lane a `listLanes` row (its `placement` is the parsed `placement_json`)
 * @returns {{origin:string, state:string, machine_name:string, last_contact_at:string|null}|null}
 */
function laneRemoteOf(lane) {
  const remote = isLaunchedRemote(lane) ? lane.placement.remote : null;
  if (!remote) return null;
  return {
    origin: 'launched',
    state: String(remote.state || ''),
    machine_name: String(remote.machine_name || ''),
    last_contact_at: remote.last_contact_at ? String(remote.last_contact_at) : null,
  };
}

/**
 * The machine a session's LANE lives on, read from the program store exactly as
 * lib/program/events-wiring.js#memberMachineOf reads it (member → its lane → `machine_id`). '' means
 * "this machine, or no lane here at all" — the two cases with nothing to say about a peer.
 *
 * @param {object} db an open core handle
 * @param {string} ctmSessionId
 * @returns {string}
 */
function laneMachineOf(db, ctmSessionId) {
  if (!db || typeof db.prepare !== 'function' || !ctmSessionId) return '';
  try {
    const member = getMember(db, String(ctmSessionId));
    if (!member || !member.ticketId) return '';
    const lane = getLane(db, member.ticketId);
    // The RESOLVED id — `getLane` already canonicalizes through store-read, and this second
    // resolve keeps the helper honest for a caller that hands it a raw id. '' = this machine.
    return lane && lane.machineId ? canonicalLaneMachineId(lane.machineId) : '';
  } catch {
    return ''; // expected: no program tables / no lane -> the session is treated as local (today's path)
  }
}

/**
 * The lane's decisions, newest first — the `decision_json` column lib/program/report.js
 * writes through programReportAppend. `SELECT decision_json` on a database whose program_reports
 * predates the column throws, which is the same answer as "no decisions yet" (the ensure-only column
 * arrives with the next program write, so this is only ever true of a database this change never touched).
 * @returns {Array<{choice:string, why:string, at:string|null}>}
 */
function readRecentDecisions(db, ticketId) {
  let rows = [];
  try {
    rows = db.prepare(`SELECT decision_json, at FROM program_reports
        WHERE ticket_id = ? AND decision_json IS NOT NULL AND decision_json <> ''
        ORDER BY at DESC, id DESC LIMIT ?`).all(String(ticketId), DECISIONS_PER_LANE);
  } catch {
    return []; // expected: no decision_json column yet (an untouched database) — nothing was decided
  }
  const out = [];
  for (const row of rows) {
    let parsed = null;
    try {
      parsed = JSON.parse(String(row.decision_json));
    } catch {
      continue; // expected: a hand-edited decision_json is not a decision, never a failed board
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.choice) continue;
    out.push({ choice: String(parsed.choice), why: parsed.why ? String(parsed.why) : '', at: row.at === null || row.at === undefined ? null : String(row.at) });
  }
  return out;
}

/**
 * The program's LATEST `program.ledger` fact, read once per board
 * call — the one place the EM's queue is written (lib/program/progress-ledger.js#ledgerFor produces it,
 * lib/program/watchdog-wiring.js#createProgressLedgerTick enqueues ONE row per program per tick).
 *
 * `byTicket` is keyed by ticket id so a lane row can carry `needs_em`/`needs_em_reason` without a
 * second read per lane, and `summary` is the program block (`{last_tick_at, next_tick_at,
 * needs_em_count, suppressed_count}`). No row yet (the loop is off, or no tick has run) ⇒ an EMPTY map
 * and a `null` summary: "nothing has been reported", never a fabricated zero. A missing table, a
 * hand-edited payload or an unparsable clock is the same answer — a board never fails over its tick.
 *
 * @param {object} db an open core handle
 * @param {string} programId
 * @returns {{byTicket:Map<string, {needs_em:boolean, reason:string|null}>, summary:object|null}}
 */
function readLatestLedger(db, programId) {
  const empty = { byTicket: new Map(), summary: null };
  if (!db || typeof db.prepare !== 'function' || !programId) return empty;
  let row = null;
  try {
    row = db.prepare(`SELECT payload_json, created_at_ms FROM program_events
        WHERE program_id = ? AND kind = 'program.ledger' ORDER BY id DESC LIMIT 1`).get(String(programId));
  } catch {
    return empty; // expected: a database older than program_events has no tick — nothing was reported
  }
  if (!row) return empty;
  let payload = null;
  try {
    payload = JSON.parse(String(row.payload_json || ''));
  } catch {
    payload = null; // expected: a hand-edited payload is not a ledger fact — the board shows no queue
  }
  if (!payload || typeof payload !== 'object') return empty;
  const byTicket = new Map();
  for (const fact of Array.isArray(payload.lanes) ? payload.lanes : []) {
    if (!fact || typeof fact !== 'object' || fact.ticket_id === undefined || fact.ticket_id === null) continue;
    byTicket.set(String(fact.ticket_id), {
      needs_em: fact.needs_em === true,
      reason: fact.reason === undefined || fact.reason === null ? null : String(fact.reason),
    });
  }
  const createdAtMs = Number(row.created_at_ms);
  const lastTickAt = payload.at ? String(payload.at) : (Number.isFinite(createdAtMs) && createdAtMs > 0 ? new Date(createdAtMs).toISOString() : null);
  const tickMs = Number(payload.tick_ms);
  const lastTickMs = lastTickAt === null ? null : Date.parse(lastTickAt);
  return {
    byTicket,
    summary: {
      last_tick_at: lastTickAt,
      // The NEXT tick the loop will run, from the row's own period (`tick_ms`) — the same
      // arithmetic lib/program/watchdog-wiring.js#startProgressLedgerLoop books the retry with.
      next_tick_at: Number.isFinite(lastTickMs) && Number.isFinite(tickMs) && tickMs > 0
        ? new Date(lastTickMs + tickMs).toISOString() : null,
      needs_em_count: Number(payload.needs_em_count) || 0,
      suppressed_count: Number(payload.suppressed_count) || 0,
    },
  };
}

/**
 * The program's active rulings as THIS reader may see them.
 *
 * The reader is at the current version (`program_members.rulings_seen_version`) ⇒ every
 * active ruling renders `{id, version, hash}` — the words reached that session through the delivery
 * path that moved the watermark (lib/program/rulings.js#rulingsDelta), so the board only has to
 * IDENTIFY what it already carries. A watermark BEHIND the current version (or no reader at all: the
 * hub page, an identity-less read) ⇒ the verbatim rows exactly as before, because that session has
 * not been given the words yet.
 *
 * "The current version" is the PROGRAM scope's max version over every ruling row — the same `toVersion`
 * lib/program/rulings.js#rulingsDelta computes, so the board and the delta can never disagree about
 * whether a session is behind. Global scope is not watermarked (one integer cannot order two scopes);
 * a global ruling reaches every program member in full through the `ruling.changed` event text, so a
 * caught-up reader may identity-render it too.
 *
 * @param {object} db an open core handle
 * @param {{id:string}} program the program row
 * @param {string} readerSessionId the CALLER's session (never a body field — the route resolves it)
 * @param {boolean} hashed whether this surface is on at all
 * @returns {Array<object>}
 */
function readRulingsFor(db, program, readerSessionId, hashed) {
  const rows = activeRulings(db, ['global', program.id]);
  const verbatim = () => rows.map((ruling) => ({
    id: ruling.id,
    scope: ruling.scope,
    version: ruling.version,
    text_verbatim: ruling.textVerbatim,
    said_at: ruling.saidAt,
  }));
  if (!hashed || !readerSessionId) return verbatim();
  let member = null;
  try {
    member = getMember(db, readerSessionId);
  } catch {
    return verbatim(); // expected: no program_members table yet — no watermark, so nothing is hashed
  }
  if (!member || String(member.programId) !== String(program.id)) return verbatim();
  let current = 0;
  try {
    const row = db.prepare('SELECT MAX(version) AS v FROM program_rulings WHERE scope = ?').get(String(program.id));
    const version = Number(row && row.v);
    current = Number.isFinite(version) && version > 0 ? version : 0;
  } catch {
    current = 0; // expected: no program_rulings table yet — there is no version to be current at
  }
  if (current === 0 || member.rulingsSeenVersion < current) return verbatim();
  return rows.map((ruling) => ({ id: ruling.id, version: ruling.version, hash: rulingHash(ruling.textVerbatim) }));
}

function readStaffingOrNull(deps) {
  const getSetting = deps && deps.getSetting;
  if (typeof getSetting !== 'function') return null;
  try {
    const { readStaffing } = require('./staffing');
    return readStaffing({ getSetting });
  } catch (error) {
    // REPORT: an unreadable settings row is an EMPTY staffing block, never a failed board — the
    // board's job is the lanes, and the staffing tab already degrades the same way.
    void error;
    return null;
  }
}

/**
 * One stored report row's push target, read RAW — `lib/program/store-read.js
 * #toReportRow` carries only the columns the stage needs, so the one report field the evidence record
 * reads that the mapper drops is read here, off the row itself, through report.js's own parser (one
 * rule for "is this a push target", never two). A missing table or a hand-edited row is "no target".
 * @returns {object|null}
 */
function rawPushTargetOf(db, reportId) {
  const id = Number(reportId);
  if (!db || typeof db.prepare !== 'function' || !Number.isFinite(id)) return null;
  try {
    return pushTargetOfRow(db.prepare('SELECT push_json FROM program_reports WHERE id = ?').get(id));
  } catch {
    /* expected: a database whose program_reports predates push_json answers "no push target" — the
       evidence record then reads the lane the way it would for a lane that declared none (REPORT: value) */
    return null;
  }
}

/**
 * The reader bag the evidence record is derived from — the caller's own readers
 * (`deps.evidenceReaders`: `readLandingJob`, `readBranchTip`, `readOnMain`, `readVerifier`, …) plus the
 * ONE this file can answer itself, the report's push target. Every reader stays optional: with none
 * wired the record is empty and a `ready` reads `unverified_ready:true` — the honest "nothing the record
 * holds is LANDED", never a throw on the EM's board.
 */
function evidenceReadersFor(db, deps) {
  const readers = deps && typeof deps.evidenceReaders === 'object' && deps.evidenceReaders !== null
    ? deps.evidenceReaders : {};
  if (typeof readers.readPushTarget === 'function') return readers;
  return { ...readers, readPushTarget: (report) => rawPushTargetOf(db, report && report.id) };
}

/** Is the final-review table on this handle? One cheap sqlite_master read, once per board build. */
function finalReviewTablePresent(db) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lane_final_reviews'").get());
  } catch {
    // expected: a handle that cannot read sqlite_master has no final-review table — the row then simply
    // carries no final-review line (REPORT: value)
    return false;
  }
}

/**
 * The final-review fields for ONE lane row, or null. The marker half is
 * the injected `deps.readReviewPolicy(lane)` reader (the marker is a per-worktree file; the board is
 * synchronous); the rows half is `lane_final_reviews` through lib/lane-review/store.js. A read failure
 * on either leaves the field ABSENT and is REPORTED — never a failed board and never another lane's row
 * changed.
 * @param {object} db an open core handle
 * @param {object} lane the mapped lane row
 * @param {object} deps `buildBoard`'s deps
 * @param {boolean} tablePresent `finalReviewTablePresent(db)` — hoisted so the read is attempted once
 * @returns {{review_policy:string, final_review:object|null}|null}
 */
function finalReviewForLane(db, lane, deps, tablePresent) {
  const reader = deps && typeof deps.readReviewPolicy === 'function' ? deps.readReviewPolicy : null;
  let markerPolicy = null;
  if (reader) {
    try {
      markerPolicy = reader(lane);
    } catch (error) {
      // REPORT: a refusing marker reader leaves the line absent; the row is otherwise unchanged
      console.warn(`[program/board] readReviewPolicy failed for ${lane && lane.ticketId}: ${(error && error.message) || error}`);
      markerPolicy = null;
    }
  }
  let reviews = [];
  if (tablePresent) {
    try {
      reviews = listFinalReviews(db, lane.ticketId);
    } catch (error) {
      // REPORT: an unreadable final-review table leaves the line absent rather than failing the board
      console.warn(`[program/board] lane_final_reviews read failed for ${lane && lane.ticketId}: ${(error && error.message) || error}`);
      reviews = [];
    }
  }
  return finalReviewLine(reviews, markerPolicy);
}

/**
 * The SAME board, read AS THE CALLER — the evidence record is the EM's, and a
 * non-EM caller is refused `not_em`. The gate is the repo's existing EM rule
 * (lib/program/watch.js#requireEmRow, which program_ops.js#requireEm's own doors apply), not a second
 * authorization rule written here: the only clause this function adds is the caller's program, because
 * a member row is what names it.
 *
 * Required LAZILY: lib/program/watch.js reaches the event renderer and the ask surface, and the board
 * is read on paths (the watchdog's wiring) that have no business pulling that graph at load time — the
 * same reason `machineEvidenceFor` requires the machine catalog inside its body.
 *
 * @param {object} db an open core handle
 * @param {string} programId
 * @param {string} callerSessionId the caller's session (never a body field — the route resolves it)
 * @param {object} [deps] exactly `buildBoard`'s deps
 * @returns {object|null} the board, or null when the program is unknown
 * @throws {ProgramError} `not_em` for a caller that is not this program's EM
 */
function buildBoardForEm(db, programId, callerSessionId, deps = {}) {
  if (!db) throw new TypeError('program/board: db is required');
  const { requireEmRow } = require('./watch');
  const member = requireEmRow(db, callerSessionId);
  if (String(member.programId) !== String(programId)) {
    throw new ProgramError('not_em', 'Only the program EM may read a program\'s evidence.', {
      ctm_session_id: callerSessionId, program_id: programId,
    });
  }
  // The EM-scoped read is the one read that KNOWS its reader, so it hands the
  // caller's session down — that is what lets the rulings render as `{id, version, hash}` once the
  // words have reached this session, and verbatim until then. A caller that is not the program's EM
  // never gets here (the `not_em` refusal above).
  return buildBoard(db, programId, { ...deps, readerSessionId: String(callerSessionId) });
}

/**
 * The `watched` block — the sessions the owner handed to this
 * program, which are NOT lanes. A watch is not membership, so these rows come from
 * `program_watches` alone and never from `program_members`.
 *
 * `status` is the STATUS LEDGER's verdict, not a stage: the same injected `sessionStatusFor(id)` the
 * lanes use (lib/program/stage.js), null when the caller has no ledger reader or the id is unknown.
 * `title`/`last_activity_at` come from the `ctm_sessions` row — the durable half the runtime may not
 * hold (an ended session is still worth showing on the list). `open_asks`/`last_reply` are this
 * program's EM → that session asks, so a watched session's unanswered question is visible on the
 * board without leaving it.
 */
function readWatched(db, programId, emSessionId, deps) {
  let rows = [];
  try {
    rows = db.prepare('SELECT * FROM program_watches WHERE program_id = ? AND removed_at IS NULL ORDER BY added_at ASC, rowid ASC')
      .all(String(programId));
  } catch {
    /* expected: a database older than this table has no watch rows (the board is still the lanes) */
    return [];
  }
  const statusFor = typeof deps.sessionStatusFor === 'function' ? deps.sessionStatusFor : () => null;
  const sessionRow = (id) => {
    try {
      return db.prepare('SELECT id, title, updated_at FROM ctm_sessions WHERE id = ?').get(String(id)) || null;
    } catch {
      return null; // expected: a database with no ctm_sessions table has no row to read
    }
  };
  const asksFor = (id) => {
    try {
      return {
        open: Number((db.prepare(`SELECT COUNT(*) AS n FROM session_asks
            WHERE from_ctm_session_id = ? AND to_ctm_session_id = ? AND state IN ('queued','delivered')`)
          .get(String(emSessionId || ''), String(id)) || {}).n || 0),
        last: db.prepare(`SELECT id, state, answer, settled_at_ms, created_at_ms FROM session_asks
            WHERE from_ctm_session_id = ? AND to_ctm_session_id = ? AND state NOT IN ('queued','delivered')
            ORDER BY COALESCE(settled_at_ms, created_at_ms) DESC, rowid DESC LIMIT 1`)
          .get(String(emSessionId || ''), String(id)) || null,
      };
    } catch {
      return { open: 0, last: null }; // expected: no session_asks table yet — a watch simply has no asks
    }
  };
  return rows.map((row) => {
    const id = String(row.ctm_session_id);
    // The machine a REMOTE watch is
    // bound to ('' = local). A row written before the column existed reads NULL -> '' -> today's path.
    const machine = row.machine_id === undefined || row.machine_id === null ? '' : String(row.machine_id);
    // A remote session is not in THIS database's `ctm_sessions`, so its local read is skipped: the
    // title/activity here would be a read of a different session that happens to share the id.
    const session = machine ? null : sessionRow(id);
    const asks = asksFor(id);
    const last = asks.last;
    const status = statusFor(id);
    const watch = {
      ctm_session_id: id,
      title: session ? String(session.title || '') : (machine ? '' : null),
      status: status === undefined || status === null ? null : String(status),
      last_activity_at: session && session.updated_at ? String(session.updated_at) : null,
      open_asks: asks.open,
      last_reply: last ? {
        ask_id: String(last.id),
        state: String(last.state),
        answer: last.answer === undefined || last.answer === null ? null : String(last.answer),
        at: last.settled_at_ms === undefined || last.settled_at_ms === null ? null : Number(last.settled_at_ms),
      } : null,
    };
    // The row names its machine, and `remote:true` says the local status/freshness readers
    // here cannot speak for it — the flag is PRESENT ONLY on such a row, so a local watch renders
    // exactly the object it always did.
    if (machine) {
      watch.remote = true;
      watch.machine = machine;
    }
    return watch;
  });
}

/**
 * The board's `alerts` rows — ONE `lane_duplicate` per un-ended local lane
 * that has an orphaned live session (lib/program/lane-orphans.js#laneOrphans: a session that reported
 * on the lane, is not the bound session, is still a ticketless TL of this program and is still
 * live / parked / deferred). The EM's fix is spelled in `next`, with this program's id and the lane's
 * ticket. No lane has an orphan -> `[]`, byte-identical to the board this replaced.
 *
 * Built from the RAW lane rows (store-read's camelCase `listLanes` output — the orphan rule reads
 * `programId`/`machineId`/`ended`, which the mapped board row does not carry), using the very `deps`
 * the board was called with, so the same `laneLiveness` reader classifies the lane and its orphans.
 *
 * A lane whose identity cannot be resolved (no ticket id, or no slug — the label the alert
 * prints) is skipped: a suggestion naming an unresolvable lane would read "lane: unknown" to the EM
 * and name a call nobody can make. `programLaneCreate` rejects such a row, so this only ever catches a
 * hand-edited/legacy row, and the same conservative rule the orphan reader applies is applied here.
 *
 * @param {object} db an open core handle
 * @param {{id:string}} program the program row `buildBoard` already read
 * @param {Array<object>} rawLanes `listLanes(db, program.id)` output
 * @param {object} deps `buildBoard`'s own deps (it passes `laneLiveness`/`sessionStatusFor` through)
 * @returns {Array<object>}
 */
function laneDuplicateAlerts(db, program, rawLanes, deps) {
  const alerts = [];
  for (const lane of rawLanes || []) {
    // No resolvable lane identity -> no label to print, so no suggestion.
    if (!String(lane.ticketId || '').trim() || !String(lane.slug || '').trim()) continue;
    const orphans = laneOrphans(db, lane, deps);
    if (!orphans.length) continue;
    alerts.push({
      kind: 'lane_duplicate',
      ticket_id: lane.ticketId,
      slug: lane.slug,
      bound_ctm_session_id: lane.ctmSessionId || null,
      orphans,
      next: `memda_program_adopt { program_id: "${program.id}", ticket_id: "${lane.ticketId}", ctm_session_id: <the session to keep>, reason }`,
    });
  }
  return alerts;
}

/**
 * The lane's tier in WORDS. The
 * stored token stays `economy` (every existing row and test), but the board — the surface the EM reads
 * — says what it MEANS: "delegate default" is the owner's stored default delegate model for that
 * harness, "TL default" is the TL staffing default. No vendor and no model id is named here.
 * @param {{tier?:string}|null} modelChoice the stored `model_choice_json`
 * @returns {string|null} null when the lane has no recorded choice (an adopted earlier lane)
 */
function modelTierLabel(modelChoice) {
  const choice = modelChoice && typeof modelChoice === 'object' ? modelChoice : null;
  if (!choice) return null;
  if (choice.tier === 'economy') return 'delegate default';
  if (choice.tier === 'default') return 'TL default';
  return null;
}

/**
 * WHY a lane is not on the delegate default, when the rule refused it — the
 * typed reason the lane carries (`refusals[0]`, e.g. `economy_route_native` for a native pick,
 * `model_unknown` for an adopted session nobody could read, or the eligibility reason a created lane
 * was refused for). `null` for a lane on the delegate default (nothing was refused) and for a lane
 * that recorded no choice at all — so a reader can tell "no refusal" from "no evidence".
 * @param {{tier?:string, refusals?:string[]}|null} modelChoice the stored `model_choice_json`
 * @returns {string|null}
 */
function modelRefusalOf(modelChoice) {
  const choice = modelChoice && typeof modelChoice === 'object' ? modelChoice : null;
  if (!choice || choice.tier === 'economy') return null;
  const refusals = Array.isArray(choice.refusals) ? choice.refusals.filter((item) => typeof item === 'string' && item.trim()) : [];
  return refusals.length ? refusals.join(',') : null;
}

/**
 * The failed-switch record a lane's choice carries, or `null`. A refused
 * park+relaunch (the production switch returns `{ok:false}` and never throws) is recorded on the
 * `model_choice` JSON as `{reason, at, attempts}` — so the board can show that the model the lane
 * RECORDS is not (yet) the model its process runs. `null` when the last switch took (or none was tried),
 * so a reader can tell "no failure" from "no evidence".
 * @param {{model_switch_failed?:object}|null} modelChoice the stored `model_choice_json`
 * @returns {{reason:string|null, at:string|null, attempts:number|null}|null}
 */
function modelSwitchFailedOf(modelChoice) {
  const choice = modelChoice && typeof modelChoice === 'object' ? modelChoice : null;
  const failed = choice && choice.model_switch_failed;
  if (!failed || typeof failed !== 'object') return null;
  const attempts = Number(failed.attempts);
  return {
    reason: failed.reason == null ? null : String(failed.reason),
    at: failed.at == null ? null : String(failed.at),
    attempts: Number.isFinite(attempts) ? attempts : null,
  };
}

/**
 * The ids of every rule the lane's choice CITED (`model_choice.rules[]`),
 * in order, deduped — or `null` when it cited none, so a reader can tell "no rule decided" from "no
 * evidence". A legacy / flag-off / adopted choice carries no `rules`, and answers `null`.
 * @param {{rules?:Array}|null} modelChoice the stored `model_choice_json`
 * @returns {string[]|null}
 */
function modelRulesOf(modelChoice) {
  const choice = modelChoice && typeof modelChoice === 'object' ? modelChoice : null;
  if (!choice) return null;
  const out = [];
  for (const rule of Array.isArray(choice.rules) ? choice.rules : []) {
    const id = rule && typeof rule.id === 'string' ? rule.id.trim() : '';
    if (id && !out.includes(id)) out.push(id);
  }
  return out.length ? out : null;
}

/**
 * True when the lane's choice was made while the rule store was
 * unreachable — the legacy class gate ran and the choice carries `rules_unavailable`. The board counts
 * these, so a silent outage becomes a number the owner reads rather than an invisible fallback.
 * @param {object|null} modelChoice the stored `model_choice_json`
 * @returns {boolean}
 */
function rulesUnavailableOf(modelChoice) {
  const choice = modelChoice && typeof modelChoice === 'object' ? modelChoice : null;
  return !!(choice && choice.rules_unavailable === true);
}

/** A JSON column that should hold a string array, as a string array — a bad value is `[]`, never a throw. */
function jsonStringArray(value) {
  let parsed;
  try {
    parsed = JSON.parse(String(value === undefined || value === null ? '[]' : value));
  } catch {
    return []; // expected: a hand-edited JSON column is not evidence — never a failed board
  }
  return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.trim()) : [];
}

/**
 * The needs OBSERVED for a lane that its EM never DECLARED
 * (`needs_observed ⊄ needs_declared`), read from the lane-outcome ledger row — or `null` when there is
 * no row yet (the lane has not ended) or the ledger table does not exist (an un-migrated install).
 * `null` means "unknown", never "none"; the two would otherwise be indistinguishable.
 * @param {object} db an open core handle
 * @param {string} ticketId
 * @returns {string[]|null}
 */
function needsUndeclaredOf(db, ticketId) {
  let row = null;
  try {
    row = db.prepare('SELECT needs_declared, needs_observed FROM program_lane_outcomes WHERE ticket_id = ?').get(String(ticketId));
  } catch {
    return null; // expected: no program_lane_outcomes table yet (an un-migrated install) — nothing observed
  }
  if (!row) return null;
  const declared = jsonStringArray(row.needs_declared);
  const undeclared = jsonStringArray(row.needs_observed).filter((need) => !declared.includes(need));
  return undeclared.length ? undeclared : null;
}

/**
 * The lane's `brief_state` / `brief_state_at`, read from the parsed `brief_json` column
 * (lib/program/store-read.js#toLaneRow — the acknowledgement watch writes it, lib/program/
 * lane-brief-ack.js). PURE and defensive in the same way modelTierLabel is: only the three known states
 * are published, so a hand-edited column can never put an unknown word on the board the EM acts on.
 * A lane with no reading at all answers `{state: null, at: null}` — "nobody watched this brief" is
 * stated, never rendered as `pending`.
 *
 * `launched_at` / `epoch` are the launch stamp (`lib/program/lane-launch.js`) and which launch they
 * belong to (`'create'` | `'resume'`). They pass through verbatim, because the launch-failure reader
 * (`lib/program/lane-launch-failure.js`) scopes its report test to the launch the brief names; the
 * board itself publishes only `state`/`at`.
 * @param {object|null} brief the parsed `program_lanes.brief_json`
 * @returns {{state:string|null, at:string|null, launched_at:string|null, epoch:string|null}}
 */
function readLaneBrief(brief) {
  const record = brief && typeof brief === 'object' && !Array.isArray(brief) ? brief : null;
  if (!record) return { state: null, at: null, launched_at: null, epoch: null };
  const state = LANE_BRIEF_STATES.includes(String(record.state || '')) ? String(record.state) : null;
  return {
    state,
    at: record.at === undefined || record.at === null ? null : String(record.at),
    launched_at: record.launched_at === undefined || record.launched_at === null ? null : String(record.launched_at),
    epoch: record.epoch === undefined || record.epoch === null ? null : String(record.epoch),
  };
}

/**
 * The newest hub ask one
 * lane is waiting on — the caller-CTM registry's own row (lib/program/lane-hub-asks.js), rendered as
 * the board's `{machine, tier, ref, expires_at}` — or null when the lane has no ask (or the process
 * never wired the registry, the earlier behaviour). Read-only; a fault answers null, never a throw.
 * @param {string} ticketId the lane's ticket id
 */
function laneHubAskFor(ticketId) {
  const registry = getLaneHubAsks();
  if (!registry) return null;
  let row = null;
  try {
    row = registry.findForLane({ ticketId });
  } catch {
    return null; // REPORT via null: an unreadable registry never fails a board read
  }
  if (!row) return null;
  return {
    machine: row.servingName,
    tier: row.tier,
    ref: row.shortRef,
    expires_at: new Date(row.expiresAt).toISOString(),
  };
}

/**
 * The program's LIVE lane trial in the EM's words — `{id, state, pause,
 * counts:{A,B}}`, or `null` when the program has no live trial (never tried, or the trial ENDED). The
 * `pause` half is the parsed `pause_json` the guardrail wrote (`{reason, reverted_job_ids, at}`) and is
 * `null` while the trial is still running, so the EM reads `state:'paused'` plus WHY from one field.
 * Every reader here guards a missing table, so a database this change never touched answers `null`.
 * @param {object} db an open core handle
 * @param {object} program the program row (`id` is the trial's program id)
 * @returns {object|null}
 */
function trialBlockFor(db, program) {
  const trial = readLiveTrial(db, program.id);
  if (!trial) return null;
  const counts = countEnrollments(db, trial.id);
  return {
    id: trial.id,
    state: trial.state,
    pause: safeJsonParse(trial.pauseJson),
    counts: { A: counts.A, B: counts.B },
  };
}

/**
 * @param {object} db an open core handle
 * @param {string} programId a program ID (`id` or the literal `mine` — resolved by the
 *   route; a name never resolves here)
 * @param {{getSetting?:Function, ownerMessageAfter?:Function, sessionStatusFor?:Function,
 *   laneLiveness?:Function, lastActivityAt?:Function, spend?:object|null, readerSessionId?:string,
 *   compact?:boolean}} [deps] `laneLiveness(ctmSessionId)`
 *   is the liveness reader; absent → every lane row carries `liveness: null` and the stage is computed
 *   exactly as before. `lastActivityAt(ctmSessionId)` is the watchdog's own activity reader
 *   (lib/program/watchdog-wiring.js#createLastActivityAt) and is what fills `idle_since`; absent →
 *   `idle_since` is null, so a caller that has not wired one still gets today's board. `spend` is the
 *   ALREADY-AWAITED reading (`lib/program/program-spend.js#readProgramSpendForProgram`, or the same
 *   shape from an injected reader) — this function stays synchronous, and an ABSENT or failed reading is
 *   the block's own `stale: true`, never a throw and never a fabricated number. `readerSessionId` is the
 *   CALLER's session: it is what decides whether this call may see the rulings as
 *   `{id, version, hash}`; absent → verbatim, today's rendering. `compact:true`
 *   returns one line per quiet lane and the full row for a lane whose latest ledger fact is `needs_em`.
 * @returns {object|null} null when the program is unknown
 */

/**
 * One open follow-up, projected to the EXACT field list — `id`, `kind`,
 * `text`, `needs_owner` (the row's 0/1 column, as the store holds it), `owner_question_id`,
 * `source_ticket_id`, `created_at` and `push_count`. A pure projection: the board reads a store row
 * (lib/program/store-read.js#listFollowups) and renames it, never re-derives a value.
 */
function followupBoardRow(row) {
  return {
    id: row.id,
    kind: row.kind,
    text: row.text,
    needs_owner: row.needsOwner ? 1 : 0,
    owner_question_id: row.ownerQuestionId,
    source_ticket_id: row.sourceTicketId,
    created_at: row.createdAt,
    push_count: row.pushCount,
  };
}

function buildBoard(db, programId, deps = {}) {
  if (!db) throw new TypeError('program/board: db is required');
  // NO schema ensure here (see the module note above): a read must never run DDL, so it
  // never needs the core write lock and can never contend into a bare 500. Every table
  // this board reads is created by the writer at boot / on the write path; where a table
  // may legitimately be absent the readers below already guard it (a bare presence probe
  // like `finalReviewTablePresent`, never a create).
  // `:id` is an ID — the name fallback and its lookup are gone.
  const program = programId ? getProgram(db, programId) : null;
  if (!program) return null;

  const ownerMessageAfter = typeof deps.ownerMessageAfter === 'function' ? deps.ownerMessageAfter : (() => false);

  const decisionsOn = tlDecisionsEnabled();
  // The evidence record is ON by default; with the flag OFF no lane row
  // grows the key at all, so every other lane row stays byte-for-byte what it was.
  const evidenceOn = laneEvidenceEnabled();
  const evidenceReaders = evidenceOn ? evidenceReadersFor(db, deps) : null;
  // Read the final-review table ONCE for the whole board — a database
  // without that table answers `false`, so no lane row grows a final-review field.
  const finalReviewOn = finalReviewTablePresent(db);
  // The definition of done is ON by default too, and the SAME switch
  // keeps its two keys off every lane row when it is off (a flag-off board is byte-for-byte the
  // board it replaced).
  const criteriaOn = doneCriteriaEnabled();
  // The compact surface — the lane's report history, the
  // latest `program.ledger` fact on the row, the program's ledger block, the ruling hashes and the
  // compact projection. With the flag OFF not one of them is read or written (the board this
  // replaced, byte for byte), so the whole feature is one switch.
  const compactOn = boardCompactEnabled();
  const ledger = compactOn ? readLatestLedger(db, program.id) : null;
  // `open_questions[].age_s` is a clock reading, so it follows the caller's clock when one is wired
  // (the same optional `deps.now` the watchdog takes) and the wall clock otherwise.
  const atMs = typeof deps.now === 'function' ? (Number(deps.now()) || Date.now()) : Date.now();
  // The catalog the machine readers use, read ONCE per board. `null` in a
  // build without the pool module or with `CTM_PROGRAM_POOL=0`, so no lane row grows a machine badge
  // there (today's world, byte-for-byte).
  const catalog = boardCatalog();

  // The RAW lane rows, kept beside the mapped rows — the orphan read needs the
  // lane's own camelCase fields (`machineId`, `ended`, `programId`), which the board row does not carry.
  const rawLanes = listLanes(db, program.id);
  // The program's live trial, read ONCE and shared by the program block below
  // and every lane's `trial_arm`, so the block and the rows can never disagree about which trial — or
  // which arm — is in play.
  const trial = trialBlockFor(db, program);
  const lanes = rawLanes.map((lane) => {
    const reports = latestReports(db, lane.ticketId, REPORTS_PER_LANE);
    const latest = reports[0] || null;
    // Which arm of the LIVE trial this lane is enrolled in — `'A'` or `'B'` — or
    // null for a lane with no live trial and for one the trial never enrolled (an unenrolled lane is
    // not part of the measurement). One enrollment read per lane, and only while a trial is live.
    const enrollment = trial ? readEnrollment(db, lane.ticketId) : null;
    const trialArm = enrollment && String(enrollment.trialId) === String(trial.id) ? enrollment.arm : null;
    const sessionStatus = typeof deps.sessionStatusFor === 'function' ? deps.sessionStatusFor(lane.ctmSessionId) : null;
    // "the board tells the truth" — the row carries the lane's liveness and the stage
    // reads `parked` for an asleep lane. No reader wired → null, and the stage is today's answer.
    const liveness = typeof deps.laneLiveness === 'function' ? deps.laneLiveness(lane.ctmSessionId) : null;
    // "The board lists open questions per lane so the EM sees duplicates".
    // One ledger read per lane serves BOTH the list below and the stage's blocking test above, so the
    // stage and the listed questions can never disagree.
    const openQuestions = decisionsOn ? listOpenQuestions(db, { ticketId: lane.ticketId }) : [];
    // The brief's delivery state, in words the EM can act on — `unconfirmed`
    // means CTM never saw the brief as a user turn in the TL session's transcript within 60 s.
    const brief = readLaneBrief(lane.brief);
    // This loop's own launch-failure reading — a PLACED lane whose lead filed no
    // report at all reads `blocked`/`launch_failed` (lib/program/lane-launch-failure.js) instead of
    // `working`, from facts already in hand. A null reading passes the lane UNCHANGED, so every other
    // lane's stage is byte-for-byte what it was.
    const launchFailure = laneLaunchFailure({ lane, reports, sessionStatus, brief, nowMs: atMs });
    const stage = computeLaneStage(
      launchFailure ? { ...lane, launchFailure } : lane, reports, ownerMessageAfter, sessionStatus, liveness,
      decisionsOn ? () => openQuestions.some((row) => row.blocking === true) : null,
    );
    // routed-lead-token-replay (stranded-credential leads): a lane whose LEAD kept a live process but lost its proxy
    // credential at restore (session._leadRouteAdoptFailed) is STRANDED, not working — every model
    // request 401s until a new process mints a fresh owner. The fact arrives on BOTH readers the board
    // already holds (`liveness.credential_lost`, lib/program/lane-liveness.js, and the status word
    // `credential_lost`, lib/program/lane-silence.js#sessionStatusWord); either one is enough, and the
    // row carries the flag's bounded reason/at so the EM reads WHY and calls memda_program_lane_resume.
    // No flag → the stage the table computed, byte for byte.
    const credentialLost = (liveness && liveness.credential_lost)
      || (sessionStatus === CREDENTIAL_LOST ? { reason: null, at: null } : null);
    // A lane on another machine carries the one badge this side can honestly raise —
    // its machine is not answering, so the stage is the last thing the box told us and nothing here
    // may upgrade it to "gone". A local lane (machine_id '') never even asks.
    const evidence = machineEvidenceFor(lane.machineId, lane.ctmSessionId);
    // A lane whose RESOLVED machine id the catalog does not know reads as
    // `machine_unknown` — the honest "we cannot place this lane" that the ledger echoes as
    // `lane_machine_unknown`. Mutually exclusive with the health badge (`evidence.known` says the catalog
    // HAS the machine), and false for a local lane and for a single-machine install.
    const machineUnknown = laneMachineUnknown(lane, { catalog });
    // This lane's remote placement, read ONCE — the row spreads it in below
    // only for a lane LAUNCHED on another machine (see `laneRemoteOf`).
    const remoteBlock = laneRemoteOf(lane);
    // "the board tells the SA what it needs". `idle_since` is the SAME activity stamp
    // the watchdog ages a lane by (`lastActivityAt`), so the 45 min the nudge waits for is readable on
    // the row the SA is looking at rather than inferred from `last_report.at`.
    const idleSince = readIdleSince(deps, lane.ctmSessionId);
    // The evidence record ON THE ROW — the same derivation a ready report gets
    // (lib/program/lane-evidence.js), over the same reports the stage above was computed from, so the
    // board can never disagree with the report about whether a lane's hand-in is checkable. Null-safe:
    // a lane on an unreachable machine, an unwired reader and a refusing one all leave the record
    // EMPTY (jobs:[], on_main:null) rather than dropping the field — the health badge path above is
    // untouched and still renders its stage.
    const evidenceRow = evidenceOn ? laneEvidence(lane, reports, evidenceReaders) : null;
    // The lane's stored criteria and the newest mapping its reports carry — one read pair
    // per lane, both fail-closed (a database without the columns answers "no criteria"), so the row
    // below can never throw on an install that has not run the ensure yet.
    const criteriaRead = criteriaOn ? {
      criteria: readLaneCriteria(db, lane.ticketId),
      reported: readLaneCriteriaReports(db, lane.ticketId),
    } : null;
    const criteriaReported = criteriaRead ? criteriaRead.reported : null;
    // The lane's latest progress-ledger fact — the EM's queue, as CTM
    // computed it (lib/program/progress-ledger.js) — and the lane's own report HISTORY: this file
    // already reads REPORTS_PER_LANE reports for the stage, and until now only the newest was exposed.
    const ledgerFact = compactOn ? ledger.byTicket.get(String(lane.ticketId)) || null : null;
    // The enforced final-review line — PRESENT only for a lane the
    // marker or its own review rows say is final-policy, so every other lane row is byte-for-byte.
    const finalReview = finalReviewForLane(db, lane, deps, finalReviewOn);
    return {
      ticket_id: lane.ticketId,
      slug: lane.slug,
      title: lane.title,
      lane_class: lane.laneClass,
      ctm_session_id: lane.ctmSessionId,
      machine: lane.machineId,
      // The machine chip's own truth — `{origin, state, machine_name,
      // last_contact_at}` — present ONLY for a lane LAUNCHED on another machine, so a local lane's row
      // (and an adopted remote lane's) is byte-for-byte the row this replaced.
      ...(remoteBlock ? { remote: remoteBlock } : {}),
      harness: lane.harness,
      model_choice: lane.modelChoice,
      // The tier in words beside the stored choice, so the board never shows a vendor.
      model_tier_label: modelTierLabel(lane.modelChoice),
      // And WHY, when the rule refused the delegate default for this lane — the
      // typed reason, never a bare string the EM has to interpret.
      model_refusal: modelRefusalOf(lane.modelChoice),
      // A recorded choice whose switch did NOT take — `{reason, at,
      // attempts}` — so the EM reads that the lane records a model its process is not (yet) running.
      // `null` for a lane whose last switch took (or that never tried), so it never reads as "none".
      model_switch_failed: modelSwitchFailedOf(lane.modelChoice),
      // The rule ids the choice CITED, and the observed needs the EM
      // never declared. Both `null` when there is nothing to show, so `null` never reads as "none".
      model_rules: modelRulesOf(lane.modelChoice),
      needs_undeclared: needsUndeclaredOf(db, lane.ticketId),
      stage: credentialLost
        ? { stage: 'credential_lost', reason: credentialLost.reason === undefined ? null : credentialLost.reason, at: credentialLost.at === undefined ? null : credentialLost.at }
        : (evidence.known && !evidence.reachable
          ? { ...stage, badge: 'machine_unreachable' }
          : (machineUnknown ? { ...stage, badge: 'machine_unknown' } : stage)),
      liveness,
      // The failure's own `{reason, detail, at}` — the WHY beside the blocked stage
      // above. Added ONLY when non-null, so every other lane row keeps today's keys byte-for-byte.
      ...(launchFailure ? { launch_failure: launchFailure } : {}),
      // An ENDED lane whose session is still up is visible as such — the row carries the
      // parsed `ended_json` ({at, by, outcome, reason?, keep_session?}) and null for a live lane.
      ended: lane.ended || null,
      idle_since: idleSince,
      // `pending` | `delivered` | `unconfirmed` | null, plus when it was recorded. The
      // EM's own "did my TL get the brief" reading, beside the stage it has always read.
      brief_state: brief.state,
      brief_state_at: brief.at,
      // The lane's pending approval tier — 'em' (waiting on the EM) or 'owner'
      // (waiting on you) — plus the id the EM's tool names and how long it has waited. Never present
      // when the flag is off or no approval is pending, so every other lane row is byte-for-byte.
      approval: decisionsOn ? laneApprovals.readLaneApproval(lane.ticketId) : null,
      // The lane's OPEN auto-mode denial — `{denial_id, kind, tier, age_s}`
      // — the call a permission check refused and only the EM can answer. Never present when the flag is
      // off or no denial is open, so every other lane row keeps today's keys byte-for-byte.
      denial: decisionsOn ? laneDenials.readOpenDenial(lane.ticketId) : null,
      // The lane's own hub ask, if it is waiting on the owner — `{machine, tier,
      // ref, expires_at}` from the caller-CTM registry, `null` on every lane it never heard from.
      hub_ask: laneHubAskFor(lane.ticketId),
      waiting_on: lane.waitingOn,
      last_report: latest ? { state: latest.state, summary: latest.summary, at: latest.at } : null,
      question: latest ? latest.question : null,
      stall_count: lane.stallCount,
      // The lane's trial arm, beside its stage — the EM reads "this lane is arm B"
      // from the same row it reads everything else, and `null` on every lane the live trial never took.
      trial_arm: trialArm,
      // The enforced final-review policy, server payload only. Added
      // ONLY when known, so a lane with no policy and no review rows keeps today's row byte-for-byte.
      ...(finalReview ? { review_policy: finalReview.review_policy } : {}),
      ...(finalReview && finalReview.final_review ? { final_review: finalReview.final_review } : {}),
      // The lane's OPEN questions — the EM's worklist, with how long each has been waiting — and
      // its last three decisions, so "what did this lane decide on its own" is one board read.
      open_questions: openQuestions.map((row) => ({
        id: row.id,
        question: row.question,
        default: row.defaultChoice,
        blocking: row.blocking === true,
        age_s: Math.max(0, Math.round((atMs - (Date.parse(String(row.askedAt || '')) || atMs)) / 1000)),
      })),
      recent_decisions: readRecentDecisions(db, lane.ticketId),
      // The last REPORTS_PER_LANE reports, NEWEST FIRST — the same rows
      // `latestReports` already read for the stage above, so the history and the stage can never come
      // from two different reads. State/summary/at only: the row's own two structured halves (the
      // push target, the criteria mapping) are already on the row as `evidence`/`criteria`.
      ...(compactOn ? {
        reports: reports.map((row) => ({ state: row.state, summary: row.summary, at: row.at })),
        // `needs_em`/`needs_em_reason` are the LATEST tick's verdict for this lane, `false`
        // and `null` for a lane no tick has flagged (or no tick has run yet) — never absent, so a
        // reader can branch on the boolean without a second call.
        needs_em: ledgerFact ? ledgerFact.needs_em === true : false,
        needs_em_reason: ledgerFact && ledgerFact.reason ? ledgerFact.reason : null,
      } : {}),
      // Present only with CTM_PROGRAM_LANE_EVIDENCE on, so a flag-off board is
      // byte-for-byte the board this replaced.
      ...(evidenceOn ? { evidence: evidenceRow } : {}),
      // The definition of done — the EM's `C1..Cn` lines in order, each carrying
      // what the lane's newest mapping said (`met:true|false|null`, `met:null` = never reported, which
      // is NOT `false`), plus whether the lane ever played the criteria back (`criteria_acked`, the
      // `criteria_ack` column of its first report). Both keys are present ONLY with
      // CTM_PROGRAM_DONE_CRITERIA on, so a flag-off board is byte-for-byte the old board.
      ...(criteriaOn ? {
        criteria: mergeCriteria(criteriaRead.criteria, criteriaReported.rows),
        criteria_acked: criteriaReported.ack,
      } : {}),
    };
  });

  // The program's OPEN follow-ups, read once so the `followups` rows and the
  // `followups_open` count cannot drift. store-read answers [] on a database that predates the v97
  // table, so this read never fails the board.
  const openFollowups = listFollowups(db, program.id, ['open']);

  const board = {
    // The program row plus what the lane number IS — `lane_suggestion: {value, source}` and the
    // live lane count, so the EM reads "12 of 16 suggested" off one board call. The count is the same
    // filter the create door applies (`!lane.ended`), read from the SAME list, so the two cannot drift.
    program: {
      ...program,
      lane_suggestion: laneSuggestionOf(program.charter, readLaneSuggestionSetting(deps.getSetting)),
      live_lanes: lanes.filter((lane) => !lane.ended).length,
      // The program's publication hold. `readPublicationHold` NEVER throws — a
      // missing column, a NULL value or unparsable JSON all read `{held:false,…}` — so a database that
      // predates the ensure-only ALTER shows "not held" rather than failing the board.
      publication_hold: readPublicationHold(db, program.id),
    },
    lanes,
    // The program's lane trial, at PROGRAM level — `{id, state, pause,
    // counts:{A,B}}`, or `null` when no trial is live. The EM reads `state:'paused'` and, from `pause`,
    // WHY (the reverted job ids) without opening a second surface. Computed once above from the same
    // read the lane rows use, so the block and the `trial_arm` on every row can never disagree.
    trial,
    // How many of THIS program's lanes were decided while the
    // rule store was unreachable — a silent outage becomes a number the owner reads, not a hidden
    // fallback. Counted from the SAME rows `lanes` just built, so the count and the rows cannot drift.
    rules_unavailable: lanes.filter((lane) => rulesUnavailableOf(lane.model_choice)).length,
    // The watch list, beside the lanes — sessions the owner handed over, which stay
    // out of `program_members` and keep their own rules.
    watched: readWatched(db, program.id, program.emCtmSessionId, deps),
    // Verbatim for a reader the words have not reached, `{id, version, hash}`
    // for one already at the current version — see readRulingsFor for the rule and its reason.
    rulings: readRulingsFor(db, program, deps.readerSessionId, compactOn),
    // The program's open
    // follow-ups — the durable "pending next" items an ended lane, an EM or a ready report's push files
    // left behind. One row per open follow-up, carrying exactly the field list, plus the count so a
    // reader need not measure the array. Both are program-level (like `rulings`/`alerts`), NOT gated by
    // CTM_PROGRAM_FOLLOWUPS: the record and its reads keep working with the flag off.
    followups: openFollowups.map(followupBoardRow),
    followups_open: openFollowups.length,
    staffing: readStaffingOrNull(deps),
    // `[]` unless a lane of this program has an orphaned live TL session.
    alerts: laneDuplicateAlerts(db, program, rawLanes, deps),
    // The EM-drift counter for
    // THIS program's EM — the same in-memory tally the delegate 201 and the landing submit bump when
    // an EM does lane-sized work in its own session, read here so the owner sees it on the board.
    // `{ delegations, landings, last_at }`, or null until that EM has done any. `em_edits_today` keeps
    // its own surface, untouched by this change.
    em_lane_work: emLaneWorkFor(program.emCtmSessionId),
    // The advisory readability tally for THIS program — `{ [sessionTitle]: count }`
    // over the last 24 h, or null when none of its sessions sent a flagged message. The ids are the
    // program's own member sessions (its EM plus every lane's session), so one program's wording never
    // appears on another's board. In-memory and bounded exactly like `em_lane_work` above: this
    // answers "is a session writing pidgin NOW", and nothing here can refuse or alter a message.
    messages_flagged_24h: flaggedMessagesFor([
      program.emCtmSessionId,
      ...lanes.map((lane) => lane.ctm_session_id),
    ]),
    // The honest edit meter — this program's EM's edit-class tool calls
    // for the UTC day, or null until it has made one. A TL or plain lead's edits never land here
    // (lib/program/em-lane-work.js#noteEmEditForToolCall consults the program role first).
    em_edits_today: emEditsTodayFor(program.emCtmSessionId),
    // The program's 24 h spend, VISIBLE and never acted on. Built from the reading the
    // route awaited (`deps.spend`) beside the SAME lanes the board just mapped, so a lane's row and its
    // dollar figure can never come from two different lists. No reading wired (or a failed one) → the
    // block reports `program_usd: null, lanes: [], stale: true` rather than a zero it cannot support.
    spend: spendBlockFor({ program, lanes, read: deps.spend || null, nowMs: atMs }),
    // The program block's progress-ledger stamps — WHEN the last tick ran, when the
    // next one is due, and how many of this program's lanes the EM's queue holds. Present only with
    // CTM_PROGRAM_BOARD_COMPACT on; `null` when no tick has run (the loop is off, or the program is
    // younger than one period) — "nothing has been reported", never a zero this read cannot support.
    ...(compactOn ? { ledger: ledger.summary } : {}),
  };

  // The compact projection — one line per quiet lane, the full row for every
  // lane whose latest ledger fact is `needs_em:true`. The rows themselves are already built above, so
  // a compact board and a full board can never disagree about a lane; only the ENCODING differs.
  if (compactOn && deps.compact === true) return compactBoard(board, ledger.byTicket);
  return board;
}

module.exports = {
  buildBoard,
  // The EM-scoped read of the same board.
  buildBoardForEm,
  machineEvidenceFor,
  laneMachineOf,
  // The ONE catalog handle, exported so the ledger's `lane_machine_unknown`
  // fact (lib/program/watchdog-wiring-deps.js) is judged against the SAME catalog the board badges
  // with — a second reader can never disagree about which registry it asked.
  boardCatalog,
  modelTierLabel,
  modelRefusalOf,
  modelSwitchFailedOf,
  REPORTS_PER_LANE,
  // The `program_lanes.brief_json` reader, exported so the lane-launch-failure reader's callers (the
  // tick's launch-failure step, lib/program/watchdog-wiring-deps.js) normalize a brief exactly as the
  // board does — including the `launched_at` launch stamp — instead of re-spelling the rule.
  readLaneBrief,
};
