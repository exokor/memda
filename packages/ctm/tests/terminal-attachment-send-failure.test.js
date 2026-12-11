'use strict';

// One send-outcome field on a draft attachment, rendered by BOTH the chip and one keyed toast, and
// cleared by the same events. The field itself lives in `public/js/terminal-attachment-send-failure.js`
// (module unit coverage at the top of this file); the TRANSITIONS belong to the callers -- the
// index.html submit path and runtime-12-b's server draft-state push -- so the last test here drives the
// REAL extracted `_terminalSubmitStagedAttachments` rather than re-implementing its branches.
//
// The two renderings are read from the REAL code: `Draft` is the shipped module, and the sync helper /
// chip text / chip kind helpers are extracted from the composed client source (index.html's inline
// script plus the runtime-*.js modules, the same way the page loads them). Nothing here is a
// hand-copied string table.
//
// Every fixture is synthetic: the machine name is the placeholder "Example box", the attachment bytes
// are generated, and the session ids come from the local helpers below. No captured session data.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Draft = require('../public/js/terminal-attachment-draft');
const SendFailure = require('../public/js/terminal-attachment-send-failure');
const CTMUploader = require('../public/js/ctm-uploader');
const { sendFailureLine, SEND_FAILURE_TOAST_KEY_PREFIX } = CTMUploader;
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const dashboardSource = readDashboardClientSource(root);
const syncSource = extractFunctionSource(dashboardSource, '_terminalSyncImageSendFailureToast').text;
const chipTextSource = extractFunctionSource(dashboardSource, '_terminalAttachmentStatusText').text;
const chipKindSource = extractFunctionSource(dashboardSource, '_terminalAttachmentStatusKind').text;

const SESSION_ID = 's1';
const SEND_KEY = SEND_FAILURE_TOAST_KEY_PREFIX + SESSION_ID;
const DEADLINE_KEY = 'terminal-attachment-submission-deadline';
const MACHINE = 'Example box';
const LINE_503 = sendFailureLine({ code: 'machine_unreachable', status: 503 }, { machineName: MACHINE });
const LINE_0 = sendFailureLine({ status: 0 }, {});
// The line the widget falls back to when the recorder stored none: the unnamed retryable wording.
const LINE_FALLBACK = sendFailureLine({}, { machineName: MACHINE });

// ---------------------------------------------------------------------------------------------
// The module on its own: one field, set on the listed attachments, cleared in one place.
// ---------------------------------------------------------------------------------------------

function moduleDraft() {
  const draft = Draft.createDraft();
  return draft;
}

test('record stamps exactly the listed attachments and bumps the revision once', () => {
  const draft = moduleDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  Draft.addUploading(draft, { clientId: 'b', ownerHostId: 'host-b' });
  Draft.addUploading(draft, { clientId: 'c', ownerHostId: 'host-b' });
  const before = draft.revision;
  const ok = SendFailure.record(draft, ['a', 'c'], { line: LINE_503, code: 'machine_unreachable', machineName: MACHINE });
  assert.equal(ok, true);
  assert.equal(draft.revision, before + 1, 'one revision bump for the whole write');
  assert.equal(draft.attachments[0].sendFailure.line, LINE_503);
  assert.equal(draft.attachments[2].sendFailure.line, LINE_503);
  assert.equal(draft.attachments[0].sendFailure.machineName, MACHINE);
  assert.equal(draft.attachments[0].sendFailure.code, 'machine_unreachable');
  assert.equal(typeof draft.attachments[0].sendFailure.at, 'number', 'the write is stamped');
  assert.equal(draft.attachments[1].sendFailure, undefined, 'an id not listed is untouched');
  assert.equal(SendFailure.has(draft), true);
  assert.equal(SendFailure.first(draft), draft.attachments[0], 'first() is the first carrying attachment');
});

