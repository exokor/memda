'use strict';

// integration
// the THIN higher-layer seam that turns the boot process's own already-primed handles into the
// portable `memory_repository_id` of one caller's session.
//
// The pure recipe lives in lib/agent-memory-repository-scope.js and is NOT re-stated here: this module
// only gathers the four inputs that primitive requires, from accessors the server already owns, and
// returns its verdict.
//
//   runtime.describeSession(session)  the canonical descriptor the serving runtime published for this
//                                     session (null until a fresh observation is installed);
//   runtime.gitSnapshot(session)      the CURRENT fresh registered observation (the same object the
//                                     descriptor was derived from, including the observer's portable
//                                     `workspace.memoryRemoteKey` when the environment declares an
//                                     explicit binding);
//   getCachedInstanceId()             the ACTUAL boot-primed host identity — the memo the boot mint
//                                     filled in. It is never re-derived and there is NO hostname or
//                                     other fallback: an unprimed process answers "unknown";
//   buildWorkspaceBindingsStatus      the CURRENT explicit environment registrations, parsed by the
//                                     one production parser (never a second copy of the format rules).
//
// A SECOND
// registration source. The environment variable spelling produced no id on any machine (nothing sets
// it), so the owner's existing owner-only setting `trusted_repo_roots` is a registration too: every path in it is a registered root. The bindings are still built by the ONE production
// parser — this module computes one `<logical_id>=<absolute root>` line per registered root, where
// `logical_id = 'remote-' + sha256(remoteKey).slice(0, 32)` and `remoteKey` is the normalized actual
// origin remote of that root (`packages/shared/git-remote-key.js`, unchanged), and hands the lines to
// `buildWorkspaceBindingsStatus` exactly as the environment spelling does. A root with no remote
// yields NO line: a path alone is not a portable registration. The produced status carries
// `source: 'setting'`, which lib/agent-memory-repository-scope.js now accepts beside `'env'`; every
// proof rule (:195-234 of that file) is unchanged, so a registration is never trusted more because of
// where it was read.
//
// WHY the label is a HASH of the remote: the id recipe hashes `[policyVersion, logicalId, remoteKey]`.
// Using the remote key itself as the label keeps one registration per repository instead of one per
// path, and 32 hex characters inside `[a-z0-9-]` pass the parser's `_explicitLogicalId` charset check
// (:58-63 of lib/hosted-workspace-bindings.js) unchanged, so the label the owner can never write by
// hand is still an EXACT token (`_token` would rewrite anything else, and a rewritten label names a
// different repository).
//
// WHAT THIS MODULE MUST NEVER DO
// * no DB read, no `git`/process spawn, no network and no timer — the setting is read through
// lib/trusted-repos.js's OWN snapshot reader (never a second settings path) and the origin remote
//     with that module's own bounded small read (never by spawning git);
//   * no new memo, cache, TTL, timer or configuration flag: the answer is recomputed per call, so a
//     registration/remote/checkout change is visible immediately and can never be served stale;
//   * no `process.env` read outside the injected `env` (the caller passes `process.env`), so the
//     module stays test-injectable;
//   * no fallback to basename, cwd, a checkout root, a remote alone or a stored DB row — an
//     unprovable identity is `null`, never a guess;
//   * never a raw reason, path, remote or exception text: a failure is one FIXED reason code on
//     stderr, and the value that crosses to callers is `string | null` — with the reason, and the
//     since-boot counts, available ONLY through the sibling accessors below and never carrying a path,
//     a remote or a label.

const crypto = require('node:crypto');

const { resolveMemoryRepositoryIdentity, REPOSITORY_SCOPE_REASONS, hasExplicitMemoryRepositoryBindings } = require('./agent-memory-repository-scope');
const { getCachedInstanceId } = require('./instance-identity-access');
const { buildWorkspaceBindingsStatus } = require('./hosted-primary-runtime');
const { normalizeGitRemote } = require('@memda/shared/git-remote-key');

// The reason a resolution attempt ended with no id, plus the one this module can add itself (an
// unexpected throw). Fixed literals only: the counter keys and the payload values are these strings.
const REPOSITORY_SCOPE_FAILED = 'repository_scope_failed';
const LOOKUP_REASONS = Object.freeze([...REPOSITORY_SCOPE_REASONS, REPOSITORY_SCOPE_FAILED]);

