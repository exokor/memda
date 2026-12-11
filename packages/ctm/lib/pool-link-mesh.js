'use strict';

// The LINK
// MESH — the member-to-member half of the outbound-only design.
//
// WHY IT EXISTS. An outbound-only member M exposes no inbound listener, so no peer can dial it.
// M therefore opens ONE outbound WebSocket "reach link" to EVERY other pool member (not just the
// coordinator, which the uplink already covers — lib/pool-uplink.js). Each link is a full pool member
// lane, so a peer P reaches M over the link M opened to P — and P→M survives a coordinator outage,
// because it never travels through C (never route P→M through the coordinator).
//
// SHAPE. One `createPoolDialer` (lib/pool-uplink.js — UNCHANGED) per enabled peer ≠ self ≠ coordinator,
// keyed by the roster INSTANCE ID (never by url — a re-minted coordinator/peer id must re-key its
// link, and a url is not an identity). The mesh reconciles every TICK_MS against the roster: a peer that
// appeared gets a link, a peer that left has its link STOPPED within one tick, and the fact
// going off stops every link.
//
// STARTED ONLY WHILE THE FACT IS IN FORCE. A normal member keeps today's topology exactly: `start()`
// arms the timer but the first reconcile — and every later one — dials nothing while
// `outboundOnlyInForce()` is false, and stops whatever it holds. So a fact flip mid-flight tears the
// mesh down within one tick.
//
// NO LISTENER. The mesh opens no server of its own; a dialer it creates is handed whatever loopback
// ingress the boot already runs (a reach link serves its peer's requests INTO that loopback target).
// The dial-url list is `memberDialCandidates(peerRow)` filtered to `lan`|`relay` — never a loopback
// forward and never the coordinator alias (those are the UPLINK's bootstrap, not a peer address).
//
// LEAF-ISH: this module requires only lib/member-dial-candidates.js (pure) at load time; the policy
// reader (lib/outbound-only.js) and the default dialer factory (lib/pool-uplink.js) are required
// lazily, so a harness that injects both never loads them.

const { memberDialCandidates } = require('./member-dial-candidates');

// The reconcile cadence — the same 30 s the uplink ticks on, so the two timers never drift far.
const TICK_MS = 30_000;
// The full-jitter reconnect window, copied from lib/reach-dialer.js (`_backoffMs`): a dial failure backs
// off between 1 s and 60 s so a dead peer is not hammered every tick.
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const MAX_BACKOFF_EXPONENT = 30;
// The peer dial-url kinds this mesh may dial. `loopback` (a copied hub ssh forward) and `alias`
// (the coordinator's relay alias) are the UPLINK's job, never a member↔member address.
const PEER_DIAL_KINDS = new Set(['lan', 'relay']);
// The owner's `drop` holds the mesh's peer re-dials off for the same
// bounded window the uplink uses — parsed here rather than imported so this module keeps its leaf-ish
// load graph (member-dial-candidates + built-ins). Kept IDENTICAL to lib/pool-uplink.js's pair.
const SUSPEND_DEFAULT_MS = 30_000;
const SUSPEND_MAX_MS = 600_000;

/** Trim to a string, capped; non-strings stringify, null/undefined read ''. */
function _string(value, max = 300) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** A row is dialled unless it says it is disabled (the store writes 0/1; a view may write a boolean). */
function _rowEnabled(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.enabled === false || row.enabled === 'false') return false;
  if (row.enabled === 0 || row.enabled === '0') return false;
  return true;
}

/**
 * The peer's dial urls — `memberDialCandidates(peerRow)` narrowed to `lan`|`relay`, in the
 * ordering's own order, de-duplicated. Never throws: an unreadable row names no address.
 *
 * @param {object} row the peer's roster row
 * @returns {string[]}
 */
function _peerUrls(row) {
  let candidates = [];
  try {
    candidates = memberDialCandidates(row) || [];
  } catch {
    candidates = []; // expected: an unreadable row names no dial address
  }
  const out = [];
  for (const candidate of candidates) {
    if (!candidate || !PEER_DIAL_KINDS.has(_string(candidate.kind, 20))) continue;
    const url = _string(candidate.url, 1000);
    if (url && !out.includes(url)) out.push(url);
  }
  return out;
}

