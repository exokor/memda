'use strict';

// The relay-traffic rise and pace signals: the SHARP-RISE alert and the PRE-CAP
// pace warning over the per-peer × stream × direction byte ledger
// (lib/peer-traffic-accounting.js). Two separate, independent signals:
//
//   * RISE: an hour fires when its bytes exceed
//       max(RISE_RATIO × trailing-7-day median of that hour series, RISE_FLOOR_BYTES)
//     evaluated per peerId AND for the total, and separately for each direction (in/out). A UTC
//     DAY fires when it exceeds max(DAY_RATIO × trailing-7-day daily mean, DAY_FLOOR_BYTES). No rise
//     is evaluated with less than 24 h of history. The alert names the top 3 streams by growth
//     (bytes this hour vs that stream's own baseline median). A rise is an EPISODE: it opens on the
//     first crossing hour and stays open while later hours still cross; the episode's start hour is
//     part of its fingerprint, so a single sustained regime is ONE alert, never one per hour.
//     Adds an ABSOLUTE ceiling (rule 'absolute'): an hour whose TOTAL bytes (all peers, both
//     directions) exceed ABS_HOUR_BYTES fires with NO history at all, so every fresh ledger — a new
//     install, a reset — is not blind for its first day. Each rise verdict names which rule fired
//     (`rule: 'ratio' | 'absolute'`).
//   * PACE: fires when `used_30d ≥ 80% of bytes_30d`, or when the trailing-24 h rate projects
//     `used_30d ≥ bytes_30d` before `reset_at`. It reads the relay client's QUOTA frame
//     `{ used_30d, bytes_30d, reset_at, state }` — an INPUT here, never a second byte store. When the
//     quota alone carries no rate, the trailing 24 h total is summed from the same ledger `series`.
//     Adds a LEDGER-INDEPENDENT slope signal over the runner's own `{at, used_30d}` samples of
//     that frame: it fires when the slope over ≥ 30 min exceeds ABS_HOUR_BYTES/h, or projects the cap
//     within 48 h. The frame counts ALL relay bytes, not only the ones this box's code paths account.
//
// `evaluate` is PURE (inputs in, verdict out) so the replay test drives it with a synthetic fixture;
// a thin RUNNER holds the episode/dismissal state, writes ONE structured log line per fingerprint,
// and is evaluated on a timer (≤ hourly — never on the request path). Dismissals are stored SERVER
// side (`<dataDir>/relay-traffic-dismissals.json`) so every browser agrees.
//
// Everything here is bounded, fs/timer functions are injected, and no byte store is invented: the
// ledger stays the ONE accounting module.

const fs = require('node:fs');
const path = require('node:path');
const { callbackify } = require('node:util');
const { getDataDir } = require('./data-dir');
const flags = require('./env-flags');
// The ONE feature registry, so the top producer a rise names is the SAME feature the
// budget enforces (a stream is `ingress:<feature>` for a relay ingress, else a dial purpose).
const registry = require('./relay-budget-registry');
// The platform seam: the atomic-replace rule (`renameReplace`) and the owner-only file mode, so this
// file adds no raw rename / mode-literal site to the platform-seam lint (the daily-backup-ledger idiom).
const { renameReplace } = require('@memda/shared/platform/fs-replace.js');
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');

const RISE_RATIO = 3; // Fires above 3× the trailing-7-day hourly median for that hour (was 4)
const RISE_FLOOR_BYTES = 250e6; // 250 MB
const DAY_RATIO = 2;
const DAY_FLOOR_BYTES = 2e9; // 2 GB
const PACE_WARN_PCT = 80;
// "no rise is evaluated with less than 24 h of history".
const MIN_HISTORY_HOURS = 24;

// --- The relay rise/pace v2 signal ------------------------------------------
//
// The relay rate signal is BOX-SIDE and kept at 5-minute resolution — this box's `via:'relay'`
// bytes (sender legs + ingress). The runner reads two trailing windows off the ledger's 5-minute ring:
//   * LONG  (60 min) — the rate the rise is judged on, and the window the top producers are named from;
//   * SHORT (15 min) — the freshness guard: the rise only fires while the short window is still at least
//     a quarter of the threshold (the SRE "long to be sure, short to be current" two-window rule).
// Fire when the LONG window ≥ ABS_RISE_BYTES_PER_HOUR (history-free), OR (only with ≥ 24 h of
// history) LONG ≥ max(3 × median(7-day hourly relay series), 250 MB).
const ABS_RISE_BYTES_PER_HOUR = 2 ** 30; // 1 GiB, the history-free absolute floor
const SHORT_WINDOW_MS = 15 * 60_000;
const LONG_WINDOW_MS = 60 * 60_000;
// The two pre-cap steps. Each is its own fingerprint (a step change is a new ask).
const PACE_STEPS_PCT = Object.freeze([80, 90]);
// The Pacific zone every owner-facing time is rendered in (never UTC to the owner).
const PACIFIC_TZ = 'America/Los_Angeles';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

// A HISTORY-FREE absolute ceiling. The ratio rule needs 24 h of history, so every fresh
// ledger (a new install, a ledger reset) is blind for a day; the incident this pins down exhausted a
// 30-day quota in 9 hours. An hour whose TOTAL bytes (all peers, both directions) exceed this fires a
// rise even with no history. 1 GiB = 2**30.
const ABS_HOUR_BYTES = 2 ** 30;
// The runner samples the relay QUOTA frame each tick and keeps the last ≤ 48 samples. The
// ledger only sees bytes this box's own code paths account, while the quota frame sees ALL relay
// bytes — so a slope over as little as 30 min of samples is an independent second signal.
const QUOTA_SLOPE_MIN_MS = 30 * 60 * 1000;
const QUOTA_PROJECT_HORIZON_MS = 48 * HOUR_MS;
const QUOTA_SAMPLES_MAX = 48;
const QUOTA_SAMPLES_FILE = 'relay-quota-samples.json';

// "a new episode opens after ≥ 6 h below threshold". Episodes are maximal runs of consecutive
// crossing hours, so this constant only names the lull that makes a fresh episode read as new; it is
// not needed to segment the hourly run (a gap hour already closes it).
const EPISODE_LULL_HOURS = 6;

const DISMISS_FILE = 'relay-traffic-dismissals.json';
// Fired-evaluation cadence. The v2 rise is evaluated every 5 min so the owner is warned
// within minutes of a sharp rise, not up to an hour later. The v1 hourly evaluator is clamped to at most
// hourly by `createRunner`; the 5-min cadence is faster than both, never slower.
const RUNNER_INTERVAL_MS = 5 * 60_000;

function hourKey(ms) {
  const at = Number.isFinite(ms) ? ms : Date.now();
  return new Date(at).toISOString().slice(0, 13);
}

function dayKey(ms) {
  const at = Number.isFinite(ms) ? ms : Date.now();
  return new Date(at).toISOString().slice(0, 10);
}

function _num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function _round2(value) {
  return Math.round(value * 100) / 100;
}

