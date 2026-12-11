'use strict';

// A submission that failed BEFORE Enter is presumed aborted (the chips return to their
// pre-submission state and stay removable); a submission that may have reached the provider
// (enter_sent) stays indeterminate and its chip's removal is a LOCAL dismissal -- no server
// DELETE and no re-send. The box-side sweep returns a stale, delivery-confirmed frozen
// draft to `attached` instead of lying with `failed`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Draft = require('../public/js/terminal-attachment-draft');
const { createMediaStore } = require('../lib/media-store');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const PROJECT_ROOT = path.join(__dirname, '..');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

function attachedDraft(clientIds) {
  const draft = Draft.createDraft();
  clientIds.forEach((clientId, index) => {
    Draft.addUploading(draft, { clientId, filename: clientId + '.png', ownerHostId: 'host-a' });
    Draft.markReady(draft, clientId, { attachmentId: 'server-' + clientId, revision: index + 1 });
    Draft.beginAttachment(draft, clientId);
    Draft.markAttached(draft, clientId, { providerOrdinal: index + 1, providerLabel: '[Image #' + (index + 1) + ']' });
  });
  return draft;
}

function startSubmission(draft, id) {
  return Draft.beginSubmission(draft, {
    id: id || 'submit-a', textSnapshot: 'go', ownerHostId: 'host-a', provider: 'claude', now: 100,
  });
}

// --- Presumed abort before Enter ----------------------------------------------------

test('a failure before Enter aborts the submission and restores the frozen chips', () => {
  const draft = attachedDraft(['att_a', 'att_b']);
  assert.equal(startSubmission(draft).ok, true);
  Draft.markFrozen(draft, 'att_a');
  Draft.markFrozen(draft, 'att_b');
  assert.equal(draft.submission.phase, 'awaiting_enter');
  assert.equal(Draft.enterMayHaveBeenSent(draft), false);

  assert.equal(Draft.failSubmission(draft, 'image-refs failed'), 'aborted');
  assert.equal(draft.submission, null);
  assert.deepEqual(draft.attachments.map(item => item.status), ['attached', 'attached']);
  assert.deepEqual(
    draft.attachments.map(item => Draft.dismissDisposition(draft, item)),
    ['detach', 'detach'],
    'an aborted draft is an ordinary editable draft again',
  );
});

test('an unconfirmed attachment returns to unconfirmed, never to a confirmed attached', () => {
  const draft = Draft.createDraft();
  Draft.addUploading(draft, { clientId: 'att_u', filename: 'u.png', ownerHostId: 'host-a' });
  Draft.markReady(draft, 'att_u', { attachmentId: 'server-u' });
  Draft.beginAttachment(draft, 'att_u');
  Draft.markAttached(draft, 'att_u');
  Draft.markUnconfirmed(draft, 'att_u');
  assert.equal(draft.attachments[0].status, 'unconfirmed');
  assert.equal(startSubmission(draft).ok, true);
  Draft.markFrozen(draft, 'att_u');

  assert.equal(Draft.failSubmission(draft, 'record-image-refs failed'), 'aborted');
  assert.equal(draft.submission, null);
  assert.equal(draft.attachments[0].status, 'unconfirmed');
});

test('failSubmission is a no-op with no submission in flight', () => {
  const draft = attachedDraft(['att_a']);
  assert.equal(Draft.failSubmission(draft, 'nothing to fail'), '');
  assert.equal(draft.attachments[0].status, 'attached');
});

// --- A failure after Enter stays indeterminate, the chip is dismissed locally --------

