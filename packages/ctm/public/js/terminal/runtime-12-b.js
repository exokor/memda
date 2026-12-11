'use strict';

// Split (hand): the terminal attachment-draft lifecycle (enter boundary, upload ownership,
// server-metadata adoption, draft-state handler) plus the resume/input-ownership decision, moved
// verbatim out of runtime-12.js (near the 1500-line cap). Loaded immediately after runtime-12.js on
// every page that loads it; both are classic scripts sharing the same global scope.

function _terminalReleaseSessionAttachmentSources(session) {
  const attachments = session?._terminalAttachmentDraft?.attachments;
  if (!Array.isArray(attachments)) return;
  for (const attachment of attachments) _terminalReleaseAttachmentSource(attachment);
}

// NOTE: these two live here, not next to the flush/settle they pair with in runtime-10.js,
// only because runtime-10.js is at the 1,500-line per-file ceiling (lint/file-size.config.json
// maxNewFileLines). They are the draft-state side of the same choke point.
// The Enter boundary. Called at the entry of
// _terminalSubmitStagedAttachments, after its reentrancy guards -- the moment the submission
// accepts the user's Enter. Everything parked at that instant was typed BEFORE the Enter and
// must land before the '\r'; everything deferred afterwards was typed after it. Recording the
// offset makes the ordering STRUCTURAL instead of a race between the settle and the freeze
// lock (which the lock always won, so "type during upload, then Enter" deterministically
// reproduced the original symptom). It creates nothing when nothing is held; the session-level
// field is the authority (the held record can be created/cleared independently) and doubles as
// the "submission in flight" marker the settle checks. Top-level (not inside createTerminal)
// so the frozen createTerminal size ratchet is untouched.
function _terminalBeginAttachmentEnterBoundary(id) {
  const s = state.sessions.get(id);
  if (!s) return;
  const preEnterBytes = String(s._terminalAttachmentDeferredInput || '').length;
  s._terminalAttachmentEnterBoundary = preEnterBytes;
  const held = s._terminalAttachmentHeld;
  if (!held) return;
  held.preEnterBytes = preEnterBytes;
  const Draft = window.TerminalAttachmentDraft;
  const draft = s._terminalAttachmentDraft;
  // If the write was ALREADY observed here, the settle should have drained these bytes
  // before Enter ever arrived -- that, and only that, is what `late` reports.
  held.writeObservedAtSubmit = !!(draft && Draft && typeof Draft.deliveryPending === 'function' &&
    !Draft.deliveryPending(draft));
}

// The parked bytes typed before the accepted Enter. The delivery-phase deferral never observes
// them into the input draft, yet _terminalForwardEnterWithDeferredInput forwards them to the
// provider ahead of the '\r', so they belong to the prompt the submission records. Without them
// the image-refs prompt read "[Image #1]" while the provider received "[Image #1] Describe this".
function _terminalParkedPreEnterInput(s) {
  const parked = String((s && s._terminalAttachmentDeferredInput) || '');
  const boundary = s && s._terminalAttachmentEnterBoundary;
  return typeof boundary === 'number' ? parked.slice(0, Math.max(0, boundary)) : parked;
}

// The single post-Enter forward site. Order is pre-Enter bytes -> the Enter byte ->
// post-Enter bytes, in three separate forwards so a parked run is never coalesced with the
// '\r', and exactly ONE attachment-input-held beacon for the whole episode (the flush
// below emits it from the still-intact held record). Top-level for the same ratchet reason.
function _terminalForwardEnterWithDeferredInput(id, enterData, outcome) {
  const s = state.sessions.get(id);
  const buffered = String((s && s._terminalAttachmentDeferredInput) || '');
  // No recorded boundary (nothing was parked when Enter was accepted, or this is a path that
  // never opened one) => everything parked was typed before Enter.
  const recorded = s && typeof s._terminalAttachmentEnterBoundary === 'number'
    ? s._terminalAttachmentEnterBoundary : buffered.length;
  // A hidden session cannot take the pre-Enter run (the forward's own drop guard would
  // lose it), so the bytes stay parked in order for the next settle instead of being sliced off.
  const visible = state.activeTab === id || (typeof isSessionVisibleInSplit === 'function' && isSessionVisibleInSplit(id));
  const preEnterBytes = visible ? Math.max(0, Math.min(buffered.length, recorded)) : 0;
  if (s) {
    s._terminalAttachmentEnterBoundary = null;
    s._terminalAttachmentDeferredInput = buffered.slice(preEnterBytes);
  }
  if (preEnterBytes > 0) _terminalForwardObservedInput(id, buffered.slice(0, preEnterBytes), { resolveWaiting: false });
  _terminalForwardObservedInput(id, enterData, { bypassProviderImageSubmitHold: true });
  return _terminalFlushAttachmentDeferredInput(id, String(outcome || 'flushed'), { reason: 'enter' });
}

// The client half of the upload reservation. Top-level
// (not inside createTerminal's closure) so onTerminalImageDraftState -- also top-level here --
// and the inlined upload/retry call sites in index.html share ONE reservation object.
function _terminalDraftUploadOwnership(id) {
  const s = state.sessions.get(id);
  // Global lexical binding declared by index.html's inline script (`let _terminalRootDraftLifetime`);
  // a bare identifier resolves there from this classic script at call time.
  const lifetime = typeof _terminalRootDraftLifetime === 'undefined' ? null : _terminalRootDraftLifetime;
  // Distinguish "no ownership infrastructure at all" (a real legacy caller, the
  // ONLY case allowed to run a legacy local transition) from "the captured owner is gone".
  if (!lifetime || typeof lifetime.current !== 'function') return { lifetime: null, context: null, reason: 'no-lifetime' };
  const context = s && s._terminalAttachmentDraftContext;
  if (!context || !lifetime.current(context) || context.draft !== (s && s._terminalAttachmentDraft)) {
    return { lifetime, context: context || null, reason: 'retired' };
  }
  return { lifetime, context };
}

// This adapter has no terminal-local captures; the lifetime owns its HTTP work and abort signal.
async function _terminalDeleteServerDraft(id, attachment, options = {}, operation = {}) {
  const lifetime = _terminalRootDraftLifetime;
  const owned = operation.context ? null : _terminalDraftUploadOwnership(id);
  const context = operation.context || (owned && !owned.reason ? owned.context : null);
  if (!lifetime || !context || typeof lifetime.deleteServerDraft !== 'function') return false;
  const isCurrent = () => lifetime === _terminalRootDraftLifetime && context.id === id
    && lifetime.current(context) && (typeof operation.isCurrent !== 'function' || operation.isCurrent() === true);
  if (!isCurrent()) return false;
  const retry = (url, request, retryOptions) => lifetime.fetchWithRetry(fetch, url, request, retryOptions);
  const accepted = await lifetime.deleteServerDraft({ id, attachment, options, context, isCurrent,
    token: String(state.token || ''), retry });
  return accepted === true && isCurrent();
}

// The verified private continuity key is the ROOT SCOPE's own
// continuity hash for the live lease -- not a host+session string (which would let the same
// host/session under a different authenticated principal reactivate an old proof). Fail closed.
function _terminalDraftContinuityKey(id) {
  try {
    const runtime = typeof _rootPrivateRuntime === 'undefined' ? null : _rootPrivateRuntime;
    if (!runtime || typeof runtime.continuityKey !== 'function' || typeof runtime.isCurrent !== 'function') return '';
    const owned = _terminalDraftUploadOwnership(id);
    if (!owned || owned.reason || !owned.context || !owned.context.lease) return '';
    if (runtime.isCurrent(owned.context.lease) !== true) return '';
    return String(runtime.continuityKey(owned.context.lease) || '');
  } catch (_) {
    // A revoked/foreign/invalid lease must never yield a key we could persist proof against.
    return '';
  }
}

// The TRUSTED identity envelope for an adoption: session and request come from the captured
// context/reservation, the durable id from the verified completion (or the row's own binding),
// the owner from the local row. A publication's own values are only ever CHECKED against this
// and never used to derive authority.
function _terminalTrustedIdentity(context, attachment, attachmentId) {
  const clientId = String((attachment && attachment.clientId) || '');
  // A row synthesized from a server list (`server_<durable id>`) has no local upload request to
  // compare against. Its verified canonical owner still pins any post-write proof.
  const localRequest = clientId !== '' && !clientId.startsWith('server_');
  return {
    sessionId: String(context && context.id || ''),
    attachmentId: String(attachmentId || (attachment && attachment.attachmentId) || ''),
    ownerHostId: String((attachment && attachment.ownerHostId) || ''),
    ...(localRequest ? { clientRequestId: clientId } : {}),
    continuityKey: _terminalDraftContinuityKey(context && context.id),
  };
}

