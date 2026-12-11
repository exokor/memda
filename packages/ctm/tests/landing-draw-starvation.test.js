'use strict';
// The PURE half of the draw-starvation coverage.
// A member the land-first singleton fallback requeued
// never lost its turn to its OWN code: it was pushed back only because the draw's first member kept the
// train. So the very next take must draw it FIRST among same-priority jobs — otherwise it spends a second
// turn behind the same sibling, so the job is taken repeatedly and never lands.
// The hoist lives in the real take (`queue-batches.js#takeNextBatch` → `hoistRequeueFirst`), so these
// cases drive the real `queue.takeNextBatch` over a scratch landing root seeded through the real
// `queue.enqueue` — no runner, no gate, no git.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const queue = require('../lib/landing/queue');
// The cases drive the REAL admission (`merge-first.js#admitTrain`) and the REAL draw (`train-async.js#tick`)
// with only the two git-touching reads stubbed, so they assert the real draw cycle rather than a
// re-statement of it. `batch-runner` is required for its wiring alone: loading it sets `S.queue`/
// `S.submit`, which the shared target-conflict hold
// reads — the same way the runner process sets them at boot.
const batchRunner = require('../lib/landing/batch-runner');
const trainAsync = require('../lib/landing/train-async');
const admissionFacts = require('../lib/landing/admission-facts');
const trainLib = require('../lib/landing/train');
const mergeFirst = require('../lib/landing/merge-first');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkTmp, cleanup, killChildren } = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

function mkRoot() {
  return mkTmp('landing-draw-starvation-');
}

// A queued job written through the real enqueue path. The id is zero-padded and increasing, so arrival
// order (and therefore `sortOrder`'s tiebreak) is the order the cases seed them in.
function seedJob(root, index, extra = {}) {
  const id = String(index).padStart(6, '0');
  queue.enqueue(root, {
    id,
    branch: `b${index}`,
    tip: `tip${index}`,
    state: 'queued',
    title: `b${index}`,
    priority: 'normal',
    submittedBy: { session: 'draw-starvation', kind: 'draw-starvation' },
    timestamps: { queued: queue.nowIso() },
    ...extra,
  });
  return id;
}

const ids = (members) => members.map((member) => member.id);

describe('a singleton-fallback requeue is drawn first on the next take', () => {
  test('the requeued member is drawn before an EARLIER-arriving same-priority sibling', () => {
    const root = mkRoot();
    const a = seedJob(root, 1); // arrived first, lower id — the sibling that kept the train
    const b = seedJob(root, 2); // requeued by the singleton fallback
    // What `singletonFallback` writes: the member's turn was never
    // spent on its own code, so it is owed the front of its class on the next take.
    queue.updateJob(root, b, { requeueFirst: { reason: 'singleton_fallback', at: queue.nowIso() } });

    const drawn = queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 });
    assert.deepStrictEqual(ids(drawn), [b],
      'the requeued member must be drawn first, not the sibling that kept the train');
    assert.strictEqual(drawn[0].requeueFirst, undefined,
      'the take IS the turn the mark bought — the mark must be spent by it');
  });

  test('the mark is one-shot — the following take falls back to arrival order', () => {
    const root = mkRoot();
    const a = seedJob(root, 1);
    const b = seedJob(root, 2);
    queue.updateJob(root, b, { requeueFirst: { reason: 'singleton_fallback', at: queue.nowIso() } });

    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 })), [b]);
    // The take spends the mark; the drawn job is `in_progress` (the take's own doing), and `sortOrder`
    // puts a running job first regardless. Release it back to `queued` — which is what a requeue does —
    // so the next take is decided purely by the (now spent) mark: arrival order, not a second hoist.
    queue.updateJob(root, b, { state: 'queued' });
    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 })), [a],
      'a spent mark must not hoist the job again');
  });

  test('the hoist never crosses a priority class — an urgent sibling still goes first', () => {
    const root = mkRoot();
    const urgent = seedJob(root, 1, { priority: 'urgent' });
    const marked = seedJob(root, 2, { priority: 'normal' });
    queue.updateJob(root, marked, { requeueFirst: { reason: 'singleton_fallback', at: queue.nowIso() } });

    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 })), [urgent],
      'priority classes are unchanged: urgent/high still go first');
  });

  test('the hoist never crosses the publish/lane boundary', () => {
    const root = mkRoot();
    const publish = seedJob(root, 1, { kind: 'sync' });
    const marked = seedJob(root, 2, { priority: 'normal' });
    queue.updateJob(root, marked, { requeueFirst: { reason: 'singleton_fallback', at: queue.nowIso() } });

    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 })), [publish],
      'a queued publish job is still taken before the next lane job');
  });

  test('no mark → the take is byte-for-byte the ordinary order', () => {
    const root = mkRoot();
    const a = seedJob(root, 1);
    const b = seedJob(root, 2);
    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 2 })), [a, b]);
  });
});

