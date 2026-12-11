'use strict';

// The pure boot-cause
// classifier and the never-throwing manager-facts reader. Unit tier -- no child process, no server.
// classifyBootCause (planned / manager_restart / crash / first_start / unknown) and
// readManagerFacts (returns within its timeout for a hung exec and never throws/rejects).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  classifyBootCause,
  classifyPrevExit,
  normalizeRestartAction,
  readManagerFacts,
  logCtmBootLine,
  readRestartLedgerEntries,
  RESTART_ACTIONS,
} = require('../lib/restart-ledger');
const { waitFor } = require('../../../tools/wait-for');

test('a clean-shutdown marker makes the boot `planned` and names its restart + requester', () => {
  const out = classifyBootCause({
    marker: { restartId: 'restart-abc', request: { requester: { source: 'ui', clientId: 'c1' } } },
    prevBoot: { invocationId: 'old-run', pid: 4242 },
    manager: { platform: 'linux', invocationId: 'new-run' },
  });
  assert.equal(out.kind, 'planned');
  assert.equal(out.restartId, 'restart-abc');
  assert.deepEqual(out.requester, { source: 'ui', clientId: 'c1' });
});

test('no previous boot at all is `first_start`', () => {
  assert.equal(classifyBootCause({ marker: null, prevBoot: null, manager: { platform: 'linux' } }).kind, 'first_start');
});

test('no marker, a different invocation and a previous SIGTERM is `manager_restart`', () => {
  const out = classifyBootCause({
    marker: null,
    prevBoot: { invocationId: 'run-1', pid: 11 },
    manager: { platform: 'linux', invocationId: 'run-2', execMainStatus: 143 },
  });
  assert.equal(out.kind, 'manager_restart');
});

test('no marker with SIGKILL (128+9) is `crash`', () => {
  assert.equal(classifyBootCause({
    marker: null,
    prevBoot: { invocationId: 'run-1', pid: 11 },
    manager: { platform: 'linux', invocationId: 'run-2', execMainStatus: 137 },
  }).kind, 'crash');
});

test('no marker with a non-zero exit status is `crash`', () => {
  assert.equal(classifyBootCause({
    marker: null,
    prevBoot: { invocationId: 'run-1', pid: 11 },
    manager: { platform: 'linux', invocationId: 'run-2', execMainStatus: 1, result: 'exit-code' },
  }).kind, 'crash');
});

test('macOS launchd last exit code -15 is `manager_restart`, -9 is `crash`', () => {
  const base = { marker: null, prevBoot: { invocationId: '', pid: 11 } };
  assert.equal(classifyBootCause({ ...base, manager: { platform: 'darwin', pid: 12, lastExitCode: -15 } }).kind, 'manager_restart');
  assert.equal(classifyBootCause({ ...base, manager: { platform: 'darwin', pid: 12, lastExitCode: -9 } }).kind, 'crash');
});

test('the same activation id is `unknown` (nothing restarted the process)', () => {
  assert.equal(classifyBootCause({
    marker: null,
    prevBoot: { invocationId: 'same-run', pid: 11 },
    manager: { platform: 'linux', invocationId: 'same-run' },
  }).kind, 'unknown');
});

test('classifyBootCause never throws on garbage input', () => {
  for (const input of [undefined, {}, { marker: 'nope' }, { prevBoot: 7 }, { manager: 'x' }, { marker: {}, prevBoot: [], manager: 3 }]) {
    const out = classifyBootCause(input);
    assert.ok(['planned', 'manager_restart', 'crash', 'first_start', 'unknown'].includes(out.kind));
  }
});

test('classifyPrevExit normalizes Linux statuses and macOS codes', () => {
  assert.equal(classifyPrevExit({ execMainStatus: 143 }), 'sigterm');
  assert.equal(classifyPrevExit({ execMainStatus: 137 }), 'other-signal');
  assert.equal(classifyPrevExit({ execMainStatus: 2 }), 'nonzero');
  assert.equal(classifyPrevExit({ execMainStatus: 0 }), 'zero');
  assert.equal(classifyPrevExit({ lastExitCode: -15 }), 'sigterm');
  assert.equal(classifyPrevExit({ lastExitCode: -9 }), 'other-signal');
  assert.equal(classifyPrevExit({ result: 'oom-kill' }), 'crash');
  assert.equal(classifyPrevExit({}), 'unknown');
  assert.equal(classifyPrevExit(null), 'unknown');
});

test('normalizeRestartAction maps everything onto the closed set', () => {
  for (const action of RESTART_ACTIONS) assert.equal(normalizeRestartAction(action), action);
  for (const bad of ['', null, undefined, 'nope', 'RESTART-ALL', 7, {}]) assert.equal(normalizeRestartAction(bad), 'unknown');
});

test('readManagerFacts settles on its own bound when exec never returns (no wall-clock assertion)', async (t) => {
  // The injected exec NEVER settles, so the promise can only resolve through readManagerFacts' own
  // timeout race -- advancing the fake clock past it is the causal barrier that proves the bound,
  // instead of measuring wall time.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const factsPromise = readManagerFacts({ platform: 'darwin', exec: () => new Promise(() => {}), timeoutMs: 200 });
  t.mock.timers.tick(200);
  const facts = await factsPromise;
  assert.equal(facts.platform, 'darwin');
});

test('readManagerFacts never throws when exec rejects or the platform is unknown', async () => {
  assert.deepEqual(await readManagerFacts({ platform: 'darwin', exec: () => Promise.reject(new Error('boom')) }), { platform: 'darwin' });
  assert.deepEqual(await readManagerFacts({ platform: 'win32', exec: () => { throw new Error('never called'); } }), { platform: 'win32' });
});

test('readManagerFacts parses Linux systemctl facts for the unit named by cgroup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-cause-'));
  const cgroupPath = path.join(dir, 'cgroup');
  fs.writeFileSync(cgroupPath, '0::/user.slice/user-501.slice/user@501.service/app.slice/memda.service\n');
  const calls = [];
  const exec = async (file, args) => {
    calls.push([file, args]);
    return {
      code: 0,
      stdout: 'INVOCATION_ID=abc123\nNRestarts=2\nResult=success\nExecMainStatus=143\n',
      stderr: '',
    };
  };
  const facts = await readManagerFacts({ platform: 'linux', exec, cgroupPath });
  assert.equal(facts.unit, 'memda.service');
  assert.equal(facts.invocationId, 'abc123');
  assert.equal(facts.nRestarts, 2);
  assert.equal(facts.result, 'success');
  assert.equal(facts.execMainStatus, 143);
  assert.equal(calls[0][0], 'systemctl');
  assert.deepEqual(calls[0][1].slice(0, 3), ['--user', 'show', 'memda.service']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readManagerFacts prefers env.CTM_SYSTEMD_UNIT over the cgroup on Linux (a `.scope` host)', async () => {
  // A host whose cgroup is a `.scope` (systemd-run --scope, a CI runner) resolves no unit from
  // /proc/self/cgroup; the explicit CTM_SYSTEMD_UNIT names the manager instead.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-cause-env-unit-'));
  const cgroupPath = path.join(dir, 'cgroup');
  fs.writeFileSync(cgroupPath, '0::/user.slice/user-501.slice/app.slice/ctm-abc.scope\n');
  const calls = [];
  const exec = async (file, args) => {
    calls.push([file, args]);
    return { code: 0, stdout: 'INVOCATION_ID=env-run\nExecMainStatus=0\n', stderr: '' };
  };
  const facts = await readManagerFacts({
    platform: 'linux',
    env: { CTM_SYSTEMD_UNIT: 'memda.service' },
    exec,
    cgroupPath,
  });
  assert.equal(facts.unit, 'memda.service', 'the explicit unit wins over a scope cgroup');
  assert.equal(facts.invocationId, 'env-run');
  assert.deepEqual(calls[0][1].slice(0, 3), ['--user', 'show', 'memda.service']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readManagerFacts uses env.CTM_SYSTEMD_UNIT even when /proc/self/cgroup is unreadable', async () => {
  // The failure path of the cgroup read: with the explicit unit set, a missing/unreadable cgroup file
  // must not cost the manager attribution (the readFileSync throw stays swallowed).
  const calls = [];
  const exec = async (file, args) => { calls.push([file, args]); return { code: 0, stdout: 'NRestarts=0\n', stderr: '' }; };
  const facts = await readManagerFacts({
    platform: 'linux',
    env: { CTM_SYSTEMD_UNIT: 'memda.service' },
    exec,
    cgroupPath: '/nonexistent/does-not-exist-cgroup',
  });
  assert.equal(facts.unit, 'memda.service');
  assert.deepEqual(calls[0][1].slice(0, 3), ['--user', 'show', 'memda.service']);
});

test('readManagerFacts reads the unit from a `.service` cgroup when CTM_SYSTEMD_UNIT is unset', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-cause-service-'));
  const cgroupPath = path.join(dir, 'cgroup');
  fs.writeFileSync(cgroupPath, '0::/user.slice/user-501.slice/user@501.service/app.slice/memda.service\n');
  const calls = [];
  const exec = async (file, args) => { calls.push([file, args]); return { code: 0, stdout: '', stderr: '' }; };
  const facts = await readManagerFacts({ platform: 'linux', env: {}, exec, cgroupPath });
  assert.equal(facts.unit, 'memda.service');
  assert.deepEqual(calls[0][1].slice(0, 3), ['--user', 'show', 'memda.service']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readManagerFacts stays {platform:"linux"} for a `.scope` cgroup with CTM_SYSTEMD_UNIT unset', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-cause-scope-'));
  const cgroupPath = path.join(dir, 'cgroup');
  fs.writeFileSync(cgroupPath, '0::/user.slice/user-501.slice/app.slice/ctm-abc.scope\n');
  const facts = await readManagerFacts({
    platform: 'linux',
    env: {},
    exec: () => { throw new Error('never called -- no unit to query'); },
    cgroupPath,
  });
  assert.deepEqual(facts, { platform: 'linux' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readManagerFacts parses the macOS launchd last exit code', async () => {
  const facts = await readManagerFacts({
    platform: 'darwin',
    exec: async () => ({ code: 0, stdout: 'state = running\n\tpid = 9876\n\tlast exit code = -15\n', stderr: '' }),
  });
  assert.equal(facts.label, 'com.memda.server');
  assert.equal(facts.pid, 9876);
  assert.equal(facts.lastExitCode, -15);
});

test('readManagerFacts honours an injected platform/label/cgroup (the injection seam)', async () => {
  // The launchd label is an injection, not a hard-coded constant: a caller names its own.
  const darwin = await readManagerFacts({
    platform: 'darwin', label: 'com.example.ctm',
    exec: async () => ({ code: 0, stdout: 'last exit code = 0\n', stderr: '' }),
  });
  assert.equal(darwin.label, 'com.example.ctm');
  // A non-darwin platform is read as linux and never touches launchctl.
  const linux = await readManagerFacts({ platform: 'linux', exec: () => { throw new Error('never called'); }, cgroupPath: '/nonexistent' });
  assert.equal(linux.platform, 'linux');
});

test('injected manager facts force `crash` on a host with no launchd/systemd job', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-crash-'));
  const ledgerPath = path.join(dir, 'restart-ledger.jsonl');
  const identityPath = path.join(dir, 'boot-identity.json');
  // A PREVIOUS boot whose activation differs from this one's, and a manager read whose last exit code
  // is non-zero -> classifyPrevExit 'nonzero' -> classifyBootCause 'crash' — on THIS host, which has no
  // launchd/systemd job. The platform/env/label are all threaded through `options`.
  fs.writeFileSync(identityPath, JSON.stringify({ invocationId: 'old-run', pid: 11, at: '2026-12-05T00:00:00.000Z' }));
  const env = { CTM_RESTART_LEDGER_PATH: ledgerPath, CTM_RESTART_BOOT_IDENTITY_PATH: identityPath };
  const exec = async () => ({ code: 0, stdout: 'state = not running\n\tlast exit code = 1\n', stderr: '' });
  const originalLog = console.log;
  console.log = () => {};
  try {
    logCtmBootLine({ build: 'test-build', nodeVersion: 'v0.0.0', options: { env, platform: 'darwin', exec } });
  } finally {
    console.log = originalLog;
  }
  // The boot row is written fire-and-forget; poll for it (the default hang guard, never a shorter
  // deadline).
  await waitFor(() => readRestartLedgerEntries({ filePath: ledgerPath }).some((r) => r.method === 'boot'), { label: 'boot row' });
  const boot = readRestartLedgerEntries({ filePath: ledgerPath }).find((r) => r.method === 'boot');
  assert.equal(boot.startedBecause.kind, 'crash', `injected manager facts force crash, got ${JSON.stringify(boot.startedBecause)}`);
  fs.rmSync(dir, { recursive: true, force: true });
});
