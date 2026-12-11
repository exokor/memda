'use strict';

const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { resolveReasoningControl, validateReasoningEffort } = require('../llm/reasoning-control');
const { resolveModelFacts } = require('../lib/model-facts');
const workflowMatcher = require('./workflow-matcher');
// This module's raw SQL used to assume the caller's
// `brain` param was always read-write. It isn't when a scheduler worker job (the
// since-removed 'workflow-routing-suggestions' case in lib/scheduler-worker-jobs.js) called
// seedTemplates/evaluateBandit/generateSuggestions/scanRecentReverts directly against a
// read-only worker brain. Every raw write below now runs as a `_commitXxx` function
// (registered in workers/brain-owner-worker.js's CUSTOM_BRAIN_CALLS) reached through
// _writeWorkflowCustom below — direct when this process holds the brain read-write, via
// the brain owner otherwise. NOT loops/brain-write.js's brainWrite(): that seam's
// customWrites lookup is hardcoded to loops/brain-custom-writes.js, which cannot require
// this file back (workflow-service.js -> brain-write.js -> brain-custom-writes.js ->
// workflow-service.js would be a require cycle) — same reason embeddings.js's
// _writeEmbeddingsCustom exists instead of using brainWrite. Every `_commitXxx` below
// uses `require('../brain').getDb()` (the real singleton), not the `brain` parameter
// callers pass in (which is only used for reads here).
function _writeWorkflowCustom(method, payload) {
  const brainModule = require('../brain');
  if (brainModule.isDbOpen() && !brainModule.getDb().readonly) {
    return WORKFLOW_CUSTOM_COMMITS[method](payload);
  }
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  if (parentBrainOwner.isAvailable()) {
    return parentBrainOwner.brainCall(method, [payload]);
  }
  const err = new Error(`workflow-service: no writable brain and no brain owner available for ${method}`);
  err.code = 'MEMDA_BRAIN_WRITE_UNAVAILABLE';
  throw err;
}

// Populated after every _commitXxx below is defined (see the bottom of this file) —
// referenced here only inside _writeWorkflowCustom's function body, which doesn't run
// until after module load completes, so the forward reference is safe.
let WORKFLOW_CUSTOM_COMMITS;

const POLICY_TYPES = new Set(['inherit', 'pinned', 'split', 'fallback', 'shadow']);
const RUNNERS = new Set(['memda', 'codex', 'claude', 'opencode', 'auto']);
const GATES = new Set(['auto', 'approval', 'verdict']);
const TOOL_MODES = new Set(['read-only', 'build', 'review']);
const TIERS = new Set(['utility', 'fast', 'balanced', 'frontier', 'strong-reasoning', 'strong-coding']);

const TEMPLATES = [
  {
    id: 'wf_coding-design-first', name: 'Coding - design-first', category: 'coding',
    summary: 'Use for substantial coding work that needs research, a design, implementation, tests, independent review, and TL-reviewed delivery.',
    examples: ['design and implement this feature', 'build a workflow system for this product'],
    negativeHints: ['quick question', 'explain only'], defaultPolicy: { type: 'pinned', arm: { tier: 'strong-reasoning' } },
    nodes: [
      ['research', 'Research', 'coding:planning', 'Read the code and constraints for {{request}}.', 'read-only', 'auto', 'balanced'],
      ['design', 'Design', 'coding:planning', 'Produce a concrete implementation design for {{request}} using {{prior.research}}.', 'read-only', 'approval', 'strong-reasoning'],
      ['implement', 'Implement', 'coding', 'Implement the approved design. Request: {{request}}. Design: {{prior.design}}.', 'build', 'auto', 'strong-coding'],
      ['test', 'Test', 'coding:testing', 'Run focused and broad tests for {{prior.implement}}.', 'build', 'verdict', 'balanced'],
      ['review', 'Code review', 'coding:review', 'Review the implementation and test evidence independently.', 'review', 'verdict', 'strong-reasoning'],
      ['deliver', 'TL commit', 'coding:delivery', 'Run the /tl-commit review and commit to local main. Never push or deploy.', 'review', 'auto', 'balanced'],
    ],
  },
  {
    id: 'wf_coding-quick-fix', name: 'Coding - quick fix', category: 'coding',
    summary: 'Use for a small, well-scoped bug fix with reproduction, implementation, focused tests, review, and local commit.',
    examples: ['fix this button', 'repair this regression'], negativeHints: ['architecture design', 'research report'],
    defaultPolicy: { type: 'pinned', arm: { tier: 'balanced' } },
    nodes: [
      ['reproduce', 'Reproduce', 'coding:debug', 'Reproduce and isolate {{request}}.', 'read-only', 'auto', 'balanced'],
      ['implement', 'Fix', 'coding', 'Implement the narrow fix for {{request}} using {{prior.reproduce}}.', 'build', 'auto', 'strong-coding'],
      ['test', 'Test', 'coding:testing', 'Run focused regression tests.', 'build', 'verdict', 'balanced'],
      ['deliver', 'TL commit', 'coding:delivery', 'Run /tl-commit and commit locally to main; never push.', 'review', 'auto', 'balanced'],
    ],
  },
  {
    id: 'wf_research-deep-dive', name: 'Research - deep dive', category: 'research',
    summary: 'Use for evidence-backed research requiring source collection, synthesis, fact checking, and a concise deliverable.',
    examples: ['research the best current approach', 'compare these systems deeply'], negativeHints: ['implement this code'],
    defaultPolicy: { type: 'pinned', arm: { tier: 'strong-reasoning' } },
    nodes: [
      ['scope', 'Scope', 'research:planning', 'Define the research questions for {{request}}.', 'read-only', 'auto', 'balanced'],
      ['research', 'Research', 'research', 'Collect primary evidence for {{request}}.', 'read-only', 'auto', 'strong-reasoning'],
      ['verify', 'Verify', 'research:review', 'Check claims and contradictions in {{prior.research}}.', 'review', 'verdict', 'strong-reasoning'],
      ['deliver', 'Deliver', 'writing', 'Write the concise sourced answer.', 'read-only', 'auto', 'balanced'],
    ],
  },
  {
    id: 'wf_review-only', name: 'Review only', category: 'review',
    summary: 'Use for a read-only independent review of code, a design, or a change set. Not for implementing fixes.',
    examples: ['review this pull request', 'audit this implementation', 'find defects in this diff'], negativeHints: ['implement the fix', 'deploy this'],
    defaultPolicy: { type: 'pinned', arm: { tier: 'frontier' } },
    nodes: [['review', 'Independent review', 'coding:review', 'Review {{request}} without editing files. Return a structured verdict and findings.', 'review', 'verdict', 'frontier']],
  },
  {
    id: 'wf_release-deploy', name: 'Release and deploy', category: 'release',
    summary: 'Use only when the user explicitly requests a release or deployment. Every consequential step requires approval.',
    examples: ['prepare and deploy this release', 'ship version 2.4 to production'], negativeHints: ['do not deploy', 'local commit only'],
    defaultPolicy: { type: 'pinned', arm: { tier: 'strong-coding' } }, autoMatch: false,
    nodes: [
      ['verify', 'Release verification', 'coding:testing', 'Verify tests, version, changelog, and release readiness for {{request}}.', 'review', 'approval', 'strong-coding'],
      ['release', 'Create release', 'coding:delivery', 'Create the approved release. Do not deploy until separately approved.', 'build', 'approval', 'strong-coding'],
      ['deploy', 'Deploy', 'coding:delivery', 'Deploy the approved release and report health checks.', 'build', 'approval', 'frontier'],
    ],
  },
];

