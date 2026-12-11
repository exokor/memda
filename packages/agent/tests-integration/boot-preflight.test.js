'use strict';

// unit tests for the extracted preflight module (packages/agent/lib/boot-preflight.js)
// — injectable exit/log/env, no real process.exit, no touching the real
// ~/.memda/live-data dir (MEMDA_LIVE_DATA_DIR override, per test tmp HOME).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName, BIN_PROBE_SCRIPT } = require('@memda/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);

const { runBootPreflight } = require('../lib/boot-preflight');

const tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2));
}

// Builds a fixture repo shape: <root>/bin/deps-doctor.js (real doctor, copied
// via require of the real module — no vendoring a second copy) and
// <root>/pkg/ as the checked package dir, so runBootPreflight's bin-directory
// probe (packages/shared/repo-root.js resolveBinDir: the dir carrying bounded.js) under
// pkgDir/.. finds it. The dir is named by this tree's resolver (bin/, or tools/
// in the OSS export), so the fixture models whichever layout runs the test.
const REAL_DOCTOR_PATH = binScript('deps-doctor.js', __dirname);

function makeRepoFixture(prefix, { withDoctor = true, manifest, installed } = {}) {
  const root = mkTmp(prefix);
  const pkgDir = path.join(root, 'pkg');
  writeJson(path.join(pkgDir, 'package.json'), manifest || { name: 'fixture-pkg', dependencies: {} });
  for (const [name, version] of Object.entries(installed || {})) {
    writeJson(path.join(pkgDir, 'node_modules', name, 'package.json'), { name, version });
  }
  if (withDoctor) {
    fs.mkdirSync(path.join(root, REPO_BIN_DIR), { recursive: true });
    fs.copyFileSync(REAL_DOCTOR_PATH, path.join(root, REPO_BIN_DIR, 'deps-doctor.js'));
    fs.writeFileSync(path.join(root, REPO_BIN_DIR, BIN_PROBE_SCRIPT), '');
  }
  return pkgDir;
}

function makeLogSink() {
  const lines = { log: [], warn: [], error: [] };
  return {
    lines,
    log: { log: (m) => lines.log.push(m), warn: (m) => lines.warn.push(m), error: (m) => lines.error.push(m) },
  };
}

test('(a) broken fixture tree -> exit(76), boot-failure.json names the missing module', () => {
  const pkgDir = makeRepoFixture('boot-preflight-broken-', {
    manifest: { name: 'fixture-pkg', dependencies: { 'totally-missing-dep': '^1.0.0' } },
    installed: {},
  });
  const liveDataDir = mkTmp('boot-preflight-livedata-broken-');
  const { log } = makeLogSink();
  const exitCalls = [];

  runBootPreflight({
    pkgDir,
    env: { MEMDA_LIVE_DATA_DIR: liveDataDir },
    exit: (code) => exitCalls.push(code),
    log,
  });

  assert.deepEqual(exitCalls, [76]);
  const reportPath = path.join(liveDataDir, 'boot-failure.json');
  assert.ok(fs.existsSync(reportPath), 'boot-failure.json must be written');
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.phase, 'verify');
  assert.equal(report.code, 76);
  assert.equal(report.cause, 'deps_incomplete');
  assert.ok(report.missing.some((m) => m.name === 'totally-missing-dep'));
  assert.ok(Number.isInteger(report.pid));
  assert.ok(typeof report.at === 'string' && report.at.length > 0);
});

test('(a2) stderr is exactly one line naming the missing dep', () => {
  const pkgDir = makeRepoFixture('boot-preflight-broken2-', {
    manifest: { name: 'fixture-pkg', dependencies: { 'another-missing-dep': '^1.0.0' } },
    installed: {},
  });
  const liveDataDir = mkTmp('boot-preflight-livedata-broken2-');
  const sink = makeLogSink();

  runBootPreflight({
    pkgDir,
    env: { MEMDA_LIVE_DATA_DIR: liveDataDir },
    exit: () => {},
    log: sink.log,
  });

  assert.equal(sink.lines.error.length, 1);
  assert.match(sink.lines.error[0], /another-missing-dep/);
  assert.doesNotMatch(sink.lines.error[0], /\n\s+at /); // no stack trace embedded
});

