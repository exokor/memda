// @test-inputs: ../../../../../lib/lane-review/final-review.js ../../../../../lib/lane-review/reviewer-pick.js ../../../../../lib/lane-review/constants.js ../../../../../lib/lane-review/finding-evidence.js ../../../../../lib/lane-review/store.js ../../../../../lib/lane-review/doubt-ledger.js ../../../../../lib/lane-review/final-review-flag.js ../../../../../lib/storage/lane-review-store.js ../../../../../lib/migrations/v86-lane-final-reviews.js ../../../../../lib/migrations/v90-lane-review-ledger.js ../../../../../lib/landing/final-review-gate.js ../../../../../lib/landing/git.js ../../../../../lib/lane-trial/checkpoint.js ../../../../../lib/lane-trial/checkpoint-brief.js ../../../../../lib/program/lane-marker.js ../../../../../lib/program/report.js ../../../../../lib/program/staffing.js ../../../../../lib/program/program-spend.js ../../../../../lib/storage/program-store.js ../../../../../lib/api/programs.js ../../../../../lib/api/programs/ ../../../../../lib/session-create/delegate-worker/parts/02-retire-worker.js ../../../../../../shared/work-ledger.js
'use strict';
const S = require('../state');
const requestAnd = require('../parts/01-request-and');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const SESSION = 'sess-final-lane';


S.S = require('../../../state');
S.preportWith = require('../../../parts/01-memory-db');






{ const __split_t = require('../../../../../lib/lane-review/store'); S.listFindings = __split_t.listFindings; }




test('no ledger anywhere → the side file says `ledger missing: no_block`, and no id is required', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const storeMutate = S.preportWith.doubtStore(w);
  const deps = S.preportWith.doorDeps(w, repo.dir, { laneReviewStoreMutate: storeMutate, listLeadWorkers: () => [] });
  const result = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  const side = fs.readFileSync(S.preportWith.checkpointPath(repo.dir, `final-${result.head.slice(0, 12)}.ledger.md`), 'utf8');
  assert.match(side, /## L — lead\nledger missing: no_block/, 'the lead source is present-but-missing, never a refusal');
  assert.match(side, /## Doubts you must row\n- \(none\)/);
  assert.deepEqual(S.S.doubtLedger.parseRequiredDoubtIds(side), [], 'no id is required');

  // So a verdict with NO `doubts` key settles cleanly — the backward-compatible path.
  const settled = await S.S.finalReview.settleFinalReview({
    reviewId: result.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({ head: result.head, verdict: 'approve', confidence: 90, findings: [] }),
  }, S.preportWith.settleDepsFor(w, deps));
  assert.equal(settled.state, 'done');
  assert.equal(settled.verdict, 'approve');
  assert.equal(S.preportWith.doubtRows(w, result.review_id).length, 0);
});

test('a MISSING `ledger_path` file is `ledger missing: missing` (never a refusal of the review)', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const deps = S.preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: S.preportWith.doubtStore(w),
    listLeadWorkers: () => [],
  });
  const result = await S.S.finalReview.requestFinalReview({
    callerCtmSessionId: SESSION, ledgerPath: path.join(repo.dir, 'does-not-exist.md'),
  }, deps);
  assert.equal(result.ok, true, 'a missing ledger file still opens the review');
  const side = fs.readFileSync(S.preportWith.checkpointPath(repo.dir, `final-${result.head.slice(0, 12)}.ledger.md`), 'utf8');
  assert.match(side, /## L — lead\nledger missing: missing/);
});

test('a `ledger_path` OUTSIDE the lane worktree is `ledger missing: outside_worktree`', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const outside = path.join(os.tmpdir(), `ctm-ledger-outside-${process.pid}.md`);
  fs.writeFileSync(outside, S.preportWith.reportWithLedger({ doubts: [{ id: 'D1', disposition: 'open_risk', text: 'x', evidence: 'y' }] }));
  t.after(() => fs.rmSync(outside, { force: true }));
  const deps = S.preportWith.doorDeps(w, repo.dir, { laneReviewStoreMutate: S.preportWith.doubtStore(w), listLeadWorkers: () => [] });
  const result = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION, ledgerPath: outside }, deps);
  assert.equal(result.ok, true);
  const side = fs.readFileSync(S.preportWith.checkpointPath(repo.dir, `final-${result.head.slice(0, 12)}.ledger.md`), 'utf8');
  assert.match(side, /## L — lead\nledger missing: outside_worktree/);
  assert.match(side, /## Doubts you must row\n- \(none\)/);
});

test('a final2 lane writes the SAME ledger to both slots, and each brief names only its own', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir, reviewPolicy: 'final2' });
  const workerReport = path.join(repo.dir, 'w1-report.md');
  fs.writeFileSync(workerReport, S.preportWith.reportWithLedger({
    doubts: [{ id: 'D1', disposition: 'open_risk', text: 'risk', evidence: '' }],
  }));
  const deps = S.preportWith.final2DoorDeps(w, repo.dir, { listLeadWorkers: () => [S.preportWith.laneWorkerRow({ report_path: workerReport })] });
  const result = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.ok, true);
  const head12 = result.head.slice(0, 12);

  const one = fs.readFileSync(S.preportWith.checkpointPath(repo.dir, `final-${head12}.ledger.md`), 'utf8');
  const two = fs.readFileSync(S.preportWith.checkpointPath(repo.dir, `final-${head12}.s2.ledger.md`), 'utf8');
  assert.equal(two, one, 'the two slots share the SAME ledger bytes — doubt sources are NOT reviewer-private');
  assert.match(one, /## Doubts you must row\n- W1\.D1/);

  const briefOne = fs.readFileSync(S.preportWith.checkpointPath(repo.dir, `final-${head12}.md`), 'utf8');
  const briefTwo = fs.readFileSync(S.preportWith.checkpointPath(repo.dir, `final-${head12}.s2.md`), 'utf8');
  assert.ok(briefOne.includes(`final-${head12}.ledger.md`), 'slot 1 names its own ledger');
  assert.equal(briefOne.includes(`final-${head12}.s2.ledger.md`), false, 'slot 1 names NO slot-2 ledger');
  assert.ok(briefTwo.includes(`final-${head12}.s2.ledger.md`), 'slot 2 names its own ledger');
  assert.equal(briefTwo.includes(`final-${head12}.ledger.md`), false, 'slot 2 names NO slot-1 ledger');
});

