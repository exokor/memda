'use strict';

async function cancelDraftRequestForApi({ sessionId, requestId, runTerminalDraft, orphanTerminalDraft }) {
  const cancellation = await runTerminalDraft('cancel-request', { sessionId, requestId, awaitDispatchDecision: true });
  if (typeof cancellation?.dispatchCancelled !== 'boolean') {
    throw Object.assign(new Error('Draft dispatch cancellation was not confirmed'), {
      code: 'CTM_DRAFT_ADMISSION_UNAVAILABLE', status: 503,
    });
  }
  const { draft, dispatchCancelled } = cancellation;
  if (!dispatchCancelled) return { cancelled: true, dispatchCancelled: false,
    attachmentId: draft?.attachmentId, purged: false, reason: cancellation.reason, attempts: cancellation.attempts };
  if (!draft) return { cancelled: true, dispatchCancelled: true };
  const result = await orphanTerminalDraft(sessionId, draft.attachmentId, undefined, true);
  return { cancelled: true, dispatchCancelled: true,
    attachmentId: draft.attachmentId, purged: result.purged, reason: result.reason };
}

module.exports = { cancelDraftRequestForApi };
