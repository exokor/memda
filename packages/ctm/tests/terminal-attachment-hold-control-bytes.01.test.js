'use strict';
// Esc/Ctrl-C during an
// attachment hold aborts the draft's submission and forwards through the normal path.
// held-submission coverage lives in THIS file: a separate file tripped the baseline and the file-count ceiling.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const root = path.join(__dirname, '..');
const runtime10Path = path.join(root, 'public', 'js', 'terminal', 'runtime-10.js');
const runtime10 = fs.readFileSync(runtime10Path, 'utf8');
const holdSource = extractFunctionSource(runtime10, '_terminalHoldAttachmentInput', { kind: 'function', sourcePath: runtime10Path }).text;
const flushSource = extractFunctionSource(runtime10, '_terminalFlushAttachmentDeferredInput', { kind: 'function', sourcePath: runtime10Path }).text;
// The sandbox also needs _terminalHoldAttachmentInput's source, or the printable path throws.
const deferSource = extractFunctionSource(runtime10, '_terminalDeferAttachmentInput', { kind: 'function', sourcePath: runtime10Path }).text;
// The settle choke point, top-level next to the flush it wraps.
const settleSource = extractFunctionSource(runtime10, '_terminalSettleAttachmentDeferredInput', { kind: 'function', sourcePath: runtime10Path }).text;
// The Enter boundary -- _terminalBeginAttachmentEnterBoundary records
// how many parked bytes preceded the accepted Enter; _terminalForwardEnterWithDeferredInput forwards
// pre-Enter bytes, '\r', then post-Enter bytes (runtime-12.js: runtime-10.js is at the ceiling).
const runtime12Path = path.join(root, 'public', 'js', 'terminal', 'runtime-12.js');
const runtime12 = fs.readFileSync(runtime12Path, 'utf8');
const runtime12bPath = path.join(root, 'public', 'js', 'terminal', 'runtime-12-b.js');
const runtime12b = fs.readFileSync(runtime12bPath, 'utf8');
const beginEnterBoundarySource = extractFunctionSource(runtime12b, '_terminalBeginAttachmentEnterBoundary', { kind: 'function', sourcePath: runtime12bPath }).text;
const forwardEnterSource = extractFunctionSource(runtime12b, '_terminalForwardEnterWithDeferredInput', { kind: 'function', sourcePath: runtime12bPath }).text;
const attachResultSource = extractFunctionSource(runtime12, 'onTerminalImageAttachResult', { kind: 'function', sourcePath: runtime12Path }).text;
const AttachmentDraft = require('../public/js/terminal-attachment-draft');
// The REAL module the submit path transitions through; the held harness runs it in the vm.
const TerminalAttachmentSendFailure = require('../public/js/terminal-attachment-send-failure');
function makeHarness() {
  const outbound = [];
  const forwarded = [];
  const toasts = [];
  const abortCalls = [];
  const session = {
    id: 's1',
    _terminalAttachmentDraft: { submission: { phase: 'freezing' } },
  };
  const context = {
    Number, String, Math, Array,
    ATTACHMENT_INPUT_QUEUE_MAX_BYTES: 2048,
    // The settle choke point guards on session visibility, like _forwardTerminalInput.
    // Default the harness's one session active so the tests keep draining unchanged;
    // the test below overrides activeTab for the inactive side of the guard.
    state: { sessions: new Map([[session.id, session]]), activeTab: session.id },
    isSessionVisibleInSplit() { return false; },
    Date,
    toast(message, opts) { toasts.push({ message, opts }); },
    send(message) { outbound.push(message); },
    window: {
      // Real pure module (not a hand-rolled mock) so exercise the actual
      // inputLocked/deliveryPending predicates the settle helper consults in production.
      TerminalAttachmentDraft: Object.assign({}, AttachmentDraft, {
        abortSubmission(draft, reason) {
          abortCalls.push({ draft, reason });
          draft.submission = null;
        },
      }),
    },
    _forwardTerminalInput(id, data, opts) { forwarded.push({ id, data, opts }); },
    _terminalForwardObservedInput(id, data, opts) { forwarded.push({ id, data, opts }); },
    // onTerminalImageAttachResult's own dependencies.
    _terminalImageAttachRequests: new Map(),
    clearTimeout() {},
  };
  vm.createContext(context);
  vm.runInContext(
    `${deferSource}\n\n${holdSource}\n\n${flushSource}\n\n${settleSource}\n\n` +
    `${beginEnterBoundarySource}\n\n${forwardEnterSource}\n\n${attachResultSource}`,
    context,
  );
  return { context, outbound, forwarded, toasts, abortCalls, session };
}
// Meta-test: mulberry32 drives 2,000 random interleavings of {byte, delivery_pending,
// attached, failed, ready, enter}. Every byte is forwarded exactly once, in typed order, pre-Enter
// bytes before the '\r'; a failure prints the seed to reproduce.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// An Enter typed while the previous image submission is only finalizing (its Enter is
// already in the PTY) is the next prompt's Enter: it must be forwarded, not swallowed.

const finalizeHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const finalizeSubmitFn = extractFunctionSource(finalizeHtml, '_terminalSubmitStagedAttachments').text;
// The submit path calls this top-level helper (it derives the one keyed notice), so the sandbox needs
// the SHIPPED function, not a double.
const sendFailureToastFn = extractFunctionSource(finalizeHtml, '_terminalSyncImageSendFailureToast').text;
function runFinalize({ phase, attachments, ids }) {
  const inFlight = Promise.resolve('in-flight');
  const session = { _terminalAttachmentSubmitPromise: inFlight };
  const draft = { attachments, submission: { phase, attachmentIds: ids } };
  const forwarded = [];
  const ctx = {
    state: { sessions: new Map([['s1', session]]) },
    window: { TerminalAttachmentDraft: {} },
    _terminalAttachmentDraftState: () => draft,
    _terminalForwardEnterWithDeferredInput: (id, data) => forwarded.push([id, data]),
    // The submit refuses when the
    // owner host is unknown; these cases are about the finalize phase, so the owner is known.
    _terminalAttachmentOwnerHostId: () => 'host-local',
    _terminalRefuseUnknownOwner: () => false,
  };
  const lease = {};
  const lifetime = require('../public/js/root-draft-lifetime').createRootDraftLifetime({
    access: { capture: () => lease, isCurrent: candidate => candidate === lease, registerDisposer: () => true },
    sessions: ctx.state.sessions, setTimeout, clearTimeout, Draft: AttachmentDraft,
  });
  session._terminalAttachmentDraftContext = lifetime.createDraft('s1', session, () => draft);
  ctx._terminalRootDraftLifetime = lifetime;
  vm.createContext(ctx);
  vm.runInContext(extractFunctionSource(runtime12b, '_terminalDraftUploadOwnership').text + '\n' +
    finalizeSubmitFn + '\nthis.submit = _terminalSubmitStagedAttachments;', ctx);
  return { result: ctx.submit('s1', '\r'), forwarded, inFlight };
}
// The ACTUAL production handler (`onTerminalImageDraftState`) vs the REAL Draft module and RootDraftLifetime.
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
test('Escape during a stalled freeze aborts the submission and is forwarded, not dropped', () => {
  const { context, outbound, forwarded, abortCalls, session } = makeHarness();
  context._terminalHoldAttachmentInput('s1', session, '\x1b');

  assert.equal(abortCalls.length, 1, 'the draft submission is aborted');
  assert.equal(abortCalls[0].reason, 'user-abort');
  assert.equal(session._terminalAttachmentDraft.submission, null, 'the abort actually clears the lock');
  assert.equal(forwarded.length, 1, 'the byte is forwarded, not dropped');
  assert.equal(forwarded[0].data, '\x1b');
  const [held] = outbound.filter((m) => m.event === 'attachment-input-held');
  assert.equal(held.details.droppedBytes, 0, 'nothing was counted as dropped for the abort byte');
});
test('Ctrl-C during a stalled freeze aborts and forwards the same way', () => {
  const { context, forwarded, abortCalls, session } = makeHarness();
  context._terminalHoldAttachmentInput('s1', session, '\x03');

  assert.equal(abortCalls.length, 1);
  assert.equal(forwarded[0].data, '\x03');
});
test('the abort is counted in the attachment-input-held beacon as abortedByUser:true', () => {
  const { context, outbound, session } = makeHarness();
  context._terminalHoldAttachmentInput('s1', session, '\x1b');

  const held = outbound.filter((m) => m.event === 'attachment-input-held');
  assert.equal(held.length, 1);
  assert.equal(held[0].details.abortedByUser, true);
  assert.equal(held[0].details.outcome, 'aborted');
});
test('printable bytes during the hold are still queued/counted exactly as before (no abort path)', () => {
  const { context, forwarded, abortCalls, session } = makeHarness();
  context._terminalHoldAttachmentInput('s1', session, 'ok');

  assert.equal(abortCalls.length, 0);
  assert.equal(forwarded.length, 0);
  assert.equal(session._terminalAttachmentDeferredInput, 'ok');
  assert.equal(session._terminalAttachmentHeld.heldBytes, 2);
});
test('_terminalDeferAttachmentInput records phase on a fresh held record', () => {
  const { context, session } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
  assert.equal(session._terminalAttachmentHeld.phase, 'delivery');
  assert.equal(session._terminalAttachmentHeld.heldBytes, 2);
  assert.equal(session._terminalAttachmentDeferredInput, 'ab');
});
// The old "lock wins" single phase field blinded the tripwire -- one byte typed during the
// freeze relabelled a delivery-phase episode as 'lock'. Both populations are counted; phase is
// derived (both non-zero -> 'mixed', which the census counts as delivery).
test('delivery and lock bytes are counted separately; the reported phase is derived (mixed)', () => {
  const { context, session, outbound } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, 'a', 'delivery');
  assert.equal(session._terminalAttachmentHeld.deliveryBytes, 1);
  assert.equal(session._terminalAttachmentHeld.lockBytes, 0);
  context._terminalDeferAttachmentInput('s1', session, 'bc', 'lock');
  assert.equal(session._terminalAttachmentHeld.lockBytes, 2);
  context._terminalDeferAttachmentInput('s1', session, 'd', 'delivery');
  assert.equal(session._terminalAttachmentHeld.deliveryBytes, 2);
  assert.equal(session._terminalAttachmentDeferredInput, 'abcd', 'bytes from both phases still accumulate in order');

  context._terminalFlushAttachmentDeferredInput('s1', 'flushed');
  const [held] = outbound.filter((m) => m.event === 'attachment-input-held');
  assert.equal(held.details.phase, 'mixed', 'both populations present -> mixed, never "lock wins"');
  assert.equal(held.details.deliveryBytes, 2);
  assert.equal(held.details.lockBytes, 2);
  assert.equal(held.details.heldBytes, 4, 'heldBytes stays the sum of the two counters');
});
test('a lock-only hold still reports phase lock, a delivery-only hold still reports delivery', () => {
  const lockHarness = makeHarness();
  lockHarness.context._terminalDeferAttachmentInput('s1', lockHarness.session, 'x', 'lock');
  lockHarness.context._terminalFlushAttachmentDeferredInput('s1', 'flushed');
  assert.equal(lockHarness.outbound.filter((m) => m.event === 'attachment-input-held')[0].details.phase, 'lock');

  const deliveryHarness = makeHarness();
  deliveryHarness.context._terminalDeferAttachmentInput('s1', deliveryHarness.session, 'x', 'delivery');
  deliveryHarness.context._terminalFlushAttachmentDeferredInput('s1', 'flushed');
  assert.equal(deliveryHarness.outbound.filter((m) => m.event === 'attachment-input-held')[0].details.phase, 'delivery');
});
test('_terminalDeferAttachmentInput keeps the same 2048-byte cap and droppedBytes accounting', () => {
  const { context, session } = makeHarness();
  const full = 'x'.repeat(2048);
  context._terminalDeferAttachmentInput('s1', session, full, 'delivery');
  assert.equal(session._terminalAttachmentDeferredInput.length, 2048);
  assert.equal(session._terminalAttachmentHeld.heldBytes, 2048);
  assert.equal(session._terminalAttachmentHeld.droppedBytes, 0);

  context._terminalDeferAttachmentInput('s1', session, 'overflow', 'delivery');
  assert.equal(session._terminalAttachmentDeferredInput.length, 2048, 'buffer must not grow past the cap');
  assert.equal(session._terminalAttachmentHeld.droppedBytes, 'overflow'.length, 'bytes past the cap are counted as dropped, not silently lost');
});
test('no toast for phase delivery (silent to the user, as today)', () => {
  const { context, session, toasts } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, ', ', 'delivery');
  context._terminalDeferAttachmentInput('s1', session, 'more', 'delivery');
  assert.equal(toasts.length, 0, 'delivery-phase deferral must stay silent');
});
test('phase lock still shows the existing toast', () => {
  const { context, toasts, session } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, 'x', 'lock');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].message, 'Waiting for the provider to attach the image');
});
test('flush beacon carries phase from the held record', () => {
  const { context, outbound, session } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
  context._terminalFlushAttachmentDeferredInput('s1', 'flushed');
  const [held] = outbound.filter((m) => m.event === 'attachment-input-held');
  assert.ok(held, 'a held record with heldBytes > 0 must always emit a beacon');
  assert.equal(held.details.phase, 'delivery');
  assert.equal(held.details.heldBytes, 2);
});
test('flush beacon opts default to reason:"" and late:false', () => {
  const { context, outbound, session } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
  context._terminalFlushAttachmentDeferredInput('s1', 'flushed');
  const [held] = outbound.filter((m) => m.event === 'attachment-input-held');
  assert.equal(held.details.reason, '');
  assert.equal(held.details.late, false);
  assert.equal(held.details.preEnterBytes, 0, 'no Enter boundary was recorded for this episode');
});
test('flush beacon opts.reason is carried through (late is computed, never passed in)', () => {
  const { context, outbound, session } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
  context._terminalFlushAttachmentDeferredInput('s1', 'flushed', { reason: 'render', late: true });
  const [held] = outbound.filter((m) => m.event === 'attachment-input-held');
  assert.equal(held.details.reason, 'render');
  assert.equal(held.details.late, false,
    'late is derived from the held record (preEnterBytes + writeObservedAtSubmit), not from an opt a caller can lie about');
});
// The `phase` field changed vocabulary (submission phases -> lock|delivery|mixed).
// The old value is still emitted as `submissionPhase` so historical queries stay meaningful.
test('the beacon still carries the old submission phase as submissionPhase', () => {
  const { context, outbound, session } = makeHarness();
  // makeHarness's default draft is { submission: { phase: 'freezing' } }.
  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
  context._terminalFlushAttachmentDeferredInput('s1', 'flushed');
  const [held] = outbound.filter((m) => m.event === 'attachment-input-held');
  assert.equal(held.details.phase, 'delivery');
  assert.equal(held.details.submissionPhase, 'freezing');
});
test('deferred bytes are still forwarded, in order, on flush', () => {
  const { context, forwarded, session } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, 'a', 'delivery');
  context._terminalDeferAttachmentInput('s1', session, 'b', 'delivery');
  const result = context._terminalFlushAttachmentDeferredInput('s1', 'flushed');
  assert.equal(result, true);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].data, 'ab');
});
// _terminalSettleAttachmentDeferredInput is the single event-driven drain; it consults the
// REAL Draft.inputLocked/Draft.deliveryPending predicates, so these tests exercise the production contract.