test('record is idempotent on the ids and clear reports whether anything changed', () => {
  const draft = moduleDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  assert.equal(SendFailure.has(draft), false);
  assert.equal(SendFailure.first(draft), null, 'nothing to report on a clean draft');
  assert.equal(SendFailure.clear(draft), false, 'clearing a clean draft changes nothing');
  const clean = draft.revision;
  SendFailure.record(draft, ['a', 'a', 'missing'], { line: LINE_0 });
  assert.equal(draft.revision, clean + 1, 'a repeated id is still one bump');
  assert.equal(draft.attachments.length, 1, 'a missing id never creates a row');
  const marked = draft.revision;
  assert.equal(SendFailure.clear(draft), true, 'the clear reports the change');
  assert.equal(draft.revision, marked + 1);
  assert.equal(SendFailure.has(draft), false);
  assert.equal(SendFailure.clear(draft), false, 'a second clear is a no-op');
  assert.equal(draft.revision, marked + 1, 'and does not bump again');
});

test('record tolerates a shapeless draft and a missing id list instead of throwing', () => {
  assert.equal(SendFailure.record(null, ['a'], {}), false);
  assert.equal(SendFailure.clear(null), false);
  assert.equal(SendFailure.has(null), false);
  assert.equal(SendFailure.first(null), null);
  const draft = moduleDraft();
  SendFailure.record(draft, null, {});
  SendFailure.record(draft, 'not-an-array', {});
  assert.equal(draft.attachments.length, 0);
  assert.equal(SendFailure.has(draft), false);
});

test('record stores an empty line as an empty field, never a placeholder', () => {
  const draft = moduleDraft();
  Draft.addUploading(draft, { clientId: 'a', ownerHostId: 'host-b' });
  SendFailure.record(draft, ['a'], { line: '', code: '', machineName: '' });
  const failure = draft.attachments[0].sendFailure;
  assert.ok(failure, 'the field is still set');
  assert.equal(failure.line, '', 'the empty line is stored as-is; the widgets own the fallback');
  assert.equal(SendFailure.has(draft), true, 'an empty line is still a failure');
});

// ---------------------------------------------------------------------------------------------
// The two renderings, driven the way the callers drive them.
// ---------------------------------------------------------------------------------------------

// The keyed-toast contract the sync helper relies on: `toast()` with `replace !== false` re-renders
// under the key, and `clearToastByKey()` drops it.
function toastDouble() {
  const live = new Map();
  const calls = [];
  return {
    live,
    calls,
    toast(message, opts) {
      const options = opts || {};
      calls.push({ message, opts: options });
      const key = options.key ? String(options.key) : null;
      if (key) {
        if (options.replace !== false) live.delete(key);
        live.set(key, String(message));
      }
      return key;
    },
    clearToastByKey(key) { live.delete(String(key)); },
  };
}

function makeHarness() {
  const t = toastDouble();
  const context = {
    console, Number, String, Math, Array, Set, Map, Object, Promise, JSON, Date, Error,
    toast: t.toast,
    clearToastByKey: t.clearToastByKey,
    window: {
      TerminalAttachmentDraft: Draft, TerminalAttachmentSendFailure: SendFailure, CTMUploader,
      CTM_IMAGE_OPTIMISTIC_ACK: true,
    },
  };
  vm.createContext(context);
  vm.runInContext([syncSource, chipTextSource, chipKindSource].join('\n\n'), context);
  const draft = Draft.createDraft();
  // "Example box" is the remote owner of every attachment: the session that holds the draft.
  const sync = () => context._terminalSyncImageSendFailureToast(SESSION_ID, draft);
  return { context, draft, t, sync };
}

function attach(draft, clientId) {
  Draft.addUploading(draft, { clientId, ownerHostId: 'host-b' });
  Draft.markReady(draft, clientId, { attachmentId: 'srv-' + clientId });
  Draft.beginAttachment(draft, clientId);
  Draft.markAttached(draft, clientId);
  return draft.attachments.find(a => a.clientId === clientId);
}

let submissionSeq = 0;
function beginSubmission(draft) {
  submissionSeq += 1;
  return Draft.beginSubmission(draft, {
    id: 'sub_' + submissionSeq,
    textSnapshot: 'synthetic prompt',
    ownerHostId: 'host-b',
    sameHostIds: [],
    now: Date.now(),
    deadlineAt: Date.now() + 60000,
    supported: true,
    provider: 'claude',
  });
}

// index.html's start-of-attempt transition: the withdrawal happens in the caller, right after
// `beginSubmission` answers ok, and never inside the draft module.
function startSend(draft, sync) {
  const started = beginSubmission(draft);
  if (started.ok) {
    SendFailure.clear(draft);
    draft.attachments.forEach(a => { a._displayAttached = true; });
    if (sync) sync();
  }
  return started;
}

