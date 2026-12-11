'use strict';
// The merge-delta selection S = sel(B→T) ∩ sel(P→T), every
// fallback reason, the `gate.intersection` shadow record, the runner's FAILED-block parse, and the
// `land report merge-delta` aggregation.
//
// PURE UNIT TEST: no child_process, no git spawns, no repository. `mergeDeltaSelection` takes its
// planner AND its proof lookups by injection (`tools/tier-placement-lint.js` rejects a spawning test in
// tests/), so every branch below is exercised by a plain function. The two fs-touching paths
// (`recordIntersection`'s `<root>/logs/<jobId>.merge-delta.json` and `mergeDeltaReport`'s job listing)
// run against a scratch directory under os.tmpdir(), never against the repository.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const mergeDelta = require('../lib/landing/merge-delta');
const queue = require('../lib/landing/queue');
const train = require('../lib/landing/train');
const failureIdentity = require('../lib/landing/failure-identity');
const { resolveAgentDir, resolveRepoRootByBinDir } = require('@memda/shared/repo-root');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const GATES_HASH = 'a'.repeat(64);
const BASE_TREE = 'b'.repeat(40);

const tmps = [];

function mkTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-delta-unit-'));
  tmps.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tmps) fs.rmSync(dir, { recursive: true, force: true });
  tmps.length = 0;
});

// A plan shaped like tools/test-plan.js's output: `dispositions[]` rows carry the file and whether the
// gate must run it. A broad plan marks everything `scheduled-broad-lane` and sets `fallback: true`.
function plan(files, { broad = false, fallback = false } = {}) {
  const dispositions = files.map((file) => ({
    file,
    project: 'ctm',
    disposition: broad ? 'scheduled-broad-lane' : 'run',
    reasons: [],
  }));
  return { version: 1, fallback, dispositions };
}

// The proof seam: every lookup answers from a script, so no branch needs git.
function proofs({ tree = BASE_TREE, baseProof = true, chainOk = true, missing = [] } = {}) {
  return {
    treeOf: () => tree,
    treeHasProof: () => (baseProof ? { tree, verdict: 'PASS', gatesHash: GATES_HASH } : null),
    proofChain: () => ({ ok: chainOk, missing, checked: missing.length }),
  };
}

// A planner whose two calls (base side first, then tip side) come from `plans`, in order.
function plannerOf(plans) {
  const calls = [];
  const planner = async (request) => {
    calls.push(request);
    const next = plans[calls.length - 1];
    if (next instanceof Error) return { ok: false, detail: next.message, ms: 7 };
    return { ok: true, plan: next, ms: 7 };
  };
  planner.calls = calls;
  return planner;
}

const SELECTION_ARGS = { trainDir: '/nonexistent/train', root: '/nonexistent/root', base: 'B'.repeat(40), tip: 'P'.repeat(40), gatesHash: GATES_HASH };

// --- S = sel(B→T) ∩ sel(P→T) --------------------------------------------------------------

test('S is the intersection of the two plans’ `run` files, and it is sorted', async () => {
  const planner = plannerOf([
    plan(['tests/only-base.test.js', 'tests/both.test.js', 'tests/other.test.js']),
    plan(['tests/both.test.js', 'tests/only-tip.test.js']),
  ]);
  const result = await mergeDelta.mergeDeltaSelection({ ...SELECTION_ARGS, planner, proofs: proofs() });

  assert.strictEqual(result.mode, 'merge-delta');
  assert.deepEqual(result.files, ['tests/both.test.js']);
  assert.deepEqual(result.sizes, { fromBase: 3, fromTip: 2, intersection: 1 });
  assert.strictEqual(result.plannerMs, 14, 'plannerMs is the sum of both runs');
  // Both passes ran in the TRAIN worktree, one per side, in order (base, then tip).
  assert.deepEqual(planner.calls.map((call) => call.base), [SELECTION_ARGS.base, SELECTION_ARGS.tip]);
  assert.deepEqual(planner.calls.map((call) => call.trainDir), [SELECTION_ARGS.trainDir, SELECTION_ARGS.trainDir]);
});

test('dispositions the plan did not mark `run` are never in S', async () => {
  const basePlan = plan(['tests/a.test.js', 'tests/not-impacted.test.js']);
  basePlan.dispositions[1].disposition = 'not-impacted';
  const tipPlan = plan(['tests/not-impacted.test.js', 'tests/a.test.js']);
  tipPlan.dispositions[0].disposition = 'not-impacted';

  const result = await mergeDelta.mergeDeltaSelection({
    ...SELECTION_ARGS,
    planner: plannerOf([basePlan, tipPlan]),
    proofs: proofs(),
  });
  assert.deepEqual(result.files, ['tests/a.test.js']);
  assert.strictEqual(result.sizes.fromBase, 1, 'the `not-impacted` row is not part of sel(B→T)');
  assert.strictEqual(result.sizes.fromTip, 1, '…nor of sel(P→T)');
});

test('an empty intersection is a real selection, not a fallback', async () => {
  const planner = plannerOf([plan(['tests/base-side.test.js']), plan(['tests/tip-side.test.js'])]);
  const result = await mergeDelta.mergeDeltaSelection({ ...SELECTION_ARGS, planner, proofs: proofs() });
  assert.strictEqual(result.mode, 'merge-delta');
  assert.deepEqual(result.files, []);
  assert.deepEqual(result.sizes, { fromBase: 1, fromTip: 1, intersection: 0 });
});

// --- every fallback reason -----------------------------------------------------------------

test('LAND_MERGE_DELTA=0 is the `disabled` fallback and spawns nothing', async () => {
  const planner = plannerOf([plan([]), plan([])]);
  let looked = 0;
  const result = await mergeDelta.mergeDeltaSelection({
    ...SELECTION_ARGS,
    env: { LAND_MERGE_DELTA: '0' },
    planner,
    proofs: {
      treeOf: () => { looked += 1; return BASE_TREE; },
      treeHasProof: () => null,
      proofChain: () => ({ ok: false, missing: [], checked: 0 }),
    },
  });
  assert.deepEqual(result, { mode: 'fallback', reason: 'disabled', detail: null });
  assert.strictEqual(planner.calls.length, 0, 'the kill switch is checked before anything else');
  assert.strictEqual(looked, 0);
});

test('no proof for tree(B) is the `no_base_proof` fallback', async () => {
  const planner = plannerOf([plan([]), plan([])]);
  const result = await mergeDelta.mergeDeltaSelection({
    ...SELECTION_ARGS, planner, proofs: proofs({ baseProof: false }),
  });
  assert.strictEqual(result.mode, 'fallback');
  assert.strictEqual(result.reason, 'no_base_proof');
  assert.match(result.detail, /no PASS proof for tree /);
  assert.strictEqual(planner.calls.length, 0, 'a missing base proof is refused before any planner run');
});

