'use strict';

// The GLUE between the pure estimator (lib/link-quality.js) and
// the files that sit at their line caps.
//
// lib/remote-machine-link.js is exactly at its 1500-line ceiling and
// lib/machine-registry/parts/01-probe-agent.js at 1499 (tools/file-size-lint.js, never raised), so each
// keeps ONE folded call per site and every decision lives here:
//
//   relay      noteInbound / notePongInbound (bytes read are liveness), noteHello (the
//              backoff resets only after 10 s stable), noteReconnect / noteSocketGone / noteLinkClosed
//              / noteRetry (churn, open-link set, failed dial), onHeartbeat (45 s with no inbound
//              is dead — reason 'inbound-dead', through the relay's ONE recovery action).
//   registry   linkReachDetail (a link delivering frames keeps the box reachable), probeTimeoutMs
//              (clamp(2·rto, 3000, 15000)), logHealthChange (one line per health change).
//   catalog    keepsLiveRows (health 'unknown' keeps live rows unless the tier is down).
//   rollup     noteBoxMeta (the box's load attributes the cause).
//
// The flag: CTM_LINK_QUALITY_ADAPT, read ONLY through lib/env-flags.js. With it OFF every entry
// point here is a no-op (or returns today's value), so the relay, the registry and the catalog behave
// exactly as before — `noteHello` performs today's `link.attempts = 0` itself.
//
// No timers are owned here: the 10 s stable reset is LAZY (measured at the next reconnect/
// heartbeat from the hello's stamp), so no new handle can hold the process open or perturb a harness
// that fires "the next pending timeout". The ONE recovery action stays the relay's `_forceReconnect`,
// passed in by the caller; this module never requires the relay back (lib/** stays acyclic).

const flags = require('./env-flags');
const lq = require('./link-quality');
const linkState = require('./relay-link-state');

const DEAD_AFTER_MS = lq.DEFAULTS.deadAfterMs; // 45 000 ms, phone parity
const STABLE_RESET_MS = 10000; // Phone parity (public/m/app.js WS_OPEN_RESET_THRESHOLD_MS)

/** Default ON in source; `CTM_LINK_QUALITY_ADAPT=0` restores today's behaviour. */
function enabled() { return flags.linkQualityAdaptEnabled(); }

function _now(d) { return d && typeof d.now === 'function' ? Number(d.now()) || 0 : Date.now(); }

function _machine(link) { return String((link && link.machineInstanceId) || '').slice(0, 200); }

// The RTT is ALSO
// kept per PATH — 'direct' (the LAN url) or 'via:<instanceId>' (a tunnel through that member). The ONE
// sample feed is the relay's probe pong (lib/relay-upstream-health.js notePong ->
// `estimatorFor(link, d).observeRtt(...)`), timed over whichever pinned socket won the dial race, so
// lib/peer-transport.js names the winning socket's path here (`notePinnedSocketPath`) and the sample lands
// on that path too. Before this, every sample landed on the box alone, so an RTO measured over the slow
// tunnel stretched a dead DIRECT attempt from 10 s to 30 s. The box estimate (tier, deadlines,
// cadence) still takes every sample; only `linkBudgetMs(..., { path })` reads a path estimate.
let _socketPaths = new WeakMap(); // pinned TLS socket -> 'direct' | 'via:<instanceId>'
const PATH_RE = /^(?:direct|via:[^\s\u0000]{1,160})$/;

/** The path a pinned socket won on (lib/peer-transport.js, at the race's win). Anything else is ignored. */
function notePinnedSocketPath(socket, path) {
  const value = String(path === undefined || path === null ? '' : path);
  if (!socket || typeof socket !== 'object' || !PATH_RE.test(value)) return;
  _socketPaths.set(socket, value);
}

/** The path the link's socket won on, or '' (not a pinned dial, or a dial that named no path). */
function _linkPath(link) {
  const ws = link && link.socket;
  if (!ws || typeof ws !== 'object') return '';
  if (_socketPaths.has(ws)) return _socketPaths.get(ws);
  // ws 8 keeps the upgraded socket on `_socket` (node_modules/ws/lib/websocket.js setSocket): the very
  // TLS socket the pinned factory handed to the upgrade request.
  const raw = ws._socket;
  return raw && typeof raw === 'object' ? (_socketPaths.get(raw) || '') : '';
}

/** The estimator key of one (box, path) pair — NUL-separated, so it can never equal a machine id. */
function _pathKey(machineId, path) {
  return `${String(machineId === undefined || machineId === null ? '' : machineId).slice(0, 120)}\u0000${String(path).slice(0, 79)}`;
}

/**
 * The machine's estimator (created on first use, clock bound to the caller's deps). When the link's
 * socket won on a known path, the returned estimator also feeds that path's RTT estimate (an RTT sample
 * reaches both; everything else is the box estimator itself).
 */
