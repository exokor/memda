'use strict';
// The git plumbing the landing queue is built on. Zero runtime deps.
//
// Three hard rules this module exists to enforce:
//
//  1. Every git child runs with `--no-optional-locks`: a `git status`-style
//     probe must never leave `index.lock` in a session worktree.
//  2. Every git child env is `process.env` MINUS the GIT_* list (same seven names as
//     tools/git-test-env.js; the two lists are asserted equal by
//     tests/landing-git-primitives.test.js). The failure: a leaked GIT_DIR made a
//     gate/test process operate on the wrong repository and wipe real refs.
//  3. Nothing here writes into a session worktree. The train commit is built from
//     `merge-tree`/`commit-tree` objects only; the one exception is `snapshotCommit`, which
//     uses a TEMP INDEX outside the worktree so the real index (and its lock) is untouched.
//
// This file is the lowest-level module of lib/landing/ (no local requires), so it also hosts
// the shared typed-error helper `landingError` used by state.js/lease.js/config.js — that
// keeps the directory to the four files it owns instead of adding a fifth just for 5 lines.
//
// Error contract: every throw is an Error with `.code` set to a typed string
// (`git_failed`, `cas_lost`, `target_dirty`, ...), per the module's exit-code/typed-error contract.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
// `binScript` resolves the repo's own `tools/node-bin.sh` (or its OSS `tools/` spelling) by PROBE,
// never by a hand-counted depth, so the pinned-runtime lookup below survives the tools→oss export.
// @memda/shared is dependency-free (node builtins only), so this keeps git.js's "no local requires".
const { binScript } = require('@memda/shared/repo-root.js');

const MAX_BUFFER = 64 * 1024 * 1024;

// tools/git-test-env.js: GIT_CONTEXT_ENV_KEYS. Copied (not required: lib/ must not depend on
// bin/, whose files are pinned by tools/test-broker-protocol.manifest.json); a unit test
// asserts the two arrays stay equal so drift is caught.
const SCRUBBED_ENV = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// Git's own refusal wording when a fast-forward would clobber local state.
const OVERWRITE_HEADERS = [
  'error: Your local changes to the following files would be overwritten by merge:',
  'error: The following untracked working tree files would be overwritten by merge:',
];

function landingError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

// process.env minus the GIT_* list, plus `extra`. `extra` is applied AFTER the scrub, which
// is what lets snapshotCommit pass GIT_INDEX_FILE=<tmp> on purpose.
//
// The runner's OWN node directory is on every child's PATH. A runner
// relaunched as a systemd unit (tools/durable-job.js) named node by absolute path, so land.js ran, but
// the unit's PATH had no node directory and every `/bin/sh -c "node bin/…"` refresh/gate child exited
// 127 — one batch failed 8 of 9 members with refresh_failed. The queue's children run on the node the
// runner runs on; a PATH that already names that directory is left exactly as it was, and an
// explicit `extra.PATH` still wins.
//
// Another failure: a runner launched on a node BELOW this repo's pin
// (`/usr/bin/node`, v18/ABI 109) put its own directory first, so the base rerun's bare
// `/bin/sh -c "node bin/run-test-suite.js …"` resolved to that v18 and `tools/lib-engines-preflight.js`
// refused every sqlite-touching test — a whole phase then read as red/gate_failed. The gate phases do
// not have this problem because tools/test-gate.sh PREPENDS the pinned runtime's directory
// (`dirname "$(bash tools/node-bin.sh)"`). We do the same here: the pinned runtime comes FIRST, the
// runner's own directory is kept after it (so a runner whose pin cannot be resolved is unchanged, and
// the 127 fix still holds). Resolution is memoized — one `node-bin.sh` exec per process.
let _pinnedNodeDir;
function pinnedNodeDir() {
  if (_pinnedNodeDir !== undefined) return _pinnedNodeDir;
  _pinnedNodeDir = null;
  try {
    // Executed through its OWN `#!/bin/bash` shebang (execve), exactly like tools/durable-job.js and
    // packages/ctm/bin/delegate-external-proof.js, so this file carries no POSIX-shell literal.
    const script = binScript('node-bin.sh', __dirname);
    const res = spawnSync(script, [], { encoding: 'utf8', timeout: 15000 });
    const resolved = res && !res.error && res.status === 0 ? String(res.stdout || '').trim() : '';
    if (resolved && path.isAbsolute(resolved)) _pinnedNodeDir = path.dirname(resolved);
  } catch {
    /* expected: no pinned runtime can be resolved from this tree; the runner's own directory stands */
  }
  return _pinnedNodeDir;
}

