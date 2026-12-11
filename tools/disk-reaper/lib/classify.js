'use strict';

// The classifier: given one worktree, the
// round dirs under it, or the cache dir's children, decide `remove`, `report` or
// `skip` and name every reason. Nothing here deletes -- `run` acts on the
// verdicts and re-checks the mutable ones at act time.

const fs = require('node:fs');
const path = require('node:path');

const gitlib = require('./git');
const { ROUND_RE, REPORT_REASONS, WALK_BOUND, REASONS, IDLE_EXCLUDE, worktreeNamespaceRoots } = require('./constants');
const {
  realpathOrNull, isUnderOrEqual, globToRe, compareRounds, boundedNewestMtime, newestEntryMtime, mtimeMsOrNull, apparentBytes,
} = require('./util');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** The verdict is derived from the reason set -- "report" beats "skip" beats "remove". */
function verdictFor(reasons) {
  if (reasons.length === 0) return 'remove';
  if (reasons.some((reason) => REPORT_REASONS.has(reason))) return 'report';
  return 'skip';
}

/** The transcript slug: the absolute path with each `/` and `.` replaced by `-`. */
function transcriptSlug(absPath) {
  return absPath.split('').map((ch) => (ch === '/' || ch === '.') ? '-' : ch).join('');
}

/** Newest mtime in `~/.claude/projects/<slug>/`, or null when that dir does not exist. */
function transcriptMtime(absPath, home, bound = WALK_BOUND) {
  const dir = path.join(home, '.claude', 'projects', transcriptSlug(absPath));
  if (!fs.existsSync(dir)) return null;
  return boundedNewestMtime(dir, bound).mtime;
}

/** A basename matches a protect glob. */
function matchesProtectedGlob(basename, globs) {
  return globs.some((glob) => globToRe(glob).test(basename));
}

/**
 * A removable linked worktree is a DIRECT child of `<repo>/.claude/worktrees/` or
 * `<repo>/.memda/worktrees/`. Anything else is out-of-scope (rule 1) -- landing-queue
 * scratch under `<repo>/.worktrees/`, a worktree in `/tmp`, a worktree nested deeper.
 */
function isInWorktreeNamespace(worktreePath, repoRoot) {
  for (const root of worktreeNamespaceRoots(repoRoot)) {
    const prefix = `${root}${path.sep}`;
    if (!worktreePath.startsWith(prefix)) continue;
    const rest = worktreePath.slice(prefix.length);
    if (rest.length > 0 && !rest.includes(path.sep)) return true;
  }
  return false;
}

/** True when the reaper's own cwd is this worktree or inside it. */
function isSelf(worktreePath, cwd) {
  if (!cwd) return false;
  const resolvedCwd = realpathOrNull(cwd) || path.resolve(cwd);
  const resolvedPath = realpathOrNull(worktreePath) || path.resolve(worktreePath);
  return isUnderOrEqual(resolvedCwd, resolvedPath);
}

/**
 * A worktree is nested when another registered worktree of any scanned repo lies
 * under it, or a `.git` file/dir exists strictly below its root at depth <= 6 (outside
 * node_modules). Never recurses into a nested worktree.
 */
function hasNestedGitRepo(root) {
  let frontier = [root];
  let seen = 0;
  // depth 0 is the scanned worktree's own root: its `.git` gitfile/gitdir is the
  // worktree itself, not a nested repo. Nesting is a `.git` strictly below the root,
  // at depth 1..6.
  for (let depth = 0; depth < 6 && frontier.length > 0; depth += 1) {
    const next = [];
    for (const dir of frontier) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        // expected: EACCES/raced deletion -- not proof of nesting.
        continue;
      }
      for (const entry of entries) {
        seen += 1;
        if (seen > WALK_BOUND) return false;
        if (entry.name === 'node_modules') continue;
        if (entry.name === '.git') {
          if (depth === 0) continue; // the scanned root's own git entry
          return true;
        }
        if (entry.isDirectory() && !entry.isSymbolicLink()) next.push(path.join(dir, entry.name));
      }
    }
    frontier = next;
  }
  return false;
}

