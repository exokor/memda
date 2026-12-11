'use strict';

// Two shapes of top-level destructuring.
//  - `const { join, basename } = require('node:path')` is a PURE const: duplicated verbatim into every
//    part that references it and removed from the init sequence.
//  - `const { platform, arch } = process` is NOT pure: it becomes
//    `{ const __split_t = process; S.platform = __split_t.platform; S.arch = __split_t.arch; }`.
const { join, basename } = require('node:path');

const { platform, arch } = process;

function describe(file) {
  return { base: basename(file), joined: join('a', 'b') };
}

function runtime() {
  return `${platform}/${arch}`;
}

function run() {
  return { described: describe('/tmp/example.js'), runtime: runtime(), pure: typeof join };
}

module.exports = { run };
