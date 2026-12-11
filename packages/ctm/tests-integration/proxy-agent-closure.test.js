'use strict';
// The installed proxy closure carries no advisory-listed version,
// and the patched transfer contracts hold in whatever tree this file runs in -- tools, or the
// OSS export at packages/ctm, where the local leaves are the brand-neutral `-memda.1` builds.
//
// (i)  proxy-agent -> pac-proxy-agent -> get-uri -> basic-ftp resolves edge by edge inside
//      CTM's own node_modules, and the two local leaves are local repacks (a local version
//      suffix, `private: true`), never the upstream registry identities; the receiver is
//      basic-ftp >= 6.2.1 (the fixed release; 5.3.1 is the advisory version).
// (ii) against loopback fixtures bound on ephemeral ports -- never 3456/3457 -- a successful
//      FTP fetch reports its bytes and then a normal EOF; a mid-transfer failure rejects and
//      never looks like a normal EOF or hangs; cancelling the readable settles every owned
//      socket; and a PAC file served over local HTTP is admitted as the agent's cache only
//      after a complete read, so a failed fetch cannot masquerade as a cached resolver.
//
// Every wait is a bounded `waitFor` attempt budget (tools/wait-for.js), so a hung transfer
// fails the case instead of stalling the run.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { waitFor } = require('../../../tools/wait-for');
const fixture = require('./helpers/proxy-closure-fixture');

const MODIFIED_AT = new Date('2026-01-02T03:04:05Z');
const PAC_DIRECT = 'function FindProxyForURL(url, host) { return "DIRECT"; }';
const pacViaProxy = (port) => `function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:${port}"; }`;

// A local repack is `<publicVersion>-<localSuffix>.<n>`; upstream's own version has no suffix.
// The suffix spelling is deliberately not written here: the release tooling rewrites the brand
// term in every text file it ships, so a literal would name the OTHER tree's suffix after the
// rename (and stop matching the tree it runs in). What the closure actually requires is checked
// instead: the exact public base version, a local `.<n>` suffix, and `private: true` -- a local
// repack of the two patches, never the upstream registry release.
const LOCAL_LEAVES = [
  { name: 'pac-proxy-agent', base: '9.1.0', suffix: /^-[A-Za-z][A-Za-z0-9]*\.[0-9]+$/ },
  { name: 'get-uri', base: '8.0.1', suffix: /^-[A-Za-z][A-Za-z0-9]*\.[0-9]+$/ },
];
const BASIC_FTP_FIXED = [6, 2, 1];