// The node directories to guarantee on a child's PATH, pinned runtime FIRST, in the fixed order the
// gate itself uses. `pinnedDir`/`runnerDir` are injectable so a unit test can pin the ordering
// without spawning node-bin.sh or a real runner.
function withRunnerNode(pathValue, { pinnedDir = pinnedNodeDir(), runnerDir = path.dirname(process.execPath) } = {}) {
  const parts = typeof pathValue === 'string' ? pathValue.split(path.delimiter).filter(Boolean) : [];
  // No distinct pin (unresolvable, or the runner already IS the pin): the historical contract, byte
  // for byte — a PATH that already names the runner's directory is left exactly as it was.
  if (!pinnedDir || pinnedDir === runnerDir) {
    return parts.includes(runnerDir) ? pathValue : [runnerDir, ...parts].join(path.delimiter);
  }
  // A pinned runtime distinct from the runner's own: it must win `command -v node`, so it is FIRST,
  // the runner's directory is kept right after it (the 127 fix), and neither is duplicated
  // wherever it already sat in the inherited PATH.
  const rest = parts.filter((dir) => dir !== pinnedDir && dir !== runnerDir);
  return [pinnedDir, runnerDir, ...rest].join(path.delimiter);
}

function childEnv(extra, opts) {
  const env = { ...process.env };
  for (const key of SCRUBBED_ENV) delete env[key];
  env.PATH = withRunnerNode(env.PATH, opts);
  if (extra) Object.assign(env, extra);
  return env;
}

// Raw spawn: never throws on a non-zero exit (the wrappers below need to inspect it).
function runGitRaw(cwd, args, opts = {}) {
  const res = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd,
    env: childEnv(opts.env),
    encoding: 'utf8',
    maxBuffer: opts.maxBuffer || MAX_BUFFER,
    input: opts.input === undefined ? undefined : opts.input,
  });
  if (res.error) {
    throw landingError('git_failed', `git ${args.join(' ')}: ${res.error.message}`, { args, cwd, cause: res.error });
  }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function gitFailed(cwd, args, res) {
  const detail = String(res.stderr || res.stdout || '').trim();
  return landingError('git_failed', `git ${args.join(' ')} exited ${res.status}${detail ? `: ${detail}` : ''}`, {
    args, cwd, status: res.status, stderr: res.stderr, stdout: res.stdout,
  });
}

// Sync `git` that throws `git_failed` on any non-zero exit and returns stdout.
function git(cwd, args, opts = {}) {
  const res = runGitRaw(cwd, args, opts);
  if (res.status !== 0) throw gitFailed(cwd, args, res);
  return res.stdout;
}

// --- read-only helpers ---------------------------------------------------------------------

function revParseOrNull(cwd, rev, opts = {}) {
  const res = runGitRaw(cwd, ['rev-parse', '--verify', '--quiet', rev], opts);
  if (res.status !== 0) return null;
  const value = res.stdout.trim();
  return value || null;
}

function revParse(cwd, rev, opts = {}) {
  const value = revParseOrNull(cwd, rev, opts);
  if (value === null) {
    throw landingError('git_failed', `cannot resolve revision ${JSON.stringify(rev)} in ${cwd}`, { rev, cwd });
  }
  return value;
}

// The commit's TREE oid, or null when git cannot name the commit. This is the ONE tree reader in the
// landing tree: `proof.js` re-exports it as `treeOf`, and `provenance.js`'s tree-equality
// arm calls it, so the `rev-parse <commit>^{tree}` spelling exists exactly once.
//
// Why it lives here rather than in proof.js: `proof.js` requires `./queue`, and `queue` loads
// `queue/parts/02-main-red.js`, which requires `provenance.js` — so a static `require('./proof')` from
// provenance would close a four-module require cycle that `tools/dependency-lint.js` fails (baseline
// `cycles: 0`). `git.js` is the lowest leaf of the directory (no local requires), so hosting the probe
// here is what lets both readers share it without a cycle.
function treeOf(cwd, commit, opts = {}) {
  const value = revParseOrNull(cwd, `${commit}^{tree}`, opts);
  return value && OID_RE.test(value) ? value : null;
}

