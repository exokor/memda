'use strict';
// Acceptance (the landing queue: where the time goes, "Enforcement",
// "Meta-test: phase-record mixed-version store"):
//
// A store holding BOTH the legacy scalar phase shape and the new twin record must aggregate WITHOUT
// NaN and WITHOUT silently reporting zero cost, and a present-but-broken wall must be rejected
// LOUDLY rather than coerced.
//
// The reader under test is `readPhaseRecord` / `phaseCpuFrom` in lib/landing/queue-read-models.js —
// the ONE function that knows every shape, so the writers that produce them cannot drift apart. The
// two failure modes it guards against are the ones measured here:
//
//   * a half-migrated writer producing NaN totals that LOOK like zero cost, and
//   * a phase whose wall went missing being silently dropped from the sample count.
//
// Units are pinned here too, because the shapes disagree by construction: `wall`/`seconds`/`cpu` are
// SECONDS, `wallMs`/`cpuMs` are MILLISECONDS, and the reader is the only place that reconciliation
// happens.

const { test, describe } = require('node:test');
const assert = require('node:assert');

const { readPhaseRecord, phaseCpuFrom } = require('../lib/landing/queue-read-models');

describe('readPhaseRecord accepts every shape, and never invents a unit', () => {
  test('a legacy scalar is wall SECONDS, and its CPU was never recorded', () => {
    assert.deepStrictEqual(readPhaseRecord(2.5), { wallMs: 2500, cpuMs: null });
  });

  test('the gate selection record shape {verdict, seconds, cpu} is scaled to milliseconds', () => {
    assert.deepStrictEqual(readPhaseRecord({ verdict: 'PASS', seconds: 12.5, cpu: 1.5 }), { wallMs: 12500, cpuMs: 1500 });
  });

  test("the {wall, cpu} shape is scaled to milliseconds", () => {
    assert.deepStrictEqual(readPhaseRecord({ wall: 3, cpu: 0.25 }), { wallMs: 3000, cpuMs: 250 });
  });

  test('{wallMs, cpuMs} passes through unscaled — it is already in milliseconds', () => {
    assert.deepStrictEqual(readPhaseRecord({ wallMs: 3000, cpuMs: 250 }), { wallMs: 3000, cpuMs: 250 });
  });

  test('an absent record is unknown, not zero', () => {
    assert.deepStrictEqual(readPhaseRecord(null), { wallMs: null, cpuMs: null });
    assert.deepStrictEqual(readPhaseRecord(undefined), { wallMs: null, cpuMs: null });
  });

  test('BOTH keys are present on every path — the CPU key is never absent', () => {
    for (const shape of [null, undefined, 1, { seconds: 1 }, { wall: 1 }, { wallMs: 1 }, { verdict: 'PASS', seconds: 1, cpu: null }]) {
      const read = readPhaseRecord(shape);
      assert.ok(Object.prototype.hasOwnProperty.call(read, 'wallMs'), `${JSON.stringify(shape)} lost wallMs`);
      assert.ok(Object.prototype.hasOwnProperty.call(read, 'cpuMs'), `${JSON.stringify(shape)} lost cpuMs`);
    }
  });

  test('a MEASURED zero survives — it is a fact, not a missing value', () => {
    assert.deepStrictEqual(readPhaseRecord({ wall: 0, cpu: 0 }), { wallMs: 0, cpuMs: 0 });
  });

  test('an UNMEASURED cpu stays null, never 0 ("not recorded" is not "free")', () => {
    assert.deepStrictEqual(readPhaseRecord({ seconds: 3, cpu: null }), { wallMs: 3000, cpuMs: null });
  });
});