test('bytes parked while uploading drain on the first delivery_pending, in order, one forward call, no \\r', () => {
  const { context, forwarded, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'uploading' }] };
  session._terminalAttachmentDraft = draft;

  context._terminalDeferAttachmentInput('s1', session, ',', 'delivery');
  context._terminalDeferAttachmentInput('s1', session, ' ', 'delivery');
  assert.equal(forwarded.length, 0, 'bytes must stay parked while uploading');
  assert.equal(context._terminalSettleAttachmentDeferredInput('s1', 'render'), false,
    'settle must not drain while deliveryPending is still true');

  // The write is observed: the attachment moves to 'attaching' with the write flag set --
  // exactly what stamps on the real delivery_pending transition, BEFORE beginAttachment.
  draft.attachments[0].status = 'attaching';
  draft.attachments[0]._providerWriteObserved = true;

  const drained = context._terminalSettleAttachmentDeferredInput('s1', 'draft-state:delivery_pending');
  assert.equal(drained, true, 'settle must drain once deliveryPending flips false');
  assert.equal(forwarded.length, 1, 'exactly one forward call for the whole parked run');
  assert.equal(forwarded[0].data, ', ', 'bytes forwarded in original order, as one unit');
  assert.doesNotMatch(forwarded[0].data, /[\r\n]/, 'a drain must never contain \\r/\\n');
});
// The gate expression lives in _handleTerminalData inside createTerminal (index.html, not
// vm-loadable) and is pinned by the source-shape test below; this drives the same decision
// through the sandbox and asserts the BYTE's fate, not the predicate's value.
test('with the write observed and nothing parked, the gate forwards the byte instead of parking it', () => {
  const { context, forwarded, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'attaching', _providerWriteObserved: true }] };
  session._terminalAttachmentDraft = draft;

  // The gate's own condition (index.html: deliveryPending(draft) || already-parked bytes).
  const shouldDefer = AttachmentDraft.deliveryPending(draft) || !!session._terminalAttachmentDeferredInput;
  assert.equal(shouldDefer, false, 'precondition: neither arm of the gate is armed');
  if (shouldDefer) context._terminalDeferAttachmentInput('s1', session, 'k', 'delivery');
  else context._forwardTerminalInput('s1', 'k', {});

  assert.equal(forwarded.length, 1, 'the byte reached the forward path');
  assert.equal(forwarded[0].data, 'k');
  assert.equal(session._terminalAttachmentDeferredInput, undefined, 'nothing was parked');
  assert.equal(session._terminalAttachmentHeld, undefined, 'no held record was created for an un-deferred byte');
});
test('settle does not drain while the submission is freezing (lock wins over the delivery predicate)', () => {
  const { context, forwarded, session } = makeHarness();
  // makeHarness's default session draft already has submission.phase:'freezing'.
  context._terminalDeferAttachmentInput('s1', session, 'x', 'delivery');

  const drained = context._terminalSettleAttachmentDeferredInput('s1', 'render');
  assert.equal(drained, false, 'settle must not drain while inputLocked(draft) is true');
  assert.equal(forwarded.length, 0);
  assert.equal(session._terminalAttachmentDeferredInput, 'x', 'the byte stays parked');
});
test('after markEnterSent, the Enter helper still drains unconditionally', () => {
  const { context, forwarded, outbound, session } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, 'x', 'delivery');
  assert.equal(context._terminalSettleAttachmentDeferredInput('s1', 'render'), false, 'still locked (freezing)');

  AttachmentDraft.markEnterSent(session._terminalAttachmentDraft); // phase -> 'enter_sent'
  const result = context._terminalFlushAttachmentDeferredInput('s1', 'flushed');
  assert.equal(result, true);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].data, 'x');
  const [held] = outbound.filter((m) => m.event === 'attachment-input-held');
  assert.equal(held.details.late, false, 'no Enter boundary was recorded, so nothing is late');
});
// In legacy mode Draft.markReady flips deliveryPending() false while an
// await _terminalAttachDraftImage(...) is still in flight, so without also checking the deferred
// buffer a byte typed inside that await would overtake earlier parked bytes.
test('source-shape -- the delivery-phase gate also checks the deferred buffer (order-preserving)', () => {
  const dashboard = readDashboardClientSource(root);
  assert.match(dashboard,
    /if\s*\(attachmentDraft\s*&&\s*\(window\.TerminalAttachmentDraft\.deliveryPending\(attachmentDraft\)\s*\|\|.*\n\s*inputSession\._terminalAttachmentDeferredInput\)\s*&&\s*!submitsComposer\)\s*\{/,
    'the gate must defer when EITHER deliveryPending is true OR bytes are already parked');
});
test('with deliveryPending() false but a non-empty parked buffer, a new byte still parks (order preserved), and settle drains all of it in typed order', () => {
  const { context, forwarded, session } = makeHarness();
  // deliveryPending() is false: the attachment's write has already been observed.
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'attaching', _providerWriteObserved: true }] };
  session._terminalAttachmentDraft = draft;
  assert.equal(AttachmentDraft.deliveryPending(draft), false, 'precondition: deliveryPending is false');

  // Earlier bytes are already parked (e.g. from the uploading window before this tick).
  session._terminalAttachmentDeferredInput = 'ab';

  // The fixed gate defers a new byte anyway, because the buffer is non-empty -- simulated
  // here by calling the same _terminalDeferAttachmentInput the gate calls on that branch.
  context._terminalDeferAttachmentInput('s1', session, 'c', 'delivery');
  assert.equal(session._terminalAttachmentDeferredInput, 'abc', 'byte appended, not sent immediately');
  assert.equal(forwarded.length, 0, 'nothing forwarded out of order');

  const drained = context._terminalSettleAttachmentDeferredInput('s1', 'render');
  assert.equal(drained, true);
  assert.equal(forwarded.length, 1, 'drains once, as a single unit');
  assert.equal(forwarded[0].data, 'abc', 'drains in original typed order');
});
// A settle that drains into _forwardTerminalInput's inactive-session drop guard silently LOSES
// the bytes (buffer cleared, beacon still says 'flushed'). The settle helper must not assume the
// session is visible: its callers fire on every draft mutation regardless of the active tab.
test('settle does not drain for a non-visible session -- buffer stays intact, nothing forwarded', () => {
  const { context, forwarded, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'attaching', _providerWriteObserved: true }] };
  session._terminalAttachmentDraft = draft;
  context._terminalDeferAttachmentInput('s1', session, 'x', 'delivery');
  context._terminalDeferAttachmentInput('s1', session, 'y', 'delivery');

  // Session is neither the active tab nor visible in a split.
  context.state.activeTab = 'some-other-tab';

  const drainedWhileHidden = context._terminalSettleAttachmentDeferredInput('s1', 'render');
  assert.equal(drainedWhileHidden, false, 'settle must refuse to drain a non-visible session');
  assert.equal(forwarded.length, 0, 'nothing forwarded while hidden');
  assert.equal(session._terminalAttachmentDeferredInput, 'xy', 'bytes stay parked, in order, not dropped');

  // Tab becomes active again (e.g. the warm-switch path: state.activeTab is set before
  // _renderActiveSessionAttachmentTray -> _terminalRenderAttachmentDraft settles).
  context.state.activeTab = 's1';
  const drainedWhileActive = context._terminalSettleAttachmentDeferredInput('s1', 'render');
  assert.equal(drainedWhileActive, true, 'settle drains once the session is visible again');
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].data, 'xy', 'drains once, in typed order');
});
test('settle drains for a session visible in a split even when it is not the active tab', () => {
  const { context, forwarded, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'attaching', _providerWriteObserved: true }] };
  session._terminalAttachmentDraft = draft;
  context._terminalDeferAttachmentInput('s1', session, 'z', 'delivery');
  context.state.activeTab = 'some-other-tab';
  context.isSessionVisibleInSplit = (id) => id === 's1';

  const drained = context._terminalSettleAttachmentDeferredInput('s1', 'render');
  assert.equal(drained, true, 'split-visible sessions are not blocked by the guard');
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].data, 'z');
});
// source-shape test -- pins the choke point so a refactor cannot silently move/remove
// it without failing here (the "a refactor moves/removes the choke point" gate).
test('exactly two call sites append into the deferred-input buffer, both through _terminalDeferAttachmentInput', () => {
  const dashboard = readDashboardClientSource(root);
  const definitionCount = (dashboard.match(/function\s+_terminalDeferAttachmentInput\s*\(/g) || []).length;
  const totalOccurrences = (dashboard.match(/_terminalDeferAttachmentInput\s*\(/g) || []).length;
  assert.equal(definitionCount, 1, 'exactly one definition of _terminalDeferAttachmentInput');
  assert.equal(totalOccurrences - definitionCount, 2,
    'exactly two call sites append into the buffer: the lock-phase call in _terminalHoldAttachmentInput ' +
    'and the delivery-phase call at the site -- a third call site is a regression, not a feature');
});
test("_terminalRenderAttachmentDraft's first statement is the settle call", () => {
  const dashboard = readDashboardClientSource(root);
  const renderSource = extractFunctionSource(dashboard, '_terminalRenderAttachmentDraft', { kind: 'function' }).text;
  const bodyOpen = renderSource.indexOf('{');
  const firstStatement = renderSource.slice(bodyOpen + 1).trim().split('\n')[0].trim();
  assert.match(firstStatement, /^_terminalSettleAttachmentDeferredInput\(id, ['"]render['"]\);?$/,
    `expected the settle call as the first statement, got: ${JSON.stringify(firstStatement)}`);
});
test('onTerminalImageDraftState contains the settle call', () => {
  const dashboard = readDashboardClientSource(root);
  const onDraftStateSource = extractFunctionSource(dashboard, 'onTerminalImageDraftState', { kind: 'function' }).text;
  assert.match(onDraftStateSource, /_terminalSettleAttachmentDeferredInput\(/,
    'onTerminalImageDraftState must settle after every server-mode draft-state transition');
});
test("the settle helper's source contains no setTimeout/setInterval (event-driven only, never a timer)", () => {
  assert.doesNotMatch(settleSource, /setTimeout|setInterval/,
    '_terminalSettleAttachmentDeferredInput must never release the buffer from a timer');
});
// --- The structural Enter boundary ----------------------------------------
// Bytes typed BEFORE the Enter land before '\r'; bytes typed after it land after. Structural
// (a recorded byte offset), not timing-dependent.

test('pre-Enter bytes land BEFORE the \\r and post-Enter bytes after it', () => {
  const { context, forwarded, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'uploading' }] };
  session._terminalAttachmentDraft = draft;

  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');   // typed BEFORE Enter
  context._terminalBeginAttachmentEnterBoundary('s1');                       // Enter accepted
  assert.equal(session._terminalAttachmentHeld.preEnterBytes, 2, 'the boundary is recorded on the held record');
  context._terminalDeferAttachmentInput('s1', session, 'zy', 'lock');        // typed AFTER Enter

  context._terminalForwardEnterWithDeferredInput('s1', '\r', 'flushed');
  assert.deepEqual(forwarded.map((entry) => entry.data), ['ab', '\r', 'zy'],
    'pre-Enter bytes, then the Enter byte, then post-Enter bytes');
  assert.equal(session._terminalAttachmentDeferredInput, '', 'the buffer is empty afterwards');
  assert.equal(session._terminalAttachmentHeld, null, 'the held record is cleared afterwards');
});
test('with nothing typed after Enter, everything parked lands before the \\r', () => {
  const { context, forwarded, session } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, ', ', 'delivery');
  context._terminalBeginAttachmentEnterBoundary('s1');
  context._terminalForwardEnterWithDeferredInput('s1', '\r', 'flushed');
  assert.deepEqual(forwarded.map((entry) => entry.data), [', ', '\r']);
});
test('with nothing parked at Enter, only the \\r is forwarded and later bytes are post-Enter', () => {
  const { context, forwarded, session } = makeHarness();
  context._terminalBeginAttachmentEnterBoundary('s1');
  assert.equal(session._terminalAttachmentHeld, undefined, 'the boundary creates no held record when nothing is held');
  context._terminalDeferAttachmentInput('s1', session, 'q', 'lock');
  context._terminalForwardEnterWithDeferredInput('s1', '\r', 'flushed');
  assert.deepEqual(forwarded.map((entry) => entry.data), ['\r', 'q']);
});
test('the Enter helper emits exactly ONE attachment-input-held beacon for the episode', () => {
  const { context, outbound, session } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
  context._terminalBeginAttachmentEnterBoundary('s1');
  context._terminalDeferAttachmentInput('s1', session, 'z', 'lock');
  context._terminalForwardEnterWithDeferredInput('s1', '\r', 'flushed');
  const held = outbound.filter((m) => m.event === 'attachment-input-held');
  assert.equal(held.length, 1, 'one beacon, not one per sub-forward');
  assert.equal(held[0].details.heldBytes, 3, 'the beacon counts the whole episode');
  assert.equal(held[0].details.preEnterBytes, 2);
  assert.equal(held[0].details.phase, 'mixed');
  assert.equal(held[0].details.outcome, 'flushed');
});
test('settle must NOT drain between the Enter boundary and the forwarded \\r', () => {
  const { context, forwarded, session } = makeHarness();
  // No lock at all: submission is null and the write is already observed, so the ONLY thing
  // that may hold these bytes back is the Enter boundary itself.
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'attaching', _providerWriteObserved: true }] };
  session._terminalAttachmentDraft = draft;
  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
  context._terminalBeginAttachmentEnterBoundary('s1');
  session._terminalAttachmentPreSubmitPromise = Promise.resolve();   // the submission is in flight

  assert.equal(context._terminalSettleAttachmentDeferredInput('s1', 'render'), false,
    'a settle during the in-flight submission would put pre-Enter bytes on the wire ahead of the \\r out of the helper');
  assert.equal(forwarded.length, 0);
  assert.equal(session._terminalAttachmentDeferredInput, 'ab', 'bytes stay parked for the Enter helper');

  context._terminalForwardEnterWithDeferredInput('s1', '\r', 'flushed');
  assert.deepEqual(forwarded.map((entry) => entry.data), ['ab', '\r']);
});
test('a boundary left behind with no submission in flight is stale -- the settle clears it and drains', () => {
  const { context, forwarded, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'attaching', _providerWriteObserved: true }] };
  session._terminalAttachmentDraft = draft;
  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
  context._terminalBeginAttachmentEnterBoundary('s1');
  // No pre-submit promise, no submit promise, no lock: the submit threw between the mark and
  // the run. Every later byte would otherwise stay parked until the next Enter.
  assert.equal(context._terminalSettleAttachmentDeferredInput('s1', 'render'), true);
  assert.equal(session._terminalAttachmentEnterBoundary, null, 'the stale boundary is cleared');
  assert.deepEqual(forwarded.map((entry) => entry.data), ['ab']);
});
test('Enter on a hidden session keeps the pre-Enter bytes parked instead of slicing them off', () => {
  const { context, forwarded, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'attaching', _providerWriteObserved: true }] };
  session._terminalAttachmentDraft = draft;
  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
  context._terminalBeginAttachmentEnterBoundary('s1');
  context.state.activeTab = 'some-other-tab';
  context._terminalForwardEnterWithDeferredInput('s1', '\r', 'flushed');
  assert.equal(forwarded.filter((entry) => entry.data === 'ab').length, 0, 'the pre-Enter run is not thrown at the drop guard');
  assert.equal(session._terminalAttachmentDeferredInput, 'ab', 'bytes stay parked, in order');
  assert.equal(session._terminalAttachmentEnterBoundary, null, 'the boundary is over');
  context.state.activeTab = 's1';
  assert.equal(context._terminalSettleAttachmentDeferredInput('s1', 'render'), true);
  assert.equal(forwarded[forwarded.length - 1].data, 'ab');
});
test('a settle with an explicit outcome ENDS the boundary and drains (aborted submission)', () => {
  const { context, forwarded, outbound, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'attaching', _providerWriteObserved: true }] };
  session._terminalAttachmentDraft = draft;
  context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
  context._terminalBeginAttachmentEnterBoundary('s1');

  const drained = context._terminalSettleAttachmentDeferredInput('s1', 'submit-catch', 'aborted');
  assert.equal(drained, true, 'the submission is over: the bytes belong in the composer now');
  assert.equal(forwarded[0].data, 'ab');
  const [held] = outbound.filter((m) => m.event === 'attachment-input-held');
  assert.equal(held.details.outcome, 'aborted', 'the aborted/indeterminate/deadline outcome labels are reachable again');
  // The boundary must not survive its own submission -- otherwise the NEXT parked byte would
  // sit until some later Enter.
  context._terminalDeferAttachmentInput('s1', session, 'c', 'delivery');
  assert.equal(context._terminalSettleAttachmentDeferredInput('s1', 'render'), true,
    'the boundary was cleared, so ordinary settles work again');
});
test('a settle with an explicit outcome ends the boundary even when nothing is parked', () => {
  const { context, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'attaching', _providerWriteObserved: true }] };
  session._terminalAttachmentDraft = draft;
  context._terminalBeginAttachmentEnterBoundary('s1');
  assert.equal(context._terminalSettleAttachmentDeferredInput('s1', 'submit-exit', 'flushed'), false, 'nothing to drain');

  context._terminalDeferAttachmentInput('s1', session, 'c', 'delivery');
  assert.equal(context._terminalSettleAttachmentDeferredInput('s1', 'render'), true,
    'an empty-buffer exit must still clear the boundary, or the next byte is parked forever');
});
// `late`: the settle SHOULD already have drained these bytes but
// did not -- i.e. bytes were typed before Enter AND the provider write was already observed at
// the moment the submission accepted the Enter.
test('late truth table -- preEnterBytes > 0 AND the write was observed at submit entry', () => {
  for (const preEnter of [true, false]) {
    for (const writeObserved of [true, false]) {
      const { context, outbound, session } = makeHarness();
      const draft = {
        submission: null,
        attachments: [{ clientId: 'a1', status: 'attaching', _providerWriteObserved: writeObserved }],
      };
      session._terminalAttachmentDraft = draft;
      if (preEnter) context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
      context._terminalBeginAttachmentEnterBoundary('s1');
      if (!preEnter) context._terminalDeferAttachmentInput('s1', session, 'ab', 'delivery');
      context._terminalForwardEnterWithDeferredInput('s1', '\r', 'flushed');

      const [held] = outbound.filter((m) => m.event === 'attachment-input-held');
      const expected = preEnter && writeObserved;
      assert.equal(held.details.late, expected,
        `preEnter=${preEnter} writeObservedAtSubmit=${writeObserved} expected late=${expected}`);
    }
  }
});
// "One choke point" is now enforced, not aspirational. The raw flush may only be
// called from the settle, the Enter helper, and the Esc/Ctrl-C abort.
test('source-shape -- the only bare _terminalFlushAttachmentDeferredInput call sites are the settle, the Enter helper and the abort', () => {
  const dashboard = readDashboardClientSource(root);
  const definitionCount = (dashboard.match(/function\s+_terminalFlushAttachmentDeferredInput\s*\(/g) || []).length;
  const totalOccurrences = (dashboard.match(/_terminalFlushAttachmentDeferredInput\s*\(/g) || []).length;
  assert.equal(definitionCount, 1, 'exactly one definition of _terminalFlushAttachmentDeferredInput');
  assert.equal(totalOccurrences - definitionCount, 3,
    'exactly three call sites: _terminalSettleAttachmentDeferredInput, _terminalForwardEnterWithDeferredInput ' +
    'and the control-byte abort in _terminalHoldAttachmentInput -- the post-render drains at the ' +
    'submit catch and the submission deadline were DEAD (shadowed by the render-tail settle) and are gone');

  for (const owner of ['_terminalSettleAttachmentDeferredInput', '_terminalForwardEnterWithDeferredInput', '_terminalHoldAttachmentInput']) {
    const ownerSource = extractFunctionSource(dashboard, owner, { kind: 'function' }).text;
    assert.match(ownerSource, /_terminalFlushAttachmentDeferredInput\(/, `${owner} must own one of the three call sites`);
  }
  // The AfterEnter wrapper and its lock-bytes helper are retired with the "lock wins" story.
  assert.doesNotMatch(dashboard, /_terminalFlushAttachmentDeferredInputAfterEnter/,
    'the AfterEnter wrapper is deleted -- ordering is structural now');
  assert.doesNotMatch(dashboard, /_terminalHeldHasLockBytes/,
    '_terminalHeldHasLockBytes is deleted with the "lock wins" relabelling');
});
test('the Enter byte is forwarded from exactly one place -- the Enter helper', () => {
  const dashboard = readDashboardClientSource(root);
  const definitionCount = (dashboard.match(/function\s+_terminalForwardEnterWithDeferredInput\s*\(/g) || []).length;
  const totalOccurrences = (dashboard.match(/_terminalForwardEnterWithDeferredInput\s*\(/g) || []).length;
  assert.equal(definitionCount, 1);
  assert.equal(totalOccurrences - definitionCount, 4,
    'exactly four Enter-forward sites: the indeterminate-resume path, the submit path, the ' +
    '"every attachment was discarded" path (which returns before the submission promise exists, ' +
    'so it must end the boundary itself), and the next-prompt Enter typed while the previous ' +
    'submission is only finalizing (phase enter_sent)');
});
// The visibility guard belongs one level down -- every drain site, including the async
// catch and the deadline race (which can land after a tab switch), must inherit it, or the flush
// clears the buffer and _forwardTerminalInput's own inactive-session guard drops the bytes.
test('the raw flush itself refuses to drain a non-visible session (buffer intact, no beacon)', () => {
  const { context, forwarded, outbound, session } = makeHarness();
  context._terminalDeferAttachmentInput('s1', session, 'xy', 'delivery');
  context.state.activeTab = 'some-other-tab';

  assert.equal(context._terminalFlushAttachmentDeferredInput('s1', 'deadline'), false,
    'the flush must not drain into a hidden session');
  assert.equal(forwarded.length, 0, 'nothing forwarded');
  assert.equal(session._terminalAttachmentDeferredInput, 'xy', 'bytes stay parked, in order');
  assert.equal(outbound.filter((m) => m.event === 'attachment-input-held').length, 0,
    'no beacon may claim an outcome for bytes that never left');

  context.state.activeTab = 's1';
  assert.equal(context._terminalFlushAttachmentDeferredInput('s1', 'flushed'), true);
  assert.equal(forwarded[0].data, 'xy');
});
// Legacy mode (CTM_IMAGE_SERVER_DELIVERY=0). The window has to end at the WRITE in
// both modes; before this fix onTerminalImageAttachResult stamped _providerWriteObserved and
// then left the bytes parked until the multi-second acknowledgement wait finished.
test('a legacy attach-result ok settles the deferred buffer immediately', () => {
  const { context, forwarded, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', attachmentId: 'srv-1', status: 'attaching' }] };
  session._terminalAttachmentDraft = draft;
  context._terminalDeferAttachmentInput('s1', session, ', ', 'delivery');
  assert.equal(context._terminalSettleAttachmentDeferredInput('s1', 'render'), false, 'precondition: still pending');

  let resolved = null;
  context._terminalImageAttachRequests.set('req-1', { timer: 0, resolve(msg) { resolved = msg; }, reject() {} });
  context.onTerminalImageAttachResult({ requestId: 'req-1', ok: true, id: 's1', attachmentId: 'srv-1' });

  assert.ok(resolved, 'the pending request still resolves');
  assert.equal(draft.attachments[0]._providerWriteObserved, true, 'the write is stamped observed');
  assert.equal(forwarded.length, 1, 'and the parked bytes drain right there, not at the acknowledgement');
  assert.equal(forwarded[0].data, ', ');
});
test('a failed legacy attach-result does not stamp the write and does not drain', () => {
  const { context, forwarded, session } = makeHarness();
  const draft = { submission: null, attachments: [{ clientId: 'a1', attachmentId: 'srv-1', status: 'attaching' }] };
  session._terminalAttachmentDraft = draft;
  context._terminalDeferAttachmentInput('s1', session, ', ', 'delivery');

  let rejected = null;
  context._terminalImageAttachRequests.set('req-2', { timer: 0, resolve() {}, reject(err) { rejected = err; } });
  context.onTerminalImageAttachResult({ requestId: 'req-2', ok: false, id: 's1', attachmentId: 'srv-1', code: 'X' });

  assert.ok(rejected, 'the pending request still rejects');
  assert.equal(draft.attachments[0]._providerWriteObserved, undefined, 'no write was observed');
  assert.equal(forwarded.length, 0, 'nothing drained -- deliveryPending is still true');
});
test('Meta-test: 2,000 seeded random interleavings -- every byte forwarded exactly once, in typed order, before \\r', () => {
  const EVENTS = ['byte', 'delivery_pending', 'attached', 'failed', 'ready', 'enter'];
  for (let trial = 0; trial < 2000; trial += 1) {
    const seed = trial + 1;
    const rand = mulberry32(seed);
    const { context, forwarded, session } = makeHarness();
    const draft = { submission: null, attachments: [{ clientId: 'a1', status: 'uploading' }] };
    session._terminalAttachmentDraft = draft;
    const attachment = draft.attachments[0];
    let typed = '';
    let enterSent = false;
    const stepCount = 10 + Math.floor(rand() * 20);

    for (let step = 0; step < stepCount && !enterSent; step += 1) {
      const kind = EVENTS[Math.floor(rand() * EVENTS.length)];
      if (kind === 'byte') {
        const ch = String.fromCharCode(97 + Math.floor(rand() * 26));
        typed += ch;
        // Mirrors the real predicate at the call site (index.html): only defer through
        // _terminalDeferAttachmentInput while deliveryPending is true; otherwise forward the
        // byte straight through, exactly as an un-deferred keystroke does today.
        if (AttachmentDraft.deliveryPending(draft)) {
          context._terminalDeferAttachmentInput('s1', session, ch, 'delivery');
        } else {
          context._forwardTerminalInput('s1', ch, {});
        }
      } else if (kind === 'delivery_pending') {
        // The flag is stamped unconditionally, before beginAttachment (which only fires
        // from 'ready'); a delivery_pending received while still 'uploading' (a legitimate
        // race) sets the flag but leaves 'uploading' deferring, as production does.
        attachment._providerWriteObserved = true;
        if (attachment.status === 'ready') attachment.status = 'attaching';
        context._terminalSettleAttachmentDeferredInput('s1', 'draft-state:delivery_pending');
      } else if (kind === 'attached') {
        attachment.status = 'attached';
        context._terminalSettleAttachmentDeferredInput('s1', 'draft-state:attached');
      } else if (kind === 'failed') {
        attachment.status = 'failed';
        context._terminalSettleAttachmentDeferredInput('s1', 'draft-state:failed');
      } else if (kind === 'ready') {
        // Production clears _providerWriteObserved in Draft.beginAttachment/retryFailed
        // The model calls the real module instead of hand-maintaining the flag.
        attachment.status = 'failed';
        AttachmentDraft.retryFailed(draft, 'a1', { phase: 'attach' });
        context._terminalSettleAttachmentDeferredInput('s1', 'render');
      } else if (kind === 'enter') {
        // The Enter boundary. Everything parked so far was typed BEFORE this Enter, so
        // the helper must put all of it in front of the '\r' -- never through the same
        // forward call as the '\r' itself.
        context._terminalBeginAttachmentEnterBoundary('s1');
        context._terminalForwardEnterWithDeferredInput('s1', '\r', 'flushed');
        enterSent = true;
      }
    }
    if (!enterSent) {
      context._terminalBeginAttachmentEnterBoundary('s1');
      context._terminalForwardEnterWithDeferredInput('s1', '\r', 'flushed');
    }

    const delivered = forwarded.map((entry) => entry.data).join('');
    assert.equal(delivered, typed + '\r', `[seed=${seed}] delivered text must equal typed text + one trailing \\r, in order`);
    const crIndex = delivered.indexOf('\r');
    assert.equal(crIndex, typed.length, `[seed=${seed}] every pre-Enter byte must precede \\r`);
    assert.equal(delivered.indexOf('\r', crIndex + 1), -1, `[seed=${seed}] exactly one \\r, never coalesced with parked text`);
  }
});
// shape-pinned (see file header) -- the submit-hold setTimeout now reports its own
// {phase:'submit-hold', delayMs} on the shared attachment-input-held beacon when it fires.
test('the provider image submit-hold setTimeout reports phase:submit-hold on fire', () => {
  const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
  const html = readDashboardClientSource(root);
  const forwardTerminalInput = extractFunctionSource(html, '_forwardTerminalInput').text;

  const marker = '_terminalProviderImageSubmitHoldTimer = setTimeout(() => {';
  const start = forwardTerminalInput.indexOf(marker);
  assert.ok(start >= 0, 'the provider image submit-hold setTimeout must still exist');
  const braceOpen = forwardTerminalInput.indexOf('{', forwardTerminalInput.indexOf('=>', start));
  let depth = 0;
  let end = -1;
  for (let i = braceOpen; i < forwardTerminalInput.length; i += 1) {
    if (forwardTerminalInput[i] === '{') depth += 1;
    else if (forwardTerminalInput[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  assert.ok(end > 0, 'submit-hold callback braces did not balance');
  const callback = forwardTerminalInput.slice(braceOpen, end);
  assert.match(callback, /event:\s*'attachment-input-held'/, 'the hold must report through the shared beacon event');
  assert.match(callback, /phase:\s*'submit-hold'/, 'the submit-hold phase literal must be present');
  assert.match(callback, /delayMs/, 'the actual delay must be reported, not a constant');
});
test('Enter during the enter_sent finalize phase is forwarded immediately', async () => {
  const { result, forwarded } = runFinalize({ phase: 'enter_sent', attachments: [{ clientId: 'a' }], ids: ['a'] });
  assert.equal(await result, true);
  assert.deepEqual(forwarded, [['s1', '\r']]);
});
test('a newly staged attachment keeps the old behavior', async () => {
  const { result, forwarded, inFlight } = runFinalize({
    phase: 'enter_sent', attachments: [{ clientId: 'a' }, { clientId: 'b' }], ids: ['a'],
  });
  assert.equal(await result, await inFlight);
  assert.deepEqual(forwarded, []);
});
test('Enter while the submission is still freezing is not forwarded', async () => {
  const { result, forwarded, inFlight } = runFinalize({ phase: 'freezing', attachments: [{ clientId: 'a' }], ids: ['a'] });
  assert.equal(await result, await inFlight);
  assert.deepEqual(forwarded, []);
});
test('an early correlated event is retained privately and adopted by the verified completion', () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, {
    clientId: 'request-early', filename: 'image.png', ownerHostId: 'host-a',
  });
  attachment._uploadAbortController = new AbortController();
  const reservation = h.sandbox._terminalReserveAttachmentUpload('s-draft', attachment);
  assert.ok(reservation, 'the upload is reserved before dispatch');
  assert.equal(h.lifetime.imageUploadCount(h.context), 1);

  // The server confirms while the uploader is still verifying: the durable ID is not installed
  // yet, so only the request ID can join it.
  h.sandbox.onTerminalImageDraftState(draftPublication({}));
  assert.equal(attachment.status, 'uploading', 'an unverified publication is never applied');
  assert.equal(attachment.attachmentId, undefined);
  assert.equal(h.renders.length, 0, 'nothing is rendered before verification');
  assert.equal(reservation.snapshot.attachmentId, 'server-early');
  assert.equal(reservation.snapshot.providerOrdinal, 11);

  // The verified HTTP completion binds the durable ID and adopts the retained publication in one
  // turn: no intermediate `ready` render happens first.
  assert.equal(h.sandbox._terminalFinishAttachmentUpload('s-draft', attachment, {
    attachmentId: 'server-early', revision: 4, etag: 'etag-4',
  }).outcome, 'adopted');
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.providerOrdinal, 11, 'the exact observed ordinal survives');
  assert.equal(attachment.label, '[Image #11]');
  assert.equal(h.lifetime.imageUploadCount(h.context), 0, 'the reservation is released by its own finish');
});
test('the current order still works (bound row, then publication) and consumes one render', () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, {
    clientId: 'request-early', filename: 'image.png', ownerHostId: 'host-a',
  });
  AttachmentDraft.markReady(h.draft, attachment.clientId, { attachmentId: 'server-early' });
  h.sandbox.onTerminalImageDraftState(draftPublication({}));
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.providerOrdinal, 11);
  assert.equal(h.renders.length, 1, 'one adoption renders exactly once');
  assert.equal(h.settles.length, 1);
});
test('a late base create/list completion cannot reset an already attached row', () => {
  const h = makeDraftStateHarness();
  const attachment = AttachmentDraft.addUploading(h.draft, {
    clientId: 'request-early', filename: 'image.png', ownerHostId: 'host-a',
  });
  attachment._uploadAbortController = new AbortController();
  const reservation = h.sandbox._terminalReserveAttachmentUpload('s-draft', attachment);
  h.sandbox.onTerminalImageDraftState(draftPublication({ state: 'attached', stateVersion: 3 }));
  assert.equal(reservation.snapshot.stateVersion, 3);
  h.sandbox._terminalFinishAttachmentUpload('s-draft', attachment, { attachmentId: 'server-early' });
  assert.equal(attachment.status, 'attached');

  // (a) A late list/WS base snapshot at a LOWER lifecycle version is ignored outright.
  h.sandbox.onTerminalImageDraftState(draftPublication({
    state: 'ready', stateVersion: 1, providerOrdinal: null, providerLabel: '',
  }));
  assert.equal(attachment.status, 'attached');
  assert.equal(attachment.providerOrdinal, 11);

  // (b) A late create completion arriving through the production path cannot reverse it either,
  // even though today's response body carries no lifecycle version: the row already holds a
  // canonical watermark, so finish binds identity/metadata without re-issuing a ready transition.
  const late = h.sandbox._terminalReserveAttachmentUpload('s-draft', attachment);
  assert.ok(late, 'a retried/duplicated completion reserves again');
  assert.equal(h.sandbox._terminalFinishAttachmentUpload('s-draft', attachment, {
    attachmentId: 'server-early', revision: 1, etag: 'etag-1',
  }).outcome, 'rejected', 'an unversioned completion has no authority over a server-derived row');
  assert.equal(attachment.status, 'attached', 'the late base completion cannot reset the row');
  assert.equal(attachment.providerOrdinal, 11);
  // Draft.markReady itself remains the legacy local transition for non-draft queue callers;
  // the draft upload path above is what no longer reaches it.
});

// The REAL
// index.html `_terminalSubmitStagedAttachments` and runtime-12-b gate/hold/retry helpers in a vm
// sandbox with the REAL Draft module, a controllable clock and a manual timer queue.
const heldHelperNames = [
  '_terminalHeldMachineName', '_terminalOwnerMachineUnreachable', '_terminalOwnerMachineRowUnreachable',
  '_terminalFrameReceiptEpoch', '_terminalAttachmentSubmitGate',
  '_terminalHoldRemoteSubmission', '_terminalOwnHeldLoop', '_terminalReleaseHeldEpisode',
  '_terminalHeldIssueRetries', '_terminalHeldFinalFailure', '_terminalRenderHeldNotice',
  '_terminalDismissHeldWaitToast',
  '_terminalHeldRetryAll', '_terminalHeldSendWithoutImages',
  // Hold entry, release decision, branch predicate.
  '_terminalRetypeHeldSubmission', '_terminalReportHeldRetype', '_terminalHeldGenerationAdvanced',
];
const heldHelperSource = heldHelperNames
  .map(name => extractFunctionSource(runtime12b, name, { kind: 'function', sourcePath: runtime12bPath }).text)
  .join('\n\n');

function makeHeldHarness() {
  const forwarded = [];
  const toasts = [];
  const renders = [];
  const beginCalls = [];
  const retryCalls = [];
  const timers = [];
  let clock = 1000;
  // Null = no link state (today's path); 'down' = owner unreachable; 'up' = reachable again.
  let relayTier = null;
  const draft = AttachmentDraft.createDraft();
  let attachment;
  const session = {
    id: 's1', _terminalAttachmentDraft: draft, meta: { machineName: 'box-b7' },
    _terminalProcessGeneration: 1,   // The hub-visible PTY generation (runtime-16.js:119-123)
  };
  const sessions = new Map([['s1', session]]);
  const FakeDate = class extends Date { static now() { return clock; } };
  const draftProxy = Object.assign({}, AttachmentDraft, {
    beginSubmission: (...args) => { beginCalls.push(args); return AttachmentDraft.beginSubmission(...args); },
  });
  const context = {
    console, Number, String, Math, Array, Set, Map, Object, Promise, JSON,
    Date: FakeDate,
    state: { sessions, activeTab: 's1', token: 'tok' },
    isSessionVisibleInSplit() { return false; },
    toast(message, opts) { toasts.push({ message, opts }); },
    send(message) {},
    setTimeout(fn, ms) { timers.push({ fn, at: clock + Number(ms || 0) }); return timers.length; },
    clearTimeout() {},
    ATTACHMENT_INPUT_QUEUE_MAX_BYTES: 2048,
    TERMINAL_SUBMIT_ATTACHMENT_WAIT_MS: 0,
    TERMINAL_ATTACHMENT_WAIT_REASON_TEXT: {},
    window: {
      TerminalAttachmentDraft: draftProxy,
      TerminalAttachmentSendFailure,
      TerminalImageSubmitGuard: { decide: () => ({ action: 'continue', armedUntil: 0 }) },
      CTM_IMAGE_SUBMIT_GUARD: true,
      _ctmSessionOwnedElsewhere: () => true,   // the session's machine is remote
      // The per-machine reachability seam the gate reads. Tests flip `relayTier`.
      CTMRelayLinkState: { tierForSession: () => (relayTier ? { tier: relayTier } : null) },
    },
    _forwardTerminalInput(id, data, opts) { forwarded.push({ id, data, opts }); },
    _terminalForwardObservedInput(id, data, opts) { forwarded.push({ id, data, opts }); },
    // index.html-internal seams the extracted submit boundary / gate call.
    _terminalAttachmentDraftState: () => draft,
    // The readiness seam `_terminalOwnHeldLoop` reads (runtime-19.js:969), as a double.
    _resumeInputReadySignal: (s) => !!(s && (((Number(s._resumeInputReadyGeneration || 0) > 0) && Number(s._resumeInputReadyGeneration) === Number(s._terminalProcessGeneration || 0)) || (s.resume && s.resume.inputReady === true))),
    _terminalRenderAttachmentDraft: (id) => { renders.push(id); },
    _terminalAttachmentOwnerHostId: () => 'host-b',
    _terminalAttachmentSameHostIds: () => [],
    _terminalRefuseUnknownOwner: () => false,
    _terminalAttachmentPromptSnapshot: () => '',
    _clientAgentTypeForSession: () => 'claude',
    _terminalSessionAcceptsImagePathPaste: () => true,
    _terminalAttachmentValidationMessage: () => 'message',
    _terminalResumeIndeterminateSubmission: async () => false,
    _terminalRaceAttachmentFreeze: async () => 'frozen',
    _terminalHandleAttachmentSubmissionDeadline: () => {},
    _terminalAttachmentMetric: () => {},
    _terminalReleaseAttachmentUploadSource: () => {},
    _terminalFetchWithRetry: async () => ({ ok: true, json: async () => ({}) }),
    _terminalDiscardFailedAttachmentsForSend: async () => [],
    _terminalAttachmentCanonicalPrompt: () => '',
    _terminalRecordSessionImageRefs: () => {},
    _terminalRetryAttachmentUpload: (sid, att, opts) => { retryCalls.push({ clientId: att.clientId, opts }); return AttachmentDraft.retryFailed(draft, att.clientId, { phase: att.attachmentId ? 'attach' : 'upload' }); },
  };
  const lifetime = require('../public/js/root-draft-lifetime').createRootDraftLifetime({
    access: { capture: () => ({}), isCurrent: () => true, registerDisposer: () => true },
    sessions, setTimeout, clearTimeout, Draft: AttachmentDraft,
  });
  session._terminalAttachmentDraftContext = lifetime.createDraft('s1', session, () => draft);
  context._terminalRootDraftLifetime = lifetime;

  const source = [
    sendFailureToastFn,
    extractFunctionSource(runtime10, '_terminalFlushAttachmentDeferredInput').text,
    extractFunctionSource(runtime10, '_terminalSettleAttachmentDeferredInput').text,
    extractFunctionSource(runtime10, '_terminalDeferAttachmentInput').text,
    beginEnterBoundarySource,
    extractFunctionSource(runtime12b, '_terminalParkedPreEnterInput').text,
    forwardEnterSource,
    extractFunctionSource(runtime12b, '_terminalDraftUploadOwnership').text,
    'var _terminalHeldDeps = new Map();',
    heldHelperSource,
    extractFunctionSource(finalizeHtml, '_terminalAwaitAttachmentsBeforeSubmit').text,
    extractFunctionSource(finalizeHtml, '_terminalSubmitStagedAttachments').text,
    'this.submit = _terminalSubmitStagedAttachments;',
  ].join('\n\n');
  vm.createContext(context);
  vm.runInContext(source, context);
  // The gate's deps object, exactly as index.html builds it (resubmit points back at submit()).
  const gateDeps = {
    renderDraft: context._terminalRenderAttachmentDraft,
    discardUnresolved: context._terminalDiscardFailedAttachmentsForSend,
    forwardEnter: (sid, data) => context._terminalForwardEnterWithDeferredInput(sid, data, 'flushed'),
    retryAttachment: (sid, att, opts) => {
      retryCalls.push({ clientId: att.clientId, opts });
      return AttachmentDraft.retryFailed(draft, att.clientId, { phase: att.attachmentId ? 'attach' : 'upload' });
    },
    resubmit: (sid, data) => context.submit(sid, data),
  };
  return {
    context, draft, session, gateDeps, forwarded, toasts, renders, beginCalls, retryCalls, timers,
    draftModule: draftProxy,
    setRelayTier(tier) { relayTier = tier; },
    // The session row's machine-directory health.
    setMachineHealth(health) { session.meta.machineHealth = health; },
    // A frame receipt (runtime-16.js:101-132); also marks the current gen ready.
    setFrameReceipt(upstream, seq, resume, inputReadyGen) {
      session._stateSyncUpstreamLineage = { socketGeneration: 1, upstream };
      session._stateSyncLastReceivedSeq = seq;
      session._terminalResumeGeneration = Number(resume || 0); session._resumeInputReadyGeneration = inputReadyGen === undefined ? session._terminalProcessGeneration : Number(inputReadyGen || 0); session.resume = { generation: session._terminalProcessGeneration, inputReady: true };
    },
    setFreeze(fn) { context._terminalRaceAttachmentFreeze = fn; },
    setGeneration(gen) { session._terminalProcessGeneration = gen; },
    setClock(value) { clock = value; },
    addAttachment(overrides) { attachment = AttachmentDraft.addUploading(draft, Object.assign({ clientId: 'a', ownerHostId: 'host-b' }, overrides || {})); return attachment; },
    get attachment() { return attachment; },
    submit(enterData = '\r') { return context.submit('s1', enterData); },
    async tick() { await new Promise(resolve => setImmediate(resolve)); },
    runOneTimer() { const t = timers.shift(); if (t) t.fn(); return !!t; },
    pendingTimers() { return timers.length; },
    async release(clientId = 'a') {
      AttachmentDraft.markReady(draft, clientId, { attachmentId: 'srv-' + clientId });
      AttachmentDraft.beginAttachment(draft, clientId);
      AttachmentDraft.markAttached(draft, clientId);
      this.runOneTimer();
      await this.tick();
    },
  };
}

test('a remote Enter holds, waits on a timer, then releases and the normal submit path runs exactly once', async () => {
  const h = makeHeldHarness();
  h.addAttachment();
  const pending = h.submit();
  await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held', 'the Enter held instead of blocking/aborting');
  assert.equal(h.draft.attachments[0].status, 'uploading', 'no upload was aborted');
  assert.equal(h.pendingTimers(), 1, 'the hold waits on a 250ms tick, it does not spin');
  assert.ok(h.toasts.some(t => t.message === 'Waiting for box-b7 — will send when the images attach'), 'the info chip names the machine');
  assert.equal(h.session._terminalAttachmentEnterBoundary, 0, 'the accepted Enter opened the boundary');
  assert.equal(h.beginCalls.length, 0, 'nothing is submitted while held');
  await h.release();
  assert.equal(await pending, true, 'the released hold runs the normal submit path to completion');
  assert.equal(h.draft.heldSubmission, null, 'a released hold is cleared');
  assert.equal(h.beginCalls.length, 1, 'exactly one submission');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'exactly one Enter reaches the PTY');
});

test('a final failure settles the first Enter boundary as aborted — text reaches the PTY, Enter never forwarded', async () => {
  const h = makeHeldHarness();
  h.addAttachment();
  h.session._terminalAttachmentDeferredInput = 'delete the backup';
  const pending = h.submit();
  await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held');
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  h.runOneTimer();
  await h.tick();
  assert.equal(await pending, false, 'a failed hold never proceeds to the submit path');
  assert.equal(h.draft.heldSubmission.phase, 'not_sent');
  assert.equal(h.session._terminalAttachmentEnterBoundary, null, 'the boundary is over');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 0, 'the Enter byte is never forwarded on a failure');
  assert.ok(h.forwarded.some(f => f.data === 'delete the backup'), 'the parked pre-Enter text reaches the PTY');
  // The active tab's inline notice owns the message, so no duplicate toast.
  assert.equal(h.toasts.filter(t => String(t.message).startsWith('Not sent')).length, 0);
});

test('a BACKGROUND tab still gets the not-sent toast, with the remote wording', async () => {
  const h = makeHeldHarness();
  h.addAttachment();
  h.context.state.activeTab = 's2';   // the owner is looking at another session
  const pending = h.submit();
  await h.tick();
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  h.runOneTimer(); await h.tick();
  assert.equal(await pending, false, 'the entry never proceeds');
  assert.ok(h.toasts.some(t => t.message === "Not sent — box-b7 didn't answer. Your text is still in the box."), 'the toast carries the remote wording');
});

test('Retry re-runs the held flow end to end and submits exactly once; a later Enter is not a no-op', async () => {
  const h = makeHeldHarness();
  h.addAttachment();
  const first = h.submit();
  await h.tick();
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  h.runOneTimer();
  await h.tick();
  await first;
  assert.equal(h.draft.heldSubmission.phase, 'not_sent', 'the first hold failed');
  const retryDeps = h.context._terminalHeldDeps.get('s1');
  assert.ok(retryDeps && typeof retryDeps.resubmit === 'function', 'the notice can reach the resubmit closure');
  assert.equal(retryDeps.enterData, '\r', 'the original Enter is saved for the retry');

  const retried = h.context._terminalHeldRetryAll('s1', retryDeps);
  await h.tick();
  assert.equal(h.retryCalls.length, 1, 'the failed image was re-issued');
  assert.equal(h.draft.attachments[0].status, 'uploading', 'retryFailed flipped it back to uploading');
  assert.equal(h.draft.heldSubmission.phase, 'held', 'the re-entered submit holds again');
  await h.release();
  await retried;
  assert.equal(h.beginCalls.length, 1, 'the Retry submitted exactly once');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'exactly one Enter after the retry');
  assert.equal(h.draft.heldSubmission, null, 'the completed hold is cleared');
  assert.equal(h.draft.attachments.length, 0, 'the submitted image left the draft');
  // A later Enter after the completed Retry is NOT swallowed as already_held: a fresh unresolved
  // image holds again (the old bug left the record armed at phase 'held' forever).
  h.addAttachment({ clientId: 'b' });
  const later = h.submit();
  await h.tick();
  assert.equal(h.draft.heldSubmission && h.draft.heldSubmission.phase, 'held', 'a later Enter holds again, never a no-op');
  await h.release('b');
  await later;
  assert.equal(h.beginCalls.length, 2, 'the second submission also ran exactly once');
});

