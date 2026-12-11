#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function renderCatalog(existingSource, entries) {
  const start = existingSource.indexOf('const REQUIRED_INDEXES = [');
  const end = existingSource.indexOf('\n];\n\nmodule.exports', start);
  if (start < 0 || end < 0) throw new Error('schema index catalog markers are missing');
  const rows = [...entries]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(row => `  { name: ${JSON.stringify(row.name)}, table: ${JSON.stringify(row.table)}, sql: ${JSON.stringify(row.sql)} },`)
    .join('\n');
  return `${existingSource.slice(0, start)}const REQUIRED_INDEXES = [\n${rows}\n${existingSource.slice(end + 1)}`;
}

function main() {
  const root = path.resolve(__dirname, '..');
  const requestPath = path.join(root, '.schema-indexes-regenerate-request');
  fs.writeFileSync(requestPath, `${process.pid}\n`, { flag: 'wx' });
  let result;
  try {
    result = spawnSync(process.execPath, [
      path.join(root, 'bin', 'run-test-suite.js'),
      'tests-integration/schema-indexes.test.js',
    ], { cwd: root, env: process.env, stdio: 'inherit' });
  } finally {
    fs.rmSync(requestPath, { force: true });
  }
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (require.main === module) main();
module.exports = { renderCatalog };
