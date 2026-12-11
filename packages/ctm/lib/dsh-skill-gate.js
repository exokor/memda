'use strict';

// The dsh copy-lane gate, split out of lib/memda-mcp-auto-config.js (which re-exports all of it) so
// lib/coding-cli-skill-installer.js can consult it without loading the Memda MCP integration stack
// that module also carries. Every require below is LAZY and local to CTM's own lib/.

// ── why the gate exists ──────────
//
// `dsh` has NO client MCP config file. A Claude/Codex session reads the Memda entry out of the
// client's own config, which is what SKILL_MCP_TOOL + the detector above answer for — but CTM mounts
// the `memda` server into every dsh session over ACP, per session, from the user's `~/.claude.json`
// (lib/acp/dsh-mcp-servers.js; lib/session-create/dsh-session.js). So the read is structurally
// false for dsh and the managed-skill installer skipped its /delegate and /sa copies forever (
// "dsh leads have the Memda tools but no /delegate, /sa skill text").
//
// The honest substitute for that read is the two facts that make a dsh copy worth installing:
//
//   1. dsh is INSTALLED on this host. The NAME is not unique — homebrew ships the unrelated "Dancer's
//      shell" as `dsh` — so this reuses CTM's own discovery (lib/agent-cli-cache.js's synchronous
//      PATH scan, the same `discoverAgent` the cache and the ACP launcher resolve through) together
//      with the agent-definitions `installIdentity` rule (lib/agent-definitions.js:73-75) that
//      lib/agent-version-service.js and lib/hermetic-agent-launch-guard.js already apply: a hit whose
//      realpath is outside the @deepseek-ai/dsh package is NOT this harness.
//   2. the DEFAULT dsh session profile mounts `memda`. lib/lifecycle-wake-experiment.js's
//      resolveMcpProfile falls through to 'core' with no setting anywhere, and 'core' is exactly
//      CORE_MCP_SERVERS; profile 'none' mounts no server at all, so a copy would be dead text.
const DSH_AGENT = 'dsh';

/**
 * Is the DeepSeek Harness installed on this host? Synchronous by design (the installer's gate is
 * `(agent) => boolean` and is consulted on the main thread); the cost is one `discoverAgent` PATH scan
 * of the same candidate bin dirs the rest of CTM already scans, and only when a dsh copy is planned.
 *
 * NEVER throws: an unknown-host discovery fault answers `false` (no dsh, no copies).
 *
 * @param {{ env?: object, extraBinDirs?: string[] }} [opts] `env` is injectable so a caller/test keeps
 *   its own PATH (default: this process's).
 * @returns {boolean}
 */
function isDshInstalledOnHost({ env = process.env, extraBinDirs } = {}) {
  try {
    const { discoverAgent } = require('./agent-cli-cache');
    const { definitionForCli } = require('./agent-definitions');
    const entry = discoverAgent(DSH_AGENT, { env, extraBinDirs });
    if (!entry || !entry.available) return false;
    const definition = definitionForCli(DSH_AGENT);
    const identity = definition && definition.installIdentity;
    // No identity rule on the definition = the name IS the install (every other agent's rule today).
    return !identity || identity.test(String(entry.realpath || entry.path || ''));
  } catch {
    /* expected: a discovery fault on an unknown host is "not installed", never an install-time throw */
    return false;
  }
}

/**
 * Does the DEFAULT dsh session profile mount the `memda` server? `resolveMcpProfile({})` is
 * 'core' (its own documented last rung) whose server list is CORE_MCP_SERVERS; `CTM_MCP_PROFILE=none`
 * is the one host-level setting that mounts nothing.
 */
function dshDefaultProfileMountsMemda(env = process.env) {
  const { resolveMcpProfile, CORE_MCP_SERVERS, MCP_PROFILE_NONE } = require('./lifecycle-wake-experiment');
  const { profile } = resolveMcpProfile({ env });
  if (profile === MCP_PROFILE_NONE) return false;
  const { MEMDA_SERVER_NAME } = require('./acp/dsh-mcp-servers');
  return CORE_MCP_SERVERS.includes(MEMDA_SERVER_NAME);
}

/**
 * The dsh copy lane's gate — dsh is installed AND its default session profile mounts `memda`.
 *
 * NEVER throws: a fault on either half closes the gate (the copies are simply not installed), which is
 * the behaviour an absent agent had before this predicate existed.
 *
 * @param {{ env?: object, isInstalled?: (opts: { env: object }) => boolean }} [opts]
 *   `isInstalled` is injectable for tests (default: this module's own discovery).
 * @returns {boolean}
 */
function isDshSkillGateOpen({ env = process.env, isInstalled = isDshInstalledOnHost } = {}) {
  try {
    return isInstalled({ env }) === true && dshDefaultProfileMountsMemda(env);
  } catch {
    /* expected: a caller-supplied detector or profile reader that throws closes the gate */
    return false;
  }
}

module.exports = { DSH_AGENT, isDshInstalledOnHost, dshDefaultProfileMountsMemda, isDshSkillGateOpen };
