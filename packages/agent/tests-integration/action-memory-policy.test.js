'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ActionMemoryPolicy,
  executeToolCallWithActionMemoryPolicy,
  replayExampleFromRuntimeContext,
} = require('../coding/action-memory-policy');
const { ActionMemoryStore } = require('../coding/action-memory-store');

describe('ActionMemoryPolicy', () => {
  test('audit mode records candidates without rewriting the tool call', async () => {
    const audits = [];
    const store = {
      selectActionMemoryCandidate(args) {
        assert.equal(args.toolName, 'run_shell');
        return {
          selection: {
            id: 'am_test',
            tool: 'run_shell',
            input: { command: 'npm test' },
            score: 200,
            accepted: true,
            reasons: ['same_family'],
          },
          candidates: [{ id: 'am_test', tool: 'run_shell', score: 200 }],
        };
      },
      recordSelectionAudit(row) {
        audits.push(row);
        return { id: 'ams_test' };
      },
    };
    const policy = new ActionMemoryPolicy({ store, mode: 'audit' });
    const call = { id: 'call_1', name: 'run_shell', input: { command: 'npm run lint' } };

    const evaluated = await policy.evaluateToolCall({
      call,
      context: { familyId: 'wf', repo: 'repo', taskText: 'Run checks' },
      model: { provider: 'ollama', modelId: 'gemma:e4b' },
      sessionId: 'session_1',
    });

    assert.deepEqual(evaluated.call, call);
    assert.notStrictEqual(evaluated.call, call, 'policy should return a cloned call');
    assert.equal(evaluated.decision.mode, 'audit');
    assert.equal(evaluated.decision.action, 'observe');
    assert.equal(evaluated.decision.selectedEntryId, 'am_test');
    assert.equal(evaluated.decision.accepted, false);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].mode, 'audit');
    assert.equal(audits[0].selected.id, 'am_test');
    assert.equal(audits[0].selected.accepted, false);
  });

  test('apply mode prepares the memory input before controller execution', async () => {
    const store = {
      selectActionMemoryCandidate() {
        return {
          selection: {
            id: 'am_apply',
            tool: 'run_shell',
            input: { command: 'npm test', cwd: '/repo' },
            score: 210,
            accepted: true,
            reasons: ['same_family', 'same_state_sequence'],
          },
          candidates: [{ id: 'am_apply', tool: 'run_shell', score: 210 }],
        };
      },
      recordSelectionAudit() {},
    };
    const policy = new ActionMemoryPolicy({
      store,
      mode: 'apply',
      minScore: 100,
      minMargin: 0,
    });
    const original = { id: 'call_2', name: 'run_shell', input: { command: 'npm run broken' } };
    let executorSawCall = null;

    const result = await executeToolCallWithActionMemoryPolicy({
      call: original,
      context: { familyId: 'wf', repo: 'repo', sequence: 'edit_file' },
      model: { provider: 'ollama', modelId: 'gemma:e4b' },
      sessionId: 'session_2',
      policy,
      execute: async (preparedCall, decision) => {
        executorSawCall = preparedCall;
        assert.equal(decision.action, 'apply');
        return {
          ok: true,
          result: { ok: true },
          evidenceInput: preparedCall.input,
        };
      },
    });

    assert.deepEqual(original.input, { command: 'npm run broken' });
    assert.deepEqual(executorSawCall.input, { command: 'npm test', cwd: '/repo' });
    assert.equal(result.actionMemory.decision.action, 'apply');
    assert.equal(result.evidenceInput.command, 'npm test');
  });

  test('assist mode only fills missing fields and preserves model-provided values', async () => {
    const store = {
      selectActionMemoryCandidate() {
        return {
          selection: {
            id: 'am_assist',
            tool: 'run_shell',
            input: { command: 'npm test', cwd: '/repo', timeout_ms: 120000 },
            score: 180,
            accepted: true,
          },
          candidates: [],
        };
      },
      recordSelectionAudit() {},
    };
    const policy = new ActionMemoryPolicy({ store, mode: 'assist', minScore: 100 });
    const call = { id: 'call_3', name: 'run_shell', input: { command: 'npm run lint' } };

    const evaluated = await policy.evaluateToolCall({
      call,
      context: { familyId: 'wf' },
      model: { provider: 'vllm', modelId: 'qwen' },
    });

    assert.deepEqual(evaluated.call.input, {
      command: 'npm run lint',
      cwd: '/repo',
      timeout_ms: 120000,
    });
    assert.equal(evaluated.decision.action, 'assist');
  });

  test('replay selector applies next run_shell command from action memory history', async () => {
    const store = newTestStore();
    store.recordActionMemoryEntry({
      context: {
        familyId: 'wf-shell',
        repo: 'repo',
        intent: 'verify',
        intendedTool: 'run_shell',
        sequence: '',
        taskText: 'Run checks',
      },
      action: { toolName: 'run_shell', input: { command: 'npm run lint' } },
      outcome: { status: 'verified_passed', confidence: 0.9 },
      source: { kind: 'codex-jsonl', sessionId: 's1', toolCallId: 'call_lint' },
    });
    store.recordActionMemoryEntry({
      context: {
        familyId: 'wf-shell',
        repo: 'repo',
        intent: 'verify',
        intendedTool: 'run_shell',
        sequence: 'run_shell',
        taskText: 'Run checks',
      },
      action: { toolName: 'run_shell', input: { command: 'npm test' } },
      outcome: { status: 'verified_passed', confidence: 0.9 },
      source: { kind: 'codex-jsonl', sessionId: 's1', toolCallId: 'call_test' },
    });
    const policy = new ActionMemoryPolicy({
      store,
      mode: 'apply',
      selector: 'replay',
      minScore: 90,
    });

    const evaluated = await policy.evaluateToolCall({
      call: { id: 'call_current', name: 'run_shell', input: { command: 'npm run wrong' } },
      context: {
        familyId: 'wf-shell',
        repo: 'repo',
        intent: 'verify',
        intendedTool: 'run_shell',
        sequence: 'run_shell',
        lastTool: 'run_shell',
        taskText: 'Run checks',
        recentShellCommands: 'tool_result: npm run lint',
      },
      model: { provider: 'mlx', modelId: 'gemma4:e4b-it-qat' },
    });

    assert.equal(evaluated.decision.selector, 'replay');
    assert.equal(evaluated.decision.action, 'apply');
    assert.equal(evaluated.call.input.command, 'npm test');
    assert.equal(evaluated.decision.selectedEntryId.startsWith('am_'), true);
    store.close();
  });

  test('replay selector awaits asynchronous owner-backed candidate search', async () => {
    const warnings = [];
    const store = {
      async searchActionMemoryCandidates() {
        await new Promise((resolve) => setImmediate(resolve));
        return [{
          id: 'am_async_owner',
          tool: 'run_shell',
          input: { command: 'npm test' },
          familyId: 'wf-async',
          repo: 'repo',
          intent: 'verify',
          sequence: 'run_shell',
          lastTool: 'run_shell',
          outcomeStatus: 'verified_passed',
          score: 200,
          reasons: ['same_family'],
        }];
      },
      recordSelectionAudit() {},
    };
    const policy = new ActionMemoryPolicy({
      store,
      mode: 'apply',
      selector: 'replay',
      minScore: 90,
      logger: { warn: (message) => warnings.push(message) },
    });
    const evaluated = await policy.evaluateToolCall({
      call: { id: 'call_async', name: 'run_shell', input: { command: 'npm run wrong' } },
      context: {
        familyId: 'wf-async', repo: 'repo', intent: 'verify', intendedTool: 'run_shell',
        sequence: 'run_shell', lastTool: 'run_shell', taskText: 'Run checks',
      },
    });
    assert.equal(evaluated.decision.action, 'apply');
    assert.equal(evaluated.call.input.command, 'npm test');
    assert.deepEqual(warnings, []);
  });

  test('replay selector applies trajectory edit/write args from action memory', async () => {
    const store = newTestStore();
    store.recordActionMemoryEntry({
      context: {
        familyId: 'wf-edit',
        repo: 'repo',
        intent: 'bugfix',
        intendedTool: 'edit_file',
        sequence: 'read_file > run_shell',
        lastTool: 'run_shell',
        taskText: 'Fix app',
      },
      action: {
        toolName: 'edit_file',
        input: { file_path: 'src/app.js', old_string: 'old', new_string: 'new' },
      },
      outcome: { status: 'verified_passed', confidence: 0.95 },
      source: { kind: 'codex-jsonl', sessionId: 's2', toolCallId: 'call_edit' },
    });
    const policy = new ActionMemoryPolicy({
      store,
      mode: 'apply',
      selector: 'replay',
      minScore: 90,
    });

    const evaluated = await policy.evaluateToolCall({
      call: { id: 'call_edit_current', name: 'edit_file', input: { file_path: 'src/wrong.js' } },
      context: {
        familyId: 'wf-edit',
        repo: 'repo',
        intent: 'bugfix',
        intendedTool: 'edit_file',
        sequence: 'read_file > run_shell',
        lastTool: 'run_shell',
        taskText: 'Fix app',
      },
    });

    assert.equal(evaluated.decision.action, 'apply');
    assert.deepEqual(evaluated.call.input, { file_path: 'src/app.js', old_string: 'old', new_string: 'new' });
    store.close();
  });

  test('runtime context is rendered as compact replay state', () => {
    const example = replayExampleFromRuntimeContext({
      familyId: 'wf',
      repo: 'repo',
      intent: 'verify',
      taskText: 'Run checks',
      sequence: 'edit_file > run_shell',
      lastTool: 'run_shell',
      recentShellCommands: [
        { status: 'tool_result', command: 'npm run lint' },
        { status: 'tool_error', command: 'npm test' },
      ],
      knownFailures: ['run_shell tool error'],
    }, { toolName: 'run_shell' });

    assert.equal(example.labels.workflow_family_id, 'wf');
    assert.match(example.messages[0].content, /- tool sequence: edit_file > run_shell/);
    assert.match(example.messages[0].content, /- recent shell commands: tool_result: npm run lint, tool_error: npm test/);
    assert.match(example.messages[0].content, /- known failures: run_shell tool error/);
  });
});

function newTestStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-action-memory-policy-'));
  return new ActionMemoryStore({
    dbPath: path.join(dir, 'action-memory.db'),
    artifactsDir: path.join(dir, 'artifacts'),
    logger: { warn() {} },
  }).init();
}
