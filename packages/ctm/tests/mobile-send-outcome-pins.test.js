'use strict';
// The phone's outcome policy (public/m/command-outcome-policy.js) must stop parking a
// DEFINITE no-effect refusal as `needs_attention`:
//   It deletes `needs_attention` as a user-visible state and deletes the fixed sentence
//       "Delivery outcome needs review…".
//   It classifies by a shared registry: a `choice_not_submit_form` refusal (HTTP 400,
//       input effect none) is a definite "nothing was typed" refusal, never an ambiguous park.
// The policy module is loaded the way tests/mobile-command-outcome-policy.test.js loads it (a plain
// require of the UMD-ish `(function attach(root){…})(globalThis)` file).
//
// Red pins: today classifyFailure returns 'needs_attention' for a `choice*` 400 (line 195's
// `status >= 400 && status < 500 && /choice|…/` rule) and outboxReviewStatus returns the fixed
// "needs review" sentence; and app.js:6496 still forces needs_attention for a manualCheck row.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const policy = require('../public/m/command-outcome-policy');

// The server's own answer for this refusal: HTTP 400, the handler's refusal
// result for a single-select tab whose submit step does not exist.
const CHOICE_NOT_SUBMIT_FORM = Object.freeze({
  status: 400,
  payload: {
    ok: false,
    type: 'session.select_choice',
    result: {
      ok: false,
      error: 'choice_not_submit_form',
      message: 'The active choice menu does not have a separate submit step.',
    },
  },
});

const choiceEntry = (overrides = {}) => ({
  id: 'phone_test-1',
  type: 'session.select_choice',
  command: { type: 'session.select_choice', body: { session_id: 's', submit: true, fingerprint: 'f' } },
  ...overrides,
});

test('a choice_not_submit_form 400 is a definite no-effect refusal, never needs_attention', () => {
  const outcome = policy.classifyFailure(choiceEntry(), CHOICE_NOT_SUBMIT_FORM);
  assert.notEqual(
    outcome,
    'needs_attention',
    `a definite refusal (nothing was typed) must not park as needs_attention, got '${outcome}'`,
  );
});

test('outboxReviewStatus no longer returns the fixed "needs review" sentence', () => {
  const line = policy.outboxReviewStatus({ status: 'needs_attention', lastError: '' });
  assert.doesNotMatch(
    String(line),
    /needs review/i,
    `deletes the "Delivery outcome needs review…" sentence, got: ${JSON.stringify(line)}`,
  );
});

test('a replayed stored refusal (duplicate:true) is not needs_attention, and app.js drops the manualCheck park', () => {
  // The Check-delivery loop replays the stored refusal with `duplicate:true`; the policy must still
  // classify it as the same definite no-effect refusal.
  const duplicateRefusal = {
    status: 400,
    payload: { ...CHOICE_NOT_SUBMIT_FORM.payload, duplicate: true },
  };
  const outcome = policy.classifyFailure(choiceEntry({ manualCheck: true }), duplicateRefusal);
  assert.notEqual(
    outcome,
    'needs_attention',
    `a replayed refusal must not park, got '${outcome}'`,
  );

  // app.js cannot be loaded in a vm cheaply, so pin the app-side half as a source-text assertion.
  // Today public/m/app.js:6496 forces needs_attention for any manualCheck row BEFORE calling
  // classifyFailure — `entry.manualCheck ? 'needs_attention' : window.CTMMobileCommandOutcomePolicy.classifyFailure(...)`.
  // That branch must go so the policy actually applies.
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  assert.equal(
    appSource.includes("entry.manualCheck ? 'needs_attention'"),
    false,
    "public/m/app.js must no longer contain the literal entry.manualCheck ? 'needs_attention'",
  );
});
