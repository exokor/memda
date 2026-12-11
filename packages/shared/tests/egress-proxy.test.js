'use strict';

// The ONE egress
// primitive: resolution precedence, the 7-key env block, URL validation, and the two "pin this dial
// direct" escapes.
//
// Hermetic by construction: the counting proxy and the target are local `http` servers on port 0 in
// THIS process, and the child processes are started with a fixed env derived from `egressEnv()`.
// Nothing here dials a real host, and no case reads `~/.memda` or the ambient proxy environment
// (`resolveEgressProxy` is always given an explicit `env`).
//
// The directAgent / no-bundled-undici cases carry the MEASURED evidence:
//   * plain child  -> the request reaches the counting proxy (absolute-URI hit) => the env proxy
//     really is in effect for that child, so the next case is not vacuous;
//   * direct child -> `agent: directAgent('http:')` reaches the target with ZERO proxy hits;
//   * the runtime exposes no bundled undici (measured), which is why the fetch escape is
//     `directFetch()` (see egress-direct-fetch.test.js), not a `dispatcher:` option.

const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  parseProxyUrl,
  resolveEgressProxy,
  egressEnv,
  egressProxyActive,
  activeEgressEnv,
  directAgent,
  wsDirectAgentOption,
  directFetch,
  meshFetch,
  verifyEgress,
  LOOPBACK_NO_PROXY,
  TRACE_URL,
} = require('../network/egress-proxy');

const MODULE_PATH = path.join(__dirname, '..', 'network', 'egress-proxy.js');
const PROXY_URL = 'http://127.0.0.1:7890';
const EXPECTED_BLOCK = {
  HTTPS_PROXY: PROXY_URL,
  HTTP_PROXY: PROXY_URL,
  https_proxy: PROXY_URL,
  http_proxy: PROXY_URL,
  NO_PROXY: 'localhost,127.0.0.1,::1,.localhost,.local',
  no_proxy: 'localhost,127.0.0.1,::1,.localhost,.local',
  NODE_USE_ENV_PROXY: '1',
};

// --- The env block ------------------------------------------------------

test('egressEnv(resolveEgressProxy({settingValue})) is exactly the 7-key block', () => {
  const resolution = resolveEgressProxy({ settingValue: PROXY_URL, env: {} });
  assert.equal(resolution.source, 'setting');
  assert.deepEqual(egressEnv(resolution), EXPECTED_BLOCK);
  assert.deepEqual(Object.keys(egressEnv(resolution)).sort(), Object.keys(EXPECTED_BLOCK).sort());
});

test('LOOPBACK_NO_PROXY is the spec list and TRACE_URL is the provider trace', () => {
  assert.deepEqual([...LOOPBACK_NO_PROXY], ['localhost', '127.0.0.1', '::1', '.localhost', '.local']);
  assert.equal(TRACE_URL, 'https://api.anthropic.com/cdn-cgi/trace');
});

test('owner hard requirement: no proxy configured => egressEnv is {} (nothing to merge)', () => {
  assert.deepEqual(egressEnv(resolveEgressProxy({ settingValue: '', env: {} })), {});
  assert.deepEqual(resolveEgressProxy({ settingValue: '', env: {} }),
    { proxy: null, source: 'none', raw: '' });
  // A 'none' resolution has no `proxy`, so even a caller that merges unconditionally adds nothing.
  assert.deepEqual(egressEnv(null), {});
});

test('precedence: setting beats env; env order is https_proxy, HTTPS_PROXY, http_proxy, HTTP_PROXY', () => {
  const env = {
    https_proxy: 'http://1.1.1.1:1111',
    HTTPS_PROXY: 'http://2.2.2.2:2222',
    http_proxy: 'http://3.3.3.3:3333',
    HTTP_PROXY: 'http://4.4.4.4:4444',
  };
  assert.equal(resolveEgressProxy({ settingValue: '', env }).raw, 'http://1.1.1.1:1111');
  const withoutFirst = { ...env };
  delete withoutFirst.https_proxy;
  assert.equal(resolveEgressProxy({ settingValue: '', env: withoutFirst }).raw, 'http://2.2.2.2:2222');
  const onlyHttp = { http_proxy: env.http_proxy, HTTP_PROXY: env.HTTP_PROXY };
  assert.equal(resolveEgressProxy({ settingValue: '', env: onlyHttp }).raw, 'http://3.3.3.3:3333');
  // An empty/whitespace env value is "absent", not "the empty proxy".
  assert.equal(resolveEgressProxy({ settingValue: '', env: { https_proxy: '   ' } }).source, 'none');
  // The setting still wins over a perfectly good env proxy.
  assert.equal(resolveEgressProxy({ settingValue: PROXY_URL, env }).source, 'setting');
});

// --- 'direct' ----------------------------------------------------------