test('a failure after Enter stays indeterminate and its chips are dismissed locally', () => {
  const draft = attachedDraft(['att_a', 'att_b']);
  startSubmission(draft);
  Draft.markFrozen(draft, 'att_a');
  Draft.markFrozen(draft, 'att_b');
  Draft.markEnterSent(draft);
  assert.equal(Draft.enterMayHaveBeenSent(draft), true);

  assert.equal(Draft.failSubmission(draft, 'submit failed'), 'indeterminate');
  assert.equal(draft.submission.phase, 'indeterminate');
  assert.equal(draft.submission.resumePhase, 'enter_sent');
  assert.deepEqual(draft.attachments.map(item => item.status), ['indeterminate', 'indeterminate']);

  for (const attachment of draft.attachments) {
    assert.equal(Draft.dismissDisposition(draft, attachment), 'dismiss-submitted', attachment.clientId);
    assert.equal(Draft.canRemoveAttachment(draft, attachment.clientId), false, attachment.clientId);
    assert.equal(Draft.removeAttachment(draft, attachment.clientId), false, attachment.clientId);
  }
  assert.equal(draft.attachments.length, 2, 'a refused removal leaves the draft untouched');

  assert.equal(Draft.dismissSubmitted(draft), true);
  assert.equal(draft.submission, null);
  assert.equal(draft.attachments.length, 0, 'the local dismissal completes the submission');
});

test('markEnterSent alone blocks removal even before an error flips the phase', () => {
  const draft = attachedDraft(['att_a']);
  startSubmission(draft);
  Draft.markFrozen(draft, 'att_a');
  Draft.markEnterSent(draft);
  assert.equal(Draft.canRemoveAttachment(draft, 'att_a'), false);
  assert.equal(Draft.dismissSubmitted(draft), false, 'a non-indeterminate submission is never dismissed');
});

// --- A restored pre-Enter indeterminate submission is escapable ----------------------

test('a restored pre-Enter indeterminate submission can be removed (abort, then remove)', () => {
  const draft = attachedDraft(['att_a', 'att_b']);
  startSubmission(draft);
  Draft.markFrozen(draft, 'att_a');
  Draft.markFrozen(draft, 'att_b');

  // The restore path (hydrateDraft) turns any non-confirmed submission into `indeterminate`
  // WITHOUT a resumePhase, which is exactly the shape a box restart leaves behind.
  const restored = Draft.hydrateDraft(Draft.serializeDraft(draft));
  assert.equal(restored.submission.phase, 'indeterminate');
  assert.equal(restored.submission.resumePhase, undefined);
  assert.equal(Draft.enterMayHaveBeenSent(restored), false);
  assert.deepEqual(restored.attachments.map(item => item.status), ['indeterminate', 'indeterminate']);

  assert.equal(Draft.canRemoveAttachment(restored, 'att_a'), true);
  assert.equal(Draft.dismissSubmitted(restored), false, 'nothing was sent, so nothing is "submitted"');
  assert.equal(Draft.dismissDisposition(restored, restored.attachments[0]), 'remove');

  assert.equal(Draft.removeAttachment(restored, 'att_a'), true);
  assert.equal(restored.submission, null, 'the removal aborts the pre-Enter submission first');
  assert.deepEqual(restored.attachments.map(item => item.clientId), ['att_b']);
  assert.equal(restored.attachments[0].status, 'attached', 'the sibling chip is restored too, so the next send is not blocked');
});

test('a restored post-Enter submission stays local-only', () => {
  const draft = attachedDraft(['att_a']);
  startSubmission(draft);
  Draft.markFrozen(draft, 'att_a');
  Draft.markEnterSent(draft);
  Draft.markIndeterminate(draft, 'no acknowledgement');

  const restored = Draft.hydrateDraft(Draft.serializeDraft(draft));
  assert.equal(restored.submission.phase, 'indeterminate');
  assert.equal(Draft.enterMayHaveBeenSent(restored), true);
  assert.equal(Draft.canRemoveAttachment(restored, 'att_a'), false);
  assert.equal(Draft.dismissDisposition(restored, restored.attachments[0]), 'dismiss-submitted');
});

// --- Transient phases stay disabled --------------------------------------------------

test('freezing/awaiting_enter chips stay disabled and unremovable', () => {
  const draft = attachedDraft(['att_a', 'att_b']);
  startSubmission(draft);
  assert.equal(draft.submission.phase, 'freezing');
  for (const attachment of draft.attachments) {
    assert.equal(Draft.dismissDisposition(draft, attachment), 'disabled', 'freezing');
    assert.equal(Draft.canRemoveAttachment(draft, attachment.clientId), false, 'freezing');
  }

  Draft.markFrozen(draft, 'att_a');
  Draft.markFrozen(draft, 'att_b');
  assert.equal(draft.submission.phase, 'awaiting_enter');
  for (const attachment of draft.attachments) {
    assert.equal(Draft.dismissDisposition(draft, attachment), 'disabled', 'awaiting_enter');
    assert.equal(Draft.canRemoveAttachment(draft, attachment.clientId), false, 'awaiting_enter');
  }
});

