'use strict';

// The owned `gh` launcher.
//
// A session that carries a managed GitHub binding must have its `gh` run as the SELECTED account
// and never as whichever account the native CLI last switched to. This module is that boundary:
//
//   runGithubLauncher({ argv, env, provider?, spawn? }) -> Promise<exit code>
//
// The retained native executable is reached ONLY through the metadata's `nativeGh.path`
// (`github-accounts.json`), re-qualified by the native boundary immediately before the spawn. There
// is no PATH discovery here, no `gh` by bare name, no wrapper/plugin re-entry, and no login.
//
// Command classes, in order:
//   1. explicit caller GH_TOKEN/GITHUB_TOKEN      -> original native behaviour, no managed token
//   2. help / version / no arguments              -> native passthrough, no credential call
//   3. non-github.com target (GH_HOST, --hostname, a URL, --repo/-R, GH_REPO) -> native passthrough
//   4. explicit `auth ...`                        -> native passthrough, caller env/args untouched
//      (the ONE exception is a bound `auth token` with no explicit user, pinned to the selected
//      profile/login; `--user`/`-u` in any form is a caller override and stays native)
//   5. managed github.com non-auth command        -> private token into THIS child env only
//   6. no selected account, valid native reference-> native passthrough, untouched env
//
// The token never reaches argv, the launcher's own error, a log, a prompt or a file; it lives in the
// immediate child's environment clone and nowhere else. The managed child is spawned and awaited
// INSIDE the credential callback, so the secret is never an intermediate value the launcher holds.

const os = require('node:os');
const path = require('node:path');
const {
  githubError,
  redactGithubError,
  GITHUB_HOST,
  GITHUB_TOKEN_ENV_KEYS,
  GITHUB_DEBUG_ENV_KEYS,
} = require('@memda/shared/github-account-selection');
const { ACCOUNT_ID_ENV, MACHINE_ID_ENV, REVISION_ENV } = require('@memda/shared/github-session-env');

const TOKEN_ENV_KEYS = GITHUB_TOKEN_ENV_KEYS;
const DEBUG_ENV_KEYS = GITHUB_DEBUG_ENV_KEYS;
// The two keys whose presence means the CALLER owns the identity for this invocation.
const CALLER_TOKEN_KEYS = Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN']);
const HELP_TOKENS = Object.freeze(['--help', '-h', '--version', '-v', 'help', 'version']);
const MAX_ARGV = 512;
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CANONICAL_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const SCP_RE = /^[^/@\s]+@([^/:\s@]+):([^\s]+)$/;

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Normalize a host token (optionally carrying a scheme, userinfo, path or port) or null. */
function normalizeHostToken(value) {
  if (typeof value !== 'string') return null;
  let host = value.trim().toLowerCase();
  if (host === '') return null;
  host = host.replace(SCHEME_RE, '');
  host = host.replace(/\/.*$/, '');
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);
  const match = /^([^:/]+)(?::([0-9]+))?$/.exec(host);
  if (!match) return null;
  if (match[2] !== undefined && match[2] !== '443') return null;
  return match[1];
}

/** The host an `owner/repo`, `host/owner/repo`, URL or scp-like repository argument names. */
function repoHostToken(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '') return null;
  if (SCHEME_RE.test(raw)) return normalizeHostToken(raw);
  const scp = SCP_RE.exec(raw);
  if (scp && scp[2].includes('/')) return normalizeHostToken(scp[1]);
  const segments = raw.split('/').filter((segment) => segment !== '');
  if (segments.length >= 3) return normalizeHostToken(segments[0]);
  if (segments.length === 0) return null;
  return GITHUB_HOST;
}

function isHelpOrVersion(args) {
  if (args.length === 0) return true;
  return HELP_TOKENS.includes(args[0]);
}

/**
 * True when this invocation names a destination this app must NOT inject a managed credential for.
 * Only `-H`/`--header` values are exempt from the URL scan: a header is not a host selector.
 */