// The branch HEAD is ON, or null when HEAD is detached. Deliberately NOT `rev-parse --abbrev-ref
// HEAD`: that is a rev-resolution (a whole option string is one argv element here, so
// `revParse(cwd, '--abbrev-ref HEAD')` can only ever fail) and it answers the literal `HEAD` when
// detached — a value a caller would then merge. `git symbolic-ref -q --short HEAD` is the plumbing
// form: exit 0 prints the short name, exit 1 means "not a symbolic ref" (detached — git-symbolic-ref's
// own contract), and anything else (128 outside a repository) stays a typed `git_failed`.
function currentBranch(cwd, opts = {}) {
  const args = ['symbolic-ref', '-q', '--short', 'HEAD'];
  const res = runGitRaw(cwd, args, opts);
  if (res.status === 0) return res.stdout.trim() || null;
  if (res.status === 1) return null; // detached HEAD (git-symbolic-ref: exit 1 = not a symbolic ref)
  throw gitFailed(cwd, args, res);
}

// Absolute path of the repository's common git dir (shared by every worktree of the repo).
// Memoized per resolved cwd: it cannot change while this process runs, and every state path
// (state.landingDir) and every radar cache read goes through it -- un-memoized, a plain
// `land status` on a repo with many worktrees spent a large share of its run on this one rev-parse.
// Only successes are kept, so a cwd that is not a repo yet still fails every time.
const COMMON_DIR_CACHE = new Map();
function commonDir(cwd) {
  const key = path.resolve(cwd);
  let value = COMMON_DIR_CACHE.get(key);
  if (value === undefined) {
    value = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    COMMON_DIR_CACHE.set(key, value);
  }
  return value;
}

// The repository's MAIN worktree — the first `worktree <path>` entry of `git worktree list
// --porcelain`, i.e. the checkout the common dir's HEAD and index belong to (never a linked one).
//
// The landing runner is anchored here rather than to the cwd it was started from. A runner started by
// `land submit` inherits the SUBMITTER's directory, which is usually a linked worktree (e.g. one
// created with `git worktree add`); removing that directory while the runner is still draining makes every
// policy read through `ctx.cwd` throw ENOENT (`loadTargetLandingConfig` for the auto-publish,
// `batchConfigOf` for batching, `targetTipOf` for holds) — main diverged from
// origin after every landing because the auto-publish was silently skipped.
//
// Falls back to `cwd` unchanged when the list cannot be read (a missing directory, not a repository)
// or names a path that is gone, so a caller outside a repo — or in one being torn down — keeps
// exactly the behaviour it had before this helper existed.
function mainWorktreeOf(cwd) {
  let stdout;
  try {
    stdout = runGitRaw(cwd, ['worktree', 'list', '--porcelain']).stdout;
  } catch (error) {
    /* expected: `cwd` is gone or is not a repository — the caller keeps its own cwd */
    return cwd;
  }
  const first = String(stdout || '').split('\n').find((line) => line.startsWith('worktree '));
  if (!first) return cwd;
  const dir = first.slice('worktree '.length).trim();
  if (!dir) return cwd;
  // "The path exists" is asked of git, not of the filesystem: `-C <gone dir>` fails (128) exactly like
  // `-C <dir that is not a repository>`, and the answer costs no new synchronous fs call in this file.
  return runGitRaw(cwd, ['-C', dir, 'rev-parse', '--git-dir']).status === 0 ? dir : cwd;
}

// Absolute path of the git dir for THIS worktree (`.git/worktrees/<n>` for a linked one).
function gitDir(cwd) {
  return git(cwd, ['rev-parse', '--path-format=absolute', '--git-dir']).trim();
}

function isAncestor(cwd, ancestor, descendant, opts = {}) {
  const res = runGitRaw(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], opts);
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  throw gitFailed(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], res);
}

