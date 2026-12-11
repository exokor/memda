'use strict';

// The native GitHub CLI boundary. Everything here is injectable so the whole module
// can be exercised with a fake child process and no real account, CLI or network.
//
//   resolveNativeGh       -- qualify an absolute native gh (never our own wrapper)
//   withGithubCredential  -- run a private credential lookup, hand the secret to a
//                            consume callback only (never returned, logged or echoed)
//   runGithubRead / searchGithub -- typed, validated GitHub.com-only reads
//
// Everything is pinned to github.com: GH_HOST is forced and every internal child carries
// an explicit `--hostname github.com`, so a hostile inherited GH_HOST can never redirect
// the selected token to another host. No module-import I/O.

const path = require('node:path');
const fsp = require('node:fs/promises');
const yaml = require('js-yaml');
const {
  githubError,
  redactGithubError,
  GITHUB_HOST,
  GITHUB_TOKEN_ENV_KEYS,
  GITHUB_DEBUG_ENV_KEYS,
} = require('@memda/shared/github-account-selection');

const RESOURCE_KINDS = Object.freeze(['repo', 'file', 'issue', 'pull_request', 'checks']);
const SEARCH_KINDS = Object.freeze(['repositories', 'issues', 'pull_requests', 'code']);
const TOKEN_ENV_KEYS = GITHUB_TOKEN_ENV_KEYS;
const DEBUG_ENV_KEYS = GITHUB_DEBUG_ENV_KEYS;
const OWNED_BASENAMES = Object.freeze(['ctm-gh-credential']);
// A native gh is a compiled binary. A `#!` script (or anything without a known executable
// magic) is a wrapper that merely delegates -- never accepted as the native executable.
const WRAPPER_PATH_MARKERS = Object.freeze(['/.claude/plugins/', 'ctm-gh-credential']);
const BINARY_MAGICS = Object.freeze([
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), // Mach-O 64 (LE)
  Buffer.from([0xfe, 0xed, 0xfa, 0xcf]), // Mach-O 64 (BE)
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]), // Mach-O universal
  Buffer.from([0x4d, 0x5a]),             // PE/COFF
]);
const VERSION_RE = /^gh version (\d+\.\d+\.\d+)/m;
const IDENTIFIES_GITHUB_RE = /https:\/\/github\.com\/cli\/cli/;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
// Bounded child execution: no unbounded read, no unbounded wait, no invented flag.
const EXEC_LIMITS = Object.freeze({
  version: { timeoutMs: 10_000, maxBuffer: 256 * 1024 },
  token: { timeoutMs: 15_000, maxBuffer: 64 * 1024 },
  api: { timeoutMs: 30_000, maxBuffer: 4 * 1024 * 1024 },
});

function defaultExecFile(file, args, options) {
  // Lazy require + shell:false: arguments are passed as an argv vector, never a shell string.
  const { execFile } = require('node:child_process');
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, encoding: 'utf8', shell: false }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout: stdout == null ? '' : String(stdout), stderr: stderr == null ? '' : String(stderr) });
    });
  });
}

function scrubEnv(env) {
  const out = { ...env };
  for (const key of [...TOKEN_ENV_KEYS, ...DEBUG_ENV_KEYS]) delete out[key];
  return out;
}

/** True when `candidate` is one of the app's own binaries or a known wrapper path. */
function isOwnedCandidate(candidate, paths) {
  const resolved = path.resolve(String(candidate));
  if (paths) {
    if (paths.ghBin && resolved === path.resolve(paths.ghBin)) return true;
    if (paths.binDir && path.dirname(resolved) === path.resolve(paths.binDir)) return true;
  }
  if (OWNED_BASENAMES.includes(path.basename(resolved))) return true;
  return WRAPPER_PATH_MARKERS.some((marker) => resolved.includes(marker));
}

/** A `#!` script, or a file without a known executable magic, is a wrapper, not native gh. */
async function isBinaryExecutable(filePath) {
  let handle = null;
  try {
    handle = await fsp.open(filePath, 'r');
    const buffer = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buffer, 0, 4, 0);
    if (bytesRead < 2) return false;
    const head = buffer.subarray(0, bytesRead);
    if (head[0] === 0x23 && head[1] === 0x21) return false; // '#!' shebang
    return BINARY_MAGICS.some((magic) => head.subarray(0, magic.length).equals(magic));
  } catch {
    return false;
  } finally {
    if (handle) await handle.close();
  }
}