// the READ-ONLY half. `bin/land.js` sizes a draw's WINDOW from `queue.peekRunnable` before
// anything is marked `in_progress` (whether the head must land alone, whether a lone job waits for
// company). If the peek and the take disagreed about the head, the drain loop would size the window for a
// job the take would not draw. Both now run the same hoist (`queue-batches.js#hoistRequeueFirst`).
describe('the peek sees the head the take draws', () => {
  test('a singleton-fallback requeue is the peek\'s head among its own class', () => {
    const root = mkRoot();
    const a = seedJob(root, 1);
    const b = seedJob(root, 2);
    queue.updateJob(root, b, { requeueFirst: { reason: 'singleton_fallback', at: queue.nowIso() } });

    assert.deepStrictEqual(queue.peekRunnable(root, { targetTip: 'main-tip' }), [b, a],
      'the peek must see the requeued member first — the window it sizes is the take\'s own');
    // Still read-only: the peek writes nothing, so the mark is intact for the take.
    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: 'main-tip', window: 1 })), [b],
      'the take agrees with the peek about the head');
  });

  test('no mark → the peek is the ordinary arrival order', () => {
    const root = mkRoot();
    const a = seedJob(root, 1);
    const b = seedJob(root, 2);
    assert.deepStrictEqual(queue.peekRunnable(root, { targetTip: 'main-tip' }), [a, b]);
  });

  test('the peek never crosses a priority class either', () => {
    const root = mkRoot();
    const urgent = seedJob(root, 1, { priority: 'urgent' });
    const marked = seedJob(root, 2);
    queue.updateJob(root, marked, { requeueFirst: { reason: 'singleton_fallback', at: queue.nowIso() } });
    assert.deepStrictEqual(queue.peekRunnable(root, { targetTip: 'main-tip' }), [urgent, marked],
      'the hoist is class-preserving in the peek exactly as in the take');
  });
});

