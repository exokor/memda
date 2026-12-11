'use strict';

// The typed,
// clearable proxy hold. A proxy CTM cannot authenticate to (or a route registry that will not
// answer) makes every delegation fail with `proxy_unready` / `route_registry_unavailable`. Before
// this module those refusals were indistinguishable from a permanent refusal, so a lead either
// gave up or hammered the proxy.
//
// The hold is ONE episode, opened by the first typed refusal and closed only by PROOF
//: the probe is start -> waitForHealth -> pushRoutesNow, i.e. an authenticated admin
// channel AND a readable Memda route store. Elapsed time never clears a hold (contrast Envoy's
// ejection timeout). Every refusal inside the episode reports the same `since` and
// `fallback_at`, and `fallback_now:true` once `fallback_at` has passed, so no lead waits
// twice in one episode.
//
// The probe loop lives here (one loop, however many waiters) and backs off 1 s x1.6 up to a 10 s
// cap with +/-20 % jitter (gRPC connection backoff). It runs only while at least one
// waiter exists, so an idle CTM polls nothing.

const PROXY_HOLD_ROUTE = 'ctm-proxy';
// Resilience4j's default OPEN wait, with headroom over the worst transient outage
// a route is expected to ride out. One wait per episode, then the lead falls back to the native lane.
const FALLBACK_AFTER_MS = 60000;
const PROBE_INITIAL_MS = 1000;
const PROBE_MULTIPLIER = 1.6;
const PROBE_MAX_MS = 10000;
const PROBE_JITTER = 0.2;
// The two codes that open a hold. Any other DelegateError code is a refusal, not an outage
// -- the lead reports it and waits for the user's word.
const HOLD_CODES = new Set(['proxy_unready', 'route_registry_unavailable']);
// An open episode with no refusal for this long is over: nothing proved recovery (no waiter, no
// routed push), but a refusal 10 min later is a NEW outage and must get its own 60 s wait rather
// than inherit an old `since` with fallback_now already true. Same window as the supervisor's
// PROXY_RESTART_RESET_AFTER_MS (lib/oauth-proxy-supervisor/restart-backoff.js).
const EPISODE_IDLE_RESET_MS = 600_000;

// One open episode, module-global: leads delegate sporadically, so a per-caller window would
// mostly read "healthy". `since` is the FIRST failure; `reason`/`detail` follow the LATEST.
let _episode = null;
const _waiters = new Set(); // every not-yet-resolved proxy waiter
let _loop = null; // the single shared probe loop, while >=1 waiter exists

// Injected seams (defaults are the real clock/timer/random). Tests pin the clock and the timer so
// the backoff schedule is asserted, not awaited.
let _deps = { now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (t) => clearTimeout(t), random: () => Math.random() };

function _reset() {
  _episode = null;
  _waiters.clear();
  _loop = null;
}

/** Test-only: clears the episode, the waiters and the probe loop, and optionally injects a clock. */
function _resetForTest(overrides) {
  _reset();
  const o = overrides && typeof overrides === 'object' ? overrides : {};
  _deps = {
    now: typeof o.now === 'function' ? o.now : () => Date.now(),
    setTimer: typeof o.setTimer === 'function' ? o.setTimer : (fn, ms) => setTimeout(fn, ms),
    clearTimer: typeof o.clearTimer === 'function' ? o.clearTimer : (t) => clearTimeout(t),
    random: typeof o.random === 'function' ? o.random : () => Math.random(),
  };
}

// The reason mapping is a pure function of the code and the refusal's own detail text --
// "held by pid" is the supervisor's proxy_port_held (a foreign or draining holder on the port);
// "not running" is a proxy that exited; a registry read that failed is its own cause; everything
// else is a proxy that is up but not yet answering.
function _reasonFor(code, detail) {
  const text = typeof detail === 'string' ? detail : '';
  if (text.includes('held by pid')) return 'port_held';
  if (text.includes('not running')) return 'proxy_down';
  if (code === 'route_registry_unavailable') return 'registry_unavailable';
  return 'proxy_unready';
}

function _body(now) {
  const since = _episode.since;
  const fallbackAt = since + FALLBACK_AFTER_MS;
  return {
    route: PROXY_HOLD_ROUTE,
    reason: _episode.reason,
    since: new Date(since).toISOString(),
    held_ms: now - since,
    fallback_after_ms: FALLBACK_AFTER_MS,
    fallback_at: new Date(fallbackAt).toISOString(),
    fallback_now: now >= fallbackAt,
    detail: _episode.detail,
  };
}

/**
 * Opens the episode (or continues the open one -- `since` never moves) and returns the hold body
 * the caller attaches to its DelegateError's `extra` argument.
 * @param {{code?:string, detail?:string, now?:number}} [args]
 * @returns {{route:string, reason:string, since:string, held_ms:number,
 *   fallback_after_ms:number, fallback_at:string, fallback_now:boolean, detail:string}}
 */