test('(b) ok tree -> no exit, deps-doctor-memda.json report written', () => {
  const pkgDir = makeRepoFixture('boot-preflight-ok-', {
    manifest: { name: 'fixture-pkg', dependencies: { 'present-dep': '^1.0.0' } },
    installed: { 'present-dep': '1.2.3' },
  });
  const liveDataDir = mkTmp('boot-preflight-livedata-ok-');
  const sink = makeLogSink();
  const exitCalls = [];

  runBootPreflight({
    pkgDir,
    env: { MEMDA_LIVE_DATA_DIR: liveDataDir },
    exit: (code) => exitCalls.push(code),
    log: sink.log,
  });

  assert.deepEqual(exitCalls, []);
  const reportPath = path.join(liveDataDir, 'deps-doctor-memda.json');
  assert.ok(fs.existsSync(reportPath));
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.ok, true);
  assert.equal(typeof report.nodeVersion, 'string');
  assert.equal(typeof report.abi, 'string');
  assert.ok(sink.lines.log.some((l) => /\[boot-preflight\] ok in [\d.]+ms/.test(l)));
});

test('(c) doctor missing -> skip + log one line, no exit, no files written', () => {
  const pkgDir = makeRepoFixture('boot-preflight-nodoctor-', { withDoctor: false });
  const liveDataDir = mkTmp('boot-preflight-livedata-nodoctor-');
  const sink = makeLogSink();
  const exitCalls = [];

  runBootPreflight({
    pkgDir,
    env: { MEMDA_LIVE_DATA_DIR: liveDataDir },
    exit: (code) => exitCalls.push(code),
    log: sink.log,
  });

  assert.deepEqual(exitCalls, []);
  assert.ok(sink.lines.log.some((l) => l === '[boot-preflight] deps-doctor not found, skipping'));
  assert.deepEqual(fs.existsSync(liveDataDir) ? fs.readdirSync(liveDataDir) : [], []);
});

test('(d) doctor throws -> warn + no exit, no files written', () => {
  const pkgDir = makeRepoFixture('boot-preflight-throws-', {
    manifest: { name: 'fixture-pkg', dependencies: {} },
  });
  // Corrupt the copied doctor so checkDeps() throws instead of returning.
  const doctorPath = path.join(pkgDir, '..', REPO_BIN_DIR, 'deps-doctor.js');
  fs.writeFileSync(doctorPath, "module.exports = { checkDeps: () => { throw new Error('doctor exploded'); } };");
  const liveDataDir = mkTmp('boot-preflight-livedata-throws-');
  const sink = makeLogSink();
  const exitCalls = [];

  runBootPreflight({
    pkgDir,
    env: { MEMDA_LIVE_DATA_DIR: liveDataDir },
    exit: (code) => exitCalls.push(code),
    log: sink.log,
  });

  assert.deepEqual(exitCalls, []);
  assert.ok(sink.lines.warn.some((l) => /doctor exploded/.test(l)));
  assert.deepEqual(fs.existsSync(liveDataDir) ? fs.readdirSync(liveDataDir) : [], []);
});

test('(e) MEMDA_DEPS_DOCTOR=0 -> no-op, no exit, no logs, no files written', () => {
  const pkgDir = makeRepoFixture('boot-preflight-disabled-', {
    manifest: { name: 'fixture-pkg', dependencies: { 'totally-missing-dep': '^1.0.0' } },
    installed: {},
  });
  const liveDataDir = mkTmp('boot-preflight-livedata-disabled-');
  const sink = makeLogSink();
  const exitCalls = [];

  runBootPreflight({
    pkgDir,
    env: { MEMDA_LIVE_DATA_DIR: liveDataDir, MEMDA_DEPS_DOCTOR: '0' },
    exit: (code) => exitCalls.push(code),
    log: sink.log,
  });

  assert.deepEqual(exitCalls, []);
  assert.deepEqual(sink.lines.log, []);
  assert.deepEqual(sink.lines.warn, []);
  assert.deepEqual(sink.lines.error, []);
  assert.deepEqual(fs.existsSync(liveDataDir) ? fs.readdirSync(liveDataDir) : [], []);
});