test('door: a worker ledger with ONE off-shape tests row still yields its required doubt id', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const workerReport = path.join(repo.dir, 'w1-report.md');
  // W1's exact off-shape row: a tests[] row `{command, cwd, outcome, detail}` (no `result`) beside a
  // real `open_risk` doubt. Before the fix this refused the WHOLE block (`ledger missing: bad_field`) and
  // the doubt was silently lost; now the off-shape row is dropped and the doubt survives.
  fs.writeFileSync(workerReport, S.preportWith.reportWith({
    doubts: [{ id: 'D1', disposition: 'open_risk', text: 'the retry may spin', evidence: '' }],
    tests: [{ command: 'node bin/run-test-suite.js tests/deep.test.js', cwd: 'repo', outcome: 'failed', detail: 'red at head' }],
  }));
  const storeMutate = S.preportWith.doubtStore(w);
  const deps = S.preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: storeMutate, listLeadWorkers: () => [S.preportWith.laneWorkerRow({ report_path: workerReport })],
  });
  const result = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(result.ok, true);

  const side = fs.readFileSync(S.preportWith.checkpointPath(repo.dir, `final-${result.head.slice(0, 12)}.ledger.md`), 'utf8');
  assert.match(side, /## W1 — worker\n- claims: \(none\)/, 'W1 is a parsed source, not `ledger missing`');
  assert.match(side, /\(1 malformed tests rows dropped\)/, 'the dropped row is named in the side file');
  assert.match(side, /## Doubts you must row\n- W1\.D1\n/, 'the doubt the drop preserved is required');
  assert.deepEqual(S.S.doubtLedger.parseRequiredDoubtIds(side), ['W1.D1']);

  // A verdict that OMITS the required row is refused `doubt_unchecked` (the dropped-row loss, now surfaced).
  const refused = await S.S.finalReview.settleFinalReview({
    reviewId: result.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: result.head, verdict: 'request_changes', confidence: 70,
      findings: [{ id: 'F1-1', status: 'new', severity: 'blocking', file: 'lib/a.js', line: 1, text: 'the importer break' }],
    }),
  }, S.preportWith.settleDepsFor(w, deps));
  assert.equal(refused.state, 'invalid');
  assert.equal(refused.reason, 'doubt_unchecked');
  assert.equal(S.preportWith.doubtRows(w, result.review_id).length, 0, 'a refused verdict records no doubt rows');

  // A fresh request whose verdict DOES row `W1.D1` settles cleanly and records the check.
  const requested = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  const done = await S.S.finalReview.settleFinalReview({
    reviewId: requested.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: requested.head, verdict: 'approve', confidence: 90, findings: [],
      doubts: [{ id: 'W1.D1', check: 'handled_ok', evidence: 'lib/a.js:1' }],
    }),
  }, S.preportWith.settleDepsFor(w, deps));
  assert.equal(done.state, 'done');
  assert.equal(done.verdict, 'approve');
  assert.deepEqual(S.preportWith.doubtRows(w, requested.review_id).map((row) => row.doubt_id), ['W1.D1']);
});

test('a `real_gap` row with no citing `blocking` finding is refused `real_gap_without_finding`', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const workerReport = path.join(repo.dir, 'w1-report.md');
  fs.writeFileSync(workerReport, S.preportWith.reportWithLedger({
    doubts: [{ id: 'D2', disposition: 'open_risk', text: 'risk', evidence: '' }],
  }));
  const storeMutate = S.preportWith.doubtStore(w);
  const deps = S.preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: storeMutate, listLeadWorkers: () => [S.preportWith.laneWorkerRow({ report_path: workerReport })],
  });
  const result = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  // The row is present (so `doubt_unchecked` does not fire) but no blocking finding cites the id.
  const refused = await S.S.finalReview.settleFinalReview({
    reviewId: result.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: result.head, verdict: 'request_changes', confidence: 70,
      findings: [{ id: 'F1-1', status: 'new', severity: 'nit', file: 'lib/a.js', line: 2, text: 'a nit only' }],
      doubts: [{ id: 'W1.D2', check: 'real_gap', evidence: 'lib/a.js:2' }],
    }),
  }, S.preportWith.settleDepsFor(w, deps));
  assert.equal(refused.state, 'invalid');
  assert.equal(refused.reason, 'real_gap_without_finding');
});

test('a `real_gap` doubt cited PAST character 300 of the blocking text still settles `done`', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const workerReport = path.join(repo.dir, 'w1-report.md');
  fs.writeFileSync(workerReport, S.preportWith.reportWithLedger({
    doubts: [{ id: 'D2', disposition: 'open_risk', text: 'risk', evidence: '' }],
  }));
  const storeMutate = S.preportWith.doubtStore(w);
  const deps = S.preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: storeMutate, listLeadWorkers: () => [S.preportWith.laneWorkerRow({ report_path: workerReport })],
  });
  const result = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);

  // The blocking finding cites `W1.D2` at index 333 — PAST the 300-char stored cap. Before the fix the
  // citation check read the TRUNCATED text, found nothing and refused `real_gap_without_finding`.
  const citation = '(W1.D2)';
  const text = `${'x'.repeat(333)}${citation} tail`;
  assert.equal(text.indexOf(citation), 333, 'the citation sits past character 300');
  assert.ok(text.length > 300);

  const settled = await S.S.finalReview.settleFinalReview({
    reviewId: result.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: result.head, verdict: 'request_changes', confidence: 70,
      findings: [{ id: 'F1-1', status: 'new', severity: 'blocking', file: 'lib/a.js', line: 1, text }],
      doubts: [{ id: 'W1.D2', check: 'real_gap', evidence: 'lib/a.js:1' }],
    }),
  }, S.preportWith.settleDepsFor(w, deps));

  assert.equal(settled.state, 'done', 'the citation past the cap is found, so the block is not refused');
  assert.equal(settled.verdict, 'request_changes');
  assert.deepEqual(S.preportWith.doubtRows(w, result.review_id).map((row) => row.doubt_id), ['W1.D2']);
  // The STORED text stays capped at 300 — the fix reads the UNtruncated text, it never stores it.
  const stored = S.listFindings(w.db, result.review_id);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].text.length, 300);
});

test('ten verdicts omitting a required row → ten invalid rows, none in flight, no automatic re-review', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const workerReport = path.join(repo.dir, 'w1-report.md');
  fs.writeFileSync(workerReport, S.preportWith.reportWithLedger({
    doubts: [{ id: 'D2', disposition: 'open_risk', text: 'risk', evidence: '' }],
  }));
  const storeMutate = S.preportWith.doubtStore(w);
  const deps = S.preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: storeMutate, listLeadWorkers: () => [S.preportWith.laneWorkerRow({ report_path: workerReport })],
  });

  for (let i = 1; i <= 10; i += 1) {
    const request = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
    const settled = await S.S.finalReview.settleFinalReview({
      reviewId: request.review_id, terminalStatus: 'completed',
      reportText: S.preportWith.verdictText({ head: request.head, verdict: 'approve', confidence: 90, findings: [] }),
    }, S.preportWith.settleDepsFor(w, deps));
    assert.equal(settled.state, 'invalid', `verdict ${i} is refused`);
    assert.equal(settled.reason, 'doubt_unchecked', `verdict ${i} is refused doubt_unchecked`);
  }

  const rows = S.S.listFinalReviews(w.db, w.ticketId);
  assert.equal(rows.length, 10, 'ten rows, one per request');
  assert.equal(rows.every((row) => row.state === 'invalid'), true, 'every row is invalid');
  assert.equal(rows.filter((row) => row.state === 'requested').length, 0, 'nothing is left in flight');
  assert.equal(deps.launches.length, 10, 'each request launched exactly one reviewer — no automatic re-review');
  assert.equal(S.S.readRequestedFinalReview(w.db, w.ticketId, 1), null, 'no requested row to auto-settle');
  assert.equal(S.preportWith.doubtRows(w, rows[0].id).length + S.preportWith.doubtRows(w, rows[9].id).length, 0, 'no doubt rows on a refused verdict');
});

