'use strict';
/**
 * AI Tools Capability Scanner
 *
 * Discovers skills, commands, plugins, MCP servers, and extensions from all
 * AI coding tools installed on the system:
 *   - Claude Code (~/.claude)
 *   - Codex (~/.codex, AGENTS.md)
 *   - Gemini CLI (~/.gemini, GEMINI.md)
 *   - Cursor (~/.cursor)
 *   - Memda (own bundled + user skills)
 */
const fs = require('fs');
const path = require('path');
const { brainWrite } = require('../loops/brain-write');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

const HOME = homeDirectory();
const CLAUDE_DIR = path.join(HOME, '.claude');
const SETTINGS_PATH = path.join(CLAUDE_DIR, 'settings.json');
const SETTINGS_LOCAL_PATH = path.join(CLAUDE_DIR, 'settings.local.json');

// Claude Code's user skills dir. This allowlisted module owns the `.claude`
// literal for non-transcript reads; HOME resolves at call time (tests, sandboxes).
function claudeSkillsDir(homeDir) {
  return path.join(homeDir || homeDirectory(), '.claude', 'skills');
}

// ── MCP Servers ─────────────────────────────────────────────────────

function readMcpConfig() {
  const configs = [];
  for (const settingsPath of [SETTINGS_PATH, SETTINGS_LOCAL_PATH]) {
    try {
      if (!fs.existsSync(settingsPath)) continue;
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      const mcpServers = settings.mcpServers || {};
      for (const [name, config] of Object.entries(mcpServers)) {
        configs.push({
          name,
          command: config.command,
          args: config.args || [],
          env: Object.keys(config.env || {}), // keys only, not values (security)
          source: settingsPath,
        });
      }
    } catch { /* expected: readFileSync/JSON.parse of ~/.claude/settings[.local].json — a user-edited file can be malformed or unreadable (EACCES); its mcpServers are absent from the listing while the other settings file still contributes */ }
  }
  return configs;
}

// ── Helpers ─────────────────────────────────────────────────────────

function extractDescription(content) {
  const lines = content.split('\n').filter(l => l.trim());
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) return trimmed.replace(/^#+\s*/, '');
    if (trimmed.length > 20 && !trimmed.startsWith('```') && !trimmed.startsWith('-')) {
      return trimmed.slice(0, 200);
    }
  }
  return '';
}

/** Scan a directory of .md files and skill subdirectories as skills/commands. */
function scanMdDir(dir, source, skills) {
  if (!dir || !fs.existsSync(dir)) return;
  try {
    for (const entry of fs.readdirSync(dir)) {
      const fullPath = path.join(dir, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && entry.endsWith('.md')) {
          const content = fs.readFileSync(fullPath, 'utf8');
          const name = entry.replace('.md', '');
          const description = extractDescription(content);
          skills.push({ name, description, source, path: fullPath });
        } else if (stat.isDirectory()) {
          // Check for SKILL.md or README.md inside subdirectory
          for (const mdFile of ['SKILL.md', 'skill.md', 'README.md']) {
            const mdPath = path.join(fullPath, mdFile);
            if (fs.existsSync(mdPath)) {
              const content = fs.readFileSync(mdPath, 'utf8');
              const description = extractDescription(content);
              skills.push({ name: entry, description, source, path: mdPath });
              break;
            }
          }
        }
      } catch { /* expected: statSync/readFileSync of one entry under the scanned .md dir — ENOENT for a dangling symlink or EACCES; that single entry is skipped and the rest of the directory is still listed */ }
    }
  } catch { /* expected: readdirSync of the scanned .md dir — ENOTDIR when the path is a file or EACCES on a locked-down ~/.claude; this source contributes nothing and existsSync already excluded absent dirs */ }
}

