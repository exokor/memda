'use strict';

// Reservation publication stays early by default; callers may join its existing SQL projection.
function createDraftDeliveryBegin({
  assertOpen, assertDraftOwner, assertNotRetiring, draftIdentity, requireDraft, assertNotPurged,
  publicDraft, awaitDraftProjection, draftError, stampDraftMutation, journal,
  publishDraft, schedule,
}) {
  async function beginDraftDeliveryUnlocked(input = {}) {
    assertOpen();
    await assertDraftOwner(input.sessionId);
    assertNotRetiring(input.sessionId);
    const attemptId = draftIdentity(input.attemptId, 'Delivery attempt id');
    const item = requireDraft(input.sessionId, input.attachmentId);
    assertNotPurged(item.attachmentId);
    if (item.state === 'delivery_pending' && item.deliveryAttemptId === attemptId) {
      if (input.awaitProjection) await awaitDraftProjection(item);
      return publicDraft(item);
    }
    if (item.state === 'delivery_pending' && item.deliveryAttemptId !== attemptId
        && String(input.supersedeAttemptId || '') !== item.deliveryAttemptId) {
      throw draftError('CTM_DRAFT_DELIVERY_IN_FLIGHT',
        'Another delivery attempt is already in flight for this image', publicDraft(item));
    }
    if (!['ready', 'failed', 'delivery_pending'].includes(item.state)) {
      throw draftError('CTM_DRAFT_DELIVERY_STATE', 'Image draft cannot start provider delivery from its current state');
    }
    const expectedRevision = Number(input.expectedRevision || item.revision);
    if (expectedRevision !== item.revision) {
      throw draftError('CTM_DRAFT_REVISION_CONFLICT', 'Image draft changed in another client', publicDraft(item));
    }
    const next = stampDraftMutation(item, {
      ...item,
      state: 'delivery_pending',
      deliveryAttemptId: attemptId,
      stateReason: '',
      deliveryConfirmedAt: '',
      updatedAt: new Date().toISOString(),
    });
    assertNotRetiring(input.sessionId);
    assertNotPurged(next.attachmentId);
    await journal.append({
      v: 1, kind: 'terminal-draft-delivery', attachmentId: next.attachmentId,
      revision: next.revision, attemptId, state: next.state, draft: next,
      projectionPriority: input.awaitProjection ? 'urgent' : 'low',
      resolveOnProjection: Boolean(input.awaitProjection),
    });
    assertOpen();
    publishDraft(next);
    schedule();
    if (input.awaitProjection) await awaitDraftProjection(next);
    return publicDraft(next);
  }
  return beginDraftDeliveryUnlocked;
}

module.exports = { createDraftDeliveryBegin };
