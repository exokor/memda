'use strict';

const crypto = require('crypto');
const { normalizeTargetPaths } = require('./requirement-targets');
const { isActionRequiredPrompt } = require('../prompt-intent');

const ObjectiveMode = Object.freeze({
  MUTATION: 'mutation',
  READ_ONLY: 'read_only',
  MIXED: 'mixed',
});

const RequirementSource = Object.freeze({
  USER: 'user',
  USER_STEERING: 'user_steering',
});

const RequirementKind = Object.freeze({
  DELIVERABLE: 'deliverable',
  BEHAVIOR: 'behavior',
  VERIFICATION: 'verification',
  COVERAGE: 'coverage',
  CONSTRAINT: 'constraint',
});

const ProofPolicy = Object.freeze({
  ARTIFACT: 'artifact',
  EXTERNAL_ACTION: 'external_action',
  RUNTIME_CHECK: 'runtime_check',
  READ_EVIDENCE: 'read_evidence',
  EXPLICIT_USER_ACK: 'explicit_user_ack',
});

const ProofPolicyOrigin = Object.freeze({
  EXPLICIT_REQUEST: 'explicit_request',
  LEGACY_DEFAULT: 'legacy_default',
});

function requiresExternalActionProof(text, intentKind = '') {
  const kind = String(intentKind || '').trim().toLowerCase();
  if (['external_action', 'external-action', 'publish', 'deploy', 'push', 'send'].includes(kind)) return true;
  const value = String(text || '').toLowerCase();
  return /\b(?:publish|deploy|push|upload|send|post|submit|release|schedule)\b/.test(value)
    || /\b(?:open|create)\s+(?:an?\s+)?(?:pull request|pr|issue|ticket)\b/.test(value);
}

const RequirementStatus = Object.freeze({
  CURRENT: 'current',
  SUPERSEDED: 'superseded',
});

function assertEnum(enumName, enumObject, value) {
  if (!Object.values(enumObject).includes(value)) {
    throw new TypeError(`unknown ${enumName}: ${String(value)}`);
  }
  return value;
}

function requiredString(value, name, { preserve = false } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return preserve ? value : value.trim();
}