test('canRemoveAttachment still refuses an unknown client id', () => {
  const draft = attachedDraft(['att_a']);
  assert.equal(Draft.canRemoveAttachment(draft, 'att_missing'), false);
  assert.equal(Draft.removeAttachment(draft, 'att_missing'), false);
  assert.equal(draft.attachments.length, 1);
});

// --- client wiring (+ the split disposition) --------------------------------------------

test('the client checks local removability before it ever issues a server DELETE', () => {
  const html = readDashboardClientSource(PROJECT_ROOT);
  const start = html.indexOf('async function _terminalRemoveDraftAttachment(');
  const end = html.indexOf('function _terminalDismissAttachment(', start);
  assert.ok(start >= 0 && end > start, 'the removal handler must exist');
  const handler = html.slice(start, end);
  const guard = handler.indexOf('Draft.canRemoveAttachment(draft, attachment.clientId)');
  const serverDelete = handler.indexOf('_terminalDeleteServerDraft');
  assert.ok(guard >= 0, 'the local removability guard is missing');
  assert.ok(serverDelete > guard, 'the guard must run before the server DELETE');

  const dismissStart = end;
  const dismissEnd = html.indexOf('function _terminalAdjacentAttachmentClientId(', dismissStart);
  const dismiss = html.slice(dismissStart, dismissEnd);
  assert.match(dismiss, /action === 'dismiss-submitted'/);
  assert.match(dismiss, /Draft\.dismissSubmitted\(draft\)/);
  assert.match(dismiss, /'indeterminate_dismissed_by_user'/);
});

test('both failure tails and the deadline tail route through Draft.failSubmission', () => {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, 'public/index.html'), 'utf8');
  assert.equal((html.match(/Draft\.failSubmission\(/g) || []).length, 2,
    'the send catch and the resume catch are the only two client failure tails');
  assert.equal(html.includes('Draft.markIndeterminate('), false,
    'no client call site may bypass the presumed-abort decision');

  const runtime = fs.readFileSync(path.join(PROJECT_ROOT, 'public/js/terminal/runtime-10.js'), 'utf8')
  + fs.readFileSync(path.join(PROJECT_ROOT, 'public/js/terminal/runtime-10-b.js'), 'utf8');
  const start = runtime.indexOf('function _terminalHandleAttachmentSubmissionDeadline(');
  assert.ok(start >= 0, 'the deadline handler must exist');
  const handler = runtime.slice(start, runtime.indexOf('\n}', start));
  assert.match(handler, /Draft\.failSubmission\(draft, 'Image send timed out before Enter'\)/);
  assert.equal(/markIndeterminate/.test(handler), false,
    'the deadline never forwards Enter, so it must never mark indeterminate');
});

// --- The box sweep (lib/media-draft-owner.js reconcileStaleDrafts) -------------------

