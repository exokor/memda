'use strict';
// @test-inputs: ../lib/program/conflict-escalate.js ../lib/landing/conflict-resolve.js ../lib/landing/config.js ../lib/landing/submit.js

// Acceptance. A conflict-resolve attempt is DETERMINISTIC in (job tip, target tip) -- merge-tree is a function
// of the two commits -- so a repeat with unchanged inputs is pure waste: measurement showed ONE stuck
// Box A hold re-running the same validation and the same merge for 17.8 s of every 60 s of main thread.
// This file pins the memo `resolveHeldConflict` grew: it SKIPS a pass whose (tip, target tip) match this
// job's last `fixer` attempt, and it counts ATTEMPTS through the injected merge oracle. No wall time is
// asserted, no server is started, no primary DB is opened.
//
// The one real collaborator is the resolver's own decision table, injected exactly as
// tests/landing-conflict-resolve.test.js injects it (deps.config/tryMerge/writeFixRequest), so the
// verdict the memo keys on is the resolver's REAL one, not a stub's word.
//
// Tier: unit.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const {
  resolveHeldConflict, readTargetTip, _resetConflictAttemptMemo,
} = require('../lib/program/conflict-escalate');

const TIP_A = 'a'.repeat(40);
const TIP_B = 'b'.repeat(40);
const TARGET_MAIN = 'c'.repeat(40);
const TARGET_MOVED = 'd'.repeat(40);
const NO_POLICY = { regenerate: [], refresh: [] };

// The two switches read through lib/env-flags.js are default-ON; clear any host override so this file
// measures the unswitched path. (`process.env` is touched only here and in `after`.)
let savedResolve;
let savedFix;
before(() => {
  savedResolve = process.env.CTM_LANDING_CONFLICT_RESOLVE;
  savedFix = process.env.CTM_LANDING_CONFLICT_FIX;
  delete process.env.CTM_LANDING_CONFLICT_RESOLVE;
  delete process.env.CTM_LANDING_CONFLICT_FIX;
});
after(() => {
  if (savedResolve === undefined) delete process.env.CTM_LANDING_CONFLICT_RESOLVE;
  else process.env.CTM_LANDING_CONFLICT_RESOLVE = savedResolve;
  if (savedFix === undefined) delete process.env.CTM_LANDING_CONFLICT_FIX;
  else process.env.CTM_LANDING_CONFLICT_FIX = savedFix;
});

// The memo is module-global (per-instance was the intent): a fresh `describe` block must not inherit an
// earlier block's entry.
beforeEach(() => _resetConflictAttemptMemo());

/** A conflict-held job, exactly as the resolver writes one. */
function heldJob({ id = 'job-1', tip = TIP_A, target = 'main', paths = ['src/a.js'] } = {}) {
  return {
    contract: 'landing-job/1',
    id,
    repo: '/tmp/repo',
    branch: 'feat/x',
    target,
    tip,
    base: 'e'.repeat(40),
    state: 'queued',
    hold: {
      reason: 'conflict',
      since: '2026-12-01T00:00:00.000Z',
      firstSince: '2026-12-01T00:00:00.000Z',
      by: 'preview',
      paths,
      base: 'e'.repeat(40),
      escalate: null,
      escalated: false,
    },
  };
}

/**
 * One harness for a whole scenario: a mutable `state` (so a pass can move the target tip or the job tip)
 * and dep stubs that count ATTEMPTS. `readTargetTip` is the injected override; `tryMerge`
 * is what makes an attempt an attempt.
 */
function makeHarness({ targetTip = TARGET_MAIN, job = heldJob(), onTryMerge = null } = {}) {
  const state = { targetTip, job, attempts: 0, fixers: 0 };
  const deps = {
    hasPendingResolve: () => false,
    markAttempted: () => {},
    config: NO_POLICY,
    readTargetTip: () => state.targetTip,
    tryMerge: () => {
      state.attempts += 1;
      if (onTryMerge) return onTryMerge(state);
      return { ok: false, conflicts: state.job.hold.paths };
    },
    writeFixRequest: () => {
      state.fixers += 1;
      return { id: `req-${state.fixers}` };
    },
  };
  const run = (overrides = {}) => resolveHeldConflict({
    root: '/tmp/does-not-exist',
    cwd: '/tmp/repo',
    job: state.job,
    jobId: state.job.id,
    at: 1000,
    firstAttemptAtMs: null,
    deps,
    ...overrides,
  });
  return { state, deps, run };
}

// --- Identical (tip, target tip) is attempted exactly once ---------------------------------

