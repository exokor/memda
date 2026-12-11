'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CodingRunController,
  deriveCodingOutcome,
  buildCodingSummary,
  hasDeliveredFinalAnswer,
  resolveCodingProvider,
} = require('../coding/coding-run-controller');

const TINY_PNG_B64 = 'iVBORw0KGgo=';
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

test('buildCodingSummary composes absolute paths + deduped loopback preview URLs', () => {
  const s = buildCodingSummary({
    outcome: { status: 'completed_with_changes', reason: 'changed_unverified', verified: false, changedFiles: ['index.html', 'css/style.css'] },
    cwd: '/ws/proj',
    output: 'Done. Preview at http://localhost:4178/ and http://localhost:4178/index.html',
    toolCalls: [{ result: 'Serving HTTP on 0.0.0.0 port 4178' }],
  });
  assert.equal(s.status, 'completed_with_changes');
  assert.equal(s.verified, false);
  assert.deepEqual(s.changedFiles, [
    { path: 'index.html', abs: '/ws/proj/index.html' },
    { path: 'css/style.css', abs: '/ws/proj/css/style.css' },
  ]);
  // localhost:4178/ and /index.html normalize to ONE route; same as 0.0.0.0? no — only loopback.
  assert.ok(s.previewUrls.length >= 1);
  assert.ok(s.previewUrls.every((u) => /127\.0\.0\.1|localhost/.test(u)));
});

test('buildCodingSummary leaves an absolute changed path untouched and tolerates no URLs', () => {
  const s = buildCodingSummary({
    outcome: { status: 'completed_with_changes', changedFiles: ['/abs/already.html'] },
    cwd: '/ws/proj',
    output: 'no urls here',
  });
  assert.deepEqual(s.changedFiles, [{ path: '/abs/already.html', abs: '/abs/already.html' }]);
  assert.deepEqual(s.previewUrls, []);
});

test('buildCodingSummary includes read-only activity sources without changed files', () => {
  const s = buildCodingSummary({
    outcome: { status: 'read_only_answer', reason: 'answer_delivered', verified: false, changedFiles: [] },
    cwd: '/ws/proj',
    output: 'The issue is in the session renderer.',
    toolCalls: [
      { name: 'read_file', args: { path: 'packages/ctm/public/js/memda-session.js' } },
      { name: 'run_shell', input: { command: 'rg "renderLiveActivity" packages/ctm/public/js' } },
      { name: 'read_file', args: { path: 'packages/ctm/public/js/memda-session.js' } },
    ],
  });

  assert.equal(s.status, 'read_only_answer');
  assert.deepEqual(s.changedFiles, []);
  assert.equal(s.activity.toolCount, 3);
  assert.deepEqual(s.activity.sources, [
    { tool: 'read_file', detail: 'packages/ctm/public/js/memda-session.js' },
    { tool: 'run_shell', detail: 'rg "renderLiveActivity" packages/ctm/public/js' },
  ]);
});

test('external actions are included in coding summaries and unverified actions lower only the verified scalar', () => {
  const base = {
    success: true,
    exitCode: 0,
    output: 'Implemented and tested.',
    changedFiles: ['index.js'],
    log: [{
      toolCalls: [{ name: 'run_shell', input: { command: 'npm test' } }],
      toolResults: [{ ok: true, result: { exitCode: 0 } }],
    }],
    finalization: { gates: [{ name: 'completion_audit', pass: true, notApplicable: false }] },
  };
  const verified = deriveCodingOutcome(base);
  assert.equal(verified.verified, true);

  const action = {
    id: 'slack-1', domain: 'slack', operation: 'send_message', toolName: 'slack_send_message',
    status: 'executed', path: 'model_tool', verification: { state: 'unverified', evidence: null },
  };
  const outcome = deriveCodingOutcome({ ...base, externalActionLedger: { actions: [action] } });
  assert.equal(outcome.success, true);
  assert.equal(outcome.verified, false);
  assert.deepEqual(outcome.externalActions, [action]);
  assert.deepEqual(buildCodingSummary({ outcome }).externalActions, [action]);
});

test('verified external actions leave the existing coding verification scalar unchanged', () => {
  const action = {
    id: 'slack-1', domain: 'slack', operation: 'send_message', toolName: 'slack_send_message',
    status: 'executed', path: 'model_tool',
    verification: { state: 'verified', evidence: { kind: 'external_action_read_back' } },
  };
  const withoutTests = deriveCodingOutcome({
    success: true, exitCode: 0, output: 'Sent.', changedFiles: [], log: [],
    externalActionLedger: { actions: [action] },
  });
  assert.equal(withoutTests.verified, false);
  assert.deepEqual(withoutTests.externalActions, [action]);
});

test('resolveCodingProvider fills explicit provider auth from runtime config', async () => {
  const clientModule = require('../llm/client');
  const oldKey = process.env.DEEPSEEK_API_KEY;
  const originalCreateClient = clientModule.createClient;
  let captured = null;

  process.env.DEEPSEEK_API_KEY = 'unit-deepseek-runtime-key';
  clientModule.createClient = (type, config) => {
    captured = { type, config };
    return { type };
  };

  try {
    const result = await resolveCodingProvider({ provider: 'deepseek' });
    assert.equal(result.providerClient.type, 'deepseek');
    assert.equal(captured.type, 'deepseek');
    assert.equal(captured.config.apiKey, 'unit-deepseek-runtime-key');
  } finally {
    clientModule.createClient = originalCreateClient;
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = oldKey;
  }
});

