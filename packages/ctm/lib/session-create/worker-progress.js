'use strict';

const { execFile } = require('../process-launch');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER_BYTES = 1024 * 1024;
const MAX_UNTRACKED_METADATA = 64;
const EMPTY = Buffer.alloc(0);

async function runGit(args, { cwd, timeoutMs, maxBufferBytes, signal }) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, '--no-optional-locks', ...args], {
    timeout: timeoutMs,
    maxBuffer: maxBufferBytes,
    encoding: 'buffer',
    windowsHide: true,
    signal, // an aborted signal kills the child and clears its timeout timer
  });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
}

const MAX_CHANGED_PATHS = 256;

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value);
  if (value && Buffer.isBuffer(value.stdout)) return value.stdout;
  if (value && typeof value.stdout === 'string') return Buffer.from(value.stdout);
  throw new TypeError('git helper returned no output buffer');
}

function parseNulTokens(buffer) {
  return buffer.toString('utf8').split('\0').filter((item, index, all) => item !== '' || index < all.length - 1);
}

function parseStatus(buffer) {
  const tokens = parseNulTokens(buffer);
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i];
    if (record.length < 4 || record[2] !== ' ') throw new Error('malformed git status record');
    const status = record.slice(0, 2);
    const filePath = record.slice(3);
    if (!filePath) throw new Error('empty git status path');
    entries.push({ status, filePath });
    if (status.includes('R') || status.includes('C')) i += 1; // -z rename/copy records carry the second path as another token.
  }
  return entries;
}

function parseNumstat(buffer) {
  const tokens = parseNulTokens(buffer);
  let linesAdded = 0;
  let linesRemoved = 0;
  let binary = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i];
    const firstTab = record.indexOf('\t');
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab < 0 || secondTab < 0) throw new Error('malformed git numstat record');
    const added = record.slice(0, firstTab);
    const removed = record.slice(firstTab + 1, secondTab);
    const filePath = record.slice(secondTab + 1);
    if (!filePath) i += 2; // NUL-delimited rename/copy record: old and new path follow.
    if (added === '-' || removed === '-') {
      binary = true;
      continue;
    }
    if (!/^\d+$/.test(added) || !/^\d+$/.test(removed)) throw new Error('invalid git numstat counts');
    linesAdded += Number(added);
    linesRemoved += Number(removed);
  }
  return { linesAdded, linesRemoved, binary };
}

function unknownSnapshot(atMs) {
  return {
    scope: 'workspace', atMs,
    editAttribution: 'unattributed_workspace',
    filesChanged: null, linesAdded: null, linesRemoved: null,
    untrackedFiles: null, fingerprint: null, error: 'git_measurement_failed',
  };
}

function isGitExitFailure(error) {
  return Number.isInteger(error && error.code) && !error.killed;
}

function createFingerprint(rawDiff, untrackedMetadata) {
  const hash = crypto.createHash('sha256');
  hash.update('worker-progress-v1\0');
  hash.update(rawDiff);
  hash.update('\0untracked-metadata\0');
  hash.update(JSON.stringify(untrackedMetadata));
  return hash.digest('hex');
}

/**
 * Capture bounded workspace evidence. This is evidence about the whole workspace,
 * not attribution to the worker or any particular tool invocation.
 */
