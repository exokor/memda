'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { parseCodexMcpServers } = require('./codex-launch-health');

function tomlKey(value) {
  const key = String(value || '');
  return /^[A-Za-z0-9_-]+$/.test(key)
    ? key
    : JSON.stringify(key);
}

// The constant CTM's "cheap default" MCP profile
// selects from. Local servers only -- no remote dial, so startup cost stays bounded.
const CORE_MCP_SERVERS = Object.freeze(['memda', 'codebase-memory-mcp']);

// Read-only, best-effort JSON load for a user config file this module must never write.
// Missing file or invalid JSON both collapse to null -- the caller treats that exactly like
// "file has no mcpServers", never as an error worth surfacing (this is a read of the user's
// own config, which is deliberately left for the user to edit — CTM must not edit
// ~/.claude.json ... on its own).
function readJsonFileSafe(filePath) {
  if (!filePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    /* expected: missing file, unreadable file, or invalid JSON -- treated as "no servers" */
    return null;
  }
}

// Resolves the CORE_MCP_SERVERS definitions Claude would see for `cwd`, most-specific
// USER-OWNED scope winning: <homeDir>/.claude.json `projects[cwd].mcpServers` (written by
// `claude mcp add -s local`, so still a choice the user made for this project), then
// <homeDir>/.claude.json top-level `mcpServers`. A name absent from every scope is skipped
// (never an error) -- "a server named in the profile but absent from the user's
// config is skipped with one log line, never an error."
//
// That "one log line" is emitted HERE, the one place that knows both the profile this
// reader serves and the outcome. A profile that resolves FEWER servers than it names is a defect
// to report, not a state to pass through quietly: before this, a box whose ~/.claude.json carried
// no memory-server entry produced a session that looked fine and simply had no memory server, and
// that silence is exactly what made the fault take hours to find. Observability only -- the
// returned map is byte-identical to before, the call never throws, and a short result behaves no
// differently. Silent whenever `resolvedCount >= namedCount`, so a healthy profile adds no line
// to every session create, and silent for `names === null` (the 'full' profile names no set to
// fall short of).
//
// Security: <cwd>/.mcp.json is DELIBERATELY never consulted here.
// That file is REPO-controlled -- a checked-out branch can ship one -- and Claude Code itself
// gates it behind a one-time approval prompt precisely because it can point `command` at
// anything. Feeding it straight into `--strict-mcp-config --mcp-config` would let a repo
// silently execute an arbitrary command the moment CTM resolves the 'core' profile, bypassing
// that prompt entirely. Only a scope the USER wrote (top-level or `projects[cwd]` inside their
// own ~/.claude.json) may ever supply a command here.
function resolveCoreClaudeMcpServers(names, { homeDir = '', cwd = '' } = {}) {
  const configPath = homeDir ? path.join(homeDir, '.claude.json') : '';
  const servers = selectClaudeMcpServers(configPath ? readJsonFileSafe(configPath) : null, names, { cwd });
  if (Array.isArray(names)) {
    const resolvedCount = Object.keys(servers).length;
    if (resolvedCount < names.length) {
      console.warn(`[mcp-profile] profile=${MCP_PROFILE_CORE} resolved ${resolvedCount} of ${names.length} `
        + `servers from ${configPath || '(no home directory)'} -- a session launched with this profile will be missing MCP servers`);
    }
  }
  return servers;
}

// The pure half of resolveCoreClaudeMcpServers, shared with the async DeepSeek Harness reader
// (lib/session-create/dsh-session.js): the same two USER scopes, project scope winning. `names`
// null selects every declared server (the 'full' profile, which dsh must materialize itself).
function selectClaudeMcpServers(claudeJson, names, { cwd = '' } = {}) {
  const userScope = claudeJson && typeof claudeJson.mcpServers === 'object' && claudeJson.mcpServers ? claudeJson.mcpServers : {};
  const projectEntry = claudeJson && claudeJson.projects && typeof claudeJson.projects === 'object' && cwd
    ? claudeJson.projects[cwd]
    : null;
  const projectScope = projectEntry && typeof projectEntry.mcpServers === 'object' && projectEntry.mcpServers ? projectEntry.mcpServers : {};

  const servers = {};
  for (const name of names || [...new Set([...Object.keys(userScope), ...Object.keys(projectScope)])]) {
    const def = projectScope[name] || userScope[name];
    if (def) servers[name] = def;
  }
  return servers;
}