test('CodingRunController awaits the exact registry route before constructing its provider client', async () => {
  const chatModule = require('../chat');
  const clientModule = require('../llm/client');
  const originalResolveModelSelection = chatModule.resolveModelSelection;
  const originalCreateClient = clientModule.createClient;
  const providerConfig = {
    baseUrl: 'https://route.example.test/v1',
    customHeaders: { 'x-portkey-config': 'cfg-test' },
  };
  const route = {
    input: 'gpt-5.6-sol',
    model: '@openai/gpt-5.6-sol',
    provider: 'openai',
    providerConfig,
    registryId: 'openai-portkey-catalog-test',
    providerId: 'openai-portkey-test',
    routeLabel: 'OpenAI via test gateway',
  };
  let created = null;
  let received = null;
  const events = [];

  chatModule.resolveModelSelection = async (model, provider) => {
    assert.equal(model, 'gpt-5.6-sol');
    assert.equal(provider, 'openai');
    await new Promise((resolve) => setImmediate(resolve));
    return route;
  };
  clientModule.createClient = (type, config) => {
    created = { type, config };
    return { type, routeMarker: config.customHeaders?.['x-portkey-config'] };
  };

  try {
    const controller = new CodingRunController({
      runAgentLoop: async (_prompt, opts) => {
        received = opts;
        return {
          success: true,
          exitCode: 0,
          output: 'Resolved the requested route.',
          changedFiles: [],
          log: [],
          usage: { input: 1, output: 1 },
          provider: opts.provider.type,
          model: opts.model,
          sessionId: opts.runSessionId,
        };
      },
    });

    const result = await controller.runTurn({
      message: 'list the project js files',
      codingRunId: 'registry-route-await',
      cwd: process.cwd(),
      model: 'gpt-5.6-sol',
      provider: 'openai',
      headless: true,
    }, { onEvent: (event) => events.push(event) });

    assert.equal(created.type, 'openai');
    assert.equal(created.config.baseUrl, providerConfig.baseUrl);
    assert.deepEqual(created.config.customHeaders, providerConfig.customHeaders);
    assert.equal(received.model, '@openai/gpt-5.6-sol');
    // resolveCodingProvider now stamps the resolved route's row identity
    // onto the bare client so a later provider
    // failure on this exact path can attribute health to the real row.
    assert.deepEqual(received.provider, {
      type: 'openai',
      routeMarker: 'cfg-test',
      providerId: 'openai-portkey-test',
      providerType: 'openai',
    });
    assert.equal(result.model, '@openai/gpt-5.6-sol');
    assert.equal(events.find((event) => event.type === 'coding_run_started')?.model, '@openai/gpt-5.6-sol');
  } finally {
    chatModule.resolveModelSelection = originalResolveModelSelection;
    clientModule.createClient = originalCreateClient;
  }
});

test('CodingRunController steering works across controller instances', async () => {
  const inputQueues = new Map();
  const activeRuns = new Set();
  const shared = { inputQueues, activeRuns };
  const controllerA = new CodingRunController({
    ...shared,
    runAgentLoop: async (_prompt, opts) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const items = opts.inputQueue.drainSteering();
      return {
        success: true,
        exitCode: 0,
        output: items.map((item) => item.text).join('\n'),
        changedFiles: [],
        log: [],
        usage: { input: 1, output: 1 },
        provider: 'fake',
        model: 'fake-1',
        sessionId: 'shared-steer',
      };
    },
    idFactory: () => 'shared-steer',
  });
  const controllerB = new CodingRunController({
    ...shared,
    runAgentLoop: async () => { throw new Error('not used'); },
  });

  const run = controllerA.runTurn({
    message: 'start',
    codingRunId: 'shared-steer',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  });
  await Promise.resolve();

  const steered = controllerB.steer('shared-steer', 'switch to the review path');
  assert.equal(steered.ok, true);

  const result = await run;
  assert.match(result.output, /switch to the review path/);
  assert.equal(controllerB.steer('shared-steer', 'too late').ok, false);
});

test('CodingRunController enables journal narrative polish by default and preserves explicit opt-out', async () => {
  const received = [];
  const controller = new CodingRunController({
    runAgentLoop: async (_prompt, opts) => {
      received.push(opts);
      return {
        success: true,
        exitCode: 0,
        output: 'Done.',
        changedFiles: [],
        log: [],
        usage: { input: 1, output: 1 },
        provider: 'fake',
        model: 'fake-1',
      };
    },
  });
  const common = {
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  };

  await controller.runTurn({ ...common, codingRunId: 'narrative-default', message: 'default' });
  await controller.runTurn({
    ...common,
    codingRunId: 'narrative-disabled',
    message: 'disabled',
    journalNarrativeEnabled: false,
  });

  assert.equal(received[0].journalNarrativeEnabled, true);
  assert.equal(received[1].journalNarrativeEnabled, false);
});

test('CodingRunController preserves selected reasoning controls at the agent-loop boundary', async () => {
  let received;
  const controller = new CodingRunController({
    runAgentLoop: async (_prompt, opts) => {
      received = opts;
      return {
        success: true,
        exitCode: 0,
        output: 'Done.',
        changedFiles: [],
        log: [],
        usage: { input: 1, output: 1 },
        provider: 'anthropic',
        model: 'claude-opus-5',
      };
    },
  });
  const thinking = { type: 'adaptive', display: 'summarized' };

  await controller.runTurn({
    message: 'inspect the live turn',
    codingRunId: 'reasoning-boundary',
    cwd: process.cwd(),
    model: 'claude-opus-5',
    reasoningEffort: 'xhigh',
    thinking,
    providerFactory: () => ({ type: 'anthropic' }),
    headless: true,
  });

  assert.equal(received.reasoningEffort, 'xhigh');
  assert.deepEqual(received.thinking, thinking);
});

test('CodingRunController deduplicates a queued interjection by stable client message id', async () => {
  const inputQueues = new Map();
  const activeRuns = new Set(['dedupe-steer']);
  const steeringMessageIds = new Set();
  const queue = new (require('../coding/input-queue').InputQueue)();
  inputQueues.set('dedupe-steer', queue);
  const controller = new CodingRunController({ inputQueues, activeRuns, steeringMessageIds });

  const first = controller.steer('dedupe-steer', 'use helper A', {
    source: 'interject', clientMessageId: 'queue-item-17',
  });
  const replay = controller.steer('dedupe-steer', 'use helper A', {
    source: 'interject', clientMessageId: 'queue-item-17',
  });

  assert.equal(first.ok, true);
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  assert.equal(queue.size, 1);
});

test('CodingRunController preserves explicit root branch projection metadata', async () => {
  let received;
  const controller = new CodingRunController({
    runAgentLoop: async (_prompt, opts) => {
      received = opts;
      return {
        success: true,
        exitCode: 0,
        output: 'Reviewed the active design.',
        changedFiles: [],
        log: [],
        usage: { input: 10, output: 2 },
        provider: 'fake',
        model: 'fake-1',
      };
    },
    idFactory: () => 'root-edit-run',
  });

  await controller.runTurn({
    message: 'review the active design',
    codingRunId: 'root-edit-run',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
    contextMessages: [{ id: 'new-root', parent_uuid: null, role: 'user', content: 'review the active design' }],
    parentUuid: null,
    currentMessageId: 'new-root',
    branchEdit: true,
    contextPolicy: 'inherit_session_checkpoint',
    branchId: 'branch-root-edit',
    forkedFromMessageId: 'original-root-message',
    headless: true,
  });

  assert.equal(received.parentUuid, null);
  assert.equal(received.currentMessageId, 'new-root');
  assert.equal(received.projectionRequested, true);
  assert.equal(received.contextPolicy, 'inherit_session_checkpoint');
  assert.equal(received.branchId, 'branch-root-edit');
  assert.equal(received.forkedFromMessageId, 'original-root-message');
});

