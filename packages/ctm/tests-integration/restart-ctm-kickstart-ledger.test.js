'use strict';
// @test-inputs: ../bin/restart-ctm.sh ../bin/restart-ledger-append.js ../lib/restart-ledger.js ../lib/lifecycle-journal.js ../lib/data-dir.js ../lib/env-flags.js ../../../tools/lib-env-flags-core.js ../../../packages/installer/lib/brand.js

// bin/restart-ctm.sh's
// launchd-kickstart fallback (a SIGKILL recovery path) must NEVER be silent about why the
// graceful API path was skipped -- it ledgers a `method=script-kickstart` entry (through the
// SAME lib/restart-ledger.js writer the server uses) BEFORE calling launchctl, every time.
//
// SAFETY: same fixture-copy pattern as tests-integration/restart-preflight.test.js -- runs a
// COPY of restart-ctm.sh + its lib/bin dependencies rooted at a throwaway fixture directory,
// never the real repo script. CTM_PORT is a fixed NON-PRIMARY sentinel (39218, never 3456) that
// is never connected to: `curl` is shadowed on PATH with a stub that snapshots the ledger and
// exits 7, so this file makes no network call and cannot restart any service. `launchctl`,
// `systemctl` and `uname` are all shadowed on PATH with stubs, so no run here can reach a real
// launchd job, a real systemd unit, or the real primary CTM on port 3456. The systemd cases that
// must exercise the "primary port" recovery branch pass CTM_PORT=3456 explicitly -- but curl is
// STILL the stub, so no socket is ever opened; the stub records the URL it was handed, which is
// the causal proof that the stub (not a real curl) handled it.
// CTM_SKIP_DEPS_PREFLIGHT=1 bypasses the (unrelated) dependency preflight so this fixture stays
// focused on the supervisor/ledger behavior.
//
// THE SYSTEMD UNIT NAME. The restart script resolves the live unit: it was taught
// to resolve the unit that runs the LIVE CTM before it acts: $CTM_SYSTEMD_UNIT if set, else the unit
// owning the process listening on $CTM_PORT (/proc/<pid>/cgroup), else the first ENABLED unit among
// `memda.service` (the checkout unit this build installs) and `ctm.service` (the legacy unit). This
// file is about the supervisor/ledger behaviour around that action, not about the resolution itself
// (tests-integration/restart-ctm-unit-resolution.test.js owns that, hermetically). So `run()` pins
// CTM_SYSTEMD_UNIT to the production CHECKOUT unit, which is the script's own documented override and
// keeps every case host-independent: before this pin the PRIMARY_PORT cases read the real /proc, found
// whatever CTM the developer's machine happened to run on 3456, and resolved a unit name this file had
// hardcoded to the old default. The name comes from the ONE brand table (packages/installer/lib/brand.js
// CURRENT.checkoutServiceUnit), never a second local literal — the same import packages/agent tests use.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads: the legacy
// brand is private data read at run time, so without it CURRENT.checkoutServiceUnit derives to null and
// this file throws while it loads.
require('../tests/helpers/legacy-brand-fixture');

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, resolveRepoRootByBinDir } = require('@memda/shared/repo-root');
const { CURRENT } = require('create-memda/lib/brand.js');
const { gitIn } = require('../tests/helpers/git-repo-fixture');
const test = require('node:test');

