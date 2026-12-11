'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const functions2 = require('../parts/02-functions');
const path = require('path');
const { isWindows } = require('@memda/shared/platform/secure-fs');
const MEMDA_SERVER_NAME = 'memda';
const AGENT_INSTRUCTIONS_BEGIN = '<!-- memda-memory-routing:start -->';
const AGENT_INSTRUCTIONS_END = '<!-- memda-memory-routing:end -->';







{ const __split_t = require('child_process'); S.spawn = __split_t.spawn; }
// The ownership gate + the ONE gateway-location resolver live in lib/mcp-ownership.js (this file is
// frozen and only shrinks, so it just calls into it).
{ const __split_t = require('../../mcp-ownership'); S.gatewayPathsFor = __split_t.gatewayPathsFor; S.ownRuntimeAuthority = __split_t.ownRuntimeAuthority; S.memdaMcpStdioScript = __split_t.memdaMcpStdioScript; }
{ const __split_t = require('@memda/shared/owner-write-safety'); S.isWritableOnlyByOwner = __split_t.isWritableOnlyByOwner; }
{ const __split_t = require('../../client-config-lock'); S.assertNotReserved = __split_t.assertNotReserved; S.withClientConfigLock = __split_t.withClientConfigLock; S.captureClientConfigFile = __split_t.captureClientConfigFile; }
// The ONE narrow own managed-runtime/script authority producer. It consumes
// the canonical shared readers literally; requiring it here has no filesystem/probe/child effect.
{ const __split_t = require('../../mcp-own-authority'); S.assertOwnManagedRuntimeSelection = __split_t.assertOwnManagedRuntimeSelection; S.captureOwnManagedRuntime = __split_t.captureOwnManagedRuntime; S.isMcpOwnAuthorityError = __split_t.isMcpOwnAuthorityError; S.verifyOwnManagedRuntimeAsync = __split_t.verifyOwnManagedRuntimeAsync; }

// The own runtime/script authority is built HERE, over THIS file's LOAD-TIME managed-runtime
// reader: tests/tests-integration/mcp-inject.test.js busts this module from the require cache and swaps
// ./mcp-own-authority, and the fresh instance must pick up the seam (lib/mcp-ownership.js owns the body).
{ const __split_t = S.ownRuntimeAuthority(S.captureOwnManagedRuntime); S.OWN_RUNTIME_CONTEXT = __split_t.OWN_RUNTIME_CONTEXT; S.captureOwnRuntime = __split_t.captureOwnRuntime; S.ownRuntimeRefusal = __split_t.ownRuntimeRefusal; S.scopedOwnRuntime = __split_t.scopedOwnRuntime; S.ownStdioScript = __split_t.ownStdioScript; }
// The ONE pure parser/source-edit/error owner. Both
// parsers stay lazy inside it, so importing this module never loads a parser.
{ const __split_t = require('../../mcp-client-config'); S.CODEX_SHARED_CONTROLS = __split_t.CODEX_SHARED_CONTROLS; S.ClientConfigError = __split_t.ClientConfigError; S.OPERATIONS = __split_t.OPERATIONS; S.applySourceEdits = __split_t.applySourceEdits; S.asClient = __split_t.asClient; S.attributionOptions = __split_t.attributionOptions; S.buildOwnershipManifest = __split_t.buildOwnershipManifest; S.emptyJsonDocumentText = __split_t.emptyJsonDocumentText; S.creationBoundaryEvidence = __split_t.creationBoundaryEvidence; S.entryEvidence = __split_t.entryEvidence; S.entryMatchesEmitted = __split_t.entryMatchesEmitted; S.isClientConfigError = __split_t.isClientConfigError; S.isSupportedCodexControl = __split_t.isSupportedCodexControl; S.isPlainObject = __split_t.isPlainObject; S.parseClientConfig = __split_t.parseClientConfig; S.validateOwnershipManifest = __split_t.validateOwnershipManifest; }
// The managed block is built by the light protocol leaf, which owns
// the shared text (memory routing + the same delegation guidance the MCP `initialize` serves).
{ const __split_t = require('../../../mcp-protocol-contract'); S.buildManagedAgentInstructions = __split_t.buildManagedAgentInstructions; }




S.MEMDA_MCP_TRANSPORTS = Object.freeze({
  STDIO: 'stdio',
  HTTP: 'http',
});

