'use strict';

// The SELECTED-ACCOUNT prompt context.
//
// Two halves, one owner:
//
//   readGithubPromptContext()        the ASYNC reader: asks the ONE GitHub tool factory
//                                    (github/tools.js) what account THIS caller is bound to, then
//                                    projects the answer down to a bounded, allowlisted snapshot.
//   buildGithubAccountContext(snap)  the PURE renderer: turns that snapshot into prompt text.
//
// Rules this module exists to enforce:
//
//   * CALLER IDENTITY IS TRUSTED CONTEXT, NEVER AN ARGUMENT. Identity comes from the explicit
//     `parentAgentSessionId` / `ctmSessionId` the orchestrator resolved for this session. The
//     stale daemon process env (CODEX_THREAD_ID / CTM_SESSION_ID) is never read here, and neither
//     is a generic `sessionId`/`sid` (a Memda conversation id is not a CTM identity).
//   * CTM IS ASKED FIRST, AND A CTM FAILURE IS FINAL. github/tools.js resolves the CTM session
//     binding before any local default and before any credential; this module never falls back to
//     a machine/project/sole account when CTM could not answer.
//   * METADATA ONLY. The reader calls the family's `accounts()` (a store snapshot projection). It
//     never discovers native profiles, runs `gh auth status`, looks up a credential or calls the
//     GitHub API.
//   * NO ROSTER, NO PRIVATE WORLD. The projection keeps the SELECTED account's public handle plus
//     separate API/CLI/MCP facts. Project bindings, profile ids, config dirs, native paths,
//     credentials, native env and the whole tool result never leave this module.
//   * EVERY FIELD IS BOUNDED AND ALLOWLISTED. A malformed value is dropped, never echoed — a test
//     sentinel injected into a login, a machine id or a status code must not be renderable.

const { GITHUB_ERROR_CODES, githubError } = require('@memda/shared/github-account-selection');
const { getGithubMcpAvailability, MCP_AVAILABLE, MCP_UNAVAILABLE, MCP_UNKNOWN } = require('./capabilities');
// The ONE pure
// label policy — the GitHub prompt names the machine by its label, never by its instance id.
const { baseOwnerName, UNNAMED, ANOTHER } = require('@memda/shared/machine-owner-label');

const MAX_TOKEN = 160;
const MAX_CODE = 64;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
// A GitHub login: alphanumerics and single hyphens, never leading/trailing, at most 39 chars.
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
// A canonical, lower-case UUID (version 1-8, RFC 4122 variant) — the ONLY shape an account id may
// take, mirroring the managed Connect flow (crypto.randomUUID()) and github-api.js#UUID_RE.
const ACCOUNT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// A public machine token: exactly the character class packages/shared/host-identity.js#_token keeps.
const MACHINE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,160}$/;
// A recognized credential prefix. Nothing that STARTS with one of these may be rendered, whichever
// field it arrived in — a hand-edited or upstream string could otherwise smuggle a real token into
// the prompt through a field we believed was an identifier.
const CREDENTIAL_PREFIX_RE = /^(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-)/i;
const SOURCES = Object.freeze(['session', 'project', 'machine', 'sole']);
const STATES = Object.freeze(['selected', 'unselected', 'none', 'unavailable']);
const MCP_STATES = Object.freeze([MCP_AVAILABLE, MCP_UNAVAILABLE, MCP_UNKNOWN]);

// Codes a caller-context failure may report. Anything else — including a credential-shaped string
// a hand-edited file or an upstream body happens to carry — collapses to the static
// `context_unavailable`, so the prompt can never carry raw upstream text.
const PROMPT_ERROR_CODES = Object.freeze([
  'context_unavailable',
  'account_required',
  'account_unknown',
  'account_disabled',
  'account_machine_mismatch',
  'cli_missing',
  'cli_unqualified',
  'credential_unavailable',
  'network_unavailable',
  'reconnect_required',
  'github_config_conflict',
]);

function hasCredentialPrefix(text) {
  return typeof text === 'string' && CREDENTIAL_PREFIX_RE.test(text);
}

// A canonical account id: a lower-case UUID, never credential-shaped. Anything else is not an id,
// and an id we cannot canonicalize is never rendered — much less used to claim a named account.
function boundedAccountId(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!ACCOUNT_ID_RE.test(text) || hasCredentialPrefix(text)) return null;
  return text;
}

