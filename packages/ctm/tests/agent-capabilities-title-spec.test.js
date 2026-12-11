'use strict';

// titleSpec is a data-declared per-provider capability: every record in
// AGENT_CAPABILITIES must carry the key explicitly (an object or null), and
// getTitleSpec(agentType) is the one lookup surface for it.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { AGENT_CAPABILITIES, getTitleSpec } = require('../lib/agent-capabilities');

describe('titleSpec', () => {
  test('every provider record in the live capability map has an explicit titleSpec key', () => {
    for (const [agentType, caps] of Object.entries(AGENT_CAPABILITIES)) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(caps, 'titleSpec'),
        `${agentType} is missing titleSpec`
      );
    }
  });

  test('claude titleSpec is agentSdk, reads both user and AI names, and has launchArgs', () => {
    const spec = AGENT_CAPABILITIES.claude.titleSpec;
    assert.equal(spec.kind, 'agentSdk');
    assert.equal(spec.readsUserName, true);
    assert.equal(spec.readsAiTitle, true);
    assert.deepEqual(spec.launchArgs('my session'), ['-n', 'my session']);
  });

  test('codex titleSpec is appServerJsonRpc, reads user name only, no launchArgs', () => {
    const spec = AGENT_CAPABILITIES.codex.titleSpec;
    assert.equal(spec.kind, 'appServerJsonRpc');
    assert.equal(spec.readsUserName, true);
    assert.equal(spec.readsAiTitle, false);
    assert.equal(spec.launchArgs, undefined);
  });

  test('every other provider record has titleSpec: null', () => {
    for (const [agentType, caps] of Object.entries(AGENT_CAPABILITIES)) {
      if (agentType === 'claude' || agentType === 'codex') continue;
      assert.equal(caps.titleSpec, null, `${agentType} titleSpec should be null`);
    }
  });

  test('getTitleSpec returns the record titleSpec for claude and codex', () => {
    assert.equal(getTitleSpec('claude').kind, 'agentSdk');
    assert.equal(getTitleSpec('codex').kind, 'appServerJsonRpc');
  });

  test('getTitleSpec returns null for providers with titleSpec: null', () => {
    assert.equal(getTitleSpec('memda'), null);
    assert.equal(getTitleSpec('shell'), null);
    assert.equal(getTitleSpec('gemini'), null);
    assert.equal(getTitleSpec('opencode'), null);
    assert.equal(getTitleSpec('cursor'), null);
  });

  test('getTitleSpec returns null for an unknown agentType', () => {
    assert.equal(getTitleSpec('totally-unknown-agent'), null);
    assert.equal(getTitleSpec(undefined), null);
  });
});
