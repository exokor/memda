'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createPtyControlHarness } = require('./helpers/pty-control-harness');

test('the fake Claude probe mode is forced through its SIGWINCH handler', async (t) => {
  const fixture = path.join(__dirname, 'fixtures', 'resume-agents', 'claude');
  const harness = createPtyControlHarness({
    command: process.execPath,
    args: [fixture, '--resume', 'fixture-session'],
    envOverrides: { CTM_FAKE_RESUME_MODE: 'probe' },
    silenceMs: 40,
    timeoutMs: 2_000,
  });
  t.after(() => harness.close());

  await harness.waitForSettle();
  const result = await harness.nudge({ responseWindowMs: 300 });
  assert.ok(result.bytes > 0, 'fixture probe mode must repaint only after SIGWINCH');
  assert.ok(result.firstResponseMs >= 0);
});
