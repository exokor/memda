'use strict';

// Coalescing the primary CTM's self-restarts: lib/fleet-restart-coalesce.js — the pure
// policy that turns "how old is main, how old is the last restart, how old is the oldest pending
// change" into a restart/hold verdict.
//
// Every case here is arithmetic on numbers handed in: no git, no filesystem, no clock (the
// module is pure by construction, and this file never has to inject a seam to prove it).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  HOLD_REASONS, MAX_WAIT_MS, MIN_INTERVAL_MS, QUIET_MS, READY_REASONS, coalesceHoldText, coalesceVerdict,
} = require('../lib/fleet-restart-coalesce');

// The repository root is looked up through the bin-dir PROBE (packages/shared/repo-root.js), never counted in
// `..`s from this file: the OSS export moves the CTM project to `<repo>/packages/ctm`, so two levels
// up from here is `<repo>/packages` -- which carries no bin dir, and `binScript()` (lib/fleet-update.js
// systemdRunArgv) then throws BIN_DIR_NOT_FOUND. The probe answers `<repo>` in both layouts.
const { resolveRepoRootByBinDir } = require('@memda/shared/repo-root');

// A fixed "now" so every expectation below reads as arithmetic on one number.
const NOW = 1_700_000_000_000;

/** The inputs that are READY on every count: main quiet long ago, last restart long ago. */
function readyInputs(extra = {}) {
  return {
    nowMs: NOW,
    headCommitMs: NOW - QUIET_MS,
    oldestPendingMs: NOW - MAX_WAIT_MS,
    lastRestartMs: NOW - MIN_INTERVAL_MS,
    ...extra,
  };
}

describe('fleet-restart-coalesce: the constants', () => {
  test('the three constants are the exported policy, and the reason vocabulary is closed', () => {
    assert.equal(QUIET_MS, 300000, 'R: 5 min — above the observed landing cadence');
    assert.equal(MIN_INTERVAL_MS, 7200000, 'M: 120 min — at most one restart per two hours');
    assert.equal(MAX_WAIT_MS, 3600000, 'W: 60 min — the oldest pending change waives Q, never M');
    assert.deepEqual([...READY_REASONS], ['urgent', 'quiet', 'max_wait']);
    assert.deepEqual([...HOLD_REASONS], ['quiet_wait', 'min_interval']);
  });
});

describe('fleet-restart-coalesce: the ready reasons', () => {
  test('quiet: main has been quiet for Q and the last restart is M old', () => {
    assert.deepEqual(coalesceVerdict(readyInputs()), { ready: true, reason: 'quiet', waitMs: 0 });
  });

  test('quiet: the Q boundary is INCLUSIVE — a HEAD exactly QUIET_MS old is quiet', () => {
    // No oldest-pending reading: W must not be what makes these two cases ready.
    const at = readyInputs({ headCommitMs: NOW - QUIET_MS, oldestPendingMs: null });
    assert.deepEqual(coalesceVerdict(at), { ready: true, reason: 'quiet', waitMs: 0 });
    // …and one millisecond younger is not.
    const just = coalesceVerdict({ ...at, headCommitMs: NOW - QUIET_MS + 1 });
    assert.equal(just.ready, false);
    assert.equal(just.reason, 'quiet_wait');
  });

  test('the M boundary is INCLUSIVE — a restart exactly MIN_INTERVAL_MS ago is old enough', () => {
    const at = readyInputs({ lastRestartMs: NOW - MIN_INTERVAL_MS });
    assert.deepEqual(coalesceVerdict(at), { ready: true, reason: 'quiet', waitMs: 0 });
    const just = coalesceVerdict({ ...at, lastRestartMs: NOW - MIN_INTERVAL_MS + 1 });
    assert.equal(just.ready, false);
    assert.equal(just.reason, 'min_interval');
    assert.equal(just.waitMs, 1);
  });

  test('max_wait: the W boundary is INCLUSIVE and reports the waiver, not the quiet that is still unmet', () => {
    // Main has NEVER been quiet (a fresh commit) and the oldest pending change is exactly W old.
    const at = readyInputs({ headCommitMs: NOW, oldestPendingMs: NOW - MAX_WAIT_MS });
    assert.deepEqual(coalesceVerdict(at), { ready: true, reason: 'max_wait', waitMs: 0 });
    const just = coalesceVerdict({ ...at, oldestPendingMs: NOW - MAX_WAIT_MS + 1 });
    assert.equal(just.ready, false);
    assert.equal(just.reason, 'quiet_wait', 'one millisecond short of W, the hold is still about quiet');
    assert.equal(just.waitMs, 1);
  });

  test('urgent waives Q, M and W — all three unmet is still an immediate restart', () => {
    assert.deepEqual(coalesceVerdict({
      nowMs: NOW, headCommitMs: NOW, oldestPendingMs: NOW, lastRestartMs: NOW, urgent: true,
    }), { ready: true, reason: 'urgent', waitMs: 0 });
  });
});

