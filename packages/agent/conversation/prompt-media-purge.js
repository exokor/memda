'use strict';

const attachmentStorage = require('../chat/attachment-storage');

function _text(value) {
  return String(value || '').trim();
}

function _attachments(closure) {
  return Array.isArray(closure?.attachments) ? closure.attachments : [];
}

function _sourceMessageIds(closure) {
  return Array.from(new Set((closure?.sourceMessageIds || []).map(_text).filter(Boolean)));
}

function getPromptMediaReadiness(closure, options = {}) {
  const attachments = _attachments(closure);
  let unqualified = Math.max(0, Number(closure?.mediaUnqualifiedCount || 0) || 0);
  for (const item of attachments) {
    const objectId = _text(item?.objectId || item?.storageObjectId);
    const ownerMessageId = _text(item?.ownerMessageId || item?.sourceMessageId);
    const attachmentId = _text(item?.id || item?.attachmentId);
    if (!objectId || !ownerMessageId || !attachmentId
        || !attachmentStorage.isManagedAttachmentPath(objectId, {
          dataDir: options.dataDir,
          messageId: ownerMessageId,
        })) {
      unqualified += 1;
    }
  }
  return {
    supported: unqualified === 0,
    provenanceComplete: unqualified === 0,
    attachments: attachments.length,
    unqualified,
    reason: unqualified ? 'media_provenance_incomplete' : '',
  };
}

async function purgePromptMedia(closure, options = {}) {
  const readiness = getPromptMediaReadiness(closure, options);
  if (!readiness.supported || !readiness.provenanceComplete) {
    throw Object.assign(new Error('Prompt media provenance is incomplete'), {
      code: 'media_purge_unavailable',
    });
  }
  const ownerMessageIds = new Set();
  for (const item of _attachments(closure)) {
    const objectId = _text(item.objectId || item.storageObjectId);
    const ownerMessageId = _text(item.ownerMessageId || item.sourceMessageId);
    ownerMessageIds.add(ownerMessageId);
    await attachmentStorage.removeAttachmentPath(objectId, { dataDir: options.dataDir });
  }
  for (const sourceMessageId of _sourceMessageIds(closure)) {
    if (attachmentStorage.isManagedAttachmentPath(
      `chat-attachments/${sourceMessageId}/probe`,
      { dataDir: options.dataDir, messageId: sourceMessageId },
    )) ownerMessageIds.add(sourceMessageId);
  }
  for (const messageId of ownerMessageIds) {
    await attachmentStorage.removeAttachmentsForMessageAsync(messageId, { dataDir: options.dataDir });
  }
  const verification = await verifyPromptMediaAbsent(closure, options);
  if (!verification.absent) {
    throw Object.assign(new Error('Prompt media remains after purge'), {
      code: 'media_verification_failed',
    });
  }
  return { verified: true, attachments: readiness.attachments };
}

async function verifyPromptMediaAbsent(closure, options = {}) {
  const hits = { objects: 0, messageDirectories: 0, unqualified: 0 };
  const readiness = getPromptMediaReadiness(closure, options);
  hits.unqualified = readiness.unqualified;
  for (const item of _attachments(closure)) {
    const objectId = _text(item.objectId || item.storageObjectId);
    if (!objectId || !attachmentStorage.isManagedAttachmentPath(objectId, {
      dataDir: options.dataDir,
      messageId: _text(item.ownerMessageId || item.sourceMessageId),
    })) continue;
    if (await attachmentStorage.attachmentPathExists(objectId, { dataDir: options.dataDir })) {
      hits.objects += 1;
    }
  }
  for (const messageId of _sourceMessageIds(closure)) {
    if (!attachmentStorage.isManagedAttachmentPath(
      `chat-attachments/${messageId}/probe`,
      { dataDir: options.dataDir, messageId },
    )) continue;
    if (await attachmentStorage.attachmentsForMessageExist(messageId, { dataDir: options.dataDir })) {
      hits.messageDirectories += 1;
    }
  }
  return { absent: Object.values(hits).every((value) => value === 0), hits };
}

module.exports = {
  getPromptMediaReadiness,
  purgePromptMedia,
  verifyPromptMediaAbsent,
};
