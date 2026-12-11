#!/usr/bin/env node
'use strict';

// CTM is the only code that reads coding-agent
// transcript roots. After comment and string masking (the same helpers
// tools/ddl-outside-runner-lint.js uses), no production file under packages/agent/ outside the allowlist
// may contain a transcript-root literal. Tests are not scanned.
//
// The trainer's own transcript harvester moved out of core into a personal plugin. It
// still parses transcript files, so it is still scanned — but core names no plugin: a plugin
// declares its own scan roots and allowlist entries in plugins/<name>/lint-allowlists.json,
// read against the repo root (the parent of the --root tree) and prefixed with `plugins/<name>/`
// so findings and entries stay repo-relative. A tree without those directories (a --root
// fixture, or a split checkout) simply scans nothing extra.
//
//   node scripts/check-single-transcript-ingestor.js [--root <dir>] [--allowlist-file <json>]
//
// --root points at a memda-shaped tree (tests use a temp copy). --allowlist-file replaces the
// built-in allowlist with a JSON array of root-relative paths (a trailing "/" names a directory);
// entries are matched against the memda tree first, then against the repo root, so plugin
// paths stay expressible in the same list. Plugin-declared entries are merged into the built-in
// list only; an explicit allowlist replaces it as before.

const fs = require('node:fs');
const path = require('node:path');
const { stripComments } = require('../../../tools/lib/lint-mask');
const { findLiteralSpans } = require('../../../tools/ddl-outside-runner-lint');
const { resolveRepoRoot } = require('@memda/shared/repo-root');

// The repo root (where plugins/ lives) sits as far above a project tree as it sits above this
// script's own project: one level beside a top-level project, two beside packages/<name>.
const PROJECT_TO_REPO = path.relative(path.join(__dirname, '..'), resolveRepoRoot(__dirname));

// Files that legitimately name a transcript root today and do not write the brain.
const PERMANENT_ALLOWLIST = Object.freeze([
  'agent-runners/codex.js',
  'coding/codex-child-env.js',
  'coding/failure-kinds.js',
  // The transcript readers moved to their canonical runtime modules. The
  // legacy eval/<name>.js paths are now compatibility forwarders with no
  // transcript-root literals of their own, so they no longer need an exemption.
  'runtime/evaluation/cc-replay.js',
  'runtime/evaluation/harvester.js',
  'runtime/evaluation/session-transcripts.js',
  'llm/codex-cli.js',
  'skills/skill-loader.js',
  'sources/',
  // Beyond the nine: the lint's own literal tables, and readers of ~/.claude or ~/.codex
  // CONFIGURATION (settings, CLAUDE.md, MCP config, credentials, plugin skills). None parse a
  // transcript root and none write conversation rows to the brain.
  'scripts/check-single-transcript-ingestor.js',
  'bin/mcp-plugin-probe.js',
  'coding/instruction-service.js',
  'lib/credential-snapshot.js',
  'lib/mcp-gateway-migrate/parts/01-is-gateway.js',
  'lib/mcp-gateway-migrate/parts/02-settle-acquired.js',
  'lib/mcp-integration/init/01.js',
  'lib/mcp-integration/parts/01-functions.js',
  'llm/provider-detector/parts/01-detect-from.js',
  'skills/claude-code-reader.js',
  'skills/mcp-client.js',
  'skills/slack-ingest.js',
  'tools/slack-mcp.js',
  // Memory-file adapters read only the agents' memory directories (Markdown notes),
  // never a transcript root, and write memories, not conversation rows.
  'adapters/claude-memory.js',
  'adapters/codex-memory.js',
]);

// Files whose mere existence fails the lint: the Memda transcript parsers that were deleted.
const FORBIDDEN_EXISTING_FILES = Object.freeze([
  'adapters/ctm.js',
  'adapters/ctm.plugin.json',
  'memory/idle-session-ingest.js',
]);

const PLUGIN_ALLOWLIST_FILE = 'lint-allowlists.json';
const PLUGIN_LINT_KEY = 'single-transcript-ingestor';

// Root markers name a transcript root on their own. The bare path segments 'projects' and
// 'sessions' are also table, column and route names all over the tree, so they count only in a
// file that also names a root marker (path.join(home, '.claude', 'projects') is caught by the
// '.claude' literal and its sibling segment is then reported too).
const ROOT_MARKER_LITERALS = new Set(['.claude', '.codex', '.claude/projects', '.codex/sessions', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']);
const SEGMENT_LITERALS = new Set(['projects', 'sessions']);
const SUBSTRING_LITERALS = ['.claude/projects', '.codex/sessions', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'];
const IDENTIFIER_LITERALS = /\b(?:CLAUDE_CONFIG_DIR|CODEX_HOME)\b/g;

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.worktrees', 'tests', 'tests-integration', 'tests-e2e',
  'docs', 'lint', 'coverage', 'dist', 'data', 'tmp',
]);
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function collectFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
        out.push(toPosix(path.relative(root, full)));
      }
    }
  };
  walk(root);
  return out.sort();
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

// Returns [{ line, literal }] for every transcript-root literal in comment-stripped source.
function findTranscriptRootLiterals(source) {
  const stripped = stripComments(String(source || ''));
  const hits = [];
  const segments = [];
  const spans = findLiteralSpans(stripped);
  const inSpan = new Array(stripped.length).fill(false);
  for (const [start, end] of spans) {
    for (let i = start; i < end; i += 1) inSpan[i] = true;
    const body = stripped.slice(start, end);
    const exact = ROOT_MARKER_LITERALS.has(body.trim());
    const substring = SUBSTRING_LITERALS.find((needle) => body.includes(needle));
    if (exact || substring) hits.push({ line: lineOf(stripped, start), literal: exact ? body.trim() : substring });
    else if (SEGMENT_LITERALS.has(body.trim())) segments.push({ line: lineOf(stripped, start), literal: body.trim() });
  }
  IDENTIFIER_LITERALS.lastIndex = 0;
  let match;
  while ((match = IDENTIFIER_LITERALS.exec(stripped))) {
    if (!inSpan[match.index]) hits.push({ line: lineOf(stripped, match.index), literal: match[0] });
  }
  if (hits.length) hits.push(...segments);
  return hits.sort((a, b) => a.line - b.line);
}

