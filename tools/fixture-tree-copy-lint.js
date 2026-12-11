#!/usr/bin/env node
'use strict';

// fixture-tree-copy-lint.
//
// A test fixture that copies a whole repository directory (`fs.cpSync(path.join(REPO_ROOT,
// 'bin'), dst, { recursive: true })`) into a throwaway temp dir mints one unique filesystem
// path per copied file. That input can push macOS fseventsd past its event-table
// ceiling: the per-distinct-path table is what grows, so a very large path count in one file is the
// damage, not the directory size on disk. The replacement primitive
// (tests/helpers/fixture-tree.js `copyFixtureClosure`) copies only the relative-require closure
// the code under test actually reads, plus an explicit include list.
//
// This lint is the ratchet: it counts whole-tree copies per test file so the count can only go
// down. It scans the source (never runs a test) and grandfathers today's sites in
// lint/fixture-tree-copy-baseline.json; a file's count rising above its baseline, or a new file
// with a finding, fails. `--write-baseline` regenerates the baseline in its own commit.
//
// Matching, in order:
//   1. mask strings and comments with tools/lib/lint-mask.js so a copy call quoted in a comment or a
//      string literal is not a hit;
//   2. find every `cpSync(` (any receiver), `fsp.cp(` / `fs.promises.cp(`, and every
//      `execFileSync`/`spawnSync`/`spawn`/`execSync` of `cp` carrying a `-R`/`-r` flag;
//   3. read the call's arguments from the UNMASKED source at the same offsets.
// A call is a finding when its copy source is a bare `<ID>` (the repo root itself -- always a
// finding) or `path.join(<ID>, '<lit>'[, '<lit>'...])` naming a directory with more than 100
// git-tracked files under the lint root. `<ID>` is one of REPO_ROOT / ROOT / repoRoot /
// sourceRoot / REPO_BIN / PROJECT_ROOT. Anything else (a variable, a template string, a small
// directory) is not a finding.
//
// Usage:
//   node tools/fixture-tree-copy-lint.js [--root <dir>] [--baseline <json>] [--report|--write-baseline]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { maskNonCode } = require('./lib/lint-mask');
const { resolveRepoRoot } = require('../packages/shared/repo-root.js');
const { logicalInputs } = require('./repo-root-join-lint');
const { manifestOwnership, parseSource } = require('./forwarded-require-sites');
const { declaredIn, isDeclared } = require('./split-file/shadow-check');

// The identifier allow-list is fixed; it is deliberately narrow, never widened (a site
// using a different name is reported as a concern, not silently matched -- see the
// stale-failure note: a directory drifting past 100 files must fail loudly, not be papered over).
const ROOT_ID_RE = /^(?:REPO_ROOT|ROOT|repoRoot|sourceRoot|REPO_BIN|PROJECT_ROOT)$/;
// An identifier that names a directory INSIDE the repo root, not the root itself: its joined literal
// path is resolved under this prefix.
const ID_PREFIX = Object.freeze({ REPO_BIN: 'bin' });
function idDir(id, literals) {
  return [ID_PREFIX[id], ...literals].filter(Boolean).join('/');
}
// Scope: a `.js` file under a tests/, tests-integration/ or tests-e2e/ directory, anywhere.
const TEST_DIRS = new Set(['tests', 'tests-integration', 'tests-e2e']);
const TRACKED_FILE_THRESHOLD = 100;
const BASELINE_RELATIVE = path.join('lint', 'fixture-tree-copy-baseline.json');
const HINT = 'tests/helpers/fixture-tree.js copyFixtureClosure({ sourceRoot, destRoot, entries, include }) '
  + 'copies only the require closure a fixture reads -- copy that, not a whole repository directory';

