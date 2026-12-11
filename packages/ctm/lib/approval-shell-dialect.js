'use strict';

// Native Windows support. The
// shell DIALECT an approval command is written in, derived from the tool that raised the
// call and the agent's platform. lib/approval-scope.js / lib/approval-clause-policy.js
// READ `ctx.dialect` ('bash' default, or 'powershell') and `ctx.platform` (default
// process.platform); this module is the caller side of that contract — the hook bridge's job of
// naming the dialect instead of leaving every PowerShell command to be read as bash.
//
// Under 'powershell' the scope registry never parses the command text: scopeOfCommand returns
// worstWriteScope 'uncertain' (reason 'powershell') and protectedWriteGate turns that into an owner
// ask, so a PowerShell write is never auto-approved.  That is the fail-closed reading, and it is why
// an UNKNOWN shell tool on win32 resolves to 'powershell' below.
//
// Pure: nothing here reads the environment beyond the `platform` argument it is handed.  The caller
// (approval-agent.js) supplies `platform: process.platform` and may inject a different one for tests.

// A tool whose NAME is the PowerShell shell (Claude Code's `PowerShell` tool, or a `pwsh` call).
const POWERSHELL_TOOL_RE = /powershell|pwsh/i;
// A tool whose name is a POSIX shell family member (Claude Code's `Bash`, Git Bash, `zsh`, `sh`).
// Deliberately does NOT match a bare "Shell": that name does not say WHICH dialect it is, so it is
// an unknown shell below, not an assumption of bash.
const BASH_TOOL_RE = /\b(?:bash|zsh|dash|ksh|sh)\b/i;
// A Codex agent writes its shell commands for the platform it runs on: PowerShell on Windows.
const CODEX_AGENT_RE = /codex/i;

/**
 * Is this tool NAME a shell command line at all (either family)?  approval-agent.js gates the
 * command text of exactly these tools through the scope registry; a PowerShell tool must be gated
 * like a Bash tool, or its dialect could never turn the scope `uncertain`.
 *
 * @param {string} toolName
 * @returns {boolean}
 */
function isShellToolName(toolName) {
  const name = String(toolName || '');
  return BASH_TOOL_RE.test(name) || POWERSHELL_TOOL_RE.test(name);
}

/**
 * The shell dialect of a command raised by `toolName` on `platform`.
 *
 * @param {{toolName?: string, agent?: string, platform?: string}} [args]
 *        toolName — the approval context's tool name (or the raw hook `tool_name`)
 *        agent    — the raising provider ('codex', 'claude-code', …)
 *        platform — Node's process.platform value ('win32' | 'linux' | 'darwin'); anything but
 *                   'win32' is POSIX
 * @returns {'bash'|'powershell'}
 */
function shellDialectFor({ toolName, agent, platform } = {}) {
  const name = String(toolName || '');
  const win32 = platform === 'win32';
  // 1. An explicit PowerShell tool is PowerShell on every platform.
  if (POWERSHELL_TOOL_RE.test(name)) return 'powershell';
  // 2. Codex's shell on Windows is PowerShell, never bash — even though the bridge normalizes
  //    its context.toolName to 'Bash command'.
  if (win32 && CODEX_AGENT_RE.test(String(agent || ''))) return 'powershell';
  // 3. An explicit bash-family tool is bash everywhere, Windows (Git Bash) included.
  if (BASH_TOOL_RE.test(name)) return 'bash';
  // 4. Anything else is an unknown shell: bash on POSIX (the pre-Windows behaviour, unchanged), and
  //    on Windows PowerShell — fail closed, because a PowerShell reading is never auto-approved, so
  //    an unmodelled shell can never slip through as bash.
  return win32 ? 'powershell' : 'bash';
}

/**
 * The decision-owned copy of an approval `context` with the shell dialect stamped on it, so every
 * downstream scope call (protectedWriteGate, matchPermissionPerClause, isReadOnlyCommand,
 * hasUnvettedEmbeddedSubstitution, reviewWithHeuristics' clause walker) reads the command in the
 * same dialect.  Copy-and-return, never a mutation: the caller's object is provider evidence.
 *
 * `platform` is injectable through `options.platform` (then `context.platform`), defaulting to
 * process.platform — no new environment variable.
 *
 * @param {object} context the decideApproval context
 * @param {{platform?: string, provider?: string}} [options] the decideApproval options
 * @returns {object} a shallow copy of `context` carrying `platform` and `dialect`
 */
function applyShellDialect(context, options = {}) {
  const ctx = context || {};
  const platform = options.platform || ctx.platform || process.platform;
  const agent = options.provider || ctx.providerId || ctx.provider || '';
  const toolName = ctx.toolName || ctx.tool_name || '';
  return { ...ctx, platform, dialect: shellDialectFor({ toolName, agent, platform }) };
}

module.exports = { shellDialectFor, applyShellDialect, isShellToolName };