function noteUnavailable({ code, detail, now } = {}) {
  const at = typeof now === 'number' ? now : _deps.now();
  const text = typeof detail === 'string' ? detail : '';
  if (_episode && at - _episode.lastAt > EPISODE_IDLE_RESET_MS) _episode = null;
  if (!_episode) _episode = { since: at, lastAt: at, reason: 'proxy_unready', detail: text };
  _episode.lastAt = at;
  _episode.reason = _reasonFor(code, text);
  _episode.detail = text;
  return _body(at);
}

/** Ends the episode (a no-op when none is open) and wakes every waiter with `route_clear`. */
function noteAvailable() {
  const hadEpisode = !!_episode;
  _episode = null;
  _stopLoop();
  for (const waiter of [..._waiters]) waiter.finish('route_clear');
  return hadEpisode;
}

/** The current hold body, or null when no episode is open. */
function snapshot({ now } = {}) {
  if (!_episode) return null;
  return _body(typeof now === 'number' ? now : _deps.now());
}

function _stopLoop() {
  if (!_loop) return;
  const loop = _loop;
  _loop = null;
  loop.cancelled = true;
  if (loop.timer) _deps.clearTimer(loop.timer);
}

async function _attempt(loop) {
  if (loop.cancelled || loop !== _loop) return;
  loop.attempts += 1;
  let ok = false;
  try {
    await loop.probe();
    ok = true;
  } catch {
    ok = false; /* expected: a failed probe is the normal case while the hold is open */
  }
  if (loop.cancelled || loop !== _loop) return;
  if (ok) {
    // Only a successful probe clears the hold. This wakes every waiter with `route_clear`.
    noteAvailable();
    return;
  }
  // 1 s x1.6 capped at 10 s, +/-20 % jitter. Attempt 1 runs immediately; the delay below is
  // therefore the gap BEFORE attempt 2 (1000 ms), then 1600 ms, ...
  const base = Math.min(PROBE_MAX_MS, PROBE_INITIAL_MS * Math.pow(PROBE_MULTIPLIER, loop.attempts - 1));
  const jitter = 1 + (loop.random() * 2 - 1) * PROBE_JITTER;
  const delay = Math.max(1, Math.round(base * jitter));
  loop.timer = _deps.setTimer(() => { void _attempt(loop); }, delay);
  if (loop.timer && typeof loop.timer.unref === 'function') loop.timer.unref();
}

// One loop, however many waiters: concurrent waiters never multiply probe calls.
function _ensureLoop(probe) {
  if (_loop || typeof probe !== 'function') return;
  const loop = { cancelled: false, attempts: 0, timer: null, probe, random: _deps.random };
  _loop = loop;
  void _attempt(loop);
}

/**
 * Waits until a probe proves the proxy and the route store answer again (-> noteAvailable) or
 * `waitMs` elapses. Resolves at once with `route_clear` when no episode is open.
 * @param {{waitMs?:number, probe?:()=>Promise<void>}} [args]
 * @returns {{promise: Promise<{why:'route_clear'|'timeout'}>, release: => void}}
 */
function waitForClear({ waitMs, probe } = {}) {
  if (!_episode) return { promise: Promise.resolve({ why: 'route_clear' }), release() {} };
  const ms = Math.max(0, Number(waitMs) || 0);
  let release = () => {};
  const promise = new Promise((resolve) => {
    const waiter = { done: false, timer: null, resolve };
    waiter.finish = (why) => {
      if (waiter.done) return;
      waiter.done = true;
      if (waiter.timer) _deps.clearTimer(waiter.timer);
      _waiters.delete(waiter);
      // No waiters left -> nothing to probe for.
      if (_waiters.size === 0) _stopLoop();
      resolve({ why });
    };
    waiter.timer = _deps.setTimer(() => waiter.finish('timeout'), ms);
    if (waiter.timer && typeof waiter.timer.unref === 'function') waiter.timer.unref();
    _waiters.add(waiter);
    release = () => waiter.finish('timeout');
    _ensureLoop(probe);
  });
  return { promise, release: () => release() };
}

/** Test-only introspection: how many waiters are parked, and how many probes the loop has run. */
function _waiterCountForTest() { return _waiters.size; }
function _probeAttemptsForTest() { return _loop ? _loop.attempts : 0; }

module.exports = {
  PROXY_HOLD_ROUTE,
  FALLBACK_AFTER_MS,
  PROBE_INITIAL_MS,
  PROBE_MULTIPLIER,
  PROBE_MAX_MS,
  PROBE_JITTER,
  HOLD_CODES,
  EPISODE_IDLE_RESET_MS,
  noteUnavailable,
  noteAvailable,
  snapshot,
  waitForClear,
  _resetForTest,
  _waiterCountForTest,
  _probeAttemptsForTest,
};
