'use strict';

// At boot, CTM
// ANNOUNCES the declared work (restart inhibitors) that a restart or a reboot interrupted.
//
// A reboot cannot be deferred by an app (`systemd` block inhibitors cover shutdown/sleep only,
// macOS offers no app veto, enforced updates force-quit apps), so the honest answer is to REPORT what
// the held work was. The mechanism has three parts:
//
//   1. THE SNAPSHOT (`<registryDir>.last-live.json`). Every time CTM reads the inhibitor registry
//      (the restart gate's `inhibitors()` seam, plus a 30 s job on the EXISTING `S.Scheduler` tick)
//      it persists `{v, written_at, boot_id?, live:[{id, reason, holder, created_at, expires_at}]}`.
//      The registry dir is derived from `lib/restart-inhibitors.js#registryDir` (never re-derived here).
//   2. THE BOOT COMPARE. `announceInterruptedAtBoot` reads the snapshot and, for each id that was live
//      then and is now `stale` because its HOLDER DIED (a `pid_reused`/`holder_exit` entry — never
//      an `expired` one, whose holder is alive and simply let the deadline lapse, and never a released
//      one, whose file is gone), appends ONE restart-ledger row `stage:'inhibitor_interrupted'`
//      `{id, reason, holder, cause}`. `cause` is `'reboot'` when the host boot time is after the
//      inhibitor's `created_at`, else `'holder_exit'`. Then it REWRITES the snapshot from the current
//      state so a second boot does not announce the same ids twice.
//   3. ONE OWNER NOTICE, through the SAME channel the boot-time health-window alert already uses
//      (lib/mobile-notification-dispatcher.js's shared dispatcher, category `restart_interrupted` =
//      high severity, never quiet-hours suppressed), reached through an INJECTED `dispatch` transport
//      (the boot module's split-bundle entry already reaches the dispatcher; requiring it here would
//      only add test reach). The generic (preview-less) form carries the COUNT and nothing private.
//
// HARD RULES: nothing here blocks, delays or refuses a boot or a restart. An unreadable or
// corrupt `.last-live.json` is ONE REPORT log line and NO announcement. The inhibitor file is NEVER
// deleted (the holder's own recovery reads it). Every function is individually guarded.

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const restartInhibitors = require('./restart-inhibitors');
const procInfo = require('@memda/shared/platform/proc-info');
const { atomicWriteFile } = require('../atomic-write');
// The restart-ledger row is written by the LEDGER's own appender, exactly as
// the health window's `appendHealthWindowRow` was added: `VALID_STAGES` there now carries
// `inhibitor_interrupted`, so the row keeps the ledger's format, rotation and console-line conventions
// instead of a second, parallel writer of the same JSONL.
const { appendInhibitorInterruptedRow: ledgerAppendInhibitorInterruptedRow } = require('./restart-ledger');

const SNAPSHOT_FILE = '.last-live.json';
const SNAPSHOT_VERSION = 1;
// The ledger stage names, verbatim. lib/restart-ledger.js#VALID_STAGES carries it, and
// `appendInhibitorInterruptedRow` (re-exported below) is the ledger's own appender for it.
const STAGE_INHIBITOR_INTERRUPTED = 'inhibitor_interrupted';
const CAUSE_REBOOT = 'reboot';
const CAUSE_HOLDER_EXIT = 'holder_exit';
const CAUSES = Object.freeze([CAUSE_REBOOT, CAUSE_HOLDER_EXIT]);
// "one owner-visible notice ... lists the reasons, capped at a few, plus a count".
const DEFAULT_REASON_CAP = 3;
const NOTICE_TITLE = 'CTM: declared work was interrupted';
// The snapshot job's cadence on the existing scheduler tick (S.Scheduler, tickMs 5000). No new timer:
// the scheduler owns the only interval; this is one more job on it.
const SNAPSHOT_TICK_MS = 30000;

// ── the boot-compare window (the race fix) ────────────────────────────────────────────────
//
// THE RACE. `announceInterruptedAtBoot` reads `.last-live.json` ASYNCHRONOUSLY. Between that call and
// its completion any OTHER writer — the restart gate's read, which a `/api/services/status` poll fires
// right after listen, or the 30 s snapshot job — can overwrite the file with the CURRENT state. The
// current state no longer holds the dead holders, so the compare then finds nothing and the
// interruption is silently lost.
//
// THE FIX is at the source: the boot compare OPENS A WINDOW. `announceInterruptedAtBoot` creates the
// promise below SYNCHRONOUSLY on entry, before its first `await`, and settles it the instant step (a) —
// reading the previous snapshot — has finished, success or failure. Every non-boot writer
// (`recordLiveSnapshot`) awaits a pending window before it writes, so a snapshot fired during the
// compare cannot land before the compare's read. A process that never starts a boot compare (a CLI, a
// unit test) sees `null` and writes as it always did.
let _bootCompareWindow = null;

