'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// The phone card's action module gains `submitNav` (one ←/→ keystroke on the Mac) and accepts a
// PER-REQUEST action key so two checkbox rows queue independently instead of one shared menu key
// swallowing the second tap. Everything here runs against the real module — no app.js, no DOM.
const terminalChoiceActions = require('../public/m/private-terminal-choice-actions');
// The outbox normalizer is the second half of the nav contract: the body this module builds has to
// survive `command-outcome-policy.normalizeEntry` to reach the queue at all.
const commandOutcomePolicy = require('../public/m/command-outcome-policy');

const MENU_KEY = 'session-A:4:prompt-A';

function harness(options = {}) {
  const writes = [];
  const started = [];
  const statuses = [];
  // The module pins completion to the operation object it read BEFORE the await, so the harness
  // hands back one stable identity (a fresh `{}` per call would read as "the prompt moved on").
  const operation = {};
  let choice = {
    sessionId: 'session-A',
    fingerprint: 'prompt-A',
    generation: 4,
    actionKey: MENU_KEY,
    ...(options.choice || {}),
  };
  const actions = terminalChoiceActions.createPrivateTerminalChoiceActions({
    getCurrentChoice: () => choice,
    captureOrigin: () => ({ lease: {}, view: {}, sessionId: choice.sessionId, operation }),
    originCurrent: () => options.originCurrent?.() ?? true,
    getChoiceOperation: () => operation,
    markStarted: (key) => {
      started.push(key);
      if (options.markStarted) return options.markStarted(key);
      return !(options.refusedKeys || []).includes(key);
    },
    enqueueRemoteAction: async (type, body, opts) => {
      writes.push({ type, body, opts });
      return { id: `queued-${writes.length}` };
    },
    onQueued: () => statuses.push('queued'),
    onError: () => statuses.push('error'),
    onFinally: () => statuses.push('finally'),
  });
  return {
    actions, writes, started, statuses,
    setChoice(next) { choice = next; },
  };
}

test('submitNav sends one prev keystroke with the menu fingerprint and key', async () => {
  const h = harness();
  const result = await h.actions.submitNav({ direction: 'prev' });
  assert.deepEqual(result, { handled: true, queued: true, consumed: true });
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].type, 'session.select_choice');
  assert.deepEqual(h.writes[0].body, {
    session_id: 'session-A', nav: 'prev', fingerprint: 'prompt-A', generation: 4,
  });
  // Nav is a menu-level action — it keeps the menu key and its own human label.
  assert.equal(h.writes[0].opts.actionKey, MENU_KEY);
  assert.equal(h.writes[0].opts.text, 'Go to previous question');
  assert.deepEqual(h.started, [MENU_KEY]);
  assert.deepEqual(h.statuses, ['queued', 'finally']);
});

test('submitNav sends next, and omits generation 0', async () => {
  const h = harness({ choice: { generation: 0 } });
  await h.actions.submitNav({ direction: 'next' });
  assert.deepEqual(h.writes[0].body, { session_id: 'session-A', nav: 'next', fingerprint: 'prompt-A' });
  assert.equal(h.writes[0].opts.text, 'Go to next question');
  assert.equal(h.writes[0].opts.actionKey, MENU_KEY);
});

test('submitNav refuses anything that is not prev/next without touching the outbox', async () => {
  const h = harness();
  for (const direction of [undefined, '', 'left', 'up', 'PREV ']) {
    const result = await h.actions.submitNav({ direction });
    assert.deepEqual(result, { handled: true, queued: false, consumed: false }, String(direction));
  }
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.started, []);
});

test('submitNav is refused when the tail already moved on (fingerprint or generation)', async () => {
  const stale = harness();
  stale.setChoice({ sessionId: 'session-A', fingerprint: 'prompt-B', generation: 4, actionKey: 'session-A:4:prompt-B' });
  assert.deepEqual(await stale.actions.submitNav({ direction: 'prev', fingerprint: 'prompt-A' }),
    { handled: true, queued: false, consumed: false });
  const older = harness();
  older.setChoice({ sessionId: 'session-A', fingerprint: 'prompt-A', generation: 5, actionKey: 'session-A:5:prompt-A' });
  assert.deepEqual(await older.actions.submitNav({ direction: 'prev', generation: 4 }),
    { handled: true, queued: false, consumed: false });
  assert.deepEqual(stale.writes, []);
  assert.deepEqual(older.writes, []);
});

test('submitNav is refused when the captured origin is no longer current', async () => {
  let current = false;
  const h = harness({ originCurrent: () => current });
  assert.deepEqual(await h.actions.submitNav({ direction: 'prev' }),
    { handled: true, queued: false, consumed: false });
  current = true;
  assert.deepEqual(await h.actions.submitNav({ direction: 'prev' }),
    { handled: true, queued: true, consumed: true });
  assert.equal(h.writes.length, 1);
});

