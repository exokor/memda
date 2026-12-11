'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Every cwd refusal
// names its class. `code` is a REQUIRED argument with deliberately no default -- a future
// call site must not silently inherit a class, so omitting it (or passing a non-string) is a
// TypeError at the call site rather than a refusal the client cannot switch on. `details`
// carries the path as the caller gave it, and a `hint` only for the one class that is a
// capability fact about the folder rather than an input error.
function fail(error, status, code, details = {}) {
  if (typeof code !== 'string' || !code) {
    throw new TypeError('worktree-cwd: fail(error, status, code) requires a machine-readable code');
  }
  return { ok: false, status: status || 400, error, code, ...details };
}

// The copy for `cwd_not_a_git_work_tree`, the only class that is not a user error: the folder
// is usable, the worktree just cannot be created here. The client renders this hint and
// offers "create without a worktree" instead of a dead end.
//
// Exports it: the availability probe (GET /api/worktrees, server/parts/51-compute-worktree.js)
// answers the same class and must render THIS sentence — the create refusal and the probe cannot drift
// into two spellings of one promise.
const CWD_NOT_A_GIT_WORK_TREE_HINT = 'This folder is not a Git repository. Create the session here without a worktree, or pick a folder inside a repository.';

async function realpathOrResolve(p) {
  try {
    return await fs.promises.realpath(p);
  } catch (_) {
    return path.resolve(p);
  }
}

async function readSmallFile(filePath) {
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size > 64 * 1024) return '';
  return (await fs.promises.readFile(filePath, 'utf8')).trim();
}

async function existingDirectory(candidate) {
  const real = await fs.promises.realpath(candidate);
  if (!(await fs.promises.stat(real)).isDirectory()) throw new Error('not a directory');
  return real;
}

// A stray EMPTY `.git` directory one level above
// os.tmpdir() made every fixture below it look like a work tree (the grant test
// saw a git session cwd that was not one). A `.git` is a repository only when it IS
// one, exactly as git decides it: a directory marker needs a HEAD file plus an objects
// or refs directory, and a file marker must be a `gitdir: <path>` pointer at an
// existing directory. The marker's own presence stays the discovery boundary below
// (Comment in findGitWorktree): a marker that is not a repository yields null
// here, so the walk never climbs past it into an ancestor repository.
async function isGitRepositoryDirectory(gitDir) {
  const has = async (name) => {
    try { await fs.promises.lstat(path.join(gitDir, name)); return true; } catch { return false; }
  };
  if (!(await has('HEAD'))) return false;
  return (await has('objects')) || (await has('refs'));
}

// GIT_CEILING_DIRECTORIES (git(1) ENVIRONMENT): a colon-separated list of absolute
// paths the search must never ascend INTO. Measured against the git on this host:
// A `.git` in a ceiling directory is never looked at when the start dir
// is below it, while a start dir that IS the ceiling still reports its own repository;
// relative entries and entries that are no ancestor are ignored. Same rule and same
// reading as packages/agent/tools/project-detector.js, implemented per package on purpose: the
// two packages are separate export payloads, so a shared module would be a new
// top-level file with its own export routing decision.
function gitCeilingDirectories(env = process.env) {
  const raw = env && env.GIT_CEILING_DIRECTORIES;
  if (!raw) return [];
  return String(raw)
    .split(path.delimiter)
    .map((value) => value.trim())
    .filter((value) => value && path.isAbsolute(value))
    .map((value) => path.resolve(value));
}

