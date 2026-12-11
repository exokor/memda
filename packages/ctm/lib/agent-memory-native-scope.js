'use strict';

// Shared-agent-memory live repair: the TRUSTED native
// locator binding CTM hands to a memory caller's scope answer.
//
// WHY IT EXISTS. Native memory files (Claude `~/.claude/projects/<namespace>/memory/*.md`, Codex
// typed note files) were imported as ordinary `memory-file` knowledge rows, but those rows carry NO
// agent_memory verified scope, so automatic recall (which requires the verified scope block) always
// excluded them. This module does NOT invent scope on those rows: it derives, from FRESH canonical
// workspace descriptors only, the exact STORAGE LOCATORS (Claude project namespaces, Codex absolute
// project paths) that a caller's repository is allowed to read. The repository identity stays the
// caller's (Git common dir); the locators are only the file paths a native document may live at.
//
// WHAT IT MUST NEVER DO.
//   * No reverse decoding. The Claude project directory name is LOSSY (`encodeClaudeProjectSegment`
//     maps every non-alphanumeric character to '-'), so decoding a directory back into "authority"
//     is a guess. We only ever FORWARD-encode a path a fresh descriptor proved.
//   * No guessed cwd/basename fallback. A session whose git snapshot is missing, stale, or has an
//     empty canonical common dir contributes NOTHING (a reason is reported instead).
//   * No `dirname(commonDir)` assumption. Git supports a SEPARATE Git directory (which may itself be
//     named `.../.git`), so the parent of the common dir is only added when a fresh descriptor
//     itself corroborates `root === dirname(commonDir)` AND `gitDir === commonDir`.
//   * No user-provided roots, no filesystem scan, no Git spawn, no synchronous I/O. Every input
//     (including the provider roots) is injected (DI) so an isolated test never touches the host and
//     this module never reads `process.env` itself.
//   * No worker/subagent lane contributions. A delegated worker session runs in the SAME repository
//     as its lead, so it would only duplicate bindings; the lead's own ROOT session is the trusted
//     source (`session.agentRole !== 'worker'`, the existing marker).
//
// RESULT SHAPE:
//   { version: 1, bindings: [ { source:'claude-memory', project, namespaces, repository_id,
//                               project_paths:[...], roots:[...] }, ... ], reasons: [...] }
//   * `project` is the forward-encoded namespace of the binding's PRIMARY checkout; `namespaces` is
//     the deterministic, deduped, sorted set of every proved checkout namespace of this repository
//     (a repository can have several checkouts, e.g. a main root plus linked worktrees). Both are
//     bounded, integrity-checked strings — never a decode of a directory on disk.
//   * `project_paths` are absolute, integrity-checked checkout paths (Claude and Codex).
//   * Bounds: namespaces <= 64, project_paths <= 64, roots <= 8 per binding, and at most
//     MAX_BINDINGS bindings for the CALLER's repository. A namespace that maps to more than one
//     distinct repository across all fresh descriptors is OMITTED as ambiguous.
//   * The namespace-array extension (`namespaces`) beside the contract's `project`/`project_paths`/
//     `roots` is deliberate: one binding is per REPOSITORY while a repository can have several
//     checkouts, and the reader must match the row's encoded namespace without re-encoding.

const path = require('path');

const MAX_BINDINGS = 16;
// The repository LIST is bounded too — one answer can never be made unbounded by a host
// that happens to carry hundreds of live worktrees.
const MAX_REPOSITORIES = 32;
const MAX_PATH_LEN = 4096;
const MAX_NAMESPACE_LEN = 512;
const MAX_PROJECT_PATHS = 64;
const MAX_NAMESPACES = 64;
const MAX_ROOTS = 8;
// Control characters (including NUL) can never appear in a path or a namespace we hand to another
// process; a value that carries one is refused rather than escaped, because an escaped path would no
// longer name the file it claims to.
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

// The ONE sentinel that asks `createNativeMemoryScope` for EVERY proved repository instead
// of one caller's own. A Symbol cannot equal any repository path a descriptor could prove, so this mode
// is reachable only by a caller that names it — no real repository id can land here by accident.
const ALL_REPOSITORIES = Symbol('agent-memory:all-repositories');

