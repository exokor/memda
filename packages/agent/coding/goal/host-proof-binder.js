'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { resolveRequirementTargets } = require('./requirement-targets');
const { parseObjectiveContract } = require('./objective-contract');
const { verifyLocalWitness } = require('../../lib/goal-local-witness');

const MAX_CANDIDATES = 128;
const MAX_DIAGNOSTICS = 32;
const OPERATION_TOOLS = {
  create: new Set(['write_file']),
  modify: new Set(['edit_file', 'write_file']),
  delete: new Set(['delete_file']),
  read: new Set(['read_file']),
};

function hash(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

function safeDiagnostic(diagnostics, requirementId, reason) {
  if (diagnostics.length < MAX_DIAGNOSTICS) {
    diagnostics.push({ requirementId: typeof requirementId === 'string' ? requirementId.slice(0, 160) : null, reason });
  }
}

function relativePath(root, candidate) {
  if (typeof candidate !== 'string' || !candidate || candidate.includes('\0')) return null;
  const absolute = path.resolve(root, candidate);
  const relative = path.relative(root, absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  const normalized = relative.split(path.sep).join('/');
  if (normalized.length > 512 || normalized.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  return normalized;
}

function nativeResult(event) {
  const outer = event?.result;
  if (!outer || typeof outer !== 'object' || Array.isArray(outer)) return null;
  const inner = outer.result;
  const native = inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : outer;
  for (const value of [outer, native]) {
    if (value.ok === false || value.success === false || value.error || value.blocked || value.denied
      || value.aborted || value.cancelled || value.timedOut || value.failed
      || ['error', 'failed', 'blocked', 'denied', 'aborted', 'cancelled', 'timed_out'].includes(value.status)) return null;
  }
  const markers = {
    edit_file: native.edited === true,
    write_file: native.written === true,
    delete_file: native.deleted === true,
    read_file: typeof native.content === 'string' && native.truncated === false,
  };
  if (!markers[event.toolName]) return null;
  return { outer, native, receipts: [native.localWitness, outer.localWitness].filter(Boolean) };
}

function expectedOperation(toolName, operation) {
  return OPERATION_TOOLS[operation]?.has(toolName) || false;
}

function sameState(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'digest,exists' || typeof value.exists !== 'boolean') return false;
  if (!value.exists) return value.digest === null && !expected.exists;
  return typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest)
    && expected.exists && value.digest === expected.digest;
}

function makeRecord({ goalId, attemptNo, transcriptRef, kind, authority, requirementIds, workspaceRevision, result, sourceEventId, subject }) {
  const base = {
    goalId, attemptNo, sourceEventId, transcriptRef, kind, authority, requirementIds,
    workspaceRevision, result, subject,
  };
  const digest = hash(stable(base));
  return { evidenceId: `host_local_${digest}`, ...base, digest };
}

function eventMetadata(event, root, receipt) {
  const paths = [event.input?.file_path, event.input?.path, event.result?.path, event.result?.result?.path]
    .filter((value) => value !== undefined && value !== null);
  if (!paths.length || paths.some((value) => typeof value !== 'string' || value.length > 2_048)) return null;
  const normalized = paths.map((value) => relativePath(root, value));
  if (normalized.some((value) => value == null) || normalized.some((value) => value !== receipt.path)) return null;
  return { path: receipt.path };
}

function validateEvent(event, attempt, contract, root, authority, workspaceRevision) {
  if (!event || event.type !== 'tool_pair' || typeof event.sourceEventId !== 'string' || !event.sourceEventId
    || event.sourceEventId.length > 512
    || typeof event.toolCallId !== 'string' || !event.toolCallId
    || event.toolCallId.length > 160
    || !['edit_file', 'write_file', 'delete_file', 'read_file'].includes(event.toolName)) return null;
  const native = nativeResult(event);
  if (!native?.receipts.length) return null;
  const context = {
    goalId: attempt.goalId,
    contractVersion: contract.contractVersion,
    objectiveHash: contract.objectiveHash,
    attemptNo: attempt.attemptNo,
    providerRunId: attempt.providerRunId,
    toolCallId: event.toolCallId,
    projectRoot: root,
  };
  const verifiedReceipts = [];
  for (const receipt of native.receipts) {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
      || Reflect.ownKeys(receipt).length !== 16 || typeof receipt.signature !== 'string' || receipt.signature.length !== 88) return null;
    const verified = verifyLocalWitness(receipt, { authority, context });
    if (!verified.ok || !expectedOperation(event.toolName, verified.payload.operation)) return null;
    const projected = { ...verified.payload, signature: receipt.signature };
    const metadata = eventMetadata(event, root, projected);
    if (!metadata || metadata.path !== verified.payload.path) return null;
    verifiedReceipts.push({ payload: verified.payload, receipt: projected, metadata });
  }
  if (verifiedReceipts.some((item) => stable({ payload: item.payload, signature: item.receipt.signature }) !== stable({ payload: verifiedReceipts[0].payload, signature: verifiedReceipts[0].receipt.signature }))) return null;
  const { payload, receipt, metadata } = verifiedReceipts[0];
  const sourceDigest = hash(stable({
    sourceEventId: event.sourceEventId, toolCallId: event.toolCallId, toolName: event.toolName,
    path: metadata.path, payload, signature: receipt.signature,
  }));
  return {
    path: metadata.path,
    operation: payload.operation,
    before: payload.before,
    after: payload.after,
    receipt,
    sourceEventId: event.sourceEventId,
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    sourceDigest,
    workspaceRevision,
    attempt,
    event,
  };
}