// The patch-id equivalence probe — lifted from lib/oneoff/disposition.js:46-66,
// which asked the same question for worktree archiving. That copy should be re-pointed here too, so this
// stays the ONE implementation; the re-point is BLOCKED on a reviewed `cliOnlyModules.requirers` row in
// lib/main-thread-lint-exemptions.json (a write this session was denied), and until then
// disposition.js keeps its own byte-identical loop.
//
// `git cherry <upstream> <head>` prints one line per commit reachable from <head> but NOT from
// <upstream>, prefixed `+` (no patch-equivalent commit upstream) or `-` (a patch-equivalent commit
// already exists upstream). This returns the set of `<head>` commits marked `-`.
//
// Two properties the caller depends on:
//   * merge commits are NEVER listed by `git cherry`, so a merge tip can never be reported
//     equivalent on this (weak) evidence — the honest "no proof" the prober needs, not a fabricated
//     landing.
//   * a git failure ("the object is gone", "not a repository") returns null, distinct from an empty
//     Set: "could not read" and "read it, nothing matches" are different answers.
//
// The comparison is patch-id-based (whitespace and line numbers ignored), so it is WEAK on this
// repository: the oss history rewrite defeats it. A miss here is the expected outcome, never a bug.
function cherryEquivalent(cwd, upstream, head, opts = {}) {
  const args = ['cherry', upstream, head];
  const res = runGitRaw(cwd, args, opts);
  if (res.status !== 0) return null;
  return parseCherryMarks(res.stdout).equivalent;
}

// THE `git cherry` output parser — the single implementation of that format. It returns BOTH
// halves rather than one because the two `git cherry` readers sit on opposite sides of it: the prober's
// patch-id arm wants the `-` (patch-equivalent) set, and `lib/oneoff/disposition.js` wants the `+`
// (unique-to-the-branch) set for its archive decision — so the split has to be here rather than at
// either call site. `lib/oneoff/disposition.js` still runs its own copy of this loop (the re-point is
// blocked on the reviewed requirers row named above); this is the half neither of them forks.
//
// Insertion order is the file order of `git cherry`'s output, so a caller that iterates gets a stable
// list. A line that is neither `+` nor `-` (git's blank trailing line, or an unexpected shape) is
// skipped: this parses, it does not validate.
function parseCherryMarks(stdout) {
  const equivalent = new Set();
  const unique = new Set();
  for (const line of String(stdout || '').split('\n')) {
    const mark = line[0];
    if (mark !== '-' && mark !== '+') continue;
    const sha = line.slice(1).trim().split(/\s+/)[0] || '';
    if (!sha) continue;
    (mark === '-' ? equivalent : unique).add(sha);
  }
  return { equivalent, unique };
}

function isGitRepo(cwd) {
  const res = runGitRaw(cwd, ['rev-parse', '--git-dir']);
  return res.status === 0;
}

// Absolute, symlink-resolved path of the worktree root (the directory the queue's `.ctm.json`
// may live in — a worktree's own root, not the common dir). Outside a repository there is no
// toplevel, and that is a typed refusal rather than a silent fallback.
function toplevel(cwd) {
  const res = runGitRaw(cwd, ['rev-parse', '--show-toplevel']);
  if (res.status !== 0) {
    throw landingError('not_a_repo', `not inside a git repository: ${cwd}`, {
      cwd, status: res.status, stderr: String(res.stderr || '').trim(),
    });
  }
  const top = res.stdout.trim();
  if (!top) {
    throw landingError('not_a_repo', `git reported no toplevel for ${cwd}`, { cwd, status: res.status });
  }
  return fs.realpathSync(top);
}

// --- worktree-free train commit -------------------------------------------------------

// git's external-merge-driver path (`ll-merge.c`, `ll_ext_merge`) writes its three inputs -- %O,
// %A and %B -- as RELATIVE `.merge_file_XXXXXX` names and unlinks them only after the driver
// returns. Relative means "in the git process's cwd", and git chdir's to the WORKTREE TOPLEVEL
// before it forks the driver, so a `merge-tree` (or `merge`) started in a worktree whose git is
// killed while the driver runs leaves all three files in that worktree's root. Only the driver path
// creates them: a plain textual merge runs in-process and leaves nothing (verified in
// tests-integration/landing-git-primitives.test.js).
//
// So every landing `merge-tree` runs with cwd = a per-call scratch directory, never a worktree, with
// the repository named through `--git-dir`. A killed git can then only litter os.tmpdir().
//
// The repository is named with `--git-dir=<common dir>`; the merge DRIVER (`merge.<name>.driver`) is
// registered in the repo config, which is read from that git dir. The `.gitattributes` files that
// SELECT a driver are per-directory working-tree files, and a scratch cwd has no directory chain up
// into the worktree, so the worktree's own top-level `.gitattributes` is passed as the attributes
// file (`core.attributesFile`), which keeps the drivers this repository relies on in play. Attribute
// precedence is preserved: `<GIT_DIR>/info/attributes` still outranks it.
const MERGE_SCRATCH_PREFIX = 'ctm-landing-merge-tree-';

