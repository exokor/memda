'use strict';

// For the `create-memda service`
// reinstall. They drive the REAL CLI `service` verb against the generated fake launchd manager,
// wrapped by a small script that models CTM's own SIGTERM recovery helper
// (packages/ctm/lib/launchd-recovery.js): on `bootout` with the no-respawn sentinel ABSENT, the next
// `print` / `bootstrap` finds the job bootstrapped again from the plist.
//
// No real launchctl runs and no real HOME is touched: HOME is a temp dir, and every service command
// goes through CUTOVER_FAKE_SERVICE_BIN (lib/service-exec.js).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { main } = require('../bin/create-memda');
const { tmpDir } = require('./helpers');
const { writeFakeServiceManager } = require('../lib/cutover/fake-service-manager');
const serviceUnit = require('../lib/service-unit');

const UID = typeof process.getuid === 'function' ? process.getuid() : 0;
const LABEL = 'com.memda.server';
const PORT = 3456;
const SVC = `gui/${UID}/${LABEL}`;

// The wrapper script: the generated fake launchd manager, plus the recovery-helper behaviour that
// turned a bug report into a false failure. It records one JSON line per call, so a test can see
// whether the sentinel existed (and what it held) when the bootout ran.
function helperWrapperSource({ generatedLaunchctl, sentinel, plist, domain, journal, bootstrapFails = null }) {
  return [
    '#!/usr/bin/env node',
    "'use strict';",
    "// models CTM's SIGTERM recovery helper on top of the generated fake launchd manager",
    'const { spawnSync } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const nodePath = require("node:path");',
    `const GENERATED = ${JSON.stringify(generatedLaunchctl)};`,
    `const SENTINEL = ${JSON.stringify(sentinel)};`,
    `const PLIST = ${JSON.stringify(plist)};`,
    `const DOMAIN = ${JSON.stringify(domain)};`,
    `const JOURNAL = ${JSON.stringify(journal)};`,
    `const PENDING = ${JSON.stringify(`${journal}.pending`)};`,
    `const BOOTSTRAP_FAILS = ${JSON.stringify(bootstrapFails)};`,
    'const args = process.argv.slice(2);',
    'const verb = args[0];',
    'function delegate(list) {',
    '  const r = spawnSync(process.execPath, [GENERATED, ...list], { encoding: "utf8" });',
    '  return { status: r.status === null ? 1 : r.status, stdout: r.stdout || "", stderr: r.stderr || "" };',
    '}',
    'function sentinelBody() {',
    '  try { return fs.readFileSync(SENTINEL, "utf8"); } catch (error) { return null; }',
    '}',
    'fs.mkdirSync(nodePath.dirname(JOURNAL), { recursive: true });',
    'fs.appendFileSync(JOURNAL, JSON.stringify({ verb, sentinel: fs.existsSync(SENTINEL), body: sentinelBody(), pending: fs.existsSync(PENDING) }) + "\\n");',
    'if (verb === "bootout") {',
    '  const out = delegate(args);',
    '  if (!fs.existsSync(SENTINEL)) fs.writeFileSync(PENDING, "1");',
    '  process.stdout.write(out.stdout);',
    '  process.stderr.write(out.stderr);',
    '  process.exit(out.status);',
    '}',
    'if (verb === "bootstrap" && BOOTSTRAP_FAILS) {',
    '  process.stderr.write(BOOTSTRAP_FAILS.stderr);',
    '  process.exit(BOOTSTRAP_FAILS.status);',
    '}',
    'if ((verb === "print" || verb === "bootstrap") && fs.existsSync(PENDING)) {',
    '  fs.rmSync(PENDING, { force: true });',
    '  delegate(["bootstrap", DOMAIN, PLIST]);',
    '}',
    'const out = delegate(args);',
    'process.stdout.write(out.stdout);',
    'process.stderr.write(out.stderr);',
    'process.exit(out.status);',
    '',
  ].join('\n');
}

