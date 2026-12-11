'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { toolTerminalEventType } = require('../coding/turn-ledger/recorder');

test('tool terminal mapping is closed and preserves blocked/canceled truth', () => {
  assert.equal(toolTerminalEventType('succeeded'), 'tool.call.completed');
  assert.equal(toolTerminalEventType('failed'), 'tool.call.failed');
  assert.equal(toolTerminalEventType('blocked'), 'tool.call.blocked');
  assert.equal(toolTerminalEventType('canceled'), 'tool.call.canceled');
  assert.throws(() => toolTerminalEventType('maybe'), /unknown tool terminal verdict/);
});
