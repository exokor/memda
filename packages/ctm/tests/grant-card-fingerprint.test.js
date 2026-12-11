'use strict';
// @test-inputs: ../lib/program/grant-fingerprint.js

// The CARD FINGERPRINT — the
// pure hash that binds a decision to the EXACT card the owner saw.
//
// This file keeps ONLY the pure `grantFingerprint` contract. The DOOR cases —
//   The pending list and the card read carry the fingerprint (STABLE across reads, DIFFERENT
//          once target_json / expires_at / pending_until change);
//   A decide POST whose `expect_fingerprint` disagrees is `409 {code:'card_changed', settled:true}`
//          with the row still pending; a matching (or absent) one behaves exactly as before —
// need `lib/api/programs.js`'s handlers, so they live in `tests/pending-grant-row.test.js`, which
// already reaches that family. Keeping them here would put a literal `require('../lib/api/programs')`
// into this file, and test-reach-lint's `hubFilesOver25Pct` ratchet counts reach per test FILE: the
// programs family reaches `lib/node-pin-guard.js` / `lib/transcript-source-identity.js` /
// `tools/check-node-abi.js`, which sit exactly at the hub threshold. No coverage moved out of the
// suite; the five door cases are listed by name in that file's own comment.
//
// Tier: unit, pure — no store, no DB, no port, no child process, no clock.

const assert = require('node:assert/strict');
const test = require('node:test');
const { grantFingerprint, expectFingerprintRefused } = require('../lib/program/grant-fingerprint');

const HEX32 = /^[0-9a-f]{32}$/;

test('grantFingerprint: pure, 32-hex, and equal for the raw row and its parsed form', () => {
  const raw = { id: 'g_1', action: 'git_push', target_json: '{"a":1}', expires_at: '2026-01-01T00:00:00.000Z', pending_until: '2026-01-02T00:00:00.000Z' };
  const parsed = { id: 'g_1', action: 'git_push', targetJson: raw.target_json, expiresAt: raw.expires_at, pendingUntil: raw.pending_until };
  assert.match(grantFingerprint(raw), HEX32);
  assert.equal(grantFingerprint(raw), grantFingerprint(parsed), 'the stored text and the carried text hash identically');
  assert.equal(grantFingerprint(raw), grantFingerprint({ ...raw }), 'pure');
  assert.notEqual(grantFingerprint(raw), grantFingerprint({ ...raw, pending_until: null }), 'a blank pending_until is not the same as a set one');
  assert.equal(grantFingerprint(null), '', 'a non-row names no fingerprint');
  assert.equal(expectFingerprintRefused(null, 'abc'), false, 'an unknown row is not a card change (the 404 answers it)');
  assert.equal(expectFingerprintRefused(raw, ''), false, 'an absent expectation is today\'s bare-nonce decide');
  assert.equal(expectFingerprintRefused(raw, grantFingerprint(raw)), false);
  assert.equal(expectFingerprintRefused(raw, 'deadbeef'), true);
});
