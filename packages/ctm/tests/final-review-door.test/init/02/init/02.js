// @test-inputs: ../../../../../lib/lane-review/final-review.js ../../../../../lib/lane-review/reviewer-pick.js ../../../../../lib/lane-review/constants.js ../../../../../lib/lane-review/finding-evidence.js ../../../../../lib/lane-review/store.js ../../../../../lib/lane-review/doubt-ledger.js ../../../../../lib/lane-review/final-review-flag.js ../../../../../lib/storage/lane-review-store.js ../../../../../lib/migrations/v86-lane-final-reviews.js ../../../../../lib/migrations/v90-lane-review-ledger.js ../../../../../lib/landing/final-review-gate.js ../../../../../lib/landing/git.js ../../../../../lib/lane-trial/checkpoint.js ../../../../../lib/lane-trial/checkpoint-brief.js ../../../../../lib/program/lane-marker.js ../../../../../lib/program/report.js ../../../../../lib/program/staffing.js ../../../../../lib/program/program-spend.js ../../../../../lib/storage/program-store.js ../../../../../lib/api/programs.js ../../../../../lib/api/programs/ ../../../../../lib/session-create/delegate-worker/parts/02-retire-worker.js ../../../../../../shared/work-ledger.js
'use strict';
const S = require('../state');
const requestAnd = require('../parts/01-request-and');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const SESSION = 'sess-final-lane';



test('(door): a finding whose cited receipts fail the same at head and merge_base becomes an open question', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  // Two receipts of the SAME request (equal `script_sha256`) failing the SAME way (both exit 1) — one at
  // head, one at merge_base. Their `output_sha256` DIFFER, exactly as two real runs of the same request do:
  // the stored output carries the harness's own per-run lines (`[slot-broker] …`, `[bounded] start …
  // pgid=…`, `elapsedMs=…`), so digest equality would make the demotion dead in production. "Fails the same way"
  // is the request key plus the FAILURE (exit code / timeout), never the output digest.
  const requestKey = 'f'.repeat(64);
  const receipts = new Map([
    ['PR-111111111111', { lane_ticket_id: w.ticketId, rev_label: 'head', exit_code: 1, timed_out: 0, script_sha256: requestKey, output_sha256: 'a'.repeat(64), requester_role: 'reviewer' }],
    ['PR-222222222222', { lane_ticket_id: w.ticketId, rev_label: 'merge_base', exit_code: 1, timed_out: 0, script_sha256: requestKey, output_sha256: 'b'.repeat(64), requester_role: 'reviewer' }],
  ]);
  const { settled, delivered } = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 70,
    // NO `basis`: nothing the task asked for — so the pre-existing failure is not this change's to fix.
    findings: [requestAnd.decisiveFinding({ text: 'the importer fails: PR-111111111111 at head, PR-222222222222 at merge_base' })],
  }), { mounted: true, receipts });

  assert.equal(settled.state, 'done', 'a demoted finding no longer refuses (the demotion runs before the refusal)');
  assert.equal(settled.parsed.findings.length, 0, 'moved out of blockings');
  assert.deepEqual(settled.parsed.openQuestions, [{
    id: 'Q1', kind: 'preexisting', text: 'the importer fails: PR-111111111111 at head, PR-222222222222 at merge_base',
    file: 'lib/a.js', line: 3,
  }]);
  assert.equal(settled.preexisting_demoted_count, 1, 'the count rides the settle answer');
  assert.match(delivered[0].text, /Open questions \(answer each in your ledger\):/);
  assert.match(delivered[0].text, /Q1 \[preexisting\] lib\/a\.js:3 — the importer fails/);
  assert.doesNotMatch(delivered[0].text, /F1-1 \[blocking\]/, 'the demoted row is no longer a blocker');
});

test('(door): a `basis` keeps the same finding blocking (an asked-for behaviour is not pre-existing)', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const requestKey = 'f'.repeat(64);
  const outputDigest = 'e'.repeat(64);
  const receipts = new Map([
    ['PR-111111111111', { lane_ticket_id: w.ticketId, rev_label: 'head', exit_code: 1, timed_out: 0, script_sha256: requestKey, output_sha256: outputDigest, requester_role: 'reviewer' }],
    ['PR-222222222222', { lane_ticket_id: w.ticketId, rev_label: 'merge_base', exit_code: 1, timed_out: 0, script_sha256: requestKey, output_sha256: outputDigest, requester_role: 'reviewer' }],
  ]);
  const { settled } = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 70,
    findings: [requestAnd.decisiveFinding({
      text: 'the importer fails: PR-111111111111 at head, PR-222222222222 at merge_base',
      // The demotion's exemption: `basis` is read only for a `changes_test` finding — the line that
      // asks to fix it, so the pre-existing failure is still this change's to fix.
      changes_test: true, test: 'tests/importer.test.js::passes at head',
      basis: 'the done criterion asks to make the importer pass at head',
      // A label so the finding settles and its (still blocking) row is observable — the demotion does not apply.
      unsettleable: 'needs_network',
    })],
  }), { mounted: true, receipts });

  assert.equal(settled.parsed.findings.length, 1, 'a basis keeps the finding blocking');
  assert.equal(settled.parsed.openQuestions, undefined, 'nothing is filed as an open question');
  assert.equal(settled.state, 'done');
});

test('(door): a DIFFERENT exit code at head and merge_base does NOT demote (the failure changed)', async (t) => {
  // Files behaviour the BASE already had. `head` exit 1 vs `merge_base` exit 2 is a DIFFERENT failure,
  // so it is not pre-existing: the finding stays blocking, and with the door available the settle refuses
  // `unchecked_decisive`.
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const requestKey = 'f'.repeat(64);
  const receipts = new Map([
    ['PR-111111111111', { lane_ticket_id: w.ticketId, rev_label: 'head', exit_code: 1, timed_out: 0, script_sha256: requestKey, output_sha256: 'a'.repeat(64), requester_role: 'reviewer' }],
    ['PR-222222222222', { lane_ticket_id: w.ticketId, rev_label: 'merge_base', exit_code: 2, timed_out: 0, script_sha256: requestKey, output_sha256: 'b'.repeat(64), requester_role: 'reviewer' }],
  ]);
  const { settled } = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 70,
    findings: [requestAnd.decisiveFinding({ text: 'the importer fails: PR-111111111111 at head, PR-222222222222 at merge_base' })],
  }), { mounted: true, receipts });

  assert.equal(settled.state, 'invalid', 'a changed failure is not pre-existing');
  assert.equal(settled.reason, 'unchecked_decisive');
  assert.equal(settled.parsed, undefined, 'the finding was NOT demoted — the verdict is refused');
});

