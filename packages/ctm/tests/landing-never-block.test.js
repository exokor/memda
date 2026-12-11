'use strict';
// @test-inputs: ../lib/landing/never-block.js ../lib/landing/never-block-settle.js ../lib/landing/failure-attribution.js fixtures/landing/verify-no-verdict.log.txt fixtures/landing/verify-test-substrate-freeze.log.txt
// The ONE
// immediate decision per held FAIL, and its dispatch.
//
// Two halves, both here because they are one acceptance story:
//   * `never-block.js#decide` is PURE, so the whole procedure is a table test (the caps
//     and the rolling-window counter) — no repository, no clock.
//   * `never-block-settle.js#settle` is the side-effecting half; its deps are ALL injectable, so the
//     revert / revert-conflict / fix-forward dispatches run against a scratch repository
//     (`tests/helpers/landing-world.js#mkWorld`) with `buildRevert`/`enqueueRevert`/`recordVerdict`/
//     `findCulprit`/`reproducesAt` stubbed — no gate, no scan, no queue job.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const never = require('../lib/landing/never-block');
const neverBlockSettle = require('../lib/landing/never-block-settle');
const failureAttribution = require('../lib/landing/failure-attribution');
const failureIdentity = require('../lib/landing/failure-identity');
const fixRequest = require('../lib/landing/fix-request');
const autoQuarantine = require('../lib/landing/auto-quarantine');
const quarantineLib = require('../../../tools/quarantine-lib');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// Every project directory below comes from the tree's own layout table (`tools/lib-repo-layout.js`), so the
// OSS export's `packages/ctm` resolves here exactly as this checkout's directory does — no directory name
// is ever spelled in this file (`tools/layout-literal-lint.js` fails a test that hardcodes one).
const CTM_DIR = projectDirs().ctm;

