'use strict';
// The LAST-KNOWN-GOOD landing code.
//
// A commit made every `land` start throw `repo_not_trusted`, and the
// owner-directed merge of the REVERT failed too — it runs `land merge --receipt` from MAIN's
// land.js (`lib/api/landing.js#landMergeWithCli`), which was the broken one. A landing change that
// breaks the CLI must always be revertible through the sanctioned path.
//
// This module is the RUNNER half: it remembers "landing code that was serving" as a durable record
// plus a detached checkout of that commit, so a later, broken main has something to run instead.
// The record is written by the runner AFTER a train lands — the one moment the process's own code
// is proven to have served a job end to end — and it names:
//   * the commit whose landing code this process LOADED (main's HEAD when the process started
//     serving), and the landing-code revision computed AT that commit: the two must agree, so a
//     main that moved between the two reads records nothing rather than a wrong pairing;
//   * `cli`, the CLI's path INSIDE the checkout (derived from this file's own `__dirname` walk
//     exactly as lib/landing/runner-code.js derives its CTM_DIR — `packages/ctm`, from the
//     repo-root candidates), so the record alone locates the script.
//
// DISCIPLINE THIS MODULE KEEPS:
//   * RECORDING IS BEST-EFFORT. It runs after the inner hook (`sync-cli.js#afterTrainLanded`) and
//     its result is returned untouched; a git or filesystem failure is REPORTed on the progress line
//     and in the metrics journal and is NEVER thrown into the runner. A landing must not fail because
//     the recovery record could not be written.
//   * TWO CHECKOUTS, NEVER MORE. `<landing>/lkg/current.json` names the commit and its `previous`;
//     every other recorded checkout is removed through lib/landing/train.js's own
//     `removeTrainWorktree`. The current and the previous checkout are never removed — a concurrent
//     `land requeue` may be executing one of them right now.
//   * CLEAR BEFORE MATERIALIZE. A directory left by a killed record is cleared before `worktree add`,
//     the same order lib/landing/runtime-pin.js#materializeRuntime uses, so a stale checkout can
//     never be mistaken for a fresh one.
//
// `addTrainWorktree` is deliberately NOT reused: its own guard (`train.js#prepareTrainDir`,
// `train_dir_invalid`) refuses any directory whose basename is not `land-*`, and a last-known-good
// checkout is named by its COMMIT — that name is part of the on-disk contract `lkg-exec.js` reads.
// The argv is the same shape (`worktree add --detach --lock --reason`), git goes through the same
// registered helper (`lib/landing/git.js#runGitRaw`), and the cache-path linking and the removal are
// train.js's own functions.
//
// Kill switch: `LAND_LKG` (default ON) via lib/env-flags. `LAND_LKG=0` records nothing and (see
// lib/landing/lkg-exec.js) re-executes nothing.

const path = require('path');

const { runGitRaw, mainWorktreeOf } = require('./git');
const state = require('./state');
const train = require('./train');
const { boolFlag } = require('../env-flags');
const { landingCodeRevision } = require('./runner-code');

const LKG_DIRNAME = 'lkg';
const CURRENT_FILENAME = 'current.json';
// The last TWO commits are kept: the one this record names and its `previous`.
const KEEP_COMMITS = 2;

// This project's directory INSIDE its repository, walked from this file's own `__dirname`
// (`landing/` -> `lib/` -> the project -> the root) exactly as lib/landing/runner-code.js and
// lib/landing/runtime-pin.js do it. NOT tools/lib-repo-layout.js: this file ships in the packed
// create-memda payload, which does not carry that module (the public runtime closure walk refuses
// the relative load), and never the literal project name.
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const CTM_DIR = path.relative(LAYOUT_ROOT, path.resolve(__dirname, '..', '..')).split(path.sep).join('/');
// The CLI as the repository-root-relative path a checkout materializes it at.
const CLI_REL = `${CTM_DIR}/bin/land.js`;

const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function enabled() {
  return boolFlag('LAND_LKG', true) === true;
}

