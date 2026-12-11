'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { parseObjectiveContract } = require('./objective-contract');
const { bindHostLocalProof } = require('./host-proof-binder');
const { EvidenceSourceConflictError } = require('./evidence-ledger');
const { createVerificationPlan } = require('./verification-planner');
const { createVerificationResult } = require('./goal-state');

const MAX_PRIOR_WITNESSES = 128;

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function contractAtVersion(snapshot, version) {
  if (!Number.isSafeInteger(version) || version < 1) return null;
  const entry = (snapshot?.objectiveVersions || []).find((item) => item.contractVersion === version);
  if (!entry?.contract) return null;
  try {
    const contract = parseObjectiveContract(entry.contract);
    return contract.contractVersion === version ? contract : null;
  } catch {
    return null;
  }
}

function latestStoredVerification(snapshot, attemptNo) {
  return [...(snapshot.verificationFacts || [])]
    .filter((item) => item.attemptNo === attemptNo)
    .sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0))
    .at(-1) || null;
}

function deriveGoalProofContext(snapshot, attemptRow) {
  const contract = contractAtVersion(snapshot, attemptRow?.contractVersion);
  if (!contract || attemptRow?.goalId !== snapshot?.goal?.goalId
    || !Number.isSafeInteger(attemptRow?.attemptNo) || attemptRow.attemptNo < 1
    || typeof attemptRow.providerRunId !== 'string' || !attemptRow.providerRunId
    || attemptRow.providerRunId.length > 200) return null;
  return Object.freeze({
    goalId: attemptRow.goalId,
    contractVersion: contract.contractVersion,
    objectiveHash: contract.objectiveHash,
    attemptNo: attemptRow.attemptNo,
    providerRunId: attemptRow.providerRunId,
  });
}

function priorWitnesses(snapshot, context) {
  if (!context || !Array.isArray(snapshot?.evidence) || !Array.isArray(snapshot?.attempts)) return [];
  const attemptsByIdentity = new Map();
  for (const row of snapshot.attempts) {
    if (row?.goalId !== context.goalId || row.contractVersion !== context.contractVersion
      || !row.result || row.result.goalId !== row.goalId || row.result.attemptNo !== row.attemptNo
      || row.result.providerRunId !== row.providerRunId || !Array.isArray(row.result.toolEvents)) continue;
    attemptsByIdentity.set(`${row.attemptNo}\0${row.providerRunId}`, row);
  }
  const accepted = [];
  for (const record of snapshot.evidence) {
    const provenance = record?.subject?.provenance;
    if (record?.goalId !== context.goalId || !['artifact', 'read_evidence'].includes(record.kind)
      || record.authority !== 'informative' || !Array.isArray(record.requirementIds) || record.requirementIds.length !== 0
      || provenance?.source !== 'attempt_runtime_event' || provenance.goalId !== context.goalId
      || provenance.contractVersion !== context.contractVersion || provenance.objectiveHash !== context.objectiveHash
      || provenance.attemptNo !== record.attemptNo || provenance.sourceEventId !== record.sourceEventId) continue;
    const row = attemptsByIdentity.get(`${record.attemptNo}\0${provenance.providerRunId}`);
    if (!row || row.providerRunId !== provenance.providerRunId) continue;
    accepted.push({ record, attempt: row.result });
    if (accepted.length > MAX_PRIOR_WITNESSES) break;
  }
  return accepted;
}

async function bindAttemptProof({ snapshot, attemptRow, workspaceRevision, cwd, authority } = {}) {
  const context = deriveGoalProofContext(snapshot, attemptRow);
  const contract = contractAtVersion(snapshot, attemptRow?.contractVersion);
  if (!context || !contract || !attemptRow?.result
    || attemptRow.result.goalId !== context.goalId || attemptRow.result.attemptNo !== context.attemptNo
    || attemptRow.result.providerRunId !== context.providerRunId) {
    return { records: [], witnessRecords: [], diagnostics: [{ requirementId: null, reason: 'attempt_lineage_unavailable' }] };
  }
  const acceptedWitnesses = priorWitnesses(snapshot, context);
  if (acceptedWitnesses.length > MAX_PRIOR_WITNESSES) {
    return { records: [], witnessRecords: [], diagnostics: [{ requirementId: null, reason: 'candidate_limit_exceeded' }] };
  }
  return bindHostLocalProof({
    attempt: attemptRow.result, contract, workspaceRevision, cwd, acceptedWitnesses,
  }, { authority });
}

