'use strict';

// The ONE place that knows how
// to mount the `ctm-probe` stdio shim (`bin/ctm-probe-mcp.js`) on a delegated WORKER's launch — the
// exact mirror of lib/chrome-door/mount.js, one subsystem over, and the same split of labour: the
// mount pieces live HERE, and the frozen launch builder
// (lib/create/resolve-launch-params.js#resolveWorkerLaunchParams) only ever makes ONE call per harness.
//
// Identity by capability file, not by argument (on the chrome door's own precedent): CTM mints
// ONE token per worker session at spawn (lib/lane-probe/tokens.js#mintProbeToken) and the shim's argv
// carries the token PATH only — never the token bytes (argv is world-readable via `ps`, while
// the file is 0600 under a 0700 dir). The descriptor is built by
// lib/session-create/worker-creation-policy.js#_prepareProbeDoor and reaches the launch as `opts.probe`
// (`null` when CTM_PROBE_DOOR is off, when the harness mounts no MCP servers, or when the mint failed).
//
// Every builder is a NO-OP for an absent mount, so a worker without the door keeps a byte-identical
// argv, MCP map and allow-list. The per-harness helpers at the bottom fold the CHROME door
// (`opts.chrome`) into that same expression, so one call site wires every door its harness can
// carry and no door order is decided twice.

const path = require('node:path');
// lib -> lib is allowed by lint/dependency-rules.json (ladder "backend": `lib` may import `lib`), and
// this is the same seam rather than a second one: the port, the Claude entry shape and the codex `-c`
// arg shape all come from the chrome door's mount, never re-derived here.
const {
  mergeClaudeMcpServers, withChromeAllowedTool, codexChromeArgs, mergeDshMcpServers, ctmPort,
} = require('../chrome-door/mount');
// The ONE
// related-sites flag reader. lib -> lib is allowed by lint/dependency-rules.json. The flag is read at
// CALL time, so `buildProbeMount` reflects whatever the operator set before boot.
const { relatedSitesEnabled } = require('../lane-review/final-review-flag');

// The argv flag the shim reads to list/serve the second tool. CTM decides at launch (the shim
// never reads CTM's env — a harness may not pass it through), and the door route checks the flag too,
// so a stale shim cannot bypass it.
const RELATED_SITES_ARG = '--related-sites';

// The server name every harness sees, and the Claude tool-name prefix the allow-list uses.
const PROBE_SERVER_NAME = 'ctm-probe';
const PROBE_CLAUDE_TOOL_ALLOW = `mcp__${PROBE_SERVER_NAME}`;
// The repo-relative shim path; the mount command is the PINNED node abs path (`process.execPath`),
// never a bare `node` — a worker's PATH is not guaranteed to be CTM's.
const PROBE_SHIM_REL = path.join('packages', 'ctm', 'bin', 'ctm-probe-mcp.js');

/** The absolute probe shim path for a repo root. */
function probeShimPathFor(repoRoot) {
  return path.join(String(repoRoot || ''), PROBE_SHIM_REL);
}

/**
 * Build the ONE probe-door mount descriptor every harness builder reads. The port is this CTM's own
 * (`lib/chrome-door/mount.js#ctmPort`: `CTM_PORT`, else a dev instance's `DEV_CTM_PORT`, else 3456) —
 * the probe shim POSTs to `http://127.0.0.1:<port>/api/lane-probe/run`.
 *
 * @param {{ repoRoot?: string, tokenPath: string, port?: number, nodePath?: string }} input
 * @returns {{ serverName: string, command: string, args: string[], tokenPath: string, port: number }}
 */
function buildProbeMount({ repoRoot, tokenPath, port, nodePath } = {}) {
  const root = String(repoRoot || path.resolve(__dirname, '..', '..', '..', '..'));
  const file = String(tokenPath || '');
  if (!file) throw new TypeError('buildProbeMount: tokenPath is required');
  const resolvedPort = port === undefined ? ctmPort() : Number(port);
  const args = [probeShimPathFor(root), '--token-file', file, '--port', String(resolvedPort)];
  // With CTM_RELATED_SITES off the descriptor is byte-identical to the pre-change base — the
  // trailing flag is the ONLY difference when it is on.
  if (relatedSitesEnabled()) args.push(RELATED_SITES_ARG);
  return {
    serverName: PROBE_SERVER_NAME,
    command: String(nodePath || process.execPath),
    args,
    tokenPath: file,
    port: resolvedPort,
  };
}