// `platforms` names the platforms whose config layout an entry knows. Only the desktop
// client needs it — its path here is the macOS layout (`Library/Application Support/Claude/...`).
// Windows is the platform this filter exists for: the desktop client lives there, so such an
// entry is simply not offered. Every other platform keeps
// today's table unchanged, macOS and Linux alike: `_targetBase` resolves the same POSIX-relative
// path on both, and the ownership/attribution tests pin it. `isWindows` is the seam's own
// predicate, so this file never spells the comparison; the platform is injectable for tests.
function mcpTargetsForPlatform(platform = process.platform) {
  if (!isWindows(platform)) return MCP_TARGET_TABLE;
  return MCP_TARGET_TABLE.filter((target) => !target.platforms || target.platforms.includes(platform));
}

const MCP_TARGET_TABLE = Object.freeze([
  { id: 'claude-code-user', tool: 'Claude Code User', configPath: '.claude.json', detectPath: '.claude.json', kind: 'json' },
  { id: 'claude-code-project', tool: 'Claude Code Project', configPath: '.mcp.json', detectPath: '.', kind: 'json', base: 'project', explicit: true },
  { id: 'codex', tool: 'Codex', configPath: '.codex/config.toml', detectPath: '.codex', kind: 'codex-toml' },
  { id: 'cursor', tool: 'Cursor', configPath: '.cursor/mcp.json', detectPath: '.cursor', kind: 'json' },
  { id: 'windsurf', tool: 'Windsurf', configPath: '.codeium/windsurf/mcp_config.json', detectPath: '.codeium/windsurf', kind: 'json' },
  { id: 'claude-desktop', tool: 'Claude Desktop', platforms: ['darwin'], configPath: 'Library/Application Support/Claude/claude_desktop_config.json', detectPath: 'Library/Application Support/Claude', kind: 'json' },
]);

S.MCP_TARGETS = Object.freeze(mcpTargetsForPlatform());

// Every ensure TARGET is worth NAMING when it refuses, so each MCP_TARGETS
// id maps onto exactly one token of the leaf's fixed client vocabulary
// (mcp-client-config.js CLIENT_CONFIG_CLIENTS); `asClient` carries that token
// onto whatever owned refusal the target's capture/parse/plan raises. The
// mapping is TOTAL over MCP_TARGETS on purpose — a new target id with no token
// here fails the coverage test in
// tests/client-config-error-attribution.test.js instead of inventing one, and
// `_targetClient` refuses at runtime rather than returning an unmapped value.
S.MCP_TARGET_CLIENTS = Object.freeze({
  'claude-code-user': 'claude-code',
  'claude-code-project': 'claude-code',
  codex: 'codex',
  cursor: 'cursor',
  windsurf: 'windsurf',
  'claude-desktop': 'claude-desktop',
});

S.AGENT_INSTRUCTION_TARGETS = Object.freeze([
  {
    id: 'claude-code-instructions',
    tool: 'Claude Code Memory Instructions',
    instructionPath: '.claude/CLAUDE.md',
    detectPaths: ['.claude', '.claude.json'],
  },
  {
    id: 'codex-instructions',
    tool: 'Codex Memory Instructions',
    instructionPath: '.codex/AGENTS.md',
    detectPaths: ['.codex'],
  },
]);

S._OWN_JSON_ENTRY_FIELDS = new Set(['type', 'command', 'args']);

// Moved to the shared leaf
// lib/mcp-auto-config-policy.js — lib/mcp-gateway-migrate.js required THIS module back
// (a 2-file cycle) purely to reach getMcpAutoConfigSkipReason; both sides now depend
// downward on the leaf instead.
{ const __split_t = require('../../mcp-auto-config-policy'); S.getMcpAutoConfigSkipReason = __split_t.getMcpAutoConfigSkipReason; }

// The user can remove the memda MCP server
// from a client config by hand; without a tombstone, the very next
// ensureMcpIntegrations() pass (server boot, CTM's memda-mcp-auto-config.js,
// or the /mcp/inject route) silently re-adds it, undoing the removal. The
// tombstone file records "the user removed memda from target X" so the
// per-target ensure can skip re-adding it while it's genuinely absent. It is
// written by the user or the runbook — this module only reads it.
S.MCP_TOMBSTONES_RELATIVE_PATH = path.join('.memda', 'mcp-removed.json');
S._tombstoneWarnedOnce = false;

{ const __split_t = require('../../stdio-proxy-env'); S.CODEX_STDIO_ENV_VARS = __split_t.STDIO_PROXY_CALLER_ENV; }

