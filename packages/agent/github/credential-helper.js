'use strict';

// The Git credential helper the owned `ctm-gh-credential` wrapper execs.
//
// Git invokes it as `<wrapper> get|store|erase` and speaks the credential protocol on stdin/stdout:
//
//   in:   protocol=https / host=github.com / optional username=<login>, then a blank line
//   out:  username=<login> / password=<token> / blank line      (get, github.com only)
//
// It is the ONLY place a git transport token is materialised out of the native boundary, and it
// materialises it for exactly one destination: `protocol=https` plus `host=github.com` plus (when
// Git supplies one) the selected public login. Any other host or protocol gets an EMPTY response
// and not one provider call.
//
// The binding is NOT trusted from the environment: the helper requires the three explicit
// selectors, then reads the ACTUAL locally minted machine identity from the runtime and refuses
// unless it agrees (`account_machine_mismatch`). There is no default/project/machine/sole-account
// fallback here -- an unbound helper cannot reach any credential.
//
// store/erase are no-ops: this app keeps its own metadata and must never mutate or delete a native
// profile on Git's behalf.

const { githubError, GITHUB_HOST } = require('@memda/shared/github-account-selection');
const { ACCOUNT_ID_ENV, MACHINE_ID_ENV, REVISION_ENV } = require('@memda/shared/github-session-env');

const SUPPORTED_VERBS = Object.freeze(['get', 'store', 'erase']);
const MAX_INPUT_LENGTH = 8192;
const MAX_FIELDS = 32;
// Fields whose duplicate occurrence would let two readers disagree about the destination.
const SENSITIVE_FIELDS = Object.freeze(['protocol', 'host', 'username']);
const FIELD_NAME_RE = /^[A-Za-z0-9_[\].-]+$/;
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CANONICAL_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;

/**
 * Parse the credential protocol input: bounded single-line `name=value` records up to the blank
 * terminator, with no duplicate sensitive field and no smuggled line break.
 */
function parseCredentialInput(raw) {
  if (typeof raw !== 'string') throw githubError('invalid_argument');
  if (raw.length > MAX_INPUT_LENGTH || raw.includes('\0') || raw.includes('\r')) throw githubError('invalid_argument');
  const fields = new Map();
  let seen = 0;
  for (const line of raw.split('\n')) {
    if (line === '') break;
    seen += 1;
    if (seen > MAX_FIELDS) throw githubError('invalid_argument');
    const equals = line.indexOf('=');
    if (equals <= 0) throw githubError('invalid_argument');
    const name = line.slice(0, equals);
    if (!FIELD_NAME_RE.test(name)) throw githubError('invalid_argument');
    const key = name.toLowerCase();
    const value = line.slice(equals + 1);
    if (SENSITIVE_FIELDS.includes(key) && fields.has(key)) throw githubError('invalid_argument');
    if (!fields.has(key)) fields.set(key, value);
  }
  return fields;
}

/** The host a credential request names, lower-cased, with only GitHub's default port accepted. */
function credentialHost(value) {
  if (typeof value !== 'string' || value === '') return null;
  const match = /^([^:/]+)(?::([0-9]+))?$/.exec(value.toLowerCase());
  if (!match) return null;
  if (match[2] !== undefined && match[2] !== '443') return null;
  return match[1];
}

function isSafeSelector(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && !/[\0\r\n]/.test(value);
}

/**
 * A binding revision is the canonical decimal of a NON-NEGATIVE SAFE integer: no leading zero, no
 * sign, no fraction, and nothing past 2^53-1. A longer digit string is refused rather than rounded
 * (`Number('9007199254740993')` is not that number, and `Number('1e999')`-style input is refused by
 * the decimal form itself) -- the same shape the session builder mints with `String(revision)`.
 */
