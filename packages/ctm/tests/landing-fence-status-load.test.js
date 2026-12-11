'use strict';
// The META-TEST: the whole mechanism, on a synthetic fixture in the log shape a loaded box prints.
//
// The fixture is synthetic, in the shape a loaded box prints: the deciding `killed after 300000ms
// (possible synchronous spin)` row, its phase line, the saturated phase summary (`idle@start <n>,
// foreign-test-procs <n>`), the base rerun that passed 4/4 alone, and a second saturated `idle@start <n>,
// foreign-test-procs <n>` row. It keeps the decision shape and must keep deciding that way.
//
//   status `land status` prints the new reason with the actionable identity list in the hold-line form;
//   decide bytes → `identitiesFromLog` → `fenceDecision` is `hold_load` (never an advance), no advance
//          path exists while a ceiling-killed identity is present, and a round trip through
//          `noteFenceObservation` + `statusSummary`/`statusLines` prints the reason and the identifiers;
//   abuse  the same shape with the load markers REMOVED and the reason replaced by a genuine assertion
//          keeps today's `hold` — i.e. the new row cannot be reached by a real regression.
//
// Tier: unit. The pure half needs no repository; the round trip uses the shared scratch-world registry
// (os.tmpdir(), sentinel gate) and never touches ports or this repository's own landing root.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');

const failureIdentity = require('../lib/landing/failure-identity');
const mergeFirst = require('../lib/landing/merge-first');
const fenceStatus = require('../lib/landing/fence-status');
const gate = require('../lib/landing/gate');
const { loadTargetLandingConfig } = require('../lib/landing/config');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkWorld, advanceTarget, runOk, landingDir, cleanup, killChildren } = createWorldRegistry();

after(async () => {
  await killChildren();
  await cleanup();
});

const V = 'dddddddddddd'.padEnd(40, '0');
const HEAD_SNAPSHOT = 'tests-integration/export-head-snapshot.test.js';
const SCRIPT_PATHS = 'tests-integration/export-script-paths.test.js';
const KILL_ROW = 'killed after 300000ms (possible synchronous spin)';

// The two loaded-box runs, in the log's own shape.
const LOADED_LOG = [
  '[test-gate] >>> root-selected',
  '[test-gate] failing: phase=root-selected rc=1 at=2020-01-01T02:22:06Z',
  '[test-gate] FAIL  root-selected (exit 1, 632s wall, 941.1 cpu-s, 1.49 cores, idle@start 6.1, foreign-test-procs 21)',
  '[run-hermetic] FAILED (1 file(s)):',
  `  - ${HEAD_SNAPSHOT}: ${KILL_ROW}`,
  '[triage] rerun on base dddddddddddd',
  'ℹ tests 4',
  'ℹ pass 4',
  'ℹ fail 0',
  'ℹ duration_ms 168566.49953',
  '[test-gate] >>> root-selected',
  '[test-gate] failing: phase=root-selected rc=1 at=2020-01-01T03:10:00Z',
  '[test-gate] FAIL  root-selected (exit 1, 2048s wall, 12.0 cpu-s, 0.9 cores, idle@start 0.9, foreign-test-procs 6)',
  '[run-hermetic] FAILED (1 file(s)):',
  `  - ${SCRIPT_PATHS}: ${KILL_ROW}`,
  '',
].join('\n');

// The same bytes with the load markers removed and the reason replaced by a genuine assertion (the
// abuse case): no ceiling-kill reason, no starvation row — the run named a real red.
const ASSERTION_LOG = [
  '[test-gate] >>> root-selected',
  '[test-gate] failing: phase=root-selected rc=1 at=2020-01-01T02:22:06Z',
  '[test-gate] FAIL  root-selected (exit 1, 62s wall, 41.1 cpu-s, 3.9 cores, idle@start 8.0, foreign-test-procs 0)',
  '[run-hermetic] FAILED (1 file(s)):',
  `  - ${HEAD_SNAPSHOT}: expected 1 to equal 2`,
  '',
].join('\n');

