'use strict';

// The LEAD half of the chrome door — "Lead sessions of all three harnesses get ctm-chrome in the
// core profile". The door is also mounted on a delegated WORKER whose lead asked for
// `browser: true`; this module mounts it on the LEAD itself, on claude, codex and dsh alike.
//
// "Lead" is not a new concept here: a delegated worker's launch env carries the ONE mark the launch
// path already reads — `CTM_WORKER_AGENT` (lib/create/resolve-launch-params.js#resolveWorkerLaunchParams;
// read the same way by lib/launch-plan-worker.js#applyCodexCompactCap and set by
// lib/agent-presets.js#sanitizeInheritedAgentEnv) — and a lead's env does not. So `isWorkerEnv(env)`
// decides, never a second worker/lead authority. A worker keeps the opt-in rule.
//
// The capability file is the door's own store: `<dataDir>/chrome-door/tokens/<ctmSessionId>`, 0600 under
// 0700, and argv carries the PATH only — never the token bytes. `ensure` is idempotent, so a
// restore, a resume, an auto-restart or a CTM restart re-mounts the SAME file instead of rotating a
// capability a running shim already holds ("the token file persists across a CTM restart").
//
// Flag: CTM_CHROME_DOOR, read at CALL time through lib/env-flags.js. `0` makes every builder
// here a no-op, so every lead argv is byte-for-byte the prior build.
//
// Scope note (deliberate): the mount joins the resolved **core** profile — the default, and the one
// the acceptance sentence names ("core profile adds ctm-chrome"). An explicit 'none' profile is
// the owner asking for NO MCP servers and an explicit 'full' profile is the owner's own argv left
// untouched; neither gains a server here.

const { boolFlag } = require('../env-flags');
const mountMod = require('./mount');
const { chromeTokenStore } = require('./tokens');
const {
  MCP_PROFILE_CORE, MCP_PROFILE_FULL, CORE_MCP_SERVERS,
  resolveCoreClaudeMcpServers, claudeMcpConfigArgs, buildClaudeMcpArgs,
} = require('../lifecycle-wake-experiment');

/** The kill switch, read at CALL time so one process can flip CTM_CHROME_DOOR per test. */
function chromeDoorEnabled() {
  return boolFlag('CTM_CHROME_DOOR', true);
}

/** The worker mark (lib/agent-presets.js#sanitizeInheritedAgentEnv) — a worker is never a lead. */
function isWorkerEnv(env) {
  return !!(env && env.CTM_WORKER_AGENT);
}

/**
 * Resolve this LEAD launch's `ctm-chrome` mount, minting (or re-using) its capability file.
 *
 * Returns `null` — the no-op every builder below folds — when the door is off, the launch is a
 * worker's, or there is no session id to key the file on.
 *
 * @param {{ sessionId?: string, env?: object, profile?: string, worker?: boolean, repoRoot?: string,
 *           port?: number, nodePath?: string, deps?: object }} input `worker` is the plan's own
 *   trusted role (a restored worker's launch env may no longer carry the mark below).
 * @returns {Promise<object|null>}
 */
async function resolveLeadChromeMount({ sessionId, env, profile = MCP_PROFILE_CORE, worker = false, repoRoot, port, nodePath, deps } = {}) {
  if (worker || isWorkerEnv(env) || !chromeDoorEnabled()) return null;
  if (profile !== MCP_PROFILE_CORE) return null;
  const id = String(sessionId || '');
  if (!id) return null;
  const { path: tokenPath } = await chromeTokenStore(deps).ensure(id);
  return mountMod.buildChromeMount({ repoRoot, tokenPath, port, nodePath });
}

/**
 * Rebuild an ALREADY-GRANTED worker's mount on resume (a `browser: true` delegate, whose flag
 * the create path stores in the worker recipe). `ensure` is idempotent, so the mount names the
 * SAME token path the first generation did; the grant is deliberately NOT re-derived (the earlier grant
 * keys it on this worker session id).
 *
 * @returns {Promise<object|null>}
 */
async function resolveResumedWorkerChromeMount({ sessionId, browser, repoRoot, port, nodePath, deps } = {}) {
  if (browser !== true || !chromeDoorEnabled()) return null;
  const id = String(sessionId || '');
  if (!id) return null;
  const { path: tokenPath } = await chromeTokenStore(deps).ensure(id);
  return mountMod.buildChromeMount({ repoRoot, tokenPath, port, nodePath });
}

/**
 * The Claude `--mcp-config` argv pair for a LEAD: the profile's own servers plus the door, or —
 * with no mount — exactly what buildClaudeMcpArgs() produced before (byte-identical).
 */
function leadClaudeMcpArgs(profile, { homeDir = '', cwd = '', mount = null } = {}) {
  if (!mount || profile !== MCP_PROFILE_CORE) return buildClaudeMcpArgs(profile, { homeDir, cwd });
  const servers = resolveCoreClaudeMcpServers(CORE_MCP_SERVERS, { homeDir, cwd });
  return claudeMcpConfigArgs(mountMod.mergeClaudeMcpServers(servers, mount));
}

/** The dsh/ACP `mcpServers` map for a LEAD: the profile map plus the door; unchanged without one. */
function leadDshMcpServers(servers, mount) {
  return mountMod.mergeDshMcpServers(servers, mount);
}

/**
 * Release a LEAD's capability file at its session's end. Best-effort and idempotent: a
 * missing file is `false`, never a throw, so a teardown path can never be blocked by it.
 *
 * @returns {Promise<boolean>}
 */
async function revokeLeadChromeToken(sessionId, deps = {}) {
  try {
    return await chromeTokenStore(deps).revoke(String(sessionId || ''));
  } catch (error) {
    // REPORT: a token file that could not be removed is a leak, never a reason to fail a teardown.
    console.warn(`[chrome-door] lead token revoke failed for ${sessionId}: ${error && error.message ? error.message : error}`);
    return false;
  }
}

module.exports = {
  chromeDoorEnabled,
  isWorkerEnv,
  resolveLeadChromeMount,
  resolveResumedWorkerChromeMount,
  leadClaudeMcpArgs,
  leadDshMcpServers,
  revokeLeadChromeToken,
  MCP_PROFILE_CORE,
  MCP_PROFILE_FULL,
};
