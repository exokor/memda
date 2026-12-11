'use strict';

// One owner for draft identity, lifecycle allocation, retirement, recovery and purge receipts.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { canonicalDraftDiff, legacyDraftStateVersion, readDraftStateVersion } = require('./terminal-draft-lifecycle');
const { createMediaDraftFileCleanup } = require('./media-draft-file-cleanup');
const { draftRequestKey, validateDraftRequestSessionId } = require('./terminal-draft-request-cancellations');
const { withTimeout } = require('./concurrency-pool');

// Measurement scaffolding for "image upload to a REMOTE session is slow": ONE `[img-draft] create`
// line per draft create names which awaited stage holds the time. `admitMs` is the synchronous
// pre-callback path (validateDraftRequestSessionId + mutationCall's retirement-fence/tracking),
// `lockWaitMs` the per-request-key serialization wait, and `ownerMs`/`cancelCheckMs` are the two
// awaits that reach the DB-owner worker / core.db (see the call sites in createDraft /
// createDraftUnlocked); `ingestMs`/`workingWriteMs`/`journalMs` are filesystem work. Style mirrors
// the `[img-upload]` line in lib/api/session-images.js. Only an 8-char session id prefix is logged —
// never a path, filename or digest.
let _imgDraftLog = (line) => console.log(line);

/** Test seam: capture the `[img-draft]` lines. A non-function restores console.log. */
function _setImgDraftLogForTests(fn) {
  _imgDraftLog = typeof fn === 'function' ? fn : (line) => console.log(line);
}

function _logDraftCreate(sessionId, timing) {
  try {
    const ms = (value) => Math.max(0, Math.round(Number(value) || 0));
    _imgDraftLog(`[img-draft] create session=${String(sessionId).slice(0, 8)} bytes=${Math.max(0, Number(timing.bytes) || 0)}`
      + ` admitMs=${ms(timing.admitMs)} lockWaitMs=${ms(timing.lockWaitMs)} ownerMs=${ms(timing.ownerMs)}`
      + ` cancelCheckMs=${ms(timing.cancelCheckMs)} ingestMs=${ms(timing.ingestMs)} workingWriteMs=${ms(timing.workingWriteMs)}`
      + ` journalMs=${ms(timing.journalMs)} totalMs=${ms(timing.totalMs)} dedup=${timing.dedup ? 1 : 0}`);
  } catch {
    /* expected: a logging fault must never fail the draft it describes */
  }
}

// ONE `[img-draft] state` line per state op — the state twin of the create
// line above, with the same guard (a throwing logger never fails the op it describes). `op` is the
// TARGET state name; `journalMs` is the fsync'd append; `projectionWaitMs` is the optional await of
// the SQL projection (non-zero only while a caller still passes `awaitProjection`); `totalMs` is
// the whole op including the ownership check. The state name is reported only when it is one of the
// closed lifecycle names — a rejected/unknown state logs `invalid` — so a hostile string can never
// forge a second line (the value is never echoed raw). Only the 8-char session id prefix is logged.
const _DRAFT_STATE_NAMES = new Set(['ready', 'delivery_pending', 'attached', 'unconfirmed', 'failed', 'frozen', 'submitted', 'orphaned']);

function _logDraftState(sessionId, timing) {
  try {
    const ms = (value) => Math.max(0, Math.round(Number(value) || 0));
    const op = _DRAFT_STATE_NAMES.has(timing.op) ? timing.op : 'invalid';
    _imgDraftLog(`[img-draft] state session=${String(sessionId || '').slice(0, 8)} op=${op}`
      + ` journalMs=${ms(timing.journalMs)} projectionWaitMs=${ms(timing.projectionWaitMs)} totalMs=${ms(timing.totalMs)}`);
  } catch {
    /* expected: a logging fault must never fail the op it describes */
  }
}

// The ONLY way past the retirement fence is this module-private
// authority token. It is a Symbol, so a JSON/HTTP payload can never produce it — the previous
// `input.allowRetiring` string flag was reachable from public input and had to be removed.
const RETIREMENT_AUTHORITY = Symbol('ctm-media-store-retirement-authority');

// Bounded read-your-write join for the request-id cancellation: a stalled projector must never hold a
// user-initiated DELETE open, and a MISSED join is not fatal — the cancellation names the draft from memory.
const DRAFT_PROJECTION_JOIN_MS = 2_000;

// Held OUTSIDE createMediaDraftOwner for the same reason the retirement fence is: the store factory has an
// own-lines budget. Resolves true once this draft's pending create projection commits, false when it did
// not commit in time (or its projection failed/was shed, or the store closed — all of which settle/reject
// the waiter and are REPORTED, never thrown at the caller).
async function joinDraftProjection({ pending, addProjectionWaiter, schedule, trace, timeoutMs, attachmentId }) {
  const projected = addProjectionWaiter(pending.journalId);
  schedule();
  trace('draft-projection-join', { attachmentId, journalId: pending.journalId });
  // Bounded by the shared timer helper (lib/concurrency-pool `withTimeout`) rather than a private timer:
  // the join adds no recovery-timer surface and never holds a user-initiated DELETE open.
  const joined = await withTimeout(projected.then(() => true, () => false), timeoutMs, false);
  if (!joined) trace('draft-projection-join-missed', { attachmentId, journalId: pending.journalId });
  return joined;
}

function boundedJoinMs(configured) {
  const value = Number(configured);
  // Strictly positive: lib/concurrency-pool `withTimeout` does not race at 0/negative, so a non-positive
  // ceiling would degrade the join to an unbounded wait.
  return Number.isFinite(value) && value > 0 ? value : DRAFT_PROJECTION_JOIN_MS;
}

// A missed join must never answer "cancelled" over a draft this store still holds: name it from memory
// (the orphan/purge path is journal-based, so it needs no committed row), never a purge-less acknowledgement.
function cancellationVerdict(verdict, heldDraft, trace) {
  if (!heldDraft || verdict?.dispatchCancelled !== true || verdict.draft) return verdict;
  trace('cancel-draft-answered-from-memory', { attachmentId: heldDraft.attachmentId });
  return { ...verdict, draft: heldDraft };
}

