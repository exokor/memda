// @test-inputs: ../bin/lib/fair-compare/cost.js ../bin/lib/fair-compare/arms.js
'use strict';

// The TAKEOVER bucket of the fair-compare cost reader — the fourth part of the per-arm
// split, beside lead / workers / reviewers.
//
// Three ways a takeover is recognised:
//   (a) a FRESH implementation worker titled `fresh takeover`, plus its recursive descendants;
//   (b) the LEGACY mid-conversation switch — lead calls on a model other than the lead's FIRST call's
//       model (the pre-feature behaviour the report must still attribute);
//   (c) CROSS-ARM scoping — one dev instance serves every arm, so a `fresh takeover` worker under
//       ANOTHER arm's lead must never be summed into this arm.
//
// FAKES ONLY: two temp SQLite fixtures under os.tmpdir(); no dev instance, no network, no CTM, no
// model id / session id / machine name / home path as a literal.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  readCost, isTakeoverWorker, workerTitleOf, takeoverWorkerIdsOf, splitLeadModelSwitch, MICROS_PER_USD,
} = require('../bin/lib/fair-compare/cost');
const { checkArmPurity, roleModels, DL_SEGMENTS } = require('../bin/lib/fair-compare/arms');

const ECONOMY = 'economy-model';
const STRONG = 'strong-model';

/** The `launch_json` a fresh-takeover implementation worker is launched with. */
function takeoverLaunch(summary = 'fresh takeover') {
  return JSON.stringify({ title: summary, task: { class: 'implement', summary } });
}

/**
 * A temp core.db + usage.db fixture (the same shape tests/fair-compare-driver.test.js builds):
 * `workers` rows carry ctm/parent/launch_json/agent_session_id; `usage` rows carry the ledger columns
 * the takeover split reads (`session_id`, `model`, `cost_micros`, `ts`).
 */
function buildFixture({ workers = [], usage = [] } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-takeover-'));
  const coreDbPath = path.join(root, 'core.db');
  const usageDbPath = path.join(root, 'usage.db');

  const core = new DatabaseSync(coreDbPath);
  try {
    core.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, launch_json TEXT, agent_session_id TEXT)');
    const ins = core.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, launch_json, agent_session_id) VALUES (?, ?, ?, ?)');
    for (const row of workers) ins.run(row.ctmSessionId, row.parentCtmSessionId || null, row.launchJson || null, row.agentSessionId || null);
  } finally {
    core.close();
  }

  const usageDb = new DatabaseSync(usageDbPath);
  try {
    usageDb.exec('CREATE TABLE usage_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT, cost_micros INTEGER, ts TEXT)');
    const ins = usageDb.prepare('INSERT INTO usage_calls (session_id, model, cost_micros, ts) VALUES (?, ?, ?, ?)');
    for (const row of usage) ins.run(row.sessionId, row.model, row.costMicros, row.ts);
  } finally {
    usageDb.close();
  }

  return { root, coreDbPath, usageDbPath };
}

/**
 * `lead + workers + reviewers + takeover === usd`, whatever the arm. Each part is money rounded to
 * 6 dp, so the IEEE-754 sum is not always bit-identical to the rounded total — compare at that precision.
 */
function assertPartsSum(cost) {
  assert.ok(
    Math.abs((cost.lead + cost.workers + cost.reviewers + cost.takeover) - cost.usd) < 1e-9,
    'lead / workers / reviewers / takeover partition the total',
  );
}

/* ------------------------------------------------------------------ *
 * the classifier itself
 * ------------------------------------------------------------------ */

