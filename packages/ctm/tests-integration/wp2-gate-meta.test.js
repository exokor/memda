'use strict';

// Meta-tests for the commit gate
// itself -- the quarantine ledger (tools/quarantine-lib.js, shared with memda's
// runner), the isolated-commit check (tools/check-isolated-commit.js), and the
// git-hook shims' graceful degradation on a branch that predates the gate.
//
// Fast, unit-tier: no spawning of the real test-gate.sh (that's the ~150s real gate
// run, exercised separately) -- these drive the exported pure functions directly, plus
// two cheap spawns (a hung-runner crash and the hook shim's degrade path).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName, resolveBinDir } = require('@memda/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CTM_ROOT = path.resolve(__dirname, '..');

// The user cache the pinned gitleaks lives in: the caller's own XDG_CACHE_HOME when it set one (a
// hermetic gate child points it at its per-run cache, where tools/lib-test-env.js links the host pin
// in), else the OS user's ~/.cache -- the same two-step tests/privacy-hooks.test.js uses.
const PINNED_GITLEAKS_CACHE = process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim() !== ''
  ? process.env.XDG_CACHE_HOME
  : path.join(os.homedir(), '.cache');

const quarantineLib = require(binScript('quarantine-lib.js', __dirname, { root: REPO_ROOT }));
const checkIsolated = require(binScript('check-isolated-commit.js', __dirname, { root: REPO_ROOT }));

// The runner spawns below pass --no-broker (sanctioned for meta-tests only, CLAUDE.md): nested
// inside the gate's own slot reservation, a second reservation is refused under load
// ('admission aborted: nested slot reservation is exhausted', exit 3) — the inner fixture then
// never runs and the invariant under test is not what failed.
function envWithoutTestContext(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// Every inner `run-test-suite.js` this file spawns is a META-test probe, never a
// participant in host admission, so each one runs with the broker OFF (`--no-broker`:
// "for meta-tests only", packages/ctm/CLAUDE.md).
//
// Why it is REQUIRED here rather than merely tidy: the env handed to those spawns is
// `process.env` minus NODE_TEST_CONTEXT only, and every test child inherits the outer
// run's nested slot delegation in `CTM_TEST_SLOT_RESERVATION`
// (tools/test-runner-adapter.js:1296 decodes it, :1336 turns it into a DelegatedSlotBroker).
// With the broker on, the inner runner therefore asks for a nested slot from exactly the
// reservation the OUTER file already holds. Under load that request is refused
// (EXHAUSTED at tools/test-slot-delegation.js:1086/:1150, BUSY at :1104) and is retried
// only until the nested 120 s deadline (:1219-1222), after which the inner run dies in
// admission -- `[test-suite] admission aborted: nested slot reservation is exhausted`,
// exit 3 -- without ever reaching the assertions it exists to make. `--no-broker` removes the inner run
// from that competition entirely; the GIT_DIR scrub this file proves lives in
// tools/lib-test-env.js, not in the broker, so the proof is unchanged.
//
// Same mechanism, same opt-out, already precedent in-tree:
// packages/ctm/tests-integration/run-test-suite-args.test.js:53-63 and
// packages/ctm/tests-integration/runner-timeout.test.js:94-110.
function innerRunnerArgs(...args) {
  return [path.join(CTM_ROOT, 'bin', 'run-test-suite.js'), '--no-broker', ...args];
}

// --- quarantine schema abuse -----------------------------------------

test('quarantine-lib: an entry missing a required field throws QuarantineValidationError', () => {
  assert.throws(
    () => quarantineLib.validateQuarantine({
      entries: [{ file: 'tests/x.test.js', test: 'y', owner: 'o', created: '2026-01-01', expires: '2099-01-01' }],
    }),
    (err) => {
      assert.ok(err instanceof quarantineLib.QuarantineValidationError);
      assert.match(err.message, /missing required field "evidence"/);
      return true;
    },
  );
});

test('quarantine-lib: entries must be an array; a malformed shape throws', () => {
  assert.throws(() => quarantineLib.validateQuarantine({}), quarantineLib.QuarantineValidationError);
  assert.throws(() => quarantineLib.validateQuarantine(null), quarantineLib.QuarantineValidationError);
});

test('quarantine-lib: an expired entry is excluded and listed, a not-yet-expired entry stays active', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const base = { file: 'tests/x.test.js', test: 'y', evidence: 'e', owner: 'o', created: '2020-01-01' };
  const stale = quarantineLib.validateQuarantine({ entries: [{ ...base, expires: '2020-06-01' }] }, { now });
  assert.equal(stale.entries.length, 0);
  assert.match(quarantineLib.expiredLines(stale)[0], /EXPIRED tests\/x\.test\.js :: y \(expired 2020-06-01\)/);
  const live = quarantineLib.validateQuarantine({ entries: [{ ...base, expires: '2099-01-01' }] }, { now });
  assert.equal(live.entries.length, 1);
  assert.equal(live.expired.length, 0);
});

