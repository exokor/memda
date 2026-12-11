'use strict';

// The per-file timeout must be applied
// on the DEFAULT path (no --against-baseline), not just when diffing against a
// baseline. A hung test is reported failed with a distinct (timeout) reason and the
// runner continues on to process the rest of the run instead of hanging forever.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { resolveFileTimeoutMs, resolvePhaseTimeoutMs } = require('../bin/run-test-suite');

const ROOT = path.resolve(__dirname, '..');

// This meta-test file is itself run under `node --test`, which sets
// NODE_TEST_CONTEXT in its own env so isolated per-file child processes can detect
// they're a node:test worker. If that leaks into a grandchild `node --test` spawned
// by the CLI under test, node's OWN recursion guard makes the grandchild silently
// skip running any files ("run() is being called recursively") -- a real production
// invocation (plain shell -> npm test) never has this var set, so strip it here to
// match that real-world environment.
function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// buildNodeTestArgs was removed with the legacy execution path --
// tools/test-process-launcher.js's _runAttempt() builds the equivalent
// `--test-timeout=<ms>` arg directly; see bin/test-process-launcher.test.js.
test('resolveFileTimeoutMs: tier-derived default, CTM_TEST_FILE_TIMEOUT_MS is an override only', () => {
  const previous = process.env.CTM_TEST_FILE_TIMEOUT_MS;
  try {
    delete process.env.CTM_TEST_FILE_TIMEOUT_MS;
    assert.strictEqual(resolveFileTimeoutMs('tests/example.test.js'), 60_000);
    assert.strictEqual(resolveFileTimeoutMs('tests-integration/example.test.js'), 300_000);
    assert.strictEqual(resolveFileTimeoutMs('tests-e2e/example.test.js'), 900_000);
    process.env.CTM_TEST_FILE_TIMEOUT_MS = '5000';
    assert.strictEqual(resolveFileTimeoutMs('tests-e2e/example.test.js'), 5000);
  } finally {
    if (previous === undefined) delete process.env.CTM_TEST_FILE_TIMEOUT_MS;
    else process.env.CTM_TEST_FILE_TIMEOUT_MS = previous;
  }
});

test('resolvePhaseTimeoutMs: reads CTM_TEST_SUITE_PHASE_TIMEOUT_MS, defaults to 90 minutes', () => {
  const previous = process.env.CTM_TEST_SUITE_PHASE_TIMEOUT_MS;
  try {
    delete process.env.CTM_TEST_SUITE_PHASE_TIMEOUT_MS;
    assert.strictEqual(resolvePhaseTimeoutMs(), 5_400_000);
    process.env.CTM_TEST_SUITE_PHASE_TIMEOUT_MS = '9000';
    assert.strictEqual(resolvePhaseTimeoutMs(), 9000);
  } finally {
    if (previous === undefined) delete process.env.CTM_TEST_SUITE_PHASE_TIMEOUT_MS;
    else process.env.CTM_TEST_SUITE_PHASE_TIMEOUT_MS = previous;
  }
});