// Reserve BEFORE dispatch, and register the very controller the request was dispatched with so
// owner retirement aborts the same controller explicit cancellation does.
function _terminalReserveAttachmentUpload(id, attachment) {
  const owned = _terminalDraftUploadOwnership(id);
  if (!owned.lifetime || owned.reason || !attachment) return null;
  const reservation = owned.lifetime.reserveImageUpload(owned.context, attachment);
  // The attachment carries only its own handles, so every cleanup path
  // (_terminalReleaseAttachmentSource, the dispatch `finally`) releases the CAPTURED
  // reservation/controller even when a later ownership lookup fails.
  attachment._uploadReservation = reservation || null;
  attachment._uploadRelease = () => {
    if (attachment._uploadAbortController) {
      owned.lifetime.releaseRequest(owned.context, attachment._uploadAbortController);
    }
    if (reservation) owned.lifetime.disposeImageUpload(reservation);
  };
  if (reservation && attachment._uploadAbortController) {
    owned.lifetime.registerRequest(owned.context, attachment._uploadAbortController);
  }
  return reservation;
}

function _terminalReleaseAttachmentUpload(id, attachment) {
  if (!attachment) return;
  // The dispatch is over: either finish adopted the retained publication, or this attempt
  // failed/was abandoned. A later retry is a NEW attempt and must not inherit the evidence.
  if (typeof attachment._uploadRelease === 'function') attachment._uploadRelease();
  delete attachment._uploadRelease;
  delete attachment._uploadReservation;
}

// The verified completion: binds the durable ID and the newest owned snapshot in ONE turn, so
// no intermediate `ready` render can be exposed over a retained attached outcome. The legacy
// `markReady` transition runs ONLY for the helper's own 'legacy' outcome, so
// a caller can never mistake a refused authoritative publication for the legacy path.
function _terminalFinishAttachmentUpload(id, attachment, uploaded) {
  const owned = _terminalDraftUploadOwnership(id);
  if (!owned.lifetime) return { outcome: 'rejected', changed: false, reason: 'no-lifetime' };
  if (owned.reason) return { outcome: 'rejected', changed: false, reason: owned.reason };
  if (!attachment || !uploaded) return { outcome: 'rejected', changed: false, reason: 'missing-args' };
  const reservation = owned.lifetime.imageUploadReservation(owned.context, attachment.clientId);
  if (!reservation) return { outcome: 'rejected', changed: false, reason: 'no-reservation' };
  const outcome = owned.lifetime.finishImageUpload(owned.context, reservation, uploaded);
  if (outcome.outcome === 'legacy' && window.TerminalAttachmentDraft) {
    window.TerminalAttachmentDraft.markReady(owned.context.draft, attachment.clientId, uploaded);
    return { outcome: 'legacy', changed: true, reason: 'local-ready-transition' };
  }
  return outcome;
}

// A failed/abandoned dispatch must not mutate a draft whose owner is gone.
function _terminalFailAttachmentUpload(id, attachment, error) {
  const owned = _terminalDraftUploadOwnership(id);
  if (!owned.lifetime || owned.reason || !attachment) return false;
  const draft = owned.context.draft;
  if (!Array.isArray(draft.attachments) || !draft.attachments.includes(attachment)) return false;
  const Draft = window.TerminalAttachmentDraft;
  if (!Draft) return false;
  Draft.markFailed(draft, attachment.clientId, error);
  return true;
}

// A verified upload whose server snapshot this tab refused must not hang on "Uploading". The
// server already holds (and may deliver) the draft, so this is NOT retryable -- a re-upload would
// paste the same image twice; a reload restores the true row from the list. Every silent caller of a
// verified-adoption result reports here so a refused publication is visible with a reason.
function _terminalRejectedUploadOutcome(id, attachment, outcome, deps) {
  const reason = String(outcome && outcome.reason || 'rejected');
  const failed = _terminalFailAttachmentUpload(id, attachment, {
    code: 'CTM_UPLOAD_PUBLICATION_REJECTED',
    message: 'Uploaded, but this tab could not confirm it (' + reason + '). Reload to see its real state.',
    retryable: false,
  });
  if (!failed) return false;
  deps.metric(id, 'upload_publication_rejected', { reason, attachmentOrdinal: attachment.ordinal });
  void deps.postDiagnostic(id, 'upload_publication_rejected', attachment, { reason });
  return true;
}

// The ONE server-derived-metadata entry for call sites that used to Object.assign() a
// response body straight onto a draft row. A payload carrying a lifecycle version is adopted
// through the shared primitive (and its display preview decorated), a payload without one keeps
// the call site's existing local transition. Returns the outcome object so a caller can decide
// whether its own operation still needs to complete.
// The uploader's own response normalization. It keeps the COMPLETE raw server
// projection (identity, stateVersion, observed ordinal/label, submittedInputId and every canonical
// field) and separates the raw `canonicalPreviewUrl` from the token-decorated display `previewUrl`,
// so display decoration can never be mistaken for canonical content. Only `error` is
// dropped. Lives here, next to the adoption primitive that consumes it, so every upload path
// (initial, retry, legacy-queue) normalizes identically.
async function _terminalRetryAttachmentUploadOwned(id, attachment, deps) {
  const Draft = window.TerminalAttachmentDraft;
  const draft = deps.draft;
  const phase = attachment && attachment.attachmentId
    ? 'attach'
    : (attachment && attachment._blob ? 'upload' : '');
  if (!Draft || !draft || !attachment || !phase || draft.submission) return false;
  // A RE-DELIVERY into a restarted CLI (`_terminalHeldIssueRetries` marks the
  // row with the episode id). It is not a "failed" row -- the image is attached, it simply is not in
  // THIS CLI -- so `retryFailed` (which requires status 'failed') must be skipped and the ONE
  // delivery entry is the server retry route, never a client-side paste (`attachDraftImage` would
  // race the reconciler exactly as api-prompts.js:1602-1611 documents). Same route the normal
  // retry uses; only the local state transition is skipped.
  const redelivery = !!(attachment._heldRedeliveryId);
  const owned = _terminalDraftUploadOwnership(id);
  const ownerCurrent = () => owned.lifetime && !owned.reason && owned.context
    && owned.context.draft === draft && owned.lifetime.current(owned.context);
  if (!ownerCurrent()) return false;
  if (!redelivery && !Draft.retryFailed(draft, attachment.clientId, { phase })) return false;
  void deps.postDiagnostic(id, 'image-retry', attachment, { phase });
  deps.renderDraft(id);
  const serverDeliveryOn = window.CTM_IMAGE_SERVER_DELIVERY === true;
  try {
    if (phase === 'attach') {
      if (redelivery || serverDeliveryOn) return await deps.requestServerRetry(id, attachment);
      return await deps.attachDraftImage(id, attachment);
    }
    attachment._uploadAbortController = new AbortController();
    _terminalReserveAttachmentUpload(id, attachment);   // reserve before dispatch
    const uploaded = await deps.uploadPastedImage(
      id, attachment._blob, attachment._uploadIndex || attachment.ordinal || 1,
      {
        requestId: attachment.clientId,
        providerOrdinal: attachment._providerOrdinal,
        mode: attachment.mode,
        signal: attachment._uploadAbortController.signal,
        retryUntilMs: deps.retryUntilMs,
      },
    );
    if (!ownerCurrent()) return false;
    if (!draft.attachments.some(item => item === attachment)) {
      await deps.deleteServerDraft(id, { ...attachment, ...uploaded }, { purge: true }).catch(error => {
        if (!ownerCurrent()) return;
        deps.metric(id, 'upload_cancel_cleanup_failed', {
          reason: error && error.message || 'request_failed',
        });
      });
      return false;
    }
    const outcome = _terminalFinishAttachmentUpload(id, attachment, uploaded);   // Adopt or legacy ready
    if (outcome.outcome === 'rejected') {
      _terminalRejectedUploadOutcome(id, attachment, outcome, { metric: deps.metric, postDiagnostic: deps.postDiagnostic });
      return false;
    }
    // The server's 'create' op (inside _terminalUploadPastedImage) already nudged the
    // reconciler for this newly-created draft row -- do not also race it here.
    if (serverDeliveryOn) return true;
    return await deps.attachDraftImage(id, attachment);
  } catch (err) {
    _terminalFailAttachmentUpload(id, attachment, err);   // Never mutate a retired draft
    return false;
  } finally {
    _terminalReleaseAttachmentUpload(id, attachment);
    if (ownerCurrent()) {
      deps.renderDraft(id);
      deps.focusTerminal(id, { force: true });
    }
  }
}

