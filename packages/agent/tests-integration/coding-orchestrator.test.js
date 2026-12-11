'use strict';
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { cloneWorld } = require('../tests/helpers/coding-world');

const {
  getDefaultConfig,
  buildPlanningPrompt,
  parsePlan,
  buildSubtaskPrompt,
  writeCheckpoint,
  readCheckpoint,
  formatReport,
  isTimeoutOnlyOutput,
  maybeCompactCodingContext,
  hasVerificationEvidence,
  subtaskRequiresFileChanges,
  plan,
  execute,
  complete,
  _test,
} = require('../coding-orchestrator');
const {
  checkLocalAssetReferences,
  checkInlineEventHandlers,
} = require('../coding/frontend-verification');
const { CompactionService } = require('../coding/compaction-service');
const { classifyRunArtifacts } = require('../coding/artifact-provenance');

useTempMemdaSessionsDir();

it('falls back conservatively when artifact classification throws', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-artifact-fallback-'));
  try {
    const result = await _test.collectRunArtifactClassification({
      cwd,
      baseline: new Set(),
      successfulEditTargets: new Set(['safe.txt', 'nested/ok.js', '../escape.txt']),
      artifactObservations: [],
      requestedPaths: [],
      classifier() { throw new Error('sensitive classifier failure'); },
    });

    assert.deepEqual(result.artifacts, {
      observedFiles: ['nested/ok.js', 'safe.txt'],
      deliverableFiles: [],
      scratchFiles: [],
      unknownFiles: ['nested/ok.js', 'safe.txt'],
      unresolvedFiles: [],
      conflicts: [],
      version: 1,
      fallback: true,
      errorCode: 'classification_failed',
    });
    assert.deepEqual(result.finalizationFiles, ['nested/ok.js', 'safe.txt']);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it('reads exact untracked Git filenames with spaces and POSIX backslashes', {
  skip: process.platform === 'win32',
}, async () => {
  const world = cloneWorld({ files: { 'server.js': 'module.exports = {};\n' } });
  const cwd = world.dir;
  try {
    fs.writeFileSync(path.join(cwd, 'report with spaces.txt'), 'spaces\n');
    fs.writeFileSync(path.join(cwd, 'literal\\report.js'), 'backslash\n');
    fs.writeFileSync(path.join(cwd, '..\\literal-leading-dotdot.js'), 'literal dotdot\n');

    assert.deepEqual(
      [...await _test.getGitChangedFiles(cwd)].sort(),
      ['..\\literal-leading-dotdot.js', 'literal\\report.js', 'report with spaces.txt'],
    );
  } finally {
    world.cleanup();
  }
});

it('uses only the destination path from NUL-delimited Git rename records', async () => {
  const world = cloneWorld({ files: { 'server.js': 'module.exports = {};\n' } });
  const cwd = world.dir;
  try {
    fs.renameSync(path.join(cwd, 'server.js'), path.join(cwd, 'renamed server.js'));
    execFileSync('git', ['add', '-A'], { env: sanitizedGitEnv(), cwd });

    assert.deepEqual([...await _test.getGitChangedFiles(cwd)], ['renamed server.js']);
  } finally {
    world.cleanup();
  }
});

it('collects declared artifact observations from both execution envelopes without exact duplicates', () => {
  const shared = {
    path: '.memda-tmp/tool-summary.txt',
    intent: 'scratch',
    source: 'tool_managed',
    operation: 'create',
  };
  const result = _test.collectDeclaredArtifactObservations(
    { id: 'call-1' },
    {
      artifacts: [shared, { ...shared, operation: 'modify' }],
      result: { artifacts: [{ ...shared }, {
        path: 'explicit.txt',
        intent: 'deliverable',
        source: 'shell',
        operation: 'create',
        toolCallId: 'declared-call',
      }] },
    },
  );

  assert.deepEqual(result, [
    { ...shared, toolCallId: 'call-1' },
    { ...shared, operation: 'modify', toolCallId: 'call-1' },
    {
      path: 'explicit.txt',
      intent: 'deliverable',
      source: 'shell',
      operation: 'create',
      toolCallId: 'declared-call',
    },
  ]);
});

it('passes declared malformed provenance through for conservative classification', () => {
  const [declared] = _test.collectDeclaredArtifactObservations(
    { id: 'call-2' },
    { artifacts: [{
      path: '.memda-tmp/untrusted.txt',
      intent: 'scratch',
      source: 'untrusted_custom_source',
      operation: 'create',
    }, { path: 'missing-fields.txt', intent: 'scratch' }] },
  );

  assert.deepEqual(declared, {
    path: '.memda-tmp/untrusted.txt',
    intent: 'scratch',
    source: 'untrusted_custom_source',
    operation: 'create',
    toolCallId: 'call-2',
  });
  const classified = classifyRunArtifacts({
    cwd: '/workspace/project',
    observations: [declared],
    registeredScratchRoots: ['.memda-tmp'],
  });
  assert.deepEqual(classified.scratchFiles, []);
  assert.deepEqual(classified.unknownFiles, ['.memda-tmp/untrusted.txt']);
});

it('retains incomplete provenance so filesystem evidence stays conservative', () => {
  const [declared] = _test.collectDeclaredArtifactObservations(
    { id: 'call-incomplete' },
    { artifacts: [{
      path: '.memda-tmp/bad.txt',
      intent: 'scratch',
      source: 'tool_managed',
    }] },
  );

  assert.deepEqual(declared, {
    path: '.memda-tmp/bad.txt',
    intent: 'scratch',
    source: 'tool_managed',
    toolCallId: 'call-incomplete',
  });
  const classified = classifyRunArtifacts({
    cwd: '/workspace/project',
    observedFiles: ['.memda-tmp/bad.txt'],
    observations: [declared, {
      path: '.memda-tmp/bad.txt',
      intent: 'unknown',
      source: 'filesystem_scan',
      operation: 'modify',
    }],
    registeredScratchRoots: ['.memda-tmp'],
  });
  assert.deepEqual(classified.scratchFiles, []);
  assert.deepEqual(classified.unknownFiles, ['.memda-tmp/bad.txt']);
});

it('ignores generic descriptors and records without usable paths', () => {
  assert.deepEqual(_test.collectDeclaredArtifactObservations({ id: 'call-generic' }, {
    artifacts: [
      { path: 'generic.bin', kind: 'binary' },
      { path: '', intent: 'scratch' },
      { path: '   ', source: 'tool_managed' },
      { path: 42, operation: 'create' },
      { intent: 'scratch', source: 'tool_managed' },
    ],
  }), []);
});

// Module-level tmpDir — avoids Node 25 node:test hang bug with before/after hooks
// and many nested describe blocks (infinite CPU loop in test scheduler).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-orch-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });

// No outer describe — Node 25 node:test has a hang bug with deeply nested describes

describe('getDefaultConfig', () => {
  it('returns object with all expected keys and correct defaults', () => {
    const cfg = getDefaultConfig();
    assert.equal(cfg.delivery, 'commit');
    assert.equal(cfg.max_retries, 3);
    assert.equal(cfg.max_subtasks, 15);
    assert.equal(cfg.guardrail_threshold, 10);
    assert.equal(cfg.subtask_timeout_ms, 300000);
    assert.equal(cfg.subtask_budget_usd, 0.50);
    assert.equal(cfg.planner_timeout_ms, null);
    assert.equal(cfg.planner_explore, 'auto');
    assert.equal(cfg.planner_explore_turns, 2);
    assert.equal(cfg.planner_explore_timeout_ms, 60000);
    assert.equal(cfg.planner_explore_max_findings, 8);
    assert.equal(cfg.planner_thinking, 'disabled');
    assert.equal(cfg.planner_max_tokens, 4096);
    assert.equal(cfg.planner_temperature, 0);
    assert.equal(cfg.total_budget_usd, 5.00);
    assert.equal(cfg.test_command, 'auto');
    assert.equal(cfg.review, true);
    assert.equal(cfg.agent_runner, 'claude-code');
    });

  it('returns a new object each time', () => {
    const a = getDefaultConfig();
    const b = getDefaultConfig();
    assert.notStrictEqual(a, b);
    });
  });

describe('buildPlanningPrompt', () => {
  it('includes request text', () => {
    const prompt = buildPlanningPrompt('Add user authentication', {
      claudeMd: '# Rules',
      fileTree: 'src/\nsrc/index.js',
      gitLog: 'abc123 initial commit',
      relevantFiles: { 'src/index.js': 'console.log("hi")' },
      brainMemories: [{ content: 'User prefers TypeScript' }],
      mcpResults: [{ tool: 'search', result: 'spec doc' }],
      testCommand: 'npm test',
    });
    assert.ok(prompt.includes('Add user authentication'));
    });

  it('includes CLAUDE.md conventions section', () => {
    const prompt = buildPlanningPrompt('Fix bug', {
      claudeMd: '# My Conventions\nUse strict mode.',
      fileTree: '',
      gitLog: '',
      relevantFiles: {},
      brainMemories: [],
      mcpResults: [],
      testCommand: null,
    });
    assert.ok(prompt.includes('My Conventions'));
    });

  it('includes file tree section', () => {
    const prompt = buildPlanningPrompt('Fix bug', {
      claudeMd: '',
      fileTree: 'src/\nsrc/app.js',
      gitLog: '',
      relevantFiles: {},
      brainMemories: [],
      mcpResults: [],
      testCommand: null,
    });
    assert.ok(prompt.includes('src/app.js'));
    });

  it('includes JSON output instruction', () => {
    const prompt = buildPlanningPrompt('Fix bug', {
      claudeMd: '',
      fileTree: '',
      gitLog: '',
      relevantFiles: {},
      brainMemories: [],
      mcpResults: [],
      testCommand: null,
    });
    assert.ok(prompt.includes('subtasks'));
    assert.ok(prompt.includes('JSON'));
    });

  it('includes recent commits when present', () => {
    const prompt = buildPlanningPrompt('Fix bug', {
      claudeMd: '',
      fileTree: '',
      gitLog: 'abc123 feat: added login\ndef456 fix: typo',
      relevantFiles: {},
      brainMemories: [],
      mcpResults: [],
      testCommand: null,
    });
    assert.ok(prompt.includes('abc123 feat: added login'));
    });

  it('includes test command when present', () => {
    const prompt = buildPlanningPrompt('Fix bug', {
      claudeMd: '',
      fileTree: '',
      gitLog: '',
      relevantFiles: {},
      brainMemories: [],
      mcpResults: [],
      testCommand: 'npm test',
    });
    assert.ok(prompt.includes('npm test'));
    });

  it('respects options for max_subtasks', () => {
    const prompt = buildPlanningPrompt('Fix bug', {
      claudeMd: '',
      fileTree: '',
      gitLog: '',
      relevantFiles: {},
      brainMemories: [],
      mcpResults: [],
      testCommand: null,
    }, { max_subtasks: 5 });
    assert.ok(prompt.includes('5'));
  });

  it('includes bounded planner exploration notes when present', () => {
    const prompt = buildPlanningPrompt('Fix bug', {
      claudeMd: '',
      fileTree: '',
      gitLog: '',
      relevantFiles: {},
      brainMemories: [],
      mcpResults: [],
      testCommand: null,
      plannerNotes: '- Relevant files or symbols: app.js handles the failing route.',
    });
    assert.match(prompt, /Planner Exploration Notes/);
    assert.match(prompt, /app\.js handles the failing route/);
    assert.match(prompt, /no tool access/i);
  });

  it('tells planner to preserve explicit verification tool requirements', () => {
    const prompt = buildPlanningPrompt('Call browser_screenshot at desktop and mobile viewports', {
      claudeMd: '',
      fileTree: '',
      gitLog: '',
      relevantFiles: {},
      brainMemories: [],
      mcpResults: [],
      testCommand: null,
    });
    assert.match(prompt, /Preserve explicit verification\/tool requirements/);
    assert.match(prompt, /tool names and key arguments/);
  });
});

describe('plan', () => {
  it('uses a no-tool JSON planner instead of a coding-agent tool loop', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-plan-no-tools-'));
    let captured = null;
    const provider = {
      type: 'generic-provider',
      async chat(params) {
        captured = params;
        return {
          content: JSON.stringify({
            subtasks: [{ title: 'Build page', prompt: 'Create site/index.html and verify it exists.' }],
            branch_name: 'feat/page',
            estimated_scope: 'small',
          }),
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'generic-provider',
          model: 'generic-planner-model',
          usage: { input: 10, output: 20 },
        };
      },
    };

    try {
      const result = await plan('Build a local website', cwd, {
        provider,
        model: 'generic-planner-model',
        capabilities: { mcpClient: null, skillRunner: null },
        subtask_timeout_ms: 10000,
      });

      assert.equal(result.plan.subtasks.length, 1);
      assert.deepEqual(captured.tools, []);
      assert.equal(captured.temperature, 0);
      assert.equal(captured.thinking, 'disabled');
      assert.match(captured.system, /Return exactly one JSON object/);
      assert.doesNotMatch(captured.system, /Explore first/);
      assert.match(captured.messages[0].content, /no tool access/i);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('can run bounded read-only exploration before no-tool JSON synthesis', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-plan-explore-'));
    const calls = [];
    const provider = {
      type: 'generic-tool-provider',
      async chat(params) {
        calls.push(params);
        if (calls.length === 1) {
          return {
            content: '- Relevant files or symbols: app.js owns the failing route.\n- Recommended implementation order: inspect then patch app.js.',
            toolCalls: [],
            stopReason: 'end_turn',
            provider: 'generic-tool-provider',
            model: 'generic-tool-model',
          };
        }
        return {
          content: JSON.stringify({
            subtasks: [{ title: 'Fix route', prompt: 'Update app.js for the failing route, then run npm test.' }],
            branch_name: 'fix/route',
            estimated_scope: 'small',
          }),
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'generic-tool-provider',
          model: 'generic-tool-model',
        };
      },
    };

    try {
      fs.writeFileSync(path.join(cwd, 'app.js'), 'module.exports = {};\n');
      const result = await plan('Fix the failing route in app.js', cwd, {
        provider,
        model: 'generic-tool-model',
        capabilities: { mcpClient: null, skillRunner: null },
        planner_explore: true,
        planner_explore_turns: 2,
        planner_explore_timeout_ms: 10000,
        subtask_timeout_ms: 10000,
      });

      assert.equal(result.plan.subtasks.length, 1);
      assert.equal(calls.length, 2);
      const exploreTools = (calls[0].tools || []).map((tool) => tool.name);
      assert.ok(exploreTools.includes('read_file'));
      assert.ok(exploreTools.includes('grep_files'));
      assert.ok(!exploreTools.includes('run_shell'));
      assert.ok(!exploreTools.includes('write_file'));
      assert.ok(!exploreTools.includes('edit_file'));
      assert.deepEqual(calls[1].tools, []);
      assert.match(calls[0].messages[0].content, /bounded planning-exploration pass/);
      assert.match(calls[1].messages[0].content, /Planner Exploration Notes/);
      assert.match(calls[1].messages[0].content, /app\.js owns the failing route/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('falls back to no-tool synthesis when a provider cannot do tool calls', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-plan-no-tool-provider-'));
    const calls = [];
    const provider = {
      type: 'text-only-provider',
      capabilities: { tools: false },
      async chat(params) {
        calls.push(params);
        return {
          content: JSON.stringify({
            subtasks: [{ title: 'Fix route', prompt: 'Update app.js and verify the route behavior.' }],
            branch_name: 'fix/route',
            estimated_scope: 'small',
          }),
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'text-only-provider',
          model: 'text-only-model',
        };
      },
    };

    try {
      fs.writeFileSync(path.join(cwd, 'app.js'), 'module.exports = {};\n');
      const result = await plan('Fix the failing route in app.js', cwd, {
        provider,
        model: 'text-only-model',
        capabilities: { mcpClient: null, skillRunner: null },
        planner_explore: true,
        planner_explore_turns: 2,
        planner_explore_timeout_ms: 10000,
        subtask_timeout_ms: 10000,
      });

      assert.equal(result.plan.subtasks.length, 1);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].tools, []);
      assert.match(calls[0].messages[0].content, /no tool access/i);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('uses typed provider evidence for planner CLI fallback', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-plan-typed-fallback-'));
    const llmClient = require('../llm/client');
    const agentRunners = require('../agent-runners');
    const originalGetDefaultClient = llmClient.getDefaultClient;
    const originalRunAgentTask = agentRunners.runAgentTask;
    const progress = [];
    let runnerCalls = 0;
    try {
      llmClient.getDefaultClient = () => ({
        type: 'opaque-provider',
        async chat() {
          const error = new Error('opaque provider failure');
          error.providerError = {
            type: 'auth_error',
            rawMessage: 'opaque provider failure',
            userMessage: 'Provider credentials require attention.',
          };
          throw error;
        },
      });
      agentRunners.runAgentTask = async () => {
        runnerCalls++;
        return {
          success: true,
          output: JSON.stringify({
            subtasks: [{ title: 'Fallback task', prompt: 'Implement and verify the requested change.' }],
            branch_name: 'fix/typed-planner-fallback',
            estimated_scope: 'small',
          }),
          stderr: '',
          exitCode: 0,
        };
      };

      const result = await plan('Implement the requested change', cwd, {
        capabilities: { mcpClient: null, skillRunner: null },
        planner_explore: false,
        subtask_timeout_ms: 10000,
        allowCliFallback: true,
        onProgress: (event) => progress.push(event),
        // The planner CLI
        // fallback only fires for a LISTED CLI route.
        brain: {
          getDb: () => ({}),
          getModelRoutingPolicy: () => ({
            policy: { seeded_at: '2026-09-24T00:00:00.000Z' },
            routes: { effective: [{ provider_id: null, provider_type: 'claude-cli', runtime_type: 'claude-cli', enabled: true }] },
          }),
        },
      });

      assert.equal(runnerCalls, 1);
      assert.equal(result.plan.subtasks[0].title, 'Fallback task');
      assert.ok(progress.some((event) => event.type === 'cli_fallback'));
    } finally {
      llmClient.getDefaultClient = originalGetDefaultClient;
      agentRunners.runAgentTask = originalRunAgentTask;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  // No brain, or a
  // list that cannot be read, means the planner never hops to a CLI runner.
  for (const [label, brain] of [
    ['no brain', undefined],
    ['an unreadable stored list', { getDb: () => ({}), getModelRoutingPolicy: () => { throw new Error('policy store unreadable'); } }],
  ]) {
    it(`planner CLI fallback never fires with ${label} (fail closed)`, async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-plan-failclosed-'));
      const llmClient = require('../llm/client');
      const agentRunners = require('../agent-runners');
      const originalGetDefaultClient = llmClient.getDefaultClient;
      const originalRunAgentTask = agentRunners.runAgentTask;
      const progress = [];
      let runnerCalls = 0;
      try {
        llmClient.getDefaultClient = () => ({
          type: 'opaque-provider',
          async chat() {
            const error = new Error('opaque provider failure');
            error.providerError = { type: 'auth_error', rawMessage: 'opaque provider failure', userMessage: 'Provider credentials require attention.' };
            throw error;
          },
        });
        agentRunners.runAgentTask = async () => { runnerCalls++; return { success: true, output: '{}', stderr: '', exitCode: 0 }; };
        await plan('Implement the requested change', cwd, {
          capabilities: { mcpClient: null, skillRunner: null },
          planner_explore: false,
          subtask_timeout_ms: 10000,
          allowCliFallback: true,
          onProgress: (event) => progress.push(event),
          ...(brain ? { brain } : {}),
        }).catch(() => null);
        assert.equal(runnerCalls, 0, 'no listed CLI route (no authority) => the CLI runner is never spawned');
        assert.ok(!progress.some((event) => event.type === 'cli_fallback'));
      } finally {
        llmClient.getDefaultClient = originalGetDefaultClient;
        agentRunners.runAgentTask = originalRunAgentTask;
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    });
  }

  it('recovers from unstructured planner output with a direct implementation subtask', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-plan-recovery-'));
    const progress = [];
    const provider = {
      type: 'unstructured-planner-provider',
      async chat(params) {
        return {
          content: [
            'I found the portfolio source and would improve the hero, gallery, and navigation polish.',
            'Next I will edit index.html, style.css, and main.js, then verify the result.',
          ].join('\n'),
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'unstructured-planner-provider',
          model: params.model,
        };
      },
    };

    try {
      fs.writeFileSync(path.join(cwd, 'index.html'), '<main>Portfolio</main>\n');
      const result = await plan('Improve the portfolio UX and implement the changes', cwd, {
        provider,
        model: 'non-json-planner-model',
        capabilities: { mcpClient: null, skillRunner: null },
        planner_explore: false,
        subtask_timeout_ms: 10000,
        onProgress: (evt) => progress.push(evt),
      });

      assert.equal(result.plan.subtasks.length, 1);
      assert.equal(result.plan.planning_recovery.strategy, 'single_build_subtask');
      assert.match(result.plan.subtasks[0].title, /Implement request directly/);
      assert.match(result.plan.subtasks[0].prompt, /Do not stop at analysis/);
      assert.match(result.plan.subtasks[0].prompt, /Improve the portfolio UX/);
      assert.ok(progress.some((evt) => evt.type === 'planning_recovery'));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not recover planner output that asks for missing project information', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-plan-clarify-'));
    const provider = {
      type: 'clarifying-planner-provider',
      async chat() {
        return {
          content: 'Which project path should I modify? Please provide the directory.',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'clarifying-planner-provider',
          model: 'clarifying-model',
        };
      },
    };

    try {
      await assert.rejects(
        () => plan('Build the requested app', cwd, {
          provider,
          model: 'clarifying-model',
          capabilities: { mcpClient: null, skillRunner: null },
          planner_explore: false,
          subtask_timeout_ms: 10000,
        }),
        /Failed to parse plan/,
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
  });

describe('isTimeoutOnlyOutput', () => {
  it('matches only timeout sentinel output', () => {
    assert.equal(isTimeoutOnlyOutput('[Timeout reached]'), true);
    assert.equal(isTimeoutOnlyOutput('\n[Timeout reached]\n'), true);
    assert.equal(isTimeoutOnlyOutput('[Timeout reached]\nCreated files'), false);
    assert.equal(isTimeoutOnlyOutput('Done'), false);
  });
});

describe('compaction keys off real provider occupancy', () => {
  function recordingService() {
    const seen = { prune: [], compact: [] };
    return {
      seen,
      shouldPrune(args) { seen.prune.push(args.usage); return false; },
      prune() { return { pruned: false }; },
      shouldCompact(args) { seen.compact.push(args.usage); return false; },
    };
  }

  it('forwards actualInputTokens to shouldPrune/shouldCompact as usage.input', async () => {
    const svc = recordingService();
    const messages = [
      { role: 'user', content: 'where is the latest html file?' },
      { role: 'assistant', content: 'It is /repo/index.html' },
    ];
    await maybeCompactCodingContext({
      messages,
      compactionService: svc,
      systemPrompt: 'sys',
      actualInputTokens: 234800,
    });
    assert.deepEqual(svc.seen.prune[0], { input: 234800 });
    assert.deepEqual(svc.seen.compact[0], { input: 234800 });
  });

  it('passes null usage through when no real occupancy is available yet (first turn)', async () => {
    const svc = recordingService();
    const messages = [
      { role: 'user', content: 'do the thing' },
      { role: 'assistant', content: 'ok' },
    ];
    await maybeCompactCodingContext({
      messages,
      compactionService: svc,
      systemPrompt: 'sys',
      actualInputTokens: null,
    });
    assert.equal(svc.seen.prune[0], null);
    assert.equal(svc.seen.compact[0], null);
  });

  it('defaults to preserving the raw tail and re-injects the durable session plan', async () => {
    let compactOptions = null;
    const messages = [
      { role: 'user', content: 'implement everything and /tl-commit' },
      { role: 'assistant', content: 'working' },
    ];
    const svc = {
      observeUsage() {},
      shouldPrune() { return false; },
      shouldCompact() { return true; },
      async compact(inputMessages, options) {
        compactOptions = options;
        return {
          compacted: true,
          messages: inputMessages,
          metadata: { compactionId: 'c1', tail_mode: options.tailMode },
          tokensBeforeCompaction: 100,
          tokensAfterCompaction: 50,
        };
      },
    };

    await maybeCompactCodingContext({
      messages,
      compactionService: svc,
      planSnapshot: [{ content: 'Run tests and /tl-commit', status: 'in_progress' }],
      systemPrompt: [
        '<working_set>Recent instruction: implement everything.</working_set>',
        '<session_plan><item status="in_progress">Run tests and /tl-commit</item></session_plan>',
      ].join('\n'),
      opts: { compactionDurability: 'ephemeral' },
    });

    assert.equal(compactOptions.tailMode, 'preserve');
    assert.deepEqual(compactOptions.planSnapshot, [{ content: 'Run tests and /tl-commit', status: 'in_progress' }]);
    assert.match(compactOptions.grounding, /<working_set>/);
    assert.match(compactOptions.grounding, /<session_plan>/);
  });

  it('keeps prune-first ordering before full summarization', async () => {
    const order = [];
    const messages = [
      { role: 'user', content: 'old request' },
      { role: 'assistant', content: 'old response' },
    ];
    const svc = {
      observeUsage() {},
      shouldPrune() { order.push('should_prune'); return true; },
      prune(input) {
        order.push('prune');
        return { pruned: true, messages: input, prunedBlocks: 1, tokensBefore: 100, tokensAfter: 80 };
      },
      shouldCompact() { order.push('should_compact'); return true; },
      async compact() {
        order.push('compact');
        return { compacted: false, reason: 'no_compactable_head' };
      },
    };

    await maybeCompactCodingContext({ messages, compactionService: svc, opts: { compactionDurability: 'ephemeral' } });
    assert.deepEqual(order, ['should_prune', 'prune', 'should_compact', 'compact']);
  });

  it('rechecks the pruned prompt without stale provider occupancy before full compaction', async () => {
    const compactCalls = [];
    const shouldCompactUsage = [];
    const messages = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'old-read', name: 'read_file', input: { file_path: '/repo/large.js' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old-read', content: 'x'.repeat(30000) }] },
      { role: 'user', content: 'continue' },
    ];
    const svc = new CompactionService({
      contextWindow: 10000,
      threshold: 0.75,
      pruneThreshold: 0.6,
      pruneProtectTokens: 1,
    });
    const originalShouldCompact = svc.shouldCompact.bind(svc);
    svc.shouldCompact = (args) => {
      shouldCompactUsage.push(args.usage);
      return originalShouldCompact(args);
    };
    svc.compact = async (...args) => {
      compactCalls.push(args);
      return { compacted: false, reason: 'unexpected' };
    };

    const result = await maybeCompactCodingContext({
      messages,
      compactionService: svc,
      actualInputTokens: 9000,
    });

    assert.equal(result.pruned, true);
    assert.equal(shouldCompactUsage.length, 1);
    assert.deepEqual(shouldCompactUsage[0], {
      input: Math.max(0, 9000 - Math.max(0, result.tokensBefore - result.tokensAfter)),
    }, 'real occupancy is reduced by measured prune savings rather than discarded');
    assert.equal(compactCalls.length, 0, 'prune brought the current prompt below the full-compaction threshold');
  });

  it('retains high adjusted provider occupancy when prune savings are small', async () => {
    const seen = [];
    let compactCalls = 0;
    const messages = [
      { role: 'user', content: 'image-heavy prompt the text estimate undercounts' },
      { role: 'assistant', content: 'old answer' },
    ];
    const svc = {
      observeUsage() {},
      shouldPrune() { return true; },
      prune(input) {
        return { pruned: true, messages: input, prunedBlocks: 1, tokensBefore: 1000, tokensAfter: 900 };
      },
      shouldCompact(args) {
        seen.push(args.usage);
        return args.usage.input >= 7500;
      },
      async compact() {
        compactCalls += 1;
        return { compacted: false, reason: 'no_compactable_head' };
      },
    };

    await maybeCompactCodingContext({
      messages,
      compactionService: svc,
      actualInputTokens: 18000,
      opts: { compactionDurability: 'ephemeral' },
    });

    assert.deepEqual(seen, [{ input: 17900 }]);
    assert.equal(compactCalls, 1, 'small prune savings must not erase a high provider-measured occupancy');
  });

  it('surfaces a clean insufficient-shrink stop without swapping active messages', async () => {
    const originalMessages = [
      { role: 'user', content: 'large request' },
      { role: 'assistant', content: 'large response' },
    ];
    const messages = structuredClone(originalMessages);
    const progress = [];
    const emitted = [];
    const svc = {
      observeUsage() {},
      shouldPrune() { return false; },
      shouldCompact() { return true; },
      async compact() {
        return {
          compacted: false,
          reason: 'insufficient_shrink',
          code: 'MEMDA_COMPACTION_INSUFFICIENT_SHRINK',
          message: 'Context compaction could not free at least 15% of the model window.',
          messages: structuredClone(originalMessages),
          tokensBeforeCompaction: 9000,
          tokensAfterCompaction: 8500,
        };
      },
    };
    const result = await maybeCompactCodingContext({
      messages,
      compactionService: svc,
      emitProgress(event) { progress.push(event); },
      events: { emit(name, detail) { emitted.push({ name, detail }); } },
      opts: { compactionDurability: 'ephemeral' },
    });

    assert.equal(result.code, 'MEMDA_COMPACTION_INSUFFICIENT_SHRINK');
    assert.deepEqual(messages, originalMessages);
    assert.match(progress.at(-1).message, /could not free at least 15%/i);
    assert.equal(emitted.at(-1).name, 'context.compaction_aborted');
  });

  it('seeds usage.input from opts.resumeContextTokens on resume (actualInputTokens=null) instead of trusting the estimate alone', async () => {
    // Simulates a resumed session: lastTurnRawUsage is null (no real
    // provider occupancy yet) so actualInputTokens is null, but CTM has a
    // persisted usage snapshot from before the restart. This
    // must be used to seed usage.input — proving compaction can fire on
    // turn 0 of a resume BEFORE the first new model call, instead of
    // waiting for the chars/4 estimate (which may undercount).
    const svc = recordingService();
    const messages = [
      { role: 'user', content: 'implement the login flow' }, // week-old resumed history
      { role: 'assistant', content: 'done — implemented and tested' },
      { role: 'user', content: 'what are these tabs?' }, // small, unrelated new question
    ];
    await maybeCompactCodingContext({
      messages,
      compactionService: svc,
      systemPrompt: 'sys',
      actualInputTokens: null,
      opts: { resumeContextTokens: 176000 },
    });
    assert.deepEqual(svc.seen.prune[0], { input: 176000 });
    assert.deepEqual(svc.seen.compact[0], { input: 176000 });
  });

  it('degrades to the chars/4 estimate (flagged) when no persisted snapshot or provider count is available', async () => {
    const svc = recordingService();
    const degraded = [];
    const messages = [
      { role: 'user', content: 'x'.repeat(4000) },
      { role: 'assistant', content: 'ok' },
    ];
    await maybeCompactCodingContext({
      messages,
      compactionService: svc,
      systemPrompt: 'sys',
      actualInputTokens: null,
      events: { emit(name, detail) { if (name === 'context.trigger_degraded_estimate') degraded.push(detail); } },
    });
    // No independent real number was available, so usage stays null — the
    // SAME behavior shouldCompact/shouldPrune would get anyway internally
    // (_measuredTokens falls back to the estimate) — but it must be flagged
    // as degraded rather than silently trusted.
    assert.equal(svc.seen.prune[0], null);
    assert.equal(svc.seen.compact[0], null);
    assert.equal(degraded.length, 1);
    assert.ok(degraded[0].estimatedTokens > 0);
  });

  it('separates review-only subtasks from review-and-improve subtasks', () => {
    assert.equal(subtaskRequiresFileChanges({ title: 'Review UX', prompt: 'Audit the site and list issues' }), false);
    assert.equal(subtaskRequiresFileChanges({ title: 'Review and improve UX', prompt: 'Review the website and improve the UX' }), true);
  });

  it('treats screenshot/self-critique subtasks as conditional (no required file changes)', () => {
    // The planner often emits a final "Screenshot, self-critique, and fix
    // visual issues" subtask. The "fix" is conditional on what the
    // screenshot reveals — a clean pass that writes no files is the GOOD
    // outcome and must not be classified as a failed implementation task.
    assert.equal(subtaskRequiresFileChanges({
      title: 'Screenshot, self-critique, and fix visual issues',
      prompt: 'Take desktop + mobile screenshots, self-critique against the brief, fix any issues found',
    }), false);
    assert.equal(subtaskRequiresFileChanges({
      title: 'Screenshot and verify',
      prompt: 'Take a screenshot and verify the page renders',
    }), false);
    assert.equal(subtaskRequiresFileChanges({
      title: 'Visual review of the rendered page',
      prompt: 'Review the page visually for issues',
    }), false);
    // Counter-cases: the verification keyword appears mid-title or as
    // context — the primary verb is an edit, so file changes ARE required.
    assert.equal(subtaskRequiresFileChanges({
      title: 'Fix visual issues found in screenshot',
      prompt: 'Apply the fixes identified during the screenshot review',
    }), true);
    assert.equal(subtaskRequiresFileChanges({
      title: 'Verify the build works',
      prompt: 'Build the project and check that it compiles',
    }), true);
  });
});

describe('parsePlan', () => {
  it('parses valid plan JSON from text', () => {
    const output = `Here is the plan:
\`\`\`json
{
  "subtasks": [
    { "title": "Create auth module", "prompt": "Create src/auth.js with login/logout" },
    { "title": "Add tests", "prompt": "Write tests for auth module" }
  ],
  "branch_name": "feat/auth",
  "estimated_scope": "medium"
}
\`\`\`
That's the plan.`;
    const plan = parsePlan(output);
    assert.equal(plan.subtasks.length, 2);
    assert.equal(plan.subtasks[0].title, 'Create auth module');
    assert.equal(plan.branch_name, 'feat/auth');
    assert.equal(plan.estimated_scope, 'medium');
    });

  it('parses plan without code fences', () => {
    const output = `{"subtasks": [{"title": "Fix bug", "prompt": "Fix the null check"}], "branch_name": "fix/null", "estimated_scope": "small"}`;
    const plan = parsePlan(output);
    assert.equal(plan.subtasks.length, 1);
    assert.equal(plan.branch_name, 'fix/null');
    });

  it('throws on output with no JSON', () => {
    assert.throws(() => parsePlan('No JSON here at all'), /Failed to parse plan/);
    });

  it('throws on empty subtasks array', () => {
    assert.throws(
      () => parsePlan('{"subtasks": [], "branch_name": "x"}'),
      /Failed to parse plan/,
    );
    });

  it('throws on missing subtasks key', () => {
    assert.throws(
      () => parsePlan('{"branch_name": "x", "tasks": []}'),
      /Failed to parse plan/,
    );
    });

  it('throws on empty input', () => {
    assert.throws(() => parsePlan(''), /Failed to parse plan/);
    });
  });

describe('buildSubtaskPrompt', () => {
  it('includes subtask title and prompt', () => {
    const prompt = buildSubtaskPrompt(
      { title: 'Create auth module', prompt: 'Build src/auth.js' },
      'Previous step created src/utils.js',
      '# Rules\nUse strict.',
    );
    assert.ok(prompt.includes('Create auth module'));
    assert.ok(prompt.includes('Build src/auth.js'));
    });

  it('includes cumulative context', () => {
    const prompt = buildSubtaskPrompt(
      { title: 'Step 2', prompt: 'Do something' },
      'Step 1 created foo.js and bar.js',
      '',
    );
    assert.ok(prompt.includes('Step 1 created foo.js and bar.js'));
    });

  it('includes CLAUDE.md conventions', () => {
    const prompt = buildSubtaskPrompt(
      { title: 'Step 1', prompt: 'Do something' },
      '',
      '# Conventions\nAlways use ESM imports.',
    );
    assert.ok(prompt.includes('Always use ESM imports'));
    });

  it('handles empty cumulative context', () => {
    const prompt = buildSubtaskPrompt(
      { title: 'Step 1', prompt: 'First task' },
      '',
      '# Rules',
    );
    assert.ok(prompt.includes('First task'));
    });
  });

describe('writeCheckpoint / readCheckpoint', () => {
  it('round-trips state through file', async () => {
    const filePath = path.join(tmpDir, 'checkpoint.json');
    const state = {
      plan: { subtasks: [{ title: 'A' }] },
      completed: 1,
      session_ids: ['abc-123'],
      budget_used: 0.50,
    };
    await writeCheckpoint(filePath, state);
    const loaded = await readCheckpoint(filePath);
    assert.deepStrictEqual(loaded, state);
    });

  it('overwrites existing checkpoint', async () => {
    const filePath = path.join(tmpDir, 'checkpoint2.json');
    await writeCheckpoint(filePath, { step: 1 });
    await writeCheckpoint(filePath, { step: 2 });
    const loaded = await readCheckpoint(filePath);
    assert.equal(loaded.step, 2);
    });

  it('readCheckpoint throws on missing file', async () => {
    await assert.rejects(readCheckpoint(path.join(tmpDir, 'nonexistent.json')));
    });
  });

describe('formatReport', () => {
  it('formats report with status, branch, commit', () => {
    const text = formatReport({
      success: true,
      branch: 'feat/auth',
      commit: 'abc1234',
      concerns: [],
    });
    assert.ok(text.includes('feat/auth'));
    assert.ok(text.includes('abc1234'));
    assert.ok(/success/i.test(text));
    });

  it('formats report with concerns', () => {
    const text = formatReport({
      success: true,
      branch: 'feat/x',
      commit: 'def5678',
      concerns: ['Missing error handling', 'No integration tests'],
    });
    assert.ok(text.includes('Missing error handling'));
    assert.ok(text.includes('No integration tests'));
    });

  it('formats failed report', () => {
    const text = formatReport({
      success: false,
      branch: 'fix/bug',
      commit: null,
      concerns: ['Build failed'],
      error: 'Tests did not pass after 3 retries',
    });
    assert.ok(/fail/i.test(text));
    assert.ok(text.includes('Tests did not pass'));
    });

  it('handles missing optional fields', () => {
    const text = formatReport({ success: true });
    assert.ok(/success/i.test(text));
    assert.ok(typeof text === 'string');
    });
  });

describe('resolveModelId: the coding role decides, not the environment', () => {
  it('returns the role model when none is requested, ignoring MEMDA_MODEL_COMPLEX / MEMDA_MODEL', () => {
    const saved = { m: process.env.MEMDA_MODEL, c: process.env.MEMDA_MODEL_COMPLEX };
    process.env.MEMDA_MODEL = 'env-model-should-lose';
    process.env.MEMDA_MODEL_COMPLEX = 'env-complex-should-lose';
    try {
      const { resolveModelId } = require('../coding-orchestrator')._test;
      // The role model is the stored `coding` row -- model_defaults -> registry ->
      // provider -- never the `memda_provider`/`memda_model` KV pair, which no longer resolves anything.
      const kv = { memda_provider: 'anthropic', memda_model: 'claude-sonnet-4-6' };
      const brain = {
        getKv: (key) => kv[key],
        getModelDefault: (key) => (key === 'coding' ? { model_registry_id: 'anthropic-default:claude-sonnet-4-6' } : null),
        getModelRegistryEntry: (id) => (id === 'anthropic-default:claude-sonnet-4-6'
          ? { id, model_id: 'claude-sonnet-4-6', provider_id: 'anthropic-default', enabled: 1 } : null),
        getModelProvider: (id) => (id === 'anthropic-default' ? { id, type: 'anthropic', enabled: 1 } : null),
      };
      assert.equal(resolveModelId(null, { type: 'anthropic' }, brain), 'claude-sonnet-4-6');
      assert.equal(resolveModelId('explicit-model', { type: 'anthropic' }, brain), 'explicit-model');
      // An openai provider with an anthropic kv default gets an openai model, not a Claude name.
      const crossModel = resolveModelId(null, { type: 'openai' }, brain);
      assert.equal(crossModel, require('../llm/client').getDefaultModelForProvider('openai'));
      assert.doesNotMatch(crossModel, /claude/i);
    } finally {
      if (saved.m === undefined) delete process.env.MEMDA_MODEL; else process.env.MEMDA_MODEL = saved.m;
      if (saved.c === undefined) delete process.env.MEMDA_MODEL_COMPLEX; else process.env.MEMDA_MODEL_COMPLEX = saved.c;
    }
  });
});
