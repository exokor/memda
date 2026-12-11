'use strict';

const crypto = require('crypto'); const { projectFinalizationEvidenceRefs } = require('./finalization-adapter');
const {
  ProofPolicy,
  RequirementStatus,
  parseObjectiveContract,
} = require('./objective-contract');
const EDIT_TOOLS = new Set([
  'apply_patch', 'edit_file', 'write_file', 'delete_file', 'move_file', 'rename_file',
]);
const READ_TOOLS = new Set([
  'read_file', 'get_file', 'view_file', 'search_files', 'search_code', 'list_files',
  'glob', 'grep', 'find', 'view_image',
]);
const SHELL_TOOLS = new Set(['run_shell', 'exec_command', 'shell', 'bash']);
const TRUSTED_EMITTED_FACT_TYPES = new Set(['review_completed']);

class EvidenceSourceConflictError extends Error {
  constructor(sourceEventId) {
    super(`conflicting evidence payload for source event: ${sourceEventId}`);
    this.name = 'EvidenceSourceConflictError';
    this.code = 'EVIDENCE_SOURCE_CONFLICT';
    this.sourceEventId = sourceEventId;
  }
}

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value.trim();
}

function safeInteger(value, name, { min = 0 } = {}) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new TypeError(`${name} must be a safe integer >= ${min}`);
  }
  return value;
}

