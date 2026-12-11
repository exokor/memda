'use strict';

// The hub's
// per-box LINK QUALITY ESTIMATOR.
//
// A fixed liveness deadline (one 4000 ms pong, lib/relay-upstream-health.js) tears a LIVE link
// down whenever the path is merely slow, so a deadline must FOLLOW the
// measured RTT (public/m/reconnect-policy.js createWsLiveness).
//
// What this module is. One estimator per machineInstanceId, shared by that box's viewer and
// control links (both cross the same path). It keeps RFC 6298 state from probe pongs — SRTT, RTTVAR,
// RTO with α=1/8, β=1/4, K=4, G=100 ms — and turns it into the deadlines the probe arms
// (slowAfterMs, hardAfterMs) and into one ordered TIER: good · fair · poor · down, with fast-down
// / 20 s slow-up hysteresis. The estimate survives a reconnect of the same box: only a hub
// restart (a fresh process) starts from "no samples", which reads as fair, never good.
//
// The RFC 6298 math is a verbatim PORT of public/m/reconnect-policy.js:122-177 (that file is a browser
// IIFE and cannot be required from lib/); tests/link-quality.test.js (describe `link-quality-phone-parity`)
// loads the phone file in a vm context and pins that both give the same deadline for the same RTT sequence.
//
// The estimator also
//   Starts a new EPOCH on a wake/network change (`resetEpoch`): srtt/rttvar/samples, the reconnect
//        history, probeOverdue, dialFailed, lastInboundAt and the upgrade hold are cleared, the tier reads
//        as fair, and an RTT sample whose probe was armed BEFORE the epoch is dropped (Karn — on macOS
//        libuv's monotonic clock counts suspend, so such a sample is a sleep, not an RTT);
//   Leaves `down` on the first evidence that is better (a link hello is proof of life), with no
//        hold, landing on _worse(raw, 'fair') so `down` never jumps straight to `good`;
//   Logs one `[link-quality] tier …` line per APPLIED change (see `_setTier`).
//
// PURE: no timers, no I/O, no CTM_* reads. `deps.now()` is the only clock; the caller (lib/
// link-quality-wiring.js) owns every timer and every flag decision.

const TIER = Object.freeze({ GOOD: 'good', FAIR: 'fair', POOR: 'poor', DOWN: 'down' });

const DEFAULTS = Object.freeze({
  srttAlpha: 1 / 8, rttvarBeta: 1 / 4, k: 4, granularityMs: 100, // RFC 6298
  slowMinMs: 2500, slowMaxMs: 10000, // phone parity (reconnect-policy.js WS_MIN/MAX_PONG_DEADLINE_MS)
  hardMinMs: 12000, hardMaxMs: 30000, hardRtoMultiple: 3,
  deadAfterMs: 45000, // phone parity (reconnect-policy.js WS_DEAD_AFTER_MS)
  goodMaxRtoMs: 1000, fairMaxRtoMs: 3000,
  churnWindowMs: 300000, churnPoorCount: 3,
  upgradeHoldMs: 20000,
  boxBusyBlockedMs: 1000,
  boxMetaFreshMs: 60000, // "in the last minute"
  probeTimeoutMinMs: 3000, probeTimeoutMaxMs: 15000, probeTimeoutRtoMultiple: 2,
});

/** Bounded (the DROP_LEDGER_MAX pattern of lib/relay-upstream-health.js): the least-recently-observed box is evicted. */
const MAX_MACHINES = 256;

const RANK = Object.freeze({ good: 0, fair: 1, poor: 2, down: 3 });

const _estimators = new Map(); // machineInstanceId -> estimator (Map order = recency; touched entries move to the end)

let _log = (line) => console.log(line);

/**
 * ONE line per APPLIED tier change — the log line an incident could not be
 * read back from (zero `tier=` lines in ctm.log, so the server's tier at the moment
 * the page said "unreachable" is unknown). `reason` is `evaluate` for an observation and `epoch` for
 * `resetEpoch`. A logging fault must never break the estimator its caller is feeding.
 */