test('the arm-B (checkpoint) briefs and the flag-off final brief are byte-identical (pinned)', () => {
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const finalInput = {
    head: 'a'.repeat(40), mergeBase: 'c'.repeat(40), round: 1,
    diffPath: '/wt/.ctm-checkpoint/a.diff', contextPath: '/wt/.ctm-checkpoint/a.context.md',
  };
  // Flag OFF: no ledgerPath → the SAME pin final-review-verdict.test.js holds. The static-tier pin:
  // the static contract line is not flag-gated, so it lands in this no-ledger brief too.
  assert.equal(sha(S.S.renderFinalBrief(finalInput)), '0740f73285da90e2085bb616ad609d7379514811cab2f01d18c06aefb8d111e6');
  // Flag ON: a ledgerPath adds the ledger framing, the read-list bullet and the `doubts` example — bytes move.
  const withLedger = S.S.renderFinalBrief({ ...finalInput, ledgerPath: '/wt/.ctm-checkpoint/final-aaaa.ledger.md' });
  assert.notEqual(sha(withLedger), sha(S.S.renderFinalBrief(finalInput)));
  assert.match(withLedger, /## Your job: find defects/);
  assert.match(
    withLedger,
    /- `\/wt\/\.ctm-checkpoint\/final-aaaa\.ledger\.md` carries the lane's WORK LEDGER/,
    'the read-list names the ledger side file',
  );
  assert.match(withLedger, /"doubts":\[\{"id":"W1\.D2"/, 'the verdict example gains the doubts array');
  assert.match(withLedger, /refuses the whole verdict as `doubt_unchecked`/);
  assert.match(withLedger, /refused as `real_gap_without_finding`/);
  // And the trial arm-B briefs are untouched in BOTH flag states (they take no ledger at all).
  const diffBrief = S.S.renderDiffBrief({
    tree: 'aaaa', head: S.S.OTHER_HEAD, round: 1,
    diffPath: '/wt/.ctm-checkpoint/a.diff', contextPath: '/wt/.ctm-checkpoint/a.context.md',
  });
  const planBrief = S.S.renderPlanBrief({ round: 2, planPath: '/wt/.ctm-checkpoint/p.plan.md', contextPath: '/wt/.ctm-checkpoint/p.context.md' });
  assert.equal(sha(diffBrief), 'f1f123e30a50435ae3640b72a9a1f56ae24620a854a300dceb022d3cde5b1e80');
  assert.equal(sha(planBrief), '4444045b5f46fee583959609f18477bf2c5c7c13d3adc0439f50491dacfba5dc');
  assert.equal(diffBrief.includes('## Your job: find defects'), false);
  assert.equal(planBrief.includes('## Raised doubts'), false);
  // The warm continuation names the new round's ledger side file the same way.
  const continuation = require('../../../../../lib/lane-trial/checkpoint-brief').renderReReviewContinuation({
    round: 2, diffPath: '/wt/.ctm-checkpoint/a.diff', mergeBase: 'c'.repeat(40), head: S.S.OTHER_HEAD,
    deltaPath: '/wt/.ctm-checkpoint/a.delta.diff', ledgerPath: '/wt/.ctm-checkpoint/final-bbbb.ledger.md',
  });
  assert.match(continuation, /This round's work ledger is at \/wt\/\.ctm-checkpoint\/final-bbbb\.ledger\.md; add one `doubts\[\]` row to your verdict for every id under its "Doubts you must row" list\./);
});

// ===================================================================================================
// Module unit tests: lib/lane-review/doubt-ledger.js and the v90 ensure-only DDL. Folded
// into this file (extending an existing file) because the test-file-count ratchet refuses a NEW
// *.test.js (raising the baseline is forbidden). Every dependency is injected: no git.
// ===================================================================================================

/** An alias for ./doubt-ledger so the section reads as the module under test. */
S.S.ledger = require('../../../../../lib/lane-review/doubt-ledger');

/** Temp dirs the module cases created, removed once at the end of the file. */
S.S.TMP = [];
test.after(() => {
  for (const dir of S.S.TMP) fs.rmSync(dir, { recursive: true, force: true });
});

// ===================================================================================================
// sideFileName — the ONE name definition the reader, the writer and the door share.
// ===================================================================================================

test('sideFileName: slot 1 keeps today\'s name, slot 2 carries the .s2 infix, the ext is overridable', () => {
  assert.equal(S.S.ledger.sideFileName('abcdef012345', 1), 'final-abcdef012345.ledger.md');
  assert.equal(S.S.ledger.sideFileName('abcdef012345', 2), 'final-abcdef012345.s2.ledger.md');
  assert.equal(S.S.ledger.sideFileName('abcdef012345', undefined), 'final-abcdef012345.ledger.md');
  assert.equal(S.S.ledger.sideFileName('abcdef012345', 1, 'diff'), 'final-abcdef012345.diff');
  assert.equal(S.S.ledger.sideFileName('abcdef012345', 2, 'context.md'), 'final-abcdef012345.s2.context.md');
});

// ===================================================================================================
// readLedgerFile — bounded + sandboxed, ASYNC, never throws.
// ===================================================================================================

test('readLedgerFile: no path is `no_block`; a path outside every root is refused BEFORE any read', async () => {
  const dir = S.preportWith.tmpDir();
  const seams = S.preportWith.fsSeams();
  assert.deepEqual(await S.S.ledger.readLedgerFile('', { ...seams, allowedRoots: [dir] }), { ok: false, reason: 'no_block' });
  assert.deepEqual(await S.S.ledger.readLedgerFile('   ', { ...seams, allowedRoots: [dir] }), { ok: false, reason: 'no_block' });
  const outside = path.join(os.tmpdir(), 'not-in-the-root.md');
  assert.deepEqual(await S.S.ledger.readLedgerFile(outside, { ...seams, allowedRoots: [dir] }), { ok: false, reason: 'outside_worktree' });
});

test('readLedgerFile: a missing file is `missing`, a too-large file is `too_large` (never read)', async () => {
  const dir = S.preportWith.tmpDir();
  const seams = S.preportWith.fsSeams();
  assert.deepEqual(
    await S.S.ledger.readLedgerFile(path.join(dir, 'nope.md'), { ...seams, allowedRoots: [dir] }),
    { ok: false, reason: 'missing' },
  );
  const big = path.join(dir, 'big.md');
  fs.writeFileSync(big, S.preportWith.reportWith({ doubts: [] }));
  assert.deepEqual(
    await S.S.ledger.readLedgerFile(big, { ...seams, allowedRoots: [dir], limitBytes: 4 }),
    { ok: false, reason: 'too_large' },
  );
});

test('readLedgerFile: a readable ledger parses; an unreadable one is `unreadable`', async () => {
  const dir = S.preportWith.tmpDir();
  const seams = S.preportWith.fsSeams();
  const file = path.join(dir, 'w.md');
  fs.writeFileSync(file, S.preportWith.reportWith({
    claims: [], doubts: [{ id: 'D1', text: 'r', disposition: 'open_risk', evidence: '' }], probes: [], tests: [], conflicts: [],
  }));
  const ok = await S.S.ledger.readLedgerFile(file, { ...seams, allowedRoots: [dir] });
  assert.equal(ok.ok, true);
  assert.equal(ok.ledger.doubts[0].id, 'D1');
  // A stat that says the file exists but a read that throws is `unreadable`, never a throw.
  const unreadable = await S.S.ledger.readLedgerFile(file, {
    readText: async () => { throw new Error('EACCES'); }, stat: async () => ({ size: 10 }), allowedRoots: [dir],
  });
  assert.deepEqual(unreadable, { ok: false, reason: 'unreadable' });
  // A file with no block at all is the parser's own `no_block`, surfaced as data.
  const empty = path.join(dir, 'e.md');
  fs.writeFileSync(empty, 'no ledger here\n');
  assert.deepEqual(await S.S.ledger.readLedgerFile(empty, { ...seams, allowedRoots: [dir] }), { ok: false, reason: 'no_block' });
});

test('readLedgerFile: with NO allowed roots the sandbox is not applied (the caller decided)', async () => {
  const dir = S.preportWith.tmpDir();
  const file = path.join(dir, 'w.md');
  fs.writeFileSync(file, S.preportWith.reportWith({ doubts: [] }));
  const result = await S.S.ledger.readLedgerFile(file, S.preportWith.fsSeams());
  assert.equal(result.ok, true);
});

// ===================================================================================================
// collectLedgerSources — the lead first, then implementation workers in launch order, reviewers skipped.
// ===================================================================================================

test('collectLedgerSources: lead `L` then `W1..Wn`, review workers and blank rows skipped', async () => {
  const dir = S.preportWith.tmpDir();
  const seams = S.preportWith.fsSeams();
  const leadFile = path.join(dir, 'lead.md');
  const w1 = path.join(dir, 'w1.md');
  const w2 = path.join(dir, 'w2.md');
  fs.writeFileSync(leadFile, S.preportWith.reportWith({ doubts: [{ id: 'D1', disposition: 'open_risk', text: 'l', evidence: '' }] }));
  fs.writeFileSync(w1, S.preportWith.reportWith({ doubts: [{ id: 'D2', disposition: 'open_risk', text: 'w1', evidence: '' }] }));
  fs.writeFileSync(w2, S.preportWith.reportWith({ doubts: [] }));
  const rows = [
    { ctm_session_id: 'sess-w1', report_path: w1, launch_json: null },
    { ctm_session_id: 'sess-reviewer', report_path: '', launch_json: JSON.stringify({ finalReviewId: 'frv_1' }) },
    { ctm_session_id: '', report_path: '', launch_json: null },
    { ctm_session_id: 'sess-w2', report_path: w2, launch_json: null },
  ];
  const sources = await S.S.ledger.collectLedgerSources({
    leadPath: leadFile, leadCtmSessionId: 'sess-lead', listWorkers: () => rows,
    readText: seams.readText, stat: seams.stat, allowedRoots: [dir],
  });
  assert.deepEqual(sources.map((s) => s.label), ['L', 'W1', 'W2'], 'the reviewer and the blank row are not sources');
  assert.equal(sources[0].ok, true);
  assert.equal(sources[1].ledger.doubts[0].id, 'D2', 'W1 is the FIRST implementation worker');
  assert.deepEqual(S.S.ledger.requiredDoubtIdsOf(sources), ['L.D1', 'W1.D2']);
});

test('collectLedgerSources: no listWorkers / a throwing listWorkers yields only the lead source', async () => {
  const dir = S.preportWith.tmpDir();
  const seams = S.preportWith.fsSeams();
  const leadFile = path.join(dir, 'lead.md');
  fs.writeFileSync(leadFile, S.preportWith.reportWith({ doubts: [] }));
  const noList = await S.S.ledger.collectLedgerSources({ leadPath: leadFile, allowedRoots: [dir], ...seams });
  assert.deepEqual(noList.map((s) => s.label), ['L']);
  const throws = await S.S.ledger.collectLedgerSources({
    leadPath: leadFile, leadCtmSessionId: 'sess-lead',
    listWorkers: () => { throw new Error('db closed'); }, allowedRoots: [dir], ...seams,
  });
  assert.deepEqual(throws.map((s) => s.label), ['L'], 'an unreadable worker set is REPORTED as no workers');
});

// ===================================================================================================
// parseRequiredDoubtIds — the settle's restart-safe re-read of the rendered section.
// ===================================================================================================

test('parseRequiredDoubtIds: reads the `## Doubts you must row` bullets, `(none)` → [], stops at the next `##`', () => {
  const md = [
    '# Work ledger', '', '## L — lead', '- doubts:', '  - L.D1 [open_risk] — risk', '',
    '## Doubts you must row', '- W1.D2', '- W1.D3', '',
    '## Unlisted reasoning pointers', '- some pointer', '',
  ].join('\n');
  assert.deepEqual(S.S.ledger.parseRequiredDoubtIds(md), ['W1.D2', 'W1.D3']);
  assert.deepEqual(S.S.ledger.parseRequiredDoubtIds('## Doubts you must row\n- (none)\n'), []);
  assert.deepEqual(S.S.ledger.parseRequiredDoubtIds('no heading at all\n'), [], 'a file without the heading requires nothing');
  assert.deepEqual(S.S.ledger.parseRequiredDoubtIds(''), []);
});

test('parseRequiredDoubtIds: a rendered side file round-trips through the shared predicate', async () => {
  const dir = S.preportWith.tmpDir();
  const seams = S.preportWith.fsSeams();
  const file = path.join(dir, 'w.md');
  fs.writeFileSync(file, S.preportWith.reportWith({
    doubts: [
      { id: 'D1', disposition: 'open_risk', text: 'open', evidence: '' },
      { id: 'D2', disposition: 'handled', text: 'no test named', evidence: 'I read the code' },
      { id: 'D3', disposition: 'tested', text: 'a test ran', evidence: 'node bin/run-test-suite.js x.test.js' },
    ],
  }));
  const sources = await S.S.ledger.collectLedgerSources({ leadCtmSessionId: 'sess-lead', listWorkers: () => [{ ctm_session_id: 'w1', report_path: file, launch_json: null }], allowedRoots: [dir], ...seams });
  const rendered = S.S.ledger.renderReviewLedger(sources);
  // D1 (open_risk) and D2 (handled, no test evidence) are required; D3 (tested, test named) is not.
  assert.deepEqual(S.S.ledger.parseRequiredDoubtIds(rendered), S.S.ledger.requiredDoubtIdsOf(sources));
  assert.deepEqual(S.S.ledger.parseRequiredDoubtIds(rendered), ['W1.D1', 'W1.D2']);
});

// ===================================================================================================
// readDoubtRows — validation of a verdict block's optional `doubts[]`.
// ===================================================================================================

test('readDoubtRows: undefined/null is no key at all; a well-formed array is trimmed and accepted', () => {
  assert.deepEqual(S.S.ledger.readDoubtRows(undefined), { ok: true, doubts: [] });
  assert.deepEqual(S.S.ledger.readDoubtRows(null), { ok: true, doubts: [] });
  assert.deepEqual(S.S.ledger.readDoubtRows([]), { ok: true, doubts: [] });
  assert.deepEqual(
    S.S.ledger.readDoubtRows([{ id: ' W1.D1 ', check: 'handled_ok', evidence: ' lib/a.js:3 ' }]),
    { ok: true, doubts: [{ id: 'W1.D1', check: 'handled_ok', evidence: ' lib/a.js:3 ' }] },
  );
});

test('readDoubtRows: a non-array, a non-object row, an empty field or a bad `check` is refused', () => {
  assert.deepEqual(S.S.ledger.readDoubtRows({ id: 'x' }), { ok: false });
  assert.deepEqual(S.S.ledger.readDoubtRows(['nope']), { ok: false });
  assert.deepEqual(S.S.ledger.readDoubtRows([null]), { ok: false });
  assert.deepEqual(S.S.ledger.readDoubtRows([['x']]), { ok: false });
  assert.deepEqual(S.S.ledger.readDoubtRows([{ id: '', check: 'handled_ok', evidence: 'x' }]), { ok: false });
  assert.deepEqual(S.S.ledger.readDoubtRows([{ id: 'W1.D1', check: 'handled_ok', evidence: '' }]), { ok: false });
  assert.deepEqual(S.S.ledger.readDoubtRows([{ id: 'W1.D1', check: 'maybe', evidence: 'x' }]), { ok: false });
});

test('readDoubtRows: a row carries `evidence_kind`/`unsettleable`/`tried`; its own `evidence` is uncapped', () => {
  const long = 'z'.repeat(360); // the parent's required doubt evidence, past the 300-char cap
  assert.deepEqual(
    S.S.ledger.readDoubtRows([{
      id: 'W1.D1', check: 'real_gap', evidence: long,
      evidence_kind: 'probe_run', unsettleable: 'nondeterministic', tried: 'PR-0123456789ab',
    }]),
    {
      ok: true,
      doubts: [{
        id: 'W1.D1', check: 'real_gap', evidence: long,
        evidenceKind: 'probe_run', unsettleable: 'nondeterministic', tried: 'PR-0123456789ab',
      }],
    },
  );
  // The evidence rules bite on a doubt row exactly as on a finding: a bad kind / reason or an over-`TRIED_MAX`
  // `tried` is the same `bad_finding` (== `{ok:false}`), never silently ignored.
  assert.deepEqual(S.S.ledger.readDoubtRows([{ id: 'W1.D1', check: 'handled_ok', evidence: 'lib/a.js:1', evidence_kind: 'guessing' }]), { ok: false });
  assert.deepEqual(S.S.ledger.readDoubtRows([{ id: 'W1.D1', check: 'handled_ok', evidence: 'lib/a.js:1', unsettleable: 'dunno' }]), { ok: false });
  assert.deepEqual(S.S.ledger.readDoubtRows([{ id: 'W1.D1', check: 'handled_ok', evidence: 'lib/a.js:1', tried: 'w'.repeat(201) }]), { ok: false });
});

// ===================================================================================================
// doubtGaps — the two coverage refusals.
// ===================================================================================================

test('doubtGaps: a missing required id is `doubt_unchecked`; a real_gap with no citing blocking finding is `real_gap_without_finding`', () => {
  assert.equal(S.S.ledger.doubtGaps([], ['W1.D1'], []), 'doubt_unchecked');
  assert.equal(S.S.ledger.doubtGaps([{ id: 'W1.D2', check: 'handled_ok' }], ['W1.D1'], []), 'doubt_unchecked');
  assert.equal(S.S.ledger.doubtGaps([{ id: 'W1.D1', check: 'real_gap' }], ['W1.D1'], []), 'real_gap_without_finding');
  assert.equal(
    S.S.ledger.doubtGaps([{ id: 'W1.D1', check: 'real_gap' }], ['W1.D1'], [{ severity: 'nit', text: 'W1.D1' }]),
    'real_gap_without_finding',
    'a nit does not cite it',
  );
  assert.equal(
    S.S.ledger.doubtGaps([{ id: 'W1.D1', check: 'real_gap' }], ['W1.D1'], [{ severity: 'blocking', text: 'see W1.D1 now' }]),
    '',
    'a blocking finding whose text contains the id closes the gap',
  );
  assert.equal(
    S.S.ledger.doubtGaps([{ id: 'W1.D1', check: 'real_gap' }], ['W1.D1'], [{ severity: 'blocking', text: 'see W1.D10' }]),
    'real_gap_without_finding',
    'a LONGER id (W1.D10) does not cite W1.D1 — the match is not a bare substring',
  );
  assert.equal(
    S.S.ledger.doubtGaps([{ id: 'W1.D1', check: 'real_gap' }], ['W1.D1'], [{ severity: 'blocking', text: 'cites W1.D1.' }]),
    '',
    'a trailing non-digit still cites it',
  );
  // The citation is tested against `fullText` (the UNtruncated text) when the parser
  // supplies it, so a citation PAST the 300-char stored cap still closes the gap.
  assert.equal(
    S.S.ledger.doubtGaps([{ id: 'W1.D1', check: 'real_gap' }], ['W1.D1'], [
      { severity: 'blocking', text: 'x'.repeat(300), fullText: `${'x'.repeat(333)} cites W1.D1` },
    ]),
    '',
    'a citation past the cap is found through `fullText`',
  );
  assert.equal(S.S.ledger.doubtGaps([{ id: 'W1.D1', check: 'not_a_gap' }], ['W1.D1'], []), '');
  assert.equal(S.S.ledger.doubtGaps([{ id: 'W1.D1', check: 'handled_ok' }], [], []), '', 'no required ids → no gap');
  assert.equal(S.S.ledger.doubtGaps([], [], []), '');
});

test('doubtGaps: the FIRST missing id wins, in the order the required list names them', () => {
  assert.equal(S.S.ledger.doubtGaps([{ id: 'W1.D2', check: 'handled_ok' }], ['W1.D1', 'W1.D2'], []), 'doubt_unchecked');
  assert.equal(S.S.ledger.doubtGaps([{ id: 'W1.D1', check: 'handled_ok' }], ['W1.D1', 'W1.D2'], []), 'doubt_unchecked');
});

// ===================================================================================================
// storeDoubtChecks — the door's owner-write seam, one call, never fatal.
// ===================================================================================================

test('storeDoubtChecks: no rows is a no-op; rows map to `{doubtId, checkResult, evidence}` in ONE call', () => {
  const calls = [];
  const mutate = (op, args) => { calls.push({ op, args }); return 1; };
  S.S.ledger.storeDoubtChecks(mutate, 'frv_1', []);
  S.S.ledger.storeDoubtChecks(mutate, 'frv_1', undefined);
  assert.equal(calls.length, 0, 'no rows → no call');
  S.S.ledger.storeDoubtChecks(mutate, 'frv_1', [
    { id: 'W1.D1', check: 'handled_ok', evidence: 'lib/a.js:1' },
    { id: 'W1.D2', check: 'real_gap', evidence: 'lib/b.js:2' },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'insertDoubtChecks');
  assert.equal(calls[0].args.reviewId, 'frv_1');
  assert.deepEqual(calls[0].args.checks, [
    { doubtId: 'W1.D1', checkResult: 'handled_ok', evidence: 'lib/a.js:1' },
    { doubtId: 'W1.D2', checkResult: 'real_gap', evidence: 'lib/b.js:2' },
  ]);
});

test('storeDoubtChecks: a throwing/failing store write is REPORTED, never thrown (the verdict stands)', () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    assert.doesNotThrow(() => S.S.ledger.storeDoubtChecks(() => { throw new Error('store_unavailable'); }, 'frv_1', [
      { id: 'W1.D1', check: 'handled_ok', evidence: 'x' },
    ]));
    assert.doesNotThrow(() => S.S.ledger.storeDoubtChecks('not a function', 'frv_1', [{ id: 'W1.D1', check: 'handled_ok', evidence: 'x' }]));
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.some((line) => line.includes('could not record the doubt checks')), true);
});

// ===================================================================================================
// requiredDoubtIdsForRow / collectLedgers — the door's two façades.
// ===================================================================================================

test('requiredDoubtIdsForRow: flag off, no cwd, or no file → [], never a throw', async () => {
  const dir = S.preportWith.tmpDir();
  const seams = S.preportWith.fsSeams();
  assert.deepEqual(await S.S.ledger.requiredDoubtIdsForRow({ enabled: false, cwd: dir, briefDir: '.ctm-checkpoint', head: 'a'.repeat(40), slot: 1 }), []);
  assert.deepEqual(await S.S.ledger.requiredDoubtIdsForRow({ cwd: '', briefDir: '.ctm-checkpoint', head: 'a'.repeat(40), slot: 1 }), []);
  assert.deepEqual(await S.S.ledger.requiredDoubtIdsForRow({ cwd: dir, briefDir: '.ctm-checkpoint', head: 'a'.repeat(40), slot: 1 }), []);
  assert.deepEqual(await S.S.ledger.requiredDoubtIdsForRow(undefined), []);
  // With the file present it re-reads the ids for THAT slot.
  const briefDir = path.join(dir, '.ctm-checkpoint');
  fs.mkdirSync(briefDir);
  fs.writeFileSync(path.join(briefDir, S.S.ledger.sideFileName('a'.repeat(12), 2)), '## Doubts you must row\n- W1.D1\n');
  assert.deepEqual(
    await S.S.ledger.requiredDoubtIdsForRow({ cwd: dir, briefDir: '.ctm-checkpoint', head: 'a'.repeat(40), slot: 2, readText: seams.readText }),
    ['W1.D1'],
  );
});

test('collectLedgers: flag off → null (no side file, no required id); flag on → the sources; a failure → []', async () => {
  const dir = S.preportWith.tmpDir();
  const leadFile = path.join(dir, 'lead.md');
  fs.writeFileSync(leadFile, S.preportWith.reportWith({ doubts: [{ id: 'D1', disposition: 'open_risk', text: 'r', evidence: '' }] }));
  assert.equal(await S.S.ledger.collectLedgers({ doubtLedgerEnabled: false }, { input: { ledgerPath: leadFile } }), null);
  const sources = await S.S.ledger.collectLedgers(
    { doubtLedgerEnabled: true, listLeadWorkers: () => [], ledgerAllowedRoots: [dir] },
    { input: { ledgerPath: leadFile }, callerCtmSessionId: 'sess-lead' },
  );
  assert.deepEqual(sources.map((s) => s.label), ['L']);
  const broken = await S.S.ledger.collectLedgers(
    { doubtLedgerEnabled: true, listLeadWorkers: () => { throw new Error('boom'); }, ledgerAllowedRoots: [dir] },
    { input: null, callerCtmSessionId: 'sess-lead' },
  );
  assert.deepEqual(broken.map((s) => s.label), ['L']);
});

test('writeLedgerSideFile: renders through the injected writer, or null with no sources / no writer', async () => {
  const dir = S.preportWith.tmpDir();
  const writes = [];
  const writeSideFile = async (cwd, name, content) => { writes.push({ cwd, name, content }); return path.join(cwd, name); };
  const result = await S.S.ledger.writeLedgerSideFile({
    writeSideFile, cwd: dir, head12: 'a'.repeat(12), slot: 2,
    sources: [{ label: 'L', title: 'lead', ok: true, ledger: { claims: [], doubts: [], probes: [], tests: [], conflicts: [] } }],
  });
  assert.equal(result, path.join(dir, 'final-aaaaaaaaaaaa.s2.ledger.md'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].name, 'final-aaaaaaaaaaaa.s2.ledger.md');
  assert.match(writes[0].content, /^# Work ledger\n/);
  assert.equal(await S.S.ledger.writeLedgerSideFile({ writeSideFile, cwd: dir, head12: 'a'.repeat(12), slot: 1, sources: null }), null);
  assert.equal(await S.S.ledger.writeLedgerSideFile({ writeSideFile: null, cwd: dir, head12: 'a'.repeat(12), slot: 1, sources: [] }), null);
});

// ===================================================================================================
// v90: the ensure-only
// `lane_review_doubt_checks` DDL — created on a bare handle, idempotent on a second call, and closed
// to the three-value check vocabulary.
// ===================================================================================================

{ const __split_t = require('../../../../../lib/migrations/v90-lane-review-ledger'); S.S.LANE_REVIEW_DOUBT_CHECKS_DDL = __split_t.LANE_REVIEW_DOUBT_CHECKS_DDL; }

S.S.V90_DBS = [];
test.after(() => {
  for (const db of S.S.V90_DBS) db.close();
});

test('v90: the ensure creates the table (and its v86 FK target) on a bare handle', () => {
  const db = S.preportWith.bareDb();
  S.S.ensureLaneReviewDoubtChecksSchema({ getDb: () => db });
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lane_review_doubt_checks'").get();
  assert.equal(table.name, 'lane_review_doubt_checks');
  // The FK target v86 owns is created too (an FK on a missing table is an error, not a no-op).
  const base = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lane_final_reviews'").get();
  assert.equal(base.name, 'lane_final_reviews');
  const columns = db.prepare('PRAGMA table_info(lane_review_doubt_checks)').all().map((c) => c.name);
  assert.deepEqual(columns, ['review_id', 'doubt_id', 'check_result', 'evidence']);
});

test('v90: a SECOND ensure is a byte-for-byte no-op (the DDL is `IF NOT EXISTS` throughout)', () => {
  const db = S.preportWith.bareDb();
  S.S.ensureLaneReviewDoubtChecksSchema({ getDb: () => db });
  const before = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'lane_review_doubt_checks'").get().sql;
  assert.doesNotThrow(() => S.S.ensureLaneReviewDoubtChecksSchema({ getDb: () => db }));
  const after = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'lane_review_doubt_checks'").get().sql;
  assert.equal(after, before, 'the schema is identical after the second call');
});

test('v90: `getDb` is required (a typed TypeError, never a silent no-op)', () => {
  assert.throws(() => S.S.ensureLaneReviewDoubtChecksSchema({}), TypeError);
  assert.throws(() => S.S.ensureLaneReviewDoubtChecksSchema(), TypeError);
});

test('v90: the CHECK closes `check_result` to the three DOUBT_CHECKS values, and the PK rejects a duplicate', () => {
  const db = S.preportWith.bareDb();
  S.S.ensureLaneReviewDoubtChecksSchema({ getDb: () => db });
  db.prepare("INSERT INTO lane_final_reviews (id, ticket_id, round, head, merge_base, lead_model, reviewer_model, reviewer_route, state, requested_at) VALUES ('frv_1','lane_1',1,'h','m','lead','m','r','requested','t')").run();
  const insert = db.prepare('INSERT INTO lane_review_doubt_checks (review_id, doubt_id, check_result, evidence) VALUES (?,?,?,?)');
  insert.run('frv_1', 'W1.D1', 'handled_ok', 'lib/a.js:1');
  assert.throws(() => insert.run('frv_1', 'W1.D1', 'not_a_gap', 'x'), /UNIQUE|PRIMARY/, 'the (review_id, doubt_id) PK rejects a duplicate');
  assert.throws(() => insert.run('frv_1', 'W1.D2', 'maybe', 'x'), /CHECK/, 'a check_result outside the vocabulary is refused');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lane_review_doubt_checks').get().n, 1);
});

test('v90: the DDL is the documented contract verbatim (a pin on the one literal)', () => {
  assert.match(S.S.LANE_REVIEW_DOUBT_CHECKS_DDL, /CREATE TABLE IF NOT EXISTS lane_review_doubt_checks \(/);
  assert.match(S.S.LANE_REVIEW_DOUBT_CHECKS_DDL, /check_result TEXT NOT NULL CHECK \(check_result IN \('handled_ok','real_gap','not_a_gap'\)\)/);
  assert.match(S.S.LANE_REVIEW_DOUBT_CHECKS_DDL, /PRIMARY KEY \(review_id, doubt_id\)/);
});

// ===================================================================================================
// The test-over-note fields AT THE DOOR — the refusal, the stored test/basis columns, the
// conflicts listed under "Raised doubts", and the `collectConflicts` flattener.
// ===================================================================================================

{ const __split_t = require('../../../../../lib/lane-review/constants'); S.NOTE_TEST_PRECEDENCE_LINES = __split_t.NOTE_TEST_PRECEDENCE_LINES; S.REVIEW_CONFLICT_RULE_LINE = __split_t.REVIEW_CONFLICT_RULE_LINE; }
{ const __split_t = require('../../../../../lib/migrations/v90-lane-review-ledger'); S.LANE_REVIEW_FINDINGS_ADD_COLUMNS = __split_t.LANE_REVIEW_FINDINGS_ADD_COLUMNS; }

test('door: a `changes_test` finding with NO basis settles invalid `test_change_without_basis`', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { request, settled } = await requestAnd.requestAndSettle(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 60,
    findings: [{ id: 'F1-1', status: 'new', severity: 'blocking', file: 'lib/a.js', line: 1, text: 'x', changes_test: true }],
  }));
  assert.equal(settled.state, 'invalid');
  assert.equal(settled.reason, 'test_change_without_basis');
  assert.equal(requestAnd.findingRows(w.db, request.review_id).length, 0, 'a refused verdict stores no finding rows');
});

test('door: a `changes_test` finding WITH test+basis settles and stores the test/basis columns', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { request, settled } = await requestAnd.requestAndSettle(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 60,
    findings: [
      { id: 'F1-1', status: 'new', severity: 'blocking', file: 'lib/a.js', line: 1, text: 'x', changes_test: true, test: 'tests/a.test.js::keeps the old value', basis: 'the task says the value must change' },
      { id: 'F1-2', status: 'new', severity: 'nit', file: null, line: null, text: 'style' },
    ],
  }));
  assert.equal(settled.state, 'done');
  assert.deepEqual(requestAnd.findingRows(w.db, request.review_id), [
    { finding_id: 'F1-1', source: 'reviewer', changes_test: 1, test_ref: 'tests/a.test.js::keeps the old value', basis: 'the task says the value must change' },
    { finding_id: 'F1-2', source: 'reviewer', changes_test: 0, test_ref: null, basis: null },
  ]);
});

