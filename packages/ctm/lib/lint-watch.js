'use strict';
// The `lint-watch` asyncRewake
// PostToolUse hook.
//
// tools/lint-changed.js is the edit-time lint: it runs only the chain entries whose declared
// `inputs` match the edited file, diffs each against HEAD, and exits 2 with the violations THIS EDIT
// introduced (each with its fix line) on stderr. It is advisory and, until now, had to be remembered
// and run by hand. Agent-origin commit gates can fail on lint, and the gate is slow, so the
// feedback arrived far too late to act on.
//
// This module is the wiring. lib/agent-hooks-installer.js installs one PostToolUse row per
// Edit/Write/MultiEdit/NotebookEdit and Claude Code runs the hook in the background (`asyncRewake`);
// exit 2 is the wake channel -- Claude Code shows our stderr to the model as a system reminder and
// wakes the session. So the edit's own violations reach the agent right after the edit, with no
// agent-side discipline required.
//
// Contract:
//   * exit 0 -- nothing to say: the kill switch is off, the payload names no edited file, the file
//     is in no repository, the repository carries no tools/lint-changed.js, lint-changed exited 0 (or
//     anything but 2), the spawn timed out, or an internal error.
//   * exit 2 -- lint-changed exited 2; its stderr was forwarded to ours verbatim.
// The watcher never throws and never writes a file. It spawns at most one child, gives it a hard
// deadline, and kills its whole process tree on the way out.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { boolFlag, createEnvFlags } = require('./env-flags');
const { BIN_DIR_CANDIDATES } = require('@memda/shared/repo-root');
// The tree stop and the spawn options come from the platform seam. There is no local
// platform branch left here -- win32 has no process group to signal, so the seam's `taskkill /T /F`
// is the only tree kill, and `attachedGroupOptions()` keeps the POSIX detach exactly as it was.
const { killTree, attachedGroupOptions } = require('@memda/shared/platform/process-tree.js');

// The edit-time lint, looked up in each entry-script directory layout of the repository that holds
// the edited file (`bin/` in the tools checkout, `tools/` in the OSS export; packages/shared/repo-root.js owns
// that list). A repository without it is a silent no-op (this hook ships to every CTM install).
const LINT_CHANGED_NAME = 'lint-changed.js';
// lint-changed's own budget, kept inside the spawn bound below, which is itself kept inside the
// installed hook timeout: 480 s < 540 s < 600 s. Data behind 480 s: at load ~55 one CTM test edit
// selected 31 entries and had not finished in 120 s (lint-changed's default), so the edit-time run
// needs the headroom the commit gate's own entries sometimes need.
const LINT_BUDGET_MS = 480000;
// The hard spawn deadline (60 s above lint-changed's own budget), and the grace a killed tree gets
// before it is SIGKILLed.
const SPAWN_TIMEOUT_MS = 540000;
const KILL_GRACE_MS = 1000;
// The hook timeout the preset row installs (agent-presets.js). The spawn bound above sits under it;
// a timeout is silent, never a pass -- the commit gate still runs the whole chain.
const HOOK_TIMEOUT_S = 600;

// ─── environment (read through lib/env-flags.js, never a raw process.env.CTM_* member read) ────
// Same shape as lib/gate-watch.js: production passes nothing (the singleton reads process.env); the
// tests pass a plain object, which gets its own tiny reader instead of mutating the process.
function flagEnabled(env) {
  if (!env || env === process.env) return boolFlag('CTM_LINT_WATCH', true);
  return createEnvFlags({ env }).boolFlag('CTM_LINT_WATCH', true);
}

// ─── payload classification (pure, no fs) ──────────────────────────────────────────────────────

/**
 * Pure: the file this PostToolUse payload edited, or null for anything this hook cannot act on.
 * `tool_input.file_path` is every Edit/Write/MultiEdit; NotebookEdit spells it `notebook_path`.
 * An empty string never names a file.
 */
function editedFileFromHook(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const input = payload.tool_input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  for (const key of ['file_path', 'notebook_path']) {
    if (typeof input[key] === 'string' && input[key]) return input[key];
  }
  return null;
}

/**
 * The nearest ancestor of `startDir` (inclusive) that carries `.git`, or null when there is none.
 * `.git` may be a directory (a normal checkout) or a file (a linked worktree), so existence is the
 * whole test — the same rule tools/lint-changed.js's own findRepoRoot applies to its cwd.
 */
