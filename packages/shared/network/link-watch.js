'use strict';

// The wake / network-change monitor shared by the two long-lived dialers:
// the box-side relay client (plugins/relay/src/client.js) and the reach dialer
// (CTM's reach-dialer.js).
//
// Both already have a steady-state liveness ping (10 s x 3 on the relay, 25 s x 2 on reach).
// That ping is the right *floor* — RFC 4787 REQ-5 keeps a NAT mapping alive past two minutes —
// but it is a bad *detector*: after a lid close or a Wi-Fi change the peer is unreachable for
// 30-50 s, because nothing notices until the miss counter fills. This module notices the two
// events that mean "the world moved", within one tick:
//
//   * wake          — the process's own timer did not fire for gapMs (15 s) of wall clock,
//                     which can only mean the machine was suspended;
//   * network_change — the fingerprint of os.networkInterfaces() (the sorted name+address+
//                     family of every non-internal, non-link-local entry) is not the one seen
//                     last tick. Link-local addresses are excluded: they are not a route
//                     to a peer, and macOS rotates the AWDL/LLW ones on its own.
//
// It does not dial, ping or reconnect: it reports `reason` to `onSuspect`, and the owner (the
// client, the dialer) sends a PING at once and arms its own pong deadline. Steady-state pings
// are unchanged — the event is detected rather than shortening the ping.
//
// Everything that touches time or the OS is injected, so a unit test drives wakes, network
// changes and the interval itself without sleeping.

const os = require('node:os');

const DEFAULT_TICK_MS = 5_000;
const DEFAULT_GAP_MS = 15_000;
const REASON_WAKE = 'wake';
const REASON_NETWORK_CHANGE = 'network_change';

/**
 * A LINK-LOCAL address is never a route to a peer
 * origin, so it must not be a suspect. An interface like `awdl0`/`llw0`
 * (Apple AWDL / low-latency WLAN) rotates its IPv6 link-local `fe80::` address together with its
 * randomized MAC every few minutes, which would otherwise raise the suspect on a path that never moved.
 * IPv4 link-local (`169.254.0.0/16`, APIPA/zeroconf) is the same class of
 * non-routable address. Filtered by SCOPE, never by interface name (a routable address on `awdl0` is
 * still a change).
 */
function _isLinkLocal(address, family) {
  if (family === '6') {
    // fe80::/10 — the first hextet is fe80..febf. A zone suffix (`fe80::1%awdl0`) names the interface,
    // not the address, so it is cut before the test.
    const head = String(address).toLowerCase().split('%')[0].split(':')[0];
    if (!/^[0-9a-f]{1,4}$/.test(head)) return false;
    return (parseInt(head, 16) & 0xffc0) === 0xfe80;
  }
  if (family === '4') {
    const octets = String(address).split('.');
    return octets.length === 4 && octets[0] === '169' && octets[1] === '254';
  }
  return false;
}

/**
 * The fingerprint of an interface map: on which interfaces, which addresses, of which family,
 * sorted so that enumeration order is not a change and stable so that it can be compared.
 * `internal` entries (loopback and the like) are excluded — they never move. Link-local entries
 * (`fe80::/10`, `169.254.0.0/16`) are excluded too: they are not routable to a peer origin and
 * macOS rotates them — see `_isLinkLocal`.
 */
function interfaceFingerprint(interfaces) {
  const entries = [];
  const map = interfaces || {};
  for (const name of Object.keys(map)) {
    const list = map[name];
    if (!Array.isArray(list)) continue;
    for (const addr of list) {
      if (!addr || addr.internal) continue;
      const address = typeof addr.address === 'string' ? addr.address : '';
      if (!address) continue;
      // node reports family as 'IPv4'/'IPv6' on modern releases and as 4/6 on older ones.
      const family = addr.family === 4 || addr.family === 'IPv4' ? '4' : addr.family === 6 || addr.family === 'IPv6' ? '6' : String(addr.family);
      if (_isLinkLocal(address, family)) continue;
      entries.push(`${name}|${address}|${family}`);
    }
  }
  entries.sort();
  return entries.join(',');
}

/** How many fingerprint entries a suspect detail carries (the log line names at most this many). */
const DETAIL_CAP = 8;

/** The entries of a fingerprint string, minus the empty one an empty interface map produces. */
function _fingerprintEntries(fingerprint) {
  return String(fingerprint || '').split(',').filter((entry) => entry !== '');
}

/**
 * The fingerprint entries that appeared / disappeared between two readings — the concrete "what
 * moved" a reset log line needs, so a storm of false suspects can be told from a real interface move.
 * Capped at `DETAIL_CAP` each (a machine with dozens of addresses must not flood the log).
 *
 * @param {string} before the previous fingerprint
 * @param {string} after the current fingerprint
 * @returns {{added: string[], removed: string[]}}
 */
