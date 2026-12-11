'use strict';

const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Applied even without a worktree .gitignore.
const DEFAULT_EXCLUDES = [
  'node_modules/',
  '.git/',
  'dist/',
  'build/',
  'coverage/',
  '.next/',
  '.cache/',
  '.venv/',
  '__pycache__/',
  '*.log',
  '.DS_Store',
];

const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;

class SideGitSnapshotStore {
  constructor({
    snapshotsDir = defaultSnapshotsDir(),
    now = () => new Date().toISOString(),
  } = {}) {
    this.snapshotsDir = snapshotsDir;
    this.now = now;
  }

  capture({ cwd, files = [], sessionId = '', boundaryId = '', toolName = '' } = {}) {
    const root = path.resolve(cwd || process.cwd());
    const rels = relativePaths(root, files);
    if (rels.length === 0) return null;
    const repo = this._repo(root);
    this._ensureRepo(repo);
    this._git(repo, ['add', '-A', '-f', '--', ...rels]);
    this._git(repo, [
      'commit',
      '--allow-empty',
      '-m',
      `Memda snapshot ${sessionId || 'session'} ${boundaryId || ''} ${toolName || ''}`.trim(),
    ]);
    const commit = this._git(repo, ['rev-parse', 'HEAD']).trim();
    return {
      kind: 'side_git',
      repoDir: repo.repoDir,
      gitDir: repo.gitDir,
      cwd: root,
      commit,
      files: rels.map((rel) => path.join(root, rel)),
      timestamp: this.now(),
    };
  }

  /** Snapshot the worktree at a step boundary, excluding oversized files. */
  captureWorktree({ cwd, sessionId = '', boundaryId = '', label = '' } = {}) {
    const root = path.resolve(cwd || process.cwd());
    const repo = this._repo(root);
    this._ensureRepo(repo);

    const staged = this._stageCurrentWorktree(repo);

    const head = this._headCommit(repo);
    if (head && !this._hasStagedChanges(repo, head)) {
      return {
        kind: 'side_git_worktree',
        repoDir: repo.repoDir,
        gitDir: repo.gitDir,
        cwd: root,
        commit: head,
        reused: true,
        excludedPaths: staged.excludedPaths,
        timestamp: this.now(),
      };
    }

    this._git(repo, [
      'commit',
      '--allow-empty',
      '-m',
      `Memda worktree ${sessionId || 'session'} ${boundaryId || ''} ${label || ''}`.trim(),
    ]);
    return {
      kind: 'side_git_worktree',
      repoDir: repo.repoDir,
      gitDir: repo.gitDir,
      cwd: root,
      commit: this._git(repo, ['rev-parse', 'HEAD']).trim(),
      reused: false,
      excludedPaths: staged.excludedPaths,
      timestamp: this.now(),
    };
  }

  /** Restore tracked files and captured additions to a snapshot commit. */
  restoreWorktree({ cwd, commit, files = [], excludedPaths = [], requireCapturedChanges = false } = {}) {
    if (!commit) throw new Error('commit is required');
    const root = path.resolve(cwd || process.cwd());
    const repo = this._repo(root);
    if (!fs.existsSync(repo.gitDir)) throw new Error(`No side-git repo for ${root}`);
    const excluded = new Set(relativePaths(root,
      (excludedPaths || []).map((file) => path.resolve(root, file))));
    let restoredFiles = [];
    try {
      restoredFiles = this.listChangedPaths({ cwd: root, fromCommit: commit, timeoutMs: 500 });
    } catch (error) {
      if (requireCapturedChanges) throw error;
    }
    restoredFiles = restoredFiles.filter((file) => !excluded.has(file));
    const capturedPaths = relativePaths(root, (files || []).map((file) => path.resolve(root, file)))
      .filter((file) => !excluded.has(file));
    if (requireCapturedChanges) {
      const unknownAdditions = restoredFiles.filter((file) => !capturedPaths.includes(file)
        && !excluded.has(file) && !this._existsInCommit(repo, commit, file));
      if (unknownAdditions.length > 0) {
        throw new Error(`Cannot safely rewind uncaptured worktree additions: ${unknownAdditions.join(', ')}`);
      }
    }
    const removeAfterReset = capturedPaths.filter((file) => !this._existsInCommit(repo, commit, file));
    this._git(repo, ['reset', '--hard', commit]);
    for (const relPath of removeAfterReset) {
      const target = path.resolve(root, relPath);
      if (target !== root && target.startsWith(root + path.sep)) fs.rmSync(target, { recursive: true, force: true });
    }
    return {
      kind: 'side_git_worktree',
      commit,
      cwd: root,
      restoredFiles,
      timestamp: this.now(),
    };
  }

