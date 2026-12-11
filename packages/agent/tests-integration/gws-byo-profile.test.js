'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Fixture OAuth client secrets, assembled at runtime so no test file carries a
// secret-shaped literal (same convention as packages/shared/tests/gemini-cli-oauth.test.js).
const EXISTING_CLIENT_SECRET = 'existing' + '-secret';
const MANAGED_CLIENT_SECRET = 'managed' + '-secret';

function withSetup(fn) {
  return async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-byo-'));
    const previous = process.env.HOME;
    process.env.HOME = home;
    const modulePath = require.resolve('../skills/_bundled/gws-workspace/setup');
    delete require.cache[modulePath];
    try {
      await fn(require(modulePath), home);
    } finally {
      process.env.HOME = previous;
      delete require.cache[modulePath];
      fs.rmSync(home, { recursive: true, force: true });
    }
  };
}

test('pasted OAuth client creates a private user profile without exposing the secret', withSetup((setup, home) => {
  const raw = JSON.stringify({ installed: {
    client_id: '123456789012-example.apps.googleusercontent.com',
    client_secret: 'never-' + 'return-this',
    project_id: 'example-project',
  } });
  const profile = setup.saveGwsClientProfile({
    label: 'Example work',
    clientSecretJson: raw,
    suggestedDomains: ['Example.com'],
  });
  const dir = path.join(home, '.memda', 'gws-clients', 'example-work');
  const file = path.join(dir, 'client_secret.json');

  assert.equal(profile.configDir, dir);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(profile.suggestedDomains, ['example.com']);
  assert.doesNotMatch(JSON.stringify(profile), /never-return-this/);
  assert.doesNotMatch(JSON.stringify(setup.getGwsProfiles()), /never-return-this/);
}));

test('pasted OAuth client rejects invalid JSON and invalid client shape exactly', withSetup((setup) => {
  for (const value of ['not-json', JSON.stringify({ installed: { client_id: 'missing-secret' } })]) {
    assert.throws(
      () => setup.saveGwsClientProfile({ clientSecretJson: value }),
      { message: 'not a Google OAuth client file (expected installed/web client_id+client_secret)' },
    );
  }
}));

test('existing configDir profile mode remains supported', withSetup((setup, home) => {
  const configDir = path.join(home, 'existing-config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'client_secret.json'), JSON.stringify({
    web: { client_id: 'existing-id', client_secret: EXISTING_CLIENT_SECRET },
  }));
  const profile = setup.saveGwsProfile({ label: 'Existing', configDir, keyringBackend: 'file' });
  assert.equal(profile.configDir, configDir);
  assert.equal(profile.keyringBackend, 'file');
}));

test('account credentials under a BYO profile bind email to that profile in the routing map', withSetup((setup) => {
  const profile = setup.saveGwsClientProfile({
    label: 'Managed client',
    clientSecretJson: JSON.stringify({ installed: {
      client_id: 'managed-id.apps.googleusercontent.com',
      client_secret: MANAGED_CLIENT_SECRET,
    } }),
  });
  const accountsDir = path.join(profile.configDir, 'accounts');
  fs.mkdirSync(accountsDir, { recursive: true });
  fs.writeFileSync(path.join(accountsDir, 'user@example.test.json'), JSON.stringify({
    access_token: 'token',
    refresh_token: 'refresh',
    client_id: 'managed-id.apps.googleusercontent.com',
    client_secret: MANAGED_CLIENT_SECRET,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    _account: 'user@example.test',
  }));
  const map = setup.buildAccountRoutingMap();
  assert.equal(map.accounts['user@example.test'].profileId, profile.id);
  assert.equal(map.accounts['user@example.test'].configDir, profile.configDir);
}));
