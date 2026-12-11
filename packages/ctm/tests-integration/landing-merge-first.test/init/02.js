'use strict';
const S = require('../state');
const plintLauncher = require('../parts/01-lint-launcher');
const assert = require('node:assert');
const fs = require('fs');



S.describe('the tree-keyed lint cache', () => {
  S.test('two consecutive admissions: the second one’s base check is a cache hit, not a second lint process', async () => {
    // `fail-base` makes EVERY run red, which is the only way the base check runs at all — and the
    // base of the second admission IS the merged tree of the first.
    const world = plintLauncher.mkMergeWorld();
    world.lintMode('fail-base');
    const a = S.branchWith(world.repo, 'b1', 'count.txt', 'one\n');
    S.recordProofFor(world, a, `${a}^`);
    const b = S.branchWith(world.repo, 'b2', 'two.txt', 'two\n');
    S.recordProofFor(world, b, `${b}^`);
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');

    // Two runner starts, one queued member each: two ADMISSIONS, the second one on top of the first.
    const jobA = S.seedJob(world, { branch: 'b1', tip: a, atMs: Date.now() - 60000 }).id;
    const runA = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await runA.done).code, 0, runA.sink.err);
    const jobB = S.seedJob(world, { branch: 'b2', tip: b, atMs: Date.now() - 30000 }).id;
    const runB = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await runB.done).code, 0, runB.sink.err);

    const first = S.jobById(world, jobA);
    const second = S.jobById(world, jobB);
    assert.strictEqual(first.state, 'landed', JSON.stringify(first));
    assert.strictEqual(first.admission, 'merge_first');
    assert.strictEqual(second.state, 'landed', JSON.stringify(second));
    assert.strictEqual(second.admission, 'merge_first');
    assert.strictEqual(second.base, first.train, 'the second admission’s base is the first one’s merged tree');

    // The evidence is the lint launcher's OWN invocation log: tree A (merged), A's base, tree B (merged).
    // Without the cache the fourth line — B's base check — would be there too, and it is the SAME TREE
    // the first admission linted.
    const lints = plintLauncher.lintRows(world);
    assert.deepStrictEqual(lints.map((row) => row.merged), ['true', 'false', 'true'], JSON.stringify(lints));
    assert.strictEqual(lints.filter((row) => row.merged === 'false').length, 1, 'only the first admission paid for a base check');
    assert.strictEqual(lints[1].base, first.base, 'the base check ran on the first admission’s base');
    assert.strictEqual(lints[2].base, second.train, 'the merged run linted the second train');
  });
});

S.describe('one train, one lint pass, one CAS', () => {
  S.test('three provable members are ADMITTED as ONE train: one lint pass over one merged tree, one CAS', async () => {
    const world = plintLauncher.mkMergeWorld({ batch: { max: 8, waitSeconds: 0 } });
    S.seedWindow(world, 8);
    for (let index = 1; index <= 3; index += 1) {
      const tip = S.branchWith(world.repo, `b${index}`, `m${index}.txt`, `${index}\n`);
      S.recordProofFor(world, tip, `${tip}^`);
      S.seedJob(world, { branch: `b${index}`, tip, atMs: Date.now() - 60000 + index });
    }
    // The target moves AFTER the proofs, so every member is a MERGE onto a tip its own commit gate never
    // saw — the case admission exists for.
    const base = S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');

    const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    const all = await S.waitAllTerminal(world);
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);

    assert.strictEqual(all.length, 3, 'every member reached a terminal state');
    for (const job of all) {
      assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
      assert.strictEqual(job.admission, 'merge_first', job.id);
      assert.strictEqual(job.base, base, 'every member was merged onto the same base');
    }
    // ONE CAS: the three members share ONE train commit, and main is exactly it.
    assert.strictEqual(new Set(all.map((job) => job.train)).size, 1, 'one train for the whole draw');
    const [train] = all.map((job) => job.train);
    assert.strictEqual(plintLauncher.targetTip(world), train, 'the target is the train the admission built');
    // …and that train is the members’ own cumulative merge chain, not three separate landings.
    const chain = S.runOk(world.repo, ['rev-list', '--first-parent', '--reverse', `${base}..${train}`]).trim().split('\n');
    assert.strictEqual(chain.length, 3, `three cumulative merges in one train: ${chain.join(' ')}`);
    for (const job of all) assert.deepStrictEqual(plintLauncher.jobGateRows(world, job.id), [], 'the admission ran no gate');

    // ONE lint pass over that one merged tree.
    const lints = plintLauncher.lintRows(world);
    assert.strictEqual(lints.length, 1, JSON.stringify(lints));
    assert.strictEqual(lints[0].merged, 'true');
    assert.strictEqual(lints[0].base, train, 'linted the train commit itself');
    assert.match(lints[0].cwd, /\/land-admit-train-/, 'the run is named for the train, not for one member');
    const rows = plintLauncher.metricRows(world, 'admission');
    assert.strictEqual(rows.length, 3, 'one admission row per member');
    for (const row of rows) assert.strictEqual(row.verdict, 'ADMITTED', JSON.stringify(row));
  });
});

