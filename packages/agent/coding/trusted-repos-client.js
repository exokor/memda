'use strict';

// The Memda half of
// "repo-local config cannot run code unless the repo is trusted".
//
// Memda runs `<project>/.memda/hooks.json` hooks (coding/user-hooks.js) and `require()`s project
// plugin modules (coding/hooks/plugin-loader.js). Both are code execution chosen by files inside a
// cloned repo, so both ask THIS module first. The settings live on CTM and Memda only reads them
// (`GET /api/settings?key=<key>`):
//
//   * `repo_trust_enforce`  — literal boolean; `true` arms the gate.
//   * `trusted_repo_roots`  — JSON array of REPO-ROOT realpaths (a JSON-string array is parsed).
//
// ENFORCEMENT IS ON ONLY WHEN BOTH HOLD: `repo_trust_enforce` reads as literal `true` AND
// `trusted_repo_roots` reads as an array. In EVERY other state this module answers TRUSTED, which is
// exactly the default behaviour — repo-local hooks load/run, no refusal, no hold, no "untrusted"
// log line. Those states are: key absent (an older running CTM, or never written), CTM unreachable,
// HTTP non-200 (401/403/404/500), a non-JSON body, `enforce` any non-`true` value, and `enforce:true`
// with the list absent or unusable. This matters: a fail-closed read —
// an older running CTM answered the unknown key as unset (`{"key":"trusted_repo_roots"}`, no `value`)
// and every `land submit` and every runner was refused `repo_not_trusted`, which killed the queue.
// An absent key and a failed read are normal states and print nothing (a dispatch prints exactly what
// it printed before); only enforcement claimed on with an unusable list prints at most ONE line
// per process naming the reason enforcement is off.
//
// The read result is the tri-state `{ enforce, state, list, reason }`:
//   * `state` is about `trusted_repo_roots`: 'absent' (key unset — never the same thing as `[]`),
//     'list' (an array, possibly empty) or 'unreadable' (a failed read or an unusable value);
//   * `enforce` is the conclusion above; `reason` names the reason enforcement is off (null when on);
//   * `[]` with `enforce:true` means the owner trusts nothing — the ONE state where a gate refuses on
//     an empty list.
//
// Repo-root keying (contract rule 4). A trust identity is the REPO ROOT: for a directory inside a git
// checkout or a linked worktree it is the realpath of the MAIN WORKING TREE — the parent of the git
// COMMON dir, parsed from the `.git` file (`gitdir: …`) and the `commondir` file with plain fs reads,
// never by spawning git. So a `git worktree add` of a trusted root is trusted, while a symlinked
// checkout of that root is the same tree (both sides are canonicalised). A directory that is not in a
// git checkout is keyed by its own realpath — the original rule. The config file found by the upward
// walk still decides which config is considered (project vs the owner's `~/.memda/hooks.json`, which
// is never gated), and trust is checked at USE time: nothing is cached across calls except the
// root-resolution TTL memo (60 s, keyed on the input path) and an enforcement-OFF answer (30 s,
// OFF_STATE_TTL_MS); an enforcement-ON answer is never cached, so a revocation applies to the very next
// dispatch.

const fs = require('node:fs');
const path = require('node:path');

// The ONE base-URL resolution (memory/ctm-context-client.js:12-17) — never a second hand-rolled
// client, so CTM_PORT/DEV_CTM_PORT/CTM_API_BASE_URL can never drift between two readers.
const { resolveApiBaseUrl } = require('../memory/ctm-context-client');

