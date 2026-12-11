'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { readPrivateJson } = require('./recovery-private-file');

// The writer witness is read with the system `lsof`, from fixed absolute paths only: a
// PATH-resolved binary is caller-controlled and must not be able to answer (or refuse) a
// piece of recovery evidence. macOS installs lsof under /usr/sbin, Debian-family Linux
// under /usr/bin, so the probe walks both in that order -- same rule as
// tools/deflake-source-snapshot.js's `lsofCwdUsers` (ENOENT moves on, any other refusal is
// unknown), minus its leading bare-`lsof` PATH candidate.
const LSOF_CANDIDATES = Object.freeze(['/usr/sbin/lsof', '/usr/bin/lsof']);

// Controller ownership is rewritten by normal adoption; provider binding,
// workspace, origin, model and all other stable columns remain in the witness.
const VOLATILE_RECIPE_FIELDS = new Set(['pid', 'ctm_pid', 'ctm_instance_id', 'current_owner_instance_id', 'updated_at', 'last_heartbeat', 'last_activity', 'last_user_prompt_input_at', 'last_meaningful_activity_at', 'attention_dismissed_at', 'attention_dismissed_input_at']);
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}
function digest(value) { return crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex'); }
function recipeDigest(row) {
  if (!row) return null;
  row = { ...row };
  if (row.ctm_session_id !== undefined) row.session_id = row.ctm_session_id;
  row.agent_session_id = row.claude_session_id = row.agent_session_id || row.claude_session_id || null;
  row.agent_project_dir = row.claude_project_dir = row.agent_project_dir || row.claude_project_dir || null;
  return digest(Object.fromEntries(Object.keys(row).filter((key) => !VOLATILE_RECIPE_FIELDS.has(key)).map((key) => [key, key === 'args' && typeof row[key] === 'string' ? JSON.parse(row[key]) : row[key] ?? null])));
}
function draftDigest(witness, logicalSessionId) {
  return digest({ logicalSessionId, text: witness?.draftFields?._terminalInputDraft?.text || '', attachments: witness?.draftFields?._terminalAttachmentDraft?.attachments || [], submission: witness?.draftFields?._terminalAttachmentDraft?.submission || null });
}
function identity(value) {
  return value && Number.isSafeInteger(value.pid) && value.pid > 0 && typeof value.birth === 'string' && value.birth.length > 0 && value.birth.length < 256 &&
    Number.isSafeInteger(value.uid) && value.uid === process.getuid?.() && typeof value.executable === 'string' && path.isAbsolute(value.executable) && value.executable.length < 4096;
}
function assertRecoveryInput(input) {
  const bounded = (s) => typeof s === 'string' && s.length > 0 && s.length < 256 && !/[\x00-\x1f]/.test(s);
  const sha = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
  if (!bounded(input?.logicalSessionId) || !bounded(input.nativeThreadId) || !identity(input.expectedOldController)) throw new Error('invalid recovery identity');
  for (const target of [input.original, input.duplicate]) {
    if (!identity(target) || !bounded(target.hostId) || !identity(target.host) || !sha(target.recipeDigest) || typeof target.socketPath !== 'string' || !path.isAbsolute(target.socketPath) || target.socketPath.length > 4096) throw new Error('invalid recovery target');
  }
  if (input.original.pid === input.duplicate.pid || input.original.hostId === input.duplicate.hostId || [input.original.pid, input.duplicate.pid].includes(input.expectedOldController.pid)) throw new Error('recovery owners must be distinct');
  if (!bounded(input.draft?.revision) || !sha(input.draft?.digest) || !path.isAbsolute(input.draft?.backupPath || '')) throw new Error('invalid recovery draft');
  const witness = input.writerWitness;
  if (witness?.kind !== 'operator-selected-original' || witness.provider !== 'codex' || witness.nativeThreadId !== input.nativeThreadId || !path.isAbsolute(witness.codexHome || '') || !bounded(String(witness.lockFile?.inode || '')) || !bounded(String(witness.lockFile?.dev || '')) || !identity(witness.holder) || witness.holder.pid !== input.original.pid || witness.holder.birth !== input.original.birth) throw new Error('invalid writer witness');
}

async function verifyWriterWitness(operation, { execFileImpl = execFile } = {}) {
  const witness = operation.writerWitness;
  if (await fs.promises.realpath(witness.codexHome) !== witness.codexHome || !/^[0-9a-f-]{36}$/i.test(operation.nativeThreadId)) return false;
  const lockPath = path.join(witness.codexHome, 'thread-writer-locks', `${operation.nativeThreadId}.lock`);
  const stat = await fs.promises.lstat(lockPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== operation.original.uid || String(stat.ino) !== String(witness.lockFile.inode) || String(stat.dev) !== String(witness.lockFile.dev)) return false;
  // This is continuity of an explicitly selected owner's descriptor, not a
  // generic claim that an open fd proves advisory-lock ownership.
  return new Promise((resolve, reject) => {
    const probe = (index) => execFileImpl(LSOF_CANDIDATES[index], ['-nP', '-Fpf', '--', lockPath], { timeout: 3000, maxBuffer: 64 * 1024 }, (error, stdout) => {
      // Only a candidate that is not installed at this location (ENOENT) falls through to
      // the next one: a sampler that ran and refused must not be bypassed by a second
      // binary, so every other failure is decided by this candidate alone.
      if (error?.code === 'ENOENT' && index + 1 < LSOF_CANDIDATES.length) return probe(index + 1);
      // Evidence is tri-state: exit 1 with no holder is a real change, but any
      // other sampler failure (timeout, signal, spawn error) is `unknown`, which
      // callers must treat as a retryable hold rather than "the writer changed".
      if (error) {
        if (error.code === 1 && !String(stdout).trim()) return resolve(false);
        return reject(Object.assign(new Error(`writer witness unavailable: lsof code=${error.code ?? ''} signal=${error.signal ?? ''} killed=${!!error.killed}`), { code: 'RECOVERY_EVIDENCE_UNKNOWN' }));
      }
      const holders = String(stdout).split('\n').filter((line) => /^p\d+$/.test(line)).map((line) => Number(line.slice(1)));
      resolve(holders.length === 1 && holders[0] === operation.original.pid);
    });
    probe(0);
  });
}

async function verifyPreservedEvidence(operation, tasks) {
  const task = tasks.find((row) => row.session_id === operation.logicalSessionId);
  if (recipeDigest(task) !== operation.original.recipeDigest || operation.original.recipeDigest !== operation.duplicate.recipeDigest) return false;
  const draft = await readPrivateJson(operation.draft.backupPath);
  if (draftDigest(draft, operation.logicalSessionId) !== operation.draft.digest) return false;
  if (operation.preservation) {
    const fresh = await readPrivateJson(operation.preservation.preservationPath);
    if (draftDigest(fresh, operation.logicalSessionId) !== operation.draft.digest) return false;
  }
  return await verifyWriterWitness(operation);
}

async function verifyConfirmationReceipt(operation, receipt) {
  const route = receipt?.observedRoute;
  if (receipt?.operationId !== operation.operationId || receipt.controllerIdentity?.pid !== operation.controllerIdentity?.pid || receipt.controllerIdentity?.birth !== operation.controllerIdentity?.birth || !route || route.logicalSessionId !== operation.logicalSessionId || route.nativeThreadId !== operation.nativeThreadId || route.pid !== operation.duplicate.pid || route.birth !== operation.duplicate.birth || route.hostId !== (operation.handoff?.oldTarget.hostId || operation.duplicate.hostId) || receipt.preservationPath === operation.draft.backupPath) throw new Error('fresh preservation receipt identity mismatch');
  const proof = await readPrivateJson(receipt.preservationPath);
  const stat = await fs.promises.stat(receipt.preservationPath);
  if (stat.mtimeMs < operation.fenceCreatedAt || draftDigest(proof, operation.logicalSessionId) !== operation.draft.digest) throw new Error('fresh preservation content changed');
}

module.exports = { recipeDigest, draftDigest, assertRecoveryInput, verifyPreservedEvidence, verifyWriterWitness, verifyConfirmationReceipt };
