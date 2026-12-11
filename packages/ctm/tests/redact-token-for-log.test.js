'use strict';

// The boot banner never prints a
// credential. Unit test of the redaction plus a source pin on the two banner lines.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { redactTokenForLog, REDACTED_PREFIX_CHARS } = require('../lib/redact-token-for-log');

const SAMPLE = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

test('the redacted form keeps a short prefix and never the full value', () => {
  const out = redactTokenForLog(SAMPLE);
  assert.equal(out, `${SAMPLE.slice(0, REDACTED_PREFIX_CHARS)}…`);
  assert.ok(!out.includes(SAMPLE.slice(0, REDACTED_PREFIX_CHARS + 1)));
  assert.equal(redactTokenForLog(''), '(unset)');
  assert.equal(redactTokenForLog(undefined), '(unset)');
});

test('the boot banner prints neither ?token= nor the raw config token', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '60-run-boot.js'), 'utf8');
  assert.doesNotMatch(src, /\?token=\$\{S\.config\.token\}/);
  assert.doesNotMatch(src, /Auth token: \$\{S\.config\.token\}/);
  assert.match(src, /Auth token: \$\{require\('\.\.\/\.\.\/lib\/redact-token-for-log'\)\.redactTokenForLog\(S\.config\.token\)\}/);
});
