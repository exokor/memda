#!/usr/bin/env node
'use strict';

// read-pool-caller-lint.js. An HTTP route that calls the
// read pool without an explicit `timeoutMs` inherits the 30 s default, so one saturated pool
// wedges the page for half a minute. This lint finds every `requestOnActiveReadPool(` /
// `_runReadPoolOp(` call under the scanned directories whose third argument is absent or is an
// object literal without a `timeoutMs` key. Offenders must be listed in
// lint/read-pool-caller-baseline.json ({file, line, op} rows); the baseline is ONLY-DOWN
// (--write-baseline refuses to add a row once the file exists).
//
// LIMITATION: a masked textual scan (same approach as deadline-lint.js), not a parser. A third
// argument that is not an object literal (an identifier, a call, a spread-only literal) is
// treated as compliant because its keys cannot be read textually.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');

const CALL_RE = /\b(requestOnActiveReadPool|_runReadPoolOp)\s*\(/g;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

// Splits the argument list that opens at `open` (index of '(') into [start,end) ranges of top-level arguments.
function splitArguments(masked, open) {
  const ranges = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) {
        if (masked.slice(start, index).trim() !== '') ranges.push([start, index]);
        return ranges;
      }
    } else if (char === ',' && depth === 1) {
      ranges.push([start, index]);
      start = index + 1;
    }
  }
  return ranges;
}

// True when the argument text is an object literal that names no `timeoutMs` key at any depth-1 position.
function literalWithoutTimeout(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return false;
  return !/(^|[{,\s])timeoutMs\b/.test(trimmed);
}

function findOffenders(source) {
  const masked = maskNonCode(source);
  const offenders = [];
  let match;
  CALL_RE.lastIndex = 0;
  while ((match = CALL_RE.exec(masked))) {
    const open = match.index + match[0].length - 1;
    // Skip declarations: `function requestOnActiveReadPool(` / `async requestOnActiveReadPool(` method definitions.
    const before = masked.slice(Math.max(0, match.index - 10), match.index);
    if (/function\s+$/.test(before)) continue;
    const ranges = splitArguments(masked, open);
    const third = ranges[2];
    if (third && !literalWithoutTimeout(masked.slice(third[0], third[1]))) continue;
    const line = source.slice(0, match.index).split('\n').length;
    const opMatch = /^\s*['"`]([^'"`]+)['"`]/.exec(source.slice(open + 1, open + 200));
    offenders.push({ line, op: opMatch ? opMatch[1] : '?', call: match[1] });
  }
  return offenders;
}

function listJs(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJs(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: read-pool-caller-lint.js --config <path> [--report|--write-baseline]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  if (!Array.isArray(config.dirs) || config.dirs.length === 0) throw new Error(`${configPath}: "dirs" must be a non-empty array`);
  return {
    projectRoot: path.resolve(configDir, config.projectRoot || '..'),
    baselinePath: path.resolve(configDir, config.baselinePath || 'read-pool-caller-baseline.json'),
    dirs: config.dirs,
  };
}

function scan({ projectRoot, dirs }) {
  const rows = [];
  for (const dir of dirs) {
    for (const full of listJs(path.join(projectRoot, dir)).sort()) {
      const file = path.relative(projectRoot, full).split(path.sep).join('/');
      for (const { line, op } of findOffenders(fs.readFileSync(full, 'utf8'))) rows.push({ file, line, op });
    }
  }
  return rows;
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || !Array.isArray(parsed.rows)) throw new Error(`invalid read-pool-caller baseline: ${file}`);
  return parsed;
}

const keyOf = (row) => `${row.file}:${row.line}:${row.op}`;

function main() {
  const args = process.argv.slice(2);
  const { projectRoot, baselinePath, dirs } = loadConfig(args);
  const rows = scan({ projectRoot, dirs });
  const baseline = readBaseline(baselinePath);
  if (args.includes('--report')) {
    process.stdout.write(`[read-pool-caller-lint] inventory: ${rows.length} call(s) without timeoutMs\n`);
    for (const row of rows) process.stdout.write(`  ${keyOf(row)}\n`);
    return;
  }
  if (args.includes('--write-baseline')) {
    if (baseline) {
      const known = new Set(baseline.rows.map(keyOf));
      const added = rows.filter((row) => !known.has(keyOf(row)));
      if (added.length) throw new Error(`baseline update aborted; --write-baseline only lowers entries:\n  - ${added.map(keyOf).join('\n  - ')}`);
    }
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(baselinePath, `${JSON.stringify({ version: 1, rows }, null, 2)}\n`);
    process.stdout.write(`[read-pool-caller-lint] baseline written: ${baselinePath} (${rows.length} rows)\n`);
    return;
  }
  const allowed = new Set((baseline?.rows || []).map(keyOf));
  const failures = rows.filter((row) => !allowed.has(keyOf(row)));
  if (failures.length) {
    process.stderr.write('[read-pool-caller-lint] FAIL\n');
    for (const row of failures) process.stderr.write(`  - ${keyOf(row)}: read-pool call has no explicit timeoutMs; pass { timeoutMs, requestClass } as the third argument\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write('[read-pool-caller-lint] OK\n');
}

module.exports = { findOffenders };

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[read-pool-caller-lint] ERROR: ${error.message}\n`);
    process.exitCode = 1;
  }
}
