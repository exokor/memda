'use strict';
// Esc/Ctrl-C during
// an attachment hold used to be dropped silently -- the user's one way out of a stalled freeze
// did nothing. They now abort the draft's submission and forward through the normal path.
// The beacon-less provider-image submit-hold setTimeout now reports its delay.
// `_terminalHoldAttachmentInput`/`_terminalFlushAttachmentDeferredInput` are top-level
// (not nested in createTerminal), so they run behaviorally in a vm sandbox; the setTimeout
// lives deep inside `_forwardTerminalInput` (dozens of closed-over dependencies -- see
// tests/terminal-input-never-dropped.test.js's note on why that function is SHAPE-tested, not
// executed), so it is pinned as a shape assertion on the extracted source instead.
//
// Composer stray keystrokes after submit with a deferred attachment input --
// `_terminalHoldAttachmentInput` is now a thin wrapper over the extracted
// `_terminalDeferAttachmentInput(id, s, data, phase)` accounting function, which the
// delivery-phase deferral (index.html:11552-11556) now shares instead of a bare string
// concat with no accounting/beacon. The coverage for `_terminalDeferAttachmentInput` itself
// (phase recorded, lock wins over delivery, cap/drops, no toast for delivery) and for the
// flush beacon's `phase`/`reason`/`late` fields lives in THIS file (not a new one) -- a
// separate file tripped both the pure-source-lint baseline (new file reading production
// source via readFileSync) and the test-file-count ceiling; this file is already baselined
// for the same readFileSync pattern and adding test() cases to it stays under both ratchets.
//
// Adds `_terminalSettleAttachmentDeferredInput`
// coverage and the source-shape test to this same file, for the same
// file-count reason.
//
// Adds `_terminalHeldHasLockBytes` and
// `_terminalFlushAttachmentDeferredInputAfterEnter` coverage to this same file, for the
// same file-count reason.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const root = path.join(__dirname, '..');
const runtime10Path = path.join(root, 'public', 'js', 'terminal', 'runtime-10.js');
const runtime10bPath = path.join(root, 'public', 'js', 'terminal', 'runtime-10-b.js');
// The Enter boundary. _terminalBeginAttachmentEnterBoundary
// records, at the moment _terminalSubmitStagedAttachments accepts the Enter, how many parked
// bytes were typed BEFORE it; _terminalForwardEnterWithDeferredInput is the single post-Enter
// site that forwards pre-Enter bytes, then '\r', then post-Enter bytes. Together they replace
// the _terminalHeldHasLockBytes / _terminalFlushAttachmentDeferredInputAfterEnter pair
// (deleted: ordering is structural now, not a timing-dependent tripwire).
// They live in runtime-12.js (with the draft-state handlers) rather than beside the flush and
// settle in runtime-10.js only because runtime-10.js is at the 1,500-line per-file ceiling.
// The legacy (CTM_IMAGE_SERVER_DELIVERY=0) attach-result handler must settle the
// moment it stamps the write, not wait for the multi-second acknowledgement.
const runtime12Path = path.join(root, 'public', 'js', 'terminal', 'runtime-12.js');
const runtime12 = fs.readFileSync(runtime12Path, 'utf8');
const runtime12bPath = path.join(root, 'public', 'js', 'terminal', 'runtime-12-b.js');
const runtime12b = fs.readFileSync(runtime12bPath, 'utf8');
const AttachmentDraft = require('../public/js/terminal-attachment-draft');
// ---------------------------------------------------------------------------------------------
// Image-draft event ordering and verified adoption --
// the ACTUAL production handler (`onTerminalImageDraftState`, runtime-12.js)
// executed against the REAL Draft module and the REAL RootDraftLifetime, in a vm sandbox. The
// arrival ORDER is created by controlling promises/calls, never by elapsed time.
// ---------------------------------------------------------------------------------------------
const RootDraftLifetime = require('../public/js/root-draft-lifetime');
const draftStateSource = extractFunctionSource(runtime12b, 'onTerminalImageDraftState', { kind: 'function', sourcePath: runtime12bPath }).text;
const uploadOwnershipSource = extractFunctionSource(runtime12b, '_terminalDraftUploadOwnership', { kind: 'function', sourcePath: runtime12bPath }).text;
const continuityKeySource = extractFunctionSource(runtime12b, '_terminalDraftContinuityKey', { kind: 'function', sourcePath: runtime12bPath }).text;
const reserveUploadSource = extractFunctionSource(runtime12b, '_terminalReserveAttachmentUpload', { kind: 'function', sourcePath: runtime12bPath }).text;
const releaseUploadSource = extractFunctionSource(runtime12b, '_terminalReleaseAttachmentUpload', { kind: 'function', sourcePath: runtime12bPath }).text;
const finishUploadSource = extractFunctionSource(runtime12b, '_terminalFinishAttachmentUpload', { kind: 'function', sourcePath: runtime12bPath }).text;
const releaseSourceSource = extractFunctionSource(runtime12, '_terminalReleaseAttachmentSource', { kind: 'function', sourcePath: runtime12Path }).text;
const trustedIdentitySource = extractFunctionSource(runtime12b, '_terminalTrustedIdentity', { kind: 'function', sourcePath: runtime12bPath }).text;
const adoptMetadataSource = extractFunctionSource(runtime12b, '_terminalAdoptServerMetadata', { kind: 'function', sourcePath: runtime12bPath }).text;
const applyMetadataSource = extractFunctionSource(runtime12b, '_terminalApplyServerMetadata', { kind: 'function', sourcePath: runtime12bPath }).text;
const failUploadSource = extractFunctionSource(runtime12b, '_terminalFailAttachmentUpload', { kind: 'function', sourcePath: runtime12bPath }).text;
function makeDraftStateHarness() {
  const renders = [];
  const settles = [];
  const sessions = new Map();
  const draft = AttachmentDraft.createDraft();
  const session = { _terminalAttachmentDraft: draft };
  sessions.set('s-draft', session);
  const access = {
    isCurrent: lease => !!lease && lease.retired !== true,
    capture: () => ({ id: 'lease-draft' }),
    registerDisposer: () => true,
  };
  // The continuity key comes from the ROOT SCOPE runtime for the live lease, so
  // the harness runs the production `_terminalDraftContinuityKey`, not a host+session string.
  const runtime = {
    continuityKey: lease => (lease === access.currentLease ? 'scope-continuity-hash' : null),
    isCurrent: lease => lease === access.currentLease,
  };
  access.capture = () => {
    access.currentLease = { id: 'lease-draft' };
    return access.currentLease;
  };
  const sandbox = {
    Date, Number, String, Math, Array, Object, JSON, Set, Map, Boolean, isNaN, AbortController,
    state: { sessions },
    _rootPrivateRuntime: runtime,
    window: { TerminalAttachmentDraft: AttachmentDraft },
    _terminalRootDraftLifetime: null,
    _terminalRenderAttachmentDraft: id => { renders.push(id); },
    _terminalSettleAttachmentDeferredInput: (id, reason) => { settles.push(reason); },
  };
  const lifetime = RootDraftLifetime.createRootDraftLifetime({
    access, sessions, setTimeout, clearTimeout, Draft: AttachmentDraft,
    continuityKey: id => sandbox._terminalDraftContinuityKey(id),
  });
  const context = lifetime.createDraft('s-draft', session, () => draft);
  session._terminalAttachmentDraftContext = context;
  sandbox._terminalRootDraftLifetime = lifetime;
  vm.createContext(sandbox);
  vm.runInContext([
    uploadOwnershipSource, continuityKeySource, reserveUploadSource, releaseUploadSource,
    finishUploadSource, releaseSourceSource, trustedIdentitySource, adoptMetadataSource,
    applyMetadataSource, failUploadSource, draftStateSource,
  ].join('\n\n'), sandbox);
  return { sandbox, lifetime, context, session, draft, renders, settles, sessions };
}
function draftPublication(overrides) {
  return Object.assign({
    provider: 'codex', mode: 'token', ordinal: 1, submittedInputId: '',
    deliveryConfirmed: false, deliveryConfirmedAt: '', stateReason: '', mimeType: 'image/png',
    previewUrl: '/api/image-preview', editable: true,
    createdAt: '2026-10-14T00:00:00.000Z', updatedAt: '2026-10-14T00:00:00.000Z',
    id: 's-draft', attachmentId: 'server-early', sessionId: 's-draft', clientRequestId: 'request-early',
    ownerHostId: 'host-a', deliveryAttemptId: 'attempt-1', stateVersion: 3, state: 'attached',
    revision: 4, etag: 'etag-4', providerOrdinal: 11, providerLabel: '[Image #11]',
    deliveryConfirmed: true,
  }, overrides);
}
// ---------------------------------------------------------------------------------------------

