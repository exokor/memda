'use strict';

// Server-side pure decision logic for /api/memda-draft/<id>: the PUT
// validation (text must be a string, capped length) and the last-write-wins
// stale guard. There's no existing HTTP harness for api-prompts.js route
// handlers (grepped tests/ for one) — per repo convention, that logic is
// extracted into small pure helpers and unit-tested directly here instead of
// inventing a new HTTP test harness (see tests/perm-intent-listtype.test.js
// for the identical technique: stub out '../db' before requiring
// api-prompts.js so no real DB is touched).

const { describe, it, after } = require('node:test');
const assert = require('node:assert');

// api-prompts requires ../db-owner-client, which requires ../db, at load
// time. Inject a no-op mock for '../db' so requiring api-prompts.js never
// touches the live DB (same technique as approve-roundtrip.test.js /
// perm-intent-listtype.test.js).
const dbResolved = require.resolve('../db');
const savedCache = require.cache[dbResolved];
require.cache[dbResolved] = { id: dbResolved, filename: dbResolved, loaded: true, exports: {} };

const { validateMemdaDraftBody, isStaleMemdaDraftWrite } = require('../api-prompts');

after(() => {
  if (savedCache) require.cache[dbResolved] = savedCache;
  else delete require.cache[dbResolved];
});

describe('validateMemdaDraftBody', () => {
  it('accepts a well-formed body', () => {
    const out = validateMemdaDraftBody({ text: 'hello', updatedAt: 12345 });
    assert.deepStrictEqual(out, { ok: true, text: 'hello', updatedAt: 12345 });
  });

  it('accepts empty text — an empty draft IS a valid cleared state', () => {
    const out = validateMemdaDraftBody({ text: '', updatedAt: 1 });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.text, '');
  });

  it('rejects a non-string text field', () => {
    const out = validateMemdaDraftBody({ text: 42, updatedAt: 1 });
    assert.strictEqual(out.ok, false);
    assert.match(out.error, /string/);
  });

  it('rejects text over the 262144 char cap (400-style, not a crash)', () => {
    const huge = 'x'.repeat(262145);
    const out = validateMemdaDraftBody({ text: huge, updatedAt: 1 });
    assert.strictEqual(out.ok, false);
    assert.match(out.error, /limit|large|exceed/i);
  });

  it('accepts text exactly at the cap', () => {
    const atCap = 'x'.repeat(262144);
    const out = validateMemdaDraftBody({ text: atCap, updatedAt: 1 });
    assert.strictEqual(out.ok, true);
  });

  it('rejects a missing/non-numeric updatedAt', () => {
    assert.strictEqual(validateMemdaDraftBody({ text: 'a' }).ok, false);
    assert.strictEqual(validateMemdaDraftBody({ text: 'a', updatedAt: 'nope' }).ok, false);
    assert.strictEqual(validateMemdaDraftBody({ text: 'a', updatedAt: NaN }).ok, false);
  });

  it('rejects a missing/non-object body', () => {
    assert.strictEqual(validateMemdaDraftBody(null).ok, false);
    assert.strictEqual(validateMemdaDraftBody(undefined).ok, false);
    assert.strictEqual(validateMemdaDraftBody('nope').ok, false);
  });
});

describe('isStaleMemdaDraftWrite', () => {
  it('flags an incoming write as stale when stored is newer', () => {
    assert.strictEqual(isStaleMemdaDraftWrite(1000, 500), true);
  });

  it('does not flag when incoming is newer than stored', () => {
    assert.strictEqual(isStaleMemdaDraftWrite(500, 1000), false);
  });

  it('does not flag equal timestamps (incoming wins ties)', () => {
    assert.strictEqual(isStaleMemdaDraftWrite(1000, 1000), false);
  });

  it('does not flag when nothing is stored yet (updatedAt 0 / non-number)', () => {
    assert.strictEqual(isStaleMemdaDraftWrite(0, 500), false);
    assert.strictEqual(isStaleMemdaDraftWrite(undefined, 500), false);
  });
});