test('the fresh-takeover classifier reads the launch recipe, tolerates a lane prefix, and never throws', () => {
  assert.equal(workerTitleOf({ title: ' fresh takeover ' }), 'fresh takeover', 'a title column wins when present');
  assert.equal(workerTitleOf({ launchJson: JSON.stringify({ title: 'fresh takeover' }) }), 'fresh takeover');
  assert.equal(workerTitleOf({ launchJson: takeoverLaunch() }), 'fresh takeover', 'launch.task.summary is the row-only spelling');
  assert.equal(workerTitleOf({ launchJson: '{not json' }), '', 'a corrupt launch_json reads as no title');
  assert.equal(workerTitleOf(null), '');

  assert.equal(isTakeoverWorker({ launchJson: takeoverLaunch() }), true);
  assert.equal(isTakeoverWorker({ launchJson: takeoverLaunch('lane-a: fresh takeover') }), true, 'the program TL prefix is accepted');
  assert.equal(isTakeoverWorker({ launchJson: takeoverLaunch('FRESH TAKEOVER') }), true, 'the match is case-insensitive');
  assert.equal(isTakeoverWorker({ launchJson: takeoverLaunch('fresh takeovers') }), false, 'a longer word is not the title');
  assert.equal(isTakeoverWorker({ launchJson: takeoverLaunch('review fresh takeover') }), false, 'only a colon-prefix is accepted');

  const roots = takeoverWorkerIdsOf([
    { ctmSessionId: 'T', launchJson: takeoverLaunch() },
    { ctmSessionId: 'W', launchJson: null },
    { ctmSessionId: 'U', launchJson: takeoverLaunch('lane-b: fresh takeover') },
  ]);
  assert.deepEqual(roots, ['T', 'U'], 'only the titled rows are roots');
});

test('splitLeadModelSwitch: only calls off the lead\'s FIRST model move; a single-model lead is untouched', () => {
  // Deliberately stored out of order: `ts` decides, not row order.
  const calls = [
    { model: ECONOMY, costMicros: 10, ts: '2' },
    { model: STRONG, costMicros: 20, ts: '3' },
    { model: ECONOMY, costMicros: 30, ts: '1' },
  ];
  const usage = new Map([['L', calls]]);
  const { usageForBase, takeoverBySession } = splitLeadModelSwitch(['L'], usage);
  // `ts` orders the list: the FIRST call in the window is the economy one at ts '1'.
  assert.deepEqual(usageForBase.get('L').map((c) => c.model), [ECONOMY, ECONOMY]);
  assert.deepEqual(takeoverBySession.get('L').map((c) => c.model), [STRONG]);

  const steady = new Map([['L', [{ model: ECONOMY, costMicros: 5, ts: '1' }, { model: ECONOMY, costMicros: 5, ts: '2' }]]]);
  const kept = splitLeadModelSwitch(['L'], steady);
  assert.equal(kept.takeoverBySession.size, 0, 'one model means no takeover');
  assert.equal(kept.usageForBase.get('L').length, 2);
});

/* ------------------------------------------------------------------ *
 * (a) a fresh `fresh takeover` worker (title-based), plus its descendants
 * ------------------------------------------------------------------ */

