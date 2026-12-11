'use strict';
const S = require('../state');
const pskipAtom = require('../parts/01-skip-atom');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');


// Acceptance: the runner's terminal transitions must all carry the gate's self-description.
//
// Every one of `runJobInner`'s terminal `queue.finishJob(...)` calls passes the metric object that
// becomes this job's metrics row, so a call that forgets `gate` produces a row a reader cannot
// explain -- exactly the failure described here ("a metrics row that says nothing about which
// gates ran"). The check is static (the runner is a CLI with a lease, a train and a target worktree:
// driving all eight terminal paths through it is an integration test's job, and
// tests-integration/landing-queue.test.js carries the two that actually run) -- but it is a real
// parse, not a grep: each call is paren-matched, its arguments are split at top level, and the LAST
// argument must be an object literal whose own top-level keys include `gate`. `gateSeconds` alone
// therefore fails, and so does passing the patch object as the metric.
//
// The gate's INCONCLUSIVE verdict (rc 3) is not a test failure, so it must not be collapsed into
// `gate_failed`. The cases below pin gate.js's rc-3 branch, queue.js's ten-minute hold (up to six
// holds), and the runner's use of both. The end-to-end form drives the real runner
// over the stub gate in tests-integration/landing-queue.test.js, which is size-FROZEN at its current
// 2630 lines, so the cases live here at the unit boundary: `runGate` with an injected `train` module,
// and the queue's own hold/peek/take primitives.







S.ROOT = path.join(S.__dirname, '..', '..', '..');
S.LAND_JS = path.join(S.__dirname, '..', 'bin', 'land.js');
S.QUEUE_JS = path.join(S.__dirname, '..', 'lib', 'landing', 'queue.js');
S.GATE_JS = path.join(S.__dirname, '..', 'lib', 'landing', 'gate.js');
S.BATCH_RUNNER_JS = path.join(S.__dirname, '..', 'lib', 'landing', 'batch-runner.js');
S.CTM_JSON = path.join(S.ROOT, '.ctm.json');

S.queue = require('../../../lib/landing/queue');
S.gate = require('../../../lib/landing/gate');
S.state = require('../../../lib/landing/state');
S.landingTrain = require('../../../lib/landing/train');
{ const __split_t = require('../../../lib/landing/config'); S.gatesHash = __split_t.gatesHash; }

S.read = (file) => fs.readFileSync(file, 'utf8');

test('every terminal finishJob call in runJobInner carries a metric with a gate key', () => {
  const src = S.read(S.LAND_JS);
  const calls = pskipAtom.finishJobCalls(src, 'runJobInner');
  // Eight terminal transitions today: unchanged, conflict-blocked, gate_stopped, gate-failed,
  // target_dirty, landed, target_moving -- a floor of six keeps a scanner regression from passing
  // vacuously while leaving room for a ninth.
  assert.ok(calls.length >= 6, `expected runJobInner's terminal calls to be found, got ${calls.length}`);

  const offenders = [];
  for (const call of calls) {
    assert.ok(call.args.length >= 4, `line ${call.line}: expected (root, id, patch, metric), got ${call.args.length} argument(s)`);
    const metric = call.args[call.args.length - 1];
    if (!/^\{[\s\S]*\}$/.test(metric)) {
      offenders.push(`line ${call.line}: the metric argument is not an object literal: ${metric.slice(0, 80)}`);
      continue;
    }
    const keys = pskipAtom.topLevelKeys(metric);
    if (!keys.includes('gate')) offenders.push(`line ${call.line}: metric keys [${keys.join(', ')}] have no \`gate\``);
  }
  assert.deepEqual(offenders, [], `runJobInner has terminal finishJob call(s) whose metrics row cannot describe the gate:\n${offenders.join('\n')}`);
});

test('the gate command forwards its own --selection-out path from the runner', (t) => {
  // This case asserts the REPOSITORY's own landing config (the committed gate command the runner
  // executes), so it has no seam the way the queue/gate cases do: there is no code under test that
  // takes a root and reads `.ctm.json` here. The OSS export routes `.ctm.json` to a
  // private destination, so the public export ships this
  // test without the file and the only honest option is a reasoned skip -- building an equivalent
  // config in-test would assert against this test's own literal and prove nothing.
  if (!fs.existsSync(S.CTM_JSON)) {
    t.skip('<repo>/.ctm.json is not present (routed out of the public export)');
    return;
  }
  const config = JSON.parse(S.read(S.CTM_JSON));
  const command = config.landing.gates[0].run;
  assert.match(command, /--selection-out "\$LAND_SELECTION_OUT"/, `the commit gate must be handed the runner's record path: ${command}`);
  assert.match(command, /--commit/);
  assert.match(command, /--staged-snapshot/);
  assert.match(command, /--root "\$LAND_TRAIN"/);

  const gateSource = S.read(S.GATE_JS);
  assert.match(gateSource, /LAND_SELECTION_OUT: selectionFile/, 'runGate must export the record path to the gate process');
  // Both exit paths of runGate report the record: the stopped-gate early return and the final one.
  const reported = gateSource.match(/selection: state\.readJsonSafe\(selectionFile\)/g) || [];
  assert.equal(reported.length, 2, 'both runGate returns must report `selection` (the stopped early return and the final one)');
});

