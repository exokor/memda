#!/usr/bin/env node
'use strict';

// Reclaim the orphaned `precommit-staged.*` snapshot worktrees that
// tools/pre-commit-hook.sh leaves behind when it is killed before its EXIT trap runs, AND the orphaned
// `precommit-base.*` base-rerun worktrees tools/lib-precommit-base-rerun.js leaves behind the same way.
//
// WHY THIS EXISTS. The hook materializes the staged index as a
// locked, detached worktree `$ROOT/.worktrees/precommit-staged.XXXXXX` (`git worktree add --detach
// --lock --reason "pre-commit gate pid $$"`), and its ONLY cleanup is `cleanup_staged_tmp`, an EXIT
// trap. When the hook is SIGKILLed before the trap runs or finishes, orphans pile up in three shapes:
//   - a full tree left behind -- the hook was SIGKILLed (a CTM restart, tools/bounded.js's SIGTERM
//     followed 1 s later by SIGKILL, a session teardown) before the trap ran or finished;
//   - a tree that lost its `.git` file while thousands of files remained -- the trap started
//     `git worktree remove` / `rm -rf` on a 12k-17k file tree and was SIGKILLed partway, which left
//     a directory `git worktree remove` then refuses ("validation failed ... .git does not exist");
//   - a directory that had gone entirely but stayed REGISTERED AND LOCKED, so `git worktree prune`
//     never dropped it (prune skips a locked worktree).
// Removing any of them needs `--force --force`, and an entry left locked is unreclaimable by the
// ordinary repair tool.
//
// The SECOND kind is the same failure mode one level down. The fast pre-commit reruns failed focused
// files on a clean worktree of the commit's base (`tools/lib-precommit-base-rerun.js`), created
// `--lock --reason "pre-commit base rerun pid <pid>"` under the same `.worktrees/`; its `finally` is
// its only reclaimer, so a SIGKILL mid-rerun (bounded.js, a CTM restart, a session teardown) leaves a
// `precommit-base.*` behind forever. A base worktree holds no unique commits (its HEAD is a commit of
// the real repository), so it is provably safe to remove once its owner is gone.
//
// So the hook runs this sweep once at startup, before it creates its own snapshot. The sweep is
// deliberately narrow and fails closed:
//   * only paths named `precommit-staged.<alnum>` or `precommit-base.<alnum>` directly inside a
//     `.worktrees` directory are ever looked at (`land-*`, `verify-*`, `nightly-gate.*` and lane
//     worktrees are never touched);
//   * a `precommit-staged.*` candidate is removed only when it is provably dead -- its gate pid is
//     gone, its HEAD is the unreferenced snapshot commit and nothing else is unreachable from it,
//     nothing inside it has been touched for 2 h, and no live process has its cwd/open files inside it;
//   * a `precommit-base.*` candidate is removed only when its lock parses to a pid, that pid is gone,
//     its HEAD is a commit reachable from some ref in the repository (a base worktree holds no unique
//     commits, so nothing can be lost), it is equally untouched for 2 h, and no live process sits
//     inside it. An unlocked/unparseable lock, or an unreachable HEAD, is "not ours" -> kept;
//   * "cannot tell" is always "keep": a scan that cannot run, an unreadable listing, or a git call
//     that fails leaves the candidate exactly where it was.
//
// BOUNDED (this runs inside the commit hook, so it must stay fast): at most `--max` removals per run
// (default 3) and a wall deadline of `--deadline-ms` (default 20000), shared by BOTH kinds, checked
// between steps; with no candidates it exits after one `git worktree list`. Every git spawn is
// time-boxed and its environment is stripped of GIT_* the same way the hook and tools/git-test-env.js do
// it (a leaked GIT_DIR otherwise redirects a child git at the wrong repository).
//
// Usage: precommit-staged-sweep.js --repo <path> [--max N] [--deadline-ms N] [--json]
// Exported for tests: sweep(), parseWorktreeList(), isCandidatePath(), candidateKind(), parseLockPid(),
// pidAlive(), treeIsStale(), pathIsInUse(), defaultProcessPaths(), parseArgs(), main().

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('./git-test-env');

