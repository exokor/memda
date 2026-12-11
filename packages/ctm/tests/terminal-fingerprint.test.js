'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { fingerprintRows, EMPTY_FINGERPRINT } = require('../lib/terminal-fingerprint');

test('identical rows + dims produce identical fingerprint', () => {
  const a = fingerprintRows(['hello', 'world'], { cols: 80, rows: 24, scrollbackLen: 5 });
  const b = fingerprintRows(['hello', 'world'], { cols: 80, rows: 24, scrollbackLen: 5 });
  assert.strictEqual(a, b);
});

test('trailing whitespace per row does not change fingerprint', () => {
  const a = fingerprintRows(['hello   ', 'world'], { cols: 80, rows: 24, scrollbackLen: 0 });
  const b = fingerprintRows(['hello', 'world'], { cols: 80, rows: 24, scrollbackLen: 0 });
  assert.strictEqual(a, b);
});

test('a single changed cell changes the fingerprint', () => {
  const a = fingerprintRows(['hello', 'world'], { cols: 80, rows: 24, scrollbackLen: 0 });
  const b = fingerprintRows(['hella', 'world'], { cols: 80, rows: 24, scrollbackLen: 0 });
  assert.notStrictEqual(a, b);
});

test('different cols changes the fingerprint (dimension drift is divergence)', () => {
  const a = fingerprintRows(['hello'], { cols: 80, rows: 24, scrollbackLen: 0 });
  const b = fingerprintRows(['hello'], { cols: 100, rows: 24, scrollbackLen: 0 });
  assert.notStrictEqual(a, b);
});

test('different scrollbackLen changes the fingerprint', () => {
  const a = fingerprintRows(['hello'], { cols: 80, rows: 24, scrollbackLen: 5 });
  const b = fingerprintRows(['hello'], { cols: 80, rows: 24, scrollbackLen: 99 });
  assert.notStrictEqual(a, b);
});

test('empty/blank grid maps to EMPTY_FINGERPRINT sentinel', () => {
  const a = fingerprintRows(['', '', ''], { cols: 80, rows: 24, scrollbackLen: 0 });
  assert.strictEqual(a, EMPTY_FINGERPRINT);
});
