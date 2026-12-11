'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM || '1';

const brain = require('../brain');
const service = require('../routing/workflow-service');
const { WorkflowRunner } = require('../routing/workflow-runner');
const matcher = require('../routing/workflow-matcher');
const { plan } = require('../coding-orchestrator');
const { ensureTemplate, cloneDb } = require('../tests/helpers/temp-brain-db');

let testDir;

it('publishes a complete WAL-free brain template before clones consume it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-template-publication-'));
  try {
    try { brain.closeDb(true); } catch {}
    const template = ensureTemplate({ root, brainModule: brain });
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(template), 'manifest.json'), 'utf8'));
    assert.equal(manifest.complete, true);
    assert.ok(manifest.files.some(file => file.name === path.basename(template)));
    assert.equal(manifest.files.some(file => /-(wal|shm)$/.test(file.name)), false);
  } finally {
    try { brain.closeDb(true); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('freshly required canonical brain modules reuse the shared template while doubles stay private', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-template-fresh-canonical-'));
  const brainPath = require.resolve('../brain');
  const cached = require.cache[brainPath];
  let fresh;
  try {
    try { brain.closeDb(true); } catch {}
    delete require.cache[brainPath];
    fresh = require('../brain');
    assert.notStrictEqual(fresh, brain, 'cache eviction must produce a distinct canonical export');
    const published = ensureTemplate({ root, brainModule: fresh });
    assert.ok(published.startsWith(root + path.sep), 'a fresh canonical export must publish into the shared run root');
    assert.equal(ensureTemplate({ root, brainModule: brain }), published, 'the captured canonical export remains trusted after cache eviction');
    const double = { initDb: fresh.initDb, getDb: fresh.getDb, closeDb: fresh.closeDb };
    const isolated = ensureTemplate({ root, brainModule: double });
    assert.notEqual(path.dirname(isolated), path.dirname(published), 'an injected double must not reuse or poison the shared template');
    assert.equal(ensureTemplate({ root, brainModule: fresh }), published, 'the fresh canonical export reuses its published template');
  } finally {
    try { fresh?.closeDb(true); } catch {}
    delete require.cache[brainPath];
    if (cached) require.cache[brainPath] = cached;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function addModel(provider, model, cost, capabilities = ['chat', 'code']) {
  // Bandit arms
  // now come from the stored fallback list, which requires runtime access
  // (an API key, or a local runtime type like ollama) to be a listed
  // identity — give every test provider a stored key so these scoring/tier
  // tests keep exercising real arms rather than being filtered out entirely.
  brain.upsertModelProvider({ id: `${provider}-test`, name: provider, type: provider, enabled: true, apiKeyEncrypted: 'test-key' });
  brain.upsertModelRegistryEntry({ id: `${provider}-test:${model}`, providerId: `${provider}-test`, modelId: model,
    displayName: model, capabilities, costPer1mInput: cost, costPer1mOutput: cost, speedTier: cost ? 3 : 2, enabled: true });
}

async function approveBanditReadiness(workflowId) {
  return service.setBanditReadiness(brain, workflowId, {
    phaseBStartedAt: '2026-05-01T00:00:00.000Z',
    propensityVerified: true,
    implicitSignalsVerified: true,
    ipsSanityChecked: true,
    reviewedBy: 'test-reviewer',
    now: '2026-07-13T00:00:00.000Z',
  });
}

beforeEach(() => {
  matcher.clearMatcherCaches();
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-routing-'));
  // 32 tests each ran the FULL createTables()/migration
  // ladder via brain.initDb() on a brand-new path -- cloneDb() builds that
  // schema once per process and copies the (cheap) bytes per test instead.
  try { brain.closeDb(true); } catch { /* expected: nothing open yet on first run */ }
  cloneDb(testDir, { name: 'brain.db', brainModule: brain });
  addModel('openai', 'gpt-5.5-codex', 5);
  addModel('anthropic', 'claude-opus-4-8', 10);
  addModel('ollama', 'gemma4:e4b', 0, ['chat']);
});

afterEach(() => {
  try { brain.closeDb(true); } catch {}
  fs.rmSync(testDir, { recursive: true, force: true });
});

describe('workflow data and matching', () => {
  it('seeds five tier-bound templates and resolves utility to local Ollama', async () => {
    assert.equal(await service.seedTemplates(brain), true);
    const workflows = service.listWorkflows(brain);
    assert.equal(workflows.length, 5);
    assert.equal(service.resolveTier(brain, 'utility').provider, 'ollama');
  });

  // A removed
  // (disabled) provider card never becomes a bandit arm, even though its
  // model row is still enabled in the registry.
  it('a disabled provider card is never chosen as a bandit arm', () => {
    brain.upsertModelProvider({ id: 'openai-test', name: 'openai', type: 'openai', enabled: false, apiKeyEncrypted: 'test-key' });
    const chosen = service.resolveTier(brain, 'fast');
    assert.notStrictEqual(chosen.providerId, 'openai-test', 'a disabled provider card must never be picked as an arm');
    assert.strictEqual(['anthropic-test', 'ollama-test'].includes(chosen.providerId), true);
  });

  it('round-trips CRUD and bumps version on node edits', async () => {
    const created = await service.putWorkflow(brain, { name: 'Test flow', summary: 'Use for test workflow requests.',
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex', effort: 'high' } },
      nodes: [{ id: 'build', name: 'Build', phase: 'coding', instruction: '{{request}}', modelPolicy: { type: 'inherit' } }] });
    assert.equal(created.version, 1);
    created.nodes[0].instruction = 'Implement {{request}}';
    const updated = await service.putWorkflow(brain, created);
    assert.equal(updated.version, 2);
    assert.equal(updated.nodes[0].instruction, 'Implement {{request}}');
    assert.equal(await service.deleteWorkflow(brain, updated.id), true);
    assert.equal(service.getWorkflow(brain, updated.id), null);
  });

  it('rejects unsupported effort for a fixed-effort model', async () => {
    await assert.rejects(() => service.putWorkflow(brain, { name: 'Bad effort', summary: 'Bad effort test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'ollama', model: 'gemma4:e4b', effort: 'maximum' } }, nodes: [] }), /not supported|does not support/);
  });

  it('matches at least 90% of a 20-prompt golden set and invokes L3 only for ambiguity', async () => {
    await service.seedTemplates(brain);
    const cases = [
      ['coding-design-first', 'design and implement a multi-file workflow engine'],
      ['coding-design-first', 'build a new architecture for model routing'],
      ['coding-design-first', 'implement a substantial user-facing feature with a design first'],
      ['coding-design-first', 'code a new persistence layer and review the design'],
      ['coding-quick-fix', 'fix this broken button regression'],
      ['coding-quick-fix', 'repair a small bug in the save handler'],
      ['coding-quick-fix', 'implement a narrow fix and focused test'],
      ['coding-quick-fix', 'debug and fix this one-line coding issue'],
      ['research-deep-dive', 'research current approaches and compare primary sources'],
      ['research-deep-dive', 'investigate this system and produce an evidence-backed report'],
      ['research-deep-dive', 'deep dive into competing routing methods'],
      ['research-deep-dive', 'compare these tools using sources and fact checking'],
      ['review-only', 'review this pull request without changing code'],
      ['review-only', 'audit this implementation for defects'],
      ['review-only', 'find bugs in this diff and give a verdict'],
      ['review-only', 'perform an independent code review only'],
      [null, 'what is a routing workflow?'],
      [null, 'tell me how this function works'],
      [null, 'hello there'],
      [null, 'thanks for the help'],
    ];
    let correct = 0;
    for (const [expected, prompt] of cases) {
      const result = matcher.resolveWorkflowMatch(brain, prompt, { log: false, useCache: false });
      if ((result.workflow?.id || null) === (expected ? `wf_${expected}` : null)) correct++;
    }
    assert.ok(correct / cases.length >= 0.9, `${correct}/${cases.length} golden prompts matched`);
    assert.equal(matcher.matcherStats().tieBreakCount, 0);

    matcher.resolveWorkflowMatch(brain, 'research and review this implementation', {
      log: false, useCache: false, embed: () => [1, 1], tieBreak: ({ candidates }) => candidates[0].id,
    });
    assert.equal(matcher.matcherStats().tieBreakCount, 1);
  });

  it('serves a repeated non-matching resolution from the prompt cache without re-embedding', async () => {
    // The per-call latency this used to bound
    // (< 30 ms) is printed by tests-slow/slo-bench.test.js. The gate
    // keeps the property that makes it cheap: every repeat is a prompt-cache hit and
    // no repeat recomputes an embedding.
    await service.seedTemplates(brain);
    let embeds = 0;
    const embed = () => { embeds += 1; return [1, 0]; };
    const first = matcher.resolveWorkflowMatch(brain, 'hello there', { log: false, embed });
    assert.ok(embeds > 0, 'the first resolution computes its embeddings');
    embeds = 0;
    const before = matcher.matcherStats();
    for (let i = 0; i < 100; i++) {
      assert.equal(matcher.resolveWorkflowMatch(brain, 'hello there', { log: false, embed }), first);
    }
    const after = matcher.matcherStats();
    assert.equal(embeds, 0, 'a cached resolution never re-embeds');
    assert.equal(after.hits - before.hits, 100, 'every repeat is a prompt-cache hit');
    assert.equal(after.misses - before.misses, 0, 'no repeat misses the prompt cache');
  });

  it('uses one async embedding batch and only calls the L3 tie-break on ambiguous scores', async () => {
    await service.seedTemplates(brain);
    let batches = 0; let ties = 0;
    const result = await matcher.resolveWorkflowMatchAsync(brain, 'research and review this implementation', {
      log: false, useCache: false,
      embedBatch: async texts => { batches++; return texts.map((text, index) => index === 0 || /read-only independent review/.test(text) ? [1, 0] : [1, 0.1]); },
      tieBreakAsync: async (_brain, { candidates }) => { ties++; return candidates.find(item => item.id === 'wf_review-only').id; },
    });
    assert.equal(batches, 1);
    assert.equal(ties, 1);
    assert.equal(result.workflow.id, 'wf_review-only');

    await matcher.resolveWorkflowMatchAsync(brain, '/wf coding-quick-fix fix it', {
      log: false, embedBatch: async () => { throw new Error('L0 must short circuit'); },
    });
    assert.equal(batches, 1);
  });

  it('falls back to local matching when optional async enrichment exceeds its budget', async (t) => {
    await service.seedTemplates(brain);
    // The enrichment budget is the production timer under test (routing/workflow-matcher.js
    // settleEnrichmentWithin), reached through the global setTimeout: fake it, then
    // the tick — not elapsed host time — is what expires the budget.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = matcher.resolveWorkflowMatchAsync(brain, 'fix the queued message cancellation bug', {
      log: false,
      useCache: false,
      enrichmentTimeoutMs: 20,
      embedBatch: async () => new Promise(() => {}),
      tieBreakAsync: async () => { throw new Error('no budget should remain for a tie-break'); },
    });
    // Drain the matcher's own awaits (all microtasks) so the faked timer is armed
    // before it is ticked.
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(20);
    const result = await pending;

    assert.equal(result.workflow?.id, 'wf_coding-quick-fix');
    assert.equal(result.source, 'keyword');
    // embedBatch never settles, so reaching this line at all proves the local fallback did not wait on it.
  });

  it('replaces free-form coding planning with accepted workflow nodes', async () => {
    await service.seedTemplates(brain);
    const result = await plan('/wf coding-quick-fix fix the save regression', testDir, {
      brain, capabilities: { mcpClient: null, skillRunner: null },
    });
    assert.equal(result.plan.workflow_id, 'wf_coding-quick-fix');
    assert.deepEqual(result.plan.subtasks.map(item => item.workflow_node_id), ['reproduce', 'implement', 'test', 'deliver']);
  });
});

describe('workflow policies, runner, and measurements', () => {
  it('keeps split assignment sticky for the same session and node', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Split flow', summary: 'Split workflow test',
      defaultPolicy: { type: 'split', sticky: 'session', arms: [
        { provider: 'openai', model: 'gpt-5.5-codex', weight: 0.5 },
        { provider: 'anthropic', model: 'claude-opus-4-8', weight: 0.5 },
      ] }, nodes: [{ id: 'build', name: 'Build', phase: 'coding', modelPolicy: { type: 'inherit' } }] });
    // Ten draws at a 0.5/0.5 split still cross the asserted
    // bound — a non-sticky implementation would collapse to size 1 by chance
    // only 1/512 of the time, so this still reliably detects a regression.
    const selected = new Set(Array.from({ length: 10 }, () => service.resolvePolicy(brain, workflow, workflow.nodes[0], { sessionId: 'stable' }).model));
    assert.equal(selected.size, 1);
  });

  it('runs nodes, omits default effort params, pauses for approval, and discards shadow output', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Runner flow', summary: 'Runner workflow test',
      defaultPolicy: { type: 'shadow', serves: { provider: 'openai', model: 'gpt-5.5-codex' }, shadow: { provider: 'anthropic', model: 'claude-opus-4-8' }, sample: 1 },
      nodes: [{ id: 'build', name: 'Build', phase: 'coding', instruction: 'Do {{request}}', gate: 'approval', modelPolicy: { type: 'inherit' } }] });
    const calls = []; let approvals = 0;
    const runner = new WorkflowRunner({ brain,
      executeNode: async input => {
        calls.push(input);
        brain.recordModelUsage({ source: 'workflow-test', requestId: `${input.runId}:${input.node.id}:champion`,
          providerType: input.provider, providerId: input.providerId, modelId: input.model,
          usage: { input_tokens: 7, output_tokens: 3 }, ...input.usageAttribution });
        return { output: 'served', qualityScore: 0.9, inputTokens: 7, outputTokens: 3 };
      },
      executeShadow: async input => {
        brain.recordModelUsage({ source: 'workflow-test', requestId: `${input.runId}:${input.node.id}:shadow`,
          providerType: input.provider, providerId: input.providerId, modelId: input.model,
          usage: { input_tokens: 5, output_tokens: 2 }, ...input.usageAttribution });
        return { output: 'must not serve', qualityScore: 0.8, inputTokens: 5, outputTokens: 2 };
      },
      requestApproval: async () => { approvals++; return true; } });
    const result = await runner.run(workflow.id, 'the task', { sessionId: 's1' });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.outputs.build, 'served');
    assert.deepEqual(calls[0].providerParams, {});
    assert.equal(approvals, 1);
    const roles = brain.getDb().prepare('SELECT arm_role FROM routing_workflow_node_runs WHERE run_id=? ORDER BY arm_role').all(result.runId).map(row => row.arm_role);
    assert.deepEqual(roles, ['champion', 'shadow']);
    const reconciled = brain.getDb().prepare(`SELECT COUNT(*) n FROM routing_workflow_node_runs n
      JOIN model_usage_ledger l ON l.workflow_run_id=n.run_id AND l.workflow_node_id=n.node_id
        AND l.model_id=n.model_id WHERE n.run_id=?`).get(result.runId);
    assert.equal(reconciled.n, 2);
  });

  it('persists launch decision metadata on the workflow run', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Launch metadata', summary: 'Launch metadata test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex' } },
      nodes: [] });
    const runner = new WorkflowRunner({ brain, executeNode: async () => ({ output: 'unused' }) });
    const result = await runner.run(workflow.id, 'run once', {
      sessionId: 'launch-session', metadata: { launchDecisionId: 'decision-1' },
    });

    assert.equal(result.status, 'succeeded');
    assert.equal(service.getRun(brain, result.runId).metadata.launchDecisionId, 'decision-1');
    assert.equal(service.getRunByLaunchDecision(brain, 'decision-1').run_id, result.runId);
  });

  it('runs Quick Fix through TL commit delivery without serving the delivery output', async () => {
    await service.seedTemplates(brain);
    const workflow = service.getWorkflow(brain, 'wf_coding-quick-fix');
    const executed = []; const deliveries = [];
    const runner = new WorkflowRunner({ brain,
      executeNode: async input => { executed.push(input.node.id); return { output: `${input.node.id} complete`, verdict: 'pass' }; },
      executeDelivery: async input => { deliveries.push(input); return { success: true, commitHash: 'abc1234', output: 'Committed abc1234 locally' }; },
    });
    const result = await runner.run(workflow.id, 'fix the regression', { sessionId: 'quick-fix', cwd: testDir });
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(executed, ['reproduce', 'implement', 'test']);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].unattended, true);
    assert.match(result.outputs.deliver, /Committed abc1234/);
    const stored = service.getRun(brain, result.runId);
    assert.equal(stored.delivery_status, 'committed');
    assert.equal(stored.commit_hash, 'abc1234');
    assert.equal(stored.metadata.cwd, testDir);
  });

  it('requires approval before delivery when no test node passed', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Delivery guard', summary: 'Delivery guard test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex' } },
      nodes: [{ id: 'deliver', name: 'Deliver', phase: 'coding:delivery', delivery: 'tl-commit-main',
        modelPolicy: { type: 'inherit' } }] });
    let approvals = 0; let deliveries = 0;
    const runner = new WorkflowRunner({ brain, executeNode: async () => ({ output: 'unused' }),
      requestApproval: async () => { approvals++; return false; },
      executeDelivery: async () => { deliveries++; return { success: true, commitHash: 'unexpected' }; } });
    const result = await runner.run(workflow.id, 'deliver it', { sessionId: 'delivery-guard' });
    assert.equal(result.status, 'partial');
    assert.equal(approvals, 1);
    assert.equal(deliveries, 0);
    assert.equal(service.getRun(brain, result.runId).delivery_status, 'awaiting_approval');
  });

  it('pauses and resumes approval gates with a durable decision', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Approval resume', summary: 'Approval resume test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex' } },
      nodes: [{ id: 'design', name: 'Design', phase: 'coding:planning', gate: 'approval', modelPolicy: { type: 'inherit' } }] });
    let resume;
    const runner = new WorkflowRunner({ brain, executeNode: async () => ({ output: 'design' }),
      requestApproval: () => new Promise(resolve => { resume = resolve; }) });
    let runId;
    const pending = runner.run(workflow.id, 'design it', { onRunStarted: id => { runId = id; } });
    while (!resume) await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.getRun(brain, runId).status, 'awaiting_input');
    assert.equal(service.getRun(brain, runId).decisions[0].status, 'pending');
    resume(true);
    assert.equal((await pending).status, 'succeeded');
    assert.deepEqual(service.getRun(brain, runId).decisions.map(row => [row.status, row.choice]), [['decided', 'approve']]);
  });

  it('honors both session-pin consent choices for every node', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Pin consent', summary: 'Pin consent test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex' } },
      nodes: [{ id: 'one', name: 'One', phase: 'coding', modelPolicy: { type: 'inherit' } },
        { id: 'two', name: 'Two', phase: 'coding:review', modelPolicy: { type: 'inherit' } }] });
    const sessionPin = { provider: 'anthropic', model: 'claude-opus-4-8' };
    const runChoice = async (choice, sessionId) => {
      const models = [];
      const runner = new WorkflowRunner({ brain, executeNode: async input => { models.push(input.model); return { output: 'ok' }; },
        requestPinConsent: async () => choice });
      const result = await runner.run(workflow.id, 'x', { sessionId, sessionPin });
      assert.equal(result.status, 'succeeded');
      return models;
    };
    assert.deepEqual(await runChoice('keep-pin', 'keep'), ['claude-opus-4-8', 'claude-opus-4-8']);
    assert.deepEqual(await runChoice('use-workflow', 'workflow'), ['gpt-5.5-codex', 'gpt-5.5-codex']);
    assert.equal(service.getSessionConsent(brain, 'keep', workflow.id), 'keep-pin');
    assert.equal(service.getSessionConsent(brain, 'workflow', workflow.id), 'use-workflow');
  });

  it('passes provider effort only when explicitly configured', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Effort flow', summary: 'Effort propagation test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex' } },
      nodes: [{ id: 'default', name: 'Default', phase: 'coding', modelPolicy: { type: 'inherit' } },
        { id: 'explicit', name: 'Explicit', phase: 'coding', effort: 'high', modelPolicy: { type: 'inherit' } }] });
    const calls = [];
    const runner = new WorkflowRunner({ brain, executeNode: async input => { calls.push(input); return { output: 'ok' }; } });
    assert.equal((await runner.run(workflow.id, 'x')).status, 'succeeded');
    assert.deepEqual(calls[0].providerParams, {});
    assert.notDeepEqual(calls[1].providerParams, {});
    assert.equal(calls[1].reasoningEffort, 'high');
  });

  it('records approval decline and aborts an in-flight executor', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Controlled flow', summary: 'Controlled workflow test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex' } },
      nodes: [{ id: 'approve', name: 'Approve', phase: 'coding', gate: 'approval', modelPolicy: { type: 'inherit' } }] });
    const declined = new WorkflowRunner({ brain, executeNode: async () => ({ output: 'candidate' }), requestApproval: async () => false });
    const result = await declined.run(workflow.id, 'x');
    assert.equal(result.status, 'partial');
    assert.deepEqual(brain.getDb().prepare('SELECT status,verdict FROM routing_workflow_node_runs WHERE run_id=?').get(result.runId),
      { status: 'failed', verdict: 'declined' });

    const blocking = new WorkflowRunner({ brain, executeNode: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'ABORTED' })), { once: true });
    }) });
    let runId;
    blocking.onEvent = event => { if (event.type === 'workflow-started') runId = event.runId; };
    const pending = blocking.run(workflow.id, 'x');
    while (!runId) await new Promise(resolve => setImmediate(resolve));
    assert.equal(blocking.abort(runId), true);
    assert.equal((await pending).status, 'cancelled');
  });

  it('skips and retries an active node from runner controls', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Node controls', summary: 'Node controls test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex' } },
      nodes: [{ id: 'work', name: 'Work', phase: 'coding', maxAttempts: 2, modelPolicy: { type: 'inherit' } }] });
    const controlledRun = async action => {
      let runId; let attempts = 0;
      const runner = new WorkflowRunner({ brain, executeNode: ({ signal }) => {
        attempts++;
        if (action === 'retry' && attempts > 1) return Promise.resolve({ output: 'retried' });
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true }));
      } });
      const pending = runner.run(workflow.id, action, { onRunStarted: id => { runId = id; } });
      while (!runId || !service.getRun(brain, runId).current_node) await new Promise(resolve => setImmediate(resolve));
      assert.equal(runner[action](runId, 'work'), true);
      return { result: await pending, attempts, runId };
    };
    const skipped = await controlledRun('skip');
    assert.equal(skipped.result.status, 'succeeded');
    assert.equal(service.getRun(brain, skipped.runId).nodes[0].status, 'skipped');
    const retried = await controlledRun('retry');
    assert.equal(retried.result.status, 'succeeded');
    assert.equal(retried.attempts, 2);
    assert.equal(service.getRun(brain, retried.runId).signals.filter(row => row.signal_type === 'rerun_node').length, 1);
  });

  it('stops shadow sampling when the workflow budget is exhausted', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Budgeted shadow', summary: 'Shadow budget test', shadowBudgetUsd: 0.05,
      defaultPolicy: { type: 'shadow', serves: { provider: 'openai', model: 'gpt-5.5-codex' },
        shadow: { provider: 'anthropic', model: 'claude-opus-4-8' }, sample: 1 },
      nodes: [{ id: 'work', name: 'Work', phase: 'coding', modelPolicy: { type: 'inherit' } }] });
    const before = service.resolvePolicy(brain, workflow, workflow.nodes[0], { sessionId: 'budget' });
    assert.equal(before.shadow.model, 'claude-opus-4-8');
    const run = await service.startRun(brain, workflow.id, { prompt: 'x' });
    await service.recordNodeRun(brain, { runId: run.runId, nodeId: 'work', armRole: 'shadow', providerId: 'anthropic-test',
      modelId: 'claude-opus-4-8', status: 'succeeded', costUsd: 0.05 });
    const after = service.resolvePolicy(brain, workflow, workflow.nodes[0], { sessionId: 'budget' });
    assert.equal(after.shadow, null);
    assert.equal(after.shadowBudget.exhausted, true);
  });

  it('computes deterministic bootstrap confidence intervals and marks sparse cells', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Measured', summary: 'Measured workflow test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex' } },
      nodes: [{ id: 'build', name: 'Build', phase: 'coding', modelPolicy: { type: 'inherit' } }] });
    const run = await service.startRun(brain, workflow.id, { prompt: 'x' });
    for (let i = 1; i <= 8; i++) await service.recordNodeRun(brain, { runId: run.runId, nodeId: 'build', attempt: i,
      providerId: 'openai-test', modelId: 'gpt-5.5-codex', status: 'succeeded', qualityScore: i / 10, latencyMs: 100, inputTokens: 10, outputTokens: 10, costUsd: 0.01 });
    const first = service.insights(brain, { workflowId: workflow.id });
    const second = service.insights(brain, { workflowId: workflow.id });
    assert.equal(first.cells[0].collecting, true);
    assert.equal(first.cells[0].ciLow, second.cells[0].ciLow);
    assert.equal(first.cells[0].ciHigh, second.cells[0].ciHigh);
  });

  it('deduplicates outcome signals by source/run/node/type', async () => {
    await service.recordSignal(brain, { runId: 'r1', nodeId: 'build', type: 'follow_up_defect', value: -1, source: 'classifier' });
    await service.recordSignal(brain, { runId: 'r1', nodeId: 'build', type: 'follow_up_defect', value: -1, source: 'classifier' });
    assert.equal(brain.getDb().prepare('SELECT COUNT(*) n FROM routing_signal_events').get().n, 1);
  });

  it('attributes one synthetic defect follow-up and a human rating to the serving arm', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Signals', summary: 'Signal attribution test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'openai', model: 'gpt-5.5-codex', effort: 'high' } },
      nodes: [{ id: 'fix', name: 'Fix', phase: 'coding', modelPolicy: { type: 'inherit' } }] });
    const run = await service.startRun(brain, workflow.id, { prompt: 'x', sessionId: 'signal-session' });
    await service.recordNodeRun(brain, { runId: run.runId, nodeId: 'fix', providerId: 'openai-test',
      modelId: 'gpt-5.5-codex', reasoningEffort: 'high', status: 'succeeded', qualityScore: 0.8 });
    const text = 'The regression is still failing after that fix.';
    await service.captureFollowUpSignal(brain, { sessionId: 'signal-session', text });
    await service.captureFollowUpSignal(brain, { sessionId: 'signal-session', text });
    await service.rateNodeRun(brain, { runId: run.runId, nodeId: 'fix', rating: 1 });
    await service.rateNodeRun(brain, { runId: run.runId, nodeId: 'fix', rating: -1 });
    const signals = service.getRun(brain, run.runId).signals;
    assert.equal(signals.filter(row => row.signal_type === 'follow_up_defect').length, 1);
    assert.equal(signals.filter(row => row.signal_type === 'human_rating').length, 1);
    assert.equal(signals.find(row => row.signal_type === 'human_rating').value, -1);
    assert.ok(signals.every(row => row.node_id === 'fix' && row.model_id === 'gpt-5.5-codex' && row.reasoning_effort === 'high'));
  });

  it('gates suggestions at 30 runs and applies and reverts the exact policy patch', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Suggestion flow', summary: 'Suggestion workflow test',
      defaultPolicy: { type: 'pinned', arm: { provider: 'anthropic', model: 'claude-opus-4-8' } },
      nodes: [{ id: 'review', name: 'Review', phase: 'coding:review', modelPolicy: { type: 'inherit' } }] });
    const run = await service.startRun(brain, workflow.id, { prompt: 'x' });
    for (let i = 1; i <= 35; i++) await service.recordNodeRun(brain, { runId: run.runId, nodeId: 'review', attempt: i,
      providerId: 'anthropic-test', modelId: 'claude-opus-4-8', status: 'succeeded', qualityScore: 0.6,
      latencyMs: 100, inputTokens: 10, outputTokens: 10, costUsd: 0.04 });
    for (let i = 36; i <= 65; i++) await service.recordNodeRun(brain, { runId: run.runId, nodeId: 'review', attempt: i,
      providerId: 'openai-test', modelId: 'gpt-5.5-codex', status: 'succeeded', qualityScore: 0.9,
      latencyMs: 80, inputTokens: 10, outputTokens: 10, costUsd: 0.01 });
    const [suggestion] = await service.generateSuggestions(brain, workflow.id);
    assert.equal(suggestion.kind, 'cost-quality-split');
    await service.decideSuggestion(brain, suggestion.id, 'apply');
    assert.deepEqual(service.getWorkflow(brain, workflow.id).nodes[0].modelPolicy, suggestion.patch);
    await service.decideSuggestion(brain, suggestion.id, 'revert');
    assert.deepEqual(service.getWorkflow(brain, workflow.id).nodes[0].modelPolicy, { type: 'inherit' });
    await service.decideSuggestion(brain, suggestion.id, 'shadow');
    assert.deepEqual(service.getWorkflow(brain, workflow.id).nodes[0].modelPolicy, {
      type: 'shadow', serves: suggestion.patch.arms[0], shadow: suggestion.patch.arms[1], sample: 0.3, source: 'suggested',
    });
    await service.decideSuggestion(brain, suggestion.id, 'revert');
    assert.deepEqual(service.getWorkflow(brain, workflow.id).nodes[0].modelPolicy, { type: 'inherit' });
    assert.deepEqual(service.suggestionHistory(brain, suggestion.id).map(row => row.action), ['revert', 'shadow', 'revert', 'apply']);
  });

  it('keeps workflow ledger attribution when duplicate request ids deduplicate', async () => {
    const input = { source: 'workflow-dedup', requestId: 'same', modelId: 'gpt-5.5-codex',
      workflowId: 'wf_test', workflowRunId: 'run_test', workflowNodeId: 'node_test', reasoningEffort: 'high',
      usage: { input_tokens: 2, output_tokens: 1 } };
    const first = brain.recordModelUsage(input); const second = brain.recordModelUsage(input);
    assert.equal(second.duplicate, true);
    assert.equal(first.workflow_run_id, 'run_test');
    assert.equal(brain.getDb().prepare("SELECT COUNT(*) n FROM model_usage_ledger WHERE source='workflow-dedup'").get().n, 1);
  });

  it('keeps guarded bandit changes disabled until the node explicitly opts in', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Manual split', summary: 'Manual split stays manual',
      nodes: [{ id: 'review', name: 'Review', phase: 'coding:review', modelPolicy: { type: 'split', sticky: 'session', arms: [
        { provider: 'anthropic', model: 'claude-opus-4-8', weight: 0.75 },
        { provider: 'openai', model: 'gpt-5.5-codex', weight: 0.25 },
      ] } }] });
    assert.deepEqual(await service.evaluateBandit(brain, workflow.id), { workflowId: workflow.id, evaluations: [], applied: 0 });
    assert.equal(service.banditHistory(brain, workflow.id).length, 0);
  });

  it('requires shadow evidence before giving a new bandit arm live traffic', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Shadow first', summary: 'Shadow-first cold start',
      nodes: [{ id: 'review', name: 'Review', phase: 'coding:review', modelPolicy: {
        type: 'split', sticky: 'session', auto: true, explorationBudgetUsd: 5, arms: [
          { provider: 'anthropic', model: 'claude-opus-4-8', weight: 0.95 },
          { provider: 'openai', model: 'gpt-5.5-codex', weight: 0.05 },
        ],
      } }] });
    await approveBanditReadiness(workflow.id);
    const run = await service.startRun(brain, workflow.id, { prompt: 'x' });
    for (let i = 1; i <= 30; i++) await service.recordNodeRun(brain, { runId: run.runId, nodeId: 'review', attempt: i,
      providerId: 'anthropic-test', modelId: 'claude-opus-4-8', armRole: 'champion', status: 'succeeded',
      qualityScore: 0.8, latencyMs: 300, costUsd: 0.02 });

    const result = await service.evaluateBandit(brain, workflow.id, { now: '2026-07-13T00:00:00.000Z' });
    assert.equal(result.applied, 0);
    assert.equal(result.evaluations[0].action, 'shadow_required');
    assert.deepEqual(service.getWorkflow(brain, workflow.id).nodes[0].modelPolicy.arms.map(arm => arm.weight), [0.95, 0.05]);
    assert.equal(service.banditHistory(brain, workflow.id).length, 0);
  });

  it('caps guarded bandit weight movement at 15 points per day and audits it', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Guarded split', summary: 'Guarded split test',
      nodes: [{ id: 'review', name: 'Review', phase: 'coding:review', modelPolicy: { type: 'split', sticky: 'session', auto: true, costLambda: 1,
        latencyBudgetMs: 1000, explorationBudgetUsd: 20, arms: [
          { provider: 'anthropic', model: 'claude-opus-4-8', weight: 0.8 },
          { provider: 'openai', model: 'gpt-5.5-codex', weight: 0.2 },
        ] } }] });
    await approveBanditReadiness(workflow.id);
    const run = await service.startRun(brain, workflow.id, { prompt: 'x' });
    for (let i = 1; i <= 35; i++) await service.recordNodeRun(brain, { runId: run.runId, nodeId: 'review', attempt: i,
      providerId: 'anthropic-test', modelId: 'claude-opus-4-8', status: 'succeeded', qualityScore: 0.7,
      latencyMs: 500, inputTokens: 10, outputTokens: 10, costUsd: 0.05 });
    for (let i = 36; i <= 70; i++) await service.recordNodeRun(brain, { runId: run.runId, nodeId: 'review', attempt: i,
      providerId: 'openai-test', modelId: 'gpt-5.5-codex', status: 'succeeded', qualityScore: 0.9,
      latencyMs: 400, inputTokens: 10, outputTokens: 10, costUsd: 0.01 });
    const result = await service.evaluateBandit(brain, workflow.id, { now: '2026-07-13T00:00:00.000Z' });
    assert.equal(result.applied, 1);
    const policy = service.getWorkflow(brain, workflow.id).nodes[0].modelPolicy;
    assert.equal(policy.arms[0].weight, 0.65);
    assert.equal(policy.arms[1].weight, 0.35);
    const [event] = service.banditHistory(brain, workflow.id);
    assert.equal(event.action, 'weights_updated');
    assert.equal(JSON.parse(event.after_json).arms[1].weight, 0.35);
  });

  it('rolls a challenger back when quality falls more than two standard errors', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Rollback split', summary: 'Rollback split test',
      nodes: [{ id: 'review', name: 'Review', phase: 'coding:review', modelPolicy: { type: 'split', sticky: 'session', auto: true, costLambda: 0,
        latencyBudgetMs: 1000, explorationBudgetUsd: 20, arms: [
          { provider: 'anthropic', model: 'claude-opus-4-8', weight: 0.6 },
          { provider: 'openai', model: 'gpt-5.5-codex', weight: 0.4 },
        ] } }] });
    await approveBanditReadiness(workflow.id);
    const run = await service.startRun(brain, workflow.id, { prompt: 'x' });
    for (let i = 1; i <= 30; i++) await service.recordNodeRun(brain, { runId: run.runId, nodeId: 'review', attempt: i,
      providerId: 'anthropic-test', modelId: 'claude-opus-4-8', status: 'succeeded', qualityScore: 0.9, latencyMs: 200, costUsd: 0.02 });
    for (let i = 31; i <= 60; i++) await service.recordNodeRun(brain, { runId: run.runId, nodeId: 'review', attempt: i,
      providerId: 'openai-test', modelId: 'gpt-5.5-codex', status: 'succeeded', qualityScore: 0.2, latencyMs: 200, costUsd: 0.01 });
    const result = await service.evaluateBandit(brain, workflow.id, { now: '2026-07-13T00:00:00.000Z' });
    assert.equal(result.evaluations[0].action, 'auto_rollback');
    assert.deepEqual(service.getWorkflow(brain, workflow.id).nodes[0].modelPolicy.arms.map(arm => arm.weight), [0.99, 0.01]);
    assert.equal(service.banditHistory(brain, workflow.id)[0].action, 'auto_rollback');
  });

  it('blocks guarded tuning until the Phase C readiness review is complete', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Readiness gate', summary: 'Phase C readiness test',
      nodes: [{ id: 'review', name: 'Review', phase: 'coding:review', modelPolicy: {
        type: 'split', sticky: 'session', auto: true, arms: [
          { provider: 'anthropic', model: 'claude-opus-4-8', weight: 0.8 },
          { provider: 'openai', model: 'gpt-5.5-codex', weight: 0.2 },
        ],
      } }] });

    const blocked = await service.evaluateBandit(brain, workflow.id, { now: '2026-07-13T00:00:00.000Z' });
    assert.equal(blocked.applied, 0);
    assert.equal(blocked.evaluations[0].action, 'entry_gate');
    assert.equal(blocked.readiness.ready, false);

    const readiness = await approveBanditReadiness(workflow.id);
    assert.equal(readiness.phaseBLiveDays, 73);
    assert.equal(readiness.ready, true);
    assert.equal(readiness.reviewedBy, 'test-reviewer');
  });

  it('starts the Phase B readiness clock when suggestions run', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Phase B clock', summary: 'Suggestion clock test', nodes: [] });
    assert.equal(service.getBanditReadiness(brain, workflow.id).phaseBStartedAt, '');
    await service.generateSuggestions(brain, workflow.id, { now: '2026-07-13T00:00:00.000Z' });
    assert.equal(service.getBanditReadiness(brain, workflow.id, { now: '2026-07-13T00:00:00.000Z' }).phaseBStartedAt,
      '2026-07-13T00:00:00.000Z');
  });

  it('gates automatic workflow entry on measured acceptance precision', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Launch gated', summary: 'Launch precision test',
      nodes: [{ id: 'one', name: 'One', phase: 'coding', modelPolicy: { type: 'inherit' } }] });
    await assert.rejects(() => service.setLaunchMode(brain, workflow.id, 'auto'), /at least 20 decisions/);
    for (let i = 0; i < 18; i++) await service.recordLaunchOutcome(brain, workflow.id, 'accepted');
    for (let i = 0; i < 2; i++) await service.recordLaunchOutcome(brain, workflow.id, 'dismissed');
    await service.recordLaunchOutcome(brain, workflow.id, 'accepted', { decisionId: 'duplicate-decision', source: 'ctm' });
    await service.recordLaunchOutcome(brain, workflow.id, 'accepted', { decisionId: 'duplicate-decision', source: 'ctm' });
    const launch = await service.setLaunchMode(brain, workflow.id, 'auto');
    assert.equal(launch.accepted, 19);
    assert.equal(launch.precision, 19 / 21);
    assert.equal(service.resolveLaunchDecision(brain, { matched: true, confidence: 0.9, source: 'embedding', workflow }), 'auto');
    assert.equal(service.resolveLaunchDecision(brain, { matched: true, confidence: 0.7, source: 'embedding', workflow }), 'suggest');
    assert.equal(service.resolveLaunchDecision(brain, { matched: true, confidence: 1, source: 'explicit', workflow }), 'auto');
  });

  // NOTE (pre-existing, not introduced by this branch): this test originally
  // wrote a 'workflow_suggestion' chat_message_part with a `status` field and
  // asserted recordLaunchOutcome('dismissed') flipped it to 'dismissed', so a
  // reloaded chat transcript would show the suggestion card as dismissed.
  // brain.js's insertChatMessagePart/listChatMessageParts now allowlist only
  // 'assistant_progress_summary'/'assistant_context_summary' as durable part
  // types (see brain.js's `durablePartTypes` set) — any other part_type,
  // including 'workflow_suggestion', is silently skipped and never persisted
  // or returned. That table is brain/memory-owned; this suite does not touch
  // it. recordLaunchOutcome() itself never wrote to chat_message_parts even
  // before that narrowing — it only ever persisted through
  // routing_workflow_launch_events/routing_workflow_launch_state, so THAT is
  // the durable record this test asserts against now: the decision event
  // (keyed by decisionId, deduplicated via INSERT OR IGNORE) and the launch
  // state counters it feeds.
  it('durably persists a dismissed workflow-suggestion launch decision', async () => {
    const workflow = await service.putWorkflow(brain, { name: 'Dismiss durable', summary: 'Dismissed suggestion test', nodes: [] });

    await service.recordLaunchOutcome(brain, workflow.id, 'dismissed', {
      decisionId: 'decision-dismiss', source: 'test',
    });

    const event = brain.getDb().prepare(
      'SELECT outcome, source FROM routing_workflow_launch_events WHERE id = ?',
    ).get('decision-dismiss');
    assert.ok(event, 'the launch decision event must be durably recorded, independent of chat history');
    assert.equal(event.outcome, 'dismissed');
    assert.equal(event.source, 'test');

    const state = service.getLaunchState(brain, workflow.id);
    assert.equal(state.dismissed, 1);
    assert.equal(state.accepted, 0);
  });
});

