'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  planCliInstall,
  planSupervisor,
  planKeepAwake,
  systemdUnitPath,
  systemdUserUnitContent,
  installSystemdUserUnit,
  systemdUserUnitIsActive,
  stopSystemdUserUnit,
  systemdInhibitArgs,
  detectBinaryOnPath,
  hostRuntimeInfo,
} = require('../lib/platform-service');

let microsoftOwnerConfigApi = {};
try {
  microsoftOwnerConfigApi = require('../lib/microsoft-owner-config');
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

// ---------------------------------------------------------------------------
// 1. Install

test('hostRuntimeInfo reports the server platform and injectable Linux display state', () => {
  assert.deepEqual(hostRuntimeInfo({ platform: 'linux', env: {} }), {
    host_platform: 'linux',
    host_headless: true,
  });
  assert.deepEqual(hostRuntimeInfo({ platform: 'linux', env: { DISPLAY: ':0' } }), {
    host_platform: 'linux',
    host_headless: false,
  });
  assert.deepEqual(hostRuntimeInfo({ platform: 'darwin', env: {} }), {
    host_platform: 'darwin',
    host_headless: false,
  });
});
// ---------------------------------------------------------------------------

test('planCliInstall(devtunnel) returns the Homebrew plan on darwin', () => {
  const plan = planCliInstall('devtunnel', { platform: 'darwin' });
  assert.equal(plan.supported, true);
  assert.equal(plan.method, 'homebrew');
  assert.deepEqual(plan.command.argv, ['brew', 'install', '--cask', 'devtunnel']);
  assert.deepEqual(plan.upgrade_command.argv, ['brew', 'upgrade', '--cask', 'devtunnel']);
  assert.equal(plan.binary_path, 'devtunnel');
});

test('planCliInstall(devtunnel) returns the aka.ms script plan on linux x64/arm64', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-platform-install-'));

  for (const arch of ['x64', 'arm64']) {
    const plan = planCliInstall('devtunnel', { platform: 'linux', arch, homeDir: dir });
    assert.equal(plan.supported, true, `arch ${arch} should be supported`);
    assert.equal(plan.method, 'script');
    assert.equal(plan.command.file, 'bash');
    assert.equal(plan.command.args[0], '-c');
    assert.match(plan.command.args[1], /curl -sL https:\/\/aka\.ms\/DevTunnelCliInstall \| bash/);
    // Idempotent: re-running the same script is also the upgrade path.
    assert.deepEqual(plan.upgrade_command, plan.command);
    assert.equal(plan.binary_path, path.join(dir, 'bin', 'devtunnel'));
  }
});

test('planCliInstall(devtunnel) declines unsupported Linux architectures cleanly', () => {
  const plan = planCliInstall('devtunnel', { platform: 'linux', arch: 'ia32' });
  assert.equal(plan.supported, false);
  assert.match(plan.reason, /no published Linux build/i);
});

test('planCliInstall declines an unknown platform without throwing', () => {
  const plan = planCliInstall('devtunnel', { platform: 'win32' });
  assert.equal(plan.supported, false);
  assert.match(plan.reason, /not supported on platform "win32"/);
});

test('planCliInstall declines an unknown tool name without throwing', () => {
  const plan = planCliInstall('some-other-cli', { platform: 'darwin' });
  assert.equal(plan.supported, false);
  assert.match(plan.reason, /No install plan/);
});

// ---------------------------------------------------------------------------
// 2. Supervise
// ---------------------------------------------------------------------------

test('planSupervisor picks launchd on darwin and systemd-user on linux, declines elsewhere', () => {
  assert.deepEqual(planSupervisor({ platform: 'darwin' }), { supported: true, platform: 'darwin', method: 'launchd' });
  assert.deepEqual(planSupervisor({ platform: 'linux' }), { supported: true, platform: 'linux', method: 'systemd-user' });
  const other = planSupervisor({ platform: 'win32' });
  assert.equal(other.supported, false);
  assert.equal(other.method, 'process');
  assert.match(other.reason, /No native process supervisor/);
});

test('systemdUserUnitContent renders ExecStart, working dir, restart policy and env', () => {
  const content = systemdUserUnitContent({
    description: 'CTM managed cloudflared tunnel (ctm.example.com)',
    binary: '/usr/local/bin/cloudflared',
    args: ['tunnel', '--config', '/home/user/.memda/data/cloudflared/ctm.yml', 'run', 'ctm-tunnel'],
    workingDir: '/home/user/.memda/data',
    env: { HOME: '/home/user' },
  });
  assert.match(content, /^\[Unit\]/);
  assert.match(content, /Description=CTM managed cloudflared tunnel \(ctm\.example\.com\)/);
  assert.match(content, /ExecStart=\/usr\/local\/bin\/cloudflared tunnel --config \/home\/user\/\.memda\/data\/cloudflared\/ctm\.yml run ctm-tunnel/);
  assert.match(content, /WorkingDirectory=\/home\/user\/\.memda\/data/);
  assert.match(content, /Restart=on-failure/);
  assert.match(content, /RestartSec=5/);
  assert.match(content, /Environment=HOME=\/home\/user/);
  assert.match(content, /\[Install\]/);
  assert.match(content, /WantedBy=default\.target/);
});

