'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  embeddedExecutionAllowed,
  executeIsolatedLocalTool,
  projectContext,
  requestTimeoutMs,
} = require('../lib/isolated-local-tool');

test('projects only the serializable execution context required by local tools', () => {
  const projected = projectContext({
    cwd: '/tmp/project',
    projectRoot: '/tmp/project',
    outputRoot: '/tmp/project/out',
    instructionSessionId: 'session-1',
    confineWrites: true,
    executionGrant: { scope: ['write'], ignored: undefined },
    signal: new AbortController().signal,
    onProgress() {},
    secret: 'not-forwarded',
  });
  assert.deepEqual(projected, {
    cwd: '/tmp/project',
    projectRoot: '/tmp/project',
    outputRoot: '/tmp/project/out',
    instructionSessionId: 'session-1',
    confineWrites: true,
    executionGrant: { scope: ['write'] },
  });
  assert.equal(requestTimeoutMs({ timeout_ms: 20_000 }), 25_000);
});

test('projects the bounded protected goal tuple and tool call ID without model or secret fields', () => {
  const goalProofContext = Object.freeze({
    goalId: 'goal-1', contractVersion: 2, objectiveHash: 'a'.repeat(64),
    attemptNo: 3, providerRunId: 'provider-run-3',
  });
  const projected = projectContext({
    cwd: '/tmp/project', projectRoot: '/tmp/project', toolCallId: 'call-3', goalProofContext,
    input: { goalProofContext: { goalId: 'forged' }, signingKey: 'never-forward' }, privateKey: 'never-forward',
  });
  assert.deepEqual(projected, {
    cwd: '/tmp/project', projectRoot: '/tmp/project', toolCallId: 'call-3', goalProofContext,
  });
  assert.deepEqual(projectContext({ toolCallId: 'x'.repeat(200), goalProofContext }), {});
  assert.deepEqual(projectContext({ toolCallId: 'call-3', goalProofContext: { ...goalProofContext, privateKey: 'bad' } }), { toolCallId: 'call-3' });
});

test('daemon dispatches through the dedicated process with cancellation and progress', async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const onProgress = () => {};
  const manager = {
    getToolProcessPool() {
      return {
        async request(op, payload, options) {
          calls.push({ op, payload, options });
          return { ok: true };
        },
      };
    },
  };
  const result = await executeIsolatedLocalTool('read_file', { file_path: 'x' }, {
    projectRoot: '/tmp/project', signal, onProgress,
  }, {
    env: { MEMDA_PROCESS_ROLE: 'memda-daemon' }, manager,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls[0].op, 'localTool.execute');
  assert.equal(calls[0].payload.context.projectRoot, '/tmp/project');
  assert.equal(calls[0].options.signal, signal);
  assert.equal(calls[0].options.onProgress, onProgress);
});

test('daemon fails closed when the dedicated process is unavailable', async () => {
  await assert.rejects(
    executeIsolatedLocalTool('system_info', {}, {}, {
      env: { MEMDA_PROCESS_ROLE: 'memda-daemon' },
      manager: {},
    }),
    error => error.code === 'MEMDA_LOCAL_TOOL_PROCESS_UNAVAILABLE',
  );
});

test('embedded execution requires the explicit test flag', async () => {
  assert.equal(embeddedExecutionAllowed({ MEMDA_PROCESS_ROLE: 'test' }), false);
  assert.equal(embeddedExecutionAllowed({
    MEMDA_PROCESS_ROLE: 'test',
    MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1',
  }), true);
  const result = await executeIsolatedLocalTool('system_info', {}, {}, {
    env: { MEMDA_PROCESS_ROLE: 'test', MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '1' },
    directExecute: async () => ({ direct: true }),
  });
  assert.deepEqual(result, { direct: true });
});