function _logTier(machine, from, to, rto, reason) {
  try {
    _log(`[link-quality] tier id=${machine} from=${from} to=${to} rtoMs=${rto} reason=${reason}`);
  } catch {
    // expected: a logging fault must never break the tier change it describes
  }
}

function _num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function _clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }

function _worse(a, b) { return RANK[a] >= RANK[b] ? a : b; }

function _create(machine, deps) {
  const cfg = DEFAULTS;
  let clock = deps && typeof deps.now === 'function' ? deps.now : Date.now;
  let srttMs = 0;
  let rttvarMs = 0;
  let samples = 0;
  let lastInboundAt = 0;
  let probeOverdue = false;
  let dialFailed = false;
  // How many of this box's links are open (the wiring reports it). null = never reported: the pure
  // contract (dead = 45 s with no inbound). 0 = every link was closed ON PURPOSE (idle close),
  // which is not evidence the box is down — a link we closed carries no inbound by construction.
  let openLinks = null;
  const reconnects = []; // timestamps inside churnWindowMs (bounded by the window AND a hard cap)
  let meta = null; // { load1, mainLoopBlockedMs, at }
  // The APPLIED tier and the pending upgrade (the better tier seen continuously since `betterSince`).
  let current = TIER.FAIR; // No samples reads as fair for policy, never good
  let betterSince = null;
  let betterTarget = null;
  // When the current epoch started (ms, this estimator's clock). 0 = the process's own start,
  // so a sample can only be pre-epoch after a real `resetEpoch`.
  let epochStartedAt = 0;
  const listeners = new Set();

  const now = () => _num(clock(), 0);

  function rtoMs() {
    if (samples === 0) return cfg.slowMinMs;
    // RFC 6298 section 2.3: RTO <- SRTT + max(G, K*RTTVAR); rounded exactly as the phone's pongDeadlineMs.
    return Math.round(srttMs + Math.max(cfg.granularityMs, cfg.k * rttvarMs));
  }

  function slowAfterMs() { return _clamp(rtoMs(), cfg.slowMinMs, cfg.slowMaxMs); }
  function hardAfterMs() { return _clamp(cfg.hardRtoMultiple * rtoMs(), cfg.hardMinMs, cfg.hardMaxMs); }
  function probeTimeoutMs() { return _clamp(cfg.probeTimeoutRtoMultiple * rtoMs(), cfg.probeTimeoutMinMs, cfg.probeTimeoutMaxMs); }

  function isDead(at = now()) { return lastInboundAt > 0 && at - lastInboundAt >= cfg.deadAfterMs; }

  function _reconnects5m(at) {
    while (reconnects.length && at - reconnects[0] > cfg.churnWindowMs) reconnects.shift();
    return reconnects.length;
  }

  /** The tier the observations say RIGHT NOW, before hysteresis. */
  function _rawTier(at) {
    if ((openLinks !== 0 && isDead(at)) || dialFailed) return TIER.DOWN;
    const rto = rtoMs();
    if (rto > cfg.fairMaxRtoMs || probeOverdue || _reconnects5m(at) >= cfg.churnPoorCount) return TIER.POOR;
    if (samples === 0 || rto > cfg.goodMaxRtoMs) return TIER.FAIR;
    return TIER.GOOD;
  }

  function cause(at = now()) {
    // The chip names a cause only
    // from EVIDENCE. `box-busy` is the box's own meta saying so (unchanged). `network` is claimed ONLY
    // when fresh box meta (≤ boxMetaFreshMs, and NOT box-busy — see the first line) exists AND the
    // measured RTO is past goodMaxRtoMs. With no box meta at all there is nothing to blame but a slow
    // link, so the cause is '' (the chip shows `Slow link to <box>` with no blame — the page
    // already renders that). RTO/tier math is untouched.
    const fresh = !!meta && at - meta.at <= cfg.boxMetaFreshMs;
    if (fresh && _num(meta.mainLoopBlockedMs, 0) >= cfg.boxBusyBlockedMs) return 'box-busy';
    if (fresh && samples > 0 && rtoMs() > cfg.goodMaxRtoMs) return 'network';
    return '';
  }

  function snapshot() {
    const at = now();
    return {
      machine,
      tier: current,
      srttMs: Math.round(srttMs),
      rttvarMs: Math.round(rttvarMs),
      rtoMs: rtoMs(),
      samples,
      lastInboundAt,
      reconnects5m: _reconnects5m(at),
      cause: cause(at),
      boxLoad1: meta ? meta.load1 : null,
    };
  }

  function _setTier(next, reason = 'evaluate') {
    if (next === current) return;
    const from = current;
    current = next;
    _logTier(machine, from, next, rtoMs(), reason); // One line per APPLIED change
    if (!listeners.size) return;
    const snap = snapshot();
    for (const fn of [...listeners]) {
      try { fn(snap); } catch { /* expected: a listener fault must never break the estimator its caller is feeding */ }
    }
  }

  /** Fast down, slow up (20 s continuous), and never down -> good in one step. */
  function _evaluate() {
    const at = now();
    const raw = _rawTier(at);
    if (RANK[raw] > RANK[current]) { betterSince = null; betterTarget = null; _setTier(raw); return current; }
    if (RANK[raw] === RANK[current]) { betterSince = null; betterTarget = null; return current; }
    // `down` is a claim that the box is GONE, and a completed link hello (or
    // any inbound frame) is direct proof it is not — gRPC calls that state READY once the handshake
    // succeeded, memberlist clears suspicion on alive. So leaving `down` takes no hold: apply
    // _worse(raw, 'fair') on this evaluation. Every other upgrade keeps the 20 s hold below, and `down`
    // still never jumps straight to `good`.
    if (current === TIER.DOWN) {
      betterSince = null;
      betterTarget = null;
      _setTier(_worse(raw, TIER.FAIR));
      return current;
    }
    // raw is BETTER than the applied tier: it must hold continuously; the target is the WORST better
    // tier seen inside the hold (a dip back to `current` resets the hold above).
    if (betterSince === null) { betterSince = at; betterTarget = raw; return current; }
    betterTarget = _worse(betterTarget, raw);
    if (at - betterSince < cfg.upgradeHoldMs) return current;
    const target = current === TIER.DOWN && betterTarget === TIER.GOOD ? TIER.FAIR : betterTarget;
    betterSince = target === raw ? null : at; // a down -> fair step starts the next hold at once
    betterTarget = target === raw ? null : raw;
    _setTier(target);
    return current;
  }

  function touch() {
    _estimators.delete(machine);
    _estimators.set(machine, api);
  }

  const api = {
    machine,
    _setClock(fn) { if (typeof fn === 'function') clock = fn; },
    /** (Karn): a sample only when the probe was armed on the link's CURRENT generation. */
    observeRtt(rttMs, gen = {}) {
      touch();
      if (gen && gen.generation !== undefined && gen.currentGeneration !== undefined
        && Number(gen.generation) !== Number(gen.currentGeneration)) return;
      const sample = _num(rttMs, -1);
      if (!(sample >= 0)) return;
      // (Karn): the probe was armed `rttMs` ago, so it was in flight across this
      // epoch's start — its "RTT" may be a suspend the epoch exists to forget (macOS libuv's monotonic
      // clock counts sleep: libuv darwin.c uses mach_continuous_time, totalMs≈508000). Ambiguous
      // sample, not a sample. `epochStartedAt > 0` is "an epoch really started": 0 is the process's own
      // start (a probe cannot be armed before it exists), and a caller's clock may legitimately read 0.
      if (epochStartedAt > 0 && now() - sample < epochStartedAt) return;
      // RFC 6298 sections 2.2/2.3 in the RFC's order: the deviation term uses the OLD srtt.
      if (samples === 0) {
        srttMs = sample;
        rttvarMs = sample / 2;
      } else {
        rttvarMs = (1 - cfg.rttvarBeta) * rttvarMs + cfg.rttvarBeta * Math.abs(srttMs - sample);
        srttMs = (1 - cfg.srttAlpha) * srttMs + cfg.srttAlpha * sample;
      }
      samples += 1;
      _evaluate();
    },
    /** Any inbound byte proves the path alive. */
    observeInbound(_bytes) {
      touch();
      lastInboundAt = now();
      dialFailed = false;
      _evaluate();
    },
    observeReconnect(_reason) {
      touch();
      reconnects.push(now());
      if (reconnects.length > 64) reconnects.shift();
      _evaluate();
    },
    observeBoxMeta(boxMeta = {}) {
      touch();
      meta = {
        load1: boxMeta && boxMeta.load1 != null && Number.isFinite(Number(boxMeta.load1)) ? Number(boxMeta.load1) : null,
        mainLoopBlockedMs: boxMeta && Number.isFinite(Number(boxMeta.mainLoopBlockedMs)) ? Number(boxMeta.mainLoopBlockedMs) : 0,
        at: now(),
      };
    },
    noteProbeOverdue(overdue) { probeOverdue = overdue === true; _evaluate(); },
    noteDialFailed() { dialFailed = true; _evaluate(); },
    noteOpen() { dialFailed = false; _evaluate(); },
    noteOpenLinks(count) { openLinks = Math.max(0, Math.floor(_num(count, 0))); _evaluate(); },
    /**
     * Start a new epoch — the path changed under this box (a wake, or a
     * network change), so every observation made on the OLD path is forgotten and the estimate reads as
     * `fair` until the new path is measured (unknown is fair, never good). `openLinks` (how many of
     * the box's links the wiring reports) and `meta` (the box's own load) describe the BOX, not the path,
     * so they survive. `observeRtt` drops a probe armed before this instant (Karn).
     */
    resetEpoch(reason) {
      srttMs = 0;
      rttvarMs = 0;
      samples = 0;
      reconnects.length = 0;
      probeOverdue = false;
      dialFailed = false;
      lastInboundAt = 0;
      betterSince = null;
      betterTarget = null;
      epochStartedAt = now();
      _setTier(TIER.FAIR, 'epoch'); // notifies only when the tier actually moved
    },
    get epochStartedAt() { return epochStartedAt; },
    rtoMs,
    slowAfterMs,
    hardAfterMs,
    probeTimeoutMs,
    isDead: () => isDead(),
    tier: () => _evaluate(),
    cause: () => cause(),
    snapshot: () => { _evaluate(); return snapshot(); },
    onTierChange(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
  return api;
}

/** One estimator per machineInstanceId. `deps.now()` is the only clock (re-bound when a caller passes one). */
function forMachine(machineInstanceId, deps) {
  const machine = String(machineInstanceId == null ? '' : machineInstanceId).slice(0, 200);
  let est = _estimators.get(machine);
  if (!est) {
    if (_estimators.size >= MAX_MACHINES) _estimators.delete(_estimators.keys().next().value);
    est = _create(machine, deps);
    _estimators.set(machine, est);
  } else if (deps && typeof deps.now === 'function') {
    est._setClock(deps.now);
  }
  return est;
}

/** The estimator for a machine if one exists — never creates (a reader must not allocate per row). */
function peek(machineInstanceId) {
  return _estimators.get(String(machineInstanceId == null ? '' : machineInstanceId).slice(0, 200)) || null;
}

/**
 * Start a NEW EPOCH on every estimator, so no box keeps an estimate measured on the
 * path that just changed. The path-reset handler calls exactly this name (`require('./link-quality').resetEpoch(reason)`)
 * from its path-reset handler (wake / network change). Returns how many estimators were reset (0 when
 * nothing is measured yet).
 *
 * @param {string} [reason]  the path-reset reason ('wake', 'network_change', …), for the tier log line
 * @returns {number}
 */
function resetEpoch(reason) {
  let count = 0;
  // Snapshot: an estimator's own reset never mutates the map, but iterating values() while a future
  // reset could re-insert a key is exactly the kind of aliasing that turns into a skipped entry.
  for (const est of [..._estimators.values()]) { est.resetEpoch(reason); count += 1; }
  return count;
}

/** Test seam: capture the tier lines. A non-function restores console.log (the wiring's own seam). */
function _setLogForTests(fn) { _log = typeof fn === 'function' ? fn : (line) => console.log(line); }

function _resetForTests() { _estimators.clear(); _setLogForTests(null); }

module.exports = { TIER, DEFAULTS, MAX_MACHINES, forMachine, peek, resetEpoch, _setLogForTests, _resetForTests };
