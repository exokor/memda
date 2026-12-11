'use strict';

// The provider-owned GitHub account metadata store.
//
// The app owns token-free references: an opaque accountId, a server-owned native
// profile root reference and immutable facts. gh owns every secret. Nothing here
// ever returns a token, a raw config body or a raw child error.
//
//   listGithubAccounts / adoptGithubAccount / setGithubBinding / disconnectGithubAccount
//   getSnapshot / registerNativeProfile / getAccount  (internal; for the auth provider)
//
// Every read/write is serialized through ONE shared per-absolute-file promise queue and each
// write re-reads and re-checks `expectedRevision` INSIDE that queue. This is an in-process
// optimistic guard, not an OS cross-process CAS: there is a single provider writer and
// later read-only helper/scheduler consumers. A network verification is deliberately run
// OUTSIDE the queue so it can never block a disconnect, then the queue is re-entered and the
// revision re-checked before writing. No module-import I/O.

const path = require('node:path');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const {
  githubError,
  normalizeGitRemote,
  GITHUB_ERROR_CODES,
} = require('@memda/shared/github-account-selection');

const METADATA_VERSION = 1;
const GITHUB_HOST = 'github.com';
const BINDING_SCOPES = Object.freeze(['machine', 'project']);
const OWNED_DIR_MODE = 0o700;
const METADATA_FILE_MODE = 0o600;

// Two sanctioned profile-id shapes, and nothing else:
//   * the ADOPTED opaque hash of an enumerated native config root (`profileIdForConfigDir`), and
//   * the SERVER-GENERATED canonical UUID the managed Connect flow mints (crypto.randomUUID()).
// An arbitrary caller string would poison the metadata file -- the reader validates ids, so a
// bad one makes the whole world unreadable. Reject it at the writer, before anything is written.
const ADOPTED_PROFILE_ID_RE = /^ghp_[0-9a-f]{32}$/;
const UUID_PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROFILE_SOURCES = Object.freeze(['managed', 'native']);
const NUMERIC_ID_RE = /^[1-9]\d{0,19}$/;
const PROFILE_KEYS = Object.freeze(['configDir', 'source']);
// `verifiedAt` is the last SUCCESSFUL API verification (the app's last-OK proof); `checkedAt` is the
// last API check ATTEMPT, whatever its result. They are separate fields on purpose: a failed check
// must never present an old success as "the last check", and must never move the last-OK proof.
// Both are optional in the file, so a world written before `checkedAt` existed still reads.
const ACCOUNT_KEYS = Object.freeze(['accountId', 'profileId', 'provider', 'host', 'githubUserId',
  'login', 'enabled', 'verifiedAt', 'checkedAt', 'lastApiOutcome', 'storage']);
const BINDING_KEYS = Object.freeze(['machine', 'projects']);
const STORAGE_VALUES = Object.freeze(['keyring', 'file', 'unknown']);

// The ONLY values the API-outcome field may carry. `ok` is the single success value ever written;
// `unknown` means "nobody has verified this"; every other member is a shared, fixed error code.
// Nothing else is storable (the writer refuses it) and nothing else is publishable (the projection
// falls back to `network_unavailable`), so a hand-edited or hostile metadata string can never be
// echoed to a browser as a status.
const API_OUTCOMES = Object.freeze(['ok', 'unknown', ...GITHUB_ERROR_CODES]);

/**
 * The publishable form of a stored `lastApiOutcome`/`status.api`. A known code passes through; the
 * meaningful "not verified" value is `unknown`; anything else -- including an arbitrary string a
 * corrupted file carries -- collapses to the static `network_unavailable`.
 */
function publicApiOutcome(value) {
  if (value === 'ok') return 'ok';
  if (typeof value === 'string' && GITHUB_ERROR_CODES.includes(value)) return value;
  if (value == null || value === '' || value === 'unknown') return 'unknown';
  return 'network_unavailable';
}

// One queue per absolute metadata file, shared by every store instance in the process.
const FILE_QUEUES = new Map();

/** True for an adopted opaque hash id or a server-generated canonical UUID, and nothing else. */
function isValidProfileId(value) {
  return typeof value === 'string'
    && (ADOPTED_PROFILE_ID_RE.test(value) || UUID_PROFILE_ID_RE.test(value));
}

/**
 * Durable atomic write for the private metadata file. Kept LOCAL to this feature on purpose: the
 * provider-owned GitHub metadata must not depend on a helper module outside this directory, whose
 * export routing does not carry it.
 *
 * The temp file is created in the SAME directory with a random suffix and `wx`, so it can never
 * adopt or clobber an existing file; it is written, fsynced and closed, renamed atomically over
 * the target, and then the directory is fsynced so the rename itself survives a crash. A
 * directory fsync the platform refuses (EISDIR/EINVAL/EPERM) is expected and ignored.
 *
 * ONE outer try/catch covers the whole sequence, so ANY failure -- including a failing
 * handle.close() -- reaches the cleanup: the descriptor is always closed (inner try/finally) and
 * the temp file is always unlinked, tolerating ONLY ENOENT (it may never have existed, or the
 * rename already consumed it). Every other failure propagates to the caller, which rebuilds it
 * into the fixed structured code.
 */
