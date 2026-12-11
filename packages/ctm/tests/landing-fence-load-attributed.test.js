'use strict';
// The fence decision gains exactly one input and exactly one output.
// The truth table is walked EXHAUSTIVELY (verdict × identities × newIdentities ×
// validated × loadAttributed) and every row asserts the exact returned string;
// `LAND_LOAD_ATTRIBUTED=0` restores the pre-change table EXACTLY (compared against a
// re-statement of the pre-change implementation, never against the implementation itself);
// with the flag ON, an advance is impossible whenever any identity is load-attributed, for
// every combination of the other inputs (property sweep over the whole domain);
// `fenceHoldReason` and `fenceDecision` agree on every row — a null reason exactly when the
// decision is an advance — and `FENCE_HOLD_REASONS` is exactly the vocabulary the branches
// can produce (adding a branch without a reason, or a reason without a branch, is red).
// The uncovered-phase row adds its own cases to the same table, at the bottom: a FAIL that NAMES a
// failing phase never advances, whichever combination of the other inputs it rides with.
// Tier: unit, pure. No repository, no gate, no clock, no port: this file only calls the two exported
// pure functions. Anti-goals are pinned here too — an advance ('advance' or 'advance_no_new')
// must be unreachable while a ceiling-killed identity is present.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const mergeFirst = require('../lib/landing/merge-first');
const fenceAdvance = require('../lib/landing/fence-advance');
// Half of this file drives the real queue/status readers on scratch repositories.
const queue = require('../lib/landing/queue');
const syncCli = require('../lib/landing/sync-cli');
const { loadTargetLandingConfig } = require('../lib/landing/config');
// The hold_load block at the bottom drives the never-block half directly.
const never = require('../lib/landing/never-block');
const neverBlockSettle = require('../lib/landing/never-block-settle');
const fenceDecision = require('../lib/landing/fence-decision');
const failureAttribution = require('../lib/landing/failure-attribution');
const fixRequest = require('../lib/landing/fix-request');
const autoQuarantine = require('../lib/landing/auto-quarantine');
const { createWorldRegistry } = require('./helpers/landing-world');
// Layout names come from the layout itself: a test may not spell a project
// directory. A lint identity carries the project its command runs in, which is CTM's own directory.
const { projectDirs } = require('../../../tools/lib-repo-layout');

const CTM_DIR = projectDirs().ctm;
const V = 'a'.repeat(40);

// every switch is read from the environment on every call, so each case sets and restores it here
// never at module scope. `null` means "unset", i.e. the source default.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// The two switches this decision reads, pinned to their source defaults for every case below.
function withDefaults(fn) {
  return withEnv('LAND_LOAD_ATTRIBUTED', null, () => withEnv('LAND_NO_NEW_FAILURES', null, fn));
}

// One identity, in the shape. `loadAttributed` is the field `identitiesFromLog` produces.
function identity(loadAttributed, overrides = {}) {
  return {
    kind: 'test',
    phase: 'root-selected',
    key: 'tests-integration/export-head-snapshot.test.js',
    reason: loadAttributed ? 'killed after 300000ms (possible synchronous spin)' : 'expected 1 to equal 2',
    loadAttributed,
    ...overrides,
  };
}

// (row): the phase identity `identitiesFromLog` emits for a `[test-gate] failing:
// phase=<name>` row (failure-identity.js's FAILING_PHASE). `tools/test-gate.sh` prints that line for the
// first phase whose rc is a terminal FAIL, i.e. on EVERY failing run — which is why holds only an
// UNCOVERED phase (one no test/lint identity of the same run sits in).
function phaseIdentity(phase = 'export-layout', overrides = {}) {
  return { kind: 'phase', phase, key: phase, project: null, detail: [], reason: null, loadAttributed: false, ...overrides };
}

// A phase identity as `identityKey` spells it (`kind\0phase\0key`, failure-identity.js) — the other shape
// a phase identity reaches the decision in.
const phaseKey = (phase) => `phase\u0000${phase}\u0000${phase}`;
const PHASE_KEY_UNCOVERED = phaseKey('export-layout');

// A lint identity the base rerun CAN prove (kind 'lint', under a phase `PHASE_PROJECT` knows)
// "no over-correction" case: a covered phase is not a hold.
function lintIdentity(phase = 'ctm-lint', overrides = {}) {
  return { kind: 'lint', phase, key: 'npm run lint', project: CTM_DIR, detail: [], reason: null, loadAttributed: false, ...overrides };
}

// the table is written out INDEPENDENTLY of the implementation, so a rule change has to be made in
// two places. The rule, in its own words: a phase identity HOLDS only when the run names no test/lint
// identity in that same phase — i.e. the phase failed on files nothing can prove base-red.
function fieldsOfRow(identity) {
  if (typeof identity === 'string') {
    const [kind = '', phase = ''] = identity.split('\u0000');
    return { kind, phase };
  }
  return { kind: (identity && identity.kind) || '', phase: (identity && identity.phase) || '' };
}

function isUncoveredPhaseRow(identity, identities) {
  const { kind, phase } = fieldsOfRow(identity);
  if (kind !== 'phase') return false;
  return !identities.some((other) => fieldsOfRow(other).kind !== 'phase' && fieldsOfRow(other).phase === phase);
}

// The truth table, written out independently of the implementation so a change to the rule is made
// in two places ("how it is updated — only by adding a row to the same table the test walks").
// `{ loadAttributed: false }` models the `LAND_LOAD_ATTRIBUTED=0` table only; that row is NOT
// part of the switch, so it survives that setting.
function oracle({ verdict, identities, newIdentities, validated }, { loadAttributed = true } = {}) {
  if (verdict === 'PASS') return 'advance';
  if (verdict !== 'FAIL') return 'hold';
  if (!validated) return 'hold';
  if (!Array.isArray(identities) || identities.length === 0) return 'hold';
  if (loadAttributed && identities.some((row) => Boolean(row && typeof row === 'object' && row.loadAttributed))) return 'hold_load';
  if (identities.some((row) => isUncoveredPhaseRow(row, identities))) return 'hold';
  if (!Array.isArray(newIdentities) || newIdentities.length) return 'hold';
  return 'advance_no_new';
}

// The pre-change implementation, verbatim from `lib/landing/merge-first.js` before this change.
// compares against THIS, so "the flag restores today's table" is a claim about the old code and not a
// restatement of the new one.
function legacyDecision({ verdict, identities = null, newIdentities: introduced = null, validated = null } = {}) {
  if (verdict === 'PASS') return 'advance';
  if (verdict !== 'FAIL') return 'hold';
  if (!validated) return 'hold';
  if (!Array.isArray(identities) || identities.length === 0) return 'hold';
  if (!Array.isArray(introduced) || introduced.length) return 'hold';
  return 'advance_no_new';
}

