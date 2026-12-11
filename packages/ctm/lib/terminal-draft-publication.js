'use strict';

// The ONE
// owner that turns a committed media-store mutation receipt (or a current owned store read) into the
// complete canonical DraftSnapshot wire publication, plus the nested ordered DraftHint that carries
// wait diagnostics and explicit post-write evidence for exactly one delivery attempt.
//
// Enforced here:
//   * allowlist projection — internal/mutable store fields (workingPath, path, currentPath, ...) are
//     structurally dropped, so no receipt shape can leak them onto the wire;
//   * TYPED validation, never coercion (mirrors the client's own snapshot validation): identity/owner
//     are non-empty typed strings <=128, revision a positive safe integer, ordinal a non-negative safe
//     integer, mode exactly 'path'|'token', booleans real booleans, canonical strings typed (and
//     non-empty where the store always supplies them), observed ordinal strictly null or
//     1..1_000_000, label <=64. Identity bytes are never trimmed, lower-cased or rewritten. The one
//     documented normalization is an ABSENT stateVersion -> legacy 0; a present malformed
//     value is rejected;
//   * a publication may not move an attachment's canonical watermark backwards, and a hint may not
//     decorate a newer version/attempt than its own enclosing snapshot;
//   * providerWriteObserved is only ever `true`, only for a state that can actually carry usable
//     proof (delivery_pending/unconfirmed — 'attached' already carries the committed provider
//     acknowledgement), is OR-merged for the exact attempt, and is dropped the moment a
//     ready/failed/orphaned snapshot or a changed attempt makes it unusable;
//   * bookkeeping (watermark, hintSequence, fingerprint, evidence) is committed ONLY after a
//     successful synchronous transport, so a throwing transport leaves the publication retryable;
//   * hintSequence is a positive, strictly increasing counter per live (sessionId, attachmentId);
//     releasing an attachment (purge/retirement) or disposing the publisher releases it.

const DRAFT_STATE_MESSAGE_TYPE = 'terminal-image-draft-state';

// The eight existing server states. No new state is invented here.
const SERVER_DRAFT_STATES = Object.freeze([
  'ready', 'delivery_pending', 'attached', 'unconfirmed', 'failed', 'frozen', 'submitted', 'orphaned',
]);

// The only states whose write evidence is usable: a pending/unconfirmed draft still has input to
// release. 'attached' carries the committed provider acknowledgement instead; every other state has no
// in-flight write to attest.
const PROOF_GRANTING_STATES = Object.freeze(['delivery_pending', 'unconfirmed']);

// Published wait diagnostics: exactly the reconciler's WAIT_REASONS plus 'none'.
const PUBLICATION_WAIT_REASONS = Object.freeze([
  'none', 'provider_busy', 'approval_open', 'choice_open', 'restoring', 'resuming', 'ack_blind',
  'composer_unknown',
]);

// Existing store contracts (lib/media-draft-owner.js): observed ordinal is 1..1_000_000 or null, the
// scanner label is a bounded string.
const { DRAFT_OBSERVED_ORDINAL_MAX: MAX_OBSERVED_ORDINAL } = require('@memda/shared/protocol/ws-schema');
const MAX_PROVIDER_LABEL = 64;
const MAX_IDENTITY_LENGTH = 128;
// Sanity ceiling for the unbounded free-text canonical fields (provider/stateReason/etag/urls/...):
// the store bounds none of them itself, so this only stops a pathological payload while staying far
// above anything a real row carries.
const MAX_CANONICAL_STRING = 4096;
const DRAFT_IDENTITY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

// DraftSnapshot — the complete allowlist, in contract order.
const DRAFT_SNAPSHOT_FIELDS = Object.freeze([
  'attachmentId', 'sessionId', 'ownerHostId', 'clientRequestId', 'deliveryAttemptId', 'submittedInputId',
  'stateVersion',
  'revision', 'etag', 'state',
  'provider', 'mode', 'ordinal', 'providerOrdinal', 'providerLabel',
  'deliveryConfirmed', 'deliveryConfirmedAt', 'stateReason',
  'mimeType', 'previewUrl', 'editable', 'createdAt', 'updatedAt',
]);

