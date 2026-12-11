// @test-inputs: ../lib/lane-review/final-review.js ../lib/lane-review/constants.js ../lib/lane-review/store.js ../lib/storage/lane-review-store.js ../lib/migrations/v86-lane-final-reviews.js ../lib/lane-trial/checkpoint.js ../lib/storage/program-store.js
'use strict';

// "one review per lane at a
// time" is a DATABASE fact, not a read-then-write window. 20 concurrent requests for the same head
// produce ONE `requested` row and ONE launch; 20 concurrent settles of that review produce ONE receipt
// and ONE lane message. Both are backed by the schema: the partial unique index `lane_final_reviews_open`
// and the `WHERE state='requested'` UPDATE.
//
// Every git spawn lives in tests/helpers/git-repo-fixture.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { gitIn, makeGitRepo } = require('./helpers/git-repo-fixture');
const { createProgramStore } = require('../lib/storage/program-store');
const { createLaneReviewStore } = require('../lib/storage/lane-review-store');
const { readFinalReview, listFinalReviews, readRequestedFinalReview } = require('../lib/lane-review/store');
const { requestFinalReview, settleFinalReview } = require('../lib/lane-review/final-review');

const AT = '2026-11-27T00:00:00.000Z';
const SESSION = 'sess-final-lane';
const REVIEWER_MODEL = 'claude-opus-4-5';
const REVIEWER_ROUTE = 'opencode';
const PATCH_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const N = 20;
const OPEN_DBS = [];

test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

function memoryDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  return db;
}

function world(t) {
  const repo = makeGitRepo({ branch: 'main', prefix: 'ctm-final-review-concurrency-' });
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  repo.git('checkout', '-q', '-b', 'lane');
  fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'a\n');
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'lane work');

  const db = memoryDb();
  const programStore = createProgramStore({ getCoreDb: () => db });
  const laneReviewStore = createLaneReviewStore({ getCoreDb: () => db });
  const programId = programStore.mutate('programCreate', {
    slug: 'prog-conc', title: 'Program Concurrency', emCtmSessionId: 'sess-em',
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  const lane = programStore.mutate('programLaneCreate', {
    programId, slug: 'lane-conc', title: 'Lane Concurrency', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'Concurrency.', ctmSessionId: SESSION, createdAt: AT,
    placementJson: { workspace: { path: repo.dir } },
  });
  return { repo, db, programStore, laneReviewStore, ticketId: lane.ticket_id };
}

function doorDeps(w) {
  const launches = [];
  const git = async (cwd, args) => {
    if (args[0] === 'patch-id') return { ok: true, stdout: `${PATCH_ID} 12\n`, stderr: '', status: 0 };
    try {
      return { ok: true, stdout: gitIn(cwd)(...args), stderr: '', status: 0 };
    } catch (error) {
      /* expected: git legitimately exits non-zero (an unstaged diff, an empty diff) — the door reads .ok */
      return { ok: false, stdout: '', stderr: '', status: null };
    }
  };
  let seq = 0;
  const deps = {
    db: w.db,
    laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
    git,
    now: () => AT,
    newReviewId: () => `frv_${String((seq += 1)).padStart(16, '0')}`,
    readLaneMarker: async () => ({ reviewPolicy: 'final' }),
    resolveStaffing: async () => ({ model: REVIEWER_MODEL, route: REVIEWER_ROUTE }),
    createWorkerSession: async (args) => { launches.push(args); return { ctm_session_id: 'sess-reviewer-1' }; },
  };
  deps.launches = launches;
  return deps;
}

/** Settle many rows of results into `{ok, refused}` counts. */
function tally(results) {
  const ok = [];
  const refused = [];
  for (const result of results) {
    if (result && result.ok) ok.push(result);
    else refused.push(result);
  }
  return { ok, refused };
}

test('20 parallel requests for one lane’s head → 1 requested row, 1 launch, 19 review_in_flight', async (t) => {
  const w = world(t);
  const deps = doorDeps(w);
  const settled = await Promise.allSettled(
    Array.from({ length: N }, () => requestFinalReview({ callerCtmSessionId: SESSION }, deps)),
  );
  const fulfilled = settled.filter((entry) => entry.status === 'fulfilled').map((entry) => entry.value);
  const rejected = settled.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason);

  assert.equal(fulfilled.length, 1, 'exactly one request wins');
  assert.equal(rejected.length, N - 1);
  for (const error of rejected) assert.equal(error.code, 'review_in_flight', `${error.code}: ${error.message}`);

  assert.equal(deps.launches.length, 1, 'exactly one reviewer launch');
  assert.equal(deps.launches[0].finalReviewId, fulfilled[0].review_id);
  const rows = listFinalReviews(w.db, w.ticketId);
  assert.equal(rows.length, 1, 'the partial unique index makes one row a database fact');
  assert.equal(rows[0].state, 'requested');
  assert.equal(readRequestedFinalReview(w.db, w.ticketId).id, fulfilled[0].review_id);
});

test('20 parallel settles of one review → 1 receipt, 1 lane message, 19 no-ops', async (t) => {
  const w = world(t);
  const deps = doorDeps(w);
  const request = await requestFinalReview({ callerCtmSessionId: SESSION }, deps);
  const head = request.head;
  const reportText = `Prose.\n\n\`\`\`final-review-verdict\n${JSON.stringify({ head, verdict: 'request_changes', confidence: 55, findings: [{ id: 'F1-1', status: 'new', severity: 'blocking', file: 'a.txt', line: 1, text: 'wrong' }] })}\n\`\`\`\n`;

  const deliveries = [];
  const settleDeps = {
    db: w.db,
    laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
    git: deps.git,
    now: () => AT,
    deliverToLane: async (args) => { deliveries.push(args); },
  };
  const results = await Promise.all(Array.from({ length: N }, () => settleFinalReview({
    reviewId: request.review_id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText,
  }, settleDeps)));
  const { ok, refused } = tally(results);

  // The winner is the ONE result that wrote: its `noop` is unset and it carries the receipt path. The
  // losers short-circuit on the already-settled row and report `{ok:true, noop:true, state:'done'}`.
  const winners = ok.filter((result) => result.noop !== true);
  assert.equal(winners.length, 1, 'exactly one settle writes');
  assert.equal(winners[0].receipt_path.endsWith(`${head}.json`), true);
  assert.equal(refused.length, 0, 'the losers are no-ops, not errors');
  assert.equal(ok.filter((result) => result.noop === true).length, N - 1);

  const row = readFinalReview(w.db, request.review_id);
  assert.equal(row.state, 'done');
  assert.equal(row.verdict, 'request_changes');
  assert.equal(row.findingsCount, 1);
  assert.equal(deliveries.length, 1, 'one lane message, not 20');
  assert.equal(deliveries[0].kind, 'correction');

  const gitDir = w.repo.git('rev-parse', '--absolute-git-dir').trim();
  const receiptDir = path.join(gitDir, 'ctm-final-review');
  assert.deepEqual(fs.readdirSync(receiptDir), [`${head}.json`], 'exactly one receipt file');
  const receipt = JSON.parse(fs.readFileSync(path.join(receiptDir, `${head}.json`), 'utf8'));
  assert.equal(receipt.review_id, request.review_id);
  assert.equal(receipt.findings_count, 1);
});
