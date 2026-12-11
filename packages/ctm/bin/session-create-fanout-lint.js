#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const walk = require('acorn-walk');
const { isSplitLoader, splitSourceFiles, readSplitSource } = require('../lib/split-logical-source');

const MAX_LINES = 800;
const MAX_FANOUT = 20;
const BUILTINS = new Set([
  'Array', 'Buffer', 'Date', 'Error', 'JSON', 'Map', 'Math', 'Number', 'Object', 'Promise',
  'RegExp', 'Set', 'String', 'TypeError', 'URL', 'clearTimeout', 'console', 'parseInt',
  'queueMicrotask', 'setImmediate', 'setTimeout', 'undefined',
]);
// handleCreate's declaration line, as acorn's FunctionDeclaration sees it (the same shape
// round3-target-lint measures server.js with). Used to pick the entry program that holds it.
const HANDLE_CREATE_DECL_RE = /(?:^|\n)\s*(?:async\s+)?function\s+handleCreate\s*\(/;

function addPattern(pattern, names) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') { names.add(pattern.name); return; }
  if (pattern.type === 'RestElement') return addPattern(pattern.argument, names);
  if (pattern.type === 'AssignmentPattern') return addPattern(pattern.left, names);
  if (pattern.type === 'ArrayPattern') return pattern.elements.forEach((item) => addPattern(item, names));
  if (pattern.type === 'ObjectPattern') {
    return pattern.properties.forEach((item) => addPattern(item.type === 'RestElement' ? item.argument : item.value, names));
  }
}

function analyzeSource(source) {
  const ast = acorn.parse(source, {
    ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, locations: true,
  });
  const fn = ast.body.find((node) => node.type === 'FunctionDeclaration' && node.id?.name === 'handleCreate');
  if (!fn) throw new Error('handleCreate function not found');
  const locals = new Set();
  for (const param of fn.params) addPattern(param, locals);
  walk.full(fn.body, (node) => {
    if (node.type === 'VariableDeclarator') addPattern(node.id, locals);
    else if (node.type === 'FunctionDeclaration' && node.id) locals.add(node.id.name);
  });
  const dependencies = new Set();
  walk.full(fn.body, (node) => {
    if (node.type !== 'CallExpression' && node.type !== 'NewExpression') return;
    let callee = node.callee;
    while (callee && (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression')) {
      callee = callee.object;
    }
    if (callee?.type === 'Identifier' && !locals.has(callee.name) && !BUILTINS.has(callee.name)) {
      dependencies.add(callee.name);
    }
  });
  return {
    lines: fn.loc.end.line - fn.loc.start.line + 1,
    dependencies: [...dependencies].sort(),
  };
}

function validateAnalysis(analysis, limits = {}) {
  const maxLines = Number(limits.maxLines || MAX_LINES);
  const maxFanout = Number(limits.maxFanout || MAX_FANOUT);
  const errors = [];
  if (analysis.lines > maxLines) errors.push(`handleCreate spans ${analysis.lines} lines (max ${maxLines})`);
  if (analysis.dependencies.length > maxFanout) {
    errors.push(`handleCreate fan-out is ${analysis.dependencies.length} (max ${maxFanout}): ${analysis.dependencies.join(', ')}`);
  }
  return errors;
}

// After the split, server.js is an 82-line LOADER -- reading it by path would parse
// 82 lines of requires and throw "handleCreate function not found". readSplitSource() returns the
// split source (server/state.js + server/parts/* + server/init/*, in load order) for a loader, and
// the file's own text on an unsplit tree.
//
// The split source is NOT one parseable program: every emitted part redeclares its
// `const X = require('...')` prologue and the plan's pure consts, and a repeated `const` is a
// SyntaxError ("Identifier 'S' has already been declared"). So a split entry is parsed PART BY
// PART and the rule is applied to the program that holds the declaration -- which is exactly where
// the split put handleCreate (server/parts/34-api-resume.js), a top-level declaration of its part.
// On an unsplit entry this is the single program it always was.
function entryPrograms(file) {
  const source = fs.readFileSync(file, 'utf8');
  if (!isSplitLoader(source)) return [readSplitSource(file)];
  return splitSourceFiles(file).map((part) => readSplitSource(part));
}

function analyzeEntry(file) {
  const programs = entryPrograms(file);
  const program = programs.find((text) => HANDLE_CREATE_DECL_RE.test(text));
  if (!program) throw new Error(`handleCreate function not found (${programs.length} program(s) scanned)`);
  return analyzeSource(program);
}

function main() {
  const file = path.resolve(__dirname, '..', 'server.js');
  const analysis = analyzeEntry(file);
  const errors = validateAnalysis(analysis);
  if (errors.length) {
    console.error(`[session-create-fanout-lint] failed\n  - ${errors.join('\n  - ')}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[session-create-fanout-lint] ok (${analysis.lines} lines, ${analysis.dependencies.length}/${MAX_FANOUT} call roots)`);
}

if (require.main === module) main();
module.exports = { analyzeSource, analyzeEntry, entryPrograms, validateAnalysis, MAX_LINES, MAX_FANOUT };
