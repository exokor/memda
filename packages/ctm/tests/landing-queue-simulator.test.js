'use strict';
// Acceptance:
// the start cap and the requeue-path invariant, driven as a SIMULATOR over the real queue module.
//
// No git, no gate, no runner process: a scratch landing root, jobs written through `queue.enqueue`, and
// the real `takeNextBatch`/`requeueHalf`/... paths. A gate is never spawned, so a round is a few
// milliseconds; what the simulator proves is the invariant — that every path which hands a job back
// from `in_progress` to `queued` either KEEPS an identical `starts.count` (the same tip) or changes the
// tip (`retipQueuedJob`, the one legitimate reset) — and that the loop it bounds terminates.
//
// The damage this bounds: a loaded box could run many rounds on one lint line and
// start a single job many times. Under the worst case is MAX_UNCHANGED_STARTS starts per tip,
// after which the job is finished `failed`/`retry_exhausted` and the existing rewake watcher
// (`lib/landing/rewake-watch.js`, armed at submit, polling for a terminal state) wakes the submitter.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const queue = require('../lib/landing/queue');

const FLAG = 'LAND_MAX_UNCHANGED_STARTS';

const tmpDirs = [];

function mkRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-sim-'));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: best-effort cleanup of a scratch directory this file created */
    }
  }
});

// A queued job, written through the real enqueue path (so the order is the canonical one). Ids are
// zero-padded and increasing, which is arrival order to `sortOrder`.
function seedJob(root, index, { branch = `b${index}`, tip = `tip${index}` } = {}) {
  const id = String(index).padStart(6, '0');
  queue.enqueue(root, {
    id,
    branch,
    tip,
    state: 'queued',
    title: branch,
    priority: 'normal',
    submittedBy: { session: 'simulator', kind: 'simulator' },
    timestamps: { queued: queue.nowIso() },
  });
  return id;
}

function job(root, id) {
  return queue.readJob(root, id);
}

// Every metrics row this job appears in: a state transition (`to`) or a named event (`event`) — the
// start cap reports itself as `starts_capped` rather than as a transition, because the terminal write
// it accompanies is the shared `finishJobLocked` shape every other terminal path uses.
function metricReasons(root, id) {
  const dir = queue.metricsDir(root);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
  } catch (error) {
    /* expected: nothing has been recorded in this scratch root yet */
    return [];
  }
  const rows = [];
  for (const name of names) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let entry = null;
      try {
        entry = JSON.parse(line);
      } catch (error) {
        /* expected: a torn trailing line (another writer mid-append) is not a transition row */
        continue;
      }
      if (entry && entry.jobId === id && (entry.to || entry.event)) rows.push(entry);
    }
  }
  return rows;
}