// How many DISTINCT reason keys a payload may carry. The vocabulary is closed and tiny; the cap is
// the same defensive bound the rest of the memory surface uses, so no caller can grow it.
const MAX_REASON_KEYS = 16;

// How many distinct `<lines>\0<hostId>` parse
// results the setting-binding memo keeps (LRU). One request resolves MANY sessions against the SAME
// settings — `buildNativeRepositoryList` resolves one per entry — and each resolution re-parses the
// identical lines string through the ONE production parser. The memo makes that a single parse per
// distinct (lines, host) pair. A CHANGED root list changes the lines string, hence the key, so a
// revocation is never served stale.
const BINDINGS_MEMO_MAX = 8;

// The since-boot counters. Process-wide and in memory on purpose
// they answer "is anything resolving on this machine, and if not, why" without a write per lookup and
// without ever naming a path, a remote or a label. `resolved` counts attempts that produced an id;
// `unresolved` counts attempts that did not, keyed by the FIXED reason code.
const _lookups = { resolved: 0, unresolved: Object.create(null) };

function _countLookup(reason) {
  if (!reason) {
    _lookups.resolved += 1;
    return;
  }
  const key = LOOKUP_REASONS.includes(reason) ? reason : REPOSITORY_SCOPE_FAILED;
  _lookups.unresolved[key] = (_lookups.unresolved[key] || 0) + 1;
}

/**
 * The per-reason counts of portable-repository lookups since this process started. A copy: the
 * caller can neither mutate the counters nor learn anything a lookup did not already say.
 *
 * @returns {{resolved: number, unresolved: Object<string, number>}}
 */
function getMemoryRepositoryLookupCounts() {
  const unresolved = {};
  for (const reason of Object.keys(_lookups.unresolved).slice(0, MAX_REASON_KEYS)) {
    unresolved[reason] = _lookups.unresolved[reason];
  }
  return { resolved: _lookups.resolved, unresolved };
}

// Test hook only: forget every counted lookup (a test process boots once per file).
function _resetMemoryRepositoryLookupCounts() {
  _lookups.resolved = 0;
  _lookups.unresolved = Object.create(null);
}

/**
 * Does this machine register ANY explicit repository binding at all
 * the one condition under which asking the worktree observation for the checkout's ACTUAL origin
 * remote (the portable identity's second half, collected by server/init/11.js#observeWorkspace) can
 * ever pay off?
 *
 * The environment spelling is checked FIRST and is pure (`hasExplicitMemoryRepositoryBindings`), so a
 * machine that sets the variable never touches the setting. Only an empty environment consults the
 * owner-only `trusted_repo_roots` setting, through lib/trusted-repos.js's OWN snapshot reader — no
 * `git` spawn, no settings path of our own, and no file walk beyond what that reader already does.
 *
 * Pure and total: it reads nothing but its two injected inputs, never throws, and never keeps state.
 *
 * @param {object} [options]
 * @param {object} [options.env] the CURRENT environment (`process.env` in production).
 * @param {Function} [options.listTrusted] the setting reader (`lib/trusted-repos.js#listTrusted`).
 * @returns {boolean} true only when at least one explicit registration exists.
 */
function shouldCollectMemoryRemote({ env = process.env, listTrusted = null } = {}) {
  if (hasExplicitMemoryRepositoryBindings(env)) return true;
  if (typeof listTrusted !== 'function') return false;
  try {
    const roots = listTrusted();
    return Array.isArray(roots) && roots.length > 0;
  } catch {
    // REPORT: an unreadable setting is "this source registers nothing", never a guess — the observation
    // then keeps the pre- child contract. Reason code only: the thrown text may carry a private path.
    console.error('[agent-memory] trusted repository setting read failed (reason=repository_setting_unavailable)');
    return false;
  }
}

