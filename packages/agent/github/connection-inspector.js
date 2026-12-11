'use strict';

// The `connections` record's github row, derived from the
// provider-owned metadata SNAPSHOT and nothing else.
//
// The scheduled `connections` job runs every five minutes. This module is what it is allowed to
// do for github:
//
//   METADATA ONLY. One `store.getSnapshot()` read. NEVER `listGithubAccounts`, never
//   `discoverNativeProfiles` (discovery reads the machine's real gh config root), never a
//   native-config or credential lookup, never `gh auth status`, never an API call, never a
//   login, never a wrapper install. Only a human Connect/Reconnect click may start a
//   network verification.
//
// Consequences the surface depends on:
//   - `lastCheckedAt` is the most recent OBSERVED API check instant — `checkedAt` (the store's
//     stamp for EVERY attempt, success or failure) with `verifiedAt` (the success-only last-OK
//     proof) as the legacy fallback — never `Date.now()` of the scheduler tick: a probe may not
//     invent fresh reachability, and a credential file on disk may not advance the last-OK proof.
//     A failed check therefore shows up as a fresh `lastCheckedAt` (the row says "we looked, and it
//     failed") WITHOUT ever becoming last-OK evidence: only a state of `ok` carries that, and a
//     non-ok report passes `null` to connection-store.js#reportConnection.
//   - `cliConfigured` is a metadata FACT about the last check ("the retained native binary was
//     qualified then"), not a new probe of the binary.
//   - `mcpAvailable` is the REGISTRATION fact, never a prediction. The typed GitHub MCP tools
//     (memda_github_accounts/read/search) are registered by lib/github-mcp-tools.js, so the
//     INSPECTOR reads the actual MCP registry (github/capabilities.js#getGithubMcpAvailability,
//     lazily and in-process only) and publishes `true` only when all three names are really
//     registered; 'unknown' (an unreadable registry) is still `false`. `summarizeGithubSnapshot()`
//     itself stays a deterministic `false` unless the caller hands it the fact, so a pure caller
//     is never surprised by another module's load order.
//   - configured is not conflated with API-usable; they are separate counts.
//
// The detail object is an explicit ALLOWLIST, and the `error` field is an ALLOWLIST too: a
// public projection must never carry a token, a raw profile/config path, a native binary path, a
// raw child-process error, or an arbitrary string a metadata file happens to contain.

const { GITHUB_ERROR_CODES } = require('@memda/shared/github-account-selection');

// An account whose last API verification succeeded. `lastApiOutcome` is a short code written by
// the account store and the check route; 'ok' is the only success value ever written.
const API_OK = 'ok';

// ── the MCP REGISTRATION fact ─────────────────────────────────────────────────────────────────
//
// This module owns the ONE registry read because it is the one GitHub module that neither
// github/runtime.js nor github/capabilities.js may be reached FROM (see the cycle note below), so
// the read can live here without creating an import cycle; github/capabilities.js re-exports it as
// `getGithubMcpAvailability` for every other caller.
//
// `MCP_TOOLS` is read LAZILY, at call time, from the real exported vocabulary — never captured at
// import, and never inferred from "the module exists". A registry that cannot be read is
// 'unknown', which is NOT green; a test may inject `tools` for a negative control.
const GITHUB_MCP_TOOL_NAMES = Object.freeze(['memda_github_accounts', 'memda_github_read', 'memda_github_search']);
const MCP_AVAILABLE = 'available';
const MCP_UNAVAILABLE = 'unavailable';
const MCP_UNKNOWN = 'unknown';

function getGithubMcpAvailability({ tools } = {}) {
  let registry = tools;
  if (registry === undefined) {
    try {
      // Call-time require on purpose: no import-time contract dependency, and no cycle
      // (packages/agent/mcp-contract.js reaches lib/github-mcp-tools.js, never back into github/).
      // eslint-disable-next-line global-require
      registry = require('../mcp-contract').MCP_TOOLS;
    } catch (error) {
      void error;
      return MCP_UNKNOWN;
    }
  }
  if (!Array.isArray(registry)) return MCP_UNKNOWN;
  const names = new Set(registry.map((tool) => (tool && typeof tool.name === 'string' ? tool.name : '')).filter(Boolean));
  return GITHUB_MCP_TOOL_NAMES.every((name) => names.has(name)) ? MCP_AVAILABLE : MCP_UNAVAILABLE;
}

// The two static strings this module may publish as `error` on its own authority. Neither is ever
// derived from metadata or from a caught error.
const NEVER_VERIFIED = 'never_verified';
const UNKNOWN_OUTCOME = 'network_unavailable';

