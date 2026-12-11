'use strict';
// @test-inputs: ../lib/landing/port-census.js ../lib/landing/failure-identity.js ../lib/landing/fence-decision.js ../lib/landing/never-block.js
// A STARRED
// RUN'S REDS ARE LOAD, NOT CODE.
// The chain under test is the real one, in the real order, with no function restated here:
// port-census.js#runPortPreflight the box's ephemeral headroom, measured before the gate
// > job.portStarved the run-level verdict
// > failure-identity.js#identitiesFromLog(log, { portStarved }) every red `loadAttributed`
// > fence-decision.js#fenceDecision(...) `hold_load`, never a code red
// > never-block.js#decide(...) host load, not the commit
// The negative control is the point: the SAME log, with the census verdict withheld, is NOT
// load-attributed — no error string in it matches `CEILING_KILL_RE` and the runner printed no STARVED
// row, because `man 7 ip` says port exhaustion has no single errno (EADDRNOTAVAIL, EADDRINUSE and
// ECONNREFUSED are all valid spellings). Classification therefore comes from the CENSUS, and this file
// exists to prove that it is load-bearing.
// Only scratch directories under os.tmpdir are written, and nothing binds a port.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const failureIdentity = require('../lib/landing/failure-identity');
const fenceDecision = require('../lib/landing/fence-decision');
const neverBlock = require('../lib/landing/never-block');
const portCensus = require('../lib/landing/port-census');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The project directory comes from the tree's own layout table.
const CTM_DIR = projectDirs().ctm;

const roots = [];
function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'starved-run-'));
  roots.push(root);
  return root;
}
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// The starvation measured at this scale: a synthetic range, 9/10 of it established.
const TOTAL = 1000;
const STARVED_PROBE = () => ({ ephemeral: { first: 1, last: TOTAL, total: TOTAL }, estab: Math.floor(TOTAL * 0.9) });

// Two reds, exactly as a starved gate prints them: the FIRST carries the errno flavour that
// no single classifier can match, the second the ceiling-kill form the runner already knows (so the
// pre-existing path is visibly unchanged). The row paths are built from the tree's own layout so no
// directory name is spelled here.
const REFUSED = `${CTM_DIR}/tests/starved-sockets.test.js`;
const KILLED = `${CTM_DIR}/tests/starved-budget.test.js`;
const ECONNREFUSED = 'Error: connect ECONNREFUSED 127.0.0.1:41337';
const CEILING = 'killed after 300000ms (timeout)';
const GATE_LOG = [
  '[test-gate] >>> ctm-selected',
  '[test-suite] FAILED (2 file(s)):',
  `  - ${REFUSED}: ${ECONNREFUSED}`,
  `  - ${KILLED}: ${CEILING}`,
  '',
  '[test-gate] failing: phase=ctm-selected',
].join('\n');

const V = 'a'.repeat(40);
const TIP = 'b'.repeat(40);

// The census verdict for this run, through the REAL preflight host (`runPortPreflight` sets the flag).
async function starvedRun() {
  const root = mkRoot();
  const job = { id: 'verify-main-1', target: 'main', tip: TIP };
  const census = await portCensus.runPortPreflight(root, job, { probe: STARVED_PROBE });
  return { job, census };
}

// One never-block unit, in the shape `failure-attribution.js` produces and `never-block.js` consumes.
function testUnit(identity, over = {}) {
  return {
    kind: 'test',
    identityKey: failureIdentity.identityKey(identity),
    phase: identity.phase || '',
    file: identity.key,
    cases: [],
    paths: [identity.key],
    ...over,
  };
}

function unitsFor(identitySet) {
  return identitySet.filter((identity) => identity.kind === 'test').map((identity) => testUnit(identity, {
    reason: identity.reason || null,
    loadAttributed: identity.loadAttributed === true,
  }));
}

// the census verdict reaches every identity — and no error pattern is involved

