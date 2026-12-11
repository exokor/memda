'use strict';

// The splitter's rewrite prefixes a moved name with its owner (`<alias>.<fn>`, `S.<bound>`).
// `tools/split-file.js verify` proves the rewrite is AST-equal to the original, but the normaliser
// UNWRAPS that prefix before comparing -- so a rewrite that lands inside a scope which re-binds the
// same identifier (`function f(pX) { pX.fn(); }`, or a local `const name = ...` under `S.name`)
// compares equal while meaning something else at runtime. This module is the semantic companion to
// verify's structural proof: it walks every emitted file of a split and reports the member
// expressions whose prefix resolves to a LOCAL binding instead of the part alias / state object.
//
// Ported from a scratch checker written to find this class by hand. Only the shadowed
// (over-rewrite) half is ported: the
// under-rewrite half is not a gate rule, and a check that reports a non-zero count blocks the split
// commit, so it must stay free of judgement calls.
//
//   shadowedRewrites({ root, planPath, manifestPath }) -> [{ file, line, alias }]
//
// `alias` is the identifier the enclosing scope re-binds: the object of `<alias>.<fn>` when the
// object is shadowed, or the property of `S.<name>` / `<alias>.<fn>` when the property is.
// Pure: reads the plan, the manifest and the emitted files; writes nothing.

const fs = require('node:fs');
const path = require('node:path');

// acorn is not a dependency of either project; it is installed under packages/ctm (the same
// resolution tools/split-file/analyze.js and tools/split-file/verify.js use).
let acorn = null;
let walk = null;
try {
  acorn = require('../../node_modules/acorn');
  walk = require('../../node_modules/acorn-walk');
} catch (_ctm) { /* expected: a checkout without the CTM package's dependencies installed; try the root copies */
  try {
    acorn = require('acorn');
    walk = require('acorn-walk');
  } catch (_root) { /* expected: reported by the caller when a check is actually requested */ }
}

// Every node type that owns a lexical scope in this walk.
const SCOPE_TYPES = new Set(['Program', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression',
  'BlockStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'CatchClause', 'SwitchStatement',
  'ClassBody', 'StaticBlock']);

function patternNames(pattern, out) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern.name); break;
    case 'ObjectPattern': for (const property of pattern.properties) patternNames(property.type === 'RestElement' ? property.argument : property.value, out); break;
    case 'ArrayPattern': for (const element of pattern.elements) patternNames(element, out); break;
    case 'RestElement': patternNames(pattern.argument, out); break;
    case 'AssignmentPattern': patternNames(pattern.left, out); break;
    default: break; // expected: a pattern shape that binds no name (MemberExpression targets)
  }
  return out;
}

const declaredCache = new WeakMap();

// Every name a scope node declares: its parameters, its directly-declared statements, and the
// `var`s hoisted out of nested blocks (never across a function boundary).
function declaredIn(node) {
  const cached = declaredCache.get(node);
  if (cached) return cached;
  const declared = new Set();
  if (node.type.startsWith('Function') || node.type === 'ArrowFunctionExpression') {
    for (const parameter of node.params) for (const name of patternNames(parameter, [])) declared.add(name);
    if (node.type === 'FunctionExpression' && node.id) declared.add(node.id.name);
  }
  if (node.type === 'CatchClause' && node.param) for (const name of patternNames(node.param, [])) declared.add(name);
  const body = node.type === 'Program' || node.type === 'BlockStatement' || node.type === 'StaticBlock' ? node.body
    : node.type === 'SwitchStatement' ? node.cases.flatMap(caseNode => caseNode.consequent)
      : node.type.startsWith('For') ? [node.init || node.left].filter(Boolean)
        : node.body && node.body.type === 'BlockStatement' ? [] : [];
  const collect = (statement, hoistOnly) => {
    if (!statement) return;
    if (statement.type === 'VariableDeclaration') {
      if (!hoistOnly || statement.kind === 'var') for (const declarator of statement.declarations) for (const name of patternNames(declarator.id, [])) declared.add(name);
    } else if (statement.type === 'FunctionDeclaration' && statement.id) declared.add(statement.id.name);
    else if (statement.type === 'ClassDeclaration' && statement.id && !hoistOnly) declared.add(statement.id.name);
  };
  for (const statement of body) collect(statement, false);
  if (node.type === 'Program' || node.type.includes('Function') || node.type === 'ArrowFunctionExpression') {
    const root = node.type === 'Program' ? node : node.body;
    walk.recursive(root, null, {
      VariableDeclaration(inner, state, recurse) {
        if (inner.kind === 'var') for (const declarator of inner.declarations) for (const name of patternNames(declarator.id, [])) declared.add(name);
        for (const declarator of inner.declarations) if (declarator.init) recurse(declarator.init, state);
      },
      FunctionDeclaration() {},
      FunctionExpression() {},
      ArrowFunctionExpression() {},
    }, walk.base);
  }
  declaredCache.set(node, declared);
  return declared;
}