test('a broken proof chain is the `chain_broken` fallback', async () => {
  const planner = plannerOf([plan([]), plan([])]);
  const result = await mergeDelta.mergeDeltaSelection({
    ...SELECTION_ARGS, planner, proofs: proofs({ chainOk: false, missing: ['c1', 'c2'] }),
  });
  assert.strictEqual(result.mode, 'fallback');
  assert.strictEqual(result.reason, 'chain_broken');
  assert.match(result.detail, /2 commit\(s\) of 2 unproven: c1, c2/);
  assert.strictEqual(planner.calls.length, 0);
});

test('a broad plan on either side is the `broad_plan` fallback', async () => {
  const baseBroad = await mergeDelta.mergeDeltaSelection({
    ...SELECTION_ARGS,
    planner: plannerOf([plan(['tests/a.test.js'], { broad: true, fallback: true }), plan(['tests/a.test.js'])]),
    proofs: proofs(),
  });
  assert.strictEqual(baseBroad.reason, 'broad_plan');
  assert.match(baseBroad.detail, /plan\(B\)/);

  const tipBroad = await mergeDelta.mergeDeltaSelection({
    ...SELECTION_ARGS,
    planner: plannerOf([plan(['tests/a.test.js']), plan(['tests/a.test.js'], { broad: true, fallback: true })]),
    proofs: proofs(),
  });
  assert.strictEqual(tipBroad.reason, 'broad_plan');
  assert.match(tipBroad.detail, /plan\(P\)/);
  assert.strictEqual(tipBroad.plannerMs, 14);
});

test('a planner that cannot run is the `plan_error` fallback, with the first stderr line', async () => {
  const failed = await mergeDelta.mergeDeltaSelection({
    ...SELECTION_ARGS,
    planner: plannerOf([new Error('test-plan.js exited 1')]),
    proofs: proofs(),
  });
  assert.strictEqual(failed.mode, 'fallback');
  assert.strictEqual(failed.reason, 'plan_error');
  assert.strictEqual(failed.detail, 'test-plan.js exited 1');

  // …and on the SECOND side, after a first plan that parsed.
  const tipFailed = await mergeDelta.mergeDeltaSelection({
    ...SELECTION_ARGS,
    planner: plannerOf([plan(['tests/a.test.js']), new Error('unparseable plan JSON: Unexpected token <')]),
    proofs: proofs(),
  });
  assert.strictEqual(tipFailed.reason, 'plan_error');
  assert.strictEqual(tipFailed.detail, 'unparseable plan JSON: Unexpected token <');
});

// --- the shadow record and the runner FAILED-block parse ---------------------------

// The runner's own summary, byte-for-byte the shape tools/test-runner-adapter.js:921-941 writes.
function runnerLog(failing, label = 'test-suite') {
  return [
    '[test-suite] phase ctm-unit files=3',
    'ok 1 - tests/kept.test.js',
    '',
    `[${label}] FAIL (introduced ${failing.length}, pre-existing 0)`,
    '',
    `[${label}] FAILED (${failing.length} file(s)):`,
    ...failing.map((file) => `  - ${file}: 1 failed`),
    '',
    '[test-gate] VERDICT: FAIL',
  ].join('\n');
}

test('the FAILED block parse matches the real runner format (both labels) and nothing else', () => {
  assert.deepEqual(
    mergeDelta.failingFiles(runnerLog(['tests/boom.test.js', 'tests/bang.test.js'])),
    ['tests/bang.test.js', 'tests/boom.test.js'],
  );
  assert.deepEqual(mergeDelta.failingFiles(runnerLog(['tests/wall.test.js'], 'run-hermetic')), ['tests/wall.test.js']);
  // The timeout row (`  - <file>: killed after …`) is a failing file too.
  assert.deepEqual(
    mergeDelta.failingFiles('  [test-suite] FAILED (1 file(s)):\n  - tests/spin.test.js: killed after 300000ms (possible synchronous spin)\n'),
    ['tests/spin.test.js'],
  );
  // A log with no runner failure block parses as "cannot say" — never as "nothing failed".
  assert.strictEqual(mergeDelta.failingFiles('[test-gate] phase lint exited 1\n[test-gate] VERDICT: FAIL\n'), null);
  assert.strictEqual(mergeDelta.failingFiles(null), null);
  assert.strictEqual(mergeDelta.failingFiles(''), null);
  // A TAP line that merely names a file is not a failure row.
  assert.strictEqual(mergeDelta.failingFiles('  - tests/not-a-block.test.js: 1 failed\n'), null);
});

// --- the enclosing gate phase places a row, and a nested TAP fixture is not the gate --------

// The two project directories, resolved — never spelled (tools/layout-literal-lint.js).
const TOOLS_ROOT = resolveRepoRootByBinDir(__dirname);
const rel = (abs) => path.relative(TOOLS_ROOT, abs).split(path.sep).join('/');
const CTM_REL = rel(path.resolve(__dirname, '..'));
const AGENT_REL = rel(resolveAgentDir(__dirname, { root: TOOLS_ROOT }));

// A gate transcript: `[test-gate] >>> <phase>` headers at column 0, a nested fixture relaying
// its OWN runner as TAP comments, then the phase's own runner FAILED block at column 0 — the shapes a
// real log carried.
function realGateLog() {
  return [
    '[test-gate] deps OK (6 package dirs, 12 ms)',
    '',
    '[test-gate] >>> root-selected',
    '# ▶ tests/x.test.js',
    '# [run-hermetic] FAILED (2 file(s)):',
    '#   - tests/x.test.js: terminal attempt failed',
    '#   - tests/y.test.js: terminal attempt failed',
    '# [test-suite] FAILED (1 file(s)):',
    '#   - tests/hangs.test.js: terminal attempt failed',
    '1..9',
    '# tests 9',
    '[run-hermetic] FAIL (introduced 1, pre-existing 0)',
    '',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests-integration/test-gate-changed-test-repeat.test.js: terminal attempt failed',
    '[test-result] /tmp/gate/result.json',
    '[test-gate] failing: phase=root-selected rc=1 at=2026-01-01T00:00:00Z',
    '[test-gate] FAIL  root-selected (exit 1, 100s wall, 200.0 cpu-s, 2.0 cores)',
    '',
    '[test-gate] >>> ctm-unit',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests/boom.test.js: 1 failed',
    `  - ${CTM_REL}/tests/already.test.js: 1 failed`,
    '',
    '[test-gate] >>> memda-unit',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests-integration/wall.test.js: 1 failed',
    '[test-gate] failing: phase=memda-unit rc=1 at=2026-01-01T00:12:00Z',
    '',
    '[test-gate] VERDICT: FAIL',
  ].join('\n');
}