test('the runner and the queue keep `gate` on the job record and on the metrics row', () => {
  const queueSource = require('../../helpers/source-slice').readLogicalSource(S.QUEUE_JS);
  assert.match(queueSource, /gate: metric\.gate \|\| null/, 'appendMetric must carry `gate` onto the metrics row');

  // `jobSummary` is the read model `land status` prints, and the owner split moved its body
  // to lib/landing/queue-read-models.js -- so the contract is asserted through the public API the
  // queue re-exports, never through a regex over the file that happens to implement it: a
  // source-location literal would pin the file rather than the contract (a reader of the row must see
  // `gate`, whatever module produces it). The sentinel is compared by reference, so a re-serialized or
  // re-created object fails too.
  const sentinelGate = { mode: 'cached', executed: 2, selected: 7, execMs: 1234, missReasons: { 'a.test.js': 'blob-sha' } };
  const forwarded = S.queue.jobSummary(pskipAtom.jobRecord({ id: 'job-gate', gate: sentinelGate }));
  assert.equal(forwarded.gate, sentinelGate, 'a supplied gate object is forwarded unchanged (same reference)');
  assert.deepEqual(forwarded.gate, sentinelGate);

  // An explicit `null` (never `undefined`) so a JSON reader always sees the key: a job that never
  // gated and a job that recorded an explicit null gate both read the key.
  const neverGated = S.queue.jobSummary(pskipAtom.jobRecord({ id: 'job-no-gate' }));
  assert.ok(Object.hasOwn(neverGated, 'gate'), 'the `gate` key is present even when the job record has none');
  assert.ok('gate' in neverGated, 'a job that never gated must still carry the `gate` key');
  assert.equal(neverGated.gate, null, 'a job record without `gate` reads as an explicit null');
  assert.strictEqual(neverGated.gate, null, 'a job that never gated exposes an explicit null gate');

  const explicitNull = S.queue.jobSummary(pskipAtom.jobRecord({ id: 'job-null-gate', gate: null }));
  assert.ok(Object.hasOwn(explicitNull, 'gate'), 'an explicit null gate still writes the key');
  assert.ok('gate' in explicitNull, 'an explicit null gate must still carry the `gate` key');
  assert.equal(explicitNull.gate, null, 'an explicit null gate is retained as null');
  assert.strictEqual(explicitNull.gate, null, 'an explicit null gate stays null');

  // The FULL self-description row (every optional field populated) travels the same way, through the
  // queue's public read model, so the two branches' bodies are covered by one contract.
  const gateTelemetry = {
    mode: 'commit', planBase: 'abc1234', selected: 12, executed: 3, cached: 9,
    missReasons: { 'tests/a.test.js': 'edited' }, fallbackReason: null, intersection: null,
  };
  const forwardedTelemetry = S.queue.jobSummary(pskipAtom.jobRecord({ id: 'job-1', gate: gateTelemetry }));
  assert.equal(forwardedTelemetry.gate, gateTelemetry, 'the full gate row is forwarded by reference');
  assert.deepEqual(forwardedTelemetry.gate, gateTelemetry,
    'jobSummary must expose the gate self-description it was given');

  const landSource = S.read(S.LAND_JS);
  assert.match(landSource, /gate: gateTelemetry/, 'the landed/blocked patches must record `gate` on the job');
  assert.match(landSource, /mode: 'none'/, 'an unchanged train ran no gate and says so with mode `none`');
  assert.match(landSource, /mode: 'cached'/, 'a verdict-cache hit ran no gate and says so with mode `cached`');
  // gateSelectionTelemetry moved to lib/landing/gate-telemetry.js (bin/land.js freeze); asserted through
  // the land CLI's own re-export, so the contract is pinned rather than the file that implements it.
  const uncached = { 'tests/a.test.js': 'edited' };
  assert.equal(require('../../../bin/land').gateSelectionTelemetry({ mode: 'full', uncached }).missReasons, uncached,
    'the cache-miss map is recorded as missReasons');
});

