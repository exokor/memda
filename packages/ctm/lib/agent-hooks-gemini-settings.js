'use strict';

// Gemini settings.json (0.58 schema: matcher GROUPS around command hooks) — the CTM-owned Gemini hook
// surface, extracted from lib/agent-hooks-installer.js so the installer stays inside its
// file-size freeze. Behaviour is unchanged: the same read, ownership, strip and patch logic, with the
// installer's own helpers injected instead of required, so this module never requires the installer
// back (no cycle).
//
// Gemini 0.58 reads each event as a list of `{ matcher, hooks: [ {type, command, timeout} ] }` GROUPS
// and times hooks in MILLISECONDS. Older CTM wrote flat `{ type, command, timeout }` entries (in
// seconds) straight into the event array — a shape 0.58 no longer honours, so those are migrated on
// patch and identified on read by the same command/marker predicate.

/** Gemini's own timeout unit is milliseconds; this row's budget is 12 s, above the 10,152 ms hang guard (10,152 + 1,000 rounds up to whole seconds, as Codex and Cursor take integer seconds). */
const GEMINI_TIMEOUT_MS = 12000;
/** Every CTM Gemini group matches all tools. */
const GEMINI_MATCHER = '*';

const { WIN32 } = require('@memda/shared/platform/fs-path.js');
/** The platform a call is for; win32 is reachable as `{platform:'win32'}` from a Linux test host. */
const platformOf = (opts) => (opts && opts.platform) || process.platform;

/**
 * Build the Gemini settings surface. The injected pieces are the installer's own:
 *   expandHome       — ~/ expansion, so the file path matches the rest of the installer
 *   safeReadFile     — '' for a missing file, a typed message for an unreadable one
 *   ctmMarker        — the legacy marker read (never written)
 *   buildHookCommand — `node "<abs>/bin/<bin>.js" <port> <route>`
 *   buildWindowsHookCommand — the PowerShell form, used when platform === 'win32'
 *   getPreset        — the preset table entry for 'gemini-cli'
 * Instantiated ONCE by the installer, after its HOOK_BIN_DIR is known (ctmMarker reads it).
 */
function createGeminiSettings({ expandHome, safeReadFile, ctmMarker, buildHookCommand, buildWindowsHookCommand, getPreset }) {
  function readGeminiSettings() {
    const p = expandHome('~/.gemini/settings.json');
    const rawText = safeReadFile(p);
    if (!rawText) return { __path: p, data: {}, rawText: '' };
    let data;
    try { data = JSON.parse(rawText); }
    catch (e) { throw new Error(`~/.gemini/settings.json is not valid JSON: ${e.message}`); }
    return { __path: p, data, rawText };
  }

  /** Is this Gemini hook entry ours for <port>? Same rule as isOwnClaudeHook, on gemini-hook.js —
   *  the POSIX `node "<script>" <port> <route>` string, and the PowerShell form
   *  `& '<node>' '<...gemini-hook.js>' <port> <route>`, in either quote style. */
  function isOwnGeminiHook(hk, port) {
    if (!hk) return false;
    if (hk.__ctmMarker === ctmMarker(port)) return true;
    if (typeof hk.command !== 'string') return false;
    return new RegExp(`^node\\s+("[^"]*gemini-hook\\.js"|\\S*gemini-hook\\.js)\\s+${Number(port)}\\s+\\S+\\s*$`).test(hk.command)
      || new RegExp(`^&\\s+(?:'[^']*'|"[^"]*")\\s+(?:'[^']*gemini-hook\\.js'|"[^"]*gemini-hook\\.js")\\s+${Number(port)}\\s+\\S+\\s*$`).test(hk.command);
  }

  /** The command one Gemini hook row gets — the PowerShell form on win32, today's POSIX
   *  `node "<abs>" <port> <route>` string everywhere else. */
  function geminiHookCommand(bin, port, route, opts) {
    return platformOf(opts) === WIN32 ? buildWindowsHookCommand(bin, port, route, opts) : buildHookCommand(bin, port, route);
  }

  /** Drop CTM's Gemini entries for <port> from ONE event array, in both shapes CTM has written: a
   *  legacy flat entry (`{type, command, timeout}`) and an owned child inside a matcher group. A user
   *  group keeps its metadata and its own children and is dropped only when nothing else is left in
   *  it; a user entry is never inspected past the ownership predicate. */
  function removeOwnGeminiEntries(entries, port) {
    const keep = [];
    for (const e of entries) {
      if (!e || typeof e !== 'object') { keep.push(e); continue; }
      if (!Array.isArray(e.hooks)) { if (!isOwnGeminiHook(e, port)) keep.push(e); continue; }
      const hooks = e.hooks.filter((hk) => !isOwnGeminiHook(hk, port));
      if (hooks.length === e.hooks.length) keep.push(e);
      else if (hooks.length) keep.push({ ...e, hooks });
    }
    return keep;
  }

  function patchGeminiSettings(data, port, opts = {}) {
    const preset = getPreset('gemini-cli');
    const next = { ...(data || {}) };
    next.hooks = { ...(next.hooks || {}) };
    // `hooksConfig` is the user's own switch (Gemini refuses to run hooks when it is explicitly
    // disabled) and is deliberately never written here: CTM installs entries, it does not flip the
    // feature on over a user's "no".
    // Same strip-then-push as Claude: every CTM entry for this port goes first, in every event.
    const planned = new Set(preset.hooks.map((h) => h.kind));
    for (const [kind, entries] of Object.entries(next.hooks)) {
      if (!Array.isArray(entries)) continue;
      const keep = removeOwnGeminiEntries(entries, port);
      if (keep.length || planned.has(kind)) next.hooks[kind] = keep; else delete next.hooks[kind];
    }
    for (const h of preset.hooks) {
      const command = geminiHookCommand(h.bin, port, h.route, opts);
      next.hooks[h.kind] = next.hooks[h.kind] || [];
      next.hooks[h.kind].push({ matcher: GEMINI_MATCHER, hooks: [{ type: 'command', command, timeout: GEMINI_TIMEOUT_MS }] });
    }
    return next;
  }

  function unpatchGeminiSettings(data, port) {
    const next = { ...(data || {}) };
    if (!next.hooks) return next;
    const out = {};
    for (const [kind, entries] of Object.entries(next.hooks)) {
      if (!Array.isArray(entries)) { out[kind] = entries; continue; }
      const keep = removeOwnGeminiEntries(entries, port);
      if (keep.length) out[kind] = keep;
    }
    if (Object.keys(out).length) next.hooks = out; else delete next.hooks;
    return next;
  }

  return {
    readGeminiSettings, isOwnGeminiHook, removeOwnGeminiEntries, patchGeminiSettings, unpatchGeminiSettings,
  };
}

module.exports = { createGeminiSettings, GEMINI_TIMEOUT_MS, GEMINI_MATCHER };