/** The median of a numeric array (0 for an empty one). Never mutates the input. */
function median(values) {
  const nums = (Array.isArray(values) ? values : []).map((v) => _num(v, 0)).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

// --- input normalisation ------------------------------------------------------------------------

/**
 * The total-scope per-direction hour maps from `hourlySeries()`'s dense rows
 * (`{hourUtc, bytes, bytesIn, bytesOut}`).
 *
 * The median is over "the hours the ledger HOLDS", but `hourlySeries()` is DENSE: it zero-fills
 * every hour of its window, including the days before the ledger's first byte, so a naive median over
 * its rows collapses to zero on any install younger than the window and the alert then fires on
 * `RISE_FLOOR_BYTES` alone with no ratio (observed on a dev instance). Drop the LEADING all-zero run —
 * the hours before the first byte the ledger holds; an INTERIOR zero hour is a real observation and
 * stays in.
 */
function _seriesMaps(series) {
  const inMap = new Map();
  const outMap = new Map();
  for (const row of Array.isArray(series) ? series : []) {
    const hour = row && typeof row.hourUtc === 'string' ? row.hourUtc : null;
    if (!hour) continue;
    inMap.set(hour, (inMap.get(hour) || 0) + _num(row.bytesIn, 0));
    outMap.set(hour, (outMap.get(hour) || 0) + _num(row.bytesOut, 0));
  }
  const hours = [...inMap.keys()].sort();
  const firstHeld = hours.find((hour) => (inMap.get(hour) || 0) + (outMap.get(hour) || 0) > 0);
  if (firstHeld === undefined) return { in: new Map(), out: new Map() };
  for (const hour of hours) {
    if (hour >= firstHeld) break;
    inMap.delete(hour);
    outMap.delete(hour);
  }
  return { in: inMap, out: outMap };
}

/** peerId -> { in: Map<hour, bytes>, out: Map<hour, bytes> } from the ledger `rollup()` rows. */
function _peerMaps(rollupRows) {
  const peers = new Map();
  for (const row of Array.isArray(rollupRows) ? rollupRows : []) {
    const peerId = row && typeof row.peerId === 'string' ? row.peerId : null;
    const hour = row && typeof row.hourUtc === 'string' ? row.hourUtc : null;
    const direction = row && (row.direction === 'in' || row.direction === 'out') ? row.direction : null;
    if (!peerId || !hour || !direction) continue;
    let peer = peers.get(peerId);
    if (!peer) {
      peer = { in: new Map(), out: new Map() };
      peers.set(peerId, peer);
    }
    const map = peer[direction];
    map.set(hour, (map.get(hour) || 0) + _num(row.bytes, 0));
  }
  return peers;
}

/** The dense hour range [firstHour..currentHour] so a sparse peer series reads gaps as real zeros. */
function _densify(map, currentHour) {
  if (!map.size) return map;
  const hours = [...map.keys()].sort();
  const firstMs = Date.parse(`${hours[0]}:00:00.000Z`);
  const lastMs = Date.parse(`${currentHour}:00:00.000Z`);
  if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs)) return map;
  for (let at = firstMs; at <= lastMs; at += HOUR_MS) {
    const key = hourKey(at);
    if (!map.has(key)) map.set(key, 0);
  }
  return map;
}

// --- the hourly rise ------------------------------------------------------------------

/**
 * The set of hours that cross the hourly threshold, each against the trailing median of the hours
 * BEFORE it (the ledger's own history, capped at 7 days by the caller's series width). An hour with
 * fewer than `MIN_HISTORY_HOURS` prior hours is never evaluated.
 */
function _crossingHours(dirMap) {
  const hours = [...dirMap.keys()].sort();
  const crossing = new Set();
  const prior = [];
  for (const hour of hours) {
    if (prior.length >= MIN_HISTORY_HOURS) {
      const base = median(prior);
      const threshold = Math.max(RISE_RATIO * base, RISE_FLOOR_BYTES);
      if ((dirMap.get(hour) || 0) > threshold) crossing.add(hour);
    }
    prior.push(dirMap.get(hour) || 0);
  }
  return crossing;
}

/** Walk back from `currentHour` while every earlier hour still crosses — the episode start. */
function _episodeStartHour(crossing, currentHour) {
  let start = currentHour;
  let cursor = Date.parse(`${currentHour}:00:00.000Z`);
  while (Number.isFinite(cursor)) {
    const prev = hourKey(cursor - HOUR_MS);
    if (!crossing.has(prev)) break;
    start = prev;
    cursor -= HOUR_MS;
  }
  return start;
}

/** The top 3 streams by growth at `currentHour`: bytes this hour vs that stream's own baseline median. */
function _topStreams(streamRows, currentHour) {
  const byStream = new Map(); // stream -> Map<hour, bytes>
  for (const row of Array.isArray(streamRows) ? streamRows : []) {
    const stream = row && typeof row.stream === 'string' && row.stream ? row.stream : null;
    const hour = row && typeof row.hourUtc === 'string' ? row.hourUtc : null;
    if (!stream || !hour) continue;
    let map = byStream.get(stream);
    if (!map) {
      map = new Map();
      byStream.set(stream, map);
    }
    map.set(hour, (map.get(hour) || 0) + _num(row.bytes, 0));
  }
  const out = [];
  for (const [stream, map] of byStream) {
    const bytes = map.get(currentHour) || 0;
    const history = [...map.keys()].filter((h) => h < currentHour).map((h) => map.get(h) || 0);
    const baselineMedian = median(history);
    out.push({ stream, bytes, baselineMedian, growth: bytes - baselineMedian });
  }
  return out
    .sort((a, b) => (b.growth - a.growth) || (b.bytes - a.bytes) || a.stream.localeCompare(b.stream))
    .slice(0, 3)
    .map(({ stream, bytes, baselineMedian }) => ({ stream, bytes, baselineMedian }));
}

function _riseFor({ scope, peerId, direction, dirMap, streamRows, currentHour }) {
  const hours = [...dirMap.keys()].sort();
  const priorHours = hours.filter((h) => h < currentHour);
  if (priorHours.length < MIN_HISTORY_HOURS) return null;
  const currentBytes = dirMap.get(currentHour) || 0;
  const baselineMedian = median(priorHours.map((h) => dirMap.get(h) || 0));
  const threshold = Math.max(RISE_RATIO * baselineMedian, RISE_FLOOR_BYTES);
  if (!(currentBytes > threshold)) return null;
  const topStreams = _topStreams(streamRows, currentHour);
  const topStream = topStreams.length ? topStreams[0].stream : '';
  const episodeStartHour = _episodeStartHour(_crossingHours(dirMap), currentHour);
  const ratio = baselineMedian > 0 ? _round2(currentBytes / baselineMedian) : null;
  const fingerprint = `rise|${scope}|${peerId || ''}|${direction}|${topStream}|${episodeStartHour}`;
  return {
    kind: 'rise',
    rule: 'ratio',
    scope,
    peerId: scope === 'peer' ? peerId : null,
    direction,
    hourUtc: currentHour,
    bytes: currentBytes,
    baselineMedian,
    ratio,
    topStreams,
    topStream,
    episodeStartHour,
    fingerprint,
  };
}

/** The TOTAL scope's combined per-hour map (both directions), the basis of the absolute ceiling. */
function _combineMaps(inMap, outMap) {
  const combined = new Map();
  for (const [hour, bytes] of inMap) combined.set(hour, (combined.get(hour) || 0) + _num(bytes, 0));
  for (const [hour, bytes] of outMap) combined.set(hour, (combined.get(hour) || 0) + _num(bytes, 0));
  return combined;
}

/** The hours whose COMBINED total exceeds the absolute ceiling, whatever the history. */
function _absoluteCrossingHours(dirMap) {
  const crossing = new Set();
  for (const [hour, bytes] of dirMap) if ((bytes || 0) > ABS_HOUR_BYTES) crossing.add(hour);
  return crossing;
}

/**
 * The total-scope rise the ABSOLUTE ceiling opens — no ratio, no history requirement. Its
 * direction is `both` because the ceiling counts every byte this machine moved; episode/fingerprint/
 * dismissal semantics are the ratio rule's (a sustained regime is ONE episode).
 */
