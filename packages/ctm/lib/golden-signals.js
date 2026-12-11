'use strict';
// Golden-four health signals surfaced in /api/services/status, plus the
// derived global degradation banner. Pulled into a pure module (like
// packages/agent/lib/wal-checkpoint-guard.js's evaluateWalGuard()) so the alarm/
// threshold math — and the banner text/fingerprint it drives — can be
// unit-tested with injected values, without spinning up a server or touching
// memda/CTM.
//
// The four signals a past outage would each have caught early:
//   - event_loop_p99_ms: CTM main-thread event-loop lag (perf-tracker.getEventLoopStats)
//   - wal_bytes: memda brain WAL size (wal-checkpoint-guard)
//   - jobs_stale: memda scheduler jobs whose time-since-last-success
//                          exceeds 3x their interval (count + worst offender)
//   - restarts_last_hour: memda supervisor restart count in the last hour

let _walGuard;
function _loadWalGuard() {
  if (_walGuard !== undefined) return _walGuard;
  try { _walGuard = require('@memda/agent/lib/wal-checkpoint-guard'); }
  catch { _walGuard = null; }
  return _walGuard;
}

// The "no complete core backup for > 26 h" alarm's banner wording. Required from
// lib/backup-overdue.js (pure; requires nothing) so the banner and the services-status `backup`
// block cannot drift. `null` on an unusual packaged layout degrades to the same fixed sentence.
let _backupOverdueLib;
function _loadBackupOverdueLib() {
  if (_backupOverdueLib !== undefined) return _backupOverdueLib;
  try { _backupOverdueLib = require('./backup-overdue'); }
  catch { _backupOverdueLib = null; }
  return _backupOverdueLib;
}

// The owner-facing text names the
// fault in plain words, never a cause code. `causeLabel` and its table live in the policy module (one
// truth for the watchdog and the banner); imported, never copied.
const { causeLabel } = require('./self-restart-policy');

const DEFAULT_EVENT_LOOP_P99_ALARM_MS = 1000;
const DEFAULT_JOBS_STALE_ALARM_COUNT = 0;
const DEFAULT_RESTARTS_ALARM_COUNT = 3;
// A stale job that is only just over its threshold has no owner step, so it goes to the quiet
// list; from this much past its threshold it becomes a top banner with its existing step.
const JOBS_STALE_ACTION_MS = 30 * 60 * 1000;
// The typing
// SLO this module exists to protect -- keystroke-to-paint p95 under budget over a rolling
// 5-minute window, with a minimum sample count before the reading is trusted at all. Constants
// in source (no env flag; a composer freeze isn't something an operator should be able to widen
// away without a code change and a reason).
const TYPING_SLO_P95_MS = 300;
const TYPING_SLO_MIN_COUNT = 20;
const TYPING_SLO_WINDOW_MS = 300_000;
// Mirrors memda's default (see wal-checkpoint-guard.js) — used only if
// that module can't be reached (e.g. an unusual packaged-install layout).
const FALLBACK_WAL_ALARM_BYTES = 268435456;

