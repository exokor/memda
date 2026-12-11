'use strict';

// Follow-through gate — the orchestrator's three-state run outcome must
// survive the trip out of runTurn and across the HTTP boundary to CTM.
//
// Why this file exists: the three-state outcome shipped "implemented" while the string reached only
// the orchestrator's own return value. `normalizeTurnTerminalData` whitelisted
// the field and every unit test passed, but no caller ever supplied it, so a
// `delivered_unverified` run stayed byte-identical to an audited pass in the
// durable transcript. A whitelist with no producer is not a wiring. These tests
// assert the producer end (this file) and the consumer end (the source-shape
// assertion at the bottom, which is the only cheap way to pin a call site
// buried in server.js's 50k-line request handler).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { CodingRunController } = require('../coding/coding-run-controller');

function controllerReturning(loopResult) {
  return new CodingRunController({
    runAgentLoop: async () => ({
      success: true,
      exitCode: 0,
      output: 'Done.',
      changedFiles: [],
      log: [],
      usage: { input: 1, output: 1 },
      provider: 'fake',
      model: 'fake-1',
      ...loopResult,
    }),
  });
}

const COMMON = {
  cwd: process.cwd(),
  model: 'fake-1',
  providerFactory: () => ({ type: 'fake' }),
  headless: true,
};

for (const runOutcome of ['verified', 'delivered_unverified', 'incomplete']) {
  test(`runTurn carries the orchestrator outcome '${runOutcome}' out as response.runOutcome`, async () => {
    const controller = controllerReturning({ outcome: runOutcome });
    const response = await controller.runTurn({
      ...COMMON,
      codingRunId: `outcome-${runOutcome}`,
      message: 'do the thing',
    });
    assert.equal(response.runOutcome, runOutcome);
  });
}

test('runOutcome does not collide with the load-bearing `outcome` object', async () => {
  // CTM reads `result.completion || result.outcome` to derive the completion
  // status bucket. If the three-state string had been assigned to `outcome`,
  // that lookup would silently start reading a string's `.status` (undefined)
  // and every coding turn would classify as 'completed'.
  const controller = controllerReturning({ outcome: 'delivered_unverified' });
  const response = await controller.runTurn({
    ...COMMON,
    codingRunId: 'outcome-no-collision',
    message: 'do the thing',
  });
  assert.equal(typeof response.outcome, 'object');
  assert.ok(response.outcome !== null);
  assert.equal(typeof response.outcome.status, 'string');
  assert.equal(response.completion, response.outcome);
  assert.equal(typeof response.runOutcome, 'string');
});

test('a loop result predating the outcome field yields an empty string, never undefined', async () => {
  // normalizeTurnTerminalData drops falsy `outcome`, so '' is the correct
  // "unknown" value — but only if this end never emits `undefined`, which
  // JSON.stringify would strip from the SSE frame entirely.
  const controller = controllerReturning({});
  const response = await controller.runTurn({
    ...COMMON,
    codingRunId: 'outcome-absent',
    message: 'do the thing',
  });
  assert.equal(response.runOutcome, '');
  assert.ok('runOutcome' in response);
  assert.ok(JSON.stringify(response).includes('"runOutcome":""'));
});

test('coding_outcome compatibility event carries answer provenance and run outcome', async () => {
  const controller = controllerReturning({
    outcome: 'delivered_unverified',
    finalAnswerAuthor: 'model',
    finalAnswerDelivered: true,
  });
  const events = [];
  const response = await controller.runTurn({
    ...COMMON,
    codingRunId: 'outcome-answer-provenance',
    message: 'do the thing',
  }, { onEvent: (event) => events.push(event) });

  const outcomeEvent = events.find((event) => event.type === 'coding_outcome');
  assert.ok(outcomeEvent, 'expected a coding_outcome event');
  assert.equal(outcomeEvent.hasAnswer, true);
  assert.equal(outcomeEvent.finalAnswerAuthor, 'model');
  assert.equal(outcomeEvent.runOutcome, 'delivered_unverified');
  assert.equal(response.finalAnswerAuthor, 'model');
});

