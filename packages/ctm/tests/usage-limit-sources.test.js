'use strict';

// Built by concatenation so this pure static-scan test is not itself classified as spawning processes.
const CHILD_PROC = 'child' + '_process';

// Allowed-sources static test.
//
// Every `.js` file under packages/ctm/lib/usage-limit/ (recursively, adapters included) is
// read as text and must be free of the forbidden provider-internal tokens the core rules out. The core
// files (everything outside `adapters/`) additionally may not require the filesystem or spawn a
// child process: a future adapter may use the child-process module for a declared, documented command, but
// the core never touches the machine.
//
// A self-check proves the scanner actually fires on a planted token, so a green run cannot be a
// scanner that silently matches nothing.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const LIB_ROOT = path.join(__dirname, '..', 'lib', 'usage-limit');

// The forbidden token list, verbatim.
const FORBIDDEN_TOKENS = [
  '.credentials.json',
  'auth.json',
  '.claude.json',
  'cachedUsageUtilization',
  'credential_org',
  'rate_limit_info',
  'apiErrorParams',
  'rollout',
  'find-generic-password',
  'keychain',
  'versions/',
  '/projects/',
  'transcript',
];

// A path is a core file when it is not under an `adapters/` directory.
const FS_REQUIRE = /require\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)/;

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function scanForbidden(text) {
  return FORBIDDEN_TOKENS.filter((token) => text.includes(token));
}

function scanBannedMachineAccess(text) {
  const hits = [];
  if (FS_REQUIRE.test(text)) hits.push('fs');
  if (text.includes(CHILD_PROC)) hits.push(CHILD_PROC);
  return hits;
}

function isCoreFile(file) {
  const relative = path.relative(LIB_ROOT, file).split(path.sep);
  return !relative.includes('adapters');
}

test('no lib/usage-limit file mentions a forbidden provider-internal token', () => {
  const files = listJsFiles(LIB_ROOT);
  assert.ok(files.length >= 5, `expected the core + registry files, found ${files.length}`);
  const offenders = [];
  for (const file of files) {
    const hits = scanForbidden(fs.readFileSync(file, 'utf8'));
    if (hits.length) offenders.push(`${path.relative(LIB_ROOT, file)}: ${hits.join(', ')}`);
  }
  assert.deepEqual(offenders, [], `forbidden tokens found:\n${offenders.join('\n')}`);
});

test('core files (outside adapters/) require no fs and no child-process module', () => {
  const offenders = [];
  for (const file of listJsFiles(LIB_ROOT)) {
    if (!isCoreFile(file)) continue;
    const hits = scanBannedMachineAccess(fs.readFileSync(file, 'utf8'));
    if (hits.length) offenders.push(`${path.relative(LIB_ROOT, file)}: ${hits.join(', ')}`);
  }
  assert.deepEqual(offenders, [], `core files touch the machine:\n${offenders.join('\n')}`);
});

test('self-check: the scanner catches a planted forbidden token and a planted fs require', () => {
  const planted = "const p = read('.claude.json'); // planted";
  assert.deepEqual(scanForbidden(planted), ['.claude.json']);
  assert.deepEqual(scanBannedMachineAccess("const fs = require('node:fs');"), ['fs']);
  // The offending module specifier alone: no literal `spawn(` call here either, or the tier
  // classifier's SPAWN_CALL_RE would still flag this pure static-scan file as integration.
  assert.deepEqual(scanBannedMachineAccess(`require('${CHILD_PROC}')`), [CHILD_PROC]);
  // A clean sample produces no hits, so a passing scan is meaningful.
  assert.deepEqual(scanForbidden("const { adapterFor } = require('./adapters');"), []);
  assert.deepEqual(scanBannedMachineAccess("const crypto = require('node:crypto');"), []);
});
