'use strict';
// @test-inputs: ../lib/landing/fence-decision.js ../lib/landing/fence-debt.js ../lib/landing/quarantine-identity.js
// The fence decision's introduced branch is now the ACCOUNTED-RED rule. A non-empty classified-new set advances
// (`advance_accounted`) iff EVERY introduced identity is accounted — covered by an active quarantine row
// (at the verified tip OR at main's current head), named by an OPEN main-red record (WITHOUT the
// at-or-before-V bound), or named by an OPEN fix-request — AND the OWNED (non-quarantine) accounted
// count is within `LAND_FENCE_ACCOUNTED_MAX`. One unaccounted identity holds the whole run.
//
//   * `advance_accounted` iff every introduced identity is accounted and owned <= cap.
//   * the basic hold rule is not weakened: the four hold shapes (no V, empty identities, uncovered
//     phase, unknown red) still HOLD — each is asserted by name.
//   * the cap counts OWNED identities only: quarantine-covered reds are free, debt/fix-request reds
//     are bounded by `LAND_FENCE_ACCOUNTED_MAX`.
//   * no new comparison base: neither module names `newestGatedTip`/`strictChangedBase` — the
//     ledger base is V, never S.
//   * a `null` source ("not measured") covers nothing; it is never read as "no debt".
//   * a triage-BUDGET skip (`triageSkipped`) runs the SAME accounted rule over the run's own failing
//     set — the rule is a lookup, not a triage verdict, so the skip must not gate it (see the last
//     describe block).
//
// Tier: unit, pure. No repository, no gate, no clock, no port — the ONE async case at the end (a review
// fix) touches only an empty scratch directory and a module seam. Flags are read per call, so each case
// sets and restores them here (never at module scope).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads, so
// AGENT_DIR_CANDIDATES carries both the tools spelling and the export spelling.
require('./helpers/legacy-brand-fixture');

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The layout name and the source reader come from the tree's own resolvers, never from a literal: the
// tools -> memda-oss export moves this project to `packages/ctm/` (tools/layout-literal-lint.js).
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { readLogicalSource } = require('./helpers/source-slice');

const { fenceDecision, fenceHoldReason, accountFor, accountedRuleSet, triageBudgetSkipped, hasDepsOnlyFail, FENCE_HOLD_REASONS, FENCE_ACCOUNTED_MAX_DEFAULT, fenceAccountedMax } = require('../lib/landing/fence-decision');
// The two spellings the production call site hands over — the run identity and the ledger
// row's `repoFile`, both repo-relative, normalized to ONE canonical project token per project. Both sides
// come from the SAME normalizer the fence reads, so this test can never drift from the code.
const { normalizeIdentity, ledgerCoveredKeys, readFenceCoverage } = require('../lib/landing/quarantine-identity');
const { AGENT_DIR_CANDIDATES, CTM_DIR_CANDIDATES } = require('@memda/shared/repo-root');

// The CTM project directory (`packages/ctm`, from the layout table tools/lib-repo-layout.js#projectDirs).
// Every sample identity key below is built from it.
const CTM_DIR = projectDirs().ctm;

const V = 'a'.repeat(40);
// The one advance word the introduced branch returns — every classified-new red is owned.
const ADVANCE = 'advance_accounted';

// Every switch is read from the environment on every call, so each case sets and restores it here
// — never at module scope. `null` means "unset", i.e. the source default.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// The three switches this decision reads, pinned to their source defaults.
function withDefaults(fn) {
  return withEnv('LAND_NO_NEW_FAILURES', null, () => withEnv('LAND_LOAD_ATTRIBUTED', null, () => withEnv('LAND_FENCE_ACCOUNTED_MAX', null, fn)));
}

function identity(key, overrides = {}) {
  return { kind: 'test', phase: '', key, ...overrides };
}

// A phase identity as `identityKey` spells it (`kind\0phase\0key`, failure-identity.js) — one of the
// two shapes an identity reaches this module in.
const phaseKey = (phase) => `phase\u0000${phase}\u0000${phase}`;

// A `publishedDebt` map from identity OBJECTS: keyed the way the ledger keys a record (`record.file`).
function debtMap(identities) {
  return new Map(identities.map((id) => [`${id.kind}\u0000${id.phase || ''}\u0000${id.key}`, { base: V, firstSeen: 'x' }]));
}

// One FAIL that reached the decision with a real base classification.
function failCase(overrides = {}) {
  const id = identity(`${CTM_DIR}/tests/other.test.js`);
  return {
    verdict: 'FAIL',
    validated: V,
    identities: [id],
    newIdentities: [id],
    ...overrides,
  };
}

describe('fenceDecision: PASS / non-FAIL / flag-off (unchanged rows)', () => {
  test('PASS advances, with no hold reason', () => {
    withDefaults(() => {
      assert.equal(fenceDecision({ verdict: 'PASS' }), 'advance');
      assert.equal(fenceHoldReason({ verdict: 'PASS' }), null);
    });
  });

  for (const verdict of ['INCONCLUSIVE', 'ERROR', null, undefined]) {
    test(`${String(verdict)} holds as inconclusive`, () => {
      withDefaults(() => {
        assert.equal(fenceDecision({ verdict }), 'hold');
        assert.equal(fenceHoldReason({ verdict }), 'inconclusive');
      });
    });
  }

  test('LAND_NO_NEW_FAILURES=0 holds whatever else is true', () => {
    withEnv('LAND_NO_NEW_FAILURES', '0', () => {
      const id = identity(`${CTM_DIR}/tests/other.test.js`);
      const input = failCase({ publishedDebt: debtMap([id]) });
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'no_new_failures_off');
    });
  });
});

