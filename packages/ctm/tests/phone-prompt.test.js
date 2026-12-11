'use strict';

// @test-inputs: ../public/js/core/phone-prompt.js ../public/m/prompt-card.js ../public/m/prompt-card-screen.js ../public/m/prompt-card-triggers.js ../public/m/app.js ../public/m/index.html ../public/m/app.css

// The `PhonePrompt` model and its three
// adapters, the Close settle logic driven by an injected clock and synthetic frames (no real
// timers), the Interrupt gate, the `after_input_seq` propagation, the
// opt-in/opt-out subscription, and the module scan.
//
// Tier: unit. Everything here is a pure function, the model, or the hand-written DOM double in
// tests/helpers/mr-dom-shim.js — no port, no process, no browser. The 390x844 render proof is
// scenarios/mobile-screen-sheet.spec.js (Playwright).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installDocument } = require('./helpers/mr-dom-shim');

// The card reads `document` at load; installing the double first keeps module load and configure() in
// agreement (configure({ document }) would work either way).
installDocument();
const Model = require('../public/js/core/phone-prompt.js');
const Card = require('../public/m/prompt-card.js');
// The shared refusal registry the card reads through `window.CTMRemoteOutcomeCodes`.
const OutcomeCodes = require('../public/js/core/remote-outcome-codes.js');

const CTM_DIR = path.join(__dirname, '..');

// ── synthetic frames + an injected clock ────────────────────────────────────────────────────────
// A screen frame carries the
// WEAK VALIDATOR the phone echoes back as `seen_validator`, and its class lives on
// `interactive.screenClass`. The default validator here is fingerprint-shaped, so a test that moves
// `fingerprint` ("the screen moved on") still reads as a changed validator; the tests below pin
// explicit class-shaped values (`screen`, `ready`, `prompt:…`) instead.
function screenOf(overrides = {}) {
  const fingerprint = overrides.fingerprint || 'fp-A';
  return {
    fingerprint,
    validator: overrides.validator !== undefined ? overrides.validator : `v-${fingerprint}`,
    interactive: { screenClass: overrides.screenClass || 'screen', ...(overrides.interactive || { active: true, reason: 'composer_absent' }) },
    modes: { mouse: { encoding: overrides.encoding || 'sgr' } },
    appCursor: false,
    bracketedPaste: false,
    lines: overrides.lines || [[['one', 0, null, null]]],
    cursor: overrides.cursor || { x: 0, y: 0, visible: true },
    prompt: overrides.prompt || null,
    links: overrides.links || [],
    rows: overrides.rows || 1,
    cols: overrides.cols || 80,
  };
}

function frameOf(overrides = {}) {
  return { id: overrides.id || 'sess-1', seq: overrides.seq || 1, screen: screenOf(overrides) };
}

function mountCard(options = {}) {
  Card.reset();
  const clock = { ms: 0 };
  const mount = document.createElement('div');
  const sent = [];
  const ws = [];
  const status = [];
  // A fake timer: the card arms its Close settle timer through this seam, so the test advances
  // time deliberately instead of sleeping. `advance(ms)` moves the clock and fires everything due.
  const timers = new Map();
  let timerId = 0;
  const setTimer = (fn, ms) => { const id = ++timerId; timers.set(id, { fn, at: clock.ms + Number(ms || 0) }); return id; };
  const clearTimer = (id) => { timers.delete(id); };
  Card.configure({
    document,
    mount,
    deps: {
      now: () => clock.ms,
      setTimer,
      clearTimer,
      sendWs: (payload) => { ws.push(payload); },
      enqueue: (type, body, opts) => { sent.push({ type, body, opts }); return { id: `e${sent.length}` }; },
      getSessionTitle: () => 'lane 1',
      getMachine: () => 'box-beta',
      onStatus: (text, kind) => { status.push({ text, kind }); },
      // The app's hide hook. `configure` MERGES deps and `reset` does not clear
      // them, so pin it every mount (undefined unless this mount passes one) — never inherit a peer's.
      onCardHide: options.onCardHide,
    },
  });
  const advance = (ms) => {
    clock.ms += Number(ms || 0);
    for (const [id, timer] of [...timers]) {
      if (timer.at <= clock.ms) { timers.delete(id); timer.fn(); }
    }
  };
  const pendingTimers = () => timers.size;
  if (options.open !== false) Card.open('sess-1', { reason: 'manual' });
  return { clock, mount, sent, ws, status, advance, pendingTimers };
}

// ── The three adapters, and one DOM for one option list ──────────────────────────────────
test('adapters: approval wait becomes the canonical PhonePrompt shape', () => {
  const prompt = Model.fromApprovalWait({
    sessionId: 'sess-1',
    label: 'Run the command',
    approval: { requestId: 'req-9', command: 'git push origin main', respond: { approve: true, deny: true } },
  });
  assert.equal(prompt.source, 'approval');
  assert.equal(prompt.key, 'approval:sess-1:req-9');
  assert.deepEqual(prompt.options.map((o) => o.id), ['approve', 'deny']);
  assert.equal(prompt.options[1].danger, true);
  assert.deepEqual(prompt.answerFor('deny'), {
    envelope: 'approval.respond',
    body: { session_id: 'sess-1', approval_id: 'req-9', decision: 'deny' },
  });
  assert.equal(prompt.answerFor('approve').body.decision, 'allow');
});

test('adapters: a terminal choice / form / resume become one shape with the right envelope', () => {
  const menu = Model.fromTerminalChoice({
    sessionId: 'sess-1', kind: 'menu', title: 'Pick one', fingerprint: 'fp-7', generation: 2,
    options: [{ value: 'a', label: 'Alpha', selected: true }, { value: 'b', label: 'Beta', description: 'second' }],
  });
  assert.equal(menu.source, 'terminal-choice');
  assert.equal(menu.key, 'choice:sess-1:2:fp-7');
  assert.deepEqual(menu.options.map((o) => ({ id: o.id, label: o.label, hint: o.hint, selected: o.selected })), [
    { id: 'a', label: 'Alpha', hint: '', selected: true },
    { id: 'b', label: 'Beta', hint: 'second', selected: false },
  ]);
  assert.equal(menu.answerFor('b').envelope, 'session.select_choice');
  assert.equal(menu.answerFor('b').body.value, 'b');
  assert.equal(menu.answerFor('b').body.generation, 2);

  const form = Model.fromTerminalChoice({ sessionId: 'sess-1', kind: 'menu', form: { fields: [] }, options: [{ value: '1', label: 'one' }] });
  assert.equal(form.source, 'question-form');
  assert.deepEqual(form.input, { kind: 'text', secret: false });

  const resume = Model.fromTerminalChoice({ sessionId: 'sess-1', kind: 'resume', options: [{ value: 'r', label: 'Resume' }] });
  assert.equal(resume.source, 'resume');

  const multi = Model.fromTerminalChoice({ sessionId: 'sess-1', options: [{ value: '1', label: 'one', checkbox: true }, { value: '2', label: 'two' }] });
  assert.equal(multi.multiSelect, true);
});

// ── The menu, form and resume surfaces render through the ONE renderer ──
// The expected envelopes/bodies below are pinned from the OLD renderers before deletion:
//   * the choice card's option row → private-terminal-choice-actions.submitChoice
//       session.select_choice { session_id, value, label, fingerprint, generation? }
//   * the question form's submit → actions.submitAnswers
//       session.select_choice { session_id, request_id, answers, generation? }
//   * renderActiveResumePromptRow → renderLiveTerminalChoiceTurn → the same menu envelope.
test('a terminal menu renders through renderPromptInto and taps the old envelope/body', () => {
  const menu = Model.fromTerminalChoice({
    sessionId: 'sess-1', kind: 'menu', title: 'Pick one', fingerprint: 'fp-7', generation: 2,
    options: [{ value: 'a', label: 'Alpha', selected: true }, { value: 'b', label: 'Beta', description: 'second' }],
  });
  const container = document.createElement('div');
  const taps = [];
  Card.renderPromptInto(container, menu, { onAnswer: (id) => taps.push(id) });
  const buttons = container.querySelectorAll('.prompt-option');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].dataset.optionId, 'a');
  assert.equal(buttons[0].classList.contains('selected'), true);
  assert.equal(buttons[1].classList.contains('selected'), false);
  buttons[1].click();
  assert.deepEqual(taps, ['b'], 'one tap calls onAnswer with the option id');
  // The pinned body: private-terminal-choice-actions.submitChoice.
  assert.deepEqual(menu.answerFor('b'), {
    envelope: 'session.select_choice',
    body: { session_id: 'sess-1', value: 'b', label: 'Beta', fingerprint: 'fp-7', generation: 2 },
  });
  // A single-select row is not a checkbox row and carries no glyph/checkbox class.
  assert.equal(buttons[1].classList.contains('checkbox'), false);
});

test('a question form renders through renderPromptInto and submits {request_id, answers}', () => {
  const questions = [
    { question: 'Which toppings?', header: 'Toppings', multiSelect: true, options: [{ label: 'Cheese', description: 'Add cheese' }, { label: 'Mushroom' }] },
    { question: 'Which size?', header: 'Size', multiSelect: false, options: [{ label: 'Small' }, { label: 'Large' }] },
  ];
  const form = Model.fromTerminalChoice({
    sessionId: 'sess-1', kind: 'form', fingerprint: 'req-1', generation: 0, title: '', options: [],
    form: { requestId: 'req-1', questions },
  });
  assert.equal(form.source, 'question-form');
  assert.equal(form.questions.length, 2);
  Card.syncInlineForm(form.questions, 'req-1');
  const container = document.createElement('div');
  const submits = [];
  Card.renderPromptInto(container, form, { onSubmitForm: (payload) => submits.push(payload) });
  assert.equal(container.querySelectorAll('.terminal-choice-question').length, 2);
  const submit = container.querySelector('[data-terminal-form-submit]');
  assert.ok(submit, 'the form draws one submit control');
  assert.equal(submit.textContent, 'Submit answers'); // the phone UI constant, never provider text
  assert.equal(submit.disabled, true, 'disabled until every question is answered');

  // Answer Q0 (multi-select: two boxes) and Q1 (single-select radio) through the drawn inputs.
  const q0 = container.querySelectorAll('[data-terminal-form-option="0"]');
  q0[0].checked = true; q0[0].dispatchEvent({ type: 'change' });
  q0[1].checked = true; q0[1].dispatchEvent({ type: 'change' });
  assert.equal(submit.disabled, true, 'Q1 still unanswered');
  const q1 = container.querySelectorAll('[data-terminal-form-option="1"]');
  q1[0].checked = true; q1[0].dispatchEvent({ type: 'change' });
  assert.equal(submit.disabled, false, 'enabled once every question is answered');

  submit.click();
  assert.equal(submits.length, 1);
  assert.deepEqual(submits[0], {
    requestId: 'req-1',
    answers: { 'Which toppings?': 'Cheese, Mushroom', 'Which size?': 'Small' },
  });
});

