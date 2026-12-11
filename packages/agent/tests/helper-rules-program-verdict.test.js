'use strict';

// The pure program committee over one delegate row's frozen `facts_json` literal.
//
// The module is total by contract — it never throws, imports nothing from lib/helper-rules and does
// no I/O — so this file is a plain table of inputs against outputs (plus a deterministic fuzz that
// asserts the one structural invariant that must hold for every input the store can hand it: a
// `fail` is exactly "some HARD check read false").
//
//   fail    := any HARD check === false          (terminal_ok, not_failed, not_redone)
//   pass    := no check === false AND known >= MIN_KNOWN_FOR_PASS
//   abstain := otherwise;  confidence := round(known / CHECKS.length, 2)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  programVerdict,
  PV_VERSION,
  CHECKS,
  REPORT_MIN_CHARS,
  SCOPE_SLACK,
  MIN_KNOWN_FOR_PASS,
  CITATION_CLASSES,
} = require('../lib/helper-rules/program-verdict');

/** The eight checks, in order: [id, hard]. */
const IDS = CHECKS.map(([id]) => id);
const HARD_IDS = CHECKS.filter(([, hard]) => hard).map(([id]) => id);

/** Known checks (not null), as a count. */
function knownOf(verdict) {
  return Object.values(verdict.checks).filter((value) => value === true || value === false).length;
}

/** The checks that read false, in CHECKS order. */
function falseOf(verdict) {
  return Object.entries(verdict.checks).filter(([, value]) => value === false).map(([id]) => id);
}

test('the module is total and versioned — eight named checks, three of them hard', () => {
  assert.equal(PV_VERSION, 1);
  assert.equal(REPORT_MIN_CHARS, 3467);
  assert.equal(SCOPE_SLACK, 2);
  assert.equal(MIN_KNOWN_FOR_PASS, 5);
  assert.deepEqual([...CITATION_CLASSES].sort(), ['census', 'explore', 'measure', 'review']);
  assert.deepEqual(IDS, [
    'terminal_ok', 'not_failed', 'not_redone', 'first_try',
    'report_present', 'report_evidence', 'scope_kept', 'spend_sane',
  ]);
  assert.deepEqual(HARD_IDS, ['terminal_ok', 'not_failed', 'not_redone']);

  // Dependency boundary (lint:dependency, ladder `shared-memda`): the module is pure — no imports at
  // all today, and certainly none from lib/helper-rules (which would close a require cycle with the
  // store that reads it).
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'helper-rules', 'program-verdict.js'), 'utf8');
  assert.deepEqual(source.match(/require\(/g) || [], [], 'program-verdict.js must import nothing');
});

test('a stopped worker fails (a hard check reading false is what fails a row)', () => {
  // `not_failed` is gated on a known terminal_status: the check reads `failure_class == null`, and
  // with no terminal at all it is UNKNOWN rather than false, so the fixture needs both keys.
  const stopped = programVerdict({ terminal_status: 'report_ready', failure_class: 'stopped' });
  assert.equal(stopped.verdict, 'fail');
  assert.deepEqual(falseOf(stopped), ['not_failed']);
  assert.equal(stopped.checks.not_failed, false);
  assert.equal(stopped.version, PV_VERSION);

  // A recorded terminal that is neither report_ready nor exited fails the other hard check.
  const crashed = programVerdict({ terminal_status: 'failed', failure_class: null });
  assert.equal(crashed.verdict, 'fail');
  assert.deepEqual(falseOf(crashed), ['terminal_ok']);

  // The lead redoing the worker's own file is the third hard failure (the whole point).
  const redone = programVerdict({
    terminal_status: 'report_ready', failure_class: null, lead_edits_overlap_n: 2,
  });
  assert.equal(redone.verdict, 'fail');
  assert.deepEqual(falseOf(redone), ['not_redone']);
});

test('the 7-known happy fixture passes, with spend_sane unknown', () => {
  const facts = {
    terminal_status: 'report_ready',
    failure_class: null,
    generation: 1,
    lead_edits_overlap_n: 0,
    report_chars: REPORT_MIN_CHARS,
    touched_paths_n: 3,
    task: { files_n: 2 },
    worker_spend_usd: 0.1,
  };
  const verdict = programVerdict(facts, { profile: 'implementation', taskClass: 'implement' });
  assert.equal(verdict.verdict, 'pass');
  assert.equal(knownOf(verdict), 7);
  assert.equal(verdict.checks.spend_sane, null, 'no classUsdP95 in the fixture -> spend_sane is unknown');
  assert.equal(verdict.confidence, 0.88, 'round(7 / 8, 2)');
  assert.deepEqual(falseOf(verdict), []);
});

