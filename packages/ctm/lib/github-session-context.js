'use strict';

// The CTM-side SESSION SELECTOR service.
//
// This module answers ONE question for the launch path: "which GitHub account does THIS canonical
// CTM session use on THIS machine?" -- and persists the owner's desired answer for the NEXT
// spawn/resume. It owns no token, no profile path and no global git config: it produces a
// token-free selection and the trusted owned helper/bin paths a later launcher adds to a child env.
//
// Composition-root dependencies, all injected (explicit DI; the factory does no I/O of its own):
//   dbModule                  the DB owner: getSetting / getSettingsByPrefix / awaited setSetting,
//                             plus the read-only session/worker row readers.
//   getSession(id)            the CTM live-session map reader (trusted actual capture).
//   resolveParentCtmSessionId the EXISTING delegate-worker parent resolver (provider thread -> CTM id).
//   getMachineId()            the CTM cached MINTED machine identity (future bootstrap). Never a
//                             hostname, never MEMDA_GITHUB_OWNER_MACHINE_ID, never CTM_INSTANCE_ID.
//   env                       the TRUSTED server environment (path resolution only).
//   instanceRole              the existing host role (lib/instance-role.js is the sole authority).
//   getOrigin(cwd)?           read-only `git remote get-url origin`; defaults to a bounded,
//                             env-scrubbed child.
//   readWorld({machineId})?   the provider-owned account snapshot; defaults to the memda store.
//
// The three selector settings and the world snapshot are the ONLY persisted state; nothing here
// writes a running environment (the "applies on next spawn" rule).

const path = require('node:path');
const fsp = require('node:fs/promises');
// The ONE Git execution authority (bounded buffer + deadline, probe semaphore, caller-supplied
// environment): this module never spawns a child of its own.
const { gitStrict } = require('../git-utils');

const {
  githubError,
  selectGithubAccount,
  normalizeGitRemote,
} = require('@memda/shared/github-account-selection');
const { resolveGithubPaths } = require('@memda/shared/github-paths');
const hostIdentity = require('@memda/shared/host-identity');
const {
  ACCOUNT_ID_ENV,
  MACHINE_ID_ENV,
  REVISION_ENV,
  CONFIG_COUNT_KEY,
  CREDENTIAL_HELPER_KEY,
  CREDENTIAL_USERNAME_KEY,
  MAX_CONFIG_COUNT,
  posixSingleQuote,
} = require('@memda/shared/github-session-env');
const { shouldSandboxCli } = require('./instance-role');

// The ONE settings-key shape: `github_account_session:<canonical CTM session id>`. The value is
// exactly {version:1, machineId, accountId}; a null/absent value means "no persisted selection".
const SESSION_SELECTOR_KEY_PREFIX = 'github_account_session:';
const SESSION_SELECTOR_VERSION = 1;
const SELECTOR_KEYS = Object.freeze(['version', 'machineId', 'accountId']);
const MAX_SESSION_ID_LENGTH = 160;
const MAX_MACHINE_ID_LENGTH = 200;

// The FIXED set of throw-site
// hints a selector "unavailable" carries, so a production refusal names the site it came from
// without ever carrying raw text. Every throw below draws its hint from this array; the
// source lint-test fails a site whose hint is missing or outside the set.
const CONTEXT_UNAVAILABLE_HINTS = Object.freeze([
  'machine_id',      // requireMachineId
  'db_module',       // requireDb
  'setting_read',    // readSetting catch
  'world_reader',    // loadWorld catch
  'world_snapshot',  // publicSelectionWorld null snapshot
  'world_module',    // defaultReadWorld provider-module require failure
  'world_store',     // defaultReadWorld getSnapshot non-coded
  'live_session',    // readLiveSession catch
  'owner_row',       // readOwnerRow catch and the stub/absent owner-row checks
  'worker_row',      // readWorkerRow catch
  'role_blocked',    // githubRoleBlocked refusals
  'parent_resolver', // missing parent resolver
  'active_context',  // live capture sanity checks
  'settings_prefix', // missing getSettingsByPrefix
  'env_contract',    // owned-credential / spawn-env contract checks
]);

// A caught cause's TYPE (OpenTelemetry exception.type): its `code` when that is a machine-shaped
// token, else its `name`, bounded. Never its message -- a caught message may carry a path or a token.
const CAUSE_TYPE_CODE_RE = /^[A-Z0-9_]{1,64}$|^[a-z_]{1,64}$/;
function causeTypeOf(error) {
  if (error && typeof error.code === 'string' && CAUSE_TYPE_CODE_RE.test(error.code)) return error.code;
  const name = error && typeof error.name === 'string' ? error.name : '';
  return (name !== '' && name.length <= 64) ? name : 'Error';
}

// The only sources the pure selector can produce. A capture whose source is anything else did not
// come from this app's own selection step.
const SELECTION_SOURCES = Object.freeze(['session', 'project', 'machine', 'sole']);
// Git writes the canonical decimal form (`0` or no leading zero); `01` is not its spelling.
const CANONICAL_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;
// The two indexed transport names. An indexed name must be EXACTLY this shape: `GIT_CONFIG_KEY_07`
// and `GIT_CONFIG_VALUE_x` are malformed transport, while non-indexed git variables
// (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_PARAMETERS`,...) are somebody else's and stay untouched.
const INDEXED_CONFIG_PREFIX_RE = /^GIT_CONFIG_(?:KEY|VALUE)_/;
const INDEXED_CONFIG_RE = /^GIT_CONFIG_(?:KEY|VALUE)_(\d+)$/;

// A canonical (lower-case, hyphenated) UUID -- the only shape the provider store mints for an
// accountId (crypto.randomUUID()). A login is never a canonical id and is never inferred as one.
const ACCOUNT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

