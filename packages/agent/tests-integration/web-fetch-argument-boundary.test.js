'use strict';

// The web_fetch argument boundary, the
// resolve → validate → pin path and the no-proxy transport contract.
//
// Everything here is loopback-only or fully faked. `curl` is shadowed by a node
// script first on PATH that records argv + child env to a file and prints a
// canned response, emulating curl's own rule that `.curlrc` is read unless
// argv[0] is `-q`. One case uses the real curl against loopback servers only.

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawnSync } = require('node:child_process');

const { webFetch, LOCAL_TOOL_DEFINITIONS } = require('../tools/local-tools');
const { CODING_TOOLS } = require('../coding-orchestrator');
const { DROPPED_ENV_KEYS, FORBIDDEN_PROXY_ARGV } = require('../tools/web-fetch-guard');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
// Directory names come from the layout table, never from a literal: the OSS
// export spells the same projects `packages/agent` and `packages/ctm`.
const LAYOUT_DIRS = projectDirs();
const SEARCH_DIRS = [
  LAYOUT_DIRS[NAME_TO_PROJECT.get('@memda/agent')],
  LAYOUT_DIRS[NAME_TO_PROJECT.get('shared')],
].filter(Boolean);

// ── fake curl ────────────────────────────────────────────────────────────────
// Records every invocation (argv + env + whether it read $HOME/.curlrc) as one
// JSON line, then writes the canned body and the caller's own --write-out format
// back on stdout, so the production trailer parser is exercised for real.
const FAKE_CURL_SOURCE = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const argv = process.argv.slice(2);
const recordPath = process.env.FAKE_CURL_RECORD || '';
const scenarioPath = process.env.FAKE_CURL_SCENARIO || '';

let callIndex = 0;
if (recordPath) {
  try {
    callIndex = fs.readFileSync(recordPath, 'utf8').split('\\n').filter((line) => line.trim()).length;
  } catch { callIndex = 0; }
}

// curl's rule: .curlrc is read unless argv[0] is -q.
let readCurlrc = false;
if (argv[0] !== '-q') {
  try {
    const curlrc = path.join(process.env.HOME || '', '.curlrc');
    if (fs.existsSync(curlrc)) { fs.readFileSync(curlrc); readCurlrc = true; }
  } catch { readCurlrc = false; }
}

if (recordPath) {
  fs.appendFileSync(recordPath, JSON.stringify({ argv, env: process.env, readCurlrc, cwd: process.cwd() }) + '\\n');
}

let scenario = {};
try {
  const raw = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
  const list = Array.isArray(raw) ? raw : [raw];
  scenario = list[Math.min(callIndex, list.length - 1)] || {};
} catch { scenario = {}; }

const exitCode = Number(scenario.exitCode || 0);
const status = exitCode === 0 ? (scenario.status == null ? 200 : scenario.status) : 0;
const writeOutIndex = argv.indexOf('--write-out');
const writeOut = writeOutIndex === -1 ? '' : argv[writeOutIndex + 1];