function isAllowed(file, allowlist) {
  return allowlist.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));
}

// Reads what the plugins under `repoRoot` declare for this linter and prefixes every path with
// `plugins/<name>/`, so a plugin keeps its exemption without core naming it.
//   { scanRoots: [{ dir, prefix }], allow: string[], problems: string[] }
function discoverPlugins(repoRoot) {
  const found = { scanRoots: [], allow: [], problems: [] };
  const pluginsDir = path.join(repoRoot, 'plugins');
  if (!fs.existsSync(pluginsDir)) return found;
  for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const rel = `plugins/${entry.name}/${PLUGIN_ALLOWLIST_FILE}`;
    const file = path.join(pluginsDir, entry.name, PLUGIN_ALLOWLIST_FILE);
    if (!fs.existsSync(file)) continue;
    const malformed = (why) => found.problems.push(`malformed plugin lint allowlist ${rel}: ${why}`);
    let config;
    try {
      config = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      malformed(`not valid JSON (${err.message})`);
      continue;
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      malformed('must hold an object keyed by linter name');
      continue;
    }
    const section = config[PLUGIN_LINT_KEY];
    if (section === undefined) continue;
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      malformed(`"${PLUGIN_LINT_KEY}" must be an object`);
      continue;
    }
    if (section.scanRoots !== undefined) {
      if (!Array.isArray(section.scanRoots) || section.scanRoots.some((r) => typeof r !== 'string' || !r)) {
        malformed('"scanRoots" must be an array of plugin-relative paths');
      } else {
        for (const scanRoot of section.scanRoots) {
          const rootRel = toPosix(path.join('plugins', entry.name, scanRoot));
          const dir = path.join(repoRoot, rootRel);
          if (fs.existsSync(dir)) found.scanRoots.push({ dir, prefix: `${rootRel}/` });
        }
      }
    }
    if (section.allow !== undefined) {
      if (!Array.isArray(section.allow) || section.allow.some((a) => typeof a !== 'string' || !a)) {
        malformed('"allow" must be an array of plugin-relative paths');
      } else {
        for (const allowed of section.allow) {
          const joined = toPosix(path.join('plugins', entry.name, allowed));
          found.allow.push(allowed.endsWith('/') ? `${joined}/` : joined);
        }
      }
    }
  }
  return found;
}

/** An allowlist entry resolves against the project tree first, then against the repo root. */
function resolveAllowlistEntry(entry, resolved) {
  return [path.join(resolved, entry), path.join(path.resolve(resolved, PROJECT_TO_REPO), entry)]
    .find((candidate) => fs.existsSync(candidate)) || null;
}

function checkSingleTranscriptIngestor({
  root, allowlist, forbiddenFiles = FORBIDDEN_EXISTING_FILES,
} = {}) {
  const resolved = path.resolve(root || path.join(__dirname, '..'));
  const plugins = discoverPlugins(path.resolve(resolved, PROJECT_TO_REPO));
  const problems = [...plugins.problems];
  // An explicit allowlist replaces the built-in one; plugin-declared entries are merged into the
  // built-in list only (their scan roots are always scanned).
  const effective = allowlist === undefined ? [...PERMANENT_ALLOWLIST, ...plugins.allow] : allowlist;
  for (const entry of effective) {
    const target = resolveAllowlistEntry(entry, resolved);
    if (!target) problems.push(`allowlist entry names a file that does not exist: ${entry}`);
    else if (entry.endsWith('/') && !fs.statSync(target).isDirectory()) problems.push(`allowlist directory entry is not a directory: ${entry}`);
  }
  for (const entry of forbiddenFiles) {
    if (fs.existsSync(path.join(resolved, entry))) problems.push(`${entry} must not exist (CTM is the only transcript ingestor)`);
  }
  for (const { dir, prefix } of [{ dir: resolved, prefix: '' }, ...plugins.scanRoots]) {
    for (const relative of collectFiles(dir)) {
      const file = prefix + relative;
      if (isAllowed(file, effective)) continue;
      const hits = findTranscriptRootLiterals(fs.readFileSync(path.join(dir, relative), 'utf8'));
      for (const hit of hits) problems.push(`${file}:${hit.line} transcript-root literal ${JSON.stringify(hit.literal)} outside the single-ingestor allowlist`);
    }
  }
  return { ok: problems.length === 0, problems };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function main(args = process.argv.slice(2)) {
  const allowlistFile = option(args, '--allowlist-file');
  const allowlist = allowlistFile ? JSON.parse(fs.readFileSync(allowlistFile, 'utf8')) : undefined;
  const result = checkSingleTranscriptIngestor({ root: option(args, '--root') || undefined, allowlist });
  if (!result.ok) {
    for (const problem of result.problems) console.error(problem);
    console.error(`single-transcript-ingestor lint failed (${result.problems.length} problem(s))`);
    return 1;
  }
  console.log('single-transcript-ingestor lint ok');
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = {
  PERMANENT_ALLOWLIST,
  FORBIDDEN_EXISTING_FILES,
  findTranscriptRootLiterals,
  discoverPlugins,
  checkSingleTranscriptIngestor,
  main,
};