test('queue.takeNextBatch emits one batch-selection snapshot for the three-member batch it wrote', (t) => {
  const root = pskipAtom.tmpRoot('landing-sel-batch3-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  S.state.ensureDirs(root);
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-a', branch: 'a', tip: 'tip-a', priority: 'normal' }));
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-b', branch: 'b', tip: 'tip-b', priority: 'normal' }));
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-c', branch: 'c', tip: 'tip-c', priority: 'normal' }));

  S.queue.takeNextBatch(root, { window: 3, targetTip: 'base' });

  const rows = pskipAtom.selectionRows(root);
  assert.equal(rows.length, 1, 'a batch writes exactly one selection row, not one per member');
  const snapshot = rows[0];
  assert.equal(snapshot.contract, 2);
  assert.equal(snapshot.event, 'batch-selection');
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(typeof snapshot.selectionId, 'string');
  assert.equal(snapshot.selectionId.length > 0, true);
  assert.equal(snapshot.attempt, 1);
  assert.equal(snapshot.targetTip, 'base');
  assert.equal(snapshot.capacity, 3);
  assert.equal(snapshot.policyDigest, null);
  assert.equal(snapshot.plannerCpuSeconds, null);
  assert.deepEqual(snapshot.selected, ['job-a', 'job-b', 'job-c']);
  assert.deepEqual(snapshot.candidates.map((entry) => entry.id), ['job-a', 'job-b', 'job-c']);
  assert.deepEqual(snapshot.candidates.map((entry) => entry.tip), ['tip-a', 'tip-b', 'tip-c']);
  for (const candidate of snapshot.candidates) {
    assert.equal(candidate.disposition, 'selected');
    assert.equal(candidate.revision, null);
    assert.deepEqual(candidate.dependsOn, []);
    assert.equal(candidate.conflictPreview, null);
    assert.equal(typeof candidate.state, 'string');
    assert.equal(typeof candidate.priority, 'string');
    assert.equal('title' in candidate, false, 'the job title must not be persisted');
    assert.equal('submittedBy' in candidate, false, 'the submitter must not be persisted');
  }
  assert.deepEqual(pskipAtom.inProgressIds(root, ['job-a', 'job-b', 'job-c']), ['job-a', 'job-b', 'job-c']);

  // Settle members before a second take: in-progress jobs would otherwise be reaped.
  for (const id of snapshot.selected) S.queue.finishJob(root, id, { state: 'landed' });
  S.queue.takeNextBatch(root, { window: 3, targetTip: 'base' });
  assert.equal(pskipAtom.selectionRows(root).length, 1);
});

test('queue.takeNextBatch keeps priority order and classifies conflict, capacity, excluded and held candidates', (t) => {
  const root = pskipAtom.tmpRoot('landing-sel-order-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  S.state.ensureDirs(root);
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-n1', branch: 'n1', tip: 'tip-n1', priority: 'normal' }));
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-n3', branch: 'n3', tip: 'tip-n3', priority: 'normal' }));
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-n2', branch: 'n2', tip: 'tip-n2', priority: 'normal' }));
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-u1', branch: 'u1', tip: 'tip-u1', priority: 'urgent' }));
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-x1', branch: 'x1', tip: 'tip-x1', priority: 'urgent' }));
  S.queue.enqueue(root, pskipAtom.jobRecord({
    id: 'job-h1', branch: 'h1', tip: 'tip-h1', priority: 'high',
    conflictPreview: { base: 'base', paths: ['src/h1.js'] },
    overlapWithTarget: ['src/h1.js']
  }));
  S.queue.enqueue(root, pskipAtom.jobRecord({
    id: 'job-w1', branch: 'w1', tip: 'tip-w1', priority: 'normal',
    retryNotBefore: Number.MAX_SAFE_INTEGER
  }));

  S.queue.takeNextBatch(root, { window: 3, targetTip: 'base', exclude: ['job-x1'] });

  const rows = pskipAtom.selectionRows(root);
  assert.equal(rows.length, 1);
  const snapshot = rows[0];
  assert.equal(snapshot.capacity, 3);
  assert.deepEqual(
    snapshot.candidates.map((entry) => entry.id),
    ['job-u1', 'job-x1', 'job-h1', 'job-n1', 'job-n2', 'job-n3', 'job-w1']
  );
  assert.deepEqual(snapshot.selected, ['job-u1', 'job-n1', 'job-n2']);
  assert.equal(pskipAtom.dispositionOf(snapshot, 'job-u1'), 'selected');
  assert.equal(pskipAtom.dispositionOf(snapshot, 'job-h1'), 'conflict');
  assert.equal(pskipAtom.dispositionOf(snapshot, 'job-n1'), 'selected');
  assert.equal(pskipAtom.dispositionOf(snapshot, 'job-n2'), 'selected');
  assert.equal(pskipAtom.dispositionOf(snapshot, 'job-n3'), 'capacity');
  assert.equal(pskipAtom.dispositionOf(snapshot, 'job-w1'), 'held');
  assert.equal(pskipAtom.dispositionOf(snapshot, 'job-x1'), 'excluded');

  assert.deepEqual(
    pskipAtom.inProgressIds(root, ['job-u1', 'job-h1', 'job-n1', 'job-n2', 'job-n3', 'job-w1', 'job-x1']),
    ['job-u1', 'job-n1', 'job-n2']
  );
  assert.equal(S.queue.readJob(root, 'job-w1').state, 'queued');
  assert.equal(S.queue.readJob(root, 'job-x1').state, 'queued');
});

test('queue.takeNextBatch includes a conflicting runnable head and writes no snapshot when nothing is runnable', (t) => {
  const root = pskipAtom.tmpRoot('landing-sel-conflict-head-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  S.state.ensureDirs(root);
  S.queue.enqueue(root, pskipAtom.jobRecord({
    id: 'job-c1', branch: 'c1', tip: 'tip-c1', priority: 'normal',
    conflictPreview: { base: 'base', paths: ['src/c1.js'] }, overlapWithTarget: ['src/c1.js']
  }));
  S.queue.enqueue(root, pskipAtom.jobRecord({
    id: 'job-c2', branch: 'c2', tip: 'tip-c2', priority: 'normal',
    conflictPreview: { base: 'base', paths: ['src/c2.js'] }, overlapWithTarget: ['src/c2.js']
  }));

  S.queue.takeNextBatch(root, { window: 3, targetTip: 'base' });

  const rows = pskipAtom.selectionRows(root);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].selected, ['job-c1']);
  assert.equal(pskipAtom.dispositionOf(rows[0], 'job-c1'), 'selected');
  assert.equal(pskipAtom.dispositionOf(rows[0], 'job-c2'), 'conflict');
  assert.equal(S.queue.readJob(root, 'job-c1').state, 'in_progress');
  assert.equal(S.queue.readJob(root, 'job-c2').state, 'queued');

  const heldRoot = pskipAtom.tmpRoot('landing-sel-held-only-');
  t.after(() => fs.rmSync(heldRoot, { recursive: true, force: true }));
  S.state.ensureDirs(heldRoot);
  S.queue.enqueue(heldRoot, pskipAtom.jobRecord({
    id: 'job-w1', branch: 'w1', tip: 'tip-w1', retryNotBefore: Number.MAX_SAFE_INTEGER
  }));

  S.queue.takeNextBatch(heldRoot, { window: 3, targetTip: 'base' });

  assert.deepEqual(pskipAtom.selectionRows(heldRoot), []);
  assert.equal(S.queue.readJob(heldRoot, 'job-w1').state, 'queued');
});

test('buildSelectionEvidence deep-copies candidates and selected and persists only minimal fields', () => {
  const { buildSelectionEvidence } = pskipAtom.batchEvidence();
  const order = ['job-a', 'job-b'];
  const selected = ['job-b'];
  const excluded = [];
  const jobsById = {
    'job-a': pskipAtom.jobRecord({
      id: 'job-a', branch: 'a', tip: 'tip-a', priority: 'normal',
      title: 'a: should not leak', submittedBy: { session: 'sess-1', pid: process.pid, cwd: '/x' }
    }),
    'job-b': pskipAtom.jobRecord({ id: 'job-b', branch: 'b', tip: 'tip-b', priority: 'high' })
  };

  const row = buildSelectionEvidence({
    selectionId: 'sel-copy', attempt: 2, targetTip: 'base', capacity: 2,
    order, jobsById, runnable: ['job-a', 'job-b'], selected, excluded
  });

  assert.equal(row.contract, 2);
  assert.equal(row.event, 'batch-selection');
  assert.equal(row.schemaVersion, 1);
  assert.equal(row.selectionId, 'sel-copy');
  assert.equal(row.attempt, 2);
  assert.equal(row.targetTip, 'base');
  assert.equal(row.capacity, 2);
  assert.equal(row.policyDigest, null);
  assert.equal(row.plannerCpuSeconds, null);
  assert.deepEqual(row.selected, ['job-b']);
  assert.deepEqual(row.candidates.map((candidate) => candidate.id), ['job-a', 'job-b']);
  for (const candidate of row.candidates) {
    assert.deepEqual(
      Object.keys(candidate).sort(),
      ['conflictPreview', 'dependsOn', 'disposition', 'id', 'priority', 'revision', 'state', 'tip']
    );
  }
  assert.equal(row.candidates[1].revision, null);
  assert.deepEqual(row.candidates[1].dependsOn, []);
  assert.equal(row.candidates[1].conflictPreview, null);

  // Mutating the caller's inputs after the call cannot reach the persisted row.
  order.reverse();
  order.push('job-zzz');
  selected.push('job-a');
  excluded.push('job-a');
  jobsById['job-a'].tip = 'tip-mutated';
  jobsById['job-b'].priority = 'urgent';
  assert.deepEqual(row.candidates.map((candidate) => candidate.id), ['job-a', 'job-b']);
  assert.equal(row.candidates[0].tip, 'tip-a');
  assert.equal(row.candidates[1].priority, 'high');
  assert.deepEqual(row.selected, ['job-b']);
});

test('buildSelectionEvidence rejects malformed identity and array inputs', () => {
  const { buildSelectionEvidence } = pskipAtom.batchEvidence();

  // Control: a well-formed input is accepted, and targetTip is allowed to be null.
  assert.equal(buildSelectionEvidence(pskipAtom.selectionInput({ targetTip: null })).targetTip, null);

  const invalid = [
    ['null input', null],
    ['missing selectionId', pskipAtom.selectionInput({ selectionId: undefined })],
    ['non-string selectionId', pskipAtom.selectionInput({ selectionId: 7 })],
    ['non-integer attempt', pskipAtom.selectionInput({ attempt: 'one' })],
    ['non-array order', pskipAtom.selectionInput({ order: 'job-a' })],
    ['non-array selected', pskipAtom.selectionInput({ selected: null })],
    ['non-array excluded', pskipAtom.selectionInput({ excluded: undefined })],
    ['non-array runnable', pskipAtom.selectionInput({ runnable: {} })],
    ['missing jobsById', pskipAtom.selectionInput({ jobsById: null })]
  ];
  for (const [label, input] of invalid) {
    assert.throws(() => buildSelectionEvidence(input), Error, `expected a throw for ${label}`);
  }
});

test('summarizeBatchEvidence dedups gates by batch and attempt and counts unknown durations', () => {
  const { summarizeBatchEvidence } = pskipAtom.batchEvidence();
  const rows = [
    { event: 'batch', batchId: 'b1', attempt: 1, gateSeconds: 12, members: ['job-a', 'job-b'] },
    { event: 'batch', batchId: 'b1', attempt: 1, gateSeconds: 12, members: ['job-a', 'job-b'] },
    { event: 'batch', batchId: 'b1', attempt: 2, gateSeconds: 8, members: ['job-a'] },
    { event: 'batch', batchId: 'b2', gateSeconds: null, members: ['job-c'] },
    { event: 'batch', batchId: 'b3', attempt: 1, gateSeconds: -1, members: [] },
    { event: 'batch', batchId: 'b4', attempt: 1, gateSeconds: '12', members: ['job-d'] },
    { event: 'batch-selection', selectionId: 'sel-1', attempt: 1, candidates: [], selected: [] },
    { event: 'member', batchId: 'b9', attempt: 1, jobId: 'job-e', from: 'queued', to: 'in_progress' },
    { event: 'batch' }
  ];

  const summary = summarizeBatchEvidence(rows);

  assert.equal(summary.gateCount, 5);
  // Dedup covers the whole row, so the repeated (b1, attempt 1) members are not counted twice.
  assert.equal(summary.memberOccurrences, 5);
  assert.equal(summary.knownGateSeconds, 20);
  assert.equal(summary.unknownGateSecondsCount, 3);
});

test('compareSelectionWork compares CPU seconds when every compared median is known and consistent', () => {
  const { compareSelectionWork } = pskipAtom.batchEvidence();
  const snapshot = pskipAtom.selectionSnapshot([['job-a', 'tip-a'], ['job-b', 'tip-b']]);
  const alternatives = [
    { name: 'batch-1', members: ['job-a', 'job-b'] },
    { name: 'batch-2', members: ['job-a'] }
  ];
  const manifests = {
    'job-a': pskipAtom.manifestFor('tip-a', [pskipAtom.obligation('k1', 10), pskipAtom.obligation('k2', 5)]),
    'job-b': pskipAtom.manifestFor('tip-b', [pskipAtom.obligation('k1', 10), pskipAtom.obligation('k3', 1)])
  };

  const compared = compareSelectionWork(snapshot, alternatives, manifests);

  assert.deepEqual(compared.map((entry) => entry.name), ['batch-1', 'batch-2']);
  assert.deepEqual(compared.map((entry) => entry.memberCount), [2, 1]);
  for (const entry of compared) {
    assert.equal(entry.estimate.unit, 'cpu-seconds');
    assert.equal(entry.estimate.reason, null);
  }
  // The shared k1 obligation is counted once, not once per member.
  assert.equal(compared[0].estimate.value, 16);
  assert.equal(compared[1].estimate.value, 15);
});

test('compareSelectionWork falls back uniformly to logical obligations when a compared median is unknown or inconsistent', () => {
  const { compareSelectionWork } = pskipAtom.batchEvidence();
  const snapshot = pskipAtom.selectionSnapshot([['job-a', 'tip-a'], ['job-b', 'tip-b']]);
  const alternatives = [
    { name: 'batch-1', members: ['job-a', 'job-b'] },
    { name: 'batch-2', members: ['job-a'] }
  ];

  const unknowns = compareSelectionWork(snapshot, alternatives, {
    'job-a': pskipAtom.manifestFor('tip-a', [pskipAtom.obligation('k1', 10)]),
    'job-b': pskipAtom.manifestFor('tip-b', [pskipAtom.obligation('k1', 10), pskipAtom.obligation('k2', null)])
  });
  for (const entry of unknowns) {
    assert.equal(entry.estimate.unit, 'logical-obligations');
    assert.equal(typeof entry.estimate.value, 'number');
  }
  assert.deepEqual(unknowns.map((entry) => entry.estimate.value), [2, 1]);

  // The same shared key measured twice with different values cannot yield a CPU-seconds number,
  // so every alternative drops to logical counts (uniform fallback, not a per-alternative mix).
  const inconsistent = compareSelectionWork(snapshot, alternatives, {
    'job-a': pskipAtom.manifestFor('tip-a', [pskipAtom.obligation('k1', 10)]),
    'job-b': pskipAtom.manifestFor('tip-b', [pskipAtom.obligation('k1', 4)])
  });
  for (const entry of inconsistent) {
    assert.equal(entry.estimate.unit, 'logical-obligations');
  }
  assert.deepEqual(inconsistent.map((entry) => entry.estimate.value), [1, 1]);
});

test('compareSelectionWork reports unknown estimates for unusable manifests and rejects unusable member lists', () => {
  const { compareSelectionWork } = pskipAtom.batchEvidence();
  const snapshot = pskipAtom.selectionSnapshot([
    ['job-a', 'tip-a'], ['job-b', 'tip-b'], ['job-c', 'tip-c'], ['job-d', 'tip-d']
  ]);
  const manifests = {
    'job-a': pskipAtom.manifestFor('tip-a', [pskipAtom.obligation('k1', 10), pskipAtom.obligation('k2', 5)]),
    // job-b has no manifest at all.
    'job-c': pskipAtom.manifestFor('tip-c', [pskipAtom.obligation('k1', 3)], { complete: false }),
    'job-d': pskipAtom.manifestFor('tip-stale', [pskipAtom.obligation('k1', 3)])
  };

  const compared = compareSelectionWork(snapshot, [
    { name: 'known', members: ['job-a'] },
    { name: 'missing', members: ['job-b'] },
    { name: 'incomplete', members: ['job-c'] },
    { name: 'wrong-tip', members: ['job-d'] },
    { name: 'partly-known', members: ['job-a', 'job-b'] }
  ], manifests);

  assert.equal(compared.length, 5);
  assert.equal(compared[0].estimate.unit, 'cpu-seconds');
  assert.equal(compared[0].estimate.value, 15);
  for (const entry of compared.slice(1)) {
    assert.equal(entry.memberCount >= 1, true);
    assert.equal(entry.estimate.unit, null, `${entry.name} must not claim a unit`);
    assert.equal(entry.estimate.value, null, `${entry.name} must not report zero work`);
    assert.equal(typeof entry.estimate.reason, 'string');
    assert.equal(entry.estimate.reason.length > 0, true);
  }

  // Structural member-list problems are validation failures, not silent zeroes.
  assert.throws(() => compareSelectionWork(
    snapshot, [{ name: 'duplicate', members: ['job-a', 'job-a'] }], manifests
  ));
  assert.throws(() => compareSelectionWork(
    snapshot, [{ name: 'ghost', members: ['job-zzz'] }], manifests
  ));
});

test('compareSelectionWork accounts for synthetic capacities 8, 16, 32 and 64 deterministically', () => {
  const { compareSelectionWork } = pskipAtom.batchEvidence();
  for (const capacity of [8, 16, 32, 64]) {
    const members = [];
    const manifests = {};
    for (let index = 0; index < capacity; index += 1) {
      const id = `job-${String(index).padStart(2, '0')}`;
      members.push(id);
      manifests[id] = pskipAtom.manifestFor(`tip-${index}`, [pskipAtom.obligation(`k${index}`, index + 1)]);
    }
    const snapshot = pskipAtom.selectionSnapshot(members.map((id, position) => [id, `tip-${position}`]));
    const alternatives = [
      { name: 'all', members },
      { name: 'first-two', members: members.slice(0, 2) }
    ];

    const once = compareSelectionWork(snapshot, alternatives, manifests);
    const twice = compareSelectionWork(snapshot, alternatives, manifests);

    assert.deepEqual(twice, once, `capacity ${capacity} must be reproducible`);
    assert.equal(once[0].name, 'all');
    assert.equal(once[0].memberCount, capacity);
    assert.equal(once[0].estimate.unit, 'cpu-seconds');
    assert.equal(once[0].estimate.value, (capacity * (capacity + 1)) / 2);
    assert.equal(once[1].memberCount, 2);
    assert.equal(once[1].estimate.value, 3);
  }
});

test('summarizeBatchEvidence keeps same-id legacy batch rows apart unless they are exact duplicates', () => {
  const { summarizeBatchEvidence } = pskipAtom.batchEvidence();
  const rows = [
    {
      event: 'batch', batchId: 'batch-7', at: '2026-11-05T13:43:00.000Z', gateSeconds: 30,
      members: ['job-a', 'job-b'], verdict: 'passed'
    },
    {
      event: 'batch', batchId: 'batch-7', at: '2026-11-05T13:44:00.000Z', gateSeconds: 45,
      members: ['job-a', 'job-c'], verdict: 'failed'
    },
    {
      event: 'batch', batchId: 'batch-7', at: '2026-11-05T13:44:00.000Z', gateSeconds: 45,
      members: ['job-a', 'job-c'], verdict: 'failed'
    },
    {
      event: 'batch', batchId: 'batch-7', at: '2026-11-05T13:44:00.000Z', gateSeconds: 45,
      members: ['job-a', 'job-d'], verdict: 'failed'
    }
  ];

  const summary = summarizeBatchEvidence(rows);

  // A shared batchId is not an identity: the bisection pass rewrote the same id with other members
  // and a later timestamp, and both passes are distinct recorded outcomes. Only an exact duplicate
  // collapses - a missing attempt is not silently normalised to 1.
  assert.equal(summary.gateCount, 3);
  assert.equal(summary.memberOccurrences, 6);
  assert.equal(summary.knownGateSeconds, 120);
  assert.equal(summary.unknownGateSecondsCount, 0);
  // No execution marker on a legacy row, so none of them may be reported as an executed gate.
  assert.equal(summary.executedGateCount, 0);
  assert.equal(summary.unknownExecutionCount, 3);
});

test('summarizeBatchEvidence counts only explicitly executed gates and reports unknown execution markers', () => {
  const { summarizeBatchEvidence } = pskipAtom.batchEvidence();
  const rows = [
    { event: 'batch', batchId: 'b1', attempt: 1, gateSeconds: 10, members: ['job-a'], gateExecution: 'executed' },
    { event: 'batch', batchId: 'b2', attempt: 1, gateSeconds: 12, members: ['job-b'], gateExecution: 'executed' },
    { event: 'batch', batchId: 'b3', attempt: 1, gateSeconds: 0, members: ['job-c'], gateExecution: 'cached' },
    { event: 'batch', batchId: 'b4', attempt: 1, gateSeconds: null, members: ['job-d'], gateExecution: 'not-run' },
    { event: 'batch', batchId: 'b5', attempt: 1, gateSeconds: null, members: ['job-e'], gateExecution: 'skipped-by-user' },
    { event: 'batch', batchId: 'b6', attempt: 1, gateSeconds: 7, members: ['job-f'] },
    { event: 'batch', batchId: 'b7', attempt: 1, gateSeconds: 7, members: ['job-g'], gateExecution: null }
  ];

  const summary = summarizeBatchEvidence(rows);

  assert.equal(summary.gateCount, 7);
  assert.equal(summary.executedGateCount, 2);
  assert.equal(summary.unknownExecutionCount, 3);
  // 'cached' and 'not-run' are recognised markers and belong to neither bucket.
  assert.equal(summary.gateCount - summary.executedGateCount - summary.unknownExecutionCount, 2);
  assert.equal(summary.memberOccurrences, 7);
  assert.equal(summary.knownGateSeconds, 36);
  assert.equal(summary.unknownGateSecondsCount, 2);
});

test('buildSelectionEvidence treats only a non-empty conflict preview as a conflict', () => {
  const { buildSelectionEvidence } = pskipAtom.batchEvidence();
  const row = buildSelectionEvidence({
    selectionId: 'sel-preview-shape',
    attempt: 1,
    targetTip: 'base',
    capacity: 4,
    order: ['job-a', 'job-b', 'job-c', 'job-d'],
    jobsById: {
      'job-a': pskipAtom.jobRecord({ id: 'job-a', branch: 'a', tip: 'tip-a' }),
      'job-b': pskipAtom.jobRecord({
        id: 'job-b', branch: 'b', tip: 'tip-b',
        conflictPreview: { base: 'base', paths: [] }
      }),
      'job-c': pskipAtom.jobRecord({
        id: 'job-c', branch: 'c', tip: 'tip-c',
        conflictPreview: { base: 'base', paths: ['src/c.js'] }
      }),
      'job-d': pskipAtom.jobRecord({
        id: 'job-d', branch: 'd', tip: 'tip-d',
        conflictPreview: { base: 'base' }
      })
    },
    runnable: ['job-a', 'job-b', 'job-c', 'job-d'],
    selected: ['job-a'],
    excluded: []
  });

  assert.equal(pskipAtom.dispositionOf(row, 'job-a'), 'selected');
  // No recorded paths is not a conflict at all, whether the array is empty or absent, so these
  // two are classified like any conflict-free candidate the batch had no room for.
  assert.equal(pskipAtom.dispositionOf(row, 'job-b'), 'capacity');
  assert.equal(pskipAtom.dispositionOf(row, 'job-d'), 'capacity');
  // A preview that really carries paths, met before the batch reached capacity, is a conflict.
  assert.equal(pskipAtom.dispositionOf(row, 'job-c'), 'conflict');
});

test('buildSelectionEvidence copies nested conflict paths and dependencies and rejects malformed paths', () => {
  const { buildSelectionEvidence } = pskipAtom.batchEvidence();
  const paths = ['src/a.js'];
  const dependsOn = [{ jobId: 'job-x', tip: 'tip-x', branch: 'should-not-leak' }];
  const jobsById = {
    'job-a': pskipAtom.jobRecord({
      id: 'job-a', branch: 'a', tip: 'tip-a',
      conflictPreview: { base: 'base', paths },
      dependsOn
    }),
    'job-b': pskipAtom.jobRecord({ id: 'job-b', branch: 'b', tip: 'tip-b' })
  };

  const row = buildSelectionEvidence({
    selectionId: 'sel-nested',
    attempt: 1,
    targetTip: 'base',
    capacity: 2,
    order: ['job-a', 'job-b'],
    jobsById,
    runnable: ['job-a', 'job-b'],
    selected: ['job-a'],
    excluded: []
  });

  assert.deepEqual(row.candidates[0].conflictPreview, { base: 'base', paths: ['src/a.js'] });
  assert.deepEqual(row.candidates[0].dependsOn, [{ jobId: 'job-x', tip: 'tip-x' }]);

  // Mutating the caller's nested arrays and objects afterwards cannot reach the persisted copy.
  paths.push('src/b.js');
  dependsOn[0].jobId = 'job-mutated';
  dependsOn[0].tip = 'tip-mutated';
  dependsOn.push({ jobId: 'job-y', tip: 'tip-y' });
  assert.deepEqual(row.candidates[0].conflictPreview.paths, ['src/a.js']);
  assert.deepEqual(row.candidates[0].dependsOn, [{ jobId: 'job-x', tip: 'tip-x' }]);

  const invalidPaths = [
    ['non-array paths', { base: 'base', paths: 'src/a.js' }],
    ['non-string path entry', { base: 'base', paths: ['src/a.js', 7] }],
    ['empty-string path entry', { base: 'base', paths: [''] }]
  ];
  for (const [label, conflictPreview] of invalidPaths) {
    assert.throws(() => buildSelectionEvidence({
      selectionId: 'sel-bad-paths',
      attempt: 1,
      targetTip: 'base',
      capacity: 2,
      order: ['job-a', 'job-b'],
      jobsById: {
        ...jobsById,
        'job-a': pskipAtom.jobRecord({ id: 'job-a', branch: 'a', tip: 'tip-a', conflictPreview })
      },
      runnable: ['job-a', 'job-b'],
      selected: ['job-a'],
      excluded: []
    }), Error, `expected a throw for ${label}`);
  }
});

test('buildSelectionEvidence rejects identity, capacity and selection-set violations', () => {
  const { buildSelectionEvidence } = pskipAtom.batchEvidence();

  const invalid = [
    ['zero capacity', pskipAtom.selectionInput({ capacity: 0 })],
    ['negative capacity', pskipAtom.selectionInput({ capacity: -1 })],
    ['fractional capacity', pskipAtom.selectionInput({ capacity: 1.5 })],
    ['zero attempt', pskipAtom.selectionInput({ attempt: 0 })],
    ['unsafe attempt', pskipAtom.selectionInput({ attempt: Number.MAX_SAFE_INTEGER + 1 })],
    ['selected longer than capacity', pskipAtom.selectionInput({ capacity: 1, selected: ['job-a', 'job-b'] })],
    ['selected outside runnable', pskipAtom.selectionInput({ runnable: ['job-a'], selected: ['job-b'] })],
    ['selected and excluded', pskipAtom.selectionInput({ excluded: ['job-b'] })],
    ['job id does not match its map key', pskipAtom.selectionInput({
      jobsById: {
        'job-a': pskipAtom.jobRecord({ id: 'job-other', branch: 'a', tip: 'tip-a' }),
        'job-b': pskipAtom.jobRecord({ id: 'job-b', branch: 'b', tip: 'tip-b' })
      }
    })],
    ['unknown job id in order', pskipAtom.selectionInput({ order: ['job-a', 'job-zzz'] })]
  ];

  for (const [label, input] of invalid) {
    assert.throws(() => buildSelectionEvidence(input), Error, `expected a throw for ${label}`);
  }

  // Control: the same shape with the violations removed is accepted (the helper is not itself a
  // selector, so a selected job may sit anywhere in the order).
  assert.equal(buildSelectionEvidence(pskipAtom.selectionInput()).selectionId, 'sel-1');

  // A legacy job record need not carry a tip at all: the snapshot records null instead of refusing
  // the batch (compareSelectionWork is what reports an unknown estimate for such a candidate).
  const legacyJob = pskipAtom.jobRecord({ id: 'job-a', branch: 'a' });
  delete legacyJob.tip;
  const tipless = buildSelectionEvidence(pskipAtom.selectionInput({
    jobsById: {
      'job-a': legacyJob,
      'job-b': pskipAtom.jobRecord({ id: 'job-b', branch: 'b', tip: 'tip-b' })
    }
  }));
  assert.equal(tipless.candidates[0].tip, null);
});

test('compareSelectionWork keeps a same-key mismatch inside one alternative and falls back uniformly', () => {
  const { compareSelectionWork } = pskipAtom.batchEvidence();
  const snapshot = pskipAtom.selectionSnapshot([['job-a', 'tip-a'], ['job-b', 'tip-b']]);
  const cases = [
    { name: 'inconsistent-forward', members: ['job-a', 'job-b'], medianA: 10, medianB: 4 },
    { name: 'inconsistent-reverse', members: ['job-b', 'job-a'], medianA: 10, medianB: 4 },
    { name: 'unknown-forward', members: ['job-a', 'job-b'], medianA: 10, medianB: null },
    { name: 'unknown-reverse', members: ['job-b', 'job-a'], medianA: 10, medianB: null }
  ];

  for (const scenario of cases) {
    const compared = compareSelectionWork(
      snapshot,
      [{ name: scenario.name, members: scenario.members }],
      {
        'job-a': pskipAtom.manifestFor('tip-a', [pskipAtom.obligation('k1', scenario.medianA)]),
        'job-b': pskipAtom.manifestFor('tip-b', [pskipAtom.obligation('k1', scenario.medianB)])
      }
    );
    // k1 is measured once per member: neither a mismatch nor an unknown may be hidden by
    // whichever member happened to be read last, so the call reports one logical obligation.
    assert.equal(compared[0].estimate.unit, 'logical-obligations', scenario.name);
    assert.equal(compared[0].estimate.value, 1, scenario.name);
  }
});

test('compareSelectionWork reports an unknown estimate when a candidate has no tip to bind to', () => {
  const { compareSelectionWork } = pskipAtom.batchEvidence();
  const compared = compareSelectionWork(
    pskipAtom.selectionSnapshot([['job-b', 'tip-b']]),
    [{ name: 'bound', members: ['job-b'] }],
    { 'job-b': pskipAtom.manifestFor('tip-b', [pskipAtom.obligation('k1', 10)]) }
  );
  assert.equal(compared[0].estimate.unit, 'cpu-seconds');
  assert.equal(compared[0].estimate.value, 10);

  const tipless = compareSelectionWork(
    { candidates: [{ id: 'job-a' }, { id: 'job-b', tip: 'tip-b' }] },
    [{ name: 'tipless', members: ['job-a'] }, { name: 'bound', members: ['job-b'] }],
    {
      'job-a': pskipAtom.manifestFor(null, [pskipAtom.obligation('k1', 10)]),
      'job-b': pskipAtom.manifestFor('tip-b', [pskipAtom.obligation('k1', 10)])
    }
  );

  // A null candidate tip cannot be bound to a manifest that also has no tip, so no work may be
  // claimed for that alternative - while the properly bound one stays computable.
  assert.equal(tipless[0].estimate.unit, null);
  assert.equal(tipless[0].estimate.value, null);
  assert.equal(typeof tipless[0].estimate.reason, 'string');
  assert.equal(tipless[0].estimate.reason.length > 0, true);
  assert.equal(tipless[1].estimate.unit, 'cpu-seconds');
  assert.equal(tipless[1].estimate.value, 10);
});

test('summarizeBatchEvidence separates legacy rows by execution marker and refuses conflicting duplicates', () => {
  const { summarizeBatchEvidence } = pskipAtom.batchEvidence();

  // Same legacy identity, different execution marker: two recorded outcomes, not one.
  const marked = summarizeBatchEvidence([
    {
      event: 'batch', batchId: 'batch-9', at: '2026-11-05T13:43:00.000Z', gateSeconds: 30,
      members: ['job-a'], verdict: 'passed'
    },
    {
      event: 'batch', batchId: 'batch-9', at: '2026-11-05T13:43:00.000Z', gateSeconds: 30,
      members: ['job-a'], verdict: 'passed', gateExecution: 'cached'
    }
  ]);
  assert.equal(marked.gateCount, 2);
  assert.equal(marked.executedGateCount, 0);
  assert.equal(marked.unknownExecutionCount, 1);

  // An explicit identity may repeat only when the row is equivalent; the repeat is not re-counted.
  const identical = summarizeBatchEvidence([
    { event: 'batch', batchId: 'b1', attempt: 1, gateSeconds: 30, members: ['job-a'], verdict: 'passed' },
    { event: 'batch', batchId: 'b1', attempt: 1, gateSeconds: 30, members: ['job-a'], verdict: 'passed' }
  ]);
  assert.equal(identical.gateCount, 1);
  assert.equal(identical.knownGateSeconds, 30);

  assert.throws(() => summarizeBatchEvidence([
    { event: 'batch', batchId: 'b1', attempt: 1, gateSeconds: 30, members: ['job-a'], verdict: 'passed' },
    { event: 'batch', batchId: 'b1', attempt: 1, gateSeconds: 45, members: ['job-a'], verdict: 'passed' }
  ]), Error, 'a conflicting payload for one identity is never resolved by keeping the first');
});

test('takeNextJob still selects a legacy tipless job record and snapshots a null tip', (t) => {
  const root = pskipAtom.tmpRoot('landing-sel-legacy-tip-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  S.state.ensureDirs(root);

  // Shaped like the pre-tip record landing-queue.test.js enqueues: there is no `tip` property, so
  // evidence collection must observe the job, not block selection on it.
  const legacy = {
    contract: 1,
    id: 'job-a',
    branch: 'a',
    title: 'a: legacy',
    submittedBy: { session: null, pid: process.pid, cwd: '/' },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPreview: null,
    overlapWithTarget: [],
    timestamps: { queued: new Date().toISOString() },
    gateLog: null
  };
  assert.equal('tip' in legacy, false, 'the compat fixture must carry no tip');

  S.queue.enqueue(root, legacy);
  S.queue.takeNextJob(root);

  assert.equal(S.queue.readJob(root, 'job-a').state, 'in_progress');

  const rows = pskipAtom.selectionRows(root);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].selectionId, 'job-a');
  assert.deepEqual(rows[0].selected, ['job-a']);
  assert.equal(rows[0].candidates.length, 1);
  assert.equal(rows[0].candidates[0].id, 'job-a');
  assert.equal(rows[0].candidates[0].tip, null);
  assert.equal(rows[0].candidates[0].disposition, 'selected');
});