function estimatorFor(link, d) {
  const machine = _machine(link);
  const est = lq.forMachine(machine, d);
  _subscribeTier(machine, est, d); // One subscription per estimator, at creation
  const path = _linkPath(link);
  if (!path) return est;
  const pathEst = lq.forMachine(_pathKey(machine, path), d);
  return Object.assign(Object.create(est), {
    observeRtt(rttMs, gen) {
      est.observeRtt(rttMs, gen);
      pathEst.observeRtt(rttMs, gen);
    },
  });
}

// The estimator is ONE per machine,
// but announcing its tier was per LINK: `_syncTier` compares `link.relayLinkState.lastTier`, and the
// frame reaches only `link.viewers` — which a CONTROL link, the one that sees most recoveries, never has.
// So six classes of applied tier change told no page. ONE subscription per estimator
// announces every applied change on every LIVE link of that machine that has viewers. The links come
// from the wiring's own `_open` registry (links that completed a hello and are still up), so nothing is
// added to lib/remote-machine-link.js and no require edge back to it is created; tests inject `d.listLinks`. No TIMER is owned here:
// the subscription rides the estimator's own change edge, and the fan-out is deferred by one MICROTASK
// (`queueMicrotask`, the `lib/reach-links.js:109` idiom) rather than a handle.
let _tierSubscribed = new WeakSet(); // estimator -> its change edge is announced (object identity)
let _announcing = false; // re-entrancy guard (see _flushTier)
let _announceGen = 0; // Bumped by _resetForTests, so a queued announce cannot fire into the next test

/** The links of every box that completed a hello and are still up (`_open`, below) — the wiring's OWN
 *  registry, so announcing needs no import of lib/remote-machine-link.js (that edge would close a require cycle). */
function _defaultListLinks() { const out = []; for (const set of _open.values()) for (const link of set) out.push(link); return out; }

/**
 * `machine`'s applied tier change just happened — tell every page on every viewer-bearing link of
 * that machine (`noteState(link, {})` reads the estimator's current tier and emits only when it moved).
 * A link of another machine, or one with no viewers, is skipped.
 *
 * The fan-out is DEFERRED by one microtask, exactly as `lib/reach-links.js:109` defers a route change, so
 * it never runs INSIDE the estimator observation that published it. Two wanted consequences: (a) a caller
 * that frames the link itself in the same turn — `lib/relay-upstream-health.js:244` `noteProbeOverdue(true)`
 * followed by its own `:259` `noteState(link, { state: SLOW })` — has already carried the new tier, so this
 * announce finds nothing changed and adds no second, transiently-`open` frame;
 * (b) several tier moves inside one turn coalesce into the ONE frame per link the page needs
 * ("one frame per applied change per viewer-bearing link").
 *
 * @param {string} machine  the estimator's machine id
 * @param {object} d        the relay deps (`sendFrame`; tests may inject `listLinks`)
 */
function _announceTier(machine, d) {
  if (!machine || !enabled()) return;
  const gen = _announceGen;
  queueMicrotask(() => { if (gen === _announceGen) _flushTier(machine, d); });
}

/** The deferred half of `_announceTier`. Re-entrant calls are DROPPED: the outer flush already covers every link. */
function _flushTier(machine, d) {
  if (_announcing || !enabled()) return;
  _announcing = true;
  try {
    const list = d && typeof d.listLinks === 'function' ? d.listLinks : _defaultListLinks;
    for (const link of list()) {
      if (_machine(link) !== machine) continue;
      const viewers = link && link.viewers;
      if (!viewers || typeof viewers.size !== 'number' || viewers.size === 0) continue;
      linkState.noteState(link, {}, d);
    }
  } catch (error) {
    // REPORT: a fan-out fault must never break the estimator observation that triggered it
    _log(`[link-quality] announce failed id=${machine} error=${(error && error.message) || error}`);
  } finally {
    _announcing = false;
  }
}

/** Subscribe ONCE per estimator (object identity), at first creation in `estimatorFor`. */
function _subscribeTier(machine, est, d) {
  if (!machine || !est || typeof est.onTierChange !== 'function' || _tierSubscribed.has(est)) return;
  _tierSubscribed.add(est);
  est.onTierChange(() => _announceTier(machine, d));
}

// machine -> Set<link>: the links of that box that completed a hello and have not gone away since.
// Bounded by the relay's own link map (a link leaves on gone/reconnect/close) and by machines.
const _open = new Map();

function _openCount(machine) { const set = _open.get(machine); return set ? set.size : 0; }

function _markOpen(link, d) {
  const machine = _machine(link);
  if (!machine) return;
  let set = _open.get(machine);
  if (!set) { set = new Set(); _open.set(machine, set); }
  set.add(link);
  estimatorFor(link, d).noteOpenLinks(set.size);
}