// The account fields a launch plan may carry: public selection facts only. The provider's
// `profileId` (a native-profile reference) and every absolute path stay provider-side.
// `machineId` is kept when the provider stamped one: it is the machine-qualified selection fact the
// selector refuses on, and dropping it would silently accept another machine's account.
const PUBLIC_ACCOUNT_KEYS = Object.freeze(['accountId', 'provider', 'host', 'githubUserId', 'login', 'enabled', 'machineId']);

// A read-only origin probe is bounded on purpose: no inherited GIT_DIR/GIT_WORK_TREE can make an
// unrelated repository win, and the child is killed rather than left to hang a launch.
const GIT_ORIGIN_TIMEOUT_MS = 3000;
const GIT_ORIGIN_MAX_BUFFER = 64 * 1024;
const GIT_ENV_SCRUB_KEYS = Object.freeze([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CONFIG', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_DISCOVERY_ACROSS_FILESYSTEM',
]);

// --- pure helpers ------------------------------------------------------------

/** The ONE settings key for a canonical CTM session id. */
function sessionSelectorKey(ctmSessionId) {
  return `${SESSION_SELECTOR_KEY_PREFIX}${String(ctmSessionId)}`;
}

function isCanonicalAccountId(value) {
  return typeof value === 'string' && ACCOUNT_ID_RE.test(value);
}

/** Bounded, non-empty, no control characters -- or a fixed invalid_argument. */
function assertSessionId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id || id.length > MAX_SESSION_ID_LENGTH || CONTROL_RE.test(id)) throw githubError('invalid_argument');
  return id;
}

function assertCanonicalAccountId(value) {
  if (!isCanonicalAccountId(value)) throw githubError('invalid_argument');
  return value;
}

/**
 * Validate ONE persisted selector value against the trusted minted machine id. A corrupt selector
 * is a fixed github_config_conflict / account_machine_mismatch -- never "no selection", because
 * treating it as absent would silently fall back to the machine default.
 *
 * @returns {{version: number, machineId: string, accountId: string}|null}
 */
function readSessionSelector(raw, { machineId, priors = [] } = {}) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw githubError('github_config_conflict');
  const keys = Object.keys(raw);
  if (keys.length !== SELECTOR_KEYS.length || !SELECTOR_KEYS.every((key) => keys.includes(key))) {
    throw githubError('github_config_conflict');
  }
  if (raw.version !== SESSION_SELECTOR_VERSION) throw githubError('github_config_conflict');
  if (!isCanonicalAccountId(raw.accountId)) throw githubError('github_config_conflict');
  if (typeof raw.machineId !== 'string' || raw.machineId === '' || raw.machineId.length > MAX_MACHINE_ID_LENGTH) {
    throw githubError('github_config_conflict');
  }
  if (typeof machineId === 'string' && machineId !== '' && !sameMachineOrPrior(raw.machineId, machineId, priors)) {
    throw githubError('account_machine_mismatch', { machineId });
  }
  return { version: SESSION_SELECTOR_VERSION, machineId: typeof machineId === 'string' && machineId !== '' ? machineId : raw.machineId, accountId: raw.accountId };
}

/**
 * ONE comparison for "is this stored machine id THIS machine?": equal to the live minted id, or one
 * of the prior ids the identity file recorded for this same machine (append-only lineage). An id in
 * neither is another machine's and keeps the caller's account_machine_mismatch.
 */
function sameMachineOrPrior(stored, live, priors) {
  if (stored === live) return true;
  if (typeof stored !== 'string' || stored === '' || typeof live !== 'string' || live === '') return false;
  return Array.isArray(priors) && priors.includes(stored);
}

/** Prior ids of this machine from its identity file; [] when absent or unreadable (strict compare then). */
function defaultPriorMachineIds(env = process.env) {
  try {
    const explicit = typeof env.CTM_GITHUB_IDENTITY_FILE === 'string' ? env.CTM_GITHUB_IDENTITY_FILE.trim() : '';
    // readIdentityFile is the one ledgered reader of instance-id.json (MT-HOST-IDENTITY-BOOT-FILE).
    const identity = explicit !== '' && path.isAbsolute(explicit)
      ? hostIdentity.readIdentityFile(path.dirname(explicit), path.basename(explicit))
      : hostIdentity.readIdentityFile(require('@memda/agent/lib/ctm-data-dir').resolveCtmDataDir(env));
    return identity ? identity.priorInstanceIds : [];
  } catch (_error) {
    return []; // expected: no/unreadable identity file means no recorded priors -- the strict compare applies
  }
}

/** Deep structural equality over JSON-shaped values (settings round-trip through JSON). */
function sameSelectorValue(left, right) {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key)
    && sameSelectorValue(left[key], right[key]));
}

/** The public, path-free selection metadata of ONE provider account record. */
function publicSelectionAccount(account) {
  if (!account || typeof account !== 'object' || typeof account.accountId !== 'string' || account.accountId === '') {
    return null;
  }
  const projected = {};
  for (const key of PUBLIC_ACCOUNT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(account, key) && account[key] !== undefined) projected[key] = account[key];
  }
  return projected;
}

/**
 * Project a provider snapshot down to the launch plan's own shape: ownerMachineId, revision,
 * accounts and bindings -- nothing else. `nativeProfiles` (absolute configDir references) and
 * `nativeGh.path` are deliberately dropped, so a plan input can never carry a profile path.
 */