describe('five passes with an unchanged (tip, target tip) attempt once', () => {
  test('the first pass attempts (fixer); passes 2-5 return unchanged_since_attempt', async () => {
    const h = makeHarness();
    const results = [];
    for (let pass = 0; pass < 5; pass += 1) results.push(await h.run());

    assert.equal(h.state.attempts, 1, 'the deterministic inputs make the repeat pure waste');
    assert.equal(results[0].action, 'fixer');
    assert.equal(results[0].request.id, 'req-1');
    for (const result of results.slice(1)) {
      assert.deepEqual(result, { action: 'none', why: 'unchanged_since_attempt' });
    }
  });
});

// --- Either input moving re-attempts -----------------------------------------------

describe('a moved TARGET tip re-attempts', () => {
  test('the attempt runs again the pass after the target moves', async () => {
    const h = makeHarness();
    assert.equal((await h.run()).action, 'fixer');
    assert.deepEqual(await h.run(), { action: 'none', why: 'unchanged_since_attempt' });

    h.state.targetTip = TARGET_MOVED;
    assert.equal((await h.run()).action, 'fixer', 'a new target tip is new work');

    assert.deepEqual(await h.run(), { action: 'none', why: 'unchanged_since_attempt' });
    assert.equal(h.state.attempts, 2);
  });
});

describe('a moved JOB tip re-attempts', () => {
  test('the attempt runs again after the job tip changes', async () => {
    const h = makeHarness();
    assert.equal((await h.run()).action, 'fixer');
    assert.deepEqual(await h.run(), { action: 'none', why: 'unchanged_since_attempt' });

    h.state.job = { ...h.state.job, tip: TIP_B };
    assert.equal((await h.run()).action, 'fixer', 'a new job tip is new work');

    assert.deepEqual(await h.run(), { action: 'none', why: 'unchanged_since_attempt' });
    assert.equal(h.state.attempts, 2);
  });
});

// --- What is NOT memoized -----------------------------------------------------------

describe('only a `fixer` verdict is remembered', () => {
  test('a failing attempt (none/attempt_failed) is retried on every pass', async () => {
    const h = makeHarness({ onTryMerge: () => { throw new Error('boom'); } });
    for (let pass = 0; pass < 5; pass += 1) {
      assert.deepEqual(await h.run(), { action: 'none', why: 'attempt_failed' });
    }
    assert.equal(h.state.attempts, 5, 'a transient failure is never suppressed');
  });
});

describe('an unreadable target tip bypasses the memo', () => {
  test('readTargetTip -> null means every pass attempts (today\'s behaviour)', async () => {
    const h = makeHarness({ targetTip: null });
    for (let pass = 0; pass < 5; pass += 1) {
      assert.equal((await h.run()).action, 'fixer');
    }
    assert.equal(h.state.attempts, 5);
  });
});

// --- The escalation bound is unaffected by the memo ------------------------------------------------

describe('the escalation bound still escalates a memoized job', () => {
  test('once the attempt age reaches conflictEscalateMs(), the verdict is escalate', async () => {
    const h = makeHarness();
    assert.equal((await h.run()).action, 'fixer', 'pass 1 memoizes');

    const threeHoursAgo = 1000 - 3 * 60 * 60 * 1000;
    const escalated = await h.run({ firstAttemptAtMs: threeHoursAgo });
    assert.equal(escalated.action, 'escalate');
    assert.equal(escalated.why, 'conflict_unresolved');
    assert.equal(h.state.attempts, 1, 'the bound is decided BEFORE the memo and before any attempt');
  });
});

// --- Shapes the acceptance list does not spell out ----------------------------------------

describe('the memo is per JOB and the read uses the job\'s own target', () => {
  test('two jobs with the SAME (tip, targetTip) each get their own attempt', async () => {
    const h = makeHarness();
    assert.equal((await h.run()).action, 'fixer');
    assert.deepEqual(await h.run(), { action: 'none', why: 'unchanged_since_attempt' });

    // A SECOND job on the same inputs is not suppressed by the first job's memo (the key is the id).
    h.state.job = { ...h.state.job, id: 'job-2' };
    assert.equal((await h.run()).action, 'fixer');
    assert.equal(h.state.attempts, 2);
  });

  test('the read is handed the job\'s own target, defaulting to main', async () => {
    const seen = [];
    const h = makeHarness({ job: heldJob({ target: 'release' }) });
    h.deps.readTargetTip = (cwd, target) => { seen.push(target); return TARGET_MAIN; };
    await h.run();
    assert.deepEqual(seen, ['release']);

    const seenDefault = [];
    const h2 = makeHarness({ job: heldJob({ target: null }) });
    h2.deps.readTargetTip = (cwd, target) => { seenDefault.push(target); return TARGET_MAIN; };
    await h2.run();
    assert.deepEqual(seenDefault, ['main'], 'a job naming no target reads `main`');
  });

  test('a null cwd bypasses the memo too (there is no worktree to read a tip from)', async () => {
    const h = makeHarness();
    for (let pass = 0; pass < 3; pass += 1) {
      assert.equal((await h.run({ cwd: null })).action, 'fixer');
    }
    assert.equal(h.state.attempts, 3);
  });
});

