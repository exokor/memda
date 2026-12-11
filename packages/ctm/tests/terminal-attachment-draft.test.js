'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const Draft = require('../public/js/terminal-attachment-draft');

test('attachment draft keeps stable identities and relabels remaining images', () => {
  const draft = Draft.createDraft();
  const first = Draft.addUploading(draft, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
  const second = Draft.addUploading(draft, { clientId: 'att_b', filename: 'b.png', ownerHostId: 'host-a' });

  assert.equal(first.label, '');
  assert.equal(second.label, '');
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a' });
  Draft.markReady(draft, 'att_b', { attachmentId: 'server-b' });
  assert.equal(first.label, '[Image #1]');
  assert.equal(second.label, '[Image #2]');
  assert.equal(Draft.removeAttachment(draft, 'att_a'), true);
  assert.equal(draft.attachments[0].clientId, 'att_b');
  assert.equal(draft.attachments[0].label, '[Image #1]');
  assert.equal(draft.revision, 5);
});

test('failed uploads do not consume provider labels and can retry in place', () => {
  const draft = Draft.createDraft();
  const failed = Draft.addUploading(draft, { clientId: 'att_failed', filename: 'failed.png', ownerHostId: 'host-a' });
  Draft.markFailed(draft, failed.clientId, 'network unavailable');

  const attached = Draft.addUploading(draft, { clientId: 'att_ready', filename: 'ready.png', ownerHostId: 'host-a' });
  Draft.markReady(draft, attached.clientId, { attachmentId: 'server-ready' });
  Draft.beginAttachment(draft, attached.clientId);
  Draft.markAttached(draft, attached.clientId);

  assert.equal(failed.label, '', 'a pre-upload failure has no native provider placeholder');
  assert.equal(attached.label, '[Image #1]');
  assert.equal(Draft.retryFailed(draft, failed.clientId, { phase: 'upload' }).status, 'uploading');
  assert.equal(failed.label, '');

  Draft.markReady(draft, failed.clientId, { attachmentId: 'server-retried' });
  assert.equal(attached.label, '[Image #1]');
  assert.equal(failed.label, '[Image #2]');
});

test('failed uploads retain structured server failure metadata for retry and reporting UX', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_failed', filename: 'failed.png' });
  Draft.markFailed(draft, attachment.clientId, Object.assign(new Error('Request-zone invariant violated'), {
    code: 'CTM_MAIN_DB_REQUEST_FORBIDDEN', status: 501, attempts: 1, retryable: false,
  }));
  assert.equal(attachment.error, 'Request-zone invariant violated');
  assert.equal(attachment.errorCode, 'CTM_MAIN_DB_REQUEST_FORBIDDEN');
  assert.equal(attachment.httpStatus, 501);
  assert.equal(attachment.attempts, 1);
  assert.equal(attachment.failureRetryable, false);
  assert.equal(Draft.hydrateDraft(Draft.serializeDraft(draft)).attachments[0].errorCode,
    'CTM_MAIN_DB_REQUEST_FORBIDDEN');
});

test('provider attach retry keeps its existing native label', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
  Draft.markReady(draft, attachment.clientId, { attachmentId: 'server-a' });
  Draft.beginAttachment(draft, attachment.clientId);
  Draft.markFailed(draft, attachment.clientId, 'provider attach timed out');

  assert.equal(attachment.label, '[Image #1]');
  assert.equal(Draft.retryFailed(draft, attachment.clientId, { phase: 'attach' }).status, 'ready');
  assert.equal(attachment.label, '[Image #1]');
});

test('acknowledgement timeout remains sendable and self-heals without a retry', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, {
    clientId: 'att_timeout', filename: 'timeout.png', ownerHostId: 'host-a',
  });
  Draft.markReady(draft, attachment.clientId, { attachmentId: 'server-timeout' });
  Draft.beginAttachment(draft, attachment.clientId);

  assert.equal(Draft.markUnconfirmed(draft, attachment.clientId, {
    reason: 'Provider token was not observed yet',
    deliveryAttemptId: 'delivery-timeout',
  }).status, 'unconfirmed');
  assert.equal(Draft.retryFailed(draft, attachment.clientId, { phase: 'attach' }), null);

  const started = Draft.beginSubmission(draft, {
    id: 'submit-unconfirmed', textSnapshot: 'inspect this', ownerHostId: 'host-a', provider: 'claude', now: 12,
  });
  assert.equal(started.ok, true);
  assert.deepEqual(started.submission.unconfirmedAttachmentIds, ['att_timeout']);

  Draft.abortSubmission(draft, 'test reset');
  assert.equal(attachment.status, 'unconfirmed');
  assert.equal(Draft.markAttached(draft, attachment.clientId, {
    providerOrdinal: 7, providerLabel: '[Image #7]',
  }).status, 'attached');
});

test('stable membership evidence can demote an attached token without deleting it', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, {
    clientId: 'att-demote', filename: 'demote.png', ownerHostId: 'host-a',
  });
  Draft.markReady(draft, attachment.clientId, { attachmentId: 'server-demote' });
  Draft.beginAttachment(draft, attachment.clientId);
  Draft.markAttached(draft, attachment.clientId, { providerLabel: '[Image #1]', providerOrdinal: 1 });

  const demoted = Draft.markUnconfirmed(draft, attachment.clientId, {
    reason: 'Provider token was not visible after a stable composer scan',
  });
  assert.equal(demoted.status, 'unconfirmed');
  assert.equal(draft.attachments.length, 1);
});

test('an observed empty composer demotes unconfirmed delivery to failed', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, {
    clientId: 'att_empty', filename: 'empty.png', ownerHostId: 'host-a',
  });
  Draft.markReady(draft, attachment.clientId, { attachmentId: 'server-empty' });
  Draft.beginAttachment(draft, attachment.clientId);
  Draft.markUnconfirmed(draft, attachment.clientId, { reason: 'Awaiting provider token' });

  assert.equal(Draft.markFailed(draft, attachment.clientId, 'Provider composer was cleared').status, 'failed');
  assert.equal(Draft.retryFailed(draft, attachment.clientId, { phase: 'attach' }).status, 'ready');
});

test('a late provider token can promote a provisional failure without retrying', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, {
    clientId: 'att_late', filename: 'late.png', ownerHostId: 'host-a',
  });
  Draft.markReady(draft, attachment.clientId, { attachmentId: 'server-late' });
  Draft.beginAttachment(draft, attachment.clientId);
  Draft.markUnconfirmed(draft, attachment.clientId, { deliveryAttemptId: 'attempt-late' });
  Draft.markFailed(draft, attachment.clientId, 'Provider composer was cleared');

  assert.equal(Draft.markAttached(draft, attachment.clientId, {
    providerOrdinal: 7, providerLabel: '[Image #7]',
  }).status, 'attached');
  assert.equal(attachment.providerOrdinal, 7);
});

test('provider-confirmed session labels survive draft relabeling and removal', () => {
  const draft = Draft.createDraft();
  const first = Draft.addUploading(draft, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
  const second = Draft.addUploading(draft, { clientId: 'att_b', filename: 'b.png', ownerHostId: 'host-a' });

  Draft.markReady(draft, first.clientId, { attachmentId: 'server-a' });
  Draft.beginAttachment(draft, first.clientId);
  Draft.markAttached(draft, first.clientId, { providerOrdinal: 11, providerLabel: '[Image #11]' });
  Draft.markReady(draft, second.clientId, { attachmentId: 'server-b' });
  Draft.beginAttachment(draft, second.clientId);
  Draft.markAttached(draft, second.clientId, { providerOrdinal: 12, providerLabel: '[Image #12]' });

  assert.equal(first.label, '[Image #11]');
  assert.equal(second.label, '[Image #12]');
  assert.equal(Draft.removeAttachment(draft, first.clientId), true);
  assert.equal(draft.attachments[0].label, '[Image #12]');
  assert.equal(draft.attachments[0].providerOrdinal, 12);
});

test('legacy reconciliation removes only unconfirmed rows beyond native provider tokens', () => {
  const attachments = [
    { attachmentId: 'confirmed', status: 'attached', deliveryConfirmed: true, providerOrder: 1 },
    { attachmentId: 'legacy-a', status: 'attached', legacyUnconfirmed: true, providerOrder: 2 },
    { attachmentId: 'legacy-b', status: 'attached', legacyUnconfirmed: true, providerOrder: 3 },
  ];

  assert.deepEqual(Draft.selectLegacyAttachmentsForRemoval(attachments, 1).map(item => item.attachmentId), [
    'legacy-a', 'legacy-b',
  ]);
  assert.deepEqual(Draft.selectLegacyAttachmentsForRemoval(attachments, 2).map(item => item.attachmentId), [
    'legacy-b',
  ]);
  assert.deepEqual(Draft.selectLegacyAttachmentsForRemoval(attachments, 3), []);
});

test('legacy reconciliation preserves intentional identical attachments when native tokens exist', () => {
  const attachments = [
    { attachmentId: 'same-bytes-1', status: 'attached', legacyUnconfirmed: true, providerOrder: 1 },
    { attachmentId: 'same-bytes-2', status: 'attached', legacyUnconfirmed: true, providerOrder: 2 },
  ];

  assert.deepEqual(Draft.selectLegacyAttachmentsForRemoval(attachments, 2), []);
  assert.deepEqual(Draft.selectLegacyAttachmentsForRemoval(attachments, 1).map(item => item.attachmentId), [
    'same-bytes-2',
  ]);
});

test('submission validation blocks unresolved and failed attachments', () => {
  const uploading = Draft.createDraft();
  Draft.addUploading(uploading, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
  assert.deepEqual(Draft.beginSubmission(uploading, {
    id: 'submit-a', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 10,
  }), { ok: false, code: 'uploading' });

  Draft.markFailed(uploading, 'att_a', 'upload failed');
  assert.deepEqual(Draft.beginSubmission(uploading, {
    id: 'submit-b', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 11,
  }), { ok: false, code: 'failed' });
});

test('native attachment materializes before submission and never serializes a host path', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a', revision: 1, etag: '"draft-1"', previewUrl: '/api/sessions/s/image-drafts/server-a/content' });
  assert.equal(Draft.beginAttachment(draft, 'att_a').status, 'attaching');
  Draft.markAttached(draft, 'att_a');
  assert.equal(draft.attachments[0].status, 'attached');
  assert.equal(Draft.serializeDraft(draft).includes('/tmp/'), false);

  assert.deepEqual(Draft.beginSubmission(draft, {
    id: 'submit-wrong', textSnapshot: 'hello', ownerHostId: 'host-b', provider: 'codex', now: 20,
  }), { ok: false, code: 'owner_mismatch' });

  const started = Draft.beginSubmission(draft, {
    id: 'submit-good', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 21,
  });
  assert.equal(started.ok, true);
  assert.equal(started.submission.id, 'submit-good');
  assert.deepEqual(started.submission.attachmentIds, ['att_a']);
  assert.equal(draft.attachments[0].status, 'freezing');
  assert.deepEqual(Draft.beginSubmission(draft, {
    id: 'submit-again', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 22,
  }), { ok: false, code: 'submission_in_flight' });
});

test('dismiss disposition is total and side-effect free', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, {
    clientId: 'att-dismiss', filename: 'dismiss.png', ownerHostId: 'host-a',
  });
  assert.equal(Draft.dismissDisposition(draft, attachment), 'cancel');
  assert.equal(attachment.status, 'uploading');
  attachment.status = 'attached';
  assert.equal(Draft.dismissDisposition(draft, attachment), 'detach');
  attachment.status = 'editing';
  assert.equal(Draft.dismissDisposition(draft, attachment), 'disabled');
  assert.equal(draft.attachments.length, 1);
});