/** Recursively scan plugin directories for skill definitions. */
function scanPluginSkills(dir, skills, depth, parentName) {
  if ((depth || 0) > 4) return;
  try {
    for (const entry of fs.readdirSync(dir)) {
      const fullPath = path.join(dir, entry);
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        for (const sf of ['skill.md', 'README.md', 'index.md']) {
          const sfPath = path.join(fullPath, sf);
          if (fs.existsSync(sfPath)) {
            try {
              const content = fs.readFileSync(sfPath, 'utf8');
              const description = extractDescription(content);
              const isVersion = /^[\da-f]{6,}$|^\d+\.\d+/.test(entry);
              const name = isVersion ? (parentName || entry) : entry;
              const pathParts = sfPath.split(path.sep);
              const pluginIdx = pathParts.findIndex(p => p.includes('plugins'));
              const group = pluginIdx >= 0 && pluginIdx + 1 < pathParts.length ? pathParts[pluginIdx + 1] : '';
              skills.push({ name, description, source: 'plugin', path: sfPath, group });
            } catch { /* expected: readFileSync of one plugin skill.md/README.md — EACCES or a mid-scan removal (ENOENT); that plugin entry is skipped and the sibling plugins are still listed */ }
          }
        }
        scanPluginSkills(fullPath, skills, (depth || 0) + 1, entry);
      }
    }
  } catch { /* expected: readdirSync/statSync of one plugin directory level — EACCES or a dangling symlink (ENOENT) inside ~/.claude/plugins; that subtree is skipped and skills collected so far are kept */ }
}

/** Read a single instruction file (CLAUDE.md, AGENTS.md, etc.) as a skill entry. */
function readInstructionFile(filePath, source, toolName) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const description = extractDescription(content);
    return { name: `${toolName}-instructions`, description: description || `${toolName} project instructions`, source, path: filePath };
  } catch { /* expected: readFileSync of a CLAUDE.md/AGENTS.md instruction file — EACCES or EISDIR when the path is a directory; returns null so the tool lists without an instructions entry */ }
  return null;
}

// ── Claude Code ─────────────────────────────────────────────────────

function readClaudeSkills() {
  const skills = [];

  // ~/.claude/skills/
  scanMdDir(path.join(CLAUDE_DIR, 'skills'), 'claude-skills', skills);

  // ~/.claude/commands/ (user-level slash commands)
  scanMdDir(path.join(CLAUDE_DIR, 'commands'), 'claude-commands', skills);

  // Project-level .claude/commands/
  const cwd = process.env.CTM_PROJECT_DIR || process.cwd();
  scanMdDir(path.join(cwd, '.claude', 'commands'), 'claude-project-commands', skills);

  // ~/.claude/plugins/ (installed plugins with skills)
  const pluginsDir = path.join(CLAUDE_DIR, 'plugins');
  if (fs.existsSync(pluginsDir)) {
    try { scanPluginSkills(pluginsDir, skills); } catch { /* expected: scanPluginSkills over ~/.claude/plugins — it degrades per directory internally, so this guard only covers a throw at the root (ELOOP on a cyclic symlink) and keeps the skills already collected from the other sources */ }
  }

  return skills;
}

// ── Codex (OpenAI) ──────────────────────────────────────────────────

function readCodexSkills() {
  const skills = [];
  const codexDir = path.join(HOME, '.codex');

  // ~/.codex/ config
  if (fs.existsSync(codexDir)) {
    // Codex instructions file
    const instrPath = path.join(codexDir, 'instructions.md');
    const entry = readInstructionFile(instrPath, 'codex', 'codex');
    if (entry) skills.push(entry);
  }

  // Project-level AGENTS.md (Codex convention)
  const cwd = process.env.CTM_PROJECT_DIR || process.cwd();
  const agentsMd = path.join(cwd, 'AGENTS.md');
  const entry = readInstructionFile(agentsMd, 'codex-project', 'codex');
  if (entry) skills.push(entry);

  // Project-level codex.md
  const codexMd = path.join(cwd, 'codex.md');
  const entry2 = readInstructionFile(codexMd, 'codex-project', 'codex-config');
  if (entry2) skills.push(entry2);

  return skills;
}

// ── Gemini CLI ──────────────────────────────────────────────────────