const VERDICTS = ['PASS', 'FAIL', 'INCONCLUSIVE', 'ERROR', null, undefined];
const IDENTITY_SETS = [
  null,
  [],
  [identity(false)],
  [identity(true)],
  [identity(false), identity(true)],
  [identity(true), identity(false)],
  ['test\u0000root-selected\u0000x'], // the pre-change call shape: an identityKey string
];
// the identity shapes that carry a PHASE identity — the row the walk never had, COVERED
// (a test/lint identity sits in that same phase, so the phase failed on files triage can prove) and
// UNCOVERED (it names nothing triage can prove — the hold), in both the object and the `phase\0…`
// key-string spelling. Kept apart from IDENTITY_SETS because claim ("the flag off restores the
// pre-change table exactly") is about the shapes the pre-change code was handed, and is deliberately not
// behind the flag: an uncovered phase row holds with the flag off too.
const PHASE_IDENTITY_SETS = [
  [phaseIdentity('export-layout')],                                        // UNCOVERED: phase-only
  [identity(false), phaseIdentity('export-layout')],                       // UNCOVERED: the test is in another phase
  [identity(false, { phase: 'root-selected' }), phaseIdentity('root-selected')], // covered: the test is in this phase
  [PHASE_KEY_UNCOVERED],                                                   // UNCOVERED, key-string shape
  [identity(false, { phase: 'ctm-lint' }), phaseKey('ctm-lint')],           // covered, key-string shape
  [identity(true), phaseIdentity('export-layout')],                        // load outranks an uncovered phase
];
const NEW_IDENTITY_SETS = [null, [], [identity(false)], ['test\u0000root-selected\u0000x']];
const VALIDATED = [V, null];

// The whole domain, as rows.
function rows(sets = IDENTITY_SETS) {
  const out = [];
  for (const verdict of VERDICTS) {
    for (const identities of sets) {
      for (const newIdentities of NEW_IDENTITY_SETS) {
        for (const validated of VALIDATED) out.push({ verdict, identities, newIdentities, validated });
      }
    }
  }
  return out;
}

describe('the truth table, exhaustively', () => {
  test('every combination of verdict × identities × newIdentities × validated asserts the exact string', () => {
    const walk = rows();
    assert.equal(walk.length, 6 * 7 * 4 * 2, 'the walk really covers the whole cross-product');
    withDefaults(() => {
      for (const row of walk) {
        const got = mergeFirst.fenceDecision(row);
        assert.strictEqual(got, oracle(row), `fenceDecision(${JSON.stringify(row)})`);
        assert.ok(['advance', 'advance_no_new', 'hold', 'hold_load'].includes(got),
          `${got} is one of  four values`);
      }
    });
  });

  test('the rows, spelled out', () => {
    const load = identity(true);
    const plain = identity(false);
    withDefaults(() => {
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'PASS' }), 'advance');
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'INCONCLUSIVE', validated: V }), 'hold');
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [], newIdentities: [], validated: V }), 'hold');
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [load], newIdentities: [], validated: V }), 'hold_load',
        'the load branch is NEW and never advances');
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [plain], newIdentities: [], validated: V }), 'advance_no_new',
        'an unattributed FAIL whose identities are all base-red keeps advancing');
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [plain], newIdentities: [plain], validated: V }), 'hold');
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [load], newIdentities: null, validated: V }), 'hold_load',
        'and it outranks an unmeasured classification');
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [load], newIdentities: [], validated: null }), 'hold',
        'with no V there is nothing to be base-red AT — held before the load branch, exactly as before');
      withEnv('LAND_LOAD_ATTRIBUTED', '0', () => {
        assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [load], newIdentities: [], validated: V }), 'advance_no_new',
          'the flag off is the pre-change table');
      });
    });
  });

  test('LAND_LOAD_ATTRIBUTED defaults ON and is restored by exactly "0"', () => {
    withEnv('LAND_LOAD_ATTRIBUTED', null, () => {
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [identity(true)], newIdentities: [], validated: V }), 'hold_load');
    });
    for (const off of ['0']) {
      withEnv('LAND_LOAD_ATTRIBUTED', off, () => {
        assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [identity(true)], newIdentities: [], validated: V }), 'advance_no_new');
      });
    }
  });
});

describe('the flag off restores today’s table exactly', () => {
  test('the same exhaustive walk, compared against the pre-change implementation', () => {
    const walk = rows();
    withEnv('LAND_LOAD_ATTRIBUTED', '0', () => {
      for (const row of walk) {
        assert.strictEqual(mergeFirst.fenceDecision(row), legacyDecision(row), `flag off: ${JSON.stringify(row)}`);
      }
    });
  });

  test('the reason vocabulary collapses with it', () => {
    withEnv('LAND_LOAD_ATTRIBUTED', '0', () => {
      assert.strictEqual(
        mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: [identity(true)], newIdentities: [], validated: V }),
        null,
        'flag off: the load hold does not exist, so this row advances and names no reason',
      );
    });
  });

  test('LAND_NO_NEW_FAILURES=0 still short-circuits before the new branch (unchanged precedence)', () => {
    withEnv('LAND_NO_NEW_FAILURES', '0', () => {
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [identity(true)], newIdentities: [], validated: V }), 'hold');
      assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: [identity(true)], newIdentities: [], validated: V }), 'no_new_failures_off');
    });
  });
});

describe('no advance path exists while a load-attributed identity is present', () => {
  test('a property sweep over the other four inputs never advances', () => {
    withDefaults(() => {
      let checked = 0;
      for (const verdict of ['FAIL']) {
        for (const identities of IDENTITY_SETS) {
          if (!Array.isArray(identities) || !identities.some((row) => row && typeof row === 'object' && row.loadAttributed)) continue;
          for (const newIdentities of NEW_IDENTITY_SETS) {
            for (const validated of [V]) {
              const row = { verdict, identities, newIdentities, validated };
              const decision = mergeFirst.fenceDecision(row);
              checked += 1;
              assert.notStrictEqual(decision, 'advance', `no advance: ${JSON.stringify(row)}`);
              assert.notStrictEqual(decision, 'advance_no_new', `no advance_no_new: ${JSON.stringify(row)}`);
              assert.strictEqual(decision, 'hold_load', `the named load hold: ${JSON.stringify(row)}`);
            }
          }
        }
      }
      assert.ok(checked >= 8, `the sweep covered the load-attributed rows, got ${checked}`);
    });
  });

  test('a bare identityKey string (the pre-change call shape) can never reach hold_load', () => {
    withDefaults(() => {
      assert.strictEqual(mergeFirst.fenceDecision({ verdict: 'FAIL', identities: ['k'], newIdentities: [], validated: V }), 'advance_no_new');
    });
  });
});