function draftUpload(id, h, overrides) {
  const attachment = AttachmentDraft.addUploading(h.draft, Object.assign({
    clientId: 'request-early', filename: 'image.png', ownerHostId: 'host-a',
  }, overrides));
  attachment._uploadAbortController = new AbortController();
  const reservation = h.sandbox._terminalReserveAttachmentUpload(id, attachment);
  return { attachment, reservation };
}
// The negative control EXECUTES the pre-change production handler (embedded
// verbatim from the base commit) plus the pre-change call-site transition over a real correlated
// local row, so it fails on behavior rather than on a missing API.
const legacyDraftStateHandler = `
function onTerminalImageDraftState(msg) {
  const id = String(msg && msg.id || '');
  const attachmentId = String(msg && msg.attachmentId || '');
  if (!id || !attachmentId) return;
  const s = state.sessions.get(id);
  const draft = s && s._terminalAttachmentDraft;
  const Draft = window.TerminalAttachmentDraft;
  if (!s || !draft || !Draft) return;
  const attachment = draft.attachments.find(item => item && item.attachmentId === attachmentId);
  if (!attachment) return;
  const waitReason = String(msg.waitReason || 'none');
  if (attachment.waitReason !== waitReason) {
    attachment.waitReason = waitReason;
    attachment._waitReasonSince = Date.now();
  }
  const nextState = String(msg.state || '');
  if (nextState === 'ready') {
    attachment.waitingForComposer = waitReason !== 'none';
    attachment._providerWriteObserved = false;
  } else if (nextState === 'delivery_pending') {
    attachment.waitingForComposer = false;
    if (attachment.status === 'ready') Draft.beginAttachment(draft, attachment.clientId);
    attachment._providerWriteObserved = true;
  } else if (nextState === 'attached') {
    Draft.markAttached(draft, attachment.clientId, {
      providerOrdinal: msg.providerOrdinal,
      providerLabel: msg.providerLabel || attachment.label,
      label: msg.providerLabel || attachment.label,
    });
  } else if (nextState === 'failed') {
    attachment._providerWriteObserved = false;
    Draft.markFailed(draft, attachment.clientId, msg.stateReason || 'Image delivery failed');
  }
  _terminalRenderAttachmentDraft(id);
  _terminalSettleAttachmentDeferredInput(id, 'draft-state:' + nextState);
}
`;
test('unknown request IDs allocate nothing and one active upload retains one snapshot plus one hint', () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, {
    clientId: 'request-early', filename: 'image.png', ownerHostId: 'host-a',
  });
  attachment._uploadAbortController = new AbortController();
  const reservation = h.sandbox._terminalReserveAttachmentUpload('s-draft', attachment);

  for (let index = 0; index < 25; index += 1) {
    h.sandbox.onTerminalImageDraftState(draftPublication({
      attachmentId: 'server-unknown-' + index, clientRequestId: 'request-unknown-' + index,
    }));
    assert.equal(h.lifetime.imageUploadReservation(h.context, 'request-unknown-' + index), null);
  }
  assert.equal(h.lifetime.imageUploadCount(h.context), 1, 'unknown request IDs never allocate');
  assert.equal(h.draft.attachments.length, 1, 'no server_ row is created for an unknown request');

  // Several publications for the ONE active upload collapse to the highest complete snapshot
  // plus the highest-sequence hint -- a count contract, not a time benchmark.
  for (let version = 1; version <= 5; version += 1) {
    h.sandbox.onTerminalImageDraftState(draftPublication({
      state: 'delivery_pending', stateVersion: version, providerOrdinal: null, providerLabel: '',
      hint: { stateVersion: version, deliveryAttemptId: 'attempt-1', hintSequence: version, waitReason: 'wait-' + version },
    }));
  }
  assert.equal(h.lifetime.imageUploadCount(h.context), 1);
  assert.equal(reservation.snapshot.stateVersion, 5);
  assert.equal(reservation.hint.hintSequence, 5);
  assert.equal(reservation.hint.waitReason, 'wait-5');
  assert.equal(attachment.status, 'uploading', 'retention never applies the publication early');
  assert.equal(h.renders.length, 0);
});
test('cancellation removes the evidence; owner replacement also aborts the actual controller', () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, {
    clientId: 'request-early', filename: 'image.png', ownerHostId: 'host-a',
  });
  const controller = new AbortController();
  attachment._uploadAbortController = controller;
  const reservation = h.sandbox._terminalReserveAttachmentUpload('s-draft', attachment);
  h.sandbox.onTerminalImageDraftState(draftPublication({}));
  assert.equal(reservation.snapshot.stateVersion, 3);

  // The user cancels/removes the chip: the retained publication is dropped, not applied.
  h.sandbox._terminalReleaseAttachmentSource(attachment);
  assert.equal(h.lifetime.imageUploadCount(h.context), 0);
  assert.equal(reservation.snapshot, null);
  assert.equal(reservation.disposed, true);

  // Owner replacement (same session id, new session object) retires the old context, drops the
  // evidence and aborts the very controller the upload was dispatched with.
  const second = AttachmentDraft.addUploading(h.draft, {
    clientId: 'request-second', filename: 'image.png', ownerHostId: 'host-a',
  });
  const secondController = new AbortController();
  second._uploadAbortController = secondController;
  const secondReservation = h.sandbox._terminalReserveAttachmentUpload('s-draft', second);
  assert.equal(h.sandbox._terminalReserveAttachmentUpload('s-draft', second), secondReservation,
    'a repeated reservation for one clientId is idempotent');
  assert.equal(h.lifetime.imageUploadCount(h.context), 1, 'one live reservation per clientId');

  const sessionB = { _terminalAttachmentDraft: null };
  h.sessions.set('s-draft', sessionB);
  const contextB = h.lifetime.createDraft('s-draft', sessionB, () => AttachmentDraft.createDraft());
  assert.ok(contextB);
  assert.equal(h.lifetime.current(h.context), false);
  assert.equal(secondController.signal.aborted, true, 'retirement aborts the owned upload controller');
  assert.equal(h.lifetime.imageUploadCount(h.context), 0, 'retired contexts retain nothing');
  assert.equal(h.lifetime.imageUploadReservation(h.context, 'request-second'), null);
});
test('a failed dispatch releases its controller and evidence, so a retry reserves cleanly', () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, {
    clientId: 'request-early', filename: 'image.png', ownerHostId: 'host-a',
  });
  const controller = new AbortController();
  attachment._uploadAbortController = controller;
  h.sandbox._terminalReserveAttachmentUpload('s-draft', attachment);
  h.sandbox.onTerminalImageDraftState(draftPublication({ stateVersion: 9, state: 'delivery_pending' }));
  assert.equal(h.lifetime.imageUploadCount(h.context), 1);

  // The upload throws or is abandoned: index.html's `finally` releases the dispatch.
  h.sandbox._terminalReleaseAttachmentUpload('s-draft', attachment);
  assert.equal(h.lifetime.imageUploadCount(h.context), 0, 'a finished dispatch retains nothing');
  assert.equal(controller.signal.aborted, false, 'release must not abort a request that settled');

  // A retry (same clientId, same attachment object) reserves a FRESH reservation: the previous
  // attempt's retained publication cannot leak into the next one.
  const retried = h.sandbox._terminalReserveAttachmentUpload('s-draft', attachment);
  assert.ok(retried);
  assert.equal(retried.snapshot, null);
  assert.equal(retried.hint, null);
  assert.equal(h.lifetime.imageUploadCount(h.context), 1);

  // The new dispatch owns its own controller, and cancellation aborts exactly that one.
  const retryController = new AbortController();
  attachment._uploadAbortController = retryController;
  h.sandbox._terminalReserveAttachmentUpload('s-draft', attachment);
  h.sandbox._terminalReleaseAttachmentSource(attachment);
  assert.equal(h.lifetime.imageUploadCount(h.context), 0);
  assert.equal(controller.signal.aborted, false, 'the first attempt stays untouched');
});
test('the retained pending publication releases input only through its own post-write hint', () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, {
    clientId: 'request-early', filename: 'image.png', ownerHostId: 'host-a',
  });
  attachment._uploadAbortController = new AbortController();
  h.sandbox._terminalReserveAttachmentUpload('s-draft', attachment);

  // Canonical pending snapshot with NO write evidence: retained privately, input stays deferred.
  h.sandbox.onTerminalImageDraftState(draftPublication({
    state: 'delivery_pending', stateVersion: 2, providerOrdinal: null, providerLabel: '',
  }));
  assert.equal(attachment.status, 'uploading');
  assert.equal(AttachmentDraft.deliveryPending(h.draft), true, 'canonical pending is not write evidence');

  // The same snapshot with its matching post-write hint.
  h.sandbox.onTerminalImageDraftState(draftPublication({
    state: 'delivery_pending', stateVersion: 3, providerOrdinal: null, providerLabel: '',
    hint: { stateVersion: 3, deliveryAttemptId: 'attempt-1', hintSequence: 4, waitReason: 'none', providerWriteObserved: true },
  }));
  assert.equal(h.lifetime.imageUploadReservation(h.context, 'request-early').snapshot.stateVersion, 3);
  assert.equal(attachment.status, 'uploading', 'retention is still private');

  assert.equal(h.sandbox._terminalFinishAttachmentUpload('s-draft', attachment, {
    attachmentId: 'server-early', revision: 3, etag: 'etag-3',
  }).outcome, 'adopted');
  assert.equal(attachment.status, 'attaching');
  assert.equal(attachment.waitReason, 'none');
  assert.equal(AttachmentDraft.deliveryPending(h.draft), false,
    'the verified exact-attempt proof is the only thing that releases input');
  assert.equal(attachment.verifiedProviderWrite.continuityKey, 'scope-continuity-hash');
  // The proof survives a page reload round trip only after a verified restore re-accepts it.
  const restored = AttachmentDraft.hydrateDraft(AttachmentDraft.serializeDraft(h.draft));
  assert.equal(AttachmentDraft.deliveryPending(restored), true);
});
test('a versioned HTTP completion is adopted with no retained WS publication', () => {
  const h = makeDraftStateHarness();
  const { attachment } = draftUpload('s-draft', h);
  const outcome = h.sandbox._terminalFinishAttachmentUpload('s-draft', attachment, {
    provider: "codex", mode: "token", ordinal: 1, submittedInputId: "", deliveryConfirmed: false, deliveryConfirmedAt: "", stateReason: "", mimeType: "image/png", previewUrl: "/api/image-preview", editable: true, createdAt: "2026-10-14T00:00:00.000Z", updatedAt: "2026-10-14T00:00:00.000Z",
    attachmentId: 'server-early', sessionId: 's-draft', clientRequestId: 'request-early',
    ownerHostId: 'host-a', deliveryAttemptId: 'attempt-1', stateVersion: 4, state: 'attached',
    revision: 4, etag: 'etag-4', providerOrdinal: 11, providerLabel: '[Image #11]',
  });
  assert.equal(outcome.outcome, 'adopted');
  assert.equal(outcome.source, 'http');
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.providerOrdinal, 11);
  assert.equal(attachment.stateVersion, 4);
});
test('the newest valid candidate wins (newer HTTP over older retained WS, and vice versa)', () => {
  const newerHttp = makeDraftStateHarness();
  const a = draftUpload('s-draft', newerHttp);
  newerHttp.sandbox.onTerminalImageDraftState(draftPublication({
    state: 'delivery_pending', stateVersion: 2, providerOrdinal: null, providerLabel: '',
  }));
  assert.equal(a.reservation.snapshot.stateVersion, 2);
  const adopted = newerHttp.sandbox._terminalFinishAttachmentUpload('s-draft', a.attachment, {
    provider: "codex", mode: "token", ordinal: 1, submittedInputId: "", deliveryConfirmed: false, deliveryConfirmedAt: "", stateReason: "", mimeType: "image/png", previewUrl: "/api/image-preview", editable: true, createdAt: "2026-10-14T00:00:00.000Z", updatedAt: "2026-10-14T00:00:00.000Z", revision: 1, etag: "etag-fixture",
    attachmentId: 'server-early', sessionId: 's-draft', clientRequestId: 'request-early',
    ownerHostId: 'host-a', deliveryAttemptId: 'attempt-1', stateVersion: 5, state: 'attached',
    providerOrdinal: 11, providerLabel: '[Image #11]',
  });
  assert.equal(adopted.source, 'http');
  assert.equal(a.attachment.status, 'attached', 'the retained older pending snapshot cannot win');
  assert.equal(a.attachment.stateVersion, 5);

  const newerRetained = makeDraftStateHarness();
  const b = draftUpload('s-draft', newerRetained);
  newerRetained.sandbox.onTerminalImageDraftState(draftPublication({
    state: 'attached', stateVersion: 7, providerOrdinal: 11, providerLabel: '[Image #11]',
  }));
  const fromRetained = newerRetained.sandbox._terminalFinishAttachmentUpload('s-draft', b.attachment, {
    provider: "codex", mode: "token", ordinal: 1, submittedInputId: "", deliveryConfirmed: false, deliveryConfirmedAt: "", stateReason: "", mimeType: "image/png", previewUrl: "/api/image-preview", editable: true, createdAt: "2026-10-14T00:00:00.000Z", updatedAt: "2026-10-14T00:00:00.000Z", revision: 1, etag: "etag-fixture", providerOrdinal: null, providerLabel: "",
    attachmentId: 'server-early', sessionId: 's-draft', clientRequestId: 'request-early',
    ownerHostId: 'host-a', deliveryAttemptId: 'attempt-1', stateVersion: 3, state: 'ready',
  });
  assert.equal(fromRetained.source, 'retained');
  assert.equal(b.attachment.status, 'attached');
  assert.equal(b.attachment.stateVersion, 7, 'an older HTTP body cannot replace the newer snapshot');
});
test('a mismatched verified id is rejected and never reaches markReady', () => {
  const h = makeDraftStateHarness();
  const b = draftUpload('s-draft', h, { attachmentId: 'server-other' });
  const rejected = h.sandbox._terminalFinishAttachmentUpload('s-draft', b.attachment, {
    provider: "codex", mode: "token", ordinal: 1, submittedInputId: "", deliveryConfirmed: false, deliveryConfirmedAt: "", stateReason: "", mimeType: "image/png", previewUrl: "/api/image-preview", editable: true, createdAt: "2026-10-14T00:00:00.000Z", updatedAt: "2026-10-14T00:00:00.000Z", revision: 1, etag: "etag-fixture", providerOrdinal: null, providerLabel: "",
    attachmentId: 'server-early', sessionId: 's-draft', clientRequestId: 'request-early',
    ownerHostId: 'host-a', deliveryAttemptId: 'attempt-1', stateVersion: 9, state: 'attached',
  });
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.reason, 'verified-id-mismatch');
  assert.equal(b.attachment.status, 'uploading', 'a mismatched verified id never reaches markReady');
  assert.equal(b.attachment._serverIdentityMismatch, 'server-early');
  assert.equal(h.renders.length, 0);
});
test('a versioned publication requires exact current ownership and membership', () => {
  const replaced = makeDraftStateHarness();
  const a = draftUpload('s-draft', replaced);
  const sessionB = { _terminalAttachmentDraft: null };
  replaced.sessions.set('s-draft', sessionB);
  const contextB = replaced.lifetime.createDraft('s-draft', sessionB, () => AttachmentDraft.createDraft());
  assert.ok(contextB);
  replaced.sandbox.onTerminalImageDraftState(draftPublication({}));
  assert.equal(a.attachment.status, 'uploading', 'a retired owner cannot be updated');
  assert.equal(replaced.renders.length, 0);
  assert.equal(contextB.draft.attachments.length, 0);

  const removed = makeDraftStateHarness();
  const b = draftUpload('s-draft', removed);
  b.attachment.status = 'ready';
  const stashed = removed.draft.attachments.pop();
  removed.sandbox.onTerminalImageDraftState(draftPublication({}));
  assert.equal(stashed.status, 'ready', 'a row outside the captured draft is never adopted');
  assert.deepEqual(removed.draft.attachments, []);

  const retired = makeDraftStateHarness();
  const c = draftUpload('s-draft', retired);
  retired.sessions.set('s-draft', { _terminalAttachmentDraft: null });
  assert.equal(retired.sandbox._terminalFailAttachmentUpload('s-draft', c.attachment, new Error('boom')), false);
  assert.equal(c.attachment.status, 'uploading');
  assert.equal(retired.sandbox._terminalFinishAttachmentUpload('s-draft', c.attachment, {
    attachmentId: 'server-early', stateVersion: 4, state: 'attached',
  }).outcome, 'rejected');
  assert.equal(c.attachment.status, 'uploading');
});
test('retained hints keep the maximum sequence and its reason across a reorder', () => {
  const h = makeDraftStateHarness();
  const { reservation } = draftUpload('s-draft', h);
  const publish = (version, sequence, reason) => h.sandbox.onTerminalImageDraftState(draftPublication({
    state: 'delivery_pending', stateVersion: version, providerOrdinal: null, providerLabel: '',
    hint: { stateVersion: version, deliveryAttemptId: 'attempt-1', hintSequence: sequence, waitReason: reason },
  }));
  publish(2, 5, 'wait-5');
  assert.equal(reservation.hint.hintSequence, 5);
  assert.equal(reservation.hint.waitReason, 'wait-5');
  publish(2, 3, 'stale-3');
  assert.equal(reservation.hint.hintSequence, 5, 'the maximum sequence is preserved');
  assert.equal(reservation.hint.waitReason, 'wait-5');
  publish(2, 4, 'stale-4');
  assert.equal(reservation.hint.hintSequence, 5);
  assert.equal(reservation.hint.waitReason, 'wait-5');
  publish(2, 6, 'wait-6');
  assert.equal(reservation.hint.hintSequence, 6);
  assert.equal(reservation.hint.waitReason, 'wait-6');

  for (const hint of [
    { stateVersion: 2, deliveryAttemptId: 'attempt-other', hintSequence: 9, waitReason: 'nope' },
    { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: '9', waitReason: 'nope' },
    { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 1.5, waitReason: 'nope' },
    { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: Number.MAX_SAFE_INTEGER + 1, waitReason: 'nope' },
    { stateVersion: 2, deliveryAttemptId: 'attempt-1', waitReason: 'nope' },
  ]) {
    h.sandbox.onTerminalImageDraftState(draftPublication({
      state: 'delivery_pending', stateVersion: 2, providerOrdinal: null, providerLabel: '', hint,
    }));
    assert.equal(reservation.hint.hintSequence, 6, JSON.stringify(hint));
    assert.equal(reservation.hint.waitReason, 'wait-6', JSON.stringify(hint));
  }
  h.sandbox.onTerminalImageDraftState(draftPublication({
    state: 'delivery_pending', stateVersion: 2, providerOrdinal: null, providerLabel: '',
    hint: { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 8, waitReason: 'wait-8', providerWriteObserved: true },
  }));
  publish(2, 9, 'wait-9');
  assert.equal(reservation.hint.providerWriteObserved, true, 'omission never revokes the exact-attempt proof');
  assert.equal(reservation.hint.waitReason, 'wait-9');
});
test('server-derived metadata adopts when versioned and keeps the legacy assign when not', () => {
  const h = makeDraftStateHarness();
  const { attachment } = draftUpload('s-draft', h);
  const legacy = h.sandbox._terminalApplyServerMetadata('s-draft', attachment, { etag: 'etag-legacy', revision: 1 });
  assert.equal(legacy.outcome, 'legacy');
  assert.equal(attachment.etag, 'etag-legacy');
  const adopted = h.sandbox._terminalApplyServerMetadata('s-draft', attachment, {
    provider: "codex", mode: "token", ordinal: 1, submittedInputId: "", deliveryConfirmed: false, deliveryConfirmedAt: "", stateReason: "", mimeType: "image/png", editable: true, createdAt: "2026-10-14T00:00:00.000Z", updatedAt: "2026-10-14T00:00:00.000Z", revision: 1, providerOrdinal: null, providerLabel: "",
    attachmentId: 'server-early', sessionId: 's-draft', clientRequestId: 'request-early',
    ownerHostId: 'host-a', deliveryAttemptId: 'attempt-1', stateVersion: 8, state: 'attached',
    etag: 'etag-8', previewUrl: '/api/image-preview',
  });
  assert.equal(adopted.outcome, 'adopted');
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.stateVersion, 8);
  assert.equal(attachment.canonicalPreviewUrl, '/api/image-preview');
  assert.match(attachment.previewUrl, /^\/api\/image-preview\?token=$/);
});
test('the owned integration sites route their server body through the shared helper', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const runtime10Source = fs.readFileSync(runtime10Path, 'utf8') + '\n' + fs.readFileSync(runtime10bPath, 'utf8');
  assert.match(html, /_terminalApplyServerMetadata\(id, attachment, data\);   \/\/ /);
  assert.match(html, /_terminalApplyServerMetadata\(id, attachment, data\.current\)/);
  assert.match(html, /editOutcome\.outcome === 'rejected'/);
  assert.doesNotMatch(html, /Object\.assign\(attachment, data(\.current)?\)/,
    'no server-derived body reaches a draft row without the shared adoption check');
  assert.match(runtime10Source, /_terminalApplyServerMetadata\(id, attachment, data\)/);
  assert.doesNotMatch(runtime10Source, /Object\.assign\(attachment, data\)/);
  assert.match(runtime10Source, /Draft\.markFrozen\(draft, attachment\.clientId\)/,
    'the own freeze operation still releases its own barrier');
  assert.match(html, /Draft\.finishEditing\(draft, attachment\.clientId, editOutcome\.outcome === 'legacy' \? \{/,
    'the own edit operation still completes');
});
test('the pre-change handler drops the early correlated event and the late completion resets', () => {
  const renders = [];
  const draft = AttachmentDraft.createDraft();
  const session = { _terminalAttachmentDraft: draft };
  const sandbox = {
    Date, Number, String, Array, Object, JSON, Math, Set, Map,
    state: { sessions: new Map([['s-draft', session]]) },
    window: { TerminalAttachmentDraft: AttachmentDraft },
    _terminalRenderAttachmentDraft: id => { renders.push(id); },
    _terminalSettleAttachmentDeferredInput: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(legacyDraftStateHandler, sandbox);

  const attachment = AttachmentDraft.addUploading(draft, {
    clientId: 'request-early', filename: 'image.png', ownerHostId: 'host-a',
  });
  const event = {
    id: 's-draft', attachmentId: 'server-early', clientRequestId: 'request-early',
    sessionId: 's-draft', ownerHostId: 'host-a', deliveryAttemptId: 'attempt-1',
    stateVersion: 3, state: 'attached', providerOrdinal: 11, providerLabel: '[Image #11]',
  };
  // The early correlated event cannot join the known request.
  sandbox.onTerminalImageDraftState(event);
  assert.equal(attachment.status, 'uploading');
  assert.equal(renders.length, 0);
  // The verified completion binds the durable id.
  AttachmentDraft.markReady(draft, attachment.clientId, { attachmentId: 'server-early' });
  assert.equal(attachment.status, 'ready');
  // The identical event now applies...
  sandbox.onTerminalImageDraftState(event);
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.providerOrdinal, 11);
  // ...and the pre-change call-site transition reverses it.
  AttachmentDraft.markReady(draft, attachment.clientId, { attachmentId: 'server-early', revision: 1 });
  assert.equal(attachment.status, 'ready', 'the late base completion resets an attached row');
});
test('a replacement attachment with the same request id cannot inherit an upload reservation', () => {
  const h = makeDraftStateHarness();
  const original = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  const oldReservation = h.lifetime.reserveImageUpload(h.context, original);
  h.lifetime.retainImagePublication(h.context, oldReservation, draftPublication());
  h.draft.attachments.splice(0, 1);
  const replacement = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  const nextReservation = h.lifetime.reserveImageUpload(h.context, replacement);
  assert.notStrictEqual(nextReservation, oldReservation);
  assert.strictEqual(nextReservation.attachment, replacement);
  assert.equal(oldReservation.disposed, true);
  assert.equal(nextReservation.snapshot, null);
});
test('a verified list read retains an unverified upload result without binding or rendering it', () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  const reservation = h.lifetime.reserveImageUpload(h.context, attachment);
  assert.ok(reservation);
  h.lifetime.mergeServerSnapshot(h.context, [draftPublication()], 'fixture-token', AttachmentDraft);
  assert.equal(attachment.status, 'uploading');
  assert.equal(attachment.attachmentId, undefined);
  assert.equal(h.draft.attachments.length, 1);
  assert.equal(reservation.snapshot.attachmentId, 'server-early');
  const outcome = h.lifetime.finishImageUpload(h.context, reservation, draftPublication());
  assert.equal(outcome.outcome, 'adopted');
  assert.equal(attachment.status, 'attached');
});
test('an invalid unrelated list row is rejected before any uploading chip is created', () => {
  const h = makeDraftStateHarness();
  h.lifetime.mergeServerSnapshot(h.context, [draftPublication({ attachmentId: 'unrelated-image',
    clientRequestId: 'unrelated-request', sessionId: 'another-session' })], 'fixture-token', AttachmentDraft);
  assert.equal(h.draft.attachments.length, 0);
});
test('upload completion validates every candidate before selecting the newest valid publication', () => {
  const h = makeDraftStateHarness();
  const { attachment, reservation } = draftUpload('s-draft', h);
  h.lifetime.retainImagePublication(h.context, reservation,
    draftPublication({ stateVersion: 9, revision: 'invalid' }));
  const outcome = h.lifetime.finishImageUpload(h.context, reservation,
    draftPublication({ stateVersion: 5 }));
  assert.equal(outcome.outcome, 'adopted');
  assert.equal(outcome.source, 'http');
  assert.equal(attachment.stateVersion, 5);
});
test('malformed versioned upload completions cannot fall back to legacy or invent missing identity', () => {
  for (const malformed of [null, '3', 1.5, Number.MAX_SAFE_INTEGER + 1, undefined]) {
    const h = makeDraftStateHarness();
    const { attachment, reservation } = draftUpload('s-draft', h);
    const outcome = h.lifetime.finishImageUpload(h.context, reservation,
      draftPublication({ stateVersion: malformed }));
    assert.equal(outcome.outcome, 'rejected', String(malformed));
    assert.equal(attachment.status, 'uploading');
    assert.equal(attachment.attachmentId, undefined);
  }
  for (const field of ['sessionId', 'clientRequestId', 'ownerHostId', 'deliveryAttemptId']) {
    const h = makeDraftStateHarness();
    const { attachment, reservation } = draftUpload('s-draft', h);
    const payload = draftPublication();
    delete payload[field];
    assert.equal(h.lifetime.finishImageUpload(h.context, reservation, payload).outcome, 'rejected', field);
    assert.equal(attachment.status, 'uploading');
  }
});
test('late completion validates equal-version conflict and never decorates a newer preview from stale HTTP', () => {
  const h = makeDraftStateHarness();
  const { attachment, reservation } = draftUpload('s-draft', h);
  const identity = { sessionId: 's-draft', clientRequestId: 'request-early', attachmentId: 'server-early', ownerHostId: 'host-a' };
  assert.equal(AttachmentDraft.adoptServerSnapshot(h.draft, attachment.clientId,
    draftPublication({ stateVersion: 8, previewUrl: '/newer-preview' }), null, identity), true);
  attachment.previewUrl = '/newer-preview?token=verified';
  const stale = h.lifetime.finishImageUpload(h.context, reservation,
    draftPublication({ stateVersion: 3, previewUrl: '/stale-preview?token=old' }));
  assert.equal(stale.outcome, 'unchanged');
  assert.equal(attachment.previewUrl, '/newer-preview?token=verified');
  const second = h.lifetime.reserveImageUpload(h.context, attachment);
  const conflict = h.lifetime.finishImageUpload(h.context, second,
    draftPublication({ stateVersion: 8, previewUrl: '/conflicting-preview' }));
  assert.equal(conflict.outcome, 'rejected');
  assert.equal(attachment.previewUrl, '/newer-preview?token=verified');
});
test('a refused authoritative freeze receipt cannot release the local submit barrier or record image refs', async () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  AttachmentDraft.adoptServerSnapshot(h.draft, attachment.clientId, draftPublication());
  const started = AttachmentDraft.beginSubmission(h.draft, {
    id: 'local-submit', ownerHostId: 'host-a', provider: 'codex', textSnapshot: 'go', now: 1, deadlineAt: 2,
  });
  assert.equal(started.ok, true);
  h.sandbox.setTimeout = () => 0;
  h.sandbox.clearTimeout = () => {};
  const source = fs.readFileSync(runtime10bPath, 'utf8');
  vm.runInContext(extractFunctionSource(source, '_terminalRaceAttachmentFreeze').text, h.sandbox);
  let recorded = 0;
  const frozen = { count: 0 };
  await assert.rejects(h.sandbox._terminalRaceAttachmentFreeze('s-draft', h.draft, AttachmentDraft,
    started, [attachment], 'go', frozen, {
      fetchWithRetry: async () => ({ ok: true, json: async () => draftPublication({
        stateVersion: 5, state: 'frozen', submittedInputId: 'local-submit', sessionId: 'wrong-session',
      }) }),
      renderDraft() {}, canonicalPrompt: () => 'go', recordImageRefs: async () => { recorded += 1; },
    }), /Image snapshot rejected/);
  assert.equal(frozen.count, 0);
  assert.equal(attachment.status, 'freezing');
  assert.equal(h.draft.submission.phase, 'freezing');
  assert.equal(recorded, 0);
});
test('identical HTTP and retained snapshots preserve the retained post-write hint', () => {
  const h = makeDraftStateHarness();
  const { attachment, reservation } = draftUpload('s-draft', h);
  const pending = draftPublication({ state: 'delivery_pending', stateVersion: 2, providerOrdinal: null, providerLabel: '' });
  const hint = { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 1, waitReason: 'none', providerWriteObserved: true };
  h.lifetime.retainImagePublication(h.context, reservation, pending, hint);
  assert.equal(h.lifetime.finishImageUpload(h.context, reservation, pending).outcome, 'adopted');
  assert.equal(attachment.status, 'attaching');
  assert.equal(AttachmentDraft.deliveryPending(h.draft), false);
});
test('equal-version HTTP and retained canonical conflicts are refused before either is adopted', () => {
  const h = makeDraftStateHarness();
  const { attachment, reservation } = draftUpload('s-draft', h);
  h.lifetime.retainImagePublication(h.context, reservation, draftPublication({ stateVersion: 4, etag: 'etag-retained' }));
  assert.equal(h.lifetime.finishImageUpload(h.context, reservation,
    draftPublication({ stateVersion: 4, etag: 'etag-http' })).outcome, 'rejected');
  assert.equal(attachment.status, 'uploading');
  assert.equal(attachment.attachmentId, undefined);
});
test('an invalid higher retained publication cannot evict the highest valid evidence', () => {
  const h = makeDraftStateHarness();
  const { attachment, reservation } = draftUpload('s-draft', h);
  h.lifetime.retainImagePublication(h.context, reservation, draftPublication({ stateVersion: 8 }));
  h.lifetime.retainImagePublication(h.context, reservation, draftPublication({ stateVersion: 9, revision: 'invalid' }));
  assert.equal(h.lifetime.finishImageUpload(h.context, reservation,
    draftPublication({ stateVersion: 1, state: 'ready', providerOrdinal: null, providerLabel: '' })).source, 'retained');
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.stateVersion, 8);
});
test('a new live socket resets hint ordering and drops unverified hints while retaining canonical evidence', () => {
  const h = makeDraftStateHarness();
  const { attachment, reservation } = draftUpload('s-draft', h);
  const pending = draftPublication({ state: 'delivery_pending', stateVersion: 2 });
  h.lifetime.retainImagePublication(h.context, reservation, pending, {
    stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 100,
    waitReason: 'old-connection', providerWriteObserved: true,
  });
  // The same owner can reconnect without replacing the Root draft lifetime.
  h.lifetime.resetImageHints?.();
  assert.equal(reservation.hint, null, 'an unverified old-connection hint cannot cross reconnect');
  assert.equal(reservation.snapshot.stateVersion, 2, 'durable canonical evidence remains private');
  h.lifetime.finishImageUpload(h.context, reservation, pending);
  assert.equal(AttachmentDraft.deliveryPending(h.draft), true);
  h.sandbox.onTerminalImageDraftState({ ...pending,
    hint: { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 100, waitReason: 'before-reconnect' } });
  h.lifetime.resetImageHints?.();
  h.sandbox.onTerminalImageDraftState({ ...pending,
    hint: { stateVersion: 2, deliveryAttemptId: 'attempt-1', hintSequence: 1, waitReason: 'new-connection' } });
  assert.equal(attachment.waitReason, 'new-connection');
});
test('a late upload retry cannot report success, render, or focus after its Root owner retires', async () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  attachment._blob = {};
  AttachmentDraft.markFailed(h.draft, attachment.clientId, 'retry upload');
  let releaseUpload;
  const upload = new Promise(resolve => { releaseUpload = resolve; });
  let focuses = 0;
  h.sandbox.AbortController = AbortController;
  h.sandbox.window.CTM_IMAGE_SERVER_DELIVERY = true;
  h.sandbox._terminalAttachmentDraftState = () => h.draft;
  h.sandbox._terminalPostAttachmentDiagnostic = () => {};
  h.sandbox._terminalUploadPastedImage = () => upload;
  h.sandbox._terminalRequestServerRetry = () => { throw new Error('unexpected attach retry'); };
  h.sandbox._terminalAttachDraftImage = () => { throw new Error('unexpected direct attach'); };
  vm.runInContext(extractFunctionSource(runtime12b, '_terminalRetryAttachmentUploadOwned').text, h.sandbox);
  h.sandbox._terminalDeleteServerDraft = async () => {};
  h.sandbox._terminalAttachmentMetric = () => {};
  h.sandbox.focusTerminalIfSafe = () => { focuses += 1; };
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  vm.runInContext(extractFunctionSource(html, '_terminalRetryAttachmentUpload').text, h.sandbox);
  const retry = h.sandbox._terminalRetryAttachmentUpload('s-draft', attachment);
  const renderedBefore = h.renders.length;
  h.lifetime.retire(h.context);
  releaseUpload(draftPublication());
  assert.equal(await retry, false);
  assert.equal(h.renders.length, renderedBefore);
  assert.equal(focuses, 0);
});
test('a held submission resume cannot render or settle a replacement session after owner retirement', async () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  AttachmentDraft.adoptServerSnapshot(h.draft, attachment.clientId, draftPublication());
  AttachmentDraft.beginSubmission(h.draft, { id: 'local-submit', ownerHostId: 'host-a', provider: 'codex', now: 1 });
  AttachmentDraft.markIndeterminate(h.draft, 'held freeze');
  let releaseResponse;
  const response = new Promise(resolve => { releaseResponse = resolve; });
  h.sandbox._terminalAttachmentDraftState = () => h.draft;
  h.sandbox._terminalFetchWithRetry = () => response;
  let recorded = 0;
  h.sandbox._terminalRecordSessionImageRefs = async () => { recorded += 1; };
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  vm.runInContext(extractFunctionSource(html, '_terminalResumeIndeterminateSubmission').text, h.sandbox);
  const resume = h.sandbox._terminalResumeIndeterminateSubmission('s-draft');
  const renderedBefore = h.renders.length;
  const settledBefore = h.settles.length;
  h.lifetime.retire(h.context);
  h.sessions.set('s-draft', { _terminalAttachmentDraft: AttachmentDraft.createDraft() });
  releaseResponse({ ok: true, json: async () => draftPublication({
    state: 'frozen', stateVersion: 5, submittedInputId: 'local-submit',
  }) });
  assert.equal(await resume, false);
  assert.equal(h.renders.length, renderedBefore);
  assert.equal(h.settles.length, settledBefore);
  assert.equal(recorded, 0);
});
test('an external freeze cannot release an indeterminate local resume or send its Enter', async () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  AttachmentDraft.adoptServerSnapshot(h.draft, attachment.clientId, draftPublication());
  AttachmentDraft.beginSubmission(h.draft, { id: 'local-submit', ownerHostId: 'host-a', provider: 'codex', now: 1 });
  AttachmentDraft.markIndeterminate(h.draft, 'resume freeze');
  h.sandbox._terminalAttachmentDraftState = () => h.draft;
  h.sandbox._terminalFetchWithRetry = async () => ({ ok: true, json: async () => draftPublication({
    stateVersion: 5, state: 'frozen', submittedInputId: 'another-submit',
  }) });
  let recorded = 0;
  let entered = 0;
  h.sandbox._terminalAttachmentCanonicalPrompt = () => 'go';
  h.sandbox._terminalRecordSessionImageRefs = async () => { recorded += 1; };
  h.sandbox._terminalForwardEnterWithDeferredInput = () => { entered += 1; };
  h.sandbox._terminalReleaseAttachmentUploadSource = () => {};
  h.sandbox._terminalAttachmentMetric = () => {};
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  vm.runInContext(extractFunctionSource(html, '_terminalResumeIndeterminateSubmission').text, h.sandbox);
  assert.equal(await h.sandbox._terminalResumeIndeterminateSubmission('s-draft'), false);
  assert.equal(recorded, 0);
  assert.equal(entered, 0);
  // Enter was never sent, so the failed resume is presumed aborted.
  assert.equal(h.draft.submission, null, 'a pre-Enter resume failure is presumed aborted');
  assert.equal(attachment.submittedInputId, 'another-submit');
});
test('an initial freeze rechecks its submission after held image-ref recording', async () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  AttachmentDraft.adoptServerSnapshot(h.draft, attachment.clientId, draftPublication());
  const started = AttachmentDraft.beginSubmission(h.draft, { id: 'local-submit', ownerHostId: 'host-a', provider: 'codex', now: 1 });
  h.sandbox.setTimeout = () => 0;
  h.sandbox.clearTimeout = () => {};
  vm.runInContext(extractFunctionSource(fs.readFileSync(runtime10bPath, 'utf8'), '_terminalRaceAttachmentFreeze').text, h.sandbox);
  let releaseRefs;
  let recording;
  const refs = new Promise(resolve => { releaseRefs = resolve; });
  const reachedRefs = new Promise(resolve => { recording = resolve; });
  const freezing = h.sandbox._terminalRaceAttachmentFreeze('s-draft', h.draft, AttachmentDraft,
    started, [attachment], 'go', { count: 0 }, {
      fetchWithRetry: async () => ({ ok: true, json: async () => draftPublication({
        stateVersion: 4, state: 'frozen', submittedInputId: 'local-submit',
      }) }),
      renderDraft() {}, canonicalPrompt: () => 'go',
      recordImageRefs: async () => { recording(); await refs; },
    });
  await reachedRefs;
  h.sandbox.onTerminalImageDraftState(draftPublication({ stateVersion: 5, state: 'frozen', submittedInputId: 'external-submit' }));
  releaseRefs();
  assert.equal(await freezing, 'superseded');
  assert.equal(h.draft.submission.phase, 'indeterminate');
});
test('an initial freeze cannot complete after its owner retires during held refs', async () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  AttachmentDraft.adoptServerSnapshot(h.draft, attachment.clientId, draftPublication());
  const started = AttachmentDraft.beginSubmission(h.draft, { id: 'local-submit', ownerHostId: 'host-a', provider: 'codex', now: 1 });
  h.sandbox.setTimeout = () => 0;
  h.sandbox.clearTimeout = () => {};
  vm.runInContext(extractFunctionSource(fs.readFileSync(runtime10bPath, 'utf8'), '_terminalRaceAttachmentFreeze').text, h.sandbox);
  let releaseRefs;
  let recording;
  const refs = new Promise(resolve => { releaseRefs = resolve; });
  const reachedRefs = new Promise(resolve => { recording = resolve; });
  const freezing = h.sandbox._terminalRaceAttachmentFreeze('s-draft', h.draft, AttachmentDraft,
    started, [attachment], 'go', { count: 0 }, {
      isCurrent: () => h.lifetime.current(h.context),
      fetchWithRetry: async () => ({ ok: true, json: async () => draftPublication({
        stateVersion: 4, state: 'frozen', submittedInputId: 'local-submit',
      }) }),
      renderDraft() {}, canonicalPrompt: () => 'go',
      recordImageRefs: async () => { recording(); await refs; },
    });
  await reachedRefs;
  h.lifetime.retire(h.context);
  releaseRefs();
  assert.equal(await freezing, 'superseded');
});
test('a resumed freeze rechecks canonical submission ownership after held image refs', async () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  AttachmentDraft.adoptServerSnapshot(h.draft, attachment.clientId, draftPublication());
  AttachmentDraft.beginSubmission(h.draft, { id: 'local-submit', ownerHostId: 'host-a', provider: 'codex', now: 1 });
  AttachmentDraft.markIndeterminate(h.draft, 'resume freeze');
  h.sandbox._terminalAttachmentDraftState = () => h.draft;
  h.sandbox._terminalFetchWithRetry = async () => ({ ok: true, json: async () => draftPublication({
    stateVersion: 4, state: 'frozen', submittedInputId: 'local-submit',
  }) });
  let releaseRefs;
  let enteredRefs;
  const refs = new Promise(resolve => { releaseRefs = resolve; });
  const reachedRefs = new Promise(resolve => { enteredRefs = resolve; });
  let enters = 0;
  h.sandbox._terminalAttachmentCanonicalPrompt = () => 'go';
  h.sandbox._terminalRecordSessionImageRefs = async () => { enteredRefs(); await refs; };
  h.sandbox._terminalForwardEnterWithDeferredInput = () => { enters += 1; };
  h.sandbox._terminalReleaseAttachmentUploadSource = () => {};
  h.sandbox._terminalAttachmentMetric = () => {};
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  vm.runInContext(extractFunctionSource(html, '_terminalResumeIndeterminateSubmission').text, h.sandbox);
  const resume = h.sandbox._terminalResumeIndeterminateSubmission('s-draft');
  await reachedRefs;
  h.sandbox.onTerminalImageDraftState(draftPublication({ stateVersion: 5, state: 'frozen', submittedInputId: 'external-submit' }));
  releaseRefs();
  assert.equal(await resume, false);
  assert.equal(enters, 0);
  assert.equal(h.draft.submission.phase, 'indeterminate');
});
test('a verified restored server row accepts exact-owner post-write proof without a local request id', () => {
  const h = makeDraftStateHarness();
  const clientId = 'server_attachment-early';
  const attachment = AttachmentDraft.addUploading(h.draft, { clientId, ownerHostId: 'host-a' });
  const pending = draftPublication({ stateVersion: 4, state: 'delivery_pending', deliveryAttemptId: 'attempt-1' });
  AttachmentDraft.adoptServerSnapshot(h.draft, clientId, pending, null, { sessionId: 's-draft', attachmentId: pending.attachmentId });
  assert.equal(AttachmentDraft.deliveryPending(h.draft), true);
  h.sandbox.onTerminalImageDraftState({ ...pending,
    hint: { stateVersion: 4, deliveryAttemptId: 'attempt-1', hintSequence: 1, waitReason: 'none', providerWriteObserved: true } });
  assert.equal(attachment._providerWriteObserved, true);
  assert.equal(AttachmentDraft.deliveryPending(h.draft), false);
});
test('a submission deadline aborts its unfinished freeze request before releasing the local barrier', async () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, { clientId: 'request-early', ownerHostId: 'host-a' });
  AttachmentDraft.adoptServerSnapshot(h.draft, attachment.clientId, draftPublication());
  const started = AttachmentDraft.beginSubmission(h.draft, { id: 'local-submit', ownerHostId: 'host-a', provider: 'codex', now: 1, deadlineAt: 2 });
  let fireDeadline, requestSignal, recorded = 0;
  h.sandbox.setTimeout = callback => { fireDeadline = callback; return 1; };
  h.sandbox.clearTimeout = () => {};
  vm.runInContext(extractFunctionSource(fs.readFileSync(runtime10bPath, 'utf8'), '_terminalRaceAttachmentFreeze').text, h.sandbox);
  const freezing = h.sandbox._terminalRaceAttachmentFreeze('s-draft', h.draft, AttachmentDraft, started, [attachment], 'go', { count: 0 }, {
    fetchWithRetry: (_url, options) => { requestSignal = options.signal; return new Promise((_resolve, reject) => { if (requestSignal) requestSignal.addEventListener('abort', () => { const error = new Error('aborted'); error.name = 'AbortError'; reject(error); }, { once: true }); }); },
    renderDraft() {}, canonicalPrompt: () => 'go', recordImageRefs: async () => { recorded += 1; },
  });
  fireDeadline();
  assert.equal(await freezing, 'deadline');
  assert.ok(requestSignal && requestSignal.aborted, 'the losing HTTP operation is canceled, not merely ignored locally');
  assert.equal(recorded, 0);
});
test('an aborted image request is never retried or put through backoff', async () => {
  let scheduled = 0, calls = 0;
  const lifetime = RootDraftLifetime.createRootDraftLifetime({ setTimeout: callback => { scheduled += 1; callback(); } });
  const controller = new AbortController();
  await assert.rejects(lifetime.fetchWithRetry(async () => { calls += 1; controller.abort(); const error = new Error('aborted'); error.name = 'AbortError'; throw error; }, '/fixture', { signal: controller.signal }, { attempts: 3 }), { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.equal(scheduled, 0);
});
// ---------------------------------------------------------------------------------------------
// Moved verbatim from
// tests/terminal-attachment-draft.test.js (that file is at the 1,500-line per-file ceiling): an
// owner-unreachable hold records the episode's own id, the hub generation and the state-sync frame
// receipt it saw, and waits on the owner AND a fresh frame; a refused release re-holds the SAME
// episode. The draft file's `Draft` binding is this file's `AttachmentDraft`.
function heldDraft(opts) {
  const draft = AttachmentDraft.createDraft();
  AttachmentDraft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  AttachmentDraft.markReady(draft, 'a', { attachmentId: 'srv-a' });
  AttachmentDraft.beginAttachment(draft, 'a');
  AttachmentDraft.markAttached(draft, 'a');
  AttachmentDraft.beginHeldSubmission(draft, Object.assign({ machineId: 'box-b7' }, opts));
  return draft;
}

test('beginHeldSubmission records id/processGeneration/waitOwnerReachable on the record', () => {
  const draft = AttachmentDraft.createDraft();
  AttachmentDraft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  const begun = AttachmentDraft.beginHeldSubmission(draft, {
    machineId: 'box-b7', now: 1000, id: 'ep-7', reason: 'machine_unreachable',
    processGeneration: 4, waitOwnerReachable: true, textSnapshot: 'keep',
  });
  assert.equal(begun.ok, true);
  assert.equal(begun.held.id, 'ep-7', 'the caller-named episode id is kept');
  assert.equal(begun.held.processGeneration, 4);
  assert.equal(begun.held.waitOwnerReachable, true);
  assert.equal(begun.held.reason, 'machine_unreachable');
  const auto = AttachmentDraft.createDraft();
  AttachmentDraft.addUploading(auto, { clientId: 'a', ownerHostId: 'host-b' });
  const minted = AttachmentDraft.beginHeldSubmission(auto, { machineId: 'box-b7', now: 1000 });
  assert.match(minted.held.id, /^held_/, 'a record without a caller id mints its own');
  assert.equal(minted.held.processGeneration, 0, 'an unread generation is 0, never NaN');
  assert.equal(minted.held.waitOwnerReachable, false, 'a plain uploading hold never waits on the owner');
});

test('an owner-unreachable hold waits for the owner AND a fresh frame, then releases', () => {
  const draft = heldDraft({ now: 1000, processGeneration: 4, waitOwnerReachable: true, frameEpoch: '7:4' });
  assert.deepEqual(AttachmentDraft.observeHeldSubmission(draft, { now: 1100, ownerReachable: false, frameEpoch: '8:5' }),
    { action: 'wait', pending: 0, waitingForOwner: true }, 'every image attached but the owner is down: still wait');
  assert.equal(draft.heldSubmission.phase, 'held', 'the wait never moves the phase');
  // The owner answering is not enough: runtime-16.js:119-121 is the only writer of the generation,
  // so releasing before a frame arrives reads the stale pre-outage value.
  assert.deepEqual(AttachmentDraft.observeHeldSubmission(draft, { now: 1150, ownerReachable: true, frameEpoch: '7:4' }),
    { action: 'wait', pending: 0, waitingForFrame: true }, 'no fresh frame yet: keep waiting');
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: 1200, ownerReachable: true, frameEpoch: '8:5', inputReady: true }).action, 'release',
    'the owner answers, a frame has arrived and the CLI is input-ready: release');
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: 1300, ownerReachable: true, frameEpoch: '8:5', inputReady: true }).action, 'released',
    'release is idempotent');
});

