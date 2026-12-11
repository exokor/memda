'use strict';

// The review-shell capability truth table plus the exact reviewWorkerSandbox settings shape
// Every dependency is injected so the table is host-independent: `platform`, `which`,
// `runProbe`/`access`, `readFile`, `stat`, `env` and `claudeBinary`. The REAL-deps probe is
// exercised separately by the real-deps one-liner; a unit test must never depend on whether bwrap/socat
// exist here, nor spawn anything.
//
// Reasons (the whole enum):
//   ok | flag_off | unsupported_platform | bwrap_missing | socat_missing | bwrap_userns_denied
//   | nested_userns_denied | helper_userns_open | claude_binary_missing | sandbox_exec_missing
//   | probe_timeout
//
// Linux runs the probe chain: step 1 is ONE bwrap through bwrapPath; step 2 -- which runs ONLY when
// step 1 passed AND a Claude binary resolved -- is Claude's REAL helper chain (outer bwrap mirrors
// the Claude 2.1.332 helper chain; the inner process is the Claude binary with ARGV0=apply-seccomp). Exit 0
// means the helper ran and a nested user namespace is refused; exits 3/4 mean it left user
// namespaces open (helper_userns_open), and any other non-zero is nested_userns_denied.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  probeReviewShellCapability,
  peekReviewShellCapability,
  reviewWorkerSandbox,
  REVIEW_SHELL_PROBE_TTL_MS,
  REVIEW_SHELL_BWRAP_ARGS,
  REVIEW_SHELL_HELPER_BWRAP_ARGS,
  REVIEW_SHELL_HELPER_ASSERT,
  REVIEW_SHELL_FIXIT,
  CLAUDE_SANDBOX_LAUNCHER_DEFAULT,
  APPARMOR_USERNS_SYSCTL_PATH,
  APPARMOR_UNCONFINED_SYSCTL_PATH,
  CLAUDE_SANDBOX_PROFILE_NAMES,
  _resetReviewShellProbeCache,
  _setReviewShellProbeRealDepsForTest,
} = require('../lib/session-create/worker-launch-sandbox');

const LAUNCHER = CLAUDE_SANDBOX_LAUNCHER_DEFAULT; // '/usr/local/libexec/ctm-claude-sandbox/bin/bwrap'
const CLAUDE = '/usr/local/share/claude/versions/2.1.332'; // any resolved claude path
const PATH_BWRAP = '/usr/bin/bwrap';

function enoent() {
  return Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
}

// A fully-injected linux host. Defaults: the restriction is ON, the launcher is installed and
// valid, a Claude binary resolved, and every probe step exits 0 (=> ok). `files` maps a proc path
// to its contents (anything absent reads ENOENT); `stats` maps a path to a stat-like object, and a
// `null` entry means "this path does not exist".
function linuxDeps(overrides = {}) {
  const { files = {}, stats = {}, ...rest } = overrides;
  const fileTable = { [APPARMOR_USERNS_SYSCTL_PATH]: '1', [APPARMOR_UNCONFINED_SYSCTL_PATH]: '1', ...files };
  const statTable = {
    [LAUNCHER]: { isFile: true, uid: 0, mode: 0o755, mtimeMs: 1 },
    [CLAUDE]: { isFile: true, uid: 0, mode: 0o755, mtimeMs: 2 },
    ...stats,
  };
  return {
    platform: 'linux',
    env: {},
    which: async (bin) => (bin === 'bwrap' ? PATH_BWRAP : '/usr/bin/socat'),
    readFile: async (file) => (file in fileTable ? fileTable[file] : Promise.reject(enoent())),
    stat: async (file) => (statTable[file] == null ? Promise.reject(enoent()) : statTable[file]),
    runProbe: async () => ({ code: 0 }),
    claudeBinary: CLAUDE,
    ...rest,
  };
}

const installedBase = { bwrapPath: LAUNCHER, hostFix: 'installed', restricted: true, unconfinedOpen: false };
const notNeededBase = { bwrapPath: PATH_BWRAP, hostFix: 'not_needed', restricted: false, unconfinedOpen: false };

// ── the probe truth table ───────────────────────────────────────────────────────────────

test('linux ok — restricted host, launcher installed, both steps exit 0', async () => {
  const result = await probeReviewShellCapability(linuxDeps());
  assert.deepEqual(result, { available: true, reason: 'ok', ...installedBase });
});

