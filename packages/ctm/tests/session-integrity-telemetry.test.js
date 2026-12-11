'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('session integrity telemetry emits low-volume summary by default', () => {
  delete require.cache[require.resolve('../session-integrity.js')];
  const { reportToTelemetry } = require('../session-integrity.js');
  const events = [];
  const telemetry = { track: (event, meta) => events.push({ event, meta }) };
  const issue = {
    type: 'wrong_mapping',
    severity: 'error',
    sessionId: 'session-123456',
    details: { expected: 'a', actual: 'b' },
  };

  reportToTelemetry(telemetry, [issue], null);
  reportToTelemetry(telemetry, [issue], null);

  assert.equal(events.filter(e => e.event === 'session_integrity_check').length, 2);
  assert.equal(events.filter(e => e.event === 'session_integrity_issue_summary').length, 2);
  assert.equal(events.filter(e => e.event === 'session_integrity_issue').length, 0);
  const summary = events.find(e => e.event === 'session_integrity_issue_summary').meta;
  assert.equal(summary.issue_count, 1);
  assert.deepEqual(JSON.parse(summary.by_type), { wrong_mapping: 1 });
});

test('session integrity detail telemetry is opt-in and deduped', () => {
  const oldDetail = process.env.CTM_SESSION_INTEGRITY_DETAIL_TELEMETRY;
  process.env.CTM_SESSION_INTEGRITY_DETAIL_TELEMETRY = '1';
  delete require.cache[require.resolve('../session-integrity.js')];
  const { reportToTelemetry } = require('../session-integrity.js');
  const events = [];
  const telemetry = { track: (event, meta) => events.push({ event, meta }) };
  const issue = {
    type: 'wrong_mapping',
    severity: 'error',
    sessionId: 'session-123456',
    details: { expected: 'a', actual: 'b' },
  };

  try {
    reportToTelemetry(telemetry, [issue], null);
    reportToTelemetry(telemetry, [issue], null);

    assert.equal(events.filter(e => e.event === 'session_integrity_check').length, 2);
    assert.equal(events.filter(e => e.event === 'session_integrity_issue_summary').length, 2);
    assert.equal(events.filter(e => e.event === 'session_integrity_issue').length, 1);
  } finally {
    if (oldDetail === undefined) delete process.env.CTM_SESSION_INTEGRITY_DETAIL_TELEMETRY;
    else process.env.CTM_SESSION_INTEGRITY_DETAIL_TELEMETRY = oldDetail;
    delete require.cache[require.resolve('../session-integrity.js')];
  }
});