/**
 * Publish a code only when it is one of the shared FIXED codes
 * (packages/shared/github-account-selection.js#GITHUB_ERROR_CODES); otherwise publish `fallback`.
 *
 * That shared list is the only public error vocabulary in this feature — this module and
 * github/runtime.js both go through it rather than keeping a second, drifting copy. A stored or
 * caught value that is not on it (a raw message, a credential-shaped string, a code from another
 * provider) can therefore never reach a connection row.
 */
function publicErrorCode(value, fallback) {
  return typeof value === 'string' && GITHUB_ERROR_CODES.includes(value) ? value : fallback;
}

/**
 * The `error` reported for one account's stored `lastApiOutcome`. "Nobody has verified this yet"
 * is the static `never_verified`; a known code is preserved; everything else — including a
 * credential-shaped string a hand-edited metadata file could carry — is the static, safe
 * `network_unavailable`.
 */
function publicOutcome(value) {
  if (value == null || value === '' || value === 'unknown') return NEVER_VERIFIED;
  return publicErrorCode(value, UNKNOWN_OUTCOME);
}

// Failures a human can only clear by reconnecting: no amount of waiting or retrying makes them
// green, so an account carrying one is what `reconnect_required` is FOR. Everything else that is
// not 'ok' -- 'unknown' (never verified), 'degraded', 'network_unavailable', 'cli_missing',
// 'cli_unqualified', 'repo_forbidden', ... -- is mixed or unproven and reports `degraded`.
const PERMANENTLY_INVALID = new Set([
  'reconnect_required',
  'credential_unavailable',
  'account_mismatch',
  'account_disabled',
  'login_expired',
  'login_interrupted',
  'invalid_auth',
  'invalid_grant',
  'token_expired',
  'token_revoked',
  'not_authed',
  'account_inactive',
  'unauthorized',
  'auth_failed',
]);

// The eight allowlisted detail fields. Every branch returns exactly this shape.
//
// `revision` is the metadata world's own monotonic COUNTER — it says which observed world a report
// came from, nothing more. It is never a token, a capability or an authority, and the store is what
// uses it to recognise an older report arriving late (connection-store.js#reportConnection).
function emptyDetail(machineId = null) {
  return {
    accounts: 0,
    usableAccounts: 0,
    configuredAccounts: 0,
    lastCheckedAt: null,
    machineId: typeof machineId === 'string' && machineId !== '' ? machineId : null,
    cliConfigured: false,
    mcpAvailable: false,
    // `null` — not 0 — because "we could not read a world at all" is not the same observation as
    // "we read a world and it is empty, at revision 0".
    revision: null,
  };
}