describe('the four basic hold shapes are NOT weakened by the ledger', () => {
  test('no V holds, even when the ledger would cover every red', () => {
    withDefaults(() => {
      const id = identity(`${CTM_DIR}/tests/other.test.js`);
      const input = failCase({ validated: null, publishedDebt: debtMap([id]) });
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'no_validated_base');
    });
  });

  test('empty identities hold (unattributable run)', () => {
    withDefaults(() => {
      const id = identity(`${CTM_DIR}/tests/other.test.js`);
      const input = failCase({ identities: [], newIdentities: null, publishedDebt: debtMap([id]) });
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'unclassified_fail');
    });
  });

  test('an UNCOVERED phase identity holds, and stays ABOVE the new branch', () => {
    withDefaults(() => {
      const phase = { kind: 'phase', phase: 'export-layout', key: 'export-layout' };
      // The ledger even claims this very phase red at V — the hold must win anyway.
      const input = { verdict: 'FAIL', validated: V, identities: [phase], newIdentities: [phase], publishedDebt: debtMap([phase]) };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'unclassified_fail');
      // The same phase COVERED by a test identity in that phase is attributable: the ledger may then
      // advance it, which is the ledger working as designed.
      const covered = {
        verdict: 'FAIL',
        validated: V,
        identities: [phase, identity('tests/x.test.js', { phase: 'export-layout' })],
        newIdentities: [phase],
        publishedDebt: debtMap([phase]),
      };
      assert.equal(fenceDecision(covered), ADVANCE);
      assert.equal(fenceHoldReason(covered), null);
    });
  });

  test('an unknown red holds (not base-red at V, not in the ledger)', () => {
    withDefaults(() => {
      const id = identity(`${CTM_DIR}/tests/other.test.js`);
      const input = failCase({ publishedDebt: new Map() });
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
    });
  });

  test('a load-attributed red holds as hold_load, never as a ledger advance', () => {
    withDefaults(() => {
      const id = identity(`${CTM_DIR}/tests/other.test.js`, { loadAttributed: true });
      const input = failCase({ identities: [id], newIdentities: [id], publishedDebt: debtMap([id]) });
      assert.equal(fenceDecision(input), 'hold_load');
      assert.equal(fenceHoldReason(input), 'load_attributed');
    });
  });
});

// ================================================================================================
// A deps-only FAIL is ENVIRONMENT, held as `deps_env`
// ================================================================================================
// The gate's `deps` phase (`tools/test-gate.sh`, `tools/deps-doctor.js`) runs BEFORE any test and
// FAILs (exit 76) on a train tree whose borrowed install disagrees with the tree's own manifest.
// Nothing about the code was measured, so the fence must not call it `unclassified_fail` (which reads
// as "a red nobody could attribute") and must never advance V. The identity is exactly
// `phase\0deps\0deps`.
describe('a deps-only FAIL holds as deps_env and never advances', () => {
  test('a run whose ONLY identity is the deps phase holds with the NAMED reason', () => {
    withDefaults(() => {
      const input = { verdict: 'FAIL', validated: V, identities: [phaseKey('deps')], newIdentities: [] };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'deps_env');
      assert.notEqual(fenceHoldReason(input), 'unclassified_fail');
    });
  });

  test('a deps phase identity beside any OTHER failed phase is not deps-only (ordinary hold)', () => {
    withDefaults(() => {
      const input = { verdict: 'FAIL', validated: V, identities: [phaseKey('deps'), phaseKey('export-layout')], newIdentities: [] };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'unclassified_fail');
    });
  });

  test('a CODE red carrying phase `deps` is never waved through as environment', () => {
    withDefaults(() => {
      // A test identity carries a phase too; hasDepsOnlyFail requires PHASE identities, so a real red
      // in the deps phase keeps the ordinary classification.
      const red = identity(`${CTM_DIR}/tests/deps.test.js`, { phase: 'deps' });
      const input = { verdict: 'FAIL', validated: V, identities: [phaseKey('deps'), red], newIdentities: [red] };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
    });
  });

  test('hasDepsOnlyFail: false on empty/mixed/non-phase, true only on an all-phase deps run', () => {
    assert.equal(hasDepsOnlyFail([]), false);
    assert.equal(hasDepsOnlyFail(null), false);
    assert.equal(hasDepsOnlyFail([{ kind: 'test', phase: 'deps', key: 'x' }]), false);
    assert.equal(hasDepsOnlyFail([{ kind: 'phase', phase: 'deps', key: 'deps' }]), true);
    assert.equal(hasDepsOnlyFail([phaseKey('deps'), phaseKey('deps')]), true);
    assert.equal(hasDepsOnlyFail([phaseKey('deps'), phaseKey('ctm-unit')]), false);
  });
});

