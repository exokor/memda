'use strict';

const fs = require('fs');
const path = require('path');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

// path.normalize/path.resolve run node's normalizeString, a string-heavy scan that dominates the
// per-call cost of this path. safeRealpath calls this on EVERY invocation before it checks its own
// cache, and resolveSessionWorkspaceBinding calls it many times per session-list broadcast, so
// the normalization runs unconditionally even on a realpath cache hit. It is a pure function of the
// input string and process.env.HOME (stable for the process life), so memoize by raw input. No TTL
// is needed — unlike realpath this touches no filesystem, so the answer cannot go stale under a
// worktree move; only the input string determines it. Bounded FIFO so a churning process can't grow
// it without limit.
const _NORMALIZE_CACHE_MAX = 8000;
const _normalizeCache = new Map(); // raw input -> normalized
function normalizePath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const hit = _normalizeCache.get(raw);
  if (hit !== undefined) return hit;
  const expanded = raw.replace(/^~(?=\/|$)/, homeDir() || '~');
  const isAbs = path.isAbsolute(expanded);
  const normalized = path.normalize(isAbs ? expanded : path.resolve(expanded));
  // Only cache when the expanded input is absolute. A relative input resolves against process.cwd(),
  // so its result is not a pure function of the string and must not be memoized under a cwd-free key.
  // Every real caller here (worktree paths, session cwds) is absolute, so this still catches the storm.
  if (isAbs) {
    if (_normalizeCache.size >= _NORMALIZE_CACHE_MAX) {
      const oldest = _normalizeCache.keys().next().value;
      if (oldest !== undefined) _normalizeCache.delete(oldest);
    }
    _normalizeCache.set(raw, normalized);
  }
  return normalized;
}

// realpathSync(dir) does an lstat() per path component, and on a deep iCloud/Dropbox
// CloudStorage path each lstat can be a slow userspace round-trip. resolveSessionWorkspaceBinding
// calls safeRealpath multiplicatively — findWorktreeByPath realpaths EVERY worktree and
// re-realpaths the same candidatePath once per worktree, per candidate, per session — so a
// single session-list broadcast on a busy machine fires many lstat syscalls on
// the main thread, making safeRealpath the dominant cost of the broadcast. Worktree/cwd canonical
// paths are stable for a process, so memoize with a short TTL: a cache hit collapses the storm to
// ~one realpathSync per distinct path per TTL window, while the TTL still lets a path that is
// created/moved re-resolve.
const _REALPATH_TTL_MS = Number(process.env.CTM_REALPATH_CACHE_TTL_MS) || 60000;
const _REALPATH_CACHE_MAX = 4000;
const _realpathCache = new Map(); // normalized input -> { real, at }

function safeRealpath(value) {
  const normalized = normalizePath(value);
  if (!normalized) return '';
  const now = Date.now();
  const hit = _realpathCache.get(normalized);
  if (hit && (now - hit.at) < _REALPATH_TTL_MS) return hit.real;
  let real;
  try { real = fs.realpathSync(normalized); }
  catch { real = normalized; }
  // Bound the cache (FIFO eviction) so a long-lived process with churning paths can't grow it.
  if (_realpathCache.size >= _REALPATH_CACHE_MAX) {
    const oldest = _realpathCache.keys().next().value;
    if (oldest !== undefined) _realpathCache.delete(oldest);
  }
  _realpathCache.set(normalized, { real, at: now });
  return real;
}

// Test/maintenance hook: drop all memoized paths (e.g. after a worktree move in a test). Clears the
// normalize memo too — harmless (normalize is fs-independent) but keeps a fresh test truly fresh.
function _clearRealpathCache() { _realpathCache.clear(); _normalizeCache.clear(); }