// A sandbox HOME with the marker, a checkout with a server entry and a pinned-node stub, the
// generated fakes, and the helper wrapper as CUTOVER_FAKE_SERVICE_BIN. The job is pre-loaded through
// the generated fake directly, so the install under test is a REINSTALL of a running job.
function world(t, opts = {}) {
  const platform = opts.platform || 'darwin';
  const base = tmpDir(t);
  const home = path.join(base, 'sandbox-home');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, '.cutover-sandbox'), '');

  const nodeBin = path.join(home, '.memda', 'notarized-node', 'bin', 'node');
  fs.mkdirSync(path.dirname(nodeBin), { recursive: true });
  fs.writeFileSync(nodeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const checkout = path.join(base, 'checkout');
  fs.mkdirSync(path.join(checkout, 'packages', 'ctm'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'packages', 'ctm', 'server.js'), '// fixture server entry\n');

  const root = path.join(base, 'svc-root');
  const fakeDir = path.join(base, 'fakes');
  const generated = writeFakeServiceManager({
    dir: fakeDir,
    root,
    home,
    systemdUserDir: path.join(home, '.config', 'systemd', 'user'),
    agentsDir: path.join(home, 'Library', 'LaunchAgents'),
  });

  const plan = serviceUnit.planServiceInstall({ platform, home, checkout, nodeBin, port: PORT, uid: UID, fs });
  const plist = plan.manifest.plist;
  const sentinel = serviceUnit.sentinelPath(home);
  const wrapperDir = path.join(base, 'wrapper-bin');
  fs.mkdirSync(wrapperDir, { recursive: true });
  const journal = path.join(base, 'helper.jsonl');
  fs.writeFileSync(path.join(wrapperDir, 'launchctl'), helperWrapperSource({
    generatedLaunchctl: path.join(fakeDir, 'launchctl'), sentinel, plist, domain: `gui/${UID}`, journal, bootstrapFails: opts.bootstrapFails || null,
  }), { mode: 0o755 });

  // Pre-create the install's files and load the job, as a running install would be loaded.
  for (const file of plan.files) {
    fs.mkdirSync(path.dirname(file.path), { recursive: true });
    fs.writeFileSync(file.path, file.content, { mode: file.mode });
  }
  if (platform === 'darwin') {
    spawnSync(process.execPath, [path.join(fakeDir, 'launchctl'), 'bootstrap', `gui/${UID}`, plist], { encoding: 'utf8' });
  }
  fs.rmSync(generated.calls, { force: true }); // the install's calls are the ones under test

  if (opts.preexistingSentinel !== undefined) {
    fs.mkdirSync(path.dirname(sentinel), { recursive: true });
    fs.writeFileSync(sentinel, opts.preexistingSentinel, { mode: 0o644 });
  }
  if (opts.lingerPrints !== undefined) {
    const stateFile = generated.state;
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    state.lingerPrints = { ...(state.lingerPrints || {}), [LABEL]: opts.lingerPrints };
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  let clock = 0;
  const logs = [];
  const deps = {
    fs,
    env: { CUTOVER_FAKE_SERVICE_BIN: platform === 'darwin' ? wrapperDir : fakeDir },
    home: base, // NOT the sandbox home: isRealHome is false, so makeServiceExec guards the calls
    platform,
    execPath: '/usr/bin/env node',
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    now: opts.now || (() => Date.now()),
    sleep: opts.sleep || (() => Promise.resolve()),
    run: (cmd, args, runOpts = {}) => {
      const r = spawnSync(cmd, args, { encoding: 'utf8', ...runOpts });
      return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    },
    isPortFree: async () => true,
    httpGet: opts.httpGet || (async () => 200),
  };
  void clock;

  return { base, home, checkout, root, fakeDir, generated, plist, sentinel, wrapperDir, journal, deps, logs, plan };
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function runService(w, extra = []) {
  return main(['service', '--checkout', w.checkout, '--home', w.home, '--port', String(PORT), ...extra], w.deps);
}

test('a reinstall holds the sentinel, settles, starts once, and is judged by health', async (t) => {
  const w = world(t);
  const code = await runService(w);
  const out = w.logs.join('\n');
  assert.equal(code, 0, out);
  assert.match(out, /Installed the service for /);

  const bootstraps = readJsonl(w.generated.calls).filter((call) => call.argv[0] === 'bootstrap');
  // The installer's own bootstrap must not fail with status 5 (EIO) -- on the unfixed tree the
  // respawned job makes it fail and the CLI still reports success.
  assert.equal(bootstraps.filter((call) => call.status === 5).length, 0, `a bootstrap failed with EIO: ${JSON.stringify(bootstraps)}`);
  // Exactly one successful bootstrap.
  assert.equal(bootstraps.filter((call) => call.status === 0).length, 1, JSON.stringify(bootstraps));

  // The sentinel existed when the bootout ran ...
  const bootout = readJsonl(w.journal).find((line) => line.verb === 'bootout');
  assert.ok(bootout, 'a bootout ran');
  assert.equal(bootout.sentinel, true, 'the respawn sentinel existed at bootout time');
  // ... and is gone at the end (the run owned it, and released it).
  assert.equal(fs.existsSync(w.sentinel), false, 'the sentinel is absent at the end');
});

test('health never becomes ready -> exit 1 with the checklist, sentinel absent', async (t) => {
  let clock = 0;
  const w = world(t, { httpGet: async () => 0, now: () => clock, sleep: async (ms) => { clock += ms; } });
  const code = await runService(w);
  const out = w.logs.join('\n');
  assert.equal(code, 1, out);
  assert.match(out, /did not start\. Check:/);
  assert.match(out, new RegExp(`launchctl print ${SVC} shows the job loaded with a pid`));
  assert.match(out, new RegExp(`curl -fsS http://127\\.0\\.0\\.1:${PORT}/livez`));
  assert.match(out, new RegExp(`curl -fsS http://127\\.0\\.0\\.1:${PORT + 1}/healthz`));
  assert.match(out, /Then rerun: create-memda service --checkout /);
  assert.doesNotMatch(out, /manual repair/);
  assert.equal(fs.existsSync(w.sentinel), false, 'the sentinel is absent at the end');
});

test('a bootstrap failure while not loaded -> exit 1 naming the stderr', async (t) => {
  const w = world(t, { bootstrapFails: { status: 5, stderr: 'Invalid property list\n' } });
  const code = await runService(w);
  const out = w.logs.join('\n');
  assert.equal(code, 1, out);
  assert.match(out, /launchctl bootstrap failed: Invalid property list/);
  assert.doesNotMatch(out, /manual repair/);
});

test('a linger longer than the settle bound -> exit 1 with "still loaded after"', async (t) => {
  let clock = 0;
  // A clock that skips ahead: the bound is 65 s and the poll interval 250 ms, so this converges in a
  // handful of iterations instead of 260.
  const w = world(t, { lingerPrints: 10_000, now: () => clock, sleep: async (ms) => { clock += Math.max(ms, 5_000); } });
  const code = await runService(w);
  const out = w.logs.join('\n');
  assert.equal(code, 1, out);
  assert.match(out, new RegExp(`launchd job ${SVC} still loaded after 65000 ms`));
});

test('a pre-existing sentinel is not rewritten, and the plan removes it at the end', async (t) => {
  const w = world(t, { preexistingSentinel: 'PRE' });
  const code = await runService(w);
  const out = w.logs.join('\n');
  assert.equal(code, 0, out);
  // The hold did not rewrite the sentinel it found ...
  const bootout = readJsonl(w.journal).find((line) => line.verb === 'bootout');
  assert.equal(bootout.sentinel, true);
  assert.equal(bootout.body, 'PRE', 'the pre-existing sentinel kept its bytes through the bootout');
  assert.equal(bootout.pending, false, 'no helper respawn was armed');
  // ... and the plan's own deferred removal deleted it at the end (today's documented intent).
  assert.equal(fs.existsSync(w.sentinel), false);
  assert.equal(readJsonl(w.generated.calls).filter((call) => call.argv[0] === 'bootstrap' && call.status === 5).length, 0);
});

// --- additional shapes ---------------------------------------------------------

test('probe: --no-wait returns after the start without probing health', async (t) => {
  let probed = 0;
  const w = world(t, { httpGet: async () => { probed += 1; return 0; } });
  const code = await runService(w, ['--no-wait']);
  const out = w.logs.join('\n');
  assert.equal(code, 0, out);
  assert.match(out, /--no-wait/);
  assert.match(out, /Installed the service for /);
  assert.equal(probed, 0, 'no health probe ran');
  assert.equal(fs.existsSync(w.sentinel), false);
});

test('probe: the linux reinstall keeps its systemctl path and never touches launchd', async (t) => {
  const w = world(t, { platform: 'linux' });
  const code = await runService(w);
  const out = w.logs.join('\n');
  assert.equal(code, 0, out);
  assert.match(out, /run: systemctl --user daemon-reload/);
  assert.match(out, /run: systemctl --user disable --now memda\.service/);
  assert.match(out, /run: systemctl --user enable --now memda\.service/);
  assert.doesNotMatch(out, /launchctl/);
});

test('probe: a darwin dry run changes nothing and writes no sentinel', async (t) => {
  const w = world(t, { preexistingSentinel: undefined });
  const code = await runService(w, ['--dry-run']);
  const out = w.logs.join('\n');
  assert.equal(code, 0, out);
  // The darwin plan carries no `commands` (the launchd start/stop is not a plan command), so a dry run
  // reports the writes, the backups and the deferred removals -- byte for byte today's output.
  assert.match(out, /would write: /);
  assert.match(out, /would remove: .*[\\/]\.ctm-no-respawn/);
  assert.doesNotMatch(out, /launchctl/);
  assert.equal(fs.existsSync(w.sentinel), false, 'a dry run writes no sentinel');
  assert.equal(fs.existsSync(w.journal), false, 'a dry run runs no launchctl');
});
