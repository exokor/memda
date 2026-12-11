#!/usr/bin/env node
'use strict';

// Owner-location text ratchet — the "owner is at the hub" guess fence and the authority-column fence
//
// ONE config (lint/owner-location-text.config.json) carries a `rules` array; each rule names its own
// roots + literal phrases and is ratcheted at a CEILING OF ZERO. No file under the fence's
// roots may carry the four hub-guess phrases again, and nothing outside the authority fence's allow-list may
// reference the two claimed authority columns.
//
// There is no separate baseline FILE: a legitimate occurrence is named in the rule's `allowFiles`
// with a one-line reason, so permitting one is itself a reviewed diff.
//
// Matching is a case-INSENSITIVE plain-substring scan of the raw bytes, so a respelling that only
// changes case still trips it. It is deliberately dumb: the phrases are literal, and a smarter
// matcher would be evadable in exactly the way a tool-description test is the real backstop
// for. A comment line trips it too, on purpose — the rewrites were themselves comments and tool text.
//
// Usage:
//   node bin/owner-location-text-lint.js --config lint/owner-location-text.config.json [--report]
// Exit 0 clean, 1 on a failure, 2 on a bad invocation/config.

const fs = require('node:fs');
const path = require('node:path');

// Directory NAMES skipped at any depth. `docs` (prose), the test tiers
// and `lint` (this config's own home) are not code the ratchet fences; `vendor`/`node_modules` are
// third-party bytes.
const DEFAULT_SKIP_DIRS = [
  '.git', '.claude', '.agents', '.worktrees', 'node_modules', 'vendor', 'docs', 'lint',
  'tests', 'tests-integration', 'tests-e2e', 'test',
];
const DEFAULT_EXTENSIONS = ['.js', '.mjs', '.cjs', '.json', '.html', '.md'];

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: owner-location-text-lint.js --config <path> [--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  // `projectRoot` is resolved from the config's own directory; the default `..` keeps a config beside
  // its project, while these rules reach across projects (packages/agent/ and packages/installer/ under one repo root).
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  if (!Array.isArray(config.rules) || config.rules.length === 0) {
    throw new Error(`no rules in ${configPath}`);
  }
  for (const rule of config.rules) {
    if (!rule || typeof rule.id !== 'string' || !rule.id) throw new Error(`a rule in ${configPath} has no id`);
    if (!Array.isArray(rule.roots) || rule.roots.length === 0) throw new Error(`rule ${rule.id} has no roots`);
    if (!Array.isArray(rule.phrases) || rule.phrases.length === 0) throw new Error(`rule ${rule.id} has no phrases`);
  }
  return { config, configPath, projectRoot };
}

// A vanished entry (a test's transient dir removed between readdir and stat) is skipped, never fatal —
// the same tolerance tools/flag-lint.js carries for a lint running beside tests.
function isVanished(error) {
  return error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function walk(root, skipDirs, extensions, files = []) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (isVanished(error)) return files;
    throw error; // REPORT: an unreadable root is a lint failure, not a silent pass
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      walk(full, skipDirs, extensions, files);
    } else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) {
      files.push(full);
    }
  }
  return files;
}

/** Every phrase (case-insensitive substring) on every line of `text`, as {line, phrase}. */
function occurrencesIn(text, phrases) {
  const lines = String(text).split('\n');
  const lowered = phrases.map((phrase) => ({ phrase, needle: String(phrase).toLowerCase() }));
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].toLowerCase();
    for (const { phrase, needle } of lowered) {
      if (line.includes(needle)) out.push({ line: index + 1, phrase });
    }
  }
  return out;
}

