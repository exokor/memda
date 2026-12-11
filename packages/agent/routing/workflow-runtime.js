'use strict';

const path = require('path');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { WorkflowRunner } = require('./workflow-runner');
const { createWorkflowStore } = require('../lib/workflow-store');
const { writeBrain } = require('../lib/brain-service');
const { runWorkflowStoreOperation } = require('./workflow-store-operations');
const orchestrator = require('../coding-orchestrator');
const llm = require('../llm/client');

const runtimes = new WeakMap();
const defaultRuntimeKey = {};
const CLI_RUNNERS = { codex: 'codex', claude: 'claude-code', opencode: 'opencode' };
const execFileAsync = promisify(execFile);

async function normalizeCwd(cwd) {
  if (!String(cwd || '').trim()) throw new Error('Workflow run working directory is required');
  const resolved = await fsp.realpath(path.resolve(String(cwd)));
  if (!(await fsp.stat(resolved)).isDirectory()) throw new Error('Workflow run working directory must be a directory');
  return resolved;
}

function runtimeFor(brain = null) {
  const embeddedBrain = process.env.MEMDA_PROCESS_ROLE === 'memda-daemon' ? null : brain;
  const runtimeKey = embeddedBrain || defaultRuntimeKey;
  if (runtimes.has(runtimeKey)) return runtimes.get(runtimeKey);
  const state = { optionsByRun: new Map(), events: new Map(), promises: new Map(), decisionWaiters: new Map() };
  const waitForDecision = (event, type) => new Promise((resolve) => {
    state.decisionWaiters.set(`${event.runId}:${type}`, resolve);
  });
  const runner = new WorkflowRunner({
    store: createWorkflowStore({
      brain: embeddedBrain,
      runEmbedded: runWorkflowStoreOperation,
      writeBrain,
    }),
    executeNode: async input => {
      const options = state.optionsByRun.get(input.runId) || {};
      const cwd = await normalizeCwd(options.cwd);
      if (input.runner && input.runner !== 'memda' && input.runner !== 'auto') {
        const result = await orchestrator.runHeadless(input.instruction, {
          cwd, timeoutMs: options.timeoutMs, budgetUsd: options.budgetUsd,
          runnerId: CLI_RUNNERS[input.runner] || input.runner, model: input.model,
          mode: input.toolMode === 'read-only' ? 'plan' : input.toolMode,
          permissionMode: options.permissionMode,
        });
        if (!result.success) throw new Error(result.stderr || `${input.runner} workflow node failed`);
        return result;
      }
      const provider = llm.createClient(input.provider, llm.getProviderRuntimeConfig(input.provider));
      const result = await orchestrator.runAgentLoop(input.instruction, {
        cwd, provider, model: input.model, reasoningEffort: input.reasoningEffort,
        tools: orchestrator.getToolsForMode(input.toolMode), mode: input.toolMode,
        signal: input.signal, headless: true, brain,
        workflowId: input.usageAttribution.workflowId,
        workflowRunId: input.usageAttribution.workflowRunId,
        workflowNodeId: input.usageAttribution.workflowNodeId,
      });
      if (!result.success) throw new Error(result.stderr || 'Memda workflow node failed');
      return result;
    },
    executeShadow: async input => {
      const options = state.optionsByRun.get(input.runId) || {};
      const cwd = await normalizeCwd(options.cwd);
      const provider = llm.createClient(input.provider, llm.getProviderRuntimeConfig(input.provider));
      const result = await orchestrator.runAgentLoop(input.instruction, {
        cwd, provider, model: input.model, reasoningEffort: input.reasoningEffort,
        tools: orchestrator.getToolsForMode(input.node.toolMode), mode: input.node.toolMode,
        signal: input.signal, headless: true, brain, silent: true,
        workflowId: input.usageAttribution.workflowId, workflowRunId: input.usageAttribution.workflowRunId,
        workflowNodeId: input.usageAttribution.workflowNodeId,
      });
      if (!result.success) throw new Error(result.stderr || 'Shadow workflow node failed');
      return result;
    },
    executeDelivery: async input => {
      const options = state.optionsByRun.get(input.runId) || {};
      const cwd = await normalizeCwd(options.cwd);
      const deliveryRunner = options.deliveryRunner || 'codex';
      let before = '';
      try { before = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' })).stdout.trim(); } catch {}
      const result = await orchestrator.runHeadless(
        deliveryRunner === 'codex'
          ? '$tl-commit to main. Review all workflow changes, run required checks, and commit locally. Never push or deploy.'
          : '/tl-commit to main. Review all workflow changes, run required checks, and commit locally. Never push or deploy.',
        { cwd, timeoutMs: options.timeoutMs, budgetUsd: options.budgetUsd,
          runnerId: CLI_RUNNERS[deliveryRunner], mode: 'build',
          permissionMode: options.permissionMode },
      );
      if (!result.success) return { success: false, error: result.stderr || result.output || 'TL commit failed' };
      let commitHash = '';
      try { commitHash = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' })).stdout.trim(); } catch {}
      if (!commitHash || commitHash === before) return { success: false, error: 'TL commit completed without creating a local commit' };
      return { success: true, commitHash, output: result.output || `Committed ${commitHash}` };
    },
    onEvent: event => {
      const events = state.events.get(event.runId) || [];
      events.push({ ...event, workflow: undefined, result: undefined, selected: undefined, at: new Date().toISOString() });
      state.events.set(event.runId, events.slice(-100));
    },
    requestApproval: async event => {
      const options = state.optionsByRun.get(event.runId) || {};
      if (event.workflow.id !== 'wf_release-deploy' && options.approveGates === true) return true;
      return waitForDecision(event, event.node?.delivery ? 'delivery-approval' : 'approval');
    },
    requestPinConsent: async event => {
      const options = state.optionsByRun.get(event.runId) || {};
      if (['keep-pin', 'use-workflow'].includes(options.pinConsent)) return options.pinConsent;
      return waitForDecision(event, 'pin-consent');
    },
  });
  const runtime = {
    async start(workflowId, request, options = {}) {
      options = { ...options, cwd: await normalizeCwd(options.cwd) };
      let runId = null;
      let resolveStarted;
      let rejectStarted;
      const started = new Promise((resolve, reject) => {
        resolveStarted = resolve;
        rejectStarted = reject;
      });
      const promise = runner.run(workflowId, request, { ...options, onRunStarted(id) {
        runId = id;
        state.optionsByRun.set(id, options);
        resolveStarted(id);
      } }).finally(() => {
        if (runId) state.optionsByRun.delete(runId);
      });
      promise.catch(rejectStarted);
      await started;
      state.promises.set(runId, promise);
      promise.finally(() => state.promises.delete(runId));
      return { runId, status: 'running' };
    },
    abort(runId) {
      for (const [key, resolve] of state.decisionWaiters) {
        if (!key.startsWith(`${runId}:`)) continue;
        state.decisionWaiters.delete(key);
        resolve(false);
      }
      return runner.abort(runId);
    },
    skip: (runId, nodeId) => runner.skip(runId, nodeId),
    retry: (runId, nodeId) => runner.retry(runId, nodeId),
    decide(runId, type, choice) {
      const key = `${runId}:${type}`;
      const resolve = state.decisionWaiters.get(key);
      if (!resolve) return false;
      state.decisionWaiters.delete(key);
      if (type === 'pin-consent') resolve(choice);
      else resolve(choice === 'approve');
      return true;
    },
    events: runId => state.events.get(runId) || [],
  };
  runtimes.set(runtimeKey, runtime);
  return runtime;
}

module.exports = { runtimeFor, normalizeCwd };