const {
  mkWorld, commitFile, landingDir, metricLines, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- the pure-decision fixtures ---------------------------------------------------------------------

function testUnit(file, cases = [], over = {}) {
  return {
    kind: 'test',
    identityKey: failureIdentity.identityKey({ kind: 'test', phase: '', key: file }),
    phase: '',
    file,
    cases,
    paths: [file],
    ...over,
  };
}

function staticUnit(paths, over = {}) {
  return {
    kind: 'static',
    identityKey: failureIdentity.identityKey({ kind: 'phase', phase: 'privacy', key: 'privacy' }),
    phase: 'privacy',
    file: null,
    cases: [],
    paths,
    ...over,
  };
}

function lintUnit(paths) {
  return {
    kind: 'lint',
    identityKey: failureIdentity.identityKey({ kind: 'lint', phase: 'ctm-lint', key: 'node bin/x-lint.js' }),
    phase: 'ctm-lint',
    file: null,
    cases: [],
    paths,
  };
}

function membersOf(...ids) {
  return ids.map((id) => ({ id, jobId: id, tip: `tip-${id}` }));
}

function touchers(pairs) {
  const map = new Map();
  for (const [file, ids] of pairs) map.set(file, new Set(ids));
  return map;
}

function input(over = {}) {
  return {
    units: [],
    unattributable: [],
    skipped: null,
    members: [],
    pathTouchers: new Map(),
    regenerateOwner: () => null,
    counts: { lastHour: 0, lastDay: 0 },
    caps: never.CODE_RED_DEFAULTS,
    ...over,
  };
}

// --- The code-red caps ----------------------------------------------------------------------

describe('the code-red caps', () => {
  test('16 unresolved identities → code_red on the per-verify cap', () => {
    // REBASED this fixture, and the change is deliberate — do not read it as a test weakened to
    // pass. It used to reach the cap with UNTOUCHED test FILES; the fix makes EVERY `kind:'test'` unit with a
    // `file` quarantinable (step 2's fast revert already ran above), so the quarantine branch — hoisted
    // ABOVE the caps — now answers those instead. The cap itself is UNCHANGED: what it
    // bounds is a red with NOTHING that can become a ledger entry — here, sixteen FILE-LESS test units
    // (`kind:'test'`, `file:''`), which can name no entry at all. The companion assertion right below
    // shows the same sixteen identities WITH files quarantining instead of spending the cap.
    const units = Array.from({ length: 16 }, (unused, index) => testUnit('', [`case ${index}`]));
    const decision = never.decide(input({ units }));
    assert.strictEqual(decision.action, 'code_red');
    assert.strictEqual(decision.reason, 'per_verify');
    // ...and the same sixteen identities, each naming a FILE, quarantine instead of spending the cap.
    const withFiles = Array.from({ length: 16 }, (unused, index) => testUnit(`t/f${index}.test.js`, ['a case']));
    const untouched = never.decide(input({ units: withFiles }));
    assert.strictEqual(untouched.action, 'quarantine');
    assert.strictEqual(untouched.entries.length, 16);
  });

  // CHANGED THESE TWO FIXTURES (and only the fixtures): the caps can only be reached by a red
  // that DOES name a failing TEST unit — a units-less red is degraded to `fix_forward`/`main_red_no_units`
  // BEFORE any cap is tested (the guard moved ahead of every `code_red` return), so a
  // `staticUnit`-only red no longer reaches a cap at all. The assertions — "the hour/day cap fires" — are
  // unchanged; the fixture now carries the test unit the rule requires.
  //
  // REBASED THE FIXTURE ONE STEP FURTHER: a file-bearing test unit always quarantines now, so
  // the only red that reaches a rolling cap is one whose test unit has NO file (it names nothing a ledger
  // entry could hold). `testUnit('', …)` is exactly that shape; the cap is what answers, as asserted.
  test('15 identities pass the per-verify cap, and counts.lastHour = 15 → code_red on the hour cap', () => {
    const units = [testUnit('', ['a case'])];
    assert.notStrictEqual(never.decide(input({ units })).action, 'code_red');
    const decision = never.decide(input({ units, counts: { lastHour: 15, lastDay: 15 } }));
    assert.strictEqual(decision.action, 'code_red');
    assert.strictEqual(decision.reason, 'per_hour');
  });

  test('counts.lastDay = 180 → code_red on the day cap', () => {
    const decision = never.decide(input({
      units: [testUnit('', ['a case'])],
      counts: { lastHour: 0, lastDay: 180 },
    }));
    assert.strictEqual(decision.action, 'code_red');
    assert.strictEqual(decision.reason, 'per_day');
  });

  test('an unfinished base rerun: no unit → fix_forward main_red_no_units; a touched test unit → code_red run_unresolved; an untouched test unit → quarantine', () => {
    // A gate transcript that SAW a phase and named nothing is a verdict-shaped red.
    // (f): a run that never reached a phase at all is the `hold` case below.
    //
    // CHANGED THIS EXPECTATION (do not read it as a test weakened to pass): it was
    // `code_red`/`run_unresolved`, and that is exactly the shape that opened file-less code-red
    // requests in a long red window. "A `code_red` request with zero test-file units is a bug" — with no
    // `test` unit the decision degrades to `fix_forward`/`main_red_no_units`, which `settle` still records
    // as one `never_block` row (the red stays visible) and never turns into a wait.
    const skipped = 'the base rerun did not finish for x';
    const none = never.decide(input({ units: [], skipped, sawGatePhase: true }));
    assert.strictEqual(none.action, 'fix_forward');
    assert.strictEqual(none.reason, 'main_red_no_units');
    // INVERTED this expectation deliberately (do not read it as a test weakened to pass): an
    // UNTOUCHED test unit is now quarantinable at FILE level, so the skipped guard no longer swallows it.
    // A whole-file failure carries no case titles and no `loadAttributed` flag, and requiring
    // `cases.length || loadAttributed` made exactly that shape unreachable — the long red, where an
    // untouched failing test was never quarantined and no quarantines or reverts landed.
    const withTest = never.decide(input({ units: [testUnit('t/a.test.js', ['a case'])], skipped }));
    assert.strictEqual(withTest.action, 'quarantine');
    assert.strictEqual(withTest.reason, 'untouched');
    // ...and the guard is NARROWED, not deleted: it survives for the ONE shape that can name nothing a
    // ledger entry could hold — a FILE-LESS test unit (`kind:'test'`, `file:''`). The fix removed the
    // "touched" veto, so a touched TEST FILE is quarantinable now (step 2's fast revert already ran above);
    // the run_unresolved guard therefore answers a red whose test unit has no file at all.
    const touched = never.decide(input({
      units: [testUnit('', ['a case'])],
      skipped,
      members: membersOf('a', 'b'),
    }));
    assert.strictEqual(touched.action, 'code_red');
    assert.strictEqual(touched.reason, 'run_unresolved');
  });

  test('an unfinished base rerun with only static units (a privacy red naming its files) → fix_forward, not code red', () => {
    const decision = never.decide(input({ units: [staticUnit(['p/one.js', 'docs/x.html'])], skipped: 'the base rerun did not finish for x' }));
    assert.strictEqual(decision.action, 'fix_forward');
  });

  test('33 test units resolved by ONE member (a 1-member range) → revert, never code_red', () => {
    const units = Array.from({ length: 33 }, (unused, index) => testUnit(`t/f${index}.test.js`, ['a case']));
    const decision = never.decide(input({ units, members: membersOf('a') }));
    assert.strictEqual(decision.action, 'revert');
    assert.strictEqual(decision.culpritMemberId, 'a');
  });
});

// --- The privacy shape (known fast from one path toucher) --------------------------------

describe('a privacy unit, one toucher in a 3-member range', () => {
  const FILE = `${CTM_DIR}/tests/agent-cli-update-wait.test.js`;

  test('one toucher for every named path → revert with that member', () => {
    const decision = never.decide(input({
      units: [staticUnit([FILE])],
      members: membersOf('A', 'B', 'C'),
      pathTouchers: touchers([[FILE, ['A']]]),
    }));
    assert.strictEqual(decision.action, 'revert');
    assert.strictEqual(decision.culpritMemberId, 'A');
  });

  test('two touchers for the one path → fix_forward naming both, never a revert', () => {
    const decision = never.decide(input({
      units: [staticUnit([FILE])],
      members: membersOf('A', 'B', 'C'),
      pathTouchers: touchers([[FILE, ['A', 'B']]]),
    }));
    assert.strictEqual(decision.action, 'fix_forward');
    assert.deepStrictEqual(decision.members, ['A', 'B']);
  });

  test('different single touchers per path → fix_forward (never one offender)', () => {
    const other = `${CTM_DIR}/tests/other.test.js`;
    const decision = never.decide(input({
      units: [staticUnit([FILE, other])],
      members: membersOf('A', 'B'),
      pathTouchers: touchers([[FILE, ['A']], [other, ['B']]]),
    }));
    assert.strictEqual(decision.action, 'fix_forward');
  });
});

// --- The derived-index shape ------------------------------------------------------------

describe('a path owned by a landing.regenerate[] entry', () => {
  test('every path owned → regenerate, with the unique entries', () => {
    const entry = { paths: [`${CTM_DIR}/docs/INDEX.html`], run: 'node tools/generate-doc-index.js' };
    const owner = (candidate) => (candidate === entry.paths[0] ? entry : null);
    const decision = never.decide(input({
      units: [staticUnit(entry.paths)],
      members: membersOf('A', 'B'),
      regenerateOwner: owner,
    }));
    assert.strictEqual(decision.action, 'regenerate');
    assert.deepStrictEqual(decision.regenerate, [entry]);
  });

  test('one unowned path among the units → not a regenerate decision', () => {
    const entry = { paths: [`${CTM_DIR}/docs/INDEX.html`], run: 'x' };
    const owner = (candidate) => (candidate === entry.paths[0] ? entry : null);
    const decision = never.decide(input({
      units: [staticUnit(entry.paths), staticUnit([`${CTM_DIR}/docs/other.html`])],
      members: membersOf('A', 'B'),
      regenerateOwner: owner,
    }));
    assert.notStrictEqual(decision.action, 'regenerate');
  });
});

// --- Quarantine, the two-toucher fix-forward, load kills and lint/main-red -------------------

describe('quarantine and the fix-forward fallbacks', () => {
  const FILE = `${CTM_DIR}/tests/flaky.test.js`;

  test('an untouched test unit with two case titles → quarantine with two case-level entries', () => {
    const decision = never.decide(input({
      units: [testUnit(FILE, ['alpha one', 'beta two'])],
      members: membersOf('A', 'B'),
      pathTouchers: touchers([[`${CTM_DIR}/tests/other.js`, ['A', 'B']]]),
    }));
    assert.strictEqual(decision.action, 'quarantine');
    assert.strictEqual(decision.entries.length, 2);
    assert.deepStrictEqual(decision.entries.map((entry) => entry.test), ['alpha one', 'beta two']);
    assert.strictEqual(decision.entries[0].file, FILE);
  });

  test('the same file touched by ONE member → revert', () => {
    const decision = never.decide(input({
      units: [testUnit(FILE, ['a case'])],
      members: membersOf('A', 'B'),
      pathTouchers: touchers([[FILE, ['A']]]),
    }));
    assert.strictEqual(decision.action, 'revert');
    assert.strictEqual(decision.culpritMemberId, 'A');
  });

  test('a loadAttributed ceiling kill with no case → a `(file)` entry', () => {
    const decision = never.decide(input({
      units: [testUnit(FILE, [], { loadAttributed: true, reason: 'killed after 300000ms (timeout)' })],
      members: membersOf('A', 'B'),
      pathTouchers: new Map(),
    }));
    assert.strictEqual(decision.action, 'quarantine');
    assert.deepStrictEqual(decision.entries.map((entry) => entry.test), ['(file)']);
    assert.strictEqual(decision.entries[0].evidenceHint, 'killed after 300000ms (timeout)');
  });

  test('a test unit with no case titles that is NOT loadAttributed → quarantine with a (file) entry', () => {
    // INVERTED this expectation from `fix_forward`/`main_red` on purpose (do not read it as a
    // test weakened to pass): `quarantinable` is file-level now, so a case-less, un-attributed test unit
    // quarantines as a whole-file `(file)` entry. A whole-file failure carries no case titles and no
    // `loadAttributed` flag, and the old predicate (`cases.length || loadAttributed`) made exactly that
    // shape unreachable — every untouched whole-file failure fell through to fix_forward (the long red).
    const decision = never.decide(input({
      units: [testUnit(FILE, [], { loadAttributed: false })],
      members: membersOf('A', 'B'),
      pathTouchers: new Map(),
    }));
    assert.strictEqual(decision.action, 'quarantine');
    assert.strictEqual(decision.reason, 'untouched');
    assert.deepStrictEqual(decision.entries.map((entry) => entry.test), ['(file)']);
  });

  test('an unattributable phase → fix_forward main_red_no_units', () => {
    const decision = never.decide(input({
      units: [],
      unattributable: ['phase\u0000memda-unit\u0000memda-unit'],
      members: membersOf('A'),
    }));
    assert.strictEqual(decision.action, 'fix_forward');
    // A phase identity is not a test file, so no `code_red` may be opened for it.
    assert.strictEqual(decision.reason, 'main_red_no_units');
    assert.deepStrictEqual(decision.members, []);
  });
});

// --- the load-attribution exclusion inside step 2 --------------------------------------------------

// A `loadAttributed` unit is a ceiling kill or a starved run — HOST LOAD (`failure-identity.js`'s
// `CEILING_KILL_RE`/`STARVED_ROW_RE`), never evidence against a landed commit. It may support a
// fast revert only when the candidate member actually touched one of its paths; an untouched one
// withholds the revert and the decision falls through (step 4's quarantine `(file)` entry for a case-less
// test kill).
describe('step 2 withholds a fast revert on an untouched loadAttributed unit', () => {
  const KILLED = `${CTM_DIR}/tests/load-killed.test.js`;
  const KILL = 'killed after 300000ms (possible synchronous spin)';

  test('a 1-member range whose only unit is an untouched loadAttributed test kill → quarantine `(file)`', () => {
    const decision = never.decide(input({
      units: [testUnit(KILLED, [], { loadAttributed: true, reason: KILL })],
      members: membersOf('A'),
      pathTouchers: new Map(),
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'untouched');
    assert.strictEqual(decision.entries.length, 1);
    assert.strictEqual(decision.entries[0].file, KILLED);
    assert.strictEqual(decision.entries[0].test, '(file)');
    assert.strictEqual(decision.entries[0].evidenceHint, KILL);
  });

  test('a 1-member range whose loadAttributed unit the member DID touch → revert', () => {
    const decision = never.decide(input({
      units: [testUnit(KILLED, [], { loadAttributed: true, reason: KILL })],
      members: membersOf('A'),
      pathTouchers: touchers([[KILLED, ['A']]]),
    }));
    assert.strictEqual(decision.action, 'revert', JSON.stringify(decision));
    assert.strictEqual(decision.culpritMemberId, 'A');
    assert.strictEqual(decision.reason, 'single_member');
  });

  test('an untouched load kill withholds the revert beside a touched non-load unit, and both quarantine', () => {
    // The rule is per-UNIT and literal: EVERY unit must be non-loadAttributed or carry the candidate, so
    // one untouched load kill withholds step 2 even when another unit does implicate the member. Safe, and
    // never a revert on load.
    //
    // REBASED the expected action, deliberately — the touched half no longer rides on `forward`.
    // The "nobody in V..tip touched the file" veto is GONE: step 2 already ran above and found no fast
    // offender, so BY HERE the red is main's debt whatever touched it, and the touched non-load failure is
    // quarantined like the untouched kill. Two entries, one red, `forward: null` (nothing was left over);
    // the entry evidence names the toucher the old `forward` half used to carry.
    const decision = never.decide(input({
      units: [
        testUnit(KILLED, ['a real assertion'], { loadAttributed: false }),
        testUnit(`${CTM_DIR}/tests/starved.test.js`, [], { loadAttributed: true, reason: KILL }),
      ],
      members: membersOf('A'),
      pathTouchers: touchers([[KILLED, ['A']]]),
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'untouched');
    assert.strictEqual(decision.forward, null);
    const byFile = new Map(decision.entries.map((entry) => [entry.file, entry]));
    assert.deepStrictEqual(byFile.get(KILLED),
      { file: KILLED, test: 'a real assertion', evidenceHint: 'touched by A in V..tip' });
    assert.deepStrictEqual(byFile.get(`${CTM_DIR}/tests/starved.test.js`),
      { file: `${CTM_DIR}/tests/starved.test.js`, test: '(file)', evidenceHint: KILL });
  });

  test('the same withholding holds for the one-toucher case (no single member)', () => {
    const decision = never.decide(input({
      units: [testUnit(KILLED, [], { loadAttributed: true, reason: KILL })],
      members: membersOf('A', 'B'),
      pathTouchers: new Map(),
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.deepStrictEqual(decision.entries.map((entry) => entry.test), ['(file)']);
  });
});

// --- the caps and the rolling-window counter --------------------------------------------------------

describe('codeRedCaps and countActions', () => {
  test('codeRedCaps reads finite positive integers and falls back otherwise', () => {
    assert.deepStrictEqual(never.codeRedCaps({}), { perVerify: 15, perHour: 15, perDay: 180 });
    assert.deepStrictEqual(
      never.codeRedCaps({ LAND_CODE_RED_PER_VERIFY: '7', LAND_CODE_RED_PER_HOUR: '8', LAND_CODE_RED_PER_DAY: '9' }),
      { perVerify: 7, perHour: 8, perDay: 9 },
    );
    for (const bad of ['0', '-3', '15.5', 'abc', '']) {
      assert.strictEqual(never.codeRedCaps({ LAND_CODE_RED_PER_VERIFY: bad }).perVerify, 15, `floors ${bad}`);
    }
  });

  test('countActions counts only automatic never_block rows inside each window', () => {
    const now = Date.parse('2026-11-14T12:00:00Z');
    const rows = [
      { event: 'never_block', action: 'revert', at: '2026-11-14T11:30:00Z' },
      { event: 'never_block', action: 'quarantine', at: '2026-11-14T11:00:01Z' },
      { event: 'never_block', action: 'code_red', at: '2026-11-14T11:59:00Z' },
      { event: 'never_block', action: 'hold', at: '2026-11-14T11:59:30Z' },
      { event: 'never_block', action: 'fix_forward', at: '2026-11-13T13:00:00Z' },
      { event: 'verify_culprit', action: 'revert', at: '2026-11-14T11:59:00Z' },
      { event: 'never_block', action: 'revert', at: '2026-11-10T11:59:00Z' },
      { event: 'never_block', action: 'revert', at: '2026-11-14T13:00:00Z' },
    ];
    assert.deepStrictEqual(never.countActions(rows, now), { lastHour: 2, lastDay: 3 });
    assert.ok(!never.AUTOMATIC_ACTIONS.includes('hold'), 'a hold is not an automatic action');
    assert.deepStrictEqual(never.countActions(null, now), { lastHour: 0, lastDay: 0 });
    assert.deepStrictEqual(never.countActions(rows, NaN), { lastHour: 0, lastDay: 0 });
  });
});

// --- (f): a gate that never reached a phase verdict HOLDS ---------------------------

// A no-verdict run fixture (absolute worktree paths rewritten): the gate exited 2 on
// `--plan-base … is not an ancestor of HEAD`, printed
// no phase header and named no identity.
const NO_VERDICT_FIXTURE = path.join(__dirname, 'fixtures', 'landing', 'verify-no-verdict.log.txt');
// A `test-substrate` freeze red fixture (see landing-failure-attribution.test.js for the row-by-row read).
const FREEZE_FIXTURE = path.join(__dirname, 'fixtures', 'landing', 'verify-test-substrate-freeze.log.txt');
// The frozen file is named by the gate's OWN row (`  - <path>: <n> lines exceeds its freeze <m> …`), so
// the expectation is read OUT of the fixture transcript instead of being spelled here: the transcript
// is a fixture log, not source, while a `bin/…` literal in TEST SOURCE is re-spelled to this
// destination's bin directory (`tools/` in the OSS export), and the two would then disagree in that tree.
// The regex still pins the exact token the parser must pull out: the path alone, never the row's tail.
const FROZEN_ROW_RE = /^\s+- (\S+): \d+ lines exceeds its freeze \d+/m;

describe('a no-verdict run COMMITS unless an automatic action is in flight', () => {
  // This run used to
  // be a TERMINAL `hold`/`no_verdict` that produced no side effect at all. A hold may
  // persist only while an automatic action is in flight or scheduled, so
  // with nothing in flight the resolver must commit: zero identities means nothing to quarantine, so the
  // committed action is `fix_forward`/`main_red` (main is red, no automatic action applies) — never
  // `code_red`, which is forbidden here.
  test('zero units, zero unattributable and no gate phase → fix_forward main_red, never a terminal hold', () => {
    const decision = never.decide(input({ units: [], unattributable: [], sawGatePhase: false }));
    assert.strictEqual(decision.action, 'fix_forward');
    assert.strictEqual(decision.reason, 'main_red');
    assert.deepStrictEqual(decision.units, []);
    assert.deepStrictEqual(decision.members, []);
    // An ABSENT `actionInFlight` is false — the conservative reading, and the one a caller that never
    // passed it gets.
    assert.strictEqual(never.decide(input({ units: [], unattributable: [] })).action, 'fix_forward');
    assert.notStrictEqual(decision.action, 'code_red', 'a no-verdict run is never a code red');
    // A hold is permitted ONLY while an automatic action is in flight or scheduled — the transient
    // case, and the only input value that permits one.
    const transient = never.decide(input({ units: [], unattributable: [], sawGatePhase: false, actionInFlight: true }));
    assert.strictEqual(transient.action, 'hold');
    assert.strictEqual(transient.reason, 'no_verdict');
    assert.deepStrictEqual(transient.units, []);
    // ...but a phase WAS seen, or an identity WAS named: the ordinary path is unchanged — with the
    // ONE change: a run that names no test file is never a `code_red`, it degrades to
    // `fix_forward`/`main_red_no_units`. It was `code_red`/`run_unresolved` before this change.
    assert.strictEqual(
      never.decide(input({ units: [], unattributable: [], sawGatePhase: true, skipped: 'the base rerun did not finish' })).action,
      'fix_forward',
    );
    assert.strictEqual(
      never.decide(input({ units: [], unattributable: ['phase\u0000x\u0000x'], sawGatePhase: false })).action,
      'fix_forward',
    );
    // ...and a hold is still permitted for a phase-seen no-verdict run while an action is in flight.
    assert.strictEqual(
      never.decide(input({ units: [], unattributable: [], sawGatePhase: false, actionInFlight: true })).reason,
      'no_verdict',
    );
  });

  test('the live no-verdict log parses to no identity and no phase header', () => {
    const log = fs.readFileSync(NO_VERDICT_FIXTURE, 'utf8');
    const parsed = failureIdentity.identitiesFromLog(log);
    assert.deepStrictEqual(parsed.identities, []);
    assert.strictEqual(parsed.sawGatePhase, false);
    // The run is exactly the case step 0 names: nothing to attribute, nothing seen — and before
    // `decide` answered `code_red run_unresolved` for it. The fix commits it instead of holding.
    const committed = never.decide(input({ units: [], unattributable: [], sawGatePhase: parsed.sawGatePhase }));
    assert.strictEqual(committed.action, 'fix_forward');
    assert.strictEqual(committed.reason, 'main_red');
    const transient = never.decide(input({ units: [], unattributable: [], sawGatePhase: parsed.sawGatePhase, actionInFlight: true }));
    assert.strictEqual(transient.action, 'hold');
  });

  test('settle on the no-verdict fixture commits; with an action in flight it holds transiently', async () => {
    // With nothing in flight the run becomes main's debt — ONE metrics row and ONE fix request
    // (`main_red`), never a bare terminal hold.
    const committedWorld = mkWorld();
    const committedTip = commitFile(committedWorld.repo, `${CTM_DIR}/tests/verdict-less.test.js`, 'x\n', 'member 0');
    const committed = await neverBlockSettle.settle({
      ctx: { root: landingDir(committedWorld), cwd: committedWorld.repo },
      due: { target: 'main', tip: committedTip, base: committedWorld.base, config: { regenerate: [] } },
      logText: fs.readFileSync(NO_VERDICT_FIXTURE, 'utf8'),
      base: committedWorld.base,
      members: [{ id: 'job-0', jobId: 'job-0', tip: committedTip, job: { id: 'job-0' } }],
      diagnosis: { identities: [], triaged: { skipped: null } },
      jobId: 'verify-main-000000000000',
      row: (entry) => entry,
      deps: {
        nowMs: Date.parse('2026-11-14T12:00:00Z'),
        recordVerdict: () => { throw new Error('no sole toucher, so no verdict is recorded'); },
      },
    });
    assert.strictEqual(committed.action, 'fix_forward');
    assert.strictEqual(committed.reason, 'never_block_fix_forward');
    assert.strictEqual(committed.decision, 'main_red');
    const committedRows = metricLines(committedWorld).filter((line) => line.event === 'never_block');
    assert.strictEqual(committedRows.length, 1, JSON.stringify(committedRows));
    assert.strictEqual(committedRows[0].action, 'fix_forward');
    assert.strictEqual(committedRows[0].reason, 'main_red');
    assert.ok(committedRows[0].fixRequest, 'the committed run names the request it wrote');
    const requests = await fixRequest.readFixRequests(landingDir(committedWorld));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].kind, 'main_red');
    assert.strictEqual(requests[0].id, committed.fixRequest);

    // ...and the transient half: an automatic action IS in flight, so the hold is honest — one row, no
    // request, no verdict.
    const heldWorld = mkWorld();
    const heldTip = commitFile(heldWorld.repo, `${CTM_DIR}/tests/verdict-less.test.js`, 'x\n', 'member 0');
    const held = await neverBlockSettle.settle({
      ctx: { root: landingDir(heldWorld), cwd: heldWorld.repo },
      due: { target: 'main', tip: heldTip, base: heldWorld.base, config: { regenerate: [] } },
      logText: fs.readFileSync(NO_VERDICT_FIXTURE, 'utf8'),
      base: heldWorld.base,
      members: [{ id: 'job-0', jobId: 'job-0', tip: heldTip, job: { id: 'job-0' } }],
      diagnosis: { identities: [], triaged: { skipped: null } },
      jobId: 'verify-main-000000000000',
      actionInFlight: true,
      row: (entry) => entry,
      deps: {
        nowMs: Date.parse('2026-11-14T12:00:00Z'),
        recordVerdict: () => { throw new Error('a hold records nothing'); },
      },
    });
    assert.strictEqual(held.action, 'hold');
    assert.strictEqual(held.reason, 'never_block_hold');
    const heldRows = metricLines(heldWorld).filter((line) => line.event === 'never_block');
    assert.strictEqual(heldRows.length, 1, JSON.stringify(heldRows));
    assert.strictEqual(heldRows[0].action, 'hold');
    assert.strictEqual(heldRows[0].reason, 'no_verdict');
    assert.strictEqual(heldRows[0].fixRequest, null, 'no request is written for a hold');
    assert.deepStrictEqual(await fixRequest.readFixRequests(landingDir(heldWorld)), [], 'no fix-request file');
  });
});

// --- (e): the request carries what no unit could attribute ---------------------------

// The observed collision: two reds whose only identity was an unattributable phase hashed to the SAME
// request file, and the second found the first's `session` already recorded — no push, no session.
describe('distinct reds never share a request id', () => {
  function phaseOnlyLog(phase) {
    return [
      `[test-gate] failing: phase=${phase} rc=1 at=2020-01-01T00:00:00Z`,
      `[test-gate] >>> ${phase}`,
      '[run-hermetic] FAIL (introduced 1, pre-existing 0)',
    ].join('\n');
  }

  async function settlePhase(world, tip, phase) {
    return neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, base: world.base, config: { regenerate: [] } },
      logText: phaseOnlyLog(phase),
      base: world.base,
      members: [{ id: 'job-0', jobId: 'job-0', tip, job: { id: 'job-0' } }],
      diagnosis: { identities: [], triaged: { skipped: null } },
      jobId: `verify-main-${phase}`,
      row: (entry) => entry,
      deps: { nowMs: Date.parse('2026-11-14T12:00:00Z'), recordVerdict: () => null },
    });
  }

  test('the unattributable identity rides on the request as a phase-level unit, and is in the id', async () => {
    const world = mkWorld();
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');
    const result = await settlePhase(world, tip, 'memda-unit');
    assert.strictEqual(result.action, 'fix_forward');
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.deepStrictEqual(requests[0].units, [{
      kind: 'phase',
      identityKey: 'phase\u0000memda-unit\u0000memda-unit',
      phase: 'memda-unit',
      file: null,
      cases: [],
      paths: [],
    }]);
    assert.strictEqual(requests[0].id, fixRequest.requestId(requests[0].kind, requests[0].units));
    assert.strictEqual(requests[0].id, result.fixRequest, 'the row names the request it wrote');
  });

  test('two reds on DIFFERENT phases are two requests with two ids', async () => {
    const world = mkWorld();
    const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');
    const first = await settlePhase(world, tip, 'memda-unit');
    const second = await settlePhase(world, tip, 'ctm-unit');
    assert.notStrictEqual(first.fixRequest, second.fixRequest);
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 2, JSON.stringify(requests.map((request) => request.id)));
  });
});

// --- (d): a static red that names its file reaches fix_forward with a request ------

describe('the test-substrate freeze red decides fix_forward and writes a request', () => {
  test('one static unit with the named path → fix_forward, and the request carries it', async () => {
    const log = fs.readFileSync(FREEZE_FIXTURE, 'utf8');
    const frozenRow = FROZEN_ROW_RE.exec(log);
    assert.ok(frozenRow, 'the fixture carries the gate\'s file-size row');
    const FROZEN_FILE = frozenRow[1];
    const { identities, sawGatePhase } = failureIdentity.identitiesFromLog(log);
    const built = failureAttribution.unitsFromFailure(identities, log);
    assert.deepStrictEqual(built.units.map((unit) => unit.paths), [[FROZEN_FILE]]);
    const decision = never.decide(input({
      units: built.units,
      unattributable: built.unattributable,
      sawGatePhase,
      members: membersOf('A', 'B'),
      pathTouchers: new Map(),
    }));
    assert.strictEqual(decision.action, 'fix_forward');
    // A static unit names no TEST file, so the reason is `main_red_no_units` (the decision is
    // otherwise identical, and `settle` still writes the request — as `main_red`, below).
    assert.strictEqual(decision.reason, 'main_red_no_units');

    const world = mkWorld();
    // TWO members, neither touching the frozen file: there is no single offender, so step 2's fast
    // revert cannot fire and the red falls to fix-forward.
    const tipA = commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member 0');
    const tipB = commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member 1');
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tipB, base: world.base, config: { regenerate: [] } },
      logText: log,
      base: world.base,
      members: [
        { id: 'job-0', jobId: 'job-0', tip: tipA, job: { id: 'job-0' } },
        { id: 'job-1', jobId: 'job-1', tip: tipB, job: { id: 'job-1' } },
      ],
      diagnosis: { identities: [], triaged: { skipped: null } },
      jobId: 'verify-main-000000000000',
      row: (entry) => entry,
      deps: {
        nowMs: Date.parse('2026-11-14T12:00:00Z'),
        // The advisory scan must not run: a phase identity is not a RUNNABLE_KIND, and a scan would
        // need a gate. Injecting it as a throw proves the decision never reaches the scan.
        findCulprit: async () => { throw new Error('no scan for a phase red'); },
        reproducesAt: async () => { throw new Error('no scan for a phase red'); },
        recordVerdict: () => null,
      },
    });
    assert.strictEqual(result.action, 'fix_forward');
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].kind, 'main_red');
    assert.deepStrictEqual(requests[0].units.map((unit) => unit.paths), [[FROZEN_FILE]]);
    assert.strictEqual(requests[0].id, result.fixRequest);
  });
});

