'use strict';

// WHY did brain
// replication stop? Nothing in the hub logs recorded a per-round outcome, so a stall had no dated
// trace to read. This module is that trace, and nothing else: a BOUNDED, IN-PROCESS recorder of
// replication outcomes, one ring per {path, peer, domain} plus counters.
//
//   record({ path, peer, domain, ok, code, pages, applied, at, status, brandHeader, cause, pending })
//                                                                -> { ok, state }
//   snapshot()                                                   -> the bounded reader copy (with `stalled[]`)
//   stalledFor(peer)                                             -> the peer's stalled direction, or null
//   configure({ log, now })                                      -> test seams (logger, clock)
//
// TWO OPTIONAL FACTS. `status` (the peer reply's HTTP status) and `brandHeader` (exactly one of
// `absent` / `differs`) are the pair that separates "the peer refused us" from "we refused a
// brand-less reply" — the fact a stalled box never recorded anywhere. Both are normalized through the
// SAME closed-set filter `refusalFacts` before they touch the ring or the line, so a caller can never
// widen memory with a URL, a body, a token or a header VALUE; an outcome that carries neither is
// recorded and printed EXACTLY as it was before them.
//
// WHAT IT IS NOT. No I/O, no timers, no DB, no network, no env flag, no route of its own. It never
// throws into a caller (every entry point is wrapped; a diagnostics recorder must never be the
// reason a sync leg fails) and it records CODES/COUNTS/IDS ONLY — never row content, never a body,
// never a URL. The rings and counters are MODULE state by design, exactly like memory-sync's
// per-member verdict map: they describe this process's recent decisions, die with the process, and a
// stale copy must never be read as durable truth.
//
// THE PATHS ARE CLOSED:
//   legacy-round   one legacy bidirectional round verdict per member (brain and conversation legs)
//   native-upload  the native producer's own-origin upload to this box's primary (per domain)
//   native-feed    the primary's replica feed to one admitted target (per domain)
//   legacy-skip    the hosted worker's "a configured population supersedes the legacy round" decision
//
// DEDUPE. A repeated IDENTICAL state (same ok/code) is counted, never re-pushed: the counters name
// how many times the outcome happened (one per tick for `legacy-skip`), and the ring holds the last
// RING_SIZE DISTINCT-CONSECUTIVE outcomes, so 10 000 skipped ticks can never evict the one refusal
// that explains the stall.
//
// LOGGING. Exactly one line per STATE CHANGE per {path, peer, domain}, never per tick:
//
//   [replication] peer-a brain native-feed: ok -> population_not_admitted
//
// …suffixed with the two facts WHEN THEY ARE KNOWN, and with nothing at all otherwise:
//
//   [replication] peer-a brain native-upload: ok -> storage_brand_mismatch status=409 brand=absent
//
// so the next stall leaves one dated line in ctm.log. The first observation of a group logs too
// (from `(start)`), because that is the line that dates WHEN a path began reporting at all.
// `configure({ log, now })` injects both the sink and the clock; production injects neither.

const RING_SIZE = 20;
// The number of distinct {path, peer, domain} groups kept. A bound is the whole point: an unbounded
// Map keyed by a peer id is a leak in a process that lives for weeks. The OLDEST-INSERTED group is
// evicted first (insertion order, not LRU) — the counters of an evicted group go with it, which is
// honest: this is a recent-history window, never a durable ledger.
const MAX_GROUPS = 64;

const MAX_PATH = 40;
const MAX_PEER = 120;
const MAX_DOMAIN = 40;
const MAX_CODE = 80;

const PATHS = Object.freeze(['legacy-round', 'native-upload', 'native-feed', 'legacy-skip']);

// A direction's derived state
// and the two clocks the alarm rests on.
//
// The problem: a pool member's sync upload to the primary can fail repeatedly and
// nothing anywhere says so — the population status exposed a counter and a `lastCode`, and a count has
// no threshold that separates a burst from a stall. So the state stops being derivable-by-the-reader
// and becomes a named verdict, and the verdict is TIME-based: `STALL_AFTER_MS` (a day) is the alarm
// threshold, never a sequence count.
//
// The state vocabulary is CLOSED — a reader branches on it, so a caller can never widen it:
//   ok       the LAST attempt succeeded (whatever the counters say)
//   idle     nothing pending: the caller stated this direction has no work left to send
//   stalled  work is pending AND the direction has not succeeded for STALL_AFTER_MS, anchored on
//            `lastOkAt` when it has ever succeeded, else on its FIRST FAILURE
//
//   failing  work is pending and the direction failed less than STALL_AFTER_MS ago
const STATES = Object.freeze(['ok', 'failing', 'stalled', 'idle']);
const STALL_AFTER_MS = 24 * 60 * 60 * 1000;
// One line per group per hour of stall — never one per attempt (a stalled direction retries every
// tick; 1 440 lines a day would bury the one that dates the stall).
const STALL_LOG_EVERY_MS = 60 * 60 * 1000;