describe('fleet-restart-coalesce: the holds', () => {
  test('min_interval: a restart 60 s ago holds, and waitMs counts down to M', () => {
    const verdict = coalesceVerdict(readyInputs({ lastRestartMs: NOW - 60000 }));
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reason, 'min_interval');
    assert.equal(verdict.waitMs, MIN_INTERVAL_MS - 60000, 'M is the binding constraint here');
  });

  test('quiet_wait: M is met but main moved 42 s ago — waitMs is what is left of Q', () => {
    const verdict = coalesceVerdict(readyInputs({ headCommitMs: NOW - 42000, oldestPendingMs: null }));
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reason, 'quiet_wait');
    assert.equal(verdict.waitMs, QUIET_MS - 42000);
  });

  test('W waives Q but NEVER M: both unmet names min_interval and waits for M', () => {
    // Main never quiet, W already reached (oldest pending change a full hour+ old), restart 60 s ago.
    const verdict = coalesceVerdict({
      nowMs: NOW, headCommitMs: NOW, oldestPendingMs: NOW - MAX_WAIT_MS, lastRestartMs: NOW - 60000,
    });
    assert.equal(verdict.ready, false, 'the update gate may be clear, but M has not passed');
    assert.equal(verdict.reason, 'min_interval');
    assert.equal(verdict.waitMs, MIN_INTERVAL_MS - 60000);
  });

  test('both unmet: min_interval is named and waitMs is the WHOLE wait, not just M', () => {
    const verdict = coalesceVerdict({
      nowMs: NOW, headCommitMs: NOW, oldestPendingMs: null, lastRestartMs: NOW - 600000,
    });
    assert.equal(verdict.reason, 'min_interval');
    assert.equal(verdict.waitMs, MIN_INTERVAL_MS - 600000, '110 min of M remain — longer than Q (5 min) here');
    const other = coalesceVerdict({
      nowMs: NOW, headCommitMs: NOW, oldestPendingMs: null, lastRestartMs: NOW - MIN_INTERVAL_MS + 30000,
    });
    assert.equal(other.reason, 'min_interval');
    assert.equal(other.waitMs, QUIET_MS, 'M has 30 s left but Q still has 5 min — the later one is the wait');
  });

  test('W shortens a quiet_wait that would otherwise run past it', () => {
    // Main moved 10 s ago (Q would need 290 s more) and the oldest pending change is 10 s short of W.
    const verdict = coalesceVerdict({
      nowMs: NOW, headCommitMs: NOW - 10000, oldestPendingMs: NOW - MAX_WAIT_MS + 10000, lastRestartMs: NOW - MIN_INTERVAL_MS,
    });
    assert.equal(verdict.reason, 'quiet_wait');
    assert.equal(verdict.waitMs, 10000, 'W arrives first and then waives Q entirely');
  });
});

