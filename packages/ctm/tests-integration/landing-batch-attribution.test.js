'use strict';
// (`decideFailedBatch`/`ejectMembers`, "main-green invariant"): a FAILED batch is ATTRIBUTED
// before it is halved.
//
// Two layers, deliberately:
//   * `decideFailedBatch` is PURE — one log, one selection, the batch's members and rounds — so every
//     rule in is asserted here without a repository, a gate or a clock;
//   * the runner cases drive a REAL batch through `bin/land.js` on a scratch repository with a scripted
//     gate (the harness `tests-integration/landing-queue.test.js` already uses), so the wiring — eject,
//     requeue-as-one-group, re-gate, the metrics rows — is observed end to end rather than mocked.
//
// The scripted gate writes the two artifacts a real gate writes: a `[run-hermetic] FAILED (N file(s)):`
// block in its log (what `train.failedFilesFromLog` parses) and the `--selection-out` JSON of
// `tools/test-plan.js --json` rows (`{ file, reasons: [{ via }] }`, the only shape `attribute()` can read
// paths from). Nothing here runs this repository's own suite.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const queue = require('../lib/landing/queue');
const batchRunner = require('../lib/landing/batch-runner');
const state = require('../lib/landing/state');
const gate = require('../lib/landing/gate');
const landingTrain = require('../lib/landing/train');
const landingWindow = require('../lib/landing/window');
const { createWorldRegistry } = require('../tests/helpers/landing-world');

const {
  mkTmp, mkWorld, makeBranch, branchWith, seedJob, addWorktree, landAsync, payloadOf, landingDir,
  jobs, jobById, queueOrder, metricLines, batchRows, waitBatchRows, waitAllTerminal, waitNoRunner,
  gateCount, seedWindow, readWindowSize, runOk, cleanup, killChildren, waitUntil, TERMINAL,
} = createWorldRegistry();

// This suite drives the GATE-FIRST batch ladder directly (multi-member trains, bisection, attribution).
// Under LAND_FIRST (default ON) a gate-first fallback train is a singleton,
// so the switch is pinned OFF for this file, as the other gate-first suites do.
let savedLandFirst;
before(() => {
  savedLandFirst = process.env.LAND_FIRST;
  process.env.LAND_FIRST = '0';
});

afterEach(async () => {
  await killChildren();
});

after(async () => {
  if (savedLandFirst === undefined) delete process.env.LAND_FIRST; else process.env.LAND_FIRST = savedLandFirst;
  await cleanup();
});

// the gate log prints runner-relative paths and names its project in the block label, so a
// `run-hermetic` row is `packages/agent/tests/fixture.test.js` repo-root relative. The directory comes from the
// ONE layout table (`packages/agent` in the OSS export), never from a literal here.
const { resolveRepoRoot, resolveAgentDir } = require('@memda/shared/repo-root');
// REPO-RELATIVE (`memda` in tools, `packages/agent` in the export) -- a basename would read `agent`.
const AGENT_DIR = path.relative(resolveRepoRoot(__dirname), resolveAgentDir(__dirname)).split(path.sep).join('/');
const FIXTURE_TEST = `${AGENT_DIR}/tests/fixture.test.js`;

// --- the scripted gate ---------------------------------------------------------------------------

// Every scripted gate counts itself in `$LAND_SENTINEL_DIR/gate-count` (what `gateCount()` reads), so
// "one eject round and one re-gate" is counted rather than inferred.
function countLines() {
  return [
    'count="$LAND_SENTINEL_DIR/gate-count"',
    'n=$(cat "$count" 2>/dev/null || echo 0)',
    "printf '%s\\n' \"$((n + 1))\" > \"$count\"",
  ];
}

// The FAILED block, exactly the shape tools/test-runner-adapter.js prints.
const FAILED_BLOCK = "printf '\\n[run-hermetic] FAILED (1 file(s)):\\n  - tests/fixture.test.js: fixture failure\\n'";

// A gate that FAILS when one of `cases`' conditions holds, writing that case's selection to the file
// gate.js hands it. Cases are tried in order, so a case can be written for "the train still carries the
// first culprit" and another for "the remainder carries the second" — which is what needs to FAIL
// twice on DIFFERENT evidence. The selection is a quoted heredoc, so nothing in the JSON is expanded.
function scriptedGate(cases) {
  const lines = ['#!/bin/sh', '# fixture gate — never this repository’s own suite.', ...countLines()];
  cases.forEach((item, index) => {
    lines.push(`${index === 0 ? 'if' : 'elif'} ${item.condition}; then`);
    lines.push('  cat > "$LAND_SELECTION_OUT" <<\'JSON\'');
    lines.push(JSON.stringify(item.selection));
    lines.push('JSON');
    lines.push(`  ${FAILED_BLOCK}`);
    lines.push('  exit 1');
  });
  lines.push('fi', 'exit 0', '');
  return lines.join('\n');
}

function failGate(condition, selection) {
  return scriptedGate([{ condition, selection }]);
}

// The one failing test, selected by the changed path the gate names.
function selectionNaming(...vias) {
  return [{ file: 'tests/fixture.test.js', reasons: vias.map((via) => ({ via })) }];
}

function mkAttrWorld(script) {
  const dir = mkTmp('landing-attr-');
  const gateFile = path.join(dir, 'gate.sh');
  fs.writeFileSync(gateFile, script);
  const world = mkWorld({ gateRun: `/bin/sh ${gateFile}` });
  world.gateFile = gateFile;
  return world;
}

// Four members, each carrying exactly one file — a1.txt, a2.txt, a3.txt (seeded) and a4.txt (the real
// `land submit` that starts the runner). The seeded three are in the queue before the runner's FIRST
// `takeNextBatch`, which is what makes the batch of four deterministic.
async function fourMemberBatch(script, submitEnv = {}) {
  const world = mkAttrWorld(script);
  seedWindow(world, 4);
  const seeded = [];
  const files = { b1: 'a1.txt', b2: 'a2.txt', b3: 'a3.txt' };
  for (const name of Object.keys(files)) {
    const tip = branchWith(world.repo, name, files[name], `${name}\n`);
    seeded.push(seedJob(world, { branch: name, tip, atMs: Date.now() - 20000 + seeded.length * 1000 }));
  }
  const wt = path.join(world.dir, 'wt-b4');
  makeBranch(world.repo, 'b4', { 'a4.txt': 'four\n' }, 'b4: add a4');
  addWorktree(world.repo, wt, 'b4');
  const submit = await landAsync(world, wt, ['submit', '--json'], submitEnv);
  assert.strictEqual(submit.code, 0, submit.err);
  return { world, a: seeded[0].id, b: seeded[1].id, c: seeded[2].id, d: payloadOf(submit).jobId };
}

function stateById(world) {
  return new Map(jobs(world).map((job) => [job.id, job]));
}