function publicSelectionWorld(snapshot, machineId, priors = []) {
  if (!snapshot || typeof snapshot !== 'object') throw githubError('context_unavailable', { hint: 'world_snapshot' });
  const ownerMachineId = typeof snapshot.ownerMachineId === 'string' ? snapshot.ownerMachineId : '';
  if (!sameMachineOrPrior(ownerMachineId, machineId, priors)) throw githubError('account_machine_mismatch', { machineId });
  const revision = Number.isInteger(snapshot.revision) && snapshot.revision >= 0 ? snapshot.revision : 0;
  const accounts = (Array.isArray(snapshot.accounts) ? snapshot.accounts : [])
    .map(publicSelectionAccount)
    .filter(Boolean);
  const source = snapshot.bindings && typeof snapshot.bindings === 'object' ? snapshot.bindings : {};
  const machine = typeof source.machine === 'string' && source.machine !== '' ? source.machine : null;
  const projects = {};
  const sourceProjects = source.projects && typeof source.projects === 'object' ? source.projects : {};
  for (const [key, accountId] of Object.entries(sourceProjects)) {
    if (typeof accountId === 'string' && accountId !== '') projects[key] = accountId;
  }
  return { ownerMachineId, revision, accounts, bindings: { machine, projects } };
}

/** The empty provider world of an install with no GitHub metadata at all (CTM-only install). */
function emptyGithubWorld(machineId) {
  return {
    version: SESSION_SELECTOR_VERSION,
    revision: 0,
    ownerMachineId: machineId,
    nativeGh: null,
    nativeProfiles: {},
    accounts: [],
    bindings: { machine: null, projects: {} },
  };
}

/** The existing host-role predicate is the SOLE authority on whether GitHub is enabled here. */
function resolveHostRole(instanceRole) {
  if (typeof instanceRole === 'string') return instanceRole.trim();
  if (instanceRole && typeof instanceRole === 'object' && typeof instanceRole.role === 'string') {
    return instanceRole.role.trim();
  }
  return '';
}

/**
 * dev/test/unknown/undefined host roles and the canonical `worker` agent role skip GitHub
 * metadata, defaults and installer entirely -- before any file read. An explicit account id can
 * never turn a worker into the machine owner.
 */
function githubRoleBlocked({ instanceRole, agentRole } = {}) {
  if (String(agentRole === undefined || agentRole === null ? '' : agentRole).trim() === 'worker') return true;
  return shouldSandboxCli(resolveHostRole(instanceRole));
}

/**
 * Read the process-scoped Git config transport as an ORDERED entry list. Strict on purpose (the
 * same contract packages/shared/github-session-env.js's builder reads): a half-understood transport could
 * hand a credential to the wrong host, so a malformed one is github_config_conflict, never a
 * silent miss.
 */
function readIndexedGitEntries(env) {
  // Every name carrying an indexed-transport prefix must be EXACTLY the transport Git writes:
  // `GIT_CONFIG_KEY_bad`, `GIT_CONFIG_VALUE_-1` and a zero-leading `GIT_CONFIG_KEY_07` are a
  // half-understood transport -- refused here just as packages/shared/github-session-env.js refuses them,
  // never silently ignored. Non-indexed git variables (`GIT_CONFIG_NOSYSTEM`,
  // `GIT_CONFIG_PARAMETERS`,...) are somebody else's and stay untouched.
  const seen = new Set();
  for (const name of Object.keys(env)) {
    if (!INDEXED_CONFIG_PREFIX_RE.test(name)) continue;
    const match = INDEXED_CONFIG_RE.exec(name);
    const parsed = match ? Number(match[1]) : NaN;
    if (!match || !Number.isSafeInteger(parsed) || String(parsed) !== match[1]) {
      throw githubError('github_config_conflict');
    }
    seen.add(parsed);
  }
  const rawCount = env[CONFIG_COUNT_KEY];
  let count = 0;
  if (rawCount !== undefined && rawCount !== null) {
    if (typeof rawCount !== 'string' || !CANONICAL_DECIMAL_RE.test(rawCount)) throw githubError('github_config_conflict');
    count = Number(rawCount);
    if (!Number.isSafeInteger(count) || count > MAX_CONFIG_COUNT) throw githubError('github_config_conflict');
  }
  // A stray well-formed indexed name outside the declared count is an inconsistency, never ignored.
  for (const index of seen) {
    if (index >= count) throw githubError('github_config_conflict');
  }
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const key = env[`GIT_CONFIG_KEY_${index}`];
    const value = env[`GIT_CONFIG_VALUE_${index}`];
    if (typeof key !== 'string' || key === '' || typeof value !== 'string') throw githubError('github_config_conflict');
    entries.push({ key, value });
  }
  return entries;
}

/**
 * Verify that the ACTUAL spawn environment carries exactly the three entries this app appends for
 * THIS selection, in the builder's order:
 *
 *   [base]   credential.https://github.com.helper = ''                        (reset inherited list)
 *   [base+1] credential.https://github.com.helper = !'<selection.helperPath>'  (the OWNED helper)
 *   [base+2] credential.https://github.com.username = selection.login
 *
 * The managed triple is APPENDED, so it is exactly the LAST three entries: the builder deliberately
 * preserves every VALID inherited entry, so earlier entries are not required to be github-scoped or
 * empty. An inherited `!`-prefixed helper -- ours at another path, or anyone else's -- is
 * intentionally reset away by the managed `''` (which clears the accumulated helper list before the
 * owned helper is added) and is NOT a failure. Only the last three are this app's own contract: a
 * `!` helper at a path other than `selection.helperPath` within the triple, or a foreign entry
 * appended after it, fails -- a bare "some helper exists" check would let a tampered environment
 * pass as this app's binding. The expected value is derived with the shared builder's own quote
 * function.
 *
 * @throws GithubError context_unavailable (missing/mismatched owned entries) | github_config_conflict
 */
