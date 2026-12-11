'use strict';

const crypto = require('node:crypto');

function keyError(kid = '') {
  const error = new Error('Durable goal wait input encryption key is unavailable');
  error.code = 'GOAL_INPUT_KEY_UNAVAILABLE';
  error.status = 503;
  error.details = { kid: String(kid || ''), recoveryAction: 'restore_runtime_goal_input_keyring' };
  return error;
}

function decodeKey(value, kid) {
  if (Buffer.isBuffer(value) && value.length === 32) return value;
  const raw = String(value || '').trim();
  const key = /^[a-f0-9]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw keyError(kid);
  return key;
}

// Pin the GCM authentication tag to the full 128 bits in both
// directions. Node otherwise accepts a truncated tag when deciphering, so a 4-byte
// tag would verify as authentic.
const GCM_OPTIONS = { authTagLength: 16 };

function createRuntimeGoalInputKeyring({ activeKid = '', keys = {}, legacyKey = '' } = {}) {
  const normalized = new Map(Object.entries(keys || {}).map(([kid, value]) => [String(kid), decodeKey(value, kid)]));
  const active = String(activeKid || '').trim();
  return {
    activeKid: active,
    protect(value, aad) {
      if (!active || !normalized.has(active)) throw keyError(active);
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', normalized.get(active), nonce, GCM_OPTIONS);
      cipher.setAAD(Buffer.from(String(aad)));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return { v: 1, kid: active, nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
    },
    reveal(envelope, aad) {
      const kid = String(envelope?.kid || '').trim();
      const key = kid ? normalized.get(kid) : (legacyKey ? decodeKey(legacyKey, 'legacy') : null);
      if (!key) throw keyError(kid || 'legacy');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64'), GCM_OPTIONS);
      decipher.setAAD(Buffer.from(String(aad)));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      return JSON.parse(Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final(),
      ]).toString('utf8'));
    },
  };
}

function runtimeGoalInputKeyringFromEnv(env = process.env) {
  let keys = {};
  try { keys = JSON.parse(String(env.CTM_RUNTIME_GOAL_INPUT_KEYS || '{}')); }
  catch { throw keyError('invalid_keyring_json'); }
  return createRuntimeGoalInputKeyring({
    activeKid: env.CTM_RUNTIME_GOAL_INPUT_ACTIVE_KID || '',
    keys,
    legacyKey: env.CTM_RUNTIME_GOAL_INPUT_LEGACY_KEY || '',
  });
}

module.exports = { createRuntimeGoalInputKeyring, runtimeGoalInputKeyringFromEnv, keyError };
