'use strict';

const path = require('path');

// The ONE place a command's executable STEM (basename, one Windows
// executable extension removed, lower-cased) is derived, so "which agent CLI is this?" can never
// depend on the spelling the host resolved.
//
// WHY it exists: on win32 the PATHEXT resolution publishes `C:\Users\me\.local\bin\claude.exe`
// (fs does not apply PATHEXT, so `claude` alone misses it). A bare `path.basename(cmd).toLowerCase()
// === 'claude'` comparison then sees `claude.exe`, the agent type becomes `claude.exe`, and every
// `agentType === 'claude'` gate downstream (the Claude folder-trust step, the MCP profile args, the
// session resume branches) silently skips: no `[claude-trust]` and no
// `[mcp-profile]` line on boot or on a Claude Code New Session.
//
// WHY here: this module already owns "is this command the codex CLI?" and depends on nothing but
// `path`, so it is the lightest home the change could have. It must NOT live in a worker entry
// which is required
// from CTM's boot path and pulling its whole module graph in would be a real startup regression.
//
// The rule is deliberately narrow — exactly ONE extension, from the fixed Windows set — so `claudex.exe`
// keeps the stem `claudex` and never matches `claude`.
const WINDOWS_EXECUTABLE_SUFFIXES = Object.freeze(['.exe', '.cmd', '.bat', '.com']);

/** A win32 path (`C:\Users\me\bin\claude.exe`, `.\claude.cmd`, `\\host\share\claude.exe`) vs a POSIX one. */
function _isWindowsPath(text) {
  return /^[A-Za-z]:[\\/]/.test(text) || text.includes('\\');
}

/**
 * The executable stem of a command: its basename with one Windows executable extension removed,
 * lower-cased. The argv tail after the executable (`codex resume abc`) is ignored, exactly as before.
 *
 * `path.win32.basename` is used for a win32 path so a backslash path is split correctly even on a
 * POSIX host under test. POSIX behaviour is unchanged: `path.basename` for everything else.
 */
function commandStem(cmd) {
  const text = String(cmd === undefined || cmd === null ? '' : cmd).trim();
  const first = text.split(/\s+/)[0] || '';
  if (!first) return '';
  const base = (_isWindowsPath(first) ? path.win32.basename(first) : path.basename(first)).toLowerCase();
  for (const ext of WINDOWS_EXECUTABLE_SUFFIXES) {
    if (base.length > ext.length && base.endsWith(ext)) return base.slice(0, -ext.length);
  }
  return base;
}

function isCodexCommand(cmd) {
  return commandStem(cmd) === 'codex';
}

/**
 * Strip env-injected OpenAI auth before spawning an interactive Codex CLI.
 *
 * CTM itself may have OPENAI_API_KEY/OPENAI_BASE_URL in its process env for
 * provider setup and background jobs. Interactive Codex sessions should use
 * Codex's own login/config state unless the operator explicitly opts into env
 * inheritance; otherwise a stale API-key route can override the user's normal
 * ChatGPT/Codex auth path and select a different transport/billing mode.
 */
function sanitizeOpenAiAuth(env, cmd) {
  if (!env || typeof env !== 'object') return env;
  if (!isCodexCommand(cmd)) return env;
  if (String(process.env.CTM_KEEP_OPENAI_ENV_FOR_CODEX || '').trim()) return env;
  delete env.OPENAI_API_KEY;
  delete env.OPENAI_BASE_URL;
  return env;
}

module.exports = {
  commandStem,
  isCodexCommand,
  sanitizeOpenAiAuth,
};