function readGeminiSkills() {
  const skills = [];
  const geminiDir = path.join(HOME, '.gemini');

  if (fs.existsSync(geminiDir)) {
    // ~/.gemini/instructions.md (user-level)
    const instrPath = path.join(geminiDir, 'instructions.md');
    const entry = readInstructionFile(instrPath, 'gemini', 'gemini');
    if (entry) skills.push(entry);

    // ~/.gemini/tools/ if it exists
    const toolsDir = path.join(geminiDir, 'tools');
    scanMdDir(toolsDir, 'gemini-tools', skills);
  }

  // Project-level .gemini/ directory
  const cwd = process.env.CTM_PROJECT_DIR || process.cwd();
  const projectGeminiDir = path.join(cwd, '.gemini');
  if (fs.existsSync(projectGeminiDir)) {
    scanMdDir(projectGeminiDir, 'gemini-project', skills);
  }

  // GEMINI.md (project instructions, like CLAUDE.md)
  const geminiMd = path.join(cwd, 'GEMINI.md');
  const entry = readInstructionFile(geminiMd, 'gemini-project', 'gemini');
  if (entry) skills.push(entry);

  return skills;
}

// ── Cursor ──────────────────────────────────────────────────────────

function readCursorSkills() {
  const skills = [];
  const cursorDir = path.join(HOME, '.cursor');

  // Cursor extensions (list installed extensions as capabilities)
  const extDir = path.join(cursorDir, 'extensions');
  if (fs.existsSync(extDir)) {
    try {
      for (const entry of fs.readdirSync(extDir)) {
        if (entry === 'extensions.json') continue;
        const pkgPath = path.join(extDir, entry, 'package.json');
        if (fs.existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            skills.push({
              name: pkg.name || entry,
              description: (pkg.description || '').slice(0, 200),
              source: 'cursor-extension',
              path: pkgPath,
            });
          } catch { /* expected: readFileSync/JSON.parse of one ~/.cursor/extensions/<ext>/package.json — a malformed or unreadable manifest; that extension is skipped and the others are still listed */ }
        }
      }
    } catch { /* expected: readdirSync of ~/.cursor/extensions — EACCES or ENOTDIR when the path is not a directory; Cursor extensions are absent from the listing and existsSync already excluded a missing dir */ }
  }

  // Project-level .cursorrules
  const cwd = process.env.CTM_PROJECT_DIR || process.cwd();
  const cursorrules = path.join(cwd, '.cursorrules');
  const entry = readInstructionFile(cursorrules, 'cursor-project', 'cursor-rules');
  if (entry) skills.push(entry);

  // Cursor project rules directory
  const rulesDir = path.join(cwd, '.cursor', 'rules');
  scanMdDir(rulesDir, 'cursor-rules', skills);

  return skills;
}

// ── Memda (self) ───────────────────────────────────────────────────

function readMemdaSkills() {
  const skills = [];

  // Bundled skills, plus plugin skill dirs (packages/shared/plugin-host api.skills.addDir)
  const bundledDirs = [path.join(__dirname, '_bundled'), ...require('@memda/shared/plugin-host').listSkillDirs().map((entry) => entry.dir)];
  for (const bundledDir of bundledDirs) if (fs.existsSync(bundledDir)) {
    try {
      for (const entry of fs.readdirSync(bundledDir)) {
        const skillMd = path.join(bundledDir, entry, 'SKILL.md');
        if (fs.existsSync(skillMd)) {
          try {
            const content = fs.readFileSync(skillMd, 'utf8');
            const description = extractDescription(content);
            skills.push({ name: entry, description, source: 'memda-bundled', path: skillMd });
          } catch { /* expected: readFileSync of one bundled SKILL.md — EACCES or EISDIR when SKILL.md is itself a directory; that bundled skill is skipped and the rest are still listed */ }
        }
      }
    } catch { /* expected: readdirSync of skills/_bundled — EACCES or ENOTDIR; bundled skills are absent from the listing and existsSync already excluded a missing dir */ }
  }

  // User skills (~/.memda/skills/)
  const userSkillsDir = path.join(HOME, '.memda', 'skills');
  if (fs.existsSync(userSkillsDir)) {
    try {
      for (const entry of fs.readdirSync(userSkillsDir)) {
        const skillMd = path.join(userSkillsDir, entry, 'SKILL.md');
        if (fs.existsSync(skillMd)) {
          try {
            const content = fs.readFileSync(skillMd, 'utf8');
            const description = extractDescription(content);
            skills.push({ name: entry, description, source: 'memda-user', path: skillMd });
          } catch { /* expected: readFileSync of one ~/.memda/skills/<name>/SKILL.md — EACCES or EISDIR; that user skill is skipped and the rest are still listed */ }
        }
      }
    } catch { /* expected: readdirSync of ~/.memda/skills — EACCES or ENOTDIR; user skills are absent from the listing and existsSync already excluded a missing dir */ }
  }

  return skills;
}

