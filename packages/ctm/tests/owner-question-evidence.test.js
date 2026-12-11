'use strict';

// The pure evidence key.
// Same covered inputs → same key; a change to the question, the ask line, an option label or the facts
// string → a different key. A `deadline:` salt is a distinct card. The machine
// id is deliberately NOT an input, so a re-registration never resurrects a card.

const test = require('node:test');
const assert = require('node:assert/strict');

const { questionEvidenceKey, EVIDENCE_KEY_VERSION } = require('../lib/program/owner-question-evidence');

test('the evidence key is stable for the same covered inputs and versioned', () => {
  const q = { question: 'Deploy the release?', ask: 'Deploy?', options: ['A: yes', 'B: no'], facts: '' };
  const first = questionEvidenceKey(q);
  const second = questionEvidenceKey({ ...q });
  assert.equal(first, second);
  assert.match(first, new RegExp(`^${EVIDENCE_KEY_VERSION}:[0-9a-f]{16}$`));
});

test('case/whitespace normalization matches the store dedupe rule', () => {
  const base = { question: 'Deploy the release?', ask: 'Deploy?', options: ['A: yes'], facts: '' };
  const noised = { question: '  DEPLOY   the   release?  ', ask: 'DEPLOY?', options: ['  a: YES '], facts: '' };
  assert.equal(questionEvidenceKey(base), questionEvidenceKey(noised));
});

test('a changed question, ask, option label or facts string changes the key', () => {
  const base = { question: 'Deploy the release?', ask: 'Deploy?', options: ['A: yes', 'B: no'], facts: 'staging is green' };
  const key = questionEvidenceKey(base);
  assert.notEqual(questionEvidenceKey({ ...base, question: 'Deploy the hotfix?' }), key);
  assert.notEqual(questionEvidenceKey({ ...base, ask: 'Ship it?' }), key);
  assert.notEqual(questionEvidenceKey({ ...base, options: ['A: yes', 'B: later'] }), key);
  assert.notEqual(questionEvidenceKey({ ...base, facts: 'staging is red' }), key);
  // Facts is only evidence when it is present and different.
  assert.notEqual(questionEvidenceKey({ ...base, facts: '' }), key);
});

test('the deadline salt makes a distinct key; the machine id is never an input', () => {
  const q = { question: 'Deploy the release?', ask: 'Deploy?', options: [], facts: '' };
  assert.notEqual(questionEvidenceKey(q, 'deadline:5000'), questionEvidenceKey(q));
  assert.notEqual(questionEvidenceKey(q, 'deadline:5000'), questionEvidenceKey(q, 'deadline:6000'));
  // No machine field is read, so two calls that differ only in an ignored extra field agree.
  assert.equal(questionEvidenceKey({ ...q, machine: 'ctm-a' }), questionEvidenceKey({ ...q, machine: 'ctm-b' }));
});
