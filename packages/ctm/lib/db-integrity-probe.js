'use strict';

/*
 * What it is:
 * a boot-time `PRAGMA quick_check` of the SPLIT domain files (core.db, telemetry.db)
 * that REPORTS and never heals.
 *
 * Why it exists: telemetry.db was torn at two restarts and
 * nobody noticed for a while, because no integrity check ever ran on the live split
 * files — db.js's `_recoverCorruptDbIfNeeded` only ever looked at the BASE
 * task-manager.db, and lib/domain-split-boot.js opens core.db/telemetry.db and sets
 * pragmas without ever checking them.
 *
 * The probe now runs OFF the db-owner entirely, in its OWN
 * short-lived `node:worker_threads` Worker (see runQuickCheckInWorker / createQuickCheckOffOwnerRunner
 * below). It used to be a `blocking:true, worker:'maintenance'` db-owner op, which kept it off the
 * INTERACTIVE owner but still parked it on the maintenance lane for 77-566 s per domain — and
 * `runBootRepairs` now shares that lane, so its 30 s caller-side slice timeout would fire behind a
 * long quick_check and spin the retry loop. quick_check is read-only on a fresh readonly connection
 * (db/parts/02-quick-check.js `_quickCheckFile`), so a thread of its own costs nothing and contends
 * with nobody:
 *   - it runs AFTER the HTTP listener is up, so it is never in the serving path;
 *   - it holds NO db-owner queue and NO db-owner lock — the base interactive client and the
 *     maintenance client both see zero requests from it (asserted by
 *     tests/db-owner-op-registry.test.js's cases);
 *   - the thread is TERMINATED when its size-derived budget (probeBudgetMs) expires, so a wedged
 *     native quick_check cannot outlive the probe;
 *   - a FAILED verdict changes NOTHING ELSE. No archive, no restore, no unlink, no
 *     backup, no exit, no retry. It logs one line and appends one runtime event. The
 *     The second failure mode was a boot-time migration purge wiping the approval
 *     tables after the corruption; "detect and heal" is exactly what this must not do.
 *
 * Log schema (asserted verbatim by tests-integration/db-hardening.test.js):
 *   [db-integrity] file=telemetry.db start bytes=N budgetMs=N
 *   [db-integrity] file=telemetry.db result=ok durationMs=N
 *   [db-integrity] file=telemetry.db result=FAILED lines=N first="<first quick_check line>"
 *   [db-integrity] file=core.db result=skipped reason=not_split
 *   [db-integrity] file=core.db result=skipped reason=not_flipped
 *   [db-integrity] probe failed: <message>
 *
 * FLIP-AWARENESS: during the split's enroll -> copy -> verify -> flip window the sibling file
 * EXISTS but is NOT authoritative (the base task-manager.db still is). A verdict on a
 * half-written copy is a false alarm an operator would chase as corruption, so a domain that
 * has not flipped is reported `skipped reason=not_flipped` and never probed. (The base/firehose
 * file itself is still not probed by this pass -- see db.js's _recoverCorruptDbIfNeeded.)
 */

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { workerOptions } = require('@memda/shared/worker-heap-options');
const { resolveDomainDbPath } = require('./domain-db-paths');
const { dispatchOwnerMutation } = require('./owner-mutation-disposition');
const { startSidecarWatch, sidecarWatchEnabled } = require('./db-sidecar-watch');
// This is the
// process/thread-local long-reader registry a busy WAL checkpoint reads to name its pinning reader.
const activeLongReaders = require('./long-reader-registry');

