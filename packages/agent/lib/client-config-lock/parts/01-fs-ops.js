'use strict';
const S = require('../state');
const fs = require('fs');



// ---------------------------------------------------------------------------
// fsOps seam: defaults to the real filesystem; tests may override individual
// calls (short reads, foreign scratch collisions, rename-then-throw, ...).
// ---------------------------------------------------------------------------

function _fsOps(overrides) {
  return overrides ? Object.assign(Object.create(null), fs, overrides) : fs;
}
exports._fsOps = _fsOps;