test('Send without images on a settled boundary forwards exactly one Enter and drops only the images', async () => {
  const h = makeHeldHarness();
  h.addAttachment();
  h.session._terminalAttachmentDeferredInput = 'ship it';
  const pending = h.submit();
  await h.tick();
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'nope', retryable: false, status: 400 });
  h.runOneTimer();
  await h.tick();
  await pending;
  assert.equal(h.session._terminalAttachmentEnterBoundary, null, 'the boundary already settled');
  const before = h.forwarded.length;
  await h.context._terminalHeldSendWithoutImages('s1', h.context._terminalHeldDeps.get('s1'));
  const after = h.forwarded.slice(before);
  assert.equal(after.filter(f => f.data === '\r').length, 1, 'exactly one Enter is forwarded');
  assert.equal(h.draft.heldSubmission, null, 'the held record is dropped by the explicit discard');
  assert.equal(h.draft.attachments[0].status, 'failed', 'the image is dropped, never sent');
});

test('while the hold runs, a second Enter hits the pre-submit guard and never opens a second boundary', async () => {
  const h = makeHeldHarness();
  h.addAttachment();
  const pending = h.submit();
  await h.tick();
  assert.equal(h.session._terminalAttachmentEnterBoundary, 0, 'the first boundary is open');
  assert.ok(h.session._terminalAttachmentPreSubmitPromise, 'the hold owns the pre-submit reentrancy slot');
  // index.html's `if (s._terminalAttachmentPreSubmitPromise) return ...` swallows a second Enter:
  // the byte is never forwarded and the first boundary is never re-opened.
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 0, 'no Enter has been forwarded mid-hold');
  assert.equal(h.session._terminalAttachmentEnterBoundary, 0, 'the boundary was not re-opened');
  await h.release();
  await pending;
});

