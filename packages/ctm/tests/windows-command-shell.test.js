'use strict';
// Native Windows support:
// "one shell choice for every command CTM runs" — the four remaining sites that picked their own
// shell (process-launch, hook-executor, hub-bridge-ops exec,
// auto-approval-verifier) now all route through packages/shared/platform/shell.js `userCommandInvocation`.
//
// Every assertion here exercises the win32 branch from a Linux host by passing `{ platform: 'win32' }`
// (the seam is a pure function of its inputs) — no PowerShell is ever executed. The POSIX branch is
// asserted byte-identical to the literal it replaced.
//
// No test in this file binds a socket, so there is no literal `.listen(` anywhere.

const { test, describe, mock } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');

const ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.resolve(ROOT, '../..');
const SHARED_DIR = projectDirs(REPO_ROOT)['shared-storage'];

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

// A minimal EventEmitter stand-in for a spawned child, good enough for the three spawn() consumers
// under test (hook-executor, hub-bridge-ops exec, auto-approval-verifier).
function fakeChild({ pid = 4242 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.write = () => true;
  child.stdin.end = () => {};
  child.kill = () => true;
  return child;
}

// The one assertion that is host-independent: userCommandInvocation's win32 program is *a* PowerShell
// (pwsh.exe when PATH has it, else the fixed Windows PowerShell path). Its argv shape is exact.
function assertPowerShell(argv, command) {
  assert.deepStrictEqual(argv, ['-NoProfile', '-NonInteractive', '-Command', command]);
}

// The process-launch exec path through the seam is asserted in tests-integration/process-launch.test.js:
// it stubs node:child_process, which makes it an integration-tier test.

// ── lib/hook-executor.js ────────────────────────────────────────────────────────────────────

describe('hook-executor.runHook spawns through the shell seam', () => {
  const { runHook } = require('../lib/hook-executor');

  test('POSIX default: /bin/sh -c <command>', async () => {
    let cap;
    const stub = (file, args, opts) => { cap = { file, args, opts, child: fakeChild() }; return cap.child; };
    const promise = runHook({ command: 'echo hi', spawn: stub });
    await new Promise((r) => setImmediate(r));
    cap.child.emit('close', 0, null);
    const result = await promise;
    assert.strictEqual(cap.file, '/bin/sh');
    assert.deepStrictEqual(cap.args, ['-c', 'echo hi']);
    assert.strictEqual(result.ok, true);
  });

  test('win32: PowerShell -Command <command>', async () => {
    let cap;
    const stub = (file, args, opts) => { cap = { file, args, opts, child: fakeChild() }; return cap.child; };
    const promise = runHook({ command: 'echo hi', platform: 'win32', spawn: stub });
    await new Promise((r) => setImmediate(r));
    cap.child.emit('close', 0, null);
    await promise;
    assert.match(cap.file, /powershell\.exe$/i);
    assertPowerShell(cap.args, 'echo hi');
  });

  test('timeout kills the TREE through the injected seam (killTree), never a bare child.kill', async () => {
    const killed = [];
    let firstKill;
    const killedOnce = new Promise((r) => { firstKill = r; });
    const killTreeSpy = (pid, opts) => { killed.push({ pid, opts }); firstKill(); return Promise.resolve({ ok: true }); };
    let child;
    const stub = (file, args, opts) => { child = fakeChild({ pid: 777 }); return child; };
    mock.timers.enable({ apis: ['setTimeout'] });
    let promise;
    try {
      promise = runHook({ command: 'sleep 999', spawn: stub, killTree: killTreeSpy });
      mock.timers.tick(10_000); // the hook's own default deadline
      await killedOnce;
    } finally {
      mock.timers.reset();
    }
    assert.ok(killed.length >= 1, 'killTree must be called on timeout');
    assert.strictEqual(killed[0].pid, 777);
    child.emit('close', null, 'SIGTERM');
    const result = await promise;
    assert.strictEqual(result.timedOut, true);
    assert.strictEqual(result.ok, false);
  });
});

// ── lib/hub-bridge-ops.js createExecOp ─────────────────────────────────────────────────────

describe('hub-bridge exec op: shell comes from the seam, result reports `shell`', () => {
  const { createExecOp } = require('../lib/hub-bridge-ops');

  function makeOp({ platform, capture }) {
    return createExecOp({
      platform,
      spawn: (file, args, opts) => {
        capture.file = file; capture.args = args; capture.opts = opts;
        capture.child = fakeChild();
        return capture.child;
      },
      homedir: () => '/tmp',
      fsPromises: { stat: async () => ({ isDirectory: () => true }) },
      kill: () => {},
      now: () => 0,
    });
  }

  async function run(op, command, capture) {
    const promise = op.run({ command, cwd: '/tmp' });
    // run() awaits a stat before spawning; settle the child on the next tick.
    await new Promise((r) => setImmediate(r));
    capture.child.emit('close', 0, null);
    return promise;
  }

  test('POSIX (linux): login shell /bin/bash -lc <command>, shell === sh', async () => {
    const capture = {};
    const op = makeOp({ platform: 'linux', capture });
    const result = await run(op, 'echo hi', capture);
    assert.strictEqual(capture.file, '/bin/bash');
    assert.deepStrictEqual(capture.args, ['-lc', 'echo hi']);
    assert.strictEqual(result.shell, 'sh');
  });

  test('POSIX (darwin): login shell /bin/zsh -lc <command>, shell === sh', async () => {
    const capture = {};
    const op = makeOp({ platform: 'darwin', capture });
    const result = await run(op, 'echo hi', capture);
    assert.strictEqual(capture.file, '/bin/zsh');
    assert.deepStrictEqual(capture.args, ['-lc', 'echo hi']);
    assert.strictEqual(result.shell, 'sh');
  });

  test('win32: PowerShell -Command <command>, shell === powershell', async () => {
    const capture = {};
    const op = makeOp({ platform: 'win32', capture });
    const result = await run(op, 'echo hi', capture);
    assert.match(capture.file, /powershell\.exe$/i);
    assertPowerShell(capture.args, 'echo hi');
    assert.strictEqual(result.shell, 'powershell');
  });
});

// ── lib/auto-approval-verifier.js runVerifier ──────────────────────────────────────────────

describe('auto-approval verifier: shell-parse fallback goes through the seam', () => {
  const { runVerifier } = require('../lib/auto-approval-verifier');

  test('win32, string command (shell parse): PowerShell -Command <command>', async () => {
    let cap;
    const stub = (file, args, opts) => { cap = { file, args, opts, child: fakeChild() }; return cap.child; };
    const promise = runVerifier({ command: 'echo hi', payload: '{}', platform: 'win32', spawn: stub });
    await new Promise((r) => setImmediate(r));
    cap.child.emit('close', 0, null);
    await promise;
    assert.match(cap.file, /powershell\.exe$/i);
    assertPowerShell(cap.args, 'echo hi');
  });

  test('argv path is unchanged: an explicit args array spawns the program directly', async () => {
    let cap;
    const stub = (file, args, opts) => { cap = { file, args, opts, child: fakeChild() }; return cap.child; };
    const promise = runVerifier({
      command: '/usr/bin/verify', args: ['--json'], payload: '{}', platform: 'win32', spawn: stub,
    });
    await new Promise((r) => setImmediate(r));
    cap.child.emit('close', 0, null);
    await promise;
    assert.strictEqual(cap.file, '/usr/bin/verify');
    assert.deepStrictEqual(cap.args, ['--json']);
  });
});

// ── caller audit — no runtime module passes `exec` a string our code built ────────────────

describe('caller audit: process-launch exec call sites', () => {
  // Audit: no runtime importer of lib/process-launch calls its `exec`/`execSync`; every
  // `.exec(` in those files is RegExp.prototype.exec or session-resource-sampler's injected argv-form
  // execFile runner. The guard below keeps it that way: a module that binds process-launch's exec fails.
  function runtimeJsFiles() {
    const out = [];
    for (const dir of ['lib', 'server']) {
      const walk = (abs) => {
        for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
          if (entry.name === 'node_modules') continue;
          const p = path.join(abs, entry.name);
          if (entry.isDirectory()) walk(p);
          else if (entry.name.endsWith('.js')) out.push(p);
        }
      };
      walk(path.join(ROOT, dir));
    }
    return out;
  }

  function importers() {
    const list = [];
    for (const abs of runtimeJsFiles()) {
      const text = fs.readFileSync(abs, 'utf8');
      if (/require\(\s*['"][^'"]*process-launch['"]\s*\)/.test(text)) list.push({ rel: path.relative(ROOT, abs), text });
    }
    return list;
  }

  test('no runtime module binds exec / execSync from lib/process-launch', () => {
    const offenders = [];
    for (const { rel, text } of importers()) {
      // require('...process-launch').exec  |  require('...process-launch').execSync
      if (/require\(\s*['"][^'"]*process-launch['"]\s*\)\s*\.\s*(exec|execSync)\b/.test(text)) {
        offenders.push(`${rel}: require(...process-launch).exec*`);
      }
      // const { exec, execSync } = require('...process-launch')  (name may be aliased: `exec: x`)
      const destructured = text.match(/const\s*\{([^}]*)\}\s*=\s*require\(\s*['"][^'"]*process-launch['"]\s*\)/g) || [];
      for (const decl of destructured) {
        const names = decl.slice(decl.indexOf('{') + 1, decl.lastIndexOf('}'))
          .split(',').map((s) => s.split(':')[0].trim());
        if (names.includes('exec') || names.includes('execSync')) offenders.push(`${rel}: destructured exec/execSync`);
      }
    }
    assert.deepStrictEqual(offenders, [], 'process-launch.exec must never be bound by a runtime module');
  });
});