// The metadata world's revision counter, or null when the snapshot does not carry a usable one
// (malformed/unreadable worlds never reach here; a hand-written file can still omit it).
function snapshotRevision(snapshot) {
  const value = snapshot ? snapshot.revision : null;
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function enabledAccounts(snapshot) {
  const accounts = snapshot && Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
  return accounts.filter((account) => account && account.enabled === true);
}

// The metadata fact "this account has a resolvable profile and a qualified native binary".
function isConfigured(snapshot, account) {
  const nativeGh = snapshot && snapshot.nativeGh;
  if (!nativeGh || typeof nativeGh.version !== 'string' || nativeGh.version === '') return false;
  const profiles = snapshot && snapshot.nativeProfiles;
  return Boolean(profiles && typeof profiles === 'object'
    && typeof account.profileId === 'string'
    && Object.prototype.hasOwnProperty.call(profiles, account.profileId));
}

// The canonical ISO instant a stored stamp names, or null when the stored value is not a usable
// timestamp at all.
//
// Metadata is written by this process, but a hand-edited (or older) file may spell the same instant
// any way it likes — no milliseconds, a numeric offset, or a bare epoch in awkward shapes. The row
// publishes the canonical instant and never the arbitrary spelling, so a consumer that re-parses
// `lastCheckedAt` sees exactly the same instant the store wrote. An out-of-range value that
// `Date.parse` accepts but `toISOString` cannot render is not evidence either.
function canonicalStamp(value) {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  return new Date(ms).toISOString();
}

// The newest OBSERVED API check instant among the enabled accounts, as canonical ISO, or null when
// no account carries a usable one.
//
// `checkedAt` is the last ATTEMPT (the store stamps it on success AND failure); `verifiedAt` is the
// last SUCCESS. `checkedAt` wins per account, so a failed check after an old success is reported as
// the newer instant the human actually observed rather than the older green one — and an absent,
// empty or unparseable `checkedAt` falls back to the legacy `verifiedAt`. An unparseable value is
// never taken as fresh, so a hand-edited file cannot make the connection look more recent than it is.
function lastCheckedAt(accounts) {
  let bestMs = -Infinity;
  for (const account of accounts) {
    const observed = canonicalStamp(account.checkedAt) || canonicalStamp(account.verifiedAt);
    if (observed === null) continue;
    const ms = Date.parse(observed);
    if (ms > bestMs) bestMs = ms;
  }
  return bestMs === -Infinity ? null : new Date(bestMs).toISOString();
}

// The aggregate state machine:
//   no enabled account                          -> disabled
//   every enabled account permanently invalid   -> reconnect_required
//   every enabled account last observed usable  -> ok
//   mixed / never verified / transport-CLI fail -> degraded
//
// Pure: it reads the snapshot it is handed and calls nothing.
function summarizeGithubSnapshot(snapshot, { mcpAvailable = false } = {}) {
  const enabled = enabledAccounts(snapshot);
  const detail = emptyDetail(snapshot ? snapshot.ownerMachineId : null);
  detail.accounts = enabled.length;
  detail.usableAccounts = enabled.filter((account) => account.lastApiOutcome === API_OK).length;
  detail.configuredAccounts = enabled.filter((account) => isConfigured(snapshot, account)).length;
  detail.lastCheckedAt = lastCheckedAt(enabled);
  detail.revision = snapshotRevision(snapshot);
  detail.cliConfigured = Boolean(snapshot && snapshot.nativeGh
    && typeof snapshot.nativeGh.version === 'string' && snapshot.nativeGh.version !== '');
  // Only the literal `true` fact turns this on: 'unknown' and 'unavailable' both publish false,
  // so a caller that cannot read the registry never looks green.
  detail.mcpAvailable = mcpAvailable === true;

  if (enabled.length === 0) return { state: 'disabled', error: null, detail };

  const failed = enabled.filter((account) => PERMANENTLY_INVALID.has(account.lastApiOutcome));
  if (failed.length === enabled.length) {
    // Every account needs a human: a known permanent code is preserved, anything else reports the
    // branch's own static code rather than echoing stored text.
    return {
      state: 'reconnect_required',
      error: publicErrorCode(failed[0].lastApiOutcome, 'reconnect_required'),
      detail,
    };
  }
  if (failed.length === 0 && detail.usableAccounts === enabled.length) {
    return { state: 'ok', error: null, detail };
  }
  // Mixed health, or an account nobody has verified yet (which is also where an account-carried
  // transport/CLI failure code lands) -- advisory, never a green pill.
  const reason = failed.length > 0
    ? failed[0].lastApiOutcome
    : (enabled.find((account) => account.lastApiOutcome !== API_OK) || {}).lastApiOutcome;
  return { state: 'degraded', error: publicOutcome(reason), detail };
}

// Build the probe's github inspector over ONE account store.
//
// The store is the metadata owner (packages/agent/github/accounts.js); this module only reads its
// snapshot. A metadata world we cannot read at all -- a malformed file, a metadata file owned by
// another machine, an unreadable owned root -- is a SAFE `degraded`: the record must never claim
// a verification it did not observe, and the scheduler must never turn a broken file into a
// green connection.
function createGithubConnectionInspector({ store, getMcpAvailability = null } = {}) {
  if (!store || typeof store.getSnapshot !== 'function') {
    throw new TypeError('github connection inspector requires a store with getSnapshot()');
  }
  // The registry read is a LOCAL, in-process, metadata-only fact. It is read lazily (after the
  // snapshot, never at import) and a registry we cannot read is simply not registered.
  const readMcpAvailability = typeof getMcpAvailability === 'function' ? getMcpAvailability : getGithubMcpAvailability;
  return async function inspectGithub() {
    let snapshot;
    try {
      snapshot = await store.getSnapshot();
    } catch (error) {
      // A code we own is published; anything else — a raw message, a secret- or code-shaped
      // string — collapses to the static configuration-conflict code.
      return {
        state: 'degraded',
        error: publicErrorCode(error && error.code, 'github_config_conflict'),
        detail: emptyDetail(null),
      };
    }
    let mcpAvailable = false;
    try {
      mcpAvailable = await readMcpAvailability() === MCP_AVAILABLE;
    } catch (error) {
      // An unreadable registration world is "not registered", never an optimistic green.
      void error;
      mcpAvailable = false;
    }
    return summarizeGithubSnapshot(snapshot, { mcpAvailable });
  };
}

module.exports = {
  createGithubConnectionInspector,
  summarizeGithubSnapshot,
  MCP_AVAILABLE,
  MCP_UNAVAILABLE,
  MCP_UNKNOWN,
  GITHUB_MCP_TOOL_NAMES,
  getGithubMcpAvailability,
  emptyDetail,
  snapshotRevision,
  canonicalStamp,
  publicErrorCode,
  publicOutcome,
  PERMANENTLY_INVALID,
  API_OK,
};