function _absoluteRiseFor({ dirMap, streamRows, currentHour }) {
  const currentBytes = dirMap.get(currentHour) || 0;
  if (!(currentBytes > ABS_HOUR_BYTES)) return null;
  const topStreams = _topStreams(streamRows, currentHour);
  const topStream = topStreams.length ? topStreams[0].stream : '';
  const episodeStartHour = _episodeStartHour(_absoluteCrossingHours(dirMap), currentHour);
  const fingerprint = `rise|total||both|${topStream}|${episodeStartHour}`;
  return {
    kind: 'rise',
    rule: 'absolute',
    scope: 'total',
    peerId: null,
    direction: 'both',
    hourUtc: currentHour,
    bytes: currentBytes,
    baselineMedian: 0,
    ratio: null,
    topStreams,
    topStream,
    episodeStartHour,
    fingerprint,
  };
}

/**
 * evaluate({ series, rollup, quota, nowMs, quotaSamples }) -> { rise, rises, pace }
 *
 * PURE. `rise` is the strongest of `rises` (highest ratio, then bytes) or null; `rises` carries every
 * crossing (scope × direction) this hour so a runner can track episodes per key. `pace` is the
 * pre-cap warning or null. `quotaSamples` is the runner's `{at, used_30d}` window, forwarded
 * to `evaluatePace`.
 */
function evaluate({ series = [], rollup: rollupRows = [], quota = null, nowMs = Date.now(), quotaSamples = [] } = {}) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const currentHour = hourKey(now);
  const rises = [];

  // Total scope — the dense hourly series with its per-direction split.
  const total = _seriesMaps(series);
  const totalRatioRises = [];
  for (const direction of ['in', 'out']) {
    const rise = _riseFor({
      scope: 'total',
      peerId: null,
      direction,
      dirMap: total[direction],
      streamRows: (Array.isArray(rollupRows) ? rollupRows : []).filter((r) => r && r.direction === direction),
      currentHour,
    });
    if (rise) totalRatioRises.push(rise);
  }
  rises.push(...totalRatioRises);

  // The absolute ceiling over the COMBINED total (both directions). It is evaluated whatever
  // the history. When a per-direction total already crossed this hour the ratio rule owns the hour's
  // episode and the absolute rule stays silent — "fires on whichever crosses first", exactly one
  // fingerprint per hour (so a mature ledger's episode list is unchanged).
  if (!totalRatioRises.length) {
    const absolute = _absoluteRiseFor({
      dirMap: _combineMaps(total.in, total.out),
      streamRows: Array.isArray(rollupRows) ? rollupRows : [],
      currentHour,
    });
    if (absolute) rises.push(absolute);
  }

  // Per-peer scope — derived from the same rollup rows (never a second byte store).
  for (const [peerId, maps] of _peerMaps(rollupRows)) {
    for (const direction of ['in', 'out']) {
      const dirMap = _densify(maps[direction], currentHour);
      const rise = _riseFor({
        scope: 'peer',
        peerId,
        direction,
        dirMap,
        streamRows: (Array.isArray(rollupRows) ? rollupRows : [])
          .filter((r) => r && r.peerId === peerId && r.direction === direction),
        currentHour,
      });
      if (rise) rises.push(rise);
    }
  }

  rises.sort((a, b) => ((b.ratio === null ? -1 : b.ratio) - (a.ratio === null ? -1 : a.ratio)) || (b.bytes - a.bytes));
  return { rise: rises.length ? rises[0] : null, rises, pace: evaluatePace({ series, quota, nowMs: now, quotaSamples }) };
}

/**
 * dayRise({ series, rollup, nowMs }) -> Array<{scope, peerId, direction, dayUtc, bytes, baselineMean,
 * ratio, fingerprint}>
 *
 * The DAILY rule: a UTC day fires when its bytes exceed
 * max(DAY_RATIO × trailing-7-day daily mean, DAY_FLOOR_BYTES). Exported separately from `evaluate`
 * because the `rise` record is hourly-shaped; the runner alerts on the hourly episodes.
 */
function dayRise({ series = [], rollup: rollupRows = [], nowMs = Date.now() } = {}) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const currentDay = dayKey(now);
  const out = [];
  const candidates = [{ scope: 'total', peerId: null, dirs: _seriesMaps(series) }];
  for (const [peerId, maps] of _peerMaps(rollupRows)) candidates.push({ scope: 'peer', peerId, dirs: maps });
  for (const candidate of candidates) {
    for (const direction of ['in', 'out']) {
      const daily = new Map(); // dayUtc -> bytes
      for (const [hour, bytes] of candidate.dirs[direction]) {
        const day = hour.slice(0, 10);
        daily.set(day, (daily.get(day) || 0) + bytes);
      }
      if (!daily.has(currentDay)) continue;
      const priorDays = [...daily.keys()].filter((d) => d < currentDay).sort();
      if (priorDays.length < 1) continue; // a mean needs at least one prior day
      const base = priorDays.reduce((sum, d) => sum + daily.get(d), 0) / priorDays.length;
      const bytes = daily.get(currentDay);
      const threshold = Math.max(DAY_RATIO * base, DAY_FLOOR_BYTES);
      if (!(bytes > threshold)) continue;
      out.push({
        kind: 'day',
        scope: candidate.scope,
        peerId: candidate.scope === 'peer' ? candidate.peerId : null,
        direction,
        dayUtc: currentDay,
        bytes,
        baselineMean: Math.round(base),
        ratio: base > 0 ? _round2(bytes / base) : null,
        fingerprint: `day|${candidate.scope}|${candidate.peerId || ''}|${direction}|${currentDay}`,
      });
    }
  }
  return out;
}

// --- the pre-cap pace warning -------------------------------------------------------------

/** The ledger's own trailing-24 h total (the quota alone carries no rate). */
function _trailing24hBytes(series, nowMs) {
  const floor = nowMs - DAY_MS;
  let sum = 0;
  for (const row of Array.isArray(series) ? series : []) {
    const hour = row && typeof row.hourUtc === 'string' ? row.hourUtc : null;
    if (!hour) continue;
    const at = Date.parse(`${hour}:00:00.000Z`);
    if (Number.isFinite(at) && at > floor && at <= nowMs) sum += _num(row.bytes, 0);
  }
  return sum;
}

/**
 * The newest quota sample at least `QUOTA_SLOPE_MIN_MS` older than `now`, or null. The slope is taken
 * from this baseline, so a sharp rise in the last ~30 min is not smoothed away by older samples.
 */
function _quotaSlopeBase(samples, now) {
  const cutoff = now - QUOTA_SLOPE_MIN_MS;
  let base = null;
  for (const sample of Array.isArray(samples) ? samples : []) {
    const at = _num(sample && sample.at, NaN);
    const used = _num(sample && sample.used_30d, NaN);
    if (!Number.isFinite(at) || !Number.isFinite(used)) continue;
    if (at <= cutoff && (!base || at > base.at)) base = { at, used_30d: used };
  }
  return base;
}

/**
 * evaluatePace({ series, quota, nowMs, quotaSamples }) -> null | { rule, usedPct, projectedExhaustAt,
 * resetAt, ratePerDay, slopePerHour, fingerprint }
 *
 * Fires when `used_30d ≥ 80% of bytes_30d`, the trailing-24 h rate exhausts the cap before
 * `reset_at`, or the sampled QUOTA-frame slope either exceeds `ABS_HOUR_BYTES`/h or projects
 * `used_30d ≥ bytes_30d` within 48 h. The quota is the relay client's QUOTA frame (`used_30d,
 * bytes_30d, reset_at, state`); `quotaSamples` is the runner's `{at, used_30d}` history, INDEPENDENT
 * of the ledger — the frame counts ALL relay bytes, not only the ones this box's code paths account.
 * `rule` names which condition fired.
 */