test('nested TAP fixture blocks are ignored and the enclosing phase decides the row base', () => {
  const parsed = train.failedFilesFromLog(realGateLog());
  // `raw` is what the log printed, in log order, dedup: only the real column-0 blocks survive.
  assert.deepEqual(parsed.raw, [
    'tests-integration/test-gate-changed-test-repeat.test.js',
    'tests/boom.test.js',
    `${CTM_REL}/tests/already.test.js`,
    'tests-integration/wall.test.js',
  ]);
  assert.deepEqual(parsed.tests, [
    // A root phase (`cd $ROOT && …`) — never the `run-hermetic` label's memda directory.
    'tests-integration/test-gate-changed-test-repeat.test.js',
    // A ctm project phase keeps today's label rule, and an already-prefixed path is not doubled.
    `${CTM_REL}/tests/boom.test.js`,
    `${CTM_REL}/tests/already.test.js`,
    `${AGENT_REL}/tests-integration/wall.test.js`,
  ]);
  assert.strictEqual(parsed.sawBlock, true);
  assert.strictEqual(parsed.lint, false);
  // The merge-delta wrapper is the same parser, seen through its own sorted raw projection.
  assert.deepEqual(mergeDelta.failingFiles(realGateLog()), [
    'tests-integration/test-gate-changed-test-repeat.test.js',
    'tests/boom.test.js',
    `${CTM_REL}/tests/already.test.js`,
    'tests-integration/wall.test.js',
  ].sort());
});

test('the four bogus paths a nested fixture produced are exactly what this parser no longer reads', () => {
  const parsed = train.failedFilesFromLog(realGateLog());
  for (const bogus of [
    `${AGENT_REL}/tests/x.test.js`,
    `${AGENT_REL}/tests/y.test.js`,
    `${CTM_REL}/tests/hangs.test.js`,
    `${AGENT_REL}/tests-integration/test-gate-changed-test-repeat.test.js`,
  ]) assert.ok(!parsed.tests.includes(bogus), `${bogus} is a nested fixture row, not the gate verdict`);
  assert.deepEqual(parsed.tests.filter((file) => file.includes('test-gate-changed-test-repeat')), [
    'tests-integration/test-gate-changed-test-repeat.test.js',
  ]);
});

test('standalone runner output keeps the label rule, and a TAP-comment header is never one', () => {
  // No gate phase in the log: today's label normalization is unchanged for both projects…
  assert.deepEqual(
    train.failedFilesFromLog('  [test-suite] FAILED (1 file(s)):\n  - tests/spin.test.js: killed after 300000ms\n').tests,
    [`${CTM_REL}/tests/spin.test.js`],
  );
  assert.deepEqual(
    train.failedFilesFromLog('[run-hermetic] FAILED (1 file(s)):\n  - tests-integration/wall.test.js: 1 failed\n').tests,
    [`${AGENT_REL}/tests-integration/wall.test.js`],
  );
  // …and a `#`-prefixed relay of the same block is a TAP comment, so it says nothing at all.
  assert.deepEqual(
    train.failedFilesFromLog('# [run-hermetic] FAILED (2 file(s)):\n#   - tests/x.test.js: terminal attempt failed\n'),
    { tests: [], lint: false, raw: [], sawBlock: false, lints: [] },
  );
  // A new phase header ends the block it replaced: nothing leaks across phases.
  const leaking = train.failedFilesFromLog([
    '[test-gate] >>> ctm-unit',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests/one.test.js: 1 failed',
    '[test-gate] >>> root-selected',
    '  - tests/two.test.js: 1 failed',
  ].join('\n'));
  assert.deepEqual(leaking.raw, ['tests/one.test.js'], 'the phase header closes the block before it');
  assert.deepEqual(leaking.tests, [`${CTM_REL}/tests/one.test.js`]);
});

test('lint is a top-level classification -- a quoted TAP relay cannot mark the run broken', () => {
  assert.strictEqual(train.failedFilesFromLog('[lint-parallel] FAIL node ../bin/test-timing-lint.js --project-root .\n').lint, true);
  assert.strictEqual(train.failedFilesFromLog('# [lint-parallel] FAIL node ../bin/test-timing-lint.js\n').lint, false);
  assert.strictEqual(train.failedFilesFromLog('ok 1 - quoted [lint-parallel] FAIL node ../bin/test-timing-lint.js\n').lint, false);
  assert.deepEqual(train.failedFilesFromLog(''), { tests: [], lint: false, raw: [], sawBlock: false, lints: [] });
});

test('root phases preserve their rows and own-directory phases use their project', () => {
  // Both `*-selected` phases reach tools/test-gate.sh:2179-2180 (`cd $ROOT && …` with repo-root-relative
  // files), so their rows are left exactly as printed even though their label is `run-hermetic`.
  const selected = train.failedFilesFromLog([
    '[test-gate] >>> create-memda-selected',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests/installer.test.js: 1 failed',
    '[test-gate] >>> shared-storage-selected',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - storage/tests/store.test.js: 1 failed',
  ].join('\n'));
  assert.deepEqual(selected.tests, ['tests/installer.test.js', 'storage/tests/store.test.js']);

  // The LEGACY phases run from their own directory (tools/test-gate.sh create-memda-unit, shared), so
  // they are NOT re-based to $ROOT here. Their rows carry that own directory (train.OWN_DIR_PHASES),
  // which retired the old agent-directory label fallback.
  const legacy = train.failedFilesFromLog([
    '[test-gate] >>> create-memda-unit',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests/managed-skills.test.js: 1 failed',
    '[test-gate] >>> shared',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests/shared-unit.test.js: 1 failed',
  ].join('\n'));
  assert.deepEqual(legacy.tests, [
    `${train.OWN_DIR_PHASES['create-memda-unit']}/tests/managed-skills.test.js`,
    `${train.OWN_DIR_PHASES.shared}/tests/shared-unit.test.js`,
  ]);
  const unknown = train.failedFilesFromLog('[test-gate] >>> future-phase\n[run-hermetic] FAILED (1 file(s)):\n  - tests/future.test.js: 1 failed\n');
  assert.deepEqual(unknown.tests, [`${AGENT_REL}/tests/future.test.js`], 'an unknown phase keeps the label fallback');
});

