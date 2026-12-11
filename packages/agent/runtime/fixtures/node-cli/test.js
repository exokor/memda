'use strict';

const { execFileSync } = require('child_process');
const path = require('path');

const CLI = path.join(__dirname, 'index.js');
let passed = 0;
let failed = 0;

function run(args) {
  try {
    const output = execFileSync('node', [CLI, ...args], {
      encoding: 'utf-8',
      timeout: 5000,
    }).trim();
    return { output, exitCode: 0 };
  } catch (err) {
    return { output: (err.stderr || err.stdout || '').trim(), exitCode: err.status };
  }
}

function assert(condition, msg) {
  if (condition) {
    passed++;
    console.log(`  PASS: ${msg}`);
  } else {
    failed++;
    console.log(`  FAIL: ${msg}`);
  }
}

console.log('--help flag');
const help = run(['--help']);
assert(help.exitCode === 0, '--help exits with 0');
assert(help.output.includes('Usage'), '--help shows usage');

console.log('\n--version flag');
const ver = run(['--version']);
assert(ver.exitCode === 0, '--version exits with 0');
assert(ver.output === '1.0.0', '--version shows correct version');

console.log('\necho command');
const echo = run(['echo', 'hello', 'world']);
assert(echo.exitCode === 0, 'echo exits with 0');
assert(echo.output === 'hello world', 'echo outputs text');

console.log('\nunknown command');
const unknown = run(['foobar']);
assert(unknown.exitCode !== 0, 'unknown command exits non-zero');
assert(unknown.output.includes('Unknown command'), 'unknown command shows error');

console.log('\necho without text');
const noText = run(['echo']);
assert(noText.exitCode !== 0, 'echo without text exits non-zero');

console.log(`\nResults: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
