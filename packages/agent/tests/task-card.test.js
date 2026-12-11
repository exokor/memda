'use strict';

// llm/task-card.js is the ONE normaliser for the card a lead hands to a delegation. Pure unit
// test -- the module is dependency-free (no brain, no network, no fs), so this file opens nothing
// and stubs nothing.
//
// The two behaviours worth pinning: an ABSENT card is never an error (the profile default answers,
// and an INVALID card is always refused with `task_invalid` whose `detail` NAMES the offending
// field -- the field name is what the lead needs to fix the call, so it is asserted literally.

const { test } = require('node:test');
const assert = require('node:assert/strict');

// The agent workspace directory, off the layout table (`memda` here, `packages/agent` in the OSS
// export): the in-repo fixture path below is repository-relative.
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const AGENT_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/agent')];

const {
  CARD_KEYS,
  MAX_FILES,
  MAX_FILE_CHARS,
  MAX_SUMMARY_CHARS,
  TASK_CLASSES,
  TASK_RISKS,
  TASK_SIZES,
  defaultTaskClass,
  normalizeTaskCard,
} = require('../llm/task-card');

/** Run `fn` and return the thrown error, asserting it is a task_invalid refusal. */
function refusal(fn) {
  let error = null;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  assert.ok(error, 'the call was refused');
  assert.equal(error.code, 'task_invalid');
  assert.equal(typeof error.detail, 'string');
  assert.ok(error.detail.length > 0, 'a refusal always names the field');
  assert.match(error.message, /^task_invalid: /);
  return error;
}

test('the exported vocabulary is frozen and matches the published contract', () => {
  assert.deepEqual([...TASK_CLASSES], ['implement', 'test-fix', 'debug', 'explore', 'review', 'census', 'docs', 'measure']);
  assert.deepEqual([...TASK_SIZES], ['S', 'M', 'L']);
  assert.deepEqual([...TASK_RISKS], ['low', 'high']);
  assert.deepEqual([...CARD_KEYS], ['class', 'size', 'risk', 'files', 'summary']);
  assert.equal(MAX_FILES, 32);
  assert.equal(MAX_FILE_CHARS, 512);
  assert.equal(MAX_SUMMARY_CHARS, 120);
  assert.ok(Object.isFrozen(TASK_CLASSES) && Object.isFrozen(CARD_KEYS));
});

test('a card-less launch gets the profile default, never an error', () => {
  assert.equal(defaultTaskClass('review'), 'explore');
  assert.equal(defaultTaskClass('implementation'), 'implement');
  assert.equal(defaultTaskClass('legacy'), 'implement');
  assert.equal(defaultTaskClass(undefined), 'implement');

  for (const missing of [undefined, null]) {
    assert.deepEqual(normalizeTaskCard(missing), { class: 'implement', size: null, risk: null, files: [], summary: '' });
    assert.deepEqual(normalizeTaskCard(missing, { workerProfile: 'review' }), { class: 'explore', size: null, risk: null, files: [], summary: '' });
  }
});

test('a complete, valid card passes through unchanged', () => {
  const card = { class: 'debug', size: 'M', risk: 'high', files: ['packages/agent/mcp-server.js', 'packages/agent/llm/task-card.js'], summary: 'delegate row missing for implementation launches' };
  assert.deepEqual(normalizeTaskCard(card, { workerProfile: 'implementation' }), card);
  // The normaliser never mutates its input.
  assert.deepEqual(card, { class: 'debug', size: 'M', risk: 'high', files: ['packages/agent/mcp-server.js', 'packages/agent/llm/task-card.js'], summary: 'delegate row missing for implementation launches' });
});

test('an explicit class wins over the profile default, and class is the one required key', () => {
  assert.equal(normalizeTaskCard({ class: 'explore' }, { workerProfile: 'implementation' }).class, 'explore');
  assert.equal(refusal(() => normalizeTaskCard({ size: 'M' })).detail, 'class');
  assert.equal(refusal(() => normalizeTaskCard({ class: null })).detail, 'class');
  assert.equal(refusal(() => normalizeTaskCard({ class: 7 })).detail, 'class');
});

