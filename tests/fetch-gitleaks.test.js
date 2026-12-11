#!/usr/bin/env node
'use strict';

// Tests for tools/fetch-gitleaks.js -- the dev-checkout fetcher that fills
// ${XDG_CACHE_HOME:-$HOME/.cache}/ctm-memda/tools/gitleaks/<version>/gitleaks.
//
// Rules the file obeys:
// * NO network: the only server is a loopback stub on 127.0.0.1 port 0,
// closed in after(); the "no download" cases assert its request count is 0;
// * the pinned-sha table and the base URL are injected as in-process options
// (never an env var or CLI flag), so the script's production pin is never
// relaxed by the test;
// * every temp dir is rooted in os.tmpdir() and removed in after();
// * the real ~/.cache is never touched: XDG_CACHE_HOME always points at a
// temp dir.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { after, test } = require('node:test');

const { VERSION, binaryPath, toolsDir, main } = require('../tools/fetch-gitleaks.js');

const SCRIPT = require.resolve('../tools/fetch-gitleaks.js');
const NODE = process.execPath;
const TARBALL_NAME = `gitleaks_${VERSION}_darwin_arm64.tar.gz`;

const tempDirs = [];
const openServers = [];

after(async () => {
  for (const server of openServers) await new Promise((resolve) => server.close(resolve));
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// --- helpers ----------------------------------------------------------------

function tempDir(prefix = 'fetch-gitleaks-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// The stand-in for the real release binary: `version` prints the pinned string.
function fakeGitleaksScript(version) {
  return [
    '#!/bin/sh',
    'if [ "$1" = "version" ]; then',
    `  echo ${version}`,
    '  exit 0',
    'fi',
    `echo "gitleaks ${version} test stub" >&2`,
    'exit 2',
    '',
  ].join('\n');
}

// A real tar.gz (built with the system tar the script itself uses) whose only
// meaningful member is `gitleaks`.
function makeTarball({ version = VERSION } = {}) {
  const dir = tempDir('fetch-gitleaks-payload-');
  const stage = path.join(dir, 'stage');
  fs.mkdirSync(stage, { recursive: true });
  const binary = path.join(stage, 'gitleaks');
  fs.writeFileSync(binary, fakeGitleaksScript(version));
  fs.chmodSync(binary, 0o755);
  const tarball = path.join(dir, 'payload.tar.gz');
  execFileSync('tar', ['-czf', tarball, '-C', stage, 'gitleaks'], { stdio: ['ignore', 'ignore', 'pipe'] });
  return tarball;
}

function pinnedFor(key, tarballPath) {
  return { [key]: { file: TARBALL_NAME, sha256: sha256(fs.readFileSync(tarballPath)) } };
}

function cacheOptions(cacheDir) {
  return { env: { XDG_CACHE_HOME: cacheDir }, home: cacheDir };
}

function captureLog() {
  const lines = [];
  return { lines, log: (line) => lines.push(String(line)), errLog: (line) => lines.push(String(line)), text: () => lines.join('\n') };
}

// routes: pathname -> { body: Buffer, chunked?: true } | { redirectTo: string }
function startStub(routes) {
  const state = { requests: 0, paths: [] };
  const server = http.createServer((request, response) => {
    state.requests += 1;
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    state.paths.push(pathname);
    const route = routes[pathname];
    if (!route) {
      response.writeHead(404, { 'content-length': '9' });
      response.end('not found');
      return;
    }
    if (route.redirectTo) {
      response.writeHead(302, { location: route.redirectTo });
      response.end();
      return;
    }
    if (route.chunked) {
      response.writeHead(200, { 'content-type': 'application/gzip' });
      response.write(route.body);
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(route.body.length) });
    response.end(route.body);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      openServers.push(server);
      const { port } = server.address();
      resolve({ server, port, state, baseUrl: `http://127.0.0.1:${port}/` });
    });
  });
}

function preinstall(cacheDir, script) {
  const target = binaryPath(cacheOptions(cacheDir));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, script);
  fs.chmodSync(target, 0o755);
  return target;
}

// --- happy path -------------------------------------------------------------

