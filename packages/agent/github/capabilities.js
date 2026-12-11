'use strict';

// The ONE module that owns every GitHub capability TRUTH question.
//
// Three questions, one owner:
//
//   "is there a usable native `gh` on this machine?"  -> GITHUB_CLI_SPEC, a data-only
//        capability spec registered by coding/host-capabilities.js. Registration is inert; the
//        probe runs LAZILY, only when something explicitly asks (or force-refreshes) it. The
//        probe reads the metadata SNAPSHOT for the retained native path and then qualifies THAT
//        path through the established native boundary (`native.resolveNativeGh({configuredPath})`).
//        It never discovers `gh` on PATH, never runs `gh auth status` / `gh auth login` /
//        `gh auth token`, never reads a credential and never calls the GitHub API.
//
//   "did a GitHub tool just fail because of the host?" -> githubHostCapabilityCode(),
//        the safe classifier coding/stream-processor.js maps onto FailureClass.HOST_CAPABILITY.
//        Deliberately narrow: it answers ONLY for the six exact GitHub tool names, and ONLY from
//        a TYPED code (`result.error.code` or `err.code`) on a fixed four-code list. A generic
//        error string can never qualify, and repo_forbidden / scope_required / resource 404 /
//        invalid_argument are resource refusals, not host signals.
//
//   "are the three typed MCP GitHub tools registered?" -> getGithubMcpAvailability(),
//        which lazily reads the ACTUAL exported mcp-contract.MCP_TOOLS at CALL time. Module
//        existence is not evidence; a registry that cannot be read answers 'unknown', never green.

const {
  getGithubMcpAvailability,
  GITHUB_MCP_TOOL_NAMES,
  MCP_AVAILABLE,
  MCP_UNAVAILABLE,
  MCP_UNKNOWN,
} = require('./connection-inspector');

// The shared FIXED error vocabulary. The HTTP projections must never echo an arbitrary stored
// string as a status/outcome, so they re-check against this one list rather than trusting the
// account store to have sanitized everything a hand-edited file could carry.
const { GITHUB_ERROR_CODES } = require('@memda/shared/github-account-selection');

const GITHUB_CLI_CAPABILITY_ID = 'github.cli';

// A version is published ONLY when it is a plausible, well-formed semantic version (the `gh
// --version` shape, e.g. `2.40.1` / `2.62.0-rc.1`). Anything else is omitted rather than echoed: a
// version string is the one child-process value this probe could otherwise leak, so it must be a
// known format or nothing at all.
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,32})?$/;

function publicVersion(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return SEMVER_RE.test(text) ? text : '';
}

// The three chat local twins (lib/github-mcp-tools.js declares both surfaces; lib/ may not
// require this module, so the names are mirrored here as data and the tool-coverage test pins the
// two lists together). The MCP names come from connection-inspector.js, which owns the single
// registry read (see the cycle note there) and which this module re-exports below.
const GITHUB_LOCAL_TOOL_NAMES = Object.freeze(['github_accounts', 'github_read', 'github_search']);
const GITHUB_TOOL_NAMES = Object.freeze([...GITHUB_MCP_TOOL_NAMES, ...GITHUB_LOCAL_TOOL_NAMES]);

// EXACTLY the four codes that mean "the HOST cannot run this GitHub tool". The read family
// (github/tools.js) tags FIVE codes `failure_class: 'host_capability_unavailable'` — these four
// plus `credential_unavailable`; that fifth one is a credential/account state rather than a host
// gap, so this classifier deliberately does not answer for it (the family still classifies it),
// and this list stays the classifier's own copy so it also works on the bare
// `{error:{code,message}}` envelope.
//
// NOT here, on purpose: repo_forbidden / scope_required (the account may not read that
// repository), account_* / reconnect_required (identity), invalid_argument (caller's fault).
// None of those is evidence about the host, and none may invalidate the capability or the
// account's global API identity.
const GITHUB_HOST_CAPABILITY_CODES = Object.freeze([
  'cli_missing',
  'cli_unqualified',
  'context_unavailable',
  'network_unavailable',
]);

function isGithubToolName(name) {
  return typeof name === 'string' && GITHUB_TOOL_NAMES.includes(name);
}