describe('the accounted advance word', () => {
  test('every introduced identity covered at V advances', () => {
    withDefaults(() => {
      const a = identity(`${CTM_DIR}/tests/a.test.js`);
      const b = identity(`${CTM_DIR}/tests/b.test.js`);
      const input = { verdict: 'FAIL', validated: V, identities: [a, b], newIdentities: [a, b], publishedDebt: debtMap([a, b]) };
      assert.equal(fenceDecision(input), ADVANCE);
      assert.equal(fenceHoldReason(input), null);
    });
  });

  test('one uncovered introduced identity holds the whole run', () => {
    withDefaults(() => {
      const a = identity(`${CTM_DIR}/tests/a.test.js`);
      const b = identity(`${CTM_DIR}/tests/b.test.js`);
      const input = { verdict: 'FAIL', validated: V, identities: [a, b], newIdentities: [a, b], publishedDebt: debtMap([a]) };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
    });
  });

  test('an EMPTY introduced array still advances as advance_no_new (unchanged)', () => {
    withDefaults(() => {
      const a = identity(`${CTM_DIR}/tests/a.test.js`);
      const input = { verdict: 'FAIL', validated: V, identities: [a], newIdentities: [], publishedDebt: new Map() };
      assert.equal(fenceDecision(input), 'advance_no_new');
      assert.equal(fenceHoldReason(input), null);
    });
  });

  test('introduced identity KEYS (the ledger\'s own spelling) are read too', () => {
    withDefaults(() => {
      const key = 'lint\u0000ctm-lint\u0000node bin/some-lint.js';
      const input = {
        verdict: 'FAIL',
        validated: V,
        identities: [key],
        newIdentities: [key],
        publishedDebt: new Map([[key, { base: V }]]),
      };
      assert.equal(fenceDecision(input), ADVANCE);
      assert.equal(fenceHoldReason(input), null);
    });
  });

  test('publishedDebt=null ("not measured") HOLDS — never "no debt"', () => {
    withDefaults(() => {
      const id = identity(`${CTM_DIR}/tests/other.test.js`);
      const input = failCase({ publishedDebt: null });
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
      // The same run with an EMPTY map also holds (nothing is covered), so `null` can never be the
      // weaker input.
      assert.equal(fenceDecision(failCase({ publishedDebt: new Map() })), 'hold');
    });
  });

  // The exhaustive walk: an INDEPENDENT restatement of the iff rule, never a call back into the module.
  test('exhaustive: advance_accounted iff every introduced identity is covered', () => {
    withDefaults(() => {
      const ids = [identity('a.test.js'), identity('b.test.js'), identity('c.test.js')];
      const subsets = [];
      for (let mask = 0; mask < (1 << ids.length); mask += 1) {
        subsets.push(ids.filter((_, index) => (mask >> index) & 1));
      }
      let advances = 0;
      for (const identityList of subsets) {
        if (!identityList.length) continue;
        for (const debtSubset of subsets) {
          const input = {
            verdict: 'FAIL',
            validated: V,
            identities: identityList,
            newIdentities: identityList,
            publishedDebt: debtMap(debtSubset),
          };
          const covered = identityList.filter((id) => new Set(debtSubset.map((d) => d.key)).has(id.key));
          const expected = covered.length === identityList.length ? ADVANCE : 'hold';
          assert.equal(fenceDecision(input), expected, `identities=${identityList.length} debt=${debtSubset.length}`);
          if (expected === ADVANCE) {
            advances += 1;
            assert.equal(fenceHoldReason(input), null);
          } else {
            assert.equal(fenceHoldReason(input), 'new_failure');
          }
        }
      }
      assert.ok(advances > 0, 'the deterministic sweep must contain at least one new advance');
    });
  });
});

describe('the accounted cap (OWNED identities only)', () => {
  const many = (n) => Array.from({ length: n }, (_, index) => identity(`tests/f${index}.test.js`));

  test(`${FENCE_ACCOUNTED_MAX_DEFAULT} owned identities still advance; one more holds`, () => {
    withDefaults(() => {
      assert.equal(fenceDecision(failCase({ identities: many(FENCE_ACCOUNTED_MAX_DEFAULT), newIdentities: many(FENCE_ACCOUNTED_MAX_DEFAULT), publishedDebt: debtMap(many(FENCE_ACCOUNTED_MAX_DEFAULT)) })), ADVANCE);
      const over = failCase({ identities: many(FENCE_ACCOUNTED_MAX_DEFAULT + 1), newIdentities: many(FENCE_ACCOUNTED_MAX_DEFAULT + 1), publishedDebt: debtMap(many(FENCE_ACCOUNTED_MAX_DEFAULT + 1)) });
      assert.equal(fenceDecision(over), 'hold');
      assert.equal(fenceHoldReason(over), 'accounted_over_cap');
    });
  });

  test('LAND_FENCE_ACCOUNTED_MAX is honored per call', () => {
    withEnv('LAND_FENCE_ACCOUNTED_MAX', '3', () => {
      assert.equal(fenceAccountedMax(), 3);
      assert.equal(fenceDecision(failCase({ identities: many(3), newIdentities: many(3), publishedDebt: debtMap(many(3)) })), ADVANCE);
      const over = failCase({ identities: many(4), newIdentities: many(4), publishedDebt: debtMap(many(4)) });
      assert.equal(fenceDecision(over), 'hold');
      assert.equal(fenceHoldReason(over), 'accounted_over_cap');
    });
  });

  test('LAND_FENCE_ACCOUNTED_MAX=0 means NO owned advance at all (the maximum stays strict)', () => {
    withEnv('LAND_FENCE_ACCOUNTED_MAX', '0', () => {
      const one = failCase({ identities: many(1), newIdentities: many(1), publishedDebt: debtMap(many(1)) });
      assert.equal(fenceAccountedMax(), 0);
      assert.equal(fenceDecision(one), 'hold');
      assert.equal(fenceHoldReason(one), 'accounted_over_cap');
      // An empty classification is not governed by the cap: `advance_no_new` is unchanged.
      assert.equal(fenceDecision(failCase({ newIdentities: [], publishedDebt: new Map() })), 'advance_no_new');
    });
  });

  test('QUARANTINE-covered reds are FREE — they never count toward the cap', () => {
    withEnv('LAND_FENCE_ACCOUNTED_MAX', '1', () => {
      const quarantined = many(5);
      const covered = new Set(quarantined.map((id) => normalizeIdentity(id)));
      const input = failCase({ identities: quarantined, newIdentities: quarantined, ledgerCovered: covered, publishedDebt: null });
      // Five quarantine-covered reds, owned = 0 -> advances despite the cap of 1.
      assert.equal(fenceDecision(input), ADVANCE);
      assert.equal(fenceHoldReason(input), null);
      assert.equal(accountFor(quarantined, { ledgerCovered: covered }).owned, 0);
    });
  });
});

describe('the hold vocabulary, and no new comparison base', () => {
  test('FENCE_HOLD_REASONS gains accounted_over_cap and stays frozen, keeping the frozen published_debt_over_cap row', () => {
    assert.ok(FENCE_HOLD_REASONS.includes('accounted_over_cap'));
    // The older published-debt row stays in the list (an old fence-state.json row still parses) even though
    // no branch returns it any more.
    assert.ok(FENCE_HOLD_REASONS.includes('published_debt_over_cap'));
    assert.ok(Object.isFrozen(FENCE_HOLD_REASONS));
    const expected = ['inconclusive', 'no_new_failures_off', 'no_validated_base', 'unclassified_fail', 'deps_env', 'new_failure', 'load_attributed', 'published_debt_over_cap', 'accounted_over_cap', 'publication_unsafe'];
    assert.deepEqual([...FENCE_HOLD_REASONS].sort(), [...expected].sort());
  });

  test('the decision and the ledger reader never name the newest gated tip', () => {
    // readLogicalSource (tests/helpers/source-slice.js): the ONE reader a rewritten test calls instead
    // of a raw fs.readFileSync on a source path. Both modules are unsplit today, so this reads the same
    // bytes -- and if either is ever split, the manifest files are concatenated rather than skipped,
    // which a raw read of the entry would silently do (the entry keeps no statements after a split).
    for (const file of ['fence-decision.js', 'fence-debt.js']) {
      const source = readLogicalSource(`${CTM_DIR}/lib/landing/${file}`);
      assert.ok(!/newestGatedTip|strictChangedBase/.test(source), `${file} must not introduce a second comparison base`);
    }
  });
});