// Absolutely-resolved top-level `.gitattributes` of `cwd`'s worktree, or null. Memoized per
// resolved cwd like COMMON_DIR_CACHE: it costs one `rev-parse` per distinct worktree, not per
// merge-tree (a radar sweep spawns one merge-tree per pair).
const ATTRIBUTES_FILE_CACHE = new Map();
function worktreeAttributesFile(cwd) {
  const key = path.resolve(cwd);
  let value = ATTRIBUTES_FILE_CACHE.get(key);
  if (value === undefined) {
    value = null;
    const res = runGitRaw(cwd, ['rev-parse', '--show-toplevel']);
    if (res.status === 0) {
      const top = res.stdout.trim();
      // A bare repository (or an unreadable one) has no toplevel and therefore no attributes file. The
      // file is named without probing for it: git tolerates a missing core.attributesFile (verified
      // against git 2.52), and a stat here would be one more sync fs call on the main thread.
      if (top) value = path.join(top, '.gitattributes');
    }
    ATTRIBUTES_FILE_CACHE.set(key, value);
  }
  return value;
}

// The scratch-cwd plan for ONE `merge-tree` run: `{ cwd, args, close() }`.
//   * `cwd`  -- a fresh directory under os.tmpdir() (see the block comment above): never a
//               worktree, so a git killed mid-driver can only litter os.tmpdir().
//   * `args` -- the repository plumbing (`--git-dir=<common dir>`, plus the worktree's
//               top-level `.gitattributes` as `core.attributesFile`) that makes the repository
//               and its merge drivers readable from that scratch cwd.
//   * `close()` -- removes the scratch directory; idempotent.
// A caller runs `git merge-tree <plan.args> …` with `cwd: plan.cwd`, then calls `plan.close()`.
// CTM-runtime spawns (lib/worktree-git-observation.js, lib/worktree-divergence.js) share this
// with mergeTree() so there is one spelling of "where a merge-tree runs and what it is told".
// `known` lets a caller that already holds the repository facts hand them over: the worktree
// observation learns the common dir and the toplevel from its single identity spawn (that
// module spawns nothing itself), so with both present this helper runs no git at all.
function openMergeTreeScratch(cwd, known = {}) {
  const attributes = known.toplevel ? path.join(known.toplevel, '.gitattributes') : worktreeAttributesFile(cwd);
  const args = [`--git-dir=${known.commonDir || commonDir(cwd)}`];
  if (attributes) args.push('-c', `core.attributesFile=${attributes}`);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), MERGE_SCRATCH_PREFIX));
  let closed = false;
  return {
    cwd: scratch,
    args,
    close() {
      if (closed) return;
      closed = true;
      fs.rmSync(scratch, { recursive: true, force: true });
    },
  };
}

// `git merge-tree --write-tree --name-only <base> <tip>`.
//   exit 0 -> { tree, conflicts: [] }
//   exit 1 -> { tree, conflicts: [paths...] } (first line is the tree oid, then the conflicted
//             paths up to the first blank line, then git's informational block)
//   other  -> throw git_failed
// A merge driver is free to print to stdout, so the tree oid is located by shape rather than by
// assuming it is line 1.
function mergeTree(cwd, base, tip, opts = {}) {
  const args = ['merge-tree', '--write-tree', '--name-only', base, tip];
  const scratch = openMergeTreeScratch(cwd);
  let res;
  try {
    res = runGitRaw(scratch.cwd, [...scratch.args, ...args], opts);
  } finally {
    // Removed even when the parse below throws; a leftover scratch directory under os.tmpdir() is
    // harmless, but there is no reason to accumulate one per merge-tree.
    scratch.close();
  }
  if (res.status !== 0 && res.status !== 1) throw gitFailed(cwd, args, res);
  const lines = res.stdout.split('\n').map((line) => line.replace(/\r$/, ''));
  let index = 0;
  while (index < lines.length && !OID_RE.test(lines[index].trim())) index += 1;
  if (index >= lines.length) {
    throw landingError('git_failed', `git merge-tree produced no tree oid for ${base}..${tip}`, {
      base, tip, cwd, status: res.status, stdout: res.stdout,
    });
  }
  const tree = lines[index].trim();
  const conflicts = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    if (lines[i] === '') break;
    conflicts.push(lines[i]);
  }
  return { tree, conflicts };
}