function _terminalCanonicalUploadProjection(data, requestId) {
  const source = data && typeof data === 'object' ? data : {};
  const projection = window.TerminalAttachmentDraft.serverWireProjection(source);
  const rawPreviewUrl = source.previewUrl;
  const displayPreviewUrl = typeof rawPreviewUrl === 'string' && rawPreviewUrl
    ? rawPreviewUrl + (rawPreviewUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(state.token || '')
    : undefined;
  if (Object.prototype.hasOwnProperty.call(source, 'stateVersion')) {
    // Preserve malformed/missing fields for strict validation, and keep presentation separate.
    return { ...projection, canonicalPreviewUrl: rawPreviewUrl, displayPreviewUrl };
  }
  const legacy = {};
  for (const key of ['id', 'path', 'filename', 'url', 'label', 'width', 'height']) {
    if (Object.prototype.hasOwnProperty.call(source, key)) legacy[key] = source[key];
  }
  return { ...legacy, ...projection, previewUrl: displayPreviewUrl,
    clientRequestId: source.clientRequestId || requestId,
    deliveryAttemptId: source.deliveryAttemptId || '', stateReason: source.stateReason || '',
    deliveryConfirmed: source.deliveryConfirmed === true, deliveryConfirmedAt: source.deliveryConfirmedAt || '',
    legacyUnconfirmed: source.legacyUnconfirmed === true, mode: source.mode === 'path' ? 'path' : 'token' };
}

function _terminalAdoptServerMetadata(id, attachment, payload) {
  const Draft = window.TerminalAttachmentDraft;
  if (!Draft || !attachment || !payload || typeof payload !== 'object') {
    return { outcome: 'legacy', changed: false, reason: 'no-payload' };
  }
  const version = typeof Draft.stateVersionOf === 'function' ? Draft.stateVersionOf(payload.stateVersion) : null;
  if (version === null) return { outcome: Object.prototype.hasOwnProperty.call(payload, 'stateVersion')
    || Draft.stateVersionOf(attachment.stateVersion) !== null ? 'rejected' : 'legacy', changed: false, reason: 'unversioned-payload' };
  const owned = _terminalDraftUploadOwnership(id);
  if (!owned.lifetime) return { outcome: 'rejected', changed: false, reason: 'no-lifetime' };
  if (owned.reason) return { outcome: 'rejected', changed: false, reason: owned.reason };
  const draft = owned.context.draft;
  if (!Array.isArray(draft.attachments) || !draft.attachments.includes(attachment)) {
    return { outcome: 'rejected', changed: false, reason: 'not-owned' };
  }
  const changed = Draft.adoptServerSnapshot(draft, attachment.clientId, payload, null,
    _terminalTrustedIdentity(owned.context, attachment));
  // An adopted `submitted` snapshot confirms the send: clear the derived send-failure field and
  // withdraw its notice only when there was one, so this hot path stays cheap (no ×2 badge).
  if (String(payload.state || '') === 'submitted' && window.TerminalAttachmentSendFailure
    && window.TerminalAttachmentSendFailure.clear(draft)
    && typeof _terminalSyncImageSendFailureToast === 'function') _terminalSyncImageSendFailureToast(id, draft);
  const rawPreview = payload.canonicalPreviewUrl !== undefined ? payload.canonicalPreviewUrl : payload.previewUrl;
  if (changed && typeof rawPreview === 'string' && rawPreview) {
    attachment.previewUrl = rawPreview + (rawPreview.includes('?') ? '&' : '?') +
      'token=' + encodeURIComponent(state.token || '');
  }
  if (changed) return { outcome: 'adopted', changed: true };
  if (attachment._serverSnapshotInvalid || attachment._serverSnapshotConflict || attachment._serverIdentityMismatch) {
    return { outcome: 'rejected', changed: false, reason: 'publication-refused' };
  }
  return { outcome: 'unchanged', changed: false };
}

// The call-site form of the above for the legacy `Object.assign(attachment, data)` sites: a
// versioned payload is adopted, an unversioned one keeps today's local assignment verbatim.
function _terminalApplyServerMetadata(id, attachment, payload) {
  const outcome = _terminalAdoptServerMetadata(id, attachment, payload);
  if (outcome.outcome === 'legacy' && attachment && payload && typeof payload === 'object') {
    Object.assign(attachment, payload);
  }
  return outcome;
}

function onTerminalImageDraftState(msg) {
  const id = String(msg && msg.id || '');
  if (!id) return;
  const s = state.sessions.get(id);
  const draft = s && s._terminalAttachmentDraft;
  const Draft = window.TerminalAttachmentDraft;
  if (!s || !draft || !Draft) return;
  const attachmentId = String(msg && msg.attachmentId || '');
  const requestId = String(msg && msg.clientRequestId || '');
  const owned = _terminalDraftUploadOwnership(id);

  // The durable ID joins a bound row; before installation, the publication is correlated
  // through the upload reservation's EXISTING clientRequestId -- never a second correlation id,
  // and never a global buffer for an unknown request.
  let attachment = attachmentId
    ? draft.attachments.find(item => item && item.attachmentId === attachmentId) || null
    : null;
  let reservation = null;
  if (!attachment && requestId && owned.context) {
    reservation = owned.lifetime.imageUploadReservation(owned.context, requestId);
    if (reservation) attachment = reservation.attachment;
  }
  if (!attachment) {
    // An upload this client never started -- the usual shape right after a reload, or in a
    // second tab on a session with a durable draft -- has no row yet even though the server may
    // already have published its terminal outcome: the restore LIST is what creates the row, and
    // it can still be in flight. Dropping the publication here left the restored chip frozen on
    // the list's older state (`delivery_pending` -> 'attaching') for the life of the page, while
    // the chip title already claimed "Attached ✓" from the local client hint. Retain it instead
    // (identity-fenced, newest-version-wins) and let the restore that creates the row adopt it.
    // The publication is only ever retained against a LIVE captured context: `owned.reason`
    // means there is no restore in flight for this session, and the list read that follows is
    // necessarily fresh.
    if (owned.context && !owned.reason && typeof owned.lifetime.retainUnmatchedPublication === 'function') {
      owned.lifetime.retainUnmatchedPublication(owned.context, msg, msg.hint);
    }
    return;
  }

  const stateVersion = typeof Draft.stateVersionOf === 'function' ? Draft.stateVersionOf(msg.stateVersion) : null;
  if (stateVersion === null) {
    // A publication correlated only through the reservation is a NEW publication: the protocol requires
    // its lifecycle version and identity, so a missing version is invalid rather than inferred
    // (an older server cannot be guessed-valid). Legacy callers below keep their existing
    // local transitions unchanged.
    if (reservation || Object.prototype.hasOwnProperty.call(msg, 'stateVersion')
      || Draft.stateVersionOf(attachment.stateVersion) !== null) return;
  } else {
    // A VERSIONED publication is authoritative data, so it may only be applied
    // when the exact captured Root ownership exists and this row really is in that captured draft.
    if (owned.reason || !owned.context) return;
    if (owned.context.draft !== draft) return;
    if (!Array.isArray(draft.attachments) || !draft.attachments.includes(attachment)) return;
  }
  if (stateVersion !== null && reservation && !reservation.verified) {
    // Retained privately while the uploader is still verifying -- no render, no status
    // change, nothing that could release deferred input.
    owned.lifetime.retainImagePublication(owned.context, reservation, msg, msg.hint);
    return;
  }
  if (stateVersion !== null) {
    const changed = Draft.adoptServerSnapshot(draft, attachment.clientId, msg, msg.hint, {
      ..._terminalTrustedIdentity(owned.context, attachment, String(msg.attachmentId || attachment.attachmentId || '')),
    });
    if (changed) _terminalRenderAttachmentDraft(id);
    // A server push that moves the row to `submitted` confirms the send: withdraw the derived
    // send-failure field before its keyed notice (the top-level helper below is guarded like its
    // other cross-file calls).
    if (String(msg.state || '') === 'submitted') {
      if (window.TerminalAttachmentSendFailure) window.TerminalAttachmentSendFailure.clear(draft);
      if (typeof _terminalSyncImageSendFailureToast === 'function') _terminalSyncImageSendFailureToast(id, draft);
    }
    _terminalSettleAttachmentDeferredInput(id, 'draft-state:' + String(msg.state || ''));
    return;
  }

  const waitReason = String(msg.waitReason || 'none');
  if (attachment.waitReason !== waitReason) {
    attachment.waitReason = waitReason;
    attachment._waitReasonSince = Date.now();
  }

  const nextState = String(msg.state || '');
  if (nextState === 'ready') {
    attachment.waitingForComposer = waitReason !== 'none';
    // 'ready' means no provider write is in flight for this attachment
    // -- a stamp left over from a previous attempt would stop the NEXT write's bytes from
    // being deferred, which is the ordering inversion this guard exists to prevent.
    attachment._providerWriteObserved = false;
  } else if (nextState === 'delivery_pending') {
    attachment.waitingForComposer = false;
    // Fresh baseline for THIS attempt (including a reconciler retry) -- see the
    // client-hint block in _terminalReconcileAttachmentState.
    attachment._attachingBaseline = null;
    attachment._clientHintSent = false;
    // delivery_pending is a post-write signal (the reconciler broadcasts it only
    // after the PTY write resolves) -- mark it observed before flipping to 'attaching' so
    // deliveryPending() stops parking bytes for this attachment the moment the render-tail
    // settle below runs. Stamped AFTER beginAttachment, which clears the stamp.
    if (attachment.status === 'ready') Draft.beginAttachment(draft, attachment.clientId);
    attachment._providerWriteObserved = true;
  } else if (nextState === 'attached') {
    delete attachment._displayAttached;
    Draft.markAttached(draft, attachment.clientId, {
      providerOrdinal: msg.providerOrdinal,
      providerLabel: msg.providerLabel || attachment.label,
      label: msg.providerLabel || attachment.label,
    });
  } else if (nextState === 'failed') {
    delete attachment._displayAttached;
    // A failed delivery's write is over; the retry issues a fresh one.
    attachment._providerWriteObserved = false;
    Draft.markFailed(draft, attachment.clientId, msg.stateReason || 'Image delivery failed');
  }
  _terminalRenderAttachmentDraft(id);
  // Settle after every server-mode draft-state transition (delivery_pending,
  // attached, failed -- ready never defers), in addition to the render-tail settle
  // that _terminalRenderAttachmentDraft's own first statement already performs above.
  _terminalSettleAttachmentDeferredInput(id, 'draft-state:' + nextState);
}

function _resumeInputRefusalKind(data) {
  const input = String(data || '');
  if (input.includes('\x03')) return 'ctrl-c';
  if (input === '\x1b') return 'escape';
  if (input.startsWith('\x1b')) return 'navigation';
  return 'control';
}

function _terminalInputOwnershipForSession(s, resumeState) {
  const id = String(s?._id || s?.id || '');
  const socketGeneration = Math.max(0, Number(state._socketGeneration || 0));
  // A subscribe send only means the browser handed a control message to its socket. A received
  // state-sync frame is server-originated evidence that this exact session is routed to this
  // client. The sequence scope is reset on every socket generation, so stale prior-socket output
  // cannot grant the new connection. This is transport evidence; no apply, geometry, or pixel
  // state participates in the decision.
  const routeConfirmed = socketGeneration > 0
    && Number(s?._stateSyncSequenceSocketGeneration || 0) === socketGeneration
    && Number(s?._stateSyncLastReceivedSeq || 0) > 0;
  const routeBootstrapped = socketGeneration > 0
    && Number(s?._terminalRouteBootstrapSocketGeneration || 0) === socketGeneration;
  // (route-pending input hold): a bootstrap REQUEST has been sent on THIS socket generation
  // for this session and no result has landed yet. That is not route proof -- the invariant this
  // gate protects is that a saved screen is never a live route -- but it is also not a
  // refusal: runtime-10.js holds the keystroke, bounded, until the result arrives or the hold
  // budget runs out. `_terminalBootstrapRequestSocketGeneration` is the field the request path
  // stamps (index.html `_requestTerminalBootstrap` / the inventory fan-out both write it).
  const routePending = socketGeneration > 0
    && s?._terminalBootstrapPending === true
    && Number(s?._terminalBootstrapRequestSocketGeneration || 0) === socketGeneration
    && s?._exited !== true
    && s?._resumeBlocked !== true;
  const facts = {
    socketReady: state.ws?.readyState === 1,
    helloAccepted: state.ws?._ctmHelloReceived === true,
    routeLive: !!id && (routeConfirmed || routeBootstrapped),
    routePending,
    // A real defect: `onSessionResumeBlocked` (runtime-20.js:878) calls
    // `_syncTerminalInputOwnership(s)` (whose lease-shaped 2nd argument has since been retired) specifically
    // to "mirror [the server-authoritative block] in xterm immediately so the cursor/composer
    // never presents a writable terminal over the [blocked] card" -- but this policy previously
    // ignored the `resumeState` argument entirely for the raw decision (only `ptyAlive`,
    // computed from `s._exited`, gated it), and a resume-blocked session's PTY was killed
    // server-side (server.js `_blockResumeAttempt`'s `session.ptyProcess.kill()`) WITHOUT ever
    // sending the client an `exit`/`exited` message (deliberately -- "deferred" is not "exited",
    // so no exit banner should mount). So `s._exited` stayed false, `ptyAlive` stayed true, and
    // `disableStdin` never flipped: a fully resume-blocked terminal stayed raw-input-writable
    // forever (found running scenarios/resume-lifecycle-agent-agnostic.spec.js's "silent
    // provider watchdog..." test to convergence). Fold `_resumeBlocked` into `ptyAlive` (not a
    // generic resume-derived readiness check -- "typed input is held, never
    // dropped" is deliberate for the TRANSIENT case where the PTY is still alive and will accept
    // input soon; resume-blocked is terminal, the process is already gone). That transient case
    // was the now-retired resume-attempt lease;
    // its gate is gone, so the distinction this comment draws is historical context only.
    ptyAlive: s?._exited !== true && s?._resumeBlocked !== true,
    readOnly: s?._viewerRole === 'secondary',
    // The transport facts the shared policy needs to answer its grace-HOLD verdict
    // instead of the transport refusal. `index.html`'s `_transitionSessionTransport` stamps
    // `state._transportReason`/`_transportGraceUntil` synchronously on the close edge, before any
    // ownership re-sync, so this is the same source runtime-10.js's own transport patch reads.
    // Without them this decider answers `transport-unavailable`, `_syncTerminalInputOwnership` sets
    // `disableStdin = true`, xterm stops emitting `onData`, and the hold in runtime-10.js
    // `_admitTerminalProviderInput` is unreachable -- the keystroke is silently lost instead of held.
    transportReason: state._transportReason,
    graceUntil: Number(state._transportGraceUntil || 0),
    now: Date.now(),
  };
  const decide = window.CtmTerminalInputPolicy?.decideTerminalInput;
  const decision = typeof decide === 'function'
    ? decide(facts)
    : { allowed: false, reason: 'policy-unavailable' };
  let blockerCode = null;
  if (!decision.allowed) {
    if (!facts.socketReady || !facts.helloAccepted) blockerCode = 'socket_disconnected';
    else if (!facts.routeLive) blockerCode = 'route_unavailable';
    else if (!facts.ptyAlive) blockerCode = 'pty_dead';
    else if (facts.readOnly) blockerCode = 'read_only';
    else blockerCode = String(decision.reason || 'input_policy_unavailable').replaceAll('-', '_');
  }
  return {
    rawTerminalInputEnabled: decision.allowed === true,
    // The bounded-hold verdict -- route-pending's and an unannounced drop's
    // 1 s transport grace. Both are projected the same way: the keystroke is accepted by xterm
    // (stdin stays enabled) and runtime-10.js buffers it instead of forwarding, then flushes it
    // through the normal path once the route is proven. Every other verdict leaves `hold` false and
    // forwards (or refuses) immediately.
    hold: decision.hold === true,
    // Provider prompt navigation is a separate semantic channel. Keep its existing projection
    // available without allowing it to change the raw PTY-byte decision above.
    promptActionEnabled: resumeState?.promptInputEnabled === true,
    promptNavigationEnabled: resumeState?.promptInputEnabled === true,
    blockerCode,
    interactionId: null,
    // Additive route-fact telemetry on the ownership object so the periodic
    // terminal-authority report (runtime-13.js `_reportTerminalAuthority`) can carry them and a
    // blocker=route_unavailable wedge becomes attributable from the server log. These fields
    // feed ONLY that report; no input policy, ladder, or claim handling reads them.
    routeLive: facts.routeLive,
    routePending: facts.routePending,
    routeConfirmed,
    routeBootstrapped,
    socketGeneration,
  };
}

// ---------------------------------------------------------------------------------------------
// The submit-boundary gate
// and the held-submission orchestration, extracted from createTerminal's
// _terminalSubmitStagedAttachments (public/index.html is line-frozen and createTerminal is
// function-frozen, so this must live here). The entry set is widened
// so EVERY session -- local and remote -- HOLDS rather than blocking or aborting: no upload is
// aborted, a notice names what is being waited on, the Enter stays parked, and the normal submit
// path runs once every attachment is attached. Local wording has no machine name to fall back on,
// so it describes the wait itself (Draft.heldChipText).

// The per-session callbacks the notice buttons need. Populated by the gate on the first Enter;
// kept module-local so the notice never has to reach into createTerminal's closure.
var _terminalHeldDeps = new Map();

// The wait toast is the hold's own "still working" signal, so it must
// not outlive the hold -- the release and the final failure both drop it by the key the engage site
// gave it (same literal there, `'terminal-held-submit-waiting'`), through the toast system's own
// `clearToastByKey` (public/js/core/02-toast.js). A page with no toast system has nothing to drop.
function _terminalDismissHeldWaitToast() {
  if (typeof clearToastByKey === 'function') clearToastByKey('terminal-held-submit-waiting');
}

// The announce's toast outlives the 6 s pre-submit wait, so on the FAST
// path (the image attaches inside that wait, so no hold ever engages) it used to stay on screen for
// its own 600 s duration after the row had already been sent. Ownership of the toast travels with the
// DRAFT -- the object that survives a lost/retired session row, unlike the session map -- as
// `_terminalHeldWaitAnnounced`: `true` = "raised for the wait, owned by nobody yet".
// The hold engage takes it over (clears the flag: from then on the hold's own release/failure drops it),
// and every other exit of the submit path calls this to drop it. One key,
// one owner, no exit that loses it.
function _terminalEndHeldSubmitWait(draft) {
  if (!draft || draft._terminalHeldWaitAnnounced !== true) return false;
  draft._terminalHeldWaitAnnounced = false;
  _terminalDismissHeldWaitToast();
  return true;
}

function _terminalHeldMachineName(s) {
  var meta = (s && s.meta) || {};
  var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  return String(lib ? lib.nameOf(meta, lib.ANOTHER) : (meta.machineName || meta.machine_name || '')).trim();
}

// Index.html's pre-submit wait
// (`_terminalSubmitStagedAttachments`, TERMINAL_SUBMIT_ATTACHMENT_WAIT_MS = 6000) runs BEFORE the
// gate enters the hold, so at the moment the owner pressed Enter while the chip still read
// `Uploading` there was nothing on screen saying the prompt was still theirs -- the wait toast only
// appeared when the hold engaged, ~6 s later, next to an empty composer (the typed run is parked by
// the delivery-phase defer in runtime-10.js, so the CLI never sees it either). index.html calls this
// on the wait's own line, and the hold's engage site reuses the SAME key and text, so one toast
// covers the whole wait: it starts at the first held second and is dropped by
// `_terminalDismissHeldWaitToast` on release or final failure.
// The toast API (public/js/core/02-toast.js) has no sticky mode -- `duration` is the only knob -- so
// the held toast gets the hold's own deadline (Draft.HELD_SUBMIT_MAX_MS, 600 s) rather than the
// default 6 s: it must outlast the longest legal wait. A long duration is only safe with one
// owner, so the raise marks the draft (`_terminalHeldWaitAnnounced`) and every exit of the submit path
// either takes that ownership (the hold engage) or drops the toast (`_terminalEndHeldSubmitWait`).
function _terminalAnnounceHeldSubmitWait(id) {
  var s = state.sessions.get(id);
  var Draft = window.TerminalAttachmentDraft;
  var draft = s && s._terminalAttachmentDraft;
  if (!Draft || !draft || typeof toast !== 'function') return false;
  if (!Draft.heldWaitingAttachments(draft).length) return false;
  toast(Draft.heldChipText(_terminalHeldMachineName(s)), { type: 'info', duration: Draft.HELD_SUBMIT_MAX_MS, key: 'terminal-held-submit-waiting' });
  // Hand the toast to the wait, so the gate can drop it on every exit that does not hold.
  draft._terminalHeldWaitAnnounced = true;
  return true;
}

// The client's EXISTING knowledge that a session's owner
// machine is not reachable right now. One read seam -- the per-machine relay link
// (public/js/terminal/relay-link-state.js `tierForSession`), the same one session-selectors.js:169,
// queue-remote-send.js:73 and session-image-materialize.js:201 read. `tier === 'down'` is the hub's
// own unreachable verdict ("<box> unreachable since <time>", relay-link-state.js:164). No seam, no
// frame yet, or flag CTM_LINK_QUALITY_ADAPT=0 (no tier) all read as "not known unreachable" and keep
// today's path -- this never guesses a hold from missing data.
function _terminalOwnerMachineUnreachable(s) {
  var api = typeof window !== 'undefined' && window ? window.CTMRelayLinkState : null;
  if (!api || typeof api.tierForSession !== 'function') return false;
  var q = null;
  try { q = api.tierForSession(s); }
  catch (_) { return false; /* expected: a link-state read fault must keep today's submit path */ }
  return !!(q && q.tier === 'down');
}

// The SECOND piece of existing client
// knowledge -- the session row's machine-directory health (`meta.machineHealth`, served by the hub
// on the session row: public/js/core/session-commands.js:162 `sessionMachineFacts`, read the same
// way by session-selectors.js:191). The relay tier above is the fast WS-driven signal; this row is
// the same registry `lib/remote-session-forward.js:544` refuses on (503 machine_unreachable), and
// it can lag the tier by a moment -- exactly the window in which the release fires
// into a 503. No new polling or endpoint: the row is already on the session object. Only the
// literal `unreachable` counts; `unknown`/`restarting` mean the connection is coming back.
function _terminalOwnerMachineRowUnreachable(s) {
  var meta = (s && s.meta) || {};
  var health = String(meta.machineHealth != null ? meta.machineHealth : meta.machine_health || '').trim();
  return health === 'unreachable';
}

// The hub's frame-receipt epoch. `processGeneration` is never polled:
// it is written only where a frame carrying it is handled -- runtime-16.js:119-121 (`frame`/
// `frame-v2`, index.html:4260), index.html:19071 (`created` ack) and index.html:22218 (attach/
// restore snapshot) -- so the hub cannot know the box relaunched its CLI until one of those frames
// arrives. Three existing per-session receipts move with them: `_stateSyncUpstreamLineage.upstream`
// (runtime-16.js:101-110) names the box socket behind a state-sync frame, `_stateSyncLastReceivedSeq`
// (runtime-16.js:132) advances per state-sync frame, and `_terminalResumeGeneration` is written by
// both the frame path and the snapshot/`created` paths. Any of the three moving means a fresh
// attach/state frame was received since. The triple is the client's own existing state -- nothing
// here polls, and no field or endpoint is added.
function _terminalFrameReceiptEpoch(s) {
  if (!s) return '';
  var lineage = s._stateSyncUpstreamLineage;
  var upstream = lineage ? Math.max(0, Number(lineage.upstream || 0) || 0) : 0;
  var seq = Math.max(0, Number(s._stateSyncLastReceivedSeq || 0) || 0);
  var resume = Math.max(0, Number(s._terminalResumeGeneration || 0) || 0);
  return upstream + ':' + seq + ':' + resume;
}

// Returns { stop: true } (do not proceed: a held final failure) or
// { stop: false, unresolved, userAuthorizedDiscard } (proceed down the normal submit path).
async function _terminalAttachmentSubmitGate(id, s, draft, opts) {
  opts = opts || {};
  var Draft = window.TerminalAttachmentDraft;
  var unresolved = Array.isArray(opts.unresolved) ? opts.unresolved : [];
  // The ENTRY set is the draft's
  // HELD-WAITING attachments -- an upload still in flight OR a `failed` row carrying
  // `failureRetryable === true` that the hold loop re-issues under the held policy. The caller's
  // `opts.unresolved` snapshot (index.html:13374) is in-flight only, so an upload that already
  // reached `failed`+retryable before this gate ran was invisible here: a remote Enter skipped the
  // hold and fell into _terminalDiscardFailedAttachmentsForSend -- a silent image loss observed
  // in live runs. A NON-retryable failure is not in the held-waiting set, so it keeps
  // today's path unchanged.
  // (image-upload): the hold is no longer remote-only. A LOCAL session used
  // to fall through to the image-submit guard below -- block the first Enter with a toast, and on
  // the confirming second Enter abort every unresolved upload and mark it failed, i.e. send the
  // text WITHOUT the picture. The owner's flow (paste, type, Enter while the chip is still
  // uploading) must put the text and the image in ONE prompt, so every session now holds and
  // releases the normal submit path exactly once. `s._exited` is checked in the loop below.
  var heldWaiting = Draft ? Draft.heldWaitingAttachments(draft) : unresolved;
  // The remote branch also holds when the client ALREADY
  // knows the owner machine is unreachable -- even though every image already reached `attached`,
  // so the old heldWaiting set was empty and the Enter fell through to a freeze POST that 503s on
  // the stopped box. Either existing signal counts (the fast relay tier, or the session row's
  // machine health). A reachable owner (and an unknown one) keeps today's path exactly.
  var ownerUnreachable = window._ctmSessionOwnedElsewhere(s) === true
    && (_terminalOwnerMachineUnreachable(s) || _terminalOwnerMachineRowUnreachable(s));
  // A Retry re-enters this
  // submit, but the CLI relaunch it is recovering from may already have emptied the client's composer
  // snapshot -- so the failed episode hands its kept id/text/generation forward HERE, one-shot. Read
  // and clear unconditionally, so a Retry that ends up NOT holding cannot leak its text into a later,
  // unrelated prompt's hold.
  var carry = s && s._terminalHeldCarry && typeof s._terminalHeldCarry === 'object' ? s._terminalHeldCarry : null;
  if (s) s._terminalHeldCarry = null;
  // (image-upload): EVERY session holds on held-waiting images (local too), so a prompt is
  // never submitted without its pending image; the owner-unreachable entry stays remote-only.
  if (heldWaiting.length || ownerUnreachable) {
    _terminalHeldDeps.set(id, Object.assign({}, opts.deps || {}, { enterData: opts.enterData }));
    s._terminalImageSubmitGuardUntil = 0;
    var outcome = await _terminalHoldRemoteSubmission(id, s, draft, opts, ownerUnreachable, carry);
    // A final failure ('failed') ENDS the first Enter's boundary as aborted -- its
    // parked pre-Enter bytes reach the PTY (they were typed before the Enter) and the text stays
    // in the box; the Enter itself is never forwarded. 'held' (a second Enter) leaves the running
    // hold's boundary untouched (fix 1b), so it is never settled here.
    if (outcome !== 'release') {
      if (outcome === 'failed') _terminalSettleAttachmentDeferredInput(id, 'held-not-sent', 'aborted');
      return { stop: true };
    }
    // Capture the RELEASED record (observeHeldSubmission already moved it to
    // phase 'releasing') before it is cleared, then decide text-or-not. This owns the TEXT half
    // only, and the IMAGE half is NOT the normal submit path: freeze/refs/submit are state changes
    // only (`api-prompts.js:1619-1640`), and an image reaches the pty exactly once, as the bracketed
    // paste in `lib/image-draft-attempt-delivery.js:119` -- written in the OLD CLI. A later fix
    // re-delivers each still-attached image through its own `/retry` attempt BEFORE this release
    // writes any text (`_terminalHeldIssueRetries` + the `redelivery` gate in
    // `Draft.observeHeldSubmission`); the normal path this gate returns into then sends the Enter.
    // The loop's release action already kept the episode at phase
    // `releasing` until the send is CONFIRMED (`Draft.completeSubmission`, index.html:13490, clears
    // it). A `machine_unreachable` refusal of that send therefore reaches `Draft.failSubmission`
    // with the record still live, which puts it back to `held` and resumes the loop -- same
    // id/text/generation, ORIGINAL deadline.
    return { stop: false, unresolved: [], userAuthorizedDiscard: false };
  }
  // No held-waiting attachment: nothing to hold. The former local guard block/"discard-and-send"
  // branch is unreachable now: it required a non-empty `opts.unresolved`, and `unresolved` is a
  // subset of `heldWaitingAttachments` (both are exactly the in-flight statuses), so a non-empty
  // `unresolved` always takes the hold above. The guard's session field is still reset for the
  // next Enter, and the hold's own deadline (HELD_SUBMIT_MAX_MS) still bounds the wait.
  // This is the FAST path the earlier leak lived on -- the image attached inside the wait, so
  // no hold engaged and nothing dropped the announce's toast. This is the gate's single non-hold exit,
  // and it also owns every later exit of index.html's submit (the gate is called before them), so the
  // rule is applied once here and covers the fast path, `beginSubmission` refused and the rest.
  // Spelled out rather than calling `_terminalEndHeldSubmitWait` by name: the test sandboxes that
  // evaluate this file's functions one extraction at a time (tests/terminal-attachment-hold-control-
  // bytes.*.test.js) carry `_terminalDismissHeldWaitToast` but not every newer sibling, and a bare
  // call to a name their list lacks is a ReferenceError. The rule is the same one the helper states.
  if (draft._terminalHeldWaitAnnounced === true) { draft._terminalHeldWaitAnnounced = false; _terminalDismissHeldWaitToast(); }
  s._terminalImageSubmitGuardUntil = 0;
  return { stop: false, unresolved: unresolved, userAuthorizedDiscard: false };
}

async function _terminalHoldRemoteSubmission(id, s, draft, opts, ownerUnreachable, carry) {
  var Draft = window.TerminalAttachmentDraft;
  var machineName = _terminalHeldMachineName(s);
  // Record the PTY generation as the hub knows it RIGHT NOW (0 = the hub has
  // never seen a generation for this session), so release can tell "the box relaunched the CLI" from
  // "the composer survived". `opts.heldId` lets a caller/test name the episode; otherwise the record
  // mints its own id (terminal-attachment-draft.js).
  // A Retry's carried episode (same id, kept text, the generation the text was last
  // placed at) WINS over the fresh snapshot -- the composer snapshot is exactly what a relaunch
  // emptied, so re-deriving it here would silently drop the prompt. No carry => today's values.
  var snap = String(opts.textSnapshot || '');
  var carryText = carry && typeof carry.text === 'string' ? carry.text : '';
  var carryGen = carry ? Math.max(0, Number(carry.generation || 0) || 0) : 0;
  var begun = Draft.beginHeldSubmission(draft, {
    id: (opts && opts.heldId) || (carry && carry.id) || undefined,
    machineId: machineName,
    reason: ownerUnreachable === true ? 'machine_unreachable' : 'uploading',
    textSnapshot: carryText || snap, maxMs: Draft.HELD_SUBMIT_MAX_MS,
    enterData: opts.enterData,
    processGeneration: carryGen > 0 ? carryGen : Number((s && s._terminalProcessGeneration) || 0),
    frameEpoch: _terminalFrameReceiptEpoch(s),
    waitOwnerReachable: ownerUnreachable === true,
  });
  // A second Enter while held, or a submission already in flight, is a no-op: never a discard.
  // 'release' lets the normal path handle an already-in-flight submission (its beginSubmission
  // refuses and the caller toasts/settles); it never re-opens this hold.
  if (!begun.ok) return begun.code === 'already_held' ? 'held' : 'release';
  // The keys the owner typed while the box was down were ALSO forwarded as
  // `input` frames, so they sit in the hub's relay input ledger and are replayed the moment the box
  // says hello -- the release's retype would then submit the owner's text twice (`<text>[Image #1]
  // <text>`). Ask the hub to DROP this session's held entries ONCE, at engage, through the strip's own
  // sender (`window.CTMRelayLinkState.discardFor`, never a second sender). Only when the frame actually
  // went out do we mark `relayDiscard: 'pending'`, so the release gate waits for the hub's
  // per-session confirmation -- a local session or a page with no socket is never blocked.
  // Residual, documented not fixed: if the box says hello before the hub processes this discard (a
  // restart within milliseconds of the Enter), the ledger was already replayed; no heuristic is added.
  if (ownerUnreachable === true && window.CTMRelayLinkState
      && typeof window.CTMRelayLinkState.discardFor === 'function'
      && window.CTMRelayLinkState.discardFor(id) === true) {
    begun.held.relayDiscard = 'pending';
  }
  var deps = opts.deps || {};
  _terminalRenderHeldNotice(id);
  // One keyed wait toast for the whole episode, so BOTH ends of the
  // hold (release and final failure) can drop it -- otherwise it stacks on top of the not-sent
  // notice and its own text, which is the same message in a second place. The same key and
  // wording as `_terminalAnnounceHeldSubmitWait` (which already ran at the pre-submit wait start),
  // and the same hold-deadline duration, so this call refreshes that one toast instead of replacing
  // a still-waiting message with one that fades in 6 s.
  // When the announce already raised it, KEEP that node -- re-raising would
  // clear the live one (`clearToastByKey` animates it out over ~400 ms) and animate an identical
  // second one in behind it, the double toast the owner sees at ~6.2 s. Its lifetime already belongs
  // to the hold (HELD_SUBMIT_MAX_MS, dropped on release or failure), so nothing else is needed.
  if (draft._terminalHeldWaitAnnounced === true) draft._terminalHeldWaitAnnounced = false;
  else if (typeof toast === 'function') toast(Draft.heldChipText(machineName), { type: 'info', duration: Draft.HELD_SUBMIT_MAX_MS, key: 'terminal-held-submit-waiting' });
  // Own the pre-submit reentrancy slot for the WHOLE hold. Index.html's
  // `if (s._terminalAttachmentPreSubmitPromise) return s._terminalAttachmentPreSubmitPromise;`
  // (the guard just above _terminalBeginAttachmentEnterBoundary) then swallows a second Enter --
  // the byte is never forwarded and the first boundary is never re-opened or corrupted -- and
  // _terminalSettleAttachmentDeferredInput parks keystrokes typed mid-hold instead of draining
  // them (its `s._terminalAttachmentPreSubmitPromise` guard), so they flush in order on release.
  return _terminalOwnHeldLoop(id, s, draft, deps, begun.held, ownerUnreachable, false);
}

// The hold loop, owning the pre-submit reentrancy slot for its whole life. Kept separate from
// `_terminalHoldRemoteSubmission` so a `machine_unreachable` re-hold (defect 1a) can resume the
// SAME record -- same id/text/generation/frameEpoch, and crucially the same `deadlineAt`, never a
// fresh `beginHeldSubmission` (a re-hold must never extend the original deadline).
// The release branch that RE-TYPES text -- the box relaunched the CLI, so its
// composer was emptied. The images the draft had already delivered are in the DEAD CLI; the release
// therefore owes the new one a re-delivery before it writes the text or the Enter. Same predicate the
// retype itself uses (`_terminalRetypeHeldSubmission`), so the two halves can never disagree about
// which branch this release is on.
function _terminalHeldGenerationAdvanced(s, held) {
  var captured = Math.max(0, Number((held && held.processGeneration) || 0) || 0);
  var current = Math.max(0, Number((s && s._terminalProcessGeneration) || 0) || 0);
  return captured > 0 && current > captured;
}

function _terminalOwnHeldLoop(id, s, draft, deps, held, ownerUnreachable, runSubmit) {
  var Draft = window.TerminalAttachmentDraft;
  var machineName = _terminalHeldMachineName(s);
  var deadlineAt = held.deadlineAt;
  var loop = (async function () {
    for (;;) {
      var current = state.sessions.get(id);
      // Both exits below end the hold WITHOUT `_terminalHeldFinalFailure`, so they must drop
      // the wait toast themselves -- the hold owned it, and on the first one the session row it would
      // be found through is already gone.
      if (!current || current._exited) { _terminalDismissHeldWaitToast(); Draft.clearHeldSubmission(draft); return 'failed'; }
      if (draft.submission) { _terminalDismissHeldWaitToast(); return 'failed'; }
      var observation = Draft.observeHeldSubmission(draft, {
        now: Date.now(),
        // An owner-unreachable hold releases only once
        // BOTH client signals say the owner answers again -- the fast relay tier AND the session
        // row's machine health, the registry the forwarder itself refuses on. Supplied per-poll
        // from the same seams the gate read; a plain (uploading) hold passes `undefined` and keeps
        // today's release exactly.
        ownerReachable: ownerUnreachable === true
          ? !(_terminalOwnerMachineUnreachable(current) || _terminalOwnerMachineRowUnreachable(current))
          : undefined,
        // And only once a state-sync frame has actually arrived since
        // the hold began, so the retype decision reads a fresh generation.
        frameEpoch: ownerUnreachable === true ? _terminalFrameReceiptEpoch(current) : undefined,
        // The release ALSO requires the session's OWN
        // input readiness -- a fresh frame says "the box's CTM server is back", not "the restarted
        // CLI accepts input" (the release fired before `reason=INPUT_READY` arrived, so the
        // retyped text sat in the composer and the Enter was lost).
        // `Draft.heldInputReady` is the pure rule: same generation as at Enter -> the CLI never
        // restarted, it was already accepting input, so ready; a strictly newer generation -> ready
        // only when the readiness edge names THAT generation (missing or stale readiness waits);
        // an unknown generation -> only an explicit readiness signal counts. The gate holds unless
        // it is exactly `true`. The retype rides this same release
        // (`_terminalReleaseHeldEpisode` -> `_terminalRetypeHeldSubmission`), so no text is written
        // before the gate opens.
        inputReady: ownerUnreachable === true
          ? Draft.heldInputReady(
            held.processGeneration,
            current._terminalProcessGeneration,
            current._resumeInputReadyGeneration,
            _resumeInputReadySignal(current) === true,
          )
          : undefined,
        // The release branch is the SAME one the retype takes -- the CLI was
        // relaunched -- so the images must be re-delivered into the new CLI before the text and the
        // Enter. Sticky on the episode inside the module; false for the same-generation branch, which
        // is unchanged (the image is still in that CLI's composer).
        redelivery: ownerUnreachable === true && _terminalHeldGenerationAdvanced(current, held),
      });
      if (observation.action === 'release') {
        try { if (typeof deps.renderDraft === 'function') deps.renderDraft(id); } catch (_) { /* expected: render is best-effort */ }
        // Free the pre-submit slot BEFORE the release action: a resumed loop's `deps.resubmit` is
        // queued as a microtask, and index.html's `if (s._terminalAttachmentPreSubmitPromise)
        // return ...` guard would otherwise swallow it as a submission still in flight.
        if (s._terminalAttachmentPreSubmitPromise === loop) s._terminalAttachmentPreSubmitPromise = null;
        _terminalReleaseHeldEpisode(id, current, draft, deps, ownerUnreachable, runSubmit === true);
        return 'release';
      }
      if (observation.action === 'fail') { _terminalHeldFinalFailure(id, draft, machineName, deps); return 'failed'; }
      _terminalHeldIssueRetries(id, draft, deps, deadlineAt);
      /* deadline-exempt: pacing sleep between held-submission polls; the hold deadline is deadlineAt */
      await new Promise(function (resolve) { setTimeout(resolve, 250); });
    }
  })();
  s._terminalAttachmentPreSubmitPromise = loop;
  var clear = function () { if (s._terminalAttachmentPreSubmitPromise === loop) s._terminalAttachmentPreSubmitPromise = null; };
  loop.then(clear, clear);
  return loop;
}

// The ONE release action, and the re-hold hooks. The episode is NOT
// dropped here: it stays at phase `releasing` until the send is CONFIRMED, so a refusal can put it
// back to `held` with its identity intact. `runSubmit` is for the resumed-loop caller, which is no
// longer inside index.html's submit frame and must run the normal path itself (deps.resubmit, the
// same seam Retry uses); the gate's own caller runs it for it.
function _terminalReleaseHeldEpisode(id, s, draft, deps, ownerUnreachable, runSubmit) {
  var Draft = window.TerminalAttachmentDraft;
  var released = draft.heldSubmission;
  if (released) released.phase = 'releasing';
  // The wait is over -- drop its toast before the normal submit path's own toast
  // ("Uploaded — delivering to the agent…") lands, so the owner never reads two at once.
  _terminalDismissHeldWaitToast();
  // This episode has just taken delivery of the composer text
  // (retype or plain Enter), so a `relay_link_lost` refusal of those same keys is not news. Mark the
  // draft with the byte count the episode owned; the controller clears it on that machine's next
  // link-state frame (`Draft.clearHeldReleased`), so a later, genuinely new link loss still warns.
  try { if (Draft && typeof Draft.markHeldReleased === 'function') Draft.markHeldReleased(draft, String(released && released.textSnapshot || '').length); }
  catch (_) { /* expected: a mark failure must never break the release path */ }
  draft._heldOwnerUnreachable = function () {
    var current = state.sessions.get(id);
    if (!current) return false;
    return _terminalOwnerMachineUnreachable(current) || _terminalOwnerMachineRowUnreachable(current);
  };
  draft._heldResume = function () {
    var current = state.sessions.get(id);
    var held = draft.heldSubmission;
    if (!current || current._exited || !held || held.phase !== 'held') return;
    // Re-arm the fresh-frame requirement against the frame the refusal just acted on: the refusal
    // means the hub's view was stale, so the next decision must rest on a NEWER frame -- never the
    // same one, and never a tight retry loop.
    held.frameEpoch = _terminalFrameReceiptEpoch(current);
    void _terminalOwnHeldLoop(id, current, draft, deps, held, ownerUnreachable, true);
  };
  _terminalRetypeHeldSubmission(id, s, released);
  if (runSubmit && released && typeof deps.resubmit === 'function') {
    var enterData = released.enterData != null ? released.enterData : '\r';
    // A microtask, not a direct call: failSubmission runs inside index.html's submit catch, whose
    // `finally` clears s._terminalAttachmentSubmitPromise only after the catch returns. Queueing
    // past it means the resubmit is not swallowed as the failed submission still in flight.
    Promise.resolve().then(function () { return deps.resubmit(id, enterData); })
      .catch(function () { /* expected: the resubmit path owns its own failure handling */ });
  }
  return released;
}

// The TEXT half of the release. The gate returns into
// index.html's normal submit path, whose freeze POST re-issues each `attached` image and whose
// Enter helper forwards the parked pre-Enter bytes + '\r' -- so this owns ONLY the typed text, and
// only when the owner's PTY was PROVEN to have been replaced.
//
//   current > captured (>0)  -> the box relaunched the CLI; the composer is gone. Re-type the text
//                               (the normal path then pastes the images and sends the Enter).
//   current === captured     -> the composer survived; forward Enter only, so it is never doubled.
//   either side 0/unknown    -> NOT proven relaunched: forward Enter only and log it. Never guess.
//
// Guarded by the episode's own id (`held.id`) so a second release of the SAME hold cannot re-type;
// the text is subtracted of the parked pre-Enter run, which the normal path forwards itself, so the
// composer bytes are delivered exactly once.
function _terminalRetypeHeldSubmission(id, s, held) {
  if (!s || !held || typeof held !== 'object') return false;
  var captured = Math.max(0, Number(held.processGeneration || 0) || 0);
  var current = Math.max(0, Number(s._terminalProcessGeneration || 0) || 0);
  if (!(captured > 0) || !(current > 0)) {
    _terminalReportHeldRetype(id, 'generation_unknown', { captured: captured, current: current });
    return false;
  }
  if (!(current > captured)) return false;                 // equal: a surviving composer is left alone
  if (s._terminalHeldRetypedId === held.id) return false;   // exactly once per episode
  s._terminalHeldRetypedId = held.id;
  var full = String(held.textSnapshot || '');
  var parked = _terminalParkedPreEnterInput(s);
  var text = (parked && full.length >= parked.length && full.slice(full.length - parked.length) === parked)
    ? full.slice(0, full.length - parked.length)
    : full;
  if (text) _terminalForwardObservedInput(id, text, { resolveWaiting: false });
  _terminalReportHeldRetype(id, 'retyped', { captured: captured, current: current, bytes: text.length });
  return true;
}

// REPORT-only (never throws, never changes behaviour). Mirrors index.html's `_terminalAttachmentMetric`
// shape so the same `window.__ctmTerminalAttachmentMetrics` ring and CustomEvent carry it; a page with
// no metric sink yet still gets the hint via the event.
function _terminalReportHeldRetype(id, eventName, details) {
  try {
    var safe = Object.assign({ event: 'held_release_' + String(eventName || ''), at: Date.now(), sessionId: String(id || '') }, details || {});
    if (typeof window !== 'undefined' && window) {
      if (!Array.isArray(window.__ctmTerminalAttachmentMetrics)) window.__ctmTerminalAttachmentMetrics = [];
      window.__ctmTerminalAttachmentMetrics.push(safe);
      if (window.__ctmTerminalAttachmentMetrics.length > 100) window.__ctmTerminalAttachmentMetrics.shift();
      if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
        window.dispatchEvent(new window.CustomEvent('ctm:terminal-attachment-metric', { detail: safe }));
      }
    }
  } catch (_) { /* expected: a metrics sink fault must never break the release path */ }
}