test('installs the pinned tarball at the cache path with mode 0755 and prints its sha256', async () => {
  const tarball = makeTarball();
  const stub = await startStub({ [`/${TARBALL_NAME}`]: { body: fs.readFileSync(tarball) } });
  const cacheDir = tempDir();
  const tmpRoot = tempDir();
  const log = captureLog();

  const code = await main([], {
    ...cacheOptions(cacheDir),
    tmpRoot,
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: stub.baseUrl,
    pinned: pinnedFor('darwin-arm64', tarball),
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 0);
  const target = binaryPath(cacheOptions(cacheDir));
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(target, 'utf8'), fakeGitleaksScript(VERSION));
  assert.ok(log.text().includes(`installed ${target}`));
  assert.ok(log.text().includes(`sha256 ${sha256(fs.readFileSync(target))}`));
  assert.equal(stub.state.requests, 1);
  assert.deepEqual(stub.state.paths, [`/${TARBALL_NAME}`]);
  assert.deepEqual(fs.readdirSync(tmpRoot), []);
});

// --- verification failure ---------------------------------------------------

test('a sha256 mismatch exits 1 and leaves no target and no temp residue', async () => {
  const tarball = makeTarball();
  const bytes = fs.readFileSync(tarball);
  const stub = await startStub({ [`/${TARBALL_NAME}`]: { body: bytes } });
  const cacheDir = tempDir();
  const tmpRoot = tempDir();
  const log = captureLog();
  const expected = 'a'.repeat(64);

  const code = await main([], {
    ...cacheOptions(cacheDir),
    tmpRoot,
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: stub.baseUrl,
    pinned: { 'darwin-arm64': { file: TARBALL_NAME, sha256: expected } },
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 1);
  assert.equal(fs.existsSync(binaryPath(cacheOptions(cacheDir))), false);
  assert.equal(fs.existsSync(toolsDir(cacheOptions(cacheDir))), false);
  assert.ok(log.text().includes(`expected ${expected}`), log.text());
  assert.ok(log.text().includes(`got ${sha256(bytes)}`), log.text());
  assert.deepEqual(fs.readdirSync(tmpRoot), []);
});

test('a tarball over the configured size cap exits 1 and leaves no residue', async () => {
  const payload = crypto.randomBytes(4096);
  const stub = await startStub({ [`/${TARBALL_NAME}`]: { body: payload, chunked: true } });
  const cacheDir = tempDir();
  const tmpRoot = tempDir();
  const log = captureLog();

  const code = await main([], {
    ...cacheOptions(cacheDir),
    tmpRoot,
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: stub.baseUrl,
    pinned: { 'darwin-arm64': { file: TARBALL_NAME, sha256: sha256(payload) } },
    maxBytes: 512,
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 1);
  assert.match(log.text(), /cap/);
  assert.equal(fs.existsSync(binaryPath(cacheOptions(cacheDir))), false);
  assert.deepEqual(fs.readdirSync(tmpRoot), []);
});

// --- idempotency ------------------------------------------------------------

test('an already-present pinned install is kept and makes no network request', async () => {
  const tarball = makeTarball();
  const stub = await startStub({ [`/${TARBALL_NAME}`]: { body: fs.readFileSync(tarball) } });
  const cacheDir = tempDir();
  const target = preinstall(cacheDir, fakeGitleaksScript(VERSION));
  const before = fs.readFileSync(target);
  const log = captureLog();

  const code = await main([], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: stub.baseUrl,
    pinned: pinnedFor('darwin-arm64', tarball),
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 0);
  assert.equal(stub.state.requests, 0);
  assert.deepEqual(fs.readFileSync(target), before);
  assert.ok(log.text().includes(`already present ${target}`));
  assert.ok(log.text().includes(`sha256 ${sha256(before)}`));
});

// A hermetic test runner seeds the pinned binary as a SYMLINK into the host pin
// (tools/lib-test-env.js#linkPinnedGitleaks), never a copy. The fetcher must resolve the path it is
// handed and let the version probe decide -- an lstat-shaped check calls a symlink 'missing' and
// starts a download the runner's net guard refuses, which is how every install-hooks fixture failed
// in a batch gate run. A link that resolves to nothing is still replaced through the verified
// download path: the exemption is the verified pin, never the link itself.
//
// This case injects `fetchImpl` instead of standing up a loopback server, so the assertion that
// matters here -- "zero downloads when the link resolves to the pinned binary" -- is provable
// without a listener (a count of calls, not a count of requests the stub happened to see).
test('a symlinked pinned install is kept; a dangling symlink is replaced', async () => {
  const tarball = makeTarball();
  const cacheDir = tempDir();
  const target = binaryPath(cacheOptions(cacheDir));
  const hostPin = path.join(tempDir('fetch-gitleaks-host-pin-'), 'gitleaks');
  fs.writeFileSync(hostPin, fakeGitleaksScript(VERSION));
  fs.chmodSync(hostPin, 0o755);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(hostPin, target);
  const log = captureLog();
  let downloads = 0;
  const refuseFetch = async (url) => {
    downloads += 1;
    throw new Error(`unexpected download from ${url.href}`);
  };

  const keptCode = await main([], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: 'https://example.invalid/release',
    pinned: pinnedFor('darwin-arm64', tarball),
    fetchImpl: refuseFetch,
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(keptCode, 0);
  assert.equal(downloads, 0, 'no download: the verified pin was already reachable at the target');
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true, 'the link is left exactly as it was found');
  assert.ok(log.text().includes(`already present ${target}`));
  assert.ok(log.text().includes(`sha256 ${sha256(fs.readFileSync(hostPin))}`));

 // The same cache with the link now dangling: not a verified install, so the pinned tarball is
 // fetched (here through the injected fetch) and installed as a real file.
  fs.rmSync(hostPin);
  const bytes = fs.readFileSync(tarball);
  const servedFetch = async () => {
    downloads += 1;
    return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
  };
  const replaced = await main([], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: 'https://example.invalid/release',
    pinned: pinnedFor('darwin-arm64', tarball),
    fetchImpl: servedFetch,
    log: log.log,
    errLog: log.errLog,
  });
  assert.equal(replaced, 0);
  assert.equal(downloads, 1, 'a dangling link is not an install');
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(target, 'utf8'), fakeGitleaksScript(VERSION));
});