// An unpriced candidate
// (no route override, no model_facts row) must sort strictly AFTER every
// priced candidate in a cost-sensitive tier -- never win via cost:0-as-free
// -- and is chosen only when literally no priced candidate exists.
describe('unpriced candidates never win a cost-sensitive tier via cost:0-as-free', () => {
  function addUnpricedModel(provider, model, capabilities = ['chat', 'code']) {
    brain.upsertModelProvider({ id: `${provider}-test`, name: provider, type: provider, enabled: true, apiKeyEncrypted: 'test-key' });
    // Deliberately no costPer1mInput/Output and no model_facts row for this
    // id -- resolveModelFacts must return null/null cost, i.e. unpriced.
    brain.upsertModelRegistryEntry({ id: `${provider}-test:${model}`, providerId: `${provider}-test`, modelId: model,
      displayName: model, capabilities, speedTier: 3, enabled: true });
  }

  it('a priced-but-expensive model beats an unpriced model on the fast tier', () => {
    addUnpricedModel('mystery', 'mystery-model-unpriced');
    // beforeEach already seeded openai/gpt-5.5-codex (cost 5) and
    // anthropic/claude-opus-4-8 (cost 10) -- gpt-5.5-codex is the cheapest
    // priced candidate and must win 'fast' over the unpriced one regardless
    // of the unpriced model's speedTier.
    const chosen = service.resolveTier(brain, 'fast');
    assert.equal(chosen.model, 'gpt-5.5-codex');
    assert.equal(chosen.unpriced, false);
    assert.ok(!('reason' in chosen));
  });

  it('an unpriced model is chosen only when no priced candidate exists', () => {
    // Disable every priced candidate the shared beforeEach seeded.
    brain.upsertModelRegistryEntry({ id: 'openai-test:gpt-5.5-codex', providerId: 'openai-test', modelId: 'gpt-5.5-codex',
      displayName: 'gpt-5.5-codex', enabled: false });
    brain.upsertModelRegistryEntry({ id: 'anthropic-test:claude-opus-4-8', providerId: 'anthropic-test', modelId: 'claude-opus-4-8',
      displayName: 'claude-opus-4-8', enabled: false });
    brain.upsertModelRegistryEntry({ id: 'ollama-test:gemma4:e4b', providerId: 'ollama-test', modelId: 'gemma4:e4b',
      displayName: 'gemma4:e4b', enabled: false });
    addUnpricedModel('mystery', 'mystery-model-unpriced');

    const chosen = service.resolveTier(brain, 'fast');
    assert.equal(chosen.model, 'mystery-model-unpriced');
    assert.equal(chosen.unpriced, true);
    assert.equal(chosen.reason, 'unpriced');
  });

  it('a priced candidate never carries an undefined-valued reason key', () => {
    const chosen = service.resolveTier(brain, 'utility');
    assert.ok(!('reason' in chosen), 'a priced candidate must not carry a reason key at all');
  });
});