describe('the census, not a message, is what flags a starved run', () => {
  test('a port-starved run marks every red loadAttributed', async () => {
    const { job, census } = await starvedRun();
    assert.strictEqual(census.starved, true, 'the preflight measured a starved box');
    assert.strictEqual(job.portStarved, true, 'and the run carries the verdict');

    const { identities } = failureIdentity.identitiesFromLog(GATE_LOG, { portStarved: job.portStarved });
    assert.ok(identities.length >= 2, `the log names its reds: ${JSON.stringify(identities)}`);
    for (const identity of identities) {
      assert.strictEqual(identity.loadAttributed, true, `${identity.kind} ${identity.key} is host load`);
    }
    const refused = identities.find((identity) => identity.key.endsWith('starved-sockets.test.js'));
    assert.strictEqual(refused.reason, ECONNREFUSED, 'the row’s own reason is carried verbatim');
    // The mechanism is the census, not a pattern: the reason matches no kill form, and the runner
    // printed no STARVED row at all (it never re-ran anything — the box could not).
    assert.strictEqual(failureIdentity.CEILING_KILL_RE.test(refused.reason), false);
    assert.deepStrictEqual([...failureIdentity.loadEvidenceFromLog(GATE_LOG).starved], []);
  });

  test('the same log WITHOUT the census verdict is not load-attributed', () => {
    const { identities } = failureIdentity.identitiesFromLog(GATE_LOG);
    const refused = identities.find((identity) => identity.key.endsWith('starved-sockets.test.js'));
    assert.strictEqual(refused.loadAttributed, false, 'an EADDRNOTAVAIL/EADDRINUSE/ECONNREFUSED text is not load evidence');
    // The ceiling-kill form keeps working exactly as before — the two sources are OR'd,
    // never conflated.
    const killed = identities.find((identity) => identity.key.endsWith('starved-budget.test.js'));
    assert.strictEqual(killed.loadAttributed, true, 'a kill message is still load evidence on its own');
  });

  test('identitiesFromLog keeps its contract: a missing/absent options object changes nothing', () => {
    const explicit = failureIdentity.identitiesFromLog(GATE_LOG, { portStarved: false });
    const implicit = failureIdentity.identitiesFromLog(GATE_LOG);
    assert.deepStrictEqual(explicit.identities, implicit.identities);
    assert.strictEqual(failureIdentity.runStarved(undefined), false);
    assert.strictEqual(failureIdentity.runStarved('true'), false, 'only a measured `true` counts');
    assert.strictEqual(failureIdentity.runStarved(true), true);
  });
});

// the fence — `hold_load`, never a code red

describe('fenceDecision answers hold_load for the starved run', () => {
  test('the run advances nothing and is attributed to load', async () => {
    const { job } = await starvedRun();
    const { identities, readable, sawGatePhase } = failureIdentity.identitiesFromLog(GATE_LOG, { portStarved: job.portStarved });
    assert.strictEqual(readable, true);
    assert.strictEqual(sawGatePhase, true);
    const introduced = identities.filter((identity) => identity.kind === 'test');
    const decision = fenceDecision.fenceDecision({ verdict: 'FAIL', identities, newIdentities: introduced, validated: V, publishedDebt: null });
    assert.strictEqual(decision, 'hold_load');
    assert.strictEqual(fenceDecision.fenceHoldReason({ verdict: 'FAIL', identities, newIdentities: introduced, validated: V, publishedDebt: null }), 'load_attributed');
  });

  test('without the census verdict the same run is a NEW FAILURE — the tip is blamed', async () => {
    const { job } = await starvedRun();
    // The refused red ALONE: the kill message beside it is load evidence on its own, so mixing
    // the two would hide which source decided. This is the run is about — an errno no classifier
    // can match.
    const refusedOf = (identities) => identities.filter((identity) => identity.key.endsWith('starved-sockets.test.js'));
    const starved = refusedOf(failureIdentity.identitiesFromLog(GATE_LOG, { portStarved: job.portStarved }).identities);
    const bare = refusedOf(failureIdentity.identitiesFromLog(GATE_LOG).identities);
    assert.strictEqual(fenceDecision.fenceDecision({ verdict: 'FAIL', identities: starved, newIdentities: starved, validated: V, publishedDebt: null }), 'hold_load');
    const decision = fenceDecision.fenceDecision({ verdict: 'FAIL', identities: bare, newIdentities: bare, validated: V, publishedDebt: null });
    assert.notStrictEqual(decision, 'hold_load', 'nothing says load, so the fence holds on the tip');
    assert.strictEqual(decision, 'hold');
    assert.strictEqual(fenceDecision.fenceHoldReason({ verdict: 'FAIL', identities: bare, newIdentities: bare, validated: V, publishedDebt: null }), 'new_failure');
  });
});

// never-block — host load, not the landed commit (the real `decide`, never a restatement)

