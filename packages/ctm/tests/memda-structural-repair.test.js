'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  shouldForceStructuralRebuild,
  structuralRepairDispatchOptions,
  structuralRepairRetryDelay,
} = require('../lib/memda-structural-repair');

test('structural verdict gets one forced rebuild per row generation', () => {
  const projection = {
    valid: false,
    status: 'invalid_structural',
    rowGeneration: 7,
    diagnostics: null,
  };
  assert.equal(shouldForceStructuralRebuild(projection, {}), true);
  projection.diagnostics = { forcedRebuild: { rowGeneration: 7, at: '2026-08-04T00:00:00.000Z' } };
  assert.equal(shouldForceStructuralRebuild(projection, {}), false);
  projection.rowGeneration = 8;
  assert.equal(shouldForceStructuralRebuild(projection, {}), true);
});

test('structural autorepair flag and nonstructural states do not dispatch', () => {
  assert.equal(shouldForceStructuralRebuild({ valid: false, status: 'invalid_structural', rowGeneration: 1 }, {
    CTM_MEMDA_STRUCTURAL_AUTOREPAIR: '0',
  }), false);
  assert.equal(shouldForceStructuralRebuild({ valid: true, status: 'valid', rowGeneration: 1 }, {}), false);
});

// repairMemdaHistoryProjectionManifests is a BULK db-owner op (lib/db-owner-op-registry.js
// BULK_OPS), and assertDbOwnerOpDispatch throws "bulk DB owner operations must use the low
// lane" for any other priority. Every viewed structural rebuild of a big
// session died in that throw (error-sink memda-history:forced-structural-rebuild), so the
// invalid_structural projection was never repaired. "Viewed" is expressed through the
// request class, not through a lane the registry refuses.
test('viewed structural repairs stay on the low lane the registry admits and retry within one minute', () => {
  const { getDbOwnerOpDeclaration, assertDbOwnerOpDispatch } = require('../lib/db-owner-op-registry');
  const declaration = getDbOwnerOpDeclaration('repairMemdaHistoryProjectionManifests');
  assert.equal(declaration.opClass, 'bulk');
  const viewed = structuralRepairDispatchOptions({ viewed: true });
  assert.deepEqual(viewed, { priority: 'low', requestClass: 'interactive' });
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(declaration, {
    ...viewed, op: 'repairMemdaHistoryProjectionManifests',
  }));
  assert.equal(structuralRepairRetryDelay(180_000, { viewed: true }), 60_000);
  assert.deepEqual(structuralRepairDispatchOptions(), {
    priority: 'low',
    requestClass: 'background',
  });
  assert.equal(structuralRepairRetryDelay(180_000), 180_000);
});