if (scenario.stderr) fs.writeSync(2, String(scenario.stderr));
if (scenario.body) fs.writeSync(1, String(scenario.body));
if (writeOut) {
  fs.writeSync(1, writeOut
    .split('%{http_code}').join(String(status))
    .split('%{redirect_url}').join(String(scenario.location || '')));
}
process.exit(exitCode);
`;

function makeFakeCurl() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfetch-fake-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wfetch-home-'));
  const recordPath = path.join(dir, 'records.jsonl');
  const scenarioPath = path.join(dir, 'scenario.json');
  fs.writeFileSync(path.join(dir, 'curl'), FAKE_CURL_SOURCE, { mode: 0o755 });
  fs.writeFileSync(scenarioPath, JSON.stringify({ status: 200, body: 'ok' }));
  return {
    dir,
    home,
    recordPath,
    scenarioPath,
    activate() { process.env.PATH = `${dir}${path.delimiter}${process.env.PATH}`; },
    scenario(value) { fs.writeFileSync(scenarioPath, JSON.stringify(value)); },
    env(extra = {}) {
      return { FAKE_CURL_RECORD: recordPath, FAKE_CURL_SCENARIO: scenarioPath, HOME: home, ...extra };
    },
    records() {
      if (!fs.existsSync(recordPath)) return [];
      return fs.readFileSync(recordPath, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
    },
    calls() { return this.records().length; },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

// ── env isolation ────────────────────────────────────────────────────────────
// Every flag this test can steer is cleared before the test body runs and every
// key it touches (including HOME/PATH, which the fake curl needs) is restored
// afterwards. PATH itself is never cleared — only prepended to by the fake.
//
// The withdrawn proxy variable is assembled from parts: this file must not
// itself contain the name the `git grep` case below asserts is absent.
const WITHDRAWN_PROXY_VAR = ['CTM', 'NETWORK', 'PROXY'].join('_');
const CLEARED_ENV = [
  'CTM_NETWORK_MODE', 'CTM_NETWORK_ALLOWLIST', 'CTM_NETWORK_PRIVATE_GRANTS', WITHDRAWN_PROXY_VAR,
  'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
  'CURL_HOME', 'FAKE_CURL_RECORD', 'FAKE_CURL_SCENARIO',
];

const ENV_ORIGINALS = new Map();
let ORIGINAL_PATH = '';

function isolateEnv(values = {}) {
  for (const key of [...CLEARED_ENV, ...Object.keys(values)]) {
    if (!ENV_ORIGINALS.has(key)) ENV_ORIGINALS.set(key, process.env[key]);
  }
  for (const key of CLEARED_ENV) delete process.env[key];
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function restoreEnv() {
  for (const [key, value] of ENV_ORIGINALS) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  ENV_ORIGINALS.clear();
}

before(() => { ORIGINAL_PATH = process.env.PATH || ''; });
afterEach(() => restoreEnv());
after(() => restoreEnv());

const PUBLIC_V4 = '93.184.216.34';
const PUBLIC_V4_B = '198.51.100.7';

const NETWORK_MODES = [
  { label: 'unrestricted', env: {} },
  { label: 'audit', env: { CTM_NETWORK_MODE: 'audit' } },
  { label: 'allowlist', env: { CTM_NETWORK_MODE: 'allowlist', CTM_NETWORK_ALLOWLIST: 'example.com' } },
  { label: 'local-only', env: { CTM_NETWORK_MODE: 'local-only' } },
];

describe('the URL is parsed before any policy early return', () => {
  const INVALID_CASES = [
    { label: 'a bare curl option (-K<file>)', url: '-K/etc/x' },
    { label: 'a bare curl option (--output=x)', url: '--output=x' },
    { label: 'a file: URL', url: 'file:///etc/hosts' },
    { label: 'a URL with userinfo', url: `${'http://'}${'u'}:${'p'}@example.com/` },
  ];

  for (const mode of NETWORK_MODES) {
    for (const testCase of INVALID_CASES) {
      it(`refuses ${testCase.label} ("${testCase.url}") under ${mode.label} and never invokes curl`, async () => {
        const fake = makeFakeCurl();
        try {
          isolateEnv({ ...mode.env, ...fake.env() });
          fake.activate();
          await assert.rejects(
            () => webFetch(testCase.url),
            (err) => {
              assert.equal(err.code, 'CTM_INVALID_URL', `expected CTM_INVALID_URL, got ${err.code}: ${err.message}`);
              return true;
            }
          );
          assert.equal(fake.calls(), 0, 'the fake curl must never be invoked for a refused URL');
        } finally {
          fake.cleanup();
        }
      });
    }

    it(`refuses method POST under ${mode.label} and never invokes curl`, async () => {
      const fake = makeFakeCurl();
      try {
        isolateEnv({ ...mode.env, ...fake.env() });
        fake.activate();
        await assert.rejects(
          () => webFetch('http://example.com/', {
            method: 'POST',
            resolveHost: async () => [{ address: PUBLIC_V4 }],
          }),
          (err) => {
            assert.equal(err.code, 'CTM_INVALID_URL');
            return true;
          }
        );
        assert.equal(fake.calls(), 0);
      } finally {
        fake.cleanup();
      }
    });
  }

  it('a valid URL reaches curl as --url <url> with the pin, in the required argv shape', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ status: 200, body: 'hello world' });
      isolateEnv({ ...fake.env() });
      fake.activate();
      const resolved = [];
      const result = await webFetch('http://example.com/path', {
        resolveHost: async (host) => { resolved.push(host); return [{ address: PUBLIC_V4, family: 4 }]; },
      });

      assert.deepEqual(resolved, ['example.com']);
      assert.equal(result.content, 'hello world');
      assert.equal(result.url, 'http://example.com/path');
      assert.equal(result.length, 'hello world'.length);
      assert.equal(result.truncated, false);
      assert.equal(fake.calls(), 1);

      const argv = fake.records()[0].argv;
      assert.equal(argv[0], '-q', '-q must be argv[0]: curl only honours it there');
      assert.equal(argv[argv.indexOf('--proto') + 1], '=http,https');
      assert.equal(argv[argv.indexOf('--proto-redir') + 1], '=http,https');
      assert.equal(argv[argv.indexOf('--max-redirs') + 1], '0');
      assert.equal(argv[argv.indexOf('--resolve') + 1], `example.com:80:${PUBLIC_V4}`);
      assert.equal(argv[argv.indexOf('--noproxy') + 1], '*');
      const urlIndex = argv.indexOf('--url');
      assert.ok(urlIndex > 0);
      assert.equal(argv[urlIndex + 1], 'http://example.com/path');
      assert.ok(!argv.includes('-L'), 'curl must never be given -L');
      for (const option of FORBIDDEN_PROXY_ARGV) {
        assert.ok(!argv.includes(option), `argv must never contain ${option}`);
      }
    } finally {
      fake.cleanup();
    }
  });

  it('HEAD is fetched with -I and never with -X <user value>', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ status: 200, body: '' });
      isolateEnv({ ...fake.env() });
      fake.activate();
      await webFetch('http://example.com/path', { method: 'HEAD', resolveHost: async () => [{ address: PUBLIC_V4 }] });
      const argv = fake.records()[0].argv;
      assert.ok(argv.includes('-I'));
      assert.ok(!argv.includes('-X'));
      assert.equal(argv[argv.indexOf('--url') + 1], 'http://example.com/path');
    } finally {
      fake.cleanup();
    }
  });

  it('an IPv6 address is pinned in brackets', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ status: 200, body: 'ok' });
      isolateEnv({ CTM_NETWORK_PRIVATE_GRANTS: 'v6.test:80', ...fake.env() });
      fake.activate();
      await webFetch('http://v6.test/', { resolveHost: async () => [{ address: '::1', family: 6 }] });
      const argv = fake.records()[0].argv;
      assert.equal(argv[argv.indexOf('--resolve') + 1], 'v6.test:80:[::1]');
    } finally {
      fake.cleanup();
    }
  });

  it('pins every validated answer so dual-stack fallback still works', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ status: 200, body: 'ok' });
      isolateEnv({ ...fake.env() });
      fake.activate();
      await webFetch('https://dual.test/', {
        resolveHost: async () => [{ address: '2001:db8::5', family: 6 }, { address: PUBLIC_V4, family: 4 }],
      });
      const argv = fake.records()[0].argv;
      assert.equal(argv[argv.indexOf('--resolve') + 1], `dual.test:443:[2001:db8::5],${PUBLIC_V4}`);
    } finally {
      fake.cleanup();
    }
  });

  it('a scheme-less dotted host keeps curl\'s old http default and passes every check', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ status: 200, body: 'sunny' });
      isolateEnv({ ...fake.env() });
      fake.activate();
      const result = await webFetch('weather.test/City?format=3', { resolveHost: async () => [{ address: PUBLIC_V4 }] });
      assert.equal(result.url, 'weather.test/City?format=3');
      const argv = fake.records()[0].argv;
      assert.equal(argv[argv.indexOf('--url') + 1], 'http://weather.test/City?format=3');
      await assert.rejects(() => webFetch('internal.test/x', { resolveHost: async () => [{ address: '10.0.0.5' }] }),
        { code: 'CTM_WEB_FETCH_PRIVATE_TARGET' });
      assert.equal(fake.calls(), 1);
    } finally {
      fake.cleanup();
    }
  });
});

describe('resolve → validate → pin on the first request and every hop', () => {
  it('refuses a host with one public and one private answer, before curl runs', async () => {
    const fake = makeFakeCurl();
    try {
      isolateEnv({ ...fake.env() });
      fake.activate();
      await assert.rejects(
        () => webFetch('http://mixed.test/', {
          resolveHost: async () => [{ address: PUBLIC_V4 }, { address: '127.0.0.1' }],
        }),
        (err) => {
          assert.equal(err.code, 'CTM_WEB_FETCH_PRIVATE_TARGET');
          assert.equal(err.host, 'mixed.test');
          return true;
        }
      );
      assert.equal(fake.calls(), 0);
    } finally {
      fake.cleanup();
    }
  });

  it('refuses when a redirect hop rebinds the host to 127.0.0.1 (curl runs exactly once)', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ status: 302, location: 'http://rebind.test:8080/next' });
      isolateEnv({ ...fake.env() });
      fake.activate();
      await assert.rejects(
        () => webFetch('http://hop.test/start', {
          resolveHost: async (host) => (host === 'rebind.test' ? [{ address: '127.0.0.1' }] : [{ address: PUBLIC_V4 }]),
        }),
        (err) => {
          assert.equal(err.code, 'CTM_WEB_FETCH_PRIVATE_TARGET');
          assert.equal(err.host, 'rebind.test');
          return true;
        }
      );
      assert.equal(fake.calls(), 1, 'hop 2 must be refused before curl runs again');
    } finally {
      fake.cleanup();
    }
  });

  it('refuses a 302 to a host outside the allowlist at hop 2 (curl runs exactly once)', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ status: 302, location: 'http://outside.test/next' });
      isolateEnv({ CTM_NETWORK_MODE: 'allowlist', CTM_NETWORK_ALLOWLIST: 'allowed.test', ...fake.env() });
      fake.activate();
      await assert.rejects(
        () => webFetch('http://allowed.test/x', { resolveHost: async () => [{ address: PUBLIC_V4 }] }),
        (err) => {
          assert.equal(err.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
          return true;
        }
      );
      assert.equal(fake.calls(), 1);
    } finally {
      fake.cleanup();
    }
  });

  it('follows a redirect that stays valid and reports the final content', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario([{ status: 302, location: '/next' }, { status: 200, body: 'final body' }]);
      isolateEnv({ ...fake.env() });
      fake.activate();
      const result = await webFetch('http://hop.test/start', { resolveHost: async () => [{ address: PUBLIC_V4 }] });
      assert.equal(result.content, 'final body');
      assert.equal(result.url, 'http://hop.test/start');
      assert.equal(result.final_url, 'http://hop.test/next');
      assert.equal(fake.calls(), 2);
      assert.equal(fake.records()[1].argv[fake.records()[1].argv.indexOf('--url') + 1], 'http://hop.test/next');
    } finally {
      fake.cleanup();
    }
  });

  it('allows and pins a private target that is granted as an exact host:port', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ status: 200, body: 'granted ok' });
      isolateEnv({ CTM_NETWORK_PRIVATE_GRANTS: 'granted.test:8080', ...fake.env() });
      fake.activate();
      const result = await webFetch('http://granted.test:8080/', { resolveHost: async () => [{ address: '127.0.0.1' }] });
      assert.equal(result.content, 'granted ok');
      const argv = fake.records()[0].argv;
      assert.equal(argv[argv.indexOf('--resolve') + 1], 'granted.test:8080:127.0.0.1');
    } finally {
      fake.cleanup();
    }
  });

  it('refuses the same host on another port', async () => {
    const fake = makeFakeCurl();
    try {
      isolateEnv({ CTM_NETWORK_PRIVATE_GRANTS: 'granted.test:8080', ...fake.env() });
      fake.activate();
      await assert.rejects(
        () => webFetch('http://granted.test:9090/', { resolveHost: async () => [{ address: '127.0.0.1' }] }),
        (err) => err.code === 'CTM_WEB_FETCH_PRIVATE_TARGET'
      );
      assert.equal(fake.calls(), 0);
    } finally {
      fake.cleanup();
    }
  });

  it('refuses a suffix of a granted host (no suffix matching)', async () => {
    const fake = makeFakeCurl();
    try {
      isolateEnv({ CTM_NETWORK_PRIVATE_GRANTS: 'example.com:80', ...fake.env() });
      fake.activate();
      await assert.rejects(
        () => webFetch('http://sub.example.com/', { resolveHost: async () => [{ address: '127.0.0.1' }] }),
        (err) => err.code === 'CTM_WEB_FETCH_PRIVATE_TARGET'
      );
      assert.equal(fake.calls(), 0);
    } finally {
      fake.cleanup();
    }
  });

  it('refuses a name that is a local hostname even when it resolves to a public address', async () => {
    const fake = makeFakeCurl();
    try {
      isolateEnv({ ...fake.env() });
      fake.activate();
      await assert.rejects(
        () => webFetch('http://localhost/', { resolveHost: async () => [{ address: PUBLIC_V4_B }] }),
        (err) => err.code === 'CTM_WEB_FETCH_PRIVATE_TARGET'
      );
      assert.equal(fake.calls(), 0);
    } finally {
      fake.cleanup();
    }
  });
});

describe('transport — no proxy, ever', () => {
  it('drops every proxy variable and CURL_HOME from the child env and never builds a proxy option', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ status: 200, body: 'ok' });
      isolateEnv({
        HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
        http_proxy: 'http://127.0.0.1:1',
        https_proxy: 'http://127.0.0.1:1',
        ALL_PROXY: 'socks5://127.0.0.1:1',
        all_proxy: 'socks5://127.0.0.1:1',
        NO_PROXY: 'example.com',
        no_proxy: 'example.com',
        CURL_HOME: '/tmp/curl-home',
        [WITHDRAWN_PROXY_VAR]: 'http://127.0.0.1:1',
        ...fake.env(),
      });
      fake.activate();
      const result = await webFetch('http://example.com/', { resolveHost: async () => [{ address: PUBLIC_V4 }] });
      assert.equal(result.content, 'ok');

      const record = fake.records()[0];
      assert.equal(record.argv[0], '-q');
      assert.equal(record.argv[record.argv.indexOf('--noproxy') + 1], '*');
      for (const key of DROPPED_ENV_KEYS) {
        assert.equal(record.env[key], undefined, `${key} must not reach the curl child`);
      }
      for (const option of FORBIDDEN_PROXY_ARGV) {
        assert.ok(!record.argv.includes(option), `argv must never contain ${option}`);
      }
    } finally {
      fake.cleanup();
    }
  });

  it('does not read a .curlrc planted in $HOME', async () => {
    const fake = makeFakeCurl();
    try {
      fs.writeFileSync(path.join(fake.home, '.curlrc'), 'proxy=http://127.0.0.1:9\nurl=http://planted.test/\n');
      fake.scenario({ status: 200, body: 'ok' });
      isolateEnv({ ...fake.env() });
      fake.activate();
      await webFetch('http://example.com/', { resolveHost: async () => [{ address: PUBLIC_V4 }] });
      assert.equal(fake.records()[0].readCurlrc, false, 'argv[0] === -q must stop .curlrc being read');
    } finally {
      fake.cleanup();
    }
  });

  it('reports CTM_WEB_FETCH_NO_PROXY on a direct-connect failure while a proxy variable is set', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ exitCode: 7, stderr: 'curl: (7) Failed to connect to example.com port 80' });
      isolateEnv({ HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', ...fake.env() });
      fake.activate();
      await assert.rejects(
        () => webFetch('http://example.com/', { resolveHost: async () => [{ address: PUBLIC_V4 }] }),
        (err) => {
          assert.equal(err.code, 'CTM_WEB_FETCH_NO_PROXY');
          assert.match(err.message, /does not use a proxy/);
          assert.ok(!/unset/i.test(err.message), 'the message must not advise unsetting a proxy variable');
          assert.ok(!/disable/i.test(err.message), 'the message must not advise disabling anything');
          assert.ok(!/--noproxy/.test(err.message), 'the message must not name --noproxy');
          return true;
        }
      );
    } finally {
      fake.cleanup();
    }
  });

  it('a connect failure without any proxy variable keeps the raw curl error', async () => {
    const fake = makeFakeCurl();
    try {
      fake.scenario({ exitCode: 7, stderr: 'curl: (7) Failed to connect to example.com port 80' });
      isolateEnv({ ...fake.env() });
      fake.activate();
      await assert.rejects(
        () => webFetch('http://example.com/', { resolveHost: async () => [{ address: PUBLIC_V4 }] }),
        (err) => {
          assert.notEqual(err.code, 'CTM_WEB_FETCH_NO_PROXY');
          return true;
        }
      );
    } finally {
      fake.cleanup();
    }
  });

  it('the withdrawn proxy variable does not exist anywhere in the agent project or packages/shared/', () => {
    const result = spawnSync('git', ['grep', '-n', WITHDRAWN_PROXY_VAR, '--', ...SEARCH_DIRS], {
      cwd: REPO_ROOT,
      env: sanitizedGitEnv(),
      encoding: 'utf8',
    });
    assert.equal(
      result.status,
      1,
      `expected git grep to find no match (exit 1); stdout=${result.stdout} stderr=${result.stderr}`
    );
  });
});

describe('the no-proxy limitation is stated in both tool descriptions', () => {
  it('the chat and coding web_fetch tool descriptions both say it', () => {
    const chatTool = LOCAL_TOOL_DEFINITIONS.find((tool) => tool.name === 'web_fetch');
    const codingTool = CODING_TOOLS.find((tool) => tool.name === 'web_fetch');
    assert.ok(chatTool, 'web_fetch must be in the chat tool list');
    assert.ok(codingTool, 'web_fetch must be in the coding tool list');
    assert.match(chatTool.description, /does not use a proxy/);
    assert.match(codingTool.description, /does not use a proxy/);
  });
});

describe('real curl — a would-be proxy listener accepts zero connections', () => {
  it('hop 1 is a granted loopback fetch, hop 2 is refused before curl runs', async () => {
    // The original wording is "a public address on hop 1"; a public address cannot be
    // reached without external network, so hop 1 is a GRANTED loopback target
    // (CTM_NETWORK_PRIVATE_GRANTS) and hop 2 rebinds to loopback without a grant.
    // All servers are loopback-only.
    let probeConnections = 0;
    const probe = net.createServer((socket) => { probeConnections += 1; socket.destroy(); });
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const probePort = probe.address().port;

    let requests = 0;
    let serverPort = 0;
    const server = http.createServer((req, res) => {
      requests += 1;
      if (req.url === '/start') {
        res.writeHead(302, { Location: `http://rebind.test:${serverPort}/next` });
        res.end('redirecting');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('next');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    serverPort = server.address().port;

    try {
      isolateEnv({
        CTM_NETWORK_PRIVATE_GRANTS: `granted.test:${serverPort}`,
        HTTP_PROXY: `http://127.0.0.1:${probePort}`,
        HTTPS_PROXY: `http://127.0.0.1:${probePort}`,
        ALL_PROXY: `http://127.0.0.1:${probePort}`,
        // The real curl, not the fake: this case is about the transport itself.
        PATH: ORIGINAL_PATH,
      });

      await assert.rejects(
        () => webFetch(`http://granted.test:${serverPort}/start`, {
          timeout_ms: 10_000,
          resolveHost: async () => [{ address: '127.0.0.1' }],
        }),
        (err) => {
          assert.equal(err.code, 'CTM_WEB_FETCH_PRIVATE_TARGET');
          assert.equal(err.host, 'rebind.test');
          return true;
        }
      );

      assert.equal(requests, 1, 'hop 1 must have been fetched by real curl directly');
      assert.equal(probeConnections, 0, 'the would-be proxy listener must accept zero connections');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => probe.close(resolve));
    }
  });
});
