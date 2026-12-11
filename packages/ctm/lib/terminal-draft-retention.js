'use strict';

const path = require('node:path');
const { hasRetainedDraftDeliveryOnHandle } = require('./terminal-draft-delivery-ledger');

function createTerminalDraftRetentionOperations({ enqueueOwnerWrite, TERMINAL_DRAFTS_DIR, _removeFileIfPresent }) {
async function pruneTerminalDraftImages(options = {}) {
  const terminalTtlMs = Math.max(60 * 1000, Number(options.terminalTtlMs || 24 * 60 * 60 * 1000));
  const activeTtlMs = Math.max(terminalTtlMs, Number(options.activeTtlMs || 30 * 24 * 60 * 60 * 1000));
  const now = Number(options.now || Date.now());
  const terminalBefore = new Date(now - terminalTtlMs).toISOString();
  const activeBefore = new Date(now - activeTtlMs).toISOString();
  const rows = await enqueueOwnerWrite('pruneTerminalDraftImages', (d) => {
    const select = d.prepare(`SELECT attachment_id, session_id, state, working_path, revision FROM terminal_draft_images
      WHERE (state IN ('submitted', 'orphaned') AND updated_at < ?)
         OR (state NOT IN ('submitted', 'orphaned') AND updated_at < ?)`);
    const remove = d.prepare('DELETE FROM terminal_draft_images WHERE attachment_id = ?');
    // Retention deletion is a permanent attachment deletion too — it must leave the
    // same unique applied marker, atomically, in this deletion transaction. Attachment ids are
    // never reused, so the deterministic id is stable across retries of the same prune.
    const mark = d.prepare(`INSERT OR IGNORE INTO media_journal_applied
      (journal_id, kind, attachment_id, revision, image_id)
      VALUES (?, 'terminal-draft-purge', ?, ?, NULL)`);
    return d.transaction((terminalCutoff, activeCutoff) => select.all(terminalCutoff, activeCutoff)
      .filter(row => {
        if (hasRetainedDraftDeliveryOnHandle(d, { attachmentId: row.attachment_id })) return false;
        if (remove.run(row.attachment_id).changes !== 1) return false;
        mark.run(`direct-terminal-draft-purge:${String(row.attachment_id)}`, String(row.attachment_id),
          Number(row.revision || 0));
        return true;
      })).immediate(terminalBefore, activeBefore);
  });
  if (!rows.length) return { deleted: 0 };
  await Promise.allSettled(rows.map(row => {
    const resolved = path.resolve(row.working_path);
    const rel = path.relative(path.resolve(TERMINAL_DRAFTS_DIR), resolved);
    return (!rel.startsWith('..') && !path.isAbsolute(rel)) ? _removeFileIfPresent(resolved) : Promise.resolve();
  }));
  return {
    deleted: rows.length,
    items: rows.map(row => ({ attachmentId: row.attachment_id, sessionId: row.session_id, state: row.state })),
  };
}

// Content-addressed blobs can be reused before a new image row is projected.
// Row deletion cannot prove exclusive ownership of their bytes, even in the owner
// transaction. Retain them until cleanup can coordinate with every ingestion lane.
async function deleteImage(id) {
  await enqueueOwnerWrite('deleteImage', d => d.transaction(() => {
    const image = d.prepare('SELECT * FROM images WHERE id = ?').get(id);
    if (!image) return null;
    if (hasRetainedDraftDeliveryOnHandle(d, { imageId: image.id })) {
      throw Object.assign(new Error('Image belongs to a retained physical draft delivery'), {
        code: 'CTM_DRAFT_DELIVERY_RETAINED', status: 409,
      });
    }
    d.prepare('DELETE FROM images WHERE id = ?').run(id);
    return null;
  }).immediate());
}

  return { pruneTerminalDraftImages, deleteImage };
}

module.exports = { createTerminalDraftRetentionOperations };