test('abort restores attached state while completion removes submitted attachments', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a', revision: 1 });
  Draft.beginAttachment(draft, 'att_a');
  Draft.markAttached(draft, 'att_a');
  Draft.beginSubmission(draft, {
    id: 'submit-a', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 30,
  });
  Draft.markFrozen(draft, 'att_a');
  Draft.abortSubmission(draft, 'timeout');
  assert.equal(draft.attachments[0].status, 'attached');
  assert.equal(draft.submission, null);

  Draft.beginSubmission(draft, {
    id: 'submit-b', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 31,
  });
  Draft.markFrozen(draft, 'att_a');
  Draft.completeSubmission(draft);
  assert.equal(draft.attachments.length, 0);
  assert.equal(draft.submission, null);
});

test('freeze uncertainty remains locked until explicit reconciliation', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a', revision: 1 });
  Draft.beginAttachment(draft, 'att_a');
  Draft.markAttached(draft, 'att_a');
  Draft.beginSubmission(draft, {
    id: 'submit-a', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 35,
  });

  assert.equal(Draft.markIndeterminate(draft, 'No image acknowledgement'), true);
  assert.equal(draft.submission.phase, 'indeterminate');
  assert.equal(draft.submission.resumePhase, 'freezing');
  assert.equal(draft.attachments[0].status, 'indeterminate');
  assert.deepEqual(Draft.beginSubmission(draft, {
    id: 'submit-b', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 36,
  }), { ok: false, code: 'submission_in_flight' });
  // The lock is escapable -- a pre-Enter indeterminate submission is neither
  // resendable nor frozen forever; removing the chip aborts the submission first.
  assert.equal(Draft.canRemoveAttachment(draft, 'att_a'), true, 'a pre-Enter indeterminate submission is removable');
  assert.equal(Draft.removeAttachment(draft, 'att_a'), true);
  assert.equal(draft.submission, null);
  assert.equal(draft.attachments.length, 0);
});

test('sameHostLineage: pure comparisons', () => {
  assert.equal(Draft.sameHostLineage('', 'ctm-a-1'), false, 'empty a is false');
  assert.equal(Draft.sameHostLineage('ctm-a-1', ''), false, 'empty b is false');
  assert.equal(Draft.sameHostLineage('  ', '  '), false, 'blank inputs are false, not trivially equal');
  assert.equal(Draft.sameHostLineage('ctm-a-1', 'ctm-a-1'), true, 'exact match');
  assert.equal(Draft.sameHostLineage('ctm-hubhost-3456', 'ctm-hubhost-3456-0af8ad'), true,
    'base vs one alias');
  assert.equal(Draft.sameHostLineage('ctm-hubhost-3456-39eacc', 'ctm-hubhost-3456-0af8ad'), true,
    'two aliases of the same base');
  assert.equal(Draft.sameHostLineage('ctm-otherhost-3456', 'ctm-hubhost-3456'), false,
    'different roots never match structurally');
  assert.equal(Draft.sameHostLineage('ctm-otherhost-3456', 'ctm-hubhost-3456-aabbcc'), false,
    'different roots never match even when one side has an alias suffix');
  assert.equal(Draft.sameHostLineage('ctm-a-12345', 'ctm-a'), false,
    '5-hex suffix is not stripped (only exactly 6 hex chars)');
  assert.equal(Draft.sameHostLineage('ctm-a-abcdefg', 'ctm-a'), false,
    '7-char suffix is not stripped');
  assert.equal(Draft.sameHostLineage('ctm-a', 'ctm-b', ['ctm-a', 'ctm-b']), true,
    'server-provided sameHostIds closure is authoritative even for shapes the structural rule would reject');
  assert.equal(Draft.sameHostLineage('ctm-a', 'ctm-b', ['ctm-a']), false,
    'sameHostIds only counts when BOTH ids are present in the list');
});

test('beginSubmission owner_mismatch uses lineage-tolerant comparison by default', () => {
  const alias = Draft.createDraft();
  Draft.addUploading(alias, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'ctm-hubhost-3456' });
  Draft.markReady(alias, 'att_a', { attachmentId: 'server-a' });
  Draft.beginAttachment(alias, 'att_a');
  Draft.markAttached(alias, 'att_a');
  const aliasStarted = Draft.beginSubmission(alias, {
    id: 'submit-alias', textSnapshot: 'hello', ownerHostId: 'ctm-hubhost-3456-0af8ad', provider: 'codex', now: 50,
  });
  assert.equal(aliasStarted.ok, true, 'attachment stamped with the base id vs a session on an alias must not owner_mismatch');

  const twoAliases = Draft.createDraft();
  Draft.addUploading(twoAliases, { clientId: 'att_b', filename: 'b.png', ownerHostId: 'ctm-hubhost-3456-39eacc' });
  Draft.markReady(twoAliases, 'att_b', { attachmentId: 'server-b' });
  Draft.beginAttachment(twoAliases, 'att_b');
  Draft.markAttached(twoAliases, 'att_b');
  const twoAliasesStarted = Draft.beginSubmission(twoAliases, {
    id: 'submit-two-aliases', textSnapshot: 'hello', ownerHostId: 'ctm-hubhost-3456-0af8ad', provider: 'codex', now: 51,
  });
  assert.equal(twoAliasesStarted.ok, true, 'two aliases of the same base must not owner_mismatch');

  const differentRoot = Draft.createDraft();
  Draft.addUploading(differentRoot, { clientId: 'att_c', filename: 'c.png', ownerHostId: 'ctm-otherhost-3456' });
  Draft.markReady(differentRoot, 'att_c', { attachmentId: 'server-c' });
  Draft.beginAttachment(differentRoot, 'att_c');
  Draft.markAttached(differentRoot, 'att_c');
  assert.deepEqual(Draft.beginSubmission(differentRoot, {
    id: 'submit-different-root', textSnapshot: 'hello', ownerHostId: 'ctm-hubhost-3456', provider: 'codex', now: 52,
  }), { ok: false, code: 'owner_mismatch' }, 'a genuinely different host must still owner_mismatch');

  const viaSameHostIds = Draft.createDraft();
  Draft.addUploading(viaSameHostIds, { clientId: 'att_d', filename: 'd.png', ownerHostId: 'totally-different-shape-a' });
  Draft.markReady(viaSameHostIds, 'att_d', { attachmentId: 'server-d' });
  Draft.beginAttachment(viaSameHostIds, 'att_d');
  Draft.markAttached(viaSameHostIds, 'att_d');
  const viaSameHostIdsStarted = Draft.beginSubmission(viaSameHostIds, {
    id: 'submit-sameHostIds', textSnapshot: 'hello', ownerHostId: 'totally-different-shape-b', provider: 'codex', now: 53,
    sameHostIds: ['totally-different-shape-a', 'totally-different-shape-b'],
  });
  assert.equal(viaSameHostIdsStarted.ok, true,
    'the server-provided sameHostIds list accepts shapes the structural fallback would reject');

  const strict = Draft.createDraft();
  Draft.addUploading(strict, { clientId: 'att_e', filename: 'e.png', ownerHostId: 'ctm-hubhost-3456' });
  Draft.markReady(strict, 'att_e', { attachmentId: 'server-e' });
  Draft.beginAttachment(strict, 'att_e');
  Draft.markAttached(strict, 'att_e');
  assert.deepEqual(Draft.beginSubmission(strict, {
    id: 'submit-strict', textSnapshot: 'hello', ownerHostId: 'ctm-hubhost-3456-0af8ad', provider: 'codex', now: 54,
    strictOwnerHost: true,
  }), { ok: false, code: 'owner_mismatch' }, 'strictOwnerHost kill switch restores raw compare, re-mismatching the alias case');
});

