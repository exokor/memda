'use strict';

// "where does this
// session run, and is it live?" — the ONE resolver the program doors that take an EM-supplied session
// id (adopt, ask, watch) ask, in the order:
//
//   (a) a session THIS CTM holds                      -> { owner: 'self' }            (no directory read)
//   (b) one this CTM already maps to another machine  -> { owner: 'machine', via: 'catalog' }
//   (c) the HUB's own directory: ONE `session.owner` op -> { owner: 'machine', via: 'hub' }
//   (d) nothing answered                              -> { owner: 'unknown'|'unreachable', reason }
//
// Step (c) is ONE hub round-trip, 5 000 ms, no retry, and only runs on a miss from (a)/(b) with
// the pool flag on. The hub answers from its own directory; this resolver never probes a machine
// itself. "unknown is not gone": a hub that could not be ASKED answers `unreachable` (carrying the
// hub's own code), and only a hub that ANSWERED "not found" answers `unknown/hub_not_found` — the
// callers keep that distinction in their refusal codes, so "the hub is down" never reads
// as "no such session". Liveness travels with the machine, so one call answers where AND live.
//
// Never throws: every reader call is guarded and a faulty reader is a named `reason`, never an
// exception (a resolver that threw would turn a hub outage into a 500 at the door).

const SESSION_OWNER_HUB_DEADLINE_MS = 5000;

// The `machineName` this
// resolver reports is a LABEL — `name || id` is never re-derived here. The helper reads lazily, so a
// caller with no registry still gets the policy's generic word rather than an id.
const { ownerNameOf } = require('../machine-owner-label');

/**
 * ONE implementation, so a box and its hub can never disagree about liveness. Maps a
 * directory hit to the status it carries: `source` is lib/remote-machine-catalog.js
 * `getMirrorSessionMachine`'s own vocabulary.
 *
 *   'sync-mirror' -> 'parked'   (an at-rest copy: the machine is not running it now)
 *   'create'      -> a just-forwarded create that has not listed yet is LIVE; a listed row decides
 *   anything else -> a listed row decides, and NO row means the id is not in that machine's live list
 *
 * @param {{source?: string, row?: object|null}} [hit]
 * @returns {'live'|'parked'|'exited'}
 */
function mirrorOwnerStatus({ source, row } = {}) {
  const src = String(source == null ? '' : source);
  if (src === 'sync-mirror') return 'parked';
  if (!row || typeof row !== 'object') return src === 'create' ? 'live' : 'exited';
  const states = [row.status, row.lifecycleState].map((value) => String(value == null ? '' : value).toLowerCase());
  if (states.includes('exited') || states.includes('closed')) return 'exited';
  if (states.includes('parked')) return 'parked';
  return 'live';
}

/**
 * One guarded reader call. A reader that is absent or throws is `fallback`, never a throw: a directory
 * fault must not decide the answer (the caller's own refusal names what it could not read).
 */
function safeCall(fn, fallback, ...args) {
  if (typeof fn !== 'function') return fallback;
  try {
    return fn(...args);
  } catch {
    return fallback; // expected: an unreadable directory is "no answer from it", never a throw
  }
}

/**
 * Who owns `sessionId`, as seen from THIS machine.
 *
 * @param {string} sessionId bare id (callers reduce URLs/refs first)
 * @param {object} deps { sessionExists(id)->bool, getMirrorSessionMachine(id)->{machineInstanceId,machineName,source}|null,
 *                        mirrorRowFor(machineId,id)->row|null, hubBridgeBox:{call}, callerSessionId,
 *                        selfInstanceId()->string, poolEnabled()->bool }
 * @returns {Promise<{owner:'self'}
 *   | {owner:'machine', machineInstanceId:string, machineName:string, status:string, via:'catalog'|'hub'}
 *   | {owner:'unknown', reason:string}
 *   | {owner:'unreachable', reason:string}>}  // the hub could not be asked
 */
