'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
// All git calls of one capture share this budget.
const CAPTURE_DEADLINE_MS = 30_000;

class WorkspaceRevisionError extends Error {
  constructor(message, cause = null, reason = 'git_failed') {
    super(message, cause ? { cause } : undefined);
    this.name = 'WorkspaceRevisionError';
    this.code = 'WORKSPACE_REVISION_ERROR';
    this.reason = reason;
  }
}

class WorkspaceNotGitError extends WorkspaceRevisionError {
  constructor(message = 'workspace revision requires a git worktree', cause = null) {
    super(message, cause, 'not_git_worktree');
    this.name = 'WorkspaceNotGitError';
    this.code = 'WORKSPACE_NOT_GIT';
  }
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${stableJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function remainingMs(deadline) {
  const left = deadline.at - Date.now();
  if (left <= 0) throw new WorkspaceRevisionError('workspace revision capture timed out', null, 'timeout');
  return left;
}

async function runGit(cwd, args, {
  encoding = 'buffer', env = null, deadline, gitBinary = 'git',
} = {}) {
  try {
    const result = await execFileAsync(gitBinary, args, {
      cwd,
      encoding,
      windowsHide: true,
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      timeout: remainingMs(deadline),
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...(env || {}) },
    });
    return result.stdout;
  } catch (error) {
    if (error instanceof WorkspaceRevisionError) throw error;
    if (error?.killed || error?.code === 'ETIMEDOUT') {
      throw new WorkspaceRevisionError(`git ${args[0]} timed out while capturing workspace revision`, error, 'timeout');
    }
    const diagnostic = `${error?.stderr || ''}\n${error?.message || ''}`.toLowerCase();
    if (args[0] === 'rev-parse'
      && (/not a git repository/.test(diagnostic) || /not a git work tree/.test(diagnostic))) {
      throw new WorkspaceNotGitError('workspace revision requires a git worktree', error);
    }
    throw new WorkspaceRevisionError(`git ${args[0]} failed while capturing workspace revision`, error, 'git_failed');
  }
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function resolveGitWorkspace(cwd, deadline, gitBinary) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) {
    throw new WorkspaceRevisionError('cwd must be a non-empty string', null, 'invalid_argument');
  }
  let physicalCwd;
  try {
    physicalCwd = await fs.realpath(cwd);
  } catch (error) {
    throw new WorkspaceRevisionError('cwd cannot be resolved', error, 'cwd_unresolvable');
  }
  const rootText = await runGit(physicalCwd, ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8', deadline, gitBinary,
  });
  let root;
  try {
    root = await fs.realpath(String(rootText).trim());
  } catch (error) {
    throw new WorkspaceRevisionError('git worktree root cannot be resolved', error, 'cwd_unresolvable');
  }
  if (!inside(root, physicalCwd)) {
    throw new WorkspaceRevisionError('cwd is outside the resolved git worktree', null, 'cwd_outside_worktree');
  }
  return { physicalCwd, root };
}

function expectedRevisionId(snapshotDigest) {
  return `revision_${snapshotDigest.slice(0, 24)}`;
}

function validatePrevious(previous) {
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
    throw new WorkspaceRevisionError('previous revision must be an object', null, 'invalid_previous');
  }
  if (!Number.isSafeInteger(previous.sequence) || previous.sequence < 1) {
    throw new WorkspaceRevisionError('previous revision sequence must be a positive safe integer', null, 'invalid_previous');
  }
  if (typeof previous.snapshotDigest !== 'string' || !/^[0-9a-f]{64}$/.test(previous.snapshotDigest)) {
    throw new WorkspaceRevisionError('previous revision snapshotDigest must be sha256', null, 'invalid_previous');
  }
  if (previous.revisionId !== expectedRevisionId(previous.snapshotDigest)) {
    throw new WorkspaceRevisionError('previous revisionId does not match snapshotDigest', null, 'invalid_previous');
  }
  return previous;
}

