'use strict';

// A deliberately narrow, dependency-injected recovery barrier.  It is
// durable so a controller crash cannot turn a partial duplicate retirement into
// permission to create another resume process.  This module owns no provider,
// database, registry, or signal API; server wiring supplies those capabilities.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readPrivateJson } = require('./recovery-private-file');
const { assertRecoveryInput, verifyConfirmationReceipt } = require('./recovery-evidence');
const { isWritableOnlyByOwner } = require('@memda/shared/owner-write-safety');

const DIRNAME = 'surviving-owner-recovery';
const STAGES = new Set(['staged', 'awaiting-preservation', 'retiring', 'ready-to-adopt', 'completed']);
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_OPERATION_BYTES = 128 * 1024;
const NOTICE = 'This conversation is open in another app';
const NOTICE_CONTINUATION = 'Close it there and press R to continue here.';

function operationDir(dataDir) { return path.join(String(dataDir || ''), DIRNAME); }
function operationPath(dataDir, operationId) {
  if (!OPERATION_ID.test(String(operationId || ''))) throw new Error('invalid recovery operation id');
  return path.join(operationDir(dataDir), `${operationId}.json`);
}

async function ensureOperationDir(dataDir) {
  if (!path.isAbsolute(dataDir)) throw new Error('recovery data directory must be absolute');
  const root = await fs.promises.lstat(dataDir);
  if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== process.getuid?.() || !isWritableOnlyByOwner(root)) throw new Error('unsafe recovery data directory');
  const dir = operationDir(dataDir);
  try { await fs.promises.mkdir(dir, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; /* expected: existing private operation directory */ }
  const stat = await fs.promises.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (typeof process.getuid === 'function' && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0) {
    throw new Error('surviving-owner recovery directory must be owner-only');
  }
  return dir;
}