// --- The target-tip read itself ---------------------------------------------------------------

describe('readTargetTip', () => {
  test('the deps override wins (and is handed cwd, target)', async () => {
    const seen = [];
    const tip = await readTargetTip('/some/cwd', 'main', {
      readTargetTip: (cwd, target) => { seen.push([cwd, target]); return 'OVERRIDE_TIP'; },
    });
    assert.equal(tip, 'OVERRIDE_TIP');
    assert.deepEqual(seen, [['/some/cwd', 'main']]);
  });

  test('a cwd that is not a repository resolves null (the memo is bypassed, never a throw)', async () => {
    const missing = path.join(os.tmpdir(), 'ctm-conflict-memo-no-such-repo-xyz');
    assert.equal(await readTargetTip(missing, 'main', {}), null);
  });
});

// ---- The resolver config memo (folded in here: one test file keeps test-reach-lint flat) ----

// Acceptance.
// `loadLandingConfig(cwd)`, as reached from the conflict resolver, was re-run on EVERY sweep pass
// charging 15.6 s of a 17.8 s pass to `defaultConfig` -> `validateLanding` -> `git ls-files` per glob
// plus `git check-ignore`, all synchronous, with nothing changed between passes. The memo caches the
// VALIDATED config per key (`<cwd>\0<targetTip>`), capped at 16 entries; a new
// target tip re-validates, and a THROW is never memoized.
//
// The loader is reached through the module's own require seam -- `defaultConfig` requires './config'
// lazily, so patching `require('../lib/landing/config').loadLandingConfig` is the seam the resolver
// actually reads (NOT `deps.loadConfig`, which is the caller's own loader and is deliberately not
// memoized by key). Every count is a CALL COUNT; no wall time is asserted.
//
// Tier: unit.