function assertOwnedGithubGitEntries(env, { helperPath, login }) {
  if (typeof helperPath !== 'string' || helperPath === '' || !path.isAbsolute(helperPath)) {
    throw githubError('context_unavailable', { hint: 'env_contract' });
  }
  if (typeof login !== 'string' || login === '') throw githubError('context_unavailable', { hint: 'env_contract' });
  const entries = readIndexedGitEntries(env);
  if (entries.length < 3) throw githubError('context_unavailable', { hint: 'env_contract' });
  const base = entries.length - 3;
  const helperKey = CREDENTIAL_HELPER_KEY.toLowerCase();
  const usernameKey = CREDENTIAL_USERNAME_KEY.toLowerCase();

  // The managed triple must carry the exact expected keys and values, in the builder's order.
  if (entries[base].key.toLowerCase() !== helperKey) throw githubError('context_unavailable', { hint: 'env_contract' });
  if (entries[base].value !== '') throw githubError('context_unavailable', { hint: 'env_contract' });
  if (entries[base + 1].key.toLowerCase() !== helperKey) throw githubError('context_unavailable', { hint: 'env_contract' });
  if (entries[base + 1].value !== `!${posixSingleQuote(helperPath)}`) throw githubError('context_unavailable', { hint: 'env_contract' });
  if (entries[base + 2].key.toLowerCase() !== usernameKey) throw githubError('context_unavailable', { hint: 'env_contract' });
  if (entries[base + 2].value !== login) throw githubError('context_unavailable', { hint: 'env_contract' });
}

/**
 * Pure capture of what a RUNNING launch actually got. The receipt is bounded and token-free:
 * machineId, accountId, revision, source, helperMode and the environmentOverride presence flag.
 * A non-null selection MUST match the actual spawn environment -- a mutable plan is never evidence
 * of an applied selection.
 */
function captureGithubSessionContext({ spawnEnv, selection = null, machineId = null, ownerEnabled = true } = {}) {
  const env = spawnEnv && typeof spawnEnv === 'object' ? spawnEnv : {};
  const has = (key) => Object.prototype.hasOwnProperty.call(env, key);
  const environmentOverride = has('GH_TOKEN') || has('GITHUB_TOKEN');
  const unbound = {
    machineId: typeof machineId === 'string' && machineId !== '' ? machineId : null,
    accountId: null,
    revision: null,
    source: null,
    helperMode: 'none',
    environmentOverride,
  };
  if (ownerEnabled !== true || !selection || typeof selection !== 'object' || selection.accountId == null) {
    return unbound;
  }
  const accountId = typeof selection.accountId === 'string' ? selection.accountId : '';
  const selectedMachine = typeof selection.machineId === 'string' ? selection.machineId : '';
  if (!isCanonicalAccountId(accountId) || selectedMachine === '') throw githubError('context_unavailable', { hint: 'env_contract' });
  if (String(env[ACCOUNT_ID_ENV] || '') !== accountId) throw githubError('context_unavailable', { hint: 'env_contract' });
  if (String(env[MACHINE_ID_ENV] || '') !== selectedMachine) throw githubError('context_unavailable', { hint: 'env_contract' });
  // A safe-integer revision and one of the selector's own sources: anything else is not the plan
  // this app resolved. The environment revision must be the EXACT canonical spelling the builder
  // wrote (`String(selection.revision)`): `''` is 0 to `Number()`, `07` is 7 and `1e0` is 1, and
  // each of those is a value this app never wrote into a spawn environment.
  if (!Number.isSafeInteger(selection.revision) || selection.revision < 0) throw githubError('context_unavailable', { hint: 'env_contract' });
  if (env[REVISION_ENV] !== String(selection.revision)) throw githubError('context_unavailable', { hint: 'env_contract' });
  const source = typeof selection.source === 'string' ? selection.source : '';
  if (!SELECTION_SOURCES.includes(source)) throw githubError('context_unavailable', { hint: 'env_contract' });
  assertOwnedGithubGitEntries(env, { helperPath: selection.helperPath, login: selection.login });
  return {
    machineId: selectedMachine,
    accountId,
    revision: selection.revision,
    source,
    helperMode: 'https',
    environmentOverride,
  };
}

/**
 * The default read-only origin probe: exactly `git remote get-url origin`, null on any failure.
 *
 * It runs through the EXISTING Git execution authority (`gitStrict`), which already owns the
 * process policy (probe semaphore, wall deadline, max buffer, missing-cwd refusal), so this module
 * adds no second spawn authority of its own. The env is still a SCRUBBED COPY of the trusted
 * caller environment -- an inherited GIT_DIR/GIT_WORK_TREE can never make an unrelated repository
 * win -- and the raw url and the raw child error are never logged or returned: only the parsed
 * value. A missing/empty cwd, a non-zero exit, a timeout and a buffer overflow all read as null,
 * because `gitStrict` rejects rather than resolving partial output.
 */
async function defaultReadOrigin(cwd, env) {
  if (!cwd) return null;
  const childEnv = { ...(env && typeof env === 'object' ? env : process.env) };
  for (const key of GIT_ENV_SCRUB_KEYS) delete childEnv[key];
  let stdout;
  try {
    stdout = await gitStrict(cwd, ['remote', 'get-url', 'origin'], {
      env: childEnv,
      maxBuffer: GIT_ORIGIN_MAX_BUFFER,
      timeoutMs: GIT_ORIGIN_TIMEOUT_MS,
      operation: 'github-origin-read',
    });
  } catch {
    // Every failure mode is the same documented "no origin": nothing is rethrown, so the probe can
    // never fail a launch.
    return null;
  }
  const value = String(stdout || '').trim();
  return value === '' ? null : value;
}

