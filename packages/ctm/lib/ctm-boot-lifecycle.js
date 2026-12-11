'use strict';

// CTM's own restart breadcrumb. A single, best-effort line
// appended once at boot.
//
// The first version derived the path purely from
// env.HOME, with no dev/test isolation — every /ctm-dev session and every
// e2e test that spawns server.js (with its own scratch CTM_DATA_DIR/
// MEMDA_DATA_DIR, but the SAME real HOME) leaked a write into the
// PRIMARY's real ~/.memda/logs/ctm-lifecycle.jsonl.
//
// A later fix: the first `isPrimaryInstance()` treated "is
// CTM_DATA_DIR set AT ALL" as the dev/test signal. That is WRONG: the real
// primary sets CTM_DATA_DIR explicitly, so "is it set at all" is not the signal —
// the first attempt misclassified the real
// primary as dev/test, silently moving its own journal into
// ~/.memda/data/logs/ instead of ~/.memda/logs/, where the daemon-side reader
// (packages/agent/lib/lifecycle-journal.js) and every human "check the logs" habit
// still look.
//
// The correct signal is WHICH directory CTM_DATA_DIR (or its default)
// resolves to, not whether it's set: canonical-path equality against
// ~/.memda/data (path.resolve(env.HOME || os.homedir(), '.memda', 'data') —
// the exact default lib/server-config.js's CONFIG_DIR falls back to when
// CTM_DATA_DIR is unset). CTM_DATA_DIR pointing at the canonical path (the
// real plist's value, or an unset CTM_DATA_DIR on a bare `node server.js`)
// IS primary; any scratch/worktree/dev dir is NOT. NODE_TEST_CONTEXT
// (auto-stamped by `node --test`, see lib/main-db-census.js) and
// DEV_CTM_PORT (tools/dev.sh's historical dev-instance marker — the brain
// module in the memda repo has its own DEV_CTM_PORT-gated primary-DB
// guard) are additional,
// independent fences. Note: reading tools/dev.sh line-by-line shows it does
// NOT actually export DEV_CTM_PORT into the spawned node process's env
// (only CTM_DEV_INSTANCE=1, CTM_MANAGED_BY_LAUNCHD=0, and a scratch
// CTM_DATA_DIR are) — so the DEV_CTM_PORT fence is defense-in-depth for a
// manual override, not what actually protects a real `tools/dev.sh` run; the
// canonical-path-equality check above is what does that, and is the part
// verified against dev.sh's real, scratch CTM_DATA_DIR export.
//
// Also instance-scoped the filename (ctm-lifecycle-<tag>.jsonl) so dev and
// primary can never interleave even when they DO both legitimately land
// under the same directory (e.g. two dev instances sharing a parent scratch
// tree) — mirrors Memda's memda-lifecycle-<tag>.jsonl.
//
// `reason` is "if derivable": neither restart-ctm.sh nor the launchd plist
// currently stamp an env/argv marker distinguishing WHY a restart happened
// (kickstart vs. graceful API restart vs. a first-ever boot all look the
// same to the next process). CTM_RESTART_REASON is a forward-compatible
// hook for a future caller to set; today it's always unset, so 'unknown' is
// truthful rather than papering over a gap.

const os = require('os');
const path = require('path');
const { appendLifecycleLine } = require('./lifecycle-journal');
const { plistPathForLabel, launchdProcessTypeStatus } = require('./launchd-recovery');
// The instance name is the one lib/mainloop-stall-row.js already derives for the stall
// rows ('dev' when DEV_CTM_PORT is set, 'test' under the test runner, else 'primary') — read, never
// re-derived, so a boot-gap row can never disagree with a stall row about which instance wrote it.
const { stallInstance } = require('./mainloop-stall-row');

// The canonical, unconfigured primary data dir — same default
// lib/server-config.js's CONFIG_DIR falls back to when CTM_DATA_DIR is unset.
function resolvePrimaryDataDir(env = process.env) {
  return path.resolve(env.HOME || os.homedir(), '.memda', 'data');
}

// Whatever this instance's OWN data dir actually resolves to: the caller's
// already-resolved configDir if given (server.js passes its own CONFIG_DIR),
// else derived the same way lib/server-config.js derives CONFIG_DIR.
function resolveEffectiveDataDir({ env = process.env, configDir = null } = {}) {
  const raw = configDir || env.CTM_DATA_DIR || path.join(env.HOME || os.homedir(), '.memda', 'data');
  return path.resolve(raw);
}

// True only for the real production primary. See the module-level comment
// above for the full reasoning and the verification against the real plist.
// Exported so memda-supervisor.js's own isRealHomeSafe() can share this
// exact predicate instead of re-deriving it (same package, no cross-repo
// require boundary — see lib/memda-supervisor.js).
function isPrimaryInstance({ env = process.env, configDir = null } = {}) {
  if (env.NODE_TEST_CONTEXT || env.DEV_CTM_PORT) return false;
  return resolveEffectiveDataDir({ env, configDir }) === resolvePrimaryDataDir(env);
}