S.CODEX_OWN_TABLE = Object.freeze(['mcp_servers', MEMDA_SERVER_NAME]);
S._CODEX_OWN_TRANSPORT_FIELDS = Object.freeze(['command', 'args', 'env_vars']);
// Finite historical Codex env_vars spellings: ABSENT, the
// two identity names, or the authoritative current three-name array. Empty,
// reordered, duplicated or extra names refuse — an own-proxy exception only.
S.CODEX_ENV_VAR_VARIANTS = Object.freeze([
  Object.freeze(['CTM_SESSION_ID', 'CODEX_THREAD_ID']),
  Object.freeze(S.CODEX_STDIO_ENV_VARS.slice()),
]);

// ONE public operation hold covers target detection,
// reads, tombstones, session-plugin discovery and the ENTIRE plan; every write
// happens only after all selected targets planned successfully. Private
// unlocked collaborators are used throughout — no public lock wrapper is ever
// called while held, and the old Promise.all per-target independent holds are
// gone. A later genuine IO failure stops subsequent effects and reports
// partial progress; there is no cross-file atomicity or blind-rollback claim.

/* ── The operation-scoped prior-emitted ownership proof ─────────────────────────
 * A legitimate runtime-version transition (the raw managed Node executable changed, the stable script
 * spelling did not) may not be inferred from "this absolute command looks like a Node". It is
 * admitted ONLY when an EARLIER `ensure-memda-entry` snapshot proves this product emitted the exact
 * entry the client config still holds, for the SAME client/scope/name/selector and the SAME physical
 * target file. The reader is deliberately narrow:
 *   * operation-scoped: only `ensure-memda-entry` records are ever consulted; gateway-enable and
 *     plugin-override records (and any unknown operation) are closed and skipped, never repurposed;
 *   * newest MATCHING record, not the newest record: an unrelated later snapshot for another client
 *     (however many of them exist) does not hide the right prior record. There is NO count bound —
 *     an arbitrary cap would let unrelated user operations hide a valid ownership proof, and it
 *     bounds nothing, because the directory listing already reads every name before any filtering;
 *   * the manifest is read through the EXISTING capture/lock owner (`captureClientConfigFile`) under
 *     the caller's ONE global hold, with the existing private-directory admission law applied
 *     read-only (planning never creates a directory) and the existing schema validator;
 *   * the relied-upon source stays OPEN: it is revalidated at the existing PRE-EFFECT boundary and
 *     closed exactly once by the existing `finally`. No new FD reader, IO manager or ledger exists.
 * The manifest DATA itself grants nothing: ownership comes from the record's own emitted bytes
 * matching the CURRENT source bytes plus the physical binding.
 */


S.__module.exports = {
  AGENT_INSTRUCTION_TARGETS: S.AGENT_INSTRUCTION_TARGETS,
  AGENT_INSTRUCTIONS_BEGIN,
  AGENT_INSTRUCTIONS_END,
  MCP_TARGETS: S.MCP_TARGETS,
  MCP_TARGET_CLIENTS: S.MCP_TARGET_CLIENTS,
  // The platform-filtered table view. `MCP_TARGETS` is this view for the live platform;
  // the function is exported so a POSIX test can drive the win32 branch.
  mcpTargetsForPlatform,
  ensureFailureMessage: functions1.ensureFailureMessage,
  MEMDA_SERVER_NAME,
  detectAgentMemoryInstructions: functions1.detectAgentMemoryInstructions,
  detectMcpIntegrations: functions2.detectMcpIntegrations,
  ensureAgentMemoryInstructions: functions2.ensureAgentMemoryInstructions,
  ensureMcpIntegrations: functions2.ensureMcpIntegrations,
  getMcpAutoConfigSkipReason: S.getMcpAutoConfigSkipReason,
  injectMcpConfigs: functions2.injectMcpConfigs,
  ownStdioScript: S.ownStdioScript,
  readMcpTombstones: functions1.readMcpTombstones,
  testMemdaMcpEndpoint: functions2.testMemdaMcpEndpoint,
  testMemdaMcpStdio: functions2.testMemdaMcpStdio,
  memdaAgentMemoryInstructions: functions1.memdaAgentMemoryInstructions,
  memdaMcpConfig: functions1.memdaMcpConfig,
  memdaMcpStdioConfig: functions1.memdaMcpStdioConfig,
  memdaMcpStdioScript: S.memdaMcpStdioScript,
  memdaMcpUrl: functions1.memdaMcpUrl,
};