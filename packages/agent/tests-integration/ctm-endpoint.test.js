'use strict';

// packages/agent/lib/ctm-endpoint.js
// is the single source of truth for the "where is CTM" port/base-url fallback that dozens of
// sites previously hardcoded as `|| 3456`. Precedence: CTM_PORT > DEV_CTM_PORT > 3456 for the
// port; CTM_BASE_URL > `http://127.0.0.1:${ctmPort()}` for the base url. Verified via
// spawned child processes (never mutating process.env at top level per repo test rules).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { execPath } = require('node:process');

const modulePath = path.resolve(__dirname, '..', 'lib', 'ctm-endpoint.js');

function runWithEnv(envOverrides) {
  const probe = `
    const { ctmPort, ctmBaseUrl } = require(${JSON.stringify(modulePath)});
    process.stdout.write(JSON.stringify({ port: ctmPort(), baseUrl: ctmBaseUrl() }));
  `;
  const env = { ...process.env };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const result = spawnSync(execPath, ['-e', probe], { encoding: 'utf8', env });
  assert.equal(result.status, 0, `child failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

describe('ctm-endpoint precedence matrix', () => {
  it('neither CTM_PORT nor DEV_CTM_PORT set -> defaults to 3456', () => {
    const out = runWithEnv({ CTM_PORT: undefined, DEV_CTM_PORT: undefined, CTM_BASE_URL: undefined });
    assert.equal(out.port, 3456);
    assert.equal(out.baseUrl, 'http://127.0.0.1:3456');
  });

  it('DEV_CTM_PORT set alone -> used', () => {
    const out = runWithEnv({ CTM_PORT: undefined, DEV_CTM_PORT: '5555', CTM_BASE_URL: undefined });
    assert.equal(out.port, 5555);
    assert.equal(out.baseUrl, 'http://127.0.0.1:5555');
  });

  it('CTM_PORT set alone -> used', () => {
    const out = runWithEnv({ CTM_PORT: '6001', DEV_CTM_PORT: undefined, CTM_BASE_URL: undefined });
    assert.equal(out.port, 6001);
    assert.equal(out.baseUrl, 'http://127.0.0.1:6001');
  });

  it('both CTM_PORT and DEV_CTM_PORT set -> CTM_PORT wins', () => {
    const out = runWithEnv({ CTM_PORT: '6001', DEV_CTM_PORT: '5555', CTM_BASE_URL: undefined });
    assert.equal(out.port, 6001);
    assert.equal(out.baseUrl, 'http://127.0.0.1:6001');
  });

  it('CTM_BASE_URL set -> overrides port-derived base url entirely, port still resolves independently', () => {
    const out = runWithEnv({ CTM_PORT: '6001', DEV_CTM_PORT: undefined, CTM_BASE_URL: 'http://example.test:9999' });
    assert.equal(out.port, 6001);
    assert.equal(out.baseUrl, 'http://example.test:9999');
  });
});
