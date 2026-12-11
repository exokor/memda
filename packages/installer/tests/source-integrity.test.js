'use strict';

// Acquisition targets an immutable release identity. Git verifies the commit; the
// tarball path checks the host on every hop, the sha256 of the bytes, and every archive member
// BEFORE anything is written. No test here touches the network (the HTTPS GET is injected).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = require('../lib/source');
const { NO_IDENTITY_MESSAGE, PARTIAL_IDENTITY_MESSAGE, resolveIdentity } = require('../lib/release-identity');
const { fakeDeps, tmpDir, TEST_TAG, TEST_COMMIT, sha256Hex, tarGz, releaseEntries, routeGet } = require('./helpers');

const REPO = 'https://github.com/example/memda';
const ARCHIVE_URL = `https://github.com/example/memda/archive/${TEST_TAG}.tar.gz`;
const COMMIT = TEST_COMMIT;
const GOOD_SHA = 'd'.repeat(64);

const identity = (extra = {}) => ({ tag: TEST_TAG, commit: COMMIT, tarballSha256: GOOD_SHA, repoUrl: REPO, ...extra });

// Deps with NO git (so the tarball path is taken) and a routed single-hop GET.
function tarballDeps(routes, calls = []) {
  const { deps, calls: recorded } = fakeDeps();
  deps.run = (cmd, args) => { recorded.run.push([cmd, ...args]); return cmd === 'git' ? { status: 127, stdout: '' } : { status: 0, stdout: '' }; };
  deps.get = routeGet(routes, calls);
  return { deps, recorded };
}

const okRoute = (entries) => {
  const body = tarGz(entries || releaseEntries());
  return { routes: { [ARCHIVE_URL]: { statusCode: 200, headers: {}, body } }, body, sha: sha256Hex(body) };
};

// pax extended-header record: "<length> key=value\n", where <length> counts the whole record.
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (`${length}`.length + body.length !== length) length = `${length}`.length + body.length;
  return `${length}${body}`;
}

// --- the shipped file, and the refusal when neither identity is available -----------------------

test('the tools source ships an UNBAKED release identity, and refuses a network install without one', async (t) => {
  // A guard: if this ever fails, a release identity was committed into the repository by mistake.
  assert.deepEqual(require('../lib/release-identity.json'), { tag: null, commit: null, tarballSha256: null, repoUrl: null });
  const { deps } = tarballDeps({});
  const base = tmpDir(t);
  const dest = path.join(base, 'source');
  await assert.rejects(
    src.acquireSource(deps, { flags: {}, env: { MEMDA_REPO_URL: REPO }, destDir: dest }),
    (e) => e.message === NO_IDENTITY_MESSAGE,
  );
  assert.deepEqual(fs.readdirSync(base), [], 'nothing at all was written');
  assert.deepEqual(src.DOWNLOAD_HOSTS, ['github.com', 'codeload.github.com', 'objects.githubusercontent.com']);
});

