'use strict';

const crypto = require('crypto');

const DECISION_RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 });
const VALID_SCOPES = new Set(['once', 'session', 'project', 'durable']);

function stableValue(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value)) return { type: 'buffer', sha256: digest(value) };
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) result[key] = stableValue(value[key]);
    }
    return result;
  }
  return String(value ?? '');
}

function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

function digest(value) {
  const input = Buffer.isBuffer(value) ? value : Buffer.from(stableStringify(value));
  return crypto.createHash('sha256').update(input).digest('hex');
}

function normalizeProvider(value) {
  const provider = String(value || 'unknown').trim().toLowerCase().replace(/[_\s-]+/g, '');
  if (provider === 'memda' || provider === 'memdacoding') return 'memda';
  if (provider === 'claudecode') return 'claude';
  return provider || 'unknown';
}

function inferKind(tool) {
  const normalized = String(tool || '').toLowerCase();
  if (normalized === 'run_shell' || normalized === 'bash' || normalized === 'shell') return 'shell';
  if (normalized === 'read_file' || normalized === 'read') return 'file.read';
  if (['write_file', 'edit_file', 'multi_edit', 'apply_patch', 'write', 'edit'].includes(normalized)) return 'file.write';
  if (normalized === 'write_outside_root') return 'file.external-write';
  if (normalized === 'mcp_call' || normalized.startsWith('mcp__')) return 'mcp';
  if (normalized === 'skill' || normalized === 'load_skill' || normalized.startsWith('skill__')) return 'skill';
  if (['mail_send', 'mail_reply', 'slack_send_message', 'applescript'].includes(normalized)) return 'external-action';
  return 'tool';
}

function normalizeEnvironment(env) {
  if (!env || typeof env !== 'object') return [];
  return Object.keys(env).sort().map((name) => ({
    name,
    valueHash: digest(String(env[name] ?? '')),
  }));
}

function normalizeFiles(files) {
  if (!Array.isArray(files)) return [];
  return files.map((file) => {
    if (typeof file === 'string') return { path: file, access: '' };
    return {
      path: String(file?.path || ''),
      access: String(file?.access || ''),
    };
  }).filter((file) => file.path).sort((a, b) => {
    const byPath = a.path.localeCompare(b.path);
    return byPath || a.access.localeCompare(b.access);
  });
}

function normalizeTargets(targets) {
  if (!Array.isArray(targets)) return [];
  return [...new Set(targets.map((target) => String(target || '').trim()).filter(Boolean))].sort();
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function createActionEnvelope(input = {}) {
  const toolInput = input.input && typeof input.input === 'object' ? input.input : {};
  const payload = {
    schemaVersion: 1,
    provider: normalizeProvider(input.provider),
    actor: String(input.actor || input.agent || ''),
    tool: String(input.tool || input.toolName || ''),
    kind: String(input.kind || inferKind(input.tool || input.toolName)),
    command: String(input.command || ''),
    argv: Array.isArray(input.argv) ? input.argv.map((part) => String(part)) : [],
    cwd: String(input.cwd || ''),
    projectRoot: String(input.projectRoot || input.project_path || ''),
    files: normalizeFiles(input.files),
    networkTargets: normalizeTargets(input.networkTargets || input.network_targets),
    mcp: {
      server: String(input.mcp?.server || input.mcpServer || ''),
      tool: String(input.mcp?.tool || input.mcpTool || ''),
    },
    environment: normalizeEnvironment(input.env || input.environment),
    inputHash: digest(toolInput),
    sessionId: String(input.sessionId || input.session_id || ''),
    turnId: String(input.turnId || input.turn_id || ''),
    callId: String(input.callId || input.call_id || input.toolCallId || ''),
    approvalId: String(input.approvalId || input.approval_id || ''),
  };
  return deepFreeze({ ...payload, actionHash: digest(payload) });
}

function validateActionEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || !envelope.actionHash) {
    return { valid: false, reason: 'missing_hash' };
  }
  const { actionHash, ...payload } = envelope;
  if (digest(payload) !== actionHash) return { valid: false, reason: 'hash_mismatch' };
  return { valid: true, reason: 'match' };
}

function normalizeDecision(value) {
  const decision = String(value || 'ask').toLowerCase();
  return Object.hasOwn(DECISION_RANK, decision) ? decision : 'ask';
}

function mergeDecision(left, right) {
  const a = normalizeDecision(left);
  const b = normalizeDecision(right);
  return DECISION_RANK[a] >= DECISION_RANK[b] ? a : b;
}

function createDecisionPlan({
  envelope,
  decision = 'ask',
  scope = 'once',
  riskLevel = 'unknown',
  decidedBy = 'kernel',
  reason = '',
  trace = [],
  degraded = false,
  expiresAt = null,
  constraints = [],
  ...metadata
} = {}) {
  if (!envelope?.actionHash) throw new TypeError('DecisionPlan requires an ActionEnvelope');
  const normalizedConstraints = Array.isArray(constraints)
    ? constraints.map((constraint) => stableValue(constraint || {}))
    : [];
  let effectiveDecision = normalizeDecision(decision);
  for (const constraint of normalizedConstraints) {
    if (constraint && constraint.decision) effectiveDecision = mergeDecision(effectiveDecision, constraint.decision);
  }
  const plan = {
    ...stableValue(metadata),
    schemaVersion: 1,
    decision: effectiveDecision,
    scope: VALID_SCOPES.has(scope) ? scope : 'once',
    actionHash: envelope.actionHash,
    riskLevel: String(riskLevel || 'unknown'),
    decidedBy: String(decidedBy || 'kernel'),
    reason: String(reason || ''),
    trace: Array.isArray(trace) ? trace.map((entry) => stableValue(entry || {})) : [],
    degraded: Boolean(degraded),
    expiresAt: expiresAt !== null && expiresAt !== undefined && expiresAt !== '' && Number.isFinite(Number(expiresAt))
      ? Number(expiresAt)
      : null,
    constraints: normalizedConstraints,
  };
  return deepFreeze(plan);
}

function validateDecisionBinding(plan, action, { now = Date.now() } = {}) {
  if (!plan || plan.decision !== 'allow') return { valid: false, reason: 'not_allowed' };
  if (plan.expiresAt !== null && Number(now) > Number(plan.expiresAt)) {
    return { valid: false, reason: 'expired' };
  }
  const envelope = action?.actionHash ? action : createActionEnvelope(action || {});
  if (plan.actionHash !== envelope.actionHash) return { valid: false, reason: 'action_changed' };
  return { valid: true, reason: 'match' };
}

module.exports = {
  createActionEnvelope,
  createDecisionPlan,
  deepFreeze,
  digest,
  mergeDecision,
  normalizeDecision,
  stableStringify,
  validateActionEnvelope,
  validateDecisionBinding,
};
