'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

// Decode only the literal or exact canonical retarget form. The caller's audited
// anchor resolver remains authoritative for its own state/path alias bindings.
function logicalReadEntry(entry, { fromRelPath, testsRepoRel, pathAliases, joinSegments }) {
  if (entry?.type === 'Literal' && typeof entry.value === 'string') {
    return path.posix.relative(testsRepoRel, entry.value);
  }
  const resolver = entry?.type === 'CallExpression' && entry.callee;
  const builtin = resolver?.type === 'MemberExpression' && !resolver.computed && resolver.object;
  assert.ok(builtin && resolver.property.name === 'resolve' && builtin.type === 'CallExpression'
    && builtin.callee.type === 'Identifier' && builtin.callee.name === 'require'
    && builtin.arguments.length === 1 && builtin.arguments[0].type === 'Literal'
    && ['node:path', 'path'].includes(builtin.arguments[0].value) && entry.arguments.length === 1,
  `${fromRelPath} must use builtin path.resolve with one anchored argument`);
  const joined = joinSegments(entry.arguments[0], pathAliases);
  assert.ok(joined && joined.dynamicArgs.length === 0,
    `${fromRelPath} must resolve a literal path anchored at the logical entry`);
  const target = path.posix.normalize(path.posix.join(testsRepoRel, ...joined.segments));
  assert.ok(target !== '..' && !target.startsWith('../') && !path.posix.isAbsolute(target),
    `${fromRelPath} cannot resolve a logical read outside the repository`);
  return path.posix.relative(testsRepoRel, target);
}

// Keep the audited logical identity separate from the concrete header dependencies.
// An exact canonical layout declaration aliases its already-declared logical entry;
// its physical coverage must still equal the current, plan-bound manifest members.
function logicalInputContract({ root, testsRepoRel, logicalTargets }) {
  const fs = require('node:fs');
  const logical = require('../../../../tools/logical-source');
  const graph = require('../../../../tools/test-impact-graph');
  const digest = require('../../../../tools/test-input-digest');
  const { readPlan } = require('../../../../tools/split-file/emit-cjs');
  const { manifestOwnership } = require('../../../../tools/forwarded-require-sites');
  const { expandLogicalReadEdges } = require('../../../../tools/test-impact-graph-logical');
  const ownership = manifestOwnership({ root });
  assert.ok(!ownership.malformed, 'logical input ownership cannot use malformed manifests');
  const safe = rel => typeof rel === 'string' && rel !== '.' && rel !== '..'
    && !rel.startsWith('../') && !path.posix.isAbsolute(rel) && path.posix.normalize(rel) === rel;
  const families = new Map();
  for (const target of logicalTargets) {
    const entry = path.posix.normalize(path.posix.join(testsRepoRel, target));
    assert.ok(safe(entry), 'logical input must remain inside the repository');
    const manifest = ownership.manifests.get(entry);
    if (!manifest) { families.set(entry, null); continue; }
    const { plan, planSha256 } = readPlan(path.join(root, logical.planPathFor(entry)));
    assert.equal(plan.version, 1, 'logical input plan version');
    assert.equal(manifest.version, 1, 'logical input manifest version');
    assert.equal(plan.entry, entry, 'logical input plan entry');
    assert.equal(manifest.entry, entry, 'logical input manifest entry');
    assert.equal(manifest.planSha256, planSha256, 'logical input manifest must bind the current plan');
    assert.equal(plan.kind || 'cjs', 'cjs', 'this ownership audit supports CJS product reads');
    assert.equal(manifest.kind || 'cjs', 'cjs');
    const layout = plan.layout;
    assert.ok(layout && safe(layout.dir), 'logical input requires a safe planned layout');
    const expected = [entry, path.posix.join(layout.dir, layout.state || 'state.js'),
      ...(plan.parts || []).map(part => path.posix.join(layout.dir, layout.parts || 'parts', part.id + '.js')),
      ...(plan.init || []).map(part => path.posix.join(layout.dir, layout.init || 'init', part.id + '.js'))];
    assert.ok(expected.every(safe) && new Set(expected).size === expected.length, 'planned members must be safe and unique');
    assert.deepEqual(manifest.files, expected, 'logical input manifest must contain exactly the ordered planned members');
    assert.equal(manifest.state, expected[1], 'logical input state must be plan-bound');
    for (const member of expected) {
      assert.deepEqual(ownership.claimants.get(member), [entry], member + ': unique logical owner');
      assert.ok(fs.statSync(path.join(root, member)).isFile(), member + ': physical member exists');
    }
    assert.deepEqual(logical.manifestFor(entry, { root }), manifest, 'logical reader and fresh ownership must agree');
    families.set(entry, { layout: layout.dir, physical: [...expected].sort() });
  }
  const inspect = file => {
    const declarations = digest.parseDeclaredInputs(file)
      .map(absolute => path.relative(root, absolute).split(path.sep).join('/'));
    assert.equal(new Set(declarations).size, declarations.length, 'duplicate input declarations are not permitted');
    const normalized = new Set(), physical = new Set();
    for (const declared of declarations) {
      assert.ok(safe(declared), 'declared input must remain inside the repository');
      if (families.has(declared)) { normalized.add(declared); physical.add(declared); continue; }
      const owners = [...families].filter(([, family]) => family && declared === family.layout + '/**');
      assert.equal(owners.length, 1, declared + ': extra declaration is not an exact logical family');
      const [entry, family] = owners[0];
      assert.ok(declarations.includes(entry), 'a physical family must accompany its declared logical entry');
      const reader = path.relative(root, file).split(path.sep).join('/');
      const logicalGraph = { readEdges: new Map(), readReverse: new Map() };
      expandLogicalReadEdges(logicalGraph, [{ relPath: reader }], { [reader]: { logicalReads: [entry] } }, root);
      assert.deepEqual([...(logicalGraph.readEdges.get(reader) || [])].sort(), family.physical,
        'canonical logical graph must read exactly the planned family');
      const actual = graph.listRootFiles(root, [family.layout]).map(row => row.relPath).sort();
      const owned = family.physical.filter(member => member !== entry).sort();
      assert.deepEqual(actual, owned, 'a family declaration must not read orphan or unrelated files');
      const identities = new Map(actual.map(member => [member, 'physical-input-identity']));
      const expanded = digest.declaredTestInputShas(root, [path.relative(root, file)], {
        blobShaOf: new Map([[entry, 'entry-input-identity'], ...identities]),
        readText: () => '// @test-inputs: ' + path.relative(path.dirname(file), path.join(root, declared)),
      }).map(([member]) => member).sort();
      assert.deepEqual(expanded, owned, 'canonical declaration expansion must equal the physical owned reads');
      normalized.add(entry);
      for (const member of expanded) physical.add(member);
    }
    const relative = member => path.posix.relative(testsRepoRel, member);
    return { logical: [...normalized].map(relative).sort(), physical: [...physical].map(relative).sort() };
  };
  return { declaredOf: file => inspect(file).logical, physicalOf: file => inspect(file).physical };
}

module.exports = { logicalReadEntry, logicalInputContract };
