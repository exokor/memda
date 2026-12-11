// @test-inputs: ../lib/lane-review/final-review.js ../lib/lane-review/constants.js ../lib/lane-review/finding-evidence.js ../lib/lane-review/doubt-ledger.js ../lib/lane-review/final-review-flag.js ../lib/lane-review/store.js ../lib/storage/lane-review-store.js ../lib/migrations/v86-lane-final-reviews.js ../lib/lane-trial/checkpoint.js ../lib/storage/program-store.js
'use strict';

// The SETTLE
// half — verdict parse → findings → the receipt → the correction delivery — plus the pure `receiptCovers`
// rows the landing gate reads (head ∪ patch-id) and the escalation seam.
//
// Every git spawn lives in tests/helpers/git-repo-fixture.js; the lane delivery is an injected stub, so
// nothing here talks to a program store or a session.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { gitIn, makeGitRepo } = require('./helpers/git-repo-fixture');
const { createProgramStore } = require('../lib/storage/program-store');
const { createLaneReviewStore } = require('../lib/storage/lane-review-store');
const { readFinalReview, listFindings } = require('../lib/lane-review/store');
const { parseFinalVerdict, settleFinalReview, receiptCovers, FINAL_RECEIPT_KIND, configureFinalReviewEscalation, renderTakeoverHandoff } = require('../lib/lane-review/final-review');
const { NOTE_TEST_PRECEDENCE_LINES } = require('../lib/lane-review/constants');
// The pure evidence check (the settle runs it through this module).
const { checkFindingEvidence } = require('../lib/lane-review/finding-evidence');
// The CTM-run importer receipt's pure parts and its injected seams (never the production
// glue — that is exercised by tests-integration/final-review-test-receipt.test.js).
const testReceipt = require('../lib/lane-review/test-receipt');

const AT = '2026-11-27T00:00:00.000Z';
const TICKET = 'lane_settle_1';
const SESSION = 'sess-final-lane';
const REVIEWER_MODEL = 'claude-opus-4-5';
const REVIEWER_ROUTE = 'opencode';
const HEAD = 'c'.repeat(40);
const MERGE_BASE = 'd'.repeat(40);
const PATCH_ID = 'f'.repeat(40);
const OPEN_DBS = [];

test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

function memoryDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  return db;
}

/** A temp repo (its `.git` is the receipt's `<absolute-git-dir>`) + the lane that points at it. */
function world(t) {
  const repo = makeGitRepo({ branch: 'main', prefix: 'ctm-final-review-settle-' });
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const db = memoryDb();
  const programStore = createProgramStore({ getCoreDb: () => db });
  const laneReviewStore = createLaneReviewStore({ getCoreDb: () => db });
  const programId = programStore.mutate('programCreate', {
    slug: 'prog-settle', title: 'Program Settle', emCtmSessionId: 'sess-em',
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  programStore.mutate('programLaneCreate', {
    programId, slug: 'lane-settle', title: 'Lane Settle', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'Settle the final review.', ctmSessionId: SESSION, createdAt: AT,
    ticketId: TICKET, placementJson: { workspace: { path: repo.dir } },
  });
  const git = async (cwd, args) => {
    try {
      return { ok: true, stdout: gitIn(cwd)(...args), stderr: '', status: 0 };
    } catch (error) {
      /* expected: git legitimately exits non-zero (an unstaged diff, an empty cache) — callers read .ok */
      return { ok: false, stdout: error && error.stdout !== undefined ? String(error.stdout) : '', stderr: '', status: null };
    }
  };
  return { repo, db, programStore, laneReviewStore, git };
}

/** A `requested` row, exactly as `requestFinalReview` leaves it. */
function insertRequested(w, over = {}) {
  const id = over.id || 'frv_0000000000000001';
  w.laneReviewStore.mutate('insertFinalReview', {
    id, ticketId: TICKET, round: 1, head: HEAD, mergeBase: MERGE_BASE, patchId: PATCH_ID,
    leadModel: REVIEWER_MODEL, workerCtmSessionId: 'sess-reviewer-1', workerGeneration: 1,
    reviewerMode: 'fresh', reviewerReason: 'fresh_only', reviewerModel: REVIEWER_MODEL, reviewerRoute: REVIEWER_ROUTE,
    state: 'requested', verdict: null, confidence: null, findingsCount: null, invalidReason: null,
    escalatedTrigger: null, requestedAt: AT, settledAt: null, ...over,
  });
  return id;
}

function settleDeps(w, over = {}) {
  const deliveries = [];
  const deps = {
    db: w.db,
    laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
    git: w.git,
    now: () => AT,
    deliverToLane: async (args) => { deliveries.push(args); },
    // The settle cases below are NOT the receipt's cases — a live receipt would
    // spawn the repo's real runner table inside this temp repo. OFF by default, so every existing
    // expectation is unchanged; the receipt cases opt in with `receiptEnabled: true` and a `runReceipt` fake.
    receiptEnabled: false,
    ...over,
  };
  deps.deliveries = deliveries;
  return deps;
}

function verdictBlock(obj) {
  return `Review prose.\n\n\`\`\`final-review-verdict\n${JSON.stringify(obj)}\n\`\`\`\n`;
}

function finding(over = {}) {
  return { id: 'F1-1', status: 'new', severity: 'blocking', file: 'lib/a.js', line: 3, text: 'this is wrong', ...over };
}

/** The receipt path the settle writes. */
function receiptPath(w) {
  return path.join(w.repo.git('rev-parse', '--absolute-git-dir').trim(), 'ctm-final-review', `${HEAD}.json`);
}

// ===================================================================================================
// An approve settles, writes the receipt and delivers `decision`
// ===================================================================================================

test('approve → row done, receipt on disk (0600), one `decision` lane message', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const deps = settleDeps(w);
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({ head: HEAD, verdict: 'approve', confidence: 92, findings: [] }),
  }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.state, 'done');
  assert.equal(result.verdict, 'approve');
  assert.equal(result.confidence, 92);
  assert.equal(result.findings_count, 0);
  assert.equal(result.delivered, 'approved');

  const row = readFinalReview(w.db, id);
  assert.equal(row.state, 'done');
  assert.equal(row.verdict, 'approve');
  assert.equal(row.confidence, 92);
  assert.equal(row.findingsCount, 0);
  assert.equal(row.settledAt, AT);

  const file = receiptPath(w);
  assert.equal(result.receipt_path, file);
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(receipt, {
    version: 1,
    kind: FINAL_RECEIPT_KIND,
    review_id: id,
    ticket_id: TICKET,
    head: HEAD,
    merge_base: MERGE_BASE,
    patch_id: PATCH_ID,
    round: 1,
    verdict: 'approve',
    confidence: 92,
    findings_count: 0,
    reviewer: {
      model: REVIEWER_MODEL, route: REVIEWER_ROUTE,
      worker_ctm_session_id: 'sess-reviewer-1', generation: 1, mode: 'fresh',
    },
    at: AT,
  });
  assert.equal(fs.statSync(file).mode & 0o077, 0, 'the receipt is owner-only');

  assert.equal(deps.deliveries.length, 1);
  assert.deepEqual(deps.deliveries[0], { ticketId: TICKET, kind: 'decision', text: `approved ${HEAD}` });
});

// ===================================================================================================
// request_changes settles, records findings and delivers the correction
// ===================================================================================================

test('request_changes → findings row, receipt for the verdict, one `correction` naming the blockers', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const deps = settleDeps(w);
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({
      head: HEAD, verdict: 'request_changes', confidence: 40,
      findings: [finding(), finding({ id: 'F1-2', severity: 'nit', file: null, line: null, text: 'style only' })],
    }),
  }, deps);

  assert.equal(result.verdict, 'request_changes');
  assert.equal(result.findings_count, 2);
  assert.equal(result.delivered, 'findings');

  const findings = listFindings(w.db, id);
  assert.deepEqual(findings.map((row) => row.findingId), ['F1-1', 'F1-2']);
  assert.equal(findings[0].status, 'new');
  assert.equal(findings[0].text, 'this is wrong');

  const receipt = JSON.parse(fs.readFileSync(result.receipt_path, 'utf8'));
  assert.equal(receipt.verdict, 'request_changes');
  assert.equal(receipt.findings_count, 2);

  assert.equal(deps.deliveries.length, 1);
  const message = deps.deliveries[0];
  assert.equal(message.kind, 'correction');
  assert.equal(message.ticketId, TICKET);
  assert.match(message.text, /F1-1 \[blocking\] lib\/a\.js:3 — this is wrong/);
  assert.match(message.text, /Nits:/);
  assert.match(message.text, /F1-2 \[nit\]/);
  assert.match(message.text, /Next: fix the blocking findings, commit, then call memda_checkpoint_review \{kind:"final"\}\./);
});

// ===================================================================================================
// The FIXER-facing sentences the request_changes correction and the takeover handoff carry
// when CTM_NOTE_TEST_PRECEDENCE is on — and the byte-identical pin when it is off.
// ===================================================================================================

/** Run `body` with CTM_NOTE_TEST_PRECEDENCE forced to `value`, restoring the env once it settles. */
async function withNoteTestFlag(value, body) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, 'CTM_NOTE_TEST_PRECEDENCE')
    ? process.env.CTM_NOTE_TEST_PRECEDENCE
    : null;
  process.env.CTM_NOTE_TEST_PRECEDENCE = value;
  try {
    return await body();
  } finally {
    if (saved === null) delete process.env.CTM_NOTE_TEST_PRECEDENCE;
    else process.env.CTM_NOTE_TEST_PRECEDENCE = saved;
  }
}

/** The correction text for ONE blocking finding, WITHOUT the fixer additions — the pre-fix bytes. */
function baseCorrection(id, text = 'this is wrong') {
  return [
    `Final review ${id} requests changes on head ${HEAD}.`,
    '',
    'Blocking findings:',
    `F1-1 [blocking] lib/a.js:3 — ${text}`,
    '',
    'Next: fix the blocking findings, commit, then call memda_checkpoint_review {kind:"final"}.',
  ].join('\n');
}

async function settleRequestChanges(w, reportText) {
  const id = insertRequested(w);
  const deps = settleDeps(w);
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText,
  }, deps);
  return { id, deps, result };
}

const CHANGES_BLOCK = verdictBlock({
  head: HEAD, verdict: 'request_changes', confidence: 40, findings: [finding()],
});

