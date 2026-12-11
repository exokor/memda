'use strict';

// The pool uplink.
//
// A pool member that is NOT on the coordinator's LAN reaches the pool THROUGH the coordinator. It
// needs no ssh forward and no inbound port: it dials OUT (the reach transport, lib/reach-dialer.js —
// unchanged) to the coordinator's address list, authenticated with the POOL credential, and that link
// carries the full machine plane (lib/auth-context.js's `pool-uplink` principal lifts the
// refusals for it). This module owns the DECISION — when to dial and when to stop — and nothing else.
//
//   start when (ALL):   CTM_POOL_UPLINK is on
//                    and an assignment names a coordinator ≠ self
//                    and EITHER the coordinator holds no control link to this member (probeReader
//                        not `reachable`) for 2 consecutive 30 s ticks
//                        OR this member cannot reach any coordinator LAN url
//   stop when:          this member reaches a coordinator LAN url for 2 consecutive ticks WHILE
//                       dialling (rev 4 — supersedes "the coordinator reports this member
//                       reachable by its LAN url": a live uplink overlays the member's row on the
//                       coordinator with the egress url alone, so the coordinator never dials — and
//                       so never observes — the member's LAN url while the uplink is up).
//
//   OUTBOUND-ONLY override:
//   when the machine_self.outbound_only policy is in force, the start rule is simply "always, once
//   pooled" — the loop starts on the FIRST tick (no 2-tick wait) and the LAN-stop rule and the rev-4
//   flap hold are NOT evaluated: the uplink is the only way peers reach this member, so it never stops
//   for LAN reach. The override is evaluated after the coordinator/self/url checks and before the
//   probe read, so the probe and counters are never consulted while it holds.
//
// re-aim when:        a loop stands, NOTHING links it yet, and the plan's url list is no longer the
//                     list that loop was started on. A verified
//                     relay/alias candidate lands a tick or more after the dial began, so a loop
//                     started on the stale list (a dead loopback forward alone) would otherwise be
//                     dialled forever — `_startDial` is idempotent for a loop's whole life. The loop is
//                     stopped and started once on the new list; a LINKED loop is never restarted.
//
// This is why the stop rule is checked FIRST on every tick and why the url list is walked LAN-first
// (the coordinator's `selfUrls()` order, lib/api/machine-pool.js): the fast path must win back the
// moment it works again. Nothing here is sticky — the counters are per-tick state, not a lock.
//
// Rev 4 hysteresis: a `'lan'` stop that is followed by a restart from the UNREACHABLE rule
// inside LAN_STOP_HOLD_MS is a flap (the NAT-asymmetric member: it reaches the coordinator's LAN url,
// the coordinator cannot reach it). The LAN stop rule is then held off for a window that doubles on
// each such repeat, 10 → 20 → 40 → capped at 60 min, and returns to the base 10 min once a `'lan'`
// stop is not followed by a restart inside the window. All timing is the injected `now()`.
//
// Everything is injectable (`now`, `setInterval`/`clearInterval`, `assignment`, `probeReader`,
// `lanReader`, `dialer`) so the unit test drives the whole rule set with fake time and NO socket: the
// module never constructs a WebSocket itself. The default dialer (createPoolDialer below) is the one
// production implementation, built on the UNCHANGED lib/reach-dialer.js.
//
// Wiring: `start()`/`stop()` are called from the server boot (see `lib/pool-uplink-boot.js` for the exact site).
//
// OWNER CONTROL: `suspend(ms)` closes the
// standing loop NOW and holds re-dialling off for a bounded window; `resume()` ends that hold and dials
// at once (when armed). Neither touches the tick's arming, the listeners or the coordinator — a drop is
// local and reversible, exactly what a drop-and-relink needs in place of
// booting out an ssh forward. See lib/api/machine-uplink-control.js for the HTTP route.
//
// Leaf-ish module: node built-ins, lib/env-flags.js, lib/reach-dialer.js and (lazily) the pool /
// instance-manifest accessors. It must never require ctm-relay/ or lib/relay-*.

const { boolFlag, registerFlag } = require('./env-flags');
// The link-row announce dial's default transport is `meshFetch` — the global `fetch`
// with no active env proxy (today's behaviour), `directFetch` once one is, so a member dial is never
// hairpinned through a user's proxy.
const { meshFetch } = require('@memda/shared/network/egress-proxy');

const FLAG = 'CTM_POOL_UPLINK';
const TICK_MS = 30_000;
// The identity this machine's OWN uplink dial loop marks its h2c ingress with (lib/reach-dialer.js
// hands `linkId`/`grantId` to lib/reach-ingress.js `serveLink`). It is a LOCAL process mark — nothing
// the peer sends can set it — so lib/auth-context.js reads the link kind from it (a request on this
// mark arrived over THIS machine's pool uplink) without trusting any header or credential shape.
const { POOL_LINK_ID } = require('./reach-ingress');
// The rule's "2 consecutive 30 s ticks", as one constant so the two directions can never
// drift apart.
const CONSECUTIVE_TICKS = 2;
// Rev 4: the flap window that follows a `'lan'` stop — a restart from the unreachable
// rule inside it is a flap and holds the LAN stop rule off for LAN_STOP_HOLD_MS, doubling per repeat
// up to LAN_STOP_HOLD_MAX_MS (10, 20, 40, then 60 min).
const LAN_STOP_HOLD_MS = 10 * 60_000;
const LAN_STOP_HOLD_MAX_MS = 60 * 60_000;
const { SUSPEND_DEFAULT_MS, SUSPEND_MAX_MS, createSuspension, bindSuspendControls } = require('./pool-uplink-suspend'); // Owner drop hold
// the relay-EDGE refusal reader (`safeRelayEdge`) — a pure leaf with no requires of its own, so this adds
// no boot-order edge (and this module must not require lib/pool-uplink-boot.js, which would close a cycle).
const { safeRelayEdge } = require('./relay-edge-refusal');

registerFlag(FLAG, {
  kind: 'bool',
  default: true,
  desc: 'An away pool member dials OUT to its coordinator and carries the full machine plane over that uplink, so it needs no ssh forward and no inbound port; 0 starts no uplink at all',
});

/** Default ON in source (`!== '0'`) — never via plist/.env. */
function isEnabled() {
  return boolFlag(FLAG, true);
}

function _string(value, max = 300) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _urls(list) {
  return (Array.isArray(list) ? list : []).map((url) => _string(url, 1000)).filter(Boolean);
}

/**
 * The ORIGIN of a dial url — scheme + host + port only, never a path, a query or a
 * token. An unparsable url names no origin (`''`), never a throw.
 */
function _originOf(url) {
  try {
    return new URL(String(url)).origin;
  } catch {
    return ''; // expected: an unparsable url names no origin
  }
}

/**
 * Does the injected dialer still own a live loop? The dialer is the only authority on its own
 * loop's life (lib/reach-dialer.js ends one when an attach is refused), and an owner that cannot
 * answer — the earlier `{start, stop}` contract — is never second-guessed: no reader means "yes".
 */
function _dialerLiveOf(dialer) {
  if (!dialer || typeof dialer.isLive !== 'function') return true;
  try {
    return dialer.isLive() === true;
  } catch {
    return true; // expected: a reader fault never drops an uplink that may well be live
  }
}