/** Is a boot compare holding the snapshot read open right now? (Boot is the only opener.) */
function bootComparePending() {
  return _bootCompareWindow !== null;
}

/** Wait out a pending boot-compare window, if this process is inside one. Never rejects, never blocks. */
async function awaitBootCompareWindow() {
  const window = _bootCompareWindow;
  if (!window) return;
  try {
    await window;
  } catch {
    /* expected: the window is a barrier, not a result -- it is resolve-only and never reaches here */
  }
}

// ── pure: the snapshot ────────────────────────────────────────────────────────────────────────────

/** The snapshot file for a registry dir. */
function snapshotPath(dir) {
  return path.join(dir, SNAPSHOT_FILE);
}

/** The five fields the snapshot keeps for each LIVE entry, in order. */
function liveRow(entry) {
  return {
    id: entry.id,
    reason: entry.reason == null ? '' : String(entry.reason),
    holder: entry.holder && typeof entry.holder === 'object' ? entry.holder : null,
    created_at: entry.created_at == null ? null : String(entry.created_at),
    expires_at: entry.expires_at == null ? null : String(entry.expires_at),
  };
}

/** `entries` (a `listSync`/`list` result) -> the `live` array of the snapshot (state === 'live' only). */
function liveRows(entries) {
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && entry.state === 'live' && typeof entry.id === 'string')
    .map(liveRow);
}

/** The whole snapshot document. `boot_id` is omitted when the platform has none (darwin). */
function buildSnapshot(entries, { now = Date.now, bootId = null } = {}) {
  const snapshot = {
    v: SNAPSHOT_VERSION,
    written_at: new Date(Number(now())).toISOString(),
    live: liveRows(entries),
  };
  if (bootId) snapshot.boot_id = String(bootId);
  return snapshot;
}

// ── pure: boot time + cause ───────────────────────────────────────────────────────────────────────

/**
 * The host boot instant in epoch ms, cross-platform, with NO `/proc` literal (tools/platform-seam-lint.js's
 * ctm ceiling is already met): the clock minus `os.uptime()`. This is the existing in-repo pattern
 * (lib/hub-bridge-ttl-grants.js#hostBootMs). `packages/shared/platform/proc-info.js` exposes a boot ID but no
 * boot TIME reader, so there is no seam to route through yet; 0 means "unknown" and yields `holder_exit`.
 */
function hostBootTimeMs({ now = Date.now, uptime = () => os.uptime() } = {}) {
  try {
    const seconds = Number(uptime());
    if (!Number.isFinite(seconds) || seconds < 0) return 0;
    return Number(now()) - seconds * 1000;
  } catch {
    /* expected: a platform without os.uptime() reads as "unknown" -> holder_exit, never a wrong cause */
    return 0;
  }
}

/** `'reboot'` when the host booted AFTER the hold was created, else `'holder_exit'`. */
function classifyCause(createdAt, bootTimeMs) {
  const created = Date.parse(createdAt == null ? '' : String(createdAt));
  if (!Number.isFinite(created) || !Number.isFinite(Number(bootTimeMs)) || Number(bootTimeMs) <= 0) {
    return CAUSE_HOLDER_EXIT;
  }
  return Number(bootTimeMs) > created ? CAUSE_REBOOT : CAUSE_HOLDER_EXIT;
}

/**
 * The compare, PURE: for each `previousLive` row whose id is NOT live in `entries` **and is now
 * `stale` because its holder died**, one ledger row. An id that is still live (its holder survived, for
 * example a durable job) is not announced; an `expired` entry (holder alive, deadline lapsed) is not an
 * interruption; a released/missing id is complete work, not an interruption.
 */
