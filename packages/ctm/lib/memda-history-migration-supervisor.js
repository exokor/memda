'use strict';

const {
  MIGRATION_DISPOSITIONS,
  boundedTimerDelay,
  migrationResultContractErrorCode,
  resolveMigrationDisposition,
} = require('./memda-history-migration-result');

const PERMANENT_ERRORS = new Set([
  'source_missing',
  'source_not_file',
  'activation_set_too_large',
  'cutover_corrupt',
]);

function createMemdaHistoryMigrationSupervisor(options = {}) {
  const listJobs = options.listJobs;
  const runSession = options.runSession;
  if (typeof listJobs !== 'function') throw new TypeError('listJobs is required');
  if (typeof runSession !== 'function') throw new TypeError('runSession is required');
  const isPaused = typeof options.isPaused === 'function'
    ? options.isPaused : () => ({ paused: false });
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = options.setTimeout || setTimeout;
  const clearTimer = options.clearTimeout || clearTimeout;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const baseDelayMs = Math.max(100, Number(options.baseDelayMs) || 2_000);
  const maxDelayMs = Math.max(baseDelayMs, Number(options.maxDelayMs) || 5 * 60_000);
  const inventoryIntervalMs = Math.max(
    1_000,
    Number(options.inventoryIntervalMs) || 15_000,
  );
  const autoSchedule = options.autoSchedule !== false;
  // Default ON in source: a stalled history feed is a correctness problem, and the
  // escape is bounded to one attached session per pass.
  const pauseEscapeEnabled = options.pauseEscapeEnabled != null
    ? options.pauseEscapeEnabled !== false
    : process.env.CTM_MEMDA_HISTORY_PRESSURE_ESCAPE !== '0';
  const pauseEscapeGraceMs = Math.max(0, Number(options.pauseEscapeGraceMs) || 5 * 60_000);
  const pauseReportAfterMs = Math.max(0, Number(options.pauseReportAfterMs) || 60_000);
  const pauseReportIntervalMs = Math.max(1_000, Number(options.pauseReportIntervalMs) || 5 * 60_000);
  const onPauseStall = typeof options.onPauseStall === 'function'
    ? options.onPauseStall
    : ({ reason, stalledMs, queued }) => console.warn(
      `[memda-history-v2] migration paused ${Math.round(stalledMs / 1000)}s reason=${reason} queued=${queued}`
    );
  const onPauseCleared = typeof options.onPauseCleared === 'function'
    ? options.onPauseCleared
    : ({ stalledMs, queued }) => console.log(
      `[memda-history-v2] migration resumed after ${Math.round(stalledMs / 1000)}s queued=${queued}`
    );
  const queue = new Map();
  const blockedObservations = new Map();
  const completedObservations = new Map();
  const positiveInteger = (value, fallback, minimum = 1) => Number.isSafeInteger(Number(value)) && Number(value) >= minimum ? Number(value) : fallback;
  const completedObservationExpiryMs = positiveInteger(options.completedObservationExpiryMs, 30 * 60_000, 1_000);
  const completedObservationLimit = positiveInteger(options.completedObservationLimit, 10_000);
  const completedObservationByteLimit = positiveInteger(options.completedObservationByteLimit, 2 * 1024 * 1024);
  let completedObservationBytes = 0;
  let sequence = 0;
  let running = false;
  let inventoryRunning = false;
  let closed = false;
  let timer = null;
  let timerDueAt = 0;
  let inventoryTimer = null;
  let lastResult = null;
  let lastInventoryErrorCode = '';
  let pausedSinceMs = 0;
  let lastPauseReportAtMs = 0;

  // A sustained pause is a real outage of conversation history — it must leave a
  // trace somewhere a human can find. Rate-limited so a 10s retry loop does not
  // write a log line every 10 seconds for hours.
  function reportPauseStall(reason, stalledMs) {
    if (stalledMs < pauseReportAfterMs) return;
    if (lastPauseReportAtMs && now() - lastPauseReportAtMs < pauseReportIntervalMs) return;
    lastPauseReportAtMs = now();
    onPauseStall({ reason, stalledMs, queued: queue.size });
  }

  function reportPauseCleared(stalledMs) {
    lastPauseReportAtMs = 0;
    if (stalledMs < pauseReportAfterMs) return;
    onPauseCleared({ stalledMs, queued: queue.size });
  }

  // A job's
  // observedSize/observedMtimeMs come from a plain fs.stat (see
  // enrichMemdaHistoryMigrationObservations) and change on every append to a live source —
  // so keying a BLOCKED (wait_for_source_change) observation on them cleared
  // blockedObservations, and therefore re-queued the session, on every write. When a job or a
  // migrator result carries a sourceFingerprint (only true when the migrator itself computed
  // one, i.e. for the sources this function actually needs to distinguish — sources it is
  // deciding whether to leave blocked), key on fingerprint+parserVersion instead: growth past
  // an unchanged captured prefix does not change the fingerprint, so it stays blocked, exactly
  // as migrateMemdaHistorySessionV2's own prefix-stability check already treats it.
  function sourceObservation(job) {
    const hasFingerprint = typeof job?.sourceFingerprint === 'string' && job.sourceFingerprint;
    return JSON.stringify([
      String(job?.observationKey || ''),
      String(job?.filePath || ''),
      String(job?.agentSessionId || ''),
      Number(job?.modifiedAt || 0),
      hasFingerprint ? String(job.sourceFingerprint) : Number(job?.observedSize || 0),
      hasFingerprint ? Number(job?.parserVersion || 0) : Number(job?.observedMtimeMs || 0),
      String(job?.observationErrorCode || ''),
    ]);
  }

  function resultObservation(job, result) {
    const observed = { ...job };
    for (const key of [
      'observationKey', 'observedSize', 'observedMtimeMs', 'observationErrorCode',
      'sourceFingerprint', 'parserVersion',
    ]) {
      if (Object.prototype.hasOwnProperty.call(result || {}, key)) observed[key] = result[key];
    }
    return sourceObservation(observed);
  }

  function completedObservation(job) {
    return JSON.stringify([
      String(job?.sourceId || ''), String(job?.filePath || ''), String(job?.agentSessionId || ''),
      Number(job?.modifiedAt || 0), Number(job?.observedSize || 0), Number(job?.observedMtimeMs || 0),
      Number(job?.observedInode || 0), Number(job?.observedCtimeMs || 0), Number(job?.parserVersion || 0),
      Number(job?.observationGeneration || 0), String(job?.observationErrorCode || ''),
    ]);
  }
  function completedReplayJob(job, sessionId) {
    return {
      sessionId,
      sourceId: String(job?.sourceId || ''),
      agentSessionId: String(job?.agentSessionId || ''),
      filePath: String(job?.filePath || ''),
      projectPath: String(job?.projectPath || ''),
      modifiedAt: Number(job?.modifiedAt || 0),
      priority: Number(job?.priority || 0),
      observedSize: Number(job?.observedSize || 0),
      observedMtimeMs: Number(job?.observedMtimeMs || 0),
      observedInode: Number(job?.observedInode || 0),
      observedCtimeMs: Number(job?.observedCtimeMs || 0),
      observationKey: String(job?.observationKey || ''),
      observationGeneration: Number(job?.observationGeneration || 0),
      sourceFingerprint: String(job?.sourceFingerprint || ''),
      parserVersion: Number(job?.parserVersion || 0),
      observationErrorCode: String(job?.observationErrorCode || ''),
    };
  }
  function deleteCompleted(sessionId) {
    const prior = completedObservations.get(sessionId);
    if (prior) completedObservationBytes -= prior.bytes;
    return completedObservations.delete(sessionId);
  }
  function cacheCompleted(sessionId, job) {
    const observation = completedObservation(job);
    const replayJob = completedReplayJob(job, sessionId);
    const bytes = Buffer.byteLength(String(sessionId))
      + Buffer.byteLength(observation)
      + Buffer.byteLength(JSON.stringify(replayJob));
    if (bytes > completedObservationByteLimit) return;
    deleteCompleted(sessionId);
    while (completedObservations.size >= completedObservationLimit || completedObservationBytes + bytes > completedObservationByteLimit) deleteCompleted(completedObservations.keys().next().value);
    completedObservations.set(sessionId, { observation, replayJob, at: now(), bytes });
    completedObservationBytes += bytes;
  }

  function prioritize(job, priorityOverride, options = {}) {
    if (closed || !job || !String(job.sessionId || '').trim()) return false;
    const sessionId = String(job.sessionId).trim();
    const observation = sourceObservation(job);
    const completionIdentity = completedObservation(job);
    const completed = completedObservations.get(sessionId);
    if (!options.force && completed && completed.observation === completionIdentity && now() - completed.at < completedObservationExpiryMs) return false;
    if (completed && (options.force || completed.observation !== completionIdentity)) deleteCompleted(sessionId);
    const blockedObservation = blockedObservations.get(sessionId);
    if (!options.force && blockedObservation?.observation === observation) return false;
    if (blockedObservation && (options.force || blockedObservation.observation !== observation)) {
      blockedObservations.delete(sessionId);
    }
    const prior = queue.get(sessionId);
    const priority = Number.isFinite(Number(priorityOverride))
      ? Number(priorityOverride)
      : (Number.isFinite(Number(job.priority)) ? Number(job.priority) : 50);
    queue.set(sessionId, {
      job: { ...(prior?.job || {}), ...job, sessionId },
      priority: Math.min(prior?.priority ?? priority, priority),
      attempt: prior?.attempt || 0,
      notBefore: prior?.notBefore || 0,
      sequence: prior?.sequence ?? ++sequence,
      repairGeneration: prior?.repairGeneration || 0,
    });
    if (autoSchedule) schedule(Math.max(0, queue.get(sessionId).notBefore - now()));
    return true;
  }

  function raisePriority(sessionId, priority = 0, options = {}) {
    const id = String(sessionId || '').trim();
    const prior = queue.get(id);
    if (closed || !id) return false;
    if (!prior) {
      const completed = completedObservations.get(id);
      return Boolean(options.force === true && completed?.replayJob
        && prioritize(completed.replayJob, priority, { force: true }));
    }
    prior.priority = Math.min(prior.priority, Number.isFinite(Number(priority)) ? Number(priority) : 0);
    prior.notBefore = Math.min(prior.notBefore, now());
    if (options.force === true) prior.repairGeneration += 1;
    queue.set(id, prior);
    if (autoSchedule) schedule(0);
    return true;
  }

  function _eligible() {
    const at = now();
    return [...queue.values()]
      .filter((entry) => entry.notBefore <= at)
      .sort((left, right) => left.priority - right.priority || left.sequence - right.sequence)[0]
      || null;
  }

  // The starvation escape only ever runs a job the user is actually looking at.
  // listJobs assigns priority 0 to attached sessions and 20 to everything else,
  // so bulk backfill stays paused while pressure lasts.
  function _eligibleAttached() {
    const at = now();
    return [...queue.values()]
      .filter((entry) => entry.notBefore <= at && Number(entry.priority) === 0)
      .sort((left, right) => left.sequence - right.sequence)[0]
      || null;
  }

  function _nextDelay() {
    if (!queue.size) return null;
    const earliest = Math.min(...[...queue.values()].map((entry) => entry.notBefore));
    return Math.max(0, earliest - now());
  }

  function schedule(delay) {
    if (closed) return;
    const boundedDelay = boundedTimerDelay(delay);
    const dueAt = now() + boundedDelay;
    if (timer && timerDueAt <= dueAt) return;
    if (timer) clearTimer(timer);
    timerDueAt = dueAt;
    timer = setTimer(async () => {
      timer = null;
      timerDueAt = 0;
      await runNow();
    }, boundedDelay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function refreshInventory() {
    if (closed) return { action: 'closed', queued: queue.size };
    if (inventoryRunning) return { action: 'already_inventorying', queued: queue.size };
    inventoryRunning = true;
    try {
      const jobs = await listJobs();
      const present = new Set((Array.isArray(jobs) ? jobs : []).map(job => String(job?.sessionId || '').trim()).filter(Boolean));
      for (const sessionId of completedObservations.keys()) if (!present.has(sessionId)) deleteCompleted(sessionId);
      let discovered = 0;
      for (const job of Array.isArray(jobs) ? jobs : []) {
        if (prioritize(job)) discovered += 1;
      }
      lastInventoryErrorCode = '';
      return { action: 'inventoried', discovered, queued: queue.size };
    } finally {
      inventoryRunning = false;
    }
  }

  function scheduleInventory() {
    if (closed || !autoSchedule || inventoryTimer) return;
    inventoryTimer = setTimer(async () => {
      inventoryTimer = null;
      try {
        await refreshInventory();
      } catch (error) {
        lastInventoryErrorCode = String(error?.code || 'inventory_failed').slice(0, 128);
      } finally {
        scheduleInventory();
      }
    }, boundedTimerDelay(inventoryIntervalMs));
    if (inventoryTimer && typeof inventoryTimer.unref === 'function') inventoryTimer.unref();
  }

  async function start() {
    if (closed) return { started: false, closed: true };
    await refreshInventory();
    if (autoSchedule && queue.size) schedule(0);
    scheduleInventory();
    return { started: true, queued: queue.size };
  }

  async function runNow() {
    if (closed) return { action: 'closed' };
    if (running) return { action: 'already_running' };
    const pressure = isPaused() || {};
    let forcedEntry = null;
    if (pressure.paused === true) {
      // A pause used to be silent and unbounded: isPaused() returns
      // `memory-critical` whenever swap >= 90%, so on a machine under heavy
      // swap EVERY pass returned here, forever. History ingest can be paused
      // for hours, its cutover frozen
      // mid-file, while the user keeps sending prompts. Nothing logs it and the
      // only symptom reachable from the UI was "Some messages are unavailable",
      // so new prompts never became durable and each live response rendered
      // under the PREVIOUS prompt (the newest one ingest had actually seen).
      const reason = String(pressure.reason || 'pressure');
      if (!pausedSinceMs) pausedSinceMs = now();
      const stalledMs = Math.max(0, now() - pausedSinceMs);
      reportPauseStall(reason, stalledMs);
      // Starvation escape: once a pause has lasted past the grace window, let the
      // session the user is ATTACHED to take one bounded pass (each reads at most
      // 2 MiB). Bulk backfill stays paused, so this cannot turn memory pressure
      // into a migration storm — it only stops the foreground conversation from
      // being starved indefinitely by a condition that may never clear.
      // CTM_MEMDA_HISTORY_PRESSURE_ESCAPE=0 restores the old pause-forever behaviour.
      if (pauseEscapeEnabled && stalledMs >= pauseEscapeGraceMs) {
        forcedEntry = _eligibleAttached();
      }
      if (!forcedEntry) {
        lastResult = { action: 'paused', reason, stalledMs };
        if (autoSchedule) schedule(Math.max(baseDelayMs, Number(pressure.retryAfterMs) || 0));
        return lastResult;
      }
    } else if (pausedSinceMs) {
      reportPauseCleared(Math.max(0, now() - pausedSinceMs));
      pausedSinceMs = 0;
    }
    const entry = forcedEntry || _eligible();
    if (!entry) {
      const delay = _nextDelay();
      if (delay != null) schedule(delay);
      lastResult = { action: queue.size ? 'waiting' : 'idle' };
      return lastResult;
    }
    running = true;
    const repairGeneration = entry.repairGeneration || 0;
    try {
      const result = await runSession(entry.job);
      const refreshed = queue.get(entry.job.sessionId);
      const hasNewerObservation = refreshed && refreshed !== entry
        && completedObservation(refreshed.job) !== completedObservation(entry.job);
      const hasNewerRepair = entry.repairGeneration > repairGeneration;
      if (hasNewerObservation || hasNewerRepair) {
        lastResult = { action: 'refreshed', result };
        return lastResult;
      }
      if (!hasNewerObservation) queue.delete(entry.job.sessionId);
      const disposition = resolveMigrationDisposition(result);
      const contractErrorCode = migrationResultContractErrorCode(result);
      const diagnosedResult = contractErrorCode && !result?.errorCode
        ? { ...result, errorCode: contractErrorCode }
        : result;
      if (disposition === MIGRATION_DISPOSITIONS.waitForSourceChange
          || disposition === MIGRATION_DISPOSITIONS.failedPermanent) {
        blockedObservations.set(entry.job.sessionId, {
          observation: resultObservation(entry.job, result),
          disposition,
          errorCode: String(result?.errorCode || '').slice(0, 128),
        });
        lastResult = { action: disposition, result: diagnosedResult };
      } else if (disposition === MIGRATION_DISPOSITIONS.retryAt) {
        const retryAtMs = Number(result?.retryAtMs);
        const notBefore = Number.isSafeInteger(retryAtMs) && retryAtMs > now()
          ? retryAtMs : now() + baseDelayMs;
        entry.notBefore = notBefore;
        queue.set(entry.job.sessionId, entry);
        schedule(notBefore - now());
        lastResult = {
          action: 'retry_scheduled', result: diagnosedResult, retryAtMs: notBefore,
          errorCode: String(diagnosedResult?.errorCode || '').slice(0, 128),
        };
      } else if (disposition === MIGRATION_DISPOSITIONS.continueNow) {
        prioritize(entry.job, entry.priority);
        lastResult = { action: 'continued', result: diagnosedResult };
      } else {
        if (hasNewerObservation) {
          lastResult = { action: 'refreshed', result: diagnosedResult };
          return lastResult;
        }
        if (!entry.job.observationErrorCode) cacheCompleted(entry.job.sessionId, entry.job);
        lastResult = { action: 'completed', result: diagnosedResult };
      }
      if (autoSchedule && queue.size) schedule(_nextDelay() ?? 0);
      return lastResult;
    } catch (error) {
      const refreshed = queue.get(entry.job.sessionId);
      const hasNewerObservation = refreshed && refreshed !== entry
        && completedObservation(refreshed.job) !== completedObservation(entry.job);
      if (hasNewerObservation || entry.repairGeneration > repairGeneration) {
        lastResult = { action: 'refreshed', errorCode: String(error?.code || 'migration_failed').slice(0, 128) };
        return lastResult;
      }
      const code = String(error?.code || 'migration_failed').slice(0, 128);
      if (PERMANENT_ERRORS.has(code)) {
        queue.delete(entry.job.sessionId);
        blockedObservations.set(entry.job.sessionId, {
          observation: sourceObservation(entry.job),
          disposition: MIGRATION_DISPOSITIONS.failedPermanent,
          errorCode: code,
        });
        lastResult = { action: 'failed_permanent', errorCode: code };
        return lastResult;
      }
      entry.attempt += 1;
      const exponential = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(16, entry.attempt - 1)));
      const delay = Math.max(baseDelayMs, Math.floor(exponential * (1 + (random() * 0.2))));
      entry.notBefore = now() + delay;
      queue.set(entry.job.sessionId, entry);
      schedule(delay);
      lastResult = { action: 'retry_scheduled', errorCode: code, retryAfterMs: delay };
      return lastResult;
    } finally {
      running = false;
      if (autoSchedule && queue.size) schedule(_nextDelay() ?? 0);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    if (timer) clearTimer(timer);
    if (inventoryTimer) clearTimer(inventoryTimer);
    timer = null;
    timerDueAt = 0;
    inventoryTimer = null;
    queue.clear();
    blockedObservations.clear();
    completedObservations.clear();
    completedObservationBytes = 0;
  }

  function status() {
    return {
      closed,
      running,
      inventoryRunning,
      queued: queue.size,
      blocked: blockedObservations.size,
      completed: completedObservations.size,
      completedBytes: completedObservationBytes,
      lastResult,
      lastInventoryErrorCode,
    };
  }

  return {
    start,
    prioritize,
    raisePriority,
    runNow,
    refreshInventory,
    invalidate(sessionId) { const id = String(sessionId || '').trim(); const completed = deleteCompleted(id); const blocked = blockedObservations.delete(id); return completed || blocked; },
    close,
    status,
  };
}

module.exports = {
  PERMANENT_ERRORS,
  createMemdaHistoryMigrationSupervisor,
};
