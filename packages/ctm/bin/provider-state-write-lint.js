#!/usr/bin/env node
'use strict';

// Provider-state-write ratchet lint.
// Companion to bin/session-access-lint.js — same config/baseline/ratchet conventions.
//
// CTM's title-mirror path (and the codex/claude adapters it calls) must NEVER write
// into the coding agent's own provider state — only read it, and push renames through
// the vendor's public API (Claude Agent SDK renameSession, Codex app-server
// thread/name/set). This lint enforces that boundary mechanically: it flags any write-
// mode filesystem/DB sink call whose argument list also contains a path expression that
// points at a known provider-state location.
//
// Sinks (write-mode only): fs.writeFileSync, fs.writeFile, fs.appendFileSync,
// fs.appendFile, fs.createWriteStream, fs.promises.writeFile, fs.promises.appendFile,
// new Database(...) WITHOUT `readonly: true` in the same call.
//
// Markers (provider-state path fragments): codexHome(, codexStateDbPath(,
// codexSessionsDir(, codexArchivedSessionsDir(, session_index.jsonl, state_5.sqlite,
// .claude/projects.
//
// A "hit" is a sink call whose own argument list (balanced parens from the sink's `(`
// to its matching `)`) contains one of the markers — i.e. the write target itself is
// derived from/points at provider state, not merely "somewhere nearby in the file".
//
// Comments are stripped before scanning (stripComments, NOT maskNonCode — string
// literals must stay intact, since the markers are usually literal path segments like
// 'session_index.jsonl' inside a real call).
//
// --root <dir> overrides the scan root (used by the test to point at a fixture dir
// instead of the shipped tree). --report prints the inventory without failing.
// --update-baseline rewrites the config's embedded baseline DOWNWARD only (or
// bootstraps a missing entry at the current count when it's <= maxNewFileOccurrences) —
// same "no override flag" ratchet contract as the other ratchet lints.

const fs = require('node:fs');
const path = require('node:path');
const { stripComments } = require('../../../tools/lib/lint-mask');

const SOURCE_EXTENSIONS = new Set(['.js']);
const DEFAULT_MAX_NEW_FILE_OCCURRENCES = 0;
const DEFAULT_EXCLUDE_DIRS = new Set(['node_modules', 'public']);
const DEFAULT_EXCLUDE_PREFIX = ['tests'];

