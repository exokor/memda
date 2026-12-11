'use strict';

const crypto = require('node:crypto');

const VERSION = 2;
const ALGORITHM = 'Ed25519';
const OPERATION = 'delete-created-file';
const MAX_TEXT = 2_048;
const MAX_PATH = 8_192;
const DEFAULT_CLOCK_SKEW_MS = 30_000;

function invalid(message = 'invalid artifact capability') {
  const error = new TypeError(message);
  error.code = 'invalid_capability';
  throw error;
}

function text(value, name, max = MAX_TEXT) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) invalid(`invalid artifact capability ${name}`);
  return value;
}

function integer(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) invalid(`invalid artifact capability ${name}`);
  return value;
}

function importArtifactPublicKey(publicKey) {
  if (publicKey && typeof publicKey === 'object' && publicKey.type === 'public') return publicKey;
  const encoded = text(publicKey, 'public key', 1_024);
  try {
    return crypto.createPublicKey({ key: Buffer.from(encoded, 'base64url'), format: 'der', type: 'spki' });
  } catch {
    return invalid('invalid artifact capability public key');
  }
}

function importArtifactPrivateKey(privateKey) {
  if (privateKey && typeof privateKey === 'object' && privateKey.type === 'private') return privateKey;
  const encoded = text(privateKey, 'private key', 1_024);
  try {
    return crypto.createPrivateKey({ key: Buffer.from(encoded, 'base64url'), format: 'der', type: 'pkcs8' });
  } catch {
    return invalid('invalid artifact capability private key');
  }
}

function exportArtifactPublicKey(publicKey) {
  return importArtifactPublicKey(publicKey).export({ format: 'der', type: 'spki' }).toString('base64url');
}

function exportArtifactPrivateKey(privateKey) {
  return importArtifactPrivateKey(privateKey).export({ format: 'der', type: 'pkcs8' }).toString('base64url');
}

function deriveArtifactAuthorityKid(publicKey) {
  const der = importArtifactPublicKey(publicKey).export({ format: 'der', type: 'spki' });
  return crypto.createHash('sha256').update(der).digest('base64url');
}

function normalizeArtifactCapability(value, { requireSignature = true } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  if (value.version !== VERSION || value.algorithm !== ALGORITHM || value.operation !== OPERATION) {
    const error = new TypeError('unsupported artifact capability version');
    error.code = 'unsupported_capability_version';
    throw error;
  }
  const identity = value.identity;
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) invalid('invalid artifact capability identity');
  const normalized = {
    version: VERSION,
    algorithm: ALGORITHM,
    operation: OPERATION,
    kid: text(value.kid, 'kid', 128),
    authorityEpoch: text(value.authorityEpoch, 'authority epoch', 128),
    capabilityId: text(value.capabilityId, 'capability id', 128),
    path: text(value.path, 'path', MAX_PATH),
    canonicalPath: text(value.canonicalPath, 'canonical path', MAX_PATH),
    projectRoot: text(value.projectRoot, 'project root', MAX_PATH),
    sessionId: text(value.sessionId, 'session id'),
    turnId: text(value.turnId, 'turn id'),
    identity: {
      dev: integer(identity.dev, 'identity.dev'),
      ino: integer(identity.ino, 'identity.ino'),
      size: integer(identity.size, 'identity.size'),
      mtimeMs: integer(identity.mtimeMs, 'identity.mtimeMs'),
      mode: integer(identity.mode, 'identity.mode'),
    },
    issuedAtMs: integer(value.issuedAtMs, 'issuedAtMs'),
    expiresAtMs: integer(value.expiresAtMs, 'expiresAtMs'),
  };
  if (normalized.expiresAtMs <= normalized.issuedAtMs) invalid('invalid artifact capability time window');
  if (requireSignature) normalized.signature = text(value.signature, 'signature', 256);
  return normalized;
}

function canonicalArtifactCapabilityBytes(value) {
  const capability = normalizeArtifactCapability(value, { requireSignature: false });
  return Buffer.from(JSON.stringify([
    capability.version,
    capability.operation,
    capability.kid,
    capability.authorityEpoch,
    capability.capabilityId,
    capability.path,
    capability.canonicalPath,
    capability.projectRoot,
    capability.sessionId,
    capability.turnId,
    [
      capability.identity.dev,
      capability.identity.ino,
      capability.identity.size,
      capability.identity.mtimeMs,
      capability.identity.mode,
    ],
    capability.issuedAtMs,
    capability.expiresAtMs,
  ]));
}

