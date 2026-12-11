'use strict';

// Resolves
// a delegate request's opt-in `mcp_servers: string[]` names against the PARENT's effective
// MCP config -- user scope `mcpServers` in `~/.claude.json` plus a TRUSTED `<cwd>/.mcp.json`
// `mcpServers` -- so a worker can be handed exactly the named servers' definitions
// (verbatim, including any env secrets they carry) instead of the parent's whole config.
// Project file shadows user scope on the same name (matches Claude Code's own precedence).
//
// Deliberately pure and side-effect-free: delegate-worker.js calls this BEFORE minting a
// token or resolving a route.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const trustedRepos = require('../trusted-repos');

async function _readMcpServers(filePath) {
  // Unreadable/absent file counts as empty -- expected on a fresh host (no `~/.claude.json`
  // yet, no project `.mcp.json`), never a resolution failure.
  try {
    const raw = await fs.promises.readFile(filePath, 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)) {
      return data.mcpServers;
    }
    return {};
  } catch {
    // expected: missing file, unreadable file, or malformed JSON -- all resolve to "no
    // servers defined here", the same disposition as project-config.js's _readJsonSafe.
    return {};
  }
}

/**
 * @param {string[]} names - requested MCP server names (deduped; non-empty strings only)
 * @param {object} opts { cwd, homedir }
 * @returns {Promise<{ mcpServers: Record<string, object>, missing: string[] }>}
 */
async function resolveNamedMcpServers(names, { cwd, homedir } = {}) {
  const requested = [...new Set(
    (Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n.length > 0),
  )];
  if (!requested.length) return { mcpServers: {}, missing: [] };

  const home = (typeof homedir === 'function' ? homedir() : homedir) || os.homedir();
  // `<cwd>/.mcp.json` is REPO-LOCAL config whose `mcpServers[].command`/`args`/`env`
  // is code execution, so the directory that holds it must be TRUSTED before the file is read at all.
  // Every other CTM reader of `<cwd>/.mcp.json` already refuses it for exactly this reason --
  // lib/launch-plan-worker.js:403 ("repo-controlled"), lib/session-create/dsh-session.js:83 ("NEVER
  // consulted -- it is repo-controlled") and lib/lifecycle-wake-experiment.js:44 -- so this reader being
  // ungated was an inconsistency, not a deliberate exception. The predicate is the SAME module
  // (`lib/trusted-repos.js#isTrustedConfigDir`) those readers and the executing-key gates of
  // lib/project-config.js refuse through; it answers `true` for every directory while enforcement is off,
  // so this gate changes nothing until the owner turns enforcement on. A read
  // that is not trusted is skipped, and a name that only that file defines therefore comes back in
  // `missing` (the same shape as an unknown name today).
  // The USER-scope `~/.claude.json` read below is unchanged: it is the user's own config, not the repo's.
  const projectDir = String(cwd || process.cwd());
  const projectTrusted = trustedRepos.isTrustedConfigDir(projectDir);
  const [userServers, projectServers] = await Promise.all([
    _readMcpServers(path.join(home, '.claude.json')),
    projectTrusted ? _readMcpServers(path.join(projectDir, '.mcp.json')) : Promise.resolve({}),
  ]);

  const mcpServers = {};
  const missing = [];
  for (const name of requested) {
    // Project file shadows user scope on the same name.
    if (Object.prototype.hasOwnProperty.call(projectServers, name)) {
      mcpServers[name] = projectServers[name];
    } else if (Object.prototype.hasOwnProperty.call(userServers, name)) {
      mcpServers[name] = userServers[name];
    } else {
      missing.push(name);
    }
  }
  return { mcpServers, missing };
}

module.exports = { resolveNamedMcpServers };
