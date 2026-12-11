'use strict';

// @test-inputs: ../lib/landing/merge-first.js ../lib/landing/fence-decision.js
//
// Declared because two cases below assert on module SOURCE through `readLogicalSource` — that the wiring
// call site exists in merge-first.js and that fence-decision.js knows nothing about the fix.
// Without the declaration the result-cache digest is blind to both files, so the adapter would refuse to
// cache this test and it would re-run on every gate. Nothing here reads product source at runtime.

// The load-bearing half, driven through the REAL seam, end to end, with no stubs.
//
// A later change taught `lib/landing/failure-attribution.js` to turn a failing phase's OWN log section into units
// naming real files. The fence never saw them: `lib/landing/merge-first.js` handed `fenceDecision` only
// `failureIdentity.identitiesFromLog(logText).identities`, which for `privacy`, `oss-isolation-lint`,
// `export-layout` and `derived-fresh` mints a single `{kind: 'phase', phase, key: phase}` identity — so
// `fence-decision.js#hasUncoveredPhase` held all four on `'unclassified_fail'` while every file was in
// fact known. wires the enrichment in: one identity per file the
// phase's own output named, in that phase.
//
// The chain exercised here is the production one:
//
//   fixtures/phases/<phase>.log.txt
//     -> failureIdentity.identitiesFromLog        (the real identity layer)
//     -> attribution.attributePhaseIdentities     (the real enrichment — the seam)
//     -> fenceDecision / fenceHoldReason          (the real fence)
//
// The three traps that would look like progress and are not, pinned below:
//   1. blanket coverage — a phase whose own section names NO file must still hold;
//   2. a verdict row counted as attribution — `[test-gate] FAIL  <phase> (exit N, …)` proves the phase
//      FAILED and never says what inside it failed (`failure-identity.js#fromVerdictRow`, in
//      `tools/gate-base-red.js#uncoveredFailPhases`), so a phase named ONLY by that row still holds;
//   3. `advance_no_new` becoming unreachable.
//
// is why `lib/landing/fence-decision.js` is deliberately NOT touched: keep the branch, make the
// phase attributable so it stops firing. The last describe asserts exactly that.
//
// Hygiene (AGENTS.md): no `process.env` writes, no handles opened, no in-tree writes, no
// sleeps. Every input is a checked-in fixture or a literal, and every call under test is pure.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The CTM project root, from this file's own place in it: a sibling-relative path keeps the test shippable
// (tooling/core-path routes to the personal destination only, so an oss-routed file may not require it).
const CTM_ROOT = path.join(__dirname, '..');
const failureIdentity = require('../lib/landing/failure-identity');
const attribution = require('../lib/landing/failure-attribution');
const fence = require('../lib/landing/fence-decision');
const { readLogicalSource } = require('../tests/helpers/source-slice');

const PHASE_FIXTURES = path.join(CTM_ROOT, 'fixtures', 'phases');
const readFixture = (name) => fs.readFileSync(path.join(PHASE_FIXTURES, name), 'utf8');

// The word exactly one branch produces once `identities.length > 0` (fence-decision.js).
const UNCOVERED_PHASE_HOLD = 'unclassified_fail';

// The five phases measured, with the kind of unit that phase's own reader produces:
// `export-layout` relays a test runner, the other four name files on the phase's own say-so.
const MEASURED_PHASES = Object.freeze([
  { phase: 'privacy', fixture: 'privacy.log.txt', unitKind: 'static' },
  { phase: 'oss-isolation-lint', fixture: 'oss-isolation-lint.log.txt', unitKind: 'static' },
  { phase: 'export-layout', fixture: 'export-layout.log.txt', unitKind: 'test' },
  { phase: 'test-substrate', fixture: 'test-substrate.log.txt', unitKind: 'static' },
  { phase: 'derived-fresh', fixture: 'derived-fresh.log.txt', unitKind: 'static' },
]);

