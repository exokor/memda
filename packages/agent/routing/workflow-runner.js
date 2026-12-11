'use strict';

const { providerReasoningParams } = require('../llm/reasoning-control');
const { createWorkflowStore } = require('../lib/workflow-store');
const { runWorkflowStoreOperation } = require('./workflow-store-operations');

function renderInstruction(template, request, outputs) {
  return String(template || '')
    .replace(/\{\{request\}\}/g, request)
    .replace(/\{\{prior\.([\w-]+)\}\}/g, (_, id) => outputs[id] || '');
}

function parseVerdict(result) {
  const explicit = result && typeof result === 'object' ? result.verdict : null;
  if (['pass', 'fail', 'revise'].includes(explicit)) return explicit;
  const text = String(result?.output || result || '').toLowerCase();
  if (/\b(revise|changes requested|needs changes)\b/.test(text)) return 'revise';
  if (/\b(fail|failed|blocking)\b/.test(text)) return 'fail';
  return 'pass';
}

class WorkflowRunner {
  constructor({ brain, store, executeNode, executeShadow, executeDelivery, onEvent, requestApproval, requestPinConsent }) {
    if ((!brain && !store) || typeof executeNode !== 'function') throw new Error('WorkflowRunner requires a store and executeNode');
    this.store = store || createWorkflowStore({ brain, runEmbedded: runWorkflowStoreOperation });
    this.executeNode = executeNode;
    this.executeShadow = executeShadow || null;
    this.executeDelivery = executeDelivery || null;
    this.onEvent = onEvent || (() => {});
    this.requestApproval = requestApproval || (async () => false);
    this.requestPinConsent = requestPinConsent || (async () => 'keep-pin');
    this.controllers = new Map();
  }

