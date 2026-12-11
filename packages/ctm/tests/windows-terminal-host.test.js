'use strict';

// Native Windows support: the terminal host's `started` frame, the session shell / command resolution at
// launch, the provider-login tab's spawn form, the shell-rc capture, and the `windowsPty` the client
// needs to reflow a ConPTY correctly.
//
// Every win32 branch is reached from Linux by passing `platform: 'win32'` down to the seam; the
// seam's own `env`/`fs` injection points carry a fixture PATH, so nothing here runs a real
// PowerShell, cmd.exe or agent CLI.
//
// The session hosts stop and kill their terminals through the platform seam, never a raw negative pid
// or a bare `detached: true`. Every win32 branch below is reached from Linux by an injected
// `platform: 'win32'` -- no host process is spawned and no real signal is sent (the one
// `process.kill` spy never lets a call through). The two hosts are process entry points (requiring
// one would start a host), so their seam wiring is asserted over source text, exactly like the
// started-frame test above.
//
// @test-inputs: ../../shared/platform/shell.js ../workers/session-host-process.js
//   ../workers/session-host-pool-process.js ../lib/create/resolve-launch-params.js
//   ../lib/provider-login-tab.js ../server/parts/03-complete-restore.js
//   ../lib/terminal-attach-geometry.js ../lib/handed-off-pty.js ../lib/session-host-manager.js
//   ../lib/session-host-adapters.js ../server/parts/26-record-lifecycle.js ../lib/session-park.js
//
// `lib/session-create/attachment.js` also carries the ConPTY descriptor (the clean-snapshot payloads) but is not
// driven here: its one frozen function (`installAttachmentRuntime`, 221 own-lines) has no headroom to
// install a `started`-frame subscriber, and compacting or refactoring it to fit is out of scope here.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const shell = require('@memda/shared/platform/shell.js');
const { resolveCreateLaunchParams } = require('../lib/create/resolve-launch-params');
const {
  loginTabSpec, loginTabCreateMessage, loginTabArgs, loginTabLaunch, loginTabShell,
} = require('../lib/provider-login-tab');
const completeRestore = require('../server/parts/03-complete-restore');
const attachGeometry = require('../lib/terminal-attach-geometry');
const { readVirtualSource } = require('../../../tools/lib/a4-virtual');

// Resolve every seam require through Node's own resolution, never a literal
// 'packages/shared/platform/<x>' spelling: the OSS export's cross-package-require codemod rewrites a REAL
// require() of this file to `@memda/shared/platform/<x>`, which a `packages/shared/platform...` regex no
// longer matches -- but the export's SEPARATE generic path-literal rewriter, seeing the same bare
// substring sitting in a regex rather than a require() call, rewrites it to
// `packages/shared/platform/<x>` instead, a THIRD spelling matching neither tree. Same fix as
// windows-command-shell.test.js's SEAM_REQUIRE_RE and windows-control-endpoint.test.js's
// shellRequire / capabilities-seam checks.
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SHARED_DIR = projectDirs(REPO_ROOT)['shared-storage'];
const SHELL_SEAM = fs.realpathSync(path.join(REPO_ROOT, SHARED_DIR, 'platform', 'shell.js'));
const PROCESS_TREE_SEAM = fs.realpathSync(path.join(REPO_ROOT, SHARED_DIR, 'platform', 'process-tree.js'));

// Resolves a require() specifier found in product source text to the real file it targets, without
// ever calling require()/require.resolve() on a computed argument (a dynamic-require-lint site) --
// the specifier is resolved by hand against the filesystem instead. A relative specifier resolves
// against the file that contains it; a workspace specifier (`<name>/...`) resolves against the
// shared project's own directory, with `<name>` read from its package.json (never spelled 'shared'
// or '@memda/shared' here) so this matches the OSS export's cross-package-require rewrite
// (packages/shared/ -> @<scope>/shared) and the tools tree (no scope) identically. Returns null, never a
// guess, for anything else -- an unresolved specifier always fails the caller's equality check
// against the seam's own realpath.
function resolveSeamSpecifier(fromFile, spec, repoRoot, sharedDir) {
  let base;
  if (spec.startsWith('./') || spec.startsWith('../')) {
    base = path.resolve(path.dirname(fromFile), spec);
  } else {
    const sharedPkgName = JSON.parse(fs.readFileSync(path.join(repoRoot, sharedDir, 'package.json'), 'utf8')).name;
    if (spec === sharedPkgName) base = path.join(repoRoot, sharedDir);
    else if (spec.startsWith(`${sharedPkgName}/`)) base = path.join(repoRoot, sharedDir, spec.slice(sharedPkgName.length + 1));
    else return null;
  }
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
    try { return fs.realpathSync(candidate); } catch { /* try the next suffix */ }
  }
  return null;
}

function sourceRequiresSeam(source, fromAbsPath, seamAbsPath) {
  for (const m of source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const resolved = resolveSeamSpecifier(fromAbsPath, m[1], REPO_ROOT, SHARED_DIR);
    if (resolved === seamAbsPath) return true;
  }
  return false;
}

const SESSION_ID = '5e556aca-5e55-3918-1df6-15c60351befe';
const CONPTY = Object.freeze({ backend: 'conpty', buildNumber: 26100 });
const CMD_EXE = 'C:\\Windows\\System32\\cmd.exe';

// ── shared fixtures ─────────────────────────────────────────────────────────────────────────────

