'use strict';

// The CALLER-side "lane hub ask" registry.
//
// THE PROBLEM. A program lane's `hub_exec` to another machine comes back
// `hub_grant_required` from that machine's gate, and the owner-ask frame for it is written on the
// SERVING machine — so the program's EM, which runs on the LANE's own machine, sees nothing and
// cannot show the owner the ask. This module turns the refusal the caller ALREADY receives
// (`servingMachine` / `servingName` / `pendingId` / `shortRef` / `askTitle` / `askExpiresAt` / `tier`)
// into ONE in-memory row so the EM's surface (the pending-grants route, the board lane row, the
// card) can render it.
//
// WHAT IT IS NOT. Nothing here decides, mints, forwards or stores a grant: the row is a READ-ONLY
// report of a refusal this CTM was handed, keyed exactly as the gate keys the grant it is waiting on
// (`(laneSessionId, servingMachine, tier)`), and it is dropped the moment the same lane
// reaches the same machine for a covered tier (`decide()` and the holder-side checks are
// untouched). In-memory only: a restart loses only rows the next call re-creates.
//
// LEAF BY CONSTRUCTION: no `lib/api/*` require — production gets `resolveLane` injected at boot
// (this module also ships the ready production resolver, `resolveLaneForSession`, so the wiring line
// stays one line); `lib/program/store-read.js` is a plain read-only handle module.
//
// The flag goes through lib/env-flags.js (`boolFlag`, the canonical truthiness parser) — a raw
// `process.env.CTM_*` read would be refused by tools/flag-lint.js. Default ON in source, `'0'` (or
// false/no/off) OFF; read at CALL time, never memoized at module load, so a test flips it per-process.

const { boolFlag } = require('../env-flags');
const { getMember, getLane } = require('./store-read');
const { resolveProgramDb } = require('./membership');

/** `expiresAt = error.askExpiresAt`, else an ask's own idle TTL — 30 min (ASK_IDLE_TTL_MS). */
const LANE_HUB_ASK_TTL_MS = 30 * 60 * 1000;

// Which row tier an `ok:true` op on the same lane+machine clears. `exec` covers everything a
// read does (one Allow covers the session on every route), `read` covers a read, `browser` covers a
// browser. An op outside this map (every tier-`none` op — program ops, session reads — which can never
// be gated at all) clears nothing.
const OK_CLEARS = Object.freeze({
  exec: Object.freeze(['exec', 'read']),
  read: Object.freeze(['read']),
  browser: Object.freeze(['browser']),
});

// The op→tier the caller's own `op` implies. It mirrors lib/hub-bridge-ops.js's registered tiers
// for the gated ops; a relaxation there (a new gated op) that this map does not name simply clears
// nothing, which is the safe direction (the row stays until its TTL or the next refusal replaces it).
const TIER_BY_OP = Object.freeze({
  exec: 'exec',
  'fs.put': 'exec',
  'fs.read': 'read',
  'fs.list': 'read',
  'session.read': 'read',
  'machine.state': 'read',
  'machine.diagnostics': 'read',
  'mcp.list': 'read',
  'presence.read': 'read',
  'mcp.call': 'browser',
  'chrome.grant.derive': 'browser',
});

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * The caller-side lane hub-ask registry. Pure/in-memory: `now` and `resolveLane` are injected, so a
 * unit test drives it with no server, no port and no clock.
 *
 * @param {object} [deps]
 * @param {() => number} [deps.now] the registry clock (defaults to Date.now)
 * @param {(callerSessionId: string) => ({programId:string, ticketId:string|null, laneSlug:string|null,
 *   laneTitle:string|null}|null)} [deps.resolveLane] Is this caller a program TL? null → record
 *   nothing (a non-member is never a lane ask).
 * @param {() => void} [deps.onChange] called after any add/clear (never on a silent prune)
 * @returns {{noteCallResult: (a: object) => boolean, listForProgram: (programId: string) => object[],
 *   findForLane: (a: object) => object|null, clear: (askId: string) => boolean, size: () => number}}
 */
