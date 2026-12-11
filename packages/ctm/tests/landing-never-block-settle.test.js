'use strict';
// @test-inputs: ../lib/landing/never-block-settle.js ../lib/landing/never-block.js ../lib/landing/fix-request.js ../lib/landing/failure-attribution.js ../lib/landing/intake.js ../lib/landing/queue.js
// The SETTLE half of the never-block
// acceptance story. Split out of `landing-never-block.test.js` under the file-size ratchet
// (`lint/file-size.config.json`, maxFileLines 1500): that file was at 1530 lines, the settle
// block is self-contained (nothing above it referenced `SCRATCH_TEST`/`gateLog`/`testIdentity`/`makeCase`,
// and nothing below it does), and the whole block moves with every test intact. The helpers below are
// VERBATIM from the source file — no test was rewritten in the move, and no assertion was touched.
//
// Tier: unit. `never-block-settle.js#settle` is the side-effecting half of `never-block.js#decide`; its
// deps are ALL injectable, so the revert / revert-conflict / fix-forward dispatches run against a scratch
// repository (`tests/helpers/landing-world.js#mkWorld`) with `buildRevert`/`enqueueRevert`/`recordVerdict`/
// `findCulprit`/`reproducesAt` stubbed — no gate, no scan, no queue job, no real landing.
//
// Every project directory below comes from the tree's own layout table (`tools/lib-repo-layout.js`), so the
// OSS export's `packages/ctm` resolves here exactly as this checkout's directory does — no directory name
// is ever spelled in this file (`tools/layout-literal-lint.js` fails a test that hardcodes one).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const never = require('../lib/landing/never-block');
const neverBlockSettle = require('../lib/landing/never-block-settle');
const fixRequest = require('../lib/landing/fix-request');
const intake = require('../lib/landing/intake');
const queue = require('../lib/landing/queue');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const CTM_DIR = projectDirs().ctm;

const {
  mkWorld, commitFile, runOk, landingDir, jobs, metricLines, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// --- moved verbatim from landing-never-block.test.js (the settle helpers) ---------------------------

const SCRATCH_TEST = `${CTM_DIR}/tests/never-block-scratch.test.js`;

// A gate log naming ONE failing test file, in the shape `train.parseLogFailures` reads.
function gateLog(file, reason) {
  return [
    '[test-gate] >>> ctm-tests',
    '[test-suite] FAILED (1 file(s)):',
    `  - ${file}: ${reason}`,
  ].join('\n');
}

function testIdentity(file, reason) {
  return { kind: 'test', phase: '', key: file, project: null, detail: [], reason, loadAttributed: false };
}

// ONE commit that writes `fileList` (each path a distinct new file). `commitFile` stages and commits a
// single file per commit; a member that has to "touch" several files to the path attribution needs them
// in ONE commit, because `never-block-settle.js#pathTouchersFromLog` maps a path to a member by that
// member's TIP commit (`byTip`), never by every commit the range happens to contain.
function commitFiles(repo, fileList, message) {
  for (const file of fileList) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), `${message}: ${file}\n`);
  }
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', message]);
  return runOk(repo, ['rev-parse', 'HEAD']).trim();
}

// One scratch world with `memberCount` landed commits, the LAST of which touches `SCRATCH_TEST`.
// Returns the settle inputs with every side effect stubbed.
function makeCase({ memberCount = 2, touchScratch = true } = {}) {
  const world = mkWorld();
  const tips = [];
  for (let index = 0; index < memberCount; index += 1) {
    const file = index === memberCount - 1 && touchScratch ? SCRATCH_TEST : `${CTM_DIR}/tests/filler-${index}.test.js`;
    tips.push(commitFile(world.repo, file, `run ${index}\n`, `member ${index}`));
  }
  const reason = 'the scratch case';
  const members = tips.map((tip, index) => ({
    id: `job-${index}`, jobId: `job-${index}`, tip, job: { id: `job-${index}`, kind: 'submit', state: 'landed', title: `member ${index}` },
  }));
  const calls = { enqueueRevert: 0, record: [], buildRevert: 0, findCulprit: [], reproducesAt: 0 };
  const rowCalls = [];
  const deps = {
    buildRevert: async () => { calls.buildRevert += 1; return { ok: true, commit: 'a'.repeat(40), ref: 'refs/heads/land-revert/job-0', branch: 'land-revert/job-0', tree: 'b'.repeat(40) }; },
    enqueueRevert: () => { calls.enqueueRevert += 1; return { id: 'job-revert' }; },
    // The injected recorder takes ONE culprit member (never a fan-out list).
    recordVerdict: (ctx, culpritMember) => { calls.record.push(culpritMember ? [culpritMember.id] : []); },
    findCulprit: async () => { calls.findCulprit.push(fs.existsSync(fixRequest.fixRequestsDir(landingDir(world)))); return { reason: 'found', culprit: 'c'.repeat(40), index: 0, runs: 1, seconds: 0.5 }; },
    reproducesAt: async () => { calls.reproducesAt += 1; return { reproduced: true, identity: { kind: 'test', phase: '', key: SCRATCH_TEST }, runs: 1, seconds: 0.5, reason: 'reproduced' }; },
    nowMs: Date.now(),
  };
  const args = {
    ctx: { root: landingDir(world), cwd: world.repo },
    due: { target: 'main', tip: tips[tips.length - 1], base: world.base, config: { regenerate: [] } },
    logText: gateLog(SCRATCH_TEST, reason),
    base: world.base,
    members,
    diagnosis: { identities: [testIdentity(SCRATCH_TEST, reason)], triaged: { skipped: null } },
    jobId: 'verify-main-abc',
    row: (entry) => { rowCalls.push(entry); return entry; },
    deps,
  };
  return { world, calls, rowCalls, args };
}

