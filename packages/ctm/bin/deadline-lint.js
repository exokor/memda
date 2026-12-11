#!/usr/bin/env node
'use strict';

// deadline-lint.js. Companion to
// ../../../tools/session-access-lint.js / ../../../tools/file-size-lint.js — same
// config/baseline/ratchet conventions.
//
// An inner bounded wait must be DERIVED from its caller's
// budget via deriveInnerBudget() or an armed deadline must register with the deadline registry
// (createDeadlineRegistry) — never an independently invented absolute timer. This lint counts
// `setTimeout(`/`setInterval(` call sites in the scoped resume/activation/cover module list
// and requires each site to EITHER:
//   (a) reference `deriveInnerBudget` or `createDeadlineRegistry` (or the literal string
//       `deadline-registry`, for a require path) somewhere within its enclosing function, or
//   (b) carry a `/* deadline-exempt: <reason> */` comment on the same or the immediately
//       preceding line (the codex #[expect(reason)] model — an exemption must say WHY).
//
// Unannotated + unregistered sites count against a per-file ceiling frozen at the count recorded
// when this lint first ran (lint/deadline-baseline.json) — ONLY-DOWN, same ratchet contract as
// session-access-lint.js (no override flag; --update-baseline refuses to raise an entry).
//
// LIMITATION: "enclosing function" is found with a brace-depth heuristic (see
// findFunctionScopes below), not a real parser — it correctly separates function bodies from
// control-flow blocks (if/for/while/catch/switch/with) and object/class bodies, but a
// pathologically nested one-liner could confuse it. This is the same class of accepted
// limitation session-access-lint.js documents for its own textual heuristic.

const fs = require('node:fs');
const path = require('node:path');
const { applyRelocation, countTable, fromCountTable } = require('../lib/baseline-relocation');
const { maskNonCode } = require('../../../tools/lib/lint-mask');

const CALL_RE = /\b(setTimeout|setInterval)\s*\(/g;
const EXEMPT_RE = /\/\*\s*deadline-exempt\s*:\s*\S[^*]*\*\//;
const REGISTERED_RE = /\bderiveInnerBudget\b|\bcreateDeadlineRegistry\b|deadline-registry/;
const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'catch', 'switch', 'with']);
const DEFAULT_MAX_NEW_FILE_OCCURRENCES = 0;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

// Finds the index of the '(' matching the ')' at `closeIndex`, scanning backward and tracking
// paren depth (so nested calls/parens inside the argument list are skipped correctly). Returns
// -1 if no match is found within the source (malformed / truncated input).
function matchingOpenParen(source, closeIndex) {
  let depth = 1;
  for (let index = closeIndex - 1; index >= 0; index -= 1) {
    const char = source[index];
    if (char === ')') depth += 1;
    else if (char === '(') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// Returns the word (identifier) immediately preceding `index` in `source`, skipping
// whitespace, or '' if none (e.g. anonymous `function (`).
function wordBefore(source, index) {
  let end = index;
  while (end > 0 && /\s/.test(source[end - 1])) end -= 1;
  let start = end;
  while (start > 0 && /[\w$]/.test(source[start - 1])) start -= 1;
  return source.slice(start, end);
}

// Scans `masked` (comment/string-hidden, offset-preserving source) and returns an array of
// {start, end} ranges — one per function-like `{ ... }` body found. `end` is exclusive (the
// index just past the matching '}').
function findFunctionScopes(masked) {
  const stack = [];
  const scopes = [];
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '{') {
      let isFn = false;
      let end = index;
      while (end > 0 && /\s/.test(masked[end - 1])) end -= 1;
      if (masked.slice(Math.max(0, end - 2), end) === '=>') {
        isFn = true;
      } else if (masked[end - 1] === ')') {
        const openParen = matchingOpenParen(masked, end - 1);
        if (openParen >= 0) {
          const word = wordBefore(masked, openParen);
          isFn = !CONTROL_KEYWORDS.has(word);
        }
      }
      stack.push({ open: index, isFn });
    } else if (char === '}') {
      const popped = stack.pop();
      if (popped && popped.isFn) scopes.push({ start: popped.open, end: index + 1 });
    }
  }
  return scopes;
}