test('a baked identity is the default target; an explicit one must be complete', async (t) => {
  const base = tmpDir(t);
  const file = path.join(base, 'release-identity.json');
  fs.writeFileSync(file, JSON.stringify({ tag: 'v9.9.9', commit: COMMIT.toUpperCase(), tarballSha256: GOOD_SHA.toUpperCase(), repoUrl: REPO }));

  const baked = resolveIdentity({ flags: {}, env: {}, fs, file });
  assert.deepEqual({ tag: baked.tag, commit: baked.commit, tarballSha256: baked.tarballSha256, repoUrl: baked.repoUrl },
    { tag: 'v9.9.9', commit: COMMIT, tarballSha256: GOOD_SHA, repoUrl: REPO });
  assert.equal(baked.source, 'baked');

  // --repo / MEMDA_REPO_URL override the recorded URL; the digest fields do not move.
  assert.equal(resolveIdentity({ flags: { repo: 'https://github.com/other/repo' }, env: {}, fs, file }).repoUrl, 'https://github.com/other/repo');
  assert.equal(resolveIdentity({ flags: {}, env: { MEMDA_REPO_URL: 'https://github.com/env/repo' }, fs, file }).repoUrl, 'https://github.com/env/repo');

  // An explicit identity wins, and half of one is refused.
  const explicit = resolveIdentity({ flags: { ref: 'v1.0.0', commit: COMMIT, sha256: GOOD_SHA, repo: REPO }, env: {}, fs, file });
  assert.deepEqual({ tag: explicit.tag, commit: explicit.commit, source: explicit.source }, { tag: 'v1.0.0', commit: COMMIT, source: 'explicit' });
  // An explicit identity never borrows the baked digest: it names one release, whole.
  assert.equal(resolveIdentity({ flags: { ref: 'v1.0.0', commit: COMMIT, repo: REPO }, env: {}, fs, file }).tarballSha256, null);
  for (const flags of [{ ref: 'v1.0.0' }, { commit: COMMIT }, { sha256: GOOD_SHA }, { ref: 'v1.0.0', sha256: GOOD_SHA }]) {
    assert.throws(() => resolveIdentity({ flags, env: {}, fs, file }), (e) => e.message.startsWith('an explicit release identity must be complete'), JSON.stringify(flags));
  }
  for (const flags of [{ ref: '../evil', commit: COMMIT }, { ref: 'v1.0.0', commit: 'nothex' }]) {
    assert.throws(() => resolveIdentity({ flags, env: {}, fs, file }), (e) => e.message.startsWith(PARTIAL_IDENTITY_MESSAGE), JSON.stringify(flags));
  }
  assert.throws(() => resolveIdentity({ flags: { ref: 'v1.0.0', commit: COMMIT, sha256: 'short' }, env: {}, fs, file }), /--sha256 must be the 64-hex/);
  // Unbaked file + no explicit identity is the documented refusal.
  const unbaked = path.join(base, 'unbaked.json');
  fs.writeFileSync(unbaked, JSON.stringify({ tag: null, commit: null, tarballSha256: null, repoUrl: null }));
  assert.throws(() => resolveIdentity({ flags: {}, env: {}, fs, file: unbaked }), (e) => e.message === NO_IDENTITY_MESSAGE);
});

// --- the git path ------------------------------------------------------------------------------

test('the git path clones the tag and verifies HEAD; a different commit deletes the clone and refuses', async (t) => {
  const base = tmpDir(t);
  const good = path.join(base, 'good');
  const { deps } = fakeDeps();
  const result = await src.acquireSource(deps, { flags: {}, env: {}, destDir: good, identity: identity() });
  assert.equal(result.method, 'git');
  assert.equal(result.ref, TEST_TAG);
  assert.equal(result.commit, COMMIT);
  assert.ok(fs.existsSync(path.join(good, 'package.json')));

  const bad = path.join(base, 'bad');
  const wrong = fakeDeps({ gitHead: 'b'.repeat(40) });
  await assert.rejects(
    src.acquireSource(wrong.deps, { flags: {}, env: {}, destDir: bad, identity: identity() }),
    /not the expected/,
  );
  assert.equal(fs.existsSync(bad), false, 'the wrong-revision clone was removed');

  const failed = path.join(base, 'failed');
  const noClone = fakeDeps({ runLive: () => ({ status: 128 }) });
  await assert.rejects(src.acquireSource(noClone.deps, { flags: {}, env: {}, destDir: failed, identity: identity() }), /git clone of .* failed/);
  assert.equal(fs.existsSync(failed), false);
});

test('the git path passes --branch <tag> and --depth 1 to the clone', async (t) => {
  const base = tmpDir(t);
  const { deps, calls } = fakeDeps();
  await src.acquireSource(deps, { flags: {}, env: {}, destDir: path.join(base, 'src'), identity: identity() });
  assert.deepEqual(calls.runLive[0], ['git', 'clone', '--branch', TEST_TAG, '--depth', '1', REPO, path.join(base, 'src')]);
  assert.deepEqual(calls.run.find((c) => c.includes('rev-parse')), ['git', '-C', path.join(base, 'src'), 'rev-parse', 'HEAD']);
});

// --- the tarball path: hosts, digest, members ---------------------------------------------------