test('CodingRunController preserves user pin provenance after resolving a provider client', async () => {
  const received = [];
  const controller = new CodingRunController({
    runAgentLoop: async (_prompt, opts) => {
      received.push(opts);
      return {
        success: true,
        exitCode: 0,
        output: 'done',
        changedFiles: [],
        log: [],
        usage: { input: 1, output: 1 },
        provider: 'fake',
        model: opts.model || 'fake-default',
        sessionId: opts.runSessionId,
      };
    },
  });

  await controller.runTurn({
    message: 'unpinned task', codingRunId: 'route-unpinned', cwd: process.cwd(),
    providerFactory: () => ({ type: 'fake' }), headless: true,
  });
  await controller.runTurn({
    message: 'pinned task', codingRunId: 'route-pinned', cwd: process.cwd(),
    model: 'fake-strong', providerFactory: () => ({ type: 'fake' }), headless: true,
  });

  assert.deepEqual(
    received.map((opts) => ({ providerPinned: opts.providerPinned, modelPinned: opts.modelPinned })),
    [
      { providerPinned: false, modelPinned: false },
      { providerPinned: false, modelPinned: true },
    ],
  );
});

test('CodingRunController providerPinned precedence: explicit pin > allowProviderFallback > modelPinned > legacy provider-presence heuristic', async () => {
  // CTM's session layer always resolves and sends a concrete `provider`
  // string on every coding turn — even an untouched session-default model —
  // because there is no separate provider-only picker; a model choice is the
  // only pin signal that exists. If `providerPinned` were derived from mere
  // provider *presence* (Boolean(request.provider)), every CTM-originated
  // turn would look explicitly pinned and permanently block the CLI failover
  // path that recovers fatal_config errors like route_forbidden (403).
  //
  // CTM also sends a purpose-built `allowProviderFallback` boolean on every
  // coding turn (packages/ctm/server.js:53436, :53982) — the same
  // field the chat path already honors (chat.js:1144-1145). This test pins
  // the full precedence order the coding path now applies.
  const received = [];
  const controller = new CodingRunController({
    runAgentLoop: async (_prompt, opts) => {
      received.push(opts);
      return {
        success: true,
        exitCode: 0,
        output: 'done',
        changedFiles: [],
        log: [],
        usage: { input: 1, output: 1 },
        provider: 'fake',
        model: opts.model || 'fake-default',
        sessionId: opts.runSessionId,
      };
    },
  });

  // 1. Real CTM session-default shape: model + provider resolved,
  //    modelPinned: false, allowProviderFallback: true. Must NOT be pinned —
  //    this is the exact case that used to permanently block CLI failover.
  await controller.runTurn({
    message: 'default-route task', codingRunId: 'route-default-with-fallback', cwd: process.cwd(),
    model: 'fake-default', provider: 'fake', modelPinned: false, allowProviderFallback: true,
    providerFactory: () => ({ type: 'fake' }), headless: true,
  });
  // 2. Genuine user pin: modelPinned: true, allowProviderFallback: false
  //    (mirrors server.js:53436's `modelPinned ? false : ...`). Must be pinned.
  await controller.runTurn({
    message: 'user-picked task', codingRunId: 'route-pinned-no-fallback', cwd: process.cwd(),
    model: 'fake-strong', provider: 'fake', modelPinned: true, allowProviderFallback: false,
    providerFactory: () => ({ type: 'fake' }), headless: true,
  });
  // 3. Explicit providerPinned: true must win even alongside
  //    allowProviderFallback: true — an explicit pin is the strongest signal
  //    and must never be overridden by the fallback-permission signal.
  await controller.runTurn({
    message: 'explicitly pinned despite fallback flag', codingRunId: 'route-explicit-pin-wins', cwd: process.cwd(),
    model: 'fake-strong', provider: 'fake', providerPinned: true, allowProviderFallback: true,
    providerFactory: () => ({ type: 'fake' }), headless: true,
  });
  // 4. No pin signal at all (no providerPinned, no allowProviderFallback, no
  //    modelPinned key) but a provider is present: legacy heuristic applies
  //    unchanged, so this is treated as pinned.
  await controller.runTurn({
    message: 'legacy caller, no pin signal', codingRunId: 'route-legacy-no-signal', cwd: process.cwd(),
    provider: 'fake',
    providerFactory: () => ({ type: 'fake' }), headless: true,
  });

  assert.deepEqual(
    received.map((opts) => opts.providerPinned),
    [false, true, true, true],
  );
});

test('CodingRunController gives consecutive turns unique run ids while preserving the stable session', async () => {
  const received = [];
  const ids = ['generated-turn-1', 'generated-turn-2'];
  const controller = new CodingRunController({
    idFactory: () => ids.shift(),
    runAgentLoop: async (_prompt, opts) => {
      received.push(opts);
      return {
        success: true,
        exitCode: 0,
        output: 'done',
        changedFiles: [],
        log: [],
        usage: { input: 1, output: 1 },
        provider: 'fake',
        model: 'fake-1',
        sessionId: opts.runSessionId,
      };
    },
  });
  const common = {
    session_id: 'stable-chat',
    chatSessionId: 'stable-chat',
    agentSessionId: 'stable-agent',
    cwd: process.cwd(),
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  };

  await controller.runTurn({ ...common, message: 'first turn' });
  await controller.runTurn({ ...common, message: 'second turn' });
  await controller.runTurn({ ...common, message: 'retried logical turn', codingRunId: 'runtime-turn-3' });

  assert.deepEqual(received.map((opts) => opts.runId), [
    'coding-generated-turn-1',
    'coding-generated-turn-2',
    'runtime-turn-3',
  ]);
  assert.deepEqual(received.map((opts) => opts.runSessionId), [
    'stable-chat', 'stable-chat', 'stable-chat',
  ]);
  assert.deepEqual(received.map((opts) => opts.chatSessionId), [
    'stable-chat', 'stable-chat', 'stable-chat',
  ]);
  assert.deepEqual(received.map((opts) => opts.agentSessionId), [
    'stable-agent', 'stable-agent', 'stable-agent',
  ]);
});