// The exact subject tools/pre-commit-hook.sh gives its throwaway snapshot commit. A worktree whose
// HEAD is anything else is not this hook's snapshot and is left alone.
const SNAPSHOT_SUBJECT = 'pre-commit staged-index snapshot (temporary, unreferenced)';
// `mktemp -d "$ROOT/.worktrees/precommit-staged.XXXXXX"` -- the name, not a glob.
const STAGED_CANDIDATE_RE = /^precommit-staged\.[A-Za-z0-9]+$/;
// `fs.mkdtempSync(path.join(worktreesDir, 'precommit-base.'))` -- tools/lib-precommit-base-rerun.js.
const BASE_CANDIDATE_RE = /^precommit-base\.[A-Za-z0-9]+$/;
const WORKTREES_DIRNAME = '.worktrees';
// The `--reason` the hook passes to `git worktree add --lock` ("pre-commit gate pid <pid>") and the
// one tools/lib-precommit-base-rerun.js passes for its base worktree ("pre-commit base rerun pid <pid>").
const LOCK_PID_RE = /pre-commit (?:gate|base rerun) pid (\d+)/;

const DEFAULT_MAX = 3;
const DEFAULT_DEADLINE_MS = 20000;
const DEFAULT_GIT_TIMEOUT_MS = 10000;
const DEFAULT_SCAN_TIMEOUT_MS = 5000;
// Rule 3: "its newest file mtime is more than 2 h old". A snapshot younger than this may belong to a
// gate that is legitimately still running (the lock pid is the first line of defence; this is the
// second, for a hook whose pid was recycled).
const STALE_AFTER_MS = 2 * 60 * 60 * 1000;
const MAX_BUFFER = 32 * 1024 * 1024;

/** The kind of sweep candidate a path is, or null when it is not one. Both kinds must be a name
 *  directly inside a `.worktrees` directory; a nested path (`sub/precommit-staged.X`) is never one. */
function candidateKind(candidate) {
  if (typeof candidate !== 'string' || candidate === '') return null;
  if (path.basename(path.dirname(candidate)) !== WORKTREES_DIRNAME) return null;
  const name = path.basename(candidate);
  if (STAGED_CANDIDATE_RE.test(name)) return 'staged';
  if (BASE_CANDIDATE_RE.test(name)) return 'base';
  return null;
}

function isCandidatePath(candidate) {
  return candidateKind(candidate) !== null;
}

/** Parse `git worktree list --porcelain` into records. Unknown lines are ignored on purpose: this
 *  reader must never invent a field (a git that grows one is version skew, not a removal signal). */
function parseWorktreeList(text) {
  const entries = [];
  let current = null;
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') {
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), head: '', lockedReason: null };
      entries.push(current);
      continue;
    }
    if (current === null) continue;
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim();
    else if (line === 'locked') current.lockedReason = '';
    else if (line.startsWith('locked ')) current.lockedReason = line.slice('locked '.length);
  }
  return entries;
}

/** The pid a hook or the base rerun wrote into the lock reason, or null when the entry is not locked
 *  by either ("cannot tell" -> the caller keeps the candidate). */
function parseLockPid(reason) {
  if (typeof reason !== 'string') return null;
  const match = LOCK_PID_RE.exec(reason);
  if (!match) return null;
  const pid = Number.parseInt(match[1], 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** process.kill(pid, 0): ESRCH means "no such process" (dead), EPERM means "it exists but is not
 *  ours" (alive). Anything else is NOT proof of death, so it reports alive and the caller keeps the
 *  candidate -- an unknown answer never authorizes a removal. */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: the gate process is gone. Every other failure is reported as alive (see above).
    if (error && error.code === 'ESRCH') return false;
    return true;
  }
}

