'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

let TokenAck = {};
try {
  TokenAck = require('../public/js/terminal-image-token-ack');
} catch {}

test('detects a provider session-wide image ordinal instead of the provisional draft ordinal', () => {
  assert.equal(typeof TokenAck.detectAddedToken, 'function');
  assert.deepEqual(
    TokenAck.detectAddedToken(['[Image #10]'], ['[Image #10]', '[Image #11]']),
    { label: '[Image #11]', ordinal: 11 },
  );
});

test('detects another occurrence when provider labels repeat and resolves ambiguity to the lowest ordinal', () => {
  assert.deepEqual(
    TokenAck.detectAddedToken(['[Image #3]'], ['[Image #3]', '[Image #3]']),
    { label: '[Image #3]', ordinal: 3 },
  );
  assert.deepEqual(
    TokenAck.detectAddedToken([], ['[Image #12]', '[Image #11]']),
    { label: '[Image #11]', ordinal: 11, ambiguous: true },
  );
});

test('extracts wrapped terminal tokens without depending on line boundaries', () => {
  assert.deepEqual(
    TokenAck.extractTokens('prompt [Image #1]\ncontinued [Image #11]'),
    ['[Image #1]', '[Image #11]'],
  );
});
