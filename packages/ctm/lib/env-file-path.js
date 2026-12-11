'use strict';

// The one env file this process reads and writes. Same condition as the dotenv loader at the top of server.js:
// a server that would not READ the repo-root .env must not WRITE it either.
//
// The
// path returned here is a CANONICAL regular-file target. A managed installation keeps
// `releases/<slot>/.env`, `.staging/<stage>/.env`, `<install>/current/.env` and (once
// installCompatibilityLinks has run) `<install>/.env` as symlinks into the ONE shared config file
// `<install>/.state/config/.env`. Writing "through" one of those names made the inner tmp+rename
// of atomic-write.js replace the LINK with a regular file, so the shared file and the root/next-slot
// readers diverged. resolveWritableEnvFilePath() therefore resolves the link chain to one absolute
// physical target first, and every writer reads and atomically replaces THAT file. Pure filesystem
// topology only: lstat/stat/realpath/readlink, no mkdir, no file reads, no content rewriting and
// no lock protocol.
//
// Ownership is deliberately the narrowest one that still supports every legitimate layout:
//   canonical install root  ⊃  canonical `.state`  ⊃  canonical `.state/config`  ⊃  shared `.env`
// The shared `.env` may itself be a link, but only to another existing regular file INSIDE the
// canonical config directory. A `.state` or `.state/config` that escapes its own owner refuses.
// The install root itself may be a user alias; its canonical path is the anchor, and children must
// stay inside it. A CHILD alias (current/previous) is validated as a pointer of the ORIGINAL
// install root before any realpath substitution, so a child alias can never switch owners or
// downgrade a recognizable managed layout to flat.
//
// Recognition: a prospective install root needs paired controls:
// a release-group entry (`releases`/`.staging`) with a `.state` entry, or a `current`/`previous`
// SYMLINK with a release-group entry. Once recognized, broken targets and wrong control types
// refuse instead of downgrading to flat. A lone folder name (`releases`, `.staging`, or an
// unrelated regular `current`/`previous`) without its paired controls stays flat.
//
// Every refusal is ENV_CONFIG_LINK_INVALID with a generic, non-secret message. A
// dangling/looped/nonregular/inaccessible path — or, inside a recognized managed installation, a
// link that does not resolve to the owned shared .env — never falls back to a default file:
// silently selecting a different file is precisely the split this module exists to prevent.
const fs = require('node:fs');
const path = require('node:path');
const { isHermeticTestEnv } = require('./hermetic-agent-launch-guard');
// The platform seam's own win32 constant, so the flavor is never spelled by hand here.
const fsPath = require('@memda/shared/platform/fs-path.js');

const ENV_CONFIG_LINK_INVALID = 'ENV_CONFIG_LINK_INVALID';
const ENV_FILE_NAME = '.env';
// Mirrors the release tooling's slot-id / release-control invariants. The CTM runtime must not import
// the release-control code, so the literal path contract is duplicated here rather than shared.
const SLOT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// The release stage is named `${slotId}-${process.pid}-${10 lowercase hex}`.
// The generated stage name is LONGER than a bare slot id (a valid 128-char slot yields a ~148-char
// stage child), so the stage contract is parsed anchored instead of reusing SLOT_ID on the whole name.
const STAGING_CHILD = /^(.+)-([1-9][0-9]*)-([0-9a-f]{10})$/;
const RELEASE_GROUP_NAMES = ['releases', '.staging'];
const POINTER_NAMES = ['current', 'previous'];
// ENOENT/ENOTDIR are the only codes that mean "this component is genuinely absent"; the walk-up
// below treats them as "keep looking at the parent". Everything else (ELOOP, EACCES, EPERM, ...)
// on an entry that EXISTS is a refusal, never a reason to fall back to a different file.
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

// Source-fixed bound on the synchronous METADATA work one resolution may do (lstat/stat/realpath/
// readlink API calls, not OS syscalls or elapsed time). Fixed release controls use a small set of
// paths, while each missing ancestor adds two API calls. The cap prevents a deep missing-path walk
// from accumulating unbounded synchronous metadata work.
// Every PUBLIC resolveWritableEnvFilePath call gets its OWN private context; there is no module
// counter, no cache between operations, no runtime flag or option to raise the bound.
const MAX_ENV_PATH_METADATA_CALLS = 256;