// The SECOND load form: the runner's own starvation attribution, with the row's reason an ordinary
// assertion — so the two load forms are provably separate facts, never one read as the other.
const STARVED_LOG = [
  '[test-gate] >>> root-selected',
  '[test-gate] failing: phase=root-selected rc=1 at=2020-01-01T02:22:06Z',
  `[default] STARVED (passed on isolated rerun after host idle): ${SCRIPT_PATHS} :: a slow test (got 12.3s of 300.0s, host idle 0.4 cores at the kill)`,
  '[run-hermetic] FAILED (1 file(s)):',
  `  - ${SCRIPT_PATHS}: expected true to be false`,
  '',
].join('\n');

function findIdentity(identities, key) {
  return identities.find((identity) => identity.key === key) || null;
}

describe('the loaded-box fixture, end to end', () => {
  test('the losing row keeps its reason text exactly', () => {
    const { identities } = failureIdentity.identitiesFromLog(LOADED_LOG);
    const row = findIdentity(identities, HEAD_SNAPSHOT);
    assert.ok(row, `the fixture names its file: ${JSON.stringify(identities)}`);
    assert.strictEqual(row.reason, KILL_ROW);
    assert.strictEqual(row.loadAttributed, true, 'the ceiling-kill form is the load attribution');
    // The persisted spelling is unchanged by the added fields.
    assert.strictEqual(failureIdentity.identityKey(row), `test\u0000root-selected\u0000${HEAD_SNAPSHOT}`);
  });

  test('the STARVED row form attributes a file WITHOUT a ceiling-kill reason, and never the reverse', () => {
    const { identities } = failureIdentity.identitiesFromLog(STARVED_LOG);
    const row = findIdentity(identities, SCRIPT_PATHS);
    assert.ok(row, JSON.stringify(identities));
    assert.strictEqual(row.reason, 'expected true to be false', 'the row keeps its own assertion text');
    assert.strictEqual(row.loadAttributed, true, 'the runner attributed it itself, so the file is load');
    // The two forms stay separate facts — the ceiling form carries a reason, this one does not.
    const clean = failureIdentity.identitiesFromLog(ASSERTION_LOG).identities;
    assert.strictEqual(findIdentity(clean, HEAD_SNAPSHOT).loadAttributed, false, 'an assertion is not load');
  });

  test('the decision is hold_load, and NO advance path exists while a load-attributed identity is present', () => {
    const { identities } = failureIdentity.identitiesFromLog(LOADED_LOG);
    const decision = (newIdentities) => mergeFirst.fenceDecision({
      verdict: 'FAIL', identities, newIdentities, validated: V,
    });
    assert.strictEqual(decision([]), 'hold_load', 'the observed run: base rerun passed, the fence still holds');
    assert.strictEqual(decision(null), 'hold_load', 'an unmeasured classification cannot rescue it either');
    assert.strictEqual(decision(identities), 'hold_load');
    assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities, newIdentities: [], validated: V }), 'load_attributed');
    // No configuration of the other inputs turns it into an advance.
    for (const newIdentities of [null, [], identities]) {
      for (const validated of [V, null, '']) {
        const got = mergeFirst.fenceDecision({ verdict: 'FAIL', identities, newIdentities, validated });
        assert.notStrictEqual(got, 'advance', `advance reached for ${JSON.stringify({ newIdentities, validated })}`);
        assert.notStrictEqual(got, 'advance_no_new', `advance_no_new reached for ${JSON.stringify({ newIdentities, validated })}`);
      }
    }
  });

  test('abuse case — the assertion-shaped fixture keeps today’s hold, so a real regression is not read as load', () => {
    const { identities } = failureIdentity.identitiesFromLog(ASSERTION_LOG);
    assert.strictEqual(findIdentity(identities, HEAD_SNAPSHOT).loadAttributed, false);
    const row = findIdentity(identities, HEAD_SNAPSHOT);
    assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities, newIdentities: [row], validated: V }), 'new_failure');
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities, newIdentities: [row], validated: V }), 'hold');
    // …and a run that names nothing at all is still the old `hold`, never the new row.
    assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [], newIdentities: [], validated: V }), 'hold');
  });
});