describe('a present-but-broken value fails LOUDLY', () => {
  // The rule: "the reader must reject non-numeric wall loudly". A coerced 0 would make a broken
  // writer look like a free phase, which is exactly the silent-zero this check forbids.
  const broken = [
    ['a non-numeric seconds', { seconds: 'abc' }],
    ['a non-numeric wall', { wall: '3' }],
    ['a non-numeric wallMs', { wallMs: '12' }],
    ['NaN', { seconds: Number.NaN }],
    ['Infinity', { wall: Number.POSITIVE_INFINITY }],
    ['-Infinity', { wallMs: Number.NEGATIVE_INFINITY }],
    ['a non-numeric cpu', { seconds: 1, cpu: 'fast' }],
    ['a boolean', true],
    ['a string record', 'PASS'],
  ];

  for (const [what, record] of broken) {
    test(`${what} throws rather than aggregating as zero cost`, () => {
      assert.throws(() => readPhaseRecord(record), TypeError);
    });
  }

  test('a broken value inside a mixed store reaches the caller — it is not swallowed', () => {
    // The throw must escape `phaseCpuFrom`, because a store nobody can read is not a store that
    // reports zero: the whole point is that `land stats` fails rather than under-report.
    assert.throws(() => phaseCpuFrom([{ phases: { tests: { seconds: 'abc' } } }]), TypeError);
  });
});

describe('the mixed legacy + new store aggregates correctly', () => {
  test('legacy scalars and every new shape aggregate side by side, with no NaN', () => {
    const records = [
      { phases: { tests: { verdict: 'PASS', seconds: 12.5, cpu: 1.5 } } }, // this tree's writer
      { phases: { tests: 10 } },                                          // a legacy scalar
      { phases: { tests: { wall: 2, cpu: 0.5 } } },                        // the seconds shape
      { phases: { tests: { wallMs: 500, cpuMs: 100 } } },                  // the millisecond shape
      { phases: { lint: 4 } },                                            // a phase with no CPU at all
    ];
    const aggregate = phaseCpuFrom(records);
    assert.deepStrictEqual(aggregate, {
      lint: { wallMs: 4000, cpuMs: null, n: 1 },
      // 12500 + 10000 + 2000 + 500 = 25000 ms; 1500 + 500 + 100 = 2100 ms — pure sums, no coercion.
      tests: { wallMs: 25000, cpuMs: 2100, n: 4 },
    });
    for (const [phase, entry] of Object.entries(aggregate)) {
      assert.ok(Number.isFinite(entry.wallMs), `${phase} wallMs is not finite: ${entry.wallMs}`);
      assert.ok(Number.isInteger(entry.n) && entry.n > 0, `${phase} has no sample count`);
      assert.ok(entry.cpuMs === null || Number.isFinite(entry.cpuMs), `${phase} cpuMs is not finite or null`);
    }
  });

  test('a record with an UNKNOWN wall is no sample at all — it is skipped, not counted as zero', () => {
    const aggregate = phaseCpuFrom([
      { phases: { tests: { seconds: 5, cpu: 1 } } },
      { phases: { tests: { seconds: null, cpu: 9 } } }, // unknown wall: contributes nothing, incl. its cpu
    ]);
    assert.strictEqual(aggregate.tests.n, 1, 'only the record with a known wall is a sample');
    assert.strictEqual(aggregate.tests.wallMs, 5000);
    assert.strictEqual(aggregate.tests.cpuMs, 1000);
  });

  test('a never-measured phase reports cpuMs null, and a measured one is added to it', () => {
    const aggregate = phaseCpuFrom([
      { phases: { lint: 1 } },                      // no CPU recorded
      { phases: { lint: { seconds: 1, cpu: 2 } } },  // CPU recorded
    ]);
    assert.deepStrictEqual(aggregate.lint, { wallMs: 2000, cpuMs: 2000, n: 2 });
  });

  test('an empty or shapeless store aggregates to {} rather than throwing', () => {
    assert.deepStrictEqual(phaseCpuFrom([]), {});
    assert.deepStrictEqual(phaseCpuFrom(null), {});
    assert.deepStrictEqual(phaseCpuFrom([{}, { phases: null }, { phases: 'nope' }]), {});
  });
});
