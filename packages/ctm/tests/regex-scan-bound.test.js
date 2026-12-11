'use strict';

// Locks in the read-pool-worker OOM fix: regex/string ops over RAW transcript text must be
// SKIPPED (not sliced) above a length cap, because V8 flattens a ConsString before ANY string op
// and that flatten alone (on a ~280MB concatenated message) blew the 192MB read-pool worker heap.
// Tests the length-threshold behavior against the module's ACTUAL cap (no env/require-cache games).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const m = require('../lib/regex-scan-bound');

const CAP = m.SCAN_CAP_CHARS;

test('cap is a sane default (>= 4KB row-store inline bound)', () => {
  assert.ok(Number.isFinite(CAP) && CAP >= 4096, `SCAN_CAP_CHARS should be a real cap, got ${CAP}`);
});

test('below the cap: every bounded op is byte-identical to the raw op', () => {
  const text = '  <system-reminder>x</system-reminder> [Image #1] hi [Image #1]  ';
  assert.ok(text.length < CAP);
  assert.equal(m.isOverScanCap(text), false);
  assert.deepEqual(m.boundedMatch(text, /\[Image #\d+\]/gi), text.match(/\[Image #\d+\]/gi));
  assert.equal(m.boundedGlobalReplace(text, /<system-reminder>[\s\S]*?<\/system-reminder>/g, ''),
    text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ''));
  assert.equal(m.boundedTest(text, /\[Image #\d+\]/i), /\[Image #\d+\]/i.test(text));
  assert.equal(m.boundedTrim(text), text.trim());
});

test('above the cap: ops are SKIPPED (fail-safe defaults), original text untouched', () => {
  // just over the actual cap — a real match token at the front that a raw op WOULD find,
  // proving the skip is length-driven, not pattern-driven.
  const big = `[Image #1] ${'a'.repeat(CAP + 16)}`;
  assert.ok(/\[Image #\d+\]/i.test(big), 'raw regex WOULD match — proving the skip is the cap, not a miss');
  assert.equal(m.isOverScanCap(big), true);
  assert.equal(m.boundedMatch(big, /\[Image #\d+\]/gi), null, 'match skipped -> null (caller falls back to default label)');
  assert.equal(m.boundedGlobalReplace(big, /a/g, 'X'), big, 'replace skipped -> original unchanged');
  assert.equal(m.boundedTest(big, /\[Image #\d+\]/i), false, 'test skipped -> false (treat as ordinary content)');
  assert.equal(m.boundedTrim(`   ${big}   `), `   ${big}   `, 'trim skipped -> unchanged');
});