// Trimmed stdout of a read-only git probe, or null when git failed (or is not installed). The same
// three-line shape lib/landing/runner-code.js uses; no filesystem or child-process call of its own
// beyond the registered `runGitRaw`.
function gitOut(cwd, args) {
  let res;
  try {
    res = runGitRaw(cwd, args);
  } catch (error) {
    /* expected: no git on PATH, or the directory is gone — the caller records nothing */
    return null;
  }
  return res && res.status === 0 ? res.stdout.replace(/\s+$/, '') : null;
}

function lkgRoot(root) {
  return path.join(root, LKG_DIRNAME);
}

function currentFile(root) {
  return path.join(lkgRoot(root), CURRENT_FILENAME);
}

// The recorded LKG, or null when nothing is recorded / the record is unreadable. A read NEVER
// throws: "no record" and "damaged record" are the same answer to every caller here, and the
// recovery path (`lkg-exec.js`) falls through to whatever CLI it was started with. The bytes are read
// by lib/landing/state.js's own reader (`readJsonSafe`), so this module adds no filesystem site.
function readCurrent(root) {
  const parsed = state.readJsonSafe(currentFile(root));
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

// The commit + revision THIS PROCESS loaded, resolved ONCE. `mainWorktreeOf` answers with the main
// worktree (the runner executes main's landing code — lib/landing/runner-code.js#runnerScriptFor),
// and the revision is re-checked against HEAD afterwards: a main that moved between the two reads
// produced no honest pairing, so nothing is recorded.
let selfCache = null;
let selfAttempted = false;

function selfRevision(cwd) {
  if (selfAttempted) return selfCache;
  selfAttempted = true;
  try {
    const mainDir = mainWorktreeOf(cwd);
    const commit = gitOut(mainDir, ['rev-parse', 'HEAD']);
    const codeRev = commit ? landingCodeRevision(mainDir) : null;
    const after = commit ? gitOut(mainDir, ['rev-parse', 'HEAD']) : null;
    selfCache = commit && codeRev && commit === after ? { commit, codeRev, mainDir } : null;
  } catch (error) {
    /* expected: not a repository, or no git — a process that cannot name its own landing code
       records nothing (and lib/landing/lkg-exec.js re-executes nothing) */
    selfCache = null;
  }
  return selfCache;
}

// The checkout at `dir` as GIT reports it, or null. Asking git (rather than the filesystem) is what
// makes "a directory that is not a checkout" and "nothing there at all" the same answer, and it adds
// no filesystem site to this module.
function checkoutHead(cwd, dir) {
  return gitOut(cwd, ['-C', dir, 'rev-parse', '--verify', '--quiet', 'HEAD']);
}

function cachePathsOf(cwd) {
  try {
    const config = require('./config').loadLandingConfig(cwd);
    return Array.isArray(config.cachePaths) ? config.cachePaths : [];
  } catch (error) {
    /* expected: no readable policy (a repository that has never configured landing.cachePaths, or a
       scratch repository with no .ctm.json) — the checkout is materialized without linked caches */
    return [];
  }
}

// Materialize `<root>/lkg/<commit>` as a DETACHED, LOCKED worktree of `commit` (reusing an existing
// checkout that already sits at exactly that commit) and link in the policy's declared cache paths
// through train.js's one implementation. Clear-before-materialize order, as runtime-pin.js.
function materialize(cwd, dir, commit, cachePaths) {
  if (checkoutHead(cwd, dir) === commit) return 'reused';
  // `removeTrainWorktree` is train.js's own removal (and it answers { removed: false } for a directory
  // that is not registered) — clear-before-materialize, whatever state a killed record left behind.
  train.removeTrainWorktree(cwd, dir);
  runGitRaw(cwd, ['worktree', 'prune']);
  const args = ['worktree', 'add', '--detach', '--lock', '--reason', `land lkg ${commit}`, dir, commit];
  const res = runGitRaw(cwd, args);
  if (res.status !== 0) {
    const detail = String(res.stderr || res.stdout || '').trim();
    throw new Error(`cannot materialize the last-known-good checkout at ${dir}: ${detail || `git worktree add exited ${res.status}`}`);
  }
  train.linkCachePaths(dir, cwd, cachePaths);
  return 'created';
}

// The worktrees git knows about, as absolute paths (`git worktree list --porcelain`). Nothing is
// enumerated from the filesystem: the checkouts this module owns ARE worktrees, so git's own list is
// the honest inventory — and a stray file beside them is never mistaken for one.
function worktreePaths(cwd) {
  const out = gitOut(cwd, ['worktree', 'list', '--porcelain']);
  if (!out) return [];
  return out.split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim())
    .filter(Boolean);
}