// ── Main API ────────────────────────────────────────────────────────

/**
 * Scan all AI tools and return their capabilities.
 * Each tool's skills are returned in a separate array for the UI to group.
 */
function suggestSkillsFromClaudeCode() {
  const mcpServers = readMcpConfig();

  // Scan all tools
  const claudeSkills = readClaudeSkills();
  const codexSkills = readCodexSkills();
  const geminiSkills = readGeminiSkills();
  const cursorSkills = readCursorSkills();
  const memdaSkills = readMemdaSkills();

  // Deduplicate within each tool's skills
  function dedup(arr) {
    const seen = new Map();
    for (const s of arr) seen.set(s.name, s);
    return Array.from(seen.values());
  }

  // MCP-based suggestions
  const suggestions = [];
  for (const mcp of mcpServers) {
    if (/slack/i.test(mcp.name)) {
      suggestions.push({ name: 'search-slack-messages', description: `Fetch recent Slack messages using ${mcp.name} MCP server`, source: 'mcp', mcp_server: mcp.name });
    }
    // Plugin-registered suggestions (packages/shared/plugin-host api.skills.addMcpSuggestion).
    for (const sug of require('@memda/shared/plugin-host').listMcpSuggestions()) if (sug.serverPattern.test(mcp.name)) suggestions.push({ name: sug.name, description: sug.description.replace(/\{server\}/g, mcp.name), source: 'mcp', mcp_server: mcp.name });
    if (/github/i.test(mcp.name)) {
      suggestions.push({ name: 'fetch-github-activity', description: `Fetch GitHub PRs, commits, and reviews via ${mcp.name}`, source: 'mcp', mcp_server: mcp.name });
    }
  }

  return {
    mcpServers,
    claudeSkills: dedup(claudeSkills),
    codexSkills: dedup(codexSkills),
    geminiSkills: dedup(geminiSkills),
    cursorSkills: dedup(cursorSkills),
    memdaSkills: dedup(memdaSkills),
    suggestions,
  };
}

// One skill's worth of the sync body, wrapped in a single small
// transaction (the existing-row SELECT plus its UPDATE-or-INSERT). better-sqlite3
// nests transactions as savepoints, and brain.insertMemory already detects
// `db.inTransaction` and skips re-wrapping itself, so calling it from inside this
// transaction is safe. Returns 1 if a row was written, 0 otherwise. Never throws
// (mirrors the previous per-skill try/catch — one bad skill must not sink the
// whole sync).
async function _syncOneSkillReference(brain, crypto, skill) {
  if (!skill.name || !skill.description) return 0;
  const sourceId = `skill_ref:${skill.tool}:${skill.name}`;
  const content = `${skill.name} — ${skill.description}`;
  const contentHash = skill.path ? crypto.createHash('sha256').update(
    fs.existsSync(skill.path) ? fs.readFileSync(skill.path, 'utf8') : content
  ).digest('hex') : null;
  const metadata = JSON.stringify({
    tool: skill.tool, name: skill.name, description: skill.description,
    source_path: skill.path || null, content_hash: contentHash, source_type: skill.source,
  });

  try {
    // The SELECT dedupe + UPDATE-or-INSERT used to be one local
    // `db.transaction()` (see the note this replaced) — now it's one call into
    // loops/brain-custom-writes.js's syncSkillReference, which wraps the SAME
    // body atomically, whichever process ends up running it (direct or owner-routed).
    const result = await brainWrite('syncSkillReference', { sourceId, content, metadata });
    if (!result.changed) return 0;
    if (result.updatedId && typeof brain.mirrorMemoryToShadow === 'function') {
      brain.mirrorMemoryToShadow(result.updatedId);
    }
    return 1;
  } catch {
    return 0;
  }
}

