'use strict';

//
// The redirect listener both interactive OAuth flows now share
// (lib/loopback-callback.js) must:
//   * bind loopback literals only, on both families; skip a family the host does
//     not implement (EADDRNOTAVAIL/EAFNOSUPPORT) and fail — BEFORE the browser
//     opens, with the port named — on anything else;
//   * consume exactly ONE structurally complete callback (matching `state` plus a
//     non-empty `code`, or an OAuth `error` parameter) and 400 every other
//     request without cancelling the pending flow;
//   * close every listener on completion, cancellation, exchange failure and
//     timeout (injected clock).
//
// Real listeners on leased ports, stub exchanges, no external network, no browser.
// The two flows themselves are exercised once each through the same helper.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');
const { startLoopbackCallback } = require('../lib/loopback-callback');
const slack = require('../tools/slack-mcp.js');
const mcpClient = require('../skills/mcp-client.js');

const LOOPBACK_LITERALS = ['127.0.0.1', '::1'];

// ── fixtures ────────────────────────────────────────────────────────────────

function callbackUrl(host, port, query, pathName = '/callback') {
  const hostPart = host === '::1' ? '[::1]' : host;
  return `http://${hostPart}:${port}${pathName}${query || ''}`;
}

function request(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('test client timeout')));
  });
}

// Never a bare number: the port is leased (or bound-then-released) by the shared
// helper, never probed and re-bound here.
async function leasePort() {
  return pickPortNumber();
}

function openSignal() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, fire: resolve };
}

// A clock the test drives: nothing fires until `fire()`.
function fakeClock() {
  const pending = new Map();
  let nextId = 0;
  let notifyArmed;
  const armed = new Promise((r) => { notifyArmed = r; });
  return {
    setTimeout(fn, ms) {
      nextId += 1;
      pending.set(nextId, { fn, ms });
      if (notifyArmed) { notifyArmed(); notifyArmed = null; }
      return nextId;
    },
    clearTimeout(id) { pending.delete(id); },
    pendingCount: () => pending.size,
    whenArmed: () => armed,
    fire() {
      const entries = [...pending.values()];
      pending.clear();
      for (const entry of entries) entry.fn();
    },
  };
}

// A stub `createServer` stand-in for a family the host does not implement: the
// bind fails with the kernel's own EAFNOSUPPORT.
function unsupportedFamilyServer() {
  const server = new EventEmitter();
  server.listen = () => {
    setImmediate(() => {
      server.emit('error', Object.assign(new Error('address family not supported'), { code: 'EAFNOSUPPORT' }));
    });
  };
  server.close = () => {};
  server.address = () => null;
  return server;
}

async function bindAndClose(host, port) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, host, () => server.close(() => resolve()));
  });
}

const QUIET = { log: () => {} };

// No test here shrinks the flow's own deadline: every case either completes or
// fails well before the production default, and the one deadline case drives the
// injected clock instead of the wall clock.

// ── the helper ──────────────────────────────────────────────────────────────

