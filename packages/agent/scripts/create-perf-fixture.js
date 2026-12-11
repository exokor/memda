#!/usr/bin/env node
'use strict';

const { createPerformanceFixture } = require('../lib/performance-fixture');

const args = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
};

createPerformanceFixture({
  sourceDbPath: value('--source-db'),
  targetDir: value('--target-dir'),
  scrub: args.includes('--scrub'),
}).then((result) => {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}).catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
