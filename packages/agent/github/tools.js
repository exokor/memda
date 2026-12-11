'use strict';

// The THREE read-only GitHub tools — the normal agent
// surface for "read something from GitHub with an account this machine already connected".
//
// WHY HERE. The tool DECLARATIONS (MCP names + annotations + output schemas) live in
// lib/github-mcp-tools.js so the frozen contract files keep ONE thin row per family; the BEHAVIOUR
// lives here, beside the native boundary it drives, and the MCP lane and the chat lane both call
// this ONE factory — no second credential path and no duplicated selection logic.
//
// IDENTITY IS TRUSTED CONTEXT, NEVER AN ARGUMENT THE MODEL INVENTED. A caller identity comes from
// the transport context (context.parentAgentSessionId / context.ctmSessionId) or from the
// proxy-injected `parent_agent_session_id` (worker-mcp-routing.js GITHUB_CALLER_TOOLS overwrites or
// STRIPS it, exactly like the memory tools). The stale daemon process env (CTM_SESSION_ID /
// CODEX_THREAD_ID) is NEVER read as a caller identity, and neither is ctx.sessionId — that is
// usually a Memda conversation id, not a CTM identity.
//
// With a caller, CTM's session binding is asked FIRST — before any local default and before any
// credential — and it decides the default account. The answer is parsed STRICTLY: a CTM that cannot
// answer (unreachable, unreadable, an auth/availability refusal) or answers something malformed (no
// `ctmSessionId`, no `accountId` property, a non-UUID account, a bad revision, an unknown source, or
// a PARTIAL null) is `context_unavailable`; a typed refusal about the account itself keeps its own
// code; an unknown or unresolved caller — and CTM's ONE canonical no-account tuple, `{ …
// accountId: null, source: null, revision: null }` — is `account_required`. NEVER a silent
// machine/project/sole fallback. An explicit `account_id` may
// only narrow that choice to ANOTHER already-enabled local connection (and only after the bound
// account itself validated): it is a selection, never an authority, a machine relocation or a token.
// A client with NO caller context at all (an independently authenticated non-CTM client, or the chat
// lane, whose adapter strips every model-supplied identity) may still use the local machine default
// or an explicit local account, decided by the pure selector.
//
// NO IMPORT-TIME I/O: nothing here resolves the provider, reads metadata, qualifies a `gh` binary,
// looks up a credential or touches the network until a tool call needs it.

const {
  ERROR_MESSAGES,
  githubError,
  redactGithubError,
  selectGithubAccount,
} = require('@memda/shared/github-account-selection');
const { RESOURCE_KINDS, SEARCH_KINDS } = require('./native');
// The store's own fixed vocabulary for the two fields a caller sees as "status": the shared outcome
// projection (a hand-edited or hostile metadata string can never be echoed as a status) and, below,
// its literal enums. `require` here is a sibling module in the same layer, not an I/O at load.
const { publicApiOutcome } = require('./accounts');

const TOOL_NAMES = Object.freeze(['memda_github_accounts', 'memda_github_read', 'memda_github_search']);

// Both spellings reach the SAME behaviour: the MCP names the proxy injects identity for, and the
// chat local twins local-tools.js exposes to the assistant.
const ACTIONS = Object.freeze({
  memda_github_accounts: 'accounts', github_accounts: 'accounts',
  memda_github_read: 'read', github_read: 'read',
  memda_github_search: 'search', github_search: 'search',
});