async function inspectGitMarker(worktreeRoot, markerPath, options = {}) {
  const markerStat = await fs.promises.lstat(markerPath);
  if (markerStat.isDirectory()) {
    // An EMPTY or partial `.git` directory is not a work tree.
    if (!(await isGitRepositoryDirectory(markerPath))) return null;
    const gitDir = await fs.promises.realpath(markerPath);
    if (options.strictRegistration && gitDir !== path.resolve(markerPath)) return null;
    return { worktreeRoot, gitDir, commonDir: gitDir };
  }
  if (markerStat.isSymbolicLink()) return options.strictRegistration ? null : {
    worktreeRoot,
    gitDir: await fs.promises.realpath(markerPath),
    commonDir: await fs.promises.realpath(markerPath),
  };
  if (!markerStat.isFile()) return null;
  const match = /^gitdir:\s*(.+)$/i.exec(await readSmallFile(markerPath));
  if (!match) return null;
  const gitDir = await existingDirectory(path.resolve(worktreeRoot, match[1]));
  let commonDir = gitDir;
  try {
    const relative = await readSmallFile(path.join(gitDir, 'commondir'));
    if (relative) commonDir = await existingDirectory(path.resolve(gitDir, relative));
  } catch (_) {}
  if (options.strictRegistration) {
    if (path.dirname(gitDir) !== path.join(commonDir, 'worktrees')) return null;
    let backReference;
    try { backReference = await readSmallFile(path.join(gitDir, 'gitdir')); }
    catch (error) { return null; }
    if (!backReference) return null;
    const registeredMarker = path.resolve(gitDir, backReference);
    if (registeredMarker !== path.resolve(worktreeRoot, '.git')) return null;
  }
  return { worktreeRoot, gitDir, commonDir };
}