// ── Child processes are stopped through the platform seam ─────────────────────────────────────────

const os = require('node:os');
// The sibling project's directory is resolved, never spelled (layout-literal-lint: a test file must
// not literalise the tools/memda-oss layout, which moves packages/agent/ to packages/agent/).
const { resolveAgentDir } = require('@memda/shared/repo-root.js');
const AGENT_DIR = resolveAgentDir(__dirname);

// The audited call sites. Every one of them must reach the platform seam and
// must no longer carry a raw negative-pid group kill.
const S7_TO_S11 = [
  'workers/spawn-broker-process.js',
  'lib/background-stop.js',
  'git-utils.js',
  'lib/landing/train.js',
  'lib/landing/warm-child.js',
  'lib/login-tripwire.js',
  'lib/native-lead-settings-client.js',
  'lib/browser-use-adapter/init/01.js',
  'lib/microsoft-dev-tunnel-setup.js',
  'bin/probe-refusal-scope.js',
  'lib/lint-watch.js',
];

// The registration sites: every one of them registers its stop through
// onShutdownRequest (the entry scripts are checked from source, which is what the AC allows).
const SHUTDOWN_REQUEST_FILES = [
  'server/init/12.js',
  'lib/model-proxy/proxy-cli.js',
  'lib/oauth-proxy-supervisor.js',
  'bin/box-forward.js',
  path.join(AGENT_DIR, 'agent.js'),
  path.join(AGENT_DIR, 'workers', 'brain-owner-worker.js'),
  path.join(AGENT_DIR, 'workers', 'mcp-gateway-process.js'),
];