describe('the reason and the decision agree on every row', () => {
  test('a null reason exactly when the decision advances', () => {
    withDefaults(() => {
      const seen = new Set();
      // The whole domain PLUS phase shapes, so the alignment claim (null reason ⇔ advance)
      // is walked over the identities adds as well.
      for (const row of rows().concat(rows(PHASE_IDENTITY_SETS))) {
        const decision = mergeFirst.fenceDecision(row);
        const reason = mergeFirst.fenceHoldReason(row);
        assert.strictEqual(reason === null, decision === 'advance' || decision === 'advance_no_new' || decision === 'advance_accounted',
          `fenceDecision=${decision} but fenceHoldReason=${reason} for ${JSON.stringify(row)}`);
        if (reason !== null) seen.add(reason);
      }
      // One branch the walk above cannot reach (it pins the kill switch to its source default).
      withEnv('LAND_NO_NEW_FAILURES', '0', () => {
        seen.add(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: [identity(true)], newIdentities: [], validated: V }));
      });
      // Two more branches no walk above reaches. (1) The walk feeds no coverage source and carries at
      // most two identities, so no row is ever OVER the cap: 25 debt-owned identities exceed
      // LAND_FENCE_ACCOUNTED_MAX (24), so `fenceHoldReason` names `accounted_over_cap`
      // while `fenceDecision` holds on the same row. Identity keys are the `kind\0phase\0key` strings the
      // ledger itself is keyed by.
      const capKeys = Array.from({ length: 25 }, (_, i) => `test\u0000\u0000cap-${i}.test.js`);
      const capRow = {
        verdict: 'FAIL', identities: capKeys, newIdentities: capKeys, validated: V,
        publishedDebt: new Map(capKeys.map((k) => [k, { file: k, base: V }])),
      };
      assert.strictEqual(mergeFirst.fenceDecision(capRow), 'hold', 'the cap holds the fence');
      assert.strictEqual(mergeFirst.fenceHoldReason(capRow), 'accounted_over_cap',
        'the cap branch is reachable, and it is named');
      seen.add(mergeFirst.fenceHoldReason(capRow));
      // (2) A publication-unsafe (privacy) run holds above every advance branch, a word no
      // other walk row exercises.
      const privacyRow = { verdict: 'FAIL', identities: ['lint\u0000privacy\u0000docs/x.png'], newIdentities: [], validated: V };
      assert.strictEqual(mergeFirst.fenceHoldReason(privacyRow), 'publication_unsafe');
      seen.add('publication_unsafe');
      // (3) The gate's dependency preflight: a FAIL whose ONLY failed phase is `deps` is an
      // environment mismatch that tested nothing, so it holds with its own name rather than falling
      // through to `unclassified_fail`. Kept above the uncovered-phase branch in both tables, so a
      // deps-only row can never be read as a red nobody attributed.
      const depsRow = { verdict: 'FAIL', identities: ['phase\u0000deps\u0000deps'], newIdentities: [], validated: V };
      assert.strictEqual(mergeFirst.fenceDecision(depsRow), 'hold');
      assert.strictEqual(mergeFirst.fenceHoldReason(depsRow), 'deps_env');
      seen.add('deps_env');
      // the branches and the names are the same set EXCEPT the FROZEN
      // `published_debt_over_cap`, which no branch returns any more (kept only so an old fence-state.json
      // row still parses). So `seen` is the reachable set; the frozen list adds that one legacy row.
      const reachable = [...mergeFirst.FENCE_HOLD_REASONS].filter((name) => name !== 'published_debt_over_cap');
      assert.deepStrictEqual([...seen].sort(), reachable.sort());
      assert.ok(mergeFirst.FENCE_HOLD_REASONS.includes('published_debt_over_cap'));
    });
  });

  test('the load hold is named, and the frozen list keeps every row the branches can return', () => {
    assert.deepStrictEqual([...mergeFirst.FENCE_HOLD_REASONS],
      ['inconclusive', 'no_new_failures_off', 'no_validated_base', 'unclassified_fail', 'deps_env', 'new_failure', 'load_attributed', 'published_debt_over_cap', 'accounted_over_cap', 'publication_unsafe']);
    withDefaults(() => {
      assert.strictEqual(
        mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: [identity(true)], newIdentities: [], validated: V }),
        'load_attributed',
      );
      // The same branch position as the decision's, so an attributable row can never be named
      // `new_failure` (which would blame a commit for the host's load).
      assert.strictEqual(
        mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: [identity(true)], newIdentities: [identity(false)], validated: V }),
        'load_attributed',
      );
    });
  });
});

// An uncovered-phase row: a FAIL naming an UNCOVERED failing PHASE never advances the fence.
// The defect: `identitiesFromLog` emits `{kind:'phase', key:<phase>}` for a `[test-gate] failing:
// phase=<name>` row, and `triageFailures` can only prove TEST FILES and LINT COMMANDS base-red — a
// phase identity is never in `newIdentities`. A FAIL whose identities were [base-red test, phase] with
// `newIdentities: []` therefore satisfied every clause of the old table and returned `advance_no_new`:
// the fence certified the tip as main's debt while a phase was genuinely red. The uncovered-phase
// case is exactly that shape: a `phase` identity beside a `root-selected` test.
// A phase identity is COVERED when the same run also names a test or lint identity in that same phase
// (`tools/test-gate.sh` prints `failing: phase=<name>` for the first phase whose rc is a terminal FAIL, so
// a run that fails on a test names the test's own phase too) — then the phase failed on files triage
// can prove, and the ordinary base-red claim already governs them. Only an UNCOVERED phase holds; a
// blanket "any phase identity holds" would make `advance_no_new` unreachable, which is wrong.
// The branch sits AFTER load branch (load outranks it) and BEFORE the base-red claim, in both
// `fenceDecision` and `fenceHoldReason` — so `fenceHoldReason` is still null exactly when the decision
// advances (walks covered and uncovered shapes too). It reports `unclassified_fail`, the word the
// identity-less hold already uses: the run named a phase and nothing proved it. No new reason word.

