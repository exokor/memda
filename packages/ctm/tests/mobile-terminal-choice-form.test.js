'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// The structured question form's answer building, local state and rendered inputs used to live in a
// per-surface question-form renderer's pure builders + delegated event handler. The answer rules now
// live in the ONE model
// (`public/js/core/phone-prompt.js` — `questionAnswer` / `answersComplete` / `buildAnswers`) and the
// markup + per-requestId state in the ONE renderer (`public/m/prompt-card.js` — `renderPromptInto`,
// `syncInlineForm`, `noteFormOutcome`), so every case below asserts the same behaviour through that
// pair, driving the drawn radio/checkbox inputs the way the phone does.
const { installDocument } = require('./helpers/mr-dom-shim');

installDocument();
const Model = require('../public/js/core/phone-prompt.js');
const Card = require('../public/m/prompt-card.js');

const QUESTIONS = [
  {
    question: 'Which toppings do you want?', header: 'Toppings', multiSelect: true,
    options: [
      { label: 'Cheese', description: 'Add cheese' },
      { label: 'Mushroom', description: 'Add mushrooms' },
      { label: 'Olive', description: 'Add olives' },
    ],
  },
  {
    question: 'Which size do you want?', header: 'Size', multiSelect: false,
    options: [
      { label: 'Small', description: 'A small portion' },
      { label: 'Large', description: 'A large portion' },
    ],
  },
];
const NORMALIZED = Model.normalizeQuestions(QUESTIONS);

const form = (overrides = {}) => ({ requestId: 'hookquestion-1-a', expiresAt: Date.now() + 590_000, questions: QUESTIONS, ...overrides });
const formChoice = (overrides = {}) => ({
  kind: 'form', fingerprint: 'hookquestion-1-a', generation: 0, title: '', options: [],
  requiresSubmit: false, multiSelect: false, control: null, selectedIndex: -1, flow: null,
  form: form(), ...overrides,
});

// The live PhonePrompt the app's mount pass builds for a question form. The server's requestId is the
// form's identity (its fingerprint too), which is what the phone keys its local state by.
function formPrompt(requestId = 'hookquestion-1-a') {
  return Model.fromTerminalChoice({
    ...formChoice({ fingerprint: requestId, form: form({ requestId }) }), sessionId: 'session-A',
  }, { sessionId: 'session-A' });
}

// Draw the form and give the case its drawn nodes back. `syncInlineForm` is the app's own per-tail
// call (keyed by the server's requestId), so the state under test is the state the phone keeps.
function redraw(prompt, opts = {}) {
  const container = document.createElement('div');
  Card.renderPromptInto(container, prompt, opts);
  return container;
}

function draw(prompt, requestId = 'hookquestion-1-a', opts = {}) {
  Card.syncInlineForm(prompt.questions, requestId);
  return redraw(prompt, opts);
}

const inputsOf = (root, index) => root.querySelectorAll(`[data-terminal-form-option="${index}"]`);
const inputFor = (root, index, label) => inputsOf(root, index).find((input) => input.getAttribute('value') === label);
const otherOf = (root, index) => root.querySelector(`[data-terminal-form-other="${index}"]`);
const submitOf = (root) => root.querySelector('[data-terminal-form-submit]');

// The panel the form is drawn into (the app's own big redraw), with the caller's state kept: a
// re-render reads the same drawing state, exactly like a tail-driven repaint on the phone.
function redraw(prompt, opts = {}) {
  const container = document.createElement('div');
  Card.renderPromptInto(container, prompt, opts);
  return container;
}

const change = (input) => input.dispatchEvent({ type: 'change' });
const type = (input) => input.dispatchEvent({ type: 'input' });

test('single-select answer is one label or the free text', () => {
  const q = NORMALIZED[1];
  assert.equal(Model.questionAnswer(q, { chosen: ['Large'], other: '' }), 'Large');
  assert.equal(Model.questionAnswer(q, { chosen: [], other: 'Medium' }), 'Medium');
  assert.equal(Model.questionAnswer(q, { chosen: ['Small'], other: 'ignored' }), 'Small');
});

test('multi-select answer joins the labels in OPTION ORDER with the free text last', () => {
  const q = NORMALIZED[0];
  assert.equal(Model.questionAnswer(q, { chosen: ['Mushroom', 'Cheese'], other: '' }), 'Cheese, Mushroom');
  assert.equal(Model.questionAnswer(q, { chosen: ['Mushroom', 'Cheese'], other: 'my text' }), 'Cheese, Mushroom, my text');
  assert.equal(Model.questionAnswer(q, { chosen: [], other: 'just text' }), 'just text');
  assert.equal(Model.questionAnswer(q, { chosen: ['Olive'], other: '' }), 'Olive');
});

