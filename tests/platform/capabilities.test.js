'use strict';

// packages/shared/platform/capabilities.js.
//
// The table has one row per platform, so a value that drifts
// from it fails here. The capability parity test (tests/platform-capabilities-parity.test.js)
// checks the shape; this file checks the contents.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const capabilities = require('../../packages/shared/platform/capabilities.js');
const sessionEnv = require('../../packages/shared/platform/session-env.js');

const DARWIN = {
  service: 'launchd',
  sessionShell: 'posix',
  gracefulSignal: true,
  procCwd: true,
  resourceSampling: true,
  shellSandbox: 'seatbelt',
  commandAutoApprove: 'bash',
  keepAwake: true,
  desktopNotify: true,
  appleAutomation: true,
  keychain: true,
  mlx: true,
  fsEventsSampling: true,
  vectorSearch: true,
  devTunnelInstall: 'brew',
};

const LINUX = {
  ...DARWIN,
  service: 'systemd',
  shellSandbox: 'bwrap',
  desktopNotify: false,
  appleAutomation: false,
  keychain: false,
  mlx: false,
  fsEventsSampling: false,
  devTunnelInstall: 'script',
};

const WIN32 = {
  service: 'task-scheduler',
  sessionShell: 'powershell',
  gracefulSignal: false,
  procCwd: false,
  resourceSampling: false,
  shellSandbox: 'none',
  commandAutoApprove: 'bash-only',
  keepAwake: false,
  desktopNotify: false,
  appleAutomation: false,
  keychain: false,
  mlx: false,
  fsEventsSampling: false,
  vectorSearch: true,
  devTunnelInstall: false,
};

test('platformCapabilities is the table for darwin, linux and win32', () => {
  assert.deepEqual(capabilities.platformCapabilities({ platform: 'darwin', arch: 'arm64' }), DARWIN);
  assert.deepEqual(capabilities.platformCapabilities({ platform: 'linux', arch: 'x64' }), LINUX);
  assert.deepEqual(capabilities.platformCapabilities({ platform: 'win32', arch: 'x64' }), WIN32);
});

test('the two arch-dependent cells follow the table', () => {
  assert.equal(capabilities.platformCapabilities({ platform: 'darwin', arch: 'x64' }).mlx, false);
  assert.equal(capabilities.platformCapabilities({ platform: 'darwin', arch: 'arm64' }).mlx, true);
  assert.equal(capabilities.platformCapabilities({ platform: 'win32', arch: 'arm64' }).vectorSearch, false);
  assert.equal(capabilities.platformCapabilities({ platform: 'win32', arch: 'x64' }).vectorSearch, true);
});

test('a platform the table does not name is off, never a guess', () => {
  const other = capabilities.platformCapabilities({ platform: 'freebsd', arch: 'x64' });
  assert.equal(other.service, 'none');
  assert.equal(other.shellSandbox, 'none');
  assert.equal(other.sessionShell, 'posix');
  assert.equal(other.devTunnelInstall, false);
  assert.deepEqual(Object.values(other).filter((value) => value === true), [], 'nothing is true by default');
});

test('unavailable returns the structured result and names a real capability', () => {
  assert.deepEqual(capabilities.unavailable('keepAwake', { platform: 'win32', arch: 'x64' }), {
    ok: false,
    code: 'UNAVAILABLE_ON_PLATFORM',
    feature: 'keepAwake',
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(capabilities.UNAVAILABLE_CODE, 'UNAVAILABLE_ON_PLATFORM');
  for (const feature of capabilities.CAPABILITY_KEYS) {
    const result = capabilities.unavailable(feature, { platform: 'linux' });
    assert.equal(result.ok, false);
    assert.equal(result.feature, feature);
    assert.ok(Object.hasOwn(capabilities.platformCapabilities({ platform: 'linux' }), feature), `table is missing ${feature}`);
  }
  assert.throws(() => capabilities.unavailable('nope', { platform: 'win32' }), /unknown capability: nope/);
});

// (patterns 2 and 12) — the two session
// facts the ssh-agent discovery probe needs. Both take the platform as a parameter, so every
// branch is driven here with no host present and no real launchd/systemd touched.
test('launchdSocketRoot: the fixed launchd IPC dir on darwin, null on every other platform', () => {
  assert.equal(sessionEnv.launchdSocketRoot({ platform: 'darwin' }), '/private/tmp');
  assert.equal(sessionEnv.launchdSocketRoot({ platform: 'linux' }), null);
  assert.equal(sessionEnv.launchdSocketRoot({ platform: 'win32' }), null);
  // The default is the running platform, so this host asserts its own row (the literal only on darwin).
  assert.equal(sessionEnv.launchdSocketRoot(), process.platform === 'darwin' ? '/private/tmp' : null);
});

test('managerEnvironmentProbe: launchd on darwin, systemd on linux, nothing elsewhere', () => {
  assert.deepEqual(sessionEnv.managerEnvironmentProbe({ platform: 'darwin' }),
    { program: 'launchctl', args: ['getenv', 'SSH_AUTH_SOCK'], source: 'launchctl', format: 'value' });
  assert.deepEqual(sessionEnv.managerEnvironmentProbe({ platform: 'linux' }),
    { program: 'systemctl', args: ['--user', 'show-environment'], source: 'systemctl', format: 'env' });
  assert.equal(sessionEnv.managerEnvironmentProbe({ platform: 'win32' }), null);
  assert.equal(sessionEnv.managerEnvironmentProbe({ platform: 'freebsd' }), null, 'a platform with no POSIX manager launches nothing');
});
