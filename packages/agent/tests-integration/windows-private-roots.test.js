'use strict';

// Native Windows support — owner-only storage, Memda's half: the boot call's source order and the three
// sites that used to read a POSIX uid/mode on NTFS (`lib/oauth-token-file.js`,
// `lib/client-config-lock/parts/02-errno.js`, `lib/mcp-integration/parts/0{1,2}-functions.js`).
//
// Every win32 branch is reached through the seam's own `{ platform: 'win32' }` plus an injected
// `fs`/`runSync`: no PowerShell, no icacls, no Windows host. The POSIX half of each test shows today's
// behaviour (the same refusal, or the same repair) is unchanged.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const secureFs = require('@memda/shared/platform/secure-fs.js');
const { readTokenFile } = require('../lib/oauth-token-file');
const lockPart = require('../lib/client-config-lock/parts/02-errno.js');
// The full module runs init/01, which is what wires S.ClientConfigError and S.isWritableOnlyByOwner
// into the shared state the function parts read; the parts then hand back the internal exports.
require('../lib/mcp-integration');
const functions1 = require('../lib/mcp-integration/parts/01-functions.js');
const functions2 = require('../lib/mcp-integration/parts/02-functions.js');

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

const USER = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const ROOT = 'C:\\Users\\me\\.memda';
const HOME = 'C:\\Users\\me';

let tmpRoot;

