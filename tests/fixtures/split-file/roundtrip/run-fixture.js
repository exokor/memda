#!/usr/bin/env node
'use strict';

// Run one round-trip fixture and print a deterministic JSON of its observable behaviour.
//
//   node tests/fixtures/split-file/roundtrip/run-fixture.js <entry.js>
//
// The test runs this against the fixture BEFORE the split and again against the same path AFTER the
// split, and asserts the two JSON documents are deep-equal. Nothing here may print an absolute path:
// both runs happen in the same directory so `__dirname` is the same string on both sides.
//
// It also carries the two pieces of test scaffolding both split-file test files need, so neither has
// to depend on the splitter's tools/split-file/analyze.js + plan.js (which may not exist yet)
//   analyzeFixture(source)      -> the Model contract, built with acorn for the fixture subset
//   planFromSpec({...})         -> a hand-specified Plan (part membership + state lists)
// These are test scaffolding, not the splitter: the production analyzer is tools/split-file/analyze.js.

const path = require('node:path');
const crypto = require('node:crypto');
const { projectDirs } = require('../../../../tools/lib-repo-layout.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

let acorn = null;
try {
  // acorn is installed in the CTM package's own node_modules in this checkout and hoisted to the
  // repository root by the OSS export's npm workspace: resolve it by NAME from the layout's
  // directories, so neither a literal package name nor a literal depth is spelled here.
  acorn = require(require.resolve('acorn', { paths: [path.join(REPO_ROOT, projectDirs(REPO_ROOT).ctm), REPO_ROOT] }));
} catch (_missing) { /* expected: reported on first use */ }

const PARSE_OPTIONS = { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, locations: true };
const MODULE_NAMES = new Set(['__dirname', '__filename', 'module', 'exports', 'require']);

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// --- Model construction (fixture subset of the analyzer's contract) -------------------------------------

function isPureInitializer(node) {
  if (!node) return false;
  if (node.type === 'Literal') return true;
  if (node.type === 'TemplateLiteral') return node.expressions.length === 0;
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
    const argument = node.arguments[0];
    if (!argument || argument.type !== 'Literal' || typeof argument.value !== 'string') return false;
    return argument.value.startsWith('node:') || !argument.value.startsWith('.');
  }
  return false;
}

function patternNames(node, out = []) {
  if (!node) return out;
  if (node.type === 'Identifier') out.push(node.name);
  else if (node.type === 'ObjectPattern') for (const property of node.properties) patternNames(property.value, out);
  else if (node.type === 'ArrayPattern') for (const element of node.elements) patternNames(element, out);
  else if (node.type === 'AssignmentPattern') patternNames(node.left, out);
  else if (node.type === 'RestElement') patternNames(node.argument, out);
  return out;
}