test('an INDENTED relay inside a gate phase is not the gate — only the column-0 outer failure counts', () => {
  // The nested-run shape one column in from the gate's own: an indented phase header, an indented
  // FAILED block with rows, and an indented single-file FAIL line. None of it is the outer gate, and
  // the indented header must not silently re-base the real row that follows it.
  const parsed = train.failedFilesFromLog([
    '[test-gate] >>> root-selected',
    '  [test-gate] >>> ctm-unit',
    '  [run-hermetic] FAILED (2 file(s)):',
    '    - tests/x.test.js: terminal attempt failed',
    '    - tests/y.test.js: terminal attempt failed',
    '  [test-suite] FAILED (1 file(s)):',
    '    - tests/hangs.test.js: terminal attempt failed',
    '  [test-suite] FAIL tests/nested-single.test.js',
    '',
    '[run-hermetic] FAILED (1 file(s)):',
    '  - tests-integration/test-gate-changed-test-repeat.test.js: terminal attempt failed',
    '[test-gate] FAIL  root-selected (exit 1, 100s wall, 200.0 cpu-s, 2.0 cores)',
  ].join('\n'));
  assert.deepEqual(parsed.raw, ['tests-integration/test-gate-changed-test-repeat.test.js']);
  assert.deepEqual(parsed.tests, ['tests-integration/test-gate-changed-test-repeat.test.js']);
  assert.strictEqual(parsed.sawBlock, true);
  assert.strictEqual(parsed.lint, false);
});

// --- runner diagnostic rows INSIDE a FAILED block --------------------------------------------------
// tools/test-runner-adapter/parts/01-load-cache.js#stuckChildLine (called at its :805-812) writes a
// `  - stuck child: …` DIAGNOSTIC bullet INSIDE the `[<label>] FAILED (N file(s)):` block, right after
// an EXIT-HANG row, in either spelling: `test child pid <n> stat <s>` (:585) or the deepest non-node
// child `<cmd> (pid <n>, <s> s)` (:583). It is not a failed file, so the block parser must SKIP it and
// keep collecting — otherwise every real `- <path>.test.js` row the runner printed after it is dropped,
// never becomes a fence hold identity, and is never re-run on base (an EXIT-HANG
// then a killed test).

test('a stuck-child diagnostic row inside a FAILED block never truncates it', () => {
  const log = [
    '[test-gate] >>> root-selected',
    '[run-hermetic] FAILED (2 file(s)):',
    '  - tests/lint-differential.test.js: terminal attempt failed (EXIT-HANG — all 9 TAP records passed but the process never printed its plan (stalled 12345 ms; loadavg 1 → 1 on 4 cores, idle 3 cores, foreign 0)); diagnostic report(s): none',
    '  - stuck child: test child pid 1885301 stat DNsl',
    '  - tests/lint-parallel.test.js: killed after 60000ms (possible synchronous spin)',
    '[test-result] /tmp/gate/result.json',
  ].join('\n');
  const parsed = train.parseLogFailures(log);
  assert.deepEqual(parsed.tests, ['tests/lint-differential.test.js', 'tests/lint-parallel.test.js']);
  // The row the runner printed AFTER the diagnostic is a real failure identity too — not just a path.
  const testIdentities = failureIdentity.identitiesFromLog(log).identities
    .filter((identity) => identity.kind === 'test')
    .map((identity) => identity.key);
  assert.deepEqual(testIdentities, ['tests/lint-differential.test.js', 'tests/lint-parallel.test.js']);
});