async function findGitWorktree(realCwd, options = {}) {
  // A PRESENT `.git` marker is
  // a discovery BOUNDARY, exactly as it is for Git -- `git rev-parse` stops at the first `.git`
  // it meets instead of climbing past it. A marker that exists but cannot be inspected or does
  // not resolve is therefore never permission to hand discovery an ancestor repository: the
  // host can hold an unrelated /tmp/.git, and a hand-written or stale `gitdir:` pointer is
  // invalid, so neither may grant authority over a descendant. Only an ABSENT marker (ENOENT:
  // there is no `.git` here at all) permits ascending; every other failure (EACCES, ELOOP,
  // and so on) is an unreadable marker and is a boundary too -- "cannot inspect" is not "absent".
  const ceilings = gitCeilingDirectories(options.env);
  let current = realCwd;
  let start = true;
  while (true) {
    // git never looks at a `.git` in a ceiling directory or above it, but a start
    // dir that IS the ceiling is still searched.
    if (!start && ceilings.includes(current)) return null;
    const markerPath = path.join(current, '.git');
    if (await markerIsBoundary(current)) {
      // A valid primary/registered linked marker is the answer. A null from inspectGitMarker
      // (an invalid file, a non-`gitdir:` pointer, a symlink strict registration refuses) or a
      // throw is the boundary: null, never an ancestor repository.
      try {
        return await inspectGitMarker(current, markerPath, options);
      } catch (_) {
        return null;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
    start = false;
  }
}

// Does discovery stop here? True when this level holds a `.git` marker of ANY kind --
// including one that cannot be lstat'd at all. Only ENOENT (no marker at this level) says the
// walk may continue upward.
async function markerIsBoundary(dir) {
  try {
    await fs.promises.lstat(path.join(dir, '.git'));
    return true;
  } catch (error) {
    return !(error && error.code === 'ENOENT');
  }
}

// Git's .git file and commondir formats identify linked worktrees without starting a
// process. That keeps request validation cheap and leaves all Git process creation to
// the dedicated worker. Successful roots are invariant, so cache them briefly.
const _repoRootCache = new Map(); // raw cwd -> { at, result }
const _REPO_ROOT_CACHE_TTL_MS = Number(process.env.CTM_WORKTREE_REPO_ROOT_CACHE_TTL_MS || 60000);

async function resolveWorktreeRepoRoot(cwd, options = {}) {
  // `cwd` is the path AS GIVEN, and it is what every refusal reports back (the caller may have
  // sent a relative/bare value, so echoing the resolved one would hide the input error).
  const raw = typeof cwd === 'string' ? cwd.trim() : '';
  if (!raw) return fail('cwd is required', 400, 'cwd_required', { cwd: '' });
  const cached = _repoRootCache.get(raw);
  if (!options.fresh && cached && (Date.now() - cached.at) < _REPO_ROOT_CACHE_TTL_MS) return cached.result;
  if (raw.includes('~')) {
    return fail('cwd must be an absolute path with no `~` (the literal-tilde is the source of ghost worktrees).', 400, 'cwd_not_absolute', { cwd: raw });
  }
  if (!path.isAbsolute(raw)) return fail('cwd must be an absolute path', 400, 'cwd_not_absolute', { cwd: raw });

  let realCwd;
  try {
    realCwd = await fs.promises.realpath(raw);
  } catch (_) {
    return fail('cwd does not exist', 400, 'cwd_missing', { cwd: raw });
  }

  let stat;
  try {
    stat = await fs.promises.stat(realCwd);
  } catch (_) {
    return fail('cwd does not exist', 400, 'cwd_missing', { cwd: raw });
  }
  if (!stat.isDirectory()) return fail('cwd must be a directory', 400, 'cwd_not_a_directory', { cwd: raw });

  const worktree = await findGitWorktree(realCwd, options);
  if (!worktree) {
    return fail('cwd must be inside a Git work tree', 400, 'cwd_not_a_git_work_tree', {
      cwd: raw,
      hint: CWD_NOT_A_GIT_WORK_TREE_HINT,
    });
  }
  const primaryRoot = path.basename(worktree.commonDir) === '.git'
    ? path.dirname(worktree.commonDir)
    : worktree.worktreeRoot;

  const result = {
    ok: true,
    cwd: await realpathOrResolve(primaryRoot),
    worktreeRoot: await realpathOrResolve(worktree.worktreeRoot),
    requestedCwd: realCwd,
    // Repository identity: git's own common dir, and whether this
    // work tree is the main checkout (its git dir IS the common dir).
    commonDir: await realpathOrResolve(worktree.commonDir),
    isPrimaryWorktree: worktree.gitDir === worktree.commonDir,
  };
  // Cache only successful resolutions (a failing cwd may be created later). Bound the map.
  if (_repoRootCache.size > 200) _repoRootCache.clear();
  if (!options.fresh) _repoRootCache.set(raw, { at: Date.now(), result });
  return result;
}

// The PROBE must judge the folder the CREATE will
// use. `lib/session-create/prepared.js:253` already expands a leading `~` against the server HOME for
// the launch cwd (`String(cwd || HOME).replace(/^~/, HOME)`), so a probe that refused the literal
// tilde answered "not a repository" for a folder that IS one -- native returned 200 with
// `code: cwd_not_a_git_work_tree`, WSL returned 400 `cwd_not_absolute`, which the client's
// `_nsProbeFailed` (public/js/new-session-worktree-gate.js:84-89: a non-verdict keeps the
// option ENABLED) reads as UNKNOWN. Only the READ path expands; `resolveWorktreeRepoRoot` keeps its
// literal-tilde refusal, so a worktree is still never CREATED under a `~` path. `~` alone, `~/x` and
// `~\x` all expand; the HOME default matches server-config's own (`os.homedir()`, server-config.js:81).
function expandHomeCwd(value, home) {
  if (typeof value !== 'string') return value;
  if (!/^~(?=[\\/]|$)/.test(value)) return value;
  const base = home || process.env.HOME || os.homedir() || '';
  if (!base) return value;
  return value.replace(/^~(?=[\\/]|$)/, base);
}

async function resolveWorktreeRepoRootWithFallback(cwd, fallbackCwd, options = {}) {
  const primary = await resolveWorktreeRepoRoot(expandHomeCwd(cwd, options.home), options);
  if (primary.ok) return { ...primary, fallbackUsed: false };

  const fallback = await resolveWorktreeRepoRoot(fallbackCwd);
  if (!fallback.ok) return primary;

  return {
    ...fallback,
    fallbackUsed: true,
    fallbackReason: primary.error,
    fallbackStatus: primary.status || 400,
    requestedCwd: primary.requestedCwd || cwd,
  };
}

module.exports = {
  resolveWorktreeRepoRoot,
  resolveWorktreeRepoRootWithFallback,
  // The READ path's home expansion, exported so a probe test can pin the rule itself (and so
  // the ONE copy is reused rather than re-spelled). `resolveWorktreeRepoRoot` deliberately does NOT
  // apply it: a worktree is never CREATED under a literal `~`.
  expandHomeCwd,
  // The ONE copy of the non-git sentence, so the create refusal
  // (fail() above) and the availability probe's 200 answer cannot drift apart.
  CWD_NOT_A_GIT_WORK_TREE_HINT,
  // Test-only export: the required-code contract of fail() is asserted directly.
  _fail: fail,
};