function _isAbsoluteSafePath(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > MAX_PATH_LEN) return null;
  if (!path.isAbsolute(raw)) return null;
  if (CONTROL_RE.test(raw)) return null;
  // Traversal is rejected on the RAW segments, before normalize() can collapse `/a/../b` into `/b`
  // and hide it.
  if (raw.split(/[\\/]/).includes('..')) return null;
  const normalized = path.normalize(raw);
  if (normalized.split(path.sep).includes('..')) return null;
  if (normalized.length > 1 && normalized.endsWith(path.sep)) return normalized.slice(0, -1);
  return normalized;
}

function _isSafeNamespace(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > MAX_NAMESPACE_LEN) return null;
  if (CONTROL_RE.test(raw)) return null;
  // A namespace is a single directory NAME; a separator or a traversal segment would let a locator
  // escape the provider root it is scoped to.
  if (raw.includes('/') || raw.includes('\\')) return null;
  if (raw === '.' || raw === '..') return null;
  return raw;
}

function _sortedUnique(values) {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// A configured provider root is either fully honoured or refused outright: an explicit root is NEVER
// unioned with the conventional default, and an invalid explicit root NEVER falls back to it (a
// fallback would silently read a directory the caller deliberately moved away from).
function _configuredRoots(explicit) {
  const list = Array.isArray(explicit) ? explicit : explicit === undefined || explicit === null ? [] : [explicit];
  const out = [];
  for (const value of list) {
    const safe = _isAbsoluteSafePath(value);
    if (safe) out.push(safe);
  }
  return _sortedUnique(out);
}

// One fresh descriptor's contribution: the repository (Git common dir), the checkout root, its Git
// dir. Returns null when the descriptor does not prove a canonical repository + checkout pair — never
// a cwd/basename guess.
function _checkoutOf(descriptor, snapshot) {
  if (!descriptor || typeof descriptor !== 'object') return null;
  if (!snapshot || typeof snapshot !== 'object' || snapshot.freshness !== 'fresh') return null;
  const workspace = snapshot.workspace && typeof snapshot.workspace === 'object' ? snapshot.workspace : null;
  if (!workspace) return null;
  const commonDir = _isAbsoluteSafePath(workspace.commonDir);
  if (!commonDir) return null;
  const repo = _isAbsoluteSafePath(descriptor.repo);
  if (!repo || repo !== commonDir) return null;
  const root = _isAbsoluteSafePath(workspace.root) || _isAbsoluteSafePath(descriptor.path);
  if (!root) return null;
  const gitDir = _isAbsoluteSafePath(workspace.gitDir);
  return { repo: commonDir, root, gitDir };
}

/** A ROOT session's own trusted marker. A delegated worker/subagent lane shares its lead's
 *  repository, so it contributes nothing new and is skipped. */
function _isRootSession(session) {
  return !session || typeof session !== 'object' || session.agentRole !== 'worker';
}

// ── The ONE scan ──────────────────────────────────────────────────────────
//
// Two answers read this scan and build their binding objects with the SAME `_buildGroupBindings`:
//
//   * `createNativeMemoryScope` — one caller's own repository (the scope answer);
//   * `listNativeRepositories`  — every repository whose fresh descriptors prove a checkout (the
//     repository list a memory caller reads before it stamps a native note).
//
// Both are built here so a second, drifting locator builder can never appear.
//
// `_scan` returns `{ failure, encode, roots, byRepo, reasons, ambiguousNamespaces, ambiguousPaths }`:
// `failure` is the ONE reason code for "no scan could run at all" (a missing/!function dependency, or a
// session list that threw), and an empty `byRepo` with no failure means "nothing proved a checkout".
function _scan(deps) {
  const encode = deps.encodeClaudeProjectSegment;
  const ctx = {
    failure: null,
    encode,
    roots: {
      'claude-memory': _configuredRoots(deps.claudeRoot),
      'codex-memory': _configuredRoots(deps.codexRoot),
    },
    reasons: [],
    byRepo: new Map(), // repository (Git common dir) -> { repo, session, checkouts: Map(root -> {root, gitDir}) }
    ambiguousNamespaces: new Set(),
    ambiguousPaths: new Set(),
  };
  if (typeof deps.listSessions !== 'function' || typeof deps.describeSession !== 'function'
    || typeof deps.getGitSnapshot !== 'function' || typeof encode !== 'function') {
    ctx.failure = 'native_scope_unavailable';
    return ctx;
  }

  let sessions = [];
  try {
    sessions = deps.listSessions() || [];
  } catch {
    // REPORT: an unreadable session list proves nothing — one FIXED reason code, never the exception
    // text (which may carry a private path).
    ctx.failure = 'native_scope_unavailable';
    return ctx;
  }
  if (!Array.isArray(sessions)) sessions = [];

  for (const session of sessions) {
    if (!_isRootSession(session)) continue; // a worker lane proves nothing the lead's session does not
    let descriptor = null;
    let snapshot = null;
    try {
      descriptor = deps.describeSession(session);
      snapshot = deps.getGitSnapshot(session);
    } catch {
      continue; // REPORT: an unreadable descriptor proves nothing; it is skipped, never guessed
    }
    const checkout = _checkoutOf(descriptor, snapshot);
    if (!checkout) continue;
    let group = ctx.byRepo.get(checkout.repo);
    if (!group) { group = { repo: checkout.repo, session: null, checkouts: new Map() }; ctx.byRepo.set(checkout.repo, group); }
    // The representative ROOT session of this repository: the repository list resolves the portable id
    // from one session's own trusted state, and every session of a repository resolves the same id.
    if (group.session === null) group.session = session;
    if (!group.checkouts.has(checkout.root)) group.checkouts.set(checkout.root, { root: checkout.root, gitDir: checkout.gitDir });
  }
  if (!ctx.byRepo.size) return ctx;

  // Namespace ambiguity: collect every proved Claude namespace and Codex project path per repository,
  // ACROSS ALL fresh root sessions (not just the caller's). A namespace shared by two DIFFERENT
  // repositories (a lossy-encoder collision, or a bare project path reused by two Git identities) is
  // omitted from BOTH.
  const claudeNamespaceRepos = new Map(); // namespace -> Set(repo)
  const codexPathRepos = new Map(); // absolute path -> Set(repo)
  for (const group of ctx.byRepo.values()) {
    for (const root of _allRootsOf(group)) {
      const safeNs = _isSafeNamespace(_encodeSafely(encode, root));
      if (!safeNs) {
        if (!ctx.reasons.includes('native_namespace_unencodable')) ctx.reasons.push('native_namespace_unencodable');
        continue;
      }
      if (!claudeNamespaceRepos.has(safeNs)) claudeNamespaceRepos.set(safeNs, new Set());
      claudeNamespaceRepos.get(safeNs).add(group.repo);
      if (!codexPathRepos.has(root)) codexPathRepos.set(root, new Set());
      codexPathRepos.get(root).add(group.repo);
    }
  }
  for (const [namespace, repos] of claudeNamespaceRepos.entries()) {
    if (repos.size > 1) ctx.ambiguousNamespaces.add(namespace);
  }
  for (const [root, repos] of codexPathRepos.entries()) {
    if (repos.size > 1) ctx.ambiguousPaths.add(root);
  }
  if (ctx.ambiguousNamespaces.size || ctx.ambiguousPaths.size) ctx.reasons.push('native_namespace_ambiguous');
  return ctx;
}

// One repository group's native locator bindings — the SAME objects the scope answer has always built.
// `reasons` is this group's own local reason list, so an index over many repositories
// never mixes one group's reason into another's.
function _buildGroupBindings(group, ctx) {
  const reasons = [];
  const all = _allRootsOf(group);
  const corroborated = _corroboratedMainRoot(group);
  if (!corroborated) reasons.push('native_main_root_unproven');

  const namespaces = [];
  for (const root of all) {
    const safeNs = _isSafeNamespace(_encodeSafely(ctx.encode, root));
    if (!safeNs || ctx.ambiguousNamespaces.has(safeNs)) continue;
    namespaces.push(safeNs);
  }
  const codexPaths = all.filter((root) => !ctx.ambiguousPaths.has(root));
  const boundedNamespaces = _sortedUnique(namespaces).slice(0, MAX_NAMESPACES);
  const boundedPaths = _sortedUnique(all).slice(0, MAX_PROJECT_PATHS);
  const claudeRoots = ctx.roots['claude-memory'].slice(0, MAX_ROOTS);
  const codexRoots = ctx.roots['codex-memory'].slice(0, MAX_ROOTS);

  const bindings = [];
  if (boundedNamespaces.length && claudeRoots.length) {
    const primaryNs = _isSafeNamespace(_encodeSafely(ctx.encode, group.repo === corroborated ? path.dirname(group.repo) : all[0]));
    bindings.push({
      source: 'claude-memory',
      project: primaryNs && boundedNamespaces.includes(primaryNs) ? primaryNs : boundedNamespaces[0],
      namespaces: boundedNamespaces,
      repository_id: group.repo,
      project_paths: boundedPaths,
      roots: claudeRoots,
    });
  }
  if (codexPaths.length && codexRoots.length) {
    bindings.push({
      source: 'codex-memory',
      repository_id: group.repo,
      project_paths: _sortedUnique(codexPaths).slice(0, MAX_PROJECT_PATHS),
      roots: codexRoots,
    });
  }

  bindings.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  return { bindings: bindings.slice(0, MAX_BINDINGS), reasons };
}

/**
 * Build the trusted native locator bindings for one CTM caller repository.
 *
 * @param {object} deps
 * @param {() => Array} deps.listSessions        - live CTM sessions (server-state.listSessions)
 * @param {(session) => object|null} deps.describeSession - fresh canonical descriptor (or null)
 * @param {(session) => object|null} deps.getGitSnapshot  - the session's git snapshot (or null)
 * @param {(absPath: string) => string} deps.encodeClaudeProjectSegment - the forward Claude encoder
 * @param {string|string[]} [deps.claudeRoot]    - Claude config dir(s), already resolved by the caller
 * @param {string|string[]} [deps.codexRoot]     - Codex home(s), already resolved by the caller
 * @param {string|null} [deps.repositoryId]      - the caller's repository; only its bindings are returned
 *                                               - or the `ALL_REPOSITORIES` sentinel: then EVERY proved
 *                                                 repository is listed (see `listNativeRepositories`)
 * @returns {{version: 1, bindings: Array, reasons: string[]}}
 */
function createNativeMemoryScope(deps = {}) {
  // The same builder answers the repository list when the caller asks for every
  // repository instead of one. A Symbol cannot collide with a repository path, so no real caller can
  // reach this mode by accident.
  if (deps.repositoryId === ALL_REPOSITORIES) return listNativeRepositories(deps);
  if (typeof deps.listSessions !== 'function' || typeof deps.describeSession !== 'function'
    || typeof deps.getGitSnapshot !== 'function' || typeof deps.encodeClaudeProjectSegment !== 'function') {
    return { version: 1, bindings: [], reasons: ['native_scope_unavailable'] };
  }
  const repositoryId = typeof deps.repositoryId === 'string' && deps.repositoryId.trim() ? deps.repositoryId.trim() : null;
  if (!repositoryId) return { version: 1, bindings: [], reasons: ['native_repository_unresolved'] };

  const ctx = _scan(deps);
  if (ctx.failure) return { version: 1, bindings: [], reasons: [ctx.failure] };
  if (!ctx.byRepo.size) return { version: 1, bindings: [], reasons: ['native_scope_empty'] };

  // The caller's repository FIRST, then the cap: a global slice would otherwise drop every repo that
  // sorts after the first 16 and hand a caller in one of those repos an empty binding set.
  const group = ctx.byRepo.get(repositoryId);
  if (!group) return { version: 1, bindings: [], reasons: ['native_repository_unbound'] };
  const built = _buildGroupBindings(group, ctx);
  const reasons = ctx.reasons.concat(built.reasons);
  // Absent an explicitly verified local binding, the scope answer says so with the FIXED
  // reason code `native_binding_unavailable`, and the caller then continues with ordinary agent notes.
  if (!built.bindings.length && !reasons.includes('native_binding_unavailable')) reasons.push('native_binding_unavailable');
  return { version: 1, bindings: built.bindings, reasons: NATIVE_BINDING_REASONS.filter((reason) => reasons.includes(reason)) };
}

/**
 * Every repository whose FRESH descriptors prove a checkout, each with the
 * SAME binding objects the scope answer builds for it.
 *
 * @param {object} deps the same dependency object `createNativeMemoryScope` takes
 * @returns {{version: 1, repositories: Array<{repository_id: string, session: object,
 *            native_memory: {version: 1, bindings: Array, reasons: string[]}}>, reasons: string[]}}
 *          `session` is the representative ROOT session of that repository: the API route resolves the
 *          repository's portable id through the trusted accessor for it. It is INTERNAL to CTM and must
 *          never be serialized onto a response.
 */
function listNativeRepositories(deps = {}) {
  const ctx = _scan(deps);
  if (ctx.failure) return { version: 1, repositories: [], reasons: [ctx.failure] };
  const repositories = [];
  for (const group of ctx.byRepo.values()) {
    const built = _buildGroupBindings(group, ctx);
    const reasons = built.bindings.length ? built.reasons : [...built.reasons, 'native_binding_unavailable'];
    repositories.push({
      repository_id: group.repo,
      session: group.session,
      native_memory: {
        version: 1,
        bindings: built.bindings,
        reasons: NATIVE_BINDING_REASONS.filter((reason) => reasons.includes(reason)),
      },
    });
  }
  repositories.sort((a, b) => (a.repository_id < b.repository_id ? -1 : a.repository_id > b.repository_id ? 1 : 0));
  return {
    version: 1,
    // Defensive bound: a machine cannot make this route answer an unbounded list.
    repositories: repositories.slice(0, MAX_REPOSITORIES),
    reasons: NATIVE_BINDING_REASONS.filter((reason) => ctx.reasons.includes(reason)),
  };
}

// The CLOSED vocabulary of builder reason codes that may cross the process boundary to a memory
// caller. They are fixed strings only: a builder failure, a path, a repository identity or any other
// raw error text can never travel as a reason.
const NATIVE_BINDING_REASONS = Object.freeze([
  'native_binding_unavailable',
  'native_main_root_unproven',
  'native_namespace_ambiguous',
  'native_namespace_unencodable',
  'native_repository_unbound',
  'native_repository_unresolved',
  'native_scope_empty',
  'native_scope_unavailable',
]);

function _encodeSafely(encode, value) {
  try { return encode(value); } catch { return null; }
}

// Every proved checkout of a repository, plus the conventional parent WHEN a fresh descriptor
// corroborates `root === dirname(commonDir)` AND `gitDir === commonDir` (a separate Git dir may also
// be named `.git`, so the directory name alone proves nothing).
function _allRootsOf(group) {
  const roots = _sortedUnique([...group.checkouts.keys()]);
  const parent = path.dirname(group.repo);
  if (_corroboratedMainRoot(group) && !roots.includes(parent)) roots.push(parent);
  return _sortedUnique(roots);
}

function _corroboratedMainRoot(group) {
  const parent = path.dirname(group.repo);
  const match = [...group.checkouts.values()].find((c) => c.root === parent && c.gitDir === group.repo);
  return match ? parent : null;
}

module.exports = {
  createNativeMemoryScope,
  // The repository list, built by the SAME scan/builder as the scope answer above.
  listNativeRepositories,
  ALL_REPOSITORIES,
  NATIVE_BINDING_REASONS,
  NATIVE_SOURCES: Object.freeze(['claude-memory', 'codex-memory']),
  MAX_BINDINGS,
  MAX_REPOSITORIES,
};
