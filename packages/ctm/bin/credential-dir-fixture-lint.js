#!/usr/bin/env node
'use strict';

// An endpoint-protection rule can terminate the
// whole CTM causality group the moment a node process CREATES a credential directory (".ssh/",
// ".aws/", …) under tmp. Test fixtures doing exactly that caused process kills
// They were removed. This lint keeps it that way: the pre-commit gate refuses a new one.
//
// Rule (AST, not grep -- a segment in a comment or in unrelated prose must never trip it):
// inside packages/ctm/{tests,tests-integration,tests-e2e}/**/*.js, a STRING LITERAL (or a
// TemplateLiteral quasi) is a hit when it either
//   * equals a forbidden segment (".ssh"), or
//   * contains "/<segment>/", ends with "/<segment>", or starts with "<segment>/",
// AND the literal is an argument AT ANY DEPTH of a CREATING call whose callee ends with one of
//   mkdirSync, mkdir, writeFileSync, writeFile, symlinkSync, symlink,
//   cpSync, copyFileSync, openSync, mkdtempSync, mkdtemp
// (the walk climbs only through CallExpression arguments, ArrayExpression elements,
// BinaryExpression '+', and TemplateLiteral expressions).
// A literal handed to anything else -- isSensitive(path.join(home, '.ssh/config')), assert.equal(x, '.ssh')
// -- is NOT a hit: those are pure-string assertions, and the fixtures that write the directory
// are the ones that kill us.
//
// Allow-list: a hit whose line carries a trailing `// ctm-allow credential-dir-fixture: <reason>`
// comment is reported as `allowed` and does not fail (the one deliberate case today is
// tests-integration/ctm-dev-launcher.test.js creating `Library/Keychains`).
//
// Output: one line per hit `relative/path.js:LINE  <segment>  <callee>  [allowed]`, then
// `credential-dir-fixture-lint: N hit(s), M allowed`; exit 1 iff N - M > 0.
//
// Baseline is zero: no ratchet JSON, no flags, no env vars.

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const walk = require('acorn-walk');
const { SENSITIVE_SEGMENTS } = require('../lib/session-path-grant');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['tests', 'tests-integration', 'tests-e2e'];
// `.git` is a virtual directory, never a credential store: creating one in a fixture is harmless.
const FORBIDDEN_SEGMENTS = SENSITIVE_SEGMENTS.filter((segment) => segment !== '.git');
// Only calls that CREATE something are listed: a bare path.join(home, '.ssh') builds a string a
// test may stat, assert on or hand to the deny list; it writes nothing, so it is not a hit. A join
// nested inside a creating call is still found, because the climb passes through non-matching calls.
const CALLEE_SUFFIXES = ['mkdirSync', 'mkdir', 'writeFileSync', 'writeFile',
  'symlinkSync', 'symlink', 'cpSync', 'copyFileSync', 'openSync', 'mkdtempSync', 'mkdtemp'];
const ALLOW_MARKER = 'ctm-allow credential-dir-fixture:';
const PARSE_OPTIONS = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  locations: true,
  allowHashBang: true,
};

function listJsFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue; // RETHROW-free: a vanished scan dir is an empty scan
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        out.push(full);
      }
    }
  }
  return out;
}

function parseWithComments(source) {
  const comments = [];
  let ast;
  try {
    ast = acorn.parse(source, { ...PARSE_OPTIONS, onComment: comments });
  } catch {
    // RETRY as a module: an ESM test must not escape the rule by failing to parse as a script.
    comments.length = 0;
    ast = acorn.parse(source, { ...PARSE_OPTIONS, sourceType: 'module', onComment: comments });
  }
  return { ast, comments };
}

// Cheap superset prefilter (parse cost, not detection): a literal can only match a segment if the
// segment text appears in the source at all. Same pattern as session-host-kill-lint's marker check.
function mentionsForbiddenSegment(text) {
  return FORBIDDEN_SEGMENTS.some((segment) => text.includes(segment));
}

// The forbidden segment this string spells out, or null. Boundary forms are exactly the rule's:
// the whole string, an inner "/<segment>/", a trailing "/<segment>", or a leading "<segment>/".
function forbiddenSegmentIn(value) {
  if (typeof value !== 'string' || !value) return null;
  for (const segment of FORBIDDEN_SEGMENTS) {
    if (value === segment
      || value.includes(`/${segment}/`)
      || value.endsWith(`/${segment}`)
      || value.startsWith(`${segment}/`)) return segment;
  }
  return null;
}

function calleeName(callee) {
  if (!callee) return '';
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression') {
    if (callee.property && callee.property.type === 'Identifier' && !callee.computed) return callee.property.name;
    if (callee.property && callee.property.type === 'Literal' && typeof callee.property.value === 'string') return callee.property.value;
  }
  return '';
}