/** The typed code carried by a tool RESULT: `{ error: { code, message } }`, else ''. */
function resultErrorCode(result) {
  if (!result || typeof result !== 'object') return '';
  const error = result.error;
  if (!error || typeof error !== 'object' || Array.isArray(error)) return '';
  return typeof error.code === 'string' ? error.code : '';
}

/** The typed code carried by a THROWN error: `err.code`, else ''. */
function thrownErrorCode(error) {
  return error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
}

/**
 * The host-capability code a GitHub tool call failed with, or null.
 *
 * Safe by construction: the tool name must be one of the six EXACT GitHub names, and the code
 * must come from a typed `code` field on the fixed four-code list. A message string is never
 * inspected, so an unrelated tool that merely mentions "cli_missing" in prose cannot qualify.
 *
 * @param {string} toolName
 * @param {object} [result] the returned tool result, if any
 * @param {Error|{code?:string}} [error] the thrown error, if the call threw
 * @returns {string|null}
 */
function githubHostCapabilityCode(toolName, result, error) {
  if (!isGithubToolName(toolName)) return null;
  const code = resultErrorCode(result) || thrownErrorCode(error);
  return GITHUB_HOST_CAPABILITY_CODES.includes(code) ? code : null;
}

/** Boolean form of the above, for the stream-processor's two call sites. */
function isGithubHostCapabilityFailure(toolName, result, error) {
  return githubHostCapabilityCode(toolName, result, error) !== null;
}

/**
 * The coding/stream-processor.js RETURNED-result seam. `isHostCapabilityResult` is the pre-existing
 * shared host-shape check the browser tools also use; it is passed in as explicit DI so this module
 * imports nothing from coding/. Compiled with the shared shape first so the caller keeps one call.
 */
function hostCapabilityFailedResult(toolName, result, isHostCapabilityResult) {
  if (typeof isHostCapabilityResult === 'function' && isHostCapabilityResult(result)) return true;
  return isGithubHostCapabilityFailure(toolName, result, null);
}

function verdict(state, reason, detail, remedy, evidence, limitations = []) {
  return { state, reason, detail, remedy, evidence, limitations };
}

// ── the account-list HTTP projection ──────────────────────────────────────────
//
// http/github-api.js decorates the store's account LIST with this. Two properties matter:
//
//   * NOTHING IS MUTATED. The store's list object and its rows are shared with other callers
//     (the tool family, the scheduler), so every published row is rebuilt field by field.
//   * IT IS AN ALLOWLIST. profile config dirs, native binary paths, raw caught errors and any
//     field a future store version might add are simply not copied, so a private value cannot
//     ride out on an HTTP response because some other module started carrying it.
//
// `status.api` and `status.cli` are the ACCOUNT's own observed facts, re-checked against their
// fixed vocabularies (an outcome code / 'configured'|'unknown') so a hand-edited value cannot be
// echoed as a status. `status.mcp` is the separate REGISTRATION fact: an available MCP tool family
// says nothing about the API or the CLI (and vice versa), and 'unknown' is not green.

const MCP_AVAILABILITY_STATES = Object.freeze([MCP_AVAILABLE, MCP_UNAVAILABLE, MCP_UNKNOWN]);

// ── the projection's OWN validators ──────────────────────────────────────────────────────────
//
// Every field the store publishes is re-checked here against a KNOWN shape before it is echoed, so
// a hand-edited (or future-version) store file cannot ride an arbitrary string out to a browser as
// an id, a status, a timestamp or a version. A value that does not match its shape is DROPPED — it
// is never re-spelled, and a malformed outcome/version is never copied into the UI.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROFILE_ID_RE = /^(?:ghp_[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const NUMERIC_ID_RE = /^[1-9]\d{0,19}$/;
const MACHINE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,160}$/;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const API_OUTCOMES = Object.freeze(['ok', 'unknown', ...GITHUB_ERROR_CODES]);
const CLI_STATUSES = Object.freeze(['configured', 'unknown']);
const STORAGE_KINDS = Object.freeze(['managed', 'adopted', 'unknown']);
const CANDIDATE_SOURCES = Object.freeze(['native', 'managed']);

