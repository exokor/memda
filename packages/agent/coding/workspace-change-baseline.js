'use strict';

// Run change detection: the baseline captured BEFORE the agent runs, and the delta afterwards.
//
// Extracted from coding-orchestrator.js (frozen line cap) as a pure, dependency-injected factory so its
// failure semantics can be exercised without a real git, a real working tree, or a real clock.
//
// Why the `unavailable` marker exists: inside a bwrap sandbox
// bwrap creates EMPTY `.git/commondir`, `.git/gitdir` and `config.worktree` mountpoints, and `git status --porcelain`
// then exits 128. `getGitChangedFiles()` used to swallow that into an EMPTY Set, which read as "the agent
// changed nothing" — a false clean that hid the run's own writes, so the finalization scan reported
// `changedFiles: []` while the tool log showed the writes. A status read that FAILED is a different
// observation from "the tree is clean", and this module refuses to conflate them:
//
//   * the reader tags a failed status Set with a NON-ENUMERABLE `unavailable: true` — `[...set]`, `size`,
//     `for…of`, JSON and every existing Set caller are untouched, so only code that asks sees it;
//   * a baseline captured while the status read failed is the MTIME baseline (never a git baseline whose
//     delta can only ever be empty), anchored at the instant the baseline was requested;
//   * a status read that fails AFTER a good baseline falls back to the same bounded mtime scan, from that
//     same instant, minus the paths already known to be dirty.
//
// This module owns observation honesty only. It makes no claim about sandbox, mount or security policy,
// and it deliberately does not try to repair the empty git metadata the sandbox leaves behind.

const STATUS_UNAVAILABLE = 'unavailable';

/** True when a getGitChangedFiles() result says the status read FAILED (the marker, never its contents). */
function isChangedFilesUnavailable(status) {
  return !!status && status[STATUS_UNAVAILABLE] === true;
}

/**
 * The Set a FAILED status read returns: empty, but tagged as an unavailable observation. The marker is
 * non-enumerable, so existing Set callers (spread, size, iteration, deepEqual on contents) cannot
 * accidentally start seeing a new property.
 */
function unavailableChangedFiles(files = []) {
  const status = new Set(files);
  Object.defineProperty(status, STATUS_UNAVAILABLE, {
    value: true, enumerable: false, writable: false, configurable: false,
  });
  return status;
}

function asSet(value) {
  if (value instanceof Set) return value;
  return new Set(value || []);
}

function isStructuredBaseline(baseline) {
  return !!baseline && typeof baseline === 'object' && !(baseline instanceof Set)
    && !Array.isArray(baseline) && typeof baseline.isGit === 'boolean';
}

/**
 * Pure factory: every effect (git detection, status read, mtime walk, clock) is injected, so a caller can
 * exercise failed-observation handling deterministically and this module owns no I/O of its own.
 */
function createWorkspaceChangeBaseline({ isGitRepository, getGitChangedFiles, collectFilesModifiedSince, now } = {}) {
  if (typeof isGitRepository !== 'function' || typeof getGitChangedFiles !== 'function'
      || typeof collectFilesModifiedSince !== 'function') {
    throw new TypeError('createWorkspaceChangeBaseline requires isGitRepository, getGitChangedFiles and collectFilesModifiedSince');
  }
  const clock = typeof now === 'function' ? now : () => Date.now();

  // The mtime delta, minus whatever was already dirty when the baseline was taken: the same "new since the
  // baseline" reading the git path gives, so a pre-existing uncommitted edit is never attributed to the run.
  async function _mtimeDelta(cwd, startedAtMs, before) {
    const modified = await collectFilesModifiedSince(cwd, startedAtMs || 0);
    return modified.filter((rel) => !before.has(rel));
  }

  /**
   * Captures a baseline for changedFilesSince() that works in BOTH git and non-git cwds.
   * Git: the set of already-dirty paths, so the agent's own edits can be isolated from pre-existing
   * uncommitted changes. Non-git, or a git repo whose status read FAILED: a wall-clock marker captured
   * before the agent runs, so files it creates/modifies can be detected by mtime afterwards.
   */
  async function captureChangedFilesBaseline(cwd) {
    // Taken BEFORE the first await on purpose: the mtime window must start when the baseline was
    // requested, not when a slow (or failing) git answered — otherwise writes made while git was
    // thinking would silently fall outside the window.
    const startedAtMs = clock();
    if (await isGitRepository(cwd)) {
      const dirty = await getGitChangedFiles(cwd);
      if (isChangedFilesUnavailable(dirty)) {
        // The cwd IS a git repo, but its status could not be read. Keeping `isGit: true` here would make
        // the delta structurally empty (a false clean), so the baseline becomes the mtime kind instead,
        // carrying whatever dirty paths were known.
        return { isGit: false, gitStatusUnavailable: true, startedAtMs, dirty: asSet(dirty) };
      }
      return { isGit: true, startedAtMs, dirty };
    }
    return { isGit: false, startedAtMs, dirty: new Set() };
  }

  /** Files created/modified since the baseline, never a failed observation reported as an empty clean. */
  async function changedFilesSince(cwd, baseline = new Set()) {
    // Legacy: a bare Set/array of pre-existing dirty git paths. Its behaviour is unchanged.
    if (!isStructuredBaseline(baseline)) {
      const legacyBefore = asSet(baseline);
      return [...await getGitChangedFiles(cwd)].filter((rel) => !legacyBefore.has(rel));
    }
    const before = asSet(baseline.dirty);
    // Non-git cwd (and the failed-status git baseline, which chose this shape): mtime only.
    if (!baseline.isGit) return _mtimeDelta(cwd, baseline.startedAtMs, before);
    const status = await getGitChangedFiles(cwd);
    if (isChangedFilesUnavailable(status)) {
      // The baseline came from a good read but THIS one failed: the bounded mtime scan from the same
      // instant is the honest answer, and it still excludes the known pre-existing dirty paths.
      return _mtimeDelta(cwd, baseline.startedAtMs, before);
    }
    return [...status].filter((rel) => !before.has(rel));
  }

  return { captureChangedFilesBaseline, changedFilesSince };
}

module.exports = {
  STATUS_UNAVAILABLE,
  createWorkspaceChangeBaseline,
  unavailableChangedFiles,
  isChangedFilesUnavailable,
};