function invalidEnvConfigLink() {
  const error = new Error('The .env configuration path is not a resolvable managed configuration file.');
  error.code = ENV_CONFIG_LINK_INVALID;
  return error;
}

function createMetadataContext() {
  return { calls: 0 };
}

// Charge BEFORE the call: the (MAX+1)-th attempt refuses without performing any further I/O, using
// the same fixed, path-free error every other topology refusal uses.
function chargeMetadata(context) {
  if (!context || context.calls >= MAX_ENV_PATH_METADATA_CALLS) throw invalidEnvConfigLink();
  context.calls += 1;
}

function lstatOrNull(target, context) {
  chargeMetadata(context);
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (ABSENT_CODES.has(error?.code)) return null;
    throw invalidEnvConfigLink();
  }
}

function statOrNull(target, context) {
  chargeMetadata(context);
  try {
    return fs.statSync(target);
  } catch (error) {
    if (ABSENT_CODES.has(error?.code)) return null;
    throw invalidEnvConfigLink();
  }
}

function realpathOrNull(target, context) {
  chargeMetadata(context);
  try {
    return fs.realpathSync(target);
  } catch (error) {
    if (ABSENT_CODES.has(error?.code)) return null;
    throw invalidEnvConfigLink();
  }
}

function isWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

// Canonicalize `absolute` without creating anything. Returns { canonical, exists, isDirectory }:
//   - the leaf exists -> `canonical` is the fully symlink-resolved path (the physical file);
//   - the leaf is a genuinely absent NONLINK path -> `canonical` is the canonical nearest
//     existing DIRECTORY ancestor with the missing segments appended verbatim (no mkdir).
// A path with an existing entry that cannot be resolved (dangling/looped symlink, a regular file
// used as a directory, an unreadable component) is a typed refusal.
function resolveExistingOrMissing(absolute, context) {
  const pending = [];
  let current = path.resolve(absolute);
  for (;;) {
    const real = realpathOrNull(current, context);
    if (real !== null) {
      const base = statOrNull(real, context);
      if (!base) throw invalidEnvConfigLink();
      if (pending.length === 0) return { canonical: real, exists: true, isDirectory: base.isDirectory() };
      if (!base.isDirectory()) throw invalidEnvConfigLink();
      return { canonical: path.join(real, ...pending), exists: false, isDirectory: false };
    }
    // Unresolvable: if an entry exists here it is a dangling/looped link (the kernel reports
    // ENOENT for a link whose target is missing), never an "absent leaf" we may create.
    if (lstatOrNull(current, context)) throw invalidEnvConfigLink();
    const parent = path.dirname(current);
    if (parent === current) throw invalidEnvConfigLink();
    pending.unshift(path.basename(current));
    current = parent;
  }
}

function entryExists(target, context) {
  return !!lstatOrNull(target, context);
}

// Recognition only: which release-group entry, if any, this prospective install root has.
function releaseGroupEntry(installRoot, context) {
  for (const name of RELEASE_GROUP_NAMES) {
    const entry = path.join(installRoot, name);
    if (entryExists(entry, context)) return entry;
  }
  return null;
}

// Concrete managed evidence is a PAIRED control:
//   release-group entry AND a `.state` entry, or
//   release-group entry AND a `current`/`previous` SYMLINK.
// A release group plus a plain regular file named `current`/`previous` and no `.state` is NOT
// evidence — a bare folder name, or a bare name that is not a pointer, stays flat.
// Within an established pair the entries deliberately count even when broken or of the wrong type:
// recognition then decides "this is a managed layout, validate it", and validation REFUSES — it
// never downgrades a recognizable managed layout to flat.
function hasManagedEvidence(installRoot, context) {
  if (!releaseGroupEntry(installRoot, context)) return false;
  if (entryExists(path.join(installRoot, '.state'), context)) return true;
  return POINTER_NAMES.some((name) => {
    const entry = lstatOrNull(path.join(installRoot, name), context);
    return !!entry && entry.isSymbolicLink();
  });
}

