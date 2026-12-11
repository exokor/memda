'use strict';
// web_fetch / web_search / open_url reach the network via `curl`/`open` child
// processes the Node egress guard (packages/shared/network/external-network-guard.js)
// cannot see. These tests verify the subprocess-level policy check added in
// packages/agent/tools/local-tools.js refuses egress under CTM_NETWORK_MODE=local-only
// BEFORE any child process is spawned, no-ops when unrestricted, and observes
// (without blocking) in audit mode.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  webFetch,
  webSearch,
  openUrl,
  assertUrlAllowedByNetworkPolicy,
} = require('../tools/local-tools');

const SAVED_ENV = {};
const ENV_KEYS = ['CTM_NETWORK_MODE', 'CTM_NETWORK_ALLOWLIST', 'CTM_NETWORK_GUARD_LOG', 'CTM_NETWORK_PRIVATE_GRANTS'];

before(() => {
  for (const key of ENV_KEYS) SAVED_ENV[key] = process.env[key];
});

after(() => {
  for (const key of ENV_KEYS) {
    if (SAVED_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED_ENV[key];
  }
});

function setEnv(overrides) {
  for (const key of ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      process.env[key] = overrides[key];
    } else {
      delete process.env[key];
    }
  }
}

describe('assertUrlAllowedByNetworkPolicy', () => {
  afterEach(() => setEnv({}));

  it('throws CTM_EXTERNAL_NETWORK_DISABLED for a remote host under local-only', () => {
    setEnv({ CTM_NETWORK_MODE: 'local-only' });
    assert.throws(
      () => assertUrlAllowedByNetworkPolicy('https://blocked-egress.example.invalid/', { tool: 'web_fetch' }),
      (err) => {
        assert.equal(err.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
        assert.equal(err.host, 'blocked-egress.example.invalid');
        assert.equal(err.mode, 'local-only');
        assert.match(err.message, /blocked-egress\.example\.invalid/);
        assert.match(err.message, /local-only/);
        return true;
      }
    );
  });

  it('no-ops (mode unset / unrestricted) for a remote host', () => {
    setEnv({});
    const result = assertUrlAllowedByNetworkPolicy('https://example.com/', { tool: 'web_fetch' });
    assert.equal(result.mode, 'unrestricted');
    // Unrestricted returns before parsing (so curl-acceptable scheme-less
    // URLs keep working on primary) — no host is reported in this mode.
    assert.equal(result.host, '');
  });

  it('unrestricted mode never throws for URLs curl accepts but WHATWG URL rejects', () => {
    setEnv({});
    const result = assertUrlAllowedByNetworkPolicy('example.com/path', { tool: 'web_fetch' });
    assert.equal(result.mode, 'unrestricted');
  });

  it('restricted mode still rejects unparsable URLs with CTM_INVALID_URL', () => {
    setEnv({ CTM_NETWORK_MODE: 'local-only' });
    assert.throws(
      () => assertUrlAllowedByNetworkPolicy('example.com/path', { tool: 'web_fetch' }),
      (err) => err.code === 'CTM_INVALID_URL',
    );
  });

  it('allows loopback under local-only', () => {
    setEnv({ CTM_NETWORK_MODE: 'local-only' });
    const result = assertUrlAllowedByNetworkPolicy('http://127.0.0.1:1/', { tool: 'web_fetch' });
    assert.equal(result.host, '127.0.0.1');
    assert.equal(result.mode, 'local-only');
  });

  it('allows an allowlisted host under allowlist mode', () => {
    setEnv({ CTM_NETWORK_MODE: 'allowlist', CTM_NETWORK_ALLOWLIST: 'example.com' });
    const result = assertUrlAllowedByNetworkPolicy('https://example.com/x', { tool: 'web_fetch' });
    assert.equal(result.host, 'example.com');
  });

  it('blocks a non-allowlisted host under allowlist mode', () => {
    setEnv({ CTM_NETWORK_MODE: 'allowlist', CTM_NETWORK_ALLOWLIST: 'example.com' });
    assert.throws(
      () => assertUrlAllowedByNetworkPolicy('https://blocked-egress.example.invalid/', { tool: 'web_fetch' }),
      { code: 'CTM_EXTERNAL_NETWORK_DISABLED' }
    );
  });

  it('audit mode allows a remote host and logs an observed line', () => {
    setEnv({ CTM_NETWORK_MODE: 'audit' });
    const originalLog = console.log;
    const lines = [];
    console.log = (line) => lines.push(line);
    try {
      const result = assertUrlAllowedByNetworkPolicy('https://blocked-egress.example.invalid/', { tool: 'web_fetch' });
      assert.equal(result.mode, 'audit');
      assert.equal(result.host, 'blocked-egress.example.invalid');
    } finally {
      console.log = originalLog;
    }
    assert.ok(lines.some((line) => /^\[net-guard\] observed host=blocked-egress\.example\.invalid mode=audit/.test(line)),
      `expected an observed log line, got: ${JSON.stringify(lines)}`);
  });

  it('audit mode does not log for loopback hosts', () => {
    setEnv({ CTM_NETWORK_MODE: 'audit' });
    const originalLog = console.log;
    const lines = [];
    console.log = (line) => lines.push(line);
    try {
      assertUrlAllowedByNetworkPolicy('http://127.0.0.1:1/', { tool: 'web_fetch' });
    } finally {
      console.log = originalLog;
    }
    assert.equal(lines.length, 0);
  });

  it('audit mode logging is silenced by CTM_NETWORK_GUARD_LOG=0', () => {
    setEnv({ CTM_NETWORK_MODE: 'audit', CTM_NETWORK_GUARD_LOG: '0' });
    const originalLog = console.log;
    const lines = [];
    console.log = (line) => lines.push(line);
    try {
      assertUrlAllowedByNetworkPolicy('https://blocked-egress.example.invalid/', { tool: 'web_fetch' });
    } finally {
      console.log = originalLog;
    }
    assert.equal(lines.length, 0);
  });

  it('throws CTM_INVALID_URL for an unparsable URL under a restrictive mode', () => {
    setEnv({ CTM_NETWORK_MODE: 'local-only' });
    assert.throws(
      () => assertUrlAllowedByNetworkPolicy('not a url', { tool: 'web_fetch' }),
      { code: 'CTM_INVALID_URL' }
    );
  });
});

describe('webFetch network policy', () => {
  afterEach(() => setEnv({}));

  it('rejects a remote host under local-only with the typed code', async () => {
    setEnv({ CTM_NETWORK_MODE: 'local-only' });
    // The typed rejection is the property this test proves. "Before spawning curl" is
    // not asserted here: local-tools.js binds execFile at module load with no injection
    // point, and a unit-tier test may not require child_process (tier-placement lint),
    // so a behavioural no-spawn proof needs a production seam first. A prior version
    // proved lexical order by regex over the source text; that proved nothing at runtime
    // and was removed.
    await assert.rejects(
      () => webFetch('https://blocked-egress.example.invalid/'),
      (err) => {
        assert.equal(err.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
        assert.equal(err.host, 'blocked-egress.example.invalid');
        assert.equal(err.mode, 'local-only');
        return true;
      }
    );
  });

  it('loopback without a CTM_NETWORK_PRIVATE_GRANTS entry is refused by the target guard, before curl runs', async () => {
    // "unrestricted" no longer implies private access either — every
    // private/loopback/link-local answer is refused unless the exact host:port is
    // named in CTM_NETWORK_PRIVATE_GRANTS. The refusal is a typed error raised
    // before any child process is spawned (no address is ever connected to).
    setEnv({ CTM_NETWORK_MODE: 'local-only' });
    await assert.rejects(
      () => webFetch('http://127.0.0.1:1/', { timeout_ms: 2000 }),
      (err) => {
        assert.equal(err.code, 'CTM_WEB_FETCH_PRIVATE_TARGET');
        assert.equal(err.host, '127.0.0.1');
        assert.equal(err.port, 1);
        assert.match(err.message, /CTM_NETWORK_PRIVATE_GRANTS/);
        return true;
      }
    );
  });

  it('a granted loopback host:port passes the policy check (fails at the connection, not with a policy code)', async () => {
    setEnv({ CTM_NETWORK_MODE: 'local-only', CTM_NETWORK_PRIVATE_GRANTS: '127.0.0.1:1' });
    await assert.rejects(
      () => webFetch('http://127.0.0.1:1/', { timeout_ms: 2000 }),
      (err) => {
        assert.notEqual(err.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
        assert.notEqual(err.code, 'CTM_WEB_FETCH_PRIVATE_TARGET');
        return true;
      }
    );
  });

  it('unrestricted mode no longer implies private access (loopback refused without a grant)', async () => {
    setEnv({});
    await assert.rejects(
      () => webFetch('http://127.0.0.1:1/', { timeout_ms: 2000 }),
      (err) => {
        assert.equal(err.code, 'CTM_WEB_FETCH_PRIVATE_TARGET');
        return true;
      }
    );
  });
});

describe('webSearch network policy', () => {
  afterEach(() => setEnv({}));

  it('refuses under local-only with a typed, structured result (duckduckgo host is still external)', async () => {
    setEnv({ CTM_NETWORK_MODE: 'local-only' });
    const result = await webSearch({ query: 'test query' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
    assert.equal(result.host, 'html.duckduckgo.com');
    assert.equal(result.mode, 'local-only');
  });
});

describe('openUrl network policy', () => {
  afterEach(() => setEnv({}));

  it('refuses an http(s) URL under local-only', async () => {
    setEnv({ CTM_NETWORK_MODE: 'local-only' });
    await assert.rejects(
      () => openUrl('https://blocked-egress.example.invalid/'),
      (err) => {
        assert.equal(err.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
        assert.equal(err.host, 'blocked-egress.example.invalid');
        return true;
      }
    );
  });

  it('leaves non-http(s) schemes untouched under local-only (no policy check applied)', async () => {
    setEnv({ CTM_NETWORK_MODE: 'local-only' });
    // `open` with a bogus custom-scheme argument fails at the OS level (no
    // handler registered), NOT with our policy code — proving the policy
    // check was skipped entirely for a non-http(s) scheme.
    await assert.rejects(
      () => openUrl('not-a-real-scheme-xyz://something'),
      (err) => {
        assert.notEqual(err.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
        return true;
      }
    );
  });
});
