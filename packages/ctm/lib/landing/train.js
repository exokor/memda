'use strict';
// The train — how a job becomes exactly one commit the target can fast-forward to.
//
// Builds the train WITHOUT touching any worktree (`merge-tree --write-tree` + `commit-tree`);
// the only worktree this module ever creates is the job's own gate worktree, and only one case (a
// conflict confined to `landing.regenerate` paths) needs it for the commit itself. Nothing here
// writes into a session worktree, and nothing here ever merges *into* the target checkout unguarded
// — it goes through `git merge --ff-only`, which git itself refuses when it would clobber local
// state, or through the compare-and-swap `git update-ref <ref> <new> <old>`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { killTree, attachedGroupOptions } = require('@memda/shared/platform/process-tree.js');
const { linkDir } = require('@memda/shared/platform/link-primitives.js'); // The one POSIX symlink / win32 junction choice

const {
  landingError,
  childEnv,
  commonDir,
  runGitRaw,
  git,
  gitFailed,
  revParse,
  revParseOrNull,
  isAncestor,
  mergeTree,
  commitTree,
  casUpdateRef,
  ffCheckedOut,
  mainWorktreeOf,
} = require('./git');
const { binScript } = require('@memda/shared/repo-root.js');
// The target-move mutex (`<git-common-dir>/landing/<TARGET_MOVE_MUTEX_NAME>`) — the
// state module's own claim/reap/release protocol, under a name of its own so the short ref move
// never waits behind the queue mutex (and the queue never waits behind a move).
const { landingDir, withMutex } = require('./state');
// The gate log is parsed by its own module (see its header): PURE text in, records out, so train.js
// keeps the worktree/gate/timer responsibilities it owns (release/ownership-registry.json's
// `packages/ctm/lib/landing/train.js:setTimeout#1..#3` locators, and its `child_process` one)
// and this file stops growing for every log-format change. Requiring it here is also what keeps the
// public surface (module.exports below) exactly where every caller already reads it from:
// `failedFilesFromLog`, `parseLogFailures`, `LINT_ROW`, `LINT_BLOCK_END`, `OWN_DIR_PHASES`.
const {
  OWN_DIR_PHASES,
  LAYOUT_DIRS,
  LINT_ROW,
  LINT_BLOCK_END,
  // `attributeRerunFailures` below strips a printed row's quotes/backslashes/leading `./` with the
  // same function the parser places rows with (no label, no phase).
  normalizeTestPath,
  parseLogFailures,
  failedFilesFromLog,
  // The per-root routing table (see train-log-parser.js#buildTables): a caller re-bases a row against
  // a VERIFIED repository other than this code's own tree through it.
  layoutTablesFor,
} = require('./train-log-parser');
// The ONE reader of a tree's workspace packages (`name -> directory`, from the root manifest's
// `workspaces` and each workspace's own `name`), shared with the module-load smoke.
const { workspacePackageDirs } = require('./module-load-smoke');

const MAX_ROUNDS = 3;
// The one directory every `landTrain` ref move serialises on, distinct from the queue's `.mutex`.
const TARGET_MOVE_MUTEX_NAME = '.target-move.mutex';
const GLOB_CACHE = new Map();
// A gate that ignores SIGTERM gets this long before its whole process group is SIGKILLed.
const GATE_KILL_GRACE_MS = 10000;

function targetRef(target) {
  return `refs/heads/${target}`;
}

// Signal a whole process tree. `detached: true` made the shell a process-group leader, so the
// negative pid reaches every descendant the gate spawned — a bare `child.kill()` reaches only
// `/bin/sh` and leaves the test suite the gate started running forever (`gate_timeout` then
// reports a timeout while the machine keeps working).
// The stop is the platform seam's -- POSIX signals the group `-pid` then falls back
// to the pid, win32 has no group signal at all and runs `taskkill /T /F` for the whole tree.
function killGroup(child, signal, platform = process.platform) {
  const pid = Number(child && child.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  killTree(pid, { signal, platform }); // the seam never rejects; a tree that already exited is not an error
  return true;
}

// Every gate/regenerate command the queue runs goes through `/bin/sh -c` with an env built from
// `process.env` MINUS the seven GIT_* names (`childEnv`), plus the LAND_* contract. `extra`
// cannot reintroduce a scrubbed name: `childEnv` applies it AFTER the scrub but the keys below are
// never GIT_*.
//
// Keeps the gate a CHILD, never the runner itself, and it is asynchronous on purpose:
// `spawn` (not `spawnSync`) leaves the runner's event loop free, so the lease heartbeat really
// fires while a 40-minute gate works. Output streams straight into the job log file through
// `logFd` — a live `land inspect` tail — instead of accumulating in a 64 MiB in-memory buffer.
// `signal` is an optional AbortSignal. The queue's stop primitive aborts it from the
// runner's heartbeat, and every command of the job — gates AND regenerate entries — runs through
// here, so this one option is the single place a running gate can be stopped. An already-aborted
// signal resolves WITHOUT spawning, and an abort mid-run signals the whole process group exactly the
// way the timeout path does (SIGTERM, then SIGKILL after `GATE_KILL_GRACE_MS`).
function runShell(command, { cwd, extra, timeoutMs, logFd, signal, platform = process.platform } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    if (signal && signal.aborted) {
      resolve({ status: null, signal: null, timedOut: false, aborted: true, error: null, seconds: 0 });
      return;
    }
    const stdio = logFd === undefined || logFd === null ? 'ignore' : logFd;
    let child;
    try {
      child = spawn('/bin/sh', ['-c', command], {
        cwd,
        env: childEnv(extra),
        ...attachedGroupOptions({ platform }),
        stdio: ['ignore', stdio, stdio],
      });
    } catch (error) {
      resolve({ status: null, signal: null, timedOut: false, aborted: false, error, seconds: 0 });
      return;
    }
    let timedOut = false;
    let aborted = false;
    let killTimer = null;
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        killGroup(child, 'SIGTERM', platform);
        killTimer = setTimeout(() => killGroup(child, 'SIGKILL', platform), GATE_KILL_GRACE_MS);
      }, timeoutMs)
      : null;
    const onAbort = () => {
      aborted = true;
      killGroup(child, 'SIGTERM', platform);
      killTimer = setTimeout(() => killGroup(child, 'SIGKILL', platform), GATE_KILL_GRACE_MS);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const finish = (status, termSignal, error) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        status,
        signal: termSignal,
        timedOut,
        aborted,
        error: error || null,
        seconds: Number(((Date.now() - started) / 1000).toFixed(3)),
      });
    };
    child.on('error', (error) => finish(null, null, error));
    child.on('close', (status, termSignal) => finish(status, termSignal, null));
  });
}

// --- globs (`regenerate[].paths`, `registries[]`) ------------------------------------------------

