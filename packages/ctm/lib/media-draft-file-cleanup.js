'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { draftRequestKey } = require('./terminal-draft-request-cancellations');

function createMediaDraftFileCleanup({
  drafts, draftRequests, draftsDir, imagesDir, purgedDrafts, onPurgedAttachment,
}) {
  async function removeManagedFile(filePath, root) {
    if (!filePath) return;
    const resolved = path.resolve(filePath);
    const relative = path.relative(root, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return;
    await fs.promises.unlink(resolved).catch(error => {
      if (error?.code !== 'ENOENT') throw error;
    });
  }

  async function forgetPurgedDraft(entry, projected = {}) {
    if (projected.retained === true) return;
    const item = entry.draft || {};
    const attachmentId = String(item.attachmentId || entry.attachmentId || '');
    if (!attachmentId) return;
    // Permanent deletion is attachment-keyed, not session-keyed,
    // and there is exactly ONE tombstone implementation. `onPurgedAttachment` is the store's
    // `purgeDraftFromRegistry`, shared with the boot/receipt path and the projector path, so all
    // three can never disagree about what a permanent deletion invalidates (the registry row plus
    // every request-key alias). The fallback keeps this module usable standalone.
    if (typeof onPurgedAttachment === 'function') {
      onPurgedAttachment(attachmentId);
    } else {
      purgedDrafts?.add(attachmentId);
      const current = drafts.get(attachmentId);
      drafts.delete(attachmentId);
      const requestKeys = new Set();
      for (const candidate of [item, current]) {
        if (candidate?.clientRequestId) requestKeys.add(draftRequestKey(candidate.sessionId, candidate.clientRequestId));
      }
      for (const key of requestKeys) {
        if (draftRequests.get(key)?.attachmentId === attachmentId) draftRequests.delete(key);
      }
    }
    await removeManagedFile(item.workingPath, draftsDir);
    for (const filePath of (projected.cleanupPaths || [])) {
      await removeManagedFile(filePath, imagesDir);
    }
  }


  return { forgetPurgedDraft };
}

module.exports = { createMediaDraftFileCleanup };
