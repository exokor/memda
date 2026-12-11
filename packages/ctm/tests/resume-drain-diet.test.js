'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { resumeDrainDietDecision } = require('../lib/resume-admission');

const GB = 1024 * 1024 * 1024;
const HOUR = 60 * 60 * 1000;

test('drain diet keeps recent bounded sessions eligible', () => {
  assert.deepEqual(resumeDrainDietDecision({
    enabled: true,
    idleMs: 2 * HOUR,
    bytes: 200 * 1024 * 1024,
    maxIdleMs: 24 * HOUR,
    maxBytes: GB,
  }), {
    eligible: true,
    reason: '',
    idleHours: 2,
    bytes: 200 * 1024 * 1024,
  });
});

test('drain diet parks old or giant sessions', () => {
  assert.equal(resumeDrainDietDecision({
    enabled: true,
    idleMs: 25 * HOUR,
    bytes: 100,
    maxIdleMs: 24 * HOUR,
    maxBytes: GB,
  }).reason, 'idle');
  assert.equal(resumeDrainDietDecision({
    enabled: true,
    idleMs: HOUR,
    bytes: GB + 1,
    maxIdleMs: 24 * HOUR,
    maxBytes: GB,
  }).reason, 'transcript-size');
});

test('MRU exemption and kill switch preserve proactive resume', () => {
  for (const input of [
    { enabled: true, isMru: true },
    { enabled: false, isMru: false },
  ]) {
    assert.equal(resumeDrainDietDecision({
      ...input,
      idleMs: 72 * HOUR,
      bytes: 3 * GB,
      maxIdleMs: 24 * HOUR,
      maxBytes: GB,
    }).eligible, true);
  }
});

test('unknown activity or size fails open instead of parking on incomplete metadata', () => {
  assert.equal(resumeDrainDietDecision({
    enabled: true,
    idleKnown: false,
    idleMs: 72 * HOUR,
    bytesKnown: true,
    bytes: 10,
    maxIdleMs: 24 * HOUR,
    maxBytes: GB,
  }).eligible, true);
  assert.equal(resumeDrainDietDecision({
    enabled: true,
    idleKnown: true,
    idleMs: HOUR,
    bytesKnown: false,
    bytes: 3 * GB,
    maxIdleMs: 24 * HOUR,
    maxBytes: GB,
  }).eligible, true);
});