function witnessRecord(candidate, contract) {
  const sourceEventId = `host-local-witness:${candidate.attempt.attemptNo}:${candidate.workspaceRevision}:${candidate.sourceDigest}`;
  const provenance = {
    source: 'attempt_runtime_event', goalId: candidate.attempt.goalId,
    attemptNo: candidate.attempt.attemptNo, providerRunId: candidate.attempt.providerRunId,
    sourceEventId, sourceDigest: candidate.sourceDigest,
    contractVersion: contract.contractVersion, objectiveHash: contract.objectiveHash,
  };
  const kind = candidate.operation === 'read' ? 'read_evidence' : 'artifact';
  return makeRecord({
    goalId: candidate.attempt.goalId, attemptNo: candidate.attempt.attemptNo,
    transcriptRef: candidate.attempt.providerRunId, kind, authority: 'informative',
    requirementIds: [], workspaceRevision: candidate.workspaceRevision, result: 'observed', sourceEventId,
    subject: { localWitness: candidate.receipt, provenance },
  });
}

function sameWitnessRecord(actual, expected) {
  const allowedKeys = new Set([...Object.keys(expected), 'createdAtMs']);
  if (!actual || Object.keys(actual).some((key) => !allowedKeys.has(key))
    || Object.keys(expected).some((key) => !Object.hasOwn(actual, key))) return false;
  if (Object.hasOwn(actual, 'createdAtMs')
    && (!Number.isSafeInteger(actual.createdAtMs) || actual.createdAtMs < 0)) return false;
  for (const key of Object.keys(expected)) {
    if (key === 'subject') continue;
    if (key === 'requirementIds') {
      if (!Array.isArray(actual[key]) || actual[key].length !== 0) return false;
    } else if (actual[key] !== expected[key]) return false;
  }
  const subject = actual.subject;
  const expectedSubject = expected.subject;
  if (!subject || Object.keys(subject).sort().join(',') !== 'localWitness,provenance') return false;
  const receipt = subject.localWitness;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
    || Reflect.ownKeys(receipt).length !== 16 || typeof receipt.signature !== 'string' || receipt.signature.length !== 88) return false;
  if (stable(receipt) !== stable(expectedSubject.localWitness)) return false;
  const provenance = subject.provenance;
  if (!provenance || Object.keys(provenance).sort().join(',') !== Object.keys(expectedSubject.provenance).sort().join(',')) return false;
  return Object.keys(expectedSubject.provenance).every((key) => provenance[key] === expectedSubject.provenance[key]);
}

