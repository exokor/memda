'use strict';

// The session-group
// replicator — the two halves of "every pool member holds the same groups, and nothing waits on another
// machine".
//
//   pushRows(rows)   AFTER EACH LOCAL WRITE (lib/api/session-groups.js). The just-changed rows go to
//                    every reachable pool member, ONE HOP: the receiver merges (lib/session-group-peer.js
//                    #groupPushHandler) and never re-sends, so a push can never start a storm.
//   tick()           THE ANTI-ENTROPY SWEEP, on the watchdog's existing 60 s tick (the tick that
//                    already drives lib/program/reconcile.js — see the wiring note below). For each
//                    member: send `group.digest` over `digestOf(store.rows())`. `{same:true}` ends that
//                    member's leg; `{rows}` means the replicas differ, so this machine merges the peer's
//                    rows and pushes its own back — both sides converge in ONE exchange. A machine that
//                    slept or was offline converges within one tick of reconnecting.
//   purgeTombstones(): on the same tick, tombstones older than 30 days are deleted (groups
//                    tombstoned with no member left, and member rows that say "not in a group").
//
// NO OWN TIMER, NO db.js REQUIRE (the two hard constraints). This module owns no interval: the
// caller drives `tick()`. It touches no database handle of its own — the replica arrives as `store`
// (lib/storage/session-group-store.js), the transport as `sendToMachine` (lib/program/peer-transport.js),
// the clock as `now`, and the pool membership as `listMembers`. A CTM with no pool (`listMembers()` empty)
// does NOTHING: no send, no digest, and no error — which is also what makes the feature inert until a
// machine joins a pool, exactly like the program-pool flag.
//
// WIRING (found by reading, REPORTED rather than edited — no tick-driver file was named): the
// reconciler is built in lib/program/watchdog-wiring.js:1230 (`createReconciler({...}).reconcileOnce`)
// and awaited by the watchdog's own tick in lib/program/watchdog.js:1226-1231. The minimal edit is ONE
// call there — see the report accompanying this change.
//
// (effects stay local). Nothing here decides anything about another machine's sessions: park
// protection (lib/session-group-stamp.js#groupPinnedFor), the reaper claim and closing all read THIS
// CTM's own replica. The tick only moves data; the merge is idempotent and order-free, so a repeated or
// reordered delivery is a no-op.

const { digestOf } = require('./session-group-merge');

/** A tombstone (a deleted group, or a member row with `group_id NULL`) is kept this long. */
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** One member's send budget: the peer lane's own bound, so a hung member cannot stall the tick. */
function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/**
 * Build the replicator over injected deps (no timer, no database of its own).
 *
 * @param {object} deps
 * @param {object|Function} deps.store the replica (lib/storage/session-group-store.js): `rows()`,
 *   `rowsFor()`, `applyRemote()`, `purgeTombstones()`. A FUNCTION is called once, on first use, so a
 *   caller can name a process singleton that is not constructed yet
 * @param {Function} deps.sendToMachine `(req) => Promise<{ok:true,result}|{ok:false,code,retryable}>`
 *   (lib/program/peer-transport.js#sendToMachine with the box lane)
 * @param {Function} [deps.listMembers] `() => Array<string|{instanceId}>` — the pool member list, the
 *   SAME one the program pool uses (lib/api/machine-pool.js#rosterMembers). Absent/empty -> no pool.
 * @param {Function|string} [deps.localInstanceId] this CTM's absolute instance id
 * @param {Function} [deps.now] => epoch ms
 * @param {object} [deps.log] `{warn}` — a reporter; defaults to console
 * @param {Function} [deps.callerSessionId] the caller session a frame carries (see the REPORT: the peer
 *   identity check is session-scoped today, and replication has no session of its own)
 */