// a member is gated only when ITS OWN admission said so -----------------------------------
// The starvation case: two members are drawn together, the BATCH train build cannot
// take the second one, and the code must not read that as the second member's OWN conflict
// (`toGateFirst(entry.job, 'conflict')`) — a verdict its admission never reached. If it did, the member
// would ride the draw's gate-first path, where the land-first singleton fallback requeues it
// (`singleton_fallback`) behind the sibling that kept the train, and it is taken again and again without
// ever landing.
describe('a member is gated only when its OWN admission said so', () => {
  // Facts that say "clean onto the target" for whoever is asked — the member's OWN admission.
  const cleanFacts = ({ job }) => ({
    ok: true, base: 'base-0', tree: `tree-${job.id}`, train: `train-${job.id}`, checked: 1, proof: null, proven: false,
  });

  test('a member the BATCH build could not take is not given a sibling\'s `conflict` verdict', async () => {
    const root = mkRoot();
    const a = seedJob(root, 51);
    const b = seedJob(root, 52);
    // ONE take for both, the way the drain loop draws a batch: two members `in_progress` in one train.
    assert.deepStrictEqual(ids(queue.takeNextBatch(root, { targetTip: null, window: 2 })), [a, b]);
    const realFacts = admissionFacts.admissionFacts;
    const realBuild = trainLib.buildBatchTrain;
    admissionFacts.admissionFacts = cleanFacts;
    // The batched build takes A only: `skippedAdmissible` is B, and B's own facts above were clean.
    trainLib.buildBatchTrain = () => ({
      kind: 'train', base: 'base-0', train: 'a'.repeat(40), tree: 'tree-0',
      members: [{ id: a }], chain: ['c'.repeat(40)],
    });
    let out;
    try {
      out = await mergeFirst.admitTrain({
        ctx: { root, common: root },
        members: [{ id: a, branch: `b${a}`, tip: `${a}-tip` }, { id: b, branch: `b${b}`, tip: `${b}-tip` }],
        token: 'draw-starvation', workdir: root, config: { target: 'main' }, signal: null,
        deps: { progress: () => {} }, scan: true,
      });
    } finally {
      admissionFacts.admissionFacts = realFacts;
      trainLib.buildBatchTrain = realBuild;
    }

    assert.strictEqual(out.retry, true,
      'the draw must be handed back to `admitMembers` to be admitted one member at a time');
    assert.deepStrictEqual(ids(out.rest), [],
      'a member whose OWN admission was clean must not ride the sibling\'s gate-first draw');
    assert.deepStrictEqual(out.settled, [], 'the retry settles nobody: the re-draw decides');
    const bVerdicts = metricsRows(root)
      .filter((row) => row.jobId === b && row.verdict === 'GATE_FIRST')
      .map((row) => row.reason);
    assert.deepStrictEqual(bVerdicts, [],
      `B\'s admission never said conflict, so no GATE_FIRST row may name it: ${JSON.stringify(bVerdicts)}`);
  });

  test('a member the draw did not JUDGE is reported parked, so the draw loop re-draws it alone', async () => {
    const root = mkRoot();
    // Still `queued`: no take marked it `in_progress`, so this call has no verdict to give it.
    const id = seedJob(root, 56);
    const out = await mergeFirst.admitTrain({
      ctx: { root, common: root },
      members: [{ id, branch: `b${id}`, tip: `${id}-tip` }],
      token: 'draw-starvation', workdir: root, config: { target: 'main' }, signal: null,
      deps: { progress: () => {} }, scan: false,
    });

    assert.deepStrictEqual(out.parked, [id],
      'an unjudged member carries no verdict of its own — it is PARKED, not gated as a casualty');
    assert.deepStrictEqual(metricsRows(root).filter((row) => row.jobId === id && row.verdict === 'GATE_FIRST'), [],
      'and no gate-first verdict is recorded for it');
  });
});

// a member's OWN target conflict is HELD in the same tick ---------------------------------
// A job drawn ALONE whose own admission row said GATE_FIRST/`conflict`
// against the TARGET would otherwise be requeued `verifier_owed`. The gate-first path has a
// hold for exactly this conflict, but `train-async.js#tick` refuses the whole `rest`
// `verifier_owed` BEFORE gate-first runs — so a conflicting member is never held and can cycle
// indefinitely. The fix settles it during admission, reusing that hold.
const TARGET_TIP = 'e'.repeat(40);

function metricsRows(root) {
  const dir = queue.metricsDir(root);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      out.push(JSON.parse(line));
    }
  }
  return out;
}

const reasonsFor = (root, reason) => metricsRows(root)
  .filter((row) => row.from !== undefined && row.to !== undefined && row.reason === reason);