// index.html's catch: the ids are captured BEFORE `failSubmission` unwinds, and only an 'aborted'
// outcome records -- a re-hold clears, and the after-Enter 'indeterminate' path stays on its own toast.
function failSend(draft, sync, error, line) {
  const started = beginSubmission(draft);
  assert.equal(started.ok, true, 'the submission started');
  const ids = started.submission.attachmentIds.slice();
  const outcome = Draft.failSubmission(draft, error, line);
  if (outcome === 'aborted') SendFailure.record(draft, ids, { line, code: error && error.code, machineName: error && error.machineName });
  else if (outcome === 'reheld') SendFailure.clear(draft);
  sync();
  return outcome;
}

function failedAttachments(draft) {
  return draft.attachments.filter(attachment => attachment && attachment.sendFailure);
}

// The two renderings, read from the real code. `chip()` is what the tray paints.
function chip(h, attachment) { return h.context._terminalAttachmentStatusText(attachment); }
function toastPresent(h) { return h.t.live.has(SEND_KEY); }

function assertAgreement(h, label) {
  const failed = failedAttachments(h.draft);
  for (const attachment of h.draft.attachments) {
    if (!attachment || !attachment.sendFailure) continue;
    assert.notEqual(chip(h, attachment), 'Attached ✓', `${label}: a failed chip never renders ✓`);
    assert.equal(chip(h, attachment), 'Not sent', `${label}: the chip says Not sent`);
    assert.equal(h.context._terminalAttachmentStatusKind(attachment), 'error', `${label}: the chip reads as an error`);
  }
  // The toast is DERIVED from the field, so the two can never disagree.
  assert.equal(toastPresent(h), failed.length > 0, `${label}: toast present iff some attachment failed`);
  if (failed.length) {
    assert.equal(h.t.live.get(SEND_KEY), failed[0].sendFailure.line || LINE_FALLBACK, `${label}: the toast carries the line`);
  }
  return failed.length;
}

test('a pre-Enter 503 machine_unreachable refusal marks every chip Not sent, never ✓', () => {
  const h = makeHarness();
  attach(h.draft, 'a');
  attach(h.draft, 'b');
  h.draft.attachments.forEach(a => { a._displayAttached = true; });   // the optimistic ack was showing
  const outcome = failSend(h.draft, h.sync, { code: 'machine_unreachable', status: 503 }, LINE_503);
  assert.equal(outcome, 'aborted');
  assert.equal(failedAttachments(h.draft).length, 2, 'every attachment of the submission carries the failure');
  assert.equal(assertAgreement(h, 'pre-Enter refusal'), 2);
  assert.equal(h.t.live.get(SEND_KEY), LINE_503);
  assert.match(LINE_503, /press Enter to try again/, 'the line tells the owner to press Enter');
  assert.ok(!/paste it again/i.test(LINE_503));
  assert.ok(!/CTM_|machine_unreachable/.test(LINE_503), 'the line never carries a code');
  assert.equal(h.t.calls[0].opts.key, SEND_KEY);
  assert.equal(h.t.calls[0].opts.replace, true);
});

test('three consecutive failed Enters leave exactly one toast', () => {
  const h = makeHarness();
  attach(h.draft, 'a');
  for (let i = 0; i < 3; i += 1) {
    failSend(h.draft, h.sync, { code: 'machine_unreachable', status: 503 }, LINE_503);
    assert.equal(h.draft.submission, null, 'the refusal unwinds the submission so Enter can be pressed again');
    Draft.markAttached(h.draft, 'a');   // the app's per-status restore path (pre-submission status was attached)
  }
  assert.equal([...h.t.live.keys()].filter(key => key === SEND_KEY).length, 1, 'one toast per session');
  assert.equal(h.t.live.size, 1, 'nothing else is left on screen');
});

