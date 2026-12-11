// Codex ~/.codex/config.toml patcher (custom narrow TOML section patcher).
//
// Split out of agent-hooks-installer.js (file-size ratchet). We deliberately avoid a full TOML
// parser — Codex config is flat enough that header-aware line handling covers what we need:
// (re)writing the [otel] table and the TOP-LEVEL `notify = [...]` key.
//
// A bare `key = value` line belongs to the LAST table header
// above it, so `notify` appended after `[otel]` is scoped as otel.notify and Codex never runs it
// (the turn-end hook silently never fires). The key is therefore always written above the first
// table header, and a copy stranded under a table is migrated by migrateCodexNotify().

const fs = require('fs');
const { hookShimPath } = require('./agent-hooks-shim');
const { WIN32 } = require('@memda/shared/platform/fs-path.js');
const { quotePowerShell } = require('@memda/shared/platform/shell.js');
const { BEFORE_EDIT_GUARD_NEXT_STEP } = require('./agent-presets');

function parseTomlDottedKeySegments(value) {
  const src = String(value || '');
  const segments = [];
  let i = 0;
  const skipWs = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };

  while (i < src.length) {
    skipWs();
    if (i >= src.length) break;

    const quote = src[i] === '"' || src[i] === "'" ? src[i++] : '';
    if (quote) {
      let segment = '';
      let closed = false;
      while (i < src.length) {
        const ch = src[i++];
        if (quote === '"' && ch === '\\' && i < src.length) {
          segment += src[i++];
          continue;
        }
        if (ch === quote) {
          closed = true;
          break;
        }
        segment += ch;
      }
      if (!closed) return null;
      segments.push(segment);
    } else {
      const start = i;
      while (i < src.length && src[i] !== '.') i++;
      const segment = src.slice(start, i).trim();
      if (!segment) return null;
      segments.push(segment);
    }

    skipWs();
    if (i >= src.length) break;
    if (src[i] !== '.') return null;
    i++;
  }

  return segments.length ? segments : null;
}

function parseTomlTableHeader(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('[')) return null;
  const isArray = trimmed.startsWith('[[');
  const openLen = isArray ? 2 : 1;
  const closeLen = isArray ? 2 : 1;
  let quote = '';
  let escaped = false;
  let end = -1;

  for (let i = openLen; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (isArray ? (ch === ']' && trimmed[i + 1] === ']') : ch === ']') {
      end = i;
      break;
    }
  }
  if (end < 0) return null;

  const rest = trimmed.slice(end + closeLen).trim();
  if (rest && !rest.startsWith('#')) return null;
  const segments = parseTomlDottedKeySegments(trimmed.slice(openLen, end));
  return segments ? { segments, isArray } : null;
}

function tomlHeaderBelongsToSection(header, sectionName) {
  const target = String(sectionName || '').trim();
  return !!target && !!header && Array.isArray(header.segments) && header.segments[0] === target;
}

/**
 * Statement scanner. TOML statements are found by tracking bracket depth and string state, so a
 * `[` inside a string never counts and an array-element line (`["a"]`) inside a multi-line array is
 * never mistaken for a table header. Each statement is { kind, start, end, key, table } where
 * start/end are inclusive line indexes and `table` is the dotted name of the table it sits in
 * (null = top level). `balanced` is false when the file ends inside a bracket or a string.
 */
function consumeTomlLine(line, st) {
  for (let k = 0; k < line.length; k++) {
    if (st.ml) {
      if (line.startsWith(st.ml, k)) { st.ml = ''; k += 2; }
      else if (st.ml === '"""' && line[k] === '\\') k++;
      continue;
    }
    const c = line[k];
    if (c === '#') break;
    if (line.startsWith('"""', k) || line.startsWith("'''", k)) { st.ml = line.substr(k, 3); k += 2; continue; }
    if (c === '"') {
      k++;
      while (k < line.length && line[k] !== '"') { if (line[k] === '\\') k++; k++; }
      continue;
    }
    if (c === "'") {
      k++;
      while (k < line.length && line[k] !== "'") k++;
      continue;
    }
    if (c === '[' || c === '{') st.depth++;
    else if (c === ']' || c === '}') st.depth = Math.max(0, st.depth - 1);
  }
}

