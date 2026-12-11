'use strict';

// The ONE place that knows how to mount the `ctm-chrome` stdio shim
// (`bin/ctm-chrome-mcp.js`) on a delegated WORKER's launch, one entry per harness.
//
// A worker gets the door ONLY when its lead passed `browser: true` ("a delegated worker gets it
// only when the lead passes browser: true"). The default worker argv is then byte-for-byte unchanged
// — every builder below is a no-op for an absent mount.
//
// The shim's argv carries the token PATH only, never the token bytes: argv is
// world-readable via `ps`, while the token lives 0600 under a 0700 dir. So the spec this module
// builds names `<dataDir>/chrome-door/tokens/<ctmSessionId>` and nothing else.

const path = require('node:path');
const { strFlag } = require('../env-flags');

// The server name every harness sees, and the Claude tool-name prefix the allow-list uses.
const CHROME_SERVER_NAME = 'ctm-chrome';
const CLAUDE_TOOL_ALLOW = `mcp__${CHROME_SERVER_NAME}`;
// The repo-relative shim path; the mount command is the PINNED node abs path (`process.execPath`),
// never a bare `node` — a worker's PATH is not guaranteed to be CTM's.
const SHIM_REL = path.join('packages', 'ctm', 'bin', 'ctm-chrome-mcp.js');
const DEFAULT_CTM_PORT = 3456;

/** The absolute shim path for a repo root (`<repoRoot>/packages/ctm/bin/ctm-chrome-mcp.js`). */
function shimPathFor(repoRoot) {
  return path.join(String(repoRoot || ''), SHIM_REL);
}

/** This CTM's own port: CTM_PORT (a dev instance sets DEV_CTM_PORT), else the 3456 default. */
function ctmPort() {
  const raw = strFlag('CTM_PORT', '') || strFlag('DEV_CTM_PORT', '') || '';
  const n = Number(String(raw || '').trim());
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_CTM_PORT;
}

/** The loopback CTM base URL the shim posts to. */
function ctmUrlFor(port) {
  return `http://127.0.0.1:${Number(port) || DEFAULT_CTM_PORT}`;
}

// The two facts that name THIS CTM's own UI as a
// door target — the HTTP port it answers on and its canonical public origin. The local-host rule
// (localhost / 127.0.0.1 / [::1] / *.localhost, on the CTM's own port) lives in the pure policy
// (lib/chrome-door/policy.js#isCtmSelfOrigin); here we only READ the two facts, through
// lib/env-flags.js (the ONE parser, tools/flag-lint.js), so a caller can inject them and the policy
// stays pure. `ctmPort()` already mirrors lib/server-config.js's `CTM_PORT || 3456` and honours the
// dev instance's `DEV_CTM_PORT` (dev.sh exports CTM_PORT=$DEV_CTM_PORT).
/** This CTM's canonical public origin, or '' when unset. */
function canonicalPublicOrigin() {
  return strFlag('CTM_CANONICAL_PUBLIC_ORIGIN', '') || '';
}

/** The `{ctmPort, ctmCanonicalOrigin}` pair the chrome-door policy refuses self-targets from. */
function ctmSelfOriginOptions() {
  return { ctmPort: ctmPort(), ctmCanonicalOrigin: canonicalPublicOrigin() };
}

/**
 * Build the ONE mount descriptor every harness builder reads. `tokenPath` is the capability FILE.
 * The token's bytes never enter this object.
 *
 * @param {{ repoRoot?: string, tokenPath: string, port?: number, nodePath?: string }} input
 * @returns {{ serverName: string, command: string, args: string[], tokenPath: string, ctmUrl: string }}
 */
function buildChromeMount({ repoRoot, tokenPath, port, nodePath } = {}) {
  const root = String(repoRoot || path.resolve(__dirname, '..', '..', '..', '..'));
  const file = String(tokenPath || '');
  if (!file) throw new TypeError('buildChromeMount: tokenPath is required');
  const url = ctmUrlFor(port === undefined ? ctmPort() : port);
  return {
    serverName: CHROME_SERVER_NAME,
    command: String(nodePath || process.execPath),
    args: [shimPathFor(root), '--token-file', file, '--ctm-url', url],
    tokenPath: file,
    ctmUrl: url,
  };
}

/** The Claude `--mcp-config` entry for a mount: a stdio server (`{type:'stdio', command, args}`). */
function claudeServerEntry(mount) {
  return { type: 'stdio', command: mount.command, args: mount.args.slice() };
}

/**
 * The Codex `-c` argv fragments for a mount: a `command=` key then an `args=` key.
 * The caller places these AFTER the `-c mcp_servers={}` empty-table pin: the pin clears
 * the table, then these two dotted keys add exactly one server.
 */
function codexChromeArgs(mount) {
  if (!mount) return [];
  return [
    '-c', `mcp_servers.${mount.serverName}.command=${JSON.stringify(mount.command)}`,
    '-c', `mcp_servers.${mount.serverName}.args=${JSON.stringify(mount.args)}`,
  ];
}

/** The ACP entry for a dsh mount: `{name, command, args, env: []}`. */
function dshServerEntry(mount) {
  return { name: mount.serverName, command: mount.command, args: mount.args.slice(), env: [] };
}

/** Merge a mount into a Claude `mcpServers` map (name-keyed), returning a NEW map. */
function mergeClaudeMcpServers(mcpServers, mount) {
  const base = mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers) ? mcpServers : {};
  if (!mount) return { ...base };
  return { ...base, [mount.serverName]: claudeServerEntry(mount) };
}

/**
 * Add the door's whole-server Claude allow name to an allowed-tools list (implementation and review
 * profiles alike), returning a NEW list. Idempotent.
 */
function withChromeAllowedTool(allowedTools, mount) {
  const list = Array.isArray(allowedTools) ? allowedTools.slice() : [];
  if (!mount) return list;
  return list.includes(CLAUDE_TOOL_ALLOW) ? list : [...list, CLAUDE_TOOL_ALLOW];
}

/** Merge a mount into a dsh/CTM normalized MCP map (name-keyed), returning a NEW map. */
function mergeDshMcpServers(mcpServers, mount) {
  const base = mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers) ? mcpServers : {};
  if (!mount) return { ...base };
  return { ...base, [mount.serverName]: dshServerEntry(mount) };
}

module.exports = {
  CHROME_SERVER_NAME,
  CLAUDE_TOOL_ALLOW,
  SHIM_REL,
  DEFAULT_CTM_PORT,
  shimPathFor,
  ctmPort,
  ctmUrlFor,
  canonicalPublicOrigin,
  ctmSelfOriginOptions,
  buildChromeMount,
  claudeServerEntry,
  codexChromeArgs,
  dshServerEntry,
  mergeClaudeMcpServers,
  withChromeAllowedTool,
  mergeDshMcpServers,
};