function calleeMatches(callee) {
  const name = calleeName(callee);
  return name.length > 0 && CALLEE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

// The call the literal reaches by climbing ONLY the rule's edges: CallExpression arguments (any
// position, matching or not), ArrayExpression elements, BinaryExpression '+', and TemplateLiteral
// expressions. Any other parent ends the climb (the best match so far is returned). When several
// listed calls nest -- `fs.mkdirSync(path.join(home, '.ssh'))` -- the OUTERMOST one is reported
// (`mkdirSync`), because that is the call that does the creating.
function enclosingForbiddenCall(ancestors) {
  let matched = null;
  for (let i = ancestors.length - 2; i >= 0; i -= 1) {
    const child = ancestors[i + 1];
    const parent = ancestors[i];
    if (parent.type === 'CallExpression') {
      if (parent.arguments.includes(child)) {
        if (calleeMatches(parent.callee)) matched = parent;
        continue; // an argument of a NON-matching call may still sit inside a matching one
      }
      return matched; // we are the callee, not an argument: nothing above can claim us
    }
    if (parent.type === 'ArrayExpression') {
      if (parent.elements.includes(child)) continue;
      return matched;
    }
    if (parent.type === 'BinaryExpression') {
      if (parent.operator === '+' && (parent.left === child || parent.right === child)) continue;
      return matched;
    }
    if (parent.type === 'TemplateLiteral') {
      if (parent.expressions.includes(child) || parent.quasis.includes(child)) continue;
      return matched;
    }
    return matched;
  }
  return matched;
}

function hasAllowAnnotation(comments, literalEnd, line) {
  return comments.some((comment) => comment.type === 'Line'
    && comment.loc.start.line === line
    && comment.start >= literalEnd
    && comment.value.trim().startsWith(ALLOW_MARKER));
}

function pushHit(hits, { segment, callee, line, sourcePath, comments, literalEnd }) {
  hits.push({
    file: sourcePath,
    line,
    segment,
    callee,
    allowed: hasAllowAnnotation(comments, literalEnd, line),
  });
}

// Returns [] when the source has nothing to check or passes.
function lintSource(source, { sourcePath = '<source>' } = {}) {
  const text = String(source || '');
  if (!mentionsForbiddenSegment(text)) return [];
  const { ast, comments } = parseWithComments(text);
  const hits = [];

  walk.ancestor(ast, {
    Literal(node, _state, ancestors) {
      if (typeof node.value !== 'string') return;
      const segment = forbiddenSegmentIn(node.value);
      if (!segment) return;
      const call = enclosingForbiddenCall(ancestors || []);
      if (!call) return;
      pushHit(hits, {
        segment,
        callee: calleeName(call.callee),
        line: node.loc.start.line,
        sourcePath,
        comments,
        literalEnd: node.end,
      });
    },
    TemplateLiteral(node, _state, ancestors) {
      for (const quasi of node.quasis) {
        const segment = forbiddenSegmentIn(quasi.value.cooked == null ? quasi.value.raw : quasi.value.cooked);
        if (!segment) continue;
        const call = enclosingForbiddenCall(ancestors || []);
        if (!call) continue;
        pushHit(hits, {
          segment,
          callee: calleeName(call.callee),
          line: quasi.loc.start.line,
          sourcePath,
          comments,
          literalEnd: quasi.end,
        });
      }
    },
  });

  return hits.sort((a, b) => a.line - b.line);
}

function lintTree(root = ROOT) {
  const hits = [];
  for (const dir of SCAN_DIRS) {
    for (const file of listJsFiles(path.join(root, dir))) {
      const source = fs.readFileSync(file, 'utf8');
      if (!mentionsForbiddenSegment(source)) continue;
      hits.push(...lintSource(source, { sourcePath: path.relative(root, file) }));
    }
  }
  return hits.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
}

function formatHit(hit) {
  return `${hit.file}:${hit.line}  ${hit.segment}  ${hit.callee}${hit.allowed ? '  [allowed]' : ''}`;
}

function main() {
  const hits = lintTree(ROOT);
  for (const hit of hits) process.stdout.write(`${formatHit(hit)}\n`);
  const allowed = hits.filter((hit) => hit.allowed).length;
  process.stdout.write(`credential-dir-fixture-lint: ${hits.length} hit(s), ${allowed} allowed\n`);
  if (hits.length - allowed > 0) process.exitCode = 1;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[credential-dir-fixture-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  lintSource,
  lintTree,
  listJsFiles,
  mentionsForbiddenSegment,
  forbiddenSegmentIn,
  calleeMatches,
  formatHit,
  ROOT,
  SCAN_DIRS,
  FORBIDDEN_SEGMENTS,
  CALLEE_SUFFIXES,
  ALLOW_MARKER,
};