// A job in the state a runner's own take leaves it (`in_progress`), reached through the real take.
function takeOne(root, index, extra = {}) {
  const id = seedJob(root, index, extra);
  const drawn = queue.takeNextBatch(root, { targetTip: null, window: 1 });
  assert.deepStrictEqual(ids(drawn), [id], 'the fixture must be the job the take drew');
  return id;
}

// The condition: a verifier run is in flight, so `tick` refuses to start
// gate-first and requeues its `rest` `verifier_owed`. The claim names THIS process, so it is live.
function liveVerifierClaim(root) {
  fs.writeFileSync(path.join(root, 'verifier-claim.json'), JSON.stringify({
    contract: 1, pid: process.pid, token: 'draw-starvation', trainId: 'verify-live', at: queue.nowIso(),
  }));
}

// Drive the REAL `admitTrain` with the two git-touching reads stubbed: `admissionFacts` (what the
// member's own merge onto the target found) and the target-tip resolution the hold records.
async function admitConflicting(root, id, { paths = ['count.txt'], config = { target: 'main' }, progress = null, revParse = null } = {}) {
  const realFacts = admissionFacts.admissionFacts;
  const git = require('../lib/landing/git');
  const realRevParse = git.revParseOrNull;
  admissionFacts.admissionFacts = () => ({ ok: false, reason: 'conflict', paths });
  git.revParseOrNull = revParse || (() => TARGET_TIP);
  try {
    return await mergeFirst.admitTrain({
      ctx: { root, common: root },
      members: [{ id, branch: `b${id}`, tip: `${id}-tip` }],
      token: 'draw-starvation',
      workdir: root,
      config,
      signal: null,
      deps: { progress: progress ? (line) => progress.push(line) : () => {} },
      scan: false,
    });
  } finally {
    admissionFacts.admissionFacts = realFacts;
    git.revParseOrNull = realRevParse;
  }
}

