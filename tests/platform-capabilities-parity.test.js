'use strict';

// Capability parity test.
//
// The capability table is the one source for "does this feature exist on this host", so its shape is
// fixed: every key exists for every platform, and every UNAVAILABLE_ON_PLATFORM return names a key
// that exists. A feature that is unavailable is never a missing key and never a thrown error.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const capabilities = require('../packages/shared/platform/capabilities.js');

// Resolved, never spelled (tools/layout-literal-lint.js).
const SEAM_DIR = path.dirname(require.resolve('../packages/shared/platform/capabilities.js'));

const PLATFORMS = ['darwin', 'linux', 'win32'];

function moduleFiles(dir) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.js') && !name.endsWith('.test.js')).sort();
}

// Every literal feature name passed to unavailable(), with the unknown ones called out.
function unknownUnavailableFeatures(source, keys) {
  const unknown = [];
  const re = /unavailable\(\s*'([^']+)'/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    if (!keys.includes(match[1])) unknown.push(match[1]);
  }
  return unknown;
}

test('every capability key exists for all three platforms', () => {
  for (const platform of PLATFORMS) {
    const table = capabilities.platformCapabilities({ platform, arch: 'x64' });
    const keys = Object.keys(table);
    const missing = capabilities.CAPABILITY_KEYS.filter((key) => !keys.includes(key));
    const extra = keys.filter((key) => !capabilities.CAPABILITY_KEYS.includes(key));
    assert.deepEqual(missing, [], `${platform} is missing: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `${platform} has keys the contract does not: ${extra.join(', ')}`);
    assert.equal(keys.length, capabilities.CAPABILITY_KEYS.length);
    for (const [key, value] of Object.entries(table)) {
      assert.ok(typeof value === 'boolean' || typeof value === 'string', `${platform}.${key} is ${typeof value}`);
    }
  }
});

test('the capability key list has no duplicates and no empty entries', () => {
  assert.equal(new Set(capabilities.CAPABILITY_KEYS).size, capabilities.CAPABILITY_KEYS.length);
  for (const key of capabilities.CAPABILITY_KEYS) {
    assert.equal(typeof key, 'string');
    assert.ok(key.length > 0);
    assert.match(key, /^[a-z][A-Za-z]*$/);
  }
});

test('every UNAVAILABLE_ON_PLATFORM return in the seam names a key that exists', () => {
  const found = [];
  for (const name of moduleFiles(SEAM_DIR)) {
    const source = fs.readFileSync(path.join(SEAM_DIR, name), 'utf8');
    for (const feature of unknownUnavailableFeatures(source, capabilities.CAPABILITY_KEYS)) {
      found.push(`${name}: ${feature}`);
    }
  }
  assert.deepEqual(found, [], `unavailable() calls naming a key the table does not have:\n  ${found.join('\n  ')}`);
  // Non-vacuous: the scanner above really reports an unknown name.
  assert.deepEqual(unknownUnavailableFeatures("return unavailable('nope', { platform });", capabilities.CAPABILITY_KEYS), ['nope']);
  assert.deepEqual(unknownUnavailableFeatures("return unavailable('keepAwake', { platform });", capabilities.CAPABILITY_KEYS), []);
});

test('the code string is the expected one, and nothing else returns it', () => {
  assert.equal(capabilities.UNAVAILABLE_CODE, 'UNAVAILABLE_ON_PLATFORM');
  const hits = [];
  for (const name of moduleFiles(SEAM_DIR)) {
    const source = fs.readFileSync(path.join(SEAM_DIR, name), 'utf8');
    for (const line of source.split('\n')) {
      if (line.includes(capabilities.UNAVAILABLE_CODE) && !line.includes('UNAVAILABLE_CODE')) hits.push(`${name}: ${line.trim()}`);
    }
  }
  assert.deepEqual(hits, [], `a module spells the code instead of using UNAVAILABLE_CODE:\n  ${hits.join('\n  ')}`);
});
