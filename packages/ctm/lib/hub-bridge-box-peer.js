'use strict';

// The DIRECT PEER lane's box-side helpers, extracted verbatim from
// lib/hub-bridge-box.js (file-size split: that file reached its 1500-line cap).
//
// Everything here is BEHAVIOUR-IDENTICAL to the code it moved out of: the same guards, the same
// return shapes, the same "never throws, every fault is a value" contract. The split is mechanical —
// the functions are the ones lib/hub-bridge-box.js's own section header called "the direct
// peer lane", plus the two status
// views built from the same deps (`_peerStatusView`, `_reachView`).
//
// WHY A FACTORY: every helper reads this box's injected deps at CALL time through `_d()` and this
// box's own identity through `_selfIdentity()` — both still owned by lib/hub-bridge-box.js (they are
// read by code that stayed there). Rather than duplicate them, `createPeerLane({ deps, selfIdentity })`
// is handed the SAME two accessors the module already used, so the moved bodies keep calling `_d()`
// and `_selfIdentity()` byte-for-byte (no re-plumbing, no behaviour drift). hub-bridge-box.js builds
// ONE instance at require time and re-exports the pieces its tests reach (`_peerRow`, `_isCoordinator`,
// `SHARD_PEER_OPS`).
//
// Nothing here dials, signs or admits on its own: `_tryPeerLane` is the ONE entry point, and it
// delegates to the injected `peerCall` dep (lib/hub-bridge-peer.js). The lane's flag, its target
// rows and its crypto all remain deps of lib/hub-bridge-box.js.

// The signed peer lane for remote-shard ops, renamed SHARD_PEER_OPS (peer-first for
// shard ops): the EXACT ops the post-merge verify coordinator reaches a pool member for over its own
// signed peer lane. Spelled literals, RELAYABLE_OPS' style — no owning module exports these names
// (hub-bridge-job-op.js / hub-bridge-put-op.js export none), and requiring them here would drag their
// closures onto every importer of this file (test-reach lint).
//
// Step 2 semantics: for an op in this set with a named machine, lib/hub-bridge-box.js tries the peer
// lane BEFORE the hub match — on a coordinator or not, whether or not the member is ALSO a connected
// hub — because the hub link runs the member's session-mirror check and can refuse a caller the
// member does not mirror (`caller_session_not_on_machine`). Every other op keeps its pre-existing lane
// order.
const SHARD_PEER_OPS = Object.freeze(['machine.state', 'job.start', 'job.status', 'job.read', 'job.cancel', 'fs.put']);

/**
 * Build the box-side peer lane over this module's own deps.
 *
 * @param {{deps: () => object, selfIdentity: () => {instanceId:string, displayName:string}}} io
 *   `deps` reads the current injected deps (`_d()` in lib/hub-bridge-box.js); `selfIdentity` reads
 *   this box's own identity (`_selfIdentity()` there). Both are called at CALL time, never captured.
 * @returns {object} the lane's helpers, keyed exactly as lib/hub-bridge-box.js's tests reach them.
 */
