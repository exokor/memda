'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  canonicalArtifactCapabilityBytes,
  deriveArtifactAuthorityKid,
  exportArtifactPublicKey,
  signArtifactCapability,
  signLegacyArtifactCapability,
  verifyArtifactCapability,
  verifyLegacyArtifactCapability,
} = require('../artifact-capability');

function unsignedCapability(kid, overrides = {}) {
  return {
    version: 2,
    algorithm: 'Ed25519',
    operation: 'delete-created-file',
    kid,
    authorityEpoch: 'auth_11111111-1111-4111-8111-111111111111',
    capabilityId: 'cap_22222222-2222-4222-8222-222222222222',
    path: '/tmp/project/scratch.json',
    canonicalPath: '/private/tmp/project/scratch.json',
    projectRoot: '/tmp/project',
    sessionId: 'session-1',
    turnId: 'turn-1',
    identity: { dev: 1, ino: 2, size: 3, mtimeMs: 4, mode: 33188 },
    issuedAtMs: 1_000,
    expiresAtMs: 2_000,
    ...overrides,
  };
}

test('ArtifactCapabilityV2 signs fixed canonical bytes and rejects tampering', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const kid = deriveArtifactAuthorityKid(publicKey);
  const capability = signArtifactCapability(unsignedCapability(kid), privateKey);

  assert.deepEqual(JSON.parse(canonicalArtifactCapabilityBytes(capability)), [
    2,
    'delete-created-file',
    kid,
    'auth_11111111-1111-4111-8111-111111111111',
    'cap_22222222-2222-4222-8222-222222222222',
    '/tmp/project/scratch.json',
    '/private/tmp/project/scratch.json',
    '/tmp/project',
    'session-1',
    'turn-1',
    [1, 2, 3, 4, 33188],
    1000,
    2000,
  ]);
  assert.deepEqual(verifyArtifactCapability(capability, publicKey, { nowMs: 1_500 }), {
    valid: true,
    reason: '',
  });
  assert.equal(verifyArtifactCapability({ ...capability, turnId: 'turn-2' }, publicKey, { nowMs: 1_500 }).reason, 'invalid_signature');
});

test('ArtifactCapabilityV2 validates generation, time, and bounded fields before use', () => {
  const first = crypto.generateKeyPairSync('ed25519');
  const second = crypto.generateKeyPairSync('ed25519');
  const kid = deriveArtifactAuthorityKid(first.publicKey);
  const capability = signArtifactCapability(unsignedCapability(kid), first.privateKey);

  assert.equal(verifyArtifactCapability(capability, second.publicKey, {
    expectedKid: deriveArtifactAuthorityKid(second.publicKey),
    expectedAuthorityEpoch: capability.authorityEpoch,
    nowMs: 1_500,
  }).reason, 'authority_generation_mismatch');
  assert.equal(verifyArtifactCapability(capability, first.publicKey, { nowMs: 2_001, clockSkewMs: 0 }).reason, 'capability_expired');
  assert.equal(verifyArtifactCapability(capability, first.publicKey, { nowMs: 800, clockSkewMs: 100 }).reason, 'capability_not_yet_valid');
  assert.equal(verifyArtifactCapability({ ...capability, path: 'x'.repeat(8_193) }, first.publicKey, { nowMs: 1_500 }).reason, 'invalid_capability');
});

test('artifact authority public keys round-trip without private material', () => {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const exported = exportArtifactPublicKey(publicKey);
  assert.match(exported, /^[A-Za-z0-9_-]+$/);
  assert.equal(deriveArtifactAuthorityKid(exported), deriveArtifactAuthorityKid(publicKey));
  assert.doesNotMatch(exported, /PRIVATE KEY/);
});

test('legacy artifact capability requires an explicit shared migration secret', () => {
  const unsigned = { ...unsignedCapability('unused'), version: 1 };
  delete unsigned.algorithm;
  delete unsigned.operation;
  delete unsigned.kid;
  delete unsigned.authorityEpoch;
  const signed = signLegacyArtifactCapability(unsigned, 'explicit-migration-secret');
  assert.equal(verifyLegacyArtifactCapability(signed, '', { nowMs: 1_500 }).reason, 'legacy_authority_not_configured');
  assert.equal(verifyLegacyArtifactCapability(signed, 'wrong', { nowMs: 1_500 }).reason, 'invalid_signature');
  assert.equal(verifyLegacyArtifactCapability(signed, 'explicit-migration-secret', { nowMs: 1_500 }).valid, true);
});
