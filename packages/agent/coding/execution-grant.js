'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const {
  ensureExecutionGrantSecret,
  warnIfPortableGrantsDisabled,
} = require('../lib/execution-grant-secret');

const issuedGrants = new WeakSet();
const consumedGrantIds = new Map();
const DEFAULT_GRANT_TTL_MS = 120_000;
const executionGrantStats = {
  issued: 0,
  consumed: 0,
  rejected: 0,
  replayRejected: 0,
  runnerDivergence: 0,
};

function getExecutionGrantStats() {
  return { ...executionGrantStats };
}

function resetExecutionGrantStats() {
  for (const key of Object.keys(executionGrantStats)) executionGrantStats[key] = 0;
}

function grantSecret() {
  return ensureExecutionGrantSecret(process.env);
}

function grantTtlMs() {
  const value = Number(process.env.MEMDA_EXEC_GRANT_TTL_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_GRANT_TTL_MS;
}

function grantPayload(grant) {
  return [
    grant.version,
    grant.grantId,
    grant.actionHash,
    grant.decisionId || '',
    grant.planHash || '',
    grant.permissionContextId || '',
    JSON.stringify(grant.capabilityIds || []),
    grant.issuedAtMs,
    grant.expiresAtMs,
    // Signed only when present, so grants without a project-skill binding keep their payload.
    ...(grant.projectSkillDefinitionHash ? [grant.projectSkillDefinitionHash] : []),
  ].join('.');
}

function signGrant(grant) {
  return crypto.createHmac('sha256', grantSecret()).update(grantPayload(grant)).digest('hex');
}

function safeSignatureEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const left = Buffer.from(actual, 'hex');
  const right = Buffer.from(expected, 'hex');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function scopedInput(tool, input = {}, cwd = '') {
  if (tool === 'run_shell') {
    return {
      command: String(input.command || ''),
      args: Array.isArray(input.args) ? input.args.map(String) : null,
      cwd: path.resolve(input.cwd || cwd || process.cwd()),
      background: Boolean(input.background),
      persist: Boolean(input.persist),
    };
  }
  if (['read_file', 'write_file', 'edit_file', 'multi_edit'].includes(tool)) {
    return { file_path: path.resolve(input.file_path || input.path || cwd || process.cwd()) };
  }
  return stableValue(input);
}

function executionScopeFingerprint({ tool = '', input = {}, cwd = '', projectRoot = '' } = {}) {
  const scope = {
    tool: String(tool),
    projectRoot: path.resolve(projectRoot || cwd || process.cwd()),
    input: scopedInput(String(tool), input, cwd),
  };
  return crypto.createHash('sha256').update(JSON.stringify(stableValue(scope))).digest('hex');
}

function issueExecutionGrant(scope = {}, metadata = {}) {
  const issuedAtMs = Date.now();
  const unsigned = {
    version: 2,
    grantId: crypto.randomUUID(),
    actionHash: executionScopeFingerprint(scope),
    issuedAtMs,
    expiresAtMs: issuedAtMs + grantTtlMs(),
    permissionContextId: String(metadata.permissionContextId || metadata.permission_context_id || ''),
    decisionId: String(metadata.decisionId || metadata.decision_id || ''),
    planHash: String(metadata.planHash || metadata.plan_hash || ''),
    capabilityIds: Object.freeze([...(metadata.capabilityIds || metadata.capability_ids
      || (metadata.artifactCapabilities || []).map((capability) => capability.capabilityId) || [])].map(String).sort()),
    // The approved project-skill definition (tools/project-skill-approval.js); the skill runner
    // refuses to run a definition whose hash differs from the one the human approved.
    ...(metadata.projectSkillDefinitionHash ? { projectSkillDefinitionHash: String(metadata.projectSkillDefinitionHash) } : {}),
  };
  const grant = Object.freeze({
    ...unsigned,
    sig: signGrant(unsigned),
  });
  issuedGrants.add(grant);
  executionGrantStats.issued += 1;
  return grant;
}

function pruneConsumedGrants(now = Date.now()) {
  for (const [grantId, expiresAtMs] of consumedGrantIds) {
    if (expiresAtMs <= now) consumedGrantIds.delete(grantId);
  }
}

function validateExecutionGrantDetailed(grant, scope = {}, expected = {}) {
  if (!grant || typeof grant !== 'object') return { valid: false, reason: 'no_grant' };
  pruneConsumedGrants();
  if (consumedGrantIds.has(String(grant.grantId || ''))) return { valid: false, reason: 'grant_consumed' };
  const actionHash = executionScopeFingerprint(scope);
  if (grant.actionHash !== actionHash) return { valid: false, reason: 'grant_mismatch' };
  const expectedDecisionId = String(expected.decisionId || expected.decision_id || '');
  const expectedPlanHash = String(expected.planHash || expected.plan_hash || '');
  if ((expectedDecisionId && grant.decisionId !== expectedDecisionId)
      || (expectedPlanHash && grant.planHash !== expectedPlanHash)) {
    return { valid: false, reason: 'grant_mismatch' };
  }
  if (!Number.isFinite(grant.issuedAtMs) || !Number.isFinite(grant.expiresAtMs)) {
    return { valid: false, reason: 'grant_mismatch' };
  }
  if (grant.expiresAtMs <= grant.issuedAtMs || Date.now() >= grant.expiresAtMs) {
    return { valid: false, reason: 'grant_expired' };
  }
  return isAuthenticGrant(grant) ? { valid: true, reason: '' } : { valid: false, reason: 'grant_mismatch' };
}

// Issued by this process, or (portable grants) carrying a valid signature.
function isAuthenticGrant(grant) {
  if (issuedGrants.has(grant)) return true;
  if (process.env.MEMDA_EXEC_GRANT_PORTABLE === '0') return false;
  return grant.version === 2 && safeSignatureEqual(grant.sig, signGrant(grant));
}

// True when `grant` is a genuine, unexpired grant issued for an approval of exactly this
// project-skill definition hash. It does not consume the grant.
function grantApprovesProjectSkill(grant, definitionHash) {
  if (!grant || typeof grant !== 'object' || !definitionHash) return false;
  if (grant.projectSkillDefinitionHash !== definitionHash) return false;
  if (!Number.isFinite(grant.expiresAtMs) || Date.now() >= grant.expiresAtMs) return false;
  return isAuthenticGrant(grant);
}

function validateExecutionGrant(grant, scope = {}) {
  return validateExecutionGrantDetailed(grant, scope).valid;
}

function consumeExecutionGrant(grant, scope = {}, expected = {}) {
  const validation = validateExecutionGrantDetailed(grant, scope, expected);
  if (!validation.valid) {
    executionGrantStats.rejected += 1;
    if (validation.reason === 'grant_consumed') executionGrantStats.replayRejected += 1;
    if (validation.reason === 'grant_mismatch') executionGrantStats.runnerDivergence += 1;
    return validation;
  }
  consumedGrantIds.set(String(grant.grantId), Number(grant.expiresAtMs));
  executionGrantStats.consumed += 1;
  return { valid: true, reason: '' };
}

module.exports = {
  executionScopeFingerprint,
  issueExecutionGrant,
  validateExecutionGrant,
  validateExecutionGrantDetailed,
  consumeExecutionGrant,
  grantApprovesProjectSkill,
  ensureExecutionGrantSecret,
  warnIfPortableGrantsDisabled,
  getExecutionGrantStats,
  resetExecutionGrantStats,
  DEFAULT_GRANT_TTL_MS,
};
