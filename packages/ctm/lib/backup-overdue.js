'use strict';

// "a day with no successful core backup must raise a visible alert".
//
// WHY: the daily set kept closing on `timeout`, so no set with a core member ever landed — and
// nothing surfaced it (the newest full core backup fell further behind as later days closed
// without one). The copy fix (the online backup API, lib/backup-copy.js) makes a run finish; this is
// the alarm that fires if it ever stops finishing again.
//
// PURE by construction: it takes the backup-dir listing (the rows `db.listBackupsAsync()` /
// `listBackups()` already return) plus a clock and a threshold, and returns a verdict. No fs, no
// process state here, so it is unit-testable with injected rows and the (async, cached) listing
// stays with the caller. The env flag is resolved by the caller too, keeping this file free of raw
// `process.env.CTM_*` reads (tools/flag-lint.js scans `lib/`).
//
// CONDITION (the visible-alert requirement): "no complete set
// containing a verified core member has been written for more than 26 h". A row is a candidate iff
// `row.complete` — the on-disk verdict from lib/backup-set-completeness.js, `true` only when every
// member is present and NO member carries a `-journal`/`-wal` sidecar (the positive evidence of a
// kill), i.e. the same evidence the retention sweep, the boot recovery and the daily "already ran"
// check all trust — AND it carries a `core` domain member. `last_core_backup_at` is the newest such
// row's mtime, as an ISO string.
//
// "Never backed up" must NOT read as "fine": with no candidate at all the condition is OVERDUE.
// That is exactly the incident state (a day, or several, with no core set), and it is also what a
// fresh install whose backups are failing from the start looks like.

const DEFAULT_OVERDUE_MS = 26 * 60 * 60 * 1000; // 26 h — the visible-alert requirement
const CORE_DOMAIN = 'core';
// The starts cap the scheduler enforces on HEAVY
// daily runs, re-used here so the health provider's `next_try` cannot drift from the scheduler.
// `computeNextDueAt` is the same pure
// function the driver arms its timer from, so `next_try_at` names the true wall-clock retry time.
const { DEFAULT_MAX_STARTS_PER_DAY, computeNextDueAt } = require('./daily-backup-scheduler');

// One shared age reading for the backup banner and the Memda jobs clause — "31h" / "29m", never
// a bare 0. `''` for a missing/non-finite value (the caller decides what that reads as). Minutes up to
// the hour, then whole hours: a 34-minute age renders as "34m", never "1h".
function formatAgeMs(ms) {
  // `ms == null` is checked FIRST: `Number(null)` is 0, which `Number.isFinite` accepts, so a missing
  // age would otherwise render "1m" — the same understatement the null branch exists to prevent.
  if (ms == null) return '';
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  const minutes = Math.round(n / 60_000);
  if (minutes >= 60) return `${Math.round(n / 3_600_000)}h`;
  // `Math.max(1, …)` is the same rule as the null branch above: never round an age down to zero.
  return `${Math.max(1, minutes)}m`;
}

function _gb(bytes) {
  // `bytes == null` first, for the same reason: `Number(null)` is 0, and "0 GB free" would be a
  // fabricated number for a row that carries none (the caller then uses the reason-only sentence).
  if (bytes == null) return null;
  const n = Number(bytes);
  return Number.isFinite(n) ? Math.round(n / 1e9) : null;
}

// `null`/`undefined` stays null (never 0) — the same `Number(null)` trap _gb guards against.
function _numOrNull(v) {
  if (v == null) return null;
  return Number.isFinite(Number(v)) ? Number(v) : null;
}

// The health provider's view of today's ledger — the last DAILY row (label 'daily', the scheduler's
// own filter) as the banner needs it, or null when the day has no daily row (or no readable ledger).
function _lastDailyAttempt(ledgerState) {
  const attempts = ledgerState && Array.isArray(ledgerState.attempts) ? ledgerState.attempts : [];
  const daily = attempts.filter((a) => a && a.label === 'daily');
  if (!daily.length) return null;
  const last = daily[daily.length - 1];
  return {
    status: last.status || null,
    reason: last.reason == null ? null : String(last.reason),
    // The banner tells an interrupted-BEFORE-copy row (ts:null — it never announced a
    // set) from one cut short mid-copy (ts set). Keep `ts` as a string or null, exactly the ledger's.
    ts: last.ts == null ? null : String(last.ts),
    endedAt: _numOrNull(last.endedAt),
    freeBytes: _numOrNull(last.freeBytes),
    threshold: _numOrNull(last.threshold),
  };
}

