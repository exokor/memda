'use strict';
// @test-inputs: ../lib/claude-launch-canary.js ../lib/claude-folder-trust.js ../lib/rendered-frame-stream.js ../workers/state-detectors/claude-code.js ../bin/claude-launch-canary.js ../lib/agent-auto-update-runtime.js ../server/init/04.js

// The canary launches a REAL process against a THROWAWAY configuration and alarms when that launch
// never reaches its composer. The unit tests here use a FAKE binary — a small node script written
// into this test's own temp dir — so no test ever runs the real `claude` (AC constraint). The script
// plays four screens: a Claude-like composer frame (pass), 2.1.326's add-dir trust dialog (fail, with
// the screen), a login screen (unmeasured) and an immediate exit (unmeasured).
//
// The claims under test:
//   * the temp dir is REMOVED and the child is DEAD by the time the promise settles;
//   * the real `~/.claude.json` is never opened for write — proven with a DECOY config whose sha256 is
//     compared before and after (the canary's own trust rows land in its temp config, never in the
//     decoy);
//   * the trust rows really come from `ensureClaudeFoldersTrust`, called exactly as a launch calls it;
//   * a fake binary is spawned with the plan's argv shape (`--add-dir <dir>`), and nothing that could
//     hold the version is injected (no DISABLE_AUTOUPDATER — design anti-goal).

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runClaudeLaunchCanary, DEFAULT_DEADLINE_MS, createClaudeLaunchCanaryAlert, ALERT_SCREEN_CHARS } = require('../lib/claude-launch-canary');
const { ensureClaudeFoldersTrust } = require('../lib/claude-folder-trust');

const FAKE_VERSION = '9.9.9-canary-test';
const SHORT_DEADLINE_MS = 400;

