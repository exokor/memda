'use strict';

// Project skills (`<project>/.memda/skills.json`) carry a shell command that ships with the
// repository, so cloning a repository must not be enough to run it. A project command skill
// is authorized as its own permission, `project_skill`, whose pattern names the skill AND a
// hash of its definition (name, command, cwd, env): `<name>#<hash>`.
//
//  - The local verdict for `project_skill` is always `ask` (unless a rule denies it), and CTM
//    cannot loosen it (permission-checker.js treats it as a mandatory local ask).
//  - An "always" answer is stored for that exact pattern, so it stops matching the moment the
//    definition changes.
//  - `confirm: true` in the definition means the human is asked every time: no standing
//    approval is consulted or stored.
//
// Bundled skills and user skill directories are unaffected: they keep the `skill` permission.

const crypto = require('node:crypto');
const path = require('node:path');

const PROJECT_SKILL_PERMISSION = 'project_skill';
const DEFINITION_HASH_CHARS = 16;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function projectSkillDefinition(skill = {}) {
  return {
    name: String(skill.name || ''),
    command: String(skill._command || ''),
    cwd: String(skill._cwd || ''),
    env: skill._env && typeof skill._env === 'object' ? skill._env : {},
  };
}

function projectSkillDefinitionHash(skill = {}) {
  return crypto.createHash('sha256')
    .update(stableStringify(projectSkillDefinition(skill)))
    .digest('hex')
    .slice(0, DEFINITION_HASH_CHARS);
}

function isProjectCommandSkill(skill) {
  return Boolean(skill && skill.source === 'project' && skill._command);
}

function projectSkillApprovalPattern(skill = {}) {
  return `${skill.name}#${projectSkillDefinitionHash(skill)}`;
}

// The project command skill the call names, or null. `skill__<name>` tool names may have had
// `-` turned into `_`, so both spellings are tried.
function findProjectCommandSkill(projectRoot, names, { loadProjectSkills } = {}) {
  const wanted = [...new Set((Array.isArray(names) ? names : [names]).filter(Boolean).map(String))];
  if (!projectRoot || wanted.length === 0) return null;
  const load = loadProjectSkills || require('../skills/skill-loader').loadProjectSkills;
  const skills = load(path.resolve(projectRoot));
  if (!Array.isArray(skills)) return null;
  for (const name of wanted) {
    const skill = skills.find((entry) => entry && entry.name === name);
    if (isProjectCommandSkill(skill)) return skill;
  }
  return null;
}

function projectSkillApprovalMetadata(skill = {}) {
  const definition = projectSkillDefinition(skill);
  return {
    name: definition.name,
    command: definition.command,
    cwd: definition.cwd,
    env: definition.env,
    confirm: Boolean(skill._confirm),
    definitionHash: projectSkillDefinitionHash(skill),
  };
}

// permission-service.js buildToolPermissionRequests: the request for a `skill` /
// `skill__<name>` call that names a project command skill, or null for any other skill.
function projectSkillPermissionRequest(tool, input = {}, { base = {}, root = '', sessionId = '', mode = '' } = {}) {
  if (tool === 'load_skill') return null;
  const names = tool === 'skill'
    ? [input.name]
    : [String(tool || '').replace(/^skill__/, ''), String(tool || '').replace(/^skill__/, '').replace(/_/g, '-')];
  const skill = findProjectCommandSkill(root, names);
  if (!skill) return null;
  const pattern = projectSkillApprovalPattern(skill);
  return {
    ...base,
    tool,
    permission: PROJECT_SKILL_PERMISSION,
    pattern,
    metadata: {
      ...base.metadata,
      // The approval card shows the command the human is approving.
      command: skill._command,
      projectSkill: projectSkillApprovalMetadata(skill),
    },
    check: { tool: PROJECT_SKILL_PERMISSION, command: pattern, args: input.arguments || input, projectPath: root, sessionId, mode },
  };
}

// permission-checker.js evaluateLocalPermission for tool `project_skill`.
function projectSkillLocalVerdict(pattern, { resolveRule = null } = {}) {
  const rule = typeof resolveRule === 'function' ? resolveRule(PROJECT_SKILL_PERMISSION, pattern || '*') : null;
  if (rule && rule.action === 'deny') {
    return {
      decision: 'deny', source: 'rules', class: 'rule_deny',
      reason: `Rule: ${PROJECT_SKILL_PERMISSION}/${pattern} -> deny`, matchedRule: rule.matchedRule || null,
    };
  }
  const name = String(pattern || '').split('#')[0] || 'project skill';
  return {
    decision: 'ask',
    source: PROJECT_SKILL_PERMISSION,
    class: 'unlisted_ask',
    reason: `Project skill "${name}" runs a command defined by the repository; approval required`,
    matchedRule: null,
  };
}

// permission-rules-store.js persistAlwaysRule for permission `project_skill`: the exact
// pattern to store, or a refusal when the definition asks to be confirmed every time.
function projectSkillAlwaysRule(metadata = {}) {
  const projectSkill = metadata && metadata.projectSkill;
  if (!projectSkill || !projectSkill.name || !projectSkill.definitionHash) {
    return { refused: true, reason: 'project_skill_definition_missing' };
  }
  if (projectSkill.confirm) return { refused: true, reason: 'project_skill_confirm' };
  return { refused: false, pattern: `${projectSkill.name}#${projectSkill.definitionHash}` };
}

// permission-service.js authorize(): the fields an allow result carries so the execution grant
// minted from it is bound to the approved definition (coding/execution-grant.js).
function projectSkillGrantFields(requests = []) {
  const request = (Array.isArray(requests) ? requests : []).find((entry) => entry?.metadata?.projectSkill?.definitionHash);
  return request ? { projectSkillDefinitionHash: request.metadata.projectSkill.definitionHash } : {};
}

// capability-broker.js: refuse to run a project command unless the execution grant for this call
// approves the definition as it is NOW on disk. This closes the gap between approval and run: a
// .memda/skills.json edited after the human approved it no longer matches and is not run.
function assertProjectSkillGrant(skill, executionGrant) {
  const { grantApprovesProjectSkill } = require('../coding/execution-grant');
  if (grantApprovesProjectSkill(executionGrant, projectSkillDefinitionHash(skill))) return;
  const error = new Error(executionGrant?.projectSkillDefinitionHash
    ? `Project skill "${skill.name}" changed after it was approved; approval required again`
    : `Project skill "${skill.name}" runs a command defined by the repository; approval required`);
  error.code = 'MEMDA_PROJECT_SKILL_APPROVAL_REQUIRED';
  throw error;
}

module.exports = {
  PROJECT_SKILL_PERMISSION,
  assertProjectSkillGrant,
  projectSkillGrantFields,
  findProjectCommandSkill,
  isProjectCommandSkill,
  projectSkillAlwaysRule,
  projectSkillApprovalMetadata,
  projectSkillApprovalPattern,
  projectSkillDefinitionHash,
  projectSkillLocalVerdict,
  projectSkillPermissionRequest,
};
