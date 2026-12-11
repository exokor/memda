'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyAuthInteractiveError } = require('../coding/auth-error-classifier');

// Positive signatures (every one of these must classify as auth-interactive).
const POSITIVE_CASES = [
  ['HTTP status 401 (numeric field)', { status: 401, message: 'unauthorized' }],
  ['HTTP status 401 (statusCode field)', { statusCode: 401, message: 'unauthorized' }],
  ['HTTP status 401 (response.status field)', { response: { status: 401 }, message: 'nope' }],
  ['403 with WWW-Authenticate-shaped body', { status: 403, message: 'WWW-Authenticate: Bearer realm="mcp"' }],
  ['403 with oauth+authorize body', { status: 403, message: 'oauth: please authorize this app' }],
  ['text: www-authenticate', { message: 'server said WWW-Authenticate required' }],
  ['text: oauth + consent', { message: 'redirect to oauth consent screen required' }],
  ['text: oauth + login', { message: 'complete oauth login in your browser' }],
  ['text: login required', { message: 'Login Required to continue' }],
  ['text: authorization pending', { message: 'authorization_pending: waiting for device code' }],
  ['text: invalid grant', { message: 'invalid_grant: refresh token expired' }],
  ['text: needs authorization', { message: 'This integration needs authorization' }],
  ['text: needs browser authorization', { message: 'This integration needs browser authorization' }],
  ['text: authentication required', { message: 'Authentication required before continuing' }],
  ['explicit code 401', { code: 401, message: 'blocked' }],
  ['explicit authRequired flag', { authRequired: true, message: 'blocked' }],
  ['plain string matching a signature', 'Authentication required for this action'],
];

// Negative signatures (must NEVER classify as auth-interactive).
const NEGATIVE_CASES = [
  ['plain 403 JSON body', { status: 403, message: '{"error":"forbidden"}' }],
  ['ENOTFOUND', { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND example.com' }],
  ['500 internal error', { status: 500, message: 'internal server error' }],
  ['empty error', {}],
  ['null error', null],
  ['random unrelated string', 'disk is full, cannot write file'],
  ['oauth mention with no action verb', { message: 'this tool uses oauth internally for token refresh' }],
];

test('classifyAuthInteractiveError: positive signatures', () => {
  for (const [label, error] of POSITIVE_CASES) {
    const result = classifyAuthInteractiveError('some_tool', error);
    assert.equal(result.isAuthInteractive, true, `expected auth-interactive for: ${label}`);
    assert.match(result.instructiveMessage, /some_tool/, `message should name the tool for: ${label}`);
    assert.match(result.instructiveMessage, /interactive authentication/, `message shape for: ${label}`);
  }
});

test('classifyAuthInteractiveError: negative signatures', () => {
  for (const [label, error] of NEGATIVE_CASES) {
    const result = classifyAuthInteractiveError('some_tool', error);
    assert.equal(result.isAuthInteractive, false, `expected NOT auth-interactive for: ${label}`);
    assert.equal(result.server, null);
    assert.equal(result.instructiveMessage, '');
  }
});

test('classifyAuthInteractiveError: derives server from a bridged mcp__<server>__<tool> name', () => {
  const result = classifyAuthInteractiveError('mcp__atlassian__search', { status: 401, message: 'unauthorized' });
  assert.equal(result.isAuthInteractive, true);
  assert.equal(result.server, 'atlassian');
  assert.match(result.instructiveMessage, /mcp__atlassian__search/);
  assert.match(result.instructiveMessage, /server 'atlassian'/);
});

test('classifyAuthInteractiveError: derives server from error.serverName when not bridged', () => {
  const result = classifyAuthInteractiveError('slack_search', { status: 401, message: 'unauthorized', serverName: 'slack' });
  assert.equal(result.isAuthInteractive, true);
  assert.equal(result.server, 'slack');
  assert.match(result.instructiveMessage, /server 'slack'/);
});

test('classifyAuthInteractiveError: no server info => null server and no "(server ...)" suffix', () => {
  const result = classifyAuthInteractiveError('open_url', { status: 401, message: 'unauthorized' });
  assert.equal(result.isAuthInteractive, true);
  assert.equal(result.server, null);
  assert.doesNotMatch(result.instructiveMessage, /\(server/);
});

test('classifyAuthInteractiveError: never throws on malformed input', () => {
  const weird = {};
  Object.defineProperty(weird, 'message', { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => classifyAuthInteractiveError('tool', weird));
  const result = classifyAuthInteractiveError('tool', weird);
  assert.equal(result.isAuthInteractive, false);
});