// Two members: a1.txt (seeded) and a2.txt (the real `land submit`). Both files can be named by one
// selection row, which is the "every member is implicated" case — nothing is left to re-gate.
async function twoMemberBatch(script) {
  const world = mkAttrWorld(script);
  seedWindow(world, 2);
  const seeded = seedJob(world, { branch: 't1', tip: branchWith(world.repo, 't1', 'a1.txt', 'one\n'), atMs: Date.now() - 20000 });
  const wt = path.join(world.dir, 'wt-t2');
  makeBranch(world.repo, 't2', { 'a2.txt': 'two\n' }, 't2: add a2');
  addWorktree(world.repo, wt, 't2');
  const submit = await landAsync(world, wt, ['submit', '--json'], {});
  assert.strictEqual(submit.code, 0, submit.err);
  return { world, first: seeded.id, second: payloadOf(submit).jobId };
}

// ================================================================================================
// `decideFailedBatch` — the rule table, pure
// ================================================================================================

const LOG_ONE_FAILURE = `\n[run-hermetic] FAILED (1 file(s)):\n  - tests/fixture.test.js: fixture failure\n`;
const LOG_LINT_ONLY = '[test-gate] >>> ctm-lint\n[lint-parallel] FAIL node ../bin/test-file-count-lint.js --config lint/x.json (64ms)\n';
// Every decision now carries the failure identities it was made from.
// The rule-table cases below compare the decision WITHOUT them and assert the identities separately, so
// each case still pins exactly one rule.
// The two pre-evidence rules (attribution off, second failure) return before the log is read, so they
// carry none; any decision that does carry them carries an array.
function omitIdentities(decision) {
  const { identities, ...rest } = decision;
  if (identities !== undefined) assert.ok(Array.isArray(identities), 'identities, when present, is an array');
  return rest;
}
const MEMBERS = [
  { id: 'j-a', paths: ['a1.txt'] },
  { id: 'j-b', paths: ['a2.txt'] },
  { id: 'j-c', paths: ['a3.txt'] },
];
const SELECT_C = selectionNaming('a3.txt');

describe('the FAIL rule table (decideFailedBatch)', () => {
  test('attribution off is `bisect/disabled`, whatever the evidence says', () => {
    assert.deepStrictEqual(
      omitIdentities(batchRunner.decideFailedBatch({ selection: SELECT_C, logText: LOG_ONE_FAILURE, members: MEMBERS, rounds: {}, attributeEnabled: false })),
      { action: 'bisect', reason: 'disabled' });
  });

  test('a batch that already ejected once bisects — `second_failure`, never a second eject', () => {
    assert.deepStrictEqual(
      omitIdentities(batchRunner.decideFailedBatch({ selection: SELECT_C, logText: LOG_ONE_FAILURE, members: MEMBERS, rounds: { ejectUsed: true }, attributeEnabled: true })),
      { action: 'bisect', reason: 'second_failure' });
  });

  test('a lint failure with no test file to rerun is `bisect/lint` (lint is never attributed)', () => {
    assert.deepStrictEqual(
      omitIdentities(batchRunner.decideFailedBatch({ selection: SELECT_C, logText: LOG_LINT_ONLY, members: MEMBERS, rounds: {}, attributeEnabled: true })),
      { action: 'bisect', reason: 'lint' });
    const { identities } = batchRunner.decideFailedBatch({ selection: SELECT_C, logText: LOG_LINT_ONLY, members: MEMBERS, rounds: {}, attributeEnabled: true });
    assert.deepStrictEqual(identities.map((id) => [id.kind, id.phase, id.key]),
      [['lint', 'ctm-lint', 'node ../bin/test-file-count-lint.js --config lint/x.json']]);
  });

  test('a log that names no test file at all is `bisect/no_failing_files`', () => {
    assert.deepStrictEqual(
      omitIdentities(batchRunner.decideFailedBatch({ selection: SELECT_C, logText: '$ /bin/sh gate.sh\n[gate] sentinel: exited 1\n', members: MEMBERS, rounds: {}, attributeEnabled: true })),
      { action: 'bisect', reason: 'no_failing_files' });
  });

  test('no selection record at all is `bisect/ambiguous` — `[]` is never read as "somebody else"', () => {
    assert.deepStrictEqual(
      omitIdentities(batchRunner.decideFailedBatch({ selection: null, logText: LOG_ONE_FAILURE, members: MEMBERS, rounds: {}, attributeEnabled: true })),
      { action: 'bisect', reason: 'ambiguous' });
  });

  test('a selection that cannot place the failing test is `bisect/ambiguous` (the gate’s own counts record)', () => {
    // The gate’s `--selection-out` is not always the plan’s row shape: its counts record is a real
    // artifact (`lib/landing/gate.js`), and `attribute()` answers `[]` for it rather than inventing a
    // test -> path mapping.
    const counts = { contract: 1, files: { required: 3 }, selected: 3 };
    assert.deepStrictEqual(
      omitIdentities(batchRunner.decideFailedBatch({ selection: counts, logText: LOG_ONE_FAILURE, members: MEMBERS, rounds: {}, attributeEnabled: true })),
      { action: 'bisect', reason: 'ambiguous' });
  });

  test('a failing test no member owns is `bisect/ambiguous`', () => {
    const selection = selectionNaming('nobody-owns-this.txt');
    assert.deepStrictEqual(
      omitIdentities(batchRunner.decideFailedBatch({ selection, logText: LOG_ONE_FAILURE, members: MEMBERS, rounds: {}, attributeEnabled: true })),
      { action: 'bisect', reason: 'ambiguous' });
  });

  test('one member’s file selected the failing test — that member is ejected, the rest re-gated once', () => {
    const decision = batchRunner.decideFailedBatch({
      selection: SELECT_C, logText: LOG_ONE_FAILURE, members: MEMBERS, rounds: {}, attributeEnabled: true,
    });
    assert.deepStrictEqual(omitIdentities(decision), {
      action: 'eject',
      ejected: ['j-c'],
      remaining: ['j-a', 'j-b'],
      failing: [FIXTURE_TEST],
    });
  });

  test('two members’ files selected the same failing test — both are named', () => {
    const decision = batchRunner.decideFailedBatch({
      selection: selectionNaming('a1.txt', 'a3.txt'),
      logText: LOG_ONE_FAILURE,
      members: MEMBERS,
      rounds: {},
      attributeEnabled: true,
    });
    assert.strictEqual(decision.action, 'eject');
    assert.deepStrictEqual(decision.ejected, ['j-a', 'j-c']);
    assert.deepStrictEqual(decision.remaining, ['j-b']);
  });

  test('attribution covering EVERY member ejects them all and leaves nothing to re-gate', () => {
    const decision = batchRunner.decideFailedBatch({
      selection: selectionNaming('a3.txt'),
      logText: LOG_ONE_FAILURE,
      members: [MEMBERS[2]],
      rounds: {},
      attributeEnabled: true,
    });
    assert.deepStrictEqual(omitIdentities(decision), { action: 'eject', ejected: ['j-c'], remaining: [], failing: [FIXTURE_TEST] });
  });

  test('a member that CHANGED the failing test owns it (the attribute() contract, unchanged)', () => {
    // The selection names a path NOBODY changed, so the only way the failing test can be placed is by
    // the test file itself — the member that changed it owns the failure.
    const decision = batchRunner.decideFailedBatch({
      selection: selectionNaming('a9-nobody-changed-this.txt'),
      logText: LOG_ONE_FAILURE,
      members: [{ id: 'j-t', paths: [FIXTURE_TEST] }, MEMBERS[0]],
      rounds: {},
      attributeEnabled: true,
    });
    assert.deepStrictEqual(decision.ejected, ['j-t']);
    assert.deepStrictEqual(decision.remaining, ['j-a']);
  });
});