test('runTurn writes one canonical agentic ledger from prompt through terminal', async () => {
  const ledgerEvents = [];
  const controller = new CodingRunController({
    brainOwnerClient: {
      appendTurnLedgerEvent: async (event) => {
        ledgerEvents.push(event);
        return { event, snapshot: { lastSeq: ledgerEvents.length } };
      },
    },
    runAgentLoop: async () => ({
      success: true,
      exitCode: 0,
      output: 'Done and verified.',
      changedFiles: ['site/index.html'],
      log: [],
      usage: { input: 1, output: 1 },
      provider: 'fake',
      model: 'fake-1',
      outcome: 'verified',
      finalAnswerAuthor: 'model',
      finalAnswerDelivered: true,
    }),
  });

  await controller.runTurn({
    ...COMMON,
    codingRunId: 'ledger-run',
    chatSessionId: 'ctm-session-1',
    currentMessageId: 'user-message-1',
    message: 'do the thing',
  });

  assert.deepEqual(ledgerEvents.map((event) => event.type), [
    'turn.accepted',
    'message.user.created',
    'verification.recorded',
    'artifact.recorded',
    'message.assistant.completed',
    'turn.completed',
  ]);
  assert.ok(ledgerEvents.every((event) => event.sessionId === 'ctm-session-1'));
  assert.ok(ledgerEvents.every((event) => event.turnId === 'user-message-1'));
  assert.equal(ledgerEvents.at(-1).payload.answerMessageId, 'answer-user-message-1');
});

test('runTurn ledger records failed terminal when the model delivered no answer', async () => {
  const ledgerEvents = [];
  const controller = new CodingRunController({
    brainOwnerClient: {
      appendTurnLedgerEvent: async (event) => {
        ledgerEvents.push(event);
        return { event, snapshot: { lastSeq: ledgerEvents.length } };
      },
    },
    runAgentLoop: async () => ({
      success: false,
      exitCode: 2,
      output: 'Memda summary: no final answer.',
      changedFiles: [],
      log: [],
      usage: { input: 1, output: 0 },
      provider: 'fake',
      model: 'fake-1',
      failureKind: 'agent_finished_without_answer',
      finalAnswerAuthor: 'harness',
      finalAnswerDelivered: false,
    }),
  });

  await controller.runTurn({
    ...COMMON,
    codingRunId: 'ledger-no-answer',
    chatSessionId: 'ctm-session-1',
    currentMessageId: 'user-message-2',
    message: 'do the thing',
  });

  assert.deepEqual(ledgerEvents.slice(-2).map((event) => event.type), ['system.notice', 'turn.failed']);
  assert.equal(ledgerEvents.some((event) => event.type === 'turn.completed'), false);
});

test('canonical turn events are published only after owner persistence and outbox delivery is acknowledged', async () => {
  const operations = [];
  let seq = 0;
  const controller = new CodingRunController({
    brainOwnerClient: {
      appendTurnLedgerEvent: async (input) => {
        operations.push(`persist:${input.type}`);
        seq += 1;
        return {
          event: { ...input, eventId: `persisted-${seq}`, seq },
          snapshot: { lastSeq: seq },
        };
      },
      markTurnLedgerOutboxDelivered: async (eventId, destination) => {
        operations.push(`ack:${eventId}:${destination}`);
        return true;
      },
      recordTurnLedgerOutboxFailure: async () => assert.fail('delivery should not fail'),
    },
    runAgentLoop: async () => ({
      success: true, exitCode: 0, output: 'Done.', changedFiles: [], log: [],
      usage: { input: 1, output: 1 }, provider: 'fake', model: 'fake-1',
      outcome: 'delivered_unverified', finalAnswerAuthor: 'model', finalAnswerDelivered: true,
    }),
  });
  const events = [];

  await controller.runTurn({
    ...COMMON,
    codingRunId: 'ledger-publish-order',
    chatSessionId: 'session-publish',
    currentMessageId: 'turn-publish',
    message: 'do it',
  }, {
    onEvent(event) {
      if (event.type === 'turn_event') {
        operations.push(`publish:${event.event.type}`);
        events.push(event.event);
      }
    },
  });

  assert.ok(events.length >= 5);
  for (const event of events) {
    const persist = operations.indexOf(`persist:${event.type}`);
    const publish = operations.indexOf(`publish:${event.type}`, persist + 1);
    const ack = operations.indexOf(`ack:${event.eventId}:transport`, publish + 1);
    assert.ok(persist >= 0 && publish > persist && ack > publish, `wrong order for ${event.type}: ${operations}`);
  }
});

