'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const observer = require('../lib/remote-submission-observer');
const contract = require('../lib/prompt-submission-contract');

class HostileTui {
  constructor(minEnterDelay = 150) { this.closedAt = 0; this.submitted = false; this.minEnterDelay = minEnterDelay; }
  write(data, now) {
    if (data.includes('\x1b[201~')) this.closedAt = now;
    if (data === '\r' && now - this.closedAt >= this.minEnterDelay) this.submitted = true;
  }
}

test('legacy 100ms Enter loses while settled contract succeeds', async () => {
  const legacy = new HostileTui();
  legacy.write(observer.bracketedPastePayload('race'), 0);
  legacy.write('\r', 100);
  assert.equal(legacy.submitted, false);

  const fixed = new HostileTui();
  let now = 0;
  await contract.executeTerminalWriteSequence({
    payload: observer.bracketedPastePayload('race'),
    write: data => fixed.write(data, now),
    settle: async () => { now = 180; },
    isLive: () => true,
  });
  assert.equal(fixed.submitted, true);
});

test('the observer may retry Enter once without replaying prompt text', async () => {
  const tui = new HostileTui(220);
  const writes = [];
  let now = 0;
  await contract.executeTerminalWriteSequence({
    payload: observer.bracketedPastePayload('one prompt'),
    write: data => { writes.push(data); tui.write(data, now); },
    settle: async () => { now = 180; },
    isLive: () => true,
  });
  assert.equal(tui.submitted, false);

  now = 260;
  writes.push('\r');
  tui.write('\r', now);
  assert.equal(tui.submitted, true);
  assert.equal(writes.filter(data => data.includes('one prompt')).length, 1);
  assert.equal(writes.filter(data => data === '\r').length, 2);
});
