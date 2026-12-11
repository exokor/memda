'use strict';

// The re-point-agents verb (step 8b):
// after a machine's switch (`create-memda switch --apply`) the agent CLIs still name the RETIRED
// world. This verb re-points the four artifacts nobody else owns:
//
//   1. claude-projects   $HOME/.claude/projects/<enc(cwd)>/ -- Claude Code's per-cwd memory and
//                        transcript dir. The OLD checkout's dir (and each of its
//                        `.claude/worktrees/*`) is COPIED to the same relative path under the new
//                        checkout's dir name, never moved and never overwritten. The name is Claude
//                        Code's own encoder (`BS()`), ported here -- the installer may use only node
//                        builtins, so it cannot require CTM's packages/ctm/lib/resume-cwd.js;
//                        packages/installer/tests/cutover-agent-repoint.test.js proves the port equals it.
//   2. permissions       $HOME/.claude/settings.json (+ settings.local.json) `permissions.{allow,
//                        deny,ask}` entries `mcp__<legacy>__...` -> `mcp__<current>__...`.
//   3. legacy-mcp-entries  `mcpServers["<legacy>"]` in $HOME/.claude.json and
//                        `[mcp_servers."<legacy>"]` in $HOME/.codex/config.toml, removed at the flip
//                        instead of at the ~14-day finalize. Routed through the EXISTING
//                        integrations module (plan -> filter to those two rows -> finalize), so the
//                        JSON/TOML edit keeps that module's byte-span and canonical-form rules.
//   4. instruction-blocks  the legacy routing-marker span in $HOME/.claude/CLAUDE.md and
//                        $HOME/.codex/AGENTS.md, removed the same way.
//
// Nothing here prints file CONTENT: every part reports counts and paths only.
//
// The sandbox guard is the switch's, verbatim (lib/cutover/switch.js): an effect runs ONLY inside a
// `--home` that holds the `.cutover-sandbox` marker, or with `--real-home`, and a sandbox refuses a
// path outside the sandbox HOME before anything is written.
//
// The journal is the switch's idiom (tmp + fsync + rename, 0600, durable before the effect): every
// undo descriptor is written BEFORE its effect and the FIRST one recorded for a key wins, so a
// resumed run can never overwrite the pre-effect state with a post-effect one. `--rollback` replays
// the undos in reverse. A re-run is idempotent: the copy never overwrites, and an already-re-pointed
// permission entry / already-removed entry is simply not a change.

const nodeFs = require('node:fs');
const nodePath = require('node:path');
const nodeOs = require('node:os');
const { CURRENT, LEGACY, renameSpelling } = require('../brand');
const { InstallError } = require('../layout');
const { TARGETS } = require('../mcp-registrations');
const { planIntegrations, finalizeIntegrations } = require('../migrate/integrations');
const { sha256File } = require('../migrate/nested-sqlite');
const { SANDBOX_MARKER, cutoverDir } = require('./switch');
// The no-data-loss half of the rollback (lib/cutover/rollback-keep.js): a file a restore would
// overwrite because it changed after this run wrote it is renamed beside, never lost.
const { keepFileBeside, memoryKeptName } = require('./rollback-keep');

const JOURNAL_SCHEMA = 1;
const JOURNAL_NAME = 'agents-journal.json';
// Backups (0600) live beside the journal, inside the driver's own state dir
// `<home>/<current home dir>-cutover` (the switch's, never the migrator's target root).
const BACKUP_DIR_NAME = 'agents-backups';
// Claude Code's project-dir cap before it truncates and appends the hash (resume-cwd.js:55).
const CLAUDE_PROJECT_ENTRY_MAX = 200;
// The two Claude config files `permissions` is read from. `settings.local.json` is optional.
const PERMISSION_FILES = Object.freeze(['.claude/settings.json', '.claude/settings.local.json']);
const PERMISSION_KEYS = Object.freeze(['allow', 'deny', 'ask']);
// The two rows of the migrator's integrations plan this verb acts on: the Claude user config and the
// Codex config (lib/mcp-registrations.js TARGETS[0]/TARGETS[1]), both `kind: 'mcp-*'`.
const MCP_TARGET_FILES = Object.freeze([TARGETS[0].file, TARGETS[1].file]);
// The two instruction files, as the migrator's own `instructions` bindings name them.
const INSTRUCTION_FILES = Object.freeze(['.claude/CLAUDE.md', '.codex/AGENTS.md']);

// ── tiny helpers ─────────────────────────────────────────────────────────────────────────────────

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The MCP tool-token spelling of a server name: any non `[A-Za-z0-9_]` char becomes `_`. */
function normalizeServerName(name) {
  return String(name).replace(/[^A-Za-z0-9_]/g, '_');
}

/** `child` is `parent` or lives under it (both already resolved). */
function inside(parent, child) {
  const rel = nodePath.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !nodePath.isAbsolute(rel));
}

/** A path's kernel-resolved spelling when it exists, its lexical one otherwise. */
function canonicalPath(file, fs) {
  try {
    return fs.realpathSync(file);
  } catch {
    return nodePath.resolve(file); // expected: the target path does not exist yet compares lexically
  }
}

function readMode(fs, abs) {
  try {
    return fs.statSync(abs).mode & 0o777;
  } catch {
    return null; // expected: a file that is not there has no mode to keep
  }
}

function chmodIf(fs, abs, mode) {
  if (Number.isInteger(mode) && typeof fs.chmodSync === 'function') fs.chmodSync(abs, mode);
}

// ── Claude Code's project-dir encoder (ported; resume-cwd.js:55-85) ──────────────────────────────

/**
 * Byte-for-byte port of Claude Code's project-dir encoder (`BS()`): every non-alphanumeric char
 * becomes `-`, and a name longer than 200 chars is truncated and given a djb2-ish hash suffix.
 * packages/installer/tests/cutover-agent-repoint.test.js holds this port equal to CTM's own
 * `encodeClaudeProjectSegment` over a table of paths (including one past the cap).
 */