test('with the flag on, the correction carries the two fixer sentences AFTER the next-step line', async (t) => {
  const w = world(t);
  const { deps, result } = await withNoteTestFlag('1', () => settleRequestChanges(w, CHANGES_BLOCK));
  assert.equal(result.delivered, 'findings');
  assert.equal(deps.deliveries.length, 1);
  assert.equal(
    deps.deliveries[0].text,
    `${baseCorrection('frv_0000000000000001')}\n\n${NOTE_TEST_PRECEDENCE_LINES.join('\n')}`,
  );
});

test('with the flag OFF the correction is byte-identical to the pre-fix text (pinned)', async (t) => {
  const w = world(t);
  const { deps } = await withNoteTestFlag('0', () => settleRequestChanges(w, CHANGES_BLOCK));
  assert.equal(deps.deliveries[0].text, baseCorrection('frv_0000000000000001'));
  for (const line of NOTE_TEST_PRECEDENCE_LINES) {
    assert.equal(deps.deliveries[0].text.includes(line), false, 'no extra sentence leaks with the flag off');
  }
});

test('a `changes_test` finding shows its test and basis in the correction listing (flag on)', async (t) => {
  const w = world(t);
  const block = verdictBlock({
    head: HEAD, verdict: 'request_changes', confidence: 40,
    findings: [finding({ changes_test: true, test: 'tests/a.test.js::keeps the old value', basis: 'the task says the value must change' })],
  });
  const { deps } = await withNoteTestFlag('1', () => settleRequestChanges(w, block));
  assert.match(
    deps.deliveries[0].text,
    /F1-1 \[blocking\] lib\/a\.js:3 — this is wrong — changes_test `tests\/a\.test\.js::keeps the old value` \(basis: the task says the value must change\)/,
  );
});

test('the settled finding rows carry source/changes_test/test_ref/basis', async (t) => {
  const w = world(t);
  const block = verdictBlock({
    head: HEAD, verdict: 'request_changes', confidence: 40,
    findings: [
      finding({ changes_test: true, test: 'tests/a.test.js::keeps the old value', basis: 'the task says so' }),
      finding({ id: 'F1-2', severity: 'nit', file: null, line: null, text: 'style' }),
    ],
  });
  const { id } = await withNoteTestFlag('1', () => settleRequestChanges(w, block));
  const rows = w.db.prepare(
    'SELECT finding_id, source, changes_test, test_ref, basis FROM lane_review_findings WHERE review_id = ? ORDER BY finding_id',
  ).all(id);
  assert.deepEqual(rows, [
    { finding_id: 'F1-1', source: 'reviewer', changes_test: 1, test_ref: 'tests/a.test.js::keeps the old value', basis: 'the task says so' },
    { finding_id: 'F1-2', source: 'reviewer', changes_test: 0, test_ref: null, basis: null },
  ]);
});

test('an escalated handoff carries the two fixer sentences (flag on) and not with the flag off', async (t) => {
  const escalated = async () => ({
    escalated: true, trigger: 'T4', model_choice: { model: 'model-opus-5-5' }, evidence: { review_ids: ['r1'] }, landing_reds: [],
  });
  const on = world(t);
  const onDeps = settleDeps(on, { applyReportBoundary: escalated });
  await withNoteTestFlag('1', async () => {
    await settleFinalReview({
      reviewId: insertRequested(on), workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: CHANGES_BLOCK,
    }, onDeps);
  });
  assert.equal(onDeps.deliveries.length, 1);
  assert.equal(onDeps.deliveries[0].kind, 'correction');
  assert.ok(onDeps.deliveries[0].text.startsWith('[CTM takeover]'));
  assert.ok(onDeps.deliveries[0].text.endsWith(NOTE_TEST_PRECEDENCE_LINES.join('\n')));

  const off = world(t);
  const offDeps = settleDeps(off, { applyReportBoundary: escalated });
  await withNoteTestFlag('0', async () => {
    await settleFinalReview({
      reviewId: insertRequested(off), workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: CHANGES_BLOCK,
    }, offDeps);
  });
  for (const line of NOTE_TEST_PRECEDENCE_LINES) {
    assert.equal(offDeps.deliveries[0].text.includes(line), false);
  }
});

// ===================================================================================================
// A bad report or a failed worker invalidates the row and sends NOTHING
// ===================================================================================================

test('an unparsable report invalidates the row, writes no receipt and sends nothing', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const deps = settleDeps(w);
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: 'no block here',
  }, deps);

  assert.equal(result.state, 'invalid');
  assert.equal(result.reason, 'no_block');
  assert.equal(result.verdict, null);
  assert.equal(result.receipt_path, null);
  assert.equal(readFinalReview(w.db, id).invalidReason, 'no_block');
  assert.equal(deps.deliveries.length, 0);
  assert.equal(fs.existsSync(receiptPath(w)), false);
});

test('a head-mismatched block is refused head_mismatch — the reviewer cannot answer for another head', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const deps = settleDeps(w);
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({ head: 'e'.repeat(40), verdict: 'approve', confidence: 90, findings: [] }),
  }, deps);
  assert.equal(result.reason, 'head_mismatch');
  assert.equal(deps.deliveries.length, 0);
});

test('a FAILED worker is invalidated before any parse (worker_failed)', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const deps = settleDeps(w);
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'failed',
    reportText: verdictBlock({ head: HEAD, verdict: 'approve', confidence: 90, findings: [] }),
  }, deps);
  assert.equal(result.state, 'invalid');
  assert.equal(result.reason, 'worker_failed');
  assert.equal(deps.deliveries.length, 0);
  assert.equal(fs.existsSync(receiptPath(w)), false);
});

test('an unknown review id is a coded non-throw', async (t) => {
  const w = world(t);
  const result = await settleFinalReview({ reviewId: 'nope', terminalStatus: 'completed' }, settleDeps(w));
  assert.deepEqual(result, { ok: false, code: 'unknown_review' });
});

// ===================================================================================================
// (settle half): the row is settled EXACTLY once
// ===================================================================================================

test('a second settle of a done row is a no-op — no second receipt, no second message', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const deps = settleDeps(w);
  const input = {
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({ head: HEAD, verdict: 'approve', confidence: 90, findings: [] }),
  };
  const first = await settleFinalReview(input, deps);
  const before = fs.statSync(first.receipt_path).mtimeMs;
  const second = await settleFinalReview(input, deps);

  assert.deepEqual(second, { ok: true, noop: true, state: 'done' });
  assert.equal(deps.deliveries.length, 1, 'the once-only UPDATE is the lock');
  assert.equal(fs.statSync(first.receipt_path).mtimeMs, before);
  assert.equal(readFinalReview(w.db, id).verdict, 'approve');
});

test('settling an already-invalid row writes nothing new', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const deps = settleDeps(w);
  await settleFinalReview({ reviewId: id, terminalStatus: 'completed', reportText: 'nope' }, deps);
  const again = await settleFinalReview({
    reviewId: id, terminalStatus: 'completed',
    reportText: verdictBlock({ head: HEAD, verdict: 'approve', confidence: 90, findings: [] }),
  }, deps);
  assert.deepEqual(again, { ok: true, noop: true, state: 'invalid' });
  assert.equal(deps.deliveries.length, 0);
});

// ===================================================================================================
// seam: an escalated review hands off instead of delivering the correction
// ===================================================================================================

test('seam: an escalated settle reports `handoff`, records the trigger and sends ONE handoff', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const deps = settleDeps(w, {
    applyReportBoundary: async () => ({
      escalated: true, trigger: 'T4', model_choice: { model: 'model-opus-5-5' }, evidence: { review_ids: ['a', 'b'] }, landing_reds: [],
    }),
  });
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({ head: HEAD, verdict: 'request_changes', confidence: 30, findings: [finding()] }),
  }, deps);
  assert.equal(result.delivered, 'handoff');
  assert.equal(result.escalation.escalated, true);
  assert.equal(result.escalation.trigger, 'T4');
  assert.equal(deps.deliveries.length, 1, 'ONE takeover message — not the correction, not two');
  assert.equal(deps.deliveries[0].kind, 'correction');
  assert.match(deps.deliveries[0].text, /^\[CTM takeover\]/);
  assert.equal(readFinalReview(w.db, id).state, 'done', 'the row and receipt are still written');
  assert.equal(readFinalReview(w.db, id).escalatedTrigger, 'T4', 'the trigger is recorded on the settled row');
});

test('wiring: the module-level registration is the settle boundary when no dep is wired', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const seen = [];
  configureFinalReviewEscalation(async (input) => { seen.push(input); return { escalated: false, reason: 'no_trigger' }; });
  t.after(() => configureFinalReviewEscalation(null));

  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({ head: HEAD, verdict: 'approve', confidence: 90, findings: [] }),
  }, settleDeps(w));

  assert.equal(seen.length, 1, 'the registration was called');
  assert.equal(seen[0].ticketId, TICKET);
  assert.equal(result.delivered, 'approved', 'no escalation → the ordinary delivery');
  assert.equal(readFinalReview(w.db, id).escalatedTrigger, null);
});

test('the settle/escalation path issues NO git mutation command (fix forward, never reset)', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const commands = [];
  const git = async (cwd, args) => { commands.push(args.join(' ')); return w.git(cwd, args); };
  const deps = settleDeps(w, {
    git,
    applyReportBoundary: async () => ({
      escalated: true, trigger: 'T7', model_choice: { model: 'model-opus-5-5' }, evidence: { active_min: 130, window_min: 120 }, landing_reds: ['job_1'],
    }),
  });
  await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({ head: HEAD, verdict: 'request_changes', confidence: 30, findings: [finding()] }),
  }, deps);

  const mutating = commands.filter((cmd) => /^\s*(reset|rebase|checkout|commit|merge|cherry-pick|revert|stash|push|squash)\b/.test(cmd));
  assert.deepEqual(mutating, [], `no history rewrite of any kind; saw: ${commands.join(' | ')}`);
  assert.equal(deps.deliveries.length, 1, 'one takeover message');
});

// ===================================================================================================
// The PURE handoff renderer — every line the spec names, off a gathered field set
// ===================================================================================================