test('door: with CTM_NOTE_TEST_PRECEDENCE off a basis-less `changes_test` verdict still settles', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { settled } = await requestAnd.withNoteTest('0', () => requestAnd.requestAndSettle(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 60,
    findings: [{ id: 'F1-1', status: 'new', severity: 'blocking', file: 'lib/a.js', line: 1, text: 'x', changes_test: true }],
  })));
  assert.equal(settled.state, 'done', 'the flag-off parser ignores the three fields entirely');
  assert.equal(settled.reason, undefined);
});

// ===================================================================================================
// A round-2 final brief whose ledger records a `kept_test` conflict lists it under "Raised
// doubts" with its finding id, and names the reviewer's rule.
// ===================================================================================================

test('a round-2 brief lists a kept_test conflict under "Raised doubts" with its finding id', () => {
  const brief = S.S.renderFinalBrief({
    head: 'a'.repeat(40), mergeBase: 'c'.repeat(40), round: 2,
    diffPath: '/wt/.ctm-checkpoint/a.diff', contextPath: '/wt/.ctm-checkpoint/a.context.md',
    ledgerPath: '/wt/.ctm-checkpoint/final-aaaa.ledger.md',
    findings: [{ findingId: 'F1-1', status: 'persisting', severity: 'blocking', file: 'lib/a.js', line: 1, text: 'x', roundFirstSeen: 1 }],
    conflicts: [{ label: 'W1', findingId: 'F1-1', test: 'tests/a.test.js::keeps the old value', resolution: 'kept_test', why: 'the test encodes the done criterion' }],
  });
  assert.match(brief, /## Raised doubts/);
  assert.match(brief, /Conflicts the ledgers record \(rule on each\):/);
  assert.match(brief, /- W1 F1-1 on `tests\/a\.test\.js::keeps the old value` → kept_test — the test encodes the done criterion/);
  assert.ok(brief.includes(S.REVIEW_CONFLICT_RULE_LINE), 'the reviewer is told to rule on each conflict');
  // The rule line follows the conflicts list, both inside the "Raised doubts" section.
  assert.ok(brief.indexOf('## Raised doubts') < brief.indexOf('Conflicts the ledgers record'));
  assert.ok(brief.indexOf('Conflicts the ledgers record') < brief.indexOf(S.REVIEW_CONFLICT_RULE_LINE));
  // A brief with no ledger (or the flag off) lists nothing — the gate above keeps the earlier bytes pinned.
  const noLedger = S.S.renderFinalBrief({
    head: 'a'.repeat(40), mergeBase: 'c'.repeat(40), round: 2,
    diffPath: '/wt/.ctm-checkpoint/a.diff', contextPath: '/wt/.ctm-checkpoint/a.context.md',
    conflicts: [{ label: 'W1', findingId: 'F1-1', test: 't', resolution: 'kept_test', why: 'w' }],
  });
  assert.equal(noLedger.includes('Conflicts the ledgers record'), false);
});

test('collectConflicts: flattens every source\'s conflicts[], in order, skipping bad sources/rows', () => {
  const sources = [
    { label: 'L', ok: true, ledger: { conflicts: [{ finding_id: 'F1-1', test: 'a::t', resolution: 'kept_test', why: 'w' }] } },
    { label: 'W1', ok: false, ledger: { conflicts: [{ finding_id: 'X', test: 'x', resolution: 'kept_test', why: 'y' }] } },
    { label: 'W2', ok: true, ledger: { conflicts: [{ finding_id: 'F2-1', test: 'b::t', resolution: 'changed_test', why: 'z' }, null, 'nope'] } },
    { label: 'W3', ok: true },
    null,
  ];
  assert.deepEqual(S.S.ledger.collectConflicts(sources), [
    { label: 'L', findingId: 'F1-1', test: 'a::t', resolution: 'kept_test', why: 'w' },
    { label: 'W2', findingId: 'F2-1', test: 'b::t', resolution: 'changed_test', why: 'z' },
  ]);
  assert.deepEqual(S.S.ledger.collectConflicts(), []);
  assert.deepEqual(S.S.ledger.collectConflicts(null), []);
  assert.deepEqual(S.S.ledger.collectConflicts([]), []);
});

// ===================================================================================================
// v90: the four `lane_review_findings` ALTERs — present on a bare handle,
// idempotent, and carrying the documented column defaults.
// ===================================================================================================

test('v90: the ensure adds the four findings columns on a bare handle, idempotently', () => {
  const db = S.preportWith.bareDb();
  S.S.ensureLaneReviewDoubtChecksSchema({ getDb: () => db });
  const columns = db.prepare('PRAGMA table_info(lane_review_findings)').all().map((c) => c.name);
  for (const [name] of S.LANE_REVIEW_FINDINGS_ADD_COLUMNS) assert.ok(columns.includes(name), `column ${name} exists`);
  // Verbatim — the four ALTERs, each guarded by PRAGMA table_info.
  assert.equal(S.LANE_REVIEW_FINDINGS_ADD_COLUMNS.length, 4);
  assert.match(S.LANE_REVIEW_FINDINGS_ADD_COLUMNS[0][1], /ADD COLUMN source TEXT NOT NULL DEFAULT 'reviewer'/);
  assert.match(S.LANE_REVIEW_FINDINGS_ADD_COLUMNS[1][1], /ADD COLUMN changes_test INTEGER NOT NULL DEFAULT 0/);
  assert.match(S.LANE_REVIEW_FINDINGS_ADD_COLUMNS[2][1], /ADD COLUMN test_ref TEXT/);
  assert.match(S.LANE_REVIEW_FINDINGS_ADD_COLUMNS[3][1], /ADD COLUMN basis TEXT/);
  // A SECOND ensure adds nothing (the guarded ALTERs are no-ops).
  const before = db.prepare('PRAGMA table_info(lane_review_findings)').all();
  assert.doesNotThrow(() => S.S.ensureLaneReviewDoubtChecksSchema({ getDb: () => db }));
  assert.deepEqual(db.prepare('PRAGMA table_info(lane_review_findings)').all(), before, 'the schema is identical after the second call');
  // The column defaults are what a write that omits the three fields lands on.
  db.prepare("INSERT INTO lane_final_reviews (id, ticket_id, round, head, merge_base, lead_model, reviewer_model, reviewer_route, state, requested_at) VALUES ('frv_2','lane_1',1,'h','m','lead','m','r','requested','t')").run();
  db.prepare("INSERT INTO lane_review_findings (review_id, finding_id, status, severity, file, line, text) VALUES ('frv_2','F1-1','new','blocking','lib/a.js',1,'x')").run();
  const row = db.prepare("SELECT source, changes_test, test_ref, basis FROM lane_review_findings WHERE finding_id = 'F1-1'").get();
  assert.deepEqual(row, { source: 'reviewer', changes_test: 0, test_ref: null, basis: null });
});

test('the two fixer sentences are ONE literal shared by every site (constants pin)', () => {
  assert.equal(S.NOTE_TEST_PRECEDENCE_LINES.length, 2);
  assert.match(S.NOTE_TEST_PRECEDENCE_LINES[0], /existing test outranks a finding/);
  assert.match(S.NOTE_TEST_PRECEDENCE_LINES[0], /kept_test/);
  assert.match(S.NOTE_TEST_PRECEDENCE_LINES[1], /Fix the class this finding describes; its examples are a sample\./);
});

// ===================================================================================================
// The WARM re-review continuation NAMES this round's CTM-run importer
// receipt (`<head12>[.s2].tests.md`), the same side file the fresh brief names — a resumed reviewer is
// pointed at it instead of being left to think no receipt exists. The warm DOOR case itself (which seam
// it calls, the delta file, the round-2 row) is pinned in init/01.js; this pins the importer-receipt field of the
// `reviewContinuation` object those cases already assert.
// ===================================================================================================

/** The brief renderer, reached the same way init/01.js reaches it (a require, never a `state.js` field). */
S.checkpointBrief = require('../../../../../lib/lane-trial/checkpoint-brief');

test('the warm re-review continuation names the importer receipt side file', async (t) => {
  const { repo, result, continuation } = await requestAnd.warmContinuation(t, true);
  // The FULL joined path in the reviewer's own lane worktree — the same `cwd`+`BRIEF_DIR`+name the door's
  // other side files get, so a resumed reviewer can actually open it (the bare name did not).
  assert.equal(continuation.testsPath, path.join(repo.dir, '.ctm-checkpoint', `final-${result.head.slice(0, 12)}.tests.md`));
  assert.match(continuation.testsPath, /\/\.ctm-checkpoint\/final-[0-9a-f]{12}\.tests\.md$/, 'the resumed reviewer is pointed at the receipt it can open');
  // And the renderer turns it into the sentence the reviewer reads (the receipt is never run by them).
  assert.match(S.checkpointBrief.renderReReviewContinuation(continuation), /you do not run them/);
});

test('with the receipt flag off the warm continuation carries no testsPath', async (t) => {
  const { continuation } = await requestAnd.warmContinuation(t, false);
  assert.equal(continuation.testsPath, '', 'empty when the flag is off');
  assert.doesNotMatch(S.checkpointBrief.renderReReviewContinuation(continuation), /tests\.md/);
});

test('door: a decisive blocking finding with only reasoning evidence is refused `unchecked_decisive`', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { request, settled, delivered } = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 70, findings: [requestAnd.decisiveFinding()],
  }), { mounted: true });

  assert.equal(settled.state, 'invalid');
  assert.equal(settled.reason, 'unchecked_decisive');
  assert.equal(settled.parsed, undefined, 'a refused verdict carries no parsed block');
  assert.equal(delivered.length, 0, 'nothing is delivered for a refused verdict');
  // A refusal is not a round — no escalation and no finding row, so the escalation streak is untouched
  // (the streak rule itself is pinned by tests/final-review-escalation.test.js).
  assert.equal(settled.escalation, null);
  assert.equal(requestAnd.findingRows(w.db, request.review_id).length, 0, 'a refused verdict stores no finding rows');
});

