'use strict';

// The MCP ownership gate: ONE module for "may THIS instance touch the shared client-side MCP state?".
//
// Several Memda installs can share one HOME. Only the instance whose code root is registered as the
// user's `memda` bridge (or an instance that finds no `memda` registration at all) may write the
// endpoint file, rewrite the client configs, migrate the gateway or auto-configure an agent session;
// every other instance would repoint the third-party entries at its own port and strand them when it
// stops. The decision itself is made by lib/mcp-client-ownership.js; this module owns the three
// things the gate is made OF and the call sites that consume it:
//
//   * the gateway's on-disk locations (`gatewayPathsFor`/`gatewayConfigPath`/`liveDataRoot`/
//     `snapshotRoot`) — MEMDA_MCP_GATEWAY_CONFIG when an instance pins its own config, else `~/.memda`,
//     so the config file, the live-data root and the snapshot/inventory roots never disagree;
//   * the operation's own runtime/script authority (`ownStdioScript` and the private
//     OWN_RUNTIME_CONTEXT channel) — "which bridge script does THIS code root register?";
//   * the two consumers' gate steps: the boot-time gateway-migrate refusal (`gatewayMigrateRefused`)
//     and packages/agent/server.js's auto-config run (`autoConfigureOwnedMcp`).
//
// The frozen client owners (lib/mcp-integration.js, lib/mcp-gateway-migrate.js) only CALL into this
// module, never the other way round: lib/mcp-integration.js requires it for the authority factory and
// the path wrappers, lib/mcp-gateway-migrate.js for the path wrappers, lib/mcp-gateway-boot.js for the
// migrate gate — and lib/mcp-client-ownership.js already sits between them. A require of
// './mcp-integration' or './mcp-client-ownership' HERE (even lazily inside a function) would therefore
// close a require cycle, and tools/dependency-lint.js tolerates 0. The two consumer functions below
// receive those two modules from their callers (server.js, mcp-gateway-boot.js) instead.

const path = require('path');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');
const { ClientConfigError, isClientConfigError } = require('./mcp-client-config');
const { resolveRealNode } = require('./real-node');
const { captureOwnManagedRuntime } = require('./mcp-own-authority');
const { resolveGatewayPaths } = require('./mcp-gateway-paths');
const { getMcpAutoConfigSkipReason } = require('./mcp-auto-config-policy');

// ── the ONE gateway-location resolver ────────────────────────────────────────────────────────────
// Defaults match the historical `~/.memda` layout byte for byte; MEMDA_MCP_GATEWAY_CONFIG (which the
// installer sets to <data>/mcp-gateway.json) moves every root next to the pinned config.

function _home(homeDir) {
  return homeDir || homeDirectory() || process.env.USERPROFILE || '';
}

// The whole resolved location set (configPath, liveDataRoot, snapshotRoot, inventoryCachePath,
// ownedBoundary) for one HOME + env.
function gatewayPathsFor(homeDir, env = process.env) {
  return resolveGatewayPaths({ homeDir: _home(homeDir), env });
}

function gatewayConfigPath(homeDir, env = process.env) {
  return gatewayPathsFor(_home(homeDir), env).configPath;
}

function liveDataRoot(homeDir, env = process.env) {
  return gatewayPathsFor(_home(homeDir), env).liveDataRoot;
}

function snapshotRoot(homeDir, env = process.env) {
  return gatewayPathsFor(_home(homeDir), env).snapshotRoot;
}

// ── the operation's own runtime/script authority ─────────────────────────────────────
// The script this instance registers as its bridge: the runtime capture's own script (the stable
// symlinked script in a managed/slot layout, this code root's script otherwise).
function memdaMcpStdioScript() {
  return path.resolve(__dirname, '..', 'bin', 'memda-mcp-stdio.js');
}