// Fields a receipt must carry explicitly. stateVersion is deliberately absent: an incomplete
// record normalizes to legacy version 0.
const REQUIRED_SNAPSHOT_FIELDS = Object.freeze(
  DRAFT_SNAPSHOT_FIELDS.filter(field => field !== 'stateVersion'),
);

const INTERNAL_RECEIPT_FIELDS = Object.freeze([
  'workingPath', 'path', 'currentPath', 'currentFilename', 'currentHash', 'clientRequestHash',
  'filename', 'contentHash',
]);

function draftPublicationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalid(message) {
  return draftPublicationError('CTM_DRAFT_PUBLICATION_INVALID', message);
}

// Typed string, never coerced. Lengths are enforced on the raw value: identity bytes are never
// trimmed, lower-cased or otherwise rewritten.
function typedString(value, label, { minLength = 0, maxLength = 0 } = {}) {
  if (typeof value !== 'string') throw invalid(`${label} must be a string`);
  if (value.length < minLength) throw invalid(`${label} is empty`);
  if (maxLength && value.length > maxLength) throw invalid(`${label} is too long`);
  return value;
}

function typedIdentity(value, label) {
  if (typeof value !== 'string' || !DRAFT_IDENTITY_PATTERN.test(value)) {
    throw draftPublicationError('CTM_DRAFT_PUBLICATION_IDENTITY_INVALID', `${label} is invalid`);
  }
  return value;
}

// Session ids are NOT charset-restricted by the store (lib/terminal-draft-request-cancellations.js
// only requires non-empty and unambiguous) — mirror exactly that contract instead of inventing a
// narrower one that would drop real sessions.
function typedSessionId(value) {
  if (typeof value !== 'string' || !value || value !== value.trim()) {
    throw draftPublicationError('CTM_DRAFT_PUBLICATION_IDENTITY_INVALID', 'Session id is invalid');
  }
  if (value.length > MAX_IDENTITY_LENGTH) {
    throw draftPublicationError('CTM_DRAFT_PUBLICATION_IDENTITY_INVALID', 'Session id is too long');
  }
  return value;
}

function typedBoolean(value, label) {
  if (typeof value !== 'boolean') throw invalid(`${label} must be a boolean`);
  return value;
}

function typedCount(value, label, { positive = false } = {}) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
    throw invalid(`${label} must be a ${positive ? 'positive' : 'non-negative'} safe integer`);
  }
  return value;
}

/**
 * Lifecycle-version reader: the FIELD being ABSENT is the
 * only documented normalization (legacy record -> version 0). An OWN property that is present with a
 * null/undefined/string/fraction/negative/out-of-range value is malformed and rejected — a record that
 * claims to carry a lifecycle version must carry a real one.
 */
function readSnapshotStateVersion(receipt, hasOwnVersion) {
  if (!hasOwnVersion) return 0;
  const value = receipt.stateVersion;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw draftPublicationError('CTM_DRAFT_STATE_VERSION_INVALID', 'draft publication lifecycle version is invalid');
  }
  return value;
}

/** Strictly null, or a real observed ordinal inside the store's own bound. */
function observedOrdinalOrThrow(value) {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_OBSERVED_ORDINAL) {
    throw invalid('Observed provider ordinal is invalid');
  }
  return value;
}

/**
 * Build the canonical, allowlisted DraftSnapshot for one committed receipt.
 * Throws CTM_DRAFT_PUBLICATION_INCOMPLETE / _INVALID / _IDENTITY_INVALID / _STATE_VERSION_INVALID —
 * a caller that cannot produce a complete, correctly typed snapshot must publish nothing.
 */