function signArtifactCapability(value, privateKey) {
  const capability = normalizeArtifactCapability(value, { requireSignature: false });
  const signature = crypto.sign(null, canonicalArtifactCapabilityBytes(capability), importArtifactPrivateKey(privateKey));
  return Object.freeze({ ...capability, signature: signature.toString('base64url') });
}

function verifyArtifactCapability(value, publicKey, {
  expectedKid = '',
  expectedAuthorityEpoch = '',
  nowMs = Date.now(),
  clockSkewMs = DEFAULT_CLOCK_SKEW_MS,
} = {}) {
  let capability;
  try {
    capability = normalizeArtifactCapability(value);
  } catch (error) {
    return { valid: false, reason: error.code || 'invalid_capability' };
  }
  if (!publicKey) return { valid: false, reason: 'authority_not_ready' };
  let key;
  try {
    key = importArtifactPublicKey(publicKey);
  } catch {
    return { valid: false, reason: 'authority_not_ready' };
  }
  const activeKid = expectedKid || deriveArtifactAuthorityKid(key);
  if (capability.kid !== activeKid
      || (expectedAuthorityEpoch && capability.authorityEpoch !== expectedAuthorityEpoch)) {
    return { valid: false, reason: 'authority_generation_mismatch' };
  }
  let validSignature = false;
  try {
    validSignature = crypto.verify(
      null,
      canonicalArtifactCapabilityBytes(capability),
      key,
      Buffer.from(capability.signature, 'base64url'),
    );
  } catch {
    validSignature = false;
  }
  if (!validSignature) return { valid: false, reason: 'invalid_signature' };
  const skew = Math.max(0, Number(clockSkewMs) || 0);
  if (nowMs > capability.expiresAtMs + skew) return { valid: false, reason: 'capability_expired' };
  if (nowMs < capability.issuedAtMs - skew) return { valid: false, reason: 'capability_not_yet_valid' };
  return { valid: true, reason: '' };
}

function canonicalLegacyArtifactCapability(value) {
  return JSON.stringify({
    version: value.version, capabilityId: value.capabilityId, path: value.path,
    projectRoot: value.projectRoot, sessionId: value.sessionId, turnId: value.turnId,
    canonicalPath: value.canonicalPath, identity: value.identity,
    issuedAtMs: value.issuedAtMs, expiresAtMs: value.expiresAtMs,
  });
}

function signLegacyArtifactCapability(value, secret) {
  if (value?.version !== 1 || typeof secret !== 'string' || !secret) return null;
  return Object.freeze({
    ...value,
    sig: crypto.createHmac('sha256', secret).update(canonicalLegacyArtifactCapability(value)).digest('hex'),
  });
}

function verifyLegacyArtifactCapability(value, secret, { nowMs = Date.now() } = {}) {
  if (!value || value.version !== 1 || !value.capabilityId || !value.path || typeof secret !== 'string' || !secret) {
    return { valid: false, reason: 'legacy_authority_not_configured' };
  }
  const expected = crypto.createHmac('sha256', secret).update(canonicalLegacyArtifactCapability(value)).digest('hex');
  const actual = String(value.sig || '');
  const left = Buffer.from(actual, 'hex');
  const right = Buffer.from(expected, 'hex');
  if (!left.length || left.length !== right.length || !crypto.timingSafeEqual(left, right)) return { valid: false, reason: 'invalid_signature' };
  if (!Number.isSafeInteger(Number(value.expiresAtMs)) || Number(value.expiresAtMs) <= nowMs) return { valid: false, reason: 'capability_expired' };
  return { valid: true, reason: '' };
}

module.exports = {
  ALGORITHM,
  OPERATION,
  VERSION,
  canonicalArtifactCapabilityBytes,
  deriveArtifactAuthorityKid,
  exportArtifactPrivateKey,
  exportArtifactPublicKey,
  importArtifactPrivateKey,
  importArtifactPublicKey,
  normalizeArtifactCapability,
  signArtifactCapability,
  signLegacyArtifactCapability,
  verifyArtifactCapability,
  verifyLegacyArtifactCapability,
};