describe('a FAIL naming an uncovered failing phase never advances', () => {
  const baseRedTest = identity(false);                    // phase `root-selected`
  const loadTest = identity(true);                        // phase `root-selected`, load-attributed
  const uncovered = phaseIdentity('export-layout');       // nothing in this phase
  const covered = phaseIdentity('root-selected');         // `baseRedTest` is in this phase

  test('a phase-only FAIL holds, in both shapes (object and identityKey string)', () => {
    withDefaults(() => {
      for (const identities of [[uncovered], [PHASE_KEY_UNCOVERED]]) {
        const row = { verdict: 'FAIL', identities, newIdentities: [], validated: V };
        assert.strictEqual(mergeFirst.fenceDecision(row), 'hold', `fenceDecision: ${JSON.stringify(row)}`);
        assert.strictEqual(mergeFirst.fenceHoldReason(row), 'unclassified_fail', `fenceHoldReason: ${JSON.stringify(row)}`);
      }
    });
  });

  test('the phase shapes join the exhaustive walk (every verdict × newIdentities × validated)', () => {
    withDefaults(() => {
      const walk = rows(PHASE_IDENTITY_SETS);
      assert.equal(walk.length, 6 * 6 * 4 * 2, 'the walk covers the covered/uncovered cross-product');
      for (const row of walk) {
        assert.strictEqual(mergeFirst.fenceDecision(row), oracle(row), `fenceDecision(${JSON.stringify(row)})`);
      }
    });
  });

  test('THE BUG: a base-red test in another phase beside a failing phase holds', () => {
    const row = { verdict: 'FAIL', identities: [baseRedTest, uncovered], newIdentities: [], validated: V };
    withDefaults(() => {
      assert.strictEqual(mergeFirst.fenceDecision(row), 'hold');
      assert.strictEqual(mergeFirst.fenceHoldReason(row), 'unclassified_fail');
    });
    // The regression, demonstrated in-code: the PRE-CHANGE rule (`legacyDecision`, the same restatement
    // compares the flag against) advances on exactly this row. Every other clause of the old table
    // is satisfied — V exists, the identity list is non-empty, the classified subset is measured-empty —
    // which is why the bug was invisible: an uncovered phase identity adds to `identities.length` and to
    // nothing else, so it can never be proved and never be new.
    assert.strictEqual(legacyDecision(row), 'advance_no_new', 'the old rule certified a tip with a red phase');
    withEnv('LAND_LOAD_ATTRIBUTED', '0', () => {
      assert.strictEqual(mergeFirst.fenceDecision(row), 'hold', 'and the field flag does not restore it');
    });

    // The COVERED shape — the same phase the base-red test lives in, which is what `tools/test-gate.sh`
    // really prints — still advances: the phase failed on a file the base rerun proved, so the ordinary
    // base-red claim governs it and must not over-correct.
    const samePhase = { verdict: 'FAIL', identities: [baseRedTest, covered], newIdentities: [], validated: V };
    withDefaults(() => {
      assert.strictEqual(mergeFirst.fenceDecision(samePhase), 'advance_no_new');
      assert.strictEqual(mergeFirst.fenceHoldReason(samePhase), null);
    });
    // …and the same in the `identityKey` spelling, both ways round (kind\0phase\0key).
    withDefaults(() => {
      assert.strictEqual(
        mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [PHASE_KEY_UNCOVERED], newIdentities: [], validated: V }),
        'hold',
      );
      assert.strictEqual(
        mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [baseRedTest, phaseKey('root-selected')], newIdentities: [], validated: V }),
        'advance_no_new',
      );
      assert.strictEqual(
        mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: [baseRedTest, phaseKey('root-selected')], newIdentities: [], validated: V }),
        null,
      );
    });
    // A phase identity and the test that covers it may also be in a phase the run never headered — the
    // rule is the phase FIELD, not the shape of the log.
    withDefaults(() => {
      const noHeaderTest = identity(false, { phase: '' });
      assert.strictEqual(
        mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [noHeaderTest, phaseIdentity('')], newIdentities: [], validated: V }),
        'advance_no_new',
      );
    });
  });

  test('load is decided first: an attributed test beside an uncovered phase is hold_load', () => {
    withDefaults(() => {
      const row = { verdict: 'FAIL', identities: [loadTest, uncovered], newIdentities: [], validated: V };
      assert.strictEqual(mergeFirst.fenceDecision(row), 'hold_load', 'keeps its position');
      assert.strictEqual(mergeFirst.fenceHoldReason(row), 'load_attributed');
    });
  });

  test('no over-correction: a base-red LINT identity still advances, in its own phase', () => {
    const lint = lintIdentity('ctm-lint');
    withDefaults(() => {
      const onlyLint = { verdict: 'FAIL', identities: [lint], newIdentities: [], validated: V };
      assert.strictEqual(mergeFirst.fenceDecision(onlyLint), 'advance_no_new', 'a lint identity is provable');
      assert.strictEqual(mergeFirst.fenceHoldReason(onlyLint), null);
      // A run that fails in `ctm-lint`: the lint row and the phase line name the SAME phase → covered.
      const coveredLintPhase = {
        verdict: 'FAIL', identities: [lint, phaseIdentity('ctm-lint')], newIdentities: [], validated: V,
      };
      assert.strictEqual(mergeFirst.fenceDecision(coveredLintPhase), 'advance_no_new');
      assert.strictEqual(mergeFirst.fenceHoldReason(coveredLintPhase), null);
      // …but a DIFFERENT phase failed with nothing in it: uncovered, so the run holds.
      const uncoveredBesideLint = {
        verdict: 'FAIL', identities: [lint, phaseIdentity('export-layout')], newIdentities: [], validated: V,
      };
      assert.strictEqual(mergeFirst.fenceDecision(uncoveredBesideLint), 'hold');
      assert.strictEqual(mergeFirst.fenceHoldReason(uncoveredBesideLint), 'unclassified_fail');
      // A lint row under a phase `PHASE_PROJECT` does not know IS the phase shape (failure-identity.js):
      // with no test/lint identity in that phase it is uncovered, and it holds.
      const unknownLintPhase = phaseIdentity('some-unknown-lint-phase');
      assert.strictEqual(
        mergeFirst.fenceDecision({ verdict: 'FAIL', identities: [baseRedTest, unknownLintPhase], newIdentities: [], validated: V }),
        'hold',
      );
    });
  });

  test('LAND_LOAD_ATTRIBUTED=0 does not restore the uncovered-phase advance', () => {
    // is a fix, not a switch: the flag restores table only. `oracle(row, {loadAttributed:
    // false})` is that table, written out — it holds on the uncovered rows, and it still advances on
    // a covered row that names no new identity, at both settings of the flag.
    const uncoveredRows = [
      { verdict: 'FAIL', identities: [uncovered], newIdentities: [], validated: V },
      { verdict: 'FAIL', identities: [baseRedTest, uncovered], newIdentities: [], validated: V },
      { verdict: 'FAIL', identities: [loadTest, uncovered], newIdentities: [], validated: V },
    ];
    for (const row of uncoveredRows) {
      assert.strictEqual(oracle(row, { loadAttributed: false }), 'hold', 'the oracle holds with the flag off');
      withEnv('LAND_LOAD_ATTRIBUTED', '0', () => {
        assert.strictEqual(mergeFirst.fenceDecision(row), 'hold', `flag off: ${JSON.stringify(row)}`);
        assert.strictEqual(mergeFirst.fenceHoldReason(row), 'unclassified_fail', `flag off: ${JSON.stringify(row)}`);
      });
    }
    const coveredRow = { verdict: 'FAIL', identities: [baseRedTest, covered], newIdentities: [], validated: V };
    assert.strictEqual(oracle(coveredRow, { loadAttributed: false }), 'advance_no_new', 'the covered row is table, unchanged');
    withEnv('LAND_LOAD_ATTRIBUTED', '0', () => {
      assert.strictEqual(mergeFirst.fenceDecision(coveredRow), 'advance_no_new', 'flag off: a covered phase still advances');
      assert.strictEqual(mergeFirst.fenceHoldReason(coveredRow), null);
    });
  });
});