S.describe('a new lint identity is attributed to the member that introduced it', () => {
  S.test('the middle member is EJECTED, the first lands, and the third is admitted on the next iteration', async () => {
    const world = plintLauncher.mkMergeWorld({ batch: { max: 8, waitSeconds: 0 } });
    S.seedWindow(world, 8);
    world.lintMode('marker'); // the launcher FAILs iff the tree it lints carries lint/broken.marker
    const t1 = S.makeBranch(world.repo, 'b1', { 'm1.txt': '1\n' }, 'b1: member 1');
    S.recordProofFor(world, t1, `${t1}^`);
    const t2 = S.makeBranch(world.repo, 'b2', {
      'm2.txt': '2\n',
      [`${S.CTM_DIR}/lint/broken.marker`]: 'member 2 introduced me\n',
    }, 'b2: member 2');
    S.recordProofFor(world, t2, `${t2}^`);
    const t3 = S.makeBranch(world.repo, 'b3', { 'm3.txt': '3\n' }, 'b3: member 3');
    S.recordProofFor(world, t3, `${t3}^`);
    const j1 = S.seedJob(world, { branch: 'b1', tip: t1, atMs: Date.now() - 60000 }).id;
    const j2 = S.seedJob(world, { branch: 'b2', tip: t2, atMs: Date.now() - 59000 }).id;
    const j3 = S.seedJob(world, { branch: 'b3', tip: t3, atMs: Date.now() - 58000 }).id;
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');

    // `run` without `--once`: the third member is requeued by the split and taken on the NEXT iteration,
    // which is the half a `--once` pass could not show.
    const runner = S.startLand(world, world.repo, ['run'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    const all = await S.waitAllTerminal(world);
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);
    assert.strictEqual(all.length, 3, 'all three members reached a terminal state');

    // The culprit: HELD in place with the identity the merged tree
    // added, the command to re-run it, and the train's log (which carries the violation line).
    const blamed = S.jobById(world, j2);
    assert.deepStrictEqual([blamed.state, blamed.hold.reason, blamed.hold.by, blamed.verdict], ['queued', 'gate_failed', 'attribution', null], JSON.stringify(blamed));
    assert.deepStrictEqual([blamed.attributed.failingFiles, blamed.hold.failing], [[S.LINT_CMD], [S.LINT_CMD]]);
    assert.match(blamed.attributed.wake, /\(phase ctm-lint\)[\s\S]*Re-run it: cd \S+ && /);
    assert.match(fs.readFileSync(blamed.hold.log, 'utf8'), /member 2 introduced me/);

    // The members around it are untouched: the one BEFORE it lands (its tree is the prefix the scan
    // cleared), the one AFTER it goes back on the queue and is admitted next iteration onto that landing.
    const first = S.jobById(world, j1);
    const third = S.jobById(world, j3);
    assert.strictEqual(first.state, 'landed', JSON.stringify(first));
    assert.strictEqual(first.admission, 'merge_first');
    assert.strictEqual(third.state, 'landed', JSON.stringify(third));
    assert.strictEqual(third.admission, 'merge_first');
    assert.strictEqual(third.base, first.train, 'the third member was merged onto the first one’s train');
    assert.strictEqual(S.runOk(world.repo, ['show', 'main:m1.txt']), '1\n');
    assert.strictEqual(S.runOk(world.repo, ['show', 'main:m3.txt']), '3\n');
    assert.strictEqual(S.runOk(world.repo, ['ls-tree', '--name-only', 'main', '--', 'm2.txt']), '', 'the culprit’s file never landed');
    const requeued = plintLauncher.requeueRows(world, j3);
    assert.strictEqual(requeued.length, 1, JSON.stringify(requeued));
    assert.strictEqual(requeued[0].reason, 'culprit_ejected');
  });
});

S.describe('a lint that does not finish judges nobody', () => {
  S.test('a lint command that times out requeues the member as `lint_inconclusive`, and never ejects it', async () => {
    // A bound short enough to wait for, and a launcher that never returns.
    /* timing-keep: the bound under test: the fixture lint never returns at all */
    const world = plintLauncher.mkMergeWorld({ lintTimeoutMs: 1500 });
    world.lintMode('timeout');
    const tip = S.branchWith(world.repo, 'b1', 'count.txt', 'one\n');
    S.recordProofFor(world, tip, `${tip}^`);
    S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
    const job = S.seedJob(world, { branch: 'b1', tip, atMs: Date.now() - 60000 }).id;

    const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
    assert.strictEqual((await runner.done).code, 0, runner.sink.err);

    // It RAN (the launcher logged its invocation) and it was killed — that is the whole point: the host
    // said nothing, so the member is not blamed for it.
    assert.strictEqual(plintLauncher.lintRows(world).length, 1, JSON.stringify(plintLauncher.lintRows(world)));
    const record = S.jobById(world, job);
    assert.strictEqual(record.state, 'queued', JSON.stringify(record));
    assert.strictEqual(record.verdict, null, 'no verdict was reached'); assert.strictEqual(record.lintInconclusive, 1, 'the retry bound counts it');
    assert.ok(!record.attributed, `nothing was attributed: ${JSON.stringify(record.attributed)}`);
    const rows = plintLauncher.requeueRows(world, job);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].reason, 'lint_inconclusive');
    assert.strictEqual(rows[0].from, 'in_progress');
    assert.deepStrictEqual(plintLauncher.metricRows(world, 'admission'), [], 'an inconclusive run is not an admission verdict');
  });
});
// PROVEN FIRST: every provable job is admitted before a gate-first train forms, and that train holds unproven jobs only.
S.admittedInOrder = (sink) => [...sink.err.matchAll(/job (\S+): merge_first ADMITTED/g)].map((m) => m[1]);
S.gatedInOrder = (sink) => [...sink.err.matchAll(/job (\S+): gate /g)].map((m) => m[1]).filter((id) => !id.startsWith('verify-'));
S.selectionRows = (world) => S.metricLines(world).filter((row) => row.event === 'batch-selection');
// The gate rows charged to a BATCH rather than to one job: a singleton train's gate carries the member's own id, so an id here is not a member's.
// The SYNTHETIC runs are excluded too — the ONE verifier's (`verify-<target>-<tip12>`)
// and the admission's own combination pass (`admit-tests-<train>`, `admitTestRows`), which is charged to
// no member and to no batch either. A row that survives the filter is a gate for a job or for a batch.
S.batchGateRows = (world, jobIds) => plintLauncher.gateRows(world)
  .filter((row) => !jobIds.includes(row.job) && !row.job.startsWith('verify-') && !row.job.startsWith('admit-tests-'));
