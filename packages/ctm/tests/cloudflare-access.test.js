'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  createCloudflareAccessVerifier,
  loadCloudflareAccessConfig,
  normalizeCloudflareAccessSettings,
  shouldValidateRequest,
  verifyTokenWithKeys,
} = require('../lib/cloudflare-access');

const NOW = Date.parse('2026-05-05T12:00:00Z');

function makeKey(kid) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    kid,
    privateKey,
    jwk: {
      ...publicKey.export({ format: 'jwk' }),
      kid,
      alg: 'RS256',
      use: 'sig',
    },
  };
}

function b64urlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signJwt(key, payloadPatch = {}) {
  const header = { alg: 'RS256', typ: 'JWT', kid: key.kid };
  const payload = {
    iss: 'https://team.cloudflareaccess.com',
    aud: ['aud-ctm-phone'],
    email: 'owner@example.com',
    sub: 'owner-subject',
    iat: Math.floor(NOW / 1000) - 10,
    exp: Math.floor(NOW / 1000) + 300,
    ...payloadPatch,
  };
  const signingInput = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput), key.privateKey).toString('base64url');
  return `${signingInput}.${sig}`;
}

function env(extra = {}) {
  return {
    CTM_CF_ACCESS_ENABLED: '1',
    CTM_CF_ACCESS_HOSTS: 'ctm.example.com',
    CTM_CF_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
    CTM_CF_ACCESS_AUD: 'aud-ctm-phone',
    CTM_CF_ACCESS_EMAILS: 'owner@example.com',
    CTM_CF_ACCESS_JWKS_URL: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs',
    ...extra,
  };
}

function req(headers = {}) {
  return {
    headers: {
      host: 'ctm.example.com',
      ...headers,
    },
    socket: { remoteAddress: '203.0.113.10' },
  };
}

test('Cloudflare Access config normalizes required fields and host matching', () => {
  const config = loadCloudflareAccessConfig(env({
    CTM_CF_ACCESS_HOSTS: 'https://ctm.example.com, ctm-backup.example.com:443',
    CTM_CF_ACCESS_EMAILS: 'Owner@Example.com owner@example.com',
  }));
  assert.equal(config.enabled, true);
  assert.equal(config.configured, true);
  assert.deepEqual(config.hosts, ['ctm.example.com', 'ctm-backup.example.com']);
  assert.deepEqual(config.emails, ['owner@example.com']);
  assert.equal(shouldValidateRequest(req(), config).validate, true);
  assert.equal(shouldValidateRequest(req({ host: 'tailnet.example.ts.net' }), config).reason, 'host_not_matched');
  assert.equal(shouldValidateRequest(req(), config, { isLocalhost: () => true }).validate, true);
  const allRemoteConfig = loadCloudflareAccessConfig(env({ CTM_CF_ACCESS_HOSTS: '' }));
  assert.equal(shouldValidateRequest(req(), allRemoteConfig, { isLocalhost: () => true }).reason, 'loopback');

  assert.throws(
    () => normalizeCloudflareAccessSettings({ enabled: true, hosts: 'ctm.example.com' }, {}),
    /Cloudflare Access settings missing/,
  );
});

test('Cloudflare Access JWT verification checks issuer, audience, email, expiry, and signature', () => {
  const key = makeKey('kid-1');
  const config = loadCloudflareAccessConfig(env());
  const good = verifyTokenWithKeys(signJwt(key), [key.jwk], config, NOW);
  assert.equal(good.ok, true);
  assert.equal(good.email, 'owner@example.com');

  assert.equal(verifyTokenWithKeys(signJwt(key, { iss: 'https://evil.example.com' }), [key.jwk], config, NOW).code, 'cloudflare_access_issuer_invalid');
  assert.equal(verifyTokenWithKeys(signJwt(key, { aud: ['wrong-aud'] }), [key.jwk], config, NOW).code, 'cloudflare_access_audience_invalid');
  assert.equal(verifyTokenWithKeys(signJwt(key, { email: 'intruder@example.com' }), [key.jwk], config, NOW).code, 'cloudflare_access_email_invalid');
  assert.equal(verifyTokenWithKeys(signJwt(key, { exp: Math.floor(NOW / 1000) - 120 }), [key.jwk], config, NOW).code, 'cloudflare_access_expired');

  const otherKey = makeKey('kid-1');
  assert.equal(verifyTokenWithKeys(signJwt(key), [otherKey.jwk], config, NOW).code, 'cloudflare_access_signature_invalid');
  assert.equal(verifyTokenWithKeys('not-a-jwt', [key.jwk], config, NOW).code, 'cloudflare_access_jwt_malformed');
});