test('the next Enter clears the toast; a successful send leaves none', () => {
  const h = makeHarness();
  attach(h.draft, 'a');
  failSend(h.draft, h.sync, { code: 'machine_unreachable', status: 503 }, LINE_503);
  assert.equal(toastPresent(h), true);
  // The next Enter is a new attempt: the caller withdraws the failure before the freeze.
  const started = startSend(h.draft, h.sync);
  assert.equal(started.ok, true);
  assert.equal(failedAttachments(h.draft).length, 0, 'the failure is withdrawn');
  assert.equal(toastPresent(h), false, 'and so is its toast');
  assert.equal(chip(h, h.draft.attachments[0]), 'Delivering…', 'the chip left Not sent for the new attempt');
  Draft.completeSubmission(h.draft);
  h.sync();
  assertAgreement(h, 'next-Enter withdraw');
  assert.equal(h.draft.attachments.length, 0, 'the submitted row is retired');
  assert.equal(h.t.live.size, 0, 'a confirmed send leaves nothing claiming a failure');
});

test('reheld and indeterminate outcomes never set sendFailure', () => {
  const held = makeHarness();
  attach(held.draft, 'a');
  beginSubmission(held.draft);
  held.draft.heldSubmission = {
    id: 'held_1', phase: 'releasing', waitOwnerReachable: true, deadlineAt: 0,
    releaseGuardUntil: Date.now() + 60000, attachmentIds: ['a'], textSnapshot: 'synthetic',
  };
  held.draft._heldResume = () => { held.resumed = true; };
  const reheld = Draft.failSubmission(held.draft, { code: 'machine_unreachable', status: 503 }, LINE_503);
  if (reheld === 'reheld') SendFailure.clear(held.draft);   // the caller's re-hold branch
  held.sync();
  assert.equal(reheld, 'reheld');
  assert.equal(held.resumed, true, 'the re-hold re-arms its own release');
  assert.equal(failedAttachments(held.draft).length, 0, 'a re-hold is not a send failure');
  assert.equal(toastPresent(held), false);
  assert.equal(held.draft.heldSubmission.phase, 'held');

  const unknown = makeHarness();
  attach(unknown.draft, 'a');
  beginSubmission(unknown.draft);
  Draft.markEnterSent(unknown.draft);
  const outcome = Draft.failSubmission(unknown.draft, { status: 503 }, LINE_503);
  unknown.sync();
  assert.equal(outcome, 'indeterminate');
  assert.equal(failedAttachments(unknown.draft).length, 0, 'the after-Enter path stays on its own toast');
  assert.equal(toastPresent(unknown), false);
  assert.equal(unknown.draft.submission.phase, 'indeterminate');
});

test('abortSubmission deletes the optimistic _displayAttached', () => {
  const h = makeHarness();
  const attachment = attach(h.draft, 'a');
  attachment._displayAttached = true;
  failSend(h.draft, h.sync, { status: 503 }, LINE_0);
  assert.equal(attachment._displayAttached, undefined, 'no optimistic ack survives the abort');
  assert.equal(attachment.status, 'attached', 'the bytes stay attached on the client');
});

test('removing the last Not-sent chip clears its toast', () => {
  const h = makeHarness();
  attach(h.draft, 'a');
  attach(h.draft, 'b');
  failSend(h.draft, h.sync, { code: 'machine_unreachable', status: 503 }, LINE_503);
  assert.equal(toastPresent(h), true);
  assert.equal(Draft.removeAttachment(h.draft, 'a'), true);
  h.sync();
  assert.equal(toastPresent(h), true, 'one failed chip remains, so the notice stays');
  assert.equal(Draft.removeAttachment(h.draft, 'b'), true);
  h.sync();
  assert.equal(failedAttachments(h.draft).length, 0);
  assert.equal(toastPresent(h), false, 'the last removal withdraws the notice');
});

test('the same success events clear the stale deadline notice', () => {
  const h = makeHarness();
  attach(h.draft, 'a');
  // A deadline notice is a DIFFERENT notice (its own key): a send failure does not clear it, the
  // next attempt does.
  h.t.toast('Image will send when CTM answers', { type: 'warning', duration: 4000, key: DEADLINE_KEY });
  assert.equal(h.t.live.has(DEADLINE_KEY), true);
  failSend(h.draft, h.sync, { code: 'machine_unreachable', status: 503 }, LINE_503);
  assert.equal(h.t.live.has(DEADLINE_KEY), true, 'the failure notice does not silently drop the deadline notice');
  assert.equal(h.t.live.has(SEND_KEY), true);
  // The next attempt (startSubmission) withdraws both.
  const started = startSend(h.draft, h.sync);
  assert.equal(started.ok, true);
  assert.equal(h.t.live.has(DEADLINE_KEY), false, 'a new attempt clears the deadline notice');
  assert.equal(h.t.live.size, 0);
  // And the confirming send leaves nothing behind either.
  h.t.toast('Image will send when CTM answers', { type: 'warning', duration: 4000, key: DEADLINE_KEY });
  Draft.completeSubmission(h.draft);
  h.sync();
  assert.equal(h.t.live.has(DEADLINE_KEY), false, 'the confirming send clears it too');
  assert.equal(h.t.live.size, 0);
});