// A public machine token: the host-identity character class, bounded, never credential-shaped.
function boundedMachineId(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!MACHINE_TOKEN_RE.test(text) || hasCredentialPrefix(text)) return null;
  return text;
}

/**
 * The owner-facing NOUN PHRASE for a machine id — `machine <label>`
 * when the shared ladder derives a name (`ctm-<host>-<port>` reads as its host), else `another machine`
 * (ANOTHER). The ladder's own `UNNAMED` placeholder must never reach the owner as
 * "on machine Unnamed machine". The raw id stays in the snapshot's machine-readable
 * `selected.ownerMachineId` and is never printed.
 */
function machinePhrase(machineId) {
  if (!machineId) return '';
  const name = baseOwnerName({ instanceId: machineId });
  return name === UNNAMED ? ANOTHER : `machine ${name}`;
}

function boundedLogin(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 39 || !LOGIN_RE.test(text) || hasCredentialPrefix(text)) return null;
  return text;
}

// A caller-supplied session identity. `{ ok: true, value }` when it is ABSENT (contextless) or a
// clean bounded token; `{ ok: false }` when it was SUPPLIED but is malformed (non-string, blank,
// over-length, control-bearing or credential-shaped). The distinction is the whole point: a
// malformed SUPPLIED identity is a context FAILURE, never "no identity" — see
// readGithubPromptContext, which must not silently fall back to the contextless local default.
function classifyIdentity(value) {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false, value: undefined };
  const text = value.trim();
  if (!text || text.length > MAX_TOKEN || CONTROL_RE.test(text) || hasCredentialPrefix(text)) {
    return { ok: false, value: undefined };
  }
  return { ok: true, value: text };
}

// Only a code on the FIXED public list survives; everything else is the static fallback.
function boundedCode(value, fallback = 'context_unavailable') {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_CODE || CONTROL_RE.test(text)) return fallback;
  return PROMPT_ERROR_CODES.includes(text) ? text : fallback;
}

// The canonical instant a stored stamp names, or null. Re-spelling an unparseable or
// out-of-range value is exactly how a hand-edited file would smuggle arbitrary text into the
// prompt, so an unusable stamp simply is not rendered.
function canonicalStamp(value) {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  return new Date(ms).toISOString();
}

function boundedOutcome(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_CODE || CONTROL_RE.test(text)) return 'unknown';
  return GITHUB_ERROR_CODES.includes(text) || text === 'ok' || text === 'degraded' || text === 'unknown'
    ? text
    : 'unknown';
}

function accountRowOf(result, accountId) {
  const rows = result && Array.isArray(result.accounts) ? result.accounts : [];
  return rows.find((row) => row && row.accountId === accountId) || null;
}

// The frozen, all-null shape every snapshot starts from. `state`/`code` are the only fields a
// caller fills in; the rest are the "nothing observed" values.
function emptySnapshot(mcpAvailability = MCP_UNKNOWN) {
  const mcp = MCP_STATES.includes(mcpAvailability) ? mcpAvailability : MCP_UNKNOWN;
  return {
    state: 'none',
    code: null,
    selected: null,
    api: { lastApiOutcome: 'unknown', checkedAt: null, verifiedAt: null },
    cli: { configured: null },
    mcp: { state: mcp, available: mcp === MCP_AVAILABLE },
    accountCount: 0,
    lastCheckedAt: null,
  };
}

// The FIXED context-failure snapshot: a bounded public code and no account facts at all. Used both
// when a collaborator refuses and when a caller supplied a malformed identity.
function unavailableSnapshot(code = 'context_unavailable') {
  const snapshot = emptySnapshot();
  snapshot.state = 'unavailable';
  snapshot.code = boundedCode(code);
  return snapshot;
}

