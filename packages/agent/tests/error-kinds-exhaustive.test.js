'use strict';

// A new code literal thrown at any of the
// known retry-adjacent throw sites / provider error mappings, if it is not registered in
// lib/error-kinds.js's CODE_KIND table, fails this test — that is the whole mechanism that makes
// "retryability is a property of the error, decided once" enforceable instead of aspirational.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { CODE_KIND, KINDS, isRetryable } = require('../lib/error-kinds');

const ROOT = path.join(__dirname, '..');

// Scoped to the retry-adjacent throw sites / provider error mappings the rule names — the
// six kernel retry engines plus the resource-governor / connection-budget / write-lock modules
// whose codes those engines classify. NOT the whole tree: most `.code` literals in the codebase
// (HTTP route codes, validation codes, etc.) have nothing to do with retry classification, and
// scanning them would make this test fail on unrelated work forever instead of catching a real
// retry-classification gap.
const SCAN_FILES = [
  'llm/retry.js',
  'llm/provider-error.js',
  'llm/default-fallback.js',
  'llm/replay-codec.js',
  'llm/tool-name-codec.js',
  'llm/message-guard.js',
  'channels/channel-retry.js',
  'channels/idle-poll-backoff.js',
  'lib/scheduler.js',
  'lib/job-breaker.js',
  'lib/boot-job-retry.js',
  'lib/resource-governor.js',
  'lib/sqlite-connection-budget.js',
  'packages/shared/sqlite-write-lock.js',
];

// Matches `.code = 'X'`, `.code = "X"`, `code: 'X'`, `code === 'X'`, `code !== 'X'` — the shapes
// a throw site or a classifier's comparison actually uses to name a code literal.
const CODE_LITERAL_RE = /\.?\bcode\b\s*(?:[:=]|[!=]==?)\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g;

function scanCodes() {
  const found = new Map(); // code -> [ 'file:line', ... ]
  for (const rel of SCAN_FILES) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue; // a listed file moving/deleting is not this test's job
    const lines = fs.readFileSync(abs, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      let m;
      CODE_LITERAL_RE.lastIndex = 0;
      // eslint-disable-next-line no-cond-assign
      while ((m = CODE_LITERAL_RE.exec(line))) {
        const code = m[1];
        const site = `${rel}:${idx + 1}`;
        if (!found.has(code)) found.set(code, []);
        found.get(code).push(site);
      }
    });
  }
  return found;
}

test('error-kinds: every KINDS entry is retryable-or-not (no undecided kind)', () => {
  for (const [kind, def] of Object.entries(KINDS)) {
    assert.equal(typeof def.retryable, 'boolean', `kind ${kind} must declare retryable: boolean`);
  }
});

test('error-kinds: every CODE_KIND value names a real KINDS entry', () => {
  for (const [code, kind] of Object.entries(CODE_KIND)) {
    assert.ok(Object.prototype.hasOwnProperty.call(KINDS, kind), `CODE_KIND.${code} -> unknown kind '${kind}'`);
  }
});

test('error-kinds: exhaustiveness — every scanned throw-site code literal is in CODE_KIND', () => {
  const found = scanCodes();
  const missing = [];
  for (const [code, sites] of found) {
    if (!Object.prototype.hasOwnProperty.call(CODE_KIND, code)) {
      missing.push(`${code} (first seen at ${sites[0]})`);
    }
  }
  assert.deepEqual(
    missing,
    [],
    `unclassified error code(s) found at retry-adjacent throw sites — add each to `
    + `lib/error-kinds.js CODE_KIND (decide retryable ONCE): ${missing.join(', ')}`,
  );
});

test('error-kinds: isRetryable classifies representative errors correctly', () => {
  assert.equal(isRetryable({ code: 'ECONNRESET' }), true);
  assert.equal(isRetryable({ status: 429 }), true);
  assert.equal(isRetryable({ status: 503 }), true);
  assert.equal(isRetryable({ status: 401 }), false);
  assert.equal(isRetryable({ message: 'context length exceeded' }), false);
  assert.equal(isRetryable({ name: 'AbortError' }), false);
  assert.equal(isRetryable({ code: 'MEMDA_RESOURCE_DEFERRED' }), true);
  assert.equal(isRetryable(undefined), false);
  assert.equal(isRetryable({ code: 'SOME_TOTALLY_UNKNOWN_CODE' }), false);
});
