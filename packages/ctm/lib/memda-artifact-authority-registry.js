'use strict';

const {
  ALGORITHM,
  deriveArtifactAuthorityKid,
  importArtifactPublicKey,
  verifyArtifactCapability,
} = require('@memda/shared/artifact-capability');

class ArtifactAuthorityRegistry {
  constructor() {
    this.active = null;
    this.lastErrorCode = '';
    this.pairCount = 0;
    this.verifyCounts = new Map();
  }

  pair(descriptor, {
    expectedPid = 0,
    expectedInstanceTag = '',
    supervisorGeneration = 0,
  } = {}) {
    const fail = (reason) => {
      this.lastErrorCode = reason;
      return { ok: false, reason };
    };
    if (!descriptor || descriptor.schemaVersion !== 1 || descriptor.algorithm !== ALGORITHM || descriptor.signerReady !== true) {
      return fail('invalid_descriptor');
    }
    if (typeof descriptor.authorityEpoch !== 'string' || !descriptor.authorityEpoch
        || descriptor.authorityEpoch.length > 128) return fail('invalid_descriptor');
    if (expectedPid && Number(descriptor.pid) !== Number(expectedPid)) return fail('pid_mismatch');
    if (expectedInstanceTag && String(descriptor.instanceTag) !== String(expectedInstanceTag)) return fail('instance_tag_mismatch');
    let publicKey;
    try {
      publicKey = importArtifactPublicKey(descriptor.publicKeySpkiDer);
    } catch {
      return fail('invalid_public_key');
    }
    if (deriveArtifactAuthorityKid(publicKey) !== descriptor.kid) return fail('kid_mismatch');
    this.active = Object.freeze({
      algorithm: ALGORITHM,
      kid: descriptor.kid,
      authorityEpoch: String(descriptor.authorityEpoch || ''),
      publicKey,
      memdaPid: Number(descriptor.pid) || null,
      instanceTag: String(descriptor.instanceTag || ''),
      supervisorGeneration: Number(supervisorGeneration) || 0,
      pairedAt: new Date().toISOString(),
    });
    this.lastErrorCode = '';
    this.pairCount += 1;
    return { ok: true, reason: '' };
  }

  clear(reason = 'cleared') {
    this.active = null;
    this.lastErrorCode = String(reason || 'cleared');
  }

  verify(capability, options = {}) {
    const result = this.active
      ? verifyArtifactCapability(capability, this.active.publicKey, {
        expectedKid: this.active.kid,
        expectedAuthorityEpoch: this.active.authorityEpoch,
        ...options,
      })
      : { valid: false, reason: 'authority_not_ready' };
    const key = result.valid ? 'valid' : result.reason;
    this.verifyCounts.set(key, (this.verifyCounts.get(key) || 0) + 1);
    return result;
  }

  snapshot() {
    const active = this.active;
    return Object.freeze({
      algorithm: ALGORITHM,
      kidPrefix: active?.kid?.slice(0, 8) || '',
      authorityEpoch: active?.authorityEpoch || '',
      memdaPid: active?.memdaPid || null,
      instanceTag: active?.instanceTag || '',
      supervisorGeneration: active?.supervisorGeneration || 0,
      signerReady: Boolean(active),
      verifierReady: Boolean(active),
      paired: Boolean(active),
      pairedAt: active?.pairedAt || '',
      lastErrorCode: this.lastErrorCode,
      pairCount: this.pairCount,
      verifyCounts: Object.fromEntries(this.verifyCounts),
    });
  }
}

const defaultArtifactAuthorityRegistry = new ArtifactAuthorityRegistry();

module.exports = {
  ArtifactAuthorityRegistry,
  defaultArtifactAuthorityRegistry,
};