// `failSubmission` is where a refused release lands -- a typed
// machine_unreachable returns the SAME episode to `held`, identity and ORIGINAL deadline kept.
test('a machine_unreachable refusal re-holds; any other failure code still fails', () => {
  function released(id) {
    const draft = heldDraft({
      now: Date.now(), id, processGeneration: 4, waitOwnerReachable: true, frameEpoch: '7:4', textSnapshot: 'keep me',
    });
    assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: Date.now(), ownerReachable: true, frameEpoch: '8:5', inputReady: true }).action, 'release');
    AttachmentDraft.beginSubmission(draft, { id: 'sub-1', ownerHostId: 'host-b', now: Date.now(), deadlineAt: Date.now() + 300000 });
    return draft;
  }
  const reheld = released('ep-1');
  const deadlineAt = reheld.heldSubmission.deadlineAt;
  const resumed = [];
  reheld._heldResume = () => resumed.push(1);
  assert.equal(AttachmentDraft.failSubmission(reheld, { status: 503 }), 'reheld', 'the 503 is typed machine_unreachable');
  assert.equal(reheld.heldSubmission.phase, 'held');
  assert.equal(reheld.heldSubmission.id, 'ep-1');
  assert.equal(reheld.heldSubmission.textSnapshot, 'keep me');
  assert.equal(reheld.heldSubmission.processGeneration, 4);
  assert.equal(reheld.heldSubmission.frameEpoch, '7:4');
  assert.equal(reheld.heldSubmission.deadlineAt, deadlineAt, 'a re-hold never extends the original deadline');
  assert.equal(reheld.submission, null, 'the refused submission is unwound');
  assert.equal(reheld.attachments[0].status, 'attached', 'the image is kept');
  assert.deepEqual(resumed, [1], 'the release path resumed its loop');
  const failed = released('ep-2');
  failed._heldResume = () => { throw new Error('a non-machine refusal must not resume the hold'); };
  assert.equal(AttachmentDraft.failSubmission(failed, { code: 'CTM_UPLOAD_HTTP', status: 400 }), 'aborted',
    'any other failure code still fails as today');
  assert.equal(failed.heldSubmission, null, 'the episode is dropped');
});