function isNested(entry, ctx) {
  const p = entry.path;
  for (const other of ctx.registeredWorktrees) {
    if (other !== p && other.startsWith(p + path.sep)) return true;
  }
  return hasNestedGitRepo(p);
}

/**
 * idle = max(transcript mtime, newest file mtime, HEAD commit time, CTM last
 * activity). "Newest file" walks every file -- tracked, untracked AND ignored -- except
 * under node_modules, .git, .worktrees, .cache (IDLE_EXCLUDE). It is deliberately NOT
 * logs/HEAD or the index mtime.
 */
function idleSinceFor(entry, own, ctx) {
  const times = [];
  const transcript = transcriptMtime(entry.path, ctx.home, ctx.bytesBound);
  if (transcript !== null) times.push(transcript);
  const newest = newestEntryMtime(entry.path, ctx.bytesBound, IDLE_EXCLUDE);
  if (newest.mtime !== null) times.push(newest.mtime);
  const head = gitlib.headCommitTime(ctx.invoke, entry.path, ctx.gitEnv);
  if (head !== null) times.push(head * 1000);
  if (own && own.lastActivityAt !== null) times.push(own.lastActivityAt);
  if (times.length === 0) return null;
  return Math.max(...times);
}

/** merged = ancestor of origin/<default>, or contained in a salvage/* tag. */
function isMerged(entry, repo, ctx) {
  const ref = gitlib.originDefaultRef(ctx.invoke, repo, ctx.gitEnv);
  if (gitlib.isAncestor(ctx.invoke, entry.path, 'HEAD', ref, ctx.gitEnv) === true) return true;
  return gitlib.salvageTagContainsHead(ctx.invoke, entry.path, ctx.gitEnv);
}

/**
 * Report detail: for a `held` item, name the first 5 holders `[{pid, comm}]` so a
 * leftover process (an orphan `tail`, a stray shell) can be found and killed. Returns
 * `undefined` when the item is not held, so callers can skip the field entirely.
 */
function heldDetail(holders, reasons, absPath) {
  if (!reasons.includes(REASONS.held)) return undefined;
  if (typeof holders.holdersFor !== 'function') return [];
  return holders.holdersFor(absPath);
}

/**
 * Classify one registered worktree. Returns
 * `{ path, repo, branch, head, verdict, reasons, owner, idleSince, bytes?, holders? }`.
 */
function classifyWorktree(entry, ctx) {
  const reasons = [];
  const repo = entry.repo;
  const basename = path.basename(entry.path);

  if (entry.isMain) reasons.push(REASONS.main);
  if (isSelf(entry.path, ctx.cwd)) reasons.push(REASONS.self);
  // Only a direct child of <repo>/.claude/worktrees/ or <repo>/.memda/worktrees/
  // is in scope at all (the main worktree is at <repo> itself and is already `main`).
  if (reasons.length === 0 && !isInWorktreeNamespace(entry.path, repo)) reasons.push(REASONS.outOfScope);
  if (reasons.length === 0 && matchesProtectedGlob(basename, ctx.protectGlobs)) reasons.push(REASONS.protectedGlob);
  if (reasons.length === 0 && entry.locked) reasons.push(REASONS.locked);

  const own = ctx.ownership.lookup(entry.path);
  if (reasons.length === 0 && own.owned) {
    if (own.roleEm) reasons.push(REASONS.ownerEm);
    else if (!own.ended) reasons.push(REASONS.ownerLive);
  }

  let idleSince = null;
  // Expensive checks run only after every cheap rule has passed (the decision table's
  // "run only after the cheap checks pass"). Nested is inline with them because its
  // `.git` walk is bounded by depth, and a protected/live worktree never needs it.
  if (reasons.length === 0 && isNested(entry, ctx)) reasons.push(REASONS.nested);
  if (reasons.length === 0) {
    for (const reason of gitlib.worktreeStatus(ctx.invoke, entry.path, ctx.gitEnv).reasons) {
      reasons.push(reason);
    }
  }
  if (reasons.length === 0 && !isMerged(entry, repo, ctx)) reasons.push(REASONS.unmerged);
  if (reasons.length === 0 && ctx.holders.isHeld(entry.path)) reasons.push(REASONS.held);
  if (reasons.length === 0) {
    idleSince = idleSinceFor(entry, own, ctx);
    const cutoff = ctx.now() - ctx.idleHours * HOUR_MS;
    // A null idleSince means we could not prove idleness -- keep it (fail safe).
    if (idleSince === null || idleSince >= cutoff) reasons.push(REASONS.young);
  }

  const verdict = verdictFor(reasons);
  const result = {
    path: entry.path,
    repo,
    branch: entry.branch || (entry.detached ? '(detached)' : '(unknown)'),
    head: entry.headSha || null,
    verdict,
    reasons,
    owner: own.owned ? own.owners : null,
    idleSince,
  };
  if (verdict === 'remove') result.bytes = apparentBytes(entry.path, ctx.bytesBound).bytes;
  const holders = heldDetail(ctx.holders, reasons, entry.path);
  if (holders) result.holders = holders;
  return result;
}

