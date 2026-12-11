'use strict';

const crypto = require('crypto');

const proofs = new WeakMap();

function hasOwnerMarker(auth) {
  return auth.source === 'microsoft-owner-session'
    || auth.principal?.kind === 'owner'
    || ['ownerSessionId', 'ownerGeneration', 'ownerExpiresAt', 'ownerIdleExpiresAt']
      .some((key) => Object.prototype.hasOwnProperty.call(auth, key));
}

function matchesDeviceShape(auth, deviceId) {
  return !!auth && typeof auth === 'object'
    && auth.authenticated === true && auth.isLoopback === false
    && auth.source === 'device-token' && auth.transport === 'remote'
    && typeof deviceId === 'string' && deviceId.length > 0 && deviceId.length <= 160
    && deviceId === deviceId.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(deviceId)
    && auth.deviceId === deviceId && !hasOwnerMarker(auth);
}

function digest(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function captureDeviceCredentialProof(auth, { token, stepUpToken } = {}) {
  if (!matchesDeviceShape(auth, auth?.deviceId) || typeof token !== 'string' || token.length === 0) return null;
  const proof = Object.freeze({
    deviceId: auth.deviceId,
    credentialDigest: digest(token),
    ...(typeof stepUpToken === 'string' && stepUpToken.length > 0
      ? { stepUpDigest: digest(stepUpToken) } : {}),
  });
  proofs.set(auth, { proof, shape: { authenticated: true, isLoopback: false, source: 'device-token', transport: 'remote', deviceId: auth.deviceId } });
  return proof;
}

function captureDeviceCredentialProofFromRequest(auth, req, url, { getAuthToken, getCookie } = {}) {
  if (typeof getAuthToken !== 'function' || typeof getCookie !== 'function') return null;
  return captureDeviceCredentialProof(auth, {
    token: getAuthToken(req, url),
    stepUpToken: getCookie(req, 'ctm_step_up'),
  });
}

function getDeviceCredentialProof(auth) {
  if (!auth || typeof auth !== 'object') return null;
  const stored = proofs.get(auth);
  if (!stored || !matchesDeviceShape(auth, stored.shape.deviceId)) return null;
  return stored.proof;
}

function transferDeviceCredentialProof(original, clone) {
  const proof = getDeviceCredentialProof(original);
  if (!proof || !clone || typeof clone !== 'object' || !matchesDeviceShape(clone, proof.deviceId)) return null;
  proofs.set(clone, { proof, shape: { authenticated: true, isLoopback: false, source: 'device-token', transport: 'remote', deviceId: proof.deviceId } });
  return proof;
}

module.exports = { captureDeviceCredentialProof, captureDeviceCredentialProofFromRequest,
  transferDeviceCredentialProof, getDeviceCredentialProof };