test('serialized reload never replays an interrupted submission', () => {
  const draft = Draft.createDraft();
  const att = Draft.addUploading(draft, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
  att._blob = Buffer.from('not persisted');
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a', revision: 1 });
  Draft.beginAttachment(draft, 'att_a');
  Draft.markAttached(draft, 'att_a');
  Draft.beginSubmission(draft, {
    id: 'submit-a', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 40,
  });

  const serialized = Draft.serializeDraft(draft);
  assert.equal(serialized.includes('not persisted'), false);
  const restored = Draft.hydrateDraft(serialized);
  assert.equal(restored.submission.phase, 'indeterminate');
  assert.equal(restored.attachments[0].status, 'indeterminate');
});

// inputLocked is the ONLY
// predicate any input path may consult for attachment locking; truth table.
function _oneAttachmentDraftReadyForSubmission() {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a' });
  Draft.beginAttachment(draft, 'att_a');
  Draft.markAttached(draft, 'att_a');
  return draft;
}

test('inputLocked truth table across the submission lifecycle', () => {
  const draft = _oneAttachmentDraftReadyForSubmission();
  assert.equal(Draft.inputLocked(draft), false, 'no submission -> not locked');
  assert.equal(Draft.inputLocked(null), false, 'null draft -> not locked');
  assert.equal(Draft.inputLocked(undefined), false, 'undefined draft -> not locked');

  const started = Draft.beginSubmission(draft, {
    id: 'submit-a', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 100,
  });
  assert.equal(started.ok, true);
  assert.equal(draft.submission.phase, 'freezing');
  assert.equal(Draft.inputLocked(draft), true, 'freezing -> locked');

  Draft.markFrozen(draft, 'att_a');
  assert.equal(draft.submission.phase, 'awaiting_enter');
  assert.equal(Draft.inputLocked(draft), true, 'awaiting_enter (all attachments frozen) -> locked');

  Draft.markEnterSent(draft);
  assert.equal(draft.submission.phase, 'enter_sent');
  assert.equal(Draft.inputLocked(draft), false, 'enter_sent -> not locked');
});

test('inputLocked is false once a submission goes indeterminate', () => {
  const draft = _oneAttachmentDraftReadyForSubmission();
  Draft.beginSubmission(draft, {
    id: 'submit-b', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 200,
  });
  Draft.markIndeterminate(draft, 'freeze timed out');
  assert.equal(draft.submission.phase, 'indeterminate');
  assert.equal(Draft.inputLocked(draft), false, 'indeterminate -> not locked (never re-locks input)');
});

test('submissionDeadlinePassed is a pure clock check gated on inputLocked', () => {
  const draft = _oneAttachmentDraftReadyForSubmission();
  assert.equal(Draft.submissionDeadlinePassed(draft, 999999), false, 'no submission -> never passed, regardless of now');

  Draft.beginSubmission(draft, {
    id: 'submit-c', textSnapshot: 'hello', ownerHostId: 'host-a', provider: 'codex', now: 1000, deadlineAt: 6000,
  });
  assert.equal(Draft.submissionDeadlinePassed(draft, 5999), false, 'now before deadlineAt -> not passed');
  assert.equal(Draft.submissionDeadlinePassed(draft, 6000), true, 'now === deadlineAt -> passed');
  assert.equal(Draft.submissionDeadlinePassed(draft, 7000), true, 'now after deadlineAt -> passed');

  Draft.markEnterSent(draft);
  assert.equal(Draft.submissionDeadlinePassed(draft, 7000), false,
    'lock released (enter_sent) -> deadline check is false even though now is past deadlineAt');
});

// `deliveryPending` is the ONLY predicate for the delivery-phase defer. Only 'uploading'
// always defers; 'attaching' defers until the provider write is observed; nothing else defers.
test('deliveryPending truth table over all 12 statuses x _providerWriteObserved', () => {
  assert.equal(Draft.deliveryPending(null), false, 'null draft -> never pending');
  assert.equal(Draft.deliveryPending(undefined), false, 'undefined draft -> never pending');
  assert.equal(Draft.deliveryPending({}), false, 'no attachments array -> never pending');
  assert.equal(Draft.deliveryPending({ attachments: [] }), false, 'empty attachments -> never pending');

  for (const observed of [true, false, undefined]) {
    for (const status of Draft.VALID_STATUSES) {
      const draft = { attachments: [{ clientId: 'a1', status, _providerWriteObserved: observed }] };
      const expected = status === 'uploading' || (status === 'attaching' && observed !== true);
      assert.equal(Draft.deliveryPending(draft), expected,
        `status=${status} _providerWriteObserved=${observed} expected deliveryPending=${expected}`);
    }
  }

  // A second, already-settled attachment must not mask a still-pending one, and vice versa.
  const mixed = {
    attachments: [
      { clientId: 'a1', status: 'attached' },
      { clientId: 'a2', status: 'uploading' },
    ],
  };
  assert.equal(Draft.deliveryPending(mixed), true, 'any pending attachment -> the whole draft is pending');
});

// The obsolete expectation is REPLACED -- a persisted status is not evidence a provider write
// happened, so a raw hydrated row stays deferred until a verified restore re-accepts it.
test('a raw hydrated pending row is NOT write evidence until a verified restore re-accepts it', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, {
    clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a', attachmentId: 'server-a',
    deliveryAttemptId: 'attempt-1',
  });
  Draft.markReady(draft, 'att_a', {});
  Draft.beginAttachment(draft, 'att_a');
  assert.equal(attachment.status, 'attaching');
  assert.equal(Draft.deliveryPending(draft), true, 'precondition: a fresh write defers input');

  // Before-write control: nothing was written, so nothing is persisted and the hydrated row
  // defers (the behaviour would have released typed bytes here).
  const hydrated = Draft.hydrateDraft(Draft.serializeDraft(draft));
  assert.equal(hydrated.attachments[0].status, 'attaching');
  assert.equal(hydrated.attachments[0].verifiedProviderWrite, undefined);
  assert.equal(Draft.deliveryPending(hydrated), true, 'a hydrated pending row must stay deferred');

  // Verified after-write restore: the proof was persisted for this exact identity/attempt.
  const identity = {
    deliveryAttemptId: 'attempt-1', attachmentId: 'server-a', sessionId: 'session-a',
    ownerHostId: 'host-a', continuityKey: 'install-a:session-a',
  };
  const snapshot = {
    provider: "codex", mode: "token", ordinal: 1, submittedInputId: "", deliveryConfirmed: false, deliveryConfirmedAt: "", stateReason: "", mimeType: "image/png", previewUrl: "/api/image-preview", editable: true, createdAt: "2026-10-14T00:00:00.000Z", updatedAt: "2026-10-14T00:00:00.000Z", revision: 1, etag: "etag-fixture",
    attachmentId: 'server-a', sessionId: 'session-a', ownerHostId: 'host-a', clientRequestId: 'att_a',
    deliveryAttemptId: 'attempt-1', stateVersion: 2, state: 'delivery_pending',
    providerOrdinal: null, providerLabel: '',
  };
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', snapshot,
    { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 1, waitReason: 'none', providerWriteObserved: true },
    identity), true, 'the pending snapshot is adopted and its explicit post-write hint accepted');
  assert.equal(attachment.status, 'attaching');
  assert.equal(attachment.waitReason, 'none');
  assert.equal(Draft.deliveryPending(draft), false, 'verified write evidence releases input');

  const roundTrip = Draft.hydrateDraft(Draft.serializeDraft(draft));
  const restored = roundTrip.attachments[0];
  assert.equal(Draft.deliveryPending(roundTrip), true, 'raw hydration never releases input by itself');
  assert.equal(Draft.reactivateWriteProof(restored, identity), true, 'the verified restore re-accepts it');
  assert.equal(Draft.deliveryPending(roundTrip), false);

  // Owner/attempt/continuity mismatches cannot carry the proof into a different context.
  for (const mismatch of [
    { ...identity, ownerHostId: 'host-b' },
    { ...identity, deliveryAttemptId: 'attempt-2' },
    { ...identity, continuityKey: 'install-b:session-a' },
    { ...identity, attachmentId: 'server-b' },
    { ...identity, sessionId: 'session-b' },
  ]) {
    const probe = Draft.hydrateDraft(Draft.serializeDraft(draft));
    assert.equal(Draft.reactivateWriteProof(probe.attachments[0], mismatch), false, JSON.stringify(mismatch));
    assert.equal(Draft.deliveryPending(probe), true);
  }
});