function normalizePublicationSnapshot(receipt, label = 'draft publication receipt') {
  if (!receipt || typeof receipt !== 'object') {
    throw draftPublicationError('CTM_DRAFT_PUBLICATION_INCOMPLETE', `${label} is missing`);
  }
  // Presence is checked with hasOwnProperty (never truthiness): an own-but-undefined canonical field
  // is an incomplete projection, and `{stateVersion: null}` is explicitly NOT a legacy record.
  const hasOwnVersion = Object.prototype.hasOwnProperty.call(receipt, 'stateVersion');
  const missing = REQUIRED_SNAPSHOT_FIELDS.filter(field =>
    !Object.prototype.hasOwnProperty.call(receipt, field) || receipt[field] === undefined);
  if (missing.length) {
    throw draftPublicationError('CTM_DRAFT_PUBLICATION_INCOMPLETE', `${label} is missing ${missing.join(', ')}`);
  }
  if (typeof receipt.state !== 'string' || !SERVER_DRAFT_STATES.includes(receipt.state)) {
    throw invalid(`${label} has an unknown state`);
  }
  if (typeof receipt.mode !== 'string' || (receipt.mode !== 'path' && receipt.mode !== 'token')) {
    throw invalid(`${label} mode must be exactly 'path' or 'token'`);
  }
  const snapshot = {
    attachmentId: typedIdentity(receipt.attachmentId, 'Attachment id'),
    sessionId: typedSessionId(receipt.sessionId),
    ownerHostId: typedString(receipt.ownerHostId, 'Owner host id', { minLength: 1, maxLength: MAX_IDENTITY_LENGTH }),
    clientRequestId: typedString(receipt.clientRequestId, 'Client request id', { maxLength: MAX_IDENTITY_LENGTH }),
    deliveryAttemptId: typedString(receipt.deliveryAttemptId, 'Delivery attempt id', { maxLength: MAX_CANONICAL_STRING }),
    submittedInputId: typedString(receipt.submittedInputId, 'Submitted input id', { maxLength: MAX_CANONICAL_STRING }),
    stateVersion: readSnapshotStateVersion(receipt, hasOwnVersion),
    revision: typedCount(receipt.revision, `${label} revision`, { positive: true }),
    etag: typedString(receipt.etag, 'ETag', { minLength: 1, maxLength: MAX_CANONICAL_STRING }),
    state: receipt.state,
    provider: typedString(receipt.provider, 'Provider', { maxLength: MAX_CANONICAL_STRING }),
    mode: receipt.mode,
    ordinal: typedCount(receipt.ordinal, `${label} ordinal`),
    providerOrdinal: observedOrdinalOrThrow(receipt.providerOrdinal),
    providerLabel: typedString(receipt.providerLabel, 'Provider label', { maxLength: MAX_PROVIDER_LABEL }),
    deliveryConfirmed: typedBoolean(receipt.deliveryConfirmed, 'deliveryConfirmed'),
    deliveryConfirmedAt: typedString(receipt.deliveryConfirmedAt, 'deliveryConfirmedAt', { maxLength: MAX_CANONICAL_STRING }),
    stateReason: typedString(receipt.stateReason, 'stateReason', { maxLength: MAX_CANONICAL_STRING }),
    mimeType: typedString(receipt.mimeType, 'mimeType', { minLength: 1, maxLength: MAX_CANONICAL_STRING }),
    previewUrl: typedString(receipt.previewUrl, 'previewUrl', { minLength: 1, maxLength: MAX_CANONICAL_STRING }),
    editable: typedBoolean(receipt.editable, 'editable'),
    createdAt: typedString(receipt.createdAt, 'createdAt', { minLength: 1, maxLength: MAX_CANONICAL_STRING }),
    updatedAt: typedString(receipt.updatedAt, 'updatedAt', { minLength: 1, maxLength: MAX_CANONICAL_STRING }),
  };
  if (Object.prototype.hasOwnProperty.call(receipt, 'legacyUnconfirmed')) {
    snapshot.legacyUnconfirmed = typedBoolean(receipt.legacyUnconfirmed, 'legacyUnconfirmed');
  }
  // Belt-and-braces: the projection is built from the allowlist above, so an internal field can only
  // appear here if someone adds it to DRAFT_SNAPSHOT_FIELDS. Fail loudly instead.
  for (const field of INTERNAL_RECEIPT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(snapshot, field)) {
      throw invalid(`${label} would expose ${field}`);
    }
  }
  return Object.freeze(snapshot);
}

function snapshotFingerprint(snapshot) {
  return DRAFT_SNAPSHOT_FIELDS.concat(['legacyUnconfirmed']).map(field => `${field}=${JSON.stringify(snapshot[field])}`).join('\u0001');
}