test('(door): a timed-out run matches only another timed-out run', async (t) => {
  // "Fails the same way" for a timeout: two timed-out runs demote; a timeout against a non-zero exit does not.
  const requestKey = 'f'.repeat(64);
  const timedOut = (rev, digest, ticket) => ({ lane_ticket_id: ticket, rev_label: rev, exit_code: null, timed_out: 1, script_sha256: requestKey, output_sha256: digest, requester_role: 'reviewer' });
  const exitOne = (rev, digest, ticket) => ({ lane_ticket_id: ticket, rev_label: rev, exit_code: 1, timed_out: 0, script_sha256: requestKey, output_sha256: digest, requester_role: 'reviewer' });
  const block = (head) => ({
    head, verdict: 'request_changes', confidence: 70,
    findings: [requestAnd.decisiveFinding({ text: 'the importer hangs: PR-111111111111 at head, PR-222222222222 at merge_base' })],
  });

  // Both timed out → the same failure at both revs → demoted (state 'done', one open question).
  const repoA = S.preportWith.laneRepo(t);
  const wA = S.preportWith.world({ workspacePath: repoA.dir });
  const bothTimedOut = new Map([
    ['PR-111111111111', timedOut('head', 'a'.repeat(64), wA.ticketId)],
    ['PR-222222222222', timedOut('merge_base', 'b'.repeat(64), wA.ticketId)],
  ]);
  const a = await requestAnd.requestAndSettleWithOpts(wA, repoA, block, { mounted: true, receipts: bothTimedOut });
  assert.equal(a.settled.state, 'done', 'two timeouts are the same failure');
  assert.equal(a.settled.preexisting_demoted_count, 1);

  // Timed out at head vs exit 1 at merge_base → NOT the same failure → stays blocking → refused.
  const repoB = S.preportWith.laneRepo(t);
  const wB = S.preportWith.world({ workspacePath: repoB.dir });
  const mixed = new Map([
    ['PR-111111111111', timedOut('head', 'a'.repeat(64), wB.ticketId)],
    ['PR-222222222222', exitOne('merge_base', 'b'.repeat(64), wB.ticketId)],
  ]);
  const b = await requestAnd.requestAndSettleWithOpts(wB, repoB, block, { mounted: true, receipts: mixed });
  assert.equal(b.settled.state, 'invalid', 'a timeout is not the same failure as a non-zero exit');
  assert.equal(b.settled.reason, 'unchecked_decisive');
});

test('(door): the T4 counters are unchanged — a refused settle adds no round, a done one adds exactly one', async (t) => {
  // The T4 streak ("two consecutive settled request_changes") is pinned by tests/final-review-escalation.test.js
  // This case pins only the OBSERVABLE the change could disturb: the settle answer's own
  // escalation, which is null every time here (a single settle never reaches the T4 threshold).
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const refused = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 70, findings: [requestAnd.decisiveFinding()],
  }), { mounted: true });
  assert.equal(refused.settled.state, 'invalid');
  assert.equal(refused.settled.escalation, null);

  const done = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 70, findings: [requestAnd.decisiveFinding({ unsettleable: 'no_runtime' })],
  }), { mounted: true });
  assert.equal(done.settled.state, 'done');
  assert.equal(done.settled.escalation, null);
});

test('wiring: _settleFinalReviewForWorker passes the db module’s getWorkerSession, so the refusal is live', async (t) => {
  // The production dep builder must hand the settle the reviewer's
  // launch record, or the `unchecked_decisive` refusal is inert in production (the door state reads
  // `null`, and a null door fact refuses nothing). This proves the builder passes it AND that a decisive
  // blocking finding with only reasoning evidence is therefore refused end to end. Lives here (not in the
  // settle test) because the door file owns the worker-terminal wiring fixtures.
  const { _settleFinalReviewForWorker } = require('../../../../../lib/session-create/delegate-worker/parts/02-retire-worker');
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const door = S.preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: S.preportWith.doubtStore(w), listLeadWorkers: () => [],
  });
  const request = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, door);
  const reportPath = path.join(repo.dir, 'review-report.md');
  fs.writeFileSync(reportPath, S.preportWith.verdictText({
    head: request.head, verdict: 'request_changes', confidence: 70, findings: [requestAnd.decisiveFinding()],
  }));
  const reads = [];
  const deps = {
    dbModule: {
      dbFor: () => w.db,
      laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
      programStoreMutate: (op, args) => w.programStore.mutate(op, args),
      // The db module's OWN read, exactly as the terminal path calls it: the reviewer row carries CTM's
      // probe-door fact, so this session's door was AVAILABLE and the refusal fires.
      getWorkerSession: (ctmSessionId) => {
        reads.push(ctmSessionId);
        return { ctm_session_id: String(ctmSessionId), launch_json: JSON.stringify({ probeDoor: { mounted: true } }) };
      },
    },
  };
  const row = {
    ctm_session_id: 'sess-reviewer-1',
    launch_json: JSON.stringify({ finalReviewId: request.review_id, cwd: repo.dir, reportPath }),
  };
  const result = await _settleFinalReviewForWorker(row, deps, { terminalStatus: 'completed' });
  assert.ok(reads.length >= 1, 'the settle read the reviewer row through getWorkerSession');
  assert.deepEqual([...new Set(reads)], ['sess-reviewer-1'], 'every read named the reviewer session');
  assert.equal(result.state, 'invalid');
  assert.equal(result.reason, 'unchecked_decisive');
  assert.equal(S.S.listFinalReviews(w.db, w.ticketId).find((r) => r.id === request.review_id).state, 'invalid');

  // CONTRAST (the pre-fix behaviour): a db module that does NOT expose `getWorkerSession` — exactly what
  // the un-patched builder produced, since it passed none — leaves the door fact unknowable, so nothing is
  // refused (never refuse on a fact CTM cannot prove). This is the regression the wiring fixes.
  const repo2 = S.preportWith.laneRepo(t);
  const w2 = S.preportWith.world({ workspacePath: repo2.dir });
  const door2 = S.preportWith.doorDeps(w2, repo2.dir, {
    laneReviewStoreMutate: S.preportWith.doubtStore(w2), listLeadWorkers: () => [],
  });
  const request2 = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, door2);
  const reportPath2 = path.join(repo2.dir, 'review-report-2.md');
  fs.writeFileSync(reportPath2, S.preportWith.verdictText({
    head: request2.head, verdict: 'request_changes', confidence: 70, findings: [requestAnd.decisiveFinding()],
  }));
  const unwired = {
    dbModule: {
      dbFor: () => w2.db,
      laneReviewStoreMutate: (op, args) => w2.laneReviewStore.mutate(op, args),
      programStoreMutate: (op, args) => w2.programStore.mutate(op, args),
    },
  };
  const settled = await _settleFinalReviewForWorker(
    { ctm_session_id: 'sess-reviewer-1', launch_json: JSON.stringify({ finalReviewId: request2.review_id, cwd: repo2.dir, reportPath: reportPath2 }) },
    unwired,
    { terminalStatus: 'completed' },
  );
  assert.equal(settled.state, 'done', 'with no door fact the verdict is not refused');
});

test('(door): an approve with a `not_a_gap` reasoning dismissal opens one R doubt', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { request, settled } = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'approve', confidence: 92, findings: [],
    // A dismissal with no receipt, no `evidence_kind` — it parses as `reasoning`, so it decides nothing
    // the reviewer actually checked and must become an R doubt.
    doubts: [{ id: 'D1', check: 'not_a_gap', evidence: 'lib/a.js:1 is a style note, not a gap' }],
  }), { mounted: true });

  assert.equal(settled.state, 'done');
  assert.equal(settled.verdict, 'approve');
  assert.deepEqual(requestAnd.doubtFacts(w.db, request.review_id), { doubts_open: 1, reviewer_doubt_ids: '["R1.D1"]' });
});