test('settingValue "direct" wins over HTTPS_PROXY and yields {} with source setting-direct', () => {
  const resolution = resolveEgressProxy({
    settingValue: 'direct',
    env: { HTTPS_PROXY: PROXY_URL, https_proxy: PROXY_URL },
  });
  assert.equal(resolution.source, 'setting-direct');
  assert.equal(resolution.proxy, null);
  assert.deepEqual(egressEnv(resolution), {});
});

// --- URL validation and NO_PROXY hardening -------------------------------

test('socks URLs throw egress_proxy_socks_unsupported', () => {
  for (const value of ['socks5://127.0.0.1:1080', 'socks5h://127.0.0.1:1080', 'socks://127.0.0.1:1080', 'SOCKS4://127.0.0.1:1080']) {
    assert.throws(() => parseProxyUrl(value), (error) => {
      assert.equal(error.name, 'EgressProxyError');
      assert.equal(error.code, 'egress_proxy_socks_unsupported');
      return true;
    }, value);
  }
});

test('anything that is not http(s) throws egress_proxy_invalid', () => {
  for (const value of ['', '   ', '127.0.0.1:7890', 'ftp://127.0.0.1:21', 'http://127.0.0.1', 'http://:7890', 'http://127.0.0.1:0', 'http://127.0.0.1:99999', 'http://@127.0.0.1:7890']) {
    assert.throws(() => parseProxyUrl(value), (error) => {
      assert.equal(error.code, 'egress_proxy_invalid');
      return true;
    }, JSON.stringify(value));
  }
});

test('a CIDR, a wildcard or a range in extraNoProxyHosts throws', () => {
  const resolution = resolveEgressProxy({ settingValue: PROXY_URL, env: {} });
  assert.throws(() => egressEnv(resolution, { extraNoProxyHosts: ['10.0.0.0/8'] }),
    (error) => error.code === 'egress_proxy_invalid');
  assert.throws(() => egressEnv(resolution, { extraNoProxyHosts: ['*.example.com'] }),
    (error) => error.code === 'egress_proxy_invalid');
  assert.throws(() => egressEnv(resolution, { extraNoProxyHosts: ['192.168.1.1-192.168.1.9'] }),
    (error) => error.code === 'egress_proxy_invalid');
  assert.throws(() => egressEnv(resolution, { extraNoProxyHosts: 'example.com' }),
    (error) => error.code === 'egress_proxy_invalid');
});

test('extraNoProxyHosts APPENDS exact names; noProxyHosts REPLACES the list', () => {
  const resolution = resolveEgressProxy({ settingValue: PROXY_URL, env: {} });
  assert.equal(egressEnv(resolution, { extraNoProxyHosts: ['peer.internal'] }).NO_PROXY,
    'localhost,127.0.0.1,::1,.localhost,.local,peer.internal');
  assert.equal(egressEnv(resolution, { noProxyHosts: ['127.0.0.1', 'localhost', '::1'] }).NO_PROXY,
    '127.0.0.1,localhost,::1');
});

test('parseProxyUrl accepts credentials and a bracketed IPv6 host', () => {
  const withAuth = parseProxyUrl('http://user:p%40ss@proxy.example:8080');
  assert.equal(withAuth.hasAuth, true);
  assert.equal(withAuth.host, 'proxy.example');
  assert.equal(withAuth.port, 8080);
  assert.equal(withAuth.url, 'http://user:p%40ss@proxy.example:8080');
  const ipv6 = parseProxyUrl('https://[::1]:3128');
  assert.equal(ipv6.protocol, 'https:');
  assert.equal(ipv6.host, '[::1]');
  assert.equal(ipv6.hasAuth, false);
});

// --- Pinning a dial direct, measured with a counting proxy ---------------

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

const openServers = [];
after(() => {
  for (const server of openServers) server.close();
});

function runChildProbe(code, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', code], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', () => resolve({ out: out.trim(), err: err.trim() }));
  });
}

function childRequest({ env, useDirectAgent }) {
  const code = `
    const http = require('node:http');
    const { directAgent } = require(${JSON.stringify(MODULE_PATH)});
    const opts = {};
    if (process.env.PROBE_DIRECT === '1') opts.agent = directAgent('http:');
    http.get('http://127.0.0.1:' + process.env.PROBE_TARGET + '/probe', opts, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => process.stdout.write('BODY:' + body));
    }).on('error', (error) => process.stdout.write('ERR:' + error.code));
  `;
  return runChildProbe(code, { ...env, PROBE_DIRECT: useDirectAgent ? '1' : '0' });
}