// ================================================================================================
// A WORKSPACE identity is held on its merits, never as `unclassified_fail`
// ================================================================================================
// A workspace repo's verifier log (no `[test-gate] >>> <phase>`) now mints identities:
// `{kind:'test'}` per failing file, and `{kind:'workspace'}` for a workspace that crashed before it ran
// a single test (lib/landing/workspace-test-identity.js). Before this such a run yielded ZERO
// identities, so the fence could only answer `unclassified_fail` for the whole run — the two hold
// shapes below are the difference.
describe('workspace identities are classified reds', () => {
  test('a NEW workspace identity holds as new_failure — never unclassified_fail', () => {
    withDefaults(() => {
      const ws = identity('plugins/alpha', { kind: 'workspace' });
      const input = { verdict: 'FAIL', validated: V, identities: [ws], newIdentities: [ws] };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
      assert.notEqual(fenceHoldReason(input), 'unclassified_fail');
    });
  });

  test('a run mixing workspace and test identities holds while any of them is new', () => {
    withDefaults(() => {
      const ws = identity('plugins/alpha', { kind: 'workspace' });
      const file = identity(`${CTM_DIR}/tests/link-watch.test.js`);
      const input = { verdict: 'FAIL', validated: V, identities: [ws, file], newIdentities: [ws, file] };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
      assert.notEqual(fenceHoldReason(input), 'unclassified_fail');
    });
  });

  test('a workspace identity the open ledger covers advances like any other published red', () => {
    withDefaults(() => {
      const ws = identity('plugins/alpha', { kind: 'workspace' });
      const input = { verdict: 'FAIL', validated: V, identities: [ws], newIdentities: [ws], publishedDebt: debtMap([ws]) };
      assert.equal(fenceDecision(input), ADVANCE);
      assert.equal(fenceHoldReason(input), null);
    });
  });
});