describe('never-block does not answer code_red for the starved run', () => {
  test('the starved run’s reds are host load: quarantined as a kill, never code_red', async () => {
    const { job } = await starvedRun();
    const { identities } = failureIdentity.identitiesFromLog(GATE_LOG, { portStarved: job.portStarved });
    const units = unitsFor(identities);
    assert.strictEqual(units.length, 2);
    const decision = neverBlock.decide({
      units,
      unattributable: [],
      skipped: null,
      sawGatePhase: true,
      members: [{ id: '01job', tip: TIP }],
      // No member touched either file: the load exclusion in step 2 withholds a fast revert.
      pathTouchers: new Map(),
      counts: neverBlock.countActions([]),
      caps: neverBlock.codeRedCaps(),
    });
    assert.notStrictEqual(decision.action, 'code_red', `a starved run must not spend code-red budget: ${JSON.stringify(decision)}`);
    assert.strictEqual(decision.action, 'quarantine', 'a load-attributed test kill is quarantined as a `(file)` entry');
    assert.deepStrictEqual(decision.entries.map((entry) => entry.file), [REFUSED, KILLED]);
  });

  test('the flag is load-bearing in the FENCE and on the units, and no longer in `decide`\'s disposition', async () => {
    const { job } = await starvedRun();
    const starved = unitsFor(failureIdentity.identitiesFromLog(GATE_LOG, { portStarved: job.portStarved }).identities);
    const bare = unitsFor(failureIdentity.identitiesFromLog(GATE_LOG).identities);
    const input = { unattributable: [], skipped: null, sawGatePhase: true, members: [{ id: '01job', tip: TIP }], pathTouchers: new Map(), counts: neverBlock.countActions([]), caps: neverBlock.codeRedCaps() };
    assert.strictEqual(neverBlock.decide({ ...input, units: starved }).action, 'quarantine', 'the census verdict makes it host load');
    // CHANGED THIS EXPECTATION — do not read it as a test weakened to pass. Pre-
    // `quarantinable` required `(cases.length || loadAttributed)` on EVERY test unit, so the half of this
    // fixture that carries no census verdict (a whole-file red with no case titles) was not quarantinable
    // and fell through to `fix_forward`/`main_red` — that gap is the whole-file-red case
    // makes the predicate FILE-level, so BOTH
    // halves of this fixture are now quarantinable and `decide` answers the SAME disposition for both:
    // `quarantine`/`untouched` (the file is untouched either way — nothing in the range named it).
    // What the census verdict still decides is asserted beside this test, where it is still true: the
    // fence (`fenceDecision` → `hold_load`, `fenceHoldReason` → `load_attributed`) and every unit's
    // `loadAttributed` flag. The flag is load-bearing there, not in `decide`'s disposition.
    const bareDecision = neverBlock.decide({ ...input, units: bare });
    assert.strictEqual(bareDecision.action, 'quarantine', `quarantines an untouched whole-file red either way: ${JSON.stringify(bareDecision)}`);
    assert.strictEqual(bareDecision.reason, 'untouched');
    // ...and it is still never an escalation: a starved run spends no code-red budget (the property).
    assert.notStrictEqual(bareDecision.action, 'code_red');
  });

  // own lane: when triage SKIPPED (the base rerun never reached a verdict — the shape a
  // box with no ephemeral ports produces), `never-block.js` still answers `code_red`/`run_unresolved`
  // for units that are NOT static/lint, `loadAttributed` or not. Part of it is that the flag is CARRIED
  // (asserted below); the action on that path is never-block's decision, so this file reports the gap
  // rather than asserting it away.
  test('a skipped triage still carries the run-level flag on every unit', async () => {
    const { job } = await starvedRun();
    const units = unitsFor(failureIdentity.identitiesFromLog(GATE_LOG, { portStarved: job.portStarved }).identities);
    const decision = neverBlock.decide({
      units,
      unattributable: [],
      skipped: 'rerun on base failed: spawn EAGAIN',
      sawGatePhase: true,
      members: [{ id: '01job', tip: TIP }],
      pathTouchers: new Map(),
      counts: neverBlock.countActions([]),
      caps: neverBlock.codeRedCaps(),
    });
    assert.ok(decision.units.every((unit) => unit.loadAttributed === true), 'the census verdict survives to the decision');
    // OBSERVED against the tree as it stands: `action: 'code_red'`, `reason: 'run_unresolved'`
    // (never-block.js step 3 exempts static/lint units only). Not asserted here on purpose — it is not a
    // decision, and a test that pinned it would fail the moment never-block's owner widens step 3.
  });
});
