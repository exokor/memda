'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const RENDER = path.join(ROOT, 'tools', 'render-deployment-plan.js');

function render(file) {
  const result = spawnSync(process.execPath, [RENDER, '--file', file], {
    cwd: ROOT,
    env: {
      ...process.env,
      CTM_PORT: '4567',
      MEMDA_PORT: '4568',
      CTM_INSTANCE_ID: 'ctm-hosted-render-test',
      CTM_PUBLIC_ORIGIN: 'https://ctm.example.test',
      CTM_NODE_PATH: '/usr/bin/env node',
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

test('deployment-plan renderer emits safe hosted env and systemd templates', () => {
  const envFile = render('env');
  const systemd = render('systemd');
  const launch = render('launch');
  const tailscale = render('tailscale');
  const deadman = render('deadman');
  const deadmanTimer = render('deadman-timer');

  assert.match(envFile, /CTM_HOST=127\.0\.0\.1/);
  assert.doesNotMatch(envFile, /CTM_HOST=0\.0\.0\.0/);
  assert.match(envFile, /CTM_INSTANCE_ID=ctm-hosted-render-test/);
  assert.match(envFile, /CTM_DEADMAN_ENABLED=1/);
  assert.match(envFile, /CTM_DEADMAN_URL=http:\/\/127\.0\.0\.1:4567/);
  assert.match(systemd, /Type=notify/);
  assert.match(systemd, /NotifyAccess=all/);
  assert.match(systemd, /WatchdogSec=30/);
  assert.match(systemd, /ExecStart=%h\/\.memda\/releases\/current\/bin\/ctm-launch-hosted\.sh/);
  assert.match(launch, /exec \/usr\/bin\/env node packages\/ctm\/server\.js/);
  assert.match(tailscale, /tailscale serve --bg https \/ http:\/\/127\.0\.0\.1:4567/);
  assert.match(deadman, /ctm-deadman-check/);
  assert.match(deadmanTimer, /OnUnitActiveSec=5min/);
});
