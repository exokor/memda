'use strict';

const nodePath = require('node:path');

// In-process daily-backup scheduling policy: when a daily set is due, and how often to try.
//
// Pure by construction — the clock (`now`), every effect (`listBackupsAsync`, `pruneBackupDir`,
// `runBackup`, `hasDb`, `log`) AND the durable day record (`ledger`) are injected, so a hermetic test
// can drive days and count runs without a timer or a real filesystem.
//
// "Today already ran" is decided from the ON-DISK state — a COMPLETE set whose base mtime is today —
// never a memory flag. This file used to keep `attempts`/`maxAttempts` in PROCESS memory too, which is
// the bug: a SIGKILL wipes process memory, so every crash or restart re-armed a
// brand-new ~2 h run and the cap never bound. The per-day attempt list now lives in
// lib/daily-backup-ledger.js, so the policy survives a restart:
//   * at most `maxStartsPerDay` (2) HEAVY starts per UTC day. Only a row that announced a set
//     (`ts != null`) and is not a `skipped` precondition failure spent the I/O budget the cap exists to
//     bound; a skip (or any row that never reached the copy) is free, so it never consumes the cap.
//   * a `skipped` attempt retries from the NEXT non-boot tick, with NO added delay — a skip costs
//     one statfs plus a pruning pass, so an hourly retry is cheap;
//   * a `timeout` attempt CLOSES the day — an overrun means the budget is wrong, so repeating it buys
//     nothing and costs another ~2 h of heavy I/O;
//   * a `killed`/`abandoned` attempt (the process died or was restarted mid-run) allows ONE retry, and
//     only from an hourly tick at least `killedRetryDelayMs` (60 min) after that attempt ended — never
//     the boot tick, which is what turned every restart into a fresh run. This delay applies whether or
//     not the row announced a set, but an unannounced `killed` row does not count toward the cap.
//
// On the FIRST tick after boot the scheduler also RECOVERS a run the previous process left dirty: any
// attempt still `running` under another pid (marked `killed`) OR any `abandoned` attempt not yet
// recovered. For each, when a `<kind>-<ts><tag>.db` still has its `-journal` sidecar (positive proof of
// an interrupted `VACUUM INTO`) the run's WHOLE set is discarded via the injected `discardSet` — so a
// leftover `.db.gz` cannot masquerade as a complete set — and the row is stamped `recoveredAt` once.

const DEFAULT_MAX_STARTS_PER_DAY = 2;
const DEFAULT_KILLED_RETRY_DELAY_MS = 60 * 60 * 1000;
const EMPTY_LEDGER_STATE = { attempts: [], measured: null };

// The driver's timing constants.
// BOOT_SETTLE_MS is the "settle tick": the first non-boot tick waits 10 min after boot, so a crash
// loop whose processes die sooner never starts a heavy run.
const DEFAULT_BOOT_SETTLE_MS = 10 * 60 * 1000;
const DEFAULT_MAX_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_MIN_GAP_MS = 60 * 1000;

// The day's `daily` attempts only: a manual `/api/db-maintenance` run is a real heavy run but it is
// not a start of the DAILY job, so it must not silently consume the daily budget.
function dailyAttemptsOf(state) {
  const attempts = (state && Array.isArray(state.attempts)) ? state.attempts : [];
  return attempts.filter((a) => a && a.label === 'daily');
}

