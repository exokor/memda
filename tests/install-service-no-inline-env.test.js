'use strict';

// Security finding (security review): tools/install-service.sh used to read EVERY key of
// <repo>/.env and inline key + value into the launchd plist's EnvironmentVariables, written with
// `cat > "$PLIST"` at the umask default -- so provider API keys and tokens sat world-readable in
// ~/Library/LaunchAgents/<label>.plist, on every machine the export ships to. The checkout service kit
// (packages/installer/lib/service-unit.js) is the fix; this test is its alarm:
//
// * no .env key NAME and no .env VALUE may appear in any file the kit generates (pure planning, so
// nothing here runs launchctl/systemctl or touches a real home);
// * every generated file is user-private (plist/unit 0600, launcher 0700);
// * tools/install-service.sh is a thin wrapper that names no environment file and hands off to the
// installer CLI -- proven by a static read AND by a dry run through the real CLI.

const test = require('node:test');
const assert = require('node:assert/strict');
const nodeFs = require('node:fs');
const nodeOs = require('node:os');
const nodePath = require('node:path');
const childProcess = require('node:child_process');
const { binScript } = require('../packages/shared/repo-root.js');
const SU = require('../packages/installer/lib/service-unit.js');
const { parseArgs, UsageError } = require('../packages/installer/lib/args.js');
const { CURRENT, LEGACY } = require('../packages/installer/lib/brand.js');

// Key names and values a provider credential would have: neither may appear in any generated file.
const SECRETS = Object.freeze([
  ['SENTINEL_KEY_NAME_A', 'sentinel-value-1'],
  ['ANTHROPIC_API_KEY', 'sk-sentinel-value-do-not-reference-2'],
  ['TELEMETRY_INGEST_TOKEN', 'sentinel-value-3'],
]);
// CTM_PORT is the ONE non-secret key the plist is allowed to carry -- and only from the plan. The
// checkout's .env pins a different port; that value must never be the one written.
const NON_SECRET_KEY = 'CTM_PORT';
const NON_SECRET_ENV_VALUE = '39999';
const SENTINEL_LINES = [...SECRETS.map(([key, value]) => `${key}=${value}`), `${NON_SECRET_KEY}=${NON_SECRET_ENV_VALUE}`];

function tmpDir(t, prefix) {
  const dir = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), prefix)));
  t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A checkout this kit can plan for, with the sentinel environment file in it. The CTM directory's own
// name comes from the kit (the tools layout and the export spell it differently).
function makeCheckout(t, root) {
  const checkout = nodePath.join(root, 'checkout');
  const ctmDir = nodePath.join(checkout, SU.CTM_DIR_CANDIDATES[0]);
  nodeFs.mkdirSync(nodePath.join(ctmDir, 'bin'), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(ctmDir, 'server.js'), '// server\n');
  nodeFs.writeFileSync(nodePath.join(ctmDir, 'bin', 'ctm-service-entry.js'), '// service entry\n');
  nodeFs.mkdirSync(nodePath.join(checkout, 'bin'), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(checkout, 'bin', 'node-bin.sh'), '#!/bin/sh\necho /opt/node/bin/node\n');
  nodeFs.writeFileSync(nodePath.join(checkout, '.env'), `${SENTINEL_LINES.join('\n')}\n`, { mode: 0o600 });
  return checkout;
}

function planBoth(checkout, home) {
  const brand = { legacy: LEGACY, current: CURRENT };
  return [
    SU.planServiceInstall({ platform: 'darwin', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, uid: 501, brand }),
    SU.planServiceInstall({ platform: 'linux', home, checkout, nodeBin: '/opt/node/bin/node', port: 3456, brand }),
  ];
}