test('keystrokes typed during a hold stay parked (not lost) and flush in typed order on release', async () => {
  const h = makeHeldHarness();
  h.addAttachment();
  const pending = h.submit();
  await h.tick();
  h.context._terminalDeferAttachmentInput('s1', h.session, 'later text', 'delivery');
  assert.equal(h.session._terminalAttachmentDeferredInput, 'later text', 'mid-hold keystrokes are parked, not dropped');
  assert.equal(h.forwarded.filter(f => f.data === 'later text').length, 0, 'and not forwarded early');
  await h.release();
  await pending;
  const texts = h.forwarded.map(f => f.data);
  assert.ok(texts.includes('later text'), 'the parked keystrokes reach the PTY');
  assert.ok(texts.indexOf('\r') < texts.indexOf('later text'), 'the Enter precedes the mid-hold text');
});

// The hold ENTRY set is the draft's held-waiting set (in-flight OR retryable failure), so a
// remote session whose only upload already failed retryably before the gate ran still holds instead
// of silently dropping the image.
test('a remote Enter whose only upload already failed retryably holds instead of dropping it', async () => {
  const h = makeHeldHarness();
  h.addAttachment();
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_NETWORK', message: 'offline', retryable: true, status: 0 });
  assert.equal(h.draft.attachments[0].status, 'failed');
  assert.equal(h.draft.attachments[0].failureRetryable, true, 'the row is a retryable failure');
  const pending = h.submit();
  await h.tick();
  assert.ok(h.draft.heldSubmission, 'the retryable failure opens the hold');
  assert.equal(h.draft.heldSubmission.phase, 'held');
  assert.equal(h.draft.attachments.length, 1, 'the image is NOT discarded');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 0, 'the Enter is NOT forwarded while held');
  assert.equal(h.retryCalls.length, 1, 'the hold re-issues the retryable failure');
  assert.equal(h.draft.attachments[0].status, 'uploading', 'the retry flipped it back in flight');
  await h.release();
  assert.equal(await pending, true, 'the released hold runs the normal submit path');
  assert.equal(h.draft.heldSubmission, null, 'the completed hold is cleared');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'exactly one Enter reaches the PTY');
});