/** True when the top level or any direct child of `dir` was touched within 24 h. */
function freshWithinDay(dir, nowMs) {
  const cutoff = nowMs - DAY_MS;
  const top = mtimeMsOrNull(dir);
  if (top !== null && top >= cutoff) return true;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    // expected: unreadable round dir -- not proof of freshness.
    return false;
  }
  return entries.some((name) => {
    const mtime = mtimeMsOrNull(path.join(dir, name));
    return mtime !== null && mtime >= cutoff;
  });
}

/** Repo roots at depth 0..maxDepth under `dir` (a dir containing a `.git` entry). */
function findGitRepoRoots(dir, maxDepth) {
  const roots = [];
  let frontier = [{ dir, depth: 0 }];
  while (frontier.length > 0) {
    const { dir: current, depth } = frontier.shift();
    if (fs.existsSync(path.join(current, '.git'))) {
      roots.push(current);
      continue; // a repo holds no nested repo for this check
    }
    if (depth >= maxDepth) continue;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      // expected: unreadable -- no nested repo found here.
      continue;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      if (entry.isDirectory() && !entry.isSymbolicLink()) frontier.push({ dir: path.join(current, entry.name), depth: depth + 1 });
    }
  }
  return roots;
}

/** A round dir holding a repo with a local branch not reachable from any remote. */
function hasUnpushedBranch(invoke, repoDir, env) {
  const branches = gitlib.tryGit(invoke, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: repoDir, env });
  if (!branches.ok) return false;
  for (const branch of branches.stdout.split('\n').map((line) => line.trim()).filter(Boolean)) {
    const unmerged = gitlib.tryGit(invoke, ['rev-list', branch, '--not', '--remotes'], { cwd: repoDir, env });
    if (unmerged.ok && unmerged.stdout.trim().length > 0) return true;
  }
  return false;
}

/** The `.lane/keep-rounds` names (one basename per line; `#` comments). */
function readKeepRounds(laneDir) {
  const file = path.join(laneDir, 'keep-rounds');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // expected: no keep-rounds file -- nothing is pinned by name.
    return new Set();
  }
  const names = new Set();
  for (const line of text.split('\n')) {
    const trimmed = line.replace(/#.*$/, '').trim();
    if (trimmed) names.add(trimmed);
  }
  return names;
}

/**
 * Classify the round dirs under `<worktreePath>/.lane`. Returns
 * `[{ path, worktreePath, verdict, reasons }]`. Non-round entries, `.lane/evidence`
 * and `.lane/briefs` are never returned.
 */