function hintRequestOf(hint) {
  if (hint == null) return { waitReason: '', providerWriteObserved: false };
  if (typeof hint !== 'object') throw invalid('Publication hint must be an object');
  const waitReason = hint.waitReason === undefined || hint.waitReason === null ? '' : hint.waitReason;
  if (typeof waitReason !== 'string') throw invalid('Publication wait reason must be a string');
  if (waitReason && !PUBLICATION_WAIT_REASONS.includes(waitReason)) {
    throw invalid(`Unknown wait reason ${waitReason}`);
  }
  if (hint.providerWriteObserved !== undefined && typeof hint.providerWriteObserved !== 'boolean') {
    throw invalid('providerWriteObserved must be a boolean');
  }
  return { waitReason, providerWriteObserved: hint.providerWriteObserved === true };
}

/**
 * The shared "this committed receipt may be published" projection. Both server mutation lanes (the
 * media-store write-behind lane and the legacy per-operation lane) route through this, so legacy
 * coverage cannot drift from the primary lane. Returns null when the caller is not holding a
 * committed receipt.
 */
function draftReceiptPublication(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  if (typeof receipt.attachmentId !== 'string' || typeof receipt.sessionId !== 'string') return null;
  return { sessionId: receipt.sessionId, attachmentId: receipt.attachmentId, kind: 'committed', hint: null };
}

/**
 * The only states that may carry usable write proof. Shared with the write-proof tracker's publish
 * guard (lib/terminal-draft-publication-write-proof.js) so the two can never disagree.
 */
function proofGrantingState(state) {
  return PROOF_GRANTING_STATES.includes(state);
}