describe('settle writes one never_block row and dispatches without a scan-side revert', () => {
  test('exactly one never_block row per settle call', async () => {
    const { world, args } = makeCase();
    const result = await neverBlockSettle.settle(args);
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].target, 'main');
    assert.strictEqual(rows[0].action, result.action);
    assert.strictEqual(result.reason, `never_block_${result.action}`);
  });

  test('the revert path enqueues exactly one revert', async () => {
    const { calls, args, world } = makeCase({ memberCount: 2, touchScratch: true });
    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'revert');
    assert.strictEqual(calls.buildRevert, 1);
    assert.strictEqual(calls.enqueueRevert, 1);
    assert.strictEqual(result.job, 'job-revert');
    // The verdict goes on the CULPRIT only — the scratch file is touched by the last member,
    // which is the one the decision blamed.
    assert.deepStrictEqual(calls.record, [['job-1']], 'one record, on the culprit job');
    assert.deepStrictEqual(metricLines(world).filter((line) => line.event === 'never_block').map((line) => line.action), ['revert']);
  });

  // An incident shape: a revert must also RESTORE the quarantine rows its fix's releases lifted (the
  // ledger edit rides an ISOLATED companion job, never the revert's own commit). The two readers are
  // injected, so this pins the WIRING (the revert's commit/tip, the culprit job, the row and the return).
  test('a revert re-quarantines the rows its fix released in a companion job, and the row names it', async () => {
    const { args, world, calls } = makeCase({ memberCount: 2, touchScratch: true });
    const restored = { ledger: `${CTM_DIR}/tests/quarantine.json`, entry: { file: SCRATCH_TEST, test: 'the scratch case' } };
    const seen = { rows: [], opts: null };
    args.deps.releasedRowsDependingOn = (workdir, { commit }) => { seen.rows.push(commit); return [restored]; };
    args.deps.reintroduceReleased = async (root, workdir, opts) => { seen.opts = opts; return [{ id: 'job-requarantine' }]; };
    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'revert');
    assert.strictEqual(calls.enqueueRevert, 1);
    // The readers are handed the CULPRIT's commit and the REVERT's own tip (what the companion sits on).
    assert.deepStrictEqual(seen.rows, [args.members[1].tip]);
    assert.strictEqual(seen.opts.tip, 'a'.repeat(40));
    assert.strictEqual(seen.opts.revertJobId, 'job-1');
    assert.deepStrictEqual(seen.opts.rows, [restored]);
    assert.deepStrictEqual(result.reintroduced, ['job-requarantine']);
    const row = metricLines(world).find((line) => line.event === 'never_block');
    assert.deepStrictEqual(row.reintroduced, ['job-requarantine']);
  });

  test('a revert with nothing released beside it names no companion (the row omits `reintroduced`)', async () => {
    const { args, world } = makeCase({ memberCount: 2, touchScratch: true });
    const seen = { calls: 0 };
    args.deps.releasedRowsDependingOn = () => [];
    args.deps.reintroduceReleased = async () => { seen.calls += 1; return []; };
    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'revert');
    assert.strictEqual(seen.calls, 0, 'nothing to restore, so the builder is never called');
    assert.ok(!('reintroduced' in result), JSON.stringify(result));
    const row = metricLines(world).find((line) => line.event === 'never_block');
    assert.ok(!('reintroduced' in row), JSON.stringify(row));
  });

  test('a red naming a test file TWO members touched QUARANTINES it and names the touchers on the request', async () => {
    // This case was REBASED, deliberately. It used to prove "a red that NAMES a test file still
    // reaches the code-red branch" via the `skipped` guard — but the guard's own premise was the veto that is now
    // removed: a test file the range TOUCHED was not quarantinable, so the red escalated. That is exactly
    // the shape (a test file TWO members touched) that sat red for a long time. Step
    // 2's fast revert already ran above and named no single offender, so the red is main's debt: it
    // quarantines, and the fix request NAMES both touchers so the fixer knows whose change to look at.
    //
    // The `run_unresolved` branch is NARROWED, not deleted — it now answers only a FILE-LESS test unit,
    // which no gate transcript can name (`landing-never-block.test.js` proves that reachability directly).
    const world = mkWorld();
    const tipA = commitFile(world.repo, SCRATCH_TEST, 'a\n', 'member 0');
    const tipB = commitFile(world.repo, SCRATCH_TEST, 'b\n', 'member 1');
    const record = [];
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tipB, base: world.base, config: { regenerate: [] } },
      logText: gateLog(SCRATCH_TEST, 'the scratch case'),
      base: world.base,
      members: [
        { id: 'job-0', jobId: 'job-0', tip: tipA, job: { id: 'job-0' } },
        { id: 'job-1', jobId: 'job-1', tip: tipB, job: { id: 'job-1' } },
      ],
      diagnosis: {
        identities: [testIdentity(SCRATCH_TEST, 'the scratch case')],
        triaged: { skipped: 'the base rerun did not finish for x' },
      },
      jobId: 'verify-main-abc',
      row: (entry) => entry,
      deps: {
        recordVerdict: (ctx, member) => { record.push(member ? [member.id] : []); },
        findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
        reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
      },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantined');
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    assert.strictEqual(requests[0].units.length, 1, 'the request carries the failing test file');
    // The request names the touchers of the quarantined file — BOTH members (order is the git log's,
    // newest commit first, so sort before comparing).
    assert.deepStrictEqual([...requests[0].members].sort(), ['job-0', 'job-1']);
    assert.strictEqual(result.fixRequest, requests[0].id);
    assert.deepStrictEqual(record, [], 'a multi-toucher red records no verdict (no sole culprit)');
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'quarantine');
  });

  test('a test already in the tip ledger → already_quarantined + ledgerNotHonoured, never fix_forward', async () => {
    // The red is quarantined by the decision, but the entry is ALREADY in the tip ledger, so
    // `buildQuarantineCommit` refuses with `duplicate_entries`. Read as a bare refusal, that is how 15
    // `quarantine_refused:exists` rows piled up on one landed job the runner was not honouring. It is now
    // an `already_quarantined` SUCCESS: the entries ride out on the row as `ledgerNotHonoured`, the
    // `quarantine_fix` request is still written, and the action is never `fix_forward`.
    const world = mkWorld();
    // Two members, NEITHER of whom touches the failing file: step 2's fast revert cannot fire, so the red
    // reaches the quarantine branch.
    const tipA = commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member 0');
    const tipB = commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member 1');
    const ledger = `${CTM_DIR}/tests/quarantine.json`;
    // Seed the CTM ledger AT THE TIP with the very entry the decision will want to add. The row is IN
    // DATE — that is the only case this claim is about: a row the runner can actually honour. A LAPSED
    // row stops covering its red and is RENEWED instead, never read as coverage (pinned in
    // landing-auto-quarantine.test.js).
    commitFile(world.repo, ledger, `${JSON.stringify({
      entries: [{
        file: 'tests/never-block-scratch.test.js',
        test: 'the scratch case',
        evidence: 'landing log verify-main-abc.log: failed on abc',
        owner: 'land-verifier',
        created: '2026-11-21',
        expires: '2099-01-01',
      }],
    }, null, 2)}\n`, 'seed ledger');
    const tip = runOk(world.repo, ['rev-parse', 'HEAD']).trim();
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, base: world.base, config: { regenerate: [] } },
      logText: gateLog(SCRATCH_TEST, 'the scratch case'),
      base: world.base,
      members: [
        { id: 'job-0', jobId: 'job-0', tip: tipA, job: { id: 'job-0' } },
        { id: 'job-1', jobId: 'job-1', tip: tipB, job: { id: 'job-1' } },
      ],
      diagnosis: { identities: [testIdentity(SCRATCH_TEST, 'the scratch case')], triaged: { skipped: null } },
      jobId: 'verify-main-abc',
      row: (entry) => entry,
      deps: { recordVerdict: () => null },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'already_quarantined');
    assert.deepStrictEqual(result.ledgerNotHonoured, ['tests/never-block-scratch.test.js\tthe scratch case']);
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'quarantine');
    assert.strictEqual(rows[0].reason, 'already_quarantined');
    assert.deepStrictEqual(rows[0].ledgerNotHonoured, ['tests/never-block-scratch.test.js\tthe scratch case']);
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    // ...and the request carries the unhonoured entries as its advisory, so the fixer sees what the runner
    // is ignoring (`advisory` is the record's one free-form annotation seam — fix-request.js is not ours).
    assert.deepStrictEqual(requests[0].advisory, { ledgerNotHonoured: ['tests/never-block-scratch.test.js\tthe scratch case'] });
  });

  test('a FENCE-ADVANCE settle does NOT emit ledgerNotHonoured for a normalized match', async () => {
    // The advancing twin of the tip-ledger case above. Identical world (the run spells the file
    // CTM_DIR-prefixed, the ledger row project-relative), but the fence ADVANCED (`fence-decision.js` proved
    // every identity covered after normalization), so the runner DID honour its ledger and the ledger advisory
    // is a false alarm. The red still rides the fix request (reds stay visible in fix-requests). The row
    // is IN DATE: a LAPSED one is no longer coverage at all, so it is RENEWED (landing-auto-quarantine.test.js).
    const world = mkWorld();
    const tipA = commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member 0');
    const tipB = commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member 1');
    const ledgerEntry = { file: 'tests/never-block-scratch.test.js', test: 'the scratch case', evidence: 'landing log verify-main-abc.log: failed on abc', owner: 'reviewer', created: '2026-11-21', expires: '2099-01-01' };
    commitFile(world.repo, `${CTM_DIR}/tests/quarantine.json`, `${JSON.stringify({ entries: [ledgerEntry] }, null, 2)}\n`, 'seed ledger');
    const tip = runOk(world.repo, ['rev-parse', 'HEAD']).trim();
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip, base: world.base, config: { regenerate: [] } },
      logText: gateLog(SCRATCH_TEST, 'the scratch case'),
      base: world.base,
      members: [
        { id: 'job-0', jobId: 'job-0', tip: tipA, job: { id: 'job-0' } },
        { id: 'job-1', jobId: 'job-1', tip: tipB, job: { id: 'job-1' } },
      ],
      diagnosis: { identities: [testIdentity(SCRATCH_TEST, 'the scratch case')], triaged: { skipped: null } },
      jobId: 'verify-main-abc', debt: true, fence: 'advance_no_new', row: (entry) => entry, deps: { recordVerdict: () => null },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'already_quarantined');
    assert.strictEqual(result.fence, 'advance_no_new', 'the row names the advance that produced it');
    assert.strictEqual(result.ledgerNotHonoured, undefined, 'a normalized match is honoured — no advisory');
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].fence, 'advance_no_new');
    assert.strictEqual('ledgerNotHonoured' in rows[0], false, 'the metric row omits it too');
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    assert.ok(!requests[0].advisory || !('ledgerNotHonoured' in requests[0].advisory), 'no false-alarm advisory on the request');
  });

  test('a red with NO test unit is never code_red — fix_forward/main_red_no_units, no file-less request', async () => {
    // The 19 h window opened 14 code-red requests and NOT ONE named a failing test file, so a
    // fixer was handed a red it could not see the shape of. "A `code_red` request with zero test-file
    // units is a bug, not an escalation." The decision degrades to `fix_forward`/`main_red_no_units`;
    // `settle` still writes its ONE `never_block` row — the red stays visible (a DEGRADATION, never a
    // silent success) — and no `code_red` file is written.
    const { calls, args, world } = makeCase({ memberCount: 2, touchScratch: false });
    args.logText = '[test-gate] >>> ctm-tests';
    args.diagnosis = { identities: [], triaged: { skipped: 'the base rerun did not finish for x' } };
    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'fix_forward');
    assert.strictEqual(result.decision, 'main_red_no_units');
    const requests = await fixRequest.readFixRequests(args.ctx.root);
    for (const request of requests) {
      assert.notStrictEqual(request.kind, 'code_red', `no file-less code_red request may exist: ${JSON.stringify(request)}`);
    }
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'fix_forward', 'never a hold');
    assert.strictEqual(rows[0].reason, 'main_red_no_units', 'the row names why — never swallowed');
    assert.deepStrictEqual(calls.record, [], 'no member is blamed for a red that named nothing');
  });

  test('a held run with an EMPTY identity diff still quarantines the test files it NAMED', async () => {
    // The base classification proved every failing file already red
    // at V (an EMPTY new-identity diff), but the run's OWN log still named them. `selectUnits` narrowed the
    // empty diff to `units: []`, so `decide` fell to `fix_forward`/`main_red_no_units` and a fix request
    // was written with ZERO units and no quarantine. The owner's rule wants every verifier
    // FAIL identity quarantined promptly, and no member in V..tip is the offender (the red predates the
    // range), so the settle takes debt mode's breadth — the run's WHOLE unit set — and its no-revert rule;
    // the red quarantines its two named files instead of degrading to a units-less fix request.
    const files = [`${CTM_DIR}/tests/never-block-scratch-a.test.js`, `${CTM_DIR}/tests/never-block-scratch-b.test.js`];
    const world = mkWorld();
    const tips = [
      commitFile(world.repo, files[0], 'a\n', 'member 0'),
      commitFile(world.repo, files[1], 'b\n', 'member 1'),
    ];
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tips[1], base: world.base, config: { regenerate: [] } },
      logText: [
        '[test-gate] >>> ctm-tests',
        `[test-suite] FAILED (${files.length} file(s)):`,
        ...files.map((file) => `  - ${file}: the scratch case`),
      ].join('\n'),
      base: world.base,
      members: tips.map((tip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip, job: { id: `job-${index}` } })),
      // The exact shape `classifiedNewIdentities` hands the held path: triage RAN (skipped null) and named
      // nothing NEW — every file is main's debt at V — yet the run itself named both files.
      diagnosis: { identities: [], triaged: { skipped: null } },
      jobId: 'verify-main-111111111111',
      row: (entry) => entry,
      deps: {
        quarantine: async () => ({ jobId: 'job-quarantine' }),
        recordVerdict: () => null,
        findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
        reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
      },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantined');
    assert.strictEqual(result.job, 'job-quarantine');
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    assert.deepStrictEqual(
      [...new Set(requests[0].units.map((unit) => unit.file))].sort(),
      [...files].sort(),
      'the request names BOTH test files the run named — never zero units',
    );
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'quarantine', 'an empty diff over a run that named files is never main_red_no_units');
  });

  test('a held run with an EMPTY identity diff and only a LINT identity quarantines the phase entry', async () => {
    // The sibling of the empty-diff case above. The owner's rule wants EVERY verifier FAIL identity — test,
    // lint, ratchet, phase — quarantined promptly, ratchet failures included. The case above proved the TEST-unit
    // half; this is the LINT/phase half. The shape is the SAME one
    // the case above describes: triage RAN (`triaged.skipped` null) and named nothing NEW vs V (an EMPTY identity
    // diff — the base replay already reproduced this lint), yet the run's OWN log still named the lint
    // command. `debtBreadthFor` used to require ≥1 `test` unit, so this run narrowed to `units: []`,
    // `decide` fell to `fix_forward`/`main_red_no_units`, and fix request 0000000000000000 was written with
    // ZERO units and no quarantine (the degradation the advisory-scan case used to pin — now overruled). Widened, it takes
    // debt mode's breadth and quarantines the lint identity as a `phase:<phase>` WHOLE-PHASE ledger entry
    // (`quarantineEntriesOf`), exactly the plan the FAIL-advance (debt) path produces.
    const world = mkWorld();
    const tips = [
      commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member 0'),
      commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member 1'),
    ];
    let plan = null;
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tips[1], base: world.base, config: { regenerate: [] } },
      logText: [
        '[test-gate] >>> ctm-lint',
        '[lint-parallel] FAIL node tools/file-size-lint.js',
        '  - lib/a.js:1 too big',
      ].join('\n'),
      base: world.base,
      members: tips.map((tip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip, job: { id: `job-${index}` } })),
      // The exact shape `classifiedNewIdentities` hands the held path: triage RAN and named nothing NEW
      // (the lint was already red at V), yet the run itself named the lint command.
      diagnosis: { identities: [], triaged: { skipped: null } },
      jobId: 'verify-main-lint-only',
      row: (entry) => entry,
      deps: {
        quarantine: async ({ decision }) => { plan = decision.entries; return { jobId: 'job-quarantine' }; },
        recordVerdict: () => null,
        findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
        reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
      },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantined');
    assert.strictEqual(result.job, 'job-quarantine');
    // The plan the executor is handed is the WHOLE-PHASE entry the owner's rule asks for — never `main_red_no_units`.
    assert.deepStrictEqual(plan, [{ file: 'phase:ctm-lint', test: 'node tools/file-size-lint.js', evidenceHint: null }]);
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    const listed = requests[0].units;
    assert.strictEqual(listed.length, 1, 'the request names the lint identity — never zero units');
    assert.strictEqual(listed[0].kind, 'lint');
    assert.match(listed[0].identityKey, /ctm-lint/, 'the lint identity keeps its phase');
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'quarantine', 'a lint-only empty-diff held run is never main_red_no_units');
    assert.strictEqual(rows[0].reason, 'quarantined');
  });

  test('a >8-file red quarantines EVERY failing test file, none truncated', async () => {
    // `landing.triage.maxFiles` defaults to 8, so a gate that names more files than that SKIPS the base
    // rerun and lands in `unresolvedFailing` (triage.js). The fix request must carry the
    // files — so the request names all 12, not a truncated head of them. The earlier damage was requests that
    // named no file at all; the failure mode just next to it is one that names only the first few.
    //
    // The ACTION was REBASED, deliberately: the twelve files are quarantinable whatever touched
    // them, so this red quarantines all twelve instead of opening a code-red request. That is the whole
    // point of the change — an earlier wide red quarantined none of its failing units; this one takes all 12. The
    // request the quarantine writes still names every file (that rule is unchanged), which is what this case pins.
    const files = Array.from({ length: 12 }, (_, index) => `${CTM_DIR}/tests/wide-${String(index).padStart(2, '0')}.test.js`);
    const world = mkWorld();
    const tips = [
      commitFiles(world.repo, files.slice(0, 6), 'member 0'),
      commitFiles(world.repo, files.slice(6), 'member 1'),
    ];
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tips[1], base: world.base, config: { regenerate: [] } },
      logText: [
        '[test-gate] >>> ctm-tests',
        `[test-suite] FAILED (${files.length} file(s)):`,
        ...files.map((file) => `  - ${file}: the wide case`),
      ].join('\n'),
      base: world.base,
      members: tips.map((tip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip, job: { id: `job-${index}` } })),
      diagnosis: {
        identities: files.map((file) => testIdentity(file, 'the wide case')),
        // Exactly the record `triageFailures` writes when it skips the rerun: `failing.length > maxFiles`.
        triaged: { skipped: `${files.length} failing files > triage.maxFiles 8` },
      },
      jobId: 'verify-main-wide',
      row: (entry) => entry,
      deps: {
        recordVerdict: () => null,
        findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
        reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
      },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantined');
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    assert.deepStrictEqual(
      [...new Set(requests[0].units.map((unit) => unit.file))].sort(),
      [...files].sort(),
      'the request names EVERY failing test file — all 12, none truncated',
    );
    assert.ok(requests[0].units.every((unit) => unit.kind === 'test'), 'each unit is a test-file unit');
    assert.strictEqual(requests[0].id, fixRequest.requestId(requests[0].kind, requests[0].units));
  });

  test('buildRevert says revert_conflict → a fix_forward request, no enqueueRevert', async () => {
    const { calls, args } = makeCase({ memberCount: 2, touchScratch: true });
    args.deps.buildRevert = async () => ({ ok: false, reason: 'revert_conflict', paths: [SCRATCH_TEST] });
    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'fix_forward');
    assert.strictEqual(result.decision, 'revert_conflict');
    assert.strictEqual(calls.enqueueRevert, 0);
    const requests = await fixRequest.readFixRequests(args.ctx.root);
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].kind, 'fix_forward');
  });

  test('buildRevert refusing a ledger-only culprit records `ledger_only`, not `revert_conflict`', async () => {
    // `auto-revert.js#buildRevert` refuses BEFORE any git work when the culprit commit touched ONLY
    // a ledger file, with its own `reason: 'ledger_only'`. That refusal is not a CONFLICT (nothing was
    // attempted and nothing exists to reconcile), so the row must name it accurately. `decide`'s step-2
    // guard already keeps such a candidate from becoming a revert decision, so this is the defensive arm.
    const { calls, args, world } = makeCase({ memberCount: 2, touchScratch: true });
    args.deps.buildRevert = async () => ({ ok: false, reason: 'ledger_only' });
    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'fix_forward');
    assert.strictEqual(result.decision, 'ledger_only', 'the row names the refusal by its own reason');
    assert.strictEqual(calls.enqueueRevert, 0, 'no revert is enqueued');
    const requests = await fixRequest.readFixRequests(args.ctx.root);
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].kind, 'fix_forward');
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].reason, 'ledger_only');
  });

  test('the advisory scan runs AFTER the fix-forward request is written and never enqueues a revert', async () => {
    // This case's FIXTURE was REBASED, deliberately — the claim is untouched. It used to reach the
    // fix-forward/advisory path with a LINT-only log and an EMPTY identity diff (`triaged.skipped: null`)
    // — exactly the shape that now QUARANTINES (the lint-only case above; the owner's rule: every verifier FAIL identity — test,
    // lint, ratchet, phase — is quarantined promptly). A quarantine runs NO advisory scan, so that
    // fixture can no longer carry this case's ordering claim.
    //
    // The claim itself is unchanged and still real: when `decide` commits to `fix_forward`, the request is
    // written FIRST and only then does the advisory scan run (`never-block-settle.js#executeDecision`'s
    // `else` arm → `advisoryScan`), and it never enqueues a revert. The fixture now reaches that arm the
    // way a real log still can once quarantine-first is in force: the triage is SKIPPED (`unrunnable` —
    // the base rerun did not finish), so `debtBreadthFor` leaves the run untouched (a skipped
    // classification judges nothing) and the lint identity is narrowed away, leaving `decide` to degrade
    // to the `main_red_no_units` fix-forward — while the lint identity stays in `identitiesAll`, so
    // `runnable` is non-empty and the advisory scan has a subject.
    const { calls, args } = makeCase({ memberCount: 2, touchScratch: true });
    args.logText = [
      '[test-gate] >>> ctm-lint',
      '[lint-parallel] FAIL node tools/file-size-lint.js',
      '  - lib/a.js:1 too big',
    ].join('\n');
    args.diagnosis = { identities: [], triaged: { skipped: 'the base rerun did not finish for lib/a.js' } };
    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'fix_forward');
    // A red that names no `test` unit degrades to `main_red_no_units` — same fix-forward, same
    // `main_red` request kind, narrower reason.
    assert.strictEqual(result.decision, 'main_red_no_units');
    assert.strictEqual(calls.findCulprit.length, 1);
    assert.strictEqual(calls.findCulprit[0], true, 'the request existed before findCulprit was called');
    assert.strictEqual(calls.enqueueRevert, 0);
    const requests = await fixRequest.readFixRequests(args.ctx.root);
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].kind, 'main_red');
    assert.strictEqual(requests[0].advisory.reason, 'found');
    assert.strictEqual(result.reason, 'never_block_fix_forward');
    // A red that narrows to no single toucher records no verdict (the request is the whole side effect).
    assert.deepStrictEqual(calls.record, [], 'no sole toucher, so no verdict record');
  });

  test('quarantine with no executor writes a quarantine_fix request and says so', async () => {
    // The real executor is wired in by default; this case keeps the earlier fallback's meaning by
    // switching that executor off. `settle` reads the flag at call time, so the env var set
    // here decides — and it is restored in `finally` (hygiene: never leave `process.env` changed).
    const prior = process.env.LAND_AUTO_QUARANTINE;
    process.env.LAND_AUTO_QUARANTINE = '0';
    try {
      const { args, world } = makeCase({ memberCount: 2, touchScratch: false });
      const result = await neverBlockSettle.settle(args);
      assert.strictEqual(result.action, 'fix_forward');
      assert.strictEqual(result.decision, 'quarantine_unavailable');
      assert.deepStrictEqual(metricLines(world).filter((line) => line.event === 'never_block').map((line) => line.action), ['fix_forward']);
      const requests = await fixRequest.readFixRequests(args.ctx.root);
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(requests[0].kind, 'quarantine_fix');
    } finally {
      if (prior === undefined) delete process.env.LAND_AUTO_QUARANTINE;
      else process.env.LAND_AUTO_QUARANTINE = prior;
    }
  });
});

