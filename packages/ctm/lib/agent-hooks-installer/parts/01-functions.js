const S = require('../state');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WIN32 } = require('@memda/shared/platform/fs-path.js');
const { quotePowerShell } = require('@memda/shared/platform/shell.js');
const HOOK_TIMEOUT_S = 30;
// The flat cursor hooks.json row timeout, in SECONDS. One name for both the writer
// (patchCursorHooks) and hookStatus's plan identity, and exported so the CTM-side ordering test imports it.
const CURSOR_HOOK_TIMEOUT_S = 12;



/** Expand ~/ to the user's home directory. */
function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Build the shell command for a hook entry. We use `node <abs-path-to-ctm>/bin/<bin>.js <port> <route>`
 * so there's no PATH dependency (hooks might run from any cwd).
 */
function buildHookCommand(bin, port, route) {
  const binPath = path.join(S.HOOK_BIN_DIR, `${bin}.js`);
  return `node ${JSON.stringify(binPath)} ${port} ${route}`;
}

/** The platform a call is being made for; every win32 branch is reachable as `{platform:'win32'}`. */
const platformOf = (opts) => (opts && opts.platform) || process.platform;
/** The node executable a win32 entry must name. There is no installer node-path option, so this is
 *  `process.execPath`. */
const nodePathOf = (opts) => (opts && opts.nodePath) || process.execPath;

/**
 * The Windows command form for a hook bin — a PowerShell call operator and two
 * `quotePowerShell`-quoted absolute paths, so no hook path goes through `cmd.exe` and a space in
 * `C:\Program Files\nodejs\node.exe` cannot split the command. POSIX callers use `buildHookCommand`.
 */
function buildWindowsHookCommand(bin, port, route, opts = {}) {
  return `& ${quotePowerShell(nodePathOf(opts))} ${quotePowerShell(path.join(S.HOOK_BIN_DIR, `${bin}.js`))} ${port} ${route}`;
}

/**
 * The whole Claude hook OBJECT for one preset row. POSIX keeps today's
 * `{type, command, timeout, asyncRewake?}` byte-for-byte; win32 writes Claude's exec form — the
 * command is the node executable and the script/port/route are separate argv entries, so no shell
 * parses anything. The marker is today's string form (`ctmMarker(port)`), read by isOwnClaudeHook.
 */
function buildClaudeHook(h, port, opts = {}) {
  const timeout = h.timeoutS || HOOK_TIMEOUT_S;
  if (platformOf(opts) === WIN32) {
    return {
      type: 'command',
      command: nodePathOf(opts),
      args: [path.join(S.HOOK_BIN_DIR, `${h.bin}.js`), String(port), String(h.route)],
      timeout,
      ...(h.asyncRewake ? { asyncRewake: true } : {}),
      __ctmMarker: ctmMarker(port),
    };
  }
  return {
    type: 'command',
    command: buildHookCommand(h.bin, port, h.route),
    timeout,
    ...(h.asyncRewake ? { asyncRewake: true } : {}),
  };
}

/**
 * The identity of an entry written in Claude's win32 EXEC form — `args[0]` names
 * `claude-hook.js` and `args[1]` is the port — or null for anything else (the POSIX string form, a
 * user entry, an unrelated array argument). Structural on purpose: it needs no platform argument, so
 * a win32 entry reads as ours on any host, exactly as the string form does.
 */
function execFormHookIdentity(entry, scriptExists = hookScriptExists) {
  if (!entry || typeof entry !== 'object' || !Array.isArray(entry.args)) return null;
  const scriptPath = String(entry.args[0] === undefined ? '' : entry.args[0]);
  if (!scriptPath.endsWith('claude-hook.js')) return null;
  const port = Number(entry.args[1]);
  if (!Number.isInteger(port)) return null;
  const route = entry.args[2] === undefined ? '' : String(entry.args[2]);
  return { script: path.basename(scriptPath), scriptExists: !!scriptExists(scriptPath), args: `${port} ${route}`.trim() };
}

/**
 * Is the script a hook command names still RUNNABLE here (present and readable)?
 *
 * This deliberately does NOT add a sync probe of its own: `safeReadFile` is this module's ONE
 * already-ledgered existence probe (its early `return ''` when the path is not there, see
 * lint/main-thread-lint-exemptions.json), and the main-thread ratchet keeps it as the only one.
 * '' therefore means "not there" -- missing, unreadable, or empty -- which is the fail-safe
 * direction: the row keeps its raw command, reads as missing, and the boot prune / a reinstall
 * repairs it. A hook script is never empty in practice, so this cannot mistake a live hook for a
 * dead one.
 * @param {string} scriptPath
 * @returns {boolean}
 */
function hookScriptExists(scriptPath) {
  try { return safeReadFile(scriptPath) !== ''; }
  catch { /* expected: an unreadable script is not a runnable hook -- the row falls back to its raw command */ return false; }
}