// The systemd unit this build INSTALLS for a checkout — restart-ctm.sh's first enabled candidate and
// the unit its fallback start names ('memda.service' in this build). Never a local literal: the brand
// table is the one source (its LEGACY twin, the old brand's unit, is what a cutover only disables).
const CHECKOUT_SERVICE_UNIT = CURRENT.checkoutServiceUnit;
// The same name as a regex fragment, for the messages the script renders inside quotes.
const CHECKOUT_SERVICE_UNIT_RE = CHECKOUT_SERVICE_UNIT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const CTM_ROOT = path.join(__dirname, '..');
const REAL_SCRIPT = path.join(CTM_ROOT, 'bin', 'restart-ctm.sh');
const REAL_LEDGER_APPEND = path.join(CTM_ROOT, 'bin', 'restart-ledger-append.js');
const LIB_FILES = ['restart-ledger.js', 'lifecycle-journal.js', 'data-dir.js', 'env-flags.js'];
// The repository root THIS checkout runs in -- `<repo>` in this tree and `<repo>` in the OSS export
// too: the tool directory is what moves, not the root (packages/shared/repo-root.js). It comes
// from the bin-dir PROBE, never from counted `..`s, because the export relocates the project
// directory and a counted depth is exactly the layout literal that breaks there.
const REPO_ROOT = resolveRepoRootByBinDir(__dirname);
// lib/env-flags.js re-exports the shared core at `<repo root>/<bin dir>/lib-env-flags-core.js`, so the
// fixture has to carry that file too, at the same repo-relative path this checkout keeps it.
const REAL_ENV_FLAGS_CORE = binScript('lib-env-flags-core.js', __dirname);
// The fixture MIRRORS this checkout's own relative layout, so the path-mapped code it copies resolves
// inside the fixture exactly as it does in the real tree. Both facts are derived, never hard-coded: the
// CTM package's own repo-relative dir (`packages/ctm`) and
// the shared env-flags core's repo-relative path (`tools/lib-env-flags-core.js` here, `tools/...` in the
// export).
//
// WHY (an export-layout-only failure, cases that read the ledger): lib/env-flags.js's relative
// require is rewritten for the export's layout -- `../../../tools/lib-env-flags-core` becomes
// `../../../tools/lib-env-flags-core`, 3 levels up from `packages/ctm/lib/` -- while this fixture used
// to place the copied package at a hard-coded 2-level depth. The exported require then resolved OUTSIDE
// the fixture (`<tmp>/../tools/lib-env-flags-core.js`) -> MODULE_NOT_FOUND -> restart-ledger-append.js
// exited non-zero into restart-ctm.sh's `>/dev/null 2>&1 || true` -> the ledger stayed empty, so every
// case that reads it failed. Mirroring the real relative layout is what keeps the fixture honest in both
// trees.
const CTM_PKG_REL = path.relative(REPO_ROOT, CTM_ROOT);
const ENV_FLAGS_CORE_REL = path.relative(REPO_ROOT, REAL_ENV_FLAGS_CORE);
const NON_PRIMARY_PORT = 39218; // never 3456; a sentinel only -- the curl stub never connects to it.
// The primary port the recovery guard admits (script: `[[ "$CTM_PORT" != "3456" ]]`). Used ONLY by
// the recovery-path cases, and always with the curl stub -- no socket to 3456 is ever opened.
const PRIMARY_PORT = 3456;

function writeExec(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.chmodSync(p, 0o755);
}

// A curl stub that answers the API call with a CANNED response (`CTM_RESTART_STUB_BODY` +
// `CTM_RESTART_STUB_CODE`, the `-w '\n%{http_code}'` shape the script parses) and records its own
// argv, so a test can assert the URL the script built. The cases here are about the script's handling of
// a 409 -- no HTTP server is started and no port is ever connected.
const CANNED_CURL_SCRIPT = [
  '#!/bin/bash',
  'printf \'%s\\n%s\' "$CTM_RESTART_STUB_BODY" "$CTM_RESTART_STUB_CODE"',
  'printf \'%s\\n\' "$*" >> "$CTM_RESTART_CURL_ARGV"',
  'exit 0',
].join('\n');

// A curl stub that IS an API restart + health poller in one: `/api/restart/ctm` answers OK with the
// canned body, and `/api/health` fails for the first `CTM_TEST_HEALTH_FAILS` polls then succeeds --
// so a test can drive the script past its startup grace into the parked-detection window and back to
// healthy without a server. Records its argv (the URL it was handed) so a test can prove the stub,
// not a real curl, answered. No socket is ever opened.
const RESTART_OK_AND_HEALTH_CURL_SCRIPT = [
  '#!/bin/bash',
  'url=""',
  'for a in "$@"; do case "$a" in http*) url="$a" ;; esac; done',
  '[[ -n "${CTM_RESTART_CURL_ARGV:-}" ]] && printf \'%s\\n\' "$*" >> "$CTM_RESTART_CURL_ARGV"',
  'case "$url" in',
  '  *"/api/restart/ctm"*)',
  '    printf \'%s\\n%s\' "$CTM_RESTART_STUB_BODY" "$CTM_RESTART_STUB_CODE"',
  '    exit 0 ;;',
  '  *"/api/health"*)',
  '    n=$(cat "$CTM_TEST_HEALTH_COUNTER" 2>/dev/null || echo 0)',
  '    n=$((n+1))',
  '    printf \'%s\' "$n" > "$CTM_TEST_HEALTH_COUNTER"',
  '    if [[ "$n" -gt "${CTM_TEST_HEALTH_FAILS:-0}" ]]; then exit 0; fi',
  '    exit 7 ;;',
  'esac',
  'exit 7',
].join('\n');

