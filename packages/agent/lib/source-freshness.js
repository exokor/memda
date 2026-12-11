'use strict';

// How fresh each
// owner-sent source is, with a threshold LEARNED from that source's own arrival history, plus the one
// service alert a stale source raises.
//
// The problem this measures is a symptom, not a cause: owner-sent rows for a source can silently
// stop arriving while every job keeps reporting success, because a job that writes zero rows is still
// a successful job. The check measures the newest owner row per source instead — the freshness SLI.
//
// Pure apart from the read-only db the caller hands in. This file never requires brain.js (the
// dependency-lint `packages/agent/lib` layer rule), and its only dependency — the generic kv-store consumer
// beside it — is itself brain.js-free. A db handle comes from the caller: the pack opens the brain the
// way it already does, the daily job passes its own, and the capability report uses the handle its
// caller already holds.

const DAY_MS = 86400000; // floor: a source that is merely quiet for an afternoon is never "stale"
const GAP_SAMPLE = 500; // newest N rows sampled for the gap distribution
const MIN_ROWS = 20; // below this the source is 'unknown' -- never stale, never fresh
const HOUR_MS = 3600000;
const CACHE_TTL_MS = 5 * 60 * 1000;

// The columns a caller may measure arrival by, from a FIXED whitelist (a column name cannot be a bound
// parameter, so the only injection-safe form is a closed set the caller selects FROM). `timestamp` is
// the row's own message/event time; `ingested_at` is when the row ENTERED this brain
// (brain/schema.js:38 `ingested_at TEXT DEFAULT (datetime('now'))`) -- the "newest ingested_at".
// The default is `timestamp`, so every existing caller stays byte-identical.
const DEFAULT_TIME_COLUMN = 'timestamp';
const TIME_COLUMNS = Object.freeze(['timestamp', 'ingested_at']);

/** Whitelist-or-default: caller input can never reach the SQL as a column name. */
function timeColumnOf(column) {
  return TIME_COLUMNS.includes(column) ? column : DEFAULT_TIME_COLUMN;
}

// SQLite `datetime('now')` writes `YYYY-MM-DD HH:MM:SS` in UTC with NO zone designator, which
// `Date.parse` would read as the process's LOCAL time. Such a stamp is normalized to UTC; every other
// shape (an ISO `…Z`, an explicit offset, a bare date) is handed to `Date.parse` unchanged, so the
// `timestamp` path is byte-identical to before.
const SQLITE_UTC_STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

function parseStamp(value) {
  if (typeof value !== 'string') return NaN;
  const s = value.trim();
  if (!s) return NaN;
  return Date.parse(SQLITE_UTC_STAMP.test(s) ? `${s.replace(' ', 'T')}Z` : s);
}

const OWNER_SENT_SOURCES = Object.freeze([
  Object.freeze({ source: 'slack', memory_type: 'message_sent' }),
  Object.freeze({ source: 'email', memory_type: 'email_sent' }),
  Object.freeze({ source: 'imessage', memory_type: 'message_sent' }),
]);

/** The p99 of the gap distribution: `sorted[min(n-1, floor(0.99n))]`. No gaps -> 0. */
function p99(gaps) {
  if (!gaps.length) return 0;
  const sorted = gaps.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(0.99 * sorted.length))];
}

/** An unmeasurable source: the honest answer when there is no reading, never `fresh`. */
function unknownSource(source, memory_type, rowsSampled = 0, error = undefined) {
  const entry = {
    source,
    memory_type,
    rows_sampled: rowsSampled,
    newest_at: null,
    threshold_ms: null,
    age_ms: null,
    state: 'unknown',
  };
  if (error !== undefined) entry.error = error;
  return entry;
}

