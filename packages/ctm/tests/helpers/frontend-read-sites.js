'use strict';

// Authenticate reader identity only. Each ownership audit still resolves the
// reader's actual argument with its own CJS/state path anchors.
const assert = require('node:assert/strict');
const path = require('node:path');
const graph = require('../../../../tools/test-impact-graph');

function walk(node, visit, parent = null) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (['type', 'start', 'end', 'loc', 'range'].includes(key)) continue;
    for (const child of Array.isArray(node[key]) ? node[key] : [node[key]]) walk(child, visit, node);
  }
}

function bindingNames(pattern) {
  if (!pattern) return [];
  if (pattern.type === 'Identifier') return [pattern.name];
  if (pattern.type === 'RestElement') return bindingNames(pattern.argument);
  if (pattern.type === 'AssignmentPattern') return bindingNames(pattern.left);
  if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(bindingNames);
  if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap(property =>
    bindingNames(property.type === 'RestElement' ? property.argument : property.value));
  return [];
}

function frontendReadSites(ast, { filename, repoRoot }) {
  const parents = new WeakMap();
  const definitions = new Map();
  const imports = new Map();
  const { ctm } = require('../../../../tools/lib-repo-layout').projectDirs(repoRoot);
  const frontendRel = path.relative(path.dirname(require.resolve('../../package.json')),
    require.resolve('../../bin/frontend-source.js'));
  const frontend = path.join(repoRoot, ctm, frontendRel);
  const logical = path.join(repoRoot, ctm, 'tests', 'helpers', 'source-slice.js');
  const methods = new Map([
    ['captureFrontendProgram', frontend], ['readFrontendSource', frontend], ['readLogicalSource', logical],
  ]);
  walk(ast, (node, parent) => parents.set(node, parent));
  const scopeOf = (node, functionScoped = false) => {
    let scope = parents.get(node);
    while (scope && scope.type !== 'Program' && !/Function/.test(scope.type)
      && (functionScoped || scope.type !== 'BlockStatement')) scope = parents.get(scope);
    return scope;
  };
  const importedModule = node => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'Identifier'
      || node.callee.name !== 'require' || node.arguments.length !== 1
      || node.arguments[0].type !== 'Literal' || typeof node.arguments[0].value !== 'string') return null;
    return graph.resolveSpecifier(filename, node.arguments[0].value, repoRoot, graph.DEFAULT_ROOTS);
  };
  walk(ast, node => {
    let names = [];
    let scope;
    if (node.type === 'VariableDeclarator') {
      names = bindingNames(node.id);
      scope = scopeOf(node, parents.get(node).kind === 'var');
    } else if (/Function/.test(node.type)) {
      for (const name of node.params.flatMap(bindingNames)) {
        if (!definitions.has(name)) definitions.set(name, []);
        definitions.get(name).push({ node, scope: node });
      }
      names = bindingNames(node.id);
      scope = node.type === 'FunctionDeclaration' ? scopeOf(node) : node;
    } else if (node.type === 'CatchClause') {
      names = bindingNames(node.param);
      scope = node.body;
    } else if (/Class/.test(node.type)) {
      names = bindingNames(node.id);
      scope = node.type === 'ClassDeclaration' ? scopeOf(node) : node;
    }
    for (const name of names) {
      if (!definitions.has(name)) definitions.set(name, []);
      definitions.get(name).push({ node, scope });
    }
    if (node.type !== 'VariableDeclarator') return;
    const modulePath = importedModule(node.init);
    if (![frontend, logical].includes(modulePath)) return;
    if (node.id.type === 'Identifier') imports.set(node, { modulePath, name: node.id.name, method: null });
    else if (node.id.type === 'ObjectPattern') {
      for (const property of node.id.properties) {
        if (property.type !== 'Property' || property.computed || property.value.type !== 'Identifier') continue;
        const method = property.key.name || property.key.value;
        if (methods.get(method) === modulePath) {
          if (!imports.has(node)) imports.set(node, []);
          imports.get(node).push({ modulePath, name: property.value.name, method });
        }
      }
    }
  });
  const aliases = new Map();
  for (const [binding, imported] of imports) {
    for (const entry of Array.isArray(imported) ? imported : [imported]) {
      const declaration = parents.get(binding);
      assert.equal(declaration.kind, 'const', `${entry.name} must be an immutable reader import`);
      assert.ok(['Program', 'BlockStatement'].includes(parents.get(declaration).type),
        `${entry.name} must have an explicit lexical import scope`);
      if (!aliases.has(entry.name)) aliases.set(entry.name, []);
      aliases.get(entry.name).push({ ...entry, binding, declaration, scope: parents.get(declaration) });
    }
  }
  // Unknown writes or escapes could replace a reader despite its const binding.
  walk(ast, (node, parent) => {
    const target = node.type === 'AssignmentExpression' ? node.left
      : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
    if (target) {
      let base = target;
      while (base.type === 'MemberExpression') base = base.object;
      assert.ok(!bindingNames(base).some(name => aliases.has(name) || name === 'require'),
        'reader imports and the lexical require cannot be mutated');
      assert.ok(![frontend, logical].includes(importedModule(base)), 'an inline reader module cannot be mutated');
    }
    if (node.type !== 'Identifier' || !aliases.has(node.name)) return;
    const entries = aliases.get(node.name);
    if (entries.some(entry => node === entry.binding.id || parent?.type === 'Property'
      && parents.get(parent) === entry.binding.id)) return;
    assert.ok(parent?.type === 'MemberExpression' && parent.object === node && !parent.computed
      && (!methods.has(parent.property.name)
        || parents.get(parent)?.type === 'CallExpression' && parents.get(parent).callee === parent)
      || parent?.type === 'CallExpression' && parent.callee === node
      || definitions.get(node.name).some(entry => entry.node === parent || entry.node.params?.includes(node)),
    `${node.name} cannot escape to an opaque reader mutator`);
  });
  const assertRequire = () => assert.ok(!definitions.has('require'), 'the lexical require cannot be shadowed');
  const aliasAt = (name, node) => {
    let scope = node;
    while (scope) {
      const bindings = (definitions.get(name) || []).filter(entry => entry.scope === scope);
      if (bindings.length) {
        assert.equal(bindings.length, 1, `${name} has one nearest lexical binding`);
        const entry = (aliases.get(name) || []).find(candidate => candidate.binding === bindings[0].node);
        assert.ok(entry && entry.declaration.end <= node.start, `${name} resolves to its initialized reader import`);
        assertRequire();
        return entry;
      }
      scope = parents.get(scope);
    }
    assert.fail(`${name} is not visible at the actual reader`);
  };
  return node => {
    if (node.type !== 'CallExpression') return null;
    let method;
    let importNode;
    if (node.callee.type === 'Identifier' && aliases.has(node.callee.name)) {
      const entry = aliasAt(node.callee.name, node);
      method = entry.method;
      importNode = entry.binding.init;
    } else if (node.callee.type === 'MemberExpression' && !node.callee.computed) {
      method = node.callee.property.name;
      if (!methods.has(method)) return null;
      const object = node.callee.object;
      if (object.type === 'Identifier' && aliases.has(object.name)) {
        const entry = aliasAt(object.name, node);
        assert.equal(entry.method, null, 'a module reader uses its whole import');
        importNode = entry.binding.init;
      } else importNode = object;
    }
    if (!methods.has(method) || importedModule(importNode) !== methods.get(method)) return null;
    assertRequire();
    assert.equal(node.arguments.length, 1, 'the audited reader uses its default product root');
    return { node, method, argument: node.arguments[0], importNode };
  };
}

module.exports = { frontendReadSites };