describe('start cap', () => {
  test('a job whose tip keeps failing a lint ends failed/retry_exhausted after exactly 3 starts', () => {
    const root = mkRoot();
    const bad = seedJob(root, 1, { branch: 'lint-branch' });
    const good1 = seedJob(root, 2);
    const good2 = seedJob(root, 3);
    const targetTip = 'main-tip';
    const landed = [];

    // One round = the runner's own loop: take the head, gate it, act on the verdict. The `bad` job
    // always FAILs its lint (deterministic — a lint never flakes), so every round that takes it hands it
    // straight back (`requeueHalf`, the bisect path) with an unchanged tip. The others land.
    for (let round = 0; round < 20; round += 1) {
      const members = queue.takeNextBatch(root, { targetTip, window: 1 });
      if (!members.length) break;
      const member = members[0];
      if (member.id === bad) {
        queue.requeueHalf(root, [member], { batchId: 'sim-batch', attempt: round + 2, reason: 'bisected' });
        continue;
      }
      queue.finishJob(root, member.id, {
        state: 'landed',
        reason: null,
        timestamps: { ...(member.timestamps || {}), landed: queue.nowIso() },
      });
      landed.push(member.id);
    }

    const capped = job(root, bad);
    assert.strictEqual(capped.state, 'failed', 'the always-failing job is terminal, not looping');
    assert.strictEqual(capped.reason, 'retry_exhausted');
    assert.strictEqual(capped.starts.tip, capped.tip, 'the counter names the tip it counted');
    assert.strictEqual(capped.starts.count, 3, 'exactly MAX_UNCHANGED_STARTS starts, never a fourth');
    assert.deepStrictEqual(landed.sort(), [good1, good2].sort(), 'the other jobs land');
    assert.strictEqual(job(root, good1).state, 'landed');
    assert.strictEqual(job(root, good2).state, 'landed');
    // The wake path is the terminal state itself (`rewake-watch.js`): the job must be out of the queue.
    assert.ok(!queue.readQueue(root).order.includes(bad), 'a capped job is not left in queue.json');
    const transitions = metricReasons(root, bad);
    assert.strictEqual(transitions.filter((row) => row.to === 'in_progress').length, 3, 'three starts, no fourth');
    assert.strictEqual(transitions.filter((row) => row.to === 'queued' && row.reason === 'bisected').length, 3, 'each start is handed back once');
    assert.strictEqual(transitions.filter((row) => row.to === 'failed').length, 1);
    // The terminal row's shape is shared with every other terminal write, so the cap's own row is what
    // names the reason: the metrics stream alone explains why this job stopped being retried.
    assert.deepStrictEqual(
      transitions.filter((row) => row.event === 'starts_capped').map((row) => [row.reason, row.starts, row.max]),
      [['retry_exhausted', 3, 3]],
    );
  });

  test('the cap counts starts of ONE tip: a re-tip restarts it', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    queue.updateJob(root, id, { starts: { tip: 'tip1', count: 3 } });
    // Same tip at the cap → not started.
    assert.deepStrictEqual(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 }), []);
    assert.strictEqual(job(root, id).state, 'failed');

    const other = seedJob(root, 2, { tip: 'old-tip' });
    queue.updateJob(root, other, { starts: { tip: 'old-tip', count: 3 } });
    queue.retipQueuedJob(root, other, { newTip: 'new-tip', title: 'x' });
    assert.deepStrictEqual(job(root, other).starts, { tip: 'new-tip', count: 0 }, 'a new tip is new work');
    const taken = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    assert.strictEqual(taken[0].id, other, 'the re-tipped job is gated under its new tip');
  });

  test('LAND_MAX_UNCHANGED_STARTS=0 disables the cap (the earlier loop)', () => {
    process.env[FLAG] = '0';
    try {
      const root = mkRoot();
      const id = seedJob(root, 1);
      queue.updateJob(root, id, { starts: { tip: 'tip1', count: 99 } });
      const taken = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
      assert.strictEqual(taken.length, 1, 'the job is started however many times it has run before');
      assert.strictEqual(taken[0].starts.count, 100, 'the counter still moves — it just does not cap');
      assert.strictEqual(job(root, id).state, 'in_progress');
    } finally {
      delete process.env[FLAG];
    }
  });

  test('the cap reads a flag value of its own, defaulting to 3', () => {
    const root = mkRoot();
    assert.strictEqual(queue.maxUnchangedStarts(), 3, 'default ON in source');
    process.env[FLAG] = '2';
    try {
      assert.strictEqual(queue.maxUnchangedStarts(), 2);
      const id = seedJob(root, 1);
      queue.updateJob(root, id, { starts: { tip: 'tip1', count: 2 } });
      assert.deepStrictEqual(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 }), []);
      assert.strictEqual(job(root, id).reason, 'retry_exhausted');
    } finally {
      delete process.env[FLAG];
    }
  });
});

