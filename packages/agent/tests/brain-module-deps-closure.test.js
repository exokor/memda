'use strict';

// Guard: every brain/<domain>.js module is a create*Module(deps)
// factory. A function moved out of brain.js keeps compiling if it still references a brain.js
// top-level name the factory was never handed -- the ReferenceError only fires at CALL time, so
// the unit tier (which never calls e.g. insertMemory) let `logWrite`, `_kvShadow`, `_brainEvents`,
// `_conversationArtifactProvenance` and `registerPromptArtifactProvenance` escape to the
// integration tier (16 red files). This is the static tripwire: a name that is top-level in
// brain.js, used inside a brain/ module, and neither a dep nor defined locally, is a red.
//
// The original scan ran two
// regexes over the module text with comments and string/template bodies stripped, which cannot
// tell a NAME from a REFERENCE. An explicit export property key
// (`SCHEMA_VERSION: releaseSchemaContract().targets.memda,`) therefore matched the SCREAMING_CASE
// scan and was reported as a free variable although nothing is referenced there, and the strip
// step could hide a real use on a line whose string contained `//`. The scan is now syntactic:
// the ORIGINAL source is parsed with the repository's dev Acorn, lexical scopes come from
// tools/test-impact-graph's pure analyzeScopes() (const/let/var, params, loop variables, catch
// params, destructured bindings, imports), and a name is free only when NO scope in its chain
// declares it. Reference positions are decided by syntax, so an object shorthand value, a
// computed key and a ternary branch count, while a non-computed member property, a non-computed
// non-shorthand object/class member key, a label and an imported/exported alias name do not.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const acorn = require('../../../node_modules/acorn');
const { analyzeScopes } = require('../../../tools/test-impact-graph');

const ROOT = path.join(__dirname, '..');
const BRAIN_DIR = path.join(ROOT, 'brain');

const IDENT = '[A-Za-z_$][\\w$]*';
// The two name shapes the guard follows beyond a direct call: private helpers and module
// constants. This is the SELECTION (what is worth resolving), never the resolution itself.
const PRIVATE_HELPER_RE = /^_[A-Za-z]\w*$/;
const CONSTANT_RE = /^[A-Z][A-Z0-9_]{3,}$/;

function topLevelNames(brainSource) {
  const names = new Set();
  for (const m of brainSource.matchAll(new RegExp(`^(?:async )?function\\s+(${IDENT})`, 'gm'))) names.add(m[1]);
  for (const m of brainSource.matchAll(new RegExp(`^(?:const|let|var)\\s+(${IDENT})\\s*=`, 'gm'))) names.add(m[1]);
  for (const m of brainSource.matchAll(/^(?:const|let|var) \{([^}]*)\}\s*=/gm)) {
    for (const part of m[1].split(',')) {
      const key = part.trim().split(':').pop().trim();
      if (key) names.add(key);
    }
  }
  return names;
}

// Identifier positions that NAME something instead of referencing a binding. Object shorthand
// values, computed keys and ternary branches are deliberately absent: they ARE references.
const NAME_ONLY_KEYS = Object.freeze({
  MemberExpression: (node) => (node.computed ? [] : ['property']),
  Property: (node) => (node.computed || node.shorthand ? [] : ['key']),
  MethodDefinition: (node) => (node.computed ? [] : ['key']),
  PropertyDefinition: (node) => (node.computed ? [] : ['key']),
  LabeledStatement: () => ['label'],
  BreakStatement: () => ['label'],
  ContinueStatement: () => ['label'],
  ImportSpecifier: () => ['imported'],
  ExportSpecifier: () => ['exported'],
});

function parseModule(moduleSource) {
  const options = { ecmaVersion: 'latest', allowHashBang: true, allowReturnOutsideFunction: true };
  try {
    return acorn.parse(moduleSource, { ...options, sourceType: 'script' });
  } catch (error) {
    // brain/ modules are CommonJS; an ESM one is parsed as a module rather than reported as
    // unparseable, so this guard keeps working if a domain module converts.
    return acorn.parse(moduleSource, { ...options, sourceType: 'module' });
  }
}

