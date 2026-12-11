'use strict';

// The LAUNCH-path glue for the GitHub session selector.
//
// lib/github-session-context.js owns the persisted selector, the token-free world
// snapshot and the capture of what a spawn ACTUALLY got. THIS module owns everything the launch path
// itself does with one of those selections, so the two orchestrators (lib/session-create/prepared.js
// and server/parts/55-set-deferred.js) and the pure resolver (lib/create/resolve-launch-params.js)
// stay thin call sites:
//
//   resolveGithubLaunchPlanFields()   the launch-plan worker phase: resolves the token-free inputs to
//                                     ONE selection AFTER the final resume cwd and the project config
//                                     are known, plus the plan/fingerprint fields derived from it.
//   readGithubLaunchSpecFields()      the create/deferred phase: asks the TRUSTED service for this
//                                     session's token-free inputs (null on a host/role with no
//                                     GitHub) and reports whether the service existed at all.
//   applyGithubLaunchEnv()            the PURE resolver's env step, applied to the FINAL intended
//                                     child env immediately before the host-role guard; the
//                                     applyGithubEnvToLaunchEnv() wrapper mutates the caller's env
//                                     object in place.
//   ensureOwnedGithubLaunchers()      the async OWNER composition step that materializes the owned
//                                     wrapper pair (<binDir>/gh + <binDir>/ctm-gh-credential) before a
//                                     selected spawn; the installer is an injected seam, so a test
//                                     records the call and never writes a real HOME.
//   installGithubLaunchersForPlan()   the refusal-shaping wrapper around it: { ok, code } -- a failed
//                                     install REFUSES the launch, it never falls through to a
//                                     PATH-discovered native gh.
//   pinGithubPlanSelection()          persists the resolved selection through the service's own
//                                     compare-and-set so a later MCP read agrees with the launch that
//                                     actually ran.

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  githubError,
  redactGithubError,
  normalizeGitRemote,
  selectGithubAccount,
} = require('@memda/shared/github-account-selection');
const {
  SELECTOR_PREFIX,
  buildGithubSessionEnv,
  stripGithubSessionEnv,
} = require('@memda/shared/github-session-env');
// The service module and the pure env builders. `defaultReadOrigin` is the ONE bounded read-only
// `git remote get-url origin` probe; `githubRoleBlocked` is the ONE host-role/agent-role predicate
// (lib/instance-role.js is its sole authority), so the launch path can never invent a second one.
const { defaultReadOrigin, githubRoleBlocked } = require('./github-session-context');
// The two EXISTING role-authorities the final role-env guard already used (lib/instance-role.js and
// packages/shared/sandbox-cli-env.js): re-used here so the guard lives in ONE place, never a second policy.
const { shouldSandboxCli } = require('./instance-role');
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');

// The package/repo ROOT that install.js resolves its module dir against: it appends
// path.relative(PACKAGE_ROOT, MODULE_DIR) = `packages/agent/github` to the given root (see
// packages/agent/github/install.js#resolveModuleDir). This app ships BESIDE `packages/agent/`, so the root is this
// repo -- NOT `.../memda`, which would resolve `.../memda/memda/github/gh-launcher.js`.
const DEFAULT_SOURCE_ROOT = path.resolve(__dirname, '..', '..', '..');

/**
 * The minimal TRUSTED origin-probe environment: the actual server's PATH and HOME and nothing else.
 * A caller-supplied (or project-config) PATH/credential must never reach the probe child.
 */
function originProbeEnv(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  const probe = {};
  if (typeof source.PATH === 'string') probe.PATH = source.PATH;
  if (typeof source.HOME === 'string') probe.HOME = source.HOME;
  return probe;
}