function commitTree(cwd, tree, parents = [], message = '', opts = {}) {
  const args = ['commit-tree', tree];
  for (const parent of parents) args.push('-p', parent);
  args.push('-m', message);
  return git(cwd, args, opts).trim();
}

// --- Landing the train ----------------------------------------------------------------

// `git update-ref <ref> <new> <old>` is a compare-and-swap. On failure the
// ref is re-read: only a genuinely different current value is `cas_lost`; anything else is a
// real git failure.
function casUpdateRef(cwd, ref, newSha, oldSha, opts = {}) {
  const args = ['update-ref', ref, newSha, oldSha];
  const res = runGitRaw(cwd, args, opts);
  if (res.status === 0) return true;
  const current = revParseOrNull(cwd, ref);
  if (current !== oldSha) {
    throw landingError('cas_lost', `ref ${ref} is at ${current || '(absent)'}, expected ${oldSha}`, {
      ref, expected: oldSha, current, cwd, stderr: res.stderr,
    });
  }
  throw gitFailed(cwd, args, res);
}

// Paths git lists under an "…would be overwritten" header (tab-indented, one per line).
function parseOverwritePaths(stderr) {
  const lines = String(stderr || '').split('\n');
  const paths = [];
  let collecting = false;
  for (const line of lines) {
    if (!collecting) {
      if (OVERWRITE_HEADERS.includes(line.trim())) collecting = true;
      continue;
    }
    if (!line.startsWith('\t')) break;
    let rel = line.slice(1).trim();
    if (rel.startsWith('"') && rel.endsWith('"') && rel.length > 1) rel = rel.slice(1, -1);
    if (rel) paths.push(rel);
  }
  return paths;
}

// `git diff --name-status -z` records are `STATUS\0path\0` (NUL replaces the TAB separator).
// `--no-renames` keeps every record two fields wide, so the pairing below is exact.
function parseNameStatusZ(stdout) {
  const parts = String(stdout || '').split('\0');
  const entries = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const rel = parts[i + 1];
    if (!status || !rel) continue;
    entries.push({ status: status[0], path: rel });
  }
  return entries;
}

// Paths joined for `--pathspec-from-file=- --pathspec-file-nul`: NUL-separated so a path containing
// whitespace, a quote or a newline round-trips exactly, and no argv limit applies.
function nulPaths(paths) {
  return `${paths.join('\0')}\0`;
}

// Which of `candidates` the INDEX currently tracks. A refused `git merge --ff-only` that got
// as far as the ref update has already staged the whole fast-forward, so a candidate the ff added is in
// the index; one a plain non-fast-forward refusal (which never touches the index) merely named is not,
// and must be left alone — restoring it would delete a user's own untracked file. (`git diff` takes no
// `--pathspec-from-file`, so the filter runs over the whole index and is intersected here: the added
// set is bounded by the diff, and a large index only costs one line of stdout per staged addition.)
function stagedAddedPaths(worktree, preHead, candidates, opts) {
  if (!candidates.length) return [];
  const res = runGitRaw(worktree, ['diff', '--name-status', '-z', '--cached', '--diff-filter=A', preHead], opts);
  if (res.status !== 0) {
    throw landingError('target_rollback_failed', `cannot read the index in ${worktree} while rolling back a refused fast-forward`, {
      worktree, preHead, status: res.status, stderr: String(res.stderr || '').trim(), paths: candidates.slice(0, 20),
    });
  }
  const staged = new Set(parseNameStatusZ(res.stdout).map((entry) => entry.path));
  return candidates.filter((rel) => staged.has(rel));
}

// Best-effort removal of directories an aborted ff emptied. `rmdirSync` (never `{recursive:true}`) is
// what makes "never delete a non-empty directory" structural: an ancestor that still holds anything —
// tracked or not — makes rmdir fail ENOTEMPTY and the walk stops there.
function pruneEmptyAncestors(worktree, relPath) {
  let dir = path.dirname(relPath);
  while (dir && dir !== '.' && dir !== '/') {
    try {
      fs.rmdirSync(path.join(worktree, dir));
    } catch (error) {
      /* expected: ENOENT (already gone) or ENOTEMPTY (a real directory with content) — the walk stops */
      return;
    }
    dir = path.dirname(dir);
  }
}