async function captureWorkerProgress(cwd, { runGit: injectedRunGit, now = Date.now, signal, paths = null } = {}) {
  const atMs = typeof now === 'function' ? now() : Date.now();
  const owned = Array.isArray(paths) && paths.length > 0;
  const scope = owned ? 'owned_paths' : 'workspace';
  const editAttribution = owned ? 'owned_paths' : 'unattributed_workspace';
  if (owned) {
    const rootDir = path.resolve(cwd);
    const bad = paths.some((p) => {
      if (typeof p !== 'string' || !p || path.isAbsolute(p)) return true;
      const rel = path.relative(rootDir, path.resolve(rootDir, p));
      return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    });
    if (bad) return { ...unknownSnapshot(atMs), scope, editAttribution, error: 'owned_path_unsupported' };
  }
  const spec = owned ? ['--', ...paths] : [];
  const underOwned = (filePath) => paths.some((p) => {
    const dir = p.replace(/\/+$/, '');
    return filePath === dir || filePath.startsWith(`${dir}/`);
  });
  const rawGit = injectedRunGit || runGit;
  const options = { cwd, timeoutMs: GIT_TIMEOUT_MS, maxBufferBytes: GIT_MAX_BUFFER_BYTES, signal };
  // An aborted capture runs no further git command: the throw lands in the catch below and returns the unknown snapshot.
  const git = (args, opts) => {
    if (signal?.aborted) throw new Error('worker progress capture aborted');
    return rawGit(args, opts);
  };
  try {
    const statusBuffer = asBuffer(await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', ...spec], options));
    const entries = parseStatus(statusBuffer).filter((e) => !owned || underOwned(e.filePath));
    let hasHead = true;
    try {
      const head = asBuffer(await git(['rev-parse', '--verify', '--quiet', 'HEAD'], options));
      hasHead = head.toString('utf8').trim().length > 0;
    } catch (error) {
      if (!isGitExitFailure(error)) throw error;
      hasHead = false; // A valid unborn repository has no resolvable HEAD.
    }

    const baseArgs = ['diff', '--no-ext-diff', '--no-textconv'];
    const baselineArgs = hasHead ? ['HEAD'] : ['--cached'];
    const numstat = asBuffer(await git([...baseArgs, '--numstat', '-z', ...baselineArgs, ...spec], options));
    // Hash the actual bounded patch bytes; --raw uses an all-zero worktree blob id
    // and cannot distinguish two content edits to the same tracked path.
    const patch = asBuffer(await git([...baseArgs, '--binary', ...baselineArgs, ...spec], options));
    const counts = parseNumstat(numstat);
    let fingerprintDiff = patch;
    let incompleteUnborn = false;
    if (!hasHead) {
      const unstagedNumstat = asBuffer(await git([...baseArgs, '--numstat', '-z', ...spec], options));
      const unstagedPatch = asBuffer(await git([...baseArgs, '--binary', ...spec], options));
      incompleteUnborn = unstagedNumstat.length > 0;
      fingerprintDiff = Buffer.concat([patch, Buffer.from('\0unborn-worktree\0'), unstagedPatch]);
    }

    const allChanged = [...new Set(entries.map((entry) => entry.filePath))].sort();
    const changedPaths = allChanged.slice(0, MAX_CHANGED_PATHS);
    const changedTruncated = allChanged.length > MAX_CHANGED_PATHS;
    const untracked = entries.filter((entry) => entry.status === '??');
    const filesChanged = entries.length;
    const untrackedFiles = untracked.length;
    if (untrackedFiles > MAX_UNTRACKED_METADATA) {
      return {
        scope, atMs, filesChanged,
        editAttribution,
        linesAdded: null, linesRemoved: null, untrackedFiles, changedPaths,
        fingerprint: null, partial: true, error: 'untracked_metadata_limit',
      };
    }

    const root = path.resolve(cwd);
    const untrackedMetadata = [];
    for (const entry of untracked) {
      const fullPath = path.resolve(root, entry.filePath);
      const relative = path.relative(root, fullPath);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return {
          scope, atMs, filesChanged, linesAdded: null, linesRemoved: null,
          editAttribution,
          untrackedFiles, fingerprint: null, partial: true, error: 'untracked_path_unsupported',
        };
      }
      let stat;
      try {
        stat = await fs.lstat(fullPath);
      } catch {
        return {
          scope, atMs, filesChanged, linesAdded: null, linesRemoved: null,
          editAttribution,
          untrackedFiles, fingerprint: null, partial: true, error: 'untracked_metadata_unavailable',
        };
      }
      untrackedMetadata.push({
        path: entry.filePath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        mode: stat.mode,
        type: stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'symlink' : 'other',
      });
    }

    const countsKnown = untrackedFiles === 0 && !counts.binary && !incompleteUnborn;
    const partial = incompleteUnborn;
    return {
      scope,
      atMs,
      editAttribution,
      filesChanged,
      linesAdded: countsKnown ? counts.linesAdded : null,
      linesRemoved: countsKnown ? counts.linesRemoved : null,
      untrackedFiles, changedPaths,
      ...(owned && { ownedFilesChanged: entries.length }),
      fingerprint: createFingerprint(fingerprintDiff, untrackedMetadata),
      ...(changedTruncated && { changedPathsTruncated: true }),
      ...(partial && { partial: true, error: 'unborn_unstaged_diff_not_fully_comparable' }),
    };
  } catch {
    return unknownSnapshot(atMs);
  }
}

module.exports = { captureWorkerProgress };