test('(door): two dismissal rows open two R doubts, and `handled_ok` counts the same as `not_a_gap`', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { request, settled } = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'approve', confidence: 88, findings: [],
    doubts: [
      { id: 'D1', check: 'handled_ok', evidence: 'I read lib/a.js and the branch is guarded' },
      { id: 'D2', check: 'not_a_gap', evidence: 'the caller cannot pass a negative value' },
    ],
  }), { mounted: true });

  assert.equal(settled.state, 'done');
  assert.deepEqual(requestAnd.doubtFacts(w.db, request.review_id), { doubts_open: 2, reviewer_doubt_ids: '["R1.D1","R1.D2"]' });
});

test('(door): a CHECKED dismissal (a cited CTM receipt) opens NO R doubt', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { request, settled } = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'approve', confidence: 88, findings: [],
    // Declares `test_run` and cites CTM's OWN `T1-1` receipt — trusted evidence, so the final kind
    // stays `test_run` (never `reasoning`) and the dismissal decides nothing unchecked.
    doubts: [{ id: 'D1', check: 'not_a_gap', evidence: 'T1-1 shows the branch is covered', evidence_kind: 'test_run' }],
  }), { mounted: true });

  assert.equal(settled.state, 'done');
  assert.deepEqual(requestAnd.doubtFacts(w.db, request.review_id), { doubts_open: 0, reviewer_doubt_ids: null });
});

test('(door): a `request_changes` verdict opens no R doubt from a dismissal row', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { request, settled } = await requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'request_changes', confidence: 70, findings: [],
    // Only an APPROVE carries R doubts this way; a request_changes verdict's doubts are its own findings.
    doubts: [{ id: 'D1', check: 'not_a_gap', evidence: 'this dismissal does not open an R doubt' }],
  }), { mounted: true });

  assert.equal(settled.state, 'done');
  assert.equal(settled.verdict, 'request_changes');
  assert.deepEqual(requestAnd.doubtFacts(w.db, request.review_id), { doubts_open: 0, reviewer_doubt_ids: null });
});

test('(flag): CTM_REVIEWER_DOUBTS=0 writes no R doubt (the kill switch)', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const { request, settled } = await requestAnd.withReviewerDoubtsFlag('0', () => requestAnd.requestAndSettleWithOpts(w, repo, (head) => ({
    head, verdict: 'approve', confidence: 92, findings: [],
    doubts: [{ id: 'D1', check: 'not_a_gap', evidence: 'lib/a.js:1 is a style note, not a gap' }],
  }), { mounted: true }));

  assert.equal(settled.state, 'done');
  assert.deepEqual(requestAnd.doubtFacts(w.db, request.review_id), { doubts_open: 0, reviewer_doubt_ids: null });
});

test('(store): the settle records `doubts_open`/`reviewer_doubt_ids`, and insertDoubtClosure closes one', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  S.S.ensureLaneReviewDoubtChecksSchema({ getDb: () => w.db });
  w.laneReviewStore.mutate('insertFinalReview', {
    id: 'frv_close', ticketId: w.ticketId, round: 1, head: 'a'.repeat(40), mergeBase: 'b'.repeat(40),
    patchId: null, leadModel: 'm', workerCtmSessionId: 'sess-r1', workerGeneration: 1,
    reviewerMode: 'fresh', reviewerReason: 'no_prior', reviewerModel: 'm', reviewerRoute: 'r',
    state: 'requested', verdict: null, confidence: null, findingsCount: 0, invalidReason: null,
    escalatedTrigger: null, requestedAt: '2026-11-27T00:00:00.000Z', settledAt: null,
  });
  assert.equal(w.laneReviewStore.mutate('settleFinalReviewRow', {
    id: 'frv_close', state: 'done', verdict: 'approve', settledAt: '2026-11-27T00:00:01.000Z',
    counts: { doubtsOpen: 1, reviewerDoubtIds: '["R1.D1"]' },
  }), 1);
  assert.deepEqual(requestAnd.doubtFacts(w.db, 'frv_close'), { doubts_open: 1, reviewer_doubt_ids: '["R1.D1"]' });

  const written = w.laneReviewStore.mutate('insertDoubtClosure', {
    reviewId: 'frv_close', doubtId: 'R1.D1', how: 're_review', evidence: 'the re-review found no gap', closedAt: '2026-11-27T01:00:00.000Z',
  });
  assert.equal(written, 1);
  assert.deepEqual(
    w.db.prepare('SELECT review_id, doubt_id, how FROM lane_review_doubt_closures WHERE review_id = ?').all('frv_close'),
    [{ review_id: 'frv_close', doubt_id: 'R1.D1', how: 're_review' }],
  );
  // The PK is (review_id, doubt_id): a replay REPLACEs, so the gate's `doubts_open − closures` never double-counts.
  assert.equal(w.laneReviewStore.mutate('insertDoubtClosure', {
    reviewId: 'frv_close', doubtId: 'R1.D1', how: 'new_head', evidence: 'a replayed closure', closedAt: '2026-11-27T02:00:00.000Z',
  }), 1);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM lane_review_doubt_closures WHERE review_id = ?').get('frv_close').n, 1, 'the replay left ONE row');

  // The failure path: a missing required field is the store\'s typed `invalid_args` — never a silent write.
  assert.throws(
    () => w.laneReviewStore.mutate('insertDoubtClosure', { reviewId: 'frv_close', doubtId: 'R1.D9', how: 're_review', closedAt: 'z' }),
    (error) => error.code === 'invalid_args',
  );
  // ... and a `how` outside the closed vocabulary is refused by the table\'s own CHECK (no row written).
  assert.throws(
    () => w.laneReviewStore.mutate('insertDoubtClosure', { reviewId: 'frv_close', doubtId: 'R1.D9', how: 'bogus', evidence: 'x', closedAt: 'z' }),
    /CHECK constraint failed/,
  );
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM lane_review_doubt_closures WHERE doubt_id = 'R1.D9'").get().n, 0);
});

// ===================================================================================================
// The CLOSURE ROUND TRIP. A lead closes R doubts inside its own work ledger, and passes that ledger
// to `memda_checkpoint_review {kind:'final', ledger_path}`. A changed head opens a normal new review
// round. The round's side file lists, under the "Doubts you must row" heading, each R doubt the
// ledger still leaves open — and the reviewer must row every one of them (`doubt_unchecked`).
//
// These cases drive that path ONLY through production code: the door's request/settle opens the doubt,
// the door's own settle writes the closure (its `storeDoubtOutcomes` call → the store's
// `insertDoubtClosure` op), and the LANDING GATE — `finalReviewPrecheck` over its real read-only store
// reader — refuses the tip and then admits it. Nothing here calls `insertDoubtClosure` itself.
// ===================================================================================================