async function findRepoRoot(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    if (await fileExists(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// Every read goes through the promise API (the default `fs.promises`, the same choice lib/gate-watch.js
// makes): this module runs inside an awaited hook process, so no probe here may block the event loop.
async function fileExists(file) {
  try {
    await fs.promises.stat(file);
    return true;
  } catch {
    /* expected: an unstat-able path (ENOENT -- the ordinary "no repository here" answer -- or EACCES
       on a parent, or a race with a delete) is no different from a missing one: there is nothing here
       for this hook to run */
    return false;
  }
}

/** `<root>/<bin dir>/lint-changed.js` for the first layout that carries it, or null. */
async function findLintChanged(root) {
  for (const dir of BIN_DIR_CANDIDATES) {
    const candidate = path.join(root, dir, LINT_CHANGED_NAME);
    if (await fileExists(candidate)) return candidate;
  }
  return null;
}

// ─── the spawn ─────────────────────────────────────────────────────────────────────────────────

/**
 * Run `node <lintChanged> --files <abs> --base HEAD --budget-ms 480000` under `root` and resolve the
 * hook's exit code: 2 with the child's stderr forwarded verbatim when it reported an introduced
 * violation, 0 for everything else.
 *
 * A run still alive at `timeoutMs` is killed (TERM, then KILL after `killGraceMs`) and reported as 0:
 * the budget is a deadline, not a verdict, and the commit gate owns the full answer. The promise
 * settles on the child's own close so no killed process is ever left behind, with the KILL timer as
 * the backstop for a tree that ignores both signals.
 */
function runLintChanged({ root, lintChanged, absFile, env, spawnImpl, timeoutMs, killGraceMs, platform = process.platform, killTree: killTreeSeam = killTree, setTimer = setTimeout, clearTimer = clearTimeout }) {
  return new Promise((resolve) => {
    const args = [lintChanged, '--files', absFile, '--base', 'HEAD', '--budget-ms', String(LINT_BUDGET_MS)];
    let child;
    try {
      child = spawnImpl(process.execPath, args, {
        cwd: root,
        env,
        shell: false,
        ...attachedGroupOptions({ platform }),
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch {
      /* expected: a spawn that refuses synchronously (EMFILE, a bad execPath) has nothing to report;
         the commit gate still runs the chain */
      resolve(0);
      return;
    }
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let killTimer = null;
    const settle = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimer(timer);
      if (killTimer) clearTimer(killTimer);
      resolve(code);
    };
    /* deadline-exempt: the spawned lint's own hard deadline -- the installed hook timeout (600 s) is what bounds this process, and the KILL grace below is the backstop for a tree that ignores TERM */
    timer = setTimer(() => {
      timedOut = true;
      killTreeSeam(child.pid, { signal: 'SIGTERM', platform });
      /* deadline-exempt: the grace a just-SIGTERMed tree gets before it is SIGKILLed, not a scheduling deadline */
      killTimer = setTimer(() => {
        killTreeSeam(child.pid, { signal: 'SIGKILL', platform });
        settle(0);
      }, Math.max(1, killGraceMs));
    }, Math.max(1, timeoutMs));
    child.stdout?.on('data', () => { /* the report is on stderr; lint-changed's stdout is its --json channel */ });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', () => settle(0));
    child.on('close', (code) => {
      if (timedOut) return settle(0); // a killed run says nothing
      if (code === 2) process.stderr.write(stderr);
      settle(code === 2 ? 2 : 0);
    });
  });
}

// ─── the hook ──────────────────────────────────────────────────────────────────────────────────

/**
 * The hook entry point. Exit codes: 2 = lint-changed reported violations this edit introduced (its
 * report went to stderr as the wake text); 0 = nothing to say. Never throws. Every dependency of the
 * decision is injectable so the tests never spawn the real lint and never wait out the real bounds:
 * `setTimer`/`clearTimer` (default the global timers) let a test reach the deadline without a clock.
 */
async function main({
  stdinText,
  env = process.env,
  spawnImpl = spawn,
  timeoutMs = SPAWN_TIMEOUT_MS,
  killGraceMs = KILL_GRACE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  try {
    return await watch({ stdinText, env, spawnImpl, timeoutMs, killGraceMs, setTimer, clearTimer });
  } catch (error) {
    const code = error && error.code ? error.code : (error && error.message ? error.message : 'unknown');
    process.stderr.write(`[lint-watch] error: ${code}\n`);
    return 0;
  }
}

async function watch({ stdinText, env, spawnImpl, timeoutMs, killGraceMs, setTimer, clearTimer }) {
  let payload;
  try {
    payload = JSON.parse(stdinText || '');
  } catch {
    /* expected: a payload that is not JSON names no edited file, so there is nothing to check and
       nothing to say; an error line here would fire on every malformed invocation */
    return 0;
  }
  const file = editedFileFromHook(payload);
  if (!file) return 0; // No edited file, so NO fs access and NO spawn at all
  if (!flagEnabled(env)) return 0; // CTM_LINT_WATCH=0

  const absFile = path.resolve(file);
  const root = await findRepoRoot(path.dirname(absFile));
  if (!root) return 0; // outside any repository: no chain to select from
  const lintChanged = await findLintChanged(root);
  if (!lintChanged) return 0; // a repository without the edit-time lint is a silent no-op

  return runLintChanged({ root, lintChanged, absFile, env, spawnImpl, timeoutMs, killGraceMs, setTimer, clearTimer });
}

module.exports = {
  main,
  editedFileFromHook,
  findRepoRoot,
  flagEnabled,
  killTree,
  runLintChanged,
  findLintChanged,
  LINT_CHANGED_NAME,
  LINT_BUDGET_MS,
  SPAWN_TIMEOUT_MS,
  KILL_GRACE_MS,
  HOOK_TIMEOUT_S,
};
