'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { saveGwsProfileRequest } = require('../lib/gws-profile-request');

// Fixture OAuth client secret, assembled at runtime so this file carries no
// secret-shaped literal (same convention as packages/shared/tests/gemini-cli-oauth.test.js).
const ENDPOINT_CLIENT_SECRET = 'endpoint' + '-secret';

function withSetup(fn) {
  return async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-api-profile-'));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const modulePath = require.resolve('../skills/_bundled/gws-workspace/setup');
    delete require.cache[modulePath];
    try {
      await fn(require(modulePath), home);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      delete require.cache[modulePath];
      fs.rmSync(home, { recursive: true, force: true });
    }
  };
}

test('profile API contract accepts pasted JSON and never echoes client_secret', withSetup((setup) => {
  const response = saveGwsProfileRequest(setup, {
    label: 'Team client',
    clientSecretJson: JSON.stringify({ web: {
      client_id: 'team-id.apps.googleusercontent.com',
      client_secret: ENDPOINT_CLIENT_SECRET,
    } }),
    suggestedDomains: ['TEAM.EXAMPLE'],
  });
  assert.equal(response.ok, true);
  assert.deepEqual(response.profile.suggestedDomains, ['team.example']);
  assert.doesNotMatch(JSON.stringify(response), /endpoint-secret/);
}));

test('profile API contract preserves existing configDir request mode', withSetup((setup, home) => {
  const configDir = path.join(home, 'prebuilt');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'client_secret.json'), JSON.stringify({
    installed: { client_id: 'id', client_secret: 'secret' },
  }));
  const response = saveGwsProfileRequest(setup, {
    label: 'Prebuilt',
    binary: '/opt/gws',
    configDir,
    keyringBackend: 'file',
    purpose: 'Existing mode',
  });
  assert.equal(response.profile.binary, '/opt/gws');
  assert.equal(response.profile.configDir, configDir);
  assert.equal(response.profile.purpose, 'Existing mode');
}));
