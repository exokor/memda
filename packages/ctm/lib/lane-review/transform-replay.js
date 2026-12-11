'use strict';

// The REPLAY CHECK for a transform lane. `work_type:'transform'` stays at L0 (no review) only when
// the lane's declared `transform_cmd`, re-run at the merge-base, reproduces the tip tree byte for
// byte. A mismatch raises the lane to L1 and land submit refuses until a review covers the tip.
//
// HOW IT PROVES THE TREE. It checks the merge-base out into a scratch worktree under os.tmpdir(),
// runs each parsed step with `shell:false` under this repo's `tools/bounded.js` (so a hanging tool dies
// at the deadline), stages the result (`git add -A`) and writes its tree (`git write-tree`). That
// tree must equal `git rev-parse <tip>^{tree}`. When it does not, the differing paths
// (`git diff-tree -r --name-only <replayTree> <tipTree>`) are the evidence the marker records.
//
// CLI-ONLY, SYNCHRONOUS. Its one caller is the `land submit` gate (lib/landing/final-review-gate.js),
// reached from `bin/land.js` and `forward.js#cmdImport` — neither is async, so this module uses sync
// fs/child_process and its sync reads are ledgered in lib/main-thread-lint-exemptions.json. It is NOT
// reachable from the CTM server main thread.
//
// FAIL CLOSED. Every operational fault (an unparsable command, a failed git step, a non-zero tool
// exit, a deadline) is a MISMATCH — the lane is raised and reviewed. The replay never throws over a
// result, and it always removes its scratch worktree in `finally`.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseTransformCmd } = require('./transform-tools');
const { laneChangedPaths } = require('./level-raise');
const { binScript } = require('@memda/shared/repo-root');
// The platform seam for a directory link (`tools/platform-seam-lint.js` pattern 7): the primitive
// spells the POSIX symlink / win32 junction choice once, in `packages/shared/platform/link-primitives.js`,
// instead of this CLI module calling the raw `fs` primitive itself.
const { linkDir } = require('@memda/shared/platform/link-primitives.js');

// The per-step deadline default (5 minutes). The gate passes none, so this is the value in
// production; a test injects a tiny one to exercise the deadline path.
const DEFAULT_DEADLINE_MS = 300000;
// `raisedBy` is capped at 20 paths, so the mismatch/step-failure evidence is too.
const PATH_CAP = 20;
// The deadline wrapper the replay runs every step under: this repository's own `bounded.js` entry
// script, resolved through `packages/shared/repo-root.js#binScript` — never a literal `'bin'` segment, because
// the export renames this tree's bin directory (`tools/repo-root-join-lint.js`). The repo already runs
// every long tool this way, so the replay does not grow a kill ladder of its own.
const BOUNDED_JS = binScript('bounded.js', __dirname);

/** Non-empty trimmed lines of a git `--name-only` output. PURE. */
function outputLines(stdout) {
  return String(stdout || '').split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

/** The lane's own changed paths, capped at 20 — the evidence a step failure records. */
function lanePaths(git, cwd, target) {
  try {
    return laneChangedPaths(git, cwd, target, { staged: false }).slice(0, PATH_CAP);
  } catch {
    /* REPORT: an uncomputable diff contributes no evidence paths; the mismatch reason still stands. */
    return [];
  }
}

/** `git status === 0` and a non-empty stdout. */
function okStdout(result) {
  return Boolean(result) && result.status === 0 && String(result.stdout || '').trim().length > 0;
}

/**
 * Mirror `base`'s installed `node_modules` into `scratch`.
 *
 * WHY (`git worktree add` carries TRACKED files only). A fresh worktree has no `node_modules`, so a
 * tool that resolves a parser BY NAME cannot start: `tools/split-file/analyze.js` requires acorn from
 * the ctm project's install and exits 2 with "acorn/acorn-walk is not installed" -- verified in a
 * bare `git worktree add` of this repo. Every transform lane would then be raised for a reason that
 * has nothing to do with its diff. The repo already works this way: the root `.gitignore` documents
 * that `tools/dev.sh`, the gate's merged-tree worktree and the pre-commit staged snapshot SYMLINK each
 * tree's `node_modules` to the primary checkout's install (`node_modules`, written with no trailing
 * slash precisely so the pattern matches a symlink).
 *
 * SAFE. The link lives inside the scratch dir under `os.tmpdir()` and is never written to the
 * caller's tree; `node_modules` is gitignored, so it never enters the compared tree (`git add -A`
 * honours the ignore file), and a recursive removal UNLINKS a symlink instead of descending into it,
 * so the caller's install is never touched. NO LAYOUT NAME IS SPELLED: the root install, then every
 * first-level directory that carries one.
 */
function linkInstalls(scratch, base) {
  const mirror = (rel) => {
    const from = path.join(base, rel, 'node_modules');
    let stat = null;
    try {
      stat = fs.statSync(from);
    } catch {
      return; /* REPORT: nothing is installed there; the tool that needs it reports its own failure. */
    }
    if (!stat.isDirectory()) return;
    const to = path.join(scratch, rel, 'node_modules');
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      linkDir(from, to);
    } catch (error) {
      process.stderr.write(`[transform-replay] node_modules link skipped (${rel}): ${(error && error.message) || error}\n`);
    }
  };
  mirror('.');
  let entries = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    entries = []; /* REPORT: an unreadable base leaves only the root install linked. */
  }
  for (const entry of entries) if (entry.isDirectory()) mirror(entry.name);
}