async function withStore(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-draft-sweep-'));
  const store = await createMediaStore({
    dataDir,
    projectEntry: async () => ({}),
    assertDraftOwner: () => 'local-test',
    scheduleReconcile: fn => setImmediate(fn),
  });
  try {
    return await fn(store);
  } finally {
    try { await store.close(); } catch (error) { /* expected: a closed store is not a test failure */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

const STALE = { staleMs: 60_000, now: () => Date.now() + 10 * 60_000 };

test('a stale delivery-confirmed frozen draft returns to attached with no submittedInputId', async () => {
  await withStore(async store => {
    const created = await store.createDraft({
      sessionId: 'session-sweep', provider: 'claude', requestId: 'sweep-frozen',
      filename: 'frozen.png', mimeType: 'image/png', buffer: PNG,
    });
    await store.beginDraftDelivery({
      sessionId: 'session-sweep', attachmentId: created.attachmentId,
      attemptId: 'attempt-1', expectedRevision: created.revision,
    });
    const delivered = await store.completeDraftDelivery({
      sessionId: 'session-sweep', attachmentId: created.attachmentId, attemptId: 'attempt-1',
      outcome: 'attached', expectedRevision: created.revision, providerOrdinal: 1,
    });
    const frozen = await store.setDraftState({
      sessionId: 'session-sweep', attachmentId: created.attachmentId,
      expectedRevision: delivered.revision, state: 'frozen', submittedInputId: 'input-1',
    });
    assert.equal(frozen.state, 'frozen');
    assert.equal(frozen.submittedInputId, 'input-1');

    const recovered = await store.reconcileStaleDrafts('session-sweep', { staleMs: STALE.staleMs, now: STALE.now() });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].state, 'attached');
    assert.equal(recovered[0].submittedInputId, '', 'the stale submission link is cleared');
    assert.equal(recovered[0].stateReason, 'Send was interrupted before Enter; image is still in the composer.');
    assert.equal(recovered[0].deliveryConfirmed, true, 'the delivery really was confirmed -- that is why this is not a failure');
  });
});

test('a stale frozen draft without delivery confirmation keeps today\'s failed', async () => {
  await withStore(async store => {
    const created = await store.createDraft({
      sessionId: 'session-sweep', provider: 'claude', requestId: 'sweep-unconfirmed-frozen',
      filename: 'unconfirmed.png', mimeType: 'image/png', buffer: PNG,
    });
    const frozen = await store.setDraftState({
      sessionId: 'session-sweep', attachmentId: created.attachmentId,
      expectedRevision: created.revision, state: 'frozen', submittedInputId: 'input-2',
    });
    assert.equal(frozen.state, 'frozen');

    const recovered = await store.reconcileStaleDrafts('session-sweep', { staleMs: STALE.staleMs, now: STALE.now() });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].state, 'failed');
    assert.equal(recovered[0].stateReason, 'Image delivery was interrupted. Retry or remove it.');
  });
});

test('a stale delivery_pending draft keeps today\'s failed', async () => {
  await withStore(async store => {
    const created = await store.createDraft({
      sessionId: 'session-sweep', provider: 'claude', requestId: 'sweep-pending',
      filename: 'pending.png', mimeType: 'image/png', buffer: PNG,
    });
    const pending = await store.beginDraftDelivery({
      sessionId: 'session-sweep', attachmentId: created.attachmentId,
      attemptId: 'attempt-pending', expectedRevision: created.revision,
    });
    assert.equal(pending.state, 'delivery_pending');

    const recovered = await store.reconcileStaleDrafts('session-sweep', { staleMs: STALE.staleMs, now: STALE.now() });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].state, 'failed');
    assert.equal(recovered[0].stateReason, 'Image delivery was interrupted. Retry or remove it.');
  });
});

test('setDraftState keeps the current submittedInputId unless clearSubmittedInputId is true', async () => {
  await withStore(async store => {
    const created = await store.createDraft({
      sessionId: 'session-sweep', provider: 'claude', requestId: 'sweep-default',
      filename: 'default.png', mimeType: 'image/png', buffer: PNG,
    });
    const frozen = await store.setDraftState({
      sessionId: 'session-sweep', attachmentId: created.attachmentId,
      expectedRevision: created.revision, state: 'frozen', submittedInputId: 'input-keep',
    });
    assert.equal(frozen.submittedInputId, 'input-keep');

    const renamed = await store.setDraftState({
      sessionId: 'session-sweep', attachmentId: created.attachmentId,
      expectedRevision: frozen.revision, state: 'frozen',
    });
    assert.equal(renamed.submittedInputId, 'input-keep', 'an empty submittedInputId still means "keep"');

    const cleared = await store.setDraftState({
      sessionId: 'session-sweep', attachmentId: created.attachmentId,
      expectedRevision: renamed.revision, state: 'attached', clearSubmittedInputId: true,
    });
    assert.equal(cleared.submittedInputId, '');
  });
});