// Git-style pathspec globbing: `**` crosses directory boundaries (including zero of them, so
// `docs/**` matches `docs/INDEX.html`), `*` and `?` do not.
function globToRegExp(pattern) {
  const cached = GLOB_CACHE.get(pattern);
  if (cached) return cached;
  let out = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const ch = pattern[index];
    if (ch === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          out += '(?:[^/]*/)*';
          index += 2;
        } else {
          out += '.*';
          index += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  const re = new RegExp(`${out}$`);
  GLOB_CACHE.set(pattern, re);
  return re;
}

function globMatch(pattern, file) {
  if (globToRegExp(pattern).test(file)) return true;
  // A directory pattern (`docs`, `docs/`) also owns everything underneath it.
  return globToRegExp(`${pattern.replace(/\/+$/, '')}/**`).test(file);
}

// Every `landing.refresh[]` entry runs on EVERY train. The entry's owned paths are
// tree-derived pins (the closure policy's `sourceBindings` digests), and the bound set is the
// policy's own key list — "did a bound source change" is not knowable cheaply from a path list, and
// the script is idempotent, so the simplest correct rule is to run all of them and let the
// `git diff --cached --quiet` check decide whether a new commit is needed at all.
function matchingRefreshEntries(config) {
  return config && Array.isArray(config.refresh) ? config.refresh : [];
}

// The breadcrumb the
// `merge=derived` driver (tools/derived-merge.js) appends to for every path it resolved by taking OURS.
// A refresh entry runs on EVERY train, so by the time this pass is over every derived path on the
// train tree has been regenerated and the breadcrumb has no meaning left — it is cleared here, and a
// file that is still non-empty afterwards means a merge resolved a derived path whose train has not
// refreshed (or whose refresh was skipped as unchanged).
//
// Nothing READS it today: it is the observable half of "derived files are regenerated, never
// hand-merged", kept beside the landing state (`<git-common-dir>/landing/`, state.js landingDir) so a
// stuck derived path can be seen from a shell without reading a job record.
function derivedPendingPath(cwd) {
  return path.join(commonDir(cwd), 'landing', 'derived-pending.txt');
}

function clearDerivedPending(cwd) {
  const file = derivedPendingPath(cwd);
  if (fs.existsSync(file)) fs.rmSync(file);
  return file;
}

// Every conflicted path must be owned by a `landing.regenerate[]` entry. Returns the distinct
// entries to run, or null when at least one path is hand-written (the job blocks).
function matchingRegenerateEntries(config, conflicts) {
  const entries = config && Array.isArray(config.regenerate) ? config.regenerate : [];
  const matched = [];
  for (const file of conflicts) {
    const entry = entries.find((candidate) => candidate.paths.some((pattern) => globMatch(pattern, file)));
    if (!entry) return null;
    if (!matched.includes(entry)) matched.push(entry);
  }
  return matched;
}

// MOVED here from `gate.js` verbatim so the base rerun can build the same worktree:
// the cache directories a gate needs (`landing.cachePaths`, e.g. `node_modules`) are symlinked into
// the materialized worktree rather than copied, and a path that is a REAL tracked directory in the
// tree wins over the link.
//
// WHERE each
// cache path comes from. The MAIN worktree (`mainWorktreeOf`, the checkout that owns the install) is
// asked first, then `sourceDir`. Callers pass very different source dirs: the gate passes the target
// worktree (land.js `targetWorktreeFor`), but `triage.rerunLintsInWorktree` passes the job's own
// workdir, which is usually the submitter's `.claude/worktrees/<name>` with NO `node_modules`, or with
// only some packages symlinked. Linking from there alone gave the merge-first `admit-<id>` and
// `-base` worktrees no `packages/ctm/node_modules`, so 16 admission lints crashed with
// `Cannot find module 'acorn-walk'`. Each path is resolved on its own, so a source that has the root
// install but not a package's still gets the package's from main. A path no candidate has is left
// unlinked; that is a fresh clone with nothing installed, not something this function can repair.
function cacheSourceCandidates(sourceDir) {
  const main = mainWorktreeOf(sourceDir);
  return main && path.resolve(main) !== path.resolve(sourceDir) ? [main, sourceDir] : [sourceDir];
}

function linkCachePaths(dir, sourceDir, cachePaths) {
  const linked = [];
  if (!Array.isArray(cachePaths) || !cachePaths.length) return linked;
  const candidates = cacheSourceCandidates(sourceDir);
  for (const rel of cachePaths) {
    let found = null;
    for (const candidate of candidates) {
      const source = path.resolve(candidate, rel);
      let stat = null;
      try {
        stat = fs.statSync(source);
      } catch (error) {
        /* expected: this cache directory is not populated in this candidate checkout; the next
           candidate is asked */
        continue;
      }
      if (stat.isDirectory()) { found = source; break; }
    }
    if (!found) continue;
    const link = path.join(dir, rel);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    try {
      linkDir(found, link);
      linked.push(rel);
    } catch (error) {
      /* expected: the train tree already contains a real directory at this path (the cache path is
         tracked in this repository after all) — the real directory wins */
    }
  }
  return linked;
}

// --- The worktree-free train -------------------------------------------------------------

// `{ kind, base, tree, train, conflicts }` where kind is:
//   'unchanged' — the merge result is the target's own tree: the branch is already in the target
//   'train'     — `train` is the commit to fast-forward the target to (the tip itself when the
//                 target is an ancestor of it, otherwise a two-parent merge commit)
//   'conflict'  — `conflicts` holds the paths merge-tree reported
function buildTrain(cwd, target, job) {
  const built = buildBatchTrain(cwd, target, [job]);
  const skipped = built.skipped.length ? built.skipped[0] : null;
  if (skipped) {
    return { kind: 'conflict', base: built.base, tree: built.tree, train: null, conflicts: skipped.paths };
  }
  if (built.kind === 'unchanged') {
    return { kind: 'unchanged', base: built.base, tree: built.tree, train: built.base, conflicts: [] };
  }
  return { kind: 'train', base: built.base, tree: built.tree, train: built.train, conflicts: [] };
}

// The batched train. `c0 = base` (the target
// tip) and each member in queue order is merged ON TOP of the previous chain head:
//   c_k = commitTree(mergeTree(c_{k-1}, tip_k), [c_{k-1}, tip_k])
// with the fast-forward shortcut `buildTrain` already had: when `tip_k` descends from `c_{k-1}` the
// train is `tip_k` itself, so a member that is simply ahead of the target keeps the commit the
// author's own gate proved (the proof chain walks first parents and stays valid).
//
// A member whose mergeTree onto `c_{k-1}` CONFLICTS is skipped — `onSkip(member, paths)` is called,
// the chain does not advance, and the next member is merged onto the same head (the conflicting
// member never blocks the others; it goes back to the queue with `{ base: c_{k-1}, paths }` as its
// preview). A chain that never moves (every member skipped, or every merge a no-op) is `unchanged`.
//
// Returns `{ kind, base, members, skipped, chain, train, tree }`: `chain[k]` is the commit for
// `members[0..k]` minus the skipped ones, `train` the final head (== `base` when nothing moved).
// An explicit baseOid
// must be a non-zero, full Git commit OID that resolves to exactly itself — never a revspec, a
// branch name or an abbreviation, so a train can never be rooted at something that is not the commit
// the caller measured. `train_base_invalid` otherwise.
function assertBaseOid(cwd, baseOid) {
  if (typeof baseOid !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseOid) || /^0+$/.test(baseOid)) {
    throw landingError('train_base_invalid', 'an explicit baseOid must be a non-zero full Git commit id', { baseOid });
  }
  const resolved = revParseOrNull(cwd, `${baseOid}^{commit}`);
  if (resolved !== baseOid) {
    throw landingError('train_base_invalid', `baseOid ${baseOid} does not resolve to exactly that commit`, { baseOid, resolved });
  }
  return baseOid;
}

function buildBatchTrain(cwd, target, members, opts = {}) {
  const onSkip = typeof opts.onSkip === 'function' ? opts.onSkip : () => {};
  // An explicit pinned base is used INSTEAD of re-reading the target tip, so a target that moved
  // while the batch was being prepared cannot re-root the train underneath the caller. The no-option
  // path below is byte-for-byte the legacy one.
  const pinned = opts.baseOid !== undefined;
  const base = pinned ? assertBaseOid(cwd, opts.baseOid) : revParse(cwd, targetRef(target));
  const baseTree = revParse(cwd, `${base}^{tree}`);
  const list = Array.isArray(members) ? members : [];
  const chain = [];
  const skipped = [];
  const kept = [];
  let head = base;
  for (const member of list) {
    const merged = mergeTree(cwd, head, member.tip);
    if (merged.conflicts.length) {
      // `head` is the chain commit the conflict was measured against, which is what the member's
      // `conflictPreview.base` must name; the signature is `onSkip(member, paths)` and
      // the extra argument is additive.
      onSkip(member, merged.conflicts, head);
      skipped.push({ id: member.id, paths: merged.conflicts });
      continue;
    }
    if (isAncestor(cwd, head, member.tip)) {
      // Ff case, exactly as `buildTrain` does for one job: the train IS the member's own commit.
      head = member.tip;
      chain.push(head);
      kept.push(member);
      continue;
    }
    head = commitTree(cwd, merged.tree, [head, member.tip], trainMessage(member));
    chain.push(head);
    kept.push(member);
  }
  const tree = revParse(cwd, `${head}^{tree}`);
  // With a pinned base a DIFFERENT COMMIT WITH AN IDENTICAL TREE is still a train: dropping to
  // `unchanged` there would return the base as the train and silently lose the submitted ancestry
  // (the whole point of pinning). The legacy path keeps its tree comparison exactly.
  const moved = chain.length > 0 && (pinned ? head !== base : tree !== baseTree);
  return {
    kind: moved ? 'train' : 'unchanged',
    base,
    members: kept,
    skipped,
    chain,
    train: moved ? head : base,
    tree,
  };
}