test('a resume prompt renders through renderPromptInto and taps the old envelope/body', () => {
  const resume = Model.fromTerminalChoice({
    sessionId: 'sess-1', kind: 'resume', title: 'Choose how to continue', fingerprint: 'fp-r', generation: 3,
    options: [{ value: 'r', label: 'Resume', selected: true }, { value: 'n', label: 'New' }],
  });
  assert.equal(resume.source, 'resume');
  const container = document.createElement('div');
  const taps = [];
  Card.renderPromptInto(container, resume, { onAnswer: (id) => taps.push(id) });
  const buttons = container.querySelectorAll('.prompt-option');
  assert.equal(buttons.length, 2);
  buttons[0].click();
  assert.deepEqual(taps, ['r']);
  // The pinned body: renderActiveResumePromptRow → renderLiveTerminalChoiceTurn → submitChoice.
  assert.deepEqual(resume.answerFor('r'), {
    envelope: 'session.select_choice',
    body: { session_id: 'sess-1', value: 'r', label: 'Resume', fingerprint: 'fp-r', generation: 3 },
  });
});

test('renderPromptInto draws a refused prompt\'s row through the one renderer', () => {
  // A retryable refusal (`retry: 'user'` in the shared registry) draws the sentence plus Retry, and
  // Retry calls back into the caller — the phone never matches provider text to decide this.
  const retryable = Model.fromTerminalChoice({
    sessionId: 'sess-1', fingerprint: 'fp-x', options: [{ value: '1', label: 'One' }],
  });
  retryable.refuse('choice_read_unavailable');
  const container = document.createElement('div');
  let retried = 0;
  Card.renderPromptInto(container, retryable, { onRetry: () => { retried += 1; } });
  const row = container.querySelector('.prompt-refuserow');
  assert.ok(row, 'the refuse row is drawn');
  assert.equal(row.querySelector('.prompt-refuse-text').textContent, OutcomeCodes.specFor('choice_read_unavailable').fallback);
  const retry = row.querySelector('.prompt-retry');
  assert.ok(retry, 'a retryable refusal draws Retry');
  retry.click();
  assert.equal(retried, 1);

  // A `retry: 'never'` refusal draws the sentence alone: no Retry control at all.
  const terminal = Model.fromTerminalChoice({
    sessionId: 'sess-1', fingerprint: 'fp-y', options: [{ value: '1', label: 'One' }],
  });
  terminal.refuse('choice_stale');
  const stale = document.createElement('div');
  Card.renderPromptInto(stale, terminal, { onRetry: () => { retried += 1; } });
  assert.equal(stale.querySelector('.prompt-retry'), null, 'a never-retry refusal draws no Retry');
  assert.equal(retried, 1, 'nothing fired');
});

test('adapters: a screen prompt clicks on SGR and steps with arrows otherwise', () => {
  const prompt = { rows: [{ row: 3, text: '  1. Yes', selected: true }, { row: 4, text: '  2. No' }], selectedRow: 3 };
  const sgr = Model.fromScreenPrompt(prompt, screenOf({ fingerprint: 'fp-X', encoding: 'sgr' }), { sessionId: 'sess-1' });
  assert.equal(sgr.source, 'screen');
  assert.equal(sgr.key, 'screen:sess-1:fp-X');
  assert.deepEqual(sgr.answerFor('4'), {
    envelope: 'session.screen_click',
    body: { session_id: 'sess-1', seen_validator: 'v-fp-X', row: 4, col: 2 },
  });

  const keys = Model.fromScreenPrompt(prompt, screenOf({ fingerprint: 'fp-X', encoding: 'x10' }), { sessionId: 'sess-1' });
  assert.deepEqual(keys.answerFor('4'), {
    envelope: 'session.screen_keys',
    body: { session_id: 'sess-1', seen_validator: 'v-fp-X', keys: ['down', 'enter'] },
  });
  assert.deepEqual(keys.answerFor('3'), {
    envelope: 'session.screen_keys',
    body: { session_id: 'sess-1', seen_validator: 'v-fp-X', keys: ['enter'] },
  });
  // No row is known to be selected -> there is nothing to step from, so the tap is refused (the key
  // bar is the fallback).
  const noSel = Model.fromScreenPrompt({ rows: [{ row: 4, text: '2. No' }] }, screenOf({ encoding: 'x10' }), { sessionId: 'sess-1' });
  assert.equal(noSel.answerFor('4'), null);
  // Beyond the 16-key envelope the tap is refused client-side.
  const far = Model.fromScreenPrompt({ rows: [{ row: 40, text: 'x' }], selectedRow: 0 }, screenOf({ encoding: 'x10' }), { sessionId: 'sess-1' });
  assert.equal(far.answerFor('40'), null);
});

test('the card draws identical DOM for identical options, whatever the source', () => {
  const approval = Model.fromApprovalWait({
    sessionId: 'sess-1', approval: { requestId: 'r', respond: { approve: true, deny: true } },
  });
  const choice = Model.fromTerminalChoice({
    sessionId: 'sess-1', fingerprint: 'fp', options: [{ value: '1', label: 'Yes', selected: true }, { value: '2', label: 'No' }],
  });
  const screen = Model.fromScreenPrompt(
    { rows: [{ row: 1, text: 'Yes', selected: true }, { row: 2, text: 'No' }], selectedRow: 1 },
    screenOf({ fingerprint: 'fp' }),
    { sessionId: 'sess-1' },
  );
  // One funnel: normalizeOptions gives every adapter exactly this key set and these types, so the
  // three cannot drift whatever their own source objects look like. The three structural
  // terminal-choice fields (checkbox/checked/freeText) here — still the one funnel, still typed — and
  // the two optimistic-delivery display flags (pending/disabled) the inline renderer draws from.
  // An earlier fix added two more, both structural and both empty/false off a terminal choice: `ordinal`
  // (the number badge the deleted card drew) and `submit` (the review step's row).
  for (const prompt of [approval, choice, screen]) {
    for (const option of prompt.options) {
      assert.deepEqual(Object.keys(option), ['id', 'label', 'hint', 'ordinal', 'selected', 'danger', 'checkbox', 'checked', 'freeText', 'submit', 'pending', 'disabled', 'className', 'dataset']);
      assert.equal(typeof option.id, 'string');
      assert.equal(typeof option.label, 'string');
      assert.equal(typeof option.hint, 'string');
      assert.equal(typeof option.ordinal, 'string');
      assert.equal(typeof option.selected, 'boolean');
      assert.equal(typeof option.danger, 'boolean');
      assert.equal(typeof option.checkbox, 'boolean');
      assert.equal(typeof option.checked, 'boolean');
      assert.equal(typeof option.freeText, 'boolean');
      assert.equal(typeof option.submit, 'boolean');
      assert.equal(typeof option.pending, 'boolean');
      assert.equal(typeof option.disabled, 'boolean');
      assert.equal(typeof option.className, 'string');
      assert.equal(typeof option.dataset, 'object');
    }
  }
  // Only a terminal choice's rows carry the badge: the sheet's approval/screen rows have none.
  assert.deepEqual(choice.options.map((option) => option.ordinal), ['1', '2']);
  assert.deepEqual(approval.options.map((option) => option.ordinal), ['', '']);
  assert.deepEqual(screen.options.map((option) => option.ordinal), ['', '']);
  assert.deepEqual(choice.options.map((option) => option.submit), [false, false]);

  const { mount } = mountCard();
  const options = [
    { id: '1', label: 'Yes', hint: '', selected: true, danger: false },
    { id: '2', label: 'No', hint: '', selected: false, danger: false },
  ];
  const htmls = [approval, choice, screen].map((prompt) => {
    Card.render({ ...prompt, options: options.map((option) => ({ ...option })) });
    return mount.children[0].querySelector('.prompt-options').outerHTML;
  });
  assert.equal(htmls[0], htmls[1]);
  assert.equal(htmls[1], htmls[2]);
  assert.match(htmls[0], /class="prompt-option selected"/);
  assert.match(htmls[0], /data-option-id="2"/);
});

// ── The approval banner and the approval sheet render through the ONE renderer ────
// Both surfaces now draw their Approve / Deny rows through prompt-card.js::renderPromptInto, fed by
// the PhonePrompt fromApprovalWait adapter, and answer through app.js::sendApprovalResponse. These
// tests drive the REAL app.js functions (extracted by name, exactly as terminal-draft-auth.01.test.js
// does) against the DOM double, so the wiring — never a re-implementation — is what is proven.
const flush = () => new Promise((resolve) => setImmediate(resolve));