// ================================================================================================
// metrics — reading an append-only log while ANOTHER process is appending it
// ================================================================================================
//
// `metricLines` reads `landing/metrics/<date>.jsonl` while the detached runner appends it
// (`queue.js#appendMetric`: one newline-terminated line per `fs.appendFileSync`, the newline being part
// of the same write). The regression pinned here: the reader used to parse the file's last, still
// unterminated fragment, so a poll that caught the runner mid-append threw a JSON syntax error
// and failed the case instead of waiting a moment longer. The whole rule is three facts: finished records are
// read, an unfinished tail is not a record yet, and a malformed FINISHED line is never excused.

describe('metrics: a log read while it is being appended', () => {
  const FIRST = { contract: 1, jobId: 'j-1', from: 'queued', to: 'in_progress', at: '2026-11-08T00:00:00.000Z' };
  const SECOND = { contract: 2, event: 'batch', batchId: 'b-1', verdict: 'FAIL', members: ['j-1', 'j-2'] };

  // A world whose only content is the metrics directory: this case is about the READER's framing rule,
  // so no repository, queue or runner has to exist. `mkTmp` puts it under os.tmpdir().
  function metricsWorld() {
    const dir = mkTmp('landing-metrics-');
    const repo = path.join(dir, 'repo');
    const metrics = path.join(repo, '.git', 'landing', 'metrics');
    fs.mkdirSync(metrics, { recursive: true });
    return { world: { repo }, file: path.join(metrics, '2026-11-08.jsonl') };
  }

  test('a finished record is read, an unterminated final append is not, and finishing that append exposes it', () => {
    const { world, file } = metricsWorld();
    const second = `${JSON.stringify(SECOND)}\n`;
    fs.appendFileSync(file, `${JSON.stringify(FIRST)}\n`);
    fs.appendFileSync(file, second.slice(0, 20));
    assert.deepStrictEqual(metricLines(world), [FIRST], 'a prefix of the record being written is not a record');

    fs.appendFileSync(file, second.slice(20));
    assert.deepStrictEqual(metricLines(world), [FIRST, SECOND], 'the next read sees the completed line');
  });

  test('a file holding nothing but the first partial append yields no records at all', () => {
    const { world, file } = metricsWorld();
    fs.appendFileSync(file, `${JSON.stringify(SECOND)}\n`.slice(0, 12));
    assert.deepStrictEqual(metricLines(world), []);
  });

  test('a malformed COMPLETE record still throws — the fragment exemption never covers a finished line', () => {
    const { world, file } = metricsWorld();
    fs.appendFileSync(file, `${JSON.stringify(FIRST)}\n`);
    fs.appendFileSync(file, '{"contract":1,"jobId":\n');
    fs.appendFileSync(file, `${JSON.stringify(SECOND)}\n`);
    assert.throws(() => metricLines(world), SyntaxError);
  });
});

// ================================================================================================
// `ejectMembers` — the queue transition, on a real landing directory
// ================================================================================================

describe('ejectMembers', () => {
  function twoJobs() {
    const world = mkWorld();
    const first = seedJob(world, { branch: 'k1', tip: branchWith(world.repo, 'k1', 'k1.txt', 'one\n') });
    const second = seedJob(world, { branch: 'k2', tip: branchWith(world.repo, 'k2', 'k2.txt', 'two\n') });
    return { world, first, second };
  }

  test('the named member is HELD gate_failed in place with its evidence, and ONE batch row records it', () => {
    const { world, first, second } = twoJobs();
    const root = path.join(world.repo, '.git', 'landing');
    const results = queue.ejectMembers(root, [first.id], {
      batchId: 'b-fixture',
      failingFiles: [FIXTURE_TEST],
      attribution: [first.id],
      members: [first.id, second.id],
      logFile: '/tmp/fixture.log',
      gateSeconds: 3,
      windowBefore: 4,
      windowAfter: 4,
    });

    assert.strictEqual(results.length, 1);
    const job = jobById(world, first.id);
    // a non-sync attributed member is held in place for its
    // submitter to fix (it keeps its position), not ended `failed`.
    assert.strictEqual(job.state, 'queued');
    assert.strictEqual(job.hold.reason, 'gate_failed');
    assert.deepStrictEqual(job.hold.failing, [FIXTURE_TEST]);
    assert.strictEqual(job.hold.log, '/tmp/fixture.log');
    assert.strictEqual(job.hold.by, 'attribution');
    assert.ok(queueOrder(world).includes(first.id), 'a held member keeps its place in the queue');
    assert.ok(queueOrder(world).includes(second.id), 'and nobody else was touched');

    const rows = metricLines(world).filter((line) => line.event === 'batch');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].reason, 'attributed');
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.deepStrictEqual(rows[0].ejected, [first.id]);
    assert.deepStrictEqual(rows[0].members, [first.id, second.id]);
    assert.deepStrictEqual(rows[0].failingFiles, [FIXTURE_TEST]);
    assert.strictEqual(rows[0].windowBefore, 4);
    assert.strictEqual(rows[0].windowAfter, 4, 'an attribution never halves the window');
  });

  test('a SYNC member keeps the terminal failed/attributed verdict (exclusion)', () => {
    const { world, first, second } = twoJobs();
    const root = path.join(world.repo, '.git', 'landing');
    queue.updateJob(root, first.id, { kind: 'sync' });
    queue.ejectMembers(root, [first.id], {
      batchId: 'b-sync', failingFiles: [FIXTURE_TEST], attribution: [first.id], members: [first.id, second.id],
      logFile: '/tmp/fixture.log', gateSeconds: 3, windowBefore: 4, windowAfter: 4,
    });
    const job = jobById(world, first.id);
    assert.strictEqual(job.state, 'failed');
    assert.strictEqual(job.reason, 'attributed');
    assert.strictEqual(job.verdict, 'FAIL');
    assert.strictEqual(job.hold, undefined);
    assert.ok(!queueOrder(world).includes(first.id), 'a failed sync member is out of the queue');
  });

  test('a member already settled is left alone (the queue writer only ever moves its own jobs)', () => {
    const { world, first, second } = twoJobs();
    const root = path.join(world.repo, '.git', 'landing');
    queue.finishJob(root, second.id, { state: 'landed' });
    queue.ejectMembers(root, [first.id, second.id], { batchId: 'b-fixture', failingFiles: [FIXTURE_TEST] });
    assert.strictEqual(jobById(world, second.id).state, 'landed');
    assert.strictEqual(jobById(world, second.id).attributed, undefined);
  });
});

