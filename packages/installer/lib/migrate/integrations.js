'use strict';

// The integrations step.
//
// The migrator copies a legacy home into a new one; this module moves the bindings OUTSIDE the home
// that still point at the legacy install. It is called by the orchestrator (packages/installer/lib/migrate/
// index.js) at its `integrations` step, between `transform-files` and `service`, through this fixed
// contract (it owns orchestration, the journal, the lock, rollback order and the service step):
//
//   planIntegrations({ home, targetRoot, legacy, current, fs, legacyHome, maps })
//                                                               -> { items, refusals, rewrites }  // read-only
//   applyIntegrations(plan, { home, targetRoot, exec, fs })     -> { applied, backedUp } // idempotent
//   finalizeIntegrations(plan, { home, targetRoot, exec, fs })  -> { removed }           // legacy entries only
//   rollbackIntegrations({ home, targetRoot, exec, fs })        -> { restored }          // restore backups
//   Item = { id, row, kind, file, state: 'present'|'absent'|'foreign', action, note }
//
// Adds one binding kind that DOES write: `marketplace`. The `ctm-local` marketplace the
// install registered in three client configs names a directory under the legacy home;
// `rewrites` carries each leaf to re-point (`{ id, file, format, keys|value, from, to }`) and apply
// edits exactly those leaves, keeping the file's bytes elsewhere and its mode. `legacyHome` is the run's
// `--from` install home (index.js passes it) and `maps` the run's own path maps; without them the
// legacy home is `<home>/<legacy.homeDirName>` and the map is built from the brand pair alone.
//
// `home` is the HOME whose client configs are read and backed up (a sandbox dir in every test);
// `file` is the path relative to it. `targetRoot` is `<new HOME>/<current.homeDirName>`; backups go
// to `<targetRoot>/migrate/backups/<id>` (0600, written once, never overwritten on re-apply) and are
// described by `<targetRoot>/migrate/backups/index.json`, which rollback reads (it gets no plan).
//
// The brand pair is a parameter of every entry point, not a module singleton: finalize takes it from
// its options first, then from an annotated plan, then from brand.js. The orchestrator passes it through with the
// rest of the step options, so an export build can drive the whole step with its own pair.
//
// `exec(file, args) -> { code, stdout, stderr }` is accepted on apply/finalize/rollback per the
// contract and is DELIBERATELY NEVER CALLED. It confines system changes to the service step, which
// the orchestrator owns, and rows 1/2/4 are `report`-only here; so a recording fake in the tests shows zero calls.
//
// Decision rule (applied per binding, reported in `Item`):
//   * The integrations step NEVER FABRICATES A CURRENT-BRAND ENTRY. Every row 5-9 binding is written by the
//     current-brand install itself — the agent server on boot (packages/agent/server.js:115-118 ->
//     packages/agent/lib/mcp-integration.js:1586 ensureMcpIntegrations, which also owns
//     AGENT_INSTRUCTION_TARGETS), and CTM's hook installer/prune on boot
//     (packages/ctm/lib/agent-hooks-installer.js:443, .../agent-hooks-shim.js:30,41) — so
//     every present, owned binding is `action: 'none'` with `note` naming that writer.
//     Fabricating one would be worse than useless: brand-renaming the legacy command yields a repo
//     path that exists in neither tree (`<repo>/memda/bin/memda-mcp-stdio.js`), and the boot writer
//     treats a foreign `command` as the user's own entry (mcp-integration.js:1716
//     `_ownCommandTransition`), so a twin could block or confuse the very writer that owns it.
//   * Instead, apply takes a pre-apply BACKUP of every present, owned binding file and writes no
//     byte under `home`; the orchestrator runs it before its service step, so the
//     backups capture the pre-migration state the current install is about to overwrite.
//   * Rows 1, 2 and 4 (launchd/systemd jobs) get `action: 'report'`: the orchestrator owns the service step, the
//     hotkey app rebuild and the relay client. Their exact labels live in brand.js.
//   * A legacy entry whose command/path does not point into the legacy home or a legacy-brand path is
//     `state: 'foreign'` — it is the user's own edit, reported, never backed up and never touched.
//
// Editing: only finalize edits, and it only REMOVES legacy entries. JSON configs go through a
// parse-modify-serialize that keeps every other key and its order, and is refused outright when the
// file is not already in the serializer's canonical shape (so no reformat can ever reach a user's
// config). The Codex TOML is edited by text span over its one `[mcp_servers."<name>"]` table and its
// subtables only. The instruction block is replaced only between its begin/end markers.

const path = require('node:path');
const nodeFs = require('node:fs');

const { LEGACY, CURRENT, renameSpelling } = require('../brand');
const { TARGETS } = require('../mcp-registrations');
const { makePathMap } = require('./maps');

const BACKUP_DIR_REL = path.join('migrate', 'backups');
const BACKUP_INDEX = 'index.json';
// The CTM per-port Codex hook shim (packages/ctm/lib/agent-hooks-shim.js:30) and the Google
// Workspace shim (row 9). Brand-free names, so they are not legacy literals.
const SHIM_NAME_RE = /^(ctm-hook-\d+|gws)$/;