async function writeOperation(dataDir, operation, { exclusive = false } = {}) {
  const dir = await ensureOperationDir(dataDir);
  const finalPath = operationPath(dataDir, operation.operationId);
  const tempPath = path.join(dir, `.${operation.operationId}.${crypto.randomUUID()}.tmp`);
  const payload = `${JSON.stringify(operation, null, 2)}\n`;
  if (Buffer.byteLength(payload) > MAX_OPERATION_BYTES) throw new Error('recovery operation exceeds size limit');
  const handle = await fs.promises.open(tempPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try { await handle.writeFile(payload); await handle.sync(); } finally { await handle.close(); }
  if (exclusive) {
    try { await fs.promises.link(tempPath, finalPath); } finally { await fs.promises.unlink(tempPath); }
  } else await fs.promises.rename(tempPath, finalPath);
  const dirHandle = await fs.promises.open(dir, fs.constants.O_RDONLY);
  try { await dirHandle.sync(); } finally { await dirHandle.close(); }
  return operation;
}

async function readOperation(dataDir, operationId) {
  await ensureOperationDir(dataDir);
  const file = operationPath(dataDir, operationId);
  const value = await readPrivateJson(file, { maxBytes: MAX_OPERATION_BYTES });
  if (!value || value.version !== 1 || value.operationId !== operationId || !STAGES.has(value.stage)) throw new Error('invalid recovery operation record');
  assertRecoveryInput(value);
  return value;
}

function sameProcess(observed, expected) {
  return observed?.state === 'alive' && Number.isInteger(Number(observed.pid)) && Number(observed.pid) === Number(expected?.pid) &&
    typeof observed.birth === 'string' && observed.birth.length > 0 && observed.birth === expected?.birth;
}
function exactHost(observed, target, operation) {
  return observed?.state === 'running' && observed.hostId === target.hostId && Number(observed.pid) === Number(target.pid) &&
    observed.birth === target.birth && observed.logicalSessionId === operation.logicalSessionId &&
    observed.nativeThreadId === operation.nativeThreadId && observed.recipeDigest === target.recipeDigest;
}
function duplicateViewportIsCurrent(viewport) {
  const text = String(viewport?.readinessText || '');
  return viewport?.contractVersion === 2 && viewport?.seedProvenance === 'live' && viewport?.liveBytesSinceSeed > 0 && viewport?.writesPending === false &&
    text.includes(NOTICE) && text.includes(NOTICE_CONTINUATION);
}

function createSurvivingOwnerRecovery({ dataDir, sampleProcess, probeHost, shutdownDuplicate, refreshHost, verifyAdoption, verifyEvidence, controllerIdentity } = {}) {
  if (!dataDir || typeof sampleProcess !== 'function' || typeof probeHost !== 'function' || typeof shutdownDuplicate !== 'function' ||
      typeof refreshHost !== 'function' || typeof verifyAdoption !== 'function' || typeof verifyEvidence !== 'function') {
    throw new Error('surviving-owner recovery requires all production evidence adapters');
  }
  let serial = Promise.resolve();
  function locked(work) { const next = serial.then(work, work); serial = next.catch(() => { /* expected: the caller receives the rejection; subsequent queued work must remain runnable */ }); return next; }
  async function stage(input) { return locked(async () => {
    for (const key of ['logicalSessionId', 'nativeThreadId', 'original', 'duplicate', 'draft', 'expectedOldController']) {
      if (!input?.[key]) throw new Error(`recovery stage requires ${key}`);
    }
    if (input.operationId || input.stage || input.version || input.createdAt || input.preservation || input.duplicateRetired) throw new Error('stage input may not override recovery state');
    assertRecoveryInput(input);
    const operation = { version: 1, operationId: crypto.randomUUID(), stage: 'staged', createdAt: Date.now(), logicalSessionId: input.logicalSessionId, nativeThreadId: input.nativeThreadId, original: input.original, duplicate: input.duplicate, draft: input.draft, writerWitness: input.writerWitness, expectedOldController: input.expectedOldController, preservation: null, duplicateRetired: false, revision: 1 };
    return writeOperation(dataDir, operation, { exclusive: true });
  }); }
  async function status(operationId) { return readOperation(dataDir, operationId); }
  async function confirm(operationId, receipt) { return locked(async () => {
    const operation = await status(operationId);
    if (operation.stage === 'completed') return operation;
    if (!['awaiting-preservation', 'retiring', 'ready-to-adopt'].includes(operation.stage) || !operation.fenceNonce || receipt?.fenceNonce !== operation.fenceNonce || receipt?.revision !== operation.draft.revision || receipt?.digest !== operation.draft.digest) throw new Error('preservation challenge mismatch');
    await verifyConfirmationReceipt(operation, receipt);
    // The controller is the only lifecycle writer. A CLI confirmation is an
    // immutable receipt bound to this boot's challenge, never a record rewrite.
    const file = path.join(await ensureOperationDir(dataDir), `${operationId}.${operation.fenceNonce}.receipt`);
    const handle = await fs.promises.open(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(JSON.stringify({ revision: receipt.revision, digest: receipt.digest, fenceNonce: receipt.fenceNonce, preservationPath: receipt.preservationPath, confirmedAt: Date.now() })); await handle.sync(); }
    finally { await handle.close(); }
    const directory = await fs.promises.open(operationDir(dataDir), fs.constants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
    return operation;
  }); }
  // A sampler that cannot answer is `unknown`, not "the evidence changed": it
  // is a retryable hold, so a later bootstrap() can still send the shutdown.
  // Every other failure keeps its rejection semantics.
  async function advance(operation) {
    try { return await advanceInner(operation); }
    catch (error) {
      if (error?.code === 'RECOVERY_EVIDENCE_UNKNOWN') return { status: 'pending', reason: 'preservation-evidence-unknown', detail: error.message, operation };
      // A shutdown that was never sent, or that the host refused, is a retryable
      // hold: the persisted intent carries no ack, so the next poll re-sends.
      if (error?.code === 'RECOVERY_SHUTDOWN_UNSENT') return { status: 'pending', reason: 'duplicate-shutdown-unsent', detail: error.message, operation };
      if (error?.code === 'RECOVERY_SHUTDOWN_REJECTED') return { status: 'pending', reason: 'duplicate-shutdown-rejected', detail: error.reason, operation };
      throw error;
    }
  }
  async function advanceInner(operation) {
    const old = await sampleProcess(operation.expectedOldController.pid);
    if (sameProcess(old, operation.expectedOldController)) return { status: 'pending', reason: 'old-controller-alive', operation };
    if (old?.state !== 'dead') return { status: 'pending', reason: 'old-controller-unverified', operation };
    if (controllerIdentity?.state !== 'alive' || !controllerIdentity.birth) controllerIdentity = await sampleProcess(process.pid);
    if (controllerIdentity?.state !== 'alive' || !controllerIdentity?.birth || controllerIdentity.pid === operation.expectedOldController.pid) return { status: 'pending', reason: 'current-controller-unverified', operation };
    if (!sameProcess({ state: 'alive', ...operation.controllerIdentity }, controllerIdentity)) {
      operation.controllerIdentity = controllerIdentity;
      operation.preservation = null; operation.fenceNonce = crypto.randomUUID(); operation.fenceCreatedAt = Date.now();
      if (!operation.duplicateRetired && operation.stage !== 'retiring') operation.stage = 'awaiting-preservation';
      operation.revision += 1; await writeOperation(dataDir, operation);
    }
    if (!operation.preservation) {
      const receiptPath = path.join(operationDir(dataDir), `${operation.operationId}.${operation.fenceNonce}.receipt`);
      try {
        const receipt = await readPrivateJson(receiptPath, { maxBytes: 4096 });
        if (receipt.fenceNonce !== operation.fenceNonce || receipt.digest !== operation.draft.digest || receipt.revision !== operation.draft.revision) throw new Error('preservation receipt mismatch');
        operation.preservation = receipt;
      } catch (error) { if (error.code !== 'ENOENT') throw error; /* expected: operator has not confirmed this challenge */ }
    }
    if (!operation.preservation) {
      return { status: 'pending', reason: 'awaiting-preservation', operation };
    }
    if (!await verifyEvidence(operation)) return { status: 'pending', reason: 'preservation-evidence-changed', operation };
    const original = await probeHost(operation.original, operation, (next) => writeOperation(dataDir, next));
    if (!exactHost(original, operation.original, operation)) return { status: 'pending', reason: 'original-unverified', operation };
    if (!operation.duplicateRetired) {
      const before = await sampleProcess(operation.duplicate.pid);
      if (operation.stage !== 'retiring' || before.state !== 'dead') {
        const duplicate = await probeHost(operation.duplicate, operation, (next) => writeOperation(dataDir, next));
        if (!sameProcess(before, operation.duplicate) || !exactHost(duplicate, operation.duplicate, operation) || !duplicateViewportIsCurrent(duplicate.viewport)) return { status: 'pending', reason: 'duplicate-unverified', operation };
        // An acked shutdown is never re-sent: the still-live incarnation keeps
        // admission held. Without an ack, the same exactly-verified incarnation is
        // re-sent the persisted request id; the host fences on that incarnation.
        if (operation.stage === 'retiring' && operation.shutdownAckedAt) return { status: 'pending', reason: 'duplicate-exit-unverified', operation };
        if (operation.stage !== 'retiring') {
          // The intent is only committed once every fallible precondition holds, and
          // nothing fallible sits between the commit and the side effect below.
          if (!await verifyEvidence(operation)) return { status: 'pending', reason: 'preservation-evidence-changed', operation };
          operation.stage = 'retiring'; operation.shutdownRequestId = crypto.randomUUID(); operation.shutdownAckedAt = null; operation.revision += 1; await writeOperation(dataDir, operation);
        } else if (!operation.shutdownRequestId) {
          // A retiring record written before request ids existed gets one, durably, before any re-send.
          operation.shutdownRequestId = crypto.randomUUID(); operation.shutdownAckedAt = null; operation.revision += 1; await writeOperation(dataDir, operation);
        }
        await shutdownDuplicate({ hostId: operation.duplicate.hostId, pid: operation.duplicate.pid, birth: operation.duplicate.birth, sessionId: operation.logicalSessionId }, operation);
        operation.shutdownAckedAt = Date.now(); operation.revision += 1; await writeOperation(dataDir, operation);
      }
      const after = await sampleProcess(operation.duplicate.pid);
      if (after?.state !== 'dead' || (after.birth && after.birth !== operation.duplicate.birth)) return { status: 'pending', reason: 'duplicate-exit-unverified', operation };
      operation.duplicateRetired = true; operation.stage = 'ready-to-adopt'; operation.revision += 1; await writeOperation(dataDir, operation);
    }
    if (operation.membersRefreshedForController !== controllerIdentity.birth) {
      await refreshHost(operation);
      operation.membersRefreshedForController = controllerIdentity.birth;
      operation.revision += 1; await writeOperation(dataDir, operation);
    }
    const adopted = await verifyAdoption(operation);
    if (!(adopted?.adopted && Number(adopted.pid) === Number(operation.original.pid) && adopted.birth === operation.original.birth && adopted.hostId === operation.original.hostId && adopted.recipeDigest === operation.original.recipeDigest)) return { status: 'ready-to-adopt', reason: 'adoption-unverified', operation };
    operation.stage = 'completed'; operation.completedAt = Date.now(); operation.revision += 1; await writeOperation(dataDir, operation);
    return { status: 'completed', operation };
  }
  async function bootstrap() { return locked(async () => {
    let names = [];
    names = await fs.promises.readdir(await ensureOperationDir(dataDir));
    const pending = names.filter((name) => name.endsWith('.json')).sort();
    let ready = null, completed = null;
    for (const name of pending) {
      const operation = await status(name.slice(0, -5));
      if (operation.stage === 'completed') continue;
      const result = await advance(operation);
      if (result.status === 'pending') return result;
      if (result.status === 'ready-to-adopt') ready = result;
      if (result.status === 'completed') completed = result;
    }
    return ready || completed || { status: 'idle' };
  }); }
  return { stage, status, confirm, bootstrap };
}

module.exports = { DIRNAME, operationDir, operationPath, readOperation, createSurvivingOwnerRecovery, duplicateViewportIsCurrent, sameProcess };