function encodeClaudeProjectSegment(absPath) {
  const text = String(absPath);
  const dashed = text.replace(/[^a-zA-Z0-9]/g, '-');
  if (dashed.length <= CLAUDE_PROJECT_ENTRY_MAX) return dashed;
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash << 5) - hash + text.charCodeAt(i) | 0;
  }
  return `${dashed.slice(0, CLAUDE_PROJECT_ENTRY_MAX)}-${Math.abs(hash).toString(36)}`;
}

/** The encoder over the RESOLVED path, as CTM's `encodeClaudeProjectEntry` does. */
function encodeClaudeProjectDir(absPath, fs) {
  return encodeClaudeProjectSegment(canonicalPath(absPath, fs));
}

/** The config dir Claude Code reads: `CLAUDE_CONFIG_DIR` when the run's env sets it, else `<home>/.claude`. */
function claudeConfigDir(home, env) {
  const raw = env && env.CLAUDE_CONFIG_DIR ? String(env.CLAUDE_CONFIG_DIR) : '';
  if (!raw) return nodePath.join(home, '.claude');
  const expanded = raw === '~' ? home : raw.replace(/^~(?=\/|$)/, home);
  return nodePath.isAbsolute(expanded) ? nodePath.normalize(expanded) : nodePath.resolve(home, expanded);
}

// ── canonical JSON (the integrator's rule: re-serialize only a canonical 2-space file) ───────────

/**
 * Parse a JSON config and REFUSE (never reformat) anything that is not canonical 2-space JSON with
 * its original trailing-newline state. Mirrors lib/migrate/integrations.js readJsonConfig/writeJsonConfig,
 * narrowed to the one indent this verb writes.
 */
function readCanonicalJson(fs, abs) {
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, absent: true }; // HANDLE: no file, nothing to rewrite
    throw error; // RETHROW: EACCES and friends must not read as "no file"
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: `unparseable JSON (${error.message})` }; // REPORT: named refusal, never a silent skip
  }
  const trailingNewline = text.endsWith('\n');
  const body = trailingNewline ? text.slice(0, -1) : text;
  if (JSON.stringify(doc, null, 2) !== body) {
    return { ok: false, reason: 'not canonical 2-space JSON (refusing to reformat)' };
  }
  return { ok: true, absent: false, doc, trailingNewline };
}

function writeCanonicalJson(fs, abs, doc, shape) {
  fs.writeFileSync(abs, `${JSON.stringify(doc, null, 2)}${shape.trailingNewline ? '\n' : ''}`, 'utf8');
}

/** Write through `write` keeping the mode the file already had (a client config's bits are the user's). */
function writeKeepingMode(fs, abs, mode, write) {
  write();
  chmodIf(fs, abs, mode);
}

// ── journal ──────────────────────────────────────────────────────────────────────────────────────

function journalFile(home, brand) {
  return nodePath.join(cutoverDir(home, brand), JOURNAL_NAME);
}

function backupDir(home, brand) {
  return nodePath.join(cutoverDir(home, brand), BACKUP_DIR_NAME);
}

/** A backup's file name for one part + one home-relative path: stable, so it is written once. */
function backupName(part, rel) {
  return `${part}__${String(rel).split('/').join('__')}`;
}

function writeDurable(fs, file, text, mode = 0o600) {
  fs.mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function readJournal(home, fs, brand) {
  const file = journalFile(home, brand);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null; // HANDLE: no journal yet -- nothing applied here
    throw error; // RETHROW: EACCES must not read as "no journal"
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // REPORT: a corrupt journal must not be silently resumed over.
    throw new InstallError(`${file} is not valid JSON; move it aside only if you know this machine has no agent re-point`);
  }
  if (!data || data.schema !== JOURNAL_SCHEMA || !Array.isArray(data.effects)) {
    throw new InstallError(`${file} was not written by this kit (schema ${data && data.schema})`);
  }
  return data;
}

function writeJournal(home, journal, fs, brand) {
  writeDurable(fs, journalFile(home, brand), `${JSON.stringify(journal, null, 2)}\n`);
  return journal;
}

// ── backups ──────────────────────────────────────────────────────────────────────────────────────

/** Copy `abs` to its backup (0600) ONCE. A re-run never rewrites a backup it already took. */
function writeBackupOnce(ctx, name, abs) {
  const file = nodePath.join(backupDir(ctx.home, ctx.brand), name);
  if (ctx.fs.existsSync(file)) return file;
  ctx.fs.mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 });
  ctx.fs.writeFileSync(file, ctx.fs.readFileSync(abs), { mode: 0o600 });
  chmodIf(ctx.fs, file, 0o600);
  return file;
}

// ── part 1: claude-projects ──────────────────────────────────────────────────────────────────────

/** The legacy checkout and every directory under its `.claude/worktrees/*`, with its new twin. */
// The Claude Code auto-memory directory inside a project dir: the one part of it this tool copies.
const MEMORY_DIR = 'memory';

function projectRoots(ctx) {
  const { fs, legacyCheckout, checkout } = ctx;
  const roots = [{ source: legacyCheckout, target: checkout }];
  const worktrees = nodePath.join(legacyCheckout, '.claude', 'worktrees');
  let names = [];
  try {
    names = fs.readdirSync(worktrees).sort();
  } catch {
    names = []; // expected: a checkout with no agent worktrees has no worktrees dir
  }
  for (const name of names) {
    const source = nodePath.join(worktrees, name);
    let isDir = false;
    try {
      isDir = fs.statSync(source).isDirectory();
    } catch {
      isDir = false; // expected: a dangling entry under worktrees/ is not a worktree
    }
    if (!isDir) continue;
    roots.push({ source, target: nodePath.join(checkout, '.claude', 'worktrees', name) });
  }
  return roots;
}