// A NON-retryable failure is deliberately NOT in the held-waiting set, so it keeps today's
// path exactly -- the gate returns non-stop, opens no hold, and re-issues nothing. (The caller's
// discard loop then drops it; the gate itself never discards.)
test('a NON-retryable failed attachment on a remote session keeps today\'s path (no hold)', async () => {
  const h = makeHeldHarness();
  h.addAttachment();
  AttachmentDraft.markFailed(h.draft, 'a', { code: 'CTM_UPLOAD_HTTP', message: 'bad request', retryable: false, status: 400 });
  assert.equal(h.draft.attachments[0].failureRetryable, false, 'the row is a non-retryable failure');
  const result = await h.context._terminalAttachmentSubmitGate('s1', h.session, h.draft, {
    guardEnabled: true, unresolved: [], deps: h.gateDeps,
  });
  assert.equal(result.stop, false, 'the gate does not stop this submit');
  assert.equal(h.draft.heldSubmission || null, null, 'a non-retryable failure NEVER opens a hold');
  assert.equal(h.retryCalls.length, 0, 'nothing is re-issued');
  assert.equal(h.draft.attachments[0].status, 'failed', 'the gate itself never changes the row');
});

// The image is already `attached`, the text
// is in the box's composer, the box stops, the owner presses Enter. The gate holds when the client
// already knows the owner machine is unreachable, and re-types the text only once a fresh
// state-sync frame proves the CLI was relaunched.
function attachRemoteImage(h) {
  h.addAttachment();
  AttachmentDraft.markReady(h.draft, 'a', { attachmentId: 'srv-a' });
  AttachmentDraft.beginAttachment(h.draft, 'a');
  AttachmentDraft.markAttached(h.draft, 'a');
  return h;
}