// `git merge --ff-only` writes the INDEX and WORKTREE before it moves the ref, so a refusal
// that comes from anything other than git's own overlap check (a `reference-transaction` hook aborting
// the ref update, say) leaves the whole fast-forward staged in a checkout that is now dirty — and a
// dirty target then silently downgrades every land-first admission to gate-first.
//
// This restores EXACTLY what the attempt touched, back to `preHead`, and nothing else: paths present at
// the pre-call HEAD are checked out from it (index + worktree), paths the attempt ADDED are unstaged and
// deleted, but only the ones the index actually picked up. Unrelated staged work and unrelated dirt are
// untouched — which is why `reset --hard`/`read-tree --reset` are wrong here. Returns the count of paths
// restored (for the caller to stamp on the error); throws `target_rollback_failed` when it cannot.
function rollbackFastForwardAttempt(worktree, preHead, sha, opts = {}) {
  const diff = runGitRaw(worktree, ['diff', '--name-status', '-z', '--no-renames', preHead, sha], opts);
  if (diff.status !== 0) {
    throw landingError('target_rollback_failed', `cannot compute the paths a refused fast-forward to ${sha} touched in ${worktree}`, {
      worktree, preHead, sha, status: diff.status, stderr: String(diff.stderr || '').trim(),
    });
  }
  const restore = [];
  const added = [];
  for (const entry of parseNameStatusZ(diff.stdout)) {
    if (entry.status === 'A') added.push(entry.path);
    else restore.push(entry.path);
  }
  let rolledBack = 0;
  if (restore.length) {
    const res = runGitRaw(worktree, ['checkout', preHead, '--pathspec-from-file=-', '--pathspec-file-nul'], { ...opts, input: nulPaths(restore) });
    if (res.status !== 0) {
      throw landingError('target_rollback_failed', `cannot restore ${restore.length} path(s) to ${preHead} in ${worktree}: ${String(res.stderr || '').trim()}`, {
        worktree, preHead, sha, paths: restore.slice(0, 20), status: res.status, stderr: String(res.stderr || '').trim(),
      });
    }
    rolledBack += restore.length;
  }
  const staged = stagedAddedPaths(worktree, preHead, added, opts);
  if (staged.length) {
    const res = runGitRaw(worktree, ['rm', '--cached', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { ...opts, input: nulPaths(staged) });
    if (res.status !== 0) {
      throw landingError('target_rollback_failed', `cannot unstage ${staged.length} file(s) a refused fast-forward added in ${worktree}: ${String(res.stderr || '').trim()}`, {
        worktree, preHead, sha, paths: staged.slice(0, 20), status: res.status, stderr: String(res.stderr || '').trim(),
      });
    }
    const root = path.resolve(worktree);
    for (const rel of staged) {
      const target = path.resolve(root, rel);
      if (target !== root && !target.startsWith(`${root}${path.sep}`)) continue; // never escape the worktree
      try {
        fs.rmSync(target, { force: true });
      } catch (error) {
        /* expected: ENOENT (git never wrote it) or a directory in the way — the file is gone either way */
      }
      pruneEmptyAncestors(worktree, rel);
    }
    rolledBack += staged.length;
  }
  return rolledBack;
}

// `git -C <worktree> merge --ff-only <sha>`: unrelated dirt is tolerated,
// an overlapping dirty file refuses WITHOUT modifying the worktree -> `target_dirty` + .paths. Any
// OTHER refusal (a hook aborting the ref update after git wrote the index/worktree) is rolled back to
// the pre-call HEAD before the error is thrown, so a refused move never leaves the checkout dirty.
function ffCheckedOut(worktree, sha, opts = {}) {
  const args = ['merge', '--ff-only', sha];
  const preHead = revParseOrNull(worktree, 'HEAD', opts);
  const res = runGitRaw(worktree, args, opts);
  if (res.status === 0) return { sha: revParseOrNull(worktree, 'HEAD', opts), stdout: res.stdout };
  const paths = parseOverwritePaths(res.stderr);
  if (paths.length) {
    throw landingError('target_dirty', `fast-forward into ${worktree} would overwrite local changes: ${paths.join(', ')}`, {
      paths, sha, worktree, stderr: res.stderr,
    });
  }
  const error = gitFailed(worktree, args, res);
  // Only when the ref did not move: a moved ref means the merge is no longer the whole story, and
  // unwinding a successful move is not this function's job.
  if (preHead && revParseOrNull(worktree, 'HEAD', opts) === preHead) {
    error.rolledBack = rollbackFastForwardAttempt(worktree, preHead, sha, opts);
  }
  throw error;
}

// The radar snapshots a dirty worktree on EVERY sweep, so the snapshot commit must be a
// pure function of (HEAD, content) — otherwise the pair cache key (`<snapshotSha>-<otherSha>.json`)
// would change on every run and never hit. With `deterministic: true` the identity and both dates are
// fixed (the date is HEAD's own committer date), so the commit object bytes — and therefore the sha —
// depend only on the tree, the parent and this message.
const SNAPSHOT_MESSAGE = 'land radar snapshot';
const SNAPSHOT_IDENTITY = Object.freeze({ name: 'ctm-landing-radar', email: 'radar@example.invalid' });

// Fixed author/committer identity + HEAD's committer date, as GIT_* env for commit-tree (which
// otherwise requires a configured identity it must not depend on).
function snapshotIdentityEnv(worktree, head) {
  const env = {
    GIT_AUTHOR_NAME: SNAPSHOT_IDENTITY.name,
    GIT_AUTHOR_EMAIL: SNAPSHOT_IDENTITY.email,
    GIT_COMMITTER_NAME: SNAPSHOT_IDENTITY.name,
    GIT_COMMITTER_EMAIL: SNAPSHOT_IDENTITY.email,
  };
  const res = runGitRaw(worktree, ['show', '-s', '--format=%cI', head]);
  const date = res.status === 0 ? res.stdout.trim() : '';
  // No date means the commit could not be read, which cannot happen for a resolved HEAD; leaving the
  // dates unset then makes the commit non-deterministic rather than silently wrong-dated.
  if (date) {
    env.GIT_AUTHOR_DATE = date;
    env.GIT_COMMITTER_DATE = date;
  }
  return env;
}

// Snapshot commit of a worktree's CURRENT state (tracked edits + untracked-not-ignored files),
// built through a temp index so the real index is never touched and no `index.lock` appears in
// the worktree (observed at 0.186 s on a 10k-file repo).
//
// `opts.deterministic` additionally pins the identity, the dates and the message, so the same
// HEAD and the same content always produce the same sha. Absent, behaviour is unchanged.
function snapshotCommit(worktree, opts = {}) {
  const head = revParseOrNull(worktree, 'HEAD');
  if (!head) {
    throw landingError('git_failed', `snapshotCommit: ${worktree} has no HEAD commit`, { cwd: worktree });
  }
  const tmpIndex = path.join(os.tmpdir(), `ctm-landing-index-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  if (opts.deterministic) Object.assign(env, snapshotIdentityEnv(worktree, head));
  try {
    const realIndex = git(worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim();
    let seeded = false;
    try {
      fs.copyFileSync(realIndex, tmpIndex);
      seeded = true;
    } catch (error) {
      /* expected: no index file yet (fresh/odd worktree) -> seed the temp index from HEAD instead */
    }
    if (!seeded) git(worktree, ['read-tree', head], { env });
    git(worktree, ['add', '-A'], { env });
    const tree = git(worktree, ['write-tree'], { env }).trim();
    const message = opts.message || (opts.deterministic ? SNAPSHOT_MESSAGE : `snapshot ${new Date().toISOString()}`);
    return commitTree(worktree, tree, [head], message, { env });
  } finally {
    for (const file of [tmpIndex, `${tmpIndex}.lock`]) {
      try {
        fs.rmSync(file, { force: true });
      } catch (error) {
        /* expected: temp index cleanup is best-effort; a leftover file under os.tmpdir() never
           affects the repo (the real index and its lock are untouched by construction) */
      }
    }
  }
}

module.exports = {
  SCRUBBED_ENV,
  MAX_BUFFER,
  SNAPSHOT_MESSAGE,
  SNAPSHOT_IDENTITY,
  landingError,
  childEnv,
  withRunnerNode,
  pinnedNodeDir,
  runGitRaw,
  git,
  gitFailed,
  revParse,
  revParseOrNull,
  treeOf,
  currentBranch,
  commonDir,
  mainWorktreeOf,
  gitDir,
  isAncestor,
  cherryEquivalent,
  parseCherryMarks,
  isGitRepo,
  toplevel,
  openMergeTreeScratch,
  mergeTree,
  commitTree,
  casUpdateRef,
  ffCheckedOut,
  rollbackFastForwardAttempt,
  parseNameStatusZ,
  parseOverwritePaths,
  snapshotCommit,
};