// telemetry FIRST: it is the file that tore at the restarts, and it is the
// smaller of the two — the faster verdict on the file whose
// damage is the incident this probe exists for.
const PROBE_DOMAINS = Object.freeze(['telemetry', 'core']);
// The probe's time budget is derived from the file size instead of being a fixed 60 s: a timeout
// CANCELS nothing — a rejected native quick_check keeps running to completion — so the old 60 s
// only ever turned a real verdict into a `probe failed` line on a big file (core.db's 70 GB
// quick_check takes minutes on a large primary). See probeBudgetMs below.
const PROBE_MIN_BUDGET_MS = 60_000;
const PROBE_MAX_BUDGET_MS = 4 * 60 * 60_000;
const PROBE_MIN_BYTES_PER_MS = 10_000; // 10 MB/s, about half the worst observed rate (4.26 GB in 231 s)
function probeBudgetMs(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return PROBE_MIN_BUDGET_MS;
  return Math.min(PROBE_MAX_BUDGET_MS, Math.max(PROBE_MIN_BUDGET_MS, Math.ceil(n / PROBE_MIN_BYTES_PER_MS)));
}

// ── The off-owner quick_check runner ──────────────────────────────────────────────────────
// The worker's own source. It is `eval`ed into a dedicated worker_thread, so it must stay a plain
// CommonJS string: no template interpolation (String.raw keeps the inner `'\n'` escapes intact) and
// no backticks. The driver is required by the ABSOLUTE path carried in workerData, so resolution
// never depends on the eval'd module's own resolution paths.
//
// The body is db/parts/02-quick-check.js `_quickCheckFile`'s observable contract, re-stated for a
// throwaway isolate: `busy_timeout`, `PRAGMA quick_check`, close in a finally — and, for a
// zero-length file, SQLite's own empty-database answer (`ok`), which is what `_hasSqliteHeader`
// returned for that case. It NEVER repairs, archives, restores, unlinks, exits or retries.
const QUICK_CHECK_WORKER_SOURCE = String.raw`
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
function done(message) { parentPort.postMessage(message); }
let handle = null;
try {
  // No existence/size pre-check here: the caller answers "absent" before spawning, and opening
  // readonly on a zero-length file is SQLite's own "empty database" case (quick_check = ok), which
  // is exactly the branch db/parts/02-quick-check.js _hasSqliteHeader took. A sync fs call would
  // also add a main-thread-lint finding, since that lint scans this literal's text as source.
  const Database = require(workerData.driverPath);
  handle = new Database(workerData.filePath, { readonly: true, fileMustExist: true });
  handle.pragma('busy_timeout = 5000');
  // Mirrors _quickCheckConnection: a throwing pragma (malformed image) is a FAILED check, not a
  // crash, and _quickCheckFile labels that failure 'sqlite_structural_corruption'.
  let check;
  try {
    const rows = handle.pragma('quick_check');
    const messages = (Array.isArray(rows) ? rows : [rows])
      .map((row) => String(Object.values(row || {})[0] || ''))
      .filter(Boolean);
    check = (messages.length === 1 && messages[0] === 'ok')
      ? { ok: true }
      : { ok: false, error: messages.join('\n') || 'quick_check failed' };
  } catch (err) {
    check = { ok: false, error: String((err && err.message) || err) };
  }
  done(check.ok ? check : { ...check, classification: 'sqlite_structural_corruption' });
} catch (err) {
  done({ ok: false, error: String((err && err.message) || err), classification: (err && err.classification) || 'quick_check_worker_error' });
} finally {
  try { if (handle) handle.close(); } catch (e) { /* expected: closing a throwaway readonly handle must never mask the verdict */ }
}
`;

// The heap role for workerOptions(). Not in the memory profile's workerHeapMb table (yet), so it
// gets the worker_threads defaults plus the `ctm.<role>` name — the same as any unlisted role.
const QUICK_CHECK_WORKER_HEAP_ROLE = 'dbIntegrityProbe';
// The probe's own guard against a misconfigured caller: a non-positive/NaN budget would arm a
// `setTimeout(..., 0)` that terminates the thread before it can answer.
const QUICK_CHECK_MIN_TIMEOUT_MS = 1000;