function _markDown(link) {
  const machine = _machine(link);
  const set = _open.get(machine);
  if (!set || !set.delete(link)) return;
  if (!set.size) _open.delete(machine);
  const est = lq.peek(machine);
  if (est) est.noteOpenLinks(_openCount(machine));
}

/**
 * The page learns a tier change on this link's relay-link-state frame. Only a CHANGE moves
 * anything (relay-link-state compares with the tier it last emitted), so the per-frame cost is one
 * estimator evaluation and one string compare.
 */
function _syncTier(link, d) {
  const est = lq.peek(_machine(link));
  if (!est) return;
  const tier = est.tier();
  const st = link && link.relayLinkState;
  if (!st || st.lastTier === tier) return; // no record = no page was ever told about this link (its first record starts at the current tier)
  linkState.noteState(link, {}, d);
}

/** The link has been open STABLE_RESET_MS since its hello — the backoff ladder resets now. */
function _settleStable(link, d) {
  const openedAt = Number(link && link.lqOpenedAt) || 0;
  if (openedAt > 0 && _now(d) - openedAt >= STABLE_RESET_MS) link.attempts = 0;
}

// ---------------------------------------------------------------------------------------------
// Relay call sites (lib/remote-machine-link.js — one folded call each)
// ---------------------------------------------------------------------------------------------

/** Every inbound box frame. `link.lastInboundAt` is already stamped by the relay itself. */
function noteInbound(link, raw, d) {
  if (!link || !enabled()) return;
  estimatorFor(link, d).observeInbound(raw && raw.length ? raw.length : 0);
  _syncTier(link, d);
}

/** A pong is bytes read too (heartbeat or probe) — an idle link that answers pings is alive. */
function notePongInbound(link, d) {
  if (!link || !enabled()) return;
  link.lqPongAt = _now(d);
  estimatorFor(link, d).observeInbound(0);
}

/**
 * Inbound BYTE progress on the underlying transport is liveness. A multi-MiB catalog
 * frame arrives as bytes for many seconds before it arrives as a COMPLETE ws message, and pongs
 * queue behind it — so a link that is receiving is not dead, even though no frame and no pong land
 * inside `DEAD_AFTER_MS`. Reads the transport's own received-byte counter (a `ws` client keeps the
 * upgraded net/TLS socket at `ws._socket`, so `ws._socket.bytesRead`; a bare duplex transport is
 * read at its own `bytesRead`), remembers it on the link, and — when it GREW since the previous
 * tick — treats it exactly like a pong: stamps `link.lqPongAt` (the field `onHeartbeat` reads) and
 * feeds the estimator one zero-byte inbound observation. Returns true on growth, so the caller can
 * clear its ping-miss count.
 *
 * The FIRST sample (no previous counter) never counts as growth, so a static counter can never fake
 * liveness, and a link with zero byte progress and no pong still reconnects inside today's bounds.
 * `CTM_LINK_BYTE_LIVENESS=0` restores pongs-only.
 */
function inboundBytesOf(link) {
  const socket = link && link.socket;
  if (!socket) return null;
  const transport = socket._socket || socket.socket || socket; // ws: the upgraded net/TLS socket; a duplex transport: itself
  const bytes = transport && transport.bytesRead;
  return typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : null;
}

function noteByteProgress(link, d) {
  if (!link) return false;
  if (!flags.boolFlag('CTM_LINK_BYTE_LIVENESS', true)) return false;
  const bytes = inboundBytesOf(link);
  if (bytes === null) return false;
  const prev = link.lqBytesRead;
  link.lqBytesRead = bytes;
  if (typeof prev !== 'number' || bytes <= prev) return false;
  link.lqPongAt = _now(d);
  if (enabled()) estimatorFor(link, d).observeInbound(0);
  return true;
}

/** Replaces `link.attempts = 0` in _onHello. Flag OFF: exactly that assignment. */
function noteHello(link, d) {
  if (!link) return;
  if (!enabled()) { link.attempts = 0; return; }
  link.lqOpenedAt = _now(d);
  link.lqHelloSinceDial = true;
  const est = estimatorFor(link, d);
  _markOpen(link, d);
  est.noteOpen();
  _syncTier(link, d);
}

/** _forceReconnect: churn, the open set, and the lazy stable reset BEFORE the reconnect line logs `attempts`. */
function noteReconnect(link, reason, d) {
  if (!link || !enabled()) return;
  _settleStable(link, d);
  link.lqOpenedAt = 0;
  _markDown(link);
  estimatorFor(link, d).observeReconnect(reason || 'forced');
}

/** _onSocketGone: the socket went away on its own. */
function noteSocketGone(link, d) {
  if (!link || !enabled()) return;
  _settleStable(link, d);
  link.lqOpenedAt = 0;
  _markDown(link);
}