/** The settings key holding the JSON array of trusted REPO-ROOT realpaths (contract rule 1). */
const TRUSTED_REPO_ROOTS_SETTING = 'trusted_repo_roots';
/** The settings key that arms the gate: literal boolean (contract rule 1). */
const REPO_TRUST_ENFORCE_SETTING = 'repo_trust_enforce';
/** CTM's generic settings read — `?key=<name>` answers `{ key, value }`. */
const SETTINGS_READ_PATH = '/api/settings';
/** A hook dispatch must not hang on a sick CTM; a failed read means enforcement is off either way. */
const DEFAULT_TIMEOUT_MS = 1500;
/** The root memo's TTL and bound (contract rule 4: ≤ 60 s, keyed on the input path). */
const ROOT_MEMO_TTL_MS = 60000;
const ROOT_MEMO_MAX = 200;
/**
 * An enforcement-OFF answer is reused for this long. Before this gate, a hook dispatch made no CTM read at all;
 * re-reading two keys on every dispatch while nothing is enforced would be pure cost. The cache is
 * asymmetric: an OFF state only delays turning enforcement ON (which also needs a CTM restart
 * to take effect), while an ON state is never cached, so a revocation still applies to the very next dispatch.
 */
const OFF_STATE_TTL_MS = 30000;
/** A `.git` pointer / `commondir` is a one-line marker; anything bigger is not one. */
const SMALL_FILE_MAX = 64 * 1024;

/**
 * The identity of a config root: the absolute path, canonicalised with fs.realpathSync so a
 * symlinked checkout of a trusted tree compares equal to the listed realpath (trust rule 1). A path
 * that does not exist has no realpath; the resolved spelling is the best identity available, and it
 * simply will not match a listed realpath.
 */
function canonicalRoot(dir) {
  if (dir === null || dir === undefined) return null;
  const text = String(dir).trim();
  if (!text) return null;
  const absolute = path.resolve(text);
  try {
    return fs.realpathSync(absolute);
  } catch {
    /* expected: a missing path has no realpath; the resolved spelling is the best identity left */
    return absolute;
  }
}

/**
 * A settings VALUE (`{ key, value }`'s `value`, or a bare array / JSON-string array for robustness)
 * -> the canonical realpath array. An absent value is the normal post-upgrade state: an EMPTY list,
 * never a failure. Nothing is unwrapped twice: a value that is a non-array object has no `value`
 * field to read, and is reported as unusable rather than silently becoming an empty list.
 * @returns {string[]|null} null = the value is not a usable list (a malformed read answer)
 */
function parseTrustedRoots(value) {
  if (value === null || value === undefined) return [];
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      /* expected: a settings value that is neither an array nor JSON is a malformed read answer */
      return null;
    }
  }
  if (!Array.isArray(list)) return null;
  return list
    .filter((entry) => typeof entry === 'string' && entry.trim())
    .map(canonicalRoot);
}

/**
 * `{ key, value }` (or a bare array / JSON-string array, for robustness) -> the canonical realpath
 * array — the settings-read envelope form, unwrapped once.
 * @returns {string[]|null} null = the value is not a usable list (a malformed read answer)
 */
function normalizeTrustedRoots(payload) {
  const value = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.value : payload;
  return parseTrustedRoots(value);
}

function isAbortError(err) {
  return Boolean(err) && (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ABORT_ERR');
}

async function realpathOrResolve(target) {
  try {
    return await fs.promises.realpath(target);
  } catch {
    /* expected: a missing path has no realpath; the resolved spelling is the best identity left */
    return path.resolve(target);
  }
}

/** The trimmed content of a small marker file (`.git`, `commondir`), or '' when it is not readable. */
async function readSmallFile(file) {
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > SMALL_FILE_MAX) return '';
    return (await fs.promises.readFile(file, 'utf8')).trim();
  } catch {
    /* expected: a missing or unreadable marker simply has no content */
    return '';
  }
}

/** The realpath of an EXISTING directory, or null. A `gitdir:` pointer at anything else is not one. */
async function existingDirectory(candidate) {
  try {
    const real = await fs.promises.realpath(candidate);
    const stat = await fs.promises.stat(real);
    return stat.isDirectory() ? real : null;
  } catch {
    /* expected: an unresolvable gitdir pointer names no directory this process can key on */
    return null;
  }
}

/**
 * Is this `.git` DIRECTORY a repository, exactly as git decides it (a HEAD plus objects or refs)?
 * A stray EMPTY `.git` one level above os.tmpdir() made every
 * fixture below it look like a work tree. A directory marker that is not a repository is therefore
 * not an identity here either — the directory is keyed by its own realpath instead.
 */
