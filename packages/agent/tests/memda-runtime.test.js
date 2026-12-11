'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  createMemdaToolRegistry,
  executeRuntimeTool,
  getRuntimeToolDefinitions,
  mergeRuntimeToolContext,
  resolveMemdaRuntimeProfile,
  runtimeToolContext,
} = require('../runtime/memda-runtime');

describe('Memda runtime profile', () => {
  it('maps assistant/chat context to the assistant-safe chat profile', () => {
    const profile = resolveMemdaRuntimeProfile({
      agentMode: 'assistant',
      agentKind: 'memda-chat',
      channel: 'slack',
      session_id: 'chat-session-1',
    });

    assert.equal(profile.profileId, 'chat');
    assert.equal(profile.permissionProfile, 'assistant-safe');
    assert.equal(profile.persistenceProfile, 'chat-ledger');
    assert.equal(profile.outputContract, 'assistant-reply');
    assert.equal(profile.agentMode, 'assistant');
    assert.equal(profile.agentKind, 'memda-chat');
    assert.equal(profile.capabilities.codingHandoff, true);
    assert.equal(profile.capabilities.sideEffects, 'permissioned');
  });

  it('maps Memda coding context to durable coding transcript semantics', () => {
    const profile = resolveMemdaRuntimeProfile({
      agentMode: 'coding',
      agentKind: 'memda-coding',
      channel: 'coding',
      session_id: 'ctm-session-1',
      agentSessionId: 'agent-session-2',
      cwd: '/tmp/project',
    });

    assert.equal(profile.profileId, 'coding');
    assert.equal(profile.permissionProfile, 'coding-workspace');
    assert.equal(profile.persistenceProfile, 'jsonl-transcript');
    assert.equal(profile.outputContract, 'coding-acceptance');
    assert.equal(profile.agentSessionId, 'agent-session-2');
    assert.equal(profile.cwd, '/tmp/project');
    assert.equal(profile.capabilities.fileWrite, true);
    assert.equal(profile.capabilities.taskDelegation, true);
  });

  it('keeps review profile read-only', () => {
    const profile = resolveMemdaRuntimeProfile({
      runtimeProfile: 'review',
      agentMode: 'review',
      taskType: 'code-review',
    });

    assert.equal(profile.profileId, 'review');
    assert.equal(profile.permissionProfile, 'review-readonly');
    assert.equal(profile.outputContract, 'review-findings');
    assert.equal(profile.capabilities.fileRead, true);
    assert.equal(profile.capabilities.fileWrite, false);
    assert.equal(profile.capabilities.shell, false);
  });

  it('passes runtime metadata through tool contexts', () => {
    const profile = resolveMemdaRuntimeProfile({
      agentMode: 'coding',
      agentSessionId: 'agent-session-3',
      chatSessionId: 'ctm-session-3',
    });
    const ctx = runtimeToolContext(profile, { provider: 'openai', model: 'gpt-5.5' });

    assert.equal(ctx.runtimeProfile, 'coding');
    assert.equal(ctx.permissionProfile, 'coding-workspace');
    assert.equal(ctx.persistenceProfile, 'jsonl-transcript');
    assert.equal(ctx.provider, 'openai');
    assert.equal(ctx.model, 'gpt-5.5');
    assert.equal(ctx.agentSessionId, 'agent-session-3');
  });

  it('preserves executor authorization context while applying chat runtime overrides', () => {
    const executionGrant = { token: 'opaque-test-grant' };
    const context = mergeRuntimeToolContext(
      { runtimeProfile: 'chat', sessionId: 'base-session' },
      { executionGrant, requireContainment: true, cwd: '/tmp/from-engine' },
      { provider: 'anthropic', model: 'claude-test', sessionId: 'active-session' },
    );

    assert.equal(context.executionGrant, executionGrant);
    assert.equal(context.requireContainment, true);
    assert.equal(context.cwd, '/tmp/from-engine');
    assert.equal(context.sessionId, 'active-session');
    assert.equal(context.provider, 'anthropic');
  });
});

describe('Memda runtime tool registry', () => {
  it('validates and executes builtin tools with runtime context', async () => {
    const profile = resolveMemdaRuntimeProfile({ agentMode: 'assistant' });
    const calls = [];
    const registry = createMemdaToolRegistry({
      runtimeProfile: profile,
      builtinTools: [{
        name: 'needs_value',
        description: 'Needs a value.',
        input_schema: {
          type: 'object',
          properties: {
            value: { type: 'string' },
          },
          required: ['value'],
        },
      }],
      prepareBuiltinArgs: (name, args) => (
        name === 'needs_value' && args?.legacyValue ? { value: args.legacyValue } : args
      ),
      executeBuiltinTool: async (name, args, ctx) => {
        calls.push({ name, args, ctx });
        return { ok: true, value: args.value };
      },
    });

    const definitions = await getRuntimeToolDefinitions(registry, profile);
    assert.deepEqual(definitions.map((tool) => tool.name), ['needs_value']);

    const missing = await executeRuntimeTool(registry, profile, 'needs_value', {});
    assert.equal(missing.invalid, true);
    assert.match(missing.error, /Missing required argument: value/);
    assert.equal(calls.length, 0);

    const ok = await executeRuntimeTool(registry, profile, 'needs_value', { legacyValue: 'x' });
    assert.deepEqual(ok, { ok: true, value: 'x' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'needs_value');
    assert.deepEqual(calls[0].args, { value: 'x' });
    assert.equal(calls[0].ctx.runtimeProfile, 'chat');
    assert.equal(calls[0].ctx.permissionProfile, 'assistant-safe');
  });

  it('routes legacy unregistered tools through the runtime unknown-tool handler', async () => {
    const profile = resolveMemdaRuntimeProfile({ agentMode: 'assistant' });
    const registry = createMemdaToolRegistry({
      runtimeProfile: profile,
      builtinTools: [],
      unknownToolHandler: async (name, args, ctx) => ({
        name,
        args,
        runtimeProfile: ctx.runtimeProfile,
      }),
    });

    const result = await executeRuntimeTool(registry, profile, 'legacy_edit_file', { file_path: 'a.js' });
    assert.deepEqual(result, {
      name: 'legacy_edit_file',
      args: { file_path: 'a.js' },
      runtimeProfile: 'chat',
    });
  });
});