// cpSync(with any receiver, `.cp(` (fsp.cp / fs.promises.cp / fs.cp), and the child_process
// spawners whose argv can run `cp -R`. All three are matched on the MASKED text so a call
// spelled inside a comment or a string literal is invisible.
const CALL_PATTERNS = [
  { re: /(?<![A-Za-z0-9_$])cpSync\s*\(/g, kind: 'cpSync' },
  { re: /(?<![A-Za-z0-9_$])cp\s*\(/g, kind: 'cp' },
  { re: /(?<![A-Za-z0-9_$])(?:execFileSync|spawnSync|spawn|execSync)\s*\(/g, kind: 'spawn' },
];

function parseArgs(argv) {
  const opts = { root: null, baseline: null, report: false, writeBaseline: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root') opts.root = argv[++i];
    else if (a === '--baseline') opts.baseline = argv[++i];
    else if (a === '--report') opts.report = true;
    else if (a === '--write-baseline') opts.writeBaseline = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (opts.report && opts.writeBaseline) throw new Error('--report and --write-baseline are mutually exclusive');
  opts.root = path.resolve(opts.root || resolveRepoRoot(__dirname));
  opts.baseline = opts.baseline ? path.resolve(opts.baseline) : path.join(opts.root, BASELINE_RELATIVE);
  return opts;
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

// Every tracked `.js` file under a tests/ tests-integration/ tests-e2e/ directory, repo-relative,
// sorted. `git ls-files` scopes to `--root`, so a fixture repo in tmp is a clean, self-contained
// lint root.
function listTestFiles(root) {
  const out = git(root, ['ls-files', '-z']);
  const files = [];
  for (const rel of out.split('\0')) {
    if (!rel || !rel.endsWith('.js')) continue;
    const segments = rel.split('/');
    if (segments.includes('node_modules')) continue;
    if (!segments.some(segment => TEST_DIRS.has(segment))) continue;
    files.push(rel);
  }
  return files.sort();
}

// Git-tracked files under `dir` (repo-relative), counted once per directory. `dir` '' is the
// whole tree (the bare-<ID> root case). An untracked or absent directory counts 0.
function trackedCount(root, dir, cache) {
  if (cache.has(dir)) return cache.get(dir);
  const args = dir ? ['ls-files', '-z', '--', dir] : ['ls-files', '-z'];
  let out = '';
  try {
    out = git(root, args);
  } catch {
    /* expected: a directory git cannot resolve as a pathspec contributes no tracked files */
  }
  const count = out.split('\0').filter(Boolean).length;
  cache.set(dir, count);
  return count;
}

function lineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineNumber(starts, index) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= index) low = middle;
    else high = middle;
  }
  return low + 1;
}

function matchingDelimiter(source, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === openChar) depth += 1;
    else if (source[index] === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// The [start, end) offsets of every top-level argument between `openIndex` and `closeIndex`, taken
// from `masked` so a comma inside a string, template literal, regex or comment is invisible. Offset
// pairs (not substrings) so a caller can re-descend into one argument's raw text at absolute
// positions.
function argumentRanges(masked, openIndex, closeIndex) {
  const ranges = [];
  let depth = 0;
  let start = openIndex + 1;
  for (let index = openIndex + 1; index < closeIndex; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      ranges.push([start, index]);
      start = index + 1;
    }
  }
  ranges.push([start, closeIndex]);
  return ranges;
}

// The absolute open/close offsets of `range`'s text when it is a `[...]` array literal, or null.
function arrayLiteralBounds(raw, range) {
  const [start, end] = range;
  const text = raw.slice(start, end);
  const trimmed = text.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const open = start + text.indexOf('[');
  const close = start + text.lastIndexOf(']');
  return open < close ? [open, close] : null;
}

// A plain single- or double-quoted string literal with no escapes, or null.
function plainStringLiteral(expression) {
  const trimmed = expression.trim();
  const match = trimmed.match(/^'([^'\\]*)'$/) || trimmed.match(/^"([^"\\]*)"$/);
  return match ? match[1] : null;
}

// The copy source of a spawn call: flatten an argv array literal and skip the command plus any
// `-`-prefixed flags, so `execFileSync('cp', ['-R', '-p', src, dst])` reports `src`. Returns the
// raw expression of that element, or null when the call is not `cp` with a -R/-r flag.
function spawnCopySource(raw, masked, openIndex, closeIndex) {
  const argv = [];
  for (const range of argumentRanges(masked, openIndex, closeIndex)) {
    const bounds = arrayLiteralBounds(raw, range);
    if (bounds) {
      for (const inner of argumentRanges(masked, bounds[0], bounds[1])) argv.push(raw.slice(inner[0], inner[1]));
    } else {
      argv.push(raw.slice(range[0], range[1]));
    }
  }
  if (plainStringLiteral(argv[0] || '') !== 'cp') return null;
  let hasRecursive = false;
  let source = null;
  for (let index = 1; index < argv.length; index += 1) {
    const literal = plainStringLiteral(argv[index]);
    if (literal !== null && /^-[A-Za-z]*$/.test(literal) && !source) {
      if (literal === '-R' || literal === '-r') hasRecursive = true;
      continue;
    }
    if (!source) source = argv[index];
  }
  return hasRecursive ? source : null;
}

// Classify a copy-source expression against the finding rule. Returns { dir } for a hit, or
// null. `dir` '' is the repo root itself.
function classifyCopySource(expression) {
  const trimmed = expression.trim();
  if (!trimmed) return null;
  if (ROOT_ID_RE.test(trimmed)) return { dir: idDir(trimmed, []) };
  const call = trimmed.match(/^(?:path\.posix\.join|path\.join|join)\s*\(([\s\S]*)\)$/);
  if (!call) return null;
  const inner = call[1];
  const innerMasked = maskNonCode(inner);
  const ranges = argumentRanges(innerMasked, -1, inner.length);
  const base = trimRange(inner, ranges[0]);
  if (!ROOT_ID_RE.test(base)) return null;
  const literals = [];
  for (const range of ranges.slice(1)) {
    const literal = plainStringLiteral(inner.slice(range[0], range[1]));
    if (literal === null) return null;
    literals.push(literal);
  }
  return { dir: idDir(base, literals) };
}

function trimRange(source, range) {
  return range ? source.slice(range[0], range[1]).trim() : '';
}

function findCalls(masked) {
  const calls = [];
  for (const { re, kind } of CALL_PATTERNS) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(masked))) {
      const openIndex = match.index + match[0].lastIndexOf('(');
      calls.push({ kind, openIndex });
    }
  }
  calls.sort((a, b) => a.openIndex - b.openIndex);
  return calls;
}