describe('defaultConfig memo per (cwd, target tip)', () => {

  const { attemptConflictResolve, _resetConfigMemo, CONFIG_MEMO_MAX } = require('../lib/landing/conflict-resolve');
  const configModule = require('../lib/landing/config');

  const NO_POLICY = { regenerate: [], refresh: [] };

  const ORIGINAL_LOADER = configModule.loadLandingConfig;
  after(() => { configModule.loadLandingConfig = ORIGINAL_LOADER; });

  beforeEach(() => _resetConfigMemo());

  /** A conflict-held job with one conflicting path. */
  function heldJob() {
    return {
      contract: 'landing-job/1',
      id: 'job-config-memo',
      repo: '/tmp/repo',
      branch: 'feat/x',
      target: 'main',
      tip: 'a'.repeat(40),
      base: 'e'.repeat(40),
      state: 'queued',
      hold: {
        reason: 'conflict',
        since: '2026-12-01T00:00:00.000Z',
        firstSince: '2026-12-01T00:00:00.000Z',
        by: 'preview',
        paths: ['src/a.js'],
        base: 'e'.repeat(40),
        escalate: null,
        escalated: false,
      },
    };
  }

  /**
   * Install a counting loader on the module's seam, run `fn`, restore. The loader returns the EMPTY policy
   * (nothing decidable), so the resolver always falls through to the loader -- the loader's call COUNT is the whole
   * observation.
   */
  async function withCountingLoader(fn, { policy = NO_POLICY } = {}) {
    const state = { calls: 0, args: [] };
    configModule.loadLandingConfig = (cwd) => {
      state.calls += 1;
      state.args.push(cwd);
      return policy;
    };
    try {
      return await fn(state);
    } finally {
      configModule.loadLandingConfig = ORIGINAL_LOADER;
    }
  }

  /** The deps every attempt in this file uses: no fix-request disk I/O, one deterministic fixer verdict. */
  function depsFor(configKey, extra = {}) {
    return {
      configKey,
      failedAttempts: () => 0,
      tryMerge: () => ({ ok: false, conflicts: ['src/a.js'] }),
      writeFixRequest: () => ({ id: 'req-config-memo' }),
      ...extra,
    };
  }

  function attempt(deps) {
    return attemptConflictResolve({ root: '/tmp/does-not-exist', cwd: '/tmp/repo' }, heldJob(), { target: 'main', deps });
  }

  // --- An identical key validates once ---------------------------------------------------------

  describe('memo hit — an identical key validates once', () => {
    test('two attempts with the same configKey call the loader exactly once', async () => {
      await withCountingLoader(async (state) => {
        const deps = depsFor('worktree\0tip1');
        const first = await attempt(deps);
        const second = await attempt(deps);
        assert.equal(first.kind, 'fixer');
        assert.equal(second.kind, 'fixer');
        assert.equal(state.calls, 1, 'the second pass is served from the memo');
      });
    });
  });

  // --- A different key validates again ---------------------------------------------------------

  describe('memo miss — a different key validates again', () => {
    test('a second, different configKey calls the loader again', async () => {
      await withCountingLoader(async (state) => {
        await attempt(depsFor('worktree\0tip1'));
        await attempt(depsFor('worktree\0tip2'));
        assert.equal(state.calls, 2, 'a new target tip re-validates');
      });
    });

    test('the cwd passed to the loader is the resolver ctx cwd', async () => {
      await withCountingLoader(async (state) => {
        await attempt(depsFor('worktree\0tip1'));
        assert.deepEqual(state.args, ['/tmp/repo']);
      });
    });
  });

  // --- A throw is never memoized ---------------------------------------------------------------

  describe('a throwing loader is never memoized', () => {
    test('a throwing loader returns the empty policy AND is retried on the next call', async () => {
      const state = { calls: 0 };
      const seenConfigs = [];
      configModule.loadLandingConfig = () => { state.calls += 1; throw new Error('not_a_repo'); };
      try {
        const deps = depsFor('worktree\0tip1', {
          // Observe the config the resolver decided on, without depending on the loader's own return.
          pathCoverage: (config) => { seenConfigs.push(config); return { covered: [], uncovered: [] }; },
        });
        const first = await attempt(deps);
        const second = await attempt(deps);
        assert.equal(first.kind, 'fixer');
        assert.equal(second.kind, 'fixer');
        assert.equal(state.calls, 2, 'a throw is retried, never memoized');
        assert.deepEqual(seenConfigs[0], NO_POLICY, 'today\'s catch return stands');
        assert.deepEqual(seenConfigs[1], NO_POLICY);
      } finally {
        configModule.loadLandingConfig = ORIGINAL_LOADER;
      }
    });
  });

  // --- the seam exclusions -------------------------------------------------------------------------

  describe('the config/loadConfig exclusions', () => {
    test('deps.config short-circuits: the module loader is never reached', async () => {
      await withCountingLoader(async (state) => {
        await attempt(depsFor('k1', { config: NO_POLICY }));
        await attempt(depsFor('k1', { config: NO_POLICY }));
        assert.equal(state.calls, 0, 'an explicit config is used as-is, never re-read');
      });
    });

    test('deps.loadConfig is the caller\'s own loader and is not memoized by key', async () => {
      await withCountingLoader(async (state) => {
        let calls = 0;
        const loadConfig = () => { calls += 1; return NO_POLICY; };
        await attempt(depsFor('k1', { loadConfig }));
        await attempt(depsFor('k1', { loadConfig }));
        assert.equal(state.calls, 0, 'the module seam is not used when deps.loadConfig is given');
        assert.equal(calls, 2, 'the caller\'s own loader runs on every attempt');
      });
    });
  });

  // --- The memo is capped at 16 entries --------------------------------------------------------

  describe('the memo is capped at 16 entries', () => {
    test('more than 16 keys evict the OLDEST insertion and keep the size at the cap', async () => {
      await withCountingLoader(async (state) => {
        // 20 distinct keys: k0 .. k19 (one more than the cap plus a margin).
        for (let index = 0; index < 20; index += 1) {
          await attempt(depsFor(`worktree\0tip-${index}`));
        }
        assert.equal(state.calls, 20, 'every distinct key validated once');

        // The LAST 16 survive: k4 (the oldest survivor) is a hit; k3 (evicted) re-validates.
        await attempt(depsFor('worktree\0tip-19'));
        await attempt(depsFor('worktree\0tip-4'));
        assert.equal(state.calls, 20, `the newest ${CONFIG_MEMO_MAX} entries are still memoized`);
        assert.equal(CONFIG_MEMO_MAX, 16);

        await attempt(depsFor('worktree\0tip-3'));
        assert.equal(state.calls, 21, 'the oldest insertion was evicted when the map filled');
      });
    });
  });
});