test('directAgent("http:") reaches a local target with ZERO counting-proxy hits (env proxy active)', async () => {
  const hits = [];
  const proxy = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('PROXY'); });
  const target = http.createServer((req, res) => { res.writeHead(200); res.end('TARGET'); });
  openServers.push(proxy, target);
  const proxyPort = await listen(proxy);
  const targetPort = await listen(target);

  // NO_PROXY deliberately does NOT cover 127.0.0.1, so the env proxy is the only thing that can
  // decide where these two requests go.
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PROBE_TARGET: String(targetPort),
    ...egressEnv(resolveEgressProxy({ settingValue: `http://127.0.0.1:${proxyPort}`, env: {} }),
      { noProxyHosts: ['none.invalid'] }),
  };

  const plain = await childRequest({ env, useDirectAgent: false });
  const plainHits = hits.length;
  const direct = await childRequest({ env, useDirectAgent: true });
  const directHits = hits.slice(plainHits);

  assert.equal(plain.out, 'BODY:PROXY', 'the env block must really route this child through the proxy');
  assert.equal(plainHits, 1, `expected exactly one proxy hit, saw ${JSON.stringify(hits)}`);
  assert.equal(direct.out, 'BODY:TARGET', 'directAgent must reach the target');
  assert.deepEqual(directHits, [], 'directAgent must produce ZERO proxy hits');
});

test('directAgent refuses a protocol it cannot build, and defaults are not mutated', () => {
  assert.throws(() => directAgent('ftp:'), (error) => error.code === 'egress_proxy_invalid');
  const agent = directAgent('https:', { keepAlive: false });
  assert.ok(agent instanceof require('node:https').Agent);
  assert.equal(agent.options.keepAlive, false);
  assert.deepEqual(agent.options.proxyEnv, {});
  assert.deepEqual(directAgent('http:').options.proxyEnv, {});
});

test('measured: no bundled undici exists — the fetch escape is directFetch, never a dispatcher option', () => {
  // MEASURED on the runtime this test runs under, before writing the case:
  //   require('node:undici') -> ERR_UNKNOWN_BUILTIN_MODULE
  //   require('node:internal/deps/undici/undici') -> ERR_UNKNOWN_BUILTIN_MODULE
  //   require('undici') -> MODULE_NOT_FOUND   (the repo declares no undici dependency)
  // Literal specifiers (dynamic-require-lint): the assertion is that NONE of them resolves here.
  const missing = (error) => error.code === 'ERR_UNKNOWN_BUILTIN_MODULE' || error.code === 'MODULE_NOT_FOUND';
  assert.throws(() => require('node:undici'), missing);
  assert.throws(() => require('node:internal/deps/undici/undici'), missing);
  assert.throws(() => require('undici'), missing);
  // Removed the refusing stub: `directFetch`/`meshFetch` are the escape now, and the module
  // exposes no dispatcher helper at all (nothing to construct one from).
  assert.equal(typeof directFetch, 'function');
  assert.equal(typeof meshFetch, 'function');
  assert.equal(require('../network/egress-proxy').directDispatcher, undefined);
});

// --- verifyEgress never throws ------------------------------------------

test('verifyEgress parses loc= / ip= from a canned trace body', async () => {
  const resolution = resolveEgressProxy({ settingValue: PROXY_URL, env: {} });
  const seen = [];
  const result = await verifyEgress({
    resolution,
    fetchImpl: async (url, options) => {
      seen.push({ url, signal: Boolean(options && options.signal) });
      return {
        ok: true,
        text: async () => 'fl=abc\nip=203.0.113.7\nts=1\nloc=US\ncolo=SJC\n',
      };
    },
  });
  assert.deepEqual(seen, [{ url: TRACE_URL, signal: true }]);
  assert.equal(result.ok, true);
  assert.equal(result.loc, 'US');
  assert.equal(result.ip, '203.0.113.7');
  assert.equal(result.via, 'proxy');
  assert.equal(result.error, null);
  assert.equal(typeof result.checkedAt, 'number');
});

test('verifyEgress reports egress_proxy_unreachable for a CLOSED proxy port, and never throws', async () => {
  // A port nothing listens on: bind, read the port, close. The connect then refuses.
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const resolution = resolveEgressProxy({ settingValue: `http://127.0.0.1:${port}`, env: {} });
  // In a CHILD started with the real switch: the point is that Node's own env proxy is what fails
  // to reach the closed port. (In THIS process the ambient env carries no NODE_USE_ENV_PROXY, so a
  // call here would go direct — to the real provider host.)
  const result = await runChildProbe(`
    const { resolveEgressProxy, verifyEgress } = require(${JSON.stringify(MODULE_PATH)});
    const resolution = resolveEgressProxy({ settingValue: process.env.PROBE_PROXY, env: process.env });
    verifyEgress({ resolution }).then((r) => process.stdout.write(JSON.stringify(r)));
  `, { PROBE_PROXY: `http://127.0.0.1:${port}`, ...egressEnv(resolution) });
  const parsed = JSON.parse(result.out);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'egress_proxy_unreachable');
  assert.equal(parsed.via, 'proxy');
  assert.equal(parsed.loc, null);
});

