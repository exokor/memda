'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { utcDayOf } = require('./daily-backup-ledger');
const { workerOptions } = require('@memda/shared/worker-heap-options');

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_MAX_TIMEOUT_MS = 6 * 60 * 60 * 1000;

// End-to-end backup rate budget, in source bytes per second. This is measured on the NEW pipeline — an
// online backup API copy, a full `quick_check` of the copy, then gzip — not the old VACUUM INTO one:
//   * a multi-MiB/s rate end to end on a dev fixture (the daily run
//     whose ledger records the measured bytes per second and whose run
//     logs `rate_mb_s`);
//   * a lower rate for the worst live-set case (copy + gzip + quick_check over
//     a much larger set).
// `quick_check` dominates the run and is bound by 4 KiB read latency, not bandwidth: a cold
// copy and the raw device both run at single-digit MiB/s at that granularity (`dd if=… of=/dev/null bs=4k
// iflag=direct`. The rule is HALF of the measured rate, rounded to a whole
// MiB/s — generous enough that a healthy run never trips it, tight enough that a runaway or a slowed
// machine still stops inside the 6 h cap, so a live-set run budgets the
// full 6 h. A run that HAS a measurement tightens further (see resolveBudgetBytesPerSec). Overridable
// per runner via `options.bytesPerSec`.
const DEFAULT_BYTES_PER_SEC = 4 * 1024 * 1024;
const MIN_BYTES_PER_SEC = 1 * 1024 * 1024;

// The budget's rate: an explicit override wins (a dev test forces an overrun), else half the measured
// throughput, floored at 1 MiB/s so a pathologically slow measurement cannot shrink the budget to zero,
// else the default. Pure and total.
function resolveBudgetBytesPerSec({ explicitBytesPerSec, measuredBytesPerSec } = {}) {
  const explicit = Number(explicitBytesPerSec);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const measured = Number(measuredBytesPerSec);
  if (Number.isFinite(measured) && measured > 0) {
    return Math.max(MIN_BYTES_PER_SEC, Math.min(DEFAULT_BYTES_PER_SEC, 0.5 * measured));
  }
  return DEFAULT_BYTES_PER_SEC;
}

// One run's wall-clock budget: the floor (today's fixed timeoutMs) plus one second per
// sourceSetBytes/bytesPerSec, capped at maxTimeoutMs. Pure and total — no clock, no I/O — so the
// arithmetic is unit-testable on its own. A source set that could not be sized arrives as 0 and
// yields exactly the floor (today's behaviour).
function computeBackupBudgetMs({
  sourceSetBytes = 0,
  floorMs = DEFAULT_TIMEOUT_MS,
  bytesPerSec = DEFAULT_BYTES_PER_SEC,
  maxTimeoutMs = DEFAULT_MAX_TIMEOUT_MS,
} = {}) {
  const floor = Number.isFinite(Number(floorMs)) && Number(floorMs) > 0 ? Number(floorMs) : DEFAULT_TIMEOUT_MS;
  const cap = Number.isFinite(Number(maxTimeoutMs)) && Number(maxTimeoutMs) > 0 ? Number(maxTimeoutMs) : DEFAULT_MAX_TIMEOUT_MS;
  const rate = Number.isFinite(Number(bytesPerSec)) && Number(bytesPerSec) > 0 ? Number(bytesPerSec) : DEFAULT_BYTES_PER_SEC;
  const bytes = Number.isFinite(Number(sourceSetBytes)) && Number(sourceSetBytes) > 0 ? Number(sourceSetBytes) : 0;
  const scaleMs = Math.ceil((bytes / rate) * 1000);
  return Math.min(cap, Math.max(floor, floor + scaleMs));
}

function workerError(payload) {
  const error = new Error(String(payload?.message || 'Online backup worker failed'));
  if (payload?.code) error.code = payload.code;
  if (payload?.stack) error.stack = payload.stack;
  return error;
}

