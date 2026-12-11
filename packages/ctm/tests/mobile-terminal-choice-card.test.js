'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Rehomed from the retired per-surface choice-card renderer: the
// terminal-choice menu card's markup used to live in that module's pure string builders. It now lives
// in the ONE renderer (`public/m/prompt-card.js` — `renderPromptInto`) and the ONE model
// (`public/js/core/phone-prompt.js` — `fromTerminalChoice`), so every case below asserts the same
// behaviour through that pair: the step strip, the multi-select caption, the review recap and warning,
// the footer/advance label, the numbered/checkbox rows and the optimistic toggle markers — all without
// a browser. Every character is still drawn with `textContent`, so the DOM is the assertion.
const { installDocument } = require('./helpers/mr-dom-shim');

// The card reads `document` at load; installing the double first keeps module load and configure() in
// agreement (configure({ document }) would work either way) — the same harness phone-prompt.test.js uses.
installDocument();
const Model = require('../public/js/core/phone-prompt.js');
const Card = require('../public/m/prompt-card.js');
// The shared refusal registry the card reads through `window.CTMRemoteOutcomeCodes` — the one source of
// the refusal sentence and its Retry policy (the old card's own two-sentence `failureReason` map).
const OutcomeCodes = require('../public/js/core/remote-outcome-codes.js');
globalThis.window.CTMRemoteOutcomeCodes = OutcomeCodes;

const CTM_DIR = path.join(__dirname, '..');

// The tail shape the phone's live-turn renderer hands the model (lib/terminal-tail-payload.js `choice`).
function choicePrompt(overrides = {}) {
  return Model.fromTerminalChoice({
    kind: 'terminal-choice',
    sessionId: 'session-A',
    title: 'Pick a framework',
    fingerprint: 'prompt-A',
    generation: 3,
    options: [],
    ...overrides,
  }, { sessionId: 'session-A' });
}

// The flow the server parses (lib/terminal-choice.js extractQuestionFlow). `nextIsReview` is the
// structural "the advance's next step is the review" verdict; the phone draws its own constant from it.
function flowOf(extra = {}) {
  return {
    steps: [{ label: 'Framework', answered: true }, { label: 'Database', answered: false }],
    answered: 1, total: 2, review: false, nextIsReview: false, recap: [], unanswered: false, ...extra,
  };
}

// Render one prompt through the ONE renderer and hand back both the mount and the wrapper node.
function render(prompt, opts = {}) {
  const container = document.createElement('div');
  const node = Card.renderPromptInto(container, prompt, opts);
  return { container, node };
}

const labelsOf = (node) => node.querySelectorAll('.prompt-option').map((row) => row.textContent);

test('the advance label is a phone constant chosen by the model\'s structural flow', () => {
  const next = render(choicePrompt({ options: [{ value: '1', label: 'Apple' }], flow: flowOf() })).node;
  assert.equal(next.querySelector('.terminal-choice-advance').textContent, 'Next ›');
  const review = render(choicePrompt({ options: [{ value: '1', label: 'Apple' }], flow: flowOf({ nextIsReview: true }) })).node;
  assert.equal(review.querySelector('.terminal-choice-advance').textContent, 'Review answers ›');
  // The old card read the terminal's own control row; the phone no longer draws — or compares — it.
  // A control row with no structural nextIsReview still shows the phone's `Next ›`.
  const controlOnly = render(choicePrompt({
    options: [{ value: '1', label: 'Apple' }], control: { label: 'Submit', selected: true }, flow: flowOf(),
  })).node;
  assert.equal(controlOnly.querySelector('.terminal-choice-advance').textContent, 'Next ›');
  // No flow on the wire at all (an older server): no nav row — the option rows stand on their own.
  const none = render(choicePrompt({ options: [{ value: '1', label: 'Apple' }] })).node;
  assert.equal(none.querySelector('.terminal-choice-advance'), null);
  assert.equal(none.querySelector('.terminal-choice-footer'), null);
});