function stableValue(value, name = 'value', seen = new Set()) {
  if (value == null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${name} must contain finite numbers`);
    return value;
  }
  if (!isPlainRecord(value) && !Array.isArray(value)) {
    throw new TypeError(`${name} must contain only arrays and plain objects`);
  }
  if (seen.has(value)) throw new TypeError(`${name} must not contain cycles`);
  seen.add(value);
  let normalized;
  if (Array.isArray(value)) {
    normalized = value.map((item, index) => stableValue(item, `${name}[${index}]`, seen));
  } else {
    normalized = {};
    for (const key of Object.keys(value).sort()) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new TypeError(`${name} contains unsafe key: ${key}`);
      }
      normalized[key] = stableValue(value[key], `${name}.${key}`, seen);
    }
  }
  seen.delete(value);
  return normalized;
}

function stableJson(value, name) {
  return JSON.stringify(stableValue(value, name));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hashLength(hash, tag, length) {
  hash.update(`${tag}:${length}:`, 'ascii');
}

function hashStringBytes(hash, value, tag = 'string') {
  hashLength(hash, tag, value.length * 2);
  const charactersPerChunk = 32 * 1024;
  for (let offset = 0; offset < value.length; offset += charactersPerChunk) {
    hash.update(Buffer.from(value.slice(offset, offset + charactersPerChunk), 'utf16le'));
  }
}

// Hashes the exact trusted runtime payload without building a second giant
// canonical JSON string. Buffer and typed-array bytes stream directly; large
// strings are encoded in bounded chunks. Type and length framing prevents
// concatenation ambiguity while sorted object keys make replay deterministic.
function canonicalSourceDigest(value) {
  const hash = crypto.createHash('sha256');
  const seen = new Set();
  const visit = (current, name) => {
    if (current === null) { hash.update('null;', 'ascii'); return; }
    if (current === undefined) { hash.update('undefined;', 'ascii'); return; }
    if (typeof current === 'string') { hashStringBytes(hash, current); return; }
    if (typeof current === 'boolean') {
      hash.update(current ? 'boolean:1;' : 'boolean:0;', 'ascii');
      return;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new TypeError(`${name} must contain finite numbers`);
      hash.update(`number:${Object.is(current, -0) ? '-0' : String(current)};`, 'ascii');
      return;
    }
    if (Buffer.isBuffer(current) || ArrayBuffer.isView(current)) {
      const bytes = Buffer.isBuffer(current)
        ? current
        : Buffer.from(current.buffer, current.byteOffset, current.byteLength);
      hashLength(hash, 'bytes', bytes.length);
      hash.update(bytes);
      return;
    }
    if (!Array.isArray(current) && !isPlainRecord(current)) {
      throw new TypeError(`${name} must contain only bytes, arrays, and plain objects`);
    }
    if (seen.has(current)) throw new TypeError(`${name} must not contain cycles`);
    seen.add(current);
    if (Array.isArray(current)) {
      hashLength(hash, 'array', current.length);
      current.forEach((item, index) => visit(item, `${name}[${index}]`));
    } else {
      const keys = Object.keys(current).sort();
      hashLength(hash, 'object', keys.length);
      for (const key of keys) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new TypeError(`${name} contains unsafe key: ${key}`);
        }
        hashStringBytes(hash, key, 'key');
        visit(current[key], `${name}.${key}`);
      }
    }
    seen.delete(current);
  };
  visit(value, 'source event');
  return hash.digest('hex');
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function normalizedScope(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function scopeMatches(actual, cwdHint) {
  if (cwdHint == null) return true;
  const cwd = normalizedScope(actual);
  const hint = normalizedScope(cwdHint).replace(/^\.\//, '');
  if (!cwd) return false;
  if (hint.startsWith('/') || /^[a-z]:\//i.test(hint)) return cwd === hint;
  return cwd === hint || cwd.endsWith(`/${hint}`);
}

const FAILURE_STATES = new Set([
  'aborted', 'blocked', 'canceled', 'cancelled', 'denied', 'error', 'failed',
  'failure', 'interrupted', 'partial_failure', 'timed_out', 'timeout',
]);

function meaningfulFailure(value) {
  if (value == null || value === false || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function resultFacts(result) {
  const facts = {
    failed: false,
    passed: false,
    truncated: false,
    zeroExit: false,
    exitCode: null,
  };
  const seen = new Set();
  const visit = (value) => {
    if (value == null || typeof value !== 'object' || Buffer.isBuffer(value)
      || ArrayBuffer.isView(value) || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }

    for (const key of ['exitCode', 'exit_code']) {
      if (!Object.hasOwn(value, key) || !Number.isSafeInteger(value[key])) continue;
      if (facts.exitCode == null) facts.exitCode = value[key];
      if (value[key] === 0) facts.zeroExit = true;
      else facts.failed = true;
    }
    if (value.ok === false || value.success === false || value.passed === false) facts.failed = true;
    if (value.ok === true || value.success === true || value.passed === true) facts.passed = true;
    if (meaningfulFailure(value.error)) facts.failed = true;
    if (value.blocked === true || value.denied === true || value.interrupted === true
      || value.cancelled === true || value.canceled === true || value.aborted === true
      || value.timedOut === true || value.timed_out === true || value.timeout === true
      || value.killed === true || value.partialFailure === true || value.partial_failure === true) {
      facts.failed = true;
    }
    if (meaningfulFailure(value.signal)) facts.failed = true;
    if (Number.isFinite(value.edits_failed) && value.edits_failed > 0) facts.failed = true;
    if (Array.isArray(value.failures) && value.failures.length > 0) facts.failed = true;
    for (const key of ['status', 'state']) {
      if (typeof value[key] === 'string' && FAILURE_STATES.has(value[key].trim().toLowerCase())) {
        facts.failed = true;
      }
    }
    if (value.truncated === true) facts.truncated = true;
    for (const child of Object.values(value)) visit(child);
  };
  visit(result);
  return facts;
}

function hasRetainedRawResult(result) {
  if (!isPlainRecord(result) || !Object.hasOwn(result, 'result') || result.result == null) return false;
  const nested = result.result;
  if (!isPlainRecord(nested)) return true;
  const summaryOnly = nested.truncated === true
    && (typeof nested.sha256 === 'string' || typeof nested.preview === 'string')
    && !Object.hasOwn(nested, 'exitCode')
    && !Object.hasOwn(nested, 'exit_code');
  return !summaryOnly;
}

function resultStatus(result, { verification = false } = {}) {
  if (!isPlainRecord(result)) return null;
  const facts = resultFacts(result);
  if (facts.failed) return 'failed';
  if (!facts.passed && !facts.zeroExit) return null;
  // Model-output truncation is transport metadata, not execution authority.
  // A verification remains provable only when an exact exit code or the full
  // raw ToolExecutionController result is retained next to that envelope.
  if (verification && facts.truncated && !facts.zeroExit && !hasRetainedRawResult(result)) return null;
  return 'passed';
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function eventPaths(event) {
  const input = isPlainRecord(event.input) ? event.input : {};
  const candidates = [
    input.file_path, input.filePath, input.path, input.target, input.source,
    ...(Array.isArray(input.paths) ? input.paths : []),
    ...(Array.isArray(input.files) ? input.files : []),
  ];
  return [...new Set(candidates
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => normalizedScope(value.trim())))]
    .sort();
}

function normalizedBindings(raw, requirements) {
  if (raw == null) return new Map();
  if (!isPlainRecord(raw)) throw new TypeError('requirementBindings must be an object');
  const known = new Map(requirements.map((requirement) => [requirement.requirementId, requirement]));
  const output = new Map();
  for (const [sourceEventId, ids] of Object.entries(raw)) {
    requiredString(sourceEventId, 'requirementBindings sourceEventId');
    if (!Array.isArray(ids)) throw new TypeError(`requirementBindings.${sourceEventId} must be an array`);
    const unique = [...new Set(ids.map((id, index) => requiredString(
      id, `requirementBindings.${sourceEventId}[${index}]`
    )))].sort();
    for (const id of unique) {
      const requirement = known.get(id);
      if (!requirement || requirement.status !== RequirementStatus.CURRENT) {
        throw new TypeError(`unknown requirement binding: ${id}`);
      }
    }
    output.set(sourceEventId, unique);
  }
  return output;
}

function matchingRequirements(ids, contract, proofPolicy) {
  const byId = new Map(contract.requirements.map((requirement) => [requirement.requirementId, requirement]));
  return ids.filter((id) => {
    const requirement = byId.get(id);
    if (!requirement || requirement.status !== RequirementStatus.CURRENT) return false;
    if (requirement.proofPolicy !== proofPolicy) {
      throw new TypeError(`requirement ${id} requires ${requirement.proofPolicy}, not ${proofPolicy}`);
    }
    return true;
  });
}

function classifyToolEvent(event, contract, bindings) {
  if (!isPlainRecord(event)) throw new TypeError('tool event must be an object');
  if (event.type !== 'tool_pair' || !isPlainRecord(event.result)) return null;
  const sourceEventId = requiredString(event.sourceEventId, 'tool event sourceEventId');
  const toolName = requiredString(event.toolName, 'tool event toolName');
  const isShell = SHELL_TOOLS.has(toolName);
  const status = resultStatus(event.result, { verification: isShell });
  if (status == null) return null;
  const sourceDigest = canonicalSourceDigest({
    type: event.type,
    toolCallId: event.toolCallId ?? null,
    toolName,
    input: event.input ?? null,
    result: event.result,
  });
  const manuallyBound = bindings.get(sourceEventId) || [];
  if (EDIT_TOOLS.has(toolName)) {
    return {
      sourceEventId,
      sourceDigest,
      kind: ProofPolicy.ARTIFACT,
      requirementIds: matchingRequirements(manuallyBound, contract, ProofPolicy.ARTIFACT),
      result: status === 'passed' ? 'observed' : 'failed',
      subject: { eventType: event.type, toolName, paths: eventPaths(event) },
    };
  }
  if (READ_TOOLS.has(toolName)) {
    return {
      sourceEventId,
      sourceDigest,
      kind: ProofPolicy.READ_EVIDENCE,
      requirementIds: matchingRequirements(manuallyBound, contract, ProofPolicy.READ_EVIDENCE),
      result: status === 'passed' ? 'observed' : 'failed',
      subject: { eventType: event.type, toolName, paths: eventPaths(event) },
    };
  }
  if (isShell) {
    const input = isPlainRecord(event.input) ? event.input : {};
    const command = firstString(input.command, input.cmd);
    const cwd = firstString(input.cwd, input.workdir);
    const requirementIds = contract.explicitVerificationCommands
      .filter((expected) => expected.command === command && scopeMatches(cwd, expected.cwdHint))
      .map((expected) => expected.requirementId)
      .sort();
    return {
      sourceEventId,
      sourceDigest,
      kind: ProofPolicy.RUNTIME_CHECK,
      requirementIds,
      result: status,
      subject: {
        eventType: event.type,
        toolName,
        command,
        cwd,
        exitCode: resultFacts(event.result).exitCode,
      },
    };
  }
  return null;
}

function classifyEmittedEvent(event, contract, bindings, trustedIds) {
  if (!isPlainRecord(event)) throw new TypeError('emitted event must be an object');
  if (!TRUSTED_EMITTED_FACT_TYPES.has(event.type)) return null;
  const sourceEventId = requiredString(event.sourceEventId, 'emitted event sourceEventId');
  if (!trustedIds.has(sourceEventId)) return null;
  if (typeof event.passed !== 'boolean') throw new TypeError('trusted review event passed must be boolean');
  const requirementIds = matchingRequirements(
    bindings.get(sourceEventId) || [], contract, ProofPolicy.RUNTIME_CHECK
  );
  return {
    sourceEventId,
    sourceDigest: canonicalSourceDigest(event),
    kind: ProofPolicy.RUNTIME_CHECK,
    requirementIds,
    result: event.passed ? 'passed' : 'failed',
    transcriptRef: firstString(event.transcriptRef),
    subject: {
      eventType: event.type,
      review: stableValue(event.subject || {}, 'review subject'),
    },
  };
}

function evidenceFact(raw, { attempt, contract, workspaceRevision }) {
  const provenance = {
    source: 'attempt_runtime_event',
    goalId: requiredString(attempt.goalId, 'attempt.goalId'),
    attemptNo: safeInteger(attempt.attemptNo, 'attempt.attemptNo', { min: 1 }),
    providerRunId: requiredString(attempt.providerRunId, 'attempt.providerRunId'),
    sourceEventId: raw.sourceEventId,
    sourceDigest: requiredString(raw.sourceDigest, 'sourceDigest'),
    contractVersion: contract.contractVersion,
    objectiveHash: contract.objectiveHash,
  };
  const subject = stableValue({ ...raw.subject, provenance }, 'evidence subject');
  const normalized = {
    goalId: provenance.goalId,
    attemptNo: provenance.attemptNo,
    sourceEventId: raw.sourceEventId,
    kind: raw.kind,
    authority: raw.requirementIds.length > 0 ? 'authoritative' : 'informative',
    requirementIds: [...raw.requirementIds],
    workspaceRevision,
    subject,
    result: raw.result,
    transcriptRef: raw.transcriptRef
      || `transcript:${provenance.providerRunId}#${encodeURIComponent(raw.sourceEventId)}`,
  };
  const digest = sha256(stableJson(normalized, 'evidence'));
  return deepFreeze({
    evidenceId: `evidence_${sha256(`evidence-source:${raw.sourceEventId}:${digest}`).slice(0, 24)}`,
    ...normalized,
    digest,
  });
}

