'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  AgentRuntimeRegistry,
  AgentSessionStore,
  createDefaultRuntimeRegistry,
  normalizeAgentTaskRequest,
  spawnAgentSession,
} = require('../agent-runtime');

test('agent runtime request normalization creates stable defaults', () => {
  const request = normalizeAgentTaskRequest({
    prompt: 'build it',
    agent: 'codex',
    mode: 'analysis',
    writeScope: 'src',
  });

  assert.equal(request.runtime, 'cli-agent');
  assert.equal(request.runnerId, 'codex');
  assert.equal(request.mode, 'analysis');
  assert.equal(request.task, 'build it');
  assert.deepEqual(request.writeScope, ['src']);
  assert.ok(request.id.startsWith('agent-run-'));
});

test('agent session store persists and resumes session metadata', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-agent-session-'));
  const persistencePath = path.join(tmpDir, 'sessions.json');
  try {
    const store = new AgentSessionStore({ persistencePath });
    const session = store.createSession({
      id: 'session-1',
      parentRunId: 'parent-1',
      runnerId: 'codex',
      providerType: 'openai',
      persistent: true,
      cwd: '/repo',
      task: 'work',
    });
    store.markRunning(session.id);
    store.markCompleted(session.id, { success: true, changedFiles: ['server.js'] });

    const restored = new AgentSessionStore({ persistencePath });
    const loaded = restored.getSession('session-1');
    assert.equal(loaded.runnerId, 'codex');
    assert.equal(loaded.providerType, 'openai');
    assert.equal(loaded.persistent, true);
    assert.equal(loaded.cleanupPolicy, 'manual');
    assert.equal(loaded.status, 'completed');
    assert.deepEqual(loaded.metadata.changedFiles, ['server.js']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agent runtime registry validates runtime entries', async () => {
  const registry = new AgentRuntimeRegistry();
  assert.throws(() => registry.registerRuntime({ id: 'bad' }), /Invalid agent runtime/);
  registry.registerRuntime({
    id: 'mock',
    run: async () => ({ success: true, output: 'ok' }),
  });
  assert.equal(registry.getRuntime('mock').id, 'mock');
  assert.deepEqual(registry.listRuntimes().map(runtime => runtime.id), ['mock']);
});

test('spawnAgentSession runs through selected runtime and records session trace', async () => {
  const store = new AgentSessionStore();
  const registry = createDefaultRuntimeRegistry({
    runTask: async (runnerId, opts) => ({
      success: true,
      runnerId,
      providerType: 'anthropic',
      output: `${runnerId}:${opts.prompt}`,
      sessionId: opts.sessionId,
      changedFiles: ['src/file.js'],
    }),
  });

  const result = await spawnAgentSession({
    parentRunId: 'parent-1',
    runnerId: 'claude-code',
    providerType: 'anthropic',
    prompt: 'do work',
    cwd: '/repo',
    persistent: true,
  }, { registry, sessionStore: store });

  assert.equal(result.success, true);
  assert.equal(result.parentRunId, 'parent-1');
  assert.equal(result.output, 'claude-code:do work');
  assert.equal(result.session.persistent, true);
  assert.equal(result.session.cleanupPolicy, 'manual');
  assert.equal(result.trace.status, 'completed');
  assert.equal(store.getSession(result.sessionId).status, 'completed');
});

test('spawnAgentSession marks runtime failures and returns normalized errors', async () => {
  const store = new AgentSessionStore();
  const registry = new AgentRuntimeRegistry();
  registry.registerRuntime({
    id: 'mock',
    run: async () => {
      throw new Error('runner exploded');
    },
  });

  const result = await spawnAgentSession({
    runtime: 'mock',
    runnerId: 'mock-runner',
    prompt: 'fail',
  }, { registry, sessionStore: store });

  assert.equal(result.success, false);
  assert.match(result.stderr, /runner exploded/);
  assert.equal(result.trace.status, 'failed');
  assert.equal(store.getSession(result.sessionId).status, 'failed');
  assert.equal(result.errors[0].message, 'runner exploded');
});

test('spawnAgentSession reports unknown runtimes without creating sessions', async () => {
  const store = new AgentSessionStore();
  const result = await spawnAgentSession({
    runtime: 'missing',
    runnerId: 'codex',
    prompt: 'work',
  }, { registry: new AgentRuntimeRegistry(), sessionStore: store });

  assert.equal(result.success, false);
  assert.match(result.stderr, /Unknown agent runtime/);
  assert.equal(store.listSessions().length, 0);
});
