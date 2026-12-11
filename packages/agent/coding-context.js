'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const { resolveVerificationLadder } = require('./coding/verification-ladder');
const { InstructionService } = require('./coding/instruction-service');

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.next', 'dist', 'build', '.superpowers', '__pycache__',
]);

const MAX_FILE_CONTENT = 50 * 1024; // 50KB

/**
 * Returns file tree as newline-separated relative paths.
 * Directories have trailing `/`. Excludes ignored dirs and dotfiles.
 */
async function getFileTree(cwd, maxDepth = 5) {
  const lines = [];

  async function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Sort for deterministic output
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const name = entry.name;
      // Skip dotfiles and ignored dirs
      if (name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(name)) continue;
        const rel = path.relative(cwd, path.join(dir, name)) + '/';
        lines.push(rel);
        await walk(path.join(dir, name), depth + 1);
      } else {
        const rel = path.relative(cwd, path.join(dir, name));
        lines.push(rel);
      }
    }
  }

  await walk(cwd, 1);
  return lines.join('\n');
}

/**
 * Reads CLAUDE.md from project dir. Returns content or empty string.
 */
async function readClaudeMd(cwd) {
  try {
    return await fsp.readFile(path.join(cwd, 'CLAUDE.md'), 'utf8');
  } catch {
    return '';
  }
}

/**
 * Runs `git log --oneline -N`. Returns string or empty.
 */
async function getGitLog(cwd, count = 20) {
  try {
    const { stdout } = await execFileAsync('git', ['log', '--oneline', `-${count}`], { cwd });
    return stdout.trim();
  } catch {
    return '';
  }
}

/**
 * Picks candidate "changed files" to seed the verification ladder
 * (coding/verification-ladder.js) when the caller hasn't told us what's
 * actually changed yet (we're still at planning time, before any edit).
 * Prefers the real working-tree diff, falls back to files touched by
 * recent commits, and only falls back to `root` itself (bare directory
 * lookup, matching the old root-only detectTestCommand behavior) when
 * neither git signal is available (e.g. non-git cwd).
 */
function candidateChangedFiles(snapshot, root) {
  const fromStatus = [];
  if (snapshot && snapshot.gitStatus) {
    for (const line of snapshot.gitStatus.split('\n')) {
      if (!line) continue;
      // `git status --short` porcelain: "XY path" or "XY old -> new" for renames.
      const rest = line.slice(3);
      const arrowIndex = rest.indexOf(' -> ');
      fromStatus.push(arrowIndex === -1 ? rest : rest.slice(arrowIndex + 4));
    }
  }
  if (fromStatus.length > 0) return fromStatus;
  if (snapshot && Array.isArray(snapshot.recentlyChanged) && snapshot.recentlyChanged.length > 0) {
    return snapshot.recentlyChanged;
  }
  return [root];
}

/**
 * Resolves the verification ladder for `cwd`, using `snapshot` to
 * seed candidate changed files. Pure resolution — never executes anything
 * (see coding/verification-ladder.js's own guarantee, which this
 * function relies on rather than duplicates).
 */
function resolveLadderForContext(cwd, snapshot) {
  try {
    return resolveVerificationLadder({
      root: cwd,
      changedFiles: candidateChangedFiles(snapshot, cwd),
      instructionService: new InstructionService({ logger: null }),
      config: {},
    });
  } catch {
    return { rungs: [], resolvedFrom: 'none', packageRoots: [] };
  }
}

/**
 * Derives a single self-contained shell command from the ladder's highest
 * runnable rung (declared, else inferred — environment and
 * user rungs are never auto-run). Returns null when nothing resolved.
 */
function deriveTestCommand(ladder, root) {
  const rungs = (ladder && Array.isArray(ladder.rungs)) ? ladder.rungs : [];
  const rung = rungs.find((r) => r.rung === 'R0') || rungs.find((r) => r.rung === 'R1');
  if (!rung) return null;
  if (rung.cwd && rung.cwd !== root && !/^\s*cd\s+/.test(rung.command)) {
    const rel = path.relative(root, rung.cwd);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return `cd ${rel} && ${rung.command}`;
    }
  }
  return rung.command;
}

/**
 * Splits request into keywords, scores files by keyword matches in filename,
 * reads top matches. Returns { filename: content } map.
 */