function smallestEnclosingScope(scopes, position) {
  let best = null;
  for (const scope of scopes) {
    if (position >= scope.start && position < scope.end) {
      if (!best || (scope.end - scope.start) < (best.end - best.start)) best = scope;
    }
  }
  return best;
}

function lineIndexAt(source, position) {
  let line = 0;
  for (let index = 0; index < position; index += 1) {
    if (source[index] === '\n') line += 1;
  }
  return line;
}

// Counts setTimeout/setInterval call sites in `source` that are neither deadline-exempt nor
// registered (per the module doc above). Returns { count, sites: [{line, kind}] }.
function countUnregisteredSites(source) {
  const masked = maskNonCode(source);
  const scopes = findFunctionScopes(masked);
  const lines = source.split('\n');
  let count = 0;
  const sites = [];
  let match;
  CALL_RE.lastIndex = 0;
  while ((match = CALL_RE.exec(masked))) {
    const position = match.index;
    const lineIdx = lineIndexAt(source, position);
    const sameLine = lines[lineIdx] || '';
    const prevLine = lineIdx > 0 ? lines[lineIdx - 1] : '';
    if (EXEMPT_RE.test(sameLine) || EXEMPT_RE.test(prevLine)) continue;
    const scope = smallestEnclosingScope(scopes, position);
    const scopeText = scope ? source.slice(scope.start, scope.end) : '';
    if (scope && REGISTERED_RE.test(scopeText)) continue;
    count += 1;
    sites.push({ line: lineIdx + 1, kind: match[1] });
  }
  return { count, sites };
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: deadline-lint.js --config <path> [--update-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  // No new raw process.env read here (unlike session-access-lint.js's pre-existing
  // CTM_SESSION_ACCESS_LINT_ROOT) -- config.projectRoot (overridable per-config, as every
  // fixture test in tests-integration/deadline-lint-meta.test.js already does) covers the same
  // "point this at a fixture tree" need without growing the flag registry.
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'deadline-baseline.json');
  const maxNewFileOccurrences = Number.isFinite(config.maxNewFileOccurrences)
    ? config.maxNewFileOccurrences
    : DEFAULT_MAX_NEW_FILE_OCCURRENCES;
  if (!Array.isArray(config.files) || config.files.length === 0) {
    throw new Error(`${configPath}: "files" must be a non-empty array of scoped file paths`);
  }
  return { config, configPath, projectRoot, baselinePath, maxNewFileOccurrences };
}

function scanFiles({ config, projectRoot }) {
  const results = {};
  for (const rel of config.files) {
    const full = path.join(projectRoot, rel);
    if (!fs.existsSync(full)) throw new Error(`deadline-lint: scoped file missing: ${rel}`);
    const { count, sites } = countUnregisteredSites(fs.readFileSync(full, 'utf8'));
    results[rel] = { count, sites };
  }
  return results;
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.counts !== 'object') {
    throw new Error(`invalid deadline baseline: ${file}`);
  }
  return parsed;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function checkViolations({ results, baseline, maxNewFileOccurrences }) {
  const failures = [];
  const baselineCounts = baseline?.counts || {};
  for (const [rel, { count, sites }] of Object.entries(results).sort(([a], [b]) => a.localeCompare(b))) {
    const siteList = sites.map(s => `${s.kind}@L${s.line}`).join(', ');
    if (Object.prototype.hasOwnProperty.call(baselineCounts, rel)) {
      const ceiling = Number(baselineCounts[rel]);
      if (count > ceiling) {
        failures.push(`${rel}: ${count} unregistered/unexempt timer sites exceeds baseline ceiling ${ceiling} (delta +${count - ceiling}; sites: ${siteList})`);
      }
    } else if (count > maxNewFileOccurrences) {
      failures.push(`${rel}: ${count} unregistered/unexempt timer sites exceeds maxNewFileOccurrences ${maxNewFileOccurrences} (not baselined; sites: ${siteList}; reference deriveInnerBudget/createDeadlineRegistry or add /* deadline-exempt: <reason> */, or run --update-baseline)`);
    }
  }
  return failures;
}

