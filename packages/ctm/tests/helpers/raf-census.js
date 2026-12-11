'use strict';

// The census moved to
// bin/lib/raf-census.js so bin/raf-site-lint.js can require it from production code (and the lint's
// meta-test can run it against a temp copy of the tree). This file stays as the test-side import path
// used by tests/hidden-driver-raf-sites.test.js and tests/raf-census-reproduction.test.js.
//
// The CLI entry moved with the body: `node bin/lib/raf-census.js <repoRoot> [outFile]`.
module.exports = require('../../bin/lib/raf-census');