test('(a) a fresh-takeover worker and its recursive descendants are the takeover, and the parts sum', async () => {
  const fixture = buildFixture({
    workers: [
      { ctmSessionId: 'L1' },                                                      // the arm's lead
      { ctmSessionId: 'W1', parentCtmSessionId: 'L1' },                            // an ordinary worker
      { ctmSessionId: 'T1', parentCtmSessionId: 'L1', launchJson: takeoverLaunch() }, // the takeover worker
      { ctmSessionId: 'T2', parentCtmSessionId: 'T1' },                            // its own worker
    ],
    usage: [
      { sessionId: 'L1', model: ECONOMY, costMicros: 1 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
      { sessionId: 'W1', model: ECONOMY, costMicros: 0.5 * MICROS_PER_USD, ts: '2026-11-27T10:00:01.000Z' },
      { sessionId: 'T1', model: STRONG, costMicros: 2 * MICROS_PER_USD, ts: '2026-11-27T10:00:02.000Z' },
      { sessionId: 'T2', model: STRONG, costMicros: 0.25 * MICROS_PER_USD, ts: '2026-11-27T10:00:03.000Z' },
    ],
  });

  const cost = await readCost({ usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L1'], settleMs: 0 });

  assert.equal(cost.usd, 3.75);
  assert.equal(cost.lead, 1, 'the lead keeps its own model only');
  assert.equal(cost.workers, 0.5, 'an ordinary worker stays a worker');
  assert.equal(cost.reviewers, 0);
  assert.equal(cost.takeover, 2.25, 'the titled worker (2) + its descendant (0.25)');
  assertPartsSum(cost);
  assert.deepEqual(cost.models.lead, [ECONOMY]);
  assert.deepEqual(cost.models.workers, [ECONOMY]);
  assert.deepEqual(cost.models.takeover, [STRONG], 'the takeover model is its own role list');
  assert.deepEqual(cost.calls, { [ECONOMY]: 2, [STRONG]: 2 });
});

test('(a) a lane-prefixed `fresh takeover` title is recognised the same way', async () => {
  const fixture = buildFixture({
    workers: [
      { ctmSessionId: 'L1' },
      { ctmSessionId: 'T1', parentCtmSessionId: 'L1', launchJson: takeoverLaunch('lane-a: fresh takeover') },
    ],
    usage: [
      { sessionId: 'L1', model: ECONOMY, costMicros: 1 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
      { sessionId: 'T1', model: STRONG, costMicros: 2 * MICROS_PER_USD, ts: '2026-11-27T10:00:01.000Z' },
    ],
  });

  const cost = await readCost({ usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L1'], settleMs: 0 });
  assert.equal(cost.takeover, 2);
  assert.equal(cost.lead, 1);
  assertPartsSum(cost);
});

/* ------------------------------------------------------------------ *
 * (b) the legacy mid-conversation lead model switch
 * ------------------------------------------------------------------ */

test('(b) a lead whose model changed mid-window splits the new model into the takeover, and the parts sum', async () => {
  const fixture = buildFixture({
    workers: [{ ctmSessionId: 'L1' }, { ctmSessionId: 'W1', parentCtmSessionId: 'L1' }],
    usage: [
      { sessionId: 'L1', model: ECONOMY, costMicros: 1 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
      { sessionId: 'W1', model: ECONOMY, costMicros: 0.5 * MICROS_PER_USD, ts: '2026-11-27T10:00:01.000Z' },
      // The legacy takeover: the SAME lead session relaunched on the strong model.
      { sessionId: 'L1', model: STRONG, costMicros: 2 * MICROS_PER_USD, ts: '2026-11-27T10:00:02.000Z' },
      { sessionId: 'L1', model: STRONG, costMicros: 0.5 * MICROS_PER_USD, ts: '2026-11-27T10:00:03.000Z' },
    ],
  });

  const cost = await readCost({ usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L1'], settleMs: 0 });

  assert.equal(cost.usd, 4);
  assert.equal(cost.lead, 1, 'the lead keeps its FIRST model');
  assert.equal(cost.workers, 0.5);
  assert.equal(cost.takeover, 2.5, 'the two switched calls');
  assertPartsSum(cost);
  assert.deepEqual(cost.models.lead, [ECONOMY]);
  assert.deepEqual(cost.models.takeover, [STRONG]);
  assert.deepEqual(cost.calls, { [ECONOMY]: 2, [STRONG]: 2 });
});

test('(b) the FIRST call in the window decides the lead model, so ts order matters, not row order', async () => {
  const fixture = buildFixture({
    workers: [{ ctmSessionId: 'L1' }],
    usage: [
      // Inserted strong-first, but the strong row is LATER in ts: the economy call is the lead's.
      { sessionId: 'L1', model: STRONG, costMicros: 2 * MICROS_PER_USD, ts: '2026-11-27T10:00:09.000Z' },
      { sessionId: 'L1', model: ECONOMY, costMicros: 1 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
    ],
  });

  const cost = await readCost({ usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L1'], settleMs: 0 });
  assert.equal(cost.lead, 1, 'the earliest ts is the lead');
  assert.equal(cost.takeover, 2);
  assertPartsSum(cost);
});

/* ------------------------------------------------------------------ *
 * (c) cross-arm scoping: one dev instance serves every arm
 * ------------------------------------------------------------------ */

test('(c) an arm never absorbs ANOTHER arm\'s fresh-takeover worker', async () => {
  const fixture = buildFixture({
    workers: [
      // The DL arm.
      { ctmSessionId: 'L_DL' },
      { ctmSessionId: 'W_DL', parentCtmSessionId: 'L_DL' },
      { ctmSessionId: 'T_DL', parentCtmSessionId: 'L_DL', launchJson: takeoverLaunch() },
      // A DIFFERENT arm in the SAME dev instance, with its own takeover worker.
      { ctmSessionId: 'L_OO' },
      { ctmSessionId: 'T_OO', parentCtmSessionId: 'L_OO', launchJson: takeoverLaunch('lane-a: fresh takeover') },
    ],
    usage: [
      { sessionId: 'L_DL', model: ECONOMY, costMicros: 1 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
      { sessionId: 'W_DL', model: ECONOMY, costMicros: 0.5 * MICROS_PER_USD, ts: '2026-11-27T10:00:01.000Z' },
      { sessionId: 'T_DL', model: STRONG, costMicros: 2 * MICROS_PER_USD, ts: '2026-11-27T10:00:02.000Z' },
      { sessionId: 'L_OO', model: STRONG, costMicros: 4 * MICROS_PER_USD, ts: '2026-11-27T10:00:03.000Z' },
      { sessionId: 'T_OO', model: STRONG, costMicros: 8 * MICROS_PER_USD, ts: '2026-11-27T10:00:04.000Z' },
    ],
  });

  const dl = await readCost({ usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L_DL'], settleMs: 0 });
  assert.equal(dl.usd, 3.5, "the DL arm is its own lane only");
  assert.equal(dl.lead, 1);
  assert.equal(dl.workers, 0.5);
  assert.equal(dl.takeover, 2, "DL's own takeover, not the other arm's");
  assertPartsSum(dl);

  const oo = await readCost({ usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L_OO'], settleMs: 0 });
  assert.equal(oo.usd, 12);
  assert.equal(oo.lead, 4);
  assert.equal(oo.takeover, 8);
  assertPartsSum(oo);
});

test('(c) a takeover worker under a REVIEWER root stays a reviewer, never a second takeover', async () => {
  const fixture = buildFixture({
    workers: [
      { ctmSessionId: 'L1' },
      { ctmSessionId: 'R1', parentCtmSessionId: 'L1', launchJson: JSON.stringify({ finalReviewId: 'rev-1' }) },
      // A worker hung under the reviewer — it belongs to the reviewer's own subtree.
      { ctmSessionId: 'R1W', parentCtmSessionId: 'R1' },
    ],
    usage: [
      { sessionId: 'L1', model: ECONOMY, costMicros: 1 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
      { sessionId: 'R1', model: STRONG, costMicros: 2 * MICROS_PER_USD, ts: '2026-11-27T10:00:01.000Z' },
      { sessionId: 'R1W', model: STRONG, costMicros: 0.5 * MICROS_PER_USD, ts: '2026-11-27T10:00:02.000Z' },
    ],
  });

  const cost = await readCost({ usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath, rootCtmSessionIds: ['L1'], settleMs: 0 });
  assert.equal(cost.takeover, 0, 'no titled worker here');
  assert.equal(cost.reviewers, 2.5, 'the reviewer subtree is counted once, as reviewers');
  assert.equal(cost.lead, 1);
  assertPartsSum(cost);
});

/* ------------------------------------------------------------------ *
 * the arm-purity inventory sees the takeover role (arms.js)
 * ------------------------------------------------------------------ */

test('roleModels lists the takeover role beside lead / workers / reviewers', () => {
  const rows = roleModels({ models: { lead: [ECONOMY], workers: [], reviewers: [STRONG], takeover: [STRONG] } });
  assert.deepEqual(rows, [
    { role: 'lead', model: ECONOMY },
    { role: 'reviewers', model: STRONG },
    { role: 'takeover', model: STRONG },
  ]);
  // A cost read before the feature carries no `takeover` list at all — it contributes no rows.
  assert.deepEqual(roleModels({ models: { lead: [ECONOMY], workers: [ECONOMY], reviewers: [] } }), [
    { role: 'lead', model: ECONOMY },
    { role: 'workers', model: ECONOMY },
  ]);
});

test('listing the takeover role does not change any arm\'s purity verdict', () => {
  const runConfig = { models: { strong: { model: STRONG }, economy: { model: ECONOMY } } };
  const dl = { models: { lead: [ECONOMY], workers: [ECONOMY], reviewers: [STRONG], takeover: [STRONG] }, byModel: {} };
  assert.equal(checkArmPurity('DL', dl, runConfig, { segment: DL_SEGMENTS.POST_TAKEOVER }).pure, true);
  const dd = { models: { lead: [ECONOMY], workers: [ECONOMY], reviewers: [], takeover: [ECONOMY] }, byModel: { [ECONOMY]: 0.8 } };
  assert.equal(checkArmPurity('DD', dd, runConfig).pure, true);
  const oo = { models: { lead: [STRONG], workers: [STRONG], reviewers: [], takeover: [STRONG] }, byModel: {} };
  assert.equal(checkArmPurity('OO', oo, runConfig).pure, true);
});