function codexMcpDisableArgs(configText = '') {
  const args = [];
  for (const server of parseCodexMcpServers(configText)) {
    args.push('-c', `mcp_servers.${tomlKey(server.name)}.enabled=false`);
  }
  return args;
}

// Defect fix, found by measurement rather than by reading. This used to pass a bare
// `{}` to --mcp-config. Claude Code v2.1.229 REJECTS that and exits 1 before drawing
// anything:
//
//   Error: Invalid MCP configuration:
//   mcpServers: Invalid input: expected record, received undefined
//
// So the one lever this experiment leans on did not merely fail to fire (it was dev-gated, and
// no dev instance apparently ever ran the arm end-to-end) -- it would have KILLED every
// session it was applied to the moment it reached a real launch. The schema wants the
// same shape as .mcp.json: an object with an `mcpServers` record, empty here.
// Verified empirically: with this payload claude starts normally with a 1-process subtree and
// zero MCP children, against a much larger unmodified process tree.
const CLAUDE_EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} });

// The one
// place that knows how to say "no MCP" (or "only these named servers") to `claude` --
// applyMcpFreeWakeArm() below and resolveWorkerLaunchParams() (lib/create/resolve-launch-
// params.js) both build their `--mcp-config` argv pair through this, so the two callers
// can never drift on flag order/shape.
//
// The config is ONE token (`--mcp-config=<json>`), never the two-token `--mcp-config <json>`
// pair. `--mcp-config` is a VARIADIC option, so the two-token form keeps consuming following
// non-option tokens after its JSON operand; a lane/fixer/lead launched with a positional prompt
// immediately after it therefore had the PROMPT eaten as a second config value. Claude Code
// 2.1.326 refuses that launch outright and exits 1 before drawing anything:
//
//   "reply with the word ok" was read as a value of --mcp-config, not as a prompt
//   · put a prompt before --mcp-config or after --
//
// The `--opt=value` spelling closes the variadic continuation (measured on 2.1.326: the same
// command with the inline form answers and exits 0), so the following positional stays a prompt.
// Every caller that reads this argv must therefore accept the `=` spelling too -- see
// lib/launch-plan-worker.js#applyMcpProfileArgs's caller-pinned check.
function claudeMcpConfigArgs(mcpServers = {}) {
  return ['--strict-mcp-config', `--mcp-config=${JSON.stringify({ mcpServers })}`];
}

// The single writer for "what argv makes this
// provider start with the right MCP servers for `profile`". 'full' rewrites nothing (today's
// argv, byte-identical). 'none' and 'core' both go through claudeMcpConfigArgs so the two
// never drift on flag shape -- 'core' just narrows the mcpServers record to CORE_MCP_SERVERS
// found in the user's own ~/.claude.json (never written, only read, and NEVER <cwd>/.mcp.json
// -- see the security note on resolveCoreClaudeMcpServers).
function buildClaudeMcpArgs(profile, { homeDir = '', cwd = '' } = {}) {
  if (profile === MCP_PROFILE_FULL) return [];
  if (profile === MCP_PROFILE_CORE) {
    return claudeMcpConfigArgs(resolveCoreClaudeMcpServers(CORE_MCP_SERVERS, { homeDir, cwd }));
  }
  // 'none' (MCP_PROFILE_NONE) and any other non-full/non-core value that reaches here.
  return claudeMcpConfigArgs({});
}

// The Codex counterpart of buildClaudeMcpArgs.
// 'full' rewrites nothing. 'core' disables every ENABLED server in config.toml that is not in
// CORE_MCP_SERVERS; 'none' disables all of them (codexMcpDisableArgs, unchanged output). A
// server the TOML already marks `enabled = false` may still get a redundant disable flag under
// 'core' -- deliberately simpler than tracking already-disabled state here, and harmless: codex
// treats `enabled=false` set twice the same as once.
function buildCodexMcpArgs(profile, { configText = '' } = {}) {
  if (profile === MCP_PROFILE_FULL) return [];
  if (profile !== MCP_PROFILE_CORE) return codexMcpDisableArgs(configText);
  const args = [];
  for (const server of parseCodexMcpServers(configText)) {
    if (CORE_MCP_SERVERS.includes(server.name)) continue;
    args.push('-c', `mcp_servers.${tomlKey(server.name)}.enabled=false`);
  }
  return args;
}