describe('invariant: every in_progress → queued path keeps, refunds exactly one, or changes the tip', () => {
  // Each case drives ONE real requeue path and asserts its DISPOSITION of the start it consumed. The
  // invariant: a path that requeues a job for the SAME tip
  // either
  //   * KEEPS the count — the path carries a verdict about this job's own code (requeueHalf/bisect,
  //     attributed_regate, base_broken), or
  //   * REFUNDS exactly one — no verdict about the job was produced (preempt, conflict-skip,
  //     inconclusive, dead-runner reap, target_dirty hold: the gate PASSed and a human's
  //     checkout refused the LANDING), so the start must not be charged to the cap; or
  //   * CHANGES THE TIP (retipQueuedJob), which is new work and the one legitimate reset.
  // A new path that quietly drops or inflates the counter fails here rather than in production, where
  // dropping it is an unbounded loop and inflating it fails a job nobody ever judged.
  function backInQueue(root, id) {
    const fresh = job(root, id);
    assert.strictEqual(fresh.state, 'queued', `${id} is back in the queue`);
    return fresh;
  }

  // KEEPERS — verdict-bearing: the gate (or a base rerun after a gate verdict) judged this tip.
  test('requeueHalf keeps the start — the bisect is the verdict about this member', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    const member = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 })[0];
    assert.strictEqual(member.starts.count, 1);
    queue.requeueHalf(root, [member], { batchId: 'b', attempt: 2, reason: 'bisected' });
    assert.deepStrictEqual(backInQueue(root, id).starts, { tip: 'tip1', count: 1 });
  });

  test('attributed_regate keeps the start — the same verdict, the non-culprit remainder', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    const member = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 })[0];
    queue.requeueHalf(root, [member], { batchId: 'b', attempt: 2, reason: 'attributed_regate', ejectUsed: true });
    assert.deepStrictEqual(backInQueue(root, id).starts, { tip: 'tip1', count: 1 });
  });

  test('requeueBaseBroken keeps the start — a gate verdict plus a base rerun named main as the culprit', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    queue.requeueBaseBroken(root, id, { triage: { base: 'main-tip' } });
    assert.deepStrictEqual(backInQueue(root, id).starts, { tip: 'tip1', count: 1 });
  });

  // REFUNDERS — non-verdict: the job comes back uncharged, so three of these never reach the cap.
  test('requeuePreempted refunds the start — a higher-priority job stopped the gate', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    queue.requeuePreempted(root, id);
    assert.deepStrictEqual(backInQueue(root, id).starts, { tip: 'tip1', count: 0 });
  });

  test('requeueSkipped refunds the start — the train build dropped the member before any gate', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    queue.requeueSkipped(root, id, { conflictPreview: { base: 'main-tip', paths: ['a.js'] } });
    assert.deepStrictEqual(backInQueue(root, id).starts, { tip: 'tip1', count: 0 });
  });

  test('requeueInconclusive (and the holdInconclusive cap that calls it) refunds the start', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    queue.holdInconclusive(root, job(root, id), {}, {}, () => {});
    assert.deepStrictEqual(backInQueue(root, id).starts, { tip: 'tip1', count: 0 });
  });

  test('holdTargetDirty refunds the start — the gate judged the train, only a human’s checkout refused it', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    queue.holdTargetDirty(root, id, { paths: ['src/a.js'], verdict: 'PASS' });
    assert.deepStrictEqual(backInQueue(root, id).starts, { tip: 'tip1', count: 0 });
  });

  test('the dead-runner reap inside takeNextBatch refunds, so reap + re-take is one start', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    // A runner died holding it: the job is `in_progress` on disk, and the next take reaps it and draws
    // it again in the same hold — the reap gives the start back, the take charges one, net one.
    const taken = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    assert.strictEqual(taken.length, 1);
    assert.deepStrictEqual(taken[0].starts, { tip: 'tip1', count: 1 }, 'the reap is not a restart');
  });

  test('a refund never goes below zero and never touches another tip’s record', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    queue.updateJob(root, id, { starts: { tip: 'tip1', count: 0 } });
    queue.requeuePreempted(root, id);
    assert.deepStrictEqual(job(root, id).starts, { tip: 'tip1', count: 0 });

    const other = seedJob(root, 2, { tip: 'old-tip' });
    queue.updateJob(root, other, { starts: { tip: 'stale-tip', count: 3 } });
    queue.requeueSkipped(root, other, {});
    assert.deepStrictEqual(job(root, other).starts, { tip: 'stale-tip', count: 3 }, 'another tip is untouched');
  });

  test('retipQueuedJob is the ONE reset — and it moves the tip it counts', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    queue.updateJob(root, id, { starts: { tip: 'tip1', count: 2 } });
    queue.retipQueuedJob(root, id, { newTip: 'tip2', title: 'x' });
    const fresh = job(root, id);
    assert.strictEqual(fresh.tip, 'tip2');
    assert.deepStrictEqual(fresh.starts, { tip: 'tip2', count: 0 });
  });
});

