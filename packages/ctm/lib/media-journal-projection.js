'use strict';

// Own the atomic SQLite projection, including deletion markers and causal revision checks.
const { canonicalDraftEqual, readDraftStateVersion } = require('./terminal-draft-lifecycle');
const { hasRetainedDraftDeliveryOnHandle } = require('./terminal-draft-delivery-ledger');
const { recordDraftRequestCancellation, replayDraftRequestCancellation } = require('./terminal-draft-request-cancellations');

function _mediaProjectionImageId(d, item) {
  const filePath = String(item.currentPath || item.path || '');
  const filename = String(item.originalFilename || item.filename || item.currentFilename || 'image.png');
  const mimeType = String(item.mimeType || item.mime || 'image/png');
  const promptId = Number(item.promptId) > 0 ? Number(item.promptId) : null;
  const result = d.prepare('INSERT INTO images (prompt_id, filename, mime_type, file_path) VALUES (?, ?, ?, ?)')
    .run(promptId, filename, mimeType, filePath);
  return Number(result.lastInsertRowid) || null;
}

// The ONE lifecycle comparison every SQL writer uses
// (create / apply / state / delivery). The higher lifecycle version wins; an equal EXPLICIT version
// is canonical-compared with the shared complete projection (equal = idempotent no-op, different =
// protocol diagnostic, never timestamp arbitration); the legacy revision ordering is used only when
// BOTH records are legacy version 0. Content prerequisites are preserved: an older content revision
// can never roll a newer one back.
function _classifyTerminalDraftWrite(existing, item, entryVersion, options = {}) {
  const mode = options.mode === 'state' ? 'state' : 'content';
  const existingVersion = readDraftStateVersion(existing.state_version, 'terminal_draft_images.state_version').version;
  const existingRevision = Number(existing.revision || 0);
  const nextRevision = Number(item.revision || 1);
  if (mode === 'content'
      && (String(existing.session_id) !== String(item.sessionId)
        || String(existing.attachment_id) !== String(item.attachmentId))) {
    return { action: 'conflict', code: 'CTM_DRAFT_IDEMPOTENCY_CONFLICT' };
  }
  if (existingVersion > entryVersion) return { action: 'suppress' };
  if (existingVersion === entryVersion) {
    if (existingVersion > 0) {
      return canonicalDraftEqual(existing, item)
        ? { action: 'noop' }
        : { action: 'conflict', code: 'CTM_MEDIA_PROJECTION_VERSION_CONFLICT' };
    }
    if (mode === 'state') {
      // A state/delivery entry always targets exactly the committed content revision (see the
      // forward-revision note on the versioned path below) — both directions are order violations.
      return existingRevision === nextRevision
        ? { action: 'advance' }
        : { action: 'conflict', code: 'CTM_MEDIA_PROJECTION_OUT_OF_ORDER' };
    }
    if (existingRevision === nextRevision
        && String(existing.current_hash || '') === String(item.currentHash || '')) {
      return { action: 'noop' };
    }
    return existingRevision < nextRevision
      ? { action: 'advance' }
      : { action: 'conflict', code: options.legacyConflictCode || 'CTM_MEDIA_PROJECTION_REVISION_CONFLICT' };
  }
  // The entry is NEWER than the committed row: advance it, but never roll content backwards.
  //
  // A state/delivery entry may NEVER advance content revision. Content revision,
  // working path, current_hash and current_image_id are established by create/apply; if a state
  // projection were allowed to move the revision forward it would write the new revision/path/hash
  // while retaining the OLD current_image_id, and every later lower-versioned content edit would
  // then be classified as suppressed — permanently wedging the attachment. A state/delivery entry
  // whose revision differs from the committed content is a causal-order violation, full stop.
  if (mode === 'state') {
    return existingRevision === nextRevision
      ? { action: 'advance' }
      : { action: 'conflict', code: 'CTM_MEDIA_PROJECTION_OUT_OF_ORDER' };
  }
  if (existingRevision > nextRevision) {
    return { action: 'conflict', code: 'CTM_MEDIA_PROJECTION_REVISION_CONFLICT' };
  }
  return { action: 'advance' };
}

