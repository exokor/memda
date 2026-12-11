'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { draftRequestKey, validateDraftRequestSessionId } = require('./terminal-draft-request-cancellations');

function draftError(code, message) {
  return Object.assign(new Error(message), { code });
}

function createLegacyTerminalDraftCreate({
  assertOwner, validateImage, identity, getCoreDb, hasCancellation,
  getDraftsDir, saveImageDecoupled, atomicReplace, enqueueOwnerWrite,
  removeFile, publicDraft, withMutationLock,
}) {
  async function _createTerminalDraftImage(options = {}) {
    const ownerHostId = assertOwner(options.sessionId, options);
    const validated = validateImage(options.buffer, options.mimeType || 'image/png');
    const requestId = identity(options.requestId, 'Client request id', { optional: true });
    if (requestId && hasCancellation(options.sessionId, requestId)) {
      throw draftError('CTM_DRAFT_REQUEST_CANCELLED', 'The client cancelled this upload');
    }
    const provider = String(options.provider || '');
    const mode = options.mode === 'path' ? 'path' : 'token';
    const hash = crypto.createHash('sha256').update(validated.buffer).digest('hex');
    if (requestId) {
      const existing = getCoreDb().prepare(
        'SELECT * FROM terminal_draft_images WHERE session_id = ? AND client_request_id = ?'
      ).get(String(options.sessionId), requestId);
      if (existing) {
        if (existing.current_hash !== hash || String(existing.provider || '') !== provider
            || String(existing.mode || 'token') !== mode) {
          throw draftError('CTM_DRAFT_IDEMPOTENCY_CONFLICT', 'Client request id was already used for different image content');
        }
        return publicDraft(existing);
      }
    }
    const attachmentId = crypto.randomUUID();
    const extension = validated.mime === 'image/jpeg' ? '.jpg' : validated.mime === 'image/gif' ? '.gif' : validated.mime === 'image/webp' ? '.webp' : '.png';
    const workingPath = path.join(getDraftsDir(), `${attachmentId}${extension}`);
    const blob = await saveImageDecoupled(0, validated.buffer, options.filename || 'terminal-image.png', validated.mime);
    await atomicReplace(workingPath, validated.buffer);
    try {
      await enqueueOwnerWrite('createTerminalDraftImage', (d) => d.transaction(() => {
        if (requestId && hasCancellation(options.sessionId, requestId, d)) {
          throw draftError('CTM_DRAFT_REQUEST_CANCELLED', 'The client cancelled this upload');
        }
        const image = d.prepare('SELECT id FROM images WHERE file_path = ? ORDER BY id DESC LIMIT 1').get(blob.path);
        d.prepare(`INSERT INTO terminal_draft_images
          (attachment_id, session_id, owner_host_instance_id, provider, mode, provider_ordinal, working_path,
           current_image_id, current_filename, current_hash, mime_type, revision, state, client_request_id, state_version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'ready', ?, 1)`)
          .run(attachmentId, String(options.sessionId), ownerHostId, provider, mode, Number(options.ordinal || 0),
            workingPath, image?.id || null, blob.filename, hash, validated.mime, requestId);
        d.prepare(`INSERT INTO terminal_draft_image_revisions
          (attachment_id, revision, image_id, filename, content_hash, mime_type) VALUES (?, 1, ?, ?, ?, ?)`)
          .run(attachmentId, image?.id || null, blob.filename, hash, validated.mime);
      })());
    } catch (error) {
      await removeFile(workingPath);
      throw error;
    }
    return publicDraft(getCoreDb().prepare('SELECT * FROM terminal_draft_images WHERE attachment_id = ?').get(attachmentId));
  }

  async function createTerminalDraftImage(options = {}) {
    validateDraftRequestSessionId(options.sessionId);
    const requestId = String(options.requestId || '').trim();
    if (!requestId) return _createTerminalDraftImage(options);
    return withMutationLock(draftRequestKey(options.sessionId, requestId), () => _createTerminalDraftImage(options));
  }


  return createTerminalDraftImage;
}

module.exports = { createLegacyTerminalDraftCreate };