test('no .env key name or value reaches any file the service kit generates', (t) => {
  const home = tmpDir(t, 'cw-no-inline-');
  const checkout = makeCheckout(t, home);
  const generated = planBoth(checkout, home).flatMap((plan) => plan.files);
  assert.equal(generated.length, 3, 'darwin writes the launcher and the plist, linux the unit');
  for (const file of generated) {
    for (const [key, value] of SECRETS) {
      assert.ok(!file.content.includes(key), `${key} reached ${file.path}`);
      assert.ok(!file.content.includes(value), `the value of ${key} reached ${file.path}`);
    }
    assert.ok(!file.content.includes(NON_SECRET_ENV_VALUE), `${NON_SECRET_ENV_VALUE} (the .env port) reached ${file.path}`);
  }
 // The port comes from the plan; the .env in this checkout pins a different one.
  const plist = generated.find((file) => file.path.endsWith('.plist'));
  assert.match(plist.content, /<key>CTM_PORT<\/key>\s*<string>3456<\/string>/);
 // What the plist DOES carry: the non-secret, plan-derived keys the legacy wrapper also set.
  for (const key of ['Label', 'ProcessType', 'ProgramArguments', 'WorkingDirectory', 'PATH', 'HOME', 'RunAtLoad', 'KeepAlive', 'ThrottleInterval', 'ExitTimeOut', 'StandardOutPath', 'StandardErrorPath']) {
    assert.ok(plist.content.includes(`<key>${key}</key>`), `the plist keeps ${key}`);
  }
});

test('the kit writes its files at user-private modes (plist/unit 0600, launcher 0700)', (t) => {
  const home = tmpDir(t, 'cw-no-inline-modes-');
  const checkout = makeCheckout(t, home);
  const calls = [];
  const exec = (file, args = []) => { calls.push([file, ...args]); return { status: 0, stdout: '', stderr: '' }; };
  for (const plan of planBoth(checkout, home)) {
    for (const file of plan.files) {
      assert.equal(file.mode & 0o077, 0, `${file.path} is planned world/group readable`);
    }
    SU.applyPlan(plan, { exec });
    for (const file of plan.files) {
      assert.equal(nodeFs.statSync(file.path).mode & 0o777, file.mode, `${file.path} landed at 0${file.mode.toString(8)}`);
    }
    assert.equal(nodeFs.statSync(plan.manifestPath).mode & 0o777, 0o600, 'the manifest is 0600');
  }
  assert.deepEqual(calls, [['systemctl', '--user', 'daemon-reload']], 'only the systemd unit needs a daemon-reload');
});