// folded in from `tests/landing-fence-hold-reason.test.js` so the file-count
// ratchet stays satisfied. Same describes, same test names, same assertions; the shared `withEnv`
// above is reused verbatim and `withFenceOn` (below) is the only addition.
// acceptance: the validated fence NAMES
// why it is holding. `fenceDecision` has returned a bare 'hold' from five different branches since
// and which branch fired was persisted nowhere — so `land status` and `land sync` could say the
// fence was not moving but never why. This section pins the three pieces of the answer:
// `fenceHoldReason` — the same branch order as `fenceDecision`, one name per hold, null on an
// advance (the pure truth table, no repository, no gate, no clock);
// the observation file (`fence-state.json`) carries the reason/job/identities, an advance
// clears it, and `statusSummary`/`statusReport` read it back as `fenceHold` — including the
// `open_jobs` fallback for a fence whose last run stamped nothing;
// the `unvalidated_tip` refusal from `fencedVerb` carries the SAME object, read from the same
// place (never re-parsed).
// Tier: unit, on scratch repositories. Everything runs under os.tmpdir through the shared world
// registry; the one real remote is a local bare repository, so no port and no network is touched.

const { mkTmp, mkWorld, advanceTarget, commitFile, runOk, landingDir, metricLines, cleanup, killChildren } = createWorldRegistry();

after(async () => {
  await killChildren();
  await cleanup();
});

// The fence is ON in source, but a case must not depend on the ambient environment of whoever runs it.
function withFenceOn(fn) {
  return withEnv('LAND_MERGE_FIRST', '1', () => withEnv('LAND_VALIDATED_FENCE', '1', fn));
}

const CTM_JSON = `${JSON.stringify({
  landing: { target: 'main', mode: 'serial', guard: false, publish: { remote: 'origin', branch: 'main' } },
}, null, 2)}\n`;

// A repository with a REAL bare `origin` (the push primitive is what `fencedPublish` reaches when the
// fence refuses the tip, so the refusal has to survive a real push of the validated tip).
function mkPushWorld() {
  const dir = mkTmp('landing-fence-hold-push-');
  const origin = path.join(dir, 'origin.git');
  runOk(dir, ['init', '-q', '--bare', '-b', 'main', origin]);
  const repo = path.join(dir, 'b');
  runOk(dir, ['clone', '-q', origin, repo]);
  fs.writeFileSync(path.join(repo, '.ctm.json'), CTM_JSON);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'seed']);
  runOk(repo, ['push', '-q', 'origin', 'main']);
  return { dir, origin, repo };
}

function landingRoot(repo) {
  return path.join(repo, '.git', 'landing');
}

function readFenceStateFile(root) {
  return JSON.parse(fs.readFileSync(mergeFirst.fenceStatePath(root), 'utf8'));
}

// the truth table

describe('fenceHoldReason names the branch that held', () => {
  const V = 'a'.repeat(40);

  test('each of the holds, in fenceDecision’s own order, and null for every advance word', () => {
    assert.deepStrictEqual([...mergeFirst.FENCE_HOLD_REASONS],
      ['inconclusive', 'no_new_failures_off', 'no_validated_base', 'unclassified_fail', 'deps_env', 'new_failure', 'load_attributed', 'published_debt_over_cap', 'accounted_over_cap', 'publication_unsafe']);

    // `verdict !== 'FAIL'` is branch 2/whatever the other inputs say.
    for (const verdict of [undefined, null, 'INCONCLUSIVE', 'ERROR']) {
      assert.strictEqual(mergeFirst.fenceHoldReason({ verdict, identities: ['x'], newIdentities: [], validated: V }), 'inconclusive');
    }
    // The kill switch is branch 3 — the same one `fenceDecision` reads.
    withEnv('LAND_NO_NEW_FAILURES', '0', () => {
      assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: ['x'], newIdentities: [], validated: V }), 'no_new_failures_off');
    });
    // With no V there is nothing an identity can be base-red AT.
    assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: ['x'], newIdentities: [], validated: null }), 'no_validated_base');
    // A FAIL that names no failure is unattributable, and neither is one whose list is absent.
    assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: [], newIdentities: [], validated: V }), 'unclassified_fail');
    assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', newIdentities: [], validated: V }), 'unclassified_fail');
    // A new identity — or a classification that never reached a verdict — is a holding FAIL.
    assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: ['x'], newIdentities: ['y'], validated: V }), 'new_failure');
    assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: ['x'], newIdentities: null, validated: V }), 'new_failure');
    // …and the two decisions that are not holds report nothing.
    assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'PASS' }), null, 'PASS advances');
    assert.strictEqual(mergeFirst.fenceHoldReason({ verdict: 'FAIL', identities: ['x'], newIdentities: [], validated: V }), null, 'advance_no_new');
    assert.strictEqual(mergeFirst.fenceHoldReason({}), 'inconclusive', 'no verdict at all is inconclusive');
  });

  test('it agrees with fenceDecision on every row it names', () => {
    const rows = [
      { verdict: 'PASS' },
      { verdict: 'FAIL', identities: ['x'], newIdentities: [], validated: V },
      { verdict: 'FAIL', identities: ['x'], newIdentities: ['y'], validated: V },
      { verdict: 'FAIL', identities: ['x'], newIdentities: null, validated: V },
      { verdict: 'FAIL', identities: [], newIdentities: [], validated: V },
      { verdict: 'FAIL', identities: ['x'], newIdentities: [], validated: null },
      { verdict: 'INCONCLUSIVE' },
    ];
    for (const row of rows) {
      const decision = mergeFirst.fenceDecision(row);
      const reason = mergeFirst.fenceHoldReason(row);
      assert.strictEqual(reason === null, decision !== 'hold',
        `fenceDecision=${decision} but fenceHoldReason=${reason} for ${JSON.stringify(row)}`);
    }
  });
});

// the observation file, and the two readers