/**
 * Does the standing loop have a LIVE ATTACH, as far as its owner reports?
 * A `connected` row is a link that exists; `connecting`/`waiting` is a loop still trying. An owner
 * that cannot answer — no `status()`, or one that throws — is never second-guessed: "maybe linked" is
 * the safe direction here, exactly as "maybe live" is for `_dialerLiveOf()` above, because the answer
 * only ever decides whether a standing loop may be re-aimed.
 */
function _dialerConnectedOf(dialer) {
  if (!dialer || typeof dialer.status !== 'function') return true; // unknowable ⇒ never re-aim on it
  try {
    const rows = dialer.status();
    return Array.isArray(rows) && rows.some((row) => row && row.state === 'connected');
  } catch {
    return true; // expected: a reader fault never interrupts a loop that may well be linked
  }
}

/** Why the link we had is gone — the dialer's own last error for the stopped row, else socket_closed. */
function _linkCloseReasonOf(dialer) {
  if (!dialer || typeof dialer.status !== 'function') return 'socket_closed';
  try {
    const rows = dialer.status();
    const row = Array.isArray(rows) ? rows[0] : null;
    const code = row && row.lastErrorCode ? String(row.lastErrorCode) : '';
    return code || (row && row.lastError ? String(row.lastError) : '') || 'socket_closed';
  } catch {
    return 'socket_closed'; // expected: a reader fault still names a close
  }
}

/** The factory's injected readers and seams, each with its default (see createPoolUplink's @param list). */
function _resolveUplinkDeps(deps) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setIntervalFn = typeof deps.setInterval === 'function' ? deps.setInterval : setInterval;
  const clearIntervalFn = typeof deps.clearInterval === 'function' ? deps.clearInterval : clearInterval;
  // The ONE-shot timer the owner's hold-end arms, separate from the 30 s tick interval. Injected
  // so a unit test drives the hold's expiry without sleeping; production gets the real `setTimeout`.
  const setTimeoutFn = typeof deps.setTimeout === 'function' ? deps.setTimeout : setTimeout;
  const clearTimeoutFn = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : clearTimeout;
  const logger = deps.logger || null;
  const dialer = deps.dialer || null;
  const assignment = typeof deps.assignment === 'function' ? deps.assignment : () => null;
  const probeReader = typeof deps.probeReader === 'function' ? deps.probeReader : () => null;
  // "Can this member reach any coordinator LAN url?" — an UNKNOWN answer is `true` (assume the fast
  // path works), so a missing/degraded reader can never force a dial on its own: the probe reader is
  // the primary signal, and the dialer itself walks LAN-first anyway.
  const lanReader = typeof deps.lanReader === 'function' ? deps.lanReader : () => true;
  const enabledReader = typeof deps.enabled === 'boolean' ? () => deps.enabled : isEnabled;
  // The plan's candidate KINDS, read per tick and named in the one-line-per-change
  // log. A reader of its own (NOT a key on `assignment()`), so the assignment object's exact shape stays
  // a contract other callers pin; no reader (or an empty answer) simply omits the key.
  const kindsReader = typeof deps.candidateKinds === 'function' ? deps.candidateKinds : () => null;
  // Is the outbound-only
  // policy in force? An outbound-only member's uplink is its ONLY reach path, so it dials at once and is
  // never stopped by LAN reach. Lazily required so this module stays leaf-ish (built-ins, env-flags,
  // reach-dialer and the pool/manifest accessors — see the header); injected for the unit test.
  const outboundOnlyReader = typeof deps.outboundOnly === 'function' ? deps.outboundOnly
    : () => require('./outbound-only').outboundOnlyInForce();
  // the relay-EDGE refusal verdict, read per status() call. A reader of its own (like `candidateKinds`),
  // because the boot wiring is the ONE place that holds the per-origin proof verdicts — this module must
  // not require lib/pool-uplink-boot.js (that would close a cycle). No reader (or a fault) means "no
  // refusal known", the safe direction: a status read never fabricates the relay refusing.
  const relayEdgeReader = typeof deps.relayEdge === 'function' ? deps.relayEdge : () => null;

  return { now, setIntervalFn, clearIntervalFn, setTimeoutFn, clearTimeoutFn, logger, dialer, assignment, probeReader, lanReader, enabledReader, kindsReader, outboundOnlyReader, relayEdgeReader };
}

/**
 * ONE unref'd one-shot timer for the owner's hold END, module-scope so `createPoolUplink` stays
 * under the function-size limit. `arm(until)` moves it to the window end (a second drop re-arms), and
 * `disarm()` cancels it (`resume()`/`stop()`). `onEnd` runs `tick()` there, so the uplink re-decides the
 * instant a hold expires instead of waiting up to TICK_MS (live: a 20 s drop re-dialled ~22 s late).
 * `until` is the CLAMPED wall time, so a bogus hold can never arm a 0 ms (dial-instantly) timer.
 */
function makeHoldEndTimer({ setTimeoutFn, clearTimeoutFn, now, onEnd }) {
  let timer = null;
  return {
    arm(until) {
      this.disarm();
      const delay = Math.max(0, (Number(until) || 0) - (Number(now()) || 0));
      try {
        timer = setTimeoutFn(() => { timer = null; onEnd(); }, delay);
        if (timer && typeof timer.unref === 'function') timer.unref();
      } catch {
        timer = null; // expected: a timer fault never breaks the drop — the 30 s tick still re-decides
      }
    },
    disarm() {
      if (timer === null) return;
      const handle = timer;
      timer = null;
      try { clearTimeoutFn(handle); } catch { /* expected: an already-fired timer */ }
    },
  };
}

/**
 * The tick loop's state machine, over injected readers and one injected dialer.
 *
 * @param {object} deps
 * @param {() => ({coordinatorId?: string, selfId?: string, urls?: string[]}|null)} [deps.assignment]
 *        the pool assignment + the coordinator's own address list (`selfUrls()` order: LAN first,
 *        then the public origin).
 * @param {() => ({reachable?: boolean, lan?: boolean}|null)} [deps.probeReader]
 *        rev 4: does the coordinator hold a control link to THIS member — read from this
 *        member's OWN hub map. `null` is UNKNOWN (a boot grace), never "unreachable". `lan` is always
 *        false under rev 4; the pre-rev-4 `{reachable: true, lan: true}` shape is still honoured.
 * @param {() => boolean} [deps.lanReader]
 *        can this member reach ANY coordinator LAN url right now (the second start condition, and —
 *        with 2 consecutive ticks while dialling — the rev 4 stop rule, subject to the flap hold).
 * @param {{start: Function, stop: Function, isLive?: Function, status?: Function}} [deps.dialer]
 *        the (idempotent) dial loop owner. `start({urls, coordinatorId})` and `stop()`; `isLive()`
 *        (optional) answers whether its loop still stands — a loop that ended on its own (a refused
 *        attach) drops the uplink back to not-dialing instead of leaving `dialing` stuck true.
 * @param {() => number} [deps.now]
 * @param {() => string[]|null} [deps.candidateKinds]
 *        The plan's candidate KINDS (`['lan'|'row'|'relay'|'alias'|'loopback']`), read per tick
 *        and named in the one-line-per-change log; a missing/empty answer omits the key. A reader of
 *        its own so `assignment()`'s object shape stays a pinned contract.
 * @param {Function} [deps.setInterval] [deps.clearInterval]
 * @param {{info?: Function, warn?: Function}} [deps.logger]
 *        Receives ONE line per state change (the boot wiring passes a console logger; with no
 *        logger the module is silent, which is exactly how the earlier zero-line regression happened).
 * @param {() => boolean} [deps.outboundOnly]
 *        Is the outbound-only policy in force (lib/outbound-only.js by default)? When it
 *        answers true the uplink dials on the first tick and the LAN-stop rule/flap hold are skipped.
 * @param {boolean} [deps.enabled]  the flag, resolved once per tick by default.
 */