/**
 * Resolve the token-free launch inputs captured by the caller into ONE selection for a spawn whose
 * final cwd is `cwd`.
 *
 * @param {{inputs?: object|null, cwd?: string, env?: object|null, readOrigin?: Function|null}} options
 * @returns {Promise<{inputs: object|null, selection: object|null}>} null selection = the zero-account
 *   path (no account, no launcher, no env change). A selector that cannot be honoured THROWS its own
 *   fixed github error code -- never a silent fallback to another account or to the machine default.
 */
async function resolvePlanGithubSelection({ inputs = null, cwd = '', env = null, readOrigin = null } = {}) {
  if (!inputs || typeof inputs !== 'object' || inputs.enabled !== true) return { inputs: null, selection: null };
  if (typeof inputs.machineId !== 'string' || inputs.machineId === '') throw githubError('invalid_argument');
  const world = inputs.world;
  if (!world || typeof world !== 'object') throw githubError('invalid_argument');
  // The project key only matters when the world HAS project bindings: with none declared the pure
  // selector can never match one, so no origin child is spawned at all (and a test with only a
  // machine default stays a pure in-process assertion).
  const projectBindings = world.bindings && typeof world.bindings === 'object' && world.bindings.projects
    ? world.bindings.projects : null;
  let remote = null;
  if (projectBindings && Object.keys(projectBindings).length > 0) {
    const read = typeof readOrigin === 'function' ? readOrigin : (directory) => defaultReadOrigin(directory, originProbeEnv(env));
    remote = await read(String(cwd || ''));
  }
  const selected = selectGithubAccount({
    machineId: inputs.machineId,
    explicitAccountId: inputs.explicitAccountId === undefined ? null : inputs.explicitAccountId,
    // '' (no origin / not a GitHub remote) yields no project key -- never an invented one.
    projectKey: normalizeGitRemote(remote),
    accounts: world.accounts,
    bindings: world.bindings,
    revision: world.revision,
  });
  if (!selected) return { inputs, selection: null };
  if (selected.error) throw githubError(selected.error.code);
  const account = (Array.isArray(world.accounts) ? world.accounts : [])
    .find((entry) => entry && entry.accountId === selected.accountId) || null;
  return {
    inputs,
    selection: {
      accountId: selected.accountId,
      machineId: inputs.machineId,
      login: account ? account.login : null,
      revision: selected.revision,
      source: selected.source,
      helperPath: inputs.helperPath,
      binDir: inputs.binDir,
    },
  };
}

/**
 * The launch-plan worker's whole account phase. It runs AFTER the final resume cwd (`cwd`) and the
 * project config are known -- never in the caller -- so a warm plan can never answer for a different
 * folder; `maintenanceOnly` (a warm refresh) neither reads nor resolves an account. Returns the plan
 * fields the resolver/env step consumes; the fingerprint fields are derived from the same result by
 * `githubPlanFingerprintFields` so a warm reuse or plan replacement can never silently reuse a
 * different binding.
 */
async function resolveGithubLaunchPlanFields({ spec = {}, cwd = '', maintenanceOnly = false } = {}) {
  const resolution = maintenanceOnly === true
    ? { inputs: null, selection: null }
    : await resolvePlanGithubSelection({ inputs: spec.githubLaunchInputs || null, cwd });
  return {
    githubLaunchEnabled: spec.githubLaunchEnabled === true,
    githubLaunchInputs: resolution.inputs,
    githubSelection: resolution.selection,
  };
}

/** The account reference (id + metadata revision) the plan fingerprint must carry. */
function githubPlanFingerprintFields(fields = {}) {
  const selection = fields && fields.githubSelection ? fields.githubSelection : null;
  return {
    githubAccountId: selection ? selection.accountId : '',
    githubAccountRevision: selection ? selection.revision : '',
  };
}

// The walk bound: deep enough for any real checkout, finite so a pathological path can never spin.
const GIT_WORK_TREE_MAX_DEPTH = 64;