// ================================================================================================
// V moves past reds the ACTIVE quarantine ledger already holds
// ================================================================================================
// A run can hold on `new_failure` while every red was already a row of
// `packages/agent/tests/quarantine.json`: it spells a file with one project
// spelling (`<old agent dir>/plugins/example/tests/x.test.js`) and the row's `repoFile` with another
// (`packages/agent/plugins/…`), so a plain compare misses. `fenceDecision` reads `ledgerCovered`, a
// `Set` of PROJECT-QUALIFIED identities (both spellings of a project collapse to one token; two different
// projects never do), and advances when EVERY classified-new identity is covered by it (the same
// ALL, never some, rule the published-debt branch already follows).
describe('ledger-covered identities advance, an uncovered one still holds', () => {
  // Four ledger-row paths, spelled the LEDGER's way (project-relative) — the row shape
  // `auto-quarantine.js#ledgerFor` writes into `packages/agent/tests/quarantine.json`.
  const RELAY_ROWS = [
    'plugins/example/tests/example-client-alias.test.js',
    'plugins/example/tests/example-client-ingress-wait.test.js',
    'plugins/example/tests/example-client-run-survives-drop.test.js',
    'plugins/example/tests/example-closed-stream-late-frames.test.js',
  ];
  // A row as `readActiveQuarantineEntries` emits it: `repoFile` is the REPO-RELATIVE path
  // `quarantine-reconcile.js#rowFor` joins from the ledger's own project directory — here the AGENT dir,
  // spelled from the resolver's own candidate list (never a literal, tools/layout-literal-lint.js).
  const agentRow = (file) => ({ repoFile: `${AGENT_DIR_CANDIDATES[0]}/${file}`, file, test: '(file)', mapped: true });
  const covered = () => ledgerCoveredKeys(RELAY_ROWS.map(agentRow));

  test('a FAIL whose 4 identities carry the project-directory prefix advances (advance_accounted)', () => {
    withDefaults(() => {
      // Both spellings the run can use, straight from the resolver's own candidate list (never a literal,
      // tools/layout-literal-lint.js): the old agent dir in the tools tree, `packages/agent/…` in the export.
      const runIdentities = RELAY_ROWS.map((file, i) => identity(`${AGENT_DIR_CANDIDATES[i % AGENT_DIR_CANDIDATES.length]}/${file}`));
      const input = { verdict: 'FAIL', validated: V, identities: runIdentities, newIdentities: runIdentities, ledgerCovered: covered() };
      assert.equal(fenceDecision(input), ADVANCE);
      assert.equal(fenceHoldReason(input), null);
    });
  });

  test('one identity the ledger does NOT cover holds, exactly as before', () => {
    withDefaults(() => {
      const files = [...RELAY_ROWS.slice(0, 3), 'plugins/example/tests/example-uncovered.test.js'];
      const runIdentities = files.map((file) => identity(`${AGENT_DIR_CANDIDATES[0]}/${file}`));
      const input = { verdict: 'FAIL', validated: V, identities: runIdentities, newIdentities: runIdentities, ledgerCovered: covered() };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
    });
  });

  test('an ABSENT or empty ledgerCovered covers nothing (an unread ledger can never advance)', () => {
    withDefaults(() => {
      const runIdentities = [identity(`${AGENT_DIR_CANDIDATES[0]}/plugins/example/tests/example-client-alias.test.js`)];
      for (const ledgerCovered of [undefined, null, new Set()]) {
        const input = { verdict: 'FAIL', validated: V, identities: runIdentities, newIdentities: runIdentities, ledgerCovered };
        assert.equal(fenceDecision(input), 'hold', `ledgerCovered=${String(ledgerCovered)}`);
        assert.equal(fenceHoldReason(input), 'new_failure', `ledgerCovered=${String(ledgerCovered)}`);
      }
    });
  });

  test('a `file::case` identity normalizes on its FILE, so a whole-file row covers it', () => {
    withDefaults(() => {
      const file = 'plugins/example/tests/example-client-alias.test.js';
      const runIdentities = [identity(`${AGENT_DIR_CANDIDATES[1]}/${file}::the alias case`)];
      const input = { verdict: 'FAIL', validated: V, identities: runIdentities, newIdentities: runIdentities, ledgerCovered: covered() };
      assert.equal(fenceDecision(input), ADVANCE);
      assert.equal(fenceHoldReason(input), null);
    });
  });

  test('the ledger-covered branch is tried FIRST: a debt-covered run still advances as advance_accounted', () => {
    withDefaults(() => {
      const runIdentities = [identity(`${CTM_DIR_CANDIDATES[1]}/tests/other.test.js`)];
      const input = { verdict: 'FAIL', validated: V, identities: runIdentities, newIdentities: runIdentities, publishedDebt: debtMap(runIdentities), ledgerCovered: new Set() };
      assert.equal(fenceDecision(input), ADVANCE);
      assert.equal(fenceHoldReason(input), null);
    });
  });

  test('normalizeIdentity is project-qualified: both spellings of one project agree, a bare path stays, and it is idempotent', () => {
    const file = 'plugins/example/tests/example-client-alias.test.js';
    const canonical = normalizeIdentity(identity(`${AGENT_DIR_CANDIDATES[0]}/${file}`));
    // The gate phase is dropped; re-normalizing a canonical key is a no-op (idempotent).
    assert.equal(normalizeIdentity(identity(`${AGENT_DIR_CANDIDATES[0]}/${file}`, { phase: 'ctm-changed' })), canonical);
    assert.equal(normalizeIdentity(canonical), canonical);
    // Both spellings of the SAME project collapse to one key...
    assert.equal(normalizeIdentity(identity(`${AGENT_DIR_CANDIDATES[1]}/${file}`)), canonical);
    // ...but a path with NO project prefix is compared as written (a root ledger matches only a root path).
    assert.equal(normalizeIdentity(identity(file)), `test\u0000\u0000${file}`);
  });

  // The comparison is PROJECT-QUALIFIED, so a row of one project can never
  // cover a red of another: stripping the project would make an
  // agent-ledger row `tests/foo.test.js` cover a CTM red `packages/ctm/tests/foo.test.js` — a DIFFERENT
  // file — and advance the fence on a red nobody quarantined.
  test('an AGENT row never covers a CTM red of the same basename — hold', () => {
    withDefaults(() => {
      const coveredByAgent = ledgerCoveredKeys([{ repoFile: `${AGENT_DIR_CANDIDATES[0]}/tests/foo.test.js`, file: 'tests/foo.test.js', test: '(file)', mapped: true }]);
      for (const ctmSpelling of CTM_DIR_CANDIDATES) {
        const runIdentities = [identity(`${ctmSpelling}/tests/foo.test.js`)];
        const input = { verdict: 'FAIL', validated: V, identities: runIdentities, newIdentities: runIdentities, ledgerCovered: coveredByAgent };
        assert.equal(fenceDecision(input), 'hold', `run=${ctmSpelling}`);
        assert.equal(fenceHoldReason(input), 'new_failure', `run=${ctmSpelling}`);
      }
    });
  });

  test('a CTM row covers the SAME project red whichever spelling each side uses — advance', () => {
    withDefaults(() => {
      const coveredByCtm = ledgerCoveredKeys([{ repoFile: `${CTM_DIR_CANDIDATES[0]}/tests/foo.test.js`, file: 'tests/foo.test.js', test: '(file)', mapped: true }]);
      for (const ctmSpelling of CTM_DIR_CANDIDATES) {
        const runIdentities = [identity(`${ctmSpelling}/tests/foo.test.js`)];
        const input = { verdict: 'FAIL', validated: V, identities: runIdentities, newIdentities: runIdentities, ledgerCovered: coveredByCtm };
        assert.equal(fenceDecision(input), ADVANCE, `run=${ctmSpelling}`);
        assert.equal(fenceHoldReason(input), null, `run=${ctmSpelling}`);
      }
    });
  });

  test('a root-relative row covers only a root-relative red, and a prefix-less row covers nothing', () => {
    withDefaults(() => {
      // A root-ledger row (`repoFile` has no project prefix) matches a bare run identity...
      const rootCovered = ledgerCoveredKeys([{ repoFile: 'tests/root.test.js', file: 'tests/root.test.js', test: '(file)', mapped: true }]);
      const bare = [identity('tests/root.test.js')];
      assert.equal(fenceDecision({ verdict: 'FAIL', validated: V, identities: bare, newIdentities: bare, ledgerCovered: rootCovered }), ADVANCE);
      // ...but NOT a project red of the same basename.
      const ctmPrefixed = [identity(`${CTM_DIR_CANDIDATES[1]}/tests/root.test.js`)];
      assert.equal(fenceDecision({ verdict: 'FAIL', validated: V, identities: ctmPrefixed, newIdentities: ctmPrefixed, ledgerCovered: rootCovered }), 'hold');
      // Rows with no `repoFile`, or mapped:false, cover nothing (a junk row never advances the fence).
      assert.equal(ledgerCoveredKeys([{ file: 'tests/foo.test.js' }, { repoFile: `${AGENT_DIR_CANDIDATES[0]}/x.test.js`, mapped: false }, null, {}]).size, 0);
    });
  });
});