let _betterSqlite3Path;
function resolveBetterSqlite3Path() {
  if (typeof _betterSqlite3Path === 'string') return _betterSqlite3Path;
  try {
    _betterSqlite3Path = require.resolve('better-sqlite3');
  } catch (e) {
    // HANDLE: an unresolvable driver is a verdict, not a throw — the probe reports it and the boot
    // continues (see probeDomainFileIntegrity's catch). Cached as null so it is resolved once.
    _betterSqlite3Path = null;
  }
  return _betterSqlite3Path;
}

/*
 * Run ONE `PRAGMA quick_check` of `filePath` in its own short-lived worker_thread.
 *
 * Resolves (never rejects) with the same shape db/parts/03-write-lock.js `quickCheckDomainFile`
 * returned: `{ ok, error?, classification?, timedOut?, durationMs }`. The thread is TERMINATED on
 * every exit — the reply, a worker error, a non-zero exit, or the budget expiring — so no isolate
 * outlives its verdict.
 *
 * `WorkerClass` is injectable so a test can prove the timeout/terminate path deterministically
 * without a real quick_check.
 */
function runQuickCheckInWorker({ filePath, timeoutMs, WorkerClass = Worker } = {}) {
  const startedAt = process.hrtime.bigint();
  const budgetMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(QUICK_CHECK_MIN_TIMEOUT_MS, Number(timeoutMs))
    : QUICK_CHECK_MIN_TIMEOUT_MS;
  return new Promise((resolve) => {
    let worker = null;
    let timer = null;
    let settled = false;
    const withDuration = (result) => ({ ...result, durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6 });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { worker?.terminate(); } catch (e) { /* expected: a worker that already exited needs no termination */ }
      resolve(withDuration(result));
    };
    timer = setTimeout(() => {
      finish({
        ok: false,
        timedOut: true,
        classification: 'quick_check_timeout',
        error: `quick_check worker exceeded its ${budgetMs}ms budget and was terminated`,
      });
    }, budgetMs);
    const driverPath = resolveBetterSqlite3Path();
    if (!driverPath) {
      finish({ ok: false, error: 'better-sqlite3 is not resolvable in this process', classification: 'driver_unavailable' });
      return;
    }
    try {
      worker = new WorkerClass(QUICK_CHECK_WORKER_SOURCE, workerOptions(QUICK_CHECK_WORKER_HEAP_ROLE, {
        eval: true,
        workerData: { filePath, driverPath },
        // A snapshot of the env, exactly like lib/online-backup-worker-client.js: workerData is
        // structured-cloned, so the worker cannot share the main thread's process.env object.
        env: { ...process.env },
      }));
    } catch (e) {
      // REPORT: constructing the thread can throw (out of threads, bad options). That is a verdict
      // about the probe, never about the database, so it resolves like any other failed check.
      finish({ ok: false, error: String((e && e.message) || e), classification: 'quick_check_worker_spawn_failed' });
      return;
    }
    worker.on('message', (message) => {
      if (message && typeof message === 'object') finish(message);
      else finish({ ok: false, error: 'quick_check worker sent an empty reply', classification: 'quick_check_worker_protocol' });
    });
    worker.on('error', (error) => {
      finish({ ok: false, error: String((error && error.message) || error), classification: 'quick_check_worker_error' });
    });
    worker.on('exit', (code) => {
      // A clean exit after a reply already settled the promise. A non-zero exit that beat the reply
      // is the isolate dying mid-check (OOM-killed, native abort) — report it rather than hanging.
      if (code !== 0) finish({ ok: false, error: `quick_check worker exited with code ${code}`, classification: 'quick_check_worker_exit' });
    });
  });
}

/*
 * The production `runMaintenanceOp` seam for the boot probe (server/parts/60-run-boot.js).
 *
 * It keeps the (op, payload, options) signature the probe and its tests already call, so NOTHING
 * downstream of this function knows the check left the db-owner — but the implementation holds no
 * db-owner client at all: the file is opened read-only inside a throwaway worker_thread.
 *
 * A factory because the runner needs the base db path and the flip predicate, which the probe passes
 * to probeDomainFileIntegrity() as data rather than on every dispatch.
 */
