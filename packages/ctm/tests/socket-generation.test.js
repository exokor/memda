'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  CONNECTIONS_PER_BOOT_MILLISECOND,
  socketGenerationSeed,
} = require('../lib/socket-generation');

test('a later server boot cannot reuse the prior boot connection-generation range', () => {
  const priorBoot = socketGenerationSeed(1_786_719_000_000);
  const replacementBoot = socketGenerationSeed(1_786_719_000_001);
  assert.equal(replacementBoot - priorBoot, CONNECTIONS_PER_BOOT_MILLISECOND);
  assert.ok(replacementBoot > priorBoot + CONNECTIONS_PER_BOOT_MILLISECOND - 1);
  assert.ok(Number.isSafeInteger(replacementBoot));
});

test('invalid or unsafe clocks are rejected instead of emitting an ambiguous generation', () => {
  assert.throws(() => socketGenerationSeed(0), RangeError);
  assert.throws(() => socketGenerationSeed(Number.MAX_SAFE_INTEGER), RangeError);
});