// Project ONE tool result into the bounded prompt snapshot. PURE: nothing here can reach the
// store, the binary or the network. Exported so a test (or a future route) can project a result
// it already holds.
function projectGithubPromptContext(result, { mcpAvailability = MCP_UNKNOWN } = {}) {
  const base = emptySnapshot(mcpAvailability);

  if (!result || typeof result !== 'object' || result.ok !== true) {
    // A refused call is a CONTEXT failure with a fixed code — never "assume the local default".
    const raw = result && result.error && typeof result.error === 'object' ? result.error.code : '';
    base.state = 'unavailable';
    base.code = boundedCode(raw);
    return base;
  }

  const rows = Array.isArray(result.accounts) ? result.accounts : [];
  base.accountCount = rows.length;
  if (rows.length === 0) return base; // zero accounts: render nothing at all

  const selected = result.selected && typeof result.selected === 'object' ? result.selected : null;
  if (!selected) {
    // Accounts exist but THIS caller selected none (ambiguous, or CTM answered unbound). No
    // account is invented here and no binding is guessed.
    base.state = 'unselected';
    base.code = boundedCode(result.selectionError, 'account_required');
    return base;
  }

  // The selection is REAL only when it names a canonical account id whose row exists, is enabled,
  // and belongs to the SAME machine world this result came from. Anything less is an invalid
  // snapshot: no named account, no identity read off a row we cannot confirm, and never an
  // invented selection. Each failure reports its own fixed, public code.
  const machineId = boundedMachineId(result.ownerMachineId || result.machineId);
  const accountId = boundedAccountId(selected.accountId);
  const row = accountId ? accountRowOf(result, accountId) : null;
  if (!accountId || !row) {
    base.state = 'unavailable';
    base.code = 'account_unknown';
    return base;
  }
  if (row.enabled !== true) {
    base.state = 'unavailable';
    base.code = 'account_disabled';
    return base;
  }
  const rowMachineId = boundedMachineId(row.machineId);
  if (!machineId || !rowMachineId || rowMachineId !== machineId) {
    base.state = 'unavailable';
    base.code = 'account_machine_mismatch';
    return base;
  }

  base.api = {
    lastApiOutcome: boundedOutcome(row.lastApiOutcome),
    checkedAt: canonicalStamp(row.checkedAt),
    verifiedAt: canonicalStamp(row.verifiedAt),
  };
  // "A native profile source was recorded for this account" — a metadata fact about wiring, never
  // a claim that the retained binary still qualifies (that is github.cli's own lazy probe).
  // The store's own row spells this `configured`; `profileSource` is accepted too so a caller
  // holding either snapshot shape reports the same wiring fact.
  base.cli = {
    configured: (typeof row.profileSource === 'string' && row.profileSource !== '') || row.configured === true,
  };
  base.lastCheckedAt = canonicalStamp(result.checkedAt);
  base.state = 'selected';
  base.selected = {
    accountId,
    login: boundedLogin(selected.login) || boundedLogin(row.login),
    ownerMachineId: machineId,
    source: SOURCES.includes(selected.source) ? selected.source : null,
    revision: Number.isSafeInteger(selected.revision) && selected.revision >= 0 ? selected.revision : null,
  };
  return base;
}

function defaultReadAccounts({ getProvider = null, getGithubSessionBinding = null, clock = null, env = null } = {}) {
  // The ONE behaviour factory both surfaces use (github/tools.js) — never a second selector.
  // Required lazily so this module stays importable (and testable) without the family.
  // eslint-disable-next-line global-require
  const { createGithubTools } = require('./tools');
  let binding = getGithubSessionBinding;
  if (typeof binding !== 'function') {
    // eslint-disable-next-line global-require
    binding = (args, options) => require('../memory/ctm-context-client').getGithubSessionBinding(args, options);
  }
  const tools = createGithubTools({ getProvider, getGithubSessionBinding: binding, clock, env });
  return (args, context) => tools.accounts(args, context);
}