// --- Export-layout relay units (a green-main policy) --------------------
//
// The fix request the queue wrote for a red carried NONE of the
// four export-layout reds the verifier named, so nothing reached the quarantine ledger.
// `failure-attribution.js#exportLayoutUnits` mints one
// `kind:'test'` unit PER file its section opens, but keys every one of them by the PHASE identity
// (`phase\u0000export-layout\u0000export-layout`) rather than by the file — and `selectUnits` narrowed against
// `diagnosis.identities`, which is only ever spelled `test\u0000<file>`, so a phase-keyed unit could never
// match and all of them were dropped on the non-debt path (the debt path keeps `all.units` unfiltered,
// which is why a FAIL-advance quarantined them but an ordinary new-failure run did not).
describe('an export-layout relay unit survives settle (every verifier FAIL identity is quarantined)', () => {
  test('a NON-debt FAIL whose log names two export-layout files carries both as request units, phase export-layout', async () => {
    const tools = `${CTM_DIR}/tests/export-layout-settle-scratch.test.js`;
    const files = [`${CTM_DIR}/tests-e2e/export-alpha.test.js`, `${CTM_DIR}/tests-e2e/export-beta.test.js`];
    // The real shape: a runner row under a tools phase (so the classification has something NEW to name,
    // which is what makes this the ORDINARY non-debt path) and an `export-layout` section naming two files,
    // relayed the way `tools/test-gate.sh` prints it.
    const logText = [
      '[test-gate] >>> ctm-tests',
      '[test-suite] FAILED (1 file(s)):',
      `  - ${tools}: the tools case`,
      '[test-gate] >>> export-layout',
      `export-layout: ${files[0]} fails in the export layout as packages/ctm/tests-e2e/export-alpha.test.js (pass 0, fail 1; exit 1; tap no-plan)`,
      'export-layout:   not ok 1 - the exported alpha case',
      `export-layout: ${files[1]} fails in the export layout as packages/ctm/tests-e2e/export-beta.test.js (pass 0, fail 1; exit 1; tap no-plan)`,
      'export-layout:   not ok 2 - the exported beta case',
      '[test-gate] FAIL  export-layout (exit 1, 10s wall)',
    ].join('\n');
    const world = mkWorld();
    // Two members, NEITHER of whom touches a red file: no single culprit, so the red quarantines.
    const tips = [
      commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member a'),
      commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member b'),
    ];
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tips[1], base: world.base, config: { regenerate: [] } },
      logText,
      base: world.base,
      members: tips.map((tip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip, job: { id: `job-${index}` } })),
      // The classification RAN (`skipped` null) and named the TOOLS red — the ordinary `new_failure` path,
      // never debt mode (whose breadth would keep the relays for a different reason).
      diagnosis: { identities: [testIdentity(tools, 'the tools case')], triaged: { skipped: null } },
      jobId: 'verify-main-settle-export',
      row: (entry) => entry,
      deps: {
        quarantine: async () => ({ jobId: 'job-quarantine' }),
        recordVerdict: () => null,
        findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
        reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
      },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantined');
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].kind, 'quarantine_fix');
    const exportUnits = requests[0].units.filter((unit) => unit.phase === 'export-layout');
    assert.deepStrictEqual(
      exportUnits.map((unit) => unit.file).sort(),
      [...files].sort(),
      'BOTH export-layout relay files are named — none dropped by the new-vs-V filter',
    );
    assert.ok(exportUnits.every((unit) => unit.kind === 'test'), 'each relay is a test-file unit');
    assert.ok(
      exportUnits.every((unit) => unit.identityKey === 'phase\u0000export-layout\u0000export-layout'),
      'the relay keeps the phase identity key the reconciler also mints (one red, one record)',
    );
  });

  test('an ordinary tools red is unchanged — exactly its own test unit, no phantom relay', async () => {
    // The phase exemption narrows to export-layout relays: `landing-never-block.test.js`/this file's two-toucher
    // and empty-diff cases pin the same single-unit shape from other angles; this asserts the REQUEST carries exactly
    // the tools unit and nothing with a phase key, i.e. the exemption did not widen the unit set.
    const world = mkWorld();
    const tips = [
      commitFile(world.repo, SCRATCH_TEST, 'a\n', 'member 0'),
      commitFile(world.repo, SCRATCH_TEST, 'b\n', 'member 1'),
    ];
    const result = await neverBlockSettle.settle({
      ctx: { root: landingDir(world), cwd: world.repo },
      due: { target: 'main', tip: tips[1], base: world.base, config: { regenerate: [] } },
      logText: gateLog(SCRATCH_TEST, 'the scratch case'),
      base: world.base,
      members: tips.map((tip, index) => ({ id: `job-${index}`, jobId: `job-${index}`, tip, job: { id: `job-${index}` } })),
      diagnosis: { identities: [testIdentity(SCRATCH_TEST, 'the scratch case')], triaged: { skipped: null } },
      jobId: 'verify-main-settle-tools-only',
      row: (entry) => entry,
      deps: {
        quarantine: async () => ({ jobId: 'job-quarantine' }),
        recordVerdict: () => null,
        findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
        reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
      },
    });
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.deepStrictEqual(
      requests[0].units.map((unit) => ({ kind: unit.kind, file: unit.file, identityKey: unit.identityKey })),
      [{ kind: 'test', file: SCRATCH_TEST, identityKey: `test\u0000ctm-tests\u0000${SCRATCH_TEST}` }],
      'the single tools unit, byte for byte — no phase-keyed relay added',
    );
  });
});