function evaluatePace({ series = [], quota = null, nowMs = Date.now(), quotaSamples = [] } = {}) {
  if (!quota || typeof quota !== 'object') return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cap = _num(quota.bytes_30d, 0);
  const used = _num(quota.used_30d, 0);
  if (!(cap > 0) || used < 0) return null;
  const usedPct = _round2((used / cap) * 100);
  const resetMs = Date.parse(quota.reset_at || '');
  const ratePerDay = _trailing24hBytes(series, now);
  let projectedExhaustAt = null;
  let firesByLedger = false;
  if (ratePerDay > 0 && used < cap) {
    const at = now + ((cap - used) / ratePerDay) * DAY_MS;
    projectedExhaustAt = new Date(Math.round(at)).toISOString();
    if (Number.isFinite(resetMs) && at < resetMs) firesByLedger = true;
  }
  // The quota-frame slope over the last ≥ 30 min of samples.
  const base = _quotaSlopeBase(quotaSamples, now);
  const slopePerMs = base && now > base.at ? (used - base.used_30d) / (now - base.at) : null;
  const slopePerHour = slopePerMs !== null && slopePerMs > 0 ? slopePerMs * HOUR_MS : 0;
  let rule = null;
  if (usedPct >= PACE_WARN_PCT) rule = 'pct';
  else if (slopePerHour > ABS_HOUR_BYTES) rule = 'slope';
  else if (slopePerMs !== null && slopePerMs > 0 && used < cap
    && (cap - used) / slopePerMs <= QUOTA_PROJECT_HORIZON_MS) rule = 'projection';
  else if (firesByLedger) rule = 'rate';
  if (!rule) return null;
  // The pace fingerprint is (reset_at, floor(usedPct / 10)).
  const fingerprint = `pace|${quota.reset_at || ''}|${Math.floor(usedPct / 10)}`;
  return {
    kind: 'pace',
    rule,
    usedPct,
    projectedExhaustAt,
    resetAt: quota.reset_at || null,
    ratePerDay,
    slopePerHour: _round2(slopePerHour),
    fingerprint,
  };
}

// --- v2: the relay rise + the pre-cap pace steps ----------------------------
//
// The v1 evaluator above reads the DENSE per-peer ledger by UTC HOUR and needs 24 h of history.
// This module adds a second, faster signal on the same store: this box's `via:'relay'` bytes at 5-minute
// resolution (`recentRelayBytes`), judged on a 60-min LONG window with a 15-min SHORT window for
// freshness, plus the QUOTA frame read at its real path. `evaluateRelay` is PURE so
// a replay drives it with a synthetic fixture; the runner holds no state of its own.