// One `<logical_id>=<absolute root>` line per registered root that has an actual origin remote. The
// label is the remote's own hash, so two roots of one repository collapse to one registration and a
// root whose remote moved is a different repository.
function _settingLines(trustedRepos) {
  let roots = null;
  try {
    // The ONE settings path: lib/trusted-repos.js's own snapshot reader, and its own normalisation
    // (realpath + repo-root canonicalisation + de-duplication). Never a second reader of the setting.
    roots = typeof trustedRepos.listTrusted === 'function' ? trustedRepos.listTrusted() : null;
  } catch {
    // REPORT: an unreadable setting is "no registration from this source", never a guess. Reason code
    // only — the message could carry a private path.
    console.error('[agent-memory] repository registration read failed (reason=repository_setting_unavailable)');
    roots = null;
  }
  if (!Array.isArray(roots)) return [];
  const lines = [];
  const seen = new Set();
  for (const root of roots) {
    if (typeof root !== 'string' || !root || seen.has(root)) continue;
    seen.add(root);
    let remoteKey = '';
    try {
      remoteKey = typeof trustedRepos.originRemoteUrlOf === 'function'
        ? normalizeGitRemote(trustedRepos.originRemoteUrlOf(root)) : '';
    } catch (error) {
      void error; /* REPORT: an unreadable `.git/config` is a root without a remote — no line, never a guess */
      remoteKey = '';
    }
    if (!remoteKey) continue;
    const label = `remote-${crypto.createHash('sha256').update(remoteKey, 'utf8').digest('hex').slice(0, 32)}`;
    lines.push(`${label}=${root}`);
  }
  return lines;
}

/**
 * Build the portable-identity accessors the API and the controlled prompt runtime share, so both
 * report the SAME value for the SAME session.
 *
 * @param {object} [options]
 * @param {{describeSession?: Function, gitSnapshot?: Function}} [options.runtime] the serving
 *        workspace-tracking runtime; resolved lazily per call by the caller's accessors, so a runtime
 *        installed after this seam runs is still honoured.
 * @param {object} [options.env] the CURRENT environment (`process.env` in production).
 * @param {Function} [options.instanceId] the actual boot-primed identity accessor.
 * @param {object} [options.trustedRepos] the registration reader (`lib/trusted-repos.js`); injected so
 *        a test can pin the setting without a server.
 * @param {Function} [options.bindingsParser] the ONE binding parser; defaults to the production
 *        `buildWorkspaceBindingsStatus`. Injectable so a test can count parses without a second
 *        binding constructor existing in production.
 * @returns {(session: object) => (string|null)} `getMemoryRepositoryIdentity(session)`, carrying the
 *          sibling accessors `resolution(session)` and `lookups()` described below.
 */