function createTerminalDraftPublisher(deps = {}) {
  const { transport, isAdmitted = null, now = () => Date.now(), log = () => {} } = deps;
  if (typeof transport !== 'function') {
    throw new Error('terminal-draft-publication requires a transport');
  }
  if (isAdmitted !== null && typeof isAdmitted !== 'function') {
    throw new Error('terminal-draft-publication isAdmitted must be a function');
  }

  // attachmentId -> publication bookkeeping (watermark + hint sequence + usable evidence). Attachment
  // ids are never reused, so this map is bounded by the drafts the store itself still holds;
  // release()/releaseSession()/dispose() retract ownership for purged, retired and shut-down
  // attachments, and `isAdmitted` re-checks current ownership on EVERY publication.
  const tracked = new Map();
  let disposed = false;

  function entryFor(attachmentId) {
    return tracked.get(attachmentId) || null;
  }

  /**
   * Publish one canonical snapshot (kind 'committed', from a successful mutation receipt) or one
   * wait-only/diagnostic hint on the current canonical snapshot (kind 'hint').
   *
   * request = { sessionId, attachmentId, kind, receipt, hint }
   *   hint — { waitReason?, providerWriteObserved? }; stateVersion/attemptId/hintSequence are always
   *          stamped from the receipt, never accepted from the caller.
   * Returns { published, reason, message? } — never throws for a caller-supplied payload.
   */
  function publish(request = {}) {
    if (disposed) return { published: false, reason: 'disposed' };
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId : '';
    const attachmentId = typeof request.attachmentId === 'string' ? request.attachmentId : '';
    if (!sessionId || !attachmentId) return { published: false, reason: 'identity-missing' };

    let snapshot;
    let requested;
    try {
      snapshot = normalizePublicationSnapshot(request.receipt, 'draft publication receipt');
      requested = hintRequestOf(request.hint);
    } catch (error) {
      log('publish-invalid', { sessionId, attachmentId, code: error.code, message: error.message });
      return { published: false, reason: 'invalid', error };
    }
    // An exact identity match is required: a callback bound to a different session/attachment (or a
    // replayed id) can never decorate this attachment's state.
    if (snapshot.sessionId !== sessionId || snapshot.attachmentId !== attachmentId) {
      log('publish-identity-mismatch', { sessionId, attachmentId });
      return { published: false, reason: 'identity-mismatch' };
    }
    // Proof without an attempt is not proof: a wait before any attempt carries attemptId ''.
    if (requested.providerWriteObserved && !snapshot.deliveryAttemptId) {
      log('publish-write-evidence-without-attempt', { sessionId, attachmentId });
      return { published: false, reason: 'write-evidence-without-attempt' };
    }
    // A state that cannot carry usable proof may not be handed one: rejecting is louder than silently
    // clearing it, and 'attached' already carries the committed provider acknowledgement.
    if (requested.providerWriteObserved && !proofGrantingState(snapshot.state)) {
      log('publish-write-evidence-state', { sessionId, attachmentId, state: snapshot.state });
      return { published: false, reason: 'write-evidence-state' };
    }

    const entry = tracked.get(attachmentId);
    if (entry && entry.sessionId !== sessionId) return { published: false, reason: 'identity-mismatch' };
    // Ownership fence: a tick may read rows and then await the composer probe, so the
    // retire/purge can land BEFORE this attachment's first publication ever happened — a
    // "has it been published before?" watermark cannot fence that. The AUTHORITY answers here, with
    // the snapshot, and may be async (the legacy lane asks the DB owner). A refusal also drops the live
    // bookkeeping instead of keeping a tombstone (permanent purge markers come later; retirement is
    // durable in the owner's own fence).
    if (isAdmitted && !isAdmitted({ sessionId, attachmentId, snapshot })) {
      tracked.delete(attachmentId);
      return { published: false, reason: 'not-admitted' };
    }
    // A lower canonical version can never replace newer state — the "captured older callback
    // versus a newer attempt/version" fence.
    if (entry && snapshot.stateVersion < entry.latestVersion) {
      log('publish-stale-version', { sessionId, attachmentId, version: snapshot.stateVersion, latestVersion: entry.latestVersion });
      return { published: false, reason: 'stale-version' };
    }
    const fingerprint = snapshotFingerprint(snapshot);
    // Equal canonical version with conflicting canonical content is a protocol diagnostic, not
    // timestamp arbitration; nothing is published for it.
    if (entry && snapshot.stateVersion === entry.latestVersion
        && entry.fingerprint && entry.fingerprint !== fingerprint) {
      log('publish-version-conflict', { sessionId, attachmentId, version: snapshot.stateVersion });
      return { published: false, reason: 'version-conflict' };
    }

    // Evidence: kept only while the CURRENT snapshot's state can still use it and the attempt matches;
    // OR-merged with whatever the caller explicitly attested.
    let evidence = entry && entry.evidence ? entry.evidence : null;
    if (!proofGrantingState(snapshot.state) || !evidence || evidence.attemptId !== snapshot.deliveryAttemptId) {
      evidence = null;
    }
    if (requested.providerWriteObserved) {
      evidence = { attemptId: snapshot.deliveryAttemptId, stateVersion: snapshot.stateVersion };
    }
    const proofForThisAttempt = proofGrantingState(snapshot.state) && evidence
      && evidence.attemptId === snapshot.deliveryAttemptId;

    const wantsHint = Boolean(requested.waitReason) || Boolean(proofForThisAttempt);
    // The diagnostic is whatever THIS publication was asked to say — never a sticky value carried
    // over from an older hint.
    const waitReason = requested.waitReason || 'none';
    const hintKey = wantsHint ? `${waitReason}|${proofForThisAttempt ? 'write' : 'none'}` : null;

    // Idempotent no-op (identical canonical snapshot and identical hint content): nothing new to say.
    if (entry && entry.fingerprint === fingerprint && entry.hintKey === hintKey) {
      return { published: false, reason: 'duplicate' };
    }

    const hintSequence = wantsHint
      ? (entry && Number.isSafeInteger(entry.hintSequence) ? entry.hintSequence : 0) + 1
      : (entry ? entry.hintSequence : 0);
    const hint = wantsHint ? Object.freeze({
      stateVersion: snapshot.stateVersion,
      deliveryAttemptId: snapshot.deliveryAttemptId,
      hintSequence,
      waitReason,
      ...(proofForThisAttempt ? { providerWriteObserved: true } : {}),
    }) : null;

    const message = {
      type: DRAFT_STATE_MESSAGE_TYPE,
      id: sessionId,
      attachmentId,
      ...snapshot,
      // Legacy top-level projection of the nested hint's wait diagnostic: the existing client reads
      // msg.waitReason and the delivery_pending/attached/failed handlers read
      // msg.state/providerOrdinal/providerLabel, so the canonical snapshot stays wire-compatible.
      waitReason: hint ? hint.waitReason : 'none',
      ...(hint && hint.providerWriteObserved ? { providerWriteObserved: true } : {}),
      ...(hint ? { hint } : {}),
      timestamp: now(),
    };

    // Bookkeeping commits ONLY after the transport actually accepted the message: a throwing
    // transport must leave the publication retryable (never recorded as "already sent").
    try {
      transport({ sessionId, attachmentId, message });
    } catch (error) {
      log('publish-transport-error', { sessionId, attachmentId, message: error && error.message });
      return { published: false, reason: 'transport-error', error };
    }

    tracked.set(attachmentId, {
      sessionId,
      released: false,
      latestVersion: snapshot.stateVersion,
      latestAttemptId: snapshot.deliveryAttemptId,
      hintSequence,
      waitReason,
      fingerprint,
      hintKey,
      evidence: proofForThisAttempt ? evidence : null,
    });
    return { published: true, reason: 'published', message };
  }

  /**
   * Release publication ownership for one attachment (purge / retirement / session destroy). The
   * entry — watermark, hint counter and write evidence — is dropped outright; a late callback is
   * fenced by the authoritative `isAdmitted` check rather than by a retained tombstone, so nothing
   * accumulates here for the lifetime of the process. `sessionId == null` matches any session.
   */
  function release(sessionId, attachmentId) {
    const key = typeof attachmentId === 'string' ? attachmentId : '';
    const entry = tracked.get(key);
    if (!entry) return false;
    if (sessionId != null && String(sessionId) !== entry.sessionId) return false;
    tracked.delete(key);
    return true;
  }

  /** Release every attachment of a retiring session (runtime session retirement / destroy). */
  function releaseSession(sessionId) {
    const normalized = String(sessionId == null ? '' : sessionId);
    let released = 0;
    for (const [attachmentId, entry] of [...tracked]) {
      if (entry.sessionId !== normalized) continue;
      tracked.delete(attachmentId);
      released += 1;
    }
    return released;
  }

  function dispose() {
    disposed = true;
    tracked.clear();
  }

  return {
    publish,
    release,
    releaseSession,
    dispose,
    // introspection / test hooks -- not part of the runtime publication contract
    hintSequenceFor: (sessionId, attachmentId) => {
      const entry = entryFor(typeof attachmentId === 'string' ? attachmentId : '');
      return entry ? entry.hintSequence : 0;
    },
    trackedCount: () => {
      return tracked.size;
    },
    isDisposed: () => disposed,
  };
}