function classifyRounds(worktreePath, ctx) {
  const laneDir = path.join(worktreePath, '.lane');
  let entries;
  try {
    entries = fs.readdirSync(laneDir, { withFileTypes: true });
  } catch {
    // expected: no .lane dir -- no rounds.
    return [];
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && ROUND_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareRounds);
  const keptNewest = new Set(names.slice(0, ctx.keepRounds));
  const keptNamed = readKeepRounds(laneDir);

  const out = [];
  for (const name of names) {
    const abs = path.join(laneDir, name);
    const reasons = [];
    if (keptNewest.has(name)) reasons.push(REASONS.roundKeptNewest);
    if (keptNamed.has(name)) reasons.push(REASONS.roundKeptNamed);
    if (ctx.holders.isHeld(abs)) reasons.push(REASONS.held);
    if (freshWithinDay(abs, ctx.now())) reasons.push(REASONS.young);
    if (reasons.length === 0) {
      for (const repoDir of findGitRepoRoots(abs, 2)) {
        if (hasUnpushedBranch(ctx.invoke, repoDir, ctx.gitEnv)) {
          reasons.push(REASONS.roundUnpushed);
          break;
        }
      }
    }
    const verdict = verdictFor(reasons);
    const item = { path: abs, worktreePath, verdict, reasons };
    if (verdict === 'remove') item.bytes = apparentBytes(abs, ctx.bytesBound).bytes;
    const holders = heldDetail(ctx.holders, reasons, abs);
    if (holders) item.holders = holders;
    out.push(item);
  }
  return out;
}

/**
 * Classify the direct children of the cache dir. Returns
 * `[{ path, verdict, reasons, newestMtime }]`.
 */
function classifyScratch(cacheDir, ctx) {
  let entries;
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    // expected: no cache dir -- no scratch.
    return [];
  }
  const cutoff = ctx.now() - ctx.scratchDays * DAY_MS;
  const out = [];
  for (const entry of entries) {
    const abs = path.join(cacheDir, entry.name);
    const reasons = [];
    if (ctx.knownCacheEntries.has(entry.name)) reasons.push(REASONS.scratchKnown);
    if (ctx.holders.isHeld(abs)) reasons.push(REASONS.held);
    // An unknown top-level DIRECTORY is never removed -- it may be a cache this
    // repo did not produce (e.g. a 1 GiB VM image cache), and deleting it would be guessing
    // (tools/test-cache-retention.js#warnOrphanCacheDirs warns about exactly these, never removes
    // them). An unknown top-level FILE (agent logs such as wpNNN-commit.log) keeps the
    // remove path; known entries, symlinks and anything young are unchanged.
    const isDir = entry.isDirectory() && !entry.isSymbolicLink();
    let newestMtime = null;
    if (reasons.length === 0) {
      const walk = boundedNewestMtime(abs, ctx.scratchBound);
      newestMtime = walk.mtime;
      // Over the bound counts as young, as does a null (nothing to measure).
      if (walk.bounded || newestMtime === null || newestMtime >= cutoff) reasons.push(REASONS.scratchYoung);
      else if (isDir) reasons.push(REASONS.scratchUnknownDir);
    }
    const verdict = verdictFor(reasons);
    const item = { path: abs, verdict, reasons, newestMtime };
    // A reported unknown dir still carries its bytes so the report can show its size.
    if (verdict === 'remove' || reasons.includes(REASONS.scratchUnknownDir)) {
      item.bytes = apparentBytes(abs, ctx.bytesBound).bytes;
    }
    const holders = heldDetail(ctx.holders, reasons, abs);
    if (holders) item.holders = holders;
    out.push(item);
  }
  return out;
}

module.exports = {
  verdictFor,
  heldDetail,
  transcriptSlug,
  transcriptMtime,
  matchesProtectedGlob,
  isInWorktreeNamespace,
  isSelf,
  hasNestedGitRepo,
  isNested,
  idleSinceFor,
  isMerged,
  classifyWorktree,
  freshWithinDay,
  findGitRepoRoots,
  hasUnpushedBranch,
  readKeepRounds,
  classifyRounds,
  classifyScratch,
};