describe('requeueHalf carries the eject round', () => {
  function fourJobs() {
    const world = mkWorld();
    const members = [];
    for (let index = 1; index <= 4; index += 1) {
      const name = `r${index}`;
      members.push(seedJob(world, { branch: name, tip: branchWith(world.repo, name, `${name}.txt`, `${index}\n`), atMs: Date.now() - 20000 + index }));
    }
    return { world, members };
  }

  test('the attributed re-gate is one group ahead of later work, marked `ejectUsed`, and the row says why', () => {
    const { world, members } = fourJobs();
    const root = path.join(world.repo, '.git', 'landing');
    // The culprit of the round leaves the queue; the remainder is what goes back — ahead of a job
    // submitted after the batch was taken, because the ids sort by arrival.
    queue.finishJob(root, members[0].id, { state: 'failed', reason: 'attributed' });
    const later = seedJob(world, { branch: 'r9', tip: branchWith(world.repo, 'r9', 'r9.txt', 'nine\n') });
    const remainder = members.slice(1);
    queue.requeueHalf(root, remainder, {
      batchId: 'b-regate',
      attempt: 2,
      batchMembers: members.map((job) => job.id),
      reason: 'attributed_regate',
      ejectUsed: true,
    });

    for (const job of remainder) {
      const fresh = jobById(world, job.id);
      assert.strictEqual(fresh.state, 'queued');
      assert.strictEqual(fresh.batch.id, 'b-regate');
      assert.strictEqual(fresh.batch.attempt, 2);
      assert.strictEqual(fresh.batch.ejectUsed, true);
      assert.strictEqual(fresh.timestamps.started, undefined);
    }
    assert.strictEqual(metricLines(world).filter((line) => line.reason === 'attributed_regate').length, remainder.length);
    // …and the group is what the runner sees first, in arrival order, so the re-gate is one train.
    assert.deepStrictEqual(queue.peekRunnable(root, { targetTip: null }), [...remainder.map((job) => job.id), later.id]);
  });

  test('a plain bisected half is byte-identical to what it was: no `ejectUsed` key at all', () => {
    const { world, members } = fourJobs();
    const root = path.join(world.repo, '.git', 'landing');
    queue.requeueHalf(root, members.slice(2), { batchId: 'b-plain', attempt: 2, batchMembers: members.map((job) => job.id) });
    for (const job of members.slice(2)) {
      assert.deepStrictEqual(Object.keys(jobById(world, job.id).batch).sort(), ['attempt', 'id', 'index', 'members']);
    }
  });
});

// ================================================================================================
// the runner, end to end
// ================================================================================================

describe('a FAILED batch is attributed, and the remainder re-gates once', () => {
  test('member C’s file selected the failing test: C failed/attributed, A,B,D re-gated together and landed — 2 gates', async () => {
    const { world, a, b, c, d } = await fourMemberBatch(failGate('[ -e a3.txt ]', selectionNaming('a3.txt')));

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 4, JSON.stringify(all.map((job) => [job.id, job.state])));
    const byId = stateById(world);
    const batchId = byId.get(d).batch.id;

    // The culprit: held gate_failed in place ((c)), and the evidence is on the record.
    assert.strictEqual(byId.get(c).state, 'queued', JSON.stringify(byId.get(c)));
    assert.strictEqual(byId.get(c).hold.reason, 'gate_failed');
    assert.deepStrictEqual(byId.get(c).hold.failing, [FIXTURE_TEST]);
    assert.ok(byId.get(c).batch, 'the ejected member still names the batch it came from');

    // The rest: one train, landed, and the record says this was the attributed re-gate.
    for (const id of [a, b, d]) {
      assert.strictEqual(byId.get(id).state, 'landed', `${id}: ${JSON.stringify(byId.get(id))}`);
      assert.strictEqual(byId.get(id).verdict, 'PASS');
      assert.strictEqual(byId.get(id).batch.ejectUsed, true, 'the re-gate carries its round');
      assert.strictEqual(byId.get(id).batch.attempt, 2);
    }
    assert.strictEqual(new Set([a, b, d].map((id) => byId.get(id).train)).size, 1, 'A, B and D landed on ONE train');

    // TWO gates — the failing batch and the one re-gate — not ⌈log₂4⌉ + 1 = 3 and not 4.
    assert.strictEqual(gateCount(world), 2, `expected the attributed path to cost two gates`);

    // The batch's two rows: [A,B,C,D] FAIL/attributed (window untouched), then [A,B,D] PASS (+1).
    const rows = await waitBatchRows(world, 2);
    assert.strictEqual(rows.length, 2, JSON.stringify(rows));
    assert.deepStrictEqual(rows[0].members, [a, b, c, d]);
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.strictEqual(rows[0].reason, 'attributed');
    assert.deepStrictEqual(rows[0].ejected, [c]);
    assert.deepStrictEqual(rows[0].failingFiles, [FIXTURE_TEST]);
    assert.deepStrictEqual([rows[0].windowBefore, rows[0].windowAfter], [4, 4], 'an eject does not halve the window');
    assert.deepStrictEqual(rows[1].members, [a, b, d]);
    assert.strictEqual(rows[1].verdict, 'PASS');
    assert.strictEqual(readWindowSize(world), 5, 'only the PASS moved the window (4 + 1)');
    await waitNoRunner(world);
  });
});

describe('a second FAIL on the remainder falls back to halving', () => {
  test('the remainder FAILs again: `second_failure`, no second eject, and the halving ladder runs', async () => {
    // Round 1 names C (a3.txt is in the train) and ejects it; round 2 — the remainder A, B, D, where A
    // carries a1.txt — FAILs on evidence that WOULD attribute A, which is exactly what "the batch
    // already spent its eject round" has to prevent.
    const gate = scriptedGate([
      { condition: '[ -e a3.txt ]', selection: selectionNaming('a3.txt') },
      { condition: '[ -e a1.txt ]', selection: selectionNaming('a1.txt') },
    ]);
    const { world, a, b, c, d } = await fourMemberBatch(gate);

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 4);
    const byId = stateById(world);
    const batchId = byId.get(d).batch.id;

    // C was ejected by the first round and is the ONLY attributed member.
    assert.strictEqual(byId.get(c).state, 'queued');
    assert.strictEqual(byId.get(c).hold.reason, 'gate_failed');
    assert.deepStrictEqual(byId.get(c).hold.failing, [FIXTURE_TEST]);
    assert.strictEqual(byId.get(c).hold.by, 'attribution');
    for (const id of [a, b, d]) {
      assert.notStrictEqual(byId.get(id).reason, 'attributed', `${id} must not be ejected a second time`);
    }
    // A is the true culprit of the remainder, and it ends up failed the ordinary way (the singleton path).
    assert.strictEqual(byId.get(a).state, 'failed');
    assert.strictEqual(byId.get(a).reason, 'gate_failed');
    assert.strictEqual(byId.get(b).state, 'landed');
    assert.strictEqual(byId.get(d).state, 'landed');

    const rows = await waitBatchRows(world, 3);
    const attributed = rows.filter((row) => row.reason === 'attributed');
    assert.strictEqual(attributed.length, 1, `one eject round per batch: ${JSON.stringify(rows)}`);
    assert.deepStrictEqual(attributed[0].ejected, [c]);
    // The remainder's own FAIL says WHY it bisected rather than ejected.
    const remainderRow = rows.find((row) => row.reason === 'gate_failed');
    assert.deepStrictEqual(remainderRow.members, [a, b, d]);
    assert.strictEqual(remainderRow.bisectReason, 'second_failure');
    assert.strictEqual(remainderRow.attributeEmpty, false);
    await waitNoRunner(world);
  });
});