test('renderTakeoverHandoff renders the spec block line for line', () => {
  const text = renderTakeoverHandoff({
    fromModel: 'deepseek-v4-flash', toModel: 'claude-opus-4-5', trigger: 'T4',
    evidence: { review_ids: ['r1', 'r2'] }, branch: 'lane/final-review', head: 'a'.repeat(40),
    mergeBase: 'b'.repeat(40), diffPath: '.ctm-checkpoint/final-aaaaaaaaaaaa.diff',
    openFindings: [
      { id: 'F1-2', severity: 'blocking', status: 'persisting', round: 1, file: 'path/file.js', line: 123, text: 'still wrong' },
      { id: 'F2-1', severity: 'blocking', status: 'introduced_by_fix', round: 2, file: 'path/other.js', line: 45, text: 'a regression' },
    ],
    landingReds: ['job_9'],
  });
  const lines = text.split('\n');
  assert.equal(lines[0], `[CTM takeover] This lane's lead moved from deepseek-v4-flash to claude-opus-4-5: trigger T4 ({"review_ids":["r1","r2"]}).`);
  assert.equal(lines[1], `Branch lane/final-review at ${'a'.repeat(40)}; the earlier lead's commits stay on the branch. Fix forward, never reset.`);
  assert.equal(lines[2], `Reviewed diff: .ctm-checkpoint/final-aaaaaaaaaaaa.diff (merge-base ${'b'.repeat(40)}).`);
  assert.equal(lines[3], "Open findings (the reviewer's ledger):");
  assert.equal(lines[4], '  F1-2 [blocking] persisting since round 1 — path/file.js:123 — still wrong');
  assert.equal(lines[5], '  F2-1 [blocking] introduced_by_fix in round 2 — path/other.js:45 — a regression');
  assert.equal(lines[6], 'Landing reds on this lane: job_9');
  assert.equal(lines[7], 'Next: fix, commit, call memda_checkpoint_review {kind:"final"}; the same reviewer re-reviews.');

  // No open findings / no reds → the two honest placeholders.
  const empty = renderTakeoverHandoff({ trigger: 'T7', evidence: { active_min: 130 }, head: 'c'.repeat(40) }).split('\n');
  assert.equal(empty[4], '  (none)');
  assert.equal(empty[5], 'Landing reds on this lane: none');
  assert.match(empty[0], /trigger T7 \(\{"active_min":130\}\)/);
  assert.match(empty[2], /final-cccccccccccc\.diff/, 'the diff path falls back to the head prefix');
});

test('a failed delivery never un-settles the review (REPORT, not rethrow)', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const deps = settleDeps(w, { deliverToLane: async () => { throw new Error('lane gone'); } });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const result = await settleFinalReview({
      reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
      reportText: verdictBlock({ head: HEAD, verdict: 'approve', confidence: 90, findings: [] }),
    }, deps);
    assert.equal(result.state, 'done');
    assert.equal(result.delivered, null);
    assert.equal(fs.existsSync(result.receipt_path), true);
    assert.match(warnings.join('\n'), /delivery failed/);
  } finally {
    console.warn = originalWarn;
  }
});

// ===================================================================================================
// wiring: the worker-terminal path finds the review through the launch record
// ===================================================================================================

test('wiring: _settleFinalReviewForWorker settles from the launch record’s finalReviewId', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const reportPath = path.join(w.repo.dir, 'review-report.md');
  fs.writeFileSync(reportPath, verdictBlock({ head: HEAD, verdict: 'approve', confidence: 88, findings: [] }));
  const { _settleFinalReviewForWorker, _finalReviewOf } = require('../lib/session-create/delegate-worker/parts/02-retire-worker');
  const deps = {
    dbModule: {
      dbFor: () => w.db,
      laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
      programStoreMutate: (op, args) => w.programStore.mutate(op, args),
    },
  };
  const row = {
    ctm_session_id: 'sess-reviewer-1',
    launch_json: JSON.stringify({ finalReviewId: id, cwd: w.repo.dir, reportPath }),
  };
  assert.deepEqual(_finalReviewOf(row), { reviewId: id, cwd: w.repo.dir, reportPath });

  const result = await _settleFinalReviewForWorker(row, deps, { terminalStatus: 'completed' });
  assert.equal(result.state, 'done');
  assert.equal(result.verdict, 'approve');
  assert.equal(readFinalReview(w.db, id).state, 'done');
  assert.equal(fs.existsSync(receiptPath(w)), true, 'the terminal settle writes the receipt');

  // A worker that is not a final reviewer carries no finalReviewId: the wiring is a silent no-op.
  assert.equal(await _settleFinalReviewForWorker({ ctm_session_id: 'w1', launch_json: '{}' }, deps, {}), null);
  assert.equal(_finalReviewOf({ ctm_session_id: 'w1', launch_json: 'not json' }), null);
  // An unknown review id is REPORTED as a coded result, never thrown into the terminal stamp.
  const unknown = await _settleFinalReviewForWorker(
    { ctm_session_id: 'w1', launch_json: JSON.stringify({ finalReviewId: 'frv_missing', cwd: w.repo.dir }) },
    deps,
    { terminalStatus: 'completed' },
  );
  assert.deepEqual(unknown, { ok: false, code: 'unknown_review' });
});

// ===================================================================================================
// A RESUMED generation settles the NEW round's row
// ===================================================================================================

test('settle: the resumed generation settles the NEW review id, never the round it already settled', async (t) => {
  const w = world(t);
  // Two rows on the SAME worker session: round 1 settled `done`, round 2 the live `requested` row the
  // warm re-review opened.
  const roundOne = insertRequested(w, { id: 'frv_0000000000000001', round: 1, state: 'done', verdict: 'request_changes', confidence: 70, findingsCount: 1 });
  const roundTwo = insertRequested(w, { id: 'frv_0000000000000002', round: 2, reviewerMode: 'warm', reviewerReason: 'warm', workerGeneration: 2 });
  const reportPath = path.join(w.repo.dir, 'review-report.md');
  fs.writeFileSync(reportPath, verdictBlock({ head: HEAD, verdict: 'approve', confidence: 91, findings: [] }));

  const { _settleFinalReviewForWorker, _finalReviewOf } = require('../lib/session-create/delegate-worker/parts/02-retire-worker');
  const deps = {
    dbModule: {
      dbFor: () => w.db,
      laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
      programStoreMutate: (op, args) => w.programStore.mutate(op, args),
    },
  };
  // The launch record the RESUME rewrote: worker-continuation.js's `_resume` persists the caller's
  // `finalReviewId` into the recipe, so ONE worker session now points at round 2.
  const row = {
    ctm_session_id: 'sess-reviewer-1', generation: 2,
    launch_json: JSON.stringify({ finalReviewId: roundTwo, cwd: w.repo.dir, reportPath }),
  };
  assert.deepEqual(_finalReviewOf(row).reviewId, roundTwo, 'the launch record is the authority');

  const result = await _settleFinalReviewForWorker(row, deps, { terminalStatus: 'completed' });
  assert.equal(result.state, 'done');
  assert.equal(result.verdict, 'approve');
  assert.equal(readFinalReview(w.db, roundTwo).state, 'done', 'round 2 settles');
  assert.equal(readFinalReview(w.db, roundOne).state, 'done', 'round 1 keeps its own settled outcome');
  assert.equal(readFinalReview(w.db, roundOne).verdict, 'request_changes', 'and its verdict is untouched');
  assert.equal(readFinalReview(w.db, roundTwo).workerGeneration, 2, 'the resumed generation rides the row');
  assert.equal(fs.existsSync(receiptPath(w)), true, 'the terminal settle writes the receipt for this head');
});

// ===================================================================================================
// The pure `receiptCovers` rows the landing gate reads
// ===================================================================================================
test('receiptCovers: covers by head, covers by patch-id, and every refusal', () => {
  const receipt = {
    version: 1, kind: FINAL_RECEIPT_KIND, head: HEAD, patch_id: PATCH_ID, verdict: 'approve',
  };
  assert.deepEqual(receiptCovers(receipt, { tip: HEAD }), { ok: true, by: 'head' });
  // A rebased/amended tip with the same patch content is still covered.
  assert.deepEqual(receiptCovers(receipt, { tip: '9'.repeat(40), tipPatchId: PATCH_ID }), { ok: true, by: 'patch_id' });
  assert.deepEqual(receiptCovers(receipt, { tip: HEAD, tipPatchId: PATCH_ID }), { ok: true, by: 'head' });
  // Nothing matches.
  assert.deepEqual(receiptCovers(receipt, { tip: '9'.repeat(40), tipPatchId: '8'.repeat(40) }), { ok: false, reason: 'mismatch' });
  assert.deepEqual(receiptCovers(receipt, {}), { ok: false, reason: 'mismatch' });
  // A request_changes receipt never covers, however the tip matches.
  assert.deepEqual(
    receiptCovers({ ...receipt, verdict: 'request_changes' }, { tip: HEAD }),
    { ok: false, reason: 'verdict_request_changes' },
  );
  // An unreadable/foreign receipt is invalid.
  assert.deepEqual(receiptCovers(null, { tip: HEAD }), { ok: false, reason: 'invalid' });
  assert.deepEqual(receiptCovers({ ...receipt, kind: 'something-else' }, { tip: HEAD }), { ok: false, reason: 'invalid' });
  assert.deepEqual(receiptCovers({ ...receipt, version: 2 }, { tip: HEAD }), { ok: false, reason: 'invalid' });
  assert.deepEqual(receiptCovers({ ...receipt, head: '' }, { tip: '' }), { ok: false, reason: 'invalid' });
  // An empty patch_id can never be matched by a tip patch-id (a missing patch-id is not a wildcard).
  assert.deepEqual(receiptCovers({ ...receipt, patch_id: '' }, { tip: '9'.repeat(40), tipPatchId: '' }), { ok: false, reason: 'mismatch' });
});

// ===================================================================================================
// wiring: the worker-terminal path (which wires no boundary dep) reaches the registration
// ===================================================================================================