// The ONE canonical writer: persist every canonical field of a draft snapshot at `entryVersion`,
// guarded by the version the caller read. Used by create-replay, apply, state and delivery so all
// four write and compare the same field set.
function _commitTerminalDraftCanonicalOnHandle(d, item, entryVersion, options = {}) {
  const guardVersion = readDraftStateVersion(options.guardVersion, 'terminal_draft_images.state_version').version;
  const imageId = options.imageId === undefined || options.imageId === null
    ? null
    : Number(options.imageId);
  const update = d.prepare(`UPDATE terminal_draft_images
    SET session_id = COALESCE(NULLIF(?, ''), session_id),
        owner_host_instance_id = COALESCE(NULLIF(?, ''), owner_host_instance_id),
        provider = ?, mode = ?, provider_ordinal = ?,
        observed_provider_ordinal = ?, provider_label = ?,
        working_path = COALESCE(NULLIF(?, ''), working_path), current_image_id = ?,
        current_filename = COALESCE(NULLIF(?, ''), current_filename),
        current_hash = COALESCE(NULLIF(?, ''), current_hash),
        mime_type = COALESCE(NULLIF(?, ''), mime_type), revision = ?, state = ?,
        client_request_id = COALESCE(NULLIF(?, ''), client_request_id),
        delivery_attempt_id = ?, state_reason = ?, delivery_confirmed_at = ?,
        submitted_input_id = ?, state_version = ?, updated_at = ?,
        frozen_at = CASE WHEN ? = 'frozen' THEN COALESCE(frozen_at, ?) ELSE frozen_at END
    WHERE attachment_id = ? AND state_version = ?`)
    .run(String(item.sessionId), String(item.ownerHostId || ''), String(item.provider || ''),
      item.mode === 'path' ? 'path' : 'token', Number(item.ordinal || 0),
      item.providerOrdinal == null ? null : Number(item.providerOrdinal), String(item.providerLabel || ''),
      String(item.workingPath || ''), imageId, String(item.currentFilename || ''),
      String(item.currentHash || ''), String(item.mimeType || 'image/png'), Number(item.revision || 1),
      String(item.state || 'ready'), String(item.clientRequestId || ''),
      String(item.deliveryAttemptId || ''), String(item.stateReason || ''),
      item.deliveryConfirmedAt || null, String(item.submittedInputId || ''), entryVersion,
      String(item.updatedAt || new Date().toISOString()),
      String(item.state || ''), String(item.updatedAt || new Date().toISOString()),
      String(item.attachmentId), guardVersion);
  if (update.changes !== 1) {
    throw Object.assign(new Error(`Media projection did not advance: ${item.attachmentId}`), {
      code: 'CTM_MEDIA_PROJECTION_VERSION_CONFLICT',
    });
  }
}

// An applied row of kind terminal-draft-purge is the permanent deletion marker for
// an attachment id. Attachment ids are never reused, so a marker dominates every lifecycle
// version: create/projection must consult it and stale replays consume as a classified no-op.
function _hasPurgedDraftAttachment(d, attachmentId) {
  const id = String(attachmentId || '');
  if (!id) return false;
  return !!d.prepare(`SELECT 1 FROM media_journal_applied
    WHERE kind = 'terminal-draft-purge' AND attachment_id = ? LIMIT 1`).get(id);
}

function listPurgedDraftAttachmentIdsOnHandle(d) {
  return d.prepare(`SELECT DISTINCT attachment_id FROM media_journal_applied
    WHERE kind = 'terminal-draft-purge' AND attachment_id != ''`).all()
    .map(row => String(row.attachment_id));
}