// Read the SELECTED GitHub account context for one coding session.
//
// Every collaborator is injectable so the whole path is exercisable with fakes and no machine,
// credential or network: the defaults are the real factory, the real CTM binding client and the
// real MCP registry read. Never throws; never carries a raw message.
//
// This IS the seam coding/loop/prepare-session-prompt.js calls, through
// `resolveGithubAccountContext` below — there is no second selector and no second reader.
async function readGithubPromptContext(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};

  // IDENTITY IS DECIDED FIRST. An explicitly SUPPLIED identity that is malformed (non-string,
  // blank, over-length, control-bearing or credential-shaped) is a context FAILURE, not "no
  // identity": it must never silently become the contextless local/default machine world. We
  // therefore answer with the fixed unavailable snapshot BEFORE touching the MCP registry, the
  // provider or the account store — no read happens for an identity we cannot trust.
  const parent = classifyIdentity(options.parentAgentSessionId);
  const ctm = classifyIdentity(options.ctmSessionId);
  if (!parent.ok || !ctm.ok) return unavailableSnapshot('context_unavailable');
  const context = { parentAgentSessionId: parent.value, ctmSessionId: ctm.value };

  let mcpAvailability = MCP_UNKNOWN;
  try {
    const readMcp = typeof options.getMcpAvailability === 'function'
      ? options.getMcpAvailability
      : getGithubMcpAvailability;
    const raw = await readMcp();
    mcpAvailability = raw === MCP_AVAILABLE || raw === MCP_UNAVAILABLE ? raw : MCP_UNKNOWN;
  } catch (error) {
    // An unreadable registry is 'unknown', never green (same rule as the capability module).
    void error;
    mcpAvailability = MCP_UNKNOWN;
  }

  let result;
  try {
    const readAccounts = typeof options.readAccounts === 'function'
      ? options.readAccounts
      : defaultReadAccounts({
        getProvider: options.getProvider,
        getGithubSessionBinding: options.getGithubSessionBinding,
        clock: options.clock,
        env: options.env,
      });
    result = await readAccounts({}, context);
  } catch (error) {
    // The family is documented never to throw a raw error; if a collaborator does anyway, the
    // caller still gets one frozen, bounded answer instead of the error text.
    void error;
    result = { ok: false, error: { code: 'context_unavailable' } };
  }

  const snapshot = projectGithubPromptContext(result, { mcpAvailability });
  if (typeof options.getCliFact === 'function') {
    try {
      const fact = await options.getCliFact();
      snapshot.cli = { configured: fact === true || fact === false ? fact : null };
    } catch (error) {
      void error;
      snapshot.cli = { configured: null };
    }
  }
  return snapshot;
}

/**
 * The coding/loop/prepare-session-prompt.js SEAM: resolve ONE turn's selected-account
 * snapshot behind a tiny, explicitly-DI'd call, so the per-turn caller carries no GitHub policy.
 *
 * `reader` is the github/tools.js `accounts()` surface (or a test double) and may be absent — an
 * unwired fixture then renders nothing at all, exactly as before. `withExternalAbort` and
 * `onOptionalError` are the caller's own seams: a reader that throws is answered with the FIXED
 * `unavailable` snapshot, and the observer is handed a FIXED `githubError('context_unavailable')` —
 * never the caught value, whose message could carry a path, a token or a sentinel. An observer that
 * throws is itself contained, so the fixed snapshot is returned either way.
 *
 * Identity is passed through with `?? null`, never `|| null`: an explicitly supplied non-string is
 * classified (and refused) by readGithubPromptContext rather than coerced to "absent".
 */
async function resolveGithubAccountContext(reader, opts = {}, withExternalAbort = null, onOptionalError = null) {
  if (typeof reader !== 'function') return null;
  const options = opts && typeof opts === 'object' ? opts : {};
  const run = typeof withExternalAbort === 'function' ? withExternalAbort : (value) => value;
  try {
    return await run(reader({
      parentAgentSessionId: options.parentAgentSessionId ?? null,
      ctmSessionId: options.ctmSessionId ?? null,
    }));
  } catch (error) {
    // The caught value NEVER travels: its message can carry a native path, a credential or a test
    // sentinel, and the observer writes to prompt diagnostics. A fixed error is rebuilt from the
    // shared vocabulary first, and an observer that throws is contained — the caller still receives
    // the fixed `unavailable` snapshot.
    void error;
    try {
      if (typeof onOptionalError === 'function') onOptionalError('github_account_context', githubError('context_unavailable'));
    } catch (observerError) {
      void observerError;
    }
    return unavailableSnapshot('context_unavailable');
  }
}