async function findRelevantFiles(cwd, request, maxFiles = 10, existingTree = null) {
  const keywords = request
    .toLowerCase()
    .split(/[\s,.\-_/]+/)
    .filter(w => w.length > 2);

  if (keywords.length === 0) return {};

  // Reuse existing tree if provided, otherwise fetch
  const tree = existingTree || await getFileTree(cwd);
  const files = tree.split('\n').filter(f => f && !f.endsWith('/'));

  // Score each file
  const scored = files.map(f => {
    const lower = f.toLowerCase();
    let score = 0;
    for (const kw of keywords) {
      if (lower.includes(kw)) score++;
    }
    return { file: f, score };
  });

  // Filter and sort
  const matches = scored
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxFiles);

  const result = {};
  for (const { file } of matches) {
    try {
      let content = await fsp.readFile(path.join(cwd, file), 'utf8');
      if (content.length > MAX_FILE_CONTENT) {
        content = content.slice(0, MAX_FILE_CONTENT);
      }
      result[file] = content;
    } catch {
      // skip unreadable files
    }
  }
  return result;
}

/**
 * Search the brain knowledge base for context relevant to the request: brain.searchKnowledge
 * (FTS + vectors), limited to the categories a coding session can use. Async.
 */
async function searchBrain(brain, request, limit = 10) {
  if (!brain || typeof brain.searchKnowledge !== 'function') return [];
  try {
    const found = await brain.searchKnowledge({ query: request, categories: ['technical', 'preference', 'decision'], limit });
    try {
      if (found.length) await require('./loops/brain-write').brainWrite('recordKnowledgeRecall', found.map((k) => k.id), { surface: 'coding' });
    } catch (err) { console.warn('[coding-context] knowledge recall not recorded:', err.message); } // REPORT: the facts are still used
    return found;
  } catch (err) {
    console.warn('[coding-context] knowledge search failed:', err.message); // REPORT: the session starts without brain facts
    return [];
  }
}

/**
 * If mcpClient provided, list tools, find search-type tools, call up to 3.
 * Return [{ tool, result }]. Otherwise return [].
 */
async function queryMcp(mcpClient, request) {
  if (!mcpClient || typeof mcpClient.listTools !== 'function') return [];
  try {
    const tools = await mcpClient.listTools();
    const searchTools = tools.filter(t => {
      const name = (t.name || '').toLowerCase();
      const desc = (t.description || '').toLowerCase();
      return name.includes('search') || name.includes('query') || name.includes('find')
        || desc.includes('search') || desc.includes('query') || desc.includes('find');
    });

    const selected = searchTools.slice(0, 3);
    const settled = await Promise.allSettled(
      selected.map(tool =>
        callMcpSearchTool(mcpClient, tool, request)
          .then(result => ({ tool: tool.name, result }))
      )
    );
    return settled
      .filter(s => s.status === 'fulfilled')
      .map(s => s.value);
  } catch {
    return [];
  }
}

function callMcpSearchTool(mcpClient, tool, request) {
  const args = { query: request };
  if (tool.server) return mcpClient.callTool(tool.server, tool.name, args);
  return mcpClient.callTool(tool.name, args);
}

// ─── Git-Aware File Tree Snapshots ──────────────────────────────
// Inspired by OpenCode's project snapshot system.
// Uses git ls-files (respects .gitignore), git status, git log --name-only.
// Cached per cwd with 5-minute TTL.

const _snapshotCache = new Map(); // cwd -> { snapshot, timestamp }
const SNAPSHOT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const SNAPSHOT_CACHE_MAX_ENTRIES = 64;
const _snapshotCacheMetrics = { hits: 0, misses: 0, evictions: 0 };

function setSnapshotCache(cwd, snapshot) {
  if (_snapshotCache.has(cwd)) _snapshotCache.delete(cwd);
  _snapshotCache.set(cwd, { snapshot, timestamp: Date.now() });
  while (_snapshotCache.size > SNAPSHOT_CACHE_MAX_ENTRIES) {
    _snapshotCache.delete(_snapshotCache.keys().next().value);
    _snapshotCacheMetrics.evictions++;
  }
}

/**
 * Returns a git-aware project snapshot for the given cwd.
 * Cached per cwd. Call invalidateSnapshot(cwd) after file mutations.
 */