function createPoolUplink(deps = {}) {
  const { now, setIntervalFn, clearIntervalFn, setTimeoutFn, clearTimeoutFn, logger, dialer, assignment, probeReader, lanReader, enabledReader, kindsReader, outboundOnlyReader, relayEdgeReader } = _resolveUplinkDeps(deps);

  let timer = null;
  let armed = false;
  let dialing = false;
  let state = 'idle';
  let lastError = '';
  let coordinatorId = '';
  let hasCoordinator = false; // "this box is a member" — survives a drop (the route's 409 no_uplink reads it)
  const hold = createSuspension(now); // The owner's drop window
  let urls = [];
  // The list the STANDING loop was actually started on. `urls` above is the
  // plan's last reading and is also set while nothing is dialled, so it cannot answer "is the loop on
  // the list the plan now names?" — this can.
  let dialedUrls = [];
  let unreachableTicks = 0;
  let lanTicks = 0;
  // Rev 4: the lanReader stop counter — live only while dialling — and the flap hold. The hold
  // is a timestamp window, so a clock that stalls simply holds the rule off longer, never shorter.
  let dialLanTicks = 0;
  let lastLanStopAt = 0;
  let lanStopRepeats = 0;
  let lanStopHoldMs = LAN_STOP_HOLD_MS;
  let lanStopHoldUntil = 0;
  let since = 0;
  // This module had ZERO log lines in
  // production because the boot wiring passed no `logger` — a member could dial a dead loopback forward
  // for days with nothing on the box's own log. One line per STATE CHANGE, deduped by `lastLoggedKey`
  // (the state, the error and the list the standing loop is on), so a repeated identical tick is silent.
  // `candidateKinds` is the plan's own kind list when the wiring's reader answers one (never a url: a
  // url can carry a query, a header or a token, and none of those may reach a log line).
  let candidateKinds = null;
  // Kept across `_settle` (which clears `coordinatorId`) so a stop line can still name the coordinator
  // it was for; never used for rules, only for the log meta.
  let lastCoordinatorId = '';
  let lastLoggedKey = null;
  // Set by `_redial` for the tick that re-aims a standing loop, so the ONE line that tick emits says so.
  let reaimedThisTick = false;

  /** Is a flap hold currently suspending the LAN stop rule? */
  function _held() {
    return lanStopHoldUntil > (Number(now()) || 0);
  }

  /**
   * Is the outbound-only policy in force? A reader fault is "not in force" — it can only ever
   * make the uplink behave like a normal member, never silently hold a loop it should not.
   */
  function _outboundOnly() {
    try {
      return outboundOnlyReader() === true;
    } catch {
      // expected: an unreadable policy is "not in force" — the normal rules then decide
      return false;
    }
  }

  /** A `'lan'` settle from EITHER stop path: record when, and end any hold the previous episode had. */
  function _lanStop() {
    lastLanStopAt = Number(now()) || 0;
    lanStopHoldUntil = 0;
    return _settle('lan');
  }

  /**
   * Hysteresis, evaluated at the moment a restart comes from the UNREACHABLE rule: a restart
   * inside LAN_STOP_HOLD_MS of a `'lan'` stop is the same episode, so the LAN stop rule is held off
   * for a doubling window; a restart outside it ends the episode and returns the hold to the base.
   */
  function _noteRepeatRestart() {
    if (!lastLanStopAt) return;
    const at = Number(now()) || 0;
    if (at - lastLanStopAt > LAN_STOP_HOLD_MS) {
      lanStopRepeats = 0;
      lanStopHoldMs = LAN_STOP_HOLD_MS;
      lanStopHoldUntil = 0;
      return;
    }
    lanStopRepeats = Math.min(lanStopRepeats + 1, 8);
    lanStopHoldMs = Math.min(LAN_STOP_HOLD_MS * (2 ** (lanStopRepeats - 1)), LAN_STOP_HOLD_MAX_MS);
    lanStopHoldUntil = at + lanStopHoldMs;
    // The flap hold is NOT a state change, so it gets no line of its own — `status()` reports
    // `lanStopHoldMs` / `lanStopHoldUntil` / `lanStopRepeats`, and the tick's ONE line names the state.
  }

  function _log(level, message, meta) {
    if (!logger || typeof logger[level] !== 'function') return;
    try {
      logger[level](message, meta);
    } catch { /* expected: a logging fault never breaks the loop */ }
  }

  /** The plan's candidate KINDS from the wiring's reader (`['lan'|'row'|'relay'|'alias'|…]`), else null. */
  function _kinds() {
    let list = null;
    try {
      list = kindsReader();
    } catch {
      return null; // expected: an unreadable kind list omits the key, never breaks the tick
    }
    if (!Array.isArray(list)) return null;
    const out = list.map((kind) => _string(kind, 40)).filter(Boolean).slice(0, 8);
    return out.length ? out : null;
  }

  /** The signature of one observable state — the state, the error, and the loop's own dial list. */
  function _logKey() {
    return `${state}|${lastError}|${_urls(dialedUrls).join(' ')}`;
  }

  /** The meta of one state-change line — coordinatorId, state, candidate kinds, lastError. */
  function _changeMeta() {
    const meta = { coordinatorId: coordinatorId || lastCoordinatorId, state };
    if (candidateKinds && candidateKinds.length) meta.candidateKinds = candidateKinds.slice();
    if (lastError) meta.lastError = lastError;
    return meta;
  }

  /** The one message that describes the state this tick settled on. */
  function _changeMessage() {
    switch (state) {
      case 'dialing':
        return reaimedThisTick
          ? '[pool-uplink] dial list changed — redialing'
          : '[pool-uplink] dialing the coordinator';
      case 'dial_failed': return '[pool-uplink] dial failed';
      case 'no_dialer': return '[pool-uplink] no dialer — the uplink cannot dial';
      case 'lan': return '[pool-uplink] stopping — the member and the coordinator share a LAN path';
      case 'waiting':
        return lastError
          ? '[pool-uplink] the dial loop ended without a link — re-deciding'
          : '[pool-uplink] waiting for a start rule to fire';
      case 'disabled': return '[pool-uplink] the flag is off — no uplink';
      case 'suspended': return '[pool-uplink] suspended — the owner dropped the uplink';
      case 'no_coordinator': return '[pool-uplink] no coordinator in this pool assignment';
      case 'no_url': return '[pool-uplink] the coordinator row names no dialable url';
      case 'stopped': return '[pool-uplink] stopped';
      default: return `[pool-uplink] ${state}`;
    }
  }

  /** Exactly ONE line per state change; an unchanged tick (same state, error and list) is silent. */
  function _logChange() {
    if (!logger) return;
    const key = _logKey();
    if (key === lastLoggedKey) return;
    lastLoggedKey = key;
    _log(state === 'dial_failed' || state === 'no_dialer' ? 'warn' : 'info', _changeMessage(), _changeMeta());
  }

  /** Stop the dial loop and forget every counter — a machine with no coordinator holds no state. */
  function _settle(nextState) {
    const wasDialing = dialing;
    dialing = false;
    unreachableTicks = 0;
    lanTicks = 0;
    dialLanTicks = 0;
    lastCoordinatorId = coordinatorId || lastCoordinatorId; // The stop line still names it
    coordinatorId = '';
    urls = [];
    dialedUrls = []; // no loop, no list: a later start is a fresh comparison, never a stale one
    state = nextState;
    if (wasDialing && dialer && typeof dialer.stop === 'function') {
      try {
        dialer.stop();
      } catch (error) {
        // No separate line — the tick's ONE state-change line carries this in its `lastError`.
        lastError = `stop_failed:${(error && error.message) || 'unknown'}`;
      }
    }
    return state;
  }

  // The owner's drop/relink control (lib/pool-uplink-suspend.js); the loop stop is this closure's own.
  function _dropLoopNow() {
    const wasDialing = dialing;
    dialing = false;
    unreachableTicks = lanTicks = dialLanTicks = 0;
    if (wasDialing && dialer && typeof dialer.stop === 'function') {
      try { dialer.stop(); } catch (error) { lastError = `stop_failed:${(error && error.message) || 'unknown'}`; }
    }
  }
  // The hold's END timer. `suspend(ms)` arms it, `resume()`/`stop()` cancel it, and a second
  // drop moves it — so a dropped uplink re-decides the moment its hold expires (~3 s) instead of waiting
  // up to TICK_MS for the next tick. `tick()` at expiry is enough for BOTH rules: an outbound-only member
  // dials at once through its own branch, and a normal member re-runs its rules at the same instant.
  const holdEnd = makeHoldEndTimer({ setTimeoutFn, clearTimeoutFn, now, onEnd: () => tick() });
  const { suspend, resume } = bindSuspendControls({ hold, dropLoop: _dropLoopNow, setState: (v) => { state = v; }, logChange: () => _logChange(), isArmed: () => armed, tick: () => tick(), armHoldEnd: (until) => holdEnd.arm(until), disarmHoldEnd: () => holdEnd.disarm() });

  /** Is the plan's list different — in ORDER, not just in content — from the one the loop is on? */
  function _dialListChanged(list) {
    const next = _urls(list);
    const current = _urls(dialedUrls);
    if (next.length !== current.length) return true;
    return next.some((url, index) => url !== current[index]);
  }

  /**
   * Stop the standing loop and start it again on `plan.urls`, ONCE.
   *
   * `dialedUrls` moves with the start below, so the next tick's comparison is equal and the same change
   * is never re-applied. The caller is responsible for the "nothing links this loop yet" precondition
   * (see the tick): a LINKED uplink never reaches this function.
   */
  function _redial(plan) {
    const to = _urls(plan.urls);
    // No line here — this tick's ONE state-change line is emitted by `tick()` and says "redialing"
    // (the URL LIST moved, which `_logKey()` folds into the signature). A stop fault rides `lastError`.
    reaimedThisTick = true;
    try {
      if (dialer && typeof dialer.stop === 'function') dialer.stop();
    } catch (error) {
      lastError = `stop_failed:${(error && error.message) || 'unknown'}`;
    }
    dialing = false;
    return _startDial({ coordinatorId: plan.coordinatorId, urls: to, reason: _string(plan.reason, 60) || 'dial_list_changed' });
  }

  function _startDial(plan) {
    coordinatorId = plan.coordinatorId;
    urls = plan.urls;
    const reason = _string(plan.reason, 60) || 'tick';
    if (dialing) return 'dialing'; // idempotent: a live uplink is never re-dialled by a tick
    if (!dialer || typeof dialer.start !== 'function') {
      state = 'no_dialer';
      lastError = 'no_dialer';
      return state;
    }
    dialing = true;
    since = Number(now()) || 0;
    state = 'dialing';
    lastError = '';
    // EVERY dial attempt is logged, naming the origin it will try first and WHY. Origin
    // only — never a path, a query or a token. `_logChange()` still owns the state-change line.
    _log('info', `[pool-uplink] dial attempt url=${_originOf(urls[0])} reason=${reason}`, { coordinatorId, url: _originOf(urls[0]), reason });
    try {
      dialer.start({ urls: urls.slice(), coordinatorId, reason });
      dialedUrls = urls.slice(); // the list THIS loop is on — what a later tick compares against
    } catch (error) {
      dialing = false;
      state = 'dial_failed';
      lastError = (error && error.message) || 'dial_failed';
    }
    return state;
  }

  /**
   * Force a FRESH dial now, whatever
   * the `dialing` latch believes. A candidate that becomes PROVEN while the uplink is not linked must
   * re-dial at once — the latch (`_startDial`) plus a standing backoff loop would otherwise swallow it
   * and the member would stay dark until a CTM boot. The caller names
   * the reason ('proof_proven', 'link_change').
   *
   * Refused (returns the reason, dials nothing) when: not armed ('idle'), the owner dropped the uplink
   * ('suspended'), no coordinator ('no_coordinator') or no dialable url ('no_url'). An ALREADY LINKED
   * loop is never restarted ('linked') — a proof landing must not tear down a working link. A member
   * under the NORMAL rules with no standing loop ('waiting') is left to the rules: a proof changes WHEN
   * the plan is read, never WHICH rule fires.
   */
  function redial(reason = 'redial') {
    if (!armed) return 'idle';
    if (hold.isSuspended()) return 'suspended';
    let plan = null;
    try {
      plan = assignment() || null;
    } catch {
      plan = null; // expected: an unreadable plan dials nothing
    }
    const coordinator = _string(plan && plan.coordinatorId, 160);
    const self = _string(plan && plan.selfId, 160);
    if (!coordinator || (self && coordinator === self)) return 'no_coordinator';
    const list = hold.filterUrls(_urls(plan && plan.urls), _kinds());
    if (!list.length) return 'no_url';
    if (_dialerConnectedOf(dialer)) return 'linked'; // a live attach is never torn down by a proof
    // A member under the normal (non-outbound) rules with no standing loop: the rules decide whether to
    // dial at all — a proof changes WHEN the plan is read, never WHICH rule fires.
    if (!dialing && !_outboundOnly()) return 'waiting';
    // The case is a STALE loop backing off (or a loop the dialer ended), which the latch would otherwise
    // swallow; a FRESH dial is emitted every time. There is deliberately NO time window here: a redial is
    // called off the tick by a PROOF/wake event, and the tick that nudged the plan must not be asked to
    // dial a second time (that churn is owned by `_onVerdict`/`_onLinkChange`, which call this ONCE).
    reaimedThisTick = false;
    if (dialing && dialer && typeof dialer.stop === 'function') {
      try {
        dialer.stop();
      } catch (error) {
        lastError = `stop_failed:${(error && error.message) || 'unknown'}`;
      }
    }
    dialing = false;
    coordinatorId = coordinator;
    urls = list;
    const out = _startDial({ coordinatorId: coordinator, urls: list, reason: _string(reason, 60) || 'redial' });
    _noteLinkState();
    _logChange();
    return out;
  }

  /**
   * ONE tick, wrapped so the tick emits exactly ONE line when the state it settles on is
   * not the one it last reported. `_tick()` below is the rule machine; this wrapper owns the logging.
   *
   * @returns {string} whatever `_tick()` returns — the state after this tick.
   */
  function tick() {
    reaimedThisTick = false;
    const result = _tick();
    _noteLinkState();
    _logChange();
    return result;
  }

  // Did the dialer report a connected row the last time we looked? The transition true→false is a
  // link close, and the dialer's own last error names its reason.
  let linkUp = false;

  /**
   * Log a link we HAD that is now gone, and name why. The dialer is the authority on its own socket;
   * the uplink only reports the transition it observes (`redial()` reports its own attempt line instead).
   */
  function _noteLinkState() {
    const connected = _dialerConnectedOf(dialer);
    if (linkUp && !connected) {
      _log('warn', `[pool-uplink] link closed reason=${_string(_linkCloseReasonOf(dialer), 60) || 'socket_closed'}`, { coordinatorId: coordinatorId || lastCoordinatorId });
    }
    linkUp = connected;
  }

  /**
   * ONE tick's rules. The stop rule is evaluated before the start rule on purpose: reaching
   * the coordinator over its LAN url — from either the probe (pre-rev-4) or this member's own reader —
   * wins the tick even while the unreachable counter is still warm.
   *
   * @returns {string} the state after this tick — `'disabled'|'no_coordinator'|'no_url'|'lan'` when
   *                   nothing is dialled, `'dialing'` while it is, `'idle'` while the rules wait.
   */
  function _tick() {
    candidateKinds = null; // re-read per tick — a plan with no kinds reports none
    if (enabledReader() !== true) return _settle('disabled'); // No flag, no uplink
    // Dropped by the owner: dial nothing, hold no loop, do not re-read the plan.
    if (hold.isSuspended()) { if (dialing) _dropLoopNow(); return (state = 'suspended'); }
    let plan = null;
    try {
      plan = assignment() || null;
    } catch {
      plan = null; // expected: an unreadable assignment is "no coordinator", never a throw
    }
    // The plan's own candidate kinds, when the wiring names them (never a url — see _kinds).
    candidateKinds = _kinds();
    const coordinator = _string(plan && plan.coordinatorId, 160);
    const self = _string(plan && plan.selfId, 160);
    hasCoordinator = !(!coordinator || (self && coordinator === self)); // "this box is a member"
    if (!hasCoordinator) return _settle('no_coordinator');
    hasCoordinator = true;
    const list = hold.filterUrls(_urls(plan && plan.urls), candidateKinds);
    if (!list.length) return _settle('no_url');

    // A dial loop can end on its own — a refused attach (lib/reach-dialer.js `_onUnexpectedResponse`
    // marks the record orphaned and drops the loop) — and `dialing` must never outlive it: while it is
    // stuck true no rule can start a new loop, and this box reports a link it never had. Drop to
    // not-dialing and fall through, so THIS tick's rules decide again; the 30 s tick is the pacing (no
    // second timer, no busy retry). This IS a state change (`dialing` → `waiting`), so the tick's
    // ONE line carries it (`lastError: 'attach_refused'`) — no separate line here.
    if (dialing && !_dialerLiveOf(dialer)) {
      dialing = false;
      state = 'waiting'; // `state` must not keep claiming a link either — a later rule re-decides below
      lastError = 'attach_refused';
    }

    // A REFUSED announce (the coordinator 401'd `POST /api/reach/links`) must retry —
    // the dialer's memo stays '' until the row is ACCEPTED, and nothing else would re-issue the call
    // while the loop stands (`_startDial` is latched off). `dialer.start` is idempotent (the reach dialer
    // leaves a standing loop alone) and re-announces; no dial-attempt line is emitted for a mere retry.
    if (dialing && dialer && typeof dialer.start === 'function' && _announceRefused()) {
      try {
        dialer.start({ urls: list.slice(), coordinatorId: coordinator, reason: 'announce_retry' });
      } catch (error) {
        lastError = `announce_retry_failed:${(error && error.message) || 'unknown'}`;
      }
    }

    // An outbound-only
    // member's uplink is the ONLY way a peer reaches it, so "start always, once pooled" is its rule —
    // no 2-tick wait, and the LAN-stop rule and the rev-4 flap hold are NEVER evaluated (`_held()` is
    // not consulted; the counters below stay untouched). Placed after the coordinator/self/url checks
    // and the "dial loop ended on its own" reset, and BEFORE any probe read: the probe is irrelevant to
    // an outbound-only member. `_startDial` is idempotent, so a standing loop just keeps dialing.
    //
    // Review fix: the override must NOT return before the re-aim check. The plan's url
    // list can change one or more ticks AFTER the loop started — a verified relay/alias candidate
    // lands late, or a LAN pin drops and only the relay origin remains — and `_startDial` is idempotent,
    // so without the re-aim below an outbound-only member would keep dialing the stale list it first
    // dialled forever. Run the SAME re-aim rule the normal path runs (see the shared comment at the
    // normal-path check), minus the probe term: for an outbound-only member the probe is never read, so
    // "nothing links the loop yet" is the loop owner's own report alone (`_dialerConnectedOf(dialer)`). A LINKED
    // loop is never restarted. The LAN-stop rule and flap hold stay skipped in every branch here.
    if (_outboundOnly()) {
      if (dialing && !_dialerConnectedOf(dialer) && _dialListChanged(list)) {
        return _redial({ coordinatorId: coordinator, urls: list, reason: 'dial_list_changed' });
      }
      return _startDial({ coordinatorId: coordinator, urls: list, reason: 'outbound_only' });
    }

    let probe = null;
    try {
      probe = probeReader() || null;
    } catch {
      probe = null; // expected: an unreadable probe is "nothing observed", never a throw
    }
    // An UNKNOWN probe (no reading yet, or a degraded reader) concludes nothing: it must never count
    // as "unreachable", or every member — LAN members included — would dial an uplink after 2 ticks.
    if (!probe || typeof probe.reachable !== 'boolean') {
      unreachableTicks = 0;
      lanTicks = 0;
      dialLanTicks = 0;
      if (!dialing) { state = 'waiting'; coordinatorId = coordinator; urls = list; }
      return state;
    }
    const reachable = probe.reachable === true;
    const lan = reachable && !!probe.lan;
    if (lan) {
      lanTicks += 1;
      unreachableTicks = 0;
    } else if (!reachable) {
      unreachableTicks += 1;
      lanTicks = 0;
    } else {
      // Reachable, but not over the member's LAN url: neither counter accrues (nothing to conclude).
      unreachableTicks = 0;
      lanTicks = 0;
    }

    // The landed probe path, kept: the moment the coordinator sees this member on its LAN
    // url for two ticks, the uplink goes away — the fast path is never left sticky.
    if (lanTicks >= CONSECUTIVE_TICKS) {
      return _lanStop();
    }

    let lanOk = false;
    let lanKnown = true;
    try {
      lanOk = lanReader() === true;
    } catch {
      lanKnown = false; // expected: an unreadable LAN check never forces a dial on its own
    }
    // Rev 4: the stop decision is THIS member's own LAN reach of the coordinator — the one
    // signal a live uplink cannot mask — and only while dialling (nothing is dialled otherwise). An
    // active flap hold suspends it so an asymmetric member keeps its uplink instead of flapping.
    if (dialing && lanOk && !_held()) {
      dialLanTicks += 1;
      if (dialLanTicks >= CONSECUTIVE_TICKS) {
        return _lanStop();
      }
    } else {
      dialLanTicks = 0;
    }

    // A VERIFIED relay/alias candidate can appear one or more ticks AFTER
    // the loop was started — the identity proof runs off the tick — while `_startDial` is idempotent
    // for the whole life of a loop. Without this, the boot tick dials the stale list (the dead loopback
    // forward ALONE), every later tick hits `if (dialing) return 'dialing'`, and the alias the proof just
    // admitted is never dialled: the uplink never forms. So while the loop stands and NOTHING links it
    // yet — the coordinator holds no uplink link to this box (`reachable !== true`) and the loop's own
    // owner reports no live attach — re-aim it ONCE at the plan's current list.
    //
    // A LINKED loop is never restarted: either signal saying "linked" (`reachable === true`, or the loop
    // owner reporting a live attach) is enough to skip this. The check is deliberately placed AFTER the
    // two stop rules (a stop always wins the tick) and BEFORE the start rules, so a stale loop is
    // re-aimed instead of being handed back to `_startDial`'s idempotency guard. A stop-rule tick
    // returns above and never reaches here.
    if (dialing && reachable !== true && !_dialerConnectedOf(dialer) && _dialListChanged(list)) {
      return _redial({ coordinatorId: coordinator, urls: list, reason: 'dial_list_changed' });
    }

    if (unreachableTicks >= CONSECUTIVE_TICKS) {
      if (!dialing) _noteRepeatRestart(); // a FRESH start from the unreachable rule is what re-dials
      return _startDial({ coordinatorId: coordinator, urls: list, reason: 'unreachable' });
    }
    if (lanKnown && !lanOk) return _startDial({ coordinatorId: coordinator, urls: list, reason: 'lan_unknown' });
    // Neither rule has fired yet: hold whatever is dialling, and report why nothing changed.
    if (!dialing) {
      state = 'waiting';
      coordinatorId = coordinator;
      urls = list;
    }
    return state;
  }

  /** Arm the 30 s tick. Idempotent; the interval is unref'd so it never holds the process open. */
  function start() {
    if (armed) return false;
    armed = true;
    state = 'idle';
    tick();
    timer = setIntervalFn(() => { tick(); }, TICK_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return true;
  }

  /** Disarm the tick and stop the dial loop (a boot shutdown, or a test teardown). */
  function stop() {
    armed = false;
    holdEnd.disarm(); // A stopped uplink holds nothing — no hold-end tick may fire after this
    if (timer) {
      try {
        clearIntervalFn(timer);
      } catch { /* expected: an already-cleared timer */ }
      timer = null;
    }
    _settle('stopped');
    _logChange(); // A shutdown is a state change too — one line, and only if it changed
    return true;
  }

  /**
   * The dialer's own announce verdict — `{ announced, lastError, lastAnnounce }` — or
   * null when the dialer is absent/it does not report one (a test double). Never throws.
   */
  function _announceVerdict() {
    if (!dialer || typeof dialer.announceStatus !== 'function') return null;
    try {
      return dialer.announceStatus() || null;
    } catch {
      return null; // expected: a dialer that cannot answer never breaks the status object
    }
  }

  /**
   * The reach dialer's own loop rows, each carrying the
   * `lastErrorCode` of its current attempt. The dialer supplies it; naming it here keeps the field
   * present on every row this status object hands out. Never throws.
   */
  function _dialerRows(source) {
    try {
      const rows = source.status();
      if (!Array.isArray(rows)) return rows;
      return rows.map((row) => (row && typeof row === 'object'
        ? { ...row, lastErrorCode: row.lastErrorCode != null ? row.lastErrorCode : null }
        : row));
    } catch {
      return null; // expected: a dialer that cannot answer must not break the status object
    }
  }

  /** Did the dialer's last announce come back REFUSED (its memo is still empty)? */
  function _announceRefused() {
    const verdict = _announceVerdict();
    return !!(verdict && verdict.lastError === 'announce_refused' && !verdict.announced);
  }

  /** Diagnostics: what the rule currently believes. Never throws. */
  function status() {
    const announce = _announceVerdict();
    const rows = dialer && typeof dialer.status === 'function' ? _dialerRows(dialer) : null;
    // While a socket is CONNECTED, `since` is THAT socket's own connect time — a
    // reconnect inside the reach dialer must move it, where the uplink's own `since` (set once per
    // `_startDial`, and `_startDial` is latched off while `dialing`) never would.
    const liveRow = Array.isArray(rows) ? rows.find((row) => row && row.state === 'connected') : null;
    return {
      armed,
      state,
      coordinatorId,
      hasCoordinator, suspended: hold.isSuspended(), suspendedUntil: hold.until(), onlyKinds: hold.onlyKinds(), candidateKinds: candidateKinds ? candidateKinds.slice() : null,
      relayEdge: safeRelayEdge(relayEdgeReader), // the relay EDGE refusing new connections, else null (speaks for itself)
      urls: urls.slice(),
      unreachableTicks,
      lanTicks,
      dialLanTicks,
      // Rev 4: the flap hold — the wall time the LAN stop rule is suspended until, the window
      // in force, and how many consecutive repeats set it.
      lanStopHoldUntil,
      lanStopHoldMs,
      lanStopRepeats,
      // An announce the coordinator refused (the 401 on the relay ingress) is
      // named HERE — the uplink's own reason wins when it has one, and the dialer's announce verdict is
      // the fallback, so a refused announce is never invisible on the operator's status.
      lastError: lastError || (announce && announce.lastError) || '',
      since: liveRow ? Number(liveRow.since) || 0 : since,
      // The announce memo — '' until the coordinator ACCEPTED the row (so the next
      // tick re-announces), and the HTTP status ('error' when nothing answered) of the last attempt.
      announced: (announce && announce.announced) || '',
      lastAnnounce: (announce && announce.lastAnnounce) || null,
      // The reach dialer's rows, passed through with
      // `lastErrorCode` named explicitly so the outbound cause survives this hop even if
      // a future dialer row arrives without it.
      dialer: rows,
    };
  }

  return { start, stop, tick, redial, status, suspend, resume, setOnlyKinds: (kinds) => { const r = hold.setOnlyKinds(kinds); _dropLoopNow(); tick(); return r; }, isSuspended: hold.isSuspended, isRunning: () => armed, isDialing: () => dialing };
}

/**
 * The production dial loop: the reach transport, unchanged, carrying the POOL credential.
 *
 * Dialing is exactly the reach-dialer dance (lib/reach-dialer.js): a WebSocket to `<coordinator>/api/reach/attach`
 * with `Authorization: Bearer ctmpool1_…`, one h2c session inside it, LAN url first then the public
 * origin. The coordinator's link row is created FIRST, over `POST /api/reach/links` — that route
 * already keys on the pool credential (`auth.source === 'machine-pool'`) and stores the token it is
 * handed, which is what makes the row `kind: 'pool'` (lib/reach-links.js `linkKind`).
 *
 * @param {object} deps
 * @param {() => string} [deps.credential]  the current pool bearer (re-read per dial: rotation)
 * @param {() => string} [deps.selfId]      this member's instance id (the row's grantor)
 * @param {() => string} [deps.selfName]
 * @param {Function} [deps.fetchImpl]
 * @param {object} [deps.httpServer]        the listener the link's h2 CONNECT streams are served into
 * @param {object} [deps.reach]             the lib/reach-dialer.js deps (now/timers/ws seams), for tests
 * @param {(reason: string) => void} [deps.onLinkChange] the link-change observer forwarded to
 *        lib/reach-dialer.js. Injected by the boot wiring — this module never requires pool-uplink-boot
 *        (that would close a cycle).
 */
function createPoolDialer(deps = {}) {
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl
    : (typeof fetch === 'function' ? meshFetch : null);
  const credential = typeof deps.credential === 'function' ? deps.credential
    : () => _string(require('./machine-pool').getMachinePool().token(), 4096);
  // NO environment-derived default. The caller
  // (`lib/pool-uplink-boot.js`) passes `selfId: () => S.populationSelfInstanceId()`; building one from
  // `$HOSTNAME` here is exactly what filed every link under `ctm-unknown-host-3456` (a service manager
  // sets no HOSTNAME), so the placeholder is now refused rather than announced. `start()` is the guard.
  const selfId = typeof deps.selfId === 'function' ? deps.selfId : () => '';
  const selfName = typeof deps.selfName === 'function' ? deps.selfName : () => '';
  const httpServer = deps.httpServer || null;
  const logger = deps.logger || null;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();

  // One synthetic record is all lib/reach-dialer.js needs: its contract is "a record with an
  // attachToken and a url list". The uplink's credential is the POOL bearer, so the record carries it
  // and the coordinator resolves it with resolveSyncPeerToken (lib/reach-links.js `_verifyPoolAttach`).
  //
  // `attachHeaders` is the resolution half the coordinator reads. The attach must NAME the
  // peer (`x-ctm-sync-peer`, the coordinator's `_verifyPoolAttach` lookup) AND PROVE it — with
  // CTM_PEER_PROVEN_IDENTITY on (default) the resolved identity is the signature's `keyid`, so an
  // unsigned dial proves no peer id and, with two or more pool rows, is refused outright. It is a
  // GETTER, not a stored object, because lib/peer-sign.js mints a FRESH nonce per signature: a stored
  // set would replay one nonce on the second reconnect and the coordinator's replay cache would refuse
  // it. The covered components are the upgrade's method+path — a GET on the dialer's own ATTACH_PATH,
  // the same `GET /api/reach/attach` the coordinator's `req.method`/`req.url` carry for every base the
  // loop walks. The grant-style record below carries no `attachHeaders`, so its dial is unchanged.
  const record = {
    grantId: POOL_LINK_ID,
    attachToken: '',
    get attachHeaders() {
      const id = _string(selfId(), 160);
      if (!id) return null; // no usable id: an unsigned dial that still names nothing (see `start`'s guard)
      return require('./peer-sign').signOutboundPeerHeaders({
        method: 'GET',
        path: require('./reach-dialer').ATTACH_PATH,
        headers: { authorization: `Bearer ${record.attachToken}`, 'x-ctm-sync-peer': id },
      }).headers;
    },
    urls: [],
    createdAt: 0,
    expiresAt: null,
    revokedAt: null,
    orphanedAt: null,
  };
  const grants = {
    get: (grantId) => (String(grantId || '') === record.grantId ? record : null),
    list: () => [record],
    /**
     * lib/reach-dialer.js calls this when an attach is refused (401) and ends the loop. Marking
     * the record orphaned is what `isLive()` and the uplink's tick read; forgetting the announce memo is
     * what makes the next `start()` re-announce the row — the coordinator may have forgotten it, and a
     * fresh attach must be preceded by a fresh row. `start()` clears the mark, so it never survives into
     * a dial.
     */
    markOrphaned: () => {
      record.orphanedAt = now();
      announced = '';
    },
    flush: () => Promise.resolve(),
  };
  let dialer = null;
  let announced = '';
  // The verdict of the most recent announce attempt — `{ status, at }`, where `status` is
  // the last HTTP status the walk saw ('error' when no base answered at all). Only diagnostics; the
  // retry itself is driven by `announced` staying ''.
  let lastAnnounce = null;
  // Why this dialer last refused to start ('' when the last start was accepted). The uplink's
  // tick reads `isLive()`, never this; it exists so a wiring regression shows up as `no_self_id`
  // instead of a silently placeholder-named link. A second reason it can name: an announce
  // the coordinator REFUSED ('announce_refused').
  let lastError = '';

  function _reachDialer() {
    if (dialer) return dialer;
    const { createReachDialer } = require('./reach-dialer');
    dialer = createReachDialer({
      grants,
      httpServer,
      now,
      random: deps.random,
      setTimeout: deps.setTimeout,
      clearTimeout: deps.clearTimeout,
      WebSocketImpl: deps.WebSocketImpl,
      createWebSocketStream: deps.createWebSocketStream,
      serveLink: deps.serveLink,
      // The link-watch seams the
      // reach dialer already accepts — the interval owner and the interface reader. Injected only by a
      // test that drives the watch tick by hand; production passes none and the reach dialer falls back
      // to the real `setInterval`/`os.networkInterfaces()`. Passing them through here is what lets an
      // end-to-end test fire a `network_change` through the REAL monitor into the boot's `onLinkChange`.
      setIntervalImpl: deps.setIntervalImpl,
      clearIntervalImpl: deps.clearIntervalImpl,
      interfaces: deps.interfaces,
      wakeTickMs: deps.wakeTickMs,
      wakeGapMs: deps.wakeGapMs,
      // Forward the owner's link-change
      // observer into the reach dialer. It is INJECTED by the boot wiring (`lib/pool-uplink-boot.js`
      // passes the closure that clears this coordinator's transport-class proof failures and re-reads the
      // plan), never required here — a require of pool-uplink-boot from this module would close a cycle
      // (the boot requires this one).
      onLinkChange: deps.onLinkChange,
      // While the caller reports a candidate PROVEN (the boot wiring's own verdict map), the
      // reach dialer's reconnect ladder is capped at a few seconds — a proven origin must be retried
      // promptly, not once a minute. The reader is optional; a dialer built without it is unchanged.
      maxBackoffMs: typeof deps.provenBackoff === 'function'
        ? () => (deps.provenBackoff() === true ? require('./reach-dialer').PROVEN_BACKOFF_MAX_MS : undefined)
        : undefined,
      logger,
    });
    return dialer;
  }

  /** POST the link row to the coordinator. Idempotent: `create()` replaces the row for one grantor. */
  async function _announce(urls, token, id, name) {
    if (!fetchImpl) return false;
    for (const base of urls) {
      try {
        const announceUrl = `${String(base).replace(/\/+$/, '')}/api/reach/links`;
        // Carry this
        // box's stable uuid to the coordinator on the ONE payload it already authenticates — the
        // peer-signed announce. The coordinator files it under the AUTHENTICATED peer id (its handler
        // reads `auth.peerInstanceId`, never a body field), so a forged `grantorInstanceId` in this body
        // cannot move the uuid to another instance. `boxUuidDeclaration()` is `{}` when
        // `MEMDA_BOX_DB_REPLICA=0` (the earlier body, byte for byte) or before this box has minted one;
        // the spread keeps the signature below over the EXACT bytes sent.
        const announceBody = JSON.stringify({
          grantorInstanceId: id, grantorName: name, grantToken: token,
          ...require('./machine-self').boxUuidDeclaration(),
        });
        // This announce dials `meshFetch` directly (not lib/peer-transport.js's
        // seam), so the pool-bearer request is signed here, over its exact method/path/bytes.
        const signedHeaders = require('./peer-sign').signOutboundPeerHeaders({
          url: announceUrl,
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'x-ctm-sync-peer': id },
          body: announceBody,
        }).headers;
        const response = await fetchImpl(announceUrl, {
          method: 'POST',
          headers: {
            ...signedHeaders,
            'content-type': 'application/json',
          },
          body: announceBody,
        });
        // The walk's last word — the HTTP status of this base, or 'error' when the
        // response carried none (a fetch that resolved without a status). `status()` reports it.
        lastAnnounce = { status: response && response.status ? response.status : 'error', at: now() };
        if (response && response.status === 200) return true;
      } catch {
        // expected: this address did not answer — the walk continues (the dial loop does the same)
        lastAnnounce = { status: 'error', at: now() };
      }
    }
    return false;
  }

  /**
   * Start (or re-aim) the dial loop at the coordinator's url list. Idempotent while a loop is live —
   * `lib/reach-dialer.js` walks LAN-then-relay itself, and a second dial would open a second link.
   */
  function start({ urls = [], coordinatorId = '' } = {}) {
    const token = credential();
    if (!token) return false;
    const list = _urls(urls);
    if (!list.length) return false;
    // The uplink's identity is REQUIRED and must not be the env placeholder. With no usable id
    // this dialer announces nothing and opens no socket — a wiring regression is named, never hidden
    // behind a link filed under `ctm-unknown-host-3456`. `lastError` is cleared on an accepted
    // start so a fixed wiring dials on the next tick.
    const id = _string(selfId(), 160);
    if (!id || /^ctm-unknown-host-/.test(id)) {
      lastError = 'no_self_id';
      return false;
    }
    lastError = '';
    record.attachToken = token;
    record.urls = list;
    // The ATTACH headers (the peer id AND its RFC 9421 signature) are produced by the
    // `record.attachHeaders` getter on every dial — never stored here — so each reconnect carries a
    // fresh nonce. See the record literal above.
    // A start is always a FRESH attempt: the mark a refused attach left behind (markOrphaned, read by
    // lib/reach-dialer.js `_dialable`) is cleared here, never carried into the dial.
    record.orphanedAt = null;
    // The announce is fire-and-forget: the dial loop below retries, and an announce that lands late
    // still leaves a usable link (lib/reach-links.js `create` replaces the row for this grantor).
    //
    // `announced` is the "the coordinator has this row" memo, so it is set
    // only once the announce RESOLVED TRUE. Setting it before the promise settled (the earlier
    // placement) memoised a REFUSAL too: over the relay the ingress answers 401 and the member
    // sat link-less, unretried, until `stop()` cleared the memo. On a refusal the memo stays '' — so
    // the next tick's `start()` announces again — and `lastError` names it for `announceStatus()`.
    if (id !== announced) {
      Promise.resolve(_announce(list, token, id, selfName())).then((ok) => {
        if (ok) {
          announced = id;
          lastError = '';
          return;
        }
        announced = '';
        lastError = 'announce_refused';
        if (logger && typeof logger.warn === 'function') logger.warn('[pool-uplink] coordinator link announce failed');
      }, () => { /* expected: announce diagnostics never reject into the caller */ });
    }
    return _reachDialer().start();
  }

  function stop() {
    if (!dialer) return true;
    dialer.stop();
    announced = '';
    return true;
  }

  /**
   * Does a dial loop still stand? False once the loop ended on its own — a refused attach
   * (lib/reach-dialer.js `_onUnexpectedResponse` → `_endLoop(..., 'orphaned', ...)`) drops the loop
   * out of its map, and that absence IS the answer. The uplink's tick reads this so its `dialing`
   * flag can never outlive the loop it describes.
   */
  function isLive() {
    if (!dialer || typeof dialer.status !== 'function') return false;
    try {
      return dialer.status().some((row) => row && row.grantId === record.grantId);
    } catch {
      return false;
    }
  }

  return {
    start,
    stop,
    isLive,
    status: () => (dialer ? dialer.status() : []),
    // '' once a start was accepted, 'no_self_id' while the dialer has no usable identity, and
    // 'announce_refused' after the coordinator refused the link row. (The tick reads
    // `isLive()`, not this — `status()` stays the reach dialer's own loop list.)
    lastError: () => lastError,
    /**
     * The announce memo and its last verdict — `announced` is '' until the
     * coordinator accepted the row (a refusal is therefore re-announced by the next `start()`), and
     * `lastAnnounce` is the HTTP status ('error' when nothing answered) of the most recent attempt.
     */
    announceStatus: () => ({ announced, lastError, lastAnnounce }),
    _record: record,
  };
}

