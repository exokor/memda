'use strict';

// The PURE GitHub session-environment builders.
//
//   buildGithubSessionEnv({ baseEnv, selection, helperPath }) -> fresh env object
//   stripGithubSessionEnv(baseEnv)                            -> fresh env object
//
// buildGithubSessionEnv is the OWNER-side half: an already-resolved selection (the async launch
// planner resolved it; this module never reads a file, a database or a credential) is written into
// a NEW env object as three non-secret selectors plus exactly three process-scoped Git config
// entries. The Git entries are host-scoped (`credential.https://github.com.*`), so native Git
// reaches the owned helper for github.com and for no other host, and never a global helper.
//
//   GIT_CONFIG_KEY_<n>   = credential.https://github.com.helper
//   GIT_CONFIG_VALUE_<n> = ''                                  (reset any inherited helper list)
//   GIT_CONFIG_KEY_<n+1> = credential.https://github.com.helper
//   GIT_CONFIG_VALUE_<n+1> = !'<ABSOLUTE OWNED HELPER>'        (POSIX single-quoted)
//   GIT_CONFIG_KEY_<n+2> = credential.https://github.com.username
//   GIT_CONFIG_VALUE_<n+2> = <selected login>
//   GIT_CONFIG_COUNT = n+3
//
// stripGithubSessionEnv is the NON-OWNER half: every managed selector, the legacy
// GIT_CONFIG_PARAMETERS transport and the host-scoped helper/username entries are removed and the
// retained entries re-indexed densely; a malformed indexed environment is cleared entirely rather
// than forwarded. Neither function emits, reads or copies a credential, and neither mutates its
// input (the caller's object is never written to).
//
// Transport validation preserves a VALID inherited entry exactly: an embedded LF/CR is a legal Git
// config value (`git config --get` prints it back verbatim), so only NUL, a non-string and an
// over-long value are refused. A key that merely LOOKS like transport (`GIT_CONFIG_KEY_bad`,
// `GIT_CONFIG_VALUE_-1`) is not ignorable: an unparseable indexed environment is never forwarded.

const path = require('node:path');
const { githubError } = require('./github-account-selection');

const GITHUB_HOST = 'github.com';

const ACCOUNT_ID_ENV = 'MEMDA_GITHUB_ACCOUNT_ID';
const MACHINE_ID_ENV = 'MEMDA_GITHUB_OWNER_MACHINE_ID';
const REVISION_ENV = 'MEMDA_GITHUB_BINDING_REVISION';
const SELECTOR_PREFIX = 'MEMDA_GITHUB_';

const CONFIG_COUNT_KEY = 'GIT_CONFIG_COUNT';
const CONFIG_KEY_PREFIX = 'GIT_CONFIG_KEY_';
const CONFIG_VALUE_PREFIX = 'GIT_CONFIG_VALUE_';
const CONFIG_KEY_RE = /^GIT_CONFIG_KEY_(\d+)$/;
const CONFIG_VALUE_RE = /^GIT_CONFIG_VALUE_(\d+)$/;
const CONFIG_PARAMETERS_KEY = 'GIT_CONFIG_PARAMETERS';

// A bounded count keeps a hostile/huge inherited environment from being copied through, and bounds
// the re-index loop below. Git itself writes the canonical decimal form (`0` or no leading zero).
const MAX_CONFIG_COUNT = 1024;
const CANONICAL_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;
const MAX_CONFIG_KEY_LENGTH = 1024;
const MAX_CONFIG_VALUE_LENGTH = 8192;
const MAX_MACHINE_ID_LENGTH = 200;

const CREDENTIAL_HELPER_KEY = `credential.https://${GITHUB_HOST}.helper`;
const CREDENTIAL_USERNAME_KEY = `credential.https://${GITHUB_HOST}.username`;
// The host-scoped keys this feature owns. Git resolves config names case-insensitively for the
// section and the variable, so the match is case-insensitive on the whole key.
const SCOPED_KEY_RE = /^credential\.https:\/\/github\.com\.(?:helper|username)$/i;

// A canonical (lower-case, hyphenated) UUID. Account ids are minted by the metadata writer with
// crypto.randomUUID(); anything else is not an id this app ever produced.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A GitHub login (the same shape the selector/normalizer accept): alphanumerics and inner hyphens.
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/** POSIX single-quote a value: every embedded `'` becomes `'\''`, so sh sees the exact bytes. */
function posixSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** No NUL, no CR, no LF: a value that cannot split, terminate or smuggle a second env record. */
function isSafeEnvText(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !/[\0\r\n]/.test(value);
}

