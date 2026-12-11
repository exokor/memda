'use strict';

function terminalDraftHttpStatus(error) {
  if (!error) return 500;
  if (error.code === 'CTM_MAIN_DB_REQUEST_FORBIDDEN') return 501;
  if (error.code === 'CTM_OWNERSHIP_UNAVAILABLE' || error.code === 'CTM_DB_OWNER_UNAVAILABLE' ||
      error.code === 'CTM_MEDIA_JOURNAL_UNAVAILABLE' || error.code === 'CTM_DRAFT_ADMISSION_UNAVAILABLE') return 503;
  if (error.code === 'CTM_DRAFT_NOT_FOUND' || error.code === 'CTM_DRAFT_SESSION_NOT_FOUND') return 404;
  if (error.code === 'CTM_DRAFT_PURGED') return 410;
  if (error.code === 'CTM_DRAFT_SESSION_RETIRING' || error.code === 'CTM_DRAFT_DELIVERY_NOT_ADMITTED' ||
      error.code === 'CTM_DRAFT_DELIVERY_RETAINED') return 409;
  if (error.code === 'CTM_SESSION_OWNER_MISMATCH') return 409;
  if (error.code === 'CTM_DRAFT_REVISION_CONFLICT') return 412;
  // CTM_IMAGE_IDEMPOTENCY_CONFLICT is the legacy/mobile lanes' equivalent of the draft
  // lane's idempotency conflict (media-store requestId dedupe) — same 409 semantic
  // (lane-parity: distinguishable from a malformed 400 without inspecting `code`).
  if (error.code === 'CTM_DRAFT_IDEMPOTENCY_CONFLICT' || error.code === 'CTM_IMAGE_IDEMPOTENCY_CONFLICT' ||
      error.code === 'CTM_DRAFT_DELIVERY_SUPERSEDED' ||
      error.code === 'CTM_DRAFT_DELIVERY_STATE') return 409;
  if (error.code === 'CTM_DRAFT_FROZEN' || error.code === 'CTM_DRAFT_REQUEST_CANCELLED') return 409;
  if (error.code === 'CTM_DRAFT_IMAGE_INVALID' || error.code === 'CTM_DRAFT_SESSION_REQUIRED' ||
      error.code === 'CTM_DRAFT_IDENTITY_INVALID' || error.code === 'CTM_DRAFT_DELIVERY_OUTCOME_INVALID') return 400;
  return 500;
}

module.exports = { terminalDraftHttpStatus };