function createSessionGroupSync(deps = {}) {
  const givenStore = deps.store;
  if (typeof givenStore !== 'function' && (!givenStore || typeof givenStore.applyRemote !== 'function')) {
    throw new TypeError('session-group-sync: deps.store is required');
  }
  // `store` may be the replica itself or a reader for it, resolved ONCE on first use: the production
  // wiring (server/init/13.js) names the process singleton (lib/session-group-stamp.js#groupStore), and
  // resolving it at BUILD time would run before the boot sequence has opened the database.
  let _store = typeof givenStore === 'function' ? null : givenStore;
  function store() {
    if (!_store) _store = givenStore();
    if (!_store || typeof _store.applyRemote !== 'function') throw new Error('session-group-sync: the store reader returned no replica');
    return _store;
  }
  const sendToMachine = typeof deps.sendToMachine === 'function' ? deps.sendToMachine : null;
  const listMembers = typeof deps.listMembers === 'function' ? deps.listMembers : () => [];
  const log = deps.log && typeof deps.log.warn === 'function' ? deps.log : console;

  function now() {
    if (typeof deps.now !== 'function') return Date.now();
    const value = deps.now();
    if (value instanceof Date) return value.getTime();
    return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
  }

  function self() {
    try {
      if (typeof deps.localInstanceId === 'function') return String(deps.localInstanceId() || '').trim();
      if (typeof deps.localInstanceId === 'string') return deps.localInstanceId.trim();
    } catch {
      return ''; // REPORT: no identity yet -> the peer list is still usable, the local id is not
    }
    return '';
  }

  /**
   * The other pool members, deduped and never including this machine (an op is addressed to a
   * MEMBER, and a machine never replicates with itself). A member list that throws is an empty pool.
   * @returns {string[]}
   */
  function members() {
    let listed = [];
    try {
      listed = listMembers() || [];
    } catch (error) {
      log.warn(`[session-group-sync] pool roster unavailable: ${(error && error.message) || error}`);
      return [];
    }
    const selfId = self();
    const out = [];
    for (const entry of Array.isArray(listed) ? listed : []) {
      const id = String(typeof entry === 'string' ? entry : (entry && entry.instanceId) || '').trim();
      if (!id || id === selfId || out.includes(id)) continue;
      out.push(id);
    }
    return out;
  }

  /** This replica's digest — the anti-entropy comparison unit. */
  function digest() {
    const rows = store().rows();
    return digestOf(rows.groups, rows.members);
  }

  /** One peer send, never throwing: a transport fault is the named `machine_unreachable` answer. */
  async function send(machineInstanceId, op, args) {
    if (!sendToMachine) return { ok: false, code: 'bridge_not_wired', retryable: false };
    try {
      return await sendToMachine({
        machineInstanceId,
        callerSessionId: typeof deps.callerSessionId === 'function' ? String(deps.callerSessionId() || '') : '',
        op,
        args,
      });
    } catch (error) {
      // REPORT: the transport is documented never to reject; a reject is still just this leg's failure.
      log.warn(`[session-group-sync] ${op} to ${machineInstanceId} failed: ${(error && error.message) || error}`);
      return { ok: false, code: 'machine_unreachable', retryable: true };
    }
  }

  /**
   * One peer answer, normalized to `{ok:true, result}` | `{ok:false, code}`.
   *
   * TWO SPELLINGS ON THE WIRE, both real. The RELAY lane turns a handler's own refusal into a named
   * transport error (`lib/program/peer-transport.js` maps it, `lib/hub-bridge-ops.js#createRelayOp`
   * throws it), so a refusal arrives as `{ok:false, code}`; the local-origin lane hands the verdict back
   * verbatim (lib/hub-bridge-box.js:1251), where a refusal is an `ok:true` answer whose RESULT says
   * `{ok:false, code}`. Reading both here is what keeps a refused push from counting as a delivered one.
   */
  function resultOf(answer) {
    if (!answer || answer.ok !== true) {
      return { ok: false, code: String((answer && answer.code) || 'machine_unreachable') };
    }
    const result = answer.result && typeof answer.result === 'object' ? answer.result : {};
    if (result.ok === false) return { ok: false, code: String(result.code || 'op_failed') };
    return { ok: true, result };
  }

  /**
   * The write half: hand `rows` to every reachable pool member, one hop. The scene is the STORE's
   * storage shape, so the receiver merges exactly what a local write produced.
   *
   * Never rejects and never throws: a push is a best-effort hint behind an already-committed local write,
   * and the digest tick is the convergence guarantee. A member that refuses or is unreachable is counted
   * and named, not retried here (nothing is queued for later).
   *
   * @param {{groups?: object[], members?: object[]}} rows
   * @returns {Promise<{members:number, sent:number, failed:number, failures:Array<{machine:string, code:string}>}>}
   */
  async function pushRows(rows) {
    const summary = { members: 0, sent: 0, failed: 0, failures: [] };
    const payload = { groups: (rows && rows.groups) || [], members: (rows && rows.members) || [] };
    if (!payload.groups.length && !payload.members.length) return summary;
    const targets = members();
    summary.members = targets.length;
    for (const machine of targets) {
      // Sequential on purpose: a pool is a handful of machines, and a concurrent fan-out would put N
      // sockets' worth of load on one moment of one write for no gain.
      const answer = resultOf(await send(machine, 'group.push', { rows: payload }));
      if (answer.ok) {
        summary.sent += 1;
        continue;
      }
      summary.failed += 1;
      summary.failures.push({ machine, code: answer.code });
    }
    return summary;
  }

  /**
   * The convergence half, one leg per member: compare digests; on a mismatch merge the peer's rows
   * and push ours back. Never throws — a member that cannot answer is counted and left for the next tick
   * ("unreachable is unknown, not gone": nothing is dropped locally on silence).
   *
   * @returns {Promise<{enabled:boolean, members:number, same:number, pulled:number, pushed:number,
   *   unreachable:number, failures:Array<{machine:string, code:string}>, purged:{groups:number, members:number}}>}
   */
  async function tick() {
    const summary = {
      enabled: true,
      members: 0,
      same: 0,
      pulled: 0,
      pushed: 0,
      unreachable: 0,
      failures: [],
      purged: { groups: 0, members: 0 },
    };
    if (!sendToMachine) {
      summary.enabled = false;
      return summary;
    }
    const targets = members();
    summary.members = targets.length;
    if (!targets.length) {
      summary.enabled = false; // a CTM with no pool does nothing (and pays for no digest)
      return summary;
    }
    // Runs on the SAME tick: the tombstones are swept after the exchange, so a peer that is about
    // to answer a digest never sees a row this tick is about to delete.
    for (const machine of targets) {
      const answer = resultOf(await send(machine, 'group.digest', { digest: digest() }));
      if (!answer.ok) {
        // Unreachable, refused, or a peer without the op: this leg is simply unknown until the next
        // tick. NOTHING is dropped locally on silence.
        summary.unreachable += 1;
        summary.failures.push({ machine, code: answer.code });
        continue;
      }
      const result = answer.result;
      if (result.same === true) {
        summary.same += 1;
        continue;
      }
      const rows = result.rows && typeof result.rows === 'object' ? result.rows : null;
      if (rows) {
        const changed = store().applyRemote({
          groups: Array.isArray(rows.groups) ? rows.groups : [],
          members: Array.isArray(rows.members) ? rows.members : [],
        });
        summary.pulled += Number(changed.groups.length || 0) + Number(changed.members.length || 0);
      }
      // Push OURS back — a mismatch means the peer is missing something this replica holds (and vice
      // versa); "push wins" is not a rule here, the merge is per-register, so whichever side is newer for
      // a register survives on both.
      const pushed = await pushRows(store().rows());
      if (pushed.sent > 0) summary.pushed += 1;
      else summary.unreachable += 1;
    }
    summary.purged = purgeTombstones();
    return summary;
  }

  /**
   * Ask ONE pool member to close the members it owns, through its own close path.
   *
   * The machine list is the authority here, and it is checked BEFORE anything is dialled: an op is
   * addressed to a POOL MEMBER, so a group member on a machine this CTM does not share a pool with
   * is `machine_unreachable` — named, never dialled over a stale registry row, and never treated as
   * closed. The answer is the peer's own `{closed, leftLanes}`; a machine this CTM could not reach keeps
   * every one of its members in `leftMembers` (the caller's job to place them there).
   *
   * A REMOTE CLOSE USES THE SAME PATH AS A LOCAL ONE. `group.close_members` runs on the target through the SAME owner
   * close this CTM's own × sends — `handleKillAsync(ws, msg)` (server/parts/39-handle-kill.js), injected
   * as `closeSession` and passed `{type:'kill', id, reason:'session-group-close', closeRunningLanes:true}`
   * — so a remote close and a local one are one code path and one frame, and a peer's own
   * `group_members_running` refusal surfaces verbatim as that member's `leftLanes` entry.
   *
   * The GROUP ID rides every frame. The peer is asked to close the members of ONE named group, and
   * it closes a session only when its own replica holds that session as a LIVE MEMBER of that group — so
   * a frame can never be a licence to kill an unrelated local session. A caller that names no group is
   * refused before anything is dialled.
   *
   * @param {string} machineInstanceId the member's machine
   * @param {Array<{ctmSessionId:string}>} members the members to close on THAT machine
   * @param {{closeRunning?:boolean, groupId?:string}} [opts] `groupId` is the group being closed
   * @returns {Promise<{ok:true, closed:string[], leftLanes:Array<{machine:string, ctmSessionId:string}>}
   *   | {ok:false, code:string, message?:string}>}
   */
  async function closeMembers(machineInstanceId, members = [], opts = {}) {
    const machine = String(machineInstanceId || '').trim();
    if (!machine) return { ok: false, code: 'machine_required' };
    const groupId = String(opts.groupId == null ? '' : opts.groupId).trim();
    if (!groupId) return { ok: false, code: 'group_required' };
    const wanted = (Array.isArray(members) ? members : [])
      .map((member) => ({ ctmSessionId: String((member && (member.ctmSessionId || member.ctm_session_id)) || '').trim() }))
      .filter((member) => member.ctmSessionId);
    if (!wanted.length) return { ok: true, closed: [], leftLanes: [] };
    if (!members_in_pool(machine)) return { ok: false, code: 'machine_unreachable' };
    const answer = resultOf(await send(machine, 'group.close_members', {
      groupId,
      members: wanted,
      closeRunning: opts.closeRunning === true,
    }));
    if (!answer.ok) return { ok: false, code: answer.code };
    const result = answer.result;
    return {
      ok: true,
      closed: (Array.isArray(result.closed) ? result.closed : []).map((id) => String(id)),
      leftLanes: (Array.isArray(result.leftLanes) ? result.leftLanes : []).map((entry) => ({
        machine: String((entry && entry.machine) || machine),
        ctmSessionId: String((entry && (entry.ctmSessionId || entry.ctm_session_id)) || ''),
      })),
    };
  }

  /** Is `machine` one of the OTHER members of this machine's pool? (Never dials; never throws.) */
  function members_in_pool(machine) {
    return members().includes(machine);
  }

  /**
   * Delete tombstones older than `TOMBSTONE_TTL_MS` (a group tombstoned with no member row left,
   * and member rows that say "not in a group"). Bounded and never throwing: a failed sweep leaves the
   * rows for the next tick.
   * @returns {{groups:number, members:number}}
   */
  function purgeTombstones() {
    let purge = null;
    try {
      purge = store().purgeTombstones;
    } catch {
      return { groups: 0, members: 0 }; // expected: no replica yet -> nothing to sweep
    }
    if (typeof purge !== 'function') return { groups: 0, members: 0 };
    try {
      const cutoff = now() - TOMBSTONE_TTL_MS;
      const purged = purge.call(store(), { beforeMs: cutoff });
      return { groups: toInt(purged && purged.groups, 0), members: toInt(purged && purged.members, 0) };
    } catch (error) {
      // REPORT: a failed purge leaves the tombstones in place; the next tick re-derives the cutoff.
      log.warn(`[session-group-sync] tombstone purge failed: ${(error && error.message) || error}`);
      return { groups: 0, members: 0 };
    }
  }

  return { pushRows, tick, purgeTombstones, digest, members, closeMembers };
}