function approvalSurface(overrides = {}) {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const { makeElement, parseHtmlFragment } = require('./helpers/mr-dom-shim');
  const Policy = require('../public/m/command-outcome-policy');
  const source = fs.readFileSync(path.join(CTM_DIR, 'public/m/app.js'), 'utf8');
  // A surface host whose `innerHTML` setter really parses: app.js draws the banner/sheet as one HTML
  // string and then asks the DOM for `[data-approval-mount]` inside it. The shim's plain elements keep
  // only the string, so this host parses through the shim's own parser.
  const host = (id) => {
    const node = makeElement('div');
    node.id = id;
    let raw = '';
    Object.defineProperty(node, 'innerHTML', {
      configurable: true,
      get() { return raw; },
      set(value) {
        raw = String(value == null ? '' : value);
        node.children.length = 0;
        for (const child of parseHtmlFragment(raw)) { child.parentNode = node; node.children.push(child); }
      },
    });
    return node;
  };
  const nodes = { 'detail-alert': host('detail-alert'), 'approval-request-sheet': host('approval-request-sheet') };
  const wait = overrides.wait || {
    kind: 'approval', label: 'Run command?',
    approval: {
      requestId: 'req-9', command: 'git push origin main', reason: 'Pushes to a protected branch',
      requester: 'claude', expiresAt: 4102444800000, respond: { approve: true, deny: true },
    },
  };
  const card = { id: 'sess-1', title: 'lane 1', wait };
  const state = { activeSession: card, detail: { sessionId: 'sess-1', liveTail: '' }, controlSending: false, approvalSheet: null, remoteOutbox: [] };
  const writes = [];
  const statuses = [];
  const origin = { sessionId: 'sess-1', operation: 'op-1', view: { controlOperation: 'op-1' } };
  let originCurrent = overrides.originCurrent !== false;
  const scope = {
    state,
    window: { CTMPhonePrompt: Model, CTMPromptCard: Card, CTMMobileCommandOutcomePolicy: Policy },
    $: (id) => nodes[id] || null,
    esc: (value) => String(value == null ? '' : value),
    cardWait: (c) => (c && c.wait && typeof c.wait.kind === 'string' ? c.wait : null),
    cardBucket: () => 'needs_you',
    findSession: (id) => (state.activeSession && state.activeSession.id === id ? state.activeSession : null),
    visibleLiveTerminalChoiceForTail: () => null,
    statusManuallyDismissibleCard: () => false,
    remoteOutboxManualCheckAllowed: () => false,
    remoteOutboxRowAction: () => '',
    bindRemoteOutboxActions: () => {},
    pendingManualOutboxChecks: new Set(),
    toast: () => {},
    captureDetailControlOrigin: () => (originCurrent ? origin : null),
    detailControlOriginCurrent: () => originCurrent,
    hideSendMenu: () => {},
    // The approval path is one tap: it must never open the passkey confirmation sheet. If it ever does,
    // the send rejects and the assertions below fail loudly.
    withStepUp: async () => { throw new Error('the approval path must never request step-up'); },
    renderDetailAlert: () => {},
    renderApprovalRequestSheet: () => {},
    setControlStatus: (text, kind) => { statuses.push({ text, kind }); },
    updateComposerState: () => {},
    remoteSendErrorMessage: (err) => (err && err.message) || 'send failed',
    deliveryCopy: () => '',
    deliveryTarget: () => ({}),
    closeApprovalRequestSheet: () => { state.approvalSheet = null; },
    enqueueRemoteAction: overrides.enqueue
      || (async (type, body, opts) => { writes.push({ type, body, opts }); return { status: 'queued' }; }),
  };
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(scope);
  scope.approvalBannerLines = extract('approvalBannerLines');
  scope.approvalRequestSheetRows = extract('approvalRequestSheetRows');
  scope.sendApprovalResponse = extract('sendApprovalResponse');
  scope.renderDetailAlert = extract('renderDetailAlert');
  scope.renderApprovalRequestSheet = extract('renderApprovalRequestSheet');
  return { nodes, card, state, writes, statuses, scope, setOriginCurrent: (value) => { originCurrent = value; } };
}

test('the approval banner renders through renderPromptInto and Approve/Deny send the pinned envelope', async () => {
  const Policy = require('../public/m/command-outcome-policy');
  const h = approvalSurface();
  h.scope.renderDetailAlert(h.card);
  const alert = h.nodes['detail-alert'];
  const mount = alert.querySelector('[data-approval-mount]');
  assert.ok(mount, 'the banner carries the renderer mount');
  assert.ok(mount.querySelector('.prompt-inline'), 'renderPromptInto drew the prompt into the banner');
  const approve = alert.querySelector('[data-detail-approval="approve"]');
  const deny = alert.querySelector('[data-detail-approval="deny"]');
  assert.ok(approve && deny, 'both option rows render through the shared renderer');
  assert.ok(approve.classList.contains('prompt-option'), 'a row is the ONE shared option row');
  assert.ok(approve.classList.contains('approval-primary'), 'the banner keeps its Approve chrome');
  assert.ok(deny.classList.contains('warn'), 'the banner keeps its Deny chrome');
  assert.equal(approve.textContent, 'Approve');
  assert.equal(deny.textContent, 'Deny');
  assert.ok(alert.querySelector('[data-detail-review-request]'), 'the Details control is still drawn');
  // The prompt header is suppressed on the banner: the banner's own head/body copy is the header.
  assert.equal(mount.querySelector('.prompt-inline-header').hidden, true, 'no duplicate heading');

  approve.click();
  await flush();
  assert.equal(h.writes.length, 1, 'one tap sends exactly one approval.respond');
  assert.deepEqual(h.writes[0], {
    type: 'approval.respond',
    body: { session_id: 'sess-1', approval_id: 'req-9', decision: 'allow' },
    opts: { actionKey: Policy.approvalActionKey('sess-1', 'req-9', 'allow'), text: 'Approve exact approval' },
  });

  // The finally block re-renders the banner, so re-query the (fresh) Deny row.
  h.nodes['detail-alert'].querySelector('[data-detail-approval="deny"]').click();
  await flush();
  assert.equal(h.writes.length, 2, 'Deny sends too');
  assert.deepEqual(h.writes[1], {
    type: 'approval.respond',
    body: { session_id: 'sess-1', approval_id: 'req-9', decision: 'deny' },
    opts: { actionKey: Policy.approvalActionKey('sess-1', 'req-9', 'deny'), text: 'Deny exact approval' },
  });
});

test('the approval sheet renders through renderPromptInto and Approve/Deny send the pinned envelope', async () => {
  const Policy = require('../public/m/command-outcome-policy');
  const h = approvalSurface();
  h.state.approvalSheet = { sessionId: 'sess-1' };
  h.scope.renderApprovalRequestSheet();
  const sheet = h.nodes['approval-request-sheet'];
  assert.equal(sheet.hidden, false);
  const mount = sheet.querySelector('[data-approval-mount]');
  assert.ok(mount, 'the sheet carries the renderer mount');
  assert.ok(mount.querySelector('.prompt-inline'), 'renderPromptInto drew the prompt into the sheet');
  // The sheet's own rows / note / dismiss are unchanged; the renderer draws only the option rows.
  assert.ok(sheet.querySelector('.approval-command'), 'the command row is still drawn by the sheet');
  assert.equal(sheet.querySelector('.sheet-note').textContent, 'Rules are managed on the computer running CTM.');
  assert.ok(sheet.querySelector('[data-detail-alert-dismiss]'), 'Dismiss is still drawn by the sheet');
  const approve = sheet.querySelector('[data-sheet-approval="approve"]');
  assert.ok(approve && sheet.querySelector('[data-sheet-approval="deny"]'), 'both option rows are drawn');
  assert.ok(approve.classList.contains('prompt-option'), 'a sheet row is the ONE shared option row');

  approve.click();
  await flush();
  assert.equal(h.writes.length, 1, 'one tap sends exactly one approval.respond');
  assert.deepEqual(h.writes[0], {
    type: 'approval.respond',
    body: { session_id: 'sess-1', approval_id: 'req-9', decision: 'allow' },
    opts: { actionKey: Policy.approvalActionKey('sess-1', 'req-9', 'allow'), text: 'Approve exact approval' },
  });

  h.nodes['approval-request-sheet'].querySelector('[data-sheet-approval="deny"]').click();
  await flush();
  assert.equal(h.writes.length, 2, 'Deny sends too');
  assert.deepEqual(h.writes[1].body, { session_id: 'sess-1', approval_id: 'req-9', decision: 'deny' });
  assert.equal(h.writes[1].opts.actionKey, Policy.approvalActionKey('sess-1', 'req-9', 'deny'));
});

test('every gate still blocks the tap on the new approval path', async () => {
  // (1) The private lease / detail-workflow-view origin is gone -> nothing is sent.
  let h = approvalSurface({ originCurrent: false });
  h.scope.renderDetailAlert(h.card);
  h.nodes['detail-alert'].querySelector('[data-detail-approval="approve"]').click();
  await flush();
  assert.equal(h.writes.length, 0, 'no origin (lease/workflow view gone) blocks the tap');

  // (2) A send already in flight (state.controlSending) blocks a second tap.
  h = approvalSurface();
  h.state.controlSending = true;
  h.scope.renderDetailAlert(h.card);
  h.nodes['detail-alert'].querySelector('[data-detail-approval="approve"]').click();
  await flush();
  assert.equal(h.writes.length, 0, 'a send already in flight blocks a second tap');

  // (3) A stale/expired approval: the sheet answers only the request it shows.
  h = approvalSurface();
  h.state.approvalSheet = { sessionId: 'sess-1' };
  h.scope.renderApprovalRequestSheet();
  h.state.activeSession = { id: 'sess-2', wait: { kind: 'approval', approval: { requestId: 'req-other', respond: { approve: true, deny: true } } } };
  h.nodes['approval-request-sheet'].querySelector('[data-sheet-approval="approve"]').click();
  await flush();
  assert.equal(h.writes.length, 0, 'a stale sheet sends nothing');
  assert.ok(h.statuses.some((s) => /no longer on screen/.test(s.text)), 'and says why');
  assert.equal(h.state.approvalSheet, null, 'the stale sheet closes');

  // (4) An unreachable hub: the tap is inert and reports, never a silent no-op or a resend loop.
  h = approvalSurface({ enqueue: async () => { throw new Error('hub unreachable'); } });
  h.scope.renderDetailAlert(h.card);
  h.nodes['detail-alert'].querySelector('[data-detail-approval="approve"]').click();
  await flush();
  assert.equal(h.writes.length, 0);
  assert.ok(h.statuses.some((s) => s.kind === 'error' && /hub unreachable/.test(s.text)), 'the failure is reported, not swallowed');

  // (5) The passkey step-up gate: the deps`withStepUp` throws, so a path that asked for one would fail
  // here — it does not, and the tap still sends.
  h = approvalSurface();
  h.scope.renderDetailAlert(h.card);
  h.nodes['detail-alert'].querySelector('[data-detail-approval="approve"]').click();
  await flush();
  assert.equal(h.writes.length, 1, 'the approval is still one tap when the gates pass');
});

