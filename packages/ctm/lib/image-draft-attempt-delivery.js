'use strict';

const { randomUUID } = require('node:crypto');
const { pathFlavor } = require('@memda/shared/platform/fs-path');

// Live getters retain server bindings across settle and host-ack awaits.
let _deps = null;
function configure(deps = {}) { _deps = deps; }

// The bracketed paste is
// quoted in the flavor of the box that RECEIVES it. `_deliverImageDraftAttempt` only ever writes to
// a PTY on THIS box (the local `session.ptyProcess`, or a session host this box owns), so the
// receiving machine's os is the server's own platform — the value a LOCAL session carries, injected
// by Node. POSIX folds to the pre-change single-quote rule, so a POSIX session's bytes are
// identical to before. The flavor is the shared path algebra's (packages/shared/platform/fs-path.js, whose
// one copy of the path rules is public/js/core/fs-path.js), never a second spelling here.
function _imagePathFlavor() {
  return pathFlavor(process.platform);
}

async function _deliverImageDraftAttempt(sessionId, attachmentId, deliveryAttemptId, opts = {}) { _deps._ownerRecovery.assertAdmission(sessionId);
  const session = _deps.getSession(sessionId);
  if (!session) {
    const error = new Error('Session not found');
    error.code = 'session_not_found';
    throw error;
  }
  const startedAt = _deps.Date.now();
  const item = await _deps.terminalDraftOperation._runTerminalDraftOperation('internal', { sessionId, attachmentId });
  if (!item) {
    const error = new Error('Image draft not found');
    error.code = 'attachment_not_found';
    throw error;
  }
  const priorState = item.state;
  // Both modes reserve an attempt; hosted path delivery still requires the matching write acknowledgement.
  const pathMode = item.mode === 'path';
  const expectedRevision = Number.isFinite(opts.expectedRevision) ? opts.expectedRevision : item.revision;
  const pending = await _deps.terminalDraftOperation._runTerminalDraftOperation('delivery-begin', {
    sessionId, attachmentId, attemptId: deliveryAttemptId, expectedRevision,
    supersedeAttemptId: opts.supersedeAttemptId || '',
  });
  // The receiving box's flavor comes from the shared path algebra (see `_imagePathFlavor` above).
  // The extraction harness in tests-integration/helpers/terminal-draft-api-fixtures.js injects it
  // under the frozen name `_imagePathFlavor`, so keep that name stable.
  const imageFlavor = _imagePathFlavor();
  const payload = pathMode
    ? _deps.providerPathReferenceText(item.workingPath)
    : _deps.providerPathPastePayload(item.workingPath, imageFlavor);
  const delivery = session._restoreDeferred
    ? 'deferred_restore'
    : (_deps.restoreRuntime.restoreStartingActive(session) ? 'restore_starting' : 'live');
  const isRetry = priorState === 'failed' || priorState === 'delivery_pending';
  if (!pathMode) {
    _deps.recordSessionDiagnostic(sessionId, 'image-delivery-begin', {
      attachmentId, attemptId: deliveryAttemptId, delivery, priorState, elapsedMs: _deps.Date.now() - startedAt,
    });
    if (isRetry) {
      _deps.recordSessionDiagnostic(sessionId, 'image-retry', { attachmentId, attemptId: deliveryAttemptId, priorState });
    }
    // First attempt sets deliveryPendingAt (ready -> delivery_pending write, the
    // "deliveryMs" stage); a retry only increments the retries counter carried into the
    // eventual image-timeline row.
    _deps._attachmentTimeline.onDeliveryBegin({ sessionId, attachmentId, retried: isRetry });
  }
  // From here on, delivery-begin has already moved the draft to delivery_pending — any
  // failure below must roll that back to 'failed' itself (both callers otherwise share this
  // function precisely so neither has to remember to), not leave it absorbing.
  // rawInputGapMs/settleWaitMs default to "no wait happened" for the
  // deferred_restore branch -- it never writes to the PTY, it schedules a restore and fails.
  let settle = { rawInputGapMs: null, settleWaitMs: 0 };
  const grantNonce = randomUUID();
  const claim = { grantNonce, expectedRevision };
  const decide = (action, extra = {}) => _deps._runCtmDbWorkerOp('runDbMutation', {
    action, args: [sessionId, attachmentId, deliveryAttemptId, { ...claim, ...extra }],
  }, { priority: 'urgent', requestClass: 'user-blocking', timeoutMs: 10_000 });
  let admitted = false;
  let dispatchMayHaveEntered = false;
  try {
    if (delivery === 'deferred_restore') {
      // No server queue retains this payload across the PTY lifecycle any
      // more. Schedule the restore the same as before, but fail the attempt now instead of
      // silently sitting in delivery_pending until a restore drain that no longer exists.
      _deps._markMeaningfulActivity(session, 'input', _deps.Date.now());
      _deps._scheduleDeferredRestoreStart(session, {
        source: 'input', clientKind: opts.clientKind || 'server-reconciler',
        cols: opts.cols || 120, rows: opts.rows || 30,
      });
      const error = new Error('Session is not ready to receive input');
      error.code = 'session_resume_not_ready';
      throw error;
    }
    // A bracketed image paste must never land inside the provider's
    // paste-burst hold window -- order the write behind the settle gap. The ptyProcess
    // check stays AFTER the wait (a session could tear down its PTY while we wait).
    settle = await _deps._awaitRawInputSettle(session);
    if (!session.ptyProcess) {
      const error = new Error('Terminal is unavailable');
      error.code = 'terminal_unavailable';
      throw error;
    }
    // An image paste takes its host frame number from the ordinary shared allocator
    // (`_writeLifecyclePty`'s third-arg form) — the same monotonic sequence keystrokes and mouse frames
    // draw from, so this frame's ack number is unique for the session and can never be confused with a
    // keystroke's echo identity (which is tracked by map membership, not by a numeric range).
    // Join reservation SQL only after raw input settles, then serialize cancellation and admission.
    await _deps.terminalDraftOperation._runTerminalDraftOperation('delivery-begin', {
      sessionId, attachmentId, attemptId: deliveryAttemptId, expectedRevision,
      supersedeAttemptId: opts.supersedeAttemptId || '', awaitProjection: true,
    });
    const grant = await decide('admitTerminalDraftImageDelivery');
    if (grant?.dispatchGranted !== true) {
      throw Object.assign(new Error('Draft delivery was not admitted'), {
        code: 'CTM_DRAFT_DELIVERY_NOT_ADMITTED', reason: grant?.reason || 'missing-grant',
      });
    }
    admitted = true;
    dispatchMayHaveEntered = true;
    const writeResult = _deps._writeLifecyclePty(session, payload, 'image-input');
    // A POST is not a byte write. Only an observed preflight refusal means this invocation
    // did not enter a transport; an exception after publication may still have effects.
    // Keep the existing failure transition, but never label uncertain dispatch "not posted".
    if (!writeResult || writeResult.posted !== true) {
      const refused = writeResult?.dispatchDisposition === 'preflight-refused';
      if (refused) dispatchMayHaveEntered = false;
      const error = new Error(refused ? 'Image paste frame was not posted to the host PTY'
        : 'Image paste dispatch could not be confirmed');
      error.code = refused ? 'pty_write_not_posted' : 'pty_dispatch_uncertain';
      throw error;
    }
    // A PATH-mode draft reaches 'attached' only on the host's actual written ack — a
    // successful post is not the write. The waiter is ARMED by this registration (an explicit signal,
    // not a deadline), so an ack that lands before the await below is retained for it; a token-mode
    // frame instead consumes its ack exactly once with no settled correlation left behind.
    const pathAckExpected = pathMode && _deps._sessionHostOwnsLivePty(sessionId);
    if (_deps._imageWriteProofs) {
      _deps._imageWriteProofs.notePosted({
        session,
        inputSeq: writeResult.inputSeq,
        // The frame actually written (the same string handed to the PTY), so the ack's reported length
        // is compared against reality rather than a re-derivation at the call site.
        bytes: _deps.Buffer.byteLength(String(payload), 'utf8'),
        attachmentId,
        attemptId: deliveryAttemptId,
        grantNonce,
        awaitAck: pathAckExpected,
      });
    }
    // Arm correlation before awaiting the owner write: a matching ACK may commit first.
    let recorded;
    try { recorded = await decide('recordTerminalDraftImageDispatch'); }
    catch (cause) {
      throw Object.assign(new Error('Draft dispatch evidence could not be recorded', { cause }), { code: 'pty_dispatch_uncertain' });
    }
    if (recorded?.ok !== true && !['write_confirmed', 'write_failed'].includes(recorded?.state)) {
      throw Object.assign(new Error('Draft dispatch evidence could not be recorded'), { code: 'pty_dispatch_uncertain' });
    }
    // A non-hosted PTY has no ack channel at all, so its documented legacy lane keeps today's
    // synchronous behavior and simply never claims proof (no guessed evidence); the wait itself is
    // bounded, so a lost ack fails the attempt instead of freezing input indefinitely.
    if (pathAckExpected) {
      const acked = await _deps._imageWriteProofs.waitForAck({
        session, inputSeq: writeResult.inputSeq, timeoutMs: _deps._imageDeliveryAckWindowMs(),
      });
      if (!acked || acked.ok !== true) {
        const error = new Error('Host PTY did not acknowledge the path paste');
        error.code = `pty_write_ack_${(acked && acked.reason) || 'missing'}`;
        throw error;
      }
    }
  } catch (writeError) {
    const preserveCleanupFailure = error => {
      if (!writeError || typeof writeError !== 'object') {
        throw new AggregateError([writeError, error], 'Draft delivery and failure cleanup both failed', { cause: writeError });
      }
      (writeError.deliveryCleanupErrors ||= []).push(error);
    };
    if (admitted && !dispatchMayHaveEntered) {
      await decide('withdrawTerminalDraftImageDelivery', { evidence: 'preflight-refused' }).catch(preserveCleanupFailure);
    }
    const deferred = writeError && writeError.code === 'session_resume_not_ready';
    if (pathMode) {
      await _deps.terminalDraftOperation._runTerminalDraftOperation('state', {
        sessionId, attachmentId, state: 'failed', expectedRevision: item.revision,
        reason: deferred ? 'session_resume_not_ready' : _deps._imageWriteFailureReason(writeError),
      }).catch(preserveCleanupFailure);
    } else {
      await _deps.terminalDraftOperation._runTerminalDraftOperation('delivery-complete', {
        sessionId, attachmentId, attemptId: deliveryAttemptId, outcome: 'failed',
        expectedRevision, reason: deferred ? 'session_resume_not_ready' : _deps._imageWriteFailureReason(writeError),
      }).catch(preserveCleanupFailure);
    }
    throw writeError;
  }
  _deps.recordSessionDiagnostic(sessionId, 'image-delivery-write', {
    attachmentId, attemptId: deliveryAttemptId, delivery, payloadLength: payload.length,
    elapsedMs: _deps.Date.now() - startedAt, mode: pathMode ? 'path' : 'token',
    rawInputGapMs: settle.rawInputGapMs, settleWaitMs: settle.settleWaitMs,
  });
  const completed = pathMode
    ? await _deps.terminalDraftOperation._runTerminalDraftOperation('state', {
      sessionId, attachmentId, state: 'attached', expectedRevision: item.revision,
      reason: 'path-mode-delivered',
    })
    : pending;
  return {
    delivery, mode: pathMode ? 'path' : 'token',
    revision: completed.revision, etag: completed.etag, state: completed.state, item,
    // The committed snapshot this attempted delivery produced (a complete canonical
    // projection for the reconciler's publication) — never a sparse patch, and never carrying a
    // write claim: proof comes only from the matching host ack (see _publishImageWriteProof).
    publication: completed,
  };
}

async function recordDeliveryAck(ack) {
  if (!ack?.grantNonce || !['written', 'failed'].includes(ack.outcome)) return;
  return _deps._runCtmDbWorkerOp('runDbMutation', {
    action: 'recordTerminalDraftImageWriteAck',
    args: [ack.sessionId, ack.attachmentId, ack.attemptId, { grantNonce: ack.grantNonce, outcome: ack.outcome }],
  }, { priority: 'urgent', requestClass: 'user-blocking', timeoutMs: 10_000 });
}

module.exports = { configure, _deliverImageDraftAttempt, recordDeliveryAck };