// The gate half. `runGate` is driven with an injected `train` module — the same seam the
// integration world reaches through the gate-sentinel script — so a gate that exits 3 is observed
// without a repository, a train worktree or a process spawn.
test('a gate that exits 3 is INCONCLUSIVE, never PASS, and never cache credit', async () => {
  const saved = {
    runShell: S.landingTrain.runShell,
    addTrainWorktree: S.landingTrain.addTrainWorktree,
    removeTrainWorktree: S.landingTrain.removeTrainWorktree,
    linkCachePaths: S.landingTrain.linkCachePaths,
  };
  S.landingTrain.runShell = async () => ({ status: 3, signal: null });
  S.landingTrain.addTrainWorktree = () => {};
  S.landingTrain.removeTrainWorktree = () => ({ removed: true });
  S.landingTrain.linkCachePaths = () => [];
  try {
    const root = pskipAtom.tmpRoot('landing-gate-inconclusive-');
    S.state.ensureDirs(root);
    const config = { gates: [{ name: 'stub', run: 'exit 3', timeoutSeconds: 5 }], cachePaths: [] };
    const built = { train: 'train-1', base: 'base-1', tree: 'tree-1' };
    const logFile = path.join(root, 'logs', 'job-1.log');
    const result = await S.gate.runGate({
      cwd: root, dir: path.join(root, 'train'), config, job: { id: 'job-1', tip: 'tip-1' },
      built, token: 'tok', root, logFile, sourceDir: root,
    });
    assert.strictEqual(result.verdict, 'FAIL', 'an INCONCLUSIVE run is not a PASS');
    assert.strictEqual(result.reason, 'gate_inconclusive');
    assert.match(fs.readFileSync(logFile, 'utf8'),
      /\[gate\] stub: exited 3 \(INCONCLUSIVE: host\/infrastructure, no test verdict\)/);
    // The verdict store replays only PASS, and rc 3 must not become one.
    assert.strictEqual(S.gate.readCachedVerdict(root, built.tree, S.gatesHash(config.gates)), null,
      'an INCONCLUSIVE run must never be replayed from the cache');
    assert.strictEqual(JSON.parse(fs.readFileSync(S.gate.verdictFile(root, built.tree), 'utf8')).verdict, 'FAIL');
  } finally {
    Object.assign(S.landingTrain, saved);
  }
});

