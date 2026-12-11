#!/usr/bin/env node
'use strict';

// Pre-existing-red attribution for the fast pre-commit's focused-test phase
// (tools/fast-precommit.js#executeTests).
//
// WHY. The fast pre-commit now fills a 30-file focused-test budget from the planner's reach
// (tools/lib-focused-select.js), so a test that is ALREADY red on the commit's BASE -- not caused by
// this commit at all -- blocks every unrelated commit whose selection happens to reach it, until the
// landing queue quarantines it. An unrelated commit
// touching only tools/fast-precommit.js could be blocked by
// tests-integration/release-artifact-production.test.js ("Cannot find module './lib/join-install',
// copied by path from a create-memda child). The runner adapter already attributes a red by input
// digest (`[<label>] FAIL (introduced N, pre-existing M)`), but it skips every input it cannot see,
// so it said `introduced 1`. A red already on main is the
// landing queue's job (quarantine + fixer), never a reason to block other commits.
//
// WHAT. After the focused chunks run, every failed chunk's file list is rerun ONCE on a clean
// worktree of the BASE commit. A file that fails there too is PRE-EXISTING (not blocking); a file
// that passes there is INTRODUCED (blocking, today's behaviour). A base rerun that cannot run at all
// (worktree/materialize error, missing runner, no wall budget left, unattributable output) keeps the
// failure BLOCKING -- never a silent pass.
//
// NO node:child_process HERE. Every process is the caller's own bounded runner
// (tools/fast-precommit.js#runCheck, injected as `runCheck`), so this module registers no new
// process-role surface for tools/stabilization-lint.js. `git` and `node` are spawned through that same
// runner, never through a POSIX shell literal (lint/platform-seam.config.json).
//
// Exported: normalizeRel, resultPaths, failedFilesFromOutput, depSourceAndFallback,
// runFilesAtRev, runFailedFilesOnBase, applyBaseRerun, BASE_WORKTREE_PREFIX, BASE_LOCK_REASON,
// WORKTREES_DIRNAME.

const fs = require('node:fs');
const path = require('node:path');

const { binDirName } = require('../packages/shared/repo-root.js');
// deps-doctor's TREE_SUBS is the ONE list of dependency trees every materializer links node_modules
// into (tools/lib-tree-subs.sh reads the same export); the base worktree borrows installs for exactly
// those trees, never a hand-copied list.
const { TREE_SUBS } = require('./deps-doctor.js');

// The base worktree lives beside the hook's staged snapshots, under the REAL repository's
// `.worktrees/`, with its own prefix. This module's own `finally` is the first reclaimer, but a
// SIGKILL mid-rerun (tools/bounded.js's SIGTERM-then-SIGKILL, a CTM restart, a session teardown) never
// runs it. So the worktree is created LOCKED with this process's pid, exactly like the hook's staged
// snapshot (`--lock --reason "pre-commit base rerun pid <pid>"`), and
// tools/precommit-staged-sweep.js reclaims an orphaned `precommit-base.*` at its next run -- proving
// death from that lock pid (a base worktree holds no unique commits, so nothing can be lost).
const BASE_WORKTREE_PREFIX = 'precommit-base.';
// The `--reason` this module passes to `git worktree add --lock`; tools/precommit-staged-sweep.js
// parses the pid back out of it (`pre-commit gate pid` is the hook's own reason for a staged snapshot).
const BASE_LOCK_REASON = (pid) => `pre-commit base rerun pid ${pid}`;
const WORKTREES_DIRNAME = '.worktrees';
// The root runner's own receipt line (`[test-result] <path>`, tools/test-runner-adapter.js). The JSON
// at that path carries `tests[].file`/`tests[].verdict` -- the per-file verdict the chunk's exit
// code alone cannot give.
const RESULT_LINE_RE = /^\[test-result\]\s+(\S.*)$/;
const GIT_DEADLINE_MS = 60_000;
const DEPS_DEADLINE_MS = 300_000;

function messageOf(error) {
  return error && error.message ? error.message : String(error);
}

/** Repo-relative and project-relative spellings of the same path compare equal here: `/` separators,
 * no leading `./`. Pure. */