/** The Claude `--mcp-config` entry for a probe mount (`{type:'stdio', command, args}`). */
function probeClaudeServerEntry(mount) {
  return { type: 'stdio', command: mount.command, args: mount.args.slice() };
}

/**
 * The Codex `-c` argv fragments for a probe mount, same shape and same ordering rule as
 * `codexChromeArgs`: they must land AFTER the `-c mcp_servers={}` empty-table pin, which clears the
 * table, so the effective `mcp_servers` is exactly the doors that were mounted.
 */
function probeCodexArgs(mount) {
  if (!mount) return [];
  return [
    '-c', `mcp_servers.${mount.serverName}.command=${JSON.stringify(mount.command)}`,
    '-c', `mcp_servers.${mount.serverName}.args=${JSON.stringify(mount.args)}`,
  ];
}

/** The ACP entry for a dsh probe mount: `{name, command, args, env: []}`. */
function probeDshServerEntry(mount) {
  return { name: mount.serverName, command: mount.command, args: mount.args.slice(), env: [] };
}

/** Merge a probe mount into a Claude `mcpServers` map (name-keyed), returning a NEW map. */
function mergeProbeClaudeMcpServers(mcpServers, mount) {
  const base = mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers) ? mcpServers : {};
  if (!mount) return { ...base };
  return { ...base, [mount.serverName]: probeClaudeServerEntry(mount) };
}

/**
 * Add the probe door's whole-server Claude allow name to an allowed-tools list — for BOTH worker
 * profiles (an implementation worker's default list and a review worker's fixed list alike), returning
 * a NEW list. Idempotent. An absent mount returns the list unchanged, so the argv cannot drift.
 */
function withProbeAllowedTool(allowedTools, mount) {
  const list = Array.isArray(allowedTools) ? allowedTools.slice() : [];
  if (!mount) return list;
  return list.includes(PROBE_CLAUDE_TOOL_ALLOW) ? list : [...list, PROBE_CLAUDE_TOOL_ALLOW];
}

/** Merge a probe mount into a dsh/CTM normalized MCP map (name-keyed), returning a NEW map. */
function mergeProbeDshMcpServers(mcpServers, mount) {
  const base = mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers) ? mcpServers : {};
  if (!mount) return { ...base };
  return { ...base, [mount.serverName]: probeDshServerEntry(mount) };
}

// ---------------------------------------------------------------------------------------------
// The per-harness helpers — the ONLY names the launch builder calls, one per harness, so every door
// wiring point there is a single expression. Each takes the create request (`opts`: `mcpServers`,
// `chrome`, `probe`), tolerates every part being absent, and composes the doors in one fixed order:
// named servers first, then ctm-chrome, then ctm-probe.
// ---------------------------------------------------------------------------------------------

/** Claude `--mcp-config` map for a worker: named servers, then the doors that mounted. */
function workerClaudeMcpServers({ mcpServers, chrome, probe } = {}) {
  return mergeProbeClaudeMcpServers(mergeClaudeMcpServers(mcpServers, chrome || null), probe || null);
}

/** Claude allow-list for a worker: the profile's own base list plus every mounted door's server name. */
function workerClaudeAllowedTools(baseAllowedTools, { chrome, probe } = {}) {
  return withProbeAllowedTool(withChromeAllowedTool(baseAllowedTools, chrome || null), probe || null);
}

/** Codex `-c mcp_servers.<door>.*` fragments for a worker, in the same order (chrome, then probe). */
function workerCodexDoorArgs({ chrome, probe } = {}) {
  return [...codexChromeArgs(chrome || null), ...probeCodexArgs(probe || null)];
}

/** dsh/ACP `mcpServers` map for a worker: named servers, then the doors that mounted. */
function workerDshMcpServers({ mcpServers, chrome, probe } = {}) {
  return mergeProbeDshMcpServers(mergeDshMcpServers(mcpServers, chrome || null), probe || null);
}

module.exports = {
  PROBE_SERVER_NAME,
  PROBE_CLAUDE_TOOL_ALLOW,
  PROBE_SHIM_REL,
  RELATED_SITES_ARG,
  probeShimPathFor,
  buildProbeMount,
  probeClaudeServerEntry,
  probeCodexArgs,
  probeDshServerEntry,
  mergeProbeClaudeMcpServers,
  withProbeAllowedTool,
  mergeProbeDshMcpServers,
  workerClaudeMcpServers,
  workerClaudeAllowedTools,
  workerCodexDoorArgs,
  workerDshMcpServers,
};