// Every writer, as file:line, so `note` names the owner of each binding ("Written by").
const WRITER = Object.freeze({
  mcp: 'packages/agent/server.js:115-118 -> packages/agent/lib/mcp-integration.js:1586 ensureMcpIntegrations',
  codexNotify: 'packages/ctm/lib/agent-hooks-codex-toml.js:268 codexNotifyLine (via agent-hooks-installer.js:443)',
  claudeHooks: 'packages/ctm/lib/agent-hooks-installer.js:443 applyPlan (re-run from the new repo, agent-presets.js:47-61)',
  instructions: 'packages/agent/lib/mcp-integration.js:100-106 AGENT_INSTRUCTION_TARGETS (via ensureMcpIntegrations)',
  shims: 'packages/ctm/lib/agent-hooks-shim.js:30,41 ensureHookShim (rewritten at each primary boot); class "bin" is rebuild (packages/installer/lib/migrate/file-classes.reasons.json:9)',
});

// ── brand mapping ────────────────────────────────────────────────────────────────────────────────

/** Rename one string exactly as the export renames source text. */
function mapBrand(value, legacy, current) {
  return typeof value === 'string' ? renameSpelling(value, legacy.spellings, current.spellings) : value;
}

/** The absolute and `~` spellings of the legacy home root. Derived, never a literal. */
function legacyRoots(legacy, home) {
  return [path.join(home, legacy.homeDirName), `~/${legacy.homeDirName}`];
}

/** Does this text carry a legacy brand spelling? */
function hasLegacyBrand(text, legacy, current) {
  return typeof text === 'string' && mapBrand(text, legacy, current) !== text;
}

/** Does this text point into the legacy home root, or carry a legacy brand spelling? */
function ownedText(text, legacy, current, home) {
  if (typeof text !== 'string') return false;
  if (legacyRoots(legacy, home).some((root) => text.includes(root))) return true;
  return hasLegacyBrand(text, legacy, current);
}

/** The brand pair for a call: options, then an annotated plan, then this build's own twin. */
function brandOf(opts, plan) {
  return {
    legacy: (opts && opts.legacy) || (plan && plan.legacy) || LEGACY,
    current: (opts && opts.current) || (plan && plan.current) || CURRENT,
  };
}

// ── small readers/writers ────────────────────────────────────────────────────────────────────────

function readText(fs, abs) {
  try { return fs.readFileSync(abs, 'utf8'); } catch { return null; /* expected: a client that is not installed has no config */ }
}

/** Parse a JSON config, refusing (never reformatting) anything the serializer would not round-trip. */
function readJsonConfig(fs, abs) {
  const text = readText(fs, abs);
  if (text === null) return { ok: true, absent: true };
  const indentMatch = /\n([ \t]+)\S/.exec(text);
  const indent = indentMatch ? indentMatch[1] : '  ';
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  let doc;
  try { doc = JSON.parse(text); } catch (e) { return { ok: false, reason: `unparseable JSON (${e.message})` }; }
  if (JSON.stringify(doc, null, indent) !== body) {
    return { ok: false, reason: 'not in canonical JSON form (refusing to reformat)' };
  }
  return { ok: true, absent: false, doc, indent, trailingNewline: text.endsWith('\n') };
}

function writeJsonConfig(fs, abs, doc, shape) {
  fs.writeFileSync(abs, JSON.stringify(doc, null, shape.indent) + (shape.trailingNewline ? '\n' : ''), 'utf8');
}

function writeFile(fs, abs, text) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, 'utf8');
}

/** Line span of `[mcp_servers.<name>]` and its subtables; `[start, end)` or null. */
function tomlTableSpan(text, name) {
  const lines = text.split('\n');
  const belongs = (line) => {
    const m = /^\s*\[\s*mcp_servers\s*\.\s*(["']?)([^"'.\]]+)\1\s*(\.[^\]]*)?\]\s*$/.exec(line);
    return !!m && m[2] === name;
  };
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\[/.test(lines[i])) continue;
    if (start < 0) { if (belongs(lines[i])) start = i; continue; }
    if (!belongs(lines[i])) { end = i; break; }
  }
  if (start < 0) return null;
  while (end > start + 1 && lines[end - 1].trim() === '') end--;
  return { start, end };
}

/** Index of the top-level `notify = ` line, or -1. */
function tomlNotifyLineIndex(text) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().startsWith('[')) return -1; // a table began: no top-level key can follow
    if (/^\s*notify\s*=/.test(lines[i])) return i;
  }
  return -1;
}

/** The legacy routing block's span inside `text`, or null. */
function instructionBlockSpan(text, legacy) {
  const [begin, end] = legacy.routingMarkers;
  const start = text.indexOf(begin);
  if (start < 0) return null;
  const stop = text.indexOf(end, start + begin.length);
  if (stop < 0) return null;
  return { start, bodyStart: start + begin.length, bodyEnd: stop, end: stop + end.length };
}

/** Is `child` inside `parent` (or `parent` itself)? Byte-for-byte the rule index.js uses. */
function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// ── plugin marketplaces ─────────────────────────────────────────────────────

// The marketplace name every client registers for the CTM plugin. Brand-NEUTRAL: `ctm` is the
// product, not the memory brand, and packages/ctm/lib/ctm-plugin.js:27 spells this same literal
// in both builds -- so it is not a legacy literal the export renames.
const MARKETPLACE_NAME = 'ctm-local';

