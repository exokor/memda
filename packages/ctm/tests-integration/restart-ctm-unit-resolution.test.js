'use strict';
// @test-inputs: ../bin/restart-ctm.sh ../bin/restart-ledger-append.js ../lib/restart-ledger.js ../lib/lifecycle-journal.js ../lib/data-dir.js ../lib/env-flags.js ../../../tools/lib-env-flags-core.js

// restart-ctm.sh acts only on
// the unit that runs the LIVE CTM -- never `start` a unit the service manager reports disabled/masked.
//
// SAFETY: same fixture-copy pattern as tests-integration/restart-ctm-kickstart-ledger.test.js: a COPY
// of restart-ctm.sh + its lib/bin dependencies runs in a throwaway fixture; `uname` is faked to Linux,
// `systemctl`/`lsof`/`ss`/`launchctl` are all shadowed on PATH, and `curl` exits 7 -- so no real
// service manager, no real port, and no real CTM is ever touched. A fake /proc (CTM_PROC_ROOT) supplies
// the cgroup the script parses for the port owner. CTM_PORT=3456 is passed ONLY to reach the recovery
// branch; the curl stub still handles the call, so no socket to 3456 is opened.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, resolveRepoRootByBinDir } = require('@memda/shared/repo-root');
const test = require('node:test');

const CTM_ROOT = path.join(__dirname, '..');
const REAL_SCRIPT = path.join(CTM_ROOT, 'bin', 'restart-ctm.sh');
const REAL_LEDGER_APPEND = path.join(CTM_ROOT, 'bin', 'restart-ledger-append.js');
const LIB_FILES = ['restart-ledger.js', 'lifecycle-journal.js', 'data-dir.js', 'env-flags.js'];
const REPO_ROOT = resolveRepoRootByBinDir(__dirname);
const REAL_ENV_FLAGS_CORE = binScript('lib-env-flags-core.js', __dirname);
const CTM_PKG_REL = path.relative(REPO_ROOT, CTM_ROOT);
const ENV_FLAGS_CORE_REL = path.relative(REPO_ROOT, REAL_ENV_FLAGS_CORE);
const PRIMARY_PORT = 3456;

function writeExec(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.chmodSync(p, 0o755);
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-ctm-unit-'));
  writeExec(path.join(root, CTM_PKG_REL, 'bin', 'restart-ctm.sh'), fs.readFileSync(REAL_SCRIPT, 'utf8'));
  fs.copyFileSync(REAL_LEDGER_APPEND, path.join(root, CTM_PKG_REL, 'bin', 'restart-ledger-append.js'));
  fs.mkdirSync(path.join(root, CTM_PKG_REL, 'lib'), { recursive: true });
  for (const file of LIB_FILES) {
    fs.copyFileSync(path.join(CTM_ROOT, 'lib', file), path.join(root, CTM_PKG_REL, 'lib', file));
  }
  fs.mkdirSync(path.dirname(path.join(root, ENV_FLAGS_CORE_REL)), { recursive: true });
  fs.copyFileSync(REAL_ENV_FLAGS_CORE, path.join(root, ENV_FLAGS_CORE_REL));

  const stubBin = path.join(root, 'stub-bin');
  writeExec(path.join(stubBin, 'uname'), '#!/bin/bash\nprintf \'%s\\n\' Linux\n');
  writeExec(path.join(stubBin, 'launchctl'), '#!/bin/bash\nexit 1\n');
  // systemctl: records argv, answers the three read-only probes the script makes, and exits 0 for
  // `start`. Unit states come from $CTM_TEST_UNIT_STATES (`unit=state` lines). NEVER real systemd.
  writeExec(path.join(stubBin, 'systemctl'), [
    '#!/bin/bash',
    '[[ -n "${CTM_TEST_SYSTEMCTL_ARGV:-}" ]] && printf \'%s\\n\' "$*" >> "$CTM_TEST_SYSTEMCTL_ARGV"',
    'args=" $* "',
    'unit=""',
    'for a in "$@"; do case "$a" in *.service) unit="$a" ;; esac; done',
    'case "$args" in *" start "*) exit 0 ;; esac',
    'case "$args" in',
    '  *" -p UnitFileState"*)',
    '    printf \'UnitFileState=%s\\n\' "$(sed -n "s/^${unit}=//p" "${CTM_TEST_UNIT_STATES:-/dev/null}" 2>/dev/null | head -n1)"',
    '    exit 0 ;;',
    '  *" -p LoadState"*) printf \'LoadState=%s\\n\' "${CTM_TEST_LOAD_STATE:-loaded}"; exit 0 ;;',
    '  *" show "*) printf \'LoadState=%s\\nActiveState=inactive\\nSubState=dead\\nMainPID=0\\n\' "${CTM_TEST_LOAD_STATE:-loaded}"; exit 0 ;;',
    'esac',
    'exit 0',
  ].join('\n'));
  // lsof: prints the pid the fake /proc attributes the port to ($CTM_TEST_PORT_PID), else nothing.
  writeExec(path.join(stubBin, 'lsof'), '#!/bin/bash\n[[ -n "${CTM_TEST_PORT_PID:-}" ]] && printf \'%s\\n\' "$CTM_TEST_PORT_PID"\nexit 0\n');
  writeExec(path.join(stubBin, 'ss'), '#!/bin/bash\nexit 0\n');
  // curl: the API restart call fails (exit 7 = connection refused) so the script reaches its
  // recovery branch; /api/health then answers, so the post-recovery wait returns at once. No socket.
  writeExec(path.join(stubBin, 'curl'), [
    '#!/bin/bash',
    'for a in "$@"; do case "$a" in *"/api/health"*) exit 0 ;; esac; done',
    'exit 7',
  ].join('\n'));
  return { root, stubBin };
}