// The
// generated unit carries `MemorySwapMax=0` (cgroup v2 `memory.swap.max=0`) right after `Type=simple`,
// so the server's anon pages are never swapped; `noSwap:false` is the ONLY way to omit it and exists
// for a non-server helper unit. No other memory key may appear — a new OOM-kill path is forbidden.
test('systemdUserUnitContent adds MemorySwapMax=0 after Type=simple by default, and noSwap:false omits it', () => {
  const base = {
    description: 'CTM managed process',
    binary: '/usr/local/bin/node',
    args: ['/home/user/.memda/app/server.js'],
    workingDir: '/home/user/.memda/data',
    env: { HOME: '/home/user' },
  };

  const content = systemdUserUnitContent(base);
  const lines = content.split('\n');
  const typeIx = lines.indexOf('Type=simple');
  assert.notEqual(typeIx, -1, content);
  assert.equal(lines[typeIx + 1], 'MemorySwapMax=0', 'the key sits immediately after Type=simple');
  // This is the ONLY memory limit the unit may carry.
  assert.doesNotMatch(content, /MemoryMax=|MemoryHigh=|MemoryLow=|MemoryMin=/);
  // `[Service]` is where it must land, not `[Unit]`.
  assert.ok(lines.indexOf('[Service]') < typeIx, content);

  const optedOut = systemdUserUnitContent({ ...base, noSwap: false });
  assert.doesNotMatch(optedOut, /MemorySwapMax=/);
  // Everything else is byte-for-byte the same render.
  assert.equal(optedOut, content.replace('MemorySwapMax=0\n', ''));
});

test('systemdUnitPath places the unit under ~/.config/systemd/user', () => {
  const p = systemdUnitPath('ctm-cloudflared-example', { homeDir: '/home/user' });
  assert.equal(p, path.join('/home/user', '.config', 'systemd', 'user', 'ctm-cloudflared-example.service'));
  // Accepts a name with or without the .service suffix already attached.
  const p2 = systemdUnitPath('ctm-cloudflared-example.service', { homeDir: '/home/user' });
  assert.equal(p2, p);
});

test('installSystemdUserUnit writes the unit file then runs daemon-reload and enable --now, in order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-platform-systemd-'));
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    return { stdout: '', stderr: '' };
  };

  const result = await installSystemdUserUnit('ctm-cloudflared-example', '[Unit]\nDescription=x\n', {
    homeDir: dir,
    execFile,
  });

  assert.equal(result.unit_path, path.join(dir, '.config', 'systemd', 'user', 'ctm-cloudflared-example.service'));
  assert.equal(fs.existsSync(result.unit_path), true);
  assert.equal(fs.readFileSync(result.unit_path, 'utf8'), '[Unit]\nDescription=x\n');
  assert.deepEqual(calls, [
    ['systemctl', ['--user', 'daemon-reload']],
    ['systemctl', ['--user', 'enable', '--now', 'ctm-cloudflared-example.service']],
  ]);
});

test('systemdUserUnitIsActive reads systemctl is-active, including the non-zero-exit-but-stdout case', async () => {
  const active = await systemdUserUnitIsActive('ctm-x', {
    execFile: async () => ({ stdout: 'active\n', stderr: '' }),
  });
  assert.equal(active, true);

  const inactiveViaError = await systemdUserUnitIsActive('ctm-x', {
    execFile: async () => {
      const err = new Error('exit 3');
      err.stdout = 'inactive\n';
      throw err;
    },
  });
  assert.equal(inactiveViaError, false);

  const missingUnit = await systemdUserUnitIsActive('ctm-x', {
    execFile: async () => { throw new Error('unit not found'); },
  });
  assert.equal(missingUnit, false);
});

test('stopSystemdUserUnit disables and stops the unit, and reports failure without throwing', async () => {
  const calls = [];
  const stopped = await stopSystemdUserUnit('ctm-x', {
    execFile: async (file, args) => { calls.push([file, args]); return { stdout: '', stderr: '' }; },
  });
  assert.equal(stopped, true);
  assert.deepEqual(calls, [['systemctl', ['--user', 'disable', '--now', 'ctm-x.service']]]);

  const failed = await stopSystemdUserUnit('ctm-x', {
    execFile: async () => { throw new Error('no such unit'); },
  });
  assert.equal(failed, false);
});