function createLaneHubAsks({ now = () => Date.now(), resolveLane, onChange } = {}) {
  const clock = typeof now === 'function' ? now : () => Date.now();
  const resolve = typeof resolveLane === 'function' ? resolveLane : () => null;
  const notify = typeof onChange === 'function' ? onChange : null;
  // Key (laneSessionId, servingMachine, tier) -> row, insertion-ordered (a replaced row keeps its slot).
  const rows = new Map();

  function keyOf(laneSessionId, servingMachine, tier) {
    return `${laneSessionId}\u0000${servingMachine}\u0000${tier}`;
  }

  /** Drop every expired row. Called before every read; a `<=` test drops an unreadable expiry too. */
  function prune() {
    const at = Number(clock());
    for (const [key, row] of rows) if (!(row.expiresAt > at)) rows.delete(key);
  }

  /** Does this row name the machine a later call named (id OR display name, either way)? */
  function machineMatches(row, machine) {
    return row.servingMachine === machine || row.servingName === machine;
  }

  function recordLaneAsk({ laneSessionId, machine, error }) {
    const lane = resolve(laneSessionId);
    if (!lane || !lane.programId) return false; // A non-member records nothing
    const pendingId = text(error.pendingId);
    if (!pendingId) return false; // An anonymous refusal carries no ask
    const at = Number(clock());
    const rawExpiry = Number(error.askExpiresAt);
    const expiresAt = Number.isFinite(rawExpiry) && rawExpiry > 0 ? rawExpiry : at + LANE_HUB_ASK_TTL_MS;
    const servingMachine = text(error.servingMachine) || text(machine);
    const tier = text(error.tier);
    const row = {
      askId: `access:${pendingId}`,
      pendingId,
      programId: text(lane.programId),
      ticketId: lane.ticketId === null || lane.ticketId === undefined ? null : String(lane.ticketId),
      laneSessionId,
      laneSlug: lane.laneSlug === null || lane.laneSlug === undefined ? null : String(lane.laneSlug),
      laneTitle: lane.laneTitle === null || lane.laneTitle === undefined ? null : String(lane.laneTitle),
      servingMachine,
      servingName: text(error.servingName),
      tier,
      shortRef: text(error.shortRef),
      askTitle: text(error.askTitle),
      at,
      expiresAt,
    };
    rows.set(keyOf(laneSessionId, servingMachine, tier), row); // a repeat refusal REPLACES (same key)
    if (notify) notify();
    return true;
  }

  /** The same lane reached the same machine for a covered tier — drop the rows it satisfies. */
  function clearCovered({ laneSessionId, machine, op }) {
    const tier = TIER_BY_OP[text(op)] || '';
    if (!tier) return false;
    const covered = OK_CLEARS[tier];
    const named = text(machine);
    let cleared = false;
    for (const [key, row] of rows) {
      if (row.laneSessionId !== laneSessionId) continue;
      if (named && !machineMatches(row, named)) continue;
      if (covered.indexOf(row.tier) < 0) continue;
      rows.delete(key);
      cleared = true;
    }
    if (cleared && notify) notify();
    return cleared;
  }

  /**
   * Feed one `/api/hub-bridge/call` outcome in. Returns true when a program-lane ask was
   * RECORDED (the caller stamps `error.programLane` off this). Never throws.
   */
  function noteCallResult({ callerSessionId, machine, op, result } = {}) {
    try {
      const laneSessionId = text(callerSessionId).trim();
      if (!laneSessionId || !result || typeof result !== 'object') return false;
      const error = result.error;
      if (result.ok === false && error && typeof error === 'object' && error.code === 'hub_grant_required') {
        return recordLaneAsk({ laneSessionId, machine: text(machine), error });
      }
      if (result.ok === true) {
        clearCovered({ laneSessionId, machine: text(machine), op });
        return false;
      }
      return false;
    } catch (thrown) {
      // REPORT: a registry fault is never a reason to fail the bridge call it observes.
      console.warn(`[lane-hub-asks] noteCallResult failed: ${(thrown && thrown.message) || thrown}`);
      return false;
    }
  }

  /** This program's asks, newest expiry last, expired rows pruned first. */
  function listForProgram(programId) {
    prune();
    const id = text(programId);
    if (!id) return [];
    const out = [];
    for (const row of rows.values()) if (row.programId === id) out.push(row);
    return out;
  }

  /** The newest row matching the filters (any filter may be omitted), or null. */
  function findForLane({ ticketId, laneSessionId, servingMachine, tier } = {}) {
    prune();
    const byTicket = text(ticketId).trim();
    const byLane = text(laneSessionId).trim();
    const byMachine = text(servingMachine).trim();
    const byTier = text(tier).trim();
    let best = null;
    for (const row of rows.values()) {
      if (byTicket && row.ticketId !== byTicket) continue;
      if (byLane && row.laneSessionId !== byLane) continue;
      if (byMachine && !machineMatches(row, byMachine)) continue;
      if (byTier && row.tier !== byTier) continue;
      if (!best || row.at >= best.at) best = row;
    }
    return best;
  }

  /** Drop one row by its ask id; true when a row was removed. */
  function clear(askId) {
    const id = text(askId);
    if (!id) return false;
    let removed = false;
    for (const [key, row] of rows) {
      if (row.askId !== id) continue;
      rows.delete(key);
      removed = true;
    }
    if (removed && notify) notify();
    return removed;
  }

  function size() {
    prune();
    return rows.size;
  }

  return { noteCallResult, listForProgram, findForLane, clear, size };
}

/** The switch, read at call time: true (the source default) = the registry records. */
function laneHubAsksEnabled() {
  return boolFlag('CTM_LANE_HUB_ASKS', true);
}

/**
 * The production `resolveLane`: the program TL whose session `callerSessionId` is, or null. Reads
 * the caller's own program store (`store-read.getMember`/`getLane` behind `resolveProgramDb`), so a
 * non-member, an EM, or a CTM with no program tables answers null and records nothing.
 */
function resolveLaneForSession(deps, callerSessionId) {
  try {
    const id = callerSessionId === null || callerSessionId === undefined ? '' : String(callerSessionId).trim();
    if (!id) return null;
    const db = resolveProgramDb(deps || {});
    if (!db) return null;
    const member = getMember(db, id);
    if (!member || member.role !== 'tl') return null;
    const lane = member.ticketId ? getLane(db, member.ticketId) : null;
    return {
      programId: member.programId,
      ticketId: member.ticketId === null || member.ticketId === undefined ? null : String(member.ticketId),
      laneSlug: lane ? lane.slug : null,
      laneTitle: lane ? lane.title : null,
    };
  } catch {
    // expected: a closing/locked program handle (or no program tables) reads as "not a lane" — the
    // refusal is then simply not recorded, never a thrown bridge call.
    return null;
  }
}

/**
 * "The program whose EM is `session`". A `program_members` row with role `em` is the primary
 * truth; `programs.em_ctm_session_id` is the fallback for a program whose EM row is gone. '' when
 * neither names the session (or the tables are absent), which the route renders as `[]`.
 */
function programIdForEmSession(db, emSessionId) {
  try {
    const id = emSessionId === null || emSessionId === undefined ? '' : String(emSessionId).trim();
    if (!db || typeof db.prepare !== 'function' || !id) return '';
    const member = getMember(db, id);
    if (member && member.role === 'em' && member.programId) return String(member.programId);
    const row = db.prepare('SELECT id FROM programs WHERE em_ctm_session_id = ?').get(id);
    return row && row.id !== null && row.id !== undefined ? String(row.id) : '';
  } catch {
    // expected: no program tables yet — "no program for this session", rendered as no hub asks
    return '';
  }
}

/** The hub asks of the program whose EM is `emSessionId`. [] when the registry is unwired. */
function hubAsksForEmSession(db, emSessionId) {
  const registry = getLaneHubAsks();
  if (!registry) return [];
  const programId = programIdForEmSession(db, emSessionId);
  return programId ? registry.listForProgram(programId) : [];
}

// The process singleton: configured once at boot beside the hub-bridge deps it feeds. Null
// until configured, so a process that never wired it (or a test that wants the earlier behaviour)
// answers "no asks" rather than throwing.
let _singleton = null;

/** Boot wiring: the ONE registry this process uses. A falsy `deps` clears it (tests). */
function configureLaneHubAsks(deps) {
  _singleton = deps ? createLaneHubAsks(deps) : null;
  return _singleton;
}

function getLaneHubAsks() {
  return _singleton;
}

module.exports = {
  LANE_HUB_ASK_TTL_MS,
  createLaneHubAsks,
  configureLaneHubAsks,
  getLaneHubAsks,
  laneHubAsksEnabled,
  resolveLaneForSession,
  programIdForEmSession,
  hubAsksForEmSession,
};