function makeFixture({ curlScript = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-kickstart-ledger-'));
  const scriptSrc = fs.readFileSync(REAL_SCRIPT, 'utf8');
  writeExec(path.join(root, CTM_PKG_REL, 'bin', 'restart-ctm.sh'), scriptSrc);
  fs.copyFileSync(REAL_LEDGER_APPEND, path.join(root, CTM_PKG_REL, 'bin', 'restart-ledger-append.js'));
  fs.mkdirSync(path.join(root, CTM_PKG_REL, 'lib'), { recursive: true });
  for (const file of LIB_FILES) {
    fs.copyFileSync(path.join(CTM_ROOT, 'lib', file), path.join(root, CTM_PKG_REL, 'lib', file));
  }
  fs.mkdirSync(path.dirname(path.join(root, ENV_FLAGS_CORE_REL)), { recursive: true });
  fs.copyFileSync(REAL_ENV_FLAGS_CORE, path.join(root, ENV_FLAGS_CORE_REL));

  const stubBin = path.join(root, 'stub-bin');

  // Stub launchctl: records its argv (when CTM_TEST_LAUNCHCTL_ARGV is set), then exits
  // CTM_TEST_LAUNCHCTL_RC (default 1 = "not installed"). The default is the safety backstop that
  // makes a real kickstart/start against com.memda.server impossible from this test process.
  writeExec(
    path.join(stubBin, 'launchctl'),
    [
      '#!/bin/bash',
      '[[ -n "${CTM_TEST_LAUNCHCTL_ARGV:-}" ]] && printf \'%s\\n\' "$*" >> "$CTM_TEST_LAUNCHCTL_ARGV"',
      'exit "${CTM_TEST_LAUNCHCTL_RC:-1}"',
    ].join('\n'),
  );

  // Stub uname: the script branches on `uname -s` for supervisor detection. Default Darwin keeps the
  // launchd path (and its wording) for the pre-existing cases; Linux cases set CTM_TEST_UNAME_S=Linux.
  writeExec(path.join(stubBin, 'uname'), '#!/bin/bash\nprintf \'%s\\n\' "${CTM_TEST_UNAME_S:-Darwin}"\n');

  // Stub systemctl: records its argv, answers the read-only probes the script makes (`show`), and
  // exits CTM_TEST_SYSTEMD_START_RC for `start` (default 0). NEVER touches a real systemd -- this is
  // the systemd-side safety backstop, the sibling of the launchctl stub above.
  writeExec(
    path.join(stubBin, 'systemctl'),
    [
      '#!/bin/bash',
      '[[ -n "${CTM_TEST_SYSTEMCTL_ARGV:-}" ]] && printf \'%s\\n\' "$*" >> "$CTM_TEST_SYSTEMCTL_ARGV"',
      'args=" $* "',
      'case "$args" in *" show "*) [[ -n "${CTM_TEST_SYSTEMD_SHOW_RC:-}" ]] && exit "$CTM_TEST_SYSTEMD_SHOW_RC" ;; esac',
      'case "$args" in *" start "*) exit "${CTM_TEST_SYSTEMD_START_RC:-0}" ;; esac',
      'case "$args" in',
      '  *" show "*)',
      '    printf \'LoadState=%s\\n\' "${CTM_TEST_SYSTEMD_LOAD_STATE:-loaded}"',
      '    printf \'ActiveState=%s\\n\' "${CTM_TEST_SYSTEMD_ACTIVE_STATE:-inactive}"',
      '    printf \'SubState=%s\\n\' "${CTM_TEST_SYSTEMD_SUB_STATE:-dead}"',
      '    printf \'MainPID=%s\\n\' "${CTM_TEST_SYSTEMD_MAIN_PID:-0}"',
      '    exit 0 ;;',
      'esac',
      'exit 0',
    ].join('\n'),
  );

  // Stub curl: copies the ledger as it stands at the moment the script reaches its API call, then
  // exits 7 (curl's connection-failure code) -- so no real HTTP request is ever made, and the copy
  // is causal evidence of what had already been ledgered BEFORE the script's curl call.
  writeExec(
    path.join(stubBin, 'curl'),
    curlScript || '#!/bin/bash\ncat "$CTM_RESTART_LEDGER_PATH" > "$CTM_RESTART_LEDGER_PATH.curl"\nexit 7\n',
  );

  return { root, stubBin };
}

function run(fx, extraEnv = {}, args = [], timeout = 15_000) {
  const scriptPath = path.join(fx.root, CTM_PKG_REL, 'bin', 'restart-ctm.sh');
  const ledgerPath = path.join(fx.root, 'restart-ledger.jsonl');
  try {
    const out = execFileSync('bash', [scriptPath, ...args], {
      encoding: 'utf8',
      timeout,
      env: {
        PATH: `${fx.stubBin}:${process.env.PATH}`,
        HOME: fx.root, // keep any $HOME-relative lookups inside the fixture, never real $HOME
        CTM_PORT: String(NON_PRIMARY_PORT),
        CTM_SKIP_DEPS_PREFLIGHT: '1',
        // Pin the acted-on unit to the production checkout unit (see the header): the script's own
        // override, so no case depends on the host's /proc or on which unit is enabled here.
        CTM_SYSTEMD_UNIT: CHECKOUT_SERVICE_UNIT,
        CTM_RESTART_LEDGER_PATH: ledgerPath,
        USER: 'test-requester',
        ...extraEnv,
      },
    });
    return { code: 0, output: out, ledgerPath };
  } catch (err) {
    return {
      code: typeof err.status === 'number' ? err.status : -1,
      output: `${err.stdout || ''}${err.stderr || ''}`,
      ledgerPath,
    };
  }
}

function readLines(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
}

function readLedgerLines(ledgerPath) {
  if (!fs.existsSync(ledgerPath)) return [];
  return fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('unreachable API on a NON-primary CTM_PORT -> the launchd kickstart is REFUSED (ledgered, printed) and the stub launchctl is never reached', () => {
  const fx = makeFixture();
  try {
    const { code, output, ledgerPath } = run(fx);
    assert.notEqual(code, 0, `expected a non-zero exit since the stub launchctl always fails: ${output}`);
    assert.match(output, /Attempting launchd restart/);
    assert.match(output, /Refusing launchd kickstart: CTM_PORT=\d+ is not the primary/, 'the kickstart path prints its reason -- never silent');
    assert.match(output, /Refusing launchd kickstart: CTM_PORT=\d+ is not the primary/, 'a non-primary port must be refused BEFORE launchctl (a past run kickstarted the real service label from a test)');
    assert.doesNotMatch(output, /launchd service .* not installed|Kicked via launchd/, 'the stub launchctl must never be reached');

    const entries = readLedgerLines(ledgerPath);
    const scriptApiEntries = entries.filter((e) => e.method === 'script-api');
    const kickstartEntries = entries.filter((e) => e.method === 'script-kickstart');
    assert.equal(scriptApiEntries.length, 1, 'the script-api attempt is ledgered before the curl call');
    assert.equal(kickstartEntries.length, 1, 'the kickstart fallback is ledgered');
    // The curl stub snapshots the ledger AT the API call: this proves the script-api entry was
    // already written before the script reached its curl invocation -- causal, not a timing wait.
    assert.deepEqual(
      readLedgerLines(`${ledgerPath}.curl`).map((e) => e.method),
      ['script-api'],
      'the script-api entry is on disk BEFORE the script calls curl',
    );
    assert.match(kickstartEntries[0].reason, /^refused:non-primary-port CTM_PORT=\d+$/);
    assert.equal(kickstartEntries[0].requester.user, 'test-requester');
    // Ordering: the script-api entry must be written before the kickstart entry.
    assert.ok(Date.parse(scriptApiEntries[0].at) <= Date.parse(kickstartEntries[0].at));
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ── The validated-boot fence in the SHELL is gone ───────────────
//
// This script learned to (a) read the API door's 409 `unvalidated_boot` -- printing
// reason/head/V + hint and exiting 77 -- and (b) re-apply the same fence in shell before the launchd
// kickstart. Both are removed: a 409 is the ordinary guard refusal (exit 1) and the kickstart path is
// back to the port guard alone. The 409 body below is kept as INPUT, so the tests prove it is NOT
// special any more. The fixture ROOT is a real git repo with `refs/landing/validated/main` (V) behind
// HEAD; that ref is created in the throwaway fixture only, never in this checkout.

const UNVALIDATED_HEAD = 'c'.repeat(40);
const UNVALIDATED_V = 'd'.repeat(40);

/** The 409 body an older door used to write (server/parts/52-restart-guard.js). */
const OLD_FENCE_BODY = JSON.stringify({
  ok: false,
  error: 'unvalidated_boot',
  reason: 'main_ahead_of_validated',
  head: UNVALIDATED_HEAD,
  validated: UNVALIDATED_V,
  hint: 'wait for the post-merge verifier to advance refs/landing/validated/main, or pass allow_unvalidated=1',
});

/** Fixture ROOT as a git repo: two commits, V pinned at the FIRST one, so HEAD is ahead of V. */
function makeFenceRepo(fx) {
  const git = gitIn(fx.root);
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  git('config', 'user.email', 'ctm-test@example.com');
  git('config', 'user.name', 'ctm-test');
  fs.writeFileSync(path.join(fx.root, 'readme.txt'), 'one\n');
  git('add', 'readme.txt');
  git('commit', '-q', '-m', 'one');
  const validated = git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(fx.root, 'readme.txt'), 'two\n');
  git('commit', '-q', '-am', 'two'); // HEAD advances PAST V, exactly as a landing does
  const head = git('rev-parse', 'HEAD').trim();
  git('update-ref', 'refs/landing/validated/main', validated);
  return { head, validated };
}

test('a 409 carrying `unvalidated_boot` is the ORDINARY guard refusal (exit 1), never exit 77', () => {
  const fx = makeFixture({ curlScript: CANNED_CURL_SCRIPT });
  try {
    const { code, output, ledgerPath } = run(fx, {
      CTM_RESTART_STUB_BODY: OLD_FENCE_BODY,
      CTM_RESTART_STUB_CODE: '409',
      CTM_RESTART_CURL_ARGV: path.join(fx.root, 'curl-argv'),
    });
    assert.equal(code, 1, `a 409 is the ordinary guard refusal and exits 1: ${output}`);
    assert.notEqual(code, 77, 'the unvalidated-boot exit code is gone');
    assert.match(output, /CTM restart blocked by the guard:/, 'the generic guard header');
    assert.match(output, /Re-run with --force to restart anyway/);
    assert.doesNotMatch(output, /--allow-unvalidated/, 'the waiver token is gone');
    assert.doesNotMatch(output, /reason:\s+main_ahead_of_validated/, 'the fence-specific rendering is gone');
    assert.doesNotMatch(output, /Attempting launchd restart|launchd kickstart/, 'a 409 still never reaches launchd');
    assert.deepEqual(readLedgerLines(ledgerPath).map((e) => e.method), ['script-api'], 'the invocation row, and no kickstart row');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('--allow-unvalidated is not a flag any more — it never adds a query param', () => {
  const fx = makeFixture({ curlScript: CANNED_CURL_SCRIPT });
  const argvPath = path.join(fx.root, 'curl-argv');
  // The requester header carries this process's pid, so two runs never share a whole argv line; the URL
  // is what the flag could change, so compare THAT (the token between `POST ` and ` -H `).
  const urlOf = (argv) => (argv.match(/POST (\S+)/) || [])[1];
  try {
    const env = { CTM_RESTART_STUB_BODY: OLD_FENCE_BODY, CTM_RESTART_STUB_CODE: '409', CTM_RESTART_CURL_ARGV: argvPath };
    const bare = run(fx, env);
    const bareUrl = urlOf(fs.readFileSync(argvPath, 'utf8'));
    assert.equal(bare.code, 1);
    assert.equal(bareUrl, `http://localhost:${NON_PRIMARY_PORT}/api/restart/ctm`, 'the bare request carries no query');

    fs.rmSync(argvPath, { force: true });
    run(fx, env, ['--allow-unvalidated']);
    const waivedUrl = urlOf(fs.readFileSync(argvPath, 'utf8'));
    assert.equal(waivedUrl, bareUrl, 'the removed flag changes nothing about the request');
    assert.doesNotMatch(fs.readFileSync(argvPath, 'utf8'), /allow_unvalidated/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('the kickstart fallback no longer fences on HEAD vs V — the port guard is what refuses', () => {
  const fx = makeFixture(); // the default curl stub: the API call fails, so the script reaches the kickstart path
  try {
    makeFenceRepo(fx); // the fixture ROOT is a repo with HEAD ahead of refs/landing/validated/main
    const { code, output } = run(fx);
    assert.notEqual(code, 77, `the shell fence is gone: ${output}`);
    assert.match(output, /Refusing launchd kickstart: CTM_PORT=\d+ is not the primary/);
    assert.doesNotMatch(output, /on-disk HEAD is not validated/, 'no shell fence wording survives');
    assert.doesNotMatch(output, /Kicked via launchd|launchd service .* not installed/, 'the stub launchctl must never be reached');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// ── Supervisor detection (launchd on macOS, systemd --user on Linux) ──────────────────────────────
//
// The script used to ask launchd unconditionally, so on Linux it always concluded "parked" ~13 s
// after an API restart and then tried a launchctl kickstart that could only fail (a restart
// incident: systemd had already brought CTM back on its own). These cases pin the supervisor-neutral
// behaviour with fake `uname`/`systemctl`/`launchctl`/`curl` on PATH — never a real unit or port.
//
// Timing: the script's startup grace is 8 s and it needs 5 consecutive "not running" seconds to call
// it parked, so the parked cases spend ~13 s not-healthy; the "activating" case spends 20 s (longer
// than that window) proving an activating/auto-restart unit is never declared parked.

const RESTART_OK_BODY = JSON.stringify({ ok: true, restart_id: 'restart-abc123' });

function supervisorEnv(fx, extra = {}) {
  return {
    CTM_RESTART_STUB_BODY: RESTART_OK_BODY,
    CTM_RESTART_STUB_CODE: '200',
    CTM_TEST_HEALTH_COUNTER: path.join(fx.root, 'health-counter'),
    CTM_TEST_SYSTEMCTL_ARGV: path.join(fx.root, 'systemctl-argv'),
    CTM_TEST_LAUNCHCTL_ARGV: path.join(fx.root, 'launchctl-argv'),
    CTM_RESTART_CURL_ARGV: path.join(fx.root, 'curl-argv'),
    ...extra,
  };
}

test('Linux + systemd: an activating/auto-restart unit is NOT parked -- waits 20 s and exits 0, never launchctl', () => {
  const fx = makeFixture({ curlScript: RESTART_OK_AND_HEALTH_CURL_SCRIPT });
  try {
    const { code, output } = run(
      fx,
      supervisorEnv(fx, {
        CTM_TEST_UNAME_S: 'Linux',
        CTM_TEST_SYSTEMD_LOAD_STATE: 'loaded',
        CTM_TEST_SYSTEMD_ACTIVE_STATE: 'activating',
        CTM_TEST_SYSTEMD_SUB_STATE: 'auto-restart',
        CTM_TEST_HEALTH_FAILS: '20', // 20 s not-healthy: past the 8 s grace + 5 s parked window
      }),
      [],
      90_000,
    );
    assert.equal(code, 0, `expected a healthy exit, got ${code}: ${output}`);
    assert.match(output, /CTM restarting via API \(systemd should respawn\)/, 'the message names systemd, never launchd');
    assert.match(output, /CTM server is back up\./);
    assert.doesNotMatch(output, /parked the graceful exit/, 'activating/auto-restart must not read as parked');
    assert.doesNotMatch(output, /launchd/i, 'a Linux run never says launchd');
    // The stub curl (not a real one) answered the restart POST.
    assert.match(readLines(path.join(fx.root, 'curl-argv')).join('\n'), /http:\/\/localhost:39218\/api\/restart\/ctm/);
    // systemctl saw read-only `show` probes only -- `start` was never called.
    const calls = readLines(path.join(fx.root, 'systemctl-argv'));
    assert.ok(calls.length > 0, 'the script probed systemctl');
    assert.ok(calls.every((c) => c.includes(' show ')), `only read-only show probes: ${JSON.stringify(calls)}`);
    assert.equal(fs.existsSync(path.join(fx.root, 'launchctl-argv')), false, 'launchctl is never invoked on Linux');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Linux + systemd: an inactive unit with no pending restart IS parked -> systemctl --user start once, never launchctl', () => {
  const fx = makeFixture({ curlScript: RESTART_OK_AND_HEALTH_CURL_SCRIPT });
  try {
    const { code, output, ledgerPath } = run(
      fx,
      supervisorEnv(fx, {
        CTM_PORT: String(PRIMARY_PORT), // the only port the recovery guard admits; curl is still the stub
        CTM_TEST_UNAME_S: 'Linux',
        CTM_TEST_SYSTEMD_LOAD_STATE: 'loaded',
        CTM_TEST_SYSTEMD_ACTIVE_STATE: 'inactive',
        CTM_TEST_SYSTEMD_SUB_STATE: 'dead',
        CTM_TEST_HEALTH_FAILS: '13', // parked after 8 s grace + 5 s not-running; healthy on the 14th poll
      }),
      [],
      90_000,
    );
    assert.equal(code, 0, `expected recovery to succeed, got ${code}: ${output}`);
    assert.match(output, /CTM restarting via API \(systemd should respawn\)/);
    assert.match(output, /systemd did NOT respawn CTM \(parked the graceful exit\)\. Recovering\.\.\./);
    assert.match(output, /Recovering via systemd start \(reason=parked\)\.\.\./, 'the recovery message names systemd');
    assert.match(output, /Started via systemd\./);
    assert.match(output, /CTM server is back up\./);
    assert.doesNotMatch(output, /launchd/i, 'a Linux run never says launchd');
    const calls = readLines(path.join(fx.root, 'systemctl-argv'));
    const starts = calls.filter((c) => c.includes(' start '));
    assert.deepEqual(starts, [`--user start ${CHECKOUT_SERVICE_UNIT}`], `systemctl --user start ${CHECKOUT_SERVICE_UNIT}, exactly once`);
    assert.ok(calls.some((c) => c.includes(' show ')), 'read-only probes ran too (the fences preceded the start)');
    assert.equal(fs.existsSync(path.join(fx.root, 'launchctl-argv')), false, 'launchctl is never invoked on Linux');
    // The script-api entry was written before the recovery, and the recovery is ledgered as a kickstart row.
    assert.deepEqual(readLedgerLines(ledgerPath).map((e) => e.method), ['script-api', 'script-kickstart']);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('macOS: a parked launchd exit still recovers via launchctl kickstart (unchanged), never systemctl', () => {
  const fx = makeFixture({ curlScript: RESTART_OK_AND_HEALTH_CURL_SCRIPT });
  try {
    const { code, output } = run(
      fx,
      supervisorEnv(fx, {
        CTM_PORT: String(PRIMARY_PORT),
        CTM_TEST_UNAME_S: 'Darwin',
        CTM_TEST_LAUNCHCTL_RC: '0',
        CTM_TEST_HEALTH_FAILS: '13',
      }),
      [],
      90_000,
    );
    assert.equal(code, 0, `expected recovery to succeed, got ${code}: ${output}`);
    assert.match(output, /CTM restarting via API \(launchd should respawn\)/);
    assert.match(output, /launchd did NOT respawn CTM \(parked the graceful exit\)\. Recovering\.\.\./);
    assert.match(output, /Recovering via launchd kickstart \(reason=parked\)\.\.\./);
    assert.match(output, /Kicked via launchd\./);
    assert.match(output, /CTM server is back up\./);
    const calls = readLines(path.join(fx.root, 'launchctl-argv'));
    assert.ok(
      calls.some((c) => /^kickstart -k gui\/\d+\/com\.memda\.server$/.test(c)),
      `launchctl kickstart -k ran: ${JSON.stringify(calls)}`,
    );
    assert.ok(calls.every((c) => c.startsWith('print ') || c.startsWith('kickstart ') || c.startsWith('start ')));
    assert.equal(fs.existsSync(path.join(fx.root, 'systemctl-argv')), false, 'systemctl is never invoked on macOS');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Linux dev port (non-primary): the recovery refuses before systemctl start -- never launchctl', () => {
  const fx = makeFixture(); // default curl stub: the API call fails, so the script reaches step 2
  try {
    const { code, output, ledgerPath } = run(
      fx,
      supervisorEnv(fx, {
        CTM_TEST_UNAME_S: 'Linux',
        CTM_TEST_SYSTEMD_LOAD_STATE: 'loaded',
        CTM_TEST_SYSTEMD_ACTIVE_STATE: 'inactive',
        CTM_TEST_SYSTEMD_SUB_STATE: 'dead',
      }),
    );
    assert.notEqual(code, 0, `a non-primary port must refuse: ${output}`);
    assert.match(output, /API unreachable\. Attempting systemd restart\.\.\./);
    assert.match(output, /Refusing systemd start: CTM_PORT=\d+ is not the primary/);
    assert.match(output, /is never restarted through systemd/);
    assert.doesNotMatch(output, /launchd/i, 'a Linux run never says launchd');
    const calls = readLines(path.join(fx.root, 'systemctl-argv'));
    assert.ok(calls.length > 0 && calls.every((c) => c.includes(' show ')), `no systemctl start: ${JSON.stringify(calls)}`);
    assert.equal(fs.existsSync(path.join(fx.root, 'launchctl-argv')), false, 'launchctl is never invoked on Linux');
    const kickstartEntries = readLedgerLines(ledgerPath).filter((e) => e.method === 'script-kickstart');
    assert.equal(kickstartEntries.length, 1, 'the refusal is ledgered');
    assert.match(kickstartEntries[0].reason, /^refused:non-primary-port CTM_PORT=\d+$/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Linux with no systemd unit (supervisor none): refuses honestly and never calls launchd', () => {
  const fx = makeFixture(); // default curl stub -> API unreachable -> step 2
  try {
    const { code, output, ledgerPath } = run(
      fx,
      supervisorEnv(fx, {
        CTM_TEST_UNAME_S: 'Linux',
        CTM_TEST_SYSTEMD_LOAD_STATE: 'not-found', // systemd --user does not know the unit
      }),
    );
    assert.notEqual(code, 0, `nothing to recover with, so it must fail: ${output}`);
    assert.match(output, /API unreachable\. No restart supervisor detected\./);
    assert.match(output, new RegExp(`No restart supervisor detected: systemd --user does not know unit '${CHECKOUT_SERVICE_UNIT_RE}'`));
    assert.doesNotMatch(output, /launchd/i, 'a Linux run never says launchd');
    assert.doesNotMatch(output, /Attempting launchd|Refusing launchd|Kicked via launchd/);
    const calls = readLines(path.join(fx.root, 'systemctl-argv'));
    assert.ok(calls.every((c) => c.includes(' show ')), `no systemctl start: ${JSON.stringify(calls)}`);
    assert.equal(fs.existsSync(path.join(fx.root, 'launchctl-argv')), false, 'launchd is never called when there is none');
    const kickstartEntries = readLedgerLines(ledgerPath).filter((e) => e.method === 'script-kickstart');
    assert.equal(kickstartEntries.length, 1);
    assert.equal(kickstartEntries[0].reason, 'refused:no-supervisor');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Linux with systemctl present but failing (empty LoadState): also supervisor none, never launchd', () => {
  const fx = makeFixture(); // default curl stub -> API unreachable -> step 2
  try {
    const { code, output, ledgerPath } = run(
      fx,
      supervisorEnv(fx, {
        CTM_TEST_UNAME_S: 'Linux',
        CTM_TEST_SYSTEMD_SHOW_RC: '1', // `systemctl --user show` errors: no LoadState line at all
      }),
    );
    assert.notEqual(code, 0, `nothing to recover with, so it must fail: ${output}`);
    assert.match(output, new RegExp(`No restart supervisor detected: systemd --user does not know unit '${CHECKOUT_SERVICE_UNIT_RE}'`));
    assert.doesNotMatch(output, /launchd/i, 'a Linux run never says launchd');
    assert.equal(fs.existsSync(path.join(fx.root, 'launchctl-argv')), false, 'launchd is never called');
    const kickstartEntries = readLedgerLines(ledgerPath).filter((e) => e.method === 'script-kickstart');
    assert.equal(kickstartEntries.length, 1);
    assert.equal(kickstartEntries[0].reason, 'refused:no-supervisor');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Linux + systemd: systemctl --user start FAILING is reported and exits 1 (never launchd)', () => {
  const fx = makeFixture({ curlScript: RESTART_OK_AND_HEALTH_CURL_SCRIPT });
  try {
    const { code, output } = run(
      fx,
      supervisorEnv(fx, {
        CTM_PORT: String(PRIMARY_PORT),
        CTM_TEST_UNAME_S: 'Linux',
        CTM_TEST_SYSTEMD_LOAD_STATE: 'loaded',
        CTM_TEST_SYSTEMD_ACTIVE_STATE: 'inactive',
        CTM_TEST_SYSTEMD_SUB_STATE: 'dead',
        CTM_TEST_SYSTEMD_START_RC: '1', // `systemctl --user start` refuses
        CTM_TEST_HEALTH_FAILS: '13',
      }),
      [],
      90_000,
    );
    assert.equal(code, 1, `the recovery failure must be exit 1: ${output}`);
    assert.match(output, /Recovering via systemd start \(reason=parked\)\.\.\./);
    assert.match(output, new RegExp(`ERROR: systemd unit '${CHECKOUT_SERVICE_UNIT_RE}' not found\\.`));
    assert.match(output, new RegExp(`Install the user unit, then: systemctl --user enable --now ${CHECKOUT_SERVICE_UNIT_RE}`));
    assert.doesNotMatch(output, /launchd/i, 'a Linux run never says launchd');
    assert.equal(fs.existsSync(path.join(fx.root, 'launchctl-argv')), false, 'launchd is never invoked on Linux');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