function isCanonicalRevision(value) {
  if (typeof value !== 'string' || !CANONICAL_DECIMAL_RE.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && String(parsed) === value;
}

/** A protocol field may not contain a line break or NUL: the response is line-oriented. */
function assertProtocolSafe(value) {
  if (typeof value !== 'string' || value === '' || /[\0\r\n]/.test(value)) throw githubError('credential_unavailable');
}

function readSelector(env, key, validate) {
  const value = env ? env[key] : undefined;
  if (value === undefined || value === null || value === '') throw githubError('account_required');
  if (!validate(value)) throw githubError('account_required');
  return value;
}

function defaultGetProvider(env) {
  // Lazy: a process that injects its own provider never loads the store/native graph.
  return require('./runtime').getGithubProvider({ env });
}

function defaultReadLocalMachineId(env) {
  return require('./runtime').readLocalMachineId(env);
}

/**
 * Run ONE credential-protocol exchange.
 *
 * @returns {Promise<string>} the protocol response ('' when no credential is offered)
 * @throws {Error} a structured GithubError (fixed `code` + fixed message) on any refusal
 */
async function runCredentialHelper({
  verb,
  input = '',
  env = process.env,
  provider = null,
  getProvider = null,
  readLocalMachineId = null,
} = {}) {
  if (typeof verb !== 'string' || !SUPPORTED_VERBS.includes(verb)) throw githubError('invalid_argument');
  const fields = parseCredentialInput(input);

  // store/erase never read a selector, a profile or the metadata: Git must not be able to make this
  // app keep or delete a credential it did not hand out.
  if (verb !== 'get') return '';

  const protocol = fields.get('protocol');
  const host = fields.get('host');
  if (typeof protocol !== 'string' || protocol === '' || typeof host !== 'string' || host === '') {
    throw githubError('invalid_argument');
  }
  // Foreign destination: an empty answer, and no provider call at all.
  if (protocol.toLowerCase() !== 'https') return '';
  if (credentialHost(host) !== GITHUB_HOST) return '';

  // An explicit binding is REQUIRED. A partial or malformed one is a refusal, never a fallback.
  const accountId = readSelector(env, ACCOUNT_ID_ENV, (value) => CANONICAL_UUID_RE.test(value));
  const machineId = readSelector(env, MACHINE_ID_ENV, (value) => isSafeSelector(value, 200));
  const revision = readSelector(env, REVISION_ENV, isCanonicalRevision);
  void revision; // the binding revision names the snapshot; it never authorises a different account

  // The env's claim is never trusted on its own: the locally MINTED identity must agree.
  const readIdentity = typeof readLocalMachineId === 'function' ? readLocalMachineId : defaultReadLocalMachineId;
  const local = await readIdentity(env);
  if (typeof local !== 'string' || local === '') {
    throw githubError('context_unavailable', { hint: 'machine_identity_missing' });
  }
  if (local !== machineId) throw githubError('account_machine_mismatch');

  const resolved = provider || await (typeof getProvider === 'function' ? getProvider({ env }) : defaultGetProvider(env));
  if (!resolved || !resolved.store || typeof resolved.store.getAccount !== 'function'
    || !resolved.native || typeof resolved.native.withGithubCredential !== 'function') {
    throw githubError('credential_unavailable');
  }

  const account = await resolved.store.getAccount(accountId);
  if (!account) throw githubError('account_unknown');
  if (account.enabled !== true) throw githubError('account_disabled');
  if (typeof account.machineId === 'string' && account.machineId !== machineId) {
    throw githubError('account_machine_mismatch');
  }
  const login = typeof account.login === 'string' ? account.login : '';
  if (login === '' || /[\0\r\n=]/.test(login)) throw githubError('account_mismatch');

  // Git may echo the configured username back at us; it must name THIS account, or no credential.
  const requested = fields.get('username');
  if (typeof requested === 'string' && requested !== '' && requested.toLowerCase() !== login.toLowerCase()) return '';

  // The ONE place a token is materialised, and the only thing that leaves here is the protocol text.
  return resolved.native.withGithubCredential({ accountId, operation: 'git' }, (token) => {
    assertProtocolSafe(login);
    assertProtocolSafe(token);
    return `username=${login}\npassword=${token}\n\n`;
  });
}

function writeLine(stream, text) {
  if (stream && typeof stream.write === 'function') stream.write(`${text}\n`);
}

function readStream(stream) {
  if (!stream || typeof stream.on !== 'function') return Promise.resolve('');
  return new Promise((resolve, reject) => {
    let data = '';
    let settled = false;
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      if (settled) return;
      data += chunk;
      if (data.length > MAX_INPUT_LENGTH) {
        settled = true;
        if (typeof stream.destroy === 'function') stream.destroy();
        reject(githubError('invalid_argument'));
      }
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(data);
    });
    stream.on('error', () => {
      if (settled) return;
      settled = true;
      reject(githubError('invalid_argument'));
    });
  });
}

/**
 * The process boundary an executable wrapper calls. Returns the exit code; it never calls
 * `process.exit`, so it stays usable as a library.
 *
 * On failure stdout is empty and stderr carries the FIXED code and message only -- never a raw
 * error, a raw message, a path or a fragment of child output.
 */
async function main({
  argv = process.argv.slice(2),
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
  provider = null,
  getProvider = null,
  readLocalMachineId = null,
  input = null,
} = {}) {
  try {
    if (!Array.isArray(argv) || argv.length !== 1 || typeof argv[0] !== 'string') throw githubError('invalid_argument');
    const raw = input == null ? await readStream(stdin) : String(input);
    const response = await runCredentialHelper({
      verb: argv[0], input: raw, env, provider, getProvider, readLocalMachineId,
    });
    if (response && typeof stdout.write === 'function') stdout.write(response);
    return 0;
  } catch (error) {
    // Rebuild from the code alone: an unexpected error's own message/stdout/stderr never surface.
    const safe = githubError(error && typeof error.code === 'string' ? error.code : 'invalid_argument');
    writeLine(stderr, `${safe.code}: ${safe.message}`);
    return 1;
  }
}

if (require.main === module) {
  main({}).then((code) => { process.exitCode = code; });
}

module.exports = {
  SUPPORTED_VERBS,
  runCredentialHelper,
  parseCredentialInput,
  credentialHost,
  main,
};