function _envInt(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

function eventLoopP99AlarmMs() {
  return _envInt('CTM_GOLDEN_EVENT_LOOP_P99_ALARM_MS', DEFAULT_EVENT_LOOP_P99_ALARM_MS);
}
function jobsStaleAlarmCount() {
  return _envInt('CTM_GOLDEN_JOBS_STALE_ALARM_COUNT', DEFAULT_JOBS_STALE_ALARM_COUNT);
}
function restartsLastHourAlarmCount() {
  return _envInt('CTM_GOLDEN_RESTARTS_ALARM_COUNT', DEFAULT_RESTARTS_ALARM_COUNT);
}
function walAlarmBytes() {
  const guard = _loadWalGuard();
  if (guard && typeof guard.walAlarmBytesFromEnv === 'function') {
    try { return guard.walAlarmBytesFromEnv(); } catch { /* expected: walAlarmBytesFromEnv() throwing falls through to the FALLBACK_WAL_ALARM_BYTES return below */ }
  }
  return FALLBACK_WAL_ALARM_BYTES;
}

/**
 * Pure decision step: given the current readings, compute the golden-four
 * payload (with alarm flags + thresholds) and the derived global_banner (or
 * null when nothing is alarming and no actionable Memda incident is active).
 */
// Pure decision step for the typing SLO reading. The sample
// count is EVERY interaction in the window -- painted (`typingCount`) plus never-painted
// (`typingUnpainted`) -- so a total zero-paint window (0 painted, N unpainted: the exact
// incident shape) is never read as 'insufficient'. A breach is ANY unpainted interaction (a
// keystroke that never painted is strictly worse than a slow one; one is enough, at any sample
// count) OR p95 over budget once there are enough samples to trust a percentile.
// `insufficient` is only "no unpainted keystroke, and fewer than TYPING_SLO_MIN_COUNT samples".
// `breachedOn` names which term(s) tripped it (still exactly {ok, breach, insufficient} for
// `state` -- a second, purely descriptive field for the banner).
function _computeTypingSignal({ typingCount = 0, typingP95Ms = 0, typingUnpainted = 0, typingGateTop = '' } = {}) {
  const painted = Number.isFinite(Number(typingCount)) ? Math.max(0, Number(typingCount)) : 0;
  const p95Ms = Number.isFinite(Number(typingP95Ms)) ? Math.max(0, Number(typingP95Ms)) : 0;
  const unpainted = Number.isFinite(Number(typingUnpainted)) ? Math.max(0, Number(typingUnpainted)) : 0;
  const gateTop = typeof typingGateTop === 'string' ? typingGateTop : '';
  const count = painted + unpainted;
  const unpaintedBreached = unpainted > 0;
  const p95Breached = count >= TYPING_SLO_MIN_COUNT && p95Ms > TYPING_SLO_P95_MS;
  const state = (unpaintedBreached || p95Breached)
    ? 'breach'
    : (count < TYPING_SLO_MIN_COUNT ? 'insufficient' : 'ok');
  const breachedOn = state === 'breach'
    ? [p95Breached && 'p95', unpaintedBreached && 'unpainted'].filter(Boolean).join('+')
    : '';
  return { state, p95Ms, unpainted, gateTop, breachedOn };
}

// The services-status top-level `ok`. Never "ok by silence": when the golden
// signals could not be computed at all (the caller's try/catch left them null), the typing SLO is
// unknown and `ok` is false, same as a proven breach.
// Also false while the pool-threadpool alarm is set (a proven stall, or a stale/missing
// pool frame past the boot grace) -- same "never ok by silence" rule as the typing SLO above.
function servicesStatusOk(goldenSignals) {
  const typing = goldenSignals && goldenSignals.typing;
  if (!typing || typeof typing.state !== 'string') return false;
  if (typing.state === 'breach') return false;
  if (goldenSignals && goldenSignals.alarms && goldenSignals.alarms.pool_threadpool) return false;
  return true;
}

// Pure decision step for
// the pool-threadpool alarm. `poolThreadpool.state` is 'ok' | 'stalled' | 'unknown' -- 'unknown'
// means no host-threadpool frame has been seen from the pool at all yet (server just booted, or
// pooling is off). Boot grace, picked for simplicity over a separate uptime clock: 'unknown'
// NEVER alarms. This is sound because the pool's own frame cadence (a probe-tick transition
// frame within ~5s, or a periodic report within reportIntervalMs=60s) means 'unknown' only
// persists for a few seconds after boot in the healthy case -- the ageMs staleness check below
// is what actually catches "frames stopped arriving entirely" (main thread of the pool itself
// wedged/dead), which is a DIFFERENT failure than the threadpool-only stall named above, and only
// applies once a state is actually known.
function _computePoolThreadpoolAlarm(poolThreadpool) {
  const state = poolThreadpool && typeof poolThreadpool.state === 'string' ? poolThreadpool.state : 'unknown';
  if (state === 'unknown') return false;
  if (state === 'stalled') return true;
  const ageMs = Number(poolThreadpool.ageMs);
  return Number.isFinite(ageMs) && ageMs > POOL_THREADPOOL_STALE_FRAME_AGE_MS;
}

const POOL_THREADPOOL_STALE_FRAME_AGE_MS = 90_000;

// How many sessions the last needless
// self-restart cut short. Read off the trust snapshot's `lastFalseRestart.interrupted`; 0 for an old
// row written before the field existed, and 0 for a non-forced restart (the guard only passes with no
// blockers). Pure and defensive: a missing/partial snapshot is simply 0.
function selfRestartInterruptedCount(selfRestart) {
  const lfr = selfRestart && selfRestart.lastFalseRestart;
  const n = lfr ? Number(lfr.interrupted) : 0;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// How many interrupted sessions the banner turns into links before it counts the rest.
const INTERRUPTED_SESSION_LINKS_MAX = 5;
// The title shown for an interrupted session that no longer exists (the resolver answered null).
// The client renders this entry as plain text, not a link, so the owner is never sent to a dead tab.
const MISSING_SESSION_TITLE = 'Session no longer open';
// The owner step when the banner can name the sessions it interrupted.
const INTERRUPTED_SESSIONS_STEP = 'Open each interrupted session and check for a reply that was cut off:';
// The owner step for an old restart row that recorded a cost but no session ids.
const INTERRUPTED_SESSIONS_STEP_NO_IDS = 'Check the interrupted sessions for a reply that was cut off.';

// The sessions the last needless restart cut short, as the Details panel's links. `ids` comes
// off the trust snapshot's `lastFalseRestart.interruptedSessions` (the restart row stores ids only —
// titles change, so they are resolved HERE, at serve time, through the caller's `sessionInfo`). Each
// entry is `{ id, title, machine }`; an id the resolver does not know gets MISSING_SESSION_TITLE (the
// client draws it without a link), and every entry carries the banner's own `machine`. Pure and
// defensive: a non-array list or a throwing resolver degrades to an empty/short list, never a throw.
function resolveInterruptedSessions(ids, sessionInfo, machineName) {
  const list = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id !== '') : [];
  const sessions = list.slice(0, INTERRUPTED_SESSION_LINKS_MAX).map((id) => {
    let title = MISSING_SESSION_TITLE;
    if (typeof sessionInfo === 'function') {
      try {
        const info = sessionInfo(id);
        if (info && typeof info.title === 'string' && info.title.trim()) title = info.title;
      } catch {
        title = MISSING_SESSION_TITLE; /* expected: one unresolvable id must not drop the whole list; it reads as "no longer open" */
      }
    }
    return { id, title, machine: machineName };
  });
  return { sessions, more: Math.max(0, list.length - INTERRUPTED_SESSION_LINKS_MAX) };
}

// How far the worst stale job is past its own threshold, in ms (0 when the row carries no
// usable ages). The same number decides both the banner item's action and its banner-vs-quiet
// placement, so the two can never disagree.
function jobsStaleOverByMs(jobsStaleWorst) {
  const asMs = (value) => (value != null && Number.isFinite(Number(value)) ? Number(value) : null);
  const worstAgeMs = asMs(jobsStaleWorst && jobsStaleWorst.age_ms);
  const worstThresholdMs = asMs(jobsStaleWorst && jobsStaleWorst.threshold_ms);
  if (worstAgeMs == null || worstThresholdMs == null) return 0;
  return worstAgeMs - worstThresholdMs;
}

// The "because..." clause a restart sentence carries, in plain words. Empty string when no
// cause is recorded. `causeLabel` maps the six known codes to owner-facing phrases; an unknown code
// falls through to `causeLabel`'s own identity fallback, named as a recorded fault rather than read
// as a bare token. A label already starting with "its" (the port/address faults) needs no pronoun.
function restartReasonClause(cause) {
  if (cause === null || cause === undefined || cause === '') return '';
  const code = String(cause);
  const label = causeLabel(code);
  if (label === code) return `because of a fault it recorded as ${code}`;
  return label.startsWith('its') ? `because ${label}` : `because it ${label}`;
}

// The shared age reading (Nm/Nh) — reused from lib/backup-overdue.js so the jobs clause and the
// backup sentence round identically. `lib` is loaded through the same lazy seam as the banner text; an
// unusual packaged layout falls back to the identical arithmetic.
function _ageText(ms) {
  const lib = _loadBackupOverdueLib();
  if (lib && typeof lib.formatAgeMs === 'function') return lib.formatAgeMs(ms);
  if (ms == null) return '';
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  const minutes = Math.round(n / 60_000);
  return minutes >= 60 ? `${Math.round(n / 3_600_000)}h` : `${Math.max(1, minutes)}m`;
}

// The jobs_stale sentence, used by BOTH
// the banner line and the item so the two cannot drift. With `entries` it lists up to 3 `name age` pairs
// plus `+N more`; without them it falls back to the count + worst offender. A `governor.level` of
// `hard`/`soft` appends why the jobs are stale and that they resume on their own — no owner step.
const JOBS_STALE_CLAUSE_MAX = 3;
function jobsStaleClause({ staleCount, jobsStaleWorst, jobsStaleEntries, governor }) {
  const entries = Array.isArray(jobsStaleEntries) ? jobsStaleEntries.filter((e) => e && e.name != null) : null;
  let clause;
  if (entries && entries.length) {
    const shown = entries.slice(0, JOBS_STALE_CLAUSE_MAX).map((e) => `${e.name} ${_ageText(e.age_ms)}`).join(', ');
    const more = entries.length > JOBS_STALE_CLAUSE_MAX ? ` +${entries.length - JOBS_STALE_CLAUSE_MAX} more` : '';
    clause = `Memda jobs stale: ${shown}${more}`;
  } else {
    const worstName = jobsStaleWorst && jobsStaleWorst.name ? String(jobsStaleWorst.name) : null;
    const worstAge = _ageText(jobsStaleWorst && jobsStaleWorst.age_ms);
    clause = `${staleCount} stale Memda job${staleCount === 1 ? '' : 's'}`
      + (worstName ? ` (worst: ${worstName} ${worstAge})` : '');
  }
  const level = governor && governor.level;
  if (level === 'hard' || level === 'soft') {
    const reason = governor.reason ? String(governor.reason) : 'memory pressure';
    clause += ` — Memda is holding background jobs while its memory use is high (${reason}); they resume on their own`;
  }
  return clause;
}

// The core-backup banner sentence, resolved from lib/backup-overdue.js so the banner and the
// services-status `backup` block cannot drift. Extracted from computeGoldenSignals so that
// function keeps its size budget; null when the alarm is not active. `coreBackupHealth` names the
// cause of the last daily attempt; absent/unknown keeps today's sentence.
function resolveCoreBackupText(isOverdue, coreBackupAgeMs, coreBackupHealth = null) {
  if (!isOverdue) return null;
  const lib = _loadBackupOverdueLib();
  return (lib && typeof lib.coreBackupOverdueBannerText === 'function')
    ? lib.coreBackupOverdueBannerText(coreBackupAgeMs, coreBackupHealth)
    : 'No complete core backup has been written — the daily backup is not landing';
}

// One structured item per active
// alarm (plus one for an active Memda incident), in the SAME order as the banner `text`'s parts, so
// the client's Details panel can print what/when/where/action/clears per cause. Every field is read
// defensively off the (possibly older or partial) inputs: a missing `at`/`cause` degrades to a plain
// sentence, never a throw, and `text`/`severity`/`fingerprint` keep their exact meaning. Extracted
// from computeGoldenSignals (no behaviour change) so each function stays under its size budget.
//
// Returns `{ items, quiet }`. An alarm key in `quietKeys` is routed to `quiet` instead of the
// banner (same item shape: what/at/machine/clears) so the owner can still find it on the machine card
// without a top banner. The caller decides membership; this function only routes, so the
// banner and the quiet list can never disagree about what an item says.
function buildBannerItems({
  alarms,
  quietKeys = null,
  memdaIncidentActive,
  memdaIncident,
  p99,
  wal,
  thresholds,
  staleCount,
  jobsStaleWorst,
  jobsStaleText,
  restarts,
  selfRestart,
  coreBackupText,
  machineName,
  nowMs,
  // (id) => { title } | null — resolves an interrupted session's title at serve time. Optional;
  // a caller that omits it still gets the entries, all titled MISSING_SESSION_TITLE.
  sessionInfo = null,
}) {
  const asMs = (value) => (value != null && Number.isFinite(Number(value)) ? Number(value) : null);
  const items = [];
  const quiet = [];
  const quietSet = quietKeys instanceof Set ? quietKeys : new Set(Array.isArray(quietKeys) ? quietKeys : []);
  const push = (key, item) => { (quietSet.has(key) ? quiet : items).push(item); };
  if (memdaIncidentActive) {
    push('memda_incident', {
      key: 'memda_incident',
      what: memdaIncident.reason || 'Memda needs attention.',
      at: null,
      machine: machineName,
      action: { step: 'Open Memda to see the repair.', nav: 'memda' },
      clears: 'when Memda recovers',
    });
  }
  if (alarms.event_loop_p99_ms) {
    push('event_loop_p99_ms', {
      key: 'event_loop_p99_ms',
      what: `CTM event loop p99 is ${p99}ms (over ${thresholds.event_loop_p99_ms}ms)`,
      at: null, machine: machineName, action: null, clears: 'when the reading drops below the threshold',
    });
  }
  if (alarms.wal_bytes) {
    push('wal_bytes', {
      key: 'wal_bytes',
      what: `Memda brain WAL is ${Math.round(wal / (1024 * 1024))}MB (over ${Math.round(thresholds.wal_bytes / (1024 * 1024))}MB)`,
      at: null, machine: machineName, action: null, clears: 'when the reading drops below the threshold',
    });
  }
  if (alarms.jobs_stale) {
    const worstAgeMs = asMs(jobsStaleWorst && jobsStaleWorst.age_ms);
    const worstThresholdMs = asMs(jobsStaleWorst && jobsStaleWorst.threshold_ms);
    const crossedAt = worstAgeMs != null && worstThresholdMs != null ? nowMs - worstAgeMs + worstThresholdMs : null;
    push('jobs_stale', {
      key: 'jobs_stale',
      // The same clause the banner line carries, so the item and the summary cannot drift.
      what: jobsStaleText,
      at: crossedAt,
      machine: machineName,
      // The sentence itself says the jobs resume on their own, so there is no owner step. (It
      // still ROUTES a just-over alarm to the quiet list via the caller's `quietKeys`.)
      action: null,
      clears: 'when the job finishes a run',
    });
  }
  if (alarms.restarts_last_hour) {
    push('restarts_last_hour', {
      key: 'restarts_last_hour',
      what: `${restarts} Memda restarts in the last hour`,
      at: null, machine: machineName, action: null, clears: 'when the reading drops below the threshold',
    });
  }
  if (alarms.pool_threadpool) {
    push('pool_threadpool', {
      key: 'pool_threadpool',
      what: 'Terminal host background I/O is stalled — keystrokes may not reach sessions',
      at: null,
      machine: machineName,
      action: { step: 'Restart CTM to recover.' },
      clears: 'after CTM restarts',
    });
  }
  if (alarms.self_restart_escalated) {
    const esc = selfRestart && selfRestart.escalated;
    const clause = esc && esc.cause ? ` ${restartReasonClause(esc.cause)}` : '';
    push('self_restart_escalated', {
      key: 'self_restart_escalated',
      what: `CTM self-restart watchdog escalated${clause} — no further auto-restarts in this window`,
      at: esc && asMs(esc.at) != null ? asMs(esc.at) : null,
      machine: machineName,
      action: { step: 'Restart CTM from the app menu when no session is busy.' },
      clears: 'after CTM restarts',
    });
  }
  if (alarms.self_restart_false) {
    const lfr = selfRestart && selfRestart.lastFalseRestart;
    const until = asMs(selfRestart && selfRestart.falseAlarmUntil);
    const interrupted = selfRestartInterruptedCount(selfRestart);
    const clause = lfr && lfr.cause != null ? ` ${restartReasonClause(lfr.cause)}` : '';
    const cost = interrupted > 0 ? ` and interrupted ${interrupted} session${interrupted === 1 ? '' : 's'}` : '';
    const ids = lfr && Array.isArray(lfr.interruptedSessions) ? lfr.interruptedSessions : [];
    const item = {
      key: 'self_restart_false',
      what: `CTM restarted itself${clause}, but the restart was not needed${cost}`,
      at: lfr && asMs(lfr.at) != null ? asMs(lfr.at) : null,
      machine: machineName,
      // With sessions cut short there IS an owner step; with none the item is routed to
      // the quiet list and carries no action. When the restart recorded the ids, the step tells
      // the owner to open each one and the item names them (`sessions`/`more`); an OLD row with a cost
      // but no ids keeps the plain sentence. `clears` carries the absolute expiry (epoch ms); the
      // client formats it in Pacific time.
      action: interrupted > 0
        ? { step: ids.length ? INTERRUPTED_SESSIONS_STEP : INTERRUPTED_SESSIONS_STEP_NO_IDS }
        : null,
      clears: until != null ? `by itself at ${until}` : 'by itself within 24 h',
    };
    if (ids.length) {
      const { sessions, more } = resolveInterruptedSessions(ids, sessionInfo, machineName);
      item.sessions = sessions;
      item.more = more;
    }
    push('self_restart_false', item);
  }
  if (alarms.self_restart_incident) {
    const inc = selfRestart && selfRestart.incident;
    push('self_restart_incident', {
      key: 'self_restart_incident',
      what: 'CTM self-restart watchdog opened an incident — a fault its own restarts did not fix',
      at: inc && asMs(inc.openedAt) != null ? asMs(inc.openedAt) : null,
      machine: machineName,
      action: { step: 'Read the debugger session it opened in the session list.' },
      clears: 'when the incident closes',
    });
  }
  if (alarms.core_backup_overdue) {
    push('core_backup_overdue', {
      key: 'core_backup_overdue',
      what: coreBackupText,
      at: null,
      machine: machineName,
      // The sentence names the cause and what CTM is doing, so the item carries no owner step.
      action: null,
      clears: 'when a backup completes',
    });
  }
  return { items, quiet };
}

// The banner's one-line `text`, one clause per BANNER alarm, in the same order as the banner
// `items`. Extracted from computeGoldenSignals so that function keeps its size budget. A key in
// `quietKeys` never contributes a clause: that is the whole point of the quiet list.
function bannerTextParts({
  alarms,
  quietKeys,
  memdaIncidentActive,
  memdaIncident,
  p99,
  wal,
  staleCount,
  jobsStaleWorst,
  jobsStaleText,
  restarts,
  selfRestart,
  coreBackupText,
}) {
  const parts = [];
  if (memdaIncidentActive) parts.push(memdaIncident.reason || 'Memda needs attention.');
  if (alarms.event_loop_p99_ms && !quietKeys.has('event_loop_p99_ms')) parts.push(`Event loop p99 ${p99}ms`);
  if (alarms.wal_bytes && !quietKeys.has('wal_bytes')) parts.push(`WAL ${Math.round(wal / (1024 * 1024))}MB`);
  // The shared clause (names + ages + the governor cause), never the bare "worst: <name>".
  if (alarms.jobs_stale && !quietKeys.has('jobs_stale')) parts.push(jobsStaleText);
  if (alarms.restarts_last_hour && !quietKeys.has('restarts_last_hour')) parts.push(`${restarts} restarts in the last hour`);
  // Exact banner text — keystrokes silently not reaching sessions is the actionable consequence
  // an operator needs named, not just "pool_threadpool: stalled".
  if (alarms.pool_threadpool) {
    parts.push('Terminal host background I/O is stalled — keystrokes may not reach sessions; restart CTM to recover');
  }
  // The watchdog's own report-only bits.
  if (alarms.self_restart_escalated) {
    parts.push('CTM self-restart watchdog escalated — no further auto-restarts in this window; operator action needed');
  }
  // Only a needless restart that CUT SESSIONS SHORT is a banner; the plain cost is named.
  if (alarms.self_restart_false && !quietKeys.has('self_restart_false')) {
    const n = selfRestartInterruptedCount(selfRestart);
    parts.push(`CTM restarted itself without need and interrupted ${n} session${n === 1 ? '' : 's'}`);
  }
  // An open incident is the watchdog having handed a fault to the debugger escalation.
  if (alarms.self_restart_incident) {
    parts.push('CTM self-restart watchdog opened an incident — a fault its own restarts did not fix; a debugger session is being escalated');
  }
  // The daily backup has not produced a complete core set — a data-protection failure the owner
  // has to act on, so it names the consequence, not the metric.
  if (alarms.core_backup_overdue) parts.push(coreBackupText);
  return parts;
}

function computeGoldenSignals({
  eventLoopP99Ms = null,
  memdaEventLoopP99Ms = null,
  walBytes = null,
  jobsStaleCount = 0,
  jobsStaleWorst = null,
  // Memda's per-job stale entries
  // ({name, age_ms, threshold_ms}, worst first) from /healthz's jobs_stale.entries. null/absent (an
  // older memda, or no scheduler) keeps the fallback sentence, so mixed-version CTM<->memda is safe.
  jobsStaleEntries = null,
  restartsLastHour = 0,
  governor = null,
  governorAgeMs = null,
  memdaIncident = null,
  typingCount = 0,
  typingP95Ms = 0,
  typingUnpainted = 0,
  typingGateTop = '',
  poolThreadpool = null,
  selfRestart = null,
  // The daily-backup overdue bit (lib/backup-overdue.js's
  // computeCoreBackupHealth) plus its age, for the banner text. Defaults to `null`/absent so every
  // existing caller — and a caller that cannot read the backup dir — is unchanged (no alarm).
  coreBackupOverdue = null,
  coreBackupAgeMs = null,
  // lib/backup-overdue.js's full verdict
  // (last_attempt/next_try), so the sentence names the cause of the last try and CTM's action. Absent
  // (a caller that does not pass it) keeps today's sentence exactly.
  coreBackupHealth = null,
  // This CTM's display name, stamped onto
  // every banner item so the Details panel says WHERE. null (the default) leaves it blank — the
  // caller passes the hub-bridge self identity's displayName.
  machineName = null,
  // (id) => { title } | null — resolves an interrupted session's title at serve time
  // for the self_restart_false item's `sessions` links. Optional; a caller that omits it still gets
  // the entries, each titled "Session no longer open" (no link). Titles are never stored on the row.
  sessionInfo = null,
  now = Date.now(),
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const thresholds = {
    event_loop_p99_ms: eventLoopP99AlarmMs(),
    wal_bytes: walAlarmBytes(),
    jobs_stale: jobsStaleAlarmCount(),
    restarts_last_hour: restartsLastHourAlarmCount(),
  };
  const p99 = Number.isFinite(Number(eventLoopP99Ms)) ? Number(eventLoopP99Ms) : 0;
  const walKnown = walBytes !== null && walBytes !== undefined && Number.isFinite(Number(walBytes));
  const wal = walKnown ? Number(walBytes) : null;
  const governorAgeKnown = governorAgeMs !== null
    && governorAgeMs !== undefined
    && Number.isFinite(Number(governorAgeMs));
  const staleCount = Number.isFinite(Number(jobsStaleCount)) ? Number(jobsStaleCount) : 0;
  const restarts = Number.isFinite(Number(restartsLastHour)) ? Number(restartsLastHour) : 0;

  const poolThreadpoolState = poolThreadpool && typeof poolThreadpool.state === 'string' ? poolThreadpool.state : 'unknown';

  const alarms = {
    event_loop_p99_ms: p99 > thresholds.event_loop_p99_ms,
    wal_bytes: walKnown && wal > thresholds.wal_bytes,
    jobs_stale: staleCount > thresholds.jobs_stale,
    restarts_last_hour: restarts > thresholds.restarts_last_hour,
    // Report-only -- this alarm
    // never triggers a restart/respawn/kill on its own; it only drives the banner + `ok`.
    pool_threadpool: _computePoolThreadpoolAlarm(poolThreadpool),
    // Report-only
    // alarms off the self-restart watchdog's snapshot(). Read DEFENSIVELY -- a caller that does not
    // pass `selfRestart` (or passes a snapshot with neither field) is simply "no alarm", never a
    // throw and never a spurious banner. `self_restart_escalated` is the latch (budget spent,
    // no more restarts); `self_restart_false` is the 24 h post-demotion alarm, carried as an
    // absolute `falseAlarmUntil` timestamp compared against `now`.
    self_restart_escalated: !!(selfRestart && selfRestart.escalated),
    self_restart_false: !!(selfRestart && Number(selfRestart.falseAlarmUntil) > nowMs),
    // An incident is OPEN on this machine — a fault the watchdog's own restarts did
    // not fix, which is exactly the case the debugger escalation hands to an agent. True iff
    // snapshot().incident is open; missing from an older or partial snapshot reads as no alarm.
    self_restart_incident: !!(selfRestart && selfRestart.incident),
    // No complete set carrying a verified core member for > CTM_BACKUP_OVERDUE_MS
    // (default 26 h). Report-only like the watchdog bits: it drives the banner + is exposed in the
    // services-status `backup` block; it triggers no restart/kill on its own. `null`/absent (a caller
    // that does not pass it) reads as no alarm, exactly like the other optional inputs above.
    core_backup_overdue: !!coreBackupOverdue,
  };

  const goldenSignals = {
    event_loop_p99_ms: p99,
    // Bonus/informational — cheaply available off the same memda /healthz
    // read as wal_bytes/jobs_stale, but NOT one of the strict golden-four
    // (event_loop_p99_ms's contract is CTM's own main loop).
    memda_event_loop_p99_ms: Number.isFinite(Number(memdaEventLoopP99Ms)) ? Number(memdaEventLoopP99Ms) : null,
    wal_bytes: wal,
    wal_state: walKnown ? 'known' : 'unknown',
    jobs_stale: { count: staleCount, worst: jobsStaleWorst || null },
    restarts_last_hour: restarts,
    governor: governor && typeof governor === 'object'
      ? {
          ...governor,
          age_ms: governorAgeKnown ? Number(governorAgeMs) : null,
        }
      : null,
    thresholds,
    alarms,
    // Passthrough of the pool's own reading (pendingRequests/oldestPendingMs/requestsPerMin)
    // alongside the derived alarm above, so a caller/UI can show the raw numbers, not just the bit.
    pool_threadpool: {
      state: poolThreadpoolState,
      pendingRequests: Number.isFinite(Number(poolThreadpool?.pendingRequests)) ? Number(poolThreadpool.pendingRequests) : null,
      oldestPendingMs: Number.isFinite(Number(poolThreadpool?.oldestPendingMs)) ? Number(poolThreadpool.oldestPendingMs) : null,
      requestsPerMin: Number.isFinite(Number(poolThreadpool?.requestsPerMin)) ? Number(poolThreadpool.requestsPerMin) : null,
      ageMs: Number.isFinite(Number(poolThreadpool?.ageMs)) ? Number(poolThreadpool.ageMs) : null,
    },
    // Report-only signal, distinct from `alarms` above -- it does not feed the global
    // banner or `anyAlarm` below (the developer-only typing SLO banner that used to surface
    // this in the UI was removed; the signal itself stays available for diagnosis),
    // but it DOES gate the top-level `ok` field the caller (server.js apiServicesStatus) reports.
    typing: _computeTypingSignal({ typingCount, typingP95Ms, typingUnpainted, typingGateTop }),
  };

  const memdaIncidentActive = !!(memdaIncident
    && ['detected', 'repairing', 'failed'].includes(memdaIncident.status));
  const activeAlarmKeys = Object.keys(alarms).filter((key) => alarms[key]);

  // Which active alarms go to the QUIET list instead of the top banner. An alarm in
  // here keeps its golden-signals bit (`alarms.<key>` stays true) and still gets an item — it just
  // leaves the banner's text/fingerprint/severity/items. Both conditions are the same numbers
  // buildBannerItems uses for the item's `action`, so placement and wording cannot drift.
  const quietKeys = new Set();
  if (alarms.self_restart_false && selfRestartInterruptedCount(selfRestart) === 0) quietKeys.add('self_restart_false');
  if (alarms.jobs_stale && jobsStaleOverByMs(jobsStaleWorst) < JOBS_STALE_ACTION_MS) quietKeys.add('jobs_stale');
  // These three carry no owner step (their items' `action` is null), so a top banner for them is
  // noise — they go to the quiet list instead. Their golden-signals bits stay true.
  if (alarms.event_loop_p99_ms) quietKeys.add('event_loop_p99_ms');
  if (alarms.wal_bytes) quietKeys.add('wal_bytes');
  if (alarms.restarts_last_hour) quietKeys.add('restarts_last_hour');

  // Only the alarms still on the banner count toward "something is alarming" — a quiet item on its own
  // must not raise a banner (the whole point of the quiet list).
  const bannerAlarmKeys = activeAlarmKeys.filter((key) => !quietKeys.has(key));
  const anyAlarm = bannerAlarmKeys.length > 0;
  const jobsStaleBanner = alarms.jobs_stale && !quietKeys.has('jobs_stale');
  const coreBackupText = resolveCoreBackupText(alarms.core_backup_overdue, coreBackupAgeMs, coreBackupHealth);
  const jobsStaleText = alarms.jobs_stale
    ? jobsStaleClause({ staleCount, jobsStaleWorst, jobsStaleEntries, governor })
    : null;

  // Built once, for BOTH placements: the banner items and the quiet items come from one code path.
  const { items, quiet } = buildBannerItems({
    alarms,
    quietKeys,
    memdaIncidentActive,
    memdaIncident,
    p99,
    wal,
    thresholds,
    staleCount,
    jobsStaleWorst,
    jobsStaleText,
    restarts,
    selfRestart,
    coreBackupText,
    machineName,
    nowMs,
    sessionInfo,
  });

  let globalBanner = null;
  if (anyAlarm || memdaIncidentActive) {
    // Severity: an active Memda incident, 2+ simultaneous alarms, or either
    // of the two "something is actively breaking" signals (stale jobs /
    // restart-looping / a stalled pool threadpool) reads as an error; a
    // single lag/WAL-size alarm alone reads as a warning (still worth
    // surfacing, less urgent). An escalation — or an open incident — is
    // the watchdog having given up on self-healing, so it reads as an error too.
    // A missing daily core backup is a data-protection failure, so it reads
    // as an error on its own — the same "act now" class as stale jobs.
    // `restarts_last_hour` only reads as an error while it is a banner alarm; once quiet it
    // drops out of this clause (the `bannerAlarmKeys.length >= 2` term still counts it if it ever
    // returns to the banner).
    const severity = (memdaIncidentActive || bannerAlarmKeys.length >= 2 || jobsStaleBanner || (alarms.restarts_last_hour && !quietKeys.has('restarts_last_hour')) || alarms.pool_threadpool || alarms.self_restart_escalated || alarms.self_restart_incident || alarms.core_backup_overdue)
      ? 'error'
      : 'warning';

    const fingerprintParts = [...bannerAlarmKeys];
    if (memdaIncidentActive) fingerprintParts.push(`incident:${memdaIncident.code || 'unknown'}`);
    globalBanner = {
      severity,
      text: bannerTextParts({
        alarms,
        quietKeys,
        memdaIncidentActive,
        memdaIncident,
        p99,
        wal,
        staleCount,
        jobsStaleWorst,
        jobsStaleText,
        restarts,
        selfRestart,
        coreBackupText,
      }).join(' · '),
      fingerprint: fingerprintParts.sort().join('+') || 'unknown',
      // The structured items the client's Details panel renders, one per active banner alarm key
      // (plus an active Memda incident), in the same order as `text`'s parts. `text`/`severity`/
      // `fingerprint` above keep their current meaning byte-for-byte, so existing clients and tests
      // keep working. Quiet items are NOT here — they ride alongside as `quiet_items` below.
      items,
    };
  }

  return { golden_signals: goldenSignals, global_banner: globalBanner, quiet_items: quiet };
}

const DEFAULT_BANNER_HYSTERESIS_HOLD_MS = 30000;

function bannerHysteresisHoldMs() {
  return _envInt('CTM_GOLDEN_BANNER_HYSTERESIS_HOLD_MS', DEFAULT_BANNER_HYSTERESIS_HOLD_MS);
}

/**
 * Pure hysteresis step for the global banner. The banner is an IN-FLOW element between #topbar
 * and <main>, so every show/hide changes #terminal-area's height (32px on one line, 45px once it
 * wraps). That resizes the PTY grid, SIGWINCHes the provider, and re-triggers terminal activation
 * — which briefly closes terminal input. The alarms driving it are bare threshold comparisons
 * (`p99 > 1000ms`, `restarts > 3`) over noisy metrics, so a reading hovering at its threshold
 * flips the banner every poll and the terminal rows flap with it. Live evidence:
 * client-rows-flap 41<->39 with termAreaH alternating 719 (shown) / 751 (hidden) at a constant
 * innerH of 859 — the exact 32px of this element.
 *
 * So a *warning* has to hold for `holdMs` before it is allowed to move the layout, while an
 * *error* still surfaces on the first reading (a user must not wait to be told Memda is down).
 * Hiding is always sticky for the same reason: a momentary clear reading must not bounce the
 * layout back. While a banner is shown its text/severity update in place, since that costs no
 * layout change.
 *
 * Deliberately measured in TIME, not in polls: this state is server-side and shared by every
 * client, while the poll cadence varies (20s idle, 3s with the app menu open) and N clients
 * advance a poll counter N times faster — a count would silently stop debouncing exactly when
 * more clients are watching. Caller owns the returned `state` and threads it back on the next
 * poll (server.js's apiServicesStatus), keeping this module pure and unit-testable per its
 * existing contract.
 */
function applyBannerHysteresis({ banner = null, state = null, now = Date.now(), holdMs } = {}) {
  const hold = Math.max(0, Number.isFinite(Number(holdMs)) ? Number(holdMs) : bannerHysteresisHoldMs());
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const shown = state && state.shown ? state.shown : null;
  const pendingFingerprint = state ? String(state.pendingFingerprint || '') : '';
  // `null` — not 0 — means "no timer running". A timestamp of 0 is a legitimate clock reading, so
  // using 0 as the sentinel would silently restart the hold at that instant.
  // `Number(null)` is 0 and 0 is finite, so null/undefined must be rejected BEFORE coercion —
  // otherwise "no timer running" silently becomes "timer started at epoch 0", and with real
  // Date.now() values `at - 0` always clears any hold, hiding the banner instantly. Live
  // verification caught exactly that; unit tests using small `now` values could not.
  const asTime = (value) => {
    if (value === null || value === undefined) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const pendingSince = state ? asTime(state.pendingSince) : null;
  const clearSince = state ? asTime(state.clearSince) : null;
  const visible = (value) => ({ banner: value, state: { shown: value, pendingFingerprint: '', pendingSince: null, clearSince: null } });
  const hidden = () => ({ banner: null, state: { shown: null, pendingFingerprint: '', pendingSince: null, clearSince: null } });

  if (banner) {
    // Already visible: keep it visible and let the content follow the current reading. No layout
    // change, so there is nothing to debounce.
    if (shown) return visible(banner);
    // An error is actionable now; only a warning has to prove it is not noise first.
    if (banner.severity === 'error') return visible(banner);
    const fingerprint = String(banner.fingerprint || '');
    const sameCause = pendingFingerprint !== '' && pendingFingerprint === fingerprint;
    const heldSince = sameCause && pendingSince !== null ? pendingSince : at;
    if (at - heldSince >= hold) return visible(banner);
    return {
      banner: null,
      state: { shown: null, pendingFingerprint: fingerprint, pendingSince: heldSince, clearSince: null },
    };
  }

  // Nothing alarming this reading. A banner already on screen only comes down once the clear has
  // held, so a momentary good reading cannot flap the layout.
  if (shown) {
    const clearedSince = clearSince !== null ? clearSince : at;
    if (at - clearedSince >= hold) return hidden();
    return {
      banner: shown,
      state: { shown, pendingFingerprint: '', pendingSince: null, clearSince: clearedSince },
    };
  }
  return hidden();
}

module.exports = {
  applyBannerHysteresis,
  bannerHysteresisHoldMs,
  computeGoldenSignals,
  eventLoopP99AlarmMs,
  jobsStaleAlarmCount,
  restartsLastHourAlarmCount,
  walAlarmBytes,
  servicesStatusOk,
  DEFAULT_EVENT_LOOP_P99_ALARM_MS,
  DEFAULT_JOBS_STALE_ALARM_COUNT,
  DEFAULT_RESTARTS_ALARM_COUNT,
  FALLBACK_WAL_ALARM_BYTES,
  TYPING_SLO_P95_MS,
  TYPING_SLO_MIN_COUNT,
  TYPING_SLO_WINDOW_MS,
  POOL_THREADPOOL_STALE_FRAME_AGE_MS,
  JOBS_STALE_ACTION_MS,
};