// ================================================================================================
// The three NEW coverage sources and the OWNED cap
// ================================================================================================
// Beyond the tip quarantine ledger (`ledgerCovered`), `accountFor` reads three more sources: the
// quarantine ledger of MAIN's CURRENT head (`headLedgerCovered` — a red a landing has not yet
// carried to the tip still counts), the OPEN main-red debt WITHOUT the at-or-before-V bound (`openDebt`),
// and the OPEN fix-requests (`openFixRequests`). `owned` is the accounted count NOT covered
// by quarantine — only it is bounded by `LAND_FENCE_ACCOUNTED_MAX`.
describe('the accounted sources, their preference order and the owned cap', () => {
  test('a head-ledger-covered red advances, and covers reds the tip ledger does not', () => {
    withDefaults(() => {
      const a = identity(`${CTM_DIR}/tests/a.test.js`);
      const b = identity(`${CTM_DIR}/tests/b.test.js`);
      // `a` is covered at the TIP, `b` only at main's CURRENT head — the run still advances.
      const input = failCase({ identities: [a, b], newIdentities: [a, b], ledgerCovered: new Set([normalizeIdentity(a)]), headLedgerCovered: new Set([normalizeIdentity(b)]) });
      assert.equal(fenceDecision(input), ADVANCE);
      assert.equal(fenceHoldReason(input), null);
      // And `accountFor` classifies it as quarantine provenance (so it is FREE under the cap).
      const { accounted, owned } = accountFor([b], { headLedgerCovered: new Set([normalizeIdentity(b)]) });
      assert.deepEqual(accounted.map((row) => row.by), ['quarantine']);
      assert.equal(owned, 0);
    });
  });

  test('a red covered by NEITHER head nor tip holds as new_failure', () => {
    withDefaults(() => {
      const a = identity(`${CTM_DIR}/tests/a.test.js`);
      const b = identity(`${CTM_DIR}/tests/b.test.js`);
      const input = failCase({ identities: [a, b], newIdentities: [a, b], ledgerCovered: new Set([normalizeIdentity(a)]), headLedgerCovered: new Set([normalizeIdentity(a)]) });
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
    });
  });

  test('an OPEN main-red record names the red in EITHER spelling — object key or normalized key', () => {
    withDefaults(() => {
      const id = identity(`${CTM_DIR}/tests/a.test.js`, { phase: 'ctm-changed' });
      // (a) the run's own `kind\0phase\0key` spelling (identityKeyOf) ...
      const byIdentityKey = failCase({ identities: [id], newIdentities: [id], publishedDebt: new Map([[`test\u0000ctm-changed\u0000${CTM_DIR}/tests/a.test.js`, { base: V }]]) });
      assert.equal(fenceDecision(byIdentityKey), ADVANCE);
      // ... and (b) the phase-less `test\0\0<file>` spelling the main-red writer mints (normalizeIdentity).
      const byNormalized = failCase({ identities: [id], newIdentities: [id], publishedDebt: new Map([[normalizeIdentity(id), { base: V }]]) });
      assert.equal(fenceDecision(byNormalized), ADVANCE);
      assert.equal(fenceHoldReason(byNormalized), null);
    });
  });

  test('an OPEN fix-request covers its unit identities; a CLOSED one covers nothing', () => {
    withDefaults(() => {
      const id = identity(`${CTM_DIR}/tests/a.test.js`);
      const open = new Map([[normalizeIdentity(id), 'fr-1']]);
      const input = failCase({ identities: [id], newIdentities: [id], openFixRequests: open });
      assert.equal(fenceDecision(input), ADVANCE);
      assert.equal(fenceHoldReason(input), null);
      // A `null` fix-request source (not read) and an empty map both cover nothing.
      for (const openFixRequests of [null, new Map()]) {
        assert.equal(fenceDecision(failCase({ identities: [id], newIdentities: [id], openFixRequests })), 'hold');
      }
    });
  });

  test('preference is quarantine, then debt, then fix_request', () => {
    withDefaults(() => {
      const id = identity(`${CTM_DIR}/tests/a.test.js`);
      const key = normalizeIdentity(id);
      const { accounted } = accountFor([id], {
        ledgerCovered: new Set([key]),
        headLedgerCovered: new Set([key]),
        openDebt: new Map([[key, { base: V }]]),
        openFixRequests: new Map([[key, 'fr-1']]),
      });
      assert.deepEqual(accounted, [{ identity: `${id.kind}\u0000${id.phase}\u0000${id.key}`, by: 'quarantine', ref: key }]);
      // Without the quarantine source, debt wins ...
      assert.deepEqual(accountFor([id], { openDebt: new Map([[key, { base: V }]]), openFixRequests: new Map([[key, 'fr-1']]) }).accounted.map((r) => r.by), ['debt']);
      // ... and only then fix_request.
      assert.deepEqual(accountFor([id], { openFixRequests: new Map([[key, 'fr-1']]) }).accounted.map((r) => r.by), ['fix_request']);
    });
  });

  test('a null or absent source covers NOTHING (an unread source never advances)', () => {
    withDefaults(() => {
      const id = identity(`${CTM_DIR}/tests/a.test.js`);
      const input = failCase({ identities: [id], newIdentities: [id], publishedDebt: null, ledgerCovered: null, headLedgerCovered: null, openFixRequests: null });
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
      const report = accountFor([id], {});
      assert.deepEqual(report.accounted, []);
      assert.deepEqual(report.unaccounted, [`${id.kind}\u0000${id.phase}\u0000${id.key}`]);
      assert.equal(report.owned, 0);
    });
  });
});

