'use strict';

// The memory judge re-asks CTM for the SAME dead receipt on every run: a `turn_not_found` answer is
// DEFINITIVE (the turn does not exist) but nothing was recorded for it, so `eligibleRow`/`alreadyJudged`
// made the receipt eligible again for the whole 48 h lookback — ~8 runs at the 6 h interval (the same
// receipt ids recur across runs). This LEAF keeps the bounded set of
// receipts whose turn is definitively gone in the judge's checkpoint metadata (no schema change) so later
// runs skip them with NO network call. ONLY `turn_not_found` is recorded; transient refusals
// (`api_cooldown`, `api_request_failed`, `ledger_unavailable`, an HTTP 5xx, a timeout) keep being retried
// exactly as today.
//
// Pure functions over a plain object `{ [receipt_id]: { first, misses, last } }` — no requires, no state:
//   * a receipt enters the set only after TWO SEPARATE runs each answered `turn_not_found` (`misses >=
//     GONE_AFTER`): one miss can be a race with a turn still being written, so two runs are required;
//   * `first` is the FIRST-seen miss time in ms (the pruning anchor), `last` is the most recent run's
//     time, so a second observation inside the SAME run is not counted as a second run.

const GONE_AFTER = 2;
const MAX_GONE = 2000;
const NOT_FOUND = 'turn_not_found';

/** True when a read-turn refusal is the DEFINITIVE "no such turn" answer — never a transient refusal. */
function isTurnNotFound(error) {
  return typeof error === 'string' && error.split(/\s+/)[0] === NOT_FOUND;
}

/** Normalise one stored entry, or null when it is not a usable `{first, misses, last}` record. */
function asEntry(raw) {
  // A non-object raw (null, a number, a string) is never a stored entry — reject it explicitly, so
  // `Number(null) === 0` cannot silently resurrect a malformed value as a 1970 entry.
  if (!raw || typeof raw !== 'object') return null;
  const first = Number(raw.first);
  if (!Number.isFinite(first)) return null;
  const misses = Number(raw.misses);
  const last = Number(raw.last);
  return {
    first,
    misses: Number.isFinite(misses) && misses > 0 ? misses : 1,
    last: Number.isFinite(last) ? last : first,
  };
}

/**
 * The set key for a receipt id, or null when there is no usable id. An absent id (null/undefined/'') is
 * NEVER tracked: a real judged row always carries a `receipt_id` (`eligibleRow` joins on it), so an
 * id-less row must not be able to enter — or be skipped by — the set under a shared `''`/`'undefined'`.
 */
function keyOf(receiptId) {
  if (receiptId === null || receiptId === undefined) return null;
  const key = String(receiptId);
  return key ? key : null;
}

/** True when this receipt's turn is definitively gone (TWO separate runs saw `turn_not_found`). */
function isGone(gone, receiptId) {
  const key = keyOf(receiptId);
  const entry = key && gone && typeof gone === 'object' ? asEntry(gone[key]) : null;
  return Boolean(entry) && entry.misses >= GONE_AFTER;
}

/**
 * Record ONE `turn_not_found` observation for `receiptId` at `nowMs`, returning a NEW set (the input is
 * never mutated). A repeat observation at the SAME `nowMs` is the same run and does not advance the
 * count — so a caller that reads one receipt twice in a run cannot fake the two-run rule.
 */
function noteMiss(gone, receiptId, nowMs) {
  const next = gone && typeof gone === 'object' ? { ...gone } : {};
  const key = keyOf(receiptId);
  if (!key) return next; // no usable id — nothing to track (see keyOf)
  const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const prev = asEntry(next[key]);
  if (!prev) next[key] = { first: at, misses: 1, last: at };
  else if (prev.last !== at) next[key] = { first: prev.first, misses: prev.misses + 1, last: at };
  return next;
}

/**
 * The stored set bounded the way the checkpoint needs it: entries older than `lookbackMs` are dropped
 * (the receipt has left the judged window anyway), then only the newest `cap` entries by `first` remain.
 * Returns a NEW plain object.
 */
function prune(gone, nowMs, { lookbackMs, cap = MAX_GONE } = {}) {
  const now = Number(nowMs);
  const window = Number(lookbackMs);
  const entries = [];
  if (gone && typeof gone === 'object') {
    for (const [id, raw] of Object.entries(gone)) {
      const entry = asEntry(raw);
      if (!entry) continue;
      if (Number.isFinite(window) && Number.isFinite(now) && now - entry.first > window) continue;
      entries.push([id, entry]);
    }
  }
  entries.sort((a, b) => a[1].first - b[1].first);
  const limit = Number.isFinite(Number(cap)) && Number(cap) > 0 ? Number(cap) : MAX_GONE;
  const kept = entries.slice(Math.max(0, entries.length - limit));
  const out = {};
  for (const [id, entry] of kept) out[id] = entry;
  return out;
}

/** The JSON-safe form stored in the checkpoint: only well-formed entries, plain numbers. */
function serialize(gone) {
  const out = {};
  if (gone && typeof gone === 'object') {
    for (const [id, raw] of Object.entries(gone)) {
      const entry = asEntry(raw);
      if (entry) out[id] = entry;
    }
  }
  return out;
}

module.exports = {
  GONE_AFTER,
  MAX_GONE,
  NOT_FOUND,
  isTurnNotFound,
  isGone,
  noteMiss,
  prune,
  serialize,
};