// The session-retirement
// fence, held OUTSIDE createMediaDraftOwner so the store factory stays inside its own-lines budget.
// One instance per media store; it owns the fence and the in-flight retirement registry.
//   * Sessions whose drafts are being retired. New deliveries/mutations for a retiring
//     session are fenced; the fence is retained (evidence) when orphaning fails. It covers one RUN:
//     `reopen` lowers it when a new run of the id commits.
//   * `track` keeps the retirement promise reachable for its whole duration, so `reopen` can join it
//     before lowering the fence (ordering: fence -> drain -> orphan -> projection is never cut
//     short by a revival that starts mid-retirement).
function createSessionRetirementFence(draftError) {
  const retiringSessions = new Set();
  // sessionId -> in-flight orphanSessionDrafts promise; reopen joins it first (ordering kept).
  const retirementsInFlight = new Map();

  function raise(sessionId) {
    retiringSessions.add(String(sessionId || ''));
  }

  function has(sessionId) {
    return retiringSessions.has(String(sessionId || ''));
  }

  function assertNotRetiring(sessionId) {
    if (retiringSessions.has(String(sessionId || ''))) {
      throw draftError('CTM_DRAFT_SESSION_RETIRING',
        'Image drafts for this session are being retired; new deliveries are fenced');
    }
  }

  // The retirement fence applies to every PUBLIC entry point. Only the store's own retirement
  // sequence (which passes the module-private Symbol) may run while its session is fenced.
  function assertNotRetiringFor(input) {
    if (input && input[RETIREMENT_AUTHORITY] === true) return;
    assertNotRetiring(input?.sessionId);
  }

  // Register this run's retirement for the id and unregister it in `finally` — but only if this run
  // is still the one registered: a later retirement that overwrote the entry owns the cleanup.
  async function track(sessionId, retirement) {
    const id = String(sessionId || '');
    retirementsInFlight.set(id, retirement);
    try {
      return await retirement;
    } finally {
      if (retirementsInFlight.get(id) === retirement) retirementsInFlight.delete(id);
    }
  }

  // A NEW run of a session id ends the fence raised for the run being retired. Reopen joins any
  // retirement still in flight for the id first (so a revival can never observe a half-retired
  // session), then lowers the fence. A retirement that FAILED is reported, never rethrown: the caller
  // records the outcome instead of losing the frame.
  async function reopen(sessionId) {
    const id = String(sessionId || '');
    const pending = retirementsInFlight.get(id);
    let waitedForRetirement = false;
    let retirementFailed = false;
    if (pending) {
      waitedForRetirement = true;
      try {
        await pending;
      } catch {
        // expected: a retirement whose projection failed retains its fence (evidence) and reports
        // failure to its own caller; reopen still resolves so the revived run is never blocked by it.
        retirementFailed = true;
      }
    }
    const reopened = retiringSessions.delete(id);
    return { sessionId: id, reopened, waitedForRetirement, retirementFailed };
  }

  return { raise, has, assertNotRetiring, assertNotRetiringFor, track, reopen };
}

