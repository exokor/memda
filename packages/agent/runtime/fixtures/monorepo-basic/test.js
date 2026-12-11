#!/usr/bin/env node
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');

const packages = ['shared', 'api', 'cli'];
const results = [];

for (const pkg of packages) {
  const pkgDir = path.join(__dirname, 'packages', pkg);
  const testFile = path.join(pkgDir, 'test.js');

  process.stdout.write(`\nRunning tests for @monorepo/${pkg}...\n`);

  try {
    const output = execFileSync(process.execPath, [testFile], {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30000,
    });
    process.stdout.write(output);
    results.push({ pkg, pass: true });
  } catch (err) {
    process.stdout.write(err.stdout || '');
    process.stderr.write(err.stderr || '');
    results.push({ pkg, pass: false, error: err.message });
  }
}

console.log('\n--- Summary ---');
let allPass = true;
for (const r of results) {
  const status = r.pass ? 'PASS' : 'FAIL';
  console.log(`  @monorepo/${r.pkg}: ${status}`);
  if (!r.pass) allPass = false;
}

if (allPass) {
  console.log('\nAll packages passed!');
  process.exit(0);
} else {
  console.log('\nSome packages failed.');
  process.exit(1);
}
