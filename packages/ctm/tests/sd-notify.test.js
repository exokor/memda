'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { watchdogIntervalMs } = require('../lib/sd-notify');

test('systemd watchdog interval uses half of WATCHDOG_USEC', () => {
  assert.equal(watchdogIntervalMs({ WATCHDOG_USEC: '30000000' }), 15000);
});

test('systemd watchdog interval is disabled without notify socket or valid usec', () => {
  assert.equal(watchdogIntervalMs({}), 0);
  assert.equal(watchdogIntervalMs({ NOTIFY_SOCKET: '/tmp/notify.sock', WATCHDOG_USEC: '0' }), 0);
});