// The requeue-inconclusive hold and its counter.
test('requeueInconclusive holds the job for ten minutes and appends ONE gate_inconclusive row', () => {
  const root = pskipAtom.tmpRoot('landing-inconclusive-queue-');
  S.state.ensureDirs(root);
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-1', state: 'in_progress' }));
  const before = Date.now();
  const next = S.queue.requeueInconclusive(root, 'job-1', { gateLog: '/w/job-1.log' }, { gateSeconds: 1.25 });
  const after = Date.now();

  assert.strictEqual(S.queue.INCONCLUSIVE_RETRY_MS, 600000);
  assert.strictEqual(S.queue.INCONCLUSIVE_MAX_ATTEMPTS, 6);
  assert.strictEqual(next.state, 'queued');
  assert.strictEqual(next.inconclusiveAttempts, 1);
  assert.strictEqual(next.gateLog, '/w/job-1.log');
  assert.ok(next.retryNotBefore >= before + S.queue.INCONCLUSIVE_RETRY_MS
    && next.retryNotBefore <= after + S.queue.INCONCLUSIVE_RETRY_MS,
  `retryNotBefore ${next.retryNotBefore} is not ~now + ${S.queue.INCONCLUSIVE_RETRY_MS}`);

  const rows = pskipAtom.metricRows(root).filter((line) => line.reason === 'gate_inconclusive');
  assert.strictEqual(rows.length, 1, JSON.stringify(pskipAtom.metricRows(root)));
  assert.strictEqual(rows[0].jobId, 'job-1');
  assert.strictEqual(rows[0].from, 'in_progress');
  assert.strictEqual(rows[0].to, 'queued');
  assert.strictEqual(rows[0].gateSeconds, 1.25);
  // The held job stays in queue.json's order (a hold is not a removal).
  assert.ok(JSON.parse(fs.readFileSync(S.queue.queueFile(root), 'utf8')).order.includes('job-1'));

  // The count is ACROSS holds: a second and third rc 3 keep counting up, which is what the runner's
  // cap (`inconclusiveAttempts < INCONCLUSIVE_MAX_ATTEMPTS`) bounds.
  assert.strictEqual(S.queue.requeueInconclusive(root, 'job-1').inconclusiveAttempts, 2);
  assert.strictEqual(S.queue.requeueInconclusive(root, 'job-1').inconclusiveAttempts, 3);
  assert.strictEqual(S.queue.requeueInconclusive(root, 'job-1').inconclusiveAttempts, 4);
  assert.strictEqual(S.queue.requeueInconclusive(root, 'job-1').inconclusiveAttempts, 5);
  assert.strictEqual(S.queue.requeueInconclusive(root, 'job-1').inconclusiveAttempts, 6);
});