function normalizeAttemptEvidence({
  attempt,
  contract: rawContract,
  workspaceRevision,
  requirementBindings = {},
  trustedEmittedEventIds = [],
} = {}) {
  if (!isPlainRecord(attempt)) throw new TypeError('attempt must be an object');
  const contract = parseObjectiveContract(rawContract);
  safeInteger(workspaceRevision, 'workspaceRevision');
  const toolEvents = attempt.toolEvents == null ? [] : attempt.toolEvents;
  const emittedEvents = attempt.emittedEvents == null ? [] : attempt.emittedEvents;
  if (!Array.isArray(toolEvents) || !Array.isArray(emittedEvents)) {
    throw new TypeError('attempt toolEvents/emittedEvents must be arrays');
  }
  if (!Array.isArray(trustedEmittedEventIds)) throw new TypeError('trustedEmittedEventIds must be an array');
  const trustedIds = new Set(trustedEmittedEventIds.map((id, index) => (
    requiredString(id, `trustedEmittedEventIds[${index}]`)
  )));
  const bindings = normalizedBindings(requirementBindings, contract.requirements);
  const ledger = new EvidenceLedger();
  for (const event of toolEvents) {
    const classified = classifyToolEvent(event, contract, bindings);
    if (classified) ledger.append(evidenceFact(classified, { attempt, contract, workspaceRevision }));
  }
  for (const event of emittedEvents) {
    const classified = classifyEmittedEvent(event, contract, bindings, trustedIds);
    if (classified) ledger.append(evidenceFact(classified, { attempt, contract, workspaceRevision }));
  }
  return ledger.snapshot();
}