function createMemoryRepositoryIdentity({
  runtime = null,
  env = process.env,
  instanceId = getCachedInstanceId,
  trustedRepos = require('./trusted-repos'),
  bindingsParser = buildWorkspaceBindingsStatus,
} = {}) {
  // `settingBindingsStatus` is called once per resolution and re-parses identical lines each
  // time; memoise the PARSED result on `<lines>\0<hostId>` (LRU, BINDINGS_MEMO_MAX). The value can be
  // `null` (a real answer: "this source registers nothing"), so a miss is `has()`, never a truthy test.
  const bindingsMemo = new Map();

  function hostIdOf() {
    const hostId = typeof instanceId === 'function' ? instanceId() : instanceId;
    return typeof hostId === 'string' && hostId ? hostId : null;
  }

  // The registrations the setting declares, as the SAME status DTO the environment spelling produces,
  // or null when the setting declares no root with an actual remote (nothing to consult — the
  // environment verdict then stands on its own).
  function settingBindingsStatus(hostId) {
    const lines = _settingLines(trustedRepos);
    if (!lines.length) return null;
    const key = `${lines.join(',')}\u0000${hostId}`;
    if (bindingsMemo.has(key)) {
      const cached = bindingsMemo.get(key);
      // LRU: re-insert so the just-used key is the most recent.
      bindingsMemo.delete(key);
      bindingsMemo.set(key, cached);
      return cached;
    }
    const status = parseSettingBindings(lines, hostId);
    if (bindingsMemo.size >= BINDINGS_MEMO_MAX) {
      const oldest = bindingsMemo.keys().next().value;
      if (oldest !== undefined) bindingsMemo.delete(oldest);
    }
    bindingsMemo.set(key, status);
    return status;
  }

  function parseSettingBindings(lines, hostId) {
    try {
      // The ONE parser: no second binding constructor exists, so a `<label>=<path>` line means exactly
      // what it means in the environment spelling.
      const parsed = bindingsParser({ env: { CTM_WORKSPACE_BINDINGS: lines.join(',') }, manifest: { instanceId: hostId } });
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.bindings) || !parsed.bindings.length) return null;
      return { ...parsed, source: 'setting' };
    } catch {
      // REPORT: a parser failure is "no registration from this source". Reason code only.
      console.error('[agent-memory] repository registration parse failed (reason=repository_setting_unavailable)');
      return null;
    }
  }

  /**
   * Resolve the portable id AND keep the reason. The environment spelling is always consulted
   * first and still wins when it produces an id; the setting is consulted only when the
   * environment yielded no id, so a machine that sets nothing new keeps exactly its old answer.
   *
   * @param {object} session
   * @returns {{memory_repository_id: string|null, reason: string|null,
   *            registration_source: 'env'|'setting'|null, lookups: object}}
   */
  function getMemoryRepositoryResolution(session) {
    const lookups = () => getMemoryRepositoryLookupCounts();
    const unresolved = (reason, registrationSource = null) => {
      _countLookup(reason);
      return { memory_repository_id: null, reason, registration_source: registrationSource, lookups: lookups() };
    };
    try {
      if (!session || typeof session !== 'object') return unresolved('repository_scope_unavailable');
      const hostId = hostIdOf();
      // No primed identity => nothing can be attributed on this host. Never derived, never guessed; the
      // reason is the resolver's own "inputs are missing" verdict for the same input.
      if (!hostId) return unresolved('repository_scope_unavailable');
      const snapshot = runtime && typeof runtime.gitSnapshot === 'function' ? runtime.gitSnapshot(session) : null;
      const descriptor = runtime && typeof runtime.describeSession === 'function'
        ? runtime.describeSession(session) : null;
      // The SAME host identity is handed to the parser and to the resolver, so a parser default or a
      // manifest mismatch can never manufacture a registration for another host.
      const envStatus = bindingsParser({ env: env && typeof env === 'object' ? env : {}, manifest: { instanceId: hostId } });
      const fromEnv = resolveMemoryRepositoryIdentity({ snapshot, descriptor, bindingsStatus: envStatus, instanceId: hostId });
      const envSource = envStatus && envStatus.source === 'env' && Array.isArray(envStatus.bindings) && envStatus.bindings.length
        ? 'env' : null;
      if (fromEnv && typeof fromEnv.memory_repository_id === 'string' && fromEnv.memory_repository_id) {
        _countLookup(null);
        return {
          memory_repository_id: fromEnv.memory_repository_id,
          reason: null,
          registration_source: envSource || 'env',
          lookups: lookups(),
        };
      }
      const settingStatus = settingBindingsStatus(hostId);
      if (!settingStatus) {
        // Nothing is registered anywhere: report the environment spelling's own verdict — never a
        // manufactured reason, and never a fallback identity.
        const reason = fromEnv && typeof fromEnv.reason === 'string' && fromEnv.reason
          ? fromEnv.reason : 'repository_binding_unavailable';
        return unresolved(reason, envSource);
      }
      const fromSetting = resolveMemoryRepositoryIdentity({
        snapshot, descriptor, bindingsStatus: settingStatus, instanceId: hostId,
      });
      const reason = fromSetting && typeof fromSetting.reason === 'string' && fromSetting.reason ? fromSetting.reason : null;
      if (reason) return unresolved(reason, 'setting');
      _countLookup(null);
      return {
        memory_repository_id: fromSetting.memory_repository_id,
        reason: null,
        registration_source: 'setting',
        lookups: lookups(),
      };
    } catch {
      // REPORT: reason code only — an unprovable identity is `null` (session scope), never a guess and
      // never a failed memory request. The exception text may carry private paths.
      console.error('[agent-memory] repository identity resolution failed (reason=repository_scope_failed)');
      return unresolved(REPOSITORY_SCOPE_FAILED);
    }
  }

  const getMemoryRepositoryIdentity = function getMemoryRepositoryIdentity(session) {
    const resolved = getMemoryRepositoryResolution(session);
    return resolved.memory_repository_id || null;
  };
  // The richer seam, BESIDE the unchanged string accessor: the API and the report read the reason and
  // the since-boot counts here, so neither has to re-run (and re-count) a lookup.
  getMemoryRepositoryIdentity.resolution = getMemoryRepositoryResolution;
  getMemoryRepositoryIdentity.lookups = getMemoryRepositoryLookupCounts;
  return getMemoryRepositoryIdentity;
}

module.exports = {
  createMemoryRepositoryIdentity,
  getMemoryRepositoryLookupCounts,
  shouldCollectMemoryRemote,
  _resetMemoryRepositoryLookupCounts,
};