// --- the process singleton --------------------------------------------------

// ONE replicator per process, so the write path (lib/api/session-groups.js, after each local write), the
// 60 s tick and the cross-machine close all drive ONE transport over ONE replica.
//
// WIRED, NOT GUESSED. The singleton is built only from an explicit `configureSessionGroupSync(...)`
// (server/init/13.js, beside the program peer handlers). An unconfigured process answers `null`, and
// every caller treats that as "this CTM has no pool": no push, no digest, no dial — which is both the
// inert default and what keeps a unit-test process from ever reaching a real transport.
let _prodConfig = null;
let _prodSync = null;

/**
 * Configure the production replicator. Callable before or after the first use.
 * @param {object} config `{store, sendToMachine, listMembers, localInstanceId, now, callerSessionId, log}`
 */
function configureSessionGroupSync(config = {}) {
  _prodConfig = { ...config };
  _prodSync = null;
  return sessionGroupSync();
}

/**
 * Build the production configuration from the SERVER's own state object
 * and install it as the process singleton — the whole of what server/init/13.js has to say about the
 * replicator, so that boot file names one call instead of thirty lines of wiring.
 *
 * The three surfaces are the ones every other program writer on this process uses:
 *
 *   store          the process's ONE session-group replica, resolved by its own lazy reader
 *                  (lib/session-group-stamp.js#groupStore) so it is not opened before the boot
 *                  sequence has the database up.
 *   sendToMachine  the SAME box lane the program ops ride (lib/program/peer-transport.js#sendToMachine
 *                  over `S.hubBridgeBox`), so a group frame and a program frame cannot drift apart.
 *   listMembers    the program pool's own roster read (lib/api/machine-pool.js#rosterMembers),
 *                  projected to the instance ids the ops are addressed to; the replicator itself drops
 *                  this machine and any duplicate.
 *
 * A group written on this machine is therefore pushed to exactly the machines the pool names, and with
 * no pool (a roster that is just this machine) `tick()`/`pushRows()` do nothing at all: the feature is
 * inert on a standalone CTM, exactly like the program flag, and THIS configuration is what makes
 * it live. Every reader is null-safe at call time: an unready roster is `[]` (never a throw at boot) and
 * a not-yet-minted identity is `''` (the replicator names no self and still works).
 *
 * @param {object} S the server state (server-state.js) — read at CALL time, never captured
 * @returns {object|null} the installed replicator (the `sessionGroupSync()` singleton)
 */