test('completeness: at least one choice or non-empty Other text per question', () => {
  assert.equal(Model.answersComplete(NORMALIZED, [{ chosen: [], other: '' }, { chosen: [], other: '' }]), false);
  assert.equal(Model.answersComplete(NORMALIZED, [{ chosen: ['Cheese'], other: '' }, { chosen: [], other: '' }]), false);
  assert.equal(Model.answersComplete(NORMALIZED, [{ chosen: ['Cheese'], other: '' }, { chosen: [], other: 'Medium' }]), true);
  assert.equal(Model.answersComplete(NORMALIZED, [{ chosen: [], other: '   ' }, { chosen: ['Small'], other: '' }]), false);
  assert.equal(Model.answersComplete(NORMALIZED, [{ chosen: [], other: 'x' }, { chosen: ['Small'], other: '' }]), true);
});

test('buildAnswers keys the answers by the exact question text', () => {
  assert.deepEqual(
    Model.buildAnswers(NORMALIZED, [{ chosen: ['Cheese'], other: 'no onions' }, { chosen: [], other: 'Medium' }]),
    { 'Which toppings do you want?': 'Cheese, no onions', 'Which size do you want?': 'Medium' },
  );
});

test('the form renders one labelled group per question with the matching inputs', () => {
  const root = draw(formPrompt());
  const groups = root.querySelectorAll('.terminal-choice-question');
  assert.equal(groups.length, 2);
  assert.equal(root.querySelectorAll('.terminal-choice-question-header').length, 2);
  assert.equal(groups[0].querySelector('.terminal-choice-question-header').textContent, 'Toppings');
  assert.equal(groups[0].querySelector('.terminal-choice-question-text').textContent, 'Which toppings do you want?');
  assert.equal(groups[1].querySelector('.terminal-choice-question-header').textContent, 'Size');
  // Q0 is multi-select: 3 option checkboxes + 1 Other checkbox; Q1 is single-select: 2 option radios + 1 Other radio.
  assert.equal(inputsOf(root, 0).length, 3);
  assert.equal(inputsOf(root, 1).length, 2);
  assert.deepEqual(inputsOf(root, 0).map((input) => input.getAttribute('type')), ['checkbox', 'checkbox', 'checkbox']);
  assert.deepEqual(inputsOf(root, 1).map((input) => input.getAttribute('type')), ['radio', 'radio']);
  assert.equal(root.querySelectorAll('.terminal-choice-description').length, 5);
  assert.equal(groups[0].querySelectorAll('.terminal-choice-description')[0].textContent, 'Add cheese');
  assert.equal(root.querySelectorAll('[placeholder="Type something"]').length, 2);
  assert.equal(root.querySelectorAll('.terminal-choice-other-row').length, 2);
  // ONE full-width primary submit, disabled until every question is answered.
  assert.equal(root.querySelectorAll('[data-terminal-form-submit]').length, 1);
  const submit = submitOf(root);
  assert.equal(submit.textContent, 'Submit answers'); // the phone UI constant, never provider text
  assert.equal(submit.classList.contains('terminal-choice-form-submit'), true);
  assert.equal(submit.disabled, true);
});

test('submit stays disabled until every question is answered, then enables', () => {
  const prompt = formPrompt('hookquestion-2-b');
  const root = draw(prompt, 'hookquestion-2-b');
  const submit = submitOf(root);
  const cheese = inputFor(root, 0, 'Cheese');
  cheese.checked = true;
  change(cheese);
  assert.equal(submit.disabled, true, 'the multi-select question alone is not enough');
  const small = inputFor(root, 1, 'Small');
  small.checked = true;
  change(small);
  assert.equal(submit.disabled, false);
});

test('typing Other in a single-select group deselects its radios, and picking a radio clears Other', () => {
  const prompt = formPrompt('hookquestion-3-c');
  const root = draw(prompt, 'hookquestion-3-c');
  const small = inputFor(root, 1, 'Small');
  small.checked = true;
  change(small);
  const other = otherOf(root, 1);
  other.value = 'Medium';
  type(other);
  // The state is the model's; the drawn DOM is a pure function of it (a re-render shows the same).
  let again = redraw(prompt);
  assert.equal(inputFor(again, 1, 'Small').checked, false, 'typing Other clears the radios');
  assert.equal(otherOf(again, 1).value, 'Medium');
  const large = inputFor(again, 1, 'Large');
  large.checked = true;
  change(large);
  again = redraw(prompt);
  assert.equal(otherOf(again, 1).value, '', 'picking a radio clears the Other text');
  assert.equal(inputFor(again, 1, 'Large').checked, true);
});

