'use strict';

const { readLocalFileState, localRelativePath, resolveLocalProjectRoot } = require('../lib/goal-local-state');
const { signLocalWitness } = require('../lib/goal-local-witness');

const PURPOSE = 'memda.goal.local-witness.v1';
const PROTECTED_FIELDS = [
  'goalId', 'contractVersion', 'objectiveHash', 'attemptNo', 'providerRunId',
];

function proofUnavailable(code) {
  return { proofUnavailable: { code } };
}

function safeProofCode(error) {
  switch (error?.code) {
    case 'MEMDA_GOAL_LOCAL_STATE_TOO_LARGE': return 'local_state_too_large';
    case 'MEMDA_GOAL_LOCAL_STATE_CHANGED': return 'local_state_changed';
    case 'MEMDA_GOAL_LOCAL_STATE_UNSAFE': return 'local_state_unsafe';
    case 'invalid_transition': return 'no_observed_change';
    case 'invalid_operation': return 'unsupported_operation';
    default: return 'witness_unavailable';
  }
}

function protectedPayloadBase(ctx) {
  const proof = ctx?.goalProofContext;
  if (proof == null) return { absent: true };
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)
      || typeof ctx.toolCallId !== 'string' || !ctx.toolCallId
      || typeof ctx.projectRoot !== 'string' || !ctx.projectRoot
      || PROTECTED_FIELDS.some((field) => !Object.hasOwn(proof, field))) {
    return { unavailable: proofUnavailable('invalid_proof_context') };
  }
  return {
    base: {
      schemaVersion: 1,
      purpose: PURPOSE,
      goalId: proof.goalId,
      contractVersion: proof.contractVersion,
      objectiveHash: proof.objectiveHash,
      attemptNo: proof.attemptNo,
      providerRunId: proof.providerRunId,
      toolCallId: ctx.toolCallId,
    },
    projectRoot: ctx.projectRoot,
  };
}

async function prepareLocalWitness(ctx, targetPath) {
  const protectedContext = protectedPayloadBase(ctx);
  if (protectedContext.absent) return null;
  if (protectedContext.unavailable) return protectedContext.unavailable;
  try {
    const projectRoot = await resolveLocalProjectRoot(protectedContext.projectRoot);
    const relativePath = localRelativePath(projectRoot, targetPath);
    return { ...protectedContext, projectRoot, relativePath };
  } catch (error) {
    return proofUnavailable(safeProofCode(error));
  }
}

async function beginLocalMutationWitness(ctx, targetPath, operation) {
  const prepared = await prepareLocalWitness(ctx, targetPath);
  if (!prepared || prepared.proofUnavailable) return prepared;
  try {
    const before = await readLocalFileState(prepared.projectRoot, prepared.relativePath);
    const witnessOperation = operation === 'write'
      ? (before.exists ? 'modify' : 'create')
      : operation;
    return { ...prepared, operation: witnessOperation, before };
  } catch (error) {
    return proofUnavailable(safeProofCode(error));
  }
}

async function finishLocalMutationWitness(started) {
  if (!started || started.proofUnavailable) return started || null;
  try {
    const after = await readLocalFileState(started.projectRoot, started.relativePath);
    const localWitness = signLocalWitness({
      ...started.base,
      projectRoot: started.projectRoot,
      path: started.relativePath,
      operation: started.operation,
      before: started.before,
      after,
    });
    return { localWitness };
  } catch (error) {
    return proofUnavailable(safeProofCode(error));
  }
}

async function finishLocalReadWitness(ctx, targetPath, observedDigest) {
  const prepared = await prepareLocalWitness(ctx, targetPath);
  if (!prepared || prepared.proofUnavailable) return prepared;
  try {
    const after = await readLocalFileState(prepared.projectRoot, prepared.relativePath);
    if (!after.exists || after.digest !== observedDigest) return proofUnavailable('local_state_changed');
    const localWitness = signLocalWitness({
      ...prepared.base,
      projectRoot: prepared.projectRoot,
      path: prepared.relativePath,
      operation: 'read',
      before: { exists: true, digest: observedDigest },
      after,
    });
    return { localWitness };
  } catch (error) {
    return proofUnavailable(safeProofCode(error));
  }
}

module.exports = {
  beginLocalMutationWitness,
  finishLocalMutationWitness,
  finishLocalReadWitness,
  prepareLocalWitness,
};