// `skipProgram` is how a header declaration is told apart from a shadowing one: the Program scope of
// an emitted file declares the aliases and `S` themselves, so only a NESTED binding of that name is
// a shadow.
function isDeclared(name, ancestors, skipProgram = false) {
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const node = ancestors[index];
    if (skipProgram && node.type === 'Program') continue;
    if (SCOPE_TYPES.has(node.type) && declaredIn(node).has(name)) return true;
    if (node.type === 'ClassDeclaration' && node.id && node.id.name === name) return true;
  }
  return false;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_unreadable) { /* expected: a missing or malformed plan/manifest is reported as "no check" */ return null; }
}

function shadowedRewrites({ root, planPath, manifestPath } = {}) {
  const repoRoot = path.resolve(root || process.cwd());
  const plan = readJson(path.resolve(repoRoot, planPath || ''));
  const manifest = readJson(path.resolve(repoRoot, manifestPath || ''));
  if (!plan || !manifest) return [];
  if (!acorn || !walk) throw new Error('shadow-check: acorn is not installed (packages/ctm/node_modules)');
  const parts = Array.isArray(plan.parts) ? plan.parts : [];
  const stateNames = new Set([...(plan.state?.bound || []), ...(plan.state?.mutable || [])]);
  const aliases = new Set(parts.map(part => part.alias));
  const nameOwner = new Map();
  for (const part of parts) for (const name of part.names || []) nameOwner.set(name, part.alias);
  const flagged = [];
  for (const rel of Array.isArray(manifest.files) ? manifest.files : []) {
    if (rel === manifest.entry || rel === manifest.state) continue;
    let source;
    try {
      source = fs.readFileSync(path.resolve(repoRoot, rel), 'utf8');
    } catch (_missing) { /* expected: a manifest file the tree does not hold is verify's finding, not this check's */ continue; }
    let ast;
    try {
      ast = acorn.parse(source, { ecmaVersion: 'latest', locations: true });
    } catch (_unparseable) { /* expected: an emitted file that does not parse is verify's finding, not this check's */ continue; }
    const headerDecl = declaredIn(ast);
    walk.fullAncestor(ast, (node, _state, ancestors) => {
      if (node.type !== 'MemberExpression' || node.computed) return;
      if (node.object.type !== 'Identifier' || node.property.type !== 'Identifier') return;
      const outer = ancestors.slice(0, -1);
      const object = node.object.name;
      const property = node.property.name;
      if (aliases.has(object) && isDeclared(object, outer, true)) {
        flagged.push({ file: rel, line: node.loc.start.line, alias: object });
        return;
      }
      const isStateRead = object === 'S' && stateNames.has(property);
      const isPartFunction = aliases.has(object) && nameOwner.get(property) === object;
      if ((isStateRead || isPartFunction) && isDeclared(property, outer) && !headerDecl.has(property)) {
        flagged.push({ file: rel, line: node.loc.start.line, alias: property });
      }
    });
  }
  return flagged;
}

module.exports = { shadowedRewrites, declaredIn, isDeclared };