describe('loopback-callback helper', () => {
  it('binds loopback literals only and resolves with the exchange result', async () => {
    const port = await leasePort();
    let bound = null;
    const opened = openSignal();
    let response;
    const flow = startLoopbackCallback({
      ...QUIET,
      port,
      expectedState: 'state-ok',
      onBound: (entries) => { bound = entries; },
      openBrowser: () => {
        opened.fire();
        response = request(callbackUrl('127.0.0.1', port, '?code=abc&state=state-ok'));
      },
      onComplete: async ({ code }) => ({ token: 'T:' + code }),
    });

    await opened.promise;
    assert.ok(bound && bound.length >= 1, 'at least one family bound');
    for (const entry of bound) {
      assert.ok(LOOPBACK_LITERALS.includes(entry.host), `bound host ${entry.host} is a loopback literal`);
      assert.ok(LOOPBACK_LITERALS.includes(entry.address.address),
        `server.address().address ${entry.address.address} is a loopback literal`);
      assert.ok(entry.address.port > 0);
    }

    const res = await response;
    assert.equal(res.status, 200);
    assert.deepEqual(await flow, { token: 'T:abc' });
  });

  it('a wrong state is a 400 that leaves the flow waiting, then the valid callback succeeds with exactly one exchange', async () => {
    const port = await leasePort();
    const exchanges = [];
    const opened = openSignal();
    let badResponse;
    const flow = startLoopbackCallback({
      ...QUIET,
      port,
      expectedState: 'state-ok',
      openBrowser: () => {
        opened.fire();
        badResponse = request(callbackUrl('127.0.0.1', port, '?code=abc&state=nope'));
      },
      onComplete: async ({ code }) => { exchanges.push(code); return 'TOKEN'; },
    });

    await opened.promise;
    const bad = await badResponse;
    assert.equal(bad.status, 400, 'wrong state is refused, not a cancellation');
    assert.deepEqual(exchanges, [], 'no exchange ran for the refused request');

    const good = await request(callbackUrl('127.0.0.1', port, '?code=abc&state=state-ok'));
    assert.equal(good.status, 200);
    assert.equal(await flow, 'TOKEN');
    assert.deepEqual(exchanges, ['abc'], 'exactly one exchange');
  });

  it('matching state with neither code nor error is a 400; the valid callback then exchanges and writes once', async () => {
    const port = await leasePort();
    const exchanges = [];
    let writes = 0;
    const opened = openSignal();
    let emptyResponse;
    const flow = startLoopbackCallback({
      ...QUIET,
      port,
      expectedState: 'state-ok',
      openBrowser: () => {
        opened.fire();
        emptyResponse = request(callbackUrl('127.0.0.1', port, '?state=state-ok'));
      },
      onComplete: async ({ code }) => {
        exchanges.push(code);
        writes += 1;
        return 'TOKEN';
      },
    });

    await opened.promise;
    const empty = await emptyResponse;
    assert.equal(empty.status, 400);
    assert.deepEqual(exchanges, []);

    const good = await request(callbackUrl('127.0.0.1', port, '?code=xyz&state=state-ok'));
    assert.equal(good.status, 200);
    assert.equal(await flow, 'TOKEN');
    assert.deepEqual(exchanges, ['xyz'], 'exactly one exchange');
    assert.equal(writes, 1, 'exactly one token write');
  });

  it('two simultaneous valid callbacks exchange and write once; the other is a 400 already-used', async () => {
    const port = await leasePort();
    const exchanges = [];
    let writes = 0;
    const opened = openSignal();
    let boundHosts = [];
    let responses = null;
    const flow = startLoopbackCallback({
      ...QUIET,
      port,
      expectedState: 'state-ok',
      onBound: (entries) => { boundHosts = entries.map((entry) => entry.host); },
      openBrowser: () => {
        opened.fire();
        // One callback per family when the host has ::1; both on IPv4 otherwise.
        const hosts = boundHosts.includes('::1') ? ['127.0.0.1', '::1'] : ['127.0.0.1', '127.0.0.1'];
        responses = Promise.all(hosts.map((host, index) => (
          request(callbackUrl(host, port, `?code=code-${index}&state=state-ok`))
        )));
      },
      onComplete: async ({ code }) => {
        exchanges.push(code);
        writes += 1;
        return 'TOKEN';
      },
    });

    await opened.promise;
    const results = await responses;
    assert.equal(await flow, 'TOKEN');
    assert.equal(exchanges.length, 1, 'exactly one exchange');
    assert.equal(writes, 1, 'exactly one token write');

    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 400], 'exactly one success page and one already-used refusal');
  });

  it('matching state with error=access_denied ends the flow as OAUTH_CANCELLED with zero exchanges', async () => {
    const port = await leasePort();
    const exchanges = [];
    const opened = openSignal();
    let response;
    const flow = startLoopbackCallback({
      ...QUIET,
      port,
      expectedState: 'state-ok',
      openBrowser: () => {
        opened.fire();
        response = request(callbackUrl('127.0.0.1', port, '?error=access_denied&state=state-ok'));
      },
      onComplete: async ({ code }) => { exchanges.push(code); return 'TOKEN'; },
    });
    // Attach before the response is awaited: the flow rejects as soon as the
    // cancellation is latched, which is not necessarily after the page is written.
    const rejection = assert.rejects(flow, (err) => err.code === 'OAUTH_CANCELLED' && /access_denied/.test(err.message));

    await opened.promise;
    const res = await response;
    assert.equal(res.status, 200, 'the user still sees a page');
    await rejection;
    assert.deepEqual(exchanges, [], 'a cancellation never exchanges');
  });

  it('EADDRINUSE on 127.0.0.1 fails before the browser opens and releases any listener that did bind', async () => {
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    const port = blocker.address().port;

    let browserCalls = 0;
    try {
      await assert.rejects(
        startLoopbackCallback({
          ...QUIET,
          port,
          expectedState: 'state-ok',
          openBrowser: () => { browserCalls += 1; },
          onComplete: async () => 'TOKEN',
        }),
        (err) => err.code === 'EADDRINUSE' && new RegExp('Port ' + port + ' is in use').test(err.message),
      );
      assert.equal(browserCalls, 0, 'the browser never opens on a bind failure');

      // Whatever bound on [::1] was closed again: the port is rebindable there.
      try {
        await bindAndClose('::1', port);
      } catch (err) {
        assert.ok(['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(err.code),
          `[::1]:${port} must be released, got ${err.code}`);
      }
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('an EAFNOSUPPORT [::1] is skipped (logged once) and the IPv4-only flow still succeeds', async () => {
    const port = await leasePort();
    const logs = [];
    const opened = openSignal();
    let bound = null;
    let response;
    const httpCreateServer = http.createServer;
    const flow = startLoopbackCallback({
      port,
      expectedState: 'state-ok',
      log: (line) => logs.push(String(line)),
      createServer: (handler, host) => (host === '::1' ? unsupportedFamilyServer() : httpCreateServer(handler)),
      onBound: (entries) => { bound = entries; },
      openBrowser: () => {
        opened.fire();
        response = request(callbackUrl('127.0.0.1', port, '?code=abc&state=state-ok'));
      },
      onComplete: async () => 'TOKEN',
    });

    await opened.promise;
    assert.deepEqual(bound.map((e) => e.host), ['127.0.0.1'], 'only the IPv4 family is bound');
    assert.equal(logs.filter((line) => line.includes('EAFNOSUPPORT')).length, 1, 'the skip is logged once');
    assert.equal((await response).status, 200);
    assert.equal(await flow, 'TOKEN');
  });

  it('fails before opening the browser when no family can bind', async () => {
    const port = await leasePort();
    let browserCalls = 0;
    await assert.rejects(
      startLoopbackCallback({
        ...QUIET,
        port,
        expectedState: 'state-ok',
        createServer: () => unsupportedFamilyServer(),
        openBrowser: () => { browserCalls += 1; },
        onComplete: async () => 'TOKEN',
      }),
      (err) => err.code === 'OAUTH_BIND_FAILED',
    );
    assert.equal(browserCalls, 0);
  });

  it('the injected-clock timeout closes every listener', async () => {
    const port = await leasePort();
    const clock = fakeClock();
    const opened = openSignal();
    const flow = startLoopbackCallback({
      ...QUIET,
      port,
      expectedState: 'state-ok',
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      openBrowser: () => opened.fire(),
      onComplete: async () => 'TOKEN',
    });

    const rejection = assert.rejects(flow, (err) => err.code === 'OAUTH_TIMEOUT');
    await opened.promise;
    await clock.whenArmed();
    assert.equal(clock.pendingCount(), 1, 'one timer armed');
    clock.fire();
    await rejection;
    assert.equal(clock.pendingCount(), 0, 'the timer is cleared');

    await assert.rejects(
      request(callbackUrl('127.0.0.1', port, '?code=abc&state=state-ok')),
      (err) => err.code === 'ECONNREFUSED',
      'the listener is closed, not merely idle',
    );
  });
});

// ── the two real flows, once each, through the shared helper ────────────────

describe('interactive OAuth flows use the loopback helper', () => {
  const realHome = process.env.HOME;
  const realNetworkMode = process.env.CTM_NETWORK_MODE;
  let tempHome;

  before(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-oauth-cb-'));
    fs.mkdirSync(path.join(tempHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tempHome, '.claude.json'), JSON.stringify({
      mcpServers: { 'loopback-test-server': { type: 'http', url: 'https://oauth.example.invalid/mcp' } },
    }));
    process.env.HOME = tempHome;
    delete process.env.CTM_NETWORK_MODE;
  });

  after(() => {
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    if (realNetworkMode === undefined) delete process.env.CTM_NETWORK_MODE;
    else process.env.CTM_NETWORK_MODE = realNetworkMode;
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  // The token location is injected explicitly rather than re-derived from $HOME:
  // both modules capture their default path at load, before this file's before()
  // hook points HOME at the temp dir. The injected paths stay under that temp HOME.

  function redirectTarget(authUrl, port) {
    const parsed = new URL(authUrl);
    const redirect = parsed.searchParams.get('redirect_uri');
    return {
      state: parsed.searchParams.get('state'),
      callbackUrl: callbackUrl('127.0.0.1', port, `?code=${encodeURIComponent('auth-code-1')}&state=${encodeURIComponent(parsed.searchParams.get('state'))}`,
        new URL(redirect).pathname),
    };
  }

  it('slack-mcp authenticate: one stub exchange, token file written 0600, no real network', async () => {
    const port = await leasePort();
    const tokenFile = path.join(tempHome, '.claude', 'memda-slack-token.json');
    assert.equal(fs.existsSync(tokenFile), false, 'temp HOME starts without a token');

    const exchanges = [];
    const fetchImpl = async (url, init) => {
      exchanges.push({ url: String(url), body: String(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          access_token: 'xoxp-stub',
          refresh_token: 'refresh-stub',
          team: { id: 'T-STUB', name: 'Stub Team' },
          authed_user: { id: 'U-STUB', scope: 'chat:write' },
        }),
      };
    };

    const opened = openSignal();
    let response;
    let failure;
    const flow = slack.authenticate({
      port,
      fetchImpl,
      tokenFile,
      openBrowser: (authUrl) => {
        opened.fire();
        const target = redirectTarget(authUrl, port);
        response = request(target.callbackUrl);
      },
    }).catch((err) => { failure = err; return null; });

    await opened.promise;
    assert.equal((await response).status, 200);
    assert.equal(await flow, 'xoxp-stub');
    assert.equal(failure, undefined);
    assert.equal(exchanges.length, 1, 'exactly one exchange');
    assert.match(exchanges[0].url, /slack\.com\/api\/oauth\.v2\.user\.access$/);

    const stat = fs.statSync(tokenFile);
    assert.equal(stat.mode & 0o777, 0o600, 'token file is 0600');
    assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).access_token, 'xoxp-stub');
  });

  it('mcp-client authenticateMcpServer: stubbed discovery/registration/exchange, token file 0600', async () => {
    const port = await leasePort();
    const tokenDir = path.join(tempHome, 'mcp-tokens');
    const tokenFile = path.join(tokenDir, 'loopback-test-server.json');

    const calls = [];
    const fetchImpl = async (url, init) => {
      const target = String(url);
      calls.push({ url: target, method: (init && init.method) || 'GET' });
      if (target.includes('/.well-known/oauth-authorization-server')) {
        return {
          ok: true,
          status: 200,
          url: target,
          json: async () => ({
            authorization_endpoint: 'https://oauth.example.invalid/authorize',
            token_endpoint: 'https://oauth.example.invalid/token',
            registration_endpoint: 'https://oauth.example.invalid/register',
            scopes_supported: ['mcp', 'offline_access'],
          }),
        };
      }
      if (target.includes('/register')) {
        return { ok: true, status: 200, url: target, json: async () => ({ client_id: 'client-stub' }) };
      }
      if (target.includes('/token')) {
        return { ok: true, status: 200, url: target, json: async () => ({ access_token: 'mcp-token-1', refresh_token: 'mcp-refresh', expires_in: 3600 }) };
      }
      throw new Error('unexpected fetch in test: ' + target);
    };

    const opened = openSignal();
    let response;
    const flow = mcpClient.authenticateMcpServer('loopback-test-server', {
      port,
      fetchImpl,
      tokenDir,
      openBrowser: (authUrl) => {
        opened.fire();
        const target = redirectTarget(authUrl, port);
        response = request(target.callbackUrl);
      },
    });

    await opened.promise;
    assert.equal((await response).status, 200);
    assert.equal(await flow, 'mcp-token-1');
    assert.equal(calls.filter((c) => c.url.includes('/token')).length, 1, 'exactly one token exchange');
    assert.equal(calls.filter((c) => c.url.includes('/register')).length, 1, 'exactly one registration');

    const stat = fs.statSync(tokenFile);
    assert.equal(stat.mode & 0o777, 0o600, 'token file is 0600');
    assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).server, 'loopback-test-server');
  });
});