{ const __split_t = require('../../../../../lib/landing/git'); S.runGitRaw = __split_t.runGitRaw; }
S.gate = require('../../../../../lib/landing/final-review-gate');

test('(e2e): the gate refuses an approve with a reasoning dismissal, and the next round closes it', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = requestAnd.fileWorld(repo.dir);
  const dbPath = path.join(repo.dir, 'core.db');
  const deps = S.preportWith.doorDeps(w, repo.dir, { laneReviewStoreMutate: S.preportWith.doubtStore(w), listLeadWorkers: () => [] });
  const settle = S.preportWith.settleDepsFor(w, deps);

  // An approve that dismisses a doubt on reasoning evidence alone opens R1.D1.
  const r1 = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  const s1 = await S.S.finalReview.settleFinalReview({
    reviewId: r1.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: r1.head, verdict: 'approve', confidence: 92, findings: [],
      doubts: [{ id: 'D1', check: 'not_a_gap', evidence: 'lib/a.js:1 is a style note, not a gap' }],
    }),
  }, settle);
  assert.equal(s1.state, 'done');
  assert.deepEqual(requestAnd.doubtFacts(w.db, r1.review_id), { doubts_open: 1, reviewer_doubt_ids: '["R1.D1"]' });

  // The PRODUCTION gate refuses this tip, naming the open id and the closing call (a message, never a stall).
  assert.throws(() => requestAnd.gateDecisionFor(repo, dbPath, r1.head), (error) => {
    assert.equal(error.code, 'final_review_doubts_open');
    assert.equal(error.review_id, r1.review_id);
    assert.deepEqual(error.doubt_ids, ['R1.D1']);
    assert.equal(error.next_step, S.gate.NEXT_STEP_REQUIRED);
    return true;
  });

  // The second round — the lead commits the fix. The open R doubt rides into the NEW round's ledger side file…
  S.preportWith.commitOnLane(repo, 'b.txt', 'b\n');
  const r2 = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  assert.equal(r2.round, 2);
  assert.notEqual(r2.head, r1.head);
  const side2 = fs.readFileSync(S.preportWith.checkpointPath(repo.dir, `final-${r2.head.slice(0, 12)}.ledger.md`), 'utf8');
  assert.match(side2, /## R1 — reviewer doubts/, 'the prior approve is its own ledger source');
  assert.match(side2, /## Doubts you must row\n- R1\.D1\n/, 'the still-open R doubt must be rowed');
  assert.deepEqual(S.S.doubtLedger.parseRequiredDoubtIds(side2), ['R1.D1']);

  // …and the reviewer ROWS it. The DOOR's own settle writes the closure, against the OPENING approve row.
  const s2 = await S.S.finalReview.settleFinalReview({
    reviewId: r2.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: r2.head, verdict: 'approve', confidence: 92, findings: [],
      doubts: [{ id: 'R1.D1', check: 'not_a_gap', evidence: 'confirmed: lib/a.js:1 is a style note' }],
    }),
  }, settle);
  assert.equal(s2.state, 'done');
  assert.deepEqual(
    w.db.prepare('SELECT review_id, doubt_id, how FROM lane_review_doubt_closures ORDER BY doubt_id').all(),
    [{ review_id: r1.review_id, doubt_id: 'R1.D1', how: 'new_head' }],
    'the closure is written by the door\'s settle, against the approve row that opened it',
  );

  // …so the gate ADMITS the tip. The refusal is always actionable.
  assert.deepEqual(requestAnd.gateDecisionFor(repo, dbPath, r2.head), { ok: true, gated: true, by: 'head', review_id: r2.review_id });
});

test('(e2e): a SAME-HEAD warm re-review closes the R doubts `how=re_review` and the gate admits', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = requestAnd.fileWorld(repo.dir);
  const dbPath = path.join(repo.dir, 'core.db');
  // The lane's code is FINISHED: nothing is committed between the two requests, so the head never moves.
  // The second request must therefore be a WARM re-review of the SAME head — the only way out of the gate refusal
  // that does not need a dummy commit. Warm needs the prior reviewer resumable + a call
  // inside the window; the launcher is stubbed so the try is never resumed for real.
  const resumes = [];
  const deps = S.preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: S.preportWith.doubtStore(w), listLeadWorkers: () => [],
    getWorkerSession: (id) => (String(id) === 'sess-reviewer-1'
      ? S.preportWith.warmWorkerRow({ ctm_session_id: 'sess-reviewer-1' }) : null),
    readNewestCall: async () => S.preportWith.warmLastCall(),
    resumeWorkerSession: async (id, opts) => {
      resumes.push({ id, opts });
      return { accepted: true, ctm_session_id: String(id), generation: 2 };
    },
  });
  const settle = S.preportWith.settleDepsFor(w, deps);

  // An approve with TWO reasoning dismissals opens R1.D1 and R1.D2 on this head.
  const r1 = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  const s1 = await S.S.finalReview.settleFinalReview({
    reviewId: r1.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: r1.head, verdict: 'approve', confidence: 90, findings: [],
      doubts: [
        { id: 'D1', check: 'not_a_gap', evidence: 'a.txt:1 is a style note, not a gap' },
        { id: 'D2', check: 'handled_ok', evidence: 'the caller cannot pass an empty name' },
      ],
    }),
  }, settle);
  assert.equal(s1.state, 'done');
  assert.deepEqual(requestAnd.doubtFacts(w.db, r1.review_id), { doubts_open: 2, reviewer_doubt_ids: '["R1.D1","R1.D2"]' });

  // The tip is held, naming BOTH ids — a refusal the lead can act on, never a stall.
  assert.throws(() => requestAnd.gateDecisionFor(repo, dbPath, r1.head), (error) => {
    assert.equal(error.code, 'final_review_doubts_open');
    assert.equal(error.review_id, r1.review_id);
    assert.deepEqual(error.doubt_ids, ['R1.D1', 'R1.D2']);
    return true;
  });

  // The lead re-requests on the SAME head with a ledger marking R1.D1 `open_risk` — i.e. it closes nothing.
  // The parser ACCEPTS the qualified id (`DOUBT_ID_RE` is `/^(?:R\d+\.)?D\d+$/`), so this source is a real
  // source, not a refused one: the lead's re-disposition rides into the side file, and the owed set stays
  // exactly the two open ids `[R1.D1, R1.D2]` (the qualified row is not re-namespaced into `L.R1.D1`).
  const ledger = path.join(repo.dir, 'lead-ledger.md');
  fs.writeFileSync(ledger, 'Lead prose.\n\n```work-ledger\n'
    + JSON.stringify({
      claims: [],
      doubts: [{ id: 'R1.D1', text: 'is it a gap?', disposition: 'open_risk', evidence: 'a.txt:1 is still unguarded' }],
      probes: [], tests: [], conflicts: [],
    })
    + '\n```\n');
  const r2 = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION, ledgerPath: ledger }, deps);
  // A NEW row at the SAME head: the done-row reuse is skipped because the lane still OWES an open R doubt.
  assert.notEqual(r2.review_id, r1.review_id, 'the done row is NOT reused — a re-review opens');
  assert.equal(r2.head, r1.head, 'the head never moved');
  assert.equal(r2.round, 1, 'a same-head re-review is NOT a new round');
  assert.equal(r2.reviewer.mode, 'warm', 'the SAME reviewer was re-engaged');
  assert.equal(resumes.length, 1, 'exactly one warm resume, no fresh launch');
  assert.equal(resumes[0].id, r1.worker_ctm_session_id, 'the round-1 reviewer is the one resumed');
  // …and the side file it must row names exactly the two open ids (the required-doubt rule).
  const side2 = fs.readFileSync(S.preportWith.checkpointPath(repo.dir, `final-${r2.head.slice(0, 12)}.ledger.md`), 'utf8');
  // The lead's ledger parses as a source, not a refusal: its `R1.D1` row renders (with its own id)
  // under the lead section and no source line reads `ledger missing`. A refused source would render
  // `ledger missing: bad_field` and lose its dispositions.
  assert.match(side2, /## L — lead\n- claims: \(none\)\n- doubts:\n  - R1\.D1 \[open_risk\] — is it a gap\?/, 'the lead\'s qualified row parsed and renders');
  assert.doesNotMatch(side2, /ledger missing/, 'no source was refused');
  assert.match(side2, /## Doubts you must row\n- R1\.D1\n- R1\.D2\n/, 'both open R ids must be rowed');
  assert.deepEqual(S.S.doubtLedger.parseRequiredDoubtIds(side2), ['R1.D1', 'R1.D2']);

  // The reviewer ROWS both, on CHECKED evidence (a cited CTM receipt), so neither is a new doubt — and the
  // door's own settle writes the closures against the approve row that OPENED them, at the SAME head.
  const s2 = await S.S.finalReview.settleFinalReview({
    reviewId: r2.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: r2.head, verdict: 'approve', confidence: 92, findings: [],
      doubts: [
        { id: 'R1.D1', check: 'not_a_gap', evidence: 'T1-1 shows a.txt:1 is a style note', evidence_kind: 'test_run' },
        { id: 'R1.D2', check: 'handled_ok', evidence: 'T1-2 shows the call site is guarded', evidence_kind: 'test_run' },
      ],
    }),
  }, settle);
  assert.equal(s2.state, 'done');
  assert.deepEqual(requestAnd.doubtFacts(w.db, r2.review_id), { doubts_open: 0, reviewer_doubt_ids: null }, 'a re-review opens no new doubt');
  assert.deepEqual(
    w.db.prepare('SELECT review_id, doubt_id, how FROM lane_review_doubt_closures ORDER BY doubt_id').all(),
    [
      { review_id: r1.review_id, doubt_id: 'R1.D1', how: 're_review' },
      { review_id: r1.review_id, doubt_id: 'R1.D2', how: 're_review' },
    ],
    'the closure is `re_review`, recorded against the row that opened it',
  );

  // …so the SAME tip now lands. No dummy commit was ever needed: the refusal always had an exit.
  assert.deepEqual(requestAnd.gateDecisionFor(repo, dbPath, r1.head), { ok: true, gated: true, by: 'head', review_id: r2.review_id });
});

