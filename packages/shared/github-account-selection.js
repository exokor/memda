'use strict';

// The PURE GitHub account selector, the strict GitHub remote normalizer, and the
// shared structured-error + provider-env-scrub vocabulary.
//
// No filesystem, no environment mutation, no credentials, no module-import I/O.
//
// The session-env builders (buildGithubSessionEnv / stripGithubSessionEnv) are
// deliberately NOT here: a session env must preserve an
// inherited explicit GH_TOKEN/GITHUB_TOKEN (attributed as an override) rather than
// delete it. Only the selector, the normalizer, the error codes and the scrub
// constants the native boundary needs live in this module.

const GITHUB_HOST = 'github.com';

// Every failure in this feature is a structured error: a stable machine code plus a
// FIXED message. Nothing interpolates caller input, a path, a token or raw child output.
const ERROR_MESSAGES = Object.freeze({
  account_required: 'No GitHub account is selected.',
  account_unknown: 'The selected GitHub account is unknown.',
  account_disabled: 'The selected GitHub account is disabled.',
  account_machine_mismatch: 'The selected GitHub account belongs to another machine.',
  revision_conflict: 'The GitHub metadata changed; reload and retry.',
  cli_missing: 'No native GitHub CLI was found.',
  cli_unqualified: 'The configured GitHub CLI is not usable.',
  credential_unavailable: 'The GitHub credential is unavailable.',
  reconnect_required: 'Reconnect the GitHub account.',
  github_config_conflict: 'The GitHub configuration conflicts with the selected account.',
  network_unavailable: 'The GitHub API is unavailable.',
  environment_override: 'An environment override is in effect.',
  repo_forbidden: 'The repository is not accessible to this account.',
  account_mismatch: 'The GitHub identity does not match the selected account.',
  scope_required: 'Additional authorization is required.',
  login_interrupted: 'The login was interrupted.',
  login_expired: 'The login expired.',
  presentation_unavailable: 'The login presentation is unavailable.',
  context_unavailable: 'Session context is unavailable.',
  invalid_argument: 'The request is malformed.',
});

const GITHUB_ERROR_CODES = Object.freeze(Object.keys(ERROR_MESSAGES));

// Codes a lower layer may surface unchanged across a child-process boundary. Every other
// field of a caught error -- message, stdout, stderr, stack, arbitrary properties -- is
// discarded and the error is rebuilt, so a raw token can never ride out on one.
// `reconnect_required` / `repo_forbidden` are produced by the native child-error mapping
// (401 and 403/404) and must survive that rebuild; they are still rebuilt from the code
// alone, so no field of the original error travels with them.
const GITHUB_ERROR_PASSTHROUGH = Object.freeze([
  'account_unknown',
  'account_disabled',
  'account_machine_mismatch',
  'revision_conflict',
  'cli_missing',
  'cli_unqualified',
  'credential_unavailable',
  'reconnect_required',
  'repo_forbidden',
  'github_config_conflict',
  'invalid_argument',
]);

// Env keys the provider scrubs before a credential lookup and before a managed API child.
const GITHUB_TOKEN_ENV_KEYS = Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']);
const GITHUB_DEBUG_ENV_KEYS = Object.freeze(['GH_DEBUG', 'DEBUG']);

/**
 * Build a structured error: stable `code`, fixed `message`, and only safe extra fields.
 * Never carries a path, a token, a raw file body or raw child output.
 */
function githubError(code, extra) {
  const known = Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code);
  const error = new Error(known ? ERROR_MESSAGES[code] : ERROR_MESSAGES.invalid_argument);
  error.name = 'GithubError';
  error.code = known ? code : 'invalid_argument';
  if (extra && typeof extra === 'object') {
    if (typeof extra.machineId === 'string') error.machineId = extra.machineId;
    if (Number.isInteger(extra.revision)) error.revision = extra.revision;
    if (typeof extra.hint === 'string') error.hint = extra.hint;
    // The swallowed cause stays reachable in-process (ES2022 Error.cause) but is NEVER enumerable:
    // its message may carry a path or a token, and no diagnostic payload, DB row or wire frame may
    // ever see it. Only its TYPE travels as an enumerable field, bounded to a token-shaped string.
    if (extra.cause !== undefined) {
      Object.defineProperty(error, 'cause', {
        value: extra.cause, enumerable: false, configurable: true, writable: true,
      });
    }
    if (typeof extra.causeType === 'string') error.causeType = extra.causeType.slice(0, 64);
  }
  return error;
}

/**
 * Rebuild a fresh structured error from a caught one: allowlisted code only, every other
 * field and the whole original message discarded. Falls back to `fallback`.
 */
function redactGithubError(error, fallback = 'network_unavailable') {
  const code = error && typeof error.code === 'string' && GITHUB_ERROR_PASSTHROUGH.includes(error.code)
    ? error.code
    : fallback;
  return githubError(code);
}

function safeError(code, extra) {
  return { error: { code: githubError(code, extra).code, message: ERROR_MESSAGES[code] || ERROR_MESSAGES.invalid_argument } };
}

// --- strict GitHub remote normalization ------------------------------------

// The owner is a GitHub login: alphanumerics and single hyphens, never a leading or
// trailing hyphen (GitHub logins are case-insensitive and at most 39 characters).
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
// A repository name may carry dots/underscores/dashes, but is never `.`, `..` or a slash.
// A name like `.github` or a trailing-punctuation name (`repo.`, `repo-`) is legitimate and
// must not be rejected -- prototype safety comes from `Object.defineProperty` at the store,
// never from refusing a canonical key whose repo segment happens to be `constructor`.
const REPO_RE = /^[A-Za-z0-9._-]+$/;
const ALLOWED_PORTS = new Set(['22', '443']);