// What CTM will do next, mirroring decide()'s rules without the clock. A running row wins; a
// timeout or a spent heavy-starts budget closes the day ('next_day'); a completed day is done; anything
// else (skipped / killed / abandoned / failed) retries from the hourly tick.
function _nextTry(ledgerState, lastAttempt) {
  if (!lastAttempt) return null;
  if (lastAttempt.status === 'running') return 'running';
  if (lastAttempt.status === 'timeout') return 'next_day';
  const attempts = ledgerState && Array.isArray(ledgerState.attempts) ? ledgerState.attempts : [];
  const heavyStarts = attempts.filter((a) => a && a.label === 'daily' && a.status !== 'skipped' && a.ts != null).length;
  if (heavyStarts >= DEFAULT_MAX_STARTS_PER_DAY) return 'next_day';
  if (lastAttempt.status === 'complete') return 'next_day';
  return 'hourly';
}

function _createdAtMs(row) {
  const ms = Date.parse(String((row && row.createdAt) || ''));
  return Number.isFinite(ms) ? ms : 0;
}

// The newest COMPLETE set carrying a `core` member, or null. `backups` is what
// db.listBackupsAsync()/listBackups() return:
//   { name, path, size, compressed, createdAt, hasImages, imagesFile, domainFiles:[{domain,name}], complete }
function newestCoreBackup(backups) {
  let best = null;
  for (const row of Array.isArray(backups) ? backups : []) {
    if (!row || !row.complete) continue;
    const hasCore = Array.isArray(row.domainFiles) && row.domainFiles.some((m) => m && m.domain === CORE_DOMAIN);
    if (!hasCore) continue;
    const atMs = _createdAtMs(row);
    if (!best || atMs > best.atMs) best = { name: String(row.name || ''), atMs };
  }
  return best;
}

// The verdict the services-status `backup` block and the global banner both read. `thresholdMs`
// falls back to the 26 h default when absent/invalid (the caller passes the env flag when set).
// `ledgerState` (the daily-backup ledger's
// `read()` result, or null) adds `last_attempt` + `next_try` so the banner names the CAUSE of the last
// try and what CTM is doing about it. Absent/unreadable reads as null, so an existing caller that does
// not pass it is unchanged.
function computeCoreBackupHealth({ backups, now = Date.now(), thresholdMs, ledgerState = null } = {}) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const threshold = Number.isFinite(Number(thresholdMs)) && Number(thresholdMs) > 0
    ? Number(thresholdMs)
    : DEFAULT_OVERDUE_MS;
  const newest = newestCoreBackup(backups);
  const ageMs = newest && newest.atMs > 0 ? Math.max(0, at - newest.atMs) : null;
  const coreBackupOverdue = newest == null || ageMs == null || ageMs > threshold;
  const lastAttempt = _lastDailyAttempt(ledgerState);
  // The wall-clock time the driver would next START a run, computed by the SAME pure
  // function the scheduler/driver use. A run in flight, or no DB, means "nothing scheduled" (null).
  // Non-null only ever names a FUTURE time (a start decision returns null; a retry_wait's due time is
  // always ahead of `now`), so the banner's "in about N min" is honest by construction.
  const nextTryAtMs = computeNextDueAt(
    ledgerState,
    { isBoot: false, nowMs: at, inFlight: !!(lastAttempt && lastAttempt.status === 'running') },
  );
  return {
    last_core_backup_at: newest && newest.atMs > 0 ? new Date(newest.atMs).toISOString() : null,
    core_backup_overdue: coreBackupOverdue,
    // Extras (additive): enough for an operator to see WHY without a second query.
    last_core_backup_name: newest ? newest.name : null,
    age_ms: ageMs,
    threshold_ms: threshold,
    last_attempt: lastAttempt,
    next_try: _nextTry(ledgerState, lastAttempt),
    // ISO, or null when nothing is scheduled (a start is due now, a run is in flight, no DB).
    next_try_at: Number.isFinite(nextTryAtMs) ? new Date(nextTryAtMs).toISOString() : null,
  };
}

// One banner line, kept beside the verdict so the banner and the status block cannot drift. A missing
// or unreadable age (`null`, the "never backed up" case) reads as the no-timestamp sentence — never
// "for 0h" — so the banner never understates the failure. (Caught by the self-check probe: `Number(null)`
// is 0, which `Number.isFinite` accepts.) A SUB-HOUR age reads in MINUTES: the 26 h
// default cannot produce one, but a small CTM_BACKUP_OVERDUE_MS can, and an earlier dev demonstration
// forced 60 s and printed "for 0h" — the same understatement, one unit down.
//
// The killed/abandoned retry tail. `next_try_at` (computeCoreBackupHealth) names the
// wall-clock time the driver will next try; when that is in the future the sentence names it in
// minutes, otherwise it keeps today's "from the next hourly check" wording. `nowMs` defaults to the
// wall clock so an existing caller that passes only (ageMs, health) is unchanged.
function _retrySentence(health, nowMs) {
  const at = Date.parse(String((health && health.next_try_at) || ''));
  const from = Number(nowMs);
  if (Number.isFinite(at) && Number.isFinite(from) && at > from) {
    return `CTM retries in about ${formatAgeMs(at - from)}.`;
  }
  return 'CTM retries from the next hourly check.';
}