// The three files the install's own CLI registration writes. `entryPath` is the `ctm-local` entry
// inside the JSON document, `pathKeys` the leaves that hold the marketplace's directory:
//   * packages/ctm/lib/ctm-plugin.js:549 writeClaudeMarketplace -> `claude plugin marketplace
//     add <dir>` writes `~/.claude/settings.json` `extraKnownMarketplaces["ctm-local"].source.path`;
//   * the same CLI writes `~/.claude/plugins/known_marketplaces.json`, where the entry keeps the
//     source AND an `installLocation` copy of the same directory;
//   * packages/ctm/lib/ctm-plugin.js:500 writeCodexMarketplace -> `codex plugin marketplace
//     add <dir>` writes `~/.codex/config.toml` `[marketplaces.ctm-local]` with `source_type = "local"`
//     and `source = "<dir>"` ("use an absolute path for a local source").
const MARKETPLACE_BINDINGS = Object.freeze([
  Object.freeze({
    id: 'marketplace-claude-settings',
    row: 11,
    kind: 'marketplace',
    file: '.claude/settings.json',
    format: 'json',
    entryPath: Object.freeze(['extraKnownMarketplaces', MARKETPLACE_NAME]),
    pathKeys: Object.freeze([Object.freeze(['source', 'path'])]),
    writer: 'the Claude Code CLI (`claude plugin marketplace add <dir>`, user scope)',
  }),
  Object.freeze({
    id: 'marketplace-claude-known',
    row: 11,
    kind: 'marketplace',
    file: path.join('.claude', 'plugins', 'known_marketplaces.json'),
    format: 'json',
    entryPath: Object.freeze([MARKETPLACE_NAME]),
    pathKeys: Object.freeze([Object.freeze(['source', 'path']), Object.freeze(['installLocation'])]),
    writer: 'the Claude Code CLI (`claude plugin marketplace add <dir>`, user scope)',
  }),
  Object.freeze({
    id: 'marketplace-codex',
    row: 11,
    kind: 'marketplace',
    file: path.join('.codex', 'config.toml'),
    format: 'codex-toml',
    writer: 'the Codex CLI (`codex plugin marketplace add <dir>`)',
  }),
]);

/** Read one JSON pointer (`['a','b']`) out of a parsed document; undefined when it is not there. */
function readJsonPointer(doc, keys) {
  let node = doc;
  for (const key of keys) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined;
    node = node[key];
  }
  return node;
}

