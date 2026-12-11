'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildCanonicalOriginStatus,
  isEphemeralTunnelOrigin,
  isStableRemoteOrigin,
  normalizeOrigin,
} = require('../lib/canonical-origin');

test('canonical origin prefers explicit stable env over rotating current tunnel', () => {
  const status = buildCanonicalOriginStatus({
    env: {
      CTM_CANONICAL_PUBLIC_ORIGIN: 'https://ctm.example.test/m/',
      CTM_ALLOWED_ORIGINS: 'https://tunnel03-3456.usw2.devtunnels.ms',
    },
    currentOrigin: 'https://tunnel03-3456.usw2.devtunnels.ms/m/',
  });

  assert.equal(status.ok, true);
  assert.equal(status.origin, 'https://ctm.example.test');
  assert.equal(status.source, 'canonical_env');
  assert.equal(status.stable, true);
  assert.equal(status.current_origin, 'https://tunnel03-3456.usw2.devtunnels.ms');
  assert.equal(status.warnings.includes('current_origin_differs_from_canonical'), true);
  assert.equal(status.warnings.includes('current_origin_is_ephemeral'), true);
});

test('canonical origin can fall back to stable allowed origin', () => {
  const status = buildCanonicalOriginStatus({
    env: {},
    allowedOrigins: [
      'https://rotating.trycloudflare.com',
      'https://phone.ctm.example.test',
    ],
    currentOrigin: 'https://rotating.trycloudflare.com',
  });

  assert.equal(status.origin, 'https://phone.ctm.example.test');
  assert.equal(status.source, 'allowed_origin');
  assert.equal(status.stable, true);
});

test('canonical origin marks dev tunnels as available but unstable when no stable provider exists', () => {
  const status = buildCanonicalOriginStatus({
    env: {},
    currentOrigin: 'https://abc-3456.usw2.devtunnels.ms',
  });

  assert.equal(status.ok, true);
  assert.equal(status.origin, 'https://abc-3456.usw2.devtunnels.ms');
  assert.equal(status.stable, false);
  assert.equal(status.warnings.includes('canonical_origin_not_stable'), true);
});

test('origin helpers normalize and classify remote origins', () => {
  assert.equal(normalizeOrigin('https://example.test/path?q=1'), 'https://example.test');
  assert.equal(normalizeOrigin('file:///tmp/a'), '');
  assert.equal(isEphemeralTunnelOrigin('https://abc.usw2.devtunnels.ms'), true);
  assert.equal(isEphemeralTunnelOrigin('https://name.trycloudflare.com'), true);
  assert.equal(isStableRemoteOrigin('https://ctm.example.test'), true);
  assert.equal(isStableRemoteOrigin('https://abc.usw2.devtunnels.ms'), false);
  assert.equal(isStableRemoteOrigin('http://127.0.0.1:3456'), true);
  assert.equal(isStableRemoteOrigin('http://[::1]:3456'), true);
});

test('canonical-origin loopback classification delegates to the shared header-name rule', () => {
  // Today's behaviour: a *.localhost subdomain over plaintext HTTP counts as loopback.
  assert.equal(isStableRemoteOrigin('http://box-a.localhost:3556'), true);
  // The stricter shared rule rejects an empty label.
  assert.equal(isStableRemoteOrigin('http://a..localhost:1'), false);
  // IPv6 bracket form still recomputes to loopback.
  assert.equal(isStableRemoteOrigin('http://[::1]:3456'), true);
});