// "ready/failure/orphan/submitted snapshot discards it" -- proof is only meaningful for
// a still-pending attempt, and a persisted proof on a terminal row is dropped by hydration.
test('hydration discards a proof attached to a terminal or non-pending row', () => {
  for (const status of ['ready', 'attached', 'failed', 'indeterminate']) {
    const draft = {
      revision: 1,
      attachments: [{
        clientId: 'att_a', attachmentId: 'server-a', deliveryAttemptId: 'attempt-1', status,
        _providerWriteObserved: true,
        verifiedProviderWrite: {
          attemptId: 'attempt-1', deliveryAttemptId: 'attempt-1', attachmentId: 'server-a',
          sessionId: 'session-a', ownerHostId: 'host-a', continuityKey: 'install-a:session-a',
        },
      }],
      submission: null,
    };
    const hydrated = Draft.hydrateDraft(JSON.stringify(draft));
    assert.equal(Draft.writeProofActive(hydrated.attachments[0]), false, status);
    assert.equal(hydrated.attachments[0].verifiedProviderWrite, undefined, status);
  }
});

// `_providerWriteObserved` used to be write-once, so a re-attach after a
// failure ran with a stale `true` and stopped deferring while the SECOND write was in flight.
// Every transition back to a fresh write clears it: beginAttachment and retryFailed.
test('the write-observed stamp is cleared on every transition back to a pending write', () => {
  const rows = [
    {
      name: 'beginAttachment (ready -> attaching)',
      setup(draft) { Draft.markReady(draft, 'att_a', { attachmentId: 'server-a' }); },
      act(draft) { Draft.beginAttachment(draft, 'att_a'); },
      status: 'attaching',
      pending: true,
    },
    {
      name: 'retryFailed phase:attach (failed -> ready)',
      setup(draft) {
        Draft.markReady(draft, 'att_a', { attachmentId: 'server-a' });
        Draft.beginAttachment(draft, 'att_a');
        Draft.markFailed(draft, 'att_a', 'boom');
      },
      act(draft) { Draft.retryFailed(draft, 'att_a', { phase: 'attach' }); },
      status: 'ready',
      pending: false,
    },
    {
      name: 'retryFailed phase:upload (failed -> uploading)',
      setup(draft) {
        Draft.markReady(draft, 'att_a', { attachmentId: 'server-a' });
        Draft.markFailed(draft, 'att_a', 'boom');
      },
      act(draft) { Draft.retryFailed(draft, 'att_a', { phase: 'upload' }); },
      status: 'uploading',
      pending: true,
    },
  ];

  for (const row of rows) {
    const draft = Draft.createDraft();
    Draft.addUploading(draft, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
    row.setup(draft);
    // A previous attempt's write was observed -- the stale `true` this test is about.
    draft.attachments[0]._providerWriteObserved = true;
    row.act(draft);
    assert.equal(draft.attachments[0].status, row.status, `${row.name}: status`);
    assert.equal(draft.attachments[0]._providerWriteObserved, false,
      `${row.name}: a stale write-observed stamp must not survive the transition`);
    assert.equal(Draft.deliveryPending(draft), row.pending,
      `${row.name}: deliveryPending after the transition`);
  }
});

// The mirror image: a transition that does NOT put a fresh write in front of the attachment
// must not clear the stamp (clearing it on 'attached' would make deliveryPending flap).
test('markAttached/markFailed do not touch the write-observed stamp', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'att_a', filename: 'a.png', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a' });
  Draft.beginAttachment(draft, 'att_a');
  draft.attachments[0]._providerWriteObserved = true;

  Draft.markAttached(draft, 'att_a', {});
  assert.equal(draft.attachments[0]._providerWriteObserved, true, 'markAttached leaves the stamp alone');

  Draft.markFailed(draft, 'att_a', 'boom');
  assert.equal(draft.attachments[0]._providerWriteObserved, true,
    'markFailed leaves the stamp alone -- retryFailed is what clears it, when the user retries');
});

// ---------------------------------------------------------------------------------------------
// Image-draft event ordering and verified adoption -- the client acceptance primitive.
// ---------------------------------------------------------------------------------------------

function publication(overrides) {
  return Object.assign({
    provider: 'codex', mode: 'token', ordinal: 1, submittedInputId: '',
    deliveryConfirmed: false, deliveryConfirmedAt: '', stateReason: '', mimeType: 'image/png',
    previewUrl: '/api/image-preview', editable: true,
    createdAt: '2026-10-14T00:00:00.000Z', updatedAt: '2026-10-14T00:00:00.000Z',
    attachmentId: 'server-a', sessionId: 'session-a', ownerHostId: 'host-a',
    clientRequestId: 'att_a', deliveryAttemptId: 'attempt-1', stateVersion: 1,
    state: 'ready', revision: 1, etag: 'etag-1', providerOrdinal: null, providerLabel: '',
  }, overrides);
}

test('all eight canonical server states map to their exact client status', () => {
  const rows = [
    ['ready', 'ready'],
    ['delivery_pending', 'attaching'],
    ['attached', 'attached'],
    ['unconfirmed', 'unconfirmed'],
    ['failed', 'failed'],
    ['frozen', 'indeterminate'],
    ['orphaned', 'failed'],
  ];
  for (const [serverState, status] of rows) {
    const draft = Draft.createDraft();
    const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
    assert.equal(Draft.adoptServerSnapshot(draft, 'att_a',
      publication({ state: serverState, stateReason: 'reason' })), true, serverState);
    assert.equal(attachment.status, status, serverState);
    assert.equal(attachment.stateVersion, 1, serverState);
    assert.equal(attachment.attachmentId, 'server-a', serverState);
  }
  // The eighth state has no UI status of its own: it retires the row from the editable
  // shelf and keeps a durable watermark so a later list/WS restore cannot resurrect it.
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'submitted', stateVersion: 4, submittedInputId: 'submit-1',
  })), true);
  assert.deepEqual(draft.attachments, []);
  assert.equal(Draft.isRetiredSubmitted(draft, 'server-a'), true);
  assert.equal(Draft.VALID_STATUSES.includes('submitted'), false, 'no new UI status is introduced');
});

test('a failed/orphaned publication carries its reason; ready clears the failure text', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  Draft.adoptServerSnapshot(draft, 'att_a', publication({ state: 'failed', stateReason: 'provider rejected' }));
  assert.equal(attachment.status, 'failed');
  assert.equal(attachment.error, 'provider rejected');
  Draft.adoptServerSnapshot(draft, 'att_a', publication({ state: 'orphaned', stateVersion: 2, stateReason: 'orphaned' }));
  assert.equal(attachment.status, 'failed');
  assert.equal(attachment.error, 'orphaned');
  Draft.adoptServerSnapshot(draft, 'att_a', publication({ state: 'ready', stateVersion: 3 }));
  assert.equal(attachment.status, 'ready');
  assert.equal(attachment.error, null);
});

test('a lower lifecycle version is ignored; equal identical is a no-op; equal conflict is a diagnostic', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'attached', stateVersion: 3, providerOrdinal: 11, providerLabel: '[Image #11]',
  })), true);
  const revision = draft.revision;

  // A late base create/list snapshot (the upload response, or an older list row) cannot regress it.
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'ready', stateVersion: 1, revision: 1,
  })), false);
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.stateVersion, 3);
  assert.equal(attachment.providerOrdinal, 11, 'a lower version cannot replace the observed label');
  assert.equal(draft.revision, revision, 'an ignored snapshot is not a draft mutation');

  // Equal version + identical canonical content is idempotent.
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'attached', stateVersion: 3, providerOrdinal: 11, providerLabel: '[Image #11]',
  })), false);
  // Equal version + different canonical content is a protocol diagnostic, never timestamp
  // arbitration and never a local rollback.
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'ready', stateVersion: 3,
  })), false);
  assert.deepEqual(attachment._serverSnapshotConflict, { stateVersion: 3, state: 'ready' });
  assert.equal(attachment.status, 'attached');
  // A higher version genuinely owns the row (retry legitimately returns ready again).
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'ready', stateVersion: 4, revision: 9,
  })), true);
  assert.equal(attachment.status, 'ready');
  assert.equal(attachment.stateVersion, 4);
});

test('a missing/invalid version or an unknown state in a new publication is invalid, not inferred', () => {
  for (const patch of [
    { stateVersion: undefined },
    { stateVersion: null },
    { stateVersion: '2' },
    { stateVersion: 1.5 },
    { stateVersion: -1 },
    { stateVersion: Number.NaN },
  ]) {
    const draft = Draft.createDraft();
    const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
    assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication(patch)), false, JSON.stringify(patch));
    assert.equal(attachment.status, 'uploading');
    assert.equal(attachment.stateVersion, undefined);
    assert.ok(attachment._serverSnapshotInvalid);
  }
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({ state: 'materializing' })), false);
  assert.equal(attachment.status, 'uploading', 'an unknown server state is never mapped locally');
});

test('an immutable identity mismatch is refused; unknown local requests are never allocated', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-bound' });
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    attachmentId: 'server-other', state: 'attached', stateVersion: 2,
  })), false, 'a publication for a different durable id is never re-pointed onto this row');
  assert.equal(attachment.attachmentId, 'server-bound');
  assert.equal(attachment._serverIdentityMismatch, 'server-other');
  assert.equal(Draft.adoptServerSnapshot(draft, 'unknown-request', publication({})), false,
    'an unknown request allocates nothing');
  assert.equal(draft.attachments.length, 1);
});

