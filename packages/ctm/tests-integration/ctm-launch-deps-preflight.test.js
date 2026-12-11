'use strict';

// Behavioral tests for the npm-dependency preflight block added to tools/ctm-launch.sh
// Unlike the
// dependency preflight in bin/restart-ctm.sh (which REFUSES the restart on a broken
// verdict), this launchd boot path must NEVER block the exec: launchd's KeepAlive would
// just respawn into the same refusal every ~5s. So a broken tree must still reach the
// exec point (asserted here via CTM_LAUNCH_PRINT_CHOICE, which prints the chosen runtime
// and exits 0 without actually execing the server), and the doctor's verdict must be
// recorded to <CTM_DEPS_LOG_DIR>/ctm-boot-deps-check.log as evidence (per-user dir in
// production — $HOME/.memda/logs — never a fixed world-writable /tmp path).
//
// SAFETY: CTM_LAUNCH_PRINT_CHOICE=1 makes the script print the runtime it WOULD exec and
// exit — it never actually spawns the CTM/Memda server, so these tests cannot reach any
// real process. HOME is pointed at a throwaway fixture dir for the runtime-identity
// candidate ladder, matching tests/ctm-launch-identity.test.js's existing pattern.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('@memda/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { projectDirs } = require('../../../tools/lib-repo-layout');
const test = require('node:test');

const SCRIPT = binScript('ctm-launch.sh', __dirname);
const PINNED = 'v25.2.1';
const FAKE_NODE = `#!/bin/bash\necho "${PINNED}"\n`;

function writeExec(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.chmodSync(p, 0o755);
}

function makeHomeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launch-deps-'));
  const home = path.join(dir, 'home');
  const pinned = path.join(dir, 'pinned-node');
  const logDir = path.join(dir, 'deps-logs');
  writeExec(pinned, FAKE_NODE);
  return { dir, home, pinned, logDir };
}

function runPrintChoice(fx) {
  return execFileSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: fx.home,
      CTM_LAUNCH_PRINT_CHOICE: '1',
      CTM_LAUNCH_NODE_BIN: fx.pinned,
      CTM_DEPS_LOG_DIR: fx.logDir,
    },
  }).trim();
}