const SINK_PATTERNS = [
  /\bfs\.writeFileSync\s*\(/g,
  /\bfs\.writeFile\s*\(/g,
  /\bfs\.appendFileSync\s*\(/g,
  /\bfs\.appendFile\s*\(/g,
  /\bfs\.createWriteStream\s*\(/g,
  /\bfs\.promises\.writeFile\s*\(/g,
  /\bfs\.promises\.appendFile\s*\(/g,
  /\bnew\s+Database\s*\(/g,
];

const MARKER_PATTERNS = [
  /\bcodexHome\s*\(/,
  /\bcodexStateDbPath\s*\(/,
  /\bcodexSessionsDir\s*\(/,
  /\bcodexArchivedSessionsDir\s*\(/,
  /session_index\.jsonl/,
  /state_5\.sqlite/,
  /\.claude\/projects/,
];

const READONLY_TRUE = /readonly\s*:\s*true/;
const NEW_DATABASE_RE = /\bnew\s+Database\s*\(/;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function walk(root, current = root, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    if (DEFAULT_EXCLUDE_DIRS.has(entry.name)) continue;
    if (DEFAULT_EXCLUDE_PREFIX.some((prefix) => entry.name === prefix || entry.name.startsWith(`${prefix}-`))) continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

// Finds the index just past the matching ')' for the '(' at `openIndex` (inclusive of
// nested parens/braces/brackets — a naive count works because string/regex/template
// content was already stripped of comments only, not of bracket-shaped punctuation
// inside strings; this scanner also skips over quoted/template sections itself so a
// stray '(' or ')' inside a string literal never desyncs the balance).
function findMatchingClose(text, openIndex) {
  let depth = 0;
  let index = openIndex;
  let quote = null;
  for (; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === '\\') { index += 1; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return text.length;
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

// Splits the text INSIDE a balanced argument list (i.e. between the sink call's `(`
// and its matching `)`, exclusive of both) into its top-level, comma-separated
// arguments. Quote-aware (a comma inside a string never splits) and nesting-aware (a
// comma inside a nested (), [], or {} — e.g. a `path.join(a, b)` first argument, or an
// options object's own properties — never splits either). This is what lets the lint
// look at ONLY the sink's first argument (the write TARGET) rather than the whole
// call, so a marker string that merely appears in a later argument (a log message, a
// data payload) is correctly ignored (brief: "a path expression containing <marker>",
// i.e. the target path itself, not any argument).
function splitTopLevelArgs(text) {
  const args = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === '\\') { index += 1; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
    if (char === '(' || char === '[' || char === '{') { depth += 1; continue; }
    if (char === ')' || char === ']' || char === '}') { depth -= 1; continue; }
    if (char === ',' && depth === 0) {
      args.push(text.slice(start, index));
      start = index + 1;
    }
  }
  if (start <= text.length) args.push(text.slice(start));
  return args.map((arg) => arg.trim()).filter((arg) => arg.length > 0);
}

// Scans one file's (comment-stripped) source for sink calls whose own FIRST
// argument — the write target's path expression — contains a provider-state marker.
// Returns [{ line, snippet }].
function scanSource(source) {
  const stripped = stripComments(source);
  const hits = [];
  for (const sinkPattern of SINK_PATTERNS) {
    sinkPattern.lastIndex = 0;
    let match;
    while ((match = sinkPattern.exec(stripped))) {
      const openIndex = match.index + match[0].length - 1;
      const closeIndex = findMatchingClose(stripped, openIndex);
      const span = stripped.slice(match.index, closeIndex);
      const isNewDatabase = NEW_DATABASE_RE.test(match[0]);
      // The readonly: true exemption legitimately lives in the SECOND argument (the
      // options object), so it must be checked against the whole call, not just the
      // first argument.
      if (isNewDatabase && READONLY_TRUE.test(span)) continue;
      const innerText = stripped.slice(openIndex + 1, closeIndex - 1);
      const [firstArg = ''] = splitTopLevelArgs(innerText);
      if (MARKER_PATTERNS.some((marker) => marker.test(firstArg))) {
        hits.push({ line: lineOf(stripped, match.index), snippet: span.split('\n')[0].trim().slice(0, 160) });
      }
      sinkPattern.lastIndex = closeIndex;
    }
  }
  return hits;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: provider-state-write-lint.js --config <path> [--root <dir>] [--update-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const rootOption = option(args, '--root');
  const projectRoot = rootOption
    ? path.resolve(rootOption)
    : path.resolve(configDir, config.projectRoot || '..');
  const maxNewFileOccurrences = Number.isFinite(config.maxNewFileOccurrences)
    ? config.maxNewFileOccurrences
    : DEFAULT_MAX_NEW_FILE_OCCURRENCES;
  return { config, configPath, projectRoot, maxNewFileOccurrences };
}

function scanFiles(projectRoot) {
  const results = {};
  const canonicalRoot = fs.realpathSync(projectRoot);
  for (const file of walk(canonicalRoot)) {
    const rel = path.relative(canonicalRoot, file).replace(/\\/g, '/');
    const hits = scanSource(fs.readFileSync(file, 'utf8'));
    if (hits.length) results[rel] = hits;
  }
  return results;
}

function checkViolations({ hitsByFile, baseline, maxNewFileOccurrences }) {
  const failures = [];
  for (const [rel, hits] of Object.entries(hitsByFile).sort(([a], [b]) => a.localeCompare(b))) {
    const ceiling = Object.prototype.hasOwnProperty.call(baseline, rel) ? Number(baseline[rel]) : maxNewFileOccurrences;
    if (hits.length > ceiling) {
      for (const hit of hits) {
        failures.push(`${rel}:${hit.line}: provider-state write sink with a provider-state path marker in its argument list — ${hit.snippet}`);
      }
    }
  }
  return failures;
}

function writeConfig(configPath, config) {
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

function updateBaseline({ hitsByFile, config, configPath, maxNewFileOccurrences }) {
  const nextBaseline = { ...(config.baseline || {}) };
  const growthErrors = [];
  const counts = Object.fromEntries(Object.entries(hitsByFile).map(([rel, hits]) => [rel, hits.length]));
  for (const [rel, count] of Object.entries(counts)) {
    const existing = nextBaseline[rel];
    if (existing === undefined) {
      if (count > maxNewFileOccurrences) nextBaseline[rel] = count;
      continue;
    }
    if (count > existing) {
      growthErrors.push(`${rel}: current ${count} exceeds baseline ${existing}; --update-baseline only lowers entries`);
      continue;
    }
    nextBaseline[rel] = count;
  }
  for (const rel of Object.keys(nextBaseline)) {
    if (!Object.prototype.hasOwnProperty.call(counts, rel)) delete nextBaseline[rel];
  }
  if (growthErrors.length) {
    throw new Error(`baseline update aborted; some entries grew (baseline unchanged):\n  - ${growthErrors.join('\n  - ')}`);
  }
  const nextConfig = { ...config, baseline: nextBaseline };
  writeConfig(configPath, nextConfig);
  return nextBaseline;
}

function report({ hitsByFile, baseline, maxNewFileOccurrences }) {
  process.stdout.write('[provider-state-write-lint] inventory\n');
  process.stdout.write(`  maxNewFileOccurrences: ${maxNewFileOccurrences}\n`);
  const total = Object.values(hitsByFile).reduce((sum, hits) => sum + hits.length, 0);
  process.stdout.write(`  total hits: ${total}\n`);
  for (const [rel, hits] of Object.entries(hitsByFile).sort(([a], [b]) => a.localeCompare(b))) {
    const ceiling = Object.prototype.hasOwnProperty.call(baseline, rel) ? baseline[rel] : '-';
    process.stdout.write(`    ${rel}: ${hits.length} (baseline ${ceiling})\n`);
    for (const hit of hits) process.stdout.write(`      ${rel}:${hit.line}: ${hit.snippet}\n`);
  }
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--report'].filter((mode) => args.includes(mode));
  if (modes.length > 1) {
    throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);
  }
  const { config, configPath, projectRoot, maxNewFileOccurrences } = loadConfig(args);
  const hitsByFile = scanFiles(projectRoot);
  const baseline = config.baseline || {};

  if (args.includes('--report')) {
    report({ hitsByFile, baseline, maxNewFileOccurrences });
    return;
  }

  if (args.includes('--update-baseline')) {
    const next = updateBaseline({ hitsByFile, config, configPath, maxNewFileOccurrences });
    process.stdout.write(`[provider-state-write-lint] wrote baseline into ${path.relative(projectRoot, configPath)} (${Object.keys(next).length} files)\n`);
    return;
  }

  const failures = checkViolations({ hitsByFile, baseline, maxNewFileOccurrences });
  if (failures.length) {
    process.stderr.write(`[provider-state-write-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[provider-state-write-lint] ok (${Object.keys(hitsByFile).length} file(s) with sink calls, 0 provider-state-write violations)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[provider-state-write-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  scanSource,
  scanFiles,
  checkViolations,
  updateBaseline,
};
