'use strict';

// Shell-harness tests for bin/restart-ctm.sh's dependency preflight.
// The script must
// refuse (exit 76) BEFORE attempting any restart action when deps-doctor reports a
// broken package, and must proceed past the preflight (never exit 76) once deps are
// satisfied or when CTM_SKIP_DEPS_PREFLIGHT=1.
//
// SAFETY: this test runs a COPY of restart-ctm.sh rooted at a throwaway fixture
// directory (fixture/packages/ctm/bin/restart-ctm.sh), never the real repo
// script — the harness never spawns bin/restart-ctm.sh with a working directory or
// SCRIPT_DIR that resolves to the real repo. CTM_PORT is always pointed at an unused
// high localhost port (never 3456). `launchctl` is shadowed on PATH with a stub that
// ALWAYS reports "not installed" so the script's launchd-kickstart recovery path can
// never reach a real `launchctl kickstart`/`start` call against com.memda.server —
// the one mechanism that could reach the live primary. Nothing in this file invokes
// the real bin/restart-ctm.sh, launchctl, or any code path that could touch a real
// CTM/Memda process.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('@memda/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { projectDirs } = require('../../../tools/lib-repo-layout');
const test = require('node:test');

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
// The fixture tree below is laid out the way THIS tree is (tools/lib-repo-layout.js#projectDirs), never
// with literals. Two things depend on it. (1) The script under test walks UP from its own directory
// (`$SCRIPT_DIR/../..`, rewritten to `../../..` by the export), so the script has to sit one segment
// deeper in the export for that walk to land on the fixture root. (2) The preflight probes
// `<root>/packages/<name>` before the checkout's own directory name, so the projects have to hold
// their package.json at the layout's directory — a fixture with the script at `packages/ctm/bin/` but
// no manifest there makes the probe pick an empty `packages/ctm` and the doctor exit 2 (unverifiable).
const PROJECT_DIRS = projectDirs(APP_ROOT);
const CTM_DIR = PROJECT_DIRS.ctm;
// The two workspace projects the preflight checks: the layout's directory, and the LOG LABEL the
// script names each by (bin/restart-ctm.sh's `for PKG in ...`, brand-renamed in the export). The
// labels below stay INLINE where they are read, on purpose: the export rewrites a `const X = ['…']`
// list of bare directory names through the path map, and a label is a NAME, not a directory.
const PKG_DIRS = [PROJECT_DIRS.ctm, PROJECT_DIRS['memda']];
// The fixture-tree path of the script under test: the depth is the layout's, the name is the script's.
const fixtureScriptPath = (root) => path.join(root, CTM_DIR, 'bin', 'restart-ctm.sh');

const REAL_SCRIPT = path.join(__dirname, '..', 'bin', 'restart-ctm.sh');
const REAL_DEPS_DOCTOR = binScript('deps-doctor.js', __dirname);
const UNUSED_PORT = 39217; // never 3456; nothing listens here.

function writeJSON(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2));
}

function writeExec(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.chmodSync(p, 0o755);
}

// Builds a fixture repo tree: <root>/<REPO_BIN_DIR>/deps-doctor.js (real copy),
// <root>/<CTM_DIR>/bin/restart-ctm.sh (real copy — this is what we exec),
// <root>/<CTM_DIR>/package.json (+ node_modules), <root>/<AGENT_DIR>/package.json
// (+ node_modules). `healthy` controls whether the declared dependency is actually
// installed.
function makeFixture({ healthy }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-preflight-'));
  fs.mkdirSync(path.join(root, REPO_BIN_DIR), { recursive: true });
  fs.copyFileSync(REAL_DEPS_DOCTOR, path.join(root, REPO_BIN_DIR, 'deps-doctor.js'));

  const scriptSrc = fs.readFileSync(REAL_SCRIPT, 'utf8');
  writeExec(fixtureScriptPath(root), scriptSrc);

  for (const dir of PKG_DIRS) {
    writeJSON(path.join(root, dir, 'package.json'), {
      name: path.basename(dir),
      version: '1.0.0',
      dependencies: { 'left-pad': '^1.0.0' },
    });
    if (healthy) {
      writeJSON(path.join(root, dir, 'node_modules', 'left-pad', 'package.json'), {
        name: 'left-pad',
        version: '1.0.5',
      });
    }
    // broken: no node_modules at all -> deps-doctor reports the dependency missing.
  }

  // Stub launchctl: ALWAYS reports "not installed" for both kickstart and start, so
  // the launchd-kickstart recovery path can never reach a real launchd call. This is
  // the safety backstop — even if a future edit changed CTM_PORT handling, this stub
  // still makes any real `launchctl kickstart`/`start` against com.memda.server
  // impossible from this test process.
  const stubBin = path.join(root, 'stub-bin');
  writeExec(path.join(stubBin, 'launchctl'), '#!/bin/bash\nexit 1\n');
  // restart-ctm.sh picks its supervisor from `uname -s`; pin macOS so this file keeps testing the
  // launchd path, and stub systemctl so a Linux runner can never reach the real user manager.
  writeExec(path.join(stubBin, 'uname'), '#!/bin/bash\nprintf \'Darwin\\n\'\n');
  writeExec(path.join(stubBin, 'systemctl'), '#!/bin/bash\nexit 1\n');
  // Stub curl only for the (unused) case where a future edit ever routes through a
  // path this harness doesn't expect — a fast, deterministic non-2xx failure. The
  // real system curl against UNUSED_PORT already fails fast (connection refused), so
  // this is redundant defense-in-depth, not load-bearing for the assertions below.

  return { root, stubBin };
}