function existsLstat(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

/** True when nothing inside `dir` has been touched for STALE_AFTER_MS. Walks with lstat and never
 *  follows a symlink (a snapshot's `node_modules` is usually a symlink into the live checkout, and
 *  descending through it would both mis-age the snapshot and report the live tree's files). A
 *  directory that is already gone counts as old -- there is nothing here to be in use. */
function treeIsStale(dir, now) {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (error) {
    // The directory is already gone: nothing inside it is in use, so "stale" is the honest answer.
    if (error && error.code === 'ENOENT') return true;
    throw error;
  }
  if (!stat.isDirectory()) return true;
  const cutoff = now - STALE_AFTER_MS;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      // A concurrent remover took this directory mid-walk: there is nothing left to inspect.
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      let entryStat;
      try {
        entryStat = fs.lstatSync(full);
      } catch (error) {
        // A concurrent remover took this entry mid-walk.
        if (error && error.code === 'ENOENT') continue;
        throw error;
      }
      if (entryStat.isSymbolicLink()) continue;
      if (entryStat.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (entryStat.mtimeMs > cutoff) return false;
    }
  }
  return true;
}

function realPathOrSelf(target) {
  try {
    return fs.realpathSync(target);
  } catch (error) {
    // REPORT: a path that cannot be resolved (already deleted, a dangling mount) is compared as
    // spelled -- the caller's prefix test still has to be conservative, never permissive.
    return target;
  }
}

/** True when any live path is the candidate or sits inside it. */
function pathIsInUse(target, livePaths) {
  if (!Array.isArray(livePaths)) return true;
  const real = realPathOrSelf(target);
  const prefix = real.endsWith(path.sep) ? real : `${real}${path.sep}`;
  return livePaths.some((value) => {
    if (typeof value !== 'string' || value === '') return false;
    const resolved = realPathOrSelf(value);
    return resolved === real || resolved.startsWith(prefix);
  });
}

/** Linux half of rule 4: one pass over the cwd, root and fd links of every process under /proc.
 *  Returns null when the scan cannot run at all (no procfs), which the caller reads as "in use". */