function collect(node, sink) {
  if (!node || typeof node.type !== 'string') return;
  const ref = (target, role) => {
    if (MODULE_NAMES.has(target.name)) sink.moduleRefs.push({ name: target.name, start: target.start, end: target.end });
    else sink.refs.push({ name: target.name, start: target.start, end: target.end, role });
  };
  switch (node.type) {
    case 'Identifier':
      ref(node, 'read');
      return;
    case 'MemberExpression':
      if (node.object.type === 'Identifier' && node.object.name === 'require') {
        sink.moduleRefs.push({ name: 'require', start: node.start, end: node.end });
        return;
      }
      if (!node.computed && node.object.type === 'Identifier' && node.object.name === 'module'
          && node.property.type === 'Identifier' && node.property.name === 'exports') {
        sink.moduleRefs.push({ name: 'module', start: node.start, end: node.end });
        return;
      }
      collect(node.object, sink);
      if (node.computed) collect(node.property, sink);
      return;
    case 'CallExpression':
      if (node.callee.type === 'Identifier' && node.callee.name === 'require'
          && node.arguments.length === 1 && node.arguments[0].type === 'Literal'
          && typeof node.arguments[0].value === 'string') {
        // The Model contract: the span is the `require` IDENTIFIER, and `specifier` is the literal's
        // decoded value. The rewriter locates the literal by scanning forward from the span.
        sink.moduleRefs.push({ name: 'require', start: node.callee.start, end: node.callee.end, specifier: node.arguments[0].value });
        return;
      }
      collect(node.callee, sink);
      for (const argument of node.arguments) collect(argument, sink);
      return;
    case 'Property':
      if (node.shorthand && node.value.type === 'Identifier') {
        // A module-seam global in shorthand position (`{ __dirname }`) is a moduleRef that keeps its key
        // (the production analyzer reports it with role 'shorthand'; rewrite-ops emits `__dirname: S.__dirname`).
        if (MODULE_NAMES.has(node.value.name)) sink.moduleRefs.push({ name: node.value.name, start: node.value.start, end: node.value.end, role: 'shorthand' });
        else sink.refs.push({ name: node.value.name, start: node.start, end: node.end, role: 'shorthand' });
        return;
      }
      if (node.computed) collect(node.key, sink);
      collect(node.value, sink);
      return;
    case 'AssignmentExpression':
      if (node.left.type === 'Identifier') ref(node.left, 'write');
      else collect(node.left, sink);
      collect(node.right, sink);
      return;
    case 'UpdateExpression':
      if (node.argument.type === 'Identifier') ref(node.argument, 'update');
      else collect(node.argument, sink);
      return;
    case 'UnaryExpression':
      if (node.operator === 'typeof' && node.argument.type === 'Identifier') {
        ref(node.argument, 'typeof');
        return;
      }
      collect(node.argument, sink);
      return;
    case 'VariableDeclarator':
      if (node.init) collect(node.init, sink);
      return;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      for (const parameter of node.params) collectDefaults(parameter, sink);
      collect(node.body, sink);
      return;
    case 'LabeledStatement':
      collect(node.body, sink);
      return;
    default: {
      for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
        const value = node[key];
        if (Array.isArray(value)) { for (const child of value) collect(child, sink); }
        else if (value && typeof value.type === 'string') collect(value, sink);
      }
    }
  }
}

// A default value in a parameter list is evaluated, so its references are real references.
function collectDefaults(node, sink) {
  if (!node) return;
  if (node.type === 'AssignmentPattern') collect(node.right, sink);
  else if (node.type === 'ObjectPattern') for (const property of node.properties) collectDefaults(property.value, sink);
  else if (node.type === 'ArrayPattern') for (const element of node.elements) collectDefaults(element, sink);
}

function directiveText(source, node) {
  return source.slice(node.start, node.end);
}

// Line number of an arbitrary byte offset, 1-based, over a prebuilt line-start table.
function lineOfOffset(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  const target = Math.max(0, offset);
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= target) low = mid; else high = mid - 1;
  }
  return low + 1;
}

function lineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function analyzeFixture(source) {
  if (!acorn) throw new Error('analyzeFixture: acorn is not installed in the CTM package node_modules');
  const ast = acorn.parse(source, PARSE_OPTIONS);
  const starts = lineStarts(source);
  const directives = [];
  const statements = [];
  const bindings = new Map();
  // Statement regions TILE the file: `start` is where the previous statement ended (0 for the first), so
  // leading comments and blank lines belong to the statement that follows them. This mirrors the analyzer's
  // Model exactly, which is why the same Plan shape drives both analyzers.
  let cursor = 0;
  for (const node of ast.body) {
    const statement = {
      index: statements.length,
      kind: node.type === 'FunctionDeclaration' ? 'fn' : 'eval',
      start: cursor,
      end: node.end,
      line: lineOfOffset(starts, cursor),
      endLine: lineOfOffset(starts, Math.max(cursor, node.end - 1)),
      declares: [],
      refs: [],
      moduleRefs: [],
      usesThis: false,
      usesArguments: false,
      isDirective: typeof node.directive === 'string',
    };
    cursor = node.end;
    if (statement.isDirective) directives.push(directiveText(source, node));
    if (node.type === 'FunctionDeclaration') {
      statement.name = node.id.name;
      statement.declares = [node.id.name];
      statement.refs.push({ name: node.id.name, start: node.id.start, end: node.id.end, role: 'decl' });
    } else if (node.type === 'VariableDeclaration') {
      for (const declarator of node.declarations) statement.declares.push(...patternNames(declarator.id));
    } else if (node.type === 'ClassDeclaration' && node.id) {
      statement.declares = [node.id.name];
    }
    collect(node, statement);
    statement.isPureConst = statement.kind === 'eval' && statement.declares.length > 0
      && node.type === 'VariableDeclaration'
      && node.declarations.every((declarator) => isPureInitializer(declarator.init));
    statements.push(statement);

    for (const name of statement.declares) {
      const existing = bindings.get(name);
      bindings.set(name, {
        name,
        kind: statement.kind === 'fn' ? 'function' : (node.kind || 'const'),
        stmtIndex: existing ? existing.stmtIndex : statement.index,
        reassigned: existing ? existing.reassigned : false,
        pure: statement.isPureConst === true,
      });
    }
  }
  return { kind: 'cjs', directives, statements, bindings, edges: [], refusals: [] };
}

// --- Plan construction (hand-specified membership + state) ---------------------------------------

// A Plan's `ranges` are statement line ranges, one pair per statement, in file order — the same shape
// The production planner emits. They are reported, not merged: a statement is placed by locating the range that
// tiles it, so an over-merged range would blur which container a boundary statement belongs to.
function planFromSpec({ source, entry, layoutDir, parts, state = {}, init = [{ id: '01' }], cap = 1500, target = 1000 }) {
  const model = analyzeFixture(source);
  const partOfName = new Map();
  for (const part of parts) for (const name of part.names) partOfName.set(name, part);
  const rangesByPart = new Map(parts.map((part) => [part, []]));
  const initRanges = [];
  for (const statement of model.statements) {
    const owner = statement.kind === 'fn' ? partOfName.get(statement.name) : null;
    if (owner) rangesByPart.get(owner).push([statement.line, statement.endLine]);
    else initRanges.push([statement.line, statement.endLine]);
  }
  return {
    version: 1,
    entry,
    kind: 'cjs',
    sourceSha256: sha256(source),
    cap,
    target,
    layout: { dir: layoutDir, state: 'state.js', parts: 'parts', init: 'init' },
    parts: parts.map((part) => ({
      id: part.id,
      alias: part.alias,
      names: [...part.names],
      ranges: rangesByPart.get(part),
    })),
    init: init.map((file) => ({ id: file.id, ranges: initRanges })),
    state: { mutable: state.mutable || [], bound: state.bound || [], pure: state.pure || [] },
    refusals: [],
    ledgers: {},
  };
}

// --- runner --------------------------------------------------------------------------------------

// Native module loading for temporary emitted fixtures. This file already declares argument-driven
// targets in tests/dynamic-requires.json; callers keep all cache and instance assertions in the tests.
function parseFixtureSource(source) { return acorn.parse(source, PARSE_OPTIONS); }
function loadNativeModule(filename) { return require(filename); }
function resolveNativeModule(filename) { return require.resolve(filename); }

function runFixture(entryAbs) {
  const module_ = require(entryAbs);
  const out = { exports: Object.keys(module_).sort() };
  if (typeof module_.run === 'function') out.run = module_.run();
  return out;
}

function main(argv = process.argv.slice(2)) {
  if (!argv[0]) {
    process.stderr.write('usage: run-fixture.js <entry.js>\n');
    process.exitCode = 2;
    return;
  }
  process.stdout.write(`${JSON.stringify(runFixture(path.resolve(argv[0])))}\n`);
}

if (require.main === module) main();

module.exports = { parseFixtureSource, loadNativeModule, resolveNativeModule, main, runFixture, analyzeFixture, planFromSpec, sha256, lineOfOffset, lineStarts, REPO_ROOT };