function _terminalHeldIssueRetries(id, draft, deps, deadlineAt) {
  var Draft = window.TerminalAttachmentDraft;
  var retry = deps && typeof deps.retryAttachment === 'function' ? deps.retryAttachment : null;
  if (!retry) return;
  // The release into a RESTARTED CLI owes the new one a
  // fresh delivery attempt per still-attached image. One `/retry` per image, once per episode --
  // EXACTLY once, never retried until it works: the episode's own `redelivery` gate then waits for
  // the server's publication to prove the attempt completed, and the hold's `deadlineAt` runs the
  // existing not-sent path if it never does. The marker on the row is what makes it once-only and
  // what keeps the failed-row retry policy below from re-issuing it.
  var held = draft && draft.heldSubmission;
  var redelivery = held && held.redelivery === true ? Draft.heldRedeliveryAttachments(draft, held) : [];
  for (var r = 0; r < redelivery.length; r += 1) {
    (function (attachment) {
      if (attachment._heldRedeliveryId === held.id) return;   // already issued for THIS episode
      attachment._heldRedeliveryId = held.id;
      Promise.resolve(retry(id, attachment, { retryUntilMs: deadlineAt }))
        .catch(function () { /* expected: the gate below owns the outcome -- confirmed or the deadline */ });
    })(redelivery[r]);
  }
  var pending = Draft.heldRetryableAttachments(draft);
  for (var i = 0; i < pending.length; i += 1) {
    (function (attachment) {
      attachment._heldRetryStarted = true;
      Promise.resolve(retry(id, attachment, { retryUntilMs: deadlineAt }))
        .then(function () { attachment._heldRetryStarted = false; },
          function () { attachment._heldRetryStarted = false; });
    })(pending[i]);
  }
}