test('the mounted card\'s nav hides the skill picker and send menu before submitNav', () => {
  const box = document.createElement('div');
  const mount = document.createElement('div');
  mount.dataset.promptMount = 'true';
  box.appendChild(mount);
  const order = [];
  const ok = Card.mountInlinePrompts(box, {
    current: () => ({
      sessionId: 'sess-1', fingerprint: 'fp-1', generation: 1, actionKey: 'k1', kind: 'menu',
      choice: { title: 'Pick one', flow: { nextIsReview: false, review: false }, options: [{ value: '1', label: 'One' }] },
    }),
    choiceAction: { inFlightKey: '', sentKey: '', stillWaitingKey: '', sentValue: '' },
    outboxEntry: () => null,
    toggles: () => ({}),
    actions: { submitNav: (payload) => { order.push(['nav', payload.direction]); return Promise.resolve(); } },
    beforeNav: () => { order.push(['before']); },
    onFreeText() {},
    submitChoice: () => Promise.resolve(),
    submitForm: () => Promise.resolve(),
    submitAnswers: () => Promise.resolve(),
    onError() {},
  });
  assert.equal(ok, true, 'the mount pass ran');
  const back = mount.querySelector('.terminal-choice-back');
  assert.ok(back, 'the nav row is drawn');
  back.click();
  assert.deepEqual(order, [['before'], ['nav', 'prev']], 'the hide pass runs first, then the nav submit');
});

test('a pending option row again carries aria-pressed, an idle one does not', () => {
  const prompt = Model.fromTerminalChoice({
    sessionId: 'sess-1', fingerprint: 'fp-1', options: [{ value: '1', label: 'One' }, { value: '2', label: 'Two' }],
  });
  prompt.pendingOptionId = '1';
  const container = document.createElement('div');
  Card.renderPromptInto(container, prompt, { onAnswer() {} });
  const rows = container.querySelectorAll('.prompt-option');
  assert.equal(rows[0].getAttribute('aria-pressed'), 'true', 'the pending row is pressed');
  assert.ok(rows[0].classList.contains('pending'));
  assert.equal(rows[1].getAttribute('aria-pressed'), null, 'an idle row is not pressed');
});

// ── Close, and the three settle outcomes ──────────────────────────────────────────────────
test('Close sends one Esc (intent "close") through session.screen_keys and settles "closed"', () => {
  const { sent } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  const entry = Card.close();
  assert.ok(entry);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'session.screen_keys');
  assert.deepEqual(sent[0].body.keys, ['esc']);
  assert.equal(sent[0].body.intent, Model.CLOSE_INTENT, 'Close names its intent, so the server decides it');
  assert.equal(sent[0].body.seen_validator, 'v-fp-A', 'the frame\'s weak validator, not a fingerprint');
  assert.equal(Card.__state().closeState, 'pending');

  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', interactive: { active: false, reason: null, screenClass: 'ready' } }));
  assert.equal(Card.__state().closeState, 'closed', 'a ready composer is the closed outcome');
  assert.equal(Card.isOpen(), false, 'a settled "closed" Close hides the card');
});

test('a changed validator while the screen stays interactive is "stepped back" (no second Esc)', () => {
  const { sent, status } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen' }));
  Card.close();
  // ONE Esc walked out of a panel and a MENU is now up — a screen is still there, but it
  // is a different one (`screen` → `prompt`), so this is a step back, not a close (the step-back rule).
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', validator: 'prompt:deadbeef', screenClass: 'prompt' }));
  assert.equal(Card.__state().closeState, 'stepped_back', 'closeOutcome: a NEW prompt on screen is a step back');
  assert.equal(Card.isOpen(), true, 'a sub-menu stepping back keeps the card up — the owner still has a screen');
  assert.equal(Card.__state().closeBaselineValidator, 'prompt:deadbeef', 'the card re-baselines to the frame now on screen');
  // The old copy claimed the screen "moved on" even when the class had not — the case `escalate`
  // now owns. This sentence is true whichever side of the escalation it is read from.
  assert.equal(status.at(-1)?.text, 'Not back at the prompt — this screen is still up.', 'the owner is told why the card stayed');
  assert.equal(sent.length, 1, 'exactly one Esc was ever sent');

  // Still prompted, and Interrupt stays locked: canInterrupt is gated on `still_open` alone.
  assert.equal(Card.openInterruptConfirm(), false, 'stepped_back never unlocks Interrupt');
});

test('a frame whose class comes back "ready" hides the card, whatever its validator', () => {
  const { sent } = mountCard();
  // The validator does NOT move (same class-shaped value), so only the class can settle this Close.
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen', screenClass: 'prompt' }));
  Card.close();
  Card.onTailFrame(frameOf({
    seq: 2, fingerprint: 'fp-A', validator: 'screen', screenClass: 'ready',
    interactive: { active: false, reason: null, screenClass: 'ready' },
  }));
  assert.equal(Card.__state().closeState, 'closed', 'a ready class is the closed outcome on its own');
  assert.equal(Card.isOpen(), false, 'a settled "closed" Close hides the card');
  assert.equal(sent.length, 1, 'exactly one Esc was ever sent');
});

test('an unchanged screen after PHONE_PROMPT_CLOSE_SETTLE_MS reads "still open"', () => {
  const { advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', validator: 'screen' }));
  Card.close();
  // The Esc changed nothing, so NO further frame arrives — only the settle timer can reach "still
  // open". (A FRAME that keeps the same class is now a layered panel and escalates; the tests below
  // live in tests/phone-prompt-triggers.test.js — this file is at the 1500-line cap.)
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS - 1);
  assert.equal(Card.__state().closeState, 'pending', 'before the settle window');
  advance(1);
  assert.equal(Card.__state().closeState, 'still_open');
  assert.equal(Card.isOpen(), true, 'still_open keeps the card up');
});

test('the Close control is in the header and never inside the key bar', () => {
  const { mount } = mountCard();
  const root = mount.children[0];
  const closeButtons = [];
  const inKeyBar = [];
  const visit = (node, insideKeyBar) => {
    const classes = String(node.className || '').split(/\s+/);
    if (classes.includes('prompt-close')) { closeButtons.push(node); if (insideKeyBar) inKeyBar.push(node); }
    for (const child of node.children || []) visit(child, insideKeyBar || classes.includes('prompt-keybar'));
  };
  visit(root, false);
  assert.equal(closeButtons.length, 1, 'exactly ONE Close control');
  assert.equal(inKeyBar.length, 0, 'Close is never inside the key bar');
  assert.ok(root.querySelector('.prompt-head'));
  assert.equal(root.querySelector('.prompt-head').querySelectorAll('.prompt-close').length, 1);
});

// ── More > Interrupt ──────────────────────────────────────────────────────────────────────
test('Interrupt is offered only after Close read "Still open", and sends exactly one', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  assert.equal(Card.openInterruptConfirm(), false, 'hidden before any Close');

  // A Close that settles "closed" never offers Interrupt: "closed" is the frame's
  // CLASS coming back `ready`/`working` — a moved validator on a still-interactive screen is a step back.
  Card.close();
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', interactive: { active: false, screenClass: 'ready' } }));
  assert.equal(Card.__state().closeState, 'closed');
  assert.equal(Card.openInterruptConfirm(), false, 'hidden when Close settled "closed"');

  // A fresh Close on a screen that does not change reads "Still open", and only then is Interrupt
  // offered. The Esc changed nothing, so no further frame arrives — the settle TIMER reads "still open".
  Card.open('sess-1', { reason: 'manual' });
  Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-A' }));
  Card.close();
  const closeKey = sent[sent.length - 1].opts.actionKey;
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  // The Esc must be acknowledged before Interrupt is offered.
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { result: { ok: true, input_seq: 3 } } });
  assert.equal(Card.openInterruptConfirm(), true, 'offered once Close read "Still open" and the Esc ack arrived');

  const before = sent.length;
  const entry = Card.sendInterrupt();
  assert.ok(entry);
  assert.equal(sent.length, before + 1);
  assert.equal(sent[sent.length - 1].type, 'session.screen_keys');
  assert.deepEqual(sent[sent.length - 1].body.keys, ['interrupt']);
  // The phone never sends two in a row.
  assert.equal(Card.sendInterrupt(), null);
  assert.equal(sent.length, before + 1);
});

test('the key bar names no Ctrl-C / interrupt', () => {
  assert.equal(Card.KEY_BAR.some((key) => key.name === 'interrupt'), false);
  const { mount } = mountCard();
  const names = [];
  const visit = (node) => {
    if (node.dataset && node.dataset.screenKey) names.push(node.dataset.screenKey);
    for (const child of node.children || []) visit(child);
  };
  visit(mount.children[0].querySelector('.prompt-keybar'));
  assert.equal(names.includes('interrupt'), false);
  assert.deepEqual(names, ['esc', 'tab', 'shift_tab', 'left', 'up', 'down', 'right', 'enter']);
});

// `open()` is now an entry point for a session the card may have rendered before (the
// refusal auto-open reaches it for an id the phone was not showing), so the transient overflow UI must
// not survive it — an open "More" menu, or an Interrupt confirm left armed, would otherwise reappear on
// the freshly opened card. Both flags are cleared exactly as `reset()` clears them.
test('open() clears the overflow menu and its Interrupt confirm', () => {
  const { advance, sent } = mountCard();
  // The real path to an armed confirm: Close must have read "still open" and its Esc ack arrived.
  Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-A' }));
  Card.close();
  const closeKey = sent[sent.length - 1].opts.actionKey;
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { result: { ok: true, input_seq: 3 } } });
  assert.equal(Card.toggleMenu(true), true, 'the overflow menu is open');
  assert.equal(Card.openInterruptConfirm(), true, 'and its Interrupt confirm is armed');
  assert.equal(Card.__state().menuOpen, true);
  assert.equal(Card.__state().interruptConfirm, true);

  Card.open('sess-2', { reason: 'refusal' }); // a session this card has never shown
  assert.equal(Card.__state().menuOpen, false, 'a new open never inherits an open menu');
  assert.equal(Card.__state().interruptConfirm, false, 'nor an armed Interrupt confirm');
  assert.equal(Card.__dom().menu.hidden, true, 'and the DOM follows the state on that same open');
  assert.equal(Card.__dom().confirm.hidden, true);
});

// ── One input in flight, and after_input_seq ───────────────────────────────────────
test('one screen key in flight — the next tap waits for a newer frame', () => {
  const { sent } = mountCard();
  Card.onTailFrame(frameOf({ seq: 4, fingerprint: 'fp-A' }));
  Card.sendKey('down');
  assert.equal(sent.length, 1);
  assert.equal(Card.sendKey('down'), null, 'blocked while the first is in flight');
  assert.equal(sent.length, 1);
  Card.onTailFrame(frameOf({ seq: 5, fingerprint: 'fp-B' }));
  assert.ok(Card.sendKey('down'), 'released by a newer frame');
  assert.equal(sent.length, 2);
});

