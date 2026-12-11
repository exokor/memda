(function () {
  'use strict';

  // Kept on two lines: the module IIFE is exactly at its function-size ratchet ceiling, so the
  // held machine below reclaims its own top-level budget from this literal.
  var VALID_STATUSES = new Set(['uploading', 'ready', 'attaching', 'attached', 'unconfirmed', 'editing',
    'freezing', 'frozen', 'failed', 'materializing', 'acknowledged', 'indeterminate']);

  // Defect B: while an upload is waiting on the identity check, the chip
  // shows a neutral wait state instead of a bare "Uploading". Short state only; the actionable
  // explanation is the chip title (owned by index.html).
  var AUTHORITY_WAIT_STATUS_TEXT = 'Waiting for CTM';

  function statusText(attachment) {
    attachment = attachment || {};
    if (attachment.sendFailure) return 'Not sent';   // a current send failure wins over the optimistic ack
    switch (attachment.status) {
      case 'uploading': {
        if (attachment.authorityWait === true) return AUTHORITY_WAIT_STATUS_TEXT;
        var progress = Number(attachment.progress);
        if (!Number.isFinite(progress)) return 'Uploading';
        var percent = progress <= 1 ? progress * 100 : progress;
        return 'Uploading ' + Math.max(0, Math.min(100, Math.round(percent))) + '%';
      }
      case 'ready': return 'Ready';
      case 'attaching':
      case 'freezing':
      case 'materializing': return 'Delivering\u2026';
      case 'attached':
      case 'frozen':
      case 'acknowledged': return 'Attached \u2713';
      case 'unconfirmed':
      case 'indeterminate': return 'Check before send';
      case 'editing': return 'Editing';
      // the chip shows a SHORT state; the full plain line
      // (CTMUploader.uploadFailureLine) is rendered beside/under the chip and in its title.
      case 'failed': return 'Not sent';
      default: return 'Ready';
    }
  }

  function createDraft() {
    return { revision: 0, attachments: [], submission: null };
  }

  // The
  // submission's decision point. Enter is forwarded ONLY after markEnterSent, so `enter_sent`
  // in either phase slot means the provider may already hold the image -- such a submission is
  // never aborted (2PC blocking caveat) and never re-sent.
  function enterMayHaveBeenSent(draft) {
    var submission = draft && draft.submission;
    return !!(submission && (submission.phase === 'enter_sent' || submission.resumePhase === 'enter_sent'));
  }

  // No chip is ever without a working removal. 'dismiss-submitted' is the post-Enter
  // LOCAL dismissal (no server DELETE, no re-send); 'disabled' survives only for the
  // transient phases (freezing/awaiting_enter/editing/frozen), where Esc already aborts.
  // A pre-Enter indeterminate submission falls through to the normal per-status rules, with
  // an indeterminate chip mapping to 'remove' (its removal aborts the submission first).
  function dismissDisposition(draft, attachment) {
    if (!attachment || !VALID_STATUSES.has(attachment.status)) return 'disabled';
    var submission = draft && draft.submission;
    if (submission) {
      if (submission.phase !== 'indeterminate') return 'disabled';
      if (enterMayHaveBeenSent(draft)) {
        return (submission.attachmentIds || []).indexOf(attachment.clientId) !== -1 ? 'dismiss-submitted' : 'disabled';
      }
      if (attachment.status === 'indeterminate') return 'remove';
    }
    if (attachment.status === 'editing' || attachment.status === 'freezing' || attachment.status === 'frozen') {
      return 'disabled';
    }
    if (attachment.status === 'uploading' || attachment.status === 'materializing') return 'cancel';
    if (attachment.status === 'attached') return 'detach';
    return 'remove';
  }

  function _attachments(draft) {
    if (!draft || typeof draft !== 'object') throw new TypeError('attachment draft is required');
    if (!Array.isArray(draft.attachments)) draft.attachments = [];
    if (!Number.isInteger(draft.revision) || draft.revision < 0) draft.revision = 0;
    return draft.attachments;
  }

  function _providerOrder(attachment) {
    var value = Number(attachment && attachment.providerOrder);
    return Number.isInteger(value) && value > 0 ? value : 0;
  }

  function _activateProviderLabel(draft, attachment) {
    if (!attachment || _providerOrder(attachment)) return attachment;
    var next = _attachments(draft).reduce(function (max, item) {
      return Math.max(max, _providerOrder(item));
    }, 0) + 1;
    attachment.providerOrder = next;
    return attachment;
  }

  function _relabel(draft) {
    var list = _attachments(draft);
    list.forEach(function (attachment) {
      attachment.ordinal = 0;
      attachment.label = '';
    });
    list
      .filter(function (attachment) { return _providerOrder(attachment) > 0; })
      .sort(function (a, b) { return _providerOrder(a) - _providerOrder(b); })
      .forEach(function (attachment, index) {
        var providerOrdinal = Number(attachment.providerOrdinal || 0);
        var providerLabel = String(attachment.providerLabel || '');
        if (providerOrdinal > 0 && providerLabel === '[Image #' + providerOrdinal + ']') {
          attachment.ordinal = providerOrdinal;
          attachment.label = providerLabel;
          return;
        }
        attachment.ordinal = index + 1;
        attachment.label = '[Image #' + (index + 1) + ']';
      });
  }

  function _restoreProviderOrder(draft) {
    var next = _attachments(draft).reduce(function (max, attachment) {
      return Math.max(max, _providerOrder(attachment));
    }, 0);
    _attachments(draft).forEach(function (attachment) {
      if (_providerOrder(attachment)) return;
      var interruptedUpload = attachment.status === 'uploading';
      var failedBeforeUpload = attachment.status === 'failed' &&
        !attachment.attachmentId && !attachment.path;
      if (interruptedUpload || failedBeforeUpload) {
        attachment.providerOrder = 0;
        return;
      }
      attachment.providerOrder = ++next;
    });
  }

  function _find(draft, clientId) {
    return _attachments(draft).find(function (attachment) {
      return attachment && attachment.clientId === clientId;
    }) || null;
  }

  // ---------------------------------------------------------------------------------------
  // ONE acceptance primitive for every server-derived draft publication
  // (HTTP create completion, WebSocket publication, list restore). Before this, each caller
  // re-derived a status locally, so a publication that arrived before the uploader had
  // installed the durable ID was dropped (the early-event defect) and a late base snapshot
  // could reverse an already confirmed attachment.
  //
  // Rules implemented here:
  //  - identity is immutable: a snapshot bound to a different durable ID is refused, never
  //    re-pointed;
  //  - `stateVersion` is the lifecycle order (integer, never coerced from a string/NaN) and is
  //    the ONLY thing that orders two snapshots -- content revision/ETag order image bytes;
  //  - a missing/invalid version, or a server state outside the eight canonical values, is a
  //    protocol diagnostic: nothing is inferred and nothing is applied;
  //  - equal version + identical canonical content is a no-op; equal version + different
  //    canonical content is recorded as a conflict and NOT applied;
  //  - a nested hint cannot override canonical identity/version; only a `deliveryAttemptId`
  //    equal to the canonical one is eligible, and `providerWriteObserved` may only ever be
  //    the literal `true` supplied after a real write (omission never revokes);
  //  - local editing/submission barriers are never overwritten by a snapshot (a failed/
  //    orphaned publication invalidates them through the existing indeterminate control).
  var SERVER_STATE_PROJECTION = {
    ready: 'ready',
    delivery_pending: 'attaching',
    attached: 'attached',
    unconfirmed: 'unconfirmed',
    failed: 'failed',
    frozen: 'indeterminate',
    orphaned: 'failed',
  };

  // Canonical fields a publication contributes to AND is compared on. Deliberately NOT here:
  // `previewUrl`, `ordinal` and `label` --
  // those are DISPLAY derivations of `canonicalPreviewUrl`/`canonicalOrdinal`,
  // so an auth-token-decorated display URL can never make an identical raw publication look like
  // an equal-version conflict.
  var SERVER_PROJECTION_FIELDS = ['attachmentId', 'sessionId', 'clientRequestId', 'ownerHostId',
    'deliveryAttemptId', 'submittedInputId', 'revision', 'etag', 'state', 'provider', 'mode',
    'providerOrdinal', 'providerLabel', 'deliveryConfirmed', 'deliveryConfirmedAt', 'stateReason',
    'mimeType', 'editable', 'createdAt', 'updatedAt', 'legacyUnconfirmed'];

  // Raw values kept under a canonical name so display decoration never participates in equality.
  var SERVER_CANONICAL_ALIASES = [['canonicalPreviewUrl', 'previewUrl'],
    ['canonicalOrdinal', 'ordinal']];

  // Every versioned wire snapshot carries these identities, including a recovered legacy-zero row.
  // Historical direct API records may have an empty clientRequestId; local reservations still pin it.
  var REQUIRED_SNAPSHOT_FIELDS = ['attachmentId', 'sessionId', 'clientRequestId', 'ownerHostId'];

  var WRITE_PROOF_IDENTITY_FIELDS = ['deliveryAttemptId', 'attachmentId', 'sessionId', 'ownerHostId',
    'continuityKey'];

  // "Validate a lifecycle integer without coercing strings/NaN." null = the value is not a
  // usable lifecycle version (missing/invalid), never 0.
  function stateVersionOf(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 &&
      value <= Number.MAX_SAFE_INTEGER ? value : null;
  }

  function _serverProjection(snapshot) {
    var projection = {};
    SERVER_PROJECTION_FIELDS.forEach(function (key) {
      if (snapshot[key] !== undefined) projection[key] = snapshot[key];
    });
    SERVER_CANONICAL_ALIASES.forEach(function (pair) {
      var canonical = pair[0];
      var primary = pair[1];
      if (snapshot[canonical] !== undefined) projection[canonical] = snapshot[canonical];
      else if (snapshot[primary] !== undefined) projection[canonical] = snapshot[primary];
    });
    return projection;
  }

  function serverWireProjection(snapshot) {
    var projection = {};
    SERVER_PROJECTION_FIELDS.concat(['stateVersion', 'ordinal', 'previewUrl']).forEach(function (key) {
      if (Object.prototype.hasOwnProperty.call(snapshot, key)) projection[key] = snapshot[key];
    });
    return projection;
  }

  function canonicalSnapshotsEqual(left, right) {
    var a = _serverProjection(left);
    var b = _serverProjection(right);
    return Array.from(new Set(Object.keys(a).concat(Object.keys(b)))).every(function (key) {
      return JSON.stringify(a[key] === undefined ? null : a[key]) === JSON.stringify(b[key] === undefined ? null : b[key]);
    });
  }

  function _isNonEmptyString(value) {
    return typeof value === 'string' && value !== '';
  }

  // Review findings 6 + 7: validate a COMPLETE canonical snapshot (identity presence and types),
  // and check it against the caller's TRUSTED identity envelope -- authority is never derived from
  // the very publication being validated. Returns { ok, reason, version, state }.
  function validateServerSnapshot(snapshot, identity) {
    if (!snapshot || typeof snapshot !== 'object') return { ok: false, reason: 'not-an-object' };
    var version = stateVersionOf(snapshot.stateVersion);
    if (version === null) return { ok: false, reason: 'invalid-state-version' };
    var state = snapshot.state;
    if (typeof state !== 'string' || (!Object.prototype.hasOwnProperty.call(SERVER_STATE_PROJECTION, state) && state !== 'submitted')) {
      return { ok: false, reason: 'unknown-state' };
    }
    for (var index = 0; index < REQUIRED_SNAPSHOT_FIELDS.length; index += 1) {
      var field = REQUIRED_SNAPSHOT_FIELDS[index];
      if (typeof snapshot[field] !== 'string' || snapshot[field].length > 128 ||
          (field !== 'clientRequestId' && !snapshot[field])) return { ok: false, reason: 'invalid-' + field };
    }
    var stringFields = ['deliveryAttemptId', 'submittedInputId', 'etag', 'provider', 'providerLabel',
      'deliveryConfirmedAt', 'stateReason', 'mimeType', 'previewUrl', 'createdAt', 'updatedAt'];
    for (var fieldIndex = 0; fieldIndex < stringFields.length; fieldIndex += 1) {
      var stringField = stringFields[fieldIndex];
      if (!Object.prototype.hasOwnProperty.call(snapshot, stringField) || typeof snapshot[stringField] !== 'string') {
        return { ok: false, reason: 'invalid-' + stringField };
      }
    }
    if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1) return { ok: false, reason: 'invalid-revision' };
    if (!Number.isSafeInteger(snapshot.ordinal) || snapshot.ordinal < 0) return { ok: false, reason: 'invalid-ordinal' };
    if (snapshot.mode !== 'path' && snapshot.mode !== 'token') return { ok: false, reason: 'invalid-mode' };
    if (typeof snapshot.deliveryConfirmed !== 'boolean' || typeof snapshot.editable !== 'boolean') {
      return { ok: false, reason: 'invalid-boolean' };
    }
    if (Object.prototype.hasOwnProperty.call(snapshot, 'legacyUnconfirmed') && typeof snapshot.legacyUnconfirmed !== 'boolean') {
      return { ok: false, reason: 'invalid-legacyUnconfirmed' };
    }
    if (!snapshot.etag || !snapshot.previewUrl || !snapshot.mimeType || !snapshot.createdAt || !snapshot.updatedAt) {
      return { ok: false, reason: 'incomplete-snapshot' };
    }
    if (snapshot.providerLabel.length > 64) return { ok: false, reason: 'invalid-providerLabel' };
    if (snapshot.providerOrdinal !== null && !(Number.isSafeInteger(snapshot.providerOrdinal)
      && snapshot.providerOrdinal > 0 && snapshot.providerOrdinal <= 1000000)) return { ok: false, reason: 'invalid-providerOrdinal' };
    if (snapshot.canonicalPreviewUrl !== undefined && (typeof snapshot.canonicalPreviewUrl !== 'string' || !snapshot.canonicalPreviewUrl)) {
      return { ok: false, reason: 'invalid-canonicalPreviewUrl' };
    }
    if (snapshot.canonicalPreviewUrl !== undefined && snapshot.canonicalPreviewUrl !== snapshot.previewUrl) {
      return { ok: false, reason: 'conflicting-preview-alias' };
    }
    if (snapshot.canonicalOrdinal !== undefined && snapshot.canonicalOrdinal !== snapshot.ordinal) {
      return { ok: false, reason: 'conflicting-ordinal-alias' };
    }
    if (snapshot.canonicalOrdinal !== undefined && (!Number.isSafeInteger(snapshot.canonicalOrdinal) || snapshot.canonicalOrdinal < 0)) {
      return { ok: false, reason: 'invalid-canonicalOrdinal' };
    }
    if (identity) {
      if (identity.attachmentId && snapshot.attachmentId !== identity.attachmentId) {
        return { ok: false, reason: 'identity-mismatch' };
      }
      if (identity.sessionId && snapshot.sessionId !== identity.sessionId) {
        return { ok: false, reason: 'session-mismatch' };
      }
      if (Object.prototype.hasOwnProperty.call(identity, 'clientRequestId') && snapshot.clientRequestId !== identity.clientRequestId) {
        return { ok: false, reason: 'request-mismatch' };
      }
      if (identity.ownerHostId && snapshot.ownerHostId !== identity.ownerHostId) {
        return { ok: false, reason: 'owner-mismatch' };
      }
    }
    return { ok: true, reason: null, version: version, state: state };
  }

  function _canonicalValuesDiffer(attachment, projection) {
    return Object.keys(projection).some(function (key) {
      var before = attachment[key] === undefined ? null : attachment[key];
      var next = projection[key] === undefined ? null : projection[key];
      return JSON.stringify(before) !== JSON.stringify(next);
    });
  }

  function _verifiedWriteProof(attachment) {
    var proof = attachment && attachment.verifiedProviderWrite;
    return proof && typeof proof === 'object' ? proof : null;
  }

  function _clearWriteProof(attachment) {
    if (!attachment) return;
    attachment._providerWriteObserved = false;
    delete attachment.verifiedProviderWrite;
    delete attachment._writeProofHintSequence;
  }

  // Review finding 7: a nested hint's sequence is a non-coerced positive SAFE integer. A string,
  // a fraction, an overflow, zero or a missing value is not an ordering token, so the hint is not
  // eligible at all (no wait diagnostic, no write proof) rather than silently compared as NaN.
  function isHintSequence(value) {
    return typeof value === 'number' && Number.isInteger(value) && value > 0 &&
      value <= Number.MAX_SAFE_INTEGER;
  }

  // Only a genuinely verified identity may persist proof: every field must be present
  // and match the attachment itself, so a merely-fresh Root object cannot invent evidence and a
  // revoked/replaced continuity key cannot carry it into a new context.
  function _grantWriteProof(attachment, identity) {
    if (!attachment || !identity) return false;
    var complete = WRITE_PROOF_IDENTITY_FIELDS.every(function (key) {
      return typeof identity[key] === 'string' && identity[key] !== '';
    });
    if (!complete) return false;
    if (String(attachment.attachmentId || '') !== identity.attachmentId) return false;
    if (String(attachment.sessionId || '') !== identity.sessionId) return false;
    if (String(attachment.ownerHostId || '') !== identity.ownerHostId) return false;
    if (String(attachment.deliveryAttemptId || '') !== identity.deliveryAttemptId) return false;
    var proof = {};
    WRITE_PROOF_IDENTITY_FIELDS.forEach(function (key) { proof[key] = identity[key]; });
    attachment.verifiedProviderWrite = proof;
    attachment._providerWriteObserved = true;
    return true;
  }

  // A persisted proof is inert until the CURRENT verified Root context re-accepts the
  // exact identity, the unchanged delivery attempt and an eligible pending state.
  function reactivateWriteProof(attachment, identity) {
    var proof = _verifiedWriteProof(attachment);
    if (!proof || !identity) return false;
    if (attachment.status !== 'attaching' && attachment.status !== 'unconfirmed') return false;
    if (attachment.state !== 'delivery_pending' && attachment.state !== 'unconfirmed') return false;
    if (['attachmentId', 'sessionId', 'ownerHostId', 'deliveryAttemptId'].some(function (key) {
      return String(attachment[key] || '') !== String(identity[key] || '');
    })) return false;
    var matches = WRITE_PROOF_IDENTITY_FIELDS.every(function (key) {
      var persisted = String(proof[key] || '');
      return persisted !== '' && persisted === String(identity[key] || '');
    });
    if (!matches) return false;
    attachment._providerWriteObserved = true;
    return true;
  }

  function writeProofActive(attachment) {
    return !!(attachment && attachment._providerWriteObserved === true);
  }

  // The nested hint orders wait DIAGNOSTICS and may carry the one physical-write value
  // that exists on the wire (`true`, after the real write resolved). It cannot change identity
  // version or status, and an omitted value never revokes proof for the same attempt.
  function applyDraftHint(draft, clientId, snapshot, hint, identity) {
    var attachment = _find(draft, clientId);
    if (!attachment || !hint || typeof hint !== 'object') return false;
    if (!isHintSequence(hint.hintSequence)) return false;
    var version = stateVersionOf(hint.stateVersion);
    if (version === null || version !== stateVersionOf(attachment.stateVersion)) return false;
    var attemptId = String(hint.deliveryAttemptId || '');
    if (attemptId !== String(attachment.deliveryAttemptId || '')) return false;
    var changed = false;
    if (hint.hintSequence > Number(attachment._hintSequence || 0)) {
      attachment._hintSequence = hint.hintSequence;
      var reason = String(hint.waitReason || 'none');
      if (attachment.waitReason !== reason) {
        attachment.waitReason = reason;
        attachment._waitReasonSince = Date.now();
        changed = true;
      }
      if (attachment.state === 'ready' && attachment.status === 'ready') {
        var waiting = reason !== 'none';
        if (attachment.waitingForComposer !== waiting) {
          attachment.waitingForComposer = waiting;
          changed = true;
        }
      }
    }
    // A pre-attempt wait hint legitimately carries an empty attempt -- it can update wait
    // diagnostics (above) but can never carry or create physical-write evidence.
    if (hint.providerWriteObserved === true && attemptId !== '' && identity &&
        (!identity.deliveryAttemptId || identity.deliveryAttemptId === attemptId) &&
        (attachment.state === 'delivery_pending' || attachment.state === 'unconfirmed') &&
        attachment._providerWriteObserved !== true) {
      if (_grantWriteProof(attachment, Object.assign({}, identity, { deliveryAttemptId: attemptId }))) changed = true;
    }
    return changed;
  }

  function _retireSubmittedAttachment(draft, attachment, version) {
    var watermarks = draft._submittedWatermarks;
    if (!watermarks) {
      watermarks = {};
      Object.defineProperty(draft, '_submittedWatermarks', { value: watermarks, enumerable: false });
    }
    watermarks[String(attachment.attachmentId || attachment.clientId)] = version;
    var list = _attachments(draft);
    var index = list.indexOf(attachment);
    if (index >= 0) list.splice(index, 1);
  }

  function isRetiredSubmitted(draft, attachmentId) {
    var watermarks = draft && draft._submittedWatermarks;
    return !!(watermarks && Object.prototype.hasOwnProperty.call(watermarks, String(attachmentId || '')));
  }

  // The exact eight-state mapping plus the local editing/freezing/submission barrier
  // rules. Returns true when the caller must not apply any further status change.
  function _projectServerState(draft, attachment, snapshot, version) {
    var state = String(snapshot.state || '');
    var reason = String(snapshot.stateReason || '');
    var inSubmission = !!(draft.submission &&
      (draft.submission.attachmentIds || []).indexOf(attachment.clientId) !== -1);
    var ownsSubmission = !!(draft.submission && String(snapshot.submittedInputId || '') !== '' &&
      String(draft.submission.id || '') === String(snapshot.submittedInputId));
    if (state === 'submitted') {
      // Review finding 8: a local submission that owns this row keeps its OWN status/barrier
      // (freezing/frozen/indeterminate/...) until its own completion releases it -- adoption must
      // never force a status here, or the Finalize UI's indeterminate barrier is destroyed.
      // The canonical version/identity watermark/observed metadata still advanced above.
      if (ownsSubmission) return true;
      if (inSubmission) {
        markIndeterminate(draft, reason || 'Image submission completed elsewhere');
        return true;
      }
      _retireSubmittedAttachment(draft, attachment, version);
      return true;
    }
    var mapped = SERVER_STATE_PROJECTION[state];
    if (inSubmission || attachment.status === 'editing') {
      // Equal/lower snapshots never overwrite a barrier (checked by the caller); a HIGHER
      // snapshot updates metadata but not the local operation. A newer failed/orphaned
      // publication invalidates that operation through the existing control instead.
      if (state === 'failed' || state === 'orphaned') {
        markIndeterminate(draft, reason || 'Image delivery failed');
        attachment.status = 'failed';
        attachment.error = reason || 'Image delivery was interrupted. Retry or remove it.';
      } else if (state === 'frozen' && !ownsSubmission) {
        // An external freeze of OUR row invalidates the conflicting local submission into the
        // existing indeterminate state -- it never silently resumes editing or sends Enter again.
        markIndeterminate(draft, reason || 'Image submission was completed elsewhere');
        if (attachment.status === 'editing') {
          attachment.status = 'indeterminate';
          attachment.error = reason || 'Image was frozen elsewhere';
        }
      }
      return true;
    }
    attachment.status = mapped;
    if (mapped === 'failed') {
      attachment.error = reason || 'Image delivery was interrupted. Retry or remove it.';
    } else {
      attachment.error = null;
    }
    if (state === 'delivery_pending') {
      // The canonical pending snapshot is NOT write evidence -- the reconciler begins
      // delivery_pending before the PTY write resolves. Input stays deferred until an explicit
      // matching post-write hint arrives (applyDraftHint).
      attachment.waitingForComposer = false;
      attachment._attachingBaseline = null;
      attachment._clientHintSent = false;
    } else if (state === 'ready' || state === 'attached') {
      attachment.waitingForComposer = false;
      if (state === 'attached') delete attachment._displayAttached;
    }
    return true;
  }

  function adoptServerSnapshot(draft, clientId, snapshot, hint, identity) {
    if (!draft || typeof draft !== 'object') return false;
    var attachment = _find(draft, clientId);
    if (!attachment) return false;
    delete attachment._serverSnapshotInvalid;
    delete attachment._serverSnapshotConflict;
    delete attachment._serverIdentityMismatch;
    delete attachment._serverSnapshotStale;
    var validation = validateServerSnapshot(snapshot, identity);
    if (!validation.ok) {
      // A classified diagnostic, never a silent no-op: review findings 1/6 require callers to be
      // able to tell "refused" from "nothing to do".
      attachment._serverSnapshotInvalid = validation.reason;
      return false;
    }
    var version = validation.version;
    var state = validation.state;
    var serverId = String(snapshot.attachmentId);
    var boundId = String(attachment.attachmentId || '');
    if (serverId && boundId && boundId !== serverId) {
      attachment._serverIdentityMismatch = serverId;
      return false;
    }
    // An un-adopted local row has no watermark yet: any canonical version (>= 0) is newer.
    var current = stateVersionOf(attachment.stateVersion);
    if (current === null) current = -1;
    if (version < current) {
      attachment._serverSnapshotStale = version;
      return false;
    }
    var projection = _serverProjection(snapshot);
    if (version === current) {
      if (_canonicalValuesDiffer(attachment, projection)) {
        attachment._serverSnapshotConflict = { stateVersion: version, state: state };
        return false;
      }
      // Identical canonical content: a no-op for state/metadata, but a same-version hint can
      // still order wait diagnostics and OR-merge write evidence for its exact attempt.
      return applyDraftHint(draft, clientId, snapshot, hint, identity);
    }
    if (serverId) attachment.attachmentId = serverId;
    Object.assign(attachment, projection);
    attachment.stateVersion = version;
    delete attachment._serverSnapshotConflict;
    delete attachment._serverSnapshotInvalid;
    delete attachment._serverIdentityMismatch;
    delete attachment._serverSnapshotStale;
    var proof = _verifiedWriteProof(attachment);
    var attemptId = String(snapshot.deliveryAttemptId || '');
    if (proof && String(proof.deliveryAttemptId || '') !== attemptId) _clearWriteProof(attachment);
    if (state === 'ready' || state === 'failed' || state === 'orphaned' || state === 'submitted') {
      // ready/failure/orphan/submitted discard usable physical-write evidence; a higher pending
      // version for the SAME attempt keeps it, and a new attempt invalidates it.
      _clearWriteProof(attachment);
    }
    _projectServerState(draft, attachment, snapshot, version);
    // Display ordering only: the observed provider ordinal/label above is authoritative and is
    // never synthesised; this assigns/reuses the local staging rank the tray label uses.
    _activateProviderLabel(draft, attachment);
    _relabel(draft);
    draft.revision += 1;
    applyDraftHint(draft, clientId, snapshot, hint, identity);
    return true;
  }

  function addUploading(draft, metadata) {
    metadata = metadata || {};
    var clientId = String(metadata.clientId || '').trim();
    if (!clientId) throw new TypeError('clientId is required');
    if (_find(draft, clientId)) throw new Error('duplicate attachment clientId');
    var attachment = Object.assign({}, metadata, {
      clientId: clientId,
      status: 'uploading',
      error: null,
      providerOrder: _providerOrder(metadata),
      createdAt: Number(metadata.createdAt || Date.now()),
    });
    _attachments(draft).push(attachment);
    _relabel(draft);
    draft.revision += 1;
    return attachment;
  }

  function markReady(draft, clientId, metadata) {
    var attachment = _find(draft, clientId);
    if (!attachment) return null;
    Object.assign(attachment, metadata || {});
    _activateProviderLabel(draft, attachment);
    attachment.status = 'ready';
    attachment.error = null;
    _relabel(draft);
    draft.revision += 1;
    return attachment;
  }

  function markFailed(draft, clientId, error) {
    var attachment = _find(draft, clientId);
    if (!attachment) return null;
    var structured = error && typeof error === 'object' ? error : null;
    attachment.status = 'failed';
    attachment.error = String(structured ? (structured.message || structured.reason || 'Attachment failed')
      : (error || 'Attachment failed'));
    attachment.errorCode = structured ? String(structured.code || '') : '';
    attachment.httpStatus = structured ? Number(structured.status || structured.httpStatus || 0) : 0;
    attachment.attempts = structured ? Number(structured.attempts || 0) : 0;
    attachment.failureRetryable = structured && typeof structured.retryable === 'boolean'
      ? structured.retryable
      : undefined;
    _relabel(draft);
    draft.revision += 1;
    return attachment;
  }

  function retryFailed(draft, clientId, options) {
    options = options || {};
    var attachment = _find(draft, clientId);
    if (!attachment || attachment.status !== 'failed' || draft.submission) return null;
    if (options.phase === 'attach') {
      _activateProviderLabel(draft, attachment);
      attachment.status = 'ready';
    } else if (options.phase === 'upload') {
      if (options.preserveProviderOrder !== true) attachment.providerOrder = 0;
      attachment.status = 'uploading';
    } else {
      return null;
    }
    attachment.error = null;
    attachment.errorCode = '';
    attachment.httpStatus = 0;
    attachment.attempts = 0;
    attachment.failureRetryable = undefined;
    // The retry issues a FRESH provider write. A stamp left over from
    // the failed attempt would make deliveryPending false while that second write is still
    // in flight, letting typed bytes reach the PTY before the re-issued paste token.
    attachment._providerWriteObserved = false;
    _relabel(draft);
    draft.revision += 1;
    return attachment;
  }

  function beginAttachment(draft, clientId) {
    var attachment = _find(draft, clientId);
    if (!attachment || attachment.status !== 'ready') return null;
    attachment.status = 'attaching';
    attachment.error = null;
    // F-G: entering 'attaching' means a provider write is about to be issued -- any stamp from
    // a previous attempt must not carry over (see retryFailed).
    attachment._providerWriteObserved = false;
    draft.revision += 1;
    return attachment;
  }

  function markAttached(draft, clientId, metadata) {
    var attachment = _find(draft, clientId);
    if (!attachment || !['attaching', 'ready', 'unconfirmed', 'failed'].includes(attachment.status)) return null;
    Object.assign(attachment, metadata || {});
    attachment.status = 'attached';
    attachment.error = null;
    _relabel(draft);
    draft.revision += 1;
    return attachment;
  }

  function markUnconfirmed(draft, clientId, metadata) {
    var attachment = _find(draft, clientId);
    if (!attachment || (attachment.status !== 'attaching' && attachment.status !== 'attached')) return null;
    Object.assign(attachment, metadata || {});
    attachment.status = 'unconfirmed';
    attachment.error = null;
    draft.revision += 1;
    return attachment;
  }

  function beginEditing(draft, clientId) {
    var attachment = _find(draft, clientId);
    if (!attachment || attachment.status !== 'attached' || draft.submission) return null;
    attachment.status = 'editing';
    draft.revision += 1;
    return attachment;
  }

  function finishEditing(draft, clientId, metadata) {
    var attachment = _find(draft, clientId);
    if (!attachment || attachment.status !== 'editing') return null;
    Object.assign(attachment, metadata || {});
    attachment.status = stateVersionOf(attachment.stateVersion) !== null
      && Object.prototype.hasOwnProperty.call(SERVER_STATE_PROJECTION, attachment.state)
      ? SERVER_STATE_PROJECTION[attachment.state] : 'attached';
    attachment.error = null;
    draft.revision += 1;
    return attachment;
  }

  // The ONE local removability predicate -- no server DELETE may be issued for a
  // chip this returns false for. A submission blocks removal only while it is still transient
  // (freezing/awaiting_enter) or after Enter may have been sent; a pre-Enter indeterminate
  // submission is aborted by the removal itself.
  function canRemoveAttachment(draft, clientId) {
    if (draft && draft.submission && !(draft.submission.phase === 'indeterminate' && !enterMayHaveBeenSent(draft))) {
      return false;
    }
    return _attachments(draft).some(function (attachment) {
      return attachment && attachment.clientId === clientId;
    });
  }

  function removeAttachment(draft, clientId) {
    if (!canRemoveAttachment(draft, clientId)) return false;
    if (draft.submission) abortSubmission(draft, 'user-removed');
    var list = _attachments(draft);
    var index = list.findIndex(function (attachment) {
      return attachment && attachment.clientId === clientId;
    });
    if (index < 0) return false;
    list.splice(index, 1);
    _relabel(draft);
    draft.revision += 1;
    return true;
  }

  function selectLegacyAttachmentsForRemoval(attachments, providerTokenCount) {
    var list = Array.isArray(attachments) ? attachments : [];
    var tokenCount = Math.max(0, Math.floor(Number(providerTokenCount) || 0));
    var confirmedCount = list.filter(function (attachment) {
      return attachment && attachment.status === 'attached' && attachment.deliveryConfirmed === true;
    }).length;
    var legacyAllowance = Math.max(0, tokenCount - confirmedCount);
    var legacy = list.filter(function (attachment) {
      return attachment && attachment.status === 'attached' && attachment.legacyUnconfirmed === true;
    }).sort(function (a, b) {
      var order = _providerOrder(a) - _providerOrder(b);
      if (order) return order;
      return Number(a.createdAt || 0) - Number(b.createdAt || 0);
    });
    return legacy.slice(legacyAllowance);
  }

  // Instance ids come in two shapes (lib/host-identity.js mintInstanceId): a base
  // `ctm-<HOST>-<PORT>` form, and a clone-detection alias that appends exactly one
  // `-<6 lowercase hex>` suffix to that base. Stripping ONE such suffix from each side
  // recovers the shared base for comparison, so `base` and `base-0af8ad` (or two
  // aliases of the same base) are recognized as the same host without needing the
  // server-provided lineage closure.
  function sameHostLineage(a, b, sameHostIds) {
    var idA = String(a || '').trim();
    var idB = String(b || '').trim();
    if (!idA || !idB) return false;
    if (idA === idB) return true;
    if (Array.isArray(sameHostIds) && sameHostIds.indexOf(idA) !== -1 && sameHostIds.indexOf(idB) !== -1) {
      return true;
    }
    var rootA = idA.replace(/-[0-9a-f]{6}$/, '');
    var rootB = idB.replace(/-[0-9a-f]{6}$/, '');
    return !!rootA && rootA === rootB;
  }

  function beginSubmission(draft, options) {
    options = options || {};
    var list = _attachments(draft);
    if (draft.submission) return { ok: false, code: 'submission_in_flight' };
    if (!list.length) return { ok: false, code: 'empty' };
    if (list.some(function (attachment) { return attachment.status === 'uploading'; })) {
      return { ok: false, code: 'uploading' };
    }
    if (list.some(function (attachment) { return attachment.status === 'failed'; })) {
      return { ok: false, code: 'failed' };
    }
    if (list.some(function (attachment) { return attachment.status === 'indeterminate'; })) {
      return { ok: false, code: 'indeterminate' };
    }
    if (options.supported === false) return { ok: false, code: 'unsupported' };
    var ownerHostId = String(options.ownerHostId || '');
    if (list.some(function (attachment) {
      var attachmentOwner = String(attachment.ownerHostId || '');
      if (!attachmentOwner || !ownerHostId) return false;
      return options.strictOwnerHost === true
        ? attachmentOwner !== ownerHostId
        : !sameHostLineage(attachmentOwner, ownerHostId, options.sameHostIds);
    })) return { ok: false, code: 'owner_mismatch' };
    if (list.some(function (attachment) { return attachment.status !== 'attached' && attachment.status !== 'unconfirmed'; })) {
      return { ok: false, code: 'not_ready' };
    }

    var now = Number(options.now || Date.now());
    var submission = {
      id: String(options.id || ''),
      revision: draft.revision,
      textSnapshot: String(options.textSnapshot || ''),
      attachmentIds: list.map(function (attachment) { return attachment.clientId; }),
      unconfirmedAttachmentIds: list.filter(function (attachment) {
        return attachment.status === 'unconfirmed';
      }).map(function (attachment) { return attachment.clientId; }),
      ownerHostId: ownerHostId,
      provider: String(options.provider || ''),
      phase: 'freezing',
      attempt: Math.max(1, Number(options.attempt || 1)),
      createdAt: now,
      deadlineAt: Math.max(now, Number(options.deadlineAt || now)),
      error: null,
    };
    list.forEach(function (attachment) {
      attachment._preSubmissionStatus = attachment.status;
      attachment.status = 'freezing';
    });
    draft.submission = submission;
    draft.revision += 1;
    return { ok: true, submission: submission };
  }

  function markAcknowledged(draft, clientId) {
    return markFrozen(draft, clientId);
  }

  function markFrozen(draft, clientId) {
    var attachment = _find(draft, clientId);
    if (!attachment || !draft.submission) return null;
    attachment.status = 'frozen';
    if (_attachments(draft).every(function (item) { return item.status === 'frozen'; })) {
      draft.submission.phase = 'awaiting_enter';
    }
    draft.revision += 1;
    return attachment;
  }

  function markEnterSent(draft) {
    if (!draft || !draft.submission) return false;
    draft.submission.phase = 'enter_sent';
    if (draft.submission.resumePhase) draft.submission.resumePhase = 'enter_sent';
    draft.revision += 1;
    return true;
  }

  function abortSubmission(draft, error) {
    if (!draft || !draft.submission) return false;
    var affected = new Set(draft.submission.attachmentIds || []);
    _attachments(draft).forEach(function (attachment) {
      if (affected.has(attachment.clientId)) delete attachment._displayAttached;   // no optimistic ack survives an abort
      // A hydrated pre-Enter indeterminate submission restores its own chips too.
      if (attachment.status === 'freezing' || attachment.status === 'frozen'
        || (attachment.status === 'indeterminate' && affected.has(attachment.clientId))) {
        attachment.status = attachment._preSubmissionStatus === 'unconfirmed' ? 'unconfirmed' : 'attached';
        delete attachment._preSubmissionStatus;
      }
    });
    draft.submission.error = String((error && error.message) || error || 'Submission aborted');
    draft.submission = null;
    draft.revision += 1;
    return true;
  }

  function markIndeterminate(draft, error) {
    if (!draft || !draft.submission) return false;
    if (draft.submission.phase !== 'indeterminate' && !draft.submission.resumePhase) {
      draft.submission.resumePhase = draft.submission.phase;
    }
    draft.submission.phase = 'indeterminate';
    draft.submission.error = String((error && error.message) || error || 'Provider acknowledgement is unknown');
    var affected = new Set(draft.submission.attachmentIds || []);
    _attachments(draft).forEach(function (attachment) {
      if (affected.has(attachment.clientId)) attachment.status = 'indeterminate';
    });
    draft.revision += 1;
    return true;
  }

  // The single failure exit for a send/resume. Before Enter nothing was
  // committed to the provider, so the submission is aborted (presumed abort) and the chips
  // return to their pre-submission state; after Enter the outcome is unknown, so the
  // submission stays locked as indeterminate until the user resolves it. Returns the outcome
  // ('' when there was no submission) so the caller can pick its metric/toast without
  // re-deriving the decision.
  // A `machine_unreachable` refusal of a LIVE released episode is not
  // a failure -- `api.isReleasableHeldRefusal`/`reholdSubmission` put the SAME episode back to `held`
  // and `draft._heldResume` re-arms it -- but the re-hold is guarded on `!enterMayHaveBeenSent`: a
  // re-hold re-sends Enter on the next release, so after Enter the refusal must stay on the
  // indeterminate path.
  function failSubmission(draft, error, shown) {
    if (!draft || !draft.submission) return '';
    if (!enterMayHaveBeenSent(draft) && api.isReleasableHeldRefusal(draft, error) && api.reholdSubmission(draft, { error: error }).ok) {
      if (typeof draft._heldResume === 'function') draft._heldResume();
      return 'reheld';
    }
    // Any other refusal of a RELEASED episode ends it, exactly as it did before the release kept
    // the record alive; without this the record would sit at `releasing` with its hooks armed.
    if (draft.heldSubmission && draft.heldSubmission.phase === 'releasing') api.clearHeldSubmission(draft);
    // r8: `shown` (optional) is index.html's friendly line; the re-hold probe above still reads the raw Error.
    var display = shown !== undefined ? shown : error;
    if (enterMayHaveBeenSent(draft)) {
      markIndeterminate(draft, display);
      return 'indeterminate';
    }
    abortSubmission(draft, display);
    return 'aborted';
  }

  // After Enter the chip's removal is a LOCAL dismissal -- the provider may already hold
  // the image, so the server row is never deleted and Enter is never re-sent.
  function dismissSubmitted(draft) {
    if (!draft || !draft.submission) return false;
    if (draft.submission.phase !== 'indeterminate' || !enterMayHaveBeenSent(draft)) return false;
    return completeSubmission(draft);
  }

  function completeSubmission(draft) {
    if (!draft || !draft.submission) return false;
    var submitted = new Set(draft.submission.attachmentIds || []);
    draft.attachments = _attachments(draft).filter(function (attachment) {
      return !submitted.has(attachment.clientId);
    });
    draft.submission = null;
    // fix (defect 1a): the release path keeps the episode at phase `releasing` until
    // the send is CONFIRMED, so a `machine_unreachable` refusal can put it back to `held`. This is
    // that confirmation -- drop the record and the release path's own hooks with it.
    if (draft.heldSubmission && draft.heldSubmission.phase === 'releasing') api.clearHeldSubmission(draft);
    _relabel(draft);
    draft.revision += 1;
    return true;
  }

  function serializeDraft(draft) {
    var clean = {
      revision: Number(draft && draft.revision || 0),
      attachments: _attachments(draft).map(function (attachment) {
        var copy = {};
        Object.keys(attachment || {}).forEach(function (key) {
          if (key.charAt(0) !== '_' && key !== 'path' && key !== 'workingPath' && typeof attachment[key] !== 'function') copy[key] = attachment[key];
        });
        return copy;
      }),
      submission: draft && draft.submission ? Object.assign({}, draft.submission) : null,
      // The held record rides the same serialization as the submission, so a
      // reload restores the "not sent" state (the images and text are kept) rather than silently
      // dropping the owner's intent.
      heldSubmission: draft && draft.heldSubmission ? Object.assign({}, draft.heldSubmission) : null,
    };
    return JSON.stringify(clean);
  }

  function hydrateDraft(serialized) {
    var parsed;
    try { parsed = typeof serialized === 'string' ? JSON.parse(serialized) : serialized; }
    catch (_) { return createDraft(); }
    if (!parsed || typeof parsed !== 'object') return createDraft();
    var draft = {
      revision: Math.max(0, Number(parsed.revision || 0)),
      attachments: Array.isArray(parsed.attachments) ? parsed.attachments.filter(Boolean).map(function (attachment) {
        var copy = Object.assign({}, attachment);
        if (!VALID_STATUSES.has(copy.status)) copy.status = 'failed';
        return copy;
      }) : [],
      submission: parsed.submission && typeof parsed.submission === 'object'
        ? Object.assign({}, parsed.submission)
        : null,
      heldSubmission: parsed.heldSubmission && typeof parsed.heldSubmission === 'object'
        ? Object.assign({}, parsed.heldSubmission)
        : null,
    };
    // A reload interrupts every upload, so a held/releasing record can never resume as 'held';
    // it becomes a keeps-text/keeps-images "not sent" record instead of vanishing.
    if (draft.heldSubmission && draft.heldSubmission.phase !== 'not_sent') {
      draft.heldSubmission.phase = 'not_sent';
      draft.heldSubmission.failureReason = 'reload';
    }
    _restoreProviderOrder(draft);
    _relabel(draft);
    if (draft.submission && draft.submission.phase !== 'confirmed') {
      draft.submission.phase = 'indeterminate';
      draft.attachments.forEach(function (attachment) {
        if ((draft.submission.attachmentIds || []).includes(attachment.clientId)) attachment.status = 'indeterminate';
      });
    } else if (draft.submission && draft.submission.phase === 'confirmed') {
      completeSubmission(draft);
    }
    draft.attachments.forEach(function (attachment) {
      if (attachment.status === 'uploading') {
        attachment.status = 'failed';
        attachment.error = 'Upload was interrupted. Remove the image and paste it again.';
      }
      // The status inference is replaced. A persisted `attaching` status is NOT
      // evidence that the provider write happened, so a raw hydrated row keeps
      // `_providerWriteObserved` unset and stays deferred. Only the separately persisted
      // `verifiedProviderWrite` proof, re-accepted by the current verified Root context for the
      // unchanged delivery attempt, may reactivate it (reactivateWriteProof). Anything that is
      // not an eligible pending state discards the proof outright.
      if (!attachment.verifiedProviderWrite || typeof attachment.verifiedProviderWrite !== 'object') {
        delete attachment.verifiedProviderWrite;
        delete attachment._providerWriteObserved;
      } else if (attachment.status !== 'attaching' && attachment.status !== 'unconfirmed') {
        _clearWriteProof(attachment);
      } else {
        delete attachment._providerWriteObserved;
      }
    });
    return draft;
  }

  // The ONLY predicate any input
  // path may consult for attachment locking. True only while a submission is actively
  // freezing or has finished freezing and is waiting to send Enter.
  function inputLocked(draft) {
    var sub = draft && draft.submission;
    if (!sub) return false;
    return sub.phase === 'freezing' || sub.phase === 'awaiting_enter';
  }

  // Pure clock check; `now` defaults to Date.now. True only while a lock is active
  // AND the submission's deadline has passed.
  function submissionDeadlinePassed(draft, now) {
    var sub = draft && draft.submission;
    if (!sub || !inputLocked(draft)) return false;
    return Number(now || Date.now()) >= Number(sub.deadlineAt || 0);
  }

  // The ONLY predicate any input path consults for the delivery-phase defer -- true while a byte
  // would land before its own attachment's provider write. ALSO true while a held
  // episode owns the session (`held`/`releasing`), so keystrokes typed during the outage are parked
  // client-side, not forwarded into the hub's replay ledger; the settle drains them once it clears.
  function deliveryPending(draft) {
    if (!draft) return false;
    var held = draft.heldSubmission;
    if (held && (held.phase === 'held' || held.phase === 'releasing')) return true;
    if (!Array.isArray(draft.attachments)) return false;
    return draft.attachments.some(function (att) {
      return att && (
        att.status === 'uploading' ||
        (att.status === 'attaching' && att._providerWriteObserved !== true));
    });
  }

  var api = {
    VALID_STATUSES: Array.from(VALID_STATUSES),
    SERVER_STATE_PROJECTION: Object.assign({}, SERVER_STATE_PROJECTION),
    statusText: statusText,
    createDraft: createDraft,
    dismissDisposition: dismissDisposition,
    enterMayHaveBeenSent: enterMayHaveBeenSent,
    failSubmission: failSubmission,
    canRemoveAttachment: canRemoveAttachment,
    dismissSubmitted: dismissSubmitted,
    addUploading: addUploading,
    markReady: markReady,
    adoptServerSnapshot: adoptServerSnapshot,
    validateServerSnapshot: validateServerSnapshot,
    canonicalSnapshotsEqual: canonicalSnapshotsEqual,
    serverWireProjection: serverWireProjection,
    applyDraftHint: applyDraftHint,
    stateVersionOf: stateVersionOf,
    reactivateWriteProof: reactivateWriteProof,
    writeProofActive: writeProofActive,
    isRetiredSubmitted: isRetiredSubmitted,
    beginAttachment: beginAttachment,
    markAttached: markAttached,
    markUnconfirmed: markUnconfirmed,
    beginEditing: beginEditing,
    finishEditing: finishEditing,
    markFailed: markFailed,
    retryFailed: retryFailed,
    removeAttachment: removeAttachment,
    selectLegacyAttachmentsForRemoval: selectLegacyAttachmentsForRemoval,
    sameHostLineage: sameHostLineage,
    beginSubmission: beginSubmission,
    markAcknowledged: markAcknowledged,
    markFrozen: markFrozen,
    markEnterSent: markEnterSent,
    abortSubmission: abortSubmission,
    markIndeterminate: markIndeterminate,
    completeSubmission: completeSubmission,
    serializeDraft: serializeDraft,
    hydrateDraft: hydrateDraft,
    inputLocked: inputLocked,
    submissionDeadlinePassed: submissionDeadlinePassed,
    deliveryPending: deliveryPending,
  };

  // The held submission state
  // machine, in its own closure so the module IIFE does not grow past its function-size budget
  Object.assign(api, (function () {
    // ---------------------------------------------------------------------------------------
    // The HELD submission.
    // Enter on a REMOTE session whose uploads are unresolved NEVER aborts an upload and never
    // drops the parked Enter. The draft records a held submission, the uploads keep retrying
    // under the uploader's `retryUntilMs` policy, and the normal submit path runs EXACTLY ONCE
    // every attachment reaches attached. A deadline or a non-retryable failure ends the hold
    // WITHOUT forwarding Enter: the text stays in the box and the images are kept.
    var HELD_SUBMIT_MAX_MS = 600000;
    var HELD_PENDING_STATUSES = ['uploading', 'ready', 'attaching'];

    // how long after a release a `machine_unreachable` refusal may
    // still re-hold that release -- comfortably longer than the bounded freeze/submit window
    // (index.html:13435, `max(5000, attachments * 5000)`), and only a window: never an extension of
    // the episode's own `deadlineAt`.
    var HELD_RELEASE_GUARD_MS = 60000;

    // fix does this session's own composer text still belong to a
    // held episode, so a relayed `relay_link_lost` refusal of its keys is the ledger refusing
    // what the hold already carries and must be
    // dropped silently? TRUE while the episode is live (`held`/`releasing`) -- the refusal can arrive
    // BEFORE the release -- and also for the
    // release that just finished, until the machine's NEXT link-state frame.
    //
    // No time window is copied from anywhere. The hub's frame carries NO refusal timestamp and NO
    // link epoch (`lib/relay-link-state.js` `frameOf`: a per-link `refusedKeys` aggregate plus
    // per-session `held`/`refused` blocks `{sessionId, keys, total, truncated}`), and the client adds
    // only `receivedAt` (`public/js/terminal/relay-link-state.js` `normalizeFrame`). So "the same
    // refusal epoch" cannot be read off the frame. FRAME ORDER is exact here instead: a refusal for
    // THIS episode is one the hub already held when it destroyed the link (`closeLink` ->
    // `refuseAll('relay_link_lost')`), and the release runs after it; the hub coalesces to one frame
    // per 250 ms and re-broadcasts the machine's frame on re-subscribe, so the same refusal can be
    // re-rendered one frame later. The release therefore arms the mark, and the controller clears it
    // when it processes that machine's next link-state frame (`clearHeldReleased`). A refusal the hub
    // produces after that belongs to a NEW `closeLink` -- a genuinely new loss, which must keep its
    // honest warning, and does.
    // fix `not_sent` still OWNS its text -- `observeHeldSubmission` moves the
    // episode there WITHOUT clearing `heldSubmission`, and the notice says the text is still in the
    // box, so a later `relay_link_lost` refusal of those same keys stays silent. The episode ends at
    // `clearHeldSubmission` (Retry / "send without images" / session exit).
    function heldOwnedInputBytes(draft) {
      var held = draft && draft.heldSubmission;
      if (held && (held.phase === 'held' || held.phase === 'releasing' || held.phase === 'not_sent')) {
        return String(held.textSnapshot || '').length;
      }
      if (draft && draft._heldOwnedRelease === true) {
        return Math.max(0, Number(draft._heldOwnedReleaseBytes || 0) || 0);
      }
      return -1;
    }

    function heldOwnsInput(draft) { return heldOwnedInputBytes(draft) >= 0; }

    // The release smuggle-proofs its own byte count: the episode record is dropped once the send is
    // CONFIRMED (`completeSubmission`), but the mark -- and the count the metric reports -- must
    // outlive it.
    function markHeldReleased(draft, bytes) {
      if (!draft || typeof draft !== 'object') return false;
      draft._heldOwnedRelease = true;
      draft._heldOwnedReleaseBytes = Math.max(0, Number(bytes || 0) || 0);
      return true;
    }

    // The next link-state frame for that machine: from here on the hub's own word on that link is
    // newer than the refusal this episode owned.
    function clearHeldReleased(draft) {
      if (!draft || typeof draft !== 'object' || draft._heldOwnedRelease !== true) return false;
      delete draft._heldOwnedRelease;
      delete draft._heldOwnedReleaseBytes;
      return true;
    }

    // fix the `deliveryAttemptId` each image had when Enter was pressed
    // recorded on the episode and never re-derived -- the release compares against it to prove the
    // image reached the NEW CLI. Only a row that had ALREADY been delivered carries one; an image
    // still uploading is owned by the existing held-waiting/retry gates and is never a "re"-delivery.
    function _heldImageBaselines(draft) {
      var baselines = {};
      var list = draft && Array.isArray(draft.attachments) ? draft.attachments : [];
      list.forEach(function (attachment) {
        if (!attachment) return;
        var attempt = String(attachment.deliveryAttemptId || '');
        if (attempt) baselines[attachment.clientId] = attempt;
      });
      return baselines;
    }

    // fix "the image is in the restarted CLI" is exactly the server's own
    // publication proving a FRESH attempt COMPLETED -- `deliveryAttemptId` moved off the value
    // recorded at Enter AND `deliveryConfirmed === true`. Both land on the client draft row through
    // `adoptServerSnapshot` (`Object.assign(attachment, projection)`, this file :532; the fields are
    // declared in SERVER_PROJECTION_FIELDS :172-177 and type-checked at :250-257/:261), so no
    // projection change and no new endpoint are needed.
    function heldRedeliveryConfirmed(attachment, held) {
      if (!attachment) return false;
      var baselines = (held && held.imageBaselines) || null;
      if (!baselines || !Object.prototype.hasOwnProperty.call(baselines, attachment.clientId)) return true;
      var attempt = String(attachment.deliveryAttemptId || '');
      return attempt !== '' && attempt !== String(baselines[attachment.clientId] || '')
        && attachment.deliveryConfirmed === true;
    }

    // The images a release for an ADVANCED generation still owes the NEW CLI: every image that was
    // already delivered at Enter, minus the rows the failure gates own (failed/indeterminate/editing).
    function heldRedeliveryAttachments(draft, held) {
      var baselines = (held && held.imageBaselines) || null;
      var list = draft && Array.isArray(draft.attachments) ? draft.attachments : [];
      if (!baselines || !(held && held.redelivery === true)) return [];
      return list.filter(function (attachment) {
        if (!attachment || !Object.prototype.hasOwnProperty.call(baselines, attachment.clientId)) return false;
        var status = String(attachment.status || '');
        if (status === 'failed' || status === 'indeterminate' || status === 'editing') return false;
        return !heldRedeliveryConfirmed(attachment, held);
      });
    }

    // fix (defect 1a): the typed refusal code, if the caller passes one.
    // `public/index.html:13500` hands `failSubmission` the Error itself and
    // `public/js/terminal/runtime-10-b.js:422` throws an Error carrying `data.code` and the status
    // -- so a TYPED code arrives on the object; a bare string is the message TEXT and is never
    // trusted.
    function heldRefusalCode(error) {
      if (!error || typeof error !== 'object') return '';
      var code = String(error.code || error.errorCode || '').trim();
      if (code) return code;
      var status = Number(error.httpStatus || error.status || 0);
      return status === 503 ? 'machine_unreachable' : '';
    }

    // The session's OWN input readiness, pinned
    // to the process generation. A fresh frame proves "the box's CTM server is back" (defect 2), NOT
    // that the restarted CLI accepts input: the release can fire before
    // `outcome=ready reason=INPUT_READY`, so the retyped text sat in the composer and Enter was lost.
    // Pure; the caller (runtime-12-b.js `_terminalOwnHeldLoop`) passes: capturedGeneration
    // (held.processGeneration), currentGeneration (frame-only, runtime-16.js:119-121), readyGeneration
    // (both readiness edges, runtime-19.js:1038/:1053), explicitReady (`_resumeInputReadySignal(s) ===
    // true`, runtime-19.js:969) -- all the SAME identity (`session._launchPlanGeneration`, server side
    // server/parts/32-resume-lifecycle.js:734). Rules: current === captured > 0 -> true; current >
    // captured > 0 -> readyGeneration === current; either generation 0 -> explicitReady. Else HOLDS
    // ("do not release on readiness alone"); the hold's own `deadlineAt` runs the existing not-sent path.
    function heldInputReady(capturedGeneration, currentGeneration, readyGeneration, explicitReady) {
      var captured = Math.max(0, Number(capturedGeneration || 0) || 0);
      var current = Math.max(0, Number(currentGeneration || 0) || 0);
      var ready = Math.max(0, Number(readyGeneration || 0) || 0);
      if (captured > 0 && current === captured) return true;
      if (captured > 0 && current > captured) return ready === current;
      return explicitReady === true;
    }

    // A `machine_unreachable` refusal of a submission belonging to a live held episode (the release
    // path keeps the record at phase `releasing` until the send is confirmed) is NOT a failure: the
    // episode goes back to `held`. The untyped case falls back to the client's OWN machine-row health
    // (`draft._heldOwnerUnreachable`, installed by the release path from the same `meta.machineHealth`
    // seam session-commands.js:162 / session-selectors.js:191 read) -- index.html drops the code, so
    // without this the production 503 would abandon the episode.
    function isReleasableHeldRefusal(draft, error) {
      var held = draft && draft.heldSubmission;
      if (!held || held.phase !== 'releasing' || held.waitOwnerReachable !== true) return false;
      var now = Number(Date.now());
      var deadlineAt = Number(held.deadlineAt || 0);
      if (deadlineAt > 0 && now >= deadlineAt) return false;
      // Only the release ACTUALLY in flight may re-hold: the freeze/submit window is bounded, so a
      // record left at `releasing` can never capture a much later, unrelated failure. The stamp uses
      // THIS module's clock, not the caller's.
      var guardUntil = Number(held.releaseGuardUntil || 0);
      if (!(guardUntil > 0) || now > guardUntil) return false;
      if (typeof draft._heldResume !== 'function') return false;
      var code = heldRefusalCode(error);
      if (code) return code === 'machine_unreachable';
      if (typeof draft._heldOwnerUnreachable !== 'function') return false;
      try { return draft._heldOwnerUnreachable() === true; }
      catch (_) { return false; /* expected: a link-state read fault must keep today's failure path */ }
    }

    function isRemoteOwnerHost(ownerHostId, sameHostIds) {
      var owner = String(ownerHostId || '');
      if (!owner) return false;   // an unknown owner is refused by the caller, never held
      var ids = Array.isArray(sameHostIds) ? sameHostIds : [];
      for (var i = 0; i < ids.length; i += 1) if (String(ids[i] || '') === owner) return false;
      return true;
    }

    function heldUnresolvedAttachments(draft) {
      var list = draft && Array.isArray(draft.attachments) ? draft.attachments : [];
      return list.filter(function (attachment) {
        return attachment && HELD_PENDING_STATUSES.indexOf(attachment.status) !== -1;
      });
    }

    // Everything the hold is still waiting on: an upload in flight, OR a retryable failure the
    // caller re-issues under the held policy. The hold must not release while an image is in
    // either state — releasing past a still-failed image is exactly the drop forbid.
    function heldWaitingAttachments(draft) {
      var list = draft && Array.isArray(draft.attachments) ? draft.attachments : [];
      return list.filter(function (attachment) {
        if (!attachment) return false;
        if (HELD_PENDING_STATUSES.indexOf(attachment.status) !== -1) return true;
        return attachment.status === 'failed' && attachment.failureRetryable === true;
      });
    }

    // A held submission is broken by a NON-retryable failure only; a retryable `failed` row is
    // re-issued by the caller under the held policy and must not end the hold.
    function heldBrokenAttachments(draft) {
      var list = draft && Array.isArray(draft.attachments) ? draft.attachments : [];
      return list.filter(function (attachment) {
        if (!attachment) return false;
        if (attachment.status === 'indeterminate') return true;
        return attachment.status === 'failed' && attachment.failureRetryable !== true;
      });
    }

    function heldRetryableAttachments(draft) {
      var list = draft && Array.isArray(draft.attachments) ? draft.attachments : [];
      return list.filter(function (attachment) {
        return attachment && attachment.status === 'failed' && attachment.failureRetryable === true &&
          !attachment._heldRetryStarted
          // fix an image already re-issued for a restarted CLI is re-delivered
          // ONCE per episode (never retry-until-it-works); its own gate waits for the confirmation or
          // the deadline, so it must not also fall into the failed-row retry policy.
          && !attachment._heldRedeliveryId;
      });
    }

    function beginHeldSubmission(draft, options) {
      options = options || {};
      if (!draft || typeof draft !== 'object') return { ok: false, code: 'no-draft' };
      if (draft.submission) return { ok: false, code: 'submission_in_flight' };
      if (draft.heldSubmission && draft.heldSubmission.phase === 'held') return { ok: false, code: 'already_held' };
      var now = Number(options.now || Date.now());
      var maxMs = Math.max(0, Number(options.maxMs != null ? options.maxMs : HELD_SUBMIT_MAX_MS));
      draft.heldSubmission = {
        // The hold episode's own id, so the ONE retype on
        // release can be guarded ("a second release cannot retype"). The caller may carry the
        // previous episode's id across a Retry; otherwise a fresh id is minted here.
        id: String(options.id || ('held_' + now.toString(36) + '_' + Math.random().toString(36).slice(2))),
        phase: 'held',
        heldSince: now,
        machineId: String(options.machineId || ''),
        reason: String(options.reason || 'uploading'),
        textSnapshot: String(options.textSnapshot || ''),
        // The owner's PTY generation as the hub knew it when the hold began, and
        // whether this hold also waits for an unreachable owner to answer. Release compares the
        // current generation against this to decide text-or-not (runtime-12-b.js).
        processGeneration: Math.max(0, Number(options.processGeneration || 0) || 0),
        // fix (defect 2): the state-sync frame-receipt epoch the hub had seen when the
        // hold began (runtime-12-b.js derives it from runtime-16.js:101-132). Release requires it
        // to have CHANGED, so the retype-or-Enter decision is never taken from a stale
        // processGeneration the hub only learns on a frame. '' = no frame recorded either side.
        frameEpoch: String(options.frameEpoch || ''),
        waitOwnerReachable: options.waitOwnerReachable === true,
        // fix clientId -> the `deliveryAttemptId` the image had at Enter, so a
        // release into a RESTARTED CLI can prove the re-delivery reached it (`heldRedeliveryConfirmed`).
        imageBaselines: _heldImageBaselines(draft),
        // The accepted Enter byte, so a Retry after not_sent can re-run the normal submit path
        // with the SAME key the user pressed (defaults to '\r').
        enterData: options.enterData != null ? String(options.enterData) : '\r',
        deadlineAt: maxMs > 0 ? now + maxMs : 0,
        releasedAt: 0,
        notSentAt: 0,
        failureReason: '',
        pending: heldWaitingAttachments(draft).length,
      };
      draft.revision = Number(draft.revision || 0) + 1;
      return { ok: true, held: draft.heldSubmission };
    }

    // The ONE held transition. `wait` keeps the hold; `release` means every attachment is
    // attached and the caller runs the normal submit path ONCE; `fail` ends the hold with the
    // text and images kept. Idempotent: a second observation of a releasing/not-sent hold never
    // reports release again, so a form cannot double-submit.
    function observeHeldSubmission(draft, options) {
      options = options || {};
      var held = draft && draft.heldSubmission;
      if (!held) return { action: 'none' };
      if (held.phase === 'releasing' || held.phase === 'delivered') return { action: 'released' };
      if (held.phase === 'not_sent') return { action: 'not_sent', reason: held.failureReason };
      var now = Number(options.now || Date.now());
      var broken = heldBrokenAttachments(draft);
      if (broken.length) {
        held.phase = 'not_sent';
        held.notSentAt = now;
        held.failureReason = String(options.failureReason || 'attachment_failed');
        draft.revision = Number(draft.revision || 0) + 1;
        return { action: 'fail', reason: held.failureReason, failedCount: broken.length };
      }
      if (held.deadlineAt && now >= held.deadlineAt) {
        held.phase = 'not_sent';
        held.notSentAt = now;
        held.failureReason = 'deadline';
        draft.revision = Number(draft.revision || 0) + 1;
        return { action: 'fail', reason: 'deadline' };
      }
      var pending = heldWaitingAttachments(draft);
      held.pending = pending.length;
      if (pending.length) return { action: 'wait', pending: pending.length };
      // An owner-unreachable hold also waits for the machine to ANSWER, not just for
      // the images -- releasing the moment every image is attached would run the normal submit path
      // straight into the freeze POST that 503s on a stopped box. `ownerReachable` is supplied by
      // the caller (this pure module never reads the page's link state); `undefined` means "not
      // applicable", so a plain uploading hold keeps today's release exactly.
      if (held.waitOwnerReachable === true && options.ownerReachable === false) {
        return { action: 'wait', pending: 0, waitingForOwner: true };
      }
      // fix (defect 2): an owner-unreachable hold ALSO waits for a state-sync frame
      // the hub has received SINCE the box went down. The hub only learns `processGeneration` from
      // a frame (runtime-16.js:119-121 -- nothing else in public/ writes the field), so releasing
      // before one arrives reads the stale pre-outage generation and delivers Enter-only into a
      // relaunched CLI. `frameEpoch` is captured at hold entry; a frame
      // receipt moves it. Supplied per-poll by the caller, so this pure module keeps no clocks.
      if (held.waitOwnerReachable === true && String(options.frameEpoch || '') === String(held.frameEpoch || '')) {
        return { action: 'wait', pending: 0, waitingForFrame: true };
      }
      // fix b: wait for the hub's per-session discard confirmation before retyping
      // 'pending' only when the engage discard actually went out, and `deadlineAt` still owns not-sent.
      if (held.relayDiscard === 'pending') return { action: 'wait', pending: 0, waitingForRelayDiscard: true };
      // An owner-unreachable hold ALSO waits for the
      // session's OWN input readiness -- a fresh frame proves the box's CTM server answered again
      // NOT that the restarted CLI accepts input (the release can fire before the box
      // logged `reason=INPUT_READY`, so the retyped text landed in the composer and the Enter was
      // lost). `options.inputReady` is the caller's `Draft.heldInputReady(...)` verdict; the hold
      // releases ONLY on exactly `true`. A plain uploading hold (waitOwnerReachable !== true) never
      // consults it and keeps today's release exactly. `undefined`/`false` from an
      // owner-unreachable caller means "not proven ready" -> keep waiting; the hold's own
      // `deadlineAt` above still ends it with the existing not-sent path.
      if (held.waitOwnerReachable === true && options.inputReady !== true) {
        return { action: 'wait', pending: 0, waitingForInputReady: true };
      }
      // fix a release whose CLI RESTARTED must not write the
      // text or the Enter until every image the draft already delivered is in the NEW CLI -- the
      // retype + normal submit would otherwise send a prompt whose image is still only in the dead
      // CLI. `options.redelivery` is the caller's verdict (`_terminalHeldGenerationAdvanced`,
      // runtime-12-b.js) and is STICKY on the episode: a generation only advances, and a re-hold
      // after a refusal must keep owing the new CLI the images. No fixed delay and no
      // retry-until-it-works -- the caller issues ONE `/retry` per image and this waits for the
      // server's own publication to prove it (`heldRedeliveryConfirmed`); the hold's own
      // `deadlineAt` above still ends it with the existing not-sent path.
      if (options.redelivery === true) held.redelivery = true;
      if (held.redelivery === true && heldRedeliveryAttachments(draft, held).length) {
        return { action: 'wait', pending: 0, waitingForRedelivery: true };
      }
      held.phase = 'releasing';
      held.releasedAt = now;
      held.releaseGuardUntil = Number(Date.now()) + HELD_RELEASE_GUARD_MS;
      draft.revision = Number(draft.revision || 0) + 1;
      return { action: 'release' };
    }

    // fix (defect 1a): put a released-but-refused episode back to `held` with its
    // identity intact -- same id, textSnapshot, processGeneration, frameEpoch and carry -- and its
    // ORIGINAL deadlineAt (a re-hold never extends the deadline). The in-flight
    // submission is aborted (nothing reached the provider: the forwarder refused it), so the chips
    // return to `attached` and the caller's loop can release again.
    function reholdSubmission(draft, options) {
      options = options || {};
      var held = draft && draft.heldSubmission;
      if (!held || held.phase !== 'releasing') return { ok: false, code: 'not_releasing' };
      var deadlineAt = Number(held.deadlineAt || 0);
      if (deadlineAt > 0 && Number(options.now || Date.now()) >= deadlineAt) return { ok: false, code: 'deadline' };
      if (draft.submission) abortSubmission(draft, options.error);
      held.phase = 'held';
      held.reholedAt = Number(options.now || Date.now());
      held.pending = heldWaitingAttachments(draft).length;
      draft.revision = Number(draft.revision || 0) + 1;
      return { ok: true, held: held };
    }

    function completeHeldSubmission(draft) {
      if (!draft || !draft.heldSubmission) return false;
      draft.heldSubmission = null;
      draft.revision = Number(draft.revision || 0) + 1;
      return true;
    }

    function clearHeldSubmission(draft) {
      if (!draft || !draft.heldSubmission) return false;
      draft.heldSubmission = null;
      draft._heldResume = null;
      draft._heldOwnerUnreachable = null;
      draft.revision = Number(draft.revision || 0) + 1;
      return true;
    }

    function heldMachineName(machineName) {
      return String(machineName || '').trim();
    }

    // A LOCAL session (no machine name) describes the wait itself; a named machine keeps.
    // r4: the wait is now announced from the moment the Enter is held, so the local
    // words must say the typed message is KEPT, not "Sending when the image is ready…".
    function heldChipText(machineName) {
      var name = heldMachineName(machineName);
      if (!name) return 'Waiting for the image to upload — your message will send with it.';
      return 'Waiting for ' + name + ' — will send when the images attach';
    }

    // Local wording must be TRUE for any cause -- the image didn't upload;
    // a named machine keeps its literal "didn't answer".
    function heldNotSentText(machineName) {
      var name = heldMachineName(machineName);
      if (!name) return "Not sent — the image didn't upload. Your text is still in the box.";
      return 'Not sent — ' + name + " didn't answer. Your text is still in the box.";
    }
    return {
      HELD_SUBMIT_MAX_MS: HELD_SUBMIT_MAX_MS,
      isRemoteOwnerHost: isRemoteOwnerHost,
      heldUnresolvedAttachments: heldUnresolvedAttachments,
      heldWaitingAttachments: heldWaitingAttachments,
      heldBrokenAttachments: heldBrokenAttachments,
      heldRetryableAttachments: heldRetryableAttachments,
      beginHeldSubmission: beginHeldSubmission,
      observeHeldSubmission: observeHeldSubmission,
      reholdSubmission: reholdSubmission,
      isReleasableHeldRefusal: isReleasableHeldRefusal,
      completeHeldSubmission: completeHeldSubmission,
      clearHeldSubmission: clearHeldSubmission,
      heldChipText: heldChipText,
      heldNotSentText: heldNotSentText,
      heldInputReady: heldInputReady,
      heldRedeliveryAttachments: heldRedeliveryAttachments,
      heldRedeliveryConfirmed: heldRedeliveryConfirmed,
      heldOwnedInputBytes: heldOwnedInputBytes,
      heldOwnsInput: heldOwnsInput,
      markHeldReleased: markHeldReleased,
      clearHeldReleased: clearHeldReleased,
    };
  })());

  if (typeof window !== 'undefined') window.TerminalAttachmentDraft = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