// --- an incident (stale-tip duplicate quarantines, fix request 0000000000000000) --------------
//
// The verifier FAILED the culprit, `decide()` (correctly) said `revert`, and the revert job was still
// landing when the verifier's walk handed it the STALE tips `1111111`, `2222222` and `3333333`. Each stale
// FAIL re-decided from scratch, could not see the revert — nothing asked "was this red already handled by a
// revert of a culprit inside base..tip that lands AHEAD of this tip?" — and each built its OWN quarantine
// commit for the same red. The probe (`lib/landing/revert-ahead.js`) asks exactly that, from `settle`,
// BEFORE `decide()`, and its hit writes the settle's one row and opens no quarantine, no fix request and no
// revert of its own. The jobs list and the ancestry probe are injected here; `decide()` is untouched.
describe('a revert of a member that lands AHEAD of the verified tip already owns the red', () => {
  const CULPRIT_JOB = 'job-1'; // the LAST member of `makeCase` — the one that touches SCRATCH_TEST

  test('(a) a LANDED revert ahead → one row (revert/revert_ahead), no quarantine and no fix request', async () => {
    const { world, args, calls, rowCalls } = makeCase({ memberCount: 2, touchScratch: true });
    const verifierTip = args.due.tip;
    // The revert of the culprit lands on the TARGET after the tip the verifier is looking at: main moves
    // ahead of `verifierTip`, so the revert's commit is an ancestor of the target head and NOT of the tip.
    const revertTip = commitFile(world.repo, `${CTM_DIR}/tests/filler-reverted.test.js`, 'reverted\n', 'revert member 1');
    assert.notStrictEqual(revertTip, verifierTip);
    let quarantineCalls = 0;
    args.deps.jobs = () => ([{
      id: 'job-revert',
      kind: 'revert',
      state: 'landed',
      tip: revertTip,
      train: revertTip,
      revertOf: {
        jobId: CULPRIT_JOB,
        commit: args.members[args.members.length - 1].tip,
        identities: [testIdentity(SCRATCH_TEST, 'the scratch case')],
      },
    }]);
    args.deps.quarantine = async () => { quarantineCalls += 1; return { jobId: 'job-quarantine' }; };
    args.deps.buildRevert = async () => { throw new Error('a revert-ahead hit builds no revert of its own'); };
    args.deps.enqueueRevert = () => { throw new Error('a revert-ahead hit enqueues no revert of its own'); };

    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'revert', JSON.stringify(result));
    assert.strictEqual(result.decision, 'revert_ahead');
    assert.strictEqual(result.job, 'job-revert', 'the row names the revert that owns this red');
    assert.strictEqual(result.fixRequest, null);
    assert.strictEqual(result.culpritJobId, CULPRIT_JOB, 'the culprit is the revertOf job, not a re-blame');
    assert.strictEqual(quarantineCalls, 0, 'no quarantine is opened');
    assert.deepStrictEqual(rowCalls.length, 1, 'exactly one row');
    const requests = await fixRequest.readFixRequests(args.ctx.root);
    assert.deepStrictEqual(requests, [], 'no fix request is written');
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'revert');
    assert.strictEqual(rows[0].reason, 'revert_ahead');
    assert.strictEqual(rows[0].job, 'job-revert');
    assert.strictEqual(rows[0].fixRequest, null);
    assert.strictEqual(rows[0].culpritJobId, CULPRIT_JOB);
    assert.ok(!('deferred' in rows[0]), 'a red the revert already owns is not a deferral');
    // It took no automatic action of its own, so it must not eat the rolling caps (`countActions`).
    assert.deepStrictEqual(never.countActions(rows, Date.now()), { lastHour: 0, lastDay: 0 });

    // The fixture distinguishes the two: the SAME red with NO revert job in the queue goes down today's
    // path — `decide()` names the toucher and one revert is enqueued.
    args.deps.jobs = () => [];
    args.deps.buildRevert = async () => ({ ok: true, commit: 'a'.repeat(40), ref: 'refs/heads/land-revert/job-1', branch: 'land-revert/job-1', tree: 'b'.repeat(40) });
    args.deps.enqueueRevert = () => { calls.enqueueRevert += 1; return { id: 'job-revert' }; };
    const withoutProbe = await neverBlockSettle.settle(args);
    assert.strictEqual(withoutProbe.action, 'revert');
    assert.notStrictEqual(withoutProbe.decision, 'revert_ahead', 'without a revert job to see, the probe is silent');
    assert.strictEqual(calls.enqueueRevert, 1, 'without the probe the verdict enqueues its own revert');
  });

  test('(b) a RUNNING revert whose commit is not in the tip history covers the red too', async () => {
    const { world, args } = makeCase({ memberCount: 2, touchScratch: true });
    const seen = [];
    let quarantineCalls = 0;
    args.deps.jobs = () => ([{
      id: 'job-revert',
      kind: 'revert',
      state: 'in_progress',
      tip: 'd'.repeat(40),
      revertOf: { jobId: CULPRIT_JOB, commit: args.members[args.members.length - 1].tip, identities: [testIdentity(SCRATCH_TEST, 'the scratch case')] },
    }]);
    args.deps.targetHead = 'e'.repeat(40);
    args.deps.isAncestor = (a, b) => { seen.push([a, b]); return false; };
    args.deps.quarantine = async () => { quarantineCalls += 1; return { jobId: 'job-quarantine' }; };

    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'revert', JSON.stringify(result));
    assert.strictEqual(result.decision, 'revert_ahead');
    assert.strictEqual(result.job, 'job-revert');
    assert.strictEqual(quarantineCalls, 0);
    // The probe asked the tip question with the RUNNING job's own commit — never landed, never in the tip.
    assert.deepStrictEqual(seen, [['d'.repeat(40), args.due.tip]]);
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].reason, 'revert_ahead');
    const requests = await fixRequest.readFixRequests(args.ctx.root);
    assert.deepStrictEqual(requests, []);
  });

  test('(d) a revert that landed INSIDE base..tip is not "ahead" — the verdict is today\'s revert', async () => {
    // The other half of "ahead": a revert already inside the verified tip's own history was visible to
    // `decide()` all along, so the probe must not claim it (the row would then suppress a verdict the run
    // legitimately reached). Its commit is an ancestor of the tip, and the ordinary path runs.
    const { args, calls } = makeCase({ memberCount: 2, touchScratch: true });
    args.deps.jobs = () => ([{
      id: 'job-revert',
      kind: 'revert',
      state: 'landed',
      tip: args.members[args.members.length - 1].tip,
      train: args.members[args.members.length - 1].tip,
      revertOf: { jobId: CULPRIT_JOB, commit: args.members[0].tip, identities: [testIdentity(SCRATCH_TEST, 'the scratch case')] },
    }]);
    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'revert');
    assert.notStrictEqual(result.decision, 'revert_ahead', JSON.stringify(result));
    assert.strictEqual(calls.buildRevert, 1, 'the ordinary revert path built its own revert');
    assert.strictEqual(calls.enqueueRevert, 1);
  });

  test('(c) a red the revert does NOT name is untouched — today\'s quarantine path still runs', async () => {
    // ALL-OR-NOTHING: the revert below handles a DIFFERENT file, so this red is not its business.
    const { world, args } = makeCase({ memberCount: 2, touchScratch: false });
    const verifierTip = args.due.tip;
    const revertTip = commitFile(world.repo, `${CTM_DIR}/tests/filler-reverted.test.js`, 'reverted\n', 'revert member 1');
    assert.notStrictEqual(revertTip, verifierTip);
    let plan = null;
    args.deps.jobs = () => ([{
      id: 'job-revert',
      kind: 'revert',
      state: 'landed',
      tip: revertTip,
      train: revertTip,
      revertOf: { jobId: CULPRIT_JOB, commit: args.members[args.members.length - 1].tip, identities: [testIdentity(`${CTM_DIR}/tests/other-red.test.js`, 'the other case')] },
    }]);
    args.deps.quarantine = async ({ decision }) => { plan = decision.entries; return { jobId: 'job-quarantine' }; };

    const result = await neverBlockSettle.settle(args);
    assert.strictEqual(result.action, 'quarantine', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantined');
    assert.strictEqual(result.job, 'job-quarantine');
    assert.deepStrictEqual(plan.map((entry) => entry.file), [SCRATCH_TEST], 'the whole red is quarantined as usual');
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'quarantine');
    assert.strictEqual(rows[0].reason, 'quarantined');
  });
});