// The CLOSED cause vocabulary a transport names when it gives up. A cause is a token off
// this list and nothing else — never an error message, a host, an address or a URL.
const CAUSES = Object.freeze(['dns', 'refused', 'timeout', 'reset', 'tls', 'http_4xx', 'http_5xx', 'body', 'unknown']);

// key -> the group record (see `record`). Insertion-ordered by the Map itself.
const _groups = new Map();
// Test seams: the logger and the clock. Production injects neither (`console.warn`, `Date.now`).
let _log = null;
let _now = () => Date.now();

function _text(value, max) {
  if (typeof value === 'string') return value.trim().slice(0, max);
  return value == null ? '' : String(value).trim().slice(0, max);
}

function _count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function _clock() {
  try {
    const value = Number(_now());
    return Number.isFinite(value) ? Math.trunc(value) : 0;
  } catch {
    return 0; // expected: an unreadable injected clock degrades to 0, never throws
  }
}

// The two CLOSED facts a refusal may carry. `status` is the peer reply's HTTP status — a POSITIVE
// safe integer, never the transport-fault 0 and never a string — and `brandHeader` is exactly one of
// the two words that separate "the peer refused us" from "we refused a brand-less reply": `absent`
// (the reply carried no brand header) or `differs` (it carried another brand). This is the ONE
// normalizer: every other key is DROPPED and every other value is DROPPED, so neither a ring entry
// nor a log line can ever hold a URL, a body, a token, a stack or a header VALUE — only the numeric
// status and the two closed words.
const BRAND_HEADER_WORDS = Object.freeze(['absent', 'differs']);

function refusalFacts(source) {
  const facts = {};
  if (!source || typeof source !== 'object') return facts;
  const status = Number(source.status);
  if (Number.isSafeInteger(status) && status > 0) facts.status = status;
  if (BRAND_HEADER_WORDS.includes(source.brandHeader)) facts.brandHeader = source.brandHeader;
  return facts;
}

/** `status=403 brand=absent` — the optional suffix of the emitted line, `''` when nothing is known. */
function _factsSuffix(facts) {
  const notes = [];
  if (facts.status !== undefined) notes.push(`status=${facts.status}`);
  if (facts.brandHeader !== undefined) notes.push(`brand=${facts.brandHeader}`);
  return notes.length ? ` ${notes.join(' ')}` : '';
}

/** The state string a group transitions between: `ok`, or the NAMED refusal code. */
function _state(ok, code) {
  if (ok) return 'ok';
  return code || 'error';
}

/** A cause off the closed list, `''` when the caller named none, `'unknown'` when it named
 * something that is not on the list (a message, a URL, a host — **dropped**, never stored). */
function _cause(value) {
  if (value === undefined || value === null || value === '') return '';
  return CAUSES.includes(value) ? value : 'unknown';
}

/** Epoch ms -> ISO 8601, or null. Never throws on an unreadable stamp. */
function _iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * The instant a stalled direction is measured FROM — its last success, or, when it has never
 * succeeded, its first failure. A direction that has never succeeded has no `lastOkAt` and still has
 * an honest "for how long"; `null` only before any attempt was recorded.
 */
function _stallAnchor(group) {
  return group.lastOkAt !== null ? group.lastOkAt : group.firstFailureAt;
}

/**
 * The ONE derivation of a group's state, read by the alarm line AND by every reader so the
 * two can never disagree. `pending` is the caller's own statement that this direction still has work
 * to send; a group born before `pending` existed (or a caller that omits it) reads as pending, because an
 * exchange that happened at all is one the caller was trying to make.
 */
function _stateOf(group, now) {
  if (group.lastAttemptOk) return 'ok';
  if (group.pending !== true) return 'idle';
  const anchor = _stallAnchor(group);
  return anchor !== null && now - anchor > STALL_AFTER_MS ? 'stalled' : 'failing';
}

/** FLOOR of `ms` in whole hours (`STALL_LOG_EVERY_MS` granularity is stated in the line). */
function _hours(ms) {
  return Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / STALL_LOG_EVERY_MS));
}