test('the next envelope carries after_input_seq from the last ack', () => {
  const { sent } = mountCard();
  Card.onTailFrame(frameOf({ seq: 4, fingerprint: 'fp-A', prompt: { rows: [{ row: 1, text: 'Yes', selected: true }], selectedRow: 1 } }));
  Card.onAnswer('1');
  assert.equal(sent[0].body.after_input_seq, undefined, 'no ack seen yet');
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1' }, { result: { result: { ok: true, input_seq: 7 } } });
  assert.equal(Card.__state().prompt.lastInputSeq, 7);
  Card.onTailFrame(frameOf({ seq: 5, fingerprint: 'fp-B', prompt: { rows: [{ row: 1, text: 'Yes', selected: true }], selectedRow: 1 } }));
  Card.onAnswer('1');
  assert.equal(sent[sent.length - 1].body.after_input_seq, 7, 'stamped automatically, never typed');
});

test('model: inputReleased waits for a newer frame or the 700 ms fallback', () => {
  assert.equal(Model.inputReleased({ sentSeq: 5, lastFrameSeq: 6, sentAt: 0, nowMs: 10 }), true);
  assert.equal(Model.inputReleased({ sentSeq: 5, lastFrameSeq: 5, sentAt: 0, nowMs: 10 }), false);
  assert.equal(Model.inputReleased({ sentSeq: 5, lastFrameSeq: 5, sentAt: 0, nowMs: 800 }), true);
});

test('model: canInterrupt gates on the close state, the switch and the repeat window', () => {
  assert.equal(Model.canInterrupt({ closeState: 'still_open', nowMs: 0 }), true);
  assert.equal(Model.canInterrupt({ closeState: 'closed', nowMs: 0 }), false);
  assert.equal(Model.canInterrupt({ closeState: 'pending', nowMs: 0 }), false, 'only "still_open" opens Interrupt');
  assert.equal(Model.canInterrupt({ closeState: 'stepped_back', nowMs: 5 * 60 * 1000 }), false, 'stepped_back never opens Interrupt');
  assert.equal(Model.canInterrupt({ closeState: 'still_open', nowMs: 0, enabled: false }), false);
  assert.equal(Model.canInterrupt({ closeState: 'still_open', nowMs: 1000, lastInterruptAt: 0 }), false);
  assert.equal(Model.canInterrupt({ closeState: 'still_open', nowMs: 5000, lastInterruptAt: 0 }), true);
});

test('model: restoreScreenInputEntry puts a screen envelope body back after the shared outbox strips it', () => {
  const entry = Model.restoreScreenInputEntry(
    { type: 'session.screen_keys', body: { session_id: 'sess-1' }, command: { type: 'session.screen_keys', body: { session_id: 'sess-1' } } },
    { type: 'session.screen_keys', body: { session_id: 'sess-1', keys: ['esc'], intent: 'close', seen_validator: 'screen' } },
  );
  assert.deepEqual(entry.body, { session_id: 'sess-1', keys: ['esc'], intent: 'close', seen_validator: 'screen' });
  assert.deepEqual(entry.command.body, entry.body);
  // A non-screen type is returned untouched.
  const other = { type: 'approval.respond', body: { session_id: 's', approval_id: 'a', decision: 'allow' } };
  assert.equal(Model.restoreScreenInputEntry(other, other), other);
});

// ── The Close settle timer, the card-level ack, and the tap counter ────────────
test('Close settles "still open" from its own timer when the screen never changes', () => {
  const { sent, advance, pendingTimers } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  Card.close();
  const closeKey = sent[sent.length - 1].opts.actionKey;
  assert.equal(Card.__state().closeState, 'pending');
  assert.equal(pendingTimers(), 2, 'Close arms its settle timer AND the 1 s repaint tick');
  // No further frame arrives (Esc did nothing) — only the timer can reach "still open".
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  assert.equal(pendingTimers(), 0, 'the timer is cleared once it settled');
  // A still-open card is only interruptible once the Esc ack has arrived.
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { result: { ok: true, input_seq: 1 } } });
  assert.equal(Card.openInterruptConfirm(), true, 'Interrupt is reachable with no new frame once the Esc ack arrives');

  // A frame whose class comes back `ready` before the timer wins the race, and clears it.
  Card.open('sess-1', { reason: 'manual' });
  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-A' }));
  Card.close();
  assert.equal(pendingTimers(), 2, 'the settle timer plus the 1 s repaint tick');
  Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-B', interactive: { active: false, screenClass: 'ready' } }));
  assert.equal(Card.__state().closeState, 'closed');
  assert.equal(pendingTimers(), 0, 'the timer is cleared by the frame that settled it');
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS + 1);
  assert.equal(Card.__state().closeState, 'closed', 'a cleared timer never fires');
});

test('after_input_seq is stamped on every screen envelope, prompt or no prompt', () => {
  const { sent, advance } = mountCard();
  // A status panel: the frame carries no menu, so `state.prompt` stays null.
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  assert.equal(Card.__state().prompt, null);

  // Close reads "Still open" through the timer, then the ack lands with no prompt present. The ack is
  // matched to the Close tap by its OWN action key, which is what makes Interrupt allowable.
  Card.close();
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  const closeKey = sent[sent.length - 1].opts.actionKey;
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { result: { ok: true, input_seq: 7 } } });
  assert.equal(Card.__state().lastInputSeq, 7, 'the ack is recorded even with no prompt');
  assert.equal(Card.openInterruptConfirm(), true);
  Card.sendInterrupt();
  const interrupts = sent.filter((s) => s.type === 'session.screen_keys' && s.body.keys[0] === 'interrupt');
  assert.equal(interrupts.length, 1, 'exactly one interrupt envelope');
  assert.equal(interrupts[0].body.after_input_seq, 7, 'the interrupt carries the Close ack seq');
  assert.deepEqual(interrupts[0].body.keys, ['interrupt']);
  assert.equal(Card.sendInterrupt(), null, 'never two interrupts in a row');

  // Two identical `down` taps: the second carries the first tap's ack seq; the re-open's ack is what sticks (7).
  Card.open('sess-1', { reason: 'manual' });
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  Card.sendKey('down');
  assert.equal(sent[sent.length - 1].body.after_input_seq, 7, 'the same-session re-open kept the earlier ack');
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1' }, { result: { result: { ok: true, input_seq: 9 } } });
  advance(700);
  Card.sendKey('down');
  assert.equal(sent[sent.length - 1].body.after_input_seq, 9, 'the second tap carries the first ack');

  // The other two screen envelopes are stamped the same way, so "every screen envelope" is true.
  advance(Model.PHONE_PROMPT_IN_FRAME_SETTLE_MS);
  Card.__dom().input.value = 'ls -la';
  Card.sendText(true);
  assert.equal(sent[sent.length - 1].type, 'session.screen_text');
  assert.equal(sent[sent.length - 1].body.after_input_seq, 9, 'typed text carries the ack seq');

  Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-A', prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }));
  Card.onAnswer('1');
  assert.equal(sent[sent.length - 1].type, 'session.screen_click');
  assert.equal(sent[sent.length - 1].body.after_input_seq, 9, 'a click envelope carries the ack seq');
});

test('two identical taps with no frame between get two distinct action keys', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  Card.sendKey('down');
  advance(Model.PHONE_PROMPT_IN_FRAME_SETTLE_MS); // release the in-flight input, still no new frame
  Card.sendKey('down');
  assert.equal(sent.length, 2);
  assert.ok(sent[0].opts.actionKey);
  assert.notEqual(sent[0].opts.actionKey, sent[1].opts.actionKey, 'a per-card counter, not the frame seq');
});

// A re-opened card keeps the server's ack.
// This file is at its 1500-line cap (lint/file-size.config.json — never raised), so the three client
// behaviours share one test; the 390x844 end-to-end proof is scenarios/mobile-slash-acceptance.spec.js.
function screenPromptFrame(o = {}) { return frameOf({ id: o.id, seq: o.seq, fingerprint: o.fp || 'fp-A', prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }); }
test('a re-open keeps the ack and mints fresh action keys; a session switch starts ack-free', () => {
  const { sent } = mountCard(); // opened on sess-1
  const tap = (id, seq, fp) => { Card.onTailFrame(screenPromptFrame({ id, seq, fingerprint: fp })); Card.onAnswer('1'); return sent[sent.length - 1].opts.actionKey; };
  const ack = (key, seq) => Card.onOutboxResult({ type: 'session.screen_click', sessionId: 'sess-1', actionKey: key }, { result: { result: { ok: true, input_seq: seq } } });
  const k1 = tap('sess-1', 1, 'fp-A'); ack(k1, 5); assert.equal(Card.__state().lastInputSeq, 5, 'the write minted seq 5');
  Card.dismiss(); Card.open('sess-1', { reason: 'slash-send' }); // the command committed; `/model` re-opens
  assert.equal(Card.__state().lastInputSeq, 5, 'a same-session re-open keeps the ack');
  const k2 = tap('sess-1', 2, 'fp-A'); assert.equal(sent[sent.length - 1].body.after_input_seq, 5, 'the reopened tap carries it');
  Card.open('sess-2', { reason: 'manual' }); assert.equal(Card.__state().lastInputSeq, null, 'a SWITCH starts ack-free');
  const k3 = tap('sess-2', 3, 'fp-B'); assert.equal(sent[sent.length - 1].body.after_input_seq, undefined, 'no ack for sess-2');
  Card.open('sess-1', { reason: 'manual' });
  const k4 = tap('sess-1', 4, 'fp-A'); assert.equal(new Set([k1, k2, k3, k4]).size, 4, 'keys A → B → A are all distinct');
});

test('wantsScreen is true only while the card is open on that session', () => {
  mountCard();
  assert.equal(Card.wantsScreen('sess-1'), true);
  assert.equal(Card.wantsScreen('other'), false);
  assert.equal(Card.wantsScreen(''), false);
  Card.dismiss();
  assert.equal(Card.wantsScreen('sess-1'), false, 'closed -> no opt-in');
});

