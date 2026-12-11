'use strict';
// (see lib/landing/runner-launch.js's header): `launchRunner` starts the runner
// with the LAUNCHING process's `process.execPath`, and a runner hands a changed main off to a
// successor through the same path. A runner on an older `/usr/bin/node` (below this
// repo's `engines.node`) therefore hands that version down to every successor, the module-load
// smoke refuses every `marked`-loading file, and those landings end `retry_exhausted`.
//
// The fix resolves the node BEFORE planning: `resolveRunnerNode` reads `<cwd>/package.json`'s
// `engines.node`, compares the launching node's version, and either keeps it, replaces it with the
// repo's pin (`tools/node-bin.sh`), or REFUSES (never launching an unsupported node).
//
// Tier: unit. Every reader is injected — no node is spawned, no git runs, no package.json on disk is
// read, and the only filesystem write is the launcher's own log under os.tmpdir().

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const runnerLaunch = require('../lib/landing/runner-launch');

const tmpDirs = [];

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: a fixture directory already removed — the OS tmp dir is swept regardless */
    }
  }
});

function logPathFor(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `runner-launch-engines-${name}-`));
  tmpDirs.push(dir);
  return path.join(dir, 'runner.log');
}

// A minimal ChildProcess stand-in: launchRunner attaches 'spawn'/'error'/'exit' listeners and unrefs.
function childStub(pid = 4321) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unrefCount = 0;
  child.unref = () => { child.unrefCount += 1; };
  return child;
}

// Records every launch; the real `spawn` is never reached.
function recordingSpawn() {
  const calls = [];
  const spawn = (command, argv, options) => {
    calls.push({ command, argv, options });
    return childStub();
  };
  return { calls, spawn };
}

// The injected readers. `versions` maps a node path (or `process.execPath`) to a version string --
// `null` models a node whose version cannot be read. Nothing here touches the filesystem or spawns.
function readers({ engines, versions }) {
  return {
    readEngines: () => engines,
    readVersion: ({ nodePath, execPath }) => {
      const key = nodePath === execPath ? '~exec' : nodePath;
      return Object.prototype.hasOwnProperty.call(versions, key) ? versions[key] : versions[nodePath];
    },
    resolvePinned: () => (Object.prototype.hasOwnProperty.call(versions, '~pin') ? versions['~pin'] : null),
  };
}

const REPO = '/repo/main';
const SCRIPT = '/repo/main/ctm/bin/land.js';