test('optional fields default to null/empty and are shape-checked when present', () => {
  const bare = normalizeTaskCard({ class: 'census' });
  assert.deepEqual(bare, { class: 'census', size: null, risk: null, files: [], summary: '' });
  assert.equal(normalizeTaskCard({ class: 'census', size: null, risk: null, files: null, summary: null }).size, null);

  assert.equal(refusal(() => normalizeTaskCard({ class: 'census', size: 'XL' })).detail, 'size');
  assert.equal(refusal(() => normalizeTaskCard({ class: 'census', risk: 'medium' })).detail, 'risk');
  assert.equal(refusal(() => normalizeTaskCard({ class: 'census', summary: 42 })).detail, 'summary');
  assert.equal(refusal(() => normalizeTaskCard({ class: 'census', files: 'a.js' })).detail, 'files');
});

test('an unknown class is refused by name', () => {
  assert.equal(refusal(() => normalizeTaskCard({ class: 'refactor' })).detail, 'class');
  assert.equal(refusal(() => normalizeTaskCard({ class: 'Implement' })).detail, 'class');
});

test('an unknown key is refused, and the refusal names the key', () => {
  assert.equal(refusal(() => normalizeTaskCard({ class: 'debug', priority: 'high' })).detail, 'priority');
  // A prototype-polluting key is just an unknown key -- it is never merged anywhere.
  assert.equal(refusal(() => normalizeTaskCard({ class: 'debug', __proto__x: 1 })).detail, '__proto__x');
});

test('more than 32 files is refused, and the refusal names the field', () => {
  const files = Array.from({ length: MAX_FILES }, (_, i) => `packages/agent/src/f${i}.js`);
  assert.equal(normalizeTaskCard({ class: 'debug', files }).files.length, MAX_FILES, 'exactly the ceiling is accepted');
  assert.equal(refusal(() => normalizeTaskCard({ class: 'debug', files: [...files, 'packages/agent/src/one-too-many.js'] })).detail, 'files');
});

test('a summary over 120 characters is refused, and the refusal names the field', () => {
  assert.equal(normalizeTaskCard({ class: 'docs', summary: 'x'.repeat(MAX_SUMMARY_CHARS) }).summary.length, MAX_SUMMARY_CHARS);
  assert.equal(refusal(() => normalizeTaskCard({ class: 'docs', summary: 'x'.repeat(MAX_SUMMARY_CHARS + 1) })).detail, 'summary');
});

test('a path escaping the repository is refused, and the refusal names the field', () => {
  assert.equal(refusal(() => normalizeTaskCard({ class: 'debug', files: ['../x'] })).detail, 'files');
  assert.equal(refusal(() => normalizeTaskCard({ class: 'debug', files: ['/etc/passwd'] })).detail, 'files');
  assert.equal(refusal(() => normalizeTaskCard({ class: 'debug', files: ['packages/agent/../etc/passwd'] })).detail, 'files');
  assert.equal(refusal(() => normalizeTaskCard({ class: 'debug', files: [''] })).detail, 'files');
  // An ordinary in-repo path stays accepted.
  assert.deepEqual(normalizeTaskCard({ class: 'debug', files: [`${AGENT_DIR}/lib/helper-rules/store.js`] }).files, [`${AGENT_DIR}/lib/helper-rules/store.js`]);
});

test('a file path over 512 characters is refused by name', () => {
  assert.equal(refusal(() => normalizeTaskCard({ class: 'debug', files: ['a'.repeat(MAX_FILE_CHARS + 1)] })).detail, 'files');
});

test('control characters are stripped from the summary (the panel renders it as one line)', () => {
  assert.equal(normalizeTaskCard({ class: 'docs', summary: 'ok\u0000bad\u001b[31m' }).summary, 'okbad[31m');
  // A file path is NOT rewritten -- a silently repaired path would name a different file. An
  // in-repo entry is stored verbatim, control characters and all.
  assert.deepEqual(normalizeTaskCard({ class: 'docs', files: ['a\u0000b.js'] }).files, ['a\u0000b.js']);
});

test('a non-object card is refused', () => {
  assert.equal(refusal(() => normalizeTaskCard('debug')).detail, 'task');
  assert.equal(refusal(() => normalizeTaskCard(['debug'])).detail, 'task');
  assert.equal(refusal(() => normalizeTaskCard(7)).detail, 'task');
});
