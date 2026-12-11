'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const compat = require('../compat');

test('detected-gateway env compat shim is not marked removable while active and not deprecated', () => {
  const registry = compat.getRegistry();
  assert.equal(registry.detected_gateway_env.deprecatedIn, null);
  assert.equal(registry.detected_gateway_env.removeAfter, null);

  const candidates = compat.getRemovalCandidates({ detected_gateway_env: 11 });
  assert.equal(candidates.some((row) => row.key === 'detected_gateway_env'), false);
});