function isCanonicalAccountId(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isSafeLogin(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 39 && LOGIN_RE.test(value);
}

function isSafeAbsolutePath(value) {
  return isSafeEnvText(value, MAX_CONFIG_VALUE_LENGTH) && path.isAbsolute(value);
}

function isEnvObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read the process-scoped Git config transport (`GIT_CONFIG_COUNT` + `GIT_CONFIG_KEY_i` /
 * `GIT_CONFIG_VALUE_i`) out of an env object.
 *
 * Returns the entries in index order, or throws the fixed `github_config_conflict` error when the
 * environment is not a valid, contiguous, canonically-indexed transport. An unknown/malformed
 * owner environment FAILS rather than being discarded: forwarding a half-understood Git config
 * could hand a credential to the wrong host.
 */
function readIndexedConfig(env) {
  const slots = new Map();
  for (const name of Object.keys(env)) {
    const keyMatch = CONFIG_KEY_RE.exec(name);
    const valueMatch = keyMatch ? null : CONFIG_VALUE_RE.exec(name);
    if (!keyMatch && !valueMatch) {
      // A stray `GIT_CONFIG_KEY_bad` / `GIT_CONFIG_VALUE_-1` is not the transport Git writes, and it
      // is not ignorable either: a half-understood indexed environment is refused, never forwarded.
      if (name.startsWith(CONFIG_KEY_PREFIX) || name.startsWith(CONFIG_VALUE_PREFIX)) {
        throw githubError('github_config_conflict');
      }
      continue;
    }
    const digits = keyMatch ? keyMatch[1] : valueMatch[1];
    const index = Number(digits);
    // `GIT_CONFIG_KEY_007` is not the transport Git writes; refuse rather than alias two names.
    if (!Number.isSafeInteger(index) || index > MAX_CONFIG_COUNT || String(index) !== digits) {
      throw githubError('github_config_conflict');
    }
    const value = env[name];
    // An embedded LF/CR is a legal Git config value and must be preserved exactly; only NUL (which
    // cannot survive an env record), a non-string and an over-long value are refused.
    if (typeof value !== 'string' || value.length > MAX_CONFIG_VALUE_LENGTH || value.includes('\0')) {
      throw githubError('github_config_conflict');
    }
    const slot = slots.get(index) || {};
    slot[keyMatch ? 'key' : 'value'] = value;
    slots.set(index, slot);
  }

  const rawCount = env[CONFIG_COUNT_KEY];
  let count = 0;
  if (rawCount !== undefined) {
    if (typeof rawCount !== 'string' || !CANONICAL_DECIMAL_RE.test(rawCount)) throw githubError('github_config_conflict');
    count = Number(rawCount);
    if (!Number.isSafeInteger(count) || count > MAX_CONFIG_COUNT) throw githubError('github_config_conflict');
  }
  // Count absent means zero, so a stray indexed key with no count is exactly an inconsistency.
  if (slots.size !== count) throw githubError('github_config_conflict');

  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const slot = slots.get(index);
    if (!slot
      || typeof slot.key !== 'string' || slot.key.length === 0 || slot.key.length > MAX_CONFIG_KEY_LENGTH
      || /[\0\r\n=]/.test(slot.key)
      || typeof slot.value !== 'string') {
      throw githubError('github_config_conflict');
    }
    entries.push({ key: slot.key, value: slot.value });
  }
  return entries;
}

/**
 * Build the session environment for ONE resolved selection.
 *
 * A `null`/absent selection is the zero-account path: the caller's env is copied and returned
 * byte-equivalently -- no cleanup, no PATH change, no selector, nothing invented.
 *
 * A selection must be complete and well-formed (`{ accountId, machineId, revision, login }`);
 * anything else is a fixed `invalid_argument` failure that never echoes the offending value.
 */