test('CodingRunController threads request.resumeContextTokens into the run opts', async () => {
  const received = [];
  const controller = new CodingRunController({
    runAgentLoop: async (_prompt, opts) => {
      received.push(opts);
      return { success: true, exitCode: 0, output: 'done', changedFiles: [], log: [], usage: { input: 1, output: 1 }, provider: 'fake', model: 'fake', sessionId: opts.runSessionId };
    },
  });
  const common = { cwd: process.cwd(), providerFactory: () => ({ type: 'fake' }), headless: true };

  // camelCase (what CTM sends), snake_case (JSON-neutral), absent, and zero.
  await controller.runTurn({ ...common, message: 'a', codingRunId: 'seed-camel', resumeContextTokens: 176000 });
  await controller.runTurn({ ...common, message: 'b', codingRunId: 'seed-snake', resume_context_tokens: 150000 });
  await controller.runTurn({ ...common, message: 'c', codingRunId: 'seed-absent' });
  await controller.runTurn({ ...common, message: 'd', codingRunId: 'seed-zero', resumeContextTokens: 0 });

  assert.deepEqual(received.map((opts) => opts.resumeContextTokens), [
    176000,      // camelCase forwarded
    150000,      // snake_case forwarded
    undefined,   // absent → undefined (Memda falls back to its own seed ladder)
    undefined,   // zero → undefined (never seed the trigger with 0)
  ]);
});

test('CodingRunController dispatches /compact before provider resolution or turn creation', async () => {
  const events = [];
  const appended = [];
  const durableToken = { version: 1, exists: false, device: null, inode: null, size: 0 };
  let providerFactoryCalls = 0;
  const controller = new CodingRunController({
    runAgentLoop: async () => {
      throw new Error('agent loop must not run for /compact');
    },
  });
  const result = await controller.runTurn({
    message: '/compact',
    session_id: 'command-session',
    cwd: process.cwd(),
    interactive: true,
    contextMessages: [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
      { role: 'assistant', content: 'four' },
    ],
    providerFactory() {
      providerFactoryCalls += 1;
      throw new Error('provider must not be resolved for /compact');
    },
    compactionService: {
      async compact() {
        return {
          compacted: true,
          summary: 'Earlier work',
          messages: [
            { role: 'user', content: '[Compaction] earlier context summarized.' },
            { role: 'assistant', content: 'Compaction summary:\nEarlier work' },
          ],
          tokensBeforeCompaction: 100,
          tokensAfterCompaction: 25,
          metadata: { generation: 1 },
        };
      },
    },
    transcript: {
      async captureCompactionSource({ snapshotLive }) {
        return { durableSourceToken: durableToken, snapshot: snapshotLive() };
      },
      async commitCompactionCheckpoint(checkpoint) {
        assert.deepEqual(checkpoint.expectedDurableSourceToken, durableToken);
        if (!checkpoint.validateLive()) return { committed: false, code: 'COMPACTION_SOURCE_CHANGED' };
        appended.push(checkpoint.row);
        checkpoint.applyLive();
        return { committed: true };
      },
    },
  }, { onEvent: (event) => events.push(event) });

  assert.equal(result.ok, true);
  assert.match(result.reply, /Compacted the conversation/);
  assert.equal(providerFactoryCalls, 0);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].partType, 'compaction');
  assert.equal(events.some((event) => event.type === 'coding_run_started'), false);
  assert.equal(events.some((event) => event.type === 'context_snapshot'), false);
});

test('CodingRunController handles /help and unknown slash commands without starting an agent turn', async () => {
  let runs = 0;
  const controller = new CodingRunController({
    runAgentLoop: async () => {
      runs += 1;
      throw new Error('agent loop must not run for commands');
    },
  });

  const help = await controller.runTurn({ message: '/help', cwd: process.cwd() });
  const unknown = await controller.runTurn({ message: '/notacommand', cwd: process.cwd() });

  assert.match(help.reply, /\/compact/);
  assert.match(unknown.reply, /Unknown coding command/i);
  assert.match(unknown.reply, /\/help/);
  assert.equal(runs, 0);
});

test('deriveCodingOutcome trusts a delivered answer with no diff (no post-hoc blocked status)', () => {
  // Codex-aligned trust model: the outcome layer never post-hoc fails a change request
  // that ended without a diff. There is no mid-loop "go execute" nudge any more — if the
  // model answered, that's the turn. A delivered answer is a success here.
  const outcome = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'I fixed it in router.js.',
    changedFiles: [],
    log: [],
  }, { prompt: 'fix the bug' });

  assert.equal(outcome.status, 'read_only_answer');
  assert.equal(outcome.success, true);
  assert.equal(outcome.reason, 'answer_delivered');
});

test('deriveCodingOutcome allows explicit read-only diagnostic answers', () => {
  const outcome = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'The issue is in the router.',
    changedFiles: [],
    log: [],
  }, { prompt: 'why did this fail? discuss first' });

  assert.equal(outcome.status, 'read_only_answer');
  assert.equal(outcome.success, true);
});

test('deriveCodingOutcome does not wrap conversational summary updates as failed coding tasks', () => {
  const outcome = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'Updated summary: Jordan Example is JE.',
    changedFiles: [],
    log: [],
  }, { prompt: 'JE is Jordan Example, refine your search and update your summary above' });

  assert.equal(outcome.status, 'read_only_answer');
  assert.equal(outcome.success, true);
  assert.equal(outcome.reason, 'answer_delivered');
});

test('deriveCodingOutcome does not wrap people-search continuation as a failed coding task', () => {
  const outcome = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'Updated summary: Riley Placeholder is RP.',
    changedFiles: [],
    log: [],
  }, { prompt: 'RP is Riley Placeholder, refine your search and update your summary above' });

  assert.equal(outcome.status, 'read_only_answer');
  assert.equal(outcome.success, true);
  assert.equal(outcome.reason, 'answer_delivered');
});