/**
 * One source's freshness. Rows are read newest-first (the existing `memories(source, memory_type,
 * timestamp)` access path), stamps are parsed with `Date.parse` and an unparsable one is skipped
 * rather than guessed at, and the threshold is `max(DAY_MS, 2 * p99(gaps))` — two typical worst-case
 * waits, floored at a day.
 *
 * `rows_sampled` counts the rows that produced a usable timestamp: those are the rows the gap
 * distribution (and the MIN_ROWS gate) is drawn from.
 *
 * `column` (optional) chooses which stamp "arrival" means, from the fixed `TIME_COLUMNS` whitelist:
 * `timestamp` (default -- the row's own message/event time, unchanged for every existing caller) or
 * `ingested_at` (when the row entered this brain). A caller that wants to catch a stopped producer
 * rather than a quiet calendar uses `ingested_at`.
 *
 * Never throws: a db that cannot answer for this source is `unknown` with the error named, because
 * every caller (pack coverage, capability report, daily job) is on a path that must not fail.
 */
function sourceFreshness(db, { source, memory_type, column = DEFAULT_TIME_COLUMN }, nowMs) {
  const col = timeColumnOf(column);
  let rows;
  try {
    rows = db.prepare(
      `SELECT ${col} AS at FROM memories
        WHERE source = ? AND memory_type = ?
        ORDER BY ${col} DESC LIMIT ?`,
    ).all(source, memory_type, GAP_SAMPLE);
  } catch (err) {
    // REPORT: the error string travels with the 'unknown' entry so "cannot measure" is visible to
    // whoever reads the coverage/alert, and no caller is ever the thing that throws.
    return unknownSource(source, memory_type, 0, String((err && err.message) || err));
  }

  const times = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const ms = parseStamp(row && row.at);
    if (!Number.isFinite(ms)) continue; // expected: an unparsable stamp is not a reading
    times.push(ms);
  }
  if (times.length < MIN_ROWS) return unknownSource(source, memory_type, times.length);

  const gaps = [];
  for (let i = 1; i < times.length; i += 1) {
    // Newest-first rows, so a positive difference is the wait between two consecutive arrivals.
    const gap = times[i - 1] - times[i];
    if (gap > 0) gaps.push(gap);
  }

  const newest = times[0];
  const threshold = Math.max(DAY_MS, 2 * p99(gaps));
  const age = nowMs - newest;
  return {
    source,
    memory_type,
    rows_sampled: times.length,
    newest_at: new Date(newest).toISOString(),
    threshold_ms: threshold,
    age_ms: age,
    state: age > threshold ? 'stale' : 'fresh',
  };
}

/**
 * One entry per owner-sent source, in `sources` order.
 *
 * @param {object|null} db a sqlite handle (anything with `prepare`)
 * @param {{nowMs?:number, sources?:Array<{source:string, memory_type:string}>}} [opts]
 * @returns {Array<{source:string, memory_type:string, rows_sampled:number, newest_at:string|null,
 *   threshold_ms:number|null, age_ms:number|null, state:'fresh'|'stale'|'unknown', error?:string}>}
 */
function ownerSentFreshness(db, { nowMs = Date.now(), sources = OWNER_SENT_SOURCES } = {}) {
  const list = Array.isArray(sources) ? sources : OWNER_SENT_SOURCES;
  if (!db || typeof db.prepare !== 'function') {
    // HANDLE: no db handle at all -> every source is 'unknown'; the caller reports "cannot measure"
    // and never mistakes an unreadable brain for a fresh source.
    return list.map(({ source, memory_type }) => unknownSource(source, memory_type, 0, 'no_db'));
  }
  return list.map((entry) => sourceFreshness(db, entry, nowMs));
}

const _cache = new Map();

/**
 * The pack-path variant: the same array, memoized for CACHE_TTL_MS against the db handle it was read
 * from (a pack + check pair inside one request must not disagree on `age_ms`, and the pack is on the
 * request path). `{useCache:false}` is the test seam -- a test that seeds a row and re-reads gets the
 * new reading, never a five-minute-old one.
 */