// ---------------------------------------------------------------------------------------------
// The empty-line shape: a recorder that has no line must still paint the chip and raise the notice,
// and the two must show the SAME text (the chip's inline reason and the toast are one derivation).
// ---------------------------------------------------------------------------------------------

test('an attachment carrying a failure with an empty line still says Not sent and raises one toast', () => {
  const h = makeHarness();
  const attachment = attach(h.draft, 'a');
  SendFailure.record(h.draft, ['a'], { line: '', code: '', machineName: MACHINE });
  assert.equal(h.sync(), true, 'the toast helper reports the notice it raised');
  assert.equal(chip(h, attachment), 'Not sent', 'the chip never reads as a success');
  assert.equal(h.context._terminalAttachmentStatusKind(attachment), 'error');
  assert.equal([...h.t.live.keys()].length, 1, 'exactly one notice is live');
  assert.equal(h.t.live.get(SEND_KEY), LINE_FALLBACK, 'the notice falls back to the unnamed retryable line');
  assert.ok(LINE_FALLBACK && LINE_FALLBACK.length > 0, 'the fallback is never the empty string');
  // The chip's own inline reason is the same derivation, so the two renderings can never disagree.
  const inline = attachment.sendFailure.line || (CTMUploader.sendFailureLine({}, { machineName: attachment.sendFailure.machineName }) || '');
  assert.equal(inline, h.t.live.get(SEND_KEY), 'the inline reason and the toast carry the same text');
  assert.match(LINE_FALLBACK, /press Enter to try again/);
});

// ---------------------------------------------------------------------------------------------
// The call sites are the contract: they may not drift from the transitions these tests drive.
// ---------------------------------------------------------------------------------------------

