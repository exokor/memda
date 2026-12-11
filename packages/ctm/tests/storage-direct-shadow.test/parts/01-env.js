'use strict';
const S = require('../state');



function env(overrides = {}) {
  return {
    CTM_DB_BACKEND: 'shadow-pg',
    CTM_DB_SHADOW_SAMPLE: '1',
    CTM_DB_SHADOW_OPS: '*',
    // Wildcard shadow is deliberately gated (see readStorageEnv): '*' only arms
    // when explicitly confirmed, so these "fully armed" scenarios opt in.
    CTM_DB_SHADOW_ALLOW_WILDCARD: '1',
    ...overrides,
  };
}
exports.env = env;