test('wiring: _settleFinalReviewForWorker uses the registered boundary and delivers the handoff', async (t) => {
  const w = world(t);
  const id = insertRequested(w);
  const reportPath = path.join(w.repo.dir, 'review-report.md');
  fs.writeFileSync(reportPath, verdictBlock({ head: HEAD, verdict: 'request_changes', confidence: 30, findings: [finding()] }));

  const seen = [];
  configureFinalReviewEscalation(async (input) => {
    seen.push(input);
    return { escalated: true, trigger: 'T4', model_choice: { model: 'model-tl-default' }, evidence: { review_ids: ['x', 'y'] }, landing_reds: [] };
  });
  t.after(() => configureFinalReviewEscalation(null));

  const { _settleFinalReviewForWorker } = require('../lib/session-create/delegate-worker/parts/02-retire-worker');
  const deps = {
    dbModule: {
      dbFor: () => w.db,
      laneReviewStoreMutate: (op, args) => w.laneReviewStore.mutate(op, args),
      programStoreMutate: (op, args) => w.programStore.mutate(op, args),
    },
  };
  const row = { ctm_session_id: 'sess-reviewer-1', launch_json: JSON.stringify({ finalReviewId: id, cwd: w.repo.dir, reportPath }) };
  const result = await _settleFinalReviewForWorker(row, deps, { terminalStatus: 'completed' });

  assert.equal(seen.length, 1, 'the retire-worker path reached the module registration');
  assert.equal(seen[0].ticketId, TICKET);
  assert.equal(result.delivered, 'handoff');
  assert.equal(readFinalReview(w.db, id).escalatedTrigger, 'T4', 'the trigger write rode the deps this path provides');
});

// ===================================================================================================
// The 'final2'
// settle delivers and escalates ONCE, when the SECOND of the head's two slots settles, with the COMBINED
// verdict. Both rows are `requested` here, exactly as the final2 door opens them.
// ===================================================================================================

/** Insert one reviewer slot's `requested` row (the store carries `reviewerSlot`). */
function insertSlot(w, { id, slot, ...over }) {
  w.laneReviewStore.mutate('insertFinalReview', {
    id, ticketId: TICKET, reviewerSlot: slot, round: 1, head: HEAD, mergeBase: MERGE_BASE, patchId: PATCH_ID,
    leadModel: REVIEWER_MODEL, workerCtmSessionId: `sess-reviewer-${slot}`, workerGeneration: 1,
    reviewerMode: 'fresh', reviewerReason: 'no_prior', reviewerModel: REVIEWER_MODEL, reviewerRoute: REVIEWER_ROUTE,
    state: 'requested', verdict: null, confidence: null, findingsCount: null, invalidReason: null,
    escalatedTrigger: null, requestedAt: AT, settledAt: null, ...over,
  });
  return id;
}

/** Settle deps for a 'final2' lane: the lane marker names the policy the settle reads back. */
function final2SettleDeps(w, over = {}) {
  return settleDeps(w, { readLaneMarker: async () => ({ reviewPolicy: 'final2' }), ...over });
}

function slotReceiptPath(w, head, slot) {
  const name = slot === 2 ? `${head}.s2.json` : `${head}.json`;
  return path.join(w.repo.git('rev-parse', '--absolute-git-dir').trim(), 'ctm-final-review', name);
}

const SLOT1_BLOCK = verdictBlock({ head: HEAD, verdict: 'approve', confidence: 90, findings: [] });
function slot2ChangesBlock() {
  return verdictBlock({
    head: HEAD, verdict: 'request_changes', confidence: 40,
    findings: [finding({ id: 'F2-1', severity: 'blocking', file: 'lib/b.js', line: 9, text: 'slot two blocker' })],
  });
}

test('the FIRST settle delivers NOTHING; the SECOND sends ONE correction with slot 2 findings', async (t) => {
  const w = world(t);
  const s1 = insertSlot(w, { id: 'frv_s1', slot: 1 });
  const s2 = insertSlot(w, { id: 'frv_s2', slot: 2 });
  const deps = final2SettleDeps(w);

  const first = await settleFinalReview({
    reviewId: s1, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: SLOT1_BLOCK,
  }, deps);
  assert.equal(first.state, 'done');
  assert.equal(first.awaiting_slot, 2, 'the first settle waits for the pair');
  assert.equal(deps.deliveries.length, 0, 'nothing is delivered while the pair is open');
  // The per-row receipt IS written, at the slot-1 name.
  assert.equal(fs.existsSync(slotReceiptPath(w, HEAD, 1)), true);
  assert.equal(fs.existsSync(slotReceiptPath(w, HEAD, 2)), false, 'slot 2 has not settled yet');

  const second = await settleFinalReview({
    reviewId: s2, workerCtmSessionId: 'sess-reviewer-2', terminalStatus: 'completed', reportText: slot2ChangesBlock(),
  }, deps);
  assert.equal(second.state, 'done');
  assert.equal(second.awaiting_slot, null, 'the pair is complete');
  assert.equal(second.verdict, 'request_changes', 'the COMBINED verdict');
  assert.equal(deps.deliveries.length, 1, 'exactly ONE message for the pair');
  const message = deps.deliveries[0];
  assert.equal(message.kind, 'correction');
  assert.equal(message.ticketId, TICKET);
  assert.match(message.text, /F2-1 \[blocking\] lib\/b\.js:9 — slot two blocker/);
  assert.match(message.text, /\[slot 2\]/, 'each finding line is labelled by its slot');
  // The slot-2 receipt landed at the `.s2.json` name and names the slot.
  const receiptTwo = JSON.parse(fs.readFileSync(slotReceiptPath(w, HEAD, 2), 'utf8'));
  assert.equal(receiptTwo.reviewer_slot, 2);
  assert.equal(receiptTwo.verdict, 'request_changes');
  // A 'final2' lane names the slot on BOTH receipts (`reviewer_slot: 1|2`); the '<head>.json' /
  // '<head>.s2.json' pair is what keeps them apart. (A 'final' lane's receipt keeps today's bytes with
  // NO such key — the existing single-slot tests pin that, unchanged.)
  const receiptOne = JSON.parse(fs.readFileSync(slotReceiptPath(w, HEAD, 1), 'utf8'));
  assert.equal(receiptOne.reviewer_slot, 1, 'a final2 lane names its slot on the slot-1 receipt too');
  assert.equal(receiptOne.verdict, 'approve');
});

test('both slots approve → ONE decision `approved <head> (2 of 2 reviews)`', async (t) => {
  const w = world(t);
  const s1 = insertSlot(w, { id: 'frv_a1', slot: 1 });
  const s2 = insertSlot(w, { id: 'frv_a2', slot: 2 });
  const deps = final2SettleDeps(w);

  await settleFinalReview({ reviewId: s1, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: SLOT1_BLOCK }, deps);
  const second = await settleFinalReview({
    reviewId: s2, workerCtmSessionId: 'sess-reviewer-2', terminalStatus: 'completed',
    reportText: verdictBlock({ head: HEAD, verdict: 'approve', confidence: 88, findings: [] }),
  }, deps);

  assert.equal(second.verdict, 'approve');
  assert.equal(second.delivered, 'approved');
  assert.equal(deps.deliveries.length, 1, 'ONE message for the pair — not one per slot');
  assert.deepEqual(deps.deliveries[0], { ticketId: TICKET, kind: 'decision', text: `approved ${HEAD} (2 of 2 reviews)` });
});

test('the report-boundary escalation runs ONCE, at pair completion, with the COMBINED verdict', async (t) => {
  const w = world(t);
  const s1 = insertSlot(w, { id: 'frv_e1', slot: 1 });
  const s2 = insertSlot(w, { id: 'frv_e2', slot: 2 });
  const seen = [];
  configureFinalReviewEscalation(async (input) => { seen.push(input); return { escalated: false, reason: 'no_trigger' }; });
  t.after(() => configureFinalReviewEscalation(null));
  const deps = final2SettleDeps(w);

  await settleFinalReview({ reviewId: s1, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: SLOT1_BLOCK }, deps);
  assert.equal(seen.length, 0, 'no escalation while the pair is open');
  await settleFinalReview({ reviewId: s2, workerCtmSessionId: 'sess-reviewer-2', terminalStatus: 'completed', reportText: slot2ChangesBlock() }, deps);

  assert.equal(seen.length, 1, 'the boundary ran EXACTLY once');
  assert.equal(seen[0].ticketId, TICKET);
  assert.equal(seen[0].verdict, 'request_changes', 'the COMBINED verdict');
});

test('one slot invalid + the other done → ONE correction naming the invalid slot reason', async (t) => {
  const w = world(t);
  const s1 = insertSlot(w, { id: 'frv_i1', slot: 1 });
  const s2 = insertSlot(w, { id: 'frv_i2', slot: 2 });
  const deps = final2SettleDeps(w);

  // Slot 1 died (invalid, no report); slot 2 approves.
  await settleFinalReview({ reviewId: s1, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'failed', reportText: '' }, deps);
  assert.equal(deps.deliveries.length, 0, 'the invalid settle alone sends nothing');
  const second = await settleFinalReview({
    reviewId: s2, workerCtmSessionId: 'sess-reviewer-2', terminalStatus: 'completed',
    reportText: verdictBlock({ head: HEAD, verdict: 'approve', confidence: 88, findings: [] }),
  }, deps);

  assert.equal(deps.deliveries.length, 1, 'ONE message for the pair');
  assert.equal(deps.deliveries[0].kind, 'correction');
  assert.match(deps.deliveries[0].text, /\[slot 1\]/);
  assert.match(deps.deliveries[0].text, /worker_failed/, 'the invalid reason is named');
});

// ===================================================================================================
// RACE (lead review): two settles of one 'final2' head can INTERLEAVE — each marks its own row
// `done` and only THEN reads the pair. If both UPDATEs land before either read, both settles see the pair
// complete. The pair must still be delivered and escalated EXACTLY ONCE: the owner is the slot whose row
// settled LAST (equal `settledAt` → slot 2), a fact both readers derive from the same two rows.
// ===================================================================================================

/**
 * Settle deps whose receipt write is HELD at a barrier released only once BOTH `settleFinalReviewRow`
 * UPDATEs have landed — so no settle can read the pair before both rows are `done`. `now` is fixed, so
 * both rows carry an equal `settledAt` and the tie-break (slot 2 owns) is what the assertion exercises.
 */
