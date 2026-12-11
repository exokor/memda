'use strict';
// The strict base is what a verifier run hands the gate as `--changed-base`.
//
// The rule under test, verbatim: S = `prev` = the `tip` of the NEWEST `{event:'verify'}`
// metrics row FOR THE TARGET whose verdict is PASS or FAIL and whose run actually executed the gate
// (or advanced onto a tree a gate already passed, `fence:'advance_cached'`) -- never a
// `fence:'hold_probe'` row, which skips the gate -- iff `prev` is a 40-hex sha that resolves, is not
// this run's tip, is an ancestor of this run's tip, and has the plan base as an ancestor; otherwise
// S = the plan base, which is today's behaviour. Every case below is a real scratch repository under
// os.tmpdir() with its own identity (tests/helpers/landing-world), and the production git helpers
// (lib/landing/git.js) are the ones actually called: the promise is that this module reads the
// metrics stream and asks git three ancestry questions, nothing else.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { strictChangedBase } = require('../lib/landing/strict-changed-base');
const chain = require('../lib/landing/chained-plan-base');
const { identityKey } = require('../lib/landing/failure-identity');
const verifyMilestone = require('../lib/landing/verify-milestone');
const { isAncestor, revParseOrNull } = require('../lib/landing/git');
// The shared scratch-world helpers: mkTmp hands out a tracked temp root, initRepo a repository with
// the fixture identity, runOk a git call that asserts its own exit status.
const { mkTmp, initRepo, runOk } = require('./helpers/landing-world').createWorldRegistry();
// The project directory comes from the tree's own layout table (tools/lib-repo-layout.js), never a
// literal: the OSS export moves `packages/ctm/` to `packages/ctm/` (layout-literal-lint).
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;

const TARGET = 'main';

// A scratch repository with three commits on `main`: c1 (the plan base V), c2 (an intermediate train
// commit), c3 (the tip being verified). Returns their object ids, oldest first.
function threeCommitRepo() {
  const dir = mkTmp('landing-strict-base-');
  initRepo(dir);
  const commit = (name, contents) => {
    fs.writeFileSync(path.join(dir, name), contents);
    runOk(dir, ['add', '-A']);
    runOk(dir, ['commit', '-qm', name]);
    return runOk(dir, ['rev-parse', 'HEAD']).trim();
  };
  const [v, mid, tip] = [commit('one.txt', 'one\n'), commit('two.txt', 'two\n'), commit('three.txt', 'three\n')];
  return { dir, v, mid, tip };
}

// One `event:'verify'` metrics row, exactly as `queue.recordVerifyMetric` writes it (only the fields
// this rule reads, plus `at`, are spelled here).
function verifyRow(tip, { fence = 'hold', verdict = 'FAIL', target = TARGET, at = '2026-11-16T00:00:00.000Z', base = null } = {}) {
  return { contract: 2, event: 'verify', target, tip, verdict, fence, base, at };
}

// The metrics stream a landing root accumulates: `<root>/metrics/<YYYY-MM-DD>.jsonl`, one JSON object
// per line, oldest first -- written here by hand so a case pins the exact bytes the reader parses.
function writeMetrics(root, rows, { dayFile = '2026-11-16.jsonl' } = {}) {
  const dir = path.join(root, 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, dayFile), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
}

// The reader injected into most cases: the rows a test hands over, no file at all (so a case can pin
// the row FILTER without also building a store).
const rowsReader = (rows) => () => Promise.resolve(rows);

