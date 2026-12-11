'use strict';

// The update check must be ANONYMOUS. It used to run
// `npm view create-memda version`, and the npm CLI attaches the logged-in
// user's registry token (~/.npmrc `_authToken`, NPM_CONFIG_USERCONFIG, ...) to
// that request -- so a purely informational "is a newer version out?" probe
// shipped the user's credentials to the registry.
//
// This file drives the replacement (lib/registry-latest-version.js) against a
// loopback stub registry while a canary .npmrc sits in a temp HOME pointed at by
// NPM_CONFIG_USERCONFIG, and asserts:
//   * the request the stub receives carries no authorization / npm-auth-type /
//     cookie header, and never the canary token;
//   * nothing leaves loopback (helpers/block-external-network.js) and no npm
//     child process is spawned;
//   * the parsed latest version + isNewer/lag results keep today's behaviour;
//   * registry failure modes (malformed body, non-2xx, timeout) reject so the
//     caller's existing silent catch keeps reporting `status: 'failed'`.
// The agent.js wiring (the MEMDA_DISABLE_UPDATE_CHECKS opt-out wraps the only
// checkForUpdates() call site) cannot be executed without booting the daemon, so
// it is asserted against the shipped source text, with the lib-side half of the
// property ("nothing in the lib reads the opt-out or any credential source")
// asserted as source too.
//
// @test-inputs: ../lib/registry-latest-version.js ../agent.js

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const childProcess = require('node:child_process');

const {
  fetchLatestVersion,
  isNewer,
  lag,
} = require('../lib/registry-latest-version');
const { blockExternalNetwork } = require('../tests/helpers/block-external-network');
const { withTestHome } = require('../tests/helpers/lib-test-home');

const AGENT_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');
const LIB_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'lib', 'registry-latest-version.js'), 'utf8');
const CURRENT_VERSION = require('../package.json').version;

// The published package the update check queries, read from the production call
// site rather than spelled here (the OSS export renames it; tools/lib-repo-layout.js
// owns the layout spellings). A missing single-literal call site is itself a
// failure, so this doubles as an assertion that checkForUpdates names one package.
const PUBLISHED_PACKAGE = (() => {
  const match = /fetchLatestVersion\(\s*'([^']+)'\s*\)/.exec(AGENT_SOURCE);
  assert.ok(match, 'agent.js must call fetchLatestVersion() with one literal package name');
  return match[1];
})();
const PACKAGE_PATH = `/${PUBLISHED_PACKAGE}/latest`;
// Two stub-only routes, so a stall/redirect can be exercised without changing the
// package under test.
const STALL_PATH = '/stall-fixture/latest';
const REDIRECT_PATH = '/redirect-fixture/latest';

// A synthetic value, never a real token: it exists only to prove it cannot
// travel (the .npmrc positive control below confirms the file is really there).
const CANARY_TOKEN = 'npm_FAKEcanary0000000000000000000000000000';
const NPMRC_BODY = `//registry.npmjs.org/:_authToken=${CANARY_TOKEN}\n`;

const ALLOWED_HEADERS = ['accept', 'user-agent', 'host', 'connection'];

let guard;
let server;
let baseUrl;
let requests;
let scenario; // 'ok' | 'dist-tags-only' | 'malformed' | 'missing-version' | 'http-404' | 'redirect'
let scenarioVersion;

function recordRequest(req) {
  requests.push({ method: req.method, url: req.url, headers: req.headers });
}

function stubHandler(req, res) {
  recordRequest(req);
  const url = String(req.url || '');
  if (url === STALL_PATH) return; // never respond: exercises the caller's timeout
  if (url === REDIRECT_PATH) {
    res.writeHead(302, { location: PACKAGE_PATH });
    res.end();
    return;
  }
  if (scenario === 'http-404') {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"Not found"}');
    return;
  }
  if (scenario === 'malformed') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{ this is not json');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  if (scenario === 'missing-version') res.end(JSON.stringify({ name: PUBLISHED_PACKAGE }));
  else if (scenario === 'dist-tags-only') res.end(JSON.stringify({ name: PUBLISHED_PACKAGE, 'dist-tags': { latest: scenarioVersion } }));
  else res.end(JSON.stringify({ name: PUBLISHED_PACKAGE, version: scenarioVersion }));
}