async function getProjectSnapshot(cwd) {
  const cached = _snapshotCache.get(cwd);
  if (cached && (Date.now() - cached.timestamp) < SNAPSHOT_TTL_MS) {
    _snapshotCache.delete(cwd);
    _snapshotCache.set(cwd, cached);
    _snapshotCacheMetrics.hits++;
    return cached.snapshot;
  }
  if (cached) _snapshotCache.delete(cwd);
  _snapshotCacheMetrics.misses++;

  let trackedFiles = [];
  let gitStatus = '';
  let recentlyChanged = [];

  // 1. Git-tracked files (respects .gitignore automatically)
  try {
    const { stdout } = await execFileAsync('git', ['ls-files'], { cwd, maxBuffer: 2 * 1024 * 1024 });
    trackedFiles = stdout.trim().split('\n').filter(Boolean);
  } catch {
    // Not a git repo or git not available — fall back to getFileTree
    const tree = await getFileTree(cwd);
    const snapshot = {
      tree,
      fileCount: tree.split('\n').filter(f => f && !f.endsWith('/')).length,
      recentlyChanged: [],
      gitStatus: '',
    };
    setSnapshotCache(cwd, snapshot);
    return snapshot;
  }

  // 2. Working tree status (modified/added/deleted)
  try {
    const { stdout } = await execFileAsync('git', ['status', '--short'], { cwd });
    gitStatus = stdout.trim();
  } catch { /* ignore */ }

  // 3. Recently changed files (last 5 commits)
  try {
    const { stdout } = await execFileAsync('git', ['log', '--name-only', '--pretty=format:', '-5'], { cwd });
    const seen = new Set();
    recentlyChanged = stdout.trim().split('\n').filter(f => {
      if (!f || seen.has(f)) return false;
      seen.add(f);
      return true;
    });
  } catch { /* ignore */ }

  // 4. Build formatted tree string
  // Group files by directory for readable output
  const dirs = new Map(); // dir -> [filename, ...]
  for (const file of trackedFiles) {
    const dir = path.dirname(file);
    if (!dirs.has(dir)) dirs.set(dir, []);
    dirs.get(dir).push(path.basename(file));
  }

  const treeLines = [];
  const sortedDirs = [...dirs.keys()].sort();
  for (const dir of sortedDirs) {
    if (dir !== '.') treeLines.push(`${dir}/`);
    for (const file of dirs.get(dir).sort()) {
      treeLines.push(dir === '.' ? file : `${dir}/${file}`);
    }
  }

  const snapshot = {
    tree: treeLines.join('\n'),
    fileCount: trackedFiles.length,
    recentlyChanged,
    gitStatus,
  };

  setSnapshotCache(cwd, snapshot);
  return snapshot;
}

/**
 * Invalidate the cached snapshot for a cwd.
 * Call after write_file, edit_file, or apply_patch creates/deletes files.
 */
function invalidateSnapshot(cwd) {
  _snapshotCache.delete(cwd);
}

require('./lib/memory-inventory').registerCache('coding.context-snapshots', {
  owner: 'coding-context',
  maxBytes: SNAPSHOT_CACHE_MAX_ENTRIES * 2 * 1024 * 1024,
  pressurePolicy: 'clear',
  getStats: () => ({
    entries: _snapshotCache.size,
    currentBytes: require('./lib/memory-inventory').estimateBytes(_snapshotCache),
    ..._snapshotCacheMetrics,
  }),
  clear: () => _snapshotCache.clear(),
});

/**
 * Calls all context-gathering functions in parallel.
 * Returns combined context object.
 */
async function assembleContext(request, cwd, { brain, mcpClient } = {}) {
  // Use git-aware snapshot instead of basic file tree
  const [snapshot, claudeMd, gitLog, brainMemories, mcpResults] =
    await Promise.all([
      getProjectSnapshot(cwd),
      readClaudeMd(cwd),
      getGitLog(cwd),
      Promise.resolve(searchBrain(brain, request)),
      queryMcp(mcpClient, request),
    ]);

  const verificationLadder = resolveLadderForContext(cwd, snapshot);
  const testCommand = deriveTestCommand(verificationLadder, cwd);

  const relevantFiles = await findRelevantFiles(cwd, request, 10, snapshot.tree);

  return {
    fileTree: snapshot.tree,
    claudeMd,
    gitLog,
    testCommand,
    verificationLadder,
    relevantFiles,
    brainMemories,
    mcpResults,
    snapshot, // pass full snapshot for callers that need it
  };
}

// ── Instruction Auto-Loading ──
// Ported from OpenCode's instruction.ts (packages/opencode/src/session/instruction.ts).
// Walks up from a file path, finding all CLAUDE.md and AGENTS.md files.
// Returns nearest first. Stops at projectRoot.

const INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md'];

/**
 * Walk up from filePath to projectRoot, finding CLAUDE.md and AGENTS.md files.
 * Returns array of { path, content } objects, nearest first.
 *
 * @param {string} filePath - Absolute path to the file being read
 * @param {string} projectRoot - Absolute path to the project root (stop boundary)
 * @returns {Array<{ path: string, content: string }>}
 */
function discoverInstructions(filePath, projectRoot) {
  const { InstructionService } = require('./coding/instruction-service');
  return new InstructionService({ instructionFiles: INSTRUCTION_FILES })
    .discoverForFile(filePath, projectRoot, { dedupe: false })
    .instructions;
}

module.exports = {
  getFileTree,
  readClaudeMd,
  getGitLog,
  findRelevantFiles,
  searchBrain,
  queryMcp,
  assembleContext,
  getProjectSnapshot,
  invalidateSnapshot,
  discoverInstructions,
};
