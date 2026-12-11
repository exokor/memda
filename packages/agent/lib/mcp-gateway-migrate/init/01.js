'use strict';
const S = require('../state');
const isGateway = require('../parts/01-is-gateway');
const settleAcquired = require('../parts/02-settle-acquired');
const DEFAULT_GATEWAY_PORT = 3458;



// Discovery + migration between the
// user's per-client stdio MCP entries and the shared gateway.
//
// Reuses packages/agent/lib/mcp-integration.js's writer idioms (MCP_TARGETS, the JSON
// {type:'http', url} shape, the codex TOML block upsert/extraction helpers)
// rather than duplicating TOML escaping — mcp-integration.js already solved
// that for Memda's own entry.
//
// BYTE-IDENTICAL REVERSIBILITY (the load-bearing gate): rather than
// parse-modify-reserialize a whole config file (which can silently reformat
// untouched bytes — different key order, spacing, trailing newline), every
// rewrite here is a RAW TEXT SPLICE: locate the exact byte span of just the
// entry being touched (via a span-tracking JSON reader for .claude.json, and
// a block regex for codex's TOML), replace only that span, and leave every
// other byte in the file untouched. Snapshot captures the ORIGINAL raw span
// text per entry; disable() splices that exact original text back into the
// (now-migrated) current span. Because only the identified spans are ever
// touched, an entry nobody asked to migrate — sendgrid, pagerduty-mcp,
// node_repl, Memda's own already-HTTP entry, any manually-added
// server between enable and disable — is never rewritten and its bytes never
// move.




// Shared leaf — see lib/mcp-integration.js's
// comment on the same require for why this no longer points at mcp-integration.js.
{ const __split_t = require('../../mcp-auto-config-policy'); S.getMcpAutoConfigSkipReason = __split_t.getMcpAutoConfigSkipReason; }
{ const __split_t = require('../../client-config-lock'); S.withClientConfigLock = __split_t.withClientConfigLock; S.captureClientConfigFile = __split_t.captureClientConfigFile; }
{ const __split_t = require('../../mcp-gateway-config-file'); S.writeGatewayConfigFile = __split_t.writeGatewayConfigFile; }
// The ONE gateway-location resolver now lives in lib/mcp-ownership.js (this file is frozen and only
// shrinks): MEMDA_MCP_GATEWAY_CONFIG when an instance pins its own config, else ~/.memda.
{ const __split_t = require('../../mcp-ownership'); S._gatewayConfigPath = __split_t.gatewayConfigPath; S._liveDataRoot = __split_t.liveDataRoot; S._snapshotRoot = __split_t.snapshotRoot; }
// The shared pure leaf owns parsing, source-region
// selection, validated edits, the fixed error vocabulary and ownership evidence.
// No second parser, no regex TOML reader, no whole-document serializer.
{ const __split_t = require('../../mcp-client-config'); S.ClientConfigError = __split_t.ClientConfigError; S.OPERATIONS = __split_t.OPERATIONS; S.SECONDARY_CODES = __split_t.SECONDARY_CODES; S.SECONDARY_PHASES = __split_t.SECONDARY_PHASES; S.admitThirdPartyMigrationTuple = __split_t.admitThirdPartyMigrationTuple; S.applySourceEdits = __split_t.applySourceEdits; S.asClient = __split_t.asClient; S.attributionOptions = __split_t.attributionOptions; S.buildOwnershipManifest = __split_t.buildOwnershipManifest; S.deepEqualJson = __split_t.deepEqualJson; S.creationBoundaryEvidence = __split_t.creationBoundaryEvidence; S.entryEvidence = __split_t.entryEvidence; S.isClientConfigError = __split_t.isClientConfigError; S.isPlainObject = __split_t.isPlainObject; S.isSupportedClaudeControl = __split_t.isSupportedClaudeControl; S.isSupportedCodexControl = __split_t.isSupportedCodexControl; S.parseClientConfig = __split_t.parseClientConfig; S.planEntryRestore = __split_t.planEntryRestore; S.validateOwnershipManifest = __split_t.validateOwnershipManifest; }

// The managed set. Memda's own entry is already HTTP and is
// deliberately excluded here — this module only ever touches THIRD-PARTY
// stdio entries. sendgrid/pagerduty-mcp/node_repl and any url-form entry stay
// untouched unless the user later adds them to the gateway config by
// hand. Built-ins below; plugins add more via packages/shared/plugin-host
// api.mcp.registerManagedServer() (read live through managedServers()).
S.BUILTIN_MANAGED_SERVERS = Object.freeze(['codebase-memory-mcp', 'context7', 'playwright']);

S.BUILTIN_SERVER_CLASS_DEFAULTS = Object.freeze({ playwright: 'per-session', 'codebase-memory-mcp': 'shared', context7: 'shared' });

// Validate the ORIGINAL affected entry as a whole, with the shared
// native control validators, BEFORE any transport projection. A field the
// contract does not support is a refusal — never silently dropped.
S.CLAUDE_MIGRATION_TRANSPORT_FIELDS = Object.freeze(['type', 'command', 'args', 'env', 'cwd']);
S.CODEX_MIGRATION_TRANSPORT_FIELDS = Object.freeze(['type', 'command', 'args', 'env', 'env_vars', 'cwd']);

S.CODEX_TRANSPORT_FIELDS = Object.freeze(['type', 'command', 'args', 'env', 'env_vars', 'cwd']);

// ---------------------------------------------------------------------------
// ONE settlement owner for a migration operation's acquired captures (enable
// and disable share it). It is deliberately narrow: a pure function over the
// operation's OWN `acquired` array — no module-global registry, no lock, no
// public call, no reentrancy.
//
// The failure it repairs: the old `finally` loops DISCARDED both a thrown close
// failure and a source's normal `{ ok: false, issues }` RETURN. A capture's
// close() reports a real failure by RETURNING it, so a discarded return is a
// lost cleanup fact — the operation reported success while a directory handle
// it owned was never successfully closed.
// ---------------------------------------------------------------------------

S._CLEANUP_PHASE_SET = new Set(S.SECONDARY_PHASES);
S._CLEANUP_CODE_SET = new Set(S.SECONDARY_CODES);

S.__module.exports = {
  // Live views (getters) so a destructured import made after plugins load sees them.
  get MANAGED_SERVERS() { return isGateway.managedServers(); },
  get SERVER_CLASS_DEFAULTS() { return isGateway.serverClassDefaults(); },
  BUILTIN_MANAGED_SERVERS: S.BUILTIN_MANAGED_SERVERS,
  managedServers: isGateway.managedServers,
  serverClassDefaults: isGateway.serverClassDefaults,
  DEFAULT_GATEWAY_PORT,
  discoverMigratableServers: isGateway.discoverMigratableServers,
  discoverPluginProvidedServers: settleAcquired.discoverPluginProvidedServers,
  buildGatewayConfig: isGateway.buildGatewayConfig,
  writeGatewayConfig: isGateway.writeGatewayConfig,
  readGatewayConfig: isGateway.readGatewayConfig,
  enableGateway: settleAcquired.enableGateway,
  disableGateway: settleAcquired.disableGateway,
  applyPluginOverrides: settleAcquired.applyPluginOverrides,
  revertPluginOverrides: settleAcquired.revertPluginOverrides,
  gatewayStatus: settleAcquired.gatewayStatus,
  bootAutoMigrate: settleAcquired.bootAutoMigrate,
  _gatewayConfigPath: S._gatewayConfigPath,
  _snapshotRoot: S._snapshotRoot,
};