// ── resolveRunnerNode: the pure resolution matrix ────────────────────────────────────────────────
describe('resolveRunnerNode — engines resolution', () => {
  test('R1 a node that satisfies engines is left exactly as it is', () => {
    const got = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: REPO,
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v24.22.0' } }),
    });
    assert.deepStrictEqual(got, { nodePath: '/usr/bin/node', replaced: false, refused: false, reason: null, required: '>=24.22.0', from: null, to: null });
  });

  test('R2 a node below engines with a satisfying pin is replaced by the pin', () => {
    const got = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: REPO,
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1', '~pin': '/pin/node', '/pin/node': 'v25.2.1' } }),
    });
    assert.strictEqual(got.nodePath, '/pin/node');
    assert.strictEqual(got.replaced, true);
    assert.strictEqual(got.refused, false);
    assert.strictEqual(got.reason, null);
    assert.strictEqual(got.from, 'v18.19.1');
    assert.strictEqual(got.to, 'v25.2.1');
    assert.strictEqual(got.required, '>=24.22.0');
  });

  test('R3 a node below engines with NO pin is refused', () => {
    const got = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: REPO,
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1' } }),
    });
    assert.strictEqual(got.nodePath, '/usr/bin/node');
    assert.strictEqual(got.replaced, false);
    assert.strictEqual(got.refused, true);
    assert.strictEqual(got.reason, 'node_below_engines');
    assert.strictEqual(got.from, 'v18.19.1');
  });

  test('R4 a pin that is itself too old is refused', () => {
    const got = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: REPO,
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1', '~pin': '/pin/node', '/pin/node': 'v20.11.0' } }),
    });
    assert.strictEqual(got.refused, true);
    assert.strictEqual(got.reason, 'node_below_engines');
    assert.strictEqual(got.nodePath, '/usr/bin/node', 'the too-old pin never replaces the node');
  });

  test('R5 a pin whose version cannot be read is refused', () => {
    const got = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: REPO,
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1', '~pin': '/pin/node' } }),
    });
    assert.strictEqual(got.refused, true);
    assert.strictEqual(got.reason, 'node_below_engines');
  });

  test('R6 a relative/odd pin answer is not trusted', () => {
    const got = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: REPO,
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1', '~pin': 'node' } }),
    });
    assert.strictEqual(got.refused, true, 'a non-absolute pin is "no pin"');
  });

  test('R7 an unparseable engines requirement leaves the node untouched', () => {
    for (const engines of ['^18.0.0', '~24.22.0', 'lts/*', '>=24.22.0 || >=20', '', null, undefined]) {
      const got = runnerLaunch.resolveRunnerNode({
        nodePath: '/usr/bin/node', cwd: REPO,
        ...readers({ engines, versions: { '/usr/bin/node': 'v18.19.1' } }),
      });
      assert.strictEqual(got.nodePath, '/usr/bin/node', `${JSON.stringify(engines)}: node unchanged`);
      assert.strictEqual(got.refused, false, `${JSON.stringify(engines)}: nothing refused`);
      assert.strictEqual(got.replaced, false);
      assert.strictEqual(got.required, null);
    }
  });

  test('R8 `>=X.Y` is understood (missing patch reads as 0)', () => {
    assert.deepStrictEqual(runnerLaunch.parseEnginesMinimum('>=24.22'), [24, 22, 0]);
    const below = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: REPO,
      ...readers({ engines: '>=24.22', versions: { '/usr/bin/node': 'v24.21.9' } }),
    });
    assert.strictEqual(below.refused, true, '24.21.9 < 24.22.0');
    const ok = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: REPO,
      ...readers({ engines: '>=24.22', versions: { '/usr/bin/node': 'v24.22.0' } }),
    });
    assert.strictEqual(ok.refused, false, '24.22.0 >= 24.22.0');
  });

  test('R9 an unreadable CURRENT version is not proof of being below engines', () => {
    const got = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: REPO,
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': null } }),
    });
    assert.strictEqual(got.nodePath, '/usr/bin/node');
    assert.strictEqual(got.refused, false);
  });

  test('R10 process.versions.node is used when nodePath IS process.execPath (no probe)', () => {
    let probed = 0;
    const got = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: REPO, execPath: '/usr/bin/node', versions: { node: '18.19.1' },
      readEngines: () => '>=24.22.0',
      readVersion: runnerLaunch.readNodeVersion,
      resolvePinned: () => { probed += 1; return null; },
    });
    assert.strictEqual(got.refused, true, 'the running process\'s own version was read without a child');
    assert.strictEqual(probed, 1, 'the pin was still consulted');
  });

  test('R11 parseNodeVersion accepts both spellings and rejects noise', () => {
    assert.deepStrictEqual(runnerLaunch.parseNodeVersion('v25.2.1'), [25, 2, 1]);
    assert.deepStrictEqual(runnerLaunch.parseNodeVersion('25.2.1\n'), [25, 2, 1]);
    assert.strictEqual(runnerLaunch.parseNodeVersion('nonsense'), null);
    assert.strictEqual(runnerLaunch.parseNodeVersion(undefined), null);
  });
});

