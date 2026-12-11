'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getStateDetector } = require('../workers/state-detectors');
const { advanceRenderedFrameProbe } = require('../lib/rendered-frame-stream');

test('recognizes a Claude frame whose ANSI and composer evidence span PTY chunks', () => {
  const detector = getStateDetector('claude-code');
  let carry = '';
  const chunks = [
    'Permission allow rule (managed policy settings)\r\n\x1b[',
    '1G\x1b[38;2;180;190;220m› \x1b[39m\r\n',
    '\x1b[3Gauto mo',
    'de on (shift+tab to cycle) · esc to interrupt\x1b[31G',
  ];

  for (let index = 0; index < chunks.length; index += 1) {
    const result = advanceRenderedFrameProbe({
      carry,
      chunk: chunks[index],
      isRenderedFrame: value => detector.isRenderedFrameChunk(value),
    });
    carry = result.carry;
    assert.strictEqual(result.rendered, index === chunks.length - 1);
  }
});

test('keeps the probe bounded and does not promote startup diagnostics', () => {
  const detector = getStateDetector('claude-code');
  const result = advanceRenderedFrameProbe({
    carry: 'x'.repeat(100_000),
    chunk: '\r\nPermission allow rule (managed policy settings)\r\n',
    maxChars: 4096,
    isRenderedFrame: value => detector.isRenderedFrameChunk(value),
  });

  assert.strictEqual(result.rendered, false);
  assert.strictEqual(result.carry.length, 4096);
});
