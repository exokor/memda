'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'bin', 'generate-protocol-table.js'),
  'utf8',
);

test('protocol generator does not curate retired activation/history messages', () => {
  const retired = /terminal-activate-v2|terminal-activation-(?:refused|ready|cause)|activation-delivery-|activation-frame-granted|activation-presentation-committed|terminal-history-|seed-part-ack/;
  assert.doesNotMatch(source, retired);
  assert.match(source, /type: 'stream-resync', family: 'general'/);
  assert.match(source, /type: 'keyframe-nack', family: 'general'/);
  assert.match(source, /type: 'terminal-geometry-claim-ack-v2', family: 'geometry'/);
  assert.doesNotMatch(source, /ACTIVATION_NAME_RE/);
});