function optionalString(value, name) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string or null`);
  return value;
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function objectiveHash(objectiveText) {
  return crypto.createHash('sha256').update(objectiveText, 'utf8').digest('hex');
}

function stableRequirementId({ objectiveHash: contractObjectiveHash, source, sourceSpan = null, text }) {
  const normalizedObjectiveHash = requiredString(contractObjectiveHash, 'objectiveHash');
  const normalizedSource = assertEnum('RequirementSource', RequirementSource, source);
  const exactText = requiredString(text, 'requirement.text', { preserve: true });
  const span = sourceSpan == null
    ? null
    : { start: sourceSpan.start, end: sourceSpan.end };
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify({
      objectiveHash: normalizedObjectiveHash,
      source: normalizedSource,
      sourceSpan: span,
      text: exactText,
    }), 'utf8')
    .digest('hex')
    .slice(0, 20);
  return `req_${digest}`;
}

function normalizeSourceSpan(value, objectiveText, requirementText, source) {
  if (value == null) return null;
  if (!value || !Number.isSafeInteger(value.start) || !Number.isSafeInteger(value.end)
    || value.start < 0 || value.end <= value.start || value.end > objectiveText.length) {
    throw new TypeError('requirement.sourceSpan must be a valid half-open range in objectiveText');
  }
  const sourceSpan = { start: value.start, end: value.end };
  if (source === RequirementSource.USER
    && objectiveText.slice(sourceSpan.start, sourceSpan.end) !== requirementText) {
    throw new TypeError('requirement.sourceSpan must select the exact user text');
  }
  return sourceSpan;
}

function normalizeRequirement(raw, objectiveText, hash) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('requirement must be an object');
  }
  const text = requiredString(raw.text, 'requirement.text', { preserve: true });
  const source = assertEnum('RequirementSource', RequirementSource, raw.source);
  const sourceSpan = normalizeSourceSpan(raw.sourceSpan, objectiveText, text, source);
  const kind = assertEnum('RequirementKind', RequirementKind, raw.kind);
  const proofPolicy = assertEnum('ProofPolicy', ProofPolicy, raw.proofPolicy);
  const targetPaths = Object.hasOwn(raw, 'targetPaths')
    ? { targetPaths: normalizeTargetPaths(raw.targetPaths) }
    : {};
  const provenance = Object.hasOwn(raw, 'proofPolicyOrigin')
    ? { proofPolicyOrigin: assertEnum('ProofPolicyOrigin', ProofPolicyOrigin, raw.proofPolicyOrigin) }
    : {};
  const status = assertEnum(
    'RequirementStatus',
    RequirementStatus,
    raw.status == null ? RequirementStatus.CURRENT : raw.status
  );
  const supersededBy = optionalString(raw.supersededBy, 'requirement.supersededBy');
  if (status === RequirementStatus.CURRENT && supersededBy !== null) {
    throw new TypeError('a current requirement cannot have supersededBy');
  }
  if (status === RequirementStatus.SUPERSEDED && !supersededBy) {
    throw new TypeError('a superseded requirement requires supersededBy');
  }
  const requirementId = raw.requirementId == null
    ? stableRequirementId({ objectiveHash: hash, source, sourceSpan, text })
    : requiredString(raw.requirementId, 'requirement.requirementId');
  return {
    requirementId,
    text,
    source,
    sourceSpan,
    kind,
    proofPolicy,
    ...provenance,
    ...targetPaths,
    status,
    supersededBy,
  };
}

function normalizeCreatedFrom(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('createdFrom must be an object');
  }
  return {
    sessionId: requiredString(raw.sessionId, 'createdFrom.sessionId'),
    runtimeTurnId: requiredString(raw.runtimeTurnId, 'createdFrom.runtimeTurnId'),
    inputId: requiredString(raw.inputId, 'createdFrom.inputId'),
  };
}

function clauseRanges(objectiveText) {
  const ranges = [];
  const boundary = /[.!?;\n]+|\b(?:and|then|also|plus)\b/gi;
  let start = 0;
  for (let match = boundary.exec(objectiveText); match; match = boundary.exec(objectiveText)) {
    ranges.push({ start, end: match.index });
    start = match.index + match[0].length;
  }
  ranges.push({ start, end: objectiveText.length });
  return ranges;
}

function trimmedRange(objectiveText, range) {
  let { start, end } = range;
  while (start < end && /\s/.test(objectiveText[start])) start += 1;
  while (end > start && /\s/.test(objectiveText[end - 1])) end -= 1;
  return { start, end };
}

function unmappedObjectiveClauses(objectiveText, requirements) {
  const covered = new Uint8Array(objectiveText.length);
  for (const requirement of requirements) {
    if (requirement.source !== RequirementSource.USER || requirement.sourceSpan == null) continue;
    covered.fill(1, requirement.sourceSpan.start, requirement.sourceSpan.end);
  }
  const residual = [];
  for (const rawRange of clauseRanges(objectiveText)) {
    const range = trimmedRange(objectiveText, rawRange);
    if (range.start === range.end) continue;
    const text = objectiveText.slice(range.start, range.end);
    let hasUnmappedMeaningfulText = false;
    for (let index = range.start; index < range.end; index += 1) {
      if (/[\p{L}\p{N}]/u.test(objectiveText[index]) && covered[index] === 0) {
        hasUnmappedMeaningfulText = true;
        break;
      }
    }
    if (hasUnmappedMeaningfulText) residual.push(text);
  }
  return residual;
}

function residualKey(value) {
  return value.toLowerCase().replace(/\s+/g, ' ').replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/g, '');
}

function parseObjectiveContract(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('ObjectiveContract must be an object');
  }
  const contractVersion = positiveInteger(raw.contractVersion, 'contractVersion');
  const objectiveText = requiredString(raw.objectiveText, 'objectiveText', { preserve: true });
  const hash = objectiveHash(objectiveText);
  if (raw.objectiveHash != null && raw.objectiveHash !== hash) {
    throw new TypeError('objectiveHash does not match exact objectiveText');
  }
  const mode = assertEnum('ObjectiveMode', ObjectiveMode, raw.mode);
  if (!Array.isArray(raw.requirements)) throw new TypeError('requirements must be an array');
  const requirements = raw.requirements.map((requirement) => normalizeRequirement(requirement, objectiveText, hash));
  const requirementIds = new Set();
  for (const requirement of requirements) {
    if (requirementIds.has(requirement.requirementId)) {
      throw new TypeError(`duplicate requirementId: ${requirement.requirementId}`);
    }
    requirementIds.add(requirement.requirementId);
  }
  const requirementsById = new Map(requirements.map((requirement) => [requirement.requirementId, requirement]));
  for (const requirement of requirements) {
    if (requirement.status !== RequirementStatus.SUPERSEDED) continue;
    if (requirement.supersededBy === requirement.requirementId) {
      throw new TypeError(`requirement ${requirement.requirementId} supersededBy must name a distinct replacement`);
    }
    const replacement = requirementsById.get(requirement.supersededBy);
    if (!replacement) {
      throw new TypeError(`requirement ${requirement.requirementId} supersededBy references unknown replacement ${requirement.supersededBy}`);
    }
    if (replacement.status !== RequirementStatus.CURRENT) {
      throw new TypeError(`requirement ${requirement.requirementId} supersededBy must target a current replacement`);
    }
    if (replacement.source !== RequirementSource.USER_STEERING) {
      throw new TypeError(`requirement ${requirement.requirementId} supersededBy replacement must be sourced from user_steering`);
    }
  }

  const residualInput = raw.residualText == null ? [] : raw.residualText;
  if (!Array.isArray(residualInput)) throw new TypeError('residualText must be an array');
  const residualText = residualInput.map((clause, index) => (
    requiredString(clause, `residualText[${index}]`, { preserve: true })
  ));
  const residualKeys = new Set(residualText.map(residualKey));
  for (const clause of unmappedObjectiveClauses(objectiveText, requirements)) {
    const key = residualKey(clause);
    if (residualKeys.has(key)) continue;
    residualKeys.add(key);
    residualText.push(clause);
  }

  const currentIds = new Set(requirements
    .filter((requirement) => requirement.status === RequirementStatus.CURRENT)
    .map((requirement) => requirement.requirementId));
  const commandInput = raw.explicitVerificationCommands == null ? [] : raw.explicitVerificationCommands;
  if (!Array.isArray(commandInput)) throw new TypeError('explicitVerificationCommands must be an array');
  const explicitVerificationCommands = commandInput.map((command, index) => {
    if (!command || typeof command !== 'object' || Array.isArray(command)) {
      throw new TypeError(`explicitVerificationCommands[${index}] must be an object`);
    }
    const requirementId = requiredString(
      command.requirementId,
      `explicitVerificationCommands[${index}].requirementId`
    );
    if (!currentIds.has(requirementId)) {
      throw new TypeError(`explicitVerificationCommands[${index}] references unknown requirement ${requirementId}`);
    }
    return {
      command: requiredString(command.command, `explicitVerificationCommands[${index}].command`, { preserve: true }),
      cwdHint: optionalString(command.cwdHint, `explicitVerificationCommands[${index}].cwdHint`),
      requirementId,
    };
  });

  return deepFreeze({
    contractVersion,
    objectiveText,
    objectiveHash: hash,
    mode,
    requirements,
    residualText,
    explicitVerificationCommands,
    createdFrom: normalizeCreatedFrom(raw.createdFrom),
  });
}

function objectivePolicyForRequest(request = {}, objectiveText = '') {
  const intent = request.codingIntent && typeof request.codingIntent === 'object'
    ? request.codingIntent
    : (request.intent && typeof request.intent === 'object' ? request.intent : {});
  const kind = String(intent.kind || intent.type || '').trim().toLowerCase();
  const mode = String(request.mode || '').trim().toLowerCase();
  const readOnly = intent.readOnly === true
    || intent.read_only === true
    || intent.expectsChange === false
    || intent.expects_change === false
    || ['read_only', 'readonly', 'review', 'plan', 'summary', 'diagnose'].includes(kind)
    || ['review', 'plan', 'summary', 'diagnose'].includes(mode);
  if (readOnly) {
    return {
      mode: ObjectiveMode.READ_ONLY,
      requirementKind: RequirementKind.BEHAVIOR,
      proofPolicy: ProofPolicy.READ_EVIDENCE,
    };
  }
  if (requiresExternalActionProof(objectiveText, kind)) {
    return {
      mode: ObjectiveMode.MUTATION,
      requirementKind: RequirementKind.DELIVERABLE,
      proofPolicy: ProofPolicy.EXTERNAL_ACTION,
    };
  }
  if (kind === 'mixed' || mode === 'mixed') {
    return {
      mode: ObjectiveMode.MIXED,
      requirementKind: RequirementKind.BEHAVIOR,
      proofPolicy: ProofPolicy.RUNTIME_CHECK,
    };
  }
  // No explicit intent kind and the default/build mode: fall back to the
  // same keyword classifier the orchestrator uses to decide whether a
  // subtask needs a file change. Without this, every plain question
  // ("what restaurants...") defaults to MUTATION/DELIVERABLE/ARTIFACT below
  // purely because no live caller sets request.codingIntent and
  // request.mode defaults to 'build' (see
  // packages/agent/coding/ordinary-finalization-adapter.js's post-hoc downgrade,
  // which exists only to paper over this).
  const expectsChange = intent.expectsChange === true || intent.expects_change === true;
  if (!kind && !expectsChange && (mode === '' || mode === 'build') && !isActionRequiredPrompt(objectiveText, { mode })) {
    return {
      mode: ObjectiveMode.READ_ONLY,
      requirementKind: RequirementKind.BEHAVIOR,
      proofPolicy: ProofPolicy.READ_EVIDENCE,
    };
  }
  return {
    mode: ObjectiveMode.MUTATION,
    requirementKind: RequirementKind.DELIVERABLE,
    proofPolicy: ProofPolicy.ARTIFACT,
    proofPolicyOrigin: expectsChange ? ProofPolicyOrigin.EXPLICIT_REQUEST : ProofPolicyOrigin.LEGACY_DEFAULT,
  };
}

function createObjectiveContractForRequest({
  objectiveText,
  contractVersion = 1,
  sessionId,
  runtimeTurnId,
  source = RequirementSource.USER,
  request = {},
} = {}) {
  const text = requiredString(objectiveText, 'objectiveText', { preserve: true });
  const codingIntent = request?.codingIntent && typeof request.codingIntent === 'object' && !Array.isArray(request.codingIntent)
    ? request.codingIntent
    : {};
  const artifactTargets = Object.hasOwn(codingIntent, 'artifactTargets')
    ? normalizeTargetPaths(codingIntent.artifactTargets)
    : null;
  const policy = objectivePolicyForRequest(request, text);
  return parseObjectiveContract({
    contractVersion,
    objectiveText: text,
    mode: policy.mode,
    requirements: [{
      text,
      source,
      sourceSpan: source === RequirementSource.USER ? { start: 0, end: text.length } : null,
      kind: policy.requirementKind,
      proofPolicy: policy.proofPolicy,
      ...(Object.hasOwn(policy, 'proofPolicyOrigin') ? { proofPolicyOrigin: policy.proofPolicyOrigin } : {}),
      ...(policy.proofPolicy === ProofPolicy.ARTIFACT && artifactTargets ? { targetPaths: artifactTargets } : {}),
      status: RequirementStatus.CURRENT,
      supersededBy: null,
    }],
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId, runtimeTurnId, inputId: runtimeTurnId },
  });
}

module.exports = {
  ObjectiveMode,
  RequirementSource,
  RequirementKind,
  ProofPolicy,
  ProofPolicyOrigin,
  RequirementStatus,
  createObjectiveContractForRequest,
  objectivePolicyForRequest,
  requiresExternalActionProof,
  parseObjectiveContract,
  stableRequirementId,
};