test('report_evidence short-circuits for a non-citation class and gates a citation class', () => {
  // `report_evidence` is `true` (not null) for a task class outside CITATION_CLASSES — that
  // short-circuit is why the bare fixture below has THREE known checks, not two.
  const bare = programVerdict({ terminal_status: 'exited' });
  assert.equal(bare.verdict, 'abstain');
  assert.deepEqual(falseOf(bare), []);
  assert.equal(knownOf(bare), 3, 'terminal_ok + not_failed + report_evidence (short-circuited true)');
  assert.equal(bare.confidence, 0.38, 'round(3 / 8, 2)');

  // The arithmetic below (confidence 0.25 = 2/8) is exactly this case: a CITATION class turns the
  // short-circuit off, so `report_evidence` is unknown until a citation row is observed. The doc's
  // "0.13 (1/8)" figure counted only terminal_ok; the corrected count for a bare row with no class
  // is the 3 above, and 2 once the class needs citations. The verdict is `abstain` either way — that
  // is the contract, and the confidence is a reported fraction, never a threshold.
  const citationClass = programVerdict({ terminal_status: 'exited' }, { taskClass: 'census' });
  assert.equal(citationClass.verdict, 'abstain');
  assert.equal(citationClass.checks.report_evidence, null);
  assert.equal(citationClass.confidence, 0.25, 'round(2 / 8, 2) — the stated arithmetic');

  // …and a citation-class row WITH a citation count decides it.
  const cited = programVerdict(
    { terminal_status: 'exited', report_citation_rows: 1 },
    { taskClass: 'review' },
  );
  assert.equal(cited.checks.report_evidence, true);
  assert.equal(cited.confidence, 0.38);
});

test('a soft check reading false blocks pass but never forces fail', () => {
  const facts = {
    terminal_status: 'report_ready',
    failure_class: null,
    generation: 1,
    lead_edits_overlap_n: 0,
    report_chars: REPORT_MIN_CHARS,
    touched_paths_n: 3,
    task: { files_n: 2 },
  };
  const base = programVerdict(facts, { profile: 'implementation', taskClass: 'implement' });
  assert.equal(base.verdict, 'pass');

  // A resume depth of 2 is SOFT: it blocks `pass`, and the row abstains rather than failing.
  const resumed = programVerdict({ ...facts, generation: 2 }, { profile: 'implementation', taskClass: 'implement' });
  assert.equal(resumed.verdict, 'abstain');
  assert.deepEqual(falseOf(resumed), ['first_try']);
  assert.equal(knownOf(resumed), 7, 'the row is fully measured — it just does not pass');

  // scope_kept: touched_paths_n may exceed task.files_n by SCOPE_SLACK, and not more.
  const atSlack = programVerdict({ ...facts, touched_paths_n: 2 + SCOPE_SLACK }, { profile: 'implementation' });
  assert.equal(atSlack.checks.scope_kept, true);
  const overSlack = programVerdict({ ...facts, touched_paths_n: 3 + SCOPE_SLACK }, { profile: 'implementation' });
  assert.equal(overSlack.checks.scope_kept, false);
  assert.equal(overSlack.verdict, 'abstain');
  // …and it is unknown (never false) for a profile that is not `implementation`, or with no task.
  assert.equal(programVerdict({ ...facts, touched_paths_n: 99 }, { profile: 'review' }).checks.scope_kept, null);
  assert.equal(programVerdict({ ...facts, touched_paths_n: 99 }).checks.scope_kept, null);
  assert.equal(programVerdict({ ...facts, touched_paths_n: 99, task: {} }, { profile: 'implementation' }).checks.scope_kept, null);

  // spend_sane decides only when BOTH sides are known.
  assert.equal(programVerdict({ ...facts, worker_spend_usd: 9.99 }, { classUsdP95: 0.5 }).checks.spend_sane, false);
  assert.equal(programVerdict({ ...facts, worker_spend_usd: 0.5 }, { classUsdP95: 0.5 }).checks.spend_sane, true);
  assert.equal(programVerdict({ ...facts, worker_spend_usd: 0.5 }).checks.spend_sane, null);
  assert.equal(programVerdict({ ...facts }, { classUsdP95: 0.5 }).checks.spend_sane, null);
  // A p95 the caller passes as EXPLICIT null is unknown, not $0: `Number(null)` is 0, so the naive
  // coercion read every ordinary spend as over-budget and blocked `pass` on the store's own call
  // (which always passes `classUsdP95: null` until the census has a p95 per task class).
  for (const empty of [null, undefined, '']) {
    const verdict = programVerdict(facts, { profile: 'implementation', taskClass: 'implement', classUsdP95: empty });
    assert.equal(verdict.checks.spend_sane, null, `classUsdP95=${String(empty)} is unknown`);
    assert.equal(verdict.verdict, 'pass', 'the 7-known fixture still passes with no p95 to compare against');
    assert.equal(verdict.confidence, 0.88);
  }
  assert.equal(programVerdict({ ...facts, worker_spend_usd: 0.5 }, { classUsdP95: 0 }).checks.spend_sane, false, 'a real 0 p95 IS a budget');
});