/** The stalled entry of ONE group, in the shape `replication.stalled[]` publishes. */
function _stalledEntry(group) {
  return {
    path: group.path,
    peer: group.peer,
    domain: group.domain,
    lastOkAt: _iso(group.lastOkAt),
    lastCode: group.lastCode,
    lastCause: group.lastCause || null,
    // The instant the stall is measured from: `lastOkAt` whenever the direction ever succeeded,
    // else its first failure — so a never-succeeded direction still says "for how long".
    since: _iso(_stallAnchor(group)),
  };
}

function _emit(line) {
  const sink = _log || ((value) => console.warn(value));
  try {
    sink(line);
  } catch {
    /* expected: a broken diagnostic sink must never fail the sync leg it is describing */
  }
}

/**
 * Record ONE outcome. Every field is optional and is normalized to a bounded string/number, so a
 * caller can never widen memory with a body, a URL or a stack. Returns `{ ok: true, state }`, or
 * `{ ok: false }` if even normalization failed (the caller ignores both — this is diagnostics).
 */
function record({ path, peer, domain, ok, code, pages, applied, at, status, brandHeader, cause, pending } = {}) {
  try {
    const entry = {
      path: _text(path, MAX_PATH) || 'unknown',
      peer: _text(peer, MAX_PEER),
      domain: _text(domain, MAX_DOMAIN),
      ok: ok === true,
      code: _text(code, MAX_CODE),
      pages: _count(pages),
      applied: _count(applied),
      at: Number.isFinite(Number(at)) ? Math.trunc(Number(at)) : _clock(),
    };
    // The refusal's two closed facts ride BOTH the ring entry and the line. An outcome that
    // carries neither is recorded and printed EXACTLY as it was before (no key, no separator).
    const facts = refusalFacts({ status, brandHeader });
    const key = `${entry.path}\u0000${entry.peer}\u0000${entry.domain}`;
    let group = _groups.get(key);
    if (!group) {
      if (_groups.size >= MAX_GROUPS) {
        const oldest = _groups.keys().next();
        if (!oldest.done) _groups.delete(oldest.value);
      }
      group = {
        path: entry.path, peer: entry.peer, domain: entry.domain,
        count: 0, ok: 0, failed: 0,
        firstAt: entry.at, lastAt: entry.at, lastCode: entry.code,
        ring: [], logCount: 0, loggedState: undefined,
        // The per-direction facts a reader needs to say WHAT is wrong and FOR HOW LONG.
        lastAttemptOk: false, lastOkAt: null, lastAttemptAt: entry.at, firstFailureAt: null,
        consecutiveFailures: 0, lastCause: '', pending: true, lastStallLogAt: null,
      };
      _groups.set(key, group);
    }
    group.count += 1;
    if (entry.ok) group.ok += 1;
    else group.failed += 1;
    group.lastAt = entry.at;
    group.lastCode = entry.code;
    // The attempt facts. `pending` is the caller's own "this direction still has work to
    // send"; omitting it means "yes" — an exchange that happened at all is one someone was trying to
    // make — so every caller that predates the `pending` flag keeps exactly today's meaning (a failed direction
    // reads `failing`, never `idle`).
    group.lastAttemptAt = entry.at;
    group.lastAttemptOk = entry.ok;
    group.pending = pending !== false;
    if (entry.ok) {
      group.lastOkAt = entry.at;
      group.consecutiveFailures = 0;
      // A direction that just succeeded has no cause to report and is not stalled: both the cause and
      // the hourly-stall window reset, so a LATER stall starts a new window and logs at once.
      group.lastCause = '';
      group.lastStallLogAt = null;
    } else {
      group.consecutiveFailures += 1;
      if (group.firstFailureAt === null) group.firstFailureAt = entry.at;
      group.lastCause = _cause(cause);
    }
    const state = _state(entry.ok, entry.code);
    const last = group.ring.length ? group.ring[group.ring.length - 1] : null;
    if (!last || _state(last.ok, last.code) !== state) {
      group.ring.push({ ok: entry.ok, code: entry.code, pages: entry.pages, applied: entry.applied, at: entry.at, ...facts });
      while (group.ring.length > RING_SIZE) group.ring.shift();
    }
    if (group.loggedState !== state) {
      const previous = group.loggedState === undefined ? '(start)' : group.loggedState;
      group.loggedState = state;
      group.logCount += 1;
      _emit(`[replication] ${entry.peer || '-'} ${entry.domain || '-'} ${entry.path}: ${previous} -> ${state}${_factsSuffix(facts)}`);
    }
    // While a direction is STALLED, one line per group per STALL_LOG_EVERY_MS —
    // never one per attempt. Closed tokens only: peer id, domain, path, whole hours, failure count and
    // the closed cause word. No host, no address, no URL, no filesystem path and no timestamp.
    const stalled = _stateOf(group, _clock()) === 'stalled';
    if (stalled) {
      const now = _clock();
      if (group.lastStallLogAt === null || now - group.lastStallLogAt >= STALL_LOG_EVERY_MS) {
        group.lastStallLogAt = now;
        _emit(`[replication] ${entry.peer || '-'} ${entry.domain || '-'} ${entry.path}: stalled for ${_hours(now - _stallAnchor(group))} h (failures=${group.consecutiveFailures} cause=${group.lastCause || 'unknown'})`);
      }
    } else {
      group.lastStallLogAt = null;
    }
    return { ok: true, state };
  } catch {
    return { ok: false }; // expected: the recorder never throws into the leg it observes
  }
}