// `configDir`/`instanceTag`/`port` should be whatever the caller already
// resolved for itself (server.js passes CONFIG_DIR/INSTANCE_TAG/PORT), so a
// dev/test instance's journal lands next to its own data, never under HOME.
function ctmLifecycleJournalPath({ env = process.env, configDir = null, instanceTag = null, port = null } = {}) {
  const tag = instanceTag || env.CTM_INSTANCE_TAG || (port ? String(port) : null) || 'primary';
  const fileName = `ctm-lifecycle-${tag}.jsonl`;
  if (isPrimaryInstance({ env, configDir })) {
    return path.join(env.HOME || os.homedir(), '.memda', 'logs', fileName);
  }
  return path.join(resolveEffectiveDataDir({ env, configDir }), 'logs', fileName);
}

// ---------------------------------------------------------------------------
// One `server-boot-gap` row per boot.
//
// The boot records the silent stretch it leaves: the server writes nothing
// between the newest lifecycle row before this boot and this boot itself.
// Boot times come from ~/.memda/logs/ctm-lifecycle-<tag>.jsonl, the gap from
// session_diagnostics. This is that number, written down by the boot itself:
// the newest session_diagnostics row older than this boot, this boot, and the
// difference between them.
// ---------------------------------------------------------------------------

// The row's own diagnostic scope: the same pseudo-session the host-scoped
// rows use (server-memory, host-threadpool, mainloop-stall).
const HOST_SCOPE_ID = '__host__';
const SERVER_BOOT_GAP_EVENT = 'server-boot-gap';
const SERVER_BOOT_GAP_SCHEMA = 1;

// The cut: strictly before THIS PROCESS started — not before "now".
//
// The first version cut at `now`, and that made the row useless.
// appendCtmBootLine() runs from _runBootSequence (server/parts/60-run-boot.js:108), which fires on
// the server's 'listening' event — i.e. AFTER initDb() (server/init/04.js) and after this boot has
// already written session_diagnostics rows of its own (startup-task repairs, owner diagnostics, the
// runtime-event sink). With `now` as the cut, the newest row the query finds is one of THIS boot's
// own rows, a second old: gapMs reads ~0, and that quantity — the silence between the previous
// process and this one, the 12 s median measured by hand — is reported as "how long this boot
// has been up".
//
// `process.uptime()` gives the process start on the same clock (no new dependency, no extra boot
// work), floored to the second because created_at's resolution is one second (datetime('now')) and
// the comparison is strict: a row written in the same second this process started may be ours, so
// it is not a previous row. Every row the cut excludes is one this process could have written; a
// row older than it is unambiguously the previous process's last word.
const defaultProcessStartedAt = () => Math.round(Date.now() - process.uptime() * 1000);

// The read: "the newest session_diagnostics row older than this boot" — read as older than
// this process's start, per the cut above.
//
// `rowid > 0` is load-bearing, not decoration. session_diagnostics' ONLY index is
// idx_session_diagnostics_session_created(session_id, created_at DESC, id DESC)
// (db/parts/07-apply-sync.js), whose leading column is session_id — so the literal
// `WHERE created_at < ? ORDER BY created_at DESC LIMIT 1` cannot use it: EXPLAIN QUERY PLAN says
// "SCAN session_diagnostics USING COVERING INDEX idx_session_diagnostics_session_created
// | USE TEMP B-TREE FOR ORDER BY", i.e. a full index scan PLUS a sort, on the boot path — the one
// window this whole program exists to shrink. Ordering by ids instead (the INTEGER PRIMARY KEY:
// every write appends, one writer per file, AUTOINCREMENT ids are monotone) turns it into
// "SEARCH session_diagnostics USING INTEGER PRIMARY KEY (rowid>?)": a reverse rowid walk that stops
// at the first row, so O(log n) with no temp b-tree. Rowid — not created_at — is also the truthful
// ordering for "the last row written before this process started": the batch writer may flush a row
// with a backdated `createdAt` (lib/storage/session-diagnostic-store.js flushSessionDiagnostics),
// while the rowid is when the row actually landed. created_at stays in the WHERE clause as its
// "older than" predicate, against the process-start cut.
const PREVIOUS_LAST_ROW_SQL = `
  SELECT created_at FROM session_diagnostics
   WHERE rowid > 0 AND created_at < ?
   ORDER BY rowid DESC
   LIMIT 1
`;

// datetime('now') stores 'YYYY-MM-DD HH:MM:SS' in UTC; both directions are explicit so a local-time
// parse can never shift the gap by the host's UTC offset.
function _sqliteUtcText(ms) {
  return new Date(Number(ms)).toISOString().slice(0, 19).replace('T', ' ');
}