/** Line span of `[marketplaces.<name>]` and its subtables; `[start, end)` or null. */
function tomlMarketplaceSpan(text, name) {
  const re = /^\s*\[\s*marketplaces\s*\.\s*(["']?)([^"'.\]]+)\1\s*(\.[^\]]*)?\]\s*$/;
  const lines = text.split('\n');
  const belongs = (line) => { const m = re.exec(line); return !!m && m[2] === name; };
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\[/.test(lines[i])) continue;
    if (start < 0) { if (belongs(lines[i])) start = i; continue; }
    if (!belongs(lines[i])) { end = i; break; }
  }
  if (start < 0) return null;
  while (end > start + 1 && lines[end - 1].trim() === '') end--;
  return { start, end };
}

/** The `source = "..."` assignment inside `[marketplaces.<name>]`, or null. */
function tomlMarketplaceSourceLine(text, name) {
  const span = tomlMarketplaceSpan(text, name);
  if (!span) return null;
  const lines = text.split('\n');
  for (let i = span.start; i < span.end; i++) {
    const m = /^(\s*source\s*=\s*)(["'])(.*)\2(\s*)$/.exec(lines[i]);
    if (m) return { index: i, before: m[1], quote: m[2], value: m[3], after: m[4] };
  }
  return null;
}

/** The TOML literal for `value`, escaped for the quote the file already used. */
function tomlQuote(value, quote) {
  return quote === '"' ? `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : `'${value.replace(/'/g, "\\'")}'`;
}

// The paths the run may re-point: `<home>/<legacy.homeDirName>` is the legacy install home itself, and
// the map re-points it at `<home>/<current.homeDirName>` through the run's own maps (so a rehearsal's
// `--path-alias` chain is honoured). Derived, never a brand literal.
function marketplaceEnv({ home, legacy, current, legacyHome, maps }) {
  const root = legacyHome ? path.resolve(String(legacyHome)) : path.join(home, legacy.homeDirName);
  const fromHome = path.dirname(root);
  const mapPath = maps && typeof maps.mapPath === 'function'
    ? maps.mapPath
    : makePathMap({ fromHome, toHome: home, legacy, current });
  return { home, legacyHome: root, newHome: path.join(home, current.homeDirName), mapPath };
}

/** The `ctm-local` entry's directory leaves in one binding file, or why the file cannot be read. */
function marketplaceEntry(binding, env, fs) {
  const abs = path.join(env.home, binding.file);
  if (binding.format === 'codex-toml') {
    const text = readText(fs, abs);
    if (text === null) return { ok: true, absent: true };
    const found = tomlMarketplaceSourceLine(text, MARKETPLACE_NAME);
    if (!found) return { ok: true, absent: true };
    return { ok: true, absent: false, paths: [{ value: found.value }] };
  }
  const read = readJsonConfig(fs, abs);
  if (!read.ok) return { ok: false, reason: read.reason };
  if (read.absent) return { ok: true, absent: true };
  const entry = readJsonPointer(read.doc, binding.entryPath);
  if (entry === undefined) return { ok: true, absent: true };
  const paths = [];
  for (const keys of binding.pathKeys) {
    const value = readJsonPointer(entry, keys);
    if (typeof value === 'string') paths.push({ keys: [...binding.entryPath, ...keys], value });
  }
  return { ok: true, absent: false, paths };
}

// One marketplace binding: the `ctm-local` entry it holds, and the leaf rewrites to re-point. An entry
// pointing anywhere but the legacy home is the user's own edit: reported, never touched. An entry that
// already names the new home (or a path the map leaves alone) is a no-op. A file the serializer would
// not round-trip is a NAMED refusal -- never a silent skip.
function planMarketplace(binding, env, fs, refusals) {
  const note = `written by ${binding.writer}`;
  const found = marketplaceEntry(binding, env, fs);
  if (!found.ok) {
    refusals.push(`${binding.file}: ${found.reason}`);
    return { item: item(binding, 'absent', 'none', note), rewrites: [] };
  }
  if (found.absent || !found.paths.length) return { item: item(binding, 'absent', 'none', note), rewrites: [] };
  const mine = found.paths.filter((entry) => inside(env.legacyHome, entry.value));
  if (!mine.length) {
    // Already under the new home: this is the state a previous apply (or the current install's own
    // boot) left behind, so there is nothing to do. Anywhere else is the user's own edit.
    const state = found.paths.some((entry) => inside(env.newHome, entry.value)) ? 'present' : 'foreign';
    const why = state === 'present'
      ? `${note}; the entry already names ${env.newHome}`
      : `not ours: the ${MARKETPLACE_NAME} entry does not point into ${legacyName(env)}`;
    return { item: item(binding, state, state === 'present' ? 'none' : 'report', why), rewrites: [] };
  }
  const rewrites = mine.map((entry) => ({ ...entry, from: entry.value, to: env.mapPath(entry.value) })).filter((entry) => entry.to !== entry.from);
  if (!rewrites.length) {
    return { item: item(binding, 'present', 'none', `${note}; the entry already names ${env.newHome}`), rewrites: [] };
  }
  return {
    item: item(binding, 'present', 'rewrite', `${note}; re-point the entry from ${env.legacyHome} to ${env.newHome}`),
    rewrites,
  };
}

/** The legacy home dir name, for a note (derived from the path the run resolved). */
function legacyName(env) {
  return path.basename(env.legacyHome);
}

// ── the coding-client token files ────────────────────────────────────────────────────────────────
//
// Two files a Memda install writes under the coding-client HOME (`~/.claude`), each under its OWN
// brand spelling, and which the migrated install reads back under the CURRENT one:
//
//   * the Slack OAuth token            `<home>/.claude/<slug>-slack-token.json`
//     (packages/agent/tools/slack-mcp.js:25 writes it through packages/agent/lib/oauth-token-file.js:24, 0600);
//   * the per-server MCP token files   `<home>/.claude/<slug>-mcp-tokens/<server>.json`
//     (packages/agent/skills/mcp-client.js:730 tokenDir, :783 writeTokenFile0600).
//
// Both names come from brand.js (`slackTokenFileName` / `mcpTokensDirName` on LEGACY, renamed onto
// CURRENT by the export), never from a literal: in the export the client looks for
// `memda-slack-token.json` / `memda-mcp-tokens/`, so a legacy home's `memda-` files would simply be
// "Slack not connected" / "no MCP token" after the switch.
//
// The migrator COPIES each to the current-brand name BESIDE it -- never moves, never overwrites: the
// legacy file and the legacy directory stay exactly as they are, because the OLD install may still
// run during the 14-day overlap and its writers look for the legacy name. Copies are 0600 in a 0700
// directory (the mode the writers use), an existing target is left alone and counted `kept`, a missing
// source is counted `absent`, and nothing here ever reads, parses or prints a token: the result carries
// counts only.
//
// These files live OUTSIDE the migrated home, so the file walk never reaches them; the plan rides the
// integrations step, which is already the step that owns "bindings under the client HOME".
function agentTokenBindings(legacy = LEGACY, current = CURRENT) {
  const claude = '.claude'; // brand-free client directory, the same one MARKETPLACE_BINDINGS names
  // The legacy names come from the pair's LEGACY side; the current name is DERIVED from it through the
  // pair's own spelling lists (`current.slackTokenFileName` when the caller carried one), so a caller
  // that injects only the export's spellings -- as the tests do -- still gets the export's name.
  const legacySlack = legacy.slackTokenFileName || LEGACY.slackTokenFileName;
  const legacyTokens = legacy.mcpTokensDirName || LEGACY.mcpTokensDirName;
  // The current name is DERIVED from the legacy one through the pair's own spelling lists, exactly as
  // brand.js's CURRENT derives its own (so the two can never drift, and a caller that injects only the
  // export's spellings still gets the export's name).
  const toCurrent = (name) => (Array.isArray(legacy.spellings) && Array.isArray(current.spellings)
    ? renameSpelling(name, legacy.spellings, current.spellings)
    : name);
  return [
    {
      id: 'agent-token-slack',
      kind: 'token-file',
      file: path.join(claude, legacySlack),
      target: path.join(claude, toCurrent(legacySlack)),
    },
    {
      id: 'agent-token-mcp',
      kind: 'token-dir',
      file: path.join(claude, legacyTokens),
      target: path.join(claude, toCurrent(legacyTokens)),
    },
  ];
}

/** Read-only: which token files exist, and whether the target name is already taken. Writes nothing. */
function planAgentTokens({ home, legacy = LEGACY, current = CURRENT, fs = nodeFs } = {}) {
  const items = [];
  for (const binding of agentTokenBindings(legacy, current)) {
    const source = path.join(home, binding.file);
    const target = path.join(home, binding.target);
    // In tools (and in any run whose brand pair is the identity) the two names are the same file:
    // there is nothing to copy, and saying so is the honest report.
    const state = source === target ? 'current' : (fs.existsSync(source) ? 'present' : 'absent');
    items.push({ ...binding, state });
  }
  return { items };
}

/**
 * Copy each planned token file to its current-brand name. Idempotent, and it never overwrites an
 * existing target (that file is the owner's, and the migrated install may already have written one).
 *
 * @returns {{ copied: number, kept: number, absent: number }} counts only -- never a token, never a name
 */
function applyAgentTokens(plan, { home, fs = nodeFs } = {}) {
  const counts = { copied: 0, kept: 0, absent: 0 };
  for (const item of (plan && plan.items) || []) {
    if (item.state === 'current') continue;
    const source = path.join(home, item.file);
    const target = path.join(home, item.target);
    if (!fs.existsSync(source)) {
      counts.absent += 1;
      continue;
    }
    if (item.kind === 'token-file') {
      if (fs.existsSync(target)) { counts.kept += 1; continue; }
      copyTokenFile(fs, source, target);
      counts.copied += 1;
      continue;
    }
    for (const name of readdirSorted(fs, source)) {
      const from = path.join(source, name);
      let stat;
      try { stat = fs.lstatSync(from); } catch { continue; } // HANDLE: vanished between readdir and lstat
      if (!stat.isFile()) continue; // a nested directory or a socket is not a token file the client reads
      const to = path.join(target, name);
      if (fs.existsSync(to)) { counts.kept += 1; continue; }
      copyTokenFile(fs, from, to);
      counts.copied += 1;
    }
  }
  return counts;
}

function readdirSorted(fs, dir) {
  try { return fs.readdirSync(dir).sort(); } catch { return []; /* expected: a source that vanished carries nothing */ }
}

/** One token file: the target directory created 0700, the copy written 0600 (the writers' own modes). */
function copyTokenFile(fs, from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  fs.writeFileSync(to, fs.readFileSync(from), { mode: 0o600 });
  fs.chmodSync(to, 0o600);
}

// ── backups ──────────────────────────────────────────────────────────────────────────────────────

function backupsRoot(targetRoot) {
  return path.join(targetRoot, BACKUP_DIR_REL);
}

function readBackupIndex(fs, targetRoot) {
  const text = readText(fs, path.join(backupsRoot(targetRoot), BACKUP_INDEX));
  if (text === null) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
    /* expected: a torn or foreign index is treated as "no backups" rather than blocking rollback */
  } catch { return []; }
}

/** Write `<targetRoot>/migrate/backups/<id>` (0600) ONCE, and record it in the index. */
function ensureBackup(fs, targetRoot, item, abs) {
  const dir = backupsRoot(targetRoot);
  const backup = path.join(dir, item.id);
  if (fs.existsSync(backup)) return false; // written once; a re-apply never rewrites it
  const bytes = fs.readFileSync(abs);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(backup, bytes, { mode: 0o600 });
  const index = readBackupIndex(fs, targetRoot).filter((row) => row.id !== item.id);
  index.push({ id: item.id, row: item.row, kind: item.kind, file: item.file });
  fs.writeFileSync(path.join(dir, BACKUP_INDEX), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
  return true;
}

// ── bindings ─────────────────────────────────────────────────────────────────────────────────────

/** The static bindings (the shim items are discovered from the directory at plan time). */
function staticBindings() {
  return [
    { id: 'mcp-claude-code-user', row: 5, kind: 'mcp-json', file: TARGETS[0].file },
    { id: 'mcp-codex', row: 5, kind: 'mcp-toml', file: TARGETS[1].file },
    { id: 'mcp-cursor', row: 5, kind: 'mcp-json', file: TARGETS[2].file },
    { id: 'mcp-windsurf', row: 5, kind: 'mcp-json', file: TARGETS[3].file },
    { id: 'mcp-claude-desktop', row: 5, kind: 'mcp-json', file: TARGETS[4].file },
    { id: 'codex-notify', row: 6, kind: 'codex-notify', file: TARGETS[1].file },
    { id: 'claude-hooks', row: 7, kind: 'claude-hooks', file: '.claude/settings.json' },
    { id: 'instructions-claude', row: 8, kind: 'instructions', file: '.claude/CLAUDE.md' },
    { id: 'instructions-codex', row: 8, kind: 'instructions', file: '.codex/AGENTS.md' },
    { id: 'service-server', row: 1, kind: 'service', file: '', label: 'serviceLabel', writer: 'tools/install-service.sh:9 LABEL' },
    { id: 'service-hotkey', row: 2, kind: 'service', file: '', label: 'hotkeyLabel', writer: 'packages/ctm/bin/install-hotkey.sh:16-19 PLIST_NAME/BUNDLE_ID' },
    { id: 'service-relay-client', row: 4, kind: 'service', file: '', label: 'relayClientLabel', writer: 'packages/ctm/bin/ctm-relay-client.js:78 LABEL' },
  ];
}

/** Every shim file under `<home>/<legacy.homeDirName>/<binDirName>` whose name is a CTM shim. */
function shimBindings(fs, home, legacy) {
  const dir = path.join(home, legacy.homeDirName, legacy.binDirName);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; /* expected: the legacy install may have no bin dir */ }
  return names.filter((name) => SHIM_NAME_RE.test(name)).sort().map((name) => ({
    id: `shim:${name}`,
    row: 9,
    kind: 'shim',
    file: path.join(legacy.homeDirName, legacy.binDirName, name),
  }));
}

function item(binding, state, action, note) {
  return { id: binding.id, row: binding.row, kind: binding.kind, file: binding.file, state, action, note };
}

// ── plan ─────────────────────────────────────────────────────────────────────────────────────────

function planMcpJson(fs, home, legacy, current, binding, refusals) {
  const read = readJsonConfig(fs, path.join(home, binding.file));
  const note = `written by the agent server on boot: ${WRITER.mcp}`;
  if (!read.ok) { refusals.push(`${binding.file}: ${read.reason}`); return item(binding, 'absent', 'none', note); }
  if (read.absent) return item(binding, 'absent', 'none', note);
  const servers = read.doc && read.doc.mcpServers;
  const legacyEntry = servers && typeof servers === 'object' ? servers[legacy.mcpServerName] : undefined;
  if (legacyEntry === undefined) return item(binding, 'absent', 'none', note);
  if (!ownedText(JSON.stringify(legacyEntry), legacy, current, home)) {
    return item(binding, 'foreign', 'report', `not ours: mcpServers["${legacy.mcpServerName}"] does not point into ${legacy.homeDirName} or a legacy-brand path`);
  }
  return item(binding, 'present', 'none', note);
}

function planMcpToml(fs, home, legacy, current, binding) {
  const text = readText(fs, path.join(home, binding.file));
  const note = `written by the agent server on boot: ${WRITER.mcp}`;
  if (text === null) return item(binding, 'absent', 'none', note);
  const span = tomlTableSpan(text, legacy.mcpServerName);
  if (!span) return item(binding, 'absent', 'none', note);
  const table = text.split('\n').slice(span.start, span.end).join('\n');
  if (!ownedText(table, legacy, current, home)) {
    return item(binding, 'foreign', 'report', `not ours: [mcp_servers."${legacy.mcpServerName}"] does not point into ${legacy.homeDirName} or a legacy-brand path`);
  }
  return item(binding, 'present', 'none', note);
}

function planCodexNotify(fs, home, legacy, current, binding) {
  const note = `single-slot key; written by ${WRITER.codexNotify}`;
  const text = readText(fs, path.join(home, binding.file));
  if (text === null) return item(binding, 'absent', 'none', note);
  const at = tomlNotifyLineIndex(text);
  if (at < 0) return item(binding, 'absent', 'none', note);
  if (!ownedText(text.split('\n')[at], legacy, current, home)) {
    return item(binding, 'foreign', 'report', 'not ours: the top-level notify does not name the legacy shim');
  }
  return item(binding, 'present', 'none', note);
}

/** Every `command` string under a settings.json `hooks` object, in document order. */
function jsonHookCommands(doc) {
  const out = [];
  const hooks = doc && doc.hooks;
  if (!hooks || typeof hooks !== 'object') return out;
  for (const event of Object.keys(hooks)) {
    for (const group of (Array.isArray(hooks[event]) ? hooks[event] : [])) {
      for (const entry of (group && Array.isArray(group.hooks) ? group.hooks : [])) {
        if (entry && typeof entry.command === 'string') out.push(entry.command);
      }
    }
  }
  return out;
}

function planClaudeHooks(fs, home, legacy, current, binding, refusals) {
  const read = readJsonConfig(fs, path.join(home, binding.file));
  const note = `written by ${WRITER.claudeHooks}`;
  if (!read.ok) { refusals.push(`${binding.file}: ${read.reason}`); return item(binding, 'absent', 'none', note); }
  if (read.absent) return item(binding, 'absent', 'none', note);
  const mine = jsonHookCommands(read.doc).filter((c) => ownedText(c, legacy, current, home));
  if (!mine.length) return item(binding, 'absent', 'none', note);
  // The commands carry a REPO path, not a brand one (agent-presets.js:47-61 builds
  // `node "<repo>/bin/<bin>.js" <port> <route>`), so there is no brand-derivable twin to add: the
  // install re-runs the hook installer from the new repo (row 7).
  return item(binding, 'present', 'none', note);
}

function planInstructions(fs, home, legacy, current, binding) {
  const base = `marker block [${legacy.routingMarkers.join(', ')}]; written by the agent server on boot: ${WRITER.instructions}`;
  const text = readText(fs, path.join(home, binding.file));
  if (text === null) return item(binding, 'absent', 'none', base);
  const span = instructionBlockSpan(text, legacy);
  if (!span) return item(binding, 'absent', 'none', base);
  const brand = hasLegacyBrand(text.slice(span.bodyStart, span.bodyEnd), legacy, current) ? 'legacy' : 'current';
  return item(binding, 'present', 'none', `${base}; the block reads in the ${brand} brand`);
}

function planShim(fs, home, binding) {
  const note = `regenerated artifact; ${WRITER.shims}`;
  return item(binding, fs.existsSync(path.join(home, binding.file)) ? 'present' : 'absent', 'none', note);
}

/**
 * Read-only. Returns every binding row 1..9 as an Item, plus the refusals that stop the integrations step from
 * touching a config it cannot edit without reformatting it. Writes nothing.
 */
function planIntegrations({ home, targetRoot, legacy = LEGACY, current = CURRENT, fs = nodeFs, legacyHome = null, maps = null } = {}) {
  const items = [];
  const refusals = [];
  const rewrites = [];
  const env = marketplaceEnv({ home, legacy, current, legacyHome, maps });
  for (const binding of staticBindings()) {
    if (binding.kind === 'service') {
      items.push(item(binding, 'present', 'report',
        `launchd/systemd job ${legacy[binding.label]} (${binding.writer}); the orchestrator owns the service step`));
    } else if (binding.kind === 'mcp-json') items.push(planMcpJson(fs, home, legacy, current, binding, refusals));
    else if (binding.kind === 'mcp-toml') items.push(planMcpToml(fs, home, legacy, current, binding));
    else if (binding.kind === 'codex-notify') items.push(planCodexNotify(fs, home, legacy, current, binding));
    else if (binding.kind === 'claude-hooks') items.push(planClaudeHooks(fs, home, legacy, current, binding, refusals));
    else if (binding.kind === 'instructions') items.push(planInstructions(fs, home, legacy, current, binding));
  }
  for (const binding of shimBindings(fs, home, legacy)) items.push(planShim(fs, home, binding));
  for (const binding of MARKETPLACE_BINDINGS) {
    const planned = planMarketplace(binding, env, fs, refusals);
    items.push(planned.item);
    for (const rewrite of planned.rewrites) rewrites.push({ id: binding.id, file: binding.file, format: binding.format, ...rewrite });
  }
  // The coding-client token files: read-only here (they are not `items`, which apply backs up into the
  // target -- a token never lands in a backup), applied by `applyAgentTokens` below.
  const agentTokens = planAgentTokens({ home, legacy, current, fs });
  return { items, refusals, rewrites, agentTokens };
}

// ── apply ────────────────────────────────────────────────────────────────────────────────────────

/** Write through `write`, keeping the mode the file already had (a client config's bits are the
 *  user's). A file that is not there is created with the writer's own default. */
function writeKeepingMode(fs, abs, write) {
  let mode = null;
  try { mode = fs.statSync(abs).mode & 0o777; } catch { mode = null; /* expected: a file that is not there has no mode to keep */ }
  write();
  if (mode !== null) {
    try { fs.chmodSync(abs, mode); } catch { /* expected: a chmod the platform refuses leaves the mode the write produced */ }
  }
}

/** Set one string leaf of a JSON config, keeping its canonical form, its trailing newline and its mode. */
function setJsonLeaf(fs, abs, keys, value) {
  const read = readJsonConfig(fs, abs);
  if (!read.ok || read.absent || !Array.isArray(keys) || !keys.length) return false;
  let node = read.doc;
  for (const key of keys.slice(0, -1)) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
    node = node[key];
  }
  const last = keys[keys.length - 1];
  if (node === null || typeof node !== 'object' || typeof node[last] !== 'string') return false;
  node[last] = value;
  writeKeepingMode(fs, abs, () => writeJsonConfig(fs, abs, read.doc, read));
  return true;
}