/** Per-call memo for `hookScriptExists`: one probe per distinct script path (a settings file normally
 *  names one bin dir per checkout), and NO cache across calls -- a worktree deleted between two status
 *  reads must read as missing on the second one (the repair case). */
function scriptExistsMemo(probe = hookScriptExists) {
  const seen = new Map();
  return (scriptPath) => {
    if (!seen.has(scriptPath)) seen.set(scriptPath, probe(scriptPath));
    return seen.get(scriptPath);
  };
}

/**
 * Parse the
 * command `buildHookCommand` writes — `node "<abs>/<bin>.js" <port> <route>` — into the parts that
 * identify a hook row ACROSS checkouts: the script's basename, whether that script path exists on disk
 * right now, and the `<port> <route>` tail. `hookStatus` keys rows on this instead of the raw command,
 * so a second CTM checkout (a different `CTM_ROOT`/`HOOK_BIN_DIR`) still reads the rows the primary
 * checkout installed as its own plan. The directory is dropped from the identity ONLY when the path
 * exists: a row pointing at a deleted worktree's `claude-hook.js` keeps its raw command, so it still
 * reads as missing and the boot prune/refresh path repairs it.
 * @param {string} cmd
 * @param {(scriptPath:string)=>boolean} [scriptExists] the existence probe; defaults to
 *   `hookScriptExists` (the module's ledgered probe). Injected so a caller/test owns the I/O.
 * @returns {{script:string, scriptExists:boolean, args:string}|null} null when the command is not a
 *   `node <script> <port> <route>` form (a user hook, or a legacy entry with no command)
 */
function normalizeHookCommand(cmd, scriptExists = hookScriptExists) {
  // The win32 exec form is an OBJECT, not a command string — same identity, same answer.
  if (cmd && typeof cmd === 'object') return execFormHookIdentity(cmd, scriptExists);
  if (typeof cmd !== 'string') return null;
  // The quoted form is what JSON.stringify writes; the bare form is the same shape `isOwnClaudeHook`
  // already accepts (an entry edited by hand). Anything else is not ours.
  const m = /^\s*node\s+("([^"]+)"|(\S+))\s+(\d+)\s+(\S+)\s*$/.exec(cmd);
  if (!m) return null;
  const scriptPath = m[2] !== undefined ? m[2] : m[3];
  return { script: path.basename(scriptPath), scriptExists: !!scriptExists(scriptPath), args: `${m[4]} ${m[5]}` };
}

/** The identity of one installed or planned hook row: (kind, matcher, timeout) plus the normalized
 *  command above -- the script's basename and `<port> <route>` when the script exists, the raw command
 *  otherwise (see normalizeHookCommand). */
function hookRowKey(row, scriptExists) {
  // A win32 exec-form row carries its identity in `args`, not `command` (normalizeHookCommand reads
  // either shape), so it keys the same as the POSIX row install() would have written for that port.
  const source = row && Array.isArray(row.args) ? row : (row && row.command);
  const norm = normalizeHookCommand(source, scriptExists);
  const cmd = norm && norm.scriptExists ? `${norm.script} ${norm.args}` : (row && row.command);
  return `${row.kind}\0${row.matcher || ''}\0${cmd}\0${row.timeout}`;
}

/** Legacy marker: older installers stamped it on Claude/Gemini entries. Read-only now: it still
 *  identifies a CTM entry, but nothing writes it (the user's real config loses it, so no check trusts it). */
function ctmMarker(port) {
  return `ctm:${port}:${S.HOOK_BIN_DIR}`;
}

function planTerminalManagedAgent(agent, preset) {
  return {
    agent,
    filePath: expandHome(preset?.configPath || ''),
    format: preset?.configFormat || 'none',
    currentText: '',
    nextText: '',
    willWrite: false,
    changes: [
      { description: 'No config write: CTM tracks this runtime through the managed terminal lifecycle.' },
    ],
  };
}

// ─── Claude settings.json (JSON, array-of-hooks shape) ────────────────────