/** closeLink: a link destroyed on purpose leaves the open set (an idle close is not evidence of down). */
function noteLinkClosed(link, d) {
  if (!link || !enabled()) return;
  link.lqOpenedAt = 0;
  _markDown(link);
}

/**
 * _scheduleReconnect: called once per scheduled redial. A redial with no hello since the previous
 * dial means that dial FAILED (no link and the last dial failed).
 */
function noteRetry(link, d) {
  if (!link || !enabled()) return;
  _settleStable(link, d);
  if (!link.lqHelloSinceDial && _openCount(_machine(link)) === 0) estimatorFor(link, d).noteDialFailed();
  link.lqHelloSinceDial = false;
}

/**
 * One heartbeat tick. True when this call reconnected the link (the caller returns).
 * Dead = no inbound frame AND no pong for DEAD_AFTER_MS on THIS link — checked before the unchanged
 * 15 s x 2 ping-miss rule, whichever fires first.
 */
function onHeartbeat(link, d, forceReconnect) {
  if (!link || !enabled()) return false;
  if (Number(link.lqOpenedAt) > 0 && _now(d) - Number(link.lqOpenedAt) >= STABLE_RESET_MS) link.attempts = 0; // While still open
  const lastAt = Math.max(Number(link.lastInboundAt) || 0, Number(link.lqPongAt) || 0, Number(link.lqOpenedAt) || 0);
  if (lastAt > 0 && _now(d) - lastAt >= DEAD_AFTER_MS) {
    if (typeof forceReconnect === 'function') forceReconnect(link, d, 'inbound-dead');
    return true;
  }
  _syncTier(link, d);
  return false;
}

// ---------------------------------------------------------------------------------------------
// Registry call sites (lib/machine-registry/parts/01-probe-agent.js — one folded call each)
// ---------------------------------------------------------------------------------------------

/**
 * '' unless one of this box's links is open AND delivered a frame (or a pong) within
 * DEAD_AFTER_MS — then 'link-inbound', the healthDetail the sweep records instead of counting a miss.
 */
function linkReachDetail(machineId, now) {
  if (!enabled()) return '';
  const machine = String(machineId || '').slice(0, 200);
  if (_openCount(machine) === 0) return '';
  const est = lq.peek(machine);
  if (!est) return '';
  const lastInboundAt = Number(est.snapshot().lastInboundAt) || 0;
  const at = Number(now) || Date.now();
  return lastInboundAt > 0 && at - lastInboundAt < DEAD_AFTER_MS ? 'link-inbound' : '';
}

/** The sweep's HTTP timeout for this box. The passed constant stays the floor. */
function probeTimeoutMs(machineId, fallbackMs) {
  const fallback = Number(fallbackMs) || 0;
  if (!enabled()) return fallback;
  const est = lq.peek(String(machineId || '').slice(0, 200));
  if (!est || est.snapshot().samples === 0) return fallback;
  return Math.max(fallback, est.probeTimeoutMs());
}

let _log = (line) => console.log(line);

/** ONE line per registry health transition (the transition emitter calls this once per change). */
function logHealthChange(event) {
  if (!event || !enabled()) return;
  try {
    _log(`[machine-registry] health id=${String(event.instanceId || '').slice(0, 160)} from=${String(event.from || 'unknown').slice(0, 40)}`
      + ` to=${String(event.to || '').slice(0, 40)} cause=${String(event.cause || 'probe').slice(0, 60)}`);
  } catch {
    // expected: a logging fault must never break the health transition it describes
  }
}

/** Test seam: capture the health lines. A non-function restores console.log. */
function _setLogForTests(fn) { _log = typeof fn === 'function' ? fn : (line) => console.log(line); }

// ---------------------------------------------------------------------------------------------
// Catalog + rollup call sites
// ---------------------------------------------------------------------------------------------

/** An 'unknown' box whose estimator is not down keeps serving its LIVE rows. */
function keepsLiveRows(machineId, health) {
  if (health !== 'unknown' || !enabled()) return false;
  const est = lq.peek(String(machineId || '').slice(0, 200));
  return !!est && est.tier() !== lq.TIER.DOWN;
}

/** The box's frame meta (load1, mainLoopBlockedMs) feeds the cause attribution. */
function noteBoxMeta(machineId, meta, deps) {
  if (!meta || typeof meta !== 'object' || !enabled()) return;
  const machine = String(machineId || '').slice(0, 200);
  if (!machine) return;
  lq.forMachine(machine, deps && typeof deps.now === 'function' ? deps : undefined).observeBoxMeta(meta);
}

// ---------------------------------------------------------------------------------------------
// Low-connectivity tuning: ONE budget function and ONE cadence function every cross-machine site reads, so
// a fixed constant below one RTT can never come back site by site. Both return the caller's own value
// unchanged while the flag is off or the box is unmeasured — a good link behaves exactly as today.
// ---------------------------------------------------------------------------------------------