function scanTomlStatements(text) {
  const lines = String(text || '').split('\n');
  const statements = [];
  let table = null;
  let i = 0;
  let balanced = true;
  while (i < lines.length) {
    const start = i;
    const first = lines[i];
    const trimmed = first.trim();
    const st = { depth: 0, ml: '' };
    let kind = 'other';
    let key = null;
    let header = null;
    if (!trimmed) kind = 'blank';
    else if (trimmed.startsWith('#')) kind = 'comment';
    else if ((header = parseTomlTableHeader(first))) kind = 'header';
    else {
      const m = /^\s*([A-Za-z0-9_.\-"' ]+?)\s*=/.exec(first);
      if (m) { kind = 'key'; key = m[1].replace(/\s+/g, '').replace(/["']/g, ''); }
    }
    consumeTomlLine(first, st);
    while ((st.depth > 0 || st.ml) && i + 1 < lines.length) { i++; consumeTomlLine(lines[i], st); }
    if (st.depth > 0 || st.ml) balanced = false;
    if (kind === 'header') table = header.segments.join('.');
    statements.push({ kind, start, end: i, key, header, table });
    i++;
  }
  return { lines, statements, balanced };
}

const stmtText = (lines, s) => lines.slice(s.start, s.end + 1).join('\n');

function linesWithout(lines, doomed) {
  const dead = new Set();
  for (const s of doomed) for (let l = s.start; l <= s.end; l++) dead.add(l);
  return lines.filter((_, l) => !dead.has(l));
}

/** Drop the given statements; a blank line directly above a dropped key goes with it so a removal
 *  never leaves a double blank. */
function dropStatements(lines, doomed) {
  const withBlanks = [...doomed];
  for (const s of doomed) {
    if (s.kind === 'key' && s.start > 0 && lines[s.start - 1].trim() === '') {
      withBlanks.push({ start: s.start - 1, end: s.start - 1 });
    }
  }
  return linesWithout(lines, withBlanks);
}

const tidyTail = (lines) => {
  const out = lines.slice();
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  return out.join('\n') + (out.length ? '\n' : '');
};

const isPlainTable = (s, name) => s.kind === 'header' && !s.header.isArray && s.header.segments.join('.') === name;

/** Header statement `idx` plus its body up to the next header, excluding a trailing comment block
 *  (that comment is attached to the NEXT table). */
function tableBodyStatements(statements, idx) {
  const out = [statements[idx]];
  for (let j = idx + 1; j < statements.length && statements[j].kind !== 'header'; j++) out.push(statements[j]);
  while (out.length > 1 && out[out.length - 1].kind === 'comment') out.pop();
  return out;
}

/**
 * Remove a TOML section tree (e.g. [otel] and [otel.exporter]) and its body.
 * Stops at the next table whose first dotted-key segment is not sectionName,
 * including quoted/dotted headers such as [mcp_servers."memda"].
 */
function stripTomlSection(text, sectionName) {
  const { lines, statements } = scanTomlStatements(text);
  const doomed = [];
  let skipping = false;
  for (let idx = 0; idx < statements.length; idx++) {
    const s = statements[idx];
    if (s.kind !== 'header') continue;
    skipping = tomlHeaderBelongsToSection(s.header, sectionName);
    if (skipping) doomed.push(...tableBodyStatements(statements, idx));
  }
  return tidyTail(linesWithout(lines, doomed));
}

/** Strip our marker-comment lines (left behind by earlier versions of the patcher). */
function stripCtmMarkerLines(text) {
  return text
    .split('\n')
    .filter((line) => !/^\s*#\s*---\s*ctm-hooks-(begin|end)\s*---\s*$/.test(line))
    .join('\n');
}

// The notify marker CTM owns, and the one predicate every ownership site uses. It matches BOTH
// forms CTM has ever written: the legacy `…/codex-notify.js` script path in the array, and the
// stable-shim form's quoted array element `"codex-notify"`. A quoted-element match is deliberately
// exact, so a user notify like `["say", "codex-notify-done"]` is NOT treated as ours.
const OWNS_NOTIFY = 'codex-notify';

/** Does this TOML text (a line, or a whole file) name CTM's Codex notify? */
function isCtmNotifyText(text) {
  const t = String(text || '');
  return t.includes(`${OWNS_NOTIFY}.js`) || t.includes(`"${OWNS_NOTIFY}"`);
}

/** Index of the line where a top-level key may be inserted: the first real table header, hoisted
 *  above any comment block attached directly to it. Returns lines.length when there is no table. */
function firstTableLineIndex(scan) {
  const hi = scan.statements.findIndex((s) => s.kind === 'header');
  if (hi < 0) return scan.lines.length;
  // Hoist only over statements of kind `comment`: a raw `#` line may be the tail of a multi-line string.
  let at = hi;
  while (at > 0 && scan.statements[at - 1].kind === 'comment') at--;
  return scan.statements[at].start;
}

/** Insert a top-level `key = value` line above the first table header. */
function insertTopLevelKey(text, keyLine) {
  const scan = scanTomlStatements(text);
  const idx = firstTableLineIndex(scan);
  const before = scan.lines.slice(0, idx);
  const after = scan.lines.slice(idx);
  while (before.length && before[before.length - 1].trim() === '') before.pop();
  const out = [...before, ...(before.length ? [''] : []), keyLine, ...(after.length ? [''] : []), ...after];
  return out.join('\n');
}

/** The top-level `notify` line CTM writes. It names the per-port stable shim (`~/.memda/bin/ctm-hook-<port>`),
 *  never a repo path, so a CTM checkout move cannot change a byte Codex hashes for hook trust.
 *
 *  On win32 the shim is a `.js` file, so the line is the argv form — Codex
 *  starts the array's first element (node) with the rest as arguments, and appends its JSON payload
 *  as one more. `process.execPath` is the absolute node (there is no installer node-path option). */
function codexNotifyLine(port, { platform = process.platform, nodePath = process.execPath, shimPath = hookShimPath(port, { platform }) } = {}) {
  if (platform === WIN32) return `notify = [${JSON.stringify(nodePath)}, ${JSON.stringify(shimPath)}, "codex-notify", "${port}", "stop"]`;
  return `notify = [${JSON.stringify(shimPath)}, "codex-notify", "${port}", "stop"]`;
}

/** Every bin CTM has ever written for Codex's PreToolUse event, in write order. `plugin-hook` is the
 *  Generic before-edit seam (only while a plugin contributes); `repo-scope-hook` is its retired
 *  predecessor, kept here so a stale group is still RECOGNIZED for removal but never written. */
const KNOWN_PRE_TOOL_USE_BINS = Object.freeze(['codex-lead-work-hook', 'plugin-hook', 'repo-scope-hook']);

// The seam bin core writes only while a plugin contributes, and its retired predecessor.
// Same "one name" idea as agent-presets.js's route constants; the detection below reads what a pass
// is about to drop.
const PLUGIN_HOOK_BIN = 'plugin-hook';
const RETIRED_REPO_SCOPE_BIN = 'repo-scope-hook';

/** The CTM-owned Codex hook bins, per event, in the order CTM writes their groups. Each command names
 *  the per-port stable shim (never a repo path), so a checkout move leaves every byte Codex hashes for
 *  hook trust unchanged; only the shim body moves. An event with two bins (PreToolUse) owns two
 *  `[[hooks.<event>]]` groups. */
const CODEX_HOOK_BINS = {
  PostToolUse: Object.freeze(['codex-workspace-hook']),
  UserPromptSubmit: Object.freeze(['agent-memory-hook']),
  // Codex's PreToolUse event carries the lead-work deny (bin/codex-lead-work-hook.js).
  // The SECOND group is the generic before-edit seam
  // (bin/plugin-hook.js), written only while a configured plugin declares a contribution; with none
  // the event owns only the lead-work group. The lead-work group is always first, so its positional
  // trust key (codex-rs `event:group:child`) never moves.
  get PreToolUse() { return codexPreToolUseBins(); },
};

/** The PreToolUse bins to WRITE: the lead-work deny always, plus the generic seam while a configured
 *  plugin declares a before-edit contribution. `opts.contributions` is injectable (tests). */
function codexPreToolUseBins(opts = {}) {
  let list = opts.contributions;
  if (list === undefined) {
    try { list = require('@memda/shared/plugin-host').listHookContributions(); }
    catch { list = []; /* expected: no plugin host -> core owns only the lead-work group */ }
  }
  return Array.isArray(list) && list.length ? ['codex-lead-work-hook', 'plugin-hook'] : ['codex-lead-work-hook'];
}

/** The bins to write for <event>: conditional for PreToolUse, the static list otherwise. */
function codexHookBins(event, opts = {}) {
  return event === 'PreToolUse' ? codexPreToolUseBins(opts) : CODEX_HOOK_BINS[event];
}

/** The command for ONE CTM bin of <event> (default: the event's first bin), so a caller that only
 *  ever wrote one bin per event keeps its exact bytes. */
function codexHookCommand(port, event, { bin, platform = process.platform, nodePath = process.execPath, shimPath = hookShimPath(port, { platform }) } = {}) {
  const target = bin || codexHookBins(event)[0];
  // win32 names the node executable and the `.js` shim through PowerShell's
  // call operator, with both paths `quotePowerShell`-quoted — no `cmd.exe`, and a space in either
  // path cannot split the command. POSIX keeps the bare `<shim> <bin> <port> <event>` line.
  if (platform === WIN32) {
    return `& ${quotePowerShell(nodePath)} ${quotePowerShell(shimPath)} ${target} ${port} ${event}`;
  }
  return `${JSON.stringify(shimPath)} ${target} ${port} ${event}`;
}

/** Every CTM-owned command for <event>, one per bin, in write order. */
function codexHookCommands(port, event, opts = {}) {
  return codexHookBins(event, opts).map((bin) => codexHookCommand(port, event, { ...opts, bin }));
}

/** Codex's otlp-http exporter posts to the endpoint verbatim, so it must carry the OTLP logs path. */
function codexExporterLine(port) {
  return `exporter = { otlp-http = { endpoint = "http://localhost:${port}/v1/logs", protocol = "json" } }`;
}

/** 'current' (…/v1/logs), 'stale' (path-less, written by older CTM), or null when the text names neither. */
function codexExporterForm(text, port) {
  const t = String(text || '');
  if (t.includes(`localhost:${port}/v1/logs`)) return 'current';
  if (new RegExp(`localhost:${port}(?![0-9])`).test(t)) return 'stale';
  return null;
}

const isExporterKey = (s) => s.kind === 'key' && (s.key === 'exporter' || s.key.startsWith('exporter.'));

/** Legacy `[notify]` TABLE written by older CTM versions (wrong shape, Codex refuses to start on
 *  it): removed only when its body names our binary. */
function stripLegacyNotifyTable(text) {
  const scan = scanTomlStatements(text);
  const doomed = [];
  scan.statements.forEach((s, idx) => {
    if (!isPlainTable(s, 'notify')) return;
    const body = tableBodyStatements(scan.statements, idx);
    if (body.some((b) => isCtmNotifyText(stmtText(scan.lines, b)))) doomed.push(...body);
  });
  return doomed.length ? tidyTail(linesWithout(scan.lines, doomed)) : text;
}

/** A top-level `otel` / `otel.*` key (or dotted `exporter.*` keys under [otel]) means the user already defines the
 *  table another way: a second `[otel]` header would redefine it. */
function otelShapeRefusal(scan) {
  for (const s of scan.statements) {
    if (s.kind !== 'key') continue;
    if (s.table === null && (s.key === 'otel' || s.key.startsWith('otel.'))) return 'otel-top-level-key';
    if (s.table === 'otel' && s.key.startsWith('exporter.')) return 'otel-top-level-key';
  }
  return null;
}

/** Why the config must not be patched, or null. Pure. */
function codexPatchRefusal(scan) {
  if (!scan.balanced) return 'unbalanced-toml';
  const otelShape = otelShapeRefusal(scan);
  if (otelShape) return otelShape;
  for (const s of scan.statements) {
    if (s.kind === 'key' && s.table === null && s.key === 'notify') {
      if (s.end > s.start) return 'notify-multiline';
      if (!isCtmNotifyText(stmtText(scan.lines, s))) return 'notify-user-value';
    }
    if (s.kind === 'header' && s.header.segments[0] === 'otel' && s.header.segments[1] === 'exporter') return 'otel-exporter-subtable';
  }
  return null;
}

/**
 * Install: top-level `notify` (above the first table) + CTM's `exporter` key merged into [otel]
 * (the user's other otel keys and sub-tables are kept). Returns { text, changed, refused? };
 * on refusal `text` is the input untouched.
 */
const workspaceHooks = require('./agent-hooks-codex-workspace')({ scanTomlStatements, tableBodyStatements, stmtText, linesWithout });

/**
 * The typed warnings for a Codex install pass that drops a before-edit guard group with
 * nothing to replace it. `preBins` is what codexHookBins('PreToolUse') WRITES; when it carries the
 * seam bin a contribution exists, so no warning. `scan` is the scan of the INPUT text (before any
 * mutation).
 * @returns {Array<{code:string, removed:Array<object>, next_step:string}>}
 */
function codexGuardWarnings(scan, port, preBins) {
  if (preBins.includes(PLUGIN_HOOK_BIN)) return [];
  const bins = new Set(workspaceHooks.ownedEntries(scan, 'PreToolUse', port).map((e) => e.bin));
  const warnings = [];
  if (bins.has(RETIRED_REPO_SCOPE_BIN)) {
    warnings.push({ code: 'before_edit_guard_removed_no_plugin', removed: [{ event: 'PreToolUse', bin: RETIRED_REPO_SCOPE_BIN }], next_step: BEFORE_EDIT_GUARD_NEXT_STEP });
  }
  if (bins.has(PLUGIN_HOOK_BIN)) {
    warnings.push({ code: 'before_edit_guard_lost', removed: [{ event: 'PreToolUse', bin: PLUGIN_HOOK_BIN }], next_step: BEFORE_EDIT_GUARD_NEXT_STEP });
  }
  return warnings;
}

function patchCodexConfig(text, port, opts = {}) {
  const { platform = process.platform, nodePath = process.execPath } = opts;
  const shimPath = opts.shimPath || hookShimPath(port, { platform });
  const input = String(text || '');
  let scan = scanTomlStatements(input);
  // The event still RECOGNIZES every bin it has ever owned (so a stale group is
  // detectable), writes only the wanted ones, and drops a stale owned bin's group.
  const preBins = codexHookBins('PreToolUse', opts);
  const preOpts = { staleBins: KNOWN_PRE_TOOL_USE_BINS.filter((bin) => !preBins.includes(bin)) };
  const refused = codexPatchRefusal(scan) || workspaceHooks.refusal(scan, port, preOpts);
  if (refused) return { text: input, changed: false, refused };
  const warnings = codexGuardWarnings(scan, port, preBins);

  const notifyLine = codexNotifyLine(port, { platform, nodePath, shimPath });
  let cur = stripLegacyNotifyTable(input);
  scan = scanTomlStatements(cur);
  // A CTM-written notify stranded under [otel] is scoped otel.notify and never fires.
  const stranded = scan.statements.filter((s) => s.kind === 'key' && s.key === 'notify' && s.table === 'otel'
    && isCtmNotifyText(stmtText(scan.lines, s)));
  if (stranded.length) cur = dropStatements(scan.lines, stranded).join('\n');
  cur = stripCtmMarkerLines(cur);

  scan = scanTomlStatements(cur);
  const top = scan.statements.find((s) => s.kind === 'key' && s.table === null && s.key === 'notify');
  if (top) {
    if (scan.lines[top.start] !== notifyLine) { scan.lines[top.start] = notifyLine; cur = scan.lines.join('\n'); }
  } else {
    cur = insertTopLevelKey(cur.replace(/\n+$/, ''), notifyLine);
  }

  scan = scanTomlStatements(cur);
  const exporterLine = codexExporterLine(port);
  if (!scan.statements.some((s) => isPlainTable(s, 'otel'))) {
    cur = cur.replace(/\n+$/, '') + '\n\n[otel]\n' + exporterLine + '\n';
  } else {
    const lines = dropStatements(scan.lines, scan.statements.filter((s) => s.table === 'otel' && isExporterKey(s)));
    const header = scanTomlStatements(lines.join('\n')).statements.find((s) => isPlainTable(s, 'otel'));
    lines.splice(header.end + 1, 0, exporterLine);
    cur = lines.join('\n');
  }
  // The commands name the stable per-port shim, so Codex's trusted-hook hash survives a checkout move.
  // Three events, in the order CTM has ever written them: PostToolUse (workspace status), then
  // UserPromptSubmit (automatic memory), then PreToolUse. Each call edits CTM's own target for
  // that event where it already is (appending a group only for a bin the event has none for), so a
  // refresh never renumbers a sibling hook's positional trust key and the set stays idempotent. The
  // refusal check above covered EVERY event on the untouched input, so an ambiguous structure in one
  // event can never leave another half-migrated. Appending the new event LAST also keeps the two
  // previously-written groups byte-identical, which is what Codex hashed for trust.
  //
  // PreToolUse owns TWO bins — the lead-work deny, then the
  // before-edit repo-scope deny — so `codexHookCommands` hands `patch()` both, and the repo-scope group
  // is appended after the lead-work group, leaving the lead-work group's trust key where it was.
  cur = workspaceHooks.patch(cur, port, codexHookCommands(port, 'PostToolUse', { platform, nodePath, shimPath }), 'PostToolUse');
  cur = workspaceHooks.patch(cur, port, codexHookCommands(port, 'UserPromptSubmit', { platform, nodePath, shimPath }), 'UserPromptSubmit');
  cur = workspaceHooks.patch(cur, port, codexHookCommands(port, 'PreToolUse', { platform, nodePath, shimPath, contributions: opts.contributions }), 'PreToolUse', preOpts);
  return { text: cur, changed: cur !== input, ...(warnings.length ? { warnings } : {}) };
}

/** Uninstall: remove only what the installer wrote (our notify, our exporter key, an [otel] table
 *  left empty). Pure; returns the new text (the input itself when there is nothing of ours). */
function unpatchCodexConfig(text, port, opts = {}) {
  const input = String(text || '');
  let cur = stripLegacyNotifyTable(input);
  cur = workspaceHooks.remove(cur, port, 'PostToolUse');
  cur = workspaceHooks.remove(cur, port, 'UserPromptSubmit');
  // Remove every PreToolUse group CTM has ever owned (lead-work, the generic seam, the retired
  // repo-scope bin) — the recognition set, not the conditional write set.
  cur = workspaceHooks.remove(cur, port, 'PreToolUse');
  let scan = scanTomlStatements(cur);
  if (!scan.balanced) return input;
  const doomed = scan.statements.filter((s) => s.kind === 'key' && s.key === 'notify' && (s.table === null || s.table === 'otel')
    && isCtmNotifyText(stmtText(scan.lines, s)));
  doomed.push(...scan.statements.filter((s) => s.table === 'otel' && isExporterKey(s) && stmtText(scan.lines, s).includes(`localhost:${port}`)));
  if (doomed.length) cur = dropStatements(scan.lines, doomed).join('\n');
  scan = scanTomlStatements(cur);
  const otelIdx = scan.statements.findIndex((s) => isPlainTable(s, 'otel'));
  if (otelIdx >= 0) {
    const body = tableBodyStatements(scan.statements, otelIdx);
    const next = scan.statements[otelIdx + body.length];
    const hasSubtable = next && next.kind === 'header' && next.header.segments[0] === 'otel';
    if (!hasSubtable && body.slice(1).every((b) => b.kind === 'blank' || b.kind === 'comment')) {
      cur = linesWithout(scan.lines, body).join('\n');
    }
  }
  const stripped = stripCtmMarkerLines(cur);
  return stripped === input ? input : tidyTail(stripped.split('\n'));
}

/**
 * Boot-prune migration: move a CTM `notify = [...]` line (legacy `codex-notify.js` path or the shim
 * form's `"codex-notify"` array element) stranded under a table
 * (the live [otel] shape) to the top level. If a top-level notify already exists the stranded
 * copy is just dropped. Single-line values only (what the installer writes). Pure.
 * Returns { text, moved, removed } — `removed` lists the dropped lines for logging.
 */
function migrateCodexNotify(text) {
  const input = String(text || '');
  const scan = scanTomlStatements(input);
  if (!scan.balanced || otelShapeRefusal(scan)) return { text: input, moved: false, removed: [] };
  const topLevelNotify = scan.statements.some((s) => s.kind === 'key' && s.table === null && s.key === 'notify');
  const doomed = scan.statements.filter((s) => s.kind === 'key' && s.key === 'notify' && s.table !== null
    && s.end === s.start && isCtmNotifyText(scan.lines[s.start]));
  if (!doomed.length) return { text: input, moved: false, removed: [] };
  const removed = doomed.map((s) => ({ table: s.table, line: scan.lines[s.start].trim() }));
  const cleaned = dropStatements(scan.lines, doomed).join('\n');
  return { text: topLevelNotify ? cleaned : insertTopLevelKey(cleaned, removed[0].line), moved: !topLevelNotify, removed };
}

/** Copy the existing config to `<file>.ctm-bak` (same directory, overwrites the previous backup).
 *  Called before every write to a Codex config; a missing file has nothing to back up. */
function backupCodexConfig(filePath) {
  try {
    fs.copyFileSync(filePath, `${filePath}.ctm-bak`);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false; // expected: first install, nothing to back up
    throw e; // RETHROW: never write a config we could not back up
  }
}

module.exports = {
  codexExporterForm, codexNotifyLine, codexHookCommand, codexHookCommands, codexHookBins, codexGuardWarnings, CODEX_HOOK_BINS, KNOWN_PRE_TOOL_USE_BINS, PLUGIN_HOOK_BIN, RETIRED_REPO_SCOPE_BIN, isCtmNotifyText,
  parseTomlTableHeader, stripTomlSection, stripCtmMarkerLines,
  patchCodexConfig, unpatchCodexConfig, migrateCodexNotify, backupCodexConfig,
  scanTomlStatements,
};