function createQuickCheckOffOwnerRunner({ baseDbPath = '', isDomainFlipped = null, WorkerClass = Worker } = {}) {
  return async function runQuickCheckOffOwner(op, payload = {}, options = {}) {
    if (op !== 'quickCheckDomainFile') {
      const error = new Error(`off-owner quick-check runner received unsupported op '${op}'`);
      error.code = 'CTM_QUICK_CHECK_UNSUPPORTED_OP';
      throw error;
    }
    const domain = String(payload.domain || '');
    const filePath = domainFilePath(domain, baseDbPath);
    // Same verdicts db/parts/03-write-lock.js `quickCheckDomainFile` produced: an absent sibling is
    // `not_split`, and a domain that has not flipped is `skipped` (a verdict on a half-written copy
    // is a false alarm an operator would chase as corruption — see this file's header).
    const exists = await fs.promises.stat(filePath).then(() => true, (err) => {
      if (err && err.code === 'ENOENT') return false;
      // REPORT: any non-ENOENT stat failure is re-surfaced as a failed check, not silently a skip.
      throw err;
    });
    if (!exists) return { domain, path: filePath, ok: true, skipped: 'not_split', lines: [], durationMs: 0 };
    if (typeof isDomainFlipped === 'function' && !isDomainFlipped(domain)) {
      return { domain, path: filePath, ok: true, skipped: 'not_flipped', lines: [], durationMs: 0 };
    }
    const check = await runQuickCheckInWorker({ filePath, timeoutMs: options.timeoutMs, WorkerClass });
    const lines = check.ok ? [] : String(check.error || 'quick_check failed').split('\n').filter(Boolean).slice(0, 20);
    return {
      domain,
      path: filePath,
      ok: !!check.ok,
      skipped: check.skipped,
      timedOut: check.timedOut,
      classification: check.classification,
      lines,
      durationMs: Math.round(Number(check.durationMs) || 0),
    };
  };
}

// Session-less, process-level boot event. lib/runtime-registry.js's
// recordRuntimeRegistryStatus() already uses this exact ctm_session_id for a runtime event
// that belongs to the process rather than to any session, and ctm_runtime_events.
// ctm_session_id is NOT NULL, so an empty id would be dropped by
// _appendRuntimeEventOnHandle() before the insert.
const SYSTEM_SESSION_ID = 'system';

function domainFilePath(domain, baseDbPath) {
  // splitEnabled:true forces the sibling-file answer even on an install that has the split
  // kill switch off — otherwise both domains would resolve to the base file and the probe
  // would report on task-manager.db twice under the wrong filenames.
  return resolveDomainDbPath(domain, baseDbPath, { splitEnabled: true, flipped: true });
}

function buildIntegrityEvent({ domain, ok, lines, durationMs, prevDbClose }) {
  const at = Date.now();
  return {
    eventId: `evt:db-integrity:${domain}:${process.pid}:${at}`,
    idempotencyKey: `db-integrity:${domain}:${process.pid}:${at}`,
    ctmSessionId: SYSTEM_SESSION_ID,
    adapter: 'unknown',
    type: 'db_integrity_check',
    payload: { domain, ok, lines, durationMs, prevDbClose },
    createdAtMs: at,
  };
}

// The probe's own report sink. `appendRuntimeEvent` (a plain function) is what tests inject;
// production passes the `db` module (db-owner-client's proxy), whose appendRuntimeEvent is
// routed through the armed owner-mutation bridge exactly like every other runtime-event
// writer in lib/runtime-*.js.
function dispatchProbeEvent({ appendRuntimeEvent, db }, event, label) {
  if (typeof appendRuntimeEvent === 'function') return appendRuntimeEvent(event);
  return dispatchOwnerMutation(db, 'appendRuntimeEvent', [event], label);
}

