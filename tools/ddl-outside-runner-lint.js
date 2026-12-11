#!/usr/bin/env node
'use strict';

// DDL-outside-runner ratchet lint.
// Cloned from tools/silent-catch-lint.js's architecture: JSON config with a
// per-file count ceiling ("baseline"), --write-baseline / --ratchet / --report
// modes, and the same glob/collectFiles/baseline-containment machinery.
//
// WHAT IT COUNTS
// SQLite DDL statements (CREATE TABLE / CREATE [UNIQUE] INDEX / CREATE TRIGGER /
// CREATE VIRTUAL TABLE / ALTER TABLE / DROP TABLE / DROP INDEX / DROP TRIGGER,
// case-insensitive, "IF NOT EXISTS"/"IF EXISTS" variants included) appearing in
// .js source OUTSIDE the sanctioned locations named in the project's
// lint/ddl-outside-runner.config.json.
//
// MASKING METHODOLOGY (read this before touching scanFileForDdl):
//   1. Strip //, /* */ and <!-- --> comments first (lib/lint-mask.stripComments),
//      preserving byte offsets (comment interiors become spaces). DDL-shaped text
//      inside a comment is NEVER counted.
//   2. Walk the comment-stripped text with a small string/template tokenizer
//      (findLiteralSpans below) that records the BODY span of every single-quote,
//      double-quote, and template-literal string -- i.e. everything the runtime
//      would treat as literal text, excluding the quote/backtick delimiters and
//      excluding `${...}` interpolation holes (those are code, tokenized back to
//      'code' state).
//   3. Run the DDL keyword regex only inside those literal-body spans and count
//      every match. Code outside strings/templates and comment text are both
//      excluded by construction.
//
// This is deliberately "scan every string body for DDL keywords", not "parse SQL
// and confirm this is really a CREATE TABLE statement handed to db.exec/prepare".
// That means a DDL keyword sitting inside ANY string literal counts -- including
// a plain non-SQL string that merely contains the words (e.g. a policy string
// "no rm -rf, no drop table without migration review"), and including a DDL
// keyword that is itself a quoted SQL literal value nested inside real SQL
// (e.g. a column default of 'CREATE TABLE'). Both are ACCEPTABLE FALSE POSITIVES
// at freeze time: they get folded into the frozen per-file ceiling like any other
// count, and the ratchet's job (block increases, allow/encourage decreases) still
// holds. See tests/ddl-outside-runner-lint.test.js for the exact asserted
// behavior of comment-exclusion vs string-inclusion.
//
// Regex/tokenizer limitations (also acceptable): it does not track regex-literal
// state, so a `/…quote…/` regex containing a stray quote character can desync
// the string tokenizer for the rest of the file; this class of file is rare in
// the DB layer this lint targets and, again, any resulting miscount is simply
// frozen into the ceiling at measurement time.

const fs = require('node:fs');
const { readLintSource } = require('./lib/a4-virtual');
const path = require('node:path');
const { relocateCountBaseline } = require('../packages/ctm/lib/baseline-relocation');
const { stripComments } = require('./lib/lint-mask');
const {
  CTM_RETIRED_HISTORY_TABLES,
} = require('../packages/shared/conversation-storage-v2-contract');

const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const DOC_REFERENCE = 'the migration-runner DDL contract';
// A table a registered
// migration DROPs is retired for good. Recreating it via ensureTableSchema() anywhere
// outside the migration that dropped it is exactly the resurrection this guards against (db.js
// recreated session_message_exclusions after v23 dropped it, and the next boot's marker
// inspection then reported prohibited_schema and re-ran the whole migration). This check
// is a hard invariant, not part of the DDL-count ratchet above: it has no ceiling/ratchet
// and is never satisfied by --write-baseline/--ratchet -- the only fix is deleting the
// call or moving it into lib/migrations/.
const RETIRED_MIGRATIONS_DIR = 'lib/migrations/';

