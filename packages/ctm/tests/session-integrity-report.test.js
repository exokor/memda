'use strict';
// printReport must show EVERY `[MANUAL]` recovery action.
//
// The report used `recovery.actions.slice(0, 5)`, so only the first 5 of many manual
// items were printed — the hidden ones need a human and were silently dropped. Issue
// lines keep their own `slice(0, 5)` + "… and N more"; only the recovery section changed.

const test = require('node:test');
const assert = require('node:assert/strict');
const { printReport } = require('../lib/session-integrity-report');

function captureLog(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    fn();
  } finally {
    console.log = original;
  }
  return lines;
}

test('printReport prints all 7 [MANUAL] actions plus at most 5 others', () => {
  const issues = [{
    type: 'missing_file',
    severity: 'warning',
    sessionId: 'abcdef0123456789',
    suggestion: 'file missing',
  }];
  const actions = [
    ...Array.from({ length: 7 }, (_, i) => `[MANUAL] fix item ${i + 1}`),
    'auto action 1',
    'auto action 2',
    'auto action 3',
    'auto action 4',
    'auto action 5',
    'auto action 6',
    'auto action 7',
  ];
  const recovery = { fixed: 0, skipped: 7, actions };

  const lines = captureLog(() => printReport(issues, recovery));

  const manualLines = lines.filter(l => l.trim().startsWith('[MANUAL]'));
  assert.equal(manualLines.length, 7, `all 7 MANUAL lines must print, got ${JSON.stringify(manualLines)}`);
  for (let i = 1; i <= 7; i++) {
    assert.ok(manualLines.some(l => l.includes(`[MANUAL] fix item ${i}`)), `missing [MANUAL] fix item ${i}`);
  }

  const otherLines = lines.filter(l => /^\s+auto action \d+$/.test(l));
  assert.equal(otherLines.length, 5, `only the first 5 non-MANUAL actions print, got ${JSON.stringify(otherLines)}`);
});

test('printReport with no recovery still prints the issue summary', () => {
  const lines = captureLog(() => printReport([], null));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes('All clear'));
});
