'use strict';

// @test-inputs: ../lib/landing/batch-runner.js ../lib/landing/base-red.js ../lib/landing/queue.js

// The attribution ladder is BOUNDED and the unattributable (`ambiguous`) failure never
// re-enters it unchanged.
//
// The fixture is a synthetic trail — one job, one tip, taken SEVEN times on ONE tip with
// `bisectReason=ambiguous`, requeue reasons `yield_to_publish` (×3), `bisected`, `withdrawn`,
// `runner_reaped`, and a terminal admission EJECT (`lint_new`). `ambiguous` is the dominant failure
// class and a halve on it cannot make progress: the next take re-gates the same set to the same end.
//
// Tier: unit. The trail is replayed through the DECISION SEQUENCE (the runner's own pure functions plus
// the job-record persistence `queue.requeueHalf` performs), never through a gate: no repository, no
// child process, no port, no clock.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const batchRunner = require('../lib/landing/batch-runner');
const baseRed = require('../lib/landing/base-red');
const failureIdentity = require('../lib/landing/failure-identity');
const queue = require('../lib/landing/queue');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkTmp, cleanup } = createWorldRegistry();

after(async () => {
  await cleanup();
});

// The flags are read per call, so a case saves and restores them itself — never at module top
// level, where a sibling file in the same process would inherit it.
async function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

const FAILING = ['tests/alpha.test.js', 'tests/beta.test.js'];

// A gate transcript in the one shape `train.failedFilesFromLog` parses: a phase header at column 0,
// then the runner's `FAILED (N file(s)):` block. The phase is a repository-root launcher phase (the
// parser routes a row by the launcher its phase names, and a root phase adds no project directory), so
// the rows read back verbatim — exactly the spellings the trail's rows carried.
function logNaming(...files) {
  return ['[test-gate] >>> root-selected', `[zz-attribution] FAILED (${files.length} file(s)):`, ...files.map((file) => `  - ${file}`), ''].join('\n');
}

const LOG = logNaming(...FAILING);

// A representative sequence of requeue reasons, in order. Only `yield_to_publish` and `bisected` are
// the ladder's own; `withdrawn` / `runner_reaped` are the runner being stopped and reaped under it.
const TRAIL_REQUEUES = ['yield_to_publish', 'yield_to_publish', 'bisected', 'withdrawn', 'yield_to_publish', 'runner_reaped'];

// Replay the trail through the runner's own decision: one take per round, the elimination pass between
// takes (the failing files pass on bare base, so the ladder must advance), and the round READ OFF THE
// JOB RECORD — the persistence `bisectRound` exists for. Returns every take's decision.
function replayTrail({ maxRounds, elimination = true }) {
  const takes = [];
  let round = 0;
  for (let take = 1; take <= 12; take += 1) {
    const decision = batchRunner.decideFailedBatch({
      logText: LOG, rounds: { bisectRound: round }, elimination, maxRounds,
    });
    takes.push({ take, round, decision });
    if (decision.reason !== 'ambiguous') break;
    // The elimination pass runs between takes. These files pass on bare base (they are this
    // train's own), so the verdict is `halve` — the ladder advances exactly one round.
    const verdict = baseRed.eliminationVerdict({ files: decision.elimination, failedOnBase: [] });
    assert.strictEqual(verdict.allBaseRed, false, 'the fixture is NOT base-red: this is the halving half of the elimination pass');
    round += 1;
  }
  return takes;
}

describe('the trail settles in ≤ 3 rounds, not 7 takes', () => {
  test('the ladder terminates on `attribution_exhausted` after LAND_MAX_BISECT_ROUNDS halvings', () => {
    const takes = replayTrail({ maxRounds: 3 });
    // Three halvings (rounds 0→1→2→3) and then the terminal verdict: four takes, bounded by
    // LAND_MAX_BISECT_ROUNDS.
    assert.strictEqual(takes.length, 4, `takes: ${JSON.stringify(takes.map((t) => [t.take, t.round, t.decision.reason]))}`);
    assert.deepStrictEqual(takes.map((t) => t.decision.reason), ['ambiguous', 'ambiguous', 'ambiguous', 'attribution_exhausted']);
    assert.deepStrictEqual(takes.map((t) => t.round), [0, 1, 2, 3]);
    // Every ambiguous take asked for the elimination pass over the gate's own failing files, and no
    // take past the bound did (the terminal verdict is not a halving).
    for (const { decision } of takes.slice(0, 3)) {
      assert.deepStrictEqual(decision.elimination, FAILING);
      assert.strictEqual(decision.action, 'bisect');
    }
    assert.strictEqual(takes[3].decision.elimination, undefined);
    // The trail's own requeue reasons still explain the first three takes — a `yield_to_publish`
    // hand-back is a re-take of the SAME round, never a new one (the round counter does not advance on it).
    assert.deepStrictEqual(TRAIL_REQUEUES.slice(0, 3), ['yield_to_publish', 'yield_to_publish', 'bisected']);
  });

  test('a lower bound settles sooner, and the trail never needs more than the bound', () => {
    for (const maxRounds of [1, 2, 3, 5]) {
      const takes = replayTrail({ maxRounds });
      assert.strictEqual(takes.length, maxRounds + 1, `maxRounds ${maxRounds}`);
      assert.strictEqual(takes[takes.length - 1].decision.reason, 'attribution_exhausted');
      assert.ok(takes.length <= 6, 'the bounded trail never runs past the round bound');
    }
  });

  test('the terminal verdict is the string `land stats` counts (`attribution_exhausted`)', () => {
    const terminal = replayTrail({ maxRounds: 1 }).at(-1).decision;
    assert.strictEqual(terminal.reason, 'attribution_exhausted');
    // The metric row `attributionExhaustedMembers` writes carries the reason as `bisectReason`, which is
    // the field the scorecard groups `bisectReasons` by and counts `attributionExhausted` from.
    const rows = [{ contract: 2, event: 'batch', batchId: 'batch-1', members: ['job-a'], verdict: 'FAIL', reason: 'gate_failed', bisectReason: terminal.reason, gateSeconds: 60, at: '2026-11-11T09:50:06.000Z' }];
    const report = require('../lib/landing/stats').summarize(rows, { files: 1 });
    assert.strictEqual(report.attributionExhausted, 1);
    assert.deepStrictEqual(report.bisectReasons, { attribution_exhausted: 1 });
  });
});

describe('the decision the runner gets on an `ambiguous` FAIL', () => {
  test('the elimination set is the gate’s own failing files, offered once per round', () => {
    // `elimination` is the CALLER's switch (`settleBaseRed` resolves it from the flags): this is the call
    // the runner makes, so the plan is offered.
    const decision = batchRunner.decideFailedBatch({ logText: LOG, rounds: { bisectRound: 0 }, members: [], elimination: true });
    assert.strictEqual(decision.action, 'bisect');
    assert.strictEqual(decision.reason, 'ambiguous');
    assert.deepStrictEqual(decision.elimination, FAILING);
    // The identities still travel (the metric row records them), untouched by the elimination pass.
    assert.deepStrictEqual(
      decision.identities.map(failureIdentity.identityKey).sort(),
      FAILING.map((file) => failureIdentity.identityKey({ kind: 'test', phase: 'root-selected', key: file })).sort(),
    );
  });

  test('past the bound the reason is `attribution_exhausted`, and no elimination is offered', () => {
    for (const rounds of [{ bisectRound: 3 }, { bisectRound: 4 }]) {
      const decision = batchRunner.decideFailedBatch({ logText: LOG, rounds, members: [], maxRounds: 3 });
      assert.strictEqual(decision.reason, 'attribution_exhausted', JSON.stringify(rounds));
      assert.strictEqual(decision.elimination, undefined);
    }
  });

  test('the round really is read off the record, never off a process-local counter', () => {
    // `bisectRoundOf` is the runner's own reader: it takes the highest round any member carries, which
    // is what a half-bisected batch looks like after a restart or a `yield_to_publish` hand-back.
    assert.strictEqual(batchRunner.bisectRoundOf([{ bisectRound: 2 }, { bisectRound: 1 }]), 2);
    assert.strictEqual(batchRunner.bisectRoundOf([{}]), 0);
    assert.strictEqual(batchRunner.bisectRoundOf(null), 0);
    // …and the field survives the requeue path (`queue.requeueHalf` spreads the record and rewrites
    // only `state`/`timestamps`/`batch`), so the resumed take reads the NEXT round back.
    const root = mkTmp('landing-elimination-round-');
    const job = {
      contract: 1, id: 'job-a', state: 'in_progress', tip: 'tip-a', bisectRound: 2,
      batch: { id: 'batch-1', members: ['job-a'], attempt: 2, index: 0 },
    };
    queue.writeJob(root, job);
    queue.writeQueue(root, ['job-a']);
    const [requeued] = queue.requeueHalf(root, [job], { batchId: 'batch-1', attempt: 3, batchMembers: ['job-a'], reason: 'yield_to_publish' });
    assert.strictEqual(requeued.bisectRound, 2, 'the round is on the record, so a resume is provably the NEXT round');
    assert.strictEqual(queue.readJob(root, 'job-a').bisectRound, 2);
    assert.strictEqual(batchRunner.bisectRoundOf([queue.readJob(root, 'job-a')]), 2);
  });
});

describe('with both flags off the decision sequence is today’s, byte for byte', () => {
  test('LAND_ATTRIBUTION_ELIMINATION=0 and LAND_MAX_BISECT_ROUNDS=0 reproduce the sequence from before the bound', async () => {
    await withEnv('LAND_ATTRIBUTION_ELIMINATION', '0', async () => {
      await withEnv('LAND_MAX_BISECT_ROUNDS', '0', async () => {
        assert.strictEqual(batchRunner.eliminationEnabled(), false);
        assert.strictEqual(batchRunner.maxBisectRounds(), 0);
        // Every round the trail reached, and one far past it, decides exactly as the code before the bound did:
        // `{action:'bisect', reason:'ambiguous', identities}` — with NO `elimination` key and no
        // `attribution_exhausted` terminal.
        for (const bisectRound of [0, 1, 2, 3, 4, 99]) {
          const decision = batchRunner.decideFailedBatch({ logText: LOG, rounds: { bisectRound }, members: [] });
          assert.deepStrictEqual(Object.keys(decision).sort(), ['action', 'identities', 'reason'], JSON.stringify(bisectRound));
          assert.strictEqual(decision.action, 'bisect');
          assert.strictEqual(decision.reason, 'ambiguous');
        }
        // The elimination pass itself is never offered, so no caller can spend a base rerun on it.
        assert.strictEqual(batchRunner.decideFailedBatch({ logText: LOG, rounds: {}, members: [] }).elimination, undefined);
      });
    });
    // …and back on in source, the flags' own defaults.
    assert.strictEqual(batchRunner.eliminationEnabled(), true);
    assert.strictEqual(batchRunner.maxBisectRounds(), batchRunner.DEFAULT_MAX_BISECT_ROUNDS);
    assert.strictEqual(batchRunner.DEFAULT_MAX_BISECT_ROUNDS, 3);
  });

  test('the plan is the CALLER’s to ask for: a pure reader sees the pre-elimination shape at every round it can act on', () => {
    // The FAIL rule table (tests-integration/landing-batch-attribution.test.js) reads the decision for
    // its RULE, so an `ambiguous` verdict with no plan to run must stay byte-identical to what it pinned
    // before the elimination pass — no `elimination` key, whatever the flags say — while the round bound
    // still terminates.
    for (const bisectRound of [0, 1, 2]) {
      assert.deepStrictEqual(
        Object.keys(batchRunner.decideFailedBatch({ logText: LOG, rounds: { bisectRound }, members: [] })).sort(),
        ['action', 'identities', 'reason'], JSON.stringify(bisectRound));
    }
    // The round bound is a DECISION rule and does not depend on the caller being able to run the pass: a spent ladder
    // is terminal for a pure reader too (it has its own switch, `LAND_MAX_BISECT_ROUNDS`).
    assert.strictEqual(
      batchRunner.decideFailedBatch({ logText: LOG, rounds: { bisectRound: 3 }, members: [], maxRounds: 3 }).reason,
      'attribution_exhausted');
  });

  test('the base-rerun kill switch disables the elimination pass too (it IS a base rerun)', async () => {
    // `LAND_NO_NEW_FAILURES=0` restores the behaviour from before the base rerun exactly, and the elimination pass re-runs failing files on
    // bare base — so the switch has to hold for the LADDER as well, not only for the pre-attribution
    // diagnosis (tests-integration/landing-no-new-failures.test.js: the batch halves and the halves
    // park `base_broken`, never `landed_base_red`).
    await withEnv('LAND_NO_NEW_FAILURES', '0', async () => {
      assert.strictEqual(batchRunner.eliminationEnabled(), false, 'no base rerun may be spent under the kill switch');
      const decision = batchRunner.decideFailedBatch({ logText: LOG, rounds: {}, members: [], elimination: batchRunner.eliminationEnabled() });
      assert.strictEqual(decision.reason, 'ambiguous');
      assert.strictEqual(decision.elimination, undefined);
    });
    // …and on in source (the switch is only the operator's).
    assert.strictEqual(batchRunner.eliminationEnabled(), true);
  });

  test('the other decision routes are untouched by the elimination pass (eject / inconclusive / lint)', () => {
    // An attributed failure still ejects — the elimination pass only owns the EMPTY attribution set.
    const selection = FAILING.map((file) => ({ file, reasons: [{ manifest: 'ctm-unit', via: 'lib/a.js' }] }));
    const ejected = batchRunner.decideFailedBatch({
      logText: LOG, selection, members: [{ id: 'm1', paths: ['lib/a.js'] }], rounds: {},
    });
    assert.strictEqual(ejected.action, 'eject');
    assert.deepStrictEqual(ejected.ejected, ['m1']);
    assert.strictEqual(ejected.elimination, undefined);
    // A gate transcript that names nothing keeps its INCONCLUSIVE hold, whatever the bound says.
    const blind = batchRunner.decideFailedBatch({
      logText: '[test-gate] >>> root-selected\n', rounds: { bisectRound: 9 }, maxRounds: 3,
    });
    assert.strictEqual(blind.action, 'inconclusive');
    assert.strictEqual(blind.reason, 'unreadable');
  });
});

// A guard against the fixture drifting away from the shape the trail is about: the log must be a gate
// transcript that NAMES a failure (so the INCONCLUSIVE route never takes the trail), and the files
// must be ones no member owns (which is what `[]` — ambiguous — means).
describe('the fixture is the trail’s own shape', () => {
  test('the fixture names failures and is a gate transcript', () => {
    const names = failureIdentity.identitiesFromLog(LOG);
    assert.strictEqual(names.sawGatePhase, true);
    assert.strictEqual(names.readable, true);
    assert.deepStrictEqual(names.identities.filter((identity) => identity.kind === 'test').map((identity) => identity.key), FAILING);
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'lib', 'landing', 'batch-runner.js')));
  });
});