/**
 * Sync all discovered external skills as skill_reference memories in the brain.
 * This enables the Learn+Reference system — Memda knows about all external skills
 * and can recommend them contextually in chat.
 *
 * Sliced by default — yields (setImmediate, via
 * lib/cooperative-slice.js) between skills instead of running the whole discovery
 * + write loop synchronously on whichever thread calls it. On a large skills
 * directory this previously made boot take ~3min (see the index-eligibility note
 * below) and, on the API path (api-memda.js), ran unchunked on the main thread
 * behind a single setImmediate — deferring the START of the loop, not slicing it.
 * `sliced: false` is kept only for callers that genuinely need the old
 * run-to-completion behavior (e.g. one-off scripts/tests); the return shape is
 * unchanged either way. `yieldFn` is test-only instrumentation (defaults to
 * cooperative-slice's own setImmediate yield) — no production caller passes it.
 */
async function syncSkillReferences({ sliced = true, yieldFn } = {}) {
  let brain;
  try { brain = require('../lib/brain-events').getBrainCapabilities(); brain.getDb(); } catch { return { synced: 0, total: 0 }; }

  const allSkills = [
    ...readClaudeSkills().map(s => ({ ...s, tool: 'claude' })),
    ...readCodexSkills().map(s => ({ ...s, tool: 'codex' })),
    ...readGeminiSkills().map(s => ({ ...s, tool: 'gemini' })),
    ...readCursorSkills().map(s => ({ ...s, tool: 'cursor' })),
    ...readMemdaSkills().map(s => ({ ...s, tool: 'memda' })),
  ];

  const crypto = require('crypto');
  let synced = 0;

  if (sliced) {
    const { runSliced } = require('../lib/cooperative-slice');
    let idx = 0;
    await runSliced({ sliceBudgetMs: 200, maxSlices: Math.max(1, allSkills.length), yieldFn }, async () => {
      if (idx >= allSkills.length) return { done: true, processed: 0 };
      const skill = allSkills[idx];
      idx += 1;
      const changed = await _syncOneSkillReference(brain, crypto, skill);
      synced += changed;
      return { done: idx >= allSkills.length, processed: changed };
    });
  } else {
    for (const skill of allSkills) {
      synced += await _syncOneSkillReference(brain, crypto, skill);
    }
  }

  // Remove stale references (skills that no longer exist). skill_reference is host-local, so these deletes are not captured.
  try {
    const allIds = new Set(allSkills.filter(s => s.name && s.description).map(s => `skill_ref:${s.tool}:${s.name}`));
    const existing = brain.getDb().prepare(
      "SELECT id, source_id FROM memories WHERE source = 'skill_reference'"
    ).all();
    for (const row of existing) {
      if (!allIds.has(row.source_id)) {
        await brainWrite('deleteMemory', row.id); // cascades to memory_index + embeddings (no orphan leak)
      }
    }
  } catch (err) { console.warn('[claude-code-reader] stale skill_reference cleanup failed: ' + (err?.message || err)); }

  return { synced, total: allSkills.length };
}

/**
 * Check for updates to imported skills. Returns list of skills with available updates.
 */
async function checkImportedSkillUpdates() {
  let brain;
  try { brain = require('../lib/brain-events').getBrainCapabilities(); brain.getDb(); } catch { return []; }

  const crypto = require('crypto');
  const importedSkills = brain.getDb().prepare(
    "SELECT * FROM skills WHERE import_source_path IS NOT NULL"
  ).all();

  const updates = [];
  for (const skill of importedSkills) {
    if (!skill.import_source_path || !fs.existsSync(skill.import_source_path)) continue;
    try {
      const currentContent = fs.readFileSync(skill.import_source_path, 'utf8');
      const currentHash = crypto.createHash('sha256').update(currentContent).digest('hex');
      if (currentHash !== skill.import_content_hash) {
        if (!skill.import_customized) {
          // Auto-update
          await brainWrite('updateSkill', skill.id, {
            prompt_template: currentContent,
            import_content_hash: currentHash,
            import_updated_at: new Date().toISOString(),
            import_update_available: 0,
          });
          updates.push({ id: skill.id, name: skill.name, action: 'updated' });
        } else {
          // Mark update available
          await brainWrite('updateSkill', skill.id, { import_update_available: 1 });
          updates.push({ id: skill.id, name: skill.name, action: 'update_available' });
        }
      }
    } catch (err) { console.warn(`[claude-code-reader] import-update check for "${skill.name}" failed: ${err?.message || err}`); }
  }
  return updates;
}

module.exports = { readMcpConfig, readClaudeSkills, claudeSkillsDir, suggestSkillsFromClaudeCode, syncSkillReferences, checkImportedSkillUpdates };