test('the step strip is read-only, marks answered steps and always ends with Review', () => {
  const { node } = render(choicePrompt({ options: [{ value: '1', label: 'Apple' }], flow: flowOf() }));
  const strip = node.querySelector('.terminal-choice-steps');
  assert.equal(strip.getAttribute('aria-label'), 'Questions');
  const steps = strip.querySelectorAll('.terminal-choice-step');
  assert.equal(steps.length, 3);
  assert.equal(steps[0].className, 'terminal-choice-step done');
  assert.equal(steps[0].textContent, '✓Framework');
  assert.equal(steps[1].className, 'terminal-choice-step');
  assert.equal(steps[1].textContent, 'Database');
  assert.equal(strip.querySelectorAll('.terminal-choice-step-check').length, 1);
  assert.equal(steps[2].textContent, 'Review');
  // No flow on the wire (an older server): no strip at all.
  assert.equal(render(choicePrompt({ options: [{ value: '1', label: 'Apple' }] })).node.querySelector('.terminal-choice-steps'), null);
  // A flow with no steps still ends with the read-only Review step.
  const bare = render(choicePrompt({ options: [{ value: '1', label: 'Apple' }], flow: {} })).node.querySelector('.terminal-choice-steps');
  assert.equal(bare.querySelectorAll('.terminal-choice-step').length, 1);
  assert.equal(bare.querySelector('.terminal-choice-step').textContent, 'Review');
});

test('the multi-select caption is only rendered for a checkbox question', () => {
  const multi = render(choicePrompt({ multiSelect: true, options: [{ value: '1', label: 'Apple', checkbox: true }] })).node;
  assert.equal(multi.querySelector('.terminal-choice-caption').textContent, 'Pick any that apply');
  const single = render(choicePrompt({ options: [{ value: '1', label: 'Apple' }] })).node;
  assert.equal(single.querySelector('.terminal-choice-caption'), null);
});

test('the review warning is on for unanswered gaps and off otherwise', () => {
  const warned = render(choicePrompt({ options: [{ value: '1', label: 'Cancel' }], flow: flowOf({ review: true, unanswered: true }) })).node;
  const warning = warned.querySelector('.terminal-choice-warning');
  assert.equal(warning.textContent, '⚠ Some questions are unanswered');
  assert.equal(warning.getAttribute('role'), 'status');
  assert.equal(render(choicePrompt({ options: [{ value: '1', label: 'Cancel' }], flow: flowOf({ review: true, unanswered: false }) }))
    .node.querySelector('.terminal-choice-warning'), null);
  assert.equal(render(choicePrompt({ options: [{ value: '1', label: 'Cancel' }] }))
    .node.querySelector('.terminal-choice-warning'), null);
  // The renderer's own expression (`review && unanswered`), asserted the way the render path drives it.
  assert.equal(reviewWarningFor({ review: true, unanswered: false }), false);
  assert.equal(reviewWarningFor({ review: true, unanswered: true }), true);
  assert.equal(reviewWarningFor(null), false);
});

// The renderer decides the warning from this expression; this mirrors it so the on/off pair above is
// exercised exactly the way the render path drives it.
function reviewWarningFor(flow) {
  return !!(flow?.review && flow?.unanswered);
}

test('the recap lists every answered question with its answer', () => {
  const recap = [{ question: 'Framework?', answer: 'React' }, { question: 'Database?', answer: 'Postgres' }];
  const { node } = render(choicePrompt({ options: [{ value: '1', label: 'Cancel' }], flow: flowOf({ review: true, recap }) }));
  const list = node.querySelector('.terminal-choice-recap');
  assert.equal(list.getAttribute('aria-label'), 'Your answers');
  assert.equal(list.children.length, 2);
  assert.equal(list.children[0].textContent, 'Framework?→ React');
  assert.equal(list.children[0].querySelector('.terminal-choice-recap-question').textContent, 'Framework?');
  assert.equal(list.children[0].querySelector('.terminal-choice-recap-answer').textContent, '→ React');
  assert.equal(list.children[1].querySelector('.terminal-choice-recap-answer').textContent, '→ Postgres');
  // Escaped, never raw HTML from the server: the DOM escapes the text node it was given.
  const escaped = render(choicePrompt({ options: [{ value: '1', label: 'Cancel' }], flow: flowOf({ review: true, recap: [{ question: '<b>x</b>', answer: 'a & b' }] }) }))
    .node.querySelector('.terminal-choice-recap').outerHTML;
  assert.match(escaped, /&lt;b&gt;x&lt;\/b&gt;/u);
  assert.match(escaped, /→ a &amp; b/u);
  // Nothing to recap, or not on the review step: no list at all.
  assert.equal(render(choicePrompt({ options: [{ value: '1', label: 'Cancel' }], flow: flowOf({ review: true, recap: [] }) }))
    .node.querySelector('.terminal-choice-recap'), null);
  assert.equal(render(choicePrompt({ options: [{ value: '1', label: 'Cancel' }], flow: flowOf({ recap }) }))
    .node.querySelector('.terminal-choice-recap'), null);
});