const LINK_BUDGET_DEFAULT_RTTS = 4;
const LINK_BUDGET_DEFAULT_CEILING_MS = 60_000;
/** Interval multiplier per tier. `down` keeps the base so a down -> reachable change is seen promptly. */
const CADENCE_FACTOR = Object.freeze({ good: 1, fair: 2, poor: 4, down: 1 });
const CADENCE_JITTER = 0.2; // ±20 %

// A
// member row that stayed `health: 'unreachable'` for days is dialed by BOTH 15 s sweeps on every tick,
// forever, because the cadence keeps a `down` box at the base (`CADENCE_FACTOR.down = 1`, "so a
// down -> reachable change is seen promptly"). The PARK stretches that ONE row's interval in proportion
// to its silence, capped at 5 min. It is STATELESS: the interval is a pure function of
// `(row.health, row.lastSeenAt, now, baseMs)` — no attempt counter, no breaker, no new timer — so a
// restart re-derives the same park from the persisted `lastSeenAt`. A reachable, restarting, unhealthy,
// unknown, or briefly-down row keeps today's cadence byte-for-byte.
const PARK_AFTER_MS = 10 * 60_000; // Park only after 10 min silent (a restart is back within seconds)
const PARK_CAP_MS = 300_000; // The parked interval never exceeds 5 min (a parked row is still dialed)
const PARK_DIVISOR = 10; // parkedMs grows 1:10 with the silence, until the cap
/** The newest process-wide wake (a link-watch network change or a host resume). `0` = no wake
 *  this process has seen — deliberately NOT the load time: a wake is an EVENT, and at boot no wake has
 *  happened, so the first park derives from the row's own `lastSeenAt` alone. */
let _wakeAt = 0;
/** Per machineId, the newest wake stamp that row has already been dialed for. A parked row is
 *  due exactly ONCE per wake — a parked row logged many `[peer-path] reset` events in a day, and restarting the
 *  silence clock on each would hold a dead row near the base cadence all day. Bounded by the
 *  number of member ids this process has swept. */
const _parkWakeConsumed = new Map();

/**
 * A network change or host resume just happened. Monotonic max: an older stamp can never move
 * it backwards. It does NOT restart the silence clock — see `_parkedOrWakeIntervalMs` for how each
 * parked row is made due exactly once per wake.
 * @param {number} [now]  epoch ms (default Date.now)
 */
function noteNetworkWake(now = Date.now()) {
  const at = Number(now);
  if (Number.isFinite(at) && at > _wakeAt) _wakeAt = at;
}

/** The bounded key `cadenceMs`/`_measured` use for a machine id (the `instanceId || instance_id` idiom). */
function _parkKey(machineId) {
  return String(machineId == null ? '' : machineId).slice(0, 200);
}

/**
 * The PARKED interval for `row` (BEFORE jitter), or 0 when the row is not parked. Parked iff
 * `row.health === 'unreachable'` AND `now - (row.lastSeenAt || 0) >= PARK_AFTER_MS` (a never-seen row,
 * `lastSeenAt` absent or 0, is parked at the cap);
 * parkedMs = `min(PARK_CAP_MS, max(baseMs, round(silentMs / PARK_DIVISOR)))`.
 *
 * The `enabled()` gate is NOT here: it stays in `cadenceMs`, the ONE global seam, so this
 * helper is the pure rule the test table pins.
 *
 * @param {{health?: string, lastSeenAt?: number}|null} row
 * @param {number} now
 * @param {number} baseMs  the site's own interval (the floor)
 * @returns {number} 0 | parkedMs
 */
function parkedIntervalMs(row, now, baseMs) {
  if (!row || row.health !== 'unreachable') return 0;
  const at = Number(now);
  if (!Number.isFinite(at)) return 0;
  const silentMs = at - (Number(row.lastSeenAt) || 0);
  if (!(silentMs >= PARK_AFTER_MS)) return 0;
  const base = Number(baseMs) || 0;
  return Math.min(PARK_CAP_MS, Math.max(base, Math.round(silentMs / PARK_DIVISOR)));
}

/**
 * The parked interval for a row that is DUE ONCE PER WAKE. Returns `0` — an interval that makes
 * `cadenceDue` true on every tick — exactly once after each distinct `_wakeAt`, recording that wake as
 * consumed for this id; every other call returns `parkedIntervalMs`. A wake with no
 * parked row costs nothing.
 * @returns {number} 0 | parkedMs
 */
function _parkedOrWakeIntervalMs(machineId, row, now, baseMs) {
  const parked = parkedIntervalMs(row, now, baseMs);
  if (parked <= 0) return 0;
  const id = _parkKey(machineId);
  if (_wakeAt > (_parkWakeConsumed.get(id) || 0)) {
    _parkWakeConsumed.set(id, _wakeAt); // this wake is consumed: dial once, then park again
    return 0;
  }
  return parked;
}

