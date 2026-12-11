'use strict';

// The HUB's per-(machine, minute) LINK TRUTH for a relayed session — how long the hub -> box
// round trip took, and how many milliseconds of the minute the viewer link was not open.
//
// The relay already measures ONE thing per owner-input write: `lib/relay-upstream-health.js` pings
// the box and the pong is the far end's receipt for every frame written before the ping
// It kept no history — a pong cleared the probe and the RTT was
// discarded, so "how slow was the link while the keys felt slow?" had no answer. This module keeps
// the answer, per machine, per minute: a small RTT histogram plus the milliseconds the link was
// down. It is PURE report-only state (no control flow reads it back) and bounded (oldest machine /
// oldest minute / oldest interval evicted first), so a long-lived hub cannot grow it per session.
//
// Module state, like lib/relay-input-rollup.js: the clock is the caller's (`deps.now`), and nothing
// here requires the relay back, so lib/** stays acyclic.

const MINUTE_MS = 60000;
const MAX_MACHINES = 64; // bounded: the oldest machine is evicted first (Map keeps insertion order)
const MAX_MINUTES = 8; // per machine: the last 8 one-minute RTT buckets
const MAX_INTERVALS = 16; // per machine: the last 16 closed/live "link not open" intervals
const MAX_RTT_SAMPLES = 1024; // per minute: a link that pinged more than this in a minute is already saturated

// machine -> { openCount, intervals: [{ from, to|null }], rtt: Map<minuteStart, number[]> }
const _machines = new Map();

function _str(value, max = 200) {
  if (value === undefined || value === null) return '';
  return String(value).slice(0, max);
}

function _now(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  return typeof d.now === 'function' ? Number(d.now()) : Date.now();
}

function _minuteStart(at) {
  return Math.floor(Number(at) / MINUTE_MS) * MINUTE_MS;
}

function _machine(id) {
  let entry = _machines.get(id);
  if (!entry) {
    while (_machines.size >= MAX_MACHINES) _machines.delete(_machines.keys().next().value);
    entry = { openCount: 0, intervals: [], rtt: new Map() };
    _machines.set(id, entry);
  }
  return entry;
}

function _rttBucket(entry, minuteStart) {
  let values = entry.rtt.get(minuteStart);
  if (!values) {
    while (entry.rtt.size >= MAX_MINUTES) entry.rtt.delete(entry.rtt.keys().next().value);
    values = [];
    entry.rtt.set(minuteStart, values);
  }
  return values;
}

/**
 * Record one probe-pong round trip for `machine` into its current-minute bucket. Called by
 * lib/relay-upstream-health.js's `notePong` (the pong is the far end's receipt; the RTT is
 * `now - probe.pingAt`). A non-finite or negative sample is ignored, never recorded as 0.
 */
function noteProbeRtt(machine, rttMs, deps) {
  const id = _str(machine);
  const ms = Number(rttMs);
  if (!id || !Number.isFinite(ms) || ms < 0) return;
  const entry = _machine(id);
  const values = _rttBucket(entry, _minuteStart(_now(deps)));
  if (values.length < MAX_RTT_SAMPLES) values.push(ms);
}

/** A viewer/control link became ready (the box's `hello`). Opens the machine's up-window. */
function noteLinkOpen(machine, deps) {
  const id = _str(machine);
  if (!id) return;
  const now = _now(deps);
  const entry = _machine(id);
  entry.openCount += 1;
  if (entry.openCount === 1) {
    // The pre-open "down" interval ends here. Before any open there is no start stamp, so the
    // pre-first-open period is deliberately NOT counted (see linkStatsFor's contract below).
    const last = entry.intervals[entry.intervals.length - 1];
    if (last && last.to == null) last.to = now;
  }
}

/** A link closed. When the machine's last open link closes, a "not open" interval begins. */
function noteLinkClosed(machine, deps) {
  const id = _str(machine);
  if (!id) return;
  const now = _now(deps);
  const entry = _machine(id);
  if (entry.openCount <= 0) return; // a close for a link this module never saw open (or a double close)
  entry.openCount -= 1;
  if (entry.openCount === 0) {
    entry.intervals.push({ from: now, to: null });
    while (entry.intervals.length > MAX_INTERVALS) entry.intervals.shift();
  }
}

function _percentile(sorted, q) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index];
}

/**
 * The link fields for (machine, minute): `linkRttP50Ms`/`linkRttP95Ms` over the minute's pong
 * RTTs, and `linkDownMs` = the milliseconds of that minute the machine had no open link.
 *
 * `linkDownMs` counts only intervals between a close this module observed and a later open. A
 * machine whose first open we never saw contributes 0 (there is no start stamp to measure from) —
 * an unknown is reported as 0, never as a fabricated minute of downtime.
 */
function linkStatsFor(machine, minuteStartMs, deps) {
  const id = _str(machine);
  const start = Number(minuteStartMs);
  const entry = _machines.get(id);
  if (!entry || !Number.isFinite(start)) return { rttP50Ms: 0, rttP95Ms: 0, linkDownMs: 0, rttSamples: 0 };
  const end = start + MINUTE_MS;
  const sorted = (entry.rtt.get(start) || []).slice().sort((a, b) => a - b);
  const now = _now(deps);
  let downMs = 0;
  for (const interval of entry.intervals) {
    const from = Number(interval.from);
    if (!Number.isFinite(from)) continue;
    const to = interval.to == null ? now : Number(interval.to);
    if (!Number.isFinite(to)) continue;
    const lo = Math.max(from, start);
    const hi = Math.min(to, end);
    if (hi > lo) downMs += hi - lo;
  }
  return {
    rttP50Ms: _percentile(sorted, 0.5),
    rttP95Ms: _percentile(sorted, 0.95),
    linkDownMs: Math.round(downMs),
    rttSamples: sorted.length,
  };
}

/** Test seam: the histogram and interval ledger are process-lifetime module state. */
function _resetForTests() {
  _machines.clear();
}

module.exports = {
  MINUTE_MS,
  MAX_MACHINES,
  MAX_MINUTES,
  MAX_INTERVALS,
  noteProbeRtt,
  noteLinkOpen,
  noteLinkClosed,
  linkStatsFor,
  _resetForTests,
};
