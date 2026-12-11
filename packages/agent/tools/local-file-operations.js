'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { replaceDetailed } = require('./edit-replacers');
const {
  beginLocalMutationWitness,
  finishLocalMutationWitness,
  finishLocalReadWitness,
} = require('./local-goal-witness');
const { MAX_LOCAL_STATE_BYTES } = require('../lib/goal-local-state');

function createLocalFileOperations({
  resolveToolPath,
  resolveProjectPath,
  realpathBestEffort,
  isBinaryFile,
  withFileEditLock,
  formatAfterEdit,
  appendLspDiagnostics,
  loadReadInstructionMetadata,
  defaultReadLimit,
  maxLineLength,
  maxLineSuffix,
  maxReadBytes,
}) {
  function attachProof(result, proof) {
    return proof ? { ...result, ...proof } : result;
  }

  function noMutationProof(started) {
    if (!started) return null;
    if (started.proofUnavailable) return started;
    return { proofUnavailable: { code: 'no_observed_change' } };
  }

  function assertMutationNotAborted(proofContext) {
    if (!proofContext?.signal?.aborted) return;
    const error = new Error('Local file mutation was cancelled before commit');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    throw error;
  }

  function targetChangedError() {
    const error = new Error('Target path changed during preflight; re-read the file and retry');
    error.code = 'MEMDA_LOCAL_TARGET_CHANGED';
    return error;
  }

  // Re-resolve right before the effect: the awaited preflight (FileTracker, proof
  // pre-state read) leaves a window in which the target or an ancestor can be
  // swapped for a symlink. Narrows that window; not an atomic filesystem jail.
  function assertTargetUnchanged(filePath, allowOutsideRoot, projectRoot, resolved) {
    const again = resolveToolPath(filePath, allowOutsideRoot ? null : projectRoot);
    if (again !== resolved) throw targetChangedError();
  }

  async function readFile(filePath, {
    max_bytes, offset, limit, sessionId, instructionSessionId, projectRoot, proofContext,
  } = {}) {
    const resolved = resolveToolPath(filePath, projectRoot);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch (error) {
      if (error.code === 'EACCES') return { error: `Permission denied: ${resolved}` };
      return { error: `File not found: ${resolved}` };
    }

    if (stat.isDirectory()) {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const lines = entries.map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name);
      return {
        content: `Directory: ${resolved}\n${lines.join('\n')}\n(${entries.length} entries)`,
        truncated: false,
        total_size: 0,
      };
    }

    if (isBinaryFile(resolved, stat.size)) return { error: `Cannot read binary file: ${resolved}` };

    if (sessionId) {
      const FileTracker = require('./file-tracker');
      await FileTracker.recordRead(resolved, sessionId);
    }

    const readLimit = limit || defaultReadLimit;
    const readOffset = offset || 1;
    const startLine = readOffset - 1;
    const raw = fs.readFileSync(resolved, 'utf8');
    const allLines = raw.split('\n');
    const totalLines = allLines.length;
    const sliced = allLines.slice(startLine, startLine + readLimit);
    let bytes = 0;
    let byteCut = false;
    let lineCapped = false;
    const numbered = [];
    const maxBytes = max_bytes || maxReadBytes;

    for (let i = 0; i < sliced.length; i += 1) {
      let line = sliced[i];
      if (line.length > maxLineLength) {
        lineCapped = true;
        line = `${line.substring(0, maxLineLength)}${maxLineSuffix}`;
      }
      const lineBytes = Buffer.byteLength(line, 'utf8') + (i > 0 ? 1 : 0);
      if (bytes + lineBytes > maxBytes) {
        byteCut = true;
        break;
      }
      numbered.push(`${startLine + i + 1}: ${line}`);
      bytes += lineBytes;
    }

    const lastLine = startLine + numbered.length;
    const more = lastLine < totalLines;
    let footer;
    if (byteCut) {
      footer = `(Output capped at ${Math.round(maxBytes / 1024)}KB. Showing lines ${readOffset}-${lastLine}. Use offset=${lastLine + 1} to continue.)`;
    } else if (more) {
      footer = `(Showing lines ${readOffset}-${lastLine} of ${totalLines}. Use offset=${lastLine + 1} to continue.)`;
    } else {
      footer = `(End of file - total ${totalLines} lines)`;
    }

    let result = {
      content: `${numbered.join('\n')}\n\n${footer}`,
      truncated: more || byteCut,
      total_size: stat.size,
      ...loadReadInstructionMetadata(resolved, { sessionId, instructionSessionId, projectRoot }),
    };
    const readBytes = Buffer.byteLength(raw, 'utf8');
    const completeObservation = Number(readOffset) === 1
      && !more && !byteCut && !lineCapped
      && stat.size <= MAX_LOCAL_STATE_BYTES
      && readBytes <= MAX_LOCAL_STATE_BYTES;
    if (completeObservation && proofContext?.goalProofContext != null) {
      const digest = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
      result = attachProof(result, await finishLocalReadWitness(proofContext, resolved, digest));
    }
    return result;
  }

  async function writeFile(filePath, content, {
    sessionId, projectRoot, allowOutsideRoot = false, proofContext,
  } = {}) {
    const resolved = resolveToolPath(filePath, allowOutsideRoot ? null : projectRoot);
    return withFileEditLock(resolved, async () => {
      let FileTracker = null;
      if (sessionId) {
        FileTracker = require('./file-tracker');
        await FileTracker.assertUnchanged(resolved, sessionId);
      }
      const witnessStart = await beginLocalMutationWitness(proofContext, resolved, 'write');
      assertMutationNotAborted(proofContext);
      assertTargetUnchanged(filePath, allowOutsideRoot, projectRoot, resolved);
      const dir = path.dirname(resolved);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(resolved, content, 'utf8');
      const formatting = await formatAfterEdit(resolved, projectRoot);
      if (FileTracker) await FileTracker.recordCurrent(resolved, sessionId);
      const result = attachProof({
        written: true,
        path: resolved,
        bytes: Buffer.byteLength(formatting.content),
        content: formatting.content,
        formatting: formatting.evidence,
      }, await finishLocalMutationWitness(witnessStart));
      return appendLspDiagnostics(result, resolved);
    });
  }

  async function deleteFile(filePath, { projectRoot, proofContext } = {}) {
    if (!projectRoot) throw new Error('delete_file requires a project root');
    const root = realpathBestEffort(path.resolve(projectRoot));
    const requested = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(root, filePath);
    const resolved = resolveProjectPath(requested, root);
    const relative = path.relative(root, resolved);
    if (!relative) throw new Error('delete_file cannot delete the project root');
    if (relative === '.git' || relative.startsWith(`.git${path.sep}`)) {
      throw new Error('delete_file cannot delete .git metadata');
    }
    return withFileEditLock(resolved, async () => {
      let stat;
      try {
        stat = fs.lstatSync(requested);
      } catch (error) {
        if (error.code === 'ENOENT') return { deleted: false, missing: true, path: requested };
        throw error;
      }
      if (stat.isDirectory()) {
        throw new Error('delete_file only deletes files; remove files individually and leave directories intact');
      }
      const isSymlinkPath = stat.isSymbolicLink() || requested !== resolved;
      const witnessStart = isSymlinkPath
        ? (proofContext?.goalProofContext == null ? null : { proofUnavailable: { code: 'symlink_target' } })
        : await beginLocalMutationWitness(proofContext, resolved, 'delete');
      assertMutationNotAborted(proofContext);
      if (resolveProjectPath(requested, root) !== resolved) throw targetChangedError();
      let recheck;
      try {
        recheck = fs.lstatSync(requested);
      } catch (error) {
        if (error.code === 'ENOENT') throw targetChangedError();
        throw error;
      }
      if (recheck.isSymbolicLink() !== stat.isSymbolicLink()) throw targetChangedError();
      fs.unlinkSync(requested);
      const result = { deleted: true, path: requested };
      return attachProof(result, await finishLocalMutationWitness(witnessStart));
    });
  }

  async function editFile(filePath, oldString, newString, replaceAll = false, {
    sessionId, projectRoot, allowOutsideRoot = false, proofContext,
  } = {}) {
    if (!filePath || !oldString) throw new Error('file_path and old_string are required');
    if (oldString === newString) throw new Error('old_string and new_string must differ');
    const resolved = resolveToolPath(filePath, allowOutsideRoot ? null : projectRoot);
    return withFileEditLock(resolved, async () => {
      let FileTracker = null;
      if (sessionId) {
        FileTracker = require('./file-tracker');
        await FileTracker.assertUnchanged(resolved, sessionId);
      }
      const witnessStart = await beginLocalMutationWitness(proofContext, resolved, 'modify');
      const content = fs.readFileSync(resolved, 'utf8');
      let replacement;
      try {
        replacement = replaceDetailed(content, oldString, newString, replaceAll);
      } catch (error) {
        if (isAlreadyAppliedEdit(content, oldString, newString)) {
          if (FileTracker) await FileTracker.recordCurrent(resolved, sessionId);
          return attachProof({
            edited: false, unchanged: true, already_applied: true, path: resolved,
            bytes: Buffer.byteLength(content),
          }, noMutationProof(witnessStart));
        }
        throw error;
      }
      const updated = replacement.content;
      if (updated === content) {
        if (isAlreadyAppliedEdit(content, oldString, newString)) {
          if (FileTracker) await FileTracker.recordCurrent(resolved, sessionId);
          return attachProof({
            edited: false, unchanged: true, already_applied: true, path: resolved,
            bytes: Buffer.byteLength(content),
          }, noMutationProof(witnessStart));
        }
        throw new Error(
          'edit_file no-op: applying old_string -> new_string left the file byte-identical. The match likely missed; provide more unique old_string context.'
        );
      }
      assertMutationNotAborted(proofContext);
      assertTargetUnchanged(filePath, allowOutsideRoot, projectRoot, resolved);
      fs.writeFileSync(resolved, updated, 'utf8');
      const formatting = await formatAfterEdit(resolved, projectRoot);
      if (FileTracker) await FileTracker.recordCurrent(resolved, sessionId);
      const result = attachProof({
        edited: true,
        path: resolved,
        bytes: Buffer.byteLength(formatting.content),
        content: formatting.content,
        formatting: formatting.evidence,
        replacerUsed: replacement.replacerUsed,
      }, await finishLocalMutationWitness(witnessStart));
      return appendLspDiagnostics(result, resolved);
    });
  }

  function isAlreadyAppliedEdit(content, oldString, newString) {
    if (!newString || typeof newString !== 'string') return false;
    if (content.includes(oldString)) return false;
    return content.includes(newString);
  }

  return { readFile, writeFile, deleteFile, editFile };
}

module.exports = { createLocalFileOperations };