describe('attribution that names two members, and one that names nobody', () => {
  test('two members’ files selected the failing test: both are ejected, the remainder lands', async () => {
    const gate = failGate('[ -e a3.txt ] || [ -e a1.txt ]', selectionNaming('a1.txt', 'a3.txt'));
    const { world, a, b, c, d } = await fourMemberBatch(gate);

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 4, JSON.stringify(all.map((job) => [job.id, job.state])));
    const byId = stateById(world);
    for (const id of [a, c]) {
      assert.strictEqual(byId.get(id).state, 'queued', JSON.stringify(byId.get(id)));
      assert.strictEqual(byId.get(id).hold.reason, 'gate_failed');
      assert.deepStrictEqual(byId.get(id).hold.failing, [FIXTURE_TEST]);
    }
    for (const id of [b, d]) {
      assert.strictEqual(byId.get(id).state, 'landed');
    }
    const rows = await waitBatchRows(world, 2);
    assert.strictEqual(rows[0].reason, 'attributed');
    assert.deepStrictEqual(rows[0].ejected, [a, c].sort(), 'attribution names BOTH members that can have caused it');
    assert.deepStrictEqual(rows[0].attribution, [a, c].sort());
    assert.deepStrictEqual(rows[0].members, [a, b, c, d]);
    assert.strictEqual(gateCount(world), 2);
    await waitNoRunner(world);
  });

  test('attribution that covers EVERY member ejects them all and re-gates nothing — one gate, no landing', async () => {
    const gate = failGate('[ -e a1.txt ] || [ -e a2.txt ]', selectionNaming('a1.txt', 'a2.txt'));
    const { world, first, second } = await twoMemberBatch(gate);

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 2, JSON.stringify(all.map((job) => [job.id, job.state])));
    const byId = stateById(world);
    for (const id of [first, second]) {
      assert.strictEqual(byId.get(id).state, 'queued', JSON.stringify(byId.get(id)));
      assert.strictEqual(byId.get(id).hold.reason, 'gate_failed');
    }

    // The batch metric happens-after every member's queue removal: `ejectMembers` (queue.js) appends
    // the row only once the finished jobs are out of the queue, so waiting on it here also bars the
    // queue/window reads below.
    const rows = await waitBatchRows(world, 1);
    assert.strictEqual(gateCount(world), 1, 'nothing was left to re-gate');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.base, 'no train reached the target');
    assert.deepStrictEqual(queueOrder(world).slice().sort(), [first, second].sort(), 'both culprits are held in place');
    assert.strictEqual(readWindowSize(world), 2, 'the window is untouched by an attribution');

    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.deepStrictEqual(rows[0].ejected, [first, second].sort());
    assert.deepStrictEqual(rows[0].members.slice().sort(), [first, second].sort());
    await waitNoRunner(world);
  });

  test('a failing test nobody can place is halved, and the row says the attribution came up empty', async () => {
    // The gate names `tests/fixture.test.js` but its selection only maps a DIFFERENT test to a3.txt, so
    // the failing file cannot be placed — `attribute()` answers `[]` and the batch halves ((v)).
    const gate = failGate('[ -e a3.txt ]', [{ file: 'tests/other.test.js', reasons: [{ via: 'a3.txt' }] }]);
    const { world, a, b, c, d } = await fourMemberBatch(gate);

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 4);
    const byId = stateById(world);
    for (const id of [a, b, c, d]) {
      assert.notStrictEqual(byId.get(id).reason, 'attributed', `${id} was blamed on evidence nobody could read`);
    }
    assert.strictEqual(byId.get(c).state, 'failed');
    assert.strictEqual(byId.get(c).reason, 'gate_failed');
    assert.strictEqual(byId.get(b).state, 'landed');
    assert.strictEqual(byId.get(d).state, 'landed');

    const rows = await waitBatchRows(world, 2);
    assert.deepStrictEqual(rows[0].members, [a, b, c, d]);
    assert.strictEqual(rows[0].verdict, 'FAIL');
    assert.strictEqual(rows[0].bisectReason, 'ambiguous');
    assert.strictEqual(rows[0].attributeEmpty, true);
    await waitNoRunner(world);
  });

  test('LAND_ATTRIBUTE=0 restores today’s behaviour: halving, with `disabled` on the row', async () => {
    const gate = failGate('[ -e a3.txt ]', selectionNaming('a3.txt'));
    const { world, a, b, c, d } = await fourMemberBatch(gate, { LAND_ATTRIBUTE: '0' });

    const all = await waitAllTerminal(world);
    assert.strictEqual(all.length, 4);
    const byId = stateById(world);
    for (const id of [a, b, c, d]) {
      assert.notStrictEqual(byId.get(id).reason, 'attributed');
    }
    assert.strictEqual(byId.get(c).state, 'failed');
    assert.strictEqual(byId.get(c).reason, 'gate_failed');
    const rows = await waitBatchRows(world, 2);
    assert.strictEqual(rows[0].bisectReason, 'disabled');
    assert.strictEqual(rows[0].ejected, undefined);
    await waitNoRunner(world);
  });
});

describe('an INCONCLUSIVE gate is unchanged', () => {
  test('exit 3 holds every member and never ejects, bisects or halves', async () => {
    const script = [
      '#!/bin/sh',
      '# fixture gate — never this repository’s own suite.',
      ...countLines(),
      'exit 3',
      '',
    ].join('\n');
    const { world, a, b, c, d } = await fourMemberBatch(script);

    // An INCONCLUSIVE run judges nothing, so the members are HELD (queued, not terminal): wait for the
    // batch row that records the verdict, not for a job state.
    const rows = await waitBatchRows(world, 1, 60000);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].verdict, 'INCONCLUSIVE');
    assert.strictEqual(rows[0].reason, 'gate_inconclusive');
    assert.strictEqual(rows[0].ejected, undefined, 'an abort names no culprit');
    assert.strictEqual(rows[0].bisectReason, undefined);
    assert.deepStrictEqual(rows[0].members, [a, b, c, d]);
    await waitNoRunner(world);

    const held = await waitUntil(() => {
      const all = jobs(world);
      return all.length === 4 && all.every((job) => job.state === 'queued' && Number.isFinite(job.retryNotBefore)) ? all : null;
    }, 30000, 'all four members to be held');
    for (const job of held) {
      assert.strictEqual(job.reason === 'attributed', false, JSON.stringify(job));
      assert.strictEqual(job.inconclusiveAttempts, 1);
      assert.ok(job.retryNotBefore > Date.now() - 60000, 'the hold is a wall-clock one');
      assert.ok(!TERMINAL.includes(job.state));
    }
    // Exactly ONE gate: nothing was re-gated, halved or ejected.
    assert.strictEqual(gateCount(world), 1);
    assert.ok(queueOrder(world).includes(a) && queueOrder(world).includes(c), 'every member is back in the queue');
  });
});