describe('fleet-restart-coalesce: unknown readings never add waiting', () => {
  test('an unreadable HEAD is treated as quiet', () => {
    assert.deepEqual(coalesceVerdict(readyInputs({ headCommitMs: null })), { ready: true, reason: 'quiet', waitMs: 0 });
  });

  test('an unreadable ledger is treated as "M satisfied" — and is NOT enough on its own', () => {
    assert.deepEqual(coalesceVerdict(readyInputs({ lastRestartMs: null })), { ready: true, reason: 'quiet', waitMs: 0 });
    const holds = coalesceVerdict({ nowMs: NOW, headCommitMs: NOW, oldestPendingMs: null, lastRestartMs: null });
    assert.equal(holds.ready, false, 'Q alone still holds the box');
    assert.equal(holds.reason, 'quiet_wait');
    assert.equal(holds.waitMs, QUIET_MS);
  });

  test('an unreadable oldest-pending reading can never waive Q', () => {
    const verdict = coalesceVerdict({
      nowMs: NOW, headCommitMs: NOW, oldestPendingMs: null, lastRestartMs: NOW - 10 * MAX_WAIT_MS,
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.reason, 'quiet_wait');
    assert.equal(verdict.waitMs, QUIET_MS, 'no W reading means W never fires; the wait is Q');
  });

  test('every input missing is still a verdict (the caller can always log something)', () => {
    assert.deepEqual(coalesceVerdict({}), { ready: true, reason: 'quiet', waitMs: 0 });
    assert.deepEqual(coalesceVerdict(), { ready: true, reason: 'quiet', waitMs: 0 });
  });
});

describe('fleet-restart-coalesce: the log line', () => {
  test('names the reason and both counters, in the documented shape', () => {
    const line = coalesceHoldText({
      reason: 'quiet_wait', nowMs: NOW, headCommitMs: NOW - 42000, lastRestartMs: NOW - 610000,
    });
    assert.equal(line, 'coalescing: quiet_wait — main quiet 42s/300s, last restart 610s/7200s');
  });

  test('adds the oldest-pending counter only when it was readable, and never fails on null', () => {
    const line = coalesceHoldText({
      reason: 'min_interval', nowMs: NOW, headCommitMs: null, oldestPendingMs: NOW - 7200000, lastRestartMs: null,
    });
    assert.equal(line, 'coalescing: min_interval — main quiet unknown/300s, last restart unknown/7200s, oldest pending 7200s/3600s');
    assert.match(coalesceHoldText({}), /^coalescing: {2}— main quiet unknown\/300s, last restart unknown\/7200s$/);
  });
});

describe('env overrides: one per constant, invalid values keep the measured default', () => {
  const coalesce = require('../lib/fleet-restart-coalesce');
  const fleetUpdate = require('../lib/fleet-update');
  const names = Object.values(coalesce.POLICY_ENV);

  test('every override name carries the prefix the systemd launcher forwards', () => {
    for (const name of names) assert.ok(name.startsWith(fleetUpdate.FLEET_RESTART_ENV_PREFIX), name);
  });

  /** Run `fn` with exactly `values` set for the three override names; every other key is untouched. */
  function withOverrides(values, fn) {
    const saved = {};
    for (const name of names) saved[name] = process.env[name];
    try {
      for (const name of names) delete process.env[name];
      for (const [name, value] of Object.entries(values)) process.env[name] = value;
      return fn();
    } finally {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
  }

  test('unset: the measured defaults, and no --setenv argument', () => {
    withOverrides({}, () => {
      assert.deepEqual(coalesce.policyFromEnv(), {
        quietMs: coalesce.QUIET_MS, minIntervalMs: coalesce.MIN_INTERVAL_MS, maxWaitMs: coalesce.MAX_WAIT_MS,
      });
      assert.deepEqual(fleetUpdate.fleetRestartSetenvArgs(process.env), []);
    });
  });

  test('each override replaces exactly its own constant (0 is a valid value: no wait)', () => {
    withOverrides({ [coalesce.QUIET_ENV]: '60000', [coalesce.MIN_INTERVAL_ENV]: '0', [coalesce.MAX_WAIT_ENV]: ' 7200000 ' }, () => {
      assert.deepEqual(coalesce.policyFromEnv(), { quietMs: 60000, minIntervalMs: 0, maxWaitMs: 7200000 });
      const forwarded = fleetUpdate.fleetRestartSetenvArgs(process.env);
      assert.deepEqual(forwarded, [
        `--setenv=${coalesce.MAX_WAIT_ENV}=7200000`,
        `--setenv=${coalesce.MIN_INTERVAL_ENV}=0`,
        `--setenv=${coalesce.QUIET_ENV}=60000`,
      ]);
      // ...and they really are in the transient unit's argv, before the helper path.
      const argv = fleetUpdate.systemdRunArgv('0123456789abcdef', { repoRoot: resolveRepoRootByBinDir(__dirname), dataDir: '/data', port: 1, logPath: '/log', local: true });
      for (const arg of forwarded) assert.ok(argv.indexOf(arg) > 0 && argv.indexOf(arg) < argv.indexOf(process.execPath), arg);
    });
  });

  test('invalid values (negative, fractional, words, empty) keep the default and are not forwarded', () => {
    withOverrides({ [coalesce.QUIET_ENV]: '-5', [coalesce.MIN_INTERVAL_ENV]: '1.5', [coalesce.MAX_WAIT_ENV]: 'soon' }, () => {
      assert.deepEqual(coalesce.policyFromEnv(), {
        quietMs: coalesce.QUIET_MS, minIntervalMs: coalesce.MIN_INTERVAL_MS, maxWaitMs: coalesce.MAX_WAIT_MS,
      });
      assert.deepEqual(fleetUpdate.fleetRestartSetenvArgs(process.env), []);
    });
    withOverrides({ [coalesce.QUIET_ENV]: '' }, () => {
      assert.equal(coalesce.policyFromEnv().quietMs, coalesce.QUIET_MS);
    });
  });

  test('an override feeds the verdict: Q=0 makes a fresh head quiet', () => {
    withOverrides({ [coalesce.QUIET_ENV]: '0' }, () => {
      const verdict = coalesce.coalesceVerdict({ ...coalesce.policyFromEnv(), nowMs: 1000, headCommitMs: 1000, lastRestartMs: null });
      assert.equal(verdict.ready, true);
      assert.equal(verdict.reason, 'quiet');
    });
  });
});