function selectsForeignTarget(args, env) {
  if (Object.prototype.hasOwnProperty.call(env, 'GH_HOST') && normalizeHostToken(env.GH_HOST) !== GITHUB_HOST) return true;
  if (typeof env.GH_REPO === 'string' && env.GH_REPO !== '' && repoHostToken(env.GH_REPO) !== GITHUB_HOST) return true;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--hostname' || arg === '--repo' || arg === '-R' || arg === '-H' || arg === '--header') {
      const value = args[index + 1];
      // Every one of these options takes a VALUE; skip exactly that value so it is never re-scanned
      // as a bare argument. A `-H`/`--header` value is a header, never a host selector.
      index += 1;
      if (arg === '-H' || arg === '--header') continue;
      if (arg === '--hostname') {
        if (normalizeHostToken(value) !== GITHUB_HOST) return true;
      } else if (repoHostToken(value) !== GITHUB_HOST) {
        return true;
      }
      continue;
    }
    if (arg.startsWith('--hostname=')) {
      if (normalizeHostToken(arg.slice('--hostname='.length)) !== GITHUB_HOST) return true;
      continue;
    }
    if (arg.startsWith('--repo=')) {
      if (repoHostToken(arg.slice('--repo='.length)) !== GITHUB_HOST) return true;
      continue;
    }
    if (arg.startsWith('-R=')) {
      if (repoHostToken(arg.slice(3)) !== GITHUB_HOST) return true;
      continue;
    }
    if (arg.startsWith('-R') && arg.length > 2) {
      if (repoHostToken(arg.slice(2)) !== GITHUB_HOST) return true;
      continue;
    }
    if (SCHEME_RE.test(arg) && normalizeHostToken(arg) !== GITHUB_HOST) return true;
    const scp = SCP_RE.exec(arg);
    if (scp && scp[2].includes('/') && normalizeHostToken(scp[1]) !== GITHUB_HOST) return true;
  }
  return false;
}

/**
 * True when the caller named a user in ANY form gh accepts: `--user VALUE`, `--user=VALUE`,
 * `-u VALUE`, `-uVALUE`. A caller-named user is an override: the app must not append its own.
 */
function hasExplicitUser(args) {
  return args.some((arg) => arg.startsWith('--user=')
    || arg === '--user'
    || arg === '-u'
    || (arg.startsWith('-u') && arg.length > 2));
}

function hasExplicitHostname(args) {
  return args.some((arg) => arg === '--hostname' || arg.startsWith('--hostname='));
}

/**
 * A binding revision is the canonical decimal of a NON-NEGATIVE SAFE integer: `0`, `7`, `1024`...
 * No leading zero, no fraction, no sign, and nothing past 2^53-1 (a longer digit string would be a
 * value the session builder itself refuses, and `Number()` would silently round it).
 */