/**
 * Plan the copy of `fromDir` into `toDir`: regular files only, never overwriting an existing target.
 * `stopAt` is the top of the tree the undo may ever remove (the projects dir): the directories
 * recorded for cleanup are the ones this run has to create, bottom-up, and a directory that existed
 * before is never recorded.
 */
function planCopy(fs, fromDir, toDir, stopAt) {
  let stat = null;
  try {
    stat = fs.statSync(fromDir);
  } catch {
    stat = null; // expected: no transcript/memory dir for that cwd yet
  }
  if (!stat || !stat.isDirectory()) return { found: false, copy: [], keptExisting: 0, dirs: [] };
  const copy = [];
  const dirs = new Set();
  let keptExisting = 0;
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const src = nodePath.join(dir, name);
      const st = fs.lstatSync(src);
      if (st.isDirectory()) {
        walk(src);
        continue;
      }
      if (!st.isFile()) continue; // REPORT: only regular files are copied; a link or socket is left where it is
      const dst = nodePath.join(toDir, nodePath.relative(fromDir, src));
      if (fs.existsSync(dst)) {
        keptExisting += 1; // never overwrite: an existing target file is kept and counted
        continue;
      }
      copy.push({ from: src, to: dst, mode: st.mode & 0o777 });
      for (let dir2 = nodePath.dirname(dst); inside(stopAt, dir2); dir2 = nodePath.dirname(dir2)) {
        if (!fs.existsSync(dir2)) dirs.add(dir2);
      }
    }
  };
  walk(fromDir);
  // Deepest first, so a rollback can rmdir the (empty) directories this run created bottom-up.
  const deepestFirst = [...dirs].sort((a, b) => b.split(nodePath.sep).length - a.split(nodePath.sep).length);
  return { found: true, copy, keptExisting, dirs: deepestFirst };
}

function applyClaudeProjects(ctx) {
  const { fs, home } = ctx;
  const part = ctx.result.parts.claudeProjects;
  const projectsDir = nodePath.join(claudeConfigDir(home, ctx.env), 'projects');
  const roots = projectRoots(ctx);
  part.roots = roots.length;
  for (const { source, target } of roots) {
    // Only the agent's MEMORY moves (`<project>/memory/`). The transcripts beside it stay where they
    // are: the old sessions resume from the legacy cwd by design, and a copy would list every old
    // session twice in session discovery (it scans every project dir).
    const fromDir = nodePath.join(projectsDir, encodeClaudeProjectDir(source, fs), MEMORY_DIR);
    const toDir = nodePath.join(projectsDir, encodeClaudeProjectDir(target, fs), MEMORY_DIR);
    const planned = planCopy(fs, fromDir, toDir, projectsDir);
    if (!planned.found) {
      part.skipped.push(fromDir);
      ctx.note(`claude-projects: no project dir at ${fromDir}; nothing to copy`);
      continue;
    }
    part.keptExisting += planned.keptExisting;
    if (!planned.copy.length) {
      part.unchanged.push(toDir);
      continue;
    }
    part.copied += planned.copy.length;
    part.targets.push(toDir);
    // The undo is durable BEFORE the copy, and it names EXACTLY the files this run creates (never a
    // whole directory) plus the directories it will create (removed bottom-up, only when empty). The
    // from->to pairs are kept too: the rollback copies back into the very dir the run copied FROM.
    ctx.recordEffect({
      key: `claude-projects:${toDir}`,
      part: 'claude-projects',
      undo: {
        copy: planned.copy.map((entry) => ({ from: entry.from, to: entry.to })),
        removeFiles: planned.copy.map((entry) => entry.to),
        removeDirs: planned.dirs,
      },
    });
    if (ctx.dryRun) continue;
    for (const entry of planned.copy) {
      fs.mkdirSync(nodePath.dirname(entry.to), { recursive: true });
      fs.copyFileSync(entry.from, entry.to);
      chmodIf(fs, entry.to, entry.mode);
    }
    // What the run left there, so the rollback can tell "our copy, unchanged" from "changed since".
    ctx.recordWrittenHashes(`claude-projects:${toDir}`, planned.copy.map((entry) => entry.to));
    ctx.note(`claude-projects: copied ${planned.copy.length} file(s) ${fromDir} -> ${toDir}${planned.keptExisting ? ` (${planned.keptExisting} kept-existing)` : ''}`);
  }
}

// ── part 2: permissions ──────────────────────────────────────────────────────────────────────────

/** Rewrite one `permissions.*` entry, or null when it is not a legacy-server one. */
function rewritePermissionEntry(entry, { pattern, legacyToolNames, brand, currentNormalized }) {
  if (typeof entry !== 'string') return null;
  const match = pattern.exec(entry);
  if (!match) return null;
  const rest = match[1]; // the tool part: the server-name group is non-capturing
  // A known brand-spelled tool name is renamed through the export's own spelling map; anything else
  // (`*`, a name this build does not know) is kept verbatim.
  const tool = rest !== '*' && legacyToolNames.has(rest)
    ? renameSpelling(rest, brand.legacy.spellings, brand.current.spellings)
    : rest;
  return `mcp__${currentNormalized}__${tool}`;
}

