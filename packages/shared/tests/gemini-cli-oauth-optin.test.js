'use strict';

// S2 (pre-public sec-harden): reading the LOCALLY INSTALLED Gemini CLI's published client pair is
// the default (a `gemini_cli` user relies on it), and MEMDA_GEMINI_CLI_OAUTH is the explicit
// opt-OUT. These cases pin the gate both ways: unset reads the installed CLI (parse, never execute);
// a falsy token disables the read entirely (the package is not located or opened) and the refusal
// names the flag. Overlay and env override are themselves explicit configuration and stay usable
// either way.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const oauth = require('../gemini-cli-oauth');

// Fake values assembled at runtime so no literal looks like a real credential.
const FAKE_ID = '123456789012-' + 'fakeclientid' + '.apps.googleusercontent.com';
const FAKE_SECRET = 'GOCSPX-' + 'fake'.repeat(8);

beforeEach(() => oauth._resetCacheForTests());

// A fake installed gemini CLI whose bundle carries the pair, at the path `npm_config_prefix` makes
// the resolver look in. Returns that bundle file's absolute path.
function fakeCliInstall(root, extra = '') {
  const bundle = path.join(root, 'lib', 'node_modules', '@google', 'gemini-cli', 'bundle');
  fs.mkdirSync(bundle, { recursive: true });
  const file = path.join(bundle, 'chunk-1.js');
  fs.writeFileSync(file, `${extra}const OAUTH_CLIENT_ID = "${FAKE_ID}";\nconst OAUTH_CLIENT_SECRET = "${FAKE_SECRET}";\n`);
  return file;
}

function inertEnv(extra = {}) {
  return { PATH: '', ...extra };
}

// Record every fs.readFileSync path taken while `fn` runs, so a test can prove the bundle was (or
// was not) opened. node:test runs a file's tests sequentially, so the patch never races a sibling.
function readPathsDuring(fn) {
  const real = fs.readFileSync;
  const reads = [];
  fs.readFileSync = (...args) => { reads.push(String(args[0])); return real(...args); };
  try {
    fn();
  } finally {
    fs.readFileSync = real;
  }
  return reads;
}

test('S2 default (flag unset): the installed Gemini CLI bundle is read, never executed', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-oauth-optout-'));
  try {
    const marker = path.join(tmp, 'executed');
    const bundleFile = fakeCliInstall(tmp, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x');\n`);
    let reads;
    let r;
    reads = readPathsDuring(() => {
      r = oauth.resolveGeminiCliOAuthClient({
        overlay: null, env: inertEnv({ npm_config_prefix: tmp }), home: path.join(tmp, 'home'), noCache: true,
      });
    });
    assert.equal(r.clientId, FAKE_ID);
    assert.equal(r.clientSecret, FAKE_SECRET);
    assert.equal(r.source, 'gemini-cli');
    assert.ok(reads.includes(bundleFile), 'the installed bundle was read');
    assert.equal(fs.existsSync(marker), false, 'the bundle is read, never run');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('S2 opt-out (flag falsy): the installed Gemini CLI is neither located nor read, and the error names the flag', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-oauth-optout-'));
  try {
    const bundleFile = fakeCliInstall(tmp);
    let error;
    const reads = readPathsDuring(() => {
      try {
        oauth.resolveGeminiCliOAuthClient({
          overlay: null, env: inertEnv({ npm_config_prefix: tmp, [oauth.OAUTH_FLAG]: 'off' }), home: path.join(tmp, 'home'), noCache: true,
        });
      } catch (e) { error = e; }
    });
    assert.ok(error, 'resolution is refused while the read is disabled');
    assert.equal(error.message, oauth.DISABLED_MESSAGE);
    assert.match(error.message, /MEMDA_GEMINI_CLI_OAUTH/, 'the error names the flag');
    assert.ok(!reads.includes(bundleFile), 'the installed bundle was never opened');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('S2 the flag is an opt-out bool flag: explicit falsy tokens disable, unset/truthy stays on', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-oauth-optout-'));
  try {
    fakeCliInstall(tmp);
    const resolve = (env) => oauth.resolveGeminiCliOAuthClient({
      overlay: null, env: inertEnv({ npm_config_prefix: tmp, ...env }), home: path.join(tmp, 'home'), noCache: true,
    });
    for (const token of ['0', 'false', 'no', 'off', ' OFF ']) {
      oauth._resetCacheForTests();
      assert.throws(
        () => resolve({ [oauth.OAUTH_FLAG]: token }),
        (e) => e.message === oauth.DISABLED_MESSAGE,
        `${oauth.OAUTH_FLAG}=${JSON.stringify(token)} disables the read`,
      );
    }
    for (const token of ['1', 'true', 'yes', 'on']) {
      oauth._resetCacheForTests();
      assert.equal(resolve({ [oauth.OAUTH_FLAG]: token }).source, 'gemini-cli', `${oauth.OAUTH_FLAG}=${token} keeps the read on`);
    }
    oauth._resetCacheForTests();
    assert.equal(resolve({}).source, 'gemini-cli', 'unset keeps the read on (the default)');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('S2 the flag does not gate explicit configuration: an owner overlay still resolves with it off', () => {
  const r = oauth.resolveGeminiCliOAuthClient({
    overlay: { clientId: FAKE_ID, clientSecret: FAKE_SECRET },
    env: inertEnv({ [oauth.OAUTH_FLAG]: '0' }),
    home: path.join(os.tmpdir(), 'no-such-home'),
    noCache: true,
  });
  assert.equal(r.source, 'owner-overlay');
});

test('S2 the flag does not gate explicit configuration: an env override still resolves with it off', () => {
  const r = oauth.resolveGeminiCliOAuthClient({
    overlay: null,
    env: inertEnv({ GEMINI_OAUTH_CLIENT_ID: 'id-x', GEMINI_OAUTH_CLIENT_SECRET: 'sec-x', [oauth.OAUTH_FLAG]: '0' }),
    home: path.join(os.tmpdir(), 'no-such-home'),
    noCache: true,
  });
  assert.deepEqual(r, { clientId: 'id-x', clientSecret: 'sec-x', source: 'env' });
});