async function writeMetadataFileAtomically(filePath, data, mode) {
  const resolved = path.resolve(filePath);
  const directory = path.dirname(resolved);
  const temp = path.join(directory,
    `.${path.basename(resolved)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);

  try {
    const handle = await fsp.open(temp, 'wx', mode);
    try {
      await handle.writeFile(data, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    await fsp.rename(temp, resolved);

    let directoryHandle = null;
    try {
      directoryHandle = await fsp.open(directory, 'r');
      await directoryHandle.sync();
    } catch (error) {
      if (!error || !['EISDIR', 'EINVAL', 'EPERM'].includes(error.code)) throw error;
    } finally {
      if (directoryHandle) await directoryHandle.close();
    }
  } catch (error) {
    // Cleanup tolerates ENOENT only: the temp file may never have existed, or the rename already
    // consumed it. Any other unlink failure is surfaced rather than hidden.
    try {
      await fsp.unlink(temp);
    } catch (unlinkError) {
      if (!unlinkError || unlinkError.code !== 'ENOENT') throw unlinkError;
    }
    throw error;
  }
}

function withFileLock(filePath, fn) {
  const key = path.resolve(filePath);
  const tail = FILE_QUEUES.get(key) || Promise.resolve();
  const result = tail.then(() => fn());
  const chained = result.then(() => undefined, () => undefined);
  FILE_QUEUES.set(key, chained);
  chained.then(() => {
    if (FILE_QUEUES.get(key) === chained) FILE_QUEUES.delete(key);
  });
  return result;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAbsoluteString(value) {
  return typeof value === 'string' && value !== '' && path.isAbsolute(value);
}

function hasOnlyKeys(object, allowed) {
  return Object.keys(object).every((key) => allowed.includes(key));
}

function profileIdForConfigDir(configDir) {
  return `ghp_${crypto.createHash('sha256').update(String(configDir)).digest('hex').slice(0, 32)}`;
}

function createGithubAccountStore({ paths, machineId, priorMachineIds = [], native = null, clock = () => new Date(), randomUUID = crypto.randomUUID } = {}) {
  if (!paths || typeof paths.accountFile !== 'string'
    || typeof paths.root !== 'string' || paths.root === '') {
    // The trusted owned root is not optional: every managed path is verified against it.
    throw githubError('invalid_argument');
  }
  if (typeof machineId !== 'string' || machineId === '') {
    // A machine identity is minted by the caller; never inferred from the hostname.
    throw githubError('invalid_argument');
  }
  const accountFile = path.resolve(paths.accountFile);
  // Ids this machine's identity file recorded as its own earlier ids (append-only lineage). A store
  // stamped with one of them is THIS machine's, minted before an id re-mint: accepted and re-stamped.
  const priorIds = new Set((Array.isArray(priorMachineIds) ? priorMachineIds : []).filter((id) => typeof id === 'string' && id !== '' && id !== machineId));
  const ownedRoots = [paths.root, paths.stateDir, paths.profileDir]
    .filter((target) => typeof target === 'string' && target !== '');

  function nowIso() {
    const value = clock();
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  }

  function emptyWorld() {
    return {
      version: METADATA_VERSION,
      revision: 0,
      ownerMachineId: machineId,
      nativeGh: null,
      nativeProfiles: {},
      accounts: [],
      bindings: { machine: null, projects: {} },
    };
  }

  /**
   * Reject a symlinked owned path. Only ENOENT is tolerated (the path does not exist yet);
   * a permission or other stat failure is a real configuration conflict, never swallowed.
   */
  async function assertNotSymlink(target) {
    let stat;
    try {
      stat = await fsp.lstat(target);
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      throw githubError('github_config_conflict', { hint: 'root-reference' });
    }
    if (stat.isSymbolicLink()) throw githubError('github_config_conflict', { hint: 'root-reference' });
  }

  /**
   * lstat the trusted owned root ITSELF and then every descendant component down to `target`. A
   * symlink or a non-directory inside the owned subtree is a configuration conflict; only ENOENT
   * (the path does not exist yet) is tolerated. Nothing above the trusted root is examined -- an
   * alias there (macOS /tmp -> /private/tmp) is the platform's business, not this app's.
   */
  async function assertOwnedDirChain(root, target) {
    const relative = path.relative(root, target);
    const chain = [root];
    let current = root;
    for (const component of relative === '' ? [] : relative.split(path.sep)) {
      current = path.join(current, component);
      chain.push(current);
    }
    for (const component of chain) {
      let stat;
      try {
        stat = await fsp.lstat(component);
      } catch (error) {
        if (error && error.code === 'ENOENT') continue;
        throw githubError('github_config_conflict', { hint: 'root-reference' });
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw githubError('github_config_conflict', { hint: 'root-reference' });
      }
    }
  }

  /**
   * Walk every component from the trusted owned root down to each owned path BEFORE any of them is
   * created or chmod'ed. Checking only the three owned paths themselves misses an intermediate
   * ancestor (`<stateDir>/github`), and a symlink there would make a managed registration create
   * and tighten a profile directory OUTSIDE the owned root.
   */
  async function assertOwnedRootsSafe() {
    const root = path.resolve(paths.root);
    for (const target of ownedRoots) {
      const resolved = path.resolve(target);
      if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
        // A path outside the trusted root is not this app's to create or chmod, ever.
        throw githubError('github_config_conflict', { hint: 'root-reference' });
      }
      await assertOwnedDirChain(root, resolved);
    }
  }

  /**
   * Create an owned directory and ENFORCE 0700. mkdir's mode applies only to a directory it
   * creates, so an existing 0755 directory is explicitly tightened -- never reported as 0700.
   * A failure to create OR to tighten is a configuration conflict: the raw fs error (whose message
   * carries the private absolute path) is discarded, never projected.
   */
  async function ensureOwnedDir(target) {
    try {
      await fsp.mkdir(target, { recursive: true, mode: OWNED_DIR_MODE });
      await fsp.chmod(target, OWNED_DIR_MODE);
    } catch (error) {
      throw githubError('github_config_conflict', { hint: 'root-reference' });
    }
  }

  function normalizeNativeProfiles(source) {
    if (!isPlainObject(source)) throw githubError('github_config_conflict');
    const profiles = {};
    for (const [profileId, value] of Object.entries(source)) {
      if (!isValidProfileId(profileId) || !isPlainObject(value) || !hasOnlyKeys(value, PROFILE_KEYS)) {
        throw githubError('github_config_conflict');
      }
      if (!isAbsoluteString(value.configDir) || !PROFILE_SOURCES.includes(value.source)) {
        throw githubError('github_config_conflict');
      }
      // A MANAGED row must name a path this app owns: exactly <profileDir>/<profileId>. A
      // persisted managed row pointing anywhere else is refused, never trusted.
      if (value.source === 'managed') {
        if (typeof paths.profileDir !== 'string' || paths.profileDir === ''
          || path.resolve(value.configDir) !== path.join(path.resolve(paths.profileDir), profileId)) {
          throw githubError('github_config_conflict');
        }
      }
      Object.defineProperty(profiles, profileId, {
        value: { configDir: value.configDir, source: value.source },
        enumerable: true, writable: true, configurable: true,
      });
    }
    return profiles;
  }

  function normalizeAccounts(source, profiles) {
    if (!Array.isArray(source)) throw githubError('github_config_conflict');
    const seen = new Set();
    return source.map((entry) => {
      // An unknown field is rejected, never quietly reserialized -- a credential-shaped key
      // injected into the file must fail the world closed, not be written again.
      if (!isPlainObject(entry) || !hasOnlyKeys(entry, ACCOUNT_KEYS)) throw githubError('github_config_conflict');
      if (typeof entry.accountId !== 'string' || entry.accountId === '' || seen.has(entry.accountId)) {
        throw githubError('github_config_conflict');
      }
      seen.add(entry.accountId);
      if (typeof entry.profileId !== 'string' || !Object.prototype.hasOwnProperty.call(profiles, entry.profileId)) {
        throw githubError('github_config_conflict');
      }
      if (entry.provider !== 'github' || entry.host !== GITHUB_HOST) throw githubError('github_config_conflict');
      if (typeof entry.githubUserId !== 'string' || !NUMERIC_ID_RE.test(entry.githubUserId)) throw githubError('github_config_conflict');
      if (typeof entry.login !== 'string' || entry.login === '') throw githubError('github_config_conflict');
      if (typeof entry.enabled !== 'boolean') throw githubError('github_config_conflict');
      if (entry.verifiedAt != null && typeof entry.verifiedAt !== 'string') throw githubError('github_config_conflict');
      if (entry.checkedAt != null && typeof entry.checkedAt !== 'string') throw githubError('github_config_conflict');
      if (entry.lastApiOutcome != null && typeof entry.lastApiOutcome !== 'string') throw githubError('github_config_conflict');
      if (entry.storage != null && !STORAGE_VALUES.includes(entry.storage)) throw githubError('github_config_conflict');
      return {
        accountId: entry.accountId,
        profileId: entry.profileId,
        provider: 'github',
        host: GITHUB_HOST,
        githubUserId: entry.githubUserId,
        login: entry.login,
        enabled: entry.enabled,
        verifiedAt: entry.verifiedAt == null ? null : entry.verifiedAt,
        checkedAt: entry.checkedAt == null ? null : entry.checkedAt,
        lastApiOutcome: entry.lastApiOutcome == null ? 'unknown' : entry.lastApiOutcome,
        storage: entry.storage == null ? 'unknown' : entry.storage,
      };
    });
  }

  function normalizeBindings(source, accountIds) {
    const value = source == null ? {} : source;
    if (!isPlainObject(value) || !hasOnlyKeys(value, BINDING_KEYS)) throw githubError('github_config_conflict');
    const machine = value.machine == null ? null : value.machine;
    if (machine !== null && (typeof machine !== 'string' || !accountIds.has(machine))) throw githubError('github_config_conflict');
    const sourceProjects = value.projects == null ? {} : value.projects;
    if (!isPlainObject(sourceProjects)) throw githubError('github_config_conflict');
    const projects = {};
    for (const [key, accountId] of Object.entries(sourceProjects)) {
      // Only a canonical GitHub key is a valid project binding; the value must name a known account.
      if (normalizeGitRemote(key) !== key) throw githubError('github_config_conflict');
      if (typeof accountId !== 'string' || !accountIds.has(accountId)) throw githubError('github_config_conflict');
      Object.defineProperty(projects, key, { value: accountId, enumerable: true, writable: true, configurable: true });
    }
    return { machine, projects };
  }

  /** Parse and structurally validate one persisted world; anything unexpected fails closed. */
  function normalize(parsed) {
    if (!isPlainObject(parsed)) throw githubError('github_config_conflict');
    if (parsed.version !== METADATA_VERSION) throw githubError('github_config_conflict');
    if (parsed.ownerMachineId !== machineId) throw githubError('account_machine_mismatch');
    if (!Number.isInteger(parsed.revision) || parsed.revision < 0) throw githubError('github_config_conflict');

    let nativeGh = null;
    if (parsed.nativeGh != null) {
      if (!isPlainObject(parsed.nativeGh)) throw githubError('github_config_conflict');
      if (!isAbsoluteString(parsed.nativeGh.path) || typeof parsed.nativeGh.version !== 'string' || parsed.nativeGh.version === '') {
        throw githubError('github_config_conflict');
      }
      nativeGh = { path: parsed.nativeGh.path, version: parsed.nativeGh.version };
    }
    const nativeProfiles = normalizeNativeProfiles(parsed.nativeProfiles);
    const accounts = normalizeAccounts(parsed.accounts, nativeProfiles);
    const bindings = normalizeBindings(parsed.bindings, new Set(accounts.map((account) => account.accountId)));
    return { version: METADATA_VERSION, revision: parsed.revision, ownerMachineId: machineId, nativeGh, nativeProfiles, accounts, bindings };
  }

  async function readMetadata() {
    let stat;
    try {
      stat = await fsp.lstat(accountFile);
    } catch (error) {
      if (error && error.code === 'ENOENT') return emptyWorld();
      throw githubError('github_config_conflict', { hint: 'root-reference' });
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw githubError('github_config_conflict', { hint: 'root-reference' });
    await assertOwnedRootsSafe();
    let raw;
    try {
      raw = await fsp.readFile(accountFile, 'utf8');
    } catch (error) {
      throw githubError('github_config_conflict', { hint: error && error.code === 'ENOENT' ? 'missing' : 'root-reference' });
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      // A malformed file is an honest failure, never a silent empty world.
      throw githubError('github_config_conflict');
    }
    // Lineage-follow: a prior id of this same machine is re-stamped to the live id (revision + 1)
    // and persisted once; the next read sees the live id and is a no-op. Any other id still throws.
    if (isPlainObject(parsed) && typeof parsed.ownerMachineId === 'string' && parsed.ownerMachineId !== machineId
      && priorIds.has(parsed.ownerMachineId) && Number.isInteger(parsed.revision) && parsed.revision >= 0) {
      const restamped = normalize({ ...parsed, ownerMachineId: machineId, revision: parsed.revision + 1 });
      await writeMetadata(restamped);
      return restamped;
    }
    return normalize(parsed);
  }

  async function writeMetadata(meta) {
    // Fail closed: this is the ONE choke point every internal writer goes through, so the world
    // is structurally re-validated here. A malformed profile id (or any other shape the reader
    // rejects) is refused BEFORE anything touches the filesystem -- it can never be persisted.
    const validated = normalize(meta);
    try {
      await assertOwnedRootsSafe();
      await ensureOwnedDir(paths.stateDir);
      if (typeof paths.profileDir === 'string' && paths.profileDir !== '') await ensureOwnedDir(paths.profileDir);
      let existing = null;
      try {
        existing = await fsp.lstat(accountFile);
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw githubError('github_config_conflict', { hint: 'root-reference' });
      }
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
        throw githubError('github_config_conflict', { hint: 'root-reference' });
      }
      const body = `${JSON.stringify(validated, null, 2)}\n`;
      await writeMetadataFileAtomically(accountFile, body, METADATA_FILE_MODE);
      await fsp.chmod(accountFile, METADATA_FILE_MODE);
    } catch (error) {
      if (error && error.name === 'GithubError') throw error;
      // A metadata file we cannot write, cannot stat or cannot prove private is a configuration
      // conflict. The raw fs error -- whose message carries the private absolute path -- is never
      // projected; only the static code and message leave this module.
      throw githubError('github_config_conflict', { hint: 'root-reference' });
    }
  }

  /**
   * Optimistic-concurrency guard. `expectedRevision` is REQUIRED: omission is a malformed
   * request, never a way to switch the guard off. A well-formed but stale integer is a
   * revision conflict. Internal helpers (registerNativeProfile) carry their own explicit guard.
   */
  function assertRevision(meta, expectedRevision) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw githubError('invalid_argument');
    }
    if (expectedRevision !== meta.revision) {
      throw githubError('revision_conflict', { machineId, revision: meta.revision });
    }
  }

  function findAccount(meta, accountId) {
    return meta.accounts.find((entry) => entry && entry.accountId === accountId) || null;
  }

  function publicAccount(meta, account) {
    return {
      accountId: account.accountId,
      provider: 'github',
      host: account.host,
      login: account.login,
      githubUserId: account.githubUserId,
      enabled: account.enabled === true,
      connected: account.enabled === true,
      configured: Boolean(meta.nativeGh && account.storage),
      machineId: meta.ownerMachineId,
      profileId: account.profileId,
      verifiedAt: account.verifiedAt || null,
      checkedAt: account.checkedAt || null,
      lastApiOutcome: publicApiOutcome(account.lastApiOutcome),
      storage: account.storage || 'unknown',
      status: {
        api: publicApiOutcome(account.lastApiOutcome),
        cli: meta.nativeGh && meta.nativeGh.version ? 'configured' : 'unknown',
        mcp: 'unknown',
      },
    };
  }

  function publicList(meta, candidates) {
    return {
      machineId: meta.ownerMachineId,
      revision: meta.revision,
      nativeGh: meta.nativeGh && meta.nativeGh.version
        ? { version: meta.nativeGh.version, qualified: true }
        : null,
      accounts: meta.accounts.map((account) => publicAccount(meta, account)),
      bindings: { machine: meta.bindings.machine, projects: { ...meta.bindings.projects } },
      candidates,
      checkedAt: nowIso(),
    };
  }

  async function discoverRoot() {
    if (!native || typeof native.discoverNativeProfiles !== 'function') return null;
    let discovered;
    try {
      discovered = await native.discoverNativeProfiles();
    } catch (error) {
      return null;
    }
    if (!discovered || typeof discovered !== 'object' || typeof discovered.configDir !== 'string') return null;
    return discovered;
  }

  async function discoverCandidates() {
    const discovered = await discoverRoot();
    if (!discovered) return [];
    return candidatesFor(discovered);
  }

  function candidatesFor(discovered) {
    const nativeProfileId = profileIdForConfigDir(discovered.configDir);
    const logins = Array.isArray(discovered.logins) ? discovered.logins : [];
    return logins
      .filter((login) => typeof login === 'string' && login !== '')
      .map((login) => ({ nativeProfileId, login, host: GITHUB_HOST, source: discovered.source || 'native' }));
  }

  function discoverCandidateFor(discovered, nativeProfileId, login) {
    return candidatesFor(discovered).find((entry) => entry.nativeProfileId === nativeProfileId && entry.login === login) || null;
  }

  async function listGithubAccounts({ refresh = false } = {}) {
    void refresh; // discovery is read-only; no network, no login, no credential lookup
    return withFileLock(accountFile, async () => {
      const meta = await readMetadata();
      return publicList(meta, await discoverCandidates());
    });
  }

  async function adoptGithubAccount({ nativeProfileId, login, expectedRevision } = {}) {
    if (typeof nativeProfileId !== 'string' || nativeProfileId === '') throw githubError('invalid_argument');
    if (typeof login !== 'string' || login === '') throw githubError('invalid_argument');
    if (!native || typeof native.resolveNativeGh !== 'function' || typeof native.verifyGithubLogin !== 'function') {
      throw githubError('cli_missing');
    }

    // Phase 1 -- capture the initial revision and resolve the enumerated candidate under the queue.
    const prepared = await withFileLock(accountFile, async () => {
      const meta = await readMetadata();
      assertRevision(meta, expectedRevision);
      const discovered = await discoverRoot();
      const candidate = discovered ? discoverCandidateFor(discovered, nativeProfileId, login) : null;
      if (!candidate) throw githubError('account_unknown');
      // An already-persisted native reference is the binary this machine qualified before: it is
      // re-qualified as-is rather than re-discovered from PATH.
      const nativeGhPath = meta.nativeGh && typeof meta.nativeGh.path === 'string' ? meta.nativeGh.path : null;
      return { revision: meta.revision, configDir: discovered.configDir, source: candidate.source, nativeGhPath };
    });

    // Phase 2 -- qualify and verify OUTSIDE the queue, so a concurrent disconnect is never
    // blocked behind a network round trip.
    const receipt = prepared.nativeGhPath
      ? await native.resolveNativeGh({ configuredPath: prepared.nativeGhPath })
      : await native.resolveNativeGh();
    const identity = await native.verifyGithubLogin({ configDir: prepared.configDir, login });
    if (typeof identity.login !== 'string' || identity.login.toLowerCase() !== login.toLowerCase()) {
      throw githubError('account_mismatch');
    }

    // Phase 3 -- re-enter the queue, re-read and re-check the revision, then write.
    return withFileLock(accountFile, async () => {
      const meta = await readMetadata();
      if (meta.revision !== prepared.revision) throw githubError('revision_conflict', { machineId, revision: meta.revision });
      const profileId = profileIdForConfigDir(prepared.configDir);
      meta.nativeGh = { path: receipt.path, version: receipt.version };
      meta.nativeProfiles[profileId] = { configDir: prepared.configDir, source: prepared.source };

      // Deduplicate by machine + host + immutable numeric id.
      let account = meta.accounts.find((entry) => entry.host === GITHUB_HOST
        && entry.githubUserId === identity.githubUserId) || null;
      if (account) {
        account.enabled = true;
        account.login = identity.login;
        account.profileId = profileId;
        account.verifiedAt = nowIso();
        account.checkedAt = account.verifiedAt;
        account.lastApiOutcome = 'ok';
      } else {
        const verifiedAt = nowIso();
        account = {
          accountId: randomUUID(),
          profileId,
          provider: 'github',
          host: GITHUB_HOST,
          githubUserId: identity.githubUserId,
          login: identity.login,
          enabled: true,
          verifiedAt,
          checkedAt: verifiedAt,
          lastApiOutcome: 'ok',
          storage: 'unknown',
        };
        meta.accounts.push(account);
      }
      // The machine default is committed HERE, in the SAME write as the account: only the FIRST
      // verified account (or the first adopt) selects it, and an account that is already selected is
      // never moved. A later adopt/connect therefore cannot silently take the default away from A.
      if (meta.bindings.machine == null) meta.bindings.machine = account.accountId;
      meta.revision += 1;
      await writeMetadata(meta);
      return publicAccount(meta, account);
    });
  }

  async function setGithubBinding({ scope, scopeKey, accountId, expectedRevision } = {}) {
    if (!BINDING_SCOPES.includes(scope)) throw githubError('invalid_argument');
    if (typeof accountId !== 'string' || accountId === '') throw githubError('invalid_argument');
    let canonicalKey = null;
    if (scope === 'project') {
      // The caller passes an origin remote; only a canonical GitHub key is stored.
      canonicalKey = typeof scopeKey === 'string' ? normalizeGitRemote(scopeKey) : '';
      if (canonicalKey === '') throw githubError('invalid_argument');
    }
    return withFileLock(accountFile, async () => {
      const meta = await readMetadata();
      assertRevision(meta, expectedRevision);
      const account = findAccount(meta, accountId);
      if (!account) throw githubError('account_unknown');
      if (account.enabled !== true) throw githubError('account_disabled');
      if (scope === 'machine') {
        meta.bindings.machine = accountId;
      } else {
        Object.defineProperty(meta.bindings.projects, canonicalKey, {
          value: accountId, enumerable: true, writable: true, configurable: true,
        });
      }
      meta.revision += 1;
      await writeMetadata(meta);
      return publicList(meta, await discoverCandidates());
    });
  }

  async function disconnectGithubAccount({ accountId, expectedRevision } = {}) {
    if (typeof accountId !== 'string' || accountId === '') throw githubError('invalid_argument');
    return withFileLock(accountFile, async () => {
      const meta = await readMetadata();
      assertRevision(meta, expectedRevision);
      const account = findAccount(meta, accountId);
      if (!account) throw githubError('account_unknown');
      // Tombstone: the row survives so discovery cannot silently re-enable it, and every
      // binding that pointed at it is cleared.
      account.enabled = false;
      if (meta.bindings.machine === accountId) meta.bindings.machine = null;
      for (const key of Object.keys(meta.bindings.projects)) {
        if (meta.bindings.projects[key] === accountId) delete meta.bindings.projects[key];
      }
      meta.revision += 1;
      await writeMetadata(meta);
      return publicList(meta, await discoverCandidates());
    });
  }

  async function getSnapshot() {
    return withFileLock(accountFile, async () => {
      const meta = await readMetadata();
      return JSON.parse(JSON.stringify(meta));
    });
  }

  /**
   * A MANAGED profile root is minted and owned by this app: it must be a private (0700)
   * directory directly beneath `paths.profileDir` whose leaf IS the profile id. A path outside
   * the owned root, a mismatched leaf or a symlink is refused before the world is written.
   */
  async function assertManagedProfileDir(profileId, configDir) {
    if (typeof paths.profileDir !== 'string' || paths.profileDir === '') throw githubError('invalid_argument');
    const resolved = path.resolve(configDir);
    if (path.dirname(resolved) !== path.resolve(paths.profileDir) || path.basename(resolved) !== profileId) {
      throw githubError('invalid_argument');
    }
    await assertOwnedRootsSafe();
    await ensureOwnedDir(paths.profileDir);
    await assertNotSymlink(configDir);
    await ensureOwnedDir(configDir);
  }

  /**
   * Internal writer for the managed Connect flow (and, for later read-only consumers, a
   * reference to one enumerated native config root). The id must be one of the two sanctioned
   * shapes and `expectedRevision` is REQUIRED -- enforced inside the per-file queue like every
   * other write, so omission can never switch the guard off. `source: 'managed'` gets the owned
   * private root above; `source: 'native'` merely references an already-enumerated native root
   * and is never created or chmod'ed here.
   *
   * @returns {Promise<number>} the new metadata revision
   */
  async function registerNativeProfile({ profileId, configDir, source = 'managed', expectedRevision } = {}) {
    if (!isValidProfileId(profileId)) throw githubError('invalid_argument');
    if (!isAbsoluteString(configDir)) throw githubError('invalid_argument');
    if (!PROFILE_SOURCES.includes(source)) throw githubError('invalid_argument');
    return withFileLock(accountFile, async () => {
      const meta = await readMetadata();
      assertRevision(meta, expectedRevision);
      if (source === 'managed') await assertManagedProfileDir(profileId, configDir);
      Object.defineProperty(meta.nativeProfiles, profileId, {
        value: { configDir, source }, enumerable: true, writable: true, configurable: true,
      });
      meta.revision += 1;
      await writeMetadata(meta);
      return meta.revision;
    });
  }

  async function getAccount(accountId) {
    return withFileLock(accountFile, async () => {
      const meta = await readMetadata();
      const account = findAccount(meta, accountId);
      if (!account) return null;
      const profile = Object.prototype.hasOwnProperty.call(meta.nativeProfiles, account.profileId)
        ? meta.nativeProfiles[account.profileId]
        : null;
      return {
        ...account,
        machineId: meta.ownerMachineId,
        revision: meta.revision,
        configDir: profile ? profile.configDir : null,
        // 'managed' tells the native boundary this root is the app's own, so it must verify every
        // owned-root-relative component and not just the leaf.
        profileSource: profile ? profile.source : null,
        // Internal: the retained native binary this account was adopted with, so a fresh
        // process qualifies the SAME binary instead of re-discovering one from PATH.
        nativeGh: meta.nativeGh ? { path: meta.nativeGh.path, version: meta.nativeGh.version } : null,
      };
    });
  }

  /**
   * The ONE commit for a freshly VERIFIED identity.
   * This is a server-only seam: its inputs are the verified upstream `/user`
   * identity, never browser input. It is the only way an account becomes enabled/verified, and it
   * is written under the shared per-file queue with the revision re-read INSIDE the queue, so a
   * concurrent disconnect or unrelated mutation makes the late completion a `revision_conflict`
   * instead of silently overwriting newer state.
   *
   *   connect / adopt (expectedAccountId = null)
   *     dedupe by immutable numeric id; the FIRST enabled account with no machine default becomes
   *     the default. An existing selected default is preserved unless `makeDefault` is explicit.
   *   reconnect (expectedAccountId set)
   *     the stored account must exist and its immutable numeric id MUST equal the verified one;
   *     a mismatch commits nothing. On success the SAME accountId keeps its bindings and only its
   *     profile reference/identity facts move to the freshly verified profile.
   *
   * @returns {Promise<object>} the public account projection
   */
  async function commitVerifiedGithubAccount({
    profileId,
    identity,
    nativeGh = null,
    expectedAccountId = null,
    expectedRevision,
    makeDefault = false,
  } = {}) {
    if (!isValidProfileId(profileId)) throw githubError('invalid_argument');
    if (!isPlainObject(identity)) throw githubError('invalid_argument');
    if (typeof identity.login !== 'string' || identity.login === '') throw githubError('invalid_argument');
    if (typeof identity.githubUserId !== 'string' || !NUMERIC_ID_RE.test(identity.githubUserId)) {
      throw githubError('invalid_argument');
    }
    if (expectedAccountId != null && (typeof expectedAccountId !== 'string' || expectedAccountId === '')) {
      throw githubError('invalid_argument');
    }
    if (nativeGh != null) {
      if (!isPlainObject(nativeGh) || !isAbsoluteString(nativeGh.path)
        || typeof nativeGh.version !== 'string' || nativeGh.version === '') {
        throw githubError('invalid_argument');
      }
    }
    return withFileLock(accountFile, async () => {
      const meta = await readMetadata();
      assertRevision(meta, expectedRevision);
      // The private managed profile is registered BEFORE the child runs; a commit for a profile the
      // world does not hold is a programming error, never a silent profile invention.
      if (!Object.prototype.hasOwnProperty.call(meta.nativeProfiles, profileId)) {
        throw githubError('invalid_argument');
      }
      if (nativeGh) meta.nativeGh = { path: nativeGh.path, version: nativeGh.version };

      let account;
      if (expectedAccountId != null) {
        account = findAccount(meta, expectedAccountId);
        if (!account) throw githubError('account_unknown');
        if (account.githubUserId !== identity.githubUserId) {
          // A different GitHub identity signed in: never replace the binding it was reconnecting.
          throw githubError('account_mismatch');
        }
      } else {
        account = meta.accounts.find((entry) => entry && entry.host === GITHUB_HOST
          && entry.githubUserId === identity.githubUserId) || null;
      }

      if (account) {
        account.profileId = profileId;
        account.login = identity.login;
        account.enabled = true;
        // A verified commit is BOTH a successful verification and a check attempt.
        account.verifiedAt = nowIso();
        account.checkedAt = account.verifiedAt;
        account.lastApiOutcome = 'ok';
      } else {
        const verifiedAt = nowIso();
        account = {
          accountId: randomUUID(),
          profileId,
          provider: 'github',
          host: GITHUB_HOST,
          githubUserId: identity.githubUserId,
          login: identity.login,
          enabled: true,
          verifiedAt,
          checkedAt: verifiedAt,
          lastApiOutcome: 'ok',
          storage: 'unknown',
        };
        meta.accounts.push(account);
      }

      // Account + default commit ONCE, atomically: a machine with no selected default selects this
      // freshly verified account; an existing selection is preserved unless the caller said so.
      if (meta.bindings.machine == null || (makeDefault === true && meta.bindings.machine !== account.accountId)) {
        meta.bindings.machine = account.accountId;
      }
      meta.revision += 1;
      await writeMetadata(meta);
      return publicAccount(meta, account);
    });
  }

  /**
   * Record ONE explicit API verification result for an account (the `check`/reconnect paths).
   * `outcome` must be a member of the shared fixed vocabulary (`ok`/`unknown`/a shared error code):
   * an upstream 401 is `reconnect_required`, a 403 is `repo_forbidden` or `scope_required` (never
   * evidence that the login is globally invalid), and 429/5xx/transport is `network_unavailable`.
   * Revision-guarded like every other write, so a check that raced a disconnect changes nothing.
   *
   * @returns {Promise<object>} the public account projection with `checkedAt`
   */
  async function recordGithubApiOutcome({ accountId, outcome, expectedRevision, checkedAt = null } = {}) {
    if (typeof accountId !== 'string' || accountId === '') throw githubError('invalid_argument');
    if (!API_OUTCOMES.includes(outcome)) throw githubError('invalid_argument');
    const stamp = typeof checkedAt === 'string' && checkedAt !== '' ? checkedAt : nowIso();
    return withFileLock(accountFile, async () => {
      const meta = await readMetadata();
      assertRevision(meta, expectedRevision);
      const account = findAccount(meta, accountId);
      if (!account) throw githubError('account_unknown');
      account.lastApiOutcome = outcome;
      // `checkedAt` records THIS attempt, whatever its result, so a later list/UI shows the real most
      // recent check instead of an older success. `verifiedAt` is the last-OK PROOF and only a
      // successful check advances it -- a failure never moves it, and never erases it either.
      account.checkedAt = stamp;
      if (outcome === 'ok') account.verifiedAt = stamp;
      meta.revision += 1;
      await writeMetadata(meta);
      return { ...publicAccount(meta, account), checkedAt: stamp };
    });
  }

  return {
    listGithubAccounts,
    adoptGithubAccount,
    setGithubBinding,
    disconnectGithubAccount,
    getSnapshot,
    registerNativeProfile,
    getAccount,
    commitVerifiedGithubAccount,
    recordGithubApiOutcome,
    // exported for the HTTP layer's own projection (shared vocabulary, no second copy)
    publicApiOutcome,
    API_OUTCOMES,
    // test seam
    _accountFile: accountFile,
    _profileIdForConfigDir: profileIdForConfigDir,
  };
}

module.exports = {
  createGithubAccountStore,
  METADATA_VERSION,
  GITHUB_HOST,
  BINDING_SCOPES,
  API_OUTCOMES,
  publicApiOutcome,
};