test('linux ok — no restriction (sysctl absent) runs with which(bwrap) and hostFix not_needed', async () => {
  const result = await probeReviewShellCapability(linuxDeps({ files: { [APPARMOR_USERNS_SYSCTL_PATH]: '' } }));
  assert.deepEqual(result, { available: true, reason: 'ok', ...notNeededBase });
});

test('linux ok — the sysctl reading 0 is also "no restriction"', async () => {
  const result = await probeReviewShellCapability(linuxDeps({ files: { [APPARMOR_USERNS_SYSCTL_PATH]: '0' } }));
  assert.deepEqual(result, { available: true, reason: 'ok', ...notNeededBase });
});

test('linux — bwrap missing (nothing else runs)', async () => {
  const calls = [];
  const result = await probeReviewShellCapability(linuxDeps({
    which: async (bin) => (bin === 'bwrap' ? null : '/usr/bin/socat'),
    runProbe: async (...args) => { calls.push(args); return { code: 0 }; },
  }));
  assert.deepEqual(result, { available: false, reason: 'bwrap_missing' });
  assert.equal(calls.length, 0);
});

test('linux — socat missing (nothing else runs)', async () => {
  const calls = [];
  const result = await probeReviewShellCapability(linuxDeps({
    which: async (bin) => (bin === 'socat' ? null : PATH_BWRAP),
    runProbe: async (...args) => { calls.push(args); return { code: 0 }; },
  }));
  assert.deepEqual(result, { available: false, reason: 'socat_missing' });
  assert.equal(calls.length, 0);
});

test('linux — step 1 non-zero is bwrap_userns_denied (step 2 never runs)', async () => {
  const calls = [];
  const result = await probeReviewShellCapability(linuxDeps({
    runProbe: async (cmd, args) => { calls.push({ cmd, args }); return { code: 1 }; },
  }));
  assert.deepEqual(result, { available: false, reason: 'bwrap_userns_denied', ...installedBase });
  assert.equal(calls.length, 1, 'only step 1 ran');
  assert.equal(calls[0].cmd, LAUNCHER, 'step 1 runs through bwrapPath');
});

test('linux — step 1 timing out (no numeric code) is probe_timeout', async () => {
  const result = await probeReviewShellCapability(linuxDeps({ runProbe: async () => ({ code: null }) }));
  assert.deepEqual(result, { available: false, reason: 'probe_timeout', ...installedBase });
});

test('linux — a runProbe that throws with .killed is probe_timeout on step 1', async () => {
  const result = await probeReviewShellCapability(linuxDeps({
    runProbe: async () => { const error = new Error('killed'); error.killed = true; throw error; },
  }));
  assert.deepEqual(result, { available: false, reason: 'probe_timeout', ...installedBase });
});

test('linux — a runProbe that throws otherwise on step 1 is bwrap_userns_denied', async () => {
  const result = await probeReviewShellCapability(linuxDeps({ runProbe: async () => { throw new Error('spawn failed'); } }));
  assert.deepEqual(result, { available: false, reason: 'bwrap_userns_denied', ...installedBase });
});

test('linux — claude missing is claude_binary_missing (step 2 never runs)', async () => {
  const calls = [];
  const result = await probeReviewShellCapability(linuxDeps({
    claudeBinary: null,
    runProbe: async (cmd, args) => { calls.push({ cmd, args }); return { code: 0 }; },
  }));
  assert.deepEqual(result, { available: false, reason: 'claude_binary_missing', ...installedBase });
  assert.equal(calls.length, 1, 'only step 1 ran');
});

test('linux — step 2 exits 3 or 4: helper_userns_open (the helper left a userns open)', async () => {
  for (const code of [3, 4]) {
    let call = 0;
    const result = await probeReviewShellCapability(linuxDeps({
      runProbe: async () => { call += 1; return { code: call === 1 ? 0 : code }; },
    }));
    assert.equal(call, 2, `step 2 ran for code ${code}`);
    assert.deepEqual(result, { available: false, reason: 'helper_userns_open', ...installedBase });
  }
});