const BINDING_TIMEOUT_MS = 6000;
const MAX_CALLER_ID = 160;
const MAX_ID = 200;
const MAX_SESSION_ID = 200;
const MAX_SEGMENT = 100;
const MAX_PATH = 4096;
const MAX_REF = 255;
const MAX_QUERY = 4096;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;
// A GitHub owner/repo SEGMENT: the same shape the native boundary accepts (native re-validates and
// owns every endpoint byte). This module never builds a URL or an API path.
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
// The four selection sources CTM may report, mirrored from the route contract.
const SOURCES = Object.freeze(['session', 'project', 'machine', 'sole']);
// A canonical, lower-case UUID — the shape the store mints for an account id (`crypto.randomUUID()`)
// and the only shape a caller may name as an explicit selection.
const ACCOUNT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// A canonical ISO-8601 UTC timestamp, the only shape a stored timestamp may be published as.
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// A GitHub login, as GitHub itself defines it (alphanumerics and single hyphens, ≤ 39). The store
// only requires "a non-empty string", so this projection is what keeps arbitrary file text out of a
// published field.
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const STORAGE_VALUES = Object.freeze(['keyring', 'file', 'unknown']);
const PROFILE_SOURCES = Object.freeze(['managed', 'native']);
// A CTM refusal that means "this machine could not be asked, or cannot be trusted to answer": an
// auth refusal and every availability/transport-class code -> `context_unavailable`. The caller is
// refused outright; a local default is never substituted for a context we could not prove.
const CONTEXT_REFUSAL_CODES = Object.freeze([
  'unauthorized', 'forbidden', 'unauthenticated', 'caller_unauthenticated',
  'auth_failed', 'invalid_token', 'token_invalid', 'bearer_invalid', 'ctm_api_unavailable',
  'service_unavailable', 'unavailable', 'upstream_unavailable', 'network_unavailable', 'timeout',
  'bad_gateway', 'gateway_timeout', 'internal_error', 'upstream_error', 'degraded',
]);
// A CTM refusal that is ITSELF a fixed, publishable answer about the account: it is relayed as
// itself (never re-labelled as a context failure, and never as "no account"). Every other typed
// refusal — an unknown/unresolved caller, an unbound session, `account_required` — means "no account
// is selected" for this caller.
const ACCOUNT_REFUSAL_CODES = Object.freeze([
  'account_machine_mismatch', 'account_unknown', 'account_disabled', 'github_config_conflict',
]);
// A failure whose cause is a HOST capability gap rather than a resource/scope refusal: these map
// onto the registered github capability. A resource/scope failure (403, unknown repo) stays a
// resource error and never invalidates the account's global API identity.
const HOST_CAPABILITY_CODES = Object.freeze([
  'cli_missing', 'cli_unqualified', 'credential_unavailable', 'network_unavailable', 'context_unavailable',
]);

const READ_FIELDS = Object.freeze(['account_id', 'resource', 'owner', 'repo', 'number', 'path', 'ref', 'limit', 'parent_agent_session_id']);
const SEARCH_FIELDS = Object.freeze(['account_id', 'kind', 'query', 'limit', 'parent_agent_session_id']);
const ACCOUNTS_FIELDS = Object.freeze(['parent_agent_session_id']);
const EMPTY_BINDINGS = Object.freeze({ machine: null, projects: {} });

function _id(value, max = MAX_ID) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > max || CONTROL_RE.test(text)) return '';
  return text;
}

/**
 * The caller identity, in TRUSTED order: the transport context first, then the proxy-injected
 * argument (which, in the MCP lane, the stdio proxy overwrites or blanks; the chat lane's adapter
 * strips it outright — see lib/github-mcp-tools.js executeLocal).
 *
 * Only `undefined`/`null` mean "nothing supplied here, keep looking". ANY other present value must be
 * a bounded, control-free, non-empty string: a non-string, a blank/whitespace-only value, an
 * over-long id or one carrying control characters is a REFUSAL (`invalid: true`), never a quiet
 * continuation into the contextless local default — a malformed trusted identity must not be
 * askable-with by falling through.
 */
function callerIdentity(args = {}, context = {}) {
  const values = [
    context && context.parentAgentSessionId,
    context && context.ctmSessionId,
    args && args.parent_agent_session_id,
  ];
  for (const value of values) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return { caller: '', invalid: true };
    const text = value.trim();
    // A SUPPLIED blank/whitespace string is a malformed identity, not "no claim": the MCP proxy
    // writes the blank string to mark a caller it could NOT resolve, and that must be refused rather
    // than fall through to the contextless local default.
    if (!text) return { caller: '', invalid: true };
    if (text.length > MAX_CALLER_ID || CONTROL_RE.test(text)) return { caller: '', invalid: true };
    return { caller: text, invalid: false };
  }
  return { caller: '', invalid: false };
}

function _isoNow() {
  return new Date().toISOString();
}