// Canonical anchor of a directory path without creating anything. The install root itself may be a
// user alias: its canonical path is the anchor and every descendant must stay inside it.
function canonicalAnchor(target, context) {
  const info = resolveExistingOrMissing(target, context);
  if (info.exists && !info.isDirectory) throw invalidEnvConfigLink();
  return info.canonical;
}

// The ONE shared .env every alias of this installation must resolve to, plus the exact containment
// chain that authorizes it: canonical install root ⊃ canonical `.state` ⊃ canonical
// `.state/config` ⊃ shared `.env` (whose own chain may link only INSIDE canonical config).
// Creation-allowed for a genuinely missing nonlink leaf/dir; nothing here creates anything.
function sharedLeafOfInstallation(installRoot, context) {
  const installAnchor = canonicalAnchor(installRoot, context);
  const stateDir = path.join(installRoot, '.state');
  const state = resolveExistingOrMissing(stateDir, context);
  if (!state.exists || !state.isDirectory) throw invalidEnvConfigLink();
  if (!isWithin(installAnchor, state.canonical)) throw invalidEnvConfigLink();
  const configDir = path.join(stateDir, 'config');
  const config = resolveExistingOrMissing(configDir, context);
  if (config.exists && !config.isDirectory) throw invalidEnvConfigLink();
  if (!isWithin(state.canonical, config.canonical)) throw invalidEnvConfigLink();
  const leaf = resolveExistingOrMissing(path.join(configDir, ENV_FILE_NAME), context);
  if (leaf.exists) {
    const stat = statOrNull(leaf.canonical, context);
    if (!stat || !stat.isFile()) throw invalidEnvConfigLink();
    if (!isWithin(config.canonical, leaf.canonical)) throw invalidEnvConfigLink();
  }
  return leaf.canonical;
}

function assertOwnedChildDirectory(installRoot, childDir, context) {
  const installAnchor = canonicalAnchor(installRoot, context);
  const child = resolveExistingOrMissing(childDir, context);
  if (!child.exists || !child.isDirectory) throw invalidEnvConfigLink();
  if (!isWithin(installAnchor, child.canonical)) throw invalidEnvConfigLink();
}

function isStagingChildName(name) {
  const match = STAGING_CHILD.exec(String(name || ''));
  if (!match) return false;
  return SLOT_ID.test(match[1]);
}

// `<install>/releases/<slot>/.env` or `<install>/.staging/<stage>/.env`: exactly one child below the
// installation's release-control directory, with the paired managed evidence present, physically
// inside the canonical installation.
function literalSlotOwner(absolute, context) {
  const slotDir = path.dirname(absolute);
  const groupDir = path.dirname(slotDir);
  const groupName = path.basename(groupDir);
  if (!RELEASE_GROUP_NAMES.includes(groupName)) return null;
  const installRoot = path.dirname(groupDir);
  if (!hasManagedEvidence(installRoot, context)) return null;
  const childName = path.basename(slotDir);
  if (groupName === 'releases') {
    if (!SLOT_ID.test(childName)) throw invalidEnvConfigLink();
  } else if (!isStagingChildName(childName)) {
    throw invalidEnvConfigLink();
  }
  assertOwnedChildDirectory(installRoot, slotDir, context);
  return installRoot;
}

// A `current`/`previous` pointer of the ORIGINAL install root. The pointer is read and validated
// against the ORIGINAL root (lexically named before any realpath), so a child alias can neither
// switch owners nor turn an invalid managed pointer into a flat path.
function validatePointer(installRoot, name, context) {
  const linkPath = path.join(installRoot, name);
  const entry = lstatOrNull(linkPath, context);
  if (!entry || !entry.isSymbolicLink()) throw invalidEnvConfigLink();
  let pointer;
  chargeMetadata(context);
  try {
    pointer = fs.readlinkSync(linkPath);
  } catch {
    throw invalidEnvConfigLink();
  }
  if (path.isAbsolute(pointer)) throw invalidEnvConfigLink();
  const parts = pointer.split('/').filter((part) => part !== '');
  if (parts.some((part) => part === '.' || part === '..')) throw invalidEnvConfigLink();
  if (parts.length !== 2 || parts[0] !== 'releases' || !SLOT_ID.test(parts[1])) throw invalidEnvConfigLink();
  const slotDir = path.join(installRoot, 'releases', parts[1]);
  assertOwnedChildDirectory(installRoot, slotDir, context);
  return { slotId: parts[1], slotDir };
}