test('deriveCodingOutcome fails read-only runs that never deliver a final answer', () => {
  const result = {
    success: true,
    exitCode: 0,
    output: 'I will refine the search.',
    changedFiles: [],
    finalAnswerDelivered: false,
    log: [{
      turn: 0,
      content: 'I will refine the search.',
      toolCalls: [{ name: 'mcp__memda__search_memories', input: { query: 'JE Jordan Example' } }],
      toolResults: [{ name: 'mcp__memda__search_memories', ok: true, result: { matches: [] } }],
    }],
  };
  const outcome = deriveCodingOutcome(result, {
    prompt: 'JE is Jordan Example, refine your search and update your summary above',
  });

  assert.equal(hasDeliveredFinalAnswer(result), false);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.reason, 'agent_finished_without_answer');
});

test('deriveCodingOutcome (interactive) never blocks a change-word turn with no diff', () => {
  const outcome = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: "Here's a draft email about the vendor outage.",
    changedFiles: [],
    log: [],
  }, {
    prompt: 'this is an email response, keep it light: drafting a reply to the vendor about the outage',
    interactive: true,
  });

  assert.equal(outcome.status, 'read_only_answer');
  assert.equal(outcome.success, true);
  assert.equal(outcome.reason, 'answer_delivered');
});

test('deriveCodingOutcome (interactive) reports completed_with_changes when files changed', () => {
  const outcome = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'Edited app.js.',
    changedFiles: ['app.js'],
    log: [],
  }, { prompt: 'fix app.js', interactive: true });

  assert.equal(outcome.status, 'completed_with_changes');
  assert.equal(outcome.success, true);
});

test('deriveCodingOutcome (interactive) still fails an empty turn that delivered no answer', () => {
  const outcome = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'I will refine the search.',
    changedFiles: [],
    finalAnswerDelivered: false,
    log: [],
  }, { prompt: 'build the summary', interactive: true });

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.reason, 'agent_finished_without_answer');
});

test('deriveCodingOutcome default (non-interactive) behaves like interactive — trusts the answer', () => {
  // Trust model: non-interactive no longer differs from interactive; a delivered
  // answer is a success regardless of whether files changed.
  const outcome = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'Done — edited app.js.',
    changedFiles: [],
    log: [],
  }, { prompt: 'fix the bug' }); // interactive omitted → defaults false

  assert.equal(outcome.status, 'read_only_answer');
  assert.equal(outcome.success, true);
  assert.equal(outcome.reason, 'answer_delivered');
});

test('CodingRunController forwards transcript ownership to the runtime loop', async () => {
  let receivedOpts = null;
  const controller = new CodingRunController({
    runAgentLoop: async (_prompt, opts) => {
      receivedOpts = opts;
      return {
        success: true,
        exitCode: 0,
        output: 'Answer.',
        changedFiles: [],
        log: [],
        usage: {},
        provider: 'fake',
        model: 'fake-1',
        sessionId: 'run-owned',
      };
    },
    idFactory: () => 'run-owned',
  });

  await controller.runTurn({
    message: 'why did this happen?',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
    transcriptMessageOwner: 'ctm',
    externalTranscriptMessages: true,
  });

  assert.equal(receivedOpts.transcriptMessageOwner, 'ctm');
  assert.equal(receivedOpts.externalTranscriptMessages, true);
  // No intent classifier any more — the runtime loop is no longer handed a codingIntent.
  assert.equal(receivedOpts.codingIntent, undefined);
});

test('CodingRunController validates and forwards current-turn attachments', async () => {
  let receivedOpts = null;
  const events = [];
  const controller = new CodingRunController({
    runAgentLoop: async (_prompt, opts) => {
      receivedOpts = opts;
      return {
        success: true,
        exitCode: 0,
        output: 'I can see the image.',
        changedFiles: [],
        log: [],
        usage: {},
        provider: 'fake',
        model: 'fake-1',
        sessionId: 'run-with-image',
      };
    },
    idFactory: () => 'run-with-image',
  });

  await controller.runTurn({
    message: '[Image #1] fix the cut-off image',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
    attachments: [{ type: 'image', name: 'shot.png', data: TINY_PNG_DATA_URL }],
  }, {
    onEvent: (event) => events.push(event),
  });

  assert.equal(receivedOpts.attachments.length, 1);
  assert.equal(receivedOpts.attachments[0].type, 'image');
  assert.equal(receivedOpts.attachments[0].mediaType, 'image/png');
  assert.equal(receivedOpts.attachments[0].base64, TINY_PNG_B64);
  assert.equal(events.find((event) => event.type === 'coding_run_started')?.attachmentCount, 1);
});

test('CodingRunController trusts a delivered answer with no artifact evidence instead of blocking (retired "every turn must change a file" behavior)', async () => {
  // ordinary-finalization-adapter.js's `answerOnlyRun` guard (see its own
  // comment) deliberately retired blocking a change-word prompt that ended
  // with a delivered answer and no diff — this test previously asserted the
  // OLD blocked/success:false shape, which no longer matches the codebase's
  // intended (and already-shipped) behavior; see the sibling unit coverage
  // in `deriveCodingOutcome (interactive) never blocks a change-word turn
  // with no diff` above, which already exercises the same trust model at
  // the lower layer.
  const events = [];
  const controller = new CodingRunController({
    runAgentLoop: async () => ({
      success: true,
      exitCode: 0,
      output: 'All done.',
      changedFiles: [],
      log: [],
      usage: { input: 1, output: 1 },
      provider: 'fake',
      model: 'fake-1',
      sessionId: 'run-1',
    }),
    idFactory: () => 'run-1',
    now: (() => {
      let t = 1000;
      return () => (t += 10);
    })(),
  });

  const result = await controller.runTurn({
    message: 'implement the feature',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  }, { onEvent: (event) => events.push(event) });

  assert.equal(result.success, true);
  assert.equal(result.completion.status, 'read_only_answer');
  assert.equal(result.finalizationResult.verdict, 'committed');
  assert.deepEqual(result.finalizationResult.remainingWork, []);
  assert.equal(result.reply, 'All done.');
  assert.equal(events[0].type, 'coding_run_started');
  assert.ok(events.some((e) => e.type === 'coding_outcome'), 'emits coding_outcome');
  // A deterministic coding_summary is emitted last (status + changed files + URLs).
  const summary = events.at(-1);
  assert.equal(summary.type, 'coding_summary');
  assert.equal(summary.status, 'read_only_answer');
  assert.deepEqual(summary.changedFiles, []);
});