  async run(workflowId, request, options = {}) {
    const started = await this.store.startRun(workflowId, {
      sessionId: options.sessionId, prompt: request, trigger: options.trigger || 'manual',
      matchSource: options.matchSource, matchConfidence: options.matchConfidence, cwd: options.cwd,
      metadata: options.metadata,
    });
    const controller = { aborted: false, skipped: new Set(), retryRequested: new Set(), currentNode: '', nodeAbortController: null };
    this.controllers.set(started.runId, controller);
    const outputs = {};
    if (typeof options.onRunStarted === 'function') options.onRunStarted(started.runId, started.workflow);
    this.onEvent({ type: 'workflow-started', runId: started.runId, workflow: started.workflow });
    try {
      if (options.sessionPin && !options.allowWorkflowModels) {
        let choice = options.pinConsent || await this.store.getSessionConsent(options.sessionId, started.workflow.id);
        if (!choice) {
          const decisionId = await this.store.createDecision({ runId: started.runId, type: 'pin-consent',
            prompt: 'Keep the session-pinned model for every step, or let this workflow choose per-step models?',
            metadata: { sessionPin: options.sessionPin } });
          this.onEvent({ type: 'workflow-awaiting-pin-consent', runId: started.runId, decisionId, sessionPin: options.sessionPin });
          choice = await this.requestPinConsent({ runId: started.runId, decisionId, workflow: started.workflow, sessionPin: options.sessionPin });
          await this.store.decideRun(started.runId, 'pin-consent', choice);
        }
        if (!['keep-pin', 'use-workflow'].includes(choice)) throw Object.assign(new Error('Pin consent declined'), { code: 'PIN_CONSENT_DECLINED' });
        await this.store.setSessionConsent(options.sessionId, started.workflow.id, choice);
        options = { ...options, allowWorkflowModels: choice === 'use-workflow' };
      }
      for (const node of started.workflow.nodes.filter(item => item.enabled)) {
        if (controller.aborted) throw Object.assign(new Error('Workflow aborted'), { code: 'ABORTED' });
        if (controller.skipped.has(node.id)) {
          await this.store.recordNodeRun({ runId: started.runId, nodeId: node.id, status: 'skipped', runner: node.runner });
          this.onEvent({ type: 'node-skipped', runId: started.runId, node });
          continue;
        }
        const selected = await this.store.resolvePolicy(started.workflow, node, options);
        const maxAttempts = Math.max(1, node.maxAttempts || 1);
        let attempt = 0; let passed = false;
        while (attempt < maxAttempts && !passed) {
          attempt++;
          controller.currentNode = node.id;
          controller.nodeAbortController = new AbortController();
          const startedAt = new Date().toISOString(); const startMs = Date.now();
          const instruction = renderInstruction(node.instruction, request, outputs);
          this.onEvent({ type: 'node-started', runId: started.runId, node, selected, attempt });
          try {
            let result;
            if (node.delivery === 'tl-commit-main') {
              const testNodes = started.workflow.nodes.filter(item => item.enabled)
                .filter(item => /test/i.test(`${item.id} ${item.phase}`));
              const testPassed = testNodes.length > 0 && testNodes.every(item => outputs[item.id] != null);
              if (!testPassed) {
                await this.store.setDeliveryResult(started.runId, { status: 'awaiting_approval' });
                const decisionId = await this.store.createDecision({ runId: started.runId, nodeId: node.id, type: 'delivery-approval',
                  prompt: 'Tests did not complete successfully. Approve a manual delivery review?' });
                const approved = await this.requestApproval({ runId: started.runId, decisionId, workflow: started.workflow, node,
                  result: { output: 'Tests did not complete successfully.' } });
                await this.store.decideRun(started.runId, 'delivery-approval', approved ? 'approve' : 'decline');
                if (!approved) throw Object.assign(new Error('Delivery requires passing tests or explicit approval'), { code: 'APPROVAL_DECLINED' });
              }
              if (!this.executeDelivery) throw new Error('TL commit delivery is unavailable in this runtime');
              const delivered = await this.executeDelivery({ runId: started.runId, workflow: started.workflow, node,
                request, outputs: { ...outputs }, signal: controller.nodeAbortController.signal, unattended: testPassed });
              if (!delivered?.success) throw Object.assign(new Error(delivered?.error || 'TL commit delivery failed'), { code: 'DELIVERY_FAILED' });
              await this.store.setDeliveryResult(started.runId, { status: 'committed', commitHash: delivered.commitHash || '' });
              this.onEvent({ type: 'workflow-delivered', runId: started.runId, node, commitHash: delivered.commitHash || '' });
              result = { output: delivered.output || `Committed ${delivered.commitHash || 'locally to main'}`,
                digest: delivered.output || delivered.commitHash || 'Committed locally to main' };
            } else result = await this.executeNode({
              runId: started.runId, workflow: started.workflow, node, instruction, request, outputs: { ...outputs },
              provider: selected.provider, providerId: selected.providerId, model: selected.model,
              reasoningEffort: selected.effort || null,
              providerParams: providerReasoningParams(selected.provider, selected.effort),
              runner: selected.runner === 'auto' ? node.runner : (node.runner || 'memda'), toolMode: node.toolMode,
              signal: controller.nodeAbortController.signal,
              usageAttribution: {
                workflowId: started.workflow.id, workflowRunId: started.runId, workflowNodeId: node.id,
                reasoningEffort: selected.effort || null,
              },
            });
            const verdict = node.gate === 'verdict' ? parseVerdict(result) : 'pass';
            const output = String(result?.output ?? result ?? '');
            const nodeRun = { runId: started.runId, nodeId: node.id, attempt, policyType: selected.policyType,
              providerId: selected.providerId, modelId: selected.model, reasoningEffort: selected.effort,
              runner: node.runner, propensity: selected.propensity, armRole: selected.armRole, status: verdict === 'pass' ? 'succeeded' : 'failed',
              verdict, qualityScore: result?.qualityScore, latencyMs: result?.latencyMs ?? Date.now() - startMs,
              generationMs: result?.generationMs, inputTokens: result?.inputTokens, outputTokens: result?.outputTokens,
              costUsd: result?.costUsd, costSource: result?.costSource,
              startedAt, outputDigest: result?.digest || output.slice(0, 1000), scoringMethod: result?.scoringMethod };
            if (verdict === 'revise' && attempt < maxAttempts) {
              await this.store.recordNodeRun(nodeRun);
              const target = started.workflow.nodes.slice(0, started.workflow.nodes.findIndex(item => item.id === node.id)).reverse()
                .find(item => /implement|build|fix/i.test(`${item.id} ${item.phase}`));
              if (target) await this.store.recordAttributedSignal({ runId: started.runId, nodeId: target.id,
                type: 'review_finding', value: -0.5, source: `verdict:${node.id}:${attempt}` });
              this.onEvent({ type: 'node-retrying', runId: started.runId, node, attempt, error: 'Verdict requested revision' });
              continue;
            }
            if (verdict !== 'pass') throw new Error(`Node verdict: ${verdict}`);
            if (node.gate === 'approval') {
              await this.store.recordNodeRun({ ...nodeRun, status: 'awaiting_approval' });
              const decisionId = await this.store.createDecision({ runId: started.runId, nodeId: node.id, type: 'approval',
                prompt: `Approve ${node.name}?`, metadata: { outputDigest: nodeRun.outputDigest } });
              this.onEvent({ type: 'node-awaiting-approval', runId: started.runId, decisionId, node, selected, result, attempt });
              const approved = await this.requestApproval({ runId: started.runId, decisionId, workflow: started.workflow, node, result });
              await this.store.decideRun(started.runId, 'approval', approved ? 'approve' : 'decline');
              if (!approved) {
                await this.store.recordNodeRun({ ...nodeRun, status: 'failed', verdict: 'declined', errorType: 'approval_declined' });
                throw Object.assign(new Error('Approval declined'), { code: 'APPROVAL_DECLINED' });
              }
            }
            await this.store.recordNodeRun(nodeRun);
            if (selected.shadow && this.executeShadow) {
              await this._runShadow({ started, node, instruction, selected, request, outputs, attempt, signal: controller.nodeAbortController.signal });
            }
            outputs[node.id] = output;
            if (controller.retryRequested.delete(node.id) && attempt < maxAttempts) {
              await this.store.recordAttributedSignal({ runId: started.runId, nodeId: node.id,
                type: 'rerun_node', value: -0.5, source: `control:${attempt}` });
              this.onEvent({ type: 'node-retrying', runId: started.runId, node, attempt, error: 'Retry requested by user' });
              continue;
            }
            passed = true;
            this.onEvent({ type: 'node-finished', runId: started.runId, node, selected, result, attempt });
          } catch (err) {
            if (controller.skipped.has(node.id)) {
              await this.store.recordNodeRun({ runId: started.runId, nodeId: node.id, attempt,
                policyType: selected.policyType, providerId: selected.providerId, modelId: selected.model,
                reasoningEffort: selected.effort, runner: node.runner, propensity: selected.propensity,
                armRole: selected.armRole, status: 'skipped', latencyMs: Date.now() - startMs,
                startedAt, errorType: 'user_skipped', outputDigest: 'Skipped by user' });
              this.onEvent({ type: 'node-skipped', runId: started.runId, node, attempt });
              passed = true;
              break;
            }
            const existing = await this.store.hasNodeRun({
              runId: started.runId,
              nodeId: node.id,
              attempt,
              armRole: selected.armRole || 'champion',
            });
            if (!existing) await this.store.recordNodeRun({ runId: started.runId, nodeId: node.id, attempt,
              policyType: selected.policyType, providerId: selected.providerId, modelId: selected.model,
              reasoningEffort: selected.effort, runner: node.runner, propensity: selected.propensity,
              armRole: selected.armRole, status: 'failed', latencyMs: Date.now() - startMs,
              startedAt, errorType: err.code || 'execution_error', outputDigest: err.message });
            if (controller.aborted) throw Object.assign(new Error('Workflow aborted'), { code: 'ABORTED' });
            if (controller.retryRequested.delete(node.id) && attempt < maxAttempts) {
              await this.store.recordAttributedSignal({ runId: started.runId, nodeId: node.id,
                type: 'rerun_node', value: -0.5, source: `control:${attempt}` });
              this.onEvent({ type: 'node-retrying', runId: started.runId, node, attempt, error: 'Retry requested by user' });
              continue;
            }
            if (attempt >= maxAttempts || err.code === 'APPROVAL_DECLINED') throw err;
            this.onEvent({ type: 'node-retrying', runId: started.runId, node, attempt, error: err.message });
          }
        }
        controller.currentNode = '';
        controller.nodeAbortController = null;
      }
      await this.store.finishRun(started.runId, 'succeeded');
      this.onEvent({ type: 'workflow-finished', runId: started.runId, status: 'succeeded', outputs });
      return { runId: started.runId, status: 'succeeded', outputs };
    } catch (err) {
      const status = controller.aborted || err.code === 'ABORTED'
        ? 'cancelled'
        : (['APPROVAL_DECLINED', 'PIN_CONSENT_DECLINED'].includes(err.code) ? 'partial' : 'failed');
      await this.store.finishRun(started.runId, status);
      this.onEvent({ type: 'workflow-finished', runId: started.runId, status, error: err.message });
      return { runId: started.runId, status, outputs, error: err.message };
    } finally {
      this.controllers.delete(started.runId);
    }
  }

