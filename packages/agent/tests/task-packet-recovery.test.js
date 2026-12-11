'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { TaskTool } = require('../coding/task-tool');
const {
  FailureScenario,
  RecoveryStep,
  chooseRecovery,
  recoveryRecipeFor,
  scenarioFromFailure,
} = require('../agent-runtime/recovery-recipes');
const {
  ScopeKind,
  createTaskPacket,
  taskPacketFromToolArgs,
  validateTaskPacket,
} = require('../agent-runtime/task-packet');

test('validateTaskPacket enforces objective and non-workspace scope path', () => {
  const invalid = validateTaskPacket(createTaskPacket({
    objective: 'Fix status',
    scope: { kind: ScopeKind.MODULE },
  }));
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors.join('\n'), /scope\.path/);

  const valid = validateTaskPacket(createTaskPacket({
    objective: 'Fix status',
    scope: { kind: ScopeKind.MODULE, path: 'packages/ctm/public' },
    acceptanceTests: ['node --test tests/status.test.js'],
  }));
  assert.equal(valid.ok, true);
});

test('taskPacketFromToolArgs fills workspace and parent metadata', () => {
  const packet = taskPacketFromToolArgs({
    prompt: 'Run focused tests',
    acceptance_tests: ['npm test'],
  }, { cwd: '/repo', sessionId: 'parent' });

  assert.equal(packet.objective, 'Run focused tests');
  assert.equal(packet.scope.kind, ScopeKind.WORKSPACE);
  assert.equal(packet.worktree, '/repo');
  assert.equal(packet.metadata.parentSessionId, 'parent');
});

test('TaskTool passes typed task packet to child runners', async () => {
  let received = null;
  const tool = new TaskTool({
    runner: async (payload) => {
      received = payload;
      return { success: true, output: 'ok' };
    },
  });

  const result = await tool.execute({
    prompt: 'Implement a small change',
    agent: 'build',
    scope: 'module',
    scope_path: 'packages/agent/coding',
    acceptance_tests: ['node --test packages/agent/tests/task-packet-recovery.test.js'],
  }, { cwd: '/repo', sessionId: 'parent' });

  assert.equal(result.result.output, 'ok');
  assert.equal(result.taskPacket.scope.path, 'packages/agent/coding');
  assert.equal(received.taskPacket.acceptanceTests[0], 'node --test packages/agent/tests/task-packet-recovery.test.js');
});

test('recovery recipes allow one automatic recovery before escalation', () => {
  assert.deepEqual(recoveryRecipeFor(FailureScenario.MCP_HANDSHAKE_FAILURE).steps, [RecoveryStep.RETRY_MCP_HANDSHAKE]);
  assert.equal(scenarioFromFailure({ failureClass: 'prompt_delivery' }), FailureScenario.PROMPT_MISDELIVERY);

  const first = chooseRecovery({ scenario: FailureScenario.PROMPT_MISDELIVERY, attempts: {}, maxAttempts: 1 });
  assert.equal(first.action, RecoveryStep.REDIRECT_PROMPT_TO_AGENT);
  assert.equal(first.exhausted, false);

  const second = chooseRecovery({ scenario: FailureScenario.PROMPT_MISDELIVERY, attempts: first.nextAttempts, maxAttempts: 1 });
  assert.equal(second.action, RecoveryStep.ESCALATE_TO_HUMAN);
  assert.equal(second.exhausted, true);
});