test('tools/install-service.sh names no environment file and delegates to the installer CLI', () => {
  const script = binScript('install-service.sh', __dirname);
  const text = nodeFs.readFileSync(script, 'utf8');
 // Comments may explain the history; CODE may not name it, read it or source it.
  const code = text.replace(/^[^\S\n]*#.*$/gm, '');
  assert.ok(!/\.env/.test(code), 'the wrapper must not name the checkout environment file in code');
  assert.ok(!/(^|\s)(source|\.)\s/.test(code), 'and must not source one');
  assert.ok(!/\bENV_VARS\b|read -r line/.test(code), 'and must not read it line by line');
 // Layout-agnostic on purpose: the entry's directory moves in the export (`packages/installer/` ->
 // `packages/installer/`) and its basename is brand-renamed, so name the shape, not the layout -- the
 // dry run below is what proves the resolution actually lands in whichever tree runs this.
  assert.match(code, /INSTALLER="\$ROOT\//, 'it resolves the installer entry under the checkout root');
  assert.match(code, /service --checkout/, 'and delegates to the installer CLI');
});

test('the wrapper dry-runs through the installer CLI without writing under HOME', (t) => {
  const home = tmpDir(t, 'cw-wrapper-home-');
  const env = { ...process.env, HOME: home };
  delete env.CTM_PORT; // never let the host's own port reach the plan
  const r = childProcess.spawnSync('bash', [binScript('install-service.sh', __dirname), '--dry-run'], { encoding: 'utf8', env, timeout: 120_000 });
  assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.match(r.stdout, /would write: .*(\.plist|\.service)/, 'it printed the plan');
  assert.deepEqual(nodeFs.readdirSync(home), [], 'a dry run writes nothing under HOME');
});

test('the `service` CLI parses its verbs and refuses a --home that is not this HOME', async (t) => {
  const parsed = parseArgs(['service', '--checkout', '/co', '--port', '4000', '--uninstall']);
  assert.equal(parsed.command, 'service');
  assert.equal(parsed.flags.checkout, '/co');
  assert.equal(parsed.flags.uninstall, true);
  assert.equal(parsed.flags.port, 4000);
  assert.equal(parseArgs(['service', '--checkout', '/co']).flags.install, undefined, 'no verb means install');
  assert.throws(() => parseArgs(['service']), (e) => e instanceof UsageError && /--checkout/.test(e.message));
  assert.throws(() => parseArgs(['service', '--checkout', '/co', '--install', '--uninstall']), (e) => e instanceof UsageError && /at most one/.test(e.message));
  assert.throws(() => parseArgs(['switch', '--checkout', '/co', '--uninstall']), (e) => e instanceof UsageError && /only for/.test(e.message));

  const { main } = require('../packages/installer/bin/create-memda.js');
  const root = tmpDir(t, 'cw-service-cli-');
  const checkout = makeCheckout(t, root);
  const realHome = nodePath.join(root, 'real-home');
  const otherHome = nodePath.join(root, 'other-home');
  nodeFs.mkdirSync(realHome, { recursive: true });
  nodeFs.mkdirSync(otherHome, { recursive: true });
  const deps = {
    fs: nodeFs, env: {}, platform: process.platform, execPath: process.execPath,
    home: realHome, run: () => ({ status: 1, stdout: '', stderr: '' }),
    log: () => {}, warn: () => {},
  };
  const lines = [];
  const code = await main(
    ['service', '--checkout', checkout, '--home', otherHome, '--json'],
    { ...deps, log: (line) => lines.push(line) },
  );
  assert.equal(code, 1, lines.join('\n'));
  const payload = JSON.parse(lines[lines.length - 1]);
  assert.equal(payload.exitCode, 1);
  assert.match(payload.refusals[0], /refusing to change the service/);
  assert.deepEqual(nodeFs.readdirSync(otherHome), [], 'the refusal wrote nothing');
});

test('inside a rehearsal sandbox the CLI installs (and uninstalls) through the fake service manager', async (t) => {
  const { main } = require('../packages/installer/bin/create-memda.js');
  const root = tmpDir(t, 'cw-service-sandbox-');
  const checkout = makeCheckout(t, root);
  const home = nodePath.join(root, 'sandbox-home');
  nodeFs.mkdirSync(nodePath.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(home, '.cutover-sandbox'), '');
  const fakeBin = nodePath.join(root, 'fake-bin');
  nodeFs.mkdirSync(fakeBin, { recursive: true });
  for (const name of ['launchctl', 'systemctl']) nodeFs.writeFileSync(nodePath.join(fakeBin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const calls = [];
 // darwin, because the no-respawn sentinel and its plist/launcher are the darwin half of the kit --
 // the platform the shipped wrapper actually runs on.
  const deps = {
    fs: nodeFs, env: { CUTOVER_FAKE_SERVICE_BIN: fakeBin }, platform: 'darwin', execPath: process.execPath,
    home: nodePath.join(root, 'the-real-home'), log: () => {}, warn: () => {},
    run: (file, args = []) => {
      calls.push([file, ...args]);
      if (file === 'bash') return { status: 0, stdout: `${process.execPath}\n`, stderr: '' };
 // A real `launchctl print <svc>` exits non-zero for a job launchd does not have (113, "Could not
 // find service") -- that non-zero IS what lib/launchd-job-control.js#waitLaunchdJobGone reads as
 // "the job is gone". Status 0 here would mean "still loaded", so the settle loop would poll until
 // its 65 s bound and the install would refuse.
      if (args[0] === 'print') return { status: 113, stdout: '', stderr: 'Could not find service\n' };
      return { status: 0, stdout: '', stderr: '' };
    },
    isPortFree: async (probePort) => { calls.push(['<port-free>', probePort]); return true; },
    sleep: async (ms) => { calls.push(['<sleep>', ms]); },
 // The darwin reinstall hands `deps.now` to lib/launchd-job-control.js (bootoutAndSettle /
 // startConverged) as its clock seam, exactly like `deps.sleep` above; the real realDeps() supplies
 // `() => Date.now()`. Without it the settle loop calls `undefined()` and the install refuses.
    now: () => Date.now(),
 // The post-start health wait (lib/service.js#probe) reads /livez and /healthz through `deps.httpGet`
 // and polls until both answer 200 (or 120 s). A fake manager starts nothing real, so this reports
 // "up" -- otherwise `probe` throws, the wait runs its full 120 s and the install refuses.
    httpGet: async () => 200,
 // Before its first stop command `runServiceCommand` asks the RUNNING CTM's restart gate
 // (lib/service-gate.js#waitForServiceGate) and, with no `fetch` seam, falls back to the GLOBAL
 // fetch -- dialing the operator's real primary port 3456 and polling every 15 s for up to two
 // hours. This sandbox runs no CTM, so report ECONNREFUSED, the gate's `no_ctm` answer, and the
 // switch proceeds at once (a test process must never touch the live primary port).
    fetch: async () => { const error = new Error('fetch failed'); error.cause = { code: 'ECONNREFUSED' }; throw error; },
  };
 // A stale no-respawn sentinel: an install must clear it, an uninstall must write it (self-recovery).
  const sentinel = SU.sentinelPath(home, CURRENT);
  nodeFs.mkdirSync(nodePath.dirname(sentinel), { recursive: true });
  nodeFs.writeFileSync(sentinel, '');

  const lines = [];
  const code = await main(['service', '--checkout', checkout, '--home', home, '--json'], { ...deps, log: (line) => lines.push(line) });
  assert.equal(code, 0, lines.join('\n'));
  const installed = JSON.parse(lines[lines.length - 1]);
  assert.equal(installed.ok, true);
  assert.equal(nodeFs.existsSync(sentinel), false, 'a (re)install clears the stale uninstall sentinel');
  for (const file of installed.files) {
    assert.equal(nodeFs.statSync(file).mode & 0o077, 0, `${file} is not world/group readable`);
  }
 // The old wrapper's stop -> wait-for-the-port -> start order, with the wait driven by the probe.
  const stopAt = calls.findIndex(([file, verb]) => String(file).endsWith('launchctl') && verb === 'bootout');
  const probeAt = calls.findIndex(([file]) => file === '<port-free>');
  const startAt = calls.findIndex(([file, verb]) => String(file).endsWith('launchctl') && verb === 'bootstrap');
  assert.ok(stopAt >= 0 && probeAt > stopAt && startAt > probeAt, `expected stop -> port probe -> start, got ${JSON.stringify(calls)}`);
  assert.equal(calls[probeAt][1], 3456, 'the probe names the plan port');
 // Every service command went to the FAKE, by absolute path -- never the real launchctl/systemctl.
  const serviceCalls = calls.filter(([file]) => nodePath.dirname(file) === fakeBin);
  assert.ok(serviceCalls.length > 0, 'the fake service manager was used');
  assert.equal(calls.some(([file]) => nodePath.dirname(file) !== fakeBin && /(^|\/)(launchctl|systemctl)$/.test(file)), false);
  for (const file of installed.files) {
    const body = nodeFs.readFileSync(file, 'utf8');
    for (const [key, value] of SECRETS) {
      assert.ok(!body.includes(key) && !body.includes(value), `${key} reached ${file}`);
    }
    assert.ok(!body.includes(NON_SECRET_ENV_VALUE), `the .env port value reached ${file}`);
  }

  lines.length = 0;
  const undoCode = await main(['service', '--checkout', checkout, '--home', home, '--uninstall', '--json'], { ...deps, log: (line) => lines.push(line) });
  assert.equal(undoCode, 0, lines.join('\n'));
  for (const file of installed.files) assert.equal(nodeFs.existsSync(file), false, `${file} was removed`);
  assert.equal(nodeFs.existsSync(sentinel), true, 'the uninstall writes the no-respawn sentinel (kept semantics)');
});