test('both app.js subscribe-terminal-tail senders re-send the opt-in via wantsScreen', () => {
  const source = fs.readFileSync(path.join(CTM_DIR, 'public/m/app.js'), 'utf8');
  const lines = source.split('\n').filter((line) => line.includes("type: 'subscribe-terminal-tail'"));
  assert.equal(lines.length, 2, 'exactly the two known senders');
  for (const line of lines) {
    // The senders now OR the trigger machine's wantsScreen — the detail session
    // opts into styled screens even before the card opens, so the trigger can read `screen.interactive`.
    // The card's own wantsScreen (open on that session) is unchanged.
    assert.match(line, /window\.CTMPromptCard\?\.wantsScreen\?\.\([^)]*\) \|\| window\.CTMPromptCardTriggers\?\.wantsScreen\?\.\([^)]*\)/, line);
    assert.match(line, /\? \{ screen: true \} : \{\}/, line);
  }
});

test('a far-row refusal uses the phone\'s own sentence, never the screen_changed copy', () => {
  const { sent, status } = mountCard();
  // A row beyond the 16-key envelope, so the model refuses the tap client-side.
  Card.onTailFrame(frameOf({
    seq: 1, fingerprint: 'fp-A', encoding: 'x10',
    prompt: { rows: [{ row: 40, text: 'x' }], selectedRow: 0 },
  }));
  Card.onAnswer('40');
  assert.equal(sent.length, 0, 'nothing is handed to the outbox for a far row');
  assert.equal(status.length, 1);
  assert.match(status[0].text, /too far to reach in one tap/);
  assert.doesNotMatch(status[0].text, /screen changed/i);
});

test('the shared registry copy comes from `fallback`, and `retry: "never"` hides the retry', () => {
  const { mount } = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = { specFor: () => ({ fallback: 'Registry sentence.', retry: 'never' }) };
  try {
    Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', prompt: { rows: [{ row: 1, text: 'Yes', selected: true }], selectedRow: 1 } }));
    Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1' }, { result: { result: { error: 'screen_input_repeat' } } });
    const dom = Card.__dom();
    assert.equal(dom.refuseText.textContent, 'Registry sentence.');
    assert.equal(dom.retry.hidden, true, 'retry: "never" hides the retry control');
    assert.ok(mount);
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

// ── The timer repaints, the Close ack gate, the refusal path, the leaks ──
test('the settle timer paints "Still open", the overflow and the Interrupt item with no frame', () => {
  const { advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  Card.close();
  // No further frame ever arrives (Esc changed nothing): only the client timer can reach "still open".
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  const dom = Card.__dom();
  assert.equal(dom.stillOpen.hidden, false, 'the "Still open" line is painted from the timer path');
  assert.equal(dom.overflow.hidden, false, 'the More overflow is revealed without a new frame');
  Card.toggleMenu(true);
  assert.equal(dom.interruptItem.hidden, false, 'the Interrupt item is shown');
  for (let node = dom.interruptItem; node; node = node.parentNode) {
    assert.notEqual(node.hidden, true, 'every ancestor of the Interrupt item is visible');
  }
});

test('Interrupt waits for the Close ack; the ack unblocks it and the interrupt carries that seq', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  Card.close();
  const closeKey = sent[sent.length - 1].opts.actionKey;
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  // The Esc is not acknowledged yet, so Interrupt is offered but not tappable.
  assert.equal(Card.openInterruptConfirm(), false, 'Interrupt is not allowed before the Esc ack');
  assert.equal(Card.__dom().interruptItem.disabled, true, 'the item is shown disabled');
  assert.equal(Card.__dom().interruptWaiting.hidden, false, 'the waiting line is shown');
  // The ack for THIS card's Close tap arrives (matched by its own action key).
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { result: { ok: true, input_seq: 9 } } });
  assert.equal(Card.openInterruptConfirm(), true, 'the ack unblocks Interrupt');
  Card.sendInterrupt();
  const interrupt = sent.filter((s) => s.body.keys && s.body.keys[0] === 'interrupt').pop();
  assert.equal(interrupt.body.after_input_seq, 9, 'the interrupt carries the Esc ack seq');
});

test('model: canInterrupt requires closeAcked, which defaults to true', () => {
  assert.equal(Model.canInterrupt({ closeState: 'still_open', nowMs: 0 }), true);
  assert.equal(Model.canInterrupt({ closeState: 'still_open', closeAcked: true, nowMs: 0 }), true);
  assert.equal(Model.canInterrupt({ closeState: 'still_open', closeAcked: false, nowMs: 0 }), false);
});

// ── Follow-ups: a refused Close is not an ack; a foreign ack; the overflow line ──
test('a refused Close ends the attempt, never reads "still open", and keeps Interrupt hidden', () => {
  const { sent, advance, pendingTimers } = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
    Card.close();
    const closeKey = sent[sent.length - 1].opts.actionKey;
    assert.equal(Card.__state().closeState, 'pending');
    // The exact refusal shape app.js's failure path sends for a write that never happened.
    Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { ok: false, error: 'session_input_in_flight', input_seq: 4 } });
    assert.equal(Card.__state().closeAcked, false, 'a refusal is not an acknowledgement');
    assert.equal(Card.__state().closeState, null, 'the Close attempt ended');
    assert.equal(pendingTimers(), 0, 'the settle timer was cleared');
    assert.equal(Card.__state().lastInputSeq, 4, 'the refusal input_seq is still recorded');
    const dom = Card.__dom();
    assert.equal(dom.refuseRow.hidden, false, 'the refusal is shown');
    assert.equal(dom.refuseText.textContent, OutcomeCodes.specFor('session_input_in_flight').fallback);
    // Time passes; the attempt is over, so it can never become "still open".
    advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS + 1);
    assert.notEqual(Card.__state().closeState, 'still_open');
    assert.equal(dom.overflow.hidden, false, 'More ▾ is always available, whatever the Close walk did');
    assert.equal(Card.openInterruptConfirm(), false, 'Interrupt stays hidden');
    assert.ok(Card.close(), 'the owner can tap Close again');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

test('a successful Close ack still unlocks Interrupt after the settle timer', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  Card.close();
  const closeKey = sent[sent.length - 1].opts.actionKey;
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { result: { ok: true, input_seq: 2 } } });
  assert.equal(Card.__state().closeAcked, true);
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  assert.equal(Card.openInterruptConfirm(), true, 'Interrupt is allowed after a successful Close');
});

test('an ack for a different action key leaves closeAcked false', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  Card.close();
  const closeKey = sent[sent.length - 1].opts.actionKey;
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  // A DIFFERENT entry's action key never acknowledges THIS Close tap.
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: 'someone-elses-tap' }, { result: { result: { ok: true, input_seq: 5 } } });
  assert.equal(Card.__state().closeAcked, false, 'a foreign action key never acknowledges the Close');
  assert.equal(Card.openInterruptConfirm(), false);
  // The Close tap's OWN key still acknowledges it.
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { result: { ok: true, input_seq: 5 } } });
  assert.equal(Card.openInterruptConfirm(), true);
});

test('the overflow line waits for the Esc until the Close ack arrives', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  Card.close();
  const closeKey = sent[sent.length - 1].opts.actionKey;
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  assert.equal(Card.__state().closeState, 'still_open');
  const dom = Card.__dom();
  assert.equal(dom.interruptWaiting.hidden, false, 'shown while the Close ack is missing');
  assert.match(dom.interruptWaiting.textContent, /confirm the Esc/);
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { result: { ok: true, input_seq: 3 } } });
  assert.equal(dom.interruptWaiting.hidden, true, 'hidden once the ack arrived and Interrupt is allowed');
});

test('inside the post-Interrupt repeat window the line says the interrupt was sent', () => {
  const { clock, sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  Card.close();
  const closeKey = sent[sent.length - 1].opts.actionKey;
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { result: { ok: true, input_seq: 3 } } });
  assert.ok(Card.sendInterrupt());
  assert.equal(Card.__state().lastInterruptAt, clock.ms);
  const dom = Card.__dom();
  assert.equal(Card.openInterruptConfirm(), false, 'blocked inside the repeat window');
  assert.equal(dom.interruptWaiting.hidden, false, 'shown in the repeat window');
  assert.match(dom.interruptWaiting.textContent, /Wait a few seconds/);
  assert.doesNotMatch(dom.interruptWaiting.textContent, /confirm the Esc/);
});

// The card's own nodes with an author `display` (links/refuserow/digit-row) must still hide.
test('app.css scopes a [hidden] rule to the card with !important', () => {
  const css = fs.readFileSync(path.join(CTM_DIR, 'public/m/app.css'), 'utf8');
  assert.match(css, /#prompt-card\s+\[hidden\]\s*\{[^}]*display:\s*none\s*!important/,
    'the card scopes [hidden] { display: none !important } so a setHidden node really hides on device');
});

// ── A card-level Close refusal offers no Retry, and never goes stale ───────
test('a card-level (Close) refusal offers no Retry, so no menu answer is sent', () => {
  const { sent } = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    // A menu IS on screen, so a visible Retry would answer ITS selected option.
    Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }));
    Card.close();
    const closeKey = sent[sent.length - 1].opts.actionKey;
    const before = sent.length;
    Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { ok: false, error: 'session_input_in_flight', input_seq: 4 } });
    const dom = Card.__dom();
    assert.equal(dom.refuseRow.hidden, false, 'the Close refusal is shown');
    assert.equal(dom.retry.hidden, true, 'a card-level refusal offers no Retry');
    assert.equal(sent.length, before, 'the refusal itself sends no envelope');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

test('a new fingerprint drops a card-level Close refusal; the same screen keeps it', () => {
  const { sent } = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
    Card.close();
    const closeKey = sent[sent.length - 1].opts.actionKey;
    Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { ok: false, error: 'session_input_in_flight', input_seq: 4 } });
    assert.equal(Card.__dom().refuseRow.hidden, false, 'the Close refusal is shown');
    // A frame still on fp-A keeps the message: it still describes the screen on the phone.
    Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-A' }));
    assert.equal(Card.__dom().refuseRow.hidden, false, 'the same screen keeps the refusal');
    // A frame with a NEW fingerprint means the owner has left that screen behind.
    Card.onTailFrame(frameOf({ seq: 3, fingerprint: 'fp-B' }));
    assert.equal(Card.__dom().refuseRow.hidden, true, 'a new screen drops the stale refusal');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