test('(e2e): with `CTM_REVIEW_DOUBT_LEDGER` off, an approve opens NO R doubt and the gate admits', async (t) => {
  // The wedge: with the doubt-ledger flag OFF, `ctx.ledgerSources` is null, so no side file names an R
  // id and the same-head branch never re-reviews. Were the settle still to write `doubts_open>0`, the gate
  // would refuse `final_review_doubts_open` a tip with no reviewer launch that can close it — a permanent
  // stall. R doubts are therefore OPENED only when the ledger that carries them is on. Driven through the
  // production door + the production gate; the env flag is set and restored INSIDE the test.
  const repo = S.preportWith.laneRepo(t);
  const w = requestAnd.fileWorld(repo.dir);
  const dbPath = path.join(repo.dir, 'core.db');
  const deps = S.preportWith.doorDeps(w, repo.dir, { laneReviewStoreMutate: S.preportWith.doubtStore(w), listLeadWorkers: () => [] });
  const settle = S.preportWith.settleDepsFor(w, deps);

  const saved = process.env.CTM_REVIEW_DOUBT_LEDGER;
  process.env.CTM_REVIEW_DOUBT_LEDGER = '0';
  try {
    // Reviewer doubts stay ON (their default): the dismissal WOULD open R1.D1 with the ledger on.
    const r1 = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
    const s1 = await S.S.finalReview.settleFinalReview({
      reviewId: r1.review_id, terminalStatus: 'completed',
      reportText: S.preportWith.verdictText({
        head: r1.head, verdict: 'approve', confidence: 90, findings: [],
        doubts: [{ id: 'D1', check: 'not_a_gap', evidence: 'a.txt:1 is a style note, not a gap' }],
      }),
    }, settle);
    assert.equal(s1.state, 'done');
    assert.deepEqual(requestAnd.doubtFacts(w.db, r1.review_id), { doubts_open: 0, reviewer_doubt_ids: null }, 'no R doubt is opened with the ledger off');
    assert.equal(
      fs.existsSync(S.preportWith.checkpointPath(repo.dir, `final-${r1.head.slice(0, 12)}.ledger.md`)), false,
      'no ledger side file is written with the flag off',
    );
    // …so the tip is never held: the refusal the wedge would leave forever can never fire.
    assert.deepEqual(requestAnd.gateDecisionFor(repo, dbPath, r1.head), { ok: true, gated: true, by: 'head', review_id: r1.review_id });
  } finally {
    if (saved === undefined) delete process.env.CTM_REVIEW_DOUBT_LEDGER;
    else process.env.CTM_REVIEW_DOUBT_LEDGER = saved;
  }
});

test('(e2e): the next round that OMITS the R doubt is refused `doubt_unchecked`', async (t) => {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const deps = S.preportWith.doorDeps(w, repo.dir, { laneReviewStoreMutate: S.preportWith.doubtStore(w), listLeadWorkers: () => [] });
  const settle = S.preportWith.settleDepsFor(w, deps);

  const r1 = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  await S.S.finalReview.settleFinalReview({
    reviewId: r1.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: r1.head, verdict: 'approve', confidence: 92, findings: [],
      doubts: [{ id: 'D1', check: 'handled_ok', evidence: 'I read lib/a.js and the branch is guarded' }],
    }),
  }, settle);

  S.preportWith.commitOnLane(repo, 'b.txt', 'b\n');
  const r2 = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  // A verdict that says nothing about R1.D1 loses the round: the reviewer must row every required id.
  const refused = await S.S.finalReview.settleFinalReview({
    reviewId: r2.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({ head: r2.head, verdict: 'approve', confidence: 92, findings: [] }),
  }, settle);
  assert.equal(refused.state, 'invalid');
  assert.equal(refused.reason, 'doubt_unchecked');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM lane_review_doubt_closures').get().n, 0, 'a refused round closes nothing');
  // The doubt is still open, so the tip still cannot land.
  assert.equal(requestAnd.doubtFacts(w.db, r1.review_id).doubts_open, 1);
});