test('two stuck-child rows (both spellings) across three files keep the whole block', () => {
  const log = [
    '[test-gate] >>> root-selected',
    '[run-hermetic] FAILED (3 file(s)):',
    '  - tests/a.test.js: terminal attempt failed (EXIT-HANG — all 4 TAP records passed but the process never printed its plan (stalled 12000 ms; loadavg 2 → 2 on 8 cores, idle 5 cores, foreign 0)); diagnostic report(s): none',
    '  - stuck child: test child pid 4242 stat DNsl',
    '  - tests/b.test.js: terminal attempt failed',
    '  - stuck child: /usr/bin/curl (pid 4343, 37 s)',
    '  - tests/c.test.js: killed after 60000ms (possible synchronous spin)',
    '[test-result] /tmp/gate/result.json',
  ].join('\n');
  const parsed = train.parseLogFailures(log);
  assert.deepEqual(parsed.tests, ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js']);
  const testIdentities = failureIdentity.identitiesFromLog(log).identities
    .filter((identity) => identity.kind === 'test')
    .map((identity) => identity.key);
  assert.deepEqual(testIdentities, ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js']);
});

// --- a flaky-recurrence row's MULTI-LINE reason inside a FAILED block -------------------------------
// tools/test-runner-adapter/parts/01-load-cache.js (its failure writer, ~:812) prints a row's reasons
// verbatim after `- <path>: `, and tools/flaky-ledger-lib.js#checkRecurrence (~:400-410) joins its message
// with `\n`. So the first row of a two-file block spills over prose lines that carry no `- `/`* `
// row prefix. Reading the first such line as the block's end drops the block's SECOND file — it is never
// a fence hold identity and never quarantined. The fixture below is
// a synthetic landing-log block in that shape.
const CTM_CHANGED_BLOCK = [
  '[test-gate] >>> ctm-changed',
  '[test-suite] QUARANTINED (3), not hidden:',
  '  - tests-integration/hub-bridge-two-instance.test.js :: box A relays fs.list to box B through the hub and resolves a B-side session by 8-hex prefix (owner=land-verifier, evidence=landing log verify-main-000000000000.log: failed on 000000000000; terminal attempt failed; touched by 01m0000000000000001, 01m0000000000000002 in V..tip)',
  '  - tests-integration/hub-bridge-two-instance.test.js :: pool-exec: a session on the hub runs fs.list/exec on box B by name, under the pair grant, and B can veto (owner=land-verifier, evidence=landing log verify-main-000000000000.log: failed on 000000000000; terminal attempt failed; touched by 01m0000000000000001, 01m0000000000000002 in V..tip)',
  '  - tests-integration/main-write-owner-migration.test.js :: all production owner mutations and SQL writes stay in owner-safe zones (owner=land-verifier, evidence=landing log verify-main-000000000000.log: failed on 000000000000; terminal attempt failed; touched by 01m0000000000000003 in V..tip)',
  '[test-suite] FAIL (introduced 0, pre-existing 2)',
  '',
  '[test-suite] FAILED (2 file(s)):',
  '  - tests-integration/db-owner-close-process-exit.test.js: test failed before passing on a diagnostic rerun; [flaky-recurrence] tests-integration/db-owner-close-process-exit.test.js::a restart with a wedged DB-owner worker exits by SIGKILL and ledgers db_close: timed_out has recurred 2 times in the last 14 days',
  '(threshold 2) -- a rerun-pass no longer clears this verdict.',
  'Reproduce and quantify: bash tools/deflake.sh tests-integration/db-owner-close-process-exit.test.js',
  'Then either fix the root cause, or quarantine it with that evidence: add an entry to',
  '<project>/tests/quarantine.json ({file, test, evidence, owner, created, expires} -- all six',
  'required, schema-validated; an expired entry stops quarantining and fails the nightly).',
  '  - tests-integration/dev-route-fixture.test.js: test failed before passing on a diagnostic rerun; [flaky-recurrence] tests-integration/dev-route-fixture.test.js::a primary or missing --ctm-port, and a primary --memda-port, refuse with exit 2 and no request has recurred 2 times in the last 14 days',
  '(threshold 2) -- a rerun-pass no longer clears this verdict.',
  'Reproduce and quantify: bash tools/deflake.sh tests-integration/dev-route-fixture.test.js',
  'Then either fix the root cause, or quarantine it with that evidence: add an entry to',
  '<project>/tests/quarantine.json ({file, test, evidence, owner, created, expires} -- all six',
  'required, schema-validated; an expired entry stops quarantining and fails the nightly).; [flaky-recurrence] tests-integration/dev-route-fixture.test.js::a port that is not a running dev CTM refuses with exit 2 after only the status probe has recurred 2 times in the last 14 days',
  '(threshold 2) -- a rerun-pass no longer clears this verdict.',
  'Reproduce and quantify: bash tools/deflake.sh tests-integration/dev-route-fixture.test.js',
  'Then either fix the root cause, or quarantine it with that evidence: add an entry to',
  '<project>/tests/quarantine.json ({file, test, evidence, owner, created, expires} -- all six',
  'required, schema-validated; an expired entry stops quarantining and fails the nightly).',
  '[test-result] /repo/.git/landing/evidence/verify-main-000000000000/node-evidence.g3B7yu/ctm-changed/result.json',
  '[test-gate] FAIL  ctm-changed (exit 1, 100s wall, 200.0 cpu-s, 2.0 cores, idle@start 8.0, foreign-test-procs 0)',
  '',
].join('\n');

// The layout, never a spelling of it (tools/lib-repo-layout.js projectDirs): the parser's repo-root-relative
// rows for a ctm phase carry this project's directory.
const CTM_DIR = projectDirs(path.join(__dirname, '..', '..', '..')).ctm;

test('a multi-line flaky-recurrence reason keeps the whole FAILED block (verify-main-000000000000)', () => {
  const parsed = train.parseLogFailures(CTM_CHANGED_BLOCK);
  // BOTH files, in log order. Before the fix the second reason's continuation line ended the block, so
  // only db-owner-close-process-exit survived.
  assert.deepEqual(parsed.tests, [
    `${CTM_DIR}/tests-integration/db-owner-close-process-exit.test.js`,
    `${CTM_DIR}/tests-integration/dev-route-fixture.test.js`,
  ]);
  // ...and both are real failure identities dispatch can hold on, not just parsed paths.
  const testIdentities = failureIdentity.identitiesFromLog(CTM_CHANGED_BLOCK).identities
    .filter((identity) => identity.kind === 'test')
    .map((identity) => identity.key);
  assert.deepEqual(testIdentities, [
    `${CTM_DIR}/tests-integration/db-owner-close-process-exit.test.js`,
    `${CTM_DIR}/tests-integration/dev-route-fixture.test.js`,
  ]);
});

test('a row bullet after a BLANK line is outside the block and is never collected', () => {
  const parsed = train.parseLogFailures([
    '[test-gate] >>> ctm-changed',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests/inside.test.js: terminal attempt failed',
    '',
    '- tests/outside.test.js: a bullet no block owns',
  ].join('\n'));
  assert.deepEqual(parsed.tests, [`${CTM_DIR}/tests/inside.test.js`]);
});

test('a block is closed by [test-result], and the line after it is not collected', () => {
  const parsed = train.parseLogFailures([
    '[test-gate] >>> ctm-changed',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests/inside.test.js: terminal attempt failed',
    '[test-result] /tmp/gate/result.json',
    '- tests/after.test.js: a bullet no block owns',
  ].join('\n'));
  assert.deepEqual(parsed.tests, [`${CTM_DIR}/tests/inside.test.js`]);
});

test('outsideFailing is the failing files S does not contain', () => {
  const failing = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js'];
  assert.deepEqual(mergeDelta.outsideFailing(failing, ['tests/a.test.js']), ['tests/b.test.js', 'tests/c.test.js']);
  assert.deepEqual(mergeDelta.outsideFailing(failing, failing), [], 'every failing file is inside S');
  assert.strictEqual(mergeDelta.outsideFailing(null, ['tests/a.test.js']), null);
});

test('recordIntersection writes the full S to logs/<jobId>.merge-delta.json and hashes it', () => {
  const root = mkTmp();
  const telemetry = { mode: 'docs', planBase: 'x', selected: 4, executed: 4, cached: 0, missReasons: {}, fallbackReason: null };
  const shadow = { mode: 'merge-delta', files: ['tests/a.test.js', 'tests/b.test.js'], sizes: { fromBase: 9, fromTip: 5, intersection: 2 }, plannerMs: 812 };

  const logFile = path.join(root, 'job.log');
  fs.writeFileSync(logFile, runnerLog(['tests/b.test.js', 'tests/outside.test.js']));

  const merged = mergeDelta.recordIntersection(telemetry, shadow, { root, jobId: 'job1', verdict: 'FAIL', logFile });

  // The gate's own telemetry is preserved; only `intersection` is added.
  assert.strictEqual(merged.mode, 'docs');
  assert.strictEqual(merged.selected, 4);
  const intersection = merged.intersection;
  assert.strictEqual(intersection.shadow, true);
  assert.strictEqual(intersection.mode, 'merge-delta');
  assert.strictEqual(intersection.reason, null);
  assert.deepEqual(intersection.sizes, { fromBase: 9, fromTip: 5, intersection: 2 });
  assert.strictEqual(intersection.plannerMs, 812);
  assert.strictEqual(intersection.sHash, require('node:crypto').createHash('sha256').update('tests/a.test.js\ntests/b.test.js', 'utf8').digest('hex'));
  // `tests/b.test.js` IS in S; `tests/outside.test.js` is the outside-S signal.
  assert.deepEqual(intersection.outsideFailing, ['tests/outside.test.js']);

  const written = JSON.parse(fs.readFileSync(path.join(root, 'logs', 'job1.merge-delta.json'), 'utf8'));
  assert.deepEqual(written.files, ['tests/a.test.js', 'tests/b.test.js']);
  assert.strictEqual(written.plannerMs, 812);
  assert.strictEqual(written.contract, 1);
});

test('a PASS records no outsideFailing, a fallback records no hash, and a null gate gets the unknown shape', () => {
  const root = mkTmp();
  const pass = mergeDelta.recordIntersection(null, { mode: 'merge-delta', files: ['tests/a.test.js'], sizes: { fromBase: 1, fromTip: 1, intersection: 1 }, plannerMs: 4 }, {
    root, jobId: 'job-pass', verdict: 'PASS', logFile: null,
  });
  // A gate that wrote no --selection-out still yields a telemetry object: the shadow record is the
  // point, and `null` fields say "the gate did not say", never a row of zeros.
  assert.deepEqual(pass, {
    mode: null, planBase: null, selected: null, executed: null, cached: null, missReasons: null, fallbackReason: null,
    intersection: {
      shadow: true, mode: 'merge-delta', reason: null,
      sizes: { fromBase: 1, fromTip: 1, intersection: 1 }, plannerMs: 4,
      sHash: require('node:crypto').createHash('sha256').update('tests/a.test.js', 'utf8').digest('hex'),
      outsideFailing: null,
    },
  });
  assert.strictEqual(fs.existsSync(path.join(root, 'logs', 'job-pass.merge-delta.json')), true);

  const fallback = mergeDelta.recordIntersection(null, { mode: 'fallback', reason: 'broad_plan', detail: 'plan(B) fell back' }, {
    root, jobId: 'job-fallback', verdict: 'PASS', logFile: null,
  });
  assert.strictEqual(fallback.intersection.mode, 'fallback');
  assert.strictEqual(fallback.intersection.reason, 'broad_plan');
  assert.strictEqual(fallback.intersection.sHash, null);
  assert.strictEqual(fallback.intersection.sizes, null);
  assert.strictEqual(fs.existsSync(path.join(root, 'logs', 'job-fallback.merge-delta.json')), false, 'no S, no file');
});

// --- `land report merge-delta` aggregation -------------------------------------------------

// A job record carrying the shadow telemetry, written through the queue's own writer.
function shadowJob(root, id, intersection) {
  queue.writeJob(root, { contract: 1, id, state: 'landed', gate: { mode: 'docs', intersection } });
}

test('the report aggregates n, modes, median |S|/|sel(B→T)| and the outside-S failure count', () => {
  const root = mkTmp();
  shadowJob(root, 'j1', { shadow: true, mode: 'merge-delta', sizes: { fromBase: 10, fromTip: 8, intersection: 4 }, plannerMs: 100, sHash: 'h1', outsideFailing: null });
  shadowJob(root, 'j2', { shadow: true, mode: 'merge-delta', sizes: { fromBase: 20, fromTip: 20, intersection: 2 }, plannerMs: 200, sHash: 'h2', outsideFailing: ['tests/outside.test.js'] });
  shadowJob(root, 'j3', { shadow: true, mode: 'merge-delta', sizes: { fromBase: 40, fromTip: 40, intersection: 4 }, plannerMs: 300, sHash: 'h3', outsideFailing: [] });
  shadowJob(root, 'j4', { shadow: true, mode: 'fallback', reason: 'chain_broken', sizes: null, plannerMs: null, sHash: null, outsideFailing: null });
  shadowJob(root, 'j5', { shadow: true, mode: 'fallback', reason: 'chain_broken', sizes: null, plannerMs: null, sHash: null, outsideFailing: null });
  // A job from before the shadow record existed and one with no gate at all are both skipped.
  queue.writeJob(root, { contract: 1, id: 'j6', state: 'landed', gate: { mode: 'docs', intersection: null } });
  queue.writeJob(root, { contract: 1, id: 'j7', state: 'landed' });

  const report = mergeDelta.mergeDeltaReport(root);
  assert.strictEqual(report.trains, 5);
  assert.deepEqual(report.modes, { 'merge-delta': 3, 'fallback:chain_broken': 2 });
  // 4/10, 2/20, 4/40 = 40%, 10%, 10% -> median 10%.
  assert.strictEqual(report.medianPercentOfBase, 10);
  assert.strictEqual(report.medianPlannerMs, 200);
  assert.strictEqual(report.outsideFailingTrains, 1, 'only j2 failed a test outside S');

  const lines = mergeDelta.reportLines(report);
  assert.match(lines[0], /5 train\(s\)/);
  assert.ok(lines.some((line) => /fallback:chain_broken: 2$/.test(line)), lines.join('\n'));
  assert.ok(lines.some((line) => /median \|S\| \/ \|sel\(B→T\)\|: 10%/.test(line)), lines.join('\n'));
  assert.ok(lines.some((line) => /failing file outside S: 1$/.test(line)), lines.join('\n'));
});

test('an empty queue reports zeros rather than throwing', () => {
  const report = mergeDelta.mergeDeltaReport(mkTmp());
  assert.deepEqual(report, { shadow: true, trains: 0, modes: {}, medianPercentOfBase: null, medianPlannerMs: null, outsideFailingTrains: 0 });
  assert.match(mergeDelta.reportLines(report).join('\n'), /no merge train has been gated with shadow telemetry yet/);
});

test.describe('selectBatch — bounded batch selector (new lib/landing/batch-selector.js)', () => {
  const hex = (n) => n.toString(16).padStart(40, '0');
  const job = (n, extra = {}) => Object.freeze({
    id: `j${String(n).padStart(2, '0')}`,
    tip: hex(n),
    revision: n,
    priority: 'normal',
    dependsOn: Object.freeze([]),
    bypasses: 0,
    manifest: null,
    ...extra,
  });
  const dep = (jobId, n) => Object.freeze({ jobId, tip: hex(n) });
  const list = (count, extra) => {
    const jobs = [];
    for (let n = 1; n <= count; n += 1) jobs.push(job(n, extra ? extra(n) : {}));
    return jobs;
  };
  const idsOf = (count) => list(count).map((j) => j.id);
  const run = (jobs, capacity, preview) =>
    require('../lib/landing/batch-selector').selectBatch({ jobs: Object.freeze(jobs), capacity, preview });
  const ok = (head, j) => ({ head: `${head === null ? 'H' : head}>${j.id}`, conflicts: [] });
  const withReason = (r, reason) => r.deferred.filter((d) => d.reason === reason).map((d) => d.id);
  const pairs = (r) => r.deferred.map((d) => `${d.id}:${d.reason}`);

  test('selectBatch 32 fill: fills to capacity in arrival order without mutating input', () => {
    const jobs = list(33);
    const before = JSON.stringify(jobs);
    const r = run(jobs, 32, ok);
    assert.deepStrictEqual(r.selected, idsOf(32));
    assert.strictEqual(new Set(r.selected).size, 32);
    assert.ok(Array.isArray(r.bypassed));
    assert.strictEqual(JSON.stringify(jobs), before);
  });

  test('selectBatch 33 wait: the 33rd job is deferred for capacity, never for lookahead', () => {
    const r = run(list(33), 32, ok);
    assert.strictEqual(r.selected.includes('j33'), false);
    assert.deepStrictEqual(pairs(r), ['j33:capacity']);
  });

  test('selectBatch bounded lookahead: candidates stop at 2x capacity', () => {
    const r = run(list(10), 2, ok);
    assert.deepStrictEqual(r.selected, ['j01', 'j02']);
    assert.deepStrictEqual(withReason(r, 'capacity'), ['j03', 'j04']);
    assert.deepStrictEqual(withReason(r, 'lookahead'), ['j05', 'j06', 'j07', 'j08', 'j09', 'j10']);
  });

  test('selectBatch dependency order and pin mismatch', () => {
    const jobs = [
      job(2, { dependsOn: Object.freeze([dep('j01', 1)]) }),
      job(3, { dependsOn: Object.freeze([dep('j01', 99)]) }),
      job(4, { dependsOn: Object.freeze([dep('j99', 99)]) }),
      job(1),
    ];
    const before = JSON.stringify(jobs);
    const r = run(jobs, 4, ok);
    assert.deepStrictEqual(r.selected, ['j01', 'j02']);
    assert.strictEqual(new Set(r.selected).size, r.selected.length);
    assert.deepStrictEqual(withReason(r, 'dependency_blocked'), ['j03', 'j04']);
    assert.strictEqual(JSON.stringify(jobs), before);
  });

  test('selectBatch conflict hole backfill: skip the conflict, fill with the next candidate', () => {
    const seen = [];
    const r = run(list(3), 2, (head, j) => {
      seen.push(`${head === null ? 'H' : head}|${j.tip}`);
      return { head: `${head === null ? 'H' : head}>${j.id}`, conflicts: j.id === 'j02' ? ['src/shared.js'] : [] };
    });
    assert.deepStrictEqual(r.selected, ['j01', 'j03']);
    assert.deepStrictEqual(pairs(r), ['j02:conflict']);
    assert.strictEqual(new Set(seen).size, seen.length);
    assert.strictEqual(r.previewCount, seen.length);
  });

  test('selectBatch unknown manifest: deterministic FIFO with null cost', () => {
    const jobs = list(3, (n) => ({ manifest: n === 2 ? Object.freeze({ complete: false, obligations: [] }) : null }));
    const r = run(jobs, 3, ok);
    assert.strictEqual(r.strategy, 'fifo');
    assert.strictEqual(r.cost, null);
    assert.deepStrictEqual(r.selected, ['j01', 'j02', 'j03']);
    assert.deepStrictEqual(r.deferred, []);
    const uniform = run(list(2, () => ({
      manifest: Object.freeze({ complete: true, obligations: [Object.freeze({ key: 'k', kind: 'file', medianCpuSeconds: null })] }),
    })), 2, ok);
    assert.ok(['fifo', 'cost'].includes(uniform.strategy));
    assert.deepStrictEqual(uniform.cost, { unit: 'logical-obligations', value: 1 });
  });
});

test.describe('selectBatch plans, conflicts and manifests', () => {
  const fTip = (n) => n.toString(16).padStart(40, '0');
  const fJob = (n, extra = {}) => ({
    id: `j${n}`, tip: fTip(n), revision: n,
    priority: 'normal', dependsOn: [], bypasses: 0, manifest: null, ...extra,
  });
  const fDep = (jobId, n) => ({ jobId, tip: fTip(n) });
  const fOb = (key, median, kind = 'file') => ({ key, kind, medianCpuSeconds: median });
  const fMan = (key, median) => ({ complete: true, obligations: [fOb(key, median)] });
  const fOk = (head, job) => ({ head: `${head === null ? 'H' : head}>${job.id}`, conflicts: [] });
  const fReasons = (r) => r.deferred.map((d) => `${d.id}:${d.reason}`);
  const fDefer = (r, id) => r.deferred.find((d) => d.id === id);

  test('cost plan prefers the cheaper same-manifest group and reports the skipped tier as bypassed', () => {
    const { selectBatch } = require('../lib/landing/batch-selector');
    const jobs = [
      fJob(1, { manifest: fMan('A', 1) }),
      fJob(2, { manifest: fMan('B', 100) }),
      fJob(3, { manifest: fMan('A', 1) }),
      fJob(4, { manifest: fMan('A', 1) }),
    ];
    const result = selectBatch({ jobs, capacity: 3, preview: fOk });
    assert.deepStrictEqual(result.selected, ['j1', 'j3', 'j4']);
    assert.strictEqual(result.strategy, 'cost');
    assert.deepStrictEqual(result.cost, { unit: 'cpu-seconds', value: 1 });
    assert.deepStrictEqual(result.bypassed, ['j2']);
  });

  test('a two-bypass job is placed ahead of its tier while the seed stays first', () => {
    const { selectBatch } = require('../lib/landing/batch-selector');
    const jobs = [
      fJob(1, { manifest: fMan('A', 1) }),
      fJob(2, { bypasses: 2, manifest: fMan('B', 100) }),
      fJob(3, { manifest: fMan('A', 1) }),
      fJob(4, { manifest: fMan('A', 1) }),
    ];
    const result = selectBatch({ jobs, capacity: 3, preview: fOk });
    assert.deepStrictEqual(result.selected, ['j1', 'j2', 'j3']);
    assert.strictEqual(result.selected[0], 'j1');
  });

  test('a conflict inside the cost plan lets the larger FIFO plan win', () => {
    const { selectBatch } = require('../lib/landing/batch-selector');
    const jobs = [
      fJob(1, { manifest: fMan('A', 1) }),
      fJob(2, { manifest: fMan('B', 100) }),
      fJob(3, { manifest: fMan('A', 1) }),
      fJob(4, { manifest: fMan('A', 1) }),
    ];
    const preview = (head, job) => {
      const next = head === null ? 'H' : head;
      if (job.id === 'j4') return { head: `${next}>${job.id}`, conflicts: ['j1'] };
      if (job.id === 'j2' && next.includes('>j3')) return { head: `${next}>${job.id}`, conflicts: ['j3'] };
      return fOk(head, job);
    };
    const result = selectBatch({ jobs, capacity: 3, preview });
    assert.deepStrictEqual(result.selected, ['j1', 'j2', 'j3']);
    assert.strictEqual(result.strategy, 'fifo');
    assert.strictEqual(result.selected.includes('j4'), false);
  });

  test('unknown or conflicting medians fall back to global logical units, empty plans cost zero, kinds stay distinct', () => {
    const { selectBatch } = require('../lib/landing/batch-selector');
    const missing = selectBatch({
      jobs: [fJob(1, { manifest: { complete: true, obligations: [fOb('A', null)] } }), fJob(2, { manifest: fMan('B', 100) })],
      capacity: 2,
      preview: fOk,
    });
    assert.deepStrictEqual(missing.cost, { unit: 'logical-obligations', value: 2 });
    const conflicting = selectBatch({
      jobs: [fJob(1, { manifest: fMan('A', 5) }), fJob(2, { manifest: fMan('A', 7) })],
      capacity: 2,
      preview: fOk,
    });
    assert.deepStrictEqual(conflicting.cost, { unit: 'logical-obligations', value: 1 });
    const empty = selectBatch({
      jobs: [fJob(1, { manifest: { complete: true, obligations: [] } })],
      capacity: 1,
      preview: fOk,
    });
    assert.deepStrictEqual(empty.cost, { unit: 'cpu-seconds', value: 0 });
    const kinds = selectBatch({
      jobs: [fJob(1, { manifest: fMan('x', 2) }), fJob(2, { manifest: { complete: true, obligations: [fOb('x', 3, 'phase')] } })],
      capacity: 2,
      preview: fOk,
    });
    assert.deepStrictEqual(kinds.cost, { unit: 'cpu-seconds', value: 5 });
  });

  test('a conflicting dependent leaves its dependency runnable', () => {
    const { selectBatch } = require('../lib/landing/batch-selector');
    const jobs = [fJob(2, { dependsOn: [fDep('j1', 1)] }), fJob(1)];
    const preview = (head, job) => (job.id === 'j2'
      ? { head: `${head === null ? 'H' : head}>${job.id}`, conflicts: ['j1'] }
      : fOk(head, job));
    const result = selectBatch({ jobs, capacity: 2, preview });
    assert.deepStrictEqual(result.selected, ['j1']);
    const conflict = fDefer(result, 'j2');
    assert.strictEqual(conflict.reason, 'conflict');
    assert.ok(typeof conflict.head === 'string' && conflict.head.length > 0);
    assert.deepStrictEqual(conflict.paths, ['j1']);
  });

  test('cycles block both roots and an oversized closure reports requiredCapacity', () => {
    const { selectBatch } = require('../lib/landing/batch-selector');
    const cyclic = selectBatch({
      jobs: [fJob(1, { dependsOn: [fDep('j2', 2)] }), fJob(2, { dependsOn: [fDep('j1', 1)] })],
      capacity: 2,
      preview: fOk,
    });
    assert.deepStrictEqual(cyclic.selected, []);
    assert.deepStrictEqual(fReasons(cyclic), ['j1:dependency_blocked', 'j2:dependency_blocked']);
    assert.deepStrictEqual(cyclic.deferred.map((d) => d.code), ['dependency_cycle', 'dependency_cycle']);
    const oversized = selectBatch({
      jobs: [fJob(1), fJob(2, { dependsOn: [fDep('j1', 1), fDep('j3', 3)] }), fJob(3)],
      capacity: 2,
      preview: fOk,
    });
    assert.deepStrictEqual(oversized.selected, ['j1', 'j3']);
    assert.deepStrictEqual(fReasons(oversized), ['j2:capacity']);
    assert.strictEqual(fDefer(oversized, 'j2').requiredCapacity, 3);
  });

  test('jobs beyond the bounded lookahead are never inspected and a bad preview result throws', () => {
    const { selectBatch } = require('../lib/landing/batch-selector');
    const trap = (id, tip) => {
      const raw = { id, tip };
      for (const key of ['manifest', 'dependsOn']) {
        Object.defineProperty(raw, key, { enumerable: true, get() { throw new Error(`read beyond lookahead: ${key}`); } });
      }
      return raw;
    };
    const jobs = [fJob(1), fJob(2), fJob(3), fJob(4), trap('j5', fTip(5)), trap('j6', fTip(6))];
    const result = selectBatch({ jobs, capacity: 2, preview: fOk });
    assert.deepStrictEqual(result.selected, ['j1', 'j2']);
    assert.deepStrictEqual(fReasons(result), ['j3:capacity', 'j4:capacity', 'j5:lookahead', 'j6:lookahead']);
    assert.throws(() => selectBatch({ jobs: [fJob(1)], capacity: 1, preview: () => ({ head: '', conflicts: [] }) }), TypeError);
    assert.throws(() => selectBatch({
      jobs: [fJob(1)], capacity: 1, preview: () => Promise.resolve({ head: 'h', conflicts: [] }),
    }), TypeError);
  });

  test('the seed is the highest-priority oldest runnable group and preview work stays bounded', () => {
    const { selectBatch } = require('../lib/landing/batch-selector');
    const seeded = selectBatch({
      jobs: [fJob(1), fJob(2, { priority: 'urgent' }), fJob(3)],
      capacity: 1,
      preview: fOk,
    });
    assert.deepStrictEqual(seeded.selected, ['j2']);
    for (const capacity of [8, 16, 32, 64]) {
      const jobs = [];
      for (let n = 1; n <= capacity * 2; n += 1) jobs.push(fJob(n, { manifest: fMan(`suite${n % 3}`, 1) }));
      let calls = 0;
      const result = selectBatch({
        jobs,
        capacity,
        preview: (head, job) => { calls += 1; return fOk(head, job); },
      });
      assert.strictEqual(result.selected.length, capacity);
      assert.strictEqual(result.previewCount, calls);
      assert.ok(result.previewCount <= 2 * Math.min(jobs.length, capacity * 2) * capacity);
    }
  });
});

test.describe('selectBatch uncertain plans fall back to FIFO', () => {
  const fOb = (k, m) => ({ key: k, kind: 'file', medianCpuSeconds: m });
  const fMan = (k, m, extra = {}) => ({ complete: true, obligations: [fOb(k, m)], ...extra });
  const fOk = (head, job) => ({ head: `${head === null ? 'H' : head}>${job.id}`, conflicts: [] });
  const fJobs = (manifest) => [
    { id: 'j1', tip: '1'.repeat(40), manifest: fMan('A', 1) },
    { id: 'j2', tip: '2'.repeat(40), manifest },
    { id: 'j3', tip: '3'.repeat(40), manifest: fMan('A', 1) },
  ];

  test('a declared uncertainty yields strategy fifo and null cost instead of the cheaper group', () => {
    const { selectBatch } = require('../lib/landing/batch-selector');
    const result = selectBatch({
      jobs: fJobs(fMan('B', 100, { uncertainty: ['undeclared dynamic site'] })),
      capacity: 2,
      preview: fOk,
    });
    assert.strictEqual(result.cost, null);
    assert.strictEqual(result.strategy, 'fifo');
    assert.deepStrictEqual(result.selected, ['j1', 'j2']);
  });

  test('malformed uncertainty falls back, empty or absent uncertainty stays known cost', () => {
    const { selectBatch } = require('../lib/landing/batch-selector');
    const malformed = selectBatch({
      jobs: fJobs(fMan('B', 100, { uncertainty: 'undeclared' })),
      capacity: 2,
      preview: fOk,
    });
    assert.strictEqual(malformed.cost, null);
    assert.deepStrictEqual(malformed.selected, ['j1', 'j2']);
    const empty = selectBatch({
      jobs: fJobs(fMan('B', 100, { uncertainty: [] })),
      capacity: 2,
      preview: fOk,
    });
    assert.strictEqual(empty.strategy, 'cost');
    assert.deepStrictEqual(empty.selected, ['j1', 'j3']);
    assert.deepStrictEqual(empty.cost, { unit: 'cpu-seconds', value: 1 });
    const absent = selectBatch({ jobs: fJobs(fMan('B', 100)), capacity: 2, preview: fOk });
    assert.deepStrictEqual(absent.cost, { unit: 'cpu-seconds', value: 1 });
  });
});