// A publication-unsafe (privacy) red ALWAYS holds.
describe('a privacy red holds above every advance branch', () => {
  const lintPrivacy = (file) => `lint\u0000privacy\u0000${file}`;
  const test1 = identity(`${CTM_DIR}/tests/a.test.js`);

  test('privacy phase + privacy lint + a test, nothing new -> hold / publication_unsafe', () => {
    withDefaults(() => {
      const input = { verdict: 'FAIL', validated: V, identities: [phaseKey('privacy'), lintPrivacy('docs/x.png'), test1], newIdentities: [] };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'publication_unsafe');
    });
  });

  test('every test red debt- AND quarantine-covered still holds on privacy', () => {
    withDefaults(() => {
      const input = {
        verdict: 'FAIL', validated: V, identities: [phaseKey('privacy'), lintPrivacy('docs/x.png'), test1], newIdentities: [test1],
        publishedDebt: debtMap([test1]), ledgerCovered: new Set([normalizeIdentity(test1)]),
      };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'publication_unsafe');
      // A privacy LINT identity alone (object shape) is enough.
      const lintOnly = { ...input, identities: [{ kind: 'lint', phase: 'privacy', key: 'docs/x.png' }, test1] };
      assert.equal(fenceHoldReason(lintOnly), 'publication_unsafe');
    });
  });

  test('the privacy-red replay holds instead of advance_no_new', () => {
    withDefaults(() => {
      const red = `test\u0000ctm-changed\u0000${CTM_DIR}/tests-integration/program-event-storm.test.js`;
      const identities = [red, phaseKey('privacy'),
        lintPrivacy(`${CTM_DIR}/tests/desktop-pairing-stale-coordinator.test.js`),
        lintPrivacy(`${CTM_DIR}/tests/machine-alias-receive-lineage.test.js`),
        lintPrivacy(`${CTM_DIR}/lib/plugin-parity/expected.js`),
        lintPrivacy(`${CTM_DIR}/lib/plugin-parity/report.js`),
        lintPrivacy(`${CTM_DIR}/tests/lane-denials.test.js`),
        lintPrivacy(`${CTM_DIR}/tests/machine-registry-lan-repin.test.js`)];
      const newIdentities = [identity(`${CTM_DIR}/tests-integration/program-event-storm.test.js`)];
      const ledgerCovered = new Set([normalizeIdentity(newIdentities[0])]);
      const input = { verdict: 'FAIL', validated: V, identities, newIdentities, ledgerCovered };
      // Without the privacy identities this exact run advances — the shape such a run takes.
      assert.equal(fenceDecision({ ...input, identities: [red] }), ADVANCE);
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'publication_unsafe');
    });
  });

  test('a PASS still advances; a non-privacy phase/lint is unaffected', () => {
    withDefaults(() => {
      assert.equal(fenceDecision({ verdict: 'PASS', validated: V }), 'advance');
      const lint = { kind: 'lint', phase: 'ctm-lint', key: 'node x.js' };
      const input = { verdict: 'FAIL', validated: V, identities: [lint], newIdentities: [] };
      assert.equal(fenceDecision(input), 'advance_no_new');
      assert.equal(fenceHoldReason(input), null);
    });
  });
});