function fingerprintDiff(before, after) {
  const was = new Set(_fingerprintEntries(before));
  const is = new Set(_fingerprintEntries(after));
  const added = [];
  const removed = [];
  for (const entry of is) if (!was.has(entry) && added.length < DETAIL_CAP) added.push(entry);
  for (const entry of was) if (!is.has(entry) && removed.length < DETAIL_CAP) removed.push(entry);
  return { added, removed };
}

/**
 * Watch this process for a wake or a network change.
 *
 * @param {{onSuspect?: (reason: 'wake'|'network_change', detail?: {gapMs?: number, added?: string[],
 *          removed?: string[]}) => void, now?: () => number, interfaces?: () => object,
 *          setIntervalImpl?: Function, clearIntervalImpl?: Function, tickMs?: number, gapMs?: number}} [options]
 *        onSuspect is called at most once per tick, `wake` winning when both are true: a
 *        suspend/resume usually moves the address too, and reporting it twice would arm two
 *        deadlines for one event. The SECOND argument is the suspect detail — `{ gapMs }` for a
 *        wake, `{ added, removed }` for a fingerprint change — and a one-argument caller ignores it.
 * @returns {{stop: () => boolean, fingerprint: () => string, tick: () => (string|null)}}
 *        `tick()` is exposed for the tests (and any owner that wants to drive detection off its
 *        own clock); production never calls it.
 */
function createLinkWatch(options = {}) {
  const onSuspect = typeof options.onSuspect === 'function' ? options.onSuspect : () => {};
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const interfaces = typeof options.interfaces === 'function' ? options.interfaces : () => os.networkInterfaces();
  const setIntervalImpl = typeof options.setIntervalImpl === 'function' ? options.setIntervalImpl : setInterval;
  const clearIntervalImpl = typeof options.clearIntervalImpl === 'function' ? options.clearIntervalImpl : clearInterval;
  const tickMs = Number.isFinite(options.tickMs) && options.tickMs > 0 ? options.tickMs : DEFAULT_TICK_MS;
  const gapMs = Number.isFinite(options.gapMs) && options.gapMs > 0 ? options.gapMs : DEFAULT_GAP_MS;

  function readFingerprint() {
    try {
      return interfaceFingerprint(interfaces());
    } catch (err) {
      // An interface read that throws is not a network change: `null` means "unknown", and an
      // unknown reading never fires (it would otherwise report on the first tick after any
      // transient enumeration failure).
      void err;
      return null;
    }
  }

  // Seeded at construction: the first tick compares against the state the process started in,
  // so a change that lands between construction and the first tick is still seen, and the
  // first tick is never itself reported.
  let lastTickAt = now();
  let lastFingerprint = readFingerprint();
  let stopped = false;

  function tick() {
    if (stopped) return null;
    const at = now();
    const gap = at - lastTickAt;
    let reason = null;
    // Name the trigger — the observed gap for a wake, the fingerprint delta for a change.
    let detail = null;
    if (gap > gapMs) {
      reason = REASON_WAKE;
      detail = { gapMs: Math.max(0, gap) };
    }
    lastTickAt = at;
    const fingerprint = readFingerprint();
    if (fingerprint !== null) {
      if (reason === null && lastFingerprint !== null && fingerprint !== lastFingerprint) {
        reason = REASON_NETWORK_CHANGE;
        detail = fingerprintDiff(lastFingerprint, fingerprint);
      }
      lastFingerprint = fingerprint;
    }
    if (reason === null) return null;
    try {
      onSuspect(reason, detail);
    } catch (err) {
      // A consumer's fault must not stop the monitor: the interval keeps running and the next
      // event is still delivered.
      void err;
    }
    return reason;
  }

  const timer = setIntervalImpl(tick, tickMs);
  // Never hold a process open for this: it is a detector, not work.
  if (timer && typeof timer.unref === 'function') timer.unref();

  function stop() {
    if (stopped) return false;
    stopped = true;
    if (timer !== null && timer !== undefined) {
      try {
        clearIntervalImpl(timer);
      } catch (err) {
        /* expected: an interval that already fired and was cleared is a no-op */
        void err;
      }
    }
    return true;
  }

  return { stop, tick, fingerprint: () => lastFingerprint };
}

module.exports = {
  createLinkWatch,
  interfaceFingerprint,
  fingerprintDiff,
  DETAIL_CAP,
  DEFAULT_TICK_MS,
  DEFAULT_GAP_MS,
  REASON_WAKE,
  REASON_NETWORK_CHANGE,
};
