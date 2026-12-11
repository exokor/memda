'use strict';

// A: the PURE portable repository-memory primitive.
//
// WHY IT EXISTS. A canonical memory note about "this repository" must be reachable from every
// machine and checkout of that repository, but the local Git identity (`repository_id`, the Git
// common dir) is a PATH and paths never match across machines. A portable identity therefore has to
// come from two independent things that are NOT paths:
//
//   1. an EXPLICIT local registration — an operator-written `logical_id=/host/path` binding — that
//      names this checkout, and
//   2. the ACTUAL Git facts of that checkout: a fresh, registered observation of the exact local
//      path plus its actual origin remote.
//
// The id is `sha256('agent-memory-repository/v1\n' + JSON.stringify([1, logicalId, remoteKey]))`.
// Paths and host instance ids deliberately stay OUT of that hash: they prove each LOCAL registration
// independently, so the same registration on two machines collapses to one id while a different
// path (or no registration) on this machine changes nothing about the id it derives.
//
// WHAT IT MUST NEVER DO
//   * no basename / `workspace-N` / path-derived label as proof — only an explicit registration
// counts
//   * no remote-URL-alone scope: an actual normalized remote is REQUIRED, but it is never sufficient;
//   * no historical DB binding row: `source:'db'` is refused outright, however the row was written;
//   * no path prefix/`contains`/basename match: a checkout nested inside a registered folder is a
//     DIFFERENT repository;
//   * no fallback to a checkout root for the repository identity (the caller's descriptor may fall
//     back; a repository identity may not) and no `root`/`cwd` substitution for either side;
//   * no I/O, no spawn, no timer, no cache, no `process.env` read — every input is injected, and the
//     raw caller string is never accepted as host identity in production (the bootstrap injects the
// ACTUAL manifest accessor; see owned by the integration step).
//
// A refusal is `{ memory_repository_id: null, reason: <one fixed literal> }`. A reason never carries
// a path, a remote, an id or exception text — reasons cross a process boundary.

const crypto = require('node:crypto');
const path = require('node:path');

const { normalizeGitRemote } = require('@memda/shared/git-remote-key');
// The shared storage module owns the ONE definition of "a verified workspace observation" and the
// incarnation/fence parser it needs; this module never re-implements those rules.
const { normalizeVerifiedWorkspace, parseWorkspaceIncarnation } = require('@memda/shared/storage/session-workspace-activity');
const { buildWorkspaceBindingsStatus } = require('./hosted-primary-runtime');

// The policy version is part of the hashed tuple, so a future recipe change cannot silently
// re-derive an existing id.
const REPOSITORY_SCOPE_POLICY_VERSION = 1;
const ID_PREFIX = 'memory-repository:v1:';
const ID_DOMAIN = 'agent-memory-repository/v1\n';
// The most explicit registrations this primitive will consider at all. Over the cap the answer is
// UNKNOWN — never "the first 128", which would silently depend on configuration order.
const MAX_EXPLICIT_BINDINGS = 128;
const MAX_ID_TEXT = 160;
const MAX_PATH_LEN = 4096;
const MAX_REMOTE_KEY_LEN = 512;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

// The CLOSED refusal vocabulary. Fixed literals only: no interpolation, no paths, no ids.
const REPOSITORY_SCOPE_REASONS = Object.freeze([
  // Inputs are missing/malformed: nothing can be attributed.
  'repository_scope_unavailable',
  // The observation does not prove one fresh, registered, canonical checkout (or the descriptor
  // names a different repository/root than that checkout).
  'repository_checkout_unproved',
  // No CURRENT environment registration set for this host identity (a DB-sourced status is not one).
  'repository_binding_unavailable',
  // More registrations than this primitive will consider: unknown, never a truncated answer.
  'repository_binding_overflow',
  // No explicit registration proves THIS checkout on THIS host.
  'repository_binding_unproved',
  // More than one explicit registration proves this checkout: no "best" match exists.
  'repository_binding_ambiguous',
  // The actual normalized origin remote is missing, or the configured remote contradicts it.
  'repository_remote_unavailable',
]);

function _unproved(reason) {
  return { memory_repository_id: null, reason };
}

function _boundedText(value, max = MAX_ID_TEXT) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > max || CONTROL_RE.test(raw)) return null;
  return raw;
}

// A path this primitive will compare. Canonical means: already normal, i.e. `path.normalize` is the
// identity — no trailing separator, no doubled separator, no `.`/`..` segment, no control character.
function _canonicalAbsolutePath(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > MAX_PATH_LEN) return null;
  if (!path.isAbsolute(raw)) return null;
  if (CONTROL_RE.test(raw)) return null;
  if (raw.split('/').includes('..')) return null;
  if (path.normalize(raw) !== raw) return null;
  return raw;
}

