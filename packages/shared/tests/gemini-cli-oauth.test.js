'use strict';

// The resolver's three branches, and the call-site wiring that depends on them. Every case
// injects its own overlay object, PATH and home: the test never reads the real owner overlay
// (packages/shared/gemini-cli-oauth-client.owner.json) and never touches the real home directory, so it
// reaches the same verdict in tools, in the oss export, and on a host that happens to have a
// gemini CLI installed.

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

function fakeCliInstall(root, body) {
  const bundle = path.join(root, 'lib', 'node_modules', '@google', 'gemini-cli', 'bundle');
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(bundle, 'chunk-1.js'), body);
}

// An env with no PATH and no override: the only client such an env can resolve is the injected
// overlay, so a case that expects the CLI branch has to supply one itself.
function inertEnv(extra = {}) {
  return { PATH: '', ...extra };
}

test('branch 1: the owner overlay wins when it is present', () => {
  const r = oauth.resolveGeminiCliOAuthClient({
    overlay: { clientId: FAKE_ID, clientSecret: FAKE_SECRET },
    env: inertEnv(),
    home: path.join(os.tmpdir(), 'no-such-home'),
    noCache: true,
  });
  assert.equal(r.clientId, FAKE_ID);
  assert.equal(r.clientSecret, FAKE_SECRET);
  assert.equal(r.source, 'owner-overlay');
});

test('branch 2: with no overlay, an installed Gemini CLI bundle is parsed and never executed', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-oauth-'));
  try {
    const marker = path.join(tmp, 'executed');
    fakeCliInstall(tmp, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x');\nconst OAUTH_CLIENT_ID = "${FAKE_ID}";\nconst OAUTH_CLIENT_SECRET = "${FAKE_SECRET}";\n`);
    const r = oauth.resolveGeminiCliOAuthClient({
      overlay: null, env: inertEnv({ npm_config_prefix: tmp }), home: path.join(tmp, 'home'), noCache: true,
    });
    assert.equal(r.clientId, FAKE_ID);
    assert.equal(r.clientSecret, FAKE_SECRET);
    assert.equal(r.source, 'gemini-cli');
    assert.equal(fs.existsSync(marker), false, 'the bundle is read, never run');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('branch 3: with neither an overlay nor a CLI, UNAVAILABLE_MESSAGE says what to do', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-oauth-'));
  try {
    assert.throws(
      () => oauth.resolveGeminiCliOAuthClient({ overlay: null, env: inertEnv(), home: tmp, noCache: true }),
      (error) => {
        assert.equal(error.message, oauth.UNAVAILABLE_MESSAGE);
        assert.match(error.message, /Gemini CLI OAuth refresh unavailable: install Gemini CLI .*GEMINI_OAUTH_CLIENT_ID/);
        return true;
      },
    );
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('an explicit env override still resolves, ahead of the installed CLI', () => {
  const r = oauth.resolveGeminiCliOAuthClient({
    overlay: null, env: inertEnv({ GEMINI_OAUTH_CLIENT_ID: 'id-x', GEMINI_OAUTH_CLIENT_SECRET: 'sec-x' }),
    home: path.join(os.tmpdir(), 'no-such-home'), noCache: true,
  });
  assert.deepEqual(r, { clientId: 'id-x', clientSecret: 'sec-x', source: 'env' });
});

// One write of the published pair used to sit in each call site. They now resolve through this
// module AT THE POINT OF USE, so the paths are asserted to name the resolver and to carry no
// client literal of their own -- the export check the private-data scan cannot make (it reads
// values, not wiring). Repository-root paths, so the export's path-literal pass rewrites them for
// the layout it writes.
const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const CALL_SITES = [
  'packages/agent/llm/google.js',
  'packages/agent/embeddings.js',
  'packages/ctm/lib/api/setup-wizard-handlers.js',
];

test('every call site resolves through this module and carries no client literal', () => {
  for (const rel of CALL_SITES) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(src, /require\([^)]*gemini-cli-oauth'\)/, `${rel} resolves the client through the resolver`);
    assert.match(src, /resolveGeminiCliOAuthClient\(/, `${rel} resolves at the point of use`);
    assert.doesNotMatch(src, /GOCSPX-/, `${rel} carries no client secret`);
  }
});
