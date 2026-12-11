'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { samplingFollowUpFor } = require('../runtime/agent-run-authority');
const { SamplingService } = require('../runtime/sampling-service');
const { createStepContext } = require('../runtime/step-context');

function stepContext() {
  return createStepContext({
    runId: 'run-1', turnId: 'turn-1', stepId: 'step-1', stepIndex: 0,
    objectiveContractHash: 'a'.repeat(64), agentRunContext: {}, promptEnvelope: {},
    promptManifestDigest: 'b'.repeat(64), conversationSnapshot: {}, inputQueueRevision: 0,
    workspaceRevision: {}, modelRoute: {}, toolDefinitionDigest: 'c'.repeat(64),
    permissionSnapshot: {}, budgetSnapshot: { revision: 1 }, evidenceSnapshot: {},
  });
}

test('SamplingResult remains authoritative if legacy turn.next mutates afterward', async () => {
  const legacy = { status: 'finished', next: 'stop', stopReason: 'end_turn', toolCalls: [], toolResults: [] };
  const service = new SamplingService({ sampler: async () => legacy });
  const sampled = await service.sample(stepContext());
  legacy.next = 'continue';
  assert.deepEqual(samplingFollowUpFor(sampled.legacyResult), {
    value: false,
    reason: 'terminal',
    budgetSnapshot: { revision: 1 },
  });
});

test('generic run-step continuation no longer reads mutable turn.next', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../coding/loop/run-step.js'), 'utf8');
  const executable = source.replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(executable, /\bturn\.next\b/);
  assert.match(source, /samplingFollowUpFor\(turn\)/);
});