test('door: the same finding WITH `unsettleable` settles and lists under "Doubts to test"', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { settled, delivered } = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 70,
    findings: [requestAnd.decisiveFinding({ unsettleable: 'oracle_not_in_inputs', tried: 'ran the suite at head and merge_base; needs the oracle' })],
  }), { mounted: true });

  assert.equal(settled.state, 'done', 'a labelled decisive finding no longer refuses');
  assert.equal(settled.verdict, 'request_changes');
  assert.equal(settled.parsed.findings[0].unsettleable, 'oracle_not_in_inputs');
  assert.equal(settled.escalation, null);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].kind, 'correction');
  assert.match(delivered[0].text, /Doubts to test \(the reviewer could not verify these\):/);
  assert.match(delivered[0].text, /F1-1 \[unchecked\] lib\/a\.js:3 — the value is wrong \(unchecked: oracle_not_in_inputs\)/);
});

test('door: with the probe door unavailable the same finding settles and CTM LABELS it `door_unavailable`', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { settled, delivered } = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 70, findings: [requestAnd.decisiveFinding()],
  }), { mounted: false });

  assert.equal(settled.state, 'done', 'the refusal cannot fire when the door was down');
  assert.equal(settled.verdict, 'request_changes');
  assert.equal(settled.parsed.findings[0].unsettleable, 'door_unavailable', 'CTM itself sets the label');
  assert.equal(settled.escalation, null);
  assert.match(delivered[0].text, /\(unchecked: door_unavailable\)/);
});