// ---------------------------------------------------------------------------------------------
// The process singleton the server boot drives.
// ---------------------------------------------------------------------------------------------

let _singleton = null;

function configure(deps = {}) {
  _singleton = createPoolUplink(deps);
  return _singleton;
}

function _instance() {
  if (!_singleton) _singleton = createPoolUplink({ dialer: null });
  return _singleton;
}

function start(deps) {
  if (deps) configure(deps);
  return _instance().start();
}

function stop() {
  return _instance().stop();
}

function tick() {
  return _instance().tick();
}

/**
 * The proof-driven re-dial on the process singleton — `_onVerdict` calls this the moment a
 * candidate PROVES while nothing is linked, so a member re-dials at once instead of waiting for a boot.
 */
function redial(reason) {
  return _instance().redial(reason);
}

/** The owner's `drop` on the process singleton (POST /api/machine-self/uplink). */
function suspend(ms) {
  return _instance().suspend(ms);
}

/** The owner's `relink` on the process singleton. */
function resume() {
  return _instance().resume();
}

/** Diagnostic: dial only these candidate kinds (empty clears). */
function setOnlyKinds(kinds) {
  return _instance().setOnlyKinds(kinds);
}

/** Is the process singleton's uplink currently dropped? */
function isSuspended() {
  return _instance().isSuspended();
}

function status() {
  return _instance().status();
}

/** Test seam: drop the singleton so a test starts from its own deps. */
function _resetForTests() {
  _singleton = null;
}

module.exports = {
  FLAG,
  TICK_MS,
  POOL_LINK_ID,
  CONSECUTIVE_TICKS,
  LAN_STOP_HOLD_MS,
  LAN_STOP_HOLD_MAX_MS,
  SUSPEND_DEFAULT_MS,
  SUSPEND_MAX_MS,
  isEnabled,
  createPoolUplink,
  createPoolDialer,
  configure,
  start,
  stop,
  tick,
  redial,
  suspend,
  resume,
  setOnlyKinds,
  isSuspended,
  status,
  _resetForTests,
};