function validateEvidence(record) {
  if (!isPlainRecord(record)) throw new TypeError('evidence must be an object');
  const sourceEventId = requiredString(record.sourceEventId, 'evidence.sourceEventId');
  requiredString(record.evidenceId, 'evidence.evidenceId');
  requiredString(record.digest, 'evidence.digest');
  const goalId = requiredString(record.goalId, 'evidence.goalId');
  return { goalId, sourceEventId, record: deepFreeze(stableValue(record, 'evidence')) };
}

class EvidenceLedger {
  constructor({ entries = [] } = {}) {
    if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
    this.bySourceEventId = new Map();
    for (const entry of entries) this.append(entry);
  }

  append(raw) {
    const { goalId, sourceEventId, record } = validateEvidence(raw);
    const sourceKey = stableJson([goalId, sourceEventId], 'evidence source identity');
    const fingerprint = sha256(stableJson(record, 'evidence'));
    const current = this.bySourceEventId.get(sourceKey);
    if (current) {
      if (current.fingerprint !== fingerprint) throw new EvidenceSourceConflictError(sourceEventId);
      return deepFreeze({ status: 'duplicate', evidence: current.record });
    }
    this.bySourceEventId.set(sourceKey, { fingerprint, record });
    return deepFreeze({ status: 'inserted', evidence: record });
  }

  appendAll(records) {
    if (!Array.isArray(records)) throw new TypeError('records must be an array');
    return records.map((record) => this.append(record));
  }

  snapshot() {
    return deepFreeze([...this.bySourceEventId.values()].map((entry) => entry.record));
  }
}

module.exports = {
  EvidenceLedger,
  EvidenceSourceConflictError,
  normalizeAttemptEvidence,
  projectFinalizationEvidenceRefs,
};
