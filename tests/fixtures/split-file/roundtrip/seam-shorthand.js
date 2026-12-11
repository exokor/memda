'use strict';

// First run (server/init/13.js:405): a moved function hands the module seam to a configure()
// call as object-literal SHORTHAND -- `{ __dirname, require, module }`. The rewrite must keep the
// key (`{ __dirname: S.__dirname }`); a bare `S.__dirname,` in that position is a syntax error.
const path = require('node:path');

function describeSeam(options) {
  return {
    dir: path.basename(options.__dirname),
    hasRequire: typeof options.require === 'function',
    isMain: options.module === require.main,
  };
}

function run() {
  return describeSeam({ __dirname, require, module });
}

module.exports = { run };