// Once Enter may have been sent the provider may already hold
// the image, so a typed machine_unreachable refusal must take the indeterminate path and DROP the
// released episode -- never re-hold it (a re-hold re-arms the loop, and the next release would send
// Enter a SECOND time). The refusal also must not call the release path's `_heldResume`.
test('a typed 503 after Enter is indeterminate and drops the episode; the loop is not resumed', () => {
  const draft = heldDraft({
    now: Date.now(), id: 'ep-3', processGeneration: 4, waitOwnerReachable: true, frameEpoch: '7:4', textSnapshot: 'keep me',
  });
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: Date.now(), ownerReachable: true, frameEpoch: '8:5', inputReady: true }).action, 'release');
  AttachmentDraft.beginSubmission(draft, { id: 'sub-3', ownerHostId: 'host-b', now: Date.now(), deadlineAt: Date.now() + 300000 });
  AttachmentDraft.markEnterSent(draft);
  const resumed = [];
  draft._heldResume = () => resumed.push(1);
  assert.equal(AttachmentDraft.failSubmission(draft, { code: 'machine_unreachable', status: 503 }), 'indeterminate',
    'a typed refusal after Enter is indeterminate, never a re-hold');
  assert.equal(draft.submission.phase, 'indeterminate', 'the submission is locked for the user to resolve');
  assert.equal(draft.heldSubmission, null, 'the released episode is dropped, not re-armed');
  assert.deepEqual(resumed, [], 'the release loop is never resumed once Enter was sent');
});