// Red derived-fresh logs whose section names no file at all: the phase's own command never ran, or its
// command exited non-zero, which is why `phases/unattributable.json` declares them. Not a file-backed
// red — they must keep holding.
const SILENT_PHASE_FIXTURES = Object.freeze([
  'derived-fresh-no-replay-tree.log.txt',
  'derived-fresh-refresh-failed.log.txt',
]);

// A phase named ONLY by the gate's per-phase verdict row (no `[test-gate] failing: phase=` line), whose
// section names no file. The row is printed for every failed phase, so it can never be the attribution.
const VERDICT_ROW_ONLY_LOG = [
  '[test-gate] >>> privacy',
  '[privacy] paths clean scanned=1230 findings=0 review=0',
  '[privacy] secrets leak scanned=1230 findings=0 review=0',
  '[privacy] verdict leak',
  '[test-gate] FAIL  privacy (exit 1, 9s wall, 13.0 cpu-s, 1.44 cores, idle@start 0.1, foreign-test-procs 55)',
].join('\n');

// Two failing phases in one run, only ONE of which names a file in its own section.
const TWO_PHASE_LOG = [
  '[test-gate] >>> privacy',
  '[privacy] secrets leak scanned=1230 findings=0 review=0',
  '[privacy] verdict leak',
  '[test-gate] FAIL  privacy (exit 1, 9s wall, 13.0 cpu-s, 1.44 cores, idle@start 0.1, foreign-test-procs 55)',
  '[test-gate] >>> derived-fresh',
  'derived-fresh: release/capabilities.json is stale — run: node tools/capability-manifest-digest.js --write',
  '[test-gate] FAIL  derived-fresh (exit 1, 21s wall, 20.0 cpu-s, 1.0 cores, idle@start 1.0, foreign-test-procs 4)',
].join('\n');

// A run with no phase identity at all: a runner named a file and the gate never named a failing phase,
// so there is nothing to cover and `advance_no_new` must stay reachable (`fence-decision.js` warns a
// blanket phase hold would lose it).
const NO_PHASE_LOG = [
  '[run-hermetic] FAILED (1 file(s)):',
  '  - tests/task-verdict.test.js: terminal attempt failed',
].join('\n');

const VALIDATED = 'a'.repeat(40);

// `newIdentities` is the classified subset: `null` = NOT MEASURED, `[]` = measured, nothing new.
const decide = (identities, introduced) => ({
  verdict: 'FAIL', identities, newIdentities: introduced, validated: VALIDATED,
});

// The whole seam, once: fixture -> the run's identities -> the enrichment.
function throughTheSeam(fixture) {
  const log = readFixture(fixture);
  const raw = failureIdentity.identitiesFromLog(log).identities;
  const covered = attribution.attributePhaseIdentities(raw, log);
  return { log, raw, covered, added: covered.slice(raw.length) };
}