function createPeerLane({ deps, selfIdentity } = {}) {
  const _d = typeof deps === 'function' ? deps : () => ({});
  const _selfIdentity = typeof selfIdentity === 'function' ? selfIdentity : () => ({ instanceId: '', displayName: '' });

  /** The lane's ONE flag, read at CALL time through the dep so a test can pin it either way. */
  function _peerDirectOn() {
    const read = _d().peerDirectEnabled;
    if (typeof read !== 'function') return false; // absent dep ⇒ the lane does not exist (earlier routing)
    try {
      return read() !== false;
    } catch {
      return false; // expected: an unreadable flag runs the earlier routing (fail closed)
    }
  }

  /**
   * `_readCoordinatorAssignment` MOVED to lib/peer-direct-rows.js (`isCoordinator(deps)`) — the
   * pool session search and the fleet session lists need the same answer but have no hub-bridge
   * deps, so the ONE definition lives there and the DEFAULT_DEPS `isCoordinator` above requires it back
   * with this module's own `selfIdentity`. Nothing about this module's behaviour changed.
   *
   * The lane's coordinator answer, through the injected dep when there is one. Never throws.
   */
  function _isCoordinator() {
    const read = _d().isCoordinator;
    if (typeof read !== 'function') return false;
    try {
      return read() === true;
    } catch {
      return false; // expected: an unreadable assignment is "not a coordinator" (fails closed)
    }
  }

  /**
   * This machine's registry rows that are POOL MEMBERS — the owner-proxied db read
   * lib/api/hub-bridge-peer.js verifies a caller's row against, filtered to the pool the peer route's
   * admission requires (a machine this pool does not hold could never be admitted, so it is no peer).
   * A missing module, an unreadable registry or a pool fault is "no rows": the peer lane then simply
   * never matches (the caller behaves exactly as it did before this lane existed).
   */
  function _peerRegistryRows() {
    let rows = null;
    try {
      rows = require('../db-owner-client').listMachineRows();
    } catch {
      return []; // expected: no db module in this process ⇒ no registry rows, no peer lane
    }
    if (!Array.isArray(rows)) return [];
    let pool = null;
    try {
      pool = require('./machine-pool').getMachinePool();
    } catch {
      pool = null; // expected: an unreadable pool admits no member below
    }
    if (!pool || typeof pool.isMember !== 'function') return [];
    return rows.filter((row) => {
      const id = String((row && row.instanceId) || '');
      if (!id) return false;
      if (Number(row.enabled ?? 1) === 0) return false;
      try {
        return pool.isMember(id) === true;
      } catch {
        return false; // expected: a pool that cannot answer admits nobody
      }
    });
  }

  /** The peer rows a `machine` is matched against — the SAME dep the peer lane itself reads (`_d().peerRows`, the source `_peerRow` matches in), so an injected source is honoured. */
  function _peerRowsForMatch() {
    const read = _d().peerRows;
    try {
      const rows = typeof read === 'function' ? read() : [];
      return Array.isArray(rows) ? rows : [];
    } catch {
      return []; // expected: an unreadable registry is no members, never a failed read
    }
  }

  /**
   * The row `machine` names among the peer rows — exact `instanceId` first, then a UNIQUE
   * case-insensitive `displayName` (an ambiguous name is no target: the caller keeps today's refusal
   * rather than dialling a machine at random). Null when nothing matches. Exported for tests.
   */
  function _peerRow(wanted) {
    const read = _d().peerRows;
    let rows = [];
    try {
      rows = typeof read === 'function' ? read() : [];
    } catch {
      rows = []; // REPORT via the empty list: a row-read fault is "no peer row", never a fall-through run
    }
    const list = Array.isArray(rows) ? rows : [];
    const value = String(wanted == null ? '' : wanted).trim();
    if (!value) return null;
    const byId = list.find((row) => String((row && row.instanceId) || '') === value);
    if (byId) return byId;
    const lower = value.toLowerCase();
    const named = list.filter((row) => String((row && row.displayName) || '').toLowerCase() === lower);
    return named.length === 1 ? named[0] : null;
  }

  /** A peer row whose LAN pin is published but whose key this machine has not learned yet. */
  function _peerKeyRefreshCandidate(row) {
    const read = _d().peerKeyRefreshable;
    if (typeof read !== 'function') return false;
    try {
      return read(row) === true;
    } catch {
      return false; // expected: an unreadable row has no precondition
    }
  }

  function _callerSessionTitle(sessionId) { // The caller session's own title, display-only, via the injectable `sessionTitle` dep, through the one shared bound.
    try { return require('./hub-bridge-grant-hygiene').boundTitle(_d().sessionTitle(String(sessionId || ''))); } catch { return ''; } /* expected: no session map here (unit test / early boot) */ }

  /**
   * ONE attempt at the DIRECT peer lane for a `machine` that names no connected
   * hub. Never throws; every way it can end is a value:
   *
   *   `{ resolved }`                        — the lane produced the FINAL answer (a success, or any
   *                                           post-wire failure: the command may have run, so nothing
   *                                           else may be tried). The caller resolves with it as is.
   *   `{ attempted: true, peerCause }`      — the lane ran and every candidate failed BEFORE the wire.
   *                                           `peerCause` carries the candidates' codes for the
   *                                           refusal, and the caller does NOT fall into the local-origin
   *                                           lane (a forward this machine cannot dial is what this refusal
   *                                           is about).
   *   `{ attempted: false, peerCause: null }` — the lane does not exist for this call: the flag is off,
   *                                           this machine is a coordinator and op ∉ SHARD_PEER_OPS,
   *                                           no peer row matched, or the row has no candidate. The
   *                                           caller then routes exactly as it did before.
   *
   * @param {{callerSessionId?:string, op:string, args?:any, wanted:string, deadlineMs?:number}} request
   * @returns {Promise<{resolved?:object, attempted:boolean, peerCause:object|null}>}
   */
  async function _tryPeerLane({ callerSessionId, op, args, wanted, deadlineMs, callerAttest = '' }) {
    // An owner option (signed peer lane for remote-shard ops): a coordinator keeps today's lane
    // order for every op EXCEPT SHARD_PEER_OPS; with the lane flag off nothing here changes at all.
    if (!_peerDirectOn() || (_isCoordinator() && !SHARD_PEER_OPS.includes(String(op || '')))) return { attempted: false, peerCause: null };
    const row = _peerRow(wanted);
    // A row with a pinned LAN channel but no key yet still enters the lane — peerCall learns the
    // key from the member's own manifest over that pinned channel first.
    if (!row || !(_d().peerCandidates(row).length || _peerKeyRefreshCandidate(row))) {
      return { attempted: false, peerCause: null };
    }
    let out = null;
    try {
      out = await _d().peerCall({ callerSessionId, op, args, targetRow: row, deadlineMs, callerSessionTitle: _callerSessionTitle(callerSessionId), callerAttest });
    } catch (error) {
      // REPORT: the peer lane's contract is "never throws"; a fault here falls through to the hub lanes
      // rather than failing the call.
      console.warn(`[hub-bridge] peer lane failed: ${error?.message || error}`);
    }
    if (out && (out.ok || out.error?.preWire !== true)) return { resolved: _stripPreWire(out) };
    return { attempted: true, peerCause: (out && out.error) || null };
  }

  /**
   * Step 2 (peer-first for shard ops): for an op in SHARD_PEER_OPS naming a machine,
   * the signed peer lane is tried BEFORE the hub match — on a coordinator or not, and whether or not the
   * member is ALSO one of this box's connected hubs.
   *
   * WHY: the post-merge verifier calls this machine's CTM with `machine=<member>`. When this box holds
   * that member as a CONNECTED HUB, the pre-step-2 lane order matched the hub first and sent the op over
   * the hub link — where the member's dispatcher runs its session-mirror check and refuses the verifier's
   * caller (`caller_session_not_on_machine`); the signed peer lane, and its attested-peer branch that
   * skips that check (lib/hub-bridge.js `_isAttestedPeerLink`), never applied. Trying the peer lane first
   * reaches the member directly, where the signed frame is admitted.
   *
   * CONTRACT: returns `null` when `op` is NOT in SHARD_PEER_OPS — the caller skips the lane entirely and
   * keeps its pre-existing order byte for byte. Otherwise it returns `_tryPeerLane`'s own
   * result verbatim: `{ resolved }` is the FINAL answer (a success, or any post-wire failure — never
   * replayed), and `{ attempted, peerCause }` is a PRE-wire failure the caller REMEMBERS (its
   * `peerAttempt`) so the peer lane is dialled exactly once and today's routing then runs unchanged.
   *
   * @param {{callerSessionId?:string, op:string, args?:any, wanted:string, deadlineMs?:number, callerAttest?:string}} request
   * @returns {Promise<{resolved?:object, attempted:boolean, peerCause:object|null}|null>}
   */
  async function shardPeerFirst({ callerSessionId, op, args, wanted, deadlineMs, callerAttest = '' }) {
    if (!SHARD_PEER_OPS.includes(String(op || ''))) return null;
    return _tryPeerLane({ callerSessionId, op, args, wanted, deadlineMs, callerAttest });
  }

  /**
   * The caller's own `call()` answer never carries the peer lane's internal `preWire` marker —
   * it exists to decide the fall-through, not to reach an agent. Every other field is untouched.
   */
  function _stripPreWire(result) {
    if (!result || typeof result !== 'object') return result;
    const error = result.error;
    if (!error || typeof error !== 'object' || !Object.prototype.hasOwnProperty.call(error, 'preWire')) return result;
    const { preWire: _preWire, ...rest } = error;
    return { ...result, error: rest };
  }

  /** status()'s `peers` — the peer lane's snapshot; never a throw, always an array. */
  function _peerStatusView() {
    const read = _d().peerStatus;
    if (typeof read !== 'function') return [];
    try {
      const value = read();
      return Array.isArray(value) ? value : [];
    } catch {
      return []; // expected: an unreadable peer snapshot is simply no rows (status never fails on it)
    }
  }

  /** The honest refusal — what was tried, why each candidate failed, and where the hub was. */
  function _peerUnreachable(cause, hubs) {
    return {
      ok: false,
      error: {
        code: 'peer_unreachable',
        message: String((cause && cause.message) || 'the target machine is not reachable directly'),
        candidates: Array.isArray(cause && cause.candidates) ? cause.candidates : [],
        hub: hubs.length ? 'connected' : 'down',
      },
    };
  }

  /**
   * `status()`'s
   * `reach` block — this machine's own off-LAN origin and self-probe verdict, plus every local machine
   * row's, each with the NAMED reason and the literal fix when there is none (`reachReport()`, the ONE
   * builder). PRESENT ONLY WHILE THERE IS SOMETHING TO REPORT: the peer-direct lane is on (
   * `CTM_PEER_DIRECT=0` is byte-for-byte today's body) AND either this machine advertises an origin or a
   * member row exists ("the reach key is present iff a member exists"). That is this module's own
   * additive-key convention — see `peers` above — so every earlier exact-body reader, including a
   * standalone install outside any pool, sees the bytes it always did. Every read is a dep and every
   * fault is reported as "no origin known": nothing here may throw, and the sync self-probe only KICKS
   * its refresh (never waited on).
   */
  function _reachView() {
    if (!_peerDirectOn()) return null;
    const d = _d();
    const rows = _peerRowsForMatch();
    let selfOrigin = '';
    let selfVerdict = null;
    try {
      const origins = typeof d.ownRelayOrigins === 'function' ? d.ownRelayOrigins() : [];
      selfOrigin = Array.isArray(origins) && origins.length ? String(origins[0] || '') : '';
    } catch {
      selfOrigin = ''; // expected: an unreadable advertisement is "no origin known"
    }
    try {
      const verdict = typeof d.ownOriginVerified === 'function' ? d.ownOriginVerified() : null;
      selfVerdict = verdict && typeof verdict === 'object' ? verdict : null;
    } catch {
      selfVerdict = null; // expected: a probe fault is "not verified yet", never a failed status read
    }
    const build = typeof d.reachReport === 'function' ? d.reachReport : null;
    if (!build) return null; // absent dep ⇒ the earlier body
    let forbidden = [];
    try {
      const read = typeof d.reachForbiddenInstances === 'function' ? d.reachForbiddenInstances() : [];
      forbidden = Array.isArray(read) ? read : [];
    } catch {
      forbidden = []; // expected: an unreadable policy is "nothing declared", never a failed status read
    }
    const reach = build({ selfIdentity: _selfIdentity(), selfOrigin, selfVerdict, rows, peerStatus: _peerStatusView(), forbiddenInstances: forbidden });
    if (!reach || (!reach.self.origin && !reach.members.length)) return null;
    return reach;
  }

  return {
    SHARD_PEER_OPS,
    _peerDirectOn,
    _isCoordinator,
    _peerRegistryRows,
    _peerRowsForMatch,
    _peerRow,
    _peerKeyRefreshCandidate,
    _callerSessionTitle,
    _tryPeerLane,
    shardPeerFirst,
    _stripPreWire,
    _peerStatusView,
    _peerUnreachable,
    _reachView,
  };
}

module.exports = { createPeerLane, SHARD_PEER_OPS };