// ---------------------------------------------------------------------------
// 3. Keep-awake
// ---------------------------------------------------------------------------

test('planKeepAwake picks caffeinate on darwin without probing the filesystem/exec', async () => {
  const plan = await planKeepAwake({
    platform: 'darwin',
    execFile: async () => { throw new Error('should not be called on darwin'); },
  });
  assert.deepEqual(plan, { supported: true, platform: 'darwin', method: 'caffeinate', binary: 'caffeinate' });
});

test('planKeepAwake picks systemd-inhibit on linux when it is on PATH', async () => {
  const plan = await planKeepAwake({
    platform: 'linux',
    parentPid: 4242,
    // detectBinaryOnPath() probes through the injected `where` (a PATH lookup), never `which` via
    // execFile, so the fake lives there: the real host's PATH must not decide this case.
    where: (binary) => (binary === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
  });
  assert.equal(plan.supported, true);
  assert.equal(plan.method, 'systemd-inhibit');
  assert.equal(plan.binary, 'systemd-inhibit');
  assert.deepEqual(plan.args, systemdInhibitArgs({ parentPid: 4242 }));
});

test('planKeepAwake is a clean, non-error no-op on linux without systemd-inhibit (does not error-spam)', async () => {
  const plan = await planKeepAwake({
    platform: 'linux',
    where: () => null,
  });
  assert.deepEqual(plan, { supported: false, platform: 'linux', method: 'none', reason: 'server' });
});

test('planKeepAwake declines cleanly (supported:false, reason:"server") on unknown platforms', async () => {
  const plan = await planKeepAwake({ platform: 'win32' });
  assert.deepEqual(plan, { supported: false, platform: 'win32', method: 'none', reason: 'server' });
});

test('planKeepAwake honors an explicit systemdInhibitAvailable override without exec-probing', async () => {
  const plan = await planKeepAwake({
    platform: 'linux',
    systemdInhibitAvailable: false,
    execFile: async () => { throw new Error('should not probe when override is set'); },
  });
  assert.equal(plan.supported, false);
  assert.equal(plan.reason, 'server');
});

test('systemdInhibitArgs ties the inhibitor lifetime to the parent pid, mirroring caffeinate -w', () => {
  const args = systemdInhibitArgs({ parentPid: 9999 });
  assert.ok(args.includes('--mode=block'));
  assert.deepEqual(args.slice(-4), ['tail', '--pid=9999', '-f', '/dev/null']);
});

test('detectBinaryOnPath resolves true/false from the seam `where` without throwing', async () => {
  const found = await detectBinaryOnPath('systemd-inhibit', {
    where: () => '/usr/bin/systemd-inhibit',
  });
  assert.equal(found, true);

  const notFound = await detectBinaryOnPath('systemd-inhibit', {
    where: () => { throw new Error('not found'); },
  });
  assert.equal(notFound, false);
});

function ownerConfigForSecretFile(clientSecretFile) {
  return {
    accountType: 'personal',
    tenantId: '',
    clientId: '11111111-2222-4333-8444-555555555555',
    clientSecretFile,
    canonicalOrigin: 'https://owner.example',
    instanceId: 'instance-owner-1',
  };
}

test('loadMicrosoftOwnerConfig reads a private secret file, closes its descriptor, and hides the secret and fingerprint', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ms-owner-secret-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const secretPath = path.join(directory, 'client-secret');
  const secret = 'test-client-secret-never-returned';
  fs.writeFileSync(secretPath, `${secret}\n`, { mode: 0o600 });
  fs.chmodSync(secretPath, 0o600);
  const closed = [];
  const openFlags = [];
  const handles = [];
  const fileCalls = { lstat: 0, open: 0, stat: 0, read: 0, close: 0 };
  const fixturePromises = {
    async lstat(...args) { fileCalls.lstat += 1; return fs.promises.lstat(...args); },
    async open(filename, flags) {
      fileCalls.open += 1;
      openFlags.push(flags);
      const handle = await fs.promises.open(filename, flags);
      const tracked = {
        get fd() { return handle.fd; },
        async stat(...args) { fileCalls.stat += 1; return handle.stat(...args); },
        async read(...args) { fileCalls.read += 1; return handle.read(...args); },
        async close(...args) {
          fileCalls.close += 1;
          closed.push(handle.fd);
          return handle.close(...args);
        },
      };
      handles.push(tracked);
      return tracked;
    },
  };
  const fixtureFs = { constants: fs.constants, promises: fixturePromises };
  const first = await microsoftOwnerConfigApi.loadMicrosoftOwnerConfig(ownerConfigForSecretFile(secretPath), {
    fs: fixtureFs,
    uid: process.getuid(),
  });
  const second = await microsoftOwnerConfigApi.loadMicrosoftOwnerConfig(ownerConfigForSecretFile(secretPath), {
    fs: fixtureFs,
    uid: process.getuid(),
  });

  assert.equal(first.ok, true);
  assert.equal(first.config.clientSecret, secret);
  assert.equal(Object.keys(first.config).includes('clientSecret'), false);
  assert.equal(Object.getOwnPropertyDescriptor(first.config, 'fingerprint').enumerable, false);
  assert.equal(first.config.fingerprint, second.config.fingerprint);
  assert.equal(closed.length, 2);
  assert.equal(fileCalls.lstat, 2);
  assert.equal(fileCalls.open, 2);
  assert.equal(fileCalls.stat, 2);
  assert.ok(fileCalls.read >= 2);
  assert.equal(fileCalls.close, 2);
  assert.equal(handles[0].fd, -1);
  if (fs.constants.O_NOFOLLOW !== undefined) {
    assert.equal(openFlags.every((flags) => (flags & fs.constants.O_NOFOLLOW) !== 0), true);
  }
  assert.throws(() => fs.fstatSync(closed[0]), { code: 'EBADF' });
  for (const publicValue of [JSON.stringify(first), JSON.stringify(first.config)]) {
    assert.equal(publicValue.includes(secret), false);
    assert.equal(publicValue.includes(secretPath), false);
    assert.equal(publicValue.includes(first.config.fingerprint), false);
  }

  fs.writeFileSync(secretPath, 'replacement-secret\n', { mode: 0o600 });
  fs.chmodSync(secretPath, 0o600);
  const changedCredential = await microsoftOwnerConfigApi.loadMicrosoftOwnerConfig(ownerConfigForSecretFile(secretPath), { uid: process.getuid() });
  assert.equal(changedCredential.ok, true);
  assert.notEqual(changedCredential.config.fingerprint, first.config.fingerprint);
  const changedPolicy = await microsoftOwnerConfigApi.loadMicrosoftOwnerConfig({
    ...ownerConfigForSecretFile(secretPath),
    transactionTtlMs: 300000,
  }, { uid: process.getuid() });
  assert.notEqual(changedPolicy.config.fingerprint, changedCredential.config.fingerprint);
});

