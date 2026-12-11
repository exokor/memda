'use strict';

// The ONE module that deletes anything. Every removal -- worktree,
// round dir, scratch dir -- first passes assertRemovable, which realpaths the target,
// requires it inside the allowed root for its kind, and refuses every DENIED_ROOTS
// prefix. A test greps the other tools/disk-reaper/ sources and fails if a removal call
// appears anywhere but here.
//
// The only git writes are `git worktree remove` (never with a force flag) and `git
// worktree prune`. Nothing here deletes a branch or tag, and nothing touches the
// network.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DENIED_ROOTS, worktreeNamespaceRoots } = require('./constants');
const { realpathOrNull } = require('./util');

/** Thrown by assertRemovable when a path may not be removed. */
class ReaperRefusal extends Error {
  constructor(message, { kind, target, reason }) {
    super(message);
    this.name = 'ReaperRefusal';
    this.kind = kind;
    this.target = target;
    this.reason = reason;
  }
}

/**
 * Is `real` inside a permanent denied root for `home`? A `*`-suffixed pattern is
 * a prefix glob; a bare name covers itself and everything below it. Returned value is
 * the pattern that matched, or null.
 *
 * `real` is already resolved, so `home` must be too: when `$HOME` is itself a symlink
 * (e.g. a home dir that links to another volume) an unresolved `home` would build denied roots that no
 * realpath can ever match, and a removal under the real home would slip through. Check
 * both spellings; the symlinked case is covered too.
 */
function deniedRootMatch(real, home) {
  for (const base of homeVariants(home)) {
    for (const pattern of DENIED_ROOTS(base)) {
      if (pattern.includes('*')) {
        const prefix = pattern.slice(0, pattern.indexOf('*'));
        if (real === prefix || real.startsWith(prefix)) return pattern;
      } else if (real === pattern || real.startsWith(pattern + path.sep)) {
        return pattern;
      }
    }
  }
  return null;
}

/** `home` plus its realpath when they differ (a symlinked HOME must still deny). */
function homeVariants(home) {
  const resolved = realpathOrNull(home);
  return resolved && resolved !== home ? [home, resolved] : [home];
}

/**
 * The allowed root(s) a `kind` must live inside. A worktree has two: the CTM
 * namespace dirs under its repo root. Returns `[]` when the ctx cannot name a root.
 */
function allowedRootFor(kind, ctx) {
  if (kind === 'worktree') return ctx.repoRoot ? worktreeNamespaceRoots(ctx.repoRoot) : [];
  if (kind === 'round') return ctx.worktreePath ? [path.join(ctx.worktreePath, '.lane')] : [];
  if (kind === 'scratch') return ctx.cacheDir ? [ctx.cacheDir] : [];
  return [];
}

/**
 * Prove `absPath` may be removed, or throw ReaperRefusal. The check runs on
 * the realpath, so a symlink cannot launder a path into an allowed root.
 *
 * @param {string} absPath
 * @param {'worktree'|'round'|'scratch'} kind
 * @param {{home?: string, repoRoot?: string, worktreePath?: string, cacheDir?: string}} ctx
 */
function assertRemovable(absPath, kind, ctx = {}) {
  const home = ctx.home || os.homedir();
  const real = realpathOrNull(absPath);
  if (real === null) {
    throw new ReaperRefusal(`target does not exist: ${absPath}`, { kind, target: absPath, reason: 'missing' });
  }
  const denied = deniedRootMatch(real, home);
  if (denied) {
    throw new ReaperRefusal(`refused: ${real} is inside the permanent denied root ${denied}`, {
      kind, target: real, reason: 'denied-root',
    });
  }
  const roots = allowedRootFor(kind, ctx);
  if (roots.length === 0) {
    throw new ReaperRefusal(`refused: no allowed root configured for kind ${kind}`, {
      kind, target: real, reason: 'outside-allowed-root',
    });
  }
  const resolved = roots.map((root) => realpathOrNull(root) || path.resolve(root));
  if (resolved.some((rootReal) => real === rootReal)) {
    throw new ReaperRefusal(`refused: ${real} is an allowed root itself`, {
      kind, target: real, reason: 'outside-allowed-root',
    });
  }
  if (!resolved.some((rootReal) => real.startsWith(rootReal + path.sep))) {
    throw new ReaperRefusal(`refused: ${real} is outside the allowed roots ${resolved.join(', ')}`, {
      kind, target: real, reason: 'outside-allowed-root',
    });
  }
}

/**
 * Remove a round dir or a scratch dir. `kind` is 'round' or 'scratch' (never
 * 'worktree' -- those go through git).
 */
function removeTree(absPath, kind, ctx = {}) {
  assertRemovable(absPath, kind, ctx);
  fs.rmSync(absPath, { recursive: true, force: true });
}

/**
 * Remove a registered worktree with `git worktree remove <path>`, never with a
 * force flag. Returns `{ ok, status, stderr }`; a refusal is the caller's to record
 * as phase:'refused' (never retried).
 */
function removeWorktree(absPath, { repo, invoke, gitEnv, home } = {}) {
  assertRemovable(absPath, 'worktree', { repoRoot: repo, home: home || os.homedir() });
  try {
    const stdout = invoke('git', ['worktree', 'remove', absPath], { cwd: repo, env: gitEnv });
    return { ok: true, status: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      ok: false,
      status: typeof error.status === 'number' ? error.status : null,
      stdout: '',
      stderr: error.stderr ? String(error.stderr) : String(error.message || error),
    };
  }
}

/** `git worktree prune` once per repo after removals. Best-effort, never fatal. */
function pruneWorktrees(repo, { invoke, gitEnv } = {}) {
  try {
    invoke('git', ['worktree', 'prune'], { cwd: repo, env: gitEnv });
    return { ok: true, status: 0 };
  } catch (error) {
    return {
      ok: false,
      status: typeof error.status === 'number' ? error.status : null,
      stderr: error.stderr ? String(error.stderr) : String(error.message || error),
    };
  }
}

module.exports = {
  ReaperRefusal,
  deniedRootMatch,
  allowedRootFor,
  assertRemovable,
  removeTree,
  removeWorktree,
  pruneWorktrees,
};