function interruptedRows(previousLive, entries, { bootTimeMs = 0 } = {}) {
  const byId = new Map();
  for (const entry of (Array.isArray(entries) ? entries : [])) {
    if (entry && typeof entry.id === 'string' && entry.state) byId.set(entry.id, entry);
  }
  const rows = [];
  for (const previous of (Array.isArray(previousLive) ? previousLive : [])) {
    if (!previous || typeof previous.id !== 'string') continue;
    const current = byId.get(previous.id);
    if (!current || current.state !== 'stale') continue;
    rows.push({
      id: previous.id,
      reason: previous.reason == null ? '' : String(previous.reason),
      holder: previous.holder && typeof previous.holder === 'object' ? previous.holder : null,
      created_at: previous.created_at == null ? null : String(previous.created_at),
      cause: classifyCause(previous.created_at, bootTimeMs),
    });
  }
  return rows;
}

/** Notice content: the reasons capped at `cap`, PLUS the total count. */
function buildNotice(rows, { cap = DEFAULT_REASON_CAP } = {}) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const limit = Number.isInteger(cap) && cap > 0 ? cap : DEFAULT_REASON_CAP;
  const reasons = [];
  for (const row of list.slice(0, limit)) {
    const reason = row.reason == null ? '' : String(row.reason).trim();
    if (reason) reasons.push(reason);
  }
  const count = list.length;
  const shown = reasons.length;
  const summary = reasons.length ? `${reasons.join('; ')}${count > shown ? `, +${count - shown} more` : ''}` : `${count} hold(s)`;
  const title = NOTICE_TITLE;
  const body = `${count} declared hold(s) were interrupted by a restart or reboot: ${summary}`;
  return {
    count,
    reasons,
    ids: list.map((row) => row.id),
    causes: list.map((row) => row.cause),
    title,
    body,
  };
}

// ── thin I/O: the snapshot on disk ────────────────────────────────────────────────────────────────

/** Write `snapshot` atomically to `<dir>.last-live.json` (mkdir -p first; async end to end). */
async function writeSnapshot({ dir, entries = [], now = Date.now, bootId = null } = {}) {
  const registryDir = dir || restartInhibitors.registryDir();
  const snapshot = buildSnapshot(entries, { now, bootId });
  await fsp.mkdir(registryDir, { recursive: true });
  await atomicWriteFile(snapshotPath(registryDir), `${JSON.stringify(snapshot)}\n`);
  return snapshot;
}

/** Read the CURRENT registry and persist this moment's live list. The one call a tick/gate read makes. */
async function recordLiveSnapshot({ dir, now = Date.now, bootId = undefined, entries } = {}) {
  const registryDir = dir || restartInhibitors.registryDir();
  // Never write over the boot compare's read. A writer that fires while the compare is
  // reading the previous snapshot waits here; a writer outside a boot (a CLI, a unit test) sees no
  // window and proceeds directly. Snapshot entries are resolved AFTER the wait, so the write really is
  // "this moment", not "the moment the caller was scheduled".
  await awaitBootCompareWindow();
  const resolvedEntries = entries || restartInhibitors.listSync({ dir: registryDir, now: now() });
  const resolvedBootId = bootId === undefined ? procInfo.readBootIdSync() : bootId;
  return writeSnapshot({ dir: registryDir, entries: resolvedEntries, now, bootId: resolvedBootId });
}

/**
 * Read `.last-live.json`. NEVER throws: `{ok:true, snapshot}` (null when absent), or `{ok:false, error}`
 * for an unreadable/corrupt file -- the caller reports ONE line and announces nothing.
 */
async function readSnapshot({ dir } = {}) {
  const registryDir = dir || restartInhibitors.registryDir();
  let raw;
  try {
    raw = await fsp.readFile(snapshotPath(registryDir), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, snapshot: null };
    return { ok: false, error: `unreadable: ${(error && error.message) || error}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error: `malformed JSON: ${(error && error.message) || error}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'not a JSON object' };
  if (parsed.v !== SNAPSHOT_VERSION) return { ok: false, error: `unsupported version: ${JSON.stringify(parsed.v)}` };
  if (!Array.isArray(parsed.live)) return { ok: false, error: 'live is not an array' };
  return { ok: true, snapshot: parsed };
}

// ── thin I/O: the restart-ledger row ──────────────────────────────────────────────────────────────

function boundedHolder(holder) {
  if (!holder || typeof holder !== 'object') return null;
  const pid = Number(holder.pid);
  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    start_token: holder.start_token == null ? null : String(holder.start_token).slice(0, 64),
    host: holder.host == null ? null : String(holder.host).slice(0, 120),
    cmd: holder.cmd == null ? '' : String(holder.cmd).slice(0, 240),
  };
}