function applyMcpFreeWakeArm({ provider, args = [], arm = 'mcp-free', codexConfigText = '' } = {}) {
  const original = Array.isArray(args) ? [...args] : [];
  if (arm !== 'mcp-free') return original;
  // Routed through the shared 'none'-profile builders so there is exactly one writer for
  // "no MCP" argv -- output stays byte-identical to the earlier build.
  if (provider === 'claude') return [...buildClaudeMcpArgs(MCP_PROFILE_NONE, {}), ...original];
  if (provider === 'codex') return [...buildCodexMcpArgs(MCP_PROFILE_NONE, { configText: codexConfigText }), ...original];
  throw new Error(`Unsupported wake experiment provider: ${provider || 'unknown'}`);
}

// MCP profile is first-class and
// defaults to 'core' -- a CTM-launched Claude/Codex session starts with only CORE_MCP_SERVERS
// (memda, codebase-memory-mcp) resident, not every server the user's global config lists.
// This is a per-launch argv rewrite: it touches no file, and the terminal `claude`/`codex`
// outside CTM (or a session explicitly opted up to 'full') is unaffected.
//
// 'full' -- launch argv untouched; byte-identical to the earlier build for every input that
//           explicitly asks for it (the session-setting/host-default 'full' cases).
// 'core' -- THE DEFAULT. buildClaudeMcpArgs/buildCodexMcpArgs(profile) narrow the session to
//           CORE_MCP_SERVERS; a session opts UP to 'full' (or down to 'none') per session or via
//           CTM_MCP_PROFILE.
// 'none' -- applyMcpFreeWakeArm()'s earlier shape, unchanged: the agent starts with no MCP
//           servers at all.
const MCP_PROFILE_FULL = 'full';
const MCP_PROFILE_NONE = 'none';
const MCP_PROFILE_CORE = 'core';
const MCP_PROFILES = Object.freeze([MCP_PROFILE_NONE, MCP_PROFILE_CORE, MCP_PROFILE_FULL]);

// Anything that is not exactly one of the three known profile names resolves to '' (=
// "no opinion"), NOT to 'none' or 'core'. A typo in a stored setting must fall through to the
// default, never silently strip or narrow a user's MCP servers by accident.
function normalizeMcpProfile(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return MCP_PROFILES.includes(normalized) ? normalized : '';
}

// Resolution order, highest priority first. Each branch names its own source so the census
// can say WHY a session resolved the way it did rather than just what it resolved
// to.
//
//   1. session-setting  -- an explicit per-session/per-launch profile: the WS create/resume
//                          message's `mcp_profile` field (server.js _sessionMcpProfileSetting),
//                          persisted onto the session's startup_tasks row (db.js
//                          updateStartupTaskMcpProfile) so a deferred restore resolves the
//                          same way. Wins over everything below.
//   2. wake-experiment  -- the earlier dev-instance behaviour, preserved exactly.
//   3. host-default     -- CTM_MCP_PROFILE, an operator-level lever read off the launch spec's
//                          env (the worker gets the parent's env by value, so this must not
//                          read process.env). Undocumented anywhere else — this comment is
//                          its documentation.
//   4. default          -- 'core'. The only branch reachable with no setting anywhere.
//                          An unrecognized/typo'd setting anywhere above also falls through to
//                          this branch (normalizeMcpProfile returns '' for it), never to 'none'.
function resolveMcpProfile(spec = {}) {
  const explicit = normalizeMcpProfile(spec.mcpProfile);
  if (explicit) return { profile: explicit, source: 'session-setting' };
  if (spec.devInstance === true && spec.wakeExperimentArm === 'mcp-free') {
    return { profile: MCP_PROFILE_NONE, source: 'wake-experiment' };
  }
  const hostDefault = normalizeMcpProfile(spec.env?.CTM_MCP_PROFILE);
  if (hostDefault) return { profile: hostDefault, source: 'host-default' };
  return { profile: MCP_PROFILE_CORE, source: 'default' };
}

module.exports = {
  applyMcpFreeWakeArm,
  buildClaudeMcpArgs,
  buildCodexMcpArgs,
  claudeMcpConfigArgs,
  codexMcpDisableArgs,
  resolveMcpProfile,
  normalizeMcpProfile,
  selectClaudeMcpServers,
  // The core-profile map reader, exported so lib/chrome-door/lead-mount.js can add
  // the ctm-chrome server to the SAME map the profile selected (one reader, never a second copy).
  resolveCoreClaudeMcpServers,
  MCP_PROFILES,
  MCP_PROFILE_FULL,
  MCP_PROFILE_NONE,
  MCP_PROFILE_CORE,
  CORE_MCP_SERVERS,
  CLAUDE_EMPTY_MCP_CONFIG,
};