test('MIN_KNOWN_FOR_PASS is the pass floor — one fewer known check abstains', () => {
  // A citation class keeps `report_evidence` UNKNOWN until a citation row is observed, so this
  // fixture has exactly five known checks and none false: the floor passes.
  const five = {
    terminal_status: 'report_ready',
    failure_class: null,
    lead_edits_overlap_n: 0,
    generation: 1,
    report_chars: REPORT_MIN_CHARS,
  };
  const atFloor = programVerdict(five, { taskClass: 'census' });
  assert.equal(knownOf(atFloor), MIN_KNOWN_FOR_PASS);
  assert.equal(atFloor.verdict, 'pass');

  // Four known checks (drop `report_chars`): nothing is false, and the row still abstains.
  const { report_chars: _dropped, ...four } = five;
  const belowFloor = programVerdict(four, { taskClass: 'census' });
  assert.equal(knownOf(belowFloor), 4);
  assert.equal(belowFloor.verdict, 'abstain');
  assert.equal(belowFloor.confidence, 0.5);
});

test('non-object facts abstain at confidence 0 and never throw', () => {
  for (const input of [null, undefined, 42, 'report_ready', true, [], [{ terminal_status: 'report_ready' }]]) {
    const verdict = programVerdict(input);
    assert.equal(verdict.verdict, 'abstain', JSON.stringify(input));
    assert.equal(verdict.confidence, 0, JSON.stringify(input));
    assert.deepEqual(Object.values(verdict.checks), [null, null, null, null, null, null, null, null]);
    assert.equal(verdict.version, PV_VERSION);
  }
  // A missing/garbage `extras` is the same as none at all.
  assert.deepEqual(programVerdict(null, null), programVerdict(null, 'nope'));
  assert.deepEqual(programVerdict(null, { profile: 7, taskClass: '', classUsdP95: 'x' }), programVerdict(null));
});

test('fuzz: 1,000 random facts literals are deterministic, total, and fail ⇔ a hard false', () => {
  // A fixed-seed PRNG: the corpus is identical on every run, so a failure is reproducible.
  let state = 0x5eed1234;
  const rand = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (values) => values[Math.floor(rand() * values.length)];
  const value = () => pick([
    null, undefined, 0, 1, 2, 3466, 3467, 13803, -1, 0.5, 9.99, '', 'stopped', 'report_ready',
    'exited', 'failed', [], {}, { files_n: 2 }, NaN,
  ]);
  const keys = [
    'terminal_status', 'failure_class', 'generation', 'lead_edits_overlap_n', 'report_chars',
    'report_citation_rows', 'touched_paths_n', 'worker_spend_usd', 'task',
  ];
  const extrasPool = [
    {}, { profile: 'implementation' }, { profile: 'review' }, { taskClass: 'implement' },
    { taskClass: 'census' }, { profile: 'implementation', taskClass: 'measure' },
    { profile: 'implementation', taskClass: 'implement', classUsdP95: 0.5 },
  ];

  for (let i = 0; i < 1000; i += 1) {
    const facts = {};
    for (const key of keys) {
      if (rand() < 0.5) facts[key] = value();
    }
    const extras = pick(extrasPool);
    const first = programVerdict(facts, extras);
    const second = programVerdict(facts, extras);

    // Deterministic: same input, byte-identical output.
    assert.equal(JSON.stringify(first), JSON.stringify(second), `case ${i} is not deterministic`);
    assert.equal(first.version, PV_VERSION);

    // Total: the verdict is one of the three, confidence is a two-decimal fraction of the 8 checks.
    assert.ok(['pass', 'fail', 'abstain'].includes(first.verdict), `case ${i}: ${first.verdict}`);
    assert.equal(first.confidence, Math.round((knownOf(first) / CHECKS.length) * 100) / 100, `case ${i} confidence`);
    assert.equal(Object.keys(first.checks).length, CHECKS.length);
    for (const [id, value_] of Object.entries(first.checks)) {
      assert.ok(value_ === true || value_ === false || value_ === null, `case ${i}: ${id} = ${value_}`);
    }

    // The one structural invariant: fail ⇔ some HARD check read false.
    const hardFalse = HARD_IDS.some((id) => first.checks[id] === false);
    assert.equal(first.verdict === 'fail', hardFalse, `case ${i}: fail must be exactly a hard false — ${JSON.stringify(facts)} / ${JSON.stringify(extras)}`);
    if (first.verdict === 'pass') {
      assert.deepEqual(falseOf(first), [], `case ${i}: a pass has no false check`);
      assert.ok(knownOf(first) >= MIN_KNOWN_FOR_PASS, `case ${i}: a pass has at least ${MIN_KNOWN_FOR_PASS} known`);
    }
  }
});