// `checkedAt` is always an ISO string: a caller may inject a clock returning a Date (the repo's
// usual shape) or an ISO string, and a broken clock degrades to the real one rather than emitting
// "Invalid Date".
function _isoFrom(clock) {
  if (typeof clock !== 'function') return _isoNow;
  return () => {
    const value = clock();
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? _isoNow() : date.toISOString();
  };
}

function _codeOf(error, fallback) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code) ? code : fallback;
}

// The REFUSAL code of a CTM answer, in the order the transport can carry it: the nested HTTP error
// object the CTM routes answer with (`{ error: { code, message } }`), then a top-level `error`
// string, `code` or `reason`. Anything that is not a bounded, control-free string is treated as "no
// code at all", which sends the answer down the strict binding-shape path below.
function _refusalCode(raw) {
  const nested = raw.error;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const code = _id(nested.code, 64);
    if (code) return code;
  }
  return _id(typeof raw.error === 'string' ? raw.error : '', 64)
    || _id(raw.code, 64)
    || _id(raw.reason, 64);
}

// Every failure this module REPORTS is structured ({ok:false, error:{code,message}} built from a
// FIXED vocabulary). A raw error message, child stdout/stderr, a path, an environment value or a
// token can never ride out on one.
//
// The envelope is built HERE from the shared module's public pieces (`githubError` normalizes an
// unknown code to `invalid_argument`, `ERROR_MESSAGES` supplies the fixed message) — the shared
// module intentionally exports no `safeError` helper, and this module must not invent one there.
// A hostile or unknown code therefore collapses to a fixed pair instead of an undefined lookup.
function _failureFrom(code) {
  const error = githubError(code);
  const out = { ok: false, error: { code: error.code, message: ERROR_MESSAGES[error.code] } };
  if (HOST_CAPABILITY_CODES.includes(error.code)) out.failure_class = 'host_capability_unavailable';
  return out;
}

function _rejectUnknown(args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw githubError('invalid_argument');
  }
}

function _segment(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_SEGMENT || text === '.' || text === '..' || !SEGMENT_RE.test(text)) {
    throw githubError('invalid_argument');
  }
  return text;
}

// A repository-relative path ONLY: an absolute path, an empty segment or a `..` segment is refused
// here, before any credential exists. The native boundary encodes the surviving segments itself.
function _relativePath(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_PATH || CONTROL_RE.test(text)) throw githubError('invalid_argument');
  for (const segment of text.split('/')) {
    if (!segment || segment === '.' || segment === '..') throw githubError('invalid_argument');
  }
  return text;
}

function _optionalRef(value) {
  if (value === undefined || value === null) return '';
  const ref = _id(value, MAX_REF);
  if (!ref) throw githubError('invalid_argument');
  return ref;
}

function _clampLimit(value) {
  if (value === undefined || value === null) return DEFAULT_LIMIT;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw githubError('invalid_argument');
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.trunc(value)));
}

function _accountIdArg(value) {
  if (value === undefined || value === null) return '';
  // An explicit selection is a CANONICAL lower-case UUID (what the store mints) and nothing else:
  // an arbitrary caller string is not a selector, and it never reaches the store or a child.
  if (typeof value !== 'string') throw githubError('invalid_argument');
  const id = value.trim();
  if (id !== value || !ACCOUNT_ID_RE.test(id)) throw githubError('invalid_argument');
  return id;
}

function _readArgs(args) {
  _rejectUnknown(args, READ_FIELDS);
  const accountId = _accountIdArg(args.account_id);
  const resource = typeof args.resource === 'string' ? args.resource : '';
  if (!RESOURCE_KINDS.includes(resource)) throw githubError('invalid_argument');
  const owner = _segment(args.owner);
  const repo = _segment(args.repo);
  const ref = _optionalRef(args.ref);
  const wantsNumber = resource === 'issue' || resource === 'pull_request';
  const wantsPath = resource === 'file';
  if (args.number !== undefined && !wantsNumber) throw githubError('invalid_argument');
  if (args.path !== undefined && !wantsPath) throw githubError('invalid_argument');
  if (ref && !wantsPath && resource !== 'checks') throw githubError('invalid_argument');
  const out = { accountId, resource, owner, repo, limit: _clampLimit(args.limit) };
  if (wantsNumber) {
    if (!Number.isInteger(args.number) || args.number < 1) throw githubError('invalid_argument');
    out.number = args.number;
  }
  if (wantsPath) out.path = _relativePath(args.path);
  if (resource === 'checks' && !ref) throw githubError('invalid_argument');
  if (ref) out.ref = ref;
  return out;
}