test('loadMicrosoftOwnerConfig rejects unsafe secret files without leaking path or contents', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ms-owner-unsafe-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const privatePath = path.join(directory, 'private-secret');
  const emptyPath = path.join(directory, 'empty-secret');
  const publicPath = path.join(directory, 'public-secret');
  const largePath = path.join(directory, 'large-secret');
  const whitespacePath = path.join(directory, 'whitespace-secret');
  const missingPath = path.join(directory, 'missing-secret');
  const linkPath = path.join(directory, 'linked-secret');
  const secret = 'fixture-secret-content';
  fs.writeFileSync(privatePath, `${secret}\n`, { mode: 0o600 });
  fs.chmodSync(privatePath, 0o600);
  fs.writeFileSync(emptyPath, '', { mode: 0o600 });
  fs.chmodSync(emptyPath, 0o600);
  fs.writeFileSync(publicPath, `${secret}\n`, { mode: 0o644 });
  fs.chmodSync(publicPath, 0o644);
  fs.writeFileSync(largePath, 'x'.repeat(8193), { mode: 0o600 });
  fs.chmodSync(largePath, 0o600);
  fs.writeFileSync(whitespacePath, ' \n\t', { mode: 0o600 });
  fs.chmodSync(whitespacePath, 0o600);
  fs.symlinkSync(privatePath, linkPath);

  const cases = [
    ['empty', emptyPath, process.getuid(), {}],
    ['group/world readable', publicPath, process.getuid(), {}],
    ['wrong owner', privatePath, process.getuid() + 1, {}],
    ['oversized', largePath, process.getuid(), {}],
    ['whitespace-only credential', whitespacePath, process.getuid(), {}],
    ['missing', missingPath, process.getuid(), {}],
    ['symlink', linkPath, process.getuid(), {}],
    ['transaction lifetime over one hour', privatePath, process.getuid(), { transactionTtlMs: 3600001 }],
    ['session lifetime over 365 days', privatePath, process.getuid(), { sessionAbsoluteMs: 31536000001 }],
  ];
  for (const [name, filename, uid, overrides] of cases) {
    const decision = await microsoftOwnerConfigApi.loadMicrosoftOwnerConfig({
      ...ownerConfigForSecretFile(filename),
      ...overrides,
    }, { uid });
    assert.equal(decision.ok, false, `${name} should be unavailable`);
    assert.equal(decision.code, 'owner_auth_unavailable', `${name} should have a sanitized status`);
    assert.equal(JSON.stringify(decision).includes(directory), false, `${name} must not disclose its path`);
    assert.equal(JSON.stringify(decision).includes(secret), false, `${name} must not disclose file data`);
  }
});