describe('a held run is stamped, an advance clears it, land status reads it', () => {
  let world;
  let config;
  let root;

  before(() => {
    world = mkWorld();
    config = loadTargetLandingConfig(world.repo);
    root = landingRoot(world.repo);
  });

  test('fence-state.json and statusReport carry the reason after a hold, and nothing after an advance', () => {
    withFenceOn(() => {
      const V = world.base;
      runOk(world.repo, ['update-ref', 'refs/landing/validated/main', V]);
      const tip = advanceTarget(world, 'moved.txt', 'moved\n', 'main: somebody landed');
      assert.notStrictEqual(tip, V, 'the target has moved past the fence');

      const observed = mergeFirst.noteFenceObservation(root, {
        validated: V, tip, verdict: 'FAIL', identities: ['k1', 'k2'], advanced: false,
        holdReason: 'new_failure', holdJobId: 'verify-main-abc123', holdIdentities: ['k1'],
      });
      assert.strictEqual(observed.holdReason, 'new_failure', 'the observation carries the reason it wrote');

      const held = readFenceStateFile(root);
      assert.strictEqual(held.holdReason, 'new_failure');
      assert.strictEqual(held.holdJobId, 'verify-main-abc123');
      assert.deepStrictEqual(held.holdIdentities, ['k1']);
      assert.ok(Number.isFinite(held.holdAt), `holdAt is a ms stamp, got ${JSON.stringify(held.holdAt)}`);

      const report = mergeFirst.statusReport({ workdir: world.repo, root, config });
      assert.deepStrictEqual(report.payload.fenceHold,
        { reason: 'new_failure', jobId: 'verify-main-abc123', identities: ['k1'], at: held.holdAt });
      assert.strictEqual(mergeFirst.statusSummary({ workdir: world.repo, root, config }).fenceHold.reason, 'new_failure');

      // The advance: same writer, `advanced: true` — the reason is cleared, never inherited.
      runOk(world.repo, ['update-ref', 'refs/landing/validated/main', tip]);
      mergeFirst.noteFenceObservation(root, { validated: tip, tip, verdict: 'PASS', identities: [], advanced: true });
      const cleared = readFenceStateFile(root);
      assert.strictEqual(cleared.holdReason, null, 'an advance stores no reason');
      assert.strictEqual(cleared.holdJobId, null);
      assert.strictEqual(cleared.holdIdentities, null);
      assert.strictEqual(mergeFirst.statusReport({ workdir: world.repo, root, config }).payload.fenceHold, null,
        'a fence that is at its target has nothing to explain');
    });
  });

  test('an advance_accounted records the accounted rows, and any other observation clears them', () => {
    withFenceOn(() => {
      const V = world.base;
      runOk(world.repo, ['update-ref', 'refs/landing/validated/main', V]);
      const tip = advanceTarget(world, 'accounted.txt', 'accounted\n', 'main: accounted');
      const rows = [{ identity: `test\u0000\u0000x.test.js`, by: 'quarantine', ref: `test\u0000\u0000x.test.js` }];
      runOk(world.repo, ['update-ref', 'refs/landing/validated/main', tip]);
      // The advance stores the rows `accountFor` returned ...
      const observed = mergeFirst.noteFenceObservation(root, { validated: tip, tip, verdict: 'FAIL', identities: ['k'], advanced: true, accounted: rows });
      assert.deepStrictEqual(observed.accounted, rows, 'the advance stores the accounted rows');
      assert.deepStrictEqual(readFenceStateFile(root).accounted, rows);
      // ... and an advance over NOTHING NEW stores none (the field is never inherited).
      mergeFirst.noteFenceObservation(root, { validated: tip, tip, verdict: 'PASS', identities: [], advanced: true });
      assert.strictEqual(readFenceStateFile(root).accounted, null, 'advance_no_new stores no rows');
      // A HOLD clears them too.
      mergeFirst.noteFenceObservation(root, { validated: tip, tip, verdict: 'FAIL', identities: ['k'], advanced: false, holdReason: 'new_failure' });
      assert.strictEqual(readFenceStateFile(root).accounted, null, 'a hold stores no rows');
    });
  });

  test('a fence whose last run stamped nothing reports the open-job debt instead', () => {
    const fresh = mkWorld();
    const freshConfig = loadTargetLandingConfig(fresh.repo);
    const freshRoot = landingRoot(fresh.repo);
    withFenceOn(() => {
      const V = fresh.base;
      runOk(fresh.repo, ['update-ref', 'refs/landing/validated/main', V]);
      const tip = advanceTarget(fresh, 'later.txt', 'later\n', 'main: later');
      assert.strictEqual(fs.existsSync(mergeFirst.fenceStatePath(freshRoot)), false, 'no run has observed this fence yet');

      queue.enqueue(freshRoot, { contract: 1, id: 'job-open', state: 'queued', branch: 'landing/x', tip, timestamps: { queued: queue.nowIso() } });
      queue.updateJob(freshRoot, 'job-open', {
        state: 'landed',
        postMergeCulprit: { identity: 'k', identities: ['k1', 'k2'], verifierTip: tip, rerun: 'rerun it', at: queue.nowIso() },
      });

      const summary = mergeFirst.statusSummary({ workdir: fresh.repo, root: freshRoot, config: freshConfig });
      assert.deepStrictEqual(summary.fenceHold,
        { reason: 'open_jobs', jobId: 'job-open', identities: ['k1', 'k2'], at: null });

      // The tip is no longer past the fence: the debt is still open, and the fence is not holding.
      runOk(fresh.repo, ['update-ref', 'refs/landing/validated/main', tip]);
      assert.strictEqual(mergeFirst.statusSummary({ workdir: fresh.repo, root: freshRoot, config: freshConfig }).fenceHold, null);

      // `land status` still LISTS the open culprit — the printed line reads the record's
      // evidence (`identity`/`verifierTip`/`rerun`), never a `wake` field (removed it).
      const report = mergeFirst.statusReport({ workdir: fresh.repo, root: freshRoot, config: freshConfig });
      const line = report.lines.find((printed) => printed.startsWith('post-merge culprit: '));
      assert.ok(line, JSON.stringify(report.lines));
      assert.strictEqual(line, `post-merge culprit: k on ${tip.slice(0, 12)} (job job-open) — re-run: rerun it`);
    });
  });
});

// the same object on the sync refusal

describe('the unvalidated_tip refusal carries fenceHold', () => {
  let world;
  let config;
  let ctx;

  before(() => {
    world = mkPushWorld();
    // bin/land.js injects these once at load; a case that drives `fencedVerb` injects the same shape.
    syncCli.configure({
      progress: () => {},
      emitLine: () => {},
      emitJson: () => {},
      emitJsonOrLine: () => {},
      delay: () => Promise.resolve(),
      context: (cwd) => ({ root: landingRoot(cwd), cwd, common: path.join(cwd, '.git') }),
      branchRef: (target) => `refs/heads/${target}`,
      spawnRunner: () => {},
      readGuardState: () => null,
      CONTRACT: 1,
      WAIT_TIMEOUT_MS: 60000,
      POLL_MS: 5,
    });
    config = loadTargetLandingConfig(world.repo);
    ctx = { root: landingRoot(world.repo), cwd: world.repo, common: path.join(world.repo, '.git') };
  });

  test('a refused tip names why the fence is holding, read from the same state file', () => {
    withFenceOn(() => {
      const V = runOk(world.repo, ['rev-parse', 'main']).trim();
      const ahead = commitFile(world.repo, 'two.txt', 'two\n', 'main: two');
      runOk(world.repo, ['update-ref', 'refs/landing/validated/main', V]);
      mergeFirst.noteFenceObservation(ctx.root, {
        validated: V, tip: ahead, verdict: 'FAIL', identities: ['k'], advanced: false,
        holdReason: 'unclassified_fail', holdJobId: 'verify-main-1', holdIdentities: ['k'],
      });

      const payload = syncCli.fencedVerb(ctx, config);
      assert.ok(payload, 'the fence refuses a tip ahead of the validated one');
      assert.strictEqual(payload.error.code, 'unvalidated_tip');
      assert.strictEqual(payload.error.refused, ahead);
      assert.deepStrictEqual(payload.error.fenceHold, {
        reason: 'unclassified_fail', jobId: 'verify-main-1', identities: ['k'], at: readFenceStateFile(ctx.root).holdAt,
      }, JSON.stringify(payload));
    });
  });
});