function applyPermissions(ctx) {
  const { fs, home, brand } = ctx;
  const part = ctx.result.parts.permissions;
  const legacyName = brand.legacy && brand.legacy.mcpServerName;
  const currentName = brand.current && brand.current.mcpServerName;
  if (!legacyName || !currentName) {
    ctx.note('permissions: the brand pair carries no MCP server name; nothing to rewrite');
    return;
  }
  const legacySpellings = [String(legacyName), normalizeServerName(legacyName)];
  const pattern = new RegExp(`^mcp__(?:${[...new Set(legacySpellings)].map(escapeRegExp).join('|')})__(.*)$`);
  const legacyToolNames = new Set(brand.legacy.mcpToolNames || []);
  const currentNormalized = normalizeServerName(currentName);
  for (const rel of PERMISSION_FILES) {
    const abs = nodePath.join(home, rel);
    const read = readCanonicalJson(fs, abs);
    if (!read.ok) {
      part.refused.push({ file: rel, reason: read.reason });
      ctx.note(`permissions: ${rel}: ${read.reason}`);
      continue;
    }
    if (read.absent) continue;
    const permissions = read.doc && read.doc.permissions;
    let changed = 0;
    if (permissions && typeof permissions === 'object' && !Array.isArray(permissions)) {
      for (const key of PERMISSION_KEYS) {
        const list = permissions[key];
        if (!Array.isArray(list)) continue;
        permissions[key] = list.map((entry) => {
          const next = rewritePermissionEntry(entry, { pattern, legacyToolNames, brand, currentNormalized });
          if (next === null || next === entry) return entry;
          changed += 1;
          return next;
        });
      }
    }
    if (!changed) {
      part.unchanged.push(rel);
      continue;
    }
    const mode = readMode(fs, abs);
    const backup = nodePath.join(backupDir(home, brand), backupName('permissions', rel));
    ctx.recordEffect({ key: `permissions:${rel}`, part: 'permissions', undo: { restore: { path: abs, backup, mode } } });
    part.files.push({ file: rel, rewritten: changed, backup });
    if (ctx.dryRun) continue;
    writeBackupOnce(ctx, backupName('permissions', rel), abs);
    writeKeepingMode(fs, abs, mode, () => writeCanonicalJson(fs, abs, read.doc, read));
    ctx.recordWrittenHashes(`permissions:${rel}`, [abs]);
    ctx.note(`permissions: rewrote ${changed} entry/entries in ${rel} (backup ${backup})`);
  }
}

// ── parts 3 and 4: the migrator's plan, filtered to the rows this verb owns ──────────────────────

/** The migrator's read-only plan for this HOME, with the pair this run carries (planned once). */
function integrationsPlan(ctx) {
  if (!ctx.integrationsPlanMemo) {
    ctx.integrationsPlanMemo = planIntegrations({
      home: ctx.home,
      targetRoot: nodePath.join(ctx.home, ctx.brand.current.homeDirName),
      legacy: ctx.brand.legacy,
      current: ctx.brand.current,
      fs: ctx.fs,
    });
  }
  return ctx.integrationsPlanMemo;
}

