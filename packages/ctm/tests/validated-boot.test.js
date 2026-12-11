'use strict';

// lib/validated-boot.js is the
// read-only verdict that says whether the code on disk equals, is behind, or is ahead of the
// validated fence (refs/landing/validated/main, V).
//
// The owner decision REMOVED the restart guard this verdict used to drive:
// a primary CTM restart is never refused
// for a HEAD ahead of V, and there is no guard switch. The verdict survives as OBSERVABILITY ONLY --
// the restart door records it on every `requested` row (headSha + validatedBoot) and an ungated
// (crash/watchdog/launchd) boot writes one `boot_validated_check` row.
//
// Two halves, deliberately:
//   * the VERDICT cases run against an INJECTED `runGit` fake -- no git is spawned, so this file stays
//     unit tier (tools/classify-test-tier.js treats a spawn call in a `tests/**.test.js` file as an
//     integration signal), and every branch (missing ref, unreadable) is reachable deterministically;
//   * a small REAL-repo block proves the seam's argv against actual git, using the shared
//     tests/helpers/git-repo-fixture.js helper (the spawn lives there, so this file stays unit tier).
//     The fence ref is set IN THE TEMPORARY REPO ONLY -- never in this checkout.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const validatedBoot = require('../lib/validated-boot');
const { makeRepoTracker } = require('./helpers/git-repo-fixture');

const {
  VALIDATED_REF,
  VERDICTS,
  resolveInstanceRepoRoot,
  validatedBootVerdict,
} = validatedBoot;

const HEAD = 'a'.repeat(40);
const FENCE = 'b'.repeat(40);

/** A `runGit` fake whose answers are scripted per argv; every unscripted argv throws loudly. */
function gitFake({ head = HEAD, fence = FENCE, ancestor = false, fenceMissing = false, headFails = null } = {}) {
  return async (args) => {
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      if (headFails) throw Object.assign(new Error('boom'), { code: headFails });
      return head;
    }
    if (args[0] === 'rev-parse' && args.includes(VALIDATED_REF)) {
      if (fenceMissing) throw Object.assign(new Error(`unknown revision ${VALIDATED_REF}`), { code: 1 });
      return fence;
    }
    if (args[0] === 'merge-base') {
      if (ancestor) return '';
      throw Object.assign(new Error('not an ancestor'), { code: 1 });
    }
    throw new Error(`unexpected git argv: ${JSON.stringify(args)}`);
  };
}