/** The default world reader: the provider-owned store, lazily required (production only). */
async function defaultReadWorld({ machineId, paths, priorMachineIds = [] }) {
  const resolved = paths && typeof paths.accountFile === 'string' ? paths : resolveGithubPaths({ env: process.env });
  let stat;
  try {
    stat = await fsp.lstat(resolved.accountFile);
  } catch (error) {
    // No metadata file at all is the documented empty world: a CTM-only install needs no mkdir,
    // no native profile and no provider module load.
    if (error && error.code === 'ENOENT') return emptyGithubWorld(machineId);
    throw githubError('github_config_conflict');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw githubError('github_config_conflict', { hint: 'root-reference' });
  let createStore;
  try {
    ({ createGithubAccountStore: createStore } = require('@memda/agent/github/accounts.js'));
  } catch (error) {
    // The provider module is not loadable here: keep its type, never its message (which can name
    // an absolute install path).
    throw githubError('context_unavailable', { hint: 'world_module', cause: error, causeType: causeTypeOf(error) });
  }
  try {
    const store = createStore({ paths: resolved, machineId, priorMachineIds, native: null });
    return await store.getSnapshot();
  } catch (error) {
    if (error && typeof error.code === 'string') throw githubError(error.code);
    throw githubError('context_unavailable', { hint: 'world_store', cause: error, causeType: causeTypeOf(error) });
  }
}

// --- the service -------------------------------------------------------------

/**
 * Build the session-selector service. Inert: constructing it performs no I/O and loads no
 * provider module; every read/write goes through the injected dependencies at call time.
 */
function createGithubSessionService(deps = {}) {
  const dbModule = deps.dbModule || null;
  const getSession = typeof deps.getSession === 'function' ? deps.getSession : null;
  const resolveParent = typeof deps.resolveParentCtmSessionId === 'function' ? deps.resolveParentCtmSessionId : null;
  const machineIdSource = typeof deps.getMachineId === 'function' ? deps.getMachineId : null;
  const getSessionCwd = typeof deps.getSessionCwd === 'function' ? deps.getSessionCwd : null;
  const env = deps.env && typeof deps.env === 'object' ? deps.env : process.env;
  const instanceRole = deps.instanceRole;
  const readWorld = typeof deps.readWorld === 'function' ? deps.readWorld : null;
  const getOrigin = typeof deps.getOrigin === 'function' ? deps.getOrigin : null;
  const priorIds = () => (typeof deps.getPriorMachineIds === 'function' ? deps.getPriorMachineIds() : defaultPriorMachineIds(env));

  // ONE queue per canonical session id, shared by every operation this service performs, so a
  // pin's compare-and-set cannot interleave with a POST's write.
  const sessionQueues = new Map();

  function withSessionQueue(sessionId, fn) {
    const key = String(sessionId);
    const tail = sessionQueues.get(key) || Promise.resolve();
    const result = tail.then(() => fn());
    const chained = result.then(() => undefined, () => undefined);
    sessionQueues.set(key, chained);
    chained.then(() => {
      if (sessionQueues.get(key) === chained) sessionQueues.delete(key);
    });
    return result;
  }

  function readLiveSession(sessionId) {
    if (!getSession) return null;
    try {
      return getSession(sessionId) || null;
    } catch (error) {
      // A thrown live-map read is an UNAVAILABILITY. Reading it as "no live session" would let a
      // machine default stand in for an ACTIVE capture this process actually made, so it fails.
      throw githubError('context_unavailable', { hint: 'live_session', cause: error, causeType: causeTypeOf(error) });
    }
  }

  function readOwnerRow(sessionId) {
    if (!dbModule || typeof dbModule.getCtmSessionOwnerRow !== 'function') return null;
    try {
      return dbModule.getCtmSessionOwnerRow(sessionId) || null;
    } catch (error) {
      throw githubError('context_unavailable', { hint: 'owner_row', cause: error, causeType: causeTypeOf(error) });
    }
  }

  function readWorkerRow(sessionId) {
    if (!dbModule || typeof dbModule.getWorkerSession !== 'function') return null;
    try {
      return dbModule.getWorkerSession(sessionId) || null;
    } catch (error) {
      // A failed worker lookup must never read as "not a worker" -- that would give a worker the
      // machine owner's GitHub selection.
      throw githubError('context_unavailable', { hint: 'worker_row', cause: error, causeType: causeTypeOf(error) });
    }
  }

  function requireMachineId() {
    const raw = machineIdSource ? machineIdSource() : '';
    const machineId = typeof raw === 'string' ? raw.trim() : '';
    if (!machineId) throw githubError('context_unavailable', { hint: 'machine_id' });
    return machineId;
  }

  function requireDb() {
    if (!dbModule || typeof dbModule.getSetting !== 'function' || typeof dbModule.setSetting !== 'function') {
      throw githubError('context_unavailable', { hint: 'db_module' });
    }
    return dbModule;
  }

  /** A settings read failure is an unavailability, never "no selector stored". */
  function readSetting(db, key, fallback = null) {
    try {
      return db.getSetting(key, fallback);
    } catch (error) {
      throw githubError('context_unavailable', { hint: 'setting_read', cause: error, causeType: causeTypeOf(error) });
    }
  }

  async function loadWorld(machineId) {
    const reader = readWorld || defaultReadWorld;
    let snapshot;
    try {
      snapshot = await reader({ machineId, env, paths: resolveGithubPaths({ env }), priorMachineIds: priorIds() });
    } catch (error) {
      // A provider-layer failure keeps its own fixed code; anything else is a fixed unavailability.
      // Either way the caught error's TYPE (never its message) rides along, so a production refusal
      // names the layer that failed without leaking a path.
      if (error && typeof error.code === 'string' && /^[a-z_]+$/.test(error.code)) {
        throw githubError(error.code, { hint: 'world_reader', cause: error, causeType: causeTypeOf(error) });
      }
      throw githubError('context_unavailable', { hint: 'world_reader', cause: error, causeType: causeTypeOf(error) });
    }
    return publicSelectionWorld(snapshot, machineId, priorIds());
  }

  /** Canonical row existence: a live session OR a real (non-stub) ctm_sessions row. */
  function sessionExistsCanonically(sessionId) {
    if (readLiveSession(sessionId)) return true;
    const owner = readOwnerRow(sessionId);
    return !!(owner && owner.exists === true && owner.titleOnlyStub !== true);
  }

  /**
   * The canonical LOCAL, non-worker session a selector write may target. A remote mirror (a
   * non-empty currentOwner that is not this machine) is refused rather than written locally, and a
   * worker session has no implicit GitHub connection.
   */
  function assertLocalCanonicalSession(sessionId, machineId) {
    const live = readLiveSession(sessionId);
    if (live && String(live.agentRole || '') === 'worker') throw githubError('account_required');
    if (readWorkerRow(sessionId)) throw githubError('account_required');
    if (live) return { live, owner: null };
    const owner = readOwnerRow(sessionId);
    if (!owner || owner.exists !== true || owner.titleOnlyStub === true) throw githubError('context_unavailable', { hint: 'owner_row' });
    const currentOwner = String(owner.currentOwner || '');
    if (currentOwner !== '' && !sameMachineOrPrior(currentOwner, machineId, priorIds())) {
      throw githubError('account_machine_mismatch', { machineId });
    }
    return { live: null, owner };
  }

  /** The pure selection step shared by readLaunchInputs/resolveBinding. */
  function selectFromWorld({ inputs, world, projectKey }) {
    return selectGithubAccount({
      machineId: inputs.machineId,
      explicitAccountId: inputs.explicitAccountId,
      projectKey: typeof projectKey === 'string' ? projectKey : '',
      accounts: world.accounts,
      bindings: world.bindings,
      revision: world.revision,
    });
  }

  /**
   * Is there NO GitHub metadata file at all on this host? A zero-metadata install needs
   * no machine id, no DB read and no world snapshot -- the feature's own contract is "no GitHub
   * metadata ⇒ byte-for-byte old behavior" (lib/github-session-wiring.js). Any lstat outcome other
   * than ENOENT is not "absent", so a present-but-unreadable file still takes the fail-closed path.
   * A caller that injected its own `readWorld` keeps it: the file check belongs to the DEFAULT
   * production world reader only.
   */
  async function accountMetadataAbsent() {
    if (readWorld) return false;
    try {
      await fsp.lstat(resolveGithubPaths({ env }).accountFile);
      return false;
    } catch (error) {
      return !!(error && error.code === 'ENOENT');
    }
  }

  async function readLaunchInputs(input = {}) {
    const sessionId = assertSessionId(input.sessionId);
    if (githubRoleBlocked({ instanceRole, agentRole: input.agentRole })) return null;
    const explicit = input.explicitAccountId === null || input.explicitAccountId === undefined
      ? null
      : assertCanonicalAccountId(input.explicitAccountId);
    // A host with no GitHub metadata has no selection to fail closed on: answer the "no GitHub here"
    // input before touching machine id, DB or world. An explicit account id still takes the
    // fail-closed path below -- a configured selection can never fall back to the native identity.
    if (explicit === null && await accountMetadataAbsent()) return null;
    const machineId = requireMachineId();
    const db = requireDb();
    const key = sessionSelectorKey(sessionId);
    const raw = readSetting(db, key, null);
    const persisted = readSessionSelector(raw, { machineId, priors: priorIds() });
    const world = await loadWorld(machineId);
    const paths = resolveGithubPaths({ env });
    return {
      enabled: true,
      ctmSessionId: sessionId,
      machineId,
      ownerMachineId: world.ownerMachineId,
      world: { revision: world.revision, accounts: world.accounts, bindings: world.bindings },
      explicitAccountId: explicit === null ? (persisted ? persisted.accountId : null) : explicit,
      desiredSetting: persisted ? { ...persisted } : null,
      helperPath: paths.credentialHelper,
      binDir: paths.binDir,
    };
  }

  /**
   * Resolve the plan input to ONE token-free selection for a spawn whose final cwd is `cwd`.
   * `origin` may be supplied by the caller (already read); otherwise it is read read-only.
   */
  async function resolveLaunchSelection({ inputs, cwd = '', origin = undefined } = {}) {
    if (!inputs || inputs.enabled !== true) return null;
    if (!inputs.world || typeof inputs.world !== 'object') throw githubError('invalid_argument');
    let remote = origin;
    if (remote === undefined) {
      const read = getOrigin || ((value) => defaultReadOrigin(value, env));
      remote = await read(String(cwd || ''));
    }
    // '' (not a GitHub remote / no origin at all) yields no project key -- never an invented one.
    const projectKey = normalizeGitRemote(remote);
    const selection = selectFromWorld({ inputs, world: inputs.world, projectKey });
    if (!selection) return null;
    if (selection.error) throw githubError(selection.error.code);
    const account = (inputs.world.accounts || []).find((entry) => entry && entry.accountId === selection.accountId) || null;
    return {
      accountId: selection.accountId,
      machineId: inputs.machineId,
      login: account ? account.login : null,
      revision: selection.revision,
      source: selection.source,
      helperPath: inputs.helperPath,
      binDir: inputs.binDir,
    };
  }

  /**
   * Persist a resolved selection as the desired selector for the NEXT spawn -- but only while the
   * captured plan is still current (compare-and-set on the desired setting, re-read INSIDE the
   * per-session queue). A concurrent POST for B is never overwritten by a slower plan A.
   */
  async function pinSelection({ sessionId, selection = null, inputs = null } = {}) {
    const id = assertSessionId(sessionId);
    if (!selection || typeof selection !== 'object' || selection.accountId == null) {
      return { persisted: false, reason: 'no_selection', ctmSessionId: id };
    }
    if (!inputs || inputs.enabled !== true) throw githubError('invalid_argument');
    if (typeof inputs.machineId !== 'string' || inputs.machineId === '') throw githubError('invalid_argument');
    // The plan must be THIS session's plan (a plan for another session is a tampered input).
    if (inputs.ctmSessionId !== id) throw githubError('invalid_argument');
    const accountId = assertCanonicalAccountId(selection.accountId);
    // ...and the selection must name THIS machine -- the current minted identity, not whatever the
    // caller happened to carry.
    const machineId = requireMachineId();
    if (!sameMachineOrPrior(inputs.machineId, machineId, priorIds())) throw githubError('account_machine_mismatch', { machineId });
    if (typeof selection.machineId !== 'string' || !sameMachineOrPrior(selection.machineId, machineId, priorIds())) {
      throw githubError('account_machine_mismatch', { machineId });
    }
    const db = requireDb();
    return withSessionQueue(id, async () => {
      // A permanently deleted session, a foreign mirror or a worker cannot resurrect a selector.
      assertLocalCanonicalSession(id, machineId);
      const key = sessionSelectorKey(id);
      const current = readSetting(db, key, null);
      if (!sameSelectorValue(current, inputs.desiredSetting)) {
        return { persisted: false, reason: 'superseded', ctmSessionId: id };
      }
      await db.setSetting(key, { version: SESSION_SELECTOR_VERSION, machineId, accountId });
      return {
        persisted: true,
        ctmSessionId: id,
        machineId,
        accountId,
        revision: inputs.world && Number.isInteger(inputs.world.revision) ? inputs.world.revision : null,
      };
    });
  }

  /**
   * Re-resolve ONE provider thread or CTM id to its canonical CTM session and answer the ACTIVE
   * binding when this process owns the running launch, the desired selector otherwise.
   */
  async function resolveBinding({ agentSessionId, origin = undefined } = {}) {
    const raw = typeof agentSessionId === 'string' ? agentSessionId.trim() : '';
    if (!raw || raw.length > MAX_SESSION_ID_LENGTH || CONTROL_RE.test(raw)) throw githubError('invalid_argument');
    if (githubRoleBlocked({ instanceRole })) throw githubError('context_unavailable', { hint: 'role_blocked' });
    if (!resolveParent) throw githubError('context_unavailable', { hint: 'parent_resolver' });
    const machineId = requireMachineId();
    const db = requireDb();

    const resolved = resolveParent({ getSession, dbModule }, raw) || {};
    let ctmSessionId = String(resolved.parent_ctm_session_id || '');
    if (!ctmSessionId) {
      // The delegate resolver canonicalises a LIVE CTM id or a provider thread that still maps to an
      // owner; a CLOSED/restorable canonical CTM id has no live tab and comes back `unresolved`.
      // Such an id is still a real session on this machine's ledger -- accept it from the row, so a
      // restored/closed session keeps its selector. An unknown id has no row and stays
      // account_required, and a title-only stub is not ownership (it has exists:false).
      const ownRow = readOwnerRow(raw);
      if (ownRow && ownRow.exists === true && ownRow.titleOnlyStub !== true) ctmSessionId = raw;
    }
    // An unknown/empty/unresolved caller identity is account_required -- never another session and
    // never this machine's default.
    if (!ctmSessionId) throw githubError('account_required');

    const live = readLiveSession(ctmSessionId);
    if (live && String(live.agentRole || '') === 'worker') throw githubError('account_required');
    if (readWorkerRow(ctmSessionId)) throw githubError('account_required');
    if (!live) {
      const owner = readOwnerRow(ctmSessionId);
      if (!owner || owner.exists !== true || owner.titleOnlyStub === true) throw githubError('context_unavailable', { hint: 'owner_row' });
      const currentOwner = String(owner.currentOwner || '');
      if (currentOwner !== '' && !sameMachineOrPrior(currentOwner, machineId, priorIds())) {
        throw githubError('account_machine_mismatch', { machineId });
      }
    }

    // The running launch is authoritative when this process captured it: an unbound running launch
    // stays unbound even if a machine default was added afterwards.
    if (live && Object.prototype.hasOwnProperty.call(live, '_githubAccountContext')) {
      const active = live._githubAccountContext && typeof live._githubAccountContext === 'object'
        ? live._githubAccountContext
        : {};
      // The running launch must belong to THIS machine even when it captured NO account: an
      // unbound capture from another machine is not this machine's binding.
      const activeMachine = typeof active.machineId === 'string' ? active.machineId.trim() : '';
      if (!activeMachine) throw githubError('context_unavailable', { hint: 'active_context' });
      if (!sameMachineOrPrior(activeMachine, machineId, priorIds())) throw githubError('account_machine_mismatch', { machineId });
      if (active.accountId === null || active.accountId === undefined) {
        return { ctmSessionId, machineId, accountId: null, source: null, revision: null };
      }
      // A capture this app wrote always carries a canonical id; anything else is not our capture.
      if (!isCanonicalAccountId(active.accountId)) throw githubError('context_unavailable', { hint: 'active_context' });
      const accountId = active.accountId;
      const world = await loadWorld(machineId);
      const account = world.accounts.find((entry) => entry && entry.accountId === accountId) || null;
      if (!account) throw githubError('account_unknown');
      if (account.enabled === false) throw githubError('account_disabled');
      if (typeof account.machineId === 'string' && !sameMachineOrPrior(account.machineId, machineId, priorIds())) {
        throw githubError('account_machine_mismatch', { machineId });
      }
      // The revision is the CAPTURED spawn revision, not the new global one; current metadata is
      // still consulted for enabled/machine.
      return {
        ctmSessionId,
        machineId,
        accountId,
        source: typeof active.source === 'string' && active.source !== '' ? active.source : null,
        revision: Number.isSafeInteger(active.revision) && active.revision >= 0 ? active.revision : null,
      };
    }

    const key = sessionSelectorKey(ctmSessionId);
    const persisted = readSessionSelector(readSetting(db, key, null), { machineId, priors: priorIds() });
    const world = await loadWorld(machineId);
    const cwd = String((live && live.cwd) || (getSessionCwd ? getSessionCwd(ctmSessionId) : '') || '');
    let remote = origin;
    if (remote === undefined) {
      const read = getOrigin || ((value) => defaultReadOrigin(value, env));
      remote = await read(cwd);
    }
    const projectKey = normalizeGitRemote(remote);
    const inputs = {
      enabled: true,
      machineId,
      explicitAccountId: persisted ? persisted.accountId : null,
      world,
    };
    const selection = selectFromWorld({ inputs, world, projectKey });
    if (!selection) throw githubError('account_required');
    if (selection.error) throw githubError(selection.error.code);
    return {
      ctmSessionId,
      machineId,
      accountId: selection.accountId,
      source: selection.source,
      revision: selection.revision,
    };
  }

  /**
   * Set the desired selector for a canonical local, non-worker session. The account, its machine
   * and the current metadata revision are all validated BEFORE the queue, then re-checked inside it.
   * Nothing about a running environment changes: this applies on the next spawn.
   */
  async function setSessionAccount({ sessionId, accountId, expectedRevision } = {}) {
    const id = assertSessionId(sessionId);
    const account = assertCanonicalAccountId(accountId);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw githubError('invalid_argument');
    if (githubRoleBlocked({ instanceRole })) throw githubError('context_unavailable', { hint: 'role_blocked' });
    const machineId = requireMachineId();
    const db = requireDb();
    assertLocalCanonicalSession(id, machineId);
    const world = await loadWorld(machineId);
    if (world.revision !== expectedRevision) {
      throw githubError('revision_conflict', { machineId, revision: world.revision });
    }
    const record = world.accounts.find((entry) => entry && entry.accountId === account) || null;
    if (!record) throw githubError('account_unknown');
    if (record.enabled === false) throw githubError('account_disabled');
    if (typeof record.machineId === 'string' && !sameMachineOrPrior(record.machineId, machineId, priorIds())) {
      throw githubError('account_machine_mismatch', { machineId });
    }
    return withSessionQueue(id, async () => {
      const fresh = await loadWorld(machineId);
      if (fresh.revision !== expectedRevision) {
        throw githubError('revision_conflict', { machineId, revision: fresh.revision });
      }
      // Re-checked INSIDE the queue, immediately before the write: a session deleted, closed into a
      // worker, or re-owned by another machine while this call waited must not get a selector.
      assertLocalCanonicalSession(id, machineId);
      await db.setSetting(sessionSelectorKey(id), {
        version: SESSION_SELECTOR_VERSION, machineId, accountId: account,
      });
      return {
        ctmSessionId: id,
        machineId,
        accountId: account,
        revision: fresh.revision,
        appliesOn: 'next_spawn',
      };
    });
  }

  /**
   * Clear one session's selector. Intended for the permanent-delete path only: close/resume keep
   * the selection, a permanent delete clears it.
   */
  async function clearSessionSelection(sessionId) {
    const id = assertSessionId(sessionId);
    const db = requireDb();
    return withSessionQueue(id, async () => {
      const before = db.getSetting(sessionSelectorKey(id), null);
      await db.setSetting(sessionSelectorKey(id), null);
      return { ctmSessionId: id, cleared: before !== null && before !== undefined };
    });
  }

  /**
   * Boot reconciliation: clear selectors whose canonical session is gone, and keep every selector
   * whose row still exists (including closed/restorable sessions and foreign-owned rows).
   */
  async function reconcileOrphanedSelections() {
    const db = requireDb();
    if (typeof db.getSettingsByPrefix !== 'function') throw githubError('context_unavailable', { hint: 'settings_prefix' });
    const rows = db.getSettingsByPrefix(SESSION_SELECTOR_KEY_PREFIX) || [];
    const cleared = [];
    const retained = [];
    for (const row of rows) {
      if (!row || typeof row.key !== 'string' || !row.key.startsWith(SESSION_SELECTOR_KEY_PREFIX)) continue;
      const id = row.key.slice(SESSION_SELECTOR_KEY_PREFIX.length);
      if (!id) continue;
      if (row.value === null || row.value === undefined) continue; // already cleared: idempotent
      const outcome = await withSessionQueue(id, async () => {
        // Re-checked INSIDE the queue: a session created after the initial scan is not cleared.
        if (sessionExistsCanonically(id)) return { cleared: false };
        await db.setSetting(sessionSelectorKey(id), null);
        return { cleared: true };
      });
      if (outcome.cleared) cleared.push(id);
      else retained.push(id);
    }
    return { scanned: rows.length, cleared, retained };
  }

  return {
    readLaunchInputs,
    resolveLaunchSelection,
    pinSelection,
    resolveBinding,
    setSessionAccount,
    clearSessionSelection,
    reconcileOrphanedSelections,
  };
}

module.exports = {
  SESSION_SELECTOR_KEY_PREFIX,
  SESSION_SELECTOR_VERSION,
  MAX_SESSION_ID_LENGTH,
  CONTEXT_UNAVAILABLE_HINTS,
  causeTypeOf,
  sessionSelectorKey,
  isCanonicalAccountId,
  readSessionSelector,
  publicSelectionWorld,
  emptyGithubWorld,
  githubRoleBlocked,
  captureGithubSessionContext,
  defaultReadOrigin,
  defaultReadWorld,
  sameMachineOrPrior,
  defaultPriorMachineIds,
  createGithubSessionService,
};