function normalizeRel(file) {
  return String(file == null ? '' : file).split(path.sep).join('/').replace(/^\.\//, '');
}

/** Every `[test-result] <path>` receipt the runner printed, in order. Pure. */
function resultPaths(output) {
  const paths = [];
  for (const raw of String(output || '').split('\n')) {
    const match = RESULT_LINE_RE.exec(raw.trim());
    if (match) paths.push(match[1].trim());
  }
  return paths;
}

/**
 * The project-relative files whose `tests[].verdict` is FAIL, read from the runner's own receipts.
 * Returns null when NO receipt could be read -- "could not attribute" -- so a caller never mistakes
 * unreadable evidence for "nothing failed on base" (which would be a silent pass).
 */
function failedFilesFromOutput(output, { readFileSync = fs.readFileSync } = {}) {
  const paths = resultPaths(output);
  if (paths.length === 0) return null;
  const failed = new Set();
  let read = 0;
  for (const file of paths) {
    let receipt = null;
    try {
      receipt = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      /* REPORT: an unreadable per-run receipt is not evidence of failure attribution; if every
         receipt is unreadable the caller sees null and keeps the failure blocking */
      continue;
    }
    read += 1;
    const rows = Array.isArray(receipt && receipt.tests) ? receipt.tests : [];
    for (const row of rows) {
      if (row && row.verdict === 'FAIL' && row.file) failed.add(normalizeRel(row.file));
    }
  }
  return read === 0 ? null : failed;
}

/**
 * The JS answer to tools/lib-tree-subs.sh#ctm_dep_source / #ctm_dep_fallback, so the base worktree
 * borrows the same installs the hook's staged snapshot borrowed: the committing tree (`root`) when it
 * carries any TREE_SUBS install, else the canonical checkout; the fallback is the canonical checkout
 * only when it is a different directory. Pure (fs reads only).
 */
function depSourceAndFallback({ root, canonical, subs = TREE_SUBS }) {
  const hasInstall = (base) => subs.some((sub) => {
    try {
      return fs.statSync(path.join(base, sub, 'node_modules')).isDirectory();
    } catch {
      /* expected: a tree with no install simply does not count */
      return false;
    }
  });
  const fallback = canonical && canonical !== root ? canonical : '';
  const source = hasInstall(root) ? root : (fallback || root);
  return { source, fallback };
}

/**
 * Validate one `extraFiles` entry against the worktree it will be written into: repo-relative, inside
 * the worktree, never absolute and never climbing out with `..`. Pure. Returns a refusal reason, or
 * null when the path is safe. `worktreeDir` is optional -- the `..`/absolute rules alone are enough to
 * refuse BEFORE any worktree exists, and the resolved-inside check runs again once it does.
 */
function extraFilePathRefusal(relPath, worktreeDir) {
  const rel = String(relPath == null ? '' : relPath);
  const reason = `extra file path outside the worktree: ${relPath}`;
  if (rel === '' || path.isAbsolute(rel)) return reason;
  if (rel.split(/[\\/]+/).includes('..')) return reason;
  if (worktreeDir) {
    const resolved = path.resolve(worktreeDir, rel);
    if (resolved !== worktreeDir && !resolved.startsWith(`${worktreeDir}${path.sep}`)) return reason;
  }
  return null;
}

/**
 * Run 1..n repo-relative test files on a clean LOCKED detached worktree of `rev` and report which of
 * them FAIL there. The generalisation of the base rerun below: the fast pre-commit hands it its base
 * commit (`runFailedFilesOnBase`), a probe hands it any revision. Every process goes through the
 * caller's `runCheck` (no child_process here); the worktree is always removed in a `finally`,
 * including on failure -- unless `keepWorktree` is true.
 *
 * Returns `{ ran, reason?, code, killed, failed, output, durationMs, dir? }`:
 *   ran:false            -- the worktree, its deps or its runner could not be produced; `reason` says
 *                           why. `failed` is null; `code`/`killed`/`output` are the focused run's own
 *                           result (null/false/'' when no run started).
 *   ran:true, failed:Set -- the REPO-RELATIVE files that FAILED at `rev`: empty on a clean exit 0,
 *                           non-empty when the run failed for a file-level reason. `failed` is never
 *                           null alongside ran:true, and is null (with ran:false) when the run
 *                           produced no readable per-file receipts.
 * `code`/`killed`/`output` are the focused-tests runner call's own result; `durationMs` is this
 * call's wall time, always a non-negative number. `dir` is present ONLY when `keepWorktree` is true
 * -- and is then the CALLER's to remove (this function no longer does).
 *
 * `extraFiles: Array<{path, content}>` are repo-relative files written into the worktree after its
 * dependencies materialise and before the run. A path that is absolute, contains `..`, or resolves
 * outside the worktree is refused up front, BEFORE any worktree or git side effect, with
 * `{ ran:false, reason: 'extra file path outside the worktree: <path>' }`.
 */
async function runFilesAtRev(input) {
  const {
    root, rev, repoRoot, project, files, remainingMs,
    projectDirs, runnerFor, rootRunnerArgv, prepareRootInvocation, runCheck,
    node = process.execPath, fsImpl = fs, extraFiles = [], keepWorktree = false,
  } = input;
  // git is spawned through its own runner when the caller offers one (tools/fast-precommit.js passes a
  // runner with git's context vars scrubbed -- git exports GIT_DIR into hooks).
  const runGit = input.runGit || runCheck;
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  let dir = null;
  // `dir` is attached only under keepWorktree: the caller then OWNS the worktree (this function's
  // `finally` was skipped) and must remove it.
  const stamp = (result) => {
    const out = { ...result, durationMs: elapsed() };
    return keepWorktree && dir ? { ...out, dir } : out;
  };
  const stop = (reason, extra = {}) => stamp({
    ran: false, reason, code: null, killed: false, failed: null, output: '', ...extra,
  });
  // Refuse an unsafe extra-file path BEFORE any worktree or git side effect, so a caller's bad path
  // can never create (or dirty) a worktree.
  for (const extra of extraFiles) {
    const refusal = extraFilePathRefusal(extra && extra.path, null);
    if (refusal) return stop(refusal);
  }
  try {
    if (!repoRoot) return stop('the repository root could not be resolved');
    const worktreesDir = input.worktreesDir || path.join(repoRoot, WORKTREES_DIRNAME);
    const budget = Number.isFinite(remainingMs) ? remainingMs : DEPS_DEADLINE_MS;
    try {
      fsImpl.mkdirSync(worktreesDir, { recursive: true });
      dir = fsImpl.mkdtempSync(path.join(worktreesDir, BASE_WORKTREE_PREFIX));
    } catch (error) {
      dir = null;
      return stop(`the base worktree directory could not be created (${messageOf(error)})`);
    }
    const added = await runGit({
      name: 'base-worktree-add',
      // LOCKED with this process's pid, the same shape the hook uses for its staged snapshot, so a
      // kill mid-rerun leaves a worktree the startup sweep can PROVE dead (tools/precommit-staged-sweep.js).
      argv: ['git', '-C', repoRoot, 'worktree', 'add', '--detach', '--lock', '--reason',
        BASE_LOCK_REASON(process.pid), '--quiet', dir, rev],
      cwd: repoRoot,
      deadlineMs: Math.max(1, Math.min(budget, GIT_DEADLINE_MS)),
    });
    if (added.killed || added.code !== 0) {
      return stop(`git worktree add ${rev} failed (rc=${added.code}${added.killed ? ', deadline reached' : ''})`);
    }
    const { source, fallback } = depSourceAndFallback({ root, canonical: input.canonical });
    const materialized = await runCheck({
      name: 'base-worktree-deps',
      argv: [node, path.join(root, binDirName(__dirname), 'deps-doctor.js'),
        '--materialize', '--source', source, '--fallback-source', fallback, '--target', dir],
      cwd: root,
      deadlineMs: Math.max(1, Math.min(budget, DEPS_DEADLINE_MS)),
    });
    if (materialized.killed || materialized.code !== 0) {
      return stop(`dependency materialization failed for the base worktree (rc=${materialized.code}${materialized.killed ? ', deadline reached' : ''})`);
    }
    // The caller's extra files land after deps (so node_modules linking cannot clobber them) and
    // before the run (so the run sees them).
    for (const extra of extraFiles) {
      const refusal = extraFilePathRefusal(extra && extra.path, dir);
      if (refusal) return stop(refusal);
      try {
        const target = path.resolve(dir, extra.path);
        fsImpl.mkdirSync(path.dirname(target), { recursive: true });
        fsImpl.writeFileSync(target, String(extra.content == null ? '' : extra.content));
      } catch (error) {
        return stop(`extra file could not be written (${messageOf(error)})`);
      }
    }
    const baseRunner = runnerFor(project, dir, projectDirs);
    if (!baseRunner) return stop(`project ${project} has no file-scoped runner`);
    const strip = baseRunner.strip || '';
    const rel = files.map((file) => (strip && file.startsWith(strip) ? file.slice(strip.length) : file));
    const invocation = baseRunner.slotWrapper && rel.length === 1 ? await prepareRootInvocation(baseRunner) : null;
    let ran;
    let failedRel = null;
    try {
      ran = await runCheck({
        name: `base-focused-tests(${project})`,
        argv: rootRunnerArgv(baseRunner, rel, invocation),
        cwd: baseRunner.dir,
        deadlineMs: Math.max(1, budget),
      });
      // Read the receipt BEFORE the invocation directory is removed: a lone root-tier file's runner
      // writes its `[test-result]` receipt inside that directory.
      if (!ran.killed && ran.code !== 0 && ran.code !== 3) {
        failedRel = failedFilesFromOutput(ran.output, { readFileSync: fsImpl.readFileSync });
      }
    } finally {
      if (invocation) fsImpl.rmSync(invocation.base, { recursive: true, force: true });
    }
    const reported = { code: ran.code == null ? null : ran.code, killed: ran.killed === true, output: ran.output == null ? '' : ran.output };
    if (ran.killed) return stop('the base rerun did not finish inside the remaining wall budget', reported);
    if (ran.code === 3) return stop('the base rerun was INCONCLUSIVE (rc=3)', reported);
    if (ran.code === 0) return stamp({ ran: true, code: 0, killed: false, failed: new Set(), output: reported.output });
    if (failedRel == null) return stop('the base run produced no readable per-file receipts', reported);
    const failed = new Set();
    for (const file of failedRel) failed.add(normalizeRel(`${strip}${file}`));
    return stamp({ ran: true, code: reported.code, killed: false, failed, output: reported.output });
  } finally {
    if (!keepWorktree && dir) {
      await runGit({
        name: 'base-worktree-remove',
        argv: ['git', '-C', repoRoot, 'worktree', 'remove', '--force', '--force', dir],
        cwd: repoRoot,
        deadlineMs: GIT_DEADLINE_MS,
      }).catch(() => {
        /* REPORT: a base worktree we could not deregister is reclaimed on the next run; the removal
           below still empties the directory, and this can never change the commit's verdict */
      });
      try {
        fsImpl.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* REPORT: the directory (already deregistered from git) is reclaimed on the next run */
      }
    }
  }
}

/**
 * Rerun ONE failed chunk's files on a clean worktree of `base` and report which of them also fail
 * there. A thin wrapper over runFilesAtRev: its signature and `{ ran, failedOnBase, reason }` return
 * shape -- and every reason string -- are unchanged, so its callers never move.
 */
async function runFailedFilesOnBase(input) {
  const outcome = await runFilesAtRev({ ...input, rev: input.base });
  if (outcome.ran) return { ran: true, failedOnBase: outcome.failed };
  return { ran: false, reason: outcome.reason };
}

/**
 * Classify the failed chunks against the base rerun. Pure orchestration: the side-effecting
 * `baseRerun(chunk, remainingMs)` is injected, so the rules below are unit-testable with no real git
 * worktree and no real test run.
 *
 *   chunk fails on base too  -> PRE-EXISTING: ONE loud line, NOT blocking.
 *   chunk passes on base     -> INTRODUCED: stays blocking.
 *   base rerun cannot run    -> stays blocking, one line naming why (never a silent pass).
 *   no wall budget left      -> stays blocking, one line saying so.
 */
async function applyBaseRerun({ failedChunks, remainingMs, baseRerun, base12 = '', log = (line) => console.error(line), nowMs = Date.now }) {
  const preExisting = [];
  const blocking = [];
  const startedAt = nowMs();
  for (const chunk of failedChunks) {
    const left = remainingMs - (nowMs() - startedAt);
    if (!(left > 0)) {
      blocking.push(...chunk.files);
      log(`[pre-commit] fast: base rerun skipped for focused-tests(${chunk.project}) — no test wall budget left; its ${chunk.files.length} failed file(s) stay blocking`);
      continue;
    }
    let outcome;
    try {
      outcome = await baseRerun(chunk, left);
    } catch (error) {
      outcome = { ran: false, reason: `the base rerun threw (${messageOf(error)})` };
    }
    if (!outcome || outcome.ran !== true || !(outcome.failedOnBase instanceof Set)) {
      blocking.push(...chunk.files);
      const why = (outcome && outcome.reason) || 'the base rerun produced no per-file attribution';
      log(`[pre-commit] fast: base rerun could not attribute focused-tests(${chunk.project}) (${why}); its ${chunk.files.length} failed file(s) stay blocking`);
      continue;
    }
    for (const file of chunk.files) {
      if (outcome.failedOnBase.has(normalizeRel(file))) {
        preExisting.push(file);
        log(`[pre-commit] fast: PRE-EXISTING red (also fails on base ${base12}): ${file} — not blocking; the landing queue quarantines/fixes it`);
      } else {
        blocking.push(file);
      }
    }
  }
  return { preExisting, blocking };
}

module.exports = {
  BASE_WORKTREE_PREFIX,
  BASE_LOCK_REASON,
  WORKTREES_DIRNAME,
  normalizeRel,
  resultPaths,
  failedFilesFromOutput,
  depSourceAndFallback,
  runFilesAtRev,
  runFailedFilesOnBase,
  applyBaseRerun,
};