// ---------------------------------------------------------------------------------------------------
// Unit shapes: the source builder, the lead-disposition merge, the lane scan and the closure write.
// ---------------------------------------------------------------------------------------------------

test('(unit): reviewerLabel/splitReviewerDoubtId qualify ids, and reviewerDoubtSource keeps only its own round', () => {
  const { reviewerLabel, splitReviewerDoubtId, reviewerDoubtSource } = S.S.doubtLedger;
  assert.equal(reviewerLabel(3), 'R3');
  assert.equal(reviewerLabel(undefined), 'R1', 'an unknown round reads as round 1');
  assert.equal(reviewerLabel('x'), 'R1');
  assert.deepEqual(splitReviewerDoubtId('R2.D10'), { label: 'R2', round: 2, raw: 'D10' });
  assert.equal(splitReviewerDoubtId('W1.D2'), null, 'a non-R id is not a reviewer doubt');
  assert.equal(splitReviewerDoubtId('R1.X'), null, 'a malformed suffix is not a reviewer doubt');
  assert.equal(splitReviewerDoubtId(undefined), null);

  assert.equal(reviewerDoubtSource({ round: 1, ids: [], checks: [] }), null, 'no ids → no source');
  assert.equal(reviewerDoubtSource({ round: 2, ids: ['R1.D1'], checks: [] }), null, 'another round\'s id is skipped');
  assert.equal(reviewerDoubtSource({}), null);
  assert.deepEqual(
    reviewerDoubtSource({ round: 1, ids: ['R1.D1'], checks: [{ doubt_id: 'D1', check_result: 'not_a_gap', evidence: 'e' }] }),
    {
      label: 'R1', title: 'reviewer doubts', ok: true,
      ledger: { doubts: [{ id: 'D1', text: '[doubt·not_a_gap] e', disposition: 'open_risk', evidence: 'e' }] },
    },
  );
  // A missing check row still yields the doubt (its text loses the check label, never the doubt).
  assert.deepEqual(
    reviewerDoubtSource({ round: 1, ids: ['R1.D5'], checks: [] }).ledger.doubts,
    [{ id: 'D5', text: '[doubt·] ', disposition: 'open_risk', evidence: '' }],
  );
});

test('(unit): openReviewerDoubtIds keeps only what the lead\'s ledger does not close', () => {
  const { reviewerDoubtSource, openReviewerDoubtIds } = S.S.doubtLedger;
  const source = reviewerDoubtSource({ round: 1, ids: ['R1.D1', 'R1.D2'], checks: [
    { doubt_id: 'D1', check_result: 'not_a_gap', evidence: 'a' },
    { doubt_id: 'D2', check_result: 'handled_ok', evidence: 'b' },
  ] });
  const tested = 'node bin/run-test-suite.js tests/x.test.js — pass';

  assert.deepEqual(openReviewerDoubtIds({}), [], 'no source → nothing required');
  assert.deepEqual(openReviewerDoubtIds({ reviewerSource: source }), ['R1.D1', 'R1.D2'], 'no lead ledger → both stay open');
  assert.deepEqual(
    openReviewerDoubtIds({ reviewerSource: source, leadLedger: { doubts: [{ id: 'R1.D1', disposition: 'open_risk', evidence: 'still unsure' }] } }),
    ['R1.D1', 'R1.D2'], 'a lead row that stays open_risk keeps its id required',
  );
  assert.deepEqual(
    openReviewerDoubtIds({ reviewerSource: source, leadLedger: { doubts: [{ id: 'R1.D1', disposition: 'tested', evidence: tested }] } }),
    ['R1.D2'], 'a `tested` row with test evidence closes D1 only',
  );
  assert.deepEqual(
    openReviewerDoubtIds({ reviewerSource: source, leadLedger: { doubts: [
      { id: 'R1.D1', disposition: 'handled', evidence: 'I looked, it is fine' },
      { id: 'R1.D2', disposition: 'handled', evidence: tested },
    ] } }),
    ['R1.D1'], 'a `handled` claim WITHOUT test evidence does not close; one with it does',
  );
  // With the receipt seam on, even `tested` must cite a receipt — a bare claim never closes.
  assert.deepEqual(
    openReviewerDoubtIds({
      reviewerSource: source,
      leadLedger: { doubts: [{ id: 'R1.D1', disposition: 'tested', evidence: tested }] },
      opts: { needReceipt: true, lookupReceipts: () => new Map() },
    }),
    ['R1.D1', 'R1.D2'],
  );
});

test('(unit): reReviewDoubtIds owes every open R id, and is [] only when no R source is present', () => {
  const { reviewerDoubtSource, reReviewDoubtIds } = S.S.doubtLedger;
  const source = reviewerDoubtSource({ round: 1, ids: ['R1.D1', 'R1.D2'], checks: [] });
  const lead = (ledger) => ({ label: 'L', title: 'lead', ok: true, ledger });
  const tested = 'node bin/run-test-suite.js tests/x.test.js — pass';

  // The shapes that must NOT block the done-row reuse: no context at all, a non-array source list, and a
  // source set with no reviewer source in it (a plain lead/worker lane — today's behaviour, byte-for-byte).
  assert.deepEqual(reReviewDoubtIds(), [], 'no context → nothing owed');
  assert.deepEqual(reReviewDoubtIds({}), [], 'no source list → nothing owed');
  assert.deepEqual(reReviewDoubtIds({ ledgerSources: null }), [], 'a null source list → nothing owed');
  assert.deepEqual(
    reReviewDoubtIds({ ledgerSources: [lead({ doubts: [{ id: 'D1', disposition: 'open_risk', evidence: 'x' }] }), { label: 'W1', title: 'worker', ok: true, ledger: { doubts: [] } }] }),
    [],
    'a lead/worker doubt is not an R doubt — the lead closes its own',
  );
  // A reviewer source whose ledger the collector REFUSED (missing/unreadable/over-size) names nothing.
  assert.deepEqual(reReviewDoubtIds({ ledgerSources: [{ label: 'R1', title: 'reviewer doubts', ok: false, reason: 'missing' }] }), []);

  // The normal path: no lead ledger, or a lead that leaves a doubt `open_risk`, keeps every id owed.
  assert.deepEqual(reReviewDoubtIds({ ledgerSources: [{ label: 'L', ok: false, reason: 'missing' }, source] }), ['R1.D1', 'R1.D2']);
  assert.deepEqual(
    reReviewDoubtIds({ ledgerSources: [lead({ doubts: [{ id: 'R1.D1', disposition: 'open_risk', evidence: 'still unsure' }] }), source] }),
    ['R1.D1', 'R1.D2'],
    'an explicit `open_risk` keeps its id owed',
  );
  assert.deepEqual(
    reReviewDoubtIds({ ledgerSources: [lead({ doubts: [{ id: 'R1.D1', disposition: 'tested', evidence: tested }] }), source] }),
    ['R1.D2'],
    'a lead `tested` row with test evidence drops its id',
  );
  // …and when the lead claims EVERY doubt disposed, every open id is still owed: the CTM run that
  // makes such a claim a real closure is not built, so the reviewer is always
  // asked to row them and no lane can wedge on `final_review_doubts_open`.
  assert.deepEqual(
    reReviewDoubtIds({ ledgerSources: [lead({ doubts: [
      { id: 'R1.D1', disposition: 'tested', evidence: tested },
      { id: 'R1.D2', disposition: 'tested', evidence: tested },
    ] }), source] }),
    ['R1.D1', 'R1.D2'],
  );
  // Two reviewer sources (a `final2` lane, or two rounds) are UNIONED, never duplicated.
  const other = reviewerDoubtSource({ round: 2, ids: ['R2.D1'], checks: [] });
  assert.deepEqual(reReviewDoubtIds({ ledgerSources: [source, other, { label: 'R1', title: 'reviewer doubts', ok: true, ledger: source.ledger }] }), ['R1.D1', 'R1.D2', 'R2.D1']);
  // The receipt seam rides through: with it on, a bare `tested` claim never closes.
  assert.deepEqual(
    reReviewDoubtIds({
      ledgerSources: [lead({ doubts: [{ id: 'R1.D1', disposition: 'tested', evidence: tested }] }), source],
      ledgerReceipts: { needReceipt: true, lookupReceipts: () => new Map() },
    }),
    ['R1.D1', 'R1.D2'],
  );
});