test('an unreachable owner with an attached image holds the Enter, which is not forwarded', async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setRelayTier('down');
  h.setGeneration(3);
  h.context._terminalAttachmentPromptSnapshot = () => 'delete the partial backup copy';
  const pending = h.submit();
  await h.tick();
  assert.ok(h.draft.heldSubmission, 'the unreachable owner opens the hold even with every image attached');
  assert.equal(h.draft.heldSubmission.phase, 'held');
  assert.equal(h.draft.heldSubmission.reason, 'machine_unreachable');
  assert.equal(h.draft.heldSubmission.processGeneration, 3, 'the hub generation is captured on the record');
  assert.equal(h.draft.heldSubmission.waitOwnerReachable, true);
  assert.equal(h.draft.heldSubmission.textSnapshot, 'delete the partial backup copy', 'the typed text is kept');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 0, 'no Enter while the owner is down');
  assert.equal(h.beginCalls.length, 0, 'nothing is submitted while held');
  assert.equal(h.draft.attachments[0].status, 'attached', 'the attached image is untouched');
  assert.equal(h.pendingTimers(), 1, 'the hold polls on its 250ms tick, it does not spin');
  h.runOneTimer(); await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held', 'still held while the owner is down');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 0, 'still no Enter');
  h.setRelayTier('up');
  h.setFrameReceipt(7, 3);   // a fresh state-sync frame has arrived
  h.runOneTimer(); await h.tick();
  assert.equal(await pending, true, 'the released hold runs the normal submit path once');
});