function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  assert.ok(match, `unparseable version ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function atLeast(version, floor) {
  const parts = parseVersion(version);
  for (let i = 0; i < floor.length; i += 1) {
    if (parts[i] > floor[i]) return true;
    if (parts[i] < floor[i]) return false;
  }
  return true;
}

let chainCache;
function installedPackages() {
  if (!chainCache) chainCache = fixture.resolveInstalledChain();
  return chainCache;
}

let modulesPromise;
function installedProxyModules() {
  if (!modulesPromise) {
    modulesPromise = (async () => {
      // Imported by package name, resolved exactly as CTM resolves them (CTM's node_modules, or the
      // workspace root's in an export); the closure test above proves which bytes those names reach.
      installedPackages();
      return {
        getUri: (await import('get-uri')).getUri,
        pacProxyAgent: await import('pac-proxy-agent'),
      };
    })();
  }
  return modulesPromise;
}

test('the resolved closure is the patched chain, with no advisory-listed version', () => {
  const chain = installedPackages();
  const nodeModules = fixture.installedRoots();
  // Each edge resolved from its OWN ancestor: a flat resolution from CTM for every name
  // would show up as the wrong base here.
  assert.equal(chain['proxy-agent'].resolvedFrom, fixture.CTM_ROOT);
  assert.equal(chain['pac-proxy-agent'].resolvedFrom, chain['proxy-agent'].dir);
  assert.equal(chain['get-uri'].resolvedFrom, chain['pac-proxy-agent'].dir);
  assert.equal(chain['basic-ftp'].resolvedFrom, chain['get-uri'].dir);
  for (const name of fixture.INSTALLED_CHAIN) {
    assert.equal(chain[name].manifest.name, name);
    assert.ok(nodeModules.some((root) => fixture.containedIn(chain[name].dir, root)),
      `${name} must be a real package directory in a node_modules Node resolves from CTM, got ${chain[name].dir}`);
  }
  // proxy-agent is the ordinary public release.
  assert.equal(chain['proxy-agent'].manifest.version, '8.0.2');
  // The two patched leaves are LOCAL repacks: exact public base plus a local suffix, nothing
  // else (a bare `9.1.0`/`8.0.1` is upstream, whose get-uri drives basic-ftp 5.3.1).
  for (const leaf of LOCAL_LEAVES) {
    const version = chain[leaf.name].manifest.version;
    assert.ok(version.startsWith(`${leaf.base}-`), `${leaf.name} version must be a local repack, got ${version}`);
    assert.match(version.slice(leaf.base.length), leaf.suffix, `${leaf.name} local suffix`);
    assert.equal(chain[leaf.name].manifest.private, true, `${leaf.name} local repack must be private`);
  }
  // The patched get-uri requires the fixed basic-ftp release exactly.
  assert.equal(chain['get-uri'].manifest.dependencies['basic-ftp'], '6.2.3');
  assert.equal(chain['pac-proxy-agent'].manifest.dependencies['get-uri'], '8.0.1');
  // The installed receiver is at or above the fixed release (GHSA-c475-qrg2-pj4r is < 6.2.1).
  const receiver = chain['basic-ftp'].manifest.version;
  assert.ok(atLeast(receiver, BASIC_FTP_FIXED), `basic-ftp must be >= 6.2.1, got ${receiver}`);
  assert.notEqual(receiver, '5.3.1', 'the advisory version must not be installed');
  // The patched members are the reviewed bytes, and the stale source maps stay gone.
  for (const [name, member] of [['get-uri', 'dist/ftp.js'], ['pac-proxy-agent', 'dist/index.js']]) {
    const installed = fs.readFileSync(fixture.installedPathOf(chain, name, member), 'utf8');
    assert.match(installed, /downloadToStream|Admit the fetched stream/, `${name}/${member} must carry the patch`);
    assert.equal(installed.indexOf('sourceMappingURL'), -1, `${name}/${member} must not reference a source map`);
    assert.equal(fs.existsSync(`${fixture.installedPathOf(chain, name, member)}.map`), false,
      `${name}/${member}.map must not be shipped`);
  }
});

test('a successful loopback FTP fetch reports its bytes and then a normal EOF', async () => {
  const { getUri } = await installedProxyModules();
  const ftp = await fixture.createFtpServer().listen();
  const payload = fixture.binaryPayload(256 * 1024);
  ftp.file('/ok.bin', { content: payload, modifiedAt: MODIFIED_AT });
  try {
    const stream = await getUri(fixture.ftpFixtureUrl(ftp, '/ok.bin'));
    assert.equal(stream.lastModified.getTime(), MODIFIED_AT.getTime());
    const received = await fixture.consumeStream(stream);
    assert.ok(received.equals(payload), 'the delivered bytes must be the exact payload');
    assert.equal(stream.readableEnded, true, 'a confirmed transfer must end the readable normally');
    assert.equal(stream.errored, null);
    assert.deepEqual(ftp.observed.errors, [], 'the fixture itself must complete without errors');
  } finally {
    await ftp.close();
  }
});

test('a mid-transfer failure surfaces as an error, never as a normal EOF, and never hangs', async () => {
  const { getUri } = await installedProxyModules();

  const midData = await fixture.createFtpServer().listen();
  midData.file('/mid.bin', { content: fixture.binaryPayload(256 * 1024), modifiedAt: MODIFIED_AT });
  midData.plan('/mid.bin', { fail: 'mid-data', midDataBytes: 32 * 1024 });
  try {
    const stream = await getUri(fixture.ftpFixtureUrl(midData, '/mid.bin'));
    await assert.rejects(() => fixture.consumeStream(stream), (error) => {
      assert.ok(error instanceof Error, 'a mid-transfer reset must surface as an error');
      return true;
    });
    assert.equal(stream.readableEnded, false, 'a partial transfer must never be reported as a complete read');
    assert.ok(stream.errored instanceof Error, 'the returned readable must report the original failure');
  } finally {
    await midData.close();
  }

  const lateFailure = await fixture.createFtpServer().listen();
  lateFailure.file('/late.bin', { content: fixture.binaryPayload(64 * 1024), modifiedAt: MODIFIED_AT });
  lateFailure.plan('/late.bin', { fail: 'after-data' });
  try {
    const stream = await getUri(fixture.ftpFixtureUrl(lateFailure, '/late.bin'));
    await assert.rejects(() => fixture.consumeStream(stream), (error) => {
      assert.equal(error.code, 550, 'the transfer failure must reach the consumer itself');
      return true;
    });
    assert.equal(stream.readableEnded, false, 'a failed transfer must never look like a normal EOF');
    assert.ok(stream.errored instanceof Error);
  } finally {
    await lateFailure.close();
  }
});

test('cancelling the readable stops the transfer and settles every owned socket', async () => {
  const { getUri } = await installedProxyModules();
  const ftp = await fixture.createFtpServer().listen();
  ftp.file('/cancel.bin', { content: fixture.binaryPayload(4 * 1024), modifiedAt: MODIFIED_AT });
  ftp.plan('/cancel.bin', { withholdCompletion: true });
  try {
    const stream = await getUri(fixture.ftpFixtureUrl(ftp, '/cancel.bin'));
    // The barrier is an explicit protocol fact, not an inference from socket buffering:
    // RETR ran, the data connection was opened and drained, the 226 is still owed.
    await waitFor(() => ftp.hasHeldCompletion('/cancel.bin'), { label: 'fixture withheld the FTP completion reply' });
    assert.deepEqual(ftp.observed.retrPaths, ['/cancel.bin']);
    assert.equal(ftp.observed.dataConnections, 1);
    assert.ok(ftp.activeSockets >= 1, 'the owned control connection is open when the caller cancels');
    stream.destroy();
    await waitFor(() => ftp.activeSockets === 0, { label: 'every owned FTP socket closed after cancellation' });
    assert.equal(stream.readableEnded, false, 'a cancelled readable must never report a normal EOF');
    assert.equal(stream.errored, null);
    assert.equal(ftp.observed.controlConnections, 1, 'cancellation must not open a second control connection');
  } finally {
    await ftp.close();
  }
});

test('an HTTP PAC is admitted as cache only after a complete read', async () => {
  const { pacProxyAgent } = await installedProxyModules();
  const { PacProxyAgent } = pacProxyAgent;
  const origin = await fixture.createHttpOrigin({ body: 'pac-origin-payload' }).listen();
  const directiveOf = async (resolver) => String(await resolver(new URL(`http://127.0.0.1:${origin.port}/`))).trim();

  try {
    // A completed read is admitted: the PAC is fetched once over local HTTP and reused.
    const good = await fixture.createPacServer({ body: pacViaProxy(9) }).listen();
    try {
      const agent = new PacProxyAgent(good.url);
      const first = await agent.getResolver();
      assert.equal(good.observed.requests.length, 1, 'the PAC must be fetched over local HTTP');
      assert.equal(await directiveOf(first), 'PROXY 127.0.0.1:9');
      assert.ok(agent.cache, 'a completed read must be admitted as the cache carrier');
      const second = await agent.getResolver();
      assert.equal(second, first, 'an unchanged PAC must reuse the admitted resolver');
      assert.equal(good.observed.requests.length, 2, 'the second load re-reads the same source');
    } finally {
      await good.close();
    }

    // A response that ends in failure must not be admitted: the agent is left with no cache
    // carrier, so the retry fetches the corrected PAC instead of serving the old resolver.
    const flaky = await fixture.createPacServer({ body: PAC_DIRECT }).listen();
    try {
      const agent = new PacProxyAgent(flaky.url);
      const resolverA = await agent.getResolver();
      assert.equal(await directiveOf(resolverA), 'DIRECT');

      flaky.setBody('x'.repeat(4096));
      flaky.truncateAt = 512;
      const failed = new PacProxyAgent(flaky.url);
      await assert.rejects(() => failed.getResolver(), (error) => {
        assert.ok(error instanceof Error, 'a truncated PAC fetch must reject');
        return true;
      });
      assert.equal(failed.cache, undefined, 'a failed fetch must not be admitted as the cache carrier');
      assert.ok(flaky.observed.truncations >= 1, 'the fixture must have truncated the response');

      // The retry after the failure fetches a COMPLETE PAC and resolves through it.
      flaky.truncateAt = undefined;
      flaky.setBody(pacViaProxy(9));
      const resolverB = await failed.getResolver();
      assert.equal(await directiveOf(resolverB), 'PROXY 127.0.0.1:9');
      assert.ok(flaky.observed.requests.length >= 3, 'the retry must fetch the PAC again');
    } finally {
      await flaky.close();
    }
  } finally {
    await origin.close();
  }
});