// ================================================================================================
// `readDebtSafe` is ASYNC, so a REJECTED `readOpenDebt` is caught, never thrown
// ================================================================================================
// `readFenceCoverage` runs its three sources through ONE `Promise.all` inside the verifier tick, so a
// reader that REJECTS has to be handled. A `try`/`catch` around a returned promise (the shape this fixes)
// never sees the rejection — it escapes the `Promise.all` and throws into the tick. The seam is the
// module object itself (the same monkey-patch seam the sibling landing suites use for `train.rerunOnBase`);
// nothing here opens a repository, a gate, a port or a clock.
describe('a REJECTED open-debt read never escapes readFenceCoverage', () => {
  test('a rejecting readOpenDebt resolves as publishedDebt null, and the other sources still answer', async () => {
    const fenceDebt = require('../lib/landing/fence-debt');
    const real = fenceDebt.readOpenDebt;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fence-coverage-'));
    fenceDebt.readOpenDebt = async () => { throw new Error('ledger exploded'); };
    try {
      const coverage = await readFenceCoverage({ ctx: { root, cwd: '' }, workdir: '', due: { target: 'main' } });
      assert.strictEqual(coverage.publishedDebt, null, 'a rejected read covers nothing — and the promise still resolves');
      assert.ok(coverage.ledgerCovered instanceof Set, 'the tip ledger still answers');
      assert.ok(coverage.headLedgerCovered instanceof Set, 'and so does the head ledger');
    } finally {
      fenceDebt.readOpenDebt = real;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// ================================================================================================
// An unavailable failure classification must not gate the accounted rule
// ================================================================================================
// When the caller cannot classify the failing files — it passes a `null` classified set — the
// accounted rule still runs over the run's OWN failing set (`identities`), at the SAME granularity
// the normal rule uses (test coverage is file-level; main-red debt is exact-key first). The
// accounted rule is a LOOKUP against open fix-requests / active quarantine rows / open main-red
// debt, never against the classification, so a red the queue already owns advances as
// `advance_accounted` rather than being held as `new_failure`. Only an unclassified run sets
// `unresolvedFailing`; every other skip reason keeps the null-classification hold. Fixtures are
// synthetic.
describe('a triage-budget skip runs the accounted rule over the run\'s own failing set', () => {
  test('every failing identity covered by an OPEN fix-request advances as advance_accounted', () => {
    withDefaults(() => {
      const a = identity(`${CTM_DIR}/tests/a.test.js`);
      const b = identity(`${CTM_DIR}/tests/b.test.js`);
      const openFixRequests = new Map([[normalizeIdentity(a), 'fr-1'], [normalizeIdentity(b), 'fr-2']]);
      const input = { verdict: 'FAIL', validated: V, identities: [a, b], newIdentities: null, triageSkipped: true, openFixRequests };
      assert.equal(fenceDecision(input), ADVANCE);
      assert.equal(fenceHoldReason(input), null);
    });
  });

  test('one failing identity nothing covers holds as new_failure', () => {
    withDefaults(() => {
      const a = identity(`${CTM_DIR}/tests/a.test.js`);
      const b = identity(`${CTM_DIR}/tests/b.test.js`);
      const openFixRequests = new Map([[normalizeIdentity(a), 'fr-1']]);
      const input = { verdict: 'FAIL', validated: V, identities: [a, b], newIdentities: null, triageSkipped: true, openFixRequests };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
    });
  });

  test('a covered PHASE identity does not block the advance; an UNCOVERED phase still holds', () => {
    withDefaults(() => {
      // The run's identity set carries a bare phase marker beside its test files. `accountFor` can
      // never cover a phase, and the normal path never passes one — so the skip path drops them too
      // (hasUncoveredPhase already decided the phase's own fate, above this branch).
      const a = identity(`${CTM_DIR}/tests/a.test.js`);
      const rootTest = identity('tests/r.test.js', { phase: 'root-selected' });
      const phase = { kind: 'phase', phase: 'root-selected', key: 'root-selected' };
      const openFixRequests = new Map([[normalizeIdentity(a), 'fr-1'], [normalizeIdentity(rootTest), 'fr-2']]);
      const covered = { verdict: 'FAIL', validated: V, identities: [a, rootTest, phase], newIdentities: null, triageSkipped: true, openFixRequests };
      assert.equal(fenceDecision(covered), ADVANCE);
      assert.equal(fenceHoldReason(covered), null);
      // A phase NOTHING covers keeps its own hold, named as before (unchanged).
      const uncovered = { ...covered, identities: [a, phase], openFixRequests: new Map([[normalizeIdentity(a), 'fr-1']]) };
      assert.equal(fenceDecision(uncovered), 'hold');
      assert.equal(fenceHoldReason(uncovered), 'unclassified_fail');
    });
  });

  test('coverage naming the same FILE but a DIFFERENT case does not cover the failing case', () => {
    withDefaults(() => {
      // `publishedDebt` is the case-SENSITIVE source: it is keyed by the run's own `kind\0phase\0key`,
      // so a `file::caseA` record never covers a `file::caseB` red — the granularity is NOT widened.
      const file = `${CTM_DIR}/tests/case.test.js`;
      const input = { verdict: 'FAIL', validated: V, identities: [identity(`${file}::caseB`)], newIdentities: null, triageSkipped: true, publishedDebt: new Map([[`test\u0000\u0000${file}::caseA`, { base: V }]]) };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
      // The file-level record of the SAME file does cover it (the file itself is owned debt).
      const fileLevel = { ...input, publishedDebt: new Map([[`test\u0000\u0000${file}`, { base: V }]]) };
      assert.equal(fenceDecision(fileLevel), ADVANCE);
    });
  });

  test('WITHOUT the skip flag a null classification still holds (unchanged)', () => {
    withDefaults(() => {
      const a = identity(`${CTM_DIR}/tests/a.test.js`);
      const input = { verdict: 'FAIL', validated: V, identities: [a], newIdentities: null, openFixRequests: new Map([[normalizeIdentity(a), 'fr-1']]) };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'new_failure');
      // ... and an explicit `false` is the same as absent.
      assert.equal(fenceDecision({ ...input, triageSkipped: false }), 'hold');
    });
  });

  test('only the BUDGET skip sets the flag; every other skip reason keeps the null-classification hold', () => {
    // `triageBudgetSkipped` reads the `classifiedNewIdentities` return: only its budget-overflow skip
    // also carries `unresolvedFailing`; every other skip reason leaves that list empty.
    assert.equal(triageBudgetSkipped({ triaged: { skipped: '9 failing files > triage.maxFiles 8', unresolvedFailing: ['x'] } }), true);
    for (const triaged of [
      { skipped: 'landing.triage.maxFiles is 0 (the base rerun is off)', unresolvedFailing: [] },
      { skipped: 'gate log unreadable: ENOENT', unresolvedFailing: [] },
      { skipped: 'the gate log named no test file', unresolvedFailing: [] },
      { skipped: 'the base rerun was stopped; a stopped diagnosis is not a verdict', unresolvedFailing: [] },
      { skipped: null, unresolvedFailing: [] },
    ]) {
      assert.equal(triageBudgetSkipped({ triaged }), false, String(triaged.skipped));
    }
    assert.equal(triageBudgetSkipped(null), false);
    assert.equal(triageBudgetSkipped({}), false);
  });

  test('accountedRuleSet: the classified set wins when present; phases are dropped from the skip set', () => {
    const a = identity('a.test.js');
    const phase = { kind: 'phase', phase: 'p', key: 'p' };
    // Normal path: the classified set, verbatim.
    assert.deepEqual(accountedRuleSet({ introduced: [a], identities: [a, phase] }), [a]);
    // Skip path: the run's own set, phase markers dropped.
    assert.deepEqual(accountedRuleSet({ introduced: null, identities: [a, phase], triageSkipped: true }), [a]);
    // A skip whose set is ONLY phases (nothing to account) is `null` — a hold, never an empty advance.
    assert.equal(accountedRuleSet({ introduced: null, identities: [phase], triageSkipped: true }), null);
    // No set at all.
    assert.equal(accountedRuleSet({ introduced: null, identities: null, triageSkipped: true }), null);
  });

  test('a skip over the OWNED cap holds as accounted_over_cap (same cap as the normal path)', () => {
    withEnv('LAND_FENCE_ACCOUNTED_MAX', '1', () => {
      const a = identity(`${CTM_DIR}/tests/a.test.js`);
      const b = identity(`${CTM_DIR}/tests/b.test.js`);
      const openFixRequests = new Map([[normalizeIdentity(a), 'fr-1'], [normalizeIdentity(b), 'fr-2']]);
      const input = { verdict: 'FAIL', validated: V, identities: [a, b], newIdentities: null, triageSkipped: true, openFixRequests };
      assert.equal(fenceDecision(input), 'hold');
      assert.equal(fenceHoldReason(input), 'accounted_over_cap');
    });
  });

  test('a load-attributed red and a privacy red still hold above the skip branch', () => {
    withDefaults(() => {
      const openFixRequests = new Map([[normalizeIdentity(identity(`${CTM_DIR}/tests/a.test.js`)), 'fr-1']]);
      const load = { verdict: 'FAIL', validated: V, identities: [identity(`${CTM_DIR}/tests/a.test.js`, { loadAttributed: true })], newIdentities: null, triageSkipped: true, openFixRequests };
      assert.equal(fenceDecision(load), 'hold_load');
      assert.equal(fenceHoldReason(load), 'load_attributed');
      const privacy = { verdict: 'FAIL', validated: V, identities: [identity(`${CTM_DIR}/tests/a.test.js`), { kind: 'phase', phase: 'privacy', key: 'privacy' }], newIdentities: null, triageSkipped: true, openFixRequests };
      assert.equal(fenceDecision(privacy), 'hold');
      assert.equal(fenceHoldReason(privacy), 'publication_unsafe');
    });
  });
});
