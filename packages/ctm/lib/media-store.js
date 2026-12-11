'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validateImageFile } = require('./image-file-validation');
const { createMediaJournal } = require('./media-journal');
const { createMediaDraftOwner } = require('./media-draft-owner');
const { createDraftRequestCancellationOwner } = require('./terminal-draft-request-cancellations');

function imageExtension(filename, mimeType) {
  const byMime = { 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/png': '.png' };
  const supplied = path.extname(String(filename || '')).toLowerCase();
  return byMime[mimeType] || (/^\.[a-z0-9]{1,8}$/.test(supplied) ? supplied : '.png');
}

function validateMediaBlob(input) {
  if (!input.allowNonImage) return validateImageFile(input.buffer, input.mimeType || 'image/png');
  if (!Buffer.isBuffer(input.buffer) || input.buffer.length === 0) {
    const error = new Error('Attachment is empty');
    error.code = 'CTM_MEDIA_EMPTY';
    throw error;
  }
  return {
    buffer: input.buffer,
    mime: String(input.mimeType || 'application/octet-stream').slice(0, 255),
  };
}

async function exists(filePath) {
  try { await fs.promises.access(filePath); return true; }
  catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
}

async function syncDirectory(dirPath) {
  let handle;
  try {
    handle = await fs.promises.open(dirPath, 'r');
    await handle.sync();
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(error?.code)) throw error;
  } finally {
    if (handle) await handle.close();
  }
}

// Behaviour is byte-for-byte unchanged (same open wx → writeFile → sync →
// close → rename → syncDirectory order, same error handling). The optional `timing` object is
// filled with rounded performance.now() deltas per stage so the [img-upload] line can name which
// stage the milliseconds went to instead of printing hard-coded zeros. A stage that is never
// reached (e.g. the dedup early return below) stays 0.
async function atomicBlobWrite(filePath, buffer, timing = null) {
  const stages = timing && typeof timing === 'object' ? timing : null;
  if (stages) {
    stages.openMs = 0; stages.writeMs = 0; stages.fsyncMs = 0;
    stages.closeMs = 0; stages.renameMs = 0; stages.dirSyncMs = 0;
  }
  if (await exists(filePath)) return false;
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const tOpen = performance.now();
  const handle = await fs.promises.open(tempPath, 'wx', 0o600);
  if (stages) stages.openMs = Math.round(performance.now() - tOpen);
  try {
    const tWrite = performance.now();
    await handle.writeFile(buffer);
    const tFsync = performance.now();
    if (stages) stages.writeMs = Math.round(tFsync - tWrite);
    await handle.sync();
    if (stages) stages.fsyncMs = Math.round(performance.now() - tFsync);
  } finally {
    const tClose = performance.now();
    await handle.close();
    if (stages) stages.closeMs = Math.round(performance.now() - tClose);
  }
  try {
    if (await exists(filePath)) await fs.promises.unlink(tempPath);
    else {
      const tRename = performance.now();
      await fs.promises.rename(tempPath, filePath);
      const tDirSync = performance.now();
      if (stages) stages.renameMs = Math.round(tDirSync - tRename);
      await syncDirectory(path.dirname(filePath));
      if (stages) stages.dirSyncMs = Math.round(performance.now() - tDirSync);
    }
  } catch (error) {
    await fs.promises.unlink(tempPath).catch(() => {});
    throw error;
  }
  return true;
}

async function atomicReplace(filePath, buffer) {
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.promises.open(tempPath, 'wx', 0o600);
  try {
    await handle.writeFile(buffer);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.promises.rename(tempPath, filePath);
    await syncDirectory(path.dirname(filePath));
  }
  catch (error) { await fs.promises.unlink(tempPath).catch(() => {}); throw error; }
}

function draftError(code, message, current) {
  const error = new Error(message);
  error.code = code;
  if (current) error.details = { current };
  return error;
}

function uploadRequestIdentity(value) {
  const normalized = String(value || '').trim();
  if (!normalized) return '';
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(normalized)) {
    const error = new Error('Upload request id is invalid');
    error.code = 'CTM_IMAGE_REQUEST_ID_INVALID';
    throw error;
  }
  return normalized;
}

