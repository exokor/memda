'use strict';

// The ONE reading of "what does this
// branch integrate into?" that every count chip stands on.
//
// WHY IT EXISTS. A session's ↑N chip was counted against local `main`, always. On a box that only
// FORWARDS landings (box-a, local main far behind origin/main) that number is fiction:
// a branch cut from origin/main and holding nothing of its own reads as ↑278. On an integrator box the
// opposite is true — landings sit on local main before they are published — so counting against
// origin/main would report landed-but-unpublished work as unlanded. Neither ref is "the" base without
// knowing the box; this module picks the fresher of the two, so both topologies are right at once.
//
// This module only COUNTS. It never fetches, never fast-forwards and never touches the landing
// queue's merge target (lib/landing/config.js#resolveMainBranch and the queue are untouched).
//
// The module is pure and spawns nothing itself: the caller injects `git`.

// Every git action from a read path runs with --no-optional-locks so a background observation can
// never take an optional lock out from under a write (the repo's standing rule for probe git).
const NO_OPTIONAL_LOCKS = '--no-optional-locks';

function trimOut(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

// Git's argv-array runner contract (see lib/program/main-divergence.js#createGitRunner and
// server/git-utils/part-01.js#gitStrict): `git(cwd, argv) -> Promise<stdout>`; it REJECTS when git
// exits non-zero and the rejection carries `error.code` = the process exit status. That is what makes
// `merge-base --is-ancestor` (0 = ancestor, 1 = not) and `rev-parse --verify --quiet` (1 = missing)
// readable answers here instead of errors.
function exitCodeOf(error) {
  const code = error && error.code;
  return Number.isInteger(code) ? code : null;
}

function parsePair(value) {
  const parts = trimOut(value).split(/\s+/);
  if (parts.length < 2 || !parts.every(part => /^\d+$/.test(part))) return null;
  return { left: Number(parts[0]), right: Number(parts[1]) };
}

/** Strip `refs/heads/` or `refs/remotes/` so a ref reads the way a person writes it. */
function shortRefName(ref) {
  return String(ref || '').replace(/^refs\/heads\//, '').replace(/^refs\/remotes\//, '');
}

/** A target naming a ref (`refs/heads/main`) is reduced to its branch name; a bare name is kept. */
function normalizeTargetName(value) {
  const name = trimOut(value);
  if (!name) return '';
  return name.startsWith('refs/heads/') ? name.slice('refs/heads/'.length) : name;
}

// `rev-parse --verify --quiet <ref>^{commit}`: the OID, or null when the ref does not exist / is not a
// commit. Exit 1 is git's "no such ref" answer; any other exit is a real failure and propagates.
async function refOid(cwd, git, ref) {
  try {
    return trimOut(await git(cwd, [NO_OPTIONAL_LOCKS, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) || null;
  } catch (error) {
    if (exitCodeOf(error) === 1) return null;
    throw error;
  }
}

// `git config --get <key>`: the value, or null when the key is unset (exit 1).
async function configGet(cwd, git, key) {
  try {
    return trimOut(await git(cwd, [NO_OPTIONAL_LOCKS, 'config', '--get', key])) || null;
  } catch (error) {
    if (exitCodeOf(error) === 1) return null;
    throw error;
  }
}

// 0 = ancestor (or equal), 1 = not, anything else = a real failure that must not be read as an answer.
async function isAncestor(cwd, git, ancestorOid, descendantOid) {
  try {
    await git(cwd, [NO_OPTIONAL_LOCKS, 'merge-base', '--is-ancestor', ancestorOid, descendantOid]);
    return true;
  } catch (error) {
    if (exitCodeOf(error) === 1) return false;
    throw error;
  }
}

// T is the caller's landing target when it names one, else origin/HEAD's short name with its
// remote stripped, else `main`, else `master` — the same order _resolveMainBranchUncached uses so a
// repo that never sets origin/HEAD keeps today's answer.
async function resolveTargetName(cwd, git, target) {
  const explicit = normalizeTargetName(target);
  if (explicit) return explicit;
  const originHead = await refNameOrNull(cwd, git, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead) {
    const slash = originHead.indexOf('/');
    const name = slash >= 0 ? originHead.slice(slash + 1) : originHead;
    if (name) return name;
  }
  for (const candidate of ['main', 'master']) {
    if (await refOid(cwd, git, `refs/heads/${candidate}`)) return candidate;
  }
  return 'main';
}

// A `--quiet` symbolic-ref read: exit 1 (no origin/HEAD) answers null, any other exit propagates so the
// caller can report `git_error` rather than silently inventing a target.
async function refNameOrNull(cwd, git, argv) {
  try {
    return trimOut(await git(cwd, [NO_OPTIONAL_LOCKS, ...argv])) || null;
  } catch (error) {
    if (exitCodeOf(error) === 1) return null;
    throw error;
  }
}

// U: T's configured upstream (`branch.<T>.remote` + `branch.<T>.merge`), else `refs/remotes/origin/<T>`.
// A `.` remote means "the same repository", i.e. the local ref the merge names.
async function upstreamRefFor(cwd, git, targetName) {
  const remote = await configGet(cwd, git, `branch.${targetName}.remote`);
  const merge = await configGet(cwd, git, `branch.${targetName}.merge`);
  if (remote && merge) {
    const branch = merge.replace(/^refs\/heads\//, '');
    if (branch) return remote === '.' ? `refs/heads/${branch}` : `refs/remotes/${remote}/${branch}`;
  }
  return `refs/remotes/origin/${targetName}`;
}

function knownBase(target, mode, bases) {
  // The label names the ref(s) actually counted, using git's own short spelling.
  return { state: 'known', target, mode, bases, label: bases.map(b => b.short).join(' or ') };
}

function unavailableBase(target, reason) {
  return { state: 'unavailable', target: target || '', mode: null, bases: [], label: '', reason };
}

/**
 * Resolve the integration base for `cwd` — the fresher of local `<T>` and `<T>`'s upstream.
 *
 * @param {{ cwd: string, git: (cwd: string, argv: string[]) => Promise<string>, target?: string|null }} opts
 *   `target`: the landing target name when the caller knows one; otherwise origin/HEAD → main → master.
 * @returns {Promise<{
 *   state: 'known'|'unavailable', target: string, mode: 'local'|'upstream'|'both'|null,
 *   bases: Array<{ ref: string, short: string, oid: string }>, label: string,
 *   reason?: 'no_target_ref'|'git_error'
 * }>}
 */
async function resolveIntegrationBase({ cwd, git, target } = {}) {
  let targetName;
  try {
    targetName = await resolveTargetName(cwd, git, target);
  } catch {
    return unavailableBase(normalizeTargetName(target), 'git_error');
  }
  const localRef = `refs/heads/${targetName}`;
  let upstreamRef = null;
  let localOid = null;
  let upstreamOid = null;
  try {
    upstreamRef = await upstreamRefFor(cwd, git, targetName);
    localOid = await refOid(cwd, git, localRef);
    upstreamOid = await refOid(cwd, git, upstreamRef);
  } catch {
    // A repository this process cannot read is "cannot count", never a fabricated number.
    return unavailableBase(targetName, 'git_error');
  }
  // Neither candidate exists: no base, and the caller renders nothing.
  if (!localOid && !upstreamOid) return unavailableBase(targetName, 'no_target_ref');
  if (!upstreamOid) return knownBase(targetName, 'local', [{ ref: localRef, short: targetName, oid: localOid }]);
  if (!localOid) return knownBase(targetName, 'upstream', [{ ref: upstreamRef, short: shortRefName(upstreamRef), oid: upstreamOid }]);
  let localIsAncestor;
  let upstreamIsAncestor = false;
  try {
    // Local not newer than upstream (including equal) → upstream is the fresher base.
    localIsAncestor = await isAncestor(cwd, git, localOid, upstreamOid);
    if (!localIsAncestor) upstreamIsAncestor = await isAncestor(cwd, git, upstreamOid, localOid);
  } catch {
    return unavailableBase(targetName, 'git_error');
  }
  if (localIsAncestor) {
    return knownBase(targetName, 'upstream', [{ ref: upstreamRef, short: shortRefName(upstreamRef), oid: upstreamOid }]);
  }
  if (upstreamIsAncestor) {
    return knownBase(targetName, 'local', [{ ref: localRef, short: targetName, oid: localOid }]);
  }
  // Diverged (the rare case): count against BOTH, and record that no patch dedupe ran.
  return knownBase(targetName, 'both', [
    { ref: localRef, short: targetName, oid: localOid },
    { ref: upstreamRef, short: shortRefName(upstreamRef), oid: upstreamOid },
  ]);
}

/**
 * Count `headOid`'s commits that are not on `base` (a resolveIntegrationBase result).
 *
 * Single base: the existing patch-aware pair — raw `--left-right --count` plus
 * `--cherry-mark --no-merges --left-right` (patch-equivalent commits are not unique). `mode:'both'`:
 * `rev-list --count --no-merges HEAD --not L U`, with `patchEquivalence:false` so a consumer never
 * presents that number as patch-deduped.
 *
 * @returns {Promise<{ state:'known'|'unavailable', rawAhead:number|null, rawBehind:number|null,
 *   patchUniqueCommits:number|null, patchBehind:number|null, patchEquivalence:boolean }>}
 */
async function countAgainstBase({ cwd, git, headOid, base } = {}) {
  const unavailable = (patchEquivalence) => ({
    state: 'unavailable', rawAhead: null, rawBehind: null,
    patchUniqueCommits: null, patchBehind: null, patchEquivalence,
  });
  if (!base || base.state !== 'known' || !Array.isArray(base.bases) || base.bases.length === 0) {
    return unavailable(true);
  }
  const head = trimOut(headOid);
  if (!head) return unavailable(base.mode !== 'both');
  if (base.mode === 'both') {
    try {
      const oids = base.bases.map(b => b.oid);
      const count = Number(trimOut(await git(cwd, [
        NO_OPTIONAL_LOCKS, 'rev-list', '--count', '--no-merges', head, '--not', ...oids,
      ])));
      if (!Number.isFinite(count)) return unavailable(false);
      return {
        state: 'known', rawAhead: null, rawBehind: null,
        patchUniqueCommits: count, patchBehind: null, patchEquivalence: false,
      };
    } catch {
      return unavailable(false);
    }
  }
  const sym = `${base.bases[0].oid}...${head}`;
  let raw;
  let patch;
  try {
    raw = parsePair(await git(cwd, [NO_OPTIONAL_LOCKS, 'rev-list', '--left-right', '--count', sym]));
    patch = parsePair(await git(cwd, [NO_OPTIONAL_LOCKS, 'rev-list', '--count', '--cherry-mark', '--no-merges', '--left-right', sym]));
  } catch {
    return unavailable(true);
  }
  if (!raw || !patch) return unavailable(true);
  return {
    state: 'known', rawBehind: raw.left, rawAhead: raw.right,
    patchBehind: patch.left, patchUniqueCommits: patch.right, patchEquivalence: true,
  };
}

module.exports = { resolveIntegrationBase, countAgainstBase };