/** The trailing `{ row, now }` options object the cadence entry points share. */
function _cadenceOpts(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const row = o.row && typeof o.row === 'object' ? o.row : null;
  const now = o.now !== undefined && o.now !== null && Number.isFinite(Number(o.now)) ? Number(o.now) : null;
  return { row, now };
}

/** One jittered interval — `value · (1 - CADENCE_JITTER + 2·CADENCE_JITTER·rand())`, clamped. */
function _applyJitter(value, rand) {
  let r = 0.5;
  try {
    const drawn = Number(typeof rand === 'function' ? rand() : Math.random());
    r = Number.isFinite(drawn) ? Math.min(1, Math.max(0, drawn)) : 0.5;
  } catch {
    r = 0.5; // expected: a faulty injected random source falls back to the centre (no jitter)
  }
  return Math.round(value * (1 - CADENCE_JITTER + 2 * CADENCE_JITTER * r));
}

/** The measured estimator for `machineId`, or null when there is none or it has no RTT sample yet. */
function _measured(machineId) {
  const est = lq.peek(String(machineId == null ? '' : machineId).slice(0, 200));
  if (!est || est.snapshot().samples === 0) return null;
  return est;
}

/**
 * The budget for one cross-machine call to `machineId`. `floorMs` is the site's own
 * constant: returned unchanged when adaptation is off or the box has no RTT sample, otherwise
 * `min(ceilingMs, max(floorMs, round(rtts · rtoMs)))`. A ceiling below the floor never shrinks a
 * budget (the floor is today's behaviour).
 *
 * A caller that knows WHICH path it dials passes `{ path }` ('direct' | 'via:<id>') and gets
 * that path's own estimate — a path never measured gets the floor, never another path's RTO. A caller
 * that passes no path (it cannot know the path yet) keeps the per-box estimate, exactly as before.
 *
 * @param {string} machineId  machine instance id (as lq.peek keys it)
 * @param {number} floorMs    today's constant
 * @param {{rtts?: number, ceilingMs?: number}} [opts]  defaults: rtts 4, ceilingMs 60 000
 * @param {{path?: string}} [where]  the path being dialed; absent => the per-box estimate
 * @returns {number}
 */
function linkBudgetMs(machineId, floorMs, opts = {}, where = null) {
  const floor = Number(floorMs) || 0;
  if (!enabled()) return floor;
  const path = where && typeof where === 'object' && where.path ? String(where.path) : '';
  const est = path ? (PATH_RE.test(path) ? _measured(_pathKey(machineId, path)) : null) : _measured(machineId);
  if (!est) return floor;
  const options = opts && typeof opts === 'object' ? opts : {};
  const rtts = Number(options.rtts) > 0 ? Number(options.rtts) : LINK_BUDGET_DEFAULT_RTTS;
  const ceiling = Math.max(floor, Number(options.ceilingMs) > 0 ? Number(options.ceilingMs) : LINK_BUDGET_DEFAULT_CEILING_MS);
  return Math.min(ceiling, Math.max(floor, Math.round(rtts * est.snapshot().rtoMs)));
}

/**
 * A poll interval for `machineId` — `baseMs · {good:1, fair:2, poor:4, down:1}[tier] ·
 * (0.8 + 0.4 · rand())`. Exactly `baseMs` (no jitter) while the flag is off or the box is unmeasured,
 * so today's cadence is unchanged there.
 *
 * A caller that knows the ROW passes `{ row }` (and its clock as `{ now }`) so a long-silent
 * `unreachable` row is parked. The park is checked FIRST, AFTER the `enabled()`
 * seam, and applies even to an unmeasured box (the dead-row case); every other row — unmeasured, good,
 * fair, poor, down — falls through to today's body unchanged.
 *
 * @param {string} machineId
 * @param {number} baseMs   today's interval
 * @param {() => number} [rand]  injectable for tests (default Math.random)
 * @param {{row?: object|null, now?: number}} [opts]  the row and the caller's clock
 * @returns {number}
 */
function cadenceMs(machineId, baseMs, rand = Math.random, opts = {}) {
  const base = Number(baseMs) || 0;
  if (!enabled()) return base;
  const o = _cadenceOpts(opts);
  const parked = _parkedOrWakeIntervalMs(machineId, o.row, o.now !== null ? o.now : Date.now(), base);
  if (parked > 0) return _applyJitter(parked, rand); // The parked interval carries the existing ±20 %
  const est = _measured(machineId);
  if (!est) return base;
  const factor = CADENCE_FACTOR[est.tier()] || 1;
  return _applyJitter(base * factor, rand);
}