// ── launchRunner: the resolved node reaches the plan and argv ────────────────────────────────────
describe('launchRunner — the resolved node reaches the launch', () => {
  test('L1 satisfies engines → the launching node is launched, unchanged (direct)', () => {
    const { calls, spawn } = recordingSpawn();
    const logPath = logPathFor('satisfies');
    const lines = [];
    const result = runnerLaunch.launchRunner({
      cwd: REPO, script: SCRIPT, logPath, nodePath: '/usr/bin/node', platform: 'darwin', env: {},
      spawn, progress: (line) => lines.push(line),
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v24.22.0' } }),
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].command, '/usr/bin/node', 'the node is unchanged');
    assert.deepStrictEqual(calls[0].argv, [SCRIPT, 'run']);
    assert.strictEqual(result.failed, false);
    assert.strictEqual(result.mode, 'direct');
    assert.strictEqual(fs.readFileSync(logPath, 'utf8'), '', 'nothing to report: no note written');
    assert.deepStrictEqual(lines, [`runner 4321 started (log: ${logPath})`]);
  });

  test('L2 below engines + a satisfying pin → the PIN is launched (direct)', () => {
    const { calls, spawn } = recordingSpawn();
    const logPath = logPathFor('pin-direct');
    const lines = [];
    const result = runnerLaunch.launchRunner({
      cwd: REPO, script: SCRIPT, logPath, nodePath: '/usr/bin/node', platform: 'darwin', env: {},
      spawn, progress: (line) => lines.push(line),
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1', '~pin': '/pin/node', '/pin/node': 'v25.2.1' } }),
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].command, '/pin/node', 'the pinned node is the launch command');
    assert.deepStrictEqual(calls[0].argv, [SCRIPT, 'run']);
    assert.strictEqual(result.failed, false);
    // One bounded log line and one progress line, neither carrying env/argv.
    const note = fs.readFileSync(logPath, 'utf8');
    assert.match(note, /\[runner-launch\] node v18\.19\.1 is below engines\.node >=24\.22\.0; launching on pinned node v25\.2\.1\n$/);
    assert.strictEqual(note.split('\n').filter(Boolean).length, 1, 'exactly one note line');
    assert.ok(lines.some((line) => line.includes('runner node v18.19.1 below engines, using pinned node v25.2.1')), JSON.stringify(lines));
    assert.strictEqual(note.includes(SCRIPT), false, 'no argv in the log');
    assert.strictEqual(note.includes('not-in-argv'), false, 'no env value in the log');
  });

  test('L3 below engines + a satisfying pin → the PIN is in argv (scope)', () => {
    const { calls, spawn } = recordingSpawn();
    const logPath = logPathFor('pin-scope');
    const lines = [];
    const result = runnerLaunch.launchRunner({
      cwd: REPO, script: SCRIPT, logPath, nodePath: '/usr/bin/node', platform: 'linux',
      env: { INVOCATION_ID: 'unit-1', CTM_SECRET: 'not-in-argv' }, spawn, progress: (line) => lines.push(line), token: 'tok',
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1', '~pin': '/pin/node', '/pin/node': 'v25.2.1' } }),
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].command, 'systemd-run');
    const nodeArg = calls[0].argv[calls[0].argv.indexOf('--') + 1];
    assert.strictEqual(nodeArg, '/pin/node', 'the scope launches the pinned node');
    assert.strictEqual(result.mode, 'scope');
    const note = fs.readFileSync(logPath, 'utf8');
    assert.strictEqual(note.includes('not-in-argv'), false);
    assert.strictEqual(note.includes('/pin/node'), false, 'the note names versions, never paths');
  });

  test('L4 below engines + no pin → REFUSED; spawn is never called', () => {
    const { calls, spawn } = recordingSpawn();
    const logPath = logPathFor('refuse-direct');
    const lines = [];
    const result = runnerLaunch.launchRunner({
      cwd: REPO, script: SCRIPT, logPath, nodePath: '/usr/bin/node', platform: 'darwin', env: {},
      spawn, progress: (line) => lines.push(line),
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1' } }),
    });
    assert.strictEqual(calls.length, 0, 'the unsupported node is never launched');
    assert.strictEqual(result.failed, true);
    assert.strictEqual(result.reason, 'node_below_engines');
    assert.strictEqual(result.pid, null);
    assert.strictEqual(result.launchPid, null);
    return result.started.then((outcome) => {
      assert.deepStrictEqual(outcome, { ok: false, reason: 'node_below_engines' }, 'the async verdict matches the failed shape');
      const note = fs.readFileSync(logPath, 'utf8');
      assert.match(note, /\[runner-launch\] refusing to start the runner: node v18\.19\.1 is below engines\.node >=24\.22\.0 and no pinned node satisfies it\n$/);
      assert.strictEqual(note.split('\n').filter(Boolean).length, 1, 'exactly one note line');
      assert.ok(lines.some((line) => line.includes('runner launch refused: node v18.19.1 below engines.node >=24.22.0')), JSON.stringify(lines));
    });
  });

  test('L5 below engines + pin too old → REFUSED; spawn is never called (scope)', () => {
    const { calls, spawn } = recordingSpawn();
    const logPath = logPathFor('refuse-scope');
    const lines = [];
    const result = runnerLaunch.launchRunner({
      cwd: REPO, script: SCRIPT, logPath, nodePath: '/usr/bin/node', platform: 'linux',
      env: { INVOCATION_ID: 'unit-1' }, spawn, progress: (line) => lines.push(line), token: 'tok',
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1', '~pin': '/pin/node', '/pin/node': 'v20.11.0' } }),
    });
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(result.failed, true);
    assert.strictEqual(result.reason, 'node_below_engines');
    assert.strictEqual(result.mode, 'scope', 'the refusal still names the shape it would have taken');
    return result.started.then((outcome) => {
      assert.deepStrictEqual(outcome, { ok: false, reason: 'node_below_engines' });
    });
  });

  test('L6 unparseable engines → the launching node is launched unchanged', () => {
    const { calls, spawn } = recordingSpawn();
    const logPath = logPathFor('unparseable');
    const result = runnerLaunch.launchRunner({
      cwd: REPO, script: SCRIPT, logPath, nodePath: '/usr/bin/node', platform: 'darwin', env: {},
      spawn, progress: () => {},
      ...readers({ engines: '^18.0.0', versions: { '/usr/bin/node': 'v18.19.1' } }),
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].command, '/usr/bin/node');
    assert.strictEqual(result.failed, false);
    assert.strictEqual(fs.readFileSync(logPath, 'utf8'), '');
  });

  test('L7 a missing/unreadable package.json → unchanged (readEngines returns null)', () => {
    const { calls, spawn } = recordingSpawn();
    const logPath = logPathFor('no-manifest');
    const result = runnerLaunch.launchRunner({
      cwd: REPO, script: SCRIPT, logPath, nodePath: '/usr/bin/node', platform: 'darwin', env: {},
      spawn, progress: () => {},
      ...readers({ engines: null, versions: { '/usr/bin/node': 'v18.19.1' } }),
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].command, '/usr/bin/node');
    assert.strictEqual(result.failed, false);
  });

  test('L8 a below-engines refusal writes nothing that quotes the env or argv', () => {
    const { spawn } = recordingSpawn();
    const logPath = logPathFor('refusal-secret-free');
    const lines = [];
    runnerLaunch.launchRunner({
      cwd: REPO, script: SCRIPT, logPath, nodePath: '/usr/bin/node', platform: 'darwin',
      env: { CTM_SECRET: 'not-in-argv', OTHER: 'also-not' }, spawn, progress: (line) => lines.push(line),
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1' } }),
    });
    const text = `${fs.readFileSync(logPath, 'utf8')}\n${lines.join('\n')}`;
    assert.strictEqual(text.includes('not-in-argv'), false);
    assert.strictEqual(text.includes('also-not'), false);
    assert.strictEqual(text.includes(SCRIPT), false);
  });

  test('L9 the pure planner still spawns nothing and carries a nodePath verbatim', () => {
    // planRunnerLaunch must stay PURE (no resolution, no fs, no spawn): the resolution belongs to
    // launchRunner. Deep-freezing the options proves the planner mutates nothing it is handed.
    const options = Object.freeze({ platform: 'linux', env: Object.freeze({ INVOCATION_ID: 'u' }), nodePath: '/usr/bin/node', script: SCRIPT, token: 't' });
    const plan = runnerLaunch.planRunnerLaunch(options);
    assert.strictEqual(plan.mode, 'scope');
    assert.strictEqual(plan.argv[plan.argv.indexOf('--') + 1], '/usr/bin/node', 'the planner carries what it was handed');
  });
});

