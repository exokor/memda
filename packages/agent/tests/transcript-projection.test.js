'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  attachProjectionFlags,
  runtimeProjectionFlags,
} = require('../runtime/transcript-projection');

test('replay-only diagnostics are durable but not replayable or CTM-projectable', () => {
  const flags = runtimeProjectionFlags('diagnostic', {
    partType: 'diagnostic',
    data: {
      replayOnly: true,
      reason: 'codec_only_omitted_reasoning',
      code: 'anthropic.empty_thinking',
    },
  });
  assert.deepEqual(flags, {
    partType: 'diagnostic',
    durable: true,
    replayable: false,
    ctmProjectable: false,
  });
});

test('ordinary diagnostics remain durable replayable conversation diagnostics', () => {
  const flags = attachProjectionFlags({
    partType: 'diagnostic',
    data: { code: 'model_step_finished_omitted_reasoning', evidence: 'model_step_finished' },
  }).runtimeProjection;
  assert.deepEqual(flags, {
    partType: 'diagnostic',
    durable: true,
    replayable: true,
    ctmProjectable: true,
  });
});
