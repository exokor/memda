#!/usr/bin/env node
'use strict';

// Codex version-pin and approval-authority lint.
//
// Two failure modes re-create the same outage, in which lib/harness-model-profile.js refuses
// a Codex lead route for a version literal that does not match the installed binary, and they are
// caught separately here:
//  1. a version LITERAL outside lib/codex-harness-qualification.js (the one file that records what
//     was measured), and
//  2. a runtime REFERENCE to the historical table or its predicates -- isQualifiedCodexVersion,
//     codexQualification, CODEX_QUALIFIED_VERSIONS, LATEST_QUALIFIED_CODEX_VERSION,
//     CODEX_QUALIFIED_FLOOR -- which turns a measurement record back into an approval gate.
//
// Comments never trip it (the literal walk visits tokens, the reference walk visits AST nodes
// without comments): the measurement notes in lib/history-transition-read-op.js,
// lib/codex-native-history-prefix.js and lib/harness-history-transition.js record what was measured
// ON a version and stay legal. The adapter/receipt identity constants (CODEX_CONTROL_ADAPTER,
// CODEX_COMPACTION_SCHEMA_RECEIPT, CODEX_PRE_TURN_COMPACTION_SCHEMA) carry no version and are not
// forbidden.
//
// Usage:
//   node tools/codex-version-literal-lint.js [--lib <dir>] [--quiet]
// Exit 0 when clean, 1 listing `file:line: <literal>` for every code token that matches and
// `file:line: <identifier>` for every runtime reference to the historical table.

const fs = require('node:fs');
const path = require('node:path');

let acorn = null;
try {
  acorn = require('../node_modules/acorn');
} catch (_ctm) { /* expected: a checkout without the package dependencies installed; try the root copy */
  try { acorn = require('acorn'); } catch (_root) { acorn = null; /* expected: reported below */ }
}
if (!acorn) {
  process.stderr.write('[codex-version-literal-lint] FATAL: acorn is not installed in packages/ctm/node_modules\n');
  process.exit(2);
}

// The one file allowed to write a version literal.
const OWNER_BASENAME = 'codex-harness-qualification.js';
// Names that only that historical diagnostic module may reference. A runtime file that
// reads one of them is restoring per-version approval, whatever it does with the result.
const FORBIDDEN_IDENTIFIERS = Object.freeze([
  'isQualifiedCodexVersion',
  'codexQualification',
  'CODEX_QUALIFIED_VERSIONS',
  'LATEST_QUALIFIED_CODEX_VERSION',
  'CODEX_QUALIFIED_FLOOR',
]);
const FORBIDDEN_SET = new Set(FORBIDDEN_IDENTIFIERS);
// `0.16x.y` — a Codex 0.x version. Anchored on word boundaries so a longer digit run
// (e.g. `10.162.1`) is not a match.
const VERSION_LITERAL = /\b0\.1\d\d\.\d+\b/g;
const EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
// What to do instead of one of the above: the fix is never another list.
const AUTHORITY_HINT = 'runtime code may not read the historical qualified-version table; validate the concrete operation (catalog echo probe, history record scan, app-server RPC result) instead';

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function walk(current, files = []) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return files; // expected: raced with a concurrent test teardown
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

// A line index so a hit reports its 1-based line. Comments are never visited: only tokens are.
function lineIndex(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid; else high = mid - 1;
    }
    return low + 1;
  };
}

// The literal text a CODE token carries: string literals by value, template quasis and numeric
// literals by their source slice, and regex literals by their pattern with escapes unwound (a
// `/^0\.162\.1/` matcher pins a version just as hard as the string does). `raw` is the file text.
function tokenText(token, raw) {
  const tt = acorn.tokTypes;
  if (token.type === tt.string) return String(token.value);
  if (token.type === tt.template || token.type === tt.num) return raw.slice(token.start, token.end);
  if (token.type === tt.regexp) return String((token.value && token.value.pattern) || '').replace(/\\(.)/g, '$1');
  return null;
}

function tokenize(source) {
  const options = { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, locations: false };
  try {
    return collect(acorn.tokenizer(source, options));
  } catch (scriptError) {
    // An ES module lives in this tree only as an exception; retry as a module so the walk
    // never silently skips a file.
    try {
      return collect(acorn.tokenizer(source, { ...options, sourceType: 'module' }));
    } catch {
      throw scriptError;
    }
  }
}

function collect(tokenizer) {
  const tokens = [];
  for (;;) {
    const token = tokenizer.getToken();
    tokens.push(token);
    if (token.type === acorn.tokTypes.eof) return tokens;
  }
}

// { line, literal } for every code token in `source` carrying a Codex version literal.
function scanSource(source) {
  const lineOf = lineIndex(source);
  const hits = [];
  for (const token of tokenize(source)) {
    const text = tokenText(token, source);
    if (text === null) continue;
    VERSION_LITERAL.lastIndex = 0;
    let match;
    while ((match = VERSION_LITERAL.exec(text))) {
      // Offset the match inside the token so the reported line is the literal's own line
      // (a multi-line template literal is the only way these can differ).
      hits.push({ line: lineOf(token.start + match.index), literal: match[0] });
    }
  }
  return hits;
}

// Parse `source` for the reference walk. A lib file that acorn tokenizes parses too; if it does
// not, the caller sees the parse error rather than a silently empty scan (fail closed). The module
// retry mirrors tokenize(): one ES module in this tree must not be skipped.
function parseSource(source) {
  const options = { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true };
  try {
    return acorn.parse(source, options);
  } catch (scriptError) {
    try {
      return acorn.parse(source, { ...options, sourceType: 'module' });
    } catch {
      throw scriptError;
    }
  }
}

