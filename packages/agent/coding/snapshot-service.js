'use strict';

const path = require('node:path');
const { SnapshotManager } = require('../tools/snapshot');
const { newId } = require('./model-message');
const { IsolatedSideGitSnapshotStore } = require('../lib/isolated-side-git-snapshot');
const { readBrain, writeBrain } = require('../lib/brain-service');
const { summarizeUnifiedDiff } = require('./turn-diff');
const { inferPatchPaths, resolveToolPath } = require('./patch-paths');

const MUTATING_TOOLS = new Set(['write_file', 'edit_file', 'multi_edit', 'apply_patch']);
const MAX_PERSISTED_BOUNDARIES = 50;
const BOUNDARY_KV_PREFIX = 'coding:boundaries:';
const { turnDiffBudgetMs, coarseTurnDiff } = require('./turn-diff-budget');
/**
 * Persists snapshot boundary records to the brain KV store so rewind
 * survives process restarts. Falls back to module memory when the brain
 * is unavailable (tests, embedded contexts).
 */
const _memoryBoundaries = new Map();

class BoundaryStore {
  constructor({ brain = null } = {}) {
    this.brain = brain;
  }

  async save(record) {
    if (!record?.sessionId || !record?.boundaryId) return;
    const key = BOUNDARY_KV_PREFIX + record.sessionId;
    const list = (await this.list(record.sessionId)).filter((entry) => entry.boundaryId !== record.boundaryId);
    list.push(record);
    while (list.length > MAX_PERSISTED_BOUNDARIES) list.shift();
    await this._setKv(key, JSON.stringify(list));
  }

  async list(sessionId) {
    if (!sessionId) return [];
    const raw = await this._getKv(BOUNDARY_KV_PREFIX + sessionId);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async get(sessionId, boundaryId) {
    return (await this.list(sessionId)).find((entry) => entry.boundaryId === boundaryId) || null;
  }

  async _getKv(key) {
    if (this.brain?.getKv && process.env.MEMDA_PROCESS_ROLE !== 'memda-daemon') return this.brain.getKv(key);
    if (process.env.MEMDA_PROCESS_ROLE !== 'memda-daemon') return _memoryBoundaries.get(key) || '';
    return await readBrain('getKv', [key]);
  }

  async _setKv(key, value) {
    if (this.brain?.setKv && process.env.MEMDA_PROCESS_ROLE !== 'memda-daemon') return this.brain.setKv(key, value);
    if (process.env.MEMDA_PROCESS_ROLE !== 'memda-daemon') {
      _memoryBoundaries.set(key, value);
      return null;
    }
    return writeBrain('setKv', [key, value]);
  }
}

class SnapshotService {
  // Whole-worktree snapshots and persisted boundaries are opt-in for the agent loop.
  constructor({ cwd = process.cwd(), snapshot = null, sideGitSnapshot = null, boundaryStore = null, worktreeSnapshots = false, now, clock } = {}) {
    this.cwd = path.resolve(cwd);
    this.snapshot = snapshot || new SnapshotManager(this.cwd);
    this.now = now || (() => new Date().toISOString());
    this.clock = clock || Date.now; // numeric ms, for measuring durations
    this.sideGitSnapshot = sideGitSnapshot === false ? null : (sideGitSnapshot || new IsolatedSideGitSnapshotStore());
    this.boundaryStore = boundaryStore || null;
    this.worktreeSnapshots = Boolean(worktreeSnapshots);
    this.boundaries = new Map();
    this.activeBoundaryId = null;
  }

  async captureStepStart({ sessionId = '', cwd = this.cwd, messageId = '' } = {}) {
    this.cwd = path.resolve(cwd || this.cwd);
    const boundaryId = newId('boundary');
    const record = {
      snapshotId: newId('snapshot'),
      boundaryId,
      kind: 'step_start',
      sessionId,
      cwd: this.cwd,
      messageId,
      timestamp: this.now(),
      stackDepths: this.snapshot.getStackDepths ? this.snapshot.getStackDepths() : {},
      capturedFiles: [],
    };
    // Whole-worktree snapshot per step: catches mutations the per-file path
    // can't see (run_shell sed/codegen/formatters). Reuses the previous
    // commit when nothing changed, so quiet turns cost one `git status`.
    if (this.worktreeSnapshots && this.sideGitSnapshot?.captureWorktree) {
      const captureStartedAt = this.clock();
      try {
        const worktree = await this.sideGitSnapshot.captureWorktree({
          cwd: this.cwd,
          sessionId,
          boundaryId,
          label: 'step_start',
        });
        if (worktree?.commit) {
          record.worktree = {
            commit: worktree.commit,
            repoDir: worktree.repoDir,
            reused: Boolean(worktree.reused),
            excludedPaths: [...(worktree.excludedPaths || [])],
            captureMs: this.clock() - captureStartedAt,
          };
          console.info(`[snapshot] boundary=${boundaryId} capture_ms=${record.worktree.captureMs} reused=${record.worktree.reused}`);
        }
      } catch (err) {
        record.worktree = { error: err.message };
      }
    }
    this.boundaries.set(boundaryId, record);
    this.activeBoundaryId = boundaryId;
    await this._persistBoundary(record);
    return publicBoundary(record);
  }