// Spawn-level, on the DEFAULT (no --against-baseline) path: a never-resolving async
// test in file A must be killed by a small CTM_TEST_FILE_TIMEOUT_MS, and a quick,
// passing test in sibling file B must still run and be reported passing -- proving
// the runner didn't just die on file A and abandon the rest of the invocation.
test('spawn: default path kills a hung test at a small timeout, still processes a quick sibling file', () => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-timeout-fixture-'));
  // This fixture's hung/quick probe files live
  // under a tmp dir, but the runner's flaky ledger defaults to the CHECKED-IN
  // the machine-level flake store -- an unattributed-failure-count-mismatch
  // from this spawn was previously leaking absolute /var/folders/... fixture
  // paths into the real ledger. Point it at an isolated tmp path instead.
  const ledgerPath = path.join(fixtureDir, 'flaky-ledger.jsonl');
  try {
    const hungFile = path.join(fixtureDir, 'hung.probe.test.js');
    const quickFile = path.join(fixtureDir, 'quick.probe.test.js');
    fs.writeFileSync(hungFile, `
      'use strict';
      const { test } = require('node:test');
      test('never resolves', async () => {
        await new Promise(() => {});
      });
    `);
    fs.writeFileSync(quickFile, `
      'use strict';
      const { test } = require('node:test');
      const assert = require('node:assert');
      test('quick and green', () => {
        assert.strictEqual(1 + 1, 2);
      });
    `);

    // --no-broker (an existing CLI opt-out, documented in CLAUDE.md as "for meta-tests
    // only"): this spawn is testing the per-file kill-timeout escalation, not host-wide
    // admission. With the broker on, this child competes for the SAME host-wide slot dir
    // as every other concurrent gate run on the machine -- under real host load the child
    // can sit queued for a slot before the hung file ever starts, which the launcher
    // deliberately never bounds by CTM_TEST_FILE_TIMEOUT_MS (broker wait honors only
    // cancellation, by design -- see test-process-launcher.js's F "broker wait... must
    // NEVER be bounded by this attempt's own process-timeout ceiling"). That is correct
    // production behavior, but it makes this assertion about the KILL TIMER's own
    // escalation load-dependent for a reason that has nothing to do with what it tests.
    // These out-of-repo probes also cannot use the result cache.
    const result = spawnSync(process.execPath, [
      path.join(ROOT, 'bin', 'run-test-suite.js'),
      '--no-broker',
      '--no-cache',
      hungFile,
      quickFile,
    ], {
      cwd: ROOT,
      encoding: 'utf8',
      env: childEnv({
        CTM_TEST_FILE_TIMEOUT_MS: '3000',
        CTM_TEST_RERUN_FAILED_ONCE: '0',
        CTM_TEST_FLAKY_LEDGER_PATH: ledgerPath,
      }),
      timeout: 30_000,
    });

    assert.ifError(result.error);
    assert.strictEqual(result.status, 1, 'the runner must finish after processing the timed-out and quick probes');
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    assert.match(output, /test timed out after 3000ms|killed after 3000ms/);
    assert.match(output, /quick and green/);
    // The quick test's own outcome line must read as passing, distinct from the
    // hung test's failure -- i.e. the sibling file was actually processed, not
    // just listed as pending when the whole invocation was killed.
    assert.match(output, /ok \d+ - quick and green|✔ quick and green/);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

// Spawn-level, GAP fix: `--test-timeout` is node's own per-test ASYNC abort signal --
// it only fires when the test yields to the event loop. A test body that spins
// SYNCHRONOUSLY (`while(true){}`) never yields, so the in-process timer never gets a
// chance to run and the child would otherwise spin forever (the historical incident
// this repair targets: 1h45m at 99% CPU on a file that finishes in 45s standalone).
// A single-file invocation must therefore ALSO carry a process-level spawnSync
// timeout at the same budget, so the child gets force-killed and reported as a
// distinct, named failure instead of hanging.
test('spawn: a single file with a SYNCHRONOUS spin is force-killed and reported, not left hanging', () => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sync-spin-fixture-'));
  const ledgerPath = path.join(fixtureDir, 'flaky-ledger.jsonl');
  try {
    const spinFile = path.join(fixtureDir, 'sync-spin.probe.test.js');
    fs.writeFileSync(spinFile, `
      'use strict';
      const { test } = require('node:test');
      test('spins synchronously forever', () => {
        // eslint-disable-next-line no-constant-condition
        while (true) {}
      });
    `);

    // --no-broker: see the sibling test above -- this spawn is testing the process-level
    // force-kill escalation. The out-of-repo probe cannot use the result cache; skip
    // cache preparation so this diagnostic exercises the timeout owner directly.
    const result = spawnSync(process.execPath, [
      path.join(ROOT, 'bin', 'run-test-suite.js'),
      '--no-broker',
      '--no-cache',
      spinFile,
    ], {
      cwd: ROOT,
      encoding: 'utf8',
      // CTM_TEST_RERUN_FAILED_ONCE: 0 -- same reason as the sibling probe above: this
      // diagnostic is about the KILL TIMER, not about flake reruns, and in development
      // mode the default rerun runs the whole spawn a second time, doubling the wall
      // clock this guard has to cover for a result that cannot differ.
      env: childEnv({
        CTM_TEST_FILE_TIMEOUT_MS: '1500',
        CTM_TEST_FLAKY_LEDGER_PATH: ledgerPath,
        CTM_TEST_RERUN_FAILED_ONCE: '0',
      }),
      // This guard bounds a broken runner. Its timeout must not be the mechanism
      // that retires the spinning child: the runner must report and exit itself.
      //
      // 90s, not 20s (a nightly run once saw "spawnSync ... ETIMEDOUT" at exactly
      // this guard on a saturated host). The runner's own escalation is bounded but
      // NOT small: each attempt spends CTM_TEST_FILE_TIMEOUT_MS (1500) before the
      // signal path, then the launcher's reportGrace (1500, SIGUSR2 for a
      // --report-on-signal diagnostic -- a synchronously spinning child can never
      // answer it, so the full grace is spent) and cancelGrace (2000, SIGTERM ->
      // SIGKILL), i.e. ~5s of escalation per attempt on top of node startup, module
      // load and result/receipt writes. Measured on this host: 4.4s release-mode /
      // 7.2s development-mode for the whole spawn (tools/test-process-launcher.js
      // constants DEFAULT_REPORT_GRACE_MS/DEFAULT_CANCEL_GRACE_MS). A saturated host
      // (the nightly runs this file beside ~15 other children and the browser
      // release) stretches startup and fs work by several times, so a 20s guard was
      // ~3x the honest floor and flaked red. 90s stays a real bound -- a runner that
      // genuinely hangs still fails here, with (ETIMEDOUT) -- and sits far inside
      // this file's 300s integration-tier ceiling (tools/lib-test-env.js).
      timeout: 90_000,
    });

    assert.ifError(result.error);
    assert.strictEqual(result.status, 1, 'the timeout owner must finish and report the failed probe');
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    assert.match(output, /killed after 1500ms/);
    const reportedFile = path.relative(ROOT, spinFile).split(path.sep).join('/');
    assert.match(output, new RegExp(reportedFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(output, /synchronous spin/);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});