// --- The pending phase-bisect mark (rule: main stays green) -------------------------------------------
//
// The incident: `land verify` gated main at a fixed tip, `tools/test-gate.sh` FAILED on a PHASE that
// printed no `[failure-code] X` line and named no file, and no reader claimed it. `never-block.js#decide`
// step 2 requires `!unattributable.length`, so such a red takes NO action — nothing can quarantine a
// phase (there is no ledger row for one) and nothing can name a single commit to revert — and main stays
// red until a session hand-fixes it. The fix is not to make `decide` act here (the phase-bisect costs
// minutes of gate time): `settle` MARKs the red with `bisect:{state:'pending', phase, identityKey, base,
// tip}` on its one `never_block` row and the search itself rides the runner's advisory pass
// (`phase-bisect.js#sweepPhaseBisects` — `tests/landing-phase-bisect.test.js`). These cases pin exactly
// WHEN the mark is written and prove no probe runs inside the synchronous settle.

// The identity key every reader spells for a phase red (`<kind>\0<phase>\0<key>`).
function phaseKeyOf(phase) {
  return `phase\u0000${phase}\u0000${phase}`;
}

// A gate log naming ONE failing PHASE and nothing attributable under it: no `  - <path>: ` violation row,
// no `[failure-code] X` line (the per-step fallback), no test row. `failure-attribution.js
// #unitsFromFailure` therefore pushes the phase identity to `unattributable` — the exact shape the
// unattributable check marks. The middle line is prose on purpose: it must not look like a violation row.
function uncodedPhaseLog(phase) {
  return [
    `[test-gate] >>> ${phase}`,
    `${phase}: the phase failed with no failure-code and no file row`,
    `[test-gate] FAIL  ${phase} (exit 1, 10s wall)`,
  ].join('\n');
}

describe('the pending phase-bisect mark on an unattributable, uncoded, non-lint phase red', () => {
  const UNCODED_PHASE = 'parity-ev1-core-alone';

  test('a 2-commit range writes bisect.state:pending on the one row, probes nothing and takes no revert', async () => {
    const { world, args, calls } = makeCase({ memberCount: 2, touchScratch: false });
    args.logText = uncodedPhaseLog(UNCODED_PHASE);
    // The classification RAN and named nothing NEW — the ordinary shape of an unattributable phase red.
    args.diagnosis = { identities: [], triaged: { skipped: null } };
    // The range COUNT is the ONE git read the mark needs. Record it, and report the 2-commit range.
    const range = { calls: [] };
    args.deps.countRange = (cwd, base, tip) => { range.calls.push([cwd, base, tip]); return 2; };
    // A probe is NEVER run inside the synchronous settle — a gate run in the verifier cycle is exactly
    // what `phase-bisect.js` exists to avoid. A tripwire proves it.
    args.deps.runPhase = () => { throw new Error('settle must not probe a phase'); };

    const result = await neverBlockSettle.settle(args);

    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.deepStrictEqual(rows[0].bisect, {
      state: 'pending',
      phase: UNCODED_PHASE,
      identityKey: phaseKeyOf(UNCODED_PHASE),
      base: world.base,
      tip: args.due.tip,
    });
    // The mark is a RECORD, not an action: `decide` still answers `fix_forward`/`main_red_no_units` and
    // nothing is reverted (there is no single commit it could name — that is the sweep's job).
    assert.strictEqual(result.action, 'fix_forward');
    assert.strictEqual(result.decision, 'main_red_no_units');
    assert.strictEqual(calls.buildRevert, 0, 'no revert is built');
    assert.strictEqual(calls.enqueueRevert, 0, 'no revert is enqueued');
    // It counted the range EXACTLY once, with the settle's own cwd/base/tip — never more.
    assert.deepStrictEqual(range.calls, [[world.repo, world.base, args.due.tip]]);
  });

  test('a ONE-commit range writes no mark — there is nothing to bisect', async () => {
    const { world, args } = makeCase({ memberCount: 1, touchScratch: false });
    args.logText = uncodedPhaseLog(UNCODED_PHASE);
    args.diagnosis = { identities: [], triaged: { skipped: null } };
    // No injected count: the REAL `git rev-list --first-parent` read is what answers here (1 commit).
    await neverBlockSettle.settle(args);
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.ok(!('bisect' in rows[0]), `a one-commit range is never marked: ${JSON.stringify(rows[0])}`);
  });

  test('a CODED phase red is attributable (phase-step code:<CODE>) — no mark', async () => {
    const { world, args } = makeCase({ memberCount: 2, touchScratch: false });
    // The export tool catches `OSS_BROWSER_SPLIT_PROOF` and prints this ONE column-0 line — the
    // per-step fallback reads it as `phase-step`/`code:OSS_BROWSER_SPLIT_PROOF`, so the red is NOT
    // unattributable and there is nothing for the bisect to do.
    args.logText = [
      '[test-gate] >>> export-layout',
      '[failure-code] OSS_BROWSER_SPLIT_PROOF',
      'export export: the browser split proof failed',
      '[test-gate] FAIL  export-layout (exit 1, 10s wall)',
    ].join('\n');
    args.diagnosis = { identities: [], triaged: { skipped: null } };
    args.deps.quarantine = async () => ({ jobId: 'job-quarantine' });

    const result = await neverBlockSettle.settle(args);
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.ok(!('bisect' in rows[0]), `a coded phase red writes no mark: ${JSON.stringify(rows[0])}`);
    assert.strictEqual(rows[0].units[0].kind, 'phase-step', JSON.stringify(rows[0].units));
    assert.strictEqual(result.action, 'quarantine', 'the coded red reached its quarantine ledger row');
  });

  test('a LINT-phase red is never bisected — the lint check short-circuits before the range count', async () => {
    const { world, args } = makeCase({ memberCount: 2, touchScratch: false });
    args.logText = uncodedPhaseLog('parity-lint');
    args.diagnosis = { identities: [], triaged: { skipped: null } };
    args.deps.quarantine = async () => ({ jobId: 'job-quarantine' });
    // A lint phase becomes a whole-phase `phase:<name>` ledger entry (`never-block.js#quarantineEntriesOf`),
    // so it needs no bisect — and the range is never even counted.
    const range = { calls: 0 };
    args.deps.countRange = () => { range.calls += 1; return 2; };

    const result = await neverBlockSettle.settle(args);
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.ok(!('bisect' in rows[0]), `a lint-phase red writes no mark: ${JSON.stringify(rows[0])}`);
    assert.strictEqual(range.calls, 0, 'a lint phase is skipped before the first-parent count');
    assert.strictEqual(result.action, 'quarantine');
  });
});