/** Set `source` inside `[marketplaces.<name>]`, keeping every other byte of the TOML and its mode. */
function setTomlMarketplaceSource(fs, abs, value) {
  const text = readText(fs, abs);
  if (text === null) return false;
  const found = tomlMarketplaceSourceLine(text, MARKETPLACE_NAME);
  if (!found) return false;
  const lines = text.split('\n');
  lines[found.index] = `${found.before}${tomlQuote(value, found.quote)}${found.after}`;
  writeKeepingMode(fs, abs, () => writeFile(fs, abs, lines.join('\n')));
  return true;
}

/**
 * Take the pre-migration backup of every present, owned binding file, then re-point the marketplace
 * entries the plan marked for rewrite. Nothing else under `home` is written: the current-brand install
 * writes its own MCP/hook/instruction entries at its next boot (step 8, right after this one), so
 * the integrations step's whole job there is to preserve the bytes that boot is about to overwrite. Idempotent: a re-run
 * rewrites no backup and finds every leaf already re-pointed.
 */
function applyIntegrations(plan, opts = {}) {
  const { home, targetRoot, fs = nodeFs } = opts;
  const owned = ((plan && plan.items) || []).filter((entry) => {
    if (entry.state !== 'present' || !entry.file) return false; // absent/foreign/report: nothing owned
    return fs.existsSync(path.join(home, entry.file));
  });
  const backedUp = [];
  for (const entry of owned) {
    ensureBackup(fs, targetRoot, entry, path.join(home, entry.file));
    backedUp.push(entry.id);
  }
  const applied = [];
  for (const rewrite of (plan && plan.rewrites) || []) {
    const abs = path.join(home, rewrite.file);
    const changed = rewrite.format === 'codex-toml'
      ? setTomlMarketplaceSource(fs, abs, rewrite.to)
      : setJsonLeaf(fs, abs, rewrite.keys, rewrite.to);
    if (changed && !applied.includes(rewrite.id)) applied.push(rewrite.id);
  }
  // The coding-client token files: COPIED to the current-brand name beside the legacy one
  // (never moved, never overwritten). Counts only -- a token is never read into the result.
  const agentTokens = applyAgentTokens(plan && plan.agentTokens, { home, fs });
  return { applied, backedUp, agentTokens };
}