// ================================================================================================
// a queued origin-publish job runs before the next lane batch and before the next bisect round
//
// The publish job is enqueued AFTER the land that produced it, so its id is the newest in the queue;
// arrival ordering alone always lets the next lane batch, and its whole in-process bisection ladder,
// run first, and the target moves again before the publish is even attempted.
//
// The harness is the in-process one `tests/landing-gate-telemetry.test.js` uses: the train and gate
// entry points are stubbed (no git, no gate process, no repository), while the queue, the metrics rows
// and the window are REAL files under a scratch landing directory — so "the runner's next take" is read
// from exactly the state the drain loop reads.
// ================================================================================================

const BATCH_RUNNER_PATH = require.resolve('../lib/landing/batch-runner');
// (`settleContainedMembers`) moved out of batch-runner.js into batch-reconcile.js when the runner
// file reached its size cap, and THAT module is the one that destructures `loadTargetLandingConfig` at
// its own require time. Busting the runner alone would leave the stub unreachable and the admission
// half would call the real loader on this scratch directory (no repository — the whole point of this
// harness) and abort the train with `not_a_repo` before the queue/gate behavior under test. Both
// modules go in the same seam: the stub is installed, both cache entries dropped, the runner re-read
// fresh, and both entries dropped again on restore so the next reader gets the real loader back.
const CONFIG_READER_PATHS = [BATCH_RUNNER_PATH, require.resolve('../lib/landing/batch-reconcile')];

const BATCH_CONFIG = {
  target: 'main',
  gates: [{ name: 'stub', run: 'true', timeoutSeconds: 5 }],
  batch: { max: 8, waitSeconds: 0 },
  cachePaths: [],
};

// batch-runner destructures `loadTargetLandingConfig` at require time, so the stub goes in BEFORE the
// module is loaded: stub, drop the cache entry, require fresh, restore after the test.
function loadBatchRunner(t, config = BATCH_CONFIG) {
  const configModule = require('../lib/landing/config');
  const savedLoad = configModule.loadTargetLandingConfig;
  configModule.loadTargetLandingConfig = () => config;
  t.after(() => {
    configModule.loadTargetLandingConfig = savedLoad;
    for (const key of CONFIG_READER_PATHS) delete require.cache[key];
  });
  for (const key of CONFIG_READER_PATHS) delete require.cache[key];
  return require('../lib/landing/batch-runner');
}

function jobRecord(overrides = {}) {
  return {
    contract: state.CONTRACT,
    id: 'job-1',
    branch: 'b1',
    tip: 'tip-1',
    title: 'b1: test',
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
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: null,
    runnerPid: null,
    timestamps: { queued: new Date().toISOString() },
    gateLog: null,
    ...overrides,
  };
}

function metricRows(root) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(root, 'metrics'));
  } catch (error) {
    /* expected: nothing has been recorded yet */
    return [];
  }
  const rows = [];
  for (const name of names.slice().sort()) {
    for (const line of fs.readFileSync(path.join(root, 'metrics', name), 'utf8').split('\n').filter(Boolean)) {
      rows.push(JSON.parse(line));
    }
  }
  return rows;
}

// A scratch landing directory + a stubbed runner. `onGate` runs while the gate is "working" — that is
// how a publish job is enqueued DURING a lane batch, which is the note's actual sequence.
async function runnerHarness(t, { gateReason = 'gate_timeout', onGate = null, config = BATCH_CONFIG, workdir = null, buildBatchTrain = null } = {}) {
  const root = mkTmp('landing-publish-yield-');
  state.ensureDirs(root);
  const runner = loadBatchRunner(t, config);
  const observed = { gates: [], runJobs: [], progress: [], lands: [] };
  const saved = {
    runGate: gate.runGate,
    buildBatchTrain: landingTrain.buildBatchTrain,
    matchingRefreshEntries: landingTrain.matchingRefreshEntries,
    trainsRoot: landingTrain.trainsRoot,
    trainDirFor: landingTrain.trainDirFor,
    targetWorktreeFor: landingTrain.targetWorktreeFor,
    landTrain: landingTrain.landTrain,
  };
  t.after(() => {
    gate.runGate = saved.runGate;
    landingTrain.buildBatchTrain = saved.buildBatchTrain;
    landingTrain.matchingRefreshEntries = saved.matchingRefreshEntries;
    landingTrain.trainsRoot = saved.trainsRoot;
    landingTrain.trainDirFor = saved.trainDirFor;
    landingTrain.targetWorktreeFor = saved.targetWorktreeFor;
    landingTrain.landTrain = saved.landTrain;
  });

  // `gate_timeout` is a real gate outcome and it is NOT a test failure (`gate_failed`/`train_only`),
  // so the FAIL path below it halves the batch with no base rerun — no repository is needed for a test
  // whose subject is the ROUND, not the verdict.
  gate.runGate = async (gateCtx) => {
    observed.gates.push(gateCtx);
    if (onGate) await onGate(gateCtx);
    return {
      verdict: 'FAIL', reason: gateReason, seconds: 1, dirtyPaths: [],
      logPath: gateCtx.logFile, hash: 'gates-hash', selection: null, shadow: null,
    };
  };
  landingTrain.trainsRoot = () => ({ dir: path.join(root, 'trains') });
  landingTrain.trainDirFor = (trainsRoot, batchId) => path.join(trainsRoot, batchId);
  landingTrain.targetWorktreeFor = () => null;
  landingTrain.buildBatchTrain = buildBatchTrain || ((workdir, target, live) => ({
    kind: 'train', base: 'base-1', train: 'train-1', tree: 'tree-1', members: live, skipped: [],
  }));
  landingTrain.matchingRefreshEntries = () => [];
  landingTrain.landTrain = () => {
    observed.lands.push('landTrain');
    throw new Error('a FAILing batch must never reach the CAS');
  };

  runner.configure({
    runJob: async (ctx, job) => { observed.runJobs.push(job.id); return queue.finishJob(ctx.root, job.id, { state: 'landed' }); },
    progress: (line) => observed.progress.push(line),
    submitterWorkdir: () => workdir || root,
    gateSelectionTelemetry: () => null,
    sweepConflictPreviews: () => {},
    branchRef: () => 'refs/heads/main',
    delay: async () => {},
    afterTrainLanded: async () => {},
  });

  state.writeJsonAtomic(landingWindow.windowFile(root), { contract: state.CONTRACT, size: 8 });
  return { root, observed, runner, ctx: { root, common: root, cwd: root } };
}

