const S = require('../state');
const functions1 = require('../parts/01-functions');
const path = require('path');
const HOOK_TIMEOUT_S = 30;

// Idempotent installer/uninstaller for agent-CLI hooks + OTEL config.
//
// CTM needs three agent config surfaces patched so state signals flow back to
// its HTTP port:
//
//   1. ~/.claude/settings.json  — JSON hooks that run our bin/claude-hook.js
//   2. ~/.codex/config.toml     — [otel] block + [notify] block (custom TOML parser)
//   3. ~/.gemini/settings.json  — JSON hooks that run our bin/gemini-hook.js
//   4. ~/.config/opencode/plugins/ctm-status.js — a CTM-owned plugin file (first line `// ctm:managed`);
//      a file at that path without the line is never overwritten or deleted
//   5. ~/.cursor/hooks.json     — command hooks running bin/cursor-hook.js (events from the live probe);
//      the first change to an existing file writes `<file>.ctm-bak`
//
// Every write is idempotent: install() strips every CTM entry for the port, then writes the plan
// once, so a second run is a no-op. A CTM entry is recognized by its command shape (a legacy
// __ctmMarker on an old entry still counts on the read side; nothing writes one any more).
// uninstall() removes only our entries and leaves everything else intact.
//
// All mutations go through a plan→apply split so UIs can preview the diff
// before confirming — see planInstall() / planUninstall() for read-only
// variants that return { changes, willWrite, currentText, nextText } without
// touching the filesystem.




{ const __split_t = require('../../agent-presets'); S.getPreset = __split_t.getPreset; S.PRESETS = __split_t.PRESETS; S.resolveHookRows = __split_t.resolveHookRows; S.PLUGIN_PRE_TOOL_USE_ROUTE = __split_t.PLUGIN_PRE_TOOL_USE_ROUTE; S.RETIRED_REPO_SCOPE_ROUTE = __split_t.RETIRED_REPO_SCOPE_ROUTE; S.BEFORE_EDIT_GUARD_NEXT_STEP = __split_t.BEFORE_EDIT_GUARD_NEXT_STEP; }
{ const __split_t = require('../../agent-hooks-codex-toml'); S.codexExporterForm = __split_t.codexExporterForm; S.isCtmNotifyText = __split_t.isCtmNotifyText; S.patchCodexConfig = __split_t.patchCodexConfig; S.unpatchCodexConfig = __split_t.unpatchCodexConfig; S.stripTomlSection = __split_t.stripTomlSection; S.backupCodexConfig = __split_t.backupCodexConfig; S.CODEX_HOOK_BINS = __split_t.CODEX_HOOK_BINS; }
{ const __split_t = require('../../agent-hooks-shim'); S.hookShimPath = __split_t.hookShimPath; S.ensureHookShim = __split_t.ensureHookShim; S.hookShimState = __split_t.hookShimState; S.removeHookShim = __split_t.removeHookShim; }
{ const __split_t = require('../../agent-hooks-opencode-plugin'); S.PLUGIN_SOURCE = __split_t.PLUGIN_SOURCE; S.MANAGED_LINE = __split_t.MANAGED_LINE; }
{ const __split_t = require('../../agent-hooks-gemini-settings'); S.createGeminiSettings = __split_t.createGeminiSettings; S.GEMINI_TIMEOUT_MS = __split_t.GEMINI_TIMEOUT_MS; S.GEMINI_MATCHER = __split_t.GEMINI_MATCHER; }

S.CTM_ROOT = path.resolve(S.__dirname, '..');
S.HOOK_BIN_DIR = path.join(S.CTM_ROOT, 'bin');

// Gemini's whole config surface lives in its own module; it borrows this file's helpers rather
// than requiring them back, so there is no cycle. The declarations it is handed are hoisted functions
// and `ctmMarker` reads HOOK_BIN_DIR above, so this instantiation is safe here.
{ const __split_t = S.createGeminiSettings({ expandHome: functions1.expandHome, safeReadFile: functions1.safeReadFile, ctmMarker: functions1.ctmMarker, buildHookCommand: functions1.buildHookCommand, buildWindowsHookCommand: functions1.buildWindowsHookCommand, getPreset: S.getPreset }); S.readGeminiSettings = __split_t.readGeminiSettings; S.isOwnGeminiHook = __split_t.isOwnGeminiHook; S.patchGeminiSettings = __split_t.patchGeminiSettings; S.unpatchGeminiSettings = __split_t.unpatchGeminiSettings; }

/**
 * Produce the JSON payload for Claude's settings.json after install.
 * Claude's hook schema:
 *   hooks: {
 *     SessionStart: [ { matcher?: string, hooks: [ { type: 'command', command: '...' } ] } ],
 *     ...
 *   }
 */


S.__module.exports = {
  PRESETS: S.PRESETS, HOOK_TIMEOUT_S, buildHookCommand: functions1.buildHookCommand, ctmMarker: functions1.ctmMarker, readClaudeSettings: functions1.readClaudeSettings, readClaudeSettingsAsync: functions1.readClaudeSettingsAsync, expandHome: functions1.expandHome,
  planInstall: functions1.planInstall, planUninstall: functions1.planUninstall, applyPlan: functions1.applyPlan,
  install: functions1.install, uninstall: functions1.uninstall, isInstalled: functions1.isInstalled, hookStatus: functions1.hookStatus,
  // Exported for unit-test coverage of the TOML patcher
  _internals: { stripTomlSection: S.stripTomlSection, patchClaudeSettings: functions1.patchClaudeSettings, isOwnClaudeHook: functions1.isOwnClaudeHook, unpatchClaudeSettings: functions1.unpatchClaudeSettings, beforeEditGuardWarnings: functions1.beforeEditGuardWarnings, formatBeforeEditGuardWarning: functions1.formatBeforeEditGuardWarning, patchGeminiSettings: S.patchGeminiSettings, unpatchGeminiSettings: S.unpatchGeminiSettings, patchCursorHooks: functions1.patchCursorHooks, unpatchCursorHooks: functions1.unpatchCursorHooks, isOwnCursorHook: functions1.isOwnCursorHook, patchCodexConfig: S.patchCodexConfig, unpatchCodexConfig: S.unpatchCodexConfig },
};