/** Is the CURRENT brand's MCP entry present in `rel`? Returns a reason when it is not readable. */
function currentMcpEntry(fs, abs, rel, name) {
  if (/\.toml$/.test(rel)) {
    let text;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      return { present: false, reason: 'current-entry-absent' }; // REPORT: no file, so no current entry
    }
    const re = /^\s*\[\s*mcp_servers\s*\.\s*(["']?)([^"'.\]]+)\1\s*(\.[^\]]*)?\]\s*$/;
    const present = String(text).split(/\r?\n/).some((line) => {
      const match = re.exec(line);
      return !!match && match[2] === name;
    });
    return { present, reason: present ? null : 'current-entry-absent' };
  }
  const read = readCanonicalJson(fs, abs);
  if (!read.ok) return { present: false, reason: read.reason };
  if (read.absent) return { present: false, reason: 'current-entry-absent' };
  const servers = read.doc && read.doc.mcpServers;
  const present = Boolean(servers && typeof servers === 'object' && servers[name] !== undefined);
  return { present, reason: present ? null : 'current-entry-absent' };
}

/**
 * Remove the legacy MCP entries (default ON; `--no-legacy-mcp-removal` turns it off). The edit is
 * the migrator's own: plan the bindings, keep exactly the two `mcp-*` rows named by
 * lib/mcp-registrations.js TARGETS[0]/TARGETS[1], and let finalizeIntegrations remove them -- so the
 * JSON/TOML byte-span rules stay in ONE place. Only run when the CURRENT entry is already there
 * (the new install's boot wrote it): otherwise the machine has not booted the new server and the
 * removal would leave it with none.
 */
function applyLegacyMcpEntries(ctx) {
  const { fs, home } = ctx;
  const part = ctx.result.parts.legacyMcpEntries;
  if (!ctx.legacyMcpRemoval) {
    part.enabled = false;
    ctx.note('legacy-mcp-entries: skipped (--no-legacy-mcp-removal)');
    return;
  }
  const plan = integrationsPlan(ctx);
  for (const reason of plan.refusals || []) ctx.note(`legacy-mcp-entries: ${reason}`);
  const wanted = new Set(MCP_TARGET_FILES);
  const rows = (plan.items || []).filter((entry) => (entry.kind === 'mcp-json' || entry.kind === 'mcp-toml') && wanted.has(entry.file));
  for (const row of rows) {
    const abs = nodePath.join(home, row.file);
    const current = currentMcpEntry(fs, abs, row.file, ctx.brand.current.mcpServerName);
    if (!current.present) {
      part.skipped.push({ file: row.file, reason: current.reason });
      ctx.note(`legacy-mcp-entries: ${row.file}: ${current.reason}`);
      continue;
    }
    if (row.state !== 'present') {
      const reason = `legacy-entry-${row.state}`;
      part.skipped.push({ file: row.file, reason });
      ctx.note(`legacy-mcp-entries: ${row.file}: ${reason}`);
      continue;
    }
    const mode = readMode(fs, abs);
    const backup = nodePath.join(backupDir(home, ctx.brand), backupName('legacy-mcp', row.file));
    ctx.recordEffect({ key: `legacy-mcp:${row.file}`, part: 'legacy-mcp-entries', undo: { restore: { path: abs, backup, mode } } });
    if (ctx.dryRun) {
      part.removed.push({ file: row.file, backup, dryRun: true });
      continue;
    }
    writeBackupOnce(ctx, backupName('legacy-mcp', row.file), abs);
    const outcome = finalizeIntegrations({ items: [row] }, {
      home, fs, legacy: ctx.brand.legacy, current: ctx.brand.current,
    });
    ctx.recordWrittenHashes(`legacy-mcp:${row.file}`, [abs]);
    if ((outcome.removed || []).includes(row.id)) {
      part.removed.push({ file: row.file, backup });
      ctx.note(`legacy-mcp-entries: removed ${row.id} from ${row.file} (backup ${backup})`);
    } else {
      part.skipped.push({ file: row.file, reason: 'no-change' });
      ctx.note(`legacy-mcp-entries: ${row.file}: nothing was removed`);
    }
  }
}

/** Is the CURRENT marker block present in `abs`? A missing file or block is a named skip. */
function currentInstructionBlock(fs, abs, markers) {
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    return { present: false, reason: 'current-block-absent' }; // REPORT: no file, so no current block
  }
  const [begin, end] = markers || [];
  const present = Boolean(begin && end && text.includes(begin) && text.includes(end));
  return { present, reason: present ? null : 'current-block-absent' };
}

/** Remove the LEGACY routing-marker span from the two instruction files, once the current block is there. */
function applyInstructionBlocks(ctx) {
  const { fs, home } = ctx;
  const part = ctx.result.parts.instructionBlocks;
  const plan = integrationsPlan(ctx);
  const wanted = new Set(INSTRUCTION_FILES);
  const rows = (plan.items || []).filter((entry) => entry.kind === 'instructions' && wanted.has(entry.file));
  for (const row of rows) {
    const abs = nodePath.join(home, row.file);
    const current = currentInstructionBlock(fs, abs, ctx.brand.current.routingMarkers);
    if (!current.present) {
      part.skipped.push({ file: row.file, reason: current.reason });
      ctx.note(`instruction-blocks: ${row.file}: ${current.reason}`);
      continue;
    }
    if (row.state !== 'present') {
      const reason = `legacy-block-${row.state}`;
      part.skipped.push({ file: row.file, reason });
      ctx.note(`instruction-blocks: ${row.file}: ${reason}`);
      continue;
    }
    const mode = readMode(fs, abs);
    const backup = nodePath.join(backupDir(home, ctx.brand), backupName('instructions', row.file));
    ctx.recordEffect({ key: `instructions:${row.file}`, part: 'instruction-blocks', undo: { restore: { path: abs, backup, mode } } });
    if (ctx.dryRun) {
      part.removed.push({ file: row.file, backup, dryRun: true });
      continue;
    }
    writeBackupOnce(ctx, backupName('instructions', row.file), abs);
    const outcome = finalizeIntegrations({ items: [row] }, {
      home, fs, legacy: ctx.brand.legacy, current: ctx.brand.current,
    });
    ctx.recordWrittenHashes(`instructions:${row.file}`, [abs]);
    if ((outcome.removed || []).includes(row.id)) {
      part.removed.push({ file: row.file, backup });
      ctx.note(`instruction-blocks: removed the legacy block from ${row.file} (backup ${backup})`);
    } else {
      part.skipped.push({ file: row.file, reason: 'no-change' });
      ctx.note(`instruction-blocks: ${row.file}: nothing was removed`);
    }
  }
}

// ── the run ──────────────────────────────────────────────────────────────────────────────────────

function newResult(dryRun, verb) {
  return {
    ok: false,
    exitCode: 2,
    dryRun: Boolean(dryRun),
    verb: verb || (dryRun ? 'dry-run' : 'apply'),
    home: null,
    checkout: null,
    legacyCheckout: null,
    parts: {
      claudeProjects: { roots: 0, copied: 0, keptExisting: 0, targets: [], unchanged: [], skipped: [] },
      permissions: { files: [], rewritten: 0, refused: [], unchanged: [] },
      legacyMcpEntries: { enabled: true, removed: [], skipped: [] },
      instructionBlocks: { removed: [], skipped: [] },
    },
    refusals: [],
    notes: [],
    journal: null,
    rolledBack: [],
    rollbackCommand: null,
    // What the rollback KEPT instead of losing: a config file that changed after this run wrote it is
    // renamed beside (`agentConfigKept`), a copied memory file that changed is left where it is
    // (`memoryKept`), a memory file written after the switch is copied back to the legacy project dir
    // (`memoryCopiedBack`), a name clash lands beside (`memoryConflicts`), and a file under a dir no
    // run mapping names is only reported (`memoryUnmapped`).
    agentConfigKept: [],
    memoryKept: [],
    memoryCopiedBack: [],
    memoryConflicts: [],
    memoryUnmapped: [],
    sandbox: { marker: false, realHome: false },
  };
}

function finish(ctx, exitCode) {
  ctx.result.exitCode = exitCode;
  ctx.result.ok = exitCode === 0;
  if (exitCode !== 0) ctx.log(`rollback: ${ctx.result.rollbackCommand}`);
  return ctx.result;
}

/**
 * Run one `repoint-agents` verb. Returns the result object (also the `--json` payload). Exit codes
 * like the switch: 0 ok, 1 refused/failed, 2 usage or safety problem (nothing written).
 */
async function runRepointAgents(options = {}) {
  const fs = options.fs || nodeFs;
  const brand = options.brand || { legacy: LEGACY, current: CURRENT };
  const env = options.env || process.env;
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const log = options.log || (() => {});
  const verb = options.verb || (options.dryRun ? 'dry-run' : 'apply');
  const result = newResult(options.dryRun, verb);
  // refusal-class: runtime usage: an unusable flag combination is only known once the flags are parsed
  const usage = (message) => { result.refusals.push(message); result.exitCode = 2; log(message); return result; };
  // refusal-class: runtime the sandbox guard decides at run time, from the world
  const refuse = (message) => { result.refusals.push(message); result.exitCode = 1; log(message); return result; };
  const note = (message) => { result.notes.push(message); log(message); };

  if (!options.home) return usage('--home is required: the HOME whose agent configs are re-pointed');
  if (!options.checkout) return usage('--checkout is required: the new checkout the agents run from');
  if (!options.legacyCheckout) return usage('--legacy-checkout is required: the checkout being retired');
  // A build whose two brands spell the server the same (this tools tree) cannot tell
  // the legacy entry from the current one, so the parts 3/4 guards act on one and the same name.
  // Named here rather than left implicit: it is the one configuration where a bare run is not safe.
  // An APPLY there would remove the one live MCP entry (the "current" entry it checks for is the
  // legacy one) and rename the permission globs to their own normalized twin, so it is refused; a dry
  // run still plans, and a rollback still unwinds whatever a journal recorded.
  const identityPair = Boolean(brand.legacy && brand.current && brand.legacy.mcpServerName === brand.current.mcpServerName);
  if (identityPair) {
    const verbNow = options.verb || (options.dryRun ? 'dry-run' : 'apply');
    if (verbNow === 'apply' && !options.dryRun) {
      return refuse(`refusing to apply: this build spells the legacy and current MCP server the same (${brand.legacy.mcpServerName}), so there is nothing to re-point and the MCP-entry removal would remove the live entry; run the re-point from the new (exported) build`);
    }
    note(`this brand pair spells the legacy and current MCP server the same (${brand.legacy.mcpServerName}); an apply is refused in this build`);
  }
  const home = nodePath.resolve(String(options.home));
  const checkout = nodePath.resolve(String(options.checkout));
  const legacyCheckout = nodePath.resolve(String(options.legacyCheckout));
  result.home = home;
  result.checkout = checkout;
  result.legacyCheckout = legacyCheckout;

  const sandboxMarker = fs.existsSync(nodePath.join(home, SANDBOX_MARKER));
  const realHome = options.realHome === true;
  result.sandbox = { marker: sandboxMarker, realHome };

  const effects = verb === 'apply' || verb === 'rollback';
  // The switch's guard, verbatim: nothing is written before these checks pass.
  if (effects && !options.dryRun) {
    if (sandboxMarker && realHome) {
      return refuse('refusing to run: a .cutover-sandbox marker and --real-home are mutually exclusive (the marker means "rehearse", --real-home means "change the real machine")');
    }
    if (sandboxMarker) {
      const userHome = canonicalPath(options.userHome || nodeOs.userInfo().homedir, fs);
      const root = canonicalPath(home, fs);
      if (root === userHome) {
        return refuse(`refusing to run: ${nodePath.join(home, SANDBOX_MARKER)} is in the real HOME (${userHome}); a marker dropped there must not unlock effects`);
      }
      for (const [flag, value] of [['--legacy-checkout', legacyCheckout], ['--checkout', checkout]]) {
        if (!inside(root, canonicalPath(value, fs))) return refuse(`refusing to run: ${flag} ${value} is outside the sandbox HOME ${root}`);
      }
    } else if (!realHome) {
      return refuse(`refusing to ${verb}: ${nodePath.join(home, SANDBOX_MARKER)} is not present and --real-home was not passed; this changes this machine's agent configuration`);
    }
  }
  result.rollbackCommand = `create-memda repoint-agents --legacy-checkout ${legacyCheckout} --checkout ${checkout} --home ${home} --rollback`;

  const ctx = {
    fs, brand, env, now, log, note, home, checkout, legacyCheckout,
    dryRun: options.dryRun === true,
    legacyMcpRemoval: options.legacyMcpRemoval !== false,
    result,
    recordEffect: null,
    save: null,
  };
  if (verb === 'rollback') return runRollback(ctx);

  let previous = readJournal(home, fs, brand);
  // A rolled-back run is finished history, not a run to resume: archive it beside the live journal
  // and start fresh, exactly as the switch driver does.
  if (previous && previous.state === 'rolled-back') {
    const archived = `${journalFile(home, brand)}.${String(now()).replace(/[^0-9A-Za-z]/g, '')}.rolled-back`;
    if (!ctx.dryRun) fs.renameSync(journalFile(home, brand), archived);
    note(`archived the rolled-back journal to ${archived}; this apply starts fresh`);
    previous = null;
  }
  const journal = previous || {
    schema: JOURNAL_SCHEMA, home, checkout, legacyCheckout, startedAt: now(), effects: [],
  };
  result.journal = journal;
  ctx.journal = journal;
  // A dry run writes nothing at all: the journal stays in memory so the plan is still reported.
  ctx.save = () => { if (!ctx.dryRun) writeJournal(home, journal, fs, brand); };
  // The FIRST undo recorded for a key wins, and it is written BEFORE the effect it describes.
  ctx.recordEffect = ({ key, part, undo }) => {
    if (journal.effects.some((entry) => entry && entry.key === key)) return false;
    journal.effects.push({ key, part, at: now(), undo });
    ctx.save();
    return true;
  };
  // The sha256 of each file RIGHT AFTER this run wrote it -- the "what the run left there" reference a
  // rollback compares the live file with. Written on top of the undo already on disk; a resumed run
  // never re-records it (its first recorded undo wins), and a dry run writes nothing (ctx.save).
  ctx.recordWrittenHashes = (key, files) => {
    const effect = journal.effects.find((entry) => entry && entry.key === key);
    if (!effect || !effect.undo) return;
    effect.undo.hashes = { ...(effect.undo.hashes || {}) };
    for (const file of files) effect.undo.hashes[file] = sha256File(file, ctx.fs);
    ctx.save();
  };

  try {
    applyClaudeProjects(ctx);
    applyPermissions(ctx);
    applyLegacyMcpEntries(ctx);
    applyInstructionBlocks(ctx);
  } catch (error) {
    if (error instanceof InstallError) {
      // refusal-class: runtime a step threw InstallError mid-run; the failure is the runner's, not predictable up front
      result.refusals.push(error.message);
      note(`roll back with: ${result.rollbackCommand}`);
      return finish(ctx, 1);
    }
    throw error; // RETHROW: anything else is a bug, reported as exit 3 by runRepointAgents's caller
  }
  report(ctx);
  return finish(ctx, 0);
}

/** The human-readable summary: counts and paths only, never a file's content. */
function report(ctx) {
  const { parts } = ctx.result;
  ctx.log(`claude-projects: ${parts.claudeProjects.copied} copied, ${parts.claudeProjects.keptExisting} kept-existing, ${parts.claudeProjects.roots} root(s)`);
  for (const dir of parts.claudeProjects.targets) ctx.log(`  -> ${dir}`);
  ctx.log(`permissions: ${parts.permissions.files.length} file(s) rewritten, ${parts.permissions.refused.length} refused`);
  for (const entry of parts.permissions.files) ctx.log(`  ~ ${entry.file} (${entry.rewritten} entry/entries)`);
  for (const entry of parts.permissions.refused) ctx.log(`  ! ${entry.file}: ${entry.reason}`);
  ctx.log(`legacy-mcp-entries: ${parts.legacyMcpEntries.removed.length} removed, ${parts.legacyMcpEntries.skipped.length} skipped`);
  for (const entry of parts.legacyMcpEntries.removed) ctx.log(`  - ${entry.file}`);
  ctx.log(`instruction-blocks: ${parts.instructionBlocks.removed.length} removed, ${parts.instructionBlocks.skipped.length} skipped`);
  for (const entry of parts.instructionBlocks.removed) ctx.log(`  - ${entry.file}`);
}

// ── rollback ─────────────────────────────────────────────────────────────────────────────────────

/** Every regular file under `dir`, as paths relative to it, sorted. */
function walkFiles(dir, fs) {
  const out = [];
  const walk = (current, rel) => {
    let names = [];
    try {
      names = fs.readdirSync(current).sort();
    } catch {
      return; // REPORT: an unreadable dir holds files this walk cannot name; nothing is guessed
    }
    for (const name of names) {
      const abs = nodePath.join(current, name);
      const relPath = rel ? `${rel}/${name}` : name;
      let stat;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        continue; // expected: an entry that vanished between readdir and lstat has no bytes
      }
      if (stat.isDirectory()) walk(abs, relPath);
      else if (stat.isFile()) out.push(relPath);
    }
  };
  walk(dir, '');
  return out;
}