// Render the GitHub account context for the coding system prompt. PURE.
//
// '' means "say nothing": nothing is connected, or no snapshot was gathered. A refused caller
// context renders a bounded, fixed explanation instead — it must never look like a connected
// account, and it must never fall back to one.
function buildGithubAccountContext(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const state = STATES.includes(snapshot.state) ? snapshot.state : 'none';
  if (state === 'none') return '';

  const mcpState = snapshot.mcp && MCP_STATES.includes(snapshot.mcp.state) ? snapshot.mcp.state : MCP_UNKNOWN;
  const mcpLine = `MCP GitHub tools: ${mcpState === MCP_AVAILABLE
    ? 'registered (memda_github_accounts / memda_github_read / memda_github_search)'
    : mcpState === MCP_UNAVAILABLE ? 'not registered in this process' : 'unknown'}.`;

  if (state === 'unavailable') {
    return [
      '# GitHub account',
      `No GitHub account could be resolved for this session (${boundedCode(snapshot.code)}).`,
      'This is session context, not a connection: do not assume a default account and do not start a login. Report the failure and let the owner reconnect the account in Settings.',
      mcpLine,
    ].join('\n');
  }

  if (state === 'unselected') {
    const count = Number.isInteger(snapshot.accountCount) && snapshot.accountCount > 0 ? snapshot.accountCount : null;
    return [
      '# GitHub account',
      count
        ? `${count} GitHub account(s) are connected on this machine, but this session is not bound to one (${boundedCode(snapshot.code, 'account_required')}).`
        : `This session is not bound to a GitHub account (${boundedCode(snapshot.code, 'account_required')}).`,
      'Call `github_accounts` to see the connected accounts, or bind one for the session. Do not invent a selection and do not start a login.',
      mcpLine,
    ].join('\n');
  }

  const selected = snapshot.selected && typeof snapshot.selected === 'object' ? snapshot.selected : {};
  const login = boundedLogin(selected.login);
  const accountId = boundedAccountId(selected.accountId);
  const machineId = boundedMachineId(selected.ownerMachineId);
  // The prose names the machine by its label — the shared ladder over the
  // minted instance id, so `ctm-<host>-<port>` reads as its host, and an id the ladder cannot name
  // reads as "another machine" (never the id, never "Unnamed machine"). The raw id stays in the
  // snapshot's machine-readable `selected.ownerMachineId` and is never printed.
  const machineName = machinePhrase(machineId);
  const api = snapshot.api && typeof snapshot.api === 'object' ? snapshot.api : {};
  const outcome = boundedOutcome(api.lastApiOutcome);
  const cliConfigured = snapshot.cli && typeof snapshot.cli.configured === 'boolean' ? snapshot.cli.configured : null;
  // Re-canonicalize at RENDER time too: the snapshot is data, and a hand-built one must not be able
  // to smuggle a raw spelling (a backtick, a control character, a non-instant) into the prompt.
  //
  // The stamp is the ACCOUNT's own last API observation (`api.checkedAt`), never the metadata list's
  // read time (`snapshot.lastCheckedAt`): the list stamp only records when the store was READ, so
  // falling back to it would report an API freshness the account was never observed at.
  const stamp = canonicalStamp(api.checkedAt);
  if (!accountId) {
    // A "selected" state with no canonical account id cannot name an account. Rendering it as a
    // connection would be exactly the "invented named account" this module exists to prevent.
    return [
      '# GitHub account',
      `No GitHub account could be resolved for this session (${boundedCode(snapshot.code, 'account_unknown')}).`,
      'This is session context, not a connection: do not assume a default account and do not start a login. Report the failure and let the owner reconnect the account in Settings.',
      mcpLine,
    ].join('\n');
  }
  return [
    '# GitHub account',
    `This session reads GitHub as ${login ? `\`${login}\`` : 'a connected account'} (account ${accountId})${machineName ? ` on ${machineName}` : ''}.`,
    `Last observed API state: ${outcome}${stamp ? ` (checked ${stamp})` : ''}.`,
    cliConfigured === null
      ? 'Native CLI wiring: unknown.'
      : `Native CLI wiring: ${cliConfigured ? 'a native profile is recorded for this account' : 'no native profile is recorded for this account'}.`,
    mcpLine,
    'Read-only: a failure means report it or ask the owner to reconnect in Settings. Never run a login, never switch accounts and never ask for a token.',
  ].join('\n');
}

module.exports = {
  buildGithubAccountContext,
  readGithubPromptContext,
  resolveGithubAccountContext,
  projectGithubPromptContext,
  emptySnapshot,
  unavailableSnapshot,
  boundedCode,
  boundedAccountId,
  boundedMachineId,
  boundedLogin,
  canonicalStamp,
  PROMPT_ERROR_CODES,
};