for (const scenario of [
  { name: 'runtime failure', error: Object.assign(new Error('provider down'), { code: 'PROVIDER_NETWORK' }), terminal: 'turn.failed' },
  { name: 'user interruption', error: Object.assign(new Error('Cancelled'), { code: 'MEMDA_CANCELLED', name: 'AbortError' }), terminal: 'turn.canceled' },
]) {
  test(`runTurn canonical ledger terminalizes ${scenario.name}`, async () => {
    const ledgerEvents = [];
    const controller = new CodingRunController({
      brainOwnerClient: {
        appendTurnLedgerEvent: async (event) => {
          ledgerEvents.push(event);
          return { event, snapshot: { lastSeq: ledgerEvents.length } };
        },
      },
      runAgentLoop: async () => { throw scenario.error; },
    });

    await assert.rejects(controller.runTurn({
      ...COMMON,
      codingRunId: `ledger-${scenario.terminal}`,
      chatSessionId: 'session-terminal-error',
      currentMessageId: `message-${scenario.terminal}`,
      message: 'do it',
    }), (error) => error === scenario.error);

    assert.equal(ledgerEvents.at(-1).type, scenario.terminal);
  });
}

test('CTM stamps runOutcome onto the durable turn_terminal record', () => {
  // Source-shape assertion. The call site lives inside server.js's Memda turn
  // handler, which needs a live session, a socket and an SSE peer to exercise —
  // far past what a unit test can stand up. What regressed before was not the
  // logic but the *absence of a caller*, and that is exactly what this catches.
  //
  // Stale encoding: this used to grep server.js for an inline
  // `{ ...classifyMemdaTurnOutcome(...), outcome: ...runOutcome... }` object
  // literal. That construction was later extracted into a shared, independently
  // tested helper — buildMemdaSuccessTerminalData in
  // packages/ctm/lib/memda-turn-terminal.js (also covered by
  // memda-turn-result-recovery.test.js) — so the spread+stamp now lives
  // in the helper, and server.js's job is only to call it. Assert both ends of
  // that split instead of the pre-refactor inline shape.
  // That Memda turn handler
  // (_handleMemdaMessageWithTranscriptLease) moved verbatim out of server.js
  // into packages/ctm/lib/memda/turn.js, so the caller this asserts on
  // lives there now. The split being asserted — caller here, spread+stamp in
  // the helper — is unchanged.
  const serverPath = path.join(__dirname, '..', '..', 'ctm', 'lib', 'memda', 'turn.js');
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(serverPath));

  const callIndex = source.indexOf('...buildMemdaSuccessTerminalData(result,');
  assert.notEqual(callIndex, -1, 'the success-path turn_terminal write must spread buildMemdaSuccessTerminalData(result, ...) — the caller wiring regressed before as an absent call site');
  assert.match(source, /if \(!memdaTerminalWritten\) \{[\s\S]*buildMemdaSuccessTerminalData\(result,/,
    'legacy terminal classification must remain only as a fallback after canonical turn_event projection');

  const terminalLib = fs.readFileSync(
    path.join(__dirname, '..', '..', 'ctm', 'lib', 'memda-turn-terminal.js'),
    'utf8'
  );
  const helperIndex = terminalLib.indexOf('function buildMemdaSuccessTerminalData(');
  assert.notEqual(helperIndex, -1, 'buildMemdaSuccessTerminalData must exist in memda-turn-terminal.js');
  const helperEnd = terminalLib.indexOf('\nfunction ', helperIndex + 1);
  const helperWindow = terminalLib.slice(helperIndex, helperEnd === -1 ? undefined : helperEnd);
  assert.match(helperWindow, /\.\.\.classifyMemdaTurnOutcome\(/, 'the helper must spread classifyMemdaTurnOutcome and add fields of its own');
  assert.match(helperWindow, /outcome: [^\n]*runOutcome/, 'it must stamp `outcome` from the memda response `runOutcome`');

  // And the field must actually be whitelisted on the way into the record.
  assert.match(terminalLib, /if \(src\.outcome\) out\.outcome = cleanStr\(src\.outcome, \d+\);/);
});
