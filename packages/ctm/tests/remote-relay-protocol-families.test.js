'use strict';

// The phone envelope TYPE is brand-spelled, and a pool may carry machines of two build
// families at once (`memda.status` in the tools build; the open-source export renames every such
// literal to its own brand's spelling in the sender AND in this module). A box of the other family
// therefore sends a type this registry has never heard of unless the RECEIVE side maps it: this test
// asserts that lib/remote-relay-protocol.js accepts, authorises and dispatches the other family's
// spelling of a brand-spelled type exactly like its own — and still refuses a genuinely unknown type.
//
// The other family's spelling is READ FROM THE BRAND TABLE (`packages/shared/brand-family.js`), never spelt
// here, so the same source is true after the export renames this build's literals: the "other" side
// then is the tools spelling. No sender is touched by this change, so the test also pins that the
// published registry (the wire contract) still lists THIS build's own spellings only.
//
// Run: node bin/run-test-suite.js tests/remote-relay-protocol-families.test.js
//
// @test-inputs: ../lib/remote-relay-protocol.js ../../shared/brand-family.js ../../installer/lib/brand.js

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');

const protocol = require('../lib/remote-relay-protocol');
const { familySpellings } = require('@memda/shared/brand-family');

// The three brand-spelled envelope types this build defines, in THIS build's own spelling.
const BRAND_TYPES = ['memda.status', 'memda.send_message', 'memda.set_model'];
const CREATED_AT = new Date().toISOString();

/** The OTHER build family's spelling of `type` (undefined when this build knows only one family). */
function otherFamily(type) {
  return familySpellings(type).find((candidate) => candidate !== type);
}

const DEVICE_AUTH = Object.freeze({
  authenticated: true,
  source: 'device-token',
  isLoopback: false,
  deviceId: 'device-phone',
  scopes: new Set(['read', 'respond', 'create', 'admin']),
  stepUpFresh: true,
});

// The pool-peer credential class the anchor forwards a phone command on (remote-relay-protocol's
// peer branch). Both routed types below are inside PHONE_OWNER_ROUTED_TYPES.
const PEER_AUTH = Object.freeze({
  authenticated: true,
  source: 'sync-peer-token',
  isLoopback: false,
  peerInstanceId: 'anchor-instance-1',
  tokenHashPrefix: 'deadbeef',
  scopes: new Set(['sync', 'peer-control']),
});

function envelope(type, body = {}) {
  return {
    id: 'msg-1',
    type,
    version: 1,
    account_id: 'acct-test',
    instance_id: 'instance-test',
    device_id: 'device-phone',
    created_at: CREATED_AT,
    body,
  };
}

test('every brand-spelled type has exactly one other family spelling today', () => {
  for (const type of BRAND_TYPES) {
    const other = otherFamily(type);
    assert.equal(typeof other, 'string', `${type}: the brand table must publish the other family`);
    assert.notEqual(other, type);
  }
});

test('the other family\'s spelling of each brand-spelled type validates like this build\'s own', () => {
  for (const type of BRAND_TYPES) {
    for (const spelling of [type, otherFamily(type)]) {
      const normalized = protocol.normalizeEnvelope(envelope(spelling));
      assert.equal(normalized.type, type, `${spelling} normalises to this build's own spelling`);
      const validation = protocol.validateEnvelope(normalized, Date.now());
      assert.equal(validation.ok, true, `${spelling} must validate`);
    }
  }
});

test('the other family\'s spelling is AUTHORISED exactly like this build\'s own', () => {
  for (const type of BRAND_TYPES) {
    const own = protocol.authorizeRemoteEnvelope(envelope(type, { session_id: 'session-1', text: 'hi' }), DEVICE_AUTH);
    const other = protocol.authorizeRemoteEnvelope(envelope(otherFamily(type), { session_id: 'session-1', text: 'hi' }), DEVICE_AUTH);
    assert.equal(other.ok, true, `${otherFamily(type)} must be admitted for a device bearer`);
    assert.deepEqual(other, own, `${type}: the two spellings decide identically`);
    assert.equal(other.message.type, type, 'and the admitted envelope carries this build\'s own spelling');
  }
});

test('a peer bearer is admitted for the other family\'s spelling of a ROUTED type', () => {
  for (const type of ['memda.send_message', 'memda.set_model']) {
    assert.equal(protocol.PHONE_OWNER_ROUTED_TYPES.has(type), true, `${type} is a routed type`);
    const decision = protocol.authorizeRemoteEnvelope(envelope(otherFamily(type), { session_id: 'session-1' }), PEER_AUTH);
    assert.equal(decision.ok, true, `${otherFamily(type)} must be admitted for a peer bearer`);
  }
});

test('the other family\'s spelling DISPATCHES to the same handler as this build\'s own', async () => {
  const body = { session_id: 'session-1', text: 'hello' };
  const calls = [];
  const context = {
    handlers: {
      memdaStatus: (b) => { calls.push(['memdaStatus', b]); return { ok: true, status: 'ok' }; },
      sendMemdaMessage: (id, text, b) => { calls.push(['sendMemdaMessage', id, text, b]); return { ok: true }; },
      setMemdaModel: (id, b) => { calls.push(['setMemdaModel', id, b]); return { ok: true }; },
    },
  };
  for (const type of BRAND_TYPES) {
    calls.length = 0;
    const own = await protocol.dispatchMessage(protocol.normalizeEnvelope(envelope(type, body)), context);
    const ownCalls = JSON.parse(JSON.stringify(calls));
    calls.length = 0;
    const other = await protocol.dispatchMessage(protocol.normalizeEnvelope(envelope(otherFamily(type), body)), context);
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), ownCalls, `${type}: the same handler runs`);
    assert.deepEqual(other, own, `${type}: the same result comes back`);
  }
});

test('an unrelated unknown type is still 400 unknown_message_type, under EITHER spelling', () => {
  // A brand-spelled type this build does not define, plus one that carries no brand spelling at all.
  const unknown = 'memda.teleport';
  for (const type of ['nope.status', unknown, otherFamily(unknown)]) {
    const decision = protocol.authorizeRemoteEnvelope(envelope(type), DEVICE_AUTH);
    assert.equal(decision.ok, false, `${type} must be refused`);
    assert.equal(decision.error, 'unknown_message_type', `${type}: its own reason`);
    assert.equal(decision.status, 400);
  }
});

test('nothing new reaches the wire: the published registry lists THIS build\'s own spellings only', () => {
  const published = protocol.publicRegistry().map((entry) => entry.type);
  assert.ok(published.length > 0);
  for (const type of BRAND_TYPES) {
    assert.ok(published.includes(type), `${type} is published`);
    assert.ok(!published.includes(otherFamily(type)), `${otherFamily(type)} must NOT be published`);
  }
  // The routed set is this build's own spellings too — it bounds what a peer may ask for, and the
  // anchor's forwarder compares the RAW phone type against it (lib/phone-owner-route.js), so widening
  // it here would silently widen the peer's reach (covered by tests/phone-session-verb-coverage.test.js).
  assert.equal(protocol.PHONE_OWNER_ROUTED_TYPES.has('memda.set_model'), true);
  assert.equal(protocol.PHONE_OWNER_ROUTED_TYPES.has('memda.send_message'), true);
  assert.equal(protocol.PHONE_OWNER_ROUTED_TYPES.has(otherFamily('memda.set_model')), false);
  assert.equal(protocol.PHONE_OWNER_ROUTED_TYPES.has('memda.status'), false);
});