// The join lint validates plan hashes, exact members, missing bodies and unique owners before
// normalizing. A state-prefix read also needs its physical lexical binding proved: normalization
// must never turn a parameter/local named S (or an unrelated state import) into a repo-root name.
function assertCopyNamespace(root, rel, manifest) {
  const source = fs.readFileSync(path.join(root, rel), 'utf8');
  if (![...maskNonCode(source).matchAll(/\bS\s*\.\s*([A-Za-z_$][\w$]*)/g)].some((match) => ROOT_ID_RE.test(match[1]))) return;
  const masked = maskNonCode(source);
  const copyRanges = findCalls(masked).map(({ openIndex }) => [openIndex, matchingDelimiter(masked, openIndex, '(', ')')]);
  const ast = parseSource(source);
  if (!ast) throw new Error('unparseable split copy input: ' + rel);
  let importedState = false;
  for (const statement of ast.body) {
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
    for (const declaration of statement.declarations) {
      const init = declaration.init;
      if (declaration.id.type !== 'Identifier' || declaration.id.name !== 'S'
        || init?.type !== 'CallExpression' || init.callee.type !== 'Identifier'
        || init.callee.name !== 'require' || init.arguments.length !== 1
        || init.arguments[0].type !== 'Literal' || typeof init.arguments[0].value !== 'string'
        || !init.arguments[0].value.startsWith('.')) continue;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), init.arguments[0].value));
      const resolved = [base, base + '.js', base + '.json', base + '.node']
        .find((candidate) => fs.existsSync(path.join(root, candidate)));
      importedState = resolved === manifest.state && !declaredIn(ast).has('require');
    }
  }
  const visit = (node, ancestors) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier'
      && node.object.name === 'S' && node.property.type === 'Identifier' && ROOT_ID_RE.test(node.property.name)
      && copyRanges.some(([start, end]) => node.start > start && node.end <= end)) {
      if (!importedState || rel === manifest.entry || rel === manifest.state
        || isDeclared('S', ancestors, true) || isDeclared(node.property.name, ancestors, true)) {
        throw new Error('unproved split copy namespace: ' + rel + ':' + node.loc.start.line);
      }
    }
    const next = [...ancestors, node];
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) { for (const child of value) visit(child, next); }
      else if (value && typeof value.type === 'string') visit(value, next);
    }
  };
  visit(ast, []);
}

