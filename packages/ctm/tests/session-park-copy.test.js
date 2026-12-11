'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parkedSessionMessage } = require('../lib/session-park-copy');

test('park copy mentions inactivity only for idle reasons', () => {
  assert.match(parkedSessionMessage('idle', 12), /12 minutes of inactivity/);
  assert.match(parkedSessionMessage('freeze-expired', 30), /inactivity/);
  for (const reason of ['pressure', 'pressure-relief', 'rss-budget', 'cap', 'prewarm-cap', 'interactive-preempt']) {
    assert.doesNotMatch(parkedSessionMessage(reason, 0), /inactivity/i, reason);
  }
  assert.match(parkedSessionMessage('pressure', 0), /system memory pressure/);
  assert.match(parkedSessionMessage('cap', 0), /live-session limit/);
});
