#!/usr/bin/env node
'use strict';

// Function-length ratchet lint. Companion to tools/file-size-lint.js (files) and
// tools/silent-catch-lint.js (same --config / --write-baseline / --report CLI shape).
//
// Metric: a function's OWN lines = the lines of [start, end] that are not strictly inside a function
// nested in it (a nested function's first and last lines may share code with the parent, so they count
// for the parent). A closure-heavy factory is therefore measured by the code it holds itself, not by the
// helpers it defines. A4 split-file section wrappers (`function a4Section(srv) { ... }`, see
// docs/contributing/split-files.md) are generated containers and are never measured; the functions
// inside them are. An A4 split ENTRY (a file carrying an `// @a4-link-begin` or `// @a4-moved` marker)
// is measured as its VIRTUAL text -- the whole file split-section.js composes from its sections --
// under the entry's own path, and its section files are not scanned again. The baseline is therefore
// keyed exactly as the unsplit file is, so one baseline serves a tree that carries the entry whole
// (tools, a fresh export) and one that carries it split (the destination); a reported line in an
// entry is a virtual-text line (`node <script-dir>/split-section.js where` maps it to a section).
//
// Rules (config.limit, default 200 own-lines):
//   (a) a function over the limit that is not in the baseline fails (new oversized function).
//   (b) a baselined function whose own-lines grew past its ceiling fails.
//   (c) a baselined function that shrank to <= the limit, shrank below its ceiling, or no longer
//       exists is STALE: reported as "ratchet down: run --write-baseline". Stale entries only warn
//       (exit 0, like the other ratchets whose ceilings stay loose until lowered); --strict-stale
//       makes them fail.
//
// Baseline key: `<file>::<qualified name>` -- the chain of enclosing named functions joined by `>`,
// plus `#<n>` (1-based source order) only when the same file+name occurs more than once. Line
// numbers are never part of a key, so edits elsewhere in the file do not churn the baseline.
//
// Usage:
//   node tools/function-size-lint.js --config lint/function-size.config.json            (check)
//   node tools/function-size-lint.js --config <cfg> --report                            (inventory, top offenders)
//   node tools/function-size-lint.js --config <cfg> --write-baseline [--allow-grow]     (regenerate)
//   node tools/function-size-lint.js --relocate-function '<old-key>=<new-key>' --base <40-char-commit>
//     --baseline <path> [--dry-run] (exact byte-identical move; no config or allowance growth)
// --write-baseline rewrites the whole baseline from the current tree. It refuses (baseline untouched)
// when an existing entry would grow or a new over-limit function would be added, unless --allow-grow
// (needed only for the first bootstrap or an owner-approved regeneration). The baseline is a
// ratchet file: commit it alone.