function normalizeRel(value) {
  return String(value).replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * The occurrences of `rule` in the tree under `projectRoot`, minus each `allowFiles` row's own
 * phrases (a row with no `phrases` allows every phrase in that file). Returns {file, line, phrase}
 * sorted by file then line.
 */
function scanRule(rule, projectRoot) {
  const skipDirs = new Set([...DEFAULT_SKIP_DIRS, ...(rule.skipDirs || [])]);
  const extensions = new Set((rule.extensions || DEFAULT_EXTENSIONS).map((ext) => String(ext).toLowerCase()));
  const allowed = new Map();
  for (const row of rule.allowFiles || []) {
    if (!row || !row.file) continue;
    const only = Array.isArray(row.phrases) && row.phrases.length
      ? row.phrases.map((phrase) => String(phrase).toLowerCase())
      : null;
    allowed.set(normalizeRel(row.file), only);
  }
  const hits = [];
  for (const rootPattern of rule.roots) {
    for (const file of walk(path.join(projectRoot, String(rootPattern)), skipDirs, extensions)) {
      const rel = normalizeRel(path.relative(projectRoot, file));
      const only = allowed.has(rel) ? allowed.get(rel) : undefined;
      for (const occ of occurrencesIn(fs.readFileSync(file, 'utf8'), rule.phrases)) {
        if (allowed.has(rel) && (only === null || only.includes(occ.phrase.toLowerCase()))) continue;
        hits.push({ file: rel, line: occ.line, phrase: occ.phrase });
      }
    }
  }
  return hits.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
}

/**
 * The whole lint, minus process wiring: `args` are the CLI arguments and every byte of output goes to
 * `io.stdout`/`io.stderr` (defaulting to the real streams). Returns the exit status — 0 clean, 1 on an
 * occurrence over the rule's ceiling — and THROWS on a bad invocation or an unusable config, which
 * `main()` turns into status 2. The same entry point main() calls, so a test asserting a status here
 * asserts the status the commit gate sees.
 */
function run(args, io) {
  const write = io && typeof io.stdout === 'function' ? io.stdout : (text) => process.stdout.write(text);
  const writeErr = io && typeof io.stderr === 'function' ? io.stderr : (text) => process.stderr.write(text);
  const { config, configPath, projectRoot } = loadConfig(args);
  const report = args.includes('--report');
  const failures = [];
  let total = 0;
  for (const rule of config.rules) {
    const hits = scanRule(rule, projectRoot);
    total += hits.length;
    if (report) {
      write(`[owner-location-text-lint] rule ${rule.id}: ${hits.length} occurrence(s)\n`);
      for (const hit of hits) write(`  ${hit.file}:${hit.line}: ${JSON.stringify(hit.phrase)}\n`);
      continue;
    }
    const ceiling = Number.isInteger(rule.ceiling) ? rule.ceiling : 0;
    if (hits.length > ceiling) {
      failures.push({ rule, hits, ceiling });
    }
  }
  if (report) {
    write(`[owner-location-text-lint] total ${total} occurrence(s) across ${config.rules.length} rule(s)\n`);
    return 0;
  }
  if (failures.length) {
    const lines = failures.map(({ rule, hits, ceiling }) =>
      `${rule.id}: ${hits.length} > ceiling ${ceiling}\n` +
      hits.map((hit) => `    - ${hit.file}:${hit.line}: ${JSON.stringify(hit.phrase)}`).join('\n'));
    writeErr(`[owner-location-text-lint] failed (${path.relative(process.cwd(), configPath)})\n  ${lines.join('\n  ')}\n`);
    return 1;
  }
  write(`[owner-location-text-lint] ok (${config.rules.length} rule(s), 0 occurrences)\n`);
  return 0;
}

function main() {
  try {
    const status = run(process.argv.slice(2));
    if (status) process.exitCode = status;
  } catch (error) {
    process.stderr.write(`[owner-location-text-lint] ${error.message}\n`);
    process.exitCode = 2;
  }
}

if (require.main === module) main();

module.exports = { run, loadConfig, occurrencesIn, scanRule, walk, DEFAULT_SKIP_DIRS, DEFAULT_EXTENSIONS };