function appendIntegrityEvent(deps, fields) {
  return dispatchProbeEvent(deps, buildIntegrityEvent(fields), 'db-integrity-check');
}

/*
 * Publish this isolate's long-reader snapshot to the db-owner worker(s)
 * that run the hard-tier WAL repair, so a busy TRUNCATE checkpoint there can NAME the probe pinning
 * the WAL instead of logging a bare `busy=1`. A module maps to one isolate per worker_thread, so the
 * worker's checkpoint reads its OWN copy of lib/long-reader-registry: the `setLongReaders` op
 * replaces it (workers/db-owner-worker/parts/02-run-op.js).
 *
 * Fire-and-forget with a REPORT catch — publishing is instrumentation and must never affect the
 * probe (a rejected/slow publish changes nothing about the verdict). `dispatchOwnerOp` is the
 * generic db-owner op dispatcher (server/parts/60-run-boot.js wires
 * `dispatchOwnerOp: runCtm._runCtmDbWorkerOp`); the op's own declaration (non-blocking, no
 * worker:'maintenance') is what routes it to the interactive owner worker rather than the
 * maintenance thread. This is the ONLY thing the probe still dispatches through a db-owner client —
 * The quick_check itself moved off the owner, so the maintenance lane stays free for
 * runBootRepairs.
 */
function publishLongReaders(deps) {
  const dispatch = deps.dispatchOwnerOp;
  if (typeof dispatch !== 'function') return;
  // Report on `warn`, NOT `error`: the probe's own log sink is asserted verbatim by
  // tests-integration/db-hardening.test.js (exactly one [db-integrity] line per healthy domain, one
  // error line per FAILED verdict), so a secondary instrumentation channel must not write into it —
  // the same rule the sidecar watch follows (see startProbeSidecarWatch's log-is-not-forwarded note).
  const report = (err) => {
    try { deps.log?.warn?.(`[db-integrity] publish readers failed: ${err?.message || err}`); } catch { /* expected: publishing is best-effort logging */ }
  };
  try {
    const pending = dispatch('setLongReaders', { entries: activeLongReaders.snapshot() });
    if (pending && typeof pending.then === 'function') {
      // REPORT: the owner-client dispatch returns a promise; a rejected publish is logged, never thrown.
      pending.catch(report);
    }
  } catch (err) {
    // REPORT: the dispatch can also throw synchronously (worker disabled/degraded, as the quick_check path can).
    report(err);
  }
}

