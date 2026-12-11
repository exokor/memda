'use strict';

const crypto = require('node:crypto');
const {
  ALGORITHM,
  deriveArtifactAuthorityKid,
  exportArtifactPrivateKey,
  exportArtifactPublicKey,
  importArtifactPrivateKey,
  signArtifactCapability,
} = require('@memda/shared/artifact-capability');

class ArtifactAuthority {
  constructor({ privateKey = null, authorityEpoch = '' } = {}) {
    this.privateKey = privateKey ? importArtifactPrivateKey(privateKey) : crypto.generateKeyPairSync('ed25519').privateKey;
    this.publicKey = crypto.createPublicKey(this.privateKey);
    this.kid = deriveArtifactAuthorityKid(this.publicKey);
    this.authorityEpoch = authorityEpoch || `auth_${crypto.randomUUID()}`;
    this.issuedCount = 0;
  }

  sign(capability) {
    if (capability.kid !== this.kid || capability.authorityEpoch !== this.authorityEpoch) {
      throw new TypeError('artifact capability authority generation mismatch');
    }
    this.issuedCount += 1;
    return signArtifactCapability(capability, this.privateKey);
  }

  workerBootstrap() {
    return Object.freeze({
      schemaVersion: 1,
      algorithm: ALGORITHM,
      kid: this.kid,
      authorityEpoch: this.authorityEpoch,
      privateKeyPkcs8Der: exportArtifactPrivateKey(this.privateKey),
    });
  }

  publicDescriptor({ instanceTag = process.env.CTM_INSTANCE_TAG || process.env.MEMDA_INSTANCE_TAG || 'local', pid = process.pid } = {}) {
    return Object.freeze({
      schemaVersion: 1,
      algorithm: ALGORITHM,
      kid: this.kid,
      authorityEpoch: this.authorityEpoch,
      publicKeySpkiDer: exportArtifactPublicKey(this.publicKey),
      pid,
      instanceTag: String(instanceTag || 'local'),
      signerReady: true,
    });
  }

  readinessSnapshot() {
    return Object.freeze({
      algorithm: ALGORITHM,
      kidPrefix: this.kid.slice(0, 8),
      authorityEpoch: this.authorityEpoch,
      signerReady: true,
      issuedCount: this.issuedCount,
    });
  }

  static fromWorkerBootstrap(value) {
    if (!value || value.schemaVersion !== 1 || value.algorithm !== ALGORITHM) {
      throw new TypeError('invalid artifact authority worker bootstrap');
    }
    const authority = new ArtifactAuthority({
      privateKey: value.privateKeyPkcs8Der,
      authorityEpoch: value.authorityEpoch,
    });
    if (authority.kid !== value.kid) throw new TypeError('artifact authority worker bootstrap kid mismatch');
    return authority;
  }
}

let defaultArtifactAuthority = new ArtifactAuthority();

function installDefaultArtifactAuthorityFromBootstrap(bootstrap) {
  defaultArtifactAuthority = ArtifactAuthority.fromWorkerBootstrap(bootstrap);
  return defaultArtifactAuthority;
}

const exported = {
  ArtifactAuthority,
  installDefaultArtifactAuthorityFromBootstrap,
};
Object.defineProperty(exported, 'defaultArtifactAuthority', {
  enumerable: true,
  get: () => defaultArtifactAuthority,
});

module.exports = exported;