function boundedMatch(value, re) {
  return typeof value === 'string' && value !== '' && re.test(value) ? value : null;
}

/** The canonical ISO instant a stamp names, or null. An unparseable spelling is never echoed. */
function canonicalStamp(value) {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  return new Date(ms).toISOString();
}

/** The publishable API outcome: a member of the fixed list, else the static `unknown`. */
function publicOutcome(value) {
  if (value === 'ok') return 'ok';
  return API_OUTCOMES.includes(value) ? value : 'unknown';
}

/** Only git-remote keys mapped to a canonical account id survive; anything else is dropped. */
function projectBindingProjects(projects) {
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return {};
  const out = {};
  for (const [key, value] of Object.entries(projects)) {
    const accountId = boundedMatch(value, UUID_RE);
    if (accountId && key && key.length <= 512 && !CONTROL_RE.test(key)) out[key] = accountId;
  }
  return out;
}

function projectGithubAccountRow(row, mcpState) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const status = row.status && typeof row.status === 'object' && !Array.isArray(row.status) ? row.status : {};
  const api = publicOutcome(status.api != null ? status.api : row.lastApiOutcome);
  return {
    accountId: boundedMatch(row.accountId, UUID_RE),
    provider: 'github',
    host: boundedMatch(row.host, HOST_RE),
    login: boundedMatch(row.login, LOGIN_RE),
    githubUserId: boundedMatch(row.githubUserId, NUMERIC_ID_RE),
    enabled: row.enabled === true,
    connected: row.connected === true,
    configured: row.configured === true,
    machineId: boundedMatch(row.machineId, MACHINE_TOKEN_RE),
    profileId: boundedMatch(row.profileId, PROFILE_ID_RE),
    verifiedAt: canonicalStamp(row.verifiedAt),
    checkedAt: canonicalStamp(row.checkedAt),
    lastApiOutcome: api,
    storage: STORAGE_KINDS.includes(row.storage) ? row.storage : 'unknown',
    status: {
      api,
      cli: CLI_STATUSES.includes(status.cli) ? status.cli : 'unknown',
      mcp: mcpState,
    },
  };
}

function projectGithubCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  return {
    nativeProfileId: boundedMatch(candidate.nativeProfileId, PROFILE_ID_RE),
    login: boundedMatch(candidate.login, LOGIN_RE),
    host: boundedMatch(candidate.host, HOST_RE),
    source: CANDIDATE_SOURCES.includes(candidate.source) ? candidate.source : null,
  };
}

/**
 * Rebuild one account-list payload. `null` in, `null` out (a caller that had no list keeps none).
 *
 * @param {object} list the store's public list
 * @param {{mcpAvailability?: string}} [options] the registry fact (default 'unknown')
 */
function projectGithubAccountList(list, { mcpAvailability = MCP_UNKNOWN } = {}) {
  if (!list || typeof list !== 'object' || Array.isArray(list)) return null;
  const mcpState = MCP_AVAILABILITY_STATES.includes(mcpAvailability) ? mcpAvailability : MCP_UNKNOWN;
  const nativeGh = list.nativeGh && typeof list.nativeGh === 'object' ? list.nativeGh : null;
  const bindings = list.bindings && typeof list.bindings === 'object' ? list.bindings : {};
  return {
    machineId: boundedMatch(list.machineId, MACHINE_TOKEN_RE),
    revision: Number.isSafeInteger(list.revision) && list.revision >= 0 ? list.revision : null,
    // `null` here means "this machine has no qualified binary recorded yet" — NOT "the CLI is
    // absent" (see status.cli, which stays 'unknown' rather than claiming an absence).
    nativeGh: nativeGh && publicVersion(nativeGh.version)
      ? { version: publicVersion(nativeGh.version), qualified: nativeGh.qualified === true }
      : null,
    accounts: (Array.isArray(list.accounts) ? list.accounts : [])
      .map((row) => projectGithubAccountRow(row, mcpState))
      .filter(Boolean),
    bindings: {
      machine: boundedMatch(bindings.machine, UUID_RE),
      projects: projectBindingProjects(bindings.projects),
    },
    candidates: (Array.isArray(list.candidates) ? list.candidates : [])
      .map(projectGithubCandidate)
      .filter(Boolean),
    checkedAt: canonicalStamp(list.checkedAt),
    // The list-level registration fact, next to the per-row `status.mcp` that repeats it.
    mcp: { state: mcpState, available: mcpState === MCP_AVAILABLE },
  };
}

