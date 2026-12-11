'use strict';
// @test-inputs: ../../public/js/memda-history-request-registry.js ../../public/js/memda-history-operation-controller.js ../../public/js/memda-session-runtime-helpers.js

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dependencySources = [
  'memda-history-request-registry.js',
  'memda-history-operation-controller.js',
  'memda-session-runtime-helpers.js',
].map((fileName) => fs.readFileSync(path.join(__dirname, '../../public/js', fileName), 'utf8'));

function loadMemdaSessionDependencies(sandbox) {
  for (const source of dependencySources) vm.runInNewContext(source, sandbox);
}

module.exports = { loadMemdaSessionDependencies };