function _sqliteUtcMs(text) {
  const ms = Date.parse(`${String(text == null ? '' : text).trim().replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : null;
}

// created_at is written by SQLite's datetime('now') — whole seconds — so the cut is floored to the
// second and compared strictly (`<`). See the cut comment above: a row written in the same second
// this process started may be this process's own row.
function _floorToSecond(ms) {
  return Math.floor(Number(ms) / 1000) * 1000;
}

// The row, pure: { schema, instance, pid, processStartedAt, bootAt, previousLastRowAt, gapMs }.
// `processStartedAt` is the added field: the row has to carry the cut it measured
// against, or a reader cannot tell a genuine 12 s silence from a boot that wrote its own rows and
// measured ~0. schema stays 1 — a field added to the same shape, no meaning changed.
function buildServerBootGapRow({ instance, pid, processStartedAt, bootAt, previousLastRowAt } = {}) {
  const boot = Number(bootAt) || 0;
  const previous = Number(previousLastRowAt) || 0;
  return {
    schema: SERVER_BOOT_GAP_SCHEMA,
    instance: instance === 'dev' || instance === 'test' ? instance : 'primary',
    pid: Number(pid) || 0,
    processStartedAt: Number(processStartedAt) || 0,
    bootAt: boot,
    previousLastRowAt: previous,
    // The quantity — the same one measured by hand. The query above can only return a row
    // before the process-start cut, so this is a guard against a skewed/backdated stamp or an
    // injected cut after the boot instant, not the norm.
    gapMs: Math.max(0, boot - previous),
  };
}

// One boot-gap evaluation per database module per process — and production has exactly one module
// instance (the db singleton the whole server writes through), so this IS "one boot-gap row per
// boot". Keying it on the module rather than on a bare module-level boolean keeps the unit tests
// (each of which builds its own fixture handle) independent of each other and of file order.
const _bootGapEvaluatedFor = new WeakSet();

// Best-effort and never throwing: a diagnostic must never be able to affect a
// boot — the same disposition appendLifecycleLine() takes for the breadcrumb below. Returns the row
// it wrote, or null when there was nothing to write (no earlier row at all: a first-ever boot on an
// empty database) or the write could not happen.
//
// The handle is the server's own: S.dbModule IS require('../../db-owner-client')
// (server/init/01.js:274), the Proxy every other production session_diagnostics write goes through
// (wsOutbound.recordSessionDiagnostic, server/parts/05-db-owner.js's startup-task diagnostics,
// lib/mainloop-observability.js's `__host__` stall rows). addSessionDiagnostic is a
// DB_OWNER_MUTATION_ACTIONS key (db/init/02.js:330), so through that Proxy the write is DISPATCHED
// to the db-owner worker and returns a pending promise; db-owner-client attaches its own .catch
// (reportDetachedError) to it, and this function deliberately neither awaits it nor swallows it —
// blocking a boot on the owner worker is exactly what must not happen here. Before the owner is
// armed, the same Proxy falls back to the direct in-process write (`if (!isMainThread || !request)`
// in db-owner-client.invokeOwnerMutation), so the row lands either way. The read stays a plain
// indexed SELECT through the same module (getDomainDb is not an owner mutation — it is a handle).
//
// `dbModule` / `processStartedAt` / `bootAt` are injectable so the unit tests drive the whole thing
// with an in-memory fixture table and fixed instants. With no dbModule there is no row (null).
function writeServerBootGapRow({
  dbModule = null,
  env = process.env,
  pid = process.pid,
  bootAt = Date.now(),
  processStartedAt = defaultProcessStartedAt(),
} = {}) {
  try {
    // No fallback require of ../db-owner-client: this module is imported by a large share of the
    // test tree, and a static edge to the db split loader would put ~500 more source files over
    // the test-reach ceiling (lint/test-reach-baseline.json). The server passes S.dbModule.
    const mod = dbModule;
    if (!mod || typeof mod.getDomainDb !== 'function' || typeof mod.addSessionDiagnostic !== 'function') return null;
    if (_bootGapEvaluatedFor.has(mod)) return null;
    _bootGapEvaluatedFor.add(mod);
    const startedAt = Number.isFinite(Number(processStartedAt)) ? Number(processStartedAt) : defaultProcessStartedAt();
    // session_diagnostics is telemetry-domain (lib/db-domain-tables.js) — the same handle
    // lib/storage/session-diagnostic-store.js writes through, read through the same call.
    const row = mod.getDomainDb('telemetry').prepare(PREVIOUS_LAST_ROW_SQL).get(_sqliteUtcText(_floorToSecond(startedAt)));
    if (!row) return null;
    const previousLastRowAt = _sqliteUtcMs(row.created_at);
    if (previousLastRowAt == null) return null;
    const built = buildServerBootGapRow({ instance: stallInstance(env), pid, processStartedAt: startedAt, bootAt, previousLastRowAt });
    mod.addSessionDiagnostic(HOST_SCOPE_ID, SERVER_BOOT_GAP_EVENT, built);
    return built;
  } catch (error) {
    /* expected: a boot diagnostic must never block or fail a boot — same disposition as the breadcrumb */
    return null;
  }
}

function appendCtmBootLine({ pid = process.pid, env = process.env, configDir = null, instanceTag = null, port = null, enteredAtServer = false, dbModule = null } = {}) {
  _reportLaunchdProcessTypeOnBoot(env);
  _reportBootEntryOnBoot(env, { enteredAtServer });
  // The boot-gap row rides this same one-per-boot call (its own statement, before the
  // breadcrumb, and it swallows its own failures — see writeServerBootGapRow).
  writeServerBootGapRow({ dbModule, env, pid });
  return appendLifecycleLine(ctmLifecycleJournalPath({ env, configDir, instanceTag, port }), {
    ts: new Date().toISOString(),
    event: 'ctm-boot',
    pid,
    reason: env.CTM_RESTART_REASON || 'unknown',
  });
}

// Report-only boot check. Existing installs' plists predate the `ProcessType`/
// `Interactive` key (install-service.sh / create-memda.js now write it — keeps the whole CTM
// process tree out of launchd's utility scheduling band, pri 20). Warn once per boot so a
// stale install learns it needs re-installing; never blocks boot, never invokes launchctl,
// never mutates the plist. Only the real launchd-managed primary is checked — a /ctm-dev
// instance (CTM_MANAGED_BY_LAUNCHD unset/'0') or non-darwin host has no plist to check.
// Fire-and-forget: launchdProcessTypeStatus is async (no new sync fs on the main thread),
// and this is called from the synchronous appendCtmBootLine(), which must not await it — the
// warning lands a tick or two after boot rather than blocking it.
function _reportLaunchdProcessTypeOnBoot(env = process.env) {
  if (env.CTM_MANAGED_BY_LAUNCHD !== '1' || process.platform !== 'darwin') return;
  try {
    const rawLabel = String(env.CTM_LAUNCHD_LABEL || 'com.memda.server');
    const label = /^[A-Za-z0-9._-]+$/.test(rawLabel) ? rawLabel : 'com.memda.server';
    launchdProcessTypeStatus({ plistPath: plistPathForLabel(label, env) }).then((status) => {
      if (!status.interactive) {
        if (!status.present) {
          console.warn('[launchd] plist has no ProcessType — CTM runs in the utility band (pri 20); re-run tools/install-service.sh or npx create-memda to install the Interactive band');
        } else {
          console.warn(`[launchd] plist ProcessType is '${status.value}' — CTM runs below the Interactive band; re-run tools/install-service.sh or npx create-memda`);
        }
      }
    }).catch(() => { /* expected: a boot-time advisory must never block boot; the plist may be unreadable on a hardened install */ });
  } catch { /* expected: a boot-time advisory must never block boot; the plist may be unreadable on a hardened install */ }
}

// Report-only boot check for the OTHER install drift — a launchd-managed
// CTM whose plist still points at server.js directly, so bin/ctm-service-entry.js's conversation-storage
// boot gate never ran. Rather than diff the plist (a second source of truth, and one that can't tell a
// wrapper that execs the entry from a real bypass), the caller reports the RUNTIME fact
// `require.main === module`. Warns once per boot so the drift can't stay silent for a month; never blocks
// boot, never invokes launchctl, never reads or writes the plist. Only the real launchd-managed primary
// is checked — a /ctm-dev instance (CTM_MANAGED_BY_LAUNCHD unset/'0') or non-darwin host has no plist.
function _reportBootEntryOnBoot(env = process.env, { enteredAtServer = false, platform = process.platform, warn = console.warn } = {}) {
  if (!enteredAtServer || env.CTM_MANAGED_BY_LAUNCHD !== '1' || platform !== 'darwin') return;
  try {
    warn('[launchd] CTM was started at server.js, so the conversation-storage boot gate did not run; re-run tools/install-service.sh or npx create-memda to enter through bin/ctm-service-entry.js');
  } catch { /* expected: a boot-time advisory must never block boot */ }
}

module.exports = {
  resolvePrimaryDataDir,
  resolveEffectiveDataDir,
  isPrimaryInstance,
  ctmLifecycleJournalPath,
  appendCtmBootLine,
  _reportBootEntryOnBoot,
  HOST_SCOPE_ID,
  SERVER_BOOT_GAP_EVENT,
  SERVER_BOOT_GAP_SCHEMA,
  PREVIOUS_LAST_ROW_SQL,
  buildServerBootGapRow,
  writeServerBootGapRow,
};
