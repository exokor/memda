'use strict';

function readMediaStoreRegistryOperation(db, op, payload = {}) {
  // media_upload_requests + terminal_draft_images are CORE. This op runs on the base
  // owner-worker, so passing db.getDb() would read the base file — post-flip those
  // tables are _retired_split__* there. Use the core handle (pre-flip/flag-off ===
  // getDb(), post-flip === core.db). The functions already default to getDomainDb('core')
  // when no handle is passed, but this dispatch passes one explicitly, overriding it.
  const handle = db.getDomainDb('core');
  if (op === 'hasTerminalDraftRequestCancellation') {
    return db.hasTerminalDraftRequestCancellation(payload.sessionId, payload.requestId, handle);
  }
  if (op === 'loadMediaStoreRegistry') {
    return {
      uploadRequests: db.listMediaUploadRequests(handle),
      drafts: db.loadTerminalDraftRegistry(handle),
      // Permanent deletion markers, loaded before the store merges any pending
      // journal record, so a purged attachment id is never resurrected.
      purgedDraftIds: db.listPurgedDraftAttachmentIds(handle),
    };
  }
  throw new TypeError(`Unknown media-store registry operation: ${op}`);
}

module.exports = { readMediaStoreRegistryOperation };