test('quarantine-lib: loadQuarantine treats a missing file as a valid, empty ledger', () => {
  const missing = path.join(os.tmpdir(), `no-such-quarantine-${Date.now()}.json`);
  const data = quarantineLib.loadQuarantine(missing);
  assert.deepEqual(data, { entries: [] });
});

test('quarantine-lib: loadQuarantine surfaces invalid JSON as a QuarantineValidationError', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-quarantine-json-'));
  const file = path.join(dir, 'quarantine.json');
  try {
    fs.writeFileSync(file, '{ not json');
    assert.throws(() => quarantineLib.loadQuarantine(file), quarantineLib.QuarantineValidationError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Quarantine matching + streak/removal-prompt behavior ------------------------

test('quarantine-lib: findQuarantineEntry matches exact (file, test), then substring fallback', () => {
  const index = quarantineLib.buildQuarantineIndex([
    { file: 'tests/foo.test.js', test: 'flaky case', evidence: 'e', owner: 'o', created: '2026-01-01', expires: '2099-01-01' },
  ]);
  assert.ok(quarantineLib.findQuarantineEntry(index, 'tests/foo.test.js', 'flaky case'));
  assert.ok(quarantineLib.findQuarantineEntry(index, 'tests/foo.test.js', 'a subtest > flaky case'));
  assert.equal(quarantineLib.findQuarantineEntry(index, 'tests/other.test.js', 'flaky case'), null);
});

test('quarantine-lib: recordOutcome resets on failure and a 5-consecutive-pass streak crosses the removal threshold', () => {
  const streaks = {};
  const key = quarantineLib.quarantineKey('tests/foo.test.js', 'flaky case');
  assert.equal(quarantineLib.REMOVAL_STREAK_THRESHOLD, 5);
  for (let i = 1; i <= 4; i += 1) {
    const count = quarantineLib.recordOutcome(streaks, key, true);
    assert.equal(count, i);
    assert.ok(count < quarantineLib.REMOVAL_STREAK_THRESHOLD, `streak ${count} must not yet cross the threshold`);
  }
  const fifth = quarantineLib.recordOutcome(streaks, key, true);
  assert.equal(fifth, 5);
  assert.ok(fifth >= quarantineLib.REMOVAL_STREAK_THRESHOLD);
  const entry = { file: 'tests/foo.test.js', test: 'flaky case', owner: 'someone' };
  assert.match(quarantineLib.removalPromptLine(entry, fifth), /passed 5 consecutive times.*someone.*removing it from quarantine\.json/s);

  // A single failure resets the streak to zero, not just decrements it.
  const afterFailure = quarantineLib.recordOutcome(streaks, key, false);
  assert.equal(afterFailure, 0);
});

test('quarantine-lib: writeStreaksAtomic + streaks file round-trip via loadStreaks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-streaks-'));
  const file = path.join(dir, '.quarantine-streaks.json');
  try {
    const streaks = { 'tests/foo.test.js\tcase a': 3 };
    quarantineLib.writeStreaksAtomic(streaks, file);
    const loaded = quarantineLib.loadStreaks(file);
    assert.deepEqual(loaded, streaks);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quarantine-lib: parseTapAllResults captures BOTH ok and not-ok lines by name', () => {
  const tap = [
    'TAP version 13',
    '# Subtest: passing one',
    'ok 1 - passing one',
    '# Subtest: failing one',
    'not ok 2 - failing one',
    '1..2',
  ].join('\n');
  const results = quarantineLib.parseTapAllResults(tap);
  assert.deepEqual(results, [
    { name: 'passing one', ok: true, skipped: null, skipReason: '' },
    { name: 'failing one', ok: false, skipped: null, skipReason: '' },
  ]);
});

// --- isolated-commit check --------------------------------------------

test('a source file staged alone (no sensitive files) is not subject to the isolation rule', () => {
  const { ok } = checkIsolated.checkIsolatedCommit(['packages/ctm/server.js']);
  assert.equal(ok, true);
});

test('quarantine.json staged ALONE passes the isolation check', () => {
  const { ok } = checkIsolated.checkIsolatedCommit(['packages/ctm/tests/quarantine.json']);
  assert.equal(ok, true);
});

test('quarantine.json staged alongside its deflake evidence log passes', () => {
  const { ok } = checkIsolated.checkIsolatedCommit([
    'packages/ctm/tests/quarantine.json',
    'packages/ctm/tests/.deflake/foo-20260101.log',
  ]);
  assert.equal(ok, true);
});

test('quarantine.json staged alongside a SOURCE file FAILS and quotes the rule', () => {
  const { ok, reason } = checkIsolated.checkIsolatedCommit([
    'packages/ctm/tests/quarantine.json',
    'packages/ctm/server.js',
  ]);
  assert.equal(ok, false);
  assert.match(reason, /^G-6: /);
  assert.match(reason, /server\.js/);
});

test('a lint baseline ratchet staged alongside a source file FAILS', () => {
  const { ok } = checkIsolated.checkIsolatedCommit([
    'packages/ctm/lint/file-size-baseline.json',
    'packages/ctm/server.js',
  ]);
  assert.equal(ok, false);
});

test('companion rule: a checked-in golden may land WITH a source file in its own scope, never with an out-of-scope file', () => {
  // tools/check-isolated-commit.js GOLDEN_SOURCE_SCOPES: route-golden.json rides with
  // server.js / lib/api/ / lib/api-router.js because the parity test proves it; anything else
  // keeps the check's strict isolation.
  assert.equal(checkIsolated.checkIsolatedCommit([
    'packages/ctm/lint/route-golden.json',
    'packages/ctm/lib/api-router.js',
  ]).ok, true);
  assert.equal(checkIsolated.checkIsolatedCommit([
    'packages/ctm/lint/route-golden.json',
    'packages/ctm/public/index.html',
  ]).ok, false);
});

test('CLI: CTM_TEST_GATE_STAGED_FILES drives a fake staged-file list without touching the real git index', () => {
  const script = binScript('check-isolated-commit.js', __dirname, { root: REPO_ROOT });
  const runWith = (files) => spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CTM_TEST_GATE_STAGED_FILES: files.join(','),
      CTM_TEST_GATE_MERGE_COMMIT: '0',
    },
  });

  const clean = runWith(['packages/ctm/tests/quarantine.json']);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);

  const mixed = runWith(['packages/ctm/tests/quarantine.json', 'packages/ctm/server.js']);
  assert.equal(mixed.status, 1, mixed.stdout + mixed.stderr);
  assert.match(mixed.stderr + mixed.stdout, /G-6/);
});

