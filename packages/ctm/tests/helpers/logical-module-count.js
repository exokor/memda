'use strict';
// @test-inputs: ../../../../lint/split-plans/*.json ../../../../lint/split-manifests/*.json

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { manifestOwnership, parseSource, proveForwardedSites } = require('../../../../tools/forwarded-require-sites');
const graph = require('../../../../tools/test-impact-graph');
const logical = require('../../../../tools/logical-source');
const { readPlan } = require('../../../../tools/split-file/emit-cjs');

// Only a complete, current plan-bound CJS family represents one original module.
// Partial families and every unowned file retain their physical contribution.
function countLogicalModules(files, { root }) {
  const safe = rel => typeof rel === 'string' && rel && rel !== '.' && rel !== '..'
    && !path.posix.isAbsolute(rel) && !rel.startsWith('../') && path.posix.normalize(rel) === rel;
  assert.ok(Array.isArray(files) && files.every(safe), 'closure files must be safe repository-relative paths');
  const physical = new Set(files);
  assert.equal(physical.size, files.length, 'closure files must be unique');
  const { manifests, claimants, malformed } = manifestOwnership({ root });
  assert.ok(!malformed, 'closure ownership cannot use malformed manifests');
  const counted = new Set(files);
  for (const manifest of manifests.values()) {
    if (manifest.kind !== 'cjs' || !manifest.files.some(file => physical.has(file))) continue;
    const entry = manifest.entry;
    const { plan, planSha256 } = readPlan(path.join(root, logical.planPathFor(entry)));
    assert.equal(plan.version, 1);
    assert.equal(manifest.version, 1);
    assert.equal(plan.kind || 'cjs', 'cjs');
    assert.equal(plan.entry, entry);
    assert.equal(manifest.planSha256, planSha256, 'closure manifest must bind the current plan');
    const layout = plan.layout;
    assert.ok(layout && safe(layout.dir), 'closure plan layout must remain in the repository');
    const expected = [entry, path.posix.join(layout.dir, layout.state || 'state.js'),
      ...(plan.parts || []).map(part => path.posix.join(layout.dir, layout.parts || 'parts', part.id + '.js')),
      ...(plan.init || []).map(part => path.posix.join(layout.dir, layout.init || 'init', part.id + '.js'))];
    assert.ok(expected.every(safe) && new Set(expected).size === expected.length, 'closure planned members must be safe and unique');
    assert.deepEqual(manifest.files, expected, 'closure manifest must contain exactly the ordered planned members');
    assert.equal(manifest.state, expected[1]);
    for (const file of expected) {
      assert.deepEqual(claimants.get(file), [entry], file + ': ambiguous closure owner');
      assert.ok(fs.statSync(path.join(root, file)).isFile(), file + ': missing closure member');
    }
    const entrySource = fs.readFileSync(path.join(root, entry), 'utf8');
    const entryAst = parseSource(entrySource);
    assert.ok(entryAst, 'closure loader must parse');
    const imported = [];
    for (const statement of entryAst.body) {
      const values = statement.type === 'VariableDeclaration' ? statement.declarations.map(decl => decl.init)
        : statement.type === 'ExpressionStatement' ? [statement.expression] : [];
      for (const value of values) {
        if (value?.type !== 'CallExpression' || value.callee.type !== 'Identifier' || value.callee.name !== 'require') continue;
        assert.ok(value.arguments.length === 1 && value.arguments[0].type === 'Literal' && typeof value.arguments[0].value === 'string');
        const target = graph.resolveSpecifier(path.join(root, entry), value.arguments[0].value, root, graph.DEFAULT_ROOTS);
        assert.ok(target, 'closure loader import must resolve');
        imported.push(path.relative(root, target).split(path.sep).join('/'));
      }
    }
    assert.deepEqual([...new Set(imported)].sort(), expected.slice(1).sort(), 'closure loader must import every planned member');
    const stateAst = parseSource(fs.readFileSync(path.join(root, manifest.state), 'utf8'));
    const body = stateAst?.body.filter(node => !node.directive);
    assert.ok(body?.length === 1 && body[0].type === 'ExpressionStatement', 'closure state must be the canonical object');
    const assignment = body[0].expression;
    assert.ok(assignment.type === 'AssignmentExpression' && assignment.operator === '='
      && assignment.left.type === 'MemberExpression' && !assignment.left.computed
      && assignment.left.object.name === 'module' && assignment.left.property.name === 'exports'
      && assignment.right.type === 'CallExpression' && assignment.right.callee.type === 'MemberExpression'
      && !assignment.right.callee.computed && assignment.right.callee.object.name === 'Object'
      && assignment.right.callee.property.name === 'create' && assignment.right.arguments.length === 1
      && assignment.right.arguments[0].type === 'Literal' && assignment.right.arguments[0].value === null,
    'closure state must export Object.create(null)');
    const resolveState = (specifier, dir) => {
      const target = graph.resolveSpecifier(path.join(root, dir, '__family__.js'), specifier, root, graph.DEFAULT_ROOTS);
      return target && path.relative(root, target).split(path.sep).join('/');
    };
    for (const file of expected.slice(2)) {
      const proof = proveForwardedSites({ entrySource, fragmentSource: fs.readFileSync(path.join(root, file), 'utf8'),
        state: manifest.state, entryDir: path.posix.dirname(entry), fragmentDir: path.posix.dirname(file), resolveState });
      assert.equal(proof.entry, null, 'closure loader state/require binding must be proved');
      assert.equal(proof.fragment, null, 'closure member must import the same physical state');
    }
    if (!expected.every(file => physical.has(file))) continue;
    for (const file of expected) counted.delete(file);
    counted.add(entry);
  }
  return counted.size;
}

module.exports = { countLogicalModules };