test('release with an ADVANCED generation re-types the text before the one Enter', async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setRelayTier('down');
  h.setGeneration(5);
  h.context._terminalAttachmentPromptSnapshot = () => 'delete the partial backup copy';
  const pending = h.submit();
  await h.tick();
  assert.equal(h.draft.heldSubmission.processGeneration, 5);
  h.setGeneration(6);   // the box hard-restarted: strictly greater
  h.setRelayTier('up'); h.setFrameReceipt(7, 4);
  h.runOneTimer(); await h.tick();
  assert.equal(await pending, true, 'the released hold runs the normal submit path once');
  const texts = h.forwarded.map(f => f.data);
  assert.ok(texts.includes('delete the partial backup copy'), 'the typed text is re-delivered to the relaunched CLI');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'exactly one Enter reaches the PTY');
  assert.ok(texts.indexOf('delete the partial backup copy') < texts.indexOf('\r'), 'the text precedes the Enter');
  assert.equal(h.beginCalls.length, 1, 'exactly one submission is begun');
});

test('release with an EQUAL generation forwards Enter only (a surviving composer is never doubled)', async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setRelayTier('down');
  h.setGeneration(5);
  h.context._terminalAttachmentPromptSnapshot = () => 'do not double type';
  const pending = h.submit();
  await h.tick();
  h.setRelayTier('up'); h.setFrameReceipt(7, 4);   // generation unchanged: the composer survived
  h.runOneTimer(); await h.tick();
  assert.equal(await pending, true);
  assert.equal(h.forwarded.filter(f => f.data === 'do not double type').length, 0, 'the text is NOT re-typed');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'exactly one Enter');
});