function run(fx, extraEnv = {}) {
  const scriptPath = fixtureScriptPath(fx.root);
  try {
    const out = execFileSync('bash', [scriptPath], {
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        PATH: `${fx.stubBin}:${process.env.PATH}`,
        HOME: fx.root, // keep any $HOME-relative lookups inside the fixture, never real $HOME
        CTM_PORT: String(UNUSED_PORT),
        ...extraEnv,
      },
    });
    return { code: 0, output: out };
  } catch (err) {
    return {
      code: typeof err.status === 'number' ? err.status : -1,
      output: `${err.stdout || ''}${err.stderr || ''}`,
    };
  }
}

test('broken fixture -> refuses with exit 76 BEFORE any restart action, message names the report path', () => {
  const fx = makeFixture({ healthy: false });
  try {
    const { code, output } = run(fx);
    assert.equal(code, 76, `expected exit 76, got ${code}: ${output}`);
    assert.match(output, /Dependency preflight FAILED for ctm/);
    // Per-user log dir (HOME is the fixture root here) — never a fixed /tmp path.
    assert.match(output, /report: .*\/\.memda\/logs\/ctm-deps-doctor-ctm\.log/);
    // The refusal must fire before the script ever announces attempting the API
    // restart / launchd recovery — those log lines must be absent.
    assert.doesNotMatch(output, /CTM restarting via API/);
    assert.doesNotMatch(output, /Attempting launchd restart/);
    assert.doesNotMatch(output, /Recovering via launchd kickstart/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('healthy fixture -> preflight passes, script proceeds past it (fails later at the unreachable-API/launchd step, NOT exit 76)', () => {
  const fx = makeFixture({ healthy: true });
  try {
    const { code, output } = run(fx);
    assert.notEqual(code, 76, `must not refuse on a healthy tree; got exit 76: ${output}`);
    assert.match(output, /Attempting launchd restart/, 'proceeded past preflight to the API step');
    // The script now refuses a launchd kickstart against any non-primary CTM_PORT
    // BEFORE reaching launchctl at all -- the stubbed launchctl is never invoked.
    assert.match(output, /Refusing launchd kickstart: CTM_PORT=\d+ is not the primary/, 'refused before ever reaching the stubbed launchctl');
    for (const pkg of ['ctm', 'memda']) {
      assert.ok(
        fs.existsSync(path.join(fx.root, '.memda', 'logs', `ctm-deps-doctor-${pkg}.log`)),
        `deps-doctor ran and logged for ${pkg} (per-user dir under fixture HOME)`,
      );
    }
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('CTM_SKIP_DEPS_PREFLIGHT=1 skips the preflight entirely, even on a broken tree', () => {
  const fx = makeFixture({ healthy: false });
  try {
    const logPath = path.join(fx.root, '.memda', 'logs', 'ctm-deps-doctor-ctm.log');
    const { code, output } = run(fx, { CTM_SKIP_DEPS_PREFLIGHT: '1' });
    assert.notEqual(code, 76, `skip must bypass the refusal; got exit 76: ${output}`);
    assert.doesNotMatch(output, /Dependency preflight FAILED/);
    assert.equal(
      fs.existsSync(logPath),
      false,
      'deps-doctor must not have run at all when skipped (fixture HOME log dir stays empty)',
    );
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