// ── the readers' own failure paths (the calls the fix added) ─────────────────────────────────────
describe('the resolution readers — failure paths', () => {
  test('F1 readEnginesNode (default) reads a real manifest, and nulls on a missing/broken one', () => {
    const withManifest = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-engines-manifest-'));
    const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-engines-missing-'));
    const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-engines-broken-'));
    tmpDirs.push(withManifest, missing, broken);
    fs.writeFileSync(path.join(withManifest, 'package.json'), JSON.stringify({ engines: { node: '>=24.22.0' } }));
    fs.writeFileSync(path.join(broken, 'package.json'), '{ not json');

    assert.strictEqual(runnerLaunch.readEnginesNode(withManifest), '>=24.22.0');
    assert.strictEqual(runnerLaunch.readEnginesNode(missing), null, 'a missing manifest is no constraint');
    assert.strictEqual(runnerLaunch.readEnginesNode(broken), null, 'broken JSON is no constraint');

    // The default reader reaches the same verdict through resolveRunnerNode (below engines, no pin).
    const got = runnerLaunch.resolveRunnerNode({
      nodePath: '/usr/bin/node', cwd: withManifest, execPath: '/x',
      readVersion: () => 'v18.19.1', resolvePinned: () => null,
    });
    assert.strictEqual(got.refused, true);
    assert.strictEqual(got.required, '>=24.22.0');
  });

  test('F2 a real but unreadable/odd nodePath is not probed into a false refusal', () => {
    // The default `readVersion` probes a NON-exec-path node with `<node> --version`; a path that
    // cannot execute yields null (no program runs), which is "unreadable", so the node is unchanged.
    const got = runnerLaunch.resolveRunnerNode({
      nodePath: '/nonexistent-runner-node-probe-xyz', cwd: REPO, execPath: process.execPath,
      readEngines: () => '>=24.22.0',
    });
    assert.strictEqual(got.nodePath, '/nonexistent-runner-node-probe-xyz');
    assert.strictEqual(got.refused, false, 'an unreadable probe is never proof of being below engines');
  });

  test('F3 runCapture returns null (never throws) when the command cannot run', () => {
    assert.strictEqual(runnerLaunch.runCapture('/nonexistent-runner-node-probe-xyz', []), null);
    assert.strictEqual(runnerLaunch.runCapture(process.cwd(), []), null, 'a directory is not executable');
  });

  test('F4 an unwritable runner log never turns a refusal into a crash', () => {
    const { calls, spawn } = recordingSpawn();
    // A log path in a directory that does not exist: writeLaunchNote's append fails and is swallowed.
    const logPath = path.join(os.tmpdir(), 'runner-engines-no-such-dir-xyz', 'runner.log');
    const result = runnerLaunch.launchRunner({
      cwd: REPO, script: SCRIPT, logPath, nodePath: '/usr/bin/node', platform: 'darwin', env: {},
      spawn, progress: () => {},
      ...readers({ engines: '>=24.22.0', versions: { '/usr/bin/node': 'v18.19.1' } }),
    });
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(result.failed, true);
    assert.strictEqual(result.reason, 'node_below_engines');
    return result.started.then((outcome) => assert.deepStrictEqual(outcome, { ok: false, reason: 'node_below_engines' }));
  });
});