async function bindHostLocalProof({ attempt, contract, workspaceRevision, cwd, acceptedWitnesses = [] } = {}, { authority, readState } = {}) {
  const records = [];
  const witnessRecords = [];
  const diagnostics = [];
  if (!attempt || !contract || !Number.isSafeInteger(workspaceRevision) || workspaceRevision < 0
    || typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    safeDiagnostic(diagnostics, null, 'invalid_binding_context');
    return { records, witnessRecords, diagnostics };
  }
  try { contract = parseObjectiveContract(contract); }
  catch {
    safeDiagnostic(diagnostics, null, 'invalid_contract');
    return { records, witnessRecords, diagnostics };
  }
  const events = Array.isArray(attempt.toolEvents) ? attempt.toolEvents : [];
  if (events.length > MAX_CANDIDATES || !Array.isArray(acceptedWitnesses) || acceptedWitnesses.length > MAX_CANDIDATES) {
    safeDiagnostic(diagnostics, null, 'candidate_limit_exceeded');
    return { records, witnessRecords, diagnostics };
  }
  let stateReader = readState;
  let physicalRoot;
  try {
    if (stateReader) physicalRoot = fs.realpathSync.native(cwd);
    else {
      const state = require('../../lib/goal-local-state');
      stateReader = state.readLocalFileState;
      physicalRoot = await state.resolveLocalProjectRoot(cwd);
    }
  } catch {
    safeDiagnostic(diagnostics, null, 'project_root_unavailable');
    return { records, witnessRecords, diagnostics };
  }
  if (typeof stateReader !== 'function' || !physicalRoot) {
    safeDiagnostic(diagnostics, null, 'project_root_unavailable');
    return { records, witnessRecords, diagnostics };
  }

  const requirements = (contract.requirements || []).filter((item) => item.status === 'current'
    && ['artifact', 'read_evidence'].includes(item.proofPolicy));
  const resolved = [];
  const allowedTargets = new Map();
  for (const requirement of requirements) {
    const targets = resolveRequirementTargets(requirement);
    if (!targets.resolved) {
      safeDiagnostic(diagnostics, requirement.requirementId, 'requirement_targets_unresolved');
      continue;
    }
    resolved.push({ requirement, targets });
    for (const target of targets.paths) {
      const operations = new Set(targets.allowedOperations.filter((operation) => requirement.proofPolicy === 'read_evidence'
        ? operation === 'read' : operation !== 'read'));
      if (!allowedTargets.has(target)) allowedTargets.set(target, new Set());
      for (const operation of operations) allowedTargets.get(target).add(operation);
    }
  }
  const candidates = [];
  for (const event of events) {
    const candidate = validateEvent(event, attempt, contract, physicalRoot, authority, workspaceRevision);
    if (candidate && allowedTargets.get(candidate.path)?.has(candidate.operation)) candidates.push(candidate);
  }
  let priorChecks = 0;
  const priorAttemptIndexes = new Map();
  for (const accepted of acceptedWitnesses) {
    const priorAttempt = accepted?.attempt;
    const record = accepted?.record;
    if (priorAttempt?.goalId !== attempt.goalId || record?.goalId !== attempt.goalId) continue;
    const persisted = record?.subject?.localWitness;
    if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)
      || Reflect.ownKeys(persisted).length !== 16 || typeof persisted.signature !== 'string' || persisted.signature.length !== 88
      || typeof persisted.toolCallId !== 'string' || !persisted.toolCallId || persisted.toolCallId.length > 160) continue;
    const attemptKey = `${priorAttempt.goalId}\0${priorAttempt.attemptNo}\0${priorAttempt.providerRunId}`;
    let priorIndex = priorAttemptIndexes.get(attemptKey);
    if (!priorIndex) {
      const priorEvents = priorAttempt.toolEvents;
      if (!Array.isArray(priorEvents) || priorEvents.length > MAX_CANDIDATES) {
        safeDiagnostic(diagnostics, null, 'candidate_limit_exceeded');
        return { records: [], witnessRecords: [], diagnostics };
      }
      priorChecks += priorEvents.length;
      if (priorChecks > MAX_CANDIDATES) {
        safeDiagnostic(diagnostics, null, 'candidate_limit_exceeded');
        return { records: [], witnessRecords: [], diagnostics };
      }
      priorIndex = new Map();
      for (const event of priorEvents) {
        const candidate = validateEvent(event, priorAttempt, contract, physicalRoot, authority, 0);
        if (!candidate || !allowedTargets.get(candidate.path)?.has(candidate.operation)) continue;
        if (priorIndex.has(candidate.toolCallId)) {
          const existing = priorIndex.get(candidate.toolCallId);
          if (existing?.sourceDigest !== candidate.sourceDigest) priorIndex.set(candidate.toolCallId, null);
        } else priorIndex.set(candidate.toolCallId, candidate);
      }
      priorAttemptIndexes.set(attemptKey, priorIndex);
    }
    const candidate = priorIndex.get(persisted.toolCallId);
    const priorRevision = Number.isSafeInteger(record.workspaceRevision) && record.workspaceRevision >= 0
      ? record.workspaceRevision : -1;
    if (!candidate || priorRevision < 0) continue;
    candidate.workspaceRevision = priorRevision;
    const persistedReceiptValid = verifyLocalWitness(persisted, { authority, context: {
      goalId: priorAttempt.goalId, contractVersion: contract.contractVersion,
      objectiveHash: contract.objectiveHash, attemptNo: priorAttempt.attemptNo,
      providerRunId: priorAttempt.providerRunId, toolCallId: candidate.toolCallId,
      projectRoot: physicalRoot, path: candidate.path,
    } });
    if (!persistedReceiptValid.ok) continue;
    const expected = witnessRecord(candidate, contract);
    if (sameWitnessRecord(record, expected)) candidates.push(candidate);
  }
  if (candidates.length > MAX_CANDIDATES) {
    safeDiagnostic(diagnostics, null, 'candidate_limit_exceeded');
    return { records, witnessRecords, diagnostics };
  }

  const bySource = new Map();
  const conflictedSources = new Set();
  for (const candidate of candidates) {
    const key = `${candidate.attempt.goalId}:${candidate.attempt.attemptNo}:${candidate.attempt.providerRunId}:${candidate.sourceEventId}`;
    const prior = bySource.get(key);
    if (prior && prior.sourceDigest !== candidate.sourceDigest) conflictedSources.add(key);
    else bySource.set(key, candidate);
  }
  for (const key of conflictedSources) safeDiagnostic(diagnostics, null, 'conflicting_source_event');
  const uniqueCandidates = [...bySource.entries()].filter(([key]) => !conflictedSources.has(key)).map(([, candidate]) => candidate)
    .sort((left, right) => left.attempt.attemptNo - right.attempt.attemptNo
      || left.sourceEventId.localeCompare(right.sourceEventId) || left.sourceDigest.localeCompare(right.sourceDigest));
  const stateCache = new Map();
  async function currentState(target) {
    if (!stateCache.has(target)) {
      try { stateCache.set(target, await stateReader(physicalRoot, target)); }
      catch { stateCache.set(target, null); }
    }
    return stateCache.get(target);
  }
  const usable = [];
  for (const candidate of uniqueCandidates) {
    const current = await currentState(candidate.path);
    if (!sameState(current, candidate.after)) continue;
    usable.push(candidate);
    if (candidate.attempt === attempt) witnessRecords.push(witnessRecord(candidate, contract));
  }

  for (const { requirement, targets } of resolved) {
    const chosen = [];
    for (const target of targets.paths) {
      const matches = usable.filter((candidate) => candidate.path === target
        && targets.allowedOperations.includes(candidate.operation)
        && expectedOperation(candidate.toolName, candidate.operation)
        && (requirement.proofPolicy === 'read_evidence' ? candidate.operation === 'read' : candidate.operation !== 'read'));
      if (!matches.length) { chosen.length = 0; break; }
      chosen.push(matches.at(-1));
    }
    if (chosen.length !== targets.paths.length) continue;
    const targetFacts = chosen.map(({ path: targetPath, operation, before, after }) => ({ path: targetPath, operation, before, after }))
      .sort((left, right) => left.path.localeCompare(right.path));
    const sourceDigest = hash(stable({ goalId: attempt.goalId, attemptNo: attempt.attemptNo,
      providerRunId: attempt.providerRunId, contractVersion: contract.contractVersion,
      objectiveHash: contract.objectiveHash, requirementId: requirement.requirementId,
      workspaceRevision, targets: targetFacts, witnessDigests: chosen.map((item) => item.sourceDigest).sort() }));
    const sourceEventId = `host-local-proof:${attempt.attemptNo}:${encodeURIComponent(requirement.requirementId)}:${workspaceRevision}:${sourceDigest}`;
    const provenance = {
      source: 'attempt_runtime_event', goalId: attempt.goalId, attemptNo: attempt.attemptNo,
      providerRunId: attempt.providerRunId, sourceEventId, sourceDigest,
      contractVersion: contract.contractVersion, objectiveHash: contract.objectiveHash,
    };
    records.push(makeRecord({
      goalId: attempt.goalId, attemptNo: attempt.attemptNo,
      transcriptRef: attempt.candidateAnswer?.transcriptRef || attempt.providerRunId,
      kind: requirement.proofPolicy, authority: 'authoritative', requirementIds: [requirement.requirementId],
      workspaceRevision, result: 'observed', sourceEventId,
      subject: { hostLocalProof: { schemaVersion: 1, targets: targetFacts }, provenance },
    }));
  }
  return { records, witnessRecords, diagnostics };
}

module.exports = { bindHostLocalProof };