function report({ results, baseline, maxNewFileOccurrences }) {
  process.stdout.write('[deadline-lint] inventory\n');
  process.stdout.write(`  maxNewFileOccurrences: ${maxNewFileOccurrences}\n`);
  const total = Object.values(results).reduce((sum, r) => sum + r.count, 0);
  process.stdout.write(`  total unregistered/unexempt timer sites: ${total}\n`);
  for (const [rel, { count, sites }] of Object.entries(results).sort(([a], [b]) => a.localeCompare(b))) {
    const ceiling = baseline?.counts?.[rel];
    const ceilingLabel = Number.isFinite(ceiling) ? ceiling : '-';
    const siteList = sites.map(s => `${s.kind}@L${s.line}`).join(', ');
    process.stdout.write(`    ${rel}: ${count} (baseline ${ceilingLabel})${siteList ? ` [${siteList}]` : ''}\n`);
  }
}

function updateBaseline({ results, baseline, baselinePath, maxNewFileOccurrences }) {
  const nextCounts = { ...(baseline?.counts || {}) };
  const growthErrors = [];
  for (const [rel, { count }] of Object.entries(results)) {
    const existing = nextCounts[rel];
    if (existing === undefined) {
      if (count > maxNewFileOccurrences) nextCounts[rel] = count;
      continue;
    }
    if (count > existing) {
      growthErrors.push(`${rel}: current ${count} exceeds baseline ${existing}; --update-baseline only lowers entries`);
      continue;
    }
    nextCounts[rel] = count;
  }
  for (const rel of Object.keys(nextCounts)) {
    if (!Object.prototype.hasOwnProperty.call(results, rel)) delete nextCounts[rel];
  }
  if (growthErrors.length) {
    throw new Error(`baseline update aborted; some entries grew (baseline unchanged):\n  - ${growthErrors.join('\n  - ')}`);
  }
  writeJson(baselinePath, { version: 1, counts: nextCounts });
  return { counts: nextCounts };
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--report', '--relocate-baseline'].filter(mode => args.includes(mode));
  if (modes.length > 1) {
    throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);
  }
  const { config, projectRoot, baselinePath, maxNewFileOccurrences } = loadConfig(args);
  const results = scanFiles({ config, projectRoot });
  const baseline = readBaseline(baselinePath);

  if (args.includes('--report')) {
    report({ results, baseline, maxNewFileOccurrences });
    return;
  }

  if (args.includes('--relocate-baseline')) {
    const counts = Object.fromEntries(Object.entries(results).map(([rel, entry]) => [rel, entry.count]));
    const result = applyRelocation(baseline, option(args, '--relocate-baseline'), {
      files: (document) => countTable(document.counts || {}),
      setFiles: (document, table) => ({ ...document, counts: fromCountTable(table) }),
      scanTable: countTable(counts),
    });
    if (result.failures.length) throw new Error(result.failures.join('\n'));
    writeJson(baselinePath, result.baseline);
    process.stdout.write(`[deadline-lint] relocated ${result.relocation.source} into ${result.relocation.destinations.join(', ')} in ${path.relative(projectRoot, baselinePath)}\n`);
    return;
  }
  if (args.includes('--update-baseline')) {
    const updated = updateBaseline({ results, baseline, baselinePath, maxNewFileOccurrences });
    process.stdout.write(`[deadline-lint] baseline written: ${baselinePath} (${Object.keys(updated.counts).length} entries)\n`);
    return;
  }
  const failures = checkViolations({ results, baseline, maxNewFileOccurrences });
  if (failures.length) {
    process.stderr.write('[deadline-lint] FAIL\n');
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write('[deadline-lint] OK\n');
}

module.exports = {
  countUnregisteredSites,
  findFunctionScopes,
  smallestEnclosingScope,
  matchingOpenParen,
  wordBefore,
};

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[deadline-lint] ERROR: ${error.message}\n`);
    process.exitCode = 1;
  }
}