test('CodingRunController preserves the reply but blocks a delivered review answer backed by a failed read', async () => {
  const run = (toolResult, runId) => new CodingRunController({
    runAgentLoop: async () => ({
      success: true,
      exitCode: 0,
      output: 'README says the feature is disabled.',
      changedFiles: [],
      log: [{
        toolCalls: [{ id: 'read-1', name: 'read_file', input: { file_path: 'README.md' } }],
        toolResults: [toolResult],
      }],
      usage: { input: 1, output: 1 },
      provider: 'fake',
      model: 'fake-1',
      sessionId: runId,
    }),
    idFactory: () => runId,
  });
  const request = (controller) => controller.runTurn({
    message: 'Read README.md and report whether the feature is enabled.',
    mode: 'review',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  });

  const failed = await request(run({ toolCallId: 'read-1', name: 'read_file', ok: false }, 'failed-read'));
  assert.equal(failed.success, false);
  assert.equal(failed.completion.status, 'blocked');
  assert.equal(failed.finalizationResult.verdict, 'blocked');
  assert.equal(failed.finalizationResult.evidenceRefs.length, 0);
  assert.equal(failed.reply, 'README says the feature is disabled.');

  const succeeded = await request(run({ toolCallId: 'read-1', name: 'read_file', ok: true }, 'successful-read'));
  assert.equal(succeeded.success, true);
  assert.equal(succeeded.completion.status, 'read_only_answer');
  assert.equal(succeeded.finalizationResult.verdict, 'committed');
  assert.equal(succeeded.reply, 'README says the feature is disabled.');
});

test('CodingRunController reports a read-only follow-up that used tools but produced no answer', async () => {
  const controller = new CodingRunController({
    runAgentLoop: async () => ({
      success: true,
      exitCode: 0,
      output: 'I will refine the search.',
      changedFiles: [],
      finalAnswerDelivered: false,
      log: [{
        turn: 0,
        content: 'I will refine the search.',
        toolCalls: [{ name: 'mcp__memda__search_memories', input: { query: 'JE Jordan Example' } }],
        toolResults: [{ name: 'mcp__memda__search_memories', ok: true, result: { matches: [] } }],
      }],
      usage: { input: 1, output: 1 },
      provider: 'fake',
      model: 'fake-1',
      sessionId: 'run-no-answer',
    }),
    idFactory: () => 'run-no-answer',
  });

  const result = await controller.runTurn({
    message: 'JE is Jordan Example, refine your search and update your summary above',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
    headless: true,
  });

  assert.equal(result.success, false);
  assert.equal(result.completion.status, 'failed');
  assert.equal(result.completion.reason, 'agent_finished_without_answer');
  assert.match(result.reply, /did not produce a final answer/);
});

test('CodingRunController reports completed_with_changes when files changed', async () => {
  const controller = new CodingRunController({
    runAgentLoop: async () => ({
      success: true,
      exitCode: 0,
      output: 'Updated app.js.',
      changedFiles: ['app.js'],
      log: [],
      usage: { input: 1, output: 1 },
      provider: 'fake',
      model: 'fake-1',
      sessionId: 'run-2',
    }),
    idFactory: () => 'run-2',
  });

  const result = await controller.runTurn({
    message: 'fix app.js',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
  });

  assert.equal(result.success, true);
  assert.equal(result.completion.status, 'completed_with_changes');
  assert.deepEqual(result.changedFiles, ['app.js']);
});

test('CodingRunController interactive mutation keeps the model answer and trusts it as a read-only answer (retired blocking behavior)', async () => {
  // See the non-interactive sibling above: ordinary-finalization-adapter.js's
  // answerOnlyRun guard already retired blocking here — updated to match.
  const controller = new CodingRunController({
    runAgentLoop: async () => ({
      success: true,
      exitCode: 0,
      output: 'All done.',
      changedFiles: [],
      log: [],
      usage: { input: 1, output: 1 },
      provider: 'fake',
      model: 'fake-1',
      sessionId: 'run-i1',
    }),
    idFactory: () => 'run-i1',
  });

  const result = await controller.runTurn({
    message: 'implement the feature', // change-word, but interactive (no headless flag)
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
  });

  assert.equal(result.success, true);
  assert.equal(result.completion.status, 'read_only_answer');
  assert.equal(result.finalizationResult.verdict, 'committed');
  assert.equal(result.reply, 'All done.');
  assert.doesNotMatch(result.reply, /did not make code changes/);
});

test('CodingRunController (interactive) does not block a read-only answer prompt', async () => {
  const draft = "Here's a draft: the release is on track and the remaining items are small.";
  const controller = new CodingRunController({
    runAgentLoop: async () => ({
      success: true,
      exitCode: 0,
      output: draft,
      changedFiles: [],
      log: [],
      usage: { input: 1, output: 1 },
      provider: 'fake',
      model: 'fake-1',
      sessionId: 'run-i2',
    }),
    idFactory: () => 'run-i2',
  });

  const result = await controller.runTurn({
    message: 'example request: keep the summary brief. Two things matter here — '
      + 'an example widget sorter and a sample colour matcher',
    mode: 'summary',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
  });

  assert.equal(result.success, true);
  assert.equal(result.reply, draft);
  assert.doesNotMatch(result.reply, /coding_task_finished_without_changes/);
});

test('CodingRunController (interactive) surfaces a genuinely empty turn honestly', async () => {
  const controller = new CodingRunController({
    runAgentLoop: async () => ({
      success: true,
      exitCode: 0,
      output: '',
      changedFiles: [],
      finalAnswerDelivered: false,
      log: [],
      usage: { input: 1, output: 1 },
      provider: 'fake',
      model: 'fake-1',
      sessionId: 'run-i3',
    }),
    idFactory: () => 'run-i3',
  });

  const result = await controller.runTurn({
    message: 'build the summary',
    cwd: process.cwd(),
    model: 'fake-1',
    providerFactory: () => ({ type: 'fake' }),
  });

  assert.equal(result.success, false);
  assert.equal(result.completion.status, 'failed');
  assert.match(result.reply, /did not produce a final answer/);
  assert.doesNotMatch(result.reply, /did not make code changes/);
});