test('the observed ordinal and label are adopted exactly, and an absent observed token stays null', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a', providerOrder: 1 });
  Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'attached', stateVersion: 2, providerOrdinal: 11, providerLabel: '[Image #11]',
    deliveryConfirmed: true,
  }));
  assert.equal(attachment.providerOrdinal, 11);
  assert.equal(attachment.providerLabel, '[Image #11]');
  assert.equal(attachment.label, '[Image #11]');
  assert.equal(attachment.ordinal, 11);

  const draft2 = Draft.createDraft();
  const second = Draft.addUploading(draft2, { clientId: 'att_b', ownerHostId: 'host-a', providerOrder: 1 });
  Draft.adoptServerSnapshot(draft2, 'att_b', publication({
    attachmentId: 'server-b', state: 'attached', stateVersion: 2, providerOrdinal: null, providerLabel: '',
  }));
  assert.equal(second.providerOrdinal, null, 'an unknown observed ordinal is null, not 0/rank');
  assert.equal(second.providerLabel, '');
});

test('a canonical pending snapshot never releases input; only an explicit matching post-write hint does', () => {
  const identity = {
    deliveryAttemptId: 'attempt-1', attachmentId: 'server-a', sessionId: 'session-a',
    ownerHostId: 'host-a', continuityKey: 'install-a:session-a',
  };
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  // delivery_pending is broadcast before the reconciler's PTY write resolves, so the
  // pending snapshot alone must keep typed bytes parked.
  Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'delivery_pending', stateVersion: 2, deliveryAttemptId: 'attempt-1',
  }));
  assert.equal(attachment.status, 'attaching');
  assert.equal(Draft.writeProofActive(attachment), false);
  assert.equal(Draft.deliveryPending(draft), true, 'pending alone never releases deferred input');

  // A true-then-wait pair: the newer hint omits the flag, which never revokes the exact attempt.
  assert.equal(Draft.applyDraftHint(draft, 'att_a', publication({
    state: 'delivery_pending', stateVersion: 2, deliveryAttemptId: 'attempt-1',
  }), { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 1, waitReason: 'none', providerWriteObserved: true },
  identity), true);
  assert.equal(Draft.writeProofActive(attachment), true);
  Draft.applyDraftHint(draft, 'att_a', publication({
    state: 'delivery_pending', stateVersion: 2, deliveryAttemptId: 'attempt-1',
  }), { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 2, waitReason: 'composer_busy' }, identity);
  assert.equal(attachment.waitReason, 'composer_busy');
  assert.equal(Draft.deliveryPending(draft), false, 'an omission never revokes the exact-attempt proof');

  // A higher canonical pending version for the SAME attempt preserves the evidence...
  Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'delivery_pending', stateVersion: 3, deliveryAttemptId: 'attempt-1',
  }));
  assert.equal(Draft.writeProofActive(attachment), true);
  // ...but a changed attempt invalidates it (a fresh write has not happened yet).
  Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'delivery_pending', stateVersion: 4, deliveryAttemptId: 'attempt-2',
  }));
  assert.equal(Draft.writeProofActive(attachment), false);
  assert.equal(Draft.deliveryPending(draft), true);
});

test('ready/failure/orphan/submitted invalidate the usable write stamp', () => {
  for (const [state, extra] of [
    ['ready', {}],
    ['failed', {}],
    ['orphaned', {}],
    ['submitted', { submittedInputId: 'submit-elsewhere' }],
  ]) {
    const draft = Draft.createDraft();
    const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
    Draft.adoptServerSnapshot(draft, 'att_a', publication({
      state: 'delivery_pending', stateVersion: 2, deliveryAttemptId: 'attempt-1',
    }));
    attachment._providerWriteObserved = true;
    attachment.verifiedProviderWrite = {
      deliveryAttemptId: 'attempt-1', attachmentId: 'server-a', sessionId: 'session-a',
      ownerHostId: 'host-a', continuityKey: 'install-a:session-a',
    };
    Draft.adoptServerSnapshot(draft, 'att_a', publication(Object.assign({
      state, stateVersion: 3, deliveryAttemptId: 'attempt-1',
    }, extra)));
    assert.equal(Draft.writeProofActive(attachment), false, state);
    assert.equal(attachment.verifiedProviderWrite, undefined, state);
    assert.equal(Draft.deliveryPending(draft), false, state);
  }
});

test('a nested hint cannot override identity, and a pre-attempt wait carries no proof', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  const snapshot = publication({
    state: 'delivery_pending', stateVersion: 2, deliveryAttemptId: 'attempt-1',
  });
  Draft.adoptServerSnapshot(draft, 'att_a', snapshot);

  // Wrong attempt: ignored outright, and never granted proof for the canonical attempt.
  assert.equal(Draft.applyDraftHint(draft, 'att_a', snapshot, {
    stateVersion: 2, deliveryAttemptId: 'attempt-other', hintSequence: 9, waitReason: 'nope', providerWriteObserved: true,
  }, {
    deliveryAttemptId: 'attempt-other', attachmentId: 'server-a', sessionId: 'session-a',
    ownerHostId: 'host-a', continuityKey: 'install-a:session-a',
  }), false);
  assert.equal(attachment.waitReason, undefined);
  assert.equal(Draft.writeProofActive(attachment), false);

  // Wrong version: a hint is only eligible together with its exact canonical snapshot.
  assert.equal(Draft.applyDraftHint(draft, 'att_a', snapshot, {
    stateVersion: 1, deliveryAttemptId: 'attempt-1', hintSequence: 9, waitReason: 'nope', providerWriteObserved: true,
  }), false);

  // The reconciler's pre-attempt ready/wait producer runs before any attempt exists: empty
  // attempt, no write proof, wait diagnostics only.
  const preAttempt = Draft.createDraft();
  const waiting = Draft.addUploading(preAttempt, { clientId: 'att_b', ownerHostId: 'host-a' });
  waiting.status = 'attaching';
  waiting.stateVersion = 0;
  Draft.applyDraftHint(preAttempt, 'att_b', { stateVersion: 0, deliveryAttemptId: '' }, {
    stateVersion: 0, deliveryAttemptId: '', hintSequence: 1, waitReason: 'composer_busy', providerWriteObserved: true,
  }, {});
  assert.equal(waiting.waitReason, 'composer_busy');
  assert.equal(Draft.writeProofActive(waiting), false, 'a wait that precedes the attempt carries no proof');

  // An incomplete identity can never persist proof (missing continuity key).
  const incomplete = Draft.createDraft();
  const noKey = Draft.addUploading(incomplete, {
    clientId: 'att_c', ownerHostId: 'host-a', attachmentId: 'server-c', deliveryAttemptId: 'attempt-1',
  });
  const canonical = publication({
    attachmentId: 'server-c', clientRequestId: 'att_c', state: 'delivery_pending',
    stateVersion: 1, deliveryAttemptId: 'attempt-1',
  });
  Draft.adoptServerSnapshot(incomplete, 'att_c', canonical);
  // The hint's wait diagnostic may still land, but no proof can be persisted without a
  // complete verified identity (the continuity key here is empty).
  Draft.applyDraftHint(incomplete, 'att_c', canonical, {
    stateVersion: 1, deliveryAttemptId: 'attempt-1', hintSequence: 1, waitReason: 'none', providerWriteObserved: true,
  }, {
    deliveryAttemptId: 'attempt-1', attachmentId: 'server-c', sessionId: 'session-a',
    ownerHostId: 'host-a', continuityKey: '',
  });
  assert.equal(Draft.writeProofActive(noKey), false);
});

test('ordered hint sequences never roll back wait diagnostics', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, {
    clientId: 'att_a', ownerHostId: 'host-a', attachmentId: 'server-a', deliveryAttemptId: 'attempt-1',
  });
  const snapshot = publication({
    state: 'delivery_pending', stateVersion: 2, deliveryAttemptId: 'attempt-1',
  });
  Draft.adoptServerSnapshot(draft, 'att_a', snapshot);
  const hint = (sequence, waitReason) => ({
    stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: sequence, waitReason,
  });
  assert.equal(Draft.applyDraftHint(draft, 'att_a', snapshot, hint(2, 'composer_busy')), true);
  assert.equal(attachment.waitReason, 'composer_busy');
  assert.equal(Draft.applyDraftHint(draft, 'att_a', snapshot, hint(1, 'stale_reason')), false,
    'a reordered lower sequence is ignored');
  assert.equal(attachment.waitReason, 'composer_busy');
  assert.equal(Draft.applyDraftHint(draft, 'att_a', snapshot, hint(2, 'stale_reason')), false,
    'a duplicate sequence is ignored');
  assert.equal(attachment.waitReason, 'composer_busy');
  assert.equal(Draft.applyDraftHint(draft, 'att_a', snapshot, hint(3, 'none')), true);
  assert.equal(attachment.waitReason, 'none');
});

