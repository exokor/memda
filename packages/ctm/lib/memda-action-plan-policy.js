'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { validateShellActionPlan } = require('@memda/shared/shell-action-plan');
const { defaultArtifactAuthorityRegistry } = require('./memda-artifact-authority-registry');
const { verifyLegacyArtifactCapability } = require('@memda/shared/artifact-capability');
const {
  SHELL_FORBIDDEN_FLOOR,
  SHELL_DESTRUCTIVE_ASK,
} = require('@memda/agent/tools/shell-policy');

const DECISION_RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 });
const permissionBridgeStats = { allow: 0, ask: 0, deny: 0, plan_mismatch: 0 };

function actionCommand(action = {}) {
  return [action.effectiveExecutable, ...(action.effectiveArgv || [])].filter(Boolean).join(' ');
}

function isPathWithin(root, target) {
  if (!root || !target) return false;
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function matchingPermissionRule(rules, action, projectPath) {
  const command = actionCommand(action);
  let best = null;
  for (const rule of rules || []) {
    const tool = String(rule.tool_name || rule.toolName || '*');
    if (!['*', 'run_shell', 'Bash', 'bash'].includes(tool)) continue;
    const root = String(rule.project_path || rule.projectPath || '*');
    if (root !== '*' && !isPathWithin(root, projectPath)) continue;
    const pattern = String(rule.pattern || '*');
    if (pattern !== '*') {
      try {
        if (!(new RegExp(pattern, 'i')).test(command)) continue;
      } catch {
        continue;
      }
    }
    const ruleAction = String(rule.action || rule.list_type || 'ask').toLowerCase();
    const candidate = {
      action: ruleAction,
      decision: ruleAction,
      ruleId: rule.id || null,
      rule: `${tool} / ${pattern}`,
      decidedBy: 'permission-rules',
      reason: `Matched permission rule: ${tool} / ${pattern}`,
    };
    if (!best || (DECISION_RANK[candidate.decision] ?? 1) > (DECISION_RANK[best.decision] ?? 1)) {
      best = candidate;
    }
  }
  return best;
}

async function evaluateMemdaActionPlan({
  plan,
  rules = [],
  projectPath = '',
  sessionId = '',
  turnId = '',
  artifactCapabilities = [],
  artifactCapabilityVerifier = (capability) => {
    if (capability?.version === 2) {
      return process.env.CTM_ARTIFACT_CAPABILITY_V2_ACCEPT === '0'
        ? { valid: false, reason: 'v2_disabled' }
        : defaultArtifactAuthorityRegistry.verify(capability);
    }
    const legacySecret = process.env.CTM_ARTIFACT_CAPABILITY_V1_ACCEPT === '0'
      ? '' : (process.env.CTM_ARTIFACT_CAPABILITY_V1_SECRET || '');
    return verifyLegacyArtifactCapability(capability, legacySecret);
  },
  decideAction,
  recordStats = true,
}) {
  if (!validateShellActionPlan(plan)) {
    if (recordStats) {
      permissionBridgeStats.plan_mismatch += 1;
      permissionBridgeStats.ask += 1;
    }
    return {
      schema_version: 2,
      decision_id: `apd_${crypto.randomUUID()}`,
      decision: 'ask',
      class: 'opaque_ask',
      plan_hash: String(plan?.planHash || ''),
      parser_revision: String(plan?.parserRevision || ''),
      coverage: [],
      reason: 'Invalid or unsupported ShellActionPlan',
    };
  }
  const coverage = [];
  let terminal = 'allow';
  let terminalClass = 'explicit_allow';
  let terminalReason = 'Every action is covered';
  let terminalDecision = null;
  const validCapabilities = new Map((artifactCapabilities || []).filter((capability) => (
    artifactCapabilityVerifier(capability).valid
    && capability.projectRoot === plan.projectRoot
    && capability.sessionId === String(sessionId || '')
    && capability.turnId === String(turnId || '')
  )).map((capability) => [capability.path, capability]));
  for (const action of plan.actions) {
    let decision;
    const explicitPolicy = matchingPermissionRule(rules, action, projectPath);
    const executable = String(action.effectiveExecutable || '');
    const deleteTargets = (action.fileTargets || []).filter((target) => target.access === 'delete');
    const cleanupCapabilities = deleteTargets.map((target) => validCapabilities.get(target.path)).filter(Boolean);
    if (SHELL_FORBIDDEN_FLOOR.has(executable)) {
      decision = {
        decision: 'deny',
        decidedBy: 'shell-forbidden-floor',
        reason: `Denied: ${executable} is an immutable forbidden operation`,
        riskLevel: 'critical',
      };
    } else if (explicitPolicy && ['deny', 'ask'].includes(explicitPolicy.decision)) {
      decision = explicitPolicy;
    } else if (deleteTargets.length > 0 && cleanupCapabilities.length === deleteTargets.length) {
      decision = {
        decision: 'allow',
        decidedBy: 'artifact-capability',
        reason: 'Typed scratch-artifact capabilities cover every delete target',
        capabilityIds: cleanupCapabilities.map((capability) => capability.capabilityId),
      };
    } else if (SHELL_DESTRUCTIVE_ASK.has(executable)) {
      decision = {
        decision: 'ask',
        decidedBy: 'shell-destructive-floor',
        reason: `Approval required: ${executable} is a destructive operation`,
        riskLevel: 'high',
      };
    } else if (action.dynamic || action.opaqueReason) {
      decision = {
        decision: 'ask',
        decidedBy: 'action-plan',
        reason: action.opaqueReason || 'Dynamic action requires approval',
        riskLevel: 'high',
      };
    } else {
      decision = await decideAction(action, explicitPolicy);
    }
    const normalized = ['allow', 'ask', 'deny'].includes(decision?.decision) ? decision.decision : 'ask';
    coverage.push({
      action_index: action.index,
      decision: normalized,
      source: decision?.decidedBy || decision?.source || 'auto-review',
      rule_id: decision?.ruleId || null,
      capability_ids: decision?.capabilityIds || [],
      reason: decision?.reason || '',
    });
    if (DECISION_RANK[normalized] > DECISION_RANK[terminal]) {
      terminal = normalized;
      terminalDecision = decision;
      terminalClass = normalized === 'deny' ? 'explicit_deny' : 'explicit_ask';
      terminalReason = decision?.reason || `Action ${action.index} requires approval`;
    }
  }
  if (recordStats) permissionBridgeStats[terminal] += 1;
  return {
    schema_version: 2,
    decision_id: `apd_${crypto.randomUUID()}`,
    decision: terminal,
    class: terminalClass,
    plan_hash: plan.planHash,
    parser_revision: plan.parserRevision,
    coverage,
    reason: terminalReason,
    decided_by: terminalDecision?.decidedBy || (terminal === 'allow' ? 'action-plan' : 'auto-review'),
    risk_level: terminalDecision?.riskLevel || '',
    actionHash: terminalDecision?.actionHash || '',
    trace: terminalDecision?.trace || [],
    degraded: Boolean(terminalDecision?.degraded),
    scope: terminalDecision?.scope || 'once',
    capability_ids: coverage.flatMap((entry) => entry.capability_ids || []),
  };
}

function getPermissionBridgeStats() {
  return { ...permissionBridgeStats };
}

function applyMemdaPlanRollout(decision, env = process.env) {
  if (env.CTM_PERMISSION_PLAN_V2_ENFORCE_MEMDA !== '0' || decision?.decision !== 'allow') return decision;
  return {
    ...decision,
    decision: 'ask',
    class: 'rollout_conservative_ask',
    reason: 'Memda permission plan v2 enforcement is disabled; manual approval required',
    approval_options: ['allow_once', 'deny'],
    degraded: true,
  };
}

module.exports = {
  actionCommand,
  matchingPermissionRule,
  evaluateMemdaActionPlan,
  applyMemdaPlanRollout,
  getPermissionBridgeStats,
};