// The static string a computed member or property key carries, or null. Handles both
// `obj['CODEX_QUALIFIED_FLOOR']` and the no-substitution ``obj[`CODEX_QUALIFIED_FLOOR`]``.
function staticKeyName(node) {
  if (!node) return null;
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : null;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

// { line, name } for every reference to a forbidden historical-table name in `source`: any
// Identifier (a direct call, an aliased destructuring key, a shorthand property, an import
// specifier), any computed member whose key is that exact static string, and any property key
// written as one (quoted or computed: `{ 'codexQualification': x }`, `{ ['isQualifiedCodexVersion']: x }`).
// Comments are not AST nodes, so a comment may still name the table it is explaining, and a bare
// standalone string is data, not a reference.
function scanForbiddenSource(source) {
  const lineOf = lineIndex(source);
  const hits = new Map();
  const record = (node, name) => {
    // A shorthand destructure (`const { codexQualification } = …`) is one reference carried by two
    // nodes (key and value); report the line once.
    const key = `${lineOf(node.start)}:${name}`;
    if (!hits.has(key)) hits.set(key, { line: lineOf(node.start), name });
  };
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'Identifier' && FORBIDDEN_SET.has(node.name)) {
      record(node, node.name);
    } else if (node.type === 'MemberExpression' && node.computed) {
      const name = staticKeyName(node.property);
      if (name !== null && FORBIDDEN_SET.has(name)) record(node.property, name);
    } else if (node.type === 'Property') {
      // A static key on a property or destructuring pattern. A plain identifier key is already
      // recorded by the Identifier branch above; `record`'s line:name dedupe keeps a shorthand
      // destructure (`{ codexQualification }`) at one hit per line.
      const name = staticKeyName(node.key);
      if (name !== null && FORBIDDEN_SET.has(name)) record(node.key, name);
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === 'string') visit(child);
      } else if (value && typeof value.type === 'string') visit(value);
    }
  };
  visit(parseSource(source));
  return [...hits.values()].sort((a, b) => (a.line - b.line) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// Every Codex version literal and every runtime reference to the historical table in `root`,
// reported as `<file>:<line>: <literal>` / `<file>:<line>: <identifier>` relative to the repository
// when the root is inside it. Only the exact root-level OWNER_BASENAME is exempt -- a nested file
// with the same basename is scanned like any other.
function lintTree(root) {
  const repoRoot = path.resolve(__dirname, '..');
  const resolvedRoot = path.resolve(root);
  const relRoot = path.relative(repoRoot, resolvedRoot).split(path.sep).join('/');
  const displayPath = (file) => {
    const rel = path.relative(resolvedRoot, file).split(path.sep).join('/');
    return relRoot.startsWith('..') || path.isAbsolute(relRoot) ? rel : `${relRoot}/${rel}`;
  };
  const failures = [];
  let scanned = 0;
  let literals = 0;
  let references = 0;
  for (const file of walk(resolvedRoot)) {
    // Exactly the scan root's own OWNER_BASENAME is exempt (the historical table module). A nested
    // file with the same basename is scanned like any other, so a second copy cannot hide a gate.
    if (path.relative(resolvedRoot, file) === OWNER_BASENAME) continue;
    scanned += 1;
    const source = fs.readFileSync(file, 'utf8');
    const found = [
      ...scanSource(source).map((hit) => ({ line: hit.line, literal: hit.literal,
        message: `${displayPath(file)}:${hit.line}: ${hit.literal}` })),
      ...scanForbiddenSource(source).map((hit) => ({ line: hit.line, name: hit.name,
        message: `${displayPath(file)}:${hit.line}: ${hit.name} (${AUTHORITY_HINT})` })),
    ].sort((a, b) => (a.line - b.line) || (a.message < b.message ? -1 : a.message > b.message ? 1 : 0));
    for (const hit of found) {
      if (hit.literal) { literals += 1; failures.push({ file: displayPath(file), line: hit.line, literal: hit.literal, message: hit.message }); continue; }
      references += 1;
      failures.push({ file: displayPath(file), line: hit.line, identifier: hit.name, message: hit.message });
    }
  }
  return { scanned, failures, literals, references };
}

function main() {
  const args = process.argv.slice(2);
  const root = path.resolve(option(args, '--lib') || path.join(__dirname, '..', 'packages', 'ctm', 'lib'));
  if (!fs.existsSync(root)) {
    process.stderr.write(`[codex-version-literal-lint] scan root does not exist: ${root}\n`);
    process.exitCode = 1;
    return;
  }
  const { scanned, failures, literals, references } = lintTree(root);
  if (failures.length) {
    process.stderr.write(`[codex-version-literal-lint] failed -- ${literals} Codex version literal(s) `
      + `and ${references} runtime reference(s) to the historical table outside lib/${OWNER_BASENAME}\n`);
    for (const failure of failures) process.stderr.write(`  - ${failure.message}\n`);
    process.stderr.write('  the historical table is diagnostic evidence, never admission: validate the concrete operation\n');
    process.stderr.write('  (the catalog echo probe, the history record scanner, the app-server RPC result) instead of pinning\n');
    process.stderr.write(`  a Codex release or importing its list (only lib/${OWNER_BASENAME} may carry a version literal)\n`);
    process.exitCode = 1;
    return;
  }
  if (!args.includes('--quiet')) {
    process.stdout.write(`[codex-version-literal-lint] ok (${scanned} files scanned, 0 version literals and `
      + `0 historical-table references outside lib/${OWNER_BASENAME})\n`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[codex-version-literal-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  scanSource, scanForbiddenSource, lintTree, VERSION_LITERAL, OWNER_BASENAME,
  FORBIDDEN_IDENTIFIERS, AUTHORITY_HINT,
};