describe('validatedBootVerdict: the five verdicts', () => {
  it('head == V is `validated` and ok', async () => {
    const v = await validatedBootVerdict({ repoRoot: '/tmp/repo', runGit: gitFake({ head: HEAD, fence: HEAD }) });
    assert.deepStrictEqual(v, { ok: true, verdict: VERDICTS.VALIDATED, head: HEAD, validated: HEAD });
    assert.strictEqual(v.verdict, 'validated');
  });

  it('head is an ancestor of V is `ancestor_of_validated` and ok', async () => {
    const v = await validatedBootVerdict({ repoRoot: '/tmp/repo', runGit: gitFake({ ancestor: true }) });
    assert.strictEqual(v.ok, true);
    assert.strictEqual(v.verdict, 'ancestor_of_validated');
    assert.strictEqual(v.head, HEAD);
    assert.strictEqual(v.validated, FENCE);
  });

  it('head NOT an ancestor of V is `main_ahead_of_validated` and NOT ok', async () => {
    const v = await validatedBootVerdict({ repoRoot: '/tmp/repo', runGit: gitFake({ ancestor: false }) });
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.verdict, 'main_ahead_of_validated');
    assert.strictEqual(v.head, HEAD);
    assert.strictEqual(v.validated, FENCE);
  });

  it('a missing fence ref (exit 1 / empty stdout) is `no_validated_ref` and ok', async () => {
    const thrown = await validatedBootVerdict({ repoRoot: '/tmp/repo', runGit: gitFake({ fenceMissing: true }) });
    assert.strictEqual(thrown.ok, true);
    assert.strictEqual(thrown.verdict, 'no_validated_ref');
    assert.strictEqual(thrown.validated, null);

    // A git that answers the missing ref with an empty stdout (exit 0) is the same verdict.
    const empty = await validatedBootVerdict({ repoRoot: '/tmp/repo', runGit: gitFake({ fence: '' }) });
    assert.strictEqual(empty.verdict, 'no_validated_ref');
  });

  it('a git failure fails open as `unreadable` with the error recorded', async () => {
    // The HEAD read itself fails (not a repo / git missing).
    const headFail = await validatedBootVerdict({ repoRoot: '/tmp/repo', runGit: gitFake({ headFails: 128 }) });
    assert.strictEqual(headFail.ok, true);
    assert.strictEqual(headFail.verdict, 'unreadable');
    assert.strictEqual(headFail.head, null);
    assert.ok(headFail.error && /code=128/.test(headFail.error), 'the error is recorded');

    // The fence read fails for a reason that is NOT "absent" (exit 128).
    const fenceFail = await validatedBootVerdict({
      repoRoot: '/tmp/repo',
      runGit: async (args) => {
        if (args[1] === 'HEAD') return HEAD;
        throw Object.assign(new Error('fatal: bad object'), { code: 128 });
      },
    });
    assert.strictEqual(fenceFail.ok, true);
    assert.strictEqual(fenceFail.verdict, 'unreadable');
    assert.strictEqual(fenceFail.head, HEAD);

    // The ancestry probe fails for a reason that is NOT 0/1 (exit 128).
    const ancestryFail = await validatedBootVerdict({
      repoRoot: '/tmp/repo',
      runGit: async (args) => {
        if (args[1] === 'HEAD') return HEAD;
        if (args.includes(VALIDATED_REF)) return FENCE;
        throw Object.assign(new Error('fatal'), { code: 128 });
      },
    });
    assert.strictEqual(ancestryFail.ok, true);
    assert.strictEqual(ancestryFail.verdict, 'unreadable');
  });

  it('an explicit headSha is used verbatim (no HEAD read)', async () => {
    let sawHeadRead = false;
    const v = await validatedBootVerdict({
      repoRoot: '/tmp/repo',
      headSha: FENCE,
      runGit: async (args) => { if (args[1] === 'HEAD') sawHeadRead = true; return FENCE; },
    });
    assert.strictEqual(sawHeadRead, false);
    assert.strictEqual(v.verdict, 'validated');
  });
});

describe('resolveInstanceRepoRoot', () => {
  it('walks up one level from the package dir', () => {
    // The package dir NAME comes from the tree itself (`<pkg>/tests/..`), never a layout literal --
    // tools/layout-literal-lint.js owns that spelling (this file is in its scan).
    const pkgDirName = path.basename(path.join(__dirname, '..'));
    assert.strictEqual(resolveInstanceRepoRoot(path.join('/x', 'y', pkgDirName)), path.join('/x', 'y'));
    // A missing fromDir falls back to this module's own package dir, never throws.
    assert.ok(path.isAbsolute(resolveInstanceRepoRoot(undefined)));
  });
});

