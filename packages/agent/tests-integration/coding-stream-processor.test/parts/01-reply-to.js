'use strict';
const S = require('../state');
const crypto = require('node:crypto');



function replyToPending(service, pending, reply = 'allow_once') {
  return service.reply({
    requestId: pending.id,
    schemaVersion: 2,
    resolutionId: `res_${crypto.randomUUID()}`,
    expected: pending.intent,
    reply,
    decision: reply === 'deny' ? 'deny' : 'allow',
    mode: 'once',
  });
}

// FAKE: drive a turn whose provider pace lives on the mocked setTimeout clock. Each
// step lets the processor arm its next timer (microtasks and real I/O callbacks run, setImmediate
// is not faked) and then advances the fake clock by exactly one provider pace, so no real time is
// spent and no timer is outrun.
async function advanceFakeClock(t, stepMs, steps) {
  for (let i = 0; i < steps; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(stepMs);
  }
}
exports.replyToPending = replyToPending;
exports.advanceFakeClock = advanceFakeClock;
