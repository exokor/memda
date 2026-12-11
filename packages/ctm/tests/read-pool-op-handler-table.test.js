'use strict';

// The read-pool worker dispatches through `switch (op)` inside _runOp (workers/read-pool-worker.js
// is a split loader; the switch itself lives in workers/read-pool-worker/parts/04-run-op.js and
// hands whole groups to the worker-private leaf modules). This pins the switch against the op
// registry: no case label may lack a registry declaration, and no registry op may lack a case arm.
// tests/helpers/read-pool-operation-sources.js resolves each label to its true owner (the entry's
// own arm, or the leaf module the entry delegates the group to) on the real bytes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');
const { createReadPoolOperationSources } = require('./helpers/read-pool-operation-sources');

const operationSources = createReadPoolOperationSources();
const switchOps = operationSources.opNames;

test('every op in the worker switch is declared in the read-pool op registry', () => {
  const undeclared = switchOps.filter((op) => !Object.hasOwn(READ_POOL_OPS, op));
  assert.deepEqual(undeclared, []);
});

// Ops added after the worker's size freeze are served by lib/read-pool-extension-ops.js, which the
// worker's _runOp falls through to when the switch has no arm.
const { EXTENSION_OPS } = require('../lib/read-pool-extension-ops');

test('every op declared in the read-pool op registry has a case arm', () => {
  const missing = Object.keys(READ_POOL_OPS).filter((op) => !switchOps.includes(op) && !Object.hasOwn(EXTENSION_OPS, op));
  assert.deepEqual(missing, []);
});

test('an extension op is declared in the registry and never shadowed by a case arm', () => {
  for (const op of Object.keys(EXTENSION_OPS)) {
    assert.ok(Object.hasOwn(READ_POOL_OPS, op), `${op} is declared in the read-pool op registry`);
    assert.ok(!switchOps.includes(op), `${op} is not also a case arm`);
  }
});

test('the worker switch has no duplicate op labels', () => {
  assert.equal(new Set(switchOps).size, switchOps.length);
});

test('an unknown op fails loudly instead of resolving to a neighbouring arm', () => {
  assert.throws(() => operationSources.blockFor('definitely.not.a.read.pool.op'),
    /unknown read-pool operation/, 'an unknown op must be refused, never resolved to a neighbour');
});

// The trusted-root facts refresh.
// The op is declared `interactive`, bounded to 256 roots, and its payload is a list of already-canonical
// realpaths the handler maps through lib/trusted-repos.js#computeRootFacts — never a settings read. The
// round-trip itself (the op returning the same facts computeRootFacts does, bounded by maxRows and
// returning only `{repoRoot, originUrl}` strings-or-null per input) is served by the EXTENSION_OPS entry
// whose absence test 2 above reports; this pins the registry contract the handler must honour.
test('the trustedRootFacts op is declared interactive with a 256-row bound', () => {
  const decl = READ_POOL_OPS.trustedRootFacts;
  assert.ok(decl, 'trustedRootFacts must be declared in the read-pool op registry');
  assert.equal(decl.class, 'interactive');
  assert.equal(decl.expectedMs, 200);
  assert.equal(decl.maxRows, 256, 'the caller-supplied reals array is bounded to 256 roots');
});