/**
 * The publication hook a delivery lifecycle calls. It is the ONE definition of "hand this receipt to
 * the publication owner, and never let a publication failure escape into delivery": the store mutation
 * it reports on has already committed, and the caller's next tick re-reads the store either way.
 * Deps: publish — the owner's `publish(request)` (any return is passed through); log — optional.
 */
function createDraftPublicationHook({ publish, log = () => {} } = {}) {
  if (typeof publish !== 'function') throw new Error('createDraftPublicationHook requires publish');
  return async function publishSnapshot(sessionId, attachmentId, kind, receipt, hint) {
    try {
      return await publish(sessionId, attachmentId, { kind, receipt: receipt || null, hint: hint || null });
    } catch (error) {
      log('publish-error', {
        sessionId, attachmentId, kind,
        message: error && error.message ? error.message : String(error),
      });
      return { published: false, reason: 'threw' };
    }
  };
}

module.exports = {
  createTerminalDraftPublisher,
  createDraftPublicationHook,
  normalizePublicationSnapshot,
  draftReceiptPublication,
  proofGrantingState,
  draftPublicationError,
  snapshotFingerprint,
  DRAFT_STATE_MESSAGE_TYPE,
  DRAFT_SNAPSHOT_FIELDS,
  SERVER_DRAFT_STATES,
  PROOF_GRANTING_STATES,
  PUBLICATION_WAIT_REASONS,
  INTERNAL_RECEIPT_FIELDS,
  MAX_OBSERVED_ORDINAL,
  MAX_PROVIDER_LABEL,
  MAX_IDENTITY_LENGTH,
};