/**
 * Copy the memory files the run did NOT copy -- the ones the new build wrote into one of the run's own
 * target dirs afterwards -- back into the legacy dir the run copied FROM, whole and unchanged. Never
 * an overwrite: a name clash lands beside as `<name>.rolled-back-<UTC>.md`, and the pair is listed.
 *
 * A target dir the run recorded no from->to pair for is REPORTED (`memoryUnmapped`), never guessed at:
 * the run's own recorded pairs are the only mapping this uses.
 */
function copyBackNewMemory(ctx, { pairs, copiedTo, at }) {
  const { fs } = ctx;
  const dirPairs = new Map();
  for (const entry of pairs) {
    const to = nodePath.dirname(entry.to);
    if (!dirPairs.has(to)) dirPairs.set(to, nodePath.dirname(entry.from));
  }
  // The dirs the run's own mapping names but recorded no copy for: listed, never written to.
  const projectsDir = nodePath.join(claudeConfigDir(ctx.home, ctx.env), 'projects');
  for (const { source, target } of projectRoots(ctx)) {
    const toDir = nodePath.join(projectsDir, encodeClaudeProjectDir(target, fs), MEMORY_DIR);
    if (dirPairs.has(toDir) || !fs.existsSync(toDir)) continue;
    for (const rel of walkFiles(toDir, fs)) ctx.result.memoryUnmapped.push(nodePath.join(toDir, rel));
  }
  for (const [toDir, fromDir] of dirPairs) {
    if (!fs.existsSync(toDir)) continue;
    for (const rel of walkFiles(toDir, fs)) {
      const source = nodePath.join(toDir, rel);
      if (copiedTo.has(source)) continue; // this run's own copy: handled (removed or kept) above
      let dest = nodePath.join(fromDir, rel);
      let clashed = false;
      if (fs.existsSync(dest)) {
        clashed = true;
        const named = nodePath.join(nodePath.dirname(dest), memoryKeptName(nodePath.basename(rel), at));
        dest = named;
        for (let n = 2; fs.existsSync(dest); n += 1) dest = `${named}.${n}`;
      }
      fs.mkdirSync(nodePath.dirname(dest), { recursive: true });
      fs.copyFileSync(source, dest);
      ctx.result.memoryCopiedBack.push(dest);
      if (clashed) ctx.result.memoryConflicts.push(dest);
      ctx.note(clashed ? `copied ${source} back beside the clash as ${dest}` : `copied ${source} back to ${dest}`);
    }
  }
}

