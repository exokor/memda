'use strict';

// Codex's
// built-in codex_tui MCP namespace (create/list/read/send_message_to/fork/archive/wait threads,
// worktrees) lets one CTM-hosted Codex session resume ANOTHER session's thread inside its own
// process, under its own identity -- Memda's caller identity is per process (CODEX_THREAD_ID ||
// CTM_SESSION_ID), so a send_message_to_thread to an idle lane runs that
// lane's thread inside the caller's process. Probed on codex-cli 0.167.0: this key removes all 12
// codex_tui tools, per-tool spellings do NOT (the key is namespace-granular), and
// `mcp_servers.codex_tui.*` makes Codex refuse to start ("invalid transport"). So the namespace is
// removed from every Codex argv CTM builds; CTM_CODEX_TUI_THREAD_TOOLS=0 is the escape hatch
// (read through lib/env-flags.js so the CTM process env works for pooled launches too).
//
// PLACEMENT: the pair is INSERTED before any subcommand/positional, never appended -- right after
// the lead's direct-only pair when that is args[0..1], otherwise at index 0. That is where CTM
// puts every other `-c` block, and it is the only placement the probe covered (`resume <id>`
// and the exec prompt stay the LAST argv elements; codex's clap parser sees options first).
const CODEX_TUI_NAMESPACE = 'mcp__codex_tui';
const EXCLUDED_KEY = 'features.code_mode.excluded_tool_namespaces';
const DIRECT_ONLY_PREFIX = 'features.code_mode.direct_only_tool_namespaces=';
const { strFlag } = require('./env-flags');

/**
 * Add `mcp__codex_tui` to Codex's code-mode excluded-tool namespaces.
 * Idempotent and merging: an argv that already carries the key gains the namespace inside
 * its existing JSON array, never a second `-c` pair; a value that does not parse as an array of
 * strings is left untouched and reported instead of refused.
 * @param {string[]} args  Codex argv (not mutated)
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ args: string[], added: boolean,
 *             skipped?: 'disabled_by_env' | 'already_configured' | 'unparseable_existing' }}
 */
function applyCodexTuiThreadToolExclusion(args, options = {}) {
  const originalArgs = Array.isArray(args) ? args.slice() : [];
  const flagValue = options.env?.CTM_CODEX_TUI_THREAD_TOOLS ?? strFlag('CTM_CODEX_TUI_THREAD_TOOLS', '');
  if (flagValue === '0') {
    return { args: originalArgs, added: false, skipped: 'disabled_by_env' };
  }
  let index = -1;
  for (let i = 0; i < originalArgs.length; i += 1) {
    const precededByDashC = i === 0 || originalArgs[i - 1] === '-c';
    if (precededByDashC && String(originalArgs[i]).startsWith(`${EXCLUDED_KEY}=`)) { index = i; break; }
  }
  if (index === -1) {
    const pair = ['-c', `${EXCLUDED_KEY}=${JSON.stringify([CODEX_TUI_NAMESPACE])}`];
    // Right after the lead's direct-only pair when it leads; otherwise in front of everything.
    const afterDirectOnly = originalArgs[0] === '-c' && String(originalArgs[1]).startsWith(DIRECT_ONLY_PREFIX);
    const at = afterDirectOnly ? 2 : 0;
    return { args: [...originalArgs.slice(0, at), ...pair, ...originalArgs.slice(at)], added: true };
  }
  let parsed = null;
  // A value that is not a JSON array of strings is reported, never repaired and never
  // refused -- the launch proceeds with the user's own value exactly as it was written.
  try { parsed = JSON.parse(String(originalArgs[index]).slice(EXCLUDED_KEY.length + 1)); } catch { parsed = null; }
  if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== 'string')) {
    return { args: originalArgs, added: false, skipped: 'unparseable_existing' };
  }
  if (parsed.includes(CODEX_TUI_NAMESPACE)) return { args: originalArgs, added: false, skipped: 'already_configured' };
  originalArgs[index] = `${EXCLUDED_KEY}=${JSON.stringify([...parsed, CODEX_TUI_NAMESPACE])}`;
  return { args: originalArgs, added: true };
}

module.exports = { applyCodexTuiThreadToolExclusion, CODEX_TUI_NAMESPACE, EXCLUDED_KEY };
