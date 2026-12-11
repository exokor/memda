'use strict';

// A moved function reads __dirname and `require.main === module`.
// A part file lives one directory down, so both must go through the entry-bound seam
// (S.__dirname, S.__require.main === S.__module) or the split silently changes behaviour.
const path = require('node:path');

function here() {
  return path.basename(__dirname);
}

function isMain() {
  return require.main === module;
}

function run() {
  return { dir: here(), main: isMain() };
}

module.exports = { run };