function scanFile(root, raw, cache, logical = false) {
  const masked = maskNonCode(raw);
  const starts = lineStarts(raw);
  const findings = [];
  const seen = new Set();
  for (const { kind, openIndex } of findCalls(masked)) {
    if (seen.has(openIndex)) continue;
    seen.add(openIndex);
    const closeIndex = matchingDelimiter(masked, openIndex, '(', ')');
    if (closeIndex < 0) continue;
    let source;
    if (kind === 'spawn') source = spawnCopySource(raw, masked, openIndex, closeIndex);
    else {
      const first = argumentRanges(masked, openIndex, closeIndex)[0];
      source = raw.slice(first[0], first[1]);
    }
    if (source === undefined || source === null) continue;
    const verdict = classifyCopySource(source);
    if (!verdict) continue;
    if (verdict.dir !== '' && trackedCount(root, verdict.dir, cache) <= TRACKED_FILE_THRESHOLD) continue;
    findings.push({ line: lineNumber(starts, openIndex), dir: verdict.dir, ...(logical ? { logical: true } : {}) });
  }
  return findings;
}

function scanProject(root) {
  const cache = new Map();
  const results = {};
  const files = listTestFiles(root);
  const inputs = logicalInputs(root, files);
  const { manifests, claimants } = manifestOwnership({ root });
  for (const rel of files) {
    const owners = claimants.get(rel);
    if (owners?.length === 1) assertCopyNamespace(root, rel, manifests.get(owners[0]));
  }
  // A split family's count/report key is its original logical entry, matching the unchanged
  // baseline. Its line numbers address the normalized view, not a physical fragment; unsplit
  // inputs (and generated state judged separately by logicalInputs) keep physical coordinates.
  for (const [rel, source] of inputs) {
    const findings = scanFile(root, source, cache, manifests.has(rel));
    if (findings.length) results[rel] = findings;
  }
  return results;
}

function countsFromScan(scan) {
  const files = {};
  for (const rel of Object.keys(scan).sort()) files[rel] = scan[rel].length;
  return files;
}

function readBaseline(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`invalid fixture-tree-copy baseline: ${file}`);
  }
  return parsed;
}

function writeBaseline(file, files) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(files, null, 2)}\n`);
}

function findingLocation(rel, finding) {
  return `${rel}:${finding.line}${finding.logical ? ' [logical]' : ''}`;
}

function report(scan) {
  const files = Object.keys(scan).sort();
  let total = 0;
  process.stdout.write('[fixture-tree-copy-lint] report\n');
  for (const rel of files) {
    for (const finding of scan[rel]) {
      total += 1;
      process.stdout.write(`  ${findingLocation(rel, finding)}\n`);
    }
  }
  process.stdout.write(`[fixture-tree-copy-lint] ${total} finding(s) in ${files.length} file(s)\n`);
}

function check(scan, baseline) {
  const counts = countsFromScan(scan);
  const failures = [];
  for (const rel of Object.keys(counts).sort()) {
    const allowed = baseline[rel];
    if (allowed === undefined) failures.push({ rel, current: counts[rel], allowed: null });
    else if (counts[rel] > Number(allowed)) failures.push({ rel, current: counts[rel], allowed: Number(allowed) });
  }
  if (failures.length) {
    process.stderr.write('[fixture-tree-copy-lint] failed\n');
    for (const { rel, current, allowed } of failures) {
      process.stderr.write(allowed === null
        ? `  ${rel}: ${current} finding(s), missing from the baseline\n`
        : `  ${rel}: ${current} finding(s) exceed the baseline ${allowed}\n`);
      for (const finding of scan[rel]) process.stderr.write(`    ${findingLocation(rel, finding)}\n`);
    }
    process.stderr.write(`  hint: ${HINT}\n`);
    return 1;
  }
  for (const [rel, allowed] of Object.entries(baseline).sort((a, b) => a[0].localeCompare(b[0]))) {
    const current = counts[rel] || 0;
    if (current < Number(allowed)) process.stdout.write(`can tighten: ${rel} ${Number(allowed)} -> ${current}\n`);
  }
  process.stdout.write(`[fixture-tree-copy-lint] ok (${Object.keys(counts).length} file(s) with findings)\n`);
  return 0;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const scan = scanProject(opts.root);
  if (opts.report) {
    report(scan);
    return 0;
  }
  if (opts.writeBaseline) {
    const files = countsFromScan(scan);
    writeBaseline(opts.baseline, files);
    process.stdout.write(`[fixture-tree-copy-lint] wrote ${path.relative(opts.root, opts.baseline) || opts.baseline} (${Object.keys(files).length} file(s))\n`);
    return 0;
  }
  return check(scan, readBaseline(opts.baseline));
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`[fixture-tree-copy-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { scanProject, classifyCopySource, listTestFiles };