test('an existing binary that reports another version is replaced', async () => {
  const tarball = makeTarball();
  const stub = await startStub({ [`/${TARBALL_NAME}`]: { body: fs.readFileSync(tarball) } });
  const cacheDir = tempDir();
  const target = preinstall(cacheDir, fakeGitleaksScript('9.9.9'));
  const log = captureLog();

  const code = await main([], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: stub.baseUrl,
    pinned: pinnedFor('darwin-arm64', tarball),
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 0);
  assert.equal(stub.state.requests, 1);
  assert.equal(fs.readFileSync(target, 'utf8'), fakeGitleaksScript(VERSION));
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
});

test('an existing non-executable target is replaced', async () => {
  const tarball = makeTarball();
  const stub = await startStub({ [`/${TARBALL_NAME}`]: { body: fs.readFileSync(tarball) } });
  const cacheDir = tempDir();
  const target = preinstall(cacheDir, fakeGitleaksScript(VERSION));
  fs.chmodSync(target, 0o644);
  const log = captureLog();

  const code = await main([], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: stub.baseUrl,
    pinned: pinnedFor('darwin-arm64', tarball),
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 0);
  assert.equal(stub.state.requests, 1);
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(target, 'utf8'), fakeGitleaksScript(VERSION));
});

// --- --from-file ------------------------------------------------------------

test('--from-file installs a verified local tarball without any network access', async () => {
  const tarball = makeTarball();
  const cacheDir = tempDir();
  const target = binaryPath(cacheOptions(cacheDir));
  const log = captureLog();

 // Nothing listens on 127.0.0.1:1 -- reaching the network here would fail.
  const code = await main(['--from-file', tarball], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: 'http://127.0.0.1:1/',
    pinned: pinnedFor('darwin-arm64', tarball),
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 0);
  assert.equal(fs.readFileSync(target, 'utf8'), fakeGitleaksScript(VERSION));
  assert.ok(log.text().includes(`installed ${target}`));
});

test('--from-file refuses a tarball whose digest is not the pinned one', async () => {
  const tarball = makeTarball();
  const cacheDir = tempDir();
  const log = captureLog();

 // The REAL pinned table: the stub tarball must not pass it.
  const code = await main(['--from-file', tarball], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 1);
  assert.match(log.text(), /sha256 mismatch/);
  assert.equal(fs.existsSync(binaryPath(cacheOptions(cacheDir))), false);
  assert.equal(fs.existsSync(toolsDir(cacheOptions(cacheDir))), false);
});