// ── The positive rule — ONLY a refused OPTION ANSWER marks the prompt refused ────────
test('a refused key-bar tap is card-level — no Retry, and no tap sends a menu answer', () => {
  const { sent } = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    // A menu IS on screen, so a visible Retry would answer ITS selected option.
    Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }));
    Card.sendKey('down');
    const key = sent[sent.length - 1].opts.actionKey;
    const before = sent.length;
    Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: key }, { result: { ok: false, error: 'session_input_in_flight', input_seq: 5 } });
    const dom = Card.__dom();
    assert.equal(dom.refuseRow.hidden, false, 'the key refusal is shown');
    assert.equal(dom.retry.hidden, true, 'a card-level refusal offers no Retry');
    assert.equal(sent.length, before, 'the refusal itself sends no envelope');
    // Even a tap on the (on-device hidden) Retry sends nothing: it is not a prompt-level refusal, so
    // retryLastRefused() is inert and never answers the menu the owner did not mean to answer.
    dom.retry.click();
    assert.equal(sent.length, before, 'no envelope is sent on any tap of the row');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

// The tapped row differs from the frame's highlighted row, so a Retry that re-answers
// "the selected option" (parent-card behaviour) would send the WRONG row. This fails on the parent card.
test('Retry re-answers the row the owner tapped, never the highlighted row', () => {
  const { sent, advance } = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', prompt: { rows: [
      { row: 1, text: '  1. Yes', selected: true },
      { row: 3, text: '  3. Three', selected: false },
    ], selectedRow: 1 } }));
    Card.onAnswer('3');
    assert.equal(sent[sent.length - 1].type, 'session.screen_click', 'an SGR menu answers with one click');
    assert.equal(sent[sent.length - 1].body.row, 3, 'the TAPPED row is sent');
    const tapKey = sent[sent.length - 1].opts.actionKey;
    Card.onOutboxResult({ type: 'session.screen_click', sessionId: 'sess-1', actionKey: tapKey }, { result: { ok: false, error: 'session_input_in_flight', input_seq: 6 } });
    const dom = Card.__dom();
    assert.equal(dom.refuseRow.hidden, false, 'the answer refusal is shown');
    assert.equal(dom.retry.hidden, false, 'a prompt-level refusal offers Retry');
    // The refused tap is still "in flight" until the screen catches up (or 700 ms); let it release
    // so the Retry can actually answer.
    advance(800);
    const before = sent.length;
    dom.retry.click();
    assert.equal(sent.length, before + 1, 'Retry re-answers the option');
    const resent = sent[sent.length - 1];
    assert.equal(resent.type, 'session.screen_click');
    assert.equal(resent.body.row, 3, 'the TAPPED row, not the highlighted row 1');
    assert.equal(resent.body.after_input_seq, 6, 'the retry carries the refusal seq');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

// A refusal that arrives after the screen has moved on must never refuse the NEW menu.
test('a late refusal for an old answer never refuses a newer prompt', () => {
  const { sent } = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }));
    Card.onAnswer('1');
    const oldKey = sent[sent.length - 1].opts.actionKey;
    // A newer frame brings a DIFFERENT prompt on a different fingerprint.
    Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-B', prompt: { rows: [{ row: 5, text: '  5. Five', selected: true }], selectedRow: 5 } }));
    const before = sent.length;
    // The fp-A tap's refusal lands only now (late).
    Card.onOutboxResult({ type: 'session.screen_click', sessionId: 'sess-1', actionKey: oldKey }, { result: { ok: false, error: 'screen_changed', input_seq: 7 } });
    assert.equal(Card.__state().prompt.state, 'idle', 'the newer prompt is NOT refused');
    const dom = Card.__dom();
    assert.equal(dom.retry.hidden, true, 'no Retry for a stale answer refusal');
    dom.retry.click();
    assert.equal(sent.length, before, 'no envelope is sent on any tap of the row');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

// The phone's own far-row refusal carries no retry, so even a programmatic tap on the
// (on-device hidden) Retry must send nothing — the invariant lives in code, not only in the CSS.
test('a programmatic Retry after the local far-row refusal sends nothing', () => {
  const { sent } = mountCard();
  // Non-SGR (x10): tapping the far row 40 is refused by the phone itself, with no registry row.
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', encoding: 'x10', prompt: { rows: [
    { row: 1, text: '  1. Yes', selected: true },
    { row: 40, text: 'far' },
  ], selectedRow: 1 } }));
  Card.onAnswer('40');
  assert.equal(sent.length, 0, 'the far row is refused locally — nothing is sent');
  const dom = Card.__dom();
  assert.equal(dom.refuseRow.hidden, false, 'the far-row refusal is shown');
  assert.equal(dom.retry.hidden, true, 'the local far-row refusal offers no Retry');
  dom.retry.click();
  assert.equal(sent.length, 0, 'even a programmatic Retry sends nothing');
});

// This exercises the CARD's refusal handling (onOutboxResult → refuse row +
// `input_seq`), not the app.js change — the name says so, and the source-text test below is the
// guard for the app line.
test('card refusal handling: onOutboxResult paints the refuse row and records its input_seq', () => {
  const { sent } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A', prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }));
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    // The exact shape the app's failure path now hands over: `{ result: { ok:false, error, input_seq } }`.
    Card.onOutboxResult(
      { type: 'session.screen_keys', sessionId: 'sess-1' },
      { result: { ok: false, error: 'screen_input_repeat', input_seq: 9 } },
    );
    const dom = Card.__dom();
    assert.equal(dom.refuseRow.hidden, false, 'the refuse row is shown');
    assert.equal(dom.refuseText.textContent, OutcomeCodes.specFor('screen_input_repeat').fallback);
    assert.equal(Card.__state().lastInputSeq, 9, 'the refusal input_seq is recorded too');
    // The next deliberate tap carries the refusal's seq, so it is not refused again.
    Card.onTailFrame(frameOf({ seq: 2, fingerprint: 'fp-A', prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }));
    Card.onAnswer('1');
    assert.equal(sent[sent.length - 1].body.after_input_seq, 9);
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

test('app.js hands a refusal to the card from its failure path', () => {
  const source = fs.readFileSync(path.join(CTM_DIR, 'public/m/app.js'), 'utf8');
  const start = source.indexOf('function markRemoteOutboxFailure(entry, err)');
  assert.ok(start >= 0, 'app.js defines markRemoteOutboxFailure');
  const end = source.indexOf('\n  }\n', start);
  assert.ok(end > start, 'the function body is bounded');
  const body = source.slice(start, end);
  // The failure path reaches the card through `globalThis` — the test above evals this
  // function where `window` does not exist (in a browser the two are the same object).
  assert.match(body, /globalThis\.CTMPromptCard\?\.onOutboxResult\?\.\(/, 'the failure path calls onOutboxResult');
  assert.match(body, /!remoteOutboxEntryIsMessage\(entry\)/, 'and only for a non-message entry');
});

test('open(B) while open on A unsubscribes A first', () => {
  const { ws } = mountCard();
  assert.deepEqual(ws[0], { type: 'subscribe-terminal-tail', sessionId: 'sess-1', screen: true });
  Card.open('sess-2', { reason: 'manual' });
  assert.deepEqual(ws[1], { type: 'unsubscribe-terminal-tail', sessionId: 'sess-1' }, 'A is unsubscribed');
  assert.deepEqual(ws[2], { type: 'subscribe-terminal-tail', sessionId: 'sess-2', screen: true }, 'B is subscribed');
  assert.equal(Card.wantsScreen('sess-1'), false);
  assert.equal(Card.wantsScreen('sess-2'), true);
});

test('open() on a different session clears the Interrupt repeat window', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  Card.close();
  const closeKey = sent[sent.length - 1].opts.actionKey;
  advance(Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
  Card.onOutboxResult({ type: 'session.screen_keys', sessionId: 'sess-1', actionKey: closeKey }, { result: { result: { ok: true, input_seq: 1 } } });
  assert.ok(Card.sendInterrupt(), 'the interrupt is sent on session A');
  assert.notEqual(Card.__state().lastInterruptAt, null);
  Card.open('sess-2', { reason: 'manual' });
  assert.equal(Card.__state().lastInterruptAt, null, 'the window does not follow the card to session B');
});

test('the sent log is capped at the last 50 envelopes', () => {
  const { sent, advance } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, fingerprint: 'fp-A' }));
  for (let i = 0; i < 60; i += 1) {
    Card.sendKey('down');
    advance(Model.PHONE_PROMPT_IN_FRAME_SETTLE_MS);
  }
  assert.equal(sent.length, 60, 'the outbox saw every tap');
  assert.equal(Card.__state().sent.length, 50, 'the card keeps only the newest 50');
});

test('renderLinks keeps only http(s) destinations and drops every other scheme', () => {
  mountCard();
  Card.onTailFrame({ id: 'sess-1', seq: 1, screen: screenOf({ links: [
    { url: 'https://example.invalid/a' },
    { url: 'javascript:alert(1)' },
    { url: 'http://example.invalid/b' },
    { url: 'ftp://example.invalid/c' },
  ] }) });
  const dom = Card.__dom();
  const anchors = dom.links.querySelectorAll('.prompt-link-open');
  assert.equal(anchors.length, 2, 'only the two http(s) links are rendered');
  assert.deepEqual(anchors.map((a) => a.getAttribute('href')), ['https://example.invalid/a', 'http://example.invalid/b']);
  assert.equal(dom.links.hidden, false);

  Card.onTailFrame({ id: 'sess-1', seq: 2, screen: screenOf({ fingerprint: 'fp-B', links: [{ url: 'javascript:alert(1)' }] }) });
  assert.equal(Card.__dom().links.children.length, 0, 'a scheme-only link list renders nothing');
  assert.equal(Card.__dom().links.hidden, true, 'and the links row is hidden');
});

// ── The opt-in / opt-out subscription ────────────────────────────────────────────────────
test('the card opts into screen frames on open and out on dismiss', () => {
  const { ws } = mountCard();
  assert.deepEqual(ws[0], { type: 'subscribe-terminal-tail', sessionId: 'sess-1', screen: true });
  Card.dismiss();
  assert.deepEqual(ws[1], { type: 'unsubscribe-terminal-tail', sessionId: 'sess-1' });
  assert.equal(Card.isOpen(), false);
});