// The hold is honoured by peek and by take, at every site `heldByTargetMove` is, and the
// moment it is spent the job is taken with `retryNotBefore` gone and the count kept.
test('a held job is skipped by peek/take until retryNotBefore, and does not block the jobs behind it', () => {
  const root = pskipAtom.tmpRoot('landing-inconclusive-hold-');
  S.state.ensureDirs(root);
  const now = Date.now();
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-a', retryNotBefore: now + 600000, inconclusiveAttempts: 1 }));
  S.queue.enqueue(root, pskipAtom.jobRecord({ id: 'job-b' }));

  assert.deepStrictEqual(S.queue.peekRunnable(root, {}), ['job-b'], 'the held head is not runnable');
  const taken = S.queue.takeNextJob(root, {});
  assert.strictEqual(taken.id, 'job-b', 'a held job does not block the job behind it');
  // Settle job-b so the next take cannot reap it back (that reap is its own contract, not this one).
  S.queue.finishJob(root, 'job-b', { state: 'landed', reason: null });
  assert.strictEqual(S.queue.takeNextJob(root, {}), null, 'nothing else is runnable while the hold stands');
  assert.deepStrictEqual(S.queue.peekRunnable(root, {}), [], 'peek agrees with take');
  const stillHeld = S.queue.readJob(root, 'job-a');
  assert.strictEqual(stillHeld.state, 'queued');
  assert.strictEqual(S.queue.heldByNotBefore(stillHeld), true);

  // The hold expires (the test moves the clock rather than waiting ten minutes).
  S.queue.updateJob(root, 'job-a', { retryNotBefore: now - 1 });
  assert.deepStrictEqual(S.queue.peekRunnable(root, {}), ['job-a']);
  const after = S.queue.takeNextJob(root, {});
  assert.strictEqual(after.id, 'job-a');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(after, 'retryNotBefore'), false, 'taking the job spends the hold');
  assert.strictEqual(after.inconclusiveAttempts, 1, 'the attempt count is kept across holds');

  assert.strictEqual(S.queue.heldByNotBefore({ retryNotBefore: now + 1 }, now), true);
  assert.strictEqual(S.queue.heldByNotBefore({ retryNotBefore: now }, now), false);
  assert.strictEqual(S.queue.heldByNotBefore({}, now), false);
  assert.strictEqual(S.queue.heldByNotBefore(null, now), false);
});

// The runner's own guard and its exhausted-failure reason, and the batch runner's own branch.
// `bin/land.js` sits at its file-size freeze, so the guard lives in `queue.holdInconclusive` (the
// runner passes its own `progress` through) and the runner only asks and returns.
test('the runner holds up to INCONCLUSIVE_MAX_ATTEMPTS times, then fails gate_inconclusive with no triage', () => {
  const src = S.read(S.LAND_JS);
  assert.match(src, /const held = reason === 'gate_inconclusive' && queue\.holdInconclusive\(ctx\.root, job, \{ gateLog: jobGateLog \}, \{ gateSeconds \}, progress\);/);
  assert.match(src, /if \(held\) return held;/);
  assert.match(src, /const failures = \['gate_timeout', 'gate_dirtied_tree', 'gate_inconclusive'\];/,
    'an exhausted INCONCLUSIVE hold must finish with its own reason, not gate_failed');
  assert.ok(src.indexOf('queue.holdInconclusive(ctx.root, job,') < src.indexOf('await triageFailedJob('),
    'the hold is decided before base triage: a host abort names no test file to rerun');
});