function _terminalHeldFinalFailure(id, draft, machineName, deps) {
  var Draft = window.TerminalAttachmentDraft;
  _terminalDismissHeldWaitToast();
  // The inline not-sent notice under the tray
  // carries these exact words PLUS the Retry / Send-without-images buttons, so a toast saying the
  // same thing while the owner is looking at this tab is a second copy of one message. Only a
  // session the owner is NOT looking at needs the toast: there is no visible inline notice there.
  if (typeof toast === 'function' && id !== state.activeTab) {
    toast(Draft.heldNotSentText(machineName), {
      type: 'error', duration: 12000, key: 'terminal-held-submit-not-sent', rateLimitMs: 0,
    });
  }
  try { if (typeof deps.renderDraft === 'function') deps.renderDraft(id); } catch (_) { /* expected: render is best-effort */ }
  try { _terminalRenderHeldNotice(id); } catch (_) { /* expected: render is best-effort */ }
}

// The not-sent notice with its two explicit actions. Re-rendered by _terminalRenderAttachmentDraft
// (which clears the tray first), so it survives a chip re-render without its own state.
function _terminalRenderHeldNotice(id) {
  if (typeof document === 'undefined') return;
  var region = document.getElementById('tray-chip-region');
  if (!region) return;
  var existing = region.querySelector('.terminal-held-notice');
  if (existing) existing.remove();
  var s = state.sessions.get(id);
  var draft = s && s._terminalAttachmentDraft;
  var held = draft && draft.heldSubmission;
  if (!held || held.phase !== 'not_sent' || id !== state.activeTab) return;
  var Draft = window.TerminalAttachmentDraft;
  var deps = _terminalHeldDeps.get(id) || {};
  var notice = document.createElement('div');
  notice.className = 'terminal-held-notice';
  notice.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 8px;font-size:12px;';
  var label = document.createElement('span');
  label.textContent = Draft.heldNotSentText(held.machineId);
  notice.appendChild(label);
  var retry = document.createElement('button');
  retry.type = 'button'; retry.textContent = 'Retry';
  retry.onclick = function (event) { event.preventDefault(); event.stopPropagation(); void _terminalHeldRetryAll(id, deps); };
  var sendWithout = document.createElement('button');
  sendWithout.type = 'button'; sendWithout.textContent = 'Send without images';
  sendWithout.onclick = function (event) { event.preventDefault(); event.stopPropagation(); void _terminalHeldSendWithoutImages(id, deps); };
  notice.appendChild(retry);
  notice.appendChild(sendWithout);
  region.appendChild(notice);
}
window._terminalRenderHeldNotice = _terminalRenderHeldNotice;