function isCanonicalRevision(value) {
  if (typeof value !== 'string' || !CANONICAL_DECIMAL_RE.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && String(parsed) === value;
}

/**
 * The binding carried by a session env. `null` when no selector is present at all; a structured
 * `account_required` failure when the selectors are present but incomplete or malformed -- a
 * half-written binding must never be ignored, because ignoring it is what picks the wrong account.
 */
function readBinding(env) {
  const present = [ACCOUNT_ID_ENV, MACHINE_ID_ENV, REVISION_ENV].filter((key) => {
    const value = env[key];
    return value !== undefined && value !== null && value !== '';
  });
  if (present.length === 0) return null;
  if (present.length !== 3) throw githubError('account_required');
  const accountId = env[ACCOUNT_ID_ENV];
  const machineId = env[MACHINE_ID_ENV];
  const revision = env[REVISION_ENV];
  if (!CANONICAL_UUID_RE.test(accountId)) throw githubError('account_required');
  if (typeof machineId !== 'string' || machineId.length === 0 || machineId.length > 200 || /[\0\r\n]/.test(machineId)) {
    throw githubError('account_required');
  }
  if (!isCanonicalRevision(revision)) throw githubError('account_required');
  return { accountId, machineId, revision: Number(revision) };
}

function defaultSpawn(file, args, options) {
  return require('node:child_process').spawn(file, args, options);
}

function exitCodeOf(code, signal) {
  if (Number.isInteger(code)) return code;
  if (typeof signal === 'string' && os.constants.signals[signal] !== undefined) return 128 + os.constants.signals[signal];
  return 1;
}

/** Spawn the retained binary with inherited stdio and reduce the result to an exit code. */
function spawnAndWait(spawn, file, args, options) {
  return new Promise((resolve, reject) => {
    let child = null;
    try {
      child = spawn(file, args, options);
    } catch {
      reject(githubError('cli_unqualified'));
      return;
    }
    if (!child || typeof child.on !== 'function') {
      reject(githubError('cli_unqualified'));
      return;
    }
    child.on('error', () => reject(githubError('cli_unqualified')));
    child.on('close', (code, signal) => resolve(exitCodeOf(code, signal)));
  });
}

function managedEnv(baseEnv, extra) {
  const out = { ...baseEnv };
  for (const key of [...TOKEN_ENV_KEYS, ...DEBUG_ENV_KEYS]) delete out[key];
  return { ...out, ...extra };
}

function assertNoConfigConflict(baseEnv, configDir) {
  const inherited = baseEnv.GH_CONFIG_DIR;
  if (typeof inherited === 'string' && inherited !== '' && path.resolve(inherited) !== path.resolve(configDir)) {
    // Silently honouring either root would route another account's profile; refuse instead.
    throw githubError('github_config_conflict', { hint: 'root-reference' });
  }
}

function defaultGetProvider(env) {
  return require('./runtime').getGithubProvider({ env });
}

function defaultReadLocalMachineId(env) {
  return require('./runtime').readLocalMachineId(env);
}

/**
 * Run ONE `gh` invocation. Returns the child's exit code.
 *
 * @throws {Error} a structured GithubError for a refusal that happened BEFORE any child ran.
 */
async function runGithubLauncher({
  argv = [],
  env = process.env,
  provider = null,
  spawn = null,
  getProvider = null,
  readLocalMachineId = null,
} = {}) {
  if (!Array.isArray(argv) || argv.length > MAX_ARGV || argv.some((arg) => typeof arg !== 'string')) {
    throw githubError('invalid_argument');
  }
  if (!isPlainObject(env)) throw githubError('invalid_argument');
  const args = [...argv];
  const spawnFn = typeof spawn === 'function' ? spawn : defaultSpawn;

  // A caller-supplied token and a help/version invocation are decided before any binding is even
  // read, and a foreign destination is decided before any creditable scope exists: none of them may
  // cause a managed credential lookup.
  const callerOwnsToken = CALLER_TOKEN_KEYS.some((key) => typeof env[key] === 'string' && env[key] !== '');
  const foreign = selectsForeignTarget(args, env);
  if (foreign || callerOwnsToken || isHelpOrVersion(args)) {
    return runNativePassthrough({ args, env, spawn: spawnFn, provider, getProvider });
  }
  const binding = readBinding(env);

  const resolved = provider || await (typeof getProvider === 'function' ? getProvider({ env }) : defaultGetProvider(env));
  if (!resolved || !resolved.store || !resolved.native) throw githubError('credential_unavailable');

  if (args[0] === 'auth') {
    return runAuthPassthrough({ args, env, binding, resolved, spawn: spawnFn, readLocalMachineId });
  }
  if (!binding) {
    return runNativePassthrough({ args, env, spawn: spawnFn, provider: resolved });
  }
  return runManaged({ args, env, binding, resolved, spawn: spawnFn, readLocalMachineId });
}

/** The retained native binary, or a hard `cli_missing` when the metadata has no reference. */
async function resolveNativeReceipt(resolved, nativePath) {
  if (typeof nativePath !== 'string' || nativePath === '') throw githubError('cli_missing');
  // Re-qualified immediately before the spawn; never a PATH-discovered `gh`.
  return resolved.native.resolveNativeGh({ configuredPath: nativePath });
}

async function requireAccount({ resolved, binding, readLocalMachineId, env }) {
  const readIdentity = typeof readLocalMachineId === 'function' ? readLocalMachineId : defaultReadLocalMachineId;
  const local = await readIdentity(env);
  if (typeof local !== 'string' || local === '') {
    throw githubError('context_unavailable', { hint: 'machine_identity_missing' });
  }
  if (local !== binding.machineId) throw githubError('account_machine_mismatch');
  const account = await resolved.store.getAccount(binding.accountId);
  if (!account) throw githubError('account_unknown');
  if (account.enabled !== true) throw githubError('account_disabled');
  if (typeof account.machineId === 'string' && account.machineId !== local) throw githubError('account_machine_mismatch');
  if (typeof account.configDir !== 'string' || account.configDir === '') throw githubError('credential_unavailable');
  if (typeof account.login !== 'string' || account.login === '') throw githubError('account_mismatch');
  return { account, local };
}

/** Native passthrough: the caller's own env, byte-for-byte, and the retained absolute binary. */
async function runNativePassthrough({ args, env, spawn, provider = null, getProvider = null }) {
  const resolved = provider || await (typeof getProvider === 'function' ? getProvider({ env }) : defaultGetProvider(env));
  if (!resolved || !resolved.store || !resolved.native) throw githubError('credential_unavailable');
  const snapshot = await resolved.store.getSnapshot();
  const nativePath = snapshot && snapshot.nativeGh && typeof snapshot.nativeGh.path === 'string' ? snapshot.nativeGh.path : null;
  const receipt = await resolveNativeReceipt(resolved, nativePath);
  return spawnAndWait(spawn, receipt.path, args, { env: { ...env }, stdio: 'inherit', shell: false });
}

/**
 * An explicit `auth` command is the caller's own action. Every form is handed to the retained native
 * executable with the caller's ORIGINAL env and args, performs no app account mutation and no
 * implicit account lookup, and never silently re-roots the caller's gh profile.
 *
 * The ONE exception is a BOUND `auth token` with NO explicit user: it names no identity of its own,
 * so it is pinned to the selected login, github.com and the selected private profile -- the printed
 * value then belongs to the selected account. There the ordinary inherited GH_CONFIG_DIR conflict
 * guard applies (a conflicting caller root is refused, never silently replaced), and the child env
 * is the selected profile with the token/debug keys scrubbed.
 *
 * An explicit `--user`/`--user=`/`-u` in ANY form (including `--user=someone`) is a caller override:
 * that call keeps the caller's own profile root, because the named user may not exist in the
 * selected private profile.
 */
async function runAuthPassthrough({ args, env, binding, resolved, spawn, readLocalMachineId }) {
  const pinsSelectedProfile = Boolean(binding) && args[1] === 'token' && !hasExplicitUser(args);
  if (!pinsSelectedProfile) return runNativePassthrough({ args, env, spawn, provider: resolved });
  const { account } = await requireAccount({ resolved, binding, readLocalMachineId, env });
  assertNoConfigConflict(env, account.configDir);
  const nativePath = account.nativeGh && typeof account.nativeGh.path === 'string' ? account.nativeGh.path : null;
  const receipt = await resolveNativeReceipt(resolved, nativePath);

  const finalArgs = [...args];
  if (!hasExplicitHostname(args)) finalArgs.push('--hostname', GITHUB_HOST);
  finalArgs.push('--user', account.login);
  const childEnv = managedEnv(env, {
    GH_HOST: GITHUB_HOST,
    GH_CONFIG_DIR: account.configDir,
    GIT_TERMINAL_PROMPT: '0',
  });
  return spawnAndWait(spawn, receipt.path, finalArgs, { env: childEnv, stdio: 'inherit', shell: false });
}

/** The managed path: the selected account's private token, for THIS child only. */
async function runManaged({ args, env, binding, resolved, spawn, readLocalMachineId }) {
  const { account } = await requireAccount({ resolved, binding, readLocalMachineId, env });
  assertNoConfigConflict(env, account.configDir);
  const nativePath = account.nativeGh && typeof account.nativeGh.path === 'string' ? account.nativeGh.path : null;
  // The child is spawned and awaited INSIDE the credential callback: the secret never becomes an
  // intermediate value the launcher holds, and the native boundary's own redaction covers a
  // callback or spawn failure as well as the lookup. The retained binary is re-qualified immediately
  // before the spawn, so a receipt that changed since qualification cannot be run.
  try {
    return await resolved.native.withGithubCredential({ accountId: binding.accountId, operation: 'git' }, async (token) => {
      if (typeof token !== 'string' || token === '') throw githubError('credential_unavailable');
      const receipt = await resolveNativeReceipt(resolved, nativePath);
      const childEnv = managedEnv(env, {
        GH_TOKEN: token,
        GH_HOST: GITHUB_HOST,
        GH_CONFIG_DIR: account.configDir,
        GIT_TERMINAL_PROMPT: '0',
        NO_COLOR: '1',
        CLICOLOR: '0',
        GH_PAGER: 'cat',
      });
      return spawnAndWait(spawn, receipt.path, args, { env: childEnv, stdio: 'inherit', shell: false });
    });
  } catch (error) {
    // The real provider redacts its own failures, but this exported boundary must also rebuild an
    // injected/hostile error from its allowlisted code alone: the secret may live only in the
    // immediate child's environment clone, never on a value the launcher returns to its caller.
    throw redactGithubError(error);
  }
}

function writeLine(stream, text) {
  if (stream && typeof stream.write === 'function') stream.write(`${text}\n`);
}

/**
 * The process boundary the executable wrapper calls. Returns the exit code (never `process.exit`),
 * and reports only the FIXED code and message on stderr.
 */
async function main({
  argv = process.argv.slice(2),
  env = process.env,
  provider = null,
  spawn = null,
  getProvider = null,
  readLocalMachineId = null,
  stderr = process.stderr,
} = {}) {
  try {
    return await runGithubLauncher({ argv, env, provider, spawn, getProvider, readLocalMachineId });
  } catch (error) {
    const safe = githubError(error && typeof error.code === 'string' ? error.code : 'invalid_argument');
    writeLine(stderr, `${safe.code}: ${safe.message}`);
    return 1;
  }
}

if (require.main === module) {
  main({}).then((code) => { process.exitCode = code; });
}

module.exports = {
  runGithubLauncher,
  main,
  readBinding,
  normalizeHostToken,
  repoHostToken,
  selectsForeignTarget,
  HELP_TOKENS,
};