function validOwnerRepo(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 100
    && value !== '.' && value !== '..' && SEGMENT_RE.test(value);
}

/** Encode a repository file path one segment at a time; reject traversal segments. */
function encodeRepoPath(filePath) {
  if (typeof filePath !== 'string' || filePath === '') throw githubError('invalid_argument');
  const segments = filePath.replace(/^\/+/, '').split('/');
  if (segments.length === 0) throw githubError('invalid_argument');
  return segments.map((segment) => {
    if (segment === '' || segment === '.' || segment === '..') throw githubError('invalid_argument');
    return encodeURIComponent(segment);
  }).join('/');
}

function clampLimit(limit) {
  const value = Number(limit);
  if (!Number.isFinite(value)) return 20;
  const integer = Math.trunc(value);
  if (integer < 1) return 1;
  if (integer > 100) return 100;
  return integer;
}

/** Map a failed child execution to a structured code, WITHOUT keeping any of its output. */
function classifyChildError(error) {
  const text = `${(error && error.stdout) || ''}\n${(error && error.stderr) || ''}`;
  const match = /HTTP[^0-9]{0,4}(\d{3})/.exec(text);
  const status = match ? Number(match[1]) : null;
  if (status === 401) return githubError('reconnect_required');
  if (status === 403 || status === 404) return githubError('repo_forbidden');
  return githubError('network_unavailable');
}

