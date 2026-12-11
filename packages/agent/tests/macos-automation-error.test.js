'use strict';
// A macOS "Automation" (AppleEvents) denial makes osascript fail with a
// stderr like `execution error: Not authorized to send Apple events to Messages. (-1743)`.
// lib/macos-automation-error.js is a PURE classifier (privacy: osascript stderr
// echoes the script fragment, so only the numeric code is ever extracted). This file holds
// only the pure classifier table; the calendar/reminder tool behaviour lives in
// tests-integration/macos-automation-tools.test.js, which needs the child_process patch.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { classifyAutomationError, AUTOMATION_CODES } = require('../lib/macos-automation-error');

describe('classifyAutomationError — the named-code table', () => {
  const err = (stderr) => Object.assign(new Error('Command failed'), { code: 1, stderr });

  it('maps -1743 to automation_denied', () => {
    const out = classifyAutomationError(err('execution error: Not authorized to send Apple events to Messages. (-1743)'));
    assert.deepEqual(out, { code: 'automation_denied', aeCode: -1743 });
  });

  it('maps -1744 to automation_consent_needed', () => {
    const out = classifyAutomationError(err('execution error: A privilege violation occurred. (-1744)'));
    assert.deepEqual(out, { code: 'automation_consent_needed', aeCode: -1744 });
  });

  it('maps -600 to app_not_running', () => {
    const out = classifyAutomationError(err('execution error: Application isn’t running. (-600)'));
    assert.deepEqual(out, { code: 'app_not_running', aeCode: -600 });
  });

  it('returns null for an unrelated osascript failure', () => {
    assert.equal(classifyAutomationError(err('execution error: something else went wrong (-10000)')), null);
  });

  it('matches the parenthesised code osascript emits, in stderr', () => {
    assert.equal(classifyAutomationError(err('(-1743)')).code, 'automation_denied');
  });

  it('does not match a bare -1743 with no parentheses', () => {
    assert.equal(classifyAutomationError(err('osascript exited with -1743')), null);
  });

  it('returns null for null/undefined input', () => {
    assert.equal(classifyAutomationError(null), null);
    assert.equal(classifyAutomationError(undefined), null);
  });

  // Unlisted shapes (beyond the table above):
  it('finds the code in a Buffer stderr', () => {
    const out = classifyAutomationError({ code: 1, stderr: Buffer.from('... (-1743)') });
    assert.equal(out?.code, 'automation_denied');
  });

  it('finds the code through String(err) when only the message carries it', () => {
    assert.equal(classifyAutomationError({ message: 'boom (-1744)' }).code, 'automation_consent_needed');
    assert.equal(classifyAutomationError('(-600)').code, 'app_not_running');
  });

  it('does not match a code inside a longer number', () => {
    assert.equal(classifyAutomationError(err('error (-17430) here')), null);
    assert.equal(classifyAutomationError(err('error (-6001) here')), null);
    assert.equal(classifyAutomationError(err('echoed text says -1743 but no parens')), null);
  });

  it('never returns any other part of the message', () => {
    const sentinel = 'SECRET-BODY buddy+15551234567';
    const out = classifyAutomationError(err(`execution error: ${sentinel} (-1743)`));
    assert.deepEqual(Object.keys(out).sort(), ['aeCode', 'code']);
    assert.equal(JSON.stringify(out).includes('SECRET-BODY'), false);
  });

  it('exposes the frozen code table', () => {
    assert.equal(AUTOMATION_CODES.length, 3);
    assert.ok(Object.isFrozen(AUTOMATION_CODES));
  });
});