function isLexicallyBound(scope, name) {
  for (let current = scope; current; current = current.parent) if (current.names.has(name)) return true;
  return false;
}

// Names a module uses that are brain.js top-level names but neither factory deps nor local.
function unclosedNames(moduleSource, brainTop) {
  const ast = parseModule(moduleSource);
  const { scopeFor, program } = analyzeScopes(ast);
  const directCallees = new WeakSet();
  const free = new Set();

  function visit(node, scope) {
    if (!node || typeof node.type !== 'string') return;
    const here = scopeFor.get(node) || scope;
    if ((node.type === 'CallExpression' || node.type === 'NewExpression')
      && node.callee && node.callee.type === 'Identifier') directCallees.add(node.callee);
    if (node.type === 'Identifier') {
      const name = node.name;
      const selected = directCallees.has(node) || PRIVATE_HELPER_RE.test(name) || CONSTANT_RE.test(name);
      if (selected && brainTop.has(name) && !isLexicallyBound(here, name)) free.add(name);
      return;
    }
    const nameOnly = NAME_ONLY_KEYS[node.type];
    const skip = nameOnly ? new Set(nameOnly(node)) : null;
    for (const [key, value] of Object.entries(node)) {
      if (skip && skip.has(key)) continue;
      if (Array.isArray(value)) { for (const child of value) visit(child, here); }
      else if (value && typeof value.type === 'string') visit(value, here);
    }
  }

  visit(ast, program);
  return [...free].sort();
}

test('red-first fixture: a moved function that uses an un-passed brain.js top-level name is flagged', () => {
  const brainTop = topLevelNames([
    'const _kvShadow = createDirectShadowTap({});',
    'const { logWrite } = writeAuditLog;',
    'function registerPromptArtifactProvenance(p) {}',
    'function helperUnused() {}',
  ].join('\n'));
  const fixture = [
    'function createFixtureModule({ getDb, logWrite }) {',
    "function insertThing(x) { logWrite('insert', 'things', x); _kvShadow.recordWrite('insertThing', [x]); registerPromptArtifactProvenance(x); return getDb(); }",
    "function localOnly() { return 'the string _kvShadow.recordWrite( must not count'; }",
    'return { insertThing };',
    '}',
  ].join('\n');
  assert.deepEqual(unclosedNames(fixture, brainTop), ['_kvShadow', 'registerPromptArtifactProvenance']);
});

// ---------------------------------------------------------------------------
// What counts as a REFERENCE. Each fixture is a tiny module; its brainTop is built by the
// same topLevelNames() the real check uses, so these pin the analyzer, not a copy of it.
// ---------------------------------------------------------------------------

function schemaVersionBrainTop() {
  return topLevelNames('const { SCHEMA_VERSION } = createMigrationsModule({});');
}

test('an explicit SCREAMING_CASE export property key is a name, not a free reference', () => {
  const module = [
    'function createFixtureModule({ getDb }) {',
    '  const MIGRATIONS = { 1: () => {} };',
    '  return {',
    '    MIGRATIONS,',
    '    SCHEMA_VERSION: getDb(),',
    '  };',
    '}',
  ].join('\n');
  assert.deepEqual(unclosedNames(module, schemaVersionBrainTop()), []);
});

test('a shorthand SCREAMING_CASE value is a real reference and is still reported', () => {
  const module = [
    'function createFixtureModule({ getDb }) {',
    '  return { SCHEMA_VERSION, getDb };',
    '}',
  ].join('\n');
  assert.deepEqual(unclosedNames(module, schemaVersionBrainTop()), ['SCHEMA_VERSION']);
});

test('a computed SCREAMING_CASE key is a real reference and is still reported', () => {
  const module = [
    'function createFixtureModule({ getDb }) {',
    '  return { [SCHEMA_VERSION]: getDb(), getDb };',
    '}',
  ].join('\n');
  assert.deepEqual(unclosedNames(module, schemaVersionBrainTop()), ['SCHEMA_VERSION']);
});