  /** Diff between two worktree snapshots (or a snapshot and HEAD). */
  diffWorktree({ cwd, fromCommit, toCommit = 'HEAD' } = {}) {
    if (!fromCommit) throw new Error('fromCommit is required');
    const root = path.resolve(cwd || process.cwd());
    const repo = this._repo(root);
    if (!fs.existsSync(repo.gitDir)) throw new Error(`No side-git repo for ${root}`);
    return this._git(repo, ['diff', '--stat', fromCommit, toCommit]);
  }

  captureTurnDiff({ cwd, fromCommit, timeoutMs = 100, maxBuffer = 768 * 1024 } = {}) {
    if (!fromCommit) throw new Error('fromCommit is required');
    const repo = this._repo(path.resolve(cwd || process.cwd()));
    if (!fs.existsSync(repo.gitDir)) throw new Error(`No side-git repo for ${repo.cwd}`);
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(1, Number(timeoutMs) || 100);
    const remaining = () => {
      const value = deadline - Date.now();
      if (value <= 0) {
        const error = new Error('turn diff timed out');
        error.code = 'TURN_DIFF_TIMEOUT';
        throw error;
      }
      return value;
    };
    const staged = this._stageCurrentWorktree(repo, { deadline, maxBuffer });
    const patch = this._git(repo, ['diff', '--cached', '--no-ext-diff', '--no-color', fromCommit], {
      timeout: remaining(),
      maxBuffer,
    });
    return { patch, elapsedMs: Date.now() - startedAt, excludedPaths: staged.excludedPaths };
  }