// `<install>/current/.env` (or previous): the alias NAME is purely lexical, and the pointer is
// validated as a pointer of that same installation.
function aliasedPointerOwner(absolute, context) {
  const aliasDir = path.dirname(absolute);
  const aliasName = path.basename(aliasDir);
  if (!POINTER_NAMES.includes(aliasName)) return null;
  const installRoot = path.dirname(aliasDir);
  if (!hasManagedEvidence(installRoot, context)) return null;
  validatePointer(installRoot, aliasName, context);
  return installRoot;
}

// `<install>/.env` gets a managed expectation ONLY while it is a compatibility symlink and
// `current` is a valid, owned `releases/<slot>` pointer of the same installation. A root REGULAR
// `.env` is the intentional adoption intermediate state and stays legacy; an ordinary flat/external
// user symlink (including one beside an unrelated `current` file with no paired controls) stays flat.
function compatLinkOwner(absolute, context) {
  const entry = lstatOrNull(absolute, context);
  if (!entry || !entry.isSymbolicLink()) return null;
  const installRoot = path.dirname(absolute);
  if (!hasManagedEvidence(installRoot, context)) return null;
  validatePointer(installRoot, 'current', context);
  return installRoot;
}


// Shared INTERNAL owner inference — always derived from the ORIGINAL input path, independently of
// any caller-supplied expectation, so a direct library caller (options.envPath) cannot bypass or
// replace the managed owner of the path it is actually writing through.
function inferManagedSharedLeaf(absolute, context) {
  if (path.basename(absolute) !== ENV_FILE_NAME) return null;
  const installRoot = literalSlotOwner(absolute, context)
    || aliasedPointerOwner(absolute, context)
    || compatLinkOwner(absolute, context);
  if (!installRoot) return null;
  return sharedLeafOfInstallation(installRoot, context);
}

// How far above a chosen `.env` an installation root is looked for on win32. A managed layout can
// name the leaf from four depths (`<install>/.env`, `<install>/current/.env`, `releases/<slot>/.env`,
// `.staging/<stage>/.env`), so 4 is the complete bound.
const WIN32_MANAGED_WALK_DEPTH = 4;

/** Is `aliasDir` one of a managed installation's OWN `.env` alias containers? The install root
 *  itself, a `current`/`previous` pointer, or a `releases/<slot>` / `.staging/<stage>` child -- the
 *  same four names POSIX reaches through links. A `.env` anywhere else under a managed root is NOT an
 *  alias and keeps the caller's chosen path (no silent redirect of a user's own file). */
function isManagedAliasDir(installRoot, aliasDir) {
  const relative = path.relative(installRoot, aliasDir);
  if (relative === '') return true;
  const parts = relative.split(path.sep);
  if (parts.length === 1) return POINTER_NAMES.includes(parts[0]);
  if (parts.length === 2) return RELEASE_GROUP_NAMES.includes(parts[0]);
  return false;
}

/**
 * (native Windows): a managed installation keeps the ONE shared config leaf
 * `<install>/.state/config/.env` on win32 too, but its compatibility names are NOT links there (a
 * file symlink needs Developer Mode or elevation), so the POSIX literal/pointer chain has nothing to
 * walk. Recognition is topological instead, and it converges on the same owner: the nearest ancestor
 * that carries the same PAIRED control the POSIX path requires -- a release-group entry
 * (`releases`/`.staging`) AND a `.state` entry -- owns the shared leaf beneath it.
 *
 * Returns the canonical shared leaf, or null for every layout without that evidence (a flat
 * checkout, a data dir, a user's own `.env`): those keep the caller's chosen path, exactly as before.
 */