function expectedExplicitRoot(repositoryRoot, cwdHint) {
  if (cwdHint == null || cwdHint === '') return repositoryRoot;
  if (typeof cwdHint !== 'string' || cwdHint.length > 2_048) return null;
  const resolved = path.resolve(repositoryRoot, cwdHint);
  const relative = path.relative(repositoryRoot, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return resolved;
}

function validPassedCheck(planCheck, resultCheck) {
  return resultCheck && resultCheck.checkId === planCheck.checkId
    && resultCheck.command === planCheck.command && resultCheck.projectRoot === planCheck.projectRoot
    && stable(resultCheck.requirementIds) === stable(planCheck.requirementIds)
    && resultCheck.status === 'passed' && resultCheck.exitCode === 0
    && resultCheck.timedOut === false && resultCheck.signal == null && resultCheck.truncated === false
    && typeof resultCheck.outputDigest === 'string' && /^[a-f0-9]{64}$/.test(resultCheck.outputDigest);
}

function makeVerificationEvidence({ attemptRow, contract, revision, requirement, checks, plan, result }) {
  const semanticChecks = checks.map((check) => ({
    command: check.command,
    projectRoot: check.projectRoot,
    status: check.status,
    exitCode: check.exitCode,
    requirementIds: [...check.requirementIds].sort(),
  })).sort((left, right) => stable(left).localeCompare(stable(right)));
  const rawChecks = checks.map((check) => ({
    checkId: check.checkId,
    command: check.command,
    projectRoot: check.projectRoot,
    requirementIds: [...check.requirementIds].sort(),
    status: check.status,
    exitCode: check.exitCode,
    outputDigest: check.outputDigest,
    resultRef: check.resultRef,
    timestamp: check.timestamp,
    signal: check.signal,
    timedOut: check.timedOut,
    truncated: check.truncated,
  })).sort((left, right) => stable(left).localeCompare(stable(right)));
  const sourceDigest = sha256(stable({
    goalId: attemptRow.goalId, attemptNo: attemptRow.attemptNo, providerRunId: attemptRow.providerRunId,
    contractVersion: contract.contractVersion, objectiveHash: contract.objectiveHash,
    revision, requirementId: requirement.requirementId, planId: plan.planId, checks: rawChecks,
    verificationStatus: result.status, verificationReason: result.reason,
  }));
  const requirementKey = sha256(requirement.requirementId).slice(0, 16);
  const sourceEventId = `host-verification:${attemptRow.attemptNo}:${revision}:${requirementKey}:${sourceDigest}`;
  const provenance = {
    source: 'attempt_runtime_event', goalId: attemptRow.goalId, attemptNo: attemptRow.attemptNo,
    providerRunId: attemptRow.providerRunId, sourceEventId, sourceDigest,
    contractVersion: contract.contractVersion, objectiveHash: contract.objectiveHash,
  };
  const base = {
    goalId: attemptRow.goalId, attemptNo: attemptRow.attemptNo, sourceEventId,
    kind: 'runtime_check', authority: 'authoritative', requirementIds: [requirement.requirementId],
    workspaceRevision: revision, result: 'passed', transcriptRef: `verification:${plan.planId}`,
    subject: { hostVerificationProof: { checks: semanticChecks }, provenance },
  };
  const digest = sha256(stable(base));
  return { evidenceId: `host_verification_${digest}`, ...base, digest };
}

function verificationEvidence({ attemptRow, contract: rawContract, revision, revisionIdentity, verificationFact } = {}) {
  const records = [];
  if (!attemptRow || !Number.isSafeInteger(attemptRow.attemptNo) || attemptRow.attemptNo < 1
    || !Number.isSafeInteger(attemptRow.contractVersion) || attemptRow.contractVersion < 1
    || !Number.isSafeInteger(revision) || revision < 0 || !revisionIdentity
    || typeof revisionIdentity !== 'object' || !verificationFact) return records;
  let contract;
  try { contract = parseObjectiveContract(rawContract); }
  catch { return records; }
  if (attemptRow.contractVersion !== contract.contractVersion) return records;
  let plan;
  let result;
  try {
    plan = createVerificationPlan(verificationFact.plan);
    result = createVerificationResult(verificationFact.result);
  } catch {
    return records;
  }
  if (!plan || !result || plan.required !== true || result.required !== true
    || verificationFact.attemptNo !== attemptRow.attemptNo || verificationFact.status !== result.status
    || stable(result.workspaceRevisionIdentity) !== stable(revisionIdentity)
    || plan.workspaceRevision !== revision || verificationFact.workspaceRevision !== revision
    || result.workspaceRevision !== revision || plan.planId !== result.planId
    || result.status !== 'passed' || plan.checks?.length !== result.checks?.length
    || !Array.isArray(plan.checks) || !Array.isArray(result.checks)) return records;
  const currentRuntime = contract.requirements.filter((item) => item.status === 'current' && item.proofPolicy === 'runtime_check');
  for (const requirement of currentRuntime) {
    const planned = plan.checks.filter((check) => check.requirementIds?.includes(requirement.requirementId));
    if (!planned.length) continue;
    const explicit = contract.explicitVerificationCommands.filter((item) => item.requirementId === requirement.requirementId);
    if (explicit.length) {
      const expected = explicit.map((entry) => ({
        command: entry.command,
        root: expectedExplicitRoot(plan.repositoryRoot, entry.cwdHint),
      }));
      if (expected.length !== planned.length || expected.some((item) => !item.root
        || planned.filter((check) => check.source === 'user' && check.command === item.command
          && check.projectRoot === item.root).length !== 1)) continue;
    }
    const resultChecks = [];
    for (const planCheck of planned) {
      const resultCheck = result.checks.find((item) => item.checkId === planCheck.checkId);
      if (!validPassedCheck(planCheck, resultCheck)) { resultChecks.length = 0; break; }
      resultChecks.push(resultCheck);
    }
    if (resultChecks.length !== planned.length) continue;
    records.push(makeVerificationEvidence({ attemptRow, contract, revision, requirement, checks: resultChecks, plan, result }));
  }
  return records;
}

function sameEvidencePayload(left, right) {
  if (!left || !right) return false;
  const strip = (record) => {
    const { createdAtMs, ...payload } = record;
    return payload;
  };
  return stable(strip(left)) === stable(strip(right));
}

function retainRawRuntimeEvidenceAsInformative(records) {
  return records.map((record) => {
    if (record?.kind !== 'runtime_check' || record.authority !== 'authoritative'
      || record.subject?.hostVerificationProof) return record;
    const base = { ...record };
    delete base.evidenceId;
    delete base.digest;
    const informative = { ...base, authority: 'informative', requirementIds: [] };
    const digest = sha256(stable(informative));
    const evidenceId = `evidence_${sha256(`evidence-source:${informative.sourceEventId}:${digest}`).slice(0, 24)}`;
    return { evidenceId, ...informative, digest };
  });
}

async function appendEvidenceRecords({ snapshot, attemptRow, records, guard, store, readSnapshot, leaseOwner, keyForEvidence, checkpoint }) {
  let goal = snapshot.goal;
  const knownBySource = new Map((snapshot.evidence || []).map((item) => [item.sourceEventId, item]));
  for (const evidence of records) {
    const existing = knownBySource.get(evidence.sourceEventId);
    if (existing) {
      if (!sameEvidencePayload(existing, evidence)) throw new EvidenceSourceConflictError(evidence.sourceEventId);
      continue;
    }
    goal = await guard.mutate((current) => store.appendEvidence(goal.goalId, {
      expectedVersion: current.goal.version, leaseOwner,
      leaseToken: current.goal.leaseToken, evidence,
      idempotencyKey: keyForEvidence(goal.goalId, attemptRow.attemptNo, evidence.sourceEventId),
    }));
    await checkpoint('after_evidence', {
      goalId: goal.goalId, attemptNo: attemptRow.attemptNo, evidenceId: evidence.evidenceId,
    });
    knownBySource.set(evidence.sourceEventId, evidence);
  }
  return readSnapshot(goal.goalId);
}

function hostProofArtifactEntries(snapshot, attempt, contract, revision) {
  return (snapshot.evidence || []).flatMap((item) => {
    const proof = item?.subject?.hostLocalProof;
    const provenance = item?.subject?.provenance;
    if (!proof || item.kind !== 'artifact' || item.authority !== 'authoritative'
      || item.goalId !== snapshot.goal.goalId || item.attemptNo !== attempt.attemptNo
      || item.workspaceRevision !== revision || !Array.isArray(item.requirementIds) || item.requirementIds.length !== 1
      || provenance?.source !== 'attempt_runtime_event' || provenance.goalId !== item.goalId
      || provenance.attemptNo !== item.attemptNo || provenance.contractVersion !== contract.contractVersion
      || provenance.objectiveHash !== contract.objectiveHash || provenance.sourceEventId !== item.sourceEventId
      || !Array.isArray(proof.targets)) return [];
    return proof.targets.filter((target) => typeof target.path === 'string' && target.path
      && ['create', 'modify', 'delete'].includes(target.operation)).map((target) => ({
      path: target.path, operation: target.operation, intentional: true,
      authority: 'safety_backstop', source: 'durable_host_local_proof',
    }));
  });
}

function durableEvidence(snapshot) {
  const records = (snapshot?.evidence || []).filter((item) => !(item?.kind === 'runtime_check'
    && item.authority === 'authoritative' && !item.subject?.hostVerificationProof));
  return { goalId: snapshot?.goal?.goalId, records };
}

module.exports = {
  MAX_PRIOR_WITNESSES,
  appendEvidenceRecords,
  bindAttemptProof,
  contractAtVersion,
  deriveGoalProofContext,
  durableEvidence,
  hostProofArtifactEntries,
  latestStoredVerification,
  retainRawRuntimeEvidenceAsInformative,
  sameEvidencePayload,
  verificationEvidence,
};