  async captureToolInput({ toolName, input = {}, sessionId = '', cwd = this.cwd, messageId = '' } = {}) {
    if (!MUTATING_TOOLS.has(toolName)) return null;
    this.cwd = path.resolve(cwd || this.cwd);
    const files = inferMutatingPaths(toolName, input, this.cwd);
    if (files.length === 0) return null;

    const captured = [];
    const capturedPaths = [];
    for (const filePath of files) {
      try {
        if (await this.snapshot.capture(filePath)) {
          captured.push(filePath);
          capturedPaths.push(filePath);
        }
      } catch (err) {
        captured.push({ filePath, error: err.message });
      }
    }
    const sideGit = await this._captureSideGit({
      sessionId,
      cwd: this.cwd,
      messageId,
      toolName,
      files: capturedPaths,
    });
    const boundary = this.boundaries.get(this.activeBoundaryId);
    if (boundary) {
      for (const file of captured) {
        const filePath = typeof file === 'string' ? file : file.filePath;
        if (filePath && !boundary.capturedFiles.includes(filePath)) boundary.capturedFiles.push(filePath);
      }
      if (sideGit) boundary.sideGit = sideGit;
      await this._persistBoundary(boundary);
    }

    return {
      snapshotId: newId('snapshot'),
      boundaryId: this.activeBoundaryId,
      kind: 'tool_pre_mutation',
      sessionId,
      cwd: this.cwd,
      messageId,
      toolName,
      files: captured,
      sideGit,
      timestamp: this.now(),
    };
  }

  async captureStepFinish({ sessionId = '', cwd = this.cwd, messageId = '' } = {}) {
    this.cwd = path.resolve(cwd || this.cwd);
    const summary = await this.snapshot.summary();
    const boundary = this.boundaries.get(this.activeBoundaryId);
    let turnDiff = null;
    if (boundary?.worktree?.commit && this.sideGitSnapshot?.captureTurnDiff) {
      // One budget per attempt, shared by the exact diff and the coarse fallback.
      const budgetMs = turnDiffBudgetMs(boundary.worktree.captureMs);
      const startedAt = this.clock();
      try {
        const captured = await this.sideGitSnapshot.captureTurnDiff({
          cwd: this.cwd,
          fromCommit: boundary.worktree.commit,
          timeoutMs: budgetMs,
        });
        const parsed = summarizeUnifiedDiff(captured.patch);
        const baselineExcluded = new Set(boundary.worktree.excludedPaths || []);
        const files = parsed.files.filter((file) => !baselineExcluded.has(file.path));
        const newlyExcluded = (captured.excludedPaths || []).filter((file) => !baselineExcluded.has(file));
        const filePaths = [...new Set([
          ...files.map((file) => file.path),
          ...newlyExcluded,
        ])].sort();
        turnDiff = {
          files,
          filePaths,
          totalAdditions: files.reduce((total, file) => total + file.hunks.reduce((sum, hunk) =>
            sum + hunk.lines.filter((line) => line.type === 'add').length, 0), 0),
          totalDeletions: files.reduce((total, file) => total + file.hunks.reduce((sum, hunk) =>
            sum + hunk.lines.filter((line) => line.type === 'del').length, 0), 0),
          patch: captured.patch,
          elapsedMs: captured.elapsedMs,
          coarse: newlyExcluded.length > 0,
          ...(newlyExcluded.length ? { reason: 'large_files_excluded_from_patch' } : {}),
        };
      } catch (error) {
        turnDiff = await coarseTurnDiff({
          sideGitSnapshot: this.sideGitSnapshot, cwd: this.cwd, boundary, error, budgetMs,
          elapsedMs: () => this.clock() - startedAt,
        });
      }
      for (const filePath of turnDiff.filePaths) {
        if (!boundary.capturedFiles.includes(filePath)) boundary.capturedFiles.push(filePath);
      }
      boundary.turnDiff = {
        filePaths: turnDiff.filePaths,
        totalAdditions: turnDiff.totalAdditions,
        totalDeletions: turnDiff.totalDeletions,
        coarse: turnDiff.coarse,
      };
      await this._persistBoundary(boundary);
    }
    return {
      snapshotId: newId('snapshot'),
      boundaryId: this.activeBoundaryId,
      kind: 'step_finish',
      sessionId,
      cwd: this.cwd,
      messageId,
      timestamp: this.now(),
      files: summary.files,
      totalAdditions: summary.totalAdditions,
      totalDeletions: summary.totalDeletions,
      diffs: summary.diffs,
      turnDiff,
    };
  }