// -------------------------------------------------------------------------------------------------
// The probe-skip case.
//
// A release lifted `tests/curated-render-budget.test.js :: (file)` off main shortly
// after a quarantine of it. The file failed again in the next verify, but the base
// re-run EXCUSED it (`[test-suite] QUARANTINED (1), not hidden:` in
// the run log), so `triage.js#triageFailures` left it out of
// `newFailing`, `merge-first.js#newIdentities` never named it in `diagnosis.identities`, and the
// new-vs-V filter in `never-block-settle.js#selectUnits` DROPPED the unit — the metrics row's `units`
// named only `tests/release-baseline.test.js`, while the other row named both files. The released row stayed
// red and unquarantined.
//
// The rule these tests pin: while a row a release lifted is still STALE (24 h, `RELEASED_ROW_REQUARANTINE_MS`)
// and the tip's ledger does not carry it, its test unit is kept and re-quarantined; after the window the
// old behaviour (drop) is unchanged. The reader is git-only — no `quarantineOf.release` job record is
// consulted, exactly like `auto-revert.js#releasedRowsDependingOn`.
// -------------------------------------------------------------------------------------------------
describe('a recently released, still-red identity is kept by selectUnits', () => {
  const CURATED = `${CTM_DIR}/tests/curated-render-budget.test.js`;
  const BASELINE = 'tests/release-baseline.test.js';
  const LEDGER = `${CTM_DIR}/tests/quarantine.json`;
  // The ledger row's own spelling: PROJECT-relative, exactly the incident's store key
  // (`tests/curated-render-budget.test.js\t(file)`), while a unit's file is repo-relative.
  const CURATED_ROW_FILE = 'tests/curated-render-budget.test.js';

  const curatedUnit = () => ({
    kind: 'test', identityKey: 'test\u0000ctm-selected\u0000' + CURATED, phase: 'ctm-selected',
    file: CURATED, cases: [], paths: [CURATED],
  });
  const baselineUnit = () => ({
    kind: 'test', identityKey: 'test\u0000release-contracts\u0000' + BASELINE, phase: 'release-contracts',
    file: BASELINE, cases: [], paths: [BASELINE],
  });
  // The classification a real gate run handed the settle: only the NEW file is named.
  const diagnosis = () => ({ triaged: { skipped: null }, identities: [{ kind: 'test', phase: '', key: BASELINE }] });

  test('the released-beside-new shape: the released file is kept BESIDE the new one, and the ordinary drop still happens', () => {
    const kept = neverBlockSettle.selectUnits(
      { units: [baselineUnit(), curatedUnit()], unattributable: [] },
      diagnosis(),
      false,
      new Set([CURATED_ROW_FILE]),
    );
    assert.deepStrictEqual(kept.units.map((unit) => unit.file).sort(), [CURATED, BASELINE].sort());
    // The suffix rule: the ledger's project-relative spelling matches the unit's repo-relative file. A
    // DIFFERENT file in the same project is still dropped — the widening is per released row, not per
    // project.
    const other = { ...curatedUnit(), file: `${CTM_DIR}/tests/other.test.js`, identityKey: 'test\u0000ctm-selected\u0000' + `${CTM_DIR}/tests/other.test.js` };
    const narrow = neverBlockSettle.selectUnits(
      { units: [baselineUnit(), other], unattributable: [] },
      diagnosis(),
      false,
      new Set([CURATED_ROW_FILE]),
    );
    assert.deepStrictEqual(narrow.units.map((unit) => unit.file), [BASELINE]);
    // No released set at all is today's behaviour, byte for byte.
    const none = neverBlockSettle.selectUnits({ units: [baselineUnit(), curatedUnit()], unattributable: [] }, diagnosis());
    assert.deepStrictEqual(none.units.map((unit) => unit.file), [BASELINE]);
  });

  test('a release in the window is read from the target history; one older than 24 h is not', () => {
    const world = mkWorld();
    commitFile(world.repo, LEDGER, `${JSON.stringify({
      entries: [{
        file: CURATED_ROW_FILE, test: '(file)', evidence: 'tests/.deflake/curated.log 10/10 pass',
        owner: 'maintainer', created: '2026-11-01', expires: '2099-01-01',
      }],
    }, null, 2)}\n`, 'quarantine the curated case');
    // The auto-release commit, byte-for-byte the shape `auto-quarantine.js#buildQuarantineReleaseCommit`
    // writes (subject + `Released-By:` + one `Released:` line per removed row).
    commitFile(world.repo, LEDGER, '{"entries":[]}\n',
      `land: release 1 quarantined case(s) (auto)\n\nQuarantine-By: land-verifier\nReleased-By: land-verifier\nReleased: ${CURATED_ROW_FILE} :: (file)\n`);
    const tip = runOk(world.repo, ['rev-parse', 'HEAD']).trim();

    const fresh = neverBlockSettle.recentlyReleasedFiles(world.repo, { target: 'main', tip });
    assert.deepStrictEqual([...fresh], [CURATED_ROW_FILE], 'the release in the window names the lifted row');

    // 24 h LATER the same release is no longer evidence about today's tip: the reader says nothing, and
    // the unit is dropped exactly as it was before this change.
    const stale = neverBlockSettle.recentlyReleasedFiles(
      world.repo,
      { target: 'main', tip, now: Date.now() + neverBlockSettle.RELEASED_ROW_REQUARANTINE_MS + 60000 },
    );
    assert.deepStrictEqual([...stale], []);
    const dropped = neverBlockSettle.selectUnits(
      { units: [baselineUnit(), curatedUnit()], unattributable: [] },
      diagnosis(),
      false,
      stale,
    );
    assert.deepStrictEqual(dropped.units.map((unit) => unit.file), [BASELINE]);
  });

  test('a row the tip ledger still carries is NOT stale coverage — the release was undone', () => {
    const world = mkWorld();
    commitFile(world.repo, LEDGER, `${JSON.stringify({
      entries: [{ file: CURATED_ROW_FILE, test: '(file)', evidence: 'e', owner: 'maintainer', created: '2026-11-01', expires: '2099-01-01' }],
    }, null, 2)}\n`, 'quarantine the curated case');
    commitFile(world.repo, LEDGER, '{"entries":[]}\n',
      `land: release 1 quarantined case(s) (auto)\n\nReleased-By: land-verifier\nReleased: ${CURATED_ROW_FILE} :: (file)\n`);
    const release = runOk(world.repo, ['rev-parse', 'HEAD']).trim();
    // A later re-quarantine puts the row back: the red is covered again, so nothing is widened.
    commitFile(world.repo, LEDGER, `${JSON.stringify({
      entries: [{ file: CURATED_ROW_FILE, test: '(file)', evidence: 'e', owner: 'maintainer', created: '2026-11-01', expires: '2099-01-01' }],
    }, null, 2)}\n`, 're-quarantine the curated case');
    const tip = runOk(world.repo, ['rev-parse', 'HEAD']).trim();

    assert.deepStrictEqual([...neverBlockSettle.recentlyReleasedFiles(world.repo, { target: 'main', tip })], []);
    // ...and the release commit itself, read while IT is the tip, still names the row.
    assert.deepStrictEqual([...neverBlockSettle.recentlyReleasedFiles(world.repo, { target: 'main', tip: release })], [CURATED_ROW_FILE]);
  });
});

// The RUNNER'S OWN automatic write to a CLOSED target
// =================================================================================================
//
// `landing.intake=closed` on the target repository stops `never-block-settle.js` creating its automatic
// quarantine/regenerate jobs, so no `land-quarantine/*` or `land-regenerate/*` commit can reach
// `refs/heads/<target>` while the queue is closed. The gate IGNORES `landing.intakeallow` — those globs
// cover a HUMAN's final fix branch (a human's allow list is expected to name `land-quarantine*`), never the runner.
// With the write suppressed the fix request is left OPEN (the same fallback as `LAND_AUTO_QUARANTINE=0` /
// `LAND_AUTO_REGENERATE=0`), and the would-be action is recorded for `land status`.
//
// `settle`'s deps are ALL injectable, so the quarantine/regenerate dispatches run against a scratch
// repository (`tests/helpers/landing-world.js`) with the executor stubbed — no gate, no scan, no real
// landing. The one `git config` write is on the SCRATCH repository only. The "intake open" cases are the
// regression guard: with the switch unset the executor runs and no suppression row is written,
// byte-for-byte the behaviour before the intake switch.

