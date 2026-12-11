'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { AUTHORITY_NAMES, agentRunMode, authorityMode } = require('../runtime/agent-run-authority');

const read = (relative) => fs.readFileSync(path.resolve(__dirname, '..', relative), 'utf8');

test('all AgentRun authorities are typed and the runtime mode is typed-only', () => {
  assert.deepEqual(AUTHORITY_NAMES.map(authorityMode), [
    'typed-authoritative', 'typed-authoritative', 'typed-authoritative', 'typed-authoritative',
  ]);
  assert.equal(agentRunMode(), 'typed-only');
});

test('shadow comparison execution and perimeter tool synthesis are deleted', () => {
  const observer = read('runtime/agent-run-observer.js');
  const recorder = read('coding/turn-ledger/recorder.js');
  assert.doesNotMatch(observer, /appendAgentRunShadowObservation|legacyDigest|candidateDigest|legacyVerdict/);
  assert.doesNotMatch(recorder, /const failed = \['error', 'failed', 'blocked', 'denied'\]/);
  assert.match(recorder, /TURN_TOOL_LIFECYCLE_MISSING/);
});