// Build the operation's own runtime/script authority over a managed-runtime reader. The reader is a
// PARAMETER (never an import) so a consumer that swaps ./mcp-own-authority — lib/mcp-integration.js's
// test seam — still reaches the authority through the same LOAD-TIME binding it had before this code
// moved here. If it were imported here instead, a consumer reloaded from a fresh cache would keep
// calling the (cached) real reader and the seam would silently stop applying.
//
// The authority is captured ONCE per operation and threaded through the existing scoped options as a
// SYMBOL-keyed value, so it can never be supplied, spelled or serialized by a caller, an HTTP body, an
// environment variable or a client config — and no module-level cache or registry is involved.
function ownRuntimeAuthority(captureOwnManagedRuntime) {
  const OWN_RUNTIME_CONTEXT = Symbol('memda.mcp-own-runtime-context');

  // A refusal from the own authority producer is reported as ONE fixed, safe client-config code: no
  // path, role, policy, native, parser or probe text ever reaches a caller.
  function ownRuntimeRefusal(error) {
    if (isClientConfigError(error)) return error;
    return new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST');
  }

  // Capture (or reuse) the operation's own runtime/script authority. A SOURCE role keeps the existing
  // unmanaged behavior byte for byte (`resolveRealNode()` plus the caller/default script); a managed
  // (PUBLIC) role uses the verified retained runtime command and the canonical stable script, and
  // refuses any caller-named script that is not that exact spelling.
  function captureOwnRuntime(opts = {}) {
    const source = opts && typeof opts === 'object' ? opts : {};
    const provided = source[OWN_RUNTIME_CONTEXT];
    if (provided !== undefined) return provided;
    let runtime;
    try {
      runtime = captureOwnManagedRuntime({
        managedInstallRoot: source.managedInstallRoot,
        stdioScript: source.stdioScript,
      });
    } catch (error) {
      throw ownRuntimeRefusal(error);
    }
    const managed = runtime.mode === 'managed';
    const script = managed ? runtime.script : (source.stdioScript || memdaMcpStdioScript());
    const command = managed ? runtime.command : resolveRealNode();
    return Object.freeze({
      runtime,
      managed,
      command,
      script,
      authority: Object.freeze({ command, args: Object.freeze([script]), script }),
    });
  }

  function ownStdioScript(opts) {
    return captureOwnRuntime(opts).script;
  }

  // Thread a captured authority into a scoped options object, assigning it LAST.
  function scopedOwnRuntime(opts) {
    const source = opts && typeof opts === 'object' ? opts : {};
    return Object.assign({}, source, { [OWN_RUNTIME_CONTEXT]: captureOwnRuntime(source) });
  }

  return { OWN_RUNTIME_CONTEXT, captureOwnRuntime, ownRuntimeRefusal, ownStdioScript, scopedOwnRuntime };
}

// This module's own authority, over the real managed-runtime reader (a consumer that must honour a
// test seam builds its OWN via ownRuntimeAuthority()).
const defaultOwnRuntime = ownRuntimeAuthority(captureOwnManagedRuntime);

// ── the boot-time gateway-migrate gate ──────────────────────────────────────────────────────────
// One owner per HOME: an instance that does not own this user's `memda` client registration must not
// rewrite the shared client configs (or the gateway config) to point at its own gateway. Only
// consulted when the migrate step would otherwise run, so a refusal is logged once and only then; a
// SKIPPED auto-config (disabled/transient/test instance) never consults ownership at all.
//
// `ownership` (getMcpClientOwnership) and `memdaMcpUrl` are injected by the caller — see the header
// note on why this module cannot require them itself.
function gatewayMigrateRefused(env = process.env, { ownership, memdaMcpUrl } = {}) {
  if (getMcpAutoConfigSkipReason(env)) return false;
  if (typeof ownership !== 'function' || typeof memdaMcpUrl !== 'function') {
    throw new Error('gatewayMigrateRefused requires { ownership, memdaMcpUrl }');
  }
  const ownHttpUrl = memdaMcpUrl(parseInt(env.MEMDA_PORT, 10) || 3457);
  return !ownership({ ownHttpUrl }).owner;
}