function _str(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** The registry feature a ledger `stream` belongs to: an ingress span is `ingress:<feature>`. */
function _featureForStream(stream) {
  const value = _str(stream);
  if (value.startsWith('ingress:')) return value.slice('ingress:'.length) || 'ingress-other';
  return registry.featureForPurpose(value).feature;
}

/**
 * `relaySeries()` rows -> `Map<hourUtc, bytes>`, dropping the LEADING all-zero run (the hours before
 * the ledger's first relay byte). Same rule `_seriesMaps` applies to the v1 series: a dense
 * zero-filled window must not collapse the 7-day median to zero on a fresh install.
 */
function _relayHourlyBytes(relaySeries) {
  const map = new Map();
  for (const row of Array.isArray(relaySeries) ? relaySeries : []) {
    const hour = row && typeof row.hourUtc === 'string' ? row.hourUtc : null;
    if (!hour) continue;
    map.set(hour, (map.get(hour) || 0) + _num(row.bytes, 0));
  }
  const hours = [...map.keys()].sort();
  const firstHeld = hours.find((hour) => (map.get(hour) || 0) > 0);
  if (firstHeld === undefined) return new Map();
  for (const hour of hours) {
    if (hour >= firstHeld) break;
    map.delete(hour);
  }
  return map;
}

/** The top producers (feature + peer + bytes) by bytes, highest first, capped at `limit` (3). */
function _relayTop(topProducers, limit = 3) {
  const rows = [];
  for (const row of Array.isArray(topProducers) ? topProducers : []) {
    if (!row || typeof row !== 'object') continue;
    const feature = typeof row.feature === 'string' && row.feature ? row.feature : _featureForStream(row.stream);
    const peerId = _str(row.peerId);
    const bytes = _num(row.bytes, 0);
    rows.push({ feature, peerId, bytes });
  }
  return rows
    .sort((a, b) => (b.bytes - a.bytes) || a.feature.localeCompare(b.feature) || a.peerId.localeCompare(b.peerId))
    .slice(0, limit);
}

/**
 * The episode start: the earliest hour of the maximal run of consecutive hours at or above
 * `threshold` that ends at `currentHour`. Walking back off the end of the held series (or into a zero
 * hour) closes the run, which is "≥ 6 h below threshold opens a new episode" a fortiori.
 */
function _relayEpisodeStartHour(hourly, currentHour, threshold) {
  let start = currentHour;
  let cursor = Date.parse(`${currentHour}:00:00.000Z`);
  for (let guard = 0; Number.isFinite(cursor) && guard < 24 * 31; guard += 1) {
    const prev = hourKey(cursor - HOUR_MS);
    const bytes = hourly.get(prev);
    if (bytes === undefined || bytes < threshold) break;
    start = prev;
    cursor -= HOUR_MS;
  }
  return start;
}

/**
 * The history-based ratio threshold: `max(RISE_RATIO × median(prior hourly relay bytes), RISE_FLOOR_BYTES)`.
 * PURE and exported so a test can assert the threshold a series implies WITHOUT a fire.
 */
function relayRatioThreshold({ relaySeries, nowMs = Date.now() } = {}) {
  const currentHour = hourKey(Number.isFinite(nowMs) ? nowMs : Date.now());
  const hourly = _relayHourlyBytes(relaySeries);
  const prior = [...hourly.keys()].sort().filter((hour) => hour < currentHour).map((hour) => hourly.get(hour) || 0);
  return Math.max(RISE_RATIO * median(prior), RISE_FLOOR_BYTES);
}

/**
 * The relay rise. Fires when the LONG window (this box's `via:'relay'` bytes, trailing 60 min) is
 * at or above `ABS_RISE_BYTES_PER_HOUR` (history-free), or — only with at least `MIN_HISTORY_HOURS` of
 * held relay history — at or above `max(RISE_RATIO × median(7-day hourly relay series), RISE_FLOOR_BYTES)`.
 * In both cases the SHORT window (trailing 15 min) must also be at least a quarter of that threshold.
 *
 * @returns {null | {kind:'rise', rule:'absolute'|'ratio', fingerprint:string, bytesPerHour:number,
 *   threshold:number, top:Array<{feature:string,peerId:string,bytes:number}>, episodeStartHour:string}}
 */
function _relayRise({ longBytes, shortBytes, relaySeries, topProducers, nowMs }) {
  const currentHour = hourKey(nowMs);
  const hourly = _relayHourlyBytes(relaySeries);
  const held = [...hourly.keys()].sort();
  const historyHours = held.filter((hour) => hour <= currentHour).length;
  let rule = null;
  let threshold = 0;
  if (_num(longBytes, 0) >= ABS_RISE_BYTES_PER_HOUR) {
    rule = 'absolute';
    threshold = ABS_RISE_BYTES_PER_HOUR;
  } else if (historyHours >= MIN_HISTORY_HOURS) {
    const ratioThreshold = relayRatioThreshold({ relaySeries, nowMs });
    if (_num(longBytes, 0) >= ratioThreshold) {
      rule = 'ratio';
      threshold = ratioThreshold;
    }
  }
  if (!rule) return null;
  if (_num(shortBytes, 0) < threshold / 4) return null;
  const top = _relayTop(topProducers);
  const topFeature = top.length ? top[0].feature : '';
  const topPeer = top.length ? top[0].peerId : '';
  const episodeStartHour = _relayEpisodeStartHour(hourly, currentHour, threshold);
  return {
    kind: 'rise',
    rule,
    bytesPerHour: _num(longBytes, 0),
    threshold,
    top,
    episodeStartHour,
    fingerprint: `rise|${topFeature}|${topPeer}|${episodeStartHour}`,
  };
}

/** The relay bytes `relaySeries` holds at or after `sinceMs` (the freshness correction). */
function _relayBytesSince(relaySeries, sinceMs) {
  if (!Number.isFinite(sinceMs)) return 0;
  let sum = 0;
  for (const row of Array.isArray(relaySeries) ? relaySeries : []) {
    const at = row && typeof row.hourUtc === 'string' ? Date.parse(`${row.hourUtc}:00:00.000Z`) : NaN;
    if (Number.isFinite(at) && at >= sinceMs) sum += _num(row.bytes, 0);
  }
  return sum;
}

/**
 * The pre-cap pace steps. Estimated used = `used_30d` + the relay bytes noted since the frame was
 * received (`quota.received_at`, or the state file's mtime when the frame carries none). Each 80/90
 * step is its own fingerprint (`pace|<reset_at>|<step>`); when no step is reached but the trailing-24 h
 * relay rate projects exhaustion before `reset_at`, a `pace|<reset_at>|projection` ask fires instead.
 *
 * @returns {null | {kind:'pace', rule:'pct'|'projection', fingerprint:string, usedPct:number,
 *   step:80|90|null, steps:number[], projectedExhaustAt:string|null, resetAt:string|null}}
 */
function _relayPace({ relaySeries, quota, nowMs }) {
  if (!quota || typeof quota !== 'object') return null;
  const cap = _num(quota.bytes_30d, 0);
  if (!(cap > 0)) return null;
  // The freshness anchor is the frame's `received_at`, else the file mtime. When NEITHER is known the
  // correction is SKIPPED (`NaN` -> `_relayBytesSince` adds nothing) rather than anchoring at epoch,
  // which would add the whole held series and overstate the used percentage.
  const mtime = quota.mtimeMs === null || quota.mtimeMs === undefined ? NaN : Number(quota.mtimeMs);
  const since = quota.received_at ? Date.parse(quota.received_at) : mtime;
  const used = Math.max(0, _num(quota.used_30d, 0)) + _relayBytesSince(relaySeries, since);
  const usedPct = _round2((used / cap) * 100);
  const resetMs = Date.parse(quota.reset_at || '');
  const ratePerDay = _trailing24hBytes(relaySeries, nowMs);
  let projectedExhaustAt = null;
  if (ratePerDay > 0 && used < cap) {
    projectedExhaustAt = new Date(Math.round(nowMs + ((cap - used) / ratePerDay) * DAY_MS)).toISOString();
  }
  const steps = PACE_STEPS_PCT.filter((pct) => usedPct >= pct);
  let rule = steps.length ? 'pct' : null;
  if (!rule && projectedExhaustAt && Number.isFinite(resetMs) && Date.parse(projectedExhaustAt) < resetMs) {
    rule = 'projection';
  }
  if (!rule) return null;
  const step = steps.length ? steps[steps.length - 1] : null;
  return {
    kind: 'pace',
    rule,
    step,
    steps,
    usedPct,
    projectedExhaustAt,
    resetAt: quota.reset_at || null,
    fingerprint: `pace|${quota.reset_at || ''}|${rule === 'projection' ? 'projection' : step}`,
  };
}

/**
 * evaluateRelay({ longBytes, shortBytes, relaySeries, topProducers, quota, nowMs }) ->
 *   { rise: null | { fingerprint, bytesPerHour, threshold, rule, top, episodeStartHour },
 *     pace: null | { fingerprint, usedPct, step, steps, projectedExhaustAt, resetAt } }
 *
 * PURE: inputs in, verdict out; the runner owns no evaluation state. `longBytes`/`shortBytes` are
 * this box's `via:'relay'` bytes over the 60/15-min windows; `relaySeries` is `relaySeries()`'s dense
 * hourly relay-only rows; `topProducers` are `[{peerId, stream, bytes}]` rows from the long window.
 */
function evaluateRelay({ longBytes = 0, shortBytes = 0, relaySeries = [], topProducers = [], quota = null, nowMs = Date.now() } = {}) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  return {
    rise: _relayRise({ longBytes, shortBytes, relaySeries, topProducers, nowMs: now }),
    pace: _relayPace({ relaySeries, quota, nowMs: now }),
  };
}

// --- dismissal store ----------------------------------------------------------------------

/**
 * createDismissalStore({ filePath, now, readFile, writeFile, mkdir, rename, warn, enabled }) ->
 *   { ready, isDismissed, dismiss, entries, _setRatioForTests }
 *
 * A dismissal holds for its whole fingerprint; the same fingerprint re-shows when the hour ratio
 * DOUBLES against the ratio recorded at dismissal. Loads the persisted set at boot (async);
 * `isDismissed` is then synchronous so a request path never awaits. Written through a temp file +
 * rename, one write per coalesced change.
 *
 * `enabled` (`CTM_RELAY_TRAFFIC_ALERT`, default true — `getDismissalStore` reads it through the one
 * flag seam) is the fix for the latent bug: the option was accepted and never read, so
 * the flag was inert. Off means the store is a NO-OP — nothing is persisted and nothing is hidden —
 * the honest shape for a lane that raises no `traffic` ask at all.
 */