// A win32 PATH fixture: `claude` is a `.cmd` shim, exactly how the agent CLIs are installed there.
function win32Seam({ files = ['C:\\tools\\claude.CMD'] } = {}) {
  return {
    env: { PATH: 'C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: CMD_EXE, SystemRoot: 'C:\\Windows' },
    fs: {
      statSync: (p) => {
        if (files.some((file) => file.toLowerCase() === String(p).toLowerCase())) return { isFile: () => true };
        const error = new Error('ENOENT');
        error.code = 'ENOENT';
        throw error;
      },
    },
  };
}

// The minimal resolveCreateLaunchParams ctx other unit tests use (tests/opencode-v2-launch-shape.js),
// plus the platform + seam injection this feature reads.
function launchCtx({ msg = {}, serverConfig = {}, preparedLaunchPlan = {}, platform, seam } = {}) {
  return {
    msg,
    ws: null,
    id: SESSION_ID,
    preparedLaunchPlan,
    serverConfig,
    PORT: 3456,
    cwd: '/work',
    platform,
    seamEnv: seam?.env,
    seamFs: seam?.fs,
    codexResumeCwdGuardEnabled: false,
    nativeAgentModelArgsEnabled: true,
    nativeModelArgsTraceEnabled: false,
    codexSandboxFlagEnabled: false,
    approvalHookSandboxFlagEnabled: false,
    wsSend: () => {},
    detachOwnerMutation: () => {},
    recordCodexResumeCwdMismatch: () => {},
    withCodexResumeCd: (a) => a,
    isResumeLaunchFn: () => false,
    prependMemdaBinToSessionPath: () => {},
    executionLocalityEnv: () => ({}),
    recordSessionDiagnostic: () => {},
    isPrimaryInstance: true,
    seedTitle: undefined,
  };
}

function fakeHeadlessWorker() {
  const listeners = new Map();
  return {
    on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn); },
    off(event, fn) { const list = listeners.get(event) || []; const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); },
    postMessage(message) {
      if (!message || message.type !== 'serialize') return;
      const reply = {
        type: 'serialized', requestId: message.requestId, data: 'HELLO', cols: 80, rows: 24, scrollback: '',
      };
      for (const fn of [...(listeners.get('message') || [])]) fn(reply);
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ── the seam helper ──────────────────────────────────────────────────────────────────────

test('windowsPtyInfo is null off win32 and parses the OS build on win32', () => {
  assert.equal(shell.windowsPtyInfo({ platform: 'linux' }), null);
  assert.equal(shell.windowsPtyInfo({ platform: 'darwin' }), null);
  assert.deepEqual(shell.windowsPtyInfo({ platform: 'win32', release: '10.0.26100' }), CONPTY);
  assert.equal(shell.windowsPtyInfo({ platform: 'win32', release: '10.0.26100' }).buildNumber, 26100);
});

test('windowsPtyMetadata spreads one key on win32 and nothing at all elsewhere', () => {
  assert.deepEqual(shell.windowsPtyMetadata({ platform: 'linux' }), {});
  assert.deepEqual(shell.windowsPtyMetadata({ platform: 'darwin' }), {});
  assert.deepEqual(shell.windowsPtyMetadata({ platform: 'win32', release: '10.0.26100' }), { windowsPty: CONPTY });
  // The whole point of the shape: `JSON.stringify` of an absent field emits no key, never null.
  assert.equal(JSON.stringify({ type: 'started', ...shell.windowsPtyMetadata({ platform: 'linux' }) }), '{"type":"started"}');
  const win = JSON.parse(JSON.stringify({ type: 'started', ...shell.windowsPtyMetadata({ platform: 'win32', release: '10.0.22631' }) }));
  assert.deepEqual(win.windowsPty, { backend: 'conpty', buildNumber: 22631 });
});

// The field is delivered on the host's own `started` frame. A session host is a process entry point
// (requiring it would start a host), so the structural half is asserted over its source text; the
// helper it spreads is executed above and below this test.
test('both session hosts spread windowsPtyMetadata() on the started frame line', () => {
  for (const rel of ['workers/session-host-process.js', 'workers/session-host-pool-process.js']) {
    const absPath = path.join(__dirname, '..', rel);
    const source = fs.readFileSync(absPath, 'utf8');
    const startedLines = source.split('\n').filter((line) => line.includes("send({ type: 'started'"));
    assert.equal(startedLines.length, 1, `${rel}: exactly one started frame`);
    assert.match(startedLines[0], /\.\.\.windowsPtyMetadata\(\)/, `${rel}: the started frame spreads windowsPtyMetadata()`);
    assert.ok(sourceRequiresSeam(source, absPath, SHELL_SEAM), `${rel}: loads the seam`);
  }
});

// ── the launch plan ────────────────────────────────────────────────────────────────────────────

test('a win32 shell session launches PowerShell and contains no /bin/ path', () => {
  const out = resolveCreateLaunchParams(launchCtx({ platform: 'win32', msg: {}, serverConfig: {} }));
  assert.match(out.cmd, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/, `cmd=${out.cmd}`);
  assert.equal(out.cmd.includes('/bin/'), false, 'no POSIX shell path may survive on win32');
  assert.deepEqual(out.args, []);
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'verbatim'), false, 'an already-absolute shell path is not resolved');
});