function linuxProcessPaths() {
  let pids;
  try {
    pids = fs.readdirSync('/proc');
  } catch (error) {
    // REPORT: no procfs (or no permission) -- the caller must treat the answer as unknown.
    return null;
  }
  const paths = [];
  for (const name of pids) {
    if (!/^\d+$/.test(name)) continue;
    for (const field of ['cwd', 'root']) {
      try {
        paths.push(fs.realpathSync(`/proc/${name}/${field}`));
      } catch (error) {
        // A process that exited mid-scan, or one whose link this uid may not read; either way it
        // cannot be holding the snapshot open through that field.
        continue;
      }
    }
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${name}/fd`);
    } catch (error) {
      // Unreadable fd table (exited, or another uid's process): nothing more to learn from it.
      continue;
    }
    for (const fd of fds) {
      try {
        const target = fs.readlinkSync(`/proc/${name}/fd/${fd}`);
        if (target.startsWith('/')) paths.push(target);
      } catch (error) {
        // A closed fd, or a non-path descriptor (socket, anon_inode, deleted file).
        continue;
      }
    }
  }
  return paths;
}

/** macOS half of rule 4: ONE `lsof -Fn -w` call, time-boxed. Returns null when it cannot run. */
function darwinProcessPaths(timeoutMs) {
  try {
    const out = execFileSync('lsof', ['-Fn', '-w'], {
      encoding: 'utf8', timeout: timeoutMs, maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\n').filter((line) => line.startsWith('n')).map((line) => line.slice(1)).filter(Boolean);
  } catch (error) {
    // REPORT: lsof missing, denied, or over its deadline -- the caller must treat this as unknown.
    return null;
  }
}

function defaultProcessPaths(timeoutMs = DEFAULT_SCAN_TIMEOUT_MS) {
  if (process.platform === 'linux') return linuxProcessPaths();
  if (process.platform === 'darwin') return darwinProcessPaths(timeoutMs);
  // REPORT: a platform with neither scan is an unknown answer, never a clean one.
  return null;
}

function runGit(args, ctx) {
  try {
    const out = execFileSync('git', args, {
      env: ctx.env, encoding: 'utf8', timeout: ctx.gitTimeoutMs, maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, out };
  } catch (error) {
    // REPORT: a git that exits non-zero, times out, or cannot spawn is a legitimate "cannot answer";
    // every caller below turns that into a keep, never into a removal.
    const stdout = error && typeof error.stdout === 'string' ? error.stdout : '';
    const stderr = error && typeof error.stderr === 'string' ? error.stderr : '';
    return { ok: false, out: `${stdout}${stderr}` };
  }
}

function listWorktrees(ctx) {
  const listed = runGit(['-C', ctx.repo, 'worktree', 'list', '--porcelain'], ctx);
  return listed.ok ? parseWorktreeList(listed.out) : null;
}

/** Rule 2: HEAD is the snapshot commit itself, and nothing else is unreachable from it. An extra
 *  commit on top (a branch a human parked here) is reported as "unreachable". */
function snapshotVerdict(entry, ctx) {
  if (entry.head === '') return { ok: false, reason: 'no-head' };
  const listed = runGit(['-C', ctx.repo, 'rev-list', entry.head, '--not', '--branches', '--remotes'], ctx);
  if (!listed.ok) return { ok: false, reason: 'unreachable-check-failed' };
  const extras = listed.out.split('\n').map((row) => row.trim()).filter(Boolean).filter((oid) => oid !== entry.head);
  if (extras.length > 0) return { ok: false, reason: 'unreachable' };
  const subject = runGit(['-C', ctx.repo, 'log', '-1', '--format=%s', entry.head], ctx);
  if (!subject.ok) return { ok: false, reason: 'subject-read-failed' };
  if (subject.out.trim() !== SNAPSHOT_SUBJECT) return { ok: false, reason: 'subject' };
  return { ok: true };
}

/** Rules 1-4 for a `precommit-staged.*` snapshot in cheapest-first order, stopping at the first
 *  "keep". A gate lock whose pid is alive keeps it; an ABSENT/UNPARSEABLE lock does not by itself
 *  keep it (the cut-off-cleanup shape has already been unlocked), because the snapshot-subject and
 *  unreachability rules below are what prove it is this hook's unreferenced snapshot. */
function stagedVerdict(entry, ctx, livePaths, outOfTime) {
  const lockPid = parseLockPid(entry.lockedReason);
  if (lockPid !== null && ctx.alive(lockPid)) return { ok: false, reason: 'pid-alive' };
  if (outOfTime()) return { ok: false, reason: 'deadline' };
  const snapshot = snapshotVerdict(entry, ctx);
  if (!snapshot.ok) return snapshot;
  if (outOfTime()) return { ok: false, reason: 'deadline' };
  if (!treeIsStale(entry.path, ctx.now())) return { ok: false, reason: 'fresh' };
  if (outOfTime()) return { ok: false, reason: 'deadline' };
  const paths = livePaths();
  if (paths === null) return { ok: false, reason: 'scan-unavailable' };
  if (pathIsInUse(entry.path, paths)) return { ok: false, reason: 'in-use' };
  return { ok: true };
}

/** True when HEAD is reachable from some ref in the repository (`git for-each-ref --contains`). A base
 *  worktree's HEAD is a commit of the repository, so reachability means nothing can be lost; an
 *  unreachable HEAD is not ours and is kept -- as is a check that cannot run ("cannot tell" = keep). */
function headReachableVerdict(entry, ctx) {
  if (entry.head === '') return { ok: false, reason: 'no-head' };
  const refs = runGit(['-C', ctx.repo, 'for-each-ref', '--contains', entry.head, '--format=%(refname)'], ctx);
  if (!refs.ok) return { ok: false, reason: 'reachable-check-failed' };
  return refs.out.trim() === '' ? { ok: false, reason: 'unreachable' } : { ok: true };
}

/** Rules for a `precommit-base.*` base-rerun worktree. Every step fails closed: an unparseable lock
 *  (no owner pid to prove dead), a live owner, an unreachable HEAD, a fresh tree, an unavailable
 *  process scan or an in-use path all keep it. */
function baseVerdict(entry, ctx, livePaths, outOfTime) {
  const lockPid = parseLockPid(entry.lockedReason);
  // No pid in the lock reason means we cannot prove the owner is gone: keep it (a locked-but-unparsed
  // entry is not this module's worktree, and an unlocked one has no proof of death at all).
  if (lockPid === null) return { ok: false, reason: 'lock-unparsed' };
  if (ctx.alive(lockPid)) return { ok: false, reason: 'pid-alive' };
  if (outOfTime()) return { ok: false, reason: 'deadline' };
  const reachable = headReachableVerdict(entry, ctx);
  if (!reachable.ok) return reachable;
  if (outOfTime()) return { ok: false, reason: 'deadline' };
  if (!treeIsStale(entry.path, ctx.now())) return { ok: false, reason: 'fresh' };
  if (outOfTime()) return { ok: false, reason: 'deadline' };
  const paths = livePaths();
  if (paths === null) return { ok: false, reason: 'scan-unavailable' };
  if (pathIsInUse(entry.path, paths)) return { ok: false, reason: 'in-use' };
  return { ok: true };
}

/** Dispatch on the candidate kind, so the two worktree kinds share the wall-deadline probe (`outOfTime`
 *  is consulted between the steps that can be slow -- a 12k-17k file walk, the machine-wide process
 *  scan -- so the run stays inside the bound the hook gives it) and the removal path, but not the
 *  proof of death. A path that is not a candidate at all is kept, never removed. */
function candidateVerdict(entry, ctx, livePaths, outOfTime = () => false) {
  const kind = candidateKind(entry.path);
  if (kind === 'base') return baseVerdict(entry, ctx, livePaths, outOfTime);
  if (kind === 'staged') return stagedVerdict(entry, ctx, livePaths, outOfTime);
  return { ok: false, reason: 'not-a-candidate' };
}

/** Removal. A directory that still carries its `.git` entry is git-managed and goes through
 *  `worktree remove --force --force` (the entry is locked, so a single --force fails loudly). The
 *  cut-off-cleanup shape (no `.git`, or no directory at all) is unlocked, pruned, and only then
 *  rm-ed -- and only once git's own listing no longer names it, so this can never delete a path git
 *  still believes in. */
function removeCandidate(entry, ctx) {
  const target = entry.path;
  if (existsLstat(path.join(target, '.git'))) {
    const removed = runGit(['-C', ctx.repo, 'worktree', 'remove', '--force', '--force', target], ctx);
    if (removed.ok) return { removed: true, how: 'worktree-remove' };
    // REPORT: git refused this directory (the `validation failed ... .git does not exist` class). Fall
    // through to the unlock/prune path, which re-reads the listing before anything is deleted.
  }
  runGit(['-C', ctx.repo, 'worktree', 'unlock', target], ctx);
  runGit(['-C', ctx.repo, 'worktree', 'prune'], ctx);
  const after = listWorktrees(ctx);
  if (after === null) return { removed: false, reason: 'prune-unreadable' };
  if (after.some((row) => row.path === target)) return { removed: false, reason: 'still-listed' };
  if (existsLstat(target)) fs.rmSync(target, { recursive: true, force: true });
  return { removed: true, how: 'prune' };
}

function sweep(options = {}) {
  if (typeof options.repo !== 'string' || options.repo === '') throw new Error('--repo <path> is required');
  const ctx = {
    repo: path.resolve(options.repo),
    max: Number.isInteger(options.max) && options.max >= 0 ? options.max : DEFAULT_MAX,
    deadlineMs: Number.isInteger(options.deadlineMs) ? options.deadlineMs : DEFAULT_DEADLINE_MS,
    gitTimeoutMs: Number.isInteger(options.gitTimeoutMs) ? options.gitTimeoutMs : DEFAULT_GIT_TIMEOUT_MS,
    scanTimeoutMs: Number.isInteger(options.scanTimeoutMs) ? options.scanTimeoutMs : DEFAULT_SCAN_TIMEOUT_MS,
    now: typeof options.now === 'function' ? options.now : () => Date.now(),
    alive: typeof options.alive === 'function' ? options.alive : pidAlive,
    processPaths: typeof options.processPaths === 'function' ? options.processPaths : null,
    env: options.env || sanitizedGitEnv(),
  };
  const startedAt = ctx.now();
  const result = { repo: ctx.repo, scanned: 0, removed: [], kept: [], deadlineReached: false };
  const entries = listWorktrees(ctx);
  if (entries === null) {
    // REPORT: no readable listing is an unknown answer -- sweep nothing, and say so.
    result.unavailable = true;
    return result;
  }
  // Rule: scope is the WHOLE repository (this listing is repo-wide), not just the caller's checkout.
  const candidates = entries.filter((entry) => isCandidatePath(entry.path));
  result.scanned = candidates.length;
  // Rule 4's scan is built once per run and only when a candidate actually reaches it.
  let scanCache;
  let scanComputed = false;
  const livePaths = () => {
    if (!scanComputed) {
      scanComputed = true;
      scanCache = ctx.processPaths ? ctx.processPaths() : defaultProcessPaths(ctx.scanTimeoutMs);
    }
    return scanCache;
  };
  const outOfTime = () => ctx.now() - startedAt > ctx.deadlineMs;
  for (const entry of candidates) {
    if (result.removed.length >= ctx.max) {
      result.kept.push({ path: entry.path, reason: 'max' });
      continue;
    }
    if (outOfTime()) {
      result.deadlineReached = true;
      result.kept.push({ path: entry.path, reason: 'deadline' });
      continue;
    }
    let verdict;
    try {
      verdict = candidateVerdict(entry, ctx, livePaths, outOfTime);
    } catch (error) {
      // REPORT: a candidate we could not measure is kept, named, and the run goes on.
      result.kept.push({ path: entry.path, reason: 'error', message: String((error && error.message) || error) });
      continue;
    }
    if (!verdict.ok) {
      if (verdict.reason === 'deadline') result.deadlineReached = true;
      result.kept.push({ path: entry.path, reason: verdict.reason });
      continue;
    }
    if (outOfTime()) {
      result.deadlineReached = true;
      result.kept.push({ path: entry.path, reason: 'deadline' });
      continue;
    }
    let removal;
    try {
      removal = removeCandidate(entry, ctx);
    } catch (error) {
      result.kept.push({ path: entry.path, reason: 'error', message: String((error && error.message) || error) });
      continue;
    }
    if (removal.removed) result.removed.push({ path: entry.path, how: removal.how });
    else result.kept.push({ path: entry.path, reason: removal.reason });
  }
  return result;
}

const USAGE = 'usage: precommit-staged-sweep.js --repo <path> [--max N] [--deadline-ms N] [--json]'
  + '  (reclaims orphaned precommit-staged.* and precommit-base.* worktrees)';

function positiveInt(value, flag) {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${flag} requires a non-negative integer`);
  return parsed;
}