function racingFinal2Deps(w) {
  const deliveries = [];
  const boundaryCalls = [];
  let updates = 0;
  let release;
  const bothUpdated = new Promise((resolve) => { release = resolve; });
  const deps = {
    db: w.db,
    laneReviewStoreMutate: (op, args) => {
      const changed = w.laneReviewStore.mutate(op, args);
      if (op === 'settleFinalReviewRow') {
        updates += 1;
        if (updates >= 2) release();
      }
      return changed;
    },
    // Every receipt write (both slots') waits for the barrier, so both pair reads follow both UPDATEs.
    git: async (cwd, args) => { await bothUpdated; return w.git(cwd, args); },
    now: () => AT,
    readLaneMarker: async () => ({ reviewPolicy: 'final2' }),
    deliverToLane: async (args) => { deliveries.push(args); },
    applyReportBoundary: async (input) => { boundaryCalls.push(input); return { escalated: false, reason: 'no_trigger' }; },
  };
  deps.deliveries = deliveries;
  deps.boundaryCalls = boundaryCalls;
  return deps;
}

function runSlot(w, id, slot, reportText, deps) {
  return settleFinalReview({
    reviewId: id, workerCtmSessionId: `sess-reviewer-${slot}`, terminalStatus: 'completed', reportText,
  }, deps);
}

test('(race): two concurrent settles of a final2 pair deliver EXACTLY ONE decision and escalate ONCE', async (t) => {
  const w = world(t);
  const s1 = insertSlot(w, { id: 'frv_r1', slot: 1 });
  const s2 = insertSlot(w, { id: 'frv_r2', slot: 2 });
  const deps = racingFinal2Deps(w);
  const approveBlock = verdictBlock({ head: HEAD, verdict: 'approve', confidence: 90, findings: [] });

  const [r1, r2] = await Promise.all([
    runSlot(w, s1, 1, approveBlock, deps),
    runSlot(w, s2, 2, approveBlock, deps),
  ]);

  assert.equal(deps.deliveries.length, 1, 'exactly ONE lane message for the pair — never one per slot');
  assert.equal(deps.boundaryCalls.length, 1, 'the report-boundary escalation ran EXACTLY once');
  assert.deepEqual(deps.deliveries[0], { ticketId: TICKET, kind: 'decision', text: `approved ${HEAD} (2 of 2 reviews)` });
  // The owner is slot 2 (equal settledAt tie-break); slot 1 is the silent non-owner that NAMES the owner.
  assert.equal(r1.pair_owner, 2, 'the non-owner names the owning slot');
  assert.equal(r1.delivered, null, 'the non-owner delivers nothing');
  assert.equal(r1.awaiting_slot, null);
  assert.equal(r2.pair_owner, 2);
  assert.equal(r2.delivered, 'approved');
  assert.equal(deps.boundaryCalls[0].verdict, 'approve', 'the COMBINED verdict');
});

test('(race): two concurrent settles deliver EXACTLY ONE correction (slot 1 approve + slot 2 request_changes)', async (t) => {
  const w = world(t);
  const s1 = insertSlot(w, { id: 'frv_rc1', slot: 1 });
  const s2 = insertSlot(w, { id: 'frv_rc2', slot: 2 });
  const deps = racingFinal2Deps(w);

  const [r1, r2] = await Promise.all([
    runSlot(w, s1, 1, SLOT1_BLOCK, deps),
    runSlot(w, s2, 2, slot2ChangesBlock(), deps),
  ]);

  assert.equal(deps.deliveries.length, 1, 'exactly ONE message for the pair');
  assert.equal(deps.boundaryCalls.length, 1, 'the escalation boundary ran EXACTLY once');
  assert.equal(deps.deliveries[0].kind, 'correction');
  assert.match(deps.deliveries[0].text, /\[slot 2\] F2-1 \[blocking\] lib\/b\.js:9 — slot two blocker/);
  assert.equal(deps.boundaryCalls[0].verdict, 'request_changes', 'the COMBINED verdict');
  assert.equal(r1.delivered, null);
  assert.equal(r2.delivered, 'findings');
  assert.equal(r1.pair_owner, 2);
  assert.equal(r2.pair_owner, 2);
});