describe('strictChangedBase: the previous GATED verify tip, or the plan base (never a guess)', () => {
  test('the newest gated verify tip inside V..tip is the strict base', async () => {
    const { dir, v, mid, tip } = threeCommitRepo();
    writeMetrics(dir, [verifyRow(mid, { base: v })]);
    const result = await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET });
    // The chosen row travels back with the answer (`row`), so the chained plan base builds its
    // include list from the SAME row -- there is never a second metrics reader.
    assert.deepEqual(result, { base: mid, source: 'previous_verify', prev: mid, row: verifyRow(mid, { base: v }), reason: null });
  });

  test('a NEWER hold_probe row is ignored in favour of the older gated row', async () => {
    const { dir, v, mid, tip } = threeCommitRepo();
    // The hold probe skips the full gate: `mid` is where a gate actually ran (the older row), while
    // the newer row is a probe of `tip` that replayed only the identities `mid`'s run already named.
    // Using the probe's tip as S would let a test edited between the two skip its one strict run.
    writeMetrics(dir, [
      verifyRow(mid, { base: v, fence: 'hold', verdict: 'FAIL' }),
      verifyRow(tip, { base: v, fence: 'hold_probe', verdict: 'FAIL' }),
    ]);
    const result = await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET });
    assert.deepEqual(result, {
      base: mid, source: 'previous_verify', prev: mid, row: verifyRow(mid, { base: v, fence: 'hold', verdict: 'FAIL' }), reason: null,
    });
    // Same answer when the rows are handed in directly (the injected-reader seam).
    const injected = await strictChangedBase({
      cwd: dir, root: dir, base: v, tip, target: TARGET,
      readVerifyRows: rowsReader([
        verifyRow(mid, { base: v }),
        verifyRow(tip, { fence: 'hold_probe', base: v }),
      ]),
    });
    assert.equal(injected.prev, mid);
  });

  test('with only hold_probe rows there is no gated verify row (no_gated_verify)', async () => {
    const { dir, v, mid, tip } = threeCommitRepo();
    writeMetrics(dir, [
      verifyRow(mid, { fence: 'hold_probe', base: v }),
      verifyRow(tip, { fence: 'hold_probe', base: v }),
    ]);
    assert.deepEqual(
      await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET }),
      { base: v, source: 'plan_base', prev: null, row: null, reason: 'no_gated_verify' },
    );
  });

  test('an empty metrics stream is no_gated_verify, exactly like a probe-only one', async () => {
    const { dir, v, tip } = threeCommitRepo();
    assert.equal(fs.existsSync(path.join(dir, 'metrics')), false, 'fixture sanity: nothing was ever metered');
    assert.deepEqual(
      await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET }),
      { base: v, source: 'plan_base', prev: null, row: null, reason: 'no_gated_verify' },
    );
    // A row of another kind (a batch/admission row) is not a verify row either.
    writeMetrics(dir, [{ contract: 2, event: 'batch', target: TARGET, tip, verdict: 'FAIL', at: '2026-11-16T00:00:00.000Z' }]);
    assert.equal((await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET })).reason, 'no_gated_verify');
  });

  test('another target\'s rows, and INCONCLUSIVE rows, are not gated evidence', async () => {
    const { dir, v, mid, tip } = threeCommitRepo();
    writeMetrics(dir, [
      // A gated FAIL for a DIFFERENT target: it says nothing about this target's window.
      verifyRow(tip, { fence: 'hold', verdict: 'FAIL', target: 'release' }),
      // INCONCLUSIVE: the gate did not complete, so the row is not a completed run at all.
      verifyRow(tip, { fence: 'hold', verdict: 'INCONCLUSIVE' }),
    ]);
    assert.deepEqual(
      await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET }),
      { base: v, source: 'plan_base', prev: null, row: null, reason: 'no_gated_verify' },
    );
    // …and the same rows WITH one gated row for this target fall back to that row, never to the
    // newer ineligible ones.
    writeMetrics(dir, [
      verifyRow(mid, { fence: 'hold', verdict: 'FAIL', target: TARGET }),
      verifyRow(tip, { fence: 'hold_probe', verdict: 'FAIL', target: TARGET }),
      verifyRow(tip, { fence: 'hold', verdict: 'INCONCLUSIVE', target: TARGET }),
      verifyRow(tip, { fence: 'hold', verdict: 'FAIL', target: 'release' }),
    ]);
    assert.deepEqual(
      await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET }),
      {
        base: mid, source: 'previous_verify', prev: mid, row: verifyRow(mid, { fence: 'hold', verdict: 'FAIL', target: TARGET }), reason: null,
      },
    );
  });

  test('`advance_cached` (a tree a gate already passed) and a gated PASS are evidence', async () => {
    const { dir, v, mid, tip } = threeCommitRepo();
    // The rule names `advance_cached` explicitly: no gate ran in that run, but the tree it advanced onto is
    // one a gate already PASSed, so the tests under it are gated evidence.
    writeMetrics(dir, [verifyRow(mid, { fence: 'advance_cached', verdict: 'PASS', base: v })]);
    assert.equal((await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET })).prev, mid);
    writeMetrics(dir, [verifyRow(mid, { fence: 'advance', verdict: 'PASS', base: v })]);
    assert.equal((await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET })).base, mid);
  });

  test('a previous tip equal to this run\'s tip is no window at all (same_tip)', async () => {
    const { dir, v, mid, tip } = threeCommitRepo();
    writeMetrics(dir, [verifyRow(mid, { base: v })]);
    // Re-verifying the tip the previous run already completed on: nothing in this run is new, so there
    // is no strict window to hand the gate at all.
    assert.deepEqual(
      await strictChangedBase({ cwd: dir, root: dir, base: v, tip: mid, target: TARGET }),
      { base: v, source: 'plan_base', prev: null, row: null, reason: 'same_tip' },
    );
    // The plan base ITSELF being the previous gated tip is the degenerate window: base..tip either
    // way, and the row is still named as the source (contrast `before_plan_base` below, where the row
    // sits EARLIER than the plan base and would widen the window).
    writeMetrics(dir, [verifyRow(v, { base: v })]);
    assert.deepEqual(
      await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET }),
      { base: v, source: 'previous_verify', prev: v, row: verifyRow(v, { base: v }), reason: null },
    );
  });

  test('a previous tip that is not an ancestor of this run\'s tip is refused (not_ancestor_of_tip)', async () => {
    const { dir, v, mid, tip } = threeCommitRepo();
    // A sibling commit that is on no path to `tip`: the previous run observed a different target or a
    // rewound branch, so its tip cannot bound this window.
    runOk(dir, ['checkout', '-q', '-b', 'side', v]);
    fs.writeFileSync(path.join(dir, 'side.txt'), 'side\n');
    runOk(dir, ['add', '-A']);
    runOk(dir, ['commit', '-qm', 'side']);
    const sideTip = runOk(dir, ['rev-parse', 'HEAD']).trim();
    runOk(dir, ['checkout', '-q', 'main']);
    assert.equal(isAncestor(dir, sideTip, tip), false, 'fixture sanity: the side commit is off the window');
    writeMetrics(dir, [verifyRow(sideTip, { base: v })]);
    assert.deepEqual(
      await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET }),
      { base: v, source: 'plan_base', prev: null, row: null, reason: 'not_ancestor_of_tip' },
    );
    assert.equal(mid !== sideTip, true);
  });

  test('a previous tip older than the plan base never widens the window (before_plan_base)', async () => {
    const { dir, v, mid, tip } = threeCommitRepo();
    writeMetrics(dir, [verifyRow(v, { base: v })]);
    // Plan base = mid: V..tip is this run's window, and a row from BEFORE it is not a narrower
    // window -- it is a wider one, which is exactly what the rule forbids.
    assert.deepEqual(
      await strictChangedBase({ cwd: dir, root: dir, base: mid, tip, target: TARGET }),
      { base: mid, source: 'plan_base', prev: null, row: null, reason: 'before_plan_base' },
    );
  });

  test('an unresolvable tip (garbage sha, unknown object) is the plan base (unresolvable)', async () => {
    const { dir, v, tip } = threeCommitRepo();
    writeMetrics(dir, [verifyRow('not-a-sha-at-all', { base: v })]);
    assert.deepEqual(
      await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET }),
      { base: v, source: 'plan_base', prev: null, row: null, reason: 'unresolvable' },
    );
    // A well-formed sha the repository does not have is unresolvable too, never "assume it is fine".
    writeMetrics(dir, [verifyRow('f'.repeat(40), { base: v })]);
    assert.equal((await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET })).reason, 'unresolvable');
    assert.equal(revParseOrNull(dir, `${'f'.repeat(40)}^{commit}`), null, 'fixture sanity: that object really is absent');
  });

  test('a read or git failure is REPORTED and answered with the plan base -- never thrown', async (t) => {
    const { dir, v, mid, tip } = threeCommitRepo();
    writeMetrics(dir, [verifyRow(mid, { base: v })]);
    const warnings = [];
    const original = console.warn;
    console.warn = (message) => { warnings.push(String(message)); };
    t.after(() => { console.warn = original; });
    const readError = await strictChangedBase({
      cwd: dir, root: dir, base: v, tip, target: TARGET,
      readVerifyRows: () => { throw new Error('controlled read failure'); },
    });
    assert.deepEqual(readError, { base: v, source: 'plan_base', prev: null, row: null, reason: 'unresolvable' });
    const gitError = await strictChangedBase({
      cwd: dir, root: dir, base: v, tip, target: TARGET, isAncestor: () => { throw new Error('controlled git failure'); },
    });
    assert.equal(gitError.source, 'plan_base');
    assert.equal(warnings.length, 2, `every swallowed failure is reported: ${warnings.join(' | ')}`);
    assert.match(warnings[0], /falling back to the plan base/);
  });

  test('the production defaults read the real metrics stream under the landing root', async () => {
    const { dir, v, mid, tip } = threeCommitRepo();
    // No injected deps at all: the module resolves the metrics stream through lib/landing/stats.js and
    // the ancestry questions through lib/landing/git.js -- the modules merge-first.js itself uses.
    writeMetrics(dir, [
      { contract: 2, event: 'batch', target: TARGET, verdict: 'FAIL', at: '2026-11-16T00:00:00.000Z' },
      verifyRow(mid, { base: v, at: '2026-11-16T01:00:00.000Z' }),
      verifyRow(tip, { fence: 'hold_probe', base: v, at: '2026-11-16T02:00:00.000Z' }),
    ]);
    assert.equal((await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET })).base, mid);
    // Rows split across two day-files: the reader walks the whole stream, so the newest a row is, the
    // newer the file it lives in (no reader here is bounded to one file).
    writeMetrics(dir, [verifyRow(v, { base: v, at: '2026-11-15T01:00:00.000Z' })], { dayFile: '2026-11-15.jsonl' });
    writeMetrics(dir, [verifyRow(mid, { base: v, at: '2026-11-16T01:00:00.000Z' }), verifyRow(mid, { base: v, at: '2026-11-16T03:00:00.000Z' })]);
    assert.equal((await strictChangedBase({ cwd: dir, root: dir, base: v, tip, target: TARGET })).prev, mid);
  });

  test('the ratchet case: 40 commits, prev at 38, tip at 40 -> strict window is 2 commits', async () => {
    const dir = mkTmp('landing-strict-ratchet-');
    initRepo(dir);
    const commits = [];
    for (let index = 0; index < 40; index += 1) {
      fs.writeFileSync(path.join(dir, `file-${String(index).padStart(2, '0')}.txt`), `${index}\n`);
      runOk(dir, ['add', '-A']);
      runOk(dir, ['commit', '-qm', `commit ${index}`]);
      commits.push(runOk(dir, ['rev-parse', 'HEAD']).trim());
    }
    writeMetrics(dir, [
      verifyRow(commits[37], { base: commits[2], fence: 'hold' }),
      verifyRow(commits[39], { base: commits[2], fence: 'hold_probe' }),
    ]);
    // V is a stale validated commit far behind the tip; the strict base is the previous GATED verify's
    // tip, so the runner marks only the two test files the train really added.
    const result = await strictChangedBase({ cwd: dir, root: dir, base: commits[2], tip: commits[39], target: TARGET });
    assert.equal(result.source, 'previous_verify');
    assert.equal(result.base, commits[37]);
    const window = runOk(dir, ['diff', '--name-only', `${result.base}...${commits[39]}`]).trim().split('\n').filter(Boolean);
    assert.deepEqual(window, ['file-38.txt', 'file-39.txt'], 'two files strict -- not the 37 since V');
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// The CHAINED plan base: the verifier plans from M (the `prev` the module above just found) instead of
// the fence V, force-including what M's run named. The pure decision (`decideChain`) is exercised with
// no repository; the two ledgers are then read for real through `git show` in a scratch tree.

// A `kind:'test'` identity key, exactly as `failure-identity.js#identityKey` mints it. The middle field
// is the phase the run printed (usually empty for a test row) -- the plan base reads only the file.
const testIdentity = (file, phase = '') => identityKey({ kind: 'test', phase, key: file });
// A scratch tree where the ROOT ledger gains and then releases an entry: `m` carries two entries, `t`
// `t` carries one, so `released` is a ledger entry present at M and absent at T (the released quarantine).
// A `packages/ctm/` directory makes `tools/lib-repo-layout.js#projectDirs` report it, so the
// project-relative ledger spelling (`tests/quarantine.json` under the project dir) is really prefixed.
function chainRepo() {
  const dir = mkTmp('landing-chain-base-');
  initRepo(dir);
  const commit = (name, files) => {
    for (const [rel, contents] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, contents);
    }
    runOk(dir, ['add', '-A']);
    runOk(dir, ['commit', '-qm', name]);
    return runOk(dir, ['rev-parse', 'HEAD']).trim();
  };
  const ledger = (entries) => `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
  const v = commit('v', { 'one.txt': 'one\n', [`${CTM_DIR}/package.json`]: '{"name":"@memda/ctm"}\n' });
  const m = commit('m', {
    [`${CTM_DIR}/tests/quarantine.json`]: ledger([
      { file: 'tests/kept.test.js', test: '(file)' },
      { file: 'tests/released.test.js', test: '(file)' },
    ]),
  });
  const t = commit('t', {
    [`${CTM_DIR}/tests/quarantine.json`]: ledger([{ file: 'tests/kept.test.js', test: '(file)' }]),
  });
  return { dir, v, m, t };
}

describe('chainedPlanBase: plan from M, force-including what M named', () => {
  const V = '1'.repeat(40);
  const M = '2'.repeat(40);
  const gated = (extra = {}) => ({ verdict: 'PASS', fence: 'advance', identities: [], ...extra });

  test('a gated prev row makes M the plan base and its test identities the include list', () => {
    const row = gated({ identities: [testIdentity(`${CTM_DIR}/tests/a.test.js`), testIdentity(`${CTM_DIR}/tests/b.test.js`)] });
    assert.deepEqual(chain.decideChain({ row, prev: M, validated: V, env: {} }), {
      planBase: M,
      reason: 'chained',
      include: [`${CTM_DIR}/tests/a.test.js`, `${CTM_DIR}/tests/b.test.js`],
    });
    // …and the whole list is de-duplicated and sorted, so two runs over the same row emit one plan.
    const dupes = chain.decideChain({
      row: gated({ identities: [testIdentity('b.js'), testIdentity('a.js'), testIdentity('b.js')] }),
      prev: M, validated: V, env: {},
    });
    assert.deepEqual(dupes.include, ['a.js', 'b.js']);
  });

  test('a FAIL prev row whose test identities are ALL excused at T includes nothing', () => {
    const row = { verdict: 'FAIL', fence: 'hold', identities: [testIdentity(`${CTM_DIR}/tests/a.test.js`)] };
    const ledgersAtT = [{ file: `${CTM_DIR}/tests/a.test.js`, test: '(file)' }];
    assert.deepEqual(chain.decideChain({ row, prev: M, validated: V, env: {}, ledgersAtT }), {
      planBase: M, reason: 'chained', include: [],
    });
    // A NAMED case excuses its whole file at this granularity (a `(file)` ledger and a case are
    // the same fact for the runner), so the identity is excused too.
    const named = chain.decideChain({ row, prev: M, validated: V, env: {}, ledgersAtT: [{ file: `${CTM_DIR}/tests/a.test.js`, test: 'one named case' }] });
    assert.deepEqual(named.include, []);
  });

  test('an unexcused identity is included, an excused sibling is not', () => {
    const row = { verdict: 'FAIL', fence: 'hold', identities: [testIdentity('a.js'), testIdentity('b.js')] };
    const result = chain.decideChain({ row, prev: M, validated: V, env: {}, ledgersAtT: [{ file: 'a.js', test: '(file)' }] });
    assert.deepEqual(result, { planBase: M, reason: 'chained', include: ['b.js'] });
  });

  test('a RELEASED entry (present at M, absent at T) is included; one still at T is not', () => {
    const kept = { file: 'kept.js', test: '(file)' };
    const released = { file: 'released.js', test: '(file)' };
    const row = gated();
    assert.deepEqual(
      chain.decideChain({ row, prev: M, validated: V, env: {}, ledgersAtT: [kept], ledgersAtM: [kept, released] }),
      { planBase: M, reason: 'chained', include: ['released.js'] },
    );
  });

  test('a lint/phase identity needs a `phase:<name>` entry at T, sentinel or exact command', () => {
    const lintRow = { verdict: 'FAIL', fence: 'hold', identities: [identityKey({ kind: 'lint', phase: 'ctm-lint', key: 'npm run lint' })] };
    assert.equal(chain.decideChain({ row: lintRow, prev: M, validated: V, env: {} }).reason, 'fallback:phase_identity');
    assert.equal(chain.decideChain({ row: lintRow, prev: M, validated: V, env: {}, ledgersAtT: [{ file: 'phase:ctm-lint', test: '(phase)' }] }).reason, 'chained');
    assert.equal(chain.decideChain({ row: lintRow, prev: M, validated: V, env: {}, ledgersAtT: [{ file: 'phase:ctm-lint', test: 'npm run lint' }] }).reason, 'chained');
    assert.equal(chain.decideChain({ row: lintRow, prev: M, validated: V, env: {}, ledgersAtT: [{ file: 'phase:ctm-lint', test: 'npm run other' }] }).reason, 'fallback:phase_identity');
    // A `phase` identity (a failed phase that names no test and no lint) is excused the same way.
    const phaseRow = { verdict: 'FAIL', fence: 'hold', identities: [identityKey({ kind: 'phase', phase: 'export-layout', key: 'export-layout' })] };
    assert.equal(chain.decideChain({ row: phaseRow, prev: M, validated: V, env: {}, ledgersAtT: [{ file: 'phase:export-layout', test: '(phase)' }] }).reason, 'chained');
    // A `phase:`-prefixed path never lands in the include list (it is not a file).
    assert.deepEqual(chain.decideChain({ row: phaseRow, prev: M, validated: V, env: {}, ledgersAtM: [{ file: 'phase:export-layout', test: '(phase)' }] }).include, []);
  });

  test('every fallback reason is exact, and each answers with V and an empty include', () => {
    const cases = [
      ['fallback:flag_off', { row: gated(), prev: M, validated: V, env: { LAND_VERIFY_CHAINED_BASE: '0' } }],
      ['fallback:no_prev', { row: null, prev: M, validated: V, env: {} }],
      ['fallback:no_prev', { row: gated(), prev: null, validated: V, env: {} }],
      ['fallback:verdict', { row: gated({ verdict: 'INCONCLUSIVE' }), prev: M, validated: V, env: {} }],
      ['fallback:hold_load', { row: gated({ fence: 'hold_load' }), prev: M, validated: V, env: {} }],
      ['fallback:fail_fast', { row: gated({ verdict: 'FAIL', failFast: true }), prev: M, validated: V, env: {} }],
      ['fallback:ledger_unreadable', { row: gated(), prev: M, validated: V, env: {}, unreadable: true }],
      ['fallback:include_over_max', { row: gated({ identities: [testIdentity('a.js'), testIdentity('b.js')] }), prev: M, validated: V, env: {}, includeMax: 1 }],
    ];
    for (const [reason, args] of cases) {
      assert.deepEqual(chain.decideChain(args), { planBase: V, reason, include: [] }, `${reason} is answered with V`);
    }
    // `LAND_VERIFY_CHAINED_BASE` is read for the exact string '0' (default ON): any other value chains.
    assert.equal(chain.decideChain({ row: gated(), prev: M, validated: V, env: { LAND_VERIFY_CHAINED_BASE: '1' } }).reason, 'chained');
    // The max is a strict upper bound: a list exactly at the limit still chains.
    const atMax = chain.decideChain({ row: gated({ identities: [testIdentity('a.js'), testIdentity('b.js')] }), prev: M, validated: V, env: {}, includeMax: 2 });
    assert.equal(atMax.reason, 'chained');
    assert.deepEqual(atMax.include, ['a.js', 'b.js']);
    // …and the default is 200.
    assert.equal(chain.CHAIN_INCLUDE_MAX_DEFAULT, 200);
  });

  test('chainedPlanBase reads the ledgers at T and M through git show (end to end)', async () => {
    const { dir, v, m, t } = chainRepo();
    const identities = [testIdentity(`${CTM_DIR}/tests/kept.test.js`), testIdentity(`${CTM_DIR}/tests/other.test.js`)];
    const row = gated({ identities });
    const result = await chain.chainedPlanBase({
      cwd: dir, root: dir, validated: v, tip: t, env: {}, strict: { prev: m, row, reason: null },
    });
    // kept is excused by T's ledger; other is not; released is an entry M had and T does not.
    assert.deepEqual(result, {
      planBase: m,
      reason: 'chained',
      include: [`${CTM_DIR}/tests/other.test.js`, `${CTM_DIR}/tests/released.test.js`],
    });
  });

  test('chainedPlanBase: a missing ledger is no entries; an unparsable one refuses the chain', async () => {
    const { dir, v, mid, tip } = threeCommitRepo();
    const row = gated({ identities: [testIdentity('tests/a.test.js')] });
    // No `tests/quarantine.json` at either commit: nothing is excused, so the identity is included.
    assert.deepEqual(
      await chain.chainedPlanBase({ cwd: dir, root: dir, validated: v, tip, env: {}, strict: { prev: mid, row, reason: null } }),
      { planBase: mid, reason: 'chained', include: ['tests/a.test.js'] },
    );
    // An unparsable ledger at T cannot prove the chain: the exact refusal, reported.
    const inject = (cwd, commit, ledger) => (commit === tip && ledger === 'tests/quarantine.json' ? 'not json\n' : null);
    const warnings = [];
    const original = console.warn;
    console.warn = (message) => { warnings.push(String(message)); };
    try {
      assert.deepEqual(
        await chain.chainedPlanBase({ cwd: dir, root: dir, validated: v, tip, env: {}, readFile: inject, strict: { prev: mid, row, reason: null } }),
        { planBase: v, reason: 'fallback:ledger_unreadable', include: [] },
      );
    } finally {
      console.warn = original;
    }
    assert.equal(warnings.length, 1, `the unreadable ledger is reported: ${warnings.join(' | ')}`);
    assert.match(warnings[0], /falling back to the plan base/);
  });

  test('chainedPlanBase: the flag off is a refusal before any git read', async () => {
    const result = await chain.chainedPlanBase({
      cwd: '/nonexistent', root: '/nonexistent', validated: V, tip: 'f'.repeat(40), env: { LAND_VERIFY_CHAINED_BASE: '0' }, strict: null,
    });
    assert.deepEqual(result, { planBase: V, reason: 'fallback:flag_off', include: [] });
  });

  test('chainBuilt: the built fields exist only for a real chain off the plan base', () => {
    assert.deepEqual(chain.chainBuilt({ reason: 'chained', planBase: M, include: ['a.js'] }, V), { planBase: M, planInclude: ['a.js'] });
    assert.deepEqual(chain.chainBuilt({ reason: 'fallback:no_prev', planBase: V, include: [] }, V), {});
    // A degenerate chain whose M IS the plan base adds nothing: the gate env stays byte-identical.
    assert.deepEqual(chain.chainBuilt({ reason: 'chained', planBase: V, include: [] }, V), {});
    assert.deepEqual(chain.chainBuilt(null, V), {});
  });

  test('chainNarrow SKIPS the narrowing when the chain applies, and carries the window otherwise', async (t) => {
    const { dir, v, mid, tip } = threeCommitRepo();
    writeMetrics(dir, [verifyRow(mid, { base: v })]);
    const original = verifyMilestone.narrowDue;
    const calls = [];
    // The narrowing, stubbed: it records that it ran and answers a due whose tip is narrowed only when
    // the test asks for one (a `milestone` pick that moved the tip owns a DIFFERENT strict window).
    let nextTip = null;
    verifyMilestone.narrowDue = async (ctx, due) => {
      calls.push(due.tip);
      return { ...due, ...(nextTip ? { tip: nextTip } : {}), milestone: { steps: 0, of: 0, files: null, reason: 'stub' } };
    };
    t.after(() => { verifyMilestone.narrowDue = original; });
    const ctx = { cwd: dir, root: dir };
    const due = { tip, base: v, target: TARGET };
    // A chained run re-proves the newest tip by construction: the narrowing never runs, and the chain
    // (with its resolved prev) rides back on the due so runVerifier never reads the stream twice.
    const chained = await chain.chainNarrow(ctx, due);
    assert.equal(calls.length, 0, 'a chained run re-proves the newest tip: the narrowing never runs');
    assert.equal(chained.tip, tip);
    assert.equal(chained.planChain.reason, 'chained');
    assert.equal(chained.planChain.planBase, mid);
    assert.equal(chained.planStrict.prev, mid);
    // With no gated row the chain does not apply: the narrowing runs, and the due it answers keeps the
    // chain resolved against the SAME tip, so runVerifier reuses it instead of asking again.
    fs.rmSync(path.join(dir, 'metrics'), { recursive: true, force: true });
    const narrowed = await chain.chainNarrow(ctx, due);
    assert.deepEqual(calls, [tip]);
    assert.equal(narrowed.milestone.reason, 'stub');
    assert.equal(narrowed.tip, tip);
    assert.equal(narrowed.planChain.reason, 'fallback:no_prev');
    // A narrowing that MOVED the tip withholds the window: the chain resolved against the old tip does
    // not describe the narrowed tree, so runVerifier resolves both again there (the promise that the
    // strict window is never silently moved to a stale tip).
    nextTip = mid;
    const moved = await chain.chainNarrow(ctx, due);
    assert.equal(moved.tip, mid);
    assert.equal(moved.planChain, undefined);
    assert.equal(moved.planStrict, undefined);
  });
});