S.noBatchNames = (world, ids) => plintLauncher.metricRows(world, 'batch').every((row) => !ids.some((id) => (row.members || []).includes(id)));

S.test('with a window of 2, [U, P1, P2, P3] still admits ALL THREE first, and gates U alone', async () => {
  // The window is the target's `batch.max` (2): today's take draws at most [U, P1] and gates P1 WITH U. The
  // target moves after the proofs, so each provable member is a MERGE onto a tip its own commit gate never
  // saw (a fast-path-eligible member, never a merge, is the exception). U arrives FIRST.
  const world = plintLauncher.mkMergeWorld({ batch: { max: 2, waitSeconds: 0 } });
  S.seedWindow(world, 1);
  const jobs = ['p1', 'p2', 'p3'].map((lane, index) => {
    const tip = S.branchWith(world.repo, lane, `${lane}.txt`, `${lane}\n`);
    S.recordProofFor(world, tip, `${tip}^`);
    return S.seedJob(world, { branch: lane, tip, atMs: Date.now() - 59000 + index * 1000 });
  });
  const u = S.branchWith(world.repo, 'u', 'u.txt', 'u\n');
  S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
  const unproven = S.seedJob(world, { branch: 'u', tip: u, atMs: Date.now() - 60000 });
  const drawn = jobs.map((job) => job.id);
  // `run` without `--once`: a `--once` pass stops after ONE train, and this is the take's SECOND draw.
  const runner = S.startLand(world, world.repo, ['run'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
  assert.strictEqual((await S.waitAllTerminal(world)).length, 4, 'every job reached a terminal state');
  await S.waitUntil(() => S.gatedInOrder(runner.sink).length === 1, 30000, 'the gate-first train to start');
  await S.waitUntil(() => S.admittedInOrder(runner.sink).length === 3, 30000, 'all three admissions');
  for (const id of drawn) {
    const job = S.jobById(world, id);
    assert.strictEqual(job.state, 'landed', `${id}: ${JSON.stringify(job)}`);
    assert.strictEqual(job.admission, 'merge_first', id);
    assert.deepStrictEqual(plintLauncher.jobGateRows(world, id), [], `${id}: the admission ran no gate`);
  }
  const gated = S.jobById(world, unproven.id);
  assert.strictEqual(gated.state, 'landed', JSON.stringify(gated));
  assert.strictEqual(gated.admission, undefined, 'nothing was admitted for the unproven member: the gate decided');
  assert.strictEqual(plintLauncher.jobGateRows(world, unproven.id).length, 1, 'exactly one gate, charged to the unproven member');
  // The gate-first batch is {U} only, and every admission precedes that gate process.
  assert.deepStrictEqual(S.batchGateRows(world, [unproven.id]), [], 'no batch gate ran: the gate-first train is {U}');
  assert.ok(S.noBatchNames(world, drawn), JSON.stringify(plintLauncher.metricRows(world, 'batch')));
  assert.deepStrictEqual(S.admittedInOrder(runner.sink).sort(), [...drawn].sort(), runner.sink.err);
  assert.deepStrictEqual(S.gatedInOrder(runner.sink), [unproven.id], runner.sink.err);
  assert.ok(runner.sink.err.indexOf(`job ${drawn[2]}: merge_first ADMITTED`) < runner.sink.err.indexOf(`job ${unproven.id}: gate `),
    `the admissions precede the gate: ${runner.sink.err}`);
  // The take's own evidence: the draw was the provable THREE, bounded by its own size, not by the window.
  const [selection] = S.selectionRows(world);
  assert.deepStrictEqual(selection.selected, drawn, JSON.stringify(selection));
  assert.strictEqual(selection.capacity, 3, 'the draw was bounded by its own size, not by the window of 2');
});

S.test('a proved, unmoved tip queued behind an unproven job is never in a gate-first batch', async () => {
  const { world, unproven, proved } = plintLauncher.pairWorld();
  const runner = S.startLand(world, world.repo, ['run'], { LAND_TARGET_DIRTY_POLL_MS: '100' });
  assert.strictEqual((await S.waitAllTerminal(world)).length, 2, 'both jobs reached a terminal state');
  await S.waitUntil(() => runner.sink.err.includes(`job ${proved.id}: verdict PROVEN`), 30000, 'the proved member’s fast path');
  await S.waitUntil(() => S.gatedInOrder(runner.sink).length === 1, 30000, 'the unproven member’s gate');
  // The proved member takes the fast path and NOT an admission — its route is a proof lookup and one CAS (
  // a deliberate choice; admitting it would buy the train's lint pass). The unproven one is gated alone, and no
  // gate-first batch names the proved member: it settles BEFORE the unproven one is gated.
  assert.strictEqual(S.jobById(world, proved.id).verdict, 'PROVEN', 'the fast path decided, not a gate');
  assert.strictEqual(S.jobById(world, proved.id).admission, undefined, 'the fast path is not an admission');
  assert.strictEqual(S.jobById(world, unproven.id).state, 'landed');
  assert.deepStrictEqual(plintLauncher.jobGateRows(world, proved.id), [], 'no gate was charged to the proved member');
  assert.strictEqual(plintLauncher.jobGateRows(world, unproven.id).length, 1, 'exactly one gate, for the unproven member');
  assert.deepStrictEqual(S.batchGateRows(world, [unproven.id]), [], 'no batch gate ran at all');
  assert.ok(S.noBatchNames(world, [proved.id]), JSON.stringify(plintLauncher.metricRows(world, 'batch')));
  assert.ok(runner.sink.err.indexOf(`job ${proved.id}: verdict PROVEN`) < runner.sink.err.indexOf(`job ${unproven.id}: gate `),
    `the proved member lands before the unproven one is gated: ${runner.sink.err}`);
  assert.deepStrictEqual(S.selectionRows(world)[0].selected, [proved.id], 'its own take drew it alone');
});

S.test('LAND_PROVEN_FIRST=0 gates U and the proved tip as ONE batch, exactly as before', async () => {
  const { world, unproven, proved } = plintLauncher.pairWorld();
  const runner = S.startLand(world, world.repo, ['run', '--once'], { LAND_TARGET_DIRTY_POLL_MS: '100', LAND_PROVEN_FIRST: '0' });
  assert.strictEqual((await S.waitAllTerminal(world)).length, 2, 'both jobs reached a terminal state');
  assert.strictEqual((await runner.done).code, 0, runner.sink.err);
  // Today's take: the window draws the unproven HEAD and the proved tip with it, and the ONE gate is charged
  // to the batch — so neither member has a gate row of its own.
  const [selection] = S.selectionRows(world);
  assert.deepStrictEqual(selection.selected, [unproven.id, proved.id], JSON.stringify(selection));
  assert.strictEqual(selection.capacity, 2, 'the window, as before');
  const batches = await S.waitBatchRows(world, 1);
  assert.strictEqual(batches.length, 1, JSON.stringify(batches));
  assert.deepStrictEqual(batches[0].members, [unproven.id, proved.id], 'ONE gate-first batch, both members');
  const batchGates = plintLauncher.gateRows(world).filter((row) => row.job === batches[0].batchId || !row.job.startsWith('verify-'));
  assert.strictEqual(batchGates.length, 1, `one gate ran, for the batch: ${JSON.stringify(plintLauncher.gateRows(world))}`);
  const settled = [unproven.id, proved.id].map((id) => {
    const job = S.jobById(world, id);
    return [job.state, job.admission, job.verdict, plintLauncher.jobGateRows(world, id).length];
  });
  assert.deepStrictEqual(settled, [['landed', undefined, 'PASS', 0], ['landed', undefined, 'PASS', 0]], runner.sink.err);
});