function createOnlineBackupRunner(options = {}) {
  const getDbPath = options.getDbPath;
  const getBackupDir = options.getBackupDir;
  const getRetentionDays = options.getRetentionDays;
  const getSourceSetBytes = options.getSourceSetBytes;
  const discardIncompleteSet = options.discardIncompleteSet;
  const bytesPerSec = options.bytesPerSec;
  const maxTimeoutMs = options.maxTimeoutMs;
  const ledger = options.ledger || null;
  const log = typeof options.log === 'function' ? options.log : console.error;
  const WorkerClass = options.WorkerClass || Worker;
  const workerPath = options.workerPath || path.join(__dirname, '..', 'workers', 'online-backup-worker.js');
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || DEFAULT_TIMEOUT_MS));
  let inFlight = null;
  // A READ-ONLY snapshot of the run in progress, hung off the returned
  // function below as `inFlightInfo()`. A restart must not SIGKILL a native `VACUUM INTO` (it cannot be
  // interrupted; see the terminate() note below), so server/parts/52-restart-guard.js reads this to
  // refuse the restart while a backup runs. Set the instant a run starts and cleared in the SAME
  // `.finally` that clears `inFlight`, so "in flight" and "has a snapshot" never disagree.
  let inFlightRecord = null;
  // The run in flight, for the durable ledger AND for the restart guard's abandon path. `info` is the
  // set announcement ({ ts, tag }) once the worker posts it.
  let currentRun = null;

  function runOnlineBackup(meta = {}) {
    const kind = String(meta.kind || '');
    if (kind !== 'create-backup') {
      const error = new Error(`DB maintenance kind requires an offline restart workflow: ${kind || 'unknown'}`);
      error.code = 'CTM_DB_MAINTENANCE_OFFLINE_REQUIRED';
      return Promise.reject(error);
    }
    if (inFlight) return inFlight;

    const dbPath = String(getDbPath?.() || '').trim();
    const backupDir = String(getBackupDir?.() || '').trim();
    if (!dbPath) return Promise.reject(new Error('Database not initialized'));

    // A source set we cannot size is the floor's job, not a refusal: getSourceSetBytes absent or
    // throwing both degrade to today's fixed timeoutMs.
    let sourceSetBytes = 0;
    if (typeof getSourceSetBytes === 'function') {
      try { sourceSetBytes = Number(getSourceSetBytes()) || 0; }
      catch (e) { sourceSetBytes = 0; }
    }
    const rate = resolveBudgetBytesPerSec({
      explicitBytesPerSec: bytesPerSec,
      measuredBytesPerSec: ledger && typeof ledger.measuredRate === 'function' ? ledger.measuredRate() : undefined,
    });
    const budgetMs = computeBackupBudgetMs({ sourceSetBytes, floorMs: timeoutMs, bytesPerSec: rate, maxTimeoutMs });
    const startedAt = Date.now();
    const label = String(meta.label || 'manual');
    const attempt = meta.attempt && Number.isFinite(Number(meta.attempt.n))
      ? { n: Number(meta.attempt.n), max: Number(meta.attempt.max) || Number(meta.attempt.n) }
      : null;
    const runDay = utcDayOf(startedAt);
    const deadlineAt = startedAt + budgetMs;
    inFlightRecord = { startedAt, label, budgetMs, deadlineAt };
    currentRun = { startedAt, label, runDay, info: null, sourceSetBytes, attempt };

    const settleLedger = (patch) => {
      if (!ledger || typeof ledger.settleAttempt !== 'function') return Promise.resolve(null);
      try { return Promise.resolve(ledger.settleAttempt(startedAt, patch)).then(() => null, () => null); }
      catch { return Promise.resolve(null); }
    };
    const openLedger = () => {
      if (!ledger || typeof ledger.startAttempt !== 'function') return Promise.resolve(null);
      const row = { ts: null, tag: null, label, pid: process.pid, startedAt, deadlineAt, budgetMs, sourceSetBytes, status: 'running' };
      try { return Promise.resolve(ledger.startAttempt(row)).then(() => null, () => null); }
      catch { return Promise.resolve(null); }
    };
    const attemptTag = () => (attempt ? `${attempt.n}/${attempt.max}` : '-');

    let worker;
    let setInfo = null; // { ts, tag, backupDir }, announced by the worker just before VACUUM INTO
    let setDiscarded = false; // the incomplete set is removed (and reported) at most once per run
    // The budget overrun, kept the instant the timer fires. A `terminate()`d worker that was inside the
    // native VACUUM INTO dies as an `exit` with a non-zero code, and that event reaches the main thread
    // BEFORE `terminate`'s promise resolves — observed in practice: the run was
    // reported `failed: exited with code 1` although the budget had expired 4 s earlier, so the day
    // never closed. Once this is set, the overrun is what the run is, whatever the worker says next.
    let timedOutError = null;
    const discardAnnouncedSet = (reason) => {
      if (!setInfo || setDiscarded) return;
      setDiscarded = true;
      // Best-effort: a discard failure must never mask the timeout/crash error being reported.
      try {
        if (typeof discardIncompleteSet === 'function') discardIncompleteSet(setInfo);
      } catch (e) {
        // expected: a discard failure only costs the partial set; it must never mask the run's outcome.
        log(`[db] online backup: could not discard incomplete set ${setInfo.ts}${setInfo.tag || ''}: ${e.message}`);
      }
      log(`[db] ${reason}: discarded incomplete set ${setInfo.ts}${setInfo.tag || ''}`);
    };

    const operation = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      worker = new WorkerClass(workerPath, workerOptions('onlineBackup', {
        workerData: {
          dbPath,
          backupDir,
          label: String(meta.label || 'manual'),
          retentionDays: typeof getRetentionDays === 'function' ? Number(getRetentionDays()) : undefined,
          // Free-space floor override, carried as a NUMBER: workerData is structured-cloned,
          // so a statfs function cannot cross the boundary — the worker measures the real
          // filesystem and only the threshold is overridable (packages/shared/db-migration-runner.js
          // minFreeBytes precedent).
          minFreeBytes: Number.isFinite(Number(meta.minFreeBytes)) ? Number(meta.minFreeBytes) : undefined,
        },
        env: { ...process.env },
      }));
      const timer = setTimeout(() => {
        const error = new Error(`Online backup worker timed out after ${budgetMs}ms (source set ${sourceSetBytes} bytes)`);
        error.code = 'CTM_ONLINE_BACKUP_TIMEOUT';
        timedOutError = error;
        let stopped;
        try { stopped = worker.terminate(); }
        catch (e) { stopped = e; } // HANDLE: a throw is treated exactly like a rejection — discard, then report the timeout
        // terminate() cannot interrupt the native VACUUM INTO; it resolves only once that returns,
        // i.e. only once the set's .db has stopped growing. Discarding before that would race the
        // writer and re-create the member we just removed — so wait for the stop, then discard,
        // then reject. inFlight stays set until the rejection, so no second run can overlap.
        const settleAfterStop = () => {
          discardAnnouncedSet(`online backup timed out after ${budgetMs}ms`);
          finish(error);
        };
        Promise.resolve(stopped).then(settleAfterStop, settleAfterStop);
      }, budgetMs);
      // The worker announces its set ({type:'set'}) before VACUUM INTO and its result afterwards;
      // anything that is not a set announcement is the final result (settle once).
      worker.on('message', (message) => {
        if (message && message.type === 'set') {
          setInfo = { ts: message.ts, tag: message.tag, backupDir: message.backupDir };
          if (currentRun) currentRun.info = { ts: message.ts, tag: message.tag };
          // The restart guard names the run in its own abandon line, so its snapshot carries the stamp.
          if (inFlightRecord) { inFlightRecord.ts = message.ts; inFlightRecord.tag = message.tag; }
          // The run's identity is only known now, so the durable attempt is enriched here and the
          // operator line is emitted here too (`ts` is the set stamp the abort/finish lines name).
          if (ledger && typeof ledger.patchAttempt === 'function') {
            try { Promise.resolve(ledger.patchAttempt(startedAt, { ts: message.ts, tag: message.tag })).catch(/* expected: the run's own settle below records the attempt; the stamp is an enrichment */ () => {}); }
            catch { /* expected: a ledger that throws synchronously must never fail the backup run */ }
          }
          const ts = `${message.ts || '-'}${message.tag || ''}`;
          log(`[backup] start ${label} ts=${ts} budget_ms=${budgetMs} deadline=${new Date(deadlineAt).toISOString()} source_bytes=${sourceSetBytes} attempt=${attemptTag()}`);
          return;
        }
        if (!message?.ok) return finish(workerError(message?.error));
        const result = message.result || {};
        // A skipped backup is not a failure, but it IS the reason the dir stops growing, so it
        // must be visible on the main thread's stderr, not only inside the worker's.
        if (result.skipped) console.error(`[db] online backup skipped: ${result.reason}`);
        finish(null, result);
      });
      worker.on('error', (error) => {
        discardAnnouncedSet('online backup worker error');
        finish(timedOutError || error);
      });
      worker.on('exit', (code) => {
        if (code !== 0) {
          discardAnnouncedSet(`online backup worker exited with code ${code}`);
          // A non-zero exit AFTER the budget expired is the overrun being enforced, not a new fault:
          // report the timeout so the attempt closes the day instead of looking like a fresh failure.
          finish(timedOutError || new Error(`Online backup worker exited with code ${code}`));
        }
      });
    });

    // `inFlight` only attaches its rejection handler once `openLedger()` (an fs write) resolves, so a
    // worker that fails fast would otherwise surface as an unhandledRejection — a real crash risk under
    // `--unhandled-rejections=strict`, not just test noise. Mark it handled here; the state machine
    // below still sees the rejection via `.then(() => operation)`.
    operation.catch(/* expected: the `inFlight` chain below is the real handler; this only closes the window before it attaches */ () => {});

    // The durable attempt row is opened BEFORE the worker starts, so a process death between the two
    // still leaves a `running` row for boot recovery to find.
    inFlight = openLedger()
      .then(() => operation)
      .then(
        async (result) => {
          const endedAt = Date.now();
          await finishLedger('complete', endedAt, null, result);
          return {
            ...result,
            maintenance: {
              isolated_worker: true,
              db_owner_queue_used: false,
            },
          };
        },
        async (error) => {
          const endedAt = Date.now();
          const status = error && error.code === 'CTM_ONLINE_BACKUP_TIMEOUT' ? 'timeout' : 'failed';
          await finishLedger(status, endedAt, error, null);
          throw error;
        },
      )
      .finally(() => { inFlight = null; inFlightRecord = null; currentRun = null; });
    return inFlight;
  }

  // Settle the durable attempt row and emit the operator line. `ts`/`tag` name the run that was
  // actually announced; a run that died before announcing has `ts=-` and is still recorded.
  async function finishLedger(status, endedAt, error, result) {
    const run = currentRun || {};
    const startedAt = Number(run.startedAt) || Date.now();
    const info = run.info || null;
    const ts = `${(info && info.ts) || '-'}${(info && info.tag) || ''}`;
    const durationMs = Math.max(0, endedAt - startedAt);
    const sourceBytes = Number(run.sourceSetBytes) || 0;
    // A precondition skip did no copy, so it
    // settles its row `skipped` (with the free-space numbers the banner names) and records NO
    // measurement — the `rate_mb_s` "finish" line would be a lie here. Before this, the early return
    // left the row `running`, the next hourly tick re-armed, and the next boot marked both rows `killed`
    // — closing the day with no retry (the box-b incident).
    if (status === 'complete' && result && result.skipped) {
      log(`[backup] skipped ${run.label || 'manual'} reason=${result.reason} free=${result.freeBytes} need=${result.threshold}`);
      const skipPatch = {
        status: 'skipped', endedAt, ts: (info && info.ts) || null, tag: (info && info.tag) || null,
        reason: result.reason, freeBytes: result.freeBytes, threshold: result.threshold,
      };
      if (ledger && typeof ledger.settleAttempt === 'function') {
        try { await Promise.resolve(ledger.settleAttempt(startedAt, skipPatch)).catch(/* expected: the operator line above already reported the outcome; the durable row is bookkeeping */ () => {}); }
        catch { /* expected: a ledger that throws synchronously must never mask the run's own outcome */ }
      }
      return;
    }
    if (status === 'complete') {
      const rateMbS = (durationMs > 0 && sourceBytes > 0)
        ? (sourceBytes / (durationMs / 1000)) / (1024 * 1024)
        : null;
      log(`[backup] finish ${run.label || 'manual'} ts=${ts} duration_ms=${durationMs} rate_mb_s=${rateMbS == null ? '-' : rateMbS.toFixed(1)}`);
      if (ledger && typeof ledger.setMeasured === 'function' && sourceBytes > 0 && durationMs > 0) {
        try { await Promise.resolve(ledger.setMeasured({ bytesPerSec: sourceBytes / (durationMs / 1000), at: endedAt, sourceSetBytes: sourceBytes, durationMs })).catch(/* expected: a measurement is an optimisation for the NEXT run; losing it must not fail this one */ () => {}); }
        catch { /* expected: a ledger that throws synchronously must never fail a completed backup */ }
      }
    } else {
      const reason = status === 'timeout' ? 'timeout' : String(error?.message || 'failed');
      log(`[backup] abort ${run.label || 'manual'} ts=${ts} reason=${status} ${reason}`.trim());
    }
    const patch = { status, endedAt, ts: (info && info.ts) || null, tag: (info && info.tag) || null };
    if (status !== 'complete') patch.reason = status === 'timeout' ? 'timeout' : String(error?.message || status).slice(0, 200);
    if (ledger && typeof ledger.settleAttempt === 'function') {
      try { await Promise.resolve(ledger.settleAttempt(startedAt, patch)).catch(/* expected: the operator line above already reported the outcome; the durable row is bookkeeping */ () => {}); }
      catch { /* expected: a ledger that throws synchronously must never mask the run's own outcome */ }
    }
  }

  // The read-only snapshot the restart guard reads. `null` between runs; a fresh copy during one, so a
  // caller cannot mutate the record. Never throws: a runner with no run in flight is "no backup".
  runOnlineBackup.inFlightInfo = () => (inFlightRecord ? { ...inFlightRecord } : null);

  // Bounded restart wait: the restart guard calls this the moment its wait bound expires, so
  // the run it is about to cut is recorded `abandoned` BEFORE teardown. Best-effort by construction:
  // it must never throw, and it must never block the restart. Returns a promise, but callers need not
  // await it — the ledger write is queued and survives the teardown's 300 ms-plus async steps.
  // NOTE: this records the row ONLY. The restart guard owns the operator line
  // `[backup] abort: restart wait bound (<n> min) reached; abandoning daily run <ts>` (server/parts/
  // 52-restart-guard.js), so a single production site emits it — the runner must not log it twice.
  runOnlineBackup.abandonInFlight = ({ reason = 'restart wait bound' } = {}) => {
    const run = currentRun;
    if (!run) return Promise.resolve(false);
    if (!ledger || typeof ledger.settleAttempt !== 'function') return Promise.resolve(false);
    const patch = { status: 'abandoned', endedAt: Date.now(), ts: (run.info && run.info.ts) || null, tag: (run.info && run.info.tag) || null, reason: String(reason) };
    try { return Promise.resolve(ledger.settleAttempt(run.startedAt, patch)).then(() => true, () => false); }
    catch { return Promise.resolve(false); }
  };

  return runOnlineBackup;
}

module.exports = { createOnlineBackupRunner, computeBackupBudgetMs, resolveBudgetBytesPerSec, DEFAULT_BYTES_PER_SEC, MIN_BYTES_PER_SEC, DEFAULT_MAX_TIMEOUT_MS };