test('a checkbox row keeps its own action key so two rows queue side by side', async () => {
  const h = harness();
  await h.actions.submitChoice({ value: '1', label: 'Cheese', actionKey: `${MENU_KEY}:1` });
  await h.actions.submitChoice({ value: '2', label: 'Mushroom', actionKey: `${MENU_KEY}:2` });
  assert.equal(h.writes.length, 2, 'the second row is not swallowed by the first row\'s key');
  assert.deepEqual(h.started, [`${MENU_KEY}:1`, `${MENU_KEY}:2`]);
  assert.deepEqual(h.writes.map((write) => write.body.value), ['1', '2']);
  assert.deepEqual(h.writes.map((write) => write.opts.actionKey), [`${MENU_KEY}:1`, `${MENU_KEY}:2`]);
  // The wire body is unchanged: a toggle is still a plain value selection, never a submit.
  assert.equal(h.writes[0].body.submit, undefined);
  assert.equal(h.writes[0].body.label, 'Cheese');
  assert.equal(h.writes[0].body.fingerprint, 'prompt-A');
});

test('a repeat of the same row while it is in flight is still refused', async () => {
  const h = harness({ refusedKeys: [`${MENU_KEY}:1`] });
  assert.deepEqual(await h.actions.submitChoice({ value: '1', label: 'Cheese', actionKey: `${MENU_KEY}:1` }),
    { handled: true, queued: false, consumed: false });
  await h.actions.submitChoice({ value: '2', label: 'Mushroom', actionKey: `${MENU_KEY}:2` });
  assert.deepEqual(h.writes.map((write) => write.body.value), ['2']);
});

test('a per-request key from another menu is refused (the key is scoped to this menu)', async () => {
  const h = harness();
  for (const actionKey of ['session-B:9:other-prompt', `${MENU_KEY}x:1`, 'session-A']) {
    assert.deepEqual(await h.actions.submitChoice({ value: '1', label: 'Cheese', actionKey }),
      { handled: true, queued: false, consumed: false }, actionKey);
  }
  assert.deepEqual(h.writes, []);
});

test('single-select, submit and free text still use the menu-level key', async () => {
  const h = harness();
  await h.actions.submitChoice({ value: '2', label: 'Large' });
  await h.actions.submitForm();
  await h.actions.submitChoice({ value: '3', label: 'Other', actionKey: MENU_KEY });
  assert.deepEqual(h.writes.map((write) => write.opts.actionKey), [MENU_KEY, MENU_KEY, MENU_KEY]);
  assert.deepEqual(h.writes[1].body, { session_id: 'session-A', submit: true, fingerprint: 'prompt-A', generation: 4 });
  assert.equal(h.writes[1].opts.text, 'Submit terminal selection');
  assert.equal(h.writes[0].opts.text, 'Select terminal option 2: Large');
});

test('the module exports exactly the five entry points, frozen', () => {
  assert.deepEqual(Object.keys(terminalChoiceActions), ['createPrivateTerminalChoiceActions']);
  const actions = terminalChoiceActions.createPrivateTerminalChoiceActions({});
  assert.deepEqual(Object.keys(actions).sort(), ['sendFreeText', 'submitAnswers', 'submitChoice', 'submitForm', 'submitNav']);
  assert.equal(Object.isFrozen(actions), true);
});

// The structured question form submits
// `{session_id, request_id, answers}` under its own `<sessionId>:form:<requestId>` de-dup key, so a
// double tap on `Submit answers` collapses to one queued command while the form's own answers — never
// a value/label/nav keystroke — are what reaches the server.
const FORM_REQUEST = 'hookquestion-1-a';
const FORM_KEY = `session-A:form:${FORM_REQUEST}`;
const FORM_ANSWERS = { 'Which toppings do you want?': 'Cheese, no onions', 'Which size do you want?': 'Medium' };
const formChoice = () => ({
  sessionId: 'session-A', fingerprint: FORM_REQUEST, generation: 0, actionKey: MENU_KEY,
  form: { requestId: FORM_REQUEST },
});

test('submitAnswers queues {session_id, request_id, answers} under the form key', async () => {
  const h = harness({ choice: formChoice() });
  const result = await h.actions.submitAnswers({ requestId: FORM_REQUEST, answers: FORM_ANSWERS, fingerprint: FORM_REQUEST, generation: 0 });
  assert.deepEqual(result, { handled: true, queued: true, consumed: true });
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].type, 'session.select_choice');
  assert.deepEqual(h.writes[0].body, { session_id: 'session-A', request_id: FORM_REQUEST, answers: FORM_ANSWERS });
  assert.equal(h.writes[0].opts.actionKey, FORM_KEY);
  assert.equal(h.writes[0].opts.text, 'Submit question answers');
  assert.deepEqual(h.started, [FORM_KEY]);
  assert.deepEqual(h.statuses, ['queued', 'finally']);
});

test('a double tap on Submit answers is refused while the first is in flight', async () => {
  const h = harness({ choice: formChoice(), refusedKeys: [FORM_KEY] });
  assert.deepEqual(await h.actions.submitAnswers({ requestId: FORM_REQUEST, answers: FORM_ANSWERS, fingerprint: FORM_REQUEST, generation: 0 }),
    { handled: true, queued: false, consumed: false });
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.started, [FORM_KEY]);
});