test('(unit): reviewerDoubtSourcesForLane skips closed ids and survives a store without the tables', () => {
  const db = S.preportWith.bareDb();
  const store = S.S.createLaneReviewStore({ getCoreDb: () => db });
  store.ensureOnce();
  const lane = 'lane_r1c';
  store.mutate('insertFinalReview', {
    id: 'frv_r1', ticketId: lane, round: 1, head: 'a'.repeat(40), mergeBase: 'b'.repeat(40),
    patchId: null, leadModel: 'm', workerCtmSessionId: 'sess-r1', workerGeneration: 1,
    reviewerMode: 'fresh', reviewerReason: 'no_prior', reviewerModel: 'm', reviewerRoute: 'r',
    state: 'requested', verdict: null, confidence: null, findingsCount: 0, invalidReason: null,
    escalatedTrigger: null, requestedAt: '2026-11-27T00:00:00.000Z', settledAt: null,
  });
  store.mutate('settleFinalReviewRow', {
    id: 'frv_r1', state: 'done', verdict: 'approve', settledAt: '2026-11-27T00:00:01.000Z',
    counts: { doubtsOpen: 2, reviewerDoubtIds: '["R1.D1","R1.D2"]' },
  });
  store.mutate('insertDoubtChecks', { reviewId: 'frv_r1', checks: [{ doubtId: 'D1', checkResult: 'not_a_gap', evidence: 'e1' }] });
  store.mutate('insertDoubtClosure', {
    reviewId: 'frv_r1', doubtId: 'R1.D2', how: 're_review', evidence: 'closed already', closedAt: '2026-11-27T00:00:02.000Z',
  });

  const [source] = S.S.doubtLedger.reviewerDoubtSourcesForLane(db, lane);
  assert.equal(source.label, 'R1');
  assert.deepEqual(source.ledger.doubts.map((d) => d.id), ['D1'], 'the already-closed id is not required again');
  assert.deepEqual(S.S.doubtLedger.reviewerDoubtSourcesForLane(db, 'lane_other'), [], 'another lane has no source');
  assert.deepEqual(S.S.doubtLedger.reviewerDoubtSourcesForLane(null, lane), [], 'no handle → no source');
  assert.deepEqual(S.S.doubtLedger.reviewerDoubtSourcesForLane(db, ''), [], 'no ticket → no source');
  // A handle predating the reviewer-doubt columns is `[]`, never a throw (the side file is exactly today's).
  const old = S.preportWith.bareDb();
  old.exec('CREATE TABLE lane_final_reviews (id TEXT PRIMARY KEY, ticket_id TEXT, round INTEGER, head TEXT)');
  assert.deepEqual(S.S.doubtLedger.reviewerDoubtSourcesForLane(old, lane), []);
});