/**
 * For a fixed-interval ticker: is a poll of `machineId` due, given when it last ran? The tick is
 * the ticker's own period, so a cadence equal to the base (good link, flag off, unmeasured) is ALWAYS
 * due on every tick — exactly today's request count — and a ×2/×4 cadence skips ticks.
 *
 * @param {string} machineId
 * @param {number} lastAt   epoch ms of the last poll (0 = never: due)
 * @param {number} now
 * @param {number} tickMs   the ticker's period (the base interval)
 * @param {() => number} [rand]
 * @param {{row?: object|null, now?: number}} [opts]  the row and the caller's clock
 * @returns {boolean}
 */
function cadenceDue(machineId, lastAt, now, tickMs, rand = Math.random, opts = {}) {
  const last = Number(lastAt) || 0;
  if (last <= 0) return true;
  const tick = Number(tickMs) || 0;
  const o = _cadenceOpts(opts);
  const at = o.now !== null ? o.now : (Number(now) || 0);
  const interval = cadenceMs(machineId, tick, rand, { row: o.row, now: at });
  if (interval <= tick) return true;
  return at - last + tick / 2 >= interval;
}

/**
 * For a stamp-gated refresh (the registry sweep's 60 s sub-reads, checked on every 15 s tick):
 * `now - lastAt >= interval`, where the interval is EXACTLY `baseMs` while the tier keeps the base
 * cadence (good/down, flag off, unmeasured — today's comparison, no jitter) and the jittered
 * `cadenceMs` once the tier stretches it (fair ×2, poor ×4).
 *
 * @param {string} machineId
 * @param {number} lastAt  epoch ms of the last refresh
 * @param {number} now
 * @param {number} baseMs  today's refresh interval
 * @param {() => number} [rand]
 * @returns {boolean}
 */
function refreshDue(machineId, lastAt, now, baseMs, rand = Math.random) {
  const base = Number(baseMs) || 0;
  const interval = cadenceMs(machineId, base, rand);
  const effective = interval <= base * (1 + CADENCE_JITTER) ? base : interval;
  return (Number(now) || 0) - (Number(lastAt) || 0) >= effective;
}

// The registry sweep's per-read `purpose`, keyed by the box route it reads
// (lib/machine-registry/parts/01-probe-agent.js is at its line cap, so the table lives here). A path
// not listed is still named ('probe-box'), never 'unspecified'.
const PROBE_PURPOSES = Object.freeze({
  '/api/sync/manifest': 'sync-manifest',
  '/api/access/status': 'probe-access-status',
  '/api/providers/login-state': 'probe-login-state',
  '/api/models/available-agents': 'probe-available-agents',
  '/api/agent-skills/inventory': 'probe-skills',
  '/api/models/availability': 'probe-models',
  '/api/host/stats': 'probe-host-stats',
  '/api/pool/roster': 'probe-roster',
  '/api/pool/rotation': 'probe-rotation',
});

/**
 * The extra fetch-init fields one registry probe read carries — its `purpose` (for the
 * `[peer-request]` line) and, for the sync manifest, `revalidate: true` (lib/peer-transport.js
 * keeps the last body and asks with If-None-Match).
 *
 * @param {string} pathname  the box route (a `?query` is ignored)
 * @returns {{purpose: string, revalidate?: true}}
 */
function probeRequestInit(pathname) {
  const route = String(pathname == null ? '' : pathname).split('?')[0];
  const purpose = PROBE_PURPOSES[route] || 'probe-box';
  return route === '/api/sync/manifest' ? { purpose, revalidate: true } : { purpose };
}

// The manifest sweep skips its HTTP probe for a box whose machine link proves liveness.
// The skip REPLAYS the box's last successful manifest probe (same identity, same blocks), so the
// registry walk records reach and the per-box sub-reads keep their own 60 s cadence. The replay is
// bounded: a cached probe older than LINK_INBOUND_MANIFEST_MAX_AGE_MS is refreshed over HTTP, so the
// build/host blocks a box publishes can never freeze behind a link that stays up for days.
const LINK_INBOUND_MANIFEST_MAX_AGE_MS = 60_000;
const MANIFEST_CACHE_MAX = 256;
const _manifestProbes = new Map(); // machineId -> { probe, at }
const _manifestAttemptAt = new Map(); // machineId -> epoch ms of the last HTTP manifest attempt

/**
 * The probe result to use INSTEAD of an HTTP manifest probe, or null to probe. Non-null only
 * when the flag is on, the box's link is 'link-inbound' (linkReachDetail) and a successful probe of
 * the same box is cached within LINK_INBOUND_MANIFEST_MAX_AGE_MS. The replay's `url` is the row's
 * current dial url, so the walk never re-points a row from a replay.
 *
 * @param {{instanceId: string, url?: string}} machine  the registry view row
 * @param {number} now
 * @returns {object|null}
 */