const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_LIMIT, measureSource } = require('./function-size-measure');
const TAG = '[function-size-lint]';

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function globRegex(glob) {
  let pattern = '';
  for (const char of glob) pattern += char === '*' ? '[^/]*' : char === '?' ? '[^/]' : char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${pattern}$`);
}

// exclude entry forms: `tests` (any path segment), `*.test.js` (basename glob), `packages/x/y` (path prefix)
function isExcluded(rel, excludes) {
  const parts = rel.split('/');
  return excludes.some((raw) => {
    const pattern = String(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (!pattern) return false;
    if (pattern.includes('/')) return rel === pattern || rel.startsWith(`${pattern}/`);
    if (/[*?]/.test(pattern)) return globRegex(pattern).test(parts[parts.length - 1]);
    return parts.includes(pattern);
  });
}

function collectFiles(projectRoot, roots, excludes) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(projectRoot, full).split(path.sep).join('/');
      if (isExcluded(rel, excludes)) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.js')) out.push(rel);
    }
  };
  for (const root of roots) {
    const clean = String(root).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    const full = path.join(projectRoot, clean);
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) walk(full);
  }
  return out;
}

// The A4 split entries among `rels`: entry rel -> its virtual text, plus every section file it
// composes (skipped by the scan). `loadA4State(abs)` is split-section.js's loadState; it is loaded
// only when a file carries a marker, so a tree without A4 splits never needs the codemod.
const A4_MARKER_RE = /^\/\/ @a4-(?:link-begin|moved)\b/m;
function a4Entries(projectRoot, rels, loadA4State) {
  const entryText = new Map();
  const sectionFiles = new Set();
  let load = loadA4State || null;
  for (const rel of rels) {
    const abs = path.join(projectRoot, rel);
    if (!A4_MARKER_RE.test(fs.readFileSync(abs, 'utf8'))) continue;
    load = load || require('./split-section').loadState;
    const state = load(abs);
    if (!state.sections.length) continue;
    entryText.set(rel, state.vText);
    for (const section of state.sections) sectionFiles.add(path.relative(projectRoot, section.file).split(path.sep).join('/'));
  }
  return { entryText, sectionFiles };
}

function scan({ config, projectRoot, loadA4State }) {
  const limit = Number.isFinite(config.limit) ? config.limit : DEFAULT_LIMIT;
  const roots = Array.isArray(config.roots) && config.roots.length ? config.roots : ['.'];
  const excludes = Array.isArray(config.exclude) ? config.exclude : [];
  const over = new Map(); // key -> { own, file, line }
  const parseFailures = [];
  const rels = collectFiles(projectRoot, roots, excludes);
  const { entryText, sectionFiles } = a4Entries(projectRoot, rels, loadA4State);
  for (const rel of rels) {
    if (sectionFiles.has(rel)) continue;
    let measured;
    try {
      measured = measureSource(entryText.has(rel) ? entryText.get(rel) : fs.readFileSync(path.join(projectRoot, rel), 'utf8'));
    } catch (error) {
      parseFailures.push(`${rel}: ${error.message}`);
      continue;
    }
    const real = measured.filter((fn) => !fn.wrapper);
    const counts = new Map();
    for (const fn of real) counts.set(fn.name, (counts.get(fn.name) || 0) + 1);
    const seen = new Map();
    for (const fn of real) { // source order => stable ordinals
      const n = (seen.get(fn.name) || 0) + 1;
      seen.set(fn.name, n);
      if (fn.own <= limit) continue;
      const key = `${rel}::${fn.name}${counts.get(fn.name) > 1 ? `#${n}` : ''}`;
      over.set(key, { own: fn.own, file: rel, line: fn.line });
    }
  }
  return { limit, over, parseFailures };
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: function-size-lint.js --config <path> [--write-baseline [--allow-grow]|--report] [--strict-stale]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const rootOverride = process.env.FUNCTION_SIZE_LINT_ROOT;
  const projectRoot = rootOverride ? path.resolve(rootOverride) : path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'function-size-baseline.json');
  return { config, projectRoot, baselinePath };
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return { version: 1, functions: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.functions !== 'object' || parsed.functions === null || Array.isArray(parsed.functions)) {
    throw new Error(`invalid function-size baseline: ${file}`);
  }
  return parsed;
}

function check({ over, limit, baseline }) {
  const failures = [];
  const stale = [];
  const ceilings = baseline.functions;
  for (const [key, fn] of [...over].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const loc = `${fn.file}:${fn.line}`;
    if (!Object.prototype.hasOwnProperty.call(ceilings, key)) {
      failures.push(`${key}: ${fn.own} own-lines exceeds limit ${limit} and is not baselined (new oversized function at ${loc}); split it`);
    } else if (fn.own > Number(ceilings[key])) {
      failures.push(`${key}: ${fn.own} own-lines exceeds baseline ceiling ${ceilings[key]} (delta +${fn.own - Number(ceilings[key])}) at ${loc}`);
    } else if (fn.own < Number(ceilings[key])) {
      stale.push(`${key}: shrank ${ceilings[key]} -> ${fn.own}`);
    }
  }
  for (const key of Object.keys(ceilings).sort()) {
    if (!over.has(key)) stale.push(`${key}: no longer over ${limit} own-lines or no longer exists`);
  }
  return { failures, stale };
}

function writeBaseline({ over, baseline, baselinePath, allowGrow }) {
  const growth = [];
  const next = {};
  for (const [key, fn] of [...over].sort(([a], [b]) => (a < b ? -1 : 1))) {
    next[key] = fn.own;
    const existing = baseline.functions[key];
    if (existing === undefined) growth.push(`${key}: new oversized function (${fn.own} own-lines) at ${fn.file}:${fn.line}`);
    else if (fn.own > Number(existing)) growth.push(`${key}: grew ${existing} -> ${fn.own}`);
  }
  if (growth.length && !allowGrow && fs.existsSync(baselinePath)) {
    throw new Error(`baseline write aborted (baseline unchanged); entries would grow, pass --allow-grow only for an owner-approved regeneration:\n  - ${growth.join('\n  - ')}`);
  }
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, `${JSON.stringify({ version: 1, functions: next }, null, 2)}\n`);
  return next;
}

function report({ over, limit, baseline }) {
  const rows = [...over].sort(([ka, a], [kb, b]) => b.own - a.own || (ka < kb ? -1 : 1));
  process.stdout.write(`${TAG} inventory: ${rows.length} function(s) over ${limit} own-lines (${rows.filter(([, f]) => f.own > 500).length} over 500)\n`);
  for (const [key, fn] of rows) {
    const ceiling = baseline.functions[key];
    process.stdout.write(`  ${String(fn.own).padStart(5)}  ${fn.file}:${fn.line}  ${key}  (baseline ${ceiling === undefined ? '-' : ceiling})\n`);
  }
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--write-baseline', '--report', '--relocate-function'].filter((mode) => args.includes(mode));
  if (modes.length > 1) throw new Error(`choose one mode: ${modes.join(', ')}`);
  if (args.includes('--relocate-function')) {
    // Inject the canonical metric rather than requiring this CLI back from its helper.
    const result = require('./function-size-relocation').relocateFunction(args, { measureSource, limit: DEFAULT_LIMIT });
    process.stdout.write(`${TAG} ${result.dryRun ? 'would relocate' : 'relocated'} ${result.oldKey} -> ${result.newKey} (${result.own} own-lines; base ${result.base})\n`);
    return;
  }
  const ctx = loadConfig(args);
  const { over, limit, parseFailures } = scan(ctx);
  for (const line of parseFailures) process.stderr.write(`${TAG} warning: skipped unparseable file ${line}\n`);
  const baseline = readBaseline(ctx.baselinePath);
  if (args.includes('--write-baseline')) {
    const next = writeBaseline({ over, baseline, baselinePath: ctx.baselinePath, allowGrow: args.includes('--allow-grow') });
    process.stdout.write(`${TAG} wrote ${Object.keys(next).length} entries to ${path.relative(process.cwd(), ctx.baselinePath)}\n`);
    return;
  }
  if (args.includes('--report')) {
    report({ over, limit, baseline });
    return;
  }
  const { failures, stale } = check({ over, limit, baseline });
  if (stale.length) {
    process.stdout.write(`${TAG} ratchet down: run --write-baseline (${stale.length} stale entr${stale.length === 1 ? 'y' : 'ies'})\n`);
    for (const line of stale.slice(0, 20)) process.stdout.write(`  - ${line}\n`);
    if (stale.length > 20) process.stdout.write(`  ... and ${stale.length - 20} more\n`);
  }
  const strictStale = args.includes('--strict-stale') ? stale : [];
  if (failures.length || strictStale.length) {
    process.stderr.write(`${TAG} failed\n`);
    for (const line of [...failures, ...strictStale.map((s) => `stale: ${s}`)]) process.stderr.write(`  - ${line}\n`);
    process.stderr.write('A function-size ceiling moves only in an isolated ratchet commit by the lead. Split the function (an A4 entry is measured as its composed whole; see docs/contributing/function-size.md); do not raise the ceiling to fit.\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${TAG} ok (${over.size} baselined oversized function(s), limit ${limit})\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${TAG} error: ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { DEFAULT_LIMIT, measureSource, scan, check, isExcluded, a4Entries };