async function probeOneDomain(domain, deps) {
  const { runMaintenanceOp, baseDbPath, prevDbClose, isDomainFlipped, log } = deps;
  const filePath = domainFilePath(domain, baseDbPath);
  const name = path.basename(filePath);
  if (!fs.existsSync(filePath)) {
    log.log(`[db-integrity] file=${name} result=skipped reason=not_split`);
    return { domain, file: name, skipped: true, reason: 'not_split' };
  }
  // Absent an injected resolver (in-process tests that build an already-flipped fixture),
  // the file's existence is the only evidence available and the domain is probed as before.
  if (typeof isDomainFlipped === 'function' && !isDomainFlipped(domain)) {
    log.log(`[db-integrity] file=${name} result=skipped reason=not_flipped`);
    return { domain, file: name, skipped: true, reason: 'not_flipped' };
  }
  const bytes = (await fs.promises.stat(filePath)).size;
  const budgetMs = probeBudgetMs(bytes);
  log.log(`[db-integrity] file=${name} start bytes=${bytes} budgetMs=${budgetMs}`);
  // Announce this quick_check as a long reader for its whole run, so a WAL checkpoint that
  // returns busy>0 while it holds a read snapshot can log
  // `readers=[{"kind":"integrity-probe","file":<basename>,...}]` instead of a bare busy=1. `file` is
  // the BASENAME only (never a path). Unregistered in the finally on EVERY exit — ok, FAILED,
  // skipped, timeout, or a dispatch throw — so a finished probe never lingers in the registry.
  const readersToken = activeLongReaders.register({
    kind: 'integrity-probe', file: name, domain, startedAt: Date.now(), budgetMs,
  });
  // Publish the (now non-empty) snapshot to the checkpointing owner worker; re-published below in the
  // finally after unregister so the worker's copy is cleared too.
  publishLongReaders(deps);
  try {
    // The timeout lines naming `occupant=quickCheckDomainFile`
    // on `writer=base` were the MAINTENANCE lane, not the interactive one — `writer` is derived from
    // the dbPath, which both clients share (lib/db-owner-worker-client.js). That still parked a
    // 77-566 s read on a lane `runBootRepairs` now shares, so the probe left the db-owner entirely:
    // in production `runMaintenanceOp` IS `createQuickCheckOffOwnerRunner` (server/parts/60-run-boot.js),
    // which opens the domain file readonly inside a throwaway worker_thread and answers with the shape
    // db.js's quickCheckDomainFile used to. This call keeps its (op, payload, options) signature so the
    // probe's own tests can still inject a recording fake — `worker:'maintenance'` / `priority:'low'` /
    // `bestEffort:true` are now inert hints an owner-routed implementation would honour, preserved for
    // exactly that injection. quick_check is read-only (db/parts/02-quick-check.js `_quickCheckFile`
    // opens the file readonly) and the domain files are WAL, so its read snapshot blocks no writer.
    const result = await runMaintenanceOp('quickCheckDomainFile', { domain }, {
      worker: 'maintenance',
      timeoutMs: budgetMs,
      priority: 'low',
      bestEffort: true,
    });
    // db.js's quickCheckDomainFile is flip-aware too (a direct call that races a rollback-flip
    // reports `skipped` rather than a verdict on a file nothing reads).
    if (result?.skipped) {
      log.log(`[db-integrity] file=${name} result=skipped reason=${result.skipped}`);
      return { domain, file: name, skipped: true, reason: String(result.skipped) };
    }
    const ok = !!result?.ok;
    const lines = Array.isArray(result?.lines) ? result.lines : [];
    const durationMs = Math.round(Number(result?.durationMs) || 0);
    if (ok) log.log(`[db-integrity] file=${name} result=ok durationMs=${durationMs}`);
    else log.error(`[db-integrity] file=${name} result=FAILED lines=${lines.length} first="${lines[0] || ''}"`);
    await appendIntegrityEvent(deps, { domain, ok, lines, durationMs, prevDbClose });
    return { domain, file: name, ok, lines, durationMs, prevDbClose };
  } finally {
    activeLongReaders.unregister(readersToken);
    // Re-publish the now-empty (or next-domain) snapshot so the worker's copy does not keep
    // naming a probe that has finished. Fires on EVERY exit, including a timeout/dispatch throw.
    publishLongReaders(deps);
  }
}

/*
 * Fire-and-forget from server.js's post-listen boot block. Never rejects and never throws:
 * a diagnostics probe that could take down a boot would be strictly worse than the blind
 * spot it replaces.
 */