// A hold_load verify still quarantines its non-load failure
// A verify run's failing files come in two flavours here. One is a DETERMINISTIC assertion failure
// with NO case title (raw reason `terminal attempt failed`), so `failure-attribution.js#caseTitles`
// returns [] and only the whole-file `(file)` sentinel can name it; the other two are ceiling kills
// (`killed after 60000ms (possible synchronous spin)`), which `failure-identity.js#CEILING_KILL_RE`
// marks `loadAttributed`. Even when the fence answers `hold_load` for the load kills, the settle STILL
// quarantines every unit: load attribution is why the FENCE does not advance, never why the queue stops
// quarantining a red.
// Step 2's `loadAttributedBacks` withholds a fast revert while a `loadAttributed` unit names a path the
// candidate member did not touch, so all three units fall through to step 4's `(file)` quarantine.
// SPELLING, at two levels, both asserted below: the identity key and the fix-request unit carry the
// run's own REPO-relative path (`packages/ctm/tests...` — `decide` copies `unit.file` verbatim into the
// plan entry), while the LEDGER row the quarantine job writes is PROJECT-relative (`tests/...`, minted
// by `auto-quarantine.js#ledgerFor`). No production code is changed for either.

const CASE_LESS_FILE = `${CTM_DIR}/tests/lane-policy-role-pair.test.js`;
// The project-relative form the quarantine LEDGER row carries.
const CASE_LESS_LEDGER = 'tests/lane-policy-role-pair.test.js';
const CASE_LESS_REASON = 'terminal attempt failed';
const SPIN_REASON = 'killed after 60000ms (possible synchronous spin)';
const SPIN_FILES = [
  `${CTM_DIR}/tests/program-lane-outcome.test.js`,
  `${CTM_DIR}/tests/program-oversight-gate.test.js`,
];

// One identity, in the shape `failure-identity.js#identitiesFromLog` produces: the `key` is the
// file REPO-relative, exactly as a `ctm-*` gate row spells it.
function mixIdentity(file, reason, loadAttributed) {
  return { kind: 'test', phase: 'ctm-selected', key: file, project: null, detail: [], reason, loadAttributed };
}

// The mix: 1 case-less non-load assertion failure + 2 load kills.
function holdMix() {
  return [
    mixIdentity(CASE_LESS_FILE, CASE_LESS_REASON, false),
    ...SPIN_FILES.map((file) => mixIdentity(file, SPIN_REASON, true)),
  ];
}

// A four-line gate-log excerpt. `settle` is handed the identities directly
// below, so this only has to be the shape every other landing test writes.
function holdGateLog() {
  return [
    '[test-gate] >>> ctm-selected',
    `[test-suite] FAILED (${holdMix().length} file(s)):`,
    ...holdMix().map((entry) => `  - ${entry.key}: ${entry.reason}`),
  ].join('\n');
}

// The unit set `never-block-settle.js#buildSettleInputs` hands `decide`: `unitsFromFailure` builds them
// (so a case-less reason really does produce `cases: []`), then the two fields the attribution does not
// own — `reason` ((c)'s evidence hint) and `loadAttributed` ((a)) — are attached off the same
// identities, exactly as that function decorates them.
function decorateUnits(identities) {
  const { units } = failureAttribution.unitsFromFailure(identities, '');
  const byFile = new Map(identities.map((entry) => [entry.key, entry]));
  return units.map((unit) => {
    const source = byFile.get(unit.file);
    return source ? { ...unit, reason: source.reason, loadAttributed: Boolean(source.loadAttributed) } : unit;
  });
}

function entryForFile(entries, file) {
  return (Array.isArray(entries) ? entries : []).find((entry) => entry.file === file) || null;
}