describe('a member\'s OWN target conflict is held in the same tick, never requeued', () => {
  test('the member is HELD with the skip path\'s own record, and never reaches `rest`', async () => {
    const root = mkRoot();
    const id = takeOne(root, 11);
    // The condition under test: the verifier is owed, so anything in `rest` would be requeued before a gate runs.
    liveVerifierClaim(root);

    const out = await admitConflicting(root, id);

    assert.deepStrictEqual(out.held, [id], 'the member\'s own conflict must be reported held');
    assert.deepStrictEqual(ids(out.rest), [], 'a held member must NOT be handed to the gate-first path');
    const job = queue.readJob(root, id);
    assert.strictEqual(job.state, 'queued', 'held, never killed — the job keeps its place in the queue');
    assert.strictEqual(job.hold.reason, 'conflict');
    assert.deepStrictEqual(job.hold.paths, ['count.txt'], 'the hold names the conflicting paths');
    assert.strictEqual(job.hold.by, 'train_build', 'the same `by` the train-build skip writes');
    assert.strictEqual(job.hold.base, TARGET_TIP, 'the target tip the conflict was found against');
    assert.deepStrictEqual(queue.peekRunnable(root, { targetTip: null }), [], 'a held member is not runnable');
  });

  test('the hold, its transition row and the start refund are the skip path\'s own', async () => {
    // The SAME conflict, settled by the gate-first skip path, is the reference must not invent a
    // second hold shape. Both are driven here so the two records are compared directly.
    const viaSkip = mkRoot();
    const skipId = takeOne(viaSkip, 21);
    batchRunner.configure({ targetConflicts: () => ['count.txt'], progress: () => {} });
    try {
      const outcome = batchRunner.settleTrainSkip(
        { root: viaSkip },
        { id: skipId, branch: `b${skipId}`, tip: `${skipId}-tip`, kind: 'lane' },
        { paths: ['count.txt'], head: 'c'.repeat(40), workdir: '/repo', config: { target: 'main' }, targetTip: TARGET_TIP },
      );
      assert.strictEqual(outcome.held, true, 'the reference path must hold');
    } finally {
      batchRunner.configure({ targetConflicts: undefined });
    }

    const viaAdmission = mkRoot();
    const admitId = takeOne(viaAdmission, 22);
    liveVerifierClaim(viaAdmission);
    const out = await admitConflicting(viaAdmission, admitId);

    assert.deepStrictEqual(out.held, [admitId]);
    const skipHold = queue.readJob(viaSkip, skipId).hold;
    const admitHold = queue.readJob(viaAdmission, admitId).hold;
    assert.deepStrictEqual(
      { reason: admitHold.reason, paths: admitHold.paths, base: admitHold.base, by: admitHold.by },
      { reason: skipHold.reason, paths: skipHold.paths, base: skipHold.base, by: skipHold.by },
      'the admission hold must be byte-for-byte the skip path\'s record',
    );
    // The skip path's own transition row, and the start refund it carries: no gate ran, so the take's
    // start comes back (`requeueSkipped`). Both roots must agree on the reason word and the refund.
    for (const [rootOf, jobId] of [[viaSkip, skipId], [viaAdmission, admitId]]) {
      const rows = reasonsFor(rootOf, 'train_skip_target_conflict');
      assert.strictEqual(rows.length, 1, `one row per member: ${JSON.stringify(metricsRows(rootOf))}`);
      assert.strictEqual(rows[0].from, 'in_progress', 'the take had marked it — the row is a real transition');
      assert.strictEqual(rows[0].to, 'queued');
      // `requeueSkipped` refunds the start the take consumed: no gate judged this member, so its turn
      // is not spent (the count goes back to the tip's previous value).
      assert.strictEqual(queue.readJob(rootOf, jobId).starts.count, 0, 'the start is refunded, not spent');
    }
    assert.deepStrictEqual(reasonsFor(viaAdmission, 'verifier_owed'), [],
      'a held member is never requeued `verifier_owed`');
  });

  test('a SYNC member\'s target conflict is terminal `blocked` — never the requeue-and-hold loop', async () => {
    // (d): a `kind: 'sync'` publish job has no submitter to act on a hold, and `holdJobLocked` refuses
    // to write one at all. Requeued without a hold it stays runnable
    // and non-terminal, so `land sync` waits WAIT_TIMEOUT_MS (4 h, lib/landing/sync-cli.js:65) on a job
    // that never becomes resolvable. The conflict must therefore settle it terminally, exactly as the
    // singleton verdict (`#conflictVerdict`) and the train-build skip (`buildBatchTrain`'s `onSkip`) do.
    const root = mkRoot();
    const id = takeOne(root, 41, { kind: 'sync' });
    liveVerifierClaim(root);

    const out = await admitConflicting(root, id);

    const job = queue.readJob(root, id);
    assert.strictEqual(job.state, 'blocked', 'a sync publish job has no submitter to act on a hold');
    assert.strictEqual(job.reason, 'conflict');
    assert.deepStrictEqual(job.conflictPaths, ['count.txt'], 'the blocking record names the conflicting paths');
    assert.strictEqual(job.hold, undefined, 'a sync job is never held — the refused hold is what made the loop quiet');
    assert.deepStrictEqual(ids(out.rest), [], 'a settled sync member must not ride the gate-first draw');
    // The loop's own fingerprint: the requeue row `holdTargetConflict` writes around its (refused) hold.
    assert.deepStrictEqual(reasonsFor(root, 'train_skip_target_conflict'), [],
      'a sync member must never be requeued `train_skip_target_conflict`');
    // …and no transition back to `queued` at all (`from: null` is the enqueue row and is expected).
    assert.deepStrictEqual(
      metricsRows(root).filter((row) => row.jobId === id && row.from === 'in_progress' && row.to === 'queued'),
      [],
      'nothing may put the sync job back on the queue',
    );
  });

  test('with a verifier in flight the draw never requeues a HELD member `verifier_owed` — a member that does reach `rest` still is', async () => {
    // The control makes the claim real: the refusal fires for a draw whose `rest` is non-empty.
    const control = mkRoot();
    const controlId = takeOne(control, 31);
    liveVerifierClaim(control);
    const refused = await trainAsync.tick(
      { root: control },
      [{ id: controlId, branch: `b${controlId}`, tip: `${controlId}-tip` }],
      'draw-starvation',
      {},
      { admitInline: async () => ({ settled: [], rest: [{ id: controlId }] }), progress: () => {} },
    );
    assert.strictEqual(refused.reason, 'verifier_owed', 'the live claim must make the refusal fire');
    assert.strictEqual(reasonsFor(control, 'verifier_owed').length, 1, 'the control is requeued `verifier_owed`');

    // the same tick, the same live claim — but the member's own admission held it, so `rest` is
    // empty and the refusal has nothing to requeue.
    const held = mkRoot();
    const heldId = takeOne(held, 32);
    liveVerifierClaim(held);
    const outcome = await trainAsync.tick(
      { root: held },
      [{ id: heldId, branch: `b${heldId}`, tip: `${heldId}-tip` }],
      'draw-starvation',
      {},
      { admitInline: async () => admitConflicting(held, heldId), progress: () => {} },
    );
    assert.strictEqual(outcome.started, false);
    assert.strictEqual(outcome.reason, undefined, 'nothing is owed a verifier: the member never entered `rest`');
    assert.deepStrictEqual(reasonsFor(held, 'verifier_owed'), [], 'never requeued `verifier_owed`');
    assert.strictEqual(queue.readJob(held, heldId).hold.reason, 'conflict', 'held in the same tick');
  });

  test('a hold that cannot be reached keeps the gate-first path and reports why (failure path)', async () => {
    // The hold is the shared gate-first rule, reached through a lazy require and a git read. If either
    // fails, the wrapper must NOT swallow the member: it reports the reason and returns `false`, and the
    // caller keeps today's gate-first path — a slower settle, never a silently lost verdict.
    const root = mkRoot();
    const id = takeOne(root, 46);
    liveVerifierClaim(root);
    const progress = [];
    const out = await admitConflicting(root, id, {
      progress,
      revParse: () => { throw new Error('git exploded'); },
    });
    assert.deepStrictEqual(out.held, [], 'nothing was held');
    assert.deepStrictEqual(ids(out.rest), [id], 'the member keeps the gate-first path');
    assert.strictEqual(queue.readJob(root, id).hold, undefined, 'and no hold record is written');
    assert.ok(progress.some((line) => line.includes('target-conflict hold skipped (git exploded)')),
      `the skip must be reported, not silent: ${JSON.stringify(progress)}`);
  });

  test('a conflict confined to regenerated paths keeps today\'s gate-first behaviour', async () => {
    // The hold is the shared rule, so it must decline what `settleTrainSkip` declines: a conflict the
    // builder regenerates (`landing.regenerate`) is not the submitter's — the member goes to gate-first.
    const root = mkRoot();
    const id = takeOne(root, 41);
    liveVerifierClaim(root);
    const out = await admitConflicting(root, id, {
      paths: ['gen.txt'],
      config: { target: 'main', regenerate: [{ paths: ['gen.txt'] }] },
    });
    assert.deepStrictEqual(out.held, [], 'a regenerated path is not a hold');
    assert.deepStrictEqual(ids(out.rest), [id], 'it keeps the gate-first path');
    assert.strictEqual(queue.readJob(root, id).hold, undefined, 'no hold is written');

    // And a conflict that names no path at all cannot be held either — the same decline.
    const bare = mkRoot();
    const bareId = takeOne(bare, 42);
    liveVerifierClaim(bare);
    const bareOut = await admitConflicting(bare, bareId, { paths: [] });
    assert.deepStrictEqual(bareOut.held, []);
    assert.deepStrictEqual(ids(bareOut.rest), [bareId]);
  });
});