test('linux — step 2 any other non-zero is nested_userns_denied', async () => {
  for (const code of [1, 2, 5, 255]) {
    let call = 0;
    const result = await probeReviewShellCapability(linuxDeps({
      runProbe: async () => { call += 1; return { code: call === 1 ? 0 : code }; },
    }));
    assert.deepEqual(result, { available: false, reason: 'nested_userns_denied', ...installedBase }, `code ${code}`);
  }
});

test('linux — step 2 timing out is probe_timeout; a step 2 throw is nested_userns_denied', async () => {
  let call = 0;
  assert.deepEqual(await probeReviewShellCapability(linuxDeps({
    runProbe: async () => { call += 1; return (call === 1 ? { code: 0 } : { code: null }); },
  })), { available: false, reason: 'probe_timeout', ...installedBase });

  call = 0;
  assert.deepEqual(await probeReviewShellCapability(linuxDeps({
    runProbe: async () => { call += 1; if (call === 1) return { code: 0 }; throw new Error('spawn failed'); },
  })), { available: false, reason: 'nested_userns_denied', ...installedBase });

  const killed = Object.assign(new Error('killed'), { killed: true });
  call = 0;
  assert.deepEqual(await probeReviewShellCapability(linuxDeps({
    runProbe: async () => { call += 1; if (call === 1) return { code: 0 }; throw killed; },
  })), { available: false, reason: 'probe_timeout', ...installedBase });
});

// ── the launcher (step 3) ─────────────────────────────────────────────────────────────────────

test('launcher present and valid -> bwrapPath is the launcher, hostFix installed', async () => {
  for (const mode of [0o755, 0o700, 0o500, 0o555]) {
    const result = await probeReviewShellCapability(linuxDeps({ stats: { [LAUNCHER]: { isFile: true, uid: 0, mode, mtimeMs: 1 } } }));
    assert.equal(result.bwrapPath, LAUNCHER, `mode 0o${mode.toString(8)}`);
    assert.equal(result.hostFix, 'installed');
  }
});

test('launcher absent / world-writable / group-writable / not root-owned / not executable -> missing', async () => {
  const bad = {
    absent: undefined,
    world_writable: { isFile: true, uid: 0, mode: 0o757, mtimeMs: 1 },
    group_writable: { isFile: true, uid: 0, mode: 0o775, mtimeMs: 1 },
    not_root_owned: { isFile: true, uid: 1000, mode: 0o755, mtimeMs: 1 },
    not_executable: { isFile: true, uid: 0, mode: 0o644, mtimeMs: 1 },
  };
  for (const [name, entry] of Object.entries(bad)) {
    const stats = { [LAUNCHER]: entry ?? null };
    const calls = [];
    const result = await probeReviewShellCapability(linuxDeps({
      stats,
      runProbe: async (cmd, args) => { calls.push({ cmd, args }); return { code: 0 }; },
    }));
    assert.equal(result.hostFix, 'missing', name);
    assert.equal(result.bwrapPath, PATH_BWRAP, name);
    assert.equal(calls[0].cmd, PATH_BWRAP, `${name}: step 1 falls back to which(bwrap)`);
  }
});

test('the env override CTM_CLAUDE_SANDBOX_LAUNCHER replaces the default launcher', async () => {
  const alt = '/opt/ctm/launcher/bwrap';
  let seen = null;
  const result = await probeReviewShellCapability(linuxDeps({
    env: { CTM_CLAUDE_SANDBOX_LAUNCHER: alt },
    stats: { [alt]: { isFile: true, uid: 0, mode: 0o755, mtimeMs: 1 } },
    runProbe: async (cmd) => { seen = cmd; return { code: 0 }; },
  }));
  assert.equal(result.bwrapPath, alt);
  assert.equal(result.hostFix, 'installed');
  assert.equal(seen, alt);
});

test('the launcher is only preferred when the host is restricted', async () => {
  const result = await probeReviewShellCapability(linuxDeps({
    files: { [APPARMOR_USERNS_SYSCTL_PATH]: '1' },
  }));
  assert.equal(result.hostFix, 'installed');
  // Same valid launcher, restriction OFF: not used, hostFix not_needed.
  const unrestricted = await probeReviewShellCapability(linuxDeps({
    files: { [APPARMOR_USERNS_SYSCTL_PATH]: '' },
  }));
  assert.equal(unrestricted.hostFix, 'not_needed');
  assert.equal(unrestricted.bwrapPath, PATH_BWRAP);
});

// ── the exact argv (steps 4/6) ────────────────────────────────────────────────────────────────

test('step 1 and step 2 run the exact frozen argv, each with a 5000 ms timeout', async () => {
  const calls = [];
  const result = await probeReviewShellCapability(linuxDeps({
    runProbe: async (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { code: 0 }; },
  }));
  assert.deepEqual(result, { available: true, reason: 'ok', ...installedBase });
  assert.equal(calls.length, 2, 'both steps ran');

  assert.equal(calls[0].cmd, LAUNCHER);
  assert.deepEqual(calls[0].args, [...REVIEW_SHELL_BWRAP_ARGS]);
  assert.deepEqual(calls[0].args, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-net', '--die-with-parent', '--', 'true']);

  // Step 2: Claude's real helper chain -- the outer bwrap mirrors Claude 2.1.332's own sandbox, and
  // the inner process is the Claude binary run with ARGV0=apply-seccomp asserting the nested userns
  // is refused.
  assert.equal(calls[1].cmd, LAUNCHER, 'step 2 runs through bwrapPath (the launcher)');
  assert.deepEqual(calls[1].args, [
    ...REVIEW_SHELL_HELPER_BWRAP_ARGS, '/usr/bin/env', 'ARGV0=apply-seccomp', CLAUDE, '/bin/sh', '-c', REVIEW_SHELL_HELPER_ASSERT,
  ]);
  assert.deepEqual([...REVIEW_SHELL_HELPER_BWRAP_ARGS], [
    '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--unshare-user', '--cap-drop', 'ALL',
    '--proc', '/proc', '--unshare-net', '--die-with-parent', '--',
  ]);
  assert.match(REVIEW_SHELL_HELPER_ASSERT, /unshare -U true 2>\/dev\/null && exit 3;/);
  assert.match(REVIEW_SHELL_HELPER_ASSERT, /max_user_namespaces/);
  assert.match(REVIEW_SHELL_HELPER_ASSERT, /exit 4/);
  for (const call of calls) assert.deepEqual(call.opts, { timeoutMs: 5000 });
});

test('with a missing launcher, step 2 runs through which(bwrap)', async () => {
  const calls = [];
  await probeReviewShellCapability(linuxDeps({
    stats: { [LAUNCHER]: null },
    runProbe: async (cmd, args) => { calls.push({ cmd, args }); return { code: 0 }; },
  }));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, PATH_BWRAP);
  assert.equal(calls[1].cmd, PATH_BWRAP);
});

// ── the fixit (step 7) ────────────────────────────────────────────────────────────────────────

test('fixit appears ONLY for nested_userns_denied with hostFix missing', async () => {
  const secondExit = (code) => {
    let call = 0;
    return async () => { call += 1; return { code: call === 1 ? 0 : code }; };
  };

  // Missing launcher + nested denial: the fixit command is offered.
  const missing = await probeReviewShellCapability(linuxDeps({ stats: { [LAUNCHER]: null }, runProbe: secondExit(1) }));
  assert.equal(missing.reason, 'nested_userns_denied');
  assert.equal(missing.hostFix, 'missing');
  assert.equal(missing.fixit, REVIEW_SHELL_FIXIT);

  // Installed launcher, same nested denial: no fixit (the host fix is already there).
  const installed = await probeReviewShellCapability(linuxDeps({ runProbe: secondExit(1) }));
  assert.equal(installed.reason, 'nested_userns_denied');
  assert.equal(installed.hostFix, 'installed');
  assert.equal('fixit' in installed, false);

  // helper_userns_open never carries a fixit, even with the launcher missing.
  const open = await probeReviewShellCapability(linuxDeps({ stats: { [LAUNCHER]: null }, runProbe: secondExit(3) }));
  assert.equal(open.reason, 'helper_userns_open');
  assert.equal('fixit' in open, false);

  // Unrestricted host: nothing to install, so no fixit either.
  const unrestricted = await probeReviewShellCapability(linuxDeps({
    files: { [APPARMOR_USERNS_SYSCTL_PATH]: '' }, runProbe: secondExit(1),
  }));
  assert.equal(unrestricted.reason, 'nested_userns_denied');
  assert.equal(unrestricted.hostFix, 'not_needed');
  assert.equal('fixit' in unrestricted, false);
});

test('the fixit string is EXACTLY the host script install+verify command', () => {
  assert.equal(REVIEW_SHELL_FIXIT, 'bash tools/claude-sandbox-host.sh install && bash tools/claude-sandbox-host.sh verify');
});

// ── unconfinedOpen ───────────────────────────────────────────────────────────────────────

test('unconfinedOpen is true only when the unconfined sysctl reads 0', async () => {
  const open = await probeReviewShellCapability(linuxDeps({ files: { [APPARMOR_UNCONFINED_SYSCTL_PATH]: '0' } }));
  assert.equal(open.unconfinedOpen, true);
  const closed = await probeReviewShellCapability(linuxDeps({ files: { [APPARMOR_UNCONFINED_SYSCTL_PATH]: '1' } }));
  assert.equal(closed.unconfinedOpen, false);
  const absent = await probeReviewShellCapability(linuxDeps({ files: { [APPARMOR_UNCONFINED_SYSCTL_PATH]: '' } }));
  assert.equal(absent.unconfinedOpen, false);
});

// ── darwin / other platforms ───────────────────────────────────────────────────────────────────

test('darwin — sandbox-exec present (X_OK) is ok', async () => {
  let seenPath = null;
  const result = await probeReviewShellCapability({
    platform: 'darwin',
    env: {},
    access: async (p) => { seenPath = p; },
  });
  assert.deepEqual(result, { available: true, reason: 'ok' });
  assert.equal(seenPath, '/usr/bin/sandbox-exec');
});

test('darwin — sandbox-exec absent is sandbox_exec_missing', async () => {
  const result = await probeReviewShellCapability({
    platform: 'darwin',
    env: {},
    access: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  });
  assert.deepEqual(result, { available: false, reason: 'sandbox_exec_missing' });
});

test('any other platform is unsupported_platform', async () => {
  const result = await probeReviewShellCapability({ platform: 'win32', env: {} });
  assert.deepEqual(result, { available: false, reason: 'unsupported_platform' });
});

// ── the flag: only the literal '0' turns the shell OFF ─────────────────────────────────────────

test("flag '0' is flag_off (before any platform work)", async () => {
  let probed = false;
  const result = await probeReviewShellCapability(linuxDeps({
    env: { CTM_REVIEW_WORKER_SHELL: '0' },
    runProbe: async () => { probed = true; return { code: 0 }; },
  }));
  assert.deepEqual(result, { available: false, reason: 'flag_off' });
  assert.equal(probed, false, 'no probe runs when the flag is off');
});

test('an unset flag counts as ON', async () => {
  const result = await probeReviewShellCapability(linuxDeps({ env: {} }));
  assert.deepEqual(result, { available: true, reason: 'ok', ...installedBase });
});

test("any non-'0' flag value counts as ON", async () => {
  for (const value of ['1', 'true', 'yes', 'off', '']) {
    const result = await probeReviewShellCapability(linuxDeps({ env: { CTM_REVIEW_WORKER_SHELL: value } }));
    assert.deepEqual(result, { available: true, reason: 'ok', ...installedBase }, `flag '${value}' is ON`);
  }
});

test('an unreadable sysctl (any error) reads as unset', async () => {
  const result = await probeReviewShellCapability(linuxDeps({
    readFile: async () => { throw new Error('EACCES'); },
  }));
  assert.equal(result.restricted, false);
  assert.equal(result.hostFix, 'not_needed');
});

// ── the cache: real deps only; injected deps never share it ────────────────────────────────────

test('injected deps bypass the process cache (the probe runs each call)', async () => {
  _resetReviewShellProbeCache();
  let calls = 0;
  const deps = linuxDeps({ runProbe: async () => { calls += 1; return { code: 0 }; } });
  const first = await probeReviewShellCapability(deps);
  const second = await probeReviewShellCapability(deps);
  assert.equal(calls, 4, 'injected deps are never cached: 2 probe runs x 2 steps');
  assert.deepEqual(first, { available: true, reason: 'ok', ...installedBase });
  assert.deepEqual(second, first);
});

test('peek is null before any real-deps probe and never spawns', async () => {
  _resetReviewShellProbeCache();
  let spawned = false;
  _setReviewShellProbeRealDepsForTest({
    platform: 'linux',
    runProbe: async () => { spawned = true; throw new Error('peek must never spawn'); },
  });
  assert.equal(peekReviewShellCapability(), null);
  assert.equal(spawned, false);
  _setReviewShellProbeRealDepsForTest(null);
  _resetReviewShellProbeCache();
});

test('the real-deps cache is keyed on claude + mtime + bwrapPath (a changed mtime re-probes)', async () => {
  _resetReviewShellProbeCache();
  let mtimeMs = 1000;
  let calls = 0;
  const deps = {
    platform: 'linux',
    env: {},
    which: async (bin) => (bin === 'bwrap' ? PATH_BWRAP : '/usr/bin/socat'),
    readFile: async (file) => (file === APPARMOR_USERNS_SYSCTL_PATH ? '1' : '1'),
    stat: async (file) => (file === CLAUDE ? { isFile: true, uid: 0, mode: 0o755, mtimeMs } : { isFile: true, uid: 0, mode: 0o755 }),
    claudeBinary: CLAUDE,
    runProbe: async () => { calls += 1; return { code: 0 }; },
  };
  _setReviewShellProbeRealDepsForTest(deps);

  const first = await probeReviewShellCapability();
  assert.equal(calls, 2, 'first real-deps probe runs both steps');
  assert.equal(first.available, true);
  assert.notEqual(peekReviewShellCapability(), null, 'the real-deps probe populated the cache');

  await probeReviewShellCapability();
  assert.equal(calls, 2, 'second call is a cache hit: no new probe');

  mtimeMs = 2000; // the Claude binary moved
  await probeReviewShellCapability();
  assert.equal(calls, 4, 'changed mtime re-probes: both steps run again');

  _setReviewShellProbeRealDepsForTest(null);
  _resetReviewShellProbeCache();
});

test('the cache reset hook, TTL and profile names are exported', () => {
  assert.equal(typeof _resetReviewShellProbeCache, 'function');
  assert.equal(typeof _setReviewShellProbeRealDepsForTest, 'function');
  assert.equal(REVIEW_SHELL_PROBE_TTL_MS, 600000);
  assert.deepEqual([...CLAUDE_SANDBOX_PROFILE_NAMES], [
    'ctm-claude-sandbox-launcher', 'ctm-claude-sandbox-bwrap', 'ctm-claude-sandbox-child',
  ]);
  _resetReviewShellProbeCache();
});

// ── reviewWorkerSandbox: the exact settings shape ─────────────────────────────────────────────

test('reviewWorkerSandbox is the exact fail-closed settings block', () => {
  const paths = { cwd: '/wt', gitCommonDir: '/repo/.git', reportsDir: '/scratch/reports', tmpRoot: '/scratch/tmp' };
  const sandbox = reviewWorkerSandbox(paths);
  assert.deepEqual(sandbox, {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    filesystem: { allowWrite: ['/scratch/tmp'], denyWrite: ['/wt', '/repo/.git', '/scratch/reports'] },
    network: { allowedDomains: [] },
  });
  // No allowLocalBinding, no excludedCommands (the contract is explicit).
  assert.equal('allowLocalBinding' in sandbox, false);
  assert.equal('excludedCommands' in sandbox, false);
});

test('reviewWorkerSandbox returns a fresh object each call', () => {
  const paths = { cwd: '/wt', gitCommonDir: '/repo/.git', reportsDir: '/scratch/reports', tmpRoot: '/scratch/tmp' };
  const a = reviewWorkerSandbox(paths);
  const b = reviewWorkerSandbox(paths);
  assert.notEqual(a, b);
  assert.notEqual(a.filesystem, b.filesystem);
});

test('reviewWorkerSandbox throws TypeError for a missing, empty, relative or non-string path', () => {
  const good = { cwd: '/wt', gitCommonDir: '/repo/.git', reportsDir: '/scratch/reports', tmpRoot: '/scratch/tmp' };
  assert.throws(() => reviewWorkerSandbox(), TypeError);
  assert.throws(() => reviewWorkerSandbox({}), TypeError);
  const bad = [
    { ...good, cwd: '' },
    { ...good, cwd: 'relative/path' },
    { ...good, cwd: 42 },
    { ...good, gitCommonDir: null },
    { ...good, reportsDir: undefined },
    { ...good, tmpRoot: './tmp' },
  ];
  for (const paths of bad) {
    assert.throws(() => reviewWorkerSandbox(paths), TypeError, JSON.stringify(paths));
  }
});