// One settle input that reaches the `quarantine` dispatch: TWO members, both touching the failing file,
// so step 2's fast revert cannot fire (the two-member shape in `makeCase` above). The executor is stubbed so the
// case can count its invocations without spawning the real builder.
function quarantineCase() {
  const world = mkWorld();
  const tipA = commitFile(world.repo, SCRATCH_TEST, 'a\n', 'member 0');
  const tipB = commitFile(world.repo, SCRATCH_TEST, 'b\n', 'member 1');
  const calls = { quarantine: 0 };
  const args = {
    ctx: { root: landingDir(world), cwd: world.repo },
    due: { target: 'main', tip: tipB, base: world.base, config: { regenerate: [] } },
    logText: gateLog(SCRATCH_TEST, 'the closed-target scratch case'),
    base: world.base,
    members: [
      { id: 'job-0', jobId: 'job-0', tip: tipA, job: { id: 'job-0' } },
      { id: 'job-1', jobId: 'job-1', tip: tipB, job: { id: 'job-1' } },
    ],
    diagnosis: {
      identities: [testIdentity(SCRATCH_TEST, 'the closed-target scratch case')],
      triaged: { skipped: 'the base rerun did not finish for x' },
    },
    jobId: 'verify-main-abc',
    row: (entry) => entry,
    deps: {
      quarantine: async () => { calls.quarantine += 1; return { jobId: 'job-quarantine' }; },
      recordVerdict: () => null,
      findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
      reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
    },
  };
  return { world, args, calls };
}

// A lint red whose ONE violation path is owned by the scratch world's `landing.regenerate[]` entry
// (`gen/INDEX.txt`, see `tests/helpers/landing-world.js`), so `decide` reaches its first step → `regenerate`.
function regenerateCase() {
  const world = mkWorld();
  const config = JSON.parse(fs.readFileSync(path.join(world.repo, '.ctm.json'), 'utf8')).landing;
  const key = 'node tools/file-size-lint.js';
  const calls = { regenerate: 0 };
  const args = {
    ctx: { root: landingDir(world), cwd: world.repo },
    due: { target: 'main', tip: world.base, config },
    logText: [
      '[test-gate] >>> ctm-lint',
      `[lint-parallel] FAIL ${key}`,
      '  - gen/INDEX.txt:1 the derived file is stale',
    ].join('\n'),
    base: world.base,
    members: [],
    diagnosis: {
      identities: [{ kind: 'lint', phase: 'ctm-lint', key, detail: ['gen/INDEX.txt:1 the derived file is stale'] }],
      triaged: { skipped: null },
    },
    jobId: 'verify-main-auto-regenerate',
    row: (entry) => entry,
    deps: { regenerate: async () => { calls.regenerate += 1; return { jobId: 'job-regenerate' }; } },
  };
  return { world, args, calls };
}

describe('a CLOSED target suppresses the runner’s own automatic write', () => {
  test('an auto-quarantine is suppressed: no job, the fix request stays OPEN, the row is recorded, status names it', async () => {
    const { world, args, calls } = quarantineCase();
    runOk(world.repo, ['config', 'landing.intake', 'closed']);
    runOk(world.repo, ['config', 'landing.intakemessage', 'Frozen for the oss cutover.']);

    const result = await neverBlockSettle.settle(args);

    assert.strictEqual(calls.quarantine, 0, 'the automatic executor is never invoked');
    assert.strictEqual(result.action, 'fix_forward', JSON.stringify(result));
    assert.strictEqual(result.decision, 'quarantine_unavailable');
    assert.strictEqual(result.job, null, 'no quarantine job is enqueued');
    assert.ok(result.fixRequest, 'the fix request is left OPEN');
    assert.strictEqual(jobs(world).length, 0, 'nothing was added to the queue');

    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].id, result.fixRequest, 'the open request is the one the row names');

    const row = metricLines(world).find((line) => line.event === 'intake_suppressed');
    assert.ok(row, `an intake_suppressed row is recorded: ${JSON.stringify(metricLines(world))}`);
    assert.strictEqual(row.action, 'quarantine');
    assert.strictEqual(row.fixRequest, result.fixRequest);
    assert.strictEqual(row.target, 'main');
    assert.ok(Array.isArray(row.cases));
    assert.ok(row.paths.includes(SCRATCH_TEST), JSON.stringify(row.paths));
    // The never_block row still reads as the RESOLVED action, like every other refusal fallback.
    assert.strictEqual(metricLines(world).find((line) => line.event === 'never_block').action, 'fix_forward');

    // `land status` names what was held back and the request left open.
    const lines = intake.statusLines(intake.readIntake(world.repo), { root: landingDir(world) });
    const text = lines.join('\n');
    assert.match(text, /intake: closed — suppressed 1 auto-quarantine\/regenerate write\(s\); fix-requests left open: /);
    assert.match(text, new RegExp(result.fixRequest));
  });

  test('an auto-regenerate is suppressed the same way', async () => {
    const { world, args, calls } = regenerateCase();
    runOk(world.repo, ['config', 'landing.intake', 'closed']);

    const result = await neverBlockSettle.settle(args);

    assert.strictEqual(calls.regenerate, 0, 'the automatic generator is never invoked');
    assert.strictEqual(result.action, 'fix_forward', JSON.stringify(result));
    assert.strictEqual(result.decision, 'regenerate_unavailable');
    assert.strictEqual(result.job, null);
    assert.ok(result.fixRequest, 'the fix request is left OPEN');
    assert.strictEqual(jobs(world).length, 0);

    const row = metricLines(world).find((line) => line.event === 'intake_suppressed');
    assert.ok(row, JSON.stringify(metricLines(world)));
    assert.strictEqual(row.action, 'regenerate');
    assert.strictEqual(row.fixRequest, result.fixRequest);
  });

  test('the allow list does NOT let the runner’s automatic quarantine through', async () => {
    const { world, args, calls } = quarantineCase();
    runOk(world.repo, ['config', 'landing.intake', 'closed']);
    // A human's allow list names `land-quarantine*` — the runner's automatic write is still held back.
    runOk(world.repo, ['config', 'landing.intakeallow', 'land-quarantine* export/*']);

    const result = await neverBlockSettle.settle(args);

    assert.strictEqual(calls.quarantine, 0, 'the allow globs govern a human branch, never the runner’s own action');
    assert.strictEqual(result.action, 'fix_forward');
    assert.strictEqual(result.decision, 'quarantine_unavailable');
  });
});

describe('with intake OPEN the behaviour is unchanged', () => {
  test('an unset switch runs the automatic quarantine exactly as before, and records no suppression', async () => {
    const { world, args, calls } = quarantineCase();

    const result = await neverBlockSettle.settle(args);

    assert.strictEqual(calls.quarantine, 1, 'the executor runs');
    assert.strictEqual(result.action, 'quarantine');
    assert.strictEqual(result.job, 'job-quarantine');
    assert.strictEqual(metricLines(world).filter((line) => line.event === 'intake_suppressed').length, 0);
    assert.deepStrictEqual(intake.statusLines(intake.readIntake(world.repo), { root: landingDir(world) }), []);
  });

  test('an unset switch runs the automatic regenerate exactly as before', async () => {
    const { world, args, calls } = regenerateCase();

    const result = await neverBlockSettle.settle(args);

    assert.strictEqual(calls.regenerate, 1, 'the executor runs');
    assert.strictEqual(result.action, 'regenerate');
    assert.strictEqual(result.job, 'job-regenerate');
    assert.strictEqual(metricLines(world).filter((line) => line.event === 'intake_suppressed').length, 0);
  });
});

describe('the failure path of the write gate', () => {
  test('a throwing intake read leaves the automatic write ON and records one intake_read_failed row', async () => {
    const { world, args, calls } = quarantineCase();
    const original = intake.readIntake;
    intake.readIntake = () => { throw Object.assign(new Error('git config: spawn ENOENT'), { code: 'git_failed' }); };
    let result;
    try {
      result = await neverBlockSettle.settle(args);
    } finally {
      intake.readIntake = original;
    }
    // Fail OPEN: a read that cannot run must not silently suppress the runner's write (the earlier
    // behaviour), and it must never fail the settle.
    assert.strictEqual(calls.quarantine, 1, 'the executor still runs');
    assert.strictEqual(result.action, 'quarantine');
    const row = metricLines(world).find((line) => line.event === 'intake_read_failed');
    assert.ok(row, JSON.stringify(metricLines(world)));
    assert.strictEqual(row.site, 'settle_write_gate');
    assert.match(row.reason, /git_failed|ENOENT/);
    assert.strictEqual(metricLines(world).filter((line) => line.event === 'intake_suppressed').length, 0);
  });
});

// The PURE half of `lib/landing/intake.js`
// =================================================================================================
//
// Moved verbatim out of the (now-deleted) `tests/landing-intake.test.js` under the test-file-count
// ratchet, into this file — the existing unit file that already exercises the same seam (the closed-target cases above,
// plus the shared scratch world). The cases cover the branch-glob matcher (`*` crosses
// `/`, `?` is one character, anchored on the whole branch name), the typed refusal `intakeRefusal`
// builds, the runner-admission twin `lateJobRefusal`, the two `land status` lines, and a throwing
// intake READ never fails the runner's take. No assertion was rewritten in the move.
//
// The git-config READ (`readIntake`) spawns `git`, so it lives in the integration tier
// (tests-integration/landing-queue-batch.test.js) with the CLI and runner cases. The throwing-read case below
// needs only the fs-backed queue store (no child process, no scratch git world), so it stays here.

const { branchGlobMatch, intakeRefusal, lateJobRefusal, statusLines, REDIRECT } = intake;

