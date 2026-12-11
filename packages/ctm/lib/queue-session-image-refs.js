'use strict';

const crypto = require('node:crypto');

function _queueSubmissionId(sessionId, item, promptText) {
  const itemId = String(item && (item.id || item.runtimeInputId || item.runtime_input_id) || '').trim();
  if (itemId) return `queue:${sessionId}:${itemId}`;
  const digest = crypto.createHash('sha256')
    .update(String(promptText || ''))
    .update('\0')
    .update(JSON.stringify(Array.isArray(item && item.images) ? item.images : []))
    .digest('hex')
    .slice(0, 24);
  return `queue:${sessionId}:${digest}`;
}

function buildQueueSessionImageRefPayload(input = {}) {
  const sessionId = String(input.sessionId || '').trim();
  if (!sessionId) throw new TypeError('sessionId is required');
  const item = input.item && typeof input.item === 'object' ? input.item : {};
  const images = (Array.isArray(item.images) ? item.images : [])
    .filter(image => image && typeof image === 'object')
    .map((image, index) => ({
      id: image.id,
      attachmentId: image.attachmentId || image.attachment_id,
      revision: image.revision || image.attachmentRevision || image.attachment_revision,
      label: image.label || `[Image #${index + 1}]`,
      filename: image.filename || image.name,
      file_path: image.file_path || image.path,
      mimeType: image.mimeType || image.mediaType || image.type,
    }));
  return {
    sessionId,
    submissionId: _queueSubmissionId(sessionId, item, input.promptText),
    submittedAt: Number(input.submittedAt) || Date.now(),
    promptText: String(input.promptText || ''),
    images,
  };
}

function createQueueSessionImageRefRecorder(options = {}) {
  if (typeof options.record !== 'function') throw new TypeError('record is required');
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const notify = typeof options.notify === 'function' ? options.notify : null;
  const maxEntries = Math.max(100, Number(options.maxEntries) || 2000);
  const submissions = new Map();

  return async function recordQueueSessionImageRefs(input = {}) {
    const item = input.item && typeof input.item === 'object' ? input.item : {};
    if (!Array.isArray(item.images) || item.images.length === 0) return { skipped: 'no-images' };
    const payload = buildQueueSessionImageRefPayload({ ...input, submittedAt: input.submittedAt || now() });
    const existing = submissions.get(payload.submissionId);
    if (existing) return existing;

    const pending = Promise.resolve(options.record(payload))
      .then((result) => {
        if (notify) notify(payload.sessionId, result, payload);
        return result;
      })
      .catch((error) => {
        submissions.delete(payload.submissionId);
        throw error;
      });
    submissions.set(payload.submissionId, pending);
    while (submissions.size > maxEntries) {
      submissions.delete(submissions.keys().next().value);
    }
    return pending;
  };
}

module.exports = {
  buildQueueSessionImageRefPayload,
  createQueueSessionImageRefRecorder,
};
