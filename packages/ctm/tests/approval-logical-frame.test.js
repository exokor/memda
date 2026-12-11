'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/headless');

const {
  assembleApprovalLogicalFrame,
  validateApprovalLogicalFrame,
} = require('../lib/approval-logical-frame');

async function feed(term, data) {
  await new Promise(resolve => term.write(data, resolve));
}

test('wrapped physical rows collapse into one logical option row', async () => {
  const term = new Terminal({ cols: 20, rows: 20, scrollback: 100, allowProposedApi: true });
  await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
  await feed(term, 'Would you like to run this command?\r\n');
  await feed(term, '\x1b[36m> 1. Yes, proceed (y)\x1b[0m\r\n');
  await feed(term, `  2. Yes, and don't ask again for ${'long-command '.repeat(12)}\r\n`);
  await feed(term, '  3. No (esc)\r\n');
  await feed(term, 'Press enter to confirm or esc to cancel');

  const frame = assembleApprovalLogicalFrame(term, { frameGeneration: 9 });
  assert.equal(frame.frameGeneration, 9);
  assert.equal(frame.bufferKind, 'alternate');
  assert.ok(frame.logicalRows.some(row => row.physicalEnd > row.physicalStart));
  const option = frame.logicalRows.find(row => /2\. Yes/.test(row.text));
  assert.ok(option);
  assert.match(option.text, /long-command long-command/);
  const result = validateApprovalLogicalFrame(frame);
  assert.equal(result.valid, true, result.reason);
});

test('current-frame assembly excludes stale approval rows in scrollback', async () => {
  const term = new Terminal({ cols: 60, rows: 5, scrollback: 100, allowProposedApi: true });
  await feed(term, '\x1b[32m❯ 1. Yes\x1b[0m\r\nEsc to cancel\r\n');
  for (let i = 0; i < 12; i++) await feed(term, `ordinary output ${i}\r\n`);
  const frame = assembleApprovalLogicalFrame(term, { frameGeneration: 10 });
  assert.equal(frame.logicalRows.some(row => /1\. Yes/.test(row.text)), false);
  assert.deepEqual(validateApprovalLogicalFrame(frame), {
    valid: false,
    reason: 'footer-not-current',
    frameGeneration: 10,
  });
});

test('selection, options, and footer must belong to the same current frame', async () => {
  const term = new Terminal({ cols: 80, rows: 12, scrollback: 100, allowProposedApi: true });
  await feed(term, '\x1b[?1049h\x1b[2J\x1b[H');
  await feed(term, '\x1b[36m❯ 1. Yes\x1b[0m\r\n');
  for (let i = 0; i < 11; i++) await feed(term, `replacement output ${i}\r\n`);
  await feed(term, 'Press enter to confirm or esc to cancel');
  const frame = assembleApprovalLogicalFrame(term, { frameGeneration: 11 });
  const result = validateApprovalLogicalFrame(frame);
  assert.equal(result.valid, false);
  assert.equal(result.reason, 'yes-not-current');
});