describe('land status prints the reason and the actionable identities', () => {
  test('the load_attributed hold line, in its documented form', () => {
    const key = `test\u0000root-selected\u0000${HEAD_SNAPSHOT}`;
    const summary = {
      target: 'main',
      tip: 'b'.repeat(40),
      validated: V,
      behind: 1,
      stale: null,
      open: [],
      fenceHold: { reason: 'load_attributed', jobId: 'verify-main-000000000004', identities: [key], at: Date.parse('2020-01-01T02:22:06Z') },
    };
    const lines = fenceStatus.statusLines(summary);
    assert.strictEqual(lines.length, 2, JSON.stringify(lines));
    assert.match(lines[0], /^validated: dddddddddddd \(1 commit\(s\) behind main\)$/);
    assert.strictEqual(lines[1],
      `fence hold: load_attributed (job verify-main-000000000004) since 2020-01-01T02:22:06.000Z [test:root-selected:${HEAD_SNAPSHOT}] — re-run: land verify`);
    // `merge-first.js` re-exports the same formatter (the public names are unchanged).
    assert.deepStrictEqual(mergeFirst.statusLines(summary), lines);
    // No hold, no extra line — a repository whose fence moved prints exactly what it printed before.
    assert.strictEqual(fenceStatus.statusLines({ ...summary, fenceHold: null }).length, 1);
    assert.deepStrictEqual(fenceStatus.statusLines(null), []);
  });
});

