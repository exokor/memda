'use strict';

// The coding agent's OUTPUT ROOT — the one directory tree it may write into.
//
// This is the Codex / Claude-Code model: deny writes by default, allow only under the
// workspace root, enforced at the boundary (the OS sandbox for run_shell, a path check
// for write_file). It replaces name-pattern anti-clone heuristics: a write OUTSIDE the
// root — a sibling copy, a parent scatter, a `site-v2`/`-fixed`/timestamped twin, or any
// future method we never enumerated — is refused the same way, by location, not by name.
// There is no bypass list to chase, because the guarantee is "you may only write here",
// not "these names are bad".

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

// Resolve the session's output root from the tool context. Returns null when the root
// would be too broad to be a meaningful boundary (HOME, '/', or unset) — confining to
// everything is the same as confining to nothing, and we never want a false sense of it.
function resolveOutputRoot(ctx = {}) {
  const raw = ctx.outputRoot || ctx.projectRoot || ctx.cwd || '';
  if (!raw) return null;
  let abs;
  try { abs = path.resolve(String(raw)); } catch { return null; }
  const home = (() => { try { return path.resolve(homeDir() || ''); } catch { return ''; } })();
  if (!abs || abs === '/' || abs === path.parse(abs).root) return null;
  if (home && abs === home) return null;
  return _realish(abs);
}

// macOS symlinks /var -> /private/var and /tmp -> /private/tmp; resolve so an
// inside-root check compares the same canonical form the OS will.
function _realish(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); }
}