function createDismissalStore(options = {}) {
  const opts = options || {};
  const filePath = opts.filePath || null;
  const enabled = opts.enabled !== false;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const readFile = typeof opts.readFile === 'function' ? opts.readFile : (...args) => fs.promises.readFile(...args);
  const writeFile = typeof opts.writeFile === 'function' ? opts.writeFile : (...args) => fs.promises.writeFile(...args);
  const mkdir = typeof opts.mkdir === 'function' ? opts.mkdir : (...args) => fs.promises.mkdir(...args);
  const rename = typeof opts.rename === 'function' ? opts.rename : fs.promises.rename.bind(fs.promises);
  const warn = typeof opts.warn === 'function' ? opts.warn : console.warn;

  // fingerprint -> { ratio, at, kind }
  const entries = new Map();
  let writing = null;
  let reported = false;

  const ready = (async () => {
    if (!filePath || typeof readFile !== 'function') return;
    let raw = null;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch {
      return; // expected: the first boot has no dismissal file yet
    }
    try {
      const parsed = JSON.parse(raw);
      const rows = parsed && parsed.dismissed && typeof parsed.dismissed === 'object' ? parsed.dismissed : null;
      if (!rows) throw new Error('dismissal file has no `dismissed` map');
      for (const [fingerprint, row] of Object.entries(rows)) {
        if (typeof fingerprint !== 'string' || !fingerprint) continue;
        const ratio = row && Number.isFinite(Number(row.ratio)) ? Number(row.ratio) : null;
        entries.set(fingerprint, { ratio, at: _num(row && row.at, 0), kind: String((row && row.kind) || '') });
      }
    } catch (error) {
      if (!reported) {
        reported = true;
        try { warn(`[relay-traffic] discarding corrupt dismissal file ${filePath}: ${(error && error.message) || error}`); } catch { /* expected: a throwing warn sink must not break boot */ }
      }
    }
  })();

  function _persist() {
    if (!filePath) return;
    if (writing) return; // one write in flight; the settled map is re-read when it lands
    writing = (async () => {
      try {
        await ready;
        const dismissed = {};
        for (const [fingerprint, row] of entries) dismissed[fingerprint] = row;
        const body = `${JSON.stringify({ version: 1, dismissed }, null, 2)}\n`;
        if (typeof mkdir === 'function') await mkdir(path.dirname(String(filePath)), { recursive: true });
        const tmp = `${filePath}.tmp-${process.pid}`;
        await writeFile(tmp, body, { mode: OWNER_FILE_MODE });
        // Through the platform seam (win32 retries a sharing-violation replace); the injected rename is
        // promise-style, so adapt it to the callback shape renameReplace calls.
        await renameReplace(tmp, filePath, { fs: { rename: callbackify(rename) } });
      } catch (error) {
        try { warn(`[relay-traffic] failed to write dismissals: ${(error && error.message) || error}`); } catch { /* expected: warn sink */ }
      } finally {
        writing = null;
      }
    })();
  }

  /** Hidden while the stored ratio has not doubled (a null current ratio is always hidden). */
  function isDismissed(fingerprint, currentRatio = null) {
    if (!enabled) return false;
    const entry = entries.get(String(fingerprint || ''));
    if (!entry) return false;
    if (currentRatio === null || currentRatio === undefined || !Number.isFinite(Number(currentRatio))) return true;
    return Number(currentRatio) < 2 * Number(entry.ratio || 0);
  }

  function dismiss(fingerprint, ratio = null, kind = '') {
    const fp = String(fingerprint || '');
    if (!enabled || !fp) return { ok: false };
    entries.set(fp, {
      ratio: Number.isFinite(Number(ratio)) ? Number(ratio) : null,
      at: _num(now(), 0),
      kind: String(kind || ''),
    });
    _persist();
    return { ok: true };
  }

  function entriesView() {
    return [...entries.entries()].map(([fingerprint, row]) => ({ fingerprint, ...row }));
  }

  async function flush() {
    if (writing) await writing;
    if (filePath && entries.size) _persist();
    if (writing) await writing;
  }

  return Object.freeze({
    ready, isDismissed, dismiss, entries: entriesView, flush,
    _setRatioForTests: (fp, ratio) => { const e = entries.get(fp); if (e) e.ratio = ratio; },
  });
}

// The process-wide dismissal store (lazy singleton, the ledger's idiom), with a test seam.
let processStore = null;

function getDismissalStore() {
  if (!processStore) {
    processStore = createDismissalStore({
      filePath: path.join(getDataDir(), DISMISS_FILE),
      enabled: flags.relayTrafficAlertEnabled(),
    });
  }
  return processStore;
}

function _setDismissalStoreForTests(store) {
  processStore = store || null;
}

// --- the quota-sample window -------------------------------------------------------------

/**
 * createQuotaSamples({ filePath, now, readFile, writeFile, mkdir, rename, warn }) ->
 *   { ready, record, list, flush }
 *
 * The runner's bounded history of quota-frame samples, `{at, used_30d}` — the basis of the
 * ledger-independent slope signal. Held in memory and (optionally) mirrored to a small file, written
 * through a temp file + rename so a torn write never yields a half-file; at most the last
 * `QUOTA_SAMPLES_MAX` samples are kept. Loads asynchronously at boot; `record`/`list` are synchronous
 * so the tick never awaits a write.
 */
function createQuotaSamples(options = {}) {
  const opts = options || {};
  const filePath = opts.filePath || null;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const readFile = typeof opts.readFile === 'function' ? opts.readFile : (...args) => fs.promises.readFile(...args);
  const writeFile = typeof opts.writeFile === 'function' ? opts.writeFile : (...args) => fs.promises.writeFile(...args);
  const mkdir = typeof opts.mkdir === 'function' ? opts.mkdir : (...args) => fs.promises.mkdir(...args);
  const replaceFile = typeof opts.rename === 'function' ? opts.rename : (src, dst) => renameReplace(src, dst);
  const warn = typeof opts.warn === 'function' ? opts.warn : console.warn;

  function _clean(rows) {
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const at = _num(row && row.at, NaN);
      const used = _num(row && row.used_30d, NaN);
      if (Number.isFinite(at) && Number.isFinite(used)) out.push({ at, used_30d: used });
    }
    return out.slice(-QUOTA_SAMPLES_MAX);
  }

  let samples = [];
  let writing = null;

  const ready = (async () => {
    if (!filePath || typeof readFile !== 'function') return;
    let raw = null;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch {
      return; // expected: the first boot has no sample file yet
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.samples)) throw new Error('quota sample file has no `samples` array');
      samples = _clean(parsed.samples);
    } catch (error) {
      try { warn(`[relay-traffic] discarding corrupt quota sample file ${filePath}: ${(error && error.message) || error}`); } catch { /* expected: a throwing warn sink must not break boot */ }
    }
  })();

  function _persist() {
    if (!filePath || writing) return; // one write in flight; the settled window is re-read when it lands
    writing = (async () => {
      try {
        await ready;
        const body = `${JSON.stringify({ version: 1, samples }, null, 2)}\n`;
        if (typeof mkdir === 'function') await mkdir(path.dirname(String(filePath)), { recursive: true });
        const tmp = `${filePath}.tmp-${process.pid}`;
        await writeFile(tmp, body, { mode: OWNER_FILE_MODE });
        await replaceFile(tmp, filePath);
      } catch (error) {
        try { warn(`[relay-traffic] failed to write quota samples: ${(error && error.message) || error}`); } catch { /* expected: warn sink */ }
      } finally {
        writing = null;
      }
    })();
  }

  /** Append one quota frame's `used_30d` at `at` (default `now()`), keeping the window bounded. */
  function record(quota, at = now()) {
    if (!quota || typeof quota !== 'object') return;
    const used = _num(quota.used_30d, NaN);
    const atMs = _num(at, NaN);
    if (!Number.isFinite(used) || !Number.isFinite(atMs)) return;
    samples.push({ at: atMs, used_30d: used });
    if (samples.length > QUOTA_SAMPLES_MAX) samples = samples.slice(-QUOTA_SAMPLES_MAX);
    _persist();
  }

  function list() {
    return samples.slice();
  }

  async function flush() {
    if (writing) await writing;
    if (filePath && samples.length) _persist();
    if (writing) await writing;
  }

  return Object.freeze({ ready, record, list, flush });
}

// --- the runner (episode state, one log line per fingerprint) ------------------------------------

/**
 * createRunner({ ledger, store, readQuota, quotaSamples, log, now, setIntervalFn, clearIntervalFn,
 *   intervalMs })
 *
 * The thin stateful shell around the pure `evaluate`: on each tick it reads the process ledger's
 * series + rollup (+ the quota), samples the quota frame, evaluates, and writes ONE structured log
 * line per not-yet-dismissed fingerprint. `recent()` exposes the last verdict for connection-health.
 * Never on the request path. The tick is clamped to at most hourly and `start()` evaluates once
 * at boot, so a rise is never a whole interval late.
 */