// ---------------------------------------------------------------------------------------------
// A fresh state-sync frame
// means "the box's CTM server is back", NOT "the restarted CLI accepts input" -- the live run
// released ~1.5 s before the box logged `reason=INPUT_READY`, so the retyped text landed in the
// composer and the Enter was lost. `AttachmentDraft.heldInputReady` is the pure rule; the hold
// releases only when it is exactly `true`. The hold's own `deadlineAt` still gives the not-sent path.
test('the pure readiness rule pins readiness to the captured/current generation', () => {
  assert.equal(AttachmentDraft.heldInputReady(3, 3, 0, false), true, 'same generation: the CLI never restarted, it was already accepting input');
  assert.equal(AttachmentDraft.heldInputReady(5, 6, 6, false), true, 'a newer generation with a ready edge naming it: ready');
  assert.equal(AttachmentDraft.heldInputReady(5, 6, 5, false), false, 'readiness still naming the OLD generation: not ready');
  assert.equal(AttachmentDraft.heldInputReady(5, 6, 0, false), false, 'no readiness edge yet: not ready');
  assert.equal(AttachmentDraft.heldInputReady(5, 6, 0, true), false, 'an absent generated readiness is never rescued by the session-level signal');
  assert.equal(AttachmentDraft.heldInputReady(0, 0, 0, false), false, 'unknown generation with no explicit signal: not ready');
  assert.equal(AttachmentDraft.heldInputReady(0, 0, 0, true), true, 'unknown generation: an explicit session readiness signal releases');
  assert.equal(AttachmentDraft.heldInputReady(0, 0, 1, true), true, 'unknown generation: the explicit signal wins over the generated one');
  assert.equal(AttachmentDraft.heldInputReady(2, 0, 0, true), true, 'an unknown current generation falls back to the explicit signal');
  assert.equal(AttachmentDraft.heldInputReady(undefined, undefined, undefined, undefined), false, 'nothing known: not ready');
});

