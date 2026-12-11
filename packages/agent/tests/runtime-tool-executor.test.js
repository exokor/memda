'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { RuntimeDecisionHookBus } = require('../runtime/decision-hooks');
const { RuntimeToolExecutor } = require('../runtime/tool-executor');
const { buildRuntimePromptManifest } = require('../runtime/prompt-manifest');
const {
  buildRuntimeToolResultEnvelope,
} = require('../runtime/tool-result-envelope');
const {
  isReplayableRuntimePart,
  runtimeProjectionFlags,
} = require('../runtime/transcript-projection');
const { waitFor } = require('../../../tools/wait-for');

test('RuntimeToolExecutor runs safe read batches concurrently and returns model order', async () => {
  const starts = [];
  const finishes = [];
  // No "delay inside a stub to widen a window" here: the two read calls are
  // held open by test-owned gates instead of 20 ms / 5 ms sleeps, so the
  // interleaving (both reads in flight together, read_b completing first, the
  // write waiting for the whole batch) is deterministic rather than a wall-clock
  // margin the host has to deliver.
  const gate = () => {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    return { promise, release };
  };
  const readGates = { read_a: gate(), read_b: gate() };
  const executor = new RuntimeToolExecutor({
    toolSpecs: [
      { name: 'read_a', sideEffect: 'read', readOnly: true, approval: 'never', supportsParallel: true },
      { name: 'read_b', sideEffect: 'read', readOnly: true, approval: 'never', supportsParallel: true },
      { name: 'write_file', sideEffect: 'write', readOnly: false, approval: 'required', supportsParallel: false },
      { name: 'read_c', sideEffect: 'read', readOnly: true, approval: 'never', supportsParallel: true },
    ],
    executeToolCall: async (call) => {
      starts.push(call.name);
      if (readGates[call.name]) await readGates[call.name].promise;
      finishes.push(call.name);
      return { ok: true, name: call.name };
    },
  });

  const running = executor.run([
    { id: 'a', name: 'read_a', input: {} },
    { id: 'b', name: 'read_b', input: {} },
    { id: 'w', name: 'write_file', input: {} },
    { id: 'c', name: 'read_c', input: {} },
  ]);

  // Both reads are dispatched in the same batch before either can finish.
  await waitFor(() => starts.length === 2, { label: 'both read calls dispatched' });
  assert.deepEqual(starts.slice(0, 2).sort(), ['read_a', 'read_b']);
  assert.ok(!starts.includes('write_file'), 'the write waits for the whole read batch');
  readGates.read_b.release();
  await waitFor(() => finishes.includes('read_b'), { label: 'read_b finished first' });
  readGates.read_a.release();
  const rows = await running;

  assert.ok(starts.indexOf('write_file') > starts.indexOf('read_b'));
  assert.deepEqual(rows.map((row) => row.call.name), ['read_a', 'read_b', 'write_file', 'read_c']);
  assert.deepEqual(rows.map((row) => row.result.name), ['read_a', 'read_b', 'write_file', 'read_c']);
  assert.deepEqual(finishes.sort(), ['read_a', 'read_b', 'read_c', 'write_file'].sort());
});

test('RuntimeToolExecutor applies typed decision hooks', async () => {
  const hooks = new RuntimeDecisionHookBus();
  hooks.use('tool.before', ({ call, input }) => {
    if (call.name === 'blocked') return { denied: true, reason: 'blocked by policy' };
    return { input: { ...input, marker: 'before' } };
  });
  hooks.use('tool.after', ({ result }) => ({
    result: { ...result, marker: `${result.marker}:after` },
  }));

  const executor = new RuntimeToolExecutor({
    toolSpecs: [
      { name: 'allowed', sideEffect: 'read', readOnly: true, approval: 'never', supportsParallel: true },
      { name: 'blocked', sideEffect: 'read', readOnly: true, approval: 'never', supportsParallel: true },
    ],
    decisionHooks: hooks,
    executeToolCall: async (call) => ({ ok: true, marker: call.input.marker }),
  });

  const rows = await executor.run([
    { id: 'ok', name: 'allowed', input: {} },
    { id: 'no', name: 'blocked', input: {} },
  ]);

  assert.equal(rows[0].result.marker, 'before:after');
  assert.equal(rows[0].ok, true);
  assert.equal(rows[1].ok, false);
  assert.match(rows[1].envelope.error, /blocked by policy/);
});

test('runtime result envelopes budget large outputs for the model', () => {
  const envelope = buildRuntimeToolResultEnvelope({
    call: { id: 'big', name: 'read_file', input: { file_path: 'large.log' } },
    spec: { name: 'read_file', resultBudgetBytes: 64 },
    result: { content: 'x'.repeat(500) },
    startedAt: 10,
    endedAt: 30,
    now: () => '2026-05-25T00:00:00.000Z',
  });

  assert.equal(envelope.ok, true);
  assert.equal(envelope.outputForModel.truncated, true);
  assert.equal(envelope.telemetry.durationMs, 20);
  assert.equal(envelope.telemetry.truncated, true);
  assert.match(envelope.outputForModel.sha256, /^[0-9a-f]{64}$/);
});

test('runtime prompt manifests expose stable and dynamic sections for any mode', () => {
  const manifest = buildRuntimePromptManifest({
    runtimeProfile: {
      profileId: 'chat',
      permissionProfile: 'assistant-safe',
      persistenceProfile: 'chat-ledger',
      outputContract: 'assistant-reply',
    },
    systemPrompt: 'You are Memda.',
    userTask: 'Find my CTM phone URL',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ name: 'ctm_context', description: 'Context', input_schema: { type: 'object' } }],
    provider: 'openai',
    model: 'gpt-5.5',
    now: () => '2026-05-25T00:00:00.000Z',
  });

  assert.equal(manifest.provider, 'openai');
  assert.equal(manifest.model, 'gpt-5.5');
  assert.equal(manifest.stableSectionCount, 1);
  assert.equal(manifest.dynamicSectionCount, 3);
  assert.equal(manifest.metadata.runtimeProfile, 'chat');
});

test('runtime transcript projection keeps progress out of replay', () => {
  assert.equal(isReplayableRuntimePart('tool'), true);
  assert.equal(isReplayableRuntimePart('progress'), false);
  assert.deepEqual(runtimeProjectionFlags('runtime_event'), {
    partType: 'runtime_event',
    durable: true,
    replayable: false,
    ctmProjectable: true,
  });
});
