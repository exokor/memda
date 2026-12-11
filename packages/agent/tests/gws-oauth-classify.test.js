'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyOAuthError } = require('../skills/_bundled/gws-workspace/setup');

test('classifies Workspace policy failures with helper-or-BYO recovery', () => {
  for (const value of ['admin_policy_enforced', 'org_internal']) {
    const result = classifyOAuthError(value, 'Application blocked by administrator');
    assert.equal(result.code, 'org_policy_blocked');
    assert.equal(result.recovery, 'suggest_helper_or_byo');
  }
});

test('policy text takes precedence over generic access_denied', () => {
  const result = classifyOAuthError('access_denied', 'Access blocked by organization policy');
  assert.equal(result.code, 'org_policy_blocked');
});

test('classifies denial and blocked embedded browser separately', () => {
  assert.deepEqual(
    classifyOAuthError('access_denied', ''),
    {
      code: 'user_denied',
      userMessage: 'Google sign-in was cancelled or access was denied. Retry and approve the requested access for the intended account.',
      recovery: 'retry_with_hint',
    },
  );
  const browser = classifyOAuthError('disallowed_useragent', 'Embedded user agents are blocked');
  assert.equal(browser.code, 'browser_blocked');
  assert.equal(browser.recovery, 'open_system_browser');
  assert.equal(classifyOAuthError('access_denied', 'disallowed_useragent').code, 'browser_blocked');
});

test('unknown failures preserve raw text and remain recoverable', () => {
  const result = classifyOAuthError('vendor_error', 'specific detail');
  assert.equal(result.code, 'unknown');
  assert.equal(result.recovery, 'show_byo_and_helper_options');
  assert.match(result.userMessage, /vendor_error: specific detail/);
});
