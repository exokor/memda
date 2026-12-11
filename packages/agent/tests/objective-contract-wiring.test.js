'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { CodingRunController } = require('../coding/coding-run-controller');

test('ordinary coding turns carry one ObjectiveContract into the loop and turn ledger', async () => {
  const ledgerEvents = [];
  let loopOptions = null;
  const controller = new CodingRunController({
    durableGoalsEnabled: false,
    brainOwnerClient: {
      appendTurnLedgerEvent: async (event) => {
        ledgerEvents.push(event);
        return { event: { ...event, eventId: `event-${ledgerEvents.length}`, seq: ledgerEvents.length }, snapshot: { lastSeq: ledgerEvents.length } };
      },
      markTurnLedgerOutboxDelivered: async () => true,
      recordTurnLedgerOutboxFailure: async () => true,
      brainCall: async () => ({ result: { inserted: true } }),
    },
    runAgentLoop: async (_prompt, options) => {
      loopOptions = options;
      return {
        success: true,
        output: 'Inspection complete.',
        changedFiles: [],
        log: [],
        usage: {},
        provider: 'fake',
        model: 'fake-1',
        outcome: 'read_only_answer',
        finalAnswerAuthor: 'model',
        finalAnswerDelivered: true,
      };
    },
  });

  await controller.runTurn({
    codingRunId: 'objective-run',
    chatSessionId: 'objective-session',
    currentMessageId: 'objective-turn',
    message: 'Inspect the implementation and report findings.',
    mode: 'review',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  });

  assert.equal(loopOptions.objectiveContract.mode, 'read_only');
  assert.equal(loopOptions.objectiveContract.createdFrom.runtimeTurnId, 'objective-run');
  assert.equal(
    ledgerEvents[0].payload.objectiveHash,
    loopOptions.objectiveContract.objectiveHash,
  );
  assert.equal(ledgerEvents[0].payload.objectiveContractVersion, 1);
  assert.equal(ledgerEvents[0].payload.objectiveMode, 'read_only');
  assert.deepEqual(ledgerEvents[0].payload.objectiveRequirements, [{
    requirementId: loopOptions.objectiveContract.requirements[0].requirementId,
    kind: 'behavior',
    proofPolicy: 'read_evidence',
    status: 'current',
  }]);
});