describe('validatedBootVerdict: against a real git fixture', () => {
  const tracker = makeRepoTracker();
  let repo;
  let first;
  let second;

  before(() => {
    repo = tracker.make({ branch: 'main' });
    first = repo.sha;
    fs.writeFileSync(path.join(repo.dir, 'second.txt'), 'second\n');
    repo.git('add', 'second.txt');
    repo.git('commit', '-q', '-m', 'second');
    second = repo.git('rev-parse', 'HEAD').trim();
    assert.notStrictEqual(first, second);
  });
  after(() => tracker.cleanup());

  it('reads V from refs/landing/validated/main and answers ahead / validated / ancestor', async () => {
    // V = first commit; HEAD = second -> ahead (refuse).
    repo.git('update-ref', VALIDATED_REF, first);
    const ahead = await validatedBootVerdict({ repoRoot: repo.dir });
    assert.strictEqual(ahead.ok, false);
    assert.strictEqual(ahead.verdict, 'main_ahead_of_validated');
    assert.strictEqual(ahead.head, second);
    assert.strictEqual(ahead.validated, first);

    // V = second (== HEAD) -> validated.
    repo.git('update-ref', VALIDATED_REF, second);
    const nowValidated = await validatedBootVerdict({ repoRoot: repo.dir });
    assert.strictEqual(nowValidated.ok, true);
    assert.strictEqual(nowValidated.verdict, 'validated');

    // A HEAD behind V is an ancestor.
    const ancestor = await validatedBootVerdict({ repoRoot: repo.dir, headSha: first });
    assert.strictEqual(ancestor.ok, true);
    assert.strictEqual(ancestor.verdict, 'ancestor_of_validated');

    // The fence is only in THIS temp repo: the real checkout's ref is never touched (the helper runs
    // git with sanitizedGitEnv(), so GIT_DIR/GIT_WORK_TREE cannot leak the write into this worktree).
  });

  it('answers no_validated_ref when the fence is absent, and unreadable for a non-repo', async () => {
    repo.git('update-ref', '-d', VALIDATED_REF);
    const none = await validatedBootVerdict({ repoRoot: repo.dir });
    assert.strictEqual(none.ok, true);
    assert.strictEqual(none.verdict, 'no_validated_ref');
    assert.strictEqual(none.validated, null);

    const unreadable = await validatedBootVerdict({ repoRoot: path.join(repo.dir, 'does-not-exist') });
    assert.strictEqual(unreadable.ok, true);
    assert.strictEqual(unreadable.verdict, 'unreadable');
    assert.ok(unreadable.error);
  });
});

// ------------------------------------------------------------------------------------------------
// The read-only `restart_gate`.
//
// The gate is pure wiring-over-seams, so these cases pin the CONTRACT the door and the two clients
// depend on: one evaluation per TTL with concurrent readers sharing it, a TTL that is a
// timestamp comparison and not a timer, that shape, and single-flight stale-while-
// revalidate. The owner decision removed the validated-boot blocker, so the gate reports
// only `backup_in_progress` and `active_sessions` -- and there is no guard switch.
// ------------------------------------------------------------------------------------------------
describe('createRestartGate: the read-only restart gate', () => {
  const {
    BLOCKER_ORDER,
    CTM_RESTART_REQUIRED_NEXT,
    RESTART_GATE_TTL_MS,
    createRestartGate,
    reduceReceipt,
  } = require('../lib/restart-gate');
  const { readNewestRestartReceipt } = require('../lib/restart-ledger');
  const os = require('node:os');

  /** A gate with scripted seams and a controllable clock. */
  function makeGate(overrides = {}) {
    const clock = { ms: Date.parse('2026-11-29T20:00:00.000Z') };
    const gate = createRestartGate({
      guardSnapshot: () => ({ blockingCount: 0, blockers: [], restorableCount: 0, totalCount: 0 }),
      backupInfo: () => null,
      lastReceipt: () => null,
      memdaSkew: () => false,
      now: () => clock.ms,
      ...overrides,
    });
    return { gate, clock };
  }

  /** Drain pending microtasks/tasks (bounded) so a background refresh flight can settle deterministically. */
  const flush = async (n = 1) => {
    for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  /** Flush until `predicate` holds, then assert it did (bounded; never a wall-clock wait). */
  const until = async (predicate, message) => {
    for (let i = 0; i < 50 && !predicate(); i += 1) await flush();
    assert.ok(predicate(), message);
  };

  it('ten concurrent reads share ONE evaluation (and one promise)', async () => {
    let evaluations = 0;
    const { gate } = makeGate({ backupInfo: () => { evaluations += 1; return null; } });
    const results = await Promise.all(Array.from({ length: 10 }, () => gate.read()));
    assert.strictEqual(evaluations, 1, 'the single flight ran the verdict once');
    assert.strictEqual(new Set(results).size, 1, 'every reader was served the same object');
  });

  it('the TTL is a timestamp comparison — cached for 30 s, refreshed after, no timer armed', async () => {
    let evaluations = 0;
    const { gate, clock } = makeGate({ backupInfo: () => { evaluations += 1; return null; } });
    const first = await gate.read();
    assert.strictEqual(evaluations, 1);
    clock.ms += RESTART_GATE_TTL_MS - 1;
    const inside = await gate.read();
    assert.strictEqual(evaluations, 1, 'inside the TTL the cache answers');
    assert.strictEqual(inside, first, 'and answers with the same cached object');
    clock.ms += 1;
    const boundary = await gate.read();
    assert.strictEqual(boundary, first, 'stale-while-revalidate: the expired cache is served at once, not awaited');
    await until(() => gate.peek() !== first, 'the background refresh replaced the cached value');
    assert.strictEqual(evaluations, 2, 'the background refresh recomputed exactly once');
  });

  it('stale-while-revalidate: an expired cache serves the OLD value at once while exactly ONE refresh runs', async () => {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    let calls = 0;
    const { gate, clock } = makeGate({
      // The second evaluation's ledger read stays pending until the test releases it, so the refresh
      // flight is observable (the blocking seams are sync; the ledger tail read may be async).
      lastReceipt: () => {
        calls += 1;
        return calls === 1 ? Promise.resolve(null) : pending.then(() => null);
      },
    });
    const first = await gate.read();
    assert.strictEqual(first.ctm.allowed, true);

    clock.ms += RESTART_GATE_TTL_MS;
    const stale = await gate.read();
    assert.strictEqual(calls, 2, 'exactly one background refresh started');
    assert.strictEqual(stale, first, 'the expired cache is served immediately, not awaited');

    // While that refresh is in flight, further polls share it: no second evaluation, still the OLD value.
    const [a, b] = await Promise.all([gate.read(), gate.read()]);
    assert.strictEqual(calls, 2, 'the in-flight refresh is shared (single-flight)');
    assert.strictEqual(a, first);
    assert.strictEqual(b, first);

    release();
    await until(() => gate.peek() !== first, 'the background refresh replaced the cache');
    const refreshed = await gate.read();
    assert.strictEqual(refreshed.ctm.allowed, true, 'the NEW value is served once the refresh settles');
    assert.strictEqual(calls, 2, 'no further evaluation was needed to serve it');
  });

  it('cold cache: the first read() AWAITS the compute (there is nothing to serve yet)', async () => {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    let calls = 0;
    const { gate } = makeGate({
      lastReceipt: () => { calls += 1; return pending.then(() => null); },
    });
    let settled = false;
    const readPromise = gate.read().then((value) => { settled = true; return value; });
    await flush(3);
    assert.strictEqual(settled, false, 'a cold read waits for the first verdict');
    assert.strictEqual(calls, 1, 'the cold read started exactly one evaluation');

    release();
    const value = await readPromise;
    assert.strictEqual(settled, true);
    assert.strictEqual(value.ctm.allowed, true);
    assert.strictEqual(calls, 1);
  });

  it('a busy session is `confirm` (the existing force-confirm), never a refusal', async () => {
    const { gate } = makeGate({
      guardSnapshot: () => ({ blockingCount: 2, blockers: [], restorableCount: 0, totalCount: 2 }),
    });
    const served = await gate.read();
    assert.strictEqual(served.ctm.allowed, 'confirm');
    assert.deepStrictEqual(served.ctm.blockers, [{ code: 'active_sessions', active_sessions: 2, waiver: 'force=true' }]);
  });

  it('blockers are ordered backup, sessions, and a backup is a refusal', async () => {
    const { gate } = makeGate({
      guardSnapshot: () => ({ blockingCount: 1, blockers: [], restorableCount: 0, totalCount: 1 }),
      backupInfo: () => ({ started_at: '2026-11-29T19:00:00.000Z', deadline_at: '2026-11-29T21:00:00.000Z', label: 'daily', retry_after_s: 3600 }),
    });
    const served = await gate.read();
    assert.strictEqual(served.ctm.allowed, false);
    assert.deepStrictEqual(served.ctm.blockers.map((b) => b.code), ['backup_in_progress', 'active_sessions']);
    assert.deepStrictEqual(served.ctm.blockers[0], {
      code: 'backup_in_progress',
      started_at: '2026-11-29T19:00:00.000Z',
      deadline_at: '2026-11-29T21:00:00.000Z',
      retry_after_s: 3600,
      waiver: 'abandon_backup=true',
    });
    // The one blocker order the module fixes: the validated-boot blocker is gone.
    assert.deepStrictEqual(BLOCKER_ORDER, ['backup_in_progress', 'restart_inhibited', 'active_sessions']);
  });

  it('the pair-protocol skew is `false` allowed plus the door\'s own remedy', async () => {
    const { gate } = makeGate({ memdaSkew: () => true });
    const served = await gate.read();
    assert.deepStrictEqual(served.memda, {
      allowed: false,
      blockers: [{ code: 'ctm_restart_required', next: CTM_RESTART_REQUIRED_NEXT }],
    });
    // The remedy is the byte-identical string lib/api/worktrees.js answers with on the 409.
    assert.match(CTM_RESTART_REQUIRED_NEXT, /restart-ctm\.sh/);
  });

  it('read() never rejects: a throwing seam degrades to the facts it could read', async () => {
    const { gate } = makeGate({
      guardSnapshot: () => { throw new Error('sessions exploded'); },
      backupInfo: () => { throw new Error('backup exploded'); },
      lastReceipt: () => { throw new Error('ledger exploded'); },
      memdaSkew: () => { throw new Error('pair exploded'); },
    });
    const served = await gate.read();
    assert.strictEqual(served.ctm.allowed, true);
    assert.deepStrictEqual(served.ctm.blockers, []);
    assert.strictEqual(served.last_restart, null);
    assert.strictEqual(served.memda.allowed, true);
  });

  it('last_restart is the newest receipt, reduced to the seven served fields', () => {
    const receipt = {
      restartId: 'restart-abc',
      verdict: 'failed',
      request: { requester: { source: 'ui' }, reason: 'api-restart', build: 'oldbuild' },
      newProcess: { pid: 42, build: 'newbuild' },
      oldProcess: { pid: 41, exitCause: 'force-killed' },
      error: { code: 'CTM_RESTART_KICKSTART_FAILED', message: 'nope' },
      stages: [{ stage: 'requested', at: '2026-11-29T19:00:00.000Z' }, { stage: 'failed', at: '2026-11-29T19:00:30.000Z' }],
    };
    assert.deepStrictEqual(reduceReceipt(receipt), {
      restart_id: 'restart-abc',
      verdict: 'failed',
      requested_at: '2026-11-29T19:00:00.000Z',
      finished_at: '2026-11-29T19:00:30.000Z',
      exit_cause: 'force-killed',
      error_code: 'CTM_RESTART_KICKSTART_FAILED',
      boot_sha: 'newbuild',
    });
    assert.strictEqual(reduceReceipt(null), null);
    // An in-flight restart still names the build the request was made against.
    assert.strictEqual(reduceReceipt({ restartId: 'r', verdict: 'in_progress', request: { build: 'oldbuild' }, stages: [] }).boot_sha, 'oldbuild');
  });

  it('readNewestRestartReceipt: the newest receipt in the ledger tail, async and never throwing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-gate-'));
    const filePath = path.join(dir, 'restart-ledger.jsonl');
    try {
      assert.strictEqual(await readNewestRestartReceipt({ filePath }), null, 'a missing ledger reads as no receipt');
      fs.writeFileSync(filePath, [
        JSON.stringify({ at: '2026-11-29T18:00:00.000Z', restartId: 'r-old', stage: 'requested', request: { build: 'b1' } }),
        JSON.stringify({ at: '2026-11-29T18:00:05.000Z', restartId: 'r-old', stage: 'ready', readiness: { ok: true } }),
        JSON.stringify({ at: '2026-11-29T19:00:00.000Z', restartId: 'r-new', stage: 'requested', request: { build: 'b2' } }),
        JSON.stringify({ at: '2026-11-29T19:00:05.000Z', restartId: 'r-new', stage: 'ready', readiness: { ok: true } }),
      ].join('\n') + '\n');
      const newest = await readNewestRestartReceipt({ filePath });
      assert.strictEqual(newest.restartId, 'r-new');
      assert.strictEqual(newest.verdict, 'restarted');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