test('the tarball path extracts a verified archive, keeping --strip-components=1 semantics', async (t) => {
  const { routes, sha } = okRoute();
  const base = tmpDir(t);
  const dest = path.join(base, 'source');
  const { deps } = tarballDeps(routes);
  const result = await src.acquireSource(deps, { flags: {}, env: {}, destDir: dest, identity: identity({ tarballSha256: sha }) });
  assert.equal(result.method, 'tarball');
  assert.equal(result.tarballSha256, sha);
  assert.equal(fs.readFileSync(path.join(dest, 'package.json'), 'utf8'), '{"name":"memda","engines":{"node":">=24.22.0"}}\n');
  assert.equal(fs.readFileSync(path.join(dest, 'app', 'keep.js'), 'utf8'), 'module.exports = 1;\n');
  assert.deepEqual(fs.readdirSync(base), ['source'], 'no staging directory or temp archive is left behind');
});

test('a sha256 mismatch refuses BEFORE anything is written', async (t) => {
  const { routes } = okRoute();
  const base = tmpDir(t);
  const dest = path.join(base, 'source');
  const { deps } = tarballDeps(routes);
  await assert.rejects(
    src.acquireSource(deps, { flags: {}, env: {}, destDir: dest, identity: identity({ tarballSha256: 'e'.repeat(64) }) }),
    /has sha256 .* not the expected/,
  );
  assert.deepEqual(fs.readdirSync(base), [], 'nothing was written next to the destination');
  assert.equal(fs.existsSync(dest), false);
});