describe('the phase\'s own files reach the fence through the real seam', () => {
  for (const entry of MEASURED_PHASES) {
    test(`${entry.phase} stops holding on an uncovered phase`, () => {
      const { log, raw, covered, added } = throughTheSeam(entry.fixture);

      // (a) The identity layer ALONE still names the failing phase and nothing else in it — this is the
      //     gap, demonstrated before the fix is applied.
      assert.ok(
        raw.some((identity) => identity.kind === 'phase' && identity.phase === entry.phase && identity.key === entry.phase),
        `${entry.phase}: the run names its failing phase`,
      );
      assert.equal(
        fence.fenceHoldReason(decide(raw)),
        UNCOVERED_PHASE_HOLD,
        `${entry.phase}: unenriched, the fence holds on the uncovered phase`,
      );

      // (b) ... yet the phase's own output does name files — readers, read through the same seam.
      const units = attribution.unitsFromFailure(raw, log).units;
      assert.ok(
        units.some((unit) => unit.kind === entry.unitKind),
        `${entry.phase}: the phase's own section yields a ${entry.unitKind} unit naming files`,
      );

      // (c) The enrichment only APPENDS, in the same phase, with a kind the identity algebra allows.
      assert.deepEqual(covered.slice(0, raw.length), raw, `${entry.phase}: the run's own identities are untouched`);
      assert.ok(added.length >= 1, `${entry.phase}: at least one attributed identity is added`);
      for (const identity of added) {
        assert.notEqual(identity.kind, 'phase', `${entry.phase}: an added identity is never a phase identity`);
        assert.ok(
          failureIdentity.IDENTITY_KINDS.includes(identity.kind),
          `${entry.phase}: ${identity.kind} is a legal identity kind`,
        );
        assert.equal(identity.phase, entry.phase, `${entry.phase}: the file is attributed to the phase that named it`);
        assert.ok(identity.key, `${entry.phase}: an added identity names something`);
        assert.ok(log.includes(identity.key), `${entry.phase}: ${identity.key} comes from the phase's own output`);
      }

      // (d) headline: no longer the uncovered-phase hold, measured or not.
      assert.notEqual(fence.fenceHoldReason(decide(covered, null)), UNCOVERED_PHASE_HOLD, `${entry.phase}: held? (unmeasured)`);
      assert.notEqual(fence.fenceHoldReason(decide(covered, [])), UNCOVERED_PHASE_HOLD, `${entry.phase}: held? (nothing new)`);

      // (e) preserved: with the base classification UNMEASURED the red still HOLDS (a different
      //     word, and never an advance).
      assert.equal(fence.fenceHoldReason(decide(covered, null)), 'new_failure', `${entry.phase}: unmeasured base holds`);
      assert.equal(fence.fenceDecision(decide(covered, null)), 'hold', `${entry.phase}: unmeasured base never advances`);

      // (f) Trap 3: the branch the uncovered-phase hold was shadowing is reachable again — with nothing
      //     new, the tip advances on main's debt exactly as before.
      assert.equal(fence.fenceHoldReason(decide(covered, [])), null, `${entry.phase}: nothing new is not a hold`);
      assert.equal(fence.fenceDecision(decide(covered, [])), 'advance_no_new', `${entry.phase}: advance_no_new stays reachable`);
    });
  }
});

