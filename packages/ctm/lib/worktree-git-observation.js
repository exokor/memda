'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { filesystemFence, workspaceIncarnationV2 } = require('@memda/shared/storage/session-workspace-activity');
const { normalizeGitRemote } = require('@memda/shared/git-remote-key');
// merge-tree runs in the landing queue's shared scratch cwd (lib/landing/git.js): git's external
// merge driver writes its %O/%A/%B inputs as RELATIVE `.merge_file_*` names in git's cwd and
// unlinks them only on normal exit, so a merge-tree spawned with a worktree cwd can litter that
// worktree when its git is killed mid-driver.
const { openMergeTreeScratch } = require('./landing/git');
const { resolveIntegrationBase, countAgainstBase } = require('./integration-base');
const { workspaceStatKey } = require('./worktree-stat-key');
const MAX_MERGE_EFFECT_AHEAD = 500;
// Same bound lib/worktree-cwd.js's readSmallFile applies to these marker files; the pointer is
// a single short path, so anything larger is not a registration we should trust.
const MAX_POINTER_FILE_BYTES = 64 * 1024;

// The integration result carries, besides the old
// counts, exactly which base was counted — baseRef (the label a person reads), baseTarget (the branch
// NAME, so a consumer can ask "is this checkout the target branch?" without re-parsing the label),
// baseMode ('local'|'upstream'|'both'|null), baseOids, patchEquivalence (false when the diverged
// `--not` count ran with no patch dedupe), repoRoot, and — only when baseMode is 'upstream' —
// comparedRef (the ref the count stood on). Every one of them is null/[] — never a coerced number —
// when the comparison did not happen.
function integrationResult(state, fields) {
  const result = {
    state,
    baseRef: fields.baseRef ?? null,
    baseOid: fields.baseOid ?? null,
    rawAhead: null,
    rawBehind: null,
    patchUniqueCommits: null,
    patchBehind: null,
    mergeEffect: 'unknown',
    baseTarget: fields.baseTarget ?? null,
    baseMode: fields.baseMode ?? null,
    baseOids: fields.baseOids ?? [],
    patchEquivalence: fields.patchEquivalence ?? null,
    repoRoot: fields.repoRoot ?? null,
  };
  // Compatibility with main's lib/comparison-base.js result shape:
  // `comparedRef` names the ref the count actually stood on when the fresher base was the
  // branch's upstream — mode 'upstream', whose label is the upstream (`origin/main`). Absent for
  // every other mode (local, both, or a caller-named ref), so a consumer can tell "counted against the
  // upstream" from "counted against local" without re-deriving the rule. `baseRef` keeps the
  // label (the projection reads `baseTarget` for isMain), and in 'upstream' mode the two coincide.
  if (fields.baseMode === 'upstream') result.comparedRef = result.baseRef;
  return result;
}

function unknownIntegration(baseRef = null, baseOid = null) {
  return integrationResult('unknown', { baseRef, baseOid, baseOids: baseOid ? [baseOid] : [] });
}

function unavailableIntegration(baseRef = null, baseOid = null) {
  return integrationResult('unavailable', { baseRef, baseOid, baseOids: baseOid ? [baseOid] : [] });
}

// The base name a checkout that named none integrates into. The repository's DECLARED
// landing target is read through the same async, forking-free policy reader the watchdog stands on
// (lib/program/main-divergence.js#readLandingPolicy — never the synchronous lib/landing/config.js
// loader); a repo with no `.ctm.json`, or an unreadable one, answers null and it falls back to
// origin/HEAD → main → master. Requiring lazily keeps the explicit-base path (the worker cost test and
// every earlier caller) free of the landing modules' load cost.
async function landingTargetOf(cwd) {
  try {
    const { readLandingPolicy } = require('./program/main-divergence');
    const policy = await readLandingPolicy(cwd);
    const target = policy && typeof policy.target === 'string' ? policy.target.trim() : '';
    return target || null;
  } catch {
    /* expected: an invalid/unreadable .ctm.json is "no declared target", not an observation failure —
       the caller then resolves origin/HEAD → main → master exactly as resolveMainBranch would */
    return null;
  }
}

async function canonical(value) {
  return await fs.promises.realpath(value);
}

async function readPointerFile(file) {
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > MAX_POINTER_FILE_BYTES) return null;
    return await fs.promises.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