test('a checkbox row renders its glyph, its ordinal and its own identity', () => {
  const checked = render(choicePrompt({ multiSelect: true, options: [{ value: '1', label: 'Cheese', checkbox: true, checked: true }] }))
    .node.querySelector('.prompt-option');
  assert.equal(checked.querySelector('.prompt-option-number').textContent, '1');
  assert.equal(checked.querySelector('.prompt-option-check').textContent, '☑');
  assert.equal(checked.classList.contains('checkbox'), true);
  assert.equal(checked.classList.contains('checked'), true);
  assert.equal(checked.dataset.optionId, '1');
  // The old card's accessible name, driven by the row's own fields — never a label comparison.
  assert.equal(checked.getAttribute('aria-label'), 'Toggle option 1: Cheese');
  const unchecked = render(choicePrompt({ multiSelect: true, options: [{ value: '2', label: 'Mushroom', checkbox: true, checked: false }] }))
    .node.querySelector('.prompt-option');
  assert.equal(unchecked.querySelector('.prompt-option-check').textContent, '☐');
  assert.equal(unchecked.classList.contains('checked'), false);
  assert.equal(unchecked.getAttribute('aria-label'), 'Toggle option 2: Mushroom');
  // A single-select row keeps its ordinal but has no glyph and no checkbox class.
  const single = render(choicePrompt({ options: [{ value: '3', label: 'Large' }] })).node.querySelector('.prompt-option');
  assert.equal(single.querySelector('.prompt-option-check'), null);
  assert.equal(single.classList.contains('checkbox'), false);
  assert.equal(single.getAttribute('aria-label'), 'Send option 3: Large');
  // The option's own description is the hint line under the label.
  const hinted = render(choicePrompt({ options: [{ value: '3', label: 'Large', description: 'A large portion' }] }))
    .node.querySelector('.prompt-option');
  assert.equal(hinted.querySelector('.prompt-option-hint').textContent, 'A large portion');
});

test('a pending row is dimmed, a submit row is the review submit and a disabled row is inert', () => {
  const prompt = choicePrompt({
    multiSelect: true,
    options: [{ value: '1', label: 'Cheese', checkbox: true, checked: true }, { value: '2', label: 'Submit answers', submit: true }],
    flow: flowOf({ review: true }),
  });
  prompt.pendingOptionId = '1';
  prompt.options[0].pending = true;
  const rows = render(prompt).node.querySelectorAll('.prompt-option');
  assert.equal(rows[0].classList.contains('pending'), true);
  assert.equal(rows[0].classList.contains('checked'), true);
  // The server-marked submit row keeps the old `primary` emphasis.
  assert.equal(rows[1].classList.contains('primary'), true);
  assert.equal(rows[0].classList.contains('primary'), false);
  prompt.options[1].disabled = true;
  const inert = render(prompt).node.querySelectorAll('.prompt-option');
  assert.equal(inert[1].disabled, true);
  assert.equal(inert[1].classList.contains('primary'), true);
});

test('the footer is Back plus the advance mid-flow, and Back alone on the review', () => {
  const mid = render(choicePrompt({ options: [{ value: '1', label: 'Apple' }], flow: flowOf() })).node;
  const footer = mid.querySelector('.terminal-choice-footer');
  const back = footer.querySelector('.terminal-choice-back');
  assert.equal(back.textContent, '‹ Back');
  assert.equal(back.dataset.promptNav, 'prev');
  const advance = footer.querySelector('.terminal-choice-advance');
  assert.equal(advance.textContent, 'Next ›');
  assert.equal(advance.dataset.promptSubmit, 'true');
  // Nothing checked still renders an enabled advance.
  assert.equal(Boolean(advance.disabled), false);
  // On the review the footer is Back alone — the parsed Cancel row is an ordinary option row, not
  // hoisted beside Back, and the parsed "Submit answers" row is the emphasised one.
  const review = render(choicePrompt({
    options: [{ value: '1', label: 'Submit answers', submit: true }, { value: '2', label: 'Cancel' }],
    flow: flowOf({ review: true }),
  })).node;
  assert.equal(review.querySelector('.terminal-choice-footer').querySelector('.terminal-choice-advance'), null);
  assert.equal(review.querySelector('.terminal-choice-footer').textContent, '‹ Back');
  assert.deepEqual(labelsOf(review), ['1Submit answers', '2Cancel']);
  const rows = review.querySelectorAll('.prompt-option');
  assert.deepEqual(rows.map((row) => row.classList.contains('primary')), [true, false]);
});