function ownerSentFreshnessCached(db, opts = {}) {
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  if (opts.useCache === false) return ownerSentFreshness(db, { ...opts, nowMs });
  const key = Math.floor(nowMs / CACHE_TTL_MS);
  const hit = _cache.get(key);
  if (hit && hit.db === db) return hit.value;
  const value = ownerSentFreshness(db, { ...opts, nowMs });
  if (_cache.size > 8) _cache.clear(); // one bucket per five minutes; the bound is a formality
  _cache.set(key, { db, value });
  return value;
}

/** The one detail line a stale source publishes (the alert message and the coverage gap text). */
function staleDetail(entry) {
  return `${entry.source} sent messages last arrived ${entry.newest_at}; `
    + `owner-voice data is older than its usual ${Math.round(entry.threshold_ms / HOUR_MS)} h arrival gap`;
}

/** The coverage gaps a freshness reading contributes — stale sources only. */
function freshnessGaps(freshness) {
  const gaps = [];
  for (const entry of Array.isArray(freshness) ? freshness : []) {
    if (!entry || entry.state !== 'stale') continue;
    gaps.push({
      code: 'owner_sent_stale',
      detail: staleDetail(entry),
      next: "reconnect or re-run that source's sync (see memda_live_capabilities)",
    });
  }
  return gaps;
}

/**
 * lib/service-alert-store.js clears by SERVICE NAME only (`clearServiceAlerts(kvStore, service)` —
 * there is no predicate form), so the type-scoped clear is expressed with that store's
 * own id-based dismiss: same reader, same writer, exactly the alerts this match selects.
 *
 * @returns {Promise<number>} how many alerts were removed
 */
async function clearMatchingAlerts(store, kvStore, match) {
  const rows = store.getServiceAlerts(kvStore).filter(match);
  for (const row of rows) await store.dismissServiceAlert(kvStore, row.id);
  return rows.length;
}

/**
 * One service alert per stale source, cleared when the source is fresh again, nothing for
 * `unknown`. `addServiceAlert` replaces an existing alert with the same service+type, so a second run
 * refreshes the one alert rather than stacking a duplicate.
 *
 * @param {object} kvStore the brain kv shim ({getKv, setKv}), same contract as
 *   skills/skill-planner.js's `_serviceAlertKvStore`
 * @param {Array<object>} freshness an `ownerSentFreshness(...)` array
 * @param {{addServiceAlert?:Function, clearServiceAlerts?:Function}} [deps] the store seams
 * @returns {Promise<{alerted:string[], cleared:string[]}>} the sources alerted / cleared this run
 */
async function reportStaleSources(kvStore, freshness, deps = {}) {
  const store = require('./service-alert-store');
  const add = typeof deps.addServiceAlert === 'function' ? deps.addServiceAlert : store.addServiceAlert;
  const clear = typeof deps.clearServiceAlerts === 'function'
    ? deps.clearServiceAlerts
    : (kv, match) => clearMatchingAlerts(store, kv, match);

  const alerted = [];
  const cleared = [];
  for (const entry of Array.isArray(freshness) ? freshness : []) {
    if (!entry || !entry.source) continue;
    const type = `owner_sent_stale:${entry.source}`;
    if (entry.state === 'stale') {
      await add(kvStore, {
        service: 'voice',
        type,
        severity: 'warning',
        message: staleDetail(entry),
      });
      alerted.push(entry.source);
    } else if (entry.state === 'fresh') {
      await clear(kvStore, (alert) => alert.service === 'voice' && alert.type === type);
      cleared.push(entry.source);
    }
    // 'unknown' does nothing on purpose: a source with too little history to measure is not an alert,
    // and clearing one on silence would hide a source that has never reported.
  }
  return { alerted, cleared };
}

module.exports = {
  OWNER_SENT_SOURCES,
  DAY_MS,
  GAP_SAMPLE,
  MIN_ROWS,
  TIME_COLUMNS,
  DEFAULT_TIME_COLUMN,
  timeColumnOf,
  parseStamp,
  p99,
  sourceFreshness,
  ownerSentFreshness,
  ownerSentFreshnessCached,
  freshnessGaps,
  staleDetail,
  reportStaleSources,
};