// ── No innerHTML from frame data ─────────────────────────────────────────────────────────
test('neither new file assigns innerHTML/outerHTML or writes markup from frame data', () => {
  for (const rel of ['public/js/core/phone-prompt.js', 'public/m/prompt-card.js', 'public/m/prompt-card-screen.js']) {
    const source = fs.readFileSync(path.join(CTM_DIR, rel), 'utf8');
    assert.doesNotMatch(source, /\.innerHTML\s*=/, `${rel}: assigns innerHTML`);
    assert.doesNotMatch(source, /\.outerHTML\s*=/, `${rel}: assigns outerHTML`);
    assert.doesNotMatch(source, /insertAdjacentHTML/, `${rel}: uses insertAdjacentHTML`);
    assert.doesNotMatch(source, /document\.write\b/, `${rel}: uses document.write`);
  }
});

// ── Both files are listed where the shell loads them ──────────────────────────────────────
test('public/m/index.html loads both files and MOBILE_SHELL_FILES names them', () => {
  const html = fs.readFileSync(path.join(CTM_DIR, 'public/m/index.html'), 'utf8');
  const prompt = html.indexOf('<script src="/js/core/phone-prompt.js');
  const card = html.indexOf('<script src="/m/prompt-card.js');
  const app = html.indexOf('<script src="/m/app.js');
  assert.ok(prompt > 0 && card > 0, 'both script tags are present');
  assert.ok(prompt < card, 'phone-prompt.js loads before prompt-card.js');
  assert.ok(card < app, 'both load before app.js');

  const init = fs.readFileSync(path.join(CTM_DIR, 'server/init/12.js'), 'utf8');
  assert.match(init, /'packages\/ctm\/public\/js\/core\/phone-prompt\.js'/);
  assert.match(init, /'packages\/ctm\/public\/m\/prompt-card\.js'/);
  // The split-out screen module loads before the card that requires it, and both
  // shell lists name it like its siblings.
  const screen = html.indexOf('<script src="/m/prompt-card-screen.js');
  assert.ok(screen > 0 && screen < card, 'prompt-card-screen.js loads before prompt-card.js');
  assert.match(init, /'packages\/ctm\/public\/m\/prompt-card-screen\.js'/);
  assert.match(fs.readFileSync(path.join(CTM_DIR, 'public/m/sw.js'), 'utf8'), /'\/m\/prompt-card-screen\.js\?v=__CTM_MOBILE_ASSET__'/);
});

// ── The card body is never
// blank. Every state renders exactly ONE visible, non-empty body block — a phone
// sentence, the rows, or the terminal pane — and a refusal sentence is always shown BESIDE that body.
// Several trigger cases are asserted in tests/phone-prompt-triggers.test.js instead: this file is
// already at the 1500-line cap, so the same split that created that file applies to the new cases.
function bodyOf() {
  const dom = Card.__dom();
  const body = !dom.stateText.hidden ? { kind: 'text', text: String(dom.stateText.textContent || '') }
    : !dom.options.hidden ? { kind: 'rows', text: String(dom.options.textContent || '') }
      : !dom.pane.hidden ? { kind: 'pane', text: String(dom.grid.textContent || '') } : { kind: 'none', text: '' };
  assert.notEqual(body.kind, 'none', 'exactly one body block is visible');
  assert.notEqual(body.text.trim(), '', 'the visible body is never blank');
  return body;
}

function guardedKeys() {
  return Card.__dom().keybar.querySelectorAll('.prompt-key').filter((node) => node.dataset && node.dataset.screenKey);
}

test('a working turn says so AND keeps the terminal pane visible', () => {
  mountCard();
  Card.onTailFrame(frameOf({ seq: 1, validator: 'working', interactive: { active: false, reason: 'working', screenClass: 'working' }, lines: [[['working turn', 0, null, null]]] }));
  const dom = Card.__dom();
  assert.equal(dom.stateText.hidden, false);
  assert.equal(dom.stateText.textContent, Card.COPY.working);
  assert.equal(dom.pane.hidden, false, '"plus the terminal text"');
  assert.match(String(dom.grid.textContent || ''), /working turn/);
});

test('a menu IS its rows, and the sentence is not also shown', () => {
  mountCard();
  Card.onTailFrame(frameOf({ seq: 1, validator: 'prompt:aaa', interactive: { active: true, reason: 'blocking_prompt', screenClass: 'prompt' }, prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }));
  const body = bodyOf();
  assert.equal(body.kind, 'rows');
  assert.match(body.text, /Yes/);
  assert.equal(Card.__dom().stateText.hidden, true, 'exactly one body block');
});

test('a menu found inside a running turn still shows its rows', () => {
  mountCard();
  Card.onTailFrame(frameOf({ seq: 1, validator: 'prompt:bbb', interactive: { active: true, reason: 'menu', screenClass: 'prompt' }, prompt: { rows: [{ row: 2, text: '  2. Allow', selected: true }], selectedRow: 2 } }));
  const body = bodyOf();
  assert.equal(body.kind, 'rows');
  assert.match(body.text, /Allow/);
});

test('class `screen` opens with the pane visible, and the toggle still works', () => {
  mountCard();
  Card.onTailFrame(frameOf({ seq: 1, validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' }, lines: [[['status output', 0, null, null]]] }));
  const dom = Card.__dom();
  assert.deepEqual(bodyOf(), { kind: 'pane', text: 'status output' });
  assert.equal(dom.pane.hidden, false, 'the pane is shown BY DEFAULT for class screen');
  dom.paneToggle.click();
  assert.equal(dom.pane.hidden, true, 'the "Hide terminal" toggle still works');
  dom.paneToggle.click();
  assert.equal(dom.pane.hidden, false);
});

test('a refusal sentence is shown WITH the state body, never alone', () => {
  const m = mountCard();
  globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;
  try {
    Card.onTailFrame(frameOf({ seq: 1, validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' }, lines: [[['panel', 0, null, null]]] }));
    Card.sendKey('down');
    Card.onOutboxResult(
      { type: 'session.screen_keys', sessionId: 'sess-1', actionKey: m.sent[m.sent.length - 1].opts.actionKey },
      { result: { ok: false, error: 'session_input_in_flight', input_seq: 5 } },
    );
    assert.equal(Card.__dom().refuseRow.hidden, false, 'the refusal is shown');
    assert.deepEqual(bodyOf(), { kind: 'pane', text: 'panel' }, 'and the state body is still beside it');
  } finally {
    delete globalThis.window.CTMRemoteOutcomeCodes;
  }
});

test('Open then Close with NO frame — guards disabled, "Reading the terminal…", intent "close"', () => {
  const { sent, mount } = mountCard();
  const dom = Card.__dom();
  assert.deepEqual(bodyOf(), { kind: 'text', text: Card.COPY.reading });
  assert.equal(dom.options.hidden, true, 'no rows before a frame');
  for (const key of guardedKeys()) {
    assert.equal(key.disabled, true, 'rows, key bar and digits are disabled');
    assert.equal(key.getAttribute('aria-disabled'), 'true');
  }
  assert.equal(dom.input.disabled, true);
  assert.equal(dom.typeBtn.disabled, true);
  assert.equal(dom.sendBtn.disabled, true);
  const entry = Card.close();
  assert.ok(entry);
  assert.deepEqual(sent[0].body.keys, ['esc']);
  assert.equal(sent[0].body.intent, Model.CLOSE_INTENT, 'Close names its intent');
  assert.equal(sent[0].body.seen_validator, undefined, 'no frame yet, so no validator to carry');
  const close = mount.children[0].querySelectorAll('.prompt-close');
  assert.equal(close.length, 1);
  assert.notEqual(close[0].disabled, true, 'Close is never held back (no validator needed)');
});

test('Close on already_closed hides the card with the composer sentence, never the refusal copy', () => {
  const { sent, status } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, validator: 'prompt:ddd', interactive: { active: true, reason: 'blocking_prompt', screenClass: 'prompt' }, prompt: { rows: [{ row: 1, text: '  1. Yes', selected: true }], selectedRow: 1 } }));
  Card.close();
  Card.onOutboxResult(
    { type: 'session.screen_keys', sessionId: 'sess-1', actionKey: sent[sent.length - 1].opts.actionKey },
    { result: { result: { ok: true, delivered: true, outcome: 'already_closed', input_effect: 'none' } } },
  );
  assert.equal(Card.isOpen(), false, 'the card hides');
  assert.equal(Card.__state().closeState, 'closed');
  assert.deepEqual(status.pop(), { text: Card.COPY.closeAlreadyClosed, kind: '' });
  assert.equal(Card.__dom().refuseRow.hidden, true, 'never the refusal copy');
  assert.equal(Card.__dom().overflow.hidden, false, 'More ▾ always opens (Interrupt stays gated)');
});

test('Close on a WORKING frame hides the card AT ONCE and sends nothing', () => {
  const { sent, status } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, validator: 'working', interactive: { active: false, reason: 'working', screenClass: 'working' } }));
  Card.close();
  assert.equal(sent.length, 0, 'a working frame is client-side: no envelope reaches the outbox');
  assert.equal(Card.isOpen(), false, 'the card hides on the tap itself, no reply needed');
  assert.equal(Card.__state().closeState, 'closed');
  assert.deepEqual(status.pop(), { text: Card.COPY.closeAgentWorking, kind: '' });
});

test('a Close transport failure hides the card and says the key was not sent', () => {
  const { sent, status } = mountCard();
  Card.onTailFrame(frameOf({ seq: 1, validator: 'screen', interactive: { active: true, reason: 'composer_absent', screenClass: 'screen' } }));
  Card.close();
  Card.onOutboxResult(
    { type: 'session.screen_keys', sessionId: 'sess-1', actionKey: sent[sent.length - 1].opts.actionKey },
    { result: { ok: false, error: '', input_seq: 0 } },
  );
  assert.equal(Card.isOpen(), false, 'a transport failure still hides the card (Back semantics)');
  assert.deepEqual(status.pop(), { text: Card.COPY.closeNotSent, kind: 'error' });
});

// The relay-reconnect and "older frame" cases live in
// tests/phone-prompt-triggers.test.js — this file is at the 1500-line cap, and that file already owns
// the helpers they need (`bodyOf`, `screenOf`, `frameOf`).