// The pure scheduling policy, at module scope so `computeNextDueAt` (and the banner in
// lib/backup-overdue.js) can share it with the scheduler without a second copy of the rules.
function decideDaily(state, { isBoot, nowMs, maxStartsPerDay, killedRetryDelayMs }) {
  const daily = dailyAttemptsOf(state);
  // Only a HEAVY row spends the starts cap — a row that announced a set (`ts != null`) and was
  // not a precondition skip actually began copying. A `skipped` row, or any row that never reached the
  // copy, is free: it did no I/O, so counting it toward `maxStartsPerDay` would close the day for a
  // run that never started.
  const heavyStarts = daily.filter((a) => a.status !== 'skipped' && a.ts != null).length;
  const last = daily.length ? daily[daily.length - 1] : null;
  if (heavyStarts >= maxStartsPerDay) {
    return { start: false, reason: (last && last.status) || 'max_starts', starts: heavyStarts, closed: true };
  }
  // A timeout still closes the day — an overrun means the budget is wrong, so repeating it buys
  // nothing and costs another ~2 h of heavy I/O.
  if (daily.some((a) => a.status === 'timeout')) {
    return { start: false, reason: 'timeout', starts: heavyStarts, closed: true };
  }
  if (last && (last.status === 'killed' || last.status === 'abandoned')) {
    const endedAt = Number(last.endedAt) || 0;
    if (!isBoot && nowMs - endedAt >= killedRetryDelayMs) return { start: true, reason: 'killed_retry', starts: heavyStarts, closed: false };
    return { start: false, reason: 'retry_wait', starts: heavyStarts, closed: false, endedAt, status: last.status };
  }
  // A skipped last row retries from the NEXT non-boot tick, with no added delay. The boot tick
  // never does, matching the killed rule — a restart must not turn into a fresh heavy run.
  if (last && last.status === 'skipped') {
    if (!isBoot) return { start: true, reason: 'skip_retry', starts: heavyStarts, closed: false };
    return { start: false, reason: 'retry_wait', starts: heavyStarts, closed: false, endedAt: Number(last.endedAt) || 0, status: 'skipped' };
  }
  return { start: true, reason: 'due', starts: heavyStarts, closed: false };
}

// The next UTC midnight after `nowMs`, in ms. A closed day arms for this.
function nextUtcMidnightMs(nowMs) {
  const d = new Date(Number(nowMs));
  if (!Number.isFinite(d.getTime())) return null;
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
}

// Rule 3: the earliest wall-clock ms at which a tick could START a run, from one `decide` result.
// `start: true` -> null (the run itself settles; the driver re-arms one interval later). A closed day
// (or a spent budget / timeout) -> the next UTC midnight. A killed/abandoned retry_wait -> the row's
// own `endedAt + killedRetryDelayMs`. A boot-tick skip retry_wait -> `nowMs` (the driver's settle
// bound applies). Anything else -> null.
function nextDueAtForDecision(decision, nowMs, killedRetryDelayMs) {
  if (decision.start) return null;
  if (decision.closed) return nextUtcMidnightMs(nowMs);
  if (decision.reason === 'retry_wait') {
    if (decision.status === 'skipped') return nowMs;
    const endedAt = Number(decision.endedAt);
    return Number.isFinite(endedAt) && endedAt > 0 ? endedAt + killedRetryDelayMs : nowMs;
  }
  return null;
}

// The pure, exported form of rule 3 — the same inputs `tick` has (plus `todayComplete`, which
// `tick()` derives from the backup listing). Reuses `decideDaily`; never starts anything itself.
function computeNextDueAt(
  state,
  { isBoot = false, nowMs = 0, todayComplete = false, inFlight = false, hasDb = true } = {},
  { killedRetryDelayMs = DEFAULT_KILLED_RETRY_DELAY_MS, maxStartsPerDay = DEFAULT_MAX_STARTS_PER_DAY } = {},
) {
  // "A run is in flight, or there is no DB: null, so the next tick comes after MAX_INTERVAL_MS."
  if (inFlight || !hasDb) return null;
  const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : 0;
  // "closed, or today already has a complete set: the next UTC midnight."
  if (todayComplete) return nextUtcMidnightMs(at);
  const decision = decideDaily(state, { isBoot, nowMs: at, maxStartsPerDay, killedRetryDelayMs });
  return nextDueAtForDecision(decision, at, killedRetryDelayMs);
}