test('the shipped call sites keep the module transitions (no re-implementation drift)', () => {
  const runtime12b = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-12-b.js'), 'utf8');
  const draftState = extractFunctionSource(runtime12b, 'onTerminalImageDraftState', { kind: 'function', sourcePath: path.join(root, 'public', 'js', 'terminal', 'runtime-12-b.js') }).text;
  const adopt = extractFunctionSource(runtime12b, '_terminalAdoptServerMetadata', { kind: 'function', sourcePath: path.join(root, 'public', 'js', 'terminal', 'runtime-12-b.js') }).text;
  assert.match(draftState, /TerminalAttachmentSendFailure\.clear\(draft\)/,
    'the server draft-state push withdraws the failure it just confirmed');
  assert.match(adopt, /TerminalAttachmentSendFailure\.clear\(draft\)/,
    'an adopted submitted snapshot withdraws it too');
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  assert.match(html, /TerminalAttachmentSendFailure\.record\(draft, submissionIds,/,
    'the aborted send path records the failure on the submission it captured');
  assert.match(html, /TerminalAttachmentSendFailure\.clear\(draft\); _terminalRenderAttachmentDraft\(id\);/,
    'a new attempt and a confirmed send both clear');
});

// ---------------------------------------------------------------------------------------------
// A seeded, randomized sequence of 200 events over one draft. After EVERY step the
// two renderings must agree: no ✓ while a sendFailure is set, and a live send toast iff some
// attachment carries a sendFailure.
// ---------------------------------------------------------------------------------------------

const EVENTS = ['fail-503', 'fail-0', 'reheld', 'indeterminate', 'start', 'complete', 'remove', 'server-submitted'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A canonical, valid lifecycle snapshot for the "server pushed the row to submitted" event.
function submittedSnapshot(attachment) {
  return {
    attachmentId: String(attachment.attachmentId || 'srv-a'),
    sessionId: SESSION_ID,
    clientRequestId: 'req-' + attachment.clientId,
    ownerHostId: 'host-b',
    state: 'submitted',
    stateVersion: Number(attachment.stateVersion || 0) + 1,
    revision: 1,
    ordinal: 0,
    mode: 'path',
    deliveryConfirmed: true,
    editable: false,
    providerOrdinal: null,
    deliveryAttemptId: '', submittedInputId: 'sub_meta', etag: 'etag-1', provider: 'claude',
    providerLabel: 'Image', deliveryConfirmedAt: '', stateReason: '', mimeType: 'image/png',
    previewUrl: '/api/x.png', createdAt: '', updatedAt: '',
  };
}

let attachSeq = 0;
function attachNext(draft) {
  attachSeq += 1;
  return attach(draft, 'x' + attachSeq);
}

function stepEvent(h, event, seq) {
  // Every event starts from a settled draft: no half-open submission from the previous step.
  if (h.draft.submission) Draft.completeSubmission(h.draft);
  if (h.draft.heldSubmission) Draft.clearHeldSubmission(h.draft);
  while (h.draft.attachments.length < 2) attachNext(h.draft);
  const ids = h.draft.attachments.map(a => a.clientId);
  switch (event) {
    case 'start':
      startSend(h.draft, null);
      break;
    case 'complete':
      startSend(h.draft, null);
      Draft.completeSubmission(h.draft);
      break;
    case 'fail-503':
      failSend(h.draft, h.sync, { code: 'machine_unreachable', status: 503 }, LINE_503);
      break;
    case 'fail-0':
      failSend(h.draft, h.sync, { status: 0 }, LINE_0);
      break;
    case 'reheld': {
      startSend(h.draft, null);
      h.draft.heldSubmission = {
        id: 'held_' + seq, phase: 'releasing', waitOwnerReachable: true, deadlineAt: 0,
        releaseGuardUntil: Date.now() + 60000, attachmentIds: ids, textSnapshot: '',
      };
      h.draft._heldResume = () => {};
      const outcome = Draft.failSubmission(h.draft, { code: 'machine_unreachable', status: 503 }, LINE_503);
      assert.equal(outcome, 'reheld', 'the episode re-holds');
      SendFailure.clear(h.draft);   // the caller's re-hold branch
      break;
    }
    case 'indeterminate': {
      startSend(h.draft, null);
      Draft.markEnterSent(h.draft);
      const outcome = Draft.failSubmission(h.draft, { status: 503 }, LINE_503);
      assert.equal(outcome, 'indeterminate');
      break;
    }
    case 'remove': {
      // Make sure there is something to remove; a failure marks the whole submission at once.
      if (!failedAttachments(h.draft).length) {
        failSend(h.draft, h.sync, { code: 'machine_unreachable', status: 503 }, LINE_503);
      }
      Draft.removeAttachment(h.draft, h.draft.attachments[0].clientId);
      break;
    }
    case 'server-submitted': {
      // A row already carrying a failure that the server then confirms.
      if (!failedAttachments(h.draft).length) {
        failSend(h.draft, h.sync, { code: 'machine_unreachable', status: 503 }, LINE_503);
      }
      const target = h.draft.attachments.find(a => a.sendFailure) || h.draft.attachments[0];
      Draft.adoptServerSnapshot(h.draft, target.clientId, submittedSnapshot(target), null, null);
      SendFailure.clear(h.draft);   // runtime-12-b's push branch: a confirmed row withdraws the failure
      break;
    }
    default: throw new Error('unknown event ' + event);
  }
  h.sync();
}

test('200 seeded random events always keep the chip and the toast in agreement', () => {
  const h = makeHarness();
  attach(h.draft, 'a');
  attach(h.draft, 'b');
  const rand = mulberry32(0x5eed1234);
  const seen = new Set();
  for (let step = 0; step < 200; step += 1) {
    const event = EVENTS[Math.floor(rand() * EVENTS.length)];
    seen.add(event);
    stepEvent(h, event, step);
    assertAgreement(h, `step ${step} (${event})`);
  }
  assert.equal(seen.size, EVENTS.length, 'the sequence exercised every event kind');
});

test('a second seed reaches the same agreement', () => {
  const h = makeHarness();
  attach(h.draft, 'a');
  attach(h.draft, 'b');
  const rand = mulberry32(0xC0FFEE01);
  for (let step = 0; step < 200; step += 1) {
    const event = EVENTS[Math.floor(rand() * EVENTS.length)];
    stepEvent(h, event, 1000 + step);
    assertAgreement(h, `seed2 step ${step} (${event})`);
  }
});

// ---------------------------------------------------------------------------------------------
// The REAL submit path (index.html + runtime-12-b helpers) on a held episode: a non-reholdable
// refusal is the case the old unkeyed "Image attachment failed: ..." toast covered. It must now
// abandon the send, record ONE failure field, and raise exactly one keyed notice.
// ---------------------------------------------------------------------------------------------

const runtime10Path = path.join(root, 'public', 'js', 'terminal', 'runtime-10.js');
const runtime10 = fs.readFileSync(runtime10Path, 'utf8');
const runtime12bPath = path.join(root, 'public', 'js', 'terminal', 'runtime-12-b.js');
const runtime12b = fs.readFileSync(runtime12bPath, 'utf8');
const beginEnterBoundarySource = extractFunctionSource(runtime12b, '_terminalBeginAttachmentEnterBoundary', { kind: 'function', sourcePath: runtime12bPath }).text;
const forwardEnterSource = extractFunctionSource(runtime12b, '_terminalForwardEnterWithDeferredInput', { kind: 'function', sourcePath: runtime12bPath }).text;
const finalizeHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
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
  // The keyed-toast contract the send-failure notice relies on: a keyed repeat replaces in place,
  // and clearToastByKey drops it. `toasts` keeps every call for shape assertions.
  const liveToasts = new Map();
  const renders = [];
  const beginCalls = [];
  const retryCalls = [];
  const timers = [];
  let clock = 1000;
  // Null = no link state (today's path); 'down' = owner unreachable; 'up' = reachable again.
  let relayTier = null;
  const draft = Draft.createDraft();
  let attachment;
  const session = {
    id: 's1', _terminalAttachmentDraft: draft, meta: { machineName: 'box-b7' },
    _terminalProcessGeneration: 1,   // The hub-visible PTY generation (runtime-16.js:119-123)
  };
  const sessions = new Map([['s1', session]]);
  const FakeDate = class extends Date { static now() { return clock; } };
  const draftProxy = Object.assign({}, Draft, {
    beginSubmission: (...args) => { beginCalls.push(args); return Draft.beginSubmission(...args); },
  });
  const context = {
    console, Number, String, Math, Array, Set, Map, Object, Promise, JSON,
    Date: FakeDate,
    state: { sessions, activeTab: 's1', token: 'tok' },
    isSessionVisibleInSplit() { return false; },
    toast(message, opts) {
      toasts.push({ message, opts });
      const key = opts && opts.key ? String(opts.key) : null;
      if (!key) return;
      if (!opts || opts.replace !== false) liveToasts.delete(key);
      liveToasts.set(key, String(message));
    },
    clearToastByKey(key) { liveToasts.delete(String(key)); },
    send(message) {},
    setTimeout(fn, ms) { timers.push({ fn, at: clock + Number(ms || 0) }); return timers.length; },
    clearTimeout() {},
    ATTACHMENT_INPUT_QUEUE_MAX_BYTES: 2048,
    TERMINAL_SUBMIT_ATTACHMENT_WAIT_MS: 0,
    TERMINAL_ATTACHMENT_WAIT_REASON_TEXT: {},
    window: {
      TerminalAttachmentDraft: draftProxy,
      TerminalAttachmentSendFailure: SendFailure,   // the REAL module the submit path transitions through
      CTMUploader,   // the real send-failure line table the submit catch reads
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
    _terminalRetryAttachmentUpload: (sid, att, opts) => { retryCalls.push({ clientId: att.clientId, opts }); return Draft.retryFailed(draft, att.clientId, { phase: att.attachmentId ? 'attach' : 'upload' }); },
  };
  const lifetime = require('../public/js/root-draft-lifetime').createRootDraftLifetime({
    access: { capture: () => ({}), isCurrent: () => true, registerDisposer: () => true },
    sessions, setTimeout, clearTimeout, Draft,
  });
  session._terminalAttachmentDraftContext = lifetime.createDraft('s1', session, () => draft);
  context._terminalRootDraftLifetime = lifetime;

  // The top-level helper the submit catch calls to derive the one keyed notice from the draft;
  // extracted from the composed client source so the test runs the SHIPPED function.
  const source = [
    syncSource,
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
      return Draft.retryFailed(draft, att.clientId, { phase: att.attachmentId ? 'attach' : 'upload' });
    },
    resubmit: (sid, data) => context.submit(sid, data),
  };
  return {
    context, draft, session, gateDeps, forwarded, toasts, liveToasts, renders, beginCalls, retryCalls, timers,
    draftModule: draftProxy,
    setRelayTier(tier) { relayTier = tier; },
    setGeneration(gen) { session._terminalProcessGeneration = gen; },
    setClock(value) { clock = value; },
    setFreeze(fn) { context._terminalRaceAttachmentFreeze = fn; },
    setFrameReceipt(upstream, seq, resume, inputReadyGen) {
      session._stateSyncUpstreamLineage = { socketGeneration: 1, upstream };
      session._stateSyncLastReceivedSeq = seq;
      session._terminalResumeGeneration = Number(resume || 0); session._resumeInputReadyGeneration = inputReadyGen === undefined ? session._terminalProcessGeneration : Number(inputReadyGen || 0); session.resume = { generation: session._terminalProcessGeneration, inputReady: true };
    },
    addAttachment(overrides) { attachment = Draft.addUploading(draft, Object.assign({ clientId: 'a', ownerHostId: 'host-b' }, overrides || {})); return attachment; },
    get attachment() { return attachment; },
    submit(enterData = '\r') { return context.submit('s1', enterData); },
    async tick() { await new Promise(resolve => setImmediate(resolve)); },
    runOneTimer() { const t = timers.shift(); if (t) t.fn(); return !!t; },
  };
}

// The image is already `attached`, the text is in the box's composer, the box stops, the owner
// presses Enter. The gate holds while the owner machine is unreachable, and releases on a fresh frame.
function attachRemoteImage(h) {
  h.addAttachment();
  Draft.markReady(h.draft, 'a', { attachmentId: 'srv-a' });
  Draft.beginAttachment(h.draft, 'a');
  Draft.markAttached(h.draft, 'a');
  return h;
}

test('a non-reholdable refusal marks the chip Not sent and keys the one notice', async () => {
  const h = attachRemoteImage(makeHeldHarness());
  h.setRelayTier('down'); h.setGeneration(5);
  const pending = h.submit();
  await h.tick();
  h.setGeneration(6); h.setRelayTier('up'); h.setFrameReceipt(7, 4);
  h.setFreeze(async () => { throw Object.assign(new Error(''), { code: 'CTM_UPLOAD_HTTP', status: 400 }); });
  h.runOneTimer(); await h.tick();
  assert.equal(await pending, false, 'a non-machine refusal abandons the send');
  assert.equal(h.draft.heldSubmission, null, 'the episode is dropped, as today');

  const attachment = h.draft.attachments[0];
  assert.equal(attachment.status, 'attached', 'the bytes stay attached on the client (no server DELETE)');
  assert.equal(attachment._displayAttached, undefined, 'the optimistic ack is dropped with the abort');
  assert.ok(attachment.sendFailure, 'the abort records ONE send-failure field on the attachment');
  assert.equal(Draft.statusText(attachment), 'Not sent', 'the chip never reads as a success');
  const expected = CTMUploader.sendFailureLine({ code: 'CTM_UPLOAD_HTTP', status: 400 }, {});
  assert.equal(attachment.sendFailure.line, expected, 'the recorded line is the send-failure line');

  // Exactly one NOTICE, keyed per session and replaced in place -- never the old unkeyed text.
  assert.deepEqual([...h.liveToasts.keys()], ['terminal-image-send:s1'], 'one keyed notice, and only one');
  assert.equal(h.liveToasts.get('terminal-image-send:s1'), expected);
  const sendToasts = h.toasts.filter(t => t.opts && t.opts.key === 'terminal-image-send:s1');
  assert.equal(sendToasts.length, 1, 'the notice is emitted once for this failure');
  assert.equal(sendToasts[0].opts.replace, true, 'and replaces in place');
  assert.equal(sendToasts[0].opts.type, 'error');
  assert.ok(!h.toasts.some(t => String(t.message).startsWith('Image attachment failed')),
    'the old unkeyed "Image attachment failed: ..." toast is gone');
});