  async revertToBoundary(boundaryId = this.activeBoundaryId) {
    const boundary = this.boundaries.get(boundaryId);
    if (!boundary) throw new Error(`No snapshot boundary: ${boundaryId}`);
    // Worktree snapshots restore everything (including shell mutations);
    // the per-file stack only knows files Memda's own edit tools touched.
    if (boundary.worktree?.commit && this.sideGitSnapshot?.restoreWorktree) {
      const worktree = await this.sideGitSnapshot.restoreWorktree({
        cwd: boundary.cwd,
        commit: boundary.worktree.commit,
        files: boundary.capturedFiles || [],
        excludedPaths: boundary.worktree.excludedPaths || [],
        requireCapturedChanges: true,
      });
      return {
        boundaryId,
        restoredFiles: [],
        worktree,
        sideGit: null,
        timestamp: this.now(),
      };
    }
    const restoredFiles = this.snapshot.restoreToStackDepths
      ? await this.snapshot.restoreToStackDepths(boundary.stackDepths)
      : await fallbackRestoreAll(this.snapshot);
    const sideGit = await this._restoreSideGit(boundary);
    return {
      boundaryId,
      restoredFiles,
      sideGit,
      timestamp: this.now(),
    };
  }

  getBoundary(boundaryId = this.activeBoundaryId) {
    const boundary = this.boundaries.get(boundaryId);
    return boundary ? publicBoundary(boundary) : null;
  }

  async _persistBoundary(record) {
    if (!this.boundaryStore?.save || !record.sessionId) return;
    try {
      await this.boundaryStore.save({
        boundaryId: record.boundaryId,
        snapshotId: record.snapshotId,
        kind: record.kind,
        sessionId: record.sessionId,
        cwd: record.cwd,
        messageId: record.messageId,
        timestamp: record.timestamp,
        worktree: record.worktree || null,
        capturedFiles: [...(record.capturedFiles || [])],
        turnDiff: record.turnDiff || null,
      });
    } catch (err) {
      console.warn(`[snapshot] Failed to persist boundary ${record.boundaryId}: ${err.message}`);
    }
  }

  async _captureSideGit({ sessionId, cwd, messageId, toolName, files }) {
    if (!this.sideGitSnapshot?.capture || !files.length) return null;
    try {
      return await this.sideGitSnapshot.capture({
        sessionId,
        cwd,
        boundaryId: this.activeBoundaryId || messageId,
        toolName,
        files,
      });
    } catch (err) {
      return { kind: 'side_git', error: err.message };
    }
  }

  async _restoreSideGit(boundary) {
    if (!this.sideGitSnapshot?.restore || !boundary?.sideGit?.commit) return null;
    try {
      return await this.sideGitSnapshot.restore({
        cwd: boundary.cwd,
        commit: boundary.sideGit.commit,
        files: boundary.sideGit.files || boundary.capturedFiles || [],
      });
    } catch (err) {
      return { kind: 'side_git', error: err.message };
    }
  }
}

function inferMutatingPaths(toolName, input = {}, cwd = process.cwd()) {
  if (!MUTATING_TOOLS.has(toolName)) return [];
  if (toolName === 'apply_patch') return inferPatchPaths(input.patch_text || input.patch || '', cwd);
  const raw = input.file_path || input.path;
  if (!raw) return [];
  return [resolveToolPath(raw, input.projectRoot || cwd)];
}

function publicBoundary(record) {
  return {
    snapshotId: record.snapshotId,
    boundaryId: record.boundaryId,
    kind: record.kind,
    sessionId: record.sessionId,
    cwd: record.cwd,
    messageId: record.messageId,
    timestamp: record.timestamp,
    capturedFiles: [...record.capturedFiles],
    sideGit: record.sideGit || null,
    worktree: record.worktree || null,
  };
}

async function fallbackRestoreAll(snapshot) {
  await snapshot.revertAll();
  return snapshot.files ? snapshot.files() : [];
}

/**
 * Standalone rewind surface for API/UI callers (works after process
 * restarts — boundaries come from the persisted store, restores go through
 * the side-git repo keyed by cwd).
 */
async function listSessionBoundaries(sessionId, { brain = null } = {}) {
  return (await new BoundaryStore({ brain }).list(sessionId))
    .map((record) => ({ ...record }))
    .reverse(); // newest first
}

async function revertSessionBoundary({ sessionId, boundaryId, brain = null, sideGitSnapshot = null } = {}) {
  if (!sessionId || !boundaryId) throw new Error('sessionId and boundaryId are required');
  const record = await new BoundaryStore({ brain }).get(sessionId, boundaryId);
  if (!record) throw new Error(`No persisted boundary ${boundaryId} for session ${sessionId}`);
  if (!record.worktree?.commit) throw new Error(`Boundary ${boundaryId} has no worktree snapshot to restore`);
  const store = sideGitSnapshot || new IsolatedSideGitSnapshotStore();
  const worktree = await store.restoreWorktree({
    cwd: record.cwd,
    commit: record.worktree.commit,
    files: record.capturedFiles || [],
    excludedPaths: record.worktree.excludedPaths || [],
  });
  return {
    boundaryId,
    sessionId,
    cwd: record.cwd,
    restoredFiles: worktree.restoredFiles || record.capturedFiles || [],
    worktree,
  };
}

module.exports = {
  SnapshotService,
  BoundaryStore,
  listSessionBoundaries,
  revertSessionBoundary,
  inferMutatingPaths,
  inferPatchPaths,
  MUTATING_TOOLS,
  MAX_PERSISTED_BOUNDARIES,
};
