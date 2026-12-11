'use strict';

// Pure consts are duplicated verbatim into every part that references them and removed
// from the init sequence. `PREFIX` and `VERSION` are literals; `path` is a `node:` require. All three seed
// the header of the part holding tag/untag, and none of them survives in the init file.
const PREFIX = 'pure-const-dup';

const VERSION = 3;

const path = require('node:path');

let seen = [];

function tag(name) {
  seen.push(name);
  return `${PREFIX}:${name}:v${VERSION}`;
}

function untag(value) {
  return value.startsWith(PREFIX) ? value.slice(PREFIX.length + 1) : null;
}

function fileOf(target) {
  return path.extname(target);
}

function run() {
  return { values: [tag('a'), tag('b'), untag(tag('c')), fileOf('x/y.js')], seen };
}

module.exports = { run };