test('deps preflight runs (log written) and does not block reaching the exec-choice point', () => {
  const fx = makeHomeFixture();
  try {
    const logPath = path.join(fx.logDir, 'ctm-boot-deps-check.log');
    const chosen = runPrintChoice(fx);
    assert.ok(chosen, 'script still reached the exec-choice point and printed a runtime');
    assert.ok(fs.existsSync(logPath), 'deps preflight ran and left evidence');
    const log = fs.readFileSync(logPath, 'utf8');
    assert.match(log, /=== ctm ===/);
    assert.match(log, /=== memda ===/);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('deps preflight never blocks the boot path (source: no `exit` inside the deps-preflight block)', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const start = src.indexOf('npm-dependency preflight');
  assert.ok(start > 0, 'deps preflight block present');
  const end = src.indexOf('# Prefer a STABLE-IDENTITY node', start);
  assert.ok(end > start, 'block end marker present');
  const block = src.slice(start, end);
  assert.doesNotMatch(block, /\bexit\s+\d/, 'the launchd boot path must never refuse on broken deps');
});

test('preflight overhead on a healthy repo is bounded by work: one node launch per package, no repair', () => {
  // Work counter: the former "<600ms of CPU" bound measured host load as
  // much as work. The preflight's cost is the processes it launches, so count them: the pinned node
  // records every invocation, and a healthy boot runs exactly one preflight per package and never
  // the repair path (which would spawn `npm install`).
  const fx = makeHomeFixture();
  try {
    const callsPath = path.join(fx.dir, 'node-calls');
    writeExec(fx.pinned, `#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(callsPath)}\necho "${PINNED}"\n`);
    const chosen = runPrintChoice(fx);
    assert.equal(chosen, fx.pinned, 'the script reached the exec-choice point');
    const calls = fs.readFileSync(callsPath, 'utf8').split('\n').filter(Boolean);
    const preflight = calls.filter((line) => /(?:ctm-deps-preflight|deps-doctor)\.js /.test(line));
    assert.equal(preflight.length, 2, `one preflight node launch per package, got:\n${calls.join('\n')}`);
    assert.match(preflight[0], /packages\/ctm\/bin\/ctm-deps-preflight\.js /);
    assert.match(preflight[1], DEPS_DOCTOR_LAUNCH_RE);
    assert.ok(preflight.every((line) => !/--repair\b/.test(line)), 'a print-choice boot never takes the repair (npm install) path');
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ── the PUBLIC lane runs NO npm repair preflight ──────────────────────────────────────────
//
// A PUBLIC payload is qualified for ONE runtime tuple and its dependencies were verified by its
// installer. The boot preflight resolves npm through the ambient toolchain, and a managed payload
// must never expose its authenticated runtime closure to that. So the PUBLIC lane reaches the exec
// choice with NO preflight at all — while the SOURCE lane keeps the historical block above.
//
// The world below is a throwaway copy of the real tools/ctm-launch.sh + tools/node-bin.sh, with a
// controlled tools/managed-node-bin.js and a deps-doctor that WOULD leave evidence if the block ran.
// No primary script, service entry or real runtime is touched.

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');

// The two directories the launch expectation names are the LAYOUT's own, never literals: the
// repo's bin directory ('bin' here, 'tools' in the OSS export) and the agent project's directory
// ('memda' here, 'packages/agent' there — tools/lib-repo-layout.js#projectDirs). Escaped, because
// both are matched inside a RegExp.
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const DEPS_DOCTOR_LAUNCH_RE = new RegExp(
  `${escapeRegExp(REPO_BIN_DIR)}/deps-doctor\\.js .*${escapeRegExp(projectDirs(APP_ROOT)['memda'])}$`,
);

function managedNodeBinStub(rawNode) {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));",
    "const role = manifest.memdaRuntime.role;",
    'const args = process.argv.slice(2);',
    "if (args.length === 0) {",
    `  process.stdout.write(role === 'source' ? 'source\\n' : ${JSON.stringify(`${rawNode}\n`)});`,
    '  process.exit(0);',
    '}',
    "if (args.length === 1 && args[0] === '--role') { process.stdout.write(role + '\\n'); process.exit(0); }",
    'process.exit(78);',
    '',
  ].join('\n');
}

function makePublicWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launch-deps-public-'));
  const payload = path.join(dir, 'payload');
  const home = path.join(dir, 'home');
  const logDir = path.join(dir, 'deps-logs');
  fs.mkdirSync(path.join(payload, REPO_BIN_DIR), { recursive: true });
  fs.mkdirSync(path.join(payload, 'packages', 'shared'), { recursive: true });
  fs.mkdirSync(path.join(payload, 'packages', 'ctm', 'bin'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(payload, REPO_BIN_DIR, 'ctm-launch.sh'));
  fs.copyFileSync(binScript('node-bin.sh', __dirname, { root: APP_ROOT }), path.join(payload, REPO_BIN_DIR, 'node-bin.sh'));
  const policyBytes = fs.readFileSync(path.join(APP_ROOT, 'packages', 'shared', 'release-runtime-policy.json'));
  fs.writeFileSync(path.join(payload, 'packages', 'shared', 'release-runtime-policy.json'), policyBytes);
  fs.writeFileSync(path.join(payload, 'package.json'), `${JSON.stringify({
    name: 'ctm-launch-deps-fixture',
    version: '0.0.0',
    memdaRuntime: {
      schemaVersion: 1,
      role: 'public',
      policySha256: crypto.createHash('sha256').update(policyBytes).digest('hex'),
    },
  }, null, 2)}\n`);

  const rawNode = path.join(payload, 'runtime', 'bin', 'node');
  writeExec(rawNode, FAKE_NODE);
  fs.writeFileSync(path.join(payload, REPO_BIN_DIR, 'managed-node-bin.js'), managedNodeBinStub(rawNode));

  // Present so the preflight block WOULD run and WOULD leave evidence if the lane leaked into it: a
  // doctor always exits 0, and the block truncates its log file before it runs anything.
  writeExec(path.join(payload, REPO_BIN_DIR, 'deps-doctor.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  writeExec(path.join(payload, 'packages', 'ctm', 'bin', 'ctm-deps-preflight.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');

  const callerNode = path.join(dir, 'caller-provided-node');
  writeExec(callerNode, '#!/bin/bash\necho CALLER_PROVIDED_NODE_RAN\n');
  return { dir, payload, home, logDir, rawNode, callerNode, script: path.join(payload, REPO_BIN_DIR, 'ctm-launch.sh') };
}

function runPublicPrintChoice(fx) {
  return execFileSync('bash', [fx.script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: fx.home,
      CTM_LAUNCH_PRINT_CHOICE: '1',
      CTM_LAUNCH_NODE_BIN: fx.callerNode,
      CTM_DEPS_LOG_DIR: fx.logDir,
    },
  }).trim();
}

test('PUBLIC: no npm repair preflight runs and the exec choice is still reached', () => {
  const fx = makePublicWorld();
  try {
    const chosen = runPublicPrintChoice(fx);
    assert.equal(chosen, fx.rawNode, 'the proved managed runtime is what the launcher would exec');
    assert.equal(fs.existsSync(path.join(fx.logDir, 'ctm-boot-deps-check.log')), false,
      'a PUBLIC payload runs no npm dependency/repair preflight');
    assert.equal(fs.existsSync(fx.logDir), false, 'the PUBLIC lane does not even create the log directory');
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('SOURCE: the same world declaring SOURCE keeps the preflight and its evidence', () => {
  const fx = makePublicWorld();
  try {
    fs.writeFileSync(path.join(fx.payload, 'package.json'), `${JSON.stringify({
      name: 'ctm-launch-deps-fixture',
      version: '0.0.0',
      memdaRuntime: { schemaVersion: 1, role: 'source' },
    }, null, 2)}\n`);
    const chosen = runPublicPrintChoice(fx);
    assert.equal(chosen, fx.callerNode, 'a SOURCE checkout keeps CTM_LAUNCH_NODE_BIN');
    const logPath = path.join(fx.logDir, 'ctm-boot-deps-check.log');
    assert.ok(fs.existsSync(logPath), 'the SOURCE lane still records the preflight verdict');
    assert.match(fs.readFileSync(logPath, 'utf8'), /=== ctm ===/);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});