/** Validate one owner/repo pair and render the canonical key, or '' when either is unusable. */
function canonicalGithubKey(owner, repo) {
  if (typeof owner !== 'string' || owner.length === 0 || owner.length > 39 || !OWNER_RE.test(owner)) return '';
  if (typeof repo !== 'string' || repo.length === 0 || repo.length > 100 || repo === '.' || repo === '..'
    || !REPO_RE.test(repo)) return '';
  return `${GITHUB_HOST}/${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

/**
 * Normalize ONE GitHub remote to the case-stable key `github.com/owner/repo`.
 *
 * Accepts only GitHub.com over HTTPS or SSH (scheme, ssh:// or the scp form). Rejects --
 * by returning '' -- a non-GitHub host, embedded credentials, a query/fragment, a port
 * that is not GitHub's, a malformed segment, traversal and prototype-unsafe names. Pure
 * and total: never throws. Callers treat '' as "not a GitHub repository".
 */
function normalizeGitRemote(url) {
  if (url == null) return '';
  let raw;
  try {
    raw = String(url).trim();
  } catch {
    return '';
  }
  if (!raw || /\s/.test(raw) || /[?#]/.test(raw)) return '';

  // The already-canonical stored key round-trips, so normalization is idempotent.
  const bare = raw.match(/^github\.com\/([^/]+)\/([^/]+)$/i);
  if (bare) return canonicalGithubKey(bare[1], bare[2]);

  let host;
  let pathPart;
  const scheme = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/);
  if (scheme) {
    const protocol = scheme[1].toLowerCase();
    if (protocol !== 'https' && protocol !== 'ssh') return '';
    let rest = scheme[2];
    const at = rest.lastIndexOf('@');
    if (at >= 0) {
      const userinfo = rest.slice(0, at);
      // https://user:pass@ or https://token@ are embedded credentials; ssh may carry git@.
      if (protocol === 'https') return '';
      if (userinfo !== 'git') return '';
      rest = rest.slice(at + 1);
    }
    const slash = rest.indexOf('/');
    if (slash <= 0) return '';
    host = rest.slice(0, slash);
    pathPart = rest.slice(slash + 1);
    if (host.includes(':')) {
      const portMatch = /^(.*):(\d+)$/.exec(host);
      if (!portMatch || !ALLOWED_PORTS.has(portMatch[2])) return '';
      host = portMatch[1];
    }
  } else {
    // scp-like `[user@]host:path`; only the conventional `git@` user is accepted.
    const scp = raw.match(/^(?:([^/@\s]+)@)?([^/:\s@]+):([^\s\\]+)$/);
    if (!scp) return '';
    if (scp[1] !== undefined && scp[1] !== 'git') return '';
    host = scp[2];
    pathPart = scp[3];
  }

  if (String(host).toLowerCase() !== GITHUB_HOST) return '';

  const cleaned = pathPart
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const segments = cleaned.split('/');
  if (segments.length !== 2) return '';
  // GitHub is case-insensitive on both host and path, so the key is fully lowercase and stable.
  return canonicalGithubKey(segments[0], segments[1]);
}

/**
 * Pure account selection. Precedence: session explicit > project > machine > sole
 * enabled account. A stale explicit/project/machine reference is an ERROR, never a
 * silent fallback -- the consumer must never touch a different account than it named.
 *
 * @returns {{accountId: string, revision: (number|null), source: string}
 *          | null                       // zero usable accounts and no binding
 *          | {error: {code: string, message: string}}}
 */
function selectGithubAccount({ machineId, explicitAccountId = null, projectKey = '', accounts, bindings, revision = null } = {}) {
  const list = Array.isArray(accounts) ? accounts : [];
  const binds = bindings && typeof bindings === 'object' ? bindings : {};
  const projects = binds.projects && typeof binds.projects === 'object' ? binds.projects : {};
  const byId = new Map();
  for (const account of list) {
    if (account && typeof account.accountId === 'string') byId.set(account.accountId, account);
  }

  const resolve = (accountId, source) => {
    if (typeof accountId !== 'string' || accountId === '') return null;
    const account = byId.get(accountId);
    if (!account) return safeError('account_unknown');
    // An account stamped with a machine must belong to the requested one. An unstamped
    // record is treated as this machine's (the metadata file is per-machine).
    if (typeof account.machineId === 'string' && machineId != null && account.machineId !== machineId) {
      return safeError('account_machine_mismatch');
    }
    if (account.enabled === false) return safeError('account_disabled');
    return { accountId: account.accountId, revision: Number.isInteger(revision) ? revision : null, source };
  };

  const explicit = resolve(explicitAccountId, 'session');
  if (explicit) return explicit;

  const projectRef = typeof projectKey === 'string' && projectKey !== ''
    ? (Object.prototype.hasOwnProperty.call(projects, projectKey) ? projects[projectKey] : undefined)
    : undefined;
  const project = resolve(projectRef, 'project');
  if (project) return project;

  const machine = resolve(binds.machine, 'machine');
  if (machine) return machine;

  const sole = list.filter((account) => account && account.enabled !== false
    && (typeof account.machineId !== 'string' || machineId == null || account.machineId === machineId));
  if (sole.length === 0) return null;
  if (sole.length === 1) return { accountId: sole[0].accountId, revision: Number.isInteger(revision) ? revision : null, source: 'sole' };
  return safeError('account_required');
}

module.exports = {
  GITHUB_HOST,
  GITHUB_ERROR_CODES,
  GITHUB_ERROR_PASSTHROUGH,
  GITHUB_TOKEN_ENV_KEYS,
  GITHUB_DEBUG_ENV_KEYS,
  ERROR_MESSAGES,
  githubError,
  redactGithubError,
  normalizeGitRemote,
  selectGithubAccount,
};