test('flag: CTM_UNCHECKED_DECISIVE_REFUSAL=0 refuses nothing, while the CTM label stays', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  // Door AVAILABLE + an unlabelled reasoning finding: ON this refuses; OFF it settles.
  const onDeps = await requestAnd.withUncheckedDecisive(undefined, () => requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 70, findings: [requestAnd.decisiveFinding()],
  }), { mounted: true }));
  assert.equal(onDeps.settled.reason, 'unchecked_decisive');

  const repo2 = S.preportWith.laneRepo(t);
  const w2 = S.preportWith.world({ workspacePath: repo2.dir });
  const off = await requestAnd.withUncheckedDecisive('0', () => requestAnd.requestAndSettleWithOpts(w2, repo2, (head) => ({
    head, verdict: 'request_changes', confidence: 70, findings: [requestAnd.decisiveFinding()],
  }), { mounted: true }));
  assert.equal(off.settled.state, 'done', 'the kill switch refuses nothing');
  assert.equal(off.settled.reason, undefined);

  // …and with the door down the label is written whether the flag is on or off.
  const repo3 = S.preportWith.laneRepo(t);
  const w3 = S.preportWith.world({ workspacePath: repo3.dir });
  const offDown = await requestAnd.withUncheckedDecisive('0', () => requestAnd.requestAndSettleWithOpts(w3, repo3, (head) => ({
    head, verdict: 'request_changes', confidence: 70, findings: [requestAnd.decisiveFinding()],
  }), { mounted: false }));
  assert.equal(offDown.settled.parsed.findings[0].unsettleable, 'door_unavailable', 'rows are still labelled with the flag off');
});