// The fake binary: a real node script on disk, exec'd through the canary's own PTY spawn. Its mode
// is baked in at write time (the canary's argv carries only the plan's own `--add-dir <dir>`, which
// the trust dialog below prints back).
const FAKE_BINARY_BODY = `
const mode = __MODE__;
const addDirIndex = process.argv.indexOf('--add-dir');
const addDir = addDirIndex >= 0 ? process.argv[addDirIndex + 1] : '';
const keepAlive = () => setTimeout(() => {}, 60000);
const COMPOSER_FRAME = '\\u001b[2A\\u001b[0J\\u203a \\r\\n  ? for shortcuts\\r\\n';
if (mode === 'pass') {
  process.stdout.write(COMPOSER_FRAME);
  keepAlive();
} else if (mode === 'composer-cha') {
  // ... and the way 2.1.326 ACTUALLY paints it: word by word with \\x1b[<n>G cursor moves and no
  // spaces on the wire (measured against 2.1.326). Raw bytes concatenate to
  // "⏵⏵automodeon(shift+tab to cycle)"; only a rendered screen reads back with its spaces, which is
  // exactly what production feeds the detector (server/parts/13-remote-terminal.js:375).
  process.stdout.write('\\u001b[2A\\u001b[0J\\u001b[1G\\u203a \\r\\n'
    + '\\u001b[1G\\u001b[38;5;246m\\u23f5\\u23f5\\u001b[5Gauto\\u001b[10Gmode\\u001b[15Gon\\u001b[30G(shift+tab to cycle)\\u001b[39m\\r\\n');
  keepAlive();
} else if (mode === 'trust') {
  process.stdout.write('Adding a new directory: ' + addDir + '\\r\\n'
    + '  This session hasn\\u0027t worked here before. Is this a directory you created or one you trust?\\r\\n'
    + '  1. Yes, trust this directory\\r\\n  2. No, exit\\r\\n');
  keepAlive();
} else if (mode === 'login') {
  process.stdout.write('Select login method:\\r\\n  1. Claude account with subscription\\r\\n'
    + '  2. Anthropic Console API key\\r\\n');
  keepAlive();
} else {
  process.stdout.write('no interactive session here\\r\\n');
}
`;

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** The fake binary's source for one mode (see FAKE_BINARY_BODY). */
function fakeBinarySource(mode) {
  return `#!/usr/bin/env node\n'use strict';${FAKE_BINARY_BODY.replace('__MODE__', JSON.stringify(mode))}`;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * One canary run against the fake binary. Everything the canary may write lives under `work`:
 * the temp root it mkdtemps into, the decoy home whose `.claude.json` must never change, and the
 * fake binary itself.
 */
async function runCanary(mode, overrides = {}) {
  const work = tmpdir('ctm-canary-fake-');
  const fake = path.join(work, 'fake-claude.js');
  fs.writeFileSync(fake, fakeBinarySource(mode), { mode: 0o755 });
  const tmpRoot = path.join(work, 'tmp');
  fs.mkdirSync(tmpRoot);
  const home = path.join(work, 'home');
  fs.mkdirSync(home);
  // The decoy: a real-looking config with non-`projects` keys (auth-shaped) that the canary is
  // allowed to READ and never to write.
  const decoy = path.join(home, '.claude.json');
  fs.writeFileSync(decoy, `${JSON.stringify({ oauthAccount: { emailAddress: 'decoy@example.invalid' }, numStartups: 7 }, null, 2)}\n`);
  const before = sha256(decoy);

  const children = [];
  const trustCalls = [];
  const result = await runClaudeLaunchCanary({
    binary: fake,
    deadlineMs: SHORT_DEADLINE_MS,
    // The version is an INPUT, never a child this library starts: the caller resolves it.
    version: FAKE_VERSION,
    deps: {
      tmpRoot,
      homeDir: home,
      realConfigPath: decoy,
      env: { PATH: process.env.PATH || '', HOME: home },
      // The canary's REAL spawn (node-pty) is used, not a shim: the fake binary is a real script on
      // a real PTY, exactly the launch the canary performs in production. The only thing this seam
      // does is observe the live child -- its argv (the plan shaped it), its environment, and its
      // exit event, which is the causal barrier the "the child is dead" assertions wait on.
      onChild: (child, launch) => {
        const record = { pid: child.pid, args: launch.args, cwd: launch.cwd, env: launch.env, killed: false, exited: null };
        record.exited = new Promise((resolve) => child.onExit((code, signal) => resolve({ code, signal })));
        const kill = child.kill.bind(child);
        child.kill = () => { record.killed = true; return kill(); };
        children.push(record);
      },
      ensureTrust: async (args) => {
        const report = await ensureClaudeFoldersTrust(args);
        trustCalls.push({ args, report });
        return report;
      },
    },
    ...overrides,
  });

  return { work, tmpRoot, home, decoy, before, children, trustCalls, result };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The child's OWN exit event is the barrier -- no sleep, no poll. Then the pid is gone for real. */
async function awaitDeath(record) {
  await record.exited;
  return !alive(record.pid);
}

test('a composer frame is a PASS, with the version read and the child killed', async () => {
  const run = await runCanary('pass');
  try {
    assert.equal(run.result.verdict, 'pass');
    assert.equal(run.result.version, FAKE_VERSION);
    assert.match(run.result.reason, /composer|rendered_frame/);
    assert.equal(run.result.screen.includes('›'), true, 'the screen carries the composer paint');
    assert.equal(typeof run.result.ms, 'number');

    assert.equal(run.children.length, 1, 'exactly one launch');
    assert.equal(run.children[0].args[0], '--add-dir', 'the plan argv shape is --add-dir <dir>');
    assert.equal(run.children[0].args[1].startsWith(run.tmpRoot), true, 'the add-dir it passes is the throwaway one');
    assert.equal(run.children[0].killed, true, 'the canary kills the child');
    assert.equal(await awaitDeath(run.children[0]), true, 'the child is dead');
    assert.deepEqual(fs.readdirSync(run.tmpRoot), [], 'the throwaway dir is removed');
    assert.equal(run.children[0].env.DISABLE_AUTOUPDATER, undefined, 'CTM never injects DISABLE_AUTOUPDATER (anti-goal)');
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('a composer painted word-by-word with cursor moves is a PASS — the detector is fed a rendered screen', async () => {
  const run = await runCanary('composer-cha');
  try {
    assert.equal(run.result.verdict, 'pass', 'the grid read is what finds this composer');
    assert.equal(run.result.reason, 'composer');
    assert.match(run.result.screen, /auto mode on\s+\(shift\+tab to cycle\)/, 'the screen reads back with its spaces');
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('the add-dir trust dialog is a FAIL carrying the screen, and the dir is removed', async () => {
  const run = await runCanary('trust');
  try {
    assert.equal(run.result.verdict, 'fail');
    assert.equal(run.result.reason, 'no_composer_at_deadline');
    assert.match(run.result.screen, /Is this a directory you created or one you trust\?/);
    assert.ok(run.result.screen.length <= 1200, 'the screen is capped at 1 200 characters');
    assert.equal(run.children[0].killed, true);
    assert.equal(await awaitDeath(run.children[0]), true);
    assert.deepEqual(fs.readdirSync(run.tmpRoot), [], 'the throwaway dir is removed on the failure path too');
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('a login screen is UNMEASURED (nothing about the version was measured)', async () => {
  const run = await runCanary('login');
  try {
    assert.equal(run.result.verdict, 'unmeasured');
    assert.equal(run.result.reason, 'login');
    assert.equal(run.children[0].killed, true, 'a login screen still ends the probe immediately');
    assert.equal(await awaitDeath(run.children[0]), true);
    assert.deepEqual(fs.readdirSync(run.tmpRoot), []);
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('a launch that exits before any composer is UNMEASURED, not a fail', async () => {
  const run = await runCanary('exit');
  try {
    assert.equal(run.result.verdict, 'unmeasured');
    assert.equal(run.result.reason, 'exited_before_composer');
    assert.deepEqual(fs.readdirSync(run.tmpRoot), []);
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('the real config is only ever READ — a decoy HOME/.claude.json is byte-identical afterwards', async () => {
  const run = await runCanary('pass');
  try {
    assert.equal(sha256(run.decoy), run.before, 'the decoy config was not written');
    const seeded = run.trustCalls.length;
    assert.equal(seeded, 1, 'the canary seeds folder trust exactly once');
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('trust rows come from ensureClaudeFoldersTrust, pointed at the throwaway config', async () => {
  const run = await runCanary('pass');
  try {
    assert.equal(run.trustCalls.length, 1);
    const { args, report } = run.trustCalls[0];
    assert.equal(args.dirs.length, 2, 'cwd first, then the --add-dir value');
    for (const dir of args.dirs) {
      assert.equal(path.dirname(path.dirname(dir)), run.tmpRoot, `${dir} lives in the throwaway dir`);
    }
    assert.equal(args.env.CLAUDE_CONFIG_DIR.startsWith(run.tmpRoot), true, 'the trust write targets the throwaway config dir');
    assert.notEqual(path.resolve(args.env.CLAUDE_CONFIG_DIR), path.resolve(run.home), 'never the real config dir');
    assert.equal(report.added, true, 'the trust rows were actually written');
    assert.equal(report.keys.length, 2, 'one trust row per directory');
    assert.deepEqual(report.skipped, []);
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('a spawn that throws is UNMEASURED and the temp dir is still removed', async () => {
  const work = tmpdir('ctm-canary-boom-');
  const tmpRoot = path.join(work, 'tmp');
  fs.mkdirSync(tmpRoot);
  const decoy = path.join(work, '.claude.json');
  fs.writeFileSync(decoy, '{}\n');
  try {
    const result = await runClaudeLaunchCanary({
      binary: '/definitely/not/a/real/binary',
      version: 'x',
      deps: {
        tmpRoot,
        homeDir: work,
        realConfigPath: decoy,
        env: { PATH: '' },
        spawn: () => { throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }); },
        ensureTrust: async () => ({ added: false, keys: [], skipped: [] }),
      },
    });
    assert.equal(result.verdict, 'unmeasured');
    assert.equal(result.reason, 'spawn_error:ENOENT');
    assert.deepEqual(fs.readdirSync(tmpRoot), [], 'the throwaway dir is removed');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('the default deadline is 20 s and the module exports what the runtime needs', () => {
  assert.equal(DEFAULT_DEADLINE_MS, 20000);
});

test('the library starts no version child — the version is an input', async () => {
  // The only process this library launches is the probe PTY. A caller that resolves no version
  // still gets a verdict (version ''), never a second `--version` child.
  const run = await runCanary('pass', { version: '' });
  try {
    assert.equal(run.result.verdict, 'pass');
    assert.equal(run.result.version, '');
    assert.equal(run.children.length, 1, 'one child: the launch, nothing else');
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('bin/claude-launch-canary.js reads the installed version itself', async () => {
  const { readInstalledVersion } = require('../bin/claude-launch-canary');
  const calls = [];
  const version = await readInstalledVersion('/fake/claude', {
    execFileImpl: (bin, args, opts, cb) => { calls.push({ bin, args }); cb(null, '2.1.326 (Claude Code)\n', ''); },
  });
  assert.equal(version, '2.1.326');
  assert.deepEqual(calls.map((call) => [call.bin, call.args]), [['/fake/claude', ['--version']]]);
  // A binary that cannot even be spawned has no readable version; the probe still measures the launch.
  assert.equal(await readInstalledVersion('/fake/claude', { execFileImpl: () => { throw new Error('spawn ENOENT'); } }), '');
  assert.equal(await readInstalledVersion('/fake/claude', { execFileImpl: (bin, args, opts, cb) => cb(new Error('exit 1'), '', '') }), '');
});

test('bin/claude-launch-canary.js parses its flags and never records unless --record', () => {
  const { parseArgs } = require('../bin/claude-launch-canary');
  assert.deepEqual(parseArgs(['--binary', '/tmp/x', '--json']), {
    binary: '/tmp/x', deadlineMs: 20000, json: true, record: false,
  });
  assert.equal(parseArgs(['--record']).record, true);
  assert.equal(parseArgs(['--deadline-ms', '1500']).deadlineMs, 1500);
});

// The trigger

const { createAgentAutoUpdateRuntime } = require('../lib/agent-auto-update-runtime');
const { createAutoUpdater } = require('../lib/agent-auto-update');

function runtimeFixture({ primary = true, installed = '2.1.326', canaryResult, priorRecord = null, canaryAlert } = {}) {
  const dir = tmpdir('ctm-canary-runtime-');
  const calls = { runs: [], alerts: [], clears: [], logs: [] };
  const alert = canaryAlert || (async (record) => { calls.alerts.push(record); });
  if (priorRecord) fs.writeFileSync(path.join(dir, 'agent-canary.json'), JSON.stringify(priorRecord));
  const runtime = createAgentAutoUpdateRuntime({
    configDir: dir, port: 3456, isPrimary: () => primary,
    agentVersionService: {
      setUpgradeJobEndHandler: () => {},
      getAgentVersionStatus: async () => ({ agents: { claude: { installedVersion: installed, path: '/usr/local/bin/claude' } } }),
      startUpgradeJob: async () => ({}),
      listUpgradeJobs: () => ({ jobs: [] }),
    },
    versionOptions: () => ({}),
    broadcastDataChanged: () => {}, sessions: new Map(), isLive: () => true,
    report: () => {}, log: (line) => calls.logs.push(line), refreshImpl: () => {},
    runClaudeCanary: async (opts) => { calls.runs.push(opts); return canaryResult; },
    canaryAlert: alert,
    clearNonDeterministicResumeBlocks: async (info) => { calls.clears.push(info); return 1; },
  });
  return { runtime, dir, calls, recordFile: path.join(dir, 'agent-canary.json') };
}

test('a non-primary instance never runs the canary', async () => {
  const f = runtimeFixture({ primary: false, canaryResult: { verdict: 'pass', version: '2.1.326', reason: 'composer' } });
  try {
    assert.equal(await f.runtime.checkClaudeCanary('boot'), null);
    assert.deepEqual(f.calls.runs, []);
    f.runtime.start();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(f.calls.runs, [], 'start() is a no-op off the primary');
    assert.equal(fs.existsSync(f.recordFile), false);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('an unchanged version is skipped — one run per installed version, never a periodic probe', async () => {
  const f = runtimeFixture({
    canaryResult: { verdict: 'pass', version: '2.1.326', reason: 'composer' },
    priorRecord: { version: '2.1.326', verdict: 'pass', at: 1, screen: '', reason: 'composer' },
  });
  try {
    assert.deepEqual(await f.runtime.checkClaudeCanary('tick'), { skipped: 'version_unchanged', version: '2.1.326' });
    assert.deepEqual(f.calls.runs, [], 'a version that already has a record is never re-probed');
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a changed version runs ONCE and a pass writes the record and clears the blocks', async () => {
  const f = runtimeFixture({
    canaryResult: { verdict: 'pass', version: '2.1.326', reason: 'composer', screen: '› ', ms: 12 },
    priorRecord: { version: '2.1.300', verdict: 'fail', at: 1, screen: '', reason: 'no_composer_at_deadline' },
  });
  try {
    const record = await f.runtime.checkClaudeCanary('boot');
    assert.equal(f.calls.runs.length, 1, 'exactly one launch per new version');
    assert.equal(f.calls.runs[0].reason, 'boot');
    assert.equal(record.verdict, 'pass');
    assert.deepEqual(JSON.parse(fs.readFileSync(f.recordFile, 'utf8')).version, '2.1.326');
    assert.deepEqual(f.calls.clears, [{ version: '2.1.326' }], 'a pass clears the non-deterministic blocks');
    assert.deepEqual(f.calls.alerts, [], 'a pass never alerts');

    // ... and the record now shields that version from a second probe.
    await f.runtime.checkClaudeCanary('tick');
    assert.equal(f.calls.runs.length, 1);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a fail writes the record, logs one line and calls the alert dep once', async () => {
  const f = runtimeFixture({
    canaryResult: { verdict: 'fail', version: '2.1.326', reason: 'no_composer_at_deadline', screen: 'Is this a directory you trust?', ms: 20000 },
  });
  try {
    const record = await f.runtime.checkClaudeCanary('boot');
    assert.equal(record.verdict, 'fail');
    const written = JSON.parse(fs.readFileSync(f.recordFile, 'utf8'));
    assert.equal(written.screen, 'Is this a directory you trust?');
    assert.equal(f.calls.logs.filter((l) => l === '[claude-canary] FAIL 2.1.326: no_composer_at_deadline').length, 1);
    assert.equal(f.calls.alerts.length, 1, 'the owner alert dep is called once');
    assert.equal(f.calls.alerts[0].version, '2.1.326');
    assert.deepEqual(f.calls.clears, [], 'a fail never clears blocks');
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

// --- the owner alert ----------------------------------------------------------------
//
// The alert is the wiring server/init/04.js builds: the verdict's record goes to
// `createClaudeLaunchCanaryAlert`, which writes ONE `system-alert` row -- the sink the image-upload
// canary already alerts through (server/init/05.js:891) -- on the canary's own sentinel session id
// (`__ctm_claude_launch_canary__:<bootId>`, the sibling of the image canary's, whose prefix
// lib/upload-diagnostics.js filters out of the operator counts).

const SENTINEL_ID = '__ctm_claude_launch_canary__:test-boot';

test('a fail verdict writes exactly one claude-launch system-alert row, screen capped at 500', async () => {
  const rows = [];
  const f = runtimeFixture({
    canaryResult: { verdict: 'fail', version: '2.1.326', reason: 'no_composer_at_deadline', screen: 's'.repeat(4000), ms: 20000 },
    canaryAlert: createClaudeLaunchCanaryAlert({
      recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
      sessionId: SENTINEL_ID,
    }),
  });
  try {
    await f.runtime.checkClaudeCanary('boot');
    assert.equal(rows.length, 1, 'exactly one owner alert for one failed version');
    assert.equal(rows[0].sessionId, SENTINEL_ID, 'the alert rides the canary sentinel id, not a real session');
    assert.equal(rows[0].event, 'system-alert');
    assert.deepEqual(Object.keys(rows[0].details).sort(), ['code', 'reason', 'screen', 'subsystem', 'version']);
    assert.equal(rows[0].details.subsystem, 'claude-launch');
    assert.equal(rows[0].details.code, 'claude_launch_canary_failed');
    assert.equal(rows[0].details.version, '2.1.326');
    assert.equal(rows[0].details.reason, 'no_composer_at_deadline');
    assert.equal(rows[0].details.screen.length, ALERT_SCREEN_CHARS, 'the row is a pointer, not the whole screen');
    assert.equal(ALERT_SCREEN_CHARS, 500);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('the same wiring stays silent on a pass (no alert, no system-alert row)', async () => {
  const rows = [];
  const f = runtimeFixture({
    canaryResult: { verdict: 'pass', version: '2.1.326', reason: 'composer' },
    canaryAlert: createClaudeLaunchCanaryAlert({
      recordDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
      sessionId: SENTINEL_ID,
    }),
  });
  try {
    const record = await f.runtime.checkClaudeCanary('boot');
    assert.equal(record.verdict, 'pass');
    assert.deepEqual(rows, [], 'a pass never alarms');
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('an unwired sink degrades to a no-op alert, never a throw', async () => {
  assert.equal(createClaudeLaunchCanaryAlert({})({ verdict: 'fail' }), null);
  assert.equal(createClaudeLaunchCanaryAlert({ recordDiagnostic: () => {}, sessionId: '' })({ verdict: 'fail' }), null);
});

test('server/init/04.js wires the alert to the sibling sentinel id, not the image canary id', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '04.js'), 'utf8');
  assert.ok(
    source.includes('S._claudeLaunchCanarySessionId = `__ctm_claude_launch_canary__:${S._serverBootId}`;'),
    'the canary alert gets its own boot-scoped sentinel id',
  );
  assert.ok(
    // Split at `require(` so ../../tools/dependency-lint.js does not read this needle as a require of
    // <repo>/lib/claude-launch-canary from tests/.
    source.includes('canaryAlert: require(' + "'../../lib/claude-launch-canary').createClaudeLaunchCanaryAlert({"),
    'canaryAlert is wired, not left undefined',
  );
  assert.ok(
    source.includes('recordDiagnostic: wsOutbound.recordSessionDiagnostic,'),
    'the alert writes through the real session-diagnostics sink',
  );
});

test('the canary rides the existing 6 h tick through the onTick hook', async () => {
  const dir = tmpdir('ctm-canary-tick-');
  const ticks = [];
  try {
    const updater = createAutoUpdater({
      getStatus: async () => ({ agents: {} }),
      startJob: async () => ({}), hasRunningJob: () => false,
      liveSessionAgents: () => new Set(), isEnabled: async () => false,
      readAttempts: async () => ({}), writeAttempts: async () => {},
      report: () => {}, log: () => {},
      onTick: async () => { ticks.push(Date.now()); },
    });
    await updater.tick();
    assert.equal(ticks.length, 1, 'the tick carries the canary re-check');

    // A canary that throws must never fail the upgrade tick.
    const failing = createAutoUpdater({
      getStatus: async () => ({ agents: {} }),
      startJob: async () => ({}), hasRunningJob: () => false,
      liveSessionAgents: () => new Set(), isEnabled: async () => false,
      readAttempts: async () => ({}), writeAttempts: async () => {},
      report: () => {}, log: () => {},
      onTick: async () => { throw new Error('canary boom'); },
    });
    assert.deepEqual(await failing.tick(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- the launch command is RESOLVED, not a bare name ------------------------------------------
//
// On win32, `node bin/claude-launch-canary.js --json` (no `--binary`) once returned
// `{"verdict":"unmeasured",…,"reason":"spawn_error:File not found: "}` — the bare `claude`
// went straight to node-pty, which searches neither PATH nor PATHEXT on Windows. The launch command
// is now resolved through `packages/shared/platform/shell.js`'s `resolveCommand`, the same seam
// lib/create/resolve-launch-params.js uses. POSIX is byte-for-byte unchanged (node-pty's own PATH
// search is what already worked there).

// A statSync seam that maps win32 separators onto the real filesystem, so a Linux host resolves a
// REAL temp dir the way tests/windows-terminal-host.test.js drives the launch seam.
function win32StatFs() {
  return { statSync: (target, ...rest) => fs.statSync(String(target).replace(/\\/g, '/'), ...rest) };
}

/** Run one canary with the launch command resolved on the injected platform, capturing the launch. */
async function runResolvedCanary({ requested, platform, pathDir, pathKey = 'PATH' }) {
  const work = tmpdir('ctm-canary-resolve-');
  const tmpRoot = path.join(work, 'tmp');
  fs.mkdirSync(tmpRoot);
  const decoy = path.join(work, '.claude.json');
  fs.writeFileSync(decoy, '{}\n');
  const launches = [];
  const result = await runClaudeLaunchCanary({
    ...(requested === undefined ? {} : { binary: requested }),
    deadlineMs: 1,
    deps: {
      tmpRoot,
      homeDir: work,
      realConfigPath: decoy,
      env: { [pathKey]: pathDir || '', PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe', SystemRoot: 'C:\\Windows' },
      platform,
      resolveFs: win32StatFs(),
      spawn: (d, launch) => {
        launches.push(launch);
        return { pid: 4242, onData: () => {}, onExit: () => {}, kill: () => {} };
      },
      setTimeoutImpl: (fn) => setTimeout(fn, 1),
      ensureTrust: async () => ({ added: false, keys: [], skipped: [] }),
    },
  });
  return { work, launches, result };
}

test('win32 resolves the default `claude` to an absolute .exe found on PATH', async () => {
  const binDir = tmpdir('ctm-canary-path-');
  fs.writeFileSync(path.join(binDir, 'claude.exe'), '// shim\n');
  const run = await runResolvedCanary({ platform: 'win32', pathDir: binDir });
  try {
    assert.equal(run.launches.length, 1, 'the launch ran once');
    assert.equal(run.launches[0].bin, path.win32.join(binDir, 'claude.exe'), 'the absolute .exe path');
    assert.equal(path.win32.isAbsolute(run.launches[0].bin), true, 'never the bare name');
    assert.equal(run.launches[0].args[0], '--add-dir', 'the plan argv shape is unchanged');
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('win32 resolves the default `claude` when the copied env spells the key `Path`', async () => {
  // `launchEnv = { ...d.env, CLAUDE_CONFIG_DIR }` is a PLAIN copy, so
  // a win32 env's key is `Path`, not `PATH` — the canary must still resolve the absolute path rather
  // than report `claude_not_found`.
  const binDir = tmpdir('ctm-canary-pathkey-');
  fs.writeFileSync(path.join(binDir, 'claude.exe'), '// shim\n');
  const run = await runResolvedCanary({ platform: 'win32', pathDir: binDir, pathKey: 'Path' });
  try {
    assert.equal(run.launches.length, 1, 'the launch ran once');
    assert.equal(run.launches[0].bin, path.win32.join(binDir, 'claude.exe'), 'the absolute .exe path');
    assert.notEqual(run.result.reason, 'claude_not_found', 'the copied env is read the way Windows reads it');
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('win32 with nothing on PATH is UNMEASURED with a reason that NAMES the CLI', async () => {
  const run = await runResolvedCanary({ platform: 'win32', pathDir: '' });
  try {
    assert.equal(run.result.verdict, 'unmeasured');
    assert.equal(run.result.reason, 'claude_not_found', 'a named reason, never an empty file name');
    assert.equal(run.launches.length, 0, 'nothing is spawned for a name that cannot be resolved');
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('an explicit --binary path is used unchanged (never looked up on PATH)', async () => {
  const winBin = 'C:\\Users\\someone\\.local\\bin\\claude.exe';
  const run = await runResolvedCanary({ platform: 'win32', pathDir: '', requested: winBin });
  try {
    assert.equal(run.launches.length, 1);
    assert.equal(run.launches[0].bin, winBin);
    assert.equal(run.launches[0].verbatim, false);
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('a win32 `.cmd` shim reaches %ComSpec% with verbatim args', async () => {
  const binDir = tmpdir('ctm-canary-cmd-');
  // Windows is case-insensitive, but the resolver is literal on a POSIX host: match PATHEXT's `.CMD`.
  fs.writeFileSync(path.join(binDir, 'claude.CMD'), '@echo off\r\n');
  const run = await runResolvedCanary({ platform: 'win32', pathDir: binDir });
  try {
    const launch = run.launches[0];
    assert.equal(launch.bin, 'C:\\Windows\\System32\\cmd.exe', 'a batch file cannot be exec’d directly');
    assert.deepEqual(launch.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.equal(launch.verbatim, true, 'the caller must pass windowsVerbatimArguments');
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('POSIX keeps today’s bare name byte for byte', async () => {
  const run = await runResolvedCanary({ platform: 'linux', pathDir: '/nonexistent/path' });
  try {
    assert.equal(run.launches.length, 1);
    assert.equal(run.launches[0].bin, 'claude', 'POSIX is untouched: node-pty searches PATH itself');
    assert.equal(run.launches[0].verbatim, false);
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

// --- The pty child is handed ONE command line, never a re-escaped argv ----------------------
//
// node-pty has no `windowsVerbatimArguments` option (grep node-pty/lib: absent). Its own
// `argsToCommandLine` re-escapes every `"` inside an ARGUMENT ARRAY as `\"`, so the seam's ready-made
// `%ComSpec% /d /s /c "<line>"` wrapper reached cmd.exe as `/d /s /c "\"C:\…\claude.CMD\""`; `/s`
// stripped the outer pair, leaving `\"C:\…\claude.CMD\"` and ERROR_INVALID_NAME. node-pty DOES pass a
// STRING through untouched, so `spawnPtyChild` now joins the wrapper into one command line. These two
// tests leave `deps.spawn` unset, so the canary's REAL spawn runs with a fake node-pty, and read
// exactly what node-pty is handed.

/** Run one canary through the REAL `spawnPtyChild` with a fake node-pty, capturing the pty.spawn call. */
async function runRealSpawnCanary({ platform, pathDir }) {
  const work = tmpdir('ctm-canary-cmdline-');
  const tmpRoot = path.join(work, 'tmp');
  fs.mkdirSync(tmpRoot);
  const decoy = path.join(work, '.claude.json');
  fs.writeFileSync(decoy, '{}\n');
  const spawns = [];
  const fakePty = {
    spawn: (file, args, opts) => {
      spawns.push({ file, args, opts });
      return { pid: 4242, onData: () => {}, onExit: () => {}, kill: () => {} };
    },
  };
  const result = await runClaudeLaunchCanary({
    deadlineMs: 1,
    deps: {
      tmpRoot,
      homeDir: work,
      realConfigPath: decoy,
      env: { PATH: pathDir || '', PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe', SystemRoot: 'C:\\Windows' },
      platform,
      resolveFs: win32StatFs(),
      pty: fakePty,
      setTimeoutImpl: (fn) => setTimeout(fn, 1),
      ensureTrust: async () => ({ added: false, keys: [], skipped: [] }),
    },
  });
  return { work, spawns, result };
}

test('a win32 `.cmd` shim reaches node-pty as ONE command line, with no windowsVerbatimArguments', async () => {
  const binDir = tmpdir('ctm-canary-cmdline-bin-');
  fs.writeFileSync(path.join(binDir, 'claude.CMD'), '@echo off\r\n');
  const run = await runRealSpawnCanary({ platform: 'win32', pathDir: binDir });
  try {
    assert.equal(run.spawns.length, 1, 'the canary spawned node-pty once');
    const call = run.spawns[0];
    assert.equal(call.file, 'C:\\Windows\\System32\\cmd.exe', 'a batch file is executed through %ComSpec%');
    assert.equal(typeof call.args, 'string', 'node-pty must receive a STRING command line, not an array it would re-escape');
    assert.match(call.args, /^\/d \/s \/c "/, 'the wrapper is joined in the order cmd.exe reads it');
    assert.ok(call.args.includes('claude.CMD'), 'the shim path stays inside the one command line');
    assert.ok(!call.args.includes('\\"'), 'no re-escaped quote survives -- that was the ERROR_INVALID_NAME bug');
    assert.equal(call.opts.windowsVerbatimArguments, undefined, 'node-pty ignores the flag; it is dropped, never passed');
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});

test('POSIX hands node-pty the argv array unchanged', async () => {
  const run = await runRealSpawnCanary({ platform: 'linux', pathDir: '/nonexistent/path' });
  try {
    assert.equal(run.spawns.length, 1, 'the canary spawned node-pty once');
    const call = run.spawns[0];
    assert.equal(call.file, 'claude', 'POSIX keeps the bare name -- node-pty searches PATH itself');
    assert.ok(Array.isArray(call.args), 'POSIX args stay an array');
    assert.equal(call.args[0], '--add-dir');
    assert.equal(call.opts.windowsVerbatimArguments, undefined);
  } finally {
    fs.rmSync(run.work, { recursive: true, force: true });
  }
});