describe('a hold_load verify still quarantines its non-load failure', () => {
  test('decide: the non-load file and both load kills all fall to one (file) quarantine', () => {
    withDefaults(() => {
      const units = decorateUnits(holdMix());
      // The premise: every unit is case-less, so `(file)` is the only entry that can name any of them.
      assert.deepStrictEqual(units.map((unit) => unit.cases), [[], [], []], 'all three are whole-file failures');
      assert.deepStrictEqual(
        units.map((unit) => unit.loadAttributed),
        [false, true, true],
        'the lane-policy failure is NOT load-attributed; both program kills are',
      );

      // ONE member in V..tip, and it touched NONE of the three files: `fastRevertTarget`'s candidate is
      // that sole member, and `loadAttributedBacks` withholds the revert because the load kills name paths
      // it did not touch. The red therefore falls through to step 4 — not a revert, and never a hold.
      const decision = never.decide({
        units,
        unattributable: [],
        sawGatePhase: true,
        members: [{ id: 'job-0', jobId: 'job-0', tip: V }],
        pathTouchers: new Map(),
      });

      assert.strictEqual(decision.action, 'quarantine', JSON.stringify(decision));
      assert.notStrictEqual(decision.action, 'revert');
      assert.notStrictEqual(decision.action, 'hold');
      assert.strictEqual(decision.reason, 'untouched');
      assert.deepStrictEqual(decision.members, [], 'no member touched a quarantined path');
      assert.strictEqual(decision.entries.length, 3, JSON.stringify(decision.entries));
      for (const unit of units) assert.strictEqual(entryForFile(decision.entries, unit.file).test, '(file)');
      // The plan entry keeps the run's own REPO-relative spelling — `decide` copies `unit.file` verbatim.
      assert.ok(entryForFile(decision.entries, CASE_LESS_FILE), JSON.stringify(decision.entries));
      // …and the LEDGER row `auto-quarantine.js` writes from it is PROJECT-relative, the spelling the
      // quarantine job's own entry carries.
      assert.strictEqual(autoQuarantine.ledgerFor(CASE_LESS_FILE, { phase: 'ctm-selected' }).file, CASE_LESS_LEDGER);
    });
  });

  test('settle: ONE fix request and ONE quarantine job carry every unit, load flags intact', async () => {
    const world = mkWorld();
    // One member whose tip touched nothing the run named — no pathTouchers for any of the three files.
    const tips = [commitFile(world.repo, `${CTM_DIR}/tests/fence-load-filler.test.js`, 'filler\n', 'member 0')];
    const members = [{
      id: 'job-0',
      jobId: 'job-0',
      tip: tips[0],
      job: { id: 'job-0', kind: 'submit', state: 'landed', title: 'member 0' },
    }];
    let plan = null;
    let quarantineCalls = 0;

    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tips[0], base: world.base, config: { regenerate: [] } },
      logText: holdGateLog(),
      base: world.base,
      members,
      // The identities the run MEASURED itself: no gate log is re-parsed (`sawGatePhase` is then false,
      // which is honest), and the supplied set is non-empty, so step 0's units-less hold is unreachable.
      identities: holdMix(),
      // Triage RAN (`skipped` null) and named the same three reds as new vs V, so step 2 (the fast
      // revert) is LIVE — and step 2 is exactly where the load hold bites.
      diagnosis: { identities: holdMix(), triaged: { skipped: null } },
      jobId: 'verify-main-holdload',
      row: (entry) => entry,
      deps: {
        quarantine: async (call) => {
          quarantineCalls += 1;
          plan = call.decision.entries;
          return { jobId: 'job-quarantine' };
        },
        recordVerdict: () => null,
        findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
        reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
        nowMs: Date.now(),
      },
    });

    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantined');
    assert.strictEqual(result.job, 'job-quarantine');
    assert.strictEqual(quarantineCalls, 1, 'exactly one quarantine job is submitted');

    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    const files = requests[0].units.filter((unit) => unit.kind === 'test').map((unit) => unit.file).sort();
    assert.deepStrictEqual(files, [CASE_LESS_FILE, ...SPIN_FILES].sort(), JSON.stringify(requests[0].units));
    const laneUnit = requests[0].units.find((unit) => unit.file === CASE_LESS_FILE);
    assert.ok(laneUnit, 'the non-load failure is named on the request, in the run’s repo-relative spelling');
    assert.strictEqual(laneUnit.loadAttributed, false, 'the case-less file is NOT load-attributed');
    assert.strictEqual(laneUnit.reason, CASE_LESS_REASON);
    for (const file of SPIN_FILES) {
      assert.strictEqual(requests[0].units.find((unit) => unit.file === file).loadAttributed, true, file);
    }

    // The quarantine plan the executor is handed: one `(file)` entry per case-less file, the case-less
    // one included. A load hold must not suppress it.
    assert.strictEqual(plan.length, 3, JSON.stringify(plan));
    for (const file of [CASE_LESS_FILE, ...SPIN_FILES]) {
      assert.ok(entryForFile(plan, file), `no (file) entry for ${file}: ${JSON.stringify(plan)}`);
      assert.strictEqual(entryForFile(plan, file).test, '(file)');
    }
    // The plan entry is repo-relative (the producer's own output); the LEDGER row built from it is the
    // project-relative `tests/lane-policy-role-pair.test.js` the quarantine job writes.
    const laneEntry = entryForFile(plan, CASE_LESS_FILE);
    assert.strictEqual(laneEntry.file, CASE_LESS_FILE);
    assert.strictEqual(laneEntry.test, '(file)');
    assert.strictEqual(autoQuarantine.ledgerFor(laneEntry.file, { phase: 'ctm-selected' }).file, CASE_LESS_LEDGER);

    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'quarantine');
  });

  test('fence: the same mix still answers hold_load — the hold and the quarantine coexist', () => {
    withDefaults(() => {
      assert.strictEqual(
        fenceDecision.fenceDecision({ verdict: 'FAIL', identities: holdMix(), newIdentities: holdMix(), validated: V }),
        'hold_load',
      );
      // The hold is the LOAD branch specifically: with switch off the same run is a plain hold,
      // never an advance. The fence's door and the ledger's door are two doors.
      withEnv('LAND_LOAD_ATTRIBUTED', '0', () => {
        assert.strictEqual(
          fenceDecision.fenceDecision({ verdict: 'FAIL', identities: holdMix(), newIdentities: holdMix(), validated: V }),
          'hold',
        );
      });
    });
  });
});

// fence-state names the decision word and the deciding job

// Every observation records WHAT decided
// — the decision word and the verify job id — so a reader no longer has to guess which run moved it.
// The FAIL path already passes `holdJobId`; `observeFence` derives `decidedBy` from it so one field
// names the deciding job on both paths.
describe('every observation records decision and decidedBy', () => {
  let world;
  let config;
  let root;

  before(() => {
    world = mkWorld();
    config = loadTargetLandingConfig(world.repo);
    root = landingRoot(world.repo);
  });

  test('a hold records decision:"hold" and decidedBy:"verify-main-…"', () => {
    withFenceOn(() => {
      runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
      const tip = advanceTarget(world, 'hold.txt', 'hold\n', 'main: hold');
      mergeFirst.noteFenceObservation(root, {
        validated: world.base, tip, verdict: 'FAIL', identities: ['k'], advanced: false,
        decision: 'hold', decidedBy: 'verify-main-c0ffee00ffee',
        holdReason: 'publication_unsafe', holdJobId: 'verify-main-c0ffee00ffee', holdIdentities: ['k'],
      });
      const held = readFenceStateFile(root);
      assert.strictEqual(held.decision, 'hold');
      assert.strictEqual(held.decidedBy, 'verify-main-c0ffee00ffee');
      // and `land status` prints it — the V line names the deciding job and its decision.
      const report = mergeFirst.statusReport({ workdir: world.repo, root, config });
      const vLine = report.lines.find((line) => line.startsWith('V '));
      assert.ok(vLine, `expected a V line, got ${JSON.stringify(report.lines)}`);
      assert.ok(vLine.includes('verify-main-c0ffee00ffee'), vLine);
      assert.ok(vLine.includes('→ hold'), vLine);
    });
  });

  test('observeFence derives decidedBy from holdJobId, and an advance_accounted carries the debt', () => {
    withFenceOn(() => {
      runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
      const tip = advanceTarget(world, 'advance.txt', 'advance\n', 'main: advance');
      runOk(world.repo, ['update-ref', 'refs/landing/validated/main', tip]);
      const rows = [{ identity: 'test\u0000\u0000x.test.js', by: 'quarantine', ref: null }];
      const observed = fenceAdvance.observeFence(root, world.repo, 'main', {
        tip, verdict: 'FAIL', identities: ['k'], advanced: true, advancedAt: 1234,
        decision: 'advance_accounted', accounted: rows, holdJobId: 'verify-main-cafe',
      });
      assert.strictEqual(observed.decidedBy, 'verify-main-cafe', 'derived from the holdJobId already passed');
      assert.strictEqual(observed.decision, 'advance_accounted');
      assert.deepStrictEqual(observed.accounted, rows);
      const onDisk = readFenceStateFile(root);
      assert.strictEqual(onDisk.decidedBy, 'verify-main-cafe');
      assert.strictEqual(onDisk.decision, 'advance_accounted');
    });
  });
});