async function probeDomainFileIntegrity({
  runMaintenanceOp,
  // The generic db-owner op dispatcher used to publish long-reader snapshots. server.js wires
  // `runMaintenanceOp: runCtm._runCtmDbWorkerOp` — the SAME generic dispatcher — so defaulting to it
  // needs no production call-site change; the setLongReaders declaration (non-blocking) routes the
  // publish to the interactive owner worker, not the maintenance thread.
  dispatchOwnerOp = null,
  appendRuntimeEvent = null,
  db = null,
  baseDbPath = '',
  prevDbClose,
  isDomainFlipped = null,
  domains = PROBE_DOMAINS,
  log = console,
} = {}) {
  const deps = {
    runMaintenanceOp,
    dispatchOwnerOp: typeof dispatchOwnerOp === 'function' ? dispatchOwnerOp : runMaintenanceOp,
    appendRuntimeEvent,
    db,
    baseDbPath,
    isDomainFlipped,
    // This field writes `db_close` into the clean-shutdown marker; an absent marker (SIGKILL,
    // crash, first boot) reads back as 'unknown'. Carrying it on the verdict event is what lets
    // "the file is torn" be correlated with "the previous exit did not close the DB cleanly".
    prevDbClose: String(prevDbClose || 'unknown'),
    log,
  };
  const results = [];
  for (const domain of domains) {
    try {
      // Serial on purpose: two concurrent quick_checks would double the maintenance worker's
      // read load for no latency win, and the log lines would interleave.
      // eslint-disable-next-line no-await-in-loop
      results.push(await probeOneDomain(domain, deps));
    } catch (err) {
      // REPORT: the probe is diagnostics. A dispatch failure (worker disabled, degraded,
      // timeout) is logged and the next domain is still probed — it never repairs and never
      // propagates into the boot path.
      try { log.error(`[db-integrity] probe failed: ${err.message}`); } catch { /* expected: logging is best-effort */ }
      results.push({ domain, error: err.message });
    }
  }
  // Arm the sidecar identity watch AFTER the domain loop. Report-only and
  // result-neutral: `results` is exactly what the loop produced, and a watch that cannot arm is
  // logged, never thrown (a diagnostics instrument must not be able to fail a boot).
  if (sidecarWatchEnabled()) {
    try {
      await startProbeSidecarWatch({ domains, baseDbPath, deps });
    } catch (err) {
      // REPORT: see above — arming is best-effort, and the probe's verdicts stand on their own.
      try { log.error(`[db-sidecar] watch failed to start: ${err.message}`); } catch { /* expected: logging is best-effort (as above) */ }
    }
  } else {
    // The flag is an opt-OUT kill switch: turning it off also disarms a watch a previous call
    // armed, so "off" means no watcher, not "one fewer watcher".
    stopSidecarWatch();
  }
  return results;
}

/*
 * The sidecar identity watch
 * is armed from here rather than from server/parts/60-run-boot.js, whose `_runBootSequence` is a
 * frozen function (lint/file-size.config.json) and whose probe call already runs once per boot
 * after the listener is up. It watches the base file plus every probed domain whose sibling file
 * EXISTS: a domain without its own file is served by the base file, so watching `<domain>.db-wal`
 * there would only ever report a file nothing writes.
 *
 * Module-level handle: a second probe call REPLACES the first watch (stop-then-start) instead of
 * stacking intervals, and stopSidecarWatch() is the single disarm path (exported for tests, and
 * for the process's own shutdown/tests that must not be held open — though the interval is
 * unref'd, so it never holds a process open on its own).
 */
let _sidecarWatch = null;

function buildSidecarEvent(type, payload) {
  const at = Date.now();
  const domain = String((payload && payload.domain) || '');
  const suffix = String((payload && payload.file) || '');
  return {
    eventId: `evt:db-sidecar:${domain}:${suffix}:${process.pid}:${at}`,
    idempotencyKey: `db-sidecar:${domain}:${suffix}:${process.pid}:${at}`,
    ctmSessionId: SYSTEM_SESSION_ID,
    adapter: 'unknown',
    type: String(type || 'db-sidecar-replaced'),
    payload: { ...(payload && typeof payload === 'object' ? payload : {}) },
    createdAtMs: at,
  };
}

function probeLogError(log, line) {
  try { log.error(line); } catch { /* expected: logging is best-effort (see probeDomainFileIntegrity) */ }
}

/*
 * The runtime-event sink handed to the watch. Same path as appendIntegrityEvent — an injected
 * `appendRuntimeEvent` when the caller provided one, otherwise dispatchOwnerMutation through the
 * armed owner-mutation bridge — and the same process-level SYSTEM_SESSION_ID: a replaced sidecar
 * belongs to the process, not to any session.
 */