test('a complete form submits the built answers through actions.submitAnswers', async () => {
  const calls = [];
  const prompt = formPrompt();
  Card.syncInlineForm(prompt.questions, 'hookquestion-1-a');
  const box = document.createElement('section');
  const mount = document.createElement('div');
  mount.dataset.promptMount = 'true';
  box.appendChild(mount);
  const errors = [];
  const mounted = Card.mountInlinePrompts(box, {
    current: () => ({
      kind: 'form', sessionId: 'session-A', choice: formChoice(), fingerprint: 'hookquestion-1-a',
      generation: 0, actionKey: 'session-A:form:hookquestion-1-a',
    }),
    choiceAction: {},
    outboxEntry: () => null,
    toggles: () => ({}),
    actions: { submitAnswers: (request) => { calls.push(request); return Promise.resolve({ handled: true, queued: true, consumed: true }); } },
    submitChoice: () => Promise.resolve(),
    submitForm: () => Promise.resolve(),
    onFreeText: () => {},
    onError: (message) => errors.push(message),
  });
  assert.equal(mounted, true);
  const cheese = inputFor(mount, 0, 'Cheese');
  cheese.checked = true;
  change(cheese);
  const mushroom = inputFor(mount, 0, 'Mushroom');
  mushroom.checked = true;
  change(mushroom);
  const other = otherOf(mount, 0);
  other.value = 'no onions';
  type(other);
  const otherSize = otherOf(mount, 1);
  otherSize.value = 'Medium';
  type(otherSize);
  submitOf(mount).click();
  await Promise.resolve();
  assert.deepEqual(errors, []);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    requestId: 'hookquestion-1-a',
    answers: { 'Which toppings do you want?': 'Cheese, Mushroom, no onions', 'Which size do you want?': 'Medium' },
    sessionId: 'session-A',
    fingerprint: 'hookquestion-1-a',
    generation: 0,
  });
});

test('an incomplete form submits nothing', () => {
  const submits = [];
  const prompt = formPrompt('hookquestion-4-d');
  const root = draw(prompt, 'hookquestion-4-d', { onSubmitForm: (payload) => submits.push(payload) });
  submitOf(root).click();
  assert.deepEqual(submits, []);
});

test('state survives a re-render with the same requestId and is discarded on a new one', () => {
  const prompt = formPrompt('hookquestion-5-e');
  const root = draw(prompt, 'hookquestion-5-e');
  const cheese = inputFor(root, 0, 'Cheese');
  cheese.checked = true;
  change(cheese);
  assert.equal(inputFor(redraw(prompt), 0, 'Cheese').checked, true);
  // A new requestId is a new question: the state starts empty.
  Card.syncInlineForm(QUESTIONS, 'hookquestion-6-f');
  assert.equal(inputsOf(redraw(prompt), 0).filter((input) => input.checked).length, 0, 'a new requestId starts empty');
});

test('noteOutcome renders the honest line per outcome and ignores a non-live request', () => {
  const prompt = formPrompt('hookquestion-7-g');
  draw(prompt, 'hookquestion-7-g');
  assert.equal(Card.noteFormOutcome('hookquestion-7-g', 'sent'), true);
  assert.equal(redraw(prompt).querySelector('.terminal-choice-form-notice').textContent, 'Answers sent.');
  Card.noteFormOutcome('hookquestion-7-g', 'not_pending');
  assert.equal(redraw(prompt).querySelector('.terminal-choice-form-notice').textContent, 'This question was already answered or timed out.');
  Card.noteFormOutcome('hookquestion-7-g', 'error');
  assert.equal(redraw(prompt).querySelector('.terminal-choice-form-notice').textContent, 'Could not send these answers. Check each question and try again.');
  assert.equal(Card.noteFormOutcome('other-request', 'sent'), false, 'a stale request cannot change the live line');
  assert.equal(redraw(prompt).querySelector('.terminal-choice-form-notice').textContent, 'Could not send these answers. Check each question and try again.');
});

test('syncForm(null) discards the state when the form disappears', () => {
  const prompt = formPrompt('hookquestion-8-h');
  const root = draw(prompt, 'hookquestion-8-h');
  const cheese = inputFor(root, 0, 'Cheese');
  cheese.checked = true;
  change(cheese);
  assert.equal(inputFor(redraw(prompt), 0, 'Cheese').checked, true);
  // The app's own call when the tail carries no form: `syncInlineForm([], '')`.
  Card.syncInlineForm([], '');
  assert.equal(inputsOf(redraw(prompt), 0).filter((input) => input.checked).length, 0);
});