function _searchArgs(args) {
  _rejectUnknown(args, SEARCH_FIELDS);
  const accountId = _accountIdArg(args.account_id);
  const kind = typeof args.kind === 'string' ? args.kind : '';
  if (!SEARCH_KINDS.includes(kind)) throw githubError('invalid_argument');
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query || query.length > MAX_QUERY || CONTROL_RE.test(query)) throw githubError('invalid_argument');
  return { accountId, kind, query, limit: _clampLimit(args.limit) };
}

function _loginOf(snapshot, accountId) {
  const accounts = Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
  const account = accounts.find((entry) => entry && entry.accountId === accountId);
  return account && typeof account.login === 'string' && LOGIN_RE.test(account.login) ? account.login : null;
}

// The public per-account projection `accounts` reports: CONFIGURED metadata and the last OBSERVED
// API state only. The private world — nativeProfiles, the native gh path, every config dir, the raw
// bindings and the project roster — never leaves the store, and nothing here discovers a profile,
// runs `gh auth status` or calls the API.
//
// EVERY published field is either an enum member, a canonical ISO timestamp or `unknown`/null. A
// hand-edited (or hostile) metadata file therefore cannot smuggle an arbitrary string — a token, a
// path, an account name — out through this projection: an unrecognised value collapses to the
// neutral one instead of being echoed.
function _publicAccount(ownerMachineId, profiles, account) {
  const profile = account && account.profileId && profiles && profiles[account.profileId] ? profiles[account.profileId] : null;
  return {
    accountId: typeof account.accountId === 'string' && ACCOUNT_ID_RE.test(account.accountId) ? account.accountId : null,
    login: typeof account.login === 'string' && LOGIN_RE.test(account.login) ? account.login : null,
    machineId: ownerMachineId,
    enabled: account.enabled === true,
    checkedAt: _isoOrUnknown(account.checkedAt),
    verifiedAt: _isoOrUnknown(account.verifiedAt),
    // The store's OWN shared projection — a known outcome code passes through, anything else becomes
    // a fixed code (`unknown` / `network_unavailable`), so no arbitrary string becomes a "status".
    lastApiOutcome: publicApiOutcome(account.lastApiOutcome),
    storage: STORAGE_VALUES.includes(account.storage) ? account.storage : 'unknown',
    profileSource: profile && PROFILE_SOURCES.includes(profile.source) ? profile.source : null,
  };
}

// A stored timestamp is published ONLY in canonical ISO-8601 UTC form; anything else (a number, a
// stray string, a date with a different offset) reads as `unknown` rather than being echoed.
//
// Date.parse alone is NOT enough: it happily ROLLS an impossible date (`2026-02-31T00:00:00.000Z`
// parses as 3 March, `...T24:00:00.000Z` as the next day), so a canonical string is required to
// round-trip through `toISOString()` unchanged.
function _isoOrUnknown(value) {
  if (typeof value !== 'string' || !ISO_RE.test(value)) return 'unknown';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) || date.toISOString() !== value ? 'unknown' : value;
}

function createGithubTools({
  getProvider = null,
  getGithubSessionBinding = null,
  clock = null,
  env = null,
} = {}) {
  const now = _isoFrom(clock);
  let lazyProvider = null;

  function resolveProvider() {
    if (typeof getProvider === 'function') return Promise.resolve().then(() => getProvider({ env }));
    if (!lazyProvider) {
      // LAZY, and deliberately WITHOUT a caller-supplied machine id: the minted local identity
      // decides which metadata world this process may read (github/runtime.js resolveMachineId).
      lazyProvider = require('./runtime').getGithubProvider({ env: env || process.env });
    }
    return lazyProvider;
  }

  async function providerOrThrow() {
    let provider;
    try {
      provider = await resolveProvider();
    } catch (error) {
      void error;
      throw githubError('context_unavailable');
    }
    if (!provider || typeof provider.machineId !== 'string' || !provider.machineId
      || !provider.native || !provider.store || typeof provider.store.getSnapshot !== 'function') {
      throw githubError('context_unavailable');
    }
    return provider;
  }

  // The metadata world of THIS machine. A snapshot whose owner disagrees with the identity this
  // provider acts for is not "empty", it is unreadable — refuse it rather than listing (or
  // selecting from) another machine's roster. `machineId` is checked before the read so a
  // disagreeing identity never even reads the file.
  async function snapshotOrThrow(provider) {
    let snapshot;
    try {
      snapshot = await provider.store.getSnapshot();
    } catch (error) {
      void error;
      throw githubError('context_unavailable');
    }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw githubError('context_unavailable');
    if (snapshot.ownerMachineId !== provider.machineId) throw githubError('context_unavailable');
    return snapshot;
  }

  /**
   * Ask CTM for this caller's session binding. The answer is untrusted input and is parsed
   * STRICTLY; there are exactly three outcomes:
   *   none  — no caller identity was supplied at all (the only path that may use a local default);
   *   error — CTM could not be asked, refused, or answered something that is not a valid binding:
   *           `context_unavailable` (transport, auth, unreadable, malformed answer), one of the
   *           fixed account refusal codes (`account_machine_mismatch` / `account_unknown` /
   *           `account_disabled` / `github_config_conflict`), or `account_required` (an unknown or
   *           unresolved caller, or CTM's canonical no-account tuple — `accountId`, `source` and
   *           `revision` all exactly null);
   *   bound — CTM answered with a validated machine + account selector for this caller.
   *
   * A malformed answer is NEVER "unbound": `context_unavailable` is the answer whenever the shape
   * is wrong (no `ctmSessionId`, no `accountId` property, a non-UUID account, a bad revision, an
   * unknown source, or a PARTIAL null), so a truncated or drifted CTM can never silently select a
   * local default.
   */
  async function callerContext(args, context) {
    const identity = callerIdentity(args, context);
    if (identity.invalid) return { kind: 'error', code: 'context_unavailable' };
    if (!identity.caller) return { kind: 'none' };
    if (typeof getGithubSessionBinding !== 'function') return { kind: 'error', code: 'context_unavailable' };
    let raw;
    try {
      raw = await getGithubSessionBinding({ agentSessionId: identity.caller, timeoutMs: BINDING_TIMEOUT_MS });
    } catch (error) {
      // A transport failure, an abort or a timeout: a degraded caller context, never a local default.
      void error;
      return { kind: 'error', code: 'context_unavailable' };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'error', code: 'context_unavailable' };
    const refusal = _refusalCode(raw);
    if (refusal) {
      if (ACCOUNT_REFUSAL_CODES.includes(refusal)) return { kind: 'error', code: refusal };
      if (CONTEXT_REFUSAL_CODES.includes(refusal)) return { kind: 'error', code: 'context_unavailable' };
      // An unknown/unresolved caller, an unbound session, `account_required`, or any other typed
      // refusal: this caller has no account, and nothing local may be substituted for one.
      return { kind: 'error', code: 'account_required' };
    }
    const ctmSessionId = _id(raw.ctmSessionId, MAX_SESSION_ID);
    const machineId = _id(raw.machineId);
    // Every answer — bound or not — must name the caller's session and machine, and must carry an
    // `accountId` PROPERTY: a missing property is a malformed answer, never an implicit "unbound".
    if (!ctmSessionId || !machineId || !Object.prototype.hasOwnProperty.call(raw, 'accountId')) {
      return { kind: 'error', code: 'context_unavailable' };
    }
    // The ONE canonical "no account bound" tuple CTM answers for a valid captured generation with no
    // account selected: `accountId`, `source` and `revision` are ALL exactly null. It is recognized
    // BEFORE the bound-shape rules (the real answer has no source/revision to validate) and it is the
    // only unbound shape: a PARTIAL null — a null account beside a real source/revision, or a real
    // account beside a null one — is a malformed answer, not "unbound".
    if (raw.accountId === null && raw.source === null && raw.revision === null) {
      return { kind: 'error', code: 'account_required' };
    }
    // Everything else must be a fully-formed binding: a canonical UUID account, an enum source and a
    // non-negative safe-integer revision.
    if (typeof raw.accountId !== 'string' || !ACCOUNT_ID_RE.test(raw.accountId)
      || !SOURCES.includes(raw.source) || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
      return { kind: 'error', code: 'context_unavailable' };
    }
    return {
      kind: 'bound',
      binding: {
        ctmSessionId,
        machineId,
        accountId: raw.accountId,
        source: raw.source,
        revision: raw.revision,
      },
    };
  }

  function bindingOrThrow(caller) {
    if (caller.kind === 'error') throw githubError(caller.code);
    return caller.kind === 'bound' ? caller.binding : null;
  }

  // Resolve ONE local account through the shared pure selector (`packages/shared/github-account-selection.js`)
  // so an unknown, disabled or foreign-machine reference is the SAME error the rest of the feature
  // reports — and there is never a fallback to a different account than the one named.
  function resolveLocal({ provider, snapshot, bindings, explicitAccountId }) {
    const resolved = selectGithubAccount({
      machineId: provider.machineId,
      explicitAccountId: explicitAccountId || null,
      projectKey: '',
      accounts: Array.isArray(snapshot.accounts) ? snapshot.accounts : [],
      bindings: bindings || EMPTY_BINDINGS,
      revision: snapshot.revision,
    });
    if (!resolved) throw githubError('account_required');
    if (resolved.error) throw githubError(resolved.error.code);
    return { accountId: resolved.accountId, source: resolved.source, revision: resolved.revision };
  }

  function select({ accountId }, provider, snapshot, binding) {
    if (!binding) {
      // No caller context: an independently authenticated client may use an explicit local account,
      // else the pure selector's machine binding / single-account default.
      return resolveLocal({ provider, snapshot, bindings: snapshot.bindings, explicitAccountId: accountId });
    }
    if (binding.machineId !== provider.machineId) throw githubError('account_machine_mismatch');
    // The binding's own account is validated FIRST, ALWAYS — even when the caller names an explicit
    // override. A bound account that is unknown or disabled is a refusal; an explicit `account_id`
    // may choose among the OTHER enabled connections, it may not rescue a bad binding.
    const bound = resolveLocal({ provider, snapshot, bindings: EMPTY_BINDINGS, explicitAccountId: binding.accountId });
    if (accountId && accountId !== binding.accountId) {
      const picked = resolveLocal({ provider, snapshot, bindings: EMPTY_BINDINGS, explicitAccountId: accountId });
      return { accountId: picked.accountId, source: 'session', revision: picked.revision };
    }
    return { accountId: bound.accountId, source: binding.source || bound.source, revision: binding.revision };
  }

  async function accounts(args = {}, context = {}) {
    try {
      _rejectUnknown(args, ACCOUNTS_FIELDS);
      const caller = await callerContext(args, context);
      // ANY caller-context failure — unavailable, a fixed account refusal, or "no account bound" —
      // is a refusal BEFORE any listing: a caller that CTM could not resolve is never handed this
      // machine's roster. Only a CONTEXTLESS client may list metadata with `selected: null`.
      const binding = bindingOrThrow(caller);
      const provider = await providerOrThrow();
      if (binding && binding.machineId !== provider.machineId) throw githubError('account_machine_mismatch');
      const snapshot = await snapshotOrThrow(provider);
      const profiles = snapshot.nativeProfiles && typeof snapshot.nativeProfiles === 'object' ? snapshot.nativeProfiles : {};
      const listed = (Array.isArray(snapshot.accounts) ? snapshot.accounts : [])
        .filter((account) => account && typeof account.accountId === 'string')
        .map((account) => _publicAccount(provider.machineId, profiles, account));
      let selected = null;
      let selectionError = null;
      if (binding) {
        // A bound caller's account is validated STRICTLY: unknown/disabled is a refusal before the
        // listing, exactly like a machine mismatch above — never a `selected: null` roster.
        const choice = select({ accountId: '' }, provider, snapshot, binding);
        selected = { accountId: choice.accountId, login: _loginOf(snapshot, choice.accountId), source: choice.source, revision: choice.revision };
      } else {
        // CONTEXTLESS only: the local default may be ambiguous (zero or several accounts), which is
        // the one case that reports a null selection beside the metadata instead of refusing.
        try {
          const choice = select({ accountId: '' }, provider, snapshot, null);
          selected = { accountId: choice.accountId, login: _loginOf(snapshot, choice.accountId), source: choice.source, revision: choice.revision };
        } catch (error) {
          selectionError = _codeOf(error, 'account_required');
        }
      }
      return {
        ok: true,
        ownerMachineId: provider.machineId,
        machineId: provider.machineId,
        accounts: listed,
        selected,
        selectionError,
        checkedAt: now(),
      };
    } catch (error) {
      return _failureFrom(_codeOf(error, 'context_unavailable'));
    }
  }

  function envelope(provider, snapshot, selection, extra) {
    return {
      ok: true,
      ownerMachineId: provider.machineId,
      machineId: provider.machineId,
      accountId: selection.accountId,
      login: _loginOf(snapshot, selection.accountId),
      source: selection.source,
      revision: selection.revision,
      ...extra,
      // This operation's OWN observation time. The account's persisted health is untouched: a
      // repository read never rewrites global API state (the check/reconnect routes own that).
      checkedAt: now(),
    };
  }

  async function read(args = {}, context = {}) {
    let prepared;
    try {
      const requested = _readArgs(args);
      const caller = await callerContext(args, context);
      const binding = bindingOrThrow(caller);
      const provider = await providerOrThrow();
      if (binding && binding.machineId !== provider.machineId) throw githubError('account_machine_mismatch');
      const snapshot = await snapshotOrThrow(provider);
      prepared = { provider, snapshot, requested, selection: select(requested, provider, snapshot, binding) };
    } catch (error) {
      return _failureFrom(_codeOf(error, 'invalid_argument'));
    }
    try {
      const { provider, snapshot, requested, selection } = prepared;
      const result = await provider.native.runGithubRead({
        accountId: selection.accountId,
        resource: requested.resource,
        owner: requested.owner,
        repo: requested.repo,
        number: requested.number,
        path: requested.path,
        ref: requested.ref,
        limit: requested.limit,
      });
      return envelope(provider, snapshot, selection, {
        resource: requested.resource,
        owner: requested.owner,
        repo: requested.repo,
        number: requested.number === undefined ? null : requested.number,
        path: requested.path === undefined ? null : requested.path,
        ref: requested.ref === undefined ? null : requested.ref,
        data: _payload(result),
      });
    } catch (error) {
      // Rebuilt from the allowlisted code alone: no child stdout/stderr, no token, no path.
      return _failureFrom(redactGithubError(error, 'network_unavailable').code);
    }
  }

  async function search(args = {}, context = {}) {
    let prepared;
    try {
      const requested = _searchArgs(args);
      const caller = await callerContext(args, context);
      const binding = bindingOrThrow(caller);
      const provider = await providerOrThrow();
      if (binding && binding.machineId !== provider.machineId) throw githubError('account_machine_mismatch');
      const snapshot = await snapshotOrThrow(provider);
      prepared = { provider, snapshot, requested, selection: select(requested, provider, snapshot, binding) };
    } catch (error) {
      return _failureFrom(_codeOf(error, 'invalid_argument'));
    }
    try {
      const { provider, snapshot, requested, selection } = prepared;
      const result = await provider.native.searchGithub({
        accountId: selection.accountId,
        kind: requested.kind,
        query: requested.query,
        limit: requested.limit,
      });
      return envelope(provider, snapshot, selection, {
        kind: requested.kind,
        query: requested.query,
        data: _payload(result),
      });
    } catch (error) {
      return _failureFrom(redactGithubError(error, 'network_unavailable').code);
    }
  }

  // The API child answers JSON; anything else is not a usable API answer (and is NEVER echoed).
  function _payload(result) {
    const stdout = result && typeof result.stdout === 'string' ? result.stdout : '';
    try {
      return JSON.parse(stdout);
    } catch (error) {
      void error;
      throw githubError('network_unavailable');
    }
  }

  const service = { accounts, read, search };

  async function execute(name, args = {}, context = {}) {
    const action = ACTIONS[name];
    if (!action) throw new Error(`unknown github tool: ${name}`);
    return service[action](args || {}, context || {});
  }

  return { accounts, read, search, execute };
}

module.exports = {
  TOOL_NAMES,
  ACTIONS,
  BINDING_TIMEOUT_MS,
  callerIdentity,
  createGithubTools,
};
