'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// The phone's Back/Next arrows
// post `{session_id, nav:'prev'|'next', fingerprint, generation?}` on `session.select_choice` — the
// same type the option taps use — so the outbox policy has to normalize a nav-only body instead of
// rejecting it as an empty command. This is the policy half of the contract; the builder half lives
// in public/m/private-terminal-choice-actions.js (`submitNav`).
//
// Note: tests/terminal-draft-auth.04.test.js already unit-tests this module, so the nav normalisation
// assertions live here and in tests/mobile-terminal-choice-actions.test.js.
const policy = require('../public/m/command-outcome-policy');

const options = () => ({
  types: new Set(['session.select_choice']),
  messageTypes: new Set(),
  providerKey: (value) => String(value || ''),
});

const navRaw = (body, overrides = {}) => ({
  id: 'phone_nav_01', type: 'session.select_choice', body,
  sessionId: 'session-A', status: 'queued', attempts: 0, ...overrides,
});

test('a nav-only select_choice normalizes instead of being dropped as empty', () => {
  const normalize = (body) => policy.normalizeEntry(navRaw(body), options());
  const prev = normalize({ session_id: 'session-A', nav: 'prev', fingerprint: 'prompt-A' });
  assert.notEqual(prev, null);
  assert.deepEqual(prev.body, { session_id: 'session-A', nav: 'prev', fingerprint: 'prompt-A' });
  assert.equal(prev.actionKind, 'terminal-choice');
  assert.equal(prev.actionKey, 'session-A:prompt-A:prev');
  assert.equal(prev.text, 'Go to previous question');
  // A nav request is a keystroke, never a submit.
  assert.equal(prev.body.submit, undefined);
  const next = normalize({ session_id: 'session-A', nav: 'next', fingerprint: 'prompt-A', generation: 4 });
  assert.deepEqual(next.body, { session_id: 'session-A', nav: 'next', fingerprint: 'prompt-A', generation: 4 });
  assert.equal(next.actionKey, 'session-A:prompt-A:next');
  assert.equal(next.text, 'Go to next question');
});

test('the nav key keeps its own identity per direction and per menu', () => {
  const normalize = (body) => policy.normalizeEntry(navRaw(body), options());
  const key = (nav, fingerprint) => normalize({ session_id: 'session-A', nav, fingerprint }).actionKey;
  assert.equal(key('prev', 'prompt-A'), 'session-A:prompt-A:prev');
  assert.equal(key('next', 'prompt-A'), 'session-A:prompt-A:next');
  assert.equal(key('prev', 'prompt-B'), 'session-A:prompt-B:prev');
  // The three actions on one menu are three distinct outbox rows.
  const tap = normalize({ session_id: 'session-A', value: '1', label: 'Cheese', fingerprint: 'prompt-A' });
  const submit = normalize({ session_id: 'session-A', submit: true, fingerprint: 'prompt-A' });
  assert.equal(new Set([key('prev', 'prompt-A'), tap.actionKey, submit.actionKey]).size, 3);
  assert.deepEqual([tap.actionKey, submit.actionKey], ['session-A:prompt-A:choice', 'session-A:prompt-A:submit']);
});

test('a nav body survives capture so a reload re-sends the same keystroke', () => {
  const body = { session_id: 'session-A', nav: 'prev', fingerprint: 'prompt-A' };
  const captured = policy.capture({ id: 'phone_nav_01', type: 'session.select_choice', body });
  assert.equal(captured.tuple.body.nav, 'prev');
  assert.equal(Object.isFrozen(captured.tuple.body), true);
  assert.equal(policy.same(captured.tuple, policy.capture({ id: 'phone_nav_01', type: 'session.select_choice',
    body: { fingerprint: 'prompt-A', nav: 'prev', session_id: 'session-A' } }).tuple), true);
  // The entry the policy builds from that body is the same immutable command, not a rewritten one.
  const entry = policy.normalizeEntry(navRaw(body), options());
  assert.equal(policy.same(entry.command, captured.tuple), true);
  assert.equal(policy.same(policy.normalizeEntry({ ...entry, status: 'sending' }, options()).command, captured.tuple), true);
});

test('an unknown or missing direction is still refused, never sent as a junk choice', () => {
  const normalize = (body) => policy.normalizeEntry(navRaw(body), options());
  assert.equal(normalize({ session_id: 'session-A', nav: 'sideways', fingerprint: 'prompt-A' }), null);
  assert.equal(normalize({ session_id: 'session-A', nav: 'PREV', fingerprint: 'prompt-A' }), null);
  assert.equal(normalize({ session_id: 'session-A', nav: 1, fingerprint: 'prompt-A' }), null);
  // No direction, no value, no label: nothing was chosen, so there is nothing to send.
  assert.equal(normalize({ session_id: 'session-A', fingerprint: 'prompt-A' }), null);
  assert.equal(normalize({ session_id: 'session-A', nav: '', value: '  ', label: '  ' }), null);
});