/**
 * The link mesh. See the file header for the overview; `deps` is fully injected so a unit test opens no
 * socket and arms no real timer.
 *
 * @param {object} deps
 * @param {() => Array<object>} deps.roster      the pool roster rows (one per member)
 * @param {() => string} deps.selfId             this machine's instance id (never dialled)
 * @param {() => string} deps.coordinatorId      the coordinator's instance id (the uplink's job, skipped)
 * @param {() => object} [deps.dialerFactory]    makes ONE FRESH dialer per peer (each owns its own loop
 *        map — sharing one dialer between peers would collapse every link into one). Defaults, lazily, to
 *        a bare `createPoolDialer()`; production passes a bound one (bearer + loopback ingress).
 * @param {() => boolean} [deps.outboundOnly]    is the fact in force (lib/outbound-only.js by default)?
 * @param {() => number} [deps.now]
 * @param {() => number} [deps.random]           the jitter source (Math.random unless injected)
 * @param {Function} [deps.setInterval] [deps.clearInterval]
 * @param {{info?:Function, warn?:Function}} [deps.logger]
 * @returns {{
 *   start(): boolean, stop(): boolean, reconcile(): void,
 *   status(): Array<{peerId:string, state:'linked'|'dialing'|'no_url'|'dial_failed', since:number, lastError:string}>
 * }}
 */