// `health` (computeCoreBackupHealth's verdict)
// names the CAUSE of the last daily attempt and what CTM is doing — no owner step. Absent or unknown
// health keeps today's sentence so an existing caller/tests are unchanged. A killed or
// abandoned row with NO `ts` never reached the copy, so it reads "interrupted before it started
// copying" instead of "cut short by a restart"; `nowMs` (optional, wall clock by default) lets the
// retry tail name the time.
function coreBackupOverdueBannerText(ageMs, health = null, nowMs = Date.now()) {
  const ms = Number(ageMs);
  const hasAge = !(ageMs == null || !Number.isFinite(ms));
  const lead = hasAge
    ? `No complete core backup for ${formatAgeMs(ms)}`
    : 'No complete core backup has been written';
  const attempt = health && health.last_attempt ? health.last_attempt : null;
  if (!attempt || !attempt.status) return `${lead} — the daily backup is not landing`;
  switch (attempt.status) {
    case 'skipped': {
      // The free-space numbers ARE the cause: name them when the row carries them, else fall back to
      // the reason-only sentence (never print "null GB").
      const free = _gb(attempt.freeBytes);
      const need = _gb(attempt.threshold);
      if (attempt.reason === 'insufficient_space' && free != null && need != null) {
        return `${lead} — the last daily run was skipped: ${free} GB free on the backup disk, ${need} GB needed. CTM prunes old sets and retries every hour.`;
      }
      const reason = attempt.reason == null ? 'unknown' : String(attempt.reason);
      return `${lead} — the last daily run was skipped (${reason}). CTM retries every hour.`;
    }
    case 'killed':
    case 'abandoned': {
      // A `ts:null` row never announced a set, so no copy was in progress when the process died —
      // the observed state, where "cut short by a restart" would have been a plain lie.
      const cause = attempt.ts == null
        ? 'the last daily run was interrupted before it started copying'
        : 'the last daily run was cut short by a restart';
      return `${lead} — ${cause}. ${_retrySentence(health, nowMs)}`;
    }
    case 'timeout':
      return `${lead} — the last daily run ran past its time budget. CTM tries again tomorrow with a budget sized from the measured copy rate.`;
    case 'running':
      return `${lead} — a backup is running now.`;
    default:
      return `${lead} — the daily backup is not landing`;
  }
}

// A cached, single-flight async provider over an injected `listBackupsAsync`. Both inputs are
// injected so a test drives a temp dir with no real ~/.memda, and the services-status poll pays at
// most one listing per `ttlMs` (the poll is 20 s idle; the golden-signals block deliberately adds no
// per-poll I/O, so this keeps that contract). A listing failure is reported and served as the last
// good value (or null), never thrown into the poll.
function createCoreBackupHealthProvider({
  listBackupsAsync,
  thresholdMs,
  // An optional async thunk returning the daily-backup ledger state (ledger.read()), read inside the
  // SAME cached refresh so the status poll still pays at most one listing + one ledger read per TTL. A
  // failure falls back to null (the banner keeps today's sentence) and never throws into the poll.
  readLedger = null,
  ttlMs = 60000,
  now = Date.now,
  report = (e) => console.error(`[backup] core-backup health listing failed: ${e && e.message}`),
} = {}) {
  let cache = null; // { at, value }
  let inflight = null;
  const ttl = Math.max(0, Number(ttlMs) || 0);

  async function readLedgerSafely() {
    if (typeof readLedger !== 'function') return null;
    try { return await readLedger(); }
    catch (e) { report(e); return null; }
  }

  async function refresh() {
    const backups = await listBackupsAsync();
    const ledgerState = await readLedgerSafely();
    const value = computeCoreBackupHealth({ backups, now: now(), thresholdMs, ledgerState });
    cache = { at: now(), value };
    return value;
  }

  return {
    async get() {
      const at = now();
      if (cache && ttl > 0 && at - cache.at < ttl) return cache.value;
      if (!inflight) {
        inflight = refresh()
          .catch((e) => { report(e); return cache ? cache.value : null; })
          .finally(() => { inflight = null; });
      }
      return inflight;
    },
    // Test seam: drop the cache so the next get() re-lists immediately.
    _reset() { cache = null; inflight = null; },
  };
}

module.exports = {
  DEFAULT_OVERDUE_MS,
  CORE_DOMAIN,
  newestCoreBackup,
  computeCoreBackupHealth,
  coreBackupOverdueBannerText,
  createCoreBackupHealthProvider,
  formatAgeMs,
};