// ── packages/agent/server.js's auto-config run ──────────────────────────────────────────────────────────
// The frozen server.js keeps only a thin call; the run itself (skip reasons, the ownership gate, the
// endpoint write, the post-registration re-check and the cached-decision replacement) lives here.
// `mcp` (lib/mcp-integration.js) and `ownership` (lib/mcp-client-ownership.js) are injected by
// server.js — see the header note on why this module cannot require them itself.
//
// Ordering is load-bearing in three places:
//   1. the endpoint file is written BEFORE the bridge is registered, so a client that spawns the
//      bridge right after registration never falls back to 3457;
//   2. on ownership loss — before, during or after the registration — the endpoint file THIS run wrote
//      is removed again (`removeEndpoint` only deletes a file whose pid is ours);
//   3. the process-wide ownership decision is REPLACED (not merely ignored) so later consumers
//      (the gateway migrate step, the MCP API) stop acting as owner for the rest of the process.
async function autoConfigureOwnedMcp({ mcp, ownership, port, env = process.env, homeDir, writeEndpoint, removeEndpoint } = {}) {
  const { writeMcpEndpoint, removeMcpEndpoint } = require('./mcp-endpoint-file');
  const write = writeEndpoint || writeMcpEndpoint;
  const remove = removeEndpoint || removeMcpEndpoint;
  let failureMessage = (err) => err.message;
  try {
    const {
      ensureMcpIntegrations, getMcpAutoConfigSkipReason: skipReasonFor, ensureFailureMessage, memdaMcpUrl,
    } = mcp || {};
    failureMessage = ensureFailureMessage || failureMessage;
    if (skipReasonFor(env)) return;
    const { getMcpClientOwnership, evaluateMcpClientOwnership, recordMcpClientOwnership } = ownership || {};
    const ownHttpUrl = memdaMcpUrl(port);
    if (!getMcpClientOwnership({ homeDir, ownHttpUrl }).owner) return;
    // Record the endpoint BEFORE registering the bridge (see ordering note 1).
    let wroteEndpoint = false;
    try {
      write({ memdaPort: port, ctmPort: require('./ctm-endpoint').ctmPort() });
      wroteEndpoint = true;
    } catch (err) {
      console.warn(`[memda] could not write MCP endpoint file: ${err.message}`);
    }
    // The client-config lock is taken inside ensureMcpIntegrations and is not reentrant, so the
    // ownership check and the endpoint write cannot share one hold. Instead, re-check ownership
    // (uncached) once the registration is done: if another instance took the configs in that window,
    // undo the endpoint file WE wrote so its bridge is not pointed at our port (ordering note 2).
    let results;
    try {
      results = await ensureMcpIntegrations(port, homeDir ? { homeDir } : undefined);
    } catch (err) {
      if (wroteEndpoint) remove();
      // A refused/conflicted registration usually means another instance just took the configs: refresh
      // the cached decision (ordering note 3) before reporting the failure.
      const failed = evaluateMcpClientOwnership({ homeDir, ownHttpUrl });
      if (!failed.owner) recordMcpClientOwnership(failed, { ownHttpUrl });
      throw err;
    }
    const recheck = evaluateMcpClientOwnership({ homeDir, ownHttpUrl });
    if (!recheck.owner) {
      // The boot-time decision is cached process-wide; replace it so autoMigrateMcpGateway and the MCP API stop
      // acting as owner for the rest of this process.
      recordMcpClientOwnership(recheck, { ownHttpUrl });
    }
    if (wroteEndpoint && !recheck.owner) {
      remove();
      console.warn('[memda] another instance took over this user\'s MCP client registrations during auto-config; removed the endpoint file this instance wrote');
    }
    const changed = results.filter(r => r.kind === 'mcp_config' && (r.action === 'added' || r.action === 'updated'));
    const instructionChanged = results.filter(r => r.kind === 'agent_instructions' && (r.action === 'added' || r.action === 'updated'));
    const errors = results.filter(r => r.action === 'error');
    if (changed.length) {
      console.log(`[memda] Auto-configured Memda MCP for ${changed.length} AI tool(s)`);
    }
    if (instructionChanged.length) {
      console.log(`[memda] Updated Memda memory-routing instructions for ${instructionChanged.length} AI agent(s)`);
    }
    if (errors.length) {
      console.warn(`[memda] Memda MCP auto-config skipped ${errors.length} invalid config file(s): ${errors.map(r => r.tool).join(', ')}`);
    }
  } catch (err) {
    console.warn(`[memda] Memda MCP auto-config failed: ${failureMessage(err)}`);
  }
}

module.exports = {
  autoConfigureOwnedMcp,
  gatewayConfigPath,
  gatewayMigrateRefused,
  gatewayPathsFor,
  liveDataRoot,
  ownRuntimeAuthority,
  snapshotRoot,
  memdaMcpStdioScript,
  ...defaultOwnRuntime,
};