async function resolveSessionOwner(sessionId, deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const id = String(sessionId == null ? '' : sessionId).trim();
  if (!id) return { owner: 'unknown', reason: 'no_session_id' };

  // (a) This CTM holds it. `sessionExists` is the program-side reader
  // (lib/program/program-ops.js#sessionExistsIn); a faulty reader is "not this machine's", never a throw.
  let local = false;
  try {
    local = typeof d.sessionExists === 'function' ? (await d.sessionExists(id)) === true : false;
  } catch {
    local = false; // expected: an unreadable session table cannot vouch for a LOCAL session
  }
  if (local) return { owner: 'self' };

  // (b) the own-catalog answer: the union of forwarded creates, the live catalog and the sync mirror.
  const mirror = safeCall(d.getMirrorSessionMachine, null, id);
  if (mirror && typeof mirror === 'object' && mirror.machineInstanceId) {
    const machineInstanceId = String(mirror.machineInstanceId);
    return {
      owner: 'machine',
      machineInstanceId,
      machineName: ownerNameOf(mirror),
      status: mirrorOwnerStatus({ source: mirror.source, row: safeCall(d.mirrorRowFor, null, machineInstanceId, id) }),
      via: 'catalog',
    };
  }

  // (c) ONE question to the hub — no retry, and never a `machine` hint (the hub answers from
  // its own directory). Skipped when the pool flag is off or no box lane is wired, which keeps today's
  // refusal (`no_hub`), byte for byte.
  const poolEnabled = typeof d.poolEnabled === 'function'
    ? safeCall(d.poolEnabled, false) === true
    : require('./pool-flag').programPoolEnabled();
  const box = d.hubBridgeBox;
  if (!poolEnabled || !box || typeof box.call !== 'function') return { owner: 'unknown', reason: 'no_hub' };

  let answer = null;
  try {
    answer = await box.call({
      callerSessionId: d.callerSessionId,
      op: 'session.owner',
      args: { session_id: id },
      deadlineMs: SESSION_OWNER_HUB_DEADLINE_MS,
    });
  } catch (error) {
    // REPORT: a bridge that THROWS is a real anomaly (it contractually answers, never rejects).
    console.warn(`[session-owner] hub call failed for ${id}: ${error && error.message ? error.message : error}`);
    return { owner: 'unreachable', reason: 'hub_error' };
  }

  if (!answer || answer.ok !== true) {
    // The hub could not be ASKED, or refused — its own code rides the answer, so the caller can
    // name `machine_unreachable`/`hub_unreachable` instead of "no such session".
    const error = (answer && answer.error) || {};
    const code = String((error && error.code) || (answer && answer.code) || (error && error.reason) || '').trim();
    return { owner: 'unreachable', reason: code || 'hub_error' };
  }

  const result = answer.result && typeof answer.result === 'object' ? answer.result : {};
  if (result.found !== true) return { owner: 'unknown', reason: 'hub_not_found' };

  const machineId = String(result.machine_id == null ? '' : result.machine_id);
  if (!machineId) return { owner: 'unknown', reason: 'hub_not_found' };
  // The hub naming THIS machine is not a contradiction to argue with: the local check already said no,
  // so the id is not resolvable from here (a stale hub row, or a lineage id we do not hold).
  const selfId = String(safeCall(d.selfInstanceId, '') || '');
  if (selfId && machineId === selfId) return { owner: 'unknown', reason: 'hub_names_self' };

  return {
    owner: 'machine',
    machineInstanceId: machineId,
    machineName: ownerNameOf({ machineName: result.machine_name, machineInstanceId: machineId }),
    status: String(result.status == null ? '' : result.status) || 'live',
    via: 'hub',
  };
}

module.exports = {
  SESSION_OWNER_HUB_DEADLINE_MS,
  mirrorOwnerStatus,
  resolveSessionOwner,
};