function createRunner(options = {}) {
  const opts = options || {};
  const ledger = opts.ledger || null;
  const store = opts.store || getDismissalStore();
  const log = typeof opts.log === 'function' ? opts.log : console.log;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const readQuota = typeof opts.readQuota === 'function' ? opts.readQuota : async () => null;
  // The quota-sample window. Defaults to an in-memory store (no filesystem); `getRunner()`
  // supplies the persisted one at `<dataDir>/relay-quota-samples.json`.
  const quotaSamples = opts.quotaSamples === undefined ? createQuotaSamples({ filePath: null }) : opts.quotaSamples;
  // "at most hourly is enough"; a caller-supplied interval must never be SLOWER than that.
  const requestedMs = Number.isFinite(opts.intervalMs) && opts.intervalMs > 0 ? opts.intervalMs : RUNNER_INTERVAL_MS;
  const intervalMs = Math.min(requestedMs, HOUR_MS);
  const setIntervalFn = typeof opts.setIntervalFn === 'function' ? opts.setIntervalFn : setInterval;
  const clearIntervalFn = typeof opts.clearIntervalFn === 'function' ? opts.clearIntervalFn : clearInterval;

  const logged = new Set(); // rise fingerprints spoken once (pace too)
  let lastQuota = null;
  let lastSection = { rise: null, pace: null };
  // The v2 relay verdict, refreshed every tick and read by lib/owner-asks-traffic.js
  // through `getRelayAlerts()`. Independent of `lastSection` (the v1 connection-health card).
  let lastRelay = { rise: null, pace: null };
  let timer = null;

  function _log(fields) {
    const parts = ['[relay-traffic]', 'alert', `kind=${fields.kind}`, `rule=${fields.rule || ''}`];
    parts.push(`scope=${fields.scope}`, `peer=${fields.peer || ''}`, `dir=${fields.dir || ''}`);
    parts.push(`bytes=${fields.bytes}`, `ratio=${fields.ratio}`, `top=${fields.top || ''}`, `fp=${fields.fp}`);
    try { log(parts.join(' ')); } catch { /* expected: a throwing log sink must not break the tick */ }
  }

  function _emit(rise) {
    if (!rise || logged.has(rise.fingerprint)) return;
    if (store.isDismissed(rise.fingerprint, rise.ratio)) return;
    logged.add(rise.fingerprint);
    _log({
      kind: 'rise',
      rule: rise.rule || 'ratio',
      scope: rise.scope,
      peer: rise.peerId || '',
      dir: rise.direction,
      bytes: rise.bytes,
      ratio: rise.ratio === null ? 'n/a' : rise.ratio,
      top: rise.topStream,
      fp: rise.fingerprint,
    });
  }

  function _emitPace(pace) {
    if (!pace || logged.has(pace.fingerprint)) return;
    if (store.isDismissed(pace.fingerprint, null)) return;
    logged.add(pace.fingerprint);
    _log({ kind: 'pace', rule: pace.rule || 'pace', scope: 'total', peer: '', dir: '', bytes: Math.round(_num(pace.ratePerDay)), ratio: pace.usedPct, top: '', fp: pace.fingerprint });
  }

  /** One evaluation. Reads the ledger + quota, logs new fingerprints, refreshes the last section. */
  async function tick() {
    // The ledger's boot load is ASYNC (`createPeerTrafficLedger`'s `ready`): the timer's FIRST tick
    // runs at boot, so without this await it would read an empty map, report `{rise: null, pace:
    // null}` and not look again for a whole interval. Await the (already-started, single-read)
    // promise first — the same seam `lib/api/peer-traffic-ledger.js` uses for a cold read.
    if (ledger && ledger.ready && typeof ledger.ready.then === 'function') {
      try { await ledger.ready; } catch { /* expected: an unreadable file reports what this boot holds */ }
    }
    if (quotaSamples && quotaSamples.ready && typeof quotaSamples.ready.then === 'function') {
      try { await quotaSamples.ready; } catch { /* expected: a corrupt sample file starts the window empty */ }
    }
    let series = [];
    let rows = [];
    try {
      if (ledger && typeof ledger.hourlySeries === 'function') series = ledger.hourlySeries({ days: 7, nowMs: now() });
      // `by` MUST carry `hourUtc`: `_topStreams` and `_peerMaps` read per-HOUR rows, so a
      // window-aggregated rollup (the shape this call used to request) left the alert with no top
      // stream and no per-peer scope at all.
      if (ledger && typeof ledger.rollup === 'function') {
        rows = ledger.rollup({ sinceMs: now() - 7 * DAY_MS, untilMs: now(), by: ['hourUtc', 'peerId', 'stream', 'direction'] });
      }
    } catch { /* expected: an unreadable ledger is an empty tick */ }
    try {
      lastQuota = await readQuota();
    } catch {
      lastQuota = lastQuota || null; // keep the last good quota on a transient read fault
    }
    // Sample the frame on EVERY tick (a good read refreshes it; a fault re-records the last
    // good one at the current instant, which is flat and harmless). The store is bounded and its
    // write is fire-and-forget, so this is never on the critical path.
    if (lastQuota && quotaSamples) {
      try { quotaSamples.record(lastQuota, now()); } catch { /* expected: a sample write is advisory */ }
    }
    let verdict;
    try {
      verdict = evaluate({ series, rollup: rows, quota: lastQuota, quotaSamples: quotaSamples ? quotaSamples.list() : [], nowMs: now() });
    } catch {
      return lastSection; // expected: a malformed series is a skipped tick, never a thrown timer
    }
    for (const rise of verdict.rises) _emit(rise);
    _emitPace(verdict.pace);
    lastSection = {
      rise: _resolveDismissed(verdict.rise),
      pace: _resolveDismissed(verdict.pace),
    };
    try {
      lastRelay = _relayVerdict({ ledger, quota: lastQuota, nowMs: now() });
    } catch {
      lastRelay = { rise: null, pace: null }; // expected: an unreadable relay series is a skipped v2 tick
    }
    return lastSection;
  }

  /** Read this box's relay-only rate inputs off the ledger and evaluate the v2 verdict. */
  function _relayVerdict({ ledger: led, quota, nowMs }) {
    let relaySeries = [];
    let longBytes = 0;
    let shortBytes = 0;
    let topProducers = [];
    if (led && typeof led.relaySeries === 'function') relaySeries = led.relaySeries({ days: 7, nowMs });
    if (led && typeof led.recentRelayBytes === 'function') {
      longBytes = _num(led.recentRelayBytes({ windowMs: LONG_WINDOW_MS, nowMs }), 0);
      shortBytes = _num(led.recentRelayBytes({ windowMs: SHORT_WINDOW_MS, nowMs }), 0);
    }
    if (led && typeof led.rollup === 'function') {
      // The long window is 60 min, so the containing UTC hours name the top producers. `via` is read
      // here rather than by the pure evaluator: only the relay legs count.
      topProducers = (led.rollup({ sinceMs: nowMs - LONG_WINDOW_MS, untilMs: nowMs, by: ['peerId', 'stream', 'via'] }) || [])
        .filter((row) => row && row.via === 'relay')
        .map((row) => ({ peerId: row.peerId, stream: row.stream, bytes: row.bytes }));
    }
    return evaluateRelay({ longBytes, shortBytes, relaySeries, topProducers, quota, nowMs });
  }

  function _resolveDismissed(verdict) {
    if (!verdict) return null;
    return { ...verdict, dismissed: store.isDismissed(verdict.fingerprint, verdict.kind === 'pace' ? null : verdict.ratio) };
  }

  function start() {
    if (timer) return;
    timer = setIntervalFn(() => { void tick(); }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    void tick(); // evaluate once at boot so the page has a verdict without waiting a whole interval
  }

  function stop() {
    if (timer && typeof clearIntervalFn === 'function') clearIntervalFn(timer);
    timer = null;
  }

  return { tick, start, stop, recent: () => lastSection, relayAlerts: () => lastRelay, dismissed: () => store };
}

// --- process wiring -----------------------------------------------------------------------------

let processRunner = null;

/**
 * The process ledger, adapted from `lib/peer-traffic-accounting.js`'s EXPORTED surface. That module
 * does not export its ledger object (`getProcessLedger` is private), and calling it anyway threw a
 * TypeError that `startRunner()`'s best-effort catch swallowed — the alert then never evaluated at
 * all in a running CTM. Read it through `ledgerReady`/`hourlySeries`/`rollup` instead.
 */
function _processLedger() {
  const acct = require('./peer-traffic-accounting');
  return {
    ready: typeof acct.ledgerReady === 'function' ? acct.ledgerReady() : null,
    hourlySeries: (options) => acct.hourlySeries(options),
    rollup: (options) => acct.rollup(options),
    // The relay-only views — the hourly relay series (the 7-day median) and the 5-min
    // ring (the 60/15-min windows). Absent on an older accounting module, so the v2 tick reads empty.
    relaySeries: (options) => acct.relaySeries(options),
    recentRelayBytes: (options) => acct.recentRelayBytes(options),
  };
}

function getRunner() {
  if (!processRunner) {
    processRunner = createRunner({
      ledger: _processLedger(),
      store: getDismissalStore(),
      readQuota: () => readRelayQuota(),
      quotaSamples: createQuotaSamples({ filePath: path.join(getDataDir(), QUOTA_SAMPLES_FILE) }),
    });
  }
  return processRunner;
}

/** Start the process runner once (server/init/03.js). Best effort: a runner fault never fails boot. */
function startRunner() {
  try {
    getRunner().start();
  } catch { /* expected: the alert timer is advisory; boot proceeds without it */ }
  return processRunner;
}

/**
 * The `relay_traffic` connection-health section: `{ rise, pace }`, each null or the record with
 * `dismissed` resolved. Reads the LAST runner verdict (never on the request path) and re-resolves
 * `dismissed` against the live store so a dismissal between ticks is reflected at once.
 */
function getRelayTrafficSection() {
  const runner = processRunner;
  const store = runner ? runner.dismissed() : getDismissalStore();
  const recent = runner ? runner.recent() : { rise: null, pace: null };
  const resolve = (verdict, ratio) => (verdict ? { ...verdict, dismissed: store.isDismissed(verdict.fingerprint, ratio) } : null);
  return {
    rise: resolve(recent.rise, recent.rise ? recent.rise.ratio : null),
    pace: resolve(recent.pace, null),
  };
}

// The v2 verdict lib/owner-asks-traffic.js raises its `traffic` asks from. The process
// runner owns it; a test that drives its OWN runner publishes through `_setRelayAlertsForTests`.
let processRelayAlerts = { rise: null, pace: null };

/** The LAST v2 relay verdict (never on the request path), or the published test value. */
function getRelayAlerts() {
  return processRunner ? processRunner.relayAlerts() : processRelayAlerts;
}

/** Test seam: publish a v2 verdict for `getRelayAlerts()` when no process runner is installed. */
function _setRelayAlertsForTests(verdict) {
  processRelayAlerts = verdict && typeof verdict === 'object' ? verdict : { rise: null, pace: null };
}

/**
 * Read and normalise one candidate state file's `quota`, or null when it has none / is unreadable.
 *
 * The frame's `received_at` (the relay client's stamp) is carried through, and the FILE's
 * mtime is recorded as `mtimeMs` — the fallback freshness anchor when an older frame carries no
 * `received_at`. Both are additive; a v1 reader ignores them.
 */
async function _readQuotaCandidate(filePath, readFile, statFile) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const quota = parsed && typeof parsed === 'object' ? parsed.quota : null;
    if (!quota || typeof quota !== 'object') return null;
    let mtimeMs = null;
    if (typeof statFile === 'function') {
      try {
        const stat = await statFile(filePath);
        if (stat && Number.isFinite(Number(stat.mtimeMs))) mtimeMs = Number(stat.mtimeMs);
      } catch {
        /* expected: an unreadable mtime leaves the freshness anchor to `received_at` alone */
      }
    }
    return {
      used_30d: _num(quota.used_30d, 0),
      bytes_30d: _num(quota.bytes_30d, 0),
      reset_at: typeof quota.reset_at === 'string' ? quota.reset_at : null,
      state: typeof quota.state === 'string' ? quota.state : '',
      received_at: typeof quota.received_at === 'string' ? quota.received_at : null,
      mtimeMs,
    };
  } catch {
    return null; // expected: an absent/unreadable file is "no quota frame here", not an error
  }
}