test('Cloudflare Access is inert by default and cannot be half-enabled', () => {
  // Legacy/optional transport: with no CTM_CF_ACCESS_* env it must be a no-op so
  // it never gates ordinary loopback/Tailscale/devtunnel traffic.
  const disabled = createCloudflareAccessVerifier({ env: {}, now: () => NOW, logger: { warn() {} } });
  assert.equal(disabled.publicConfig().enabled, false);
  const skipped = disabled.verifyRequestSync(req({ 'cf-access-jwt-assertion': 'x' }));
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, 'disabled');

  // Enabled but missing required config must FAIL CLOSED, never silently allow.
  const halfEnabled = createCloudflareAccessVerifier({
    env: { CTM_CF_ACCESS_ENABLED: '1' },
    now: () => NOW,
    logger: { warn() {} },
  });
  assert.equal(halfEnabled.publicConfig().enabled, true);
  assert.equal(halfEnabled.publicConfig().configured, false);
  const denied = halfEnabled.verifyRequestSync(req({ 'cf-access-jwt-assertion': 'x' }));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'cloudflare_access_not_configured');
});

test('Cloudflare Access verifier fails closed before cache, then validates after JWKS refresh', async () => {
  const key = makeKey('kid-1');
  const token = signJwt(key);
  const verifier = createCloudflareAccessVerifier({
    env: env(),
    now: () => NOW,
    logger: { warn() {} },
    fetch: async () => ({
      ok: true,
      json: async () => ({ keys: [key.jwk] }),
    }),
  });

  assert.equal(verifier.verifyRequestSync(req({ 'cf-access-jwt-assertion': token })).code, 'cloudflare_access_key_unavailable');
  const asyncDecision = await verifier.verifyRequest(req({ 'cf-access-jwt-assertion': token }));
  assert.equal(asyncDecision.ok, true);
  assert.equal(verifier.verifyRequestSync(req({ 'cf-access-jwt-assertion': token })).ok, true);
  assert.equal(verifier.verifyRequestSync(req()).code, 'cloudflare_access_header_missing');
});

test('Cloudflare Access verifier refreshes JWKS on key rotation without accepting wrong audience', async () => {
  const oldKey = makeKey('old-kid');
  const newKey = makeKey('new-kid');
  let calls = 0;
  const verifier = createCloudflareAccessVerifier({
    env: env(),
    now: () => NOW,
    logger: { warn() {} },
    fetch: async () => {
      calls += 1;
      return {
        ok: true,
        json: async () => ({ keys: calls === 1 ? [oldKey.jwk] : [oldKey.jwk, newKey.jwk] }),
      };
    },
  });

  assert.equal((await verifier.verifyRequest(req({ 'cf-access-jwt-assertion': signJwt(oldKey) }))).ok, true);
  assert.equal(calls, 1);
  assert.equal((await verifier.verifyRequest(req({ 'cf-access-jwt-assertion': signJwt(newKey) }))).ok, true);
  assert.equal(calls, 2);
  const wrongAud = await verifier.verifyRequest(req({ 'cf-access-jwt-assertion': signJwt(newKey, { aud: ['other-aud'] }) }));
  assert.equal(wrongAud.code, 'cloudflare_access_audience_invalid');
});