// The OPTIONAL
// portable-scope fact — the ACTUAL normalized origin remote of the repository being observed.
//
// Only the canonical key (packages/shared/git-remote-key.js) is published, never the credential-bearing URL
// Git stores: the raw settings value stays inside this function. An unset `remote.origin.url`, a
// checkout with no origin, a non-repository path and any Git failure all resolve to null — the
// ordinary Git observation is unaffected either way (the caller only asked for one extra fact).
async function readMemoryRemoteKey(cwd, git) {
  try {
    const raw = await git(cwd, ['--no-optional-locks', 'config', '--local', '--get', 'remote.origin.url']);
    return normalizeGitRemote(raw) || null;
  } catch {
    /* expected: absent setting / no origin / unreadable config is "no portable remote", not a failure */
    return null;
  }
}

function gitPathOutput(value) {
  // Git terminates these one-path commands with one newline. Do not trim: a
  // valid worktree path may itself contain newlines or surrounding whitespace.
  return String(value || '').endsWith('\n') ? String(value).slice(0, -1) : String(value || '');
}

// A `<root>/.git` FILE holds exactly `gitdir: <path>` plus one line terminator. The path may
// itself contain newlines and leading/trailing spaces, so only the literal prefix and ONE
// terminator are removed here — never `trim()`, which corrupts a legal path.
function parseGitDirPointer(value) {
  const text = String(value || '');
  const match = /^gitdir:[ \t]/.exec(text);
  if (!match) return null;
  const pointer = gitPathOutput(text.slice(match[0].length));
  return pointer.length ? pointer : null;
}

// The durable identity is only trustworthy when the administrative directory Git
// reports is the one Git registered for THIS checkout. Inodes alone can be reused, so this
// check gates legacy identity conversion. Git uses two registrations, and either one is a
// back-reference to the checkout that owns the administrative directory:
//   - linked worktree: `<gitDir>/gitdir` holds the path of `<root>/.git`;
//   - primary worktree / submodule: `<root>/.git` IS `<gitDir>` (directory) or is a file
//     naming it (`gitdir: …`).
async function verifyWorktreeBackReference({ root, gitDir }) {
  const rootDotGit = path.join(root, '.git');
  try {
    const backReference = await readPointerFile(path.join(gitDir, 'gitdir'));
    if (backReference != null) {
      const registered = gitPathOutput(backReference);
      return registered.length > 0 && await canonical(registered) === await canonical(rootDotGit);
    }
    // No inner catch here: a missing/unreadable `<root>/.git` rejects, and the outer
    // catch below turns that into the same refusal (false) a null return used to.
    const rootDotGitStat = await fs.promises.lstat(rootDotGit);
    if (rootDotGitStat.isDirectory()) return gitDir === rootDotGit;
    if (!rootDotGitStat.isFile()) return false;
    const pointer = parseGitDirPointer(await readPointerFile(rootDotGit));
    return !!pointer && await canonical(path.resolve(root, pointer)) === gitDir;
  } catch {
    return false;
  }
}