// The human-summary line for the token-file counts (`agent_tokens copied= kept= absent=`), one line,
// COUNTS ONLY. It lives here (next to the step that produces them) so index.js's summary stays wiring.
// A run whose brand pair is the identity copies nothing and prints nothing.
function formatAgentTokens(result) {
  const counts = result && result.integrations && result.integrations.agentTokens;
  if (!counts || !(counts.copied || counts.kept || counts.absent)) return [];
  return [`  agent_tokens copied=${counts.copied} kept=${counts.kept} absent=${counts.absent}`];
}

// ── finalize ─────────────────────────────────────────────────────────────────────────────────────

function removeLegacyJsonKey(fs, abs, key) {
  const read = readJsonConfig(fs, abs);
  if (!read.ok || read.absent) return false;
  if (!read.doc.mcpServers || read.doc.mcpServers[key] === undefined) return false;
  delete read.doc.mcpServers[key];
  writeJsonConfig(fs, abs, read.doc, read);
  return true;
}

function removeLegacyTomlTable(fs, abs, name) {
  const text = readText(fs, abs);
  if (text === null) return false;
  const span = tomlTableSpan(text, name);
  if (!span) return false;
  const lines = text.split('\n');
  const end = lines[span.end] !== undefined && lines[span.end].trim() === '' ? span.end + 1 : span.end;
  writeFile(fs, abs, [...lines.slice(0, span.start), ...lines.slice(end)].join('\n'));
  return true;
}