function configureFromServerState(S) {
  const state = S || {};
  return configureSessionGroupSync({
    store: () => require('./session-group-stamp').groupStore(),
    sendToMachine: (req) => require('./program/peer-transport').sendToMachine(req, { hubBridgeBox: state.hubBridgeBox }),
    listMembers: () => {
      try {
        const rows = state.machinePoolApi.rosterMembers() || [];
        return rows.map((row) => String((row && row.instanceId) || '')).filter(Boolean);
      } catch {
        return []; // expected: an unready roster is "no other members", never a throw at boot
      }
    },
    localInstanceId: () => {
      try {
        return String(state.hubBridge.selfIdentity().instanceId || '');
      } catch {
        return ''; // expected: identity not minted yet -> the replicator names no self and still works
      }
    },
    now: () => Date.now(),
  });
}

/**
 * The process's replicator, or `null` when this process never wired one.
 * @returns {object|null}
 */
function sessionGroupSync() {
  if (_prodSync) return _prodSync;
  if (!_prodConfig) return null;
  const config = _prodConfig;
  _prodSync = createSessionGroupSync({
    store: config.store,
    sendToMachine: config.sendToMachine,
    listMembers: config.listMembers,
    localInstanceId: config.localInstanceId,
    ...(config.now ? { now: config.now } : {}),
    ...(config.callerSessionId ? { callerSessionId: config.callerSessionId } : {}),
    ...(config.log ? { log: config.log } : {}),
  });
  return _prodSync;
}

/** Drop the singleton (tests that swap the store or the transport under the module). */
function resetSessionGroupSync() {
  _prodConfig = null;
  _prodSync = null;
}

module.exports = {
  TOMBSTONE_TTL_MS,
  createSessionGroupSync,
  configureSessionGroupSync,
  configureFromServerState,
  sessionGroupSync,
  resetSessionGroupSync,
};