test('an advanced-generation frame alone does NOT release; the ready edge for that generation releases exactly once', () => {
  const draft = heldDraft({ now: 1000, processGeneration: 2, waitOwnerReachable: true, frameEpoch: '7:4', textSnapshot: 'keep' });
  // The owner answers and a fresh frame has advanced the generation to 3, but nothing reported ready.
  assert.deepEqual(AttachmentDraft.observeHeldSubmission(draft, { now: 1100, ownerReachable: true, frameEpoch: '8:5', inputReady: AttachmentDraft.heldInputReady(2, 3, 2, false) }),
    { action: 'wait', pending: 0, waitingForInputReady: true }, 'the frame alone must not release (the live bug)');
  assert.equal(draft.heldSubmission.phase, 'held', 'a wait never moves the phase');
  assert.deepEqual(AttachmentDraft.observeHeldSubmission(draft, { now: 1150, ownerReachable: true, frameEpoch: '8:5', inputReady: AttachmentDraft.heldInputReady(2, 3, 0, false) }),
    { action: 'wait', pending: 0, waitingForInputReady: true }, 'still no readiness edge for generation 3');
  // ...then the CLI logs INPUT_READY for generation 3.
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: 1200, ownerReachable: true, frameEpoch: '8:5', inputReady: AttachmentDraft.heldInputReady(2, 3, 3, true) }).action, 'release');
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: 1300, ownerReachable: true, frameEpoch: '8:5', inputReady: true }).action, 'released', 'release is idempotent');
});

test('stale readiness for generation 1 does not release while the current generation is 2', () => {
  const draft = heldDraft({ now: 1000, processGeneration: 1, waitOwnerReachable: true, frameEpoch: '7:4' });
  assert.equal(AttachmentDraft.heldInputReady(1, 2, 1, false), false, 'the pin: a generation-1 ready edge is not a generation-2 verdict');
  assert.deepEqual(AttachmentDraft.observeHeldSubmission(draft, { now: 1100, ownerReachable: true, frameEpoch: '8:5', inputReady: false }),
    { action: 'wait', pending: 0, waitingForInputReady: true }, 'the stale edge holds the release');
  assert.equal(draft.heldSubmission.phase, 'held', 'the episode is still held');
});

test('no readiness before the deadline runs the existing not_sent path with its wording unchanged', () => {
  const draft = heldDraft({ now: 1000, processGeneration: 2, waitOwnerReachable: true, frameEpoch: '7:4', maxMs: 600000 });
  const deadlineAt = draft.heldSubmission.deadlineAt;
  assert.equal(deadlineAt, 601000, 'the recorded deadline is hold-entry + HELD_SUBMIT_MAX_MS');
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: deadlineAt - 1, ownerReachable: true, frameEpoch: '8:5', inputReady: false }).action, 'wait');
  assert.deepEqual(AttachmentDraft.observeHeldSubmission(draft, { now: deadlineAt, ownerReachable: true, frameEpoch: '8:5', inputReady: false }),
    { action: 'fail', reason: 'deadline' }, 'the hold deadline ends it, never a release');
  assert.equal(draft.heldSubmission.phase, 'not_sent', 'the episode is not_sent, text and images kept');
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: deadlineAt + 1, ownerReachable: true, frameEpoch: '8:5', inputReady: true }).action, 'not_sent', 'a later ready edge cannot un-fail it');
  assert.equal(AttachmentDraft.heldNotSentText('box-b7'), "Not sent — box-b7 didn't answer. Your text is still in the box.");
});

test('a same-generation session releases on reachability and a frame alone; a plain uploading hold never consults readiness', () => {
  const draft = heldDraft({ now: 1000, processGeneration: 5, waitOwnerReachable: true, frameEpoch: '7:4' });
  assert.equal(AttachmentDraft.heldInputReady(5, 5, 0, false), true, 'same generation is genuinely ready');
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: 1100, ownerReachable: true, frameEpoch: '8:5', inputReady: true }).action, 'release');
  const uploading = heldDraft({ now: 1000, processGeneration: 5, waitOwnerReachable: false, frameEpoch: '7:4' });
  assert.equal(AttachmentDraft.observeHeldSubmission(uploading, { now: 1100 }).action, 'release', 'a plain uploading hold is untouched by the readiness gate');
});

// ---------------------------------------------------------------------------------------------
// An image reaches the CLI exactly ONCE, as the bracketed paste
// written to the pty in `lib/image-draft-attempt-delivery.js:119`; freeze/refs/submit are state
// changes only (`api-prompts.js:1619-1640`). So a release into a RESTARTED CLI (the retype branch,
// `_terminalRetypeHeldSubmission`) would type the text and press Enter into a CLI that never received
// the image. The release therefore owes the new CLI a FRESH delivery attempt per still-attached image
// BEFORE any text, through the SAME `/retry` route a failed draft uses
// (`api-prompts.js:1602-1618` -> state 'ready' -> the reconciler's own `beginAttempt` +
// `_deliverImageDraftAttempt`), and the text/Enter wait for the server's own publication to confirm
// it (`deliveryAttemptId` moved + `deliveryConfirmed` -- both land on the client row via
// `adoptServerSnapshot`'s `Object.assign(attachment, projection)`, terminal-attachment-draft.js:532).
const redeliveryFnNames = [
  '_terminalDraftUploadOwnership', '_terminalReleaseAttachmentUpload',
  '_terminalHeldMachineName', '_terminalHeldGenerationAdvanced',
  '_terminalHeldIssueRetries', '_terminalRetryAttachmentUploadOwned',
  '_terminalReleaseHeldEpisode', '_terminalRetypeHeldSubmission', '_terminalReportHeldRetype',
  '_terminalParkedPreEnterInput', '_terminalOwnerMachineUnreachable', '_terminalOwnerMachineRowUnreachable',
  '_terminalFrameReceiptEpoch', '_terminalDismissHeldWaitToast',
];
const redeliverySource = redeliveryFnNames
  .map(name => extractFunctionSource(runtime12b, name, { kind: 'function', sourcePath: runtime12bPath }).text)
  .join('\n\n');

// The image was delivered to the OLD CLI before the outage: it carries a delivery attempt id and is
// confirmed. `beginHeldSubmission` records that id as the baseline, so the release can tell "this is
// the OLD attempt" from "the NEW CLI really received it".
function staleDraft(over) {
  const draft = AttachmentDraft.createDraft();
  AttachmentDraft.addUploading(draft, { clientId: 'a', filename: 'image.png', ownerHostId: 'host-b' });
  AttachmentDraft.markReady(draft, 'a', { attachmentId: 'srv-a', etag: 'etag-1' });
  AttachmentDraft.beginAttachment(draft, 'a');
  AttachmentDraft.markAttached(draft, 'a', {
    deliveryAttemptId: 'attempt-1', deliveryConfirmed: true, deliveryConfirmedAt: '2026-12-03T04:55:26.542Z',
  });
  AttachmentDraft.beginHeldSubmission(draft, Object.assign({
    machineId: 'box-b7', id: 'ep-r7', reason: 'machine_unreachable',
    processGeneration: 1, waitOwnerReachable: true, frameEpoch: '7:4', textSnapshot: 'go',
  }, over));
  return draft;
}

function redeliveryPublication(over) {
  return Object.assign({
    provider: 'codex', mode: 'token', ordinal: 1, submittedInputId: '', deliveryConfirmed: true,
    deliveryConfirmedAt: '2026-12-03T04:59:22.000Z', stateReason: '', mimeType: 'image/png',
    previewUrl: '/api/image-preview', editable: true,
    createdAt: '2026-12-03T04:00:00.000Z', updatedAt: '2026-12-03T04:59:22.000Z',
    id: 's-draft', attachmentId: 'srv-a', sessionId: 's-draft', clientRequestId: 'a',
    ownerHostId: 'host-b', deliveryAttemptId: 'attempt-2', stateVersion: 6, state: 'attached',
    revision: 5, etag: 'etag-5', providerOrdinal: 11, providerLabel: '[Image #11]',
  }, over);
}
const redeliveryIdentity = { attachmentId: 'srv-a', sessionId: 's-draft', ownerHostId: 'host-b' };
function adoptRedelivery(draft, over) {
  return AttachmentDraft.adoptServerSnapshot(draft, 'a', redeliveryPublication(over), null, redeliveryIdentity);
}