test('the option key is the per-row form for checkboxes and the menu key otherwise', () => {
  const menuKey = Card.choiceActionKey({ sessionId: 'session-A', fingerprint: 'prompt-A', generation: 3 });
  assert.equal(menuKey, 'session-A:3:prompt-A');
  assert.equal(Model.choiceOptionKey(menuKey, '1'), 'session-A:3:prompt-A:1');
  assert.equal(Model.choiceOptionKey('', 'x'), ':x');
});

test('the optimistic toggle markers flip, clear one row, and clear all', () => {
  let renders = 0;
  Card.configure({ document, deps: { repaint: () => { renders += 1; } } });
  Card.clearToggleMarkers();
  renders = 0;
  assert.deepEqual(Card.toggleStates(), {});
  Card.setToggleMarker('k:1', true);
  assert.deepEqual(Card.toggleStates(), { 'k:1': true });
  assert.equal(renders, 1, 'a toggle repaints the card in the same frame it was tapped');
  Card.setToggleMarker('  ', true);
  assert.equal(renders, 1, 'an empty key is ignored');
  Card.setToggleMarker('k:2', false);
  assert.equal(Card.toggleStates()['k:2'], false);
  assert.equal(Card.clearToggleMarker('k:2'), true);
  assert.equal(Card.toggleStates()['k:2'], undefined);
  assert.equal(Card.clearToggleMarker('k:2'), false, 'a missing marker is a no-op');
  assert.equal(Card.clearToggleMarkers(), true);
  assert.deepEqual(Card.toggleStates(), {});
  assert.equal(Card.clearToggleMarkers(), false, 'nothing left to clear');
  // The app's own two call sites (a refused toggle, and a tail that supersedes it) mutate their state
  // and re-render themselves, so only a FLIP repaints through the card's seam.
  assert.equal(renders, 2, 'only the two accepted flips repainted');
});

