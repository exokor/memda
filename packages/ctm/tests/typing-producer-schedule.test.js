'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const helperPath = path.join(
  __dirname,
  'rendering',
  'helpers',
  'compact-burst-producers.js',
);

test('predictive echo observes but cannot start or release independent producers', () => {
  assert.ok(fs.existsSync(helperPath), 'independent producer helper must exist');
  const { createIndependentProducerPump } = require(helperPath);
  const scheduled = [];
  const writes = [];
  const pump = createIndependentProducerPump({
    frameTotal: 30,
    rolloutTotal: 30,
    frameChunkBytes: 10,
    rolloutChunkBytes: 10,
    frameFirstGapMs: 17,
    rolloutFirstGapMs: 19,
    schedule(fn, delayMs) {
      scheduled.push({ fn, delayMs });
    },
    writeFrame(start, end, done) {
      writes.push(['frame', start, end]);
      done();
    },
    writeRollout(start, end, done) {
      writes.push(['rollout', start, end]);
      done();
    },
  });

  const beforeStart = pump.observeInput('predictive-echo');
  assert.equal(beforeStart.started, false);
  assert.equal(scheduled.length, 0);

  pump.start();
  assert.equal(scheduled.length, 2);
  const beforeEcho = pump.snapshot();
  const observed = pump.observeInput('predictive-echo');
  assert.deepEqual(observed, beforeEcho);
  assert.equal(scheduled.length, 2);

  scheduled.shift().fn();
  scheduled.shift().fn();
  assert.deepEqual(writes, [
    ['frame', 0, 10],
    ['rollout', 0, 10],
  ]);
  assert.equal(pump.snapshot().frameScheduled, true);
  assert.equal(pump.snapshot().rolloutScheduled, true);
  assert.deepEqual(scheduled.map((item) => item.delayMs), [17, 19]);
});