// The canonical git-remote key (`<lowercase host>/<path>`, packages/shared/git-remote-key.js). The round trip
// through the SHARED normalizer is the "already normalized" proof: any value the normalizer would
// rewrite (a scheme, userinfo, a port, a `.git` suffix, a trailing slash, an uppercase host, prose)
// is not a key this primitive will hash, so the one implementation of the key stays authoritative.
function _canonicalRemoteKey(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > MAX_REMOTE_KEY_LEN) return null;
  if (CONTROL_RE.test(raw) || /\s/.test(raw)) return null;
  return normalizeGitRemote(`https://${raw}`) === raw ? raw : null;
}

// Prove the OBSERVATION the caller is about to scope, with the SHARED validator
// (packages/shared/storage/session-workspace-activity.js#normalizeVerifiedWorkspace): canonical absolute
// paths, the exact `<commonDir>\0<gitDir>` key recipe, a v2 incarnation whose inode pair the
// observation-local v1 fence agrees with, and a boolean registration flag. No rule is restated here.
//
// The adapter exists for ONE reason: `observeWorktree` publishes `root` plus the incarnation/fence
// (which carry the inode pair), not the validator's separate `path`/`gitDirInode`/`rootInode`
// fields. So it maps `path = workspace.root` and takes the two inode fields out of the parsed v2
// incarnation when the observation did not publish them, then lets the shared validator decide.
// Accepts the server's verified view (`path` + explicit inodes) unchanged as well.
function _verifiedWorkspace(workspace) {
  if (!workspace || typeof workspace !== 'object') return null;
  const incarnation = parseWorkspaceIncarnation(workspace.incarnation);
  const verified = normalizeVerifiedWorkspace({
    key: workspace.key,
    incarnation: workspace.incarnation,
    path: workspace.root != null ? workspace.root : workspace.path,
    gitDir: workspace.gitDir,
    commonDir: workspace.commonDir,
    gitDirInode: workspace.gitDirInode != null ? workspace.gitDirInode : incarnation?.gitDirInode,
    rootInode: workspace.rootInode != null ? workspace.rootInode : incarnation?.rootInode,
    filesystemFence: workspace.filesystemFence,
    linkedWorktreeVerified: workspace.linkedWorktreeVerified,
  });
  if (!verified) return null;
  return {
    root: verified.path,
    gitDir: verified.gitDir,
    commonDir: verified.commonDir,
    linkedWorktreeVerified: verified.linkedWorktreeVerified,
    // The shared validator ignores unknown inputs; the portable-scope fact the observer published is
    // carried through unchanged, so the caller can compare it with the configured remote.
    memoryRemoteKey: workspace.memoryRemoteKey,
  };
}

// Does this registration name THIS checkout? EXACTLY one of two spellings, and never a prefix,
// a `contains` test or a basename: the registered root itself (a primary checkout), or the `.git`
// administrative directory of the registered root (the linked worktrees of that root, wherever they
// live). A repository nested inside a registered folder matches neither.
function _bindingProvesCheckout(binding, workspace) {
  const hostPath = _canonicalAbsolutePath(binding.hostPath);
  if (!hostPath) return false;
  if (hostPath === workspace.root) return true;
  return workspace.commonDir === path.join(hostPath, '.git');
}

/**
 * Resolve the portable `memory_repository_id` of the repository this caller is actually in.
 *
 * @param {object} input
 * @param {object} input.snapshot       fresh Git observation (workspace/freshness); `workspace.root`
 *                                      may be the raw observation or the verified `path` view
 * @param {object} input.descriptor      the caller's canonical descriptor (`{ repo, path }`)
 * @param {object} input.bindingsStatus  `buildWorkspaceBindingsStatus` output — `source:'env'` only
 * @param {string} input.instanceId      the ACTUAL host identity (production injects the manifest
 *                                       accessor; a caller string is never proof)
 * @returns {{memory_repository_id: string|null, reason: string|null}} `reason` is null on success,
 *          otherwise one literal from REPOSITORY_SCOPE_REASONS
 */