test('an unknown generation (0) forwards Enter only and reports the guess it refused', async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setRelayTier('down');
  h.setGeneration(0);   // the hub never saw a generation for this session
  h.context._terminalAttachmentPromptSnapshot = () => 'unknown generation';
  const pending = h.submit();
  await h.tick();
  assert.equal(h.draft.heldSubmission.processGeneration, 0, 'captured 0 = unknown');
  h.setRelayTier('up'); h.setFrameReceipt(7, 4);
  h.runOneTimer(); await h.tick();
  assert.equal(await pending, true);
  assert.equal(h.forwarded.filter(f => f.data === 'unknown generation').length, 0, 'never guess a relaunch');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'Enter only');
  const metrics = h.context.window.__ctmTerminalAttachmentMetrics || [];
  assert.ok(metrics.some(m => m.event === 'held_release_generation_unknown'), 'the refused guess is reported');
});

test('a second release cannot re-type (guarded by the episode id)', async () => {
  const h = makeHeldHarness();
  const held = { id: 'ep-9', processGeneration: 3, textSnapshot: 'once only' };
  h.setGeneration(4);
  assert.equal(h.context._terminalRetypeHeldSubmission('s1', h.session, held), true, 'the first release re-types');
  assert.equal(h.context._terminalRetypeHeldSubmission('s1', h.session, held), false, 'the second release is a no-op');
  assert.equal(h.forwarded.filter(f => f.data === 'once only').length, 1, 'the text is forwarded exactly once');
});

test("a reachable owner keeps today's path -- no hold, one Enter", async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setRelayTier('up');
  h.setGeneration(5);
  const result = await h.submit();
  assert.equal(result, true, 'the normal submit path runs');
  assert.equal(h.draft.heldSubmission || null, null, 'no hold is opened for a reachable owner');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'exactly one Enter');
});

test("a LOCAL session never holds, even when the link state says the machine is down", async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.context.window._ctmSessionOwnedElsewhere = () => false;
  h.setRelayTier('down');
  h.setGeneration(5);
  const result = await h.submit();
  assert.equal(result, true, "a local session keeps today's path");
  assert.equal(h.draft.heldSubmission || null, null, 'a local session never holds');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'exactly one Enter');
});

test('Retry after not_sent carries the kept text/id/generation and re-types it once', async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setRelayTier('down');
  h.setGeneration(5);
  h.context._terminalAttachmentPromptSnapshot = () => 'retry keeps the text';
  const first = h.submit();
  await h.tick();
  assert.equal(h.draft.heldSubmission.processGeneration, 5);
  // The draft module is `require`d (real Date) while the extracted runtime reads this harness's
  // clock, so the record's deadlineAt is real wall-clock: read the harness clock past it by hand.
  h.setClock(5000);
  h.draft.heldSubmission.deadlineAt = 4999;
  h.runOneTimer(); await h.tick();
  assert.equal(await first, false, 'the expired hold does not run the normal path');
  assert.equal(h.draft.heldSubmission.phase, 'not_sent');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 0, 'nothing was sent');
  // the box comes back, so the composer snapshot is now EMPTY -- the Retry must still have the text
  h.context._terminalAttachmentPromptSnapshot = () => '';
  h.setGeneration(6);
  const retried = h.context._terminalHeldRetryAll('s1', h.gateDeps);
  await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held', 'the Retry re-arms the hold');
  assert.equal(h.draft.heldSubmission.textSnapshot, 'retry keeps the text', 'the kept text survives the Retry');
  assert.equal(h.draft.heldSubmission.processGeneration, 5, 'and the generation the text was last placed at');
  h.setRelayTier('up'); h.setFrameReceipt(9, 5);
  h.runOneTimer(); await h.tick();
  await retried;
  const texts = h.forwarded.map(f => f.data);
  assert.ok(texts.includes('retry keeps the text'), 'the text is delivered on the Retry release');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'exactly one Enter');
  assert.equal(h.beginCalls.length, 1, 'exactly one submission is begun');
});

// The forwarder refuses a release on the hub's
// machine-registry health (lib/remote-session-forward.js:544, 503 machine_unreachable). A
// release reads `processGeneration` (runtime-16.js:119-121) before its frame, typing into a relaunched CLI.
test('the release waits for the row AND a fresh frame, then re-types once', async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setMachineHealth('unreachable'); h.setGeneration(5);
  h.context._terminalAttachmentPromptSnapshot = () => 'wait for the frame';
  const pending = h.submit();
  await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held', 'the machine row alone opens the hold');
  h.setGeneration(6);            // the box relaunched the CLI
  h.setMachineHealth('reachable');   // ...and its row agrees again
  h.runOneTimer(); await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held', 'no frame yet: the hub generation is stale');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 0, 'nothing is sent on a stale generation');
  h.setFrameReceipt(0, 0, 2);    // the fresh ATTACH frame arrives (no state-sync seq at all)
  h.runOneTimer(); await h.tick();
  assert.equal(await pending, true, 'the release waits for the frame, then fires');
  const texts = h.forwarded.map(f => f.data);
  assert.ok(texts.includes('wait for the frame'), 'the advanced generation re-types after the frame');
  assert.ok(texts.indexOf('wait for the frame') < texts.indexOf('\r'), 'the text precedes the Enter');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'exactly one Enter');
});

test('an equal generation after the fresh frame forwards Enter only', async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setRelayTier('down'); h.setGeneration(5);
  h.context._terminalAttachmentPromptSnapshot = () => 'no double type';
  const pending = h.submit();
  await h.tick();
  h.setRelayTier('up'); h.setFrameReceipt(7, 4);   // a frame, but the composer survived
  h.runOneTimer(); await h.tick();
  assert.equal(await pending, true);
  assert.equal(h.forwarded.filter(f => f.data === 'no double type').length, 0, 'the text is not re-typed');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'Enter only');
});

test('a machine_unreachable refusal of a release re-holds the same episode', async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setRelayTier('down'); h.setGeneration(5);
  h.context._terminalAttachmentPromptSnapshot = () => 're-hold keeps the text';
  const pending = h.submit();
  await h.tick();
  const held0 = h.draft.heldSubmission;
  const metrics = []; h.context._terminalAttachmentMetric = (id, event, details) => metrics.push({ event, details });   // capture the catch's metric
  h.setGeneration(6); h.setRelayTier('up'); h.setFrameReceipt(7, 4);
  // The forwarder refuses the freeze POST with 503 machine_unreachable (lib/remote-session-forward.js:544);
  // a NON-empty message is the production shape, so the fix must read the TYPED code, not the message text.
  let rejectFreeze;
  h.setFreeze(() => new Promise((res, rej) => { rejectFreeze = rej; }));
  h.runOneTimer(); await h.tick();   // release: retype + resubmit queue the submit, which is now awaiting the freeze
  h.context._terminalDeferAttachmentInput('s1', h.session, 'ZZ', 'lock');   // keys typed during the refused freeze
  rejectFreeze(Object.assign(new Error('Machine box-b7 is unreachable'), { status: 503 }));
  await h.tick();
  assert.equal(await pending, false, 'the refused release does not complete');
  assert.equal(h.draft.heldSubmission.phase, 'held', 'the episode is back to held, never abandoned');
  assert.equal(h.draft.heldSubmission.id, held0.id, 'same episode id');
  assert.equal(h.draft.heldSubmission.textSnapshot, 're-hold keeps the text', 'same text');
  assert.equal(h.draft.heldSubmission.processGeneration, 5, 'same captured generation');
  assert.equal(h.draft.heldSubmission.deadlineAt, held0.deadlineAt, 'the re-hold never extends the deadline');
  assert.equal(h.draft.submission, null, 'the refused submission is unwound');
  assert.equal(h.draft.attachments[0].status, 'attached', 'the image is kept');
  assert.equal(h.toasts.filter(t => String(t.message).startsWith('Not sent')).length, 0, 'a re-hold is not a failure notice');
  assert.equal(h.toasts.filter(t => String(t.message).startsWith('Image attachment failed')).length, 0, 'and never the failure toast');
  assert.equal(h.draft.attachments[0].sendFailure, undefined, 'a re-hold records no send failure at all');
  assert.equal(h.toasts.filter(t => t.opts && String(t.opts.key || '').indexOf('terminal-image-send:') === 0).length, 0, 'nor a send-failure notice');
  assert.equal(metrics.filter(m => m.event === 'submission_blocked').length, 0, 'no submission_blocked metric on a re-hold');
  assert.equal(metrics.filter(m => m.event === 'held_release_reheld').length, 1, 'the re-hold is reported once');
  assert.equal(h.forwarded.filter(f => f.data === 'ZZ').length, 0, 'keys typed during the refused freeze stay parked, not flushed early');
  h.setFreeze(async () => 'frozen');
  h.setFrameReceipt(8, 5);   // a NEWER frame: the refusal acted on a stale one
  h.runOneTimer(); await h.tick(); await h.tick();
  assert.equal(h.draft.heldSubmission, null, 'the later release completes');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 1, 'exactly one Enter is ever sent');
  assert.equal(h.forwarded.filter(f => f.data === 're-hold keeps the text').length, 1, 'the text is delivered exactly once');
  assert.equal(h.forwarded.filter(f => f.data === 'ZZ').length, 1, 'the parked keys land exactly once with the later release');
});

test('a re-hold past the ORIGINAL deadline still ends as not_sent', async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setRelayTier('down'); h.setGeneration(5);
  const pending = h.submit();
  await h.tick();
  const held0 = h.draft.heldSubmission;
  h.setGeneration(6); h.setRelayTier('up'); h.setFrameReceipt(7, 4);
  h.setFreeze(async () => { throw Object.assign(new Error(''), { status: 503 }); });
  h.runOneTimer(); await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'held');
  assert.equal(h.draft.heldSubmission.deadlineAt, held0.deadlineAt, 'the re-hold kept the original deadline');
  h.setClock(5000); h.draft.heldSubmission.deadlineAt = 4999;
  h.runOneTimer(); await h.tick();
  assert.equal(h.draft.heldSubmission.phase, 'not_sent', 'the original deadline still ends the episode');
  assert.equal(h.forwarded.filter(f => f.data === '\r').length, 0, 'nothing is sent');
  // 's1' is the active tab here too, so the toast stays away (see the case above).
  assert.equal(h.toasts.filter(t => String(t.message).startsWith('Not sent')).length, 0);
  assert.equal(await pending, false);
});
