'use strict';

// lib/session-owner-resolve.js — the owner lookup api-prompts.js and server/parts/22-load-cursor.js
// share. Prefixes come from packages/installer/lib/brand.js and the createSessionIdHelpers seam, so the
// carried-prefix cases bite in the tools layout too (where the brand pair is the identity).
//
// Run: node bin/run-test-suite.js tests/session-owner-resolve.test.js

// Point MEMDA_LEGACY_BRAND_FILE at a made-up test brand BEFORE any product module loads (the legacy
// brand must be read at run time; a test must never spell it).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');

const { LEGACY, CURRENT } = require('create-memda/lib/brand.js');
const { createSessionIdHelpers } = require('@memda/shared/session-id.js');
const { resolveOwnerBySessionKey } = require('../lib/session-owner-resolve');

const BARE = '00000000-0000-4000-8000-000000000001';
const OWNER = '00000000-0000-4000-8000-000000000002';
const FRESH = CURRENT.identityPrefix;
// The export pair: legacy is the brand table's LEGACY; where that equals CURRENT (tools), a
// synthetic carried prefix stands in so the legacy branch is still exercised.
const CARRIED = LEGACY.identityPrefix !== FRESH ? LEGACY.identityPrefix : 'carried-';
const helpers = createSessionIdHelpers({ current: FRESH, legacy: CARRIED });

function lookups(table) {
  const calls = [];
  return {
    calls,
    ownerOfKey: (key) => { calls.push(['key', key]); return table.byKey[key] || ''; },
    ownerOfBareId: (bareId) => { calls.push(['bare', bareId]); return table.byBare[bareId] || ''; },
    helpers,
  };
}

test('a key with its own owner row resolves directly (no bare lookup)', () => {
  const l = lookups({ byKey: { [`${CARRIED}${BARE}`]: OWNER }, byBare: {} });
  assert.equal(resolveOwnerBySessionKey(`${CARRIED}${BARE}`, l), OWNER);
  assert.deepEqual(l.calls, [['key', `${CARRIED}${BARE}`]]);
});

test('a carried legacy-prefixed key falls back to its bare id, exactly as a current-prefixed key does', () => {
  for (const prefix of [CARRIED, FRESH]) {
    const l = lookups({ byKey: {}, byBare: { [BARE]: OWNER } });
    assert.equal(resolveOwnerBySessionKey(`${prefix}${BARE}`, l), OWNER, prefix);
    assert.deepEqual(l.calls, [['key', `${prefix}${BARE}`], ['bare', BARE]], prefix);
  }
});

test('a bare key never gets a second (bare) lookup; unknown keys resolve to empty', () => {
  const l = lookups({ byKey: {}, byBare: { [BARE]: OWNER } });
  assert.equal(resolveOwnerBySessionKey(BARE, l), '');
  assert.deepEqual(l.calls, [['key', BARE]]);
  assert.equal(resolveOwnerBySessionKey(`${CARRIED}unknown`, lookups({ byKey: {}, byBare: {} })), '');
  assert.equal(resolveOwnerBySessionKey('', lookups({ byKey: {}, byBare: {} })), '');
  assert.equal(resolveOwnerBySessionKey('   ', lookups({ byKey: {}, byBare: {} })), '');
});

test('the default helpers keep the tools behaviour: the current prefix is the one stripped', () => {
  const calls = [];
  const owner = resolveOwnerBySessionKey(`${FRESH}${BARE}`, {
    ownerOfKey: () => '',
    ownerOfBareId: (bareId) => { calls.push(bareId); return OWNER; },
  });
  assert.equal(owner, OWNER);
  assert.deepEqual(calls, [BARE]);
});