function json(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function uuid(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function slug(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
}

function hash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function parseWorkflowRow(row, nodes = []) {
  return {
    id: row.id, name: row.name, category: row.category || '', summary: row.summary,
    examples: json(row.example_prompts_json, []), negativeHints: json(row.negative_hints_json, []),
    version: Number(row.version || 1), enabled: !!row.enabled, autoMatch: !!row.auto_match,
    matchThreshold: Number(row.match_threshold || 0.62), defaultPolicy: json(row.default_policy_json, {}),
    defaultEffort: row.default_effort || null, shadowBudgetUsd: Number(row.shadow_budget_usd || 0),
    banditCostLambda: Math.max(0, Number(row.bandit_cost_lambda || 0)), source: row.source || 'user',
    createdAt: row.created_at, updatedAt: row.updated_at,
    nodes: nodes.map(parseNodeRow),
  };
}

function parseNodeRow(row) {
  return {
    id: row.node_id, order: Number(row.node_order), name: row.name, phase: row.phase || '',
    instruction: row.instruction || '', runner: row.runner || 'memda', toolMode: row.tool_mode || 'build',
    modelPolicy: json(row.model_policy_json, { type: 'inherit' }), effort: row.effort || null,
    gate: row.gate || 'auto', delivery: row.delivery || '', maxAttempts: Number(row.max_attempts || 2), enabled: !!row.enabled,
  };
}

function registryCandidates(brain) { // Listed identities only (lib/listed-routes.js)
  const { isProviderModelCircuitOpen } = require('../llm/provider-health-state');
  const providers = new Map((brain.listModelProviders?.() || []).map(row => [row.id, row]));
  return require('../lib/listed-routes').listedRegistryRows(require('../llm/routing-policy').getFallbackRoutes({ brain }), brain.listAllModels?.() || [], { providerById: providers }).map(row => {
    const provider = providers.get(row.provider_id) || {};
    const capabilities = json(row.capabilities, row.capabilities || []);
    // Resolved cost (route override -> model_facts). NULL on either
    // side is unpriced — the candidate stays eligible (a tier must still
    // resolve to something) but is flagged rather than silently costed at 0
    // (0 would read as free and win every cost-sensitive tier outright).
    const facts = resolveModelFacts({ registryRow: row, modelId: row.model_id, providerId: row.provider_id });
    const unpriced = facts.cost.input == null && facts.cost.output == null;
    const candidate = {
      registryId: row.id, id: row.id, provider: row.provider_type || provider.type || '',
      providerId: row.provider_id || provider.id || '', model: row.model_id, displayName: row.display_name,
      capabilities: Array.isArray(capabilities) ? capabilities : Object.keys(capabilities || {}).filter(k => capabilities[k]),
      cost: Number(facts.cost.input || 0) + Number(facts.cost.output || 0),
      unpriced,
      speedTier: Number(row.speed_tier || 0), local: (row.provider_type || provider.type) === 'ollama',
      reasoningControl: resolveReasoningControl({ providerType: row.provider_type || provider.type, modelId: row.model_id }),
    };
    // No undefined-valued key on a priced candidate.
    if (unpriced) candidate.reason = 'unpriced';
    return candidate;
  }).filter(model => !isProviderModelCircuitOpen(model.providerId || model.provider, model.model, { brain }));
}

// An unpriced candidate is EXCLUDED from cost ranking, which
// means it sorts strictly AFTER every priced candidate in
// a cost-sensitive tier and is only ever chosen when no priced candidate
// exists — the cost term must never read as 0-as-free. Applied to the three
// tiers whose formula SUBTRACTS cost (cheaper wins): utility, fast, and the
// default fallback. The tiers that ADD cost as a quality proxy
// (strong-coding/strong-reasoning/frontier) are unchanged — those aren't
// "cost-sensitive" in the direction the exclusion names.
function tierScore(model, tier) {
  const caps = new Set(model.capabilities || []);
  if (tier === 'utility') {
    if (model.unpriced) return -Infinity;
    return (model.local ? 1000 : 0) - model.cost * 20 + model.speedTier * 10;
  }
  if (tier === 'fast') {
    if (model.unpriced) return -Infinity;
    return model.speedTier * 100 - model.cost;
  }
  if (tier === 'strong-coding') return (caps.has('code') || caps.has('coding') ? 500 : 0) + model.cost + model.speedTier;
  if (tier === 'strong-reasoning') return (model.reasoningControl.override_supported ? 500 : 0) + model.cost + model.speedTier;
  if (tier === 'frontier') return model.cost * 10 + (model.reasoningControl.override_supported ? 100 : 0) + model.speedTier;
  if (model.unpriced) return -Infinity;
  return model.speedTier * 20 - model.cost;
}

function resolveTier(brain, tier, phase = '') {
  if (!TIERS.has(tier)) throw new Error(`Unknown capability tier: ${tier}`);
  const candidates = registryCandidates(brain).sort((a, b) => tierScore(b, tier) - tierScore(a, tier));
  const chosen = candidates[0];
  if (!chosen) throw new Error(`No healthy model is available for tier ${tier}`);
  return { ...chosen, tier, phase };
}

function resolveArm(brain, arm, phase) {
  if (!arm || typeof arm !== 'object') throw new Error('Policy arm is required');
  if (arm.tier) return { ...resolveTier(brain, arm.tier, phase), effort: arm.effort || null };
  const match = registryCandidates(brain).find(row =>
    row.model === arm.model && (!arm.provider || row.provider === arm.provider || row.providerId === arm.provider));
  if (!match) throw new Error(`Model ${arm.provider ? `${arm.provider}/` : ''}${arm.model || ''} is unavailable`);
  const effort = validateReasoningEffort(match.reasoningControl, arm.effort);
  return { ...match, effort };
}

function validatePolicy(brain, policy, phase) {
  const p = policy && typeof policy === 'object' ? policy : { type: 'inherit' };
  if (!POLICY_TYPES.has(p.type)) throw new Error(`Unsupported policy type: ${p.type}`);
  const validateArm = (arm) => {
    if (arm?.tier) {
      if (!TIERS.has(arm.tier)) throw new Error(`Unknown capability tier: ${arm.tier}`);
      return;
    }
    resolveArm(brain, arm, phase);
  };
  if (p.type === 'pinned') validateArm(p.arm);
  if (p.type === 'split' || p.type === 'fallback') {
    if (!Array.isArray(p.arms) || p.arms.length < (p.type === 'split' ? 2 : 1)) throw new Error(`${p.type} policy requires arms`);
    p.arms.forEach(validateArm);
    if (p.type === 'split' && p.arms.some(arm => !(Number(arm.weight) > 0))) throw new Error('Split weights must be positive');
  }
  if (p.type === 'shadow') {
    validateArm(p.serves); validateArm(p.shadow);
    if (p.sample != null && (Number(p.sample) < 0 || Number(p.sample) > 1)) throw new Error('Shadow sample must be between 0 and 1');
  }
  return p;
}

function validateInheritedEffort(brain, policy, effort, phase) {
  if (!effort) return;
  const validateArmEffort = (arm) => {
    const selected = arm?.tier ? resolveTier(brain, arm.tier, phase) : resolveArm(brain, arm, phase);
    validateReasoningEffort(selected.reasoningControl, arm?.effort || effort);
  };
  if (!policy || policy.type === 'inherit') return validateArmEffort({ tier: 'balanced' });
  if (policy.type === 'pinned') return validateArmEffort(policy.arm);
  if (policy.type === 'split' || policy.type === 'fallback') return policy.arms.forEach(validateArmEffort);
  validateArmEffort(policy.serves);
  validateArmEffort(policy.shadow);
}

function validateWorkflow(brain, input, existing = null) {
  if (!input || typeof input !== 'object') throw new Error('Workflow payload required');
  const name = String(input.name || existing?.name || '').trim();
  const summary = String(input.summary || existing?.summary || '').trim();
  if (!name || !summary) throw new Error('Workflow name and summary are required');
  const id = String(input.id || existing?.id || `wf_${slug(name)}`);
  if (!/^wf_[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error('Workflow id must start with wf_ and use letters, numbers, _ or -');
  const defaultPolicy = validatePolicy(brain, input.defaultPolicy || existing?.defaultPolicy || { type: 'inherit' }, '');
  const defaultEffort = input.defaultEffort || null;
  validateInheritedEffort(brain, defaultPolicy, defaultEffort, '');
  const nodes = Array.isArray(input.nodes) ? input.nodes : (existing?.nodes || []);
  const ids = new Set();
  const normalizedNodes = nodes.map((node, index) => {
    const nodeId = slug(node.id || node.nodeId || node.name);
    if (!nodeId || ids.has(nodeId)) throw new Error('Workflow node ids must be unique and non-empty');
    ids.add(nodeId);
    const runner = node.runner || 'memda'; const gate = node.gate || 'auto'; const toolMode = node.toolMode || 'build';
    if (!RUNNERS.has(runner)) throw new Error(`Unsupported runner: ${runner}`);
    if (!GATES.has(gate)) throw new Error(`Unsupported gate: ${gate}`);
    if (!TOOL_MODES.has(toolMode)) throw new Error(`Unsupported tool mode: ${toolMode}`);
    const policy = validatePolicy(brain, node.modelPolicy || { type: 'inherit' }, node.phase || '');
    validateInheritedEffort(brain, policy.type === 'inherit' ? defaultPolicy : policy,
      node.effort || defaultEffort, node.phase || '');
    return { id: nodeId, order: index + 1, name: String(node.name || nodeId), phase: String(node.phase || ''),
      instruction: String(node.instruction || ''), runner, toolMode, modelPolicy: policy,
      effort: node.effort || null, gate, delivery: node.delivery === 'tl-commit-main' ? node.delivery : '',
      maxAttempts: Math.max(1, Math.min(10, Number(node.maxAttempts || 2))), enabled: node.enabled !== false };
  });
  return { id, name, category: String(input.category || existing?.category || ''), summary,
    examples: (input.examples || existing?.examples || []).map(String).slice(0, 20),
    negativeHints: (input.negativeHints || existing?.negativeHints || []).map(String).slice(0, 20),
    enabled: input.enabled !== false, autoMatch: input.autoMatch !== false,
    matchThreshold: Math.max(0, Math.min(1, Number(input.matchThreshold ?? existing?.matchThreshold ?? 0.62))),
    defaultPolicy, defaultEffort,
    shadowBudgetUsd: Math.max(0, Number(input.shadowBudgetUsd ?? existing?.shadowBudgetUsd ?? 0)),
    banditCostLambda: Math.max(0, Number(input.banditCostLambda ?? existing?.banditCostLambda ?? 0)),
    source: input.source || existing?.source || 'user', nodes: normalizedNodes };
}

function listWorkflows(brain, { includeDisabled = true } = {}) {
  const db = brain.getDb();
  const rows = db.prepare(`SELECT * FROM routing_workflows ${includeDisabled ? '' : 'WHERE enabled = 1'} ORDER BY source = 'template' DESC, name`).all();
  const nodeStmt = db.prepare('SELECT * FROM routing_workflow_nodes WHERE workflow_id = ? ORDER BY node_order');
  return rows.map(row => parseWorkflowRow(row, nodeStmt.all(row.id)));
}

function getWorkflow(brain, id) {
  const row = brain.getDb().prepare('SELECT * FROM routing_workflows WHERE id = ?').get(id);
  if (!row) return null;
  return parseWorkflowRow(row, brain.getDb().prepare('SELECT * FROM routing_workflow_nodes WHERE workflow_id = ? ORDER BY node_order').all(id));
}

// The transaction body only — value/version are already-computed
// plain data (validateWorkflow only reads), so this crosses the IPC boundary cleanly.
function _commitPutWorkflow({ value, version } = {}) {
  const db = require('../brain').getDb();
  db.transaction(() => {
    db.prepare(`INSERT INTO routing_workflows
      (id,name,category,summary,example_prompts_json,negative_hints_json,version,enabled,auto_match,match_threshold,default_policy_json,default_effort,shadow_budget_usd,bandit_cost_lambda,source,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now')) ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,category=excluded.category,summary=excluded.summary,example_prompts_json=excluded.example_prompts_json,
      negative_hints_json=excluded.negative_hints_json,version=excluded.version,enabled=excluded.enabled,auto_match=excluded.auto_match,
      match_threshold=excluded.match_threshold,default_policy_json=excluded.default_policy_json,default_effort=excluded.default_effort,shadow_budget_usd=excluded.shadow_budget_usd,bandit_cost_lambda=excluded.bandit_cost_lambda,
      source=excluded.source,updated_at=datetime('now')`).run(value.id, value.name, value.category, value.summary,
      JSON.stringify(value.examples), JSON.stringify(value.negativeHints), version, value.enabled ? 1 : 0, value.autoMatch ? 1 : 0,
      value.matchThreshold, JSON.stringify(value.defaultPolicy), value.defaultEffort, value.shadowBudgetUsd, value.banditCostLambda, value.source);
    db.prepare('DELETE FROM routing_workflow_nodes WHERE workflow_id = ?').run(value.id);
    const insert = db.prepare(`INSERT INTO routing_workflow_nodes
      (workflow_id,node_id,node_order,name,phase,instruction,runner,tool_mode,model_policy_json,effort,gate,delivery,max_attempts,enabled)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    value.nodes.forEach(node => insert.run(value.id, node.id, node.order, node.name, node.phase, node.instruction, node.runner,
      node.toolMode, JSON.stringify(node.modelPolicy), node.effort, node.gate, node.delivery, node.maxAttempts, node.enabled ? 1 : 0));
  })();
  return { ok: true };
}

async function putWorkflow(brain, input) {
  const existing = input.id ? getWorkflow(brain, input.id) : null;
  const value = validateWorkflow(brain, input, existing); const version = existing ? existing.version + 1 : 1;
  await _writeWorkflowCustom('workflowCommitPutWorkflow', { value, version });
  return getWorkflow(brain, value.id);
}

function _commitDeleteWorkflow({ id } = {}) {
  const changes = require('../brain').getDb().prepare('DELETE FROM routing_workflows WHERE id = ?').run(id).changes;
  return { deleted: changes > 0 };
}

async function deleteWorkflow(brain, id) {
  const row = getWorkflow(brain, id);
  if (!row) return false;
  if (row.source === 'template') throw new Error('Built-in templates cannot be deleted; disable or duplicate them');
  const result = await _writeWorkflowCustom('workflowDeleteWorkflow', { id });
  return result.deleted;
}

async function seedTemplates(brain) {
  const db = brain.getDb(); const has = db.prepare("SELECT 1 FROM routing_workflows WHERE source = 'template' LIMIT 1").get();
  if (has) return false;
  for (const template of TEMPLATES) {
    await putWorkflow(brain, { ...template, source: 'template', nodes: template.nodes.map((n) => ({
      id: n[0], name: n[1], phase: n[2], instruction: n[3], toolMode: n[4], gate: n[5],
      runner: 'memda', modelPolicy: { type: 'pinned', arm: { tier: n[6] } },
      delivery: template.category === 'coding' && n[0] === 'deliver' ? 'tl-commit-main' : '',
    })) });
  }
  return true;
}

function tokenSet(text) {
  return new Set(String(text || '').toLowerCase().match(/[a-z0-9]+/g) || []);
}

function similarity(a, b) {
  const left = tokenSet(a); const right = tokenSet(b); if (!left.size || !right.size) return 0;
  let overlap = 0; left.forEach(token => { if (right.has(token)) overlap++; });
  return overlap / Math.sqrt(left.size * right.size);
}

function resolvePolicy(brain, workflow, node, { sessionId = '', sessionPin = null, allowWorkflowModels = false } = {}) {
  if (sessionPin && !allowWorkflowModels) return { ...resolveArm(brain, sessionPin, node.phase), policyType: 'session-pin', propensity: 1, armRole: 'champion' };
  const policy = node.modelPolicy?.type === 'inherit' ? workflow.defaultPolicy : node.modelPolicy;
  const resolveWithEffort = (arm) => {
    const selected = resolveArm(brain, arm, node.phase);
    const effort = arm?.effort || node.effort || workflow.defaultEffort || null;
    return { ...selected, effort: validateReasoningEffort(selected.reasoningControl, effort) };
  };
  if (!policy || policy.type === 'inherit') {
    const selected = resolveTier(brain, 'balanced', node.phase);
    return { ...selected, effort: validateReasoningEffort(selected.reasoningControl, node.effort || workflow.defaultEffort || null),
      policyType: 'inherit', propensity: 1, armRole: 'champion' };
  }
  if (policy.type === 'pinned') return { ...resolveWithEffort(policy.arm), policyType: 'pinned', propensity: 1, armRole: 'champion' };
  if (policy.type === 'fallback') {
    let last; for (let i = 0; i < policy.arms.length; i++) { try { return { ...resolveWithEffort(policy.arms[i]), policyType: 'fallback', propensity: 1, armRole: i ? `fallback:${i}` : 'champion' }; } catch (e) { last = e; } }
    throw last || new Error('No fallback arm is available');
  }
  if (policy.type === 'split') {
    const total = policy.arms.reduce((sum, arm) => sum + Number(arm.weight || 0), 0);
    const bucket = parseInt(hash(`${sessionId}:${workflow.id}:${node.id}`).slice(0, 12), 16) / 0xffffffffffff * total;
    let cursor = 0; let chosen = policy.arms[policy.arms.length - 1];
    for (const arm of policy.arms) { cursor += Number(arm.weight || 0); if (bucket < cursor) { chosen = arm; break; } }
    return { ...resolveWithEffort(chosen), policyType: 'split', propensity: Number(chosen.weight) / total, armRole: 'champion' };
  }
  const serves = resolveWithEffort(policy.serves);
  const sampleBucket = parseInt(hash(`shadow:${sessionId}:${workflow.id}:${node.id}`).slice(0, 8), 16) / 0xffffffff;
  const spent = Number(brain.getDb().prepare(`SELECT COALESCE(SUM(n.cost_usd),0) AS cost
    FROM routing_workflow_node_runs n JOIN routing_workflow_runs r ON r.run_id=n.run_id
    WHERE r.workflow_id=? AND n.arm_role='shadow'`).get(workflow.id)?.cost || 0);
  const budget = Number(policy.budgetUsd ?? workflow.shadowBudgetUsd ?? 0);
  const withinBudget = budget <= 0 || spent < budget;
  return { ...serves, policyType: 'shadow', propensity: 1, armRole: 'champion',
    shadow: withinBudget && sampleBucket < Number(policy.sample ?? 1) ? resolveWithEffort(policy.shadow) : null,
    shadowBudget: { budgetUsd: budget, spentUsd: spent, exhausted: !withinBudget } };
}

function _commitStartRun({ runId, workflow, options, startedAt } = {}) {
  require('../brain').getDb().prepare(`INSERT INTO routing_workflow_runs
    (run_id,workflow_id,workflow_version,session_id,trigger,match_source,match_confidence,prompt_excerpt,status,current_node,started_at,metadata_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(runId, workflow.id, workflow.version, options.sessionId || '', options.trigger || 'manual',
      options.matchSource || '', Number(options.matchConfidence || 0), String(options.prompt || '').slice(0, 300), 'running', workflow.nodes[0]?.id || '', startedAt,
      JSON.stringify({ ...(options.metadata || {}), ...(options.cwd ? { cwd: options.cwd } : {}) }));
  return { ok: true };
}

async function startRun(brain, workflowId, options = {}) {
  const workflow = getWorkflow(brain, workflowId); if (!workflow) throw new Error('Workflow not found');
  const runId = uuid('wfrun'); const startedAt = new Date().toISOString();
  await _writeWorkflowCustom('workflowStartRun', { runId, workflow, options, startedAt });
  return { runId, workflow, status: 'running', startedAt };
}

function listRuns(brain, workflowId, limit = 100) {
  return brain.getDb().prepare('SELECT * FROM routing_workflow_runs WHERE workflow_id = ? ORDER BY started_at DESC LIMIT ?').all(workflowId, Math.max(1, Math.min(500, Number(limit || 100))));
}

function getRun(brain, runId) {
  const db = brain.getDb();
  const run = db.prepare('SELECT * FROM routing_workflow_runs WHERE run_id=?').get(runId);
  if (!run) return null;
  return {
    ...run,
    metadata: json(run.metadata_json, {}),
    nodes: db.prepare('SELECT * FROM routing_workflow_node_runs WHERE run_id=? ORDER BY started_at,node_id,attempt,arm_role').all(runId),
    decisions: db.prepare('SELECT * FROM routing_workflow_decisions WHERE run_id=? ORDER BY created_at').all(runId),
    signals: db.prepare('SELECT * FROM routing_signal_events WHERE workflow_run_id=? ORDER BY created_at').all(runId),
  };
}

function getRunByLaunchDecision(brain, decisionId, workflowId = '') {
  const id = String(decisionId || '').trim();
  if (!id) return null;
  const row = workflowId
    ? brain.getDb().prepare(`SELECT run_id FROM routing_workflow_runs
      WHERE workflow_id=? AND json_extract(metadata_json,'$.launchDecisionId')=?
      ORDER BY started_at DESC LIMIT 1`).get(workflowId, id)
    : brain.getDb().prepare(`SELECT run_id FROM routing_workflow_runs
      WHERE json_extract(metadata_json,'$.launchDecisionId')=?
      ORDER BY started_at DESC LIMIT 1`).get(id);
  return row ? getRun(brain, row.run_id) : null;
}

function _commitSetRunWait({ runId, waitingFor } = {}) {
  require('../brain').getDb().prepare(`UPDATE routing_workflow_runs SET waiting_for=?,status=CASE WHEN ?='' THEN 'running' ELSE 'awaiting_input' END WHERE run_id=?`)
    .run(waitingFor, waitingFor, runId);
  return { ok: true };
}

async function setRunWait(brain, runId, waitingFor = '') {
  await _writeWorkflowCustom('workflowSetRunWait', { runId, waitingFor });
}

function _commitCreateDecision({ id, runId, nodeId, type, prompt, metadata } = {}) {
  const db = require('../brain').getDb();
  db.prepare(`INSERT INTO routing_workflow_decisions
    (id,run_id,node_id,decision_type,prompt,metadata_json) VALUES (?,?,?,?,?,?)`)
    .run(id, runId, nodeId, type, prompt, JSON.stringify(metadata));
  db.prepare(`UPDATE routing_workflow_runs SET waiting_for=?,status=CASE WHEN ?='' THEN 'running' ELSE 'awaiting_input' END WHERE run_id=?`)
    .run(type, type, runId);
  return { ok: true };
}

async function createDecision(brain, { runId, nodeId = '', type, prompt = '', metadata = {} }) {
  const id = uuid('wfdecision');
  await _writeWorkflowCustom('workflowCreateDecision', { id, runId, nodeId, type, prompt, metadata });
  return id;
}

function _commitDecideRun({ runId, type, choice } = {}) {
  const db = require('../brain').getDb();
  const row = db.prepare(`SELECT * FROM routing_workflow_decisions
    WHERE run_id=? AND decision_type=? AND status='pending' ORDER BY created_at DESC LIMIT 1`).get(runId, type);
  if (!row) return { decided: false };
  db.prepare(`UPDATE routing_workflow_decisions SET status='decided',choice=?,decided_at=datetime('now') WHERE id=?`).run(choice, row.id);
  db.prepare(`UPDATE routing_workflow_runs SET waiting_for=?,status=CASE WHEN ?='' THEN 'running' ELSE 'awaiting_input' END WHERE run_id=?`)
    .run('', '', runId);
  return { decided: true };
}

async function decideRun(brain, runId, type, choice) {
  const result = await _writeWorkflowCustom('workflowDecideRun', { runId, type, choice });
  return result.decided;
}

function getSessionConsent(brain, sessionId, workflowId) {
  if (!sessionId) return '';
  return brain.getDb().prepare('SELECT choice FROM routing_workflow_session_consent WHERE session_id=? AND workflow_id=?')
    .get(sessionId, workflowId)?.choice || '';
}

function _commitSetSessionConsent({ sessionId, workflowId, choice } = {}) {
  require('../brain').getDb().prepare(`INSERT INTO routing_workflow_session_consent(session_id,workflow_id,choice)
    VALUES (?,?,?) ON CONFLICT(session_id,workflow_id) DO UPDATE SET choice=excluded.choice,updated_at=datetime('now')`)
    .run(sessionId, workflowId, choice);
  return { ok: true };
}

async function setSessionConsent(brain, sessionId, workflowId, choice) {
  if (!sessionId || !['keep-pin', 'use-workflow'].includes(choice)) return false;
  await _writeWorkflowCustom('workflowSetSessionConsent', { sessionId, workflowId, choice });
  return true;
}

function _commitRecordNodeRun(row = {}) {
  const db = require('../brain').getDb();
  const finishedAt = row.finishedAt || new Date().toISOString();
  db.prepare(`INSERT INTO routing_workflow_node_runs
    (run_id,node_id,attempt,policy_type,provider_id,model_id,reasoning_effort,runner,propensity,arm_role,status,verdict,quality_score,human_rating,latency_ms,generation_ms,input_tokens,output_tokens,cost_usd,cost_source,retries,error_type,started_at,finished_at,output_digest,scoring_method)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id,node_id,attempt,arm_role) DO UPDATE SET status=excluded.status,verdict=excluded.verdict,
    quality_score=excluded.quality_score,human_rating=excluded.human_rating,latency_ms=excluded.latency_ms,input_tokens=excluded.input_tokens,
    generation_ms=excluded.generation_ms,output_tokens=excluded.output_tokens,cost_usd=excluded.cost_usd,cost_source=excluded.cost_source,retries=excluded.retries,error_type=excluded.error_type,
    finished_at=excluded.finished_at,output_digest=excluded.output_digest,scoring_method=excluded.scoring_method`).run(
      row.runId, row.nodeId, row.attempt || 1, row.policyType || '', row.providerId || '', row.modelId || '', row.reasoningEffort || '',
      row.runner || '', row.propensity ?? 1, row.armRole || 'champion', row.status || 'succeeded', row.verdict || '', row.qualityScore ?? null,
      row.humanRating ?? null, row.latencyMs ?? null, row.generationMs ?? null, row.inputTokens ?? null, row.outputTokens ?? null, row.costUsd ?? null,
      row.costSource || '', row.retries || 0, row.errorType || '', row.startedAt || finishedAt, finishedAt, String(row.outputDigest || '').slice(0, 1000), row.scoringMethod || '');
  const totals = db.prepare('SELECT COALESCE(SUM(cost_usd),0) cost, COALESCE(SUM(input_tokens+output_tokens),0) tokens FROM routing_workflow_node_runs WHERE run_id = ?').get(row.runId);
  db.prepare("UPDATE routing_workflow_runs SET total_cost_usd=?, total_tokens=?, current_node=?, status=CASE WHEN ? IN ('failed','cancelled') THEN ? ELSE status END WHERE run_id=?")
    .run(totals.cost, totals.tokens, row.nodeId, row.status, row.status, row.runId);
  return { ok: true };
}

async function recordNodeRun(brain, row) {
  await _writeWorkflowCustom('workflowRecordNodeRunRaw', row);
}

function _commitFinishRun({ runId, status } = {}) {
  require('../brain').getDb().prepare("UPDATE routing_workflow_runs SET status=?,waiting_for='',finished_at=datetime('now') WHERE run_id=?").run(status, runId);
  return { ok: true };
}

async function finishRun(brain, runId, status = 'succeeded') {
  await _writeWorkflowCustom('workflowFinishRun', { runId, status });
}

function _commitSetDeliveryResult({ runId, status, commitHash } = {}) {
  require('../brain').getDb().prepare('UPDATE routing_workflow_runs SET delivery_status=?,commit_hash=? WHERE run_id=?')
    .run(status || '', commitHash || '', runId);
  return { ok: true };
}

async function setDeliveryResult(brain, runId, { status, commitHash = '' }) {
  await _writeWorkflowCustom('workflowSetDeliveryResult', { runId, status, commitHash });
}

function _commitRateNodeRun({ runId, nodeId, attempt, armRole, value } = {}) {
  const db = require('../brain').getDb();
  const row = db.prepare(`SELECT n.*,r.workflow_id,r.session_id FROM routing_workflow_node_runs n
    JOIN routing_workflow_runs r ON r.run_id=n.run_id WHERE n.run_id=? AND n.node_id=? AND n.attempt=? AND n.arm_role=?`)
    .get(runId, nodeId, attempt, armRole);
  if (!row) throw new Error('Workflow node run not found');
  db.prepare('UPDATE routing_workflow_node_runs SET human_rating=? WHERE run_id=? AND node_id=? AND attempt=? AND arm_role=?')
    .run(value, runId, nodeId, attempt, armRole);
  return {
    sessionId: row.session_id, workflowId: row.workflow_id, providerId: row.provider_id,
    modelId: row.model_id, reasoningEffort: row.reasoning_effort,
  };
}

async function rateNodeRun(brain, { runId, nodeId, attempt = 1, armRole = 'champion', rating }) {
  const value = Number(rating);
  if (![-1, 0, 1].includes(value)) throw new Error('Rating must be -1, 0, or 1');
  const row = await _writeWorkflowCustom('workflowRateNodeRun', { runId, nodeId, attempt, armRole, value });
  await recordSignal(brain, { sessionId: row.sessionId, workflowId: row.workflowId, runId, nodeId,
    providerId: row.providerId, modelId: row.modelId, reasoningEffort: row.reasoningEffort,
    type: 'human_rating', value, source: `human:${attempt}:${armRole}` });
  return getRun(brain, runId);
}

function _commitRecordSignal(signal = {}) {
  const id = signal.id || uuid('signal');
  const db = require('../brain').getDb();
  db.prepare(`INSERT INTO routing_signal_events
    (id,session_id,workflow_id,workflow_run_id,node_id,provider_id,model_id,reasoning_effort,signal_type,value,source,metadata_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,workflow_run_id,node_id,signal_type) DO UPDATE SET
    session_id=excluded.session_id,workflow_id=excluded.workflow_id,provider_id=excluded.provider_id,
    model_id=excluded.model_id,reasoning_effort=excluded.reasoning_effort,value=excluded.value,
    metadata_json=excluded.metadata_json,created_at=datetime('now')`).run(id, signal.sessionId || '', signal.workflowId || '', signal.runId || '', signal.nodeId || '',
      signal.providerId || '', signal.modelId || '', signal.reasoningEffort || '', signal.type, Number(signal.value || 0), signal.source || '', JSON.stringify(signal.metadata || {}));
  const resolvedId = db.prepare(`SELECT id FROM routing_signal_events WHERE source=? AND workflow_run_id=? AND node_id=? AND signal_type=?`)
    .get(signal.source || '', signal.runId || '', signal.nodeId || '', signal.type)?.id || id;
  return { id: resolvedId };
}

async function recordSignal(brain, signal) {
  const result = await _writeWorkflowCustom('workflowRecordSignal', signal);
  return result.id;
}

function attributedNode(brain, runId, preferredNodeId = '') {
  const db = brain.getDb();
  const preferred = preferredNodeId
    ? db.prepare(`SELECT n.*,r.workflow_id,r.session_id FROM routing_workflow_node_runs n
      JOIN routing_workflow_runs r ON r.run_id=n.run_id
      WHERE n.run_id=? AND n.node_id=? AND n.arm_role='champion' ORDER BY n.attempt DESC LIMIT 1`).get(runId, preferredNodeId)
    : null;
  return preferred || db.prepare(`SELECT n.*,r.workflow_id,r.session_id FROM routing_workflow_node_runs n
    JOIN routing_workflow_runs r ON r.run_id=n.run_id
    WHERE n.run_id=? AND n.arm_role='champion' AND n.status='succeeded' ORDER BY n.finished_at DESC LIMIT 1`).get(runId);
}

async function recordAttributedSignal(brain, { runId, nodeId = '', type, value, source, metadata = {} }) {
  const row = attributedNode(brain, runId, nodeId);
  if (!row) return null;
  return recordSignal(brain, { sessionId: row.session_id, workflowId: row.workflow_id, runId,
    nodeId: row.node_id, providerId: row.provider_id, modelId: row.model_id,
    reasoningEffort: row.reasoning_effort, type, value, source, metadata });
}

async function captureFollowUpSignal(brain, { sessionId, text, occurredAt = new Date().toISOString() }) {
  const normalized = String(text || '').trim();
  if (!sessionId || !normalized) return null;
  const defect = /\b(broke|broken|bug|regression|doesn['’]?t work|still failing|failed again|incorrect|missed|not fixed)\b/i.test(normalized);
  if (!defect) return null;
  const row = brain.getDb().prepare(`SELECT n.*,r.workflow_id,r.session_id FROM routing_workflow_node_runs n
    JOIN routing_workflow_runs r ON r.run_id=n.run_id
    WHERE r.session_id=? AND n.arm_role='champion' AND n.status='succeeded'
      AND datetime(n.finished_at) >= datetime(?, '-24 hours')
    ORDER BY n.finished_at DESC LIMIT 1`).get(sessionId, occurredAt);
  if (!row) return null;
  return recordSignal(brain, { sessionId, workflowId: row.workflow_id, runId: row.run_id,
    nodeId: row.node_id, providerId: row.provider_id, modelId: row.model_id,
    reasoningEffort: row.reasoning_effort, type: 'follow_up_defect', value: -1,
    source: `follow-up:${hash(normalized).slice(0, 16)}`, metadata: { excerpt: normalized.slice(0, 240), occurredAt } });
}

async function recordModelSwitchSignal(brain, { runId, nodeId = '', fromTier = 0, toTier = 0, source = 'model-picker' }) {
  const direction = Number(toTier) > Number(fromTier) ? 'model_upgrade' : 'model_downgrade';
  const value = direction === 'model_upgrade' ? -1 : -0.25;
  return recordAttributedSignal(brain, { runId, nodeId, type: direction, value, source,
    metadata: { fromTier: Number(fromTier), toTier: Number(toTier) } });
}

function percentile(values, p) {
  if (!values.length) return null; const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)))];
}

function bootstrapCi(values, iterations = 1000, seed = 1) {
  if (!values.length) return [null, null]; let state = seed >>> 0; const means = [];
  const rand = () => { state = (1664525 * state + 1013904223) >>> 0; return state / 0x100000000; };
  for (let i = 0; i < iterations; i++) { let sum = 0; for (let j = 0; j < values.length; j++) sum += values[Math.floor(rand() * values.length)]; means.push(sum / values.length); }
  return [percentile(means, 0.025), percentile(means, 0.975)];
}

function armKey(arm = {}) {
  return `${arm.provider || ''}\0${arm.model || arm.tier || ''}\0${arm.effort || ''}`;
}

function _banditStats(rows, arm, resolvedArm, signals = []) {
  const providerId = resolvedArm?.providerId || arm.provider || '';
  const expectedEffort = arm.effort || '';
  const matching = rows.filter(row => row.model_id === arm.model
    && (!providerId || row.provider_id === providerId)
    && (row.reasoning_effort || '') === expectedEffort);
  const quality = matching.map(row => Number(row.quality_score)).filter(Number.isFinite);
  const rawMean = quality.length ? quality.reduce((sum, value) => sum + value, 0) / quality.length : null;
  const variance = quality.length > 1
    ? quality.reduce((sum, value) => sum + ((value - rawMean) ** 2), 0) / (quality.length - 1)
    : 0;
  const matchingSignals = signals.filter(signal => signal.model_id === arm.model
    && (!providerId || signal.provider_id === providerId)
    && (signal.reasoning_effort || '') === expectedEffort);
  const signalAdjustment = Math.max(-0.15, Math.min(0.15,
    matchingSignals.reduce((sum, signal) => sum + Number(signal.value || 0) * 0.03, 0)));
  const mean = rawMean == null ? null : Math.max(0, Math.min(1, rawMean + signalAdjustment));
  const latencies = matching.map(row => Number(row.latency_ms)).filter(Number.isFinite);
  const costs = matching.map(row => Number(row.cost_usd)).filter(Number.isFinite);
  return { key: armKey(arm), providerId, n: matching.length, qualityN: quality.length, rawMean, mean,
    signalAdjustment, signalCount: matchingSignals.length,
    standardError: quality.length ? Math.sqrt(variance / quality.length) : null,
    p50LatencyMs: percentile(latencies, 0.5),
    averageCost: costs.length ? costs.reduce((sum, value) => sum + value, 0) / costs.length : 0,
    spend: costs.reduce((sum, value) => sum + value, 0) };
}

function banditHistory(brain, workflowId = '', nodeId = '') {
  const params = []; const clauses = [];
  if (workflowId) { clauses.push('workflow_id=?'); params.push(workflowId); }
  if (nodeId) { clauses.push('node_id=?'); params.push(nodeId); }
  return brain.getDb().prepare(`SELECT * FROM routing_workflow_bandit_events${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at DESC,id DESC`)
    .all(...params);
}

function _boundedWeights(current, desired, maxDelta = 0.15) {
  const next = current.map((weight, index) => weight + Math.max(-maxDelta, Math.min(maxDelta, desired[index] - weight)));
  const total = next.reduce((sum, value) => sum + value, 0) || 1;
  const normalized = next.map(value => Math.max(0, value / total));
  const rounded = normalized.map(value => Number(value.toFixed(6)));
  rounded[rounded.length - 1] = Number((1 - rounded.slice(0, -1).reduce((sum, value) => sum + value, 0)).toFixed(6));
  return rounded;
}

function getBanditReadiness(brain, workflowId, { now = new Date().toISOString() } = {}) {
  const row = brain.getDb().prepare('SELECT * FROM routing_workflow_bandit_readiness WHERE workflow_id=?').get(workflowId) || {};
  const phaseBStartedAt = String(row.phase_b_started_at || '');
  const elapsed = phaseBStartedAt ? new Date(now).getTime() - new Date(phaseBStartedAt).getTime() : 0;
  const phaseBLiveDays = Number.isFinite(elapsed) && elapsed > 0 ? Math.floor(elapsed / (24 * 60 * 60 * 1000)) : 0;
  const propensityVerified = !!row.propensity_verified;
  const implicitSignalsVerified = !!row.implicit_signals_verified;
  const ipsSanityChecked = !!row.ips_sanity_checked;
  return {
    workflowId,
    phaseBStartedAt,
    phaseBLiveDays,
    minimumPhaseBDays: 28,
    propensityVerified,
    implicitSignalsVerified,
    ipsSanityChecked,
    reviewedBy: String(row.reviewed_by || ''),
    reviewedAt: String(row.reviewed_at || ''),
    ready: phaseBLiveDays >= 28 && propensityVerified && implicitSignalsVerified && ipsSanityChecked,
  };
}

function _commitSetBanditReadiness({ workflowId, phaseBStartedAt, propensityVerified, implicitSignalsVerified, ipsSanityChecked, reviewedBy, now } = {}) {
  require('../brain').getDb().prepare(`INSERT INTO routing_workflow_bandit_readiness
    (workflow_id,phase_b_started_at,propensity_verified,implicit_signals_verified,ips_sanity_checked,reviewed_by,reviewed_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(workflow_id) DO UPDATE SET
    phase_b_started_at=excluded.phase_b_started_at,propensity_verified=excluded.propensity_verified,
    implicit_signals_verified=excluded.implicit_signals_verified,ips_sanity_checked=excluded.ips_sanity_checked,
    reviewed_by=excluded.reviewed_by,reviewed_at=excluded.reviewed_at,updated_at=excluded.updated_at`)
    .run(workflowId, phaseBStartedAt, propensityVerified ? 1 : 0, implicitSignalsVerified ? 1 : 0,
      ipsSanityChecked ? 1 : 0, reviewedBy, now, now);
  return { ok: true };
}

async function setBanditReadiness(brain, workflowId, review = {}) {
  if (!getWorkflow(brain, workflowId)) throw new Error('Workflow not found');
  const current = brain.getDb().prepare('SELECT * FROM routing_workflow_bandit_readiness WHERE workflow_id=?').get(workflowId) || {};
  const now = String(review.now || new Date().toISOString());
  const phaseBStartedAt = String(review.phaseBStartedAt || current.phase_b_started_at || now);
  const propensityVerified = review.propensityVerified == null ? !!current.propensity_verified : review.propensityVerified === true;
  const implicitSignalsVerified = review.implicitSignalsVerified == null ? !!current.implicit_signals_verified : review.implicitSignalsVerified === true;
  const ipsSanityChecked = review.ipsSanityChecked == null ? !!current.ips_sanity_checked : review.ipsSanityChecked === true;
  const reviewedBy = String(review.reviewedBy || current.reviewed_by || 'local-user').slice(0, 120);
  await _writeWorkflowCustom('workflowSetBanditReadiness', { workflowId, phaseBStartedAt, propensityVerified, implicitSignalsVerified, ipsSanityChecked, reviewedBy, now });
  return getBanditReadiness(brain, workflowId, { now });
}

function _commitStartBanditPhaseB({ workflowId, now } = {}) {
  require('../brain').getDb().prepare(`INSERT INTO routing_workflow_bandit_readiness(workflow_id,phase_b_started_at)
    VALUES (?,?) ON CONFLICT(workflow_id) DO UPDATE SET
    phase_b_started_at=CASE WHEN phase_b_started_at='' THEN excluded.phase_b_started_at ELSE phase_b_started_at END,
    updated_at=excluded.updated_at`).run(workflowId, String(now));
  return { ok: true };
}

async function startBanditPhaseB(brain, workflowId, now = new Date().toISOString()) {
  await _writeWorkflowCustom('workflowStartBanditPhaseB', { workflowId, now: String(now) });
  return getBanditReadiness(brain, workflowId, { now });
}

function _commitRecordBanditEvent({ workflowId, nodeId, action, reason, before, after, stats, now } = {}) {
  require('../brain').getDb().prepare(`INSERT INTO routing_workflow_bandit_events
    (id,workflow_id,node_id,action,reason,before_json,after_json,metrics_json,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(uuid('bandit'), workflowId, nodeId, action, reason,
    JSON.stringify(before), JSON.stringify(after), JSON.stringify(stats), now);
  return { ok: true };
}

async function evaluateBandit(brain, workflowId, { now = new Date().toISOString(), dryRun = false } = {}) {
  let workflow = getWorkflow(brain, workflowId);
  if (!workflow) throw new Error('Workflow not found');
  const candidates = workflow.nodes.filter(node => node.enabled && node.modelPolicy?.type === 'split' && node.modelPolicy.auto === true);
  if (!candidates.length) return { workflowId, evaluations: [], applied: 0 };
  const readiness = getBanditReadiness(brain, workflowId, { now });
  if (!readiness.ready) return {
    workflowId,
    evaluations: candidates.map(node => ({ nodeId: node.id, action: 'entry_gate', readiness })),
    applied: 0,
    readiness,
  };
  const evaluations = []; let applied = 0;
  for (const candidate of candidates) {
    workflow = getWorkflow(brain, workflowId);
    const node = workflow.nodes.find(item => item.id === candidate.id);
    const policy = node.modelPolicy;
    if (!Array.isArray(policy.arms) || policy.arms.length !== 2 || policy.arms.some(arm => !arm.model)) continue;
    let resolvedArms;
    try { resolvedArms = policy.arms.map(arm => resolveArm(brain, arm, node.phase)); }
    catch (error) {
      evaluations.push({ nodeId: node.id, action: 'arm_unavailable', reason: error.message });
      continue;
    }
    const last = banditHistory(brain, workflowId, node.id)[0];
    if (last && (new Date(now).getTime() - new Date(last.created_at).getTime()) < 24 * 60 * 60 * 1000) {
      evaluations.push({ nodeId: node.id, action: 'rate_limited' });
      continue;
    }
    const rows = brain.getDb().prepare(`SELECT n.* FROM routing_workflow_node_runs n
      JOIN routing_workflow_runs r ON r.run_id=n.run_id
      WHERE r.workflow_id=? AND n.node_id=? AND n.arm_role IN ('champion','shadow') AND n.status='succeeded'`).all(workflowId, node.id);
    const signals = brain.getDb().prepare(`SELECT * FROM routing_signal_events
      WHERE workflow_id=? AND node_id=?`).all(workflowId, node.id);
    const stats = policy.arms.map((arm, index) => _banditStats(rows, arm, resolvedArms[index], signals));
    const before = JSON.parse(JSON.stringify(policy));
    const champion = stats[0]; const challenger = stats[1];
    if (champion.n < 30 || champion.mean == null) {
      evaluations.push({ nodeId: node.id, action: 'collecting', stats });
      continue;
    }
    if (challenger.n === 0 || challenger.mean == null) {
      evaluations.push({
        nodeId: node.id,
        action: 'shadow_required',
        reason: 'challenger_needs_scored_shadow_evidence',
        stats,
        shadowPolicy: { type: 'shadow', serves: policy.arms[0], shadow: policy.arms[1], sample: 0.3 },
      });
      continue;
    }
    const combinedError = Math.sqrt((champion.standardError || 0) ** 2 + (challenger.standardError || 0) ** 2);
    let action = 'weights_updated'; let reason = 'ucb_reward'; let desired = [0, 0];
    if (Number(policy.explorationBudgetUsd || 0) > 0 && challenger.spend >= Number(policy.explorationBudgetUsd)) {
      action = 'budget_capped'; reason = 'exploration_budget_exhausted'; desired = [1, 0];
    } else if (challenger.n < 30) {
      action = 'cold_start_exploration'; reason = 'challenger_collecting'; desired = [0.95, 0.05];
    } else if (challenger.mean < champion.mean - (2 * combinedError)) {
      action = 'auto_rollback'; reason = 'quality_drop_gt_2se'; desired = [1, 0];
    } else if (Number(policy.latencyBudgetMs || 0) > 0 && challenger.p50LatencyMs > Number(policy.latencyBudgetMs)
      && champion.p50LatencyMs <= Number(policy.latencyBudgetMs)) {
      action = 'latency_capped'; reason = 'challenger_latency_budget'; desired = [0.95, 0.05];
    } else if (Number(policy.latencyBudgetMs || 0) > 0 && champion.p50LatencyMs > Number(policy.latencyBudgetMs)
      && challenger.p50LatencyMs <= Number(policy.latencyBudgetMs)) {
      action = 'latency_capped'; reason = 'champion_latency_budget'; desired = [0.05, 0.95];
    } else {
      const totalN = stats.reduce((sum, item) => sum + item.n, 0);
      const lambda = Math.max(0, Number(workflow.banditCostLambda ?? policy.costLambda ?? 0));
      const rewards = stats.map(item => item.mean - (lambda * item.averageCost)
        + Math.sqrt((2 * Math.log(totalN)) / item.n));
      desired[rewards[0] >= rewards[1] ? 0 : 1] = 1;
    }
    const current = policy.arms.map(arm => Math.max(0, Number(arm.weight || 0)));
    const currentTotal = current.reduce((sum, value) => sum + value, 0) || 1;
    const normalizedCurrent = current.map(value => value / currentTotal);
    // Split policies require positive arms. Keep a 1% canary after rollback so
    // the policy remains valid and can collect recovery evidence.
    const weights = action === 'auto_rollback' ? [0.99, 0.01] : _boundedWeights(normalizedCurrent, desired);
    policy.arms = policy.arms.map((arm, index) => ({ ...arm, weight: weights[index] }));
    const evaluation = { nodeId: node.id, action, reason, before, after: policy, stats };
    evaluations.push(evaluation);
    if (dryRun) continue;
    node.modelPolicy = policy;
    await putWorkflow(brain, workflow);
    await _writeWorkflowCustom('workflowRecordBanditEvent', { workflowId, nodeId: node.id, action, reason, before, after: policy, stats, now });
    applied++;
  }
  return { workflowId, evaluations, applied, readiness };
}

function getLaunchState(brain, workflowId) {
  const row = brain.getDb().prepare('SELECT * FROM routing_workflow_launch_state WHERE workflow_id=?').get(workflowId);
  const value = row || { workflow_id: workflowId, mode: 'suggest', accepted: 0, dismissed: 0,
    min_observations: 20, precision_threshold: 0.9 };
  const decisions = Number(value.accepted || 0) + Number(value.dismissed || 0);
  return { workflowId, mode: value.mode, accepted: Number(value.accepted || 0), dismissed: Number(value.dismissed || 0),
    decisions, precision: decisions ? Number(value.accepted || 0) / decisions : 0,
    minObservations: Number(value.min_observations || 20), precisionThreshold: Number(value.precision_threshold || 0.9),
    ready: decisions >= Number(value.min_observations || 20)
      && (Number(value.accepted || 0) / decisions) >= Number(value.precision_threshold || 0.9) };
}

function _commitRecordLaunchOutcome({ eventId, workflowId, outcome, source } = {}) {
  const db = require('../brain').getDb();
  const inserted = db.prepare(`INSERT OR IGNORE INTO routing_workflow_launch_events
    (id,workflow_id,outcome,source) VALUES (?,?,?,?)`).run(eventId, workflowId, outcome, source);
  if (!inserted.changes) return { changed: false };
  db.prepare(`INSERT INTO routing_workflow_launch_state(workflow_id,accepted,dismissed)
    VALUES (?,?,?) ON CONFLICT(workflow_id) DO UPDATE SET
    accepted=accepted+excluded.accepted,dismissed=dismissed+excluded.dismissed,updated_at=datetime('now')`)
    .run(workflowId, outcome === 'accepted' ? 1 : 0, outcome === 'dismissed' ? 1 : 0);
  return { changed: true };
}

async function recordLaunchOutcome(brain, workflowId, outcome, { decisionId = '', source = 'unknown' } = {}) {
  if (!['accepted', 'dismissed'].includes(outcome)) throw new Error('Launch outcome must be accepted or dismissed');
  if (!getWorkflow(brain, workflowId)) throw new Error('Workflow not found');
  const eventId = String(decisionId || uuid('launch'));
  await _writeWorkflowCustom('workflowRecordLaunchOutcome', { eventId, workflowId, outcome, source: String(source || 'unknown') });
  return getLaunchState(brain, workflowId);
}

function _commitSetLaunchMode({ workflowId, mode } = {}) {
  require('../brain').getDb().prepare(`INSERT INTO routing_workflow_launch_state(workflow_id,mode)
    VALUES (?,?) ON CONFLICT(workflow_id) DO UPDATE SET mode=excluded.mode,updated_at=datetime('now')`).run(workflowId, mode);
  return { ok: true };
}

async function setLaunchMode(brain, workflowId, mode) {
  if (!['suggest', 'auto'].includes(mode)) throw new Error('Launch mode must be suggest or auto');
  if (!getWorkflow(brain, workflowId)) throw new Error('Workflow not found');
  const current = getLaunchState(brain, workflowId);
  if (mode === 'auto' && current.decisions < current.minObservations) throw new Error(`Automatic entry requires at least ${current.minObservations} decisions`);
  if (mode === 'auto' && current.precision < current.precisionThreshold) throw new Error(`Automatic entry requires ${Math.round(current.precisionThreshold * 100)}% acceptance precision`);
  await _writeWorkflowCustom('workflowSetLaunchMode', { workflowId, mode });
  return getLaunchState(brain, workflowId);
}

function resolveLaunchDecision(brain, match) {
  if (!match?.matched || !match.workflow) return 'none';
  if (match.source === 'explicit') return 'auto';
  if (Number(match.confidence || 0) < 0.6) return 'none';
  if (Number(match.confidence || 0) < 0.85) return 'suggest';
  const launch = getLaunchState(brain, match.workflow.id);
  return launch.mode === 'auto' && launch.ready ? 'auto' : 'suggest';
}

function insights(brain, { workflowId, windowDays = 30, version = null } = {}) {
  const db = brain.getDb(); const params = [workflowId, `-${Math.max(1, Number(windowDays || 30))} days`];
  let versionSql = ''; if (version) { versionSql = ' AND r.workflow_version = ?'; params.push(Number(version)); }
  const rows = db.prepare(`SELECT n.*, r.workflow_id, r.workflow_version FROM routing_workflow_node_runs n
    JOIN routing_workflow_runs r ON r.run_id=n.run_id WHERE r.workflow_id=? AND n.finished_at >= datetime('now', ?)${versionSql}`).all(...params);
  const groups = new Map();
  rows.forEach(row => { const key = `${row.node_id}\0${row.provider_id}\0${row.model_id}\0${row.reasoning_effort}`;
    if (!groups.has(key)) groups.set(key, []); groups.get(key).push(row); });
  const signalRows = db.prepare(`SELECT s.* FROM routing_signal_events s
    WHERE s.workflow_id=? AND s.created_at >= datetime('now', ?)`).all(workflowId, `-${Math.max(1, Number(windowDays || 30))} days`);
  const cells = [...groups.values()].map(group => {
    const quality = group.map(r => Number(r.quality_score)).filter(Number.isFinite); const ci = bootstrapCi(quality, 1000, parseInt(hash(group[0].node_id).slice(0, 8), 16));
    const latency = group.map(r => Number(r.latency_ms)).filter(Number.isFinite); const output = group.reduce((s, r) => s + Number(r.output_tokens || 0), 0);
    const generationSeconds = group.reduce((s, r) => s + Number(r.generation_ms || r.latency_ms || 0), 0) / 1000;
    const tokens = group.reduce((s, r) => s + Number(r.input_tokens || 0) + Number(r.output_tokens || 0), 0);
    const cost = group.reduce((s, r) => s + Number(r.cost_usd || 0), 0);
    const armSignals = signalRows.filter(signal => signal.node_id === group[0].node_id
      && signal.provider_id === group[0].provider_id && signal.model_id === group[0].model_id
      && (signal.reasoning_effort || '') === (group[0].reasoning_effort || ''));
    const signalAdjustment = Math.max(-0.15, Math.min(0.15, armSignals.reduce((sum, signal) => sum + Number(signal.value || 0) * 0.03, 0)));
    const rawQuality = quality.length ? quality.reduce((a, b) => a + b, 0) / quality.length : null;
    return { nodeId: group[0].node_id, providerId: group[0].provider_id, modelId: group[0].model_id,
      effort: group[0].reasoning_effort || 'default', n: group.length,
      successRate: group.filter(r => r.status === 'succeeded').length / group.length,
      quality: rawQuality, effectiveQuality: rawQuality == null ? null : Math.max(0, Math.min(1, rawQuality + signalAdjustment)),
      signalAdjustment, signalCount: armSignals.length, ciLow: ci[0], ciHigh: ci[1],
      p50LatencyMs: percentile(latency, 0.5), tokensPerSecond: generationSeconds ? output / generationSeconds : null,
      costPerRun: cost / group.length, costPerMillionTokens: tokens ? cost / tokens * 1e6 : null,
      collecting: group.length < 10, scoringMethods: [...new Set(group.map(r => r.scoring_method).filter(Boolean))] };
  });
  const funnel = db.prepare(`SELECT COUNT(*) matched,
    SUM(CASE WHEN decision IN ('auto','suggest') THEN 1 ELSE 0 END) entered FROM routing_workflow_matches
    WHERE workflow_id=? AND created_at >= datetime('now', ?)`).get(workflowId, `-${Math.max(1, Number(windowDays || 30))} days`);
  const runs = listRuns(brain, workflowId, 100).map(run => getRun(brain, run.run_id));
  funnel.completed = runs.filter(run => run.status === 'succeeded').length;
  funnel.approved = runs.reduce((sum, run) => sum + run.decisions.filter(row => row.decision_type === 'approval' && row.choice === 'approve').length, 0);
  return { workflowId, windowDays, version, cells, funnel, runs, signals: signalRows, generatedAt: new Date().toISOString() };
}

function _commitUpsertSuggestion(rows = []) {
  const db = require('../brain').getDb();
  db.transaction(() => {
    for (const r of Array.isArray(rows) ? rows : []) {
      db.prepare(`INSERT INTO routing_workflow_suggestions
        (id,workflow_id,node_id,kind,title,rationale,patch_json) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,rationale=excluded.rationale,patch_json=excluded.patch_json,updated_at=datetime('now')`)
        .run(r.id, r.workflowId, r.nodeId, r.kind, r.title, r.rationale, r.patchJson);
    }
  })();
  return { ok: true };
}

async function generateSuggestions(brain, workflowId, { now = new Date().toISOString() } = {}) {
  await startBanditPhaseB(brain, workflowId, now);
  const data = insights(brain, { workflowId }); const byNode = new Map();
  data.cells.forEach(cell => { if (!byNode.has(cell.nodeId)) byNode.set(cell.nodeId, []); byNode.get(cell.nodeId).push(cell); });
  const created = [];
  const rows = [];
  for (const [nodeId, cells] of byNode) {
    const eligible = cells.filter(cell => cell.n >= 30 && cell.quality != null && cell.costPerRun != null);
    if (eligible.length < 2) continue;
    eligible.sort((a, b) => b.n - a.n); const champion = eligible[0];
    const modelUpgrade = eligible.filter(cell => cell.modelId !== champion.modelId
      && cell.costPerRun < champion.costPerRun && cell.ciLow > champion.ciHigh)
      .sort((a, b) => a.costPerRun - b.costPerRun)[0];
    const effortDowngrade = eligible.filter(cell => cell.modelId === champion.modelId && cell.effort !== champion.effort
      && cell.costPerRun < champion.costPerRun && cell.ciLow <= champion.ciHigh && cell.ciHigh >= champion.ciLow)
      .sort((a, b) => a.costPerRun - b.costPerRun)[0];
    const challenger = modelUpgrade || effortDowngrade;
    if (!challenger) continue;
    const kind = modelUpgrade ? 'cost-quality-split' : 'effort-downgrade';
    const id = `suggest_${hash(`${workflowId}:${nodeId}:${champion.modelId}:${challenger.modelId}:${challenger.effort}`).slice(0, 20)}`;
    const patch = { type: 'split', sticky: 'session', source: 'suggested', arms: [
      { provider: champion.providerId, model: champion.modelId, effort: champion.effort === 'default' ? undefined : champion.effort, weight: 0.75 },
      { provider: challenger.providerId, model: challenger.modelId, effort: challenger.effort === 'default' ? undefined : challenger.effort, weight: 0.25 },
    ] };
    rows.push({
      id, workflowId, nodeId, kind,
      title: modelUpgrade ? `Try ${challenger.modelId} at 25% on ${nodeId}` : `Try ${challenger.effort} effort at 25% on ${nodeId}`,
      rationale: modelUpgrade
        ? `${challenger.modelId} has a separated higher quality confidence interval and lower observed cost after ${challenger.n} runs.`
        : `${challenger.effort} effort has overlapping quality confidence and lower observed cost after ${challenger.n} runs.`,
      patchJson: JSON.stringify(patch),
    });
    created.push(id);
  }
  if (rows.length) await _writeWorkflowCustom('workflowUpsertSuggestion', rows);
  return listSuggestions(brain, workflowId).filter(row => created.includes(row.id));
}

function listSuggestions(brain, workflowId) {
  return brain.getDb().prepare('SELECT * FROM routing_workflow_suggestions WHERE workflow_id=? ORDER BY created_at DESC').all(workflowId).map(row => ({
    id: row.id, workflowId: row.workflow_id, nodeId: row.node_id, kind: row.kind, status: row.status,
    title: row.title, rationale: row.rationale, patch: json(row.patch_json, {}), prior: json(row.prior_json, {}), createdAt: row.created_at,
  }));
}

function suggestionHistory(brain, id = '') {
  const sql = `SELECT * FROM routing_workflow_suggestion_events${id ? ' WHERE suggestion_id=?' : ''} ORDER BY created_at DESC`;
  return id ? brain.getDb().prepare(sql).all(id) : brain.getDb().prepare(sql).all();
}

function _commitDecideSuggestion({ id, workflowId, nodeId, action, actor, priorJson, before, after } = {}) {
  const db = require('../brain').getDb();
  if (action === 'dismiss') {
    db.prepare("UPDATE routing_workflow_suggestions SET status='dismissed',updated_at=datetime('now') WHERE id=?").run(id);
  } else if (action === 'revert') {
    db.prepare("UPDATE routing_workflow_suggestions SET status='reverted',updated_at=datetime('now') WHERE id=?").run(id);
  } else {
    db.prepare("UPDATE routing_workflow_suggestions SET status='applied',prior_json=?,updated_at=datetime('now') WHERE id=?").run(priorJson, id);
  }
  db.prepare(`INSERT INTO routing_workflow_suggestion_events
    (id,suggestion_id,workflow_id,node_id,action,actor,before_json,after_json) VALUES (?,?,?,?,?,?,?,?)`)
    .run(uuid('sugevent'), id, workflowId, nodeId, action, actor, JSON.stringify(before), JSON.stringify(after));
  return { ok: true };
}

async function decideSuggestion(brain, id, action, actor = 'user') {
  const db = brain.getDb(); const row = db.prepare('SELECT * FROM routing_workflow_suggestions WHERE id=?').get(id);
  if (!row) throw new Error('Suggestion not found');
  if (!['apply', 'shadow', 'dismiss', 'revert'].includes(action)) throw new Error('Invalid suggestion action');
  const before = getWorkflow(brain, row.workflow_id);
  if (action === 'dismiss') {
    await _writeWorkflowCustom('workflowDecideSuggestion', { id, workflowId: row.workflow_id, nodeId: row.node_id, action, actor, before, after: before });
    return;
  }
  const workflow = getWorkflow(brain, row.workflow_id); const node = workflow.nodes.find(item => item.id === row.node_id);
  if (!node) throw new Error('Suggestion node no longer exists');
  let priorJson = null;
  if (action === 'apply' || action === 'shadow') {
    const prior = node.modelPolicy;
    const patch = json(row.patch_json, {});
    node.modelPolicy = action === 'shadow'
      ? { type: 'shadow', serves: patch.arms?.[0], shadow: patch.arms?.[1], sample: 0.3, source: 'suggested' }
      : patch;
    await putWorkflow(brain, workflow);
    priorJson = JSON.stringify(prior);
  } else {
    node.modelPolicy = json(row.prior_json, { type: 'inherit' });
    await putWorkflow(brain, workflow);
  }
  const after = getWorkflow(brain, row.workflow_id);
  await _writeWorkflowCustom('workflowDecideSuggestion', { id, workflowId: row.workflow_id, nodeId: row.node_id, action, actor, priorJson, before, after });
}

async function scanRecentReverts(brain, { windowDays = 30 } = {}) {
  const rows = brain.getDb().prepare(`SELECT run_id,commit_hash,metadata_json FROM routing_workflow_runs
    WHERE commit_hash<>'' AND started_at >= datetime('now', ?)`).all(`-${Math.max(1, Number(windowDays || 30))} days`);
  const byCwd = new Map();
  rows.forEach((row) => {
    const cwd = json(row.metadata_json, {}).cwd;
    if (!cwd) return;
    if (!byCwd.has(cwd)) byCwd.set(cwd, []);
    byCwd.get(cwd).push(row);
  });
  const recorded = [];
  for (const [cwd, runs] of byCwd) {
    let log = '';
    try {
      log = execFileSync('git', ['log', `--since=${Math.max(1, Number(windowDays || 30))} days ago`, '--format=%H%x00%B%x00%x1e'],
        { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    } catch { continue; }
    for (const entry of log.split('\x1e')) {
      const [revertHash, body = ''] = entry.trim().split('\0');
      const original = body.match(/This reverts commit ([0-9a-f]{7,40})/i)?.[1];
      if (!revertHash || !original) continue;
      const run = runs.find((candidate) => candidate.commit_hash.startsWith(original) || original.startsWith(candidate.commit_hash));
      if (!run) continue;
      const id = await recordAttributedSignal(brain, { runId: run.run_id, type: 'git_revert', value: -1,
        source: `git-revert:${revertHash}`, metadata: { revertedCommit: original, revertCommit: revertHash } });
      if (id) recorded.push(id);
    }
  }
  return recorded;
}

function overlapWarnings(workflows) {
  const warnings = [];
  for (let i = 0; i < workflows.length; i++) for (let j = i + 1; j < workflows.length; j++) {
    if (workflows[i].category !== workflows[j].category) continue;
    const score = similarity(`${workflows[i].summary} ${workflows[i].examples.join(' ')}`, `${workflows[j].summary} ${workflows[j].examples.join(' ')}`);
    if (score > 0.85) warnings.push({ workflowIds: [workflows[i].id, workflows[j].id], score });
  }
  return warnings;
}

// The whitelisted-method -> local-implementation map _writeWorkflowCustom's
// direct (RW) branch dispatches through. Keys match workers/brain-owner-worker.js's
// BRAIN_CALL_WHITELIST/CUSTOM_BRAIN_CALLS entries for this file exactly — the owner-routed
// branch reaches the SAME _commitXxx functions via that registry instead of this map.
WORKFLOW_CUSTOM_COMMITS = {
  workflowCommitPutWorkflow: _commitPutWorkflow,
  workflowDeleteWorkflow: _commitDeleteWorkflow,
  workflowStartRun: _commitStartRun,
  workflowSetRunWait: _commitSetRunWait,
  workflowCreateDecision: _commitCreateDecision,
  workflowDecideRun: _commitDecideRun,
  workflowSetSessionConsent: _commitSetSessionConsent,
  workflowRecordNodeRunRaw: _commitRecordNodeRun,
  workflowFinishRun: _commitFinishRun,
  workflowSetDeliveryResult: _commitSetDeliveryResult,
  workflowRateNodeRun: _commitRateNodeRun,
  workflowRecordSignal: _commitRecordSignal,
  workflowSetBanditReadiness: _commitSetBanditReadiness,
  workflowStartBanditPhaseB: _commitStartBanditPhaseB,
  workflowRecordBanditEvent: _commitRecordBanditEvent,
  workflowRecordLaunchOutcome: _commitRecordLaunchOutcome,
  workflowSetLaunchMode: _commitSetLaunchMode,
  workflowUpsertSuggestion: _commitUpsertSuggestion,
  workflowDecideSuggestion: _commitDecideSuggestion,
};

module.exports = {
  POLICY_TYPES, TEMPLATES, seedTemplates, listWorkflows, getWorkflow, putWorkflow, deleteWorkflow,
  validateWorkflow, validatePolicy, resolveTier, resolvePolicy,
  matchWorkflow: workflowMatcher.resolveWorkflowMatch,
  matchWorkflowAsync: workflowMatcher.resolveWorkflowMatchAsync,
  startRun, listRuns, getRun,
  getRunByLaunchDecision,
  setRunWait, createDecision, decideRun, getSessionConsent, setSessionConsent,
  recordNodeRun, finishRun, setDeliveryResult, rateNodeRun, recordSignal, recordAttributedSignal,
  captureFollowUpSignal, recordModelSwitchSignal, bootstrapCi, insights, generateSuggestions, listSuggestions,
  decideSuggestion, suggestionHistory, scanRecentReverts, overlapWarnings, similarity,
  evaluateBandit, banditHistory, getBanditReadiness, setBanditReadiness, startBanditPhaseB,
  getLaunchState, recordLaunchOutcome, setLaunchMode, resolveLaunchDecision,
  // Custom-write bodies — called only via brainWrite/CUSTOM_BRAIN_CALLS
  // (workers/brain-owner-worker.js), never directly by an external caller.
  _commitPutWorkflow, _commitDeleteWorkflow, _commitStartRun, _commitSetRunWait,
  _commitCreateDecision, _commitDecideRun, _commitSetSessionConsent, _commitRecordNodeRun,
  _commitFinishRun, _commitSetDeliveryResult, _commitRateNodeRun, _commitRecordSignal,
  _commitSetBanditReadiness, _commitStartBanditPhaseB, _commitRecordBanditEvent,
  _commitRecordLaunchOutcome, _commitSetLaunchMode, _commitUpsertSuggestion, _commitDecideSuggestion,
};

workflowMatcher.configureWorkflowDependencies(module.exports);