// The seam's own resolved path, never a literal 'packages/shared/platform/process-tree.js' spelling: the
// export's cross-package-require codemod rewrites a REAL require of this file from
// `../../shared/platform/process-tree.js` to `@memda/shared/platform/process-tree.js`, which a
// `packages/shared/platform...` regex no longer matches -- but the export's SEPARATE generic path-literal
// rewriter, seeing the SAME bare substring sitting in a regex rather than a require() call, rewrites
// it to `packages/shared/platform/process-tree.js` instead (a plain directory-rename, not the
// cross-package convention), landing on a THIRD spelling that matches neither tree. Resolving the
// call site by hand (resolveSeamSpecifier, above -- never require()/require.resolve() on a computed
// argument) sidesteps all three spellings at once.
const PROCESS_TREE_SEAM = fs.realpathSync(path.join(REPO_ROOT, SHARED_DIR, 'platform', 'process-tree.js'));

function readRepoFile(rel) {
  return fs.readFileSync(path.isAbsolute(rel) ? rel : path.join(ROOT, rel), 'utf8');
}

// Does `rel`'s source contain a require() call that resolves to the process-tree seam, whatever
// spelling this tree's export rewrite gave it? Every string-literal require() specifier in the file
// is resolved from the file's own location (resolveSeamSpecifier's hand-rolled algorithm, including
// the @memda/* workspace-package case); a specifier that fails to resolve (a builtin, a package name
// with no match here) is skipped rather than failing the whole scan.
function fileRequiresSeam(rel) {
  const abs = path.isAbsolute(rel) ? rel : path.join(ROOT, rel);
  const text = fs.readFileSync(abs, 'utf8');
  for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const resolved = resolveSeamSpecifier(abs, m[1], REPO_ROOT, SHARED_DIR);
    if (resolved === PROCESS_TREE_SEAM) return true;
  }
  return false;
}