test('(unit): storeDoubtClosures writes only closing checks with a known origin, and never throws', () => {
  const db = S.preportWith.bareDb();
  const store = S.S.createLaneReviewStore({ getCoreDb: () => db });
  store.ensureOnce();
  store.mutate('insertFinalReview', {
    id: 'frv_open', ticketId: 'lane_close', round: 1, head: 'a'.repeat(40), mergeBase: 'b'.repeat(40),
    patchId: null, leadModel: 'm', workerCtmSessionId: 'sess-w', workerGeneration: 1,
    reviewerMode: 'fresh', reviewerReason: 'no_prior', reviewerModel: 'm', reviewerRoute: 'r',
    state: 'requested', verdict: null, confidence: null, findingsCount: 0, invalidReason: null,
    escalatedTrigger: null, requestedAt: '2026-11-27T00:00:00.000Z', settledAt: null,
  });
  store.mutate('settleFinalReviewRow', {
    id: 'frv_open', state: 'done', verdict: 'approve', settledAt: '2026-11-27T00:00:01.000Z',
    counts: { doubtsOpen: 1, reviewerDoubtIds: '["R1.D1"]' },
  });
  const mutate = (op, args) => store.mutate(op, args);
  const rows = () => db.prepare('SELECT review_id, doubt_id, how FROM lane_review_doubt_closures ORDER BY doubt_id').all();
  const at = (dur) => ({ id: 'frv_next', ticketId: 'lane_close', head: dur, round: 2 });

  // A `real_gap` row is a NEW gap — it closes nothing.
  S.S.doubtLedger.storeDoubtClosures(mutate, at('c'.repeat(40)), [{ id: 'R1.D1', check: 'real_gap', evidence: 'x' }], { db, now: () => 'T' });
  assert.deepEqual(rows(), []);
  // A dismissal row at a DIFFERENT head closes `new_head`.
  S.S.doubtLedger.storeDoubtClosures(mutate, at('c'.repeat(40)), [{ id: 'R1.D1', check: 'not_a_gap', evidence: 'e' }], { db, now: () => 'T' });
  assert.deepEqual(rows(), [{ review_id: 'frv_open', doubt_id: 'R1.D1', how: 'new_head' }]);
  // …at the SAME head it is a warm re-review.
  db.prepare('DELETE FROM lane_review_doubt_closures').run();
  S.S.doubtLedger.storeDoubtClosures(mutate, at('a'.repeat(40)), [{ id: 'R1.D1', check: 'handled_ok', evidence: 'e' }], { db, now: () => 'T' });
  assert.deepEqual(rows(), [{ review_id: 'frv_open', doubt_id: 'R1.D1', how: 're_review' }]);
  // An id no review opened is skipped; a non-closing check is skipped; a bad `mutate` is a no-op.
  S.S.doubtLedger.storeDoubtClosures(mutate, at('c'.repeat(40)), [{ id: 'R7.D7', check: 'not_a_gap', evidence: 'e' }], { db, now: () => 'T' });
  S.S.doubtLedger.storeDoubtClosures(mutate, at('c'.repeat(40)), [{ id: 'R1.D1', check: 'real_gap', evidence: 'e' }], { db, now: () => 'T' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lane_review_doubt_closures').get().n, 1, 'no extra closure row appeared');
  assert.doesNotThrow(() => {
    S.S.doubtLedger.storeDoubtClosures(mutate, { id: 'frv_next' }, [{ id: 'R1.D1', check: 'not_a_gap', evidence: 'e' }], {});
    S.S.doubtLedger.storeDoubtClosures(null, at('c'.repeat(40)), [{ id: 'R1.D1', check: 'not_a_gap', evidence: 'e' }], { db });
  }, 'a missing db/mutate is a no-op, never a throw');
  // A FAILING write is REPORTED, never thrown — the settle has already committed.
  const boom = () => { throw new Error('disk on fire'); };
  assert.doesNotThrow(() => S.S.doubtLedger.storeDoubtOutcomes(boom, at('c'.repeat(40)), [{ id: 'R1.D1', check: 'not_a_gap', evidence: 'e' }], { db }));
  assert.doesNotThrow(() => S.S.doubtLedger.storeDoubtOutcomes(undefined, at('c'.repeat(40)), [{ id: 'R1.D1', check: 'not_a_gap', evidence: 'e' }], { db }));
});
// ===================================================================================================
// The lane
// reviewer must row each RELATED SITE the worker left with no disposition (`runtime_json.completeness`),
// using the EXISTING doubt-row machinery (`W<n>.RS<k>` ids in the side file's must-row list, refused
// `doubt_unchecked` until rowed) — no new verdict value and no new refusal reason.
//
// Only the two cases that NEED a real door request stay here (render+must-row+parse,
// doubt_unchecked→settle); they cost the 60 s door file ~2 s. The flag-off/state/malformed/fallback-SQL
// coverage lives fixture-free in tests/final-review-verdict.test.js and packages/shared/tests/work-ledger.test.js.
// ===================================================================================================

/** The two-site `runtime_json.completeness` block written at a worker's terminal. */
const RS_SITES = [
  { site: 'pkg/b_reverse.py:12', relation: 'same_name_def', via: 'get_items' },
  { site: 'src/y.js:4', relation: 'shared_token', via: '' },
];

/** One worker row's `runtime_json` (a JSON string) carrying the `completeness` block — the exact
 *  `{ ...runtime, completeness: {...} }` shape `lib/session-create/worker-completeness.js` writes at a
 *  worker's terminal (the block itself is `state:'ok'` with `unaddressed` unless `over` says otherwise). */
function completenessRuntime(unaddressed, over = {}) {
  return JSON.stringify({
    v: 1,
    completeness: {
      v: 1, generation: 1, at: 0, state: 'ok', candidates: unaddressed.length, addressed: 0,
      unaddressed, related_rows: 0, ledger: 'no_report', ...over,
    },
  });
}

/** A lane world with ONE implementation worker row (`runtime_json` a JSON string, `report_path` ''),
 *  request the final review, and return the rendered ledger side file. */
async function renderWorkerSide(t, { runtime, overrides = {} } = {}) {
  const repo = S.preportWith.laneRepo(t);
  const w = S.preportWith.world({ workspacePath: repo.dir });
  const row = S.preportWith.laneWorkerRow({ report_path: '', ...(runtime === undefined ? {} : { runtime_json: runtime }) });
  const deps = S.preportWith.doorDeps(w, repo.dir, {
    laneReviewStoreMutate: S.preportWith.doubtStore(w),
    listLeadWorkers: () => [row],
    ...overrides,
  });
  const result = await S.S.finalReview.requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  const side = fs.readFileSync(
    S.preportWith.checkpointPath(repo.dir, `final-${result.head.slice(0, 12)}.ledger.md`), 'utf8',
  );
  return { repo, w, deps, result, side };
}

test('(door): two unaddressed sites render W1.RS1/W1.RS2 in the side file and the must-row list', async (t) => {
  const { result, deps, side } = await renderWorkerSide(t, { runtime: completenessRuntime(RS_SITES) });

  // The section, one line per site (source order then k order), with ` via <via>` dropped when empty.
  assert.match(
    side,
    /## Related sites with no disposition\n- W1\.RS1 — pkg\/b_reverse\.py:12 \(same_name_def via get_items\)\n- W1\.RS2 — src\/y\.js:4 \(shared_token\)\n/,
  );
  // …immediately before the must-row list, whose bullets ARE the RS ids the settle re-reads.
  assert.match(side, /\n\n## Related sites with no disposition\n[\s\S]*\n\n## Doubts you must row\n- W1\.RS1\n- W1\.RS2\n$/);
  assert.deepEqual(S.S.doubtLedger.parseRequiredDoubtIds(side), ['W1.RS1', 'W1.RS2']);
  // A worker whose ledger CTM could not read still lists its leftovers — a missing report never hides them.
  assert.match(side, /## W1 — worker\nledger missing: no_block\n/);
  // The reviewer's brief points at the side file that carries those ids (no prompt text changes).
  assert.ok(
    fs.readFileSync(deps.launches[0].briefPath, 'utf8').includes(`final-${result.head.slice(0, 12)}.ledger.md`),
    'the brief names the ledger side file the ids live in',
  );
  assert.equal(result.ok, true);
});

test('(door): a verdict missing W1.RS2 is refused doubt_unchecked; both rows settle done', async (t) => {
  // Round A: the reviewer rows only RS1.
  const a = await renderWorkerSide(t, { runtime: completenessRuntime(RS_SITES) });
  const missing = await S.S.finalReview.settleFinalReview({
    reviewId: a.result.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: a.result.head, verdict: 'approve', confidence: 90, findings: [],
      doubts: [{ id: 'W1.RS1', check: 'handled_ok', evidence: 'pkg/b_reverse.py:12 is a different subclass' }],
    }),
  }, S.preportWith.settleDepsFor(a.w, a.deps));
  assert.equal(missing.state, 'invalid');
  assert.equal(missing.reason, 'doubt_unchecked');
  // …and the row records it (the host has no store reader on `S`, so read the column directly).
  const stored = a.w.db.prepare('SELECT state, invalid_reason FROM lane_final_reviews WHERE id = ?').get(a.result.review_id);
  assert.equal(stored.state, 'invalid');
  assert.equal(stored.invalid_reason, 'doubt_unchecked');

  // Round B: both RS rows present → settles exactly as before.
  const b = await renderWorkerSide(t, { runtime: completenessRuntime(RS_SITES) });
  const done = await S.S.finalReview.settleFinalReview({
    reviewId: b.result.review_id, terminalStatus: 'completed',
    reportText: S.preportWith.verdictText({
      head: b.result.head, verdict: 'approve', confidence: 90, findings: [],
      doubts: [
        { id: 'W1.RS1', check: 'handled_ok', evidence: 'pkg/b_reverse.py:12 is a different subclass' },
        { id: 'W1.RS2', check: 'not_a_gap', evidence: 'src/y.js:4 is a different call site' },
      ],
    }),
  }, S.preportWith.settleDepsFor(b.w, b.deps));
  assert.equal(done.state, 'done');
  assert.equal(done.verdict, 'approve');
});