// --- Hook shim graceful degradation -----------------------------------------------

test('hook shim: a worktree with no tools/pre-commit-hook.sh yet degrades to a warning and exit 0', () => {
  const scratchRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-shim-degrade-'));
  try {
    spawnSync('git', ['init', '-q', scratchRepo], { env: sanitizedGitEnv() });
    const shim = binScript('pre-commit-shim.sh', __dirname, { root: REPO_ROOT });
    const r = spawnSync('bash', [shim], { cwd: scratchRepo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /no tools\/pre-commit-hook\.sh yet \(pre-gate branch\) -- skipping/);
  } finally {
    fs.rmSync(scratchRepo, { recursive: true, force: true });
  }
});

// --- Installer: the retired pre-push hook ---------------------

// Every file tools/install-hooks.sh reads from its own bin/: the two shims it installs,
// the four bootstrap files it pins into the shared gitdir, and tools/fetch-gitleaks.js,
// which it runs FIRST and exits 1 without. Copied into a throwaway repo so the
// installer can run end to end without ever touching this worktree's shared
// .git/hooks. Its gitleaks fetch reads ${XDG_CACHE_HOME:-$HOME/.cache} and nothing
// else; runInstaller below hands it the cache the pinned binary is already in, so the
// fetch is a no-op rather than a download inside a test.
const INSTALLER_INPUT_FILES = [
  'install-hooks.sh',
  'fetch-gitleaks.js',
  'pre-commit-shim.sh',
  'commit-msg-shim.sh',
  'test-broker-hook-bootstrap.sh',
  'test-broker-protocol.js',
  'test-broker-context.js',
  'test-broker-protocol.manifest.json',
];

// The exec line every version of the retired pre-push shim wrote. The installer's
// managed-hook marker (`test-broker-hook-bootstrap.sh" "$WT_ROOT" "pre-push"`) is a
// substring of it, so this is what a previous run of the retired installer left behind.
const MANAGED_PRE_PUSH =
  '#!/bin/bash\nexec bash "$BOOTSTRAP_DIR/test-broker-hook-bootstrap.sh" "$WT_ROOT" "pre-push" "$@"\n';

function materializeInstallerRepo(scratchRepo) {
  fs.mkdirSync(path.join(scratchRepo, REPO_BIN_DIR), { recursive: true });
  for (const file of INSTALLER_INPUT_FILES) {
    fs.copyFileSync(path.join(resolveBinDir(__dirname, { root: REPO_ROOT }), file), path.join(scratchRepo, REPO_BIN_DIR, file));
  }
}

function runInstaller(scratchRepo) {
  return spawnSync('bash', ['tools/install-hooks.sh'], {
    cwd: scratchRepo,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), XDG_CACHE_HOME: PINNED_GITLEAKS_CACHE },
  });
}

