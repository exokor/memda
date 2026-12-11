'use strict';
// @test-inputs: ../tools/test-gate.sh ../tools/lib-test-gate-summary.sh
// The post-merge verify speed contract:
// the deferred joins.
//
// The gate launched G0..G3 at their build sites but still JOINED G1/G2/G3 a few lines later (`wait` on
// each member), so only G0 ever really overlapped anything: wall time was still about the sum of the
// groups' slowest phases. The deferred-joins rule removes those three joins (G1 keeps its join under --full, where
// root-full's inventory really is built from G1's collected coverage) and closes the one real data
// dependency -- planned's "remaining" lists, which `run_remaining_node_owners` builds from the files
// the receipts PROVE are covered -- with two pieces:
//
//   * PREDICTED coverage: the union of the DECLARED file list of every launched G1-G3 lane, read
//     from each lane's own gate-invocation START record. planned is projected from it and starts
//     while G3 is still running.
//   * a RECONCILE TAIL: (predicted) - (proven by the real receipts), run through the same
//     per-project owner command as any other node group, one extra phase per owning project.
//
// The hard rule the two pieces exist for: nothing is dropped and the verdict is
// unchanged. `required ⊆ predicted ∪ reconcile` holds by construction, and a lane that declared
// without proving its work leaves exactly its own files in the tail.
//
// Every case below drives the REAL tools/test-gate.sh inside
// tests/helpers/gate-native-counter-fixture.js's private Git world -- real fixture files, real
// runners, the non-node phases stubbed through --phases-file. Nothing here touches this checkout's
// own gate, its queue, or ports 3456/3457.
//
// The world is the broad-shell-fallback one (CTM_GATE_PLANNER_AUTHORITY=0 plus a
// packages/installer/lib/runtime-closure-policy.json change): that is the only shape that builds ALL FIVE
// groups -- G0, G1, G2, G3 and planned -- in one run, which is what an overlap claim is about. Run
// in --commit mode, where the plan is real and the planned group exists.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeGateNativeCounterFixture } = require('../tests/helpers/gate-native-counter-fixture');
const { projectDirs } = require('../tools/lib-repo-layout.js');

const REPO_ROOT = path.join(__dirname, '..');
// Read off the layout table, never spelled: the OSS export moves this project's directory.
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
// The one ctm file the fixture's `ctm-changed` lane owns. It is a REQUIRED ctm owner (the plan's
// ctm project carries it as a contract), so it is the natural subject for both the "declared but
// not proven" reconcile case and the "make G3 last long enough to measure" case below.
const CTM_CHANGED_FILE = `${CTM_DIR}/tests-integration/ctm-legacy-a.test.js`;

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function appendPhaseOverride(world, line) {
  fs.appendFileSync(world.phasesFile, `\n${line}\n`);
}

/**
 * The transcript reduced to the rows this case claims stable: the group/phase order, the per-phase
 * rows and the verdict -- the same subset packages/ctm/tests-integration/
 * test-gate-overlap-groups.test.js pins. Timing, progress and the deferred-join-only
 * `predicted coverage:` / `SKIP reconcile-tail` lines are not part of the contract.
 */