function _purgeTerminalDraftOnHandle(d, item = {}, options = {}) {
  const attachmentId = String(item.attachmentId || '');
  const sessionId = String(item.sessionId || '');
  const revision = Number(item.revision || 1);
  if (hasRetainedDraftDeliveryOnHandle(d, { attachmentId })) {
    return { deleted: false, retained: true, reason: 'dispatch-admitted', cleanupPaths: [] };
  }
  const existing = d.prepare(`SELECT session_id, revision, state, working_path
    FROM terminal_draft_images WHERE attachment_id = ?`).get(attachmentId);
  if (!existing) {
    throw Object.assign(new Error(`Media projection target is missing: ${attachmentId}`), {
      code: 'CTM_MEDIA_PROJECTION_TARGET_MISSING',
    });
  }
  if (String(existing.session_id) !== sessionId || Number(existing.revision) !== revision) {
    throw Object.assign(new Error(`Media projection purge target changed: ${attachmentId}`), {
      code: 'CTM_MEDIA_PROJECTION_REVISION_CONFLICT',
    });
  }
  if (existing.state !== 'orphaned') {
    throw Object.assign(new Error(`Media projection purge requires an orphaned draft: ${attachmentId}`), {
      code: 'CTM_DRAFT_PURGE_STATE',
    });
  }
  const imageRows = d.prepare(`SELECT DISTINCT i.id, i.file_path, i.prompt_id
    FROM terminal_draft_image_revisions r
    JOIN images i ON i.id = r.image_id
    WHERE r.attachment_id = ?`).all(attachmentId);
  const removed = d.prepare(`DELETE FROM terminal_draft_images
    WHERE attachment_id = ? AND session_id = ? AND revision = ? AND state = 'orphaned'`)
    .run(attachmentId, sessionId, revision);
  if (removed.changes !== 1) {
    throw Object.assign(new Error(`Media projection purge did not apply: ${attachmentId}`), {
      code: 'CTM_MEDIA_PROJECTION_REVISION_CONFLICT',
    });
  }
  const cleanupPaths = [];
  const referencedImage = d.prepare(`SELECT 1 FROM terminal_draft_images WHERE current_image_id = ?
    UNION ALL SELECT 1 FROM terminal_draft_image_revisions WHERE image_id = ? LIMIT 1`);
  const removeImage = d.prepare('DELETE FROM images WHERE id = ? AND prompt_id IS NULL');
  const imagesAtPath = d.prepare('SELECT 1 FROM images WHERE file_path = ? LIMIT 1');
  for (const row of imageRows) {
    if (row.prompt_id != null || referencedImage.get(row.id, row.id)) continue;
    if (removeImage.run(row.id).changes === 1 && !imagesAtPath.get(row.file_path)) {
      cleanupPaths.push(row.file_path);
    }
  }
  // A direct (non-journal) deletion writes its own permanent applied marker inside
  // this same transaction. The journal purge path passes no markerJournalId — its own
  // media_journal_applied row IS the marker, so the marker is never inserted twice.
  if (options.markerJournalId) {
    d.prepare(`INSERT OR IGNORE INTO media_journal_applied (journal_id, kind, attachment_id, revision, image_id)
      VALUES (?, 'terminal-draft-purge', ?, ?, NULL)`)
      .run(String(options.markerJournalId), attachmentId, revision);
  }
  return { deleted: true, workingPath: existing.working_path, cleanupPaths };
}

function applyMediaJournalEntryOnHandle(d, entry = {}) {
  const journalId = String(entry.journalId || '').trim();
  const kind = String(entry.kind || '').trim();
  if (!journalId || !kind) throw new TypeError('Media journal entry requires journalId and kind');
  const run = d.transaction(() => {
    const isCancellation = kind === 'terminal-draft-request-cancel';
    const retention = entry.previousWorkingPath && hasRetainedDraftDeliveryOnHandle(d, { workingPath: entry.previousWorkingPath })
      ? { retainedWorkingPaths: [entry.previousWorkingPath] } : {};
    const entryAttachmentId = isCancellation
      ? ''
      : String(entry.attachmentId || entry.draft?.attachmentId || '');
    const prior = d.prepare('SELECT kind, attachment_id, request_session_id, request_id, image_id FROM media_journal_applied WHERE journal_id = ?').get(journalId);
    if (prior) {
      // A duplicate journal id must match attachment identity as well as kind —
      // two different attachments must never collapse onto one applied row.
      if (prior.kind !== kind || (isCancellation
          && (prior.request_session_id !== String(entry.sessionId) || prior.request_id !== String(entry.clientRequestId)))
          || (!isCancellation && String(prior.attachment_id || '') !== entryAttachmentId)) {
        throw Object.assign(new Error('Media journal id was already applied with a different identity'), {
          code: 'CTM_MEDIA_JOURNAL_IDENTITY_CONFLICT',
        });
      }
      return { duplicate: true, applied: false, imageId: Number(prior.image_id) || null, ...retention,
        ...(isCancellation ? replayDraftRequestCancellation(d, {
          sessionId: entry.sessionId, requestId: entry.clientRequestId,
        }) : {}),
      };
    }
    // A permanent purge marker dominates every lifecycle version: any create/apply/state/delivery
    // replay targeting a purged attachment is consumed as a classified no-op and never published.
    // The purge entry itself (and the legacy direct-deletion path that wrote the marker) is exempt.
    if (!isCancellation && kind !== 'terminal-draft-purge' && _hasPurgedDraftAttachment(d, entryAttachmentId)) {
      d.prepare(`INSERT INTO media_journal_applied (journal_id, kind, attachment_id, revision, image_id, request_session_id, request_id)
        VALUES (?, ?, ?, ?, NULL, '', '')`)
        .run(journalId, kind, entryAttachmentId, Number(entry.revision || entry.draft?.revision || 0));
      return { applied: false, duplicate: false, suppressed: true, purged: true, imageId: null, cleanupPaths: [] };
    }
    let imageId = null;
    let cancellation = {};
    const cleanupPaths = [];
    // True when the entry is durable but must not change canonical state (a lower lifecycle
    // version, an idempotent equal-version replay, or a purge-first replay).
    let suppressed = false;
    if (kind === 'terminal-draft-request-cancel') {
      cancellation = recordDraftRequestCancellation(d, {
        sessionId: entry.sessionId, requestId: entry.clientRequestId, cancelledAtMs: entry.tsMs,
      });
    } else if (kind === 'image-row') {
      const requestId = String(entry.requestId || '');
      const contentHash = String(entry.hash || '');
      const persisted = requestId
        ? d.prepare('SELECT content_hash, result_json FROM media_upload_requests WHERE request_id = ?').get(requestId)
        : null;
      if (persisted && persisted.content_hash !== contentHash) {
        throw Object.assign(new Error('Upload request id was already used for different image content'), {
          code: 'CTM_IMAGE_IDEMPOTENCY_CONFLICT',
        });
      }
      if (persisted) {
        try { imageId = Number(JSON.parse(persisted.result_json || '{}').id) || null; }
        catch { console.warn('[media-projection] invalid stored upload receipt JSON'); }
      }
      if (!imageId) {
        imageId = _mediaProjectionImageId(d, {
          promptId: entry.promptId,
          filename: entry.filename,
          mime: entry.mime,
          path: entry.path,
        });
      }
      if (requestId) {
        const persistedResult = { ...(entry.result || {}), id: imageId };
        d.prepare(`INSERT INTO media_upload_requests (request_id, content_hash, result_json)
          VALUES (?, ?, ?)
          ON CONFLICT(request_id) DO UPDATE SET result_json = excluded.result_json`)
          .run(requestId, contentHash, JSON.stringify(persistedResult));
      }
    } else if (kind === 'terminal-draft-create' || kind === 'terminal-draft-apply') {
      const item = entry.draft || {};
      // A malformed/negative/non-numeric/oversized EXPLICIT lifecycle version fails closed here,
      // before any projection write; only an ABSENT legacy version normalizes to 0.
      const entryVersion = readDraftStateVersion(item.stateVersion, 'journal draft stateVersion').version;
      if (kind === 'terminal-draft-create') {
        const existing = d.prepare(`SELECT *
          FROM terminal_draft_images WHERE attachment_id = ?`).get(item.attachmentId);
        if (existing) {
          const verdict = _classifyTerminalDraftWrite(existing, item, entryVersion, { legacyConflictCode: 'CTM_DRAFT_IDEMPOTENCY_CONFLICT' });
          if (verdict.action === 'conflict') {
            throw Object.assign(new Error(`Draft attachment id conflicts with existing content: ${item.attachmentId}`), {
              code: verdict.code,
            });
          }
          if (verdict.action === 'advance') {
            // The entry is a complete newer snapshot, so its content needs its own image row.
            imageId = _mediaProjectionImageId(d, item);
            _commitTerminalDraftCanonicalOnHandle(d, item, entryVersion, { guardVersion: existing.state_version, imageId });
          } else {
            imageId = Number(existing.current_image_id) || null;
            if (verdict.action === 'suppress') suppressed = true;
          }
        } else {
          const requestCollision = item.clientRequestId
            ? d.prepare(`SELECT attachment_id FROM terminal_draft_images
                WHERE session_id = ? AND client_request_id = ?`)
              .get(item.sessionId, item.clientRequestId)
            : null;
          if (requestCollision) {
            throw Object.assign(new Error('Draft request id was already used by another attachment'), {
              code: 'CTM_DRAFT_IDEMPOTENCY_CONFLICT',
            });
          }
          imageId = _mediaProjectionImageId(d, item);
          d.prepare(`INSERT INTO terminal_draft_images
            (attachment_id, session_id, owner_host_instance_id, provider, mode, provider_ordinal,
             observed_provider_ordinal, provider_label, state_version, working_path,
             current_image_id, current_filename, current_hash, mime_type, revision, state, client_request_id,
             delivery_attempt_id, state_reason, delivery_confirmed_at, submitted_input_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(item.attachmentId, item.sessionId, item.ownerHostId, item.provider || '',
              item.mode === 'path' ? 'path' : 'token', Number(item.ordinal || 0),
              item.providerOrdinal == null ? null : Number(item.providerOrdinal), String(item.providerLabel || ''),
              entryVersion,
              item.workingPath, imageId, item.currentFilename, item.currentHash, item.mimeType || 'image/png',
              Number(item.revision || 1), item.state || 'ready', item.clientRequestId || '',
              item.deliveryAttemptId || '', item.stateReason || '', item.deliveryConfirmedAt || null,
              item.submittedInputId || '', item.createdAt || new Date().toISOString(), item.updatedAt || new Date().toISOString());
        }
      } else {
        const existing = d.prepare('SELECT * FROM terminal_draft_images WHERE attachment_id = ?')
          .get(item.attachmentId);
        if (!existing) {
          throw Object.assign(new Error(`Media projection target is missing: ${item.attachmentId}`), {
            code: 'CTM_MEDIA_PROJECTION_TARGET_MISSING',
          });
        }
        const verdict = _classifyTerminalDraftWrite(existing, item, entryVersion);
        if (verdict.action === 'conflict') {
          throw Object.assign(new Error(`Media projection did not advance: ${item.attachmentId}`), {
            code: verdict.code,
          });
        }
        imageId = Number(existing.current_image_id) || null;
        if (verdict.action === 'suppress') suppressed = true;
        if (verdict.action === 'advance') {
          // New content needs its own image row; a same-revision advance reuses the committed one.
          const advanceImageId = Number(item.revision || 1) > Number(existing.revision || 0)
            ? _mediaProjectionImageId(d, item)
            : imageId;
          imageId = advanceImageId;
          _commitTerminalDraftCanonicalOnHandle(d, item, entryVersion, {
            guardVersion: existing.state_version, imageId,
          });
        }
      }
      d.prepare(`INSERT OR IGNORE INTO terminal_draft_image_revisions
        (attachment_id, revision, image_id, filename, content_hash, mime_type, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(item.attachmentId, Number(item.revision || 1), imageId, item.currentFilename,
          item.currentHash, item.mimeType || 'image/png', item.updatedAt || item.createdAt || new Date().toISOString());
    } else if (kind === 'terminal-draft-state' || kind === 'terminal-draft-delivery') {
      const item = entry.draft || {};
      const existing = d.prepare('SELECT * FROM terminal_draft_images WHERE attachment_id = ?').get(item.attachmentId);
      if (!existing) {
        throw Object.assign(new Error(`Media projection target is missing: ${item.attachmentId}`), {
          code: 'CTM_MEDIA_PROJECTION_TARGET_MISSING',
        });
      }
      const entryVersion = readDraftStateVersion(item.stateVersion, 'journal draft stateVersion').version;
      const verdict = _classifyTerminalDraftWrite(existing, item, entryVersion, { mode: 'state' });
      if (verdict.action === 'conflict') {
        throw Object.assign(new Error(`Media projection did not advance: ${item.attachmentId}`), {
          code: verdict.code,
        });
      }
      if (verdict.action === 'suppress') {
        // A newer delivery/state already committed: the delayed older projection is consumed, never
        // applied (independent of content revision or timestamp).
        suppressed = true;
      } else if (verdict.action === 'advance') {
        _commitTerminalDraftCanonicalOnHandle(d, item, entryVersion, {
          guardVersion: existing.state_version,
          imageId: Number(existing.current_image_id) || null,
        });
      }
    } else if (kind === 'terminal-draft-purge') {
      const item = entry.draft || {};
      if (_hasPurgedDraftAttachment(d, String(item.attachmentId || entry.attachmentId || ''))) {
        // The attachment is already permanently deleted (a direct legacy purge marker, or a
        // replayed purge): consume as a classified no-op and never resurrect the row.
        suppressed = true;
      } else {
        const purged = _purgeTerminalDraftOnHandle(d, item);
        if (purged.retained) return { applied: false, duplicate: false, ...purged };
        cleanupPaths.push(...purged.cleanupPaths);
      }
    } else {
      throw new TypeError(`Unknown media journal entry kind: ${kind}`);
    }
    const projectedDraft = entry.draft || {};
    d.prepare(`INSERT INTO media_journal_applied (journal_id, kind, attachment_id, revision, image_id, request_session_id, request_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(journalId, kind, isCancellation
        ? ''
        : String(entry.attachmentId || projectedDraft.attachmentId || ''),
        Number(entry.revision || projectedDraft.revision || 0), imageId,
        isCancellation ? String(entry.sessionId) : '',
        isCancellation ? String(entry.clientRequestId) : '');
    return {
      applied: !suppressed,
      duplicate: false,
      ...(suppressed ? { suppressed: true } : {}),
      imageId,
      deleted: kind === 'terminal-draft-purge' && !suppressed ? true : undefined,
      cleanupPaths,
      ...retention,
      ...cancellation,
    };
  });
  return typeof run.immediate === 'function' ? run.immediate() : run();
}

module.exports = { applyMediaJournalEntryOnHandle, listPurgedDraftAttachmentIdsOnHandle, _purgeTerminalDraftOnHandle };
