'use strict';
// The shared send-refusal copy table.
//
// Two tables live in the module: COPY holds the phone's own three sentences (kept byte-identical, and
// pinned to exactly those codes elsewhere in the suite), and COMPOSER_COPY holds the refusals the
// desktop Conv composer renders but the phone has no inline branch for. For a COMPOSER_COPY code a
// caller-supplied server message WINS — the server names the specific image and why it could not be
// placed, which is more useful than the generic sentence.

const test = require('node:test');
const assert = require('node:assert/strict');

const copy = require('../public/js/send-refusal-copy.js');

test('an undeliverable image renders the plain sentence when the server sent no message', () => {
  assert.equal(
    copy.line('image_undeliverable'),
    'An image could not be sent, so nothing was sent. Attach it again and resend.'
  );
  assert.equal(copy.COMPOSER_COPY.image_undeliverable, copy.line('image_undeliverable'));
});

test('a server message wins for the undeliverable-image code, so the owner sees which image and why', () => {
  const message = 'Image #2 could not be sent: the image file is not on this machine. Nothing was sent.';
  assert.equal(copy.line('image_undeliverable', { message }), message);
  // An empty message is not a message: the canned sentence still stands.
  assert.equal(copy.line('image_undeliverable', { message: '' }), copy.COMPOSER_COPY.image_undeliverable);
});

test('the phone parity table still carries exactly its own three sentences', () => {
  assert.deepEqual(Object.keys(copy.COPY).sort(), ['session_busy', 'session_input_in_flight', 'session_waiting_for_approval']);
  assert.equal(
    copy.line('session_busy', { message: 'ignored' }),
    copy.COPY.session_busy,
    'the phone table wins over a caller message for a code it knows'
  );
});

test('unknown codes still fall back to the server message, then to the code itself', () => {
  assert.equal(copy.line('machine_restarting', { message: 'Box A is restarting.' }), 'Box A is restarting.');
  assert.equal(copy.line('machine_restarting'), 'Not sent — machine_restarting.');
  assert.equal(copy.line(''), 'Not sent — .');
  assert.equal(copy.line(null), 'Not sent — .');
  assert.equal(copy.line(12345), 'Not sent — 12345.');
  // Exact match only: a code that merely starts with a known one is not that code.
  assert.equal(copy.line('image_undeliverable_extra'), 'Not sent — image_undeliverable_extra.');
});

test('both tables and the module export are frozen', () => {
  assert.ok(Object.isFrozen(copy));
  assert.ok(Object.isFrozen(copy.COPY));
  assert.ok(Object.isFrozen(copy.COMPOSER_COPY));
});