function normalizeGateOutput(stdout) {
  const lines = [];
  for (const line of stdout.split('\n')) {
    const verdict = /^\[test-gate\] (PASS|FAIL|INCONCLUSIVE)\s+(\S+) \(/.exec(line);
    if (verdict) {
      lines.push(`[test-gate] ${verdict[1]} ${verdict[2]}`);
      continue;
    }
    if (/^\[test-gate\] (>>> |group |--- summary ---|VERDICT: )/.test(line)) {
      lines.push(line);
      continue;
    }
    if (/^\[test-gate\] total: /.test(line)) lines.push('[test-gate] total: <wall>');
  }
  return lines.join('\n');
}

function groupLines(stdout) {
  return stdout.split('\n').filter((line) => line.startsWith('[test-gate] group '));
}

/**
 * The groups the scheduler actually LAUNCHED, in launch order. `groupLines` above prints a header
 * only for a group with more than one member (so a one-member `planned` group has none), which is
 * exactly why the launch lines -- one per group, whatever its size -- are the ones that prove all
 * five groups were built.
 */
function launchedGroups(stdout) {
  return stdout.split('\n')
    .map((line) => /^\[test-gate\] launched group (\S+):/.exec(line))
    .filter(Boolean)
    .map((match) => match[1]);
}

/** `{G0: {start, end}, ...}` from the scheduler's own span lines, absent groups omitted. */
function overlapSpans(stdout) {
  const spans = {};
  for (const line of stdout.split('\n')) {
    const match = /^\[test-gate\] overlap span group=(\S+) start_ms=(\d+) end_ms=(\d+)$/.exec(line);
    if (match) spans[match[1]] = { start: Number(match[2]), end: Number(match[3]) };
  }
  return spans;
}

function verdictOf(stdout) {
  const match = /^\[test-gate\] VERDICT: (\S+)/m.exec(stdout);
  assert.ok(match, `no VERDICT line in:\n${stdout.slice(-2000)}`);
  return match[1];
}

/**
 * The fixture world is its own HOST, not a tenant of this run: its nested gate's Node phases must
 * claim their slots from a broker INSIDE the world instead of from the reservation this test file
 * itself inherited (an empty string is ABSENCE to both decoders). Nesting against that reservation
 * starves them until the 120 s admission budget aborts them.
 */
function isolatedSlotEnv(world) {
  return {
    CTM_TEST_HOST_TMPDIR: world.tempRoot,
    CTM_TEST_BROKER_CONTEXT: '',
    CTM_TEST_BROKER_DIR: '',
    CTM_TEST_BROKER_PROTOCOL_VERSION: '',
    CTM_TEST_SLOT_RESERVATION: '',
  };
}

/**
 * A world whose ONE run builds all five groups: a packages/installer/lib/runtime-closure-policy.json
 * change puts the gate in its broad shell-class fallback (PLAN_BUILT=1 with PLAN_EXECUTION=0), so
 * ctm-changed / memda-changed are selected and planned still has work of its own.
 */
function makeBroadWorld(t, overlap) {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  world.writeChanges({ legacy: true, closurePolicy: true });
  appendPhaseOverride(world, 'export CTM_GATE_PLANNER_AUTHORITY=0');
  appendPhaseOverride(world, `export CTM_GATE_OVERLAP_GROUPS=${overlap ? 1 : 0}`);
  return world;
}

async function runBroad(t, overlap, label, extra = () => {}, extraEnv = {}) {
  const world = makeBroadWorld(t, overlap);
  extra(world);
  const result = await world.runGate(label, ['--commit', '--no-cache'], { ...isolatedSlotEnv(world), ...extraEnv });
  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  world.cleanupSafe = true;
  return { world, result };
}

/**
 * G3's ctm lane, with a real `node --test` body that reports the same counter and requires the same
 * modules as the fixture's own generated file, but sleeps first. Without it G3 lasts about as long
 * as the one-off projection walk that now runs before planned is launched (~3 s each), which would
 * make "planned started before G3 ended" a coin flip. With it the claim is measured with seconds of
 * margin, and the lane is still the real runner over a real file.
 */
function slowCtmLaneSource(counterPath, sleepMs) {
  return `'use strict';
const fs = require('node:fs');
const test = require('node:test');
require('../lib/legacy');
require('../server');
const counterPath = ${JSON.stringify(counterPath)};
let count = 0;
try { count = Number(fs.readFileSync(counterPath, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
count += 1;
fs.writeFileSync(counterPath, String(count));
test('native gate counter body runs once per intended owner', async () => {
  await new Promise((resolve) => setTimeout(resolve, ${sleepMs}));
  if (count === 2) throw new Error('native gate counter observed a repeated body');
});
`;
}

/**
 * The reconcile lane: a valid gate-invocation START record claiming one REQUIRED ctm file, then exit 0
 * with no completion record -- exactly the state of a lane that died between declaring its work and
 * finishing it. The declaration is what predicted coverage sees; the missing completion is what
 * leaves the file to the reconcile tail.
 */
const DECLARE_WITHOUT_COMPLETING = `
node -e '
const fs = require("node:fs");
const path = require("node:path");
const dir = process.argv[1];
const request = JSON.parse(fs.readFileSync(path.join(dir, "request.json"), "utf8"));
const record = {
  version: 1,
  invocationId: request.invocationId,
  producerPid: process.pid,
  projectRoot: path.join(request.repoRoot, process.argv[2]),
  requestedFiles: [process.argv[3]],
};
fs.writeFileSync(path.join(dir, "started.json"), JSON.stringify(record) + "\\n", { mode: 0o600 });
' "$1" ${shQuote(CTM_DIR)} ${shQuote(CTM_CHANGED_FILE)}
exit 0
`;

// ─── every group launches as soon as it is built ────────────────────────────────────────

test('the planned group starts before G3 ends (the G1-G3 joins are deferred)', async (t) => {
  const { world, result } = await runBroad(t, true, 'deferred-on', (w) => {
    fs.writeFileSync(
      path.join(w.repoRoot, ...CTM_CHANGED_FILE.split('/')),
      slowCtmLaneSource(w.counterPaths.ctmIntegration, 6000),
    );
  });
  assert.equal(result.status, 0, result.stdout.slice(-3000));

  // The mode really is the five-group one -- otherwise this test would prove nothing about G3.
  assert.deepEqual(launchedGroups(result.stdout), ['G0', 'G1', 'G2', 'G3', 'planned'], result.stdout);

  const spans = overlapSpans(result.stdout);
  for (const group of ['G0', 'G1', 'G2', 'G3', 'planned']) {
    assert.ok(spans[group], `no overlap span for ${group} in:\n${result.stdout}`);
  }

  // The rule's own claim: planned is launched (and its projection done) while G3 is still running, i.e.
  // it did NOT wait for the G3 join. G2/G3 are likewise built without waiting for G1/G2.
  assert.ok(spans.planned.start < spans.G3.end, `planned must start before G3 ends: ${JSON.stringify(spans)}`);
  assert.ok(spans.G2.start < spans.G1.end, `G2 must start before G1 ends: ${JSON.stringify(spans)}`);
  assert.ok(spans.G3.start < spans.G2.end, `G3 must start before G2 ends: ${JSON.stringify(spans)}`);

  // Nothing was degraded to get there: the run is still a clean PASS and every owner ran once.
  assert.equal(verdictOf(result.stdout), 'PASS', result.stdout.slice(-3000));
  const counters = Object.entries(world.readCounters());
  assert.deepEqual(counters.filter(([, count]) => count > 1), [], 'no owner may run twice');
  for (const id of ['rootRelease', 'sharedUnit', 'createUnit', 'ctmUnit', 'ctmIntegration', 'memdaUnit', 'memdaIntegration', 'createE2e']) {
    assert.equal(world.readCounter(id), 1, `${id} must run exactly once:\n${result.stdout.slice(-2000)}`);
  }
  // With nothing left over, the tail is a printed skip, never a silent gap.
  assert.match(result.stdout, /^\[test-gate\] SKIP reconcile-tail \(0 files\)$/m, result.stdout);
});

// ─── a declared-but-unproven file is picked up by the reconcile tail ────────────────────

test('a file a launched lane declared but did not prove is run by the reconcile tail', async (t) => {
  const { world, result } = await runBroad(t, true, 'deferred-declare', (w) => {
    appendPhaseOverride(w, `PHASE_CMD_ctm_changed=${shQuote(DECLARE_WITHOUT_COMPLETING)}`);
  });
  // Exit 3: the lane's records are incomplete, so the run is INCONCLUSIVE -- see the verdict below.
  assert.equal(result.status, 3, result.stdout.slice(-3000));

  // The declaration fed the prediction (so planned did not wait for the lane) ...
  assert.match(result.stdout, /^\[test-gate\] predicted coverage: \d+ declared file\(s\)/m, result.stdout);
  // ... the missing completion left exactly that file in the reconcile set ...
  assert.match(result.stdout, /^\[test-gate\] reconcile-tail: 1 declared file\(s\)/m, result.stdout);
  assert.match(result.stdout, /^\[test-gate\] >>> reconcile-tail-ctm$/m, result.stdout);
  assert.match(result.stdout, /^\[test-gate\] PASS {2}reconcile-tail-ctm \(/m, result.stdout);
  // ... and it really ran, exactly once, through the same owner command planned would have used.
  assert.equal(world.readCounter('ctmIntegration'), 1, result.stdout.slice(-3000));
  assert.deepEqual(Object.entries(world.readCounters()).filter(([, count]) => count > 1), []);

  // A lane that declared without proving its work is genuinely unproven, so the run cannot read as
  // PASS: the change moved the gate to the verdict, it did not remove it.
  assert.equal(verdictOf(result.stdout), 'INCONCLUSIVE', result.stdout.slice(-3000));
  assert.match(result.stdout, /^\[test-gate\] INCONCLUSIVE {2}node-evidence-G3 /m, result.stdout);
});

// ─── overlap ON and OFF stay the same run ───────────────────────────────────────────────

test('deferred joins keep overlap ON and OFF byte-identical', async (t) => {
  const on = await runBroad(t, true, 'identity-on');
  const off = await runBroad(t, false, 'identity-off');
  assert.equal(on.result.status, 0, on.result.stdout.slice(-3000));
  assert.equal(off.result.status, 0, off.result.stdout.slice(-3000));

  // Both runs are the five-group shape (the OFF run builds the same groups sequentially, so only the
  // ON run has launch lines), and both really ran the planned group's own owner.
  assert.deepEqual(launchedGroups(on.result.stdout), ['G0', 'G1', 'G2', 'G3', 'planned'], on.result.stdout);
  assert.deepEqual(launchedGroups(off.result.stdout), [], 'the OFF run never goes through the scheduler');
  for (const run of [on, off]) {
    assert.match(run.result.stdout, /^\[test-gate\] PASS {2}create-memda-selected \(/m, run.result.stdout);
  }

  assert.deepEqual(groupLines(normalizeGateOutput(off.result.stdout)), groupLines(normalizeGateOutput(on.result.stdout)),
    "the flag at 0 keeps today's group order");
  assert.equal(normalizeGateOutput(off.result.stdout), normalizeGateOutput(on.result.stdout),
    'the whole transcript is unchanged by the flag');
  assert.equal(verdictOf(on.result.stdout), 'PASS', on.result.stdout.slice(-3000));
  assert.equal(verdictOf(off.result.stdout), 'PASS', off.result.stdout.slice(-3000));

  // The evidence inside that identity: the ON run projected planned from the declaration and
  // ran the tail (empty here); the OFF run never took the predicted path at all.
  assert.match(on.result.stdout, /^\[test-gate\] predicted coverage: \d+ declared file\(s\)/m, on.result.stdout);
  assert.doesNotMatch(off.result.stdout, /predicted coverage|reconcile-tail/, off.result.stdout);

  // Same owners, same counts: the reordering ran nothing twice and dropped nothing.
  assert.deepEqual(off.world.readCounters(), on.world.readCounters());
  assert.deepEqual(Object.entries(on.world.readCounters()).filter(([, count]) => count > 1), []);
});

// ─── an earlier group's failure is caught at the verdict, not only at the launch ─────────

test('a G1 lane that turns out INCONCLUSIVE makes the verdict INCONCLUSIVE', async (t) => {
  // release-contracts exits 3 -- the gate's infrastructure-unknown code. In the old gate the G1
  // join happened before G2 was built, so the failure stopped the later groups from launching.
  const on = await runBroad(t, true, 'g1-inconclusive-on', (world) => {
    appendPhaseOverride(world, "PHASE_CMD_release_contracts='exit 3'");
  });
  assert.equal(on.result.status, 3, on.result.stdout.slice(-3000));
  assert.equal(verdictOf(on.result.stdout), 'INCONCLUSIVE', on.result.stdout.slice(-3000));
  const failing = /^\[test-gate\] VERDICT: INCONCLUSIVE \((.*)\)$/m.exec(on.result.stdout);
  assert.ok(failing, on.result.stdout.slice(-2000));
  assert.ok(failing[1].split(' ').includes('release-contracts'), `release-contracts must be named: ${failing[1]}`);

  // The same world with the joins back in their old place reaches the same verdict.
  const off = await runBroad(t, false, 'g1-inconclusive-off', (world) => {
    appendPhaseOverride(world, "PHASE_CMD_release_contracts='exit 3'");
  });
  assert.equal(verdictOf(off.result.stdout), 'INCONCLUSIVE', off.result.stdout.slice(-3000));
});

// ─── a late lane declaration must not misfire the deferred validation ────────────────

test('a late lane declaration still PASSes instead of inventing a node-evidence row', async (t) => {
  // CTM_GATE_DECLARATION_WAIT_S=0 makes the predicted-coverage read give up at once, so
  // run_remaining_node_owners takes its documented fallback: JOIN every launched group, then project
  // planned from the receipts (the sequential contract).
  //
  // Before this change, overlap_join_deferred_groups joined G1 and VALIDATED it while G2 and G3 were
  // still unjoined. overlap_validate_group walks NODE_INVOCATION_PHASES from its group's own start to
  // the END of the array, so G1 read ctm-unit/memda-unit/ctm-changed/memda-changed -- whose `.rc`
  // receipts only exist once their own join has waited for them -- as "expected Node phase did not
  // join". That bogus UNKNOWN latched NODE_EVIDENCE_VALID=0 and skipped the whole planned group with
  // "remaining owner group was not fully prepared", turning one late declaration into four rows.
  const { world, result } = await runBroad(t, true, 'late-declaration', () => {}, {
    CTM_GATE_DECLARATION_WAIT_S: '0',
  });
  assert.equal(result.status, 0, result.stdout.slice(-3000));

  // The fallback really is the path under test, and every group was still built.
  assert.match(
    result.stdout,
    /^\[test-gate\] predicted coverage unavailable; joining the launched groups before projection$/m,
    result.stdout,
  );
  assert.deepEqual(launchedGroups(result.stdout), ['G0', 'G1', 'G2', 'G3', 'planned'], result.stdout);

  // No group is validated against another group's unjoined phases ...
  assert.doesNotMatch(result.stdout, /expected Node phase did not join/, result.stdout);
  assert.doesNotMatch(result.stdout, /remaining owner group was not fully prepared/, result.stdout);
  assert.doesNotMatch(result.stdout, /node-evidence-G1/, result.stdout);

  // ... and the fallback is not a smaller run: the planned group runs its owner, exactly once.
  assert.equal(verdictOf(result.stdout), 'PASS', result.stdout.slice(-3000));
  assert.match(result.stdout, /^\[test-gate\] PASS {2}create-memda-selected \(/m, result.stdout);
  assert.equal(world.readCounter('createE2e'), 1, result.stdout.slice(-2000));
  assert.deepEqual(Object.entries(world.readCounters()).filter(([, count]) => count > 1), []);
});

// ─── a phase prepared but never started is not collected as a producer ────────────────

test('a prepared-but-never-started phase is reported not-run, not collected as a producer', async (t) => {
  // release-contracts exits 3, so its lane dies before the runner can publish a start record: its
  // invocation directory holds request.json alone. NODE_EVIDENCE_VALID then goes 0, and
  // run_remaining_node_owners aborts the planned group AFTER preparing its `<project>-selected`
  // phases -- which were never launched either, so their directories hold request.json alone too.
  //
  // Before this change, every coverage collection handed those directories to tools/test-gate-coverage.js,
  // whose validateStarted refuses a missing start record. One refusal then read as "Node producer
  // records are incomplete or invalid" for G2 and G3 and as "all-project coverage projection failed"
  // for the planned projection -- rows about phases whose own records were fine -- and the prepared
  // phases themselves were never reported at all.
  const { world, result } = await runBroad(t, true, 'prepared-not-started', (w) => {
    appendPhaseOverride(w, "PHASE_CMD_release_contracts='exit 3'");
  });

  // The run cannot read as PASS: the lane really failed and the prepared phases really never ran.
  assert.equal(result.status, 3, result.stdout.slice(-3000));
  assert.equal(verdictOf(result.stdout), 'INCONCLUSIVE', result.stdout.slice(-3000));
  assert.match(result.stdout, /^\[test-gate\] INCONCLUSIVE {2}release-contracts \(/m, result.stdout);

  // The prepared phase is named and reported not-run, in the same form every never-ran phase gets.
  assert.match(
    result.stdout,
    /^\[test-gate\] INCONCLUSIVE {2}create-memda-selected \(test verdict UNKNOWN: [^)]*not run: invocation was prepared but never started\)/m,
    result.stdout,
  );

  // No collector blames its own producers for a directory that was never started, and no projection
  // is blamed for the missing start record.
  assert.doesNotMatch(result.stdout, /Node producer records are incomplete or invalid/, result.stdout);
  assert.doesNotMatch(result.stdout, /all-project coverage projection failed/, result.stdout);

  // Nothing ran twice, and the phase the abort skipped ran zero times.
  assert.equal(world.readCounter('createE2e'), 0, result.stdout.slice(-2000));
  assert.deepEqual(Object.entries(world.readCounters()).filter(([, count]) => count > 1), []);
});