/**
 * The metadata-only half of the probe: resolve THIS machine's provider (minted identity, never a
 * caller-supplied one) and read its snapshot.
 *
 * @returns {Promise<{provider: object|null, snapshot: object|null, code: string|null}>}
 */
async function readGithubCliWorld({ getProvider = null, env = undefined } = {}) {
  let provider;
  try {
    if (typeof getProvider === 'function') {
      provider = await getProvider(env === undefined ? {} : { env });
    } else {
      // eslint-disable-next-line global-require
      const { getGithubProvider } = require('./runtime');
      // NO machineId: the minted local instance identity decides which metadata world this
      // process may read (github/runtime.js resolveMachineId). A caller-claimed id is refused
      // there, so nothing here may pass one.
      provider = await getGithubProvider(env === undefined ? {} : { env });
    }
  } catch (error) {
    // A missing/unreadable identity, or a machine-id disagreement: a CONTEXT failure, never a
    // claim about the binary and never a raw message.
    return { provider: null, snapshot: null, code: thrownErrorCode(error) === 'account_machine_mismatch' ? 'account_machine_mismatch' : 'context_unavailable' };
  }
  if (!provider || typeof provider.machineId !== 'string' || !provider.machineId
    || !provider.store || typeof provider.store.getSnapshot !== 'function') {
    return { provider: null, snapshot: null, code: 'context_unavailable' };
  }
  let snapshot;
  try {
    snapshot = await provider.store.getSnapshot();
  } catch (error) {
    return { provider, snapshot: null, code: thrownErrorCode(error) === 'account_machine_mismatch' ? 'account_machine_mismatch' : 'context_unavailable' };
  }
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return { provider, snapshot: null, code: 'context_unavailable' };
  }
  // The snapshot MUST name this process's minted machine. A missing/non-string ownerMachineId is a
  // CONTEXT failure — we cannot prove the world is ours, so we never fall through to "qualified" —
  // and a DIFFERENT one is a machine mismatch. An unowned world is never this machine's CLI.
  if (typeof snapshot.ownerMachineId !== 'string' || snapshot.ownerMachineId === '') {
    return { provider, snapshot: null, code: 'context_unavailable' };
  }
  if (snapshot.ownerMachineId !== provider.machineId) {
    return { provider, snapshot: null, code: 'account_machine_mismatch' };
  }
  return { provider, snapshot, code: null };
}

/**
 * The github.cli probe. Runs ONLY when explicitly queried or force-refreshed — never at import,
 * never from knownCapabilities(), never from the periodic `connections` inspection.
 *
 * `probeOptions` is the registry's own DI seam (host-capabilities.js hands it through unchanged):
 * a test injects `getProvider`/`resolveNativeGh` doubles so the command counter and the
 * no-credential-call property can be asserted without touching a real machine.
 */
async function probeGithubCli(probeOptions = {}) {
  const options = probeOptions && typeof probeOptions === 'object' ? probeOptions : {};
  const world = await readGithubCliWorld({ getProvider: options.getProvider, env: options.env });
  if (world.code === 'account_machine_mismatch') {
    return verdict('unavailable', 'account_machine_mismatch',
      "This machine's GitHub metadata belongs to a different machine identity.",
      'Re-run the Memda GitHub setup on the machine that owns the metadata.',
      ['the metadata snapshot ownerMachineId does not match the minted local instance id']);
  }
  if (world.code) {
    return verdict('unavailable', 'context_unavailable',
      'The local GitHub machine identity could not be resolved, so no native CLI can be qualified.',
      'Ensure the Memda/CTM data directory holds this machine\'s instance identity.',
      ['github/runtime.js getGithubProvider() did not resolve a provider']);
  }

  const { provider, snapshot } = world;
  const nativeGh = snapshot.nativeGh && typeof snapshot.nativeGh === 'object' && !Array.isArray(snapshot.nativeGh)
    ? snapshot.nativeGh
    : null;
  const configuredPath = nativeGh && typeof nativeGh.path === 'string' && nativeGh.path !== '' ? nativeGh.path : '';
  const qualifiedVersion = publicVersion(nativeGh ? nativeGh.version : null);

  if (!configuredPath) {
    // Honest: this machine has never retained a native binary. "No CLI" is a real, actionable
    // fact — not a degraded guess, and never a reason to go looking for one on PATH.
    return verdict('unavailable', 'cli_missing',
      'No native GitHub CLI is retained for this machine, so GitHub tools cannot run.',
      'Install the GitHub CLI and connect (or adopt) an account in Memda → Connections.',
      ['the metadata snapshot carries no nativeGh.path']);
  }

  // The qualification boundary: the SAME absolute retained path the read/search tools use, run
  // through provider.native (the established boundary). An injected qualifier is the test seam.
  const resolveNativeGh = typeof options.resolveNativeGh === 'function'
    ? options.resolveNativeGh
    : (provider.native && typeof provider.native.resolveNativeGh === 'function' ? provider.native.resolveNativeGh : null);
  if (!resolveNativeGh) {
    return verdict('unavailable', 'cli_unqualified',
      'The native GitHub boundary is unavailable in this process, so the retained CLI cannot be qualified.',
      '',
      ['provider.native.resolveNativeGh is not a function']);
  }

  let receipt;
  try {
    receipt = await resolveNativeGh.call(provider.native || null, { configuredPath });
  } catch (error) {
    const code = thrownErrorCode(error);
    if (code === 'cli_missing' || code === 'cli_unqualified') {
      return verdict('unavailable', code,
        code === 'cli_missing'
          ? 'The retained native GitHub CLI no longer exists at its recorded path.'
          : 'The retained native GitHub CLI at its recorded path is not a qualified GitHub CLI.',
        'Re-run the Memda GitHub setup to re-qualify (or reconnect) the native CLI.',
        [`native.resolveNativeGh threw ${code}`]);
    }
    // Any other failure is a boundary/context failure; its raw message is never published.
    return verdict('unavailable', 'context_unavailable',
      'The retained native GitHub CLI could not be qualified in this process.',
      '',
      ['native.resolveNativeGh failed']);
  }

  // Version is independent of API access, and a non-semver spelling is simply not published. The
  // evidence names the BOUNDARY, never the configured path: publishing the retained native binary's
  // absolute path (or its config directory) would leak a private location into a public verdict.
  const version = publicVersion(receipt && receipt.version) || qualifiedVersion;
  return verdict('available', '',
    `The retained native GitHub CLI is qualified${version ? ` (version ${version})` : ''}.`,
    '',
    [
      'native.resolveNativeGh qualified the retained native GitHub CLI',
      'no auth, credential or GitHub API call was made by this probe',
    ]);
}

// A DATA-ONLY capability spec: registering it runs no probe, and the probe body is the only
// thing that ever resolves a provider or a binary. `evidenceClasses: []` deliberately — the
// GitHub read tools supply their evidence classes through evidence-class-tools.js, exactly as
// net.egress does, so claiming classes here could only add a second, drifting source.
const GITHUB_CLI_SPEC = Object.freeze({
  id: GITHUB_CLI_CAPABILITY_ID,
  tools: [...GITHUB_TOOL_NAMES],
  evidenceClasses: [],
  probe: probeGithubCli,
});

module.exports = {
  GITHUB_CLI_CAPABILITY_ID,
  GITHUB_CLI_SPEC,
  GITHUB_MCP_TOOL_NAMES,
  GITHUB_LOCAL_TOOL_NAMES,
  GITHUB_TOOL_NAMES,
  GITHUB_HOST_CAPABILITY_CODES,
  MCP_AVAILABLE,
  MCP_UNAVAILABLE,
  MCP_UNKNOWN,
  isGithubToolName,
  resultErrorCode,
  thrownErrorCode,
  githubHostCapabilityCode,
  isGithubHostCapabilityFailure,
  hostCapabilityFailedResult,
  getGithubMcpAvailability,
  publicVersion,
  MCP_AVAILABILITY_STATES,
  projectGithubAccountList,
  projectGithubAccountRow,
  readGithubCliWorld,
  probeGithubCli,
};