before(() => { tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-windows-private-roots-')); });
after(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

function aclDocument({ rules } = {}) {
  return { user: USER, protected: true, rules: rules || [{ sid: USER }, { sid: secureFs.SYSTEM_SID }] };
}

function aclRunSync(document = aclDocument()) {
  return (file) => (file === 'powershell.exe' ? { stdout: JSON.stringify(document), stderr: '' } : { stdout: '', stderr: '' });
}

// A win32 fs seam: paths in `missing` throw ENOENT, paths in `links` are links, everything else is a
// real directory. `native` answers realpathSync.native for assertPrivate's containment check.
function winFs({ missing = [], links = [], native = () => ROOT } = {}) {
  const miss = new Set(missing);
  const linked = new Set(links);
  return {
    realpathSync: Object.assign(() => {}, { native: () => native() }),
    readFileSync: () => JSON.stringify({ access_token: 'x' }),
    lstatSync: (target) => {
      if (miss.has(target)) { const error = new Error(`ENOENT: ${target}`); error.code = 'ENOENT'; throw error; }
      return { isSymbolicLink: () => linked.has(target), isDirectory: () => true };
    },
  };
}

// --- The boot call is the entry's first statement, before any store or state module loads ----

test('the Memda entry calls verifyBootRoots before its first store/state module load', () => {
  const serverPath = path.join(__dirname, '..', 'server.js');
  const source = fs.readFileSync(serverPath, 'utf8');
  const call = source.search(/verifyBootRoots\s*\(/);
  assert.ok(call > -1, 'the entry calls verifyBootRoots');
  assert.match(source.slice(call, call + 200), /verifyBootRoots\(\{/);
  // Resolve the secure-fs seam's own path rather than hardcoding either tree's require spelling:
  // the export's cross-package-require codemod rewrites the real require() to
  // `@memda/shared/platform/secure-fs`, while its separate generic path-literal rewriter would
  // instead rewrite a bare `../shared/platform/secure-fs` fragment sitting in a regex/string
  // literal to `packages/shared/platform/secure-fs` -- neither spelling a hardcoded literal could
  // use would match both trees.
  const { projectDirs } = require('../../../tools/lib-repo-layout.js');
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const sharedDir = projectDirs(repoRoot)['shared-storage'];
  const secureFsSeam = fs.realpathSync(path.join(repoRoot, sharedDir, 'platform', 'secure-fs.js'));
  const preludeMatch = source.slice(Math.max(0, call - 80), call).match(/require\(\s*['"]([^'"]+)['"]\s*\)\.$/);
  assert.ok(preludeMatch, "verifyBootRoots must be called directly off a require(...)'s result");
  assert.equal(resolveSeamSpecifier(serverPath, preludeMatch[1], repoRoot, sharedDir), secureFsSeam, 'the require() immediately before verifyBootRoots must be the secure-fs seam');
  // Only real module loads count: the split-owner prelude's `require.resolve(...)` probes are not loads.
  const loads = [...source.matchAll(/require\s*\(\s*['"]([^'"]+)['"]/g)]
    .map((match) => ({ spec: match[1], index: match.index }));
  const firstState = loads.find(({ spec }) => /(?:^|\/)(?:state|db|brain|store|data-dir)(?:$|[/.-])/.test(spec));
  assert.ok(firstState, 'the entry loads a store or state module at all');
  assert.ok(call < firstState.index, `verifyBootRoots must run before the first store/state load (${firstState.spec})`);
  const before = loads.filter(({ index, spec }) => {
    if (index >= call) return false;
    const resolved = resolveSeamSpecifier(serverPath, spec, repoRoot, sharedDir);
    return resolved !== secureFsSeam; // null (unresolvable) also fails -- never a pass
  });
  assert.deepEqual(before, [], 'nothing at all is loaded before the boot verification');
});

// --- The OAuth token file's mode test ------------------------------------------------------

test('readTokenFile decides with the seam on win32 and keeps its repair on posix', () => {
  const token = path.join(tmpRoot, 'token.json');

  // win32: no verified root in this process yet.
  assert.throws(
    () => readTokenFile('C:\\Users\\me\\.memda\\token.json', { platform: 'win32', fs: winFs() }),
    (error) => error.code === 'ROOTS_UNVERIFIED',
  );
  secureFs.verifyRootSync(ROOT, 'private', { platform: 'win32', runSync: aclRunSync(), env: {} });
  assert.deepEqual(
    readTokenFile('C:\\Users\\me\\.memda\\token.json', { platform: 'win32', fs: winFs({ native: () => ROOT }) }),
    { access_token: 'x' },
  );
  // A path whose real parent leaves the verified root is refused.
  assert.throws(
    () => readTokenFile('C:\\Users\\me\\.memda\\token.json', { platform: 'win32', fs: winFs({ native: () => 'C:\\Windows\\Temp' }) }),
    (error) => error.code === 'NOT_PRIVATE',
  );

  // posix: a group/other-readable token file is still repaired to 0600 before it is read.
  fs.writeFileSync(token, JSON.stringify({ access_token: 'posix' }), { mode: 0o644 });
  fs.chmodSync(token, 0o644);
  assert.deepEqual(readTokenFile(token, { platform: 'linux' }), { access_token: 'posix' });
  assert.equal(fs.statSync(token).mode & 0o777, 0o600, 'the group/other bits were cleared, as before');
});

// --- The client-config mutex database's owner-only test -------------------------------------

function dbStat({ uid = BigInt(process.getuid()), mode = 0o100600n, nlink = 1n } = {}) {
  return { dev: 1n, ino: 2n, uid, mode, nlink, isFile: () => true, isSymbolicLink: () => false };
}

test('admitMutexDatabase decides with the seam on win32 and keeps its uid/mode test on posix', () => {
  secureFs.resetVerifiedRoots();
  const mutexPath = 'C:\\Users\\me\\.memda\\client-config.sqlite';
  const opsNoRoot = {
    lstatSync: () => dbStat(),
    realpathSync: Object.assign(() => {}, { native: () => ROOT }),
  };
  assert.throws(
    () => lockPart.admitMutexDatabase({ fsOps: opsNoRoot, mutexPath, uid: USER, platform: 'win32' }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE' && error.step === 'lock_mutex_stat',
  );

  secureFs.verifyRootSync('C:\\Users\\me\\.memda', 'private', { platform: 'win32', runSync: aclRunSync(), env: {} });
  const ops = {
    lstatSync: () => dbStat(),
    realpathSync: Object.assign(() => {}, { native: () => 'C:\\Users\\me\\.memda' }),
  };
  assert.deepEqual(
    lockPart.admitMutexDatabase({ fsOps: ops, mutexPath, uid: USER, platform: 'win32' }),
    { identity: { dev: 1n, ino: 2n } },
  );
  // A path that leaves the verified root is still refused on win32.
  const outside = {
    lstatSync: () => dbStat(),
    realpathSync: Object.assign(() => {}, { native: () => 'C:\\Windows\\Temp' }),
  };
  assert.throws(
    () => lockPart.admitMutexDatabase({ fsOps: outside, mutexPath, uid: USER, platform: 'win32' }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE' && error.step === 'lock_mutex_stat',
  );

  // posix: the same two refusals as before — another uid, and a mode that is not exactly 0600.
  // `admitMutexDatabase` stats with `{ bigint: true }`; assertPrivate re-stats without it, so the
  // fake answers both shapes.
  const posixOps = (stat) => ({
    lstatSync: (target, options) => (options && options.bigint
      ? stat
      : { ...stat, uid: Number(stat.uid), mode: Number(stat.mode), nlink: Number(stat.nlink) }),
  });
  assert.equal(
    lockPart.admitMutexDatabase({ fsOps: posixOps(dbStat()), mutexPath: '/home/me/.memda/client-config.sqlite', uid: process.getuid(), platform: 'linux' })
      .identity.ino,
    2n,
  );
  for (const stat of [dbStat({ uid: BigInt(process.getuid() + 1) }), dbStat({ mode: 0o100644n })]) {
    assert.throws(
      () => lockPart.admitMutexDatabase({ fsOps: posixOps(stat), mutexPath: '/home/me/.memda/client-config.sqlite', uid: process.getuid(), platform: 'linux' }),
      (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE' && error.step === 'lock_mutex_stat',
    );
  }
});

// --- The ancestor-directory walk ------------------------------------------------------------

test('the win32 walk is containment plus "no link ancestor", reached through the seam', () => {
  // The boundary and the link walk resolve with the ambient `path` (win32 in production); the
  // containment check itself is flavor-aware. These fixtures are absolute in both flavors, so the
  // test drives the seam rather than the host's separator.
  const boundary = '/memda/private';
  const target = '/memda/private/live-data/mcp-gateway-snapshots';
  const missingTarget = '/memda/private/live-data/none';
  assert.equal(
    functions1._admitHistoryDirectoryChain(target, boundary, { platform: 'win32', fs: winFs(), home: '/memda' }),
    true,
  );
  assert.throws(
    () => functions1._admitHistoryDirectoryChain('/somewhere/else/snapshots', boundary, { platform: 'win32', fs: winFs(), home: '/memda' }),
    (error) => error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
  );
  assert.equal(
    functions1._admitHistoryDirectoryChain(missingTarget, boundary, {
      platform: 'win32',
      fs: winFs({ missing: [missingTarget] }),
      home: '/memda',
    }),
    false,
    'a genuinely missing chain is still `false`',
  );
  // A junction anywhere in the chain defeats containment.
  assert.throws(
    () => functions1._admitHistoryDirectoryChain(target, boundary, {
      platform: 'win32',
      fs: winFs({ links: ['/memda/private/live-data'] }),
      home: '/memda',
    }),
    (error) => error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
  );
});

test('the win32 walk still refuses a chain outside the profile root', () => {
  assert.throws(
    () => functions1._admitHistoryDirectoryChain('/memda/private/live-data', '/memda/private', { platform: 'win32', fs: winFs(), home: '/elsewhere' }),
    (error) => error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
  );
});

test('the win32 ensure path creates the missing chain without a mode, still through the seam', () => {
  const boundary = '/memda/private';
  const dirPath = '/memda/private/live-data';
  const mkdirs = [];
  const ops = winFs({ missing: [dirPath] });
  ops.mkdirSync = (target, options) => { mkdirs.push([target, options]); };
  assert.equal(functions2._ensurePrivateDirectory(dirPath, boundary, { platform: 'win32', fs: ops, home: '/memda' }), dirPath);
  assert.ok(mkdirs.length >= 1, 'the missing tail is created');
  assert.deepEqual(mkdirs.filter(([, options]) => options !== undefined), [], 'NTFS carries no mode: no mode is passed');
});

test('the posix walk keeps its own uid/not-writable law (0777 refused, 0750 accepted)', () => {
  const home = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  const openDir = path.join(home, '.memda');
  fs.mkdirSync(openDir, { mode: 0o777 });
  fs.chmodSync(openDir, 0o777);
  assert.throws(
    () => functions1._admitHistoryDirectoryChain(openDir, home),
    (error) => error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
    'a group/other-writable chain component is refused, as before',
  );
  assert.throws(
    () => functions2._ensurePrivateDirectory(openDir, home),
    (error) => error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
  );
  // Deliberate deviation from a bare assertPrivate: the walk keeps the Debian user-private-group
  // rule, so a 0750 (pam_umask on such a host) chain is admitted instead of refused.
  fs.chmodSync(openDir, 0o750);
  assert.equal(functions1._admitHistoryDirectoryChain(openDir, home), true);
  fs.chmodSync(openDir, 0o700);
  assert.equal(functions1._admitHistoryDirectoryChain(openDir, home), true);
});

// --- The shell, hooks, ollama and MCP-target seams ---------------
//
// Every win32 branch below is driven from this Linux host: the platform arrives as an injected
// `platform: 'win32'` and the system call as an injected `run`/`resolve`/`spawn`. No PowerShell,
// no taskkill and no Windows host is ever started, and no test sleeps on a production timer.

const localTools = require('../tools/local-tools');
const shellSandbox = require('../coding/shell-sandbox');
const ollamaSetup = require('../llm/ollama-setup');
const platformShell = require('@memda/shared/platform/shell');
const mcpIntegration = require('../lib/mcp-integration');

test('a command string becomes argv once — /bin/bash on posix, the seam\'s PowerShell on win32', () => {
  for (const platform of ['linux', 'darwin']) {
    assert.deepEqual(
      localTools._shellCommandInvocation('echo hi', platform),
      { file: '/bin/bash', args: ['-c', 'echo hi'], dialect: 'sh' },
      `${platform} keeps today's /bin/bash -c invocation`,
    );
  }
  const win = localTools._shellCommandInvocation('echo hi', 'win32');
  assert.equal(win.dialect, 'powershell');
  assert.match(win.file, /powershell\.exe$/i);
  assert.deepEqual(win.args, ['-NoProfile', '-NonInteractive', '-Command', 'echo hi']);
});

test('runShell hands that argv to the spawner with no shell option', async () => {
  const calls = [];
  const runtime = {
    execWithForceKill: async (kind, file, args, options) => {
      calls.push({ kind, file, args, options });
      return { stdout: 'ok', stderr: '' };
    },
  };
  const result = await localTools.runShell({
    command: 'echo hi',
    platform: 'win32',
    sandboxMode: 'unsandboxed',
    runtime,
    timeout_ms: 5000,
  });
  assert.equal(result.stdout, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'file');
  assert.match(calls[0].file, /powershell\.exe$/i);
  assert.deepEqual(calls[0].args, ['-NoProfile', '-NonInteractive', '-Command', 'echo hi']);
  assert.equal('shell' in calls[0].options, false, 'node must not re-parse the string through a shell');
});

test('the foreground stop is the seam\'s — taskkill /T /F on win32, negative pgid on posix', () => {
  const runs = [];
  const run = (file, args, options) => { runs.push({ file, args, options }); return { stdout: '', stderr: '' }; };

  assert.equal(localTools._terminateForegroundProcessTree({}, 'SIGTERM', { platform: 'win32', run }), false);
  assert.deepEqual(runs, [], 'no pid, no system call');

  assert.equal(localTools._terminateForegroundProcessTree({ pid: 4242 }, 'SIGTERM', { platform: 'win32', run }), true);
  assert.deepEqual(runs, [{ file: 'taskkill.exe', args: ['/PID', '4242', '/T', '/F'], options: { windowsHide: true } }]);

  // posix: the same call signals the child's own process group (this repo's own detached-group law).
  assert.equal(localTools._terminateForegroundProcessTree({ pid: 2147483646 }, 'SIGTERM', { platform: 'linux' }), true);
});

test('a background stop routes through the seam on the injected platform', async () => {
  const started = await localTools.runShellBackground({ command: 'echo background; sleep 30', sessionId: 'bg-stop-fixture' });
  assert.equal(started.ok, true);
  assert.ok(started.pid > 0);
  try {
    const runs = [];
    const run = (file, args, options) => { runs.push({ file, args, options }); return { stdout: '', stderr: '' }; };
    const killed = await localTools.bgKill({ resource_id: started.resource_id, platform: 'win32', run });
    assert.equal(killed.ok, true);
    assert.deepEqual(runs, [{ file: 'taskkill.exe', args: ['/PID', String(started.pid), '/T', '/F'], options: { windowsHide: true } }]);
  } finally {
    // Reap for real: the record's own platform (this host's) is used when none is injected.
    await localTools.bgKill({ resource_id: started.resource_id });
    localTools.cleanupBackgroundProcesses({ sessionId: 'bg-stop-fixture' });
  }
});

test('cleanupBackgroundProcesses stays synchronous and reports what it stopped', async () => {
  const started = await localTools.runShellBackground({ command: 'echo background; sleep 30', sessionId: 'cleanup-fixture' });
  const runs = [];
  const result = localTools.cleanupBackgroundProcesses({
    sessionId: 'cleanup-fixture',
    platform: 'win32',
    run: (file, args, options) => { runs.push({ file, args, options }); return { stdout: '', stderr: '' }; },
  });
  assert.ok(result.stopped.some((entry) => entry.resource_id === started.resource_id));
  assert.deepEqual(runs, [{ file: 'taskkill.exe', args: ['/PID', String(started.pid), '/T', '/F'], options: { windowsHide: true } }]);
  assert.ok(!result.stopped.some((entry) => entry.persist), 'records are dropped, not persisted');
  localTools.cleanupBackgroundProcesses({});
});

test('the sandbox probe goes through the seam — no backend exists on win32', () => {
  assert.equal(shellSandbox.detectBackend({ platform: 'win32' }), null);
  const probed = [];
  assert.equal(shellSandbox.detectBackend({ platform: 'linux', hasBin: (bin) => { probed.push(bin); return true; } }), 'bubblewrap');
  assert.equal(shellSandbox.detectBackend({ platform: 'darwin', hasBin: (bin) => { probed.push(bin); return false; } }), null);
  assert.deepEqual(probed, ['bwrap', 'sandbox-exec']);
  // The real probe path (the seam's `where`, not `which`) runs here without throwing, and a name
  // that cannot exist on PATH resolves to null instead of raising ENOENT.
  assert.ok([null, 'bubblewrap', 'seatbelt'].includes(shellSandbox.detectBackend()));
  assert.equal(platformShell.where('memda-no-such-binary'), null);
});

test('the Claude plugin hook entry is exec form and both JS hooks exist', () => {
  const hooksDir = path.join(__dirname, '..', 'integrations', 'claude-plugin', 'hooks');
  const manifest = JSON.parse(fs.readFileSync(path.join(hooksDir, 'hooks.json'), 'utf8'));
  const expected = {
    Stop: '${CLAUDE_PLUGIN_ROOT}/hooks/memda-stop-hook.js',
    PreCompact: '${CLAUDE_PLUGIN_ROOT}/hooks/memda-precompact-hook.js',
  };
  for (const [event, script] of Object.entries(expected)) {
    const entries = manifest.hooks[event].flatMap((group) => group.hooks);
    assert.equal(entries.length, 1, `${event} has exactly one hook`);
    assert.equal(entries[0].type, 'command');
    assert.equal(entries[0].command, 'node', 'exec form: no bash, no shell string');
    assert.deepEqual(entries[0].args, [script]);
  }
  assert.ok(!JSON.stringify(manifest).includes('.sh'), 'no shell script is named by the entry');
  assert.deepEqual(fs.readdirSync(hooksDir).sort(), ['hooks.json', 'memda-precompact-hook.js', 'memda-stop-hook.js']);
});

test('the JS stop hook answers the recorded shell-hook golden on the same stdin', () => {
  const payload = {
    session_id: 'fixture-session',
    transcript_path: '/home/example-user/.memda/projects/fixture.jsonl',
    cwd: '/home/example-user/work',
    hook_event_name: 'Stop',
    stop_hook_active: false,
  };
  const hook = path.join(__dirname, '..', 'integrations', 'claude-plugin', 'hooks', 'memda-stop-hook.js');
  const stdout = require('node:child_process').execFileSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.deepEqual(JSON.parse(stdout), {
    ok: true,
    action: 'stop_delegated_to_ctm',
    harness: 'claude-code',
    reason: 'ctm_change_feed_owns_coding_transcripts',
  });
});

test('startOllamaServer spawns the resolved program with the seam\'s survivor options', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true });
  const spawns = [];
  const spawnStub = (file, args, options) => {
    spawns.push({ file, args, options });
    return { unref() {}, on() {}, once() {} };
  };
  try {
    await ollamaSetup.startOllamaServer(null, {
      platform: 'win32',
      resolve: (name, args, opts) => ({ file: 'C:\\Program Files\\Ollama\\ollama.exe', args, verbatim: false, platform: opts.platform }),
      spawn: spawnStub,
    });
    assert.equal(spawns[0].file, 'C:\\Program Files\\Ollama\\ollama.exe', 'a resolved absolute path, never a bare name');
    assert.deepEqual(spawns[0].args, ['serve']);
    assert.equal(spawns[0].options.detached, true, 'survivorOptions: the server outlives its parent');
    assert.equal(spawns[0].options.windowsHide, true);
    assert.equal('windowsVerbatimArguments' in spawns[0].options, false);

    spawns.length = 0;
    await ollamaSetup.startOllamaServer(null, {
      platform: 'win32',
      resolve: (name, args) => ({ file: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', '"ollama serve"'], verbatim: true }),
      spawn: spawnStub,
    });
    assert.equal(spawns[0].options.windowsVerbatimArguments, true, 'a .cmd shim keeps its verbatim command line');

    spawns.length = 0;
    await ollamaSetup.startOllamaServer(null, {
      platform: 'linux',
      resolve: (name, args) => ({ file: '/usr/local/bin/ollama', args, verbatim: false }),
      spawn: spawnStub,
    });
    assert.equal(spawns[0].options.detached, true, 'posix keeps today\'s detached server');
    assert.equal('windowsHide' in spawns[0].options, false);

    await assert.rejects(
      () => ollamaSetup.startOllamaServer(null, {
        platform: 'win32',
        resolve: () => { const error = new Error('ollama not found on PATH'); error.code = 'COMMAND_NOT_FOUND'; throw error; },
        spawn: spawnStub,
      }),
      (error) => error.code === 'COMMAND_NOT_FOUND',
      'a missing ollama is a resolve refusal, not a bare ChildProcess error',
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the MCP target table drops the macOS Claude Desktop path on win32 only', () => {
  const ids = (platform) => mcpIntegration.mcpTargetsForPlatform(platform).map((target) => target.id);
  assert.deepEqual(mcpIntegration.MCP_TARGETS.find((target) => target.id === 'claude-desktop').platforms, ['darwin']);
  assert.deepEqual(ids('win32'), ['claude-code-user', 'claude-code-project', 'codex', 'cursor', 'windsurf']);
  assert.ok(ids('linux').includes('claude-desktop'), 'the posix table is unchanged');
  assert.deepEqual(ids('linux'), ids('darwin'));
  assert.deepEqual(ids(process.platform), mcpIntegration.MCP_TARGETS.map((target) => target.id));
  assert.equal(Object.keys(mcpIntegration.MCP_TARGET_CLIENTS).length, mcpIntegration.MCP_TARGETS.length);
});

test('the win32 port snapshot asks the seam once per port of interest, never a listing command', async () => {
  const portDetector = require('../tools/port-detector');
  const procInfo = require('@memda/shared/platform/proc-info');
  const runs = [];
  const run = async (file, args, options) => {
    runs.push({ file, args, options });
    // Only port 5173 has a listener on this fake host.
    return { stdout: options.env.MEMDA_PORT === '5173' ? '4242\n' : '', stderr: '' };
  };
  const ports = await portDetector.getListeningPorts({ ports: [5173, 8080], platform: 'win32', run });
  assert.deepEqual([...ports], [5173], 'a port with no listening pid is not reported');
  assert.equal(runs.length, 2, 'one seam lookup per port of interest');
  assert.deepEqual(runs.map((call) => call.options.env.MEMDA_PORT), ['5173', '8080']);
  for (const call of runs) {
    assert.match(call.file, /powershell\.exe$/i);
    assert.deepEqual(call.args, ['-NoProfile', '-NonInteractive', '-Command', procInfo.LISTEN_SCRIPT]);
    assert.equal(call.options.windowsHide, true);
  }
  const noPortsRuns = runs.length;
  assert.deepEqual([...await portDetector.getListeningPorts({ platform: 'win32', run })], [], 'win32 with no ports of interest detects nothing');
  assert.equal(runs.length, noPortsRuns, 'and runs no command');
  assert.equal(typeof portDetector.getListeningPorts({ platform: 'linux', run: async () => ({ stdout: '' }) }).then, 'function',
    'the port snapshot is asynchronous on every platform (the middleware awaits it)');
});

test('posix keeps today\'s single listing call and parse (no per-port probe on the run_shell path)', async () => {
  const portDetector = require('../tools/port-detector');
  const calls = [];
  const run = async (file, args) => {
    calls.push({ file, args });
    return { stdout: 'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\nLISTEN 0 128 127.0.0.1:3000 0.0.0.0:*\nLISTEN 0 128 [::]:5432 0.0.0.0:*\n', stderr: '' };
  };
  const ports = await portDetector.getListeningPorts({ platform: 'linux', run });
  assert.deepEqual([...ports].sort((a, b) => a - b), [3000, 5432]);
  assert.deepEqual(calls, [{ file: 'ss', args: ['-tlnp'] }], 'exactly one listing call, unchanged');
});

test('win32 reports every Apple-only source unavailable with reason platform, reading nothing', () => {
  const { getLiveCapabilities } = require('../runtime/live-capabilities');
  const platformCapabilities = require('@memda/shared/platform/capabilities').platformCapabilities;
  assert.equal(platformCapabilities({ platform: 'win32' }).appleAutomation, false, 'the seam is the authority');
  assert.equal(platformCapabilities({ platform: 'darwin' }).appleAutomation, true);

  let existsCalls = 0;
  const fsStub = {
    existsSync: () => { existsCalls += 1; return false; },
    statSync: () => { throw new Error('ENOENT: fixture path'); },
    accessSync: () => { throw new Error('ENOENT: fixture path'); },
    constants: { R_OK: 4 },
  };
  const opts = {
    lane: 'chat',
    env: {},
    slackMcp: { loadToken: () => null },
    gwsSetup: { listAccounts: () => [], getGwsProfiles: () => [], isGwsInstalled: () => false },
    imessageDbPath: '/fixture/Messages/chat.db',
    fs: fsStub,
    getConnection: () => null,
  };

  const win = getLiveCapabilities({ ...opts, platform: 'win32' });
  assert.equal(win.capabilities.macos.available, false);
  assert.equal(win.capabilities.macos.reason, 'platform');
  assert.equal(win.capabilities.macos.calendar, false);
  assert.equal(win.capabilities.imessage.available, false);
  assert.equal(win.capabilities.imessage.reason, 'platform');
  assert.equal(win.capabilities.imessage.connected, false);
  assert.equal(win.summary.imessage, 'unavailable');
  assert.equal(win.summary.calendar, 'unavailable');
  assert.equal(existsCalls, 0, 'no private path is even probed when the platform is the reason');
  assert.deepEqual(win.errors, []);

  // The seam is the authority, and it answers for every platform without Apple automation — Linux
  // included, so Linux states the reason too (it is a fact about the platform, not a probe result).
  // darwin is the only platform whose report is unchanged: no `reason` key exists there at all.
  const linux = getLiveCapabilities({ ...opts, platform: 'linux' });
  assert.equal(linux.capabilities.macos.available, false);
  assert.equal(linux.capabilities.macos.reason, 'platform');
  assert.equal(linux.capabilities.imessage.reason, 'platform');
  const darwin = getLiveCapabilities({ ...opts, platform: 'darwin' });
  assert.equal(darwin.capabilities.macos.available, true);
  assert.equal('reason' in darwin.capabilities.macos, false);
  assert.equal('reason' in darwin.capabilities.imessage, false);
});