  listChangedPaths({ cwd, fromCommit, timeoutMs = 250 } = {}) {
    if (!fromCommit) throw new Error('fromCommit is required');
    const repo = this._repo(path.resolve(cwd || process.cwd()));
    // One deadline across both git processes, not a per-process timeout.
    const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 250);
    const options = () => ({ timeout: Math.max(1, deadline - Date.now()), maxBuffer: 256 * 1024 });
    const tracked = this._git(repo, ['diff', '--name-only', '--no-ext-diff', fromCommit, '--'], options());
    const untracked = this._git(repo, ['ls-files', '--others', '--exclude-standard'], options());
    return [...new Set(`${tracked}\n${untracked}`.split('\n').map((entry) => entry.trim()).filter(Boolean))].sort();
  }

  /** Housekeeping: drop unreferenced snapshot objects older than `days`. */
  prune({ cwd, days = 7 } = {}) {
    const root = path.resolve(cwd || process.cwd());
    const repo = this._repo(root);
    if (!fs.existsSync(repo.gitDir)) return null;
    this._git(repo, ['gc', `--prune=${days}.days`, '--quiet']);
    return { pruned: true, repoDir: repo.repoDir };
  }

  _headCommit(repo) {
    try {
      return this._git(repo, ['rev-parse', 'HEAD']).trim();
    } catch {
      return null;
    }
  }

  _hasStagedChanges(repo, headCommit) {
    try {
      this._git(repo, ['diff', '--cached', '--quiet', headCommit]);
      return false;
    } catch {
      return true;
    }
  }

  _unstageLargeFiles(repo, { deadline = Infinity, maxBuffer } = {}) {
    const excludedPaths = [];
    let staged;
    try {
      staged = this._git(repo, ['diff', '--cached', '--name-only', '-z'], {
        timeout: Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) : undefined,
        maxBuffer,
      });
    } catch {
      return excludedPaths;
    }
    for (const rel of staged.split('\0')) {
      if (!rel) continue;
      if (Date.now() >= deadline) {
        const error = new Error('turn diff timed out');
        error.code = 'TURN_DIFF_TIMEOUT';
        throw error;
      }
      try {
        const abs = path.join(repo.cwd, rel);
        if (fs.statSync(abs).size > MAX_SNAPSHOT_FILE_BYTES) {
          this._git(repo, ['reset', '-q', '--', rel], {
            timeout: Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) : undefined,
            maxBuffer,
          });
          excludedPaths.push(toGitPath(rel));
        }
      } catch {
        // deleted/unreadable — leave staged (deletions must be recorded)
      }
    }
    return [...new Set(excludedPaths)].sort();
  }

  _stageCurrentWorktree(repo, { deadline = Infinity, maxBuffer = 4 * 1024 * 1024 } = {}) {
    const candidates = this._gitWorktreeCandidates(repo, { deadline, maxBuffer });
    if (candidates === null) {
      this._git(repo, ['add', '-A', '.'], {
        timeout: timeoutRemaining(deadline),
        maxBuffer,
      });
    } else if (candidates.length > 0) {
      this._git(repo, ['add', '-A', '--', ...candidates], {
        timeout: timeoutRemaining(deadline),
        maxBuffer,
      });
    }
    return { excludedPaths: this._unstageLargeFiles(repo, { deadline, maxBuffer }) };
  }

  _gitWorktreeCandidates(repo, { deadline = Infinity, maxBuffer = 4 * 1024 * 1024 } = {}) {
    try {
      execFileSync('git', ['-C', repo.cwd, 'rev-parse', '--is-inside-work-tree'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        timeout: timeoutRemaining(deadline), maxBuffer,
      });
    } catch (error) {
      if (deadlineExceeded(deadline, error)) throw turnDiffTimeout(error);
      return null;
    }

    const paths = new Set();
    const collect = (value) => {
      for (const entry of String(value || '').split('\0')) {
        const normalized = toGitPath(entry.trim());
        if (normalized && normalized !== '.' && !normalized.startsWith('../') && !path.isAbsolute(normalized)) {
          paths.add(normalized);
        }
      }
    };
    try {
      collect(execFileSync('git', ['-C', repo.cwd, 'diff', '--relative', '--name-only', '-z', 'HEAD', '--', '.'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutRemaining(deadline), maxBuffer,
      }));
    } catch (error) {
      if (deadlineExceeded(deadline, error)) throw turnDiffTimeout(error);
      // Unborn repositories have no HEAD; staged and unstaged tracked paths
      // still form a complete candidate set alongside untracked files below.
      for (const args of [
        ['-C', repo.cwd, 'diff', '--relative', '--cached', '--name-only', '-z', '--', '.'],
        ['-C', repo.cwd, 'diff', '--relative', '--name-only', '-z', '--', '.'],
      ]) {
        try {
          collect(execFileSync('git', args, {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
            timeout: timeoutRemaining(deadline), maxBuffer,
          }));
        } catch (nestedError) {
          if (deadlineExceeded(deadline, nestedError)) throw turnDiffTimeout(nestedError);
        }
      }
    }
    try {
      collect(execFileSync('git', ['-C', repo.cwd, 'ls-files', '--others', '--exclude-standard', '-z', '--', '.'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutRemaining(deadline), maxBuffer,
      }));
      // Paths changed back toward the source HEAD disappear from the source
      // diff but remain different from the previous side-snapshot commit.
      collect(this._git(repo, ['diff', '--name-only', '-z', 'HEAD', '--'], {
        timeout: timeoutRemaining(deadline), maxBuffer,
      }));
    } catch (error) {
      if (deadlineExceeded(deadline, error)) throw turnDiffTimeout(error);
      return null;
    }
    return [...paths].sort();
  }

  restore({ cwd, commit, files = [] } = {}) {
    if (!commit) throw new Error('commit is required');
    const root = path.resolve(cwd || process.cwd());
    const rels = relativePaths(root, files);
    const repo = this._repo(root);
    if (!fs.existsSync(repo.gitDir)) throw new Error(`No side-git repo for ${root}`);
    const restoredFiles = [];
    for (const rel of rels) {
      const abs = path.join(root, rel);
      if (this._existsInCommit(repo, commit, rel)) {
        this._git(repo, ['checkout', commit, '--', rel]);
      } else {
        fs.rmSync(abs, { recursive: true, force: true });
      }
      restoredFiles.push(abs);
    }
    return {
      kind: 'side_git',
      commit,
      cwd: root,
      restoredFiles,
      timestamp: this.now(),
    };
  }

  _repo(cwd) {
    const hash = crypto.createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 16);
    const repoDir = path.join(this.snapshotsDir, hash);
    return {
      repoDir,
      gitDir: path.join(repoDir, '.git'),
      cwd: path.resolve(cwd),
    };
  }

  _ensureRepo(repo) {
    if (!fs.existsSync(repo.gitDir)) {
      fs.mkdirSync(repo.repoDir, { recursive: true });
      execFileSync('git', ['init', repo.repoDir], { stdio: 'ignore' });
      this._seedFromWorktreeHead(repo);
    }
    const excludeFile = path.join(repo.gitDir, 'info', 'exclude');
    try {
      const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
      if (!current.includes('node_modules/')) {
        fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
        fs.writeFileSync(excludeFile, `${current.trimEnd()}\n${DEFAULT_EXCLUDES.join('\n')}\n`);
      }
    } catch {
      // exclude file is an optimization, not a requirement
    }
  }

  _seedFromWorktreeHead(repo) {
    try {
      const sourceInfo = execFileSync('git', [
        '-C', repo.cwd, 'rev-parse', '--show-toplevel', '--git-common-dir', 'HEAD',
      ], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim().split('\n');
      const [sourceRoot, commonRaw, sourceHead] = sourceInfo;
      const canonicalSourceRoot = fs.realpathSync(sourceRoot);
      const canonicalCwd = fs.realpathSync(repo.cwd);
      const sourceRelative = path.relative(canonicalSourceRoot, canonicalCwd);
      if (sourceRelative.startsWith('..') || path.isAbsolute(sourceRelative)) return false;
      const commonDir = path.resolve(repo.cwd, commonRaw);
      const objectDir = path.join(commonDir, 'objects');
      if (!sourceHead || !fs.existsSync(objectDir)) return false;

      const alternatesFile = path.join(repo.gitDir, 'objects', 'info', 'alternates');
      fs.mkdirSync(path.dirname(alternatesFile), { recursive: true });
      fs.writeFileSync(alternatesFile, `${objectDir}\n`);
      let seedCommit = sourceHead;
      if (sourceRelative) {
        // Re-root the committed subtree so snapshot paths stay relative to cwd.
        const subtree = execFileSync('git', [
          '-C', canonicalSourceRoot, 'rev-parse', `${sourceHead}:${toGitPath(sourceRelative)}`,
        ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        seedCommit = this._git(repo, ['commit-tree', subtree, '-m', 'Memda subtree snapshot seed']).trim();
      }
      const headTarget = fs.readFileSync(path.join(repo.gitDir, 'HEAD'), 'utf8').trim().match(/^ref:\s+(.+)$/)?.[1];
      if (!headTarget || headTarget.includes('..')) return false;
      const refPath = path.join(repo.gitDir, ...headTarget.split('/'));
      fs.mkdirSync(path.dirname(refPath), { recursive: true });
      fs.writeFileSync(refPath, `${seedCommit}\n`);
      // Hydrate the index so first capture hashes only changed paths.
      this._git(repo, ['reset', '--mixed', seedCommit]);
      return true;
    } catch {
      // Non-Git workspaces and unborn repositories retain the standalone
      // capture path. Snapshot availability must never depend on Git seeding.
      return false;
    }
  }

  _existsInCommit(repo, commit, relPath) {
    try {
      this._git(repo, ['cat-file', '-e', `${commit}:${toGitPath(relPath)}`]);
      return true;
    } catch {
      return false;
    }
  }

  _git(repo, args, options = {}) {
    return execFileSync('git', [
      '--git-dir', repo.gitDir,
      '--work-tree', repo.cwd,
      // This is an internal object store, not a user commit. Inheriting
      // global hooks can run arbitrary repo tooling and added 10+ seconds
      // per snapshot on managed developer machines.
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'maintenance.auto=false',
      '-c', 'user.name=Memda',
      '-c', 'user.email=memda@example.invalid',
      ...args,
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // Relative pathspecs ('.', 'src/a.js') resolve against the git
      // process cwd, not --work-tree — run from the worktree root.
      cwd: fs.existsSync(repo.cwd) ? repo.cwd : undefined,
      ...(options.timeout ? { timeout: Math.max(1, Number(options.timeout)) } : {}),
      ...(options.maxBuffer ? { maxBuffer: Number(options.maxBuffer) } : {}),
    });
  }
}

function defaultSnapshotsDir(env = process.env) {
  const dataDir = env.MEMDA_DATA_DIR || path.join(os.homedir(), '.memda', 'data');
  return path.join(dataDir, 'snapshots');
}

function relativePaths(root, files) {
  const out = [];
  for (const file of files || []) {
    if (!file) continue;
    const abs = path.resolve(file);
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    out.push(toGitPath(rel));
  }
  return [...new Set(out)];
}

function toGitPath(filePath) {
  return String(filePath || '').split(path.sep).join('/');
}

function timeoutRemaining(deadline) {
  if (!Number.isFinite(deadline)) return undefined;
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw turnDiffTimeout();
  return Math.max(1, remaining);
}

function deadlineExceeded(deadline, error) {
  return Number.isFinite(deadline)
    && (Date.now() >= deadline || error?.code === 'ETIMEDOUT' || error?.signal === 'SIGTERM');
}

function turnDiffTimeout(error) {
  const wrapped = new Error('turn diff timed out');
  wrapped.code = 'TURN_DIFF_TIMEOUT';
  if (error) wrapped.cause = error;
  return wrapped;
}

module.exports = {
  SideGitSnapshotStore,
  defaultSnapshotsDir,
  relativePaths,
  DEFAULT_EXCLUDES,
  MAX_SNAPSHOT_FILE_BYTES,
};