// --- a red at a NON-TIP verifier milestone takes no side effect ----------------------------------
// A milestone verify walking toward the tip raised fix requests — some of them spawning fix
// sessions — for reds that later landed steps had already fixed. A non-tip milestone red
// takes NO ACTION on main (no revert, no quarantine job, no session, no verdict record) — but it DOES
// write its fix-request, its one durable owner; the run
// that reaches the tip raises whatever is still red.
//
// The row is no longer a bare TERMINAL `hold`. The hold is transient — permitted
// only while an automatic action is in flight — and with nothing in flight the row must carry
// the action and reason `decide()` committed to instead of a bare `hold`. `deferred: true` is what marks
// "no side effect was taken" for a reader and for the rolling-cap fold (`countActions`).
describe('milestone settle — a non-tip milestone defers, a tip red acts as today', () => {
  async function settleFreeze({ milestone, actionInFlight = false } = {}) {
    const world = mkWorld();
    const tipA = commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member 0');
    const tipB = commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member 1');
    let recorded = 0;
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tipB, base: world.base, config: { regenerate: [] }, ...(milestone ? { milestone } : {}) },
      logText: fs.readFileSync(FREEZE_FIXTURE, 'utf8'),
      base: world.base,
      members: [
        { id: 'job-0', jobId: 'job-0', tip: tipA, job: { id: 'job-0' } },
        { id: 'job-1', jobId: 'job-1', tip: tipB, job: { id: 'job-1' } },
      ],
      diagnosis: { identities: [], triaged: { skipped: null } },
      jobId: 'verify-main-milestone',
      actionInFlight,
      row: (entry) => entry,
      deps: {
        nowMs: Date.parse('2026-11-15T08:00:00Z'),
        findCulprit: async () => { throw new Error('no scan for a phase red'); },
        reproducesAt: async () => { throw new Error('no scan for a phase red'); },
        recordVerdict: () => { recorded += 1; return null; },
      },
    });
    const requests = await fixRequest.readFixRequests(landingDir(world));
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    return { result, requests, rows, recorded };
  }

  test('with nothing in flight a non-tip milestone COMMITS and still writes its record (deferred row, no verdict or session)', async () => {
    const { result, requests, rows, recorded } = await settleFreeze({ milestone: { steps: 2, of: 5, files: 300 } });
    assert.strictEqual(result.action, 'fix_forward', 'never a bare terminal hold with nothing in flight');
    assert.strictEqual(result.reason, 'never_block_fix_forward');
    // The freeze red names no test unit, so the committed reason is `main_red_no_units`.
    assert.strictEqual(result.decision, 'main_red_no_units', 'the row carries what decide committed to');
    // The deferral suppresses the ACTION on main, never the RECORD — "no side effect on main"
    // may not mean "no owner". A red must never be left ownerless because this assertion read
    // `deepStrictEqual(requests, [])`.
    assert.strictEqual(requests.length, 1, `one record: ${JSON.stringify(requests)}`);
    assert.strictEqual(requests[0].kind, 'main_red');
    assert.strictEqual(requests[0].reason, 'milestone_deferred');
    assert.strictEqual(requests[0].id, result.fixRequest);
    assert.strictEqual(recorded, 0, 'no post-merge verdict is recorded at a milestone');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'fix_forward');
    assert.strictEqual(rows[0].reason, 'main_red_no_units');
    assert.strictEqual(rows[0].deferred, true, 'deferred marks "no side effect on main"');
    assert.deepStrictEqual(rows[0].milestone, { steps: 2, of: 5, files: 300 });
  });

  test('an automatic action in flight keeps the milestone hold transient (hold/milestone_red)', async () => {
    const { result, requests, rows, recorded } = await settleFreeze({ milestone: { steps: 2, of: 5, files: 300 }, actionInFlight: true });
    assert.strictEqual(result.action, 'hold');
    assert.strictEqual(result.reason, 'never_block_hold');
    assert.strictEqual(result.decision, 'milestone_red');
    assert.strictEqual(requests.length, 1, `still one record: ${JSON.stringify(requests)}`);
    assert.strictEqual(requests[0].kind, 'main_red');
    assert.strictEqual(requests[0].reason, 'milestone_deferred');
    assert.strictEqual(requests[0].id, result.fixRequest);
    assert.strictEqual(recorded, 0, 'still no post-merge verdict at a milestone');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'hold');
    assert.strictEqual(rows[0].reason, 'milestone_red');
    assert.strictEqual(rows[0].deferred, true);
    assert.deepStrictEqual(rows[0].milestone, { steps: 2, of: 5, files: 300 });
  });

  test('a milestone that covers every step is the tip: the request is written as today', async () => {
    const { result, requests, rows } = await settleFreeze({ milestone: { steps: 5, of: 5, files: 300 } });
    assert.strictEqual(result.action, 'fix_forward');
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(rows[0].deferred, undefined, 'a tip run is not deferred');
  });

  test('an unmeasurable pick (steps 0) is a tip run too', async () => {
    const { result, requests } = await settleFreeze({ milestone: { steps: 0, of: 7, files: null, reason: 'count_selection_failed: x' } });
    assert.strictEqual(result.action, 'fix_forward');
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════════════════
// Folded into this host file rather than a new `*.test.js` (the `test-file-count` ceiling forbids
// adding one). This is a MOVE: every case and every assertion is unchanged. The local
// `testUnit`/`lintUnit`/`staticUnit` helpers, `assert`, `never`, `projectDirs` and `CTM_DIR` it used are
// this host's, four sections above — none is re-declared.
// ════════════════════════════════════════════════════════════════════════════════════════════════════
//
// THE
// INVARIANTS OF THE RESOLVER, EXHAUSTIVELY, OVER ITS ENUMERATED INPUT SPACE.
//
// The rules this file proves, as properties rather than as examples:
//
//   `decide()` with `actionInFlight === false` NEVER returns `hold`. This is the whole point and
//          it is asserted over EVERY combination of the other inputs, not on a hand-picked list — the
//          input space is enumerated from `AUTOMATIC_ACTIONS` and the decision's own inputs (below), so
//          adding an input to `decide` without extending this file leaves the SHAPE axes unchanged and
//          the count assertion (13,824 calls) fails loudly rather than silently covering less.
//   Every `code_red` carries a NON-EMPTY reason, and that reason is one of the four the source
//          mints (`run_unresolved` / `per_verify` / `per_hour` / `per_day`) — all four reachable here.
//          The other three reachability facts the source comment claims (`hold`, `revert`, `regenerate`,
//          `quarantine`, `fix_forward`) are asserted the same way: a SET of observed actions, filled by
//          the sweep and checked at the end.
//   No new `FENCE_HOLD_REASONS`: `code_red` is only ever reached with the reasons above, and a
//          reason this file did not expect fails the "known reasons" assertion below.
//
// Plus two properties of the coherence that only the exhaustive form can show: (a) `actionInFlight`
// can change the outcome in exactly ONE place — step 0 — and nowhere else, and (b) a `deferred: true` row
// (the non-tip-milestone deferral) never consumes the rolling-cap budget, for EVERY row shape.

// ── the enumerated input space ────────────────────────────────────────────────────────────────────
// Every axis below is either the union of the actions the resolver can name (`AUTOMATIC_ACTIONS` +
// `code_red` + `hold`) or one of `decide`'s own inputs, split into the DISJOINT branches its body reads.
// Nothing here is hand-picked to make a case pass: the sweep asserts the same properties on all of them.

// The project directory (`CTM_DIR`) comes from the tree's own layout table, never a literal
// (`tools/layout-literal-lint.js` fails a test file that spells one) — it is declared once, above.

const MEMBER_A = { id: 'A', jobId: 'job-a', tip: 'tip-a' };
const MEMBER_B = { id: 'B', jobId: 'job-b', tip: 'tip-b' };

const TEST_FILE = `${CTM_DIR}/tests/one.test.js`;
const LINT_PATH = 'lib/a.js';
const STATIC_PATH = 'lib/b.js';

// A unit-shape axis, chosen so every branch of the procedure is reachable: no units at all (step 0); a
// test with case titles (quarantinable); a test with no case titles (quarantinable at FILE level);
// a loadAttributed ceiling kill (`(file)`); lint/static units (a lint red quarantines as a phase
// entry, but a static one does not); a red that names BOTH a test and a lint row; a FILE-LESS test
// unit (names nothing a ledger entry can hold — the shape that reaches a code_red cap); and 16
// units, which crosses the per-verify cap (only reachable for a file-less red).
function sixteenTestUnits() {
  const units = [];
  for (let index = 0; index < 16; index += 1) units.push(testUnit(`${CTM_DIR}/tests/many-${index}.test.js`, [`case ${index}`]));
  return units;
}

function sixteenFilelessUnits() {
  const units = [];
  for (let index = 0; index < 16; index += 1) units.push(testUnit('', [`case ${index}`]));
  return units;
}

const SHAPES = [
  { name: 'none', units: [] },
  { name: 'test-with-cases', units: [testUnit(TEST_FILE, ['case one', 'case two'])] },
  { name: 'test-no-cases', units: [testUnit(TEST_FILE, [])] },
  { name: 'test-load-attributed', units: [testUnit(TEST_FILE, [], { loadAttributed: true })] },
  { name: 'lint', units: [lintUnit([LINT_PATH])] },
  { name: 'static', units: [staticUnit([STATIC_PATH])] },
  { name: 'static-no-paths', units: [staticUnit([])] },
  { name: 'test-plus-lint', units: [testUnit(TEST_FILE, ['case one']), lintUnit([LINT_PATH])] },
  { name: 'test-no-cases-plus-lint', units: [testUnit(TEST_FILE, []), lintUnit([LINT_PATH])] },
  { name: 'test-no-file', units: [testUnit('', ['case one'])] },
  { name: 'sixteen-tests', units: sixteenTestUnits() },
  { name: 'sixteen-fileless', units: sixteenFilelessUnits() },
];

// The `pathTouchers` axis, in the four shapes the procedure distinguishes: nobody touched, one member,
// the other member, and two members ("the offender is not one commit").
const TOUCHER_SPECS = ['none', 'A', 'B', 'both'];

function toucherMap(spec) {
  if (spec === 'none') return new Map();
  const ids = spec === 'A' ? ['A'] : spec === 'B' ? ['B'] : ['A', 'B'];
  const map = new Map();
  for (const key of [TEST_FILE, LINT_PATH, STATIC_PATH]) map.set(key, new Set(ids));
  for (const unit of sixteenTestUnits()) map.set(unit.file, new Set(ids));
  return map;
}

// The `regenerateOwner` axis: nothing is owned, or every path a unit can name is owned by one entry.
const REGEN_ENTRIES = {
  none: () => null,
  all: (path) => ({ at: 'docs/regenerate.md', entry: 'regenerate:all', path }),
};

const COUNTS = [
  { name: 'quiet', value: { lastHour: 0, lastDay: 0 } },
  { name: 'hour-cap', value: { lastHour: never.CODE_RED_DEFAULTS.perHour, lastDay: never.CODE_RED_DEFAULTS.perHour } },
  { name: 'day-cap', value: { lastHour: 0, lastDay: never.CODE_RED_DEFAULTS.perDay } },
];

// The cross product, in the order the file documents. The size is asserted below so a new axis is a
// DELIBERATE edit rather than a silent shrink of the covered space.
function* combinations() {
  for (const sawGatePhase of [false, true]) {
    for (const skipped of [null, 'the gate log named no test file']) {
      for (const shape of SHAPES) {
        for (const unattributable of [[], ['phase\u0000p\u0000p']]) {
          for (const members of [[], [MEMBER_A], [MEMBER_A, MEMBER_B]]) {
            for (const toucherSpec of TOUCHER_SPECS) {
              for (const counts of COUNTS) {
                for (const regen of ['none', 'all']) {
                  yield {
                    sawGatePhase,
                    skipped,
                    units: shape.units,
                    shapeName: shape.name,
                    unattributable,
                    members,
                    pathTouchers: toucherMap(toucherSpec),
                    toucherSpec,
                    counts: counts.value,
                    countsName: counts.name,
                    regenerateOwner: REGEN_ENTRIES[regen],
                    regenName: regen,
                  };
                }
              }
            }
          }
        }
      }
    }
  }
}

const SPACE_SIZE = 2 * 2 * SHAPES.length * 2 * 3 * TOUCHER_SPECS.length * COUNTS.length * 2;
// Two `decide` calls per combination: one with `actionInFlight: false`, one with `true`.
const DECIDE_CALLS = SPACE_SIZE * 2;

// The reasons the source can mint. A reason outside this set means someone added a branch (or a typo)
// without touching this file — the "no new FENCE_HOLD_REASONS" guard in property form.
const KNOWN_REASONS = new Set([
  'no_verdict', 'main_red', 'derived', 'single_member', 'one_toucher',
  'run_unresolved', 'per_verify', 'per_hour', 'per_day', 'untouched', 'test_multi_toucher',
  // The degradation a red with no `test` unit is resolved to, instead of a `code_red`.
  'main_red_no_units',
]);
const CODE_RED_REASONS = new Set(['run_unresolved', 'per_verify', 'per_hour', 'per_day']);
const ACTION_UNIVERSE = new Set([...never.AUTOMATIC_ACTIONS, 'code_red', 'hold']);

describe('the resolver\'s invariants, exhaustively over its input space', () => {
  test(`every combination: no hold without an action in flight, every code_red reasoned (${SPACE_SIZE} inputs, ${DECIDE_CALLS} decide() calls)`, () => {
    // A harness bug would show up as a wrong shape axis length, so the size is pinned deliberately.
    assert.strictEqual(SPACE_SIZE, 6912, 'the enumerated input space changed — extend the axes deliberately');
    assert.strictEqual(DECIDE_CALLS, 13824);

    const seenActions = new Set();
    const seenReasons = new Set();
    let combos = 0;
    let calls = 0;

    for (const combo of combinations()) {
      combos += 1;
      const base = {
        units: combo.units,
        unattributable: combo.unattributable,
        skipped: combo.skipped,
        sawGatePhase: combo.sawGatePhase,
        members: combo.members,
        pathTouchers: combo.pathTouchers,
        regenerateOwner: combo.regenerateOwner,
        counts: combo.counts,
        caps: never.CODE_RED_DEFAULTS,
      };
      const label = `${combo.shapeName}/${combo.toucherSpec}/${combo.countsName}/${combo.regenName}`
        + `/saw=${combo.sawGatePhase}/skip=${combo.skipped === null ? 'null' : 'set'}/unattr=${combo.unattributable.length}`
        + `/members=${combo.members.length}`;

      const without = never.decide({ ...base, actionInFlight: false });
      const with_ = never.decide({ ...base, actionInFlight: true });
      calls += 2;

      for (const [inFlight, decision] of [[false, without], [true, with_]]) {
        seenActions.add(decision.action);
        seenReasons.add(decision.reason);

        // The whole point: no hold unless an action is already in flight.
        if (inFlight === false) {
          assert.notStrictEqual(decision.action, 'hold', `hold without an action in flight: ${label}`);
        }
        // I2 — the action is always one the procedure can name.
        assert.ok(ACTION_UNIVERSE.has(decision.action), `unknown action ${decision.action}: ${label}`);
        // I10 — the reason is always one the source mints.
        assert.ok(KNOWN_REASONS.has(decision.reason), `unknown reason ${decision.reason}: ${label}`);
        // I3 — a code red always carries a non-empty reason, from the four branches.
        if (decision.action === 'code_red') {
          assert.ok(typeof decision.reason === 'string' && decision.reason.length > 0, `empty code_red reason: ${label}`);
          assert.ok(CODE_RED_REASONS.has(decision.reason), `code_red reason ${decision.reason} outside the four: ${label}`);
        }
        // I3b — "A fix request must carry the files, or it is not a fix request."
        // Over EVERY input in the space: a `code_red` names at least one `test` unit, and a red that
        // names none is the `fix_forward`/`main_red_no_units` degradation instead. Neither direction of
        // the biconditional may drift.
        if (decision.action === 'code_red') {
          assert.ok(decision.units.some((unit) => unit.kind === 'test'),
            `code_red without a single test-file unit: ${label} ${JSON.stringify(decision.units)}`);
        } else if (decision.reason === 'main_red_no_units') {
          assert.strictEqual(decision.action, 'fix_forward', `main_red_no_units is a fix_forward: ${label}`);
          assert.ok(!decision.units.some((unit) => unit.kind === 'test'),
            `main_red_no_units must name no test unit: ${label}`);
        }
        // I4 — a hold is the transient no-verdict case, and only that.
        if (decision.action === 'hold') {
          assert.strictEqual(decision.reason, 'no_verdict', `hold reason must be no_verdict: ${label}`);
        }
        // I5 — the decision never rewrites the units it was handed.
        assert.deepStrictEqual(decision.units, combo.units, `units mutated: ${label}`);
        // I6 — a revert names its one culprit, and its member list is exactly that culprit.
        if (decision.action === 'revert') {
          assert.ok(decision.culpritMemberId, `revert without a culprit: ${label}`);
          assert.deepStrictEqual(decision.members, [decision.culpritMemberId], `revert members: ${label}`);
        }
        // I7 — a quarantine always carries a non-empty entry list, each naming a file and a case.
        if (decision.action === 'quarantine') {
          assert.ok(Array.isArray(decision.entries) && decision.entries.length > 0, `quarantine without entries: ${label}`);
          for (const entry of decision.entries) {
            assert.ok(entry && typeof entry.file === 'string' && entry.file.length > 0, `entry file: ${label}`);
            assert.ok(typeof entry.test === 'string' && entry.test.length > 0, `entry test: ${label}`);
          }
        }
        // I8 — a regenerate always names at least one owning entry.
        if (decision.action === 'regenerate') {
          assert.ok(Array.isArray(decision.regenerate) && decision.regenerate.length > 0, `regenerate without entries: ${label}`);
        }
        // I9 — a fix_forward committed from step 0 carries an (empty) member list, never a bare action.
        if (decision.action === 'fix_forward' && decision.reason === 'main_red') {
          assert.ok(Array.isArray(decision.members), `fix_forward/main_red must carry members: ${label}`);
        }
      }

      // I9 — `actionInFlight` may change the outcome in exactly ONE place: step 0. Everywhere else the two
      // decisions are identical, which is what makes "it only gates the hold" a property of the code and
      // not of a reviewer's reading.
      const stepZero = combo.units.length === 0 && combo.unattributable.length === 0 && combo.sawGatePhase === false;
      if (stepZero) {
        assert.deepStrictEqual(without, { action: 'fix_forward', reason: 'main_red', units: [], members: [] }, `step 0 without: ${label}`);
        assert.deepStrictEqual(with_, { action: 'hold', reason: 'no_verdict', units: [] }, `step 0 with: ${label}`);
      } else {
        assert.deepStrictEqual(with_, without, `actionInFlight changed an outcome outside step 0: ${label}`);
      }
    }

    assert.strictEqual(combos, SPACE_SIZE, 'the generator ran a different number of combinations than pinned');

    // Reachability, as a fact rather than a comment: every action the resolver can name, and every code
    // red reason, was produced by at least one combination of this enumeration.
    for (const action of ACTION_UNIVERSE) {
      assert.ok(seenActions.has(action), `action ${action} was never reached by the sweep`);
    }
    for (const reason of CODE_RED_REASONS) {
      assert.ok(seenReasons.has(reason), `code_red reason ${reason} was never reached by the sweep`);
    }
    // ...and the four rolling/per-verify reasons really are all four, not one reason wearing four names.
    assert.strictEqual(CODE_RED_REASONS.size, 4);
  });
});

// ── coherence: the `deferred` row never consumes the rolling-cap budget ──────────────────────
// A non-tip milestone writes a row that committed to an action but took no side effect on main.
// `countActions` skips it, for EVERY action value and EVERY row shape — which is what keeps a historical
// milestone red from pushing a later, real red over the cap into a spurious code_red.

describe('a deferred row contributes nothing to the rolling caps', () => {
  test('for every action, age and deferral flag, the fold is monotone and skips deferred rows', () => {
    const NOW = Date.parse('2026-11-17T12:00:00Z');
    const actions = [...never.AUTOMATIC_ACTIONS, 'code_red', 'hold'];
    const ages = [0, 30 * 60 * 1000, 2 * 60 * 60 * 1000, 25 * 60 * 60 * 1000]; // in-hour, in-hour, in-day, out-of-day
    const at = (age) => new Date(NOW - age).toISOString();

    let checked = 0;
    for (const action of actions) {
      for (const age of ages) {
        const live = never.countActions([{ event: 'never_block', action, at: at(age) }], NOW);
        const deferred = never.countActions([{ event: 'never_block', action, at: at(age), deferred: true }], NOW);
        checked += 1;
        assert.deepStrictEqual(deferred, { lastHour: 0, lastDay: 0 }, `deferred ${action}@${age} was counted`);
        // ...and a deferred row never makes the live count smaller than it would be without it.
        const both = never.countActions(
          [{ event: 'never_block', action, at: at(age) }, { event: 'never_block', action, at: at(age), deferred: true }],
          NOW,
        );
        assert.deepStrictEqual(both, live, `the deferred twin changed the count for ${action}@${age}`);
      }
    }
    assert.strictEqual(checked, actions.length * ages.length);
  });
});

// ── The run_unresolved rate, exhaustively over small row sets ────────────────────────────────
// The rate is a DERIVATION over the durable rows (never a second store). Over all 2^6 subsets of a
// six-row universe it is: total = rows inside the window with a readable `at`; unresolved = those whose
// reason is `run_unresolved`; rate = unresolved/total, and 0 (never NaN) when there is nothing.

describe('the run_unresolved rate over every small row set', () => {
  test('total, unresolved and rate are the fold of the rows inside the window', () => {
    const NOW = Date.parse('2026-11-17T12:00:00Z');
    const universe = [];
    for (const reason of ['run_unresolved', 'main_red', 'no_verdict']) {
      universe.push({ event: 'never_block', reason, at: new Date(NOW - 60 * 1000).toISOString() }); // inside
      universe.push({ event: 'never_block', reason, at: new Date(NOW - 2 * 24 * 60 * 60 * 1000).toISOString() }); // outside
    }
    let subsets = 0;
    for (let mask = 0; mask < (1 << universe.length); mask += 1) {
      subsets += 1;
      const rows = universe.filter((unused, index) => (mask & (1 << index)) !== 0);
      const inside = rows.filter((row) => Date.parse(row.at) >= NOW - 24 * 60 * 60 * 1000);
      const expectedUnresolved = inside.filter((row) => row.reason === 'run_unresolved').length;
      const report = never.unresolvedRate(rows, NOW);
      assert.strictEqual(report.total, inside.length, `total for mask ${mask}`);
      assert.strictEqual(report.unresolved, expectedUnresolved, `unresolved for mask ${mask}`);
      assert.ok(report.rate >= 0 && report.rate <= 1, `rate ${report.rate} for mask ${mask}`);
      assert.strictEqual(report.rate, inside.length === 0 ? 0 : expectedUnresolved / inside.length, `rate for mask ${mask}`);
    }
    assert.strictEqual(subsets, 64);
    // "nothing is not a rate": an empty list is 0, never NaN.
    assert.deepStrictEqual(never.unresolvedRate([], NOW), { total: 0, unresolved: 0, rate: 0 });
  });

  test('unresolvedRunLength is the trailing run of the two reasons, over every short sequence', () => {
    const CLOCK = Date.parse('2026-11-17T12:00:00Z');
    const reasons = ['no_verdict', 'run_unresolved', 'main_red'];
    let sequences = 0;
    for (let a = 0; a < reasons.length; a += 1) {
      for (let b = 0; b < reasons.length; b += 1) {
        for (let c = 0; c < reasons.length; c += 1) {
          sequences += 1;
          const list = [a, b, c].map((index, position) => ({
            event: 'never_block', target: 'main', reason: reasons[index], at: new Date(CLOCK + position * 1000).toISOString(),
          }));
          let expected = 0;
          for (let index = 2; index >= 0; index -= 1) {
            if (never.UNRESOLVED_REASONS.includes(reasons[[a, b, c][index]])) expected += 1;
            else break;
          }
          assert.strictEqual(never.unresolvedRunLength(list, { target: 'main' }), expected, JSON.stringify([a, b, c]));
        }
      }
    }
    assert.strictEqual(sequences, 27);
    // The set itself is deliberate, not orphaned (the coherence the source comment claims).
    assert.deepStrictEqual(never.UNRESOLVED_REASONS, ['no_verdict', 'run_unresolved']);
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════════════════
// QUARANTINE BEFORE
// ESCALATION.
//
// The long main red: `decide()` returned `code_red`/`run_unresolved` at the `skipped` guard BEFORE the
// quarantine branch, so an untouched failing test was never quarantined while landed commits piled up.
// The guard is NARROWED (not deleted) so a quarantinable, untouched test unit
// reaches step 4; `quarantinable` is relaxed to FILE level, because a whole-file failure names no
// case titles and carries no `loadAttributed` flag. The caps, the revert branch and every `reason` string
// are unchanged, and no wait/hold/brake is introduced anywhere.
//
// NOTE ON THE TWO OLDER ASSERTIONS THIS CHANGE INVERTED (both in this file, both updated on the lead's
// instruction — NOT weakened to pass): the case "an unfinished base rerun: no unit or a touched
// test unit → code_red run_unresolved; an untouched test unit → quarantine" and the case "a test
// unit with no case titles that is NOT loadAttributed → quarantine with a (file) entry".
// Both pinned the earlier predicate (`cases.length || loadAttributed`), which made an untouched
// whole-file failure unreachable — the long red. Each carries its own why-comment at the assertion.
//
// The rewrite below finishes the job on the same three shapes the earlier fix could not: (iii) here (an
// unattributable identity no longer vetoes a quarantinable unit beside it), the per-verify cap
// fixture (16 untouched units quarantine; the cap bounds a red with nothing quarantinable instead) and
// the step-2 load-kill shape (the untouched kill quarantines while the touched failure is forwarded).
// Each of those carries its own why-comment where it is asserted.
// ════════════════════════════════════════════════════════════════════════════════════════════════════

describe('quarantine before escalation', () => {
  const FILE = `${CTM_DIR}/tests/never-block-quarantine.test.js`;
  const OTHER = `${CTM_DIR}/tests/never-block-quarantine-other.test.js`;
  // A SOURCE path a member may have touched. The failing test file is deliberately NOT in the
  // `pathTouchers` map in the "untouched" cases — that absence IS what "untouched" means.
  const SOURCE = `${CTM_DIR}/lib/landing/some-module.js`;
  const SOURCE_B = `${CTM_DIR}/lib/landing/other-module.js`;
  const SKIP = 'the base rerun did not finish for x';

  test('a case-less, un-attributed, untouched test unit quarantines', () => {
    const decision = never.decide(input({
      units: [testUnit(FILE, [], { loadAttributed: false })],
      members: membersOf('A', 'B'),
      pathTouchers: new Map(),
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'untouched');
    // ...and the ledger entry falls back to the whole-file `(file)` title.
    assert.deepStrictEqual(decision.entries, [{ file: FILE, test: '(file)', evidenceHint: null }]);
  });

  test('run_unresolved can no longer fire while testUnits.length > 0 and all are untouched', () => {
    // Every "a test unit is in hand" shape that used to answer code_red/run_unresolved, with `skipped`
    // non-null (the base rerun did not finish) — the exact shape of the long red.
    const shapes = [
      [testUnit(FILE, [])],
      [testUnit(FILE, ['a case'])],
      [testUnit(FILE, [], { loadAttributed: true, reason: 'killed after 300000ms' })],
      [testUnit(FILE, []), testUnit(OTHER, [])],
    ];
    for (const units of shapes) {
      const decision = never.decide(input({
        units, skipped: SKIP, sawGatePhase: true, members: membersOf('A', 'B'), pathTouchers: new Map(),
      }));
      assert.notStrictEqual(decision.reason, 'run_unresolved', JSON.stringify(decision));
      assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    }
  });

  test('a test file a landed member touched quarantines too, its evidence naming the touchers', () => {
    // REVERSED this expectation, deliberately — the old title said the touched file "still
    // escalates" because "touched" meant "not quarantinable". That veto is exactly what held a
    // two-member red for a long time. Step 2's fast revert already ran above and found no fast
    // offender, so the red is main's debt whatever touched it; the touching members are named in the entry.
    const decision = never.decide(input({
      units: [testUnit(FILE, ['a case'])],
      skipped: SKIP,
      members: membersOf('A', 'B'),
      pathTouchers: touchers([[FILE, ['A', 'B']]]),
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'untouched');
    assert.deepStrictEqual(decision.entries, [{ file: FILE, test: 'a case', evidenceHint: 'touched by A, B in V..tip' }]);
  });

  test('the run_unresolved guard is NARROWED, not deleted', () => {
    // (i) no test unit at all — a phase-shaped red that named nothing. The rule: "a `code_red` request
    //     with zero test-file units is a bug, not an escalation", so this shape is the degradation
    //     `fix_forward`/`main_red_no_units`, never `code_red`.
    const noUnit = never.decide(input({ units: [], skipped: SKIP, sawGatePhase: true }));
    assert.strictEqual(noUnit.action, 'fix_forward');
    assert.strictEqual(noUnit.reason, 'main_red_no_units');
    // (ii) a test unit whose FILE was touched IS quarantinable now (the veto is gone), so the
    //      run_unresolved guard is reached only by a FILE-LESS test unit — one that names nothing a ledger
    //      entry could hold. That is the shape kept here: the guard is NARROWED, not deleted.
    const fileless = never.decide(input({
      units: [testUnit('', [])], skipped: SKIP, members: membersOf('A', 'B'),
    }));
    assert.strictEqual(fileless.action, 'code_red');
    assert.strictEqual(fileless.reason, 'run_unresolved');
    // (iii) This one was reversed deliberately — it is the incident's own shape, so read the
    //       why-comment rather than "the test was loosened". The earlier fix left `quarantinable` all-or-nothing, so
    //       `!unattributable.length` was part of it and ONE identity git could not place vetoed the
    //       quarantine of the test unit beside it. That veto is the brake the owner ordered removed: an
    //       unattributable identity is now carried on the decision's `forward` half and the test unit is
    //       quarantined on its own merits. The guard above is still the guard — (i)/(ii) prove it.
    const withPhase = never.decide(input({
      units: [testUnit(FILE, [])], unattributable: ['phase\u0000x\u0000x'], skipped: SKIP, sawGatePhase: true,
    }));
    assert.strictEqual(withPhase.action, 'quarantine', JSON.stringify(withPhase));
    assert.strictEqual(withPhase.reason, 'untouched');
    assert.deepStrictEqual(withPhase.entries.map((entry) => entry.file), [FILE]);
    assert.deepStrictEqual(withPhase.forward.unattributable, ['phase\u0000x\u0000x'], 'the identity is forwarded, never dropped');
    // (iv) lint/static-only units: the pre-existing `staticOnly` exemption is now SUBSUMED by the
    //      guard — such a red names no test file, so it degrades to `main_red_no_units` (never
    //      run_unresolved, and never a file-less `code_red`). The `staticOnly` term is left in place.
    //      (the hoisted quarantine branch does not change this: a lint/static red carries no `test`
    //      unit to quarantine, so the 3a guard answers first.)
    assert.strictEqual(never.decide(input({ units: [staticUnit([SOURCE])], skipped: SKIP })).reason, 'main_red_no_units');
  });

  test('a code-only member commit that breaks an untouched test quarantines it', () => {
    // The members touched lib/** ONLY: the failing test file is absent from `pathTouchers`, so it is
    // untouched. TWO members, so step 2's fast revert (which needs a single-member range or one toucher
    // for every path) cannot fire and the red reaches step 4.
    const decision = never.decide(input({
      units: [testUnit(FILE, [])],
      members: membersOf('A', 'B'),
      pathTouchers: touchers([[SOURCE, ['A']], [SOURCE_B, ['B']]]),
    }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'untouched');
    assert.deepStrictEqual(decision.entries.map((entry) => entry.file), [FILE]);
  });

  test('a single toucher reverts (never quarantines); two touchers quarantine instead', () => {
    // The test file has one toucher → the fast revert names that member: the toucher path is
    // unchanged and no quarantine is produced (step 2 runs BEFORE the quarantine branch).
    const reverted = never.decide(input({
      units: [testUnit(FILE, [])],
      members: membersOf('A', 'B'),
      pathTouchers: touchers([[FILE, ['A']], [SOURCE, ['B']]]),
    }));
    assert.notStrictEqual(reverted.action, 'quarantine', JSON.stringify(reverted));
    assert.strictEqual(reverted.action, 'revert');
    assert.strictEqual(reverted.culpritMemberId, 'A');
    // ...and with two touchers on the test file the red quarantines, the entry naming both
    // touchers — no single offender exists, so nothing is reverted, and nothing holds the red.
    const multiToucher = never.decide(input({
      units: [testUnit(FILE, ['a case'])],
      members: membersOf('A', 'B'),
      pathTouchers: touchers([[FILE, ['A', 'B']]]),
    }));
    assert.strictEqual(multiToucher.action, 'quarantine', JSON.stringify(multiToucher));
    assert.deepStrictEqual(multiToucher.entries, [{ file: FILE, test: 'a case', evidenceHint: 'touched by A, B in V..tip' }]);
  });

  test('a deterministic ratchet-looking failure is quarantined here (reversed)', () => {
    // REVERSED: a deterministic
    // ratchet/baseline failure is quarantined like any other untouched red — NOT routed to fix-forward.
    // The file-level rule quarantines a ratchet-shaped test failure, and that is the RULE now, not
    // an oversight. The block below is the pin that keeps it that way.
    const ratchet = testUnit(`${CTM_DIR}/tests/never-block-ratchet.test.js`, [], {
      reason: 'file-size ratchet: lib/a.js 1200 -> 1240 lines exceeds its freeze 1200',
    });
    const decision = never.decide(input({ units: [ratchet], members: membersOf('A', 'B'), pathTouchers: new Map() }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'untouched');
    assert.strictEqual(decision.entries[0].file, ratchet.file);
    assert.strictEqual(decision.entries[0].evidenceHint, ratchet.reason);
  });

  test('nothing in this change holds, refuses or delays a landing', () => {
    // The quarantine decision is IMMEDIATE and identical with and without an action in flight
    // (`actionInFlight` only gates step 0's transient hold) — no new wait, brake or admission
    // pause exists on any path this change touches.
    const base = input({
      units: [testUnit(FILE, [])], skipped: SKIP, sawGatePhase: true, members: membersOf('A', 'B'), pathTouchers: new Map(),
    });
    const without = never.decide({ ...base, actionInFlight: false });
    const withInFlight = never.decide({ ...base, actionInFlight: true });
    assert.strictEqual(without.action, 'quarantine');
    assert.notStrictEqual(without.action, 'hold');
    assert.deepStrictEqual(withInFlight, without, 'actionInFlight must not change a quarantine decision');
    // ...and every action reachable through this change is an immediate outcome, never a hold.
    for (const units of [[testUnit(FILE, [])], [testUnit(FILE, ['a case'])], [staticUnit([SOURCE])], [lintUnit([SOURCE])]]) {
      const action = never.decide(input({ units, skipped: SKIP, members: membersOf('A', 'B'), pathTouchers: new Map() })).action;
      assert.notStrictEqual(action, 'hold', `a hold was introduced for ${JSON.stringify(units)}`);
    }
  });
});

// --- `multiToucherMembers` keys the toucher map by `unit.paths`, like every other reader ------
//
// `pathTouchers` (`Map<path, Set<memberId>>`, `never-block-settle.js#pathTouchersFromLog`) is keyed by the
// landed (repo-relative) paths, and every reader except `multiToucherMembers` walked the unit's `paths`
// (`allTouchers` / `oneToucherMember` / `loadAttributedBacks`); keying by `unit.file` found NO touchers
// when a producer spelt `file` differently, dropping the red to `main_red`. The fix hoists quarantine
// ABOVE step 6, so the multi-toucher branch is reachable only for a file-less unit — touchers live on `paths`.
describe('multiToucherMembers keys by unit.paths, not unit.file', () => {
  const REPO_FILE = `${CTM_DIR}/tests/x.test.js`; // repo-relative: what pathTouchersFromLog keys on
  const pathOnly = () => testUnit('', ['a case'], { paths: [REPO_FILE] });
  const touch = (pairs) => ({ members: membersOf('A', 'B'), pathTouchers: touchers(pairs) });

  test('(a) decide names test_multi_toucher and BOTH touchers of the unit\'s path', () => {
    const decision = never.decide(input({ units: [pathOnly()], ...touch([[REPO_FILE, ['A', 'B']]]) }));
    assert.strictEqual(decision.action, 'fix_forward', JSON.stringify(decision));
    assert.strictEqual(decision.reason, 'test_multi_toucher');
    assert.deepStrictEqual(decision.members, ['A', 'B']);
    // The literal file-BEARING spelling — a unit with `file` project-relative and `paths` repo-relative
    // — is quarantined ABOVE step 6, so it never reaches the multi-toucher branch.
    const withFile = never.decide(input({ units: [testUnit('tests/x.test.js', ['a case'], { paths: [REPO_FILE] })], ...touch([[REPO_FILE, ['A', 'B']]]) }));
    assert.strictEqual(withFile.reason, 'untouched');
  });

  test('(a2) forwardPlan (decide\'s `forward` half) names the same reason and members', () => {
    const held = testUnit(`${CTM_DIR}/tests/held.test.js`, ['held case']); // file-bearing → quarantined
    const decision = never.decide(input({ units: [held, pathOnly()], ...touch([[held.file, ['A']], [REPO_FILE, ['A', 'B']]]) }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.strictEqual(decision.forward.reason, 'test_multi_toucher');
    assert.deepStrictEqual(decision.forward.members, ['A', 'B']);
  });

  test('(b) a SINGLE toucher on the unit\'s path is not multi-toucher', () => {
    const y = `${CTM_DIR}/tests/y.test.js`;
    const decision = never.decide(input({ units: [pathOnly(), testUnit('', ['other case'], { paths: [y] })], ...touch([[REPO_FILE, ['A']], [y, ['B']]]) }));
    assert.strictEqual(decision.reason, 'main_red', JSON.stringify(decision));
    assert.deepStrictEqual(decision.members, ['A', 'B']);
  });
});

// --- (REVERSED) — a ratchet failure quarantines like any other red ------------------------------
//
// REVERSED: a deterministic
// count-limit / ratchet / baseline failure is an ordinary untouched red and is QUARANTINED, not routed
// to fix-forward. This block lives in the `decide()` file because the rule IS a `decide()` predicate
// rule — it pins the landed predicate (:455-456), the landed entry builder (`auto-quarantine.js
// #entriesFor`) and the landed schema (`tools/quarantine-lib.js#validateQuarantine`). It fails the moment
// someone re-adds an `isRatchetFailure` term, a `cause` field, or a rejection of a ratchet-shaped entry.
// (Folded into this host file rather than a standalone one: the test-file-count ceiling in
// `lint/test-file-count-baseline.json` is a ratchet this lane may not move, and the `decide()` file is
// the correct home for a `decide()`-predicate rule.)
//
// Ceiling-shaped failure texts in the tooling's own message forms, so the tests can never assert against
// a form the tooling could not emit:
//  * a file-size ceiling: one line past the frozen ceiling.
const FILE_SIZE_CEILING = 'index.html is 12345 lines, ceiling 12344';
//  * the frozen substrate fixture (tests/fixtures/landing/verify-test-substrate-freeze.log.txt).
const SUBSTRATE_FREEZE = '[file-size-lint] failed: tools/test-slot-broker/init/02.js: 12345 lines exceeds its freeze 12344 (frozen files only shrink)';
//  * the OSS isolation ratchet: a cross-require pushed the baseline 0 -> 1.
const OSS_ISOLATION = 'cross-require tools/example-tool.js (personal) (baseline 0, now 1)';

describe('reversed — a ratchet failure quarantines like any other untouched red', () => {
  // The red exactly as `decide()` sees it: a `test` unit for a real test FILE whose failure text names a
  // ceiling/baseline. No per-case detail — a whole-file failure, the quarantinable shape.
  const FILES = [
    `${CTM_DIR}/tests/user-groups.test.js`,
    `${CTM_DIR}/tests/test-substrate.test.js`,
    `${CTM_DIR}/tests/oss-isolation.test.js`,
  ];
  const MESSAGES = [FILE_SIZE_CEILING, SUBSTRATE_FREEZE, OSS_ISOLATION];

  test('each real ceiling-shaped failure yields {action:"quarantine",reason:"untouched"}', () => {
    // No landed member touches the failing test file: `pathTouchers` is empty, so `untouched` holds —
    // exactly the shape a ratchet red has when the ceiling (not the test) is what moved.
    MESSAGES.forEach((message, index) => {
      const unit = testUnit(FILES[index], [], { reason: message });
      const decision = never.decide(input({ units: [unit] }));
      assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
      assert.strictEqual(decision.reason, 'untouched');
      assert.strictEqual(decision.entries.length, 1);
      assert.strictEqual(decision.entries[0].file, unit.file);
      // The ceiling/baseline text is carried into the entry as its evidence hint.
      assert.strictEqual(decision.entries[0].evidenceHint, message);
      // ...and it is NOT routed to fix-forward as the withdrawn rule required.
      assert.notStrictEqual(decision.action, 'fix_forward');
    });
  });

  test('the entry is an ordinary six-field ledger entry; validateQuarantine accepts it', () => {
    const unit = testUnit(FILES[0], [], { reason: FILE_SIZE_CEILING });
    const decision = never.decide(input({ units: [unit] }));
    const entries = autoQuarantine.entriesFor({
      decision,
      verifierTip: 'a1b2c3d4e5f6',
      fixRequestId: 'fixreq-ratchet',
      today: '2026-11-19',
    });

    // validateQuarantine THROWS on any schema problem, home path or deny term — reaching past it is the
    // assertion that a ratchet red produces a valid, ordinary entry.
    const validated = quarantineLib.validateQuarantine(
      { entries },
      { now: new Date('2026-11-19T12:00:00Z') },
    );
    assert.strictEqual(validated.entries.length, 1);
    assert.strictEqual(validated.expired.length, 0);
    const [entry] = validated.entries;

    // All six required fields are present and non-empty; the entry is project-relative.
    for (const field of quarantineLib.REQUIRED_FIELDS) {
      assert.strictEqual(typeof entry[field], 'string', `entry.${field} must be a string`);
      assert.ok(entry[field], `entry.${field} must be non-empty`);
    }
    assert.strictEqual(entry.file, 'tests/user-groups.test.js');
    assert.strictEqual(entry.owner, 'land-verifier');
    assert.strictEqual(entry.created, '2026-11-19');
    assert.strictEqual(entry.expires, '2026-11-26', 'the term is created + 7 days');
    // The evidence names the ceiling that broke — the ledger records why it is red, not just that it is.
    assert.match(entry.evidence, /ceiling 12344/);
    // There is no `cause` field: nothing classifies a red as ratchet vs flake.
    assert.ok(!('cause' in entry), 'there must be no cause field');

    // The OLD rule rejected a hand-written `cause:"ratchet"` entry. Reversed: extra fields are tolerated,
    // so such an entry is ACCEPTED — nothing rejects a ratchet-shaped entry.
    const withCause = quarantineLib.validateQuarantine({
      entries: [{
        file: 'tests/x.test.js',
        test: 'a case',
        evidence: 'landing log verify-main-a1b2c3d4e5f6.log: failed on a1b2c3d4e5f6; ratchet',
        owner: 'land-verifier',
        created: '2026-11-19',
        expires: '2026-11-26',
        cause: 'ratchet',
      }],
    }, { now: new Date('2026-11-19T12:00:00Z') });
    assert.strictEqual(withCause.entries.length, 1, 'a cause:"ratchet" entry is not rejected');
  });

  test('no isRatchetFailure term exists; the failure TEXT never changes the decision', () => {
    // (1) The module surface carries no classifier.
    assert.strictEqual(
      typeof never.isRatchetFailure,
      'undefined',
      'decide() must not expose an isRatchetFailure classifier',
    );
    // (2) The source carries no `isRatchetFailure` term — the DIRECT pin: re-add the term and this
    //     assertion fails before any behaviour can diverge from it.
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'never-block.js'), 'utf8');
    assert.ok(
      !/isRatchetFailure/.test(source),
      'lib/landing/never-block.js must not carry an isRatchetFailure term',
    );
    // (3) Behaviourally: a ratchet-shaped unit and a plain one decide IDENTICALLY — the failure text is
    //     not a reason to skip quarantine.
    const ratchet = never.decide(input({ units: [testUnit(FILES[0], [], { reason: FILE_SIZE_CEILING })] }));
    const plain = never.decide(input({ units: [testUnit(`${CTM_DIR}/tests/plain-red.test.js`, [], { reason: null })] }));
    for (const [label, decision] of [['ratchet', ratchet], ['plain', plain]]) {
      assert.strictEqual(decision.action, 'quarantine', `${label}: ${JSON.stringify(decision)}`);
      assert.strictEqual(decision.reason, 'untouched', label);
    }
  });
});

// The END-TO-END REPLAY — the run's
// own units, decided. The selection half (`selectUnits` + the 24 h release window) and its git reader
// are documented in `landing-never-block-settle.test.js` — this file is at its 1500-line ratchet cap.
describe('a released-and-still-red identity is re-quarantined like any other failure', () => {
  test('the decision: every identity unit in hand is quarantined — nothing is deduped away', () => {
    const curated = `${CTM_DIR}/tests/curated-render-budget.test.js`;
    const decision = never.decide(input({ units: [testUnit('tests/release-baseline.test.js'), testUnit(curated)], sawGatePhase: true }));
    assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
    assert.deepStrictEqual(decision.entries.map((entry) => entry.file).sort(), [curated, 'tests/release-baseline.test.js'].sort());
    assert.strictEqual(decision.forward, null);
  });
});