function normalizeBranch(value) {
  return String(value || '').trim().replace(/^refs\/heads\//, '');
}

function isMainBranch(value) {
  const branch = normalizeBranch(value);
  return branch === 'main' || branch === 'master';
}

function normalizeWorktree(worktree, canonicalize = safeRealpath) {
  if (!worktree) return null;
  const wtPath = normalizePath(worktree.path || worktree.worktreePath || '');
  const branch = normalizeBranch(worktree.branch || '');
  if (!wtPath && !branch) return null;
  return {
    ...worktree,
    path: wtPath,
    realPath: canonicalize(wtPath),
    branch,
    worktreeName: worktree.worktreeName || path.basename(wtPath || branch),
    isMain: worktree.isMain === true || isMainBranch(branch) || worktree.state === 'primary',
  };
}

function worktreePathMatches(wt, candidatePath, canonicalize = safeRealpath) {
  if (!wt || !candidatePath) return false;
  const candidate = canonicalize(candidatePath);
  const wtPath = wt.realPath || canonicalize(wt.path);
  return !!(candidate && wtPath && (candidate === wtPath || candidate.startsWith(wtPath + path.sep)));
}

function findWorktreeByPath(worktrees, candidatePath, canonicalize = safeRealpath) {
  const matches = (worktrees || [])
    .map(wt => normalizeWorktree(wt, canonicalize))
    .filter(Boolean)
    .filter(wt => worktreePathMatches(wt, candidatePath, canonicalize))
    .sort((a, b) => String(b.path || '').length - String(a.path || '').length);
  return matches[0] || null;
}

function findWorktreesByBranch(worktrees, branch, canonicalize = safeRealpath) {
  const clean = normalizeBranch(branch);
  if (!clean) return [];
  return (worktrees || [])
    .map(wt => normalizeWorktree(wt, canonicalize))
    .filter(Boolean)
    .filter(wt => wt.branch === clean);
}

function pushCandidate(candidates, source, candidatePath, branch, priority, extra = {}) {
  const normalized = normalizePath(candidatePath);
  if (!normalized) return;
  candidates.push({
    source,
    path: normalized,
    branch: normalizeBranch(branch),
    priority,
    ...extra,
  });
}

function runtimeContextFromSession(session) {
  const raw = session?._runtimeWorkContext || session?.runtimeWorkContext || session?.runtime_work_context || null;
  if (!raw || typeof raw !== 'object') return null;
  const cwd = normalizePath(raw.cwd || raw.currentDir || raw.current_dir || raw.path || '');
  const worktreePath = normalizePath(raw.worktreePath || raw.worktree_path || raw.gitWorktree || raw.git_worktree || '');
  if (!cwd && !worktreePath) return null;
  return {
    cwd,
    worktreePath,
    branch: normalizeBranch(raw.branch || raw.gitBranch || raw.git_branch || ''),
    source: String(raw.source || 'runtime.current').trim() || 'runtime.current',
    confidence: String(raw.confidence || 'current').trim() || 'current',
    observedAt: Number(raw.observedAt || raw.observed_at || raw.timestamp || 0) || 0,
  };
}

function identityCandidates(identity) {
  const out = [];
  if (!identity || typeof identity !== 'object') return out;
  const ctm = identity.ctm || null;
  if (ctm) {
    pushCandidate(out, 'ctm.project_path', ctm.project_path, ctm.git_branch || '', 30);
    pushCandidate(out, 'ctm.cwd', ctm.cwd, ctm.git_branch || '', 35);
  }
  const agents = Array.isArray(identity.agents) ? identity.agents : [];
  agents.forEach((agent, idx) => {
    pushCandidate(out, `agent_sessions[${idx}].project_path`, agent?.project_path, agent?.git_branch, 40 + idx);
  });
  return out;
}

function makeBinding(fields) {
  const branch = normalizeBranch(fields.branch || '');
  const worktreePath = normalizePath(fields.worktreePath || '');
  const runtimeBranch = normalizeBranch(fields.runtimeBranch || '');
  const isMain = fields.isMain != null ? !!fields.isMain : isMainBranch(branch);
  const binding = {
    status: fields.status || 'unknown',
    branch,
    displayBranch: branch && !isMain ? branch : '',
    worktreePath,
    worktreeName: fields.worktreeName || path.basename(worktreePath || branch || ''),
    isMain,
    source: fields.source || '',
    confidence: fields.confidence || 'none',
    runtimeBranch,
    runtimeCwd: normalizePath(fields.runtimeCwd || ''),
    runtimeWorktreePath: normalizePath(fields.runtimeWorktreePath || ''),
    currentRuntime: !!fields.currentRuntime,
    runtimeContextSource: fields.runtimeContextSource || '',
    runtimeContextObservedAt: Number(fields.runtimeContextObservedAt || 0) || 0,
    hidesRuntimeBranch: !!fields.hidesRuntimeBranch,
    mismatchReason: fields.mismatchReason || '',
    candidates: Array.isArray(fields.candidates) ? fields.candidates : [],
  };
  return binding;
}

function resolveSessionWorkspaceBindingWithCanonicalizer(session, options = {}, canonicalize = safeRealpath) {
  const worktrees = Array.isArray(options.worktrees) ? options.worktrees : [];
  const runtimeCwd = normalizePath(session?.cwd || '');
  const runtimeWorktreePath = normalizePath(session?.worktree_path || '');
  const runtimeBranch = normalizeBranch(session?.branch || '');
  const currentRuntime = runtimeContextFromSession(session);
  const candidates = [];

  if (currentRuntime) {
    pushCandidate(candidates, 'runtime.current_worktree_path', currentRuntime.worktreePath, currentRuntime.branch || runtimeBranch, -20, {
      currentRuntime: true,
      runtimeContextSource: currentRuntime.source,
      runtimeContextConfidence: currentRuntime.confidence,
      runtimeContextObservedAt: currentRuntime.observedAt,
    });
    pushCandidate(candidates, 'runtime.current_cwd', currentRuntime.cwd, currentRuntime.branch || runtimeBranch, -10, {
      currentRuntime: true,
      runtimeContextSource: currentRuntime.source,
      runtimeContextConfidence: currentRuntime.confidence,
      runtimeContextObservedAt: currentRuntime.observedAt,
    });
  }
  pushCandidate(candidates, 'runtime.worktree_path', runtimeWorktreePath, runtimeBranch, 0);
  pushCandidate(candidates, 'runtime.cwd', runtimeCwd, runtimeBranch, 10);
  for (const candidate of identityCandidates(options.identity)) candidates.push(candidate);

  const verified = [];
  for (const candidate of candidates) {
    const wt = findWorktreeByPath(worktrees, candidate.path, canonicalize);
    // A directory name is never branch evidence.  Only the worktree inventory
    // may bind a path to a ref; unknown paths remain configured context.
    if (!wt) continue;
    verified.push({
      ...candidate,
      key: wt.realPath || canonicalize(wt.path),
      worktree: wt,
      branch: normalizeBranch(wt.branch || candidate.branch || ''),
      priority: candidate.priority,
    });
  }

  verified.sort((a, b) => a.priority - b.priority);
  const currentVerified = verified.find(item => item.currentRuntime);
  if (currentVerified) {
    const wt = currentVerified.worktree;
    const worktreePath = normalizePath((wt && wt.path) || currentVerified.path);
    const branch = normalizeBranch(currentVerified.branch || (wt && wt.branch) || '');
    const isMain = wt ? wt.isMain : isMainBranch(branch);
    return makeBinding({
      status: 'bound',
      branch,
      worktreePath,
      worktreeName: wt.worktreeName || path.basename(worktreePath),
      isMain,
      source: currentVerified.source,
      confidence: 'verified-current',
      runtimeBranch,
      runtimeCwd,
      runtimeWorktreePath,
      currentRuntime: true,
      runtimeContextSource: currentVerified.runtimeContextSource || '',
      runtimeContextObservedAt: currentVerified.runtimeContextObservedAt || 0,
      // The live/verified branch IS the truth. A differing recorded runtimeBranch is exactly the
      // drift we silently adapt to — display the live branch, never warn.
      hidesRuntimeBranch: false,
      mismatchReason: '',
      candidates: verified.map(item => ({ source: item.source, branch: item.branch, path: item.path, currentRuntime: !!item.currentRuntime })),
    });
  }

  const nonMainVerified = verified.filter(item => item.branch && !isMainBranch(item.branch));
  if (nonMainVerified.length > 0) {
    const keys = new Set(nonMainVerified.map(item => item.key).filter(Boolean));
    const runtimeVerified = nonMainVerified.find(item => item.source === 'runtime.worktree_path' || item.source === 'runtime.cwd');
    const selected = runtimeVerified || (keys.size === 1 ? nonMainVerified[0] : null);
    if (selected) {
      const wt = selected.worktree;
      const worktreePath = normalizePath((wt && wt.path) || selected.path);
      return makeBinding({
        status: 'bound',
        branch: selected.branch,
        worktreePath,
        worktreeName: wt.worktreeName || path.basename(worktreePath),
        isMain: false,
        source: selected.source,
        confidence: 'verified',
        runtimeBranch,
        runtimeCwd,
        runtimeWorktreePath,
        candidates: nonMainVerified.map(item => ({ source: item.source, branch: item.branch, path: item.path })),
      });
    }
    // Same branch checked out in >1 worktree: we can't uniquely bind a directory, but the
    // session really is on `runtimeBranch` — reflect it (no nag) rather than show "branch?".
    return makeBinding({
      status: 'reflected',
      branch: runtimeBranch,
      worktreePath: runtimeWorktreePath || '',
      isMain: isMainBranch(runtimeBranch),
      source: 'runtime.branch_ambiguous_worktree',
      confidence: 'runtime',
      runtimeBranch,
      runtimeCwd,
      runtimeWorktreePath,
      hidesRuntimeBranch: false,
      mismatchReason: 'multiple_verified_worktree_candidates',
      candidates: nonMainVerified.map(item => ({ source: item.source, branch: item.branch, path: item.path })),
    });
  }

  const mainPath = runtimeWorktreePath || runtimeCwd;
  const mainWt = findWorktreeByPath(worktrees, mainPath, canonicalize);
  if (mainWt) {
    return makeBinding({
      status: 'bound',
      // git worktree list reports each worktree's live HEAD, so mainWt.branch is the truth for
      // this directory — even when the primary checkout is itself on a feature branch. Derive
      // isMain from the actual branch (not the "primary" flag) so a feature branch still shows,
      // and never warn.
      branch: mainWt.branch || runtimeBranch,
      worktreePath: mainWt.path,
      worktreeName: mainWt.worktreeName || path.basename(mainWt.path || ''),
      isMain: isMainBranch(mainWt.branch || runtimeBranch),
      source: mainWt.isMain ? 'runtime.main_worktree' : 'runtime.worktree',
      confidence: 'verified',
      runtimeBranch,
      runtimeCwd,
      runtimeWorktreePath,
      hidesRuntimeBranch: false,
      mismatchReason: '',
    });
  }

  if (runtimeBranch && !isMainBranch(runtimeBranch)) {
    const branchMatches = findWorktreesByBranch(worktrees, runtimeBranch, canonicalize);
    if (branchMatches.length === 1 && runtimeWorktreePath) {
      const wt = branchMatches[0];
      return makeBinding({
        status: 'bound',
        branch: wt.branch,
        worktreePath: wt.path,
        worktreeName: wt.worktreeName || path.basename(wt.path || ''),
        isMain: wt.isMain,
        source: 'runtime.branch_verified_by_worktree_path',
        confidence: 'verified',
        runtimeBranch,
        runtimeCwd,
        runtimeWorktreePath,
      });
    }
    // Bare branch the agent switched to with no registered worktree (e.g. `git checkout -b`):
    // just reflect it — show the branch, mutate nothing, no "branch?" nag.
    return makeBinding({
      status: 'reflected',
      branch: runtimeBranch,
      worktreePath: runtimeWorktreePath || '',
      isMain: false,
      source: 'runtime.branch',
      confidence: 'runtime',
      runtimeBranch,
      runtimeCwd,
      runtimeWorktreePath,
      hidesRuntimeBranch: false,
      mismatchReason: '',
    });
  }

  return makeBinding({
    status: runtimeBranch ? 'main' : 'unknown',
    branch: runtimeBranch,
    isMain: isMainBranch(runtimeBranch),
    source: runtimeBranch ? 'runtime.branch' : '',
    confidence: runtimeBranch ? 'runtime' : 'none',
    runtimeBranch,
    runtimeCwd,
    runtimeWorktreePath,
  });
}

function workspaceBindingCanonicalPathInputs(session, options = {}) {
  const paths = [];
  const add = (value) => {
    const normalized = normalizePath(value);
    if (normalized) paths.push(normalized);
  };
  add(session?.cwd);
  add(session?.worktree_path);
  const runtime = runtimeContextFromSession(session);
  add(runtime?.cwd);
  add(runtime?.worktreePath);
  for (const candidate of identityCandidates(options.identity)) add(candidate.path);
  for (const worktree of (Array.isArray(options.worktrees) ? options.worktrees : [])) {
    add(worktree?.path || worktree?.worktreePath);
  }
  return [...new Set(paths)];
}

async function canonicalizePathAsync(value, canonicalPathCache) {
  const normalized = normalizePath(value);
  if (!normalized) return '';
  const existing = canonicalPathCache.get(normalized);
  if (existing !== undefined) return await existing;
  const pending = fs.promises.realpath(normalized).catch(() => normalized);
  canonicalPathCache.set(normalized, pending);
  const resolved = await pending;
  canonicalPathCache.set(normalized, resolved);
  return resolved;
}

function resolveSessionWorkspaceBinding(session, options = {}) {
  return resolveSessionWorkspaceBindingWithCanonicalizer(session, options, safeRealpath);
}

// The refresh caller supplies a cache scoped to one sweep, so every distinct path is
// canonicalized once without a persistent/stale identity cache. All precedence remains
// in resolveSessionWorkspaceBindingWithCanonicalizer; this adapter only prepares its
// canonical path inputs off the event loop.
async function resolveSessionWorkspaceBindingAsync(session, options = {}) {
  const canonicalPathCache = options.canonicalPathCache || new Map();
  const inputs = workspaceBindingCanonicalPathInputs(session, options);
  await Promise.all(inputs.map(value => canonicalizePathAsync(value, canonicalPathCache)));
  const canonicalize = (value) => {
    const normalized = normalizePath(value);
    if (!normalized) return '';
    const resolved = canonicalPathCache.get(normalized);
    if (typeof resolved !== 'string') throw new Error(`missing canonical workspace path: ${normalized}`);
    return resolved;
  };
  return resolveSessionWorkspaceBindingWithCanonicalizer(session, options, canonicalize);
}

function sessionForWorkspaceBinding(session, binding) {
  if (!session || !binding || !binding.worktreePath) return session;
  return {
    ...session,
    branch: binding.branch || session.branch,
    worktree_path: binding.worktreePath || session.worktree_path,
    cwd: binding.worktreePath || session.cwd,
  };
}

module.exports = {
  findWorktreeByPath,
  findWorktreesByBranch,
  isMainBranch,
  normalizeBranch,
  normalizePath,
  resolveSessionWorkspaceBinding,
  resolveSessionWorkspaceBindingAsync,
  safeRealpath,
  sessionForWorkspaceBinding,
  _clearRealpathCache,
};