test('a SCREAMING_CASE ternary branch before a colon is a real reference and is still reported', () => {
  const module = [
    'function createFixtureModule({ getDb, enabled }) {',
    '  return { version: enabled ? SCHEMA_VERSION : 0, getDb };',
    '}',
  ].join('\n');
  assert.deepEqual(unclosedNames(module, schemaVersionBrainTop()), ['SCHEMA_VERSION']);
});

test('a nested lexical shadow closes a name; a use outside that scope is still reported', () => {
  const shadowed = [
    'function createFixtureModule({ getDb }) {',
    '  function inner() {',
    '    const SCHEMA_VERSION = 88;',
    '    return SCHEMA_VERSION;',
    '  }',
    '  return { inner, getDb };',
    '}',
  ].join('\n');
  assert.deepEqual(unclosedNames(shadowed, schemaVersionBrainTop()), []);

  const outOfScope = [
    'function createFixtureModule({ getDb }) {',
    '  { const SCHEMA_VERSION = 88; }',
    '  return { SCHEMA_VERSION, getDb };',
    '}',
  ].join('\n');
  assert.deepEqual(unclosedNames(outOfScope, schemaVersionBrainTop()), ['SCHEMA_VERSION']);
});

test('a name mentioned only in comments or string/template contents is not a reference', () => {
  const brainTop = topLevelNames([
    'const { SCHEMA_VERSION } = createMigrationsModule({});',
    'const _kvShadow = createDirectShadowTap({});',
  ].join('\n'));
  const commentsOnly = [
    'function createFixtureModule({ getDb }) {',
    '  // SCHEMA_VERSION is only mentioned in a comment',
    '  /* SCHEMA_VERSION: still only a comment */',
    '  const url = "https://example.test/SCHEMA_VERSION?x=1";',
    '  const note = `SCHEMA_VERSION and _kvShadow.recordWrite(`;',
    '  return { url, note, getDb };',
    '}',
  ].join('\n');
  assert.deepEqual(unclosedNames(commentsOnly, brainTop), []);

  // The retired strip step cut the rest of a line at a `//` inside a string; the parse treats it
  // as a literal, so a real use later on that same line still counts.
  const afterUrlString = [
    'function createFixtureModule({ getDb }) {',
    '  const url = "https://example.test/x"; _kvShadow.recordWrite("a", [getDb()]);',
    '  return url;',
    '}',
  ].join('\n');
  assert.deepEqual(unclosedNames(afterUrlString, brainTop), ['_kvShadow']);
});

test('member properties, class member keys, labels and import/export alias names name, never reference', () => {
  const module = [
    'import { SCHEMA_VERSION as alias } from "some-package";',
    'const holder = { SCHEMA_VERSION: 1 };',
    'class Fixture {',
    '  SCHEMA_VERSION() { return holder.SCHEMA_VERSION; }',
    '}',
    'SCHEMA_VERSION: for (let i = 0; i < 1; i += 1) break SCHEMA_VERSION;',
    'export { Fixture as SCHEMA_VERSION, alias };',
    'export default Fixture;',
  ].join('\n');
  assert.deepEqual(unclosedNames(module, schemaVersionBrainTop()), []);
});

test('every brain/ module\'s free identifiers are closed over its factory deps or local definitions', () => {
  const brainTop = topLevelNames(fs.readFileSync(path.join(ROOT, 'brain.js'), 'utf8'));
  const files = fs.readdirSync(BRAIN_DIR).filter((f) => f.endsWith('.js')).sort();
  assert.ok(files.length >= 7, `expected the domain modules under brain/, found ${files.length}`);
  const report = {};
  for (const f of files) {
    const missing = unclosedNames(fs.readFileSync(path.join(BRAIN_DIR, f), 'utf8'), brainTop);
    if (missing.length) report[f] = missing;
  }
  assert.deepEqual(report, {},
    'brain/ module references brain.js top-level names it was never handed as deps (ReferenceError at call time)');
});