function assignRevisionSequence({ snapshotDigest, previous = null } = {}) {
  if (typeof snapshotDigest !== 'string' || !/^[0-9a-f]{64}$/.test(snapshotDigest)) {
    throw new WorkspaceRevisionError('snapshotDigest must be a sha256 digest', null, 'invalid_argument');
  }
  const revisionId = expectedRevisionId(snapshotDigest);
  if (previous == null) return deepFreeze({ sequence: 1, revisionId });
  const prior = validatePrevious(previous);
  return deepFreeze({
    sequence: prior.snapshotDigest === snapshotDigest ? prior.sequence : prior.sequence + 1,
    revisionId,
  });
}

async function readBaseCommit(root, deadline, gitBinary) {
  try {
    const raw = await runGit(root, ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', deadline, gitBinary });
    const sha = String(raw).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      throw new WorkspaceRevisionError('git rev-parse returned a malformed HEAD', null, 'git_failed');
    }
    return sha;
  } catch (error) {
    const diagnostic = `${error?.cause?.stderr || ''}`.toLowerCase();
    if (error?.reason === 'git_failed' && error.cause
      && (diagnostic.includes('needed a single revision') || diagnostic.includes('unknown revision'))) {
      return '';
    }
    throw error;
  }
}

async function captureWorkspaceRevision({
  cwd,
  previous = null,
  deadlineMs = CAPTURE_DEADLINE_MS,
  gitBinary = 'git',
} = {}) {
  const deadline = { at: Date.now() + deadlineMs };
  const { root } = await resolveGitWorkspace(cwd, deadline, gitBinary);
  const baseCommit = await readBaseCommit(root, deadline, gitBinary);

  // Git content-addresses the whole worktree for us: a throwaway index seeded
  // from HEAD, `add -A` (nested repos become gitlinks, ignored files and
  // non-regular files are skipped) and `write-tree`. The real index is never
  // touched.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memda-revision-'));
  let treeOid;
  let partial = false;
  try {
    const env = { GIT_INDEX_FILE: path.join(tmpDir, 'index') };
    const run = (args, encoding = 'utf8') => runGit(root, args, { encoding, env, deadline, gitBinary });
    await run(baseCommit === '' ? ['read-tree', '--empty'] : ['read-tree', 'HEAD']);
    try {
      await run(['add', '-A', '--ignore-errors', '--', '.']);
    } catch (error) {
      // expected: measured: FIFOs/sockets exit 0 and are skipped; an unindexable file (e.g. mode 000) exits 1 and the tree omits it, so the snapshot is marked partial. Timeouts are rethrown.
      if (error?.reason === 'timeout') throw error;
      partial = true;
    }
    treeOid = String(await run(['write-tree'])).trim();
    if (!/^[0-9a-f]{40}$/.test(treeOid)) {
      throw new WorkspaceRevisionError('git write-tree returned a malformed tree id', null, 'git_failed');
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  const snapshot = { baseCommit, treeOid, partial };
  const snapshotDigest = sha256(stableJson(snapshot));
  const assigned = assignRevisionSequence({ snapshotDigest, previous });
  return deepFreeze({ ...assigned, snapshotDigest, baseCommit, treeOid, partial });
}

async function inspectWorkspaceRevisionSupport({ cwd, deadlineMs, gitBinary } = {}) {
  try {
    const snapshot = await captureWorkspaceRevision({
      cwd,
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
      ...(gitBinary === undefined ? {} : { gitBinary }),
    });
    return deepFreeze({ supported: true, authority: 'git', reason: '', snapshot });
  } catch (error) {
    if (error instanceof WorkspaceNotGitError) {
      return deepFreeze({
        supported: false, authority: 'git', reason: 'not_git_worktree', detail: '', code: 'WORKSPACE_NOT_GIT',
      });
    }
    return deepFreeze({
      supported: false,
      authority: 'git',
      reason: 'capture_failed',
      detail: String(error?.message || error),
      code: error?.code || 'WORKSPACE_REVISION_ERROR',
    });
  }
}

module.exports = {
  WorkspaceRevisionError,
  WorkspaceNotGitError,
  CAPTURE_DEADLINE_MS,
  assignRevisionSequence,
  captureWorkspaceRevision,
  inspectWorkspaceRevisionSupport,
};