test('the renderer carries the model\'s title, detail, flow, caption, warning, recap, options and footer', () => {
  const { node } = render(choicePrompt({
    title: 'Pick a <framework>',
    options: [{ value: '1', label: 'Apple', description: 'the safe one', checkbox: true }],
    multiSelect: true,
    flow: flowOf({ review: true, unanswered: true, recap: [{ question: 'Q1', answer: 'A1' }] }),
  }));
  assert.equal(node.className, 'prompt-inline');
  assert.equal(node.dataset.promptSource, 'terminal-choice');
  assert.equal(node.dataset.promptState, 'idle');
  assert.equal(node.querySelector('.prompt-title').textContent, 'Pick a <framework>');
  assert.match(node.querySelector('.prompt-title').outerHTML, /Pick a &lt;framework&gt;/u);
  assert.equal(node.querySelector('.terminal-choice-steps').getAttribute('aria-label'), 'Questions');
  assert.equal(node.querySelector('.terminal-choice-caption').textContent, 'Pick any that apply');
  assert.equal(node.querySelector('.terminal-choice-warning').getAttribute('role'), 'status');
  assert.equal(node.querySelector('.terminal-choice-recap').getAttribute('aria-label'), 'Your answers');
  assert.equal(node.querySelector('.prompt-options').querySelectorAll('.prompt-option').length, 1);
  assert.equal(node.querySelector('.terminal-choice-footer').querySelector('.terminal-choice-advance'), null);
  // The detail line is drawn when the model carries one (`fromTerminalChoice` never invents one).
  const withDetail = choicePrompt({ options: [{ value: '1', label: 'Apple' }] });
  withDetail.detail = 'extra';
  assert.equal(render(withDetail).node.querySelector('.prompt-detail').textContent, 'extra');
  // No title on the wire: the header is hidden — no invented fallback sentence (accepted).
  const bare = render(choicePrompt({ title: '', options: [{ value: '1', label: 'Apple' }] })).node;
  assert.equal(bare.querySelector('.prompt-title').textContent, '');
  assert.equal(bare.querySelector('.prompt-inline-header').hidden, true);
  // The timeline turn emits the mount node and calls the ONE mount pass (app.js keeps one call).
  const app = fs.readFileSync(path.join(CTM_DIR, 'public/m/app.js'), 'utf8');
  assert.match(app, /<div class="prompt-inline-mount" data-prompt-mount="true"><\/div>/u);
  assert.match(app, /window\.CTMPromptCard\?\.mountInlinePrompts\?\.\(/u);
});

test('the module exports one renderer api, and the card api is frozen', () => {
  assert.equal(typeof Card.renderPromptInto, 'function');
  assert.equal(Object.isFrozen(Card), true);
  const needs = ['configure', 'reset', 'render', 'onAnswer', 'renderPromptInto', 'syncInlineForm',
    'noteFormOutcome', 'toggleStates', 'setToggleMarker', 'clearToggleMarker', 'clearToggleMarkers',
    'mountInlinePrompts', 'choiceActionKey'];
  for (const name of needs) assert.equal(typeof Card[name], 'function', `Card.${name} is part of the api`);
});

test('the action key is the menu identity and the failure copy matches the card states', () => {
  assert.equal(Card.choiceActionKey({ sessionId: 'session-A', fingerprint: 'prompt-A', generation: 3 }), 'session-A:3:prompt-A');
  assert.equal(Card.choiceActionKey({ sessionId: 'session-A', fingerprint: 'prompt-A' }), 'session-A:0:prompt-A');
  assert.equal(Card.choiceActionKey({ sessionId: 'session-A' }), 'session-A:0:');
  assert.equal(Card.choiceActionKey(null, 'session-A'), 'session-A:0:');
  // The refused row's sentence and its Retry rule come from the ONE shared rule — never a
  // second copy in the card, and a `retry:never` code draws no Retry at all.
  const stale = choicePrompt({ options: [{ value: '1', label: 'Apple' }] });
  stale.refuse('choice_stale');
  let row = render(stale).node.querySelector('.prompt-refuserow');
  assert.equal(row.querySelector('.prompt-refuse-text').textContent, OutcomeCodes.specFor('choice_stale').fallback);
  assert.equal(row.querySelector('.prompt-retry'), null, 'retry:never draws no Retry');
  const retryable = choicePrompt({ options: [{ value: '1', label: 'Apple' }] });
  retryable.refuse('choice_read_unavailable');
  row = render(retryable, { onRetry: () => {} }).node.querySelector('.prompt-refuserow');
  assert.equal(row.querySelector('.prompt-refuse-text').textContent, OutcomeCodes.specFor('choice_read_unavailable').fallback);
  assert.equal(row.querySelector('.prompt-retry').textContent, 'Retry');
  // The helper line the timeline shows for the same two states is still the card's own copy,
  // rehomed into app.js's failure path with the rest of the turn.
  const app = fs.readFileSync(path.join(CTM_DIR, 'public/m/app.js'), 'utf8');
  assert.match(app, /'That menu changed in the session\. Showing the current one\.'/u);
  assert.match(app, /'Could not confirm the selection\. Try again\.'/u);
});

test('a two-column screen row (/model) shows the name once and the description as the hint', () => {
  const prompt = { rows: [
    { row: 5, text: '  2. Opus ✔                 Opus 5.5 · Best for everyday, complex tasks' },
    { row: 6, text: '❯ 3. Fable 5.2              Fable 5.2 · Most capable for your hardest tasks', selected: true },
    { row: 7, text: '  4. No' },
  ], selectedRow: 6 };
  const screen = Model.fromScreenPrompt(prompt, { fingerprint: 'fp-M', validator: 'v-fp-M', modes: { mouse: { encoding: 'x10' } } }, { sessionId: 'sess-1' });
  assert.deepEqual(screen.options.map((o) => [o.label, o.hint]), [
    ['2. Opus ✔', 'Opus 5.5 · Best for everyday, complex tasks'],
    ['❯ 3. Fable 5.2', 'Fable 5.2 · Most capable for your hardest tasks'],
    ['4. No', ''],
  ]);
  // The tap still targets the row itself, not the label text.
  assert.deepEqual(screen.answerFor('5').body.keys, ['up', 'enter']);
});