/** The exact record names: `{at, stage:'inhibitor_interrupted', id, reason, holder, cause}`. */
function inhibitorInterruptedRecord(row, { now = Date.now } = {}) {
  return {
    at: new Date(Number(now())).toISOString(),
    stage: STAGE_INHIBITOR_INTERRUPTED,
    id: String(row && row.id ? row.id : '').slice(0, 160),
    reason: String((row && row.reason) || '').slice(0, 200),
    holder: boundedHolder(row && row.holder),
    cause: CAUSES.includes(row && row.cause) ? row.cause : CAUSE_HOLDER_EXIT,
  };
}

/**
 * Append ONE `inhibitor_interrupted` row to the EXISTING restart ledger through the ledger's OWN
 * appender, so the file, the rotation, the field bounding and the
 * `[restart-ledger] ...` console line are the ledger's conventions and not a second writer's.
 *
 * The row's `at` is stamped HERE, from the injected clock, so a test can pin it (the ledger appender
 * has no clock seam); the appender keeps `at` when the row already carries one. Returns the append
 * result and NEVER throws -- ledgering is diagnostics plumbing and must never fail a boot.
 */
function appendInhibitorInterruptedRow(row, { filePath, env = process.env, now = Date.now, log = console } = {}) {
  const record = inhibitorInterruptedRecord(row, { now });
  try {
    return ledgerAppendInhibitorInterruptedRow(record, { filePath, env, logger: log });
  } catch {
    /* expected: ledgering is diagnostics plumbing and must never fail a boot */
    return false;
  }
}

// ── the owner notice ──────────────────────────────────────────────────────────────────────────────

/**
 * One owner notice: a `[restart-inhibitor] ...` console line (always) plus the process's EXISTING
 * owner-facing phone channel, reached through the INJECTED `dispatch` transport -- the same shape
 * lib/restart-health-window.js#defaultAlert uses for the boot-time health alert. Never throws; a caller
 * that injects nothing (a CLI, a bare unit test) just keeps the console line.
 *
 * The push rides the `restart_interrupted` category: high severity, which quiet hours
 * never suppress, and whose title/body the dispatcher owns -- the body counts the holds and NOTHING
 * private. The reasons go in `privatePreview` alone, so the count is the only thing a preview-less
 * device ever renders.
 */
function defaultInhibitorNotice(payload = {}, { dispatch } = {}) {
  const count = Number(payload.count) || 0;
  const reasons = Array.isArray(payload.reasons) ? payload.reasons.filter(Boolean) : [];
  const line = `[restart-inhibitor] ${count} declared hold(s) interrupted by a restart/reboot`
    + `${reasons.length ? `: ${reasons.join('; ')}` : ''}`;
  try { console.error(line); } catch {
    /* expected: logging must never throw on the alert path */
  }
  if (typeof dispatch !== 'function') return;
  try {
    Promise.resolve(dispatch({
      category: 'restart_interrupted',
      source: 'restart-inhibitor',
      severity: 'high',
      count,
      stateKey: `inhibitor-interrupted:${(Array.isArray(payload.ids) ? payload.ids : []).join(',') || count}`,
      // No `title`/`body` from the caller: `restart_interrupted`'s own `titleFor`/`genericBodyFor` own
      // the wording (the dispatcher's stated convention for a category-owned string). The reasons ride
      // `privatePreview` alone -- the generic form is a count and nothing else.
      privatePreview: payload.body || line,
    })).catch(() => {
      /* expected: a push failure must never reach the boot/alert caller */
    });
  } catch {
    /* expected: an injected transport that throws must never reach the caller */
  }
}

// ── the boot entry point ──────────────────────────────────────────────────────────────────────────

/**
 * Called ONCE at boot (server/parts/60-run-boot.js). Compares the last snapshot with the
 * current registry, ledgers one `inhibitor_interrupted` row per interrupted id, raises ONE owner
 * notice when any id was interrupted, and rewrites the snapshot. NEVER throws and never deletes an
 * inhibitor file.
 *
 * @param {{dir?: string, ledgerPath?: string, now?: Function, bootTimeMs?: number, bootId?: string|null,
 *          log?: object, dispatch?: Function, notice?: Function, appendRow?: Function,
 *          readSnapshotImpl?: Function, list?: Function, recordLiveSnapshotImpl?: Function}} [input]
 * @returns {Promise<{announced: number, rows: Array<object>, snapshotRead: 'ok'|'missing'|'failed', rewritten: boolean}>}
 */