test('--from-file refuses a path that is not a readable file', async () => {
  const cacheDir = tempDir();
  const log = captureLog();
  const missing = path.join(tempDir(), 'nope.tar.gz');

  const code = await main(['--from-file', missing], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 2);
  assert.match(log.text(), /not a readable file/);
  assert.equal(fs.existsSync(binaryPath(cacheOptions(cacheDir))), false);
});

// --- platform and usage -----------------------------------------------------

test('an unsupported platform exits 2 and installs nothing', async () => {
  const cacheDir = tempDir();
  const log = captureLog();

  const code = await main([], {
    ...cacheOptions(cacheDir),
    platform: 'sunos',
    arch: 'sparc',
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 2);
  assert.match(log.text(), /sunos\/sparc/);
  assert.equal(fs.existsSync(toolsDir(cacheOptions(cacheDir))), false);
});

test('--json prints one machine-readable result object', async () => {
  const tarball = makeTarball();
  const stub = await startStub({ [`/${TARBALL_NAME}`]: { body: fs.readFileSync(tarball) } });
  const cacheDir = tempDir();
  const log = captureLog();

  const code = await main(['--json'], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: stub.baseUrl,
    pinned: pinnedFor('darwin-arm64', tarball),
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 0);
  assert.equal(log.lines.length, 1);
  const parsed = JSON.parse(log.lines[0]);
  assert.equal(parsed.version, VERSION);
  assert.equal(parsed.platform, 'darwin-arm64');
  assert.equal(parsed.path, binaryPath(cacheOptions(cacheDir)));
  assert.equal(parsed.sha256, sha256(fs.readFileSync(parsed.path)));
  assert.equal(parsed.alreadyPresent, false);
});

// --- URL policy -------------------------------------------------------------

test('follows a loopback redirect to the tarball', async () => {
  const tarball = makeTarball();
  const stub = await startStub({
    [`/hop/${TARBALL_NAME}`]: { redirectTo: `/${TARBALL_NAME}` },
    [`/${TARBALL_NAME}`]: { body: fs.readFileSync(tarball) },
  });
  const cacheDir = tempDir();
  const log = captureLog();

  const code = await main([], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: `${stub.baseUrl}hop`,
    pinned: pinnedFor('darwin-arm64', tarball),
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 0);
  assert.equal(fs.readFileSync(binaryPath(cacheOptions(cacheDir)), 'utf8'), fakeGitleaksScript(VERSION));
  assert.deepEqual(stub.state.paths, [`/hop/${TARBALL_NAME}`, `/${TARBALL_NAME}`]);
});

test('refuses a redirect that leaves https', async () => {
  const tarball = makeTarball();
  const stub = await startStub({
    [`/evil/${TARBALL_NAME}`]: { redirectTo: `http://gitleaks.example.invalid/${TARBALL_NAME}` },
  });
  const cacheDir = tempDir();
  const log = captureLog();

  const code = await main([], {
    ...cacheOptions(cacheDir),
    platform: 'darwin',
    arch: 'arm64',
    baseUrl: `${stub.baseUrl}evil`,
    pinned: pinnedFor('darwin-arm64', tarball),
    log: log.log,
    errLog: log.errLog,
  });

  assert.equal(code, 1);
  assert.match(log.text(), /only https URLs are allowed/);
  assert.deepEqual(stub.state.paths, [`/evil/${TARBALL_NAME}`]);
  assert.equal(fs.existsSync(binaryPath(cacheOptions(cacheDir))), false);
});

// --- the real CLI -----------------------------------------------------------

test('the CLI maps its exit codes onto the process status', () => {
  const cacheDir = tempDir();
  const env = { PATH: process.env.PATH, HOME: cacheDir, XDG_CACHE_HOME: cacheDir };

  const help = spawnSync(NODE, [SCRIPT, '--help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage: node tools\/fetch-gitleaks\.js/);

  const bogus = spawnSync(NODE, [SCRIPT, '--nope'], { encoding: 'utf8', env });
  assert.equal(bogus.status, 2);
  assert.match(bogus.stderr, /unknown argument: --nope/);

  const badTarball = path.join(tempDir(), 'not-a-gitleaks-tarball.tar.gz');
  fs.writeFileSync(badTarball, 'definitely not the pinned release');
  const bad = spawnSync(NODE, [SCRIPT, '--from-file', badTarball], { encoding: 'utf8', env });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /sha256 mismatch/);
  assert.equal(fs.existsSync(binaryPath(cacheOptions(cacheDir))), false);
});