describe('round trip — noteFenceObservation → statusSummary → statusLines', () => {
  let world;
  let root;

  before(() => {
    world = mkWorld();
    root = landingDir(world);
    runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
    world.tip = advanceTarget(world, 'moved.txt', 'moved\n', 'main: a landed commit');
  });

  test('the observation the run writes is the one land status prints back', () => {
    const { identities } = failureIdentity.identitiesFromLog(LOADED_LOG);
    const keys = identities.map(failureIdentity.identityKey);
    const loadKeys = identities.filter((identity) => identity.loadAttributed).map(failureIdentity.identityKey);
    const jobId = mergeFirst.verifierJobId('main', world.tip);

    const observed = mergeFirst.noteFenceObservation(root, {
      validated: world.base, tip: world.tip, verdict: 'FAIL', identities: keys, advanced: false,
      holdReason: 'load_attributed', holdJobId: jobId, holdIdentities: loadKeys,
    });
    assert.strictEqual(observed.holdReason, 'load_attributed');
    assert.strictEqual(observed.holdJobId, jobId);

    const config = loadTargetLandingConfig(world.repo);
    const report = mergeFirst.statusReport({ workdir: world.repo, root, config });
    assert.strictEqual(report.payload.fenceHold.reason, 'load_attributed');
    assert.strictEqual(report.payload.fenceHold.jobId, jobId);
    const holdLine = report.lines.find((line) => line.startsWith('fence hold: '));
    assert.ok(holdLine, `expected a hold line, got ${JSON.stringify(report.lines)}`);
    assert.match(holdLine, /fence hold: load_attributed \(job verify-main-/);
    assert.ok(holdLine.includes(`test:root-selected:${HEAD_SNAPSHOT}`), holdLine);
    assert.ok(holdLine.includes(`test:root-selected:${SCRIPT_PATHS}`), holdLine);
    assert.ok(holdLine.includes('re-run: land verify'), holdLine);
  });
});

// ================================================================================================
// The verdict row's ROLE ================================================================================================

// A pre-land job-gate PASS and a post-merge verifier receipt can share
// `verdicts/<tree>.json`, so the row must carry `role` or the two read alike.
describe('the verdict row names which kind of run wrote it', () => {
  test('verdictRole separates a post-merge verify id from a pre-land job id', () => {
    assert.strictEqual(gate.verdictRole('verify-main-abc'), 'post_merge_verify');
    assert.strictEqual(gate.verdictRole('01m0000000000000'), 'job_gate');
    // The minting shape is `verify-<target>-<tip12>` (`merge-first.js#verifierJobId`), so any target
    // matches — a `verify-main-*` minted id is the common case.
    assert.strictEqual(gate.verdictRole('verify-main-000000000005'), 'post_merge_verify');
    assert.strictEqual(gate.verdictRole('verify-release-1-deadbeef0123'), 'post_merge_verify');
    // Not a verifier id: no `verify-` prefix (a ULID job id), a bare word, or nothing at all.
    assert.strictEqual(gate.verdictRole('verifymainabc'), 'job_gate');
    assert.strictEqual(gate.verdictRole(null), 'job_gate');
    assert.strictEqual(gate.verdictRole(undefined), 'job_gate');
  });

  test('the row builder carries the role beside the fields the row reads', () => {
    const built = { tree: 'tree1', base: 'base1' };
    const verify = gate.verdictRow({ built, job: { id: 'verify-main-abc', tip: 'tip1' }, verdict: 'PASS', hash: 'h', seconds: 1, logFile: 'l', reason: null });
    assert.strictEqual(verify.role, 'post_merge_verify');
    assert.strictEqual(verify.jobId, 'verify-main-abc');
    assert.strictEqual(verify.tree, 'tree1');
    const job = gate.verdictRow({ built, job: { id: '01m0000000000000', tip: 'tip2' }, verdict: 'PASS', hash: 'h', seconds: 1, logFile: 'l', reason: null });
    assert.strictEqual(job.role, 'job_gate');
    assert.strictEqual(job.tip, 'tip2');
  });
});

// ================================================================================================
// The `V …` line names what decided V
// ================================================================================================

describe('formatFenceLine names the deciding run (and never throws on a legacy row)', () => {
  const SHA12 = 'dddddddddddd';
  const VALIDATED = SHA12.padEnd(40, '0');

  test('(i) a hold', () => {
    const state = {
      validated: VALIDATED, lastVerdict: 'FAIL', decision: 'hold',
      decidedBy: 'verify-main-000000000005', holdReason: 'publication_unsafe', advancedAt: null,
    };
    assert.strictEqual(fenceStatus.formatFenceLine(state, 0),
      `V ${SHA12} last verify verify-main-000000000005 FAIL → hold`);
  });

  test('(ii) an advance with 3 accounted', () => {
    const state = {
      validated: VALIDATED, lastVerdict: 'FAIL', decision: 'advance_accounted',
      decidedBy: 'verify-main-000000000005', advancedAt: Date.parse('2026-12-06T00:00:00Z'),
      accounted: [{ identity: 'a' }, { identity: 'b' }, { identity: 'c' }],
    };
    assert.strictEqual(fenceStatus.formatFenceLine(state, Date.parse('2026-12-06T02:00:00Z')),
      `V ${SHA12} age 2.0h · last verify verify-main-000000000005 FAIL → advance_accounted · accounted 3`);
  });

  test('(iii) a legacy state with only `validated` — no throw', () => {
    assert.strictEqual(fenceStatus.formatFenceLine({ validated: VALIDATED }, 0), `V ${SHA12}`);
    // A legacy row carrying only `holdReason`/`holdJobId` (an older row) still names the job and reason.
    assert.strictEqual(fenceStatus.formatFenceLine(
      { validated: VALIDATED, lastVerdict: 'FAIL', holdJobId: 'verify-main-deadbeef', holdReason: 'new_failure' }, 0),
      `V ${SHA12} last verify verify-main-deadbeef FAIL → new_failure`);
    // An empty / absent record prints nothing at all (never a bare `V undefined`).
    assert.strictEqual(fenceStatus.formatFenceLine({}, 0), null);
    assert.strictEqual(fenceStatus.formatFenceLine(null, 0), null);
  });

  test('statusLines appends the V line only when a landing root is given', () => {
    const summary = { validated: VALIDATED, tip: 'b'.repeat(40), behind: 1, stale: null, open: [], fenceHold: null };
    // No root: byte-identical to before this WP (the caller's own guard).
    assert.strictEqual(fenceStatus.statusLines(summary).length, 1);
  });
});