function parseArgs(argv) {
  const options = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--repo') options.repo = argv[index += 1];
    else if (arg === '--max') options.max = positiveInt(argv[index += 1], '--max');
    else if (arg === '--deadline-ms') options.deadlineMs = positiveInt(argv[index += 1], '--deadline-ms');
    else if (arg === '--json') options.json = true;
    else throw new Error(`unknown argument: ${arg}\n${USAGE}`);
  }
  if (typeof options.repo !== 'string' || options.repo === '') throw new Error(USAGE);
  return options;
}

/** CLI entry. `deps` is the tests' injection seam (the same `alive`/`processPaths`/`now`/`env`
 *  hooks sweep() takes), so a test can drive the whole command line without touching host state. */
function main(argv, deps = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`[precommit-staged-sweep] ${error.message}\n`);
    return 2;
  }
  let result;
  try {
    result = sweep({ ...options, ...deps });
  } catch (error) {
    process.stderr.write(`[precommit-staged-sweep] ${error.message}\n`);
    return 1;
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  }
  // One line, stderr, only when something actually went away: the hook discards this stream anyway,
  // and a quiet common case is what keeps the startup path free.
  if (result.removed.length > 0) {
    process.stderr.write(`[pre-commit] swept ${result.removed.length} stale precommit worktree(s)\n`);
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  SNAPSHOT_SUBJECT,
  STALE_AFTER_MS,
  candidateKind,
  candidateVerdict,
  darwinProcessPaths,
  defaultProcessPaths,
  isCandidatePath,
  linuxProcessPaths,
  parseArgs,
  parseLockPid,
  parseWorktreeList,
  pathIsInUse,
  pidAlive,
  removeCandidate,
  sweep,
  treeIsStale,
  main,
};