test('a local freeze barrier survives snapshots and is released by its own completion', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a' });
  Draft.beginAttachment(draft, 'att_a');
  Draft.markAttached(draft, 'att_a', {});
  const started = Draft.beginSubmission(draft, {
    id: 'submit-1', textSnapshot: 'go', ownerHostId: 'host-a', provider: 'claude', now: 1000,
  });
  assert.equal(started.ok, true);
  assert.equal(attachment.status, 'freezing');

  // Our own frozen snapshot advances the canonical watermark without touching the barrier.
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'frozen', stateVersion: 5, submittedInputId: 'submit-1',
  })), true);
  assert.equal(attachment.status, 'freezing', 'the owned operation keeps its barrier');
  // The equal-version no-op still releases THIS operation through its own completion.
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'frozen', stateVersion: 5, submittedInputId: 'submit-1',
  })), false);
  assert.equal(Draft.markFrozen(draft, 'att_a').status, 'frozen');

  // An external completion (a different submission id) invalidates the conflicting local
  // operation into the existing indeterminate state and never sends another Enter.
  const external = Draft.createDraft();
  const row = Draft.addUploading(external, { clientId: 'att_b', ownerHostId: 'host-a' });
  Draft.markReady(external, 'att_b', { attachmentId: 'server-b' });
  Draft.beginAttachment(external, 'att_b');
  Draft.markAttached(external, 'att_b', {});
  Draft.beginSubmission(external, {
    id: 'submit-local', textSnapshot: 'go', ownerHostId: 'host-a', provider: 'claude', now: 1000,
  });
  Draft.adoptServerSnapshot(external, 'att_b', publication({
    attachmentId: 'server-b', clientRequestId: 'att_b', state: 'frozen', stateVersion: 3,
    submittedInputId: 'submit-other',
  }));
  assert.equal(row.status, 'indeterminate');
  assert.equal(external.submission.phase, 'indeterminate');
});

test('a failed/orphaned publication invalidates a conflicting local operation and never resumes it', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a' });
  Draft.beginAttachment(draft, 'att_a');
  Draft.markAttached(draft, 'att_a', {});
  Draft.beginSubmission(draft, { id: 'submit-1', textSnapshot: 'go', ownerHostId: 'host-a', provider: 'claude', now: 1000 });
  Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'orphaned', stateVersion: 6, stateReason: 'session was retired',
  }));
  assert.equal(attachment.status, 'failed');
  assert.equal(draft.submission.phase, 'indeterminate');
  assert.equal(Draft.deliveryPending(draft), false);
});

test('a higher snapshot updates metadata while a local edit operation keeps its own barrier', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a' });
  Draft.beginAttachment(draft, 'att_a');
  Draft.markAttached(draft, 'att_a', {});
  assert.equal(Draft.beginEditing(draft, 'att_a').status, 'editing');
  Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'unconfirmed', stateVersion: 7, revision: 12, etag: 'etag-12', stateReason: 'token not seen',
  }));
  assert.equal(attachment.status, 'editing', 'the captured edit operation is not rolled back');
  assert.equal(attachment.stateVersion, 7);
  assert.equal(attachment.revision, 12);
  assert.equal(Draft.finishEditing(draft, 'att_a', {}).status, 'unconfirmed',
    'finishing our local edit keeps the newer canonical delivery disposition');
});

// ---------------------------------------------------------------------------------------------

test('an incomplete or mistyped publication is invalid, and the trusted envelope wins', () => {
  const incomplete = [
    ['attachmentId', { attachmentId: undefined }],
    ['sessionId', { sessionId: undefined }],
    ['sessionId-empty', { sessionId: '' }],
    ['clientRequestId', { clientRequestId: undefined }],
    ['ownerHostId', { ownerHostId: undefined }],
    ['deliveryAttemptId', { deliveryAttemptId: undefined }],
    ['revision', { revision: '2' }],
    ['etag', { etag: 7 }],
    ['previewUrl', { previewUrl: { href: '/x' } }],
    ['providerOrdinal', { providerOrdinal: -3 }],
    ['submittedInputId', { submittedInputId: 42 }],
  ];
  for (const [label, patch] of incomplete) {
    const draft = Draft.createDraft();
    const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
    // A brand-new API contract: a publication missing required canonical fields is invalid rather
    // than inferred, and it never changes local state.
    assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication(patch)), false, label);
    assert.equal(attachment.status, 'uploading', label);
    assert.equal(attachment.stateVersion, undefined, label);
    assert.equal(typeof attachment._serverSnapshotInvalid, 'string', label);
  }

  // The trusted identity envelope is authoritative: a publication describing a different session,
  // request, owner or attachment is refused (authority is never derived from the publication).
  const trusted = {
    sessionId: 'session-a', clientRequestId: 'att_a', attachmentId: 'server-a', ownerHostId: 'host-a',
  };
  for (const [label, overrides] of [
    ['session', { sessionId: 'session-b' }],
    ['request', { clientRequestId: 'att_other' }],
    ['owner', { ownerHostId: 'host-b' }],
    ['attachment', { attachmentId: 'server-other' }],
  ]) {
    const draft = Draft.createDraft();
    const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
    assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication(overrides), null, trusted), false, label);
    assert.equal(attachment.status, 'uploading', label);
  }
  // ...and the matching publication on the same envelope is accepted.
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({}), null, trusted), true);
});

test('an auth-decorated display preview never conflicts with an identical raw publication', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  // The upload/list path stores the raw server URL canonically and a decorated copy for display.
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'delivery_pending', stateVersion: 2, previewUrl: '/api/image-preview',
  })), true);
  attachment.previewUrl = '/api/image-preview?token=local-auth-token';
  assert.equal(attachment.canonicalPreviewUrl, '/api/image-preview');

  // The identical raw WS publication (post-write hint) is NOT a conflict...
  const identity = {
    deliveryAttemptId: 'attempt-1', attachmentId: 'server-a', sessionId: 'session-a',
    ownerHostId: 'host-a', continuityKey: 'scope-hash',
  };
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'delivery_pending', stateVersion: 2, previewUrl: '/api/image-preview',
  }), {
    stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 1, waitReason: 'none',
    providerWriteObserved: true,
  }, identity), true, 'the hint lands: display decoration is not canonical');
  assert.equal(attachment._serverSnapshotConflict, undefined);
  assert.equal(Draft.writeProofActive(attachment), true);
  assert.equal(attachment.previewUrl, '/api/image-preview?token=local-auth-token',
    'adoption never overwrites the decorated display URL');

  // A genuinely different raw URL at the same version IS a conflict.
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'delivery_pending', stateVersion: 2, previewUrl: '/api/other-preview',
  })), false);
  assert.equal(attachment._serverSnapshotConflict.stateVersion, 2);
});

test('hint sequences must be non-coerced positive safe integers', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, {
    clientId: 'att_a', ownerHostId: 'host-a', attachmentId: 'server-a', deliveryAttemptId: 'attempt-1',
  });
  const snapshot = publication({
    state: 'delivery_pending', stateVersion: 2, deliveryAttemptId: 'attempt-1',
  });
  Draft.adoptServerSnapshot(draft, 'att_a', snapshot);
  const identity = {
    deliveryAttemptId: 'attempt-1', attachmentId: 'server-a', sessionId: 'session-a',
    ownerHostId: 'host-a', continuityKey: 'scope-hash',
  };
  for (const sequence of ['3', 1.5, 0, -1, Number.MAX_SAFE_INTEGER + 1, Number.NaN, undefined, null]) {
    assert.equal(Draft.applyDraftHint(draft, 'att_a', snapshot, {
      stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: sequence,
      waitReason: 'nope', providerWriteObserved: true,
    }, identity), false, String(sequence));
  }
  assert.equal(attachment.waitReason, undefined, 'no diagnostic was taken from an invalid hint');
  assert.equal(Draft.writeProofActive(attachment), false, 'no proof was taken from an invalid hint');
  assert.equal(Draft.applyDraftHint(draft, 'att_a', snapshot, {
    stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 1, waitReason: 'composer_busy',
  }, identity), true);
  assert.equal(attachment.waitReason, 'composer_busy');
  // A true proof cannot cross attempts even at a newer sequence.
  assert.equal(Draft.applyDraftHint(draft, 'att_a', snapshot, {
    stateVersion: 2, deliveryAttemptId: 'attempt-other', hintSequence: 99,
    waitReason: 'other', providerWriteObserved: true,
  }, { ...identity, deliveryAttemptId: 'attempt-other' }), false);
  assert.equal(Draft.writeProofActive(attachment), false);
  assert.equal(attachment.waitReason, 'composer_busy');
});

test('an own submitted snapshot preserves the owned local status and barrier', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_a', { attachmentId: 'server-a' });
  Draft.beginAttachment(draft, 'att_a');
  Draft.markAttached(draft, 'att_a', {});
  Draft.beginSubmission(draft, { id: 'submit-own', textSnapshot: 'go', ownerHostId: 'host-a', provider: 'claude', now: 10 });
  Draft.markIndeterminate(draft, 'provider acknowledgement unknown');
  assert.equal(attachment.status, 'indeterminate');

  // Our OWN submission completing on the server keeps the local barrier: the Finalize UI's
  // indeterminate state is not clobbered into 'frozen' by the publication.
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'submitted', stateVersion: 6, submittedInputId: 'submit-own',
  })), true);
  assert.equal(attachment.status, 'indeterminate');
  assert.equal(attachment.stateVersion, 6);
  assert.equal(draft.submission.phase, 'indeterminate');
  // ...and the owned completion can still release it at that equal canonical version.
  assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', publication({
    state: 'submitted', stateVersion: 6, submittedInputId: 'submit-own',
  })), false, 'an equal-version no-op');
  // The escape hatch for that lock is removal (the dead retryIndeterminate is gone).
  assert.equal(Draft.canRemoveAttachment(draft, 'att_a'), true);
  assert.equal(Draft.removeAttachment(draft, 'att_a'), true);
  assert.equal(draft.submission, null);

  // An EXTERNAL submission keeps the indeterminate state and never sends another Enter.
  const external = Draft.createDraft();
  const row = Draft.addUploading(external, { clientId: 'att_b', ownerHostId: 'host-a' });
  Draft.markReady(external, 'att_b', { attachmentId: 'server-b' });
  Draft.beginAttachment(external, 'att_b');
  Draft.markAttached(external, 'att_b', {});
  Draft.beginSubmission(external, { id: 'submit-mine', textSnapshot: 'go', ownerHostId: 'host-a', provider: 'claude', now: 10 });
  Draft.adoptServerSnapshot(external, 'att_b', publication({
    attachmentId: 'server-b', clientRequestId: 'att_b', state: 'submitted', stateVersion: 2,
    submittedInputId: 'submit-other',
  }));
  assert.equal(row.status, 'indeterminate');
  assert.equal(external.submission.phase, 'indeterminate');
});