// Robust read: '' if missing; throws (with an EDEADLK/materialize hint) if unreadable
// (common on this machine: Dropbox placeholder files). Sync + async share both the
// error-message builder and the JSON-parse/error-wrap logic below.
function readFileErrorMessage(e, p) {
  const materialize = e.code === 'EDEADLK' || e.errno === -11 || /deadlock|system error -11/i.test(e.message || '');
  return `cannot read ${p}: ${e.message}${materialize ? ' (file appears to be a cloud-storage placeholder or dataless file — make it available offline, then retry)' : ''}`;
}
function safeReadFile(p) {
  if (!fs.existsSync(p)) return '';
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { throw new Error(readFileErrorMessage(e, p)); }
}
async function safeReadFileAsync(p) {
  try { return await fs.promises.readFile(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw new Error(readFileErrorMessage(e, p)); }
}

function parseClaudeSettingsPayload(p, rawText) {
  if (!rawText) return { __path: p, data: {}, rawText: '' };
  let data;
  try { data = JSON.parse(rawText); }
  catch (e) { throw new Error(`~/.claude/settings.json is not valid JSON: ${e.message}`); }
  return { __path: p, data, rawText };
}
function readClaudeSettings() {
  const p = expandHome('~/.claude/settings.json');
  return parseClaudeSettingsPayload(p, safeReadFile(p));
}
async function readClaudeSettingsAsync(p = expandHome('~/.claude/settings.json')) {
  return parseClaudeSettingsPayload(p, await safeReadFileAsync(p));
} // covers a slow `node` start under host load; the bridge itself stops waiting for CTM after 2 s
function patchClaudeSettings(data, port, opts = {}) {
  const preset = S.getPreset('claude-code');
  // Expand the conditional generic row (only while a plugin contributes). An owned stale
  // `repo-scope` row is already stripped by removeOwnClaudeHooks below, which recognizes CTM rows by
  // command shape, so dropping the row here IS the removal.
  const rows = S.resolveHookRows(preset.hooks, opts);
  const next = { ...(data || {}) };
  next.hooks = { ...(next.hooks || {}) };
  // Strip every CTM entry for this port first, in EVERY event (an entry in an event the plan does
  // not contain would keep hookStatus at 'outdated' forever), THEN push the preset — a preset may
  // register one event twice (Notification has two matchers), so a per-entry strip would delete
  // the entry just pushed. An event left empty and not in the plan is dropped.
  const planned = new Set(rows.map((h) => h.kind));
  for (const [kind, entries] of Object.entries(next.hooks)) {
    if (!Array.isArray(entries)) continue;
    const keep = removeOwnClaudeHooks(entries, port);
    if (keep.length || planned.has(kind)) next.hooks[kind] = keep; else delete next.hooks[kind];
  }
  for (const kind of planned) next.hooks[kind] = next.hooks[kind] || [];
  for (const h of rows) {
    next.hooks[h.kind].push({
      ...(h.matcher ? { matcher: h.matcher } : {}),
      hooks: [buildClaudeHook(h, port, opts)], // Row-owned timeout + asyncRewake; win32 exec form
    });
  }
  return next;
}

/** Is this settings.json hook object ours for <port>? The marker wins; an unmarked entry (older
 *  installers, the duplicated live shape) is recognized by its command shape — the POSIX
 *  `node "<script>" <port> <route>` string, or the win32 exec form's `args`. */
function isOwnClaudeHook(hk, port) {
  if (!hk) return false;
  if (hk.__ctmMarker === ctmMarker(port)) return true;
  const identity = execFormHookIdentity(hk);
  if (identity) return Number(String(hk.args[1])) === Number(port);
  // Any checkout's claude-hook.js on THIS port: one CTM per port, last installer wins (same shape
  // lib/agent-hooks-prune.js parses).
  return typeof hk.command === 'string' && new RegExp(`^node\\s+("[^"]*claude-hook\\.js"|\\S*claude-hook\\.js)\\s+${Number(port)}\\s+\\S+\\s*$`).test(hk.command);
}

/** Drop our hooks from a matcher-group array; a group only loses the CTM hooks in it and is dropped
 *  once empty, so a user's own hook sharing a group survives. */
function removeOwnClaudeHooks(entries, port) {
  const keep = [];
  for (const e of entries) {
    if (!e || !Array.isArray(e.hooks)) { keep.push(e); continue; }
    const hooks = e.hooks.filter((hk) => !isOwnClaudeHook(hk, port));
    if (hooks.length === e.hooks.length) keep.push(e);
    else if (hooks.length) keep.push({ ...e, hooks });
  }
  return keep;
}

// ─── Loud when a before-edit guard is retired from core with no replacement ───
//
// The before-edit repo-scope guard moved out of core. Core now writes the generic
// PreToolUse row (`claude-hook.js <port> plugin-pre-tool-use`) ONLY while a configured plugin declares
// memda.hooks.preToolUse; with none the row is dropped (agent-presets.js#resolveHookRows). An install
// pass on a box that upgraded core but has no contributing plugin therefore REMOVES the retired
// `repo-scope` row — or a `plugin-pre-tool-use` row a plugin once provided — and writes nothing in its
// place. That transition must be loud: the helpers below name what the pass drops, so planInstall()
// carries a typed warning and install() prints one stderr line.

/** The route of a CTM-owned Claude row, or null. Reads the POSIX string form and the win32 exec form
 *  (`args`), the same two shapes hookRowKey normalizes. */
function ownClaudeRoute(hk, port) {
  if (!isOwnClaudeHook(hk, port)) return null;
  const source = Array.isArray(hk.args) ? hk : hk.command;
  const norm = normalizeHookCommand(source);
  const route = norm && norm.args ? norm.args.split(/\s+/)[1] : null;
  return route || null;
}

/** Every route among the CTM-owned Claude rows for <port> in a settings `hooks` object. */
function collectOwnClaudeRoutes(data, port) {
  const routes = new Set();
  for (const entries of Object.values((data && data.hooks) || {})) {
    if (!Array.isArray(entries)) continue;
    for (const e of entries) {
      if (!e || !Array.isArray(e.hooks)) continue;
      for (const hk of e.hooks) {
        const route = ownClaudeRoute(hk, port);
        if (route) routes.add(route);
      }
    }
  }
  return routes;
}

/**
 * The typed warnings for a Claude install pass that drops a before-edit guard with nothing
 * to replace it. `rows` is what resolveHookRows() expands (the plan); when it carries the seam row a
 * contribution exists, so no warning. Empty when nothing guarded was present to begin with.
 * @returns {Array<{code:string, removed:Array<object>, next_step:string}>}
 */
function beforeEditGuardWarnings(data, port, rows) {
  const routes = collectOwnClaudeRoutes(data, port);
  if (!routes.size) return [];
  if (rows.some((r) => r.route === S.PLUGIN_PRE_TOOL_USE_ROUTE)) return [];
  const warnings = [];
  if (routes.has(S.RETIRED_REPO_SCOPE_ROUTE)) {
    warnings.push({ code: 'before_edit_guard_removed_no_plugin', removed: [{ event: 'PreToolUse', route: S.RETIRED_REPO_SCOPE_ROUTE }], next_step: S.BEFORE_EDIT_GUARD_NEXT_STEP });
  }
  if (routes.has(S.PLUGIN_PRE_TOOL_USE_ROUTE)) {
    warnings.push({ code: 'before_edit_guard_lost', removed: [{ event: 'PreToolUse', route: S.PLUGIN_PRE_TOOL_USE_ROUTE }], next_step: S.BEFORE_EDIT_GUARD_NEXT_STEP });
  }
  return warnings;
}

/** One stderr line for a before-edit-guard warning. */
function formatBeforeEditGuardWarning(w) {
  const subject = w.code === 'before_edit_guard_lost'
    ? 'before-edit guard lost: the preToolUse hook a plugin provided was removed because no configured plugin contributes one, so edits are no longer checked'
    : 'before-edit guard retired from core: no configured plugin provides a pre-tool-use hook, so edits are no longer checked';
  return `[agent-hooks] ${subject}. Next step: ${w.next_step || S.BEFORE_EDIT_GUARD_NEXT_STEP}.`;
}

function unpatchClaudeSettings(data, port) {
  const next = { ...(data || {}) };
  if (!next.hooks) return next;
  const hooksOut = {};
  for (const [kind, entries] of Object.entries(next.hooks)) {
    if (!Array.isArray(entries)) { hooksOut[kind] = entries; continue; }
    const keep = removeOwnClaudeHooks(entries, port);
    if (keep.length) hooksOut[kind] = keep;
  }
  if (Object.keys(hooksOut).length) next.hooks = hooksOut; else delete next.hooks;
  return next;
}

// Gemini settings.json lives in lib/agent-hooks-gemini-settings.js. That module owns
// readGeminiSettings / isOwnGeminiHook / removeOwnGeminiEntries / patchGeminiSettings /
// unpatchGeminiSettings plus the GEMINI_TIMEOUT_MS / GEMINI_MATCHER constants; the functions are built
// once at the top of this file from createGeminiSettings() with this file's helpers injected.

// ─── Cursor hooks.json ({ version, hooks: { <event>: [ { command, timeout } ] } }, flat entries) ───

function readCursorHooks() {
  const p = expandHome(S.getPreset('cursor').configPath);
  const rawText = safeReadFile(p);
  try { return { __path: p, data: rawText ? JSON.parse(rawText) : {}, rawText }; }
  catch (e) { throw new Error(`~/.cursor/hooks.json is not valid JSON: ${e.message}`); }
}

/** Is this hooks.json entry ours for <port>? Command shape only, any checkout's cursor-hook.js. */
function isOwnCursorHook(hk, port) {
  return !!hk && typeof hk.command === 'string'
    && new RegExp(`^node\\s+("[^"]*cursor-hook\\.js"|\\S*cursor-hook\\.js)\\s+${Number(port)}\\s+\\S+\\s*$`).test(hk.command);
}

function patchCursorHooks(data, port) {
  const preset = S.getPreset('cursor');
  // A new file gets version 1 (first key); an existing one keeps its own version and key order.
  const next = { ...(data && data.version === undefined ? { version: 1 } : {}), ...(data || {}) };
  next.hooks = { ...(next.hooks || {}) };
  // Strip-then-push as Gemini: a user's entries keep their order; ours go last.
  const planned = new Set(preset.hooks.map((h) => h.kind));
  for (const [kind, entries] of Object.entries(next.hooks)) {
    if (!Array.isArray(entries)) continue;
    const keep = entries.filter((e) => !isOwnCursorHook(e, port));
    if (keep.length || planned.has(kind)) next.hooks[kind] = keep; else delete next.hooks[kind];
  }
  for (const h of preset.hooks) {
    next.hooks[h.kind] = next.hooks[h.kind] || [];
    next.hooks[h.kind].push({ command: buildHookCommand(h.bin, port, h.route), timeout: CURSOR_HOOK_TIMEOUT_S });
  }
  return next;
}

function unpatchCursorHooks(data, port) {
  const next = { ...(data || {}) };
  const out = {};
  for (const [kind, entries] of Object.entries(next.hooks || {})) {
    const keep = Array.isArray(entries) ? entries.filter((e) => !isOwnCursorHook(e, port)) : entries;
    if (!Array.isArray(keep) || keep.length) out[kind] = keep; // an event left as an empty array is dropped
  }
  next.hooks = out;
  return next;
}

/** Copy the file to `<file>.ctm-bak` before CTM's FIRST change; a later change keeps the original backup. */
function backupCursorHooks(filePath) {
  try {
    fs.copyFileSync(filePath, `${filePath}.ctm-bak`, fs.constants.COPYFILE_EXCL);
  } catch (e) {
    if (e.code !== 'EEXIST' && e.code !== 'ENOENT') throw e; // RETHROW: never write a config we could not back up; expected: backup kept / no file yet
  }
}

// ─── Codex config.toml (custom narrow TOML section patcher) ───────────────
// We deliberately avoid pulling a full TOML parser — Codex config is flat enough
// that section-header + body replacement handles the cases we care about:
// adding/replacing the [otel] and [notify] sections. The section-splice technique is
// reused, not vendored.

function readCodexConfig() {
  const p = expandHome('~/.codex/config.toml');
  return { __path: p, text: safeReadFile(p) };
}

// ─── OpenCode plugin file (a whole file we own, not a patch into the user's config) ───

/** Current text of the plugin file plus whether it is ours (first line is the managed line). */
function readOpencodePlugin(preset) {
  const p = expandHome(preset.configPath);
  const text = safeReadFile(p);
  return { __path: p, text, managed: text.split('\n', 1)[0].trim() === S.MANAGED_LINE };
}

function planOpencodePlugin(agent, preset, uninstall) {
  const { __path, text, managed } = readOpencodePlugin(preset);
  if (text && !managed && uninstall) {
    // Not ours: nothing to remove.
    return { agent, filePath: __path, format: 'plugin', currentText: text, nextText: text, willWrite: false, changes: [{ description: `${__path} is not managed by CTM: left in place` }] };
  }
  if (text && !managed) {
    // Never touch a user's own file at our path; the message names it for the setup modal.
    throw new Error(`${__path} exists and is not managed by CTM (its first line is not "${S.MANAGED_LINE}"); leaving it untouched`);
  }
  if (uninstall) {
    return {
      agent, filePath: __path, format: 'plugin', currentText: text, nextText: '', willWrite: !!text, remove: true,
      changes: [{ description: `Remove ${__path}` }],
    };
  }
  return {
    agent, filePath: __path, format: 'plugin', currentText: text, nextText: S.PLUGIN_SOURCE,
    willWrite: text !== S.PLUGIN_SOURCE,
    changes: [
      { description: `plugin file: ${__path}` },
      ...preset.hooks.map((h) => ({ description: `event: ${h.kind} → /hook/opencode/${h.route}` })),
    ],
  };
}

// ─── Unified plan/apply API ───────────────────────────────────────────────

/**
 * Produce a plan for installing hooks for a given agent. Pure — no I/O writes.
 * Returns:
 *   {
 *     agent, filePath, format, willWrite, currentText, nextText,
 *     changes: [ { description, line? } ... ]  // free-form diff for the UI
 *   }
 */
function planInstall(agent, port, opts = {}) {
  const preset = S.getPreset(agent);
  if (!preset) throw new Error(`Unknown agent preset: ${agent}`);
  if (preset.liveStatusMode === 'terminal') return planTerminalManagedAgent(agent, preset);
  if (preset.configFormat === 'plugin') return planOpencodePlugin(agent, preset, false);
  if (agent === 'claude-code') {
    const { __path, data, rawText } = readClaudeSettings();
    const rows = S.resolveHookRows(preset.hooks, opts);
    // A box whose before-edit guard this pass drops (retired `repo-scope` row, or a seam
    // row a plugin no longer contributes) is told loudly; the plan carries the typed warning.
    const warnings = beforeEditGuardWarnings(data, port, rows);
    const next = patchClaudeSettings(data, port, opts);
    const nextText = JSON.stringify(next, null, 2) + '\n';
    return {
      agent, filePath: __path, format: 'json',
      currentText: rawText, nextText,
      willWrite: rawText !== nextText,
      ...(warnings.length ? { warnings } : {}),
      changes: rows.map((h) => ({
        description: `hook: ${h.kind}${h.matcher ? ` (matcher ${h.matcher})` : ''} → bin/${h.bin}.js`,
      })),
    };
  }
  if (agent === 'gemini-cli' || agent === 'cursor') {
    const cursor = agent === 'cursor';
    const { __path, data, rawText } = cursor ? readCursorHooks() : S.readGeminiSettings();
    const nextText = JSON.stringify(cursor ? patchCursorHooks(data, port) : S.patchGeminiSettings(data, port, opts), null, 2) + '\n';
    return {
      agent, filePath: __path, format: 'json', ...(cursor ? { backupFirst: true } : {}),
      currentText: rawText, nextText,
      willWrite: rawText !== nextText,
      changes: preset.hooks.map((h) => ({ description: `hook: ${h.kind} → bin/${h.bin}.js` })),
    };
  }
  if (agent === 'codex') {
    const { __path, text } = readCodexConfig();
    const patched = S.patchCodexConfig(text, port, opts);
    if (patched.refused) {
      // REPORT: a refusal is surfaced on the plan/result and logged; nothing is written.
      console.warn(`[agent-hooks] codex config patch refused (${patched.refused}); ${__path} left untouched`);
    }
    const nextText = patched.text;
    return {
      agent, filePath: __path, format: 'toml',
      currentText: text, nextText,
      willWrite: text !== nextText,
      ...(patched.refused ? { refused: patched.refused } : {}),
      // The Codex patcher reports the same loud transition for its retired `repo-scope-hook`
      // group / a `plugin-hook` group no plugin contributes any more.
      ...(patched.warnings && patched.warnings.length ? { warnings: patched.warnings } : {}),
      changes: [
        { description: `[otel] block → http://localhost:${port}/v1/logs (OTLP/HTTP JSON)` },
        { description: `notify array (top-level, above the first [table]) → ${S.hookShimPath(port, opts)} codex-notify ${port} stop` },
        { description: `[[hooks.PostToolUse]] command → ${S.hookShimPath(port, opts)} codex-workspace-hook ${port} PostToolUse` },
        { description: `[[hooks.UserPromptSubmit]] command → ${S.hookShimPath(port, opts)} ${S.CODEX_HOOK_BINS.UserPromptSubmit} ${port} UserPromptSubmit (timeout 10s; new or changed hooks require review)` },
      ],
    };
  }
  throw new Error(`No planInstall for ${agent}`);
}

function planUninstall(agent, port, opts = {}) {
  const preset = S.getPreset(agent);
  if (!preset) throw new Error(`Unknown agent preset: ${agent}`);
  if (preset.liveStatusMode === 'terminal') return planTerminalManagedAgent(agent, preset);
  if (preset.configFormat === 'plugin') return planOpencodePlugin(agent, preset, true);
  if (agent === 'claude-code') {
    const { __path, data, rawText } = readClaudeSettings();
    const next = unpatchClaudeSettings(data, port);
    const nextText = JSON.stringify(next, null, 2) + '\n';
    return { agent, filePath: __path, format: 'json', currentText: rawText, nextText, willWrite: rawText !== nextText, changes: [{ description: 'Remove CTM hook entries' }] };
  }
  if (agent === 'gemini-cli') {
    const { __path, data, rawText } = S.readGeminiSettings();
    const next = S.unpatchGeminiSettings(data, port);
    const nextText = JSON.stringify(next, null, 2) + '\n';
    return { agent, filePath: __path, format: 'json', currentText: rawText, nextText, willWrite: rawText !== nextText, changes: [{ description: 'Remove CTM hook entries' }] };
  }
  if (agent === 'cursor') {
    const { __path, data, rawText } = readCursorHooks();
    const next = unpatchCursorHooks(data, port);
    // CTM created the file when it left no backup and only the empty shell remains: delete it.
    if (rawText && !safeReadFile(`${__path}.ctm-bak`) && JSON.stringify(next) === '{"version":1,"hooks":{}}') {
      return { agent, filePath: __path, format: 'json', currentText: rawText, nextText: '', willWrite: true, remove: true, changes: [{ description: `Remove ${__path}` }] };
    }
    const nextText = JSON.stringify(next, null, 2) + '\n';
    return { agent, filePath: __path, format: 'json', backupFirst: true, currentText: rawText, nextText, willWrite: rawText !== nextText, changes: [{ description: 'Remove CTM hook entries' }] };
  }
  if (agent === 'codex') {
    const { __path, text } = readCodexConfig();
    const nextText = S.unpatchCodexConfig(text, port);
    return { agent, filePath: __path, format: 'toml', currentText: text, nextText, willWrite: text !== nextText, changes: [{ description: 'Remove [otel] + notify entries' }] };
  }
  throw new Error(`No planUninstall for ${agent}`);
}

/** Apply a plan (install or uninstall). Creates parent dirs if needed. Idempotent.
 *  Avoids creating empty stub files — if the current file didn't exist and the
 *  target content is empty-JSON ("{}" + "\n") or pure whitespace, skip the write. */
function applyPlan(plan) {
  if (!plan || !plan.filePath) throw new Error('invalid plan');
  if (plan.refused) return { written: false, filePath: plan.filePath, refused: plan.refused };
  if (!plan.willWrite) return { written: false, filePath: plan.filePath };
  if (plan.remove) {
    // The plan was built from a managed file; the directory stays (it may hold the user's own plugins).
    fs.unlinkSync(plan.filePath);
    return { written: true, removed: true, filePath: plan.filePath };
  }
  // Don't create a file that's empty-equivalent on a system that didn't have one before.
  const looksEmpty = !plan.nextText.trim() || plan.nextText.trim() === '{}';
  if (!plan.currentText && looksEmpty) {
    return { written: false, filePath: plan.filePath, skipped: 'empty-noop' };
  }
  const dir = path.dirname(plan.filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (plan.format === 'toml') S.backupCodexConfig(plan.filePath);
  if (plan.backupFirst) backupCursorHooks(plan.filePath);
  fs.writeFileSync(plan.filePath, plan.nextText, 'utf8');
  return { written: true, filePath: plan.filePath, bytes: plan.nextText.length };
}

/** Convenience for tests / CLI: install = plan + apply. Codex writes its per-port shim first (a config must
 *  never name a shim CTM could not create; a refused plan writes nothing); uninstall drops the shim. */
function install(agent, port, opts = {}) {
  const plan = planInstall(agent, port, opts);
  if (agent === 'codex' && !plan.refused) S.ensureHookShim({ port, platform: platformOf(opts) });
  const result = applyPlan(plan);
  // The result carries the typed warning and the installer prints one stderr line, so a box
  // that silently lost a before-edit guard is told on the install that dropped it (and on the boot
  // refresh that installs over it).
  if (plan.warnings && plan.warnings.length) {
    result.warnings = plan.warnings;
    for (const w of plan.warnings) console.warn(formatBeforeEditGuardWarning(w));
  }
  return result;
}
function uninstall(agent, port, opts = {}) {
  const result = applyPlan(planUninstall(agent, port, opts));
  if (agent === 'codex') S.removeHookShim({ port, platform: platformOf(opts) });
  return result;
}

// ─── hookStatus: structural, never a marker ───────────────────────────────

/** Every CTM hook for <port> in a settings.json `hooks` object, as { kind, matcher, command }.
 *  Claude nests hooks in matcher groups; Gemini entries are flat — both shapes are walked. */
function collectOwnHooks(hooksObj, isOwn, port) {
  const out = [];
  for (const [kind, entries] of Object.entries(hooksObj && typeof hooksObj === 'object' ? hooksObj : {})) {
    if (!Array.isArray(entries)) continue;
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue;
      const list = Array.isArray(e.hooks) ? e.hooks : [e];
      for (const hk of list) if (isOwn(hk, port)) out.push({ kind, matcher: e.matcher || null, command: hk.command, args: hk.args, timeout: hk.timeout });
    }
  }
  return out;
}

/**
 * State of the live-status hooks for <agent> on <port>, from the file's structure:
 *   installed — every planned (event, matcher, command) is present exactly once and no other CTM
 *               entry for this port exists; outdated — some CTM entry exists and the set differs
 *               from the plan; missing — none exists (also: the file is unreadable, with `error`);
 *   terminal — a preset without hooks. `extra` lists surplus copies of a planned entry too.
 */
function hookStatus(agent, port, opts = {}) {
  const preset = S.getPreset(agent);
  const filePath = expandHome(preset?.configPath || '');
  const base = { missing: [], extra: [], filePath };
  // A non-preset agent id has NO plan, so there is no row that could
  // read as installed -- an empty `missing` list here would say "installed" (lead-wake.js's
  // workerWatchInstalled already treats `missing: null` as NOT installed). `filePath` is unknown too.
  if (!preset) return { state: 'unknown-agent', missing: null, extra: [], filePath: '' };
  if (preset.liveStatusMode === 'terminal') return { state: 'terminal', ...base };
  const claude = agent === 'claude-code';
  const gemini = agent === 'gemini-cli';
  // Plan identity is what install() writes: Claude rows are bare entries in a matcher group,
  // Gemini rows are `{matcher:'*', hooks:[…]}` groups timed in ms (0.58 schema), cursor rows are
  // flat `{command, timeout}` entries timed in seconds. The row-owned timeout is part of
  // the identity; asyncRewake deliberately is not. The command is compared NORMALIZED (script
  // basename + port + route) so which checkout wrote the row does not change the answer; a row whose
  // script path is gone keeps its raw command and so stays missing.
  // Identity is what install() writes, so expand the conditional generic row the same way
  // patchClaudeSettings does — with no contribution it is not part of the plan (and so reads as no
  // row, never as a missing one).
  const planned = S.resolveHookRows(preset.hooks || [], opts).map((h) => ({
    kind: h.kind,
    matcher: gemini ? S.GEMINI_MATCHER : (h.matcher || null),
    route: h.route,
    command: buildHookCommand(h.bin, port, h.route),
    timeout: h.timeoutS || (gemini ? S.GEMINI_TIMEOUT_MS : (agent === 'cursor' ? CURSOR_HOOK_TIMEOUT_S : HOOK_TIMEOUT_S)),
  }));
  const missingAll = planned.map(({ kind, matcher, route }) => ({ kind, matcher, route }));
  try {
    if (agent === 'codex') {
      const { text } = readCodexConfig();
      // Plan-equality, not a shape probe:
      // `outdated` whenever the idempotent patcher would change a byte or the shim body drifted; a
      // refusal carries `error`, which refreshOutdatedHooks never writes.
      if (!S.isCtmNotifyText(text) || !S.codexExporterForm(text, port)) return { state: 'missing', ...base };
      const plan = planInstall('codex', port, opts);
      const drift = plan.willWrite || S.hookShimState({ port, platform: platformOf(opts) }) !== 'current';
      return { state: drift ? 'outdated' : 'installed', ...base, ...(plan.refused ? { error: `refused:${plan.refused}` } : {}) };
    }
    if (preset.configFormat === 'plugin') {
      const { text, managed } = readOpencodePlugin(preset);
      if (text && !managed) {
        return { state: 'missing', ...base, missing: missingAll, error: `${filePath} exists and is not managed by CTM` };
      }
      if (!text) return { state: 'missing', ...base, missing: missingAll };
      return text === S.PLUGIN_SOURCE ? { state: 'installed', ...base } : { state: 'outdated', ...base, missing: missingAll };
    }
    if (!claude && agent !== 'gemini-cli' && agent !== 'cursor') return { state: 'missing', ...base, missing: missingAll };
    const cursor = agent === 'cursor';
    const { data } = claude ? readClaudeSettings() : (cursor ? readCursorHooks() : S.readGeminiSettings());
    const own = collectOwnHooks(data && data.hooks, claude ? isOwnClaudeHook : (cursor ? isOwnCursorHook : S.isOwnGeminiHook), port);
    const seen = new Map(); const extra = [];
    // One probe per distinct script path for this call (the module's ledgered existence probe,
    // never a second sync site -- see hookScriptExists/scriptExistsMemo).
    const scriptExists = scriptExistsMemo();
    const plannedKeys = new Set(planned.map((p) => hookRowKey(p, scriptExists)));
    for (const o of own) {
      const k = hookRowKey(o, scriptExists);
      if (plannedKeys.has(k) && !seen.has(k)) seen.set(k, true);
      else extra.push(o);
    }
    const missing = planned.filter((p) => !seen.has(hookRowKey(p, scriptExists)))
      .map(({ kind, matcher, route }) => ({ kind, matcher, route }));
    const state = !own.length ? 'missing' : (!missing.length && !extra.length ? 'installed' : 'outdated');
    return { state, missing, extra, filePath };
  } catch (e) {
    // REPORT: an unreadable or unparsable config is "not enabled" with the reason attached; the
    // status endpoint must keep answering for the other agents.
    return { state: 'missing', ...base, missing: agent === 'codex' ? [] : missingAll, error: e.message };
  }
}

/** Are this agent's live-status hooks in place for <port>? A terminal-managed preset never needs setup. */
function isInstalled(agent, port, opts = {}) {
  const { state } = hookStatus(agent, port, opts);
  return state === 'installed' || state === 'terminal';
}
exports.expandHome = expandHome;
exports.buildHookCommand = buildHookCommand;
exports.buildClaudeHook = buildClaudeHook;
exports.buildWindowsHookCommand = buildWindowsHookCommand;
exports.execFormHookIdentity = execFormHookIdentity;
exports.ctmMarker = ctmMarker;
exports.planTerminalManagedAgent = planTerminalManagedAgent;
exports.readFileErrorMessage = readFileErrorMessage;
exports.safeReadFile = safeReadFile;
exports.safeReadFileAsync = safeReadFileAsync;
exports.parseClaudeSettingsPayload = parseClaudeSettingsPayload;
exports.readClaudeSettings = readClaudeSettings;
exports.readClaudeSettingsAsync = readClaudeSettingsAsync;
exports.patchClaudeSettings = patchClaudeSettings;
exports.isOwnClaudeHook = isOwnClaudeHook;
exports.removeOwnClaudeHooks = removeOwnClaudeHooks;
exports.beforeEditGuardWarnings = beforeEditGuardWarnings;
exports.formatBeforeEditGuardWarning = formatBeforeEditGuardWarning;
exports.unpatchClaudeSettings = unpatchClaudeSettings;
exports.readCursorHooks = readCursorHooks;
exports.isOwnCursorHook = isOwnCursorHook;
exports.patchCursorHooks = patchCursorHooks;
exports.unpatchCursorHooks = unpatchCursorHooks;
exports.backupCursorHooks = backupCursorHooks;
exports.readCodexConfig = readCodexConfig;
exports.readOpencodePlugin = readOpencodePlugin;
exports.planOpencodePlugin = planOpencodePlugin;
exports.planInstall = planInstall;
exports.planUninstall = planUninstall;
exports.applyPlan = applyPlan;
exports.install = install;
exports.uninstall = uninstall;
exports.collectOwnHooks = collectOwnHooks;
exports.hookStatus = hookStatus;
exports.isInstalled = isInstalled;
exports.CURSOR_HOOK_TIMEOUT_S = CURSOR_HOOK_TIMEOUT_S;