describe('a non-verdict requeue loop never spends the cap (lead review)', () => {
  test('a job preempted 4 times is still runnable, and then lands', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    const targetTip = 'main-tip';

    // Four preemptions in a row: each one is a take (count+1) immediately refunded, so the job never
    // reaches MAX_UNCHANGED_STARTS and is never failed `retry_exhausted` unjudged.
    for (let round = 0; round < 4; round += 1) {
      const taken = queue.takeNextBatch(root, { targetTip, window: 1 });
      assert.strictEqual(taken.length, 1, `round ${round + 1}: the job is still taken`);
      assert.strictEqual(taken[0].starts.count, 1, 'each take is refunded by the preemption');
      queue.requeuePreempted(root, id);
      const back = job(root, id);
      assert.strictEqual(back.state, 'queued');
      assert.strictEqual(back.preemptions, round + 1, 'the preemption counter still moves');
      assert.deepStrictEqual(back.starts, { tip: 'tip1', count: 0 });
    }
    assert.strictEqual(job(root, id).reason, undefined, 'never failed, never retry_exhausted');

    // …and the next take is a real start that lands normally.
    const final = queue.takeNextBatch(root, { targetTip, window: 1 });
    assert.strictEqual(final.length, 1);
    assert.strictEqual(final[0].starts.count, 1);
    queue.finishJob(root, id, { state: 'landed', reason: null, timestamps: { ...(final[0].timestamps || {}), landed: queue.nowIso() } });
    assert.strictEqual(job(root, id).state, 'landed');
  });

  test('the same loop on requeueSkipped never reaches the cap either', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    for (let round = 0; round < 5; round += 1) {
      const taken = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
      assert.strictEqual(taken.length, 1, `round ${round + 1}: still runnable`);
      queue.requeueSkipped(root, id, {});
    }
    assert.strictEqual(job(root, id).state, 'queued');
    assert.deepStrictEqual(job(root, id).starts, { tip: 'tip1', count: 0 });
  });
});

describe('a capped job never strands the rest of the queue', () => {
  test('the head is skipped and the next runnable job is taken instead', () => {
    const root = mkRoot();
    const capped = seedJob(root, 1);
    const next = seedJob(root, 2);
    queue.updateJob(root, capped, { starts: { tip: 'tip1', count: 3 } });
    const taken = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    assert.strictEqual(taken.length, 1);
    assert.strictEqual(taken[0].id, next, 'a capped head must not empty the take');
    assert.strictEqual(job(root, capped).state, 'failed');
  });
});