  async _runShadow({ started, node, instruction, selected, request, outputs, attempt, signal }) {
    const startMs = Date.now();
    try {
      const result = await this.executeShadow({ runId: started.runId, workflow: started.workflow, node, instruction,
        request, outputs: { ...outputs }, provider: selected.shadow.provider, providerId: selected.shadow.providerId,
        model: selected.shadow.model, reasoningEffort: selected.shadow.effort || null,
        providerParams: providerReasoningParams(selected.shadow.provider, selected.shadow.effort), silent: true, signal,
        usageAttribution: { workflowId: started.workflow.id, workflowRunId: started.runId,
          workflowNodeId: node.id, reasoningEffort: selected.shadow.effort || null } });
      if (result?.success === false) throw Object.assign(new Error(result.stderr || result.error || 'Shadow execution failed'), { code: 'SHADOW_FAILED' });
      await this.store.recordNodeRun({ runId: started.runId, nodeId: node.id, attempt, policyType: 'shadow',
        providerId: selected.shadow.providerId, modelId: selected.shadow.model, reasoningEffort: selected.shadow.effort,
        runner: node.runner, propensity: 1, armRole: 'shadow', status: 'succeeded', qualityScore: result?.qualityScore,
        latencyMs: result?.latencyMs ?? Date.now() - startMs, generationMs: result?.generationMs,
        inputTokens: result?.inputTokens, outputTokens: result?.outputTokens,
        costUsd: result?.costUsd, costSource: result?.costSource,
        outputDigest: result?.digest || '', scoringMethod: result?.scoringMethod || 'shadow-judge' });
    } catch (err) {
      await this.store.recordNodeRun({ runId: started.runId, nodeId: node.id, attempt, policyType: 'shadow',
        providerId: selected.shadow.providerId, modelId: selected.shadow.model, reasoningEffort: selected.shadow.effort,
        runner: node.runner, armRole: 'shadow', status: 'failed', latencyMs: Date.now() - startMs, errorType: err.code || 'shadow_error' });
    }
  }

  abort(runId) { const state = this.controllers.get(runId); if (!state) return false; state.aborted = true; state.nodeAbortController?.abort(); this.store.recordAttributedSignal({ runId, type: 'abort', value: -1, source: 'workflow-card' }).catch(() => {}); return true; }
  skip(runId, nodeId) { const state = this.controllers.get(runId); if (!state) return false; state.skipped.add(nodeId); if (state.currentNode === nodeId) state.nodeAbortController?.abort(); return true; }
  retry(runId, nodeId) { const state = this.controllers.get(runId); if (!state) return false; state.retryRequested.add(nodeId); if (state.currentNode === nodeId) state.nodeAbortController?.abort(); return true; }
}

module.exports = { WorkflowRunner, renderInstruction, parseVerdict };