/**
 * The rollback of the claude-projects part, the one part that COPIES:
 *   - a file this run copied and that is still byte-identical to what the run left is removed (ours);
 *   - a file that changed since the copy -- or that a build which recorded no hash copied -- is KEPT
 *     and listed, never deleted;
 *   - a memory file that appeared in one of the run's own target dirs afterwards is copied back to the
 *     legacy dir (copyBackNewMemory);
 *   - the directories this run created are removed bottom-up, only when empty.
 */
function rollbackClaudeProjects(ctx, undo) {
  const { fs } = ctx;
  const hashes = undo.hashes || {};
  const pairs = undo.copy || [];
  const copiedTo = new Set(pairs.map((entry) => entry.to));
  for (const entry of pairs) {
    if (!fs.existsSync(entry.to)) continue;
    const recorded = hashes[entry.to];
    if (!recorded || sha256File(entry.to, fs) !== recorded) {
      // REPORT: it changed since this run copied it (or the run recorded no hash); it stays.
      ctx.result.memoryKept.push(entry.to);
      ctx.note(`kept ${entry.to} (changed since this run copied it)`);
      continue;
    }
    fs.rmSync(entry.to, { force: true });
    ctx.note(`removed ${entry.to}`);
  }
  copyBackNewMemory(ctx, { pairs, copiedTo, at: ctx.now() });
  for (const dir of undo.removeDirs || []) {
    try {
      fs.rmdirSync(dir);
    } catch (error) {
      // REPORT: a non-empty directory holds something this run did not create; it stays.
      if (error && error.code !== 'ENOENT') ctx.note(`kept ${dir} (${error.code})`);
    }
  }
}