function createMediaDraftOwner(deps) {
  function publicDraft(item) {
    if (!item) return null;
    return {
      attachmentId: item.attachmentId,
      sessionId: item.sessionId,
      ownerHostId: item.ownerHostId,
      provider: item.provider || '',
      mode: item.mode === 'path' ? 'path' : 'token',
      ordinal: Number(item.ordinal || 0),
      // The
      // durable lifecycle version and the DISTINCT observed acknowledgement fields. The observed
      // ordinal/label are never inferred from the legacy staging ordinal above; a record that never
      // received real scanner evidence exposes null/''.
      stateVersion: legacyDraftStateVersion(item.stateVersion),
      providerOrdinal: item.providerOrdinal == null ? null : Number(item.providerOrdinal),
      providerLabel: String(item.providerLabel || ''),
      submittedInputId: String(item.submittedInputId || ''),
      revision: Number(item.revision || 0),
      etag: `"terminal-draft-${item.attachmentId}-${item.revision}"`,
      state: item.state,
      clientRequestId: item.clientRequestId || '',
      deliveryAttemptId: item.deliveryAttemptId || '',
      stateReason: item.stateReason || '',
      deliveryConfirmed: !!item.deliveryConfirmedAt,
      deliveryConfirmedAt: item.deliveryConfirmedAt || '',
      legacyUnconfirmed: item.mode !== 'path' && item.state === 'attached' && !item.deliveryConfirmedAt,
      mimeType: item.mimeType,
      previewUrl: `/api/sessions/${encodeURIComponent(item.sessionId)}/image-drafts/${encodeURIComponent(item.attachmentId)}/content?v=${item.revision}`,
      editable: String(item.provider || '').toLowerCase() === 'codex'
        && !['frozen', 'submitted', 'orphaned'].includes(item.state),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  // The single version allocator. Called inside the existing per-attachment serialization
  // with the current canonical record, immediately before journal.append. Bounds/integer validation
  // precedes the append, so an invalid or overflowing version can never reach the journal or a
  // mutation receipt. The canonical comparator and version reader are shared with the SQL projector
  // (lib/media-journal.js) so both lanes decide "same record" and "newer record" identically.
  function stampDraftMutation(before, next) {
    if (!before) return { ...next, stateVersion: 1 };
    const current = readDraftStateVersion(before.stateVersion, 'image draft lifecycle version');
    if (canonicalDraftDiff(before, next).length === 0) return before;
    if (current.version >= Number.MAX_SAFE_INTEGER) {
      throw draftError('CTM_DRAFT_STATE_VERSION_OVERFLOW', 'Image draft lifecycle version would overflow');
    }
    return { ...next, stateVersion: current.version + 1 };
  }

  const { options, journal, assertDraftOwner, assertOpen, cancellationOwner, draftsDir, imagesDir, ingestBlob, atomicReplace, imageExtension, withDraftLock, addProjectionWaiter, schedule, trace, draftError } = deps;
  const drafts = new Map();
  const draftRequests = new Map();
  const committedDraftVersions = new Map();
  // Permanent attachment deletion. Any id with an applied terminal-draft-purge marker
  // is excluded from every merge/recovery path, BEFORE rememberDraft runs, and cannot be recreated.
  const purgedDrafts = new Set();
  // The session-retirement fence lives in its own module-level holder (see
  // createSessionRetirementFence). Every fence reference below goes through it; the two asserts are
  // bound here so every existing call site keeps its shape.
  const retirementFence = createSessionRetirementFence(draftError);
  const { assertNotRetiring, assertNotRetiringFor } = retirementFence;
  // Session mutations that are already past the fence. Retirement DRAINS these before
  // snapshotting, so a create admitted just before the fence can never commit a fresh 'ready' draft
  // after the retirement acknowledgement.
  const sessionInflight = new Map();
  // Equal-explicit-version canonical conflicts, diagnosed with the
  // SAME complete projection the SQL projector compares. Bounded; exposed via getStatus/diagnostics.
  const draftVersionConflicts = [];

  const { forgetPurgedDraft } = createMediaDraftFileCleanup({
    drafts, draftRequests, draftsDir, imagesDir, purgedDrafts,
    // One tombstone implementation for every path.
    onPurgedAttachment: attachmentId => purgeDraftFromRegistry(attachmentId),
  });

  function draftIdentity(value, label, optional = false) {
    const normalized = String(value || '').trim();
    if (!normalized && optional) return '';
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(normalized)) {
      throw draftError('CTM_DRAFT_IDENTITY_INVALID', `${label} is invalid`);
    }
    return normalized;
  }

  function trackSessionMutation(sessionId, promise) {
    const key = String(sessionId || '');
    let inflight = sessionInflight.get(key);
    if (!inflight) { inflight = new Set(); sessionInflight.set(key, inflight); }
    const settled = promise.then(() => {}, () => {});
    inflight.add(settled);
    settled.then(() => {
      inflight.delete(settled);
      if (!inflight.size) sessionInflight.delete(key);
    });
  }

  // Drain every mutation already admitted for a session. The fence is set before this runs, so the
  // set only shrinks; the loop also picks up a mutation admitted in the same tick as the fence.
  async function drainSessionMutations(sessionId) {
    const key = String(sessionId || '');
    while (sessionInflight.get(key)?.size) {
      await Promise.all([...sessionInflight.get(key)]);
    }
  }

  // The fence is applied at the public entry point (before the per-attachment lock, so
  // a fenced mutation is refused fast instead of queuing behind the in-flight orphaning) and always
  // rejects asynchronously, matching the promise-shaped contract of every other mutation failure.
  // Every admitted mutation is ALSO tracked so retirement can drain it.
  function mutationCall(input, run) {
    try {
      assertNotRetiringFor(input);
    } catch (error) {
      return Promise.reject(error);
    }
    let result;
    try {
      result = run();
    } catch (error) {
      return Promise.reject(error);
    }
    const promise = Promise.resolve(result);
    trackSessionMutation(input?.sessionId, promise);
    return promise;
  }

  function assertNotPurged(attachmentId) {
    const key = String(attachmentId || '');
    if (key && purgedDrafts.has(key)) {
      throw draftError('CTM_DRAFT_PURGED', 'This attachment id was permanently deleted and cannot be reused');
    }
  }

  // The ONE permanent-deletion consumer, shared by the boot/receipt
  // path (`notePurgedAttachmentIds`) and the projector path. Tombstoning is synchronous and
  // unconditional — drop the registry row and every request-key alias for the id.
  function purgeDraftFromRegistry(attachmentId) {
    const key = String(attachmentId || '').trim();
    if (!key) return;
    purgedDrafts.add(key);
    drafts.delete(key);
    committedDraftVersions.delete(key);
    for (const [requestKey, entry] of [...draftRequests]) {
      if (String(entry?.attachmentId || '') === key) draftRequests.delete(requestKey);
    }
  }

  // The ONE registry-assignment boundary. A permanent-delete
  // tombstone wins over any in-flight mutation, so an edit that awaited blob/file work across a
  // deletion can never put the row back.
  function publishDraft(item) {
    assertNotPurged(item?.attachmentId);
    drafts.set(String(item.attachmentId), item);
    return item;
  }

  // An equal EXPLICIT lifecycle version whose canonical content
  // differs is a protocol diagnostic, not a silent drop and never timestamp arbitration. The
  // diagnosis is computed with the SAME complete canonical projection the SQL projector uses.
  function recordDraftVersionConflict(current, candidate, fields) {
    const conflict = {
      attachmentId: String(candidate.attachmentId),
      stateVersion: readDraftStateVersion(candidate.stateVersion, 'draft stateVersion').version,
      fields,
      incoming: candidate,
      current,
    };
    draftVersionConflicts.push(conflict);
    if (draftVersionConflicts.length > 50) draftVersionConflicts.shift();
    if (typeof options.onDraftVersionConflict === 'function') {
      try { options.onDraftVersionConflict(conflict); }
      catch (error) { console.warn('[media-store] draft conflict callback failed:', error?.code || 'unknown'); }
    }
    console.warn(`[media-store] draft lifecycle version conflict ${conflict.attachmentId}@v${conflict.stateVersion}: `
      + `differing canonical fields: ${fields.join(', ')}`);
  }

  function rememberDraft(candidate, preferOnTimestampTie = false) {
    if (!candidate?.attachmentId) return;
    const key = String(candidate.attachmentId);
    if (purgedDrafts.has(key)) return;
    const current = drafts.get(key);
    if (current) {
      const candidateVersion = readDraftStateVersion(candidate.stateVersion, 'draft stateVersion').version;
      const currentVersion = readDraftStateVersion(current.stateVersion, 'draft stateVersion').version;
      // The HIGHER lifecycle version is adopted immediately, independently of content
      // revision, timestamp and provider rank.
      if (candidateVersion > currentVersion) { publishDraft(candidate); return; }
      if (candidateVersion < currentVersion) return;
      if (candidateVersion > 0) {
        // Same explicit version: identical canonical content is an idempotent replay; different
        // canonical content is diagnosed (never ignored, never arbitrated).
        const fields = canonicalDraftDiff(current, candidate);
        if (fields.length) recordDraftVersionConflict(current, candidate, fields);
        return;
      }
    }
    // The legacy revision/timestamp lane is used ONLY when BOTH records normalize to legacy version
    // 0 (neither was ever versioned).
    const candidateRevision = Number(candidate.revision || 0);
    const currentRevision = Number(current?.revision || 0);
    const candidateUpdatedAt = Date.parse(candidate.updatedAt || candidate.createdAt || 0) || 0;
    const currentUpdatedAt = Date.parse(current?.updatedAt || current?.createdAt || 0) || 0;
    if (!current || candidateRevision > currentRevision
        || (candidateRevision === currentRevision && (candidateUpdatedAt > currentUpdatedAt
          || (candidateUpdatedAt === currentUpdatedAt && preferOnTimestampTie)))) {
      publishDraft(candidate);
    }
  }

  // The durable journal is the retry barrier. Memory publication allocates the version,
  // but cannot certify SQL commit. Failed records remain pending and can be joined again.
  function pendingDraftProjection(item) {
    if (!item) return null;
    const version = readDraftStateVersion(item.stateVersion).version;
    if ((committedDraftVersions.get(item.attachmentId) ?? -1) >= version) return null;
    return journal.pendingEntries().find(entry => entry.draft?.attachmentId === item.attachmentId
      && readDraftStateVersion(entry.draft.stateVersion).version === version
      && String(entry.draft.deliveryAttemptId || '') === String(item.deliveryAttemptId || '')) || null;
  }

  async function awaitDraftProjection(item) {
    const pending = pendingDraftProjection(item);
    if (!pending) return;
    const projected = addProjectionWaiter(pending.journalId);
    schedule();
    await projected;
  }

  function joinPendingDraftProjection(item) {
    const pending = pendingDraftProjection(item);
    if (!pending) return true;
    // `options.trace` (when a caller supplies one) carries the join-entered signal for observability/tests.
    return joinDraftProjection({ pending, addProjectionWaiter, schedule, attachmentId: item.attachmentId,
      trace: typeof options.trace === 'function' ? options.trace : trace,
      timeoutMs: boundedJoinMs(options.draftProjectionJoinMs) });
  }

  async function createDraftUnlocked(input = {}, timing = null) {
    assertOpen();
    const sessionId = String(input.sessionId || '');
    assertNotRetiring(sessionId);
    const tOwner = performance.now();
    const ownerHostId = String(await assertDraftOwner(sessionId) || 'local');
    if (timing) timing.ownerMs = performance.now() - tOwner;
    const requestId = draftIdentity(input.requestId, 'Client request id', true);
    const requestKey = requestId ? draftRequestKey(sessionId, requestId) : '';
    const tCancel = performance.now();
    if (requestId && await cancellationOwner.isCancelled(sessionId, requestId)) {
      if (timing) timing.cancelCheckMs = performance.now() - tCancel;
      throw draftError('CTM_DRAFT_REQUEST_CANCELLED', 'The client cancelled this upload');
    }
    if (timing) timing.cancelCheckMs = performance.now() - tCancel;
    // Explicit reuse of a permanently deleted attachment id is rejected before any blob is written.
    if (input.attachmentId) assertNotPurged(draftIdentity(input.attachmentId, 'Attachment id'));
    const tIngest = performance.now();
    const blob = await ingestBlob(input);
    if (timing) timing.ingestMs = performance.now() - tIngest;
    const prior = requestKey ? draftRequests.get(requestKey) : null;
    if (prior) {
      assertNotPurged(prior.attachmentId);
      const current = drafts.get(prior.attachmentId);
      const mode = input.mode === 'path' ? 'path' : 'token';
      if (prior.hash !== blob.hash || String(current?.provider || '') !== String(input.provider || '')
          || String(current?.mode || 'token') !== mode) {
        throw draftError('CTM_DRAFT_IDEMPOTENCY_CONFLICT', 'Client request id was already used for different image content');
      }
      if (timing) timing.dedup = 1;
      return publicDraft(current);
    }
    const attachmentId = draftIdentity(input.attachmentId || crypto.randomUUID(), 'Attachment id');
    assertNotPurged(attachmentId);
    const extension = imageExtension(input.filename, blob.validated.mime);
    const workingPath = path.join(draftsDir, `${attachmentId}-r1${extension}`);
    const tWorkingWrite = performance.now();
    await atomicReplace(workingPath, blob.validated.buffer);
    if (timing) timing.workingWriteMs = performance.now() - tWorkingWrite;
    // Re-check the retirement fence AFTER the asynchronous owner /
    // cancellation / blob / file work and immediately before the commit. A session that started
    // retiring while this create was in flight must never append a fresh 'ready' draft after the
    // retirement acknowledgement.
    assertNotRetiring(sessionId);
    assertNotPurged(attachmentId);
    const timestamp = new Date().toISOString();
    // A new creation starts at lifecycle version 1.
    const item = stampDraftMutation(null, {
      attachmentId,
      sessionId,
      ownerHostId,
      provider: String(input.provider || ''),
      mode: input.mode === 'path' ? 'path' : 'token',
      ordinal: Number(input.ordinal || 0),
      providerOrdinal: null,
      providerLabel: '',
      revision: 1,
      state: 'ready',
      clientRequestId: requestId,
      deliveryAttemptId: '',
      stateReason: '',
      deliveryConfirmedAt: '',
      submittedInputId: '',
      mimeType: blob.validated.mime,
      workingPath,
      currentFilename: blob.storedFilename,
      currentPath: blob.filePath,
      currentHash: blob.hash,
      clientRequestHash: blob.hash,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const tJournal = performance.now();
    await journal.append({
      v: 1, kind: 'terminal-draft-create', attachmentId, revision: 1,
      requestId, hash: blob.hash, draft: item,
    });
    if (timing) timing.journalMs = performance.now() - tJournal;
    publishDraft(item);
    if (requestKey) draftRequests.set(requestKey, { hash: blob.hash, attachmentId });
    schedule();
    return publicDraft(item);
  }

  async function createDraft(input = {}) {
    const sessionId = validateDraftRequestSessionId(input.sessionId);
    const requestId = String(input.requestId || '').trim();
    const timing = {
      t0: performance.now(),
      bytes: Number(input.buffer?.length || input.buffer?.byteLength || 0),
      admitMs: 0, lockWaitMs: 0, ownerMs: 0, cancelCheckMs: 0, ingestMs: 0, workingWriteMs: 0, journalMs: 0, dedup: 0,
    };
    // `admittedAt` stays 0 when mutationCall refuses the create synchronously at the retirement
    // fence/assert, so admitMs records "time to reach the callback" only for a real admission.
    let admittedAt = 0;
    // mutationCall applies the retirement fence BEFORE the per-attachment lock (so a
    // fenced mutation is refused fast instead of queuing behind the in-flight orphaning) and
    // registers the admitted mutation so retirement can drain it.
    const promise = mutationCall({ sessionId }, () => {
      admittedAt = performance.now();
      const lockStart = admittedAt;
      return withDraftLock(
        draftRequestKey(sessionId, requestId || crypto.randomUUID()),
        () => {
          timing.lockWaitMs = performance.now() - lockStart;
          return createDraftUnlocked(input, timing);
        },
      );
    });
    const settle = () => {
      timing.admitMs = admittedAt ? admittedAt - timing.t0 : 0;
      timing.totalMs = performance.now() - timing.t0;
      _logDraftCreate(sessionId, timing);
    };
    return promise.then(
      (result) => { settle(); return result; },
      (error) => { settle(); throw error; },
    );
  }

  async function cancelDraftRequest(input = {}) {
    const sessionId = validateDraftRequestSessionId(input.sessionId);
    const requestId = draftIdentity(input.requestId, 'Client request id');
    return mutationCall({ sessionId }, () => withDraftLock(draftRequestKey(sessionId, requestId), async () => {
      await cancellationOwner.cancel({ sessionId, requestId });
      const key = draftRequestKey(sessionId, requestId);
      const prior = draftRequests.get(key);
      const current = prior ? drafts.get(prior.attachmentId) : null;
      if (input.awaitDispatchDecision) {
        if (typeof options.cancelDraftDispatch !== 'function') {
          throw draftError('CTM_DRAFT_ADMISSION_UNAVAILABLE', 'Draft dispatch cancellation authority is unavailable');
        }
        // Read-your-write (nightly: `200` + `dispatchCancelled === true` IS the cleanup acknowledgement): the verdict reads the
        // COMMITTED terminal_draft_images row, while createDraftUnlocked only SCHEDULES its projection.
        if (current) await joinPendingDraftProjection(current);
        return cancellationVerdict(await options.cancelDraftDispatch(sessionId, requestId),
          current ? publicDraft(current) : null, trace);
      }
      return current ? publicDraft(current) : null;
    }));
  }

  function internalDraft(sessionId, attachmentId) {
    const item = drafts.get(String(attachmentId));
    if (!item || String(item.sessionId) !== String(sessionId)) return null;
    return item;
  }

  // A MUTATION's read boundary. When the row is gone because a
  // permanent deletion won the race (rather than the caller addressing a bad id) the answer is the
  // classified CTM_DRAFT_PURGED, not NOT_FOUND — the difference matters to the client, which must
  // stop retrying a deleted attachment instead of treating it as a transient miss.
  function requireDraft(sessionId, attachmentId) {
    const item = internalDraft(sessionId, attachmentId);
    if (!item) {
      assertNotPurged(attachmentId);
      throw draftError('CTM_DRAFT_NOT_FOUND', 'Image draft not found');
    }
    return item;
  }

  async function getDraftInternal(sessionId, attachmentId) {
    await assertDraftOwner(sessionId);
    const item = internalDraft(sessionId, attachmentId);
    if (!item) return null;
    const resolved = path.resolve(item.workingPath);
    const relative = path.relative(draftsDir, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw draftError('CTM_DRAFT_PATH_INVALID', 'Draft working path escaped its managed root');
    }
    const currentPath = path.resolve(item.currentPath || path.join(imagesDir, item.currentFilename || ''));
    const currentRelative = path.relative(imagesDir, currentPath);
    if (currentRelative.startsWith('..') || path.isAbsolute(currentRelative)) {
      throw draftError('CTM_DRAFT_PATH_INVALID', 'Draft image path escaped its managed root');
    }
    // submittedInputId, filename, and contentHash aren't part of publicDraft()'s
    // client-facing shape, but db.js's session-image-refs secure resolver
    // (recordSessionImageRefsOnHandle -> _secureDraftImageForReference) needs all
    // three -- submittedInputId to verify a frozen draft belongs to THIS submission,
    // and filename/contentHash to populate the images-table-shaped row it hands back
    // for symlinking -- see the mediaDrafts bridge in api-prompts.js's
    // handleSessionImageRefs. Before this fix those two always fell back to '' there
    // because this internal lookup never surfaced them.
    return {
      ...publicDraft(item),
      workingPath: resolved,
      currentPath,
      submittedInputId: item.submittedInputId || '',
      filename: item.currentFilename || path.basename(currentPath),
      contentHash: item.currentHash || '',
    };
  }

  async function listDrafts(sessionId) {
    await assertDraftOwner(sessionId);
    return [...drafts.values()]
      .filter(item => String(item.sessionId) === String(sessionId) && !['orphaned', 'submitted'].includes(item.state))
      // The delivery reconciler treats this list as
      // already ordinal-ordered (lib/image-delivery-reconciler.js: "deliveries stay
      // serialized in ordinal order... drafts is already ordinal-ordered by the store") and
      // pastes strictly in list order. Sorting by createdAt (server-side draft-row creation
      // time) used to be equivalent to ordinal order ONLY because uploads were serialized
      // client-side -- with parallel batch uploads, concurrent POST /image-drafts
      // requests can complete (and so create their rows) in a different order than the
      // client assigned providerOrdinal at STAGING time, which silently scrambled delivery
      // order for any batch whose uploads didn't finish in submission order. `ordinal` (0 for
      // legacy/non-terminal callers that never pass one) is now the primary sort key;
      // createdAt + attachmentId remain the tiebreaker for equal/absent ordinals so existing
      // non-ordinal callers are unaffected.
      .sort((a, b) => (Number(a.ordinal || 0) - Number(b.ordinal || 0))
        || String(a.createdAt).localeCompare(String(b.createdAt))
        || a.attachmentId.localeCompare(b.attachmentId))
      .map(publicDraft);
  }

  async function getDraftContent(sessionId, attachmentId) {
    await assertDraftOwner(sessionId);
    const item = internalDraft(sessionId, attachmentId);
    if (!item) return null;
    const resolved = path.resolve(item.workingPath);
    const relative = path.relative(draftsDir, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw draftError('CTM_DRAFT_PATH_INVALID', 'Draft working path escaped its managed root');
    }
    return { buffer: await fs.promises.readFile(resolved), mimeType: item.mimeType, etag: publicDraft(item).etag };
  }

  async function applyDraftUnlocked(input = {}) {
    assertOpen();
    await assertDraftOwner(input.sessionId);
    assertNotRetiring(input.sessionId);
    const item = requireDraft(input.sessionId, input.attachmentId);
    assertNotPurged(item.attachmentId);
    const current = publicDraft(item);
    if (Number(input.expectedRevision) !== item.revision) {
      throw draftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client', current);
    }
    if (['frozen', 'submitted', 'orphaned'].includes(item.state)) {
      throw draftError('CTM_DRAFT_FROZEN', 'Image draft can no longer be edited');
    }
    const blob = await ingestBlob(input);
    const nextRevision = item.revision + 1;
    const extension = imageExtension(input.filename, blob.validated.mime);
    const workingPath = path.join(draftsDir, `${item.attachmentId}-r${nextRevision}${extension}`);
    await atomicReplace(workingPath, blob.validated.buffer);
    assertNotRetiring(input.sessionId);
    const next = stampDraftMutation(item, {
      ...item,
      revision: nextRevision,
      mimeType: blob.validated.mime,
      workingPath,
      currentFilename: blob.storedFilename,
      currentPath: blob.filePath,
      currentHash: blob.hash,
      updatedAt: new Date().toISOString(),
    });
    // The permanent-delete tombstone is re-checked after the blob
    // and file work and before BOTH the append and the registry assignment below.
    assertNotPurged(next.attachmentId);
    await journal.append({
      v: 1, kind: 'terminal-draft-apply', attachmentId: next.attachmentId,
      revision: next.revision, hash: next.currentHash,
      previousWorkingPath: item.workingPath,
      draft: next,
    });
    publishDraft(next);
    schedule();
    return publicDraft(next);
  }

  function applyDraft(input = {}) {
    return mutationCall(input, () => withDraftLock(input.attachmentId, () => applyDraftUnlocked(input)));
  }

  async function setDraftStateUnlocked(input = {}, timing = null) {
    if (!timing) {
      // One `[img-draft] state` line per op, from a `finally` so a rejected op is measured
      // too; only this recursive call passes the timing bag.
      const startedAt = performance.now();
      const measured = { op: input.state, journalMs: 0, projectionWaitMs: 0, totalMs: 0 };
      try {
        return await setDraftStateUnlocked(input, measured);
      } finally {
        measured.totalMs = performance.now() - startedAt;
        _logDraftState(input.sessionId, measured);
      }
    }
    assertOpen();
    trace('state-owner-start', { attachmentId: input.attachmentId, state: input.state });
    await assertDraftOwner(input.sessionId);
    trace('state-owner-finish', { attachmentId: input.attachmentId, state: input.state });
    assertNotRetiringFor(input);
    const item = requireDraft(input.sessionId, input.attachmentId);
    assertNotPurged(item.attachmentId);
    if (!_DRAFT_STATE_NAMES.has(input.state)) throw new TypeError('Invalid terminal draft state');
    if (input.expectedRevision && Number(input.expectedRevision) !== item.revision) {
      throw draftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client', publicDraft(item));
    }
    const next = stampDraftMutation(item, {
      ...item,
      state: input.state,
      // `''` still
      // means "keep the current id" (unchanged default); the explicit clearSubmittedInputId
      // flag is the ONLY way to drop a submittedInputId, and it exists for the stale-draft
      // recovery that returns a frozen draft to attached.
      submittedInputId: input.clearSubmittedInputId === true ? '' : String(input.submittedInputId || item.submittedInputId || ''),
      deliveryAttemptId: String(input.attemptId || item.deliveryAttemptId || ''),
      stateReason: String(input.reason || (input.state === 'ready' ? '' : item.stateReason || '')),
      updatedAt: new Date().toISOString(),
    });
    // An idempotent no-op keeps its version and appends nothing.
    if (next === item) {
      if (input.awaitProjection) await awaitDraftProjection(item);
      return publicDraft(item);
    }
    // The fence is re-checked after every asynchronous step and
    // immediately before the commit.
    assertNotRetiringFor(input);
    assertNotPurged(next.attachmentId);
    const appendStartedAt = performance.now();
    const appended = await journal.append({
      v: 1, kind: 'terminal-draft-state', attachmentId: next.attachmentId,
      revision: next.revision, state: next.state, draft: next,
      // Projection PRIORITY is now independent of AWAITING the projection. Freeze
      // passes `projectionPriority: 'urgent'` so its projection is enqueued ahead of the image-refs
      // read on the same FIFO lane, yet the op still returns as soon as the journal is durable —
      // image-refs validates against the IN-MEMORY store, published just below. Only an explicit
      // `awaitProjection` (purge, retirement orphaning) registers a waiter and blocks on the commit.
      projectionPriority: input.projectionPriority === 'urgent' || input.awaitProjection ? 'urgent' : 'low',
      resolveOnProjection: Boolean(input.awaitProjection),
    });
    timing.journalMs = performance.now() - appendStartedAt;
    const projectedPromise = input.awaitProjection
      ? addProjectionWaiter(appended.journalId)
      : null;
    trace('state-appended', {
      journalId: appended.journalId,
      attachmentId: input.attachmentId,
      state: input.state,
      awaitProjection: Boolean(projectedPromise),
    });
    publishDraft(next);
    schedule();
    if (projectedPromise) {
      const waitStartedAt = performance.now();
      await projectedPromise;
      timing.projectionWaitMs = performance.now() - waitStartedAt;
    }
    return publicDraft(next);
  }

  function setDraftState(input = {}) {
    return mutationCall(input, () => withDraftLock(input.attachmentId, () => setDraftStateUnlocked(input)));
  }

  async function purgeDraftUnlocked(input = {}) {
    assertOpen();
    await assertDraftOwner(input.sessionId);
    assertNotRetiring(input.sessionId);
    const item = internalDraft(input.sessionId, input.attachmentId);
    if (!item) return { deleted: false };
    if (item.state !== 'orphaned') {
      throw draftError('CTM_DRAFT_PURGE_STATE', 'Only orphaned image drafts can be purged immediately');
    }
    if (input.expectedRevision && Number(input.expectedRevision) !== item.revision) {
      throw draftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client', publicDraft(item));
    }
    assertNotPurged(item.attachmentId);
    const appended = await journal.append({
      v: 1,
      kind: 'terminal-draft-purge',
      attachmentId: item.attachmentId,
      revision: item.revision,
      draft: item,
      projectionPriority: 'urgent',
      resolveOnProjection: true,
    });
    const projectedPromise = addProjectionWaiter(appended.journalId);
    schedule();
    const projected = await projectedPromise;
    await forgetPurgedDraft(appended.entry, projected);
    return { deleted: projected?.deleted !== false,
      ...(projected?.retained ? { retained: true, reason: projected.reason } : {}) };
  }

  function purgeDraft(input = {}) {
    return mutationCall(input, () => withDraftLock(input.attachmentId, () => purgeDraftUnlocked(input)));
  }

  const beginDraftDeliveryUnlocked = require('./media-draft-delivery-begin').createDraftDeliveryBegin({
    assertOpen, assertDraftOwner, assertNotRetiring, draftIdentity, requireDraft, assertNotPurged,
    publicDraft, awaitDraftProjection, draftError, stampDraftMutation, journal,
    publishDraft, schedule,
  });

  function beginDraftDelivery(input = {}) {
    return mutationCall(input, () => withDraftLock(input.attachmentId, () => beginDraftDeliveryUnlocked(input)));
  }

  async function completeDraftDeliveryUnlocked(input = {}) {
    assertOpen();
    await assertDraftOwner(input.sessionId);
    assertNotRetiring(input.sessionId);
    const attemptId = draftIdentity(input.attemptId, 'Delivery attempt id');
    const item = requireDraft(input.sessionId, input.attachmentId);
    assertNotPurged(item.attachmentId);
    if (!['attached', 'unconfirmed', 'failed'].includes(input.outcome)) {
      throw draftError('CTM_DRAFT_DELIVERY_OUTCOME_INVALID', 'Invalid terminal draft delivery outcome');
    }
    if (input.expectedRevision && Number(input.expectedRevision) !== item.revision) {
      throw draftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client', publicDraft(item));
    }
    if (item.deliveryAttemptId !== attemptId) {
      throw draftError('CTM_DRAFT_DELIVERY_SUPERSEDED', 'A newer image delivery attempt is active');
    }
    if (item.state !== input.outcome && item.state !== 'delivery_pending' &&
        !(item.state === 'unconfirmed' && (input.outcome === 'attached' || input.outcome === 'failed')) &&
        !(item.state === 'failed' && input.outcome === 'attached')) {
      throw draftError('CTM_DRAFT_DELIVERY_STATE', 'Image delivery is no longer pending');
    }
    const hasProviderOrdinal = Object.prototype.hasOwnProperty.call(input, 'providerOrdinal')
      && input.providerOrdinal !== undefined && input.providerOrdinal !== null;
    const providerOrdinal = Number(input.providerOrdinal || 0);
    if (hasProviderOrdinal && (!Number.isInteger(providerOrdinal) || providerOrdinal < 1 || providerOrdinal > 1_000_000)) {
      throw draftError('CTM_DRAFT_PROVIDER_ORDINAL_INVALID', 'Invalid provider image ordinal');
    }
    const reason = input.outcome === 'failed'
      ? String(input.reason || 'Provider delivery failed').slice(0, 500)
      : (input.outcome === 'unconfirmed'
        ? String(input.reason || 'Provider token was not observed yet').slice(0, 500)
        : '');
    // Persist the real scanner ordinal/label as DISTINCT observed fields while
    // preserving the legacy ordinal mapping existing callers read. Evidence this lane never
    // received stays null/'' — never reconstructed from the staging rank.
    const observedProviderOrdinal = input.outcome === 'attached' && hasProviderOrdinal
      ? providerOrdinal
      : (item.providerOrdinal == null ? null : Number(item.providerOrdinal));
    const observedProviderLabel = input.outcome === 'attached' && typeof input.providerLabel === 'string' && input.providerLabel !== ''
      ? input.providerLabel.slice(0, 64)
      : String(item.providerLabel || '');
    const next = stampDraftMutation(item, {
      ...item,
      state: input.outcome,
      deliveryAttemptId: attemptId,
      ordinal: input.outcome === 'attached' && hasProviderOrdinal ? providerOrdinal : item.ordinal,
      providerOrdinal: observedProviderOrdinal,
      providerLabel: observedProviderLabel,
      stateReason: reason,
      deliveryConfirmedAt: input.outcome === 'attached' ? (item.deliveryConfirmedAt || new Date().toISOString()) : '',
      updatedAt: new Date().toISOString(),
    });
    if (next === item) return publicDraft(item);
    assertNotRetiring(input.sessionId);
    assertNotPurged(next.attachmentId);
    await journal.append({
      v: 1, kind: 'terminal-draft-delivery', attachmentId: next.attachmentId,
      revision: next.revision, attemptId: next.deliveryAttemptId, state: next.state, draft: next,
    });
    publishDraft(next);
    schedule();
    return publicDraft(next);
  }

  function completeDraftDelivery(input = {}) {
    return mutationCall(input, () => withDraftLock(input.attachmentId, () => completeDraftDeliveryUnlocked(input)));
  }

  async function reconcileStaleDrafts(sessionId, options = {}) {
    await assertDraftOwner(sessionId);
    // A retiring session's drafts are serialized to 'orphaned' by orphanSessionDrafts;
    // this recovery read-path must not race it (and list is not a fenced mutation).
    if (retirementFence.has(sessionId)) return [];
    const staleMs = Math.max(60_000, Number(options.staleMs || 2 * 60_000));
    const before = Number(options.now || Date.now()) - staleMs;
    const candidates = [...drafts.values()].filter(item =>
      String(item.sessionId) === String(sessionId)
      && ['delivery_pending', 'frozen'].includes(item.state)
      && Date.parse(item.updatedAt || item.createdAt || 0) < before);
    const recovered = [];
    for (const candidate of candidates) {
      // A `frozen` draft whose delivery was CONFIRMED was interrupted before Enter,
      // so the image is still in the agent composer -- `failed` would lie about it (and would
      // re-deliver a token that is already there). It returns to `attached` with the stale
      // submittedInputId cleared, so the next send freezes it again. A `delivery_pending`
      // draft, or a `frozen` one the provider never acknowledged, keeps today's failure.
      const interruptedBeforeEnter = candidate.state === 'frozen' && Boolean(candidate.deliveryConfirmedAt);
      const item = await setDraftState({
        sessionId,
        attachmentId: candidate.attachmentId,
        expectedRevision: candidate.revision,
        state: interruptedBeforeEnter ? 'attached' : 'failed',
        clearSubmittedInputId: interruptedBeforeEnter,
        reason: interruptedBeforeEnter
          ? 'Send was interrupted before Enter; image is still in the composer.'
          : 'Image delivery was interrupted. Retry or remove it.',
      });
      recovered.push(item);
    }
    return recovered;
  }

  // Session retirement runs through the ONE media-store owner. New deliveries and
  // mutations for the session are fenced first, then every nonsubmitted draft is serialized to
  // 'orphaned' and each orphaning awaits its committed journal projection before returning. On
  // failure the fence and the already-committed evidence are RETAINED (never cleared) so the caller
  // reports failure instead of claiming completed orphaning.
  //
  // The fence is bypassed ONLY by the module-private RETIREMENT_AUTHORITY Symbol
  // carried inside this closure — never by a public input flag — so an HTTP body carrying
  // `allowRetiring: true` (or any other stringified field) cannot run a mutation on a fenced session.

  // The CONSUMPTION side of a deletion receipt produced by a lane
  // that did not run through this store (the direct/legacy SQL purge and the retention sweep). The
  // id is permanently invalidated AND dropped from the live registry before any further receipt is
  // acknowledged, so a suppressed `purged:true` replay can never leave a ready registry row behind.

  // The RECOVERED registry — the SQL snapshot merged with every
  // pending journal record (highest lifecycle version wins), minus permanently purged ids. The boot
  // reconciler must plan from THIS, never from the SQL snapshot captured before recovery ran.

  // Verified owner-lineage normalization is a JOURNALED mutation through the single
  // version allocator, never an independent SQL restamp (see db.js restampOwnerLineage). At boot
  // this runs AFTER the highest pending journal version has been recovered, and each normalization
  // awaits its committed projection.
  async function runSessionDraftRetirement(id) {
    // 1. Fence first: nothing new may be admitted for this session.
    retirementFence.raise(id);
    // 2. Drain every mutation already admitted (including request-key create locks) so the
    //    snapshot below is taken against a quiescent session. Without this, a create that passed
    //    the fence just before it could still commit a fresh 'ready' draft after this call returns.
    await drainSessionMutations(id);
    // 3. Snapshot and serialize.
    const candidates = [...drafts.values()]
      .filter(item => String(item.sessionId) === id && item.state !== 'submitted'
        && (item.state !== 'orphaned' || pendingDraftProjection(item)));
    const orphaned = [];
    for (const candidate of candidates) {
      const retirementAuthority = { sessionId: id, [RETIREMENT_AUTHORITY]: true };
      orphaned.push(await mutationCall(retirementAuthority, () =>
        withDraftLock(candidate.attachmentId, () => setDraftStateUnlocked({
          ...retirementAuthority,
          attachmentId: candidate.attachmentId,
          expectedRevision: candidate.revision,
          state: 'orphaned',
          reason: candidate.stateReason || 'Session was retired',
          awaitProjection: true,
        }))));
    }
    return { sessionId: id, orphaned: orphaned.map(item => item.attachmentId) };
  }

  async function orphanSessionDrafts(sessionId) {
    assertOpen();
    const id = String(sessionId || '');
    if (!id) throw draftError('CTM_DRAFT_SESSION_REQUIRED', 'Session id is required');
    return retirementFence.track(id, runSessionDraftRetirement(id));
  }

  // A new run of the id ends the fence.
  async function reopenSessionDrafts(sessionId) {
    assertOpen();
    const id = String(sessionId || '');
    if (!id) throw draftError('CTM_DRAFT_SESSION_REQUIRED', 'Session id is required');
    return retirementFence.reopen(id);
  }

  function isSessionRetiring(sessionId) {
    return retirementFence.has(sessionId);
  }

  function notePurgedAttachmentIds(ids = []) {
    const purged = [];
    for (const raw of (Array.isArray(ids) ? ids : [ids])) {
      const key = String(raw || '').trim();
      if (!key) continue;
      purgeDraftFromRegistry(key);
      purged.push(key);
    }
    return { purged };
  }

  function draftRegistrySnapshot() {
    return [...drafts.values()].map(publicDraft);
  }

  function getDraftVersionConflicts() {
    return draftVersionConflicts.map(conflict => ({
      attachmentId: conflict.attachmentId, stateVersion: conflict.stateVersion, fields: [...conflict.fields],
    }));
  }

  async function normalizeOwnerLineage(input = {}) {
    const currentOwnerId = String(input.currentOwnerId || '').trim();
    const isSameOwnerLineage = input.isSameOwnerLineage;
    if (!currentOwnerId || typeof isSameOwnerLineage !== 'function') return { normalized: 0 };
    const candidates = [...drafts.values()].filter(item => {
      const owner = String(item.ownerHostId || '');
      return owner && owner !== currentOwnerId && isSameOwnerLineage(owner, currentOwnerId) === true;
    });
    for (const candidate of candidates) {
      await withDraftLock(candidate.attachmentId, async () => {
        const current = drafts.get(candidate.attachmentId);
        if (!current || String(current.ownerHostId || '') === currentOwnerId) return;
        const next = stampDraftMutation(current, {
          ...current, ownerHostId: currentOwnerId, updatedAt: new Date().toISOString(),
        });
        if (next === current) return;
        const appended = await journal.append({
          v: 1, kind: 'terminal-draft-state', attachmentId: next.attachmentId,
          revision: next.revision, state: next.state, draft: next,
          resolveOnProjection: true,
        });
        const projectedPromise = addProjectionWaiter(appended.journalId);
        publishDraft(next);
        schedule();
        await projectedPromise;
      });
    }
    return { normalized: candidates.length };
  }

  async function recoverDraftRegistry() {
    if (typeof options.loadPurgedDraftIds === 'function') {
      for (const id of (await options.loadPurgedDraftIds()) || []) {
        const key = String(id || '').trim();
        if (key) purgedDrafts.add(key);
      }
    }
    for (const entry of journal.pendingEntries()) rememberDraft(entry.draft, true);
    if (typeof options.loadDrafts === 'function') {
      for (const item of await options.loadDrafts()) rememberDraft(item);
    }
    for (const item of drafts.values()) {
      if (item.clientRequestId) draftRequests.set(draftRequestKey(item.sessionId, item.clientRequestId), {
        hash: item.clientRequestHash || item.currentHash, attachmentId: item.attachmentId,
      });
    }
  }

  function noteProjectionCommitted(entry, projected) {
    if (!entry.draft?.attachmentId || projected?.purged === true) return;
    const id = entry.draft.attachmentId;
    committedDraftVersions.set(id, Math.max(committedDraftVersions.get(id) ?? -1, readDraftStateVersion(entry.draft.stateVersion).version));
  }

  return {
    createDraft, cancelDraftRequest, getDraftInternal, listDrafts, getDraftContent, applyDraft, setDraftState, purgeDraft, beginDraftDelivery,
    completeDraftDelivery, reconcileStaleDrafts, orphanSessionDrafts, isSessionRetiring, reopenSessionDrafts, notePurgedAttachmentIds, draftRegistrySnapshot, getDraftVersionConflicts, normalizeOwnerLineage, purgeDraftFromRegistry, forgetPurgedDraft,
    recoverDraftRegistry, noteProjectionCommitted,
  };
}

module.exports = { createMediaDraftOwner, _setImgDraftLogForTests };