function skippedManifestProbe(machine, now) {
  if (!enabled() || !machine) return null;
  const id = String(machine.instanceId || '').slice(0, 200);
  if (!id || linkReachDetail(id, now) !== 'link-inbound') return null;
  const cached = _manifestProbes.get(id);
  const at = Number(now) || Date.now();
  // The replay window is the 60 s refresh, stretched by the tier exactly like the sub-reads.
  if (!cached || cached.at > at || refreshDue(id, cached.at, at, LINK_INBOUND_MANIFEST_MAX_AGE_MS)) return null;
  const url = String(machine.url || cached.probe.url || '').replace(/\/+$/, '');
  return { ...cached.probe, url, linkInboundReplay: true };
}

/**
 * The HTTP manifest probe's result, passed through unchanged: a SUCCESSFUL probe is remembered for
 * `skippedManifestProbe`, any other result forgets the cached one (a failed box is never replayed).
 *
 * @param {string} machineId
 * @param {object} probe
 * @param {number} now
 * @returns {object} `probe`
 */
function rememberManifestProbe(machineId, probe, now) {
  const id = String(machineId == null ? '' : machineId).slice(0, 200);
  if (!id) return probe;
  const at = Number(now) || Date.now();
  _manifestAttemptAt.set(id, at);
  if (_manifestAttemptAt.size > MANIFEST_CACHE_MAX) _manifestAttemptAt.delete(_manifestAttemptAt.keys().next().value);
  if (!enabled() || !probe || probe.ok !== true || probe.linkInboundReplay) {
    if (!probe || probe.ok !== true) _manifestProbes.delete(id);
    return probe;
  }
  _manifestProbes.delete(id);
  _manifestProbes.set(id, { probe, at });
  if (_manifestProbes.size > MANIFEST_CACHE_MAX) _manifestProbes.delete(_manifestProbes.keys().next().value);
  return probe;
}

/**
 * For the 15 s manifest sweep: is this box's HTTP manifest probe due on this tick? Always true
 * while the flag is off, the box is unmeasured, or its tier keeps the base cadence (good/down). A box
 * that is not due is left out of the sweep entirely — no probe, no write, no miss.
 *
 * @param {string} machineId
 * @param {number} now
 * @param {number} tickMs  the sweep period (lib/hosted-sync-worker/parts/03-make-catalog.js)
 * @param {() => number} [rand]
 * @param {{row?: object|null, now?: number}} [opts]  the registry row and the caller's clock
 * @returns {boolean}
 */
function manifestProbeDue(machineId, now, tickMs, rand = Math.random, opts = {}) {
  const id = String(machineId == null ? '' : machineId).slice(0, 200);
  const o = _cadenceOpts(opts);
  const at = o.now !== null ? o.now : (Number(now) || 0);
  return cadenceDue(id, _manifestAttemptAt.get(id) || 0, at, tickMs, rand, { row: o.row, now: at });
}

function _resetForTests() {
  _open.clear();
  _socketPaths = new WeakMap();
  _manifestProbes.clear();
  _manifestAttemptAt.clear();
  _tierSubscribed = new WeakSet(); // A fresh estimator set starts unsubscribed
  _announcing = false;
  _announceGen += 1; // An announce queued before the reset must not fire into the next test
  // "no wake this process has seen" (0), and no id has consumed one. A test clock (e.g.
  // T0 in 2023) is far in the past of any real wake, so 0 — not Date.now() — is what keeps a
  // fake-clock park test deterministic.
  _wakeAt = 0;
  _parkWakeConsumed.clear();
  _setLogForTests(null);
}

module.exports = {
  DEAD_AFTER_MS,
  STABLE_RESET_MS,
  enabled,
  estimatorFor,
  notePinnedSocketPath,
  noteInbound,
  notePongInbound,
  inboundBytesOf,
  noteByteProgress,
  noteHello,
  noteReconnect,
  noteSocketGone,
  noteLinkClosed,
  noteRetry,
  onHeartbeat,
  linkReachDetail,
  probeTimeoutMs,
  logHealthChange,
  keepsLiveRows,
  noteBoxMeta,
  // low-connectivity
  linkBudgetMs,
  cadenceMs,
  cadenceDue,
  refreshDue,
  probeRequestInit,
  skippedManifestProbe,
  rememberManifestProbe,
  manifestProbeDue,
  LINK_INBOUND_MANIFEST_MAX_AGE_MS,
  CADENCE_FACTOR,
  // The dial park + its wakes
  PARK_AFTER_MS,
  PARK_CAP_MS,
  PARK_DIVISOR,
  noteNetworkWake,
  parkedIntervalMs,
  _setLogForTests,
  _resetForTests,
};
// Expose the process-wide wake stamp as a live read (a primitive in `module.exports` would
// freeze at load). Tests read it; nothing in lib does.
Object.defineProperty(module.exports, '_wakeAt', { enumerable: true, get: () => _wakeAt });
