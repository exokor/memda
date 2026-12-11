'use strict';

// Synthetic layout scenario: the prompt-submission tray is fixed at bottom:16px right:16px, width
// up to 360px — flush against the right end of the Memda composer. Failure rows stacked there would
// cover the markdown toolbar's Preview button and the attach (+) / send (↑) buttons, and sit over
// the textarea itself. The failure lane must stay visible (loss protection), but it must never
// OCCLUDE the composer it is asking the user to go back to.
//
// Contract: the tray's bottom offset clears the visible .memda-input-stack (the Memda
// composer region). Sessions without one keep the 16px default.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
// The row renderer itself moved to public/js/prompt-submission-tray.js (index.html is
// at its file-size ceiling); index.html keeps only the thin wrapper plus the tray/clearance
// helpers it passes in. Both halves are exercised below: the module directly (real DOM actions on
// a hand-rolled stub) and the clearance helper in its own right.
const PromptSubmissionTray = require('../public/js/prompt-submission-tray');
const PromptSubmissionClient = require('../public/js/prompt-submission-client');

function functionSource(name) {
  const start = indexHtml.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in index.html`);
  const brace = indexHtml.indexOf('{', start);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = brace; index < indexHtml.length; index += 1) {
    const char = indexHtml[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}' && --depth === 0) return indexHtml.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function clearance(viewportHeight, inputStackTop) {
  const context = { Math, Number };
  vm.runInNewContext(
    `${functionSource('_promptTrayClearanceBottomPx')}; this.fn = _promptTrayClearanceBottomPx;`,
    context,
  );
  return context.fn(viewportHeight, inputStackTop);
}

test('tray bottom clears a visible composer input stack', () => {
  // 1280px viewport, composer region starting at y=1100 -> tray bottom must place the tray
  // fully above y=1100 (bottom offset >= 1280-1100 = 180 plus breathing room).
  const bottom = clearance(1280, 1100);
  assert.ok(bottom >= 180 + 8, `expected clearance above the composer, got ${bottom}`);
});

test('tray keeps the 16px default without a composer, and clamps degenerate measurements', () => {
  assert.equal(clearance(1280, 0), 16);
  assert.equal(clearance(1280, NaN), 16);
  assert.equal(clearance(0, 100), 16);
  // A bogus tiny inputStackTop (composer "starting" near the top) must not pin the tray to
  // mid-screen: clamp to half the viewport.
  assert.ok(clearance(1280, 10) <= 640);
});

// Per-row tray renders must reuse the cached anchor instead of
// re-querying/re-measuring every open composer on every row paint; only a
// forced recompute (the window resize listener) or TTL staleness should pay
// for a fresh querySelectorAll + getBoundingClientRect pass.
function sourceBetween(startNeedle, endNeedle) {
  const start = indexHtml.indexOf(startNeedle);
  assert.notEqual(start, -1, `missing start marker ${startNeedle}`);
  const end = indexHtml.indexOf(endNeedle, start);
  assert.notEqual(end, -1, `missing end marker ${endNeedle}`);
  return indexHtml.slice(start, end);
}

function createTrayAnchorHarness({ queueOnly = false, queueOpen = false } = {}) {
  const block = sourceBetween(
    'function _promptTrayClearanceBottomPx',
    'function _renderPromptSubmissionStatus',
  );
  let queryCalls = 0;
  let rectReads = 0;
  const stack = {
    offsetParent: {},
    getBoundingClientRect() {
      rectReads++;
      return { top: 1100, height: 40 };
    },
  };
  const documentStub = {
    querySelectorAll(selector) {
      queryCalls++;
      return selector.includes(queueOnly ? '#qp-bottom' : '.memda-input-stack') ? [stack] : [];
    },
  };
  const windowStub = { innerHeight: 1280, _ctmState: { queuePanelOpen: queueOpen } };
  if (queueOnly) stack.offsetParent = queueOpen ? {} : null;
  const factory = new Function(
    'document',
    'window',
    'Date',
    `${block}\nreturn { _positionPromptSubmissionTray };`,
  );
  const api = factory(documentStub, windowStub, { now: () => 1000 });
  const tray = { style: {} };
  return { api, tray, queryCalls: () => queryCalls, rectReads: () => rectReads,
    setQueueOpen(open) { windowStub._ctmState.queuePanelOpen = open; stack.offsetParent = open ? {} : null; } };
}

test('per-row tray renders reuse the cached anchor; only a forced recompute re-measures', () => {
  const harness = createTrayAnchorHarness();
  harness.api._positionPromptSubmissionTray(harness.tray);
  assert.equal(harness.queryCalls(), 1, 'first render measures once (cache starts cold)');

  harness.api._positionPromptSubmissionTray(harness.tray);
  harness.api._positionPromptSubmissionTray(harness.tray);
  assert.equal(harness.queryCalls(), 1, 'subsequent per-row renders reuse the cached anchor, no re-measure');

  harness.api._positionPromptSubmissionTray(harness.tray, { forceRecompute: true });
  assert.equal(harness.queryCalls(), 2, 'a forced recompute (window resize) always re-measures');

  harness.api._positionPromptSubmissionTray(harness.tray);
  assert.equal(harness.queryCalls(), 2, 'renders right after a forced recompute stay cached again');
});

// ---------------------------------------------------------------------------
// The extracted renderer. Runs the real module against a hand-rolled
// DOM stub (the repo's existing pattern — no jsdom dependency) so a regression in the row's
// quiet-hide, clearance call, or recovery gesture fails here rather than only in a browser run.
// ---------------------------------------------------------------------------

function createTrayRowHarness(record, overrides = {}) {
  const registry = new Map();
  function makeEl(tag) {
    const el = {
      tagName: tag, style: {}, dataset: {}, className: '', onclick: null, children: [], parentNode: null,
      _text: '',
      appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
      remove() { if (el.parentNode) el.parentNode.children.splice(el.parentNode.children.indexOf(el), 1); },
      setAttribute() {},
      get textContent() { return el._text; },
      set textContent(value) { el._text = value; el.children.length = 0; },
      get id() { return el._id || ''; },
      set id(value) { el._id = value; registry.set(value, el); },
    };
    return el;
  }
  const body = makeEl('body');
  const doc = { createElement: makeEl, getElementById: id => registry.get(id) || null, body };
  const calls = { positioned: 0, ensures: 0, timers: [], recoveries: [] };
  // A real clock moves forward while a timer is pending, so firing the reveal timer advances this
  // one too — otherwise the "already revealed" re-render below would be judged against a clock
  // that never reached the deadline.
  const clock = { value: 1000 };
  const tray = makeEl('div');
  // A real row is rendered for ONE manager identity; the harness keeps that identity stable (a
  // fresh object literal per getManager() call would have made every later callback look stale).
  const manager = overrides.manager || {
    retry: id => calls.recoveries.push(['retry', id]),
    dismiss: id => calls.recoveries.push(['dismiss', id]),
  };
  let liveManager = manager;
  const deps = {
    document: doc,
    ensureTray: () => { calls.ensures += 1; return tray; },
    positionTray: () => { calls.positioned += 1; },
    getManager: () => liveManager,
    onRecovery: (action, rec, options) => {
      calls.recoveries.push([action, rec.clientMessageId, options || {}]);
      return overrides.recoveryResult;
    },
    setTimer: (callback, delayMs) => {
      const timer = { callback: () => { clock.value += delayMs; callback(); }, delayMs };
      calls.timers.push(timer);
      return timer;
    },
    now: () => clock.value,
  };
  if (overrides.isCurrent) deps.isCurrent = overrides.isCurrent;
  if (overrides.onRecovery) deps.onRecovery = overrides.onRecovery;
  const row = overrides.itemReview
    ? PromptSubmissionTray.renderItemReview(record, deps)
    : PromptSubmissionTray.renderStatus(record, deps);
  const buttons = () => (row ? row.children.filter(child => child.tagName === 'button') : []);
  return {
    doc, deps, calls, tray, row, buttons, manager,
    // Simulate the page answering with a DIFFERENT manager later (logout / fresh lease).
    replaceManager(next) { liveManager = next; },
  };
}

test('the extracted renderer positions the tray through its injected clearance dependency', () => {
  const harness = createTrayRowHarness({ clientMessageId: 'cc-1', status: 'failed', message: 'not sent', recoveryAction: 'retry' });
  assert.equal(harness.calls.ensures, 1, 'the renderer must use the injected tray element');
  assert.equal(harness.calls.positioned, 1, 'every row render must re-apply the composer clearance');
  assert.ok(harness.row, 'a failure row is rendered immediately');
  assert.equal(harness.row.style.display, 'flex', 'the failure lane is never quieted');
  const label = harness.row.children[0];
  assert.equal(label.textContent, 'not sent', 'the row shows the server message, not an internal code');
});

test('the extracted renderer keeps the quiet pending path: hidden for 5s, revealed by the timer', () => {
  const harness = createTrayRowHarness({ clientMessageId: 'cc-2', status: 'pending', message: 'Sending...' });
  assert.equal(harness.row.style.display, 'none', 'a pending row starts hidden, not stacked over the composer');
  assert.equal(harness.row.dataset.quietRevealAt, String(1000 + PromptSubmissionTray.QUIET_REVEAL_MS));
  assert.equal(harness.calls.timers.length, 1, 'exactly one reveal timer is armed per row');
  harness.calls.timers[0].callback();
  assert.equal(harness.row.style.display, 'flex', 'past the reveal delay the unacknowledged row becomes visible');
  // Re-rendering the same still-pending record must not re-arm the timer or flash the row back.
  PromptSubmissionTray.renderStatus({ clientMessageId: 'cc-2', status: 'pending', message: 'Sending...' }, harness.deps);
  assert.equal(harness.calls.timers.length, 1, 'a later render reuses the armed reveal timer');
  assert.equal(harness.row.style.display, 'flex');
});

test('the extracted renderer offers exactly the gesture the recovery action permits', () => {
  const labelsFor = action => createTrayRowHarness({
    clientMessageId: 'cc-' + action, status: 'blocked', message: 'refused', recoveryAction: action,
  }).buttons().map(button => button.textContent);
  assert.deepEqual(labelsFor('retry'), ['Retry', 'Dismiss']);
  assert.deepEqual(labelsFor('resend'), ['Resend', 'Dismiss']);
  assert.deepEqual(labelsFor('review'), ['Review', 'Dismiss']);
  // `none` means the user has nothing to do here: no recovery gesture is invented for it.
  assert.deepEqual(labelsFor('none'), ['Dismiss']);
  assert.deepEqual(labelsFor(undefined), ['Dismiss'], 'an unknown action never grants a recovery gesture');
});

test('the extracted renderer keeps Retry on the same id and resend on the explicit recovery route', () => {
  const retry = createTrayRowHarness({ clientMessageId: 'cc-r', status: 'failed', message: 'm', recoveryAction: 'retry' });
  retry.buttons()[0].onclick();
  assert.deepEqual(retry.calls.recoveries, [['retry', 'cc-r']], 'Retry repeats the SAME admitted id');

  const resend = createTrayRowHarness({ clientMessageId: 'cc-s', status: 'failed', message: 'm', recoveryAction: 'resend' });
  resend.buttons()[0].onclick();
  resend.buttons()[0].onclick();
  assert.deepEqual(resend.calls.recoveries, [['resend', 'cc-s', { confirmUncertain: false }]],
    'Resend is an explicit one-shot fresh attempt: a double click cannot start two');
});

test('Review never sends: only the explicit in-row confirmation dispatches, once', () => {
  const harness = createTrayRowHarness({
    clientMessageId: 'cc-v', status: 'needs_attention', message: 'CTM could not confirm this delivery.', text: 'line one\nline two',
    recoveryAction: 'review',
  });
  harness.buttons()[0].onclick();
  assert.deepEqual(harness.calls.recoveries, [], 'opening Review sends nothing');
  const panel = harness.row.children.find(child => child.dataset.ctmReviewPanel === '1');
  assert.ok(panel, 'Review reveals the preserved prompt for confirmation');
  const preserved = panel.children.find(child => child.dataset.ctmReviewText === '1');
  assert.equal(preserved.textContent, 'line one\nline two', 'the preserved multiline text is shown verbatim');
  const warning = panel.children.find(child => child.dataset.ctmReviewWarning === '1');
  assert.equal(warning.textContent, 'CTM could not confirm this delivery.', 'the server message is the uncertainty warning');
  const confirm = panel.children.find(child => child.dataset.ctmReviewActions === '1').children[0];
  assert.equal(confirm.textContent, 'Send as new attempt');
  confirm.onclick();
  confirm.onclick();
  assert.deepEqual(harness.calls.recoveries, [['resend', 'cc-v', { confirmUncertain: true }]],
    'the confirmed review is reported as a confirmed resend, exactly once');
});

// ---------------------------------------------------------------------------
// The tray read "Prompt sent" as soon as CTM had only ACCEPTED the prompt (a 202-style
// acknowledgement), so an accepted-but-undelivered prompt looked delivered.
//
// The receipt vocabulary is prompt-submission-client.js's own — no new server state is minted.
// `pending` is where the client parks the server's `accepted` verdict AND the pre-accept transport
// window; `sent` is the terminal "reached the terminal" verdict (a durable row / the session's own
// status frame). Only the wording changed: pending keeps "Sending prompt...", sent now says
// "Delivered to the terminal".
//
// Folded into this file (the natural existing home) rather than a new test file: the
// test-file-count ratchet sits at its ceiling.
// ---------------------------------------------------------------------------

test('the sent receipt reads "Delivered to the terminal", distinct from the accepted state', () => {
  const delivered = createTrayRowHarness({ clientMessageId: 'cc-sent', status: 'sent', message: 'Sent' });
  assert.equal(delivered.row.children[0].textContent, 'Delivered to the terminal');

  const accepted = createTrayRowHarness({ clientMessageId: 'cc-accepted', status: 'pending', message: 'Sending...' });
  assert.equal(accepted.row.children[0].textContent, 'Sending prompt...',
    'accepted by CTM keeps the not-yet-delivered wording');
  assert.notEqual(delivered.row.children[0].textContent, accepted.row.children[0].textContent,
    'a delivered receipt must not read the same as one CTM has merely accepted');
});

test('an accepted receipt is not delivered; only the durable "sent" verdict reads as delivered', () => {
  const published = new Map();
  const manager = PromptSubmissionClient.createManager({
    isAckTruthEnabled: () => true,
    createId: () => 'cc-receipt',
    // A socket write: synchronous, no promise, no failure.
    transport: () => undefined,
    onChange: record => { published.set(record.clientMessageId, record); },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
  });

  manager.submit('s1', 'hello', { clientMessageId: 'cc-receipt' });
  assert.equal(published.get('cc-receipt').status, 'pending', 'submitted, not yet accepted');

  // The server's acceptance (202-style): the client parks it as `pending`, and the tray must not
  // claim delivery for it.
  manager.handleStatus({ clientMessageId: 'cc-receipt', status: 'accepted' });
  assert.equal(published.get('cc-receipt').status, 'pending',
    "the server's accepted verdict maps to the client's pending state");
  assert.equal(createTrayRowHarness(published.get('cc-receipt')).row.children[0].textContent,
    'Sending prompt...', 'accepted by CTM is not delivered to the terminal');

  manager.handleStatus({ clientMessageId: 'cc-receipt', status: 'sent', signal: 'durable_row', message: 'Sent' });
  assert.equal(published.get('cc-receipt').status, 'sent');
  assert.equal(createTrayRowHarness(published.get('cc-receipt')).row.children[0].textContent,
    'Delivered to the terminal');

  manager.dispose();
});

test('a failure receipt is never re-labelled as delivered', () => {
  const failed = createTrayRowHarness({
    clientMessageId: 'cc-failed', status: 'needs_attention', message: 'Prompt not sent: session busy',
    recoveryAction: 'retry',
  });
  assert.equal(failed.row.children[0].textContent, 'Prompt not sent: session busy',
    'the server message is shown, not the delivered wording');
  assert.notEqual(failed.row.children[0].textContent, 'Delivered to the terminal');
});

// ---------------------------------------------------------------------------
// Fix: every row is bound to the manager identity captured when it was rendered,
// and a refused recovery gesture hands the button back instead of leaving an inert button behind.
// The records below come from a REAL manager (its own onChange publication), not a hand-written
// object, so "the manager that owns this row" is the actual thing under test.
// ---------------------------------------------------------------------------

function managerBackedRecord(options = {}) {
  const frames = [];
  const changes = [];
  const clientMessageId = options.clientMessageId || 'shared-id';
  const manager = PromptSubmissionClient.createManager({
    timeoutMs: 1000, legacyTimeoutMs: 1000, attentionMs: 600000,
    setTimer: () => ({ unref() {} }), clearTimer: () => {},
    createId: () => 'successor-1',
    transport: frame => { frames.push(frame); return true; },
    onChange: record => changes.push(record),
  });
  const pending = manager.submit(options.sessionId || 'session-shared', options.text || 'old prompt text', {
    clientMessageId, source: 'prompts-tab',
  });
  manager.handleStatus({
    clientMessageId,
    status: options.status || 'needs_attention',
    retryable: false,
    recoveryAction: options.recoveryAction || 'retry',
    message: options.message || 'CTM could not confirm this delivery.',
  });
  return { manager, frames, changes, pending, record: changes[changes.length - 1] };
}

test('a timer armed by an old owner cannot act on a NEW manager that reuses the same id', async () => {
  const { record, pending } = managerBackedRecord({ status: 'sent', clientMessageId: 'shared-id' });
  await pending;
  const dismissals = [];
  const harness = createTrayRowHarness(record);
  assert.equal(harness.calls.timers.length, 1, "the 'sent' row arms its retire timer");

  // The page logs out (or takes a fresh lease) and answers getManager() with a DIFFERENT manager
  // that may well be tracking a record with the same id.
  harness.replaceManager({ retry: () => {}, dismiss: id => dismissals.push(id) });
  harness.calls.timers.forEach(timer => timer.callback());

  assert.deepEqual(dismissals, [], "the retired owner's timer must not dismiss the new manager's record");
});

test('a captured Review handler cannot redisplay the old prompt after the owner changed', async () => {
  const { record, pending } = managerBackedRecord({ status: 'blocked', recoveryAction: 'review' });
  await pending;
  const harness = createTrayRowHarness(record);
  const review = harness.buttons().find(button => button.textContent === 'Review');
  assert.ok(review, 'a review verdict offers the Review gesture');

  harness.replaceManager({ retry: () => {}, dismiss: () => {} });
  review.onclick();

  assert.equal(harness.row.dataset.ctmReviewOpen, undefined, 'a stale handler never opens the review');
  assert.equal(harness.row.children.some(child => child.dataset.ctmReviewPanel === '1'), false,
    'the old text is not redisplayed from a retired owner');
});

test('a refused Resend hands the button back instead of leaving it inert', async () => {
  let refuse;
  const refusal = new Promise(resolve => { refuse = resolve; });
  const harness = createTrayRowHarness(
    { clientMessageId: 'cc-refuse', status: 'failed', message: 'not sent', recoveryAction: 'resend' },
    { recoveryResult: refusal });
  const resend = harness.buttons()[0];
  resend.onclick();
  resend.onclick();
  assert.equal(harness.calls.recoveries.length, 1, 'the in-flight gesture is still one-shot');

  refuse(false);
  await refusal;

  resend.onclick();
  assert.equal(harness.calls.recoveries.length, 2, 'a refusal (nothing was sent) re-arms the resend');
});

test('a thrown recovery callback re-arms the button and keeps its throw', () => {
  let attempts = 0;
  const harness = createTrayRowHarness(
    { clientMessageId: 'cc-throw', status: 'failed', message: 'not sent', recoveryAction: 'resend' },
    { onRecovery: () => { attempts += 1; if (attempts === 1) throw new Error('route exploded'); return false; } });
  const resend = harness.buttons()[0];

  assert.throws(() => resend.onclick(), /route exploded/);
  resend.onclick();

  assert.equal(attempts, 2, 'a thrown gesture must not wedge the button for the next click');
});

test('the review confirmation is one-shot while it runs and re-arms on refusal', async () => {
  let refuse;
  const refusal = new Promise(resolve => { refuse = resolve; });
  const harness = createTrayRowHarness(
    { clientMessageId: 'cc-confirm', status: 'needs_attention', message: 'uncertain', text: 'keep me intact', recoveryAction: 'review' },
    { recoveryResult: refusal });
  harness.buttons()[0].onclick();
  const actions = harness.row.children.find(child => child.dataset.ctmReviewPanel === '1')
    .children.find(child => child.dataset.ctmReviewActions === '1');
  const confirm = actions.children[0];
  assert.equal(actions.children[1].textContent, 'Cancel');
  confirm.onclick();
  confirm.onclick();
  assert.equal(harness.calls.recoveries.length, 1, 'a double click starts one replacement, not two');

  refuse(false);
  await refusal;

  confirm.onclick();
  assert.equal(harness.calls.recoveries.length, 2, 'a refused confirmation is offered again');
});

test('Cancel closes the review without dropping the preserved prompt', () => {
  const record = {
    clientMessageId: 'cc-cancel', status: 'needs_attention', message: 'uncertain',
    text: 'preserve me\nverbatim', images: [{ id: 'img-1' }], recoveryAction: 'review',
  };
  const harness = createTrayRowHarness(record);
  harness.buttons()[0].onclick();
  const panel = harness.row.children.find(child => child.dataset.ctmReviewPanel === '1');
  const cancel = panel.children.find(child => child.dataset.ctmReviewActions === '1').children[1];
  cancel.onclick();

  assert.equal(harness.row.children.some(child => child.dataset.ctmReviewPanel === '1'), false, 'the review closes');
  assert.equal(record.text, 'preserve me\nverbatim', 'the preserved prompt is untouched');
  assert.equal(record.images.length, 1, 'the attachments stay with the record');
  assert.deepEqual(harness.calls.recoveries, [], 'closing the review sends nothing');
});

test('a committed confirmation retires the review row it created', async () => {
  let commit;
  const committed = new Promise(resolve => { commit = resolve; });
  const harness = createTrayRowHarness({
    clientMessageId: 'cc-commit', status: 'needs_attention', message: 'uncertain',
    text: 'preserved text', images: [], recoveryAction: 'review', reviewOnly: true,
  }, { itemReview: true, recoveryResult: committed });
  assert.ok(harness.row, 'the queue-owned review row is rendered');
  const confirm = harness.row.children.find(child => child.dataset.ctmReviewPanel === '1')
    .children.find(child => child.dataset.ctmReviewActions === '1').children[0];

  confirm.onclick();
  commit(true);
  await committed;

  assert.equal(harness.tray.children.includes(harness.row), false,
    'the committed review row is retired, never left as an inert ghost');
});


test('queue recovery tray clears the visible queue controls and invalidates on panel visibility', () => {
  const harness = createTrayAnchorHarness({ queueOnly: true });
  harness.api._positionPromptSubmissionTray(harness.tray);
  assert.equal(harness.tray.style.bottom, '16px');
  harness.setQueueOpen(true);
  harness.api._positionPromptSubmissionTray(harness.tray);
  assert.equal(harness.tray.style.bottom, '192px', 'queue controls remain reachable with the notice visible');
  assert.equal(harness.queryCalls(), 2, 'visibility change invalidates the anchor without advancing time');
  harness.setQueueOpen(false);
  harness.api._positionPromptSubmissionTray(harness.tray);
  assert.equal(harness.tray.style.bottom, '16px');
});