function makeSidecarEventSink(deps) {
  return (type, payload) => {
    try {
      const result = dispatchProbeEvent(deps, buildSidecarEvent(type, payload), 'db-sidecar-watch');
      if (result && typeof result.then === 'function') {
        // REPORT: the owner-client path is a promise. The observation that produced this event is
        // already in the watch's log line, so a rejected append is logged here and changes nothing.
        result.catch((err) => probeLogError(deps.log, `[db-sidecar] event failed error=${err?.message || String(err)}`));
      }
      return result;
    } catch (err) {
      // REPORT: the same sink can throw synchronously (worker disabled/degraded).
      probeLogError(deps.log, `[db-sidecar] event failed error=${err?.message || String(err)}`);
      return null;
    }
  };
}

// Which files to watch. Existence is answered by a stat through fs.promises — never a sync fs
// call (bin/main-thread-lint.js would need a new exemption-ledger entry for one) and never an
// open: an open+close of a live SQLite file is the lock drop this whole design is about.
async function sidecarWatchFiles(domains, baseDbPath, { log = console } = {}) {
  const files = [];
  if (String(baseDbPath || '')) files.push({ domain: 'base', dbPath: baseDbPath });
  for (const domain of Array.isArray(domains) ? domains : []) {
    const filePath = domainFilePath(domain, baseDbPath);
    if (!filePath) continue;
    let present = false;
    try {
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.stat(filePath);
      present = true;
    } catch (err) {
      // HANDLE: an absent sibling is simply not watched — existence here is an inclusion filter,
      // never a verdict (the probe's own loop already reported this domain). A non-ENOENT failure
      // is named once here so a permission/IO error is not mistaken for "no such file".
      present = false;
      if (err && err.code !== 'ENOENT') probeLogError(log, `[db-sidecar] watch stat failed domain=${domain} code=${String(err.code || err.name || 'unknown')}`);
    }
    if (present) files.push({ domain, dbPath: filePath });
  }
  return files;
}

async function startProbeSidecarWatch({ domains, baseDbPath, deps }) {
  const files = await sidecarWatchFiles(domains, baseDbPath, deps);
  stopSidecarWatch();
  if (files.length === 0) return null;
  // The watch's `log` is deliberately NOT forwarded from the probe. db-hardening.test.js asserts
  // the probe's own sink verbatim (exactly one [db-integrity] line per healthy domain, zero error
  // lines), so the watch's stream must not be able to write into it; the watch keeps its own
  // console.warn default.
  _sidecarWatch = startSidecarWatch({ files, recordRuntimeEvent: makeSidecarEventSink(deps) });
  return _sidecarWatch;
}

function stopSidecarWatch() {
  if (!_sidecarWatch) return null;
  const previous = _sidecarWatch;
  _sidecarWatch = null;
  try {
    previous.stop();
  } catch {
    /* expected: stop() only clears a timer this module created; the handle is already dropped */
  }
  return previous;
}

function getSidecarWatch() {
  return _sidecarWatch;
}

module.exports = {
  PROBE_DOMAINS,
  PROBE_MAX_BUDGET_MS,
  PROBE_MIN_BUDGET_MS,
  PROBE_MIN_BYTES_PER_MS,
  QUICK_CHECK_MIN_TIMEOUT_MS,
  QUICK_CHECK_WORKER_HEAP_ROLE,
  SYSTEM_SESSION_ID,
  buildIntegrityEvent,
  buildSidecarEvent,
  createQuickCheckOffOwnerRunner,
  domainFilePath,
  getSidecarWatch,
  probeBudgetMs,
  probeDomainFileIntegrity,
  resolveBetterSqlite3Path,
  runQuickCheckInWorker,
  sidecarWatchFiles,
  startProbeSidecarWatch,
  stopSidecarWatch,
};