before(async () => {
  guard = blockExternalNetwork();
  requests = [];
  scenario = 'ok';
  scenarioVersion = '9.9.9';
  server = http.createServer(stubHandler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  guard?.restore();
});

beforeEach(() => {
  requests.length = 0;
  scenario = 'ok';
  scenarioVersion = '9.9.9';
});

// --- child-process spy: the replacement must never shell out to npm ----------
const SPAWN_METHODS = ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork'];
let spawnCalls;

function installSpawnSpy() {
  const saved = new Map();
  for (const method of SPAWN_METHODS) {
    saved.set(method, childProcess[method]);
    childProcess[method] = function spy(...args) {
      spawnCalls.push({ method, command: String(args[0]) });
      throw new Error(`child process spawned during the update check: ${method} ${args[0]}`);
    };
  }
  return () => {
    for (const [method, fn] of saved) childProcess[method] = fn;
  };
}

describe('anonymous registry read', () => {
  let restoreSpy;

  beforeEach(() => {
    spawnCalls = [];
    restoreSpy = installSpawnSpy();
  });

  afterEach(() => restoreSpy());

  it('the child-process spy observes a spawn (non-vacuous control)', () => {
    assert.throws(
      () => childProcess.execFileSync(process.execPath, ['-e', '']),
      /child process spawned during the update check/,
    );
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].method, 'execFileSync');
    spawnCalls.length = 0;
  });

  it('sends no authorization / npm-auth-type / cookie header, only anonymous ones', async () => {
    const version = await fetchLatestVersion(PUBLISHED_PACKAGE, { baseUrl });
    assert.equal(version, '9.9.9');

    assert.equal(requests.length, 1);
    const [req] = requests;
    assert.equal(req.method, 'GET');
    assert.equal(req.url, PACKAGE_PATH);
    for (const header of ['authorization', 'npm-auth-type', 'cookie', 'proxy-authorization']) {
      assert.equal(Object.hasOwn(req.headers, header), false, `request must not carry ${header}`);
    }
    for (const name of Object.keys(req.headers)) {
      assert.ok(ALLOWED_HEADERS.includes(name), `unexpected request header: ${name}`);
    }
    assert.equal(spawnCalls.length, 0, 'the update check must not spawn a child process');
  });

  it('never leaks a canary token from a temp HOME .npmrc / NPM_CONFIG_USERCONFIG', async (t) => {
    const { home } = withTestHome(t, { seed: { '.npmrc': NPMRC_BODY } });
    const npmrcPath = path.join(home, '.npmrc');
    // Positive control: the credential file the old `npm view` would have used IS
    // present and readable, so "the request carried nothing" is not vacuous.
    assert.equal(fs.readFileSync(npmrcPath, 'utf8'), NPMRC_BODY);

    const saved = { HOME: process.env.HOME, NPM_CONFIG_USERCONFIG: process.env.NPM_CONFIG_USERCONFIG };
    process.env.HOME = home;
    process.env.NPM_CONFIG_USERCONFIG = npmrcPath;
    t.after(() => {
      if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
      if (saved.NPM_CONFIG_USERCONFIG === undefined) delete process.env.NPM_CONFIG_USERCONFIG;
      else process.env.NPM_CONFIG_USERCONFIG = saved.NPM_CONFIG_USERCONFIG;
    });

    await fetchLatestVersion(PUBLISHED_PACKAGE, { baseUrl });

    assert.equal(requests.length, 1);
    const serialized = JSON.stringify(requests[0]);
    assert.equal(serialized.includes(CANARY_TOKEN), false, 'the canary token must not appear in the request');
    assert.match(requests[0].headers.accept, /application\/json/);
    assert.equal(requests[0].headers['user-agent'], 'memda-update-check');
  });

  it('nothing leaves loopback', async () => {
    await fetchLatestVersion(PUBLISHED_PACKAGE, { baseUrl });
    assert.deepEqual(guard.attempts, [], 'no non-loopback egress is allowed from the update check');
  });

  it('reads dist-tags.latest as well as a top-level version', async () => {
    scenario = 'dist-tags-only';
    scenarioVersion = '2.3.4';
    assert.equal(await fetchLatestVersion(PUBLISHED_PACKAGE, { baseUrl }), '2.3.4');
  });

  it('refuses a redirect: one anonymous request, then a silent rejection', async () => {
    scenarioVersion = '3.4.5';
    await assert.rejects(fetchLatestVersion('redirect-fixture', { baseUrl }), /registry_http_302/);
    assert.equal(requests.length, 1);
    for (const header of ['authorization', 'npm-auth-type', 'cookie']) {
      assert.equal(Object.hasOwn(requests[0].headers, header), false);
    }
  });
});