describe('a queued publish job is taken before the next lane batch', () => {
  test('a newer queued publish job is the next take, ahead of older normal/high/urgent lane jobs', async (t) => {
    const { root, observed, runner, ctx } = await runnerHarness(t);
    const lanes = [
      jobRecord({ id: 'lane-1', branch: 'lane-1', priority: 'urgent' }),
      jobRecord({ id: 'lane-2', branch: 'lane-2', priority: 'high' }),
      jobRecord({ id: 'lane-3', branch: 'lane-3', priority: 'normal' }),
    ];
    for (const job of lanes) queue.enqueue(root, job);
    const publish = jobRecord({ id: 'sync-9', branch: 'origin/main', kind: 'sync', tip: 'a'.repeat(40) });
    queue.enqueue(root, publish);

    // The publish job's id is the NEWEST — arrival order alone would put it last (what starves it) —
    // and the canonical order the queue writes puts it first anyway.
    assert.ok(['lane-1', 'lane-2', 'lane-3'].every((id) => id < publish.id));
    assert.deepStrictEqual(queue.readQueue(root).order, [publish.id, 'lane-1', 'lane-2', 'lane-3']);
    assert.deepStrictEqual(queue.peekRunnable(root, {}), [publish.id, 'lane-1', 'lane-2', 'lane-3']);

    const members = queue.takeNextBatch(root, { window: 1, targetTip: null });
    assert.deepStrictEqual(members.map((job) => job.id), [publish.id], 'the next take is the publish job');
    await runner.runTrain(ctx, members, 'tok', undefined);
    assert.deepStrictEqual(observed.runJobs, [publish.id], 'the runner STARTED the publish job, not a lane batch');
    assert.deepStrictEqual(queue.peekRunnable(root, {}), ['lane-1', 'lane-2', 'lane-3'],
      'the lane jobs are still queued — they were never started');
  });
});

describe('a lane batch that would bisect yields to a publish job enqueued during its gate', () => {
  test('the round goes back to the queue at the same attempt and the publish job is the next train', async (t) => {
    const members = [
      jobRecord({ id: 'mem-a', branch: 'mem-a', tip: 'tip-a', state: 'in_progress', batch: { id: 'b-yield', attempt: 1 } }),
      jobRecord({ id: 'mem-b', branch: 'mem-b', tip: 'tip-b', state: 'in_progress', batch: { id: 'b-yield', attempt: 1 } }),
    ];
    // The publish job arrives WHILE the lane batch is gated — the note's exact sequence (a land
    // enqueues it; the lane batch is already in flight).
    const publish = jobRecord({ id: 'sync-9', branch: 'origin/main', kind: 'sync', tip: 'a'.repeat(40) });
    const { root, observed, runner, ctx } = await runnerHarness(t, {
      onGate: () => { queue.enqueue(root, publish); },
    });
    for (const member of members) queue.enqueue(root, member);

    const results = await runner.runTrain(ctx, members, 'tok', undefined);
    assert.deepStrictEqual(results, [], 'a yielded train reports no finished jobs — the drain loop takes again');
    assert.strictEqual(observed.gates.length, 1, 'the current round was gated exactly once');
    assert.deepStrictEqual(observed.lands, [], 'nothing reached the CAS');

    // The round is back in the queue, at the SAME attempt its own batch record carried: the next take
    // resumes the bisection where it stopped rather than restarting it or re-incrementing the attempt.
    const fresh = queue.readJob(root, 'mem-a');
    assert.strictEqual(fresh.state, 'queued');
    assert.strictEqual(fresh.batch.id, 'b-yield');
    assert.strictEqual(fresh.batch.attempt, 2, 'the halving round’s attempt is preserved, not incremented again');
    assert.strictEqual(fresh.batch.members.length, 2, 'the round still names the batch it came from');
    assert.strictEqual(fresh.timestamps.started, undefined, 'a requeued member is not "started"');
    assert.strictEqual(queue.readJob(root, 'mem-b').state, 'queued', 'the other half is untouched and waiting');

    const yieldRows = metricRows(root).filter((row) => row.reason === 'yield_to_publish');
    assert.deepStrictEqual(yieldRows.map((row) => [row.jobId, row.from, row.to]), [['mem-a', 'in_progress', 'queued']],
      JSON.stringify(metricRows(root)));
    assert.ok(observed.progress.some((line) => line === `batch b-yield: yielding to origin publish job ${publish.id}; 1 member(s) requeued`),
      JSON.stringify(observed.progress));

    // And the drain loop's next iteration starts the publish job — not the yielded round.
    const next = queue.takeNextBatch(root, { window: 1, targetTip: null });
    assert.deepStrictEqual(next.map((job) => job.id), [publish.id]);
    await runner.runTrain(ctx, next, 'tok', undefined);
    assert.deepStrictEqual(observed.runJobs, [publish.id], 'the publish job is the next one started');
    assert.strictEqual(queue.readJob(root, 'mem-a').state, 'queued', 'the yielded round waits behind it');
  });

  test('with no publish job queued the ladder is unchanged: the round runs in-process, back to back', async (t) => {
    const members = ['mem-a', 'mem-b', 'mem-c', 'mem-d'].map((id) => jobRecord({
      id, branch: id, tip: `tip-${id}`, state: 'in_progress', batch: { id: 'b-plain', attempt: 1 },
    }));
    const { root, observed, runner, ctx } = await runnerHarness(t);
    for (const member of members) queue.enqueue(root, member);

    const results = await runner.runTrain(ctx, members, 'tok', undefined);
    // 4 → 2 (gated) → 1 (the singleton path): two batch gates, then the last member alone.
    assert.strictEqual(observed.gates.length, 2, 'both batch rounds ran inside this one train — unchanged');
    assert.deepStrictEqual(observed.runJobs, ['mem-a'], 'the last member is the singleton path');
    assert.deepStrictEqual(results.map((job) => job.id), ['mem-a']);
    assert.ok(!observed.progress.some((line) => line.includes('yielding to origin publish')),
      JSON.stringify(observed.progress));
  });
});