test('terminal states cannot regain provider write evidence from a matching hint', () => {
  for (const state of ['ready', 'failed', 'orphaned']) {
    const draft = Draft.createDraft();
    const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
    const snapshot = publication({ state, stateVersion: 2 });
    const identity = { attachmentId: 'server-a', sessionId: 'session-a', ownerHostId: 'host-a',
      deliveryAttemptId: 'attempt-1', continuityKey: 'verified-scope-a' };
    Draft.adoptServerSnapshot(draft, 'att_a', snapshot, { stateVersion: 2, deliveryAttemptId: 'attempt-1',
      hintSequence: 1, waitReason: 'none', providerWriteObserved: true }, identity);
    assert.equal(Draft.writeProofActive(attachment), false, state);
    assert.equal(attachment.verifiedProviderWrite, undefined, state);
  }
});

test('restored provider evidence must match the current attachment as well as its saved identity', () => {
  for (const field of ['attachmentId', 'sessionId', 'ownerHostId', 'deliveryAttemptId']) {
    const draft = Draft.createDraft();
    const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
    const identity = { attachmentId: 'server-a', sessionId: 'session-a', ownerHostId: 'host-a',
      deliveryAttemptId: 'attempt-1', continuityKey: 'verified-scope-a' };
    Draft.adoptServerSnapshot(draft, 'att_a', publication({ state: 'delivery_pending', stateVersion: 2 }),
      { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 1, providerWriteObserved: true }, identity);
    assert.equal(Draft.writeProofActive(attachment), true);
    attachment._providerWriteObserved = false;
    attachment[field] = 'different-current-value';
    assert.equal(Draft.reactivateWriteProof(attachment, identity), false, field);
    assert.equal(Draft.writeProofActive(attachment), false, field);
  }
});


test('a new draft snapshot must include the complete canonical projection', () => {
  const complete = publication({ provider: 'codex', mode: 'token', ordinal: 1,
    deliveryConfirmed: false, deliveryConfirmedAt: '', submittedInputId: '', stateReason: '',
    mimeType: 'image/png', previewUrl: '/api/image-preview', editable: true,
    createdAt: '2026-10-14T00:00:00.000Z', updatedAt: '2026-10-14T00:00:00.000Z' });
  for (const field of ['providerLabel', 'deliveryConfirmed', 'previewUrl', 'revision', 'mode']) {
    const draft = Draft.createDraft();
    const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
    const malformed = { ...complete };
    delete malformed[field];
    assert.equal(Draft.adoptServerSnapshot(draft, 'att_a', malformed), false, field);
    assert.equal(attachment.status, 'uploading', field);
    assert.equal(attachment.attachmentId, undefined, field);
  }
});

test('finishing a local edit preserves the newest canonical delivery disposition', () => {
  for (const [state, status] of [['unconfirmed', 'unconfirmed'], ['delivery_pending', 'attaching']]) {
    const draft = Draft.createDraft();
    const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
    Draft.adoptServerSnapshot(draft, 'att_a', publication({ state: 'attached', stateVersion: 1 }));
    Draft.beginEditing(draft, 'att_a');
    Draft.adoptServerSnapshot(draft, 'att_a', publication({ state, stateVersion: 2 }));
    assert.equal(attachment.status, 'editing');
    assert.equal(Draft.finishEditing(draft, 'att_a').status, status);
    assert.equal(attachment.stateVersion, 2);
  }
});

test('an external canonical freeze invalidates a local edit barrier', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'att_a', ownerHostId: 'host-a' });
  Draft.adoptServerSnapshot(draft, 'att_a', publication({ state: 'attached', stateVersion: 1 }));
  Draft.beginEditing(draft, 'att_a');
  Draft.adoptServerSnapshot(draft, 'att_a', publication({ state: 'frozen', stateVersion: 2, submittedInputId: 'external-submit' }));
  assert.equal(attachment.status, 'indeterminate');
  assert.equal(Draft.finishEditing(draft, 'att_a'), null, 'the retired edit completion cannot restore attached');
});


test('ordered ready-state hints project composer waiting without changing lifecycle or granting write proof', () => {
  const draft = Draft.createDraft();
  const attachment = Draft.addUploading(draft, { clientId: 'ready-wait', ownerHostId: 'host-a' });
  const snapshot = publication({ state: 'ready', stateVersion: 1, deliveryAttemptId: '' });
  const hint = (sequence, reason) => ({ stateVersion: 1, deliveryAttemptId: '', hintSequence: sequence, waitReason: reason });
  Draft.adoptServerSnapshot(draft, attachment.clientId, snapshot, hint(2, 'approval_open'));
  assert.equal(attachment.status, 'ready');
  assert.equal(attachment.waitingForComposer, true);
  assert.equal(Draft.writeProofActive(attachment), false);
  assert.equal(Draft.deliveryPending(draft), false, 'a ready wait indicator does not block raw input or manufacture a pending write');
  Draft.adoptServerSnapshot(draft, attachment.clientId, snapshot, hint(1, 'none'));
  assert.equal(attachment.waitingForComposer, true, 'a stale hint cannot clear the waiting projection');
  Draft.adoptServerSnapshot(draft, attachment.clientId, snapshot, hint(3, 'none'));
  assert.equal(attachment.waitingForComposer, false);
  assert.equal(attachment.status, 'ready');
});

// ---------------------------------------------------------------------------------------------
// The held submission. A remote
// session's Enter with unresolved uploads holds instead of blocking/aborting, releases once
// every attachment is attached, and on failure keeps the text and images.

test('a remote owner host is held, a same-host owner is not', () => {
  assert.equal(Draft.isRemoteOwnerHost('host-b', ['host-a']), true);
  assert.equal(Draft.isRemoteOwnerHost('host-a', ['host-a']), false);
  assert.equal(Draft.isRemoteOwnerHost('', ['host-a']), false, 'an unknown owner is never held');

  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  const begun = Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1000, maxMs: Draft.HELD_SUBMIT_MAX_MS });
  assert.equal(begun.ok, true);
  assert.equal(begun.held.phase, 'held');
  assert.equal(Draft.heldChipText('box-b7'), 'Waiting for box-b7 — will send when the images attach');
  assert.equal(Draft.heldUnresolvedAttachments(draft).length, 1, 'the uploading attachment is still unresolved');
});

// The hold is no longer remote-only, so the notice must read
// naturally for a LOCAL session too -- there is no machine name to name, and "the machine that
// owns this session" is wrong when the session runs on this very CTM. A named (remote) machine
// keeps the wording exactly.
test('the held notice describes the wait itself for a LOCAL session (no machine name)', () => {
  // The wait toast now starts the moment the Enter is held, so its local
  // words must say the typed message is KEPT -- "Sending when the image is ready…" read as if the
  // send had already happened while the composer was empty.
  assert.equal(Draft.heldChipText(''), 'Waiting for the image to upload — your message will send with it.');
  assert.equal(Draft.heldChipText('   '), 'Waiting for the image to upload — your message will send with it.');
  assert.match(Draft.heldChipText(''), /your message will send with it/);
  assert.doesNotMatch(Draft.heldChipText(''), /^Sending/, 'the local wait is not described as already sending');
  // The local not-sent words must be true for EVERY failure cause. A local
  // hold fails on a 400, on a broken upload, on the deadline -- "CTM didn't answer" was only ever
  // true for the REMOTE hold, where the machine name makes it literal.
  assert.equal(Draft.heldNotSentText(''), "Not sent — the image didn't upload. Your text is still in the box.");
  assert.doesNotMatch(Draft.heldNotSentText(''), /answer/, 'the local wording claims no reachability cause');
  assert.doesNotMatch(Draft.heldNotSentText(''), /CTM/, 'and does not blame CTM for the upload failure');
  // A named machine is untouched (the remote strings).
  assert.equal(Draft.heldChipText('box-b7'), 'Waiting for box-b7 — will send when the images attach');
  assert.equal(Draft.heldNotSentText('box-b7'), "Not sent — box-b7 didn't answer. Your text is still in the box.");
});

test('a stalled-then-succeeding upload releases the held submission exactly once', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1000 });
  assert.deepEqual(Draft.observeHeldSubmission(draft, { now: 1200 }), { action: 'wait', pending: 1 });
  Draft.markReady(draft, 'a', { attachmentId: 'srv-a' });
  assert.deepEqual(Draft.observeHeldSubmission(draft, { now: 1500 }), { action: 'wait', pending: 1 }, 'ready is not attached yet');
  Draft.beginAttachment(draft, 'a');
  Draft.markAttached(draft, 'a');
  assert.equal(Draft.observeHeldSubmission(draft, { now: 2000 }).action, 'release');
  assert.equal(Draft.observeHeldSubmission(draft, { now: 2100 }).action, 'released', 'a second observation never releases again');
  assert.equal(draft.heldSubmission.phase, 'releasing');
  assert.equal(Draft.observeHeldSubmission(draft, { now: 2200 }).action, 'released');
});

test('a non-retryable failure ends the hold with the text and images kept', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1000, textSnapshot: 'delete the backup' });
  Draft.markFailed(draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  const outcome = Draft.observeHeldSubmission(draft, { now: 1500 });
  assert.equal(outcome.action, 'fail');
  assert.equal(draft.heldSubmission.phase, 'not_sent');
  assert.equal(draft.heldSubmission.failureReason, 'attachment_failed');
  assert.equal(draft.heldSubmission.textSnapshot, 'delete the backup');
  assert.equal(draft.attachments.length, 1, 'the image is kept');
  assert.equal(Draft.heldNotSentText('box-b7'), "Not sent — box-b7 didn't answer. Your text is still in the box.");
  assert.equal(Draft.observeHeldSubmission(draft, { now: 1600 }).action, 'not_sent', 'a failed hold never re-reports fail');
});

test('a retryable failure keeps the hold and is offered for re-issue', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1000 });
  Draft.markFailed(draft, 'a', { code: 'CTM_UPLOAD_NETWORK', message: 'offline', retryable: true, status: 0 });
  assert.deepEqual(Draft.observeHeldSubmission(draft, { now: 1400 }), { action: 'wait', pending: 1 }, 'a retryable failure keeps the hold waiting, never releases past it');
  assert.equal(Draft.heldBrokenAttachments(draft).length, 0, 'a retryable failure never breaks the hold');
  assert.deepEqual(Draft.heldRetryableAttachments(draft).map(item => item.clientId), ['a']);
});

test('a second Enter during the hold is a no-op, never a discard', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  const first = Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1000, textSnapshot: 'first' });
  assert.equal(first.ok, true);
  const second = Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1100, textSnapshot: 'second' });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'already_held');
  assert.equal(draft.heldSubmission.heldSince, 1000, 'the original hold is untouched');
  assert.equal(draft.heldSubmission.textSnapshot, 'first');
  assert.equal(draft.attachments.length, 1, 'no attachment was discarded');
  assert.equal(draft.attachments[0].status, 'uploading');
});

test('a held submission fails at its deadline and never before', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1000, maxMs: 5000 });
  assert.equal(Draft.observeHeldSubmission(draft, { now: 5999 }).action, 'wait');
  const outcome = Draft.observeHeldSubmission(draft, { now: 6000 });
  assert.equal(outcome.action, 'fail');
  assert.equal(outcome.reason, 'deadline');
  assert.equal(draft.heldSubmission.phase, 'not_sent');
});

test('a held record round-trips through serialize/hydrate and a reload becomes not-sent', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1000, textSnapshot: 'keep me' });
  const restored = Draft.hydrateDraft(Draft.serializeDraft(draft));
  assert.equal(restored.heldSubmission.machineId, 'box-b7');
  assert.equal(restored.heldSubmission.phase, 'not_sent', 'a reload cannot resume a hold');
  assert.equal(restored.heldSubmission.failureReason, 'reload');
  assert.equal(restored.heldSubmission.textSnapshot, 'keep me');
});

test('a submission in flight is never held over', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  Draft.markReady(draft, 'a', { attachmentId: 'srv-a' });
  Draft.beginAttachment(draft, 'a');
  Draft.markAttached(draft, 'a');
  const submitted = Draft.beginSubmission(draft, { ownerHostId: 'host-b', supported: true, now: 1000 });
  assert.equal(submitted.ok, true, 'the fixture really has a submission in flight');
  const begun = Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1100 });
  assert.equal(begun.ok, false);
  assert.equal(begun.code, 'submission_in_flight');
  assert.equal(draft.heldSubmission, undefined);
});

// A Retry must clear the not_sent record and re-arm a FRESH hold
// (never `already_held`), carrying the accepted Enter so the runtime can re-run the normal submit.
test('a not_sent hold can be re-armed for Retry, carrying the accepted Enter', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  const first = Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1000, enterData: '\r' });
  assert.equal(first.held.enterData, '\r', 'the accepted Enter is recorded');
  assert.equal(Draft.beginHeldSubmission(draft, { machineId: 'box-b7' }).code, 'already_held');
  Draft.markFailed(draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad', retryable: false, status: 400 });
  assert.equal(Draft.observeHeldSubmission(draft, { now: 1200 }).action, 'fail');
  assert.equal(draft.heldSubmission.phase, 'not_sent');
  // Retry: drop the record, re-arm, and the re-issued upload is waited on, then released once.
  Draft.clearHeldSubmission(draft);
  assert.equal(draft.heldSubmission, null, 'Retry starts from a clean record');
  const rearmed = Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 2000, enterData: '\r' });
  assert.equal(rearmed.ok, true, 'a later Enter is not swallowed as already_held');
  Draft.retryFailed(draft, 'a', { phase: 'upload' });
  assert.equal(draft.attachments[0].status, 'uploading');
  assert.deepEqual(Draft.observeHeldSubmission(draft, { now: 2100 }), { action: 'wait', pending: 1 });
  Draft.markReady(draft, 'a', { attachmentId: 'srv-a' });
  Draft.beginAttachment(draft, 'a');
  Draft.markAttached(draft, 'a');
  assert.equal(Draft.observeHeldSubmission(draft, { now: 2200 }).action, 'release');
  assert.equal(Draft.observeHeldSubmission(draft, { now: 2300 }).action, 'released', 'never releases twice');
});

test('the accepted Enter survives a serialize/hydrate round trip', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  Draft.beginHeldSubmission(draft, { machineId: 'box-b7', now: 1000, enterData: '\r' });
  const restored = Draft.hydrateDraft(Draft.serializeDraft(draft));
  assert.equal(restored.heldSubmission.enterData, '\r');
  assert.equal(restored.heldSubmission.phase, 'not_sent', 'a reload still cannot resume a hold');
});

// The held submission's ENTRY set is
// `heldWaitingAttachments` -- in-flight OR a retryable failure; nothing else.
test('heldWaitingAttachments is the hold entry set — in-flight plus retryable failure only', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });   // retryable failure
  Draft.addUploading(draft, { clientId: 'b', ownerHostId: 'host-b' });   // non-retryable failure
  Draft.addUploading(draft, { clientId: 'c', ownerHostId: 'host-b' });   // attached
  Draft.addUploading(draft, { clientId: 'd', ownerHostId: 'host-b' });   // uploading (in flight)
  Draft.addUploading(draft, { clientId: 'e', ownerHostId: 'host-b' });   // ready
  Draft.addUploading(draft, { clientId: 'f', ownerHostId: 'host-b' });   // attaching
  Draft.markFailed(draft, 'a', { code: 'CTM_UPLOAD_NETWORK', message: 'offline', retryable: true, status: 0 });
  Draft.markFailed(draft, 'b', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  Draft.markReady(draft, 'c', { attachmentId: 'srv-c' });
  Draft.beginAttachment(draft, 'c');
  Draft.markAttached(draft, 'c');
  Draft.markReady(draft, 'e', { attachmentId: 'srv-e' });
  Draft.markReady(draft, 'f', { attachmentId: 'srv-f' });
  Draft.beginAttachment(draft, 'f');
  assert.deepEqual(
    Draft.heldWaitingAttachments(draft).map(item => item.clientId).sort(),
    ['a', 'd', 'e', 'f'],
    'retryable failure (a) + every in-flight row (d/e/f); excludes non-retryable (b) and attached (c)');
  assert.deepEqual(
    Draft.heldUnresolvedAttachments(draft).map(item => item.clientId).sort(),
    ['d', 'e', 'f'],
    'the older in-flight-only helper still excludes the retryable failure');
});

// An owner-unreachable hold records the
// episode's own id, the hub generation and the state-sync frame receipt it saw, and waits on the
// owner AND a fresh frame; a refused release re-holds the SAME episode.
function heldDraft(opts) {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  Draft.markReady(draft, 'a', { attachmentId: 'srv-a' });
  Draft.beginAttachment(draft, 'a');
  Draft.markAttached(draft, 'a');
  Draft.beginHeldSubmission(draft, Object.assign({ machineId: 'box-b7' }, opts));
  return draft;
}

test('a plain uploading hold ignores ownerReachable and releases the moment images attach', () => {
  const draft = heldDraft({ now: 1000 });
  assert.equal(Draft.observeHeldSubmission(draft, { now: 1100, ownerReachable: false }).action, 'release',
    'a hold that is not waiting on the owner is unaffected by the link state');
});

test('an upload waiting on the identity check reads "Waiting for CTM", and only then', () => {
  // While the uploader waits on the identity check, the chip state is the neutral wait state and the
  // progress percentage is suppressed -- the wait is not progress. authorityWait is set by the
  // uploader's onAuthorityWait callback (index.html) and cleared when the real POST starts.
  assert.equal(Draft.statusText({ status: 'uploading', authorityWait: true, progress: 0.4 }), 'Waiting for CTM');
  assert.equal(Draft.statusText({ status: 'uploading', authorityWait: true }), 'Waiting for CTM');
  // Every other uploading row keeps its progress text, and the wait state is not an error/warn state.
  assert.equal(Draft.statusText({ status: 'uploading', progress: 0.4 }), 'Uploading 40%');
  assert.equal(Draft.statusText({ status: 'uploading', authorityWait: false, progress: 0.4 }), 'Uploading 40%');
  assert.equal(Draft.statusText({ status: 'uploading' }), 'Uploading');
});