describe('the three failure modes the fix must not paper over', () => {
  for (const fixture of SILENT_PHASE_FIXTURES) {
    test(`trap 1: ${fixture} names no file, so its phase still holds`, () => {
      const { raw, covered, added } = throughTheSeam(fixture);
      assert.ok(
        raw.some((identity) => identity.kind === 'phase' && identity.phase === 'derived-fresh'),
        `${fixture}: the failing phase is named`,
      );
      assert.equal(added.length, 0, `${fixture}: no file was named, so nothing may be minted`);
      assert.strictEqual(covered, raw, `${fixture}: nothing added returns the caller's own list, unchanged`);
      assert.equal(fence.fenceHoldReason(decide(covered)), UNCOVERED_PHASE_HOLD, `${fixture}: still the uncovered hold`);
      assert.equal(fence.fenceDecision(decide(covered)), 'hold', `${fixture}: never advances`);
    });
  }

  test('trap 2: a phase named only by its verdict row still holds', () => {
    const raw = failureIdentity.identitiesFromLog(VERDICT_ROW_ONLY_LOG).identities;
    const phaseIdentities = raw.filter((identity) => identity.kind === 'phase');
    assert.equal(phaseIdentities.length, 1, 'the verdict row is the only thing naming the phase');
    assert.equal(phaseIdentities[0].phase, 'privacy');
    assert.equal(phaseIdentities[0].fromVerdictRow, true, 'minted by the gate\'s per-phase verdict row, and marked as such');

    const covered = attribution.attributePhaseIdentities(raw, VERDICT_ROW_ONLY_LOG);
    assert.strictEqual(covered, raw, 'the row proves the phase failed; it attributes nothing');
    assert.equal(fence.fenceHoldReason(decide(covered)), UNCOVERED_PHASE_HOLD, 'still holds');
    assert.equal(fence.fenceDecision(decide(covered)), 'hold', 'still never advances');
  });

  test('trap 2 (counterpart): the phase\'s SECTION, never the row, is the attribution', () => {
    // The same phase, whose own section DOES name a file: the row is irrelevant either way — what
    // covers the phase is the file the phase's own output printed.
    const log = readFixture('privacy.log.txt');
    const raw = failureIdentity.identitiesFromLog(log).identities;
    assert.equal(fence.fenceHoldReason(decide(raw)), UNCOVERED_PHASE_HOLD);
    const covered = attribution.attributePhaseIdentities(raw, log);
    assert.notEqual(fence.fenceHoldReason(decide(covered)), UNCOVERED_PHASE_HOLD);
    assert.equal(raw.some((identity) => identity.fromVerdictRow), false, 'nothing in this run needed the verdict row');
  });

  test('trap 3: advance_no_new is still reachable for a run that names no phase at all', () => {
    const raw = failureIdentity.identitiesFromLog(NO_PHASE_LOG).identities;
    assert.equal(raw.some((identity) => identity.kind === 'phase'), false, 'no phase was named');
    assert.ok(raw.length > 0, 'but the run did name a failure');
    const covered = attribution.attributePhaseIdentities(raw, NO_PHASE_LOG);
    assert.strictEqual(covered, raw, 'nothing to cover, nothing added');
    assert.equal(fence.fenceHoldReason(decide(covered, [])), null);
    assert.equal(fence.fenceDecision(decide(covered, [])), 'advance_no_new');
  });

  test('only the failing phase\'s OWN section is read', () => {
    const raw = failureIdentity.identitiesFromLog(TWO_PHASE_LOG).identities;
    assert.deepEqual(
      raw.filter((identity) => identity.kind === 'phase').map((identity) => identity.phase).sort(),
      ['derived-fresh', 'privacy'],
      'both failing phases are named',
    );

    const covered = attribution.attributePhaseIdentities(raw, TWO_PHASE_LOG);
    const added = covered.slice(raw.length);
    assert.deepEqual(
      added.map((identity) => `${identity.kind}/${identity.phase}`),
      ['lint/derived-fresh'],
      'only the phase whose own section named a file is enriched',
    );
    assert.equal(added[0].key, 'release/capabilities.json');

    // The silent phase is still uncovered, so the run as a whole still holds — coverage is per phase.
    assert.equal(fence.fenceHoldReason(decide(covered)), UNCOVERED_PHASE_HOLD, 'privacy still holds');
    assert.equal(fence.fenceDecision(decide(covered)), 'hold');
  });
});

describe('the wiring itself, and in the fence', () => {
  test('merge-first.js builds the identity list through the enrichment', () => {
    const source = readLogicalSource(path.join(CTM_ROOT, 'lib', 'landing', 'merge-first.js'));
    assert.match(
      source,
      /attributePhaseIdentities\(\s*failureIdentity\.identitiesFromLog\(/,
      'the fence is handed the enriched identity list, not the raw one',
    );
  });

  test('fence-decision.js keeps the uncovered-phase branch and knows nothing about the fix', () => {
    const source = readLogicalSource(path.join(CTM_ROOT, 'lib', 'landing', 'fence-decision.js'));
    const calls = source.split('if (hasUncoveredPhase(identities))').length - 1;
    assert.equal(calls, 2, 'the branch stays, in fenceDecision and fenceHoldReason');
    assert.match(source, /^function hasUncoveredPhase\(identities\) \{$/m, 'the branch itself is still there');
    assert.equal(
      source.includes('attributePhaseIdentities'),
      false,
      'the fence is fed, never taught — removes no branch',
    );
  });
});