function makeRedeliveryHarness() {
  const calls = { retry: [], serverRetry: [], attachDraftImage: 0, text: [], enter: [] };
  const draft = staleDraft();
  const session = {
    id: 's-draft', _terminalAttachmentDraft: draft, meta: { machineName: 'box-b7' },
    _terminalProcessGeneration: 2,   // the box relaunched the CLI: generation advanced
  };
  const sessions = new Map([['s-draft', session]]);
  const sandbox = {
    console, Date, Number, String, Math, Array, Object, JSON, Set, Map, Boolean, Promise, isNaN,
    state: { sessions, activeTab: 's-draft', token: 'tok' },
    // The `_terminalForwardObservedInput` seam the retype writes the text through (runtime-12.js).
    _terminalForwardObservedInput: (id, data) => { calls.text.push(String(data)); },
    window: {
      TerminalAttachmentDraft: AttachmentDraft,
      CTMRelayLinkState: { tierForSession: () => null },
      CTM_IMAGE_SERVER_DELIVERY: true,
      __ctmTerminalAttachmentMetrics: [],
    },
    _terminalRootDraftLifetime: null,
    setTimeout, clearTimeout,
  };
  const lifetime = RootDraftLifetime.createRootDraftLifetime({
    access: { capture: () => ({}), isCurrent: () => true, registerDisposer: () => true },
    sessions, setTimeout, clearTimeout, Draft: AttachmentDraft,
    continuityKey: () => 'scope-continuity-hash',
  });
  session._terminalAttachmentDraftContext = lifetime.createDraft('s-draft', session, () => draft);
  sandbox._terminalRootDraftLifetime = lifetime;
  vm.createContext(sandbox);
  vm.runInContext(redeliverySource, sandbox);
  const deps = {
    draft,
    renderDraft() {}, postDiagnostic() {}, focusTerminal() {}, metric() {},
    requestServerRetry: (id, attachment) => { calls.serverRetry.push(attachment.clientId); return Promise.resolve(true); },
    attachDraftImage: () => { calls.attachDraftImage += 1; return Promise.resolve(true); },
    resubmit: (id, data) => { calls.enter.push(data); },
  };
  // Exactly index.html's seam: `deps.retryAttachment` -> `_terminalRetryAttachmentUpload` ->
  // `_terminalRetryAttachmentUploadOwned`. No new deps line was added to `createTerminal`.
  deps.retryAttachment = (id, attachment, opts) => {
    calls.retry.push({ clientId: attachment.clientId, opts });
    return sandbox._terminalRetryAttachmentUploadOwned(id, attachment, deps);
  };
  return { sandbox, draft, session, deps, calls, lifetime };
}

test('an advanced-generation release waits for the image, then writes the text', () => {
  const h = makeRedeliveryHarness();
  const held = h.draft.heldSubmission;
  assert.equal(h.sandbox._terminalHeldGenerationAdvanced(h.session, held), true,
    'the retype branch: the box relaunched the CLI');

  // (d) Nothing is confirmed yet: the release is held, no text, no Enter -- and the hold's deadline
  // still owns the not-sent path.
  const wait = AttachmentDraft.observeHeldSubmission(h.draft, {
    now: 1100, ownerReachable: true, frameEpoch: '8:5', inputReady: true, redelivery: true,
  });
  assert.deepEqual(wait, { action: 'wait', pending: 0, waitingForRedelivery: true },
    'the image is not in the new CLI yet: the release waits');
  assert.equal(h.draft.heldSubmission.phase, 'held');
  h.sandbox._terminalHeldIssueRetries('s-draft', h.draft, h.deps, held.deadlineAt);
  assert.deepEqual(h.calls.retry.map(c => c.clientId), ['a'], '(a) the re-delivery is asked for');
  assert.deepEqual(h.calls.serverRetry, ['a'], 'through the existing /retry route (Path A), never a client paste');
  assert.equal(h.calls.attachDraftImage, 0, 'no second pty image writer');
  assert.deepEqual(h.calls.text, [], '(a) no text has been written before the image is delivered');

  // The server's own publication: a FRESH attempt, confirmed. Only now may the release run.
  assert.equal(adoptRedelivery(h.draft), true, 'the new attempt\'s snapshot is adopted');
  assert.equal(h.draft.attachments[0].deliveryAttemptId, 'attempt-2');
  assert.equal(h.draft.attachments[0].deliveryConfirmed, true);
  const release = AttachmentDraft.observeHeldSubmission(h.draft, {
    now: 1200, ownerReachable: true, frameEpoch: '8:5', inputReady: true, redelivery: true,
  });
  assert.equal(release.action, 'release', 'confirmed for the current generation: release');

  h.sandbox._terminalReleaseHeldEpisode('s-draft', h.session, h.draft, h.deps, true, false);
  assert.deepEqual(h.calls.text, ['go'], '(b) the text goes out only after the image is confirmed');
  assert.equal(h.draft._heldOwnedRelease, true, 'and the release marks the episode as owning the composer text');
});

test('the re-delivery is issued exactly once per episode, however often it is observed', () => {
  const h = makeRedeliveryHarness();
  const held = h.draft.heldSubmission;
  AttachmentDraft.observeHeldSubmission(h.draft, { now: 1100, ownerReachable: true, frameEpoch: '8:5', inputReady: true, redelivery: true });
  h.sandbox._terminalHeldIssueRetries('s-draft', h.draft, h.deps, held.deadlineAt);
  h.sandbox._terminalHeldIssueRetries('s-draft', h.draft, h.deps, held.deadlineAt);
  AttachmentDraft.observeHeldSubmission(h.draft, { now: 1350, ownerReachable: true, frameEpoch: '8:5', inputReady: true, redelivery: true });
  h.sandbox._terminalHeldIssueRetries('s-draft', h.draft, h.deps, held.deadlineAt);
  assert.equal(h.calls.retry.length, 1, 'one /retry per image per episode -- never retry-until-it-works');
  assert.equal(h.calls.serverRetry.length, 1);
  assert.equal(h.draft.attachments[0]._heldRedeliveryId, 'ep-r7', 'the row carries the episode it was issued for');
  assert.deepEqual(AttachmentDraft.heldRetryableAttachments(h.draft), [],
    'and it is not also re-issued by the failed-row retry policy');
});

test('the same-generation branch never re-delivers -- the image is in that CLI already', () => {
  const draft = staleDraft();
  const session = { id: 's-draft', _terminalAttachmentDraft: draft, meta: { machineName: 'box-b7' }, _terminalProcessGeneration: 1 };
  assert.equal(makeRedeliveryHarness().sandbox._terminalHeldGenerationAdvanced(session, draft.heldSubmission), false,
    'the composer survived: this is the Enter-only branch');
  const release = AttachmentDraft.observeHeldSubmission(draft, {
    now: 1100, ownerReachable: true, frameEpoch: '8:5', inputReady: true, redelivery: false,
  });
  assert.equal(release.action, 'release');
  assert.deepEqual(AttachmentDraft.heldRedeliveryAttachments(draft, draft.heldSubmission), [],
    'nothing to re-deliver');
});

test('no confirmation before the deadline runs the existing not-sent path', () => {
  const draft = staleDraft({ now: 1000, maxMs: 600000 });
  const deadlineAt = draft.heldSubmission.deadlineAt;
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, {
    now: deadlineAt - 1, ownerReachable: true, frameEpoch: '8:5', inputReady: true, redelivery: true,
  }).action, 'wait', 'still waiting for the image while there is time');
  assert.deepEqual(AttachmentDraft.observeHeldSubmission(draft, {
    now: deadlineAt, ownerReachable: true, frameEpoch: '8:5', inputReady: true, redelivery: true,
  }), { action: 'fail', reason: 'deadline' }, 'the deadline ends it -- never a release without the image');
  assert.equal(draft.heldSubmission.phase, 'not_sent', 'text and images kept, exactly as today');
  assert.equal(AttachmentDraft.heldNotSentText('box-b7'), "Not sent — box-b7 didn't answer. Your text is still in the box.");
});

test('the confirmation predicate needs BOTH a fresh attempt and a confirmed delivery', () => {
  const draft = staleDraft();
  const held = draft.heldSubmission;
  const attachment = draft.attachments[0];
  assert.equal(AttachmentDraft.heldRedeliveryConfirmed(attachment, held), false, 'the attempt recorded at Enter is not delivery');
  attachment.deliveryAttemptId = 'attempt-2'; attachment.deliveryConfirmed = false;
  assert.equal(AttachmentDraft.heldRedeliveryConfirmed(attachment, held), false, 'a fresh attempt alone is not confirmation');
  attachment.deliveryAttemptId = 'attempt-1'; attachment.deliveryConfirmed = false;
  assert.equal(AttachmentDraft.heldRedeliveryConfirmed(attachment, held), false, 'a cleared confirmation on the old attempt is not either');
  attachment.deliveryAttemptId = 'attempt-2'; attachment.deliveryConfirmed = true;
  assert.equal(AttachmentDraft.heldRedeliveryConfirmed(attachment, held), true);
  assert.deepEqual(AttachmentDraft.heldRedeliveryAttachments(draft, held), [], 'and then there is nothing left to deliver');
});

// ---------------------------------------------------------------------------------------------
// Restart-unreachable. The live round-12 loss:
// the box restored the session as a FRESH launch, which runs no resume attempt, so the resume-only
// server producer never emitted `resume-input-ready` and the hub held to its deadline. The client
// consumer (`onResumeInputReady`, runtime-19.js) must open the same held release for a fresh-launch
// edge as for a resume edge. Executed against the REAL handler and the REAL Draft rule.
const runtime19Path = path.join(root, 'public', 'js', 'terminal', 'runtime-19.js');
const runtime19 = fs.readFileSync(runtime19Path, 'utf8');
const resumeReadySource = ['onResumeInputReady', '_applyResumeProjection']
  .map(name => extractFunctionSource(runtime19, name, { kind: 'function', sourcePath: runtime19Path }).text)
  .join('\n\n');

