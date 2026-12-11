'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { measureFunction } = require('../../../tools/file-size-lint');

const root = path.join(__dirname, '..');

function source(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function functionLineCount(fileSource, name) {
  return measureFunction(fileSource, `^async function ${name}\\(`).length;
}

test('chat phases share one plain mutable run-state object with no accessor aliases', () => {
  const { createChatRunState, MUTABLE_CHAT_RUN_FIELDS } = require('../chat/run-state');
  const state = createChatRunState();
  assert.ok(MUTABLE_CHAT_RUN_FIELDS.length >= 17);
  for (const field of MUTABLE_CHAT_RUN_FIELDS) {
    const descriptor = Object.getOwnPropertyDescriptor(state, field);
    assert.ok(descriptor, `missing run-state field: ${field}`);
    assert.equal(typeof descriptor.get, 'undefined', `${field} must not be an accessor`);
    assert.equal(typeof descriptor.set, 'undefined', `${field} must not be an accessor`);
  }

  const chatSource = source('chat.js');
  const stepSource = source('chat/phases/run-step.js');
  assert.match(chatSource, /createChatRunState\(\)/);
  assert.doesNotMatch(chatSource, /get _attemptContextMessages\(\)|set _attemptContextMessages\(/);
  assert.match(stepSource, /ctx\.state\._attemptContextMessages/);
  assert.doesNotMatch(stepSource, /ctx\._attemptContextMessages/);
});

test('chat orchestration stays below the approved 800-line ceiling', () => {
  assert.ok(
    functionLineCount(source('chat.js'), 'chat') <= 800,
    'chat() must be decomposed into bounded phase modules',
  );
});