test('submitAnswers refuses a malformed request without touching the outbox', async () => {
  const h = harness({ choice: formChoice() });
  const bad = [
    { answers: FORM_ANSWERS, fingerprint: FORM_REQUEST },
    { requestId: '   ', answers: FORM_ANSWERS, fingerprint: FORM_REQUEST },
    { requestId: FORM_REQUEST, fingerprint: FORM_REQUEST },
    { requestId: FORM_REQUEST, answers: null, fingerprint: FORM_REQUEST },
    { requestId: FORM_REQUEST, answers: [], fingerprint: FORM_REQUEST },
    { requestId: FORM_REQUEST, answers: 'Cheese', fingerprint: FORM_REQUEST },
  ];
  for (const request of bad) {
    assert.deepEqual(await h.actions.submitAnswers(request), { handled: true, queued: false, consumed: false }, JSON.stringify(request));
  }
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.started, []);
});

test('submitAnswers is refused once the tail\'s question moved on', async () => {
  const h = harness({ choice: formChoice() });
  assert.deepEqual(await h.actions.submitAnswers({ requestId: FORM_REQUEST, answers: FORM_ANSWERS, fingerprint: 'hookquestion-2-b', generation: 0 }),
    { handled: true, queued: false, consumed: false });
  assert.deepEqual(h.writes, []);
});

test('a queued nav reports the transport failure through onError instead of a silent drop', async () => {  const writes = [];
  const statuses = [];
  const operation = {};
  const actions = terminalChoiceActions.createPrivateTerminalChoiceActions({
    getCurrentChoice: () => ({ sessionId: 'session-A', fingerprint: 'prompt-A', generation: 4, actionKey: MENU_KEY }),
    captureOrigin: () => ({ lease: {}, operation }),
    originCurrent: () => true,
    getChoiceOperation: () => operation,
    markStarted: () => true,
    enqueueRemoteAction: async (...args) => { writes.push(args); throw new Error('action_required'); },
    onError: (error) => statuses.push(`error:${error.message}`),
    onFinally: () => statuses.push('finally'),
  });
  await assert.rejects(() => actions.submitNav({ direction: 'prev' }), /action_required/);
  assert.equal(writes.length, 1);
  assert.deepEqual(statuses, ['error:action_required', 'finally']);
});

// The nav body `submitNav` builds used to be dropped by the outbox normalizer
// (`if (!submit && !value && !label) return null`), so `‹ Back` never reached the queue and the card
// answered "Could not confirm the selection. Try again.". These assertions pin the normalizer side of
// the contract; the module side is the two `submitNav` tests above.
test('the nav body submitNav builds survives outbox normalization with its keystroke intact', () => {
  const options = {
    types: new Set(['session.select_choice']),
    messageTypes: new Set(),
    providerKey: (value) => String(value || ''),
  };
  const normalize = (body) => commandOutcomePolicy.normalizeEntry({
    id: 'phone_nav_01', type: 'session.select_choice', body,
    sessionId: 'session-A', status: 'queued', attempts: 0,
  }, options);
  const prev = normalize({ session_id: 'session-A', nav: 'prev', fingerprint: 'prompt-A' });
  assert.deepEqual(prev.body, { session_id: 'session-A', nav: 'prev', fingerprint: 'prompt-A' });
  assert.equal(prev.actionKind, 'terminal-choice');
  assert.equal(prev.actionKey, 'session-A:prompt-A:prev');
  assert.equal(prev.text, 'Go to previous question');
  // A persisted entry keeps an immutable command tuple, so a reload re-sends the same keystroke.
  assert.deepEqual(prev.command.body, { session_id: 'session-A', nav: 'prev', fingerprint: 'prompt-A' });
  const next = normalize({ session_id: 'session-A', nav: 'next', fingerprint: 'prompt-A', generation: 4 });
  assert.deepEqual(next.body, { session_id: 'session-A', nav: 'next', fingerprint: 'prompt-A', generation: 4 });
  assert.equal(next.actionKey, 'session-A:prompt-A:next');
  assert.equal(next.text, 'Go to next question');
  // An unknown direction is still refused outright — only the two real keystrokes normalize.
  assert.equal(normalize({ session_id: 'session-A', nav: 'sideways', fingerprint: 'prompt-A' }), null);
  // A nav request is not a submit, and the value / submit paths are unchanged by this branch.
  const value = normalize({ session_id: 'session-A', value: '1', label: 'Cheese', fingerprint: 'prompt-A' });
  assert.deepEqual(value.body, { session_id: 'session-A', value: '1', label: 'Cheese', fingerprint: 'prompt-A' });
  assert.equal(value.body.nav, undefined);
  assert.equal(value.actionKey, 'session-A:prompt-A:choice');
  assert.equal(value.text, 'Select terminal option 1: Cheese');
  const submit = normalize({ session_id: 'session-A', submit: true, fingerprint: 'prompt-A' });
  assert.deepEqual(submit.body, { session_id: 'session-A', submit: true, fingerprint: 'prompt-A' });
  assert.equal(submit.actionKey, 'session-A:prompt-A:submit');
  assert.equal(submit.text, 'Submit terminal selection');
});