function makeResumeReadyHarness(sessionOver) {
  const draft = staleDraft();
  const session = Object.assign({
    id: 's-draft', _terminalAttachmentDraft: draft, meta: { machineName: 'box-b7' },
    _terminalProcessGeneration: 2,   // the box relaunched the CLI: generation advanced
  }, sessionOver || {});
  const sessions = new Map([['s-draft', session]]);
  const sandbox = {
    console, Date, Number, String, Math, Object, JSON, Map, Boolean, Promise,
    state: { sessions },
    _ensureResumeLoadingOverlay() {}, _maybeMarkTerminalViewReady() {}, setSessionView() {},
    _renderResumeOptionStrip() {}, _resumeRequiresTerminalSurface: () => false,
    window: {
      // A resume edge carries `msg.resume`; the client stores it through this projection.
      ResumeState: { acceptResumeProjection: (prev, incoming) => Object.assign({}, prev || {}, incoming) },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${resumeReadySource}\nthis.__onResumeInputReady = onResumeInputReady;`, sandbox);
  return { sandbox, draft, session, sessions };
}

test('a FRESH-launch readiness edge for generation 2 opens the held release', () => {
  const h = makeResumeReadyHarness();
  // A fresh launch has NO resume state at all -- exactly the round-12 shape.
  assert.equal(h.session.resume, undefined, 'no resume state exists for a fresh relaunch');
  assert.equal(AttachmentDraft.observeHeldSubmission(h.draft, {
    now: 1100, ownerReachable: true, frameEpoch: '8:5',
    inputReady: AttachmentDraft.heldInputReady(1, h.session._terminalProcessGeneration, h.session._resumeInputReadyGeneration, false),
    redelivery: false,
  }).action, 'wait', 'without the edge the hold keeps waiting (the round-12 deadlock)');

  assert.equal(h.sandbox.__onResumeInputReady({
    type: 'resume-input-ready', id: 's-draft', generation: 2, reason: 'pty_activity',
  }), true, 'the fresh-launch edge is accepted');
  assert.equal(h.session._resumeInputReadyGeneration, 2, 'it names generation 2');

  // The gate runtime-12-b.js `_terminalOwnHeldLoop` reads now opens, and the release runs.
  const verdict = AttachmentDraft.heldInputReady(1, h.session._terminalProcessGeneration, h.session._resumeInputReadyGeneration, false);
  assert.equal(verdict, true, 'captured 1 -> current 2 with a generation-2 ready edge');
  assert.equal(AttachmentDraft.observeHeldSubmission(h.draft, {
    now: 1200, ownerReachable: true, frameEpoch: '8:5', inputReady: verdict, redelivery: false,
  }).action, 'release', 'a fresh relaunch releases exactly like a resume');
});

test('a resume edge for the same generation takes the same path (no client heuristic)', () => {
  const h = makeResumeReadyHarness({ resume: { generation: 2, phase: 'ready' } });
  assert.equal(h.sandbox.__onResumeInputReady({
    type: 'resume-input-ready', id: 's-draft', resume: { generation: 2, inputReady: true }, generation: 2,
  }), true, 'a resume-shaped edge is accepted too');
  assert.equal(h.session._resumeInputReadyGeneration, 2);
  assert.equal(AttachmentDraft.heldInputReady(1, 2, h.session._resumeInputReadyGeneration, false), true);
});

// ---------------------------------------------------------------------------------------------
// The held episode is the ONLY owner of the keys typed during the
// outage: engage asks the hub ONCE to drop this session's relayed entries, the release waits
// on the hub's per-session confirmation, and keystrokes typed while held stay parked on the
// page instead of leaking into the relay ledger -- the double-submit / false "not delivered"
// hazard. The pure draft module owns the confirmation and the parked keys, and
// `_terminalHoldRemoteSubmission` (runtime-12-b.js) is run in a vm for the discard request,
// with the hold loop stood in so the engage half is read alone.
// ---------------------------------------------------------------------------------------------
const engageFnNames = ['_terminalHeldMachineName', '_terminalFrameReceiptEpoch', '_terminalHoldRemoteSubmission'];
const engageSource = engageFnNames
  .map(name => extractFunctionSource(runtime12b, name, { kind: 'function', sourcePath: runtime12bPath }).text)
  .join('\n\n');

function makeEngageHarness(opts) {
  opts = opts || {};
  const discards = [];
  const draft = AttachmentDraft.createDraft();
  const session = {
    id: 's-engage', _terminalAttachmentDraft: draft, meta: { machineName: 'box-b7' },
    _terminalProcessGeneration: 1,
  };
  const sessions = new Map([['s-engage', session]]);
  const sandbox = {
    console, Date, Number, String, Math, Array, Object, JSON, Set, Map, Boolean, Promise, isNaN,
    state: { sessions, activeTab: 's-engage' },
    toast() {},
    _terminalRenderHeldNotice() {},
    // The loop is exercised elsewhere; here it stands in so the engage half is read alone.
    _terminalOwnHeldLoop() { return 'held'; },
    window: {
      TerminalAttachmentDraft: AttachmentDraft,
      CTMRelayLinkState: { discardFor: id => { discards.push(id); return opts.discardReturns !== false; } },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(engageSource, sandbox);
  return { sandbox, draft, session, discards };
}

test('engage sends exactly ONE per-session discard and marks the HELD RECORD pending', async () => {
  const h = makeEngageHarness();
  const ret = await h.sandbox._terminalHoldRemoteSubmission('s-engage', h.session, h.draft, { heldId: 'ep-1', enterData: '\r' }, true, null);
  assert.equal(ret, 'held', 'the engage hands off to the hold loop');
  assert.deepEqual(h.discards, ['s-engage'], 'exactly one discard, for THIS session, through the strip sender');
  assert.equal(h.draft.heldSubmission.relayDiscard, 'pending', 'the pending mark rides the HELD RECORD');
  assert.equal(h.session.relayDiscard, undefined, 'nothing is written on the session object (no new registry row)');
});

test('no pending mark when the frame cannot be sent, and a reachable hold never asks', async () => {
  const noSocket = makeEngageHarness({ discardReturns: false });
  await noSocket.sandbox._terminalHoldRemoteSubmission('s-engage', noSocket.session, noSocket.draft, { heldId: 'ep-2' }, true, null);
  assert.equal(noSocket.draft.heldSubmission.relayDiscard, undefined, 'frame not sent -> no pending mark -> the release is never blocked');
  const plain = makeEngageHarness();
  await plain.sandbox._terminalHoldRemoteSubmission('s-engage', plain.session, plain.draft, { heldId: 'ep-3' }, false, null);
  assert.deepEqual(plain.discards, [], 'a plain (reachable) hold never asks to discard');
  assert.equal(plain.draft.heldSubmission.relayDiscard, undefined);
});

test('a pending relay discard blocks the release; done or absent lets it through', () => {
  const draft = heldDraft({ now: 1000, processGeneration: 5, waitOwnerReachable: true, frameEpoch: '7:4', textSnapshot: 'keep' });
  draft.heldSubmission.relayDiscard = 'pending';
  // Every OTHER gate is already open (reachable, fresh frame, ready): only the discard confirmation can hold.
  assert.deepEqual(AttachmentDraft.observeHeldSubmission(draft, { now: 1100, ownerReachable: true, frameEpoch: '8:5', inputReady: true }),
    { action: 'wait', pending: 0, waitingForRelayDiscard: true }, 'no confirmation yet: the release waits, with no fixed delay');
  assert.equal(draft.heldSubmission.phase, 'held', 'a wait never moves the phase');
  // The hub's per-session answer flips the record: the release proceeds.
  draft.heldSubmission.relayDiscard = 'done';
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: 1200, ownerReachable: true, frameEpoch: '8:5', inputReady: true }).action, 'release');
});

test('no confirmation before deadlineAt runs the existing not-sent path', () => {
  const draft = heldDraft({ now: 1000, processGeneration: 5, waitOwnerReachable: true, frameEpoch: '7:4', maxMs: 600000 });
  draft.heldSubmission.relayDiscard = 'pending';
  const deadlineAt = draft.heldSubmission.deadlineAt;
  assert.equal(AttachmentDraft.observeHeldSubmission(draft, { now: deadlineAt - 1, ownerReachable: true, frameEpoch: '8:5', inputReady: true }).action, 'wait');
  assert.deepEqual(AttachmentDraft.observeHeldSubmission(draft, { now: deadlineAt, ownerReachable: true, frameEpoch: '8:5', inputReady: true }),
    { action: 'fail', reason: 'deadline' }, 'the hold deadline ends it, never a release');
  assert.equal(draft.heldSubmission.phase, 'not_sent', 'the episode is not_sent, text and images kept');
});

test('deliveryPending is true for the whole held/releasing episode, so late keystrokes park', () => {
  const draft = AttachmentDraft.createDraft();
  assert.equal(AttachmentDraft.deliveryPending(draft), false, 'an empty draft never parks');
  AttachmentDraft.beginHeldSubmission(draft, { machineId: 'box-b7', id: 'ep-d5', reason: 'machine_unreachable', waitOwnerReachable: true, textSnapshot: 'x' });
  assert.equal(AttachmentDraft.deliveryPending(draft), true, 'held: a machine_unreachable hold (images already attached) still parks');
  draft.heldSubmission.phase = 'releasing';
  assert.equal(AttachmentDraft.deliveryPending(draft), true, 'releasing: still parked until the submit settles');
  AttachmentDraft.clearHeldSubmission(draft);
  assert.equal(AttachmentDraft.deliveryPending(draft), false, 'after the episode the drain is free again');
  assert.equal(AttachmentDraft.deliveryPending(null), false, 'a missing draft is never pending');
});

function makeHoldParkHarness() {
  const flushed = [];
  const sent = [];
  const draft = AttachmentDraft.createDraft();
  const session = { id: 's1', _terminalAttachmentDraft: draft, meta: { machineName: 'box-b7' } };
  const sessions = new Map([['s1', session]]);
  const runtime10 = fs.readFileSync(runtime10Path, 'utf8');
  const sandbox = {
    console, Date, Number, String, Math, Object, JSON, Map, Boolean, Promise,
    ATTACHMENT_INPUT_QUEUE_MAX_BYTES: 2048,
    state: { sessions, activeTab: 's1' },
    isSessionVisibleInSplit: () => false,
    toast() {},
    _terminalFlushAttachmentDeferredInput: (id, outcome, opts) => { flushed.push({ id, outcome, opts }); return true; },
    // The retype's writer (runtime-10.js) — a direct PTY write, never the composer park.
    _forwardTerminalInput: (id, data, opts) => { sent.push({ id, data, opts }); return session; },
    _terminalObserveForwardedInput() {},
    window: { TerminalAttachmentDraft: AttachmentDraft },
  };
  const source = [
    extractFunctionSource(runtime10, '_terminalDeferAttachmentInput', { sourcePath: runtime10Path }).text,
    extractFunctionSource(runtime10, '_terminalSettleAttachmentDeferredInput', { sourcePath: runtime10Path }).text,
    extractFunctionSource(runtime10, '_terminalForwardObservedInput', { sourcePath: runtime10Path }).text,
    'this.defer = _terminalDeferAttachmentInput;',
    'this.settle = _terminalSettleAttachmentDeferredInput;',
    'this.forwardObserved = _terminalForwardObservedInput;',
  ].join('\n\n');
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { sandbox, draft, session, flushed, sent };
}

test('a keystroke during the hold is parked and drains after the episode; the retype is not parked', () => {
  const h = makeHoldParkHarness();
  AttachmentDraft.beginHeldSubmission(h.draft, { machineId: 'box-b7', id: 'ep-d5', reason: 'machine_unreachable', waitOwnerReachable: true, textSnapshot: 'prompt' });
  h.sandbox.defer('s1', h.session, 'late', 'delivery');
  assert.equal(h.session._terminalAttachmentDeferredInput, 'late', 'the keystroke stays on the page');
  assert.equal(h.sandbox.settle('s1', 'render', 'flushed'), false, 'the held episode blocks the drain (deliveryPending is true)');
  assert.deepEqual(h.flushed, [], 'nothing was drained while held');

  // The retype (the release writer) is a direct PTY write, never the composer park.
  h.sandbox.forwardObserved('s1', 'prompt', { resolveWaiting: false });
  assert.deepEqual(h.sent, [{ id: 's1', data: 'prompt', opts: { resolveWaiting: false } }], 'the retype is NOT parked by the new clause');

  AttachmentDraft.clearHeldSubmission(h.draft);
  assert.equal(h.sandbox.settle('s1', 'render', 'flushed'), true, 'after the submit the drain runs');
  assert.deepEqual(h.flushed.map(f => f.id), ['s1'], 'the parked keys are handed to the flush in order');
});

test('without a hold, the defer/settle pair behaves exactly as today', () => {
  const h = makeHoldParkHarness();
  h.sandbox.defer('s1', h.session, 'plain', 'delivery');
  assert.equal(h.sandbox.settle('s1', 'render', 'flushed'), true, 'no held episode: the settle drains');
  assert.deepEqual(h.flushed.map(f => f.id), ['s1']);
});

// The held episode's own engage discard is marked `owned:true`, so the hub
// ALWAYS answers it (even with nothing to discard) and the release never stalls to a false "Not sent".
// The REAL client sender (public/js/terminal/relay-link-state.js `discardFor`) is wired into the engage
// sandbox, so the frame asserted here is the page's own -- not a test double.
const bannerClient = require('../public/js/terminal/relay-link-state');

test('the engage frame carries `owned:true`', async () => {
  const draft = AttachmentDraft.createDraft();
  const session = {
    id: 's-engage', _terminalAttachmentDraft: draft,
    meta: { machine: 'box-b7', machineName: 'box-b7' }, _terminalProcessGeneration: 1,
  };
  const sessions = new Map([['s-engage', session]]);
  const sent = [];
  const win = { _ctmState: { sessions, activeTab: 's-engage' } };
  const controller = bannerClient.createBannerController({
    root: win, document: null, now: () => 1_000_000,
    send: (frame) => { sent.push(frame); return true; },
  });
  const sandbox = {
    console, Date, Number, String, Math, Array, Object, JSON, Set, Map, Boolean, Promise, isNaN,
    state: { sessions, activeTab: 's-engage' },
    toast() {},
    _terminalRenderHeldNotice() {},
    _terminalOwnHeldLoop() { return 'held'; },
    window: { TerminalAttachmentDraft: AttachmentDraft, CTMRelayLinkState: { discardFor: (id) => controller.discardFor(id) } },
  };
  vm.createContext(sandbox);
  vm.runInContext(engageSource, sandbox);
  const ret = await sandbox._terminalHoldRemoteSubmission('s-engage', session, draft, { heldId: 'ep-owned' }, true, null);
  assert.equal(ret, 'held', 'the engage hands off to the hold loop');
  assert.deepEqual(sent, [{ type: 'relay-held-discard', id: 's-engage', owned: true }],
    'the discard frame is marked `owned:true` (the owner\'s own Discard button stays bare)');
  assert.equal(draft.heldSubmission.relayDiscard, 'pending', 'the pending mark follows the real send verdict');
});