test('a redirect to a host outside the allow-list, or to plain http, is refused', async (t) => {
  const cases = [
    { location: 'https://evil.example/memda.tar.gz', match: /refusing to download from evil\.example/ },
    { location: 'http://github.com/example/memda/archive/v1.2.3.tar.gz', match: /refusing to download over http:\/\// },
    { location: 'https://raw.githubusercontent.com/example/memda/v1.tar.gz', match: /refusing to download from raw\.githubusercontent\.com/ },
    { location: 'https://github.com:444/example/memda/archive/v1.2.3.tar.gz', match: /refusing to download from github\.com/ }, // port is not the allow-list entry
  ];
  for (const { location, match } of cases) {
    const base = tmpDir(t);
    const dest = path.join(base, 'source');
    const { deps } = tarballDeps({ [ARCHIVE_URL]: { statusCode: 302, headers: { location }, body: null } });
    await assert.rejects(src.acquireSource(deps, { flags: {}, env: {}, destDir: dest, identity: identity() }), match, location);
    assert.deepEqual(fs.readdirSync(base), [], `nothing written for ${location}`);
  }
  // A redirect chain that stays on allow-listed hosts is followed to the end.
  const base = tmpDir(t);
  const dest = path.join(base, 'source');
  const { sha, body } = okRoute();
  const second = 'https://codeload.github.com/example/memda/tar.gz/v1.2.3';
  const third = 'https://objects.githubusercontent.com/blob/abc';
  const { deps } = tarballDeps({
    [ARCHIVE_URL]: { statusCode: 302, headers: { location: second } },
    [second]: { statusCode: 301, headers: { location: third } },
    [third]: { statusCode: 200, headers: {}, body },
  });
  const result = await src.acquireSource(deps, { flags: {}, env: {}, destDir: dest, identity: identity({ tarballSha256: sha }) });
  assert.equal(result.method, 'tarball');
  assert.ok(fs.existsSync(path.join(dest, 'package.json')));
});

test('too many redirects is refused', async (t) => {
  const base = tmpDir(t);
  const dest = path.join(base, 'source');
  const hop = (n) => `https://github.com/example/memda/archive/hop${n}.tar.gz`;
  const routes = {};
  routes[ARCHIVE_URL] = { statusCode: 302, headers: { location: hop(1) }, body: null };
  for (let i = 1; i <= 8; i += 1) routes[hop(i)] = { statusCode: 302, headers: { location: hop(i + 1) }, body: null };
  const { deps } = tarballDeps(routes);
  await assert.rejects(src.acquireSource(deps, { flags: {}, env: {}, destDir: dest, identity: identity() }), /follows more than 5 redirects/);
});

test('hostile archive members are refused and nothing is extracted', async (t) => {
  const valid = releaseEntries();
  const hostile = [
    ['an absolute member', [{ name: '/etc/passwd', data: Buffer.from('x') }]],
    ['a .. segment', [{ name: 'v1.2.3/../../escape.txt', data: Buffer.from('x') }]],
    ['a leading ..', [{ name: '../escape.txt', data: Buffer.from('x') }]],
    ['a symlink to /etc', [{ name: 'v1.2.3/link', type: '2', linkname: '/etc/passwd' }]],
    ['a symlink escaping upwards', [{ name: 'v1.2.3/a/link', type: '2', linkname: '../../../etc' }]],
    ['a hardlink outside the root', [{ name: 'v1.2.3/hard', type: '1', linkname: '../../etc/passwd' }]],
    ['a device entry', [{ name: 'v1.2.3/dev', type: '3' }]],
    ['a fifo entry', [{ name: 'v1.2.3/pipe', type: '6' }]],
    ['a GNU long name that escapes', [{ name: '././@LongLink', type: 'L', data: Buffer.from('../escape.txt') }, { name: 'v1.2.3/ignored' }]],
    ['a pax path that escapes', [{ name: 'PaxHeaders/x', type: 'x', data: Buffer.from(paxRecord('path', '../escape.txt')) }, { name: 'v1.2.3/ignored' }]],
  ];
  for (const [label, entries] of hostile) {
    const base = tmpDir(t);
    const dest = path.join(base, 'source');
    const body = tarGz([...valid, ...entries]);
    const { deps } = tarballDeps({ [ARCHIVE_URL]: { statusCode: 200, headers: {}, body } });
    await assert.rejects(
      src.acquireSource(deps, { flags: {}, env: {}, destDir: dest, identity: identity({ tarballSha256: sha256Hex(body) }) }),
      /refusing the release archive/,
      label,
    );
    assert.equal(fs.existsSync(dest), false, `${label}: no destination`);
    assert.deepEqual(fs.readdirSync(base), [], `${label}: nothing outside staging was written`);
  }
});

test('long names and inside-root links extract; pax and GNU headers both count', async (t) => {
  const long = `d${'e'.repeat(120)}`;
  const entries = [
    ...releaseEntries(),
    { name: 'PaxHeaders/deep', type: 'x', data: Buffer.from(paxRecord('path', `v1.2.3/${long}/file.js`)) },
    { name: 'v1.2.3/ignored-by-pax', data: Buffer.from('deep') },
    { name: '././@LongLink', type: 'L', data: Buffer.from(`v1.2.3/${'f'.repeat(110)}.js`) },
    { name: 'v1.2.3/ignored-by-gnu', data: Buffer.from('gnu') },
    { name: 'v1.2.3/link.js', type: '2', linkname: 'app/keep.js' },
  ];
  const base = tmpDir(t);
  const dest = path.join(base, 'source');
  const body = tarGz(entries);
  const { deps } = tarballDeps({ [ARCHIVE_URL]: { statusCode: 200, headers: {}, body } });
  await src.acquireSource(deps, { flags: {}, env: {}, destDir: dest, identity: identity({ tarballSha256: sha256Hex(body) }) });
  assert.equal(fs.readFileSync(path.join(dest, long, 'file.js'), 'utf8'), 'deep');
  assert.equal(fs.readFileSync(path.join(dest, `${'f'.repeat(110)}.js`), 'utf8'), 'gnu');
  assert.equal(fs.readlinkSync(path.join(dest, 'link.js')), 'app/keep.js');
});

test('an incomplete explicit identity is refused, and so is a tarball identity with no digest', async (t) => {
  const base = tmpDir(t);
  const { deps } = tarballDeps({});
  await assert.rejects(
    src.acquireSource(deps, { flags: { ref: TEST_TAG }, env: { MEMDA_REPO_URL: REPO }, destDir: path.join(base, 'a') }),
    (e) => e.message === PARTIAL_IDENTITY_MESSAGE,
  );
  const noSha = fakeDeps();
  noSha.deps.run = () => ({ status: 127, stdout: '' });
  await assert.rejects(
    src.acquireSource(noSha.deps, { flags: { ref: TEST_TAG, commit: COMMIT }, env: { MEMDA_REPO_URL: REPO }, destDir: path.join(base, 'b') }),
    /needs the release tarball digest/,
  );
  assert.deepEqual(fs.readdirSync(base), []);
});

test('tarball URL derivation is still github-only', () => {
  assert.throws(() => src.tarballUrl('https://example.com/a/b', TEST_TAG), /no tarball URL/);
});