// Capture the racing installer's own output (stdio 'ignore' hid it), so a non-zero exit
// names the command that failed instead of only its code.
function spawnInstaller(scratchRepo) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['tools/install-hooks.sh'], {
      cwd: scratchRepo,
      env: { ...sanitizedGitEnv(), XDG_CACHE_HOME: PINNED_GITLEAKS_CACHE },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

// The tail of a racer's captured output for its assertion message (last 2000 chars of stderr + stdout).
function installerOutputTail({ stdout = '', stderr = '' } = {}) {
  return (stderr + stdout).slice(-2000);
}

function hookEntries(scratchRepo) {
  return fs.readdirSync(path.join(scratchRepo, '.git', 'hooks'));
}

test('install-hooks: installs pre-commit and commit-msg only and removes a retired managed pre-push', async () => {
  const scratchRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-install-hooks-'));
  const raceRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-install-hooks-race-'));
  try {
    spawnSync('git', ['init', '-q', scratchRepo], { env: sanitizedGitEnv() });
    materializeInstallerRepo(scratchRepo);
    const hooksDir = path.join(scratchRepo, '.git', 'hooks');

    // (a) A first run installs exactly the two live hooks, and never mentions pre-push.
    const first = runInstaller(scratchRepo);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const afterFirst = hookEntries(scratchRepo);
    assert.ok(afterFirst.includes('pre-commit'), afterFirst.join(','));
    assert.ok(afterFirst.includes('commit-msg'), afterFirst.join(','));
    assert.ok(!afterFirst.includes('pre-push'), afterFirst.join(','));
    assert.doesNotMatch(first.stdout + first.stderr, /pre-push/);

    // (b) Both spellings of a previously installed MANAGED pre-push are deleted.
    fs.writeFileSync(path.join(hooksDir, 'pre-push'), MANAGED_PRE_PUSH);
    fs.writeFileSync(path.join(hooksDir, 'pre-push.disabled'), MANAGED_PRE_PUSH);
    const second = runInstaller(scratchRepo);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal((second.stdout.match(/removed retired managed hook/g) || []).length, 2, second.stdout);
    const afterSecond = hookEntries(scratchRepo);
    assert.ok(!afterSecond.includes('pre-push'), afterSecond.join(','));
    assert.ok(!afterSecond.includes('pre-push.disabled'), afterSecond.join(','));

    // (c) A foreign pre-push (no managed marker) is reported and left alone.
    fs.writeFileSync(path.join(hooksDir, 'pre-push'), '#!/bin/sh\nexit 0\n');
    const third = runInstaller(scratchRepo);
    assert.equal(third.status, 0, third.stdout + third.stderr);
    assert.match(third.stdout, /is not a managed pre-push hook -- left in place/);
    assert.ok(fs.existsSync(path.join(hooksDir, 'pre-push')), 'a foreign pre-push must survive');

    // (d) Abuse: two installers racing in a FRESH repo neither resurrect pre-push nor
    // litter staging files, and both exit 0.
    spawnSync('git', ['init', '-q', raceRepo], { env: sanitizedGitEnv() });
    materializeInstallerRepo(raceRepo);
    fs.writeFileSync(path.join(raceRepo, '.git', 'hooks', 'pre-push'), MANAGED_PRE_PUSH);
    const [racerA, racerB] = await Promise.all([spawnInstaller(raceRepo), spawnInstaller(raceRepo)]);
    assert.equal(racerA.code, 0, `racing installer A exited ${racerA.code}\n--- A stderr+stdout tail ---\n${installerOutputTail(racerA)}`);
    assert.equal(racerB.code, 0, `racing installer B exited ${racerB.code}\n--- B stderr+stdout tail ---\n${installerOutputTail(racerB)}`);
    const raced = hookEntries(raceRepo);
    assert.ok(!raced.some((entry) => entry.startsWith('.pre-push.tmp.')), raced.join(','));
    assert.ok(
      !raced.some((entry) => entry !== 'pre-push.sample' && entry.startsWith('pre-push')),
      raced.join(','),
    );
    assert.ok(raced.includes('pre-commit'), raced.join(','));
    assert.ok(raced.includes('commit-msg'), raced.join(','));
    // install_one documents its own move-aside backup for a hook FILE it does not
    // manage; a racing peer can legitimately observe the other's just-installed file
    // and back it up, so those managed backup names are the only extra entries allowed
    // (git's own *.sample files are always present and ignored).
    const unexpected = raced.filter(
      (entry) => !entry.endsWith('.sample') && !/^(pre-commit|commit-msg)(\.disabled(\.\d+)?)?$/.test(entry),
    );
    assert.deepEqual(unexpected, [], `unexpected hook entries: ${raced.join(',')}`);
    const installLock = path.join(raceRepo, '.git', 'ctm-install-hooks.lock');
    assert.equal(fs.existsSync(installLock), false, 'both racers must release the install lock');

    // (d2) A lock left by an installer that died is reclaimed, not waited on.
    const deadPid = spawnSync('true').pid;
    fs.mkdirSync(installLock);
    fs.writeFileSync(path.join(installLock, 'pid'), `${deadPid}\n`);
    const reclaimed = runInstaller(raceRepo);
    assert.equal(reclaimed.status, 0, reclaimed.stdout + reclaimed.stderr);
    assert.match(reclaimed.stdout, new RegExp(`reclaiming .* from exited pid ${deadPid}`));
    assert.equal(fs.existsSync(installLock), false, 'the reclaiming installer releases the lock');

    // (e) Tree absence: the retired shim and hook body are gone from the repo.
    assert.equal(fs.existsSync(binScript('pre-push-shim.sh', __dirname, { root: REPO_ROOT })), false);
    assert.equal(fs.existsSync(binScript('pre-push-hook.sh', __dirname, { root: REPO_ROOT })), false);
  } finally {
    fs.rmSync(scratchRepo, { recursive: true, force: true });
    fs.rmSync(raceRepo, { recursive: true, force: true });
  }
});

// A protocol gate added to the shim: a candidate that HAS a hook but cannot participate
// in fair admission is refused rather than dispatched, so it can never start
// processes outside the broker. That superseded the old "hook present => always
// dispatch" expectation, which is why the two tests below replace it. The
// graceful-degradation tests above are NOT superseded -- see the ordering note
// in tools/test-broker-hook-bootstrap.sh.
// The shared bootstrap refuses a pre-commit hook with no privacy step before it
// checks the broker protocol (tools/test-broker-hook-bootstrap.sh), so the
// fixture hook names the step; these tests exercise the protocol refusal and dispatch.
const FIXTURE_HOOK_BODY = '#!/bin/bash\n# fixture privacy step: node tools/privacy/cli.js scan --staged\necho "REAL HOOK RAN"\nexit 3\n';
test('hook shim: a worktree WITH a hook but WITHOUT broker protocol v2 is refused, and its hook never runs', () => {
  const scratchRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-shim-incompatible-'));
  try {
    spawnSync('git', ['init', '-q', scratchRepo], { env: sanitizedGitEnv() });
    fs.mkdirSync(path.join(scratchRepo, REPO_BIN_DIR));
    fs.writeFileSync(
      path.join(scratchRepo, REPO_BIN_DIR, 'pre-commit-hook.sh'),
      FIXTURE_HOOK_BODY,
    );
    fs.chmodSync(path.join(scratchRepo, REPO_BIN_DIR, 'pre-commit-hook.sh'), 0o755);
    const shim = binScript('pre-commit-shim.sh', __dirname, { root: REPO_ROOT });
    const r = spawnSync('bash', [shim], { cwd: scratchRepo, encoding: 'utf8' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /CLIENT_PROTOCOL_OLD/);
    assert.match(r.stderr, /incompatible with fair broker protocol/);
    // The refusal must happen BEFORE the candidate's own hook is executed --
    // that is the whole point of validating an inert manifest.
    assert.doesNotMatch(r.stdout, /REAL HOOK RAN/);
  } finally {
    fs.rmSync(scratchRepo, { recursive: true, force: true });
  }
});

// Materializes a candidate worktree that genuinely satisfies the broker
// protocol: every REQUIRED_FILES entry copied from this repo, the candidate's
// own hook in place BEFORE the manifest is pinned (the manifest digests
// pre-commit-hook.sh), then the manifest written by the protocol tool itself.
function materializeCompatibleCandidate(scratchRepo, hookBody) {
  const protocol = require(binScript('test-broker-protocol.js', __dirname, { root: REPO_ROOT }));
  for (const file of protocol.REQUIRED_FILES) {
    const from = path.join(resolveBinDir(__dirname, { root: REPO_ROOT }), file);
    const to = path.resolve(scratchRepo, REPO_BIN_DIR, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  const hook = path.join(scratchRepo, REPO_BIN_DIR, 'pre-commit-hook.sh');
  fs.writeFileSync(hook, hookBody);
  fs.chmodSync(hook, 0o755);
  const written = spawnSync(
    process.execPath,
    [path.join(scratchRepo, REPO_BIN_DIR, 'test-broker-protocol.js'), '--write-manifest'],
    { cwd: scratchRepo, encoding: 'utf8' },
  );
  assert.equal(written.status, 0, written.stdout + written.stderr);
  return hook;
}

test('hook shim: a protocol-compatible worktree dispatches to its own hook', () => {
  const scratchRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-shim-dispatch-'));
  try {
    spawnSync('git', ['init', '-q', scratchRepo], { env: sanitizedGitEnv() });
    materializeCompatibleCandidate(scratchRepo, FIXTURE_HOOK_BODY);
    const shim = binScript('pre-commit-shim.sh', __dirname, { root: REPO_ROOT });
    const r = spawnSync('bash', [shim], { cwd: scratchRepo, encoding: 'utf8' });
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout, /REAL HOOK RAN/);
  } finally {
    fs.rmSync(scratchRepo, { recursive: true, force: true });
  }
});

// --- Fix: multi-file phase zero-parse must be PHASE-scoped, not per-file -----
// (regression: the old per-file check false-negatived on every file in an all-green
// multi-file group, since a passing TAP "ok" line carries no per-file `location:`.)

// parseTapSummary was removed with the legacy captured-spawn execution
// path. The phase-scoped-zero-parse behavior it backed is now the shared
// launcher's job (tools/test-process-launcher.js's classifyAttempt / the harness-
// ledger's 'no-plan'/'tap-unattributed' kinds -- bin/test-runner-adapter.test.js);
// the spawn-level regression test below still exercises the CLI end to end.
test('regression: a multi-file (>=2) phase where every test passes exits 0 with NO phase error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-multi-pass-'));
  try {
    const fileA = path.join(dir, 'a.test.js');
    const fileB = path.join(dir, 'b.test.js');
    fs.writeFileSync(fileA, "'use strict';\nconst test=require('node:test');\nconst assert=require('node:assert');\ntest('a passes', () => { assert.ok(true); });\n");
    fs.writeFileSync(fileB, "'use strict';\nconst test=require('node:test');\nconst assert=require('node:assert');\ntest('b passes', () => { assert.ok(true); });\n");
    const r = spawnSync(process.execPath, innerRunnerArgs(fileA, fileB), {
      cwd: CTM_ROOT,
      encoding: 'utf8',
      env: envWithoutTestContext(),
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /phase error|parsed 0 tests|parsed-zero-tests/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: a multi-file phase with an empty/stub TAP result (no attributable tests) still exits 1', () => {
  const r = spawnSync(process.execPath, innerRunnerArgs(
    '/tmp/ctm-wp2-meta-does-not-exist-a.test.js',
    '/tmp/ctm-wp2-meta-does-not-exist-b.test.js',
  ), {
    cwd: CTM_ROOT,
    encoding: 'utf8',
    env: envWithoutTestContext(),
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

// --- CRITICAL: a leaked ambient GIT_DIR must never reach a
// spawned test child's OWN git commands -----------------------------------------
// Reproduces the exact incident mechanism: git exports GIT_DIR into every process it
// spawns (a hook, here simulated by setting it directly on the env handed to the
// runner). A test file that runs its own `git init`/`git add`/`git commit` against a
// tmpdir fixture -- WITHOUT an explicit env override, i.e. the pre-fix shape of
// tests-integration/branch-inventory.test.js's mkRepo() -- must be safe regardless,
// because buildChildEnvWithNetworkGuard (run-test-suite.js) and tests/env-guard.js
// (--require'd into every test process) both strip GIT_DIR before the test file's
// own code ever runs. This test FAILS against the pre-fix env builders: with the
// GIT_CONTEXT_ENV_KEYS scrub and the env-guard.js STRIP list reverted, the leaked
// GIT_DIR survives all the way to the inner `git init`, which then silently
// re-initializes the VICTIM repo (this test's fixture standing in for "the real
// repo") instead of its own tmpdir, and the assertions below fail.
test('CRITICAL: a leaked ambient GIT_DIR must not let a spawned test child\'s own git commands touch another repo', () => {
  const victimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gitdir-victim-'));
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gitdir-fixture-'));
  try {
    const g = (args, cwd) => execFileSync('git', args, { env: sanitizedGitEnv(), cwd });
    g(['init', '-q', '--initial-branch=main'], victimDir);
    g(['config', 'user.email', 'victim@test'], victimDir);
    g(['config', 'user.name', 'Victim'], victimDir);
    g(['config', 'commit.gpgsign', 'false'], victimDir);
    fs.writeFileSync(path.join(victimDir, 'README.md'), '# victim\n');
    g(['add', '.'], victimDir);
    g(['commit', '-q', '-m', 'victim init'], victimDir);
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { env: sanitizedGitEnv(), cwd: victimDir, encoding: 'utf8' }).trim();
    const refsBefore = execFileSync('git', ['for-each-ref'], { env: sanitizedGitEnv(), cwd: victimDir, encoding: 'utf8' });
    const isBareBefore = execFileSync('git', ['config', '--get', 'core.bare'], { env: sanitizedGitEnv(), cwd: victimDir, encoding: 'utf8' }).trim();

    // A "mkRepo()-style" fixture test: its own git init/add/commit, no env override.
    const childTestFile = path.join(fixtureDir, 'mimics-mkrepo.test.js');
    fs.writeFileSync(childTestFile, `
'use strict';
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
test('mkRepo-style fixture with NO explicit git env override', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gitdir-inner-'));
  execFileSync('git', ['init', '-q', '--initial-branch=main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'inner@test'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Inner'], { cwd: dir });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'inner'], { cwd: dir });
});
`);

    // Simulate the leaked hook env: GIT_DIR pointing at the "victim" repo, exactly
    // as a real pre-commit hook's exported GIT_DIR would reach a spawned child.
    const env = envWithoutTestContext({ GIT_DIR: path.join(victimDir, '.git') });
    const r = spawnSync(process.execPath, innerRunnerArgs(childTestFile), {
      cwd: CTM_ROOT,
      encoding: 'utf8',
      env,
    });
    assert.equal(r.status, 0, `inner fixture must still run and pass: ${r.stdout}${r.stderr}`);

    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { env: sanitizedGitEnv(), cwd: victimDir, encoding: 'utf8' }).trim();
    const refsAfter = execFileSync('git', ['for-each-ref'], { env: sanitizedGitEnv(), cwd: victimDir, encoding: 'utf8' });
    const isBareAfter = execFileSync('git', ['config', '--get', 'core.bare'], { env: sanitizedGitEnv(), cwd: victimDir, encoding: 'utf8' }).trim();
    assert.equal(headAfter, headBefore, 'victim repo HEAD must be UNCHANGED -- the inner fixture must not have committed into it');
    assert.equal(refsAfter, refsBefore, 'victim repo refs must be UNCHANGED');
    assert.equal(isBareAfter, isBareBefore, 'victim repo core.bare must be UNCHANGED (git init on an existing GIT_DIR sets core.bare=true)');
  } finally {
    fs.rmSync(victimDir, { recursive: true, force: true });
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

// --- A phase whose runner crashes must exit 1, not read as a silent pass ----

test('a file that crashes at require-time (no attributable TAP result) fails the run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-crash-fixture-'));
  try {
    const crashFile = path.join(dir, 'crash.test.js');
    fs.writeFileSync(crashFile, "'use strict';\nthrow new Error('boom at require time');\n");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, innerRunnerArgs(crashFile), {
      cwd: CTM_ROOT,
      encoding: 'utf8',
      env,
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