const DDL_PATTERN = /\b(?:CREATE\s+(?:VIRTUAL\s+)?TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|CREATE\s+TRIGGER|ALTER\s+TABLE|DROP\s+TABLE|DROP\s+INDEX|DROP\s+TRIGGER)\b/gi;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function globRegex(glob) {
  const clean = String(glob).replace(/\\/g, '/');
  let pattern = '';
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (char === '*' && clean[index + 1] === '*') {
      if (clean[index + 2] === '/') {
        pattern += '(?:.*/)?';
        index += 2;
      } else {
        pattern += '.*';
        index += 1;
      }
    } else if (char === '*') {
      pattern += '[^/]*';
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

function matchesPath(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  if (/[*?]/.test(clean)) return globRegex(clean).test(rel);
  return rel === clean || rel.startsWith(`${clean}/`);
}

// Lint runs concurrently with the test tier; a test's
// transient in-tree file may vanish between readdir and read. Skip it, never crash.
function isVanished(error) {
  return error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function walk(root, current = root, files = []) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    if (isVanished(error)) return files;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function canonicalTarget(candidate, depth = 0) {
  if (depth > 32) throw new Error(`too many symlinks resolving baseline: ${candidate}`);
  let current = path.resolve(candidate);
  const missing = [];
  let stat = null;
  while (!stat) {
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (stat) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  let canonicalParent;
  try {
    canonicalParent = fs.realpathSync(current);
  } catch (error) {
    if (!stat?.isSymbolicLink()) throw error;
    const target = path.resolve(path.dirname(current), fs.readlinkSync(current));
    return canonicalTarget(path.join(target, ...missing), depth + 1);
  }
  return path.join(canonicalParent, ...missing);
}

function assertMutableBaselineContained({ projectRoot, baselinePath }) {
  const canonicalRoot = fs.realpathSync(projectRoot);
  const canonicalBaseline = canonicalTarget(baselinePath);
  if (!isContained(canonicalRoot, canonicalBaseline)) {
    throw new Error(`baseline escapes project root: ${baselinePath}`);
  }
}

function collectFiles(projectRoot, roots) {
  const canonicalRoot = fs.realpathSync(projectRoot);
  const files = new Map();
  const addFile = (file) => {
    const canonical = fs.realpathSync(file);
    if (!isContained(canonicalRoot, canonical)) {
      throw new Error(`root escapes project root: ${path.relative(projectRoot, file) || file}`);
    }
    if (!files.has(canonical)) files.set(canonical, file);
  };
  for (const rootPattern of roots) {
    const clean = String(rootPattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!/[*?]/.test(clean)) {
      const full = path.join(projectRoot, clean);
      if (!fs.existsSync(full)) continue;
      const canonical = fs.realpathSync(full);
      if (!isContained(canonicalRoot, canonical)) {
        throw new Error(`root escapes project root: ${clean}`);
      }
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        for (const file of walk(projectRoot, full)) addFile(file);
      } else if (stat.isFile() && SOURCE_EXTENSIONS.has(path.extname(full))) {
        addFile(full);
      }
      continue;
    }

    const wildcard = clean.search(/[*?]/);
    const prefix = clean.slice(0, wildcard);
    const slash = prefix.lastIndexOf('/');
    const baseRel = slash >= 0 ? prefix.slice(0, slash) : '';
    const base = path.join(projectRoot, baseRel);
    if (!fs.existsSync(base)) continue;
    const canonicalBase = fs.realpathSync(base);
    if (!isContained(canonicalRoot, canonicalBase)) {
      throw new Error(`root escapes project root: ${clean}`);
    }
    const candidates = slash < 0 && !clean.includes('/')
      ? fs.readdirSync(base, { withFileTypes: true })
        .filter(entry => entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name)))
        .map(entry => path.join(base, entry.name))
      : walk(projectRoot, base);
    for (const file of candidates) {
      const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
      if (matchesPath(rel, clean)) addFile(file);
    }
  }
  return [...files.values()];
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

// Tokenizes comment-stripped source and returns [start, end) spans covering the
// BODY of every '...', "...", and `...` literal (delimiters excluded, `${...}`
// interpolation holes excluded -- those revert to 'code' state). Regex literals
// are not tracked; see file header for the accepted limitation.
function findLiteralSpans(source) {
  const spans = [];
  let state = 'code';
  let escaped = false;
  let start = -1;
  const templateExprDepth = [];

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    if (state === 'single' || state === 'double') {
      if (escaped) {
        escaped = false;
        if (char === '\r' && next === '\n') index += 1;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if ((state === 'single' && char === "'") || (state === 'double' && char === '"')) {
        spans.push([start, index]);
        state = 'code';
        continue;
      }
      if (char === '\n' || char === '\r') {
        spans.push([start, index]);
        state = 'code';
      }
      continue;
    }

    if (state === 'template') {
      if (char === '$' && next === '{' && !escaped) {
        spans.push([start, index]);
        templateExprDepth.push(1);
        index += 1;
        state = 'code';
        continue;
      }
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '`') {
        spans.push([start, index]);
        state = 'code';
      }
      continue;
    }

    // state === 'code'
    if (templateExprDepth.length) {
      if (char === '{') {
        templateExprDepth[templateExprDepth.length - 1] += 1;
      } else if (char === '}') {
        templateExprDepth[templateExprDepth.length - 1] -= 1;
        if (templateExprDepth[templateExprDepth.length - 1] === 0) {
          templateExprDepth.pop();
          state = 'template';
          start = index + 1;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      state = char === "'" ? 'single' : 'double';
      start = index + 1;
      escaped = false;
      continue;
    }
    if (char === '`') {
      state = 'template';
      start = index + 1;
      escaped = false;
      continue;
    }
  }
  if (state !== 'code' && start >= 0) spans.push([start, source.length]);
  return spans;
}

function scanFileForDdl(source) {
  const stripped = stripComments(source);
  const starts = lineStarts(source);
  const spans = findLiteralSpans(stripped);
  const lines = [];
  for (const [spanStart, spanEnd] of spans) {
    const body = stripped.slice(spanStart, spanEnd);
    DDL_PATTERN.lastIndex = 0;
    let match;
    while ((match = DDL_PATTERN.exec(body))) {
      lines.push(lineNumber(starts, spanStart + match.index));
    }
  }
  lines.sort((a, b) => a - b);
  return { count: lines.length, lines };
}

function escapeRegexLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Finds `ensureTableSchema('<retiredTable>', ...)` call sites (comment-stripped source;
// does not require the literal-span tokenizer above because the retired table name is
// itself the string argument, not DDL text buried inside a larger template body).
function scanFileForRetiredTableDdl(source, retiredTables) {
  const stripped = stripComments(source);
  const starts = lineStarts(source);
  const hits = [];
  for (const table of retiredTables) {
    const pattern = new RegExp(`\\bensureTableSchema\\s*\\(\\s*['"]${escapeRegexLiteral(table)}['"]`, 'g');
    let match;
    while ((match = pattern.exec(stripped))) {
      hits.push({ table, line: lineNumber(starts, match.index) });
    }
  }
  return hits;
}

// Hard invariant scan: every file under the config's roots/excludes (the
// "sanctioned" list does NOT exempt this -- db.js is sanctioned for ordinary DDL but
// still may never resurrect a retired table), except files under lib/migrations/
// (a migration is allowed to name a retired table it is itself retiring).
function scanProjectForRetiredTableDdl({ config, projectRoot }) {
  const roots = Array.isArray(config.roots) && config.roots.length ? config.roots : ['.'];
  const excludes = Array.isArray(config.exclude) ? config.exclude : [];
  const failures = [];
  for (const file of collectFiles(projectRoot, roots)) {
    const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
    if (excludes.some(pattern => matchesPath(rel, pattern))) continue;
    if (rel.startsWith(RETIRED_MIGRATIONS_DIR) || rel.includes(`/${RETIRED_MIGRATIONS_DIR}`)) continue;
    let source;
    try {
      source = readLintSource(file);
    } catch (error) {
      if (isVanished(error)) continue;
      throw error;
    }
    for (const hit of scanFileForRetiredTableDdl(source, CTM_RETIRED_HISTORY_TABLES)) {
      failures.push(`${rel}:${hit.line}: ensureTableSchema('${hit.table}') recreates a retired table outside lib/migrations/ -- delete the call or move it into the migration that retired it`);
    }
  }
  return failures;
}

// Inventory write-capable better-sqlite3-style constructors. This lives beside
// the DDL scanner because both enforce storage ownership and share its
// comment-safe source view. It intentionally recognizes constructor aliases that
// end in Database/Sqlite/SQLite; a constructor call containing `readonly: true`
// in its bounded argument text is a reader and therefore not returned.
function scanSqliteWriterOpeners(source) {
  const stripped = stripComments(source);
  const starts = lineStarts(source);
  const sites = [];
  const pattern = /\bnew\s+([A-Za-z_$][\w$]*(?:Database|Sqlite|SQLite)|Database)\s*\(/g;
  let match;
  while ((match = pattern.exec(stripped))) {
    let depth = 1;
    let quote = '';
    let escaped = false;
    let end = pattern.lastIndex;
    for (; end < stripped.length && depth > 0; end += 1) {
      const char = stripped[end];
      if (quote) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === quote) quote = '';
        continue;
      }
      if (char === "'" || char === '"' || char === '`') quote = char;
      else if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
    }
    const callText = stripped.slice(match.index, end);
    if (/\breadonly\s*:\s*true\b/.test(callText)) continue;
    sites.push({ callee: match[1], line: lineNumber(starts, match.index) });
  }
  return sites;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: ddl-outside-runner-lint.js --config <path> [--write-baseline|--ratchet|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const rootOverride = process.env.DDL_OUTSIDE_RUNNER_LINT_ROOT;
  const projectRoot = rootOverride
    ? path.resolve(rootOverride)
    : path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'ddl-outside-runner-baseline.json');
  return { config, configPath, projectRoot, baselinePath };
}

function scanProject({ config, projectRoot }) {
  const roots = Array.isArray(config.roots) && config.roots.length ? config.roots : ['.'];
  const excludes = Array.isArray(config.exclude) ? config.exclude : [];
  const sanctioned = Array.isArray(config.sanctioned) ? config.sanctioned : [];
  const skip = [...excludes, ...sanctioned];
  const results = {};
  for (const file of collectFiles(projectRoot, roots)) {
    const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
    if (skip.some(pattern => matchesPath(rel, pattern))) continue;
    let source;
    try {
      source = readLintSource(file);
    } catch (error) {
      if (isVanished(error)) continue;
      throw error;
    }
    const scan = scanFileForDdl(source);
    if (scan.count > 0) results[rel] = scan;
  }
  return results;
}

function baselineFromScan(scan) {
  const files = {};
  for (const rel of Object.keys(scan).sort()) files[rel] = scan[rel].count;
  return { version: 1, files };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readBaseline(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || !parsed.files || typeof parsed.files !== 'object') {
    throw new Error(`invalid ddl-outside-runner baseline: ${file}`);
  }
  return parsed;
}

function violations(scan, baseline) {
  const failures = [];
  for (const [rel, entry] of Object.entries(scan)) {
    const count = entry.count;
    if (!(rel in baseline.files)) {
      failures.push(`${rel}: new out-of-band DDL file (count ${count}); lines ${entry.lines.join(', ')}; not sanctioned or frozen in the ddl-outside-runner baseline -- see ${DOC_REFERENCE}`);
      continue;
    }
    const ceiling = Number(baseline.files[rel]) || 0;
    if (count > ceiling) {
      failures.push(`${rel}: DDL count ${count} exceeds ceiling ${ceiling} (delta +${count - ceiling}); lines ${entry.lines.join(', ')}; see ${DOC_REFERENCE}`);
    }
  }
  return failures;
}

function report(scan) {
  let total = 0;
  const rows = Object.entries(scan).map(([rel, entry]) => {
    total += entry.count;
    return { rel, count: entry.count, lines: entry.lines };
  });
  process.stdout.write('[ddl-outside-runner-lint] inventory\n');
  process.stdout.write(`  total DDL statements outside runner: ${total}\n`);
  process.stdout.write(`  files with findings: ${rows.length}\n`);
  for (const row of rows.sort((a, b) => a.rel.localeCompare(b.rel))) {
    process.stdout.write(`    ${row.rel}: ${row.count} (lines ${row.lines.join(', ')})\n`);
  }
  process.stdout.write('  top files:\n');
  for (const row of [...rows].sort((a, b) => b.count - a.count || a.rel.localeCompare(b.rel)).slice(0, 20)) {
    process.stdout.write(`    ${row.count} ${row.rel}\n`);
  }
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--write-baseline', '--ratchet', '--report', '--relocate-baseline'].filter(mode => args.includes(mode));
  if (modes.length > 1) {
    throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);
  }
  const context = loadConfig(args);
  if (args.includes('--write-baseline') || args.includes('--ratchet')) {
    assertMutableBaselineContained(context);
  }

  // Hard invariant: never satisfied by --write-baseline/--ratchet/--report.
  const retiredTableFailures = scanProjectForRetiredTableDdl(context);
  if (retiredTableFailures.length) {
    process.stderr.write(`[ddl-outside-runner-lint] failed (retired-table resurrection)\n  - ${retiredTableFailures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }

  const scan = scanProject(context);

  if (args.includes('--report')) {
    report(scan);
    return;
  }

  if (args.includes('--write-baseline')) {
    writeJson(context.baselinePath, baselineFromScan(scan));
    process.stdout.write(`[ddl-outside-runner-lint] wrote baseline ${path.relative(context.projectRoot, context.baselinePath)}\n`);
    return;
  }

  if (args.includes('--relocate-baseline')) {
    // The shared relocation arithmetic, through packages/ctm/lib/baseline-relocation.js.
    const counts = Object.fromEntries(Object.entries(scan).map(([rel, entry]) => [rel, entry.count]));
    const next = relocateCountBaseline(readBaseline(context.baselinePath), counts, option(args, '--relocate-baseline'));
    writeJson(context.baselinePath, next);
    process.stdout.write(`[ddl-outside-runner-lint] relocated baseline ${path.relative(context.projectRoot, context.baselinePath)}\n`);
    return;
  }

  const baseline = readBaseline(context.baselinePath);
  const failures = violations(scan, baseline);
  if (failures.length) {
    process.stderr.write(`[ddl-outside-runner-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }

  for (const [rel, ceiling] of Object.entries(baseline.files)) {
    const count = scan[rel]?.count || 0;
    const allowed = Number(ceiling) || 0;
    if (count < allowed) {
      process.stdout.write(`[ddl-outside-runner-lint] ${rel} below ceiling: ${count} < ${allowed} (re-freeze with --write-baseline to ratchet down)\n`);
    }
  }

  if (args.includes('--ratchet')) {
    writeJson(context.baselinePath, baselineFromScan(scan));
    process.stdout.write('[ddl-outside-runner-lint] ratcheted baseline downward\n');
  } else {
    process.stdout.write(`[ddl-outside-runner-lint] ok (${Object.keys(scan).length} files with findings)\n`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[ddl-outside-runner-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  relocateCountBaseline,
  scanFileForDdl,
  scanSqliteWriterOpeners,
  scanFileForRetiredTableDdl,
  scanProjectForRetiredTableDdl,
  findLiteralSpans,
  DDL_PATTERN,
};
