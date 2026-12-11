'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const src = require('../lib/source');
const { fakeDeps, tmpDir } = require('./helpers');

test('an unset repository URL is a clear error naming MEMDA_REPO_URL', () => {
  assert.throws(() => src.resolveRepoUrl({ flags: {}, env: {} }), /MEMDA_REPO_URL/);
  assert.equal(src.resolveRepoUrl({ flags: {}, env: { MEMDA_REPO_URL: 'u' } }), 'u');
  assert.equal(src.resolveRepoUrl({ flags: { repo: 'f' }, env: { MEMDA_REPO_URL: 'u' } }), 'f');
  assert.equal(src.DEFAULT_REPO_URL, '', 'placeholder until the public URL is decided');
});

test('tarball URLs are derived for github.com only', () => {
  assert.equal(src.tarballUrl('https://github.com/a/b.git', 'v1.0'), 'https://github.com/a/b/archive/v1.0.tar.gz');
  assert.equal(src.tarballUrl('git@github.com:a/b', 'main'), 'https://github.com/a/b/archive/main.tar.gz');
  assert.throws(() => src.tarballUrl('https://example.com/a/b', 'main'), /no tarball URL/);
});

// The tarball path (download allow-list, sha256, member checks, --strip-components=1 semantics) is
// covered by tests/source-integrity.test.js since it replaced the shell `tar` extraction.

test('--source copies tracked files only, and never node_modules, .git or internal', async (t) => {
  const base = tmpDir(t);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, 'internal'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'node_modules/x'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'packages/a'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), '{}');
  fs.writeFileSync(path.join(repo, 'packages/a/index.js'), 'tracked');
  fs.writeFileSync(path.join(repo, 'internal/secret.md'), 's');
  fs.writeFileSync(path.join(repo, 'node_modules/x/i.js'), 'n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(repo, 'ignored.txt'), 'i');
  const git = (...a) => childProcess.execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
  git('init', '-q'); git('add', 'package.json', 'packages', 'internal', '.gitignore');
  fs.writeFileSync(path.join(repo, 'untracked.js'), 'u');
  fs.writeFileSync(path.join(repo, 'packages/a/gone.js'), 'g');
  git('add', 'packages/a/gone.js');
  fs.rmSync(path.join(repo, 'packages/a/gone.js'));

  const dest = path.join(base, 'out');
  const real = (c, a) => { const r = childProcess.spawnSync(c, a, { encoding: 'utf8' }); return { status: r.status, stdout: r.stdout }; };
  const r = await src.acquireSource({ run: real }, { flags: { source: repo }, env: {}, destDir: dest });
  assert.equal(r.method, 'local');
  const have = (p) => fs.existsSync(path.join(dest, p));
  assert.ok(have('package.json') && have('packages/a/index.js'), 'tracked files are copied');
  assert.ok(!have('untracked.js'), 'an untracked file is NOT copied');
  assert.ok(!have('internal') && !have('node_modules') && !have('ignored.txt') && !have('packages/a/gone.js'));
});

test('--source rejects a directory that is not a checkout', async (t) => {
  const base = tmpDir(t);
  await assert.rejects(src.acquireSource(fakeDeps().deps, { flags: { source: base }, env: {}, destDir: path.join(base, 'o') }), /not a checkout/);
});

// `downloadArchive` hands its single
// `deps.get` an options bag; the CLI's `get` is the only production wiring, so the two halves are
// proven here — with `https.get` replaced by a fake, so nothing is dialed.
test('the production HTTPS get forwards the options bag, and downloadArchive hands it the per-agent escape while a proxy is active', async (t) => {
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  const { realDeps } = require('../bin/create-memda');
  const PROXY_KEYS = ['NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'];
  const saved = {};
  for (const key of PROXY_KEYS) saved[key] = process.env[key];
  const realGet = https.get;
  const seen = [];
  https.get = (url, options, callback) => {
    seen.push({ url, options });
    const req = new EventEmitter();
    setImmediate(() => {
      // The shape the CLI's `get` expects of `https.get`'s callback: a stream that also carries the
      // status line (the CLI resolves `{ statusCode, headers, body: res }` from it).
      const res = Readable.from(['tarball']);
      res.statusCode = 200;
      res.statusMessage = 'OK';
      res.headers = {};
      callback(res);
    });
    return req;
  };
  try {
    const deps = realDeps({});
    const dest = path.join(tmpDir(t), 'archive.tgz');
    const url = 'https://github.com/a/b/archive/v1.0.tar.gz';

    // No active proxy: the pre-change dial, byte for byte — the UA header and no `agent` key at all.
    // The UA value itself is asserted by identity against the second dial, never re-spelled here (the
    // CLI's own name is a project directory name to layout-literal-lint).
    await src.downloadArchive(deps, { url, dest });
    const userAgent = seen[0].options.headers['user-agent'];
    assert.ok(userAgent && typeof userAgent === 'string', 'the UA header is still sent');
    assert.ok(!('agent' in seen[0].options), 'no active proxy => no agent key');

    // An active proxy: the proxy agent `downloadArchive` builds reaches `https.get` through the CLI.
    process.env.NODE_USE_ENV_PROXY = '1';
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
    await src.downloadArchive(deps, { url, dest });
    assert.ok(seen[1].options.agent instanceof https.Agent, 'the proxy agent must reach https.get');
    // The escape is the PROXY-reading agent: a live `process.env`, not `directAgent`'s `{}`.
    // This process never started with NODE_USE_ENV_PROXY, so the per-agent opt-in is what carries it.
    assert.equal(seen[1].options.agent.options.proxyEnv, process.env, 'the agent reads the live proxy env');
    assert.equal(seen[1].options.headers['user-agent'], userAgent, 'the UA header survives the spread');
  } finally {
    https.get = realGet;
    for (const key of PROXY_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