// The worker injects CTM's bounded argv-array Git runner. This module spawns nothing itself, so
// status/comparison work cannot accidentally run on the server; its merge-tree path hands the common
// dir and toplevel it already learned from the identity spawn to lib/landing/git.js
// openMergeTreeScratch, which then spawns nothing either.
module.exports = function createWorktreeGitObservation({
  git, gitStrict = git, parseStatusPorcelainV2, resolveMainBranch,
  statKey = workspaceStatKey, integrationMemoSize = 256,
}) {
  // Commits are immutable, so an integration result is a pure function of the triple
  // (baseRef, baseOid, checkout oid) — re-observing an unchanged worktree never needs the two
  // `rev-list` runs, the base tree `rev-parse` or `merge-tree` again. LRU, refreshed on a hit;
  // a capacity of 0 disables the memo.
  const memoCapacity = Number.isFinite(integrationMemoSize) && integrationMemoSize > 0
    ? Math.floor(integrationMemoSize) : 0;
  const integrationMemo = new Map();

  function integrationMemoHit(key) {
    if (!integrationMemo.has(key)) return null;
    const value = integrationMemo.get(key);
    integrationMemo.delete(key);
    integrationMemo.set(key, value);
    return { ...value };
  }

  function integrationMemoStore(key, value) {
    if (integrationMemo.has(key)) integrationMemo.delete(key);
    integrationMemo.set(key, { ...value });
    while (integrationMemo.size > memoCapacity) {
      integrationMemo.delete(integrationMemo.keys().next().value);
    }
  }

  // The counts + merge effect for a RESOLVED base (or an explicitly named ref). `spec.baseMode` is
  // null for a caller-named ref; countAgainstBase then treats it as a single base, exactly like today.
  async function integrationAgainst(cwd, checkout, spec, facts) {
    const memoKey = `${spec.bases.map(base => `${base.ref}@${base.oid}`).join(',')}\0${checkout.oid}`;
    const cachedIntegration = integrationMemoHit(memoKey);
    if (cachedIntegration) return cachedIntegration;
    const remember = (value) => {
      if (value.state === 'known') integrationMemoStore(memoKey, value);
      return value;
    };
    const result = integrationResult('unknown', {
      baseRef: spec.baseRef,
      baseOid: spec.bases.length === 1 ? spec.bases[0].oid : null,
      baseTarget: spec.baseTarget,
      baseMode: spec.baseMode,
      baseOids: spec.bases.map(base => base.oid),
      patchEquivalence: spec.patchEquivalence,
      repoRoot: facts.root || null,
    });
    const counts = await countAgainstBase({
      cwd,
      git,
      headOid: checkout.oid,
      base: { state: 'known', mode: spec.baseMode, bases: spec.bases },
    });
    // A comparison that could not run stays 'unknown' with every count null.
    if (counts.state !== 'known') return result;
    result.rawAhead = counts.rawAhead;
    result.rawBehind = counts.rawBehind;
    result.patchUniqueCommits = counts.patchUniqueCommits;
    result.patchBehind = counts.patchBehind;
    result.patchEquivalence = counts.patchEquivalence;
    result.state = 'known';
    if (result.rawAhead === 0) {
      result.mergeEffect = 'unchanged';
      return remember(result);
    }
    // 'both' (diverged) has no single base tree to merge into — the count above is the honest answer
    // and the merge effect stays unknown rather than being computed against a base we did not pick.
    if (result.rawAhead === null) return remember(result);
    if (result.rawAhead > MAX_MERGE_EFFECT_AHEAD) return remember(result);
    const baseOid = spec.bases[0].oid;
    let baseTree;
    try {
      baseTree = String(await git(cwd, ['--no-optional-locks', 'rev-parse', `${baseOid}^{tree}`])).trim();
    } catch {
      result.mergeEffect = 'unknown';
      return remember(result);
    }
    try {
      const scratch = openMergeTreeScratch(cwd, { commonDir: facts.commonDir, toplevel: facts.root });
      let mergedOut;
      try {
        mergedOut = await gitStrict(scratch.cwd,
          [...scratch.args, '--no-optional-locks', 'merge-tree', '--write-tree', baseOid, checkout.oid],
        );
      } finally {
        scratch.close();
      }
      const merged = String(mergedOut).trim().split('\n')[0];
      result.mergeEffect = merged && baseTree ? (merged === baseTree ? 'unchanged' : 'changes') : 'unknown';
    } catch (error) {
      result.mergeEffect = error?.originalCode === 1 || error?.code === 1 ? 'conflicts' : 'unknown';
    }
    return remember(result);
  }

  async function integration(cwd, checkout, requestedBaseRef, facts = {}) {
    if (!checkout || !checkout.oid || checkout.kind === 'unborn') {
      return unknownIntegration(requestedBaseRef || null, null);
    }
    // A caller that NAMED a base ref keeps today's single-ref behaviour byte for byte (the
    // worker cost test and every earlier caller stand on it). A caller that named none gets the
    // resolved landing base (local <T> vs its upstream) below.
    if (typeof requestedBaseRef === 'string' && requestedBaseRef.trim()) {
      const baseRef = requestedBaseRef.trim();
      let baseOid;
      try {
        baseOid = String(await git(cwd, ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`])).trim();
      } catch {
        return unavailableIntegration(baseRef, null);
      }
      if (!baseOid) return unavailableIntegration(baseRef, null);
      return integrationAgainst(cwd, checkout, {
        baseRef, baseTarget: null, baseMode: null, patchEquivalence: true,
        bases: [{ ref: baseRef, short: baseRef, oid: baseOid }],
      }, facts);
    }
    // The fresher of local <T> and its upstream. `facts.base` lets observeWorktree resolve it
    // ONCE and share the answer with its stat key; a direct caller resolves it here.
    let base = facts.base;
    if (!base) {
      base = await resolveIntegrationBase({ cwd: facts.root || cwd, git, target: await landingTargetOf(facts.root || cwd) });
    }
    if (!base || base.state !== 'known' || !base.bases.length) {
      return unavailableIntegration(base ? base.label || null : null, null);
    }
    return integrationAgainst(cwd, checkout, {
      baseRef: base.label, baseTarget: base.target, baseMode: base.mode,
      patchEquivalence: base.mode !== 'both',
      bases: base.bases,
    }, facts);
  }

  async function observeWorktree(cwd, integrationBaseRef, options = {}) {
    // The caller's private flag deciding whether this observation ALSO reads the
    // repository's actual origin remote, so a portable repository identity can be derived off the
    // serving thread instead of trusting a configured remote.
    //
    // `false` (the default, and what every earlier caller passes) is byte-for-byte the old
    // observation: same child count and the same published `workspace` shape. `true` adds exactly ONE
    // Git command, inside the existing before/after fence, and exactly one field. The flag is forced
    // to a strict boolean by the worker dispatch, so a caller cannot smuggle any other value in, and
    // it is never a new env knob: the serving caller decides it per observation from the CURRENT
    // configuration (server/init/11.js) — with no explicit registration the extra command is not
    // spent at all, and it is never per MCP read.
    const collectMemoryRemote = options?.collectMemoryRemote === true;
    // `rev-parse` answers several queries in one spawn, one line each, in argv order. The
    // three identity facts never disagree, so three child processes for them was pure overhead.
    const [identityOut, statusOut] = await Promise.all([
      git(cwd, ['--no-optional-locks', 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']),
      git(cwd, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=no']),
    ]);
    // One output, one trailing newline: drop exactly that before splitting into the per-query
    // lines, never `trim()` (a path may legally begin or end with whitespace).
    const identityText = String(identityOut ?? '');
    const identityBody = identityText.endsWith('\n') ? identityText.slice(0, -1) : identityText;
    const identityLines = identityBody.split('\n');
    // Three queries print three lines — unless a path itself contains a newline, which Git
    // permits (`--separate-git-dir`; the repo's own tests build one). The lines then cannot say
    // where one fact ends and the next begins, so ask for those three facts one at a time
    // rather than guess. Normal checkouts never take this branch.
    const facts = identityLines.length === 3
      ? identityLines.map(gitPathOutput)
      : (await Promise.all([
        git(cwd, ['--no-optional-locks', 'rev-parse', '--show-toplevel']),
        git(cwd, ['--no-optional-locks', 'rev-parse', '--absolute-git-dir']),
        git(cwd, ['--no-optional-locks', 'rev-parse', '--git-common-dir']),
      ])).map(gitPathOutput);
    if (!facts[0] || !facts[1] || !facts[2]) {
      throw Object.assign(new Error('Git repository facts are incomplete'), { code: 'GIT_OBSERVATION_FACTS_UNAVAILABLE' });
    }
    const root = await canonical(facts[0]);
    const gitDir = await canonical(facts[1]);
    const commonDir = await canonical(path.isAbsolute(facts[2]) ? facts[2] : path.resolve(cwd, facts[2]));
    // One base name for the whole collection: the stat key read before and after, and
    // `integration` itself, must agree on which ref they are watching.
    const requestedBase = typeof integrationBaseRef === 'string' && integrationBaseRef.trim() ? integrationBaseRef.trim() : null;
    // Resolved ONCE and shared with `integration` below, so the stats and the count stand on the
    // same refs. A caller-named ref keeps its own spelling (today's behaviour); otherwise the base is
    // the fresher of local <T> and its upstream, labelled ('main', 'origin/main', or
    // 'main or origin/main') the way a person reads it. `refs/remotes/origin/main` is exactly the ref
    // the stat key then fingerprints, so a fetch that moves the base moves the gate too.
    const resolvedBase = requestedBase
      ? null
      : await resolveIntegrationBase({ cwd: root, git, target: await landingTargetOf(root) });
    const baseName = requestedBase
      || (resolvedBase && resolvedBase.state === 'known'
        ? resolvedBase.label
        : await Promise.resolve(resolveMainBranch(root)).catch(() => ''));
    // A caller-named ref keeps the name-based stat (today's behaviour). A resolved base
    // passes its FULL ref paths, so `mode:'both'` (label `main or origin/main`, which names no ref)
    // still moves the gate when EITHER base moves — the label cannot be stat'd, the refs can.
    const statKeyInput = requestedBase || !(resolvedBase && resolvedBase.state === 'known')
      ? { root, gitDir, commonDir, baseRef: baseName }
      : { root, gitDir, commonDir, baseRefs: resolvedBase.bases.map(base => base.ref) };
    const keyBefore = await statKey(statKeyInput);
    const [gitDirStat, rootStat] = await Promise.all([fs.promises.stat(gitDir), fs.promises.stat(root)]);
    const linkedWorktreeVerified = await verifyWorktreeBackReference({ root, gitDir });
    if (!linkedWorktreeVerified) {
      throw Object.assign(new Error('Git administrative directory is not registered to this checkout'), {
        code: 'GIT_OBSERVATION_IDENTITY_UNVERIFIED',
      });
    }
    const status = parseStatusPorcelainV2(statusOut);
    if (!status.checkout || !status.checkout.kind) {
      throw Object.assign(new Error('Git status omitted branch identity'), { code: 'GIT_OBSERVATION_CHECKOUT_UNAVAILABLE' });
    }
    const tracked = {
      state: 'known', dirtyPaths: status.changed, staged: status.staged,
      unstaged: status.unstaged, conflicts: status.conflicts,
    };
    const integrationReading = await integration(root, status.checkout, requestedBase, {
      commonDir, root, ...(resolvedBase ? { base: resolvedBase } : {}),
    });
    // Inside the fence, so a config mutation made while the observation ran is caught by the
    // stat-key re-read below (the key now stamps both config files).
    const memoryRemoteKey = collectMemoryRemote ? await readMemoryRemoteKey(root, git) : null;
    // The durable identity is the inode pair observed BEFORE any of the work above. An
    // administrative directory or checkout directory replaced mid-collection would otherwise
    // publish an identity that no longer describes the tree we just read (HEAD ref/OID can be
    // identical across the replacement), so re-stat and re-verify the whole fence.
    const [gitDirStatAfter, rootStatAfter] = await Promise.all([fs.promises.stat(gitDir), fs.promises.stat(root)]);
    if (filesystemFence(gitDirStatAfter, rootStatAfter) !== filesystemFence(gitDirStat, rootStat)
      || !await verifyWorktreeBackReference({ root, gitDir })) {
      throw Object.assign(new Error('Git administrative directory was replaced while Git observation was collected'), {
        code: 'GIT_OBSERVATION_IDENTITY_UNVERIFIED',
      });
    }
    // (after the fence, so a replaced administrative directory keeps its specific code): the second `status` and the second base
    // `rev-parse` existed only to notice that the checkout or the base moved mid-collection.
    // Two readings of the same stat key notice exactly that — every git action moves it —
    // for a stat probe instead of a second child process.
    if (await statKey(statKeyInput) !== keyBefore) {
      throw Object.assign(new Error('Checkout changed while Git observation was collected'), { code: 'GIT_OBSERVATION_STALE' });
    }
    return {
      // Git-dir identity changes when an administrative directory is replaced; root
      // identity covers a primary worktree whose `.git` directory is retained while
      // the checkout directory itself is recreated.
      // The durable incarnation excludes st_dev (reboot-stable); the full
      // device/inode tuple stays observation-local in `filesystemFence`.
      workspace: {
        root, gitDir, commonDir, key: `${commonDir}\0${gitDir}`,
        incarnation: workspaceIncarnationV2(gitDirStat.ino, rootStat.ino),
        filesystemFence: filesystemFence(gitDirStat, rootStat),
        linkedWorktreeVerified,
        // Present only when the caller asked for it, so the default observation keeps its old shape.
        ...(collectMemoryRemote ? { memoryRemoteKey } : {}),
      },
      checkout: status.checkout,
      tracked,
      untracked: { state: 'not-requested', paths: null },
      integration: integrationReading,
      collectedAt: new Date().toISOString(),
    };
  }

  return { observeWorktree };
};