// Every recorded checkout that is neither the current nor the previous one, removed through train.js's
// own `removeTrainWorktree`. A removal that fails is REPORTed rather than thrown — a stale checkout
// left behind is a disk-space concern, never a reason to fail a landing.
function prune(cwd, root, keep, report) {
  const kept = new Set(keep.filter((commit) => typeof commit === 'string' && commit));
  const dir = lkgRoot(root);
  const removed = [];
  for (const candidate of worktreePaths(cwd)) {
    if (path.dirname(candidate) !== dir) continue;
    const name = path.basename(candidate);
    if (kept.has(name) || !OID_RE.test(name)) continue;
    try {
      train.removeTrainWorktree(cwd, candidate);
      removed.push(name);
    } catch (error) {
      report(`lkg: could not prune ${candidate} (${error.message})`);
    }
  }
  return removed;
}

// Record this process's landing code as last-known-good, when it is not already the record.
// Synchronous and idempotent: the same commit is a no-op, and a NEW commit keeps exactly the last
// two checkouts. Returns the record written, or null when there was nothing to do.
function recordLkg(ctx = {}) {
  if (!enabled()) return null;
  const cwd = ctx.cwd;
  if (typeof cwd !== 'string' || !cwd) return null;
  const self = selfRevision(cwd);
  if (!self) return null;
  const root = typeof ctx.root === 'string' && ctx.root ? ctx.root : state.landingDir(cwd);
  const current = readCurrent(root);
  if (current && current.commit === self.commit) return null;
  const report = (line) => {
    if (typeof ctx.progress === 'function') ctx.progress(line);
  };
  const cachePaths = cachePathsOf(cwd);
  materialize(cwd, path.join(lkgRoot(root), self.commit), self.commit, cachePaths);
  const record = {
    commit: self.commit,
    codeRev: self.codeRev,
    cli: CLI_REL,
    at: new Date().toISOString(),
    previous: current && typeof current.commit === 'string' ? current.commit : null,
  };
  // Atomic (tmp + same-filesystem rename), the same writer every other landing state file uses; it
  // stamps the `contract: 1` every state file carries.
  state.writeJsonAtomic(currentFile(root), record);
  // The last TWO checkouts are kept: the one just recorded and the one it replaced.
  prune(cwd, root, [self.commit, record.previous].slice(0, KEEP_COMMITS), report);
  return { contract: 1, ...record };
}

// The wrapper `bin/land.js` hands to `batchRunner.configure({ afterTrainLanded })`. `inner` is
// called FIRST and its result is returned unchanged — including a rejection, which propagates
// exactly as it did before this wrapper existed. Only then is the record updated, and only
// best-effort: an error is reported and swallowed.
function afterTrainLanded(inner) {
  return async function lkgAfterTrainLanded(ctx, jobs) {
    const result = await inner(ctx, jobs);
    let failure = null;
    try {
      recordLkg(ctx);
    } catch (error) {
      failure = error;
    }
    if (failure) {
      const line = `lkg: could not record the last-known-good landing code — ${(failure && failure.message) || String(failure)}`;
      if (ctx && typeof ctx.progress === 'function') ctx.progress(line);
      // REPORT: the metrics journal is the second, durable half of the report. It is written
      // lazily so this module does not load the queue at require time.
      try {
        require('./queue').appendMetric(ctx && ctx.root, { kind: 'lkg', phase: 'record', ok: false, at: new Date().toISOString(), message: line });
      } catch (error) {
        /* expected: no writable metrics directory (or no root at all) — the progress line above
           already reported it, and a landing is never failed for a diagnostic */
      }
    }
    return result;
  };
}

module.exports = {
  afterTrainLanded,
  recordLkg,
  readCurrent,
  selfRevision,
  enabled,
  currentFile,
  lkgRoot,
  CLI_REL,
  KEEP_COMMITS,
};