// resolveCodingProvider must stamp the resolved registry row's
// providerId/providerType onto the bare client it returns — createClient() has no
// id of its own, and without this stamp a later provider failure on this exact path
// (finalize-legacy-exchange.js -> coding-orchestrator.js recordCodingProviderFailure)
// records health with provider_id: '' (see the real DB row test below and
// provider-error.test.js's recordCodingProviderFailure coverage).
test('resolveCodingProvider stamps the resolved registry row id onto the bare client', async () => {
  const brain = require('../brain');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-coding-provider-row-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  try {
    brain.saveSetupProvider({
      id: 'anthropic-portkey-x',
      name: 'Anthropic via Portkey',
      type: 'anthropic',
      apiKeyEncrypted: 'unit-anthropic-key',
      model: 'claude-haiku-4-5-20251001',
    });

    const { providerClient, route } = await resolveCodingProvider({
      model: 'claude-haiku-4-5-20251001',
      provider: 'anthropic',
    });

    assert.equal(route.providerId, 'anthropic-portkey-x');
    assert.equal(providerClient.providerId, 'anthropic-portkey-x');
    assert.equal(providerClient.providerType, 'anthropic');
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failure through the stamped coding-provider client records the real row id, not an empty string', async () => {
  const brain = require('../brain');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-coding-provider-health-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  const healthState = require('../llm/provider-health-state');
  const recorded = [];
  const originalRecord = healthState.recordProviderHealthStatus;
  healthState.recordProviderHealthStatus = (payload) => { recorded.push(payload); };
  try {
    brain.saveSetupProvider({
      id: 'anthropic-portkey-x',
      name: 'Anthropic via Portkey',
      type: 'anthropic',
      apiKeyEncrypted: 'unit-anthropic-key',
      model: 'claude-haiku-4-5-20251001',
    });

    const { providerClient } = await resolveCodingProvider({
      model: 'claude-haiku-4-5-20251001',
      provider: 'anthropic',
    });

    const orchestrator = require('../coding-orchestrator');
    const err = new Error('model not found');
    err.status = 404;
    orchestrator._test.recordCodingProviderFailure(err, {
      provider: providerClient,
      model: 'claude-haiku-4-5-20251001',
      source: 'coding-agent-stream',
    });

    assert.ok(recorded.length >= 1, 'expected a health record call');
    assert.equal(recorded[recorded.length - 1].provider_id, 'anthropic-portkey-x');
  } finally {
    healthState.recordProviderHealthStatus = originalRecord;
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The
// coding side's capacity resolver (resolveCodingContextWindow, exported
// additively under coding-orchestrator.js's _test for exactly this) goes
// through the same one resolver as chat — a model whose only fact is
// 1000000 budgets 1000000 with source 'model-facts'; an unknown model gets
// the resolver's own floor, recorded as 'floor', never a silent 200000
// guess. CompactionService then refuses to construct on anything <= 0.
test('coding compaction budget resolves via model_facts, floors on unknown, and CompactionService rejects a non-positive window', async () => {
  const brain = require('../brain');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-coding-context-window-facts-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  try {
    const { canonicalModelFactsId, FLOOR_CONTEXT_WINDOW } = require('../lib/model-facts');
    brain.upsertModelFacts({
      model_id: canonicalModelFactsId('claude-fable-5-1'),
      vendor: 'anthropic',
      context_window: 1000000,
      source: 'seed',
      source_key: 'claude-fable-5-1',
      fetched_at: new Date().toISOString(),
    });

    const orchestrator = require('../coding-orchestrator');
    const known = orchestrator._test.resolveCodingContextWindow(null, 'claude-fable-5-1', { provider: 'anthropic' });
    assert.equal(known.tokens, 1000000);
    assert.equal(known.source, 'model-facts');

    const unknown = orchestrator._test.resolveCodingContextWindow(null, 'totally-unknown-model', { provider: 'anthropic' });
    assert.equal(unknown.tokens, FLOOR_CONTEXT_WINDOW);
    assert.equal(unknown.verified, false);
    assert.equal(unknown.source, 'floor');

    const { CompactionService } = require('../coding/compaction-service');
    assert.throws(() => new CompactionService({ contextWindow: 0 }), /CompactionService requires contextWindow > 0/);
    assert.throws(() => new CompactionService({}), /CompactionService requires contextWindow > 0/);
    const svc = new CompactionService({ contextWindow: known.tokens, contextWindowSource: known.source });
    assert.equal(svc.contextWindow, 1000000);
    assert.equal(svc.contextWindowSource, 'model-facts');
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A throw BEFORE any model call — e.g. provider
// resolution failing after turn.accepted — is folded into the same
// try/catch/finally that finalizes the turn ledger, so the brain turn_snapshots
// row is never left 'running' and activeRuns/inputQueues never leak.
test('a pre-model failure (provider resolution throws before any model call) still finalizes the turn ledger as failed, and clears activeRuns/inputQueues', async () => {
  const appended = [];
  const brainOwnerClient = {
    appendTurnLedgerEvent: async (event) => {
      const stored = { ...event, eventId: `evt-${appended.length + 1}` };
      appended.push(stored);
      return { event: stored, snapshot: null };
    },
  };
  const activeRuns = new Set();
  const inputQueues = new Map();
  const controller = new CodingRunController({
    runAgentLoop: async () => {
      throw new Error('runAgentLoop must not be invoked when provider resolution fails');
    },
    brainOwnerClient,
    activeRuns,
    inputQueues,
  });

  const boom = new Error('provider factory exploded before any model call');
  const codingRunId = 'pre-model-failure-1';

  await assert.rejects(
    controller.runTurn({
      message: 'fix the bug',
      codingRunId,
      currentMessageId: codingRunId,
      cwd: process.cwd(),
      providerFactory: () => { throw boom; },
      headless: true,
    }),
    (error) => error === boom,
  );

  assert.equal(activeRuns.has(codingRunId), false, 'activeRuns must not leak the run id after a pre-model failure');
  assert.equal(inputQueues.has(codingRunId), false, 'inputQueues must not leak the run id after a pre-model failure');

  const failedEvent = appended.find((event) => event.type === 'turn.failed');
  assert.ok(
    failedEvent,
    'expected a turn.failed ledger event — meaning finalizeFailed ran — instead of leaving the ledger running forever',
  );
  assert.equal(failedEvent.payload.reason, 'agent_runtime_failed');
  assert.match(failedEvent.payload.failureDetail, /provider factory exploded before any model call/);

  const acceptedEvent = appended.find((event) => event.type === 'turn.accepted');
  assert.ok(acceptedEvent, 'sanity: the ledger did start the turn before the failure');
});

// --- stopped_early completion-audit / deadline -> blocked ---
const stopped = (over = {}) => ({
  status: 'stopped_early',
  exitCode: 2,
  success: false,
  changedFiles: ['a.js'],
  externalActionLedger: { actions: [] },
  finalization: { gates: [{ name: 'completion_audit', pass: true, notApplicable: false }] },
  output: 'ran to the completion audit',
  finalAnswerAuthor: 'model',
  stoppedEarly: { reason: 'completion_audit' },
  ...over,
});

test('deriveCodingOutcome: stopped_early completion_audit exit 2 is blocked, files/answerTruth/verified fields carried', () => {
  const out = deriveCodingOutcome(stopped());
  assert.equal(out.status, 'blocked');
  assert.equal(out.success, false);
  assert.equal(out.reason, 'completion_audit');
  assert.deepEqual(out.changedFiles, ['a.js']);
  assert.equal(out.verified, true);
  assert.equal(out.verifiedState, 'verified');
  assert.equal(out.hasAnswer, true);
  assert.equal(out.finalAnswerAuthor, 'model');
  assert.deepEqual(out.externalActions, []);
  assert.deepEqual(out.stoppedEarly, { reason: 'completion_audit' });
});

test('deriveCodingOutcome: stopped_early deadline is blocked and preserves files and answer truth', () => {
  const out = deriveCodingOutcome(stopped({ stoppedEarly: { reason: 'deadline' }, changedFiles: ['x/y.js', 'z.js'] }));
  assert.equal(out.status, 'blocked');
  assert.equal(out.success, false);
  assert.equal(out.reason, 'deadline');
  assert.deepEqual(out.changedFiles, ['x/y.js', 'z.js']);
  assert.equal(out.hasAnswer, true);
  assert.equal(out.finalAnswerAuthor, 'model');
});

test('deriveCodingOutcome: verified is false/unverified when completion_audit gate is absent or notApplicable', () => {
  const absent = deriveCodingOutcome(stopped({ finalization: { gates: [] } }));
  assert.equal(absent.status, 'blocked');
  assert.equal(absent.verified, false);
  assert.equal(absent.verifiedState, 'unverified');

  const notApplicable = deriveCodingOutcome(stopped({ finalization: { gates: [{ name: 'completion_audit', pass: true, notApplicable: true }] } }));
  assert.equal(notApplicable.status, 'blocked');
  assert.equal(notApplicable.verified, false);
  assert.equal(notApplicable.verifiedState, 'unverified');
});

test('deriveCodingOutcome: blocked reason falls back to stopReason, then completion_audit', () => {
  const viaStopReason = deriveCodingOutcome(stopped({ stoppedEarly: null, stopReason: 'idle_timeout' }));
  assert.equal(viaStopReason.status, 'blocked');
  assert.equal(viaStopReason.reason, 'idle_timeout');
  assert.equal(viaStopReason.stoppedEarly, null);

  const viaDefault = deriveCodingOutcome(stopped({ stoppedEarly: null }));
  assert.equal(viaDefault.status, 'blocked');
  assert.equal(viaDefault.reason, 'completion_audit');
});

test('deriveCodingOutcome: typed failures on stopped_early exit 2 stay failed', () => {
  const out = [
    stopped({ failureKind: 'internal_error' }),
    stopped({ failureKind: 'remote_provider_invalid' }),
    stopped({ providerError: { kind: 'internal_error', message: 'boom' } }),
  ].map((result) => deriveCodingOutcome(result));
  for (const each of out) {
    assert.equal(each.status, 'failed');
    assert.equal(each.success, false);
  }
  assert.equal(out[0].reason, 'internal_error');
  assert.equal(out[1].reason, 'remote_provider_invalid');
});

test('deriveCodingOutcome: non-stopped status and exit 1 stay failed despite stale stoppedEarly', () => {
  const errored = deriveCodingOutcome(stopped({ status: 'error', exitCode: -1 }));
  assert.equal(errored.status, 'failed');
  assert.equal(errored.success, false);

  const exitOne = deriveCodingOutcome(stopped({ status: 'completed', exitCode: 1 }));
  assert.equal(exitOne.status, 'failed');
  assert.equal(exitOne.success, false);
});

test('deriveCodingOutcome: blocked failureDetail is redacted by the existing sanitizer', () => {
  const secret = 'fixture-bearer-1';
  const out = deriveCodingOutcome(stopped({ output: `request failed: Authorization: Bearer ${secret}\n` }));
  assert.equal(out.status, 'blocked');
  assert.equal(out.failureDetail.includes(secret), false);
  assert.match(out.failureDetail, /redact/i);
});

// The CTM-minted chrome-door
// descriptor must survive the REAL runTurn -> buildCodingAttemptOptions path (the exchange whitelist
// in coding/coding-attempt-options.js) — not just a direct call to the builder. A request without a
// door must carry no door value into the agent loop.
test('CodingRunController carries a request chrome_door onto the attempt options (absent -> no door value)', async () => {
  const received = [];
  const controller = new CodingRunController({
    runAgentLoop: async (_prompt, opts) => {
      received.push(opts);
      return {
        success: true,
        exitCode: 0,
        output: 'Done.',
        changedFiles: [],
        log: [],
        usage: { input: 1, output: 1 },
        provider: 'fake',
        model: 'fake-1',
      };
    },
  });
  const common = { cwd: process.cwd(), model: 'fake-1', providerFactory: () => ({ type: 'fake' }), headless: true };
  const chromeDoor = { token_path: path.join(path.sep, 'data', 'chrome-door', 'tokens', 'sess-door-1') };

  await controller.runTurn({ ...common, codingRunId: 'chrome-door-with', message: 'open a page', chrome_door: chromeDoor });
  await controller.runTurn({ ...common, codingRunId: 'chrome-door-without', message: 'plain turn' });

  assert.deepEqual(received[0].chrome_door, chromeDoor,
    'the descriptor reaches the attempt options built by buildCodingAttemptOptions');
  assert.equal(received[1].chrome_door, undefined,
    'a request without a door carries no chrome_door value (JSON omits it)');
  assert.equal(JSON.stringify(received[1]).includes('chrome_door'), false,
    'the door field is absent from the serialized attempt options');
});