test('sequential settles — the first waits, the SECOND (later settledAt) owns the delivery', async (t) => {
  const w = world(t);
  const s1 = insertSlot(w, { id: 'frv_sq1', slot: 1 });
  const s2 = insertSlot(w, { id: 'frv_sq2', slot: 2 });
  const ticks = ['2026-11-27T00:00:01.000Z', '2026-11-27T00:00:02.000Z'];
  let i = 0;
  const deps = final2SettleDeps(w, { now: () => ticks[Math.min(i++, ticks.length - 1)] });
  const approveBlock = verdictBlock({ head: HEAD, verdict: 'approve', confidence: 90, findings: [] });

  const first = await settleFinalReview({ reviewId: s1, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed', reportText: approveBlock }, deps);
  assert.equal(first.awaiting_slot, 2, 'the first settle waits for the pair');
  assert.equal(first.pair_owner, null, 'no owner until the pair is complete');
  assert.equal(deps.deliveries.length, 0, 'nothing is delivered while the pair is open');

  const second = await settleFinalReview({ reviewId: s2, workerCtmSessionId: 'sess-reviewer-2', terminalStatus: 'completed', reportText: approveBlock }, deps);
  assert.equal(second.awaiting_slot, null, 'the pair is complete');
  assert.equal(second.pair_owner, 2, 'the later-settled slot 2 owns the pair');
  assert.equal(second.delivered, 'approved');
  assert.equal(deps.deliveries.length, 1, 'ONE message for the pair');
});

// ===================================================================================================
// the CTM-run importer receipt — its PURE parts (`receiptFindings`, `renderReceiptSideFile`) and its
// injected seams (`runImporterReceipt`, `startRequestReceipt`/`joinReceipt`). Every case injects its
// planner, runner and base checkout, so no real runner table is spawned here; the production glue is
// exercised by tests-integration/final-review-test-receipt.test.js.
// ===================================================================================================

const R_HEAD = 'c'.repeat(40);
const R_BASE = 'd'.repeat(40);

/** The planner/selector fakes every MEASURED case needs; override per case. */
function okPlanner(over = {}) {
  return {
    buildPlan: async () => ({ files: [] }),
    inventory: async () => ({ files: [] }),
    selectFocusedTests: () => ({ files: [], deferred: [] }),
    ...over,
  };
}

test('the receipt constants are the shared fast-pre-commit numbers, never copies', () => {
  const focusedSelect = require('../../../tools/lib-focused-select');
  const fast = require('../../../tools/fast-precommit');
  assert.equal(testReceipt.FINAL_REVIEW_TEST_BUDGET, focusedSelect.DEFAULT_TEST_FILE_BUDGET);
  assert.equal(testReceipt.FINAL_REVIEW_TEST_BUDGET, 30, 'the budget is 30');
  assert.equal(testReceipt.RECEIPT_SIDE_EXT, 'tests.md');
  assert.equal(fast.DEFAULTS.checkBudgetMs > 0, true, 'the deadline default is the fast pre-commit\'s own');
  assert.deepEqual(testReceipt.UNMEASURED_REASONS, ['planner_failed', 'runner_failed', 'deadline', 'deps_unavailable', 'restarted']);
});

test('receiptFindings: T<round>-<k>, blocking, ctm_test_receipt, line null; NONE otherwise', () => {
  // No receipt, an unmeasured receipt, or a measured receipt with no introduced red → NO findings.
  assert.deepEqual(testReceipt.receiptFindings(null, 1), []);
  assert.deepEqual(testReceipt.receiptFindings(undefined, 1), []);
  assert.deepEqual(testReceipt.receiptFindings({ measured: false, unmeasured: 'deadline' }, 1), []);
  assert.deepEqual(testReceipt.receiptFindings({ measured: true, introduced: [] }, 4), []);
  const rows = testReceipt.receiptFindings({
    measured: true, introduced: [{ file: 'tests/a.test.js' }, { file: 'tests/b.test.js' }],
  }, 2);
  assert.deepEqual(rows.map((row) => row.id), ['T2-1', 'T2-2']);
  assert.deepEqual([...new Set(rows.map((row) => row.severity))], ['blocking']);
  assert.deepEqual([...new Set(rows.map((row) => row.source))], ['ctm_test_receipt']);
  assert.deepEqual([...new Set(rows.map((row) => row.status))], ['new']);
  assert.deepEqual(rows.map((row) => row.line), [null, null]);
  assert.deepEqual(rows.map((row) => row.file), ['tests/a.test.js', 'tests/b.test.js']);
  assert.equal(rows[0].text, 'tests/a.test.js: red at head, green at merge-base');
  // A non-integer or <=0 round falls back to round 1 (an id must always be well-formed).
  assert.equal(testReceipt.receiptFindings({ measured: true, introduced: [{ file: 'x' }] }, 'nope')[0].id, 'T1-1');
  assert.equal(testReceipt.receiptFindings({ measured: true, introduced: [{ file: 'x' }] }, 0)[0].id, 'T1-1');
});

test('renderReceiptSideFile: the measured body (run / red-at-both / deferred / introduced) and the unmeasured one-liner', () => {
  const measured = testReceipt.renderReceiptSideFile({
    measured: true, head: R_HEAD, merge_base: R_BASE,
    run: [{ file: 'tests/a.test.js', result: 'fail', baseResult: 'pass' }, { file: 'tests/b.test.js', result: 'pass' }],
    deferred: [{ file: 'tests/c.test.js', reason: testReceipt.DEFERRED_OVER_BUDGET }],
    red_at_both: ['tests/z.test.js'], introduced: [{ file: 'tests/a.test.js' }],
    reviewerVerdict: 'approve', settledVerdict: 'request_changes',
  });
  assert.match(measured, /^# CTM importer-test receipt/);
  assert.match(measured, new RegExp(`head: ${R_HEAD}`));
  assert.match(measured, new RegExp(`merge-base: ${R_BASE}`));
  assert.match(measured, /## Run at head/);
  assert.match(measured, /- tests\/a\.test\.js — fail/);
  assert.match(measured, /- tests\/b\.test\.js — pass/);
  assert.match(measured, /## Red at both head and merge-base \(shown, never a finding\)/);
  assert.match(measured, /- tests\/z\.test\.js/);
  assert.match(measured, /## Deferred/);
  assert.match(measured, /- tests\/c\.test\.js — deferred_over_budget/);
  assert.match(measured, /Introduced \(red at head, green at merge-base\): 1/);
  // The one control-flow change, recorded: the reviewer approved; the receipt settled request_changes.
  assert.match(measured, /reviewer verdict: approve; settled request_changes by the receipt/);

  const unmeasured = testReceipt.renderReceiptSideFile({
    measured: false, unmeasured: 'deps_unavailable', reason: 'no deps', head: R_HEAD, merge_base: R_BASE,
  });
  assert.match(unmeasured, /unmeasured: deps_unavailable/);
  assert.match(unmeasured, /why: no deps/);
  assert.match(unmeasured, /The reviewer's own verdict stands alone for this round\./);
  assert.doesNotMatch(unmeasured, /## Run at head/);

  // Empty measured run renders "(none)" arms rather than an empty section.
  const empty = testReceipt.renderReceiptSideFile({ measured: true, head: R_HEAD, merge_base: R_BASE, run: [], deferred: [], red_at_both: [], introduced: [] });
  assert.match(empty, /\(none\)/);
  assert.match(empty, /Introduced \(red at head, green at merge-base\): 0/);
});

test('runImporterReceipt: every unmeasured cause is NAMED and the call NEVER throws', async () => {
  const cases = [
    {
      name: 'planner throws → planner_failed',
      over: { buildPlan: async () => { throw new Error('plan boom'); } },
      reason: 'planner_failed', detail: 'plan boom',
    },
    {
      name: 'inventory throws → planner_failed',
      over: { inventory: async () => { throw new Error('inv boom'); } },
      reason: 'planner_failed', detail: 'inv boom',
    },
    {
      name: 'the runner self-reports unmeasured → passed through',
      over: { runFiles: async () => ({ unmeasured: 'deps_unavailable', reason: 'node_modules missing' }) },
      reason: 'deps_unavailable', detail: 'node_modules missing',
    },
    {
      name: 'runner throws → runner_failed',
      over: { runFiles: async () => { throw new Error('run boom'); } },
      reason: 'runner_failed', detail: 'run boom',
    },
    {
      name: 'the merge-base checkout throws → deps_unavailable (never a guessed base verdict)',
      over: {
        selectFocusedTests: () => ({ files: ['tests/a.test.js'], deferred: [] }),
        runFiles: async () => ({ ran: ['tests/a.test.js'], failed: ['tests/a.test.js'], deferred: [] }),
        checkoutAt: async () => { throw new Error('base boom'); },
      },
      reason: 'deps_unavailable', detail: 'base boom',
    },
    {
      name: 'the merge-base checkout self-reports unmeasured → passed through',
      over: {
        selectFocusedTests: () => ({ files: ['tests/a.test.js'], deferred: [] }),
        runFiles: async () => ({ ran: ['tests/a.test.js'], failed: ['tests/a.test.js'], deferred: [] }),
        checkoutAt: async () => ({ unmeasured: 'deps_unavailable', reason: 'base worktree refused' }),
      },
      reason: 'deps_unavailable', detail: 'base worktree refused',
    },
  ];
  for (const c of cases) {
    const receipt = await testReceipt.runImporterReceipt({
      cwd: '/tmp/lane', mergeBase: R_BASE, head: R_HEAD, deadlineMs: 5_000, ...okPlanner(), ...c.over,
    });
    assert.equal(receipt.measured, false, c.name);
    assert.equal(receipt.unmeasured, c.reason, c.name);
    assert.equal(receipt.reason, c.detail, c.name);
    assert.deepEqual(receipt.introduced, [], c.name);
    assert.equal(receipt.head, R_HEAD, c.name);
    assert.equal(receipt.merge_base, R_BASE, c.name);
  }
});

test('runImporterReceipt: a planner that never returns hits the deadline — unmeasured, never a hang', async () => {
  const receipt = await testReceipt.runImporterReceipt({
    cwd: '/tmp/lane', mergeBase: R_BASE, head: R_HEAD, deadlineMs: 40,
    ...okPlanner({ buildPlan: () => new Promise(() => {}) }),
  });
  assert.equal(receipt.measured, false);
  assert.equal(receipt.unmeasured, 'deadline');
  assert.match(receipt.reason, /40ms/);
});

test('runImporterReceipt: red at head + green at base → `introduced`; red at BOTH → `red_at_both` only', async () => {
  const receipt = await testReceipt.runImporterReceipt({
    cwd: '/tmp/lane', mergeBase: R_BASE, head: R_HEAD, deadlineMs: 5_000,
    ...okPlanner({
      selectFocusedTests: () => ({ files: ['tests/new.test.js', 'tests/old.test.js', 'tests/ok.test.js'], deferred: ['tests/big.test.js'] }),
      runFiles: async () => ({ ran: ['tests/new.test.js', 'tests/old.test.js', 'tests/ok.test.js'], failed: ['tests/new.test.js', 'tests/old.test.js'], deferred: [] }),
      checkoutAt: async ({ files }) => {
        // Exactly the two reds are re-run at merge-base (a green's base answer cannot change the verdict).
        assert.deepEqual(files, ['tests/new.test.js', 'tests/old.test.js']);
        return { failed: ['tests/old.test.js'] };
      },
    }),
  });
  assert.equal(receipt.measured, true);
  assert.equal(receipt.unmeasured, null);
  assert.deepEqual(receipt.run, [
    { file: 'tests/new.test.js', result: 'fail', baseResult: 'pass' },
    { file: 'tests/old.test.js', result: 'fail', baseResult: 'fail' },
    { file: 'tests/ok.test.js', result: 'pass' },
  ]);
  assert.deepEqual(receipt.introduced, [{ file: 'tests/new.test.js' }]);
  assert.deepEqual(receipt.red_at_both, ['tests/old.test.js']);
  assert.deepEqual(receipt.deferred, [{ file: 'tests/big.test.js', reason: testReceipt.DEFERRED_OVER_BUDGET }]);
  // The pre-existing red is SHOWN, never a finding; only `introduced` becomes a CTM finding.
  assert.deepEqual(testReceipt.receiptFindings(receipt, 5).map((row) => row.file), ['tests/new.test.js']);
});

test('runImporterReceipt: a file neither run nor deferred is NAMED (phase_not_in_precommit), never silently dropped', async () => {
  const receipt = await testReceipt.runImporterReceipt({
    cwd: '/tmp/lane', mergeBase: R_BASE, head: R_HEAD, deadlineMs: 5_000,
    ...okPlanner({
      selectFocusedTests: () => ({ files: ['docs/x.test.js'], deferred: [] }),
      runFiles: async () => ({ ran: [], failed: [], deferred: [] }),
    }),
  });
  assert.equal(receipt.measured, true);
  assert.deepEqual(receipt.deferred, [{ file: 'docs/x.test.js', reason: testReceipt.PHASE_NOT_IN_PRECOMMIT }]);
  assert.deepEqual(receipt.run, []);
});

/** Start one receipt on a fresh ctx with an injected `runReceipt`, and await its promise. */
async function startFakeReceipt(d, args) {
  testReceipt.resetReceipts();
  const ctx = {};
  testReceipt.startRequestReceipt(ctx, d, args);
  await ctx.receiptEntry.promise;
  return ctx;
}

test('joinReceipt: an introduced red merges as a blocking finding and FORCES request_changes', async () => {
  const d = {
    receiptEnabled: true, receiptDeadlineMs: 5_000,
    runReceipt: async () => ({
      measured: true, unmeasured: null,
      run: [{ file: 'tests/a.test.js', result: 'fail', baseResult: 'pass' }],
      deferred: [], red_at_both: [], introduced: [{ file: 'tests/a.test.js' }],
    }),
  };
  await startFakeReceipt(d, { ticketId: 'lane_receipt', head: R_HEAD, mergeBase: R_BASE, cwd: '/tmp/lane', reviewIds: ['frv_receipt_1'] });
  const parsed = { ok: true, verdict: 'approve', confidence: 92, findings: [] };
  const written = [];
  const out = await testReceipt.joinReceipt(d, { id: 'frv_receipt_1', ticketId: 'lane_receipt', head: R_HEAD, mergeBase: R_BASE, round: 2, reviewerSlot: null }, parsed, {
    cwd: '/tmp/lane', writeSideFile: async (cwd, name, content) => { written.push({ cwd, name, content }); },
  });
  assert.equal(out.forced, true);
  assert.equal(out.parsed.verdict, 'request_changes');
  assert.equal(out.parsed.confidence, 92, 'the reviewer confidence is untouched');
  assert.equal(out.parsed.findings.length, 1);
  assert.equal(out.parsed.findings[0].id, 'T2-1');
  assert.equal(out.parsed.findings[0].source, 'ctm_test_receipt');
  assert.equal(out.parsed.findings[0].severity, 'blocking');
  assert.equal(written.length, 1, 'the .tests.md side file is written once');
  // (review pass): the written NAME is the basename of the FULL path the brief names, at the SAME
  // `cwd` — so the path a reviewer is handed and the file the settle writes cannot drift apart.
  assert.equal(written[0].name, path.basename(testReceipt.receiptSidePath('/tmp/lane', '.ctm-checkpoint', R_HEAD.slice(0, 12), 1)));
  assert.equal(path.join(written[0].cwd, '.ctm-checkpoint', written[0].name), testReceipt.receiptSidePath('/tmp/lane', '.ctm-checkpoint', R_HEAD.slice(0, 12), 1));
  assert.match(written[0].content, /reviewer verdict: approve; settled request_changes by the receipt/);
});

test('joinReceipt: no introduced red is PURELY ADDITIVE — the SAME parsed object, no forced verdict', async () => {
  const d = {
    receiptEnabled: true, receiptDeadlineMs: 5_000,
    runReceipt: async () => ({
      measured: true, unmeasured: null, run: [{ file: 'tests/a.test.js', result: 'pass' }], deferred: [], red_at_both: [], introduced: [],
    }),
  };
  await startFakeReceipt(d, { ticketId: 'lane_receipt_clean', head: R_HEAD, mergeBase: R_BASE, cwd: '/tmp/lane', reviewIds: ['frv_receipt_clean'] });
  const parsed = { ok: true, verdict: 'approve', confidence: 88, findings: [{ id: 'F1-1' }] };
  const out = await testReceipt.joinReceipt(d, { id: 'frv_receipt_clean', ticketId: 'lane_receipt_clean', head: R_HEAD, mergeBase: R_BASE, round: 1, reviewerSlot: null }, parsed, {});
  assert.equal(out.forced, false);
  assert.equal(out.parsed, parsed, 'the identical object, so every non-receipt expectation is unchanged');
  assert.equal(out.receipt.measured, true);
});

test('a lost promise (CTM restart) is unmeasured `restarted` — the settle is exactly today\'s', async () => {
  testReceipt.resetReceipts();
  const d = { receiptEnabled: true, receiptDeadlineMs: 5_000, runReceipt: async () => { throw new Error('never called'); } };
  const parsed = { ok: true, verdict: 'approve', confidence: 90, findings: [] };
  const out = await testReceipt.joinReceipt(d, { id: 'frv_gone', ticketId: 'lane_gone', head: R_HEAD, mergeBase: R_BASE, round: 1, reviewerSlot: null }, parsed, {});
  assert.equal(out.forced, false);
  assert.equal(out.parsed, parsed);
  assert.equal(out.receipt.measured, false);
  assert.equal(out.receipt.unmeasured, 'restarted');
});

test('arm B: with the flag OFF (`receiptEnabled:false`) start and join are both no-ops', async () => {
  testReceipt.resetReceipts();
  let calls = 0;
  const d = { receiptEnabled: false, receiptDeadlineMs: 5_000, runReceipt: async () => { calls += 1; return null; } };
  const ctx = {};
  const started = testReceipt.startRequestReceipt(ctx, d, { ticketId: 'lane_off', head: R_HEAD, mergeBase: R_BASE, cwd: '/tmp/lane', reviewIds: ['frv_off'] });
  assert.equal(started, null, 'no receipt is started');
  assert.equal(ctx.receiptEntry, undefined);
  const parsed = { ok: true, verdict: 'approve', confidence: 90, findings: [] };
  const out = await testReceipt.joinReceipt(d, { id: 'frv_off', ticketId: 'lane_off', head: R_HEAD, mergeBase: R_BASE, round: 1, reviewerSlot: null }, parsed, { cwd: '/tmp/lane', writeSideFile: async () => { throw new Error('must not write'); } });
  assert.equal(out.parsed, parsed);
  assert.equal(out.receipt, null);
  assert.equal(out.forced, false);
  assert.equal(calls, 0, 'the runner is never spawned');
});

test('a final2 pair SHARES ONE receipt per request — the first join must not evict it (slot 2)', async () => {
  testReceipt.resetReceipts();
  let calls = 0;
  const d = {
    receiptEnabled: true, receiptDeadlineMs: 5_000,
    runReceipt: async () => { calls += 1; return { measured: true, unmeasured: null, run: [{ file: 'tests/a.test.js', result: 'fail', baseResult: 'pass' }], deferred: [], red_at_both: [], introduced: [{ file: 'tests/a.test.js' }] }; },
  };
  const ctx = {};
  const args = { ticketId: 'lane_pair', head: R_HEAD, mergeBase: R_BASE, cwd: '/tmp/lane' };
  testReceipt.startRequestReceipt(ctx, d, { ...args, reviewIds: ['frv_pair_1', 'frv_pair_2'] });
  testReceipt.startRequestReceipt(ctx, d, { ...args, reviewIds: ['frv_pair_2'] });
  await ctx.receiptEntry.promise;
  assert.equal(calls, 1, 'the importer run is a property of the CHANGE, not of a reviewer');
  const parsed = { ok: true, verdict: 'approve', confidence: 90, findings: [] };
  const row1 = { id: 'frv_pair_1', ticketId: 'lane_pair', head: R_HEAD, mergeBase: R_BASE, round: 1, reviewerSlot: 1 };
  const row2 = { id: 'frv_pair_2', ticketId: 'lane_pair', head: R_HEAD, mergeBase: R_BASE, round: 1, reviewerSlot: 2 };
  const one = await testReceipt.joinReceipt(d, row1, { ...parsed }, {});
  const two = await testReceipt.joinReceipt(d, row2, { ...parsed }, {});
  assert.equal(one.forced, true, 'slot 1 sees the introduced red');
  assert.equal(two.forced, true, 'slot 2 sees the SAME red, never a spurious `restarted`');
  assert.equal(two.receipt.unmeasured, null);
  assert.equal(two.parsed.findings[0].id, 'T1-1');
  // Both slots consumed → the entry is gone (no unbounded growth of the in-memory map).
  const three = await testReceipt.joinReceipt(d, row1, { ...parsed }, {});
  assert.equal(three.receipt.unmeasured, 'restarted');
});

test('the side-file write failing never un-settles the review (REPORT, not rethrow)', async () => {
  const d = {
    receiptEnabled: true, receiptDeadlineMs: 5_000,
    runReceipt: async () => ({ measured: true, unmeasured: null, run: [], deferred: [], red_at_both: [], introduced: [] }),
  };
  await startFakeReceipt(d, { ticketId: 'lane_wf', head: R_HEAD, mergeBase: R_BASE, cwd: '/tmp/lane', reviewIds: ['frv_wf'] });
  const parsed = { ok: true, verdict: 'approve', confidence: 90, findings: [] };
  const out = await testReceipt.joinReceipt(d, { id: 'frv_wf', ticketId: 'lane_wf', head: R_HEAD, mergeBase: R_BASE, round: 1, reviewerSlot: null }, parsed, {
    cwd: '/tmp/lane', writeSideFile: async () => { throw new Error('disk full'); },
  });
  assert.equal(out.parsed, parsed);
  assert.equal(out.receipt.measured, true);
});

test('with the receipt module UNAVAILABLE (the packaged install) the settle is today\'s', async (t) => {
  const w = world(t);
  const id = insertRequested(w, { id: 'frv_nomodule_00000001' });
  // The create-memda payload ships no `packages/ctm/lib/lane-review/test-receipt.js` (developer
  // tooling, kept out by the payload builder), so `testReceiptModule()` gets MODULE_NOT_FOUND and the
  // door degrades. The flag is ON and the runner would explode if reached: neither the run (start) nor
  // the join may be entered, and the reviewer's own verdict must survive untouched.
  const deps = settleDeps(w, {
    receiptEnabled: true,
    receiptModule: null,
    runReceipt: () => { throw new Error('the receipt runner must never be reached without the module'); },
  });
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({ head: HEAD, verdict: 'approve', confidence: 90, findings: [] }),
  }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.state, 'done');
  assert.equal(result.verdict, 'approve');
  assert.equal(result.findings_count, 0);
  assert.deepEqual(listFindings(w.db, id), [], 'no CTM test-receipt finding is merged');
  assert.equal(
    fs.existsSync(path.join(w.repo.dir, '.ctm-checkpoint', `final-${HEAD.slice(0, 12)}.tests.md`)),
    false, 'no receipt side file is written (and the brief would have named none)',
  );
  assert.equal(deps.deliveries.length, 1);
});


// ===================================================================================================
// The EVIDENCE CHECK — the
// six receipt-lookup downgrade reasons, the four kinds passing, the full-text citation read, and the
// settle wiring that stamps each row and counts the downgrades.
// ===================================================================================================

const PR_A = 'PR-0123456789ab';
const PR_B = 'PR-abcdef012345';

/** A probe_receipts row with every field the lookups read. */
function receiptRow(over = {}) {
  return { lane_ticket_id: TICKET, rev_sha: HEAD, exit_code: 0, timed_out: 0, requester_role: 'reviewer', ...over };
}

/** A `checkFindingEvidence` context over a fixed receipt map (the seam the settle injects). */
function evidenceCtx(receipts = [], over = {}) {
  const map = new Map(receipts);
  return { lookupReceipts: () => map, laneTicketId: TICKET, reviewRevs: { head: HEAD, mergeBase: MERGE_BASE }, ...over };
}

test('every kind passes its check; each of the six failures records exactly its one reason', () => {
  // Kinds that PASS: reasoning (nothing), code_read (file:line, no seam → unverifiable, kept), test_run /
  // probe_run citing a valid reviewer receipt at head with a matching outcome.
  const passing = [
    { id: 'R', evidenceKind: 'reasoning', text: 'a hunch' },
    { id: 'C', evidenceKind: 'code_read', file: 'lib/a.js', line: 3 },
    { id: 'T', evidenceKind: 'test_run', text: `ran ${PR_A}`, evidence: '`node --test` => pass' },
    { id: 'P', evidenceKind: 'probe_run', text: `probed ${PR_A}`, evidence: '`node -e 1` -> ok' },
  ];
  assert.deepEqual(
    checkFindingEvidence(passing, evidenceCtx([[PR_A, receiptRow()]])).map((r) => [r.id, r.evidence_kind_effective, r.evidence_downgraded]),
    [['R', 'reasoning', null], ['C', 'code_read', null], ['T', 'test_run', null], ['P', 'probe_run', null]],
  );

  // The six reasons, in the brief's order, one row each.
  const failures = [
    ['no_receipt', { id: 'A', evidenceKind: 'test_run', text: 'ran the whole suite', evidence: 'all pass' }, evidenceCtx([[PR_A, receiptRow()]])],
    ['receipt_unknown', { id: 'B', evidenceKind: 'test_run', text: `ran ${PR_B}`, evidence: 'pass' }, evidenceCtx([[PR_A, receiptRow()]])],
    ['receipt_other_lane', { id: 'C', evidenceKind: 'test_run', text: `ran ${PR_A}`, evidence: 'pass' }, evidenceCtx([[PR_A, receiptRow({ lane_ticket_id: 'some_other_lane' })]])],
    ['receipt_stale_rev', { id: 'D', evidenceKind: 'probe_run', text: `probe ${PR_A}`, evidence: '-> ok' }, evidenceCtx([[PR_A, receiptRow({ rev_sha: 'e'.repeat(40) })]])],
    ['receipt_outcome_mismatch', { id: 'E', evidenceKind: 'test_run', text: `ran ${PR_A} — it failed`, evidence: 'fail' }, evidenceCtx([[PR_A, receiptRow({ exit_code: 0 })]])],
    ['receipt_author_only', { id: 'F', evidenceKind: 'probe_run', text: `probe ${PR_A}`, evidence: '-> ok' }, evidenceCtx([[PR_A, receiptRow({ requester_role: 'author' })]])],
  ];
  for (const [reason, row, ctx] of failures) {
    const [result] = checkFindingEvidence([row], ctx);
    assert.equal(result.evidence_downgraded, reason, `expected ${reason}`);
    assert.equal(result.evidence_kind_effective, 'reasoning', `${reason} downgrades to reasoning`);
  }
});

test('a claimed failure citing an exit-0 receipt is receipt_outcome_mismatch (a claimed pass, a red one)', () => {
  const claimedFailure = { id: 'F1', evidenceKind: 'test_run', text: `I ran ${PR_A} and it failed`, evidence: 'fail' };
  assert.equal(
    checkFindingEvidence([claimedFailure], evidenceCtx([[PR_A, receiptRow({ exit_code: 0, timed_out: 0 })]]))[0].evidence_downgraded,
    'receipt_outcome_mismatch',
  );
  const claimedPass = { id: 'F2', evidenceKind: 'probe_run', text: `probe ${PR_A}`, evidence: '-> passed' };
  assert.equal(
    checkFindingEvidence([claimedPass], evidenceCtx([[PR_A, receiptRow({ exit_code: 1 })]]))[0].evidence_downgraded,
    'receipt_outcome_mismatch',
  );
});

test('a NULL / non-numeric exit_code is receipt_outcome_mismatch — never read as a pass', () => {
  // A claimed PASS citing a receipt with no numeric exit code: `Number(null) === 0` must NOT be read as a
  // pass — the code is neither 0 nor ≠0, so it satisfies no claim and the row downgrades.
  const claimedPass = { id: 'N1', evidenceKind: 'test_run', text: `ran ${PR_A} — all pass`, evidence: 'pass' };
  assert.equal(
    checkFindingEvidence([claimedPass], evidenceCtx([[PR_A, receiptRow({ exit_code: null })]]))[0].evidence_downgraded,
    'receipt_outcome_mismatch',
  );
  // A claimed FAILURE likewise: a null/non-numeric code is not an exit≠0 (nor a timeout), so it cannot
  // satisfy the claim either.
  const claimedFailure = { id: 'N2', evidenceKind: 'probe_run', text: `probe ${PR_A} and it failed`, evidence: 'fail' };
  for (const bad of [null, undefined, 'not-a-number', NaN]) {
    const [result] = checkFindingEvidence([claimedFailure], evidenceCtx([[PR_A, receiptRow({ exit_code: bad })]]));
    assert.equal(result.evidence_downgraded, 'receipt_outcome_mismatch', `exit_code=${String(bad)}`);
    assert.equal(result.evidence_kind_effective, 'reasoning', `exit_code=${String(bad)} downgrades to reasoning`);
  }
});

test('a reviewer citing a worker-authored receipt is receipt_author_only', () => {
  const row = { id: 'F1', evidenceKind: 'probe_run', text: `probe ${PR_A}`, evidence: '-> ok' };
  for (const role of ['author', 'worker', 'lead', '']) {
    assert.equal(
      checkFindingEvidence([row], evidenceCtx([[PR_A, receiptRow({ requester_role: role })]]))[0].evidence_downgraded,
      'receipt_author_only', `requester_role=${JSON.stringify(role)}`,
    );
  }
  // A reviewer-requested receipt is accepted.
  assert.equal(
    checkFindingEvidence([row], evidenceCtx([[PR_A, receiptRow({ requester_role: 'reviewer' })]]))[0].evidence_downgraded,
    null,
  );
});

test('a receipt cited past the 300-char stored cap is still found (fullText)', () => {
  const long = `${'prose '.repeat(60)}cites ${PR_A}`; // PR_A sits past char 300
  assert.ok(long.indexOf(PR_A) > 300, 'the citation is past the cap');
  const parsed = parseFinalVerdict(verdictBlock({
    head: HEAD, verdict: 'request_changes', confidence: 40,
    findings: [finding({ id: 'F1-1', status: 'new', severity: 'blocking', text: long, evidence_kind: 'test_run', evidence: 'pass' })],
  }), HEAD);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.findings[0].text.length, 300, 'the stored text is capped');
  assert.equal(parsed.findings[0].text.includes(PR_A), false, 'the citation is not in the capped text');
  const [result] = checkFindingEvidence(parsed.findings, evidenceCtx([[PR_A, receiptRow()]]));
  assert.equal(result.evidence_downgraded, null, 'the full text still yields the receipt');
  assert.equal(result.evidence_kind_effective, 'test_run');
});

test('with CTM_PROBE_RECEIPT_EVIDENCE off the two kinds use the companion regexes exactly', () => {
  const off = { receiptEvidence: false };
  const kind = (row) => checkFindingEvidence([row], off)[0].evidence_downgraded;
  // test_run: a test command (TEST_EVIDENCE_RE) then a result token (RESULT_RE).
  assert.equal(kind({ id: 'T1', evidenceKind: 'test_run', evidence: '`node --test tests/a.test.js` pass' }), null);
  assert.equal(kind({ id: 'T2', evidenceKind: 'test_run', evidence: 'the tests pass' }), 'no_test_command');
  assert.equal(kind({ id: 'T3', evidenceKind: 'test_run', evidence: '`node --test tests/a.test.js`' }), 'no_result');
  // probe_run: a command (COMMAND_RE) then an observed output (OUTPUT_RE).
  assert.equal(kind({ id: 'P1', evidenceKind: 'probe_run', evidence: '`node -e 1` -> ok' }), null);
  assert.equal(kind({ id: 'P2', evidenceKind: 'probe_run', evidence: 'it printed ok' }), 'no_command');
  assert.equal(kind({ id: 'P3', evidenceKind: 'probe_run', evidence: '`node -e 1`' }), 'no_output');
  // code_read is the file:line check in BOTH modes; reasoning never downgrades.
  assert.equal(kind({ id: 'C1', evidenceKind: 'code_read', file: 'lib/a.js', line: 2 }), null);
  assert.equal(kind({ id: 'C2', evidenceKind: 'code_read', file: 'lib/a.js' }), 'no_location');
  assert.equal(kind({ id: 'R1', evidenceKind: 'reasoning' }), null);
  // The SAME rows under the flag ON take the receipt path: a test_run with no receipt id is `no_receipt`,
  // not `no_test_command` — the two modes are genuinely different checks.
  assert.equal(checkFindingEvidence([{ id: 'T1', evidenceKind: 'test_run', evidence: '`node --test tests/a.test.js` pass' }], { receiptEvidence: true, lookupReceipts: () => new Map() })[0].evidence_downgraded, 'no_receipt');
});

test('wiring: settle stamps each finding and counts downgrades (unknown receipt → receipt_unknown)', async (t) => {
  const w = world(t);
  const id = insertRequested(w, { id: 'frv_00000000000000c1' });
  const deps = settleDeps(w, { lookupReceipts: () => new Map() });
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({
      head: HEAD, verdict: 'request_changes', confidence: 40,
      findings: [finding({ id: 'F1-1', status: 'new', severity: 'blocking', text: `ran ${PR_A}`, evidence_kind: 'test_run', evidence: 'pass' })],
    }),
  }, deps);
  assert.equal(result.ok, true);
  assert.equal(result.evidence_downgraded_count, 1);
  assert.equal(result.parsed.findings[0].evidence_kind_effective, 'reasoning');
  assert.equal(result.parsed.findings[0].evidence_downgraded, 'receipt_unknown');
});

test('wiring: a valid reviewer receipt keeps the declared kind (count 0)', async (t) => {
  const w = world(t);
  const id = insertRequested(w, { id: 'frv_00000000000000c2' });
  const deps = settleDeps(w, { lookupReceipts: () => new Map([[PR_A, receiptRow()]]) });
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({
      head: HEAD, verdict: 'request_changes', confidence: 40,
      findings: [finding({ id: 'F1-1', status: 'new', severity: 'blocking', text: `ran ${PR_A}`, evidence_kind: 'test_run', evidence: 'pass' })],
    }),
  }, deps);
  assert.equal(result.evidence_downgraded_count, 0);
  assert.equal(result.parsed.findings[0].evidence_kind_effective, 'test_run');
  assert.equal(result.parsed.findings[0].evidence_downgraded, null);
});

test('wiring: an approve’s `doubts[]` rows are evidence-checked and counted too', async (t) => {
  const w = world(t);
  const id = insertRequested(w, { id: 'frv_00000000000000c3' });
  const deps = settleDeps(w, { lookupReceipts: () => new Map() });
  const result = await settleFinalReview({
    reviewId: id, workerCtmSessionId: 'sess-reviewer-1', terminalStatus: 'completed',
    reportText: verdictBlock({
      head: HEAD, verdict: 'approve', confidence: 80, findings: [],
      doubts: [{ id: 'W1.D1', check: 'handled_ok', evidence: `probe ${PR_A} -> ok`, evidence_kind: 'probe_run' }],
    }),
  }, deps);
  assert.equal(result.ok, true);
  assert.equal(result.evidence_downgraded_count, 1);
  assert.equal(result.parsed.doubts[0].evidence_kind_effective, 'reasoning');
  assert.equal(result.parsed.doubts[0].evidence_downgraded, 'receipt_unknown');
});

test('wiring: `receiptEvidence:false` selects the regex path at the settle', async (t) => {
  const block = verdictBlock({
    head: HEAD, verdict: 'request_changes', confidence: 40,
    findings: [finding({ id: 'F1-1', status: 'new', severity: 'blocking', text: 'the tests pass', evidence_kind: 'test_run', evidence: '`node --test tests/a.test.js` pass' })],
  });
  const wOn = world(t);
  const on = await settleFinalReview({
    reviewId: insertRequested(wOn, { id: 'frv_00000000000000c4' }), workerCtmSessionId: 'sess-reviewer-1',
    terminalStatus: 'completed', reportText: block,
  }, settleDeps(wOn, { receiptEvidence: true, lookupReceipts: () => new Map() }));
  assert.equal(on.evidence_downgraded_count, 1, 'no receipt id → no_receipt under the receipt path');
  assert.equal(on.parsed.findings[0].evidence_downgraded, 'no_receipt');

  const wOff = world(t);
  const off = await settleFinalReview({
    reviewId: insertRequested(wOff, { id: 'frv_00000000000000c5' }), workerCtmSessionId: 'sess-reviewer-1',
    terminalStatus: 'completed', reportText: block,
  }, settleDeps(wOff, { receiptEvidence: false }));
  assert.equal(off.evidence_downgraded_count, 0, 'the regex accepts the same row');
  assert.equal(off.parsed.findings[0].evidence_kind_effective, 'test_run');
});