describe('the process-tree site census — every site routes through the platform seam', () => {
  test('no owned file still calls process.kill(-', () => {
    const offenders = [];
    for (const rel of S7_TO_S11) {
      const text = readRepoFile(rel);
      text.split('\n').forEach((line, index) => {
        if (/process\.kill\(-/.test(line)) offenders.push(`${rel}:${index + 1}`);
      });
    }
    assert.deepStrictEqual(offenders, [], 'a negative-pid group kill throws on win32 — it must go through killTree');
  });

  test('every owned file requires packages/shared/platform/process-tree.js', () => {
    const missing = S7_TO_S11.filter((rel) => !fileRequiresSeam(rel));
    assert.deepStrictEqual(missing, []);
  });

  test('lint-watch.js has no local platform check left', () => {
    const text = readRepoFile('lib/lint-watch.js');
    assert.doesNotMatch(text, /platform\s*[!=]==?\s*['"]win32['"]/, 'the local win32 branch was deleted; only the seam branches now');
  });
});

describe('background-stop.js win32 is ONE tree kill, with no grace timer', () => {
  const { stopBackgroundTask, evalNeedle } = require('../lib/background-stop');

  const AGENT = 51583;
  const SHELL = 44398;
  const START = 'Mon Oct 26 17:58:01 2026';
  const LABEL = 'node tools/bounded.js --deadline-ms 5400000 -- bash tools/test-gate.sh --commit';

  function rows() {
    return [
      { pid: AGENT, ppid: 1, pgid: AGENT, startedAt: START, command: '/home/example-user/.local/bin/claude --continue' },
      { pid: SHELL, ppid: AGENT, pgid: SHELL, startedAt: START, command: `/bin/zsh -c ${evalNeedle(LABEL)}' < /dev/null` },
    ];
  }

  test('win32: killTree(pid) is the whole ladder — no POSIX group signal, no sleep', async () => {
    const killCalls = [];
    const treeCalls = [];
    const slept = [];
    mock.timers.enable({ apis: ['setTimeout'] });
    let result;
    try {
      result = await stopBackgroundTask({
        readRows: async () => rows(),
        kill: (pid, signal) => { killCalls.push([pid, signal]); },
        killTree: (pid, options) => { treeCalls.push([pid, options]); return Promise.resolve({ ok: true, method: 'taskkill', forced: true }); },
        platform: 'win32',
        agentPid: AGENT,
        label: LABEL,
        graceMs: 5000,
        sleep: (ms) => { slept.push(ms); return Promise.resolve(); },
      });
      mock.timers.tick(60000); // anything the ladder armed would have fired by now
    } finally {
      mock.timers.reset();
    }
    assert.deepStrictEqual(treeCalls, [[SHELL, { signal: 'SIGTERM', platform: 'win32' }]], 'killTree targets the resolved target pid');
    assert.deepStrictEqual(killCalls, [], 'win32 never takes the POSIX process-group path');
    assert.deepStrictEqual(slept, [], 'no grace timer on a platform with no graceful first step');
    assert.deepStrictEqual(result.signalled, ['SIGTERM']);
    assert.deepStrictEqual(result.survivors, []);
    assert.strictEqual(result.absent, false);
  });

  test('POSIX (linux) is unchanged: group SIGTERM, grace, group SIGKILL, survivors reported', async () => {
    const killCalls = [];
    const slept = [];
    const result = await stopBackgroundTask({
      readRows: async () => rows(),
      kill: (pid, signal) => { killCalls.push([pid, signal]); },
      killTree: () => { throw new Error('the POSIX path must not reach the seam'); },
      platform: 'linux',
      agentPid: AGENT,
      label: LABEL,
      graceMs: 250,
      sleep: (ms) => { slept.push(ms); return Promise.resolve(); },
    });
    assert.deepStrictEqual(killCalls, [[-SHELL, 'SIGTERM'], [-SHELL, 'SIGKILL']]);
    assert.deepStrictEqual(slept, [250]);
    assert.deepStrictEqual(result.signalled, ['SIGTERM', 'SIGKILL']);
    assert.deepStrictEqual(result.survivors.map((s) => s.pid), [SHELL]);
  });
});

describe('git-utils.js routes the git group stop through killTree(child.pid)', () => {
  const { _runGitSpawn } = require('../git-utils');

  test('win32: the abort path calls the injected killTree with the git child pid', async () => {
    const kills = [];
    let spawned = null;
    let spawnedResolve; const spawnedP = new Promise((resolve) => { spawnedResolve = resolve; });
    const child = fakeChild({ pid: 5150 });
    const controller = new AbortController();
    const promise = _runGitSpawn(ROOT, ['--version'], 1024, {
      platform: 'win32',
      killTree: (pid, options) => { kills.push([pid, options]); return Promise.resolve({ ok: true }); },
      spawn: (file, args, opts) => { spawned = { file, args, opts }; spawnedResolve(); return child; },
      signal: controller.signal,
      timeoutMs: 60000,
    });
    await spawnedP; // the probe semaphore hands the callback an async turn; no timer involved
    controller.abort(); // the cancel path: one SIGTERM to the tree, no waiting on a real clock
    child.emit('close', null, 'SIGTERM');
    await promise.catch(() => {});
    assert.strictEqual(spawned.file, 'git');
    assert.strictEqual(spawned.opts.detached, false, 'win32 spawn options come from attachedGroupOptions()');
    assert.strictEqual(spawned.opts.windowsHide, true);
    assert.deepStrictEqual(kills, [[5150, { signal: 'SIGTERM', platform: 'win32' }]]);
  });

  test('POSIX (linux): the same path keeps the detached group and still reaches the seam', async () => {
    const kills = [];
    let spawned = null;
    let spawnedResolve; const spawnedP = new Promise((resolve) => { spawnedResolve = resolve; });
    const child = fakeChild({ pid: 5151 });
    const controller = new AbortController();
    const promise = _runGitSpawn(ROOT, ['--version'], 1024, {
      killTree: (pid, options) => { kills.push([pid, options]); return Promise.resolve({ ok: true }); },
      spawn: (file, args, opts) => { spawned = { file, args, opts }; spawnedResolve(); return child; },
      signal: controller.signal,
      timeoutMs: 60000,
    });
    await spawnedP;
    controller.abort();
    child.emit('close', null, 'SIGTERM');
    await promise.catch(() => {});
    assert.strictEqual(spawned.opts.detached, true);
    assert.deepStrictEqual(kills, [[5151, { signal: 'SIGTERM', platform: process.platform }]]);
  });
});

describe('the shutdown sites register through onShutdownRequest', () => {
  test('every child file registers its stop through the seam', () => {
    for (const rel of SHUTDOWN_REQUEST_FILES) {
      const text = readRepoFile(rel);
      assert.match(text, /onShutdownRequest\(/, `${rel} must register through onShutdownRequest`);
      assert.ok(fileRequiresSeam(rel), `${rel} must require packages/shared/platform/process-tree.js`);
    }
  });

  test('the server asks its own child to stop before it stops the tree', async () => {
    const { createMemdaSupervisor } = require('../lib/memda-supervisor');
    const configDir = path.join(os.tmpdir(), `ctm-supervisor-${process.pid}`);
    fs.mkdirSync(configDir, { recursive: true });
    const CHILD_PID = 7001;
    const spawnedChild = fakeChild({ pid: CHILD_PID });
    spawnedChild.unref = () => {};
    const order = [];
    const supervisor = createMemdaSupervisor({
      ctmDir: ROOT,
      configDir,
      memdaPort: 49879,
      isDisabled: () => false,
      mcpMonitorIntervalMs: 60000,
      mcpReadyTimeoutMs: 0,
      telemetry: { track() {} },
      lifecycleJournalPath: path.join(configDir, 'lifecycle.jsonl'),
      nativeDeps: { async check() { return { ok: true }; }, async rebuild() { return { ok: true }; }, shouldRebuild() { return false; } },
      spawnProcess: () => spawnedChild,
      processOps: {
        pid: 1000,
        platform: 'win32',
        kill(pid, signal) {
          order.push(['kill', pid, signal]);
          if (signal === 0) return;
          throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
        },
        killTree(pid, options) { order.push(['killTree', pid, options.signal, options.platform]); return Promise.resolve({ ok: true }); },
        requestShutdown(child, options) { order.push(['requestShutdown', child && child.pid, options.platform]); return true; },
        async findPidsByExactCommand() { return []; },
        async findListeningPidsByExactCommand() { return []; },
        async listPidsWithPpid() { return []; },
      },
    });
    try {
      supervisor.spawnMemda('unit-supervisor');
      await supervisor.killAll(0);
    } finally {
      supervisor.stopMcpReadinessMonitor();
      fs.rmSync(configDir, { recursive: true, force: true });
    }
    const requestIndex = order.findIndex((call) => call[0] === 'requestShutdown');
    const treeIndex = order.findIndex((call) => call[0] === 'killTree');
    assert.ok(requestIndex >= 0, `the child must be asked to stop; got ${JSON.stringify(order)}`);
    assert.deepStrictEqual(order[requestIndex], ['requestShutdown', CHILD_PID, 'win32']);
    assert.ok(treeIndex > requestIndex, 'killTree follows the request');
    assert.deepStrictEqual(order[treeIndex], ['killTree', CHILD_PID, 'SIGTERM', 'win32']);
    assert.ok(
      order.some((call) => call[0] === 'killTree' && call[2] === 'SIGKILL'),
      'the existing escalation to SIGKILL is unchanged',
    );
  });
});

describe('the SIGUSR2 CPU-profile toggle is gated on the capability', () => {
  test('server/init/05.js registers SIGUSR2 only under platformCapabilities().gracefulSignal', () => {
    const text = readRepoFile('server/init/05.js');
    assert.match(
      text,
      /if \(platformCapabilities\(\)\.gracefulSignal\) \{\s*\n\s*process\.on\('SIGUSR2'/,
      'the SIGUSR2 registration must sit behind the capability',
    );
  });
});

// The native-lead inspector's ownership proof is the GROUP signal itself, so the
// seam gives it a group-only signal: ESRCH and EPERM come back as distinct codes and no bare pid is signalled.
describe('signalGroup: the owned group only, synchronously, no pid fallback', () => {
  const { signalGroup } = require('@memda/shared/platform/process-tree.js');
  for (const code of ['ESRCH', 'EPERM']) {
    test(`POSIX ${code} is reported and nothing else is signalled`, () => {
      const kills = [];
      const restore = mock.method(process, 'kill', (pid, signal) => {
        kills.push([pid, signal]);
        throw Object.assign(new Error(code), { code });
      });
      try {
        assert.deepStrictEqual(signalGroup(4321, { signal: 'SIGKILL', platform: 'linux' }), { ok: false, code });
      } finally {
        restore.mock.restore();
      }
      assert.deepStrictEqual(kills, [[-4321, 'SIGKILL']]);
    });
  }
  test('POSIX success signals -pid once; win32 and a bad pid signal nothing', () => {
    const kills = [];
    const restore = mock.method(process, 'kill', (pid, signal) => { kills.push([pid, signal]); return true; });
    try {
      assert.deepStrictEqual(signalGroup(4321, { signal: 'SIGKILL', platform: 'linux' }), { ok: true });
      assert.deepStrictEqual(signalGroup(4321, { platform: 'win32' }), { ok: false, code: 'ENOTSUP' });
      assert.deepStrictEqual(signalGroup(0, { platform: 'linux' }), { ok: false, code: 'EINVAL' });
    } finally {
      restore.mock.restore();
    }
    assert.deepStrictEqual(kills, [[-4321, 'SIGKILL']]);
  });
});

// ── win32 environment names are case-insensitive ──────────────────────────────────────────────────
//
// On win32 `const copy = { ...process.env }` has the key `Path`, not `PATH`
// (`copy.PATH === undefined`), so `resolveCommand('claude', [], { platform: 'win32', env: copy })`
// threw COMMAND_NOT_FOUND while the same call with `process.env` found
// `…\.local\bin\claude.exe` — the canary builds its launch env exactly this way. Windows reads
// environment NAMES case-insensitively; a plain object copy does not. The seam now folds the name on
// win32, and the POSIX branch is byte-for-byte unchanged.
describe('where()/resolveCommand() read win32 env names case-insensitively', () => {
  const { where, resolveCommand } = require('@memda/shared/platform/shell.js');
  // A statSync seam that maps win32 separators onto the real filesystem, so a Linux host resolves a
  // REAL temp dir the way tests/windows-terminal-host.test.js drives this same seam.
  const win32StatFs = { statSync: (target) => fs.statSync(String(target).replace(/\\/g, '/')) };
  const mkDir = (t, prefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  test('win32 finds <dir>\\claude.exe when the key is `Path` (a copied env)', (t) => {
    const dir = mkDir(t, 'ctm-path-');
    fs.writeFileSync(path.join(dir, 'claude.exe'), '// shim\n');
    // Exactly what `{ ...process.env }` looks like on win32: `Path`, never `PATH`.
    const env = { Path: dir, PATHEXT: '.EXE' };
    assert.equal(env.PATH, undefined, 'the copy has no uppercase PATH');
    assert.equal(where('claude', { platform: 'win32', env, fs: win32StatFs }), path.win32.join(dir, 'claude.exe'));
    assert.equal(
      resolveCommand('claude', [], { platform: 'win32', env, fs: win32StatFs }).file,
      path.win32.join(dir, 'claude.exe'),
      'the launch resolver finds it through the copied env too',
    );
  });

  test('win32 honours a mixed-case `PathExt`', (t) => {
    const dir = mkDir(t, 'ctm-pathext-');
    // A non-default extension: only a READ `PathExt` finds it (the cmd.exe defaults carry no `.ps1`).
    fs.writeFileSync(path.join(dir, 'claude.ps1'), '// shim\n');
    const env = { Path: dir, PathExt: '.ps1' };
    assert.equal(where('claude', { platform: 'win32', env, fs: win32StatFs }), path.win32.join(dir, 'claude.ps1'));
  });

  test('win32 still finds nothing when no extension candidate exists', (t) => {
    const dir = mkDir(t, 'ctm-miss-');
    const env = { Path: dir, PATHEXT: '.EXE' };
    assert.equal(where('claude', { platform: 'win32', env, fs: win32StatFs }), null);
  });

  test('POSIX stays case-sensitive: a `Path`-only env finds nothing', (t) => {
    const dir = mkDir(t, 'ctm-posix-');
    fs.writeFileSync(path.join(dir, 'claude'), '# shim\n');
    const env = { Path: dir }; // no PATH: POSIX must NOT fold the name
    assert.equal(where('claude', { platform: 'linux', env }), null);
  });
});

// ── An extension-less win32 path is only launchable as a PE image ─────────────────────────────────
//
// `npm install -g` leaves `codex` (a POSIX `#!/bin/sh` shim) BESIDE `codex.cmd` in the npm prefix.
// The extension-less path reached node-pty unwrapped and CreateProcess died with Win32 error 193
// (ERROR_BAD_EXE_FORMAT). `resolveCommand` now refuses an extension-less non-PE path and prefers the
// launchable PATHEXT sibling; a real extension-less PE launcher is returned unchanged. The win32
// branch is driven from Linux by mapping win32 separators onto real temp files (the pattern the
// block above already uses); no PowerShell and no process runs.
describe('an extension-less win32 path is only launchable as a PE image', () => {
  const { resolveCommand } = require('@memda/shared/platform/shell.js');
  const slash = (target) => String(target).replace(/\\/g, '/');
  const win32Fs = () => ({
    statSync: (target, ...rest) => fs.statSync(slash(target), ...rest),
    readdirSync: (target) => fs.readdirSync(slash(target)),
    openSync: (target, ...rest) => fs.openSync(slash(target), ...rest),
    readSync: fs.readSync,
    closeSync: fs.closeSync,
  });
  const mkDir = (t, prefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const write = (dir, name, content) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    fs.chmodSync(file, 0o755);
    return file;
  };
  const ENV = { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };

  test('an extension-less non-PE path with a `.cmd` sibling is wrapped for %ComSpec%', (t) => {
    const dir = mkDir(t, 'ctm-sibling-');
    write(dir, 'codex', '#!/bin/sh\nexit 0\n');
    write(dir, 'codex.cmd', '@ECHO off\r\n');
    const shim = path.win32.join(dir, 'codex'); // the extension-less path the cache used to publish
    const resolved = resolveCommand(shim, ['resume', 'x'], { platform: 'win32', env: ENV, fs: win32Fs() });
    assert.strictEqual(resolved.file, ENV.ComSpec);
    assert.deepStrictEqual(resolved.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.match(resolved.args[3], /codex\.cmd /u, 'the line names the launchable sibling');
    assert.strictEqual(resolved.verbatim, true);
  });

  test('an extension-less non-PE path with NO sibling is refused, never handed to the PTY', (t) => {
    const dir = mkDir(t, 'ctm-nosibling-');
    write(dir, 'codex', '#!/bin/sh\nexit 0\n');
    const shim = path.win32.join(dir, 'codex');
    assert.throws(
      () => resolveCommand(shim, [], { platform: 'win32', env: ENV, fs: win32Fs() }),
      (error) => {
        assert.strictEqual(error.code, 'NOT_A_WIN32_EXECUTABLE', 'the refusal is typed for the caller');
        return true;
      },
    );
  });

  test('an extension-less PE image is returned unchanged (a real launcher)', (t) => {
    const dir = mkDir(t, 'ctm-pe-');
    write(dir, 'codex', 'MZ\x90\x00\x03\x00\x00\x00');
    const pe = path.win32.join(dir, 'codex');
    const resolved = resolveCommand(pe, ['--version'], { platform: 'win32', env: ENV, fs: win32Fs() });
    assert.strictEqual(resolved.file, pe);
    assert.deepStrictEqual(resolved.args, ['--version']);
    assert.strictEqual(resolved.verbatim, false);
  });

  test('POSIX is unchanged: a bare name is still resolved through PATH', (t) => {
    const dir = mkDir(t, 'ctm-posix-');
    const shim = write(dir, 'codex', '#!/bin/sh\nexit 0\n');
    const resolved = resolveCommand('codex', [], { platform: 'linux', env: { PATH: dir } });
    assert.strictEqual(resolved.file, shim);
    assert.strictEqual(resolved.verbatim, false);
  });
});

// ── A %ComSpec% wrapper must reach node-pty as ONE command line ────────────────────────────────────
//
// node-pty has no `windowsVerbatimArguments`. Its own `argsToCommandLine` re-escapes every `"` inside an
// ARGUMENT ARRAY as `\"`, so the seam's ready-quoted `%ComSpec% /d /s /c "<line>"` wrapper reached
// cmd.exe as `/d /s /c "\"…\codex.cmd\""`; `/s` then stripped the outer pair, leaving `\"…\codex.cmd\"`
// and ERROR_INVALID_NAME ("The filename, directory name, or volume label syntax is incorrect.").
// `win32PtyCommandLine` joins that ONE wrapper into a STRING, which node-pty passes through untouched.
// Asserted against node-pty's OWN `argsToCommandLine` (exported from its windowsPtyAgent module, which
// loads no native binding on require), so the test pins the real escaping, not a model of it.
describe('win32PtyCommandLine gives node-pty a command line cmd.exe can parse', () => {
  const { win32PtyCommandLine, resolveCommand } = require('@memda/shared/platform/shell.js');
  const { argsToCommandLine } = require('node-pty/lib/windowsPtyAgent');
  const COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
  const SHIM = 'C:\\Users\\ctm\\AppData\\Roaming\\npm\\codex.cmd';
  const LINE = `/d /s /c "${SHIM}"`;

  test('the seam wrapper becomes the string node-pty passes through, with no `\\"` anywhere', () => {
    const wrapped = resolveCommand(SHIM, [], { platform: 'win32', env: { ComSpec: COMSPEC } });
    assert.deepStrictEqual(wrapped.args, ['/d', '/s', '/c', `"${SHIM}"`]);
    assert.strictEqual(wrapped.verbatim, true, 'the seam marks the plan verbatim');

    const resolved = win32PtyCommandLine(wrapped.file, wrapped.args, { platform: 'win32' });
    assert.strictEqual(typeof resolved, 'string', 'node-pty must receive a STRING, not an array');
    assert.strictEqual(resolved, LINE);

    const commandLine = argsToCommandLine(wrapped.file, resolved);
    assert.strictEqual(commandLine, `${COMSPEC} ${LINE}`, 'the exact command line cmd.exe receives');
    assert.ok(!commandLine.includes('\\"'), 'no double-escaped quote reaches cmd.exe');
    // The bug the fix removes: the ARRAY form node-pty received before.
    assert.ok(argsToCommandLine(wrapped.file, wrapped.args).includes('\\"'), 'the array form is the double-escaped one');
  });

  test('a normal argv is left as an array (node-pty quotes it itself)', () => {
    assert.deepStrictEqual(
      win32PtyCommandLine('C:\\tools\\agent.exe', ['--version', 'a b'], { platform: 'win32' }),
      ['--version', 'a b'],
    );
  });

  test('POSIX is unchanged: the argv array is passed straight on', () => {
    const args = ['/d', '/s', '/c', '"x"'];
    assert.strictEqual(win32PtyCommandLine('/bin/sh', args, { platform: 'linux' }), args);
  });

  test('a cmd.exe that is NOT the wrapper shape is left alone', () => {
    assert.deepStrictEqual(win32PtyCommandLine(COMSPEC, [], { platform: 'win32' }), []);
    assert.deepStrictEqual(win32PtyCommandLine(COMSPEC, ['/k', 'dir'], { platform: 'win32' }), ['/k', 'dir']);
    assert.strictEqual(win32PtyCommandLine(COMSPEC, LINE, { platform: 'win32' }), LINE, 'an already-built line passes through');
  });
});