/**
 * The relay client's QUOTA frame, read from the box client's state file, normalised to
 * `{used_30d, bytes_30d, reset_at, state, received_at, mtimeMs}`.
 *
 * The box client writes `<dataDir>/relay/client/state.json` (top-level `quota`); an older build wrote
 * `<dataDir>/relay/client-state.json`, which is still tried for compatibility. The FIRST candidate
 * carrying a valid `quota` wins; when neither does, the answer is an honest null. ASYNC (a sync fs
 * read on the main thread is lint-forbidden), never a fabricated second source. `options.filePath`
 * pins one path (used by the tests); `options.dataDir` overrides the base directory.
 */
async function readRelayQuota(options = {}) {
  const opts = options || {};
  const readFile = typeof opts.readFile === 'function' ? opts.readFile : (...args) => fs.promises.readFile(...args);
  const statFile = typeof opts.stat === 'function' ? opts.stat : (...args) => fs.promises.stat(...args);
  const candidates = opts.filePath
    ? [opts.filePath]
    : [
      path.join(opts.dataDir || getDataDir(), 'relay', 'client', 'state.json'),
      path.join(opts.dataDir || getDataDir(), 'relay', 'client-state.json'),
    ];
  for (const filePath of candidates) {
    const quota = await _readQuotaCandidate(filePath, readFile, statFile);
    if (quota) return quota;
  }
  return null;
}

/** Test seam: forget the process runner so the next start rebuilds it. */
function _resetRunnerForTests() {
  if (processRunner) processRunner.stop();
  processRunner = null;
}

module.exports = {
  evaluate,
  evaluateRelay,
  relayRatioThreshold,
  dayRise,
  evaluatePace,
  median,
  hourKey,
  dayKey,
  createDismissalStore,
  createQuotaSamples,
  createRunner,
  getDismissalStore,
  getRunner,
  startRunner,
  getRelayTrafficSection,
  getRelayAlerts,
  readRelayQuota,
  _setDismissalStoreForTests,
  _setRelayAlertsForTests,
  _resetRunnerForTests,
  _processLedgerForTests: _processLedger,
  RISE_RATIO,
  RISE_FLOOR_BYTES,
  DAY_RATIO,
  DAY_FLOOR_BYTES,
  PACE_WARN_PCT,
  MIN_HISTORY_HOURS,
  EPISODE_LULL_HOURS,
  RUNNER_INTERVAL_MS,
  ABS_HOUR_BYTES,
  ABS_RISE_BYTES_PER_HOUR,
  SHORT_WINDOW_MS,
  LONG_WINDOW_MS,
  PACE_STEPS_PCT,
  PACIFIC_TZ,
  QUOTA_SAMPLES_FILE,
  QUOTA_SAMPLES_MAX,
  DISMISS_FILE,
};