function isInsideRoot(target, root) {
  if (!root || !target) return false;
  const r = _realish(root);
  // Resolve the target against the nearest existing ancestor so a not-yet-created path
  // (e.g. a new file/dir) still compares correctly.
  const t = _resolveAgainstExisting(String(target));
  if (t === r) return true;
  return t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function _resolveAgainstExisting(p) {
  let abs = path.resolve(String(p));
  let cur = abs;
  const parts = [];
  // Walk up to the first existing ancestor, realpath it, then re-append the rest.
  while (cur && cur !== path.dirname(cur)) {
    if (fs.existsSync(cur)) {
      try { return path.join(fs.realpathSync(cur), ...parts.reverse()); } catch { return abs; }
    }
    parts.push(path.basename(cur));
    cur = path.dirname(cur);
  }
  return abs;
}

function outsideRootRefusal(target, root) {
  return `Refusing to write outside this session's project root.\n`
    + `  project root: ${root}\n`
    + `  blocked write: ${target}\n`
    + `The coding agent edits IN PLACE inside the project — it does not create copies, `
    + `siblings, or out-of-tree directories that scatter parallel copies of the same `
    + `file and make "the current file" ambiguous on later turns. `
    + `Make the change under the project root instead. If a write genuinely belongs `
    + `outside it, the user must widen the workspace (set MEMDA_CODING_CONFINE_WRITES=0).`;
}

// Default ON; the user can disable confinement entirely with MEMDA_CODING_CONFINE_WRITES=0.
function confineEnabled(env = process.env) {
  const v = String((env && env.MEMDA_CODING_CONFINE_WRITES) || '').toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

function _readSmallPointer(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 16 * 1024) return '';
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

function _existingDirectory(filePath) {
  try { return fs.statSync(filePath).isDirectory() ? fs.realpathSync(filePath) : ''; }
  catch { return ''; }
}

function _existingFile(filePath) {
  try { return fs.statSync(filePath).isFile(); }
  catch { return false; }
}

function _resolvePointerPath(raw, baseDir) {
  const value = String(raw || '').trim();
  if (!value || /[\r\n]/.test(value)) return '';
  return _existingDirectory(path.isAbsolute(value) ? value : path.resolve(baseDir, value));
}

function _sameExistingPath(left, right) {
  try {
    // Git records these pointers using the spelling visible when the worktree was
    // created. Compare canonical paths, not strings: this covers symlinked repository
    // roots, /var -> /private/var, and case-folding filesystems such as default APFS.
    // Pathname equality is intentional: inode equality would let a hardlink at a
    // different `.git` pathname impersonate the backlink owner.
    const leftReal = path.normalize(fs.realpathSync(left));
    const rightReal = path.normalize(fs.realpathSync(right));
    return leftReal === rightReal;
  } catch {
    return false;
  }
}

function _linkedWorktreeOwnsGitDir(gitDir, dotGit) {
  const backlink = _readSmallPointer(path.join(gitDir, 'gitdir'));
  if (!backlink || /[\r\n]/.test(backlink)) return false;
  const resolved = path.isAbsolute(backlink) ? backlink : path.resolve(gitDir, backlink);
  return _sameExistingPath(resolved, dotGit);
}

function _submoduleOwnsGitDir(gitDir, projectRoot) {
  const config = _readSmallPointer(path.join(gitDir, 'config'));
  const match = config.match(/^\s*worktree\s*=\s*([^\r\n]+)\s*$/im);
  if (!match) return false;
  return _sameExistingPath(path.resolve(gitDir, match[1].trim()), projectRoot);
}

function gitTopologyFallbackEnabled(env = process.env) {
  const value = String((env && env.MEMDA_GIT_TOPOLOGY_FALLBACK) || '').toLowerCase();
  return !(value === '0' || value === 'false' || value === 'off' || value === 'no');
}

function _emitTopologyDegraded(reasons, { fallbackEligible = false, fallbackApplied = false, ...options } = {}) {
  const reason = reasons.join('+');
  const event = {
    type: 'sandbox_topology_degraded',
    reason,
    reasons: [...reasons],
    pointer_form: true,
    common_dir_withheld: true,
    fallback_enabled: gitTopologyFallbackEnabled(options.env),
    fallback_eligible: fallbackEligible,
    fallback_applied: fallbackApplied,
  };
  try { options.onEvent?.(event); } catch { /* topology detection must remain best-effort */ }
  try {
    const telemetry = options.telemetry || require('../telemetry');
    telemetry.track?.('sandbox_topology_degraded', {
      reason,
      pointer_form: true,
      common_dir_withheld: true,
      fallback_enabled: event.fallback_enabled,
      fallback_eligible: fallbackEligible,
      fallback_applied: fallbackApplied,
    });
  } catch { /* telemetry can never make a sandbox decision fail */ }
}

function _inferredLinkedCommonDir(gitDir) {
  if (!gitDir) return '';
  const worktreesDir = path.dirname(gitDir);
  if (path.basename(worktreesDir) !== 'worktrees' || !path.basename(gitDir)) return '';
  return _existingDirectory(path.dirname(worktreesDir));
}

function _gitProtectedPaths(gitDir, commonDir = '') {
  return [...new Set([
    path.join(gitDir, 'hooks'),
    commonDir ? path.join(commonDir, 'hooks') : '',
    path.join(gitDir, 'config'),
    commonDir ? path.join(commonDir, 'config') : '',
    path.join(gitDir, 'config.worktree'),
    path.join(gitDir, 'gitdir'),
    path.join(gitDir, 'commondir'),
  ].filter(Boolean))];
}

function _degradedPointerTopology({ projectRoot, gitDir, reasons, fallbackEligible, options }) {
  const fallbackApplied = fallbackEligible && gitTopologyFallbackEnabled(options.env);
  _emitTopologyDegraded(reasons, { ...options, fallbackEligible, fallbackApplied });
  if (!fallbackApplied) return null;
  return {
    projectRoot,
    gitDir,
    protectedPaths: _gitProtectedPaths(gitDir),
    degraded: true,
    degradationReasons: [...reasons],
  };
}

// Resolve Git's filesystem topology without invoking git. Linked worktrees and
// submodules store a `gitdir:` pointer in <root>/.git; the per-worktree gitdir in
// turn may point at the shared object/ref store through a relative `commondir`.
function gitSandboxTopology(root, options = {}) {
  if (!root) return null;
  const projectRoot = _realish(path.resolve(String(root)));
  const dotGit = path.join(projectRoot, '.git');
  let gitDir = '';
  let pointerGitDir = false;
  try {
    // Git creates either a real directory or an ordinary pointer file here.
    // Following a repository-controlled symlink could otherwise borrow the
    // validated metadata roots of a different checkout and widen writes.
    if (fs.lstatSync(dotGit).isSymbolicLink()) return null;
    if (fs.statSync(dotGit).isDirectory()) {
      gitDir = _realish(dotGit);
      // Directory-form metadata belongs to an ordinary main worktree and must
      // stay physically inside that worktree. A symlinked `.git` directory is
      // not a valid reason to widen the sandbox outside the project.
      if (!isInsideRoot(gitDir, projectRoot)) return null;
    } else {
      const pointer = _readSmallPointer(dotGit).match(/^gitdir:\s*([^\r\n]+)\s*$/i);
      if (!pointer) return null;
      gitDir = _resolvePointerPath(pointer[1], path.dirname(dotGit));
      if (!gitDir) return null;
      pointerGitDir = true;
    }
  } catch {
    return null;
  }

  // `commondir` is meaningful for validated pointer-form linked worktrees.
  // Honoring it in an ordinary in-root `.git` directory would let repository
  // contents manufacture an arbitrary extra writable root.
  const commonPointer = pointerGitDir ? _readSmallPointer(path.join(gitDir, 'commondir')) : '';
  let commonDir = pointerGitDir && commonPointer
    ? _resolvePointerPath(commonPointer, gitDir)
    : gitDir;
  if (pointerGitDir) {
    const inferredCommonDir = _inferredLinkedCommonDir(gitDir);
    const linkedCandidate = Boolean(inferredCommonDir || commonPointer);
    const resolvedLinkedLayout = Boolean(inferredCommonDir && commonDir
      && _sameExistingPath(inferredCommonDir, commonDir));
    const owned = linkedCandidate
      ? Boolean(inferredCommonDir && _linkedWorktreeOwnsGitDir(gitDir, dotGit))
      : _submoduleOwnsGitDir(gitDir, projectRoot);
    const validatedCommonDir = linkedCandidate ? commonDir : gitDir;
    const validShape = (linkedCandidate ? resolvedLinkedLayout : true)
      && _existingFile(path.join(gitDir, 'HEAD'))
      && Boolean(_existingDirectory(path.join(validatedCommonDir, 'objects')))
      && Boolean(_existingDirectory(path.join(validatedCommonDir, 'refs')));
    if (!validShape || !owned) {
      const reasons = [];
      if (!validShape) reasons.push('valid_shape');
      if (!owned) reasons.push('ownership');
      return _degradedPointerTopology({
        projectRoot,
        gitDir,
        reasons,
        // Shape alone is not ownership: otherwise an attacker can point at a victim
        // worktree, rewrite its backlink, then gain the victim's shared object/ref root.
        fallbackEligible: Boolean(linkedCandidate && inferredCommonDir && owned && !validShape),
        options,
      });
    }
    commonDir = validatedCommonDir;
  }
  const protectedPaths = _gitProtectedPaths(gitDir, commonDir);
  return { projectRoot, gitDir, commonDir, protectedPaths, degraded: false, degradationReasons: [] };
}

// The writable roots handed to the OS sandbox for run_shell: the project plus the system
// temp dir (tools legitimately stage there). Everything else is denied by the sandbox.
function shellWritableRoots(root, options = {}) {
  const roots = [];
  if (root) roots.push(root);
  const topology = gitSandboxTopology(root, options);
  if (topology?.gitDir) roots.push(topology.gitDir);
  if (topology?.commonDir) roots.push(topology.commonDir);
  roots.push(os.tmpdir());
  return [...new Set(roots.map((entry) => path.resolve(String(entry))))];
}

module.exports = {
  resolveOutputRoot,
  isInsideRoot,
  outsideRootRefusal,
  confineEnabled,
  gitTopologyFallbackEnabled,
  gitSandboxTopology,
  shellWritableRoots,
};
