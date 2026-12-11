'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROUTER = path.join(__dirname, '..', 'skills', '_bundled', 'gws-workspace', 'gws-router');
const ENV_MODULE = require.resolve('../coding/agent-shell-env');

test('coding shell resolves the router and deterministically selects the work account', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-agent-replay-'));
  const home = path.join(root, 'home');
  const data = path.join(home, '.memda', 'data');
  const memdaBin = path.join(home, '.memda', 'bin');
  const realBin = path.join(root, 'real-bin');
  const discoveryMarker = path.join(root, 'model-side-discovery');
  const previousHome = process.env.HOME;
  for (const dir of [data, memdaBin, realBin]) fs.mkdirSync(dir, { recursive: true });
  try {
    fs.copyFileSync(ROUTER, path.join(memdaBin, 'gws'));
    fs.chmodSync(path.join(memdaBin, 'gws'), 0o755);
    fs.writeFileSync(path.join(data, 'gws-account-map.json'), JSON.stringify({
      version: 1,
      default: 'personal@example.com',
      accounts: {
        'personal@example.com': { configDir: '/cfg/personal', keyringBackend: 'file' },
        'work@example.test': { configDir: '/cfg/work', keyringBackend: 'file' },
      },
    }));
    fs.writeFileSync(path.join(data, 'gws-token-cache.json'), JSON.stringify({
      'work@example.test': { token: 'WORK-TOKEN', exp: Math.floor(Date.now() / 1000) + 3600 },
    }));
    fs.writeFileSync(path.join(data, 'gws-setup-path'), path.join(root, 'discovery.js'));
    fs.writeFileSync(path.join(root, 'discovery.js'), `require('fs').writeFileSync(${JSON.stringify(discoveryMarker)}, 'called')`);
    fs.writeFileSync(path.join(realBin, 'gws'), '#!/bin/sh\nprintf "TOKEN=%s ARGS=%s\\n" "$GOOGLE_WORKSPACE_CLI_TOKEN" "$*"\n');
    fs.chmodSync(path.join(realBin, 'gws'), 0o755);
    fs.chmodSync(data, 0o500);

    process.env.HOME = home;
    delete require.cache[ENV_MODULE];
    const { buildAgentShellEnv } = require(ENV_MODULE);
    const env = buildAgentShellEnv({ HOME: home, GWS_ACCOUNT: 'work@example.test' }, {
      baseEnv: { PATH: `${realBin}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
    });
    const output = execFileSync('/bin/sh', ['-c', 'which gws; gws drive files list'], { env, encoding: 'utf8' });
    assert.ok(output.includes(`${memdaBin}/gws`));
    assert.match(output, /TOKEN=WORK-TOKEN ARGS=drive files list/);
    assert.equal(fs.existsSync(discoveryMarker), false, 'warm routing performs no model-side credential discovery');
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    delete require.cache[ENV_MODULE];
    fs.chmodSync(data, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