describe('the target_dirty hold', () => {
  const FLAG_DIRTY = 'LAND_TARGET_DIRTY_HOLD';

  function take(root, extra = {}) {
    return queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1, ...extra });
  }

  function hold(root, id, extra = {}) {
    return queue.holdTargetDirty(root, id, { paths: ['src/a.js'], verdict: 'PASS', ...extra });
  }

  test('the PASS and the paths git named come back on the job, and the start is refunded', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    const member = take(root)[0];
    assert.strictEqual(member.starts.count, 1, 'the take charged one start');

    const held = hold(root, id, { base: 'base1', tree: 'tree1', train: 'train1', gateLog: 'log1', gate: { verdict: 'PASS' } });
    assert.strictEqual(held.state, 'queued', 'a held job is back in the queue, not terminal');
    assert.deepStrictEqual(held.starts, { tip: 'tip1', count: 0 }, 'the start is refunded — the gate judged this tip');
    assert.strictEqual(held.retryAfterTargetClean, true, 'the runnability predicate reads this');
    assert.strictEqual(held.holdReason, 'target_dirty');
    assert.deepStrictEqual(held.holdPaths, ['src/a.js'], 'exactly the paths a human has to clean');
    assert.ok(Number.isFinite(Date.parse(held.heldSince)), 'the hold is stamped');
    assert.strictEqual(held.reason, null, 'a hold is not a failure');
    assert.strictEqual(held.verdict, 'PASS', 'the PASS the job already earned survives the hold');
    assert.deepStrictEqual([held.base, held.tree, held.train, held.gateLog], ['base1', 'tree1', 'train1', 'log1']);
    assert.deepStrictEqual(held.gate, { verdict: 'PASS' });
    assert.ok(!held.timestamps.started, 'the start it no longer has is not left on the record');
    assert.ok(queue.readQueue(root).order.includes(id), 'the job keeps its place in the queue');
    assert.strictEqual(queue.hasTargetDirtyHold(root), true);
    assert.strictEqual(queue.stateCell(held), 'held (target_dirty: src/a.js)', 'the status cell names what it waits for');

    // One transition row (with the reason that explains it) and ONE event row carrying the paths, so a
    // reader counts holds from the metrics stream alone.
    const rows = metricReasons(root, id);
    assert.deepStrictEqual(
      rows.filter((row) => row.to === 'queued' && row.from === 'in_progress').map((row) => [row.reason, row.gateSeconds]),
      [['target_dirty', null]],
    );
    assert.deepStrictEqual(rows.filter((row) => row.event === 'target_dirty_hold').map((row) => row.paths), [['src/a.js']]);
  });

  test('a held job is skipped while a holdPath is dirty and taken once it is clean — one probe per take', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    take(root);
    hold(root, id);

    // Dirty: the take is EMPTY (so the runner waits, never re-gates) and the probe ran exactly once —
    // the check is per take, never a loop.
    let probes = 0;
    const dirty = () => { probes += 1; return new Set(['src/a.js']); };
    assert.deepStrictEqual(take(root, { targetDirtyPaths: dirty }), []);
    assert.strictEqual(probes, 1);
    assert.strictEqual(job(root, id).state, 'queued', 'the skipped job is untouched');

    // Clean: the very next take draws it, and that take IS the re-attempt the hold waited for.
    const clean = () => { probes += 1; return new Set(['other.txt']); };
    const taken = take(root, { targetDirtyPaths: clean });
    assert.strictEqual(taken.length, 1);
    assert.strictEqual(taken[0].id, id);
    assert.strictEqual(taken[0].retryAfterTargetClean, false, 'the spent hold does not survive its own take');
    assert.strictEqual(taken[0].holdReason, 'target_dirty', 'the evidence of what it waited for stays');
    assert.deepStrictEqual(taken[0].holdPaths, ['src/a.js']);
    assert.deepStrictEqual(taken[0].starts, { tip: 'tip1', count: 1 }, 'the re-attempt is a fresh start');
  });

  test('no held job in the queue means the probe is never called at all', () => {
    const root = mkRoot();
    seedJob(root, 1);
    const probes = [];
    const taken = take(root, { targetDirtyPaths: () => { probes.push(1); return new Set(['src/a.js']); } });
    assert.strictEqual(taken.length, 1, 'an ordinary job is never held back by a dirty checkout');
    assert.deepStrictEqual(probes, [], 'and the take spawns no git probe for it');
  });

  test('an UNKNOWN probe (null: no checkout, or git unanswerable) holds nothing — running is the safe side', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    take(root);
    hold(root, id);
    const taken = take(root, { targetDirtyPaths: () => null });
    assert.strictEqual(taken.length, 1, 'the job is run; its own landing attempt re-names the paths if still dirty');
    assert.strictEqual(taken[0].id, id);
  });

  test('a job is held only by its OWN paths, and hasTargetDirtyHold ignores every other job', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    take(root);
    hold(root, id);
    assert.strictEqual(queue.heldByTargetDirty(job(root, id), new Set(['unrelated.txt'])), false);
    assert.strictEqual(queue.heldByTargetDirty(job(root, id), new Set(['src/a.js'])), true);
    assert.strictEqual(queue.heldByTargetDirty(job(root, id), null), false, 'unknown holds nothing');
    assert.strictEqual(queue.heldByTargetDirty({ retryAfterTargetClean: true }, new Set(['src/a.js'])), false, 'no paths, nothing to wait for');
    queue.finishJob(root, id, { state: 'landed', reason: null });
    assert.strictEqual(queue.hasTargetDirtyHold(root), false, 'a terminal job is not a hold');
  });

  test('the flag defaults ON, and LAND_TARGET_DIRTY_HOLD=0 restores the terminal blocked/target_dirty', () => {
    assert.strictEqual(queue.targetDirtyHoldEnabled(), true, 'default ON in source');
    process.env[FLAG_DIRTY] = '0';
    try {
      assert.strictEqual(queue.targetDirtyHoldEnabled(), false);
      const root = mkRoot();
      const id = seedJob(root, 1);
      take(root);
      assert.strictEqual(hold(root, id), null, 'the hold itself refuses: the caller writes the terminal state');
      assert.strictEqual(job(root, id).state, 'in_progress', 'nothing was moved by the refused hold');

      // `resolveTargetDirty` is the ONE entry point the runner calls: flag off, it is the pre-
      // terminal write, byte for byte — and the job is out of the queue, so no take can see it again.
      const outcome = queue.resolveTargetDirty(root, id, { paths: ['src/a.js'], verdict: 'PASS', gateSeconds: 12 });
      assert.strictEqual(outcome.state, 'blocked');
      assert.strictEqual(outcome.reason, 'target_dirty');
      assert.deepStrictEqual(outcome.paths, ['src/a.js']);
      assert.strictEqual(outcome.verdict, 'PASS');
      assert.strictEqual(outcome.retryAfterTargetClean, undefined, 'no hold marker on the terminal write');
      assert.ok(!queue.readQueue(root).order.includes(id), 'a blocked job is out of queue.json');
      const blocked = metricReasons(root, id).filter((row) => row.to === 'blocked');
      assert.deepStrictEqual(blocked.map((row) => row.gateSeconds), [12], 'the terminal row keeps its gate seconds');
    } finally {
      delete process.env[FLAG_DIRTY];
    }
  });

  test('with the flag ON, resolveTargetDirty holds the job instead of blocking it', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    take(root);
    const outcome = queue.resolveTargetDirty(root, id, { paths: ['src/a.js', 'src/b.js'], verdict: 'PASS', gateSeconds: 12 });
    assert.strictEqual(outcome.state, 'queued');
    assert.deepStrictEqual(outcome.holdPaths, ['src/a.js', 'src/b.js']);
    assert.strictEqual(outcome.starts.count, 0, 'refunded');
    assert.ok(metricReasons(root, id).some((row) => row.event === 'target_dirty_hold'));
  });

  test('holding a job that is already terminal (or gone) is a no-op, never a resurrect', () => {
    const root = mkRoot();
    const id = seedJob(root, 1);
    take(root);
    queue.finishJob(root, id, { state: 'landed', reason: null });
    assert.strictEqual(hold(root, id), null);
    assert.strictEqual(job(root, id).state, 'landed');
    assert.strictEqual(hold(root, '01aaaaaaaaaaaaaa'), null, 'a job that is not there is not created');
  });
});

describe('the counter is per tip, carried on the job record', () => {
  let saved;

  before(() => {
    saved = process.env[FLAG];
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  });

  test('startsForTip reads only a matching tip', () => {
    assert.strictEqual(queue.startsForTip({ tip: 'a', starts: { tip: 'a', count: 2 } }), 2);
    assert.strictEqual(queue.startsForTip({ tip: 'b', starts: { tip: 'a', count: 2 } }), 0);
    assert.strictEqual(queue.startsForTip({ tip: 'a' }), 0);
    assert.strictEqual(queue.startsForTip(null), 0);
    assert.strictEqual(queue.startsForTip({ tip: 'a', starts: { tip: 'a', count: '2' } }), 0);
  });
});