test('verifyEgress: a direct failure is egress_trace_failed, a non-2xx answer too, and it never throws', async () => {
  const direct = await verifyEgress({ resolution: { proxy: null, source: 'none', raw: '' }, fetchImpl: async () => { throw new Error('boom'); } });
  assert.equal(direct.error, 'egress_trace_failed');
  assert.equal(direct.via, 'direct');
  const badStatus = await verifyEgress({
    resolution: resolveEgressProxy({ settingValue: PROXY_URL, env: {} }),
    fetchImpl: async () => ({ ok: false, status: 502, text: async () => '' }),
  });
  assert.equal(badStatus.error, 'egress_trace_failed');
  const noFields = await verifyEgress({
    resolution: resolveEgressProxy({ settingValue: PROXY_URL, env: {} }),
    fetchImpl: async () => ({ ok: true, text: async () => 'fl=abc\n' }),
  });
  assert.equal(noFields.error, 'egress_trace_failed');
});

// --- The fence + seams ----------------------------------------------------

// Detection moved to `packages/shared/tests/egress-detect.test.js` with the code (the primitive is
// mirrored into the installer; detection is CTM-side and reads /proc through the platform seam).

test('egressProxyActive: the switch AND a proxy URL are both required; activeEgressEnv copies the 7 keys', () => {
  assert.equal(egressProxyActive({}), false);
  assert.equal(egressProxyActive({ NODE_USE_ENV_PROXY: '1' }), false, 'no proxy URL => not active');
  assert.equal(egressProxyActive({ HTTPS_PROXY: PROXY_URL }), false, 'no switch => not active');
  assert.equal(egressProxyActive({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: PROXY_URL }), true);
  assert.equal(egressProxyActive({ NODE_USE_ENV_PROXY: '1', https_proxy: PROXY_URL }), true);
  assert.equal(egressProxyActive({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: '   ' }), false, 'blank is absent');
  assert.equal(egressProxyActive({ NODE_USE_ENV_PROXY: '0', HTTPS_PROXY: PROXY_URL }), false);

  assert.deepEqual(activeEgressEnv({ HTTPS_PROXY: PROXY_URL }), {}, 'no switch => {} (byte-identical spawn env)');
  assert.deepEqual(activeEgressEnv({ NODE_USE_ENV_PROXY: '1' }), {}, 'switch but no URL => {}');
  const active = activeEgressEnv({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: PROXY_URL, NO_PROXY: 'localhost', PATH: '/bin' });
  assert.deepEqual(active, { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: PROXY_URL, NO_PROXY: 'localhost' });
  assert.ok(!('PATH' in active), 'only the 7 proxy keys are copied');
});

// --- The ws dial option (both branches, no dial needed) ---------------------

test('wsDirectAgentOption is {} with no active proxy and a direct agent for a ws(s) URL', () => {
  const active = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: PROXY_URL, NO_PROXY: '' };

  // Inactive: {} for every URL shape, so a caller spreads it and passes exactly what it passed before.
  for (const url of ['ws://127.0.0.1:4100/attach', 'wss://peer.example/attach', 'https://peer.example/x', 'not a url']) {
    assert.deepEqual(wsDirectAgentOption(url, {}), {}, `inactive must add nothing for ${url}`);
    assert.deepEqual(wsDirectAgentOption(url, { HTTPS_PROXY: PROXY_URL }), {}, 'the switch is required');
  }

  // Active: the class follows the ws scheme (an https.Agent on a ws:// dial throws ER_INVALID_PROTOCOL).
  const plain = wsDirectAgentOption('ws://127.0.0.1:4100/attach', active);
  assert.ok(plain.agent instanceof http.Agent, 'ws: takes an http.Agent');
  assert.deepEqual(plain.agent.options.proxyEnv, {}, 'proxyEnv:{} is the measured per-agent opt-out');
  const secure = wsDirectAgentOption('wss://peer.example/attach', active);
  assert.ok(secure.agent instanceof require('node:https').Agent, 'wss: takes an https.Agent');
  assert.deepEqual(secure.agent.options.proxyEnv, {});
  assert.deepEqual(Object.keys(plain), ['agent']);

  // Not a websocket URL, and not a URL at all: {} even while active — this helper never arms another transport.
  assert.deepEqual(wsDirectAgentOption('https://peer.example/x', active), {});
  assert.deepEqual(wsDirectAgentOption('', active), {});
});

// The egress-fence test (the fence still builds its own proxy block from this shared primitive) lives in
// its own test file: that module is personal-routed, and this file ships in the
// open-source tree, so requiring it from here is a cross-require.