// A queued sync job can record an origin that has since moved; another box resolves the same
// divergence and pushes a merge holding both sides, and the job conflicts with the train chain round
// after round (lane jobs keep it company, so it never reaches the singleton verdict that would block
// it), while main stays behind a published origin.
describe('a queued sync job whose tip origin has moved past', () => {
  const { spawnSync } = require('child_process');
  const { sanitizedGitEnv } = require('../../../tools/git-test-env');
  const gitOk = (cwd, args) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', env: sanitizedGitEnv({ ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.test' }) });
    assert.strictEqual(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
    return res.stdout.trim();
  };
  const commit = (repo, file, body) => {
    fs.writeFileSync(path.join(repo, file), body);
    gitOk(repo, ['add', '-A']);
    gitOk(repo, ['commit', '-qm', file]);
    return gitOk(repo, ['rev-parse', 'HEAD']);
  };
  // origin + two clones: `box` is the runner's checkout, `other` publishes behind its back.
  function originWorld() {
    const dir = mkTmp('landing-sync-retarget-');
    const origin = path.join(dir, 'origin.git');
    gitOk(dir, ['init', '-q', '--bare', '-b', 'main', origin]);
    const box = path.join(dir, 'box');
    gitOk(dir, ['clone', '-q', origin, box]);
    const recorded = commit(box, 'base.txt', 'base\n');
    gitOk(box, ['push', '-q', 'origin', 'HEAD:main']);
    const other = path.join(dir, 'other');
    gitOk(dir, ['clone', '-q', origin, other]);
    return { origin, box, other, recorded };
  }
  const PUBLISH_CONFIG = { ...BATCH_CONFIG, publish: { remote: 'origin', branch: 'main' } };
  const syncJob = (tip) => jobRecord({ id: 'sync-1', branch: 'origin/main', kind: 'sync', tip, state: 'in_progress' });
  const laneJob = () => jobRecord({ id: 'lane-1', branch: 'lane-1', tip: 'tip-lane', state: 'in_progress' });

  test('the runner re-fetches origin and builds the train from current origin, not the recorded tip', async (t) => {
    const w = originWorld();
    const published = commit(w.other, 'merge.txt', 'both sides\n'); // origin now descends from the recorded tip
    gitOk(w.other, ['push', '-q', 'origin', 'HEAD:main']);
    const seen = [];
    const { root, observed, runner, ctx } = await runnerHarness(t, {
      config: PUBLISH_CONFIG,
      workdir: w.box,
      buildBatchTrain: (workdir, target, live) => {
        seen.push(live.map((m) => ({ id: m.id, tip: m.tip })));
        return { kind: 'train', base: 'base-1', train: 'train-1', tree: 'tree-1', members: [], skipped: [] };
      },
    });
    const members = [syncJob(w.recorded), laneJob()];
    for (const job of members) queue.enqueue(root, job);
    await runner.runTrain(ctx, members, 'tok', undefined);
    assert.deepStrictEqual(seen[0], [{ id: 'sync-1', tip: published }, { id: 'lane-1', tip: 'tip-lane' }], 'the train is built from current origin');
    const record = queue.readJob(root, 'sync-1');
    assert.strictEqual(record.tip, published);
    assert.deepStrictEqual(record.retargetedFrom, [w.recorded]);
    assert.ok(observed.progress.some((line) => /sync-1: origin moved past its tip .* retargeted to current origin/.test(line)), observed.progress.join('\n'));
    assert.strictEqual(queue.readJob(root, 'lane-1').tip, 'tip-lane', 'a lane job is never retargeted');
  });

  test('a sync job that still conflicts with the chain is BLOCKED (resolvable), not re-queued for ever', async (t) => {
    const w = originWorld();
    const { root, observed, runner, ctx } = await runnerHarness(t, {
      config: PUBLISH_CONFIG,
      workdir: w.box,
      buildBatchTrain: (workdir, target, live, opts) => {
        for (const member of live) opts.onSkip(member, ['x.txt'], 'c'.repeat(40));
        return { kind: 'train', base: 'base-1', train: 'train-1', tree: 'tree-1', members: [], skipped: live };
      },
    });
    const members = [syncJob(w.recorded), laneJob()];
    for (const job of members) queue.enqueue(root, job);
    await runner.runTrain(ctx, members, 'tok', undefined);
    const sync = queue.readJob(root, 'sync-1');
    assert.strictEqual(sync.state, 'blocked');
    assert.strictEqual(sync.reason, 'conflict');
    assert.deepStrictEqual(sync.conflictPaths, ['x.txt']);
    assert.strictEqual(queue.readJob(root, 'lane-1').state, 'queued', 'a lane member keeps the ordinary skip');
    assert.ok(observed.progress.some((line) => /sync-1: conflicts with the train chain .* blocked \(x\.txt\); resolve it with land resolve sync-1 --claim/.test(line)), observed.progress.join('\n'));
  });

  test('a tip origin no longer descends from (origin rewound) keeps the recorded tip', async (t) => {
    const w = originWorld();
    const ahead = commit(w.box, 'local.txt', 'not on origin\n'); // a tip origin never had
    const seen = [];
    const { root, runner, ctx } = await runnerHarness(t, {
      config: PUBLISH_CONFIG,
      workdir: w.box,
      buildBatchTrain: (workdir, target, live) => {
        seen.push(live.map((m) => m.tip));
        return { kind: 'train', base: 'base-1', train: 'train-1', tree: 'tree-1', members: [], skipped: [] };
      },
    });
    const members = [syncJob(ahead), laneJob()];
    for (const job of members) queue.enqueue(root, job);
    await runner.runTrain(ctx, members, 'tok', undefined);
    assert.deepStrictEqual(seen[0], [ahead, 'tip-lane']);
    assert.strictEqual(queue.readJob(root, 'sync-1').retargetedFrom, undefined);
  });
});

// - in the batched train: a generated-only conflict is regenerated, never skipped -----------
// A generated-only conflict: a job is skipped at the chain on a file `.gitattributes` says must be
// regenerated, so the fix the member carried never reached the train. The cases live in
// tests/helpers/landing-batch-regeneration-suite.js so this suite keeps file-size headroom; same
// tests, same process, same tier (see that module's header).
require('../tests/helpers/landing-batch-regeneration-suite');


test('proof-only settlement records each actual member transition and leaves canceled members alone', () => {
  const trainAsync = require('../lib/landing/train-async');
  const { loadTargetLandingConfig } = require('../lib/landing/config');
  const world = mkWorld();
  const root = landingDir(world);
  const config = loadTargetLandingConfig(world.repo);
  const states = ['in_progress', 'queued', 'canceled'];
  const members = states.map((status, index) => {
    const branch = `proof-metric-${index}`;
    const tip = branchWith(world.repo, branch, `${branch}.txt`, `${branch}\n`);
    const id = `wp1metric0000000${index}`;
    seedJob(world, { id, branch, tip });
    if (status === 'canceled') queue.finishJob(root, id, { state: status, reason: null });
    else if (status !== 'queued') queue.updateJob(root, id, { state: status });
    return { id, tip };
  });
  trainAsync.settleProofOnly(root, {
    batchId: 'proof-metric-train', workdir: world.repo, config,
    built: { base: world.base, train: members[0].tip }, landingNow: members,
    gateSeconds: 1, gateTelemetry: null, windowBefore: 0, progress: () => {},
  });
  const transitions = metricLines(world).filter((row) => row.contract === 1 && row.reason === 'train_proven');
  assert.deepStrictEqual(transitions.map(({ jobId, from, to }) => ({ jobId, from, to })), [
    { jobId: members[0].id, from: 'in_progress', to: 'queued' },
    { jobId: members[1].id, from: 'queued', to: 'queued' },
  ], 'durable history records the actual prior states without a transition for the canceled member');
  assert.strictEqual(queue.readJob(root, members[0].id).state, 'queued');
  assert.strictEqual(queue.readJob(root, members[1].id).state, 'queued');
  assert.strictEqual(queue.readJob(root, members[2].id).state, 'canceled');
});