test('a win32 `claude` resolved to a .cmd is %ComSpec% /d /s /c … with verbatim', () => {
  const out = resolveCreateLaunchParams(launchCtx({
    platform: 'win32',
    seam: win32Seam(),
    preparedLaunchPlan: { cmd: 'claude', args: ['--resume', 'abc'] },
  }));
  assert.equal(out.cmd, CMD_EXE);
  assert.deepEqual(out.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(out.args.length, 4);
  // The resolved shim plus the launch argv, cmd-escaped; the approval hook's trailing `--settings`
  // is appended before resolution (the resolution is the last step), so the line starts with the two
  // flag args and continues.
  assert.match(out.args[3], /^"C:\\tools\\claude\.CMD \^"--resume\^" \^"abc\^" /);
  assert.match(out.args[3], /\^"--settings\^"/);
  assert.equal(out.verbatim, true);
});

test('the POSIX launch plan is the one main produced (bare names, no resolution)', () => {
  const shellSession = resolveCreateLaunchParams(launchCtx({ serverConfig: { SHELL: '/bin/zsh' } }));
  assert.equal(shellSession.cmd, '/bin/zsh');
  assert.deepEqual(shellSession.args, []);

  const agentSession = resolveCreateLaunchParams(launchCtx({
    preparedLaunchPlan: { cmd: 'codex', args: ['resume', 'x'] },
  }));
  assert.equal(agentSession.cmd, 'codex', 'a POSIX launch keeps the bare command name');
  assert.deepEqual(agentSession.args, ['resume', 'x']);
  assert.equal(Object.prototype.hasOwnProperty.call(agentSession, 'verbatim'), false);
});

// The win32 CLI cache resolves `codex` to an
// ABSOLUTE `<prefix>\codex.CMD` (PATHEXT), and that path used to take the wrapper's "already
// absolute" early return — so the plan named a batch file CreateProcess cannot run.
//
// The rule now lives in the seam's own `resolveCommand` (packages/shared/platform/shell.js), not in a second
// copy here: an absolute `.cmd`/`.bat` (any case) reaches the same `%ComSpec% /d /s /c …` wrapper a
// bare name gets, an absolute `.exe` (or any other extension) returns the path unchanged, and POSIX
// never enters the win32 branch. `resolveAbsoluteWindowsShim` and its directory probe are gone, so
// there is no re-resolution to a same-named file further down PATH — the wrapper names the exact
// absolute path it was given.
test('an ABSOLUTE .cmd/.bat shim is %ComSpec%-wrapped; an absolute .exe is not', () => {
  const shim = 'C:\\Users\\me\\.local\\bin\\codex.CMD';
  const wrapped = resolveCreateLaunchParams(launchCtx({
    platform: 'win32',
    seam: win32Seam({ files: [shim] }),
    preparedLaunchPlan: { cmd: shim, args: ['resume', 'x'] },
  }));
  assert.equal(wrapped.cmd, CMD_EXE, 'a batch shim is spawned through cmd.exe, never directly');
  assert.deepEqual(wrapped.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(wrapped.args[3], /^"C:\\Users\\me\\\.local\\bin\\codex\.CMD \^"resume\^" \^"x\^"/);
  assert.equal(wrapped.verbatim, true);

  // The exact npm-global install shape the win32 CLI cache hands over: `<prefix>\codex.cmd`.
  const npm = 'C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd';
  const npmLaunched = resolveCreateLaunchParams(launchCtx({
    platform: 'win32',
    seam: win32Seam({ files: [npm] }),
    preparedLaunchPlan: { cmd: npm, args: ['resume', 'x'] },
  }));
  assert.equal(npmLaunched.cmd, CMD_EXE, 'an npm-global .cmd shim is wrapped too');
  assert.match(npmLaunched.args[3], /^"C:\\Users\\me\\AppData\\Roaming\\npm\\codex\.cmd \^"resume\^" \^"x\^"/);
  assert.equal(npmLaunched.verbatim, true);

  const bat = 'C:\\tools\\thing.BAT';
  const batLaunched = resolveCreateLaunchParams(launchCtx({
    platform: 'win32',
    seam: win32Seam({ files: [bat] }),
    preparedLaunchPlan: { cmd: bat, args: [] },
  }));
  assert.equal(batLaunched.cmd, CMD_EXE, 'the extension test is case-insensitive');

  const exe = 'C:\\Users\\me\\.local\\bin\\claude.exe';
  const direct = resolveCreateLaunchParams(launchCtx({
    platform: 'win32',
    seam: win32Seam({ files: [exe] }),
    preparedLaunchPlan: { cmd: exe, args: ['--version'] },
  }));
  assert.equal(direct.cmd, exe, 'an absolute .exe is returned unchanged');
  assert.equal(direct.args[0], '--version');
  assert.equal(Object.prototype.hasOwnProperty.call(direct, 'verbatim'), false);

  // No probe: the wrapper names the absolute path it was given, so a shim that is not on the
  // fixture PATH is still wrapped — and is never re-resolved to `C:\tools\codex.CMD`.
  const elsewhere = 'C:\\nowhere\\codex.CMD';
  const wrappedElsewhere = resolveCreateLaunchParams(launchCtx({
    platform: 'win32',
    seam: win32Seam({ files: ['C:\\tools\\codex.CMD'] }),
    preparedLaunchPlan: { cmd: elsewhere, args: [] },
  }));
  assert.equal(wrappedElsewhere.cmd, CMD_EXE, 'the absolute .cmd is wrapped, not looked up');
  assert.match(wrappedElsewhere.args[3], /^"C:\\nowhere\\codex\.CMD"$/, 'the line names the exact path given');
  assert.equal(wrappedElsewhere.verbatim, true);

  const posix = resolveCreateLaunchParams(launchCtx({
    preparedLaunchPlan: { cmd: '/usr/local/bin/codex.CMD', args: [] },
  }));
  assert.equal(posix.cmd, '/usr/local/bin/codex.CMD', 'POSIX never enters the win32 resolution');
  assert.equal(Object.prototype.hasOwnProperty.call(posix, 'verbatim'), false);
});

// AC-C: the rule itself, driven straight at the seam (the launch-plan test above proves the plan
// reaches it). An absolute win32 path is never looked up: `.cmd`/`.bat` is ComSpec-wrapped with the
// verbatim flag, `.exe` comes back unchanged, and the filesystem is never consulted for either.
test('AC-C: resolveCommand takes an absolute win32 path — .cmd/.bat wrapped, .exe unchanged', () => {
  const env = win32Seam().env;
  const cmdExe = 'C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd';
  const bat = 'C:\\tools\\build.BAT';
  const exe = 'C:\\Windows\\System32\\cmd.exe';
  // An fs seam that throws on ANY probe: an absolute path must not be stat'd.
  const probingFs = { statSync: () => { throw new Error('an absolute win32 path must never be probed'); } };

  const wrappedCmd = shell.resolveCommand(cmdExe, ['resume', 'x'], { platform: 'win32', env, fs: probingFs });
  assert.equal(wrappedCmd.file, CMD_EXE);
  assert.deepEqual(wrappedCmd.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(wrappedCmd.args[3], /^"C:\\Users\\me\\AppData\\Roaming\\npm\\codex\.cmd \^"resume\^" \^"x\^""$/);
  assert.equal(wrappedCmd.verbatim, true);

  const wrappedBat = shell.resolveCommand(bat, [], { platform: 'win32', env, fs: probingFs });
  assert.equal(wrappedBat.file, CMD_EXE, '.BAT in any case is wrapped');
  assert.equal(wrappedBat.verbatim, true);

  const directExe = shell.resolveCommand(exe, ['/d', '/s', '/c', 'x'], { platform: 'win32', env, fs: probingFs });
  assert.equal(directExe.file, exe, 'an absolute .exe is returned unchanged');
  assert.deepEqual(directExe.args, ['/d', '/s', '/c', 'x']);
  assert.equal(directExe.verbatim, false);

  assert.throws(
    () => shell.resolveCommand('C:\\tools\\install.ps1', [], { platform: 'win32', env, fs: probingFs }),
    (error) => {
      assert.equal(error.code, 'PS1_REFUSED', 'the refusal applies to an absolute path too');
      return true;
    },
  );
});

// ── the provider-login tab ─────────────────────────────────────────────────────────────────────

test('the POSIX login tab is today\'s login-shell exec line, unchanged', () => {
  const spec = loginTabSpec('claude');
  const env = { SHELL: '/bin/zsh' };
  assert.deepEqual(loginTabArgs(spec, '/usr/local/bin/claude'), ['-l', '-c', "exec '/usr/local/bin/claude' auth login"]);
  assert.equal(loginTabShell({}), loginTabShell({}, {}));
  const message = loginTabCreateMessage({
    spec, sessionId: 'login-1', cliPath: '/usr/local/bin/claude', cwd: '/work', env, urlSink: '/tmp/sink',
    platform: 'linux',
  });
  assert.equal(message.cmd, '/bin/zsh');
  assert.deepEqual(message.args, ['-l', '-c', "exec '/usr/local/bin/claude' auth login"]);
  assert.equal(Object.prototype.hasOwnProperty.call(message, 'verbatim'), false);
});

test('win32 spawns the resolved CLI directly, with no login shell', () => {
  const spec = loginTabSpec('claude');
  const { env, fs } = win32Seam();
  const launch = loginTabLaunch(spec, null, { platform: 'win32', env, resolveEnv: env, fs });
  const posix = loginTabLaunch(spec, null, { platform: 'linux', env: { SHELL: '/bin/zsh' } });
  assert.equal(posix.cmd, '/bin/zsh', 'the POSIX arm still names the login shell');

  assert.equal(launch.cmd, CMD_EXE);
  assert.deepEqual(launch.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(launch.args[3], /^"C:\\tools\\claude\.CMD \^"auth\^" \^"login\^""$/);
  assert.equal(launch.verbatim, true);

  const message = loginTabCreateMessage({
    spec, sessionId: 'login-1', cliPath: null, cwd: 'C:\\work', env, urlSink: 'C:\\sink',
    platform: 'win32', resolveEnv: env, fs,
  });
  assert.equal(message.cmd, CMD_EXE);
  assert.deepEqual(message.args, launch.args);
  assert.equal(message.verbatim, true);
});

// ── the login-environment capture ──────────────────────────────────────────────────────────────

test('the shell-rc capture is skipped on win32 and unchanged on POSIX', () => {
  assert.equal(
    completeRestore.getShellRcSource('/bin/zsh'),
    'source ~/.zprofile 2>/dev/null; source ~/.zshrc 2>/dev/null;',
  );
  assert.equal(
    completeRestore.getShellRcSource('/bin/bash', { platform: 'linux' }),
    'source ~/.bash_profile 2>/dev/null; source ~/.bashrc 2>/dev/null;',
  );
  assert.equal(completeRestore.getShellRcSource('/bin/zsh', { platform: 'win32' }), '');
  assert.equal(completeRestore.readUserShellEnv('CTM_TEST_MISSING', 1, { platform: 'win32' }), '');
});

// ── the ConPTY descriptor reaching the client ──────────────────────────────────────────────────

// The attach payload is built by lib/terminal-attach-geometry.js#handleAttach; drive the real
// function with stub deps (the `configure()` seam) and read what went out on the socket.
function attachWorld({ windowsPty } = {}) {
  const sent = [];
  const session = {
    id: SESSION_ID,
    clients: [],
    _ptyCols: 80,
    _ptyRows: 24,
    ...(windowsPty ? { windowsPty } : {}),
  };
  const sessions = new Map([[SESSION_ID, session]]);
  attachGeometry.configure({
    CTM_FLOW_CONTROL_ENABLED: false,
    CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS: 1000,
    MIRROR_BACKGROUND_ROWS: 0,
    _applyActivationArchiveTopup: async (_id, _rows, resp) => resp,
    _cacheSerializedSnapshot: () => ({ stale: false }),
    _coalesceSnapshotSynchronizedFrames: (data) => data,
    _codexRolloutHistoryActive: () => false,
    _composeCodexRolloutResp: (s) => s,
    _ensureScrollbackTailCache: () => {},
    _flowPruneStalePausers: () => {},
    _hydrateRuntimeGoalProjectionForSocket: () => {},
    _lifecycleClientKind: () => 'desktop',
    _markCtmUiRefreshActivitySuppression: () => {},
    _maybeAutoStartDeferredRestore: () => false,
    _noteInteractiveSerializeDone: () => {},
    _noteInteractiveSerializeStart: () => {},
    _prefetchActivationArchiveTopup: async () => null,
    _recordClientAttachDiagnostic: () => {},
    _replayRestoreWakeVerdict: () => {},
    _reportWorkerIpc: () => {},
    _resolveRestoredHeadlessRequestGrid: () => ({ cols: 80, rows: 24 }),
    _restoreFailureWirePayload: () => ({}),
    _restoreMirrorToPtyGridAfterSerialize: () => {},
    _resumeLifecycleWireState: () => null,
    _sendRuntimeWorkStateToSocket: () => {},
    _serveCachedSnapshotOnSerializeTimeout: () => false,
    _snapshotOutputMarker: () => 'marker-0',
    _startDeferredRestoreSession: async () => true,
    _subscribeStateSyncClient: () => {},
    _wsClientAsset: () => 'test',
    _wsSend: (_ws, payload) => sent.push(JSON.parse(payload)),
    cachedSnapshotMatchesAuthority: () => false,
    headlessWorker: fakeHeadlessWorker(),
    normalizeSnapshotScrollbackRows: (value) => Number(value) || 0,
    recordSessionDiagnostic: () => {},
    sendCachedSnapshot: () => false,
    sendDeferredRestoreStatus: () => {},
    sessionEvents: { emit() {} },
    sessions,
  });
  return { sent, session, sessions };
}

test('the attach payload carries windowsPty when the session record has it', async () => {
  const { sent } = attachWorld({ windowsPty: CONPTY });
  const ws = { readyState: 1 };
  await attachGeometry.handleAttach(ws, { id: SESSION_ID, cols: 80, rows: 24 });
  await flush();
  const snapshot = sent.find((payload) => payload.type === 'snapshot');
  assert.ok(snapshot, 'a snapshot was sent');
  assert.equal(snapshot.windowsPty.backend, 'conpty');
  assert.equal(typeof snapshot.windowsPty.buildNumber, 'number');
  assert.equal(snapshot.windowsPty.buildNumber, 26100);
});

test('without a windowsPty the key is absent from the payload (not null, not undefined)', async () => {
  const { sent } = attachWorld();
  const ws = { readyState: 1 };
  await attachGeometry.handleAttach(ws, { id: SESSION_ID, cols: 80, rows: 24 });
  await flush();
  const snapshot = sent.find((payload) => payload.type === 'snapshot');
  assert.ok(snapshot, 'a snapshot was sent');
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot, 'windowsPty'), false);
});

// ── hosts stop and kill their terminals through the platform seam ──────────────

const { EventEmitter } = require('node:events');
const { HandedOffPty } = require('../lib/handed-off-pty');
const { HostedPtyAdapter } = require('../lib/session-host-adapters');
const { SessionHostManager } = require('../lib/session-host-manager');
const { createFrameDecoder } = require('../lib/host-control-protocol');
const S = require('../server/state');
const recordLifecycle = require('../server/parts/26-record-lifecycle');
const { configure: configurePark, parkSession } = require('../lib/session-park');
const { evaluateManualPark, evaluatePark, lifecycleConfigFromEnv } = require('../lib/session-lifecycle');
const { readComposerDraft } = require('../lib/park-composer-draft');
const { sessionPolicy } = require('../lib/session-class');

const QUIET = { log() {}, warn() {}, error() {} };
const absRepoFile = (rel) => path.join(__dirname, '..', rel);
const readRepoFile = (rel) => fs.readFileSync(absRepoFile(rel), 'utf8');

// Run `run`, capturing every process.kill it makes and letting NONE of them through (optionally
// throwing `throwOn`, to model ESRCH). This is the only way a unit test may observe a kill call:
// nothing real is ever signalled.
function captureProcessKill(run, { throwOn = null } = {}) {
  const calls = [];
  const original = process.kill;
  process.kill = (...args) => {
    calls.push(args);
    if (throwOn) { const err = new Error(`signalled (${throwOn})`); err.code = throwOn; throw err; }
    return true;
  };
  try { run(calls); } finally { process.kill = original; }
  return calls;
}

// ── both session hosts wire the seam (source text, they are process entry points) ───

test('both session hosts stop the pty through killPty() and never a negative-pid process.kill', () => {
  for (const rel of ['workers/session-host-process.js', 'workers/session-host-pool-process.js']) {
    const source = readRepoFile(rel);
    assert.ok(sourceRequiresSeam(source, absRepoFile(rel), PROCESS_TREE_SEAM), `${rel}: loads the seam`);
    assert.match(source, /killPty\(/, `${rel}: the pty stop goes through the seam`);
    assert.equal(/process\.kill\(-/.test(source), false, `${rel}: a negative pid (a group signal) must never appear -- it throws on win32`);
  }
});

test('both session hosts register their stop through onShutdownRequest, never a raw signal listener', () => {
  for (const rel of ['workers/session-host-process.js', 'workers/session-host-pool-process.js']) {
    const source = readRepoFile(rel);
    assert.match(source, /onShutdownRequest\(shutdownOnSignal, \{ signals: \['SIGTERM', 'SIGHUP'\] \}\)/, `${rel}: the stop is wired through the seam`);
    assert.equal(/process\.on\(\s*['"]SIG(TERM|HUP)['"]/.test(source), false, `${rel}: must not hand-wire SIGTERM/SIGHUP (win32 never runs another process's signal listener)`);
  }
});

// ── HandedOffPty.kill() through the seam ────────────────────────────────────────────────────────

function fakeHandedOffPty(platform) {
  const destroyed = [];
  const pty = Object.create(HandedOffPty.prototype);
  pty._pid = 43210;
  pty._platform = platform;
  pty._socket = { destroy: () => { destroyed.push(true); } };
  return { pty, destroyed };
}

test('a win32 HandedOffPty stop calls pty.kill() with no signal and never process.kill(-pid)', () => {
  const { pty, destroyed } = fakeHandedOffPty('win32');
  const calls = captureProcessKill(() => pty.kill());
  assert.equal(destroyed.length, 1, 'win32 resolves to the signal-free pty.kill() (the seam closes the pty)');
  assert.deepEqual(calls, [], 'win32 must never reach process.kill -- least of all a negative pid');
});

test('a POSIX HandedOffPty stop keeps today\'s signals (group for the default, leader for an explicit one)', () => {
  const group = fakeHandedOffPty('linux');
  assert.deepEqual(captureProcessKill(() => group.pty.kill()), [[-43210, 'SIGHUP']], 'the no-argument stop is the old group signal');
  const leader = fakeHandedOffPty('linux');
  assert.deepEqual(captureProcessKill(() => leader.pty.kill('SIGTERM')), [[43210, 'SIGTERM']], 'an explicit signal keeps the old leader-only kill');
});

test('the handed-off pty resolves win32 through the seam, not a raw process.platform check', () => {
  const source = readRepoFile('lib/handed-off-pty.js');
  assert.ok(sourceRequiresSeam(source, absRepoFile('lib/handed-off-pty.js'), PROCESS_TREE_SEAM), 'loads the seam');
  assert.equal(/process\.platform === 'win32'/.test(source), false, 'the win32 branch lives in the seam, never here');
  assert.match(source, /this\._platform = platform/, 'the platform is injected with a production default');
});

// ── host spawn options through survivorOptions() ────────────────────────────────────────────────

function fakeForkedChild() {
  const child = new EventEmitter();
  child.pid = 424242;
  child.connected = true;
  child.unref = () => {};
  child.kill = () => {};
  child.channel = { unref: () => {} };
  child.send = () => true;
  return child;
}

// No dataDir: the adapter then forks with no control socket, so `dialImpl` is never reached and
// nothing but the captured fork options matters.
const ADAPTER_MANAGER = {
  dataDir: '', _bootSlug: () => 'poolboot', _serverBootId: 'poolboot',
  _writeHostRecordAsync() {}, _learnOwnHostClosure() {}, _unregister() {},
  _removeHostRecordAsync() {}, _noteHostFrame() {}, _emitHostError() {},
  _handleInputAckFrame() {}, emit() {},
};

function dedicatedForkOptions(platform) {
  let options = null;
  const adapter = new HostedPtyAdapter({
    sessionId: 'sess-win', cmd: 'x', manager: ADAPTER_MANAGER, logger: QUIET, platform,
    forkImpl: (_path, _args, opts) => { options = opts; return fakeForkedChild(); },
    dialImpl: () => new Promise(() => {}),
  });
  return { adapter, options };
}

test('a win32 dedicated host fork adds windowsHide to the seam\'s survivor options', () => {
  const { options } = dedicatedForkOptions('win32');
  assert.equal(options.detached, true, 'a host must still outlive the manager');
  assert.equal(options.windowsHide, true, 'win32: detached alone would open a console window per host');
  assert.equal(options.stdio.length, 4, 'the stdio shape is untouched');
});

test('the POSIX dedicated host fork options are exactly today\'s { detached: true }', () => {
  const { options } = dedicatedForkOptions('linux');
  assert.equal(options.detached, true);
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'windowsHide'), false, 'POSIX never sets windowsHide');
});

test('both manager fork sites spread survivorOptions() and carry no bare detached literal', () => {
  for (const rel of ['lib/session-host-manager.js', 'lib/session-host-adapters.js']) {
    // readVirtualSource (tools/lib/a4-virtual.js) returns the file's logical pre-split text whether or
    // not the OSS export's codemod (tools/split-section.js) has split it into an `@a4-link` entry plus
    // `<entry>/part-NN.js` section files -- lib/session-host-manager.js is split that way once its size
    // crosses the split-section ratchet (which the export's own rewrites can trip even when the
    // tools-tree copy is still under it); a plain fs.readFileSync of the top-level file would miss code
    // that moved into a split part and never would have matched the regex below.
    const source = readVirtualSource(path.join(__dirname, '..', rel));
    assert.match(source, /\.\.\.survivorOptions\(\{ platform: this\._platform \}\)/, `${rel}: spreads the seam's spawn options`);
    // Comment lines name the old literal on purpose; only a real code property would be a regression.
    const code = source.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.equal(/[^.\w]detached\s*:/.test(code), false, `${rel}: the literal detached option must be gone (the seam owns it)`);
  }
});

// ── the manager's stop of an adopted host ───────────────────────────────────────────────────────

function fakeAdoptConn() {
  const conn = new EventEmitter();
  conn.destroyed = false;
  conn.chunks = [];
  conn.write = (bytes) => { conn.chunks.push(bytes); return true; };
  conn.destroy = () => { conn.destroyed = true; };
  return conn;
}

function decodeChunks(chunks) {
  const frames = [];
  const decoder = createFrameDecoder({ onFrame: (message) => frames.push(message) });
  for (const chunk of chunks) decoder.push(chunk);
  return frames;
}

async function adoptFakePooledHost(platform) {
  const manager = new SessionHostManager({ platform, logger: QUIET });
  const conn = fakeAdoptConn();
  const sessionId = 'adopt-win-1';
  const result = await manager.adoptHost({
    record: { hostId: 'pool-7000', kind: 'pool', pid: 7000, socketPath: '/tmp/ctm-pool-adopt.sock' },
    preDialed: {
      conn,
      state: { sessions: [{ sessionId, phase: 'running', headlessReady: true, pid: 7001, cols: 80, rows: 24 }] },
      decision: { hostClosureHash: 'closure' },
    },
  });
  return { manager, conn, adapter: result.adapters.get(sessionId).adapter };
}

test('on win32 an adopted dedicated host stop sends shutdown over its control connection and never signals the pid', async () => {
  const { conn, adapter } = await adoptFakePooledHost('win32');
  const calls = captureProcessKill(() => adapter._child.kill('SIGTERM'));
  assert.deepEqual(calls, [], 'win32 must not signal the host pid (a raw kill would end its sessions with no chance to stop cleanly)');
  const frames = decodeChunks(conn.chunks);
  const stop = frames.find((frame) => frame.type === 'shutdown');
  assert.ok(stop, `expected a shutdown frame over the manager's own control connection, got ${JSON.stringify(frames)}`);
  assert.equal(stop.intent, 'user');
});

test('an adopted host whose endpoint is already gone still counts the stop as delivered', async () => {
  const { manager, adapter } = await adoptFakePooledHost('win32');
  manager._redialAdoptedHost = () => {}; // no real dial from a unit test
  adapter._socketConn.destroyed = true; // the endpoint is gone -- the host is already stopping
  assert.equal(adapter._child.kill('SIGTERM'), true);
});

test('a POSIX adopted host keeps today\'s process.kill of the host pid', async () => {
  const { adapter } = await adoptFakePooledHost('linux');
  assert.deepEqual(captureProcessKill(() => adapter._child.kill('SIGTERM')), [[7000, 'SIGTERM']]);
});

// ── the server's per-session stop through the seam ──────────────────────────────────────────────

test('on win32 the server sends the session host\'s kill request; with the host unreachable it calls killTree(pid)', () => {
  const savedManager = S.sessionHostManager;
  const savedKillTree = S._platformKillTree;
  try {
    const kills = [];
    S.sessionHostManager = { _platform: 'win32', get: () => ({ closed: false, kill: (signal) => kills.push(signal) }) };
    const treeCalls = [];
    S._platformKillTree = (pid, options) => { treeCalls.push([pid, options]); };

    assert.equal(recordLifecycle._signalLifecycleProcessGroup({ id: 'sess-win' }, 'SIGTERM', 4242), true);
    assert.deepEqual(kills, ['SIGTERM'], 'the host was asked for its own session kill (the host then calls killPty)');
    assert.deepEqual(treeCalls, [], 'a reachable host means no platform tree-kill fallback');

    S.sessionHostManager = { _platform: 'win32', get: () => null };
    assert.equal(recordLifecycle._signalLifecycleProcessGroup({ id: 'sess-win-2' }, 'SIGTERM', 4343), true);
    assert.deepEqual(treeCalls, [[4343, { platform: 'win32' }]], 'no host to ask: the platform tree kill takes over');
  } finally {
    S.sessionHostManager = savedManager;
    S._platformKillTree = savedKillTree;
  }
});

test('POSIX is unchanged -- the server still signals the session\'s process group directly', () => {
  const savedManager = S.sessionHostManager;
  try {
    S.sessionHostManager = { _platform: 'linux' };
    assert.deepEqual(
      captureProcessKill(() => recordLifecycle._signalLifecycleProcessGroup({ id: 'sess-posix' }, 'SIGTERM', 5555)),
      [[-5555, 'SIGTERM']],
    );
    // An already-absent group is still reported as 'absent', exactly as before (provider-exit keys on it).
    let verdict;
    captureProcessKill(() => { verdict = recordLifecycle._signalLifecycleProcessGroup({ id: 'sess-posix' }, 'SIGTERM', 5555); }, { throwOn: 'ESRCH' });
    assert.equal(verdict, 'absent');
  } finally {
    S.sessionHostManager = savedManager;
  }
});

// ── session-park: win32 skips the graceful first wait entirely ─────────────────────────────

const PARK_GRACE_MS = 4321; // distinctive, so "the grace was never consulted" cannot be mistaken

// A faithful stand-in for server/parts/26-record-lifecycle.js's _sessionLifecycleView (the same
// field mapping the server builds), reusing the real composer read + park decisions.
function parkLifecycleView(session, options = {}) {
  const now = Number(options.now) || Date.now();
  return {
    id: session?.id || '',
    state: session?._lifecycleState || (session?.ptyProcess ? 'live' : 'unavailable'),
    liveStatus: 'idle',
    hasPendingApproval: false,
    hasPendingInput: false,
    queueDepth: 0,
    composerDraft: session?._parkComposerDraft?.state || 'unread',
    lastClientDisconnectAt: 0,
    resumable: true,
    parkable: sessionPolicy(session).parkable,
    pinned: !!session?._lifecyclePinned,
    isActiveTab: false,
    isMru: false,
    hasBackgroundShell: false,
    isRestoring: false,
    recentNonStatusActivityAt: 0,
    lastActivatedAt: 0,
    lastFocusedAt: 0,
    lastMeaningfulActivityAt: Number(session?.lastMeaningfulActivityAt || 0),
    lastPtyOutputAt: Number(session?.lastPtyActivity || 0),
    cpuPct: 0,
    visibilityGraceUntil: 0,
    createdAt: Number(session?.createdAt || now),
    rssMB: Number(session?.rssMB || 0),
  };
}

// The real parkSession over a pinned, idle session, with `platform` injected. The post-stop ladder
// reads `_deps._lifecycleConfig.parkTermGraceMs`, so the recorded setTimeout delays (below) name
// exactly which waits the platform arms.
function parkPlatformDeps(platform, { signals = [] } = {}) {
  const session = {
    id: 'sess-1', state: 'live', cmd: 'claude', cwd: '/tmp/proj',
    ptyProcess: { pid: 4321 }, resumable: true, liveStatus: 'idle', queueDepth: 0,
    createdAt: 1_000, lastMeaningfulActivityAt: 1_000, lastPtyActivity: 1_000, rssMB: 120,
    _lifecyclePinned: true, _launchPlanGeneration: 0,
    _claudeSessionId: 'agent-1', _providerResumeId: 'resume-1',
    jsonlPath: '/tmp/proj/sess.jsonl', _resumeTranscriptPath: '/tmp/proj/sess.jsonl',
  };
  const sessions = new Map([[session.id, session]]);
  const rows = [{ text: '> ', wrapped: false, dim: false }];
  const transcriptRow = { state: 'plain', exists: true, size: 10, mtimeMs: 1_000, birthtimeMs: 1 };
  const lifecycleConfig = { ...lifecycleConfigFromEnv({}), parkTermGraceMs: PARK_GRACE_MS };
  configurePark({
    platform,
    SESSION_TRANSCRIPT_TRASH_ROOT: '/tmp/trash',
    _RESTORE_STORM_GRACE_MS: 1_000,
    _applyPersistedSnapshotToPlaceholder: () => {},
    _broadcastLifecyclePressureStatus: () => {},
    _codingSessionModelRuntime: null,
    _connectedLifecycleClientCount: () => 1,
    _createDeferredRestoreSession: (task) => ({ id: task.session_id, _ptyCols: 80, _ptyRows: 24 }),
    _destroySession: async () => {},
    _dropDeferredRuntimeInputs: () => {},
    _getHeadlessRows: async () => rows,
    _heartbeatTokenPath: (s) => s.jsonlPath || '',
    _lifecycleConfig: lifecycleConfig,
    _lifecycleDiagnostics: { recordPark: () => {} },
    _lifecycleJournalGate: () => ({}),
    _lifecycleJournalHost: () => ({}),
    _lifecycleOrphanGroups: new Map(),
    _lifecyclePressure: { level: 'normal' },
    _lifecycleResumeTarget: () => 'resume-1',
    _lifecycleVisibilityGrace: new Map(),
    _liveLifecycleSessions: () => [session],
    _mainTranscriptReads: {
      statPaths: async (paths) => new Map(paths.map((p) => [p, transcriptRow])),
      prepareCodexLink: async () => { throw new Error('not a codex session'); },
    },
    _promoteDeferredRuntimeInputs: () => {},
    _readScrollbackSnapshotForRestoreAsync: async () => ({ fp: 'fp-1' }),
    _sampleLifecycleResources: () => ({}),
    _scheduleDeferredRestoreStart: () => {},
    _sessionLifecycleView: parkLifecycleView,
    _sessionResourceSampler: {
      sampleDescendants: async () => ({ descendantPids: [] }),
      sampleProcessGroup: async () => ({ pgid: 4321, rssMB: 0, procCount: 0, pids: [], survivorPids: [] }),
    },
    _signalLifecycleProcessGroup: (s, signal, pgid) => { signals.push([signal, pgid]); return true; },
    _snapshotSessionScrollbackToFile: async () => true,
    _waitForLifecycleExit: () => Promise.resolve(),
    _writeLifecyclePty: () => {},
    _wsSend: () => {},
    agentSessionKernel: { forgetSession: () => {} },
    armParkFollowup: () => {},
    broadcastSessionList: () => {},
    broadcastToSession: () => {},
    canResumeAgent: () => true,
    cleanAutoApprovalBuffer: () => {},
    cleanIdleNotify: () => {},
    copyWorkerMarkers: () => {},
    createParkAttemptRecorder: () => () => false,
    dbModule: { getStartupTask: () => null, getDbPath: () => '/tmp/ctm.sqlite', updateSessionLastFootprint: async () => {} },
    detectAgentType: () => 'claude',
    drainDeferredInputs: () => ({ data: [], entries: [], stale: [] }),
    errorSink: { report: () => {} },
    evaluateManualPark,
    evaluatePark,
    getResumeSpec: () => ({ cmd: 'claude', args: ['--resume', 'resume-1'] }),
    getSession: (id) => sessions.get(id),
    matchesSessionModelParkPrecondition: () => true,
    parkedSessionMessage: () => 'parked',
    readComposerDraft,
    readRestoreFileFingerprint: async () => ({ state: 'file', size: 10, mtimeMs: 1_000 }),
    recordSessionDiagnostic: () => {},
    restoreRuntime: { restoreProtectionUntil: () => 0 },
    resumeTranscriptPaths: (list) => [...new Set(list.flat().filter(Boolean))],
    sendDeferredRestoreStatus: () => {},
    sessionDiagnostics: { clear: () => {} },
    sessionInputAuthority: { observeProvider: () => {} },
    sessionPolicy,
    sessions,
    get _lastLifecycleRelief() { return null; },
    set _lastLifecycleRelief(value) { void value; },
    get _lifecycleOrphanEvents() { return 0; },
    set _lifecycleOrphanEvents(value) { void value; },
    get _restoreInProgress() { return false; },
    get _restoreCompletedAt() { return 0; },
  });
  return { session, sessions };
}

test('a win32 park arms no grace timer and never sends SIGKILL; POSIX still waits the grace', async (t) => {
  // Mock timers: nothing real is ever scheduled. The exit promise settles each raced wait at once,
  // so no timer has to fire; the one production wait that is a plain await (the 50 ms pre-signal
  // grace) is released from the mock clock below -- never a real sleep.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delays = [];
  const mockedSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return mockedSetTimeout(fn, ms, ...rest); };
  // Advance the mock clock until the park settles (releases the pre-signal grace once it is armed).
  const settleUnderMockClock = async (promise) => {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 50 && !done; i += 1) {
      t.mock.timers.tick(1_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return promise;
  };
  try {
    const winSignals = [];
    parkPlatformDeps('win32', { signals: winSignals });
    const winParked = await settleUnderMockClock(parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' }));
    assert.equal(winParked.ok, true);
    assert.equal(delays.includes(PARK_GRACE_MS), false, 'win32 arms no graceful first wait');
    assert.deepEqual(winSignals.map((entry) => entry[0]), ['SIGTERM'], 'win32 sends exactly the one forceful stop, then no SIGKILL');

    delays.length = 0;
    const posixSignals = [];
    parkPlatformDeps('linux', { signals: posixSignals });
    const posixParked = await settleUnderMockClock(parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' }));
    assert.equal(posixParked.ok, true);
    assert.equal(delays.includes(PARK_GRACE_MS), true, 'POSIX still waits the graceful period first -- today\'s ladder is unchanged');
    assert.deepEqual(posixSignals.map((entry) => entry[0]), ['SIGTERM']);
  } finally {
    globalThis.setTimeout = mockedSetTimeout;
  }
});

// ── AC-A: the CTM CLI that takes the client-config lock registers win32 boots ────

// `bin/claude-launch-canary.js` -> `lib/claude-launch-canary.runClaudeLaunchCanary` ->
// `ensureClaudeFoldersTrust` -> `writeTrustRows` acquires the client-config lock, and on win32 that
// acquire is refused with ROOTS_UNVERIFIED until the process registers its roots -- the same
// registration `packages/agent/server.js:20` and `packages/ctm/server.js:17` perform as their first
// statement. The CLI now registers them (through the lock's own home resolver) before its first
// acquire. These legs drive the CLI's own exported registration with a win32 seam, then perform a
// REAL acquire inside the root it registered; no Windows host is needed.
const secureFs = require('@memda/shared/platform/secure-fs.js');
const canaryCli = require('../bin/claude-launch-canary');
// The lock module, taken from the CLI's OWN loader: the same instance the canary's launch acquires
// through (bin/claude-launch-canary.loadClientConfigLock -> lib/claude-folder-trust.js:129). Reaching
// it this way keeps the agent project's directory out of this test's literals
// (tools/layout-literal-lint.js).
const {
  createClientConfigLock,
  DB_FILE_NAME: LOCK_DB_FILE_NAME,
} = canaryCli.loadClientConfigLock();

// A temp HOME with the default lock dir, plus the win32 NTFS-like stat seam the lock reads (uid 0,
// the directory/file bit pattern NTFS reports). dev/ino/nlink/size stay exact so the lock's own
// identity bookkeeping still works.
function win32LockWorld() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-canary-roots-'));
  const lockDir = path.join(home, '.memda', 'locks');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const ntfs = (real) => ({
    isSymbolicLink: () => real.isSymbolicLink(),
    isDirectory: () => real.isDirectory(),
    isFile: () => real.isFile(),
    dev: 0n,
    ino: BigInt(real.ino),
    nlink: 1n,
    mode: BigInt(real.isDirectory() ? 0o40666 : 0o100666),
    size: BigInt(real.size),
  });
  const ops = Object.create(fs);
  ops.lstatSync = (target, options) => ntfs(fs.lstatSync(target, options));
  ops.statSync = ops.lstatSync;
  ops.fstatSync = (fd, options) => ntfs(fs.fstatSync(fd, options));
  return { home, lockDir, mutexPath: path.join(lockDir, LOCK_DB_FILE_NAME), ops };
}

// The ACL document the seam's powershell read returns: the user's SID protected from inheritance,
// SYSTEM alongside -- what verifyBootRoots admits as a private root.
const CANARY_BOOT_ACL = {
  user: 'S-1-5-21-0-0-0-1001',
  protected: true,
  rules: [{ sid: 'S-1-5-21-0-0-0-1001' }, { sid: secureFs.SYSTEM_SID }],
};
const canaryBootRunSync = (file) => (
  file === 'powershell.exe' ? { stdout: JSON.stringify(CANARY_BOOT_ACL), stderr: '' } : { stdout: '', stderr: '' }
);

test('AC-A: the claude-launch-canary CLI registers win32 boot roots, and an acquire inside them succeeds', async (t) => {
  secureFs.resetVerifiedRoots();
  t.after(() => secureFs.resetVerifiedRoots());
  const world = win32LockWorld();
  t.after(() => fs.rmSync(world.home, { recursive: true, force: true }));

  const result = canaryCli.verifyCanaryCliBootRoots({ homeDir: world.home, platform: 'win32', runSync: canaryBootRunSync, fs });
  assert.equal(result.ok, true, 'the CLI registration succeeded');
  const roots = secureFs.listVerifiedRoots();
  assert.equal(roots.length, 2, `expected the data root and the profile root, got ${JSON.stringify(roots)}`);
  assert.equal(roots.some((entry) => entry.startsWith('private:')), true, 'the .memda data root is a private root');
  assert.equal(roots.some((entry) => entry.startsWith('profile:')), true, 'the profile home is a profile root');

  // The lock leaf is deliberately ABSENT: the acquire must create and admit it, exactly as the CLI's
  // launch would.
  fs.rmSync(world.lockDir, { recursive: true, force: true });
  let ran = 0;
  const value = await createClientConfigLock({
    platform: 'win32',
    fsOps: world.ops,
    getuid: () => { throw new TypeError('process.getuid is not a function'); },
  })((context) => { ran += 1; assert.equal(context.homeDir, world.home); return 'canary-ok'; }, { homeDir: world.home, env: {} });
  assert.equal(value, 'canary-ok');
  assert.equal(ran, 1, 'the CLI-registered root admitted the acquire');
  assert.ok(fs.existsSync(world.mutexPath), 'the mutex database was created');
});

test('AC-A: the claude-launch-canary CLI registers the roots before it runs the launch', () => {
  const cliSource = fs.readFileSync(require.resolve('../bin/claude-launch-canary'), 'utf8');
  const start = cliSource.indexOf('async function main(');
  assert.ok(start > -1, 'main() exists');
  const body = cliSource.slice(start, cliSource.indexOf('\n}', start));
  const registered = body.indexOf('verifyCanaryCliBootRoots(');
  const launched = body.indexOf('runClaudeLaunchCanary(');
  assert.ok(registered > -1, 'main registers the boot roots');
  assert.ok(launched > -1, 'main runs the real launch');
  assert.ok(registered < launched, 'the registration precedes the lock-taking launch');
});