function trainMessage(job) {
  return `land(${job.branch}): ${job.title}`;
}

// --- the gate worktree -------------------------------------------------------------------------

// A gate that depends on its worktree path must see the repository root it expects, so the
// train worktree lives at `<repo-root>/.worktrees/land-<jobId>` whenever the common dir is exactly
// `<repo-root>/.git` AND `.worktrees/` is already git-ignored there (so it never shows up as
// untracked dirt in the repository). Otherwise it falls back to `<common-dir>/landing/trains/`.
function trainsRoot(cwd, commonDirPath) {
  if (path.basename(commonDirPath) === '.git') {
    const repoRoot = path.dirname(commonDirPath);
    const probe = runGitRaw(repoRoot, ['check-ignore', '-q', '--', '.worktrees/land-probe']);
    if (probe.status === 0) return { dir: path.join(repoRoot, '.worktrees'), source: 'repo-root' };
  }
  return { dir: path.join(commonDirPath, 'landing', 'trains'), source: 'common-dir' };
}

// Keyed by the TRAIN id — the batch id (`b-<ulid>`) for a batch, the job id for
// a singleton. One train, one worktree, one log, one selection record: every member of a batch points
// at the same artefacts, which is what makes the gate's output readable as a batch rather than as N
// copies of the first job's.
function trainDirFor(rootDir, trainId) {
  return path.join(rootDir, `land-${trainId}`);
}

