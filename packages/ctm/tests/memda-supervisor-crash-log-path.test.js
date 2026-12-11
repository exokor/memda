'use strict';

// The crash-log path override (MEMDA_CRASH_LOG_PATH) plus the one-line REPORT when
// the crash log cannot be opened. Before this change a refused fd open fell into a silent
// `catch { /* expected: best-effort ... */ }` and Memda's stderr was lost with no trace — the
// OSS parity sandbox refuses the real ~/.memda open, which is what hid the loss. resolveCrashLogPath
// now honours MEMDA_CRASH_LOG_PATH through an injectable `env` parameter (defaulting to
// process.env), and the spawn path warns exactly once per attempt while still spawning with stderr
// left at 'ignore' (a spawn with no captured stderr is unchanged behaviour; only the silence is).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

const { createMemdaSupervisor, resolveCrashLogPath } = require('../lib/memda-supervisor');

function resolverArgs(overrides = {}) {
  return { crashLogPath: null, realHomeSafe: true, instanceTag: 'tag-a', memdaPort: 5311, configDir: '/cfg', env: {}, ...overrides };
}

test('resolveCrashLogPath: MEMDA_CRASH_LOG_PATH wins over both computed forms', () => {
  const env = { MEMDA_CRASH_LOG_PATH: '/sandbox/crash.log' };
  assert.equal(resolveCrashLogPath(resolverArgs({ env })), '/sandbox/crash.log');
  assert.equal(resolveCrashLogPath(resolverArgs({ env, realHomeSafe: false })), '/sandbox/crash.log');
});

test('resolveCrashLogPath: an explicit crashLogPath still outranks the env override', () => {
  assert.equal(
    resolveCrashLogPath(resolverArgs({ crashLogPath: '/tmp/explicit-crash.log', env: { MEMDA_CRASH_LOG_PATH: '/sandbox/crash.log' } })),
    '/tmp/explicit-crash.log',
  );
});

test('resolveCrashLogPath: unset and empty MEMDA_CRASH_LOG_PATH keep the legacy forms', () => {
  assert.equal(resolveCrashLogPath(resolverArgs()), path.join(os.homedir(), '.memda', 'logs', 'crash-tag-a.log'));
  assert.equal(
    resolveCrashLogPath(resolverArgs({ env: { MEMDA_CRASH_LOG_PATH: '' } })),
    path.join(os.homedir(), '.memda', 'logs', 'crash-tag-a.log'),
  );
  assert.equal(resolveCrashLogPath(resolverArgs({ realHomeSafe: false })), path.join('/cfg', 'memda-crash.log'));
});

test('resolveCrashLogPath: `env` defaults to process.env', () => {
  const prior = process.env.MEMDA_CRASH_LOG_PATH;
  try {
    process.env.MEMDA_CRASH_LOG_PATH = '/from-process-env.log';
    assert.equal(
      resolveCrashLogPath({ crashLogPath: null, realHomeSafe: true, instanceTag: null, memdaPort: 5311, configDir: '/cfg' }),
      '/from-process-env.log',
    );
  } finally {
    if (prior === undefined) delete process.env.MEMDA_CRASH_LOG_PATH;
    else process.env.MEMDA_CRASH_LOG_PATH = prior;
  }
});

test('an unopenable crash log warns exactly once and still spawns with stderr left at ignore', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-crashlog-path-'));
  // A DIRECTORY sitting at the crash-log path makes fs.openSync(..., 'a') throw EISDIR — a cheap,
  // deterministic stand-in for the sandbox-refused open the old silent catch swallowed.
  const refusedPath = path.join(dir, 'memda-crash.log');
  fs.mkdirSync(refusedPath);
  const warns = [];
  const tracks = [];
  let spawnOptions = null;
  const child = new EventEmitter();
  child.pid = 4242;
  child.unref = () => {};
  t.mock.method(console, 'warn', (...args) => { warns.push(args.join(' ')); });

  try {
    const supervisor = createMemdaSupervisor({
      ctmDir: path.join(__dirname, '..'),
      configDir: dir,
      crashLogPath: refusedPath,
      memdaPort: 5311,
      instanceTag: 'crashlog-path-test',
      spawnProcess(command, argv, options) {
        spawnOptions = { command, argv, options };
        return child;
      },
      processOps: {
        pid: process.pid,
        kill() {},
        async listPidsWithPpid() { return []; },
        async findPidsByExactCommand() { return []; },
        async findListeningPidsByExactCommand() { return []; },
      },
      telemetry: { track(name, fields) { tracks.push({ name, fields }); } },
      mcpMonitorIntervalMs: 0,
    });
    try {
      assert.equal(supervisor.spawnMemda('test'), 4242);
    } finally {
      supervisor.stopMcpReadinessMonitor();
    }

    assert.equal(warns.length, 1, `expected exactly one warning line, got ${JSON.stringify(warns)}`);
    const expectedPrefix = `[memda-supervisor] crash log unavailable at ${refusedPath}: EISDIR `;
    assert.ok(warns[0].startsWith(expectedPrefix), warns[0]);
    assert.ok(warns[0].endsWith('; Memda stderr is not captured'), warns[0]);
    assert.ok(warns[0].length > expectedPrefix.length + '; Memda stderr is not captured'.length, 'the warning must carry the errno plus its message');

    // The fallback path is unchanged: the spawn still happens, stderr is not captured…
    assert.deepEqual(spawnOptions.options.stdio, ['ignore', 'ignore', 'ignore']);
    // …and the loss is also recorded on the supervisor's existing telemetry hook.
    assert.deepEqual(tracks.map((row) => row.name), ['memda_crash_log_unavailable', 'memda_spawn']);
    assert.equal(tracks[0].fields.code, 'EISDIR');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