describe('the branch glob (`*` crosses `/`, `?` is one character, anchored)', () => {
  test('`*` matches any run of characters including `/`', () => {
    assert.strictEqual(branchGlobMatch('export/*', 'export/foo'), true);
    assert.strictEqual(branchGlobMatch('export/*', 'export/a/b/c'), true, '`*` crosses `/`');
    assert.strictEqual(branchGlobMatch('export/*', 'export/'), true, '`*` matches the empty run');
    assert.strictEqual(branchGlobMatch('*', 'anything/at/all'), true);
  });

  test('anchored on the WHOLE branch name — no prefix or suffix slack', () => {
    assert.strictEqual(branchGlobMatch('export/*', 'xexport/foo'), false, 'no leading slack');
    assert.strictEqual(branchGlobMatch('export/*', 'export'), false, 'the `/` is literal');
    assert.strictEqual(branchGlobMatch('main', 'main2'), false);
    assert.strictEqual(branchGlobMatch('main', 'xmain'), false);
  });

  test('`?` is exactly one character, whatever it is — including `/`', () => {
    assert.strictEqual(branchGlobMatch('land-quarantine?', 'land-quarantine1'), true);
    assert.strictEqual(branchGlobMatch('land-quarantine?', 'land-quarantine/'), true);
    assert.strictEqual(branchGlobMatch('land-quarantine?', 'land-quarantine'), false);
    assert.strictEqual(branchGlobMatch('land-quarantine?', 'land-quarantine12'), false);
  });

  test('regex metacharacters in a pattern are literal', () => {
    assert.strictEqual(branchGlobMatch('release/1.0', 'release/1.0'), true);
    assert.strictEqual(branchGlobMatch('release/1.0', 'release/1x0'), false);
    assert.strictEqual(branchGlobMatch('a+b', 'a+b'), true);
    assert.strictEqual(branchGlobMatch('a+b', 'aab'), false);
  });

  test('an empty or non-string pattern matches nothing', () => {
    assert.strictEqual(branchGlobMatch('', 'main'), false);
    assert.strictEqual(branchGlobMatch(null, 'main'), false);
    assert.strictEqual(branchGlobMatch('main', null), false);
  });
});

describe('intakeRefusal is the one typed refusal', () => {
  const closed = { closed: true, message: null, allow: [], since: '2026-01-01T00:00:00.000Z' };

  test('an OPEN queue never refuses', () => {
    assert.strictEqual(intakeRefusal({ closed: false, message: null, allow: [], since: null }, 'main'), null);
    assert.strictEqual(intakeRefusal(null, 'main'), null);
  });

  test('a closed queue refuses with code intake_closed and the always-present redirect', () => {
    const refusal = intakeRefusal(closed, 'main');
    assert.strictEqual(refusal.code, 'intake_closed');
    assert.strictEqual(refusal.message, REDIRECT);
    assert.match(refusal.message, /land in the open-source repository instead/);
  });

  test('the operator message, when set, is included before the redirect', () => {
    const refusal = intakeRefusal({ ...closed, message: 'Frozen for the oss cutover.' }, 'main');
    assert.strictEqual(refusal.message, `Frozen for the oss cutover. ${REDIRECT}`);
    assert.strictEqual(refusal.message.indexOf('Frozen'), 0);
  });

  test('an allow glob admits the branch it covers and only it', () => {
    const allowed = { ...closed, allow: ['export/*'] };
    assert.strictEqual(intakeRefusal(allowed, 'export/topic'), null);
    assert.strictEqual(intakeRefusal(allowed, 'export/a/b'), null, '`*` crosses `/`: a nested branch is still allowed');
    assert.strictEqual(intakeRefusal({ ...closed, allow: ['export/a/b'] }, 'export/a/b/c').code, 'intake_closed', 'a literal pattern is anchored');
    assert.strictEqual(intakeRefusal(allowed, 'main').code, 'intake_closed');
  });

  test('a branch without a name is refused while closed (nothing to match)', () => {
    assert.strictEqual(intakeRefusal(closed, undefined).code, 'intake_closed');
  });
});

describe('lateJobRefusal only refuses work queued AFTER `since`', () => {
  const since = '2026-06-01T12:00:00.000Z';
  const closed = { closed: true, message: null, allow: [], since };

  test('a job queued after `since` is late', () => {
    const job = { branch: 'b1', timestamps: { queued: '2026-06-01T12:00:01.000Z' } };
    assert.strictEqual(lateJobRefusal(closed, job).code, 'intake_closed');
  });

  test('a job queued before or exactly at `since` is NOT late (already-queued work keeps landing)', () => {
    assert.strictEqual(lateJobRefusal(closed, { branch: 'b1', timestamps: { queued: '2026-06-01T11:59:59.000Z' } }), null);
    assert.strictEqual(lateJobRefusal(closed, { branch: 'b1', timestamps: { queued: since } }), null);
  });

  test('with no `since`, nothing is ever late (only what was queued after this observation is late)', () => {
    const unknown = { closed: true, message: null, allow: [], since: null };
    assert.strictEqual(lateJobRefusal(unknown, { branch: 'b1', timestamps: { queued: '2030-01-01T00:00:00.000Z' } }), null);
  });

  test('an allowed branch is never late, and a missing/!parseable timestamp is never late', () => {
    const allowed = { ...closed, allow: ['export/*'] };
    assert.strictEqual(lateJobRefusal(allowed, { branch: 'export/x', timestamps: { queued: '2030-01-01T00:00:00.000Z' } }), null);
    assert.strictEqual(lateJobRefusal(closed, { branch: 'b1' }), null);
    assert.strictEqual(lateJobRefusal(closed, { branch: 'b1', timestamps: { queued: 'not-a-date' } }), null);
  });

  test('an open queue is never late', () => {
    assert.strictEqual(lateJobRefusal({ closed: false, message: null, allow: [], since }, { branch: 'b1', timestamps: { queued: '2030-01-01T00:00:00.000Z' } }), null);
  });
});

describe('statusLines is empty while open and names the switch while closed', () => {
  test('an open (or absent) queue prints nothing new', () => {
    assert.deepStrictEqual(statusLines({ closed: false, message: null, allow: [], since: null }), []);
    assert.deepStrictEqual(statusLines(null), []);
  });

  test('a closed queue prints the switch and its allow globs', () => {
    assert.deepStrictEqual(
      statusLines({ closed: true, message: null, allow: ['export/*', 'land-quarantine*'], since: '2026-06-01T12:00:00.000Z' }),
      ['intake: closed (since 2026-06-01T12:00:00.000Z)', 'intake allow: export/* land-quarantine*'],
    );
  });

  test('an unknown `since` is spelled, and no allow list means no allow line', () => {
    assert.deepStrictEqual(statusLines({ closed: true, message: null, allow: [], since: null }), ['intake: closed (since unknown)']);
  });
});

// --- A throwing intake READ never fails the runner's take --------------------------------------------
//
// `takeNextBatch` reads the switch under the queue's mutex hold, and `readIntake` can throw (`git_failed`
// when the repository cannot be spawned in). The throw is caught at that call site: every job is drawable
// for that take, and ONE `intake_read_failed` row is recorded through the queue's own metric path.
// A hand-built queue store under `os.tmpdir()` keeps this in the unit tier — no child process, no git.

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: best-effort scratch cleanup in tests */
    }
  }
});

function mkQueueRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-intake-read-'));
  tmpDirs.push(root);
  return root;
}

// The one JSON object per line the queue's own `appendMetric` writes (`<root>/metrics/<day>.jsonl`).
function metricRows(root) {
  const dir = path.join(root, 'metrics');
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const name of fs.readdirSync(dir)) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line));
    }
  }
  return rows;
}

function queuedJob(branch) {
  return {
    contract: 1, id: queue.newJobId(), repo: '/scratch/repo/.git', branch, tip: 'a'.repeat(40),
    title: `${branch}: seeded`, submittedBy: { session: null, pid: process.pid, cwd: '/scratch/repo' },
    state: 'queued', reason: null, priority: 'normal', priorityHistory: [], preemptions: 0,
    base: null, train: null, tree: null, verdict: null, conflictPaths: [], conflictPreview: null,
    overlapWithTarget: [], policySource: 'refs/heads/main', runnerPid: null,
    timestamps: { queued: queue.nowIso() }, gateLog: null,
  };
}

describe('a throwing intake read never fails the take', () => {
  test('takeNextBatch still draws the job and records exactly one intake_read_failed row', () => {
    const root = mkQueueRoot();
    const job = queuedJob('b1');
    queue.enqueue(root, job);

    const reads = [];
    const taken = queue.takeNextBatch(root, {
      targetTip: null,
      window: 1,
      readIntake: (dir, opts) => {
        reads.push({ dir, opts });
        throw Object.assign(new Error('git config: spawn ENOENT'), { code: 'git_failed' });
      },
    });

    assert.deepStrictEqual(taken.map((drawn) => drawn.id), [job.id], 'the job is still drawn');
    assert.strictEqual(reads.length, 1, 'the read is attempted exactly once per take');

    const rows = metricRows(root).filter((row) => row.event === 'intake_read_failed');
    assert.strictEqual(rows.length, 1, JSON.stringify(metricRows(root)));
    assert.strictEqual(rows[0].site, 'take_next_batch');
    assert.match(rows[0].reason, /git_failed|ENOENT/);
    assert.strictEqual(queue.readJob(root, job.id).state, 'in_progress', 'the job was really taken, not refused');
  });

  test('a reader that returns an OPEN switch leaves the take unchanged (the default path)', () => {
    const root = mkQueueRoot();
    const job = queuedJob('b1');
    queue.enqueue(root, job);
    const taken = queue.takeNextBatch(root, {
      targetTip: null,
      window: 1,
      readIntake: () => ({ closed: false, message: null, allow: [], since: null }),
    });
    assert.deepStrictEqual(taken.map((drawn) => drawn.id), [job.id]);
    assert.strictEqual(metricRows(root).filter((row) => row.event === 'intake_read_failed').length, 0);
  });
});