function removeLegacyNotify(fs, abs, home, legacy, current) {
  const text = readText(fs, abs);
  if (text === null) return false;
  const at = tomlNotifyLineIndex(text);
  if (at < 0) return false;
  const lines = text.split('\n');
  // Single-slot key: after the current install's boot rewrote it, the line names the current shim and
  // stays; only a line still pointing into the legacy home (or spelling the legacy brand) goes.
  if (!ownedText(lines[at], legacy, current, home)) return false;
  writeFile(fs, abs, [...lines.slice(0, at), ...lines.slice(at + 1)].join('\n'));
  return true;
}

function removeLegacyHooks(fs, home, legacy, current, abs) {
  const read = readJsonConfig(fs, abs);
  if (!read.ok || read.absent) return false;
  const hooks = read.doc.hooks;
  if (!hooks || typeof hooks !== 'object') return false;
  let changed = false;
  for (const event of Object.keys(hooks)) {
    const kept = [];
    for (const group of (Array.isArray(hooks[event]) ? hooks[event] : [])) {
      const entries = group && Array.isArray(group.hooks) ? group.hooks : [];
      const survivors = entries.filter((entry) => !ownedText(entry && entry.command, legacy, current, home));
      if (survivors.length !== entries.length) changed = true;
      if (survivors.length || !entries.length) kept.push({ ...group, hooks: survivors });
    }
    if (kept.length) hooks[event] = kept;
    else { delete hooks[event]; changed = true; }
  }
  if (!changed) return false;
  writeJsonConfig(fs, abs, read.doc, read);
  return true;
}