function createPoolLinkMesh(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setIntervalFn = typeof deps.setInterval === 'function' ? deps.setInterval : setInterval;
  const clearIntervalFn = typeof deps.clearInterval === 'function' ? deps.clearInterval : clearInterval;
  const random = typeof deps.random === 'function' ? deps.random : Math.random;
  const logger = deps.logger || null;
  const roster = typeof deps.roster === 'function' ? deps.roster : () => [];
  const selfId = typeof deps.selfId === 'function' ? deps.selfId : () => '';
  const coordinatorId = typeof deps.coordinatorId === 'function' ? deps.coordinatorId : () => '';
  // The policy reader, lazily required so an injected test never loads the cache/env parser.
  const outboundOnlyReader = typeof deps.outboundOnly === 'function' ? deps.outboundOnly
    : () => require('./outbound-only').outboundOnlyInForce();
  // The default factory is a bare `createPoolDialer`; lazily required so the mesh's load graph stays
  // member-dial-candidates + node built-ins for every harness that injects its own.
  const dialerFactory = typeof deps.dialerFactory === 'function' ? deps.dialerFactory
    : () => require('./pool-uplink').createPoolDialer({});
  // The fact's OWN change notification (lib/outbound-only.js `onOutboundOnlyChange`), injected by the
  // boot so a fact flip is reconciled at once instead of at the next tick. Defaults to NONE — the unit
  // harness then loads no policy module and the mesh's load graph stays member-dial-candidates + built-ins.
  const subscribe = typeof deps.onOutboundOnlyChange === 'function' ? deps.onOutboundOnlyChange : null;

  /** peerId -> { peerId, dialer, standing, state, since, lastError, failures, nextAttemptAt, dialedUrls } */
  const links = new Map();
  let timer = null;
  let armed = false;
  let unsubscribe = null;
  // The wall time a `drop` holds peer re-dials off until (0 = not suspended).
  let suspendedUntil = 0;

  function _now() {
    const value = Number(now());
    return Number.isFinite(value) ? value : 0;
  }

  /** Is a `drop` suspension holding peer re-dials off? */
  function _suspended() {
    return suspendedUntil > _now();
  }

  /**
   * Bound one `holdMs` to `[0, SUSPEND_MAX_MS]`; a missing/unparsable value is the DEFAULT
   * (30 s). The same clamp lib/pool-uplink.js applies, so the two chains never disagree on a window.
   */
  function _clampHold(ms) {
    if (ms === undefined || ms === null || ms === '') return SUSPEND_DEFAULT_MS;
    const value = Number(ms);
    if (!Number.isFinite(value)) return SUSPEND_DEFAULT_MS;
    return Math.max(0, Math.min(value, SUSPEND_MAX_MS));
  }

  /** Stop a link's dialer and drop it from the map (no link survives a suspension). */
  function _drop(link) {
    _stopDialer(link);
    links.delete(link.peerId);
  }

  /** Full jitter between BACKOFF_MIN_MS and min(BACKOFF_MAX_MS, min * 2^attempt) — as reach-dialer.js. */
  function _backoffMs(attempt) {
    const exponent = Math.min(Number(attempt) || 0, MAX_BACKOFF_EXPONENT);
    const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** exponent);
    const floor = Math.min(BACKOFF_MIN_MS, ceiling);
    const span = Math.max(0, ceiling - floor);
    return floor + Math.floor(Math.max(0, Math.min(1, Number(random()) || 0)) * span);
  }

  /** Is the fact in force? A reader fault reads "not in force" — the mesh then holds nothing. */
  function _inForce() {
    try {
      return outboundOnlyReader() === true;
    } catch {
      return false; // expected: an unreadable policy is "not in force"
    }
  }

  /** Does this link's dialer report a LIVE attach? An owner that cannot answer is never "linked". */
  function _connected(link) {
    if (!link.dialer || typeof link.dialer.status !== 'function') return false;
    try {
      const rows = link.dialer.status();
      return Array.isArray(rows) && rows.some((row) => row && row.state === 'connected');
    } catch {
      return false; // expected: a reader fault is not proof of a link
    }
  }

  /**
   * Is a living loop still in the dialer's map? A loop ENDS on its own — a refused attach drops it
   * (lib/reach-dialer.js `_endLoop` deletes it, so its `status()` no longer lists it) — and the mesh's
   * "standing" flag must never outlive it, or it would report a link it does not have and never re-dial
   * (lib/pool-uplink.js `_dialerLive()`, the same rule). `isLive()` when the dialer offers one, else
   * "the dialer still lists a loop", else UNKNOWABLE — which reads live, so a reader fault never
   * interrupts a loop that may well be up.
   */
  function _live(link) {
    const dialer = link.dialer;
    if (!dialer) return false;
    if (typeof dialer.isLive === 'function') {
      try {
        return dialer.isLive() === true;
      } catch {
        return true; // expected: a reader fault never drops a link that may well be live
      }
    }
    if (typeof dialer.status === 'function') {
      try {
        const rows = dialer.status();
        return Array.isArray(rows) && rows.length > 0;
      } catch {
        return true; // expected: a reader fault never drops a link that may well be live
      }
    }
    return true;
  }

  /** The dialer's own refusal word, when it reports one — named in `lastError` instead of a bare code. */
  function _dialerLastError(dialer) {
    if (!dialer || typeof dialer.lastError !== 'function') return '';
    try {
      return _string(dialer.lastError(), 200);
    } catch {
      return ''; // expected: a dialect that cannot answer names nothing
    }
  }

  /** Has the plan's list moved (in ORDER) since this link was dialled? Mirrors the uplink's re-aim. */
  function _listChanged(link, urls) {
    const next = Array.isArray(urls) ? urls : [];
    const current = Array.isArray(link.dialedUrls) ? link.dialedUrls : [];
    if (next.length !== current.length) return true;
    return next.some((url, index) => url !== current[index]);
  }

  function _setState(link, state, lastError) {
    if (link.state !== state) {
      link.state = state;
      link.since = _now();
    }
    link.lastError = lastError == null ? '' : String(lastError);
    return state;
  }

  function _stopDialer(link) {
    if (!link.dialer || typeof link.dialer.stop !== 'function') return;
    try {
      link.dialer.stop();
    } catch {
      // expected: a dialer that cannot stop is dropped anyway — its loop dies with the reference
    }
  }

  function _newLink(peerId) {
    return { peerId, dialer: null, standing: false, state: 'no_url', since: _now(), lastError: '', failures: 0, nextAttemptAt: 0, dialedUrls: [] };
  }

  /** A refused/failed dial: name it, count it, and arm the jittered backoff before the next attempt. */
  function _fail(link, why) {
    link.failures += 1;
    link.nextAttemptAt = _now() + _backoffMs(link.failures);
    _setState(link, 'dial_failed', why || 'dial_failed');
  }

  /**
   * Aim one link at its peer's urls: a standing loop is left alone (unless the plan's list moved, which
   * stops and re-aims it — the uplink's `_redial` shape); a loop that ended on its own is dropped and
   * re-dialled; a failed dialog waits out its jittered backoff.
   */
  function _aim(link, urls) {
    if (!urls.length) {
      // No dial address: nothing to hold. Drop any standing loop and say so — never a stale dial.
      if (link.dialer) _stopDialer(link);
      link.dialer = null;
      link.standing = false;
      _setState(link, 'no_url', '');
      return;
    }
    // A loop can end on its own — a refused attach drops it from the dialer's map — and `standing` must
    // never outlive it, or the mesh would report a link it does not have and never re-dial (the uplink's
    // `dialing && !_dialerLive()` reset; the 30 s tick is the pacing, no second timer).
    if (link.standing && !_live(link)) {
      _stopDialer(link);
      link.dialer = null;
      link.standing = false;
      link.lastError = 'attach_refused';
    }
    // A standing loop (linked or still dialling) is re-aimed ONLY when the plan's list moved. A LINKED
    // loop is never restarted.
    if (link.standing) {
      if (!_listChanged(link, urls)) return;
      _stopDialer(link);
      link.dialer = null;
      link.standing = false;
    } else if (link.nextAttemptAt > _now()) {
      return; // backing off — leave the peer alone until the window elapses
    }
    if (!link.dialer) {
      try {
        link.dialer = dialerFactory() || null;
      } catch {
        link.dialer = null; // expected: a factory fault is a named dial failure, never a throw
      }
      if (!link.dialer) {
        _fail(link, 'no_dialer');
        return;
      }
    }
    try {
      const started = link.dialer.start({ urls: urls.slice(), coordinatorId: link.peerId });
      if (started === false) {
        _fail(link, _dialerLastError(link.dialer) || 'dial_refused');
        return;
      }
      link.standing = true;
      link.dialedUrls = urls.slice();
      link.failures = 0;
      link.nextAttemptAt = 0;
      _setState(link, _connected(link) ? 'linked' : 'dialing', '');
    } catch (error) {
      _fail(link, (error && error.message) || 'dial_failed');
    }
  }

  /**
   * ONE reconcile: stop every link the roster no longer wants (or every link at all when the fact is
   * off), then aim the rest. Keyed by instance id, never by url.
   */
  /**
   * The owner's `drop`, mesh half. Stop every held peer link NOW and hold re-dials off for the
   * bounded `holdMs`. Idempotent; returns the wall time re-dials resume at.
   */
  function suspend(ms) {
    suspendedUntil = _now() + _clampHold(ms);
    for (const link of [...links.values()]) _drop(link);
    return suspendedUntil;
  }

  /** The owner's `relink`, mesh half — end the hold and reconcile at once (when armed). */
  function resume() {
    suspendedUntil = 0;
    if (armed) _reconcileSafely();
    return true;
  }

  function reconcile() {
    // A dropped mesh holds no peer link and dials nothing; the links are torn down here so a
    // suspension applied mid-flight (or a tick racing it) cannot leave one standing.
    if (_suspended()) {
      for (const link of [...links.values()]) _drop(link);
      return;
    }
    const self = _string(selfId(), 160);
    const coordinator = _string(coordinatorId(), 160);
    const inForce = _inForce();
    const wanted = new Map();
    if (inForce) {
      let rows = [];
      try {
        rows = roster() || [];
      } catch {
        rows = []; // expected: an unreadable roster wants no links, never a throw
      }
      for (const row of Array.isArray(rows) ? rows : []) {
        const peerId = _string(row && row.instanceId, 160);
        if (!peerId || peerId === self || peerId === coordinator) continue;
        if (!_rowEnabled(row)) continue;
        wanted.set(peerId, row);
      }
    }
    // A peer that left (or the fact going off) has its link STOPPED within this tick.
    for (const [peerId, link] of [...links]) {
      if (inForce && wanted.has(peerId)) continue;
      _stopDialer(link);
      links.delete(peerId);
    }
    if (!inForce) return;
    for (const [peerId, row] of wanted) {
      let link = links.get(peerId);
      if (!link) {
        link = _newLink(peerId);
        links.set(peerId, link);
      }
      _aim(link, _peerUrls(row));
    }
  }

  /** The mesh's own report — one row per HELD link, in peer-id order. Never throws. */
  function status() {
    return [...links.values()]
      .map((link) => ({
        peerId: link.peerId,
        // A link that came up between ticks reports `linked` without waiting for the next reconcile.
        state: _connected(link) ? 'linked' : link.state,
        since: link.since,
        lastError: link.lastError,
      }))
      .sort((a, b) => (a.peerId < b.peerId ? -1 : (a.peerId > b.peerId ? 1 : 0)));
  }

  /** One reconcile that can never throw into the interval (which would kill it). */
  function _reconcileSafely() {
    try {
      reconcile();
    } catch (error) {
      // expected: a reconcile fault is reported, never thrown into the interval (which would kill it)
      if (logger && typeof logger.warn === 'function') logger.warn(`[pool-link-mesh] reconcile failed: ${(error && error.message) || error}`);
    }
  }

  /** Arm the reconcile tick. Idempotent; the interval is unref'd so it never holds the process open. */
  function start() {
    if (armed) return false;
    armed = true;
    reconcile();
    timer = setIntervalFn(_reconcileSafely, TICK_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    // Reconcile on the fact's own change too, so a flip is applied at once rather than within a tick.
    if (subscribe) {
      try {
        unsubscribe = subscribe(_reconcileSafely);
      } catch {
        unsubscribe = null; // expected: no notifier in this tree (or a broken one) ⇒ the tick alone paces
      }
    }
    return true;
  }

  /** Disarm the tick, drop the fact subscription, and stop every link (a boot shutdown or test teardown). */
  function stop() {
    armed = false;
    if (typeof unsubscribe === 'function') {
      try {
        unsubscribe();
      } catch { /* expected: an already-dropped subscription */ }
    }
    unsubscribe = null;
    if (timer) {
      try {
        clearIntervalFn(timer);
      } catch { /* expected: an already-cleared timer */ }
      timer = null;
    }
    for (const link of links.values()) _stopDialer(link);
    links.clear();
    return true;
  }

  return { start, stop, reconcile, status, suspend, resume, isSuspended: _suspended };
}

module.exports = {
  createPoolLinkMesh,
  TICK_MS,
  BACKOFF_MIN_MS,
  BACKOFF_MAX_MS,
  PEER_DIAL_KINDS,
  SUSPEND_DEFAULT_MS,
  SUSPEND_MAX_MS,
};