/**
 * Run the parsed steps inside `scratch`, each under `tools/bounded.js` with `shell:false`. Returns
 * `null` on success, or `'step_failed'` / `'deadline'` on the first failing step.
 */
function runSteps({ spawn, scratch, steps, deadlineMs }) {
  for (const argv of steps) {
    const result = spawn(
      process.execPath,
      [BOUNDED_JS, '--deadline-ms', String(deadlineMs), '--', ...argv],
      { cwd: scratch, shell: false, encoding: 'utf8' },
    );
    // bounded.js exits 124 when it had to enforce the deadline; any other non-zero exit (or a spawn
    // fault) is the tool itself failing. Both are mismatches, never a pass.
    if (result && result.status === 124) return 'deadline';
    if (!result || result.error || result.status !== 0) return 'step_failed';
  }
  return null;
}

/**
 * Replay `transformCmd` at the merge-base and compare its tree with the tip's.
 *
 * @param {{git:Function, cwd:string, target:string, tip:string, transformCmd:string,
 *   deadlineMs?:number, spawn?:Function}} args `git` is the SYNC runner (`lib/landing/git.js#runGitRaw`)
 *   `(cwd, args) => {status, stdout, stderr}`; `spawn` is `node:child_process#spawnSync` (a seam).
 * @returns {{match:true, tree:string, worktree:string} |
 *   {match:false, reason:string, paths:string[]}} `reason` is one of `unparsable`, `no_merge_base`,
 *   `step_failed`, `deadline`, `mismatch`
 */
function replayTransform({ git, cwd, target, tip, transformCmd, deadlineMs = DEFAULT_DEADLINE_MS, spawn = spawnSync }) {
  const parsed = parseTransformCmd(transformCmd);
  if (!parsed.ok) return { match: false, reason: 'unparsable', paths: [] };
  const fail = (reason) => ({ match: false, reason, paths: lanePaths(git, cwd, target) });

  const baseRes = git(cwd, ['merge-base', String(target), String(tip)]);
  if (!okStdout(baseRes)) return fail('no_merge_base');
  const mergeBase = String(baseRes.stdout).trim();

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transform-replay-'));
  let added = false;
  try {
    const addRes = git(cwd, ['worktree', 'add', '--detach', scratch, mergeBase]);
    if (!addRes || addRes.status !== 0) return fail('step_failed');
    added = true;
    linkInstalls(scratch, cwd);

    const stepFailure = runSteps({ spawn, scratch, steps: parsed.steps, deadlineMs });
    if (stepFailure) return fail(stepFailure);

    // Stage the replay's result and write its tree, then compare with the tip's tree.
    const addAll = git(scratch, ['add', '-A']);
    if (!addAll || addAll.status !== 0) return fail('step_failed');
    const treeRes = git(scratch, ['write-tree']);
    if (!okStdout(treeRes)) return fail('step_failed');
    const replayTree = String(treeRes.stdout).trim();

    const tipRes = git(cwd, ['rev-parse', `${tip}^{tree}`]);
    if (!okStdout(tipRes)) return fail('step_failed');
    const tipTree = String(tipRes.stdout).trim();

    if (replayTree === tipTree) return { match: true, tree: replayTree, worktree: scratch };

    const diff = git(cwd, ['diff-tree', '-r', '--name-only', replayTree, tipTree]);
    const differing = diff && diff.status === 0 ? outputLines(diff.stdout).slice(0, PATH_CAP) : [];
    // The edit that broke the replay is the evidence; fall back to the lane's own diff when
    // git cannot name the differing paths (still a mismatch, still never a pass).
    return { match: false, reason: 'mismatch', paths: differing.length ? differing : lanePaths(git, cwd, target) };
  } finally {
    // ALWAYS clean up. A cleanup fault is reported on stderr, never thrown over the result.
    if (added) {
      const removed = git(cwd, ['worktree', 'remove', '--force', scratch]);
      if (!removed || removed.status !== 0) {
        process.stderr.write(`[transform-replay] git worktree remove failed for ${scratch}\n`);
      }
    }
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch (error) {
      /* REPORT: the scratch dir could not be removed; the worktree admin entry was already dropped. */
      process.stderr.write(`[transform-replay] scratch cleanup failed for ${scratch}: ${(error && error.message) || error}\n`);
    }
  }
}

module.exports = { replayTransform, DEFAULT_DEADLINE_MS, BOUNDED_JS };