describe('latest-version comparison keeps today behaviour', () => {
  it('newer published version: isNewer true and lag is reported', async () => {
    scenarioVersion = '99.0.0';
    const latest = await fetchLatestVersion(PUBLISHED_PACKAGE, { baseUrl });
    assert.equal(latest, '99.0.0');
    assert.equal(isNewer(latest, CURRENT_VERSION), true);
    assert.deepEqual(lag(latest, CURRENT_VERSION), { major: 99 - Number(CURRENT_VERSION.split('.')[0]), minor: 0, patch: 0 });
  });

  it('same published version: isNewer false (no alert during local dev)', async () => {
    scenarioVersion = CURRENT_VERSION;
    const latest = await fetchLatestVersion(PUBLISHED_PACKAGE, { baseUrl });
    assert.equal(latest, CURRENT_VERSION);
    assert.equal(isNewer(latest, CURRENT_VERSION), false);
    assert.deepEqual(lag(latest, CURRENT_VERSION), { major: 0, minor: 0, patch: 0 });
  });

  it('older published version: isNewer false and lag stays non-negative', async () => {
    scenarioVersion = '0.0.1';
    const latest = await fetchLatestVersion(PUBLISHED_PACKAGE, { baseUrl });
    assert.equal(latest, '0.0.1');
    assert.equal(isNewer(latest, CURRENT_VERSION), false);
    // lag() subtracts per segment and clamps at 0 (today's behaviour): against
    // current X.Y.Z the older 0.0.1 reports patch max(0, 1 - Z) -- 1 for a .0
    // release, 0 otherwise -- and nothing goes negative; isNewer(latest,
    // current) is what gates the alert.
    const currentPatch = Number(CURRENT_VERSION.split('.')[2]);
    assert.deepEqual(lag(latest, CURRENT_VERSION), { major: 0, minor: 0, patch: Math.max(0, 1 - currentPatch) });
  });

  it('malformed body rejects (the caller reports status failed, silently)', async () => {
    scenario = 'malformed';
    await assert.rejects(() => fetchLatestVersion(PUBLISHED_PACKAGE, { baseUrl }), /registry_body_unparseable/);
  });

  it('missing version rejects', async () => {
    scenario = 'missing-version';
    await assert.rejects(() => fetchLatestVersion(PUBLISHED_PACKAGE, { baseUrl }), /registry_latest_unavailable/);
  });

  it('non-2xx rejects with the status', async () => {
    scenario = 'http-404';
    await assert.rejects(() => fetchLatestVersion(PUBLISHED_PACKAGE, { baseUrl }), /registry_http_404/);
  });

  it('an unresponsive registry rejects at the timeout', async () => {
    await assert.rejects(
      // The stall fixture never responds at all, so any deadline settles this
      // one-sided request; 150 ms only bounds how long the test waits.
      /* timing-keep: one-sided - the stall fixture never responds, so any deadline settles it */
      () => fetchLatestVersion('stall-fixture', { baseUrl, timeoutMs: 150 }),
      /registry_timeout/,
    );
  });
});

describe('opt-out wiring (MEMDA_DISABLE_UPDATE_CHECKS)', () => {
  function updateCheckRegion() {
    const start = AGENT_SOURCE.indexOf('async function checkForUpdates()');
    const end = AGENT_SOURCE.indexOf('async function main()');
    assert.ok(start > 0 && end > start, 'agent.js must still define checkForUpdates() ahead of main()');
    return AGENT_SOURCE.slice(start, end);
  }

  function mainSource() {
    return AGENT_SOURCE.slice(AGENT_SOURCE.indexOf('async function main()'));
  }

  it('checkForUpdates no longer shells out to npm and uses the anonymous helper', () => {
    const region = updateCheckRegion();
    assert.match(region, /require\('\.\/lib\/registry-latest-version'\)/);
    assert.equal(region.includes(`fetchLatestVersion('${PUBLISHED_PACKAGE}')`), true);
    for (const forbidden of ['child_process', 'execFile', 'execFileSync', 'execSync', 'spawn', 'promisify']) {
      assert.equal(region.includes(forbidden), false, `checkForUpdates must not reference ${forbidden}`);
    }
    assert.equal(/\bnpm\b/.test(region.replace(/\/\/[^\n]*/g, '')), false, 'no npm CLI invocation may survive');
  });

  it('checkForUpdates still reports failures as silent telemetry, never a throw', () => {
    const region = updateCheckRegion();
    assert.match(region, /catch \(err\) \{/);
    assert.match(region, /telemetry\.track\('upgrade_check', \{[\s\S]*status: 'failed'/);
    assert.match(region, /status: 'available'/);
    assert.match(region, /status: 'current'/);
  });

  it('the opt-out gate stays exact and wraps the only checkForUpdates() call site', () => {
    const main = mainSource();
    const gateIdx = main.indexOf("process.env.MEMDA_DISABLE_UPDATE_CHECKS === '1'");
    const callIdx = main.indexOf('checkForUpdates()');
    assert.ok(gateIdx > 0, 'the MEMDA_DISABLE_UPDATE_CHECKS === "1" opt-out must survive');
    assert.ok(callIdx > gateIdx, 'checkForUpdates() must be scheduled inside the gate, not before it');
    const gateBlock = main.slice(gateIdx, callIdx);
    assert.match(gateBlock, /\}\s*else\s*\{/, 'the call site must sit in the gate\'s else branch');
    assert.match(gateBlock, /Update check disabled \(MEMDA_DISABLE_UPDATE_CHECKS=1\)/);
    // Exactly one call site: a second one outside the gate would break "disabled
    // => zero requests".
    assert.equal(main.split('checkForUpdates()').length - 1, 1);
  });

  it('the helper itself never reads the opt-out or any credential source', () => {
    // Executable code only: the module's header comment documents the leak it
    // replaces, so the forbidden names are masked out of comment text first.
    const libCode = LIB_SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const forbidden of ['MEMDA_DISABLE_UPDATE_CHECKS', '_authToken', 'npmrc', 'npm_config', 'NPM_CONFIG', 'process.env']) {
      assert.equal(libCode.includes(forbidden), false, `lib must not reference ${forbidden}`);
    }
  });
});