function run(fx, extraEnv = {}) {
  const scriptPath = path.join(fx.root, CTM_PKG_REL, 'bin', 'restart-ctm.sh');
  const ledgerPath = path.join(fx.root, 'restart-ledger.jsonl');
  try {
    const out = execFileSync('bash', [scriptPath], {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        PATH: `${fx.stubBin}:${process.env.PATH}`,
        HOME: fx.root,
        CTM_PORT: String(PRIMARY_PORT),
        CTM_SKIP_DEPS_PREFLIGHT: '1',
        CTM_RESTART_LEDGER_PATH: ledgerPath,
        USER: 'test-requester',
        ...extraEnv,
      },
    });
    return { code: 0, output: out, ledgerPath, argvPath: extraEnv.CTM_TEST_SYSTEMCTL_ARGV };
  } catch (err) {
    return { code: typeof err.status === 'number' ? err.status : -1, output: `${err.stdout || ''}${err.stderr || ''}`, ledgerPath, argvPath: extraEnv.CTM_TEST_SYSTEMCTL_ARGV };
  }
}

function readLines(p) {
  if (!p || !fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
}

function ledgerRows(p) {
  return readLines(p).map((line) => JSON.parse(line));
}

function withProcRoot(fx, { pid = null, unit = 'memda.service' } = {}) {
  const procRoot = path.join(fx.root, 'proc');
  if (pid) {
    fs.mkdirSync(path.join(procRoot, String(pid)), { recursive: true });
    fs.writeFileSync(path.join(procRoot, String(pid), 'cgroup'), `0::/user.slice/user-501.slice/user@501.service/app.slice/${unit}\n`);
  } else {
    fs.mkdirSync(procRoot, { recursive: true });
  }
  return procRoot;
}

test('the port owner resolves memda.service; a disabled ctm.service is never started', () => {
  const fx = makeFixture();
  const statesFile = path.join(fx.root, 'unit-states');
  fs.writeFileSync(statesFile, 'memda.service=enabled\nctm.service=disabled\n');
  const argvPath = path.join(fx.root, 'systemctl-argv');
  const procRoot = withProcRoot(fx, { pid: 4242, unit: 'memda.service' });
  const res = run(fx, {
    CTM_TEST_UNIT_STATES: statesFile, CTM_TEST_SYSTEMCTL_ARGV: argvPath,
    CTM_TEST_PORT_PID: '4242', CTM_PROC_ROOT: procRoot,
  });
  const calls = readLines(argvPath);
  const starts = calls.filter((c) => c.includes(' start '));
  assert.deepEqual(starts, ['--user start memda.service'], `must start the live unit only: ${JSON.stringify(calls)}`);
  assert.ok(!calls.some((c) => c.includes('start ctm.service')), 'never starts the disabled legacy unit');
  assert.equal(res.code, 0, `expected a successful recovery; output=${res.output}`);
});

test('with no port owner, the first enabled unit among memda/ctm is used', () => {
  const fx = makeFixture();
  const statesFile = path.join(fx.root, 'unit-states');
  fs.writeFileSync(statesFile, 'memda.service=enabled\nctm.service=disabled\n');
  const argvPath = path.join(fx.root, 'systemctl-argv');
  const procRoot = withProcRoot(fx, { pid: null });
  run(fx, { CTM_TEST_UNIT_STATES: statesFile, CTM_TEST_SYSTEMCTL_ARGV: argvPath, CTM_PROC_ROOT: procRoot });
  const starts = readLines(argvPath).filter((c) => c.includes(' start '));
  assert.deepEqual(starts, ['--user start memda.service']);
  assert.ok(!readLines(argvPath).some((c) => c.includes('start ctm.service')));
});

test('an explicit CTM_SYSTEMD_UNIT wins over resolution', () => {
  const fx = makeFixture();
  const statesFile = path.join(fx.root, 'unit-states');
  fs.writeFileSync(statesFile, 'memda.service=enabled\nctm.service=disabled\ncustom.service=enabled\n');
  const argvPath = path.join(fx.root, 'systemctl-argv');
  run(fx, { CTM_TEST_UNIT_STATES: statesFile, CTM_TEST_SYSTEMCTL_ARGV: argvPath, CTM_SYSTEMD_UNIT: 'custom.service', CTM_TEST_PORT_PID: '4242' });
  const starts = readLines(argvPath).filter((c) => c.includes(' start '));
  assert.deepEqual(starts, ['--user start custom.service']);
});

test('when only a disabled unit exists the script refuses and ledgers refused:unit-disabled', () => {
  const fx = makeFixture();
  const statesFile = path.join(fx.root, 'unit-states');
  fs.writeFileSync(statesFile, 'memda.service=disabled\nctm.service=disabled\n');
  const argvPath = path.join(fx.root, 'systemctl-argv');
  const procRoot = withProcRoot(fx, { pid: null });
  const res = run(fx, { CTM_TEST_UNIT_STATES: statesFile, CTM_TEST_SYSTEMCTL_ARGV: argvPath, CTM_PROC_ROOT: procRoot });
  assert.equal(res.code, 1, `a disabled unit must refuse (exit 1); output=${res.output}`);
  assert.ok(!readLines(argvPath).some((c) => c.includes(' start ')), 'no unit is ever started');
  const reasons = ledgerRows(res.ledgerPath).map((r) => r.reason);
  assert.ok(reasons.some((r) => /^refused:unit-disabled /.test(r)), `expected a refused:unit-disabled row: ${JSON.stringify(reasons)}`);
});

test('a masked unit is refused too', () => {
  const fx = makeFixture();
  const statesFile = path.join(fx.root, 'unit-states');
  fs.writeFileSync(statesFile, 'memda.service=masked\nctm.service=masked\n');
  const argvPath = path.join(fx.root, 'systemctl-argv');
  const procRoot = withProcRoot(fx, { pid: null });
  const res = run(fx, { CTM_TEST_UNIT_STATES: statesFile, CTM_TEST_SYSTEMCTL_ARGV: argvPath, CTM_PROC_ROOT: procRoot });
  assert.equal(res.code, 1);
  assert.ok(!readLines(argvPath).some((c) => c.includes(' start ')));
  assert.ok(ledgerRows(res.ledgerPath).some((r) => /^refused:unit-disabled /.test(r.reason)));
});

test('script rows carry a numeric pid, a parentCommand and the script action', () => {
  const fx = makeFixture();
  const statesFile = path.join(fx.root, 'unit-states');
  fs.writeFileSync(statesFile, 'memda.service=enabled\nctm.service=disabled\n');
  const res = run(fx, { CTM_TEST_UNIT_STATES: statesFile, CTM_PROC_ROOT: withProcRoot(fx, { pid: null }) });
  const [row] = ledgerRows(res.ledgerPath);
  assert.equal(row.method, 'script-api');
  assert.ok(Number.isSafeInteger(row.requester.pid) && row.requester.pid > 0, `numeric pid: ${JSON.stringify(row.requester)}`);
  assert.ok(row.requester.parentCommand.length > 0, 'non-empty parentCommand');
  assert.equal(row.requester.action, 'script');
});