// A previous runner may have been killed between `worktree add` and its cleanup, leaving both the
// directory and its registration behind. Only paths that look like ours are touched.
function prepareTrainDir(cwd, dir) {
  if (path.basename(dir).startsWith('land-') === false) {
    throw landingError('train_dir_invalid', `refusing to prepare ${dir}: not a land-* train directory`, { dir });
  }
  runGitRaw(cwd, ['worktree', 'prune']);
  let exists = true;
  try {
    fs.lstatSync(dir);
  } catch (error) {
    /* expected: the common case — nobody left a train worktree behind for this job */
    exists = false;
  }
  if (!exists) return false;
  const removed = runGitRaw(cwd, ['worktree', 'remove', '--force', '--force', dir]);
  if (removed.status !== 0) {
    // A directory that is no longer registered as a worktree (the registration was pruned) is
    // still ours by name and location; remove the leftover so `worktree add` can succeed.
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return true;
}

// A land worktree resolves `@memda/*` to the BRANCH's own packages, never to the
// integrator checkout's. `git worktree add` copies no `node_modules`, so a `require('@memda/shared/…')`
// from a module in the train tree walks up out of the worktree and finds the PARENT checkout's install
// — whose `node_modules/@memda/{shared,agent,ctm}` links point back at the PARENT's `packages/*`, not
// this branch's. A branch that adds an export in `packages/shared` AND its caller in `packages/ctm`
// then loads the parent's stale `packages/shared` and dies on "X is not a function" (observed on the
// merge-first refresh/admission path, which links no `node_modules` at all).
//
// `<dir>/node_modules` is made a REAL directory that SHADOWS the source checkout's install:
//   * every top-level entry of the source `node_modules` is symlinked by its own name (`acorn`,
//     `.bin`, `.package-lock.json`, …). A RELATIVE `require('../node_modules/acorn')` — which never
//     walks up, and is how `tools/stabilization-flag-accessors.js`, `tools/split-file/verify.js` and
//     the dangling-global lint read their deps — and every `node_modules/.bin` lookup keep working
//     inside the worktree; the bare cache-path symlink alone covered only the upward-walk case;
//   * a scope dir (`@xyz`) that holds a workspace package becomes a REAL dir instead: its source
//     entries are linked by name, and the workspace packages point at THIS worktree's own `packages/*`;
//   * a workspace package whose scope the source install does not have is linked directly.
// Workspace packages come from the root manifest's `workspaces` (the reader the module-load smoke also
// uses) and each workspace's own `name`, never a hard-coded list. `node_modules` is the only path
// materialized; nothing is copied or installed.
//
// Idempotent and safe: a `node_modules` already in the tree (a real install, or a cache-path symlink a
// caller made) is left untouched, a link that cannot be made is REPORTED on stderr — never a silent
// catch, never a brake on the queue — and a source checkout with no install yields just the workspace
// links, exactly as before.
function linkWorkspacePackages(dir, sourceDir) {
  const nodeModules = path.join(dir, 'node_modules');
  let present = true;
  try {
    fs.lstatSync(nodeModules);
  } catch (error) {
    /* expected: a fresh land worktree has no node_modules at all — the only case this links for */
    present = false;
  }
  if (present) return [];
  const packages = workspacePackageDirs({ treeDir: dir });
  const workspaceNames = new Set(Object.keys(packages));
  const scopes = new Set();
  for (const name of workspaceNames) if (name.startsWith('@')) scopes.add(name.split('/')[0]);
  const linked = [];
  const report = (label, error) => {
    process.stderr.write(`land: could not link ${label} in ${dir}: ${(error && error.message) || error}\n`);
  };
  // One relative symlink, its parent directory made first. Reports, never throws: a package the tree
  // cannot link must not stop the queue from linking the rest. Through the platform seam (a relative
  // target keeps the link portable; win32 resolves it for the junction).
  const linkEntry = (linkPath, target) => {
    try {
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      linkDir(path.relative(path.dirname(linkPath), target), linkPath);
      return true;
    } catch (error) {
      report(path.relative(nodeModules, linkPath), error);
      return false;
    }
  };
  // The worktree's own copy of each workspace package — the whole point.
  const linkWorkspace = (name) => {
    try {
      const linkPath = path.join(nodeModules, name);
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      linkDir(path.relative(path.dirname(linkPath), path.join(dir, packages[name])), linkPath);
      linked.push(name);
    } catch (error) {
      report(`workspace package ${name}`, error);
    }
  };
  // Shadow the source install. The candidates are the ones `linkCachePaths` reads: the main checkout
  // first, then `sourceDir`. The first candidate holding an entry wins; one with no install is skipped.
  const shadow = new Map();
  for (const candidate of cacheSourceCandidates(sourceDir || dir)) {
    const nm = path.join(candidate, 'node_modules');
    let entries = null;
    try {
      entries = fs.readdirSync(nm);
    } catch (error) {
      /* expected: this candidate checkout has no install at all — the next one is asked */
      continue;
    }
    for (const entry of entries) if (!shadow.has(entry)) shadow.set(entry, path.join(nm, entry));
  }
  for (const [entry, source] of shadow.entries()) {
    if (workspaceNames.has(entry)) continue; // a bare workspace name — linked to the tree's own copy below
    if (entry.startsWith('@') && scopes.has(entry)) {
      // A scope that holds a workspace package must be a REAL dir, so the tree's own copies can sit
      // beside the source's other members.
      try {
        fs.mkdirSync(path.join(nodeModules, entry), { recursive: true });
      } catch (error) {
        report(entry, error);
        continue;
      }
      let members = null;
      try {
        members = fs.readdirSync(source);
      } catch (error) {
        /* expected: the scope is a file, not a directory — nothing inside it to link */
        continue;
      }
      for (const member of members) {
        if (workspaceNames.has(`${entry}/${member}`)) continue; // linked to the tree's own copy below
        linkEntry(path.join(nodeModules, entry, member), path.join(source, member));
      }
      continue;
    }
    linkEntry(path.join(nodeModules, entry), source);
  }
  for (const name of workspaceNames) linkWorkspace(name);
  return linked;
}

function addTrainWorktree(cwd, dir, train, jobId) {
  prepareTrainDir(cwd, dir);
  const args = ['worktree', 'add', '--detach', '--lock', '--reason', `land job ${jobId}`, dir, train];
  const res = runGitRaw(cwd, args);
  if (res.status !== 0) throw gitFailed(cwd, args, res);
  // BEFORE any `linkCachePaths` caller runs, so the links live in a REAL `node_modules` this
  // function made — a cache-path symlink made first would send them into the parent install.
  linkWorkspacePackages(dir, cwd);
  return dir;
}

// Only ever called for this job's own train directory (`<trains>/.worktrees|trains/land-<id>`),
// which the queue created itself and which no session can have work in. `--force --force` is
// required because the gate legitimately owns that directory and may have dirtied the tree inside
// it — a test asserts the worktree is gone after `gate_dirtied_tree`.
function removeTrainWorktree(cwd, dir) {
  if (!dir) return { removed: false, reason: 'no_dir' };
  const res = runGitRaw(cwd, ['worktree', 'remove', '--force', '--force', dir]);
  if (res.status === 0) return { removed: true };
  let exists = true;
  try {
    fs.lstatSync(dir);
  } catch (error) {
    /* expected: git already removed the directory but reported a non-zero status (for example a
       concurrent `worktree prune`) — the directory is gone, which is what the caller asked for */
    exists = false;
  }
  if (!exists) return { removed: true, note: 'already absent' };
  return { removed: false, reason: String(res.stderr || res.stdout || '').trim() || `git worktree remove exited ${res.status}` };
}

// `git worktree list --porcelain`, parsed into one entry per worktree.
function worktreeList(cwd) {
  const args = ['worktree', 'list', '--porcelain'];
  const res = runGitRaw(cwd, args);
  if (res.status !== 0) throw gitFailed(cwd, args, res);
  const entries = [];
  let current = null;
  for (const line of res.stdout.split('\n')) {
    if (line === '') {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    const space = line.indexOf(' ');
    const key = space === -1 ? line : line.slice(0, space);
    const value = space === -1 ? '' : line.slice(space + 1);
    if (key === 'worktree') {
      if (current) entries.push(current);
      current = { path: value, branch: null, detached: false, locked: false, bare: false, prunable: false };
    } else if (current) {
      if (key === 'branch') current.branch = value;
      else if (key === 'detached') current.detached = true;
      else if (key === 'locked') current.locked = true;
      else if (key === 'bare') current.bare = true;
      else if (key === 'prunable') current.prunable = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

// The worktree (if any) that has the target branch checked out. Detached worktrees — the
// queue's own train worktrees, and any user checkout — are never the target.
function targetWorktreeFor(cwd, target) {
  const ref = targetRef(target);
  return worktreeList(cwd).find((entry) => entry.branch === ref && !entry.bare && !entry.prunable) || null;
}

// --- Landing ------------------------------------------------------------------------------

function commitsBetween(cwd, from, to) {
  const res = runGitRaw(cwd, ['log', '--format=%H', `${from}..${to}`]);
  if (res.status !== 0) return [];
  return res.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

function mergeBase(cwd, a, b) {
  const res = runGitRaw(cwd, ['merge-base', a, b]);
  if (res.status !== 0) return null;
  const value = res.stdout.trim();
  return value || null;
}

// fast-forward the target to exactly `train`. A target checked out somewhere goes through
// `git merge --ff-only` in that worktree (git refuses without modifying anything when local changes
// would be clobbered -> `target_dirty`); otherwise the branch is moved with a compare-and-swap.
//
// `expectedBase` is the commit this train was BUILT on, and it is what the swap compares against —
// never a re-read tip. Re-reading would move the target to a train that does not contain a commit
// that landed in the meantime, silently dropping it; comparing against the build base turns that
// race into `cas_lost`, which the caller treats exactly like a moved target (record the foreign
// commits, rebuild, retrain). A target checked out in a worktree cannot be rewound by
// `merge --ff-only` at all, but it can refuse; the HEAD comparison reports that as `cas_lost` too.
//
// `opts.env` is handed to BOTH ref-moving git children, so the runner can present the
// `LAND_TOKEN` the reference-transaction guard compares against its own lease record. It is the
// env EXTRA, not a whole environment: `git.js#childEnv` starts from `process.env` minus the
// GIT_* list and only then applies `extra`, which is exactly how `runShell` passes `LAND_TOKEN` to
// gates (gate.js:151). Spreading `process.env` here instead would re-introduce the scrubbed GIT_*
// names. Existing callers pass no `opts` and are byte-for-byte unaffected.
//
// The READ-CHECK-MOVE body runs under the TARGET-MOVE mutex — the milliseconds of the
// move itself, and nothing else. It is what serialises every mover of this ref (runner admissions,
// the batch runner, sync, owner merge, and a lease-free pull) against each other across worktrees, so
// "a train's CAS is actually in progress" is a fact on disk rather than an inference from the runner
// lease. The runner lease still excludes a second RUNNER; this mutex excludes a second MOVE.
// `opts.moveMutex` is the state module's option object (`timeoutMs`, `now`, `kill`); omitted, the
// defaults apply and a contended move waits 10 s before `mutex_timeout`.
function landTrain(cwd, target, train, expectedBase, opts = {}) {
  const gitOpts = { env: opts.env };
  const move = () => {
    const worktree = targetWorktreeFor(cwd, target);
    if (worktree) {
      const head = revParseOrNull(worktree.path, 'HEAD');
      if (expectedBase !== undefined && head !== expectedBase) {
        throw landingError('cas_lost', `${targetRef(target)} is checked out at ${head}, expected ${expectedBase}`, {
          ref: targetRef(target), expected: expectedBase, current: head, cwd: worktree.path, worktree: worktree.path,
        });
      }
      const result = ffCheckedOut(worktree.path, train, gitOpts);
      return { via: 'ff', worktree: worktree.path, sha: result.sha };
    }
    const expected = expectedBase === undefined ? revParseOrNull(cwd, targetRef(target)) : expectedBase;
    casUpdateRef(cwd, targetRef(target), train, expected, gitOpts);
    return { via: 'cas', worktree: null, sha: revParseOrNull(cwd, targetRef(target)) };
  };
  return withMutex(landingDir(cwd), move, { name: TARGET_MOVE_MUTEX_NAME, ...(opts.moveMutex || {}) });
}

// --- The read-only half of that refusal ------------------------------------------------

// `git status --porcelain -z`, parsed: NUL-separated (so a path with a space, a quote or a non-ASCII
// byte is never re-quoted — the reason `-z` and not the line form), each entry `XY <path>`; a
// rename/copy entry carries its SOURCE path as the next field, which is not a path git would write and
// is therefore skipped. Pure.
function parseStatusZ(stdout) {
  const paths = new Set();
  const fields = String(stdout === undefined || stdout === null ? '' : stdout).split('\0');
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    if (entry.length < 4) continue; // `XY p` is the shortest entry; '' is the trailing field
    const status = entry.slice(0, 2);
    paths.add(entry.slice(3));
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') index += 1;
  }
  return paths;
}

// The paths that are LOCALLY DIRTY in the target branch's checkout right
// now, as a Set — or null when the target is checked out nowhere (a branch move is a compare-and-swap
// and cannot be refused) or git cannot be asked at all. `null` is "unknown" and holds NOTHING: a job
// the runner cannot ask about is run, and its own `landTrain` call reports the real refusal.
//
// This is the same question `landTrain` makes git answer — `ffCheckedOut` refuses exactly when the
// fast-forward would overwrite a locally modified or untracked path (git.js:348-357), which is what
// `git status --porcelain` reports — asked read-only, so the runner can WAIT for the paths git already
// named instead of calling `landTrain` every round to be refused by the same check. It never runs a
// merge, never writes, and never touches the checkout.
function targetDirtyPaths(cwd, target) {
  try {
    const worktree = targetWorktreeFor(cwd, target);
    if (!worktree) return null;
    const res = runGitRaw(worktree.path, ['status', '--porcelain', '-z']);
    return res.status === 0 ? parseStatusZ(res.stdout) : null;
  } catch (error) {
    /* REPORT: the checkout vanished, or git could not be spawned — "unknown" holds nothing, and the
       job's own landing attempt is what reports the real state to its submitter */
    return null;
  }
}

// --- Conflicts confined to regenerate paths ------------------------------------------------

function changedFilesBetween(cwd, from, to) {
  const res = runGitRaw(cwd, ['diff', '--name-only', from, to]);
  if (res.status !== 0) return [];
  return res.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

function hunkHeaders(cwd, from, to, file) {
  const res = runGitRaw(cwd, ['diff', '--no-color', '-U0', from, to, '--', file]);
  if (res.status !== 0) return [];
  return res.stdout.split('\n').filter((line) => line.startsWith('@@')).map((line) => line.trim());
}

// Tier A, run per job on a FAIL: the files the target changed since the merge base intersect
// the files the branch changed. `sameHunkContext` marks a file where both sides moved the SAME
// -U0 hunk header (git's own function context), which is the strongest available signal short of a
// second gate — and a second gate is explicitly out of scope.
function overlapWithTarget(cwd, targetTip, tip) {
  const base = mergeBase(cwd, targetTip, tip);
  if (!base) return [];
  const branchFiles = new Set(changedFilesBetween(cwd, base, tip));
  const overlap = [];
  for (const file of changedFilesBetween(cwd, base, targetTip)) {
    if (!branchFiles.has(file)) continue;
    const branchHunks = new Set(hunkHeaders(cwd, base, tip, file));
    const shared = hunkHeaders(cwd, base, targetTip, file).some((header) => branchHunks.has(header));
    overlap.push({ file, sameHunkContext: shared });
  }
  return overlap;
}

// The body shared by `regenerateTrain` and `refreshTrain`: run every entry in the
// ALREADY-MATERIALIZED train worktree `dir` with the LAND_* contract, honour the stop signal,
// then stage EXACTLY the paths the entries own and refuse to go on while anything is left unmerged.
// Returns the owned paths that actually changed, which is what tells `refreshTrain` whether the train
// commit has to be remade at all.
//
// Entries run in order and the next one may depend on the previous one's output, so the loop is
// deliberately sequential. A stopped entry is a STOP, not a failure — `land.js` turns the `stopped`
// code into `canceled` at its stop checkpoint.
async function runEntriesInWorktree({ dir, job, base, entries, log, signal, label, conflicts }) {
  const logFd = log ? fs.openSync(log, 'a') : null;
  const write = (text) => { if (logFd !== null) fs.writeSync(logFd, `${text}\n`); };
  try {
    for (const entry of entries) {
      write(`$ ${entry.run}`);
      // eslint-disable-next-line no-await-in-loop
      const res = await runShell(entry.run, {
        cwd: dir,
        extra: { LAND_TRAIN: dir, LAND_BASE: base, LAND_TIP: job.tip, LAND_JOB: job.id },
        logFd,
        signal,
      });
      if (res.aborted) {
        throw landingError('stopped', `${label} entry ${JSON.stringify(entry.run)} stopped`, {
          jobId: job.id, run: entry.run,
        });
      }
      if (res.timedOut) {
        throw landingError(`${label}_timeout`, `${label} entry ${JSON.stringify(entry.run)} timed out`, {
          jobId: job.id, run: entry.run, conflicts,
        });
      }
      // An entry that could not RUN
      // reached no verdict about any member, so it is classified `${label}_infra` — the caller holds
      // and retries the job instead of failing it. "Could not run": the spawn of `/bin/sh` itself
      // failed (`res.error`), the shell refused the command (126 permission denied, 127 command not
      // found — a `node: not found`), or the child died by a SIGNAL (`status` null,
      // `signal` set; the timeout/abort cases are handled above). A generator that RAN and exited
      // non-zero stays `${label}_failed`, unchanged — that is a real failure.
      if (res.error || res.status === 126 || res.status === 127 || (res.status === null && res.signal)) {
        const why = res.error
          ? `could not be run: ${res.error.message}`
          : `could not run (status ${res.status}${res.signal ? `, signal ${res.signal}` : ''})`;
        throw landingError(`${label}_infra`, `${label} entry ${JSON.stringify(entry.run)} ${why}`, {
          jobId: job.id, run: entry.run, status: res.status, signal: res.signal, conflicts,
        });
      }
      if (res.status !== 0) {
        throw landingError(`${label}_failed`, `${label} entry ${JSON.stringify(entry.run)} exited ${res.status}`, {
          jobId: job.id, run: entry.run, status: res.status, signal: res.signal,
        });
      }
      write(`[${label}] ${entry.run}: ok`);
    }
  } finally {
    if (logFd !== null) fs.closeSync(logFd);
  }

  // Stage EXACTLY the paths the entries own: expand each pattern against what actually changed.
  const statusRes = runGitRaw(dir, ['status', '--porcelain']);
  const changed = statusRes.stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 3)
    .map((line) => {
      const body = line.slice(3);
      const renamed = body.includes(' -> ') ? body.split(' -> ').pop() : body;
      return renamed.startsWith('"') && renamed.endsWith('"') ? renamed.slice(1, -1) : renamed;
    })
    .filter((file) => entries.some((entry) => entry.paths.some((pattern) => globMatch(pattern, file))));
  if (changed.length) {
    const addArgs = ['add', '-A', '--', ...changed];
    const added = runGitRaw(dir, addArgs);
    if (added.status !== 0) throw gitFailed(dir, addArgs, added);
  }

  const unmerged = runGitRaw(dir, ['diff', '--name-only', '--diff-filter=U']);
  const stillUnmerged = unmerged.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  if (stillUnmerged.length) {
    throw landingError('conflict_unresolved', `${label} left unmerged paths: ${stillUnmerged.join(', ')}`, {
      jobId: job.id, paths: stillUnmerged, conflicts,
    });
  }
  return changed;
}

// Materialize the train worktree at the target tip, merge the branch WITHOUT committing, run
// each matching `regenerate` entry, stage exactly the paths the entries own, verify nothing is left
// unmerged, and commit. This is one of two cases where the train commit is made in a worktree — and
// it is made with PLUMBING (`write-tree` + `commit-tree`), never `git commit`: a real commit fires
// the repository's own `pre-commit` hook (a ten-minute gate here) and demands a configured
// `user.name`, neither of which a queue that is merely rebuilding a conflicted file has any
// business triggering.
async function regenerateTrain({ cwd, dir, job, base, conflicts, entries, log, signal, prepareWorktree }) {
  addTrainWorktree(cwd, dir, base, job.id);
  // An OPTIONAL hook that runs while the fresh worktree exists and BEFORE the merge and the
  // generators — the one window in which a caller can link cache-backed dependencies the generator
  // commands need. Existing callers pass nothing and are unaffected.
  if (typeof prepareWorktree === 'function') await prepareWorktree({ cwd, dir, base, job });
  const mergeArgs = ['merge', '--no-commit', '--no-ff', job.tip];
  const merged = runGitRaw(dir, mergeArgs);
  // exit 1 is the expected "conflict" outcome we are here to resolve; anything else is a real
  // failure of the merge machinery.
  if (merged.status !== 0 && merged.status !== 1) throw gitFailed(dir, mergeArgs, merged);

  await runEntriesInWorktree({ dir, job, base, entries, log, signal, label: 'regenerate', conflicts });

  // The merge already staged the result in the train worktree's own index, so the tree is simply
  // what that index says; the commit object is built with `commit-tree` (no hooks, no identity).
  const tree = git(dir, ['write-tree']).trim();
  const train = commitTree(dir, tree, [base, job.tip], trainMessage(job));
  if (log) fs.appendFileSync(log, `[regenerate] committed ${train} (tree ${tree})\n`);
  return { kind: 'train', base, tree, train, conflicts: [], regenerated: conflicts };
}

// The refresh pass. Unlike `regenerate`, a refresh entry runs on EVERY non-unchanged train, not
// only on a conflict: a tree-derived pin (the closure policy's `sourceBindings` digests) is stale the
// moment either side touches a bound source, and there is no textual conflict to notice it.
//
// The worktree is materialized at the ALREADY-BUILT train commit (`built.train`) — no merge, no
// `--no-ff` — because the train already contains both sides. The train commit is remade with plumbing
// only when an owned path actually changed, so a refresh that changes nothing leaves the merge-tree
// train byte-for-byte as it was and the cache key, `job.tree` and the CAS all still describe the
// tree the gate approved.
async function refreshTrain({ cwd, dir, job, built, entries, log, signal, prepareWorktree }) {
  addTrainWorktree(cwd, dir, built.train, job.id);
  // Same seam as regenerateTrain: before any refresh entry runs. Optional, so every existing caller
  // is byte-for-byte unchanged.
  if (typeof prepareWorktree === 'function') await prepareWorktree({ cwd, dir, base: built.base, job });
  const changed = await runEntriesInWorktree({ dir, job, base: built.base, entries, log, signal, label: 'refresh', conflicts: [] });
  // The `merge=derived` breadcrumb. Cleared AFTER the entries ran (an entry that throws leaves it
  // in place, which is exactly the state a retry should see) and BEFORE the commit decision, so a
  // refresh that changes nothing still clears it.
  const pending = clearDerivedPending(cwd);
  if (log) fs.appendFileSync(log, `[refresh] cleared the derived breadcrumb ${pending}\n`);

  const staged = runGitRaw(dir, ['diff', '--cached', '--quiet']);
  // 0 = the index still matches `built.train`'s tree: the entries were a no-op, so there is nothing
  // to commit and the merge-tree train stands as it was. 1 = something is staged, which is the
  // normal "a digest was stale" case.
  if (staged.status !== 0 && staged.status !== 1) throw gitFailed(dir, ['diff', '--cached', '--quiet'], staged);
  if (staged.status === 0) {
    if (log) fs.appendFileSync(log, `[refresh] no owned path changed (${entries.length} entry/entries); train ${built.train} unchanged\n`);
    return { ...built, refreshed: [] };
  }

  const tree = git(dir, ['write-tree']).trim();
  const train = commitTree(dir, tree, [built.base, job.tip], trainMessage(job));
  if (log) fs.appendFileSync(log, `[refresh] committed ${train} (tree ${tree})\n`);
  return { kind: 'train', base: built.base, tree, train, conflicts: [], refreshed: changed };
}

// The launchers a failed file can belong to, in a fixed order so a rerun is deterministic. A file is
// routed by its repo-root-relative prefix: each project directory below is the one LAYOUT_DIRS
// resolves, so `packages/ctm/` and `packages/agent/` are the two projects with their own
// runner in this checkout and `packages/ctm/`/`packages/agent/` are the same two in the oss export
// (tools/test-gate.sh:1238/1242 invokes each as `cd <project> && node <runner> <project-relative
// files>`), and everything else is a root test run through the slot broker. The launcher `id` is the
// group key this module sorts and prints by, never a path. `dir` is where the launcher runs, relative
// to the base worktree; `argv` builds its command line from project-relative files.
const RERUN_LAUNCHERS = Object.freeze([
  { id: 'ctm', dir: LAYOUT_DIRS.ctm, argv: (files) => ['bin/run-test-suite.js', ...files] },
  { id: 'memda', dir: LAYOUT_DIRS['memda'], argv: (files) => ['tests/run-hermetic.js', ...files] },
  { id: 'root', dir: null, argv: (files) => ['tools/with-test-slots.js', '--', 'node', '--test', ...files] },
]);

function launcherFor(file) {
  for (const launcher of RERUN_LAUNCHERS) {
    if (launcher.dir && file.startsWith(`${launcher.dir}/`)) {
      return { launcher, file: file.slice(launcher.dir.length + 1) };
    }
  }
  return { launcher: RERUN_LAUNCHERS[RERUN_LAUNCHERS.length - 1], file };
}

// Attribute ONE launcher's exited-non-zero output to the
// files THAT launcher ran (group is `{ launcher, files }` with `files` relative to the launcher's cwd).
//
// The parser's repo-root-relative reading (`parsed.tests`) places a row by the LAUNCHER that ran its
// phase (train-log-parser.js's PHASE_LAUNCHER_DIRS — the parser's own statement of the same routing
// `launcherFor` applies below): a project launcher's rows carry that project's directory, a
// repository-root launcher's rows (`root-selected`, `root-full`, `test-substrate`, …) are already
// repo-relative, and the plain-node launcher's own-directory phases (`installer-selected`,
// `relay-plugin-selected`, `create-memda-unit`, `shared`, `ctm-relay-selected`) carry theirs. The
// runner LABEL (`run-hermetic`, on every non-ctm runner — tools/test-runner-adapter/parts/01-load-cache.js:660)
// is only the fallback for a phase that table does not know.
//
// A row is relative to the RUNNER's cwd (see the parser note above) and `group.files` are relative to
// that same cwd (`launcherFor`), so the printed rows — `parsed.raw`, un-normalized — are compared
// against `group.files` directly: no directory is ever invented, and a row can only name a file this
// launcher actually ran. The `parsed.tests` reading is kept beside it as a second, independent
// spelling: `add` still requires membership in `group.files`, so it can only ever add a match this
// launcher really ran, never invent one.
//
// Pure. Returns the group-relative names this output proves failed: the caller maps them back to
// repo-relative `files` through the same `launcherFor` routing.
function attributeRerunFailures(group, parsed) {
  const named = new Set();
  const add = (file) => { if (group.files.includes(file)) named.add(file); };
  // `normalizeTestPath` with no label and no phase does exactly the row cleanup and no prefixing: it
  // strips surrounding quotes, backslashes and a leading `./`, the shapes a launcher could print.
  for (const printed of parsed.raw) add(normalizeTestPath(printed, null, null));
  for (const entry of parsed.tests) {
    add(group.launcher.dir && entry.startsWith(`${group.launcher.dir}/`)
      ? entry.slice(group.launcher.dir.length + 1)
      : entry);
  }
  return named;
}

// A single-quoted POSIX word: the launcher command goes through `/bin/sh -c` (`runShell`), so a path
// with a space or a quote in it has to survive the shell.
function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

// The base worktree lives beside the gate's own train worktree, in the same trains root, so both are
// created and reaped by the same helpers and neither can be mistaken for somebody's checkout.
function baseWorktreeDir(cwd, jobId) {
  return path.join(trainsRoot(cwd, commonDir(cwd)).dir, `land-${jobId}-base`);
}

async function replayTool(root, name) {
  try {
    const file = binScript(name, __dirname, { root });
    return await fs.promises.access(file).then(() => file, () => null);
  } catch (error) {
    // An older or toy repository may not carry the shared tool directory.
    return null;
  }
}

async function prepareBaseDependencies(cwd, dir, { logFd, timeoutMs, signal }) {
  const doctor = await replayTool(cwd, 'deps-doctor.js');
  if (!doctor) return { status: 0, legacy: true };
  const command = [process.execPath, doctor, '--materialize', '--source', cwd, '--target', dir]
    .map(shQuote).join(' ');
  return runShell(command, { cwd, logFd, timeoutMs, signal });
}

async function baseReplayCommand(group, dir, scratch, root, jobId) {
  const adapter = await replayTool(dir, 'test-runner-adapter.js');
  // `group.files` is `{full, rel}` in `rerunOnBase` (its caller needs both forms) and a bare
  // launcher-relative string in this command's own callers/tests: read the same list either way.
  const relFiles = group.files.map((entry) => (typeof entry === 'string' ? entry : entry.rel));
  if (group.id !== 'root' || !adapter) {
    return { command: ['node', ...group.launcher.argv(relFiles)].map(shQuote).join(' '), adapter };
  }
  const resultPath = path.join(root, 'logs', `${jobId}-base-root-${path.basename(scratch)}.result.json`);
  const configPath = path.join(scratch, 'root-config.json');
  await fs.promises.writeFile(configPath, JSON.stringify({
    project: 'root', projectRoot: dir, repoRoot: dir, files: relFiles,
    concurrency: 1, attempts: 1, lane: 'landing-base-replay', resultPath,
    runRoot: path.join(scratch, 'root-run'),
  }));
  return { command: [process.execPath, adapter, '--config', configPath].map(shQuote).join(' '), adapter, resultPath };
}

async function baseReplayReceipt(output, launch, dir, root, tree) {
  const paths = [...output.matchAll(/^\[test-result\] (.+)$/gm)].map((match) => match[1].trim());
  const file = launch.resultPath || (paths.length === 1 ? path.resolve(dir, paths[0]) : null);
  if (!file) return null;
  const within = (parent) => {
    const rel = path.relative(parent, file);
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  if (!within(dir) && !within(path.join(root, 'logs'))) return { invalid: true };
  try {
    const receipt = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return receipt.tree === tree ? receipt : { invalid: true };
  } catch (error) {
    return { invalid: true };
  }
}

function replayVerdict(file, result, parsed, receipt, canonical) {
  if (result.error || result.timedOut || result.aborted || result.signal) return 'unproven';
  if (receipt) {
    const rows = Array.isArray(receipt.tests) ? receipt.tests.filter((row) => row.file === file) : [];
    // THIS FILE's QUARANTINED row is a KNOWN, EXCUSED failure, not a
    // verdict about this tree: its own outcome, never `passed` nor `failed`. Checked BEFORE the PASS/FAIL
    // test below. Only the file's own row counts: a group receipt's top-level QUARANTINED says another
    // file was excused, and reading it here would hide this file's new red as base debt (it stays
    // `unproven`, as before).
    if (rows.some((row) => row.verdict === 'QUARANTINED')) return 'quarantined';
    if ((receipt.verdict !== 'PASS' && receipt.verdict !== 'FAIL')
      || (receipt.verdict === 'PASS') !== (result.status === 0)) return 'unproven';
    if (rows.length !== 1) return 'unproven';
    const row = rows[0];
    if (row.verdict === 'CACHED' && row.cacheDecision === 'hit') return 'passed';
    const attempts = Array.isArray(row.attempts) ? row.attempts : [];
    if (attempts.length !== 1) return 'unproven';
    const attempt = attempts[0];
    if (attempt.timedOut || attempt.cancelled || attempt.signal || attempt.spawnErrorCode
      || !attempt.terminalSummaryComplete || attempt.tapAttribution
      || !attempt.cleanup?.ok || !attempt.cleanup?.terminal) return 'unproven';
    const records = Array.isArray(attempt.records) ? attempt.records : [];
    const executed = records.filter((record) => typeof record.name === 'string' && !record.skip && record.name !== file
      && record.name !== path.basename(file) && !record.name.endsWith(`/${file}`));
    if (!executed.length) return 'unproven';
    if (row.verdict === 'PASS' && attempt.exitCode === 0) return 'passed';
    return row.verdict === 'FAIL' && attempt.cause === 'assertion' ? 'failed' : 'unproven';
  }
  // Legacy launchers have no structured receipt. Only successful completion or
  // an explicitly named failure is evidence; other members of a partial run are unknown.
  if (canonical) return 'unproven';
  if (result.status === 0) return 'passed';
  return parsed.tests.includes(file) ? 'failed' : 'unproven';
}

// Rerun the files a FAILING train named on the BASE commit — Chromium's with-patch /
// without-patch rule: a failure that reproduces WITHOUT the branch is not the branch's failure.
//
// The rerun happens in a second worktree at `base` (same trains root and same cache symlinks as the
// gate's own), removed in the `finally` exactly like the gate's. Each project's launcher runs ONCE
// with only its own files, and a file counts as `failedOnBase` only when its launcher exits non-zero
// AND names that file through the same FAILED-block shape the gate prints — an exit code alone is
// not evidence about a specific file. A file that does not EXIST on base (a test the branch added)
// cannot be base-broken and is skipped.
//
// A launcher that hit its own ceiling or never started (timed out, or a spawn
// error) judged NOTHING about the files it was given — its output is a partial transcript, and the row
// that says `killed after 300000ms …` is the kill, not a verdict. Every one of its files is reported in
// `inconclusiveOnBase` as `{file, why}` (`timed_out` / `spawn_error`, the runner's OWN fields, never
// re-derived from wall time), and is therefore neither base-red nor new: it is excluded from
// `failedOnBase` even when the partial output named it, so a saturated host can never be read as
// main's debt. A file absent on base keeps today's disposition (`skipped` here, i.e. not base-broken,
// never reported as inconclusive — it cannot be broken ON base because it is not there).
//
// The rerun output is appended to the job's gate log under a `[triage] rerun on base <sha12>` header,
// so one file holds both runs and `land inspect <job>` shows the whole diagnosis.
//
// `signal` is the job's AbortSignal: an abort stops the loop and returns what ran so far with
// `aborted: true` — the runner is being stopped, and a stopped diagnosis is never a verdict.
//
// The launchers always run with BOTH release-mode env vars forced to `0`
// (see the `extra` below), so a quarantined case is EXCUSED here rather than failed — a replay is
// diagnostic evidence, never a release attempt. Such a file reports the third disposition `quarantined`
// (neither `failedOnBase` nor a pass); its callers own what that means.
async function rerunOnBase(cwd, { base, files, root, jobId, signal, env, cachePaths = [], timeoutMs } = {}) {
  const started = Date.now();
  const ranFiles = [];
  const named = new Set();
  // The third per-file outcome — a launcher that did not reach a verdict. `why` is the
  // runner's own field (`timed_out` from `runShell`'s ceiling, `spawn_error` from its spawn failure).
  const inconclusiveOnBase = [];
  const outcomes = new Map(files.map((file) => [file, 'unproven']));
  const caseFailures = {};
  const tree = revParse(cwd, `${base}^{tree}`);
  const dir = baseWorktreeDir(cwd, jobId);
  const logFile = path.join(root, 'logs', `${jobId}.log`);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'land-triage-'));
  let aborted = false;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `\n[triage] rerun on base ${String(base).slice(0, 12)}\n`);
    addTrainWorktree(cwd, dir, base, jobId);
    linkCachePaths(dir, cwd, cachePaths);
    const prepFile = path.join(scratch, 'dependencies.out');
    const prepHandle = await fs.promises.open(prepFile, 'w');
    let preparation;
    try {
      preparation = await prepareBaseDependencies(cwd, dir, { logFd: prepHandle.fd, timeoutMs, signal });
    } finally {
      await prepHandle.close();
    }
    await fs.promises.appendFile(logFile, await fs.promises.readFile(prepFile, 'utf8'));
    aborted = Boolean(preparation.aborted);

    // Group by launcher in RERUN_LAUNCHERS order so the log reads the same way every time.
    const groups = [];
    for (const file of files) {
      if (!await fs.promises.access(path.join(dir, file)).then(() => true, () => false)) {
        outcomes.set(file, 'absent');
        continue;
      }
      const routed = launcherFor(file);
      let group = groups.find((candidate) => candidate.id === routed.launcher.id);
      if (!group) {
        group = { id: routed.launcher.id, launcher: routed.launcher, files: [] };
        groups.push(group);
      }
      group.files.push({ full: file, rel: routed.file });
      ranFiles.push(file);
    }
    const rank = (group) => RERUN_LAUNCHERS.findIndex((launcher) => launcher.id === group.id);
    groups.sort((a, b) => rank(a) - rank(b));

    for (const group of groups) {
      if (preparation.status !== 0 || preparation.error || preparation.timedOut || preparation.aborted) break;
      if (signal && signal.aborted) {
        aborted = true;
        break;
      }
      const groupCwd = group.launcher.dir ? path.join(dir, group.launcher.dir) : dir;
      const launch = await baseReplayCommand(group, dir, scratch, root, jobId);
      const command = launch.command;
      fs.appendFileSync(logFile, `$ (cd ${group.launcher.dir || '.'} && ${command})\n`);
      const outFile = path.join(scratch, `${group.id}.out`);
      const outFd = fs.openSync(outFile, 'a');
      let res;
      try {
        // eslint-disable-next-line no-await-in-loop -- launchers share the machine and run one at a time
        res = await runShell(command, {
          cwd: groupCwd,
          extra: {
            ...(env || {}),
            // A base replay is DIAGNOSTIC, never a release attempt, so BOTH
            // launchers run in DEVELOPMENT mode. Forced AFTER the caller's `env` spread (and, since
            // `childEnv` applies `extra` last, after the inherited process env too) so neither can turn
            // release mode on — release mode makes `tools/task-verdict.js` fail a quarantined case, which
            // read a previously-quarantined failure as a fresh red.
            CTM_TEST_RELEASE_MODE: '0',
            MEMDA_TEST_RELEASE_MODE: '0',
            CTM_TEST_RERUN_FAILED_ONCE: '0',
            MEMDA_TEST_FILE_ATTEMPTS: '1',
            LAND_JOB: jobId,
            LAND_BASE: base,
            LAND_TRIAGE: 'base',
          },
          logFd: outFd,
          // Bounded like the gate itself (the caller passes the gate's own timeout): a hanging test on
          // base must not hold the runner lease past what the gate it is diagnosing was allowed.
          timeoutMs,
          signal,
        });
      } finally {
        fs.closeSync(outFd);
      }
      const output = fs.readFileSync(outFile, 'utf8');
      fs.appendFileSync(logFile, output);
      // The replay ran in `dir` (the train worktree — the VERIFIED checkout), so its rows are placed
      // against THAT tree, never against this code's own `__dirname`.
      const parsed = failedFilesFromLog(output, { root: dir });
      const receipt = await baseReplayReceipt(output, launch, dir, root, tree);
      for (const file of files) {
        const routed = launcherFor(file);
        if (routed.launcher.id !== group.id || !group.files.some((entry) => entry.rel === routed.file)) continue;
        // Already recorded the file as handed to a launcher when the group was BUILT (above); the
        // branch's finer reading adds it only when this run produced a result, so the second push is
        // guarded — `ranFiles` stays a set with ONE entry per file.
        if (!ranFiles.includes(file) && (res.status !== null || res.signal || res.timedOut)) ranFiles.push(file);
        // The attribution (`attributeRerunFailures`) is the ONE reading of "which of THIS launcher's
        // files did the output name": the label guess mis-places a root launcher's repo-relative rows
        // under the agent directory, so the branch's per-file replay verdict reads the same names.
        const local = {
          ...parsed,
          tests: [...attributeRerunFailures({ launcher: group.launcher, files: group.files.map((entry) => entry.rel) }, parsed)],
        };
        const verdict = replayVerdict(routed.file, res, local, receipt, Boolean(launch.adapter));
        outcomes.set(file, verdict);
        if (verdict === 'failed' && receipt) {
          const row = receipt.tests.find((entry) => entry.file === routed.file);
          caseFailures[file] = (row.attempts[0].failed || [])
            .filter((entry) => typeof entry.test === 'string').map((entry) => entry.test);
        }
      }
      if (res.aborted) {
        aborted = true;
        break;
      }
      if (res.status === 0) continue; // ran and finished cleanly on base: nothing here is base-broken
      // Timed out at its own ceiling, or it never started. THIS is the silent
      // `continue` here: the launcher did not judge its files, so they are recorded as
      // inconclusive — never base-red (a partial transcript's `killed after …` row is the kill, not a
      // verdict) and never new (the caller excludes them from `newFailing`).
      if (res.timedOut || res.error) {
        const why = res.timedOut ? 'timed_out' : 'spawn_error';
        for (const entry of group.files) inconclusiveOnBase.push({ file: entry.full, why });
        continue;
      }
      // Attribute with THIS launcher's context (group.files are relative to its cwd), never the
      // label guess — a root launcher prints `run-hermetic` rows that the label rule mis-places under the
      // agent directory, which silently emptied `named` for every root group.
      for (const file of attributeRerunFailures({ launcher: group.launcher, files: group.files.map((entry) => entry.rel) }, parsed)) {
        named.add(file);
      }
    }
  } finally {
    removeTrainWorktree(cwd, dir);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  // A base-red reading needs BOTH halves of the evidence: the launcher-context attribution named the
  // file (`named`, so a root launcher's repo-relative rows are read where they were printed) AND the
  // replay reached a TERMINAL verdict about it (`outcomes`, never a partial transcript), and the file
  // was actually handed to a launcher.
  const failedOnBase = files.filter((file) => {
    const routed = launcherFor(file);
    return named.has(routed.file) && ranFiles.includes(file) && outcomes.get(file) === 'failed';
  });
  return {
    ranFiles,
    failedOnBase,
    // The third per-file disposition — a file whose base receipt is
    // QUARANTINED. It is NEITHER base-red (`failedOnBase`) nor a pass, so it must not be read as either:
    // it is known, excused debt the classification owns (see `triage.js`).
    quarantined: files.filter((file) => outcomes.get(file) === 'quarantined'),
    unknown: files.filter((file) => outcomes.get(file) === 'unproven'),
    outcomes: Object.fromEntries(outcomes),
    caseFailures,
    // The third bucket, `[]` for every run that reached a verdict about each of its files.
    inconclusiveOnBase,
    aborted,
    seconds: Number(((Date.now() - started) / 1000).toFixed(3)),
    logPath: logFile,
  };
}

module.exports = {
  OWN_DIR_PHASES,
  // The gate log's lint-parallel row/block anchors, shared with triage.js#lintFailBlocks.
  LINT_ROW,
  LINT_BLOCK_END,
  MAX_ROUNDS,
  GATE_KILL_GRACE_MS,
  TARGET_MOVE_MUTEX_NAME,
  killGroup,
  runShell,
  targetRef,
  globToRegExp,
  globMatch,
  matchingRegenerateEntries,
  matchingRefreshEntries,
  derivedPendingPath,
  clearDerivedPending,
  trainMessage,
  buildTrain,
  buildBatchTrain,
  trainsRoot,
  trainDirFor,
  prepareTrainDir,
  addTrainWorktree,
  // Exported so the worktree-resolution contract is unit-testable without a git worktree.
  linkWorkspacePackages,
  removeTrainWorktree,
  worktreeList,
  targetWorktreeFor,
  commitsBetween,
  mergeBase,
  landTrain,
  // The read-only dirty-checkout probe a `target_dirty` hold is read with, exported beside
  // the refusal it mirrors so the two can never drift into different notions of "dirty".
  targetDirtyPaths,
  parseStatusZ,
  changedFilesBetween,
  hunkHeaders,
  overlapWithTarget,
  regenerateTrain,
  refreshTrain,
  linkCachePaths,
  failedFilesFromLog,
  // The same parse WITH per-test phases and the lint identities, for
  // lib/landing/failure-identity.js — so the log format is still read in exactly one place.
  parseLogFailures,
  // The per-root routing table (train-log-parser.js#buildTables) — a caller resolves a row against a
  // VERIFIED repository (a verifier worktree / job checkout) other than this code's own tree through it.
  layoutTablesFor,
  launcherFor,
  baseReplayCommand,
  replayVerdict,
  // The per-launcher attribution `rerunOnBase` reads a non-zero exit through — exported so the
  // root-group reading is unit-testable without a worktree or a runner.
  attributeRerunFailures,
  shQuote,
  baseWorktreeDir,
  rerunOnBase,
};