function createGithubNative({ env = process.env, paths, execFile, spawn, clock = () => new Date(), lookupAccount = null, machineId = null } = {}) {
  const run = typeof execFile === 'function' ? execFile : defaultExecFile;
  // The interactive login child is spawned (not execFile'd): it streams a prompt and must be
  // killable by its own flow. Still lazy + shell:false — argv only, never a shell string.
  const spawnChild = typeof spawn === 'function'
    ? spawn
    : (file, args, options) => require('node:child_process').spawn(file, args, options);
  let receipt = null;

  async function qualifyCandidate(candidate, { configured = false } = {}) {
    const unqualified = () => githubError(configured ? 'cli_unqualified' : 'cli_missing');
    const resolved = path.resolve(String(candidate));
    if (isOwnedCandidate(resolved, paths)) throw unqualified();
    let real;
    try {
      real = await fsp.realpath(resolved);
    } catch {
      throw unqualified();
    }
    if (isOwnedCandidate(real, paths)) throw unqualified();
    let stat;
    try {
      stat = await fsp.stat(real);
    } catch {
      throw unqualified();
    }
    if (!stat.isFile()) throw unqualified();
    if (!await isBinaryExecutable(real)) throw unqualified();

    let version = null;
    try {
      const result = await run(real, ['--version'], {
        env: { ...env, NO_COLOR: '1', CLICOLOR: '0', GH_PAGER: 'cat' },
        timeout: EXEC_LIMITS.version.timeoutMs,
        maxBuffer: EXEC_LIMITS.version.maxBuffer,
      });
      const stdout = String(result && result.stdout ? result.stdout : '');
      const match = VERSION_RE.exec(stdout);
      if (match && IDENTIFIES_GITHUB_RE.test(stdout)) version = match[1];
    } catch {
      version = null;
    }
    if (!version) throw unqualified();
    return { path: real, version, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
  }

  /**
   * Re-stat the retained binary. A changed file invalidates the receipt; there is no
   * opportunistic fallback to another `gh` on PATH -- an invalid retained receipt is a
   * hard failure until the caller re-qualifies.
   */
  async function ensureReceiptCurrent() {
    if (!receipt) throw githubError('cli_missing');
    let stat;
    try {
      stat = await fsp.stat(receipt.path);
    } catch {
      throw githubError('cli_unqualified');
    }
    if (stat.dev !== receipt.dev || stat.ino !== receipt.ino
      || stat.size !== receipt.size || stat.mtimeMs !== receipt.mtimeMs) {
      throw githubError('cli_unqualified');
    }
  }

  /**
   * The receipt a managed child runs on. A process that already qualified a binary in memory
   * uses it (re-checked for change). A FRESH process (no in-memory receipt) qualifies ONLY the
   * caller's persisted `nativeGh.path` -- never PATH discovery, never a second opinion: a
   * persisted reference that no longer qualifies is a hard failure, not an opportunity to
   * silently pick a different binary.
   */
  async function ensureReceiptFor(persistedPath) {
    if (receipt) {
      if (typeof persistedPath === 'string' && persistedPath !== '' && path.resolve(persistedPath) !== receipt.path) {
        throw githubError('cli_unqualified');
      }
      await ensureReceiptCurrent();
      return;
    }
    if (typeof persistedPath !== 'string' || persistedPath === '') throw githubError('cli_missing');
    await resolveNativeGh({ configuredPath: persistedPath });
  }

  async function runRetained(args, options = {}) {
    await ensureReceiptCurrent();
    return run(receipt.path, args, { ...options });
  }

  async function resolveNativeGh({ env: runEnv = env, configuredPath = null } = {}) {
    if (configuredPath != null) {
      if (typeof configuredPath !== 'string' || !path.isAbsolute(configuredPath)) throw githubError('cli_unqualified');
      receipt = await qualifyCandidate(configuredPath, { configured: true });
      return { ...receipt };
    }
    const pathValue = (runEnv && runEnv.PATH) || '';
    const seen = new Set();
    const skipped = [];
    for (const dir of pathValue.split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, 'gh');
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (isOwnedCandidate(candidate, paths)) {
        skipped.push('cli_unqualified');
        continue;
      }
      let qualified = null;
      try {
        qualified = await qualifyCandidate(candidate);
      } catch (error) {
        skipped.push(error && typeof error.code === 'string' ? error.code : 'cli_missing');
      }
      if (qualified) {
        receipt = qualified;
        return { ...receipt };
      }
    }
    throw githubError('cli_missing');
  }

  /**
   * Project ONLY the public github.com logins of ONE config root. The raw hosts.yml (and its
   * oauth_token values) never leaves this function. Read-only: no network, no credential lookup,
   * no login, no child process.
   */
  async function readLoginsIn(configDir) {
    const empty = { configDir, host: GITHUB_HOST, logins: [], source: 'native' };
    const hostsFile = path.join(configDir, 'hosts.yml');
    let raw;
    try {
      raw = await fsp.readFile(hostsFile, 'utf8');
    } catch {
      return empty;
    }
    let parsed;
    try {
      // js-yaml 4 `load` is the safe data parser (no arbitrary type construction).
      parsed = yaml.load(raw);
    } catch {
      return empty;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const hostEntry = parsed[GITHUB_HOST];
    const logins = new Set();
    if (hostEntry && typeof hostEntry === 'object' && !Array.isArray(hostEntry)) {
      if (typeof hostEntry.user === 'string' && hostEntry.user !== '') logins.add(hostEntry.user);
      if (hostEntry.users && typeof hostEntry.users === 'object' && !Array.isArray(hostEntry.users)) {
        for (const login of Object.keys(hostEntry.users)) {
          if (typeof login === 'string' && login !== '') logins.add(login);
        }
      }
    }
    return { configDir, host: GITHUB_HOST, logins: [...logins], source: 'native' };
  }

  /**
   * The effective native gh config root of THIS process (GH_CONFIG_DIR, else XDG, else ~/.config/gh).
   * Exposed so a caller can enumerate an arbitrary (e.g. freshly minted managed) root with the SAME
   * allowlist projection.
   */
  function nativeConfigDir() {
    const home = (env && env.HOME) || require('node:os').homedir();
    const xdg = env && env.XDG_CONFIG_HOME;
    return (env && env.GH_CONFIG_DIR)
      ? path.resolve(env.GH_CONFIG_DIR)
      : (xdg ? path.join(path.resolve(xdg), 'gh') : path.join(home, '.config', 'gh'));
  }

  async function discoverNativeProfiles() {
    return readLoginsIn(nativeConfigDir());
  }

  /** Enumerate the github.com logins of an EXPLICIT config root (the managed Connect profile). */
  async function discoverLoginsIn(configDir) {
    if (typeof configDir !== 'string' || configDir === '') throw githubError('invalid_argument');
    return readLoginsIn(path.resolve(configDir));
  }

  /**
   * Spawn the ONE explicit interactive login: the RETAINED qualified
   * absolute binary, `gh auth login --hostname github.com --web --skip-ssh-key`, stdin ignored and
   * stdout/stderr piped, env pinned to github.com and the caller's private profile root. No
   * `--git-protocol`, no `setup-git`, no SSH key upload, no shell eval, no global config write.
   *
   * The caller owns the child's lifetime (kill on expiry/cancel) and its output.
   */
  async function startLoginChild({
    configDir, persistedPath = null, source = null, spawn: spawnOverride = null, serverScoped = false,
  } = {}) {
    if (typeof configDir !== 'string' || configDir === '') throw githubError('invalid_argument');
    if (source === 'managed') await assertManagedPathSafe(configDir);
    await assertProfileRoot(configDir);
    const childEnv = serverScoped ? scopedChildEnv(configDir) : buildChildEnv(configDir);
    // Resolve/re-check the retained binary BEFORE spawning so a missing or changed receipt is not
    // mistaken for a login failure.
    await ensureReceiptFor(persistedPath);
    const spawnFn = typeof spawnOverride === 'function' ? spawnOverride : spawnChild;
    return spawnFn(receipt.path, ['auth', 'login', '--hostname', GITHUB_HOST, '--web', '--skip-ssh-key'], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
  }

  /**
   * The managed child env: pinned to github.com, scrubbed of tokens/debug, no shell.
   *
   * The conflict guard belongs HERE and stays: an ORDINARY selected-account call whose root
   * disagrees with an inherited GH_CONFIG_DIR must refuse rather than silently route another
   * account. A SERVER-DERIVED managed root deliberately does not use this function -- see
   * `scopedChildEnv` / `forManagedProfile`.
   */
  function buildChildEnv(configDir, extra = {}) {
    const scrubbed = scrubEnv(env);
    if (scrubbed.GH_CONFIG_DIR && typeof configDir === 'string'
      && path.resolve(scrubbed.GH_CONFIG_DIR) !== path.resolve(configDir)) {
      // An inherited GH_CONFIG_DIR that names another root would silently route a
      // different account; refuse instead of guessing.
      throw githubError('github_config_conflict', { hint: 'root-reference' });
    }
    return {
      ...scrubbed,
      GH_HOST: GITHUB_HOST,
      GH_CONFIG_DIR: configDir,
      NO_COLOR: '1',
      CLICOLOR: '0',
      GH_PAGER: 'cat',
      GIT_TERMINAL_PROMPT: '0',
      ...extra,
    };
  }

  /**
   * The env for a child running against a SERVER-DERIVED private profile root (the managed Connect
   * profile). Identical to `buildChildEnv` except that it does NOT consult the daemon's inherited
   * GH_CONFIG_DIR: the daemon legitimately runs with the user's ordinary native profile exported, and
   * the fresh private root must still be used. The root itself is never caller input -- the only
   * caller is `forManagedProfile`, which the controller hands a path it minted under this app's
   * owned profile directory, and the managed ancestor/symlink checks still run before any child.
   */
  function scopedChildEnv(configDir, extra = {}) {
    return {
      ...scrubEnv(env),
      GH_HOST: GITHUB_HOST,
      GH_CONFIG_DIR: configDir,
      NO_COLOR: '1',
      CLICOLOR: '0',
      GH_PAGER: 'cat',
      GIT_TERMINAL_PROMPT: '0',
      ...extra,
    };
  }

  /** The profile root must exist, be a directory, and not be a symlink, before any child runs. */
  async function assertProfileRoot(configDir) {
    if (typeof configDir !== 'string' || configDir === '') throw githubError('credential_unavailable');
    let stat;
    try {
      stat = await fsp.lstat(configDir);
    } catch {
      throw githubError('credential_unavailable');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw githubError('credential_unavailable');
  }

  /**
   * A MANAGED profile root must be reached WITHOUT crossing a symlink inside the app's owned root.
   * The leaf check alone is not enough: a symlinked INTERMEDIATE component (`<owned root>/data/
   * github` -> elsewhere) makes a leaf lstat say "a directory" for a path this app does not own, so
   * every component from the trusted root down to the leaf is lstat'ed. Nothing above the trusted
   * root is examined -- an alias there (macOS /tmp -> /private/tmp) is the platform's business.
   * An EXTERNAL adopted native root keeps the single leaf-symlink policy of assertProfileRoot.
   */
  async function assertManagedPathSafe(configDir) {
    const root = paths && typeof paths.root === 'string' && paths.root !== '' ? path.resolve(paths.root) : null;
    if (!root || typeof configDir !== 'string' || !path.isAbsolute(configDir)) {
      throw githubError('credential_unavailable');
    }
    const resolved = path.resolve(configDir);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw githubError('credential_unavailable');
    let current = root;
    const chain = [root];
    const relative = path.relative(root, resolved);
    for (const component of relative === '' ? [] : relative.split(path.sep)) {
      current = path.join(current, component);
      chain.push(current);
    }
    for (const component of chain) {
      let stat;
      try {
        stat = await fsp.lstat(component);
      } catch {
        throw githubError('credential_unavailable');
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw githubError('credential_unavailable');
    }
  }

  async function withCredentialFor({
    configDir, login, machineId: accountMachineId = null, persistedPath = null, source = null, serverScoped = false,
  }, consume) {
    if (typeof consume !== 'function') throw githubError('invalid_argument');
    if (typeof login !== 'string' || login === '') throw githubError('credential_unavailable');
    if (accountMachineId != null && machineId != null && accountMachineId !== machineId) {
      throw githubError('account_machine_mismatch');
    }
    // A managed root is verified component by component BEFORE any lookup; an adopted external
    // native root keeps the leaf policy inside assertProfileRoot.
    if (source === 'managed') await assertManagedPathSafe(configDir);
    await assertProfileRoot(configDir);
    const childEnv = serverScoped ? scopedChildEnv(configDir) : buildChildEnv(configDir);
    // Resolve/re-check the retained binary BEFORE the lookup so a missing or changed receipt
    // is not masked as a credential failure.
    await ensureReceiptFor(persistedPath);
    let token;
    try {
      const result = await runRetained(['auth', 'token', '--hostname', GITHUB_HOST, '--user', login], {
        env: childEnv,
        timeout: EXEC_LIMITS.token.timeoutMs,
        maxBuffer: EXEC_LIMITS.token.maxBuffer,
      });
      token = String(result && result.stdout ? result.stdout : '').trim();
    } catch (error) {
      throw redactGithubError(error, 'reconnect_required');
    }
    if (!token) throw githubError('reconnect_required');

    // The token lives only in this closure and in the immediate API child env. The API child carries
    // the SAME env decision as the lookup child: a SERVER-SCOPED managed root must not be rejected by
    // the daemon's inherited GH_CONFIG_DIR one step later than the lookup.
    const apiEnv = serverScoped
      ? scopedChildEnv(configDir, { GH_TOKEN: token })
      : buildChildEnv(configDir, { GH_TOKEN: token });
    const apiFetch = (endpoint, { method = 'GET' } = {}) => runRetained(
      ['api', endpoint, '--method', method, '--hostname', GITHUB_HOST],
      {
        env: apiEnv,
        timeout: EXEC_LIMITS.api.timeoutMs,
        maxBuffer: EXEC_LIMITS.api.maxBuffer,
      },
    ).then(
      (result) => ({ stdout: result.stdout }),
      (error) => { throw classifyChildError(error); },
    );

    try {
      return await consume(token, { apiFetch });
    } catch (error) {
      // Never surface a token or raw child output: rebuild from an allowlisted code only.
      throw redactGithubError(error, 'network_unavailable');
    }
  }

  async function withGithubCredential({ accountId, operation = 'read' } = {}, consume) {
    void operation;
    const account = lookupAccount ? await lookupAccount(accountId) : null;
    if (!account) throw githubError('account_unknown');
    // No subprocess for a tombstoned account or a missing binding.
    if (account.enabled !== true) throw githubError('account_disabled');
    // A fresh process has no in-memory receipt; the store's persisted native reference is the
    // only binary a managed child may run.
    const persistedPath = account.nativeGh && typeof account.nativeGh.path === 'string' ? account.nativeGh.path : null;
    return withCredentialFor(
      {
        configDir: account.configDir,
        login: account.login,
        machineId: account.machineId,
        persistedPath,
        source: account.profileSource || null,
      },
      consume,
    );
  }

  /** Verify an enumerated login against GitHub /user; returns the immutable numeric id. */
  async function verifyGithubLogin({ configDir, login, serverScoped = false, source = null }) {
    // A server-scoped verification runs against the app's OWN managed root, so it must carry the
    // managed source and therefore the same app-owned ancestor + leaf checks the login child gets —
    // including when the root was replaced by a symlink BETWEEN the login and this verification.
    const resolvedSource = source || (serverScoped ? 'managed' : null);
    const body = await withCredentialFor(
      { configDir, login, serverScoped, source: resolvedSource },
      (token, { apiFetch }) => apiFetch('/user'),
    );
    let parsed;
    try {
      parsed = JSON.parse(body.stdout);
    } catch {
      throw githubError('account_mismatch');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw githubError('account_mismatch');
    // The immutable identity is a safe positive integer id; a string/object/fraction -- or a
    // number past Number.MAX_SAFE_INTEGER, which JSON.parse has already rounded -- is not an
    // identity this app may store.
    if (!Number.isSafeInteger(parsed.id) || parsed.id <= 0 || typeof parsed.login !== 'string' || parsed.login === '') {
      throw githubError('account_mismatch');
    }
    return { githubUserId: String(parsed.id), login: parsed.login };
  }

  function repoBase(owner, repo) {
    if (!validOwnerRepo(owner) || !validOwnerRepo(repo)) throw githubError('invalid_argument');
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  }

  async function runGithubRead({ accountId, resource, owner, repo, number, path: filePath, ref, limit = 20 } = {}) {
    if (!RESOURCE_KINDS.includes(resource)) throw githubError('invalid_argument');
    const base = repoBase(owner, repo);
    let endpoint;
    if (resource === 'repo') {
      endpoint = base;
    } else if (resource === 'file') {
      endpoint = `${base}/contents/${encodeRepoPath(filePath)}`;
      if (ref != null) {
        if (typeof ref !== 'string' || ref === '') throw githubError('invalid_argument');
        endpoint += `?ref=${encodeURIComponent(ref)}`;
      }
    } else if (resource === 'issue' || resource === 'pull_request') {
      if (!Number.isInteger(number) || number < 1) throw githubError('invalid_argument');
      endpoint = `${base}/${resource === 'issue' ? 'issues' : 'pulls'}/${number}`;
    } else {
      if (typeof ref !== 'string' || ref === '') throw githubError('invalid_argument');
      endpoint = `${base}/commits/${encodeURIComponent(ref)}/check-runs?per_page=${clampLimit(limit)}`;
    }
    return withGithubCredential({ accountId, operation: resource }, (token, { apiFetch }) => apiFetch(endpoint));
  }

  async function searchGithub({ accountId, kind, query, limit = 20 } = {}) {
    if (!SEARCH_KINDS.includes(kind)) throw githubError('invalid_argument');
    if (typeof query !== 'string' || query.trim() === '') throw githubError('invalid_argument');
    // Issues and pull requests share one search endpoint; disambiguate with a qualifier.
    const qualified = kind === 'pull_requests' ? `${query} type:pr`
      : (kind === 'issues' ? `${query} type:issue` : query);
    const resource = kind === 'code' ? 'search/code'
      : (kind === 'repositories' ? 'search/repositories' : 'search/issues');
    const endpoint = `/${resource}?q=${encodeURIComponent(qualified)}&per_page=${clampLimit(limit)}`;
    return withGithubCredential({ accountId, operation: 'search' }, (token, { apiFetch }) => apiFetch(endpoint));
  }

  /**
   * The INTERNAL boundary scoped to ONE server-derived managed profile root.
   *
   * The daemon may run with GH_CONFIG_DIR exported to the user's ordinary native profile. The
   * managed Connect flow must still use its own fresh private root for BOTH the login child and the
   * post-exit `/user` verification, so this factory binds that root and uses `scopedChildEnv`. It
   * is not a second credential path: the retained qualified binary, the machine/lookup closure, the
   * owned-root ancestor + symlink checks and the token/debug scrub are all the same code, and the
   * root is never caller input (the controller passes a path it minted under the owned profile dir).
   */
  function forManagedProfile({ configDir } = {}) {
    if (typeof configDir !== 'string' || configDir === '' || !path.isAbsolute(configDir)) {
      throw githubError('invalid_argument');
    }
    return {
      configDir,
      startLoginChild: (options = {}) => startLoginChild({
        ...options, configDir, source: 'managed', serverScoped: true,
      }),
      verifyGithubLogin: (options = {}) => verifyGithubLogin({
        ...options, configDir, serverScoped: true, source: 'managed',
      }),
      discoverLoginsIn: () => discoverLoginsIn(configDir),
    };
  }

  return {
    resolveNativeGh,
    discoverNativeProfiles,
    discoverLoginsIn,
    nativeConfigDir,
    startLoginChild,
    forManagedProfile,
    withGithubCredential,
    runGithubRead,
    searchGithub,
    // internal helper used by the account store; returns no secret
    verifyGithubLogin,
    // test/inspection seam
    _qualifyCandidate: qualifyCandidate,
    _clampLimit: clampLimit,
    _encodeRepoPath: encodeRepoPath,
    _scrubEnv: scrubEnv,
    _isOwnedCandidate: isOwnedCandidate,
  };
}

module.exports = {
  createGithubNative,
  RESOURCE_KINDS,
  SEARCH_KINDS,
  TOKEN_ENV_KEYS,
  DEBUG_ENV_KEYS,
  EXEC_LIMITS,
  defaultExecFile,
};