/** Remove exactly the files this run created, then the directories it created (only when empty). */
function removeCreated(ctx, { removeFiles = [], removeDirs = [] }) {
  for (const file of removeFiles) {
    if (!ctx.fs.existsSync(file)) continue;
    ctx.fs.rmSync(file, { force: true });
    ctx.note(`removed ${file}`);
  }
  for (const dir of removeDirs) {
    try {
      ctx.fs.rmdirSync(dir);
    } catch (error) {
      // REPORT: a non-empty directory holds something this run did not create; it stays.
      if (error && error.code !== 'ENOENT') ctx.note(`kept ${dir} (${error.code})`);
    }
  }
}

/**
 * Put one backed-up file back, bytes AND the mode recorded at 'started' (before the edit). A live file
 * that DIFFERS from what this run left there (its `undo.hashes` entry) is renamed beside first --
 * `<file>.rolled-back-<UTC>`, mode kept -- so a change made after the re-point is never overwritten.
 */
function restoreBackup(ctx, { path: file, backup, mode, hashes = {} }) {
  if (!ctx.fs.existsSync(backup)) {
    ctx.note(`no backup at ${backup}; nothing to restore for ${file}`);
    return;
  }
  const recorded = hashes[file];
  if (ctx.fs.existsSync(file) && (!recorded || sha256File(file, ctx.fs) !== recorded)) {
    const kept = keepFileBeside(file, ctx.now(), ctx.fs);
    ctx.result.agentConfigKept.push(kept);
    ctx.note(`kept ${kept} (changed since this run wrote ${file})`);
  }
  ctx.fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  ctx.fs.copyFileSync(backup, file);
  chmodIf(ctx.fs, file, mode);
  ctx.note(`restored ${file} <- ${backup}`);
}

/**
 * Replay the journal's undos in REVERSE. Tolerant at every step: a run that died mid-part leaves the
 * undo durable (it is written before the effect), and "nothing there" is never an error.
 */
function runRollback(ctx) {
  const { fs, home, brand } = ctx;
  const journal = readJournal(home, fs, brand);
  ctx.result.journal = journal;
  if (!journal) {
    ctx.note(`no agents journal at ${journalFile(home, brand)}; nothing to roll back`);
    return finish(ctx, 0);
  }
  if (journal.state === 'rolled-back') {
    // A finished rollback is history: replaying it would keep a second copy of every restored file
    // beside itself and copy the memory files back again. One line, nothing written.
    ctx.note('already rolled back; nothing to do');
    ctx.result.alreadyRolledBack = true;
    return finish(ctx, 0);
  }
  if (ctx.dryRun) {
    for (const effect of [...journal.effects].reverse()) {
      const undo = effect.undo || {};
      if (Array.isArray(undo.copy)) {
        const changed = undo.copy.filter((entry) => ctx.fs.existsSync(entry.to) && (!undo.hashes || !undo.hashes[entry.to] || sha256File(entry.to, ctx.fs) !== undo.hashes[entry.to]));
        ctx.note(`would remove ${undo.copy.length - changed.length} copied memory file(s), keep ${changed.length} changed one(s), and copy the memory files written since back to their legacy dirs (${effect.key})`);
      } else if (Array.isArray(undo.removeFiles)) {
        ctx.note(`would remove ${undo.removeFiles.length} file(s) from ${effect.key}`);
      } else if (undo.restore) {
        const recorded = undo.hashes ? undo.hashes[undo.restore.path] : null;
        const changed = ctx.fs.existsSync(undo.restore.path) && (!recorded || sha256File(undo.restore.path, ctx.fs) !== recorded);
        ctx.note(`would restore ${undo.restore.path}${changed ? ' (keeping the changed file beside it)' : ''}`);
      }
    }
    return finish(ctx, 0);
  }
  for (const effect of [...journal.effects].reverse()) {
    const undo = effect.undo || {};
    if (Array.isArray(undo.copy)) rollbackClaudeProjects(ctx, undo);
    else if (Array.isArray(undo.removeFiles)) removeCreated(ctx, undo);
    else if (undo.restore) restoreBackup(ctx, { ...undo.restore, hashes: undo.hashes || {} });
    ctx.result.rolledBack.push(effect.key);
  }
  journal.state = 'rolled-back';
  writeJournal(home, journal, fs, brand);
  ctx.note('rolled back');
  return finish(ctx, 0);
}

module.exports = {
  JOURNAL_NAME,
  JOURNAL_SCHEMA,
  BACKUP_DIR_NAME,
  CLAUDE_PROJECT_ENTRY_MAX,
  PERMISSION_FILES,
  INSTRUCTION_FILES,
  MCP_TARGET_FILES,
  claudeConfigDir,
  encodeClaudeProjectDir,
  encodeClaudeProjectSegment,
  normalizeServerName,
  projectRoots,
  readCanonicalJson,
  rewritePermissionEntry,
  backupDir,
  journalFile,
  runRepointAgents,
};