// The wall-clock driver (rules 1-2, API): start runs the boot tick immediately, then arms
// EXACTLY ONE timer. Each tick re-arms for clamp(nextDueAt ?? now+maxIntervalMs, now+minGapMs,
// now+maxIntervalMs); the first non-boot arm is never earlier than bootAt + bootSettleMs. Timers are
// unref()'d so a driver never keeps a process (or a test) alive, and a tick that throws still re-arms.
function createDailyBackupDriver({
  tick,
  now = Date.now,
  setTimeout: schedule = setTimeout,
  clearTimeout: unschedule = clearTimeout,
  bootSettleMs = DEFAULT_BOOT_SETTLE_MS,
  maxIntervalMs = DEFAULT_MAX_INTERVAL_MS,
  minGapMs = DEFAULT_MIN_GAP_MS,
  log = console.error,
} = {}) {
  let timer = null;
  let armedAt = null;
  let bootAt = null;
  let stopped = true;
  let settleArmed = false; // the next arm is the settle (first non-boot) tick

  function readNow() {
    const value = typeof now === 'function' ? now() : now;
    const ms = value instanceof Date ? value.getTime() : Number(value);
    return Number.isFinite(ms) ? ms : Date.now();
  }

  function _clear() {
    if (timer !== null) { unschedule(timer); timer = null; }
    armedAt = null;
  }

  function _armNext(nextDueAt) {
    const t = readNow();
    // Rule 1: before the settle tick has run, "nothing scheduled" means the settle tick itself
    // (bootAt + bootSettleMs), not one maxInterval away; the settle bound is also a floor on this arm.
    const settleBound = (!settleArmed && bootAt !== null) ? bootAt + bootSettleMs : null;
    const fallback = settleBound !== null ? settleBound : t + maxIntervalMs;
    const target = Number.isFinite(nextDueAt) ? nextDueAt : fallback;
    let due = Math.min(Math.max(target, t + minGapMs), t + maxIntervalMs);
    if (settleBound !== null && due < settleBound) due = settleBound;
    settleArmed = true;
    _clear();
    armedAt = due;
    timer = schedule(() => {
      timer = null;
      armedAt = null;
      return _tickOnceAndArm();
    }, Math.max(0, due - t));
    // A one-shot timer must never hold a process (or a test runner) open.
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function _tickOnceAndArm() {
    let nextDueAt = null;
    try {
      const result = await tick();
      nextDueAt = result && typeof result === 'object' ? result.nextDueAt : null;
    } catch (e) {
      log(`[backup] daily backup driver tick failed: ${e && e.message}`); // HANDLE: the timer is re-armed below, so one bad tick never stops the driver
    }
    if (stopped) return;
    _armNext(nextDueAt);
  }

  function start() {
    stopped = false;
    bootAt = readNow();
    settleArmed = false;
    _clear();
    // The boot tick runs NOW; only afterwards is the settle timer armed.
    return _tickOnceAndArm();
  }

  function stop() {
    stopped = true;
    _clear();
  }

  return { start, stop, _armedAt: () => armedAt };
}

function createDailyBackupScheduler({
  now,
  listBackupsAsync,
  pruneBackupDir,
  runBackup,
  hasDb,
  ledger = null,
  backupDir = null,
  fsAsync = null,
  backupSetKinds = [],
  discardSet = null,
  maxStartsPerDay = DEFAULT_MAX_STARTS_PER_DAY,
  killedRetryDelayMs = DEFAULT_KILLED_RETRY_DELAY_MS,
  log = console.error,
}) {
  let inFlight = false;
  let prunedDay = '';
  let loggedDay = '';
  let loggedKey = '';
  let bootRecovered = false;
  let tickCount = 0;

  function reset() {
    inFlight = false;
    prunedDay = '';
    loggedDay = '';
    loggedKey = '';
    bootRecovered = false;
    tickCount = 0;
  }

  function _now() {
    const value = typeof now === 'function' ? now() : now;
    const ms = value instanceof Date ? value.getTime() : Number(value);
    return Number.isFinite(ms) ? ms : Date.now();
  }

  function _day() {
    const value = typeof now === 'function' ? now() : now;
    const d = value instanceof Date ? value : new Date(Number(value));
    return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
  }

  function _nextDay(day) {
    const d = new Date(`${day}T00:00:00.000Z`);
    if (!Number.isFinite(d.getTime())) return day;
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  }

  function _logOnce(day, key, message) {
    if (loggedDay === day && loggedKey === key) return;
    loggedDay = day;
    loggedKey = key;
    log(message);
  }

  async function readLedger(day) {
    if (!ledger || typeof ledger.read !== 'function') return EMPTY_LEDGER_STATE;
    try {
      return (await ledger.read(day)) || EMPTY_LEDGER_STATE;
    } catch {
      return EMPTY_LEDGER_STATE; // never throw into the backup path
    }
  }

  async function pruneSafely() {
    try { await pruneBackupDir(); }
    catch (e) { log('[db] backup retention sweep failed:', e.message); }
  }

  // The day's `daily` attempts only: a manual `/api/db-maintenance` run is a real heavy run but it is
  // not a start of the DAILY job, so it must not silently consume the daily budget.
  function dailyAttempts(state) {
    return dailyAttemptsOf(state);
  }

  // Policy, bound to this scheduler's cap/delay. The rules live at module scope (decideDaily) so
  // `computeNextDueAt` and the banner share one copy; behaviour is unchanged.
  function decide(state, { isBoot, nowMs }) {
    return decideDaily(state, { isBoot, nowMs, maxStartsPerDay, killedRetryDelayMs });
  }

  // Every name in `names` that belongs to the set `<ts><tag>` — any kind, any form. Mirrors the
  // matcher in db/parts/16-create-backup.js (_backupSetArtifactNames) so the size map covers each
  // name the injected `discardSet` will remove.
  function setMemberNames(names, ts, tag) {
    const kinds = Array.isArray(backupSetKinds) ? backupSetKinds : [];
    const prefix = `${ts}${tag || ''}.`;
    const out = [];
    for (const name of names) {
      const kind = kinds.find((k) => name.startsWith(`${k}-`));
      if (!kind) continue;
      if (!name.slice(kind.length + 1).startsWith(prefix)) continue;
      out.push(name);
    }
    return out;
  }

  // Boot recovery of ONE dirty run: discard its WHOLE partial set — but ONLY when a `<kind>-<ts><tag>.db`
  // that still holds its `-journal` sidecar is on disk (positive proof of an interrupted VACUUM INTO).
  // The incident: removing just the .db + -journal left the lone
  // `task-manager-<ts><tag>.db.gz` behind, which lib/backup-set-completeness.js counts as a COMPLETE
  // (legacy pre-split) set — so the scheduler read "today already ran" and silently cancelled the
  // killed run's retry. With no journalled member, nothing is touched. Each removed name is logged
  // with the byte size stat'd BEFORE the discard.
  async function discardKilledSet(row) {
    let dir = '';
    try { dir = typeof backupDir === 'function' ? String(backupDir() || '') : ''; } catch { dir = ''; }
    if (!dir || !fsAsync || typeof fsAsync.readdir !== 'function' || typeof fsAsync.stat !== 'function' || !row || !row.ts) return;
    const kinds = Array.isArray(backupSetKinds) ? backupSetKinds : [];
    if (!kinds.length || typeof discardSet !== 'function') return;
    let names = [];
    try { names = await fsAsync.readdir(dir); } catch { return; }
    const present = new Set(names);
    const tag = row.tag || '';
    // The kill signature: a `.db` base whose `-journal` sidecar is still there. Without it the row is
    // no proof of anything on disk, so its directory is left exactly as found.
    const journalled = kinds.some((k) => present.has(`${k}-${row.ts}${tag}.db`) && present.has(`${k}-${row.ts}${tag}.db-journal`));
    if (!journalled) {
      log(`[backup] recovery: no journalled member of ${row.ts}${tag}; leaving its partial set untouched`);
      return;
    }
    // Size every member of THIS set before the discard removes it, so the log line still measures it.
    const sizes = new Map();
    for (const name of setMemberNames(names, row.ts, tag)) {
      let size = 0;
      try { size = (await fsAsync.stat(nodePath.join(dir, name))).size; } catch { /* expected: a stat failure only costs the byte count in the removal log line */ }
      sizes.set(name, size);
    }
    let removed = [];
    try { removed = (await Promise.resolve(discardSet(row.ts, tag))) || []; }
    catch (e) {
      log(`[backup] recovery: could not discard incomplete set ${row.ts}${tag}: ${e.message}`);
      return;
    }
    for (const name of removed) log(`[backup] removed killed partial ${name} (${sizes.get(name) || 0} bytes)`);
  }

  async function bootRecover() {
    if (bootRecovered) return;
    bootRecovered = true;
    if (!ledger || typeof ledger.recoverAttempts !== 'function') return;
    const endedAt = _now();
    let recovered = [];
    try { recovered = (await ledger.recoverAttempts({ pid: process.pid, endedAt })) || []; }
    catch { recovered = []; }
    for (const row of recovered) {
      const how = row.status === 'abandoned' ? 'abandoned' : 'killed mid-run';
      log(`[backup] abort: daily run ${row.ts || '-'}${row.tag || ''} (pid ${row.pid}) was ${how}; removing its partial set`);
      await discardKilledSet(row);
    }
  }

  async function tick() {
    const day = _day();
    if (inFlight) return { nextDueAt: null, started: false }; // a run started by a tick has not settled yet: do nothing
    inFlight = true;
    try {
      const isBoot = tickCount === 0;
      tickCount += 1;
      await bootRecover();
      let bks = [];
      try {
        bks = await listBackupsAsync();
      } catch (e) {
        log('Daily backup check failed:', e.message);
        return { nextDueAt: null, started: false };
      }
      const todayComplete = bks.some((b) => b.complete === true && String(b.createdAt).startsWith(day));
      if (todayComplete) {
        // A COMPLETE set for today already exists. Prune at most once per process per day, so a boot
        // after a killed run still bounds the directory even when nothing new is written.
        if (prunedDay !== day) {
          prunedDay = day;
          await pruneSafely();
        }
        return { nextDueAt: nextUtcMidnightMs(_now()), started: false };
      }
      if (!hasDb()) return { nextDueAt: null, started: false };
      const state = await readLedger(day);
      const nowMs = _now();
      const decision = decide(state, { isBoot, nowMs });
      if (!decision.start) {
        if (decision.closed) {
          _logOnce(day, 'closed', `[backup] daily: day closed after ${decision.reason} (${decision.starts} attempts); next try ${_nextDay(day)}`);
        } else if (decision.reason === 'retry_wait') {
          _logOnce(day, 'retry_wait', `[backup] daily: last daily run was ${decision.status} at ${new Date(decision.endedAt || 0).toISOString()}; next try from an hourly tick (not the boot tick)`);
        }
        return { nextDueAt: nextDueAtForDecision(decision, nowMs, killedRetryDelayMs), started: false };
      }
      try {
        const result = await runBackup({ attempt: { n: decision.starts + 1, max: maxStartsPerDay } });
        if (result && result.skipped) log(`[db] daily backup skipped: ${result.reason}`);
      } catch (e) {
        log('Daily backup failed:', e.message);
      } finally {
        // Retention runs HERE, on main, because the worker may have been terminated rather than
        // returned (the 15-minute timeout) — its own `finally` never runs in that case, which is
        // precisely how the backup store grew without bound.
        await pruneSafely();
      }
      return { nextDueAt: null, started: true };
    } finally {
      inFlight = false;
    }
  }

  return { tick, reset };
}

module.exports = {
  createDailyBackupScheduler,
  createDailyBackupDriver,
  computeNextDueAt,
  DEFAULT_MAX_STARTS_PER_DAY,
  DEFAULT_KILLED_RETRY_DELAY_MS,
  DEFAULT_BOOT_SETTLE_MS,
};