test('the value and submit paths are untouched by the nav branch', () => {  const normalize = (body) => policy.normalizeEntry(navRaw(body), options());
  const value = normalize({ session_id: 'session-A', value: '1', label: 'Cheese', fingerprint: 'prompt-A' });
  assert.deepEqual(value.body, { session_id: 'session-A', value: '1', label: 'Cheese', fingerprint: 'prompt-A' });
  assert.equal(value.body.nav, undefined);
  assert.equal(value.actionKey, 'session-A:prompt-A:choice');
  assert.equal(value.text, 'Select terminal option 1: Cheese');
  const submit = normalize({ session_id: 'session-A', submit: true, fingerprint: 'prompt-A' });
  assert.deepEqual(submit.body, { session_id: 'session-A', submit: true, fingerprint: 'prompt-A' });
  assert.equal(submit.actionKey, 'session-A:prompt-A:submit');
  assert.equal(submit.text, 'Submit terminal selection');
  // `action: 'submit'` still means submit, and a submit is never also a nav.
  const legacySubmit = normalize({ session_id: 'session-A', action: 'submit', nav: 'prev', fingerprint: 'prompt-A' });
  assert.deepEqual(legacySubmit.body, { session_id: 'session-A', submit: true, fingerprint: 'prompt-A' });
  assert.equal(legacySubmit.body.nav, undefined);
});

// The structured question form
// posts `{session_id, request_id, answers}` on `session.select_choice` — the same field-carried-unless-
// normalized bug class as `nav`. If the policy drops `request_id`/`answers` the phone's
// `Submit answers` reaches the server as an empty body and the hook is never answered. This is the
// policy half; the builder half is `submitAnswers` in public/m/private-terminal-choice-actions.js.
const FORM_REQUEST = 'hookquestion-1-a';
const FORM_ANSWERS = { 'Which toppings do you want?': 'Cheese, no onions', 'Which size do you want?': 'Medium' };

test('a form-only select_choice normalizes with its request_id and answers intact', () => {
  const normalize = (body, overrides) => policy.normalizeEntry(navRaw(body, overrides), options());
  const form = normalize({ session_id: 'session-A', request_id: FORM_REQUEST, answers: FORM_ANSWERS, fingerprint: FORM_REQUEST, generation: 4 });
  assert.notEqual(form, null);
  assert.deepEqual(form.body, {
    session_id: 'session-A', request_id: FORM_REQUEST, answers: FORM_ANSWERS, fingerprint: FORM_REQUEST, generation: 4,
  });
  assert.equal(form.actionKind, 'terminal-choice');
  assert.equal(form.actionKey, `session-A:${FORM_REQUEST}:form`);
  // A form is a whole-question submission, never a plain value tap or a nav keystroke.
  assert.equal(form.body.value, undefined);
  assert.equal(form.body.label, undefined);
  assert.equal(form.body.nav, undefined);
  assert.equal(form.body.submit, undefined);
  // Generation 0 is the default, so the same body without one normalizes identically.
  const zero = normalize({ session_id: 'session-A', request_id: FORM_REQUEST, answers: FORM_ANSWERS, fingerprint: FORM_REQUEST });
  assert.deepEqual(zero.body, { session_id: 'session-A', request_id: FORM_REQUEST, answers: FORM_ANSWERS, fingerprint: FORM_REQUEST });
  // The label the app queued rode along on the entry, so the outbox row reads honestly.
  const labelled = normalize({ session_id: 'session-A', request_id: FORM_REQUEST, answers: FORM_ANSWERS, fingerprint: FORM_REQUEST },
    { text: 'Submit question answers' });
  assert.equal(labelled.text, 'Submit question answers');
});

test('a form body without answers — or answers that are not a record — is refused, never sent', () => {
  const normalize = (body) => policy.normalizeEntry(navRaw(body), options());
  assert.equal(normalize({ session_id: 'session-A', request_id: FORM_REQUEST, fingerprint: FORM_REQUEST }), null);
  assert.equal(normalize({ session_id: 'session-A', request_id: FORM_REQUEST, answers: null, fingerprint: FORM_REQUEST }), null);
  assert.equal(normalize({ session_id: 'session-A', request_id: FORM_REQUEST, answers: [], fingerprint: FORM_REQUEST }), null);
  assert.equal(normalize({ session_id: 'session-A', request_id: FORM_REQUEST, answers: 'Cheese', fingerprint: FORM_REQUEST }), null);
  // No request, no value, no label, no nav, no submit: still nothing to send.
  assert.equal(normalize({ session_id: 'session-A', fingerprint: FORM_REQUEST }), null);
});

test('a form body survives capture so a reload re-sends the same answers', () => {
  const body = { session_id: 'session-A', request_id: FORM_REQUEST, answers: FORM_ANSWERS, fingerprint: FORM_REQUEST };
  const captured = policy.capture({ id: 'phone_form_01', type: 'session.select_choice', body });
  assert.deepEqual(captured.tuple.body.request_id, FORM_REQUEST);
  assert.deepEqual(captured.tuple.body.answers, FORM_ANSWERS);
  assert.equal(Object.isFrozen(captured.tuple.body), true);
  assert.equal(Object.isFrozen(captured.tuple.body.answers), true);
  // Key order in the answers object never changes the command identity (canonical clone).
  const reordered = policy.capture({ id: 'phone_form_01', type: 'session.select_choice', body: {
    fingerprint: FORM_REQUEST, answers: { 'Which size do you want?': 'Medium', 'Which toppings do you want?': 'Cheese, no onions' },
    request_id: FORM_REQUEST, session_id: 'session-A',
  } });
  assert.equal(policy.same(captured.tuple, reordered.tuple), true);
  const entry = policy.normalizeEntry({ id: 'phone_form_01', type: 'session.select_choice', body,
    sessionId: 'session-A', status: 'queued', attempts: 0, text: 'Submit question answers' }, options());
  assert.equal(policy.same(entry.command, captured.tuple), true);
});