async function isGitRepositoryDirectory(gitDir) {
  const has = async (name) => {
    try {
      await fs.promises.lstat(path.join(gitDir, name));
      return true;
    } catch {
      /* expected: this repository file/dir is simply not there */
      return false;
    }
  };
  if (!(await has('HEAD'))) return false;
  return (await has('objects')) || (await has('refs'));
}

/**
 * The `.git` marker at or above `startDir`. The FIRST marker met is the boundary (as for git): the
 * walk never climbs past one, and a marker that cannot be inspected is a boundary too — "cannot
 * inspect" is not "absent". Returns null when there is no marker at all, i.e. not a checkout.
 */
async function findGitMarker(startDir) {
  let current = startDir;
  while (true) {
    const marker = path.join(current, '.git');
    let stat = null;
    try {
      stat = await fs.promises.lstat(marker);
    } catch (err) {
      /* expected: no `.git` at this level; only ENOENT permits ascending to the parent */
      if (!err || err.code !== 'ENOENT') return null;
    }
    if (stat) return { dir: current, isDirectory: stat.isDirectory(), isFile: stat.isFile() };
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * The trust identity of a directory: the realpath of its repo's MAIN WORKING TREE (contract rule 4),
 * or its own realpath when it is not in a git checkout. Never spawns git; async, and the caller
 * (the client) owns the TTL memo.
 */
async function resolveRepoRoot(dir) {
  const text = dir === null || dir === undefined ? '' : String(dir).trim();
  if (!text) return null;
  const startDir = await realpathOrResolve(path.resolve(text));
  const marker = await findGitMarker(startDir);
  if (!marker) return startDir;
  const markerPath = path.join(marker.dir, '.git');
  if (marker.isDirectory) {
    if (!(await isGitRepositoryDirectory(markerPath))) return startDir;
    const gitDir = await realpathOrResolve(markerPath);
    return realpathOrResolve(path.dirname(gitDir));
  }
  if (!marker.isFile) return startDir;
  const pointer = /^gitdir:\s*(.+)$/i.exec(await readSmallFile(markerPath));
  if (!pointer) return startDir;
  const gitDir = await existingDirectory(path.resolve(marker.dir, pointer[1]));
  if (!gitDir) return startDir;
  // The COMMON dir is what names the main working tree: `<main>/.git/worktrees/<name>/commondir`
  // holds `../..`. A `gitdir:` pointer with no `commondir` is not a linked worktree of anything we
  // can key on, so it falls back to the original rule rather than naming `<main>`.
  const relative = await readSmallFile(path.join(gitDir, 'commondir'));
  if (!relative) return startDir;
  const commonDir = await existingDirectory(path.resolve(gitDir, relative));
  if (!commonDir) return startDir;
  // Git's back-reference: `<gitDir>/gitdir` names THIS worktree's `.git`. Without it, a hand-written
  // `.git` file pointing at some trusted repo's existing `.git/worktrees/<name>` would borrow that repo.
  const back = await readSmallFile(path.join(gitDir, 'gitdir'));
  if (!back || (await realpathOrResolve(path.resolve(gitDir, back))) !== (await realpathOrResolve(markerPath))) {
    return startDir;
  }
  if (path.basename(commonDir) === '.git') return realpathOrResolve(path.dirname(commonDir));
  return realpathOrResolve(marker.dir);
}

/** The reason phrase for one enforcement-off state, or null when enforcement is on. */
function enforcementOffReason(enforceRead, listRead, enforceFlag, state) {
  if (!enforceRead.ok) return enforceRead.reason;
  if (!listRead.ok) return listRead.reason;
  if (enforceFlag !== true) return `${REPO_TRUST_ENFORCE_SETTING}_not_true`;
  if (state === 'absent') return `${TRUSTED_REPO_ROOTS_SETTING}_absent`;
  return listRead.reason || `${TRUSTED_REPO_ROOTS_SETTING}_unusable`;
}

/** A short human sentence for the once-per-process line; never says a repo is "untrusted". */
function enforcementOffMessage(reason) {
  return `repo trust enforcement is off (${reason}); repo-local config is treated as trusted`;
}

/**
 * Build a trust oracle reading `repo_trust_enforce` + `trusted_repo_roots` from CTM.
 *
 * @param {object}   [options]
 * @param {Function} [options.fetchFn]  injected fetcher (tests); defaults to globalThis.fetch
 * @param {object}   [options.env]      env for the base URL + bearer token (DI, like the other CTM clients)
 * @param {object}   [options.logger]   warn sink for the once-per-process enforcement-off line
 * @param {number}   [options.timeoutMs]
 */
function createTrustedReposClient(options = {}) {
  const env = options.env || process.env;
  const logger = options.logger || console;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const fetchImpl = typeof options.fetchFn === 'function'
    ? options.fetchFn
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  // At most ONE enforcement-off line per process (the default client is a process singleton), and
  // never one per hook and never one per dispatch.
  let loggedEnforcementOff = false;
  // The root-resolution memo (contract rule 4): ≤ 60 s, keyed on the input path. The trust LIST is
  // re-read on every dispatch, so a revocation is never delayed by this cache.
  const rootMemo = new Map();

  function logEnforcementOffOnce(reason) {
    if (!reason || loggedEnforcementOff) return;
    loggedEnforcementOff = true;
    try {
      logger?.warn?.(`[trusted-repos] ${enforcementOffMessage(reason)}`);
    } catch {
      /* expected: a caller-supplied logger that throws must not change the trust verdict */
    }
  }

  /** The CTM bearer token (never a `?token=` query parameter). */
  function bearerToken() {
    return env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN || '';
  }

  /**
   * One settings read. Never throws: every failure is a named `{ ok: false }`.
   * @returns {Promise<{ok: true, value: *}|{ok: false, reason: string}>}
   */
  async function readSetting(key) {
    const baseUrl = resolveApiBaseUrl(env);
    if (!baseUrl) return { ok: false, reason: 'ctm_api_unconfigured' };
    if (!fetchImpl) return { ok: false, reason: 'ctm_api_no_fetch' };
    const url = `${baseUrl}${SETTINGS_READ_PATH}?key=${encodeURIComponent(key)}`;
    const headers = { Accept: 'application/json' };
    const token = bearerToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    let response;
    try {
      response = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const kind = isAbortError(err) ? 'timeout' : 'unreachable';
      return { ok: false, reason: `ctm_api_${kind}` };
    }
    if (!response || response.ok !== true) {
      const status = response && response.status ? String(response.status) : 'unknown';
      return { ok: false, reason: `ctm_settings_http_${status}` };
    }
    let text;
    try {
      text = await response.text();
    } catch {
      /* expected: a body that cannot be read is a failed read, and a failed read is enforcement off */
      return { ok: false, reason: 'ctm_settings_body_unreadable' };
    }
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      /* expected: a non-JSON settings body is a failed read, and a failed read is enforcement off */
      return { ok: false, reason: 'ctm_settings_malformed_json' };
    }
    const value = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.value : parsed;
    return { ok: true, value };
  }

  /**
   * The tri-state read (contract rule 3): `{ enforce, state, list, reason }`. Always resolves; a
   * failure is a state, never a throw (a throwing oracle must not become a gate's refusal).
   */
  async function readTrustState() {
    const [enforceRead, listRead] = await Promise.all([
      readSetting(REPO_TRUST_ENFORCE_SETTING),
      readSetting(TRUSTED_REPO_ROOTS_SETTING),
    ]);
    // `state` is about `trusted_repo_roots`: absent (unset) / list (an array, possibly empty) /
    // unreadable (the read failed, or the value is not a list at all).
    let state = 'unreadable';
    let list = [];
    if (listRead.ok) {
      if (listRead.value === null || listRead.value === undefined) {
        state = 'absent';
      } else {
        const roots = parseTrustedRoots(listRead.value);
        if (roots) {
          state = 'list';
          list = roots;
        }
      }
    }
    // Rule 2: enforcement is on ONLY for literal `true` AND a usable list.
    const enforceFlag = enforceRead.ok === true && enforceRead.value === true;
    const enforce = enforceFlag && state === 'list';
    const reason = enforce ? null : enforcementOffReason(enforceRead, listRead, enforceFlag, state);
    // Only a contradiction in the owner's own settings is worth a line (the flag is on, the list read
    // fine but is unusable). A failed read is the normal state for a host whose CTM is down or older: it
    // is silent, so a dispatch prints exactly what it printed before; `reason` still names it.
    if (reason && enforceFlag && listRead.ok && state !== 'list') {
      logEnforcementOffOnce(reason);
    }
    return { enforce, state, list, reason };
  }

  // The last enforcement-OFF state and when it was read (OFF_STATE_TTL_MS). Never holds an ON state.
  let offState = null;

  /** A fresh read, or the cached enforcement-OFF state while it is younger than OFF_STATE_TTL_MS. */
  async function currentTrustState() {
    if (offState && (Date.now() - offState.at) < OFF_STATE_TTL_MS) return offState.state;
    const state = await readTrustState();
    offState = state.enforce ? null : { at: Date.now(), state };
    return state;
  }

  /** One dispatch = one read (the caller's per-dispatch memo). */
  function stateForDispatch(memo) {
    if (!memo) return currentTrustState();
    if (memo.has('trust-state')) return memo.get('trust-state');
    const pending = currentTrustState();
    memo.set('trust-state', pending);
    return pending;
  }

  /** The repo-root identity of `dir`, memoised on the input path for ≤ 60 s (contract rule 4). */
  async function identityOf(dir) {
    const text = dir === null || dir === undefined ? '' : String(dir).trim();
    if (!text) return null;
    const hit = rootMemo.get(text);
    if (hit && (Date.now() - hit.at) < ROOT_MEMO_TTL_MS) return hit.pending;
    const pending = resolveRepoRoot(text);
    if (rootMemo.size >= ROOT_MEMO_MAX) rootMemo.clear();
    rootMemo.set(text, { at: Date.now(), pending });
    return pending;
  }

  /**
   * Is `projectRoot` (the directory holding the project config — `<project>/.memda/hooks.json`'s
   * project root, or the plugin's project root) inside a trusted repo root?
   *
   * Rule 2: when enforcement is off this answers TRUE — the default behaviour — without a refusal,
   * a hold, or an "untrusted" log line. When it is on, true ONLY for a listed repo root.
   *
   * @param {string} projectRoot
   * @param {{memo?: Map<string, boolean>}} [opts] a single-dispatch memo (one read for N hooks)
   * @returns {Promise<boolean>}
   */
  async function isTrustedProjectRoot(projectRoot, opts = {}) {
    const memo = opts && opts.memo instanceof Map ? opts.memo : null;
    const state = await stateForDispatch(memo);
    if (!state.enforce) return true;
    const identity = await identityOf(projectRoot);
    if (!identity) return false;
    return state.list.includes(identity);
  }

  return { isTrustedProjectRoot, readTrustState, identityOf, canonicalRoot, normalizeTrustedRoots };
}

let defaultClient = null;

/** The process-wide oracle: the real CTM settings read, resolved lazily on first use. */
function defaultTrustedReposClient() {
  if (!defaultClient) defaultClient = createTrustedReposClient();
  return defaultClient;
}

/**
 * `isTrustedProjectRoot(projectRoot)` against the real CTM settings read. Answers TRUE whenever
 * enforcement is off (contract rule 2), which is the normal state on a host whose CTM predates the
 * `repo_trust_enforce` key.
 */
function isTrustedProjectRoot(projectRoot, opts) {
  return defaultTrustedReposClient().isTrustedProjectRoot(projectRoot, opts);
}

module.exports = {
  TRUSTED_REPO_ROOTS_SETTING,
  REPO_TRUST_ENFORCE_SETTING,
  DEFAULT_TIMEOUT_MS,
  ROOT_MEMO_TTL_MS,
  OFF_STATE_TTL_MS,
  canonicalRoot,
  parseTrustedRoots,
  normalizeTrustedRoots,
  resolveRepoRoot,
  createTrustedReposClient,
  defaultTrustedReposClient,
  isTrustedProjectRoot,
};