/**
 * Is `dir` inside a git work tree? Walk up from `dir` to the filesystem root looking for a
 * directory entry named `.git` -- a DIRECTORY (an ordinary checkout) or a FILE (a worktree/submodule
 * redirector), so both shapes answer `true`.
 *
 * Answers, never throws:
 *   true   an ancestor (or `dir` itself) holds a `.git` entry;
 *   false  the walk reached the filesystem root (or the 64-level bound) with no `.git` entry;
 *   null   UNKNOWN -- a missing/empty/relative `dir`, or any filesystem error. An unknown answer keeps
 *          the caller's existing (fail-closed) behaviour, so a probe that cannot be trusted never
 *          weakens a git session's guarantee.
 *
 * Async `fs/promises` `stat`/`lstat` only: this runs on the CTM main thread, so no sync fs and no child
 * process. Read-only.
 */
async function isInsideGitWorkTree(dir) {
  if (typeof dir !== 'string' || dir === '' || !path.isAbsolute(dir)) return null;
  let current = path.resolve(dir);
  try {
    if (!(await fsp.stat(current)).isDirectory()) return null;
  } catch {
    return null; // a missing folder (or any error) is "unknown", never a weak answer
  }
  for (let depth = 0; depth < GIT_WORK_TREE_MAX_DEPTH; depth += 1) {
    try {
      await fsp.lstat(path.join(current, '.git'));
      return true; // a `.git` directory OR file (worktree/submodule redirector)
    } catch (error) {
      // Only a definite "no such entry" lets the walk continue; anything else is unknown.
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return false; // filesystem root reached with no `.git` entry
    current = parent;
  }
  return null; // bounded walk exhausted: unknown, so the caller keeps today's behaviour
}

/**
 * Ask the TRUSTED service for this session's token-free launch inputs. A null/absent service (a
 * dev/test/worker host, or an older composition root) reads as "no GitHub here"; a malformed/unknown
 * `explicitAccountId` is the service's own fixed refusal, never a fallback. `githubLaunchEnabled`
 * records whether the service existed at all -- the resolver's non-owner strip runs even for a null
 * selection, so a host with no service must be distinguishable from an enabled zero-account launch.
 *
 * `cwd` is the session's folder. With NO explicit account and a folder that is provably
 * NOT inside a git work tree, the service is never consulted: a session that has nothing to do with
 * git can never be refused by the selector service's fail-closed reads. Every other case -- an
 * explicit account id, a git folder, a missing/empty/relative cwd, or an unknown probe answer -- is
 * exactly today's behaviour.
 */
async function readGithubLaunchSpecFields({ service = null, sessionId = '', explicitAccountId = null, agentRole = '', cwd = '' } = {}) {
  const explicit = explicitAccountId === undefined ? null : explicitAccountId;
  const plainFolder = !!service && explicit === null && (await isInsideGitWorkTree(cwd)) === false;
  const inputs = !plainFolder && service && typeof service.readLaunchInputs === 'function'
    ? await service.readLaunchInputs({
      sessionId,
      explicitAccountId: explicit,
      agentRole,
    })
    : null;
  return { githubLaunchEnabled: !!service, githubLaunchInputs: inputs };
}

/** Every managed `MEMDA_GITHUB_*` selector is deleted from a copy; native git config is untouched. */
function clearManagedSelectors(baseEnv) {
  const next = { ...baseEnv };
  for (const name of Object.keys(next)) {
    if (name.startsWith(SELECTOR_PREFIX)) delete next[name];
  }
  return next;
}

/**
 * The pure resolver's env step, applied to the FINAL intended child env immediately before the
 * host-role guard. `plan` is the TRUSTED prepared plan (lib/session-create/identity.js verified it by
 * identity before this call), so only this app's own resolution can ever reach a child.
 *
 *   - worker / non-owner host role         -> selectors AND the host-scoped Git config are stripped
 *     (stripGithubSessionEnv), even for a primary host's worker, and EVEN when the plan or the whole
 *     selector service is absent: the worker no-credentials guarantee never depends on config;
 *   - no github launch inputs on the plan  -> the input env is returned UNCHANGED (no service means no
 *     GitHub feature on this host: the zero-account path stays byte-compatible);
 *   - owner + non-null selection           -> only the managed selectors are cleared, then exactly
 *     three host-scoped Git entries + the three non-secret selectors are APPENDED by the shared
 *     builder (its own reset entry neutralizes an inherited helper list). The inherited indexed
 *     transport is preserved and VALIDATED: a malformed one throws github_config_conflict rather than
 *     being silently discarded;
 *   - owner + no selection (zero accounts)  -> stale managed selectors are cleared, native git config
 *     is left exactly as it was.
 */
function applyGithubLaunchEnv({ baseEnv = {}, plan = null, agentRole = '', instanceRole = '', ctmDataDir = '' } = {}) {
  if (githubRoleBlocked({ instanceRole, agentRole })) return stripGithubSessionEnv(baseEnv);
  const planObject = plan && typeof plan === 'object' ? plan : null;
  if (!planObject || planObject.githubLaunchEnabled !== true) return baseEnv;
  const selection = planObject.githubSelection || null;
  const inputs = planObject.githubLaunchInputs || null;
  if (!selection || typeof selection !== 'object' || selection.accountId == null) return clearManagedSelectors(baseEnv);
  const helperPath = typeof selection.helperPath === 'string' && selection.helperPath !== ''
    ? selection.helperPath
    : (inputs && inputs.helperPath);
  const next = buildGithubSessionEnv({ baseEnv: clearManagedSelectors(baseEnv), selection, helperPath });
  // The owned helper
  // resolves the minted machine identity from the TRUSTED CTM data dir, but the agent env must NOT
  // carry that data dir (an agent is never told where live data is) -- so a SELECTED owner
  // launch exports ONLY the one read-only file the helper reads (packages/agent/github/runtime.js
  // instanceIdentityPath), never a caller-supplied value and never a new trust flag.
  if (typeof ctmDataDir === 'string' && ctmDataDir !== '') {
    next.CTM_GITHUB_IDENTITY_FILE = path.join(ctmDataDir, 'instance-id.json');
  }
  return next;
}

/**
 * In-place form of `applyGithubLaunchEnv` for the synchronous resolver, whose `env` object is const
 * and is the object the return bag hands back: compute the next env, then rewrite the caller's object
 * only when the step actually changed it (a null plan leaves the object untouched, byte for byte).
 */
function applyGithubEnvToLaunchEnv({ env, plan = null, agentRole = '', instanceRole = '', ctmDataDir = '' } = {}) {
  const next = applyGithubLaunchEnv({ baseEnv: env, plan, agentRole, instanceRole, ctmDataDir });
  if (next !== env) {
    for (const key of Object.keys(env)) delete env[key];
    Object.assign(env, next);
  }
  return env;
}

/**
 * The resolver's ENTIRE final role-env guard, in the exact production order: the trusted GitHub
 * binding first (immediately before the guard, from the trusted plan only), then the existing
 * non-owner sandbox rebuild. Both were separate blocks in lib/create/resolve-launch-params.js; they
 * are one step because the sandbox rebuild's whole job is to run AFTER every sanitizer and REPLACE
 * the env the GitHub step just wrote, so reordering them would silently hand a non-owner the binding.
 *
 * The sandbox branch is the EXISTING rebuild verbatim, using the SAME two
 * authorities (lib/instance-role.js#shouldSandboxCli and packages/shared/sandbox-cli-env.js#buildSandboxCliEnv):
 * SHIM_DIR first, every `/.claude/plugins/` PATH entry dropped, the no-prompt/no-browser knobs
 * and the credential-key deletes. `env` is the caller's own object (const, handed back by the return
 * bag), so it is rewritten in place and returned -- never a copy the caller would then ignore.
 *
 * Mutates and returns `env`.
 */
function applyLaunchRoleEnv({ env, plan = null, agentRole = '', instanceRole = '', ctmDataDir = '' } = {}) {
  applyGithubEnvToLaunchEnv({ env, plan, agentRole, instanceRole, ctmDataDir });
  if (shouldSandboxCli(instanceRole)) {
    const sandboxedEnv = buildSandboxCliEnv({
      baseEnv: env,
      prepend: String(env.PATH || '').split(path.delimiter),
    });
    for (const key of Object.keys(env)) delete env[key];
    Object.assign(env, sandboxedEnv);
  }
  return env;
}

/**
 * The launch-plan worker's IDENTITY phase: the account resolution (after the FINAL resume cwd and the
 * project config are known) and the config fingerprint it feeds, in one cohesive step. The
 * fingerprint's hash input and ORDER are exactly what lib/launch-plan-worker.js computed before --
 * cmd, args, cwd, intendedCwd, projectFile, projectModel, the two account fields, readinessGeneration
 * -- and the digest stays a 24-hex sha256 slice. `githubFields` is returned so the plan bag spreads
 * the SAME resolved values the fingerprint was computed from (a plan can never disagree with its own
 * fingerprint). Pure except for the bounded origin probe resolveGithubLaunchPlanFields may run.
 */
async function buildLaunchPlanIdentity({
  spec = {}, cmd = '', args = [], cwd = '', intendedCwd = '', projectFile = null, projectModel = null,
  readinessGeneration = null,
} = {}) {
  const githubFields = await resolveGithubLaunchPlanFields({ spec, cwd, maintenanceOnly: spec.maintenanceOnly === true });
  const configFingerprint = crypto.createHash('sha256').update(JSON.stringify({
    cmd,
    args,
    cwd,
    intendedCwd,
    projectFile,
    projectModel,
    ...githubPlanFingerprintFields(githubFields),
    readinessGeneration,
  })).digest('hex').slice(0, 24);
  return { githubFields, configFingerprint };
}

/**
 * Materialize the owned launcher pair for a NON-NULL selection, in owner async composition only.
 * Returns null (and does nothing at all) for the zero-account path, so a machine with no account
 * never grows a `~/.memda/bin` wrapper. The installer is an injected seam (explicit argument only --
 * no mutable module state), so a test records the call and never writes a real HOME.
 *
 * A failure is rebuilt from the allowlisted GitHub code vocabulary (never the raw caught error, whose
 * message/fields could carry a path or a token) and rethrown as a fixed structured error.
 *
 * @param {{selection?: object|null, env?: object|null, sourceRoot?: string|null, nodePath?: string|null,
 *          installer?: Function|null}} [options]
 */
async function ensureOwnedGithubLaunchers({ selection = null, env = null, sourceRoot = null, nodePath = null, installer = null } = {}) {
  if (!selection || typeof selection !== 'object' || selection.accountId == null) return null;
  const run = typeof installer === 'function' ? installer : (options) => {
    let ensureGithubLaunchers;
    try {
      ({ ensureGithubLaunchers } = require('@memda/agent/github/install.js'));
    } catch {
      // The owned wrappers cannot be produced on this installation: refuse the SELECTED launch
      // honestly rather than spawning against a PATH-discovered native gh.
      throw githubError('cli_missing');
    }
    return ensureGithubLaunchers(options);
  };
  try {
    return await run({
      env: env && typeof env === 'object' ? env : process.env,
      nodePath: typeof nodePath === 'string' && nodePath !== '' ? nodePath : process.execPath,
      sourceRoot: typeof sourceRoot === 'string' && sourceRoot !== '' ? sourceRoot : DEFAULT_SOURCE_ROOT,
    });
  } catch (error) {
    throw redactGithubError(error, 'cli_missing');
  }
}

/**
 * The refusal-shaping wrapper the orchestrators call before a spawn: `{ ok: true }` (also for the
 * zero-account/no-selection case, which installs nothing) or `{ ok: false, code }` with the fixed
 * allowlisted code. It never throws, so the caller reports its own failure frame from a known fact.
 */
async function installGithubLaunchersForPlan({ plan = null, env = null, sourceRoot = null, nodePath = null, installer = null } = {}) {
  const selection = plan && typeof plan === 'object' ? plan.githubSelection || null : null;
  if (!selection || typeof selection !== 'object' || selection.accountId == null) return { ok: true, code: null };
  try {
    await ensureOwnedGithubLaunchers({ selection, env, sourceRoot, nodePath, installer });
    return { ok: true, code: null };
  } catch (error) {
    return { ok: false, code: redactGithubError(error, 'cli_missing').code };
  }
}

/**
 * Install the owned launchers for a selected plan and, when the install is refused, run the caller's
 * `refuse(code)` effects (the caller owns every frame/ledger mutation: noteCode, markFailed, the
 * diagnostic and the error frame). Returns `true` when the spawn may proceed. Never throws: a
 * throwing installer is already rebuilt to a fixed code, and a throwing `refuse` is contained here,
 * so a refusal can never turn into a different failure mode.
 */
async function installGithubLaunchersOrRefuse({ plan = null, env = null, sourceRoot = null, nodePath = null, installer = null, refuse = null } = {}) {
  const installed = await installGithubLaunchersForPlan({ plan, env, sourceRoot, nodePath, installer });
  if (installed.ok) return true;
  if (typeof refuse === 'function') {
    try {
      await refuse(installed.code);
    } catch {
      // The refusal effects are the caller's; the launch is already being refused, so nothing here
      // may replace that with a different error. `false` is the explicit bounded outcome: the
      // caller must not spawn on this path, whatever its own effects did.
      return false;
    }
  }
  return false;
}

/**
 * The DEFERRED orchestrator's ONE GitHub step, run before markSpawning: install the owned launchers,
 * run the SAME refusal effects inline before this was extracted (diagnostic, coordinator.markFailed,
 * setStarting, releaseBudget -- all injected explicitly), then pin the resolved selection through the
 * SAME captured inputs. This path restores an EXISTING canonical session, so its durable row is
 * already the canonical boundary (no post-spawn pin). Returns false only when the restore must be
 * refused; a pin failure is reported through `report` and never fails an otherwise-good restore.
 */
async function runGithubBeforeDeferredRestore({
  plan = null, env = null, sourceRoot = null, nodePath = null, installer = null,
  service = null, sessionId = '', coordinator = null, generation = null, report = null,
  setStarting = null, releaseBudget = null,
} = {}) {
  const installed = await installGithubLaunchersOrRefuse({
    plan,
    env,
    sourceRoot,
    nodePath,
    installer,
    refuse: (code) => {
      if (typeof report === 'function') report('github-launcher-install-failed', { code });
      if (coordinator && typeof coordinator.markFailed === 'function') {
        coordinator.markFailed(sessionId, generation, 'github_launcher_install_failed', plan);
      }
      if (typeof setStarting === 'function') setStarting();
      if (typeof releaseBudget === 'function') releaseBudget();
    },
  });
  if (!installed) return false;
  await pinGithubPlanSelection({ service, sessionId, plan, report });
  return true;
}

/**
 * Persist a resolved plan selection as the session's DESIRED selector (applies on the next spawn),
 * through the SAME captured inputs the plan was built from -- the service's own compare-and-set. A
 * concurrent desired write for account B therefore beats this stale plan A, and the running
 * generation keeps A until the next spawn.
 *
 * Never throws for the caller's benefit: a create/restore that otherwise succeeded must not fail
 * because its selector could not be persisted, so the failure is REPORTED through `report` (a fixed
 * allowlisted code only -- no value, path or account id) and the launch continues. Absent service,
 * absent selection and a resolved `persisted:false` are all reported as facts.
 */
async function pinGithubPlanSelection({ service = null, sessionId = '', plan = null, inputs = null, report = null } = {}) {
  const planObject = plan && typeof plan === 'object' ? plan : null;
  const selection = planObject ? planObject.githubSelection || null : null;
  if (!service || typeof service.pinSelection !== 'function' || !selection || selection.accountId == null) {
    return { persisted: false, reason: 'no_selection' };
  }
  try {
    return await service.pinSelection({
      sessionId,
      selection,
      inputs: inputs || (planObject ? planObject.githubLaunchInputs : null) || null,
    });
  } catch (error) {
    if (typeof report === 'function') {
      // The observer is the caller's: a throwing observer must not make this "never throws" helper
      // throw (the pin failure is already a fact we return).
      try {
        report('github-account-pin-failed', { code: redactGithubError(error, 'context_unavailable').code });
      } catch {
        // Contained on purpose: a diagnostic can never fail a launch, so the observer's own failure
        // resolves to the SAME fixed pin-failure outcome the caller acts on.
        return { persisted: false, reason: 'error' };
      }
    }
    return { persisted: false, reason: 'error' };
  }
}

/**
 * The deferred restore's existing launch-admission guard: take the `markSpawning` claim; when it is
 * refused, undo the resume-storm budget FIRST and only then flip the restore latch back with the
 * fixed reason -- the exact ordered effects the inline block had. Both effects are injected so the
 * helper never reaches into the caller's session or lifecycle, and a caller that owns neither is a
 * no-op rather than a throw. Returns the same boolean the inline `markSpawning` test did.
 *
 * DELIBERATELY synchronous: it replaces a synchronous `markSpawning` -> next-restore-phase guard, so
 * an `async`/`await` here would insert a microtask yield AFTER the generation claim is taken and
 * BEFORE the placeholder is destroyed. Plain function, no await at the call site.
 */
function markDeferredRestoreSpawning({
  coordinator = null, sessionId = '', generation = null, plan = null,
  releaseBudget = null, setStarting = null,
} = {}) {
  if (coordinator && typeof coordinator.markSpawning === 'function'
    && coordinator.markSpawning(sessionId, generation, plan)) {
    return true;
  }
  if (typeof releaseBudget === 'function') releaseBudget();
  if (typeof setStarting === 'function') setStarting('LaunchPlanNotSpawning');
  return false;
}

/**
 * The prepared create/restore's final success group, in its ORIGINAL order: persist the resolved
 * selection through the service's compare-and-set, mark the launch generation live, then hand back
 * exactly what the caller created (`created || null`). Extracted so both the inline body and its
 * ordering have ONE home; `pinGithubPlanSelection` never throws, so this cannot fail a create.
 *
 * `markLive` is the caller's own zero-argument "the generation is live" step, supplied at the site
 * that owns the coordinator (so the persistence call and the class of effects around it stay ONE
 * cohesive group here); it is invoked only when it is a function, so an absent callback is a no-op
 * rather than a throw.
 */
async function finalizeGithubLaunch({
  service = null, sessionId = '', plan = null, report = null,
  markLive = null, created = null,
} = {}) {
  await pinGithubPlanSelection({ service, sessionId, plan, report });
  if (typeof markLive === 'function') markLive();
  return created || null;
}

module.exports = {
  applyLaunchRoleEnv,
  buildLaunchPlanIdentity,
  resolveGithubLaunchPlanFields,
  githubPlanFingerprintFields,
  readGithubLaunchSpecFields,
  isInsideGitWorkTree,
  originProbeEnv,
  resolvePlanGithubSelection,
  applyGithubLaunchEnv,
  applyGithubEnvToLaunchEnv,
  ensureOwnedGithubLaunchers,
  installGithubLaunchersForPlan,
  installGithubLaunchersOrRefuse,
  runGithubBeforeDeferredRestore,
  pinGithubPlanSelection,
  markDeferredRestoreSpawning,
  finalizeGithubLaunch,
};
