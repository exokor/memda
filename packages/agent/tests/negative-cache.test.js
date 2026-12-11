'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  isPermanentBlockCode,
  recordPermanentFailure,
  checkPermanentFailure,
  clearPermanentFailure,
  deriveConfigFingerprint,
  NEGATIVE_CACHE_KV_KEY,
} = require('../llm/negative-cache');

function fakeBrain() {
  const kv = new Map();
  return {
    getKv(key) {
      return kv.get(key) || '';
    },
    setKv(key, value) {
      kv.set(key, value);
    },
  };
}

function fakeClock(startMs) {
  let now = startMs;
  return {
    now: () => now,
    advance: (ms) => { now += ms; },
  };
}

test('isPermanentBlockCode: MODEL_REQUIRES_DATA_RETENTION is permanent, an unmatched code is not', () => {
  assert.equal(isPermanentBlockCode('MODEL_REQUIRES_DATA_RETENTION'), true);
  assert.equal(isPermanentBlockCode(''), false);
  assert.equal(isPermanentBlockCode(null), false);
  assert.equal(isPermanentBlockCode('SOME_TRANSIENT_ROUTING_BLIP'), false);
});

test('shape: recordPermanentFailure + checkPermanentFailure blocks on the SAME fingerprint', () => {
  const brain = fakeBrain();
  const fp = deriveConfigFingerprint('anthropic', 'claude-fable-5', { brain });
  const recorded = recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-fable-5',
    code: 'MODEL_REQUIRES_DATA_RETENTION',
    message: 'This model requires 30-day data retention.',
    configFingerprint: fp,
    brain,
  });
  assert.equal(recorded, true);

  const first = checkPermanentFailure('anthropic', 'claude-fable-5', fp, { brain });
  assert.equal(first.blocked, true);
  assert.equal(first.code, 'MODEL_REQUIRES_DATA_RETENTION');
  assert.match(first.message, /data retention/);

  // Second lookup with the same fingerprint must ALSO be blocked without any
  // further recordPermanentFailure call — this is the "one provider call,
  // second refused pre-flight" shape at the cache layer.
  const second = checkPermanentFailure('anthropic', 'claude-fable-5', fp, { brain });
  assert.equal(second.blocked, true);
});

test('no timer clears an entry — advancing a fake clock 24h still finds it blocked', () => {
  const brain = fakeBrain();
  const clock = fakeClock(Date.parse('2026-08-05T00:00:00.000Z'));
  const fp = deriveConfigFingerprint('anthropic', 'claude-fable-5', { brain });
  recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-fable-5',
    code: 'MODEL_REQUIRES_DATA_RETENTION',
    message: 'blocked',
    configFingerprint: fp,
    clock,
    brain,
  });

  clock.advance(24 * 60 * 60 * 1000); // +24h, no sleep

  const result = checkPermanentFailure('anthropic', 'claude-fable-5', fp, { brain, clock });
  assert.equal(result.blocked, true, 'entry must still be blocked 24h later — there is no TTL');

  // And the raw KV blob has no expiry/next-probe field at all — proving the
  // implementation never wrote one to later race a clock against.
  const raw = JSON.parse(brain.getKv(NEGATIVE_CACHE_KV_KEY));
  const entry = raw['anthropic:claude-fable-5'];
  assert.ok(entry);
  assert.equal('next_probe_at' in entry, false);
  assert.equal('expires_at' in entry, false);
  assert.equal('ttl' in entry, false);
});

test('switching model does not block the new model', () => {
  const brain = fakeBrain();
  const fp = deriveConfigFingerprint('anthropic', 'claude-fable-5', { brain });
  recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-fable-5',
    code: 'MODEL_REQUIRES_DATA_RETENTION',
    message: 'blocked',
    configFingerprint: fp,
    brain,
  });
  const otherModelFp = deriveConfigFingerprint('anthropic', 'claude-sonnet-5', { brain });
  const result = checkPermanentFailure('anthropic', 'claude-sonnet-5', otherModelFp, { brain });
  assert.equal(result.blocked, false);
});

test('a changed configFingerprint (credential/key rotation) auto-invalidates the block', () => {
  const brain = fakeBrain();
  recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-fable-5',
    code: 'MODEL_REQUIRES_DATA_RETENTION',
    message: 'blocked',
    configFingerprint: 'anthropic::claude-fable-5::old-credential-row',
    brain,
  });
  // Same provider/model, but the caller now presents a fingerprint for a
  // freshly-rotated credential — the stale entry must not match.
  const result = checkPermanentFailure('anthropic', 'claude-fable-5', 'anthropic::claude-fable-5::new-credential-row', { brain });
  assert.equal(result.blocked, false);
});

test('clearPermanentFailure supports an explicit "I fixed it"', () => {
  const brain = fakeBrain();
  const fp = deriveConfigFingerprint('anthropic', 'claude-fable-5', { brain });
  recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-fable-5',
    code: 'MODEL_REQUIRES_DATA_RETENTION',
    message: 'blocked',
    configFingerprint: fp,
    brain,
  });
  assert.equal(checkPermanentFailure('anthropic', 'claude-fable-5', fp, { brain }).blocked, true);
  const cleared = clearPermanentFailure({ provider: 'anthropic', model: 'claude-fable-5', reason: 'user_fixed_it', brain });
  assert.equal(cleared, true);
  assert.equal(checkPermanentFailure('anthropic', 'claude-fable-5', fp, { brain }).blocked, false);
});

test('a transient failure (no signatureCode, or a code outside the permanent table) never creates a block', () => {
  const brain = fakeBrain();
  const fp = deriveConfigFingerprint('anthropic', 'claude-sonnet-5', { brain });

  const recordedEmpty = recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-sonnet-5',
    code: '', // unmatched / prose-only model_unavailable — must NOT block
    message: 'temporary routing blip',
    configFingerprint: fp,
    brain,
  });
  assert.equal(recordedEmpty, false);

  const recordedUnknown = recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-sonnet-5',
    code: 'SOME_OTHER_MODEL_UNAVAILABLE_SIGNATURE',
    message: 'a signature that exists but is not marked permanent',
    configFingerprint: fp,
    brain,
  });
  assert.equal(recordedUnknown, false);

  const result = checkPermanentFailure('anthropic', 'claude-sonnet-5', fp, { brain });
  assert.equal(result.blocked, false);
});

test('deriveConfigFingerprint never contains raw credential material', () => {
  const brain = fakeBrain();
  brain.getPreferredModelProviderForType = (type) => ({
    id: 'anthropic-oauth-1',
    type,
    api_key_encrypted: 'sk-super-secret-do-not-persist-this-0123456789',
  });
  const fp = deriveConfigFingerprint('anthropic', 'claude-fable-5', { brain });
  assert.equal(fp, 'anthropic::claude-fable-5::anthropic-oauth-1');
  assert.doesNotMatch(fp, /sk-/);
  assert.doesNotMatch(fp, /secret/);
});

test('recordPermanentFailure with no usable KV surface (no persistence available) is a safe no-op', () => {
  // A brain-shaped object with no getKv/setKv — proves the module degrades to
  // a no-op instead of throwing when persistence isn't available, without
  // falling through to the real (possibly uninitialized) brain singleton.
  const fp = 'anthropic::claude-fable-5::default';
  const recorded = recordPermanentFailure({
    provider: 'anthropic',
    model: 'claude-fable-5',
    code: 'MODEL_REQUIRES_DATA_RETENTION',
    message: 'blocked',
    configFingerprint: fp,
    brain: {},
  });
  assert.equal(recorded, false);
});
