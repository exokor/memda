'use strict';

function mediaError(code, message) {
  return Object.assign(new Error(message), { code, status: 503, retryable: true });
}

const REQUIRED_METHODS = [
  'deleteReference', 'deleteRevision', 'deleteThumbnail', 'revokeAccess',
  'countObjectReferences', 'deleteObject', 'verifyAttachmentAbsent',
];

function _qualified(backend) {
  return !!backend && REQUIRED_METHODS.every((method) => typeof backend[method] === 'function');
}

function _attachments(closure) {
  return Array.isArray(closure?.attachments) ? closure.attachments : [];
}

function _exact(item) {
  return !!String(item?.id || item?.attachmentId || '').trim()
    && !!String(item?.objectId || item?.storageObjectId || '').trim();
}

function _normalized(item) {
  return {
    ...item,
    id: String(item?.id || item?.attachmentId || '').trim(),
    revisionId: String(item?.revisionId || '').trim(),
    objectId: String(item?.objectId || item?.storageObjectId || '').trim(),
  };
}

function createPromptPurgeMediaAdapter(options = {}) {
  const backend = options.backend;
  const completed = new Set();

  async function capabilities({ closure } = {}) {
    const attachments = _attachments(closure);
    if (!attachments.length) return { supported: true, provenanceComplete: true };
    const supported = _qualified(backend);
    return {
      supported,
      provenanceComplete: supported && attachments.every(_exact),
    };
  }

  async function purge({ closure, jobId } = {}) {
    const attachments = _attachments(closure).map(_normalized);
    if (!attachments.length) {
      completed.add(String(jobId || ''));
      return { verified: true, attachments: 0 };
    }
    const readiness = await capabilities({ closure });
    if (!readiness.supported || !readiness.provenanceComplete) {
      throw mediaError('media_purge_unavailable', 'Attachment provenance or media deletion is unavailable');
    }
    for (const item of attachments) {
      await backend.revokeAccess(item);
      await backend.deleteReference(item);
      await backend.deleteRevision(item);
      await backend.deleteThumbnail(item);
      const references = Number(await backend.countObjectReferences(item.objectId));
      if (!Number.isFinite(references) || references < 0) {
        throw mediaError('media_reference_count_unverified', 'Attachment reference count is unavailable');
      }
      if (references === 0) await backend.deleteObject(item.objectId);
    }
    const results = await Promise.all(attachments.map((item) => backend.verifyAttachmentAbsent(item)));
    if (results.some((result) => result?.absent !== true)) {
      throw mediaError('media_verification_failed', 'An attachment reference remains');
    }
    completed.add(String(jobId || ''));
    return { verified: true, attachments: attachments.length };
  }

  async function verify({ closure, jobId } = {}) {
    const attachments = _attachments(closure).map(_normalized);
    const key = String(jobId || '');
    if (!completed.has(key)) return { absent: false };
    const results = await Promise.all(attachments.map((item) => backend.verifyAttachmentAbsent(item)));
    const absent = results.every((result) => result?.absent === true);
    if (absent) completed.delete(key);
    return { absent };
  }

  return { capabilities, purge, verify };
}

module.exports = { createPromptPurgeMediaAdapter };