/**
 * A bounded COPY of everything held right now — rings, counters and totals — so a reader can never
 * mutate what the recorder holds. `null` only if building the copy itself threw.
 */
function snapshot() {
  try {
    let count = 0;
    let ok = 0;
    let failed = 0;
    const now = _clock();
    const groups = [];
    const stalled = [];
    for (const group of _groups.values()) {
      count += group.count;
      ok += group.ok;
      failed += group.failed;
      const state = _stateOf(group, now);
      if (state === 'stalled') stalled.push(_stalledEntry(group));
      groups.push({
        path: group.path,
        peer: group.peer,
        domain: group.domain,
        count: group.count,
        ok: group.ok,
        failed: group.failed,
        lastCode: group.lastCode,
        firstAt: group.firstAt,
        lastAt: group.lastAt,
        logCount: group.logCount,
        ring: group.ring.map((entry) => ({ ...entry })),
        // WHAT this direction's state is and FOR HOW LONG it has been that way.
        // `state` is derived (never stored), so a reader's clock and the alarm's clock are one clock.
        state,
        lastOkAt: _iso(group.lastOkAt),
        lastAttemptAt: _iso(group.lastAttemptAt),
        consecutiveFailures: group.consecutiveFailures,
        lastCause: group.lastCause || null,
      });
    }
    // The DIRECTIONS that have been failing for a day — the alarm list itself, at
    // the top level beside `groups`, so a reader never has to re-derive the threshold.
    return {
      ok: true,
      at: now,
      ringSize: RING_SIZE,
      maxGroups: MAX_GROUPS,
      states: [...STATES],
      totals: { count, ok, failed, groups: groups.length, stalled: stalled.length },
      groups,
      stalled,
    };
  } catch {
    return null; // expected: a snapshot read never fails the caller
  }
}

/**
 * The STALLED direction this process holds for ONE peer, or null — the Machines
 * row's read (`lib/memory-sync.js#memorySyncMemberState`). A pure module-state read: no I/O, no write,
 * nothing cached. When several of a peer's directions are stalled the one that has been stalled LONGEST
 * wins (its anchor is the earliest), so the row reports the oldest unanswered direction, deterministically.
 */
function stalledFor(peer) {
  try {
    const id = _text(peer, MAX_PEER);
    if (!id) return null;
    const now = _clock();
    let found = null;
    let foundAnchor = null;
    for (const group of _groups.values()) {
      if (group.peer !== id) continue;
      if (_stateOf(group, now) !== 'stalled') continue;
      const anchor = _stallAnchor(group);
      if (foundAnchor !== null && !(anchor < foundAnchor)) continue;
      found = group;
      foundAnchor = anchor;
    }
    return found ? _stalledEntry(found) : null;
  } catch {
    return null; // expected: an unreadable recorder claims nothing about a peer
  }
}

/** Test/injection seam: the log sink and the clock. Omit (or pass `null`) to keep the defaults. */
function configure(deps = {}) {
  if (deps && typeof deps.log === 'function') _log = deps.log;
  else if (deps && deps.log === null) _log = null;
  if (deps && typeof deps.now === 'function') _now = deps.now;
  return { ok: true };
}

/** Test seam: forget every group and restore the production sink/clock. */
function _resetForTests() {
  _groups.clear();
  _log = null;
  _now = () => Date.now();
}

module.exports = {
  record,
  snapshot,
  stalledFor,
  configure,
  _resetForTests,
  // The ONE closed-set normalizer for a refusal's two facts, shared with the population producer's
  // reason ring (lib/population-data.js#_reason) so the two ledgers can never disagree about what a
  // refusal is allowed to carry.
  refusalFacts,
  RING_SIZE,
  MAX_GROUPS,
  PATHS,
  // The closed state/cause vocabularies and the two clocks the alarm rests on.
  STATES,
  CAUSES,
  STALL_AFTER_MS,
  STALL_LOG_EVERY_MS,
};
