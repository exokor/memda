'use strict';

// Claude adapter over the Claude Agent SDK. Every test but one drives the adapter through
// the `sdk` DI seam; the remaining test omits `sdk` and injects a failing importer through
// _resetSdkCacheForTests so the sdk_absent outcome is proven whether or not the SDK package
// is installed in the running tree. The sdk_absent case proves the lazy import never runs at require time.
//
// The inbound half (readClaudeSessionTitle) is deleted and with it its
// cases — the agent's own name now arrives with the transcript ingest, covered by
// tests-integration/agent-title-ingest.test.js.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  setClaudeSessionTitle,
  _resetSdkCacheForTests,
} = require('../lib/claude-session-title');

describe('setClaudeSessionTitle', () => {
  beforeEach(() => _resetSdkCacheForTests());

  test('calls sdk.renameSession with (id, normalizedTitle, {dir}) and returns mirrored', async () => {
    const calls = [];
    const sdk = {
      renameSession: async (...args) => { calls.push(args); },
    };
    const result = await setClaudeSessionTitle({
      sessionId: 'abc-123',
      title: '  My   Session  ',
      dir: '/tmp/proj',
      sdk,
    });
    assert.deepEqual(calls, [['abc-123', 'My Session', { dir: '/tmp/proj' }]]);
    assert.deepEqual(result, { state: 'mirrored', reason: '', error: '' });
  });

  test('calls sdk.renameSession with undefined options when dir is omitted', async () => {
    const calls = [];
    const sdk = { renameSession: async (...args) => { calls.push(args); } };
    await setClaudeSessionTitle({ sessionId: 'abc-123', title: 'x', sdk });
    assert.deepEqual(calls, [['abc-123', 'x', undefined]]);
  });

  test('rejection "invalid sessionId (must be a UUID)" maps to unsupported/invalid_id', async () => {
    const sdk = {
      renameSession: async () => { throw new Error('invalid sessionId (must be a UUID)'); },
    };
    const result = await setClaudeSessionTitle({ sessionId: 'not-a-uuid', title: 'x', sdk });
    assert.equal(result.state, 'unsupported');
    assert.equal(result.reason, 'invalid_id');
    assert.match(result.error, /invalid sessionId/i);
  });

  test('rejection "session file not found" maps to unsupported/session_not_found', async () => {
    const sdk = {
      renameSession: async () => { throw new Error('session file not found'); },
    };
    const result = await setClaudeSessionTitle({ sessionId: 'abc', title: 'x', sdk });
    assert.equal(result.state, 'unsupported');
    assert.equal(result.reason, 'session_not_found');
  });

  test('a generic throw maps to failed', async () => {
    const sdk = {
      renameSession: async () => { throw new Error('boom, disk on fire'); },
    };
    const result = await setClaudeSessionTitle({ sessionId: 'abc', title: 'x', sdk });
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, '');
    assert.match(result.error, /boom/);
  });

  test('omitted sdk with the SDK package absent resolves to unsupported/sdk_absent, never throws', async () => {
    _resetSdkCacheForTests({
      importer: async () => {
        const error = new Error("Cannot find package '@anthropic-ai/claude-agent-sdk'");
        error.code = 'ERR_MODULE_NOT_FOUND';
        throw error;
      },
    });
    const result = await setClaudeSessionTitle({ sessionId: 'abc', title: 'x' });
    assert.equal(result.state, 'unsupported');
    assert.equal(result.reason, 'sdk_absent');
    assert.ok(result.error);
  });
});

describe('require does not load the SDK', () => {
  test('require(lib/claude-session-title.js) adds no claude-agent-sdk path to require.cache', () => {
    const before = Object.keys(require.cache).filter((p) => p.includes('claude-agent-sdk'));
    assert.deepEqual(before, []);
    delete require.cache[require.resolve('../lib/claude-session-title')];
    require('../lib/claude-session-title');
    const after = Object.keys(require.cache).filter((p) => p.includes('claude-agent-sdk'));
    assert.deepEqual(after, []);
  });

  test('a call through the DI sdk seam still adds no claude-agent-sdk path to require.cache', async () => {
    _resetSdkCacheForTests();
    const sdk = { renameSession: async () => {} };
    await setClaudeSessionTitle({ sessionId: 'abc', title: 'x', sdk });
    const after = Object.keys(require.cache).filter((p) => p.includes('claude-agent-sdk'));
    assert.deepEqual(after, []);
  });
});