async function announceInterruptedAtBoot({
  dir,
  ledgerPath,
  now = Date.now,
  bootTimeMs,
  bootId,
  log = console,
  dispatch,
  notice = defaultInhibitorNotice,
  appendRow = appendInhibitorInterruptedRow,
  readSnapshotImpl = readSnapshot,
  list = restartInhibitors.listSync,
  recordLiveSnapshotImpl = recordLiveSnapshot,
} = {}) {
  const registryDir = dir || restartInhibitors.registryDir();
  const result = { announced: 0, rows: [], snapshotRead: 'ok', rewritten: false };

  // Open the boot-compare window SYNCHRONOUSLY, before the first `await`, so a writer
  // that fires while the read below is in flight waits for it instead of overwriting the previous
  // snapshot with the current state (see the window's own comment above). The `finally` settles it
  // whatever the read did -- a throwing reader must never leave a writer waiting forever.
  let releaseWindow = () => {};
  const window = new Promise((resolve) => { releaseWindow = resolve; });
  _bootCompareWindow = window;

  // ── (a) read the previous snapshot ──────────────────────────────────────────────────────────────
  let previous = null;
  let read = { ok: true, snapshot: null };
  try {
    read = await readSnapshotImpl({ dir: registryDir });
  } catch (error) {
    read = { ok: false, error: `read threw: ${(error && error.message) || error}` };
  } finally {
    releaseWindow();
    if (_bootCompareWindow === window) _bootCompareWindow = null;
  }
  if (!read.ok) {
    result.snapshotRead = 'failed';
    try {
      log.warn(`[restart-inhibitor] ${SNAPSHOT_FILE} unreadable (${read.error}) -- no interruption announced`);
    } catch { /* expected: boot logging must never throw */ }
  } else if (read.snapshot) {
    previous = read.snapshot;
  } else {
    result.snapshotRead = 'missing';
  }

  // ── (b) compare + ledger + notice ───────────────────────────────────────────────────────────────
  if (previous) {
    try {
      const resolvedBootTime = bootTimeMs == null ? hostBootTimeMs({ now }) : bootTimeMs;
      const entries = list({ dir: registryDir, now: now() });
      const rows = interruptedRows(previous.live, entries, { bootTimeMs: resolvedBootTime });
      result.rows = rows;
      result.announced = rows.length;
      for (const row of rows) {
        try {
          appendRow(row, { filePath: ledgerPath, now, log });
        } catch {
          /* expected: one failed ledger append must not stop the remaining rows or the boot */
        }
      }
      if (rows.length > 0) {
        try {
          notice(buildNotice(rows), { dispatch });
        } catch {
          /* expected: a notice that throws must never fail the boot */
        }
      }
    } catch (error) {
      try {
        log.warn(`[restart-inhibitor] interruption compare failed: ${(error && error.message) || error}`);
      } catch { /* expected: boot logging must never throw */ }
    }
  }

  // ── (c) Rewrite from the CURRENT state so a second boot announces nothing new ────────────
  // The boot-compare window was settled in step (a), so this rewrite cannot wait on its own barrier:
  // the default `recordLiveSnapshot` finds `_bootCompareWindow === null` and writes straight through.
  try {
    await recordLiveSnapshotImpl({ dir: registryDir, now, bootId });
    result.rewritten = true;
  } catch (error) {
    try {
      log.warn(`[restart-inhibitor] could not rewrite ${SNAPSHOT_FILE}: ${(error && error.message) || error}`);
    } catch { /* expected: boot logging must never throw */ }
  }

  return result;
}

module.exports = {
  SNAPSHOT_FILE,
  SNAPSHOT_VERSION,
  STAGE_INHIBITOR_INTERRUPTED,
  CAUSE_REBOOT,
  CAUSE_HOLDER_EXIT,
  CAUSES,
  DEFAULT_REASON_CAP,
  SNAPSHOT_TICK_MS,
  snapshotPath,
  liveRow,
  liveRows,
  buildSnapshot,
  hostBootTimeMs,
  classifyCause,
  interruptedRows,
  buildNotice,
  writeSnapshot,
  recordLiveSnapshot,
  bootComparePending,
  awaitBootCompareWindow,
  readSnapshot,
  inhibitorInterruptedRecord,
  appendInhibitorInterruptedRow,
  defaultInhibitorNotice,
  announceInterruptedAtBoot,
};