// Retry: re-run the SAME held flow end to end. A not_sent record is dropped, every
// failed image is re-issued under the held policy, and deps.resubmit re-enters the normal submit
// path (index.html's _terminalSubmitStagedAttachments) with the original Enter -- so on release a
// later Enter is not a no-op and the prompt is submitted exactly once. Re-arming the record alone
// (the old bug) left no loop running, so the next Enter hit `already_held` forever.
async function _terminalHeldRetryAll(id, deps) {
  var s = state.sessions.get(id);
  var draft = s && s._terminalAttachmentDraft;
  var Draft = window.TerminalAttachmentDraft;
  if (!s || !draft || !Draft) return;
  var savedEnter = deps && deps.enterData != null ? deps.enterData
    : (draft.heldSubmission && draft.heldSubmission.enterData != null ? draft.heldSubmission.enterData : '\r');
  // The not-sent record is the submission's kept prompt. Hand its id, text and the
  // generation the text was last placed at to the re-entered hold (consumed once in the gate), so a
  // Retry after the CLI relaunched still delivers the text -- exactly once, guarded by that id.
  var failed = draft.heldSubmission;
  // Only when a re-entered submit is actually coming: a carry left behind by a Retry that never
  // resubmits would otherwise be swallowed by the next, unrelated prompt's gate.
  if (failed && deps && typeof deps.resubmit === 'function') {
    s._terminalHeldCarry = {
      id: failed.id,
      text: String(failed.textSnapshot || ''),
      generation: Math.max(0, Number(failed.processGeneration || 0) || 0),
    };
  }
  Draft.clearHeldSubmission(draft);
  var deadlineAt = Date.now() + Draft.HELD_SUBMIT_MAX_MS;
  if (typeof deps.retryAttachment === 'function') {
    var list = draft.attachments.slice();
    for (var i = 0; i < list.length; i += 1) {
      // retryFailed() flips a failed row back to 'uploading' synchronously, so the re-entered
      // submit immediately sees it as unresolved and holds; the upload carries the held deadline.
      if (list[i] && list[i].status === 'failed') deps.retryAttachment(id, list[i], { retryUntilMs: deadlineAt });
    }
  }
  if (typeof deps.resubmit === 'function') { await deps.resubmit(id, savedEnter); return; }
  _terminalRenderHeldNotice(id);
}

// The ONLY explicit discard in a held episode: drop the images and submit the typed text.
async function _terminalHeldSendWithoutImages(id, deps) {
  var s = state.sessions.get(id);
  var draft = s && s._terminalAttachmentDraft;
  var Draft = window.TerminalAttachmentDraft;
  if (!s || !draft || !Draft) return;
  var list = draft.attachments.slice();
  for (var i = 0; i < list.length; i += 1) {
    try { if (list[i]._uploadAbortController) list[i]._uploadAbortController.abort(); } catch (_) { /* expected: nothing to abort */ }
    if (list[i].status !== 'attached') Draft.markFailed(draft, list[i].clientId, 'Sent without this image');
  }
  Draft.clearHeldSubmission(draft);
  if (deps && typeof deps.discardUnresolved === 'function') await deps.discardUnresolved(id);
  if (deps && typeof deps.forwardEnter === 'function') deps.forwardEnter(id, '\r');
  try { if (deps && typeof deps.renderDraft === 'function') deps.renderDraft(id); } catch (_) { /* expected: render is best-effort */ }
}