function inferManagedSharedLeafWin32(absolute, context) {
  if (path.basename(absolute) !== ENV_FILE_NAME) return null;
  const aliasDir = path.dirname(absolute);
  let dir = aliasDir;
  for (let depth = 0; depth < WIN32_MANAGED_WALK_DEPTH; depth += 1) {
    if (releaseGroupEntry(dir, context) && entryExists(path.join(dir, '.state'), context)) {
      if (!isManagedAliasDir(dir, aliasDir)) return null;
      return sharedLeafOfInstallation(dir, context);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

/** Do two names denote the SAME file object? Path equality, or the same dev/ino -- which is how a
 *  win32 alias (a hard link, or the same file reached through a junction) IS the shared leaf. */
function sameFileObject(left, right, context) {
  if (path.resolve(left) === path.resolve(right)) return true;
  const leftStat = statOrNull(left, context);
  if (!leftStat) return false;
  const rightStat = statOrNull(right, context);
  if (!rightStat) return false;
  return String(leftStat.dev) === String(rightStat.dev) && String(leftStat.ino) === String(rightStat.ino);
}

// An explicitly supplied shared root (the installer creating `<install>/.state/config/.env`).
// Nothing is created here: a missing directory is appended to its canonical existing ancestor.
//
// A lexical `<install>/.state/config` infers its install root LEXICALLY even while `.state/config`
// does not exist yet, so the expectation is checked against the ORIGINAL installation — a `.state`
// or `config` symlink that escapes its owner refuses before any creator prepare/copy. The explicit
// leaf is additionally required to stay inside the canonical config directory: a self-comparison
// that happens to agree on a file OUTSIDE the config owner is not authority.
function explicitSharedLeaf(expectedSharedRoot, context) {
  if (typeof expectedSharedRoot !== 'string' || !expectedSharedRoot) {
    throw new TypeError('resolveWritableEnvFilePath: expectedSharedRoot must be a non-empty string');
  }
  const sharedRoot = path.resolve(expectedSharedRoot);
  const stateDir = path.dirname(sharedRoot);
  const lexicalInstallRoot = path.basename(sharedRoot) === 'config' && path.basename(stateDir) === '.state'
    ? path.dirname(stateDir)
    : null;
  const config = resolveExistingOrMissing(sharedRoot, context);
  if (config.exists && !config.isDirectory) throw invalidEnvConfigLink();
  if (lexicalInstallRoot) {
    const installAnchor = canonicalAnchor(lexicalInstallRoot, context);
    const state = resolveExistingOrMissing(stateDir, context);
    if (state.exists && !state.isDirectory) throw invalidEnvConfigLink();
    if (!isWithin(installAnchor, state.canonical)) throw invalidEnvConfigLink();
    if (!isWithin(state.canonical, config.canonical)) throw invalidEnvConfigLink();
  }
  const leaf = resolveExistingOrMissing(path.join(sharedRoot, ENV_FILE_NAME), context);
  if (leaf.exists) {
    const stat = statOrNull(leaf.canonical, context);
    if (!stat || !stat.isFile()) throw invalidEnvConfigLink();
    if (!isWithin(config.canonical, leaf.canonical)) throw invalidEnvConfigLink();
  }
  return leaf.canonical;
}

/**
 * Resolve the one absolute canonical regular-file target a writer may read and atomically
 * replace. `envPath` bytes are preserved (no trim/unquote/~ expansion); only lexical
 * normalization plus symlink resolution happen.
 */
function resolveWritableEnvFilePath(envPath, options = {}) {
  if (typeof envPath !== 'string' || !envPath) {
    throw new TypeError('resolveWritableEnvFilePath: envPath must be a non-empty string');
  }
  const { expectedSharedRoot, platform = process.platform } = options || {};
  // ONE private metadata context per public call: the bound is per operation, so it can neither be
  // shared between operations nor persist (nothing here is cached or module-global).
  const context = createMetadataContext();
  const absolute = path.resolve(envPath);
  const actual = resolveExistingOrMissing(absolute, context);
  if (actual.exists) {
    const stat = statOrNull(actual.canonical, context);
    if (!stat || !stat.isFile()) throw invalidEnvConfigLink();
  }
  // The managed owner of the ORIGINAL path is always inferred, even when the caller supplies an
  // explicit expectation: an expectation may add a constraint, never replace the authority of the
  // path being written through. Both are compared against the same resolved target, so they must
  // agree; neither can widen the other.
  //
  // An install OLDER than the single shared config file is a POSIX-only history, so win32 has
  // no compatibility LINKS to resolve. It still has a managed TOPOLOGY, so win32 infers the
  // installation's ONE shared leaf from the path itself (bounded lexical walk, no link, no literal,
  // nothing created). A non-managed layout -- the historical flat/external `.env` -- still returns
  // the chosen path unchanged. The target is still canonicalised and must be a real regular file, and
  // an explicit expectation still has to agree.
  const inferred = platform === fsPath.WIN32
    ? inferManagedSharedLeafWin32(absolute, context)
    : inferManagedSharedLeaf(absolute, context);
  const explicit = expectedSharedRoot === undefined ? null : explicitSharedLeaf(expectedSharedRoot, context);
  if (platform === fsPath.WIN32) {
    if (inferred !== null) {
      // The win32 aliases are NOT links, so "the same file" is dev/ino (a hard link) or equal
      // canonical paths -- never a literal chain. The chosen name may therefore be the shared leaf
      // itself, a hard-linked alias of it, or a genuinely ABSENT alias: all three resolve to the leaf,
      // so a runtime write lands on the ONE file and the next stage/update reads it back. A name that
      // exists and IS a different object resolves to the leaf too: on win32 that name is the one a
      // pre-fix runtime write already replaced (which is the very drift this fixes), so the writer is
      // steered back to the leaf instead of being refused -- an existing file is never read, moved or
      // overwritten here. The single exception is the ROOT REGULAR `.env` -- the legacy adoption
      // intermediate (POSIX parity), which stays the caller's own file until prepareSharedState adopts
      // it.
      const isShared = actual.exists && sameFileObject(actual.canonical, inferred, context);
      const installRootOfInferred = path.dirname(path.dirname(path.dirname(inferred)));
      // The installation root may itself be reached through a user alias (a symlinked ancestor, e.g.
      // macOS's `/tmp`), so BOTH the caller's lexical directory and the canonical one are compared:
      // `inferred` is canonical, and a lexical-only comparison would read one root as two places.
      //
      // The adoption intermediate is the ROOT REGULAR `.env` on an installation that has not yet
      // adopted the shared config -- i.e. the shared leaf does NOT exist yet. Once the leaf EXISTS, the
      // root `.env` is the pre-fix drift (a runtime write that replaced the hard link with a regular
      // file), so the writer is steered to the leaf; only a genuinely absent leaf keeps the caller's own
      // file (POSIX parity, and the pinned legacy test).
      const isRootAdoptionIntermediate = actual.exists
        && (path.dirname(absolute) === installRootOfInferred
          || path.dirname(actual.canonical) === installRootOfInferred)
        && !isShared
        && !entryExists(inferred, context);
      if (!isRootAdoptionIntermediate) {
        if (explicit !== null && !sameFileObject(explicit, inferred, context)) throw invalidEnvConfigLink();
        return inferred;
      }
    }
    if (explicit !== null && actual.canonical !== explicit) throw invalidEnvConfigLink();
    return actual.canonical;
  }
  // Equality of the resolved TARGET, not merely of the containing folder: a slot that links to a
  // different file (or that replaced the managed link with its own regular file) is a divergence
  // and refuses even when the bytes happen to match.
  if (inferred !== null && actual.canonical !== inferred) throw invalidEnvConfigLink();
  if (explicit !== null && actual.canonical !== explicit) throw invalidEnvConfigLink();
  return actual.canonical;
}

function resolveEnvFilePath({ env = process.env, repoRoot, dataDir, platform = process.platform } = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot) throw new TypeError('resolveEnvFilePath: repoRoot must be a non-empty string');
  if (typeof dataDir !== 'string' || !dataDir) throw new TypeError('resolveEnvFilePath: dataDir must be a non-empty string');
  const useRepoFile = env.CTM_SKIP_DOTENV !== '1' && !isHermeticTestEnv(env);
  // Selection unchanged; the canonical target is inferred from the SELECTED path only, so a
  // hermetic/data-dir selection never inherits the repo's managed expectation.
  return resolveWritableEnvFilePath(path.join(useRepoFile ? repoRoot : dataDir, ENV_FILE_NAME), { platform });
}

module.exports = { ENV_CONFIG_LINK_INVALID, resolveEnvFilePath, resolveWritableEnvFilePath };