function removeLegacyInstructionBlock(fs, abs, legacy) {
  const text = readText(fs, abs);
  if (text === null) return false;
  const span = instructionBlockSpan(text, legacy);
  if (!span) return false;
  const before = text.slice(0, span.start).replace(/\n+$/, '\n');
  const after = text.slice(span.end).replace(/^\n+/, '\n');
  writeFile(fs, abs, `${before}${after}`);
  return true;
}

/** Remove the legacy entries only (finalize never deletes data, and never touches a foreign entry). */
function finalizeIntegrations(plan, opts = {}) {
  const { home, fs = nodeFs } = opts;
  const { legacy, current } = brandOf(opts, plan);
  const removed = [];
  for (const entry of (plan && plan.items) || []) {
    if (entry.state !== 'present' || !entry.file) continue;
    // A marketplace entry is never REMOVED: apply re-pointed it at the new home instead, so
    // after an apply it is the current install's own registration and finalize leaves it alone.
    if (entry.kind === 'marketplace') continue;
    const abs = path.join(home, entry.file);
    let changed = false;
    if (entry.kind === 'mcp-json') changed = removeLegacyJsonKey(fs, abs, legacy.mcpServerName);
    else if (entry.kind === 'mcp-toml') changed = removeLegacyTomlTable(fs, abs, legacy.mcpServerName);
    else if (entry.kind === 'codex-notify') changed = removeLegacyNotify(fs, abs, home, legacy, current);
    else if (entry.kind === 'claude-hooks') changed = removeLegacyHooks(fs, home, legacy, current, abs);
    else if (entry.kind === 'instructions') changed = removeLegacyInstructionBlock(fs, abs, legacy);
    else if (entry.kind === 'shim') { try { fs.unlinkSync(abs); changed = true; } catch { changed = false; /* expected: the shim may already be gone */ } }
    if (changed) removed.push(entry.id);
  }
  return { removed };
}

// ── rollback ─────────────────────────────────────────────────────────────────────────────────────

/** Restore every backup written by apply; remove nothing else (apply creates no file). */
function rollbackIntegrations(opts = {}) {
  const { home, targetRoot, fs = nodeFs } = opts;
  const restored = [];
  for (const row of readBackupIndex(fs, targetRoot)) {
    const backup = path.join(backupsRoot(targetRoot), row.id);
    let bytes;
    try { bytes = fs.readFileSync(backup); } catch { continue; /* expected: an index row with no file is skipped */ }
    const abs = path.join(home, row.file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
    restored.push(row.id);
  }
  return { restored };
}

module.exports = {
  planIntegrations,
  applyIntegrations,
  finalizeIntegrations,
  rollbackIntegrations,
  // The coding-client token carry, and its one-line summary (exported so index.js's formatMigrate is a
  // single `lines.push(...)` and the step's own tests can drive it without a run).
  planAgentTokens,
  applyAgentTokens,
  formatAgentTokens,
  // The marketplace binding catalog, so the identity report and its tests can check the file
  // list they scan against the one this module writes.
  MARKETPLACE_NAME,
  MARKETPLACE_BINDINGS,
};