function buildGithubSessionEnv({ baseEnv = {}, selection = null, helperPath = null } = {}) {
  if (!isEnvObject(baseEnv)) throw githubError('invalid_argument');
  const next = { ...baseEnv };
  if (selection == null) return next;
  if (!isEnvObject(selection)) throw githubError('invalid_argument');

  if (!isCanonicalAccountId(selection.accountId)) throw githubError('invalid_argument');
  if (!isSafeEnvText(selection.machineId, MAX_MACHINE_ID_LENGTH)) throw githubError('invalid_argument');
  if (!isSafeLogin(selection.login)) throw githubError('invalid_argument');
  if (!Number.isSafeInteger(selection.revision) || selection.revision < 0) throw githubError('invalid_argument');
  if (!isSafeAbsolutePath(helperPath)) throw githubError('invalid_argument');

  // Throws github_config_conflict on a malformed inherited transport (never discarded).
  const entries = readIndexedConfig(next);
  const base = entries.length;
  // The three owned entries must still fit inside the bound this module declares; refuse BEFORE
  // anything is written, so a refused build publishes no partial copy.
  if (base + 3 > MAX_CONFIG_COUNT) throw githubError('github_config_conflict');
  next[`GIT_CONFIG_KEY_${base}`] = CREDENTIAL_HELPER_KEY;
  next[`GIT_CONFIG_VALUE_${base}`] = '';
  next[`GIT_CONFIG_KEY_${base + 1}`] = CREDENTIAL_HELPER_KEY;
  next[`GIT_CONFIG_VALUE_${base + 1}`] = `!${posixSingleQuote(helperPath)}`;
  next[`GIT_CONFIG_KEY_${base + 2}`] = CREDENTIAL_USERNAME_KEY;
  next[`GIT_CONFIG_VALUE_${base + 2}`] = selection.login;
  next[CONFIG_COUNT_KEY] = String(base + 3);

  // The three non-secret selectors. No token is fetched, copied or invented here.
  next[ACCOUNT_ID_ENV] = selection.accountId;
  next[MACHINE_ID_ENV] = selection.machineId;
  next[REVISION_ENV] = String(selection.revision);
  next.GIT_TERMINAL_PROMPT = '0';
  return next;
}

/**
 * Strip every managed GitHub selector and the host-scoped Git config entries from a copy of
 * `baseEnv`. Used by the non-owner sandbox path so a child can neither see the binding nor reach
 * the owned helper.
 *
 *   - every `MEMDA_GITHUB_*` selector is deleted;
 *   - `GIT_CONFIG_PARAMETERS` (the legacy transport) is deleted;
 *   - indexed entries whose key is a github.com `helper`/`username` key are removed and the
 *     survivors are re-indexed densely, preserving their order and values exactly;
 *   - a malformed indexed environment clears ALL keys carrying either indexed-transport prefix and
 *     the count -- and nothing else, so a stray `GIT_CONFIG_KEY_bad` cannot survive the strip.
 */
function stripGithubSessionEnv(baseEnv = {}) {
  if (!isEnvObject(baseEnv)) throw githubError('invalid_argument');
  const next = { ...baseEnv };

  for (const name of Object.keys(next)) {
    if (name.startsWith(SELECTOR_PREFIX)) delete next[name];
  }
  delete next[CONFIG_PARAMETERS_KEY];

  let entries = null;
  try {
    entries = readIndexedConfig(next);
  } catch {
    // A malformed indexed environment is never forwarded: drop the whole transport below.
    entries = null;
  }

  for (const name of Object.keys(next)) {
    if (name.startsWith(CONFIG_KEY_PREFIX) || name.startsWith(CONFIG_VALUE_PREFIX)) delete next[name];
  }
  delete next[CONFIG_COUNT_KEY];

  if (entries === null) return next;
  const kept = entries.filter((entry) => !SCOPED_KEY_RE.test(entry.key));
  kept.forEach((entry, index) => {
    next[`GIT_CONFIG_KEY_${index}`] = entry.key;
    next[`GIT_CONFIG_VALUE_${index}`] = entry.value;
  });
  if (kept.length > 0) next[CONFIG_COUNT_KEY] = String(kept.length);
  return next;
}

module.exports = {
  ACCOUNT_ID_ENV,
  MACHINE_ID_ENV,
  REVISION_ENV,
  SELECTOR_PREFIX,
  CONFIG_COUNT_KEY,
  CONFIG_PARAMETERS_KEY,
  CREDENTIAL_HELPER_KEY,
  CREDENTIAL_USERNAME_KEY,
  MAX_CONFIG_COUNT,
  GITHUB_HOST,
  posixSingleQuote,
  buildGithubSessionEnv,
  stripGithubSessionEnv,
};