async function createMediaStore(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.CTM_DATA_DIR || path.join(process.cwd(), '.memda-data'));
  const imagesDir = path.resolve(options.imagesDir || path.join(dataDir, 'images'));
  const draftsDir = path.resolve(options.draftsDir || path.join(dataDir, 'terminal-drafts'));
  const journal = await createMediaJournal({
    dir: options.journalDir || path.join(dataDir, 'media-journal'),
    bootId: options.bootId,
    now: options.now,
    hooks: options.journalHooks,
  });
  const trace = process.env.CTM_MEDIA_DEBUG === '1'
    ? (event, fields = {}) => console.error(`[media-debug] ${event} ${JSON.stringify(fields)}`)
    : () => {};
  const projectEntry = typeof options.projectEntry === 'function' ? options.projectEntry : async () => {};
  const scheduleReconcile = typeof options.scheduleReconcile === 'function'
    ? options.scheduleReconcile
    : fn => setImmediate(fn);
  await fs.promises.mkdir(imagesDir, { recursive: true, mode: 0o700 });
  await fs.promises.mkdir(draftsDir, { recursive: true, mode: 0o700 });

  const dedupe = new Map();

  const draftLocks = new Map();
  const projectionWaiters = new Map();

  const assertDraftOwner = typeof options.assertDraftOwner === 'function'
    ? options.assertDraftOwner
    : () => String(process.env.CTM_INSTANCE_TAG || 'local');
  let scheduled = false;
  let reconcilePromise = null;
  let lastError = '';
  let retryDelayMs = 100;
  let retryTimer = null;
  let closed = false;
  // aging,
  // shed-aware retry pacing + drain-progress counters, and a
  // one-shot journal GC kick.
  const drainEscalateEnabled = options.drainEscalateEnabled !== undefined
    ? !!options.drainEscalateEnabled
    : process.env.CTM_MEDIA_DRAIN_ESCALATE !== '0';
  const drainEscalateMs = Math.max(1_000,
    Number(options.drainEscalateMs ?? process.env.CTM_MEDIA_DRAIN_ESCALATE_MS) || 5_000);
  const drainDeferRetryMs = Math.max(0,
    Number(options.drainDeferRetryMs ?? process.env.CTM_MEDIA_DRAIN_DEFER_RETRY_MS) || 2_000);
  let escalated = false;
  let deferredCount = 0;
  let lastDeferredAt = 0;
  let lastDrainAt = 0;
  let lastDrainApplied = 0;
  let deferralLogged = false;
  let gcFired = false;
  let cancellationOwner;
  try {
    cancellationOwner = createDraftRequestCancellationOwner({
      journal, lookupCancelledDraftRequest: options.lookupCancelledDraftRequest,
      assertDraftOwner, assertOpen, schedule,
    });
  } catch (error) {
    try { await journal.close(); }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Media store setup and journal cleanup both failed', { cause: error });
    }
    throw error;
  }

  function withDraftLock(key, fn) {
    const normalized = String(key || '');
    const previous = draftLocks.get(normalized) || Promise.resolve();
    const current = previous.catch(() => {}).then(fn);
    draftLocks.set(normalized, current);
    return current.finally(() => {
      if (draftLocks.get(normalized) === current) draftLocks.delete(normalized);
    });
  }

  function assertOpen() {
    if (closed) throw draftError('CTM_MEDIA_STORE_CLOSED', 'Media store is closed');
  }

  const { addProjectionWaiter, settleProjection, rejectProjectionWaiters } =
    require('./media-projection-waiters').createProjectionWaiters({ projectionWaiters, assertOpen, trace });
  const draftOwner = createMediaDraftOwner({ options, journal, assertDraftOwner, assertOpen, cancellationOwner, draftsDir, imagesDir, ingestBlob, atomicReplace, imageExtension, withDraftLock, addProjectionWaiter, schedule, trace, draftError });
  const {
    createDraft, cancelDraftRequest, getDraftInternal, listDrafts, getDraftContent, applyDraft, setDraftState, purgeDraft, beginDraftDelivery,
    completeDraftDelivery, reconcileStaleDrafts, orphanSessionDrafts, isSessionRetiring, reopenSessionDrafts, notePurgedAttachmentIds, draftRegistrySnapshot, getDraftVersionConflicts, normalizeOwnerLineage, purgeDraftFromRegistry, forgetPurgedDraft,
  } = draftOwner;

  // Purge ids are loaded BEFORE the pending journal records are merged, so a stale
  // create/state replay for a permanently deleted attachment can never resurrect it.
  for (const entry of journal.pendingEntries()) {
    if (entry.requestId && entry.result) dedupe.set(String(entry.requestId), {
      hash: entry.hash, result: entry.result, journalId: entry.journalId,
    });
  }

  if (typeof options.loadUploadRequests === 'function') {
    for (const item of await options.loadUploadRequests()) {
      if (!item?.requestId) continue;
      const requestId = String(item.requestId);
      const pending = dedupe.get(requestId);
      dedupe.set(requestId, {
        hash: item.hash || pending?.hash,
        result: { ...(pending?.result || {}), ...(item.result || {}) },
        journalId: pending?.journalId,
      });
    }
  }
  await draftOwner.recoverDraftRegistry();
  // Recover the highest version first (above), then apply verified owner-lineage
  // normalization through the single allocator, awaiting its committed projection BEFORE the store
  // is exposed to callers.
  if (options.normalizeOwnerLineageOnBoot !== false) {
    await normalizeOwnerLineage({
      currentOwnerId: options.currentOwnerId,
      isSameOwnerLineage: options.isSameOwnerLineage,
    });
  }

  async function reconcile() {
    if (reconcilePromise) return reconcilePromise;
    // A drain is a WRITER: it rewrites the journal cursor inside <dataDir>/media-journal. A closed
    // store starts none -- callers may delete that directory as soon as close() resolves
    // (session-image-refs-route: `rm -r` raced this cursor write and lost with ENOTEMPTY).
    if (closed) return { applied: 0, remaining: 0 };
    reconcilePromise = (async () => {
      try {
        let cleanupError = '';
        const projectedResults = new Map();
        // Aging: once the oldest pending entry has waited past
        // drainEscalateMs, escalate the whole pass the same way a projection
        // waiter would -- computed once per pass so priority doesn't flap
        // mid-batch.
        const lagUrgent = drainEscalateEnabled
          && journal.getStatus().oldestLagMs >= drainEscalateMs;
        escalated = lagUrgent;
        const result = await journal.reconcile(async entry => {
          try {
            trace('projection-start', {
              journalId: entry.journalId,
              kind: entry.kind,
              state: entry.draft?.state || entry.state || '',
            });
            // The journal is globally ordered. Once an awaited projection is
            // queued, every older entry is a causal prerequisite for reaching
            // it and inherits its user-blocking priority until that waiter is
            // settled. Ordinary write-behind drains remain background work.
            const projected = await projectEntry(entry, {
              urgent: projectionWaiters.size > 0 || lagUrgent,
            });
            draftOwner.noteProjectionCommitted(entry, projected);
            cancellationOwner.onProjected(entry, projected);
            trace('projection-finish', { journalId: entry.journalId });
            projectedResults.set(entry.journalId, { entry, projected });
            if (entry.requestId) {
              const prior = dedupe.get(String(entry.requestId));
              if (prior) prior.result = { ...prior.result, id: projected?.imageId ?? prior.result.id };
            }
            // The SQL projector told us this entry targets a
            // PERMANENTLY deleted attachment. Apply the in-memory tombstone HERE — before any
            // waiter is settled — so the mutation that awaited this projection can never observe
            // (or return) a publicDraft for a row the database says is gone, and a later reader
            // cannot find the resurrected row between settle and cleanup.
            if (projected?.purged === true) {
              purgeDraftFromRegistry(entry.draft?.attachmentId || entry.attachmentId);
            }
            if (entry.resolveOnProjection || (projected?.purged === true && projectionWaiters.has(entry.journalId))) {
              // The worker transaction is committed when projectEntry returns. Do not
              // hold a send-blocking barrier behind unrelated entries later in the batch.
              if (projected?.purged === true) {
                settleProjection(entry.journalId, 'reject', draftError('CTM_DRAFT_PURGED',
                  'This attachment id was permanently deleted; the proposed mutation was not applied'));
              } else {
                settleProjection(entry.journalId, 'resolve', projected);
              }
            }
            return projected;
          } catch (error) {
            trace('projection-error', {
              journalId: entry.journalId,
              code: error?.code || '',
              message: error?.message || String(error),
            });
            settleProjection(entry.journalId, 'reject', error);
            throw error;
          }
        }, { limit: 20 });
        for (const value of projectedResults.values()) {
          const { entry, projected } = value;
          if (entry.previousWorkingPath && entry.draft?.workingPath
              && !projected?.retainedWorkingPaths?.includes(entry.previousWorkingPath)
              && entry.previousWorkingPath !== entry.draft.workingPath) {
            const previous = path.resolve(entry.previousWorkingPath);
            const relative = path.relative(draftsDir, previous);
            if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
              await fs.promises.unlink(previous).catch(error => {
                if (error?.code !== 'ENOENT') cleanupError = error?.message || String(error);
              });
            }
          }
          if (!entry.resolveOnProjection) {
            settleProjection(entry.journalId, 'resolve', projected);
          }
          // A purge is consumed either as this entry's own purge or
          // as a suppressed `purged:true` replay of a stale record — both permanently invalidate the
          // id in the live registry before any further receipt.
          if (entry.kind === 'terminal-draft-purge' || projected?.purged === true) {
            await forgetPurgedDraft(entry, projected);
          }
        }
        lastError = cleanupError;
        retryDelayMs = 100;
        if (deferralLogged) {
          deferralLogged = false;
          console.warn(`[media-journal] drain recovered (applied=${result.applied}, lagMs=${journal.getStatus().oldestLagMs})`);
        }
        if (result.applied > 0) {
          lastDrainAt = Date.now();
          lastDrainApplied = result.applied;
          if (typeof options.onDrainProgress === 'function') {
            try { options.onDrainProgress(); } catch (_) { /* drain progress hook must never break the drain */ }
          }
        }
        if (!gcFired && process.env.CTM_MEDIA_JOURNAL_GC !== '0') {
          gcFired = true;
          journal.gcConsumedFiles().catch(() => {});
        }
        // An append can commit after journal.reconcile() snapshots an empty
        // queue but before getStatus() computes `remaining`. A schedule callback
        // that fires in that window joins this in-flight reconcile, so this is
        // the only place left to preserve its wakeup. Deferred projector errors
        // throw above and use the bounded retry path; a successful empty pass
        // with backlog therefore always represents newly appended work.
        if (result.remaining > 0) schedule();
        return result;
      } catch (error) {
        lastError = error?.message || String(error);
        // A shed rejection is a deliberate deferral, not a failure: back off to
        // a short fixed interval instead of widening the exponential window
        // that aging escalation has to cover.
        const isShedDeferral = error?.code === 'CTM_LOAD_PRESSURE_DEFERRED';
        if (isShedDeferral) {
          deferredCount += 1;
          lastDeferredAt = Date.now();
          if (!deferralLogged) {
            deferralLogged = true;
            const status = journal.getStatus();
            console.warn(`[media-journal] drain deferred by load pressure (backlog=${status.backlog}, lagMs=${status.oldestLagMs}) — escalating at ${drainEscalateMs}ms`);
          }
        }
        if (!closed && !retryTimer) {
          const delay = isShedDeferral ? drainDeferRetryMs : retryDelayMs;
          retryTimer = setTimeout(() => {
            retryTimer = null;
            schedule();
          }, delay);
          if (retryTimer.unref) retryTimer.unref();
          if (!isShedDeferral) retryDelayMs = Math.min(30_000, retryDelayMs * 2);
        }
        throw error;
      } finally {
        reconcilePromise = null;
      }
    })();
    return reconcilePromise;
  }

  function schedule() {
    if (scheduled || closed) return;
    scheduled = true;
    scheduleReconcile(() => {
      scheduled = false;
      // close() can land between schedule() and this callback (an upload's deferred drain is
      // queued, the response returns, teardown closes the store). Re-check here so a late callback
      // cannot start a drain that writes into the directory its caller is already removing.
      if (closed) return;
      reconcile().catch(() => {});
    });
  }

  async function saveImageUnlocked(input = {}) {
    if (closed) throw new Error('Media store is closed');
    const validated = validateMediaBlob(input);
    // startedAt is taken BEFORE the hash, so hashMs is the hash cost alone and
    // the blob stages are timed independently (they used to be one un-splittable number).
    const startedAt = performance.now();
    const hash = crypto.createHash('sha256').update(validated.buffer).digest('hex');
    const hashMs = Math.round(performance.now() - startedAt);
    const requestId = uploadRequestIdentity(input.requestId);
    const prior = requestId ? dedupe.get(requestId) : null;
    if (prior) {
      if (prior.hash !== hash) {
        const error = new Error('Upload request id was already used for different image content');
        error.code = 'CTM_IMAGE_IDEMPOTENCY_CONFLICT';
        throw error;
      }
      if (input.awaitRow && prior.result.id == null && prior.journalId) {
        const projectedPromise = addProjectionWaiter(prior.journalId);
        schedule();
        const projected = await projectedPromise;
        prior.result = { ...prior.result, id: projected?.imageId ?? prior.result.id };
      }
      return prior.result;
    }
    const storedFilename = `${hash}${imageExtension(input.filename, validated.mime)}`;
    const filePath = path.join(imagesDir, storedFilename);
    const blobStages = { openMs: 0, writeMs: 0, fsyncMs: 0, closeMs: 0, renameMs: 0, dirSyncMs: 0 };
    const wrote = await atomicBlobWrite(filePath, validated.buffer, blobStages);
    const result = {
      id: null,
      filename: storedFilename,
      path: filePath,
      // Exactly these 12 keys — no insertMs (the row insert is no longer on this path, so
      // reporting a zero for it was a hard-coded lie) and blobMs = the sum of the six blob stages.
      _timing: {
        bytes: validated.buffer.length,
        hashMs,
        ...blobStages,
        journalMs: 0,
        blobMs: blobStages.openMs + blobStages.writeMs + blobStages.fsyncMs
          + blobStages.closeMs + blobStages.renameMs + blobStages.dirSyncMs,
        wrote,
        deferred: true,
      },
    };
    const attachmentId = String(input.attachmentId || crypto.randomUUID());
    let appended;
    const tAppend = performance.now();
    try {
      appended = await journal.append({
      v: 1,
      kind: 'image-row',
      attachmentId,
      revision: 1,
      promptId: Number(input.promptId) > 0 ? Number(input.promptId) : null,
      filename: String(input.filename || storedFilename),
      storedFilename,
      mime: validated.mime,
      path: filePath,
      hash,
      requestId,
      result,
      projectionPriority: input.awaitRow ? 'urgent' : 'low',
      });
    } catch (error) {
      error.code = error.code || 'CTM_MEDIA_JOURNAL_UNAVAILABLE';
      throw error;
    }
    // The journal append was previously untimed wall-clock. It is filled in after the
    // append resolves, on the same result object the caller (and the dedupe registry) holds.
    result._timing.journalMs = Math.round(performance.now() - tAppend);
    if (requestId) dedupe.set(requestId, { hash, result, journalId: appended.journalId });
    let projectedPromise = null;
    if (input.awaitRow) {
      projectedPromise = addProjectionWaiter(appended.journalId);
    }
    schedule();
    if (projectedPromise) {
      const projected = await projectedPromise;
      return { ...result, id: projected?.imageId ?? result.id };
    }
    return result;
  }

  async function saveImage(input = {}) {
    const requestId = uploadRequestIdentity(input.requestId);
    if (!requestId) return saveImageUnlocked(input);
    return withDraftLock(`image:${requestId}`, () => saveImageUnlocked({ ...input, requestId }));
  }

  async function ingestBlob(input) {
    const validated = validateImageFile(input.buffer, input.mimeType || 'image/png');
    const hash = crypto.createHash('sha256').update(validated.buffer).digest('hex');
    const storedFilename = `${hash}${imageExtension(input.filename, validated.mime)}`;
    const filePath = path.join(imagesDir, storedFilename);
    await atomicBlobWrite(filePath, validated.buffer);
    return { validated, hash, storedFilename, filePath };
  }

  // Cancel by idempotency key: tombstone the request so a create still in flight (or arriving late) is refused.

  async function flush() {
    while (scheduled) await new Promise(resolve => setImmediate(resolve));
    let result;
    do {
      result = await reconcile();
      if (result.remaining > 0 && result.applied > 0) await new Promise(resolve => setImmediate(resolve));
    } while (result.remaining > 0 && result.applied > 0);
    return result;
  }

  function getStatus() {
    return {
      enabled: true,
      journal: journal.getStatus(),
      reconciling: !!reconcilePromise,
      lastError,
      deferredCount,
      lastDeferredAt,
      lastDrainAt,
      lastDrainApplied,
      escalated,
    };
  }

  async function close() {
    closed = true;
    rejectProjectionWaiters(draftError('CTM_MEDIA_STORE_CLOSED', 'Media store is closed'));
    if (retryTimer) clearTimeout(retryTimer);
    // `closed` above stops any NEW drain. A drain already running is NOT awaited here: its projector
    // may be held indefinitely (media-journal-projection: close() must reject a waiter whose
    // projection is still held). journal.close() is the write barrier instead -- it awaits a cursor
    // write already issued, and a closed journal issues no more.
    await journal.close();
  }

  schedule();
  return {
    saveImage,
    createDraft,
    cancelDraftRequest,
    applyDraft,
    purgeDraft,
    setDraftState,
    completeDraftDelivery,
    beginDraftDelivery,
    listDrafts,
    getDraftInternal,
    getDraftContent,
    reconcileStaleDrafts,
    orphanSessionDrafts,
    isSessionRetiring,
    reopenSessionDrafts,
    notePurgedAttachmentIds,
    draftRegistrySnapshot,
    getDraftVersionConflicts,
    normalizeOwnerLineage,
    reconcile,
    flush,
    getStatus,
    close,
  };
}

module.exports = { createMediaStore };