function resolveMemoryRepositoryIdentity(input = {}) {
  const snapshot = input ? input.snapshot : null;
  const descriptor = input ? input.descriptor : null;
  const bindingsStatus = input ? input.bindingsStatus : null;
  const hostId = _boundedText(input ? input.instanceId : null);
  if (!hostId) return _unproved('repository_scope_unavailable');
  if (!snapshot || typeof snapshot !== 'object') return _unproved('repository_scope_unavailable');
  if (snapshot.freshness !== 'fresh') return _unproved('repository_checkout_unproved');
  const workspace = _verifiedWorkspace(snapshot.workspace);
  // No identity is trusted — v2 equality included — without a verified registration of the
  // administrative directory to this checkout (the same rule the owner CAS applies).
  if (!workspace || workspace.linkedWorktreeVerified !== true) return _unproved('repository_checkout_unproved');
  if (!descriptor || typeof descriptor !== 'object') return _unproved('repository_scope_unavailable');
  // The repository identity is the Git COMMON DIR this observation proved — never a checkout root
  // (the caller's descriptor is allowed to fall back to a root; a repository identity is not).
  if (_canonicalAbsolutePath(descriptor.repo) !== workspace.commonDir) return _unproved('repository_checkout_unproved');
  if (_canonicalAbsolutePath(descriptor.path) !== workspace.root) return _unproved('repository_checkout_unproved');
  // CURRENT configuration only, and exactly TWO current sources
  // the environment variable spelling (`'env'`) and the owner-only CTM setting the caller built from
  // `trusted_repo_roots` (`'setting'`). `source:'db'` (a stored binding row) is still structurally
  // refused here even when the row carries an id: a historical row is not proof of a registration
  // today. Nothing else about this source check changes — both sources feed the SAME binding DTO and
  // the SAME proof rules below, so a registration is never trusted more because of where it was read.
  if (!bindingsStatus || typeof bindingsStatus !== 'object') return _unproved('repository_binding_unavailable');
  if (bindingsStatus.source !== 'env' && bindingsStatus.source !== 'setting') {
    return _unproved('repository_binding_unavailable');
  }
  if (!Array.isArray(bindingsStatus.bindings)) return _unproved('repository_binding_unavailable');
  const statusHost = _boundedText(bindingsStatus.instanceId);
  if (!statusHost || statusHost !== hostId) return _unproved('repository_binding_unavailable');
  const bindings = bindingsStatus.bindings;
  // Bound BEFORE anything is selected, so an over-cap configuration can never resolve through a
  // convenient prefix.
  if (bindings.length > MAX_EXPLICIT_BINDINGS) return _unproved('repository_binding_overflow');
  const eligible = [];
  for (const binding of bindings) {
    if (!binding || typeof binding !== 'object') continue;
    if (binding.explicitLogicalId !== true) continue;
    // A registration that NAMES another host proves only that other host. An absent owner instance
    // id is the same manifest default the parser already filled in, so it is this host's.
    const owner = _boundedText(binding.currentOwnerInstanceId);
    if (owner && owner !== hostId) continue;
    if (!_bindingProvesCheckout(binding, workspace)) continue;
    eligible.push(binding);
  }
  if (eligible.length === 0) return _unproved('repository_binding_unproved');
  if (eligible.length > 1) return _unproved('repository_binding_ambiguous');
  const binding = eligible[0];
  // Re-derive the canonical id from the DTO rather than trusting a pre-hashed value: `id` is the
  // exact operator-written label whenever `explicitLogicalId` is true, and the token charset is the
  // one the parser's own `_token` can produce (lowercase, allowed separators only).
  const logicalId = _boundedText(binding.id);
  if (!logicalId || logicalId.length > 120 || !/^[a-z0-9_.:-]+$/.test(logicalId)) {
    return _unproved('repository_binding_unproved');
  }
  const actualRemote = _canonicalRemoteKey(workspace.memoryRemoteKey);
  // A verified local registration plus verified actual Git facts is still not a portable identity
  // without the ACTUAL remote: two unrelated repositories can share a label.
  if (!actualRemote) return _unproved('repository_remote_unavailable');
  const configuredRemote = typeof binding.repoRemote === 'string' ? binding.repoRemote.trim() : '';
  if (configuredRemote && normalizeGitRemote(configuredRemote) !== actualRemote) {
    return _unproved('repository_remote_unavailable');
  }
  const digest = crypto.createHash('sha256')
    .update(`${ID_DOMAIN}${JSON.stringify([REPOSITORY_SCOPE_POLICY_VERSION, logicalId, actualRemote])}`, 'utf8')
    .digest('hex');
  return { memory_repository_id: `${ID_PREFIX}${digest}`, reason: null };
}

/**
 * Does the CURRENT environment declare at least one explicit logical binding? Pure and bounded; used
 * by the observation caller to decide whether the extra origin-remote read is worth asking for. It
 * says nothing about whether this checkout is one of them — that is the resolver's verdict.
 *
 * @param {object} env
 * @returns {boolean}
 */
function hasExplicitMemoryRepositoryBindings(env) {
  const status = buildWorkspaceBindingsStatus({ env: env && typeof env === 'object' ? env : {}, manifest: {} });
  if (!status || status.source !== 'env' || !Array.isArray(status.bindings)) return false;
  return status.bindings.some((binding) => binding && binding.explicitLogicalId === true);
}

module.exports = {
  REPOSITORY_SCOPE_POLICY_VERSION,
  REPOSITORY_SCOPE_REASONS,
  MAX_EXPLICIT_BINDINGS,
  resolveMemoryRepositoryIdentity,
  hasExplicitMemoryRepositoryBindings,
};
