'use strict';

// (fair-compare): a PAST-ONLY replay repository.
//
// The clean clone: an arm lead works in
// a repository that holds ONLY the base commit's ancestry — no future objects, no remote, no
// reflog entry that names a future commit — so "peek at the landed fix" is not merely detected, it
// is impossible. Every git call goes through an injectable `git(args, {cwd})` so unit tests run
// with no network, no CTM and no model.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const NEUTRAL_NAME = 'fair-compare';
const NEUTRAL_EMAIL = 'fair-compare@invalid';

/** Default git seam: run `git <args>` (argv array, never a shell) and return stdout as UTF-8. */
function defaultGit(args, { cwd } = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Absolute git dir (common dir, so a linked worktree reports the shared .git) for `cwd`. */
function gitDirOf(git, cwd) {
  const out = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd });
  return out.trim();
}

function errorWithCode(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * `git init --bare <mirrorRoot>/<base>.git` then fetch ONLY base's ancestry into refs/heads/main.
 * Idempotent: when the mirror already exists and its main == base it is reused untouched.
 * Returns the mirror path.
 */
function ensurePastMirror({ repoRoot, base, mirrorRoot, git = defaultGit }) {
  if (!repoRoot) throw new Error('ensurePastMirror: repoRoot is required');
  if (!base) throw new Error('ensurePastMirror: base is required');
  fs.mkdirSync(mirrorRoot, { recursive: true });
  const mirror = path.join(mirrorRoot, `${base}.git`);

  let current = null;
  if (fs.existsSync(path.join(mirror, 'HEAD'))) {
    try {
      current = git(['-C', mirror, 'rev-parse', 'refs/heads/main'], { cwd: repoRoot }).trim();
    } catch (e) {
      current = null; // broken/empty mirror — rebuild
    }
  }
  if (current === base) return mirror;

  // A mirror that exists but does not hold base is wiped so it can never carry another base's
  // ancestry (the past-only guarantee is per-mirror, not per-ref).
  fs.rmSync(mirror, { recursive: true, force: true });
  git(['init', '--bare', mirror], { cwd: mirrorRoot });
  git(['-C', mirror, 'fetch', '--no-tags', repoRoot, `${base}:refs/heads/main`], { cwd: repoRoot });
  return mirror;
}

/**
 * A past-only working clone at `dest`: objects come from `mirror` through an alternates file; the
 * only ref is refs/heads/main at `base`; there is no remote and no reflog naming a later commit.
 * Returns {path}.
 */
function createReplayClone({ mirror, base, dest, git = defaultGit }) {
  if (!mirror || !base || !dest) throw new Error('createReplayClone: mirror, base and dest are required');
  fs.mkdirSync(dest, { recursive: true });
  git(['init'], { cwd: dest });

  const objectsInfo = path.join(dest, '.git', 'objects', 'info');
  fs.mkdirSync(objectsInfo, { recursive: true });
  fs.writeFileSync(path.join(objectsInfo, 'alternates'), `${path.join(mirror, 'objects')}\n`);

  git(['fetch', '--no-tags', mirror, 'main:refs/remotes/tmp/main'], { cwd: dest });
  git(['checkout', '-B', 'main', base], { cwd: dest });
  git(['update-ref', '-d', 'refs/remotes/tmp/main'], { cwd: dest });
  git(['reflog', 'expire', '--expire=now', '--all'], { cwd: dest });
  git(['config', 'user.name', NEUTRAL_NAME], { cwd: dest });
  git(['config', 'user.email', NEUTRAL_EMAIL], { cwd: dest });
  return { path: dest };
}

/**
 * Throw (code 'future_object_reachable') when any forbidden sha resolves in `clone`, when any ref
 * other than refs/heads/main exists, or when a remote is configured. The message names what was
 * found so a failure is diagnosable from the message alone.
 */
function assertNoFuture({ clone, base, forbidden = [], git = defaultGit }) {
  const found = [];

  for (const sha of forbidden) {
    if (!sha) continue;
    let present = true;
    try {
      git(['cat-file', '-e', sha], { cwd: clone });
    } catch (e) {
      present = false; // not in this object store — exactly what we want
    }
    if (present) found.push(`object ${sha}`);
  }

  const refs = git(['for-each-ref', '--format=%(refname)'], { cwd: clone })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const ref of refs) {
    if (ref !== 'refs/heads/main') found.push(`ref ${ref}`);
  }
  if (base) {
    let head = null;
    try {
      head = git(['rev-parse', 'refs/heads/main'], { cwd: clone }).trim();
    } catch (e) {
      head = null;
    }
    if (head !== base) found.push(`refs/heads/main is ${head || '(missing)'} but should be ${base}`);
  }

  const remotes = git(['remote'], { cwd: clone })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const remote of remotes) found.push(`remote ${remote}`);

  if (found.length) {
    throw errorWithCode('future_object_reachable', `future object reachable: found ${found.join(', ')}`);
  }
}

/**
 * Make a clone runnable: borrow node_modules from `depsSourceRoot` (normally the main checkout),
 * point core.hooksPath at an empty dir so a borrowed hook can never run, and keep `.fair-compare/`
 * out of `git status`.
 */
function prepareCloneEnv({ clone, depsSourceRoot, git = defaultGit }) {
  if (!clone) throw new Error('prepareCloneEnv: clone is required');
  if (depsSourceRoot) {
    // Signature: materializeWorktreeDeps({source, fallbackSource, target, subs}).
    const { materializeWorktreeDeps } = require('../../../../../tools/deps-doctor.js');
    materializeWorktreeDeps({ source: depsSourceRoot, target: clone });
  }

  const gitDir = gitDirOf(git, clone);
  const hooksDir = path.join(gitDir, 'fc-empty-hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  git(['config', 'core.hooksPath', hooksDir], { cwd: clone });

  const exclude = path.join(gitDir, 'info', 'exclude');
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  let current = '';
  try {
    current = fs.readFileSync(exclude, 'utf8');
  } catch (e) {
    current = '';
  }
  if (!current.split('\n').includes('.fair-compare/')) {
    const sep = current === '' || current.endsWith('\n') ? '' : '\n';
    fs.writeFileSync(exclude, `${current}${sep}.fair-compare/\n`);
  }
}

/**
 * Remove a run root, but ONLY when it carries run.json and is not inside the tools checkout. Any
 * other target throws code 'cleanup_refused' — this is the single guard every cleanup path uses.
 */
function removeRunRoot({ root, repoRoot }) {
  if (!root) throw new Error('removeRunRoot: root is required');
  const resolved = path.resolve(root);

  if (!fs.existsSync(path.join(resolved, 'run.json'))) {
    throw errorWithCode('cleanup_refused', `refusing to remove ${resolved}: no run.json`);
  }
  if (repoRoot) {
    const resolvedRepo = path.resolve(repoRoot);
    const rel = path.relative(resolvedRepo, resolved);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw errorWithCode('cleanup_refused', `refusing to remove ${resolved}: inside repoRoot ${resolvedRepo}`);
    }
  }

  fs.rmSync(resolved, { recursive: true, force: true });
  return { removed: resolved };
}

module.exports = {
  defaultGit,
  ensurePastMirror,
  createReplayClone,
  assertNoFuture,
  prepareCloneEnv,
  removeRunRoot,
  NEUTRAL_NAME,
  NEUTRAL_EMAIL,
};
