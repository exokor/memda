'use strict';

// Unit tier for the anonymous update-check helper. Pure logic only --
// the network paths (stub registry, request headers, no-npm-spawn) live in
// tests-integration/update-check-anonymous.test.js, which starts a server.
//
// @test-inputs: ../lib/registry-latest-version.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_REGISTRY_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  latestVersionUrl,
  fetchLatestVersion,
  isNewer,
  lag,
} = require('../lib/registry-latest-version');

describe('registry-latest-version constants', () => {
  it('defaults to the public npm registry and the npm view timeout it replaced', () => {
    assert.equal(DEFAULT_REGISTRY_BASE_URL, 'https://registry.npmjs.org');
    assert.equal(DEFAULT_TIMEOUT_MS, 15000);
  });
});

describe('latestVersionUrl', () => {
  it('builds the abbreviated /latest document URL on the default base', () => {
    assert.equal(latestVersionUrl('some-package'), 'https://registry.npmjs.org/some-package/latest');
  });

  it('accepts an injected base (test stub) and tolerates a trailing slash', () => {
    assert.equal(latestVersionUrl('some-package', 'http://127.0.0.1:8080'), 'http://127.0.0.1:8080/some-package/latest');
    assert.equal(latestVersionUrl('some-package', 'http://127.0.0.1:8080///'), 'http://127.0.0.1:8080/some-package/latest');
  });

  it('encodes a scoped package name as one path segment', () => {
    assert.equal(latestVersionUrl('@scope/pkg', 'https://example.invalid'), 'https://example.invalid/%40scope%2Fpkg/latest');
  });
});

describe('isNewer / lag (moved verbatim out of agent.js checkForUpdates)', () => {
  it('reports a newer published version', () => {
    assert.equal(isNewer('1.2.4', '1.2.3'), true);
    assert.equal(isNewer('2.0.0', '1.99.99'), true);
    assert.equal(isNewer('1.10.0', '1.9.0'), true);
  });

  it('reports the same version as not newer (no alert during local dev)', () => {
    assert.equal(isNewer('1.2.3', '1.2.3'), false);
  });

  it('reports an older published version as not newer', () => {
    assert.equal(isNewer('1.2.2', '1.2.3'), false);
    assert.equal(isNewer('0.9.9', '1.0.0'), false);
    assert.equal(isNewer('1.9.0', '1.10.0'), false);
  });

  it('computes a per-segment, never-negative lag', () => {
    assert.deepEqual(lag('1.2.3', '1.2.3'), { major: 0, minor: 0, patch: 0 });
    assert.deepEqual(lag('1.3.5', '1.2.3'), { major: 0, minor: 1, patch: 2 });
    assert.deepEqual(lag('2.0.0', '1.99.9'), { major: 1, minor: 0, patch: 0 });
  });
});

describe('fetchLatestVersion input validation', () => {
  it('rejects a missing or non-string package name before any request', async () => {
    await assert.rejects(() => fetchLatestVersion(''), /registry_package_required/);
    await assert.rejects(() => fetchLatestVersion(undefined), /registry_package_required/);
  });

  it('rejects a base URL that is not http/https instead of reaching the network', async () => {
    // No server binding, no egress: URL parsing/client selection is the seam under
    // test here, and the hermetic runner blocks non-loopback egress anyway.
    await assert.rejects(() => fetchLatestVersion('some-package', { baseUrl: 'ftp://127.0.0.1:1' }));
